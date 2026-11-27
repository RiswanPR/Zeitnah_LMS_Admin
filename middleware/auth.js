'use strict';

const { ObjectId } = require('mongodb');
const db = require('../config/connection');
const collection = require('../config/collections');
const adminHelpers = require('../Helpers/admin-helper');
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

module.exports = {
  regenerateSession,
  verifyAdminLogin,
  revalidateAdminSessionIfPresent,
  verifyAdminOrTeacherLogin,
  verifySuperuser
};
