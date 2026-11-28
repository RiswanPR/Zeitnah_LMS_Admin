const logger = require('../Helpers/logger');
var express = require('express');
var router = express.Router();
const teacherHelper = require('../Helpers/teacher-helper');
const { logAudit } = require('../middleware/audit');
const { validateObjectIds } = require('../middleware/validation');
const assignmentHelper = require('../Helpers/assignment-helper');
const courseHelper = require('../Helpers/course-helper');
const classHelper = require('../Helpers/class-helper');
const studentHelper = require('../Helpers/student-helper');
const announcementHelper = require('../Helpers/announcement-helper');
const learningSpaceHelper = require('../Helpers/learning-space-helper');
const { ObjectId } = require('mongodb');
const db = require('../config/connection');
const collection = require('../config/collections');
const { uploadTeacher, uploadStudent, uploadClass, uploadExercise } = require('../config/multer');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const parseForm = multer().none();
const { uploadToS3 } = require('../config/s3-storage');
const mediaHelper = require('../Helpers/media-helper');
const ffprobeStatic = require('ffprobe-static');
const { getVideoDurationInSeconds } = require('get-video-duration');
const { decorateClass, decorateCourse, decorateProfileImage } = require('../Helpers/image-url-helper');
const gamificationHelper = require('../Helpers/gamification-helper');
const financeLedgerHelper = require('../Helpers/finance-ledger-helper');
const { verifyCsrf } = require('../middleware/csrf');

// ═══════════════════════════════════════════════════
// GUARDS
// ═══════════════════════════════════════════════════

const verifyTeacherLogin = async (req, res, next) => {
  if (!req.session.teacherloggedIn || !req.session.teacher) {
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(401).json({ success: false, message: 'Unauthorized.' });
    }
    return res.redirect('/login');
  }

  try {
    const sessionTeacher = req.session.teacher;

    // Re-validate teacher record is still active (catches role revocations)
    if (sessionTeacher._id && ObjectId.isValid(sessionTeacher._id)) {
      const liveTeacher = await db.get()
        .collection(collection.TEACHER_COLLECTION)
        .findOne(
          { _id: new ObjectId(sessionTeacher._id) },
          { projection: { status: 1, userId: 1, email: 1 } }
        );

      if (!liveTeacher || liveTeacher.status === 'disabled' || liveTeacher.status === 'revoked') {
        // Teacher record disabled — educator role was revoked or account was disabled
        req.session.teacherloggedIn = false;
        delete req.session.teacher;
        if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
          return res.status(403).json({ success: false, message: 'Your educator account has been disabled. Contact an administrator.' });
        }
        req.session.loginErr = 'Your educator account has been disabled. Please contact the administrator.';
        return res.redirect('/login');
      }

      // For bridged educators: also check platform account is not blocked/suspended
      if (liveTeacher.userId) {
        const platformUser = await db.get()
          .collection(collection.STUDENTS_COLLECTION)
          .findOne(
            { _id: liveTeacher.userId },
            { projection: { account_Status: 1, primaryRole: 1 } }
          );

        if (platformUser) {
          const blocked = platformUser.account_Status?.isBlocked || platformUser.account_Status?.isSuspended;
          if (blocked) {
            req.session.teacherloggedIn = false;
            delete req.session.teacher;
            if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
              return res.status(403).json({ success: false, message: 'Your account has been suspended. Contact an administrator.' });
            }
            req.session.loginErr = 'Your account has been suspended. Please contact the administrator.';
            return res.redirect('/login');
          }
        }
      }
    }

    return next();
  } catch (err) {
    logger.error('verifyTeacherLogin state check error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1 || req.is?.('json') || ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      return res.status(503).json({ success: false, message: 'Authentication verification temporarily unavailable.' });
    }
    return res.status(503).render('error', { message: 'Service temporarily unavailable. Please try again shortly.' });
  }
};

const checkTeacherCourseOwnership = async (req, res, next) => {
  const courseId = req.params.courseId || req.params.id;
  const teacherId = req.session.teacher._id;
  const owns = await teacherHelper.teacherOwnsCourse(teacherId, courseId);
  if (!owns) {
    return res.status(403).render('error', { message: 'Access Denied — This course is not assigned to you.' });
  }
  next();
};

const checkTeacherStudentAccess = async (req, res, next) => {
  const studentId = req.params.id || req.params.studentId;
  const teacherId = req.session.teacher._id;
  const owns = await teacherHelper.teacherOwnsStudent(teacherId, studentId);
  if (!owns) {
    return res.status(403).render('error', { message: 'Access Denied — This student is not in your courses.' });
  }
  next();
};

// ═══════════════════════════════════════════════════
// INJECT TEACHER INTO ALL TEMPLATES
// ═══════════════════════════════════════════════════
router.use(async (req, res, next) => {
  try {
    if (req.session.teacher) {
      req.session.teacher = teacherHelper.sanitizeTeacherForSession(req.session.teacher);
      await decorateProfileImage(req.session.teacher, 'profileImage');
    }
  } catch (err) {
    logger.warn('Teacher session image signing warning:', err.message);
  }
  res.locals.admins = false;
  res.locals.financePanel = false;
  res.locals.sessionTeacher = req.session.teacher
    ? teacherHelper.sanitizeTeacherForSession(req.session.teacher)
    : null;
  res.locals.teacherPanel = true;
  next();
});

// ═══════════════════════════════════════════════════
// DASHBOARD
// ═══════════════════════════════════════════════════
router.get('/dashboard', verifyTeacherLogin, async (req, res) => {
  try {
    const teacher = req.session.teacher;
    const data = await teacherHelper.getTeacherDashboardData(teacher._id);
    const courses = await teacherHelper.getTeacherCourses(teacher._id);

    res.render('teacher/dashboard', {
      teacherPanel: true,
      currentPage: 'dashboard',
      teacher,
      dashboard: data,
      courses: courses.slice(0, 4)
    });
  } catch (err) {
    logger.error('Teacher Dashboard Error:', err.message);
    res.redirect('/login');
  }
});



// ═══════════════════════════════════════════════════
// MY COURSES
// ═══════════════════════════════════════════════════
router.get('/courses', verifyTeacherLogin, async (req, res) => {
  try {
    const teacher = req.session.teacher;
    const courses = await teacherHelper.getTeacherCourses(teacher._id);

    res.render('teacher/my-courses', {
      teacherPanel: true,
      currentPage: 'courses',
      teacher,
      courses
    });
  } catch (err) {
    logger.error('Teacher Courses Error:', err.message);
    res.redirect('/teacher/dashboard');
  }
});

// ═══════════════════════════════════════════════════
// COURSE DETAIL / CHAPTERS
// ═══════════════════════════════════════════════════
router.get('/courses/:id', verifyTeacherLogin, validateObjectIds(['id']), checkTeacherCourseOwnership, async (req, res) => {
  try {
    const teacher = req.session.teacher;
    const course = await courseHelper.getCourseById(req.params.id);
    if (!course) return res.redirect('/teacher/courses');

    const chapters = (course.chapters || []).sort((a, b) => a.order - b.order);

    res.render('teacher/course-detail', {
      teacherPanel: true,
      currentPage: 'courses',
      teacher,
      course,
      chapters
    });
  } catch (err) {
    logger.error('Teacher Course Detail Error:', err.message);
    res.redirect('/teacher/courses');
  }
});

router.get('/chapters/classes/:uniqueCode', verifyTeacherLogin, async (req, res) => {
  try {
    const course = await db.get()
      .collection(collection.COURSE_COLLECTION)
      .findOne({ 'chapters.uniqueCode': req.params.uniqueCode });

    if (!course) {
      return res.redirect('/teacher/courses');
    }

    const owns = await teacherHelper.teacherOwnsCourse(
      req.session.teacher._id,
      course._id
    );
    if (!owns) {
      return res.status(403).render('error', {
        message: 'Access Denied - This course is not assigned to you.'
      });
    }

    const chapter = await classHelper.getChapterClasses(req.params.uniqueCode);
    const courseType = course?.type || 'recording';

    res.render('teacher/classes', {
      teacherPanel: true,
      currentPage: 'courses',
      teacher: req.session.teacher,
      course,
      chapter,
      courseType
    });
  } catch (err) {
    logger.error('Teacher Classes Error:', err.message);
    res.redirect('/teacher/courses');
  }
});

// ═══════════════════════════════════════════════════
// EDIT CLASS (teacher)
// ═══════════════════════════════════════════════════
router.get('/chapters/edit-class/:chapterCode/:classId', verifyTeacherLogin, async (req, res) => {
  try {
    const { chapterCode, classId } = req.params;

    const course = await db.get()
      .collection(collection.COURSE_COLLECTION)
      .findOne({ 'chapters.uniqueCode': chapterCode });

    if (!course) {
      return res.redirect('/teacher/courses');
    }

    const owns = await teacherHelper.teacherOwnsCourse(req.session.teacher._id, course._id);
    if (!owns) {
      return res.status(403).render('error', { message: 'Access Denied - This course is not assigned to you.' });
    }

    const classData = await classHelper.getClass(chapterCode, classId);
    if (!classData) {
      return res.redirect(`/teacher/chapters/classes/${chapterCode}`);
    }

    const courseType = course?.type || 'recording';

    res.render('teacher/edit-class', {
      teachers: true,
      teacher: req.session.teacher,
      chapterCode,
      classData,
      courseType
    });
  } catch (err) {
    logger.error('Teacher Edit Class Page Error:', err.message);
    res.redirect('/teacher/courses');
  }
});

router.post('/chapters/edit-class/:chapterCode/:classId', verifyTeacherLogin, uploadClass.fields([{ name: 'video', maxCount: 1 }]), verifyCsrf, async (req, res) => {
  try {
    const { chapterCode, classId } = req.params;

    const course = await db.get()
      .collection(collection.COURSE_COLLECTION)
      .findOne({ 'chapters.uniqueCode': chapterCode });

    if (!course) {
      return res.redirect('/teacher/courses');
    }

    const owns = await teacherHelper.teacherOwnsCourse(req.session.teacher._id, course._id);
    if (!owns) {
      return res.status(403).send('Access Denied');
    }

    const data = req.body;
    const files = req.files;

    let newThumbnailUrl = req.body.coverImageUrl || null;
    if (newThumbnailUrl) {
      data.thumbnailUrl = newThumbnailUrl;
    }

    await classHelper.updateClass(chapterCode, classId, data, files);

    logAudit(req, {
      action: 'teacher.class.update',
      entityType: 'class',
      entityId: classId,
      entityName: data.title,
      message: 'Class updated by teacher'
    });

    res.redirect(`/teacher/chapters/classes/${chapterCode}`);
  } catch (err) {
    logger.error('Teacher Edit Class Error:', err.message);
    res.redirect(`/teacher/chapters/classes/${req.params.chapterCode}`);
  }
});

// ═══════════════════════════════════════════════════
// DELETE CLASS (teacher)
// ═══════════════════════════════════════════════════
router.post('/chapters/delete-class/:chapterCode/:classId', verifyTeacherLogin, async (req, res) => {
  try {
    const { chapterCode, classId } = req.params;

    const course = await db.get()
      .collection(collection.COURSE_COLLECTION)
      .findOne({ 'chapters.uniqueCode': chapterCode });

    if (!course) {
      return res.redirect('/teacher/courses');
    }

    const owns = await teacherHelper.teacherOwnsCourse(req.session.teacher._id, course._id);
    if (!owns) {
      return res.status(403).send('Access Denied');
    }

    await classHelper.deleteClass(chapterCode, classId);

    logAudit(req, {
      action: 'teacher.class.delete',
      entityType: 'class',
      entityId: classId,
      message: 'Class deleted by teacher',
      metadata: { chapterId: chapterCode }
    });

    res.redirect(`/teacher/chapters/classes/${chapterCode}`);
  } catch (err) {
    logger.error('Teacher Delete Class Error:', err.message);
    res.redirect(`/teacher/chapters/classes/${req.params.chapterCode}`);
  }
});

// ═══════════════════════════════════════════════════
// ADD CLASS (teacher)
// ═══════════════════════════════════════════════════
router.get('/chapters/add-class/:chapterCode', verifyTeacherLogin, async (req, res) => {
  try {
    const course = await db.get()
      .collection(collection.COURSE_COLLECTION)
      .findOne({ 'chapters.uniqueCode': req.params.chapterCode });

    if (!course) {
      return res.redirect('/teacher/courses');
    }

    const owns = await teacherHelper.teacherOwnsCourse(req.session.teacher._id, course._id);
    if (!owns) {
      return res.status(403).render('error', { message: 'Access Denied - This course is not assigned to you.' });
    }

    const courseType = course?.type || 'recording';

    res.render('teacher/add-class', {
      teacherPanel: true,
      teacher: req.session.teacher,
      chapterCode: req.params.chapterCode,
      courseName: course.name,
      courseType
    });
  } catch (err) {
    logger.error('Teacher Add Class View Error:', err.message);
    res.redirect('/teacher/courses');
  }
});

router.post(
  '/add-class',
  verifyTeacherLogin,
  uploadClass.fields([
    { name: 'video', maxCount: 1 }
  ]),
  verifyCsrf,
  async (req, res) => {
    const isAjax = req.xhr || req.headers['x-requested-with'] === 'XMLHttpRequest';

    try {
      const course = await db.get()
        .collection(collection.COURSE_COLLECTION)
        .findOne({ 'chapters.uniqueCode': req.body.chapterId });

      if (course) {
        const owns = await teacherHelper.teacherOwnsCourse(req.session.teacher._id, course._id);
        if (!owns) {
          if (req.files?.video?.[0]?.path && fs.existsSync(req.files.video[0].path)) {
            try { fs.unlinkSync(req.files.video[0].path); } catch (e) { }
          }
          return isAjax
            ? res.status(403).json({ success: false, error: 'Access Denied' })
            : res.status(403).send('Access Denied');
        }
      }

      if (!req.body.coverImageUrl) {
        if (req.files?.video?.[0]?.path && fs.existsSync(req.files.video[0].path)) {
          try { fs.unlinkSync(req.files.video[0].path); } catch (e) { }
        }
        const msg = 'Class cover image is required. Please select one from the Media Library.';
        return isAjax
          ? res.status(400).json({ success: false, error: msg })
          : res.status(400).send(msg);
      }

      let thumbnailUrl = req.body.coverImageUrl;

      if (req.files && req.files.video && req.files.video[0]) {
        const videoFile = req.files.video[0];
        const fileSizeMB = (videoFile.size / (1024 * 1024)).toFixed(2);
        const teacherEmail = req.session?.teacher?.Email || req.session?.teacher?._id || 'unknown';
        logger.info(`Teacher POST /add-class: Received video "${videoFile.originalname}" (${fileSizeMB} MB, ${videoFile.mimetype}) for chapter "${req.body.chapterId}" by teacher "${teacherEmail}"`);
      }

      let detectedDuration = 0;
      const clientDur = parseFloat(req.body.clientDuration);
      if (Number.isFinite(clientDur) && clientDur > 0 && clientDur <= 86400) {
        detectedDuration = Math.floor(clientDur);
        logger.info(`Teacher Upload: Using client-reported duration: ${detectedDuration} seconds`);
      } else {
        try {
          if (req.files && req.files.video && req.files.video[0]) {
            const videoFile = req.files.video[0];
            logger.info(`Teacher Upload: Extracting duration via ffprobe for ${videoFile.originalname} (${(videoFile.size / 1024 / 1024).toFixed(2)} MB)`);

            // Safe duration probe with 15s timeout to prevent hanging
            const durationPromise = getVideoDurationInSeconds(videoFile.path, ffprobeStatic.path);
            const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('ffprobe timed out after 15s')), 15000));
            const rawSeconds = await Promise.race([durationPromise, timeoutPromise]);
            detectedDuration = Math.floor(rawSeconds);

            logger.info(`Teacher Upload: Successfully extracted duration via ffprobe: ${detectedDuration} seconds`);
          }
        } catch (durationErr) {
          logger.error('Teacher Upload: Video duration extraction failed:', durationErr.message);
        }
      }

      const courseType = course?.type || 'recording';

      const bodyWithThumb = { ...req.body, thumbnailUrl, duration: detectedDuration, courseType };
      logger.info(`Teacher Upload: Initiating class processing for chapter "${req.body.chapterId}" (${courseType})`);
      const result = await classHelper.addClass(bodyWithThumb, req.files);

      if (!result.success) {
        return isAjax
          ? res.status(400).json({ success: false, error: result.error })
          : res.status(400).send(result.error);
      }

      const redirectUrl = '/teacher/chapters/classes/' + req.body.chapterId;

      return isAjax
        ? res.json({ success: true, redirect: redirectUrl })
        : res.redirect(redirectUrl);

    } catch (err) {
      if (req.files?.video?.[0]?.path && fs.existsSync(req.files.video[0].path)) {
        try { fs.unlinkSync(req.files.video[0].path); } catch (e) { }
      }
      logger.error('Teacher Add Class Route Error:', err.message);
      return isAjax
        ? res.status(500).json({ success: false, error: 'Failed to add class' })
        : res.status(500).send('Failed to add class');
    }
  }
);

// ═══════════════════════════════════════════════════
// ADD CHAPTER (teacher)
// ═══════════════════════════════════════════════════
router.post('/courses/:id/add-chapter', verifyTeacherLogin, validateObjectIds(['id']), checkTeacherCourseOwnership, parseForm, verifyCsrf, async (req, res) => {
  try {
    const courseId = req.params.id;
    const uniqueCode = Date.now() + courseId;

    await courseHelper.addChapter(
      { ...req.body, package: courseId },
      req.body.coverImageUrl || 'default-chapter.jpg',
      uniqueCode
    );

    res.redirect('/teacher/courses/' + courseId);
  } catch (err) {
    logger.error('Teacher Add Chapter Error:', err.message);
    res.redirect('/teacher/courses/' + req.params.id);
  }
});

// ═══════════════════════════════════════════════════
// EDIT CHAPTER (teacher)
// ═══════════════════════════════════════════════════
router.post('/courses/:courseId/chapters/:uniqueCode/edit', verifyTeacherLogin, validateObjectIds(['courseId']), checkTeacherCourseOwnership, parseForm, verifyCsrf, async (req, res) => {
  try {
    await courseHelper.updateChapterUltraSafe(
      req.params.courseId,
      req.params.uniqueCode,
      { ...req.body, package: req.params.courseId },
      req.body.coverImageUrl || null
    );
    res.redirect('/teacher/courses/' + req.params.courseId);
  } catch (err) {
    logger.error('Teacher Edit Chapter Error:', err.message);
    res.redirect('/teacher/courses/' + req.params.courseId);
  }
});

// ═══════════════════════════════════════════════════
// STUDENTS — LIST
// ═══════════════════════════════════════════════════
router.get('/tstudents', verifyTeacherLogin, async (req, res) => {
  try {
    const teacher = req.session.teacher;
    let students = await teacherHelper.getTeacherStudents(teacher._id);

    // Filters
    const { search, filter, course: filterCourse } = req.query;

    if (search) {
      const s = search.toLowerCase();
      students = students.filter(st =>
        (st.Name || st.name || '').toLowerCase().includes(s) ||
        (st.email || '').toLowerCase().includes(s) ||
        (st.Phone_Number || '').toString().includes(s)
      );
    }

    if (filter === 'active') {
      students = students.filter(st => st.isActive && !st.isBlocked);
    } else if (filter === 'blocked') {
      students = students.filter(st => st.isBlocked);
    } else if (filter === 'expired') {
      students = students.filter(st => !st.isActive && !st.isBlocked);
    }

    if (filterCourse) {
      students = students.filter(st =>
        (st.course || []).some(c => c.courseId === filterCourse)
      );
    }

    const courses = await teacherHelper.getTeacherCourses(teacher._id);

    res.render('teacher/students', {
      teacherPanel: true,
      currentPage: 'students',
      teacher,
      students,
      courses,
      query: req.query
    });
  } catch (err) {
    logger.error('Teacher Students Error:', err.stack);
    res.status(500).render('error', { message: 'An unexpected error occurred while loading students.' });
  }
});

// ═══════════════════════════════════════════════════
// ADD STUDENT — FORM (DISABLED)
// ═══════════════════════════════════════════════════
router.get('/tstudents/add', verifyTeacherLogin, (req, res) => {
  res.redirect('/teacher/tstudents');
});

// ═══════════════════════════════════════════════════
// ADD STUDENT — POST (DISABLED)
// ═══════════════════════════════════════════════════
router.post('/tstudents/add', verifyTeacherLogin, (req, res) => {
  res.status(403).json({ success: false, message: 'Access Denied: Teachers cannot add students.' });
});

// ═══════════════════════════════════════════════════
// BLOCK STUDENT
// ═══════════════════════════════════════════════════
router.post('/tstudents/:id/block', verifyTeacherLogin, validateObjectIds(['id']), checkTeacherStudentAccess, async (req, res) => {
  try {
    await studentHelper.changeStudentStatus(req.params.id, false); // false = block
    res.json({ success: true });
  } catch (err) {
    logger.error('Block Student Error:', err.message);
    res.json({ success: false });
  }
});

// ═══════════════════════════════════════════════════
// UNBLOCK STUDENT
// ═══════════════════════════════════════════════════
router.post('/tstudents/:id/unblock', verifyTeacherLogin, validateObjectIds(['id']), checkTeacherStudentAccess, async (req, res) => {
  try {
    await studentHelper.changeStudentStatus(req.params.id, true); // true = unblock
    res.json({ success: true });
  } catch (err) {
    logger.error('Unblock Student Error:', err.message);
    res.json({ success: false });
  }
});

// ═══════════════════════════════════════════════════
// EXTEND STUDENT ACCESS
// ═══════════════════════════════════════════════════
router.post('/tstudents/:id/extend', verifyTeacherLogin, validateObjectIds(['id']), checkTeacherStudentAccess, async (req, res) => {
  try {
    const { endDate } = req.body;
    if (!endDate) return res.json({ success: false, message: 'End date required' });
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid student' });
    }

    const parsedEndDate = new Date(endDate);
    if (Number.isNaN(parsedEndDate.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid end date' });
    }

    await db.get()
      .collection(collection.STUDENTS_COLLECTION)
      .updateOne(
        { _id: new ObjectId(req.params.id) },
        {
          $set: {
            End_Date: parsedEndDate,
            'account_Status.isActive': true,
            status: true
          }
        }
      );

    res.json({ success: true });
  } catch (err) {
    logger.error('Extend Access Error:', err.message);
    res.json({ success: false });
  }
});

// ═══════════════════════════════════════════════════
// ASSIGNMENTS — LIST & ACTIONS (DISABLED)
// ═══════════════════════════════════════════════════
router.get('/assignments*', verifyTeacherLogin, (req, res) => {
  res.redirect('/teacher/dashboard');
});

router.post('/assignments*', verifyTeacherLogin, (req, res) => {
  res.status(403).json({ success: false, message: 'Access Denied: Assignments functionality is disabled.' });
});

// ═══════════════════════════════════════════════════
// PROFILE — VIEW
// ═══════════════════════════════════════════════════
router.get('/profile', verifyTeacherLogin, async (req, res) => {
  try {
    const teacher = await teacherHelper.getTeacherById(req.session.teacher._id);

    res.render('teacher/profile', {
      teacherPanel: true,
      currentPage: 'profile',
      teacher
    });
  } catch (err) {
    logger.error('Teacher Profile Error:', err.message);
    res.redirect('/teacher/dashboard');
  }
});

// ═══════════════════════════════════════════════════
// PROFILE — UPDATE
// ═══════════════════════════════════════════════════
router.post('/profile/update', verifyTeacherLogin, uploadTeacher.single('profileImage'), verifyCsrf, async (req, res) => {
  try {
    const teacher = req.session.teacher;
    let profileImage = null;

    if (req.file) {
      // Upload to Firebase
      const ext = path.extname(req.file.originalname) || '.jpg';
      const destPath = `profiles/teachers/${teacher._id}_${Date.now()}${ext}`;
      profileImage = await uploadToS3(
        req.file.buffer,
        destPath,
        req.file.mimetype
      );
    }

    await teacherHelper.updateTeacherProfile(teacher._id, req.body, profileImage);

    // Refresh session
    const updated = await teacherHelper.getTeacherById(teacher._id);
    req.session.teacher = teacherHelper.sanitizeTeacherForSession(updated);

    res.json({ success: true });
  } catch (err) {
    logger.error('Update Profile Error:', err.message);
    res.json({ success: false, message: err.message });
  }
});

// ═══════════════════════════════════════════════════
// WATCH CLASS (PREVIEW WITH HIGH SECURITY)
// ═══════════════════════════════════════════════════
router.get('/watch-class/:chapterCode/:classId', verifyTeacherLogin, validateObjectIds(['classId']), async (req, res) => {
  try {
    const teacherId = req.session.teacher._id;
    const { chapterCode, classId } = req.params;

    const course = await db.get()
      .collection(collection.COURSE_COLLECTION)
      .findOne({ 'chapters.uniqueCode': chapterCode });

    if (!course) {
      return res.status(404).render('error', { message: 'Chapter not found.' });
    }

    const checkStudentId = req.session?.student?._id || req.query?.studentId;
    if (checkStudentId && ObjectId.isValid(checkStudentId)) {
      const feeAccess = await financeLedgerHelper.canAccessCourseByFee({
        studentId: checkStudentId,
        courseId: course._id
      });
      if (!feeAccess.allowed) {
        const denyMsg = feeAccess.reason || 'Access Denied — Course fee pending or enrollment expired.';
        if (req.xhr || req.headers?.accept?.indexOf('json') > -1) {
          return res.status(403).json({ success: false, message: denyMsg, accessStatus: feeAccess.accessStatus });
        }
        return res.status(403).render('error', {
          message: denyMsg
        });
      }
    }

    const owns = await teacherHelper.teacherOwnsCourse(teacherId, course._id);
    if (!owns) {
      return res.status(403).render('error', { message: 'Access Denied — This course is not assigned to you.' });
    }

    const chapter = course.chapters.find(ch => ch.uniqueCode === chapterCode);
    if (!chapter) {
      return res.status(404).render('error', { message: 'Chapter not found.' });
    }

    const classData = chapter.classes?.find(c => String(c._id) === String(classId));
    if (!classData) {
      return res.status(404).render('error', { message: 'Class not found.' });
    }

    await decorateCourse(course);
    await decorateClass(classData);

    res.render('teacher/watch-class', {
      teacherPanel: true,
      currentPage: 'courses',
      teacher: req.session.teacher,
      classData,
      course,
      chapter,
      chapterCode
    });
  } catch (err) {
    logger.error('Watch Class Error:', err.message);
    res.status(500).render('error', { message: 'Failed to load class.' });
  }
});

// ═══════════════════════════════════════════════════
// LOGOUT
// ═══════════════════════════════════════════════════
router.get('/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) logger.error('Teacher session destroy error:', err.message);
    res.clearCookie('zeitnah.sid');
    res.redirect('/login');
  });
});

// ═══════════════════════════════════════════════════
// MEDIA LIBRARY (COVER IMAGES)
// ═══════════════════════════════════════════════════
router.get('/cover-images', verifyTeacherLogin, async (req, res) => {
  try {
    // Only return active cover images for the teacher
    const query = { ...req.query, status: 'true' };
    const images = await mediaHelper.getCoverImages(query);
    res.json({ success: true, images });
  } catch (err) {
    logger.error('Teacher Cover Images Error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

// =================================
// UPDATE CHAPTERS ORDER (teacher)
// =================================
router.post('/courses/:courseId/chapters/update-order', verifyTeacherLogin, validateObjectIds(['courseId']), checkTeacherCourseOwnership, async (req, res) => {
  try {
    const { uniqueCodes } = req.body;
    if (Array.isArray(uniqueCodes)) {
      await courseHelper.updateChaptersOrder(req.params.courseId, uniqueCodes);
      return res.json({ success: true });
    }
    res.status(400).json({ success: false, message: 'Invalid data' });
  } catch (err) {
    logger.error('Teacher Update chapters order error:', err.message);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// =================================
// UPDATE CLASSES ORDER (teacher)
// =================================
router.post('/chapters/:chapterId/classes/update-order', verifyTeacherLogin, async (req, res) => {
  try {
    const { classIds } = req.body;
    if (!Array.isArray(classIds)) {
      return res.status(400).json({ success: false, message: 'Invalid data' });
    }

    // Security: check if teacher owns the course for this chapter
    const course = await db.get()
      .collection(collection.COURSE_COLLECTION)
      .findOne({ 'chapters.uniqueCode': req.params.chapterId });
    if (!course) return res.status(404).json({ success: false, message: 'Chapter not found' });

    const owns = await teacherHelper.teacherOwnsCourse(req.session.teacher._id, course._id);
    if (!owns) {
      return res.status(403).json({ success: false, message: 'Access Denied' });
    }

    await classHelper.updateClassesOrder(req.params.chapterId, classIds);
    res.json({ success: true });
  } catch (err) {
    logger.error('Teacher Update classes order error:', err.message);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// =================================
// TEACHER EXERCISE ROUTES
// =================================

// Middleware to check if teacher owns the course that contains the chapter
const checkTeacherChapterAccess = async (req, res, next) => {
  const chapterId = req.params.chapterId || req.body.chapterId;
  if (!chapterId) return res.status(400).send('Chapter ID required');
  try {
    const course = await db.get()
      .collection(collection.COURSE_COLLECTION)
      .findOne({ 'chapters.uniqueCode': chapterId });
    if (!course) return res.status(404).send('Chapter not found');

    const owns = await teacherHelper.teacherOwnsCourse(req.session.teacher._id, course._id);
    if (!owns) {
      return res.status(403).send('Access Denied — This chapter is not in your courses.');
    }
    next();
  } catch (err) {
    logger.error('Teacher Chapter Access Check Error:', err.message);
    res.status(500).send('Server Error');
  }
};

// 1. View exercises list
router.get(
  '/chapters/exercises/:chapterId/:classId',
  verifyTeacherLogin,
  validateObjectIds(['classId']),
  checkTeacherChapterAccess,
  async (req, res) => {
    try {
      const data = await courseHelper.getClassExercises(
        req.params.chapterId,
        req.params.classId
      );

      if (!data) {
        return res.redirect('/teacher/courses');
      }

      res.render(
        'teacher/view-exercises',
        {
          teacherPanel: true,
          currentPage: 'courses',
          teacher: req.session.teacher,
          chapterId: req.params.chapterId,
          classId: req.params.classId,
          classData: data.classData,
          chapter: data.chapter
        }
      );
    } catch (err) {
      logger.error('Teacher View Exercise Route Error:', err.message);
      res.redirect('/teacher/courses');
    }
  }
);

// 2. Add exercise page
router.get(
  '/add-exercise/:chapterId/:classId',
  verifyTeacherLogin,
  validateObjectIds(['classId']),
  checkTeacherChapterAccess,
  (req, res) => {
    res.render(
      'teacher/add-exercise',
      {
        teacherPanel: true,
        currentPage: 'courses',
        teacher: req.session.teacher,
        chapterId: req.params.chapterId,
        classId: req.params.classId
      }
    );
  }
);

// 3. Add exercise POST
router.post(
  '/add-exercise',
  verifyTeacherLogin,
  validateObjectIds(['classId']),
  checkTeacherChapterAccess,
  uploadExercise.single('file'),
  verifyCsrf,
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).send('File required');
      }

      const ext = path.extname(req.file.originalname).replace('.', '').toLowerCase();

      let type = '';
      if (ext === 'pdf') type = 'pdf';
      else if (ext === 'xls' || ext === 'xlsx') type = 'excel';
      else if (ext === 'dwg') type = 'autocad';
      else if (ext === 'zip') type = 'zip';

      if (!type) {
        return res.status(400).send('Unsupported exercise file type');
      }

      const destPath = `exercises/${Date.now()}-${Math.round(Math.random() * 1e9)}.${ext}`;
      const fileUrl = await uploadToS3(
        req.file.path || req.file.buffer,
        destPath,
        req.file.mimetype
      );

      const result = await courseHelper.addExercise(
        {
          chapterId: req.body.chapterId,
          classId: req.body.classId,
          title: req.body.title,
          type
        },
        fileUrl
      );

      if (!result) {
        if (req.xhr || req.headers['x-requested-with'] === 'XMLHttpRequest') {
          return res.status(500).json({ success: false, error: 'Failed to add exercise' });
        }
        return res.status(500).send('Failed to add exercise');
      }

      const redirectUrl = '/teacher/chapters/exercises/' + req.body.chapterId + '/' + req.body.classId;
      if (req.xhr || req.headers['x-requested-with'] === 'XMLHttpRequest') {
        return res.json({ success: true, redirect: redirectUrl });
      }

      res.redirect(redirectUrl);
    } catch (err) {
      logger.error('Teacher Add Exercise Error:', err.message);
      if (req.xhr || req.headers['x-requested-with'] === 'XMLHttpRequest') {
        return res.status(500).json({ success: false, error: err.message || 'Failed to add exercise' });
      }
      res.status(500).send('Failed to add exercise');
    }
  }
);

// 4. Edit exercise page
router.get(
  '/edit-exercise/:exerciseId/:chapterId/:classId',
  verifyTeacherLogin,
  validateObjectIds(['exerciseId', 'classId']),
  checkTeacherChapterAccess,
  async (req, res) => {
    try {
      const data = await courseHelper.getExercise(
        req.params.exerciseId,
        req.params.chapterId,
        req.params.classId
      );

      if (!data || !data.exercise) {
        return res.redirect(
          '/teacher/chapters/exercises/' +
          req.params.chapterId +
          '/' +
          req.params.classId
        );
      }

      res.render(
        'teacher/edit-exercise',
        {
          teacherPanel: true,
          currentPage: 'courses',
          teacher: req.session.teacher,
          exercise: data.exercise,
          chapterId: req.params.chapterId,
          classId: req.params.classId
        }
      );
    } catch (err) {
      logger.error('Teacher Edit Exercise Page Error:', err.message);
      res.redirect('/teacher/courses');
    }
  }
);

// 5. Edit exercise POST
router.post(
  '/edit-exercise',
  verifyTeacherLogin,
  validateObjectIds(['exerciseId', 'classId']),
  checkTeacherChapterAccess,
  uploadExercise.single('file'),
  verifyCsrf,
  async (req, res) => {
    try {
      let filePayload = null;
      if (req.file) {
        const ext = path.extname(req.file.originalname).replace('.', '').toLowerCase();
        const destPath = `exercises/${Date.now()}-${Math.round(Math.random() * 1e9)}.${ext}`;
        const newUrl = await uploadToS3(
          req.file.path || req.file.buffer,
          destPath,
          req.file.mimetype
        );
        filePayload = { newUrl, ext };
      }

      const updated = await courseHelper.updateExercise(
        req.body,
        filePayload
      );

      const redirectUrl = '/teacher/chapters/exercises/' + req.body.chapterId + '/' + req.body.classId;
      if (req.xhr || req.headers['x-requested-with'] === 'XMLHttpRequest') {
        return res.json({ success: true, redirect: redirectUrl });
      }

      res.redirect(redirectUrl);
    } catch (err) {
      logger.error('Teacher Edit Exercise Error:', err.message);
      if (req.xhr || req.headers['x-requested-with'] === 'XMLHttpRequest') {
        return res.status(500).json({ success: false, error: err.message || 'Failed to edit exercise' });
      }
      res.redirect(
        '/teacher/chapters/exercises/' +
        req.body.chapterId + '/' + req.body.classId
      );
    }
  }
);

// 6. Delete exercise
router.post(
  '/delete-exercise/:exerciseId/:chapterId/:classId',
  verifyTeacherLogin,
  validateObjectIds(['exerciseId', 'classId']),
  checkTeacherChapterAccess,
  async (req, res) => {
    try {
      await courseHelper.deleteExercise(
        req.params.exerciseId,
        req.params.chapterId,
        req.params.classId
      );

      res.redirect(
        '/teacher/chapters/exercises/' +
        req.params.chapterId +
        '/' +
        req.params.classId
      );
    } catch (err) {
      logger.error('Teacher Delete Exercise Error:', err.message);
      res.redirect(
        '/teacher/chapters/exercises/' +
        req.params.chapterId +
        '/' +
        req.params.classId
      );
    }
  }
);

// ═══════════════════════════════════════════════════
// TEACHER GAMIFICATION & LEADERBOARD
// ═══════════════════════════════════════════════════

// 1. Classroom Leaderboard (Learners in teacher's assigned courses)
router.get('/leaderboard', verifyTeacherLogin, async (req, res) => {
  try {
    const teacher = req.session.teacher;
    const assignedCourses = (teacher.assignedCourses || []).map(id => id.toString());

    if (!assignedCourses.length) {
      return res.render('teacher/leaderboard', {
        teacherPanel: true,
        currentPage: 'leaderboard',
        students: [],
        podium: [],
        pagination: { page: 1, limit: 25, total: 0, totalPages: 1 },
        kpis: { totalStudents: 0, activeStudents: 0, totalPoints: 0, averagePoints: 0 },
        filters: {}
      });
    }

    const { page, limit, search } = req.query;
    const data = await gamificationHelper.getGlobalLeaderboard({
      page,
      limit,
      search,
      courseId: assignedCourses.length === 1 ? assignedCourses[0] : null,
      status: 'active'
    });

    const studentsCol = db.get().collection(collection.STUDENTS_COLLECTION);
    const totalTeacherStudents = await studentsCol.countDocuments({
      'course.courseId': { $in: assignedCourses }
    });

    res.render('teacher/leaderboard', {
      teacherPanel: true,
      currentPage: 'leaderboard',
      students: data.students,
      podium: data.podium,
      pagination: data.pagination,
      kpis: {
        totalStudents: totalTeacherStudents,
        activeStudents: data.kpis.activeStudents,
        totalPoints: data.kpis.totalPoints,
        averagePoints: data.kpis.averagePoints
      },
      filters: { search }
    });
  } catch (err) {
    logger.error('Teacher leaderboard error:', err.message);
    res.status(500).render('error', { message: 'Unable to load classroom leaderboard.' });
  }
});

// 2. Specific Course Leaderboard (Assigned courses only)
router.get(
  '/leaderboard/course/:courseId',
  verifyTeacherLogin,
  validateObjectIds(['courseId']),
  checkTeacherCourseOwnership,
  async (req, res) => {
    try {
      const { courseId } = req.params;
      const { page, limit, search, sort } = req.query;
      const data = await gamificationHelper.getCourseLeaderboard(courseId, { page, limit, search, sort });

      res.render('teacher/course-leaderboard', {
        teacherPanel: true,
        currentPage: 'leaderboard',
        course: data.course,
        students: data.students,
        podium: data.podium,
        pagination: data.pagination,
        kpis: data.kpis,
        filters: { search, sort }
      });
    } catch (err) {
      logger.error('Teacher course leaderboard error:', err.message);
      res.status(500).render('error', { message: 'Unable to load course leaderboard.' });
    }
  }
);

// 3. Student Gamification Profile (Teacher's students only)
router.get(
  '/leaderboard/student/:studentId',
  verifyTeacherLogin,
  validateObjectIds(['studentId']),
  checkTeacherStudentAccess,
  async (req, res) => {
    try {
      const { studentId } = req.params;
      const data = await gamificationHelper.getStudentGamificationProfile(studentId);

      res.render('teacher/student-gamification', {
        teacherPanel: true,
        currentPage: 'leaderboard',
        student: data.student,
        gamification: data.gamification,
        enrolledCourses: data.enrolledCourses,
        timeline: data.timeline
      });
    } catch (err) {
      logger.error('Teacher student gamification error:', err.message);
      res.status(500).render('error', { message: 'Unable to load student gamification profile.' });
    }
  }
);

// ═══════════════════════════════════════════════════
// TEACHER ANNOUNCEMENTS
// ═══════════════════════════════════════════════════

// 1. List Announcements (scoped to teacher)
router.get('/announcements', verifyTeacherLogin, async (req, res) => {
  try {
    const teacher = req.session.teacher;
    const filters = {
      search: req.query.search || '',
      type: req.query.type || 'all',
      status: req.query.status || 'all',
      page: req.query.page || 1,
      limit: req.query.limit || 15,
      actor: teacher
    };

    const result = await announcementHelper.getAnnouncements(filters);

    res.render('teacher/announcements', {
      teacherPanel: true,
      currentPage: 'announcements',
      teacher,
      announcements: result.announcements,
      total: result.total,
      page: result.page,
      totalPages: result.totalPages,
      filters
    });
  } catch (err) {
    logger.error('Teacher Announcements Error:', err.message);
    res.redirect('/teacher/dashboard');
  }
});

// 2. Create Announcement Form (scoped to teacher's courses & spaces)
router.get('/announcements/create', verifyTeacherLogin, async (req, res) => {
  try {
    const teacher = req.session.teacher;
    const scope = await announcementHelper.getTeacherPermittedScope(teacher._id);

    res.render('teacher/add-announcement', {
      teacherPanel: true,
      currentPage: 'announcements',
      teacher,
      courses: scope.courses,
      spaces: scope.spaces
    });
  } catch (err) {
    logger.error('Teacher Create Announcement Form Error:', err.message);
    res.redirect('/teacher/announcements');
  }
});

// 3. Create Announcement Handler
router.post('/announcements/create', verifyTeacherLogin, async (req, res) => {
  try {
    const teacher = req.session.teacher;

    // Hard server-side security checks for teachers:
    if (req.body.isCritical === true || req.body.isCritical === 'true' || req.body.priority === 'critical') {
      return res.status(403).render('error', { message: 'Forbidden: Teachers are not permitted to create critical announcements.' });
    }
    if (!['course', 'learning_space'].includes(req.body.targetType)) {
      return res.status(403).render('error', { message: 'Forbidden: Teachers can only target assigned courses or learning spaces.' });
    }

    await announcementHelper.createAnnouncement(req.body, teacher, req);

    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Announcement posted successfully!' });
    }
    res.redirect('/teacher/announcements');
  } catch (err) {
    logger.error('Teacher Create Announcement Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 4. Edit Announcement Form (own announcements only)
router.get('/announcements/:id/edit', verifyTeacherLogin, validateObjectIds(['id']), async (req, res) => {
  try {
    const teacher = req.session.teacher;
    const announcement = await announcementHelper.getAnnouncementById(req.params.id);

    if (!announcement) {
      return res.status(404).render('error', { message: 'Announcement not found.' });
    }

    if (announcement.createdBy.toString() !== teacher._id.toString()) {
      return res.status(403).render('error', { message: 'Access Denied: You can only edit announcements created by you.' });
    }

    const scope = await announcementHelper.getTeacherPermittedScope(teacher._id);

    res.render('teacher/edit-announcement', {
      teacherPanel: true,
      currentPage: 'announcements',
      teacher,
      announcement,
      courses: scope.courses,
      spaces: scope.spaces
    });
  } catch (err) {
    logger.error('Teacher Edit Announcement Form Error:', err.message);
    res.redirect('/teacher/announcements');
  }
});

// 5. Edit Announcement Handler (own announcements only)
router.post('/announcements/:id/edit', verifyTeacherLogin, validateObjectIds(['id']), async (req, res) => {
  try {
    const teacher = req.session.teacher;

    if (req.body.isCritical === true || req.body.isCritical === 'true' || req.body.priority === 'critical') {
      return res.status(403).render('error', { message: 'Forbidden: Teachers cannot make announcements critical.' });
    }
    if (req.body.targetType && !['course', 'learning_space'].includes(req.body.targetType)) {
      return res.status(403).render('error', { message: 'Forbidden: Teachers can only target assigned courses or learning spaces.' });
    }

    await announcementHelper.updateAnnouncement(req.params.id, req.body, teacher, req);

    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Announcement updated successfully.' });
    }
    res.redirect('/teacher/announcements');
  } catch (err) {
    logger.error('Teacher Update Announcement Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// 6. Delete Announcement Handler (own announcements only)
router.post('/announcements/:id/delete', verifyTeacherLogin, validateObjectIds(['id']), async (req, res) => {
  try {
    const teacher = req.session.teacher;
    await announcementHelper.deleteAnnouncement(req.params.id, teacher, req);

    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.json({ success: true, message: 'Announcement deleted successfully.' });
    }
    res.redirect('/teacher/announcements');
  } catch (err) {
    logger.error('Teacher Delete Announcement Error:', err.message);
    if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(400).render('error', { message: err.message });
  }
});

// ═══════════════════════════════════════════════════
// TEACHER LEARNING SPACES
// ═══════════════════════════════════════════════════

// 1. List Assigned Learning Spaces
router.get('/learning-spaces', verifyTeacherLogin, async (req, res) => {
  try {
    const teacher = req.session.teacher;
    const spaces = await learningSpaceHelper.getSpacesForTeacher(teacher._id);

    res.render('teacher/learning-spaces', {
      teacherPanel: true,
      currentPage: 'learning-spaces',
      teacher,
      spaces
    });
  } catch (err) {
    logger.error('Teacher Learning Spaces Error:', err.message);
    res.redirect('/teacher/dashboard');
  }
});

// 2. View Learning Space (must be assigned to teacher)
router.get('/learning-spaces/:id', verifyTeacherLogin, validateObjectIds(['id']), async (req, res) => {
  try {
    const teacher = req.session.teacher;
    const isAssigned = await learningSpaceHelper.isTeacherAssignedToSpace(teacher._id, req.params.id);

    if (!isAssigned) {
      return res.status(403).render('error', { message: 'Access Denied: You are not assigned to this learning space.' });
    }

    const [space, membersResult, announcementsResult] = await Promise.all([
      learningSpaceHelper.getLearningSpaceById(req.params.id),
      learningSpaceHelper.getSpaceMembers(req.params.id, { limit: 20 }),
      announcementHelper.getAnnouncements({ targetType: 'learning_space', limit: 10, actor: teacher })
    ]);

    const spaceAnnouncements = announcementsResult.announcements.filter(a => a.learningSpaceId?.toString() === String(req.params.id));

    res.render('teacher/view-learning-space', {
      teacherPanel: true,
      currentPage: 'learning-spaces',
      teacher,
      space,
      members: membersResult.members,
      announcements: spaceAnnouncements
    });
  } catch (err) {
    logger.error('Teacher View Learning Space Error:', err.message);
    res.redirect('/teacher/learning-spaces');
  }
});

module.exports = router;

