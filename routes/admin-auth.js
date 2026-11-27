'use strict';

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const logger = require('../Helpers/logger');
const db = require('../config/connection');
const collection = require('../config/collections');
const adminHelpers = require('../Helpers/admin-helper');
const teacherHelpers = require('../Helpers/teacher-helper');
const financeHelper = require('../Helpers/finance-helper');
const dashboardHelper = require('../Helpers/dashboard-helper');
const mailHelpers = require('../Helpers/mail-helper');
const permissionsHelper = require('../Helpers/permissions-helper');
const { requireCapability } = permissionsHelper;
const {
  verifyAdminLogin: verifyLogin,
  verifyAdminOrTeacherLogin,
  verifySuperuser,
  regenerateSession
} = require('../middleware/auth');
const { verifyCsrf, rotateCsrfToken } = require('../middleware/csrf');
const { validateObjectIds } = require('../middleware/validation');
const { logAudit } = require('../middleware/audit');

// Login/OTP rate limiters
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many login attempts. Please try again in 15 minutes.',
  skipSuccessfulRequests: true,
});

const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many OTP attempts. Please try again later.',
});

const resendOtpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many OTP resend requests. Please try again later.',
});

const OTP_EXPIRY_MS = 5 * 60 * 1000;

const PORTAL_META = {
  auto: {
    brandSubtitle: 'Unified Staff Portal',
    formSubtitle: 'Sign in with your Admin, Teacher, or Finance account',
    emailPlaceholder: 'you@zeitnah.com'
  },
  admin: {
    brandSubtitle: 'Admin Portal',
    formSubtitle: 'Sign in to access the admin dashboard',
    emailPlaceholder: 'admin@zeitnah.com'
  },
  teacher: {
    brandSubtitle: 'Teacher LMS Portal',
    formSubtitle: 'Sign in to access your teacher & course workspace',
    emailPlaceholder: 'teacher@zeitnah.com'
  },
  finance: {
    brandSubtitle: 'Finance Portal',
    formSubtitle: 'Sign in to manage course pricing, fee ledgers & reports',
    emailPlaceholder: 'finance@zeitnah.com'
  }
};

const normalizeLoginPortal = (raw) => {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'finance' || value === 'finance_admin') return 'finance';
  if (value === 'teacher' || value === 'educator') return 'teacher';
  if (value === 'admin' || value === 'superuser') return 'admin';
  return 'auto';
};

const buildLoginRedirectUrl = (portal) => (
  portal && portal !== 'auto' ? `/login?role=${encodeURIComponent(portal)}` : '/login'
);

const buildLoginViewModel = (req, extra = {}) => {
  const otpSession = req.session.adminOtpLogin || null;
  const portal = normalizeLoginPortal(extra.portal || req.query?.role || req.session?.loginPortal);
  const meta = PORTAL_META[portal] || PORTAL_META.auto;

  return {
    admins: false,
    teacherPanel: false,
    financePanel: false,
    selectedPortal: portal,
    isPortalAuto: portal === 'auto',
    isPortalAdmin: portal === 'admin',
    isPortalTeacher: portal === 'teacher',
    isPortalFinance: portal === 'finance',
    portalBrandSubtitle: meta.brandSubtitle,
    portalFormSubtitle: meta.formSubtitle,
    portalEmailPlaceholder: meta.emailPlaceholder,
    loginErr: req.session.loginErr,
    otpErr: req.session.otpErr,
    otpInfo: req.session.otpInfo,
    otpPending: Boolean(otpSession),
    pendingEmail: otpSession ? otpSession.email : '',
    ...extra
  };
};

const clearLoginMessages = (req) => {
  req.session.loginErr = null;
  req.session.otpErr = null;
  req.session.otpInfo = null;
  delete req.session.loginPortal;
};

const clearPendingAdminOtp = (req) => {
  delete req.session.adminOtpLogin;
};

const generateOtp = () => {
  return String(crypto.randomInt(100000, 1000000));
};

const hashOtp = (otp) => {
  return crypto
    .createHmac('sha256', process.env.SESSION_SECRET)
    .update(String(otp))
    .digest('hex');
};

const isMatchingOtp = (otp, expectedHash) => {
  if (!/^\d{6}$/.test(otp) || !expectedHash) return false;
  const actual = Buffer.from(hashOtp(otp), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
};

/* GET users listing. */

router.get('/', (req, res, next) => {
  // Redirect teacher to their dashboard
  if (req.session?.teacherloggedIn) {
    return res.redirect('/teacher/dashboard');
  }
  next();
}, verifyLogin, async function (req, res, next) {
  const admin = adminHelpers.sanitizeAdminForSession(req.session.admin);
  const isSuperuser = admin && admin.role === 'superuser';
  const canViewRevenue = isSuperuser || permissionsHelper.hasCapability(admin, 'manage_settings');
  const canViewErrors = isSuperuser || permissionsHelper.hasCapability(admin, 'view_system_errors');
  const canModerateContent = isSuperuser || permissionsHelper.hasCapability(admin, 'moderate_content');
  const canManageNetwork = isSuperuser || permissionsHelper.hasCapability(admin, 'manage_network');
  const canReviewBusinesses = isSuperuser || permissionsHelper.hasCapability(admin, 'review_businesses') || permissionsHelper.hasCapability(admin, 'manage_businesses');

  try {
    const dashboard = await dashboardHelper.getDashboardData(admin);

    res.render('admin/home', {
      admin: admin ? (admin.Name || admin.Email) : 'Admin',
      adminData: admin,
      isSuperuser,
      canViewRevenue,
      canViewErrors,
      canModerateContent,
      canManageNetwork,
      canReviewBusinesses,
      admins: true,
      currentPage: 'dashboard',
      dashboard
    });

  } catch (err) {
    logger.error('Dashboard Error:', err.message);
    const safeFallback = dashboardHelper.getSafeFallbackData(admin);

    res.render('admin/home', {
      admin: admin ? (admin.Name || admin.Email) : 'Admin',
      adminData: admin,
      isSuperuser,
      canViewRevenue,
      canViewErrors,
      canModerateContent,
      canManageNetwork,
      canReviewBusinesses,
      admins: true,
      currentPage: 'dashboard',
      dashboardError: true,
      dashboard: safeFallback
    });
  }
});

// ===========================
// ADMINS LIST  (superuser only)
// ===========================
router.get('/admins', verifyLogin, verifySuperuser, async (req, res) => {
  try {
    const admins = await adminHelpers.getAllAdmins();
    const admin = adminHelpers.sanitizeAdminForSession(req.session.admin);
    res.render('admin/admins', {
      admins: true,
      isSuperuser: true,
      adminData: admin,
      adminList: admins,
      currentPage: 'admins'
    });
  } catch (err) {
    logger.info('Admins List Error:', err.message);
    res.redirect('/');
  }
});

// ===========================
// DELETE ADMIN  (superuser only)
// ===========================
router.post('/admin/delete/:id', verifyLogin, verifySuperuser, validateObjectIds(['id']), async (req, res) => {
  try {
    const result = await adminHelpers.deleteAdmin(req.params.id);
    logAudit(req, {
      action: 'admin.delete',
      entityType: 'admin',
      entityId: req.params.id,
      message: 'Admin deleted by superuser'
    });
    res.json(result);
  } catch (err) {
    logger.info('Delete Admin Error:', err.message);
    res.json({ status: false, message: err.message });
  }
});

// ===========================
// ADD ADMIN PAGE  (superuser only — hidden URL)
// ===========================
router.get('/superuser/add-admin', verifyLogin, verifySuperuser, (req, res) => {
  res.render('admin/add-admin', {
    admins: true,
    isSuperuser: true,
    adminData: adminHelpers.sanitizeAdminForSession(req.session.admin),
    addErr: req.session.addAdminErr || null,
    addSuccess: req.session.addAdminSuccess || null
  });
  req.session.addAdminErr = null;
  req.session.addAdminSuccess = null;
});

// ===========================
// ADD ADMIN POST  (superuser only)
// ===========================
router.post('/superuser/add-admin', verifyLogin, verifySuperuser, async (req, res) => {
  try {
    const existing = await adminHelpers.getAdminByEmail(req.body.Email);
    if (existing) {
      req.session.addAdminErr = 'An admin with this email already exists.';
      return res.redirect('/superuser/add-admin');
    }
    const newAdmin = await adminHelpers.doSignupAdmin(req.body);
    logAudit(req, {
      action: 'admin.create',
      entityType: 'admin',
      entityId: newAdmin._id,
      entityName: newAdmin.Email,
      message: 'New admin created by superuser'
    });
    req.session.addAdminSuccess = `Admin "${newAdmin.Name}" created successfully.`;
    res.redirect('/superuser/add-admin');
  } catch (err) {
    logger.info('Add Admin Error:', err.message);
    req.session.addAdminErr = 'Failed to create admin: ' + err.message;
    res.redirect('/superuser/add-admin');
  }
});

const completeFinanceLogin = async (req, res, account, portal) => {
  if (account.status !== 'active') {
    logAudit(req, {
      action: 'finance.login.blocked',
      entityType: 'finance_auth',
      entityId: account._id,
      entityName: account.email || account.Email,
      status: 'failed',
      message: 'Suspended finance account login attempt'
    });
    req.session.loginPortal = portal;
    req.session.loginErr = 'Your account is suspended. Please contact an administrator.';
    return res.redirect(buildLoginRedirectUrl(portal));
  }

  if (!permissionsHelper.hasFinanceAccess(account)) {
    logAudit(req, {
      action: 'finance.login.denied',
      entityType: 'finance_auth',
      entityId: account._id,
      entityName: account.email || account.Email,
      status: 'failed',
      message: 'Account lacks finance portal capabilities'
    });
    req.session.loginPortal = portal;
    req.session.loginErr = 'Access denied: Your account is not authorized for the Finance Portal.';
    return res.redirect(buildLoginRedirectUrl(portal));
  }

  await regenerateSession(req);
  const safeFinance = financeHelper.sanitizeFinanceMember(account);
  req.session.financeloggedIn = true;
  req.session.finance = safeFinance;
  rotateCsrfToken(req, res);
  clearLoginMessages(req);

  logAudit(req, {
    action: 'finance.login.success',
    entityType: 'finance_auth',
    entityId: account._id,
    entityName: safeFinance.email,
    message: 'Finance user logged in'
  });
  return res.redirect('/finance');
};

router.get('/login', (req, res, next) => {
    const requestedPortal = normalizeLoginPortal(req.query?.role || req.session?.loginPortal);
    if (requestedPortal === 'finance' && req.session?.financeloggedIn && req.session?.finance?._id) {
      return res.redirect('/finance');
    }
    if (requestedPortal === 'teacher' && req.session?.teacherloggedIn && req.session?.teacher?._id) {
      return res.redirect('/teacher/dashboard');
    }
    if (!['finance', 'teacher'].includes(requestedPortal) && req.session?.adminloggedIn) {
      return res.redirect('/');
    }
    res.render('admin/login', buildLoginViewModel(req, { portal: requestedPortal }));
    clearLoginMessages(req);
  });

router.post('/login', loginLimiter, async (req, res) => {
  const portal = normalizeLoginPortal(req.body.portal || req.body.role || req.query?.role);
  try {
    const email = String(req.body.Email || req.body.email || '').trim().toLowerCase();
    const password = String(req.body.Password || req.body.password || '');

    if (!email || !password) {
      req.session.loginPortal = portal;
      req.session.loginErr = 'Email and password are required.';
      return res.redirect(buildLoginRedirectUrl(portal));
    }

    // ── Dedicated Finance Portal flow (includes superuser / finance-authorized admins & finance team) ──
    if (portal === 'finance') {
      const financeAccount = await financeHelper.findAccountForAuthByEmail(email, { includeSecrets: true });
      const validFinancePassword = await financeHelper.verifyFinancePassword(financeAccount, password);

        if (financeAccount && validFinancePassword) {
          return await completeFinanceLogin(req, res, financeAccount, portal);
        }
      }

      // ── Try Admin login first (for 'auto' and 'admin') ──
      if (portal === 'auto' || portal === 'admin') {
        const admin = await adminHelpers.getAdminByEmail(email, { includeSecrets: true });
        const validPassword = await adminHelpers.verifyAdminPassword(admin, password);

        if (admin && validPassword) {
          // ── Existing admin OTP flow ──
          const otp = generateOtp();

        await mailHelpers.sendAdminOtpEmail(admin.Email, otp);

        req.session.adminOtpLogin = {
          adminId: String(admin._id),
          email: admin.Email,
          otpHash: hashOtp(otp),
          expiresAt: Date.now() + OTP_EXPIRY_MS
        };

            clearLoginMessages(req);
            req.session.otpInfo = 'We sent a 6-digit OTP to your email address.';
            logAudit(req, {
              action: 'admin.login.otp_sent',
              entityType: 'admin',
              entityId: admin._id,
              entityName: admin.Email,
              message: 'Admin login OTP sent'
            });
            return res.redirect('/login');
          }
        }

        // ── Auto-detect Finance Team account (email + password, no OTP) ──
        if (portal === 'auto') {
          const financeMember = await financeHelper.getFinanceMemberByEmail(email, { includeSecrets: true });
          const validFinanceMemberPassword = await financeHelper.verifyFinancePassword(financeMember, password);

          if (financeMember && validFinanceMemberPassword) {
            return await completeFinanceLogin(req, res, financeMember, portal);
          }
        }

        // ── Try Teacher / Educator login (for 'auto' and 'teacher', email + password, no OTP) ──
        if (portal === 'auto' || portal === 'teacher') {
          const teacher = await teacherHelpers.getTeacherByEmail(email, { includeSecrets: true });
          const validTeacherPassword = await teacherHelpers.verifyTeacherPassword(teacher, password);

                if (teacher && validTeacherPassword) {
                  if (teacher.status === 'disabled') {
                    req.session.loginPortal = portal;
                    req.session.loginErr = 'Your account has been disabled. Please contact the administrator.';
                    return res.redirect(buildLoginRedirectUrl(portal));
                  }

                  await regenerateSession(req);
                  req.session.teacherloggedIn = true;
                  req.session.teacher = teacherHelpers.sanitizeTeacherForSession(teacher);
                  rotateCsrfToken(req, res);
                  clearLoginMessages(req);
                  logAudit(req, {
                    action: 'teacher.login.success',
                    entityType: 'teacher',
          entityId: teacher._id,
                    entityName: teacher.email,
                    message: 'Teacher logged in'
                  });
                  return res.redirect('/teacher/dashboard');
                }

                // ── Try Educator login (canonical platform user with primaryRole: 'EDUCATOR') ──
                const bcryptModule = require('bcrypt');
                const educatorUser = await db.get().collection(collection.STUDENTS_COLLECTION).findOne({
                  email,
                  primaryRole: 'EDUCATOR'
                });

                if (educatorUser && (educatorUser.Password || educatorUser.password)) {
                  const match = await bcryptModule.compare(password, educatorUser.Password || educatorUser.password);
                  if (match) {
                    if (educatorUser.account_Status?.isBlocked) {
                      req.session.loginPortal = portal;
                      req.session.loginErr = 'Your account has been disabled. Please contact the administrator.';
                      return res.redirect(buildLoginRedirectUrl(portal));
                    }

                    let bridgedTeacher = await teacherHelpers.getTeacherByEmail(email);
                    if (!bridgedTeacher) {
                      bridgedTeacher = await teacherHelpers.createTeacherBridgeForUser(educatorUser);
                    }

                    await regenerateSession(req);
                    req.session.teacherloggedIn = true;
                    req.session.teacher = teacherHelpers.sanitizeTeacherForSession(bridgedTeacher);
                    rotateCsrfToken(req, res);
                    clearLoginMessages(req);
                    logAudit(req, {
                      action: 'educator.login.success',
                      entityType: 'teacher',
                      entityId: bridgedTeacher._id,
                      entityName: educatorUser.email,
                      message: 'Educator logged in to LMS'
                    });
                    return res.redirect('/teacher/dashboard');
                  }
                }
              }

              // ── All matching flows failed ──
              clearPendingAdminOtp(req);
              req.session.loginPortal = portal;
              req.session.loginErr = 'Invalid email or password.';
              logAudit(req, {
                action: portal === 'finance' ? 'finance.login.failed' : 'login.failed',
                entityType: portal === 'finance' ? 'finance_auth' : 'auth',
                entityName: email,
                status: 'failed',
                message: 'Invalid login attempt'
              });
              return res.redirect(buildLoginRedirectUrl(portal));

            } catch (error) {
              logger.error('Login error:', error);
              clearPendingAdminOtp(req);
              req.session.loginPortal = portal;
              req.session.loginErr = error.message || 'Login failed.';
              return res.redirect(buildLoginRedirectUrl(portal));
            }
          });

router.post('/login/verify-otp', otpLimiter, async (req, res) => {
  try {
    const otpSession = req.session.adminOtpLogin;
    const otp = String(req.body.otp || '').trim();

    if (!otpSession) {
      req.session.otpErr = 'Your OTP session has expired. Please sign in again.';
      return res.redirect('/login');
    }

    if (Date.now() > otpSession.expiresAt) {
      clearPendingAdminOtp(req);
      req.session.otpErr = 'OTP expired. Please sign in again.';
      return res.redirect('/login');
    }

    // ── OTP brute-force protection: max 5 wrong attempts ──
    if (!otpSession.attempts) otpSession.attempts = 0;
    if (!isMatchingOtp(otp, otpSession.otpHash)) {
      otpSession.attempts += 1;
      if (otpSession.attempts >= 5) {
        clearPendingAdminOtp(req);
        req.session.loginErr = 'Too many incorrect OTP attempts. Please sign in again.';
        logAudit(req, {
          action: 'admin.login.otp_lockout',
          entityType: 'admin',
          entityName: otpSession.email,
          status: 'failed',
          message: 'OTP locked out after 5 failed attempts'
        });
        return res.redirect('/login');
      }
      req.session.otpErr = `Invalid OTP. ${5 - otpSession.attempts} attempt(s) remaining.`;
      return res.redirect('/login');
    }

    const admin = await adminHelpers.getAdminById(otpSession.adminId);

    if (!admin) {
      clearPendingAdminOtp(req);
      req.session.loginErr = 'Admin account not found.';
      return res.redirect('/login');
    }

    await regenerateSession(req);
    req.session.adminloggedIn = true;
    req.session.admin = adminHelpers.sanitizeAdminForSession(admin);
    rotateCsrfToken(req, res);
    clearLoginMessages(req);
    logAudit(req, {
      action: 'admin.login.success',
      entityType: 'admin',
      entityId: admin._id,
      entityName: admin.Email,
      message: 'Admin logged in'
    });
    res.redirect('/');
  } catch (error) {
    logger.error('OTP verification error:', error);
    req.session.otpErr = 'Unable to verify OTP.';
    res.redirect('/login');
  }
});

router.post('/login/resend-otp', resendOtpLimiter, async (req, res) => {
  try {
    const otpSession = req.session.adminOtpLogin;

    if (!otpSession) {
      req.session.loginErr = 'Your OTP session has expired. Please sign in again.';
      return res.redirect('/login');
    }

    const admin = await adminHelpers.getAdminById(otpSession.adminId);

    if (!admin) {
      clearPendingAdminOtp(req);
      req.session.loginErr = 'Admin account not found.';
      return res.redirect('/login');
    }

    const otp = generateOtp();
    await mailHelpers.sendAdminOtpEmail(admin.Email, otp);

    req.session.adminOtpLogin = {
      adminId: String(admin._id),
      email: admin.Email,
      otpHash: hashOtp(otp),
      expiresAt: Date.now() + OTP_EXPIRY_MS
    };

    clearLoginMessages(req);
    req.session.otpInfo = 'A new OTP has been sent to your email address.';
    res.redirect('/login');
  } catch (error) {
    logger.error('OTP resend error:', error);
    req.session.otpErr = error.message || 'Unable to resend OTP.';
    res.redirect('/login');
  }
});
router.get('/logout', (req, res) => {
  logAudit(req, {
    action: 'admin.logout',
    entityType: 'admin',
    message: 'Admin logged out'
  });
  // Fully destroy the session to clear all flags (including adminloggedIn)
  req.session.destroy((err) => {
    if (err) {
      logger.info('Session destroy error:', err.message);
    }
    res.clearCookie('zeitnah.sid');
    res.redirect('/login');
  });
});

module.exports = router;
