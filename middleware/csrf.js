'use strict';

const crypto = require('crypto');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const ensureCsrfToken = (req, res, next) => {
  if (!req.session) req.session = {};
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }
  res.locals.csrfToken = req.session.csrfToken;
  next();
};

const rotateCsrfToken = (req, res) => {
  if (!req.session) return null;
  req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  if (res && res.locals) {
    res.locals.csrfToken = req.session.csrfToken;
  }
  return req.session.csrfToken;
};

const tokensMatch = (submitted, expected) => {
  if (typeof submitted !== 'string' || typeof expected !== 'string') return false;
  if (!submitted || !expected) return false;
  const a = Buffer.from(submitted, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const verifyCsrf = (req, res, next) => {
  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  const token = req.body?._csrf || req.headers['x-csrf-token'] || req.headers['csrf-token'];
  const sessionToken = req.session?.csrfToken;

  if (!tokensMatch(token, sessionToken)) {
    if (req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json')) {
      return res.status(403).json({ success: false, message: 'Forbidden: Invalid or missing CSRF token.' });
    }
    return res.status(403).render('error', {
      message: 'Forbidden: Invalid or missing CSRF token. Please refresh the page and try again.',
    });
  }

  next();
};

module.exports = {
  ensureCsrfToken,
  rotateCsrfToken,
  verifyCsrf
};
