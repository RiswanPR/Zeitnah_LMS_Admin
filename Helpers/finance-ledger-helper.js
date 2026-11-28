'use strict';

const { ObjectId } = require('mongodb');
const db = require('../config/connection');
const collection = require('../config/collections');
const { escapeRegex } = require('./regex-helper');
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
  const feeNotes = String(data.feeNotes || '').trim().slice(0, 500);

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
    let batchRestores = 0;

    for (const student of batch) {
      const enrollments = Array.isArray(student.course) ? student.course : [];
      const singleEnrollment = enrollments.length === 1;
      const legacyPaid = singleEnrollment ? Math.max(0, roundCurrency(student.Paid_Amount || 0)) : 0;

      for (const enrollment of enrollments) {
        const cIdStr = String(enrollment.courseId || '');
        if (!ObjectId.isValid(cIdStr)) continue;
        if (validCourseId && validCourseId !== cIdStr) continue;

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
          continue;
        }

        const clampedPaid = Math.min(Math.max(0, roundCurrency(rawFee)), legacyPaid);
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
        { $match: { removedFromCourse: { $ne: true } } },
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

  const rawStats = aggStats[0] || {};
  const ledgers = docs.map((d) => {
    const feeAccessDenied = Boolean(d.feeAccessDenied);
    const removedFromCourse = Boolean(d.removedFromCourse);
    return {
      _id: String(d._id),
      studentId: String(d.studentId),
      courseId: String(d.courseId),
      studentName: d.studentName || 'Student',
      studentEmail: d.studentEmail || '',
      studentPhone: d.studentPhone || '',
      courseName: d.courseName || 'Course',
      currency: d.currency || 'INR',
      courseFee: roundCurrency(d.courseFee || 0),
      discount: roundCurrency(d.discount || 0),
      netFee: roundCurrency(d.netFee ?? Math.max(0, (d.courseFee || 0) - (d.discount || 0))),
      paidAmount: roundCurrency(d.paidAmount || 0),
      pendingAmount: roundCurrency(d.pendingAmount || 0),
      status: d.status || computeFeeStatus(d.netFee || 0, d.paidAmount || 0, d.pendingAmount || 0),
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
 * Aggregate per-student fee summaries across all enrolled courses with filtering and pagination.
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
  await syncStudentFeeLedgers({ courseId: courseId !== 'all' ? courseId : null });

  const database = db.get();
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const { page: safePage, limit: safeLimit, skip } = normalizePagination(
    { page, limit },
    { defaultLimit: 25, maxLimit: 200 }
  );

  const normalizedStatus = String(status || 'all').trim().toLowerCase();
  const preMatch = {};
  if (normalizedStatus === 'removed') {
    preMatch.removedFromCourse = true;
  } else if (!includeRemoved) {
    preMatch.removedFromCourse = { $ne: true };
  }
  if (courseId && courseId !== 'all' && ObjectId.isValid(courseId)) {
    preMatch.courseId = new ObjectId(courseId);
  }

  const cleanSearch = String(search || '').trim();
  if (cleanSearch) {
    const regex = new RegExp(escapeRegex(cleanSearch), 'i');
    preMatch.$or = [
      { studentName: regex },
      { studentEmail: regex },
      { studentPhone: regex },
      { courseName: regex },
    ];
  }

  const postMatch = {};
  if (normalizedStatus === 'pending_fee') {
    postMatch.totalPending = { $gt: 0 };
  } else if (normalizedStatus === 'denied') {
    postMatch.deniedCount = { $gt: 0 };
  } else if (normalizedStatus !== 'all' && normalizedStatus !== 'removed' && ALLOWED_FEE_STATUSES.has(normalizedStatus)) {
    postMatch.overallStatus = normalizedStatus;
  }

  const normalizedAccess = String(access || 'all').trim().toLowerCase();
  if (normalizedAccess === 'denied') {
    postMatch.deniedCount = { $gt: 0 };
  } else if (normalizedAccess === 'active') {
    postMatch.deniedCount = 0;
  }

  const summaryPipeline = [
    ...(Object.keys(preMatch).length ? [{ $match: preMatch }] : []),
    {
      $group: {
        _id: '$studentId',
        studentName: { $first: '$studentName' },
        studentEmail: { $first: '$studentEmail' },
        studentPhone: { $first: '$studentPhone' },
        currency: { $first: { $ifNull: ['$currency', 'INR'] } },
        coursesCount: { $sum: 1 },
        totalBilled: { $sum: { $ifNull: ['$netFee', 0] } },
        totalDiscount: { $sum: { $ifNull: ['$discount', 0] } },
        totalPaid: { $sum: { $ifNull: ['$paidAmount', 0] } },
        totalPending: { $sum: { $ifNull: ['$pendingAmount', 0] } },
        deniedCount: { $sum: { $cond: [{ $eq: ['$feeAccessDenied', true] }, 1, 0] } },
        paidCoursesCount: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, 1, 0] } },
        earliestDeadline: { $min: { $ifNull: ['$feeDeadline', '$dueDate'] } },
        updatedAt: { $max: '$updatedAt' },
        courseSummaries: {
          $push: {
            ledgerId: { $toString: '$_id' },
            courseId: { $toString: '$courseId' },
            courseName: '$courseName',
            currency: { $ifNull: ['$currency', 'INR'] },
            netFee: { $ifNull: ['$netFee', 0] },
            paidAmount: { $ifNull: ['$paidAmount', 0] },
            pendingAmount: { $ifNull: ['$pendingAmount', 0] },
            status: '$status',
            feeAccessDenied: { $ifNull: ['$feeAccessDenied', false] },
          },
        },
      },
    },
    {
      $addFields: {
        overallStatus: {
          $cond: [
            { $lte: ['$totalPending', 0] },
            'paid',
            { $cond: [{ $gt: ['$totalPaid', 0] }, 'partial', 'pending'] },
          ],
        },
      },
    },
    ...(Object.keys(postMatch).length ? [{ $match: postMatch }] : []),
    { $sort: { totalPending: -1, updatedAt: -1, _id: -1 } },
    {
      $facet: {
        rows: [{ $skip: skip }, { $limit: safeLimit }],
        totalCount: [{ $count: 'count' }],
      },
    },
  ];

  const [facetResult, globalAggStats] = await Promise.all([
    ledgerCol.aggregate(summaryPipeline).toArray(),
    ledgerCol
      .aggregate([
        { $match: { removedFromCourse: { $ne: true } } },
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

  const facetDoc = facetResult[0] || {};
  const rows = Array.isArray(facetDoc.rows) ? facetDoc.rows : [];
  const total = facetDoc.totalCount?.[0]?.count || 0;
  const rawStats = globalAggStats[0] || {};

  const students = rows.map((row) => ({
    studentId: String(row._id),
    studentName: row.studentName || 'Student',
    studentEmail: row.studentEmail || '',
    studentPhone: row.studentPhone || '',
    currency: String(row.currency || 'INR').toUpperCase(),
    coursesCount: row.coursesCount || 0,
    paidCoursesCount: row.paidCoursesCount || 0,
    totalBilled: roundCurrency(row.totalBilled || 0),
    totalDiscount: roundCurrency(row.totalDiscount || 0),
    totalPaid: roundCurrency(row.totalPaid || 0),
    totalPending: roundCurrency(row.totalPending || 0),
    deniedCount: row.deniedCount || 0,
    earliestDeadline: row.earliestDeadline || null,
    overallStatus: row.overallStatus || computeFeeStatus(row.totalBilled || 0, row.totalPaid || 0, row.totalPending || 0),
    updatedAt: row.updatedAt || null,
    courseSummaries: Array.isArray(row.courseSummaries)
      ? row.courseSummaries.map((c) => ({
        ledgerId: String(c.ledgerId || ''),
        courseId: String(c.courseId || ''),
        courseName: c.courseName || 'Course',
        currency: String(c.currency || row.currency || 'INR').toUpperCase(),
        netFee: roundCurrency(c.netFee || 0),
        paidAmount: roundCurrency(c.paidAmount || 0),
        pendingAmount: roundCurrency(c.pendingAmount || 0),
        status: c.status || 'pending',
        feeAccessDenied: Boolean(c.feeAccessDenied),
      }))
      : [],
  }));

  return {
    students,
    stats: {
      totalStudents: total,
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
 * Record an atomic payment against a student's fee ledger.
 * Uses MongoDB transaction with atomic conditional pendingAmount guard + standalone fallback.
 */
const recordStudentPayment = async (ledgerId, { amount, method = 'cash', reference = '', note = '' } = {}, actor = null) => {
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
  const cleanNote = String(note || '').trim().slice(0, 300);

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
        $set: { updatedAt: now, lastPaymentAt: now },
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

    await ledgerCol.updateOne(
      finalizeFilter,
      {
        $set: {
          netFee,
          paidAmount: newPaidAmount,
          pendingAmount: newPendingAmount,
          status: nextStatus,
          updatedAt: now,
        },
      },
      sessionOpt
    );

    if (updated.studentId && ObjectId.isValid(updated.studentId)) {
      await studentsCol.updateOne(
        { _id: new ObjectId(updated.studentId) },
        { $inc: { Paid_Amount: paymentAmount }, $set: { updatedAt: now } },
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
      payment: paymentEntry,
      netFee,
      paidAmount: newPaidAmount,
      pendingAmount: newPendingAmount,
      status: nextStatus,
    };
  });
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
    feeAccessUpdatedAt: now,
    feeAccessUpdatedBy: actor?._id ? String(actor._id) : null,
    feeAccessUpdatedByEmail: String(actor?.email || actor?.Email || ''),
    updatedAt: now,
    ...(paymentEntry ? { lastPaymentAt: now } : {}),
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
  { method = 'full_settlement', reference = '', note = 'Marked paid in full' } = {},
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
  const cleanNote = String(note || 'Marked paid in full').trim().slice(0, 300);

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
  { method = 'full_settlement', reference = '', note = 'All course fees marked paid' } = {},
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
  const cleanNote = String(note || 'All course fees marked paid').trim().slice(0, 300);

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
      alreadyAllPaid: settledCount === 0,
      settledLedgers,
    };
  });
};

/**
 * Atomically update discount on a student's fee ledger and recompute netFee, pendingAmount, and status.
 */
const updateStudentDiscount = async (ledgerId, { discount, note = '' } = {}, actor = null) => {
  if (!ObjectId.isValid(ledgerId)) {
    throw new Error('Invalid student fee ledger identifier.');
  }

  const rawDiscount = Number(discount);
  const cleanDiscount = roundCurrency(rawDiscount);
  if (!Number.isFinite(rawDiscount) || cleanDiscount < 0) {
    throw new Error('Discount must be a non-negative finite number.');
  }

  const cleanNote = String(note || '').trim().slice(0, 300);
  const ledgerCol = db.get().collection(collection.STUDENT_FEES_COLLECTION);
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

    const updateRes = await ledgerCol.findOneAndUpdate(
      { _id: lId, courseFee: existing.courseFee, paidAmount: existing.paidAmount },
      {
        $set: {
          discount: cleanDiscount,
          netFee: newNetFee,
          pendingAmount: newPendingAmount,
          status: nextStatus,
          discountNote: cleanNote,
          discountUpdatedBy: actor?._id ? String(actor._id) : null,
          updatedAt: now,
        },
      },
      { returnDocument: 'after', ...sessionOpt }
    );

    const updated = unwrapFindOneAndUpdateDoc(updateRes);
    if (!updated) {
      throw new Error('Fee ledger was updated concurrently. Please refresh and try again.');
    }

    return {
      ledgerId: lId.toString(),
      studentName: updated.studentName || 'Student',
      studentEmail: updated.studentEmail || '',
      courseName: updated.courseName || 'Course',
      courseFee,
      previousDiscount: roundCurrency(existing.discount || 0),
      discount: cleanDiscount,
      netFee: newNetFee,
      paidAmount,
      pendingAmount: newPendingAmount,
      status: nextStatus,
    };
  });
};

/**
 * Deny or restore course access for a student based on pending fee ledger state.
 * Also syncs access metadata onto the student's embedded course enrollment record.
 */
const setCourseFeeAccess = async (ledgerId, { denied, reason = '' } = {}, actor = null) => {
  if (!ObjectId.isValid(ledgerId)) {
    throw new Error('Invalid student fee ledger identifier.');
  }

  const isDenied =
    denied === true ||
    denied === 'true' ||
    denied === 'deny' ||
    denied === 'denied' ||
    denied === 'denied_pending_fee';

  const cleanReason = String(reason || '').trim().slice(0, 500);
  if (isDenied && !cleanReason) {
    throw new Error('A reason is required when denying course access.');
  }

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
    feeAccessUpdatedAt: now,
    pendingAmount: roundCurrency(updated.pendingAmount || 0),
    status: updated.status || 'pending',
  };
};

/**
 * Determine whether a student is permitted to access course content under fee rules.
 */
const canAccessCourseByFee = async ({ studentId, courseId, enforcePendingBalance = false } = {}) => {
  if (!ObjectId.isValid(studentId) || !ObjectId.isValid(courseId)) {
    return { allowed: true, status: 'active', accessStatus: 'active' };
  }

  const database = db.get();
  const sId = new ObjectId(studentId);
  const cId = new ObjectId(courseId);
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const ledger = await ledgerCol.findOne(
    { studentId: sId, courseId: cId },
    { projection: { feeAccessDenied: 1, accessStatus: 1, feeAccessReason: 1, pendingAmount: 1, status: 1 } }
  );

  if (ledger) {
    const pendingAmount = roundCurrency(ledger.pendingAmount || 0);
    if (ledger.feeAccessDenied === true || ledger.accessStatus === 'denied_pending_fee') {
      return {
        allowed: false,
        reason: ledger.feeAccessReason || 'Course access denied due to pending fee payment.',
        pendingAmount,
        status: ledger.status || 'pending',
        accessStatus: 'denied_pending_fee',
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

  // Fallback check against embedded student enrollment record if no ledger exists yet
  const student = await database.collection(collection.STUDENTS_COLLECTION).findOne(
    { _id: sId, 'course.courseId': String(courseId) },
    { projection: { 'course.$': 1 } }
  );
  const enrollment = Array.isArray(student?.course) ? student.course[0] : null;
  if (enrollment && (enrollment.feeAccessDenied === true || enrollment.accessStatus === 'denied_pending_fee')) {
    return {
      allowed: false,
      reason: enrollment.feeAccessReason || 'Course access denied due to pending fee payment.',
      pendingAmount: 0,
      status: 'pending',
      accessStatus: 'denied_pending_fee',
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
  { feeDeadline = null, autoDenyOnDeadline = false } = {},
  actor = null
) => {
  if (!ObjectId.isValid(ledgerId)) {
    throw new Error('Invalid student fee ledger identifier.');
  }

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
    pendingAmount: roundCurrency(updated.pendingAmount || 0),
    status: updated.status || 'pending',
  };
};

/**
 * Bulk set or clear fee deadlines across unpaid ledgers for a given course.
 */
const setCourseFeeDeadlines = async (
  { courseId, feeDeadline = null, autoDenyOnDeadline = false } = {},
  actor = null
) => {
  if (!ObjectId.isValid(courseId)) {
    throw new Error('Invalid course identifier.');
  }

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

  await coursesCol.updateOne(
    { _id: cId },
    {
      $set: {
        feeDeadline: parsedDeadline,
        autoDenyOnDeadline: parsedAutoDeny,
        feeDeadlineUpdatedAt: now,
        feeDeadlineUpdatedBy: actorId,
        updatedAt: now,
      },
    }
  );

  const historyEntry = {
    feeDeadline: parsedDeadline,
    autoDenyOnDeadline: parsedAutoDeny,
    updatedBy: actorId,
    updatedByEmail: actorEmail,
    updatedAt: now,
  };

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
  };
};

/**
 * Send a payment reminder on a ledger during its active fee deadline period and record history.
 */
const sendFeeReminder = async (
  ledgerId,
  { channel = 'email', note = '' } = {},
  actor = null,
  { now = new Date(), allowPastDeadline = false } = {}
) => {
  if (!ObjectId.isValid(ledgerId)) {
    throw new Error('Invalid student fee ledger identifier.');
  }

  const cleanChannel = String(channel || 'email').trim().toLowerCase() === 'system' ? 'system' : 'email';
  const cleanNote = String(note || '').trim().slice(0, 300);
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

  return {
    checkedCount: expired.length,
    deniedCount,
    notifiedCount,
    deniedLedgerIds,
    processedAt: now,
  };
};

/**
 * Archive a student-course fee ledger as removed with a mandatory written reason (>= 10 chars)
 * and atomically unenroll the student from that course in STUDENTS_COLLECTION inside an optional transaction.
 * Never deletes financial ledger history.
 */
const removeStudentFromCourseByLedger = async (ledgerId, { reason = '' } = {}, actor = null) => {
  if (!ObjectId.isValid(ledgerId)) {
    throw new Error('Invalid student fee ledger identifier.');
  }

  const cleanReason = String(reason || '').trim().slice(0, 500);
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
  resolveCourseFee,
  computeFeeStatus,
  computeLedgerBalances,
  escapeCsvCell,
  getCoursesWithPricing,
  syncActiveCourseLedgersPricing,
  updateCoursePrice,
  syncStudentFeeLedgers,
  getStudentLedgers,
  getStudentsFeeSummary,
  recordStudentPayment,
  markLedgerPaidInFull,
  markStudentAllFeesPaid,
  updateStudentDiscount,
  setCourseFeeAccess,
  canAccessCourseByFee,
  removeStudentFromCourseByLedger,
  parseDeadlineInput,
  setFeeDeadline,
  setCourseFeeDeadlines,
  sendFeeReminder,
  processDueFeeReminders,
  runAutoDenyExpiredDeadlines,
  getFinanceReport,
  exportFinanceReportCsv,
};
