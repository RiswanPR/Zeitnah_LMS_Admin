'use strict';

const express = require('express');
const router = express.Router();
const { ObjectId } = require('mongodb');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const ffprobeStatic = require('ffprobe-static');
const { getVideoDurationInSeconds } = require('get-video-duration');
const db = require('../config/connection');
const collection = require('../config/collections');
const logger = require('../Helpers/logger');
const courseHelpers = require('../Helpers/course-helper');
const financeLedgerHelper = require('../Helpers/finance-ledger-helper');
const classHelper = require('../Helpers/class-helper');
const mediaHelper = require('../Helpers/media-helper');
const { decorateClass, decorateCourse } = require('../Helpers/image-url-helper');
const { requireCapability } = require('../Helpers/permissions-helper');
const {
  uploadCourse,
  uploadChapter,
  uploadClass,
  uploadExercise,
  uploadCover
} = require('../config/multer');
const { uploadToS3 } = require('../config/s3-storage');
const {
  MAX_UNPAGINATED_LIMIT,
  hasPaginationParams,
  normalizePagination,
  buildPaginationMeta,
} = require('../Helpers/pagination-helper');
const {
  verifyAdminLogin: verifyLogin,
  verifyAdminOrTeacherLogin,
  verifySuperuser,
  regenerateSession
} = require('../middleware/auth');
const { verifyCsrf, rotateCsrfToken } = require('../middleware/csrf');
const { validateObjectIds } = require('../middleware/validation');
const { logAudit } = require('../middleware/audit');

// ===========================
// VIEW CHAPTERS
// ===========================
router.get(
  '/chapters',
  verifyLogin,
  requireCapability('manage_courses'),
  async (req, res) => {
    try {

      const chapters =
        await courseHelpers.getAllChapters();

      res.render(
        'admin/chapters',
        {
          admins: true,
          chapters,
          currentPage: 'chapters'
        }
      );

    } catch (err) {
      logger.info(
        'Get Chapters Error:',
        err.message
      );

      res.redirect('/');
    }
  }
);


// ===========================
// ADD CHAPTER PAGE
// ===========================
router.get(
  '/add-chapters',
  verifyLogin,
  requireCapability('manage_courses'),
  async (req, res) => {
    try {

      const courses =
        await courseHelpers.getCourses();

      res.render(
        'admin/add-chapters',
        {
          admins: true,
          courses
        }
      );

    } catch (err) {
      logger.info(
        'Get Add Chapter Error:',
        err.message
      );

      res.redirect('/');
    }
  }
);


// ===========================
// ADD CHAPTER
// ===========================
router.post(
  '/add-chapters',
  verifyLogin,
  requireCapability('manage_courses'),
  uploadChapter.none(),
  verifyCsrf,
  async (req, res) => {
    try {

      if (!req.body.coverImageUrl) {
        return res.status(400).send('Chapter cover image is required. Please select one from the Media Library.');
      }

      const uniqueCode = Date.now() + req.body.package;
      const imageUrl = req.body.coverImageUrl;

      await courseHelpers.addChapter(
        req.body,
        imageUrl,
        uniqueCode
      );

      logAudit(req, {
        action: 'chapter.create',
        entityType: 'chapter',
        entityId: uniqueCode,
        entityName: req.body.title,
        message: 'Chapter added',
        metadata: { courseId: req.body.package }
      });

      logger.info('✅ Chapter added');
      res.redirect('/chapters');

    } catch (err) {
      logger.info('Add Chapter Error:', err.message);
      res.status(500).send('Failed to add chapter');
    }
  }
);


// ===========================
// DELETE CHAPTER
// ===========================
router.post(
  '/delete-chapter/:courseId/:uniqueCode',
  verifyLogin,
  requireCapability('manage_courses'),
  validateObjectIds(['courseId']),
  async (req, res) => {
    try {

      const response =
        await courseHelpers.deleteChapter(
          req.params.courseId,
          req.params.uniqueCode
        );

      if (response.status) {
        logAudit(req, {
          action: 'chapter.delete',
          entityType: 'chapter',
          entityId: req.params.uniqueCode,
          message: 'Chapter deleted',
          metadata: {
            courseId: req.params.courseId
          }
        });
      }

      if (!response.status) {
        logger.info(
          response.message
        );
      }

      res.redirect('/chapters');

    } catch (err) {
      logger.info(
        'Delete Chapter Error:',
        err.message
      );

      res.redirect('/chapters');
    }
  }
);


// ===========================
// EDIT CHAPTER PAGE
// ===========================
router.get(
  '/edit-chapter/:courseId/:uniqueCode',
  verifyLogin,
  requireCapability('manage_courses'),
  validateObjectIds(['courseId']),
  async (req, res) => {
    try {

      const chapter =
        await courseHelpers.getChapter(
          req.params.courseId,
          req.params.uniqueCode
        );

      const courses =
        await courseHelpers.getCourses();

      res.render(
        'admin/edit-chapters',
        {
          admins: true,
          chapter,
          courses
        }
      );

    } catch (err) {
      logger.info(
        'Get Edit Chapter Error:',
        err.message
      );

      res.redirect('/chapters');
    }
  }
);


// ===========================
// EDIT CHAPTER
// ===========================
router.post(
  '/edit-chapter/:courseId/:uniqueCode',
  verifyLogin,
  requireCapability('manage_courses'),
  validateObjectIds(['courseId']),
  uploadChapter.none(),
  verifyCsrf,
  async (req, res) => {
    try {

      let newImageUrl = req.body.coverImageUrl || null;

      const response = await courseHelpers.updateChapterUltraSafe(
        req.params.courseId,
        req.params.uniqueCode,
        req.body,
        newImageUrl   // null = keep existing; string = new Firebase URL
      );

      if (!response.status) {
        logger.info(response.message);
      } else {
        logAudit(req, {
          action: 'chapter.update',
          entityType: 'chapter',
          entityId: req.params.uniqueCode,
          entityName: req.body.title || req.body.name,
          message: 'Chapter updated',
          metadata: {
            courseId: req.params.courseId,
            newCourseId: req.body.package
          }
        });
      }

      res.redirect('/chapters');

    } catch (err) {
      logger.info('Edit Chapter Error:', err.message);
      res.redirect('/chapters');
    }
  }
);
router.get(
  '/chapters/classes/:id',
  verifyLogin,
  requireCapability('manage_classes'),
  async (req, res) => {
    try {

      const chapter =
        await classHelper.getChapterClasses(
          req.params.id
        );

      if (!chapter) {
        return res.redirect('/courses');
      }

      // Fetch course to get type (online/recording)
      const course = await db.get()
        .collection(collection.COURSE_COLLECTION)
        .findOne({ 'chapters.uniqueCode': req.params.id });

      const courseType = course?.type || 'recording';

      res.render(
        'admin/view-classes',
        {
          admins: true,
          chapter,
          courseType
        }
      );

    } catch (err) {
      logger.info(
        'Get Classes Route Error:',
        err.message
      );
      return res.status(500).render('error', { message: 'Failed to load chapter classes.' });
    }
  }
);

router.get(
  '/classes',
  verifyLogin,
  requireCapability('manage_classes'),
  async (req, res) => {
    try {
      const paginated = hasPaginationParams(req.query);
      const { page, limit, skip } = paginated
        ? normalizePagination(req.query)
        : { page: 1, limit: MAX_UNPAGINATED_LIMIT, skip: 0 };

      const basePipeline = [
        { $unwind: '$chapters' },
        { $unwind: '$chapters.classes' },
        {
          $project: {
            _id: '$chapters.classes._id',
            title: '$chapters.classes.title',
            description: '$chapters.classes.description',
            thumbnail: '$chapters.classes.thumbnail',
            duration: '$chapters.classes.duration',
            order: '$chapters.classes.order',
            videoSource: '$chapters.classes.videoSource',
            videoId: '$chapters.classes.videoId',
            videoUrl: '$chapters.classes.videoUrl',
            exercisesCount: { $size: { $ifNull: ['$chapters.classes.exercises', []] } },
            chapterTitle: '$chapters.title',
            chapterCode: '$chapters.uniqueCode',
            courseName: '$name',
            courseId: '$_id'
          }
        }
      ];

      let classes;
      let pagination = null;
      const coursesCol = db.get().collection(collection.COURSE_COLLECTION);

      if (paginated) {
        const [facetResult] = await coursesCol.aggregate([
          ...basePipeline,
          {
            $facet: {
              metadata: [{ $count: 'total' }],
              data: [{ $skip: skip }, { $limit: limit }]
            }
          }
        ]).toArray();
        classes = facetResult?.data || [];
        const total = facetResult?.metadata?.[0]?.total || 0;
        pagination = buildPaginationMeta(page, limit, total);
      } else {
        classes = await coursesCol.aggregate([
          ...basePipeline,
          { $limit: MAX_UNPAGINATED_LIMIT }
        ]).toArray();
      }

      await Promise.all(classes.map(decorateClass));

      res.render('admin/all-classes', {
        admins: true,
        currentPage: 'classes',
        classes,
        pagination
      });
    } catch (err) {
      logger.info('Get All Classes Route Error:', err.message);
      res.redirect('/courses');
    }
  }
);

router.get(
  '/edit-class/:chapterCode/:classId',
  verifyLogin,
  requireCapability('manage_classes'),
  async (req, res) => {
    try {
      const { chapterCode, classId } = req.params;
      const classData = await classHelper.getClass(chapterCode, classId);

      if (!classData) {
        return res.redirect('/chapters');
      }

      const course = await db.get()
        .collection(collection.COURSE_COLLECTION)
        .findOne({ 'chapters.uniqueCode': chapterCode });

      const courseType = course?.type || 'recording';

      res.render('admin/edit-class', {
        admins: true,
        chapterCode,
        classData,
        courseType
      });
    } catch (err) {
      logger.info('Edit Class Page Error:', err.message);
      res.redirect('/chapters');
    }
  }
);

router.post(
  '/edit-class/:chapterCode/:classId',
  verifyLogin,
  requireCapability('manage_classes'),
  uploadClass.fields([
    { name: 'video', maxCount: 1 }
  ]),
  verifyCsrf,
  async (req, res) => {
    try {
      const { chapterCode, classId } = req.params;
      const data = req.body;
      const files = req.files;

      // Extract new thumbnail if selected from Cover Images
      let newThumbnailUrl = req.body.coverImageUrl || null;

      if (newThumbnailUrl) {
        data.thumbnailUrl = newThumbnailUrl;
      }

      await classHelper.updateClass(chapterCode, classId, data, files);

      logAudit(req, {
        action: 'class.update',
        entityType: 'class',
        entityId: classId,
        entityName: data.title,
        message: 'Class updated'
      });

      res.redirect(`/chapters/classes/${chapterCode}`);
    } catch (err) {
      logger.info('Edit Class Error:', err.message);
      res.redirect(`/chapters/classes/${req.params.chapterCode}`);
    }
  }
);

router.get('/add-class', verifyLogin, requireCapability('manage_classes'), (req, res) => {
  res.redirect('/classes');
});

router.get(
  '/add-class/:chapterCode',
  verifyLogin,
  requireCapability('manage_classes'),
  async (req, res) => {
    try {
      // Fetch course to get type (online/recording)
      const course = await db.get()
        .collection(collection.COURSE_COLLECTION)
        .findOne({ 'chapters.uniqueCode': req.params.chapterCode });

      const courseType = course?.type || 'recording';

      res.render('admin/add-class', {
        admins: true,
        chapterCode: req.params.chapterCode,
        courseType
      });
    } catch (err) {
      logger.info('Add Class Page Error:', err.message);
      res.redirect('/chapters');
    }
  }
);

router.post(
  '/add-class',
  verifyLogin,
  requireCapability('manage_classes'),
  uploadClass.fields([
    { name: 'video', maxCount: 1 }
  ]),
  verifyCsrf,
  async (req, res) => {
    const isAjax = req.xhr || req.headers['x-requested-with'] === 'XMLHttpRequest';

    try {

      if (!req.body.coverImageUrl) {
        if (req.files?.video?.[0]?.path && fs.existsSync(req.files.video[0].path)) {
          try { fs.unlinkSync(req.files.video[0].path); } catch (e) { }
        }
        const msg = 'Class cover image is required. Please select one from the Media Library.';
        return isAjax
          ? res.status(400).json({ success: false, error: msg })
          : res.status(400).send(msg);
      }

      // Use coverImageUrl from body
      let thumbnailUrl = req.body.coverImageUrl;

      if (req.files && req.files.video && req.files.video[0]) {
        const videoFile = req.files.video[0];
        const fileSizeMB = (videoFile.size / (1024 * 1024)).toFixed(2);
        const userEmail = req.session?.user?.Email || req.session?.user?._id || 'unknown';
        logger.info(`Admin POST /add-class: Received video "${videoFile.originalname}" (${fileSizeMB} MB, ${videoFile.mimetype}) for chapter "${req.body.chapterId}" by user "${userEmail}"`);
      }

      let detectedDuration = 0;
      const clientDur = parseFloat(req.body.clientDuration);
      if (Number.isFinite(clientDur) && clientDur > 0 && clientDur <= 86400) {
        detectedDuration = Math.floor(clientDur);
        logger.info(`Using client-reported duration: ${detectedDuration} seconds`);
      } else {
        try {
          if (req.files && req.files.video && req.files.video[0]) {
            const videoFile = req.files.video[0];
            logger.info(`Extracting duration via ffprobe for ${videoFile.originalname} (${(videoFile.size / 1024 / 1024).toFixed(2)} MB)`);

            // Safe duration probe with 15s timeout to prevent hanging
            const durationPromise = getVideoDurationInSeconds(videoFile.path, ffprobeStatic.path);
            const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('ffprobe timed out after 15s')), 15000));
            const rawSeconds = await Promise.race([durationPromise, timeoutPromise]);
            detectedDuration = Math.floor(rawSeconds);

            logger.info(`Successfully extracted duration via ffprobe: ${detectedDuration} seconds`);
          }
        } catch (durationErr) {
          logger.error('Video duration extraction failed:', durationErr.message);
        }
      }

      // Fetch course type for this chapter
      const course = await db.get()
        .collection(collection.COURSE_COLLECTION)
        .findOne({ 'chapters.uniqueCode': req.body.chapterId });
      const courseType = course?.type || 'recording';

      // Attach Firebase URL + courseType so class-helper can use it
      const bodyWithThumb = { ...req.body, thumbnailUrl, duration: detectedDuration, courseType };

      logger.info(`Initiating class processing for chapter "${req.body.chapterId}" (${courseType})`);
      const result = await classHelper.addClass(bodyWithThumb, req.files);

      if (!result.success) {
        return isAjax
          ? res.status(400).json({ success: false, error: result.error })
          : res.status(400).send(result.error);
      }

      logAudit(req, {
        action: 'class.create',
        entityType: 'class',
        entityName: req.body.title,
        message: 'Class added',
        metadata: { chapterId: req.body.chapterId }
      });

      const redirectUrl = '/chapters/classes/' + req.body.chapterId;

      return isAjax
        ? res.json({ success: true, redirect: redirectUrl })
        : res.redirect(redirectUrl);

    } catch (err) {
      if (req.files?.video?.[0]?.path && fs.existsSync(req.files.video[0].path)) {
        try { fs.unlinkSync(req.files.video[0].path); } catch (e) { }
      }
      logger.error('Add Class Route Error:', err.message);
      return isAjax
        ? res.status(500).json({ success: false, error: 'Failed to add class' })
        : res.status(500).send('Failed to add class');
    }
  }
);
router.get(
  '/class-video/:videoId',
  verifyAdminOrTeacherLogin,
  async (req, res) => {
    try {

      const videoId = req.params.videoId;

      const response = await axios.post(
        `https://dev.vdocipher.com/api/videos/${videoId}/otp`,
        {
          ttl: 300
        },
        {
          headers: {
            Authorization:
              `Apisecret ${process.env.VDOCIPHER_API_SECRET}`
          }
        }
      );

      res.json({
        otp: response.data.otp,
        playbackInfo:
          response.data.playbackInfo
      });

    } catch (err) {
      logger.info(
        'OTP Error:',
        err.response?.data || err.message
      );

      res.status(500).json({
        error: 'Failed'
      });
    }
  }
);
router.post(
  '/delete-class/:chapterCode/:classId',
  verifyLogin,
  requireCapability('manage_classes'),
  validateObjectIds(['classId']),
  async (req, res) => {
    try {
      const chapterCode = String(req.params.chapterCode || '').trim();
      if (!chapterCode || !/^[a-zA-Z0-9_-]+$/.test(chapterCode)) {
        if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
          return res.status(400).json({ success: false, message: 'Invalid chapterCode parameter' });
        }
        return res.status(400).render('error', { message: 'Invalid chapter identifier.' });
      }

      await classHelper.deleteClass(
        chapterCode,
        req.params.classId
      );

      logAudit(req, {
        action: 'class.delete',
        entityType: 'class',
        entityId: req.params.classId,
        message: 'Class deleted',
        metadata: {
          chapterId: chapterCode
        }
      });

      if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
        return res.json({ success: true, message: 'Class deleted successfully' });
      }

      res.redirect(
        '/chapters/classes/' +
        chapterCode
      );

    } catch (err) {
      logger.info(
        'Delete Class Route Error:',
        err.message
      );

      if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
        return res.status(500).json({ success: false, message: err.message || 'Failed to delete class' });
      }

      res.redirect(
        '/chapters/classes/' +
        req.params.chapterCode
      );
    }
  }
);

// ═══════════════════════════════════════════════════
// WATCH CLASS (ADMIN - PREVIEW WITH HIGH SECURITY)
// ═══════════════════════════════════════════════════
router.get(
  '/watch-class/:chapterCode/:classId',
  verifyLogin,
  requireCapability('manage_classes'),
  validateObjectIds(['classId']),
  async (req, res) => {
    try {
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

      res.render('admin/watch-class', {
        admins: true,
        currentPage: 'classes',
        classData,
        course,
        chapter,
        chapterCode
      });
    } catch (err) {
      logger.error('Admin Watch Class Error:', err.message);
      res.status(500).render('error', { message: 'Failed to load class.' });
    }
  }
);

// ===========================
// VIEW EXERCISES
// ===========================
router.get('/chapters/exercises/:chapterCode', verifyLogin, requireCapability('manage_classes'), (req, res) => {
  res.redirect('/chapters');
});

router.get(
  '/chapters/exercises/:chapterId/:classId',
  verifyLogin,
  requireCapability('manage_classes'),
  validateObjectIds(['classId']),
  async (req, res) => {
    try {

      const data =
        await courseHelpers.getClassExercises(
          req.params.chapterId,
          req.params.classId
        );

      if (!data) {
        return res.redirect('/chapters');
      }

      res.render(
        'admin/view-exercises',
        {
          admins: true,
          chapterId:
            req.params.chapterId,
          classId:
            req.params.classId,
          classData:
            data.classData,
          chapter:
            data.chapter
        }
      );

    } catch (err) {

      logger.info(
        'View Exercise Route Error:',
        err.message
      );

      res.redirect('/chapters');
    }
  }
);


// ===========================
// ADD EXERCISE PAGE
// ===========================
router.get(
  '/add-exercise/:chapterId/:classId',
  verifyLogin,
  requireCapability('manage_classes'),
  validateObjectIds(['classId']),
  (req, res) => {

    res.render(
      'admin/add-exercise',
      {
        admins: true,
        chapterId:
          req.params.chapterId,
        classId:
          req.params.classId
      }
    );
  }
);


// ===========================
// ADD EXERCISE
// ===========================
router.post(
  '/add-exercise',
  verifyLogin,
  requireCapability('manage_classes'),
  validateObjectIds(['classId']),
  uploadExercise.single('file'),
  verifyCsrf,
  async (req, res) => {
    try {

      if (!req.file) {
        return res.send('File required');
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

      // Upload exercise file to Firebase
      const destPath = `exercises/${Date.now()}-${Math.round(Math.random() * 1e9)}.${ext}`;
      const fileUrl = await uploadToS3(
        req.file.path || req.file.buffer,
        destPath,
        req.file.mimetype
      );

      const result = await courseHelpers.addExercise(
        {
          chapterId: req.body.chapterId,
          classId: req.body.classId,
          title: req.body.title,
          type
        },
        fileUrl
      );

      if (!result) {
        return res.send('Failed to add exercise');
      }

      logAudit(req, {
        action: 'exercise.create',
        entityType: 'exercise',
        entityName: req.body.title,
        message: 'Exercise added',
        metadata: {
          chapterId: req.body.chapterId,
          classId: req.body.classId,
          type
        }
      });

      const redirectUrl = '/chapters/exercises/' + req.body.chapterId + '/' + req.body.classId;
      if (req.xhr || req.headers['x-requested-with'] === 'XMLHttpRequest') {
        return res.json({ success: true, redirect: redirectUrl });
      }

      res.redirect(redirectUrl);

    } catch (err) {
      logger.info('Add Exercise Error:', err.message);
      if (req.xhr || req.headers['x-requested-with'] === 'XMLHttpRequest') {
        return res.status(500).json({ success: false, error: err.message || 'Failed to add exercise' });
      }
      res.send('Failed to add exercise');
    }
  }
);
// ===========================
// DELETE EXERCISE
// ===========================
router.post(
  '/delete-exercise/:exerciseId/:chapterId/:classId',
  verifyLogin,
  requireCapability('manage_classes'),
  validateObjectIds(['exerciseId', 'classId']),
  async (req, res) => {
    try {

      await courseHelpers.deleteExercise(
        req.params.exerciseId,
        req.params.chapterId,
        req.params.classId
      );

      logAudit(req, {
        action: 'exercise.delete',
        entityType: 'exercise',
        entityId: req.params.exerciseId,
        message: 'Exercise deleted',
        metadata: {
          chapterId: req.params.chapterId,
          classId: req.params.classId
        }
      });

      res.redirect(
        '/chapters/exercises/' +
        req.params.chapterId +
        '/' +
        req.params.classId
      );

    } catch (err) {

      logger.info(
        'Delete Exercise Error:',
        err.message
      );

      res.redirect(
        '/chapters/exercises/' +
        req.params.chapterId +
        '/' +
        req.params.classId
      );
    }
  }
);
// ===========================
// EDIT EXERCISE PAGE
// ===========================
router.get(
  '/edit-exercise/:exerciseId/:chapterId/:classId',
  verifyLogin,
  requireCapability('manage_classes'),
  validateObjectIds(['exerciseId', 'classId']),
  async (req, res) => {
    try {

      const data =
        await courseHelpers.getExercise(
          req.params.exerciseId,
          req.params.chapterId,
          req.params.classId
        );

      if (!data || !data.exercise) {
        return res.redirect(
          '/chapters/exercises/' +
          req.params.chapterId +
          '/' +
          req.params.classId
        );
      }

      res.render(
        'admin/edit-exercise',
        {
          admins: true,
          exercise:
            data.exercise,

          chapterId:
            req.params.chapterId,

          classId:
            req.params.classId
        }
      );

    } catch (err) {

      logger.info(
        'Edit Exercise Page Error:',
        err.message
      );

      res.redirect('/chapters');
    }
  }
);
// ===========================
// EDIT EXERCISE
// ===========================
router.post(
  '/edit-exercise',
  verifyLogin,
  requireCapability('manage_classes'),
  validateObjectIds(['exerciseId', 'classId']),
  uploadExercise.single('file'),
  verifyCsrf,
  async (req, res) => {
    try {

      // If a new file was uploaded, push it to Firebase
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

      const updated = await courseHelpers.updateExercise(
        req.body,
        filePayload   // null = keep existing; { newUrl, ext } = replace
      );

      if (!updated) {
        return res.redirect(
          '/chapters/exercises/' +
          req.body.chapterId + '/' + req.body.classId
        );
      }

      logAudit(req, {
        action: 'exercise.update',
        entityType: 'exercise',
        entityId: req.body.exerciseId,
        entityName: req.body.title,
        message: 'Exercise updated',
        metadata: {
          chapterId: req.body.chapterId,
          classId: req.body.classId
        }
      });

      const redirectUrl = '/chapters/exercises/' + req.body.chapterId + '/' + req.body.classId;
      if (req.xhr || req.headers['x-requested-with'] === 'XMLHttpRequest') {
        return res.json({ success: true, redirect: redirectUrl });
      }

      res.redirect(redirectUrl);

    } catch (err) {
      logger.info('Edit Exercise Error:', err.message);
      if (req.xhr || req.headers['x-requested-with'] === 'XMLHttpRequest') {
        return res.status(500).json({ success: false, error: err.message || 'Failed to edit exercise' });
      }
      res.redirect(
        '/chapters/exercises/' +
        req.body.chapterId + '/' + req.body.classId
      );
    }
  }
);

// ===========================
// GET COURSES
// ===========================
router.get(
  '/courses',
  verifyLogin,
  requireCapability('manage_courses'),
  async (req, res) => {
    try {

      const courses =
        await courseHelpers.getCourses();

      res.render(
        'admin/courses',
        {
          admins: true,
          courses,
          currentPage: 'courses',
          breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Courses' }]
        }
      );

    } catch (err) {
      logger.info(
        err.message
      );

      res.redirect('/');
    }
  }
);


// ===========================
// GET ADD COURSE
// ===========================
router.get(
  '/add-courses',
  verifyLogin,
  requireCapability('manage_courses'),
  (req, res) => {
    res.render(
      'admin/add-courses',
      {
        admins: true,
        currentPage: 'courses',
        breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Courses', url: '/courses' }, { label: 'Add Course' }]
      }
    );
  }
);


// ===========================
// POST ADD COURSE
// ===========================
router.post(
  '/add-courses',
  verifyLogin,
  requireCapability('manage_courses'),
  uploadCourse.single('image'),
  verifyCsrf,
  async (req, res) => {
    try {
      const name = String(req.body.name || '').trim();
      if (!name) {
        return res.status(400).json({ success: false, message: 'Course name is required.' });
      }

      const id = await courseHelpers.addCourse(req.body);

      // Upload course cover image to Firebase if provided
      if (req.file) {
        const ext = path.extname(req.file.originalname) || '.jpg';
        const destPath = `courses/${id}${ext}`;
        const imageUrl = await uploadToS3(
          req.file.buffer,
          destPath,
          req.file.mimetype
        );
        await courseHelpers.updateCourseImage(id, imageUrl);
      }

      logAudit(req, {
        action: 'course.create',
        entityType: 'course',
        entityId: id,
        entityName: req.body.name,
        message: 'Course added'
      });

      res.json({ success: true, message: 'Course added successfully', data: { id } });

    } catch (err) {
      logger.info(err.message);
      res.status(500).json({ success: false, message: err.message || 'Something went wrong' });
    }
  }
);




// ===========================
// GET EDIT COURSE
// ===========================
router.get(
  '/edit-course/:id',
  verifyLogin,
  requireCapability('manage_courses'),
  validateObjectIds(['id']),
  async (req, res) => {
    try {

      const course =
        await courseHelpers.getCourseDetails(
          req.params.id
        );

      res.render(
        'admin/edit-course',
        {
          admins: true,
          course
        }
      );

    } catch (err) {
      logger.info(
        err.message
      );

      res.redirect('/courses');
    }
  }
);


// ===========================
// POST EDIT COURSE
// ===========================
router.post(
  '/edit-course/:id',
  verifyLogin,
  requireCapability('manage_courses'),
  validateObjectIds(['id']),
  uploadCourse.single('image'),
  verifyCsrf,
  async (req, res) => {
    try {
      const name = String(req.body.name || '').trim();
      if (!name) {
        if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
          return res.status(400).json({ success: false, message: 'Course name is required.' });
        }
        return res.status(400).render('error', { message: 'Course name is required.' });
      }

      await courseHelpers.updateCourse(req.params.id, req.body);

      // Upload new course image to Firebase if provided
      if (req.file) {
        const ext = path.extname(req.file.originalname) || '.jpg';
        const destPath = `courses/${req.params.id}_${Date.now()}${ext}`;
        const imageUrl = await uploadToS3(
          req.file.buffer,
          destPath,
          req.file.mimetype
        );
        await courseHelpers.updateCourseImage(req.params.id, imageUrl);
      }

      logAudit(req, {
        action: 'course.update',
        entityType: 'course',
        entityId: req.params.id,
        entityName: req.body.name,
        message: 'Course updated'
      });

      if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
        return res.json({ success: true, message: 'Course updated successfully' });
      }

      res.redirect('/courses');

    } catch (err) {
      logger.info(err.message);
      if (req.xhr || req.headers.accept?.indexOf('json') > -1) {
        return res.status(400).json({ success: false, message: err.message });
      }
      res.status(400).render('error', { message: err.message });
    }
  }
);
// ===========================
// DELETE COURSE
// ===========================
router.post(
  '/delete-course/:id',
  verifyLogin,
  requireCapability('manage_courses'),
  validateObjectIds(['id']),
  async (req, res) => {
    try {
      await courseHelpers.deleteCourse(
        req.params.id
      );

      logAudit(req, {
        action: 'course.delete',
        entityType: 'course',
        entityId: req.params.id,
        message: 'Course deleted'
      });

      res.json({
        success: true,
        message: 'Course deleted successfully'
      });

    } catch (err) {
      logger.info(
        err.message
      );

      res.status(500).json({
        success: false,
        message:
          err.message || 'Failed to delete course'
      });
    }
  }
);


// ==========================================
// MEDIA LIBRARY (COVER IMAGES)
// ==========================================

router.get('/cover-images', verifyLogin, requireCapability(['manage_courses', 'manage_classes']), async (req, res) => {
  try {
    const images = await mediaHelper.getCoverImages(req.query);

    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.json({ success: true, images });
    }

    res.render('admin/cover-images', {
      admins: true,
      currentPage: 'cover-images', // Used for active sidebar link
      images,
      query: req.query
    });
  } catch (err) {
    logger.error('Cover Images Error:', err.message);
    res.redirect('/admin');
  }
});

router.post('/cover-images', verifyLogin, requireCapability(['manage_courses', 'manage_classes']), uploadCover.single('image'), verifyCsrf, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Image is required' });

    // Upload to Firebase
    const ext = require('path').extname(req.file.originalname) || '.jpg';
    const destPath = `covers/cover_${Date.now()}${ext}`;
    const imageUrl = await uploadToS3(req.file.buffer, destPath, req.file.mimetype);

    // Save to DB
    await mediaHelper.addCoverImage(req.body, imageUrl, req.session.admin._id);

    res.json({ success: true });
  } catch (err) {
    logger.error('Upload Cover Image Error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/cover-images/:id/edit', verifyLogin, requireCapability(['manage_courses', 'manage_classes']), validateObjectIds(['id']), uploadCover.none(), verifyCsrf, async (req, res) => {
  try {
    await mediaHelper.updateCoverImage(req.params.id, req.body);
    res.json({ success: true });
  } catch (err) {
    logger.error('Update Cover Image Error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.delete('/cover-images/:id', verifyLogin, requireCapability(['manage_courses', 'manage_classes']), validateObjectIds(['id']), async (req, res) => {
  try {
    await mediaHelper.deleteCoverImage(req.params.id);
    res.json({ success: true });
  } catch (err) {
    logger.error('Delete Cover Image Error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/courses/update-order', verifyLogin, requireCapability('manage_courses'), async (req, res) => {
  try {
    const { ids } = req.body;
    if (Array.isArray(ids)) {
      const bulkOps = [];
      for (let i = 0; i < ids.length; i++) {
        if (ObjectId.isValid(ids[i])) {
          bulkOps.push({
            updateOne: {
              filter: { _id: new ObjectId(ids[i]) },
              update: { $set: { order: i + 1 } }
            }
          });
        }
      }
      if (bulkOps.length) {
        await db.get().collection(collection.COURSE_COLLECTION).bulkWrite(bulkOps, { ordered: false });
      }
      return res.json({ success: true });
    }
    res.status(400).json({ success: false, message: 'Invalid data' });
  } catch (err) {
    logger.error('Update courses order error:', err.message);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

router.post('/courses/:courseId/chapters/update-order', verifyLogin, requireCapability('manage_courses'), validateObjectIds(['courseId']), async (req, res) => {
  try {
    const { uniqueCodes } = req.body;
    if (Array.isArray(uniqueCodes)) {
      await courseHelpers.updateChaptersOrder(req.params.courseId, uniqueCodes);
      return res.json({ success: true });
    }
    res.status(400).json({ success: false, message: 'Invalid data' });
  } catch (err) {
    logger.error('Update chapters order error:', err.message);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

router.post('/chapters/:chapterId/classes/update-order', verifyLogin, requireCapability('manage_classes'), async (req, res) => {
  try {
    const { classIds } = req.body;
    if (Array.isArray(classIds)) {
      await classHelper.updateClassesOrder(req.params.chapterId, classIds);
      return res.json({ success: true });
    }
    res.status(400).json({ success: false, message: 'Invalid data' });
  } catch (err) {
    logger.error('Update classes order error:', err.message);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Keep dynamic 2-segment /:id/* routes after all literal routes and restrict :id to 24-hex ObjectIds
router.get('/:id([0-9a-fA-F]{24})/students', verifyLogin, requireCapability('manage_courses'), validateObjectIds(['id']), async (req, res) => {
  try {
    let courseId = req.params.id;
    const paginated = hasPaginationParams(req.query);
    let data = await courseHelpers.getCourseStudents(
      courseId,
      paginated ? { page: req.query.page, limit: req.query.limit } : {}
    );

    res.render('admin/course-students', {
      admins: true,
      students: data.students,
      courseName: data.courseName,
      pagination: data.pagination || null,
      courseId,
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Courses', url: '/courses' }, { label: 'Course Students' }]
    });

  } catch (err) {
    logger.info(err);
    res.redirect('/courses');
  }
});
router.get('/:id([0-9a-fA-F]{24})/chapters', verifyLogin, requireCapability('manage_courses'), validateObjectIds(['id']), async (req, res) => {
  try {

    let data = await courseHelpers.getCourseChapters(req.params.id);

    res.render('admin/course-chapters', {
      admins: true,
      courseName: data.courseName,
      chapters: data.chapters,
      courseId: req.params.id,
      breadcrumb: [{ label: 'Dashboard', url: '/' }, { label: 'Courses', url: '/courses' }, { label: 'Course Chapters' }]
    });

  } catch (err) {
    logger.info(err);
    res.redirect('/courses');
  }
});

module.exports = router;
