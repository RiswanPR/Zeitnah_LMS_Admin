'use strict';

const auditHelper = require('../Helpers/audit-helper');

/**
 * Convenience wrapper for recording audit trail events tied to an Express request.
 */
const logAudit = (req, data = {}) => {
  return auditHelper.logAction({ req, ...data });
};

module.exports = {
  logAudit,
};
