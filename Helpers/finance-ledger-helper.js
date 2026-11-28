'use strict';

const { ObjectId } = require('mongodb');
const db = require('../config/connection');
const collection = require('../config/collections');
const { escapeRegex } = require('./regex-helper');
const usernameHelper = require('./username-helper');
const {
  normalizePagination,
  buildPaginationMeta,
} = require('./pagination-helper');
const emailService = require('./email-service');
const auditHelper = require('./audit-helper');
const logger = require('./logger');

const ALLOWED_PAYMENT_METHODS = new Set([
  'cash',
  'upi',
  'bank_transfer',
  'card',
  'cheque',
  'online',
  'other',
  'full_settlement',
]);

const ALLOWED_FEE_STATUSES = new Set(['paid', 'partial', 'pending']);

const resolveCourseFee = (courseDoc = {}) =>
  Math.max(0, roundCurrency(courseDoc?.price ?? courseDoc?.Total_Fees ?? courseDoc?.courseFee ?? 0));

const SYNC_BATCH_SIZE = 250;

const roundCurrency = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
};

const requireMandatoryNote = (
  rawValue,
  errorMessage = 'A non-empty note or reason is required for this action.',
  maxLength = 300
) => {
  const clean = String(rawValue ?? '').trim().slice(0, maxLength);
  if (!clean) {
    throw new Error(errorMessage);
  }
  return clean;
};

const computeFeeStatus = (netFee, paidAmount, pendingAmount) => {
  if (netFee <= 0 || pendingAmount <= 0) return 'paid';
  if (paidAmount > 0) return 'partial';
  return 'pending';
};

const computeLedgerBalances = ({ courseFee = 0, discount = 0, paidAmount = 0 } = {}) => {
  const safeFee = Math.max(0, roundCurrency(courseFee));
  const safeDiscount = Math.min(safeFee, Math.max(0, roundCurrency(discount)));
  const netFee = Math.max(0, roundCurrency(safeFee - safeDiscount));
  const safePaid = Math.max(0, roundCurrency(paidAmount));
  const pendingAmount = Math.max(0, roundCurrency(netFee - safePaid));
  const status = computeFeeStatus(netFee, safePaid, pendingAmount);
  return {
    courseFee: safeFee,
    discount: safeDiscount,
    netFee,
    paidAmount: safePaid,
    pendingAmount,
    status,
  };
};

const isUnsupportedTransactionError = (err) => {
  if (!err) return false;
  if (err.code === 20 || err.codeName === 'IllegalOperation') return true;
  const msg = String(err.message || '');
  return /Transaction numbers are only allowed on a replica set member or mongos|replica set|transactions are not supported/i.test(msg);
};

const unwrapFindOneAndUpdateDoc = (res) => {
  if (!res) return null;
  return Object.prototype.hasOwnProperty.call(res, 'value') ? res.value : res;
};

const runWithOptionalTransaction = async (fn) => {
  const client = typeof db.getClient === 'function' ? db.getClient() : null;
  if (client && typeof client.startSession === 'function') {
    const session = client.startSession();
    try {
      let result;
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      return result;
    } catch (txErr) {
      if (isUnsupportedTransactionError(txErr)) {
        logger.warn('[FinanceLedger] MongoDB transactions unsupported; using atomic conditional fallback.');
        return fn(null);
      }
      throw txErr;
    } finally {
      await session.endSession();
    }
  }
  return fn(null);
};

/**
 * List courses enriched with pricing, enrollment counts, and aggregated ledger collections/dues.
 */
const getCoursesWithPricing = async () => {
  const database = db.get();
  const coursesCol = database.collection(collection.COURSE_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);

  const courses = await coursesCol
    .find(
      {},
      {
        projection: {
          name: 1,
          Total_Fees: 1,
          price: 1,
          courseFee: 1,
          currency: 1,
          feeNotes: 1,
          feeDeadline: 1,
          autoDenyOnDeadline: 1,
          feeDeadlineUpdatedAt: 1,
          accessType: 1,
          type: 1,
          duration: 1,
          priceHistory: 1,
          order: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      }
    )
    .sort({ order: 1, createdAt: -1 })
    .toArray();

  const courseIdStrings = courses.map((c) => c._id.toString());

  const [enrolledAgg, ledgerAgg] = courseIdStrings.length
    ? await Promise.all([
      studentsCol
        .aggregate([
          { $match: { 'course.courseId': { $in: courseIdStrings } } },
          { $unwind: '$course' },
          { $match: { 'course.courseId': { $in: courseIdStrings } } },
          { $group: { _id: { courseId: '$course.courseId', studentId: '$_id' } } },
          { $group: { _id: '$_id.courseId', count: { $sum: 1 } } },
        ])
        .toArray(),
      ledgerCol
        .aggregate([
          {
            $group: {
              _id: { $toString: '$courseId' },
              ledgerCount: { $sum: 1 },
              collectedTotal: { $sum: { $ifNull: ['$paidAmount', 0] } },
              pendingTotal: {
                $sum: {
                  $cond: [
                    { $ne: ['$removedFromCourse', true] },
                    { $ifNull: ['$pendingAmount', 0] },
                    0,
                  ],
                },
              },
              activeUnpaidCount: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $ne: ['$removedFromCourse', true] },
                        { $ne: ['$status', 'paid'] },
                        { $gt: ['$pendingAmount', 0] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              deadlineLedgersCount: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $ne: ['$removedFromCourse', true] },
                        { $ne: ['$status', 'paid'] },
                        { $gt: ['$pendingAmount', 0] },
                        { $ne: ['$feeDeadline', null] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
            },
          },
        ])
        .toArray(),
    ])
    : [[], []];

  const enrolledMap = new Map(enrolledAgg.map((r) => [String(r._id), r.count || 0]));
  const ledgerMap = new Map(ledgerAgg.map((r) => [String(r._id), r]));

  let totalCollected = 0;
  let totalPending = 0;
  let totalEnrolled = 0;

  const enriched = courses.map((course) => {
    const idStr = course._id.toString();
    const currentFee = resolveCourseFee(course);
    const enrolledCount = enrolledMap.get(idStr) || 0;
    const stats = ledgerMap.get(idStr) || {};
    const collectedFees = roundCurrency(stats.collectedTotal || 0);
    const pendingFees = roundCurrency(stats.pendingTotal || 0);
    const ledgerCount = stats.ledgerCount || 0;
    const feeDeadline = course.feeDeadline || null;
    const autoDenyOnDeadline = Boolean(feeDeadline && course.autoDenyOnDeadline);

    totalCollected = roundCurrency(totalCollected + collectedFees);
    totalPending = roundCurrency(totalPending + pendingFees);
    totalEnrolled += enrolledCount;

    return {
      _id: idStr,
      name: course.name || 'Untitled Course',
      type: course.type || 'online',
      duration: course.duration || '—',
      accessType: course.accessType || (currentFee > 0 ? 'paid' : 'free'),
      price: currentFee,
      Total_Fees: currentFee,
      currency: String(course.currency || 'INR').toUpperCase(),
      feeNotes: course.feeNotes || '',
      feeDeadline,
      autoDenyOnDeadline,
      feeDeadlineUpdatedAt: course.feeDeadlineUpdatedAt || null,
      enrolledCount,
      ledgerCount,
      activeUnpaidCount: stats.activeUnpaidCount || 0,
      deadlineLedgersCount: stats.deadlineLedgersCount || 0,
      collectedFees,
      pendingFees,
      priceHistory: Array.isArray(course.priceHistory) ? course.priceHistory.slice(-10).reverse() : [],
      updatedAt: course.updatedAt || course.createdAt || null,
    };
  });

  return {
    courses: enriched,
    summary: {
      totalCourses: enriched.length,
      totalEnrolled,
      totalCollected,
      totalPending,
    },
  };
};

/**
 * Synchronize active non-removed student fee ledgers when a course's base pricing changes.
 * Completed paid-in-full ledgers with payments > 0 are preserved unchanged; unpaid/partial
 * or zero-paid ledgers are recalculated with existing payments and discounts preserved.
 */
const syncActiveCourseLedgersPricing = async (
  courseId,
  { newPrice, currency = null, courseName = null } = {}
) => {
  if (!ObjectId.isValid(courseId)) {
    throw new Error('Invalid course identifier.');
  }

  const cleanFee = Math.max(0, roundCurrency(newPrice));
  const cleanCurrency = currency ? String(currency).trim().toUpperCase() : null;
  const cleanCourseName = courseName ? String(courseName).trim() : null;
  const cId = new ObjectId(courseId);
  const cIdStr = cId.toString();
  const now = new Date();

  await syncStudentFeeLedgers({ courseId: cIdStr });

  const database = db.get();
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);

  if (typeof ledgerCol.find !== 'function') {
    return { updatedCount: 0, courseId: cIdStr };
  }

  return runWithOptionalTransaction(async (session) => {
    const sessionOpt = session ? { session } : {};
    const ledgers = await ledgerCol
      .find(
        {
          courseId: cId,
          removedFromCourse: { $ne: true },
          $or: [
            { status: { $ne: 'paid' } },
            { pendingAmount: { $gt: 0 } },
            { paidAmount: { $lte: 0 } },
          ],
        },
        sessionOpt
      )
      .toArray();

    let updatedCount = 0;

    for (const existing of ledgers) {
      const balances = computeLedgerBalances({
        courseFee: cleanFee,
        discount: existing.discount || 0,
        paidAmount: existing.paidAmount || 0,
      });

      const autoRestoreAccess =
        balances.pendingAmount <= 0 &&
        existing.feeAccessDenied === true &&
        existing.accessStatus === 'denied_pending_fee';

      const ledgerChanged =
        roundCurrency(existing.courseFee) !== balances.courseFee ||
        roundCurrency(existing.discount) !== balances.discount ||
        roundCurrency(existing.netFee) !== balances.netFee ||
        roundCurrency(existing.pendingAmount) !== balances.pendingAmount ||
        existing.status !== balances.status ||
        (cleanCurrency && existing.currency !== cleanCurrency) ||
        (cleanCourseName && existing.courseName !== cleanCourseName) ||
        autoRestoreAccess;

      if (!ledgerChanged) continue;

      const setDoc = {
        courseFee: balances.courseFee,
        discount: balances.discount,
        netFee: balances.netFee,
        paidAmount: balances.paidAmount,
        pendingAmount: balances.pendingAmount,
        status: balances.status,
        updatedAt: now,
      };
      if (cleanCurrency) setDoc.currency = cleanCurrency;
      if (cleanCourseName) setDoc.courseName = cleanCourseName;

      if (autoRestoreAccess) {
        setDoc.feeAccessDenied = false;
        setDoc.accessStatus = 'active';
        setDoc.feeAccessReason = 'Settled via course fee update';
        setDoc.feeAccessUpdatedAt = now;
      }

      const updateDoc = { $set: setDoc };
      if (autoRestoreAccess) {
        updateDoc.$push = {
          accessHistory: {
            $each: [
              {
                denied: false,
                accessStatus: 'active',
                reason: 'Settled via course fee update',
                updatedBy: null,
                updatedByEmail: 'system:pricing-sync',
                updatedAt: now,
              },
            ],
            $slice: -25,
          },
        };
      }

      await ledgerCol.updateOne({ _id: existing._id }, updateDoc, sessionOpt);
      updatedCount += 1;

      if (existing.studentId && ObjectId.isValid(existing.studentId)) {
        const studentSet = {
          'course.$.courseFee': balances.courseFee,
        };
        if (cleanCourseName) {
          studentSet['course.$.courseName'] = cleanCourseName;
        }
        if (autoRestoreAccess) {
          studentSet['course.$.feeAccessDenied'] = false;
          studentSet['course.$.accessStatus'] = 'active';
          studentSet['course.$.feeAccessReason'] = '';
          studentSet['course.$.feeAccessUpdatedAt'] = now;
        }
        await studentsCol.updateOne(
          { _id: new ObjectId(existing.studentId), 'course.courseId': cIdStr },
          { $set: studentSet },
          sessionOpt
        );
      }
    }

    return {
      updatedCount,
      courseId: cIdStr,
    };
  });
};

/**
 * Update course fee/pricing, append price history entry, and sync active unpaid/partial ledgers.
 */
const updateCoursePrice = async (courseId, data = {}, actor = null) => {
  if (!ObjectId.isValid(courseId)) {
    throw new Error('Invalid course identifier.');
  }

  const rawFee = data.price ?? data.courseFee ?? data.Total_Fees;
  const parsedFee = Number(rawFee);
  if (!Number.isFinite(parsedFee) || parsedFee < 0) {
    throw new Error('Course price must be a non-negative finite number.');
  }

  const newPrice = roundCurrency(parsedFee);
  const rawCurrency = String(data.currency || 'INR').trim().toUpperCase();
  if (!/^[A-Z]{3,6}$/.test(rawCurrency)) {
    throw new Error('Currency must be a valid 3-6 letter code (e.g., INR, USD).');
  }
  const feeNotes = requireMandatoryNote(
    data.feeNotes ?? data.note ?? data.reason,
    'A note/reason is required when updating course pricing.',
    500
  );

  const coursesCol = db.get().collection(collection.COURSE_COLLECTION);
  const cId = new ObjectId(courseId);
  const existing = await coursesCol.findOne(
    { _id: cId },
    { projection: { name: 1, Total_Fees: 1, price: 1, courseFee: 1, accessType: 1 } }
  );
  if (!existing) {
    throw new Error('Course not found.');
  }

  const previousPrice = resolveCourseFee(existing);
  const now = new Date();
  const historyEntry = {
    previousPrice,
    newPrice,
    currency: rawCurrency,
    note: feeNotes,
    changedBy: actor?._id ? String(actor._id) : null,
    changedByEmail: String(actor?.email || actor?.Email || ''),
    changedAt: now,
  };

  await coursesCol.updateOne(
    { _id: cId },
    {
      $set: {
        Total_Fees: newPrice,
        price: newPrice,
        courseFee: newPrice,
        currency: rawCurrency,
        feeNotes,
        accessType: newPrice > 0 ? 'paid' : 'free',
        updatedAt: now,
      },
      $push: {
        priceHistory: {
          $each: [historyEntry],
          $slice: -25,
        },
      },
    }
  );

  const ledgerSync = await syncActiveCourseLedgersPricing(cId.toString(), {
    newPrice,
    currency: rawCurrency,
    courseName: existing.name || 'Course',
  });

  return {
    courseId: cId.toString(),
    courseName: existing.name || 'Course',
    previousPrice,
    newPrice,
    currency: rawCurrency,
    feeNotes,
    updatedLedgersCount: ledgerSync.updatedCount || 0,
  };
};

/**
 * Atomically mark a single student-course ledger and embedded enrollment denied for expired End_Date,
 * recording an audit log (`finance.access.auto_expired`). Shared by scheduled sweeps and live checks.
 */
const applyExpiredAccessCut = async ({
  database = db.get(),
  ledger = null,
  student = null,
  courseId = '',
  courseName = '',
  endDate = null,
  now = new Date(),
  reason = 'Enrollment end date expired',
  sendEmail = false,
} = {}) => {
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const sIdObj = student?._id
    ? (student._id instanceof ObjectId ? student._id : (ObjectId.isValid(student._id) ? new ObjectId(student._id) : null))
    : (ledger?.studentId && ObjectId.isValid(ledger.studentId) ? new ObjectId(ledger.studentId) : null);
  const cidStr = String(courseId || ledger?.courseId || '').trim();
  const cIdObj = ObjectId.isValid(cidStr) ? new ObjectId(cidStr) : null;
  let updatedLedger = ledger;
  let cutApplied = false;
  let notified = false;

  const historyEntry = {
    denied: true,
    accessStatus: 'denied_expired',
    reason,
    updatedBy: null,
    updatedByEmail: 'system:scheduler',
    updatedAt: now,
  };

  if (ledger && ledger.removedFromCourse !== true) {
    const alreadyCut = Boolean(ledger.feeAccessDenied === true && ledger.accessStatus === 'denied_expired');
    if (!alreadyCut) {
      const updateRes = await ledgerCol.findOneAndUpdate(
        {
          _id: ledger._id,
          removedFromCourse: { $ne: true },
          accessStatus: { $ne: 'denied_expired' },
        },
        {
          $set: {
            feeAccessDenied: true,
            accessStatus: 'denied_expired',
            feeAccessReason: reason,
            lastAccessActionReason: reason,
            enrollmentEndDate: endDate || ledger.enrollmentEndDate || null,
            autoDeniedAt: now,
            expiredAt: now,
            feeAccessUpdatedAt: now,
            feeAccessUpdatedBy: null,
            feeAccessUpdatedByEmail: 'system:scheduler',
            updatedAt: now,
          },
          $push: {
            accessHistory: {
              $each: [historyEntry],
              $slice: -25,
            },
          },
        },
        { returnDocument: 'after' }
      );
      const after = unwrapFindOneAndUpdateDoc(updateRes);
      if (after) {
        updatedLedger = after;
        cutApplied = true;
      }
    }
  } else if (sIdObj && cIdObj) {
    const existing = await ledgerCol.findOne({ studentId: sIdObj, courseId: cIdObj });
    if (existing && existing.removedFromCourse !== true && existing.accessStatus !== 'denied_expired') {
      return applyExpiredAccessCut({
        database,
        ledger: existing,
        student,
        courseId: cidStr,
        courseName: courseName || existing.courseName,
        endDate,
        now,
        reason,
        sendEmail,
      });
    }
  }

  if (sIdObj && cidStr) {
    const courseMatch = student?.course?.find((c) => String(c.courseId) === cidStr);
    const enrollmentNeedsCut = Boolean(
      courseMatch && (courseMatch.feeAccessDenied !== true || courseMatch.accessStatus !== 'denied_expired')
    );

    if (enrollmentNeedsCut && typeof studentsCol.updateOne === 'function') {
      await studentsCol.updateOne(
        { _id: sIdObj, 'course.courseId': cidStr },
        {
          $set: {
            'course.$[elem].feeAccessDenied': true,
            'course.$[elem].accessStatus': 'denied_expired',
            'course.$[elem].feeAccessReason': reason,
            'course.$[elem].feeAccessUpdatedAt': now,
            updatedAt: now,
          },
        },
        {
          arrayFilters: [{ 'elem.courseId': cidStr }],
        }
      );
      if (!ledger) {
        cutApplied = true;
      }
    }
  }

  if (cutApplied) {
    const resolvedName = String(
      updatedLedger?.courseName || courseName || 'Course'
    ).trim();
    const resolvedEmail = String(
      updatedLedger?.studentEmail || student?.email || student?.Email || updatedLedger?.studentName || student?.Name || 'Student'
    ).trim();
    try {
      await auditHelper.logAction({
        actor: { _id: null, Name: 'System Scheduler', Email: 'system:scheduler' },
        action: 'finance.access.auto_expired',
        entityType: updatedLedger?._id ? 'student_fee_ledger' : 'student',
        entityId: updatedLedger?._id ? String(updatedLedger._id) : (sIdObj ? sIdObj.toString() : ''),
        entityName: resolvedEmail,
        message: `Auto-cut access on "${resolvedName}" after enrollment End_Date expired`,
        metadata: {
          studentId: sIdObj ? sIdObj.toString() : '',
          courseId: cidStr,
          endDate: endDate || null,
          expiredAt: now,
          reason,
        },
      });
    } catch (auditErr) {
      logger.warn('[FinanceExpiry] Audit log warning:', auditErr.message);
    }

    if (sendEmail && (updatedLedger?.studentEmail || student?.email)) {
      try {
        const mailRes = await emailService.sendFinanceNotificationEmail({
          to: updatedLedger?.studentEmail || student?.email,
          studentName: updatedLedger?.studentName || student?.Name || student?.name || 'Student',
          courseName: resolvedName,
          currency: updatedLedger?.currency || 'INR',
          pendingAmount: roundCurrency(updatedLedger?.pendingAmount || 0),
          feeDeadline: endDate || updatedLedger?.enrollmentEndDate || null,
          noticeType: 'auto_denied',
          reason,
        });
        notified = Boolean(mailRes?.dispatched);
      } catch (mailErr) {
        logger.warn('[FinanceExpiry] Notice dispatch warning:', mailErr.message);
      }
    }
  }

  return {
    cutApplied,
    notified,
    ledger: updatedLedger,
  };
};

const shouldClearSettledFeeHold = (ledgerDoc, pendingAmount) => {
  if (!ledgerDoc || roundCurrency(pendingAmount) > 0) return false;
  if (ledgerDoc.accessStatus === 'denied_expired' || ledgerDoc.removedFromCourse === true) {
    return false;
  }
  return Boolean(
    ledgerDoc.feeAccessDenied === true ||
    ledgerDoc.accessStatus === 'denied_pending_fee'
  );
};

const applySettledFeeAccessClearToUpdate = ({
  ledgerDoc,
  pendingAmount,
  setFields,
  pushFields = null,
  reason = 'Cleared automatically upon fee settlement',
  actor = null,
  now = new Date(),
}) => {
  if (roundCurrency(pendingAmount) <= 0) {
    setFields.feeDeadline = null;
    setFields.autoDenyOnDeadline = false;
  }
  if (!shouldClearSettledFeeHold(ledgerDoc, pendingAmount)) {
    return false;
  }
  setFields.feeAccessDenied = false;
  setFields.accessStatus = 'active';
  setFields.feeAccessReason = '';
  setFields.lastAccessActionReason = reason;
  setFields.feeAccessUpdatedAt = now;
  setFields.feeAccessUpdatedBy = actor?._id ? String(actor._id) : null;
  setFields.feeAccessUpdatedByEmail = String(actor?.email || actor?.Email || '');
  if (pushFields) {
    pushFields.accessHistory = {
      $each: [
        {
          denied: false,
          accessStatus: 'active',
          reason,
          updatedBy: actor?._id ? String(actor._id) : null,
          updatedByEmail: String(actor?.email || actor?.Email || ''),
          updatedAt: now,
        },
      ],
      $slice: -25,
    };
  }
  return true;
};

const syncClearedCourseAccessOnStudent = async ({
  studentsCol,
  studentId,
  courseId,
  now = new Date(),
  sessionOpt = {},
}) => {
  if (!studentsCol || !studentId || !courseId || !ObjectId.isValid(studentId)) {
    return;
  }
  await studentsCol.updateOne(
    { _id: new ObjectId(studentId), 'course.courseId': String(courseId) },
    {
      $set: {
        'course.$.feeAccessDenied': false,
        'course.$.accessStatus': 'active',
        'course.$.feeAccessReason': '',
        'course.$.feeAccessUpdatedAt': now,
      },
    },
    sessionOpt
  );
};

/**
 * Automatically cut/deny access for any active student or course enrollment whose End_Date has passed.
 * Excludes records already deactivated as denied_expired so >200 historical expiries never starve newer ones.
 */
const runAutoCutExpiredEnrollments = async ({
  now = new Date(),
  limit = 200,
  studentId = null,
  courseId = null,
  sendEmail = false,
} = {}) => {
  const safeLimit = Math.min(500, Math.max(1, parseInt(limit, 10) || 200));
  const database = db.get();
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);

  const validStudentId = studentId && ObjectId.isValid(studentId) ? new ObjectId(studentId) : null;
  const validCourseId = courseId && ObjectId.isValid(courseId) ? String(courseId) : null;

  const studentQuery = {
    'account_Status.isDeleted': { $ne: true },
    ...(validStudentId ? { _id: validStudentId } : {}),
    $and: [
      {
        $or: [
          { End_Date: { $lt: now } },
          { 'course.End_Date': { $lt: now } },
        ],
      },
      ...(validStudentId
        ? []
        : [
            {
              $or: [
                { status: { $ne: false } },
                { 'course.accessStatus': { $ne: 'denied_expired' } },
                { 'course.feeAccessDenied': { $ne: true } },
              ],
            },
          ]),
    ],
  };

  const candidateStudents = await studentsCol
    .find(studentQuery, {
      projection: { Name: 1, name: 1, email: 1, Email: 1, End_Date: 1, status: 1, course: 1 },
    })
    .limit(safeLimit)
    .toArray();

  const studentIds = candidateStudents.map((s) => s._id).filter(Boolean);
  const activeLedgers = studentIds.length
    ? await ledgerCol
      .find({
        studentId: { $in: studentIds },
        removedFromCourse: { $ne: true },
        ...(validCourseId ? { courseId: new ObjectId(validCourseId) } : {}),
      })
      .toArray()
    : [];

  const ledgerByPair = new Map(
    activeLedgers.map((l) => [`${String(l.studentId)}:${String(l.courseId)}`, l])
  );

  let deniedCount = 0;
  let notifiedCount = 0;
  const deniedLedgerIds = [];
  const expiredStudentIds = [];

  for (const student of candidateStudents) {
    const sIdStr = String(student._id);
    const enrollments = Array.isArray(student.course) ? student.course : [];
    let anyActiveFutureCourse = false;
    let studentHadExpiredCourse = false;

    for (const enrollment of enrollments) {
      const cidStr = String(enrollment?.courseId || '').trim();
      if (!ObjectId.isValid(cidStr)) continue;
      const effectiveEnd = enrollment.End_Date || student.End_Date || null;
      if (isEnrollmentEndDateExpired(effectiveEnd, now)) {
        studentHadExpiredCourse = true;
        if (!validCourseId || validCourseId === cidStr) {
          const ledger = ledgerByPair.get(`${sIdStr}:${cidStr}`) || null;
          const res = await applyExpiredAccessCut({
            database,
            ledger,
            student,
            courseId: cidStr,
            courseName: enrollment.courseName || 'Course',
            endDate: effectiveEnd,
            now,
            reason: 'Enrollment end date expired',
            sendEmail,
          });
          if (res.cutApplied) {
            deniedCount += 1;
            if (res.ledger?._id) deniedLedgerIds.push(String(res.ledger._id));
            if (res.notified) notifiedCount += 1;
          }
        }
      } else if (effectiveEnd) {
        anyActiveFutureCourse = true;
      }
    }

    const studentRootExpired = isEnrollmentEndDateExpired(student.End_Date, now);
    if ((studentRootExpired || studentHadExpiredCourse) && !anyActiveFutureCourse && student.status !== false) {
      await studentsCol.updateOne(
        { _id: student._id, status: { $ne: false } },
        { $set: { status: false, updatedAt: now } }
      );
      expiredStudentIds.push(sIdStr);
    }
  }

  return {
    checkedStudents: candidateStudents.length,
    deniedCount,
    notifiedCount,
    deniedLedgerIds,
    expiredStudentIds,
    processedAt: now,
  };
};

/**
 * Idempotently ensure per-student per-course fee ledger records exist for all enrolled students,
 * processing students in batches (no 1,000-student limit).
 * Restores archived (`removedFromCourse: true`) ledgers cleanly when a student has been re-enrolled
 * in that course in `STUDENTS_COLLECTION.course`, while keeping active ledgers untouched.
 */
const syncStudentFeeLedgers = async ({ courseId = null, studentId = null, actor = null } = {}) => {
  const database = db.get();
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const coursesCol = database.collection(collection.COURSE_COLLECTION);
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);

  if (typeof ledgerCol.bulkWrite !== 'function') {
    return { synced: 0, restored: 0 };
  }

  const validCourseId = courseId && ObjectId.isValid(courseId) ? String(courseId) : null;
  const validStudentId = studentId && ObjectId.isValid(studentId) ? new ObjectId(studentId) : null;

  const studentMatch = {
    ...(validStudentId ? { _id: validStudentId } : {}),
    ...(validCourseId
      ? { 'course.courseId': validCourseId }
      : { course: { $exists: true, $not: { $size: 0 } } }),
  };

  const courses = await coursesCol
    .find(
      {},
      {
        projection: {
          name: 1,
          Total_Fees: 1,
          price: 1,
          courseFee: 1,
          currency: 1,
          feeDeadline: 1,
          autoDenyOnDeadline: 1,
        },
      }
    )
    .toArray();

  const courseMap = new Map(courses.map((c) => [c._id.toString(), c]));
  const now = new Date();
  let totalSynced = 0;
  let totalRestored = 0;

  const flushStudentBatch = async (batch) => {
    if (!batch.length) return;

    const batchStudentIds = batch.map((s) => s._id).filter(Boolean);
    const ledgerQuery = {
      studentId: { $in: batchStudentIds },
      ...(validCourseId ? { courseId: new ObjectId(validCourseId) } : {}),
    };

    const existingLedgers = typeof ledgerCol.find === 'function'
      ? await ledgerCol.find(ledgerQuery).toArray()
      : [];

    const existingMap = new Map(
      existingLedgers.map((l) => [`${String(l.studentId)}:${String(l.courseId)}`, l])
    );

    const bulkOps = [];
    const settledPairsToSync = [];
    let batchRestores = 0;

    for (const student of batch) {
      const enrollments = Array.isArray(student.course) ? student.course : [];
      const studentLedgers = existingLedgers.filter((l) => String(l.studentId) === String(student._id));
      const alreadyTrackedPaid = studentLedgers
        .filter((l) => l.removedFromCourse !== true)
        .reduce((sum, l) => roundCurrency(sum + Math.max(0, roundCurrency(l.paidAmount || 0))), 0);
      let remainingLegacyPaid = Math.max(
        0,
        roundCurrency(Math.max(0, roundCurrency(student.Paid_Amount || 0)) - alreadyTrackedPaid)
      );

      const seenStudentCourses = new Set();
      for (const enrollment of enrollments) {
        const cIdStr = String(enrollment.courseId || '');
        if (!ObjectId.isValid(cIdStr)) continue;
        if (validCourseId && validCourseId !== cIdStr) continue;
        if (seenStudentCourses.has(cIdStr)) continue;
        seenStudentCourses.add(cIdStr);

        const pairKey = `${String(student._id)}:${cIdStr}`;
        const existingLedger = existingMap.get(pairKey);
        const courseDoc = courseMap.get(cIdStr);
        const canonicalCourseFee = courseDoc ? resolveCourseFee(courseDoc) : 0;
        const rawFee = courseDoc
          ? canonicalCourseFee
          : Math.max(0, roundCurrency(enrollment.courseFee ?? 0));

        const sName = String(student.Name || student.name || 'Student').trim();
        const sEmail = String(student.email || student.Email || '').trim().toLowerCase();
        const cName = String(courseDoc?.name || enrollment.courseName || 'Course').trim();
        const currency = String(courseDoc?.currency || existingLedger?.currency || 'INR').toUpperCase();

        if (existingLedger && existingLedger.removedFromCourse === true) {
          const balances = computeLedgerBalances({
            courseFee: rawFee,
            discount: existingLedger.discount || 0,
            paidAmount: existingLedger.paidAmount || 0,
          });

          bulkOps.push({
            updateOne: {
              filter: { _id: existingLedger._id, removedFromCourse: true },
              update: {
                $set: {
                  studentName: sName,
                  studentEmail: sEmail,
                  studentPhone: String(student.Phone_Number || ''),
                  courseName: cName,
                  currency,
                  courseFee: balances.courseFee,
                  discount: balances.discount,
                  netFee: balances.netFee,
                  paidAmount: balances.paidAmount,
                  pendingAmount: balances.pendingAmount,
                  status: balances.status,
                  removedFromCourse: false,
                  accessStatus: 'active',
                  feeAccessDenied: false,
                  feeAccessReason: '',
                  removalReason: '',
                  removedAt: null,
                  removedBy: null,
                  removedByName: '',
                  removedByEmail: '',
                  autoDeniedAt: null,
                  feeDeadline: balances.pendingAmount > 0 ? (courseDoc?.feeDeadline || null) : null,
                  autoDenyOnDeadline: Boolean(
                    balances.pendingAmount > 0 && courseDoc?.feeDeadline && courseDoc?.autoDenyOnDeadline
                  ),
                  enrollmentStartDate: enrollment.Start_Date || student.Start_Date || null,
                  enrollmentEndDate: enrollment.End_Date || student.End_Date || null,
                  reenrolledAt: now,
                  updatedAt: now,
                },
                $push: {
                  accessHistory: {
                    $each: [
                      {
                        denied: false,
                        accessStatus: 'reenrolled',
                        reason: 'Student re-enrolled in course; fee ledger reactivated.',
                        updatedBy: actor?._id ? String(actor._id) : null,
                        updatedByEmail: String(actor?.email || actor?.Email || ''),
                        updatedAt: now,
                      },
                    ],
                    $slice: -25,
                  },
                },
              },
            },
          });
          batchRestores += 1;
          continue;
        }

        if (existingLedger) {
          const existingFee =
            existingLedger.courseFee !== undefined && existingLedger.courseFee !== null
              ? Math.max(0, roundCurrency(existingLedger.courseFee))
              : rawFee;
          const healed = computeLedgerBalances({
            courseFee: existingFee,
            discount: existingLedger.discount || 0,
            paidAmount: existingLedger.paidAmount || 0,
          });
          const shouldAutoRestoreSettled = shouldClearSettledFeeHold(
            existingLedger,
            healed.pendingAmount
          );

          const needsBalanceHeal =
            existingLedger.courseFee === undefined ||
            roundCurrency(existingLedger.discount) !== healed.discount ||
            roundCurrency(existingLedger.netFee) !== healed.netFee ||
            roundCurrency(existingLedger.pendingAmount) !== healed.pendingAmount ||
            existingLedger.status !== healed.status ||
            shouldAutoRestoreSettled;

          if (needsBalanceHeal) {
            const healSet = {
              courseFee: healed.courseFee,
              discount: healed.discount,
              netFee: healed.netFee,
              paidAmount: healed.paidAmount,
              pendingAmount: healed.pendingAmount,
              status: healed.status,
              updatedAt: now,
            };
            const healPush = {};
            const restoredAccess = applySettledFeeAccessClearToUpdate({
              ledgerDoc: existingLedger,
              pendingAmount: healed.pendingAmount,
              setFields: healSet,
              pushFields: healPush,
              reason: 'Settled upon balance reconciliation',
              actor: null,
              now,
            });
            const updateSpec = { $set: healSet };
            if (Object.keys(healPush).length > 0) {
              updateSpec.$push = healPush;
            }
            if (restoredAccess) {
              settledPairsToSync.push({ studentId: student._id, courseId: cIdStr });
            }
            bulkOps.push({
              updateOne: {
                filter: { _id: existingLedger._id, removedFromCourse: { $ne: true } },
                update: updateSpec,
              },
            });
          }
          continue;
        }

        const clampedPaid = Math.min(Math.max(0, roundCurrency(rawFee)), remainingLegacyPaid);
        remainingLegacyPaid = Math.max(0, roundCurrency(remainingLegacyPaid - clampedPaid));
        const balances = computeLedgerBalances({
          courseFee: rawFee,
          discount: 0,
          paidAmount: clampedPaid,
        });

        const initialPayments = clampedPaid > 0
          ? [
            {
              _id: new ObjectId(),
              amount: clampedPaid,
              method: 'other',
              reference: 'LEGACY-IMPORT',
              note: 'Initial paid amount migrated from enrollment record',
              paidAt: student.updatedAt || now,
              recordedBy: null,
              recordedByName: 'System',
              recordedByEmail: '',
            },
          ]
          : [];

        bulkOps.push({
          updateOne: {
            filter: { studentId: student._id, courseId: new ObjectId(cIdStr) },
            update: {
              $setOnInsert: {
                studentId: student._id,
                courseId: new ObjectId(cIdStr),
                studentName: sName,
                studentEmail: sEmail,
                studentPhone: String(student.Phone_Number || ''),
                courseName: cName,
                currency,
                courseFee: balances.courseFee,
                discount: balances.discount,
                netFee: balances.netFee,
                paidAmount: balances.paidAmount,
                pendingAmount: balances.pendingAmount,
                status: balances.status,
                removedFromCourse: false,
                feeDeadline: balances.pendingAmount > 0 ? (courseDoc?.feeDeadline || null) : null,
                autoDenyOnDeadline: Boolean(
                  balances.pendingAmount > 0 && courseDoc?.feeDeadline && courseDoc?.autoDenyOnDeadline
                ),
                enrollmentStartDate: enrollment.Start_Date || student.Start_Date || null,
                enrollmentEndDate: enrollment.End_Date || student.End_Date || null,
                payments: initialPayments,
                createdAt: now,
                updatedAt: now,
              },
            },
            upsert: true,
          },
        });
      }
    }

    if (!bulkOps.length) return;

    const res = await ledgerCol.bulkWrite(bulkOps, { ordered: false });
    for (const pair of settledPairsToSync) {
      await syncClearedCourseAccessOnStudent({
        studentsCol,
        studentId: pair.studentId,
        courseId: pair.courseId,
        now,
      });
    }
    totalSynced += res?.upsertedCount || 0;
    totalRestored += batchRestores > 0 ? Math.min(batchRestores, res?.modifiedCount ?? batchRestores) : 0;
  };

  const cursor = studentsCol.find(studentMatch, {
    projection: {
      Name: 1,
      name: 1,
      email: 1,
      Email: 1,
      Phone_Number: 1,
      Paid_Amount: 1,
      Start_Date: 1,
      End_Date: 1,
      course: 1,
      updatedAt: 1,
    },
  });

  if (typeof cursor.batchSize === 'function') {
    cursor.batchSize(SYNC_BATCH_SIZE);
  }

  if (typeof cursor.hasNext === 'function' && typeof cursor.next === 'function') {
    let batch = [];
    while (await cursor.hasNext()) {
      batch.push(await cursor.next());
      if (batch.length >= SYNC_BATCH_SIZE) {
        await flushStudentBatch(batch);
        batch = [];
      }
    }
    if (batch.length) {
      await flushStudentBatch(batch);
    }
  } else {
    const students = await cursor.toArray();
    for (let i = 0; i < students.length; i += SYNC_BATCH_SIZE) {
      await flushStudentBatch(students.slice(i, i + SYNC_BATCH_SIZE));
    }
  }

  await runAutoCutExpiredEnrollments({ now, courseId: validCourseId, studentId });

  return { synced: totalSynced, restored: totalRestored };
};

/**
 * List student course fee ledgers with filters, status summary, and pagination.
 */
const getStudentLedgers = async ({
  search = '',
  courseId = 'all',
  status = 'all',
  access = 'all',
  includeRemoved = false,
  page = 1,
  limit = 25,
} = {}) => {
  await syncStudentFeeLedgers({ courseId: courseId !== 'all' ? courseId : null });

  const database = db.get();
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const { page: safePage, limit: safeLimit, skip } = normalizePagination(
    { page, limit },
    { defaultLimit: 25, maxLimit: 200 }
  );

  const query = {};
  if (courseId && courseId !== 'all' && ObjectId.isValid(courseId)) {
    query.courseId = new ObjectId(courseId);
  }

  const normalizedStatus = String(status || 'all').toLowerCase();
  if (normalizedStatus === 'removed') {
    query.removedFromCourse = true;
  } else {
    if (!includeRemoved) {
      query.removedFromCourse = { $ne: true };
    }
    if (normalizedStatus === 'pending_fee') {
      query.pendingAmount = { $gt: 0 };
    } else if (normalizedStatus === 'denied') {
      query.feeAccessDenied = true;
    } else if (normalizedStatus !== 'all' && ALLOWED_FEE_STATUSES.has(normalizedStatus)) {
      query.status = normalizedStatus;
    }
  }

  const normalizedAccess = String(access || 'all').toLowerCase();
  if (normalizedAccess === 'denied') {
    query.feeAccessDenied = true;
  } else if (normalizedAccess === 'active') {
    query.feeAccessDenied = { $ne: true };
  }

  const cleanSearch = String(search || '').trim();
  if (cleanSearch) {
    const regex = new RegExp(escapeRegex(cleanSearch), 'i');
    query.$or = [
      { studentName: regex },
      { studentEmail: regex },
      { studentPhone: regex },
      { courseName: regex },
    ];
  }

  const [docs, total, aggStats] = await Promise.all([
    ledgerCol
      .find(query)
      .sort({ updatedAt: -1, _id: -1 })
      .skip(skip)
      .limit(safeLimit)
      .toArray(),
    ledgerCol.countDocuments(query),
    ledgerCol
      .aggregate([
        ...(Object.keys(query).length ? [{ $match: query }] : []),
      {
        $group: {
          _id: null,
          totalCollected: { $sum: { $ifNull: ['$paidAmount', 0] } },
          totalPending: { $sum: { $ifNull: ['$pendingAmount', 0] } },
          paidCount: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, 1, 0] } },
          partialCount: { $sum: { $cond: [{ $eq: ['$status', 'partial'] }, 1, 0] } },
          pendingCount: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, 1, 0] } },
          deniedCount: { $sum: { $cond: [{ $eq: ['$feeAccessDenied', true] }, 1, 0] } },
        },
      },
    ])
    .toArray(),
  ]);

  // Enrich page ledgers with lightweight student contact/enrollment metadata
  const pageStudentIds = [...new Set(docs.map((d) => d.studentId).filter((id) => id && ObjectId.isValid(id)).map((id) => new ObjectId(id)))];
  const studentMetaMap = new Map();
  if (pageStudentIds.length) {
    const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
    const metaDocs = await studentsCol
      .find(
        { _id: { $in: pageStudentIds } },
        { projection: { Phone_Number: 1, username: 1, Start_Date: 1, End_Date: 1, account_Status: 1, course: 1 } }
      )
      .toArray();
    for (const sDoc of metaDocs) {
      studentMetaMap.set(String(sDoc._id), sDoc);
    }
  }

  const rawStats = aggStats[0] || {};
  const ledgers = docs.map((d) => {
    const feeAccessDenied = Boolean(d.feeAccessDenied);
    const removedFromCourse = Boolean(d.removedFromCourse);
    const sMeta = studentMetaMap.get(String(d.studentId));
    const courseEnrollment = Array.isArray(sMeta?.course)
      ? sMeta.course.find((c) => String(c.courseId) === String(d.courseId))
      : null;
    const enrollmentEndDate = courseEnrollment?.End_Date || sMeta?.End_Date || d.enrollmentEndDate || null;
    const isEnrollmentExpired = d.accessStatus === 'denied_expired' || isEnrollmentEndDateExpired(enrollmentEndDate);
    const normalized = computeLedgerBalances({
      courseFee: d.courseFee ?? Math.max(0, (d.netFee || 0) + (d.discount || 0)),
      discount: d.discount || 0,
      paidAmount: d.paidAmount || 0,
    });
    return {
      _id: String(d._id),
      studentId: String(d.studentId),
      courseId: String(d.courseId),
      studentName: d.studentName || 'Student',
      studentEmail: d.studentEmail || '',
      studentPhone: d.studentPhone || String(sMeta?.Phone_Number || ''),
      username: String(sMeta?.username || ''),
      enrollmentStartDate: courseEnrollment?.Start_Date || sMeta?.Start_Date || d.enrollmentStartDate || null,
      enrollmentEndDate,
      isEnrollmentExpired,
      enrollmentDuration: String(courseEnrollment?.duration || ''),
      courseName: d.courseName || 'Course',
      currency: d.currency || 'INR',
      courseFee: normalized.courseFee,
      discount: normalized.discount,
      netFee: normalized.netFee,
      paidAmount: normalized.paidAmount,
      pendingAmount: normalized.pendingAmount,
      status: removedFromCourse ? (d.status || 'removed') : normalized.status,
      feeAccessDenied,
      accessStatus: d.accessStatus || (feeAccessDenied ? 'denied_pending_fee' : 'active'),
      feeAccessReason: d.feeAccessReason || '',
      feeAccessUpdatedAt: d.feeAccessUpdatedAt || null,
      removedFromCourse,
      removalReason: d.removalReason || '',
      removedAt: d.removedAt || null,
      removedByEmail: d.removedByEmail || '',
      feeDeadline: d.feeDeadline || null,
      autoDenyOnDeadline: Boolean(d.autoDenyOnDeadline),
      autoDeniedAt: d.autoDeniedAt || null,
      lastReminderSentAt: d.lastReminderSentAt || null,
      reminderCount: Number(d.reminderCount || 0),
      reminderHistory: Array.isArray(d.reminderHistory) ? d.reminderHistory.slice(-10) : [],
      payments: Array.isArray(d.payments) ? d.payments : [],
      paymentCount: Array.isArray(d.payments) ? d.payments.length : 0,
      lastPaymentAt: d.lastPaymentAt || null,
      updatedAt: d.updatedAt || d.createdAt || null,
    };
  });

  return {
    ledgers,
    stats: {
      totalCollected: roundCurrency(rawStats.totalCollected || 0),
      totalPending: roundCurrency(rawStats.totalPending || 0),
      paidCount: rawStats.paidCount || 0,
      partialCount: rawStats.partialCount || 0,
      pendingCount: rawStats.pendingCount || 0,
      deniedCount: rawStats.deniedCount || 0,
    },
    pagination: buildPaginationMeta(safePage, safeLimit, total),
  };
};

/**
 * True All-Students directory merged with per-student fee ledgers, filter-scoped KPIs, and pagination.
 * Includes students with zero active courses as well as enrolled/removed students.
 */
const getStudentsFeeSummary = async ({
  search = '',
  courseId = 'all',
  status = 'all',
  access = 'all',
  includeRemoved = false,
  page = 1,
  limit = 25,
} = {}) => {
  const validCourseId = courseId && courseId !== 'all' && ObjectId.isValid(courseId) ? String(courseId) : null;
  await syncStudentFeeLedgers({ courseId: validCourseId });

  const database = db.get();
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const { page: safePage, limit: safeLimit, skip } = normalizePagination(
    { page, limit },
    { defaultLimit: 25, maxLimit: 200 }
  );

  const normalizedStatus = String(status || 'all').trim().toLowerCase();
  const normalizedAccess = String(access || 'all').trim().toLowerCase();
  const cleanSearch = String(search || '').trim();
  const searchLower = cleanSearch.toLowerCase();

  const ledgerMatch = {};
  if (validCourseId) {
    ledgerMatch.courseId = new ObjectId(validCourseId);
  }
  if (normalizedStatus === 'removed') {
    ledgerMatch.removedFromCourse = true;
  } else if (!includeRemoved) {
    ledgerMatch.removedFromCourse = { $ne: true };
  }

  const allMatchingLedgers = await ledgerCol
    .find(ledgerMatch, {
      projection: {
        studentId: 1,
        courseId: 1,
        studentName: 1,
        studentEmail: 1,
        studentPhone: 1,
        courseName: 1,
        currency: 1,
        courseFee: 1,
        discount: 1,
        netFee: 1,
        paidAmount: 1,
        pendingAmount: 1,
        status: 1,
        feeAccessDenied: 1,
        accessStatus: 1,
        feeAccessReason: 1,
        enrollmentEndDate: 1,
        removedFromCourse: 1,
        feeDeadline: 1,
        autoDenyOnDeadline: 1,
        dueDate: 1,
        payments: 1,
        updatedAt: 1,
      },
    })
    .toArray();

  // Also count removed courses per student when not explicitly viewing removed-only
  const removedCountMap = new Map();
  if (normalizedStatus !== 'removed') {
    const removedMatch = {
      removedFromCourse: true,
      ...(validCourseId ? { courseId: new ObjectId(validCourseId) } : {}),
    };
    const removedDocs = await ledgerCol
      .find(removedMatch, { projection: { studentId: 1 } })
      .toArray();
    for (const rd of removedDocs) {
      const k = String(rd.studentId);
      removedCountMap.set(k, (removedCountMap.get(k) || 0) + 1);
    }
  }

  const ledgersByStudent = new Map();
  const ledgerStudentObjectIds = [];
  const seenLedgerStudentIdStrs = new Set();

  for (const l of allMatchingLedgers) {
    const sKey = String(l.studentId);
    if (!ledgersByStudent.has(sKey)) {
      ledgersByStudent.set(sKey, []);
    }
    ledgersByStudent.get(sKey).push(l);
    if (l.studentId && ObjectId.isValid(l.studentId) && !seenLedgerStudentIdStrs.has(sKey)) {
      seenLedgerStudentIdStrs.add(sKey);
      ledgerStudentObjectIds.push(new ObjectId(l.studentId));
    }
  }

  const directoryQuery = {
    'account_Status.isDeleted': { $ne: true },
    $or: [
      { primaryRole: 'STUDENT' },
      { primaryRole: { $exists: false }, role: { $in: ['student', 'STUDENT'] } },
      { course: { $exists: true, $not: { $size: 0 } } },
      ...(ledgerStudentObjectIds.length ? [{ _id: { $in: ledgerStudentObjectIds } }] : []),
    ],
  };

  const directoryStudents = await studentsCol
    .find(directoryQuery, {
      projection: {
        Name: 1,
        name: 1,
        email: 1,
        Email: 1,
        Phone_Number: 1,
        username: 1,
        account_Status: 1,
        course: 1,
        Start_Date: 1,
        End_Date: 1,
        Duration: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    })
    .toArray();

  const directoryById = new Map(directoryStudents.map((s) => [String(s._id), s]));

  // Include any orphaned ledger studentIds not in directoryStudents cleanly
  const combinedKeys = new Set([...directoryById.keys(), ...ledgersByStudent.keys()]);
  const summaries = [];

  for (const sIdStr of combinedKeys) {
    const sDoc = directoryById.get(sIdStr) || null;
    const studentLedgers = ledgersByStudent.get(sIdStr) || [];

    // When courseId is selected, skip students without a ledger in that course
    if (validCourseId && studentLedgers.length === 0) continue;

    let totalBilled = 0;
    let totalDiscount = 0;
    let totalPaid = 0;
    let totalPending = 0;
    let deniedCount = 0;
    let expiredCount = 0;
    let paidCoursesCount = 0;
    let earliestDeadline = null;
    let latestUpdated = sDoc?.updatedAt || sDoc?.createdAt || null;

    const courseSummaries = studentLedgers.map((l) => {
      const normalized = computeLedgerBalances({
        courseFee: l.courseFee ?? Math.max(0, (l.netFee || 0) + (l.discount || 0)),
        discount: l.discount || 0,
        paidAmount: l.paidAmount || 0,
      });
      const netFee = normalized.netFee;
      const discount = normalized.discount;
      const paidAmount = normalized.paidAmount;
      const pendingAmount = normalized.pendingAmount;
      const lStatus = l.removedFromCourse ? (l.status || 'removed') : normalized.status;
      const denied = Boolean(l.feeAccessDenied);
      const matchedCourseEnrollment = Array.isArray(sDoc?.course)
        ? sDoc.course.find((ce) => String(ce.courseId) === String(l.courseId))
        : null;
      const enrollmentEndDate = matchedCourseEnrollment?.End_Date || sDoc?.End_Date || l.enrollmentEndDate || null;
      const isExpired = l.accessStatus === 'denied_expired' || isEnrollmentEndDateExpired(enrollmentEndDate);
      const dl = l.feeDeadline || l.dueDate || null;

      totalBilled = roundCurrency(totalBilled + netFee);
      totalDiscount = roundCurrency(totalDiscount + discount);
      totalPaid = roundCurrency(totalPaid + paidAmount);
      totalPending = roundCurrency(totalPending + pendingAmount);
      if (denied) deniedCount += 1;
      if (isExpired) expiredCount += 1;
      if (lStatus === 'paid') paidCoursesCount += 1;
      if (dl && (!earliestDeadline || new Date(dl) < new Date(earliestDeadline))) {
        earliestDeadline = dl;
      }
      if (l.updatedAt && (!latestUpdated || new Date(l.updatedAt) > new Date(latestUpdated))) {
        latestUpdated = l.updatedAt;
      }

      return {
        ledgerId: String(l._id),
        courseId: String(l.courseId),
        courseName: l.courseName || 'Course',
        currency: String(l.currency || 'INR').toUpperCase(),
        courseFee: roundCurrency(l.courseFee || 0),
        discount,
        netFee,
        paidAmount,
        pendingAmount,
        paymentCount: Array.isArray(l.payments) ? l.payments.length : 0,
        payments: Array.isArray(l.payments) ? l.payments : [],
        feeDeadline: l.feeDeadline || l.dueDate || null,
        enrollmentEndDate,
        autoDenyOnDeadline: Boolean(l.autoDenyOnDeadline),
        removedFromCourse: Boolean(l.removedFromCourse),
        status: lStatus,
        feeAccessDenied: denied,
        accessStatus: l.accessStatus || (denied ? 'denied_pending_fee' : 'active'),
        feeAccessReason: l.feeAccessReason || '',
        isExpired,
      };
    });

    const coursesCount = courseSummaries.length;
    const removedCoursesCount = removedCountMap.get(sIdStr) || (normalizedStatus === 'removed' ? coursesCount : 0);
    const overallStatus = coursesCount === 0
      ? 'no_courses'
      : (normalizedStatus === 'removed'
        ? 'removed'
        : computeFeeStatus(totalBilled, totalPaid, totalPending));

    const firstLedger = studentLedgers[0] || {};
    const studentName = String(sDoc?.Name || sDoc?.name || firstLedger.studentName || 'Student').trim();
    const studentEmail = String(sDoc?.email || sDoc?.Email || firstLedger.studentEmail || '').trim().toLowerCase();
    const studentPhone = String(sDoc?.Phone_Number || firstLedger.studentPhone || '').trim();
    const username = String(sDoc?.username || '').trim();
    const currency = String(firstLedger.currency || 'INR').toUpperCase();
    const accountActive = sDoc ? (!sDoc.account_Status?.isBlocked && sDoc.account_Status?.isActive !== false) : true;
    const accountVerified = sDoc ? Boolean(sDoc.account_Status?.isVerified) : false;

    // Apply search filter across identity + courses
    if (searchLower) {
      const courseNames = courseSummaries.map((c) => c.courseName.toLowerCase()).join(' ');
      const haystack = `${studentName} ${studentEmail} ${studentPhone} ${username} ${courseNames}`.toLowerCase();
      if (!haystack.includes(searchLower)) continue;
    }

    // Apply status filter
    if (normalizedStatus === 'pending_fee' && totalPending <= 0) continue;
    if (normalizedStatus === 'denied' && deniedCount <= 0) continue;
    if (normalizedStatus === 'no_courses' && coursesCount !== 0) continue;
    if (normalizedStatus === 'removed' && coursesCount === 0) continue;
    if (ALLOWED_FEE_STATUSES.has(normalizedStatus) && overallStatus !== normalizedStatus) continue;

    // Apply access filter
    if (normalizedAccess === 'denied' && deniedCount <= 0) continue;
    if (normalizedAccess === 'active' && (deniedCount > 0 || !accountActive)) continue;

    summaries.push({
      studentId: sIdStr,
      studentName,
      studentEmail,
      studentPhone,
      username,
      accountActive,
      accountVerified,
      startDate: sDoc?.Start_Date || null,
      endDate: sDoc?.End_Date || null,
      duration: String(sDoc?.Duration || '').trim(),
      currency,
      coursesCount,
      removedCoursesCount,
      paidCoursesCount,
      totalBilled,
      totalDiscount,
      totalPaid,
      totalPending,
      deniedCount,
      expiredCount,
      isExpired: expiredCount > 0 || isEnrollmentEndDateExpired(sDoc?.End_Date),
      earliestDeadline,
      overallStatus,
      updatedAt: latestUpdated,
      courseSummaries,
    });
  }

  // Sort: pending dues descending, then courses count descending, then recently updated
  summaries.sort((a, b) => {
    if (b.totalPending !== a.totalPending) return b.totalPending - a.totalPending;
    if (b.coursesCount !== a.coursesCount) return b.coursesCount - a.coursesCount;
    const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    return tb - ta;
  });

  // Compute filter-scoped stats across all matched summaries
  const scopedStats = {
    totalStudents: summaries.length,
    totalCollected: 0,
    totalPending: 0,
    paidCount: 0,
    partialCount: 0,
    pendingCount: 0,
    deniedCount: 0,
    noCoursesCount: 0,
  };
  for (const s of summaries) {
    scopedStats.totalCollected = roundCurrency(scopedStats.totalCollected + s.totalPaid);
    scopedStats.totalPending = roundCurrency(scopedStats.totalPending + s.totalPending);
    if (s.overallStatus === 'paid') scopedStats.paidCount += 1;
    else if (s.overallStatus === 'partial') scopedStats.partialCount += 1;
    else if (s.overallStatus === 'pending') scopedStats.pendingCount += 1;
    else if (s.overallStatus === 'no_courses') scopedStats.noCoursesCount += 1;
    if (s.deniedCount > 0) scopedStats.deniedCount += 1;
  }

  const total = summaries.length;
  const students = summaries.slice(skip, skip + safeLimit);

  return {
    students,
    stats: scopedStats,
    pagination: buildPaginationMeta(safePage, safeLimit, total),
  };
};

/**
 * Record an atomic payment against a student's fee ledger.
 * Uses MongoDB transaction with atomic conditional pendingAmount guard + standalone fallback.
 */
const recordStudentPayment = async (ledgerId, { amount, method = 'cash', reference = '', note = '', reason = '' } = {}, actor = null) => {
  if (!ObjectId.isValid(ledgerId)) {
    throw new Error('Invalid student fee ledger identifier.');
  }

  const rawAmount = Number(amount);
  const paymentAmount = roundCurrency(rawAmount);
  if (!Number.isFinite(rawAmount) || paymentAmount <= 0) {
    throw new Error('Payment amount must be a positive number.');
  }

  const normalizedMethod = String(method || 'cash').trim().toLowerCase();
  if (!ALLOWED_PAYMENT_METHODS.has(normalizedMethod)) {
    throw new Error('Invalid payment method.');
  }

  const cleanReference = String(reference || '').trim().slice(0, 100);
  const cleanNote = requireMandatoryNote(note || reason, 'A payment note/reason is required.', 300);

  const database = db.get();
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const lId = new ObjectId(ledgerId);
  const now = new Date();

  const paymentEntry = {
    _id: new ObjectId(),
    amount: paymentAmount,
    method: normalizedMethod,
    reference: cleanReference,
    note: cleanNote,
    paidAt: now,
    recordedBy: actor?._id ? String(actor._id) : null,
    recordedByName: String(actor?.name || actor?.Name || 'Finance'),
    recordedByEmail: String(actor?.email || actor?.Email || ''),
  };

  return runWithOptionalTransaction(async (session) => {
    const sessionOpt = session ? { session } : {};

    const updateRes = await ledgerCol.findOneAndUpdate(
      { _id: lId, pendingAmount: { $gte: paymentAmount } },
      {
        $inc: { paidAmount: paymentAmount, pendingAmount: -paymentAmount },
        $push: { payments: paymentEntry },
        $set: { updatedAt: now, lastPaymentAt: now, lastPaymentNote: cleanNote },
      },
      { returnDocument: 'after', ...sessionOpt }
    );

    const updated = unwrapFindOneAndUpdateDoc(updateRes);
    if (!updated) {
      const existing = await ledgerCol.findOne(
        { _id: lId },
        { projection: { pendingAmount: 1, netFee: 1, paidAmount: 1 }, ...sessionOpt }
      );
      if (!existing) {
        throw new Error('Student fee ledger not found.');
      }
      const availablePending = roundCurrency(existing.pendingAmount || 0);
      throw new Error(
        `Payment of ${paymentAmount} exceeds remaining pending balance (${availablePending}).`
      );
    }

    const netFee = Math.max(0, roundCurrency(updated.netFee ?? ((updated.courseFee || 0) - (updated.discount || 0))));
    const newPaidAmount = roundCurrency(updated.paidAmount || 0);
    const newPendingAmount = Math.max(0, roundCurrency(netFee - newPaidAmount));
    const nextStatus = computeFeeStatus(netFee, newPaidAmount, newPendingAmount);

    const finalizeFilter = session
      ? { _id: lId }
      : { _id: lId, paidAmount: updated.paidAmount };

    const finalizeSet = {
      netFee,
      paidAmount: newPaidAmount,
      pendingAmount: newPendingAmount,
      status: nextStatus,
      updatedAt: now,
    };
    const finalizePush = {};
    const accessRestored = applySettledFeeAccessClearToUpdate({
      ledgerDoc: updated,
      pendingAmount: newPendingAmount,
      setFields: finalizeSet,
      pushFields: finalizePush,
      reason: cleanNote || 'Cleared automatically upon full fee payment',
      actor,
      now,
    });

    const finalizeUpdate = { $set: finalizeSet };
    if (Object.keys(finalizePush).length > 0) {
      finalizeUpdate.$push = finalizePush;
    }

    await ledgerCol.updateOne(
      finalizeFilter,
      finalizeUpdate,
      sessionOpt
    );

    if (accessRestored && updated.studentId && updated.courseId) {
      await syncClearedCourseAccessOnStudent({
        studentsCol,
        studentId: updated.studentId,
        courseId: updated.courseId,
        now,
        sessionOpt,
      });
    }

    if (updated.studentId && ObjectId.isValid(updated.studentId)) {
      await reconcileStudentPaidAmount(updated.studentId, sessionOpt);
    }

    return {
      ledgerId: lId.toString(),
      studentId: updated.studentId ? String(updated.studentId) : '',
      studentName: updated.studentName || 'Student',
      studentEmail: updated.studentEmail || '',
      courseId: updated.courseId ? String(updated.courseId) : '',
      courseName: updated.courseName || 'Course',
      payment: paymentEntry,
      netFee,
      paidAmount: newPaidAmount,
      pendingAmount: newPendingAmount,
      status: nextStatus,
      accessRestored,
    };
  });
};

/**
 * Reconcile `STUDENTS_COLLECTION.Paid_Amount` directly from the sum of `paidAmount`
 * across all active (`removedFromCourse !== true`) fee ledgers for a student.
 */
const reconcileStudentPaidAmount = async (studentId, sessionOpt = {}) => {
  if (!ObjectId.isValid(studentId)) return 0;

  const database = db.get();
  const sId = new ObjectId(studentId);
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);

  const activeLedgers = await ledgerCol
    .find(
      { studentId: sId, removedFromCourse: { $ne: true } },
      { projection: { paidAmount: 1 }, ...sessionOpt }
    )
    .toArray();

  const totalPaid = roundCurrency(
    activeLedgers.reduce((sum, l) => sum + Math.max(0, roundCurrency(l.paidAmount || 0)), 0)
  );

  await studentsCol.updateOne(
    { _id: sId },
    {
      $set: {
        Paid_Amount: totalPaid,
        updatedAt: new Date(),
      },
    },
    sessionOpt
  );

  return totalPaid;
};

const isEnrollmentEndDateExpired = (endDate, now = new Date()) => {
  if (!endDate) return false;
  const rawStr = String(endDate).trim();
  if (!rawStr) return false;
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(rawStr)
    ? new Date(`${rawStr}T23:59:59.999Z`)
    : new Date(endDate);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.getTime() < now.getTime();
};

const parseEnrollmentDateBoundary = (rawValue, boundary = 'start') => {
  const str = String(rawValue ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return new Date(`${str}T${boundary === 'end' ? '23:59:59.999Z' : '00:00:00.000Z'}`);
  }
  return new Date(str);
};

const parseEnrollmentDates = (startRaw, endRaw, { defaultStart = new Date(), allowPreserve = false, requireBoth = false } = {}) => {
  const hasStart = startRaw !== undefined && startRaw !== null && String(startRaw).trim() !== '';
  const hasEnd = endRaw !== undefined && endRaw !== null && String(endRaw).trim() !== '';

  if (!hasStart && !hasEnd) {
    if (allowPreserve && !requireBoth) return null;
    if (requireBoth) {
      throw new Error('Please provide both Start Date and End Date.');
    }
    const startDate = new Date(defaultStart);
    const endDate = new Date(startDate.getTime() + 365 * 24 * 60 * 60 * 1000);
    return { startDate, endDate };
  }

  if (hasStart !== hasEnd) {
    throw new Error('Please provide both Start Date and End Date.');
  }

  const startDate = parseEnrollmentDateBoundary(startRaw, 'start');
  const endDate = parseEnrollmentDateBoundary(endRaw, 'end');
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || endDate < startDate) {
    throw new Error('Invalid course date range. End date must be on or after start date.');
  }

  return { startDate, endDate };
};

const buildFinanceCourseEnrollment = (course, dates, duration, existingCourse = null) => {
  const totalClasses = (course.chapters || []).reduce(
    (total, chapter) => total + (chapter.classes || []).length,
    0
  );
  const previousProgress = existingCourse?.learningProgress || {};
  const watchedClasses = Math.min(Number(previousProgress.watchedClasses) || 0, totalClasses);
  const completionPercent = totalClasses ? Math.round((watchedClasses / totalClasses) * 100) : 0;
  const canonicalFee = resolveCourseFee(course);

  return {
    courseId: course._id.toString(),
    courseName: course.name || existingCourse?.courseName || 'Course',
    courseFee: canonicalFee,
    Start_Date: dates.startDate,
    End_Date: dates.endDate,
    duration: String(duration || course.duration || existingCourse?.duration || '').trim(),
    learningProgress: {
      totalClasses,
      watchedClasses,
      completionPercent,
      streak: Number(previousProgress.streak) || 0,
      averageWatchTime: previousProgress.averageWatchTime || '0 mins',
      certificateEligible: completionPercent >= 90,
    },
  };
};

/**
 * Create a new student or enroll an existing student into a course from the Finance Panel
 * with validated fee breakdown (courseFee, discount, paidAmount, pendingAmount).
 */
/**
 * Normalize single-course (`courseId`) or multi-course (`courses` / `courseIds`)
 * payloads into deduplicated per-course enrollment entries.
 */
const normalizeCourseEnrollmentSelections = (payload = {}) => {
  let rawCourses = payload.courses ?? payload.courseSelections;
  if (typeof rawCourses === 'string') {
    try {
      rawCourses = JSON.parse(rawCourses);
    } catch (e) {
      rawCourses = null;
    }
  }

  const defaultMethod = String(payload.method ?? payload.paymentMethod ?? 'cash').trim().toLowerCase() || 'cash';
  const defaultReference = String(payload.reference || '').trim().slice(0, 100);
  const defaultNote = String(payload.note ?? payload.reason ?? '').trim().slice(0, 300);
  const defaultDiscountNote = String(payload.discountNote || '').trim().slice(0, 300);

  if (Array.isArray(rawCourses) && rawCourses.length > 0) {
    const seen = new Set();
    return {
      mode: 'per_course',
      note: defaultNote,
      items: rawCourses.map((entry) => {
        const cId = String(entry?.courseId || entry?._id || '').trim();
        if (!ObjectId.isValid(cId)) {
          throw new Error('Please select a valid course.');
        }
        if (seen.has(cId)) {
          throw new Error('Duplicate course selection is not allowed.');
        }
        seen.add(cId);

        const rawDiscount = entry.discount === undefined || entry.discount === null || entry.discount === ''
          ? 0
          : Number(entry.discount);
        const rawPaid = entry.paidAmount === undefined || entry.paidAmount === null || entry.paidAmount === ''
          ? 0
          : Number(entry.paidAmount);
        const itemMethod = String(entry.method ?? defaultMethod).trim().toLowerCase() || defaultMethod;
        if (!ALLOWED_PAYMENT_METHODS.has(itemMethod)) {
          throw new Error('Invalid payment method.');
        }

        return {
          courseId: cId,
          rawDiscount,
          rawPaid,
          method: itemMethod,
          reference: String(entry.reference ?? defaultReference).trim().slice(0, 100),
          note: String(entry.note ?? defaultNote).trim().slice(0, 300),
          discountNote: String(entry.discountNote ?? defaultDiscountNote).trim().slice(0, 300),
        };
      }),
    };
  }

  let rawIds = payload.courseIds;
  if (typeof rawIds === 'string') {
    const trimmed = rawIds.trim();
    if (trimmed.startsWith('[')) {
      try {
        rawIds = JSON.parse(trimmed);
      } catch (e) {
        rawIds = trimmed.split(',').map((v) => v.trim()).filter(Boolean);
      }
    } else {
      rawIds = trimmed.split(',').map((v) => v.trim()).filter(Boolean);
    }
  }

  const singleCourseId = String(payload.courseId || '').trim();
  const idList = Array.isArray(rawIds) && rawIds.length > 0
    ? rawIds.map((id) => String(id || '').trim()).filter(Boolean)
    : (singleCourseId ? [singleCourseId] : []);

  if (!idList.length) {
    throw new Error('Please select at least one valid course.');
  }

  const seen = new Set();
  for (const cId of idList) {
    if (!ObjectId.isValid(cId)) {
      throw new Error('Please select a valid course.');
    }
    if (seen.has(cId)) {
      throw new Error('Duplicate course selection is not allowed.');
    }
    seen.add(cId);
  }

  if (!ALLOWED_PAYMENT_METHODS.has(defaultMethod)) {
    throw new Error('Invalid payment method.');
  }

  const rawDiscount = payload.discount === undefined || payload.discount === null || payload.discount === ''
    ? 0
    : Number(payload.discount);
  const rawPaid = payload.paidAmount === undefined || payload.paidAmount === null || payload.paidAmount === ''
    ? 0
    : Number(payload.paidAmount);

  return {
    mode: idList.length === 1 ? 'single' : 'aggregate_ids',
    rawDiscount,
    rawPaid,
    method: defaultMethod,
    reference: defaultReference,
    note: defaultNote,
    discountNote: defaultDiscountNote,
    items: idList.map((cId) => ({
      courseId: cId,
      rawDiscount: idList.length === 1 ? rawDiscount : 0,
      rawPaid: idList.length === 1 ? rawPaid : 0,
      method: defaultMethod,
      reference: defaultReference,
      note: defaultNote,
      discountNote: defaultDiscountNote,
    })),
  };
};

/**
 * Create a new student or enroll an existing student into one or multiple courses
 * from Finance Panel with validated fee breakdown (courseFee, discount, paidAmount, pendingAmount).
 */
const createOrEnrollFinanceStudent = async (payload = {}, actor = null) => {
  const name = String(payload.Name || payload.name || '').trim().slice(0, 120);
  const email = String(payload.email || payload.Email || '').trim().toLowerCase();
  const phone = String(payload.Phone_Number ?? payload.phone ?? '').trim().slice(0, 30);
  const sendWelcomeEmail =
    payload.sendWelcomeEmail === true ||
    payload.sendWelcomeEmail === 'true' ||
    payload.sendWelcomeEmail === 'on' ||
    payload.sendWelcomeEmail === '1';

  if (name.length < 2) {
    throw new Error('Student full name is required (minimum 2 characters).');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('A valid student email address is required.');
  }

  const normalizedSelection = normalizeCourseEnrollmentSelections(payload);
  const enrollmentNote = requireMandatoryNote(
    normalizedSelection.note || normalizedSelection.items.map((item) => item.note).find(Boolean),
    'A note/reason is required when adding or enrolling a student.',
    300
  );
  if (normalizedSelection.items.some((item) => !String(item.note || enrollmentNote).trim())) {
    throw new Error('A note/reason is required for each course enrollment.');
  }
  const dates = parseEnrollmentDates(
    payload.Start_Date ?? payload.startDate,
    payload.End_Date ?? payload.endDate,
    { requireBoth: true }
  );
  const database = db.get();
  const coursesCol = database.collection(collection.COURSE_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);

    const courseObjectIds = normalizedSelection.items.map((item) => new ObjectId(item.courseId));
    const fetchedCourses = await coursesCol.find({ _id: { $in: courseObjectIds } }).toArray();
    const courseMap = new Map(fetchedCourses.map((c) => [c._id.toString(), c]));

    for (const item of normalizedSelection.items) {
      if (!courseMap.has(item.courseId)) {
        throw new Error('Selected course was not found.');
      }
    }

    // Resolve and validate per-course discount, net fee, and initial payment bounds
    let plannedCourses = [];
    if (normalizedSelection.mode === 'aggregate_ids') {
      const rawTotalDiscount = normalizedSelection.rawDiscount;
      const rawTotalPaid = normalizedSelection.rawPaid;
      if (!Number.isFinite(rawTotalDiscount) || rawTotalDiscount < 0) {
        throw new Error('Discount amount cannot be negative.');
      }
      if (!Number.isFinite(rawTotalPaid) || rawTotalPaid < 0) {
        throw new Error('Initial paid amount cannot be negative.');
      }
      const cleanTotalDiscount = roundCurrency(rawTotalDiscount);
      const cleanTotalPaid = roundCurrency(rawTotalPaid);
      const totalFee = roundCurrency(
        normalizedSelection.items.reduce((sum, item) => sum + resolveCourseFee(courseMap.get(item.courseId)), 0)
      );
      if (cleanTotalDiscount > totalFee) {
        throw new Error(`Discount (${cleanTotalDiscount}) cannot exceed total course fees (${totalFee}).`);
      }
      const totalNet = Math.max(0, roundCurrency(totalFee - cleanTotalDiscount));
      if (cleanTotalPaid > totalNet) {
        throw new Error(`Initial paid amount (${cleanTotalPaid}) cannot exceed total net payable fee (${totalNet}).`);
      }

        let remainingDiscount = cleanTotalDiscount;
        let remainingPaid = cleanTotalPaid;
        plannedCourses = normalizedSelection.items.map((item) => {
          const course = courseMap.get(item.courseId);
          const courseFee = resolveCourseFee(course);
          const currency = String(course.currency || 'INR').toUpperCase();
          const allocDiscount = roundCurrency(Math.min(courseFee, remainingDiscount));
          remainingDiscount = roundCurrency(Math.max(0, remainingDiscount - allocDiscount));
          const netFee = Math.max(0, roundCurrency(courseFee - allocDiscount));
          const allocPaid = roundCurrency(Math.min(netFee, remainingPaid));
          remainingPaid = roundCurrency(Math.max(0, remainingPaid - allocPaid));
          return {
            course,
            cId: course._id,
            courseFee,
            currency,
            cleanDiscount: allocDiscount,
            netFee,
            cleanPaidInput: allocPaid,
            method: item.method,
            reference: item.reference,
            note: item.note,
            discountNote: item.discountNote,
          };
        });
      } else {
        plannedCourses = normalizedSelection.items.map((item) => {
          const course = courseMap.get(item.courseId);
          const courseFee = resolveCourseFee(course);
          const currency = String(course.currency || 'INR').toUpperCase();
          if (!Number.isFinite(item.rawDiscount) || item.rawDiscount < 0) {
            throw new Error('Discount amount cannot be negative.');
          }
          const cleanDiscount = roundCurrency(item.rawDiscount);
          if (cleanDiscount > courseFee) {
            throw new Error(`Discount (${cleanDiscount}) cannot exceed the course fee (${courseFee}).`);
          }
          const netFee = Math.max(0, roundCurrency(courseFee - cleanDiscount));
          if (!Number.isFinite(item.rawPaid) || item.rawPaid < 0) {
            throw new Error('Initial paid amount cannot be negative.');
          }
          const cleanPaidInput = roundCurrency(item.rawPaid);
          if (cleanPaidInput > netFee) {
            throw new Error(`Initial paid amount (${cleanPaidInput}) cannot exceed net payable fee (${netFee}).`);
          }
          return {
            course,
            cId: course._id,
            courseFee,
            currency,
            cleanDiscount,
            netFee,
            cleanPaidInput,
            method: item.method,
            reference: item.reference,
            note: item.note,
            discountNote: item.discountNote,
          };
        });
      }

      const firstDurationFallback = plannedCourses[0]?.course?.duration || '';
      const duration = String(payload.Duration ?? payload.duration ?? firstDurationFallback).trim().slice(0, 60);
      const existingStudent = await studentsCol.findOne({ email });
      const generatedUsername = existingStudent
        ? null
        : await usernameHelper.generateUsernameForUser({ name, email });

      const now = new Date();
      const actorId = actor?._id ? String(actor._id) : null;
      const actorName = String(actor?.name || actor?.Name || 'Finance');
      const actorEmail = String(actor?.email || actor?.Email || '');

      const txResult = await runWithOptionalTransaction(async (session) => {
        const sessionOpt = session ? { session } : {};
        const studentDoc = existingStudent
          ? await studentsCol.findOne({ _id: existingStudent._id }, sessionOpt)
          : await studentsCol.findOne({ email }, sessionOpt);

        // Pre-check active ledgers & re-enrollment payment caps before mutating student or ledger docs
        const existingLedgerMap = new Map();
        if (studentDoc) {
          const existingLedgers = await ledgerCol
            .find({ studentId: studentDoc._id, courseId: { $in: courseObjectIds } }, sessionOpt)
            .toArray();
          for (const l of existingLedgers) {
            existingLedgerMap.set(String(l.courseId), l);
            if (l.removedFromCourse !== true) {
              throw new Error(
                `This student is already actively enrolled in ${l.courseName || 'the selected course'}.`
              );
            }
            const priorPaid = Math.max(0, roundCurrency(l.paidAmount || 0));
            const planned = plannedCourses.find((p) => p.cId.toString() === String(l.courseId));
            if (planned) {
              const maxAdditionalPaid = Math.max(0, roundCurrency(planned.netFee - priorPaid));
              if (planned.cleanPaidInput > maxAdditionalPaid) {
                throw new Error(
                  `Initial payment (${planned.cleanPaidInput}) exceeds remaining net fee (${maxAdditionalPaid}) after prior recorded payments (${priorPaid}).`
                );
              }
            }
          }
        }

        let isNewStudent = false;
        let studentIdObj;
        const initialTotalPaidInput = roundCurrency(
          plannedCourses.reduce((sum, p) => sum + p.cleanPaidInput, 0)
        );

        if (studentDoc) {
          studentIdObj = studentDoc._id;
          const existingCourses = Array.isArray(studentDoc.course) ? studentDoc.course : [];
          const enrollmentMap = new Map(existingCourses.map((item) => [String(item.courseId), item]));
          for (const planned of plannedCourses) {
            const cidStr = planned.cId.toString();
            const courseDuration = String(payload.Duration ?? payload.duration ?? planned.course.duration ?? '').trim().slice(0, 60);
            enrollmentMap.set(
              cidStr,
              buildFinanceCourseEnrollment(planned.course, dates, courseDuration, enrollmentMap.get(cidStr))
            );
          }
          const existingPackages = Array.isArray(studentDoc.package) ? studentDoc.package.map(String) : [];
          const mergedPackages = [...new Set([...existingPackages, ...plannedCourses.map((p) => p.cId.toString())])];

          const updateFields = {
            Name: name,
            name,
            Phone_Number: phone || studentDoc.Phone_Number || '',
            Start_Date: studentDoc.Start_Date || dates.startDate,
            End_Date:
              studentDoc.End_Date && new Date(studentDoc.End_Date) > dates.endDate
                ? studentDoc.End_Date
                : dates.endDate,
            Duration: duration || studentDoc.Duration || '',
            package: mergedPackages,
            course: [...enrollmentMap.values()],
            status: dates.endDate >= now || (studentDoc.End_Date && new Date(studentDoc.End_Date) >= now),
            'account_Status.isVerified': studentDoc.account_Status?.isVerified ?? true,
            'account_Status.isActive': true,
            'account_Status.isBlocked': false,
            'account_Status.isDeleted': false,
            'account_Status.lastSeen': studentDoc.account_Status?.lastSeen || now,
            updatedAt: now,
          };
          if (!studentDoc.primaryRole) {
            updateFields.primaryRole = studentDoc.role ? String(studentDoc.role).toUpperCase() : 'STUDENT';
            updateFields.role = String(studentDoc.role || 'student').toLowerCase();
          }

          await studentsCol.updateOne({ _id: studentIdObj }, { $set: updateFields }, sessionOpt);
        } else {
          isNewStudent = true;
          const enrollmentEntries = plannedCourses.map((planned) => {
            const courseDuration = String(payload.Duration ?? payload.duration ?? planned.course.duration ?? '').trim().slice(0, 60);
            return buildFinanceCourseEnrollment(planned.course, dates, courseDuration, null);
          });
          const newStudentDoc = {
            Name: name,
            name,
            email,
            Phone_Number: phone,
            Paid_Amount: initialTotalPaidInput,
            Start_Date: dates.startDate,
            End_Date: dates.endDate,
            Duration: duration,
            package: plannedCourses.map((p) => p.cId.toString()),
            course: enrollmentEntries,
            status: dates.endDate >= now,
            primaryRole: 'STUDENT',
            role: 'student',
            username: generatedUsername,
            usernameClaimed: false,
            usernameChangedAt: now,
            account_Status: {
              isVerified: true,
              isActive: true,
              lastSeen: now,
              isBlocked: false,
              isDeleted: false,
            },
            createdAt: now,
            updatedAt: now,
          };
          const insertRes = await studentsCol.insertOne(newStudentDoc, sessionOpt);
          studentIdObj = insertRes.insertedId;
        }

        const enrollments = [];
        for (const planned of plannedCourses) {
          const cidStr = planned.cId.toString();
          const existingLedger = existingLedgerMap.get(cidStr) || null;
          let ledgerIdStr = '';
          let reactivated = false;
          let finalBalances;

          if (existingLedger && existingLedger.removedFromCourse === true) {
            reactivated = true;
            const priorPaid = Math.max(0, roundCurrency(existingLedger.paidAmount || 0));
            const finalPaidAmount = roundCurrency(priorPaid + planned.cleanPaidInput);
            finalBalances = computeLedgerBalances({
              courseFee: planned.courseFee,
              discount: planned.cleanDiscount,
              paidAmount: finalPaidAmount,
            });

            const paymentEntry = planned.cleanPaidInput > 0
              ? {
                _id: new ObjectId(),
                amount: planned.cleanPaidInput,
                method: planned.method,
                reference: planned.reference,
                note: planned.note || enrollmentNote,
                paidAt: now,
                recordedBy: actorId,
                recordedByName: actorName,
                recordedByEmail: actorEmail,
              }
              : null;

              const reactivateUpdate = {
                $set: {
                  studentName: name,
                  studentEmail: email,
                  studentPhone: phone || studentDoc?.Phone_Number || '',
                  courseName: planned.course.name || 'Course',
                  currency: planned.currency,
                  courseFee: finalBalances.courseFee,
                  discount: finalBalances.discount,
                  netFee: finalBalances.netFee,
                  paidAmount: finalBalances.paidAmount,
                  pendingAmount: finalBalances.pendingAmount,
                  status: finalBalances.status,
                  discountNote: planned.discountNote || existingLedger.discountNote || '',
                  enrollmentNote: planned.note || enrollmentNote,
                  removedFromCourse: false,
                  accessStatus: 'active',
                  feeAccessDenied: false,
                  feeAccessReason: '',
                  removalReason: '',
                  removedAt: null,
                  removedBy: null,
                  removedByName: '',
                  removedByEmail: '',
                  autoDeniedAt: null,
                  feeDeadline: finalBalances.pendingAmount > 0 ? (planned.course.feeDeadline || null) : null,
                  autoDenyOnDeadline: Boolean(
                    finalBalances.pendingAmount > 0 && planned.course.feeDeadline && planned.course.autoDenyOnDeadline
                  ),
                  enrollmentStartDate: dates.startDate,
                  enrollmentEndDate: dates.endDate,
                  reenrolledAt: now,
                  updatedAt: now,
                  ...(paymentEntry ? { lastPaymentAt: now, lastPaymentNote: paymentEntry.note } : {}),
                },
                $push: {
                  ...(paymentEntry ? { payments: paymentEntry } : {}),
                  accessHistory: {
                    $each: [
                      {
                        denied: false,
                        accessStatus: 'reenrolled',
                        reason: planned.note || enrollmentNote,
                        updatedBy: actorId,
                        updatedByEmail: actorEmail,
                        updatedAt: now,
                      },
                    ],
                    $slice: -25,
                  },
                },
              };

              await ledgerCol.updateOne({ _id: existingLedger._id }, reactivateUpdate, sessionOpt);
              ledgerIdStr = existingLedger._id.toString();
            } else {
              finalBalances = computeLedgerBalances({
                courseFee: planned.courseFee,
                discount: planned.cleanDiscount,
                paidAmount: planned.cleanPaidInput,
              });

                  const initialPayments = planned.cleanPaidInput > 0
                    ? [
                      {
                        _id: new ObjectId(),
                        amount: planned.cleanPaidInput,
                        method: planned.method,
                        reference: planned.reference,
                        note: planned.note || enrollmentNote,
                        paidAt: now,
                        recordedBy: actorId,
                        recordedByName: actorName,
                        recordedByEmail: actorEmail,
                      },
                    ]
                    : [];

                  const ledgerDoc = {
                    studentId: studentIdObj,
                    courseId: planned.cId,
                    studentName: name,
                    studentEmail: email,
                    studentPhone: phone || studentDoc?.Phone_Number || '',
                    courseName: planned.course.name || 'Course',
                    currency: planned.currency,
                    courseFee: finalBalances.courseFee,
                    discount: finalBalances.discount,
                    netFee: finalBalances.netFee,
                    paidAmount: finalBalances.paidAmount,
                    pendingAmount: finalBalances.pendingAmount,
                    status: finalBalances.status,
                    discountNote: planned.discountNote,
                    enrollmentNote: planned.note || enrollmentNote,
                    removedFromCourse: false,
                    feeAccessDenied: false,
                    accessStatus: 'active',
                    feeAccessReason: '',
                    feeDeadline: finalBalances.pendingAmount > 0 ? (planned.course.feeDeadline || null) : null,
                    autoDenyOnDeadline: Boolean(
            finalBalances.pendingAmount > 0 && planned.course.feeDeadline && planned.course.autoDenyOnDeadline
                    ),
                    enrollmentStartDate: dates.startDate,
                    enrollmentEndDate: dates.endDate,
                    payments: initialPayments,
                    createdBy: actorId,
                    createdByEmail: actorEmail,
                    createdAt: now,
                    updatedAt: now,
                ...(planned.cleanPaidInput > 0 ? { lastPaymentAt: now, lastPaymentNote: initialPayments[0].note } : {}),
              };

              const ledgerInsertRes = await ledgerCol.insertOne(ledgerDoc, sessionOpt);
              ledgerIdStr = ledgerInsertRes.insertedId.toString();
            }

              enrollments.push({
                ledgerId: ledgerIdStr,
                courseId: cidStr,
                courseName: planned.course.name || 'Course',
                currency: planned.currency,
                reactivated,
                courseFee: finalBalances.courseFee,
                discount: finalBalances.discount,
                netFee: finalBalances.netFee,
                paidAmount: finalBalances.paidAmount,
                pendingAmount: finalBalances.pendingAmount,
                status: finalBalances.status,
            });
    }

    const totalPaidAcrossCourses = await reconcileStudentPaidAmount(studentIdObj.toString(), sessionOpt);
    const primary = enrollments[0];
    const totalCourseFee = roundCurrency(enrollments.reduce((s, e) => s + e.courseFee, 0));
    const totalDiscount = roundCurrency(enrollments.reduce((s, e) => s + e.discount, 0));
    const totalNetFee = roundCurrency(enrollments.reduce((s, e) => s + e.netFee, 0));
    const totalPaidAmount = roundCurrency(enrollments.reduce((s, e) => s + e.paidAmount, 0));
    const totalPendingAmount = roundCurrency(enrollments.reduce((s, e) => s + e.pendingAmount, 0));

    return {
      studentId: studentIdObj.toString(),
      ledgerId: primary.ledgerId,
      isNewStudent,
      reactivated: enrollments.some((e) => e.reactivated),
      studentName: name,
      studentEmail: email,
      courseId: primary.courseId,
      courseName: enrollments.length > 1
        ? enrollments.map((e) => e.courseName).join(', ')
        : primary.courseName,
      currency: primary.currency,
      courseFee: enrollments.length > 1 ? totalCourseFee : primary.courseFee,
      discount: enrollments.length > 1 ? totalDiscount : primary.discount,
      netFee: enrollments.length > 1 ? totalNetFee : primary.netFee,
      paidAmount: enrollments.length > 1 ? totalPaidAmount : primary.paidAmount,
      pendingAmount: enrollments.length > 1 ? totalPendingAmount : primary.pendingAmount,
      status: enrollments.length > 1
        ? computeFeeStatus(totalNetFee, totalPaidAmount, totalPendingAmount)
        : primary.status,
      enrolledCount: enrollments.length,
      enrollments,
      totalCourseFee,
      totalDiscount,
      totalNetFee,
    totalPaidInput: initialTotalPaidInput,
    totalPendingAmount,
    totalPaidAcrossCourses,
    note: enrollmentNote,
    startDate: dates.startDate,
    endDate: dates.endDate,
  };
  });

  if (isEnrollmentEndDateExpired(dates.endDate, now)) {
    await runAutoCutExpiredEnrollments({
      now,
      studentId: txResult.studentId,
    });
  }

  if (sendWelcomeEmail && emailService) {
    try {
      if (txResult.isNewStudent && typeof emailService.sendWelcomeEmail === 'function') {
        await emailService.sendWelcomeEmail({ Name: name, name, email });
      }
      if (typeof emailService.sendCourseAssignedEmail === 'function') {
        await emailService.sendCourseAssignedEmail(
          { Name: name, name, email },
          txResult.enrollments.map((e) => ({ name: e.courseName || 'Course' }))
        );
      }
    } catch (emailErr) {
      logger.warn('[FinanceLedger] Enrollment email dispatch warning:', emailErr.message);
    }
  }

  return txResult;
};

/**
 * Update student contact/enrollment metadata cleanly from the Finance Panel
 * across `STUDENTS_COLLECTION` and `STUDENT_FEES_COLLECTION` without altering fee balances.
 */
const updateFinanceStudentEnrollment = async (studentId, payload = {}, actor = null) => {
  if (!ObjectId.isValid(studentId)) {
    throw new Error('Invalid student identifier.');
  }

  const database = db.get();
  const sId = new ObjectId(studentId);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);

  const existing = await studentsCol.findOne({ _id: sId });
  if (!existing) {
    throw new Error('Student record not found.');
  }

  const nextName = String(payload.Name ?? payload.name ?? existing.Name ?? existing.name ?? '').trim().slice(0, 120);
  if (nextName.length < 2) {
    throw new Error('Student full name must be at least 2 characters.');
  }

  const updateNote = requireMandatoryNote(
    payload.note ?? payload.reason,
    'A note/reason is required when updating student details.',
    300
  );

  const nextPhone = payload.Phone_Number !== undefined || payload.phone !== undefined
    ? String(payload.Phone_Number ?? payload.phone ?? '').trim().slice(0, 30)
    : String(existing.Phone_Number || '').trim();
  const nextDuration = payload.Duration !== undefined || payload.duration !== undefined
    ? String(payload.Duration ?? payload.duration ?? '').trim().slice(0, 60)
    : String(existing.Duration || '').trim();

  const parsedDates = parseEnrollmentDates(
    payload.Start_Date ?? payload.startDate,
    payload.End_Date ?? payload.endDate,
    { allowPreserve: true }
  );

  const now = new Date();
  const actorId = actor?._id ? String(actor._id) : null;
  const actorEmail = String(actor?.email || actor?.Email || '');
  const setStudent = {
    Name: nextName,
    name: nextName,
    Phone_Number: nextPhone,
    Duration: nextDuration,
    lastFinanceUpdateNote: updateNote,
    updatedAt: now,
    updatedByFinance: actorId,
  };

  if (parsedDates) {
    setStudent.Start_Date = parsedDates.startDate;
    setStudent.End_Date = parsedDates.endDate;
    setStudent.status = parsedDates.endDate >= now;
    if (Array.isArray(existing.course) && existing.course.length > 0) {
      setStudent.course = existing.course.map((item) => ({
        ...item,
        Start_Date: parsedDates.startDate,
        End_Date: parsedDates.endDate,
        ...(parsedDates.endDate >= now && item.accessStatus === 'denied_expired'
          ? { feeAccessDenied: false, accessStatus: 'active', feeAccessReason: '', feeAccessUpdatedAt: now }
          : {}),
      }));
    }
  }

  const updateHistoryEntry = {
    note: updateNote,
    updatedBy: actorId,
    updatedByEmail: actorEmail,
    updatedAt: now,
  };

  await studentsCol.updateOne(
    { _id: sId },
    {
      $set: setStudent,
      $push: {
        financeUpdateHistory: {
          $each: [updateHistoryEntry],
          $slice: -25,
        },
      },
    }
  );

  const ledgerUpdateSet = {
    studentName: nextName,
    studentPhone: nextPhone,
    lastStudentUpdateNote: updateNote,
    updatedAt: now,
    ...(parsedDates
      ? { enrollmentStartDate: parsedDates.startDate, enrollmentEndDate: parsedDates.endDate }
      : {}),
  };

  const ledgerSyncRes = await ledgerCol.updateMany(
    { studentId: sId },
    { $set: ledgerUpdateSet }
  );

  if (parsedDates) {
    if (parsedDates.endDate >= now) {
      await ledgerCol.updateMany(
        { studentId: sId, removedFromCourse: { $ne: true }, accessStatus: 'denied_expired' },
        {
          $set: {
            feeAccessDenied: false,
            accessStatus: 'active',
            feeAccessReason: '',
            lastAccessActionReason: updateNote,
            feeAccessUpdatedAt: now,
            feeAccessUpdatedBy: actorId,
            feeAccessUpdatedByEmail: actorEmail,
            updatedAt: now,
          },
          $push: {
            accessHistory: {
              $each: [
                {
                  denied: false,
                  accessStatus: 'active',
                  reason: updateNote || 'Enrollment End Date extended',
                  updatedBy: actorId,
                  updatedByEmail: actorEmail,
                  updatedAt: now,
                },
              ],
              $slice: -25,
            },
          },
        }
      );
    } else {
      await runAutoCutExpiredEnrollments({ now, studentId: sId.toString() });
    }
  }

  return {
    studentId: sId.toString(),
    studentName: nextName,
    studentEmail: String(existing.email || existing.Email || '').trim().toLowerCase(),
    studentPhone: nextPhone,
    startDate: setStudent.Start_Date || existing.Start_Date || null,
    endDate: setStudent.End_Date || existing.End_Date || null,
    duration: nextDuration,
    note: updateNote,
    updatedLedgersCount: ledgerSyncRes?.modifiedCount || 0,
  };
};

/**
 * Shared atomic helper to settle the full remaining pending balance on a ledger
 * and clear any fee-pending course access holds inside the active transaction/session.
 */
const settleSingleLedgerAtomic = async ({
  ledgerDoc,
  method = 'full_settlement',
  reference = '',
  note = '',
  actor = null,
  now = new Date(),
  sessionOpt = {},
  ledgerCol,
  studentsCol,
}) => {
  const netFee = Math.max(
    0,
    roundCurrency(ledgerDoc.netFee ?? ((ledgerDoc.courseFee || 0) - (ledgerDoc.discount || 0)))
  );
  const currentPaid = Math.max(0, roundCurrency(ledgerDoc.paidAmount || 0));
  const settledAmount = Math.max(0, roundCurrency(ledgerDoc.pendingAmount ?? (netFee - currentPaid)));
  const wasDenied = Boolean(ledgerDoc.feeAccessDenied || ledgerDoc.accessStatus === 'denied_pending_fee');

  if (settledAmount <= 0 && !wasDenied) {
    return {
      skipped: true,
      settledAmount: 0,
      accessRestored: false,
      payment: null,
      netFee,
      paidAmount: currentPaid,
      pendingAmount: 0,
      ledger: ledgerDoc,
    };
  }

  const finalPaidAmount = roundCurrency(currentPaid + settledAmount);
  const paymentEntry = settledAmount > 0
    ? {
      _id: new ObjectId(),
      amount: settledAmount,
      method,
      reference,
      note,
      paidAt: now,
      recordedBy: actor?._id ? String(actor._id) : null,
      recordedByName: String(actor?.name || actor?.Name || 'Finance'),
      recordedByEmail: String(actor?.email || actor?.Email || ''),
    }
    : null;

  const pushDoc = {};
  if (paymentEntry) {
    pushDoc.payments = paymentEntry;
  }
  if (wasDenied) {
    pushDoc.accessHistory = {
      $each: [
        {
          denied: false,
          accessStatus: 'active',
          reason: note || 'Cleared automatically upon full fee settlement',
          updatedBy: actor?._id ? String(actor._id) : null,
          updatedByEmail: String(actor?.email || actor?.Email || ''),
          updatedAt: now,
        },
      ],
      $slice: -25,
    };
  }

  const setDoc = {
    netFee,
    paidAmount: finalPaidAmount,
    pendingAmount: 0,
    status: 'paid',
    feeAccessDenied: false,
    accessStatus: 'active',
    feeAccessReason: '',
    lastSettlementNote: note,
    feeAccessUpdatedAt: now,
    feeAccessUpdatedBy: actor?._id ? String(actor._id) : null,
    feeAccessUpdatedByEmail: String(actor?.email || actor?.Email || ''),
    updatedAt: now,
    ...(paymentEntry ? { lastPaymentAt: now, lastPaymentNote: note } : {}),
  };

  const conditionalFilter = {
    _id: ledgerDoc._id,
    pendingAmount: ledgerDoc.pendingAmount ?? settledAmount,
    paidAmount: ledgerDoc.paidAmount ?? currentPaid,
  };

  const updateDoc = { $set: setDoc };
  if (Object.keys(pushDoc).length) {
    updateDoc.$push = pushDoc;
  }

  const updateRes = await ledgerCol.findOneAndUpdate(
    conditionalFilter,
    updateDoc,
    { returnDocument: 'after', ...sessionOpt }
  );
  const updated = unwrapFindOneAndUpdateDoc(updateRes);
  if (!updated) {
    throw new Error('Fee ledger was updated concurrently. Please refresh and try again.');
  }

  if (updated.studentId && ObjectId.isValid(updated.studentId)) {
    const sId = new ObjectId(updated.studentId);
    const studentSet = { updatedAt: now };
    const incDoc = settledAmount > 0 ? { Paid_Amount: settledAmount } : null;

    if (updated.courseId) {
      const courseSyncRes = await studentsCol.updateOne(
        { _id: sId, 'course.courseId': String(updated.courseId) },
        {
          ...(incDoc ? { $inc: incDoc } : {}),
          $set: {
            ...studentSet,
            'course.$.feeAccessDenied': false,
            'course.$.accessStatus': 'active',
            'course.$.feeAccessReason': '',
            'course.$.feeAccessUpdatedAt': now,
          },
        },
        sessionOpt
      );
      if (incDoc && (!courseSyncRes || courseSyncRes.matchedCount === 0)) {
        await studentsCol.updateOne(
          { _id: sId },
          { $inc: incDoc, $set: studentSet },
          sessionOpt
        );
      }
    } else if (incDoc) {
      await studentsCol.updateOne(
        { _id: sId },
        { $inc: incDoc, $set: studentSet },
        sessionOpt
      );
    }
  }

  return {
    skipped: false,
    settledAmount,
    accessRestored: wasDenied,
    payment: paymentEntry,
    netFee,
    paidAmount: finalPaidAmount,
    pendingAmount: 0,
    ledger: updated,
  };
};

/**
 * Settle the full remaining pending balance on a single course fee ledger.
 */
const markLedgerPaidInFull = async (
  ledgerId,
  { method = 'full_settlement', reference = '', note = '', reason = '' } = {},
  actor = null
) => {
  if (!ObjectId.isValid(ledgerId)) {
    throw new Error('Invalid student fee ledger identifier.');
  }

  const normalizedMethod = String(method || 'full_settlement').trim().toLowerCase();
  if (!ALLOWED_PAYMENT_METHODS.has(normalizedMethod)) {
    throw new Error('Invalid payment method.');
  }

  const cleanReference = String(reference || '').trim().slice(0, 100);
  const cleanNote = requireMandatoryNote(note || reason, 'A settlement note/reason is required.', 300);

  const database = db.get();
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const lId = new ObjectId(ledgerId);
  const now = new Date();

  return runWithOptionalTransaction(async (session) => {
    const sessionOpt = session ? { session } : {};
    const existing = await ledgerCol.findOne({ _id: lId }, sessionOpt);
    if (!existing) {
      throw new Error('Student fee ledger not found.');
    }

    const settled = await settleSingleLedgerAtomic({
      ledgerDoc: existing,
      method: normalizedMethod,
      reference: cleanReference,
      note: cleanNote,
      actor,
      now,
      sessionOpt,
      ledgerCol,
      studentsCol,
    });

    const doc = settled.ledger;
    return {
      ledgerId: lId.toString(),
      studentId: doc.studentId ? String(doc.studentId) : '',
      studentName: doc.studentName || 'Student',
      studentEmail: doc.studentEmail || '',
      courseId: doc.courseId ? String(doc.courseId) : '',
      courseName: doc.courseName || 'Course',
      alreadyPaid: settled.skipped,
      settledAmount: settled.settledAmount,
      accessRestored: settled.accessRestored,
      payment: settled.payment,
      note: cleanNote,
      netFee: settled.netFee,
      paidAmount: settled.paidAmount,
      pendingAmount: 0,
      status: 'paid',
    };
  });
};

/**
 * Settle all remaining pending course fee ledgers for a single student atomically.
 */
const markStudentAllFeesPaid = async (
  studentId,
  { method = 'full_settlement', reference = '', note = '', reason = '' } = {},
  actor = null
) => {
  if (!ObjectId.isValid(studentId)) {
    throw new Error('Invalid student identifier.');
  }

  const normalizedMethod = String(method || 'full_settlement').trim().toLowerCase();
  if (!ALLOWED_PAYMENT_METHODS.has(normalizedMethod)) {
    throw new Error('Invalid payment method.');
  }

  const cleanReference = String(reference || '').trim().slice(0, 100);
  const cleanNote = requireMandatoryNote(note || reason, 'A settlement note/reason is required.', 300);

  await syncStudentFeeLedgers();

  const database = db.get();
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const sId = new ObjectId(studentId);
  const now = new Date();

  return runWithOptionalTransaction(async (session) => {
    const sessionOpt = session ? { session } : {};
    const ledgers = await ledgerCol.find({ studentId: sId }, sessionOpt).toArray();
    if (!ledgers.length) {
      throw new Error('No fee ledgers found for this student.');
    }

    let settledCount = 0;
    let skippedCount = 0;
    let totalSettledAmount = 0;
    let accessRestoredCount = 0;
    const settledLedgers = [];

    for (const ledgerDoc of ledgers) {
      const res = await settleSingleLedgerAtomic({
        ledgerDoc,
        method: normalizedMethod,
        reference: cleanReference,
        note: cleanNote,
        actor,
        now,
        sessionOpt,
        ledgerCol,
        studentsCol,
      });

      if (res.skipped) {
        skippedCount += 1;
      } else {
        settledCount += 1;
        totalSettledAmount = roundCurrency(totalSettledAmount + res.settledAmount);
        if (res.accessRestored) accessRestoredCount += 1;
        settledLedgers.push({
          ledgerId: String(ledgerDoc._id),
          courseId: ledgerDoc.courseId ? String(ledgerDoc.courseId) : '',
          courseName: ledgerDoc.courseName || 'Course',
          settledAmount: res.settledAmount,
          accessRestored: res.accessRestored,
        });
      }
    }

    const first = ledgers[0];
    return {
      studentId: sId.toString(),
      studentName: first.studentName || 'Student',
      studentEmail: first.studentEmail || '',
      totalLedgers: ledgers.length,
      settledCount,
      skippedCount,
      totalSettledAmount,
      accessRestoredCount,
      method: normalizedMethod,
      reference: cleanReference,
      note: cleanNote,
      alreadyAllPaid: settledCount === 0,
      settledLedgers,
    };
  });
};

/**
 * Atomically update discount on a student's fee ledger and recompute netFee, pendingAmount, and status.
 */
const updateStudentDiscount = async (ledgerId, { discount, note = '', reason = '' } = {}, actor = null) => {
  if (!ObjectId.isValid(ledgerId)) {
    throw new Error('Invalid student fee ledger identifier.');
  }

  const rawDiscount = Number(discount);
  const cleanDiscount = roundCurrency(rawDiscount);
  if (!Number.isFinite(rawDiscount) || cleanDiscount < 0) {
    throw new Error('Discount must be a non-negative finite number.');
  }

  const cleanNote = requireMandatoryNote(
    note || reason,
    'A reason/note is required when adjusting a discount.',
    300
  );
  const ledgerCol = db.get().collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = db.get().collection(collection.STUDENTS_COLLECTION);
  const lId = new ObjectId(ledgerId);
  const now = new Date();

  return runWithOptionalTransaction(async (session) => {
    const sessionOpt = session ? { session } : {};
    const existing = await ledgerCol.findOne({ _id: lId }, sessionOpt);
    if (!existing) {
      throw new Error('Student fee ledger not found.');
    }

    const courseFee = Math.max(0, roundCurrency(existing.courseFee || 0));
    const paidAmount = Math.max(0, roundCurrency(existing.paidAmount || 0));

    if (cleanDiscount > courseFee) {
      throw new Error(`Discount (${cleanDiscount}) cannot exceed course fee (${courseFee}).`);
    }

    const newNetFee = roundCurrency(courseFee - cleanDiscount);
    if (newNetFee < paidAmount) {
      throw new Error(
        `Discount reduces net fee (${newNetFee}) below already paid amount (${paidAmount}).`
      );
    }

    const newPendingAmount = Math.max(0, roundCurrency(newNetFee - paidAmount));
    const nextStatus = computeFeeStatus(newNetFee, paidAmount, newPendingAmount);
    const previousDiscount = roundCurrency(existing.discount || 0);
    const discountHistoryEntry = {
      previousDiscount,
      discount: cleanDiscount,
      netFee: newNetFee,
      note: cleanNote,
      updatedBy: actor?._id ? String(actor._id) : null,
      updatedByEmail: String(actor?.email || actor?.Email || ''),
      updatedAt: now,
    };

    const discountSetFields = {
      discount: cleanDiscount,
      netFee: newNetFee,
      pendingAmount: newPendingAmount,
      status: nextStatus,
      discountNote: cleanNote,
      discountUpdatedBy: actor?._id ? String(actor._id) : null,
      updatedAt: now,
    };
    const discountPushFields = {
      discountHistory: {
        $each: [discountHistoryEntry],
        $slice: -25,
      },
    };
    const accessRestored = applySettledFeeAccessClearToUpdate({
      ledgerDoc: existing,
      pendingAmount: newPendingAmount,
      setFields: discountSetFields,
      pushFields: discountPushFields,
      reason: cleanNote || 'Cleared automatically upon discount adjustment',
      actor,
      now,
    });

    const updateRes = await ledgerCol.findOneAndUpdate(
      { _id: lId, courseFee: existing.courseFee, paidAmount: existing.paidAmount },
      {
        $set: discountSetFields,
        $push: discountPushFields,
      },
      { returnDocument: 'after', ...sessionOpt }
    );

    const updated = unwrapFindOneAndUpdateDoc(updateRes);
    if (!updated) {
      throw new Error('Fee ledger was updated concurrently. Please refresh and try again.');
    }

    if (accessRestored && updated.studentId && updated.courseId) {
      await syncClearedCourseAccessOnStudent({
        studentsCol,
        studentId: updated.studentId,
        courseId: updated.courseId,
        now,
        sessionOpt,
      });
    }

    return {
      ledgerId: lId.toString(),
      studentName: updated.studentName || 'Student',
      studentEmail: updated.studentEmail || '',
      courseName: updated.courseName || 'Course',
      courseFee,
      previousDiscount,
      discount: cleanDiscount,
      note: cleanNote,
      netFee: newNetFee,
      paidAmount,
      pendingAmount: newPendingAmount,
      status: nextStatus,
      accessRestored,
    };
  });
};

const BULK_BILLING_MAX_LEDGERS = 250;

/**
 * Bulk update discount and/or target paid amount for multiple selected student ledgers
 * within a single course cleanly, recording delta payment/adjustment entries and
 * reconciling STUDENTS_COLLECTION.Paid_Amount atomically where transactions are supported.
 */
const bulkUpdateCourseStudentLedgers = async (
  {
    courseId,
    ledgerIds = [],
    applyDiscount = false,
    discount,
    applyPaidAmount = false,
    paidAmount,
    method = 'cash',
    reference = '',
    note = '',
    reason = '',
  } = {},
  actor = null
) => {
  if (!ObjectId.isValid(courseId)) {
    throw new Error('Invalid course identifier.');
  }

  const shouldApplyDiscount =
    applyDiscount === true || applyDiscount === 'true' || applyDiscount === '1' || applyDiscount === 1;
  const shouldApplyPaidAmount =
    applyPaidAmount === true || applyPaidAmount === 'true' || applyPaidAmount === '1' || applyPaidAmount === 1;

  if (!shouldApplyDiscount && !shouldApplyPaidAmount) {
    throw new Error('Select at least one bulk action: Apply Discount or Set Paid Amount.');
  }

  let rawIds = ledgerIds;
  if (typeof rawIds === 'string') {
    const trimmed = rawIds.trim();
    if (trimmed.startsWith('[')) {
      try {
        rawIds = JSON.parse(trimmed);
      } catch (e) {
        rawIds = trimmed.split(',').map((v) => v.trim()).filter(Boolean);
      }
    } else {
      rawIds = trimmed.split(',').map((v) => v.trim()).filter(Boolean);
    }
  }

  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw new Error('Select at least one student ledger in this course.');
  }

  const uniqueIdStrings = [];
  const seenIds = new Set();
  for (const item of rawIds) {
    const str = String(item || '').trim();
    if (!ObjectId.isValid(str)) {
      throw new Error('One or more selected ledger identifiers are invalid.');
    }
    if (!seenIds.has(str)) {
      seenIds.add(str);
      uniqueIdStrings.push(str);
    }
  }

  if (uniqueIdStrings.length > BULK_BILLING_MAX_LEDGERS) {
    throw new Error(`Cannot bulk-update more than ${BULK_BILLING_MAX_LEDGERS} student ledgers at once.`);
  }

  let targetDiscountInput = 0;
  if (shouldApplyDiscount) {
    const rawDiscount = Number(discount);
    targetDiscountInput = roundCurrency(rawDiscount);
    if (discount === undefined || discount === null || String(discount).trim() === '' || !Number.isFinite(rawDiscount) || targetDiscountInput < 0) {
      throw new Error('Discount must be a non-negative finite number.');
    }
  }

  let targetPaidInput = 0;
  let normalizedMethod = 'cash';
  let cleanReference = '';
  if (shouldApplyPaidAmount) {
    const rawPaid = Number(paidAmount);
    targetPaidInput = roundCurrency(rawPaid);
    if (paidAmount === undefined || paidAmount === null || String(paidAmount).trim() === '' || !Number.isFinite(rawPaid) || targetPaidInput < 0) {
      throw new Error('Paid amount must be a non-negative finite number.');
    }
    normalizedMethod = String(method || 'cash').trim().toLowerCase();
    if (!ALLOWED_PAYMENT_METHODS.has(normalizedMethod)) {
      throw new Error('Invalid payment method.');
    }
    cleanReference = String(reference || '').trim().slice(0, 100);
  }

  const cleanNote = requireMandatoryNote(
    note || reason,
    'A non-empty note or reason is required for bulk billing updates.',
    300
  );

  const cId = new ObjectId(courseId);
  const objectIds = uniqueIdStrings.map((id) => new ObjectId(id));
  const database = db.get();
  const coursesCol = database.collection(collection.COURSE_COLLECTION);
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const actorId = actor?._id ? String(actor._id) : null;
  const actorName = String(actor?.name || actor?.Name || 'Finance');
  const actorEmail = String(actor?.email || actor?.Email || '');
  const now = new Date();

  const courseDoc = await coursesCol.findOne(
    { _id: cId },
    { projection: { name: 1 } }
  );
  if (!courseDoc) {
    throw new Error('Course not found.');
  }

  const outcome = await runWithOptionalTransaction(async (session) => {
    const sessionOpt = session ? { session } : {};
    const existingLedgers = await ledgerCol
      .find({ _id: { $in: objectIds } }, sessionOpt)
      .toArray();
    const byId = new Map(existingLedgers.map((doc) => [String(doc._id), doc]));

    const updated = [];
    const skipped = [];
    const failed = [];
    const affectedStudentIds = new Set();

    for (const idStr of uniqueIdStrings) {
      const existing = byId.get(idStr);
      if (!existing) {
        failed.push({ ledgerId: idStr, studentId: '', studentName: 'Unknown', reason: 'Student fee ledger not found.' });
        continue;
      }
      if (String(existing.courseId || '') !== cId.toString()) {
        failed.push({
          ledgerId: idStr,
          studentId: existing.studentId ? String(existing.studentId) : '',
          studentName: existing.studentName || 'Student',
          reason: 'Selected ledger does not belong to this course.',
        });
        continue;
      }
      if (existing.removedFromCourse === true) {
        failed.push({
          ledgerId: idStr,
          studentId: existing.studentId ? String(existing.studentId) : '',
          studentName: existing.studentName || 'Student',
          reason: 'Student was removed from this course.',
        });
        continue;
      }

      const courseFee = Math.max(0, roundCurrency(existing.courseFee || 0));
      const currentDiscount = Math.max(0, roundCurrency(existing.discount || 0));
      const currentPaid = Math.max(0, roundCurrency(existing.paidAmount || 0));

      const nextDiscount = shouldApplyDiscount ? targetDiscountInput : currentDiscount;
      if (nextDiscount > courseFee) {
        failed.push({
          ledgerId: idStr,
          studentId: existing.studentId ? String(existing.studentId) : '',
          studentName: existing.studentName || 'Student',
          reason: `Discount (${nextDiscount}) cannot exceed course fee (${courseFee}).`,
        });
        continue;
      }

      const newNetFee = Math.max(0, roundCurrency(courseFee - nextDiscount));
      const nextPaid = shouldApplyPaidAmount ? targetPaidInput : currentPaid;
      if (nextPaid < 0) {
        failed.push({
          ledgerId: idStr,
          studentId: existing.studentId ? String(existing.studentId) : '',
          studentName: existing.studentName || 'Student',
          reason: 'Paid amount cannot be negative.',
        });
        continue;
      }
      if (nextPaid > newNetFee) {
        failed.push({
          ledgerId: idStr,
          studentId: existing.studentId ? String(existing.studentId) : '',
          studentName: existing.studentName || 'Student',
          reason: `Paid amount (${nextPaid}) exceeds updated net fee (${newNetFee}).`,
        });
        continue;
      }

      const discountChanged = nextDiscount !== currentDiscount;
      const paidDelta = roundCurrency(nextPaid - currentPaid);
      const paidChanged = shouldApplyPaidAmount && paidDelta !== 0;

      if (!discountChanged && !paidChanged) {
        skipped.push({
          ledgerId: idStr,
          studentId: existing.studentId ? String(existing.studentId) : '',
          studentName: existing.studentName || 'Student',
          reason: 'No change required (values already match).',
        });
        continue;
      }

      const newPendingAmount = Math.max(0, roundCurrency(newNetFee - nextPaid));
      const nextStatus = computeFeeStatus(newNetFee, nextPaid, newPendingAmount);

      const setFields = {
        discount: nextDiscount,
        netFee: newNetFee,
        paidAmount: nextPaid,
        pendingAmount: newPendingAmount,
        status: nextStatus,
        updatedAt: now,
      };
      const pushFields = {};
      const accessRestored = applySettledFeeAccessClearToUpdate({
        ledgerDoc: existing,
        pendingAmount: newPendingAmount,
        setFields,
        pushFields,
        reason: cleanNote || 'Cleared automatically upon bulk billing update',
        actor,
        now,
      });

      if (discountChanged) {
        setFields.discountNote = cleanNote;
        setFields.discountUpdatedBy = actorId;
        pushFields.discountHistory = {
          $each: [
            {
              previousDiscount: currentDiscount,
              discount: nextDiscount,
              netFee: newNetFee,
              note: cleanNote,
              updatedBy: actorId,
              updatedByEmail: actorEmail,
              updatedAt: now,
              bulkUpdate: true,
            },
          ],
          $slice: -25,
        };
      }

      let paymentEntry = null;
      if (paidChanged) {
        const paymentNote =
          paidDelta < 0
            ? `[Paid Adjustment ${paidDelta}] ${cleanNote}`.slice(0, 300)
            : cleanNote;
        paymentEntry = {
          _id: new ObjectId(),
          amount: paidDelta,
          method: normalizedMethod,
          reference: cleanReference,
          note: paymentNote,
          adjustment: paidDelta < 0,
          adjustmentType: paidDelta < 0 ? 'downward_set_paid_correction' : 'bulk_set_paid',
          previousPaidAmount: currentPaid,
          targetPaidAmount: nextPaid,
          paidAt: now,
          recordedBy: actorId,
          recordedByName: actorName,
          recordedByEmail: actorEmail,
        };
        setFields.lastPaymentAt = now;
        setFields.lastPaymentNote = paymentNote;
        pushFields.payments = paymentEntry;
      }

      const updateDoc = { $set: setFields };
      if (Object.keys(pushFields).length > 0) {
        updateDoc.$push = pushFields;
      }

      const updateRes = await ledgerCol.findOneAndUpdate(
        {
          _id: existing._id,
          courseId: existing.courseId,
          removedFromCourse: { $ne: true },
          courseFee: existing.courseFee,
          discount: existing.discount,
          paidAmount: existing.paidAmount,
        },
        updateDoc,
        { returnDocument: 'after', ...sessionOpt }
      );
      const saved = unwrapFindOneAndUpdateDoc(updateRes);
      if (!saved) {
        failed.push({
          ledgerId: idStr,
          studentId: existing.studentId ? String(existing.studentId) : '',
          studentName: existing.studentName || 'Student',
          reason: 'Fee ledger was modified concurrently. Please refresh and retry.',
        });
        continue;
      }

      if (accessRestored && saved.studentId && saved.courseId) {
        await syncClearedCourseAccessOnStudent({
          studentsCol,
          studentId: saved.studentId,
          courseId: saved.courseId,
          now,
          sessionOpt,
        });
      }

      if (paidChanged && saved.studentId && ObjectId.isValid(saved.studentId)) {
        affectedStudentIds.add(String(saved.studentId));
      }

      updated.push({
        ledgerId: idStr,
        studentId: saved.studentId ? String(saved.studentId) : '',
        studentName: saved.studentName || 'Student',
        studentEmail: saved.studentEmail || '',
        courseFee,
        previousDiscount: currentDiscount,
        discount: nextDiscount,
        netFee: newNetFee,
        previousPaidAmount: currentPaid,
        paidAmount: nextPaid,
        paidDelta: paidChanged ? paidDelta : 0,
        pendingAmount: newPendingAmount,
        status: nextStatus,
        accessRestored,
        paymentId: paymentEntry ? String(paymentEntry._id) : null,
      });
    }

    for (const sId of affectedStudentIds) {
      await reconcileStudentPaidAmount(sId, sessionOpt);
    }

    if (updated.length === 0 && skipped.length === 0 && failed.length > 0) {
      const firstErr = new Error(failed[0].reason || 'Bulk billing update failed.');
      firstErr.failed = failed;
      throw firstErr;
    }

    return {
      courseId: cId.toString(),
      courseName: courseDoc.name || 'Course',
      applyDiscount: shouldApplyDiscount,
      discount: shouldApplyDiscount ? targetDiscountInput : null,
      applyPaidAmount: shouldApplyPaidAmount,
      paidAmount: shouldApplyPaidAmount ? targetPaidInput : null,
      method: shouldApplyPaidAmount ? normalizedMethod : null,
      reference: shouldApplyPaidAmount ? cleanReference : '',
      note: cleanNote,
      updatedCount: updated.length,
      unchangedCount: skipped.length,
      failedCount: failed.length,
      updated,
      skipped,
      failed,
    };
  });

  return outcome;
};

/**
 * Deny or restore course access for a student based on pending fee ledger state.
 * Also syncs access metadata onto the student's embedded course enrollment record.
 */
const setCourseFeeAccess = async (ledgerId, { denied, reason = '', note = '' } = {}, actor = null) => {
  if (!ObjectId.isValid(ledgerId)) {
    throw new Error('Invalid student fee ledger identifier.');
  }

  const isDenied =
    denied === true ||
    denied === 'true' ||
    denied === 'deny' ||
    denied === 'denied' ||
    denied === 'denied_pending_fee';

  const cleanReason = requireMandatoryNote(
    reason || note,
    isDenied
      ? 'A reason is required when denying course access.'
      : 'A reason is required when restoring course access.',
    500
  );

  const accessStatus = isDenied ? 'denied_pending_fee' : 'active';
  const storedReason = isDenied ? cleanReason : '';
  const now = new Date();
  const lId = new ObjectId(ledgerId);
  const database = db.get();
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);

  const historyEntry = {
    denied: isDenied,
    accessStatus,
    reason: cleanReason,
    updatedBy: actor?._id ? String(actor._id) : null,
    updatedByEmail: String(actor?.email || actor?.Email || ''),
    updatedAt: now,
  };

  const updateRes = await ledgerCol.findOneAndUpdate(
    { _id: lId },
    {
      $set: {
        feeAccessDenied: isDenied,
        accessStatus,
        feeAccessReason: storedReason,
        lastAccessActionReason: cleanReason,
        feeAccessUpdatedAt: now,
        feeAccessUpdatedBy: actor?._id ? String(actor._id) : null,
        feeAccessUpdatedByEmail: String(actor?.email || actor?.Email || ''),
        updatedAt: now,
      },
      $push: {
        accessHistory: {
          $each: [historyEntry],
          $slice: -25,
        },
      },
    },
    { returnDocument: 'after' }
  );

  const updated = unwrapFindOneAndUpdateDoc(updateRes);
  if (!updated) {
    throw new Error('Student fee ledger not found.');
  }

  if (updated.studentId && updated.courseId && ObjectId.isValid(updated.studentId)) {
    await studentsCol.updateOne(
      { _id: new ObjectId(updated.studentId), 'course.courseId': String(updated.courseId) },
      {
        $set: {
          'course.$.feeAccessDenied': isDenied,
          'course.$.accessStatus': accessStatus,
          'course.$.feeAccessReason': storedReason,
          'course.$.feeAccessUpdatedAt': now,
        },
      }
    );
  }

  return {
    ledgerId: lId.toString(),
    studentId: updated.studentId ? String(updated.studentId) : '',
    studentName: updated.studentName || 'Student',
    studentEmail: updated.studentEmail || '',
    courseId: updated.courseId ? String(updated.courseId) : '',
    courseName: updated.courseName || 'Course',
    feeAccessDenied: isDenied,
    accessStatus,
    feeAccessReason: storedReason,
    actionReason: cleanReason,
    feeAccessUpdatedAt: now,
    pendingAmount: roundCurrency(updated.pendingAmount || 0),
    status: updated.status || 'pending',
  };
};

/**
 * Determine whether a student is permitted to access course content under fee rules.
 */
const canAccessCourseByFee = async ({
  studentId,
  courseId,
  enforcePendingBalance = false,
  now = new Date(),
} = {}) => {
  if (!ObjectId.isValid(studentId) || !ObjectId.isValid(courseId)) {
    return { allowed: true, status: 'active', accessStatus: 'active' };
  }

  const database = db.get();
  const sId = new ObjectId(studentId);
  const cId = new ObjectId(courseId);
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);

  const [ledger, student] = await Promise.all([
    ledgerCol.findOne(
      { studentId: sId, courseId: cId },
      {
        projection: {
          studentId: 1,
          courseId: 1,
          studentName: 1,
          studentEmail: 1,
          courseName: 1,
          currency: 1,
          feeAccessDenied: 1,
          accessStatus: 1,
          feeAccessReason: 1,
          removedFromCourse: 1,
          removalReason: 1,
          enrollmentEndDate: 1,
          pendingAmount: 1,
          status: 1,
        },
      }
    ),
    studentsCol.findOne(
      { _id: sId },
      {
        projection: {
          Name: 1,
          name: 1,
          email: 1,
          Email: 1,
          End_Date: 1,
          status: 1,
          account_Status: 1,
          course: 1,
        },
      }
    ),
  ]);

  if (student?.account_Status?.isDeleted || student?.account_Status?.isBlocked) {
    return {
      allowed: false,
      reason: 'Student account is inactive or blocked.',
      pendingAmount: roundCurrency(ledger?.pendingAmount || 0),
      status: ledger?.status || 'blocked',
      accessStatus: 'blocked',
    };
  }

  if (ledger?.removedFromCourse === true) {
    return {
      allowed: false,
      reason: ledger.removalReason || 'Enrollment removed from course.',
      pendingAmount: roundCurrency(ledger.pendingAmount || 0),
      status: 'removed',
      accessStatus: 'removed_from_course',
    };
  }

  const enrollment = Array.isArray(student?.course)
    ? student.course.find((c) => String(c.courseId) === String(courseId))
    : null;
  const effectiveEndDate = enrollment?.End_Date ?? student?.End_Date ?? ledger?.enrollmentEndDate ?? null;

  if (isEnrollmentEndDateExpired(effectiveEndDate, now)) {
    const expiredReason = 'Course access auto-cut: enrollment End Date has expired.';
    await applyExpiredAccessCut({
      database,
      ledger,
      student,
      courseId: String(courseId),
      courseName: ledger?.courseName || enrollment?.courseName || 'Course',
      endDate: effectiveEndDate,
      now,
      reason: expiredReason,
    });
    if (student && student.status !== false) {
      const hasFutureCourse = Array.isArray(student.course)
        ? student.course.some((c) => !isEnrollmentEndDateExpired(c.End_Date || student.End_Date, now))
        : false;
      if (!hasFutureCourse) {
        await studentsCol.updateOne(
          { _id: sId, status: { $ne: false } },
          { $set: { status: false, updatedAt: now } }
        );
      }
    }
    return {
      allowed: false,
      reason: expiredReason,
      pendingAmount: roundCurrency(ledger?.pendingAmount || 0),
      status: ledger?.status || 'expired',
      accessStatus: 'denied_expired',
      endDate: effectiveEndDate,
    };
  }

  if (ledger) {
    const pendingAmount = roundCurrency(ledger.pendingAmount || 0);
    if (
      ledger.feeAccessDenied === true ||
      ledger.accessStatus === 'denied_pending_fee' ||
      ledger.accessStatus === 'denied_expired'
    ) {
      return {
        allowed: false,
        reason: ledger.feeAccessReason || 'Course access denied due to pending fee payment.',
        pendingAmount,
        status: ledger.status || 'pending',
        accessStatus: ledger.accessStatus || 'denied_pending_fee',
      };
    }
    if (enforcePendingBalance && pendingAmount > 0) {
      return {
        allowed: false,
        reason: 'Course access requires clearing pending fees.',
        pendingAmount,
        status: ledger.status || 'pending',
        accessStatus: 'denied_pending_fee',
      };
    }
    return {
      allowed: true,
      pendingAmount,
      status: ledger.status || 'paid',
      accessStatus: ledger.accessStatus || 'active',
    };
  }

  if (
    enrollment &&
    (enrollment.feeAccessDenied === true ||
      enrollment.accessStatus === 'denied_pending_fee' ||
      enrollment.accessStatus === 'denied_expired')
  ) {
    return {
      allowed: false,
      reason: enrollment.feeAccessReason || 'Course access denied due to pending fee payment.',
      pendingAmount: 0,
      status: 'pending',
      accessStatus: enrollment.accessStatus || 'denied_pending_fee',
    };
  }

  return { allowed: true, pendingAmount: 0, status: 'active', accessStatus: 'active' };
};

/**
 * Parse and validate a fee deadline input (accepts today or future date, or null/empty to clear).
 */
const parseDeadlineInput = (rawDeadline, rawAutoDeny) => {
  const rawStr = rawDeadline === null || rawDeadline === undefined ? '' : String(rawDeadline).trim();
  if (!rawStr) {
    return { feeDeadline: null, autoDenyOnDeadline: false };
  }

  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(rawStr)
    ? new Date(`${rawStr}T23:59:59.999Z`)
    : new Date(rawStr);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('Invalid fee deadline date.');
  }

  const now = new Date();
  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
  if (parsed.getTime() < todayStart.getTime()) {
    throw new Error('Fee deadline must be today or a future date.');
  }

  const autoDenyOnDeadline =
    rawAutoDeny === true ||
    rawAutoDeny === 'true' ||
    rawAutoDeny === 'on' ||
    rawAutoDeny === '1';

  return { feeDeadline: parsed, autoDenyOnDeadline };
};

/**
 * Set or clear the payment deadline and auto-deny flag on a student's fee ledger.
 */
const setFeeDeadline = async (
  ledgerId,
  { feeDeadline = null, autoDenyOnDeadline = false, note = '', reason = '' } = {},
  actor = null
) => {
  if (!ObjectId.isValid(ledgerId)) {
    throw new Error('Invalid student fee ledger identifier.');
  }

  const cleanNote = requireMandatoryNote(
    note || reason,
    'A note/reason is required when updating a fee deadline.',
    300
  );
  const { feeDeadline: parsedDeadline, autoDenyOnDeadline: parsedAutoDeny } = parseDeadlineInput(
    feeDeadline,
    autoDenyOnDeadline
  );
  const now = new Date();
  const actorId = actor?._id ? String(actor._id) : null;
  const actorEmail = String(actor?.email || actor?.Email || '');
  const lId = new ObjectId(ledgerId);
  const database = db.get();
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);

  const historyEntry = {
    feeDeadline: parsedDeadline,
    autoDenyOnDeadline: parsedAutoDeny,
    note: cleanNote,
    updatedBy: actorId,
    updatedByEmail: actorEmail,
    updatedAt: now,
  };

  const updateRes = await ledgerCol.findOneAndUpdate(
    { _id: lId },
    {
      $set: {
        feeDeadline: parsedDeadline,
        autoDenyOnDeadline: parsedAutoDeny,
        feeDeadlineNote: cleanNote,
        autoDeniedAt: null,
        feeDeadlineUpdatedAt: now,
        feeDeadlineUpdatedBy: actorId,
        updatedAt: now,
      },
      $push: {
        deadlineHistory: {
          $each: [historyEntry],
          $slice: -25,
        },
      },
    },
    { returnDocument: 'after' }
  );

  const updated = unwrapFindOneAndUpdateDoc(updateRes);
  if (!updated) {
    throw new Error('Student fee ledger not found.');
  }

  if (updated.studentId && updated.courseId && ObjectId.isValid(updated.studentId)) {
    await studentsCol.updateOne(
      { _id: new ObjectId(updated.studentId), 'course.courseId': String(updated.courseId) },
      {
        $set: {
          'course.$.feeDeadline': parsedDeadline,
          'course.$.autoDenyOnDeadline': parsedAutoDeny,
        },
      }
    );
  }

  return {
    ledgerId: lId.toString(),
    studentId: updated.studentId ? String(updated.studentId) : '',
    studentName: updated.studentName || 'Student',
    studentEmail: updated.studentEmail || '',
    courseId: updated.courseId ? String(updated.courseId) : '',
    courseName: updated.courseName || 'Course',
    feeDeadline: parsedDeadline,
    autoDenyOnDeadline: parsedAutoDeny,
    note: cleanNote,
    pendingAmount: roundCurrency(updated.pendingAmount || 0),
    status: updated.status || 'pending',
  };
};

/**
 * Bulk set or clear fee deadlines across unpaid ledgers for a given course.
 */
const setCourseFeeDeadlines = async (
  { courseId, feeDeadline = null, autoDenyOnDeadline = false, note = '', reason = '' } = {},
  actor = null
) => {
  if (!ObjectId.isValid(courseId)) {
    throw new Error('Invalid course identifier.');
  }

  const cleanNote = requireMandatoryNote(
    note || reason,
    'A note/reason is required when updating course fee deadlines.',
    300
  );
  const { feeDeadline: parsedDeadline, autoDenyOnDeadline: parsedAutoDeny } = parseDeadlineInput(
    feeDeadline,
    autoDenyOnDeadline
  );

  const now = new Date();
  const actorId = actor?._id ? String(actor._id) : null;
  const actorEmail = String(actor?.email || actor?.Email || '');
  const cId = new ObjectId(courseId);
  const database = db.get();
  const coursesCol = database.collection(collection.COURSE_COLLECTION);
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);

  const courseDoc = await coursesCol.findOne(
    { _id: cId },
    { projection: { name: 1, feeDeadline: 1, autoDenyOnDeadline: 1 } }
  );
  if (!courseDoc) {
    throw new Error('Course not found.');
  }

  await syncStudentFeeLedgers({ courseId: cId.toString() });

  const historyEntry = {
    feeDeadline: parsedDeadline,
    autoDenyOnDeadline: parsedAutoDeny,
    note: cleanNote,
    updatedBy: actorId,
    updatedByEmail: actorEmail,
    updatedAt: now,
  };

  await coursesCol.updateOne(
    { _id: cId },
    {
      $set: {
        feeDeadline: parsedDeadline,
        autoDenyOnDeadline: parsedAutoDeny,
        feeDeadlineNote: cleanNote,
        feeDeadlineUpdatedAt: now,
        feeDeadlineUpdatedBy: actorId,
        updatedAt: now,
      },
      $push: {
        deadlineHistory: {
          $each: [historyEntry],
          $slice: -25,
        },
      },
    }
  );

  const ledgerFilter = parsedDeadline
    ? {
      courseId: cId,
      removedFromCourse: { $ne: true },
      status: { $ne: 'paid' },
      pendingAmount: { $gt: 0 },
    }
    : {
      courseId: cId,
      removedFromCourse: { $ne: true },
      $or: [{ feeDeadline: { $ne: null } }, { autoDenyOnDeadline: true }],
    };

  const targetStudentIds = typeof ledgerCol.distinct === 'function'
    ? await ledgerCol.distinct('studentId', ledgerFilter)
    : [];

  const result = await ledgerCol.updateMany(
    ledgerFilter,
    {
      $set: {
        feeDeadline: parsedDeadline,
        autoDenyOnDeadline: parsedAutoDeny,
        feeDeadlineNote: cleanNote,
        autoDeniedAt: null,
        feeDeadlineUpdatedAt: now,
        feeDeadlineUpdatedBy: actorId,
        updatedAt: now,
      },
      $push: {
        deadlineHistory: {
          $each: [historyEntry],
          $slice: -25,
        },
      },
    }
  );

  if (typeof studentsCol.updateMany === 'function') {
    const enrollmentMatch = parsedDeadline && targetStudentIds.length
      ? { _id: { $in: targetStudentIds }, 'course.courseId': cId.toString() }
      : { 'course.courseId': cId.toString() };

    if (parsedDeadline ? targetStudentIds.length > 0 : true) {
      await studentsCol.updateMany(
        enrollmentMatch,
        {
          $set: {
            'course.$[elem].feeDeadline': parsedDeadline,
            'course.$[elem].autoDenyOnDeadline': parsedAutoDeny,
          },
        },
        {
          arrayFilters: [{ 'elem.courseId': cId.toString() }],
        }
      );
    }
  }

  return {
    courseId: cId.toString(),
    courseName: courseDoc.name || 'Course',
    matchedCount: result?.matchedCount || 0,
    modifiedCount: result?.modifiedCount || 0,
    feeDeadline: parsedDeadline,
    autoDenyOnDeadline: parsedAutoDeny,
    note: cleanNote,
  };
};

/**
 * Send a payment reminder on a ledger during its active fee deadline period and record history.
 */
const sendFeeReminder = async (
  ledgerId,
  { channel = 'email', note = '', reason = '' } = {},
  actor = null,
  { now = new Date(), allowPastDeadline = false } = {}
) => {
  if (!ObjectId.isValid(ledgerId)) {
    throw new Error('Invalid student fee ledger identifier.');
  }

  const cleanChannel = String(channel || 'email').trim().toLowerCase() === 'system' ? 'system' : 'email';
  const cleanNote = requireMandatoryNote(
    note || reason,
    'A note/reason is required when sending a payment reminder.',
    300
  );
  const lId = new ObjectId(ledgerId);
  const ledgerCol = db.get().collection(collection.STUDENT_FEES_COLLECTION);

  const ledger = await ledgerCol.findOne({ _id: lId });
  if (!ledger) {
    throw new Error('Student fee ledger not found.');
  }

  const pendingAmount = roundCurrency(ledger.pendingAmount || 0);
  if (ledger.status === 'paid' || pendingAmount <= 0) {
    throw new Error('Cannot send fee reminder: ledger is already paid in full.');
  }

  if (!ledger.feeDeadline) {
    throw new Error('Please set a fee deadline before sending a payment reminder.');
  }

  const deadlineDate = new Date(ledger.feeDeadline);
  if (Number.isNaN(deadlineDate.getTime())) {
    throw new Error('Ledger has an invalid fee deadline.');
  }
  if (!allowPastDeadline && deadlineDate.getTime() < now.getTime()) {
    throw new Error('Fee deadline has already passed; extend the deadline or run enforcement.');
  }

  const mailResult = await emailService.sendFinanceNotificationEmail({
    to: ledger.studentEmail,
    studentName: ledger.studentName,
    courseName: ledger.courseName,
    currency: ledger.currency || 'INR',
    pendingAmount,
    feeDeadline: deadlineDate,
    noticeType: 'reminder',
    note: cleanNote,
  });

  const reminderEntry = {
    _id: new ObjectId(),
    channel: cleanChannel,
    note: cleanNote,
    deliveryStatus: mailResult.status,
    dispatched: Boolean(mailResult.dispatched),
    pendingAmount,
    feeDeadline: deadlineDate,
    sentAt: now,
    sentBy: actor?._id ? String(actor._id) : null,
    sentByEmail: String(actor?.email || actor?.Email || (actor ? '' : 'system:scheduler')),
  };

  const updateRes = await ledgerCol.findOneAndUpdate(
    { _id: lId },
    {
      $set: {
        lastReminderSentAt: now,
        lastReminderNote: cleanNote,
        updatedAt: now,
      },
      $inc: { reminderCount: 1 },
      $push: {
        reminderHistory: {
          $each: [reminderEntry],
          $slice: -25,
        },
      },
    },
    { returnDocument: 'after' }
  );
  const updated = unwrapFindOneAndUpdateDoc(updateRes) || ledger;

  return {
    ledgerId: lId.toString(),
    studentId: updated.studentId ? String(updated.studentId) : '',
    studentName: updated.studentName || 'Student',
    studentEmail: updated.studentEmail || '',
    courseId: updated.courseId ? String(updated.courseId) : '',
    courseName: updated.courseName || 'Course',
    currency: updated.currency || 'INR',
    pendingAmount,
    feeDeadline: deadlineDate,
    channel: cleanChannel,
    note: cleanNote,
    deliveryStatus: mailResult.status,
    dispatched: Boolean(mailResult.dispatched),
    reminderCount: Number(updated.reminderCount || (ledger.reminderCount || 0) + 1),
    lastReminderSentAt: now,
  };
};

/**
 * Process active-deadline fee reminders respecting the minimum interval cooldown.
 */
const processDueFeeReminders = async ({
  minIntervalHours = 24,
  limit = 200,
  now = new Date(),
} = {}) => {
  const safeHours = Math.max(1, Number(minIntervalHours) || 24);
  const safeLimit = Math.min(500, Math.max(1, parseInt(limit, 10) || 200));
  const cutoff = new Date(now.getTime() - safeHours * 3600 * 1000);
  const ledgerCol = db.get().collection(collection.STUDENT_FEES_COLLECTION);

  const candidates = await ledgerCol
    .find(
      {
        removedFromCourse: { $ne: true },
        pendingAmount: { $gt: 0 },
        status: { $ne: 'paid' },
        feeDeadline: { $type: 'date', $gte: now },
        $or: [
          { lastReminderSentAt: null },
          { lastReminderSentAt: { $exists: false } },
          { lastReminderSentAt: { $lte: cutoff } },
        ],
      },
      { projection: { _id: 1 } }
    )
    .limit(safeLimit)
    .toArray();

  let sentCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const candidate of candidates) {
    try {
      const res = await sendFeeReminder(
        String(candidate._id),
        { channel: 'email', note: 'Automated deadline fee reminder' },
        null,
        { now }
      );
      if (res.dispatched) {
        sentCount += 1;
      } else {
        skippedCount += 1;
      }
    } catch (err) {
      failedCount += 1;
      logger.warn(`[FinanceDeadline] Reminder skipped/failed for ledger ${candidate._id}:`, err.message);
    }
  }

  return {
    checkedCount: candidates.length,
    sentCount,
    skippedCount,
    failedCount,
    processedAt: now,
  };
};

/**
 * Automatically deny course access for ledgers whose autoDenyOnDeadline is enabled and feeDeadline <= now.
 */
const runAutoDenyExpiredDeadlines = async ({ now = new Date(), limit = 200 } = {}) => {
  const safeLimit = Math.min(500, Math.max(1, parseInt(limit, 10) || 200));
  const database = db.get();
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);

  const expired = await ledgerCol
    .find({
      removedFromCourse: { $ne: true },
      autoDenyOnDeadline: true,
      pendingAmount: { $gt: 0 },
      status: { $ne: 'paid' },
      feeAccessDenied: { $ne: true },
      feeDeadline: { $type: 'date', $lte: now },
    })
    .limit(safeLimit)
    .toArray();

  let deniedCount = 0;
  let notifiedCount = 0;
  const deniedLedgerIds = [];

  for (const doc of expired) {
    const reason = 'Fee payment deadline expired';
    const historyEntry = {
      denied: true,
      accessStatus: 'denied_pending_fee',
      reason,
      updatedBy: null,
      updatedByEmail: 'system:scheduler',
      updatedAt: now,
    };

    const updateRes = await ledgerCol.findOneAndUpdate(
      {
        _id: doc._id,
        removedFromCourse: { $ne: true },
        autoDenyOnDeadline: true,
        pendingAmount: { $gt: 0 },
        status: { $ne: 'paid' },
        feeAccessDenied: { $ne: true },
      },
      {
        $set: {
          feeAccessDenied: true,
          accessStatus: 'denied_pending_fee',
          feeAccessReason: reason,
          autoDeniedAt: now,
          feeAccessUpdatedAt: now,
          feeAccessUpdatedBy: null,
          feeAccessUpdatedByEmail: 'system:scheduler',
          updatedAt: now,
        },
        $push: {
          accessHistory: {
            $each: [historyEntry],
            $slice: -25,
          },
        },
      },
      { returnDocument: 'after' }
    );

    const updated = unwrapFindOneAndUpdateDoc(updateRes);
    if (!updated) continue;

    deniedCount += 1;
    deniedLedgerIds.push(String(updated._id));

    if (updated.studentId && updated.courseId && ObjectId.isValid(updated.studentId)) {
      await studentsCol.updateOne(
        { _id: new ObjectId(updated.studentId), 'course.courseId': String(updated.courseId) },
        {
          $set: {
            'course.$.feeAccessDenied': true,
            'course.$.accessStatus': 'denied_pending_fee',
            'course.$.feeAccessReason': reason,
            'course.$.feeAccessUpdatedAt': now,
          },
        }
      );
    }

    try {
      await auditHelper.logAction({
        actor: { _id: null, Name: 'System Scheduler', Email: 'system:scheduler' },
        action: 'finance.access.auto_denied',
        entityType: 'student_fee_ledger',
        entityId: String(updated._id),
        entityName: updated.studentEmail || updated.studentName || 'Student',
        message: `Auto-denied access on "${updated.courseName}" after deadline expired`,
        metadata: {
          studentId: updated.studentId ? String(updated.studentId) : '',
          courseId: updated.courseId ? String(updated.courseId) : '',
          pendingAmount: roundCurrency(updated.pendingAmount || 0),
          feeDeadline: updated.feeDeadline || null,
          autoDeniedAt: now,
        },
      });
    } catch (auditErr) {
      logger.warn(`[FinanceDeadline] Audit log warning for ${updated._id}:`, auditErr.message);
    }

    try {
      const mailRes = await emailService.sendFinanceNotificationEmail({
        to: updated.studentEmail,
        studentName: updated.studentName,
        courseName: updated.courseName,
        currency: updated.currency || 'INR',
        pendingAmount: roundCurrency(updated.pendingAmount || 0),
        feeDeadline: updated.feeDeadline,
        noticeType: 'auto_denied',
        reason,
      });
      if (mailRes.dispatched) notifiedCount += 1;
    } catch (mailErr) {
      logger.warn(`[FinanceDeadline] Auto-deny notice warning for ${updated._id}:`, mailErr.message);
    }
  }

  const expiredEnrollments = await runAutoCutExpiredEnrollments({
    now,
    limit: safeLimit,
    sendEmail: true,
  });

  return {
    checkedCount: expired.length,
    deniedCount,
    notifiedCount: notifiedCount + (expiredEnrollments.notifiedCount || 0),
    deniedLedgerIds,
    expiredEnrollmentDeniedCount: expiredEnrollments.deniedCount || 0,
    expiredEnrollmentLedgerIds: expiredEnrollments.deniedLedgerIds || [],
    expiredStudentIds: expiredEnrollments.expiredStudentIds || [],
    processedAt: now,
  };
};

/**
 * Archive a student-course fee ledger as removed with a mandatory written reason (>= 10 chars)
 * and atomically unenroll the student from that course in STUDENTS_COLLECTION inside an optional transaction.
 * Never deletes financial ledger history.
 */
const removeStudentFromCourseByLedger = async (ledgerId, { reason = '', note = '' } = {}, actor = null) => {
  if (!ObjectId.isValid(ledgerId)) {
    throw new Error('Invalid student fee ledger identifier.');
  }

  const cleanReason = String(reason || note || '').trim().slice(0, 500);
  if (cleanReason.length < 10) {
    throw new Error('A written reason of at least 10 characters is required to remove a student from a course.');
  }

  const database = db.get();
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const lId = new ObjectId(ledgerId);
  const now = new Date();
  const actorId = actor?._id ? String(actor._id) : null;
  const actorName = String(actor?.name || actor?.Name || 'Finance');
  const actorEmail = String(actor?.email || actor?.Email || '');

  return runWithOptionalTransaction(async (session) => {
    const sessionOpt = session ? { session } : {};
    const existing = await ledgerCol.findOne({ _id: lId }, sessionOpt);
    if (!existing) {
      throw new Error('Student fee ledger not found.');
    }
    if (existing.removedFromCourse === true) {
      throw new Error('This student has already been removed from the course.');
    }

    const historyEntry = {
      denied: true,
      accessStatus: 'removed_from_course',
      reason: cleanReason,
      updatedBy: actorId,
      updatedByEmail: actorEmail,
      updatedAt: now,
    };

    const updateRes = await ledgerCol.findOneAndUpdate(
      { _id: lId, removedFromCourse: { $ne: true } },
      {
        $set: {
          removedFromCourse: true,
          status: 'removed',
          accessStatus: 'removed_from_course',
          feeAccessDenied: true,
          feeAccessReason: cleanReason,
          removalReason: cleanReason,
          removedAt: now,
          removedBy: actorId,
          removedByName: actorName,
          removedByEmail: actorEmail,
          autoDenyOnDeadline: false,
          feeAccessUpdatedAt: now,
          feeAccessUpdatedBy: actorId,
          feeAccessUpdatedByEmail: actorEmail,
          updatedAt: now,
        },
        $push: {
          accessHistory: {
            $each: [historyEntry],
            $slice: -25,
          },
        },
      },
      { returnDocument: 'after', ...sessionOpt }
    );

    const updated = unwrapFindOneAndUpdateDoc(updateRes);
    if (!updated) {
      throw new Error('Ledger was modified concurrently. Please refresh and try again.');
    }

    if (updated.studentId && updated.courseId && ObjectId.isValid(updated.studentId)) {
      const sId = new ObjectId(updated.studentId);
      const courseIdStr = String(updated.courseId);
      const studentDoc = await studentsCol.findOne(
        { _id: sId },
        { projection: { course: 1, Enrolled_Course: 1, package: 1 }, ...sessionOpt }
      );

      const remainingCourses = Array.isArray(studentDoc?.course)
        ? studentDoc.course.filter((c) => String(c.courseId) !== courseIdStr)
        : [];

      const studentSet = { updatedAt: now };
      if (studentDoc && typeof studentDoc.Enrolled_Course === 'string') {
        if (studentDoc.Enrolled_Course === updated.courseName || studentDoc.Enrolled_Course === courseIdStr) {
          studentSet.Enrolled_Course = remainingCourses[0]?.courseName || '';
        }
      }

      const pullDoc = { course: { courseId: courseIdStr } };
      if (studentDoc && Array.isArray(studentDoc.Enrolled_Course)) {
        pullDoc.Enrolled_Course = courseIdStr;
      }
      if (studentDoc && Array.isArray(studentDoc.package)) {
        pullDoc.package = courseIdStr;
      }

      await studentsCol.updateOne(
        { _id: sId },
        {
          $pull: pullDoc,
          $set: studentSet,
        },
        sessionOpt
      );
    }

    return {
      ledgerId: lId.toString(),
      studentId: updated.studentId ? String(updated.studentId) : '',
      studentName: updated.studentName || 'Student',
      studentEmail: updated.studentEmail || '',
      courseId: updated.courseId ? String(updated.courseId) : '',
      courseName: updated.courseName || 'Course',
      removalReason: cleanReason,
      removedAt: now,
      netFee: roundCurrency(updated.netFee ?? ((updated.courseFee || 0) - (updated.discount || 0))),
      paidAmount: roundCurrency(updated.paidAmount || 0),
      pendingAmount: roundCurrency(updated.pendingAmount || 0),
      paymentCount: Array.isArray(updated.payments) ? updated.payments.length : 0,
    };
  });
};

const buildLedgerReportFilter = ({
  fromDate = '',
  toDate = '',
  courseId = 'all',
  status = 'all',
  access = 'all',
  includeRemoved = false,
} = {}) => {
  const baseCourseDateQuery = {};
  const paymentDateMatch = {};

  if (courseId && courseId !== 'all' && ObjectId.isValid(courseId)) {
    baseCourseDateQuery.courseId = new ObjectId(courseId);
  }

  const cleanFrom = String(fromDate || '').trim();
  const cleanTo = String(toDate || '').trim();
  if (cleanFrom) {
    const start = new Date(`${cleanFrom}T00:00:00.000Z`);
    if (!Number.isNaN(start.getTime())) {
      baseCourseDateQuery.updatedAt = baseCourseDateQuery.updatedAt || {};
      baseCourseDateQuery.updatedAt.$gte = start;
      paymentDateMatch.$gte = start;
    }
  }
  if (cleanTo) {
    const end = new Date(`${cleanTo}T23:59:59.999Z`);
    if (!Number.isNaN(end.getTime())) {
      baseCourseDateQuery.updatedAt = baseCourseDateQuery.updatedAt || {};
      baseCourseDateQuery.updatedAt.$lte = end;
      paymentDateMatch.$lte = end;
    }
  }

  const activeQuery = { ...baseCourseDateQuery, removedFromCourse: { $ne: true } };
  const removedQuery = { ...baseCourseDateQuery, removedFromCourse: true };
  const csvQuery = { ...baseCourseDateQuery };

  const normalizedStatus = String(status || 'all').trim().toLowerCase();
  if (normalizedStatus === 'removed') {
    csvQuery.removedFromCourse = true;
  } else {
    if (!includeRemoved && normalizedStatus !== 'all') {
      csvQuery.removedFromCourse = { $ne: true };
    }
    if (normalizedStatus === 'pending_fee') {
      activeQuery.pendingAmount = { $gt: 0 };
      csvQuery.pendingAmount = { $gt: 0 };
    } else if (normalizedStatus === 'denied') {
      activeQuery.feeAccessDenied = true;
      csvQuery.feeAccessDenied = true;
    } else if (normalizedStatus !== 'all' && ALLOWED_FEE_STATUSES.has(normalizedStatus)) {
      activeQuery.status = normalizedStatus;
      csvQuery.status = normalizedStatus;
    }
  }

  const normalizedAccess = String(access || 'all').trim().toLowerCase();
  if (normalizedAccess === 'denied') {
    activeQuery.feeAccessDenied = true;
    csvQuery.feeAccessDenied = true;
  } else if (normalizedAccess === 'active') {
    activeQuery.feeAccessDenied = { $ne: true };
    csvQuery.feeAccessDenied = { $ne: true };
  }

  return {
    query: activeQuery,
    activeQuery,
    removedQuery,
    csvQuery,
    paymentDateMatch: Object.keys(paymentDateMatch).length ? paymentDateMatch : null,
    normalizedFilters: {
      fromDate: cleanFrom,
      toDate: cleanTo,
      courseId: courseId && courseId !== 'all' ? String(courseId) : 'all',
      status: normalizedStatus || 'all',
      access: normalizedAccess || 'all',
    },
  };
};

const escapeCsvCell = (value) => {
  if (value === null || value === undefined) return '';
  let str = String(value);
  const formulaPrefix = /^[\t\r ]*[=+\-@]/.test(str);
  if (formulaPrefix) {
    str = `'${str}`;
  }
  if (formulaPrefix || /[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

/**
 * Aggregate finance summary metrics, deadline/removal analytics, per-course breakdown,
 * daily collections, recent payments, and archived course removals.
 */
const getFinanceReport = async (filters = {}) => {
  const {
    activeQuery,
    removedQuery,
    paymentDateMatch,
    normalizedFilters,
  } = buildLedgerReportFilter(filters);
  await syncStudentFeeLedgers({
    courseId: normalizedFilters.courseId !== 'all' ? normalizedFilters.courseId : null,
  });

  const now = new Date();
  const database = db.get();
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const coursesCol = database.collection(collection.COURSE_COLLECTION);

  const paymentPipeline = [{ $match: activeQuery }, { $unwind: '$payments' }];
  if (paymentDateMatch) {
    paymentPipeline.push({ $match: { 'payments.paidAt': paymentDateMatch } });
  }

  const [
    summaryAgg,
    courseBreakdownAgg,
    removedByCourseAgg,
    removedCount,
    removedLedgersRaw,
    trendAgg,
    recentPaymentsAgg,
    allCourses,
  ] = await Promise.all([
    ledgerCol
      .aggregate([
        { $match: activeQuery },
        {
          $group: {
            _id: null,
            totalLedgers: { $sum: 1 },
            totalBilled: { $sum: { $ifNull: ['$netFee', 0] } },
            totalCollected: { $sum: { $ifNull: ['$paidAmount', 0] } },
            totalPending: { $sum: { $ifNull: ['$pendingAmount', 0] } },
            paidCount: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, 1, 0] } },
            partialCount: { $sum: { $cond: [{ $eq: ['$status', 'partial'] }, 1, 0] } },
            pendingCount: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, 1, 0] } },
            deniedCount: { $sum: { $cond: [{ $eq: ['$feeAccessDenied', true] }, 1, 0] } },
            upcomingDeadlineCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $gt: [{ $ifNull: ['$pendingAmount', 0] }, 0] },
                      { $ne: ['$status', 'paid'] },
                      { $ne: ['$feeDeadline', null] },
                      { $gt: ['$feeDeadline', now] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            overdueDeadlineCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $gt: [{ $ifNull: ['$pendingAmount', 0] }, 0] },
                      { $ne: ['$status', 'paid'] },
                      { $ne: ['$feeDeadline', null] },
                      { $lte: ['$feeDeadline', now] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            autoDeniedCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ['$feeAccessDenied', true] },
                      { $ne: ['$autoDeniedAt', null] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            totalRemindersSent: { $sum: { $ifNull: ['$reminderCount', 0] } },
          },
        },
      ])
      .toArray(),
    ledgerCol
      .aggregate([
        { $match: activeQuery },
        {
          $group: {
            _id: { $toString: '$courseId' },
            courseName: { $first: '$courseName' },
            currency: { $first: '$currency' },
            studentCount: { $sum: 1 },
            billedFees: { $sum: { $ifNull: ['$netFee', 0] } },
            collectedAmount: { $sum: { $ifNull: ['$paidAmount', 0] } },
            pendingAmount: { $sum: { $ifNull: ['$pendingAmount', 0] } },
            deniedCount: { $sum: { $cond: [{ $eq: ['$feeAccessDenied', true] }, 1, 0] } },
            upcomingDeadlineCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $gt: [{ $ifNull: ['$pendingAmount', 0] }, 0] },
                      { $ne: ['$status', 'paid'] },
                      { $ne: ['$feeDeadline', null] },
                      { $gt: ['$feeDeadline', now] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            overdueDeadlineCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $gt: [{ $ifNull: ['$pendingAmount', 0] }, 0] },
                      { $ne: ['$status', 'paid'] },
                      { $ne: ['$feeDeadline', null] },
                      { $lte: ['$feeDeadline', now] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
        { $sort: { pendingAmount: -1, collectedAmount: -1 } },
      ])
      .toArray(),
    ledgerCol
      .aggregate([
        { $match: removedQuery },
        {
          $group: {
            _id: { $toString: '$courseId' },
            courseName: { $first: '$courseName' },
            currency: { $first: '$currency' },
            removedCount: { $sum: 1 },
          },
        },
      ])
      .toArray(),
    typeof ledgerCol.countDocuments === 'function'
      ? ledgerCol.countDocuments(removedQuery)
      : Promise.resolve(0),
    ledgerCol
      .find(removedQuery, {
        projection: {
          studentId: 1,
          studentName: 1,
          studentEmail: 1,
          courseId: 1,
          courseName: 1,
          currency: 1,
          netFee: 1,
          paidAmount: 1,
          pendingAmount: 1,
          removalReason: 1,
          removedAt: 1,
          removedByEmail: 1,
        },
      })
      .sort({ removedAt: -1, updatedAt: -1 })
      .limit(25)
      .toArray(),
    ledgerCol
      .aggregate([
        ...paymentPipeline,
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$payments.paidAt' } },
            amount: { $sum: { $ifNull: ['$payments.amount', 0] } },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ])
      .toArray(),
    ledgerCol
      .aggregate([
        ...paymentPipeline,
        { $sort: { 'payments.paidAt': -1 } },
        { $limit: 15 },
        {
          $project: {
            _id: 0,
            ledgerId: { $toString: '$_id' },
            studentName: 1,
            studentEmail: 1,
            courseName: 1,
            currency: { $ifNull: ['$currency', 'INR'] },
            amount: '$payments.amount',
            method: '$payments.method',
            reference: '$payments.reference',
            paidAt: '$payments.paidAt',
          },
        },
      ])
      .toArray(),
    coursesCol
      .find({}, { projection: { _id: 1, name: 1, currency: 1 } })
      .sort({ order: 1, createdAt: -1 })
      .toArray(),
  ]);

  const rawSummary = summaryAgg[0] || {};
  const totalBilled = roundCurrency(rawSummary.totalBilled || 0);
  const totalCollected = roundCurrency(rawSummary.totalCollected || 0);
  const totalPending = roundCurrency(rawSummary.totalPending || 0);
  const collectionRate = totalBilled > 0
    ? Math.round((totalCollected / totalBilled) * 1000) / 10
    : 0;

  const courseNameMap = new Map(allCourses.map((c) => [c._id.toString(), c]));
  const removedByCourseMap = new Map(removedByCourseAgg.map((r) => [String(r._id), r]));
  const courseBreakdownMap = new Map();

  for (const row of courseBreakdownAgg) {
    const courseIdStr = String(row._id);
    const meta = courseNameMap.get(courseIdStr);
    const billed = roundCurrency(row.billedFees || 0);
    const collected = roundCurrency(row.collectedAmount || 0);
    const pending = roundCurrency(row.pendingAmount || 0);
    const removedMeta = removedByCourseMap.get(courseIdStr);
    courseBreakdownMap.set(courseIdStr, {
      courseId: courseIdStr,
      courseName: meta?.name || row.courseName || 'Course',
      currency: String(meta?.currency || row.currency || 'INR').toUpperCase(),
      studentCount: row.studentCount || 0,
      billedFees: billed,
      collectedAmount: collected,
      pendingAmount: pending,
      deniedCount: row.deniedCount || 0,
      upcomingDeadlineCount: row.upcomingDeadlineCount || 0,
      overdueDeadlineCount: row.overdueDeadlineCount || 0,
      removedCount: removedMeta?.removedCount || 0,
      collectionRate: billed > 0 ? Math.round((collected / billed) * 1000) / 10 : 0,
    });
  }

  for (const rRow of removedByCourseAgg) {
    const courseIdStr = String(rRow._id);
    if (courseBreakdownMap.has(courseIdStr)) continue;
    const meta = courseNameMap.get(courseIdStr);
    courseBreakdownMap.set(courseIdStr, {
      courseId: courseIdStr,
      courseName: meta?.name || rRow.courseName || 'Course',
      currency: String(meta?.currency || rRow.currency || 'INR').toUpperCase(),
      studentCount: 0,
      billedFees: 0,
      collectedAmount: 0,
      pendingAmount: 0,
      deniedCount: 0,
      upcomingDeadlineCount: 0,
      overdueDeadlineCount: 0,
      removedCount: rRow.removedCount || 0,
      collectionRate: 0,
    });
  }

  const courseBreakdown = [...courseBreakdownMap.values()];

  const removedLedgers = (Array.isArray(removedLedgersRaw) ? removedLedgersRaw : []).map((d) => ({
    ledgerId: String(d._id),
    studentId: d.studentId ? String(d.studentId) : '',
    studentName: d.studentName || 'Student',
    studentEmail: d.studentEmail || '',
    courseId: d.courseId ? String(d.courseId) : '',
    courseName: d.courseName || 'Course',
    currency: String(d.currency || 'INR').toUpperCase(),
    netFee: roundCurrency(d.netFee || 0),
    paidAmount: roundCurrency(d.paidAmount || 0),
    pendingAmount: roundCurrency(d.pendingAmount || 0),
    removalReason: d.removalReason || '',
    removedAt: d.removedAt || null,
    removedByEmail: d.removedByEmail || '',
  }));

  const trend = trendAgg.map((row) => ({
    date: row._id || 'Unknown',
    amount: roundCurrency(row.amount || 0),
    count: row.count || 0,
  }));

  return {
    summary: {
      totalLedgers: rawSummary.totalLedgers || 0,
      totalBilled,
      totalCollected,
      totalPending,
      collectionRate,
      paidCount: rawSummary.paidCount || 0,
      partialCount: rawSummary.partialCount || 0,
      pendingCount: rawSummary.pendingCount || 0,
      deniedCount: rawSummary.deniedCount || 0,
      upcomingDeadlineCount: rawSummary.upcomingDeadlineCount || 0,
      overdueDeadlineCount: rawSummary.overdueDeadlineCount || 0,
      autoDeniedCount: rawSummary.autoDeniedCount || 0,
      totalRemindersSent: rawSummary.totalRemindersSent || 0,
      removedCount: Number(removedCount || 0),
    },
    courseBreakdown,
    removedLedgers,
    trend,
    recentPayments: recentPaymentsAgg.map((p) => ({
      ...p,
      amount: roundCurrency(p.amount || 0),
    })),
    courses: allCourses.map((c) => ({ _id: c._id.toString(), name: c.name || 'Course' })),
    filters: normalizedFilters,
  };
};

/**
 * Generate formula-injection-safe CSV export matching report filters.
 */
const exportFinanceReportCsv = async (filters = {}) => {
  const { csvQuery, normalizedFilters } = buildLedgerReportFilter(filters);
  await syncStudentFeeLedgers({
    courseId: normalizedFilters.courseId !== 'all' ? normalizedFilters.courseId : null,
  });

  const docs = await db.get()
    .collection(collection.STUDENT_FEES_COLLECTION)
    .find(csvQuery)
    .sort({ updatedAt: -1, _id: -1 })
    .limit(5000)
    .toArray();

  const headers = [
    'Student Name',
    'Student Email',
    'Student Phone',
    'Course',
    'Currency',
    'Course Fee',
    'Discount',
    'Net Fee',
    'Paid Amount',
    'Pending Amount',
    'Fee Status',
    'Fee Deadline',
    'Auto-Deny Enabled',
    'Reminder Count',
    'Last Reminder Sent',
    'Access Status',
    'Access/Removal Reason',
    'Removed Status',
    'Last Payment Date',
    'Updated At',
  ];

  const rows = docs.map((d) => {
    const removedFromCourse = Boolean(d.removedFromCourse);
    const feeAccessDenied = Boolean(d.feeAccessDenied);
    const accessStatus = d.accessStatus || (removedFromCourse ? 'removed_from_course' : (feeAccessDenied ? 'denied_pending_fee' : 'active'));
    const reasonText = removedFromCourse ? (d.removalReason || d.feeAccessReason || '') : (d.feeAccessReason || '');
    return [
      d.studentName || 'Student',
      d.studentEmail || '',
      d.studentPhone || '',
      d.courseName || 'Course',
      d.currency || 'INR',
      roundCurrency(d.courseFee || 0),
      roundCurrency(d.discount || 0),
      roundCurrency(d.netFee ?? Math.max(0, (d.courseFee || 0) - (d.discount || 0))),
      roundCurrency(d.paidAmount || 0),
      roundCurrency(d.pendingAmount || 0),
      d.status || 'pending',
      d.feeDeadline ? new Date(d.feeDeadline).toISOString().slice(0, 10) : '',
      d.autoDenyOnDeadline ? 'Yes' : 'No',
      Number(d.reminderCount || 0),
      d.lastReminderSentAt ? new Date(d.lastReminderSentAt).toISOString() : '',
      accessStatus,
      reasonText,
      removedFromCourse ? 'Removed' : 'Active',
      d.lastPaymentAt ? new Date(d.lastPaymentAt).toISOString() : '',
      d.updatedAt ? new Date(d.updatedAt).toISOString() : '',
    ].map(escapeCsvCell).join(',');
  });

  return {
    csv: [headers.map(escapeCsvCell).join(','), ...rows].join('\n'),
    rowCount: docs.length,
    filters: normalizedFilters,
  };
};

module.exports = {
  ALLOWED_PAYMENT_METHODS: [...ALLOWED_PAYMENT_METHODS],
  ALLOWED_FEE_STATUSES: [...ALLOWED_FEE_STATUSES],
  roundCurrency,
  requireMandatoryNote,
  isEnrollmentEndDateExpired,
  resolveCourseFee,
  computeFeeStatus,
  computeLedgerBalances,
  escapeCsvCell,
  getCoursesWithPricing,
  syncActiveCourseLedgersPricing,
  updateCoursePrice,
  syncStudentFeeLedgers,
  reconcileStudentPaidAmount,
  createOrEnrollFinanceStudent,
  updateFinanceStudentEnrollment,
  getStudentLedgers,
  getStudentsFeeSummary,
  recordStudentPayment,
  markLedgerPaidInFull,
  markStudentAllFeesPaid,
  updateStudentDiscount,
  bulkUpdateCourseStudentLedgers,
  setCourseFeeAccess,
  canAccessCourseByFee,
  removeStudentFromCourseByLedger,
  parseDeadlineInput,
  setFeeDeadline,
  setCourseFeeDeadlines,
  sendFeeReminder,
  processDueFeeReminders,
  runAutoDenyExpiredDeadlines,
  runAutoCutExpiredEnrollments,
  getFinanceReport,
  exportFinanceReportCsv,
};
