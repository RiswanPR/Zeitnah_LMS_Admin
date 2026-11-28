'use strict';

const express = require('express');
const router = express.Router();
const logger = require('../Helpers/logger');
const financeHelper = require('../Helpers/finance-helper');
const permissionsHelper = require('../Helpers/permissions-helper');
const { requireCapability } = permissionsHelper;
const { verifyAdminLogin: verifyLogin } = require('../middleware/auth');
const { verifyCsrf } = require('../middleware/csrf');
const { validateObjectIds } = require('../middleware/validation');
const { logAudit } = require('../middleware/audit');

const CAPABILITY_LABELS = [
  { key: 'manage_finance_team', label: 'Manage Finance Team', desc: 'Create/suspend team accounts & assign permissions' },
  { key: 'manage_course_pricing', label: 'Course Pricing', desc: 'Configure course prices, installments & discounts' },
  { key: 'record_payments', label: 'Record Payments', desc: 'Record offline/manual payments & receipts' },
  { key: 'enforce_fee_access', label: 'Enforce Fee Holds', desc: 'Suspend/restore course access for overdue fees' },
  { key: 'view_finance_reports', label: 'Finance Reports', desc: 'View revenue, collections & reconciliation reports' },
  { key: 'view_audit_logs', label: 'Audit Logs', desc: 'Inspect finance audit activity logs' },
];

// GET /finance-team
router.get('/finance-team', verifyLogin, requireCapability('manage_finance_team'), async (req, res) => {
  try {
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || 'all').trim();
    const data = await financeHelper.getFinanceTeam({
      search,
      status,
      ...(req.query.page !== undefined || req.query.limit !== undefined
        ? { page: req.query.page, limit: req.query.limit }
        : {}),
    });

    const flashErr = req.session?.financeTeamErr || null;
    const flashSuccess = req.session?.financeTeamSuccess || null;
    if (req.session) {
      req.session.financeTeamErr = null;
      req.session.financeTeamSuccess = null;
    }

    return res.render('admin/finance-team', {
      admins: true,
      financePanel: false,
      teacherPanel: false,
      currentPage: 'finance-team',
      members: data.members,
      stats: data.stats,
      pagination: data.pagination,
      filters: { search, status },
      capabilityOptions: CAPABILITY_LABELS,
      flashErr,
      flashSuccess,
    });
  } catch (err) {
    logger.error('Get Finance Team Error:', err.message);
    return res.status(500).render('error', { message: 'Unable to load Finance Team.' });
  }
});

// POST /finance-team/add
router.post('/finance-team/add', verifyLogin, requireCapability('manage_finance_team'), verifyCsrf, async (req, res) => {
  const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
  try {
    const member = await financeHelper.createFinanceMember(req.body, req.session.admin);
    logAudit(req, {
      action: 'finance_team.create',
      entityType: 'finance_member',
      entityId: member._id,
      entityName: member.email,
      message: `Created finance team account "${member.name}" (${member.email})`,
      metadata: { capabilities: member.capabilities, role: member.role },
    });

    if (isJson) {
      return res.json({ success: true, member, message: 'Finance team member added.' });
    }
    req.session.financeTeamSuccess = `Finance member "${member.name}" added successfully.`;
    return res.redirect('/finance-team');
  } catch (err) {
    logger.error('Create Finance Member Error:', err.message);
    if (isJson) {
      return res.status(400).json({ success: false, message: err.message });
    }
    req.session.financeTeamErr = err.message || 'Failed to add finance member.';
    return res.redirect('/finance-team');
  }
});

// POST /finance-team/:id/status
router.post(
  '/finance-team/:id/status',
  verifyLogin,
  requireCapability('manage_finance_team'),
  validateObjectIds(['id']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const updated = await financeHelper.updateFinanceMemberStatus(
        req.params.id,
        req.body.status || 'toggle',
        req.session.admin
      );
      logAudit(req, {
        action: 'finance_team.status_update',
        entityType: 'finance_member',
        entityId: updated._id,
        entityName: updated.email,
        message: `Updated finance member status to "${updated.status}"`,
        metadata: { status: updated.status },
      });

      if (isJson) {
        return res.json({ success: true, member: updated, message: `Status updated to ${updated.status}.` });
      }
      req.session.financeTeamSuccess = `${updated.name} is now ${updated.status}.`;
      return res.redirect('/finance-team');
    } catch (err) {
      logger.error('Update Finance Member Status Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      req.session.financeTeamErr = err.message || 'Failed to update status.';
      return res.redirect('/finance-team');
    }
  }
);

// POST /finance-team/:id/capabilities
router.post(
  '/finance-team/:id/capabilities',
  verifyLogin,
  requireCapability('manage_finance_team'),
  validateObjectIds(['id']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const updated = await financeHelper.updateFinanceMemberCapabilities(
        req.params.id,
        req.body.capabilities,
        req.session.admin
      );
      logAudit(req, {
        action: 'finance_team.capabilities_update',
        entityType: 'finance_member',
        entityId: updated._id,
        entityName: updated.email,
        message: `Updated capabilities for "${updated.email}"`,
        metadata: { capabilities: updated.capabilities },
      });

      if (isJson) {
        return res.json({ success: true, member: updated, message: 'Capabilities updated.' });
      }
      req.session.financeTeamSuccess = `Updated capabilities for ${updated.name}.`;
      return res.redirect('/finance-team');
    } catch (err) {
      logger.error('Update Finance Member Capabilities Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      req.session.financeTeamErr = err.message || 'Failed to update capabilities.';
      return res.redirect('/finance-team');
    }
  }
);

// POST /finance-team/:id/edit
router.post(
  '/finance-team/:id/edit',
  verifyLogin,
  requireCapability('manage_finance_team'),
  validateObjectIds(['id']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const updated = await financeHelper.updateFinanceMemberDetails(
        req.params.id,
        req.body,
        req.session.admin
      );
      logAudit(req, {
        action: 'finance_team.update',
        entityType: 'finance_member',
        entityId: updated._id,
        entityName: updated.email,
        message: `Updated finance member profile for "${updated.name}" (${updated.email})`,
        metadata: {
          role: updated.role,
          capabilities: updated.capabilities,
        },
      });

      if (isJson) {
        return res.json({ success: true, member: updated, message: 'Member details updated.' });
      }
      req.session.financeTeamSuccess = `Updated details for ${updated.name}.`;
      return res.redirect('/finance-team');
    } catch (err) {
      logger.error('Edit Finance Member Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      req.session.financeTeamErr = err.message || 'Failed to update finance member.';
      return res.redirect('/finance-team');
    }
  }
);

// POST /finance-team/:id/reset-password
router.post(
  '/finance-team/:id/reset-password',
  verifyLogin,
  requireCapability('manage_finance_team'),
  validateObjectIds(['id']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const updated = await financeHelper.resetFinanceMemberPassword(
        req.params.id,
        req.body.password || req.body.newPassword,
        req.session.admin
      );
      logAudit(req, {
        action: 'finance_team.password_reset',
        entityType: 'finance_member',
        entityId: updated._id,
        entityName: updated.email,
        message: `Reset password for finance member "${updated.name}" (${updated.email})`,
      });

      if (isJson) {
        return res.json({ success: true, member: updated, message: 'Password reset successfully.' });
      }
      req.session.financeTeamSuccess = `Password reset for ${updated.name}.`;
      return res.redirect('/finance-team');
    } catch (err) {
      logger.error('Reset Finance Member Password Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      req.session.financeTeamErr = err.message || 'Failed to reset password.';
      return res.redirect('/finance-team');
    }
  }
);

// POST /finance-team/:id/delete
router.post(
  '/finance-team/:id/delete',
  verifyLogin,
  requireCapability('manage_finance_team'),
  validateObjectIds(['id']),
  verifyCsrf,
  async (req, res) => {
    const isJson = Boolean(req.xhr || req.headers?.accept?.indexOf('json') > -1 || req.is?.('json'));
    try {
      const removed = await financeHelper.deleteFinanceMember(req.params.id, req.session.admin);
      logAudit(req, {
        action: 'finance_team.delete',
        entityType: 'finance_member',
        entityId: removed._id,
        entityName: removed.email,
        message: `Removed finance team member "${removed.name}" (${removed.email})`,
      });

      if (isJson) {
        return res.json({ success: true, member: removed, message: 'Finance team member removed.' });
      }
      req.session.financeTeamSuccess = `Removed finance member ${removed.name}.`;
      return res.redirect('/finance-team');
    } catch (err) {
      logger.error('Delete Finance Member Error:', err.message);
      if (isJson) {
        return res.status(400).json({ success: false, message: err.message });
      }
      req.session.financeTeamErr = err.message || 'Failed to remove finance member.';
      return res.redirect('/finance-team');
    }
  }
);

module.exports = router;
