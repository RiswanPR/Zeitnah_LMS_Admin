const db = require('../config/connection');
const collection = require('../config/collections');
const bcrypt = require('bcrypt');
const { ObjectId } = require('mongodb');
const logger = require('./logger');

const SALT_ROUNDS = 10;
const SENSITIVE_ADMIN_PROJECTION = {
  Password: 0,
  password: 0,
  otp: 0,
  otpHash: 0,
  tokens: 0,
  refreshToken: 0
};

const sanitizeAdminForSession = (admin) => {
  if (!admin || typeof admin !== 'object') return null;
  const safe = {
    _id: admin._id,
    Name: admin.Name || admin.name || '',
    Email: admin.Email || admin.email || '',
    Phone_Number: admin.Phone_Number || '',
    role: admin.role || 'admin'
  };
  if (Array.isArray(admin.capabilities)) {
    safe.capabilities = admin.capabilities;
  }
  return safe;
};

// ─────────────────────────────────────────────
// GET ADMIN BY EMAIL
// ─────────────────────────────────────────────
const getAdminByEmail = async (email, { includeSecrets = false } = {}) => {
  try {
    if (!email) return null;
    const options = includeSecrets ? {} : { projection: SENSITIVE_ADMIN_PROJECTION };
    const admin = await db.get()
      .collection(collection.ADMIN_COLLECTION)
      .findOne({ Email: email.trim().toLowerCase() }, options);

    return admin || null;
  } catch (err) {
    logger.error('getAdminByEmail Error:', err.message);
    return null;
  }
};

// ─────────────────────────────────────────────
// GET ADMIN BY ID
// ─────────────────────────────────────────────
  const getAdminById = async (id, { includeSecrets = false, throwOnError = false } = {}) => {
    try {
      if (!ObjectId.isValid(id)) return null;

      const options = includeSecrets ? {} : { projection: SENSITIVE_ADMIN_PROJECTION };
      const admin = await db.get()
        .collection(collection.ADMIN_COLLECTION)
        .findOne({ _id: new ObjectId(id) }, options);

      return admin || null;
    } catch (err) {
      logger.error('getAdminById Error:', err.message);
      if (throwOnError) throw err;
      return null;
    }
  };

  // ─────────────────────────────────────────────
  // VERIFY PASSWORD
  // ─────────────────────────────────────────────
  const verifyAdminPassword = async (admin, plainPassword) => {
    if (!admin || !plainPassword) return false;

    try {
      return await bcrypt.compare(plainPassword, admin.Password);
    } catch (err) {
      logger.error('verifyAdminPassword Error:', err.message);
      return false;
    }
  };

  // ─────────────────────────────────────────────
  // ADD ADMIN  (called by superuser)
  // ─────────────────────────────────────────────
  const doSignupAdmin = async (body) => {
    const name = String(body.Name || body.Username || '').trim();
    const email = String(body.Email || '').trim().toLowerCase();
    const password = String(body.Password || '');

    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error('A valid name and email are required');
    }
    if (password.length < 8) {
      throw new Error('Password must be at least 8 characters');
    }

    const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);

    const adminDoc = {
      Name: name,
      Email: email,
      Password: hashedPassword,
      Phone_Number: body.Phone_Number || '',
      role: 'admin',                   // regular admin — only superuser can create
      createdAt: new Date()
    };

    const result = await db.get()
      .collection(collection.ADMIN_COLLECTION)
      .insertOne(adminDoc);

    return sanitizeAdminForSession({ ...adminDoc, _id: result.insertedId });
  };

  // ─────────────────────────────────────────────
  // GET ALL ADMINS  (excludes superuser)
  // ─────────────────────────────────────────────
  const getAllAdmins = async () => {
    try {
      const admins = await db.get()
        .collection(collection.ADMIN_COLLECTION)
        .find({ role: { $ne: 'superuser' } }, { projection: SENSITIVE_ADMIN_PROJECTION })
        .sort({ createdAt: -1 })
        .toArray();

      return admins;
    } catch (err) {
      logger.error('getAllAdmins Error:', err.message);
      return [];
    }
  };

  // ─────────────────────────────────────────────
  // DELETE ADMIN
  // ─────────────────────────────────────────────
  const deleteAdmin = async (id) => {
    try {
      if (!ObjectId.isValid(id)) {
        return { status: false, message: 'Invalid admin' };
      }

      // never allow deleting superuser
      const admin = await getAdminById(id);
      if (!admin || admin.role === 'superuser') {
        return { status: false, message: 'Cannot delete superuser' };
      }

      await db.get()
        .collection(collection.ADMIN_COLLECTION)
        .deleteOne({ _id: new ObjectId(id) });

      return { status: true };
    } catch (err) {
      logger.error('deleteAdmin Error:', err.message);
      return { status: false, message: err.message };
    }
  };

  // ─────────────────────────────────────────────
  // UPDATE ADMIN PASSWORD
  // ─────────────────────────────────────────────
  const updateAdminPassword = async (adminId, currentPassword, newPassword) => {
    try {
      if (!ObjectId.isValid(adminId)) {
        return { status: false, message: 'Invalid admin ID' };
      }

      const admin = await getAdminById(adminId, { includeSecrets: true });
      if (!admin) {
        return { status: false, message: 'Admin not found' };
      }

      const isMatch = await bcrypt.compare(currentPassword, admin.Password);
      if (!isMatch) {
        return { status: false, message: 'Current password is incorrect' };
      }

      if (!newPassword || newPassword.length < 8) {
        return { status: false, message: 'New password must be at least 8 characters' };
      }

      const hashedPassword = await bcrypt.hash(newPassword, SALT_ROUNDS);

      await db.get()
        .collection(collection.ADMIN_COLLECTION)
        .updateOne(
          { _id: new ObjectId(adminId) },
          { $set: { Password: hashedPassword, updatedAt: new Date() } }
        );

      return { status: true, message: 'Password updated successfully' };
    } catch (err) {
      logger.error('updateAdminPassword Error:', err.message);
      return { status: false, message: err.message };
    }
  };

  module.exports = {
    sanitizeAdminForSession,
    getAdminByEmail,
    getAdminById,
    verifyAdminPassword,
    doSignupAdmin,
    getAllAdmins,
    deleteAdmin,
    updateAdminPassword
  };
