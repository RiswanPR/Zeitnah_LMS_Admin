'use strict';

const express = require('express');
const router = express.Router();
const { injectAdminLocals } = require('../middleware/admin-locals');

router.use((req, res, next) => (req.path.startsWith('/teacher') ? next() : injectAdminLocals()(req, res, next)));
router.use(require('./admin-auth'));
router.use(require('./admin-students'));
router.use(require('./admin-teachers'));
router.use(require('./admin-finance-team'));
router.use(require('./admin-gamification'));
router.use(require('./admin-platform'));
router.use(require('./admin-curriculum'));

module.exports = router;
