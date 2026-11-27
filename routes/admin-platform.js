'use strict';

const express = require('express');
const router = express.Router();
const { ObjectId } = require('mongodb');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const db = require('../config/connection');
const collection = require('../config/collections');
const logger = require('../Helpers/logger');
const adminHelpers = require('../Helpers/admin-helper');
const teacherHelpers = require('../Helpers/teacher-helper');
const auditHelper = require('../Helpers/audit-helper');
const settingsHelper = require('../Helpers/settings-helper');
const emailService = require('../Helpers/email-service');
const announcementHelper = require('../Helpers/announcement-helper');
const learningSpaceHelper = require('../Helpers/learning-space-helper');
const notificationHelper = require('../Helpers/notification-helper');
const { requireCapability } = require('../Helpers/permissions-helper');
const {
  verifyAdminLogin: verifyLogin,
  verifyAdminOrTeacherLogin,
  verifySuperuser,
  regenerateSession
} = require('../middleware/auth');
const { verifyCsrf, rotateCsrfToken } = require('../middleware/csrf');
const { validateObjectIds } = require('../middleware/validation');
const { logAudit } = require('../middleware/audit');

const upload = multer({
  dest: path.join(__dirname, '../backups/uploads'),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const isJson = path.extname(file.originalname).toLowerCase() === '.json';
    cb(isJson ? null : new Error('Only .json backup files are accepted.'), isJson);
  }
});
const { reviveBackupValue, validateRestoreDocumentArray } = settingsHelper;

// SETTINGS PAGE
router.get('/settings', verifyLogin, verifySuperuser, async (req, res) => {
  try {
    let settings = await settingsHelper.getSettings();
    const emailHealth = emailService.checkHealth();

    res.render('admin/settings', {
      admins: true,
      currentPage: 'settings',
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Settings' }],
      adminUser: adminHelpers.sanitizeAdminForSession(req.session.admin),
      settings,
      emailHealth
    });

  } catch (err) {
    logger.error('Settings page error:', err.message);
    res.redirect('/');
  }
});


// UPDATE ACADEMY PROFILE
router.post('/update-settings', verifyLogin, verifySuperuser, async (req, res) => {
  try {

    await settingsHelper.updateAcademyProfile(req.body);

    logAudit(req, {
      action: 'settings.profile.update',
      entityType: 'settings',
      entityName: req.body.academyName,
      message: 'Academy profile updated'
    });

    res.json({
      status: true
    });

  } catch (err) {
    logger.info(err);

    res.json({
      status: false
    });
  }
});

// UPDATE ADMIN ACCOUNT PASSWORD
router.post('/admin/update-account', verifyLogin, async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmPassword } = req.body;
    if (!currentPassword || !newPassword || !confirmPassword) {
      return res.status(400).json({ status: false, message: 'All password fields are required' });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({ status: false, message: 'New password and confirm password do not match' });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ status: false, message: 'New password must be at least 8 characters long' });
    }

    const adminId = req.session.admin?._id;
    if (!adminId) {
      return res.status(401).json({ status: false, message: 'Admin session not found' });
    }

    const result = await adminHelpers.updateAdminPassword(adminId, currentPassword, newPassword);
    if (result.status) {
      logAudit(req, {
        action: 'admin.password.update',
        entityType: 'admin',
        entityId: adminId,
        message: 'Admin updated account password'
      });
    }
    return res.json(result);
  } catch (err) {
    logger.error('Update Admin Account Error:', err.message);
    return res.status(500).json({ status: false, message: 'Failed to update password' });
  }
});


// UPDATE THEME
router.post('/update-theme', verifyLogin, verifySuperuser, async (req, res) => {
  try {

    await settingsHelper.updateTheme(req.body.theme);

    logAudit(req, {
      action: 'settings.theme.update',
      entityType: 'settings',
      entityName: req.body.theme,
      message: 'Theme updated'
    });

    res.json({
      status: true
    });

  } catch (err) {
    logger.info(err);

    res.json({
      status: false
    });
  }
});
// EXPORT STUDENTS CSV
router.get('/export-students', verifyLogin, verifySuperuser, async (req, res) => {
  const file = await settingsHelper.exportStudentsCSV();
  logAudit(req, {
    action: 'backup.students.export',
    entityType: 'backup',
    message: 'Students CSV exported'
  });
  res.download(file, (err) => {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  });
});


// EXPORT COURSES JSON
router.get('/export-courses', verifyLogin, verifySuperuser, async (req, res) => {
  const file = await settingsHelper.exportCoursesJSON();
  logAudit(req, {
    action: 'backup.courses.export',
    entityType: 'backup',
    message: 'Courses JSON exported'
  });
  res.download(file, (err) => {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  });
});


// FULL BACKUP
router.get('/full-backup', verifyLogin, verifySuperuser, async (req, res) => {
  const file = await settingsHelper.fullBackup();
  logAudit(req, {
    action: 'backup.full.export',
    entityType: 'backup',
    message: 'Full backup exported'
  });
  res.download(file, (err) => {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  });
});


// COURSE BACKUP DOWNLOAD (ZIP)
router.get('/course/:id/backup', verifyLogin, verifySuperuser, validateObjectIds(['id']), async (req, res) => {
  try {
    const { downloadCourseBackup } = require('../Helpers/backup-helper');
    await downloadCourseBackup(req.params.id, res);

    logAudit(req, {
      action: 'backup.course.download',
      entityType: 'course',
      entityId: req.params.id,
      message: `Course backup downloaded (ZIP)`
    });
  } catch (err) {
    logger.info('Course Backup Error:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: err.message || 'Backup failed' });
    }
  }
});


router.post(
  '/restore-backup',
  verifyLogin,
  verifySuperuser,
  upload.single('backup'),
  verifyCsrf,
  async (req, res) => {
    const cleanupBackupUpload = () => {
      if (req.file?.path && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
    };

    try {
      if (!req.file) {
        return res.json({ status: false, message: 'No file uploaded.' });
      }

      // ── Security: only allow .json files ──
      const ext = path.extname(req.file.originalname).toLowerCase();
      if (ext !== '.json') {
        cleanupBackupUpload();
        return res.json({ status: false, message: 'Only .json backup files are accepted.' });
      }

      // ── Security: cap file size at 50 MB ──
      if (req.file.size > 50 * 1024 * 1024) {
        cleanupBackupUpload();
        return res.json({ status: false, message: 'Backup file too large (max 50 MB).' });
      }

      const raw = fs.readFileSync(req.file.path, 'utf8');
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        cleanupBackupUpload();
        return res.json({ status: false, message: 'Invalid JSON backup file.' });
      }

      // ── Validate expected shape ──
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        cleanupBackupUpload();
        return res.json({ status: false, message: 'Invalid backup structure.' });
      }

      const validKeys = new Set(['students', 'courses', 'settings', 'auditLogs', 'reservedUsernames']);
      const hasValidKey = Object.keys(data).some(k => validKeys.has(k));
      if (!hasValidKey) {
        cleanupBackupUpload();
        return res.json({ status: false, message: 'Unrecognised backup format.' });
      }

      // ── Restore collections (auditLogs intentionally excluded so audit history is never wiped) ──
      const restoreTargets = [
        ['students', collection.STUDENTS_COLLECTION],
        ['courses', collection.COURSE_COLLECTION],
        ['settings', collection.SETTINGS_COLLECTION],
        ['reservedUsernames', collection.RESERVED_USERNAMES_COLLECTION]
      ].filter(([key]) => Object.hasOwn(data, key));

      if (!restoreTargets.length) {
        cleanupBackupUpload();
        return res.json({ status: false, message: 'No restorable collections found in backup (audit logs are preserved).' });
      }

      // Validate and revive ALL collection payloads upfront before deleting any records
      const preparedCollections = new Map();
      try {
        for (const [key] of restoreTargets) {
          preparedCollections.set(key, validateRestoreDocumentArray(data[key], key));
        }
      } catch (validationErr) {
        cleanupBackupUpload();
        return res.json({ status: false, message: validationErr.message || 'Backup collections contain invalid documents.' });
      }

      const snapshots = new Map();
      try {
        for (const [key, collectionName] of restoreTargets) {
          const target = db.get().collection(collectionName);
          snapshots.set(collectionName, await target.find({}).toArray());
          const documents = preparedCollections.get(key);
          await target.deleteMany({});
          if (documents.length) await target.insertMany(documents);
        }
      } catch (restoreError) {
        for (const [, collectionName] of restoreTargets) {
          if (!snapshots.has(collectionName)) continue;
          const target = db.get().collection(collectionName);
          await target.deleteMany({});
          const snapshot = snapshots.get(collectionName) || [];
          if (snapshot.length) await target.insertMany(snapshot);
        }
        throw restoreError;
      }

      cleanupBackupUpload();

      logAudit(req, {
        action: 'backup.restore',
        entityType: 'backup',
        message: 'Backup restored (historical audit logs preserved)',
        metadata: {
          students: Array.isArray(data.students) ? data.students.length : 0,
          courses: Array.isArray(data.courses) ? data.courses.length : 0,
          settings: Array.isArray(data.settings) ? data.settings.length : 0,
          reservedUsernames: Array.isArray(data.reservedUsernames) ? data.reservedUsernames.length : 0,
          auditLogsPreserved: true
        }
      });

      res.json({ status: true });

    } catch (err) {
      logger.info('Restore Backup Error:', err.message);
      cleanupBackupUpload();
      res.json({ status: false, message: 'Restore failed.' });
    }
  }
);

// ═══════════════════════════════════════════════════
// EMAIL HEALTH MONITORING (superuser only)
// ═══════════════════════════════════════════════════
router.get('/email-health', verifyLogin, verifySuperuser, (req, res) => {
  try {
    const health = emailService.checkHealth();
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.json({ success: true, email: health });
    }
    res.render('admin/settings', {
      admins: true,
      currentPage: 'settings',
      emailHealth: health
    });
  } catch (err) {
    logger.error('Email Health Check Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to check email health' });
  }
});

router.post('/email-health/test', verifyLogin, verifySuperuser, async (req, res) => {
  try {
    const targetEmail = String(req.body.email || req.session?.admin?.Email || '').trim();
    if (!targetEmail || !targetEmail.includes('@')) {
      return res.status(400).json({ success: false, message: 'Valid recipient email required' });
    }

    const result = await emailService.sendTestEmail(targetEmail);
    logAudit(req, {
      action: 'email.test.sent',
      entityType: 'email',
      entityName: targetEmail,
      message: `Diagnostic test email sent (ID: ${result.messageId})`
    });

    res.json({ success: true, message: 'Diagnostic test email sent successfully', messageId: result.messageId });
  } catch (err) {
    logger.error('Email Test Send Error:', err.message);
    res.status(500).json({ success: false, message: err.message || 'Failed to send test email' });
  }
});

// ==========================================
// ANNOUNCEMENT MANAGEMENT SYSTEM (ADMIN)
// ==========================================

// 1. List Announcements
router.get('/announcements', verifyLogin, requireCapability(['manage_network', 'manage_courses', 'manage_settings']), async (req, res) => {
  try {
    const filters = {
      search: req.query.search || '',
      type: req.query.type || 'all',
      priority: req.query.priority || 'all',
      status: req.query.status || 'all',
      targetType: req.query.target || 'all',
      page: req.query.page || 1,
      limit: req.query.limit || 15,
      actor: req.session.admin
    };

    const result = await announcementHelper.getAnnouncements(filters);

    res.render('admin/announcements', {
      admins: true,
      currentPage: 'announcements',
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Announcements' }],
      announcements: result.announcements,
      total: result.total,
      page: result.page,
      totalPages: result.totalPages,
      filters
    });
  } catch (err) {
    logger.error('Get Announcements Error:', err.message);
    res.redirect('/');
  }
});

// 2. Create Announcement Form
router.get('/announcements/create', verifyLogin, requireCapability(['manage_network', 'manage_courses', 'manage_settings']), async (req, res) => {
  try {
    const [courses, spaces] = await Promise.all([
      db.get().collection(collection.COURSE_COLLECTION).find({}, { projection: { _id: 1, name: 1 } }).toArray(),
      db.get().collection(collection.LEARNING_SPACES_COLLECTION).find({ status: { $ne: 'archived' } }, { projection: { _id: 1, name: 1, code: 1 } }).toArray()
    ]);

    res.render('admin/add-announcement', {
      admins: true,
      currentPage: 'announcements',
      courses,
      spaces,
      isSuperuser: req.session.admin?.role === 'superuser'
    });
  } catch (err) {
    logger.error('Create Announcement Form Error:', err.message);
    res.redirect('/announcements');
  }
});

// 3. Create Announcement Handler
router.post('/announcements/create', verifyLogin, requireCapability(['manage_network', 'manage_courses', 'manage_settings']), async (req, res) => {
  try {
    const announcement = await announcementHelper.createAnnouncement(req.body, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Announcement created successfully!', announcementId: announcement._id });
    }
    res.redirect('/announcements');
  } catch (err) {
    logger.error('Create Announcement Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 4. View Announcement
router.get('/announcements/:id', verifyLogin, requireCapability(['manage_network', 'manage_courses', 'manage_settings']), validateObjectIds(['id']), async (req, res) => {
  try {
    const announcement = await announcementHelper.getAnnouncementById(req.params.id);
    if (!announcement) {
      return res.status(404).render('error', { message: 'Announcement not found.' });
    }

    const auditLogs = await auditHelper.getLogs({
      entityType: 'announcement',
      limit: 20
    });
    const entityLogs = auditLogs.filter(l => l.entityId === String(req.params.id));

    res.render('admin/view-announcement', {
      admins: true,
      currentPage: 'announcements',
      announcement,
      auditLogs: entityLogs
    });
  } catch (err) {
    logger.error('View Announcement Error:', err.message);
    res.redirect('/announcements');
  }
});

// 5. Edit Announcement Form
router.get('/announcements/:id/edit', verifyLogin, requireCapability(['manage_network', 'manage_courses', 'manage_settings']), validateObjectIds(['id']), async (req, res) => {
  try {
    const [announcement, courses, spaces] = await Promise.all([
      announcementHelper.getAnnouncementById(req.params.id),
      db.get().collection(collection.COURSE_COLLECTION).find({}, { projection: { _id: 1, name: 1 } }).toArray(),
      db.get().collection(collection.LEARNING_SPACES_COLLECTION).find({ status: { $ne: 'archived' } }, { projection: { _id: 1, name: 1, code: 1 } }).toArray()
    ]);

    if (!announcement) {
      return res.status(404).render('error', { message: 'Announcement not found.' });
    }

    res.render('admin/edit-announcement', {
      admins: true,
      currentPage: 'announcements',
      announcement,
      courses,
      spaces,
      isSuperuser: req.session.admin?.role === 'superuser'
    });
  } catch (err) {
    logger.error('Edit Announcement Form Error:', err.message);
    res.redirect('/announcements');
  }
});

// 6. Edit Announcement Handler
router.post('/announcements/:id/edit', verifyLogin, requireCapability(['manage_network', 'manage_courses', 'manage_settings']), validateObjectIds(['id']), async (req, res) => {
  try {
    await announcementHelper.updateAnnouncement(req.params.id, req.body, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Announcement updated successfully!' });
    }
    res.redirect(`/announcements/${req.params.id}`);
  } catch (err) {
    logger.error('Update Announcement Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 7. Publish Announcement
router.post('/announcements/:id/publish', verifyLogin, requireCapability(['manage_network', 'manage_courses', 'manage_settings']), validateObjectIds(['id']), async (req, res) => {
  try {
    await announcementHelper.publishAnnouncement(req.params.id, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Announcement published successfully!' });
    }
    res.redirect('/announcements');
  } catch (err) {
    logger.error('Publish Announcement Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 8. Unpublish Announcement
router.post('/announcements/:id/unpublish', verifyLogin, requireCapability(['manage_network', 'manage_courses', 'manage_settings']), validateObjectIds(['id']), async (req, res) => {
  try {
    await announcementHelper.unpublishAnnouncement(req.params.id, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Announcement unpublished successfully!' });
    }
    res.redirect('/announcements');
  } catch (err) {
    logger.error('Unpublish Announcement Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 9. Duplicate Announcement
router.post('/announcements/:id/duplicate', verifyLogin, requireCapability(['manage_network', 'manage_courses', 'manage_settings']), validateObjectIds(['id']), async (req, res) => {
  try {
    const clone = await announcementHelper.duplicateAnnouncement(req.params.id, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Announcement duplicated!', newId: clone._id });
    }
    res.redirect(`/announcements/${clone._id}/edit`);
  } catch (err) {
    logger.error('Duplicate Announcement Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 10. Delete Announcement
router.post('/announcements/:id/delete', verifyLogin, requireCapability(['manage_network', 'manage_courses', 'manage_settings']), validateObjectIds(['id']), async (req, res) => {
  try {
    await announcementHelper.deleteAnnouncement(req.params.id, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Announcement deleted successfully.' });
    }
    res.redirect('/announcements');
  } catch (err) {
    logger.error('Delete Announcement Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// ==========================================
// LEARNING SPACES MANAGEMENT (ADMIN)
// ==========================================

// 1. List Learning Spaces
router.get('/learning-spaces', verifyLogin, requireCapability(['manage_network', 'manage_courses']), async (req, res) => {
  try {
    const filters = {
      search: req.query.search || '',
      status: req.query.status || 'all',
      category: req.query.category || 'all',
      page: req.query.page || 1,
      limit: req.query.limit || 12
    };

    const result = await learningSpaceHelper.getLearningSpaces(filters);

    res.render('admin/learning-spaces', {
      admins: true,
      currentPage: 'learning-spaces',
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Learning Spaces' }],
      spaces: result.spaces,
      total: result.total,
      page: result.page,
      totalPages: result.totalPages,
      filters
    });
  } catch (err) {
    logger.error('Get Learning Spaces Error:', err.message);
    res.redirect('/');
  }
});

// 2. Create Learning Space Form
router.get('/learning-spaces/create', verifyLogin, requireCapability(['manage_network', 'manage_courses']), async (req, res) => {
  try {
    const teachers = await teacherHelpers.getAllTeachers();
    res.render('admin/add-learning-space', {
      admins: true,
      currentPage: 'learning-spaces',
      teachers
    });
  } catch (err) {
    logger.error('Create Space Form Error:', err.message);
    res.redirect('/learning-spaces');
  }
});

// 3. Create Learning Space Handler
router.post('/learning-spaces/create', verifyLogin, requireCapability(['manage_network', 'manage_courses']), async (req, res) => {
  try {
    const space = await learningSpaceHelper.createLearningSpace(req.body, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Learning space created successfully!', spaceId: space._id });
    }
    res.redirect(`/learning-spaces/${space._id}`);
  } catch (err) {
    logger.error('Create Learning Space Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 4. View Learning Space Dashboard
router.get('/learning-spaces/:id', verifyLogin, requireCapability(['manage_network', 'manage_courses']), validateObjectIds(['id']), async (req, res) => {
  try {
    const space = await learningSpaceHelper.getLearningSpaceById(req.params.id);
    if (!space) {
      return res.status(404).render('error', { message: 'Learning Space not found.' });
    }

    const [recentMembers, announcementsResult, allTeachers] = await Promise.all([
      learningSpaceHelper.getSpaceMembers(req.params.id, { limit: 6 }),
      announcementHelper.getAnnouncements({ targetType: 'learning_space', limit: 20 }),
      teacherHelpers.getAllTeachers()
    ]);

    const spaceAnnouncements = announcementsResult.announcements.filter(a => a.learningSpaceId?.toString() === String(req.params.id));

    res.render('admin/view-learning-space', {
      admins: true,
      currentPage: 'learning-spaces',
      space,
      recentMembers: recentMembers.members,
      announcements: spaceAnnouncements,
      allTeachers
    });
  } catch (err) {
    logger.error('View Learning Space Error:', err.message);
    res.redirect('/learning-spaces');
  }
});

// 5. Edit Learning Space Form
router.get('/learning-spaces/:id/edit', verifyLogin, requireCapability(['manage_network', 'manage_courses']), validateObjectIds(['id']), async (req, res) => {
  try {
    const space = await learningSpaceHelper.getLearningSpaceById(req.params.id);
    if (!space) {
      return res.status(404).render('error', { message: 'Learning Space not found.' });
    }

    res.render('admin/edit-learning-space', {
      admins: true,
      currentPage: 'learning-spaces',
      space
    });
  } catch (err) {
    logger.error('Edit Learning Space Form Error:', err.message);
    res.redirect('/learning-spaces');
  }
});

// 6. Edit Learning Space Handler
router.post('/learning-spaces/:id/edit', verifyLogin, requireCapability(['manage_network', 'manage_courses']), validateObjectIds(['id']), async (req, res) => {
  try {
    await learningSpaceHelper.updateLearningSpace(req.params.id, req.body, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Learning Space updated successfully.' });
    }
    res.redirect(`/learning-spaces/${req.params.id}`);
  } catch (err) {
    logger.error('Update Learning Space Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 7. Toggle Learning Space Status (archive / active)
router.post('/learning-spaces/:id/status', verifyLogin, requireCapability(['manage_network', 'manage_courses']), validateObjectIds(['id']), async (req, res) => {
  try {
    const newStatus = await learningSpaceHelper.archiveLearningSpace(req.params.id, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, status: newStatus });
    }
    res.redirect(`/learning-spaces/${req.params.id}`);
  } catch (err) {
    logger.error('Archive Learning Space Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 8. Delete Learning Space
router.post('/learning-spaces/:id/delete', verifyLogin, requireCapability(['manage_network', 'manage_courses']), validateObjectIds(['id']), async (req, res) => {
  try {
    await learningSpaceHelper.deleteLearningSpace(req.params.id, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Learning Space deleted successfully.' });
    }
    res.redirect('/learning-spaces');
  } catch (err) {
    logger.error('Delete Learning Space Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 9. Space Members Management Page
router.get('/learning-spaces/:id/members', verifyLogin, requireCapability(['manage_network', 'manage_courses']), validateObjectIds(['id']), async (req, res) => {
  try {
    const space = await learningSpaceHelper.getLearningSpaceById(req.params.id);
    if (!space) {
      return res.status(404).render('error', { message: 'Learning Space not found.' });
    }

    const filters = {
      search: req.query.search || '',
      role: req.query.role || 'all',
      page: req.query.page || 1,
      limit: req.query.limit || 20
    };

    const membersResult = await learningSpaceHelper.getSpaceMembers(req.params.id, filters);

    res.render('admin/learning-space-members', {
      admins: true,
      currentPage: 'learning-spaces',
      space,
      members: membersResult.members,
      total: membersResult.total,
      page: membersResult.page,
      totalPages: membersResult.totalPages,
      filters
    });
  } catch (err) {
    logger.error('Get Space Members Error:', err.message);
    res.redirect(`/learning-spaces/${req.params.id}`);
  }
});

// 10. Add Member to Space
router.post('/learning-spaces/:id/members/add', verifyLogin, requireCapability(['manage_network', 'manage_courses']), validateObjectIds(['id']), async (req, res) => {
  try {
    const { userId, role, bulkUserIds } = req.body;

    if (bulkUserIds) {
      const ids = String(bulkUserIds).split(',').map(s => s.trim()).filter(Boolean);
      const result = await learningSpaceHelper.addBulkMembersToSpace(req.params.id, ids, req.session.admin, req);
      if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
        return res.json({ success: true, ...result });
      }
      return res.redirect(`/learning-spaces/${req.params.id}/members`);
    }

    await learningSpaceHelper.addMemberToSpace(req.params.id, userId, role || 'member', req.session.admin, req);

    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Member added successfully.' });
    }
    res.redirect(`/learning-spaces/${req.params.id}/members`);
  } catch (err) {
    logger.error('Add Space Member Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 11. Remove Member from Space
router.post('/learning-spaces/:id/members/:userId/remove', verifyLogin, requireCapability(['manage_network', 'manage_courses']), validateObjectIds(['id', 'userId']), async (req, res) => {
  try {
    await learningSpaceHelper.removeMemberFromSpace(req.params.id, req.params.userId, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Member removed from learning space.' });
    }
    res.redirect(`/learning-spaces/${req.params.id}/members`);
  } catch (err) {
    logger.error('Remove Space Member Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 12. Assign Teacher to Space
router.post('/learning-spaces/:id/teachers/assign', verifyLogin, requireCapability(['manage_network', 'manage_courses']), validateObjectIds(['id']), async (req, res) => {
  try {
    const { teacherId } = req.body;
    await learningSpaceHelper.assignTeacherToSpace(req.params.id, teacherId, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Teacher assigned successfully.' });
    }
    res.redirect(`/learning-spaces/${req.params.id}`);
  } catch (err) {
    logger.error('Assign Space Teacher Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 13. Remove Teacher from Space
router.post('/learning-spaces/:id/teachers/:teacherId/remove', verifyLogin, requireCapability(['manage_network', 'manage_courses']), validateObjectIds(['id', 'teacherId']), async (req, res) => {
  try {
    await learningSpaceHelper.removeTeacherFromSpace(req.params.id, req.params.teacherId, req.session.admin, req);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Teacher removed from learning space.' });
    }
    res.redirect(`/learning-spaces/${req.params.id}`);
  } catch (err) {
    logger.error('Remove Space Teacher Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// ==========================================
// REAL-TIME NOTIFICATIONS & GLOBAL SEARCH API
// ==========================================

router.get('/api/notifications', verifyLogin, async (req, res) => {
  try {
    const lastSeen = req.session.adminNotificationsLastSeen || null;
    const [notifications, unreadCount] = await Promise.all([
      notificationHelper.getRecentNotifications(15),
      notificationHelper.getUnreadCount(lastSeen)
    ]);
    res.json({ success: true, notifications, unreadCount });
  } catch (err) {
    logger.error('Notifications API Error:', err.message);
    res.status(500).json({ success: false, message: err.message, notifications: [], unreadCount: 0 });
  }
});

router.post('/api/notifications/mark-read', verifyLogin, async (req, res) => {
  try {
    req.session.adminNotificationsLastSeen = new Date();
    res.json({ success: true, message: 'Notifications marked as read', unreadCount: 0 });
  } catch (err) {
    logger.error('Mark Read Error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/api/search', verifyLogin, requireCapability(['manage_network', 'manage_courses', 'moderate_content']), async (req, res) => {
  try {
    const query = String(req.query.q || '').trim();
    if (!query || query.length < 1) {
      return res.json({ success: true, results: [] });
    }
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    const dbConn = db.get();

    const [students, courses, teachers, spaces, posts, reports] = await Promise.all([
      dbConn.collection(collection.STUDENTS_COLLECTION).find(
        { $or: [{ Name: regex }, { Email: regex }, { username: regex }] },
        { projection: { Name: 1, Email: 1, username: 1, course: 1 } }
      ).limit(5).toArray().catch(() => []),

      dbConn.collection(collection.COURSE_COLLECTION).find(
        { courseName: regex },
        { projection: { courseName: 1, chapters: 1 } }
      ).limit(5).toArray().catch(() => []),

      dbConn.collection(collection.TEACHER_COLLECTION).find(
        { $or: [{ name: regex }, { email: regex }] },
        { projection: { name: 1, email: 1 } }
      ).limit(4).toArray().catch(() => []),

      dbConn.collection(collection.LEARNING_SPACES_COLLECTION).find(
        { name: regex },
        { projection: { name: 1, spaceType: 1 } }
      ).limit(4).toArray().catch(() => []),

      dbConn.collection(collection.COMMUNITY_POSTS_COLLECTION).find(
        { $or: [{ _id: regex }, { content: regex }, { title: regex }] },
        { projection: { content: 1, title: 1, authorId: 1, createdAt: 1 } }
      ).limit(3).toArray().catch(() => []),

      dbConn.collection(collection.COMMUNITY_REPORTS_COLLECTION).find(
        { $or: [{ _id: regex }, { entityId: regex }, { reason: regex }] },
        { projection: { reason: 1, entityType: 1, status: 1, entityId: 1 } }
      ).limit(3).toArray().catch(() => [])
    ]);

    const results = [];

    // Add courses
    courses.forEach(c => {
      results.push({
        type: 'Course',
        title: c.courseName,
        subtitle: `${c.chapters?.length || 0} chapters`,
        url: `/courses`,
        icon: 'fa-solid fa-book-open',
        badge: 'Course'
      });
    });

    // Add students
    students.forEach(s => {
      results.push({
        type: 'Student',
        title: s.Name || s.username || 'Student',
        subtitle: s.Email || (s.course?.[0]?.courseName || 'Registered Student'),
        url: `/edit-student/${s._id}`,
        icon: 'fa-solid fa-user-graduate',
        badge: 'Student'
      });
    });

    // Add teachers
    teachers.forEach(t => {
      results.push({
        type: 'Teacher',
        title: t.name || 'Teacher',
        subtitle: t.email || 'Faculty Member',
        url: `/teachers/${t._id}/edit`,
        icon: 'fa-solid fa-chalkboard-user',
        badge: 'Teacher'
      });
    });

    // Add spaces
    spaces.forEach(sp => {
      results.push({
        type: 'Space',
        title: sp.name || 'Learning Space',
        subtitle: sp.spaceType || 'Collaborative Room',
        url: `/learning-spaces/${sp._id}`,
        icon: 'fa-solid fa-shapes',
        badge: 'Space'
      });
    });

    // Add community posts
    posts.forEach(p => {
      const snippet = String(p.content || p.title || 'Community Post').trim().slice(0, 60);
      results.push({
        type: 'Community Post',
        title: snippet || 'Community Post',
        subtitle: `Post ID: ${String(p._id).slice(0, 8)}...`,
        url: `/admin/community/posts/${p._id}`,
        icon: 'fa-solid fa-comments',
        badge: 'Post'
      });
    });

    // Add community reports
    reports.forEach(r => {
      results.push({
        type: 'Community Report',
        title: `Report: ${String(r.reason || 'Flagged Content').slice(0, 50)}`,
        subtitle: `${r.entityType ? r.entityType.toUpperCase() : 'ITEM'} • Status: ${r.status || 'pending'}`,
        url: `/admin/community/reports/${r._id}`,
        icon: 'fa-solid fa-shield-halved',
        badge: 'Report'
      });
    });

    res.json({ success: true, results });
  } catch (err) {
    logger.error('Global Search API Error:', err.message);
    res.status(500).json({ success: false, message: err.message, results: [] });
  }
});

module.exports = router;
