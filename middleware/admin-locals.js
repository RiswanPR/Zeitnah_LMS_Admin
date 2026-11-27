'use strict';

const adminHelper = require('../Helpers/admin-helper');
const permissionsHelper = require('../Helpers/permissions-helper');

/**
 * Populate shared template locals for sanitized admin identity, capabilities, and UI view mode.
 */
const injectAdminLocals = ({ setAdminsFlag = false } = {}) => {
  return (req, res, next) => {
    const admin = adminHelper.sanitizeAdminForSession(req.session?.admin);
    if (setAdminsFlag) {
      res.locals.admins = true;
    }
    res.locals.teacherPanel = false;
    res.locals.financePanel = false;
    res.locals.viewMode = req.query?.view === 'table' ? 'table' : 'card';
    res.locals.sessionAdmin = admin;
    res.locals.isSuperuser = Boolean(admin && admin.role === 'superuser');
    res.locals.adminCapabilities = permissionsHelper.getAdminCapabilities(admin);

    res.locals.canManageNetwork = permissionsHelper.hasCapability(admin, 'manage_network');
    res.locals.canAssignEducator = permissionsHelper.hasCapability(admin, 'assign_educator');
    res.locals.canManageAccountStatus = permissionsHelper.hasCapability(admin, 'manage_account_status');
    res.locals.canManageSessions = permissionsHelper.hasCapability(admin, 'manage_user_sessions');
    res.locals.canManageUsernames = permissionsHelper.hasCapability(admin, 'manage_usernames');
    res.locals.canManageVerification = permissionsHelper.hasCapability(admin, 'manage_verification');
    res.locals.canViewVerificationEvidence = permissionsHelper.hasCapability(admin, 'view_verification_evidence');
    res.locals.canReviewBusinesses = permissionsHelper.hasCapability(admin, 'review_businesses');
    res.locals.canDeleteBusinesses = permissionsHelper.hasCapability(admin, 'delete_businesses');
    res.locals.canManageJobs = permissionsHelper.hasCapability(admin, 'manage_jobs');
    res.locals.canModerateContent = permissionsHelper.hasCapability(admin, 'moderate_content');
    res.locals.canManageAI = permissionsHelper.hasCapability(admin, 'manage_ai_config');
    res.locals.canManageTaxonomy = permissionsHelper.hasCapability(admin, 'manage_taxonomy');
    res.locals.canViewAuditLogs = permissionsHelper.hasCapability(admin, 'view_audit_logs');
    res.locals.canViewErrors = permissionsHelper.hasCapability(admin, 'view_system_errors');
    res.locals.canManageSettings = permissionsHelper.hasCapability(admin, 'manage_settings');
    res.locals.canManageFinanceTeam = permissionsHelper.hasCapability(admin, 'manage_finance_team');

    next();
  };
};

module.exports = {
  injectAdminLocals,
};
