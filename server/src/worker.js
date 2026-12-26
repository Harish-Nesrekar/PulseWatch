const {
  testConnection,
  closePool
} = require('./db');
const { getConfig } = require('./config/env');
const { startMonitorWorker } = require('./services/monitor');
const { createAlertManager } = require('./services/alerts');
const {
  processPendingPushDeliveries
} = require('./services/pushNotifications');
const {
  createPushDeliveryWorker
} = require('./services/push-delivery-worker');
const logger = require('./utils/logger');

let worker;
let pushWorker;
let shutdownPromise;

async function start() {
  try {
    await testConnection();
    if (shutdownPromise) return;

    worker = startMonitorWorker({
      intervalMs: getConfig().monitorWorkerIntervalMs,
      alertManager: createAlertManager()
    });

    await worker.ready;

    pushWorker = createPushDeliveryWorker({
      processDeliveries: processPendingPushDeliveries,
      intervalMs: 5000,
      onError: error => {
        logger.error('push', 'push delivery worker failed', { error });
      }
    });

    pushWorker.start();

    logger.info('push', 'independent push delivery worker started', {
      intervalMs: 5000
    });
  } catch (error) {
    logger.error('worker', 'worker startup failed', { error });

    try {
      if (pushWorker) await pushWorker.stop();
      if (worker) await worker.stop();
    } catch (closeError) {
      logger.error('worker', 'worker cleanup failed', {
        error: closeError
      });
    }

    try {
      await closePool();
    } catch (closeError) {
      logger.error('worker', 'database pool cleanup failed', {
        error: closeError
      });
    }

    process.exitCode = 1;
  }
}

async function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;

  shutdownPromise = (async () => {
    logger.info('worker', 'shutdown started', {
      signal,
      workerId: worker?.workerId
    });

    const forceTimer = setTimeout(() => {
      logger.error('worker', 'shutdown grace period exceeded', {
        workerId: worker?.workerId
      });
      process.exit(1);
    }, 90000);

    let failed = false;

    for (const [name, instance] of [
      ['push', pushWorker],
      ['monitor', worker]
    ]) {
      if (!instance) continue;

      try {
        await instance.stop();
      } catch (error) {
        failed = true;
        logger.error('worker', `${name} worker shutdown failed`, {
          signal,
          error
        });
      }
    }

    try {
      await closePool();
    } catch (error) {
      failed = true;
      logger.error('worker', 'database pool shutdown failed', {
        signal,
        error
      });
    }

    clearTimeout(forceTimer);

    if (failed) {
      process.exitCode = 1;
      logger.warn('worker', 'shutdown completed with cleanup errors', {
        signal,
        workerId: worker?.workerId
      });
    } else {
      logger.info('worker', 'shutdown completed', {
        signal,
        workerId: worker?.workerId
      });
    }
  })();

  return shutdownPromise;
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start();