'use strict';

/**
 * Automated Test Suite: Finance Panel Core Workflows, Cross-Panel Sync & Governance Routes
 *
 * Uses isolated in-memory MongoDB collections + ephemeral Express HTTP requests
 * (zero live DB or external network dependencies).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test, describe, before, after, beforeEach } = require('node:test');
const http = require('http');
const express = require('express');
const { ObjectId } = require('mongodb');

const dbConfig = require('../config/connection');
const collection = require('../config/collections');
const financeHelper = require('../Helpers/finance-helper');
const financeLedgerHelper = require('../Helpers/finance-ledger-helper');
const studentHelper = require('../Helpers/student-helper');
const emailService = require('../Helpers/email-service');
const financeRouter = require('../routes/finance');
const teacherRouter = require('../routes/teacher');
const adminAuthRouter = require('../routes/admin-auth');
const adminCurriculumRouter = require('../routes/admin-curriculum');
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

function applyUpdate(doc, update, arrayFilters = [], query = {}) {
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
      } else if (k.includes('.$.')) {
        const match = k.match(/^([^.]+)\.\$\.(.+)$/);
        if (match && Array.isArray(doc[match[1]])) {
          const [, arrKey, prop] = match;
          const elemFilter = {};
          for (const [qk, qv] of Object.entries(query || {})) {
            if (qk.startsWith(`${arrKey}.`)) {
              elemFilter[qk.slice(arrKey.length + 1)] = qv;
            }
          }
          const targetElem = doc[arrKey].find((elem) => matchesFilter(elem, elemFilter));
          if (targetElem) setDeepValue(targetElem, prop, v);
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
          applyUpdate(target, update, options.arrayFilters || [], query);
          return { matchedCount: 1, modifiedCount: 1 };
        },
        async updateMany(query, update, options = {}) {
          const matched = list.filter((d) => matchesFilter(d, query));
          matched.forEach((d) => applyUpdate(d, update, options.arrayFilters || [], query));
          return { matchedCount: matched.length, modifiedCount: matched.length };
        },
        async findOneAndUpdate(query, update, options = {}) {
          const target = list.find((d) => matchesFilter(d, query));
          if (!target) return null;
          applyUpdate(target, update, options.arrayFilters || [], query);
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
                applyUpdate(target, u.update, [], u.filter);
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
                        totalCollected: g.rows.reduce((s, r) => s + Number(r.paidAmount ?? r.totalPaid ?? 0), 0),
                        totalPending: g.rows.reduce((s, r) => s + Number(r.pendingAmount ?? r.totalPending ?? 0), 0),
                        paidCount: g.rows.filter((r) => (r.status || r.overallStatus) === 'paid').length,
                        partialCount: g.rows.filter((r) => (r.status || r.overallStatus) === 'partial').length,
                        pendingCount: g.rows.filter((r) => (r.status || r.overallStatus) === 'pending').length,
                        deniedCount: g.rows.filter((r) => r.feeAccessDenied === true || Number(r.deniedCount || 0) > 0).length,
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
      { courseId: courseId.toString(), feeDeadline: futureDate, autoDenyOnDeadline: true, note: 'Cohort deadline policy' },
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
        body: { feeDeadline: new Date(Date.now() + 86400000).toISOString().slice(0, 10), autoDenyOnDeadline: true, note: 'Bulk deadline update' },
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

  test('Phase 2: All Students includes zero-course students, scopes KPIs by filter, and preserves POST redirect state', async () => {
    const courseA = new ObjectId();
    const courseB = new ObjectId();
    const enrolledStudentId = new ObjectId();
    const zeroCourseStudentId = new ObjectId();
    const ledgerAId = new ObjectId();
    const ledgerBId = new ObjectId();

    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseA,
      name: 'Course Alpha',
      Total_Fees: 1000,
      price: 1000,
    });
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseB,
      name: 'Course Beta',
      Total_Fees: 2500,
      price: 2500,
    });

    await mockDb.collection(collection.STUDENTS_COLLECTION).insertOne({
      _id: enrolledStudentId,
      Name: 'Meera Student',
      email: 'meera@zeitnah.test',
      Phone_Number: '9876543210',
      username: 'meera_dev',
      primaryRole: 'STUDENT',
      role: 'student',
      course: [
        { courseId: courseA.toString(), courseName: 'Course Alpha', courseFee: 1000 },
        { courseId: courseB.toString(), courseName: 'Course Beta', courseFee: 2500 },
      ],
    });
    await mockDb.collection(collection.STUDENTS_COLLECTION).insertOne({
      _id: zeroCourseStudentId,
      Name: 'Arjun Unenrolled',
      email: 'arjun@zeitnah.test',
      Phone_Number: '9123456789',
      username: 'arjun_new',
      primaryRole: 'STUDENT',
      role: 'student',
      course: [],
    });

    await mockDb.collection(collection.STUDENT_FEES_COLLECTION).insertOne({
      _id: ledgerAId,
      studentId: enrolledStudentId,
      courseId: courseA,
      studentName: 'Meera Student',
      studentEmail: 'meera@zeitnah.test',
      courseName: 'Course Alpha',
      currency: 'INR',
      courseFee: 1000,
      discount: 0,
      netFee: 1000,
      paidAmount: 400,
      pendingAmount: 600,
      status: 'partial',
      removedFromCourse: false,
      payments: [],
    });
    await mockDb.collection(collection.STUDENT_FEES_COLLECTION).insertOne({
      _id: ledgerBId,
      studentId: enrolledStudentId,
      courseId: courseB,
      studentName: 'Meera Student',
      studentEmail: 'meera@zeitnah.test',
      courseName: 'Course Beta',
      currency: 'INR',
      courseFee: 2500,
      discount: 0,
      netFee: 2500,
      paidAmount: 2500,
      pendingAmount: 0,
      status: 'paid',
      removedFromCourse: false,
      payments: [],
    });

    // All Students unfiltered includes zero-course student
    const allSummary = await financeLedgerHelper.getStudentsFeeSummary({});
    assert.strictEqual(allSummary.stats.totalStudents, 2);
    assert.strictEqual(allSummary.stats.noCoursesCount, 1);
    const zeroStudent = allSummary.students.find((s) => s.studentEmail === 'arjun@zeitnah.test');
    assert(zeroStudent, 'Expected zero-course student in All Students directory');
    assert.strictEqual(zeroStudent.overallStatus, 'no_courses');
    assert.strictEqual(zeroStudent.studentPhone, '9123456789');
    assert.strictEqual(zeroStudent.username, 'arjun_new');

    // Course-scoped stats in getStudentsFeeSummary reflect only courseA (paid 400, pending 600)
    const courseASummary = await financeLedgerHelper.getStudentsFeeSummary({ courseId: courseA.toString() });
    assert.strictEqual(courseASummary.stats.totalStudents, 1);
    assert.strictEqual(courseASummary.stats.totalCollected, 400);
    assert.strictEqual(courseASummary.stats.totalPending, 600);

    // Course-scoped stats in getStudentLedgers reflect only courseA
    const courseALedgers = await financeLedgerHelper.getStudentLedgers({ courseId: courseA.toString() });
    assert.strictEqual(courseALedgers.stats.totalCollected, 400);
    assert.strictEqual(courseALedgers.stats.totalPending, 600);
    assert.strictEqual(courseALedgers.stats.partialCount, 1);
    assert.strictEqual(courseALedgers.stats.paidCount, 0);
    assert.strictEqual(courseALedgers.ledgers[0].username, 'meera_dev');

    // Test POST redirect state preservation in routes/finance.js (form submission, non-JSON Accept)
    const financeMemberId = new ObjectId();
    await mockDb.collection(collection.FINANCE_TEAM_COLLECTION).insertOne({
      _id: financeMemberId,
      name: 'Priya Finance',
      Name: 'Priya Finance',
      email: 'priya@zeitnah.test',
      Email: 'priya@zeitnah.test',
      role: 'finance_admin',
      status: 'active',
      capabilities: ['record_payments'],
    });

    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use((req, res, next) => {
      req.session = {
        csrfToken: 'valid-csrf-token',
        financeloggedIn: true,
        finance: {
          _id: financeMemberId,
          Name: 'Priya Finance',
          Email: 'priya@zeitnah.test',
          role: 'finance_admin',
          capabilities: ['record_payments'],
          status: 'active',
        },
      };
      next();
    });
    app.use('/finance', financeRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = server.address();
      const formBody = new URLSearchParams({
        _csrf: 'valid-csrf-token',
        amount: '100',
        method: 'cash',
        note: 'Counter cash installment',
        viewMode: 'course',
        courseId: courseA.toString(),
        status: 'partial',
        search: 'Meera',
        page: '2',
      }).toString();

      const redirectRes = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: addr.port,
            path: `/finance/students/${ledgerAId}/pay`,
            method: 'POST',
            headers: {
              Accept: 'text/html',
              'Content-Type': 'application/x-www-form-urlencoded',
              'Content-Length': Buffer.byteLength(formBody),
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location }));
          }
        );
        req.on('error', reject);
        req.write(formBody);
        req.end();
      });

      assert.strictEqual(redirectRes.status, 302);
      assert(redirectRes.location.includes(`courseId=${courseA}`), 'Expected courseId preserved in redirect');
      assert(redirectRes.location.includes('status=partial'), 'Expected status preserved in redirect');
      assert(redirectRes.location.includes('search=Meera'), 'Expected search preserved in redirect');
      assert(redirectRes.location.includes('page=2'), 'Expected page preserved in redirect');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('Phase 3: Add & Manage Finance Students & Multi-Course Reconciliation', () => {
  let mockDb;
  let origGet;
  let origSendWelcomeEmail;
  let origSendCourseAssignedEmail;

  beforeEach(() => {
    mockDb = createMockDb();
    origGet = dbConfig.get;
    dbConfig.get = () => mockDb;
    origSendWelcomeEmail = emailService.sendWelcomeEmail;
    origSendCourseAssignedEmail = emailService.sendCourseAssignedEmail;
    emailService.sendWelcomeEmail = async () => ({ sent: true });
    emailService.sendCourseAssignedEmail = async () => ({ sent: true });
  });

  after(() => {
    if (origGet) dbConfig.get = origGet;
    if (origSendWelcomeEmail) emailService.sendWelcomeEmail = origSendWelcomeEmail;
    if (origSendCourseAssignedEmail) emailService.sendCourseAssignedEmail = origSendCourseAssignedEmail;
  });

  test('studentHelper.addStudents / updateStudent sync multi-course paidAmount without double counting', async () => {
    const courseAId = new ObjectId();
    const courseBId = new ObjectId();
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseAId,
      name: 'Clinical Trial Ops',
      Total_Fees: 1000,
      price: 1000,
      currency: 'INR',
    });
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseBId,
      name: 'Regulatory Affairs',
      Total_Fees: 1500,
      price: 1500,
      currency: 'INR',
    });

    const addedId = await new Promise((resolve) => {
      studentHelper.addStudents(
        {
          Name: 'Ananya Rao',
          email: 'ananya@zeitnah.test',
          Phone_Number: '9876543210',
          package: [courseAId.toString(), courseBId.toString()],
          Start_Date: '2026-01-01',
          End_Date: '2027-01-01',
          Duration: '12 Months',
          Paid_Amount: 1400,
        },
        (resId) => resolve(resId)
      );
    });
    assert(addedId, 'Expected studentHelper.addStudents to return inserted studentId');

    const ledgersAfterAdd = await mockDb.collection(collection.STUDENT_FEES_COLLECTION)
      .find({ studentId: addedId })
      .toArray();
    assert.strictEqual(ledgersAfterAdd.length, 2);

    const ledgerA = ledgersAfterAdd.find((l) => String(l.courseId) === courseAId.toString());
    const ledgerB = ledgersAfterAdd.find((l) => String(l.courseId) === courseBId.toString());
    assert.strictEqual(ledgerA.paidAmount, 1000);
    assert.strictEqual(ledgerA.pendingAmount, 0);
    assert.strictEqual(ledgerA.status, 'paid');
    assert.strictEqual(ledgerB.paidAmount, 400);
    assert.strictEqual(ledgerB.pendingAmount, 1100);
    assert.strictEqual(ledgerB.status, 'partial');

    let studentDoc = await mockDb.collection(collection.STUDENTS_COLLECTION).findOne({ _id: addedId });
    assert.strictEqual(studentDoc.Paid_Amount, 1400);

    await financeLedgerHelper.recordStudentPayment(
      ledgerB._id.toString(),
      { amount: 600, method: 'upi', reference: 'UTR-901', note: 'Second UPI installment' },
      { Name: 'Finance Ops', Email: 'fin@zeitnah.test' }
    );

    studentDoc = await mockDb.collection(collection.STUDENTS_COLLECTION).findOne({ _id: addedId });
    assert.strictEqual(studentDoc.Paid_Amount, 2000);

    // Editing student details in admin with stale Paid_Amount should reconcile back cleanly to ledger sum
    await studentHelper.updateStudent(addedId.toString(), {
      Name: 'Ananya Rao Updated',
      email: 'ananya@zeitnah.test',
      Phone_Number: '9998887776',
      package: [courseAId.toString(), courseBId.toString()],
      Start_Date: '2026-01-01',
      End_Date: '2027-06-01',
      Duration: '18 Months',
      Paid_Amount: 0,
    });
    studentDoc = await mockDb.collection(collection.STUDENTS_COLLECTION).findOne({ _id: addedId });
    assert.strictEqual(studentDoc.Paid_Amount, 2000);
  });

  test('createOrEnrollFinanceStudent validates fee bounds, enrolls across courses, and updateFinanceStudentEnrollment syncs metadata', async () => {
    const courseAId = new ObjectId();
    const courseBId = new ObjectId();
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseAId,
      name: 'Pharmacovigilance Pro',
      Total_Fees: 1000,
      price: 1000,
      currency: 'INR',
      duration: '6 Months',
    });
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseBId,
      name: 'Medical Writing',
      Total_Fees: 1500,
      price: 1500,
      currency: 'INR',
      duration: '3 Months',
    });

    await assert.rejects(
      () =>
        financeLedgerHelper.createOrEnrollFinanceStudent({
          Name: 'Bad Fee',
          email: 'bad@zeitnah.test',
          Start_Date: '2026-01-01',
          End_Date: '2027-12-31',
          courseId: courseAId.toString(),
          discount: 1200,
          note: 'Invalid discount test',
        }),
      /cannot exceed the course fee/i
    );

    await assert.rejects(
      () =>
        financeLedgerHelper.createOrEnrollFinanceStudent({
          Name: 'Over Paid',
          email: 'bad2@zeitnah.test',
          Start_Date: '2026-01-01',
          End_Date: '2027-12-31',
          courseId: courseAId.toString(),
          discount: 200,
          paidAmount: 900,
          note: 'Overpaid check note',
        }),
      /cannot exceed net payable fee/i
    );

    const first = await financeLedgerHelper.createOrEnrollFinanceStudent(
      {
        Name: 'Rohan Sharma',
        email: 'ROHAN@zeitnah.test',
        Phone_Number: '+91-9000011111',
        Start_Date: '2026-01-01',
        End_Date: '2027-12-31',
        courseId: courseAId.toString(),
        discount: 200,
        paidAmount: 300,
        method: 'upi',
        reference: 'TXN-101',
        note: 'Booking installment',
        sendWelcomeEmail: true,
      },
      { _id: new ObjectId(), Name: 'Priya Finance', Email: 'priya@zeitnah.test' }
    );

    assert.strictEqual(first.isNewStudent, true);
    assert.strictEqual(first.courseFee, 1000);
    assert.strictEqual(first.discount, 200);
    assert.strictEqual(first.netFee, 800);
    assert.strictEqual(first.paidAmount, 300);
    assert.strictEqual(first.pendingAmount, 500);
    assert.strictEqual(first.status, 'partial');

    const second = await financeLedgerHelper.createOrEnrollFinanceStudent(
      {
        Name: 'Rohan Sharma',
        email: 'rohan@zeitnah.test',
        Start_Date: '2026-01-01',
        End_Date: '2027-12-31',
        courseId: courseBId.toString(),
        discount: 0,
        paidAmount: 1500,
        method: 'bank_transfer',
        note: 'Second course full fee',
      },
      { _id: new ObjectId(), Name: 'Priya Finance', Email: 'priya@zeitnah.test' }
    );
    assert.strictEqual(second.isNewStudent, false);
    assert.strictEqual(second.studentId, first.studentId);
    assert.strictEqual(second.status, 'paid');
    assert.strictEqual(second.totalPaidAcrossCourses, 1800);

    await assert.rejects(
      () =>
        financeLedgerHelper.createOrEnrollFinanceStudent({
          Name: 'Rohan Sharma',
          email: 'rohan@zeitnah.test',
          Start_Date: '2026-01-01',
          End_Date: '2027-12-31',
          courseId: courseAId.toString(),
          note: 'Duplicate enrollment check',
        }),
      /already actively enrolled/i
    );

    const updatedMeta = await financeLedgerHelper.updateFinanceStudentEnrollment(
      first.studentId,
      {
        Name: 'Rohan K. Sharma',
        Phone_Number: '+91-9111122222',
        Start_Date: '2026-02-01',
        End_Date: '2026-12-31',
        Duration: '11 Months',
        note: 'Verified phone and extended course window',
      },
      { _id: new ObjectId(), Email: 'priya@zeitnah.test' }
    );
    assert.strictEqual(updatedMeta.studentName, 'Rohan K. Sharma');
    assert.strictEqual(updatedMeta.updatedLedgersCount, 2);

    const ledgers = await mockDb.collection(collection.STUDENT_FEES_COLLECTION)
      .find({ studentId: new ObjectId(first.studentId) })
      .toArray();
    assert(ledgers.every((l) => l.studentName === 'Rohan K. Sharma' && l.studentPhone === '+91-9111122222'));
  });

  test('POST /finance/students/add and /update enforce capabilities, CSRF, and log audit', async () => {
    const courseId = new ObjectId();
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'Bioinformatics Bootcamp',
      Total_Fees: 2000,
      price: 2000,
      currency: 'INR',
    });

    const restrictedId = new ObjectId();
    await mockDb.collection(collection.FINANCE_TEAM_COLLECTION).insertOne({
      _id: restrictedId,
      Name: 'Viewer Only',
      Email: 'viewer@zeitnah.test',
      role: 'finance_viewer',
      status: 'active',
      capabilities: ['view_finance_reports'],
    });

    const authorizedId = new ObjectId();
    await mockDb.collection(collection.FINANCE_TEAM_COLLECTION).insertOne({
      _id: authorizedId,
      Name: 'Billing Lead',
      Email: 'billing@zeitnah.test',
      role: 'finance_admin',
      status: 'active',
      capabilities: ['record_payments', 'manage_course_pricing'],
    });

    let activeMember = {
      _id: authorizedId,
      Name: 'Billing Lead',
      Email: 'billing@zeitnah.test',
      role: 'finance_admin',
      capabilities: ['record_payments', 'manage_course_pricing'],
      status: 'active',
    };

    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));
    app.use((req, res, next) => {
      req.session = {
        csrfToken: 'valid-csrf-token',
        financeloggedIn: true,
        finance: activeMember,
      };
      next();
    });
    app.use('/finance', financeRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    const requestJson = (path, payload, csrfToken = 'valid-csrf-token') =>
      new Promise((resolve, reject) => {
        const body = JSON.stringify(payload);
        const addr = server.address();
        const headers = {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        };
        if (csrfToken) headers['X-CSRF-Token'] = csrfToken;

        const req = http.request(
          { hostname: '127.0.0.1', port: addr.port, path, method: 'POST', headers },
          (res) => {
            let raw = '';
            res.on('data', (chunk) => { raw += chunk; });
            res.on('end', () => {
              let parsed = null;
              try { parsed = JSON.parse(raw); } catch (e) { parsed = raw; }
              resolve({ status: res.statusCode, body: parsed });
            });
          }
        );
        req.on('error', reject);
        req.write(body);
        req.end();
      });

    try {
      // Missing CSRF token rejected
      const noCsrf = await requestJson(
        '/finance/students/add',
        { Name: 'No CSRF', email: 'nocsrf@zeitnah.test', courseId: courseId.toString() },
        null
      );
      assert.strictEqual(noCsrf.status, 403);

      // Lacking required capability rejected
      activeMember = {
        _id: restrictedId,
        Name: 'Viewer Only',
        Email: 'viewer@zeitnah.test',
        role: 'finance_viewer',
        capabilities: ['view_finance_reports'],
        status: 'active',
      };
      const forbiddenRes = await requestJson('/finance/students/add', {
        Name: 'Blocked Call',
        email: 'blocked@zeitnah.test',
        courseId: courseId.toString(),
      });
      assert.strictEqual(forbiddenRes.status, 403);

      // Authorized add + update succeed and create audit logs
      activeMember = {
        _id: authorizedId,
        Name: 'Billing Lead',
        Email: 'billing@zeitnah.test',
        role: 'finance_admin',
        capabilities: ['record_payments', 'manage_course_pricing'],
        status: 'active',
      };
      const addRes = await requestJson('/finance/students/add', {
        Name: 'Kavya Nair',
        email: 'kavya@zeitnah.test',
        Phone_Number: '9123456780',
        Start_Date: '2026-01-01',
        End_Date: '2027-12-31',
        courseId: courseId.toString(),
        discount: 250,
        paidAmount: 1000,
        method: 'card',
        note: 'Initial card admission',
      });
      assert.strictEqual(addRes.status, 200);
      assert.strictEqual(addRes.body.success, true);
      assert.strictEqual(addRes.body.data.pendingAmount, 750);

      const updateRes = await requestJson(`/finance/students/student/${addRes.body.data.studentId}/update`, {
        Name: 'Kavya M. Nair',
        Phone_Number: '9123456799',
        Duration: '9 Months',
        note: 'Phone number corrected per request',
      });
      assert.strictEqual(updateRes.status, 200);
      assert.strictEqual(updateRes.body.success, true);
      assert.strictEqual(updateRes.body.data.studentName, 'Kavya M. Nair');

      const audits = await mockDb.collection(collection.AUDIT_LOG_COLLECTION).find({}).toArray();
      const actions = audits.map((a) => a.action);
      assert(actions.includes('finance.student.add'));
      assert(actions.includes('finance.student.update'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('syncStudentFeeLedgers deduplicates duplicate course entries and verifyFinanceLogin sets canViewAuditLogs for superuser session', async () => {
    const courseId = new ObjectId();
    const studentId = new ObjectId();
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'Clinical Data Management',
      Total_Fees: 1200,
      price: 1200,
      currency: 'INR',
    });
    await mockDb.collection(collection.STUDENTS_COLLECTION).insertOne({
      _id: studentId,
      Name: 'Dup Course Student',
      email: 'dup@zeitnah.test',
      Paid_Amount: 300,
      course: [
        { courseId: courseId.toString(), courseName: 'Clinical Data Management', courseFee: 1200 },
        { courseId: courseId.toString(), courseName: 'Clinical Data Management', courseFee: 1200 },
      ],
    });

    const ledgerCol = mockDb.collection(collection.STUDENT_FEES_COLLECTION);
    const seenPairs = new Set();
    const origBulkWrite = ledgerCol.bulkWrite.bind(ledgerCol);
    ledgerCol.bulkWrite = async (ops) => {
      for (const op of ops) {
        if (op.updateOne?.upsert) {
          const key = `${String(op.updateOne.filter.studentId)}:${String(op.updateOne.filter.courseId)}`;
          assert(!seenPairs.has(key), `Duplicate bulkWrite upsert detected for ${key}`);
          seenPairs.add(key);
        }
      }
      return origBulkWrite(ops);
    };

    const syncRes = await financeLedgerHelper.syncStudentFeeLedgers({ studentId: studentId.toString() });
    assert.strictEqual(syncRes.synced, 1);

    const { verifyFinanceLogin } = require('../middleware/auth');
    const superuserId = new ObjectId();
    await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
      _id: superuserId,
      Name: 'Super Admin',
      Email: 'super@zeitnah.test',
      role: 'superuser',
      status: 'active',
    });

    const req = { session: { adminloggedIn: true, admin: { _id: superuserId } }, method: 'GET', headers: {} };
    const res = { locals: {} };
    let nextCalled = false;
    await verifyFinanceLogin(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true);
    assert.strictEqual(res.locals.canViewAuditLogs, true);
    assert.strictEqual(res.locals.financePanel, true);
  });

  test('Phase 2 (Actionable Breakdown): getStudentsFeeSummary enriches courseSummaries and /finance/courses/:courseId/students enforces capabilities and course context', async () => {
    const courseId = new ObjectId();
    const studentId = new ObjectId();
    const ledgerId = new ObjectId();
    const deadlineDate = new Date(Date.now() + 7 * 86400000);

    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'React Mastery',
      Total_Fees: 2500,
      price: 2500,
      currency: 'INR',
    });

    await mockDb.collection(collection.STUDENTS_COLLECTION).insertOne({
      _id: studentId,
      Name: 'Neha Singh',
      email: 'neha@zeitnah.test',
      course: [{ courseId: courseId.toString(), courseName: 'React Mastery', courseFee: 2500 }],
    });

    await mockDb.collection(collection.STUDENT_FEES_COLLECTION).insertOne({
      _id: ledgerId,
      studentId,
      courseId,
      studentName: 'Neha Singh',
      studentEmail: 'neha@zeitnah.test',
      courseName: 'React Mastery',
      currency: 'INR',
      courseFee: 2500,
      discount: 200,
      netFee: 2300,
      paidAmount: 1000,
      pendingAmount: 1300,
      status: 'partial',
      feeAccessDenied: false,
      accessStatus: 'active',
      removedFromCourse: false,
      feeDeadline: deadlineDate,
      autoDenyOnDeadline: true,
      payments: [{ _id: new ObjectId(), amount: 1000, method: 'upi', reference: 'UPI-555' }],
    });

    const summary = await financeLedgerHelper.getStudentsFeeSummary({ includeRemoved: true });
    assert.strictEqual(summary.students.length, 1);
    assert.strictEqual(summary.students[0].courseSummaries.length, 1);
    const cs = summary.students[0].courseSummaries[0];
    assert.strictEqual(cs.courseName, 'React Mastery');
    assert.strictEqual(cs.autoDenyOnDeadline, true);
    assert.strictEqual(cs.removedFromCourse, false);
    assert.strictEqual(Array.isArray(cs.payments), true);
    assert.strictEqual(cs.payments.length, 1);
    assert(cs.feeDeadline instanceof Date);

    const limitedMemberId = new ObjectId();
    const fullMemberId = new ObjectId();
    await mockDb.collection(collection.FINANCE_TEAM_COLLECTION).insertOne({
      _id: limitedMemberId,
      name: 'Team Manager Only',
      Name: 'Team Manager Only',
      email: 'teamonly@zeitnah.test',
      Email: 'teamonly@zeitnah.test',
      role: 'finance_viewer',
      status: 'active',
      capabilities: ['manage_finance_team'],
    });
    await mockDb.collection(collection.FINANCE_TEAM_COLLECTION).insertOne({
      _id: fullMemberId,
      name: 'Fee Operator',
      Name: 'Fee Operator',
      email: 'operator@zeitnah.test',
      Email: 'operator@zeitnah.test',
      role: 'finance_admin',
      status: 'active',
      capabilities: ['record_payments', 'manage_course_pricing', 'enforce_fee_access'],
    });

    let activeSessionMember = {
      _id: limitedMemberId,
      Name: 'Team Manager Only',
      Email: 'teamonly@zeitnah.test',
      role: 'finance_viewer',
      capabilities: ['manage_finance_team'],
      status: 'active',
    };

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.session = {
        csrfToken: 'valid-csrf-token',
        financeloggedIn: true,
        finance: activeSessionMember,
      };
      next();
    });
    app.use((req, res, next) => {
      res.render = (view, locals) => res.json({ view, locals });
      next();
    });
    app.use('/finance', financeRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const forbiddenRes = await requestJson(server, 'GET', `/finance/courses/${courseId}/students`, {
        headers: { Accept: 'application/json' },
      });
      assert.strictEqual(forbiddenRes.status, 403);

      activeSessionMember = {
        _id: fullMemberId,
        Name: 'Fee Operator',
        Email: 'operator@zeitnah.test',
        role: 'finance_admin',
        capabilities: ['record_payments', 'manage_course_pricing', 'enforce_fee_access'],
        status: 'active',
      };

      const invalidIdRes = await requestJson(server, 'GET', '/finance/courses/not-a-valid-id/students', {
        headers: { Accept: 'application/json' },
      });
      assert.strictEqual(invalidIdRes.status, 400);

      const courseRes = await requestJson(server, 'GET', `/finance/courses/${courseId}/students`, {
        headers: { Accept: 'application/json' },
      });
      assert.strictEqual(courseRes.status, 200);
      assert.strictEqual(courseRes.body.view, 'finance/students');
      assert.strictEqual(courseRes.body.locals.isAllView, false);
      assert.strictEqual(courseRes.body.locals.filters.courseId, courseId.toString());
      assert.strictEqual(courseRes.body.locals.selectedCourse.name, 'React Mastery');
      assert.strictEqual(courseRes.body.locals.uiCapabilities.canRecordPayments, true);
      assert.strictEqual(courseRes.body.locals.uiCapabilities.canManageCoursePricing, true);
      assert.strictEqual(courseRes.body.locals.uiCapabilities.canEnforceFeeAccess, true);

      const allRes = await requestJson(server, 'GET', '/finance/students?viewMode=all', {
        headers: { Accept: 'application/json' },
      });
      assert.strictEqual(allRes.status, 200);
      assert.strictEqual(allRes.body.view, 'finance/students');
      assert.strictEqual(allRes.body.locals.isAllView, true);
      assert.strictEqual(allRes.body.locals.selectedCourse, null);
      assert.strictEqual(allRes.body.locals.uiCapabilities.canRecordPayments, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('Phase 3 (Multi-Course Add & Manage): createOrEnrollFinanceStudent and POST /finance/students/add reconcile multi-course fees', async () => {
    const c1 = new ObjectId();
    const c2 = new ObjectId();
    const c3 = new ObjectId();
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: c1,
      name: 'Nodejs Backend',
      Total_Fees: 2000,
      price: 2000,
      currency: 'INR',
      duration: '4 Months',
    });
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: c2,
      name: 'Docker & Kubernetes',
      Total_Fees: 3000,
      price: 3000,
      currency: 'INR',
      duration: '6 Months',
    });
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: c3,
      name: 'System Design',
      Total_Fees: 1500,
      price: 1500,
      currency: 'INR',
    });

    const actor = { _id: new ObjectId(), Name: 'Billing Officer', Email: 'billing@zeitnah.test' };

    // Reject duplicate course selection in same multi-course payload
    await assert.rejects(
      () =>
        financeLedgerHelper.createOrEnrollFinanceStudent(
          {
            Name: 'Dup Course Check',
            email: 'dupcheck@zeitnah.test',
            Start_Date: '2026-01-01',
            End_Date: '2027-12-31',
            note: 'Multi-course validation check',
            courses: [
              { courseId: c1.toString(), discount: 0, paidAmount: 500 },
              { courseId: c1.toString(), discount: 0, paidAmount: 500 },
            ],
          },
          actor
        ),
      /duplicate course selection/i
    );

    // Reject per-course discount exceeding courseFee or paid exceeding netFee
    await assert.rejects(
      () =>
        financeLedgerHelper.createOrEnrollFinanceStudent(
          {
            Name: 'Invalid Per Course',
            email: 'invalidmulti@zeitnah.test',
            Start_Date: '2026-01-01',
            End_Date: '2027-12-31',
            note: 'Discount validation check',
            courses: [
              { courseId: c1.toString(), discount: 2500, paidAmount: 0 },
              { courseId: c2.toString(), discount: 0, paidAmount: 500 },
            ],
          },
          actor
        ),
      /cannot exceed the course fee/i
    );

    // Enroll student into 2 courses simultaneously with per-course breakdown
    const multiRes = await financeLedgerHelper.createOrEnrollFinanceStudent(
      {
        Name: 'Aarav Mehta',
        email: 'aarav.multi@zeitnah.test',
        Phone_Number: '+91-9888877777',
        Start_Date: '2026-01-01',
        End_Date: '2027-12-31',
        courses: [
          { courseId: c1.toString(), discount: 200, paidAmount: 1800, method: 'upi', reference: 'UPI-M1', note: 'Paid Node' },
          { courseId: c2.toString(), discount: 500, paidAmount: 1000, method: 'card', reference: 'CRD-M2', note: 'Advance DevOps' },
        ],
      },
      actor
    );

    assert.strictEqual(multiRes.isNewStudent, true);
    assert.strictEqual(multiRes.enrolledCount, 2);
    assert.strictEqual(multiRes.totalCourseFee, 5000);
    assert.strictEqual(multiRes.totalDiscount, 700);
    assert.strictEqual(multiRes.totalNetFee, 4300);
    assert.strictEqual(multiRes.totalPaidInput, 2800);
    assert.strictEqual(multiRes.totalPendingAmount, 1500);
    assert.strictEqual(multiRes.totalPaidAcrossCourses, 2800);
    assert.strictEqual(multiRes.enrollments[0].status, 'paid');
    assert.strictEqual(multiRes.enrollments[0].pendingAmount, 0);
    assert.strictEqual(multiRes.enrollments[1].status, 'partial');
    assert.strictEqual(multiRes.enrollments[1].pendingAmount, 1500);

    const savedStudent = await mockDb.collection(collection.STUDENTS_COLLECTION).findOne({
      _id: new ObjectId(multiRes.studentId),
    });
    assert.strictEqual(savedStudent.Paid_Amount, 2800);
    assert.strictEqual(savedStudent.course.length, 2);
    assert.strictEqual(savedStudent.package.length, 2);

    // courseIds aggregate allocation across multiple courses
    const allocRes = await financeLedgerHelper.createOrEnrollFinanceStudent(
      {
        Name: 'Sanya Verma',
        email: 'sanya.alloc@zeitnah.test',
        Start_Date: '2026-01-01',
        End_Date: '2027-12-31',
        courseIds: [c1.toString(), c3.toString()],
        discount: 500,
        paidAmount: 2000,
        method: 'bank_transfer',
        reference: 'NEFT-900',
        note: 'Aggregate NEFT bundle payment',
      },
      actor
    );
    assert.strictEqual(allocRes.enrolledCount, 2);
    assert.strictEqual(allocRes.totalCourseFee, 3500);
    assert.strictEqual(allocRes.totalDiscount, 500);
    assert.strictEqual(allocRes.totalNetFee, 3000);
    assert.strictEqual(allocRes.totalPaidAcrossCourses, 2000);
    assert.strictEqual(allocRes.totalPendingAmount, 1000);

    // POST /finance/students/add HTTP check for multi-course enrollment + audit metadata
    const finId = new ObjectId();
    await mockDb.collection(collection.FINANCE_TEAM_COLLECTION).insertOne({
      _id: finId,
      Name: 'Billing Officer',
      Email: 'billing@zeitnah.test',
      role: 'finance_admin',
      status: 'active',
      capabilities: ['record_payments', 'manage_course_pricing'],
    });

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.session = {
        csrfToken: 'valid-csrf-token',
        financeloggedIn: true,
        finance: {
          _id: finId,
          Name: 'Billing Officer',
          Email: 'billing@zeitnah.test',
          role: 'finance_admin',
          capabilities: ['record_payments', 'manage_course_pricing'],
          status: 'active',
        },
      };
      next();
    });
    app.use('/finance', financeRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const httpRes = await requestJson(server, 'POST', '/finance/students/add', {
        headers: {
          Accept: 'application/json',
          'X-CSRF-Token': 'valid-csrf-token',
        },
        body: {
          Name: 'Vikram Joshi',
          email: 'vikram.route@zeitnah.test',
          Phone_Number: '9876543210',
          Start_Date: '2026-01-01',
          End_Date: '2027-12-31',
          courses: [
            { courseId: c1.toString(), discount: 100, paidAmount: 900, method: 'upi' },
            { courseId: c3.toString(), discount: 0, paidAmount: 1500, method: 'upi' },
          ],
          method: 'upi',
          reference: 'TXN-MULTI-2',
          note: 'Bundle enrollment',
        },
      });
      assert.strictEqual(httpRes.status, 200);
      assert.strictEqual(httpRes.body.success, true);
      assert.strictEqual(httpRes.body.data.enrolledCount, 2);
      assert.strictEqual(httpRes.body.data.totalNetFee, 3400);
      assert.strictEqual(httpRes.body.data.totalPaidAcrossCourses, 2400);
      assert.strictEqual(httpRes.body.data.totalPendingAmount, 1000);

      const auditEntry = await mockDb.collection(collection.AUDIT_LOG_COLLECTION).findOne({
        action: 'finance.student.add',
        entityName: 'vikram.route@zeitnah.test',
      });
      assert(auditEntry);
      assert.strictEqual(auditEntry.metadata.enrolledCount, 2);
      assert.strictEqual(auditEntry.metadata.totalPaidAcrossCourses, 2400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('app.js mount precedence & ObjectId route guards prevent /:id/students from shadowing /finance/students', async () => {
    const appSource = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
    const financeMountIdx = appSource.indexOf("app.use('/finance', financeRouter)");
    const teacherMountIdx = appSource.indexOf("app.use('/teacher', teacherRouter)");
    const rootAuthIdx = appSource.indexOf("app.use('/', adminAuthRouter)");
    const rootCurriculumIdx = appSource.indexOf("app.use('/', adminCurriculumRouter)");

    assert(financeMountIdx > -1, 'Expected app.js to mount financeRouter on /finance');
    assert(teacherMountIdx > -1, 'Expected app.js to mount teacherRouter on /teacher');
    assert(rootAuthIdx > -1, 'Expected app.js to mount adminAuthRouter on /');
    assert(rootCurriculumIdx > -1, 'Expected app.js to mount adminCurriculumRouter on /');
    assert(
      financeMountIdx < rootAuthIdx && financeMountIdx < rootCurriculumIdx,
      '/finance must be mounted before root "/" admin routers'
    );
    assert(
      teacherMountIdx < rootAuthIdx && teacherMountIdx < rootCurriculumIdx,
      '/teacher must be mounted before root "/" admin routers'
    );

    const finId = new ObjectId();
    const superId = new ObjectId();
    await mockDb.collection(collection.FINANCE_TEAM_COLLECTION).insertOne({
      _id: finId,
      Name: 'Billing Officer',
      Email: 'billing@zeitnah.test',
      role: 'finance_admin',
      status: 'active',
      capabilities: ['record_payments', 'manage_course_pricing', 'view_finance_reports'],
    });
    await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
      _id: superId,
      Name: 'Super Admin',
      Email: 'super@zeitnah.test',
      role: 'superuser',
      status: 'active',
      capabilities: ['manage_all'],
    });

    // Replicate full app.js mount precedence with financeRouter, teacherRouter & root admin routers
    const app = express();
    app.use((req, res, next) => {
      res.locals.csrfToken = 'valid-csrf-token';
      res.render = (view, data = {}) => res.status(res.statusCode || 200).json({
        renderedView: view,
        viewMode: data.viewMode || null,
        isAllView: Boolean(data.isAllView),
        isCourseView: Boolean(data.isCourseView),
      });

      const role = req.headers['x-test-role'];
      if (role === 'finance_admin') {
        req.session = {
          csrfToken: 'valid-csrf-token',
          financeloggedIn: true,
          finance: {
            _id: finId,
            Name: 'Billing Officer',
            Email: 'billing@zeitnah.test',
            role: 'finance_admin',
            status: 'active',
          },
        };
      } else if (role === 'superuser') {
        req.session = {
          csrfToken: 'valid-csrf-token',
          adminloggedIn: true,
          admin: {
            _id: superId,
            Name: 'Super Admin',
            Email: 'super@zeitnah.test',
            role: 'superuser',
            status: 'active',
          },
        };
      } else {
        req.session = { csrfToken: 'valid-csrf-token' };
      }
      next();
    });
    app.use('/finance', financeRouter);
    app.use('/teacher', teacherRouter);
    app.use('/', adminAuthRouter);
    app.use('/', adminCurriculumRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      for (const role of ['finance_admin', 'superuser']) {
        const allRes = await requestJson(server, 'GET', '/finance/students?viewMode=all', {
          headers: { 'x-test-role': role },
        });
        assert.strictEqual(allRes.status, 200, `${role} /finance/students?viewMode=all should return 200`);
        assert.strictEqual(allRes.body.renderedView, 'finance/students');
        assert.strictEqual(allRes.body.viewMode, 'all');
        assert.strictEqual(allRes.body.isAllView, true);

        const courseRes = await requestJson(server, 'GET', '/finance/students?viewMode=course', {
          headers: { 'x-test-role': role },
        });
        assert.strictEqual(courseRes.status, 200, `${role} /finance/students?viewMode=course should return 200`);
        assert.strictEqual(courseRes.body.renderedView, 'finance/students');
        assert.strictEqual(courseRes.body.viewMode, 'course');
        assert.strictEqual(courseRes.body.isCourseView, true);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // Defense-in-depth check: adminCurriculumRouter alone must ignore non-ObjectId 2-segment paths like /finance/students
    const curriculumOnlyApp = express();
    curriculumOnlyApp.use((req, res, next) => {
      req.session = {
        adminloggedIn: true,
        admin: { _id: superId, Email: 'super@zeitnah.test', role: 'superuser', status: 'active' },
      };
      next();
    });
    curriculumOnlyApp.use('/', adminCurriculumRouter);
    curriculumOnlyApp.use((req, res) => res.status(404).json({ unmatched: true, path: req.path }));

    const curServer = await new Promise((resolve) => {
      const s = curriculumOnlyApp.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const shadowedStudents = await requestJson(curServer, 'GET', '/finance/students');
      assert.strictEqual(shadowedStudents.status, 404);
      assert.strictEqual(shadowedStudents.body.unmatched, true);

      const shadowedChapters = await requestJson(curServer, 'GET', '/finance/chapters');
      assert.strictEqual(shadowedChapters.status, 404);
      assert.strictEqual(shadowedChapters.body.unmatched, true);
    } finally {
      await new Promise((resolve) => curServer.close(resolve));
    }
  });

  test('All mutating Finance routes & helpers reject blank/whitespace notes and persist trimmed notes in records & audit logs', async () => {
    const courseId = new ObjectId();
    const course2Id = new ObjectId();
    const studentId = new ObjectId();
    const ledgerId = new ObjectId();
    const ledger2Id = new ObjectId();
    const finId = new ObjectId();

    await mockDb.collection(collection.FINANCE_TEAM_COLLECTION).insertOne({
      _id: finId,
      Name: 'Audit Officer',
      Email: 'audit.officer@zeitnah.test',
      role: 'finance_admin',
      status: 'active',
      capabilities: ['record_payments', 'manage_course_pricing', 'enforce_fee_access', 'view_finance_reports'],
    });
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'Clinical Research',
      Total_Fees: 5000,
      price: 5000,
      currency: 'INR',
      duration: '6 Months',
    });
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: course2Id,
      name: 'Biostatistics',
      Total_Fees: 3000,
      price: 3000,
      currency: 'INR',
      duration: '3 Months',
    });
    await mockDb.collection(collection.STUDENTS_COLLECTION).insertOne({
      _id: studentId,
      Name: 'Neha Singh',
      email: 'neha.notes@zeitnah.test',
      Phone_Number: '9876500001',
      course: [
        { courseId: courseId.toString(), courseName: 'Clinical Research', feeAccessDenied: false, accessStatus: 'active' },
        { courseId: course2Id.toString(), courseName: 'Biostatistics', feeAccessDenied: false, accessStatus: 'active' },
      ],
    });
    await mockDb.collection(collection.STUDENT_FEES_COLLECTION).insertOne({
      _id: ledgerId,
      studentId,
      courseId,
      studentName: 'Neha Singh',
      studentEmail: 'neha.notes@zeitnah.test',
      courseName: 'Clinical Research',
      currency: 'INR',
      courseFee: 5000,
      discount: 0,
      netFee: 5000,
      paidAmount: 0,
      pendingAmount: 5000,
      status: 'pending',
      feeAccessDenied: false,
      removedFromCourse: false,
      payments: [],
    });
    await mockDb.collection(collection.STUDENT_FEES_COLLECTION).insertOne({
      _id: ledger2Id,
      studentId,
      courseId: course2Id,
      studentName: 'Neha Singh',
      studentEmail: 'neha.notes@zeitnah.test',
      courseName: 'Biostatistics',
      currency: 'INR',
      courseFee: 3000,
      discount: 0,
      netFee: 3000,
      paidAmount: 0,
      pendingAmount: 3000,
      status: 'pending',
      feeAccessDenied: false,
      removedFromCourse: false,
      payments: [],
    });

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.session = {
        csrfToken: 'valid-csrf-token',
        financeloggedIn: true,
        finance: {
          _id: finId,
          Name: 'Audit Officer',
          Email: 'audit.officer@zeitnah.test',
          role: 'finance_admin',
          status: 'active',
        },
      };
      next();
    });
    app.use('/finance', financeRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    const futureDeadline = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const headers = { Accept: 'application/json', 'X-CSRF-Token': 'valid-csrf-token' };

    try {
      // 1. Blank/whitespace notes rejected with 400 on every mutating endpoint
      const invalidCases = [
        ['/finance/courses/' + courseId + '/price', { price: 5200, currency: 'INR', feeNotes: '   ' }],
        ['/finance/courses/' + courseId + '/deadline', { feeDeadline: futureDeadline, autoDenyOnDeadline: true, note: ' ' }],
        ['/finance/students/add', { Name: 'Blank Note Student', email: 'blank@zeitnah.test', courseId: courseId.toString(), note: '   ' }],
        ['/finance/students/student/' + studentId + '/update', { Name: 'Neha Singh', note: '' }],
        ['/finance/students/' + ledgerId + '/pay', { amount: 500, method: 'upi', note: '   ' }],
        ['/finance/students/' + ledgerId + '/discount', { discount: 200, note: ' ' }],
        ['/finance/students/' + ledgerId + '/deadline', { feeDeadline: futureDeadline, autoDenyOnDeadline: false, note: '\t\n' }],
        ['/finance/students/' + ledgerId + '/access', { denied: true, reason: '   ' }],
        ['/finance/students/' + ledgerId + '/access', { denied: false, reason: '   ' }],
        ['/finance/students/' + ledgerId + '/remind', { channel: 'email', note: '  ' }],
        ['/finance/students/' + ledgerId + '/pay-full', { method: 'full_settlement', note: '   ' }],
        ['/finance/students/student/' + studentId + '/pay-all', { method: 'full_settlement', note: '' }],
        ['/finance/students/run-deadline-check', { note: '   ' }],
        ['/finance/students/' + ledger2Id + '/remove-course', { reason: 'too short' }],
      ];

      for (const [endpoint, payload] of invalidCases) {
        const failRes = await requestJson(server, 'POST', endpoint, { headers, body: payload });
        assert.strictEqual(failRes.status, 400, `Expected 400 for missing note on ${endpoint}`);
        assert.strictEqual(failRes.body.success, false);
      }

      // 2. Valid trimmed notes succeed and persist on documents & audit logs
      const priceOk = await requestJson(server, 'POST', `/finance/courses/${courseId}/price`, {
        headers,
        body: { price: 5500, currency: 'INR', feeNotes: '  Revised 2026 curriculum fee  ' },
      });
      assert.strictEqual(priceOk.status, 200);

      const courseDeadlineOk = await requestJson(server, 'POST', `/finance/courses/${courseId}/deadline`, {
        headers,
        body: { feeDeadline: futureDeadline, autoDenyOnDeadline: true, note: '  Batch A deadline  ' },
      });
      assert.strictEqual(courseDeadlineOk.status, 200);

      const discountOk = await requestJson(server, 'POST', `/finance/students/${ledgerId}/discount`, {
        headers,
        body: { discount: 500, note: '  Merit scholarship  ' },
      });
      assert.strictEqual(discountOk.status, 200);

      const payOk = await requestJson(server, 'POST', `/finance/students/${ledgerId}/pay`, {
        headers,
        body: { amount: 1000, method: 'upi', reference: 'UTR-NOTE-1', note: '  First installment  ' },
      });
      assert.strictEqual(payOk.status, 200);

      const deadlineOk = await requestJson(server, 'POST', `/finance/students/${ledgerId}/deadline`, {
        headers,
        body: { feeDeadline: futureDeadline, autoDenyOnDeadline: true, note: '  Extended 7 days  ' },
      });
      assert.strictEqual(deadlineOk.status, 200);

      const remindOk = await requestJson(server, 'POST', `/finance/students/${ledgerId}/remind`, {
        headers,
        body: { channel: 'email', note: '  Friendly due notice  ' },
      });
      assert.strictEqual(remindOk.status, 200);

      const denyOk = await requestJson(server, 'POST', `/finance/students/${ledgerId}/access`, {
        headers,
        body: { denied: true, reason: '  Overdue approval hold  ' },
      });
      assert.strictEqual(denyOk.status, 200);

      const restoreOk = await requestJson(server, 'POST', `/finance/students/${ledgerId}/access`, {
        headers,
        body: { denied: false, reason: '  Promised payment Friday  ' },
      });
      assert.strictEqual(restoreOk.status, 200);

      const updateOk = await requestJson(server, 'POST', `/finance/students/student/${studentId}/update`, {
        headers,
        body: { Name: 'Neha S. Singh', Phone_Number: '9876500099', note: '  Updated contact per ticket  ' },
      });
      assert.strictEqual(updateOk.status, 200);

      const payFullOk = await requestJson(server, 'POST', `/finance/students/${ledgerId}/pay-full`, {
        headers,
        body: { method: 'full_settlement', reference: 'SETTLE-1', note: '  Cleared single course  ' },
      });
      assert.strictEqual(payFullOk.status, 200);

      const payAllOk = await requestJson(server, 'POST', `/finance/students/student/${studentId}/pay-all`, {
        headers,
        body: { method: 'full_settlement', reference: 'SETTLE-ALL', note: '  Settled remaining balance  ' },
      });
      assert.strictEqual(payAllOk.status, 200);

      const checkOk = await requestJson(server, 'POST', '/finance/students/run-deadline-check', {
        headers,
        body: { note: '  Manual EOD compliance sweep  ' },
      });
      assert.strictEqual(checkOk.status, 200);

      const enrolledStudent = await requestJson(server, 'POST', '/finance/students/add', {
        headers,
        body: {
          Name: 'Tara Menon',
          email: 'tara.note@zeitnah.test',
          Start_Date: '2026-01-01',
          End_Date: '2027-12-31',
          courseId: course2Id.toString(),
          paidAmount: 0,
          note: '  Seat reserved under deferred plan  ',
        },
      });
      assert.strictEqual(enrolledStudent.status, 200);

      // Verify persisted notes across records
      const updatedCourse = await mockDb.collection(collection.COURSE_COLLECTION).findOne({ _id: courseId });
      assert.strictEqual(updatedCourse.feeNotes, 'Revised 2026 curriculum fee');
      assert.strictEqual(updatedCourse.feeDeadlineNote, 'Batch A deadline');
      assert.strictEqual(updatedCourse.priceHistory[updatedCourse.priceHistory.length - 1].note, 'Revised 2026 curriculum fee');

      const updatedLedger = await mockDb.collection(collection.STUDENT_FEES_COLLECTION).findOne({ _id: ledgerId });
      assert.strictEqual(updatedLedger.discountNote, 'Merit scholarship');
      assert.strictEqual(updatedLedger.discountHistory[0].note, 'Merit scholarship');
      assert.strictEqual(updatedLedger.payments[0].note, 'First installment');
      assert.strictEqual(updatedLedger.payments[1].note, 'Cleared single course');
      assert.strictEqual(updatedLedger.feeDeadlineNote, 'Extended 7 days');
      assert.strictEqual(updatedLedger.reminderHistory[0].note, 'Friendly due notice');
      assert.strictEqual(updatedLedger.accessHistory.some((h) => h.reason === 'Overdue approval hold'), true);
      assert.strictEqual(updatedLedger.accessHistory.some((h) => h.reason === 'Promised payment Friday'), true);
      assert.strictEqual(updatedLedger.lastSettlementNote, 'Cleared single course');

      const ledger2After = await mockDb.collection(collection.STUDENT_FEES_COLLECTION).findOne({ _id: ledger2Id });
      assert.strictEqual(ledger2After.lastSettlementNote, 'Settled remaining balance');

      const deferredLedger = await mockDb.collection(collection.STUDENT_FEES_COLLECTION).findOne({
        studentEmail: 'tara.note@zeitnah.test',
      });
      assert.strictEqual(deferredLedger.enrollmentNote, 'Seat reserved under deferred plan');

      const updatedStudentDoc = await mockDb.collection(collection.STUDENTS_COLLECTION).findOne({ _id: studentId });
      assert.strictEqual(updatedStudentDoc.lastFinanceUpdateNote, 'Updated contact per ticket');
      assert.strictEqual(updatedStudentDoc.financeUpdateHistory[0].note, 'Updated contact per ticket');

      // Verify audit log metadata captures all trimmed notes
      const audits = await mockDb.collection(collection.AUDIT_LOG_COLLECTION).find({}).toArray();
      assert(audits.some((a) => a.action === 'finance.course_price.update' && a.metadata?.feeNotes === 'Revised 2026 curriculum fee'));
      assert(audits.some((a) => a.action === 'finance.course.deadline.update' && a.metadata?.note === 'Batch A deadline'));
      assert(audits.some((a) => a.action === 'finance.discount.update' && a.metadata?.note === 'Merit scholarship'));
      assert(audits.some((a) => a.action === 'finance.payment.record' && a.metadata?.note === 'First installment'));
      assert(audits.some((a) => a.action === 'finance.deadline.update' && a.metadata?.note === 'Extended 7 days'));
      assert(audits.some((a) => a.action === 'finance.reminder.send' && a.metadata?.note === 'Friendly due notice'));
      assert(audits.some((a) => a.action === 'finance.access.deny' && a.metadata?.reason === 'Overdue approval hold'));
      assert(audits.some((a) => a.action === 'finance.access.restore' && a.metadata?.reason === 'Promised payment Friday'));
      assert(audits.some((a) => a.action === 'finance.student.update' && a.metadata?.note === 'Updated contact per ticket'));
      assert(audits.some((a) => a.action === 'finance.payment.full_ledger' && a.metadata?.note === 'Cleared single course'));
      assert(audits.some((a) => a.action === 'finance.payment.all_student_fees' && a.metadata?.note === 'Settled remaining balance'));
      assert(audits.some((a) => a.action === 'finance.deadline.check' && a.metadata?.note === 'Manual EOD compliance sweep'));
      assert(audits.some((a) => a.action === 'finance.student.add' && a.metadata?.note === 'Seat reserved under deferred plan'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('Add Student enforces mandatory Start_Date & End_Date, creates passwordless users, and auto-cuts access after End_Date', async () => {
    const courseId = new ObjectId();
    const classId = new ObjectId();
    const adminId = new ObjectId();
    const teacherId = new ObjectId();
    const finId = new ObjectId();
    const chapterCode = 'CHAP-EXP-01';

    await mockDb.collection(collection.ADMIN_COLLECTION).insertOne({
      _id: adminId,
      Name: 'Super Admin',
      Email: 'super@zeitnah.test',
      role: 'superuser',
      status: 'active',
      capabilities: ['manage_all'],
    });
    await mockDb.collection(collection.FINANCE_TEAM_COLLECTION).insertOne({
      _id: finId,
      Name: 'Enrollment Officer',
      Email: 'enroll.officer@zeitnah.test',
      role: 'finance_admin',
      status: 'active',
      capabilities: ['record_payments', 'manage_course_pricing', 'enforce_fee_access'],
    });
    await mockDb.collection(collection.TEACHER_COLLECTION).insertOne({
      _id: teacherId,
      Name: 'Instructor One',
      Email: 'teacher@zeitnah.test',
      status: 'active',
      assignedCourses: [courseId.toString()],
    });
    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'Pharmacovigilance Live',
      Total_Fees: 4000,
      price: 4000,
      currency: 'INR',
      duration: '3 Months',
      chapters: [
        {
          uniqueCode: chapterCode,
          title: 'Intro Module',
          classes: [{ _id: classId, title: 'Session 1', videoKey: 'demo.mp4' }],
        },
      ],
    });

    // 1. Reject missing Start_Date / End_Date and End_Date < Start_Date
    await assert.rejects(
      () =>
        financeLedgerHelper.createOrEnrollFinanceStudent({
          Name: 'No Dates Student',
          email: 'nodates@zeitnah.test',
          courseId: courseId.toString(),
          note: 'Missing dates check',
        }),
      /provide both Start Date and End Date/i
    );
    await assert.rejects(
      () =>
        financeLedgerHelper.createOrEnrollFinanceStudent({
          Name: 'One Date Student',
          email: 'onedate@zeitnah.test',
          Start_Date: '2026-05-01',
          courseId: courseId.toString(),
          note: 'Missing end date check',
        }),
      /provide both Start Date and End Date/i
    );
    await assert.rejects(
      () =>
        financeLedgerHelper.createOrEnrollFinanceStudent({
          Name: 'Inverted Dates',
          email: 'inverted@zeitnah.test',
          Start_Date: '2026-06-15',
          End_Date: '2026-06-01',
          courseId: courseId.toString(),
          note: 'Inverted dates check',
        }),
      /End date must be on or after start date/i
    );

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.session = {
        csrfToken: 'valid-csrf-token',
        financeloggedIn: true,
        finance: {
          _id: finId,
          Name: 'Enrollment Officer',
          Email: 'enroll.officer@zeitnah.test',
          role: 'finance_admin',
          status: 'active',
        },
        adminloggedIn: true,
        admin: {
          _id: adminId,
          Email: 'super@zeitnah.test',
          role: 'superuser',
          capabilities: ['manage_all'],
          status: 'active',
        },
        teacherloggedIn: true,
        teacher: {
          _id: teacherId,
          Email: 'teacher@zeitnah.test',
          status: 'active',
        },
      };
      next();
    });
    app.use('/finance', financeRouter);
    app.use('/teacher', teacherRouter);
    app.use('/', adminCurriculumRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    const headers = { Accept: 'application/json', 'X-CSRF-Token': 'valid-csrf-token' };
    try {
      // 2. HTTP validation rejects missing or inverted dates
      const badDateHttp = await requestJson(server, 'POST', '/finance/students/add', {
        headers,
        body: {
          Name: 'Missing Dates Http',
          email: 'badhttp@zeitnah.test',
          Start_Date: '2026-10-10',
          End_Date: '2026-10-01',
          courseId: courseId.toString(),
          note: 'HTTP date test',
        },
      });
      assert.strictEqual(badDateHttp.status, 400);

      // 3. Passwordless creation even if caller passes Password/password field
      const tomorrowStr = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const todayStr = new Date().toISOString().slice(0, 10);
      const createdRes = await requestJson(server, 'POST', '/finance/students/add', {
        headers,
        body: {
          Name: 'Meera Nair',
          email: 'meera.pwless@zeitnah.test',
          Phone_Number: '9876543211',
          Start_Date: todayStr,
          End_Date: tomorrowStr,
          Password: 'ShouldNotBeStored123',
          courseId: courseId.toString(),
          paidAmount: 4000,
          method: 'upi',
          note: 'Paid in full passwordless enrollment',
        },
      });
      assert.strictEqual(createdRes.status, 200);
      assert.strictEqual(createdRes.body.success, true);

      const createdStudent = await mockDb.collection(collection.STUDENTS_COLLECTION).findOne({
        _id: new ObjectId(createdRes.body.data.studentId),
      });
      assert.strictEqual(createdStudent.Password, undefined);
      assert.strictEqual(createdStudent.password, undefined);
      assert(createdStudent.Start_Date instanceof Date);
      assert(createdStudent.End_Date instanceof Date);

      // Access is allowed while End_Date is in future
      const activeAccess = await financeLedgerHelper.canAccessCourseByFee({
        studentId: createdStudent._id.toString(),
        courseId: courseId.toString(),
      });
      assert.strictEqual(activeAccess.allowed, true);

      // 4. Simulate End_Date passing -> expiry sweep, ledger/student evaluation, canAccessCourseByFee & /watch-class block access
      const pastDate = new Date(Date.now() - 2 * 86400000);
      await mockDb.collection(collection.STUDENTS_COLLECTION).updateOne(
        { _id: createdStudent._id },
        {
          $set: {
            End_Date: pastDate,
            'course.$[elem].End_Date': pastDate,
          },
        },
        { arrayFilters: [{ 'elem.courseId': courseId.toString() }] }
      );
      await mockDb.collection(collection.STUDENT_FEES_COLLECTION).updateOne(
        { studentId: createdStudent._id, courseId },
        { $set: { enrollmentEndDate: pastDate } }
      );

      // Live /watch-class blocks expired student on both admin and teacher routers & records auto_expired audit
      const adminWatchDenied = await requestJson(
        server,
        'GET',
        `/watch-class/${chapterCode}/${classId}?studentId=${createdStudent._id}`,
        { headers: { Accept: 'application/json' } }
      );
      assert.strictEqual(adminWatchDenied.status, 403);
      assert.strictEqual(adminWatchDenied.body.accessStatus, 'denied_expired');
      assert.match(adminWatchDenied.body.message, /expired/i);

      const teacherWatchDenied = await requestJson(
        server,
        'GET',
        `/teacher/watch-class/${chapterCode}/${classId}?studentId=${createdStudent._id}`,
        { headers: { Accept: 'application/json' } }
      );
      assert.strictEqual(teacherWatchDenied.status, 403);
      assert.strictEqual(teacherWatchDenied.body.accessStatus, 'denied_expired');

      // Ledger & student evaluation reflect denied_expired state
      const ledgerView = await financeLedgerHelper.getStudentLedgers({
        courseId: courseId.toString(),
        search: 'meera.pwless@zeitnah.test',
      });
      assert.strictEqual(ledgerView.ledgers[0].feeAccessDenied, true);
      assert.strictEqual(ledgerView.ledgers[0].accessStatus, 'denied_expired');
      assert.strictEqual(ledgerView.ledgers[0].isEnrollmentExpired, true);

      const summaryView = await financeLedgerHelper.getStudentsFeeSummary({
        search: 'meera.pwless@zeitnah.test',
      });
      assert.strictEqual(summaryView.students[0].expiredCount, 1);
      assert.strictEqual(summaryView.students[0].isExpired, true);

      // Batch expiry sweep on a second expired paid student cuts access even with 0 pending balance
      const s2Id = new ObjectId();
      const l2Id = new ObjectId();
      await mockDb.collection(collection.STUDENTS_COLLECTION).insertOne({
        _id: s2Id,
        Name: 'Expired Paid Learner',
        email: 'expired.paid@zeitnah.test',
        Start_Date: new Date(Date.now() - 30 * 86400000),
        End_Date: pastDate,
        status: true,
        course: [
          {
            courseId: courseId.toString(),
            courseName: 'Pharmacovigilance Live',
            Start_Date: new Date(Date.now() - 30 * 86400000),
            End_Date: pastDate,
            feeAccessDenied: false,
            accessStatus: 'active',
          },
        ],
      });
      await mockDb.collection(collection.STUDENT_FEES_COLLECTION).insertOne({
        _id: l2Id,
        studentId: s2Id,
        courseId,
        studentName: 'Expired Paid Learner',
        studentEmail: 'expired.paid@zeitnah.test',
        courseName: 'Pharmacovigilance Live',
        currency: 'INR',
        courseFee: 4000,
        discount: 0,
        netFee: 4000,
        paidAmount: 4000,
        pendingAmount: 0,
        status: 'paid',
        feeAccessDenied: false,
        accessStatus: 'active',
        removedFromCourse: false,
        enrollmentEndDate: pastDate,
        payments: [],
      });

      const sweepRes = await financeLedgerHelper.runAutoDenyExpiredDeadlines();
      assert(sweepRes.expiredEnrollmentDeniedCount >= 1);
      assert(sweepRes.expiredEnrollmentLedgerIds.includes(l2Id.toString()));

      const l2After = await mockDb.collection(collection.STUDENT_FEES_COLLECTION).findOne({ _id: l2Id });
      assert.strictEqual(l2After.feeAccessDenied, true);
      assert.strictEqual(l2After.accessStatus, 'denied_expired');
      assert.match(l2After.feeAccessReason, /expired/i);

      const s2After = await mockDb.collection(collection.STUDENTS_COLLECTION).findOne({ _id: s2Id });
      assert.strictEqual(s2After.status, false);

      // Audit log captured finance.access.auto_expired
      const expiryAudits = await mockDb.collection(collection.AUDIT_LOG_COLLECTION).find({
        action: 'finance.access.auto_expired',
      }).toArray();
      assert(expiryAudits.length >= 2);

      // Extending End_Date via updateFinanceStudentEnrollment restores denied_expired access
      const nextYearStr = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
      await financeLedgerHelper.updateFinanceStudentEnrollment(
        createdStudent._id.toString(),
        {
          Start_Date: todayStr,
          End_Date: nextYearStr,
          note: 'Renewed course validity for 1 year',
        },
        { _id: finId, Email: 'enroll.officer@zeitnah.test' }
      );
      const restoredAccess = await financeLedgerHelper.canAccessCourseByFee({
        studentId: createdStudent._id.toString(),
        courseId: courseId.toString(),
      });
      assert.strictEqual(restoredAccess.allowed, true);
      assert.strictEqual(restoredAccess.accessStatus, 'active');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('bulkUpdateCourseStudentLedgers & POST /finance/courses/:courseId/students/bulk-update enforce validation, CSRF, capabilities, and accurate delta reconciliation', async () => {
    const courseId = new ObjectId();
    const otherCourseId = new ObjectId();
    const s1Id = new ObjectId();
    const s2Id = new ObjectId();
    const s3Id = new ObjectId();
    const l1Id = new ObjectId();
    const l2Id = new ObjectId();
    const l3Id = new ObjectId();
    const lOtherCourseId = new ObjectId();
    const lRemovedId = new ObjectId();

    const coursesCol = mockDb.collection(collection.COURSE_COLLECTION);
    const studentsCol = mockDb.collection(collection.STUDENTS_COLLECTION);
    const ledgerCol = mockDb.collection(collection.STUDENT_FEES_COLLECTION);

    for (const c of [
      { _id: courseId, name: 'BIM Coordination Batch', Total_Fees: 1000, price: 1000, currency: 'INR' },
      { _id: otherCourseId, name: 'Other Course', Total_Fees: 1000, price: 1000, currency: 'INR' },
    ]) {
      await coursesCol.insertOne(c);
    }

    for (const s of [
      { _id: s1Id, Name: 'Aditi', email: 'aditi@zeitnah.test', Paid_Amount: 200 },
      { _id: s2Id, Name: 'Bilal', email: 'bilal@zeitnah.test', Paid_Amount: 500 },
      { _id: s3Id, Name: 'Charu', email: 'charu@zeitnah.test', Paid_Amount: 800 },
    ]) {
      await studentsCol.insertOne(s);
    }

    for (const l of [
      {
        _id: l1Id,
        studentId: s1Id,
        courseId,
        studentName: 'Aditi',
        studentEmail: 'aditi@zeitnah.test',
        courseName: 'BIM Coordination Batch',
        currency: 'INR',
        courseFee: 1000,
        discount: 0,
        netFee: 1000,
        paidAmount: 200,
        pendingAmount: 800,
        status: 'partial',
        removedFromCourse: false,
        payments: [],
        discountHistory: [],
      },
      {
        _id: l2Id,
        studentId: s2Id,
        courseId,
        studentName: 'Bilal',
        studentEmail: 'bilal@zeitnah.test',
        courseName: 'BIM Coordination Batch',
        currency: 'INR',
        courseFee: 1000,
        discount: 100,
        netFee: 900,
        paidAmount: 500,
        pendingAmount: 400,
        status: 'partial',
        removedFromCourse: false,
        payments: [],
        discountHistory: [],
      },
      {
        _id: l3Id,
        studentId: s3Id,
        courseId,
        studentName: 'Charu',
        studentEmail: 'charu@zeitnah.test',
        courseName: 'BIM Coordination Batch',
        currency: 'INR',
        courseFee: 1000,
        discount: 0,
        netFee: 1000,
        paidAmount: 800,
        pendingAmount: 200,
        status: 'partial',
        removedFromCourse: false,
        payments: [],
        discountHistory: [],
      },
      {
        _id: lOtherCourseId,
        studentId: s1Id,
        courseId: otherCourseId,
        studentName: 'Aditi',
        courseName: 'Other Course',
        courseFee: 1000,
        discount: 0,
        netFee: 1000,
        paidAmount: 0,
        pendingAmount: 1000,
        status: 'pending',
        removedFromCourse: false,
      },
      {
        _id: lRemovedId,
        studentId: s2Id,
        courseId,
        studentName: 'Bilal',
        courseName: 'BIM Coordination Batch',
        courseFee: 1000,
        discount: 0,
        netFee: 1000,
        paidAmount: 0,
        pendingAmount: 1000,
        status: 'pending',
        removedFromCourse: true,
      },
    ]) {
      await ledgerCol.insertOne(l);
    }

    const actor = { _id: new ObjectId(), Name: 'Finance Officer', Email: 'fin@zeitnah.test' };

    // 1. Mandatory note & missing operation rejections
    await assert.rejects(
      () =>
        financeLedgerHelper.bulkUpdateCourseStudentLedgers(
          { courseId: courseId.toString(), ledgerIds: [l1Id.toString()], applyDiscount: false, applyPaidAmount: false, note: 'Valid' },
          actor
        ),
      /Select at least one bulk action/i
    );
    await assert.rejects(
      () =>
        financeLedgerHelper.bulkUpdateCourseStudentLedgers(
          { courseId: courseId.toString(), ledgerIds: [l1Id.toString()], applyDiscount: true, discount: 100, note: '   ' },
          actor
        ),
      /note or reason is required/i
    );

    // 2. Rejects cross-course or removed ledgers when none succeed
    await assert.rejects(
      () =>
        financeLedgerHelper.bulkUpdateCourseStudentLedgers(
          { courseId: courseId.toString(), ledgerIds: [lOtherCourseId.toString()], applyDiscount: true, discount: 100, note: 'Cross course check' },
          actor
        ),
      /does not belong to this course/i
    );
    await assert.rejects(
      () =>
        financeLedgerHelper.bulkUpdateCourseStudentLedgers(
          { courseId: courseId.toString(), ledgerIds: [lRemovedId.toString()], applyDiscount: true, discount: 100, note: 'Removed check' },
          actor
        ),
      /removed from this course/i
    );

    // 3. Bulk Discount Only on Aditi (l1)
    const discOnlyRes = await financeLedgerHelper.bulkUpdateCourseStudentLedgers(
      {
        courseId: courseId.toString(),
        ledgerIds: [l1Id.toString()],
        applyDiscount: true,
        discount: 100,
        note: 'Early-bird batch discount',
      },
      actor
    );
    assert.strictEqual(discOnlyRes.updatedCount, 1);
    const l1AfterDisc = await ledgerCol.findOne({ _id: l1Id });
    assert.strictEqual(l1AfterDisc.discount, 100);
    assert.strictEqual(l1AfterDisc.netFee, 900);
    assert.strictEqual(l1AfterDisc.pendingAmount, 700);
    assert.strictEqual(l1AfterDisc.status, 'partial');

    // 4. Bulk Set Paid Amount Only across Aditi (+300 increase), Bilal (no-change at 500), Charu (-300 downward adjustment)
    const paidOnlyRes = await financeLedgerHelper.bulkUpdateCourseStudentLedgers(
      {
        courseId: courseId.toString(),
        ledgerIds: [l1Id.toString(), l2Id.toString(), l3Id.toString()],
        applyPaidAmount: true,
        paidAmount: 500,
        method: 'upi',
        reference: 'BULK-UPI-500',
        note: 'Normalized batch installment target',
      },
      actor
    );
    assert.strictEqual(paidOnlyRes.updatedCount, 2);
    assert.strictEqual(paidOnlyRes.unchangedCount, 1);
    assert.strictEqual(paidOnlyRes.failedCount, 0);

    const l1AfterPaid = await ledgerCol.findOne({ _id: l1Id });
    assert.strictEqual(l1AfterPaid.paidAmount, 500);
    assert.strictEqual(l1AfterPaid.pendingAmount, 400);
    assert.strictEqual(l1AfterPaid.payments.length, 1);
    assert.strictEqual(l1AfterPaid.payments[0].amount, 300);

    const l2AfterPaid = await ledgerCol.findOne({ _id: l2Id });
    assert.strictEqual(l2AfterPaid.payments.length, 0); // Unchanged student receives no redundant entry

    const l3AfterPaid = await ledgerCol.findOne({ _id: l3Id });
    assert.strictEqual(l3AfterPaid.paidAmount, 500);
    assert.strictEqual(l3AfterPaid.pendingAmount, 500);
    assert.strictEqual(l3AfterPaid.payments.length, 1);
    assert.strictEqual(l3AfterPaid.payments[0].amount, -300);
    assert.strictEqual(l3AfterPaid.payments[0].adjustment, true);

    const s1Doc = await studentsCol.findOne({ _id: s1Id });
    const s3Doc = await studentsCol.findOne({ _id: s3Id });
    assert.strictEqual(s1Doc.Paid_Amount, 500);
    assert.strictEqual(s3Doc.Paid_Amount, 500);

    // 5. Combined Bulk Discount (400 => netFee 600) + Set Paid Amount (600 => paid in full), even when previous paid was 500, plus mixed invalid cross-course item
    const combinedRes = await financeLedgerHelper.bulkUpdateCourseStudentLedgers(
      {
        courseId: courseId.toString(),
        ledgerIds: [l1Id.toString(), lOtherCourseId.toString()],
        applyDiscount: true,
        discount: 400,
        applyPaidAmount: true,
        paidAmount: 600,
        method: 'bank_transfer',
        reference: 'BULK-SETTLE-600',
        note: 'Scholarship + final settlement',
      },
      actor
    );
    assert.strictEqual(combinedRes.updatedCount, 1);
    assert.strictEqual(combinedRes.failedCount, 1);
    const l1Settled = await ledgerCol.findOne({ _id: l1Id });
    assert.strictEqual(l1Settled.discount, 400);
    assert.strictEqual(l1Settled.netFee, 600);
    assert.strictEqual(l1Settled.paidAmount, 600);
    assert.strictEqual(l1Settled.pendingAmount, 0);
    assert.strictEqual(l1Settled.status, 'paid');

    // 6. Rejects paidAmount exceeding updated netFee (discount 500 => netFee 500, targetPaid 700 -> error)
    await assert.rejects(
      () =>
        financeLedgerHelper.bulkUpdateCourseStudentLedgers(
          {
            courseId: courseId.toString(),
            ledgerIds: [l2Id.toString()],
            applyDiscount: true,
            discount: 500,
            applyPaidAmount: true,
            paidAmount: 700,
            note: 'Invalid exceeds netFee',
          },
          actor
        ),
      /exceeds updated net fee/i
    );

    // 7. Route-level CSRF, capability, audit & HTML UI check
    await mockDb.collection(collection.FINANCE_TEAM_COLLECTION).insertOne({
      _id: actor._id,
      Name: 'Pricing Only',
      Email: 'pricing@zeitnah.test',
      role: 'finance_staff',
      capabilities: ['manage_course_pricing'],
      status: 'active',
    });
    const pricingOnlyApp = express();
    pricingOnlyApp.use(express.json());
    pricingOnlyApp.use((req, _res, next) => {
      req.session = {
        csrfToken: 'valid-csrf-token',
        financeloggedIn: true,
        finance: {
          _id: actor._id,
          Name: 'Pricing Only',
          Email: 'pricing@zeitnah.test',
          role: 'finance_staff',
          capabilities: ['manage_course_pricing'],
          status: 'active',
        },
      };
      next();
    });
    pricingOnlyApp.use('/finance', financeRouter);

    const server = await new Promise((resolve) => {
      const s = pricingOnlyApp.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const noCsrf = await requestJson(server, 'POST', `/finance/courses/${courseId}/students/bulk-update`, {
        body: { ledgerIds: [l2Id.toString()], applyDiscount: true, discount: 150, note: 'Test' },
      });
      assert.strictEqual(noCsrf.status, 403);

      // Pricing-only role cannot set paid amount (403)
      const noPayCap = await requestJson(server, 'POST', `/finance/courses/${courseId}/students/bulk-update`, {
        headers: { 'X-CSRF-Token': 'valid-csrf-token' },
        body: { ledgerIds: [l2Id.toString()], applyPaidAmount: true, paidAmount: 600, note: 'Needs record_payments' },
      });
      assert.strictEqual(noPayCap.status, 403);

      // Pricing-only role CAN apply bulk discount with valid CSRF + note & audit log
      const okDiscount = await requestJson(server, 'POST', `/finance/courses/${courseId}/students/bulk-update`, {
        headers: { 'X-CSRF-Token': 'valid-csrf-token' },
        body: { ledgerIds: [l2Id.toString()], applyDiscount: true, discount: 150, note: 'Route bulk discount' },
      });
      assert.strictEqual(okDiscount.status, 200);
      assert.strictEqual(okDiscount.body.success, true);
      assert.strictEqual(okDiscount.body.data.updatedCount, 1);

      const bulkAudits = await mockDb.collection(collection.AUDIT_LOG_COLLECTION).find({
        action: 'finance.students.bulk_billing_update',
      }).toArray();
      assert.strictEqual(bulkAudits.length, 1);
      assert.strictEqual(bulkAudits[0].metadata.note, 'Route bulk discount');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // 8. Verify students.hbs includes bulk selection controls & Zeitnah modal styling hooks
    const fs = require('fs');
    const path = require('path');
    const studentsTemplate = fs.readFileSync(
      path.join(__dirname, '../views/finance/students.hbs'),
      'utf8'
    );
    assert(studentsTemplate.includes('id="bulkCourseActionsBar"'));
    assert(studentsTemplate.includes('id="bulkSelectAllTableCheckbox"'));
    assert(studentsTemplate.includes('bulk-ledger-checkbox'));
    assert(studentsTemplate.includes('id="bulkBillingModal"'));
    assert(studentsTemplate.includes('students/bulk-update'));
  });

  test('syncStudentFeeLedgers reconciles drifted pendingAmount/status and templates enforce topbar/Record Pay/palette/login guards', async () => {
    const courseId = new ObjectId();
    const sFullDiscId = new ObjectId();
    const sStalePaidId = new ObjectId();

    await mockDb.collection(collection.COURSE_COLLECTION).insertOne({
      _id: courseId,
      name: 'QS Batch',
      price: 30000,
      Total_Fees: 30000,
      currency: 'INR',
    });

    const studentsCol = mockDb.collection(collection.STUDENTS_COLLECTION);
    await studentsCol.insertOne({
      _id: sFullDiscId,
      Name: 'App Store Reviewer',
      email: 'reviewer@zeitnah.test',
      Paid_Amount: 0,
      course: [{ courseId: courseId.toString(), courseName: 'QS Batch' }],
    });
    await studentsCol.insertOne({
      _id: sStalePaidId,
      Name: 'Stale Status Student',
      email: 'stale@zeitnah.test',
      Paid_Amount: 0,
      course: [{ courseId: courseId.toString(), courseName: 'QS Batch' }],
    });

    const ledgerCol = mockDb.collection(collection.STUDENT_FEES_COLLECTION);
    await ledgerCol.insertOne({
      _id: new ObjectId(),
      studentId: sFullDiscId,
      courseId,
      courseName: 'QS Batch',
      studentName: 'App Store Reviewer',
      studentEmail: 'reviewer@zeitnah.test',
      courseFee: 30000,
      discount: 30000,
      netFee: 0,
      paidAmount: 0,
      pendingAmount: 30000,
      status: 'paid',
      feeAccessDenied: true,
      accessStatus: 'denied_pending_fee',
      removedFromCourse: false,
    });
    await ledgerCol.insertOne({
      _id: new ObjectId(),
      studentId: sStalePaidId,
      courseId,
      courseName: 'QS Batch',
      studentName: 'Stale Status Student',
      studentEmail: 'stale@zeitnah.test',
      courseFee: 30000,
      discount: 0,
      netFee: 30000,
      paidAmount: 0,
      pendingAmount: 30000,
      status: 'paid',
      removedFromCourse: false,
    });

    await financeLedgerHelper.syncStudentFeeLedgers({ courseId: courseId.toString() });

    const healedDisc = await mockDb.collection(collection.STUDENT_FEES_COLLECTION).findOne({ studentId: sFullDiscId, courseId });
    assert.strictEqual(healedDisc.netFee, 0);
    assert.strictEqual(healedDisc.pendingAmount, 0);
    assert.strictEqual(healedDisc.status, 'paid');
    assert.strictEqual(healedDisc.feeAccessDenied, false);
    assert.strictEqual(healedDisc.accessStatus, 'active');

    const healedStale = await mockDb.collection(collection.STUDENT_FEES_COLLECTION).findOne({ studentId: sStalePaidId, courseId });
    assert.strictEqual(healedStale.netFee, 30000);
    assert.strictEqual(healedStale.pendingAmount, 30000);
    assert.strictEqual(healedStale.status, 'pending');

    // Template & CSS/JS regression guards
    const finHeader = fs.readFileSync(path.join(__dirname, '../views/partials/Finance-Header.hbs'), 'utf8');
    assert(finHeader.includes('z-index: 1030;'));
    assert(finHeader.includes('pointer-events: none;'));
    assert(finHeader.includes('pointer-events: auto;'));
    assert(finHeader.includes('profile-box-meta'));

    const loginView = fs.readFileSync(path.join(__dirname, '../views/admin/login.hbs'), 'utf8');
    assert(loginView.includes('function znTogglePwd()'));
    assert(!loginView.includes('funct n'));

    const layoutView = fs.readFileSync(path.join(__dirname, '../views/Layout/layout.hbs'), 'utf8');
    assert(layoutView.includes('--zn-navy: #12314c'));
    assert(layoutView.includes('--zn-mint: #9fd5b2'));
    assert(layoutView.includes('--zn-yellow: #f6ed4a'));
    assert(layoutView.includes('--zn-white: #ffffff'));
    assert(layoutView.includes('color-scheme: dark'));

    const studentsView = fs.readFileSync(path.join(__dirname, '../views/finance/students.hbs'), 'utf8');
    assert(!/else\}\}\s*<button[^>]*btn-record-payment/.test(studentsView));
    const recOccurrences = studentsView.match(/\{\{#if \(gt this\.pendingAmount 0\)\}\}[\s\S]{0,120}btn-record-payment/g) || [];
    assert.strictEqual(recOccurrences.length, 2);

    // Manage dropdown clipping, width & keyboard accessibility guards
    assert(layoutView.includes('.zn-fin-manage-dropdown'));
    assert(layoutView.includes('min-width: 215px'));
    assert(layoutView.includes('width: max-content'));
    assert(layoutView.includes('max-width: min(280px, 90vw)'));
    assert(layoutView.includes('white-space: nowrap'));
    assert(layoutView.includes('.zn-dropdown-open'));
    assert(layoutView.includes('.zn-fin-action-danger'));
    assert(studentsView.includes('aria-haspopup="menu"'));
    assert(studentsView.includes('role="menu"'));
    assert(studentsView.includes('role="menuitem"'));
    assert(studentsView.includes('closeAllManageMenus'));
  });

  test('runAutoCutExpiredEnrollments processes new expiries beyond 200 historical cut records', async () => {
    const courseId = new ObjectId();
    const studentsCol = mockDb.collection(collection.STUDENTS_COLLECTION);
    const ledgerCol = mockDb.collection(collection.STUDENT_FEES_COLLECTION);
    const pastDate = new Date(Date.now() - 10 * 86400000);

    for (let i = 0; i < 210; i++) {
      const oldId = new ObjectId();
      await studentsCol.insertOne({
        _id: oldId,
        Name: `Historical Expired ${i}`,
        email: `hist${i}@zeitnah.test`,
        End_Date: pastDate,
        status: false,
        course: [
          {
            courseId: courseId.toString(),
            courseName: 'Batch A',
            End_Date: pastDate,
            feeAccessDenied: true,
            accessStatus: 'denied_expired',
          },
        ],
      });
    }

    const newlyExpiredId = new ObjectId();
    await studentsCol.insertOne({
      _id: newlyExpiredId,
      Name: 'Newly Expired Student',
      email: 'newexp@zeitnah.test',
      End_Date: pastDate,
      status: true,
      course: [
        {
          courseId: courseId.toString(),
          courseName: 'Batch A',
          End_Date: pastDate,
          feeAccessDenied: false,
          accessStatus: 'active',
        },
      ],
    });
    await ledgerCol.insertOne({
      _id: new ObjectId(),
      studentId: newlyExpiredId,
      courseId,
      courseName: 'Batch A',
      studentName: 'Newly Expired Student',
      studentEmail: 'newexp@zeitnah.test',
      courseFee: 1000,
      discount: 0,
      netFee: 1000,
      paidAmount: 1000,
      pendingAmount: 0,
      status: 'paid',
      feeAccessDenied: false,
      accessStatus: 'active',
      removedFromCourse: false,
    });

    const cutRes = await financeLedgerHelper.runAutoCutExpiredEnrollments({ limit: 50 });
    assert.strictEqual(cutRes.deniedCount, 1);

    const updatedStudent = await studentsCol.findOne({ _id: newlyExpiredId });
    assert.strictEqual(updatedStudent.status, false);
    assert.strictEqual(updatedStudent.course[0].accessStatus, 'denied_expired');
    assert.strictEqual(updatedStudent.course[0].feeAccessDenied, true);
  });

  test('recordStudentPayment, updateStudentDiscount, bulkUpdateCourseStudentLedgers & syncStudentFeeLedgers auto-restore denied_pending_fee on both ledger and student enrollment', async () => {
    const courseId = new ObjectId();
    const coursesCol = mockDb.collection(collection.COURSE_COLLECTION);
    const studentsCol = mockDb.collection(collection.STUDENTS_COLLECTION);
    const ledgerCol = mockDb.collection(collection.STUDENT_FEES_COLLECTION);
    await coursesCol.insertOne({ _id: courseId, name: 'Civil Design', price: 1000, currency: 'INR' });

    const mkDeniedStudentAndLedger = async (emailSuffix, pending = 500, paid = 500, discount = 0) => {
      const sId = new ObjectId();
      const lId = new ObjectId();
      await studentsCol.insertOne({
        _id: sId,
        Name: `Student ${emailSuffix}`,
        email: `${emailSuffix}@zeitnah.test`,
        Paid_Amount: paid,
        course: [
          {
            courseId: courseId.toString(),
            courseName: 'Civil Design',
            feeAccessDenied: true,
            accessStatus: 'denied_pending_fee',
            feeAccessReason: 'Fee payment deadline expired',
          },
        ],
      });
      await ledgerCol.insertOne({
        _id: lId,
        studentId: sId,
        courseId,
        courseName: 'Civil Design',
        studentName: `Student ${emailSuffix}`,
        studentEmail: `${emailSuffix}@zeitnah.test`,
        courseFee: 1000,
        discount,
        netFee: 1000 - discount,
        paidAmount: paid,
        pendingAmount: pending,
        status: pending > 0 ? 'partial' : 'paid',
        feeAccessDenied: true,
        accessStatus: 'denied_pending_fee',
        feeAccessReason: 'Fee payment deadline expired',
        feeDeadline: new Date(Date.now() - 86400000),
        autoDenyOnDeadline: true,
        removedFromCourse: false,
        payments: [],
        accessHistory: [],
        discountHistory: [],
      });
      return { sId, lId };
    };

    // 1. Final payment via recordStudentPayment
    const p1 = await mkDeniedStudentAndLedger('pay');
    const payRes = await financeLedgerHelper.recordStudentPayment(
      p1.lId.toString(),
      { amount: 500, method: 'upi', note: 'Cleared final installment' },
      { _id: new ObjectId(), Name: 'Finance', Email: 'fin@zeitnah.test' }
    );
    assert.strictEqual(payRes.status, 'paid');
    assert.strictEqual(payRes.accessRestored, true);
    const p1Student = await studentsCol.findOne({ _id: p1.sId });
    assert.strictEqual(p1Student.course[0].feeAccessDenied, false);
    assert.strictEqual(p1Student.course[0].accessStatus, 'active');

    // 2. Full-balance waiver via updateStudentDiscount
    const p2 = await mkDeniedStudentAndLedger('disc');
    const discRes = await financeLedgerHelper.updateStudentDiscount(
      p2.lId.toString(),
      { discount: 500, note: 'Waived remaining balance' },
      { _id: new ObjectId(), Name: 'Finance', Email: 'fin@zeitnah.test' }
    );
    assert.strictEqual(discRes.status, 'paid');
    assert.strictEqual(discRes.accessRestored, true);
    const p2Student = await studentsCol.findOne({ _id: p2.sId });
    assert.strictEqual(p2Student.course[0].feeAccessDenied, false);
    assert.strictEqual(p2Student.course[0].accessStatus, 'active');

    // 3. Bulk Set Paid Amount via bulkUpdateCourseStudentLedgers
    const p3 = await mkDeniedStudentAndLedger('bulk');
    const bulkRes = await financeLedgerHelper.bulkUpdateCourseStudentLedgers({
      courseId: courseId.toString(),
      ledgerIds: [p3.lId.toString()],
      applyPaidAmount: true,
      paidAmount: 1000,
      method: 'bank_transfer',
      note: 'Bulk settlement verified',
      actor: { _id: new ObjectId(), Name: 'Finance', Email: 'fin@zeitnah.test' },
    });
    assert.strictEqual(bulkRes.updatedCount, 1);
    assert.strictEqual(bulkRes.updated[0].accessRestored, true);
    const p3Student = await studentsCol.findOne({ _id: p3.sId });
    assert.strictEqual(p3Student.course[0].feeAccessDenied, false);
    assert.strictEqual(p3Student.course[0].accessStatus, 'active');

    // 4. syncStudentFeeLedgers also clears students.course.$ hold on reconciliation
    const p4 = await mkDeniedStudentAndLedger('sync', 1000, 1000, 0);
    await financeLedgerHelper.syncStudentFeeLedgers({ courseId: courseId.toString() });
    const p4Student = await studentsCol.findOne({ _id: p4.sId });
    assert.strictEqual(p4Student.course[0].feeAccessDenied, false);
    assert.strictEqual(p4Student.course[0].accessStatus, 'active');
  });
});
