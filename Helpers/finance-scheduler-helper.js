'use strict';

const logger = require('./logger');
const financeLedgerHelper = require('./finance-ledger-helper');

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;

let intervalHandle = null;
let isRunning = false;

/**
 * Execute one cycle of due fee reminders and expired-deadline auto-deny checks
 * guarded against overlapping in-process runs.
 */
const runFinanceDeadlineCycle = async ({
  now = new Date(),
  minIntervalHours = 24,
  limit = 200,
} = {}) => {
  if (isRunning) {
    return { skipped: true, reason: 'already_running' };
  }

  isRunning = true;
  try {
    const reminders = await financeLedgerHelper.processDueFeeReminders({
      minIntervalHours,
      limit,
      now,
    });
    const autoDeny = await financeLedgerHelper.runAutoDenyExpiredDeadlines({
      limit,
      now,
    });
    return {
      skipped: false,
      reminders,
      autoDeny,
      expiredEnrollments: {
        deniedCount: autoDeny?.expiredEnrollmentDeniedCount || 0,
        deniedLedgerIds: autoDeny?.expiredEnrollmentLedgerIds || [],
        expiredStudentIds: autoDeny?.expiredStudentIds || [],
      },
      processedAt: now,
    };
  } catch (err) {
    logger.error('[FinanceScheduler] Deadline check cycle error:', err.message);
    throw err;
  } finally {
    isRunning = false;
  }
};

/**
 * Start the periodic finance fee reminder & auto-deny scheduler.
 * Does not keep the Node event loop alive (.unref()).
 */
const startFinanceFeeScheduler = ({
  intervalMs = Number(process.env.FINANCE_DEADLINE_CHECK_INTERVAL_MS) || DEFAULT_INTERVAL_MS,
  runOnStart = false,
} = {}) => {
  if (intervalHandle) {
    return intervalHandle;
  }

  const safeIntervalMs = Math.max(60 * 1000, Number(intervalMs) || DEFAULT_INTERVAL_MS);

  if (runOnStart) {
    runFinanceDeadlineCycle().catch((err) => {
      logger.warn('[FinanceScheduler] Initial run warning:', err.message);
    });
  }

  intervalHandle = setInterval(() => {
    runFinanceDeadlineCycle().catch((err) => {
      logger.warn('[FinanceScheduler] Scheduled run warning:', err.message);
    });
  }, safeIntervalMs);

  if (typeof intervalHandle.unref === 'function') {
    intervalHandle.unref();
  }

  logger.info(`[FinanceScheduler] Started periodic fee deadline check every ${Math.round(safeIntervalMs / 1000)}s`);
  return intervalHandle;
};

/**
 * Stop the periodic finance fee scheduler cleanly.
 */
const stopFinanceFeeScheduler = () => {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    logger.info('[FinanceScheduler] Stopped fee deadline scheduler');
  }
};

const getFinanceSchedulerStatus = () => ({
  active: Boolean(intervalHandle),
  running: isRunning,
});

module.exports = {
  DEFAULT_INTERVAL_MS,
  runFinanceDeadlineCycle,
  startFinanceFeeScheduler,
  stopFinanceFeeScheduler,
  getFinanceSchedulerStatus,
};
