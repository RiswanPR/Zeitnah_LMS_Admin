'use strict';

const bcrypt = require('bcrypt');
const { ObjectId } = require('mongodb');
const db = require('../config/connection');
const collection = require('../config/collections');
const adminHelpers = require('./admin-helper');
const permissionsHelper = require('./permissions-helper');
const { escapeRegex } = require('./regex-helper');
const {
  MAX_UNPAGINATED_LIMIT,
  hasPaginationParams,
  normalizePagination,
  buildPaginationMeta,
} = require('./pagination-helper');
const logger = require('./logger');

const SALT_ROUNDS = 10;
const ALLOWED_STATUSES = new Set(['active', 'suspended']);
const ALLOWED_FINANCE_CAPABILITIES = new Set([
  ...permissionsHelper.FINANCE_CAPABILITIES,
  'view_audit_logs',
]);

const SENSITIVE_FINANCE_PROJECTION = {
  Password: 0,
  password: 0,
  otp: 0,
  otpHash: 0,
  otpExpires: 0,
  tokens: 0,
  refreshToken: 0,
  accessToken: 0,
  passwordResetToken: 0,
  passwordResetExpires: 0,
};

const normalizeCapabilities = (input, { fallbackToDefaults = true } = {}) => {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(',').map((s) => s.trim()).filter(Boolean)
      : [];

  const filtered = [...new Set(rawList.filter((cap) => ALLOWED_FINANCE_CAPABILITIES.has(cap)))];
  if (!filtered.length && fallbackToDefaults) {
    return [...permissionsHelper.FINANCE_CAPABILITIES];
  }
  return filtered;
};

const sanitizeFinanceMember = (member) => {
  if (!member || typeof member !== 'object') return null;
  const name = String(member.name || member.Name || '').trim();
  const email = String(member.email || member.Email || '').trim().toLowerCase();
  const role = String(member.role || 'finance_admin').toLowerCase();
  const status = member.status === 'suspended' || member.status === 'disabled' ? 'suspended' : 'active';
  const capabilities = Array.isArray(member.capabilities)
    ? [...member.capabilities]
    : permissionsHelper.getAdminCapabilities({ role });

  return {
    _id: member._id,
    name,
    Name: name,
    email,
    Email: email,
    phone: String(member.phone || member.Phone_Number || '').trim(),
    role,
    capabilities,
    status,
    isActive: status === 'active',
    createdAt: member.createdAt || null,
    updatedAt: member.updatedAt || null,
  };
};

const getFinanceTeam = async (options = {}) => {
  const opts = options && typeof options === 'object' ? options : {};
  const col = db.get().collection(collection.FINANCE_TEAM_COLLECTION);
  const query = {};

  if (opts.status && opts.status !== 'all') {
    const normalizedStatus = opts.status === 'disabled' ? 'suspended' : String(opts.status).toLowerCase();
    if (ALLOWED_STATUSES.has(normalizedStatus)) {
      query.status = normalizedStatus;
    }
  }

  const search = String(opts.search || '').trim();
  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    query.$or = [
      { name: regex },
      { Name: regex },
      { email: regex },
      { Email: regex },
      { phone: regex },
    ];
  }

  const paginated = hasPaginationParams(opts);
  let members;
  let pagination = null;

  if (paginated) {
    const { page, limit, skip } = normalizePagination(opts);
    const [docs, total] = await Promise.all([
      col
        .find(query, { projection: SENSITIVE_FINANCE_PROJECTION })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      col.countDocuments(query),
    ]);
    members = docs;
    pagination = buildPaginationMeta(page, limit, total);
  } else {
    members = await col
      .find(query, { projection: SENSITIVE_FINANCE_PROJECTION })
      .sort({ createdAt: -1 })
      .limit(MAX_UNPAGINATED_LIMIT)
      .toArray();
  }

  const [totalCount, activeCount, suspendedCount] = await Promise.all([
    col.countDocuments({}),
    col.countDocuments({ status: 'active' }),
    col.countDocuments({ status: { $in: ['suspended', 'disabled'] } }),
  ]);

  return {
    members: members.map(sanitizeFinanceMember),
    stats: {
      total: totalCount,
      active: activeCount,
      suspended: suspendedCount,
    },
    pagination,
  };
};

const getFinanceMemberById = async (id, { includeSecrets = false, throwOnError = false } = {}) => {
  try {
    if (!ObjectId.isValid(id)) return null;
    const opts = includeSecrets ? {} : { projection: SENSITIVE_FINANCE_PROJECTION };
    const doc = await db.get()
      .collection(collection.FINANCE_TEAM_COLLECTION)
      .findOne({ _id: new ObjectId(id) }, opts);
    return doc ? (includeSecrets ? doc : sanitizeFinanceMember(doc)) : null;
  } catch (err) {
    logger.error('getFinanceMemberById Error:', err.message);
    if (throwOnError) throw err;
    return null;
  }
};

const getFinanceMemberByEmail = async (email, { includeSecrets = false, throwOnError = false } = {}) => {
  try {
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!normalizedEmail) return null;
    const opts = includeSecrets ? {} : { projection: SENSITIVE_FINANCE_PROJECTION };
    const doc = await db.get()
      .collection(collection.FINANCE_TEAM_COLLECTION)
      .findOne(
        { $or: [{ email: normalizedEmail }, { Email: normalizedEmail }] },
        opts
      );
    return doc ? (includeSecrets ? doc : sanitizeFinanceMember(doc)) : null;
  } catch (err) {
    logger.error('getFinanceMemberByEmail Error:', err.message);
    if (throwOnError) throw err;
    return null;
  }
};

const createFinanceMember = async (data = {}, actor = null) => {
  const name = String(data.name || data.Name || '').trim();
  const email = String(data.email || data.Email || '').trim().toLowerCase();
  const password = String(data.password || data.Password || '');
  const phone = String(data.phone || data.Phone_Number || '').trim();
  const requestedRole = String(data.role || 'finance_admin').trim().toLowerCase();
  const role = ['finance_admin', 'finance'].includes(requestedRole) ? requestedRole : 'finance_admin';

  if (!name || name.length > 120) {
    throw new Error('A valid name (up to 120 characters) is required.');
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('A valid email address is required.');
  }
  if (!password || password.length < 8) {
    throw new Error('Password must be at least 8 characters long.');
  }

  const capabilities = normalizeCapabilities(data.capabilities, { fallbackToDefaults: true });
  const col = db.get().collection(collection.FINANCE_TEAM_COLLECTION);

  const existing = await col.findOne(
    { $or: [{ email }, { Email: email }] },
    { projection: { _id: 1 } }
  );
  if (existing) {
    throw new Error('A finance team member with this email already exists.');
  }

  const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);
  const now = new Date();

  const doc = {
    name,
    Name: name,
    email,
    Email: email,
    phone,
    password: hashedPassword,
    role,
    capabilities,
    status: 'active',
    createdBy: actor?._id && ObjectId.isValid(actor._id) ? new ObjectId(actor._id) : null,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const result = await col.insertOne(doc);
    return sanitizeFinanceMember({ ...doc, _id: result.insertedId });
  } catch (err) {
    if (err && err.code === 11000) {
      throw new Error('A finance team member with this email already exists.');
    }
    throw err;
  }
};

const updateFinanceMemberStatus = async (id, targetStatus, actor = null) => {
  if (!ObjectId.isValid(id)) {
    throw new Error('Invalid finance member identifier.');
  }

  const col = db.get().collection(collection.FINANCE_TEAM_COLLECTION);
  const existing = await col.findOne(
    { _id: new ObjectId(id) },
    { projection: SENSITIVE_FINANCE_PROJECTION }
  );
  if (!existing) {
    throw new Error('Finance team member not found.');
  }

  const currentStatus = existing.status === 'suspended' || existing.status === 'disabled' ? 'suspended' : 'active';
  let nextStatus;
  if (targetStatus === 'toggle' || !targetStatus) {
    nextStatus = currentStatus === 'active' ? 'suspended' : 'active';
  } else {
    const normalized = String(targetStatus).trim().toLowerCase();
    nextStatus = normalized === 'disabled' ? 'suspended' : normalized;
  }

  if (!ALLOWED_STATUSES.has(nextStatus)) {
    throw new Error('Status must be "active" or "suspended".');
  }

  if (actor?._id && String(actor._id) === String(id) && nextStatus !== 'active') {
    throw new Error('You cannot suspend your own finance account.');
  }

  await col.updateOne(
    { _id: new ObjectId(id) },
    {
      $set: {
        status: nextStatus,
        updatedBy: actor?._id && ObjectId.isValid(actor._id) ? new ObjectId(actor._id) : null,
        updatedAt: new Date(),
      },
    }
  );

  return sanitizeFinanceMember({ ...existing, status: nextStatus, updatedAt: new Date() });
};

const updateFinanceMemberCapabilities = async (id, capabilitiesInput, actor = null) => {
  if (!ObjectId.isValid(id)) {
    throw new Error('Invalid finance member identifier.');
  }

  const cleanCaps = normalizeCapabilities(capabilitiesInput, { fallbackToDefaults: false });
  if (!cleanCaps.length) {
    throw new Error('At least one valid finance capability must be selected.');
  }

  if (actor?._id && String(actor._id) === String(id) && !cleanCaps.includes('manage_finance_team')) {
    throw new Error('You cannot remove manage_finance_team from your own account.');
  }

  const col = db.get().collection(collection.FINANCE_TEAM_COLLECTION);
  const existing = await col.findOne(
    { _id: new ObjectId(id) },
    { projection: SENSITIVE_FINANCE_PROJECTION }
  );
  if (!existing) {
    throw new Error('Finance team member not found.');
  }

  await col.updateOne(
    { _id: new ObjectId(id) },
    {
      $set: {
        capabilities: cleanCaps,
        updatedBy: actor?._id && ObjectId.isValid(actor._id) ? new ObjectId(actor._id) : null,
        updatedAt: new Date(),
      },
    }
  );

  return sanitizeFinanceMember({ ...existing, capabilities: cleanCaps, updatedAt: new Date() });
};

const updateFinanceMemberDetails = async (id, data = {}, actor = null) => {
  if (!ObjectId.isValid(id)) {
    throw new Error('Invalid finance member identifier.');
  }

  const name = String(data.name || data.Name || '').trim();
  const email = String(data.email || data.Email || '').trim().toLowerCase();
  const phone = String(data.phone || data.Phone_Number || '').trim().slice(0, 30);
  const requestedRole = String(data.role || 'finance_admin').trim().toLowerCase();
  const role = ['finance_admin', 'finance'].includes(requestedRole) ? requestedRole : 'finance_admin';

  if (!name || name.length > 120) {
    throw new Error('A valid name (up to 120 characters) is required.');
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('A valid email address is required.');
  }

  const col = db.get().collection(collection.FINANCE_TEAM_COLLECTION);
  const mId = new ObjectId(id);
  const existing = await col.findOne(
    { _id: mId },
    { projection: SENSITIVE_FINANCE_PROJECTION }
  );
  if (!existing) {
    throw new Error('Finance team member not found.');
  }

  const duplicate = await col.findOne(
    { _id: { $ne: mId }, $or: [{ email }, { Email: email }] },
    { projection: { _id: 1 } }
  );
  if (duplicate) {
    throw new Error('A finance team member with this email already exists.');
  }

  let nextCapabilities = Array.isArray(existing.capabilities)
    ? [...existing.capabilities]
    : [...permissionsHelper.FINANCE_CAPABILITIES];

  if (data.capabilities !== undefined) {
    const cleanCaps = normalizeCapabilities(data.capabilities, { fallbackToDefaults: false });
    if (!cleanCaps.length) {
      throw new Error('At least one valid finance capability must be selected.');
    }
    if (actor?._id && String(actor._id) === String(id) && !cleanCaps.includes('manage_finance_team')) {
      throw new Error('You cannot remove manage_finance_team from your own account.');
    }
    nextCapabilities = cleanCaps;
  }

  const now = new Date();
  await col.updateOne(
    { _id: mId },
    {
      $set: {
        name,
        Name: name,
        email,
        Email: email,
        phone,
        role,
        capabilities: nextCapabilities,
        updatedBy: actor?._id && ObjectId.isValid(actor._id) ? new ObjectId(actor._id) : null,
        updatedAt: now,
      },
    }
  );

  return sanitizeFinanceMember({
    ...existing,
    name,
    Name: name,
    email,
    Email: email,
    phone,
    role,
    capabilities: nextCapabilities,
    updatedAt: now,
  });
};

const resetFinanceMemberPassword = async (id, newPassword, actor = null) => {
  if (!ObjectId.isValid(id)) {
    throw new Error('Invalid finance member identifier.');
  }

  const password = String(newPassword || '');
  if (!password || password.length < 8 || password.length > 128) {
    throw new Error('New password must be between 8 and 128 characters long.');
  }

  const col = db.get().collection(collection.FINANCE_TEAM_COLLECTION);
  const mId = new ObjectId(id);
  const existing = await col.findOne(
    { _id: mId },
    { projection: SENSITIVE_FINANCE_PROJECTION }
  );
  if (!existing) {
    throw new Error('Finance team member not found.');
  }

  const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);
  const now = new Date();
  await col.updateOne(
    { _id: mId },
    {
      $set: {
        password: hashedPassword,
        updatedBy: actor?._id && ObjectId.isValid(actor._id) ? new ObjectId(actor._id) : null,
        passwordUpdatedAt: now,
        updatedAt: now,
      },
      $unset: { Password: '' },
    }
  );

  return sanitizeFinanceMember({ ...existing, updatedAt: now });
};

const deleteFinanceMember = async (id, actor = null) => {
  if (!ObjectId.isValid(id)) {
    throw new Error('Invalid finance member identifier.');
  }
  if (actor?._id && String(actor._id) === String(id)) {
    throw new Error('You cannot remove your own finance account.');
  }

  const col = db.get().collection(collection.FINANCE_TEAM_COLLECTION);
  const mId = new ObjectId(id);
  const existing = await col.findOne(
    { _id: mId },
    { projection: SENSITIVE_FINANCE_PROJECTION }
  );
  if (!existing) {
    throw new Error('Finance team member not found.');
  }

  await col.deleteOne({ _id: mId });
  return sanitizeFinanceMember(existing);
};

const verifyFinancePassword = async (account, plainPassword) => {
  const hash = account?.password || account?.Password;
  if (!hash || !plainPassword) return false;
  try {
    return await bcrypt.compare(String(plainPassword), String(hash));
  } catch (err) {
    logger.error('verifyFinancePassword Error:', err.message);
    return false;
  }
};

/**
 * Resolve finance account by email for login:
 * Prefers dedicated FINANCE_TEAM_COLLECTION; falls back to ADMIN_COLLECTION only
 * if no finance_team account exists and the admin holds finance capabilities (e.g. superuser).
 */
const findAccountForAuthByEmail = async (email, { includeSecrets = true } = {}) => {
  const financeDoc = await getFinanceMemberByEmail(email, { includeSecrets, throwOnError: false });
  if (financeDoc) {
    return {
      ...financeDoc,
      sourceCollection: 'finance_team',
      status: financeDoc.status === 'suspended' || financeDoc.status === 'disabled' ? 'suspended' : 'active',
    };
  }

  const adminDoc = await adminHelpers.getAdminByEmail(email, { includeSecrets });
  if (adminDoc && permissionsHelper.hasFinanceAccess(adminDoc)) {
    return {
      ...adminDoc,
      sourceCollection: 'admin',
      status: adminDoc.status === 'disabled' || adminDoc.status === 'revoked' ? 'suspended' : 'active',
    };
  }

  return null;
};

/**
 * Revalidate active finance session account by ID:
 * Enforces status === 'active' and finance capability presence.
 */
const findAccountForAuthById = async (id, { throwOnError = true } = {}) => {
  if (!ObjectId.isValid(id)) return null;

  const financeDoc = await getFinanceMemberById(id, { includeSecrets: false, throwOnError });
  if (financeDoc) {
    return {
      ...financeDoc,
      sourceCollection: 'finance_team',
    };
  }

  const adminDoc = await adminHelpers.getAdminById(id, { includeSecrets: false, throwOnError });
  if (adminDoc && permissionsHelper.hasFinanceAccess(adminDoc)) {
    const safeAdmin = sanitizeFinanceMember({
      ...adminDoc,
      status: adminDoc.status === 'disabled' || adminDoc.status === 'revoked' ? 'suspended' : 'active',
    });
    return {
      ...safeAdmin,
      sourceCollection: 'admin',
    };
  }

  return null;
};

const FINANCE_AUDIT_ENTITY_TYPES = [
  'finance_auth',
  'finance_team',
  'course_pricing',
  'student_fee_ledger',
  'student_fee_summary',
  'finance_scheduler',
  'finance_report',
];

const FINANCE_AUDIT_ACTION_OPTIONS = [
  { value: 'finance.payment.', label: 'Payments & Settlements' },
  { value: 'finance.discount.', label: 'Discount Adjustments' },
  { value: 'finance.course_price.', label: 'Course Pricing' },
  { value: 'finance.course.deadline.', label: 'Bulk Course Deadlines' },
  { value: 'finance.deadline.', label: 'Ledger Deadlines & Checks' },
  { value: 'finance.reminder.', label: 'Fee Reminders' },
  { value: 'finance.access.', label: 'Course Access Enforcement' },
  { value: 'finance.student.remove_course', label: 'Course Removals' },
  { value: 'finance.report.', label: 'Report Exports' },
  { value: 'finance_team.', label: 'Finance Team Changes' },
  { value: 'finance.login.', label: 'Finance Logins' },
  { value: 'finance.logout', label: 'Finance Logouts' },
];

const FINANCE_AUDIT_ENTITY_OPTIONS = [
  { value: 'student_fee_ledger', label: 'Student Fee Ledger' },
  { value: 'student_fee_summary', label: 'Student Fee Summary' },
  { value: 'course_pricing', label: 'Course Pricing & Deadlines' },
  { value: 'finance_scheduler', label: 'Deadline Scheduler' },
  { value: 'finance_report', label: 'Finance Reports' },
  { value: 'finance_team', label: 'Finance Team' },
  { value: 'finance_auth', label: 'Finance Auth' },
];

const parseAuditFilterDate = (raw, { endOfDay = false } = {}) => {
  const value = String(raw || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const suffix = endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z';
  const parsed = new Date(`${value}${suffix}`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * Retrieve finance-scoped audit logs cleanly with filters, pagination, and safe field projection.
 */
const getFinanceAuditLogs = async (filters = {}) => {
  const database = db.get();
  const auditCol = database.collection(collection.AUDIT_LOG_COLLECTION);

  const search = String(filters.search || '').trim().slice(0, 120);
  const action = String(filters.action || 'all').trim();
  const entityType = String(filters.entityType || 'all').trim();
  const status = String(filters.status || 'all').trim().toLowerCase();
  const fromDateRaw = /^\d{4}-\d{2}-\d{2}$/.test(String(filters.fromDate || '').trim())
    ? String(filters.fromDate).trim()
    : '';
  const toDateRaw = /^\d{4}-\d{2}-\d{2}$/.test(String(filters.toDate || '').trim())
    ? String(filters.toDate).trim()
    : '';

  const scopeConditions = [
    {
      $or: [
        { action: { $in: [/^finance\./i, /^finance_team\./i] } },
        { entityType: { $in: FINANCE_AUDIT_ENTITY_TYPES } },
      ],
    },
  ];

  if (action && action !== 'all') {
    if (action.endsWith('.')) {
      scopeConditions.push({ action: new RegExp(`^${escapeRegex(action)}`, 'i') });
    } else {
      scopeConditions.push({ action });
    }
  }

  if (entityType && entityType !== 'all' && FINANCE_AUDIT_ENTITY_TYPES.includes(entityType)) {
    scopeConditions.push({ entityType });
  }

  if (status === 'success' || status === 'failed') {
    scopeConditions.push({ status });
  }

  const fromDate = parseAuditFilterDate(fromDateRaw, { endOfDay: false });
  const toDate = parseAuditFilterDate(toDateRaw, { endOfDay: true });
  if (fromDate || toDate) {
    const createdAtRange = {};
    if (fromDate) createdAtRange.$gte = fromDate;
    if (toDate) createdAtRange.$lte = toDate;
    scopeConditions.push({ createdAt: createdAtRange });
  }

  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    scopeConditions.push({
      $or: [
        { action: regex },
        { entityType: regex },
        { entityName: regex },
        { message: regex },
        { actorEmail: regex },
        { 'admin.name': regex },
        { 'admin.email': regex },
      ],
    });
  }

  const query = scopeConditions.length === 1 ? scopeConditions[0] : { $and: scopeConditions };

  const { page, limit, skip } = normalizePagination(
    { page: filters.page, limit: filters.limit },
    { defaultLimit: 25, maxLimit: 100 }
  );

  const [total, successCount, failedCount, docs] = await Promise.all([
    auditCol.countDocuments(query),
    auditCol.countDocuments({ $and: [query, { status: 'success' }] }),
    auditCol.countDocuments({ $and: [query, { status: 'failed' }] }),
    auditCol
      .find(query, {
        projection: {
          action: 1,
          entityType: 1,
          entityId: 1,
          entityName: 1,
          status: 1,
          message: 1,
          actorEmail: 1,
          'admin.name': 1,
          'admin.email': 1,
          'admin.role': 1,
          createdAt: 1,
        },
      })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
  ]);

  const logs = docs.map((doc) => ({
    _id: doc._id ? String(doc._id) : '',
    action: String(doc.action || ''),
    entityType: String(doc.entityType || ''),
    entityId: String(doc.entityId || ''),
    entityName: String(doc.entityName || ''),
    status: doc.status === 'failed' ? 'failed' : 'success',
    message: String(doc.message || ''),
    actorName: String(doc.admin?.name || 'System'),
    actorEmail: String(doc.admin?.email || doc.actorEmail || ''),
    actorRole: String(doc.admin?.role || 'finance'),
    createdAt: doc.createdAt || null,
  }));

  return {
    logs,
    summary: {
      total,
      successCount,
      failedCount,
    },
    filters: {
      search,
      action,
      entityType,
      status,
      fromDate: fromDateRaw,
      toDate: toDateRaw,
      limit,
    },
    pagination: buildPaginationMeta(page, limit, total),
    actionOptions: FINANCE_AUDIT_ACTION_OPTIONS,
    entityOptions: FINANCE_AUDIT_ENTITY_OPTIONS,
  };
};

module.exports = {
  ALLOWED_FINANCE_CAPABILITIES: [...ALLOWED_FINANCE_CAPABILITIES],
  SENSITIVE_FINANCE_PROJECTION,
  FINANCE_AUDIT_ENTITY_TYPES: [...FINANCE_AUDIT_ENTITY_TYPES],
  normalizeCapabilities,
  sanitizeFinanceMember,
  getFinanceTeam,
  getFinanceMemberById,
  getFinanceMemberByEmail,
  createFinanceMember,
  updateFinanceMemberStatus,
  updateFinanceMemberCapabilities,
  updateFinanceMemberDetails,
  resetFinanceMemberPassword,
  deleteFinanceMember,
  verifyFinancePassword,
  findAccountForAuthByEmail,
  findAccountForAuthById,
  getFinanceAuditLogs,
};
