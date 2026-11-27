'use strict';

const express = require('express');
const router = express.Router();
const path = require('path');
const logger = require('../Helpers/logger');
const teacherHelpers = require('../Helpers/teacher-helper');
const courseHelpers = require('../Helpers/course-helper');
const { requireCapability } = require('../Helpers/permissions-helper');
const { uploadTeacher } = require('../config/multer');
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

// ═══════════════════════════════════════════════════════
// ADMIN: TEACHERS MODULE
// ═══════════════════════════════════════════════════════

// LIST TEACHERS
router.get('/teachers', verifyLogin, requireCapability('manage_teachers'), async (req, res) => {
  try {
    const paginated = hasPaginationParams(req.query);
    const teachersResult = await teacherHelpers.getAllTeachers(
      paginated ? { page: req.query.page, limit: req.query.limit } : {}
    );
    const teachers = paginated ? teachersResult.teachers : teachersResult;
    const pagination = paginated ? teachersResult.pagination : null;

    res.render('admin/teachers', {
      admins: true,
      currentPage: 'teachers',
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Teachers' }],
      teachers,
      pagination
    });
  } catch (err) {
    logger.info('Teachers List Error:', err.message);
    res.redirect('/');
  }
});

// ADD TEACHER — ALIAS & FORM
router.get('/add-teacher', verifyLogin, requireCapability('manage_teachers'), (req, res) => res.redirect('/teachers/add'));
router.get('/teachers/add', verifyLogin, requireCapability('manage_teachers'), async (req, res) => {
  const courses = await courseHelpers.getCourses();
  res.render('admin/add-teacher', {
    admins: true,
    currentPage: 'teachers',
    courses
  });
});

// ADD TEACHER — POST
router.post('/teachers/add', verifyLogin, requireCapability('manage_teachers'), uploadTeacher.single('profileImage'), verifyCsrf, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: 'A valid name and email are required.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters.' });
    }

    const existing = await teacherHelpers.getTeacherByEmail(email);
    if (existing) {
      return res.status(400).json({ success: false, message: 'A teacher with this email already exists.' });
    }

    const data = { ...req.body, name, email, password };

    const teacher = await teacherHelpers.createTeacher(data);

    // Upload teacher profile image to Firebase if provided
    if (req.file) {
      const ext = path.extname(req.file.originalname) || '.jpg';
      const destPath = `profiles/teachers/${teacher._id}${ext}`;
      const imageUrl = await uploadToS3(
        req.file.buffer,
        destPath,
        req.file.mimetype
      );
      await teacherHelpers.updateTeacherImage(teacher._id, imageUrl);
    }

    logAudit(req, {
      action: 'teacher.create',
      entityType: 'teacher',
      entityId: teacher._id,
      entityName: teacher.email,
      message: 'Teacher created'
    });

    res.json({ success: true, message: 'Teacher created successfully', data: { id: teacher._id } });
  } catch (err) {
    logger.info('Add Teacher Error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

// EDIT TEACHER — FORM
router.get('/teachers/:id/edit', verifyLogin, requireCapability('manage_teachers'), validateObjectIds(['id']), async (req, res) => {
  try {
    const [teacher, courses] = await Promise.all([
      teacherHelpers.getTeacherById(req.params.id),
      courseHelpers.getCourses()
    ]);
    if (!teacher) return res.redirect('/teachers');

    res.render('admin/edit-teacher', {
      admins: true,
      currentPage: 'teachers',
      teacher,
      courses
    });
  } catch (err) {
    logger.info('Edit Teacher Form Error:', err.message);
    res.redirect('/teachers');
  }
});

const handleEditTeacher = async (req, res) => {
  try {
    if (req.body.email) {
      const email = String(req.body.email).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, message: 'A valid email is required.' });
      }
    }

    await teacherHelpers.updateTeacher(req.params.id, req.body);

    // Upload new teacher image to Firebase if provided
    if (req.file) {
      const ext = path.extname(req.file.originalname) || '.jpg';
      const destPath = `profiles/teachers/${req.params.id}_${Date.now()}${ext}`;
      const imageUrl = await uploadToS3(
        req.file.buffer,
        destPath,
        req.file.mimetype
      );
      await teacherHelpers.updateTeacherImage(req.params.id, imageUrl);
    }

    logAudit(req, {
      action: 'teacher.update',
      entityType: 'teacher',
      entityId: req.params.id,
      entityName: req.body.email,
      message: 'Teacher updated'
    });

    res.json({ success: true, message: 'Teacher updated successfully' });
  } catch (err) {
    logger.info('Update Teacher Error:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
};

// EDIT TEACHER — POST (supports both /teachers/:id/edit and /teachers/edit/:id)
router.post('/teachers/:id/edit', verifyLogin, requireCapability('manage_teachers'), validateObjectIds(['id']), uploadTeacher.single('profileImage'), verifyCsrf, handleEditTeacher);
router.post('/teachers/edit/:id', verifyLogin, requireCapability('manage_teachers'), validateObjectIds(['id']), uploadTeacher.single('profileImage'), verifyCsrf, handleEditTeacher);

const handleDeleteTeacher = async (req, res) => {
  try {
    const result = await teacherHelpers.deleteTeacher(req.params.id);
    if (!result || result.status === false) {
      return res.status(400).json({ success: false, status: false, message: result?.message || 'Failed to delete teacher' });
    }

    logAudit(req, {
      action: 'teacher.delete',
      entityType: 'teacher',
      entityId: req.params.id,
      message: 'Teacher deleted'
    });

    res.json({ success: true, status: true, message: 'Teacher deleted successfully' });
  } catch (err) {
    logger.info('Delete Teacher Error:', err.message);
    res.status(500).json({ success: false, status: false, message: err.message });
  }
};

// DELETE TEACHER (supports both /teachers/:id/delete and /teachers/delete/:id)
router.post('/teachers/:id/delete', verifyLogin, requireCapability('manage_teachers'), validateObjectIds(['id']), handleDeleteTeacher);
router.post('/teachers/delete/:id', verifyLogin, requireCapability('manage_teachers'), validateObjectIds(['id']), handleDeleteTeacher);

// DISABLE TEACHER
router.post('/teachers/:id/disable', verifyLogin, requireCapability('manage_teachers'), validateObjectIds(['id']), async (req, res) => {
  try {
    await teacherHelpers.setTeacherStatus(req.params.id, 'disabled');
    logAudit(req, { action: 'teacher.disable', entityType: 'teacher', entityId: req.params.id, message: 'Teacher disabled' });
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false });
  }
});

// ENABLE TEACHER
router.post('/teachers/:id/enable', verifyLogin, requireCapability('manage_teachers'), validateObjectIds(['id']), async (req, res) => {
  try {
    await teacherHelpers.setTeacherStatus(req.params.id, 'active');
    logAudit(req, { action: 'teacher.enable', entityType: 'teacher', entityId: req.params.id, message: 'Teacher enabled' });
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false });
  }
});

// ASSIGN COURSES — FORM
router.get('/teachers/:id/assign-courses', verifyLogin, requireCapability('manage_course_assignments'), validateObjectIds(['id']), async (req, res) => {
  try {
    const [teacher, courses] = await Promise.all([
      teacherHelpers.getTeacherById(req.params.id),
      courseHelpers.getCourses()
    ]);
    if (!teacher) return res.redirect('/teachers');

    res.render('admin/assign-courses', {
      admins: true,
      currentPage: 'teachers',
      teacher,
      courses
    });
  } catch (err) {
    logger.info('Assign Courses Form Error:', err.message);
    res.redirect('/teachers');
  }
});

// ASSIGN COURSES — POST
router.post('/teachers/:id/assign-courses', verifyLogin, requireCapability('manage_course_assignments'), validateObjectIds(['id']), async (req, res) => {
  try {
    let courseIds = req.body.courseIds;
    if (!courseIds) courseIds = [];
    if (!Array.isArray(courseIds)) courseIds = [courseIds];

    await teacherHelpers.assignCourses(req.params.id, courseIds);

    logAudit(req, {
      action: 'teacher.assign_courses',
      entityType: 'teacher',
      entityId: req.params.id,
      message: `Assigned ${courseIds.length} course(s) to teacher`
    });

    res.json({ success: true });
  } catch (err) {
    logger.info('Assign Courses Error:', err.message);
    res.json({ success: false, message: err.message });
  }
});

// VIEW TEACHER'S STUDENTS
router.get('/teachers/:id/students', verifyLogin, requireCapability('manage_teachers'), validateObjectIds(['id']), async (req, res) => {
  try {
    const teacher = await teacherHelpers.getTeacherById(req.params.id);
    if (!teacher) return res.redirect('/teachers');

    const paginated = hasPaginationParams(req.query);
    const studentsResult = await teacherHelpers.getTeacherStudents(
      req.params.id,
      paginated ? { page: req.query.page, limit: req.query.limit } : {}
    );
    const students = paginated ? studentsResult.students : studentsResult;
    const pagination = paginated ? studentsResult.pagination : null;

    res.render('admin/teacher-students', {
      admins: true,
      currentPage: 'teachers',
      teacher,
      students,
      pagination
    });
  } catch (err) {
    logger.info('Teacher Students Error:', err.message);
    res.redirect('/teachers');
  }
});

module.exports = router;
