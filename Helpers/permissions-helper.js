/**
 * Zeitnah Admin Panel — Permissions & Authorization Helper
 * Implements server-side capability resolution for administrator roles.
 */

const FINANCE_CAPABILITIES = [
  'manage_finance_team',
  'manage_course_pricing',
  'record_payments',
  'enforce_fee_access',
  'view_finance_reports'
];

const ROLE_CAPABILITIES = {
  superuser: [
    'manage_all',
    'assign_educator',
    'manage_network',
    'manage_account_status',
    'manage_user_sessions',
    'manage_usernames',
    'manage_verification',
    'view_verification_evidence',
    'manage_businesses',
    'review_businesses',
    'approve_businesses',
    'suspend_businesses',
    'restore_businesses',
    'delete_businesses',
    'transfer_business_ownership',
    'view_business_members',
    'manage_jobs',
    'moderate_jobs',
    'view_job_reports',
    'view_employer_data',
    'view_matching_data',
    'moderate_content',
    'manage_ai_config',
    'view_ai_metrics',
    'manage_taxonomy',
    'manage_settings',
    'view_audit_logs',
    'view_system_errors',
    'system_reconciliation',
    'manage_courses',
    'manage_classes',
    'manage_teachers',
    'manage_course_assignments',
    ...FINANCE_CAPABILITIES
  ],
  finance_admin: [
    ...FINANCE_CAPABILITIES,
    'view_audit_logs'
  ],
  finance: [
    ...FINANCE_CAPABILITIES,
    'view_audit_logs'
  ],
  admin: [
    'manage_network',
    'manage_account_status',
    'manage_usernames',
    'manage_verification',
    'manage_businesses',
    'review_businesses',
    'approve_businesses',
    'suspend_businesses',
    'restore_businesses',
    'delete_businesses',
    'view_business_members',
    'manage_jobs',
    'moderate_jobs',
    'view_job_reports',
    'view_employer_data',
    'view_matching_data',
    'moderate_content',
    'manage_ai_config',
    'view_ai_metrics',
    'manage_taxonomy',
    'manage_settings',
    'view_audit_logs',
    'view_system_errors',
    'manage_courses',
    'manage_classes',
    'manage_teachers',
    'manage_course_assignments'
  ],
  network_admin: [
    'manage_network',
    'assign_educator',
    'manage_account_status',
    'manage_user_sessions',
    'manage_usernames',
    'manage_verification',
    'manage_taxonomy',
    'view_audit_logs'
  ],
  verification_admin: [
    'manage_verification',
    'view_verification_evidence',
    'manage_network',
    'view_audit_logs'
  ],
  business_admin: [
    'manage_businesses',
    'review_businesses',
    'approve_businesses',
    'suspend_businesses',
    'restore_businesses',
    'view_business_members',
    'view_employer_data',
    'view_audit_logs'
  ],
  jobs_admin: [
    'manage_jobs',
    'moderate_jobs',
    'view_job_reports',
    'view_employer_data',
    'view_matching_data',
    'moderate_content',
    'view_audit_logs'
  ],
  moderation_admin: [
    'moderate_content',
    'moderate_jobs',
    'view_job_reports',
    'view_audit_logs'
  ],
  ai_admin: [
    'manage_ai_config',
    'view_ai_metrics',
    'manage_taxonomy',
    'view_audit_logs'
  ],
  system_admin: [
    'view_system_errors',
    'manage_settings',
    'view_audit_logs',
    'view_ai_metrics'
  ]
};

const hasCapability = (admin, capability) => {
  if (!admin) return false;
  const role = (admin.role || 'admin').toLowerCase();

  // Superuser has all permissions
  if (role === 'superuser') return true;

  // Support custom/explicit capabilities attached directly to session admin
  if (Array.isArray(admin.capabilities)) {
    if (admin.capabilities.includes('manage_all') || admin.capabilities.includes(capability)) {
      return true;
    }
  }

  const capabilities = ROLE_CAPABILITIES[role] || [];
  return capabilities.includes(capability) || capabilities.includes('manage_all');
};

const getAdminCapabilities = (admin) => {
  if (!admin) return [];
  const role = (admin.role || 'admin').toLowerCase();
  if (role === 'superuser') {
    return ROLE_CAPABILITIES.superuser;
  }
  return ROLE_CAPABILITIES[role] || [];
};

const hasFinanceAccess = (user) => {
  if (!user) return false;
  const role = String(user.role || '').toLowerCase();
  if (role === 'superuser' || role === 'finance_admin' || role === 'finance') {
    return true;
  }
  return FINANCE_CAPABILITIES.some((cap) => hasCapability(user, cap));
};

const requireCapability = (capability) => {
  const required = Array.isArray(capability) ? capability : [capability];
  return (req, res, next) => {
      const isFinanceScope = Boolean(
        req.baseUrl?.startsWith('/finance') ||
        req.originalUrl?.startsWith('/finance') ||
        res.locals?.financePanel
      );
      const actor = isFinanceScope
        ? (req.session?.finance || req.session?.admin)
        : req.session?.admin;

      if (!actor) {
        if (req.xhr || req.headers.accept?.indexOf('json') > -1 || req.method === 'POST') {
          return res.status(401).json({ success: false, message: 'Authentication required.' });
        }
        return res.redirect(isFinanceScope ? '/finance/login' : '/login');
      }

        if (!required.some((cap) => hasCapability(actor, cap))) {
          if (req.xhr || req.headers.accept?.indexOf('json') > -1 || req.method === 'POST') {
            return res.status(403).json({ success: false, message: 'Permission denied: Insufficient privileges.' });
          }
          return res.status(403).render('error', {
            message: `Access Denied: You do not have permission to perform this action (${required.join(' or ')}).`
          });
        }

        next();
      };
    };

    module.exports = {
      FINANCE_CAPABILITIES,
      ROLE_CAPABILITIES,
      hasCapability,
      hasFinanceAccess,
      getAdminCapabilities,
      requireCapability
    };
