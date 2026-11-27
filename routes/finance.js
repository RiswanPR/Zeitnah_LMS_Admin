'use strict';

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const logger = require('../Helpers/logger');
const financeHelper = require('../Helpers/finance-helper');
const financeLedgerHelper = require('../Helpers/finance-ledger-helper');
const permissionsHelper = require('../Helpers/permissions-helper');
const { requireCapability } = permissionsHelper;
const { regenerateSession, verifyFinanceLogin } = require('../middleware/auth');
const { verifyCsrf, rotateCsrfToken } = require('../middleware/csrf');
const { validateObjectIds } = require('../middleware/validation');
const { logAudit } = require('../middleware/audit');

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
  const sessionFinance = req.session?.finance
    ? financeHelper.sanitizeFinanceMember(req.session.finance)
    : null;
  res.locals.admins = false;
  res.locals.teacherPanel = false;
  res.locals.financePanel = true;
  res.locals.sessionFinance = sessionFinance;
  res.locals.isSuperuser = Boolean(sessionFinance && sessionFinance.role === 'superuser');
  res.locals.canManageFinanceTeam = permissionsHelper.hasCapability(sessionFinance, 'manage_finance_team');
  res.locals.canManageCoursePricing = permissionsHelper.hasCapability(sessionFinance, 'manage_course_pricing');
  res.locals.canRecordPayments = permissionsHelper.hasCapability(sessionFinance, 'record_payments');
  res.locals.canEnforceFeeAccess = permissionsHelper.hasCapability(sessionFinance, 'enforce_fee_access');
  res.locals.canViewFinanceReports = permissionsHelper.hasCapability(sessionFinance, 'view_finance_reports');
  next();
});

// GET /finance/login
router.get('/login', (req, res) => {
  if (req.session?.financeloggedIn && req.session?.finance?._id) {
    return res.redirect('/finance');
  }
  const loginErr = req.session?.financeLoginErr || null;
  if (req.session) {
    req.session.financeLoginErr = null;
  }
  return res.render('finance/login', {
    financePanel: false,
    admins: false,
    teacherPanel: false,
    loginErr,
  });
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
      req.session.financeLoginErr = 'Email and password are required.';
      return res.redirect('/finance/login');
    }

    const account = await financeHelper.findAccountForAuthByEmail(email, { includeSecrets: true });
    const validPassword = await financeHelper.verifyFinancePassword(account, password);

    if (!account || !validPassword) {
      logAudit(req, {
        action: 'finance.login.failed',
        entityType: 'finance_auth',
        entityName: email,
        status: 'failed',
        message: 'Invalid finance portal login attempt',
      });
      if (isJson) {
        return res.status(401).json({ success: false, message: 'Invalid email or password.' });
      }
      req.session.financeLoginErr = 'Invalid email or password.';
      return res.redirect('/finance/login');
    }

    if (account.status !== 'active') {
      logAudit(req, {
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
      req.session.financeLoginErr = 'Your account is suspended. Please contact an administrator.';
      return res.redirect('/finance/login');
    }

    if (!permissionsHelper.hasFinanceAccess(account)) {
      logAudit(req, {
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
      req.session.financeLoginErr = 'Access denied: Your account is not authorized for the Finance Portal.';
      return res.redirect('/finance/login');
    }

    await regenerateSession(req);
    const safeFinance = financeHelper.sanitizeFinanceMember(account);
    req.session.financeloggedIn = true;
    req.session.finance = safeFinance;
    rotateCsrfToken(req, res);

    logAudit(req, {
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
      req.session.financeLoginErr = 'Login failed. Please try again.';
    }
    return res.redirect('/finance/login');
  }
});

// POST /finance/logout
router.post('/logout', verifyCsrf, (req, res) => {
  const actor = req.session?.finance;
  if (actor) {
    logAudit(req, {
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
    return res.redirect('/finance/login');
  }

  if (req.session && typeof req.session.destroy === 'function') {
    return req.session.destroy((err) => {
      if (err) {
        logger.warn('Finance session destroy warning:', err.message);
      }
      res.clearCookie('zeitnah.sid');
      return res.redirect('/finance/login');
    });
  }

  return res.redirect('/finance/login');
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

        logAudit(req, {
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

  // GET /finance/students — Student Course Fee Ledgers
  router.get(
    '/students',
    verifyFinanceLogin,
    requireCapability(['record_payments', 'manage_course_pricing', 'enforce_fee_access', 'view_finance_reports']),
    async (req, res) => {
      try {
        const search = String(req.query.search || '').trim();
        const courseId = String(req.query.courseId || 'all').trim();
        const status = String(req.query.status || 'all').trim();
        const access = String(req.query.access || 'all').trim();
        const page = req.query.page || 1;
        const limit = req.query.limit || 25;

        const [ledgerData, coursesData] = await Promise.all([
          financeLedgerHelper.getStudentLedgers({ search, courseId, status, access, page, limit }),
          financeLedgerHelper.getCoursesWithPricing(),
        ]);

        const flashErr = req.session?.financeStudentsErr || null;
        const flashSuccess = req.session?.financeStudentsSuccess || null;
        if (req.session) {
          req.session.financeStudentsErr = null;
          req.session.financeStudentsSuccess = null;
        }

        return res.render('finance/students', {
          financePanel: true,
          admins: false,
          teacherPanel: false,
          currentPage: 'students',
          ledgers: ledgerData.ledgers,
          stats: ledgerData.stats,
          pagination: ledgerData.pagination,
          courses: coursesData.courses,
          filters: { search, courseId, status, access },
          paymentMethods: financeLedgerHelper.ALLOWED_PAYMENT_METHODS,
          flashErr,
          flashSuccess,
        });
      } catch (err) {
        logger.error('Finance Student Ledgers Error:', err.message);
        return res.status(500).render('error', { message: 'Unable to load student fee ledgers.' });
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

        logAudit(req, {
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
        return res.redirect('/finance/students');
      } catch (err) {
        logger.error('Record Finance Payment Error:', err.message);
        if (isJson) {
          return res.status(400).json({ success: false, message: err.message });
        }
        if (req.session) {
          req.session.financeStudentsErr = err.message || 'Failed to record payment.';
        }
        return res.redirect('/finance/students');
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

        logAudit(req, {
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
          },
        });

        if (isJson) {
          return res.json({ success: true, data: result, message: 'Discount updated successfully.' });
        }
        if (req.session) {
          req.session.financeStudentsSuccess = `Updated discount for ${result.studentName}.`;
        }
        return res.redirect('/finance/students');
      } catch (err) {
        logger.error('Update Finance Discount Error:', err.message);
        if (isJson) {
          return res.status(400).json({ success: false, message: err.message });
        }
        if (req.session) {
          req.session.financeStudentsErr = err.message || 'Failed to update discount.';
        }
        return res.redirect('/finance/students');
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
          { denied, reason: req.body.reason || '' },
          actor
        );

        logAudit(req, {
          action: result.feeAccessDenied ? 'finance.access.deny' : 'finance.access.restore',
          entityType: 'student_fee_ledger',
          entityId: result.ledgerId,
          entityName: result.studentEmail || result.studentName,
          message: result.feeAccessDenied
            ? `Denied course access on "${result.courseName}" (${result.feeAccessReason})`
            : `Restored course access on "${result.courseName}"`,
          metadata: {
            studentId: result.studentId,
            courseId: result.courseId,
            feeAccessDenied: result.feeAccessDenied,
            accessStatus: result.accessStatus,
            reason: result.feeAccessReason,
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
        return res.redirect('/finance/students');
      } catch (err) {
        logger.error('Update Fee Access Error:', err.message);
        if (isJson) {
          return res.status(400).json({ success: false, message: err.message });
        }
        if (req.session) {
          req.session.financeStudentsErr = err.message || 'Failed to update course access.';
        }
        return res.redirect('/finance/students');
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
        logAudit(req, {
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

  module.exports = router;
