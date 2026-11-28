'use strict';

const { ObjectId } = require('mongodb');
const db = require('../config/connection');
const collection = require('../config/collections');
const adminHelpers = require('../Helpers/admin-helper');
const financeHelper = require('../Helpers/finance-helper');
const permissionsHelper = require('../Helpers/permissions-helper');
const logger = require('../Helpers/logger');

const isJsonRequest = (req) => {
  return Boolean(
    req.xhr ||
    req.headers?.accept?.indexOf('json') > -1 ||
    req.is?.('json') ||
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
  );
};

const regenerateSession = (req) => {
  return new Promise((resolve, reject) => {
    if (!req.session || typeof req.session.regenerate !== 'function') {
      return resolve();
    }
    req.session.regenerate((err) => {
      if (err) return reject(err);
      resolve();
    });
  });
};

const clearAdminSession = (req) => {
  if (!req.session) return;
  req.session.adminloggedIn = false;
  delete req.session.admin;
};

const validateAndRefreshAdmin = async (req, res) => {
  const sessionAdmin = req.session?.admin;
  if (!req.session?.adminloggedIn || !sessionAdmin || !sessionAdmin._id) {
    return { ok: false, status: 401, reason: 'unauthenticated' };
  }

  if (!ObjectId.isValid(sessionAdmin._id)) {
    clearAdminSession(req);
    return { ok: false, status: 401, reason: 'invalid_session' };
  }

  let liveAdmin;
  try {
    liveAdmin = await adminHelpers.getAdminById(sessionAdmin._id, { throwOnError: true });
  } catch (err) {
    logger.error('Admin session DB verification failed:', err.message);
    return { ok: false, status: 503, reason: 'db_error' };
  }

  if (!liveAdmin) {
    clearAdminSession(req);
    return { ok: false, status: 401, reason: 'revoked' };
  }

  const safeAdmin = adminHelpers.sanitizeAdminForSession(liveAdmin);
  req.session.admin = safeAdmin;
  res.locals.sessionAdmin = safeAdmin;
  res.locals.isSuperuser = safeAdmin.role === 'superuser';
  res.locals.adminData = safeAdmin;
  return { ok: true, admin: safeAdmin };
};

const handleAuthFailure = (req, res, result) => {
  if (result.status === 503) {
    if (isJsonRequest(req)) {
      return res.status(503).json({ success: false, message: 'Authentication verification temporarily unavailable.' });
    }
    return res.status(503).render('error', { message: 'Service temporarily unavailable. Please try again shortly.' });
  }

  if (isJsonRequest(req)) {
    return res.status(401).json({ success: false, message: 'Unauthorized. Please log in again.' });
  }
  return res.redirect('/login');
};

const verifyAdminLogin = async (req, res, next) => {
  const result = await validateAndRefreshAdmin(req, res);
  if (!result.ok) {
    return handleAuthFailure(req, res, result);
  }
  return next();
};

const revalidateAdminSessionIfPresent = async (req, res, next) => {
  if (!req.session?.adminloggedIn) {
    return next();
  }
  const result = await validateAndRefreshAdmin(req, res);
  if (!result.ok) {
    return handleAuthFailure(req, res, result);
  }
  return next();
};

const verifyAdminOrTeacherLogin = async (req, res, next) => {
  if (req.session?.adminloggedIn) {
    return verifyAdminLogin(req, res, next);
  }

  if (req.session?.teacherloggedIn && req.session?.teacher?._id) {
    try {
      const teacherId = req.session.teacher._id;
      if (!ObjectId.isValid(teacherId)) {
        req.session.teacherloggedIn = false;
        delete req.session.teacher;
        return handleAuthFailure(req, res, { status: 401 });
      }
      const liveTeacher = await db.get()
        .collection(collection.TEACHER_COLLECTION)
        .findOne(
          { _id: new ObjectId(teacherId) },
          { projection: { status: 1, userId: 1 } }
        );
      if (!liveTeacher || liveTeacher.status === 'disabled' || liveTeacher.status === 'revoked') {
        req.session.teacherloggedIn = false;
        delete req.session.teacher;
        if (isJsonRequest(req)) {
          return res.status(403).json({ success: false, message: 'Your educator account has been disabled.' });
        }
        return res.redirect('/login');
      }
      return next();
    } catch (err) {
      logger.error('verifyAdminOrTeacherLogin DB error:', err.message);
      return handleAuthFailure(req, res, { status: 503 });
    }
  }

  return handleAuthFailure(req, res, { status: 401 });
};

const verifySuperuser = async (req, res, next) => {
  const result = await validateAndRefreshAdmin(req, res);
  if (!result.ok) {
    if (result.status === 503) {
      return handleAuthFailure(req, res, result);
    }
    if (isJsonRequest(req)) {
      return res.status(403).json({ success: false, message: 'Access Denied — Superuser only.' });
    }
    return res.status(403).render('error', { message: 'Access Denied — Superuser only.' });
  }

  if (result.admin.role !== 'superuser') {
    if (isJsonRequest(req)) {
      return res.status(403).json({ success: false, message: 'Access Denied — Superuser only.' });
    }
    return res.status(403).render('error', { message: 'Access Denied — Superuser only.' });
  }

  return next();
};

const clearFinanceSession = (req) => {
  if (!req.session) return;
  req.session.financeloggedIn = false;
  delete req.session.finance;
};

const verifyFinanceLogin = async (req, res, next) => {
  const sessionFinance = req.session?.finance;
    const sessionAdmin = req.session?.admin;

    let candidateId = null;
    let viaAdminSession = false;

    if (req.session?.financeloggedIn && sessionFinance?._id) {
      candidateId = sessionFinance._id;
    } else if (req.session?.adminloggedIn && sessionAdmin?._id) {
      candidateId = sessionAdmin._id;
      viaAdminSession = true;
    }

    if (!candidateId) {
      if (isJsonRequest(req)) {
        return res.status(401).json({ success: false, message: 'Unauthorized. Please sign in to Finance Portal.' });
      }
      return res.redirect('/login');
    }

      if (!ObjectId.isValid(candidateId)) {
        if (!viaAdminSession) clearFinanceSession(req);
        if (isJsonRequest(req)) {
          return res.status(401).json({ success: false, message: 'Invalid finance session.' });
        }
        return res.redirect('/login');
      }

      let liveAccount;
      try {
        liveAccount = await financeHelper.findAccountForAuthById(candidateId, { throwOnError: true });
      } catch (err) {
        logger.error('Finance session DB verification failed:', err.message);
        return handleAuthFailure(req, res, { status: 503 });
      }

      if (
        !liveAccount ||
        liveAccount.status !== 'active' ||
        !permissionsHelper.hasFinanceAccess(liveAccount)
      ) {
        if (!viaAdminSession) clearFinanceSession(req);
        if (isJsonRequest(req)) {
          return res.status(401).json({ success: false, message: 'Finance access revoked or unavailable.' });
        }
        return res.redirect(viaAdminSession ? '/' : '/login');
      }

      const safeFinance = financeHelper.sanitizeFinanceMember(liveAccount);
      if (!viaAdminSession) {
        req.session.finance = safeFinance;
      }
      res.locals.sessionFinance = safeFinance;
      res.locals.hasAdminSession = Boolean(req.session?.adminloggedIn && sessionAdmin?._id);
      res.locals.financePanel = true;
      res.locals.admins = false;
      res.locals.teacherPanel = false;
      res.locals.isSuperuser = safeFinance.role === 'superuser';
      res.locals.canManageFinanceTeam = permissionsHelper.hasCapability(safeFinance, 'manage_finance_team');
      res.locals.canManageCoursePricing = permissionsHelper.hasCapability(safeFinance, 'manage_course_pricing');
      res.locals.canRecordPayments = permissionsHelper.hasCapability(safeFinance, 'record_payments');
      res.locals.canEnforceFeeAccess = permissionsHelper.hasCapability(safeFinance, 'enforce_fee_access');
      res.locals.canViewFinanceReports = permissionsHelper.hasCapability(safeFinance, 'view_finance_reports');
      res.locals.canViewAuditLogs = permissionsHelper.hasCapability(safeFinance, 'view_audit_logs');

      return next();
    };

    module.exports = {
      regenerateSession,
      verifyAdminLogin,
      revalidateAdminSessionIfPresent,
      verifyAdminOrTeacherLogin,
      verifySuperuser,
      verifyFinanceLogin
    };
