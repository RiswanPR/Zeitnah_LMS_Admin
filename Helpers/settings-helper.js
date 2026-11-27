const { ObjectId } = require('mongodb');
const db = require('../config/connection');
const collection = require('../config/collections');
const fs = require('fs');
const path = require('path');
const { Parser } = require('json2csv');

const backupDir = path.join(__dirname, '../backups');

const OBJECT_ID_HEX_RE = /^[0-9a-fA-F]{24}$/;
const RESTORE_OBJECT_ID_KEYS = new Set([
    '_id', 'userId', 'studentId', 'teacherId', 'actorId', 'createdBy', 'updatedBy', 'reservedBy', 'claimedBy'
]);
const RESTORE_DATE_KEYS = new Set([
    'createdAt', 'updatedAt', 'submittedAt', 'gradedAt', 'dueDate',
    'Start_Date', 'End_Date', 'lastSeen', 'otpExpiry', 'usernameChangedAt', 'reservedAt'
]);

const reviveBackupValue = (value, key = '') => {
    if (Array.isArray(value)) {
        return value.map((item) => reviveBackupValue(item));
    }
    if (value && typeof value === 'object') {
        if (typeof value.$oid === 'string' && OBJECT_ID_HEX_RE.test(value.$oid)) {
            return new ObjectId(value.$oid);
        }
        if (typeof value.$date === 'string' || typeof value.$date === 'number') {
            const parsedExtDate = new Date(value.$date);
            if (!Number.isNaN(parsedExtDate.getTime())) return parsedExtDate;
        }
        const out = {};
        for (const [childKey, childValue] of Object.entries(value)) {
            if (childKey === '__proto__' || childKey === 'constructor' || childKey === 'prototype') {
                continue;
            }
            out[childKey] = reviveBackupValue(childValue, childKey);
        }
        return out;
    }
    if (RESTORE_OBJECT_ID_KEYS.has(key) && typeof value === 'string' && OBJECT_ID_HEX_RE.test(value)) {
        return new ObjectId(value);
    }
    if (typeof value === 'string' && RESTORE_DATE_KEYS.has(key)) {
        const date = new Date(value);
        if (!Number.isNaN(date.getTime())) return date;
    }
    return value;
};

const validateRestoreDocumentArray = (docs, key) => {
    if (!Array.isArray(docs)) {
        throw new Error(`Backup collection "${key}" must be an array.`);
    }
    for (let i = 0; i < docs.length; i += 1) {
        const item = docs[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new Error(`Backup collection "${key}" contains a non-object entry at index ${i}.`);
        }
        if (Object.prototype.hasOwnProperty.call(item, '_id') && item._id !== null && item._id !== undefined) {
            const isValidStringId = typeof item._id === 'string' && item._id.trim().length > 0;
            const isValidExtOid = typeof item._id === 'object' && typeof item._id.$oid === 'string' && OBJECT_ID_HEX_RE.test(item._id.$oid);
            if (!isValidStringId && !isValidExtOid && typeof item._id !== 'number') {
                throw new Error(`Backup collection "${key}" has an invalid "_id" at index ${i}.`);
            }
        }
    }
    return reviveBackupValue(docs);
};

const SENSITIVE_BACKUP_KEYS = new Set([
    'password', 'Password', 'Password_Hash', 'password_hash', 'hash', 'salt',
    'tokens', 'refreshToken', 'accessToken', 'jwtToken', 'jwtSecret', 'otp',
    'otpHash', 'otpExpires', 'passwordResetToken', 'passwordResetExpires',
    'deviceSecrets', 'deviceToken', 'authSecrets', 'sessionSecret', 'secret'
]);

const scrubBackupDoc = (value) => {
    if (Array.isArray(value)) return value.map(scrubBackupDoc);
    if (!value || typeof value !== 'object' || value instanceof Date || value._bsontype === 'ObjectId') {
        return value;
    }
    const clean = {};
    for (const [key, val] of Object.entries(value)) {
        if (SENSITIVE_BACKUP_KEYS.has(key)) continue;
        clean[key] = scrubBackupDoc(val);
    }
    return clean;
};

const SENSITIVE_BACKUP_USER_PROJECTION = {
    Password: 0,
    password: 0,
    otp: 0,
    otpHash: 0,
    otpExpires: 0,
    tokens: 0,
    refreshToken: 0,
    accessToken: 0,
    passwordResetToken: 0,
    passwordResetExpires: 0,
    deviceSecrets: 0,
    authSecrets: 0
};

const ensureBackupDir = () => {
    fs.mkdirSync(backupDir, { recursive: true });
};

module.exports = {

    getSettings: async () => {
        try {

            let settings = await db.get()
                .collection(collection.SETTINGS_COLLECTION)
                .findOne({});

            // default create
            if (!settings) {

                const defaultSettings = {
                    academyName: "Zeitnah Academy",
                    email: "admin@zeitnahacademy.com",
                    phone: "+91 XXXXX XXXXX",
                    address: "",
                    logo: "logo.png",
                    theme: "dark",
                    createdAt: new Date()
                };

                await db.get()
                    .collection(collection.SETTINGS_COLLECTION)
                    .insertOne(defaultSettings);

                return defaultSettings;
            }

            return settings;

        } catch (err) {
            throw err;
        }
    },

    updateAcademyProfile: async (data) => {
        try {

            await db.get()
                .collection(collection.SETTINGS_COLLECTION)
                .updateOne(
                    {},
                    {
                        $set: {
                            academyName: data.academyName,
                            email: data.email,
                            phone: data.phone,
                            address: data.address,
                            updatedAt: new Date()
                        }
                    },
                    { upsert: true }
                );

            return true;

        } catch (err) {
            throw err;
        }
    },

    updateTheme: async (theme) => {
        try {

            await db.get()
                .collection(collection.SETTINGS_COLLECTION)
                .updateOne(
                    {},
                    {
                        $set: {
                            theme: theme,
                            updatedAt: new Date()
                        }
                    },
                    { upsert: true }
                );

            return true;

        } catch (err) {
            throw err;
        }
    },

    exportStudentsCSV: async () => {
        try {
            ensureBackupDir();

            const students = await db.get()
                .collection(collection.STUDENTS_COLLECTION)
                .find({})
                .toArray();

            const exportData = students.map(s => ({
                id: String(s._id),
                name: s.name || s.Name || '',
                email: s.email || '',
                username: s.username ? `@${s.username}` : '',
                usernameClaimed: s.usernameClaimed ? 'Claimed' : 'Unclaimed',
                usernameChangedAt: s.usernameChangedAt ? new Date(s.usernameChangedAt).toISOString() : '',
                phone: s.Phone_Number || '',
                paidAmount: s.Paid_Amount || 0,
                status: s.status ? 'Active' : 'Expired',
                isVerified: s.account_Status?.isVerified ? 'Yes' : 'No',
                isBlocked: s.account_Status?.isBlocked ? 'Yes' : 'No',
                createdAt: s.createdAt ? new Date(s.createdAt).toISOString() : ''
            }));

            const parser = new Parser();
            const csv = parser.parse(exportData);
            const fileName = 'students-' + Date.now() + '.csv';
            const filePath = path.join(backupDir, fileName);

            fs.writeFileSync(filePath, csv);

            return filePath;

        } catch (err) {
            throw err;
        }
    },

    exportCoursesJSON: async () => {
        try {
            ensureBackupDir();

            const courses = await db.get()
                .collection(collection.COURSE_COLLECTION)
                .find({})
                .toArray();

            const fileName = 'courses-' + Date.now() + '.json';
            const filePath = path.join(backupDir, fileName);

            fs.writeFileSync(
                filePath,
                JSON.stringify(courses, null, 2)
            );

            return filePath;

        } catch (err) {
            throw err;
        }
    },

    fullBackup: async () => {
        try {
            ensureBackupDir();

            const backupData = {};

            backupData.students = (await db.get()
                .collection(collection.STUDENTS_COLLECTION)
                .find({}, { projection: SENSITIVE_BACKUP_USER_PROJECTION })
        .toArray()).map(scrubBackupDoc);

            backupData.courses = (await db.get()
        .collection(collection.COURSE_COLLECTION)
        .find({})
                .toArray()).map(scrubBackupDoc);

            backupData.settings = (await db.get()
        .collection(collection.SETTINGS_COLLECTION)
        .find({})
                .toArray()).map(scrubBackupDoc);

            backupData.auditLogs = (await db.get()
        .collection(collection.AUDIT_LOG_COLLECTION)
        .find({})
                .toArray()).map(scrubBackupDoc);

            backupData.reservedUsernames = (await db.get()
        .collection(collection.RESERVED_USERNAMES_COLLECTION)
        .find({})
        .toArray()
                .catch(() => [])).map(scrubBackupDoc);

    const fileName = 'zeitnah-backup-' + Date.now() + '.json';
    const filePath = path.join(backupDir, fileName);

    fs.writeFileSync(
        filePath,
        JSON.stringify(backupData, null, 2)
    );

    return filePath;

} catch (err) {
    throw err;
}
    },

    reviveBackupValue,
    validateRestoreDocumentArray,

};
