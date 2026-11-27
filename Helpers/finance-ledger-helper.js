'use strict';

const { ObjectId } = require('mongodb');
const db = require('../config/connection');
const collection = require('../config/collections');
const { escapeRegex } = require('./regex-helper');
const {
  normalizePagination,
  buildPaginationMeta,
} = require('./pagination-helper');
const logger = require('./logger');

const ALLOWED_PAYMENT_METHODS = new Set([
  'cash',
  'upi',
  'bank_transfer',
  'card',
  'cheque',
  'online',
  'other',
]);

const ALLOWED_FEE_STATUSES = new Set(['paid', 'partial', 'pending']);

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
              pendingTotal: { $sum: { $ifNull: ['$pendingAmount', 0] } },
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
    const currentFee = roundCurrency(course.price ?? course.Total_Fees ?? course.courseFee ?? 0);
    const enrolledCount = enrolledMap.get(idStr) || 0;
    const stats = ledgerMap.get(idStr) || {};
    const collectedFees = roundCurrency(stats.collectedTotal || 0);
    const pendingFees = roundCurrency(stats.pendingTotal || 0);
    const ledgerCount = stats.ledgerCount || 0;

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
      enrolledCount,
      ledgerCount,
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
 * Update course fee/pricing and append price history entry.
 * Existing student fee ledgers preserve their snapshotted contract fee.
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

  const previousPrice = roundCurrency(existing.price ?? existing.Total_Fees ?? existing.courseFee ?? 0);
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

  return {
    courseId: cId.toString(),
    courseName: existing.name || 'Course',
    previousPrice,
    newPrice,
    currency: rawCurrency,
    feeNotes,
  };
};

/**
 * Idempotently ensure per-student per-course fee ledger records exist for enrolled students.
 * Uses $setOnInsert so existing ledgers, payments, and discounts are never overwritten.
 */
const syncStudentFeeLedgers = async ({ courseId = null } = {}) => {
  const database = db.get();
  const studentsCol = database.collection(collection.STUDENTS_COLLECTION);
  const coursesCol = database.collection(collection.COURSE_COLLECTION);
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);

  if (typeof ledgerCol.bulkWrite !== 'function') {
    return { synced: 0 };
  }

  const studentMatch = courseId && ObjectId.isValid(courseId)
    ? { 'course.courseId': String(courseId) }
    : { course: { $exists: true, $not: { $size: 0 } } };

  const [students, courses] = await Promise.all([
    studentsCol
      .find(studentMatch, {
        projection: {
          Name: 1,
          name: 1,
          email: 1,
          Email: 1,
          Phone_Number: 1,
          Paid_Amount: 1,
          course: 1,
        },
      })
      .limit(1000)
      .toArray(),
    coursesCol
      .find({}, { projection: { name: 1, Total_Fees: 1, price: 1, courseFee: 1, currency: 1 } })
      .toArray(),
  ]);

  const courseMap = new Map(courses.map((c) => [c._id.toString(), c]));
  const bulkOps = [];
  const now = new Date();

  for (const student of students) {
    const enrollments = Array.isArray(student.course) ? student.course : [];
    const singleEnrollment = enrollments.length === 1;
    const legacyPaid = singleEnrollment ? Math.max(0, roundCurrency(student.Paid_Amount || 0)) : 0;

    for (const enrollment of enrollments) {
      const cIdStr = String(enrollment.courseId || '');
      if (!ObjectId.isValid(cIdStr)) continue;
      if (courseId && String(courseId) !== cIdStr) continue;

      const courseDoc = courseMap.get(cIdStr);
      const rawFee = enrollment.courseFee ?? courseDoc?.price ?? courseDoc?.Total_Fees ?? 0;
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

      const sName = String(student.Name || student.name || 'Student').trim();
      const sEmail = String(student.email || student.Email || '').trim().toLowerCase();
      const cName = String(enrollment.courseName || courseDoc?.name || 'Course').trim();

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
              currency: String(courseDoc?.currency || 'INR').toUpperCase(),
              courseFee: balances.courseFee,
              discount: balances.discount,
              netFee: balances.netFee,
              paidAmount: balances.paidAmount,
              pendingAmount: balances.pendingAmount,
              status: balances.status,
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

  if (!bulkOps.length) return { synced: 0 };

  const res = await ledgerCol.bulkWrite(bulkOps, { ordered: false });
  return { synced: res.upsertedCount || 0 };
};

/**
 * List student course fee ledgers with filters, status summary, and pagination.
 */
const getStudentLedgers = async ({
  search = '',
  courseId = 'all',
  status = 'all',
  access = 'all',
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
    if (normalizedStatus === 'pending_fee') {
      query.pendingAmount = { $gt: 0 };
    } else if (normalizedStatus === 'denied') {
      query.feeAccessDenied = true;
    } else if (normalizedStatus !== 'all' && ALLOWED_FEE_STATUSES.has(normalizedStatus)) {
      query.status = normalizedStatus;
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

const buildLedgerReportFilter = ({
  fromDate = '',
  toDate = '',
  courseId = 'all',
  status = 'all',
  access = 'all',
} = {}) => {
  const query = {};
  const paymentDateMatch = {};

  if (courseId && courseId !== 'all' && ObjectId.isValid(courseId)) {
    query.courseId = new ObjectId(courseId);
  }

  const normalizedStatus = String(status || 'all').trim().toLowerCase();
  if (normalizedStatus === 'pending_fee') {
    query.pendingAmount = { $gt: 0 };
  } else if (normalizedStatus === 'denied') {
    query.feeAccessDenied = true;
  } else if (normalizedStatus !== 'all' && ALLOWED_FEE_STATUSES.has(normalizedStatus)) {
    query.status = normalizedStatus;
  }

  const normalizedAccess = String(access || 'all').trim().toLowerCase();
  if (normalizedAccess === 'denied') {
    query.feeAccessDenied = true;
  } else if (normalizedAccess === 'active') {
    query.feeAccessDenied = { $ne: true };
  }

  const cleanFrom = String(fromDate || '').trim();
  const cleanTo = String(toDate || '').trim();
  if (cleanFrom) {
    const start = new Date(`${cleanFrom}T00:00:00.000Z`);
    if (!Number.isNaN(start.getTime())) {
      query.updatedAt = query.updatedAt || {};
      query.updatedAt.$gte = start;
      paymentDateMatch.$gte = start;
    }
  }
  if (cleanTo) {
    const end = new Date(`${cleanTo}T23:59:59.999Z`);
    if (!Number.isNaN(end.getTime())) {
      query.updatedAt = query.updatedAt || {};
      query.updatedAt.$lte = end;
      paymentDateMatch.$lte = end;
    }
  }

  return {
    query,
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
 * Aggregate finance summary metrics, per-course breakdown, daily collections, and recent payments.
 */
const getFinanceReport = async (filters = {}) => {
  const { query, paymentDateMatch, normalizedFilters } = buildLedgerReportFilter(filters);
  await syncStudentFeeLedgers({
    courseId: normalizedFilters.courseId !== 'all' ? normalizedFilters.courseId : null,
  });

  const database = db.get();
  const ledgerCol = database.collection(collection.STUDENT_FEES_COLLECTION);
  const coursesCol = database.collection(collection.COURSE_COLLECTION);

  const paymentPipeline = [{ $match: query }, { $unwind: '$payments' }];
  if (paymentDateMatch) {
    paymentPipeline.push({ $match: { 'payments.paidAt': paymentDateMatch } });
  }

  const [summaryAgg, courseBreakdownAgg, trendAgg, recentPaymentsAgg, allCourses] = await Promise.all([
    ledgerCol
      .aggregate([
        { $match: query },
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
          },
        },
      ])
      .toArray(),
    ledgerCol
      .aggregate([
        { $match: query },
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
          },
        },
        { $sort: { pendingAmount: -1, collectedAmount: -1 } },
      ])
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
  const courseBreakdown = courseBreakdownAgg.map((row) => {
    const courseIdStr = String(row._id);
    const meta = courseNameMap.get(courseIdStr);
    const billed = roundCurrency(row.billedFees || 0);
    const collected = roundCurrency(row.collectedAmount || 0);
    const pending = roundCurrency(row.pendingAmount || 0);
    return {
      courseId: courseIdStr,
      courseName: meta?.name || row.courseName || 'Course',
      currency: String(meta?.currency || row.currency || 'INR').toUpperCase(),
      studentCount: row.studentCount || 0,
      billedFees: billed,
      collectedAmount: collected,
      pendingAmount: pending,
      deniedCount: row.deniedCount || 0,
      collectionRate: billed > 0 ? Math.round((collected / billed) * 1000) / 10 : 0,
    };
  });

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
    },
    courseBreakdown,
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
  const { query, normalizedFilters } = buildLedgerReportFilter(filters);
  await syncStudentFeeLedgers({
    courseId: normalizedFilters.courseId !== 'all' ? normalizedFilters.courseId : null,
  });

  const docs = await db.get()
    .collection(collection.STUDENT_FEES_COLLECTION)
    .find(query)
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
    'Course Access',
    'Access Reason',
    'Last Payment Date',
    'Updated At',
  ];

  const rows = docs.map((d) => {
    const feeAccessDenied = Boolean(d.feeAccessDenied);
    const accessStatus = d.accessStatus || (feeAccessDenied ? 'denied_pending_fee' : 'active');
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
      accessStatus,
      d.feeAccessReason || '',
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
    computeFeeStatus,
    computeLedgerBalances,
    escapeCsvCell,
    getCoursesWithPricing,
    updateCoursePrice,
    syncStudentFeeLedgers,
    getStudentLedgers,
    recordStudentPayment,
    updateStudentDiscount,
    setCourseFeeAccess,
    canAccessCourseByFee,
    getFinanceReport,
    exportFinanceReportCsv,
  };
