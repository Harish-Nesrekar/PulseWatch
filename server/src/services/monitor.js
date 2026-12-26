const { randomUUID, createHash } = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const { pool } = require('../db');
const { getConfig } = require('../config/env');
const logger = require('../utils/logger');
const { validatePublicUrl } = require('./ssrf');
const { persistIncidentEvent } = require('./incident-events');

const REDIRECT_STATUSES = [301, 302, 303, 307, 308];
const MAX_REDIRECTS = 3;
const MAX_MONITOR_TIMEOUT_MS = 60000;
const MAX_TIMER_MS = 2147483647;

function normalizeTimerMs(value, fallback, maximum = MAX_TIMER_MS) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) return fallback;
  return Math.min(number, maximum);
}

function mysqlDate(date = new Date()) {
  return date.toISOString().slice(0, 23).replace('T', ' ');
}

function getPositiveNumber(value, fallback) {
  return normalizeTimerMs(value, fallback, MAX_MONITOR_TIMEOUT_MS);
}

function getThreshold(value, fallback) {
  const number = Math.floor(Number(value));

  return Number.isInteger(number) && number >= 1 && number <= 20
    ? number
    : fallback;
}

function classifyHealthCheckError(message) {
  const text = String(message || '').toLowerCase();
  if (text.includes('timed out') || text.includes('timeout')) return 'timeout';
  if (text.includes('private') || text.includes('reserved') || text.includes('ssrf')) return 'ssrf_blocked';
  if (text.includes('resolve') || text.includes('dns') || text.includes('enotfound') || text.includes('eai_again')) return 'dns';
  if (text.includes('certificate') || text.includes('cert') || text.includes('ssl') || text.includes('tls')) return 'tls';
  if (text.includes('redirect')) return 'redirect';
  if (text.includes('econnrefused') || text.includes('connection') || text.includes('socket')) return 'connection';
  return 'health_check_failed';
}

function retryableHealthCheckError(errorType) {
  return ['timeout', 'dns', 'tls', 'connection'].includes(errorType);
}

function waitForRetry(attempt) {
  const delayMs = Math.min(250 * (2 ** Math.max(0, attempt - 1)), 2500);
  return new Promise(resolve => setTimeout(resolve, delayMs));
}

function calculateLeaseSeconds(timeoutMs, attempts, safetyMarginMs = 30000) {
  const safeTimeout = normalizeTimerMs(timeoutMs, 10000, MAX_TIMER_MS);
  const safeAttempts = normalizeTimerMs(attempts, 1, 3);

  let retryDelayMs = 0;
  for (let attempt = 2; attempt <= safeAttempts; attempt += 1) {
    retryDelayMs += Math.min(250 * (2 ** (attempt - 1)), 2500);
  }

  return Math.ceil(
    (safeTimeout * safeAttempts + retryDelayMs + safetyMarginMs) / 1000
  );
}

function transitionMonitorState(monitor, checkStatus) {
  const failureThreshold = getThreshold(monitor.failure_threshold, 3);
  const recoveryThreshold = getThreshold(monitor.recovery_threshold, 2);

  const previousFailures = Number(monitor.consecutive_failures || 0);
  const previousSuccesses = Number(monitor.consecutive_successes || 0);

  let consecutiveFailures = previousFailures;
  let consecutiveSuccesses = previousSuccesses;

  let nextStatus = monitor.status || 'PENDING';

  let transitionedToDown = false;
  let transitionedToUp = false;

  if (checkStatus === 'DOWN') {
    consecutiveFailures = previousFailures + 1;
    consecutiveSuccesses = 0;

    if (nextStatus !== 'DOWN' && consecutiveFailures >= failureThreshold) {
      nextStatus = 'DOWN';
      transitionedToDown = true;
    }
  } else {
    consecutiveSuccesses = previousSuccesses + 1;
    consecutiveFailures = 0;

    if (
      (nextStatus === 'DOWN' || nextStatus === 'PENDING') &&
      consecutiveSuccesses >= recoveryThreshold
    ) {
      nextStatus = 'UP';
      transitionedToUp = monitor.status === 'DOWN';
    }
  }

  return {
    nextStatus,
    consecutiveFailures,
    consecutiveSuccesses,
    transitionedToDown,
    transitionedToUp,
    recoveryThreshold
  };
}

function requestHeaders(url, validated, method, timeoutMs) {
  const client = url.protocol === 'https:' ? https : http;
  const addresses = validated.addresses;
  const hostname = validated.hostname;

  return new Promise((resolve, reject) => {
    let settled = false;

    const request = client.request(
      url,
      {
        method,
        agent: false,
        headers: {
          'user-agent': 'PulseWatch-Monitor/1.0'
        },
        servername: net.isIP(hostname) ? undefined : hostname,
        lookup: (requestedHost, options, callback) => {
          if (
            requestedHost.toLowerCase().replace(/\.$/, '') !== hostname
          ) {
            callback(new Error('Unexpected hostname during connection'));
            return;
          }

          if (options?.all) {
            callback(null, addresses);
            return;
          }

          const address = addresses[0];
          callback(null, address.address, address.family);
        }
      },
      response => {
        const metadata = {
          contentType: response.headers['content-type'] || null,
          contentLength: response.headers['content-length'] || null,
          server: response.headers.server || null
        };

        settled = true;

        resolve({
          statusCode: response.statusCode || null,
          location: response.headers.location || null,
          metadata
        });

        response.destroy();
      }
    );

    const timer = setTimeout(() => {
      request.destroy(new Error('Request timed out'));
    }, timeoutMs);

    request.once('error', error => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });

    request.once('close', () => clearTimeout(timer));

    request.end();
  });
}

async function performHealthCheck(monitor, options = {}) {
  const validateUrl = options.validateUrl || validatePublicUrl;
  const sendRequest = options.request || requestHeaders;

  const started = Date.now();
  const configuredTimeout = getConfig().monitorTimeoutMs;
  const timeoutMs = normalizeTimerMs(
    options.timeoutMs ?? configuredTimeout,
    configuredTimeout,
    MAX_MONITOR_TIMEOUT_MS
  );
  const deadline = started + timeoutMs;

  let status = 'DOWN';
  let statusCode = null;
  let error = null;
  let errorType = null;
  let metadata = null;

  let target = monitor.url;
  let redirects = 0;

  try {
    while (true) {
      const remainingMs = deadline - Date.now();

      if (remainingMs <= 0) {
        throw new Error('Request timed out');
      }

      let validationTimer;
      let validation;

      try {
        validation = await Promise.race([
          validateUrl(target, { timeoutMs: remainingMs }),
          new Promise((resolve, reject) => {
            validationTimer = setTimeout(
              () => reject(new Error('Request timed out')),
              remainingMs
            );
          })
        ]);
      } finally {
        clearTimeout(validationTimer);
      }

      const requestTimeoutMs = deadline - Date.now();
      if (requestTimeoutMs <= 0) {
        throw new Error('Request timed out');
      }

      const response = await sendRequest(
        validation.url,
        validation,
        monitor.method || 'GET',
        requestTimeoutMs
      );

      statusCode = response.statusCode;

      metadata = {
        ...response.metadata,
        redirects
      };

      if (REDIRECT_STATUSES.includes(statusCode)) {
        if (!response.location || redirects >= MAX_REDIRECTS) {
          throw new Error('Too many or invalid redirects');
        }

        target = new URL(response.location, validation.url).toString();
        redirects += 1;
        continue;
      }

      const expectedStatus = Number(monitor.expected_status || 200);

      status = statusCode === expectedStatus ? 'UP' : 'DOWN';

      if (status === 'DOWN') {
        error = `Expected HTTP ${expectedStatus}, received ${statusCode}`;
        errorType = 'http_status';
      }

      break;
    }
  } catch (err) {
    error =
      err.message === 'Request timed out'
        ? err.message
        : err.message || 'Health check failed';
    errorType = classifyHealthCheckError(error);
  }

  return {
    status,
    statusCode,
    latency: Date.now() - started,
    error,
    errorType,
    metadata,
    checkedAt: mysqlDate()
  };
}

async function acquireCheckLease(monitorId, retryAttempts = 1, database = pool) {
  const connection = await database.getConnection();

  try {
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `
      SELECT
        id,
        is_active,
        check_lease_token,
        check_lease_until,
        check_lease_until > UTC_TIMESTAMP(3) AS lease_active
      FROM monitors
      WHERE id = ?
      FOR UPDATE
      `,
      [monitorId]
    );

    if (rows.length === 0) {
      await connection.rollback();

      return {
        acquired: false,
        reason: 'MONITOR_NOT_FOUND'
      };
    }

    const monitor = rows[0];

    if (!monitor.is_active) {
      await connection.rollback();

      return {
        acquired: false,
        reason: 'MONITOR_PAUSED'
      };
    }

    if (Number(monitor.lease_active) === 1) {
      await connection.rollback();

      return {
        acquired: false,
        reason: 'CHECK_ALREADY_RUNNING'
      };
    }

    const leaseToken = randomUUID();
    const timeoutMs = getConfig().monitorTimeoutMs;
    const leaseSeconds = calculateLeaseSeconds(timeoutMs, retryAttempts);

    await connection.execute(
      `
      UPDATE monitors
      SET
        check_lease_token = ?,
        check_lease_until = DATE_ADD(
          UTC_TIMESTAMP(3),
          INTERVAL ? SECOND
        )
      WHERE id = ?
      `,
      [leaseToken, leaseSeconds, monitorId]
    );

    await connection.commit();

    return {
      acquired: true,
      leaseToken
    };
  } catch (err) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      logger.error('monitor', 'lease acquisition rollback failed', {
        monitorId,
        error: rollbackError
      });
    }

    throw err;
  } finally {
    connection.release();
  }
}
async function saveCheckResult(monitorId, leaseToken, result, database = pool) {
  const connection = await database.getConnection();

  try {
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `
      SELECT
        *,
        check_lease_until > UTC_TIMESTAMP(3) AS lease_active
      FROM monitors
      WHERE id = ?
      FOR UPDATE
      `,
      [monitorId]
    );

    if (rows.length === 0) {
      await connection.rollback();

      return {
        saved: false,
        reason: 'MONITOR_NOT_FOUND'
      };
    }

    const monitor = rows[0];

    if (
      monitor.check_lease_token !== leaseToken ||
      Number(monitor.lease_active) !== 1
    ) {
      await connection.rollback();

      return {
        saved: false,
        reason: 'STALE_CHECK_RESULT'
      };
    }

    if (!monitor.is_active) {
      await connection.execute(
        `
        UPDATE monitors
        SET
          check_lease_token = NULL,
          check_lease_until = NULL
        WHERE id = ?
        `,
        [monitorId]
      );

      await connection.commit();

      return {
        saved: false,
        reason: 'MONITOR_PAUSED'
      };
    }

    const {
      nextStatus,
      consecutiveFailures,
      consecutiveSuccesses,
      transitionedToDown,
      transitionedToUp,
      recoveryThreshold
    } = transitionMonitorState(monitor, result.status);

    // Save every individual health-check result.
    await connection.execute(
      `
      INSERT INTO checks (
        id,
        monitor_id,
        status,
        status_code,
        latency_ms,
        error,
        response_metadata,
        checked_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        randomUUID(),
        monitorId,
        result.status,
        result.statusCode,
        result.latency,
        result.error,
        result.metadata ? JSON.stringify(result.metadata) : null,
        result.checkedAt
      ]
    );

    // Update the monitor's confirmed health state.
    await connection.execute(
      `
      UPDATE monitors
      SET
        status = ?,
        last_checked_at = ?,
        last_status_code = ?,
        last_latency_ms = ?,
        consecutive_failures = ?,
        consecutive_successes = ?,
        check_lease_token = NULL,
        check_lease_until = NULL,
        updated_at = UTC_TIMESTAMP(3)
      WHERE id = ?
      `,
      [
        nextStatus,
        result.checkedAt,
        result.statusCode,
        result.latency,
        consecutiveFailures,
        consecutiveSuccesses,
        monitorId
      ]
    );

    // Keep the related incident ID so notifications can deep-link to it.
    let incidentId = null;

    // Create an incident only on a confirmed transition. A manually resolved
    // incident must not be recreated on every check while the monitor stays down.
    if (transitionedToDown) {
      const [activeIncidents] = await connection.execute(
        `
        SELECT id
        FROM incidents
        WHERE monitor_id = ?
          AND status IN ('OPEN', 'ACKNOWLEDGED')
        LIMIT 1
        FOR UPDATE
        `,
        [monitorId]
      );

      if (activeIncidents.length === 0) {
        incidentId = randomUUID();

        await connection.execute(
          `
          INSERT INTO incidents (
            id,
            user_id,
            monitor_id,
            title,
            message,
            status,
            started_at
          )
          VALUES (?, ?, ?, ?, ?, 'OPEN', ?)
          `,
          [
            incidentId,
            monitor.user_id,
            monitorId,
            `${monitor.name} is down`,
            result.error || 'Health check failed',
            result.checkedAt
          ]
        );

        await persistIncidentEvent(connection, {
          incidentId,
          eventType: 'CREATED',
          message: result.error || 'Health check failed'
        });
      } else {
        incidentId = activeIncidents[0].id;

        await connection.execute(
          `
          UPDATE incidents
          SET message = ?
          WHERE id = ?
          `,
          [result.error || 'Health check failed', incidentId]
        );
      }
    }

    // Create exactly one notification when the monitor transitions to DOWN.
    // This insert is part of the same transaction as the monitor/incident update.

    if (transitionedToDown) {
      const eventKey = createHash('sha256')
        .update(`${monitorId}:DOWN:${result.checkedAt}`)
        .digest('hex');

      const notificationId = randomUUID();

      const [insertResult] = await connection.execute(
        `
    INSERT INTO notifications (
      id,
      user_id,
      monitor_id,
      incident_id,
      event_key,
      type,
      title,
      message,
      link
    )
    VALUES (?, ?, ?, ?, ?, 'MONITOR_DOWN', ?, ?, ?)
    ON DUPLICATE KEY UPDATE id = id
    `,
        [
          notificationId,
          monitor.user_id,
          monitorId,
          incidentId,
          eventKey,
          `${monitor.name} is down`,
          result.error || 'The monitor failed its health checks.',
          incidentId
            ? `/incidents/${incidentId}`
            : `/monitors/${monitorId}`
        ]
      );

      // Queue push delivery only when a new notification was inserted.
      if (insertResult.affectedRows === 1) {
        await connection.execute(
          `
      INSERT INTO push_delivery_outbox (
        id,
        notification_id,
        user_id
      )
      VALUES (?, ?, ?)
      `,
          [
            randomUUID(),
            notificationId,
            monitor.user_id
          ]
        );
      }
    }



    // Resolve active incidents only after confirmed recovery.
    if (transitionedToUp) {
      const [activeIncidents] = await connection.execute(
        `
        SELECT id
        FROM incidents
        WHERE monitor_id = ?
          AND status IN ('OPEN', 'ACKNOWLEDGED')
        FOR UPDATE
        `,
        [monitorId]
      );

      const recoveredIncidentId = activeIncidents[0]?.id || null;
      const recoveryMessage =
        `Automatically resolved after ${recoveryThreshold} consecutive successful health checks.`;

      // Resolve the active incident in the same transaction.
      await connection.execute(
        `
        UPDATE incidents
        SET
          status = 'RESOLVED',
          resolved_at = ?,
          resolution_type = 'AUTOMATIC',
          resolution_note = ?
        WHERE monitor_id = ?
          AND status IN ('OPEN', 'ACKNOWLEDGED')
        `,
        [
          result.checkedAt,
          recoveryMessage,
          monitorId
        ]
      );

      for (const activeIncident of activeIncidents) {
        await persistIncidentEvent(connection, {
          incidentId: activeIncident.id,
          eventType: 'RESOLVED',
          message: recoveryMessage
        });
      }

      // Create the recovery notification.
      const eventKey = createHash('sha256')
        .update(`${monitorId}:RECOVERED:${result.checkedAt}`)
        .digest('hex');

      const notificationId = randomUUID();

      const [insertResult] = await connection.execute(
        `
        INSERT INTO notifications (
          id,
          user_id,
          monitor_id,
          incident_id,
          event_key,
          type,
          title,
          message,
          link
        )
        VALUES (?, ?, ?, ?, ?, 'MONITOR_RECOVERED', ?, ?, ?)
        ON DUPLICATE KEY UPDATE id = id
        `,
        [
          notificationId,
          monitor.user_id,
          monitorId,
          recoveredIncidentId,
          eventKey,
          `${monitor.name} has recovered`,
          `The monitor is healthy again after ${recoveryThreshold} consecutive successful health checks.`,
          recoveredIncidentId
            ? `/incidents/${recoveredIncidentId}`
            : `/monitors/${monitorId}`
        ]
      );

      // Queue push delivery only when a new notification was inserted.
      if (insertResult.affectedRows === 1) {
        await connection.execute(
          `
          INSERT INTO push_delivery_outbox (
            id,
            notification_id,
            user_id
          )
          VALUES (?, ?, ?)
          `,
          [
            randomUUID(),
            notificationId,
            monitor.user_id
          ]
        );
      }
    }



    await connection.commit();

    return {
      saved: true,
      status: nextStatus,
      checkStatus: result.status,
      consecutiveFailures,
      consecutiveSuccesses,
      transitionedToDown,
      transitionedToUp,
      checkedAt: result.checkedAt
    };
  } catch (err) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      logger.error('monitor', 'check result rollback failed', {
        monitorId,
        error: rollbackError
      });
    }

    logger.error('monitor', 'check result persistence failed', {
      monitorId,
      error: err
    });

    throw err;
  } finally {
    connection.release();
  }
}
async function releaseCheckLease(monitorId, leaseToken, database = pool) {
  try {
    await database.execute(
      `
      UPDATE monitors
      SET
        check_lease_token = NULL,
        check_lease_until = NULL
      WHERE id = ?
        AND check_lease_token = ?
      `,
      [monitorId, leaseToken]
    );
  } catch (err) {
    logger.error('monitor', 'could not release check lease', {
      monitorId,
      error: err
    });
  }
}

async function runCheck(monitor, options = {}) {
  const monitorId = monitor.id;
  const attempts = normalizeTimerMs(
    options.retryAttempts ?? getConfig().monitorRetryAttempts,
    1,
    3
  );

  const database = options.database || pool;
  const lease = await acquireCheckLease(monitorId, attempts, database);

  if (!lease.acquired) {
    return {
      skipped: true,
      reason: lease.reason
    };
  }

  try {

    let result = await performHealthCheck(monitor, options);

    for (let attempt = 2; attempt <= attempts; attempt += 1) {
      if (
        result.status === 'UP' ||
        !retryableHealthCheckError(result.errorType)
      ) {
        break;
      }

      await waitForRetry(attempt);
      result = await performHealthCheck(monitor, options);
      result.attemptNumber = attempt;
    }

    result.metadata = {
      ...(result.metadata || {}),
      errorType: result.errorType,
      attemptNumber: result.attemptNumber || 1
    };

    return await saveCheckResult(
      monitorId,
      lease.leaseToken,
      result,
      database
    );
  } catch (err) {
    await releaseCheckLease(monitorId, lease.leaseToken, database);
    throw err;
  }
}

let cyclePromise = null;
let activeWorkerInstance = null;

async function runDueChecks(options = {}) {
  if (cyclePromise) {
    return cyclePromise;
  }

  cyclePromise = (async () => {
    try {
      const concurrency = Number(getConfig().monitorConcurrency);

      if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 25) {
        throw new Error('MONITOR_CONCURRENCY must be an integer between 1 and 25');
      }
      const database = options.database || pool;

      const [dueMonitors] = await database.execute(
        `
        SELECT
  id,
  url,
  method,
  expected_status,
  last_checked_at,
  interval_seconds
        FROM monitors
        WHERE
          is_active = 1
          AND (
            last_checked_at IS NULL
            OR DATE_ADD(
              last_checked_at,
              INTERVAL interval_seconds SECOND
            ) <= UTC_TIMESTAMP(3)
          )
          AND (
            check_lease_until IS NULL
            OR check_lease_until <= UTC_TIMESTAMP(3)
          )
        ORDER BY
          last_checked_at IS NOT NULL,
          last_checked_at ASC
               LIMIT ${concurrency}
        `
      );

      const nowMs = Date.now();
      const schedulingDelayMs = dueMonitors.reduce((maximum, monitor) => {
        if (!monitor.last_checked_at) return Math.max(maximum, 0);
        const lastChecked = new Date(
          String(monitor.last_checked_at).replace(' ', 'T') + 'Z'
        ).getTime();
        if (!Number.isFinite(lastChecked)) return maximum;
        const dueAt = lastChecked + Number(monitor.interval_seconds) * 1000;
        return Math.max(maximum, Math.max(0, nowMs - dueAt));
      }, 0);

      if (dueMonitors.length > 0) {
        logger.info('worker', 'monitor scheduling cycle', {
          dueCount: dueMonitors.length,
          maxSchedulingDelayMs: schedulingDelayMs
        });
      }

      await Promise.all(
        dueMonitors.map(async monitor => {
          try {
            const result = await (options.runCheck || runCheck)(monitor, {
              database
            });

            if (result?.saved) {
              await options.onCheckCompleted?.(monitor, result);
            }
          } catch (err) {
            logger.error('monitor', 'monitor check failed', {
              monitorId: monitor.id,
              error: err
            });
          }
        })
      );

      return true;
    } catch (err) {
      logger.error('worker', 'monitor scheduling cycle failed', {
        error: err
      });

      throw err;
    } finally {
      cyclePromise = null;
    }
  })();

  return cyclePromise;
}

function startMonitorWorker(options = {}) {
  if (activeWorkerInstance) {
    logger.warn('monitor', 'monitor worker already running in this process', {
      workerId: activeWorkerInstance.workerId
    });
    return activeWorkerInstance;
  }

  const intervalMs = normalizeTimerMs(
    options.intervalMs ?? getConfig().monitorWorkerIntervalMs,
    15000,
    60000
  );

  const { createWorkerHealthStore } = require('./worker-health');

  const healthStore =
    options.healthStore || createWorkerHealthStore(pool);

  const workerId = healthStore.workerId || 'test-worker';

  let stopped = false;
  let interval;
  let cycleInFlight;
  let startPromise;

  const runCycle = () => {
    if (stopped) return Promise.resolve();

    if (cycleInFlight) return cycleInFlight;

    cycleInFlight = (async () => {
      try {
        await healthStore.beginCycle?.();

        await (options.runDueChecks || runDueChecks)({
          ...options,

          onCheckCompleted: async (monitor, result) => {
            await healthStore.checkCompleted?.();

            await options.onCheckCompleted?.(monitor, result);

            logger.info('worker', 'monitor check completed', {
              workerId,
              monitorId: monitor.id,
              status: result.checkStatus
            });
          }
        });

        // Process queued browser push notifications after each monitor cycle.
        if (options.onCycleCompleted) {
          logger.info('push', 'push processor callback started', {
            workerId
          });

          try {
            await options.onCycleCompleted();

            logger.info('push', 'push processor callback completed', {
              workerId
            });
          } catch (pushError) {
            // Push delivery failures must not mark monitor checks as failed.
            logger.error('push', 'push processor callback failed', {
              workerId,
              error: pushError
            });
          }
        }

        await healthStore.completeCycle?.();
      } catch (error) {
        await healthStore.failCycle?.();

        logger.error('worker', 'monitor cycle failed', {
          workerId,
          error
        });

        if (options.alertManager) {
          try {
            await options.alertManager.send('worker_cycle_failed');
          } catch (alertError) {
            logger.error('worker', 'cycle failure alert failed', {
              workerId,
              error: alertError
            });
          }
        }
      } finally {
        cycleInFlight = null;
      }
    })();

    return cycleInFlight;
  };

  startPromise = (async () => {
    await healthStore.start?.();

    if (stopped) return;

    logger.info('worker', 'monitor worker started', {
      workerId,
      intervalMs
    });

    interval = setInterval(() => {
      void runCycle();
    }, intervalMs);

    interval.unref?.();

    void runCycle();
  })();

  startPromise.catch(error => {
    logger.error('worker', 'monitor worker initialization failed', {
      workerId,
      error
    });
  });

  const workerInstance = {
    workerId,

    ready: startPromise,

    runOnce: async () => {
      await startPromise;
      return runCycle();
    },

    async stop() {
      if (stopped) return;

      stopped = true;

      clearInterval(interval);

      await startPromise;

      if (cycleInFlight) {
        await cycleInFlight;
      }

      await healthStore.markStopping?.();
      await healthStore.stop?.();

      logger.info('worker', 'monitor worker stopped', {
        workerId
      });
      if (activeWorkerInstance === workerInstance) {
        activeWorkerInstance = null;
      }
    }
  };
  activeWorkerInstance = workerInstance;
  return workerInstance;
}

module.exports = {
  performHealthCheck,
  transitionMonitorState,
  runCheck,
  runDueChecks,
  startMonitorWorker,
  normalizeTimerMs,
  calculateLeaseSeconds,
  classifyHealthCheckError,
  acquireCheckLease,
  saveCheckResult,
  releaseCheckLease
};
