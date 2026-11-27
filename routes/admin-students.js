'use strict';

const express = require('express');
const router = express.Router();
const path = require('path');
const { ObjectId } = require('mongodb');
const db = require('../config/connection');
const collection = require('../config/collections');
const logger = require('../Helpers/logger');
const courseHelpers = require('../Helpers/course-helper');
const studentHelpers = require('../Helpers/student-helper');
const usernameHelper = require('../Helpers/username-helper');
const networkHelper = require('../Helpers/network-helper');
const emailService = require('../Helpers/email-service');
const { requireCapability } = require('../Helpers/permissions-helper');
const { uploadStudent } = require('../config/multer');
const { uploadToS3 } = require('../config/s3-storage');
const { hasPaginationParams } = require('../Helpers/pagination-helper');
const {
  verifyAdminLogin: verifyLogin,
  verifyAdminOrTeacherLogin,
  verifySuperuser,
  regenerateSession
} = require('../middleware/auth');
const { verifyCsrf, rotateCsrfToken } = require('../middleware/csrf');
const { validateObjectIds } = require('../middleware/validation');
const { logAudit } = require('../middleware/audit');

router.get('/students', verifyLogin, requireCapability('manage_network'), function (req, res, next) {
  const filterType = req.query.view === 'enrolled'
    ? { enrolledOnly: true }
    : (req.query.view === 'canonical' ? { studentsOnly: true } : {});
  const paginated = hasPaginationParams(req.query);
  const options = paginated
    ? { ...filterType, page: req.query.page, limit: req.query.limit }
    : filterType;

  studentHelpers.getStudents(options).then((result) => {
    const students = paginated ? result.students : result;
    const pagination = paginated ? result.pagination : null;
    res.render('admin/students', {
      admins: true,
      currentPage: 'students',
      students,
      pagination,
      activeView: req.query.view || 'all',
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Academy' }, { label: 'Students & Learners' }]
    });
  }).catch((err) => {
    logger.info('Get Students Error:', err.message);
    res.redirect('/');
  });
});

router.get('/enrollments', verifyLogin, requireCapability('manage_network'), function (req, res, next) {
  const paginated = hasPaginationParams(req.query);
  const options = paginated ? { page: req.query.page, limit: req.query.limit } : {};

  studentHelpers.getEnrolledLearners(options).then((result) => {
    const students = paginated ? result.students : result;
    const pagination = paginated ? result.pagination : null;
    res.render('admin/students', {
      admins: true,
      currentPage: 'students',
      students,
      pagination,
      activeView: 'enrolled',
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Academy' }, { label: 'Course Enrollments' }]
    });
  }).catch((err) => {
    logger.info('Get Enrollments Error:', err.message);
    res.redirect('/');
  });
});

// ==========================================
// USERNAME MANAGEMENT SYSTEM
// ==========================================

const renderUsernamesDashboard = async (req, res) => {
  try {
    const health = await usernameHelper.getUsernameHealth();
    const queryResult = await usernameHelper.getUsersWithUsernames({
      search: req.query.search || '',
      claimStatus: req.query.claim || 'all',
      accountStatus: req.query.status || 'all',
      role: req.query.role || 'all',
      issueFilter: req.query.issue || 'all',
      page: req.query.page || 1,
      limit: req.query.limit || 20,
      sortField: req.query.sort || 'createdAt',
      sortDir: req.query.dir === 'asc' ? 1 : -1
    });

    res.render('admin/usernames', {
      admins: true,
      currentPage: 'usernames',
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Usernames' }],
      health,
      users: queryResult.users,
      pagination: {
        page: queryResult.page,
        totalPages: queryResult.totalPages,
        total: queryResult.total,
        limit: queryResult.limit
      },
      filters: {
        search: req.query.search || '',
        claim: req.query.claim || 'all',
        status: req.query.status || 'all',
        role: req.query.role || 'all',
        issue: req.query.issue || 'all',
        sort: req.query.sort || 'createdAt',
        dir: req.query.dir || 'desc'
      }
    });
  } catch (err) {
    logger.info('Get Usernames Dashboard Error:', err.message);
    res.redirect('/');
  }
};

router.get('/usernames', verifyLogin, requireCapability('manage_usernames'), renderUsernamesDashboard);
router.get('/admin/usernames', verifyLogin, requireCapability('manage_usernames'), renderUsernamesDashboard);

// API: Search & filter directory
router.get('/usernames/api/list', verifyLogin, requireCapability('manage_usernames'), async (req, res) => {
  try {
    const result = await usernameHelper.getUsersWithUsernames({
      search: req.query.search || '',
      claimStatus: req.query.claim || 'all',
      accountStatus: req.query.status || 'all',
      role: req.query.role || 'all',
      issueFilter: req.query.issue || 'all',
      page: req.query.page || 1,
      limit: req.query.limit || 20,
      sortField: req.query.sort || 'createdAt',
      sortDir: req.query.dir === 'asc' ? 1 : -1
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// API: Check availability
router.get('/usernames/api/check-availability', verifyLogin, requireCapability('manage_usernames'), async (req, res) => {
  try {
    const username = req.query.username || '';
    const excludeUserId = req.query.excludeUserId || null;
    const result = await usernameHelper.checkAvailability(username, excludeUserId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ available: false, reason: err.message });
  }
});

// API: Suggest generated username
router.post('/usernames/api/generate', verifyLogin, requireCapability('manage_usernames'), async (req, res) => {
  try {
    const { userId, name, email } = req.body;
    let userObj = { name, email };
    if (userId && ObjectId.isValid(userId)) {
      const found = await db.get().collection(collection.STUDENTS_COLLECTION).findOne({ _id: new ObjectId(userId) });
      if (found) userObj = found;
    }
    const suggestion = await usernameHelper.generateUsernameForUser(userObj, userId);
    res.json({ success: true, suggestion });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// API: Change username (Admin override with audit log)
router.post('/usernames/api/change/:id', verifyLogin, requireCapability('manage_usernames'), validateObjectIds(['id']), async (req, res) => {
  try {
    const { newUsername, reason } = req.body;
    const admin = req.session.admin || null;
    const result = await usernameHelper.changeUsername({
      userId: req.params.id,
      newUsername,
      reason,
      admin,
      req
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// API: Health diagnostics
router.get('/usernames/api/health', verifyLogin, requireCapability('manage_usernames'), async (req, res) => {
  try {
    const health = await usernameHelper.getUsernameHealth();
    res.json({ success: true, health });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// API: Resolve collision conflict
router.post('/usernames/api/resolve-conflict', verifyLogin, requireCapability('manage_usernames'), async (req, res) => {
  try {
    const { winnerUserId, loserUserId, loserNewUsername } = req.body;
    const admin = req.session.admin || null;
    const result = await usernameHelper.resolveConflict({
      winnerUserId,
      loserUserId,
      loserNewUsername,
      admin,
      req
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// API: Reserved keywords list
router.get('/usernames/api/reserved', verifyLogin, requireCapability('manage_usernames'), async (req, res) => {
  try {
    const search = req.query.search || '';
    const list = await usernameHelper.getReservedKeywordsList(search);
    res.json({ success: true, list });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// API: Add reserved keyword (Superuser only)
router.post('/usernames/api/reserved/add', verifyLogin, verifySuperuser, async (req, res) => {
  try {
    const { keyword, reason } = req.body;
    const admin = req.session.admin || null;
    const result = await usernameHelper.addReservedKeyword({ keyword, reason, admin, req });
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// API: Delete reserved keyword (Superuser only)
router.post('/usernames/api/reserved/delete', verifyLogin, verifySuperuser, async (req, res) => {
  try {
    const { keyword } = req.body;
    const admin = req.session.admin || null;
    const result = await usernameHelper.deleteReservedKeyword({ keyword, admin, req });
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// API: Bulk preview missing usernames
router.post('/usernames/api/bulk-preview', verifyLogin, requireCapability('manage_usernames'), async (req, res) => {
  try {
    const limit = Math.min(200, parseInt(req.body.limit, 10) || 50);
    const preview = await usernameHelper.bulkGenerateMissingPreview(limit);
    res.json({ success: true, preview });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// API: Bulk apply missing usernames
router.post('/usernames/api/bulk-apply', verifyLogin, requireCapability('manage_usernames'), async (req, res) => {
  try {
    const { candidates } = req.body;
    const admin = req.session.admin || null;
    const result = await usernameHelper.bulkGenerateMissingApply({ candidates, admin, req });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ✅ REGISTERED USERS (from user panel, no courses)
router.get('/registered-users', verifyLogin, requireCapability('manage_network'), async function (req, res) {
  try {
    const paginated = hasPaginationParams(req.query);
    const [usersResult, courses] = await Promise.all([
      studentHelpers.getRegisteredUsers(paginated ? { page: req.query.page, limit: req.query.limit } : {}),
      courseHelpers.getCourses(),
    ]);
    const users = paginated ? usersResult.users : usersResult;
    const pagination = paginated ? usersResult.pagination : null;

    res.render('admin/registered-users', {
      admins: true,
      currentPage: 'registered-users',
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Registered Users' }],
      users,
      pagination,
      courses
    });
  } catch (err) {
    logger.info('Registered Users Error:', err);
    res.redirect('/');
  }
});

// ✅ ASSIGN COURSE TO USER
router.post('/assign-course', verifyLogin, requireCapability('manage_course_assignments'), async function (req, res) {
  try {
    let userId = req.body.userId;
    let packageIds = Array.isArray(req.body.package) ? req.body.package : [req.body.package].filter(Boolean);
    packageIds = [...new Set(packageIds.filter(id => ObjectId.isValid(id)).map(String))];

    if (!ObjectId.isValid(userId) || !packageIds.length) {
      return res.status(400).json({ success: false, status: false, error: 'Invalid user or course selection.', message: 'Invalid user or course selection.' });
    }

    let courses = await db.get()
      .collection(collection.COURSE_COLLECTION)
      .find({ _id: { $in: packageIds.map(id => new ObjectId(id)) } })
      .toArray();

    if (courses.length !== packageIds.length) {
      return res.status(400).json({ status: false, error: 'One or more courses were not found.' });
    }

    const existingUser = await db.get()
      .collection(collection.STUDENTS_COLLECTION)
      .findOne({ _id: new ObjectId(userId) });

    if (!existingUser) {
      return res.status(404).json({ status: false, error: 'User not found.' });
    }

    let courseData = courses.map(course => {
      let totalClasses = 0;
      if (course.chapters) {
        course.chapters.forEach(chapter => {
          totalClasses += chapter.classes ? chapter.classes.length : 0;
        });
      }

      return {
        courseId: course._id.toString(),
        courseName: course.name,
        courseFee: course.Total_Fees,
        Start_Date: new Date(),
        End_Date: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000), // 90 days default
        duration: '90 days',
        learningProgress: {
          totalClasses,
          watchedClasses: 0,
          completionPercent: 0,
          streak: 0,
          averageWatchTime: 0,
          certificateEligible: false
        }
      };
    });

    const existingCourseMap = new Map(
      (existingUser.course || []).map(course => [String(course.courseId), course])
    );
    courseData.forEach(course => existingCourseMap.set(String(course.courseId), course));

    await db.get()
      .collection(collection.STUDENTS_COLLECTION)
      .updateOne(
        { _id: new ObjectId(userId) },
        {
          $set: {
            course: [...existingCourseMap.values()],
            package: [...new Set([
              ...(Array.isArray(existingUser.package) ? existingUser.package.map(String) : []),
              ...packageIds
            ])],
            "account_Status.isVerified": true,
            status: true
          }
        }
      );

    logAudit(req, {
      action: 'user.assign_course',
      entityType: 'user',
      entityId: userId,
      message: 'Courses assigned to registered user'
    });

    // Fire and forget email
    emailService.sendCourseAssignedEmail(existingUser, courseData).catch(err => {
      logger.error('Error sending course assigned email (async):', err);
    });

    res.json({ success: true, status: true, message: 'Courses assigned successfully' });
  } catch (err) {
    logger.info('Assign Course Error:', err);
    res.status(400).json({ success: false, status: false, error: err.message, message: err.message });
  }
});

// Normal Add Student page
router.get('/add-students', verifyLogin, requireCapability('manage_network'), async function (req, res) {

  let courses = await courseHelpers.getCourses();

  res.render('admin/add-students', {
    admins: true,
    courses,
    currentPage: 'students',
    breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Students', url: '/students' }, { label: 'Add Student' }]
  });

});


// Add Student from Course Students page (auto-select course)
router.get('/add-students/:courseId', verifyLogin, requireCapability('manage_network'), validateObjectIds(['courseId']), async function (req, res) {

  let courses = await courseHelpers.getCourses();

  res.render('admin/add-students', {
    admins: true,
    courses,
    selectedCourseId: req.params.courseId,
    currentPage: 'students',
    breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Students', url: '/students' }, { label: 'Add Student' }]
  });

});
router.post(
  '/add-students',
  verifyLogin,
  requireCapability('manage_network'),
  uploadStudent.single('image'),
  verifyCsrf,
  async (req, res) => {
    try {

      studentHelpers.addStudents(
        req.body,
        async (id, isNew) => {
          try {
            if (!id) {
              return res.status(400).send('Invalid student or course data');
            }

            // Upload student image to Firebase if provided
            if (req.file) {
              const ext = path.extname(req.file.originalname) || '.jpg';
              const destPath = `profiles/students/${id}${ext}`;
              const imageUrl = await uploadToS3(
                req.file.buffer,
                destPath,
                req.file.mimetype
              );
              await studentHelpers.updateStudentImage(id, imageUrl);
            }

            logAudit(req, {
              action: 'student.create',
              entityType: 'student',
              entityId: id,
              entityName: req.body.Name,
              message: 'Student added'
            });

            if (isNew) {
              // Fire and forget email
              emailService.sendWelcomeEmail(req.body).catch(err => {
                logger.error('Error sending welcome email (async):', err);
              });
            }

            const redirectCourseId = String(req.body.redirectCourseId || '').trim();
            if (redirectCourseId && ObjectId.isValid(redirectCourseId) && /^[0-9a-fA-F]{24}$/.test(redirectCourseId)) {
              return res.redirect('/' + redirectCourseId + '/students');
            }

            res.redirect('/students');

          } catch (err) {
            logger.info('Upload Error:', err);
            res.redirect('/students');
          }
        }
      );

    } catch (err) {
      logger.info('Add Student Error:', err);
      res.redirect('/students');
    }
  }
);

router.post('/delete-student/:id', verifyLogin, requireCapability('manage_network'), validateObjectIds(['id']), async (req, res) => {

  try {

    await studentHelpers.deleteStudent(req.params.id);

    logAudit(req, {
      action: 'student.delete',
      entityType: 'student',
      entityId: req.params.id,
      message: 'Student deleted'
    });

    res.json({ success: true });

  } catch (err) {
    logger.info(err);

    res.json({
      success: false,
      message: "Delete failed"
    });
  }

});

router.get('/edit-student/:id', verifyLogin, requireCapability('manage_network'), validateObjectIds(['id']), async (req, res) => {
  try {
    let student = await studentHelpers.getStudentById(req.params.id);
    if (!student) {
      return res.redirect('/students');
    }

    // Decorate username fields
    student.displayUsername = student.username ? `@${student.username}` : '';
    student.isClaimed = Boolean(student.usernameClaimed);

    const changedAt = student.usernameChangedAt ? new Date(student.usernameChangedAt) : null;
    student.lastChangedDate = changedAt
      ? changedAt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
      : 'Never';

    const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    student.isCooldownActive = Boolean(changedAt && (now - changedAt.getTime()) < fourteenDaysMs);
    student.cooldownDaysRemaining = student.isCooldownActive
      ? Math.ceil((fourteenDaysMs - (now - changedAt.getTime())) / (24 * 60 * 60 * 1000))
      : 0;

    let courses = await courseHelpers.getCourses();

    // Fetch username change history from audit logs
    const usernameHistory = await db.get()
      .collection(collection.AUDIT_LOG_COLLECTION)
      .find({
        entityId: String(student._id),
        action: { $in: ['ADMIN_USERNAME_CHANGED', 'USERNAME_CHANGED', 'USERNAME_CONFLICT_RESOLVED'] }
      })
      .sort({ createdAt: -1 })
      .limit(10)
      .toArray()
      .catch(() => []);

    usernameHistory.forEach(h => {
      h.formattedDate = h.createdAt
        ? new Date(h.createdAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
        : '—';
      h.changedBy = h.admin?.name || 'User';
      h.reason = h.metadata?.reason || h.message || '—';
    });

    res.render('admin/edit-student', {
      admins: true,
      student,
      courses,
      usernameHistory,
      currentPage: 'students',
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Students', url: '/students' }, { label: 'Edit Student' }]
    });
  } catch (err) {
    logger.info('GET Edit Student Error:', err.message);
    res.redirect('/students');
  }
});

router.post(
  '/edit-student/:id',
  verifyLogin,
  requireCapability('manage_network'),
  validateObjectIds(['id']),
  uploadStudent.single('image'),
  verifyCsrf,
  async (req, res) => {
    try {

      const updated = await studentHelpers.updateStudent(
        req.params.id,
        req.body
      );
      if (!updated) {
        return res.status(400).send('Invalid student or course data');
      }

      // Upload new student image to Firebase if provided
      if (req.file) {
        const ext = path.extname(req.file.originalname) || '.jpg';
        const destPath = `profiles/students/${req.params.id}${ext}`;
        const imageUrl = await uploadToS3(
          req.file.buffer,
          destPath,
          req.file.mimetype
        );
        await studentHelpers.updateStudentImage(req.params.id, imageUrl);
      }

      logAudit(req, {
        action: 'student.update',
        entityType: 'student',
        entityId: req.params.id,
        entityName: req.body.Name,
        message: 'Student updated'
      });

      res.redirect('/students');

    } catch (err) {
      logger.info('Edit Student Error:', err);
      res.redirect('/students');
    }
  }
);
// Protected with verifyLogin and requireCapability
router.post('/change-status/:id/:status', verifyLogin, requireCapability('manage_network'), validateObjectIds(['id']), (req, res) => {
  const studentId = req.params.id;
  const status = req.params.status === 'true';

  studentHelpers.changeStudentStatus(studentId, status)
    .then(() => {
      logAudit(req, {
        action: status ? 'student.access.approve' : 'student.access.block',
        entityType: 'student',
        entityId: studentId,
        message: status ? 'Student access approved' : 'Student access blocked'
      });
      res.json({ status: true });
    })
    .catch((err) => {
      logger.info('Change Status Error:', err.message);
      res.json({ status: false });
    });
});

// Protected with verifyLogin and requireCapability
router.post('/verify-account/:id', verifyLogin, requireCapability('manage_verification'), validateObjectIds(['id']), (req, res) => {
  const studentId = req.params.id;

  studentHelpers.verifyStudent(studentId)
    .then(() => {
      logAudit(req, {
        action: 'student.verify',
        entityType: 'student',
        entityId: studentId,
        message: 'Student account verified'
      });
      res.json({ status: true });
    })
    .catch((err) => {
      logger.info('Verify Student Error:', err.message);
      res.json({ status: false });
    });
});


// ==========================================
// NETWORK / PEOPLE MANAGEMENT (ADMIN)
// ==========================================

// 1. Network Directory
router.get('/network', verifyLogin, requireCapability('manage_network'), async (req, res) => {
  try {
    const filters = {
      search: req.query.search || '',
      role: req.query.role || 'all',
      status: req.query.status || 'all',
      isVerified: req.query.verified || 'all',
      courseId: req.query.courseId || '',
      spaceId: req.query.spaceId || '',
      page: req.query.page || 1,
      limit: req.query.limit || 20
    };

    const [stats, result, courses, spaces] = await Promise.all([
      networkHelper.getNetworkStats(),
      networkHelper.getNetworkUsers(filters),
      db.get().collection(collection.COURSE_COLLECTION).find({}, { projection: { _id: 1, name: 1 } }).toArray(),
      db.get().collection(collection.LEARNING_SPACES_COLLECTION).find({ status: { $ne: 'archived' } }, { projection: { _id: 1, name: 1, code: 1 } }).toArray()
    ]);

    res.render('admin/network', {
      admins: true,
      currentPage: 'network',
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Network' }],
      stats,
      records: result.records,
      total: result.total,
      page: result.page,
      totalPages: result.totalPages,
      filters,
      courses,
      spaces
    });
  } catch (err) {
    logger.error('Network Directory Error:', err.message);
    res.redirect('/');
  }
});

// 2. User Detail / Relationships View
router.get('/network/user/:id', verifyLogin, requireCapability('manage_network'), validateObjectIds(['id']), async (req, res) => {
  try {
    const details = await networkHelper.getNetworkUserDetails(req.params.id, req.query.role || '');
    if (!details) {
      return res.status(404).render('error', { message: 'User not found.' });
    }

    const spaces = await db.get().collection(collection.LEARNING_SPACES_COLLECTION).find({ status: 'active' }, { projection: { _id: 1, name: 1, code: 1 } }).toArray();

    res.render('admin/network-user', {
      admins: true,
      currentPage: 'network',
      ...details,
      availableSpaces: spaces
    });
  } catch (err) {
    logger.error('Network User Details Error:', err.message);
    res.redirect('/network');
  }
});

// 3. Update User Status (active / blocked)
router.post('/network/user/:id/status', verifyLogin, requireCapability('manage_network'), validateObjectIds(['id']), async (req, res) => {
  try {
    const isBlocked = req.body.isBlocked === 'true' || req.body.isBlocked === true;
    const isActive = req.body.isActive === 'true' || req.body.isActive === true;

    await networkHelper.updateUserAccountStatus(req.params.id, { isBlocked, isActive }, req.session.admin, req);

    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'User status updated successfully.' });
    }
    res.redirect(`/network/user/${req.params.id}`);
  } catch (err) {
    logger.error('Update User Status Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// Also support plural path
router.post('/network/users/:id/status', verifyLogin, requireCapability('manage_network'), validateObjectIds(['id']), async (req, res) => {
  try {
    const isBlocked = req.body.isBlocked === 'true' || req.body.isBlocked === true;
    const isActive = req.body.isActive === 'true' || req.body.isActive === true;

    await networkHelper.updateUserAccountStatus(req.params.id, { isBlocked, isActive }, req.session.admin, req);

    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'User status updated successfully.' });
    }
    res.redirect(`/admin/network/users/${req.params.id}`);
  } catch (err) {
    logger.error('Update User Status Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 4. Remove Relationship
router.post('/network/user/:id/relationship/remove', verifyLogin, requireCapability('manage_network'), validateObjectIds(['id']), async (req, res) => {
  try {
    const { targetId, relationshipType } = req.body;
    if (!targetId || !ObjectId.isValid(targetId)) {
      if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
        return res.status(400).json({ success: false, message: 'Valid target user ID is required.' });
      }
      return res.status(400).render('error', { message: 'Valid target user ID is required.' });
    }

    await networkHelper.removeRelationship({ userId: req.params.id, targetId, relationshipType }, req.session.admin, req);

    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Relationship removed.' });
    }
    res.redirect(`/network/user/${req.params.id}`);
  } catch (err) {
    logger.error('Remove Relationship Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

module.exports = router;
