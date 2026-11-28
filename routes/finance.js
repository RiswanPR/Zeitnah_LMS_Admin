'use strict';

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const logger = require('../Helpers/logger');
const financeHelper = require('../Helpers/finance-helper');
const financeLedgerHelper = require('../Helpers/finance-ledger-helper');
const financeScheduler = require('../Helpers/finance-scheduler-helper');
const permissionsHelper = require('../Helpers/permissions-helper');
const { requireCapability } = permissionsHelper;
const { regenerateSession, verifyFinanceLogin } = require('../middleware/auth');
const { verifyCsrf, rotateCsrfToken } = require('../middleware/csrf');
const { validateObjectIds } = require('../middleware/validation');
const { logAudit } = require('../middleware/audit');

const safeLogAudit = async (req, data = {}) => {
  try {
    await logAudit(req, data);
  } catch (auditErr) {
    logger.warn('Finance Audit Log Warning:', auditErr.message);
  }
};

const financeLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many login attempts. Please try again in 15 minutes.',
  skipSuccessfulRequests: true,
});

// Keep header/panel locals strictly scoped to Finance Portal on all /finance/* routes
router.use((req, res, next) => {
  const rawActor = req.session?.finance
    || (req.session?.adminloggedIn && req.session?.admin && permissionsHelper.hasFinanceAccess(req.session.admin)
      ? req.session.admin
      : null);
  const sessionFinance = rawActor
    ? financeHelper.sanitizeFinanceMember(rawActor)
    : null;
  res.locals.admins = false;
  res.locals.teacherPanel = false;
  res.locals.financePanel = true;
  res.locals.skipChartJs = true;
  res.locals.sessionFinance = sessionFinance;
  res.locals.isSuperuser = Boolean(sessionFinance && sessionFinance.role === 'superuser');
  res.locals.canManageFinanceTeam = permissionsHelper.hasCapability(sessionFinance, 'manage_finance_team');
  res.locals.canManageCoursePricing = permissionsHelper.hasCapability(sessionFinance, 'manage_course_pricing');
  res.locals.canRecordPayments = permissionsHelper.hasCapability(sessionFinance, 'record_payments');
  res.locals.canEnforceFeeAccess = permissionsHelper.hasCapability(sessionFinance, 'enforce_fee_access');
  res.locals.canViewFinanceReports = permissionsHelper.hasCapability(sessionFinance, 'view_finance_reports');
  res.locals.canViewAuditLogs = permissionsHelper.hasCapability(sessionFinance, 'view_audit_logs');
  next();
});

const buildStudentsRedirectUrl = (req, fallbackViewMode = 'course') => {
  const src = { ...(req.query || {}), ...(req.body || {}) };
  const viewMode = String(src.viewMode || fallbackViewMode || 'course').trim().toLowerCase() === 'all' ? 'all' : 'course';
  const params = new URLSearchParams();
  params.set('viewMode', viewMode);
  const search = String(src.search || '').trim();
  if (search) params.set('search', search);
  const courseId = String(src.courseId || '').trim();
  if (courseId && courseId !== 'all') params.set('courseId', courseId);
  const status = String(src.status || '').trim();
  if (status && status !== 'all') params.set('status', status);
  const access = String(src.access || '').trim();
  if (access && access !== 'all') params.set('access', access);
  const pageNum = Number(src.page);
  if (Number.isInteger(pageNum) && pageNum > 1) params.set('page', String(pageNum));
  return `/finance/students?${params.toString()}`;
};

// GET /finance/login -> unified /login page (or /finance if already authorized)
router.get('/login', (req, res) => {
  if (req.session?.financeloggedIn && req.session?.finance?._id) {
    return res.redirect('/finance');
  }
  if (
    req.session?.adminloggedIn &&
    req.session?.admin?._id &&
    permissionsHelper.hasFinanceAccess(req.session.admin)
  ) {
    return res.redirect('/finance');
  }
  return res.redirect('/login');
});

// POST /finance/login
router.post('/login', financeLoginLimiter, async (req, res) => {
  const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
  try {
    const email = String(req.body.Email || req.body.email || '').trim().toLowerCase();
    const password = String(req.body.Password || req.body.password || '');

    if (!email || !password) {
      if (isJson) {
        return res.status(400).json({ success: false, message: 'Email and password are required.' });
      }
      if (req.session) {
        req.session.loginErr = 'Email and password are required.';
      }
      return res.redirect('/login');
    }

    const account = await financeHelper.findAccountForAuthByEmail(email, { includeSecrets: true });
    const validPassword = await financeHelper.verifyFinancePassword(account, password);

    if (!account || !validPassword) {
      await safeLogAudit(req, {
        action: 'finance.login.failed',
        entityType: 'finance_auth',
        entityName: email,
        status: 'failed',
        message: 'Invalid finance portal login attempt',
      });
      if (isJson) {
        return res.status(401).json({ success: false, message: 'Invalid email or password.' });
      }
      if (req.session) {
        req.session.loginErr = 'Invalid email or password.';
      }
      return res.redirect('/login');
    }

    if (account.status !== 'active') {
      await safeLogAudit(req, {
        action: 'finance.login.blocked',
        entityType: 'finance_auth',
        entityId: account._id,
        entityName: account.email || account.Email,
        status: 'failed',
        message: 'Suspended finance account login attempt',
      });
      if (isJson) {
        return res.status(403).json({ success: false, message: 'Your finance account is suspended.' });
      }
      if (req.session) {
        req.session.loginErr = 'Your account is suspended. Please contact an administrator.';
      }
      return res.redirect('/login');
    }

    if (!permissionsHelper.hasFinanceAccess(account)) {
      await safeLogAudit(req, {
        action: 'finance.login.denied',
        entityType: 'finance_auth',
        entityId: account._id,
        entityName: account.email || account.Email,
        status: 'failed',
        message: 'Account lacks finance portal capabilities',
      });
      if (isJson) {
        return res.status(403).json({ success: false, message: 'Access denied: Insufficient finance permissions.' });
      }
      if (req.session) {
        req.session.loginErr = 'Access denied: Your account is not authorized for the Finance Portal.';
      }
      return res.redirect('/login');
    }

    await regenerateSession(req);
    const safeFinance = financeHelper.sanitizeFinanceMember(account);
    req.session.financeloggedIn = true;
    req.session.finance = safeFinance;
    rotateCsrfToken(req, res);

    await safeLogAudit(req, {
      action: 'finance.login.success',
      entityType: 'finance_auth',
      entityId: account._id,
      entityName: safeFinance.email,
      message: 'Finance user logged in',
    });

    if (isJson) {
      return res.json({ success: true, redirectUrl: '/finance' });
    }
    return res.redirect('/finance');
  } catch (err) {
    logger.error('Finance Login Error:', err.message);
    if (isJson) {
      return res.status(500).json({ success: false, message: 'Login failed. Please try again.' });
    }
    if (req.session) {
      req.session.loginErr = 'Login failed. Please try again.';
    }
    return res.redirect('/login');
  }
});

// POST /finance/logout
router.post('/logout', verifyCsrf, async (req, res) => {
  const actor = req.session?.finance;
  if (actor) {
    await safeLogAudit(req, {
      action: 'finance.logout',
      entityType: 'finance_auth',
      entityId: actor._id,
      entityName: actor.Email,
      message: 'Finance user logged out',
    });
  }

  const hasOtherPanelSession = Boolean(req.session?.adminloggedIn || req.session?.teacherloggedIn);
  if (hasOtherPanelSession) {
    req.session.financeloggedIn = false;
    delete req.session.finance;
    rotateCsrfToken(req, res);
    return res.redirect('/login');
  }

  if (req.session && typeof req.session.destroy === 'function') {
    return req.session.destroy((err) => {
      if (err) {
        logger.warn('Finance session destroy warning:', err.message);
      }
      res.clearCookie('zeitnah.sid');
      return res.redirect('/login');
    });
  }

  return res.redirect('/login');
});

// GET /finance — Finance Dashboard
router.get('/', verifyFinanceLogin, async (req, res) => {
  const financeUser = res.locals.sessionFinance;
  const capabilities = permissionsHelper.getAdminCapabilities(financeUser);

  let summary = {
    totalLedgers: 0,
    totalBilled: 0,
    totalCollected: 0,
    totalPending: 0,
    collectionRate: 0,
    paidCount: 0,
    partialCount: 0,
    pendingCount: 0,
    deniedCount: 0,
  };
  let courseSummary = {
    totalCourses: 0,
    totalEnrolled: 0,
    totalCollected: 0,
    totalPending: 0,
  };

  try {
    const [reportData, coursesData] = await Promise.all([
      financeLedgerHelper.getFinanceReport({}),
      financeLedgerHelper.getCoursesWithPricing(),
    ]);
    summary = reportData.summary;
    courseSummary = coursesData.summary;
  } catch (err) {
    logger.warn('Finance Dashboard Summary Warning:', err.message);
  }

  return res.render('finance/dashboard', {
    financePanel: true,
    admins: false,
    teacherPanel: false,
    currentPage: 'dashboard',
    breadcrumb: [{ label: 'Finance Portal' }, { label: 'Dashboard' }],
    financeUser,
    capabilities,
    summary,
    courseSummary,
  });
});

// GET /finance/courses — Course Pricing & Fee Overview
router.get(
  '/courses',
  verifyFinanceLogin,
  requireCapability(['manage_course_pricing', 'view_finance_reports']),
  async (req, res) => {
    try {
      const data = await financeLedgerHelper.getCoursesWithPricing();
      const flashErr = req.session?.financeCoursesErr || null;
      const flashSuccess = req.session?.financeCoursesSuccess || null;
      if (req.session) {
        req.session.financeCoursesErr = null;
        req.session.financeCoursesSuccess = null;
      }

      return res.render('finance/courses', {
        financePanel: true,
        admins: false,
        teacherPanel: false,
        currentPage: 'courses',
        breadcrumb: [{ label: 'Finance Portal', url: '/finance' }, { label: 'Course Pricing' }],
        courses: data.courses,
        summary: data.summary,
        flashErr,
        flashSuccess,
      });
    } catch (err) {
      logger.error('Finance Courses Pricing Error:', err.message);
      return res.status(500).render('error', { message: 'Unable to load course pricing.' });
    }
  }
);

// POST /finance/courses/:id/price — Update Course Price / Fee
router.post(
  '/courses/:id/price',
  verifyFinanceLogin,
  requireCapability('manage_course_pricing'),
  validateObjectIds(['id']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const result = await financeLedgerHelper.updateCoursePrice(req.params.id, req.body, actor);

      await safeLogAudit(req, {
        action: 'finance.course_price.update',
        entityType: 'course_pricing',
        entityId: result.courseId,
        entityName: result.courseName,
        message: `Updated price for "${result.courseName}" (${result.previousPrice} -> ${result.newPrice} ${result.currency})`,
        metadata: {
          previousPrice: result.previousPrice,
          newPrice: result.newPrice,
          currency: result.currency,
          feeNotes: result.feeNotes,
        },
      });

      if (isJson) {
        return res.json({ success: true, data: result, message: 'Course price updated successfully.' });
      }
      if (req.session) {
        req.session.financeCoursesSuccess = `Updated "${result.courseName}" price to ${result.newPrice} ${result.currency}.`;
      }
      return res.redirect('/finance/courses');
    } catch (err) {
      logger.error('Update Course Price Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      if (req.session) {
        req.session.financeCoursesErr = err.message || 'Failed to update course price.';
      }
      return res.redirect('/finance/courses');
    }
  }
);

// POST /finance/courses/:courseId/deadline — Bulk Set or Clear Course Fee Deadlines
router.post(
  '/courses/:courseId/deadline',
  verifyFinanceLogin,
  requireCapability('enforce_fee_access'),
  validateObjectIds(['courseId']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const result = await financeLedgerHelper.setCourseFeeDeadlines(
        {
          courseId: req.params.courseId,
          feeDeadline: req.body.feeDeadline ?? req.body.deadline ?? '',
          autoDenyOnDeadline: req.body.autoDenyOnDeadline,
          note: req.body.note ?? req.body.reason ?? '',
        },
        actor
      );

      const actionDesc = result.feeDeadline
        ? `Set fee deadline for "${result.courseName}" to ${new Date(result.feeDeadline).toISOString().slice(0, 10)} (auto-deny: ${result.autoDenyOnDeadline}) across ${result.modifiedCount} unpaid ledger(s)`
        : `Cleared fee deadline for "${result.courseName}" (${result.modifiedCount} ledger(s) updated)`;

      await safeLogAudit(req, {
        action: 'finance.course.deadline.update',
        entityType: 'course_pricing',
        entityId: result.courseId,
        entityName: result.courseName,
        message: actionDesc,
        metadata: {
          courseId: result.courseId,
          feeDeadline: result.feeDeadline,
          autoDenyOnDeadline: result.autoDenyOnDeadline,
          matchedCount: result.matchedCount,
          modifiedCount: result.modifiedCount,
          note: result.note,
        },
      });

      const msg = result.feeDeadline
        ? `Updated course fee deadline for "${result.courseName}" (${result.modifiedCount} unpaid ledger(s) updated).`
        : `Cleared course fee deadline for "${result.courseName}" (${result.modifiedCount} ledger(s) updated).`;

      if (isJson) {
        return res.json({ success: true, data: result, message: msg });
      }
      if (req.session) {
        req.session.financeCoursesSuccess = msg;
      }
      return res.redirect('/finance/courses');
    } catch (err) {
      logger.error('Set Course Fee Deadline Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      if (req.session) {
        req.session.financeCoursesErr = err.message || 'Failed to update course fee deadline.';
      }
      return res.redirect('/finance/courses');
    }
  }
);

// Shared renderer for /finance/students and /finance/courses/:courseId/students
const renderFinanceStudentsView = async (req, res, { forcedCourseId = null, forcedViewMode = null } = {}) => {
  try {
    const search = String(req.query.search || '').trim();
    const courseId = String(forcedCourseId || req.query.courseId || 'all').trim();
    const status = String(req.query.status || 'all').trim();
    const access = String(req.query.access || 'all').trim();
    const rawViewMode = forcedViewMode || req.query.viewMode || 'course';
    const viewMode = String(rawViewMode).trim().toLowerCase() === 'all' ? 'all' : 'course';
    const page = req.query.page || 1;
    const limit = req.query.limit || 25;

    const [studentViewData, coursesData] = await Promise.all([
      viewMode === 'all'
        ? financeLedgerHelper.getStudentsFeeSummary({ search, courseId, status, access, page, limit })
        : financeLedgerHelper.getStudentLedgers({ search, courseId, status, access, page, limit }),
      financeLedgerHelper.getCoursesWithPricing(),
    ]);

    const selectedCourse = courseId && courseId !== 'all'
      ? (coursesData.courses || []).find((c) => String(c._id) === String(courseId)) || null
      : null;

    const flashErr = req.session?.financeStudentsErr || null;
    const flashSuccess = req.session?.financeStudentsSuccess || null;
    if (req.session) {
      req.session.financeStudentsErr = null;
      req.session.financeStudentsSuccess = null;
    }

    const uiCapabilities = {
      canRecordPayments: Boolean(res.locals.canRecordPayments || res.locals.isSuperuser),
      canManageCoursePricing: Boolean(res.locals.canManageCoursePricing || res.locals.isSuperuser),
      canEnforceFeeAccess: Boolean(res.locals.canEnforceFeeAccess || res.locals.isSuperuser),
    };

    const breadcrumb = selectedCourse
      ? [
        { label: 'Finance Portal', url: '/finance' },
        { label: 'Course Pricing', url: '/finance/courses' },
        { label: `${selectedCourse.name} — Students` },
      ]
      : [
        { label: 'Finance Portal', url: '/finance' },
        { label: viewMode === 'all' ? 'All Students' : 'Course Students' },
      ];

    return res.render('finance/students', {
      financePanel: true,
      admins: false,
      teacherPanel: false,
      currentPage: 'students',
      breadcrumb,
      viewMode,
      isAllView: viewMode === 'all',
      isCourseView: viewMode !== 'all',
      selectedCourse,
      ledgers: viewMode === 'course' ? (studentViewData.ledgers || []) : [],
      students: viewMode === 'all' ? (studentViewData.students || []) : [],
      stats: studentViewData.stats,
      pagination: studentViewData.pagination,
      courses: coursesData.courses,
      filters: { search, courseId, status, access, viewMode },
      uiCapabilities,
      paymentMethods: financeLedgerHelper.ALLOWED_PAYMENT_METHODS,
      flashErr,
      flashSuccess,
    });
  } catch (err) {
    logger.error('Finance Student Ledgers Error:', err.message);
    return res.status(500).render('error', { message: 'Unable to load student fee ledgers.' });
  }
};

// GET /finance/students — Student Course Fee Ledgers (course-wise or all-students directory view)
router.get(
  '/students',
  verifyFinanceLogin,
  requireCapability(['record_payments', 'manage_course_pricing', 'enforce_fee_access', 'view_finance_reports']),
  (req, res) => renderFinanceStudentsView(req, res)
);

// GET /finance/courses/:courseId/students — Course-scoped Student Ledgers view
router.get(
  '/courses/:courseId/students',
  verifyFinanceLogin,
  requireCapability(['record_payments', 'manage_course_pricing', 'enforce_fee_access', 'view_finance_reports']),
  validateObjectIds(['courseId']),
  (req, res) => renderFinanceStudentsView(req, res, {
    forcedCourseId: req.params.courseId,
    forcedViewMode: req.query.viewMode === 'all' ? 'all' : 'course',
  })
);

// POST /finance/students/add — Add a new student or enroll existing student in one or multiple courses
router.post(
  '/students/add',
  verifyFinanceLogin,
  requireCapability(['record_payments', 'manage_course_pricing']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const { Password, password, ...safePayload } = req.body || {};
      const result = await financeLedgerHelper.createOrEnrollFinanceStudent(safePayload, actor);

      const courseSummaryLabel = result.enrolledCount > 1
        ? `${result.enrolledCount} courses (${result.courseName})`
        : result.courseName;
      const msg = result.isNewStudent
          ? `Added ${result.studentName} and enrolled in ${courseSummaryLabel}.`
          : (result.reactivated
          ?`Re-enrolled ${result.studentName} in ${courseSummaryLabel}.`
          : `Enrolled ${result.studentName} in ${courseSummaryLabel}.`);

      await safeLogAudit(req, {
        actor,
        action: 'finance.student.add',
  entityType: 'student_fee_ledger',
  entityId: result.ledgerId,
  entityName: result.studentEmail || result.studentName,
  message: msg,
  metadata: {
    studentId: result.studentId,
    studentName: result.studentName,
    studentEmail: result.studentEmail,
    courseId: result.courseId,
    courseName: result.courseName,
    enrolledCount: result.enrolledCount || 1,
    enrollments: result.enrollments || [],
    isNewStudent: result.isNewStudent,
    reactivated: result.reactivated,
    courseFee: result.courseFee,
    discount: result.discount,
    netFee: result.netFee,
    paidAmount: result.paidAmount,
    pendingAmount: result.pendingAmount,
    totalPaidAcrossCourses: result.totalPaidAcrossCourses,
    startDate: result.startDate,
    endDate: result.endDate,
    note: result.note,
  },
});

if (isJson) {
  return res.json({ success: true, message: msg, data: result });
}
if (req.session) {
  req.session.financeStudentsSuccess = msg;
}
return res.redirect(buildStudentsRedirectUrl(req));
    } catch (err) {
  logger.error('Finance Add/Enroll Student Error:', err.message);
  if (isJson) {
    return res.status(400).json({ success: false, message: err.message });
  }
  if (req.session) {
    req.session.financeStudentsErr = err.message || 'Unable to add or enroll student.';
  }
  return res.redirect(buildStudentsRedirectUrl(req));
}
  }
);

// POST /finance/students/student/:studentId/update — Manage student contact & enrollment window
router.post(
  '/students/student/:studentId/update',
  verifyFinanceLogin,
  requireCapability(['record_payments', 'manage_course_pricing', 'enforce_fee_access']),
  validateObjectIds(['studentId']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const result = await financeLedgerHelper.updateFinanceStudentEnrollment(
        req.params.studentId,
        req.body,
        actor
      );
      const msg = `Updated student profile for ${result.studentName}.`;

      await safeLogAudit(req, {
        actor,
        action: 'finance.student.update',
        entityType: 'student',
        entityId: result.studentId,
        entityName: result.studentEmail || result.studentName,
        message: msg,
        metadata: {
          studentName: result.studentName,
          studentPhone: result.studentPhone,
          duration: result.duration,
          updatedLedgersCount: result.updatedLedgersCount,
          note: result.note,
        },
      });

      if (isJson) {
        return res.json({ success: true, message: msg, data: result });
      }
      if (req.session) {
        req.session.financeStudentsSuccess = msg;
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'all'));
    } catch (err) {
      logger.error('Finance Update Student Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      if (req.session) {
        req.session.financeStudentsErr = err.message || 'Unable to update student details.';
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'all'));
    }
  }
);

// POST /finance/courses/:courseId/students/bulk-update — Bulk Discount & Set Paid Amount for selected course ledgers
router.post(
  '/courses/:courseId/students/bulk-update',
  verifyFinanceLogin,
  requireCapability(['manage_course_pricing', 'record_payments']),
  validateObjectIds(['courseId']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const body = req.body || {};
      const wantsDiscount =
        body.applyDiscount === true || body.applyDiscount === 'true' || body.applyDiscount === '1' || body.applyDiscount === 1;
      const wantsPaidAmount =
        body.applyPaidAmount === true || body.applyPaidAmount === 'true' || body.applyPaidAmount === '1' || body.applyPaidAmount === 1;

      const isSuperuser = Boolean(res.locals.isSuperuser);
      const canRecordPayments = Boolean(res.locals.canRecordPayments || isSuperuser);
      const canManageDiscount = Boolean(res.locals.canManageCoursePricing || res.locals.canRecordPayments || isSuperuser);

      if (wantsPaidAmount && !canRecordPayments) {
        const permErr = new Error('Forbidden: record_payments capability is required to set paid amounts.');
        permErr.statusCode = 403;
        throw permErr;
      }
      if (wantsDiscount && !canManageDiscount) {
        const permErr = new Error('Forbidden: manage_course_pricing or record_payments capability is required to adjust discounts.');
        permErr.statusCode = 403;
        throw permErr;
      }

      const result = await financeLedgerHelper.bulkUpdateCourseStudentLedgers(
        {
          courseId: req.params.courseId,
          ledgerIds: body.ledgerIds,
          applyDiscount: wantsDiscount,
          discount: body.discount,
          applyPaidAmount: wantsPaidAmount,
          paidAmount: body.paidAmount,
          method: body.method,
          reference: body.reference,
          note: body.note,
          reason: body.reason,
        },
        actor
      );

      await safeLogAudit(req, {
        action: 'finance.students.bulk_billing_update',
        entityType: 'course_fee_bulk',
        entityId: result.courseId,
        entityName: result.courseName,
        message: `Bulk updated ${result.updatedCount} ledger(s) in "${result.courseName}" (${result.unchangedCount} unchanged, ${result.failedCount} failed)`,
        metadata: {
          courseId: result.courseId,
          ledgerIds: body.ledgerIds,
          applyDiscount: result.applyDiscount,
          discount: result.discount,
          applyPaidAmount: result.applyPaidAmount,
          paidAmount: result.paidAmount,
          method: result.method,
          reference: result.reference,
          note: result.note,
          updatedCount: result.updatedCount,
          unchangedCount: result.unchangedCount,
          failedCount: result.failedCount,
        },
      });

      const msg = `Updated ${result.updatedCount} student(s) in "${result.courseName}"${result.unchangedCount ? ` (${result.unchangedCount} unchanged)` : ''}${result.failedCount ? ` (${result.failedCount} skipped/failed)` : ''}.`;
      if (isJson) {
        return res.json({ success: true, data: result, message: msg });
      }
      if (req.session) {
        req.session.financeStudentsSuccess = msg;
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    } catch (err) {
      logger.error('Bulk Course Student Billing Update Error:', err.message);
      const status = err.statusCode === 403 ? 403 : 400;
      if (isJson) {
        return res.status(status).json({
          success: false,
          message: err.message,
          failed: Array.isArray(err.failed) ? err.failed : undefined,
        });
      }
      if (req.session) {
        req.session.financeStudentsErr = err.message || 'Failed to execute bulk billing update.';
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    }
  }
);

// POST /finance/students/:ledgerId/pay — Atomic Payment Recording
router.post(
  '/students/:ledgerId/pay',
  verifyFinanceLogin,
  requireCapability('record_payments'),
  validateObjectIds(['ledgerId']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const result = await financeLedgerHelper.recordStudentPayment(req.params.ledgerId, req.body, actor);

      await safeLogAudit(req, {
        action: 'finance.payment.record',
        entityType: 'student_fee_ledger',
        entityId: result.ledgerId,
        entityName: result.studentEmail || result.studentName,
        message: `Recorded ${result.payment.amount} (${result.payment.method}) for "${result.courseName}". Pending: ${result.pendingAmount}`,
        metadata: {
          studentId: result.studentId,
          courseId: result.courseId,
          amount: result.payment.amount,
          method: result.payment.method,
          reference: result.payment.reference,
          note: result.payment.note,
          paidAmount: result.paidAmount,
          pendingAmount: result.pendingAmount,
          status: result.status,
        },
      });

      if (isJson) {
        return res.json({ success: true, data: result, message: 'Payment recorded successfully.' });
      }
      if (req.session) {
        req.session.financeStudentsSuccess = `Recorded payment of ${result.payment.amount} for ${result.studentName}.`;
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    } catch (err) {
      logger.error('Record Finance Payment Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      if (req.session) {
        req.session.financeStudentsErr = err.message || 'Failed to record payment.';
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    }
  }
);

// POST /finance/students/:ledgerId/pay-full — Settle Remaining Ledger Balance in Full
router.post(
  '/students/:ledgerId/pay-full',
  verifyFinanceLogin,
  requireCapability('record_payments'),
  validateObjectIds(['ledgerId']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const result = await financeLedgerHelper.markLedgerPaidInFull(req.params.ledgerId, req.body, actor);

      await safeLogAudit(req, {
        action: 'finance.payment.full_ledger',
        entityType: 'student_fee_ledger',
        entityId: result.ledgerId,
        entityName: result.studentEmail || result.studentName,
        message: result.alreadyPaid
          ? `Ledger for "${result.courseName}" was already paid in full`
          : `Settled remaining ${result.settledAmount} (${result.payment?.method || 'full_settlement'}) for "${result.courseName}"`,
        metadata: {
          studentId: result.studentId,
          courseId: result.courseId,
          settledAmount: result.settledAmount,
          accessRestored: result.accessRestored,
          alreadyPaid: result.alreadyPaid,
          status: result.status,
          note: result.note,
        },
      });

      const msg = result.alreadyPaid
        ? `${result.studentName} (${result.courseName}) is already settled.`
        : `Settled ${result.settledAmount} for ${result.studentName} (${result.courseName}).`;

      if (isJson) {
        return res.json({ success: true, data: result, message: msg });
      }
      if (req.session) {
        req.session.financeStudentsSuccess = msg;
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    } catch (err) {
      logger.error('Mark Ledger Paid In Full Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      if (req.session) {
        req.session.financeStudentsErr = err.message || 'Failed to mark ledger paid in full.';
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    }
  }
);

// POST /finance/students/student/:studentId/pay-all — Settle All Pending Course Fees for Student
router.post(
  '/students/student/:studentId/pay-all',
  verifyFinanceLogin,
  requireCapability('record_payments'),
  validateObjectIds(['studentId']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const result = await financeLedgerHelper.markStudentAllFeesPaid(req.params.studentId, req.body, actor);

      await safeLogAudit(req, {
        action: 'finance.payment.all_student_fees',
        entityType: 'student_fee_summary',
        entityId: result.studentId,
        entityName: result.studentEmail || result.studentName,
        message: result.alreadyAllPaid
          ? `All course fees for ${result.studentName} were already paid`
          : `Settled ${result.totalSettledAmount} across ${result.settledCount} course ledger(s) for ${result.studentName}`,
        metadata: {
          studentId: result.studentId,
          settledCount: result.settledCount,
          skippedCount: result.skippedCount,
          totalSettledAmount: result.totalSettledAmount,
          accessRestoredCount: result.accessRestoredCount,
          method: result.method,
          reference: result.reference,
          note: result.note,
        },
      });

      const msg = result.alreadyAllPaid
        ? `All course fees for ${result.studentName} are already paid.`
        : `Settled ${result.totalSettledAmount} across ${result.settledCount} course(s) for ${result.studentName}.`;

      if (isJson) {
        return res.json({ success: true, data: result, message: msg });
      }
      if (req.session) {
        req.session.financeStudentsSuccess = msg;
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'all'));
    } catch (err) {
      logger.error('Mark Student All Fees Paid Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      if (req.session) {
        req.session.financeStudentsErr = err.message || 'Failed to settle all student fees.';
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'all'));
    }
  }
);

// POST /finance/students/:ledgerId/discount — Safe Discount / Fee Adjustment
router.post(
  '/students/:ledgerId/discount',
  verifyFinanceLogin,
  requireCapability(['manage_course_pricing', 'record_payments']),
  validateObjectIds(['ledgerId']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const result = await financeLedgerHelper.updateStudentDiscount(req.params.ledgerId, req.body, actor);

      await safeLogAudit(req, {
        action: 'finance.discount.update',
        entityType: 'student_fee_ledger',
        entityId: result.ledgerId,
        entityName: result.studentEmail || result.studentName,
        message: `Updated discount on "${result.courseName}" (${result.previousDiscount} -> ${result.discount}). Net: ${result.netFee}, Pending: ${result.pendingAmount}`,
        metadata: {
          previousDiscount: result.previousDiscount,
          discount: result.discount,
          netFee: result.netFee,
          paidAmount: result.paidAmount,
          pendingAmount: result.pendingAmount,
          status: result.status,
          note: result.note,
        },
      });

      if (isJson) {
        return res.json({ success: true, data: result, message: 'Discount updated successfully.' });
      }
      if (req.session) {
        req.session.financeStudentsSuccess = `Updated discount for ${result.studentName}.`;
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    } catch (err) {
      logger.error('Update Finance Discount Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      if (req.session) {
        req.session.financeStudentsErr = err.message || 'Failed to update discount.';
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    }
  }
);

// POST /finance/students/:ledgerId/access — Deny or Restore Course Access for Pending Fees
router.post(
  '/students/:ledgerId/access',
  verifyFinanceLogin,
  requireCapability('enforce_fee_access'),
  validateObjectIds(['ledgerId']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const denied = req.body.denied !== undefined
        ? req.body.denied
        : (req.body.action === 'deny' || req.body.action === 'denied');
      const result = await financeLedgerHelper.setCourseFeeAccess(
        req.params.ledgerId,
        { denied, reason: req.body.reason ?? req.body.note ?? '' },
        actor
      );

      await safeLogAudit(req, {
        action: result.feeAccessDenied ? 'finance.access.deny' : 'finance.access.restore',
        entityType: 'student_fee_ledger',
        entityId: result.ledgerId,
        entityName: result.studentEmail || result.studentName,
        message: result.feeAccessDenied
          ? `Denied course access on "${result.courseName}" (${result.actionReason})`
          : `Restored course access on "${result.courseName}" (${result.actionReason})`,
        metadata: {
          studentId: result.studentId,
          courseId: result.courseId,
          feeAccessDenied: result.feeAccessDenied,
          accessStatus: result.accessStatus,
          reason: result.actionReason,
          pendingAmount: result.pendingAmount,
        },
      });

      if (isJson) {
        return res.json({
          success: true,
          data: result,
          message: result.feeAccessDenied ? 'Course access denied.' : 'Course access restored.',
        });
      }
      if (req.session) {
        req.session.financeStudentsSuccess = result.feeAccessDenied
          ? `Denied course access for ${result.studentName}.`
          : `Restored course access for ${result.studentName}.`;
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    } catch (err) {
      logger.error('Update Fee Access Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      if (req.session) {
        req.session.financeStudentsErr = err.message || 'Failed to update course access.';
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    }
  }
);

// POST /finance/students/:ledgerId/remove-course — Remove Student from Course with Mandatory Reason
router.post(
  '/students/:ledgerId/remove-course',
  verifyFinanceLogin,
  requireCapability('enforce_fee_access'),
  validateObjectIds(['ledgerId']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const reason = String(req.body.reason ?? req.body.note ?? '').trim();
      if (reason.length < 10) {
        throw new Error('A written reason of at least 10 characters is required to remove a student from a course.');
      }

      const result = await financeLedgerHelper.removeStudentFromCourseByLedger(
        req.params.ledgerId,
        { reason },
        actor
      );

      await safeLogAudit(req, {
        action: 'finance.student.remove_course',
        entityType: 'student_fee_ledger',
        entityId: result.ledgerId,
        entityName: result.studentEmail || result.studentName,
        message: `Removed ${result.studentName} from "${result.courseName}" (${result.removalReason})`,
        metadata: {
          studentId: result.studentId,
          courseId: result.courseId,
          reason: result.removalReason,
          netFee: result.netFee,
          paidAmount: result.paidAmount,
          pendingAmount: result.pendingAmount,
          removedAt: result.removedAt,
        },
      });

      const msg = `Removed ${result.studentName} from "${result.courseName}".`;
      if (isJson) {
        return res.json({ success: true, data: result, message: msg });
      }
      if (req.session) {
        req.session.financeStudentsSuccess = msg;
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    } catch (err) {
      logger.error('Remove Student From Course Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      if (req.session) {
        req.session.financeStudentsErr = err.message || 'Failed to remove student from course.';
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    }
  }
);

// POST /finance/students/run-deadline-check — Manually Trigger Fee Reminders & Auto-Deny
router.post(
  '/students/run-deadline-check',
  verifyFinanceLogin,
  requireCapability('enforce_fee_access'),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    let executionNote = '';
    try {
      executionNote = financeLedgerHelper.requireMandatoryNote(
        req.body.note ?? req.body.reason,
        'A note/reason is required when running a deadline check.'
      );
    } catch (validationErr) {
      if (isJson) {
        return res.status(400).json({ success: false, message: validationErr.message });
      }
      if (req.session) {
        req.session.financeStudentsErr = validationErr.message;
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    }

    try {
      const cycleResult = await financeScheduler.runFinanceDeadlineCycle();

      await safeLogAudit(req, {
        action: 'finance.deadline.check',
        entityType: 'finance_scheduler',
        entityName: 'fee-deadline-check',
        message: cycleResult.skipped
          ? `Deadline check skipped (already running) (${executionNote})`
          : `Deadline check complete: ${cycleResult.reminders?.sentCount || 0} reminder(s) sent, ${cycleResult.autoDeny?.deniedCount || 0} deadline ledger(s) auto-denied, ${cycleResult.autoDeny?.expiredEnrollmentDeniedCount || 0} expired enrollment(s) auto-cut (${executionNote})`,
        metadata: {
          ...cycleResult,
          note: executionNote,
        },
      });

      const msg = cycleResult.skipped
        ? 'Deadline check is already running.'
        : `Checked deadlines & expiry: ${cycleResult.reminders?.sentCount || 0} reminder(s) dispatched, ${cycleResult.autoDeny?.deniedCount || 0} overdue fee ledger(s) auto-denied, ${cycleResult.autoDeny?.expiredEnrollmentDeniedCount || 0} expired End Date enrollment(s) auto-cut.`;

      if (isJson) {
        return res.json({ success: true, data: cycleResult, message: msg });
      }
      if (req.session) {
        req.session.financeStudentsSuccess = msg;
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    } catch (err) {
      logger.error('Manual Deadline Check Error:', err.message);
      if (isJson) {
        return res.status(500).json({ success: false, message: err.message || 'Deadline check failed.' });
      }
      if (req.session) {
        req.session.financeStudentsErr = err.message || 'Deadline check failed.';
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    }
  }
);

// POST /finance/students/:ledgerId/deadline — Set/Update Fee Deadline & Auto-Deny
router.post(
  '/students/:ledgerId/deadline',
  verifyFinanceLogin,
  requireCapability(['enforce_fee_access', 'record_payments']),
  validateObjectIds(['ledgerId']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const result = await financeLedgerHelper.setFeeDeadline(
        req.params.ledgerId,
        {
          feeDeadline: req.body.feeDeadline ?? req.body.deadline ?? '',
          autoDenyOnDeadline: req.body.autoDenyOnDeadline,
          note: req.body.note ?? req.body.reason ?? '',
        },
        actor
      );

      await safeLogAudit(req, {
        action: 'finance.deadline.update',
        entityType: 'student_fee_ledger',
        entityId: result.ledgerId,
        entityName: result.studentEmail || result.studentName,
        message: result.feeDeadline
          ? `Set fee deadline for "${result.courseName}" to ${new Date(result.feeDeadline).toISOString().slice(0, 10)} (auto-deny: ${result.autoDenyOnDeadline})`
          : `Cleared fee deadline for "${result.courseName}"`,
        metadata: {
          studentId: result.studentId,
          courseId: result.courseId,
          feeDeadline: result.feeDeadline,
          autoDenyOnDeadline: result.autoDenyOnDeadline,
          note: result.note,
        },
      });

      const msg = result.feeDeadline
        ? `Fee deadline updated for ${result.studentName} (${result.courseName}).`
        : `Fee deadline cleared for ${result.studentName} (${result.courseName}).`;

      if (isJson) {
        return res.json({ success: true, data: result, message: msg });
      }
      if (req.session) {
        req.session.financeStudentsSuccess = msg;
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    } catch (err) {
      logger.error('Set Fee Deadline Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      if (req.session) {
        req.session.financeStudentsErr = err.message || 'Failed to update fee deadline.';
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    }
  }
);

// POST /finance/students/:ledgerId/remind — Send Fee Payment Reminder
router.post(
  '/students/:ledgerId/remind',
  verifyFinanceLogin,
  requireCapability(['enforce_fee_access', 'record_payments']),
  validateObjectIds(['ledgerId']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const actor = res.locals.sessionFinance;
      const result = await financeLedgerHelper.sendFeeReminder(
        req.params.ledgerId,
        {
          channel: req.body.channel || 'email',
          note: req.body.note ?? req.body.reason ?? '',
        },
        actor
      );

      await safeLogAudit(req, {
        action: 'finance.reminder.send',
        entityType: 'student_fee_ledger',
        entityId: result.ledgerId,
        entityName: result.studentEmail || result.studentName,
        message: `Fee reminder recorded for "${result.courseName}" (${result.deliveryStatus}, count: ${result.reminderCount})`,
        metadata: {
          studentId: result.studentId,
          courseId: result.courseId,
          channel: result.channel,
          deliveryStatus: result.deliveryStatus,
          dispatched: result.dispatched,
          reminderCount: result.reminderCount,
          feeDeadline: result.feeDeadline,
          note: result.note,
        },
      });

      const msg = result.dispatched
        ? `Fee payment reminder sent to ${result.studentEmail || result.studentName}.`
        : `Reminder logged for ${result.studentName} (delivery status: ${result.deliveryStatus}).`;

      if (isJson) {
        return res.json({ success: true, data: result, message: msg });
      }
      if (req.session) {
        req.session.financeStudentsSuccess = msg;
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    } catch (err) {
      logger.error('Send Fee Reminder Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      if (req.session) {
        req.session.financeStudentsErr = err.message || 'Failed to send fee reminder.';
      }
      return res.redirect(buildStudentsRedirectUrl(req, 'course'));
    }
  }
);

// GET /finance/reports — Finance Reporting & Analytics
router.get(
  '/reports',
  verifyFinanceLogin,
  requireCapability('view_finance_reports'),
  async (req, res) => {
    try {
      const report = await financeLedgerHelper.getFinanceReport({
        fromDate: req.query.fromDate || '',
        toDate: req.query.toDate || '',
        courseId: req.query.courseId || 'all',
        status: req.query.status || 'all',
        access: req.query.access || 'all',
      });

      return res.render('finance/reports', {
        financePanel: true,
        admins: false,
        teacherPanel: false,
        currentPage: 'reports',
        breadcrumb: [{ label: 'Finance Portal', url: '/finance' }, { label: 'Finance Reports' }],
        report,
        courses: report.courses,
        filters: report.filters,
      });
    } catch (err) {
      logger.error('Finance Reports Error:', err.message);
      return res.status(500).render('error', { message: 'Unable to load finance reports.' });
    }
  }
);

// GET /finance/reports/export.csv — Sanitized CSV Export
router.get(
  '/reports/export.csv',
  verifyFinanceLogin,
  requireCapability('view_finance_reports'),
  async (req, res) => {
    try {
      const result = await financeLedgerHelper.exportFinanceReportCsv({
        fromDate: req.query.fromDate || '',
        toDate: req.query.toDate || '',
        courseId: req.query.courseId || 'all',
        status: req.query.status || 'all',
        access: req.query.access || 'all',
      });

      const actor = res.locals.sessionFinance;
      await safeLogAudit(req, {
        action: 'finance.report.export',
        entityType: 'finance_report',
        entityName: 'finance-report.csv',
        message: `Exported finance report CSV (${result.rowCount} row(s))`,
        metadata: {
          rowCount: result.rowCount,
          filters: result.filters,
          actorEmail: actor?.email || actor?.Email || '',
        },
      });

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="finance-report.csv"');
      return res.send(result.csv);
    } catch (err) {
      logger.error('Finance Report Export Error:', err.message);
      return res.status(500).render('error', { message: 'Unable to export finance report CSV.' });
    }
  }
);

// GET /finance/audit — Finance Audit Logs
router.get(
  '/audit',
  verifyFinanceLogin,
  requireCapability('view_audit_logs'),
  async (req, res) => {
    try {
      const data = await financeHelper.getFinanceAuditLogs({
        search: req.query.search || '',
        action: req.query.action || 'all',
        entityType: req.query.entityType || 'all',
        status: req.query.status || 'all',
        fromDate: req.query.fromDate || '',
        toDate: req.query.toDate || '',
        page: req.query.page || 1,
        limit: req.query.limit || 25,
      });

      return res.render('finance/audit', {
        financePanel: true,
        admins: false,
        teacherPanel: false,
        currentPage: 'audit',
        breadcrumb: [{ label: 'Finance Portal', url: '/finance' }, { label: 'Audit Logs' }],
        logs: data.logs,
        summary: data.summary,
        filters: data.filters,
        pagination: data.pagination,
        actionOptions: data.actionOptions,
        entityOptions: data.entityOptions,
      });
    } catch (err) {
      logger.error('Finance Audit Logs Error:', err.message);
      return res.status(500).render('error', { message: 'Unable to load finance audit logs.' });
    }
  }
);

module.exports = router;
