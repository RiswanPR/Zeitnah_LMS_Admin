const db = require('../config/connection');
var collection = require('../config/collections');
const { ObjectId } = require('mongodb');
const bcrypt = require('bcrypt');
const { deleteFromS3, extractPathFromUrl } = require('../config/s3-storage');
const { decorateProfileImage } = require('./image-url-helper');
const usernameHelper = require('./username-helper');
const financeLedgerHelper = require('./finance-ledger-helper');
const {
    MAX_UNPAGINATED_LIMIT,
    hasPaginationParams,
    normalizePagination,
    buildPaginationMeta,
} = require('./pagination-helper');

const SALT_ROUNDS = 10;
const SENSITIVE_USER_PROJECTION = {
    Password: 0,
    password: 0,
    otp: 0,
    otpHash: 0,
    otpExpires: 0,
    tokens: 0,
    refreshToken: 0,
    accessToken: 0,
    passwordResetToken: 0,
    passwordResetExpires: 0
};

const normalizePackageIds = (value) => {
    const ids = Array.isArray(value) ? value : [value];
    return [...new Set(ids.filter(id => id && ObjectId.isValid(id)).map(String))];
};

const parseDateRange = (startValue, endValue) => {
    const startDate = new Date(startValue);
    const endDate = new Date(endValue);

    if (
        Number.isNaN(startDate.getTime()) ||
        Number.isNaN(endDate.getTime()) ||
        endDate < startDate
    ) {
        return null;
    }

    return { startDate, endDate };
};

const buildCourseEnrollment = (course, dates, duration, existingCourse = null) => {
    const totalClasses = (course.chapters || []).reduce(
        (total, chapter) => total + (chapter.classes || []).length,
        0
    );
    const previousProgress = existingCourse?.learningProgress || {};
    const watchedClasses = Math.min(
        Number(previousProgress.watchedClasses) || 0,
        totalClasses
    );
    const completionPercent = totalClasses
        ? Math.round((watchedClasses / totalClasses) * 100)
        : 0;

    const canonicalFee = Math.max(
        0,
        Math.round((Number(course.price ?? course.Total_Fees ?? course.courseFee) || 0) * 100) / 100
    );

    return {
        courseId: course._id.toString(),
        courseName: course.name,
        courseFee: canonicalFee,
        Start_Date: dates.startDate,
        End_Date: dates.endDate,
        duration,
        learningProgress: {
            totalClasses,
            watchedClasses,
            completionPercent,
            streak: Number(previousProgress.streak) || 0,
            averageWatchTime: previousProgress.averageWatchTime || '0 mins',
            certificateEligible: completionPercent >= 90
        }
    };
};

module.exports = {

    addStudents: async (students, callback) => {
        try {
            const packageIds = normalizePackageIds(students.package);
            const dates = parseDateRange(students.Start_Date, students.End_Date);
            const email = String(students.email || '').trim().toLowerCase();
            const name = String(students.Name || students.name || '').trim();

            if (!packageIds.length || !dates || !email || !name) {
                return callback(false);
            }

            const courses = await db.get()
                .collection(collection.COURSE_COLLECTION)
                .find({ _id: { $in: packageIds.map(id => new ObjectId(id)) } })
                .toArray();

            if (courses.length !== packageIds.length) {
                return callback(false);
            }

            const users = db.get().collection(collection.STUDENTS_COLLECTION);
            const existing = await users.findOne({ email });
            const existingCourses = existing?.course || [];
            const enrollmentMap = new Map(
                existingCourses.map(item => [String(item.courseId), item])
            );

            courses.forEach(course => {
                const courseId = course._id.toString();
                enrollmentMap.set(
                    courseId,
                    buildCourseEnrollment(
                        course,
                        dates,
                        students.Duration,
                        enrollmentMap.get(courseId)
                    )
                );
            });

            const update = {
                Name: name,
                name,
                email,
                Phone_Number: students.Phone_Number || '',
                Paid_Amount: Number(students.Paid_Amount) || 0,
                Start_Date: dates.startDate,
                End_Date: dates.endDate,
                Duration: students.Duration || '',
                package: [...new Set([
                    ...normalizePackageIds(existing?.package || []),
                    ...packageIds
                ])],
                course: [...enrollmentMap.values()],
                status: dates.endDate >= new Date(),
                account_Status: {
                    isVerified: existing?.account_Status?.isVerified ?? true,
                    isActive: true,
                    lastSeen: existing?.account_Status?.lastSeen || new Date(),
                    isBlocked: false,
                    isDeleted: false
                },
                updatedAt: new Date()
            };

            if (students.Password) {
                update.Password = await bcrypt.hash(String(students.Password), SALT_ROUNDS);
            }

            if (existing) {
                // IMPORTANT: Preserve existing user canonical platform role (FOUNDER, RECRUITER, etc.)
                if (!existing.primaryRole) {
                    update.primaryRole = existing.role ? existing.role.toUpperCase() : 'STUDENT';
                    update.role = (existing.role || 'student').toLowerCase();
                }
                await users.updateOne({ _id: existing._id }, { $set: update });
                await financeLedgerHelper.syncStudentFeeLedgers({ studentId: String(existing._id) });
                await financeLedgerHelper.reconcileStudentPaidAmount(String(existing._id));
                return callback(existing._id, false); // isNew = false
            }

            // Generate a unique username for the new student if not supplied
            const rawUsername = students.username ? usernameHelper.normalizeUsername(students.username) : '';
            let finalUsername = rawUsername;
            if (!finalUsername) {
                finalUsername = await usernameHelper.generateUsernameForUser({ name, email });
            } else {
                const avail = await usernameHelper.checkAvailability(finalUsername);
                if (!avail.available) {
                    finalUsername = await usernameHelper.generateUsernameForUser({ name, email });
                }
            }

            const result = await users.insertOne({
                ...update,
                primaryRole: 'STUDENT',
                role: 'student',
                username: finalUsername,
                usernameClaimed: false,
                usernameChangedAt: new Date(),
                createdAt: new Date()
            });
            await financeLedgerHelper.syncStudentFeeLedgers({ studentId: String(result.insertedId) });
            await financeLedgerHelper.reconcileStudentPaidAmount(String(result.insertedId));
            callback(result.insertedId, true); // isNew = true
        } catch (err) {
            callback(false, false);
        }
    },

    // ✅ GET STUDENTS (canonical students or enrolled learners based on options)
                getStudents: async (options = {}) => {
                    const opts = options && typeof options === 'object' ? options : {};
                    let query = {};
                    if (opts.enrolledOnly) {
                        query = { course: { $exists: true, $not: { $size: 0 } } };
                    } else if (opts.studentsOnly) {
                        query = {
                            $or: [
                                { primaryRole: 'STUDENT' },
                                { primaryRole: { $exists: false }, role: 'student' }
                            ]
                        };
                    } else {
                        // Default: return users with courses or student identity
                        query = {
                            $or: [
                                { primaryRole: 'STUDENT' },
                                { course: { $exists: true, $not: { $size: 0 } } }
                            ]
                        };
                    }

                    const studentsCol = db.get().collection(collection.STUDENTS_COLLECTION);
                    const paginated = hasPaginationParams(opts);

                    let students;
                    let pagination = null;
                    if (paginated) {
                        const { page, limit, skip } = normalizePagination(opts);
                        const [docs, total] = await Promise.all([
                            studentsCol
                                .find(query, { projection: SENSITIVE_USER_PROJECTION })
                    .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .toArray(),
            studentsCol.countDocuments(query),
            ]);
        students = docs;
        pagination = buildPaginationMeta(page, limit, total);
    } else {
        students = await studentsCol
            .find(query, { projection: SENSITIVE_USER_PROJECTION })
            .limit(MAX_UNPAGINATED_LIMIT)
            .toArray();
    }

        await Promise.all(students.map(student => decorateProfileImage(student, 'image')));
    students.forEach(student => {
        student.displayUsername = student.username ? `@${student.username}` : '';
        student.isClaimed = Boolean(student.usernameClaimed);
        // Canonical platform identity
        const rawRole = student.primaryRole || student.role || 'STUDENT';
        student.canonicalRole = String(rawRole).toUpperCase();
        student.isCanonicalStudent = student.canonicalRole === 'STUDENT';
        student.hasEnrollments = Array.isArray(student.course) && student.course.length > 0;
    });

    return paginated ? { students, pagination } : students;
},

    // ✅ GET ENROLLED LEARNERS (users with active course enrollments across all roles)
        getEnrolledLearners: (options = {}) => {
            const opts = options && typeof options === 'object' ? options : {};
            return module.exports.getStudents({ ...opts, enrolledOnly: true });
        },

            // ✅ GET REGISTERED USERS (accounts without courses — from user panel)
                    getRegisteredUsers: async (options = {}) => {
                        const opts = options && typeof options === 'object' ? options : {};
                        const query = {
                            $or: [
                                { course: { $exists: false } },
                                { course: { $size: 0 } },
                                { course: null }
                            ]
                        };

                        const studentsCol = db.get().collection(collection.STUDENTS_COLLECTION);
                        const paginated = hasPaginationParams(opts);

                        let users;
                        let pagination = null;
                        if (paginated) {
                            const { page, limit, skip } = normalizePagination(opts);
                            const [docs, total] = await Promise.all([
                                studentsCol
                                    .find(query, { projection: SENSITIVE_USER_PROJECTION })
                                    .sort({ createdAt: -1 })
                                    .skip(skip)
                                    .limit(limit)
                                    .toArray(),
                                studentsCol.countDocuments(query),
                            ]);
                            users = docs;
                            pagination = buildPaginationMeta(page, limit, total);
                        } else {
                            users = await studentsCol
                                .find(query, { projection: SENSITIVE_USER_PROJECTION })
                                .sort({ createdAt: -1 })
                .limit(MAX_UNPAGINATED_LIMIT)
                            .toArray();
                    }

                    await Promise.all(users.map(user => decorateProfileImage(user, 'image')));
                    users.forEach(user => {
                        user.displayUsername = user.username ? `@${user.username}` : '';
                        user.isClaimed = Boolean(user.usernameClaimed);
                    });

                    return paginated ? { users, pagination } : users;
                },

                updateExpiredStudents: () => {
                    let today = new Date();
                    return db.get().collection(collection.STUDENTS_COLLECTION)
                        .updateMany(
                            { End_Date: { $lt: today }, status: true },
                            { $set: { status: false } }
                        );
                },

                    changeStudentStatus: (studentId, status) => {
                        if (!ObjectId.isValid(studentId)) {
                            return Promise.reject(new Error('Invalid student'));
                        }
                        return db.get().collection(collection.STUDENTS_COLLECTION)
                            .updateOne(
                                { _id: new ObjectId(studentId) },
                                {
                                    $set: {
                                        "account_Status.isBlocked": !status,
                                        "account_Status.isActive": status,
                                    }
                                }
                            );
                    },

                        verifyStudent: (studentId) => {
                            if (!ObjectId.isValid(studentId)) {
                                return Promise.reject(new Error('Invalid student'));
                            }
                            return db.get().collection(collection.STUDENTS_COLLECTION)
                                .updateOne(
                                    { _id: new ObjectId(studentId) },
                                    { $set: { "account_Status.isVerified": true } }
                                );
                        },

                            deleteStudent: async (studentId) => {
                                try {
                                    if (!ObjectId.isValid(studentId)) throw new Error("Invalid student");

                                    let student = await db.get()
                                        .collection(collection.STUDENTS_COLLECTION)
                                        .findOne({ _id: new ObjectId(studentId) });

                                    if (!student) throw new Error("Student not found");

                                    // Delete student image from Firebase if stored as a Firebase URL
                                    if (student.image) {
                                        try {
                                            const storagePath = extractPathFromUrl(student.image);
                                            if (storagePath) await deleteFromS3(storagePath);
                                        } catch (e) {
                                            console.warn('Could not delete student image from Firebase:', e.message);
                                        }
                                    }

                                    // DELETE FROM DB
                                    await db.get()
                                        .collection(collection.STUDENTS_COLLECTION)
                                        .deleteOne({ _id: new ObjectId(studentId) });

                                    return true;

                                } catch (err) {
                                    throw err;
                                }
                            },

                                getStudentById: async (id) => {
                                    if (!ObjectId.isValid(id)) return null;
                                    const student = await db.get()
                                        .collection(collection.STUDENTS_COLLECTION)
                                        .findOne({ _id: new ObjectId(id) }, { projection: SENSITIVE_USER_PROJECTION });
                                    return decorateProfileImage(student, 'image');
                                },

                                    updateStudent: async (id, data) => {
                                        if (!ObjectId.isValid(id)) return false;

                                        const packageIds = normalizePackageIds(data.package);
                                        const dates = parseDateRange(data.Start_Date, data.End_Date);
                                        if (!packageIds.length || !dates) return false;

                                        const courses = await db.get()
                                            .collection(collection.COURSE_COLLECTION)
                                            .find({ _id: { $in: packageIds.map(pid => new ObjectId(pid)) } })
                                            .toArray();
                                        if (courses.length !== packageIds.length) return false;

                                        const current = await db.get()
                                            .collection(collection.STUDENTS_COLLECTION)
                                            .findOne({ _id: new ObjectId(id) });
                                        if (!current) return false;

                                        const existingCourses = new Map(
                                            (current.course || []).map(item => [String(item.courseId), item])
                                        );
                                        const courseData = courses.map(course => buildCourseEnrollment(
                                            course,
                                            dates,
                                            data.Duration,
                                            existingCourses.get(course._id.toString())
                                        ));
                                        const name = String(data.Name || data.name || '').trim();

                                        const updateResult = await db.get()
                                            .collection(collection.STUDENTS_COLLECTION)
                                            .updateOne(
                                                { _id: new ObjectId(id) },
                                                {
                                                    $set: {
                                                        Name: name,
                                                        name,
                                                        email: String(data.email || '').trim().toLowerCase(),
                                                        Phone_Number: data.Phone_Number,
                                                        Paid_Amount: Number(data.Paid_Amount) || 0,
                                                        Start_Date: dates.startDate,
                                                        End_Date: dates.endDate,
                                                        Duration: data.Duration || '',
                                                        package: packageIds,
                                                        course: courseData,
                                                        status: dates.endDate >= new Date(),
                                                        "account_Status.lastSeen": new Date(),
                                                        updatedAt: new Date()
                                                    }
                                                }
                                            );
                                        await financeLedgerHelper.syncStudentFeeLedgers({ studentId: String(id) });
                                        await financeLedgerHelper.reconcileStudentPaidAmount(String(id));
                                        return updateResult;
                                    },

                                        // Store Firebase public URL for student profile image
                                        updateStudentImage: async (id, imageUrl) => {
                                            if (!ObjectId.isValid(id)) return false;

                                            await db.get()
                                                .collection(collection.STUDENTS_COLLECTION)
                                                .updateOne(
                                                    { _id: new ObjectId(id) },
                                                    { $set: { image: imageUrl } }
                                                );
                                        },
};
