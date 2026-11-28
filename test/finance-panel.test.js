'use strict';

/**
 * Automated Test Suite: Finance Panel Core Workflows, Cross-Panel Sync & Governance Routes
 *
 * Uses isolated in-memory MongoDB collections + ephemeral Express HTTP requests
 * (zero live DB or external network dependencies).
 */

const assert = require('assert');
const { test, describe, before, after, beforeEach } = require('node:test');
const http = require('http');
const express = require('express');
const { ObjectId } = require('mongodb');

const dbConfig = require('../config/connection');
const collection = require('../config/collections');
const financeHelper = require('../Helpers/finance-helper');
const financeLedgerHelper = require('../Helpers/finance-ledger-helper');
const emailService = require('../Helpers/email-service');
const financeRouter = require('../routes/finance');
const adminFinanceTeamRouter = require('../routes/admin-finance-team');

function getDeepValue(obj, path) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, path)) return obj[path];
  const parts = path.split('.');
  let curr = obj;
  for (const part of parts) {
    if (curr === null || curr === undefined || typeof curr !== 'object') return undefined;
    curr = curr[part];
  }
  return curr;
}

function setDeepValue(obj, path, value) {
  const parts = path.split('.');
  let curr = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!curr[p] || typeof curr[p] !== 'object') curr[p] = {};
    curr = curr[p];
  }
  curr[parts[parts.length - 1]] = value;
}

function matchesCondition(actual, cond) {
  if (cond instanceof RegExp) {
    return cond.test(String(actual ?? ''));
  }
  if (cond instanceof ObjectId) {
    return String(actual) === String(cond);
  }
  if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
    if ('$ne' in cond) {
      return String(actual ?? '') !== String(cond.$ne ?? '') && actual !== cond.$ne;
    }
    if ('$gt' in cond) return Number(actual) > Number(cond.$gt);
    if ('$gte' in cond) return actual instanceof Date ? actual.getTime() >= cond.$gte.getTime() : actual >= cond.$gte;
    if ('$lte' in cond) return actual instanceof Date ? actual.getTime() <= cond.$lte.getTime() : actual <= cond.$lte;
    if ('$lt' in cond) return actual instanceof Date ? actual.getTime() < cond.$lt.getTime() : actual < cond.$lt;
    if ('$in' in cond) {
      return cond.$in.some((item) => {
        if (item instanceof RegExp) return item.test(String(actual ?? ''));
        return item instanceof ObjectId ? String(actual) === String(item) : actual === item;
      });
    }
    if ('$exists' in cond) {
      return cond.$exists ? actual !== undefined : actual === undefined;
    }
    if ('$not' in cond && cond.$not && '$size' in cond.$not) {
      return Array.isArray(actual) && actual.length !== cond.$not.$size;
    }
  }
  return actual instanceof ObjectId || cond instanceof ObjectId
    ? String(actual) === String(cond)
    : actual === cond;
}

function matchesFilter(doc, query = {}) {
  if (!query || Object.keys(query).length === 0) return true;
  for (const [key, val] of Object.entries(query)) {
    if (key === '$and') {
      if (!val.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (key === '$or') {
      if (!val.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const parts = key.split('.');
    if (parts.length > 1 && Array.isArray(doc[parts[0]])) {
      const arr = doc[parts[0]];
      const subPath = parts.slice(1).join('.');
      if (!arr.some((item) => matchesCondition(getDeepValue(item, subPath), val))) return false;
      continue;
    }
    const actual = getDeepValue(doc, key);
    if (Array.isArray(actual) && !(val && typeof val === 'object' && ('$exists' in val || '$not' in val))) {
      if (!actual.some((item) => matchesCondition(item, val))) return false;
      continue;
    }
    if (!matchesCondition(actual, val)) return false;
  }
  return true;
}

function applyUpdate(doc, update, arrayFilters = []) {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      if (k.includes('.$[')) {
        const match = k.match(/^([^.]+)\.\$\[([^\]]+)\]\.(.+)$/);
        if (match && Array.isArray(doc[match[1]])) {
          const [, arrKey, filterName, prop] = match;
          const af = arrayFilters.find((f) => Object.keys(f).some((fk) => fk.startsWith(`${filterName}.`))) || {};
          doc[arrKey].forEach((elem) => {
            const matchesElem = Object.entries(af).every(([fk, fv]) => {
              const ep = fk.slice(filterName.length + 1);
              return matchesCondition(getDeepValue(elem, ep), fv);
            });
            if (matchesElem) setDeepValue(elem, prop, v);
          });
        }
      } else {
        setDeepValue(doc, k, v);
      }
    }
  }
  if (update.$unset) {
    for (const k of Object.keys(update.$unset)) {
      delete doc[k];
    }
  }
  if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) {
      doc[k] = (Number(doc[k]) || 0) + Number(v);
    }
  }
  if (update.$push) {
    for (const [k, v] of Object.entries(update.$push)) {
      if (!Array.isArray(doc[k])) doc[k] = [];
      if (v && typeof v === 'object' && '$each' in v) {
        doc[k].push(...v.$each);
        if (typeof v.$slice === 'number' && v.$slice < 0) {
          doc[k] = doc[k].slice(v.$slice);
        }
      } else {
        doc[k].push(v);
      }
    }
  }
  if (update.$pull) {
    for (const [k, cond] of Object.entries(update.$pull)) {
      if (!Array.isArray(doc[k])) continue;
      doc[k] = doc[k].filter((item) => {
        if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
          return !matchesFilter(item, cond);
        }
        return item !== cond;
      });
    }
  }
}

function createMockDb() {
  const stores = new Map();
  const ensureStore = (name) => {
    if (!stores.has(name)) stores.set(name, []);
    return stores.get(name);
  };

  return {
    stores,
    collection(name) {
      const list = ensureStore(name);
      return {
        find(query = {}, options = {}) {
          let rows = list.filter((d) => matchesFilter(d, query));
          const cursor = {
            sort(spec = {}) {
              const entries = Object.entries(spec);
              rows = [...rows].sort((a, b) => {
                for (const [k, dir] of entries) {
                  const av = getDeepValue(a, k);
                  const bv = getDeepValue(b, k);
                  if (av == null && bv == null) continue;
                  if (av == null) return 1;
                  if (bv == null) return -1;
                  if (av < bv) return dir < 0 ? 1 : -1;
                  if (av > bv) return dir < 0 ? -1 : 1;
                }
                return 0;
              });
              return cursor;
            },
            skip(n) { rows = rows.slice(n); return cursor; },
            limit(n) { rows = rows.slice(0, n); return cursor; },
            batchSize() { return cursor; },
            async toArray() { return rows.map((d) => ({ ...d })); },
          };
          return cursor;
        },
        async findOne(query = {}) {
          const found = list.find((d) => matchesFilter(d, query));
          return found ? { ...found } : null;
        },
        async countDocuments(query = {}) {
          return list.filter((d) => matchesFilter(d, query)).length;
        },
        async distinct(field, query = {}) {
          const vals = [];
          const seen = new Set();
          for (const d of list) {
            if (!matchesFilter(d, query)) continue;
            const v = getDeepValue(d, field);
            if (!seen.has(String(v))) {
              seen.add(String(v));
              vals.push(v);
            }
          }
          return vals;
        },
        async insertOne(doc) {
          const cloned = { _id: doc._id || new ObjectId(), ...doc };
          list.push(cloned);
          return { insertedId: cloned._id };
        },
        async updateOne(query, update, options = {}) {
          let target = list.find((d) => matchesFilter(d, query));
          if (!target && options.upsert) {
            target = { _id: new ObjectId(), ...query, ...(update.$setOnInsert || {}) };
            list.push(target);
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
          }
          if (!target) return { matchedCount: 0, modifiedCount: 0 };
          applyUpdate(target, update, options.arrayFilters || []);
          return { matchedCount: 1, modifiedCount: 1 };
        },
        async updateMany(query, update, options = {}) {
          const matched = list.filter((d) => matchesFilter(d, query));
          matched.forEach((d) => applyUpdate(d, update, options.arrayFilters || []));
          return { matchedCount: matched.length, modifiedCount: matched.length };
        },
        async findOneAndUpdate(query, update, options = {}) {
          const target = list.find((d) => matchesFilter(d, query));
          if (!target) return null;
          applyUpdate(target, update, options.arrayFilters || []);
          return { ...target };
        },
        async deleteOne(query) {
          const idx = list.findIndex((d) => matchesFilter(d, query));
          if (idx === -1) return { deletedCount: 0 };
          list.splice(idx, 1);
          return { deletedCount: 1 };
        },
        async bulkWrite(ops = []) {
          let upsertedCount = 0;
          let modifiedCount = 0;
          for (const op of ops) {
            const u = op.updateOne;
            if (!u) continue;
            if (u.upsert) {
              const existing = list.find((d) => matchesFilter(d, u.filter));
              if (!existing) {
                list.push({ _id: new ObjectId(), ...(u.update.$setOnInsert || {}) });
                upsertedCount += 1;
              }
            } else {
              const target = list.find((d) => matchesFilter(d, u.filter));
              if (target) {
                applyUpdate(target, u.update);
                modifiedCount += 1;
              }
            }
          }
          return { upsertedCount, modifiedCount };
        },
        aggregate(pipeline = []) {
          return {
            async toArray() {
              let data = list.map((d) => ({ ...d }));
              for (const stage of pipeline) {
                if (stage.$match) {
                  data = data.filter((d) => matchesFilter(d, stage.$match));
                } else if (stage.$sort) {
                  const [[k, dir]] = Object.entries(stage.$sort);
                  data.sort((a, b) => (getDeepValue(a, k) < getDeepValue(b, k) ? -1 * dir : 1 * dir));
                } else if (stage.$group) {
                  const groups = new Map();
                  for (const row of data) {
                    const keyVal = stage.$group._id === '$studentId'
                      ? String(row.studentId)
                      : stage.$group._id === null
                        ? '__all__'
                        : JSON.stringify(row._id || '');
                    if (!groups.has(keyVal)) {
                      groups.set(keyVal, { _id: stage.$group._id === '$studentId' ? row.studentId : null, rows: [] });
                    }
                    groups.get(keyVal).rows.push(row);
                  }
                  const aggregated = [];
                  for (const g of groups.values()) {
                    const first = g.rows[0] || {};
                    if (stage.$group._id === '$studentId') {
                      const totalBilled = g.rows.reduce((s, r) => s + Number(r.netFee || 0), 0);
                      const totalDiscount = g.rows.reduce((s, r) => s + Number(r.discount || 0), 0);
                      const totalPaid = g.rows.reduce((s, r) => s + Number(r.paidAmount || 0), 0);
                      const totalPending = g.rows.reduce((s, r) => s + Number(r.pendingAmount || 0), 0);
                      const deniedCount = g.rows.filter((r) => r.feeAccessDenied === true).length;
                      aggregated.push({
                        _id: g._id,
                        studentName: first.studentName,
                        studentEmail: first.studentEmail,
                        studentPhone: first.studentPhone,
                        currency: first.currency,
                        coursesCount: g.rows.length,
                        totalBilled,
                        totalDiscount,
                        totalPaid,
                        totalPending,
                        deniedCount,
                        earliestDeadline: g.rows.map((r) => r.feeDeadline).filter(Boolean)[0] || null,
                        updatedAt: first.updatedAt,
                        courseSummaries: g.rows.map((r) => ({
                          ledgerId: r._id,
                          courseId: r.courseId,
                          courseName: r.courseName,
                          currency: r.currency,
                          netFee: r.netFee,
                          paidAmount: r.paidAmount,
                          pendingAmount: r.pendingAmount,
                          status: r.status,
                          feeAccessDenied: r.feeAccessDenied,
                        })),
                      });
                    } else if (stage.$group.totalCollected) {
                      aggregated.push({
                        _id: null,
                        totalCollected: g.rows.reduce((s, r) => s + Number(r.totalPaid || 0), 0),
                        totalPending: g.rows.reduce((s, r) => s + Number(r.totalPending || 0), 0),
                        paidCount: g.rows.filter((r) => r.overallStatus === 'paid').length,
                        partialCount: g.rows.filter((r) => r.overallStatus === 'partial').length,
                        pendingCount: g.rows.filter((r) => r.overallStatus === 'pending').length,
                        deniedCount: g.rows.filter((r) => Number(r.deniedCount || 0) > 0).length,
                      });
                    }
                  }
                  data = aggregated;
                } else if (stage.$facet) {
                  const resObj = {};
                  for (const [fk, subPipe] of Object.entries(stage.$facet)) {
                    let sub = [...data];
                    for (const sp of subPipe) {
                      if (sp.$sort) {
                        const [[k, dir]] = Object.entries(sp.$sort);
                        sub.sort((a, b) => (getDeepValue(a, k) < getDeepValue(b, k) ? -1 * dir : 1 * dir));
                      } else if (sp.$skip) {
                        sub = sub.slice(sp.$skip);
                      } else if (sp.$limit) {
                        sub = sub.slice(0, sp.$limit);
                      } else if (sp.$count) {
                        sub = sub.length ? [{ total: sub.length }] : [];
                      }
                    }
                    resObj[fk] = sub;
                  }
                  data = [resObj];
                } else if (stage.$addFields && stage.$addFields.overallStatus) {
                  data = data.map((r) => ({
                    ...r,
                    overallStatus: r.totalBilled <= 0 || r.totalPending <= 0 ? 'paid' : (r.totalPaid > 0 ? 'partial' : 'pending'),
                  }));
                }
              }
              return data;
            },
          };
        },
      };
    },
  };
}

function requestJson(server, method, path, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path,
        method,
        headers: {
          Accept: 'application/json',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch { parsed = raw; }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Finance Panel Workflows, Cross-Panel Sync & Admin Routes', () => {
  let mockDb;
  let origGet;
  let origGetClient;
  let origSendMail;

  before(() => {
    origGet = dbConfig.get;
    origGetClient = dbConfig.getClient;
    origSendMail = emailService.sendFinanceNotificationEmail;
    emailService.sendFinanceNotificationEmail = async () => ({ dispatched: true });
  });

  after(() => {
    dbConfig.get = origGet;
    dbConfig.getClient = origGetClient;
    emailService.sendFinanceNotificationEmail = origSendMail;
  });

  beforeEach(() => {
    mockDb = createMockDb();
    dbConfig.get = () => mockDb;
    dbConfig.getClient = () => null;
  });

  test('syncStudentFeeLedgers batches >1,000 students and restores re-enrolled removed ledgers only', async () => {
    const courseId = new ObjectId();
    const reenrolledId = new ObjectId();
    const removedOnlyId = new ObjectId();

    const coursesCol = mockDb.collection(collection.COURSE_COLLECTION);
    const studentsCol = mockDb.collection(collection.STUDENTS_COLLECTION);
    const ledgerCol = mockDb.collection(collection.STUDENT_FEES_COLLECTION);

    await coursesCol.insertOne({
      _id: courseId,
      name: 'Node Engineering',
      Total_Fees: 3000,
      price: 3000,
      courseFee: 3000,
      currency: 'INR',
    });

    for (let i = 0; i < 1055; i++) {
      await studentsCol.insertOne({
        _id: i === 1054 ? reenrolledId : new ObjectId(),
        Name: `Learner ${i}`,
        email: `learner${i}@zeitnah.test`,
        Paid_Amount: 0,
        course: [{ courseId: courseId.toString(), courseName: 'Node Engineering', courseFee: 3000 }],
      });
    }

    await ledgerCol.insertOne({
      studentId: reenrolledId,
      courseId,
      courseFee: 2000,
      discount: 200,
      netFee: 1800,
      paidAmount: 500,
      pendingAmount: 1300,
      status: 'removed',
      removedFromCourse: true,
      removalReason: 'Paused earlier',
      feeAccessDenied: true,
      accessStatus: 'removed_from_course',
      accessHistory: [],
    });

    await ledgerCol.insertOne({
      studentId: removedOnlyId,
      courseId,
      courseFee: 2000,
      discount: 0,
      netFee: 2000,
      paidAmount: 0,
      pendingAmount: 2000,
      status: 'removed',
      removedFromCourse: true,
      removalReason: 'Permanent drop',
    });

    const syncRes = await financeLedgerHelper.syncStudentFeeLedgers();
    assert.strictEqual(syncRes.synced, 1054);
    assert.strictEqual(syncRes.restored, 1);

    const restored = await ledgerCol.findOne({ studentId: reenrolledId, courseId });
    assert.strictEqual(restored.removedFromCourse, false);
    assert.strictEqual(restored.courseFee, 3000);
    assert.strictEqual(restored.netFee, 2800);
    assert.strictEqual(restored.paidAmount, 500);
    assert.strictEqual(restored.pendingAmount, 2300);
    assert.strictEqual(restored.status, 'partial');
    assert.strictEqual(restored.removalReason, '');

    const archived = await ledgerCol.findOne({ studentId: removedOnlyId, courseId });
    assert.strictEqual(archived.removedFromCourse, true);
    assert.strictEqual(archived.status, 'removed');
  });

  test('getStudentsFeeSummary aggregates student balances and markStudentAllFeesPaid settles all ledgers', async () => {
    const studentId = new ObjectId();
    const c1 = new ObjectId();
    const c2 = new ObjectId();

    const ledgerCol = mockDb.collection(collection.STUDENT_FEES_COLLECTION);
    const studentsCol = mockDb.collection(collection.STUDENTS_COLLECTION);

    await studentsCol.insertOne({
      _id: studentId,
      Name: 'Ananya Rao',
      email: 'ananya@zeitnah.test',
      course: [
        { courseId: c1.toString(), courseName: 'Course A', feeAccessDenied: true, accessStatus: 'denied_pending_fee' },
        { courseId: c2.toString(), courseName: 'Course B', feeAccessDenied: false, accessStatus: 'active' },
      ],
    });

    await ledgerCol.insertOne({
      studentId,
      courseId: c1,
      studentName: 'Ananya Rao',
      studentEmail: 'ananya@zeitnah.test',
      courseName: 'Course A',
      currency: 'INR',
      courseFee: 1000,
      discount: 0,
      netFee: 1000,
      paidAmount: 200,
      pendingAmount: 800,
      status: 'partial',
      feeAccessDenied: true,
      accessStatus: 'denied_pending_fee',
      removedFromCourse: false,
      payments: [],
    });

    await ledgerCol.insertOne({
      studentId,
      courseId: c2,
      studentName: 'Ananya Rao',
      studentEmail: 'ananya@zeitnah.test',
      courseName: 'Course B',
      currency: 'INR',
      courseFee: 500,
      discount: 0,
      netFee: 500,
      paidAmount: 0,
      pendingAmount: 500,
      status: 'pending',
      feeAccessDenied: false,
      accessStatus: 'active',
      removedFromCourse: false,
      payments: [],
    });

    const summaryBefore = await financeLedgerHelper.getStudentsFeeSummary();
    assert.strictEqual(summaryBefore.students.length, 1);
    assert.strictEqual(summaryBefore.students[0].totalPending, 1300);
    assert.strictEqual(summaryBefore.students[0].coursesCount, 2);

    const settleRes = await financeLedgerHelper.markStudentAllFeesPaid(
      studentId.toString(),
      { method: 'upi', reference: 'UTR-100', note: 'Full settlement' },
      { _id: new ObjectId(), Name: 'Finance Officer', Email: 'fin@zeitnah.test' }
    );
    assert.strictEqual(settleRes.settledCount, 2);
    assert.strictEqual(settleRes.totalSettledAmount, 1300);

    const l1 = await ledgerCol.findOne({ studentId, courseId: c1 });
    assert.strictEqual(l1.status, 'paid');
    assert.strictEqual(l1.pendingAmount, 0);
    assert.strictEqual(l1.feeAccessDenied, false);
  });

  test('setCourseFeeDeadlines, setFeeDeadline & runAutoDenyExpiredDeadlines enforce overdue deadlines cleanly', async () => {
    const courseId = new ObjectId();
    const s1 = new ObjectId();
    const futureDate = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);

    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'Cloud Architecture',
      Total_Fees: 4000,
      price: 4000,
    });
    await mockDb.collection(collection.STUDENTS_COLLECTION).insertOne({
      _id: s1,
      Name: 'Kiran Dev',
      email: 'kiran@zeitnah.test',
      course: [{ courseId: courseId.toString(), courseName: 'Cloud Architecture', courseFee: 4000 }],
    });

    const bulkRes = await financeLedgerHelper.setCourseFeeDeadlines(
      { courseId: courseId.toString(), feeDeadline: futureDate, autoDenyOnDeadline: true },
      { _id: new ObjectId(), Email: 'fin@zeitnah.test' }
    );
    assert.strictEqual(bulkRes.modifiedCount, 1);

    const ledgerCol = mockDb.collection(collection.STUDENT_FEES_COLLECTION);
    const createdLedger = await ledgerCol.findOne({ studentId: s1, courseId });
    assert(createdLedger.feeDeadline instanceof Date);
    assert.strictEqual(createdLedger.autoDenyOnDeadline, true);

    // Simulate deadline expiration and run auto-deny
    await ledgerCol.updateOne(
      { _id: createdLedger._id },
      { $set: { feeDeadline: new Date(Date.now() - 86400000) } }
    );

    const autoDenyRes = await financeLedgerHelper.runAutoDenyExpiredDeadlines();
    assert.strictEqual(autoDenyRes.deniedCount, 1);

    const afterDeny = await ledgerCol.findOne({ _id: createdLedger._id });
    assert.strictEqual(afterDeny.feeAccessDenied, true);
    assert.strictEqual(afterDeny.accessStatus, 'denied_pending_fee');
  });

  test('removeStudentFromCourseByLedger requires >=10 char reason, archives ledger, and exports sanitized CSV', async () => {
    const courseId = new ObjectId();
    const studentId = new ObjectId();
    const ledgerId = new ObjectId();

    await mockDb.collection(collection.STUDENTS_COLLECTION).insertOne({
      _id: studentId,
      Name: '=EVIL()',
      email: 'evil@zeitnah.test',
      package: [courseId.toString()],
      course: [{ courseId: courseId.toString(), courseName: 'DevOps' }],
    });

    await mockDb.collection(collection.STUDENT_FEES_COLLECTION).insertOne({
      _id: ledgerId,
      studentId,
      courseId,
      studentName: '=EVIL()',
      studentEmail: 'evil@zeitnah.test',
      courseName: 'DevOps',
      currency: 'INR',
      courseFee: 2000,
      discount: 0,
      netFee: 2000,
      paidAmount: 500,
      pendingAmount: 1500,
      status: 'partial',
      removedFromCourse: false,
      payments: [{ amount: 500 }],
    });

    await assert.rejects(
      () => financeLedgerHelper.removeStudentFromCourseByLedger(ledgerId.toString(), { reason: 'short' }),
      /at least 10 characters/
    );

    const removed = await financeLedgerHelper.removeStudentFromCourseByLedger(
      ledgerId.toString(),
      { reason: 'Student withdrew due to schedule conflict.' },
      { _id: new ObjectId(), Name: 'Finance Lead', Email: 'lead@zeitnah.test' }
    );
    assert.strictEqual(removed.paymentCount, 1);

    const studentDoc = await mockDb.collection(collection.STUDENTS_COLLECTION).findOne({ _id: studentId });
    assert.strictEqual(studentDoc.course.length, 0);
    assert.strictEqual(studentDoc.package.length, 0);

    const report = await financeLedgerHelper.getFinanceReport({ status: 'all' });
    assert.strictEqual(report.summary.removedCount, 1);
    assert.strictEqual(report.summary.totalPending, 0);

    const csvRes = await financeLedgerHelper.exportFinanceReportCsv({ status: 'removed' });
    assert(csvRes.csv.includes("'=EVIL()"), 'Formula prefix neutralization expected in CSV export');
  });

  test('getFinanceAuditLogs excludes admin system secrets and supports finance team & route CSRF checks', async () => {
    const auditCol = mockDb.collection(collection.AUDIT_LOG_COLLECTION);
    await auditCol.insertOne({
      action: 'admin.otp.sent',
      entityType: 'admin_auth',
      entityName: 'superadmin@zeitnah.test',
      status: 'success',
      message: 'Secret OTP event should stay hidden',
      details: { otp: '123456' },
      createdAt: new Date(),
    });
    await auditCol.insertOne({
      action: 'finance.course.deadline.update',
      entityType: 'course_pricing',
      entityName: 'Node Engineering',
      status: 'success',
      message: 'Updated course fee deadline',
      ipAddress: '127.0.0.1',
      admin: { name: 'Priya', email: 'priya@zeitnah.test', role: 'finance_admin' },
      createdAt: new Date(),
    });

    const auditData = await financeHelper.getFinanceAuditLogs({});
    assert.strictEqual(auditData.logs.length, 1);
    assert.strictEqual(auditData.logs[0].action, 'finance.course.deadline.update');
    assert.strictEqual(auditData.logs[0].ipAddress, undefined);
    assert.strictEqual(auditData.logs[0].details, undefined);

    // Build Express app with stubbed authenticated sessions + CSRF protection
    const adminId = new ObjectId();
    await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
      _id: adminId,
      Name: 'Super Admin',
      Email: 'admin@zeitnah.test',
      role: 'superuser',
      capabilities: ['manage_all'],
      status: 'active',
    });

    const financeMemberId = new ObjectId();
    await mockDb.collection(collection.FINANCE_TEAM_COLLECTION).insertOne({
      _id: financeMemberId,
      name: 'Priya Finance',
      Name: 'Priya Finance',
      email: 'priya@zeitnah.test',
      Email: 'priya@zeitnah.test',
      role: 'finance_admin',
      status: 'active',
      capabilities: ['view_audit_logs', 'enforce_fee_access'],
    });

    const courseId = new ObjectId();
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'API Security',
      Total_Fees: 1200,
      price: 1200,
    });

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.session = {
        csrfToken: 'valid-csrf-token',
        adminloggedIn: true,
        admin: {
          _id: adminId,
          Name: 'Super Admin',
          Email: 'admin@zeitnah.test',
          role: 'superuser',
          capabilities: ['manage_all'],
          status: 'active',
        },
        financeloggedIn: true,
        finance: {
          _id: financeMemberId,
          Name: 'Priya Finance',
          Email: 'priya@zeitnah.test',
          role: 'finance_admin',
          capabilities: ['view_audit_logs', 'enforce_fee_access'],
          status: 'active',
        },
      };
      next();
    });
    // Minimal HTML render spy for GET /finance/audit
    app.use((req, res, next) => {
      const origRender = res.render.bind(res);
      res.render = (view, locals) => {
        if (req.headers.accept === 'application/json') {
          return res.json({ view, locals });
        }
        return origRender(view, locals);
      };
      next();
    });
    app.use('/', adminFinanceTeamRouter);
    app.use('/finance', financeRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      // Missing CSRF rejected with 403
      const noCsrf = await requestJson(server, 'POST', `/finance/courses/${courseId}/deadline`, {
        body: { feeDeadline: new Date(Date.now() + 86400000).toISOString().slice(0, 10) },
      });
      assert.strictEqual(noCsrf.status, 403);

      // Valid CSRF bulk deadline succeeds
      const withCsrf = await requestJson(server, 'POST', `/finance/courses/${courseId}/deadline`, {
        headers: { 'X-CSRF-Token': 'valid-csrf-token' },
        body: { feeDeadline: new Date(Date.now() + 86400000).toISOString().slice(0, 10), autoDenyOnDeadline: true },
      });
      assert.strictEqual(withCsrf.status, 200);
      assert.strictEqual(withCsrf.body.success, true);

      // Edit, reset password & delete finance team member with CSRF
      const editRes = await requestJson(server, 'POST', `/finance-team/${financeMemberId}/edit`, {
        headers: { 'X-CSRF-Token': 'valid-csrf-token' },
        body: { name: 'Priya Updated', email: 'priya.updated@zeitnah.test', role: 'finance', capabilities: ['view_audit_logs'] },
      });
      assert.strictEqual(editRes.status, 200);
      assert.strictEqual(editRes.body.member.email, 'priya.updated@zeitnah.test');

      const resetRes = await requestJson(server, 'POST', `/finance-team/${financeMemberId}/reset-password`, {
        headers: { 'X-CSRF-Token': 'valid-csrf-token' },
        body: { password: 'NewStrongPassword123!' },
      });
      assert.strictEqual(resetRes.status, 200);

      const delRes = await requestJson(server, 'POST', `/finance-team/${financeMemberId}/delete`, {
        headers: { 'X-CSRF-Token': 'valid-csrf-token' },
        body: {},
      });
      assert.strictEqual(delRes.status, 200);
      assert.strictEqual(await mockDb.collection(collection.FINANCE_TEAM_COLLECTION).countDocuments(), 0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
