/**
 * PayFlow — Time-Locked Funds Scheduler (node-cron with safe fallback)
 */

function loadNodeCron() {
  try {
    return require('node-cron');
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') {
      return null;
    }
    throw err;
  }
}

async function processDueLocks(store) {
  if (!store || typeof store.releaseDueLocks !== 'function') {
    return { releasedCount: 0, releasedLocks: [] };
  }
  return store.releaseDueLocks();
}

function startLockScheduler(store, { cronExpression = '* * * * *' } = {}) {
  const cron = loadNodeCron();

  if (cron && typeof cron.schedule === 'function') {
    const task = cron.schedule(cronExpression, () => {
      processDueLocks(store).catch(() => {});
    });
    return {
      engine: 'node-cron',
      runNow: () => processDueLocks(store),
      stop: () => task.stop()
    };
  }

  const timer = setInterval(() => {
    processDueLocks(store).catch(() => {});
  }, 60000);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    engine: 'interval-fallback',
    runNow: () => processDueLocks(store),
    stop: () => clearInterval(timer)
  };
}

module.exports = {
  loadNodeCron,
  processDueLocks,
  startLockScheduler
};
