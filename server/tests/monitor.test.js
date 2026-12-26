
const test = require('node:test');
const assert = require('node:assert/strict');
const { validatePublicUrl, isPrivate } = require('../src/services/ssrf');

// Set test configuration before loading monitor.js.
// monitor.js imports db.js, which initializes the application config.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET =
  process.env.JWT_SECRET || 'pulsewatch-test-secret-at-least-32-characters-long';
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_NAME = process.env.DB_NAME || 'pulsewatch';
process.env.DB_USER = process.env.DB_USER || 'root';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '';

const {
  transitionMonitorState,
  performHealthCheck,
  normalizeTimerMs,
  calculateLeaseSeconds,
  classifyHealthCheckError,
  acquireCheckLease,
  saveCheckResult,
  releaseCheckLease,
  runCheck,
  startMonitorWorker,
  runDueChecks
} = require('../src/services/monitor');

test('UP monitor remains UP after a successful check', () => {
  const result = transitionMonitorState(
    {
      status: 'UP',
      failure_threshold: 3,
      recovery_threshold: 2,
      consecutive_failures: 0,
      consecutive_successes: 0
    },
    'UP'
  );

  assert.equal(result.nextStatus, 'UP');
  assert.equal(result.consecutiveSuccesses, 1);
  assert.equal(result.consecutiveFailures, 0);
  assert.equal(result.transitionedToDown, false);
  assert.equal(result.transitionedToUp, false);
});

test('monitor transitions to DOWN only after failure threshold', () => {
  const monitor = {
    status: 'UP',
    failure_threshold: 3,
    recovery_threshold: 2,
    consecutive_failures: 1,
    consecutive_successes: 0
  };

  const secondFailure = transitionMonitorState(monitor, 'DOWN');

  assert.equal(secondFailure.nextStatus, 'UP');
  assert.equal(secondFailure.consecutiveFailures, 2);
  assert.equal(secondFailure.transitionedToDown, false);

  const thirdFailure = transitionMonitorState(
    {
      ...monitor,
      consecutive_failures: 2
    },
    'DOWN'
  );

  assert.equal(thirdFailure.nextStatus, 'DOWN');
  assert.equal(thirdFailure.consecutiveFailures, 3);
  assert.equal(thirdFailure.transitionedToDown, true);
});

test('already DOWN monitor does not generate another DOWN transition', () => {
  const result = transitionMonitorState(
    {
      status: 'DOWN',
      failure_threshold: 3,
      recovery_threshold: 2,
      consecutive_failures: 3,
      consecutive_successes: 0
    },
    'DOWN'
  );

  assert.equal(result.nextStatus, 'DOWN');
  assert.equal(result.transitionedToDown, false);
  assert.equal(result.consecutiveFailures, 4);
});

test('DOWN monitor requires recovery threshold before becoming UP', () => {
  const monitor = {
    status: 'DOWN',
    failure_threshold: 3,
    recovery_threshold: 2,
    consecutive_failures: 3,
    consecutive_successes: 0
  };

  const firstSuccess = transitionMonitorState(monitor, 'UP');

  assert.equal(firstSuccess.nextStatus, 'DOWN');
  assert.equal(firstSuccess.consecutiveSuccesses, 1);
  assert.equal(firstSuccess.transitionedToUp, false);

  const secondSuccess = transitionMonitorState(
    {
      ...monitor,
      consecutive_successes: 1,
      consecutive_failures: 0
    },
    'UP'
  );

  assert.equal(secondSuccess.nextStatus, 'UP');
  assert.equal(secondSuccess.consecutiveSuccesses, 2);
  assert.equal(secondSuccess.transitionedToUp, true);
});

test('DOWN monitor resets successful checks after another failure', () => {
  const result = transitionMonitorState(
    {
      status: 'DOWN',
      failure_threshold: 3,
      recovery_threshold: 2,
      consecutive_failures: 3,
      consecutive_successes: 1
    },
    'DOWN'
  );

  assert.equal(result.nextStatus, 'DOWN');
  assert.equal(result.consecutiveSuccesses, 0);
  assert.equal(result.transitionedToUp, false);
});

test('PENDING monitor becomes UP after recovery threshold', () => {
  const result = transitionMonitorState(
    {
      status: 'PENDING',
      failure_threshold: 3,
      recovery_threshold: 2,
      consecutive_failures: 0,
      consecutive_successes: 1
    },
    'UP'
  );

  assert.equal(result.nextStatus, 'UP');
  assert.equal(result.consecutiveSuccesses, 2);
  assert.equal(result.transitionedToUp, false);
});

test('default thresholds are used when threshold values are missing', () => {
  const firstFailure = transitionMonitorState(
    {
      status: 'UP',
      consecutive_failures: 0,
      consecutive_successes: 0
    },
    'DOWN'
  );

  assert.equal(firstFailure.nextStatus, 'UP');
  assert.equal(firstFailure.consecutiveFailures, 1);
  assert.equal(firstFailure.transitionedToDown, false);
});

test('timer values are bounded and reject unsafe values', () => {
  assert.equal(normalizeTimerMs(15000, 1000, 60000), 15000);
  assert.equal(normalizeTimerMs(2147483648, 1000, 60000), 60000);
  assert.equal(normalizeTimerMs(-1, 1000, 60000), 1000);
  assert.equal(normalizeTimerMs('not-a-number', 1000, 60000), 1000);
});

test('health-check errors are classified for diagnostics and retries', () => {
  assert.equal(classifyHealthCheckError('Request timed out'), 'timeout');
  assert.equal(classifyHealthCheckError('ENOTFOUND example.invalid'), 'dns');
  assert.equal(classifyHealthCheckError('certificate has expired'), 'tls');
  assert.equal(classifyHealthCheckError('connect ECONNREFUSED'), 'connection');
  assert.equal(classifyHealthCheckError('Too many redirects'), 'redirect');
  assert.equal(classifyHealthCheckError('Private network targets are not allowed'), 'ssrf_blocked');
});


test('lease duration covers every configured retry and retry delay', () => {
  const oneAttempt = calculateLeaseSeconds(60000, 1);
  const threeAttempts = calculateLeaseSeconds(60000, 3);

  assert.equal(oneAttempt, 90);
  assert.equal(threeAttempts, 212);
  assert.ok(threeAttempts > oneAttempt);
});

test('lease duration safely handles invalid retry counts and timeouts', () => {
  assert.equal(calculateLeaseSeconds(60000, 0), 90);
  assert.equal(calculateLeaseSeconds(0, 3), 62);
});


// Lease persistence tests use injected database connections.
// They never connect to or modify the application's MySQL database.

function createLeaseDatabase(selectRows = []) {
  const calls = [];
  const connection = {
    async beginTransaction() {
      calls.push('begin');
    },
    async execute(sql, values) {
      calls.push({ sql, values });
      if (/SELECT/i.test(sql)) return [selectRows];
      return [{ affectedRows: 1 }];
    },
    async commit() {
      calls.push('commit');
    },
    async rollback() {
      calls.push('rollback');
    },
    release() {
      calls.push('release');
    }
  };

  return {
    calls,
    async getConnection() {
      return connection;
    },
    async execute(sql, values) {
      calls.push({ sql, values });
      return [{ affectedRows: 1 }];
    }
  };
}

test('lease acquisition claims an active monitor with a new token', async () => {
  const database = createLeaseDatabase([{
    id: 'monitor-test',
    is_active: 1,
    check_lease_token: null,
    check_lease_until: null,
    lease_active: 0
  }]);

  const result = await acquireCheckLease('monitor-test', 1, database);

  assert.equal(result.acquired, true);
  assert.equal(typeof result.leaseToken, 'string');
  assert.ok(result.leaseToken.length > 0);
  assert.ok(database.calls.includes('commit'));
  assert.ok(database.calls.includes('release'));

  const update = database.calls.find(
    call => typeof call === 'object' && /UPDATE monitors/i.test(call.sql)
  );
  assert.ok(update);
  assert.equal(update.values[0], result.leaseToken);
});

test('expired lease can be reclaimed with a new ownership token', async () => {
  const database = createLeaseDatabase([{
    id: 'monitor-test',
    is_active: 1,
    check_lease_token: 'old-worker-token',
    check_lease_until: 'expired',
    lease_active: 0
  }]);

  const result = await acquireCheckLease('monitor-test', 1, database);

  assert.equal(result.acquired, true);
  assert.notEqual(result.leaseToken, 'old-worker-token');
  assert.ok(database.calls.includes('commit'));
});

test('active lease prevents another worker from acquiring the monitor', async () => {
  const database = createLeaseDatabase([{
    id: 'monitor-test',
    is_active: 1,
    check_lease_token: 'current-worker-token',
    check_lease_until: 'future',
    lease_active: 1
  }]);

  const result = await acquireCheckLease('monitor-test', 1, database);

  assert.deepEqual(result, {
    acquired: false,
    reason: 'CHECK_ALREADY_RUNNING'
  });
  assert.ok(database.calls.includes('rollback'));
  assert.ok(!database.calls.includes('commit'));
});

test('stale worker result is rejected before inserting a check', async () => {
  const database = createLeaseDatabase([{
    id: 'monitor-test',
    is_active: 1,
    check_lease_token: 'new-worker-token',
    lease_active: 1
  }]);

  const result = await saveCheckResult(
    'monitor-test',
    'old-worker-token',
    { status: 'UP' },
    database
  );

  assert.deepEqual(result, {
    saved: false,
    reason: 'STALE_CHECK_RESULT'
  });

  assert.ok(database.calls.includes('rollback'));
  assert.ok(!database.calls.some(
    call => typeof call === 'object' && /INSERT INTO checks/i.test(call.sql)
  ));
});

test('lease release is restricted to the matching ownership token', async () => {
  const database = createLeaseDatabase();

  await releaseCheckLease(
    'monitor-test',
    'old-worker-token',
    database
  );

  const update = database.calls.find(
    call => typeof call === 'object' && /UPDATE monitors/i.test(call.sql)
  );

  assert.ok(update);
  assert.match(update.sql, /check_lease_token\s*=\s*\?/i);
  assert.deepEqual(update.values, [
    'monitor-test',
    'old-worker-token'
  ]);
});


test('shutdown waits for the active cycle before marking the worker as stopping', async () => {
  const events = [];
  let releaseCycle;
  let signalCycleStarted;

  const cycleStarted = new Promise(resolve => {
    signalCycleStarted = resolve;
  });

  const activeCycle = new Promise(resolve => {
    releaseCycle = resolve;
  });

  const healthStore = {
    workerId: 'shutdown-regression-test',
    async start() {
      events.push('start');
    },
    async beginCycle() {
      events.push('beginCycle');
    },
    async completeCycle() {
      events.push('completeCycle');
    },
    async failCycle() {
      events.push('failCycle');
    },
    async markStopping() {
      events.push('markStopping');
    },
    async stop() {
      events.push('stop');
    }
  };

  const worker = startMonitorWorker({
    intervalMs: 60000,
    healthStore,
    runDueChecks: async () => {
      events.push('cycleStarted');
      signalCycleStarted();
      await activeCycle;
      events.push('cycleFinished');
    }
  });

  await worker.ready;
  await cycleStarted;

  const stopping = worker.stop();

  await new Promise(resolve => setImmediate(resolve));

  assert.equal(events.includes('markStopping'), false);
  assert.equal(events.includes('stop'), false);

  releaseCycle();
  await stopping;

  assert.ok(
    events.indexOf('cycleFinished') < events.indexOf('markStopping'),
    'active cycle must finish before worker is marked stopping'
  );
  assert.ok(
    events.indexOf('markStopping') < events.indexOf('stop'),
    'worker must be marked stopping before final stop'
  );
});


test('scheduler resumes due monitors with expired leases after restart', async () => {
  const monitor = {
    id: 'restart-recovery-monitor',
    is_active: 1,
    check_lease_until: '2026-12-25 06:00:00'
  };

  const databaseCalls = [];
  const database = {
    async execute(sql) {
      databaseCalls.push(sql);
      return [[monitor]];
    }
  };

  let receivedMonitor;
  let receivedOptions;

  const result = await runDueChecks({
    database,
    runCheck: async (selectedMonitor, options) => {
      receivedMonitor = selectedMonitor;
      receivedOptions = options;
      return { saved: false };
    }
  });

  assert.equal(result, true);
  assert.equal(receivedMonitor, monitor);
  assert.equal(receivedOptions.database, database);
  assert.equal(databaseCalls.length, 1);

  const schedulerQuery = databaseCalls[0];
  assert.match(schedulerQuery, /check_lease_until IS NULL/i);
  assert.match(
    schedulerQuery,
    /check_lease_until <= UTC_TIMESTAMP\(3\)/i
  );
  assert.match(schedulerQuery, /last_checked_at IS NULL/i);
  assert.match(schedulerQuery, /is_active = 1/i);
});


test('concurrent scheduler calls share one in-flight cycle', async () => {
  let resolveQuery;
  let queryCount = 0;

  const database = {
    execute() {
      queryCount += 1;
      return new Promise(resolve => {
        resolveQuery = resolve;
      });
    }
  };

  const firstCycle = runDueChecks({ database });
  const secondCycle = runDueChecks({ database });

  assert.equal(queryCount, 1);

  resolveQuery([[]]);

  const [firstResult, secondResult] = await Promise.all([
    firstCycle,
    secondCycle
  ]);

  assert.equal(firstResult, true);
  assert.equal(secondResult, true);
  assert.equal(queryCount, 1);
});


test('runCheck releases its lease when result persistence fails', async () => {
  const monitorId = 'run-check-failure-monitor';
  const calls = [];
  let acquiredToken;

  const database = {
    async getConnection() {
      const connectionNumber = calls.filter(
        call => call === 'getConnection'
      ).length + 1;

      calls.push('getConnection');

      return {
        async beginTransaction() {
          calls.push('beginTransaction');
        },
        async execute(sql, values) {
          calls.push({ connectionNumber, sql, values });

          if (connectionNumber === 1 && /SELECT/i.test(sql)) {
            return [[{
              id: monitorId,
              is_active: 1,
              check_lease_token: null,
              check_lease_until: null,
              lease_active: 0
            }]];
          }

          if (connectionNumber === 1 && /UPDATE monitors/i.test(sql)) {
            acquiredToken = values[0];
            return [{ affectedRows: 1 }];
          }

          throw new Error('simulated result persistence failure');
        },
        async commit() {
          calls.push('commit');
        },
        async rollback() {
          calls.push('rollback');
        },
        release() {
          calls.push('release');
        }
      };
    },

    async execute(sql, values) {
      calls.push({ releaseQuery: sql, values });
      return [{ affectedRows: 1 }];
    }
  };

  await assert.rejects(
    runCheck(
      {
        id: monitorId,
        url: 'https://example.com',
        method: 'GET',
        expected_status: 200
      },
      {
        database,
        retryAttempts: 1,
        validateUrl: async target => ({ url: new URL(target) }),
        request: async () => ({
          statusCode: 200,
          metadata: {}
        })
      }
    ),
    /simulated result persistence failure/
  );

  const releaseCall = calls.find(
    call => call && typeof call === 'object' && call.releaseQuery
  );

  assert.ok(acquiredToken, 'lease must be acquired before the check');
  assert.ok(releaseCall, 'lease release must be attempted');
  assert.match(releaseCall.releaseQuery, /check_lease_token\s*=\s*\?/i);
  assert.deepEqual(releaseCall.values, [monitorId, acquiredToken]);
  assert.ok(calls.includes('rollback'));
});


test('SSRF protection rejects private and reserved IP addresses', () => {
  for (const address of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.1.1',
    '100.64.0.1',
    '::1',
    'fc00::1',
    'fe80::1'
  ]) {
    assert.equal(isPrivate(address), true, address);
  }
});

test('SSRF protection permits public IPv4 and IPv6 addresses', () => {
  assert.equal(isPrivate('8.8.8.8'), false);
  assert.equal(isPrivate('1.1.1.1'), false);
  assert.equal(isPrivate('2001:4860:4860::8888'), false);
});

test('URL validation rejects credentials and non-HTTP protocols', async () => {
  await assert.rejects(
    validatePublicUrl('http://user:pass@example.com'),
    /credentials/
  );
  await assert.rejects(
    validatePublicUrl('file:///etc/passwd'),
    /HTTP and HTTPS/
  );
  await assert.rejects(
    validatePublicUrl('http://localhost'),
    /Private network/
  );
});

test('URL validation rejects DNS responses containing any private address', async () => {
  await assert.rejects(
    validatePublicUrl('https://example.test', {
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 }
      ]
    }),
    /Private or reserved/
  );
});

test('URL validation returns pinned public DNS addresses', async () => {
  const result = await validatePublicUrl('https://example.test', {
    lookup: async () => [
      { address: '93.184.216.34', family: 4 }
    ]
  });

  assert.equal(result.valid, true);
  assert.equal(result.hostname, 'example.test');
  assert.deepEqual(result.addresses, [
    { address: '93.184.216.34', family: 4 }
  ]);
});


test('health check deadline bounds slow URL validation', async () => {
  let requestCalled = false;

  const result = await performHealthCheck(
    { id: 'deadline-test', url: 'https://example.test', expected_status: 200 },
    {
      timeoutMs: 15,
      validateUrl: async () => {
        await new Promise(resolve => setTimeout(resolve, 50));
        return { url: new URL('https://example.test'), hostname: 'example.test', addresses: [] };
      },
      request: async () => {
        requestCalled = true;
        return { statusCode: 200, metadata: {} };
      }
    }
  );

  assert.equal(result.status, 'DOWN');
  assert.equal(result.errorType, 'timeout');
  assert.equal(requestCalled, false);
});

test('health check revalidates redirect destinations before requesting them', async () => {
  const validatedTargets = [];
  let requestCount = 0;

  const result = await performHealthCheck(
    { id: 'redirect-ssrf-test', url: 'https://example.test', expected_status: 200 },
    {
      timeoutMs: 1000,
      validateUrl: async target => {
        validatedTargets.push(target);
        if (target.includes('127.0.0.1')) {
          throw new Error('Private network targets are not allowed');
        }
        const url = new URL(target);
        return { url, hostname: url.hostname, addresses: [{ address: '93.184.216.34', family: 4 }] };
      },
      request: async () => {
        requestCount += 1;
        return { statusCode: 302, location: 'http://127.0.0.1/admin', metadata: {} };
      }
    }
  );

  assert.equal(result.status, 'DOWN');
  assert.equal(result.errorType, 'ssrf_blocked');
  assert.equal(requestCount, 1);
  assert.equal(validatedTargets.length, 2);
});

test('health check stops after the configured redirect limit', async () => {
  let requestCount = 0;

  const result = await performHealthCheck(
    { id: 'redirect-limit-test', url: 'https://example.test', expected_status: 200 },
    {
      timeoutMs: 1000,
      validateUrl: async target => {
        const url = new URL(target);
        return { url, hostname: url.hostname, addresses: [{ address: '93.184.216.34', family: 4 }] };
      },
      request: async () => {
        requestCount += 1;
        return { statusCode: 302, location: '/next', metadata: {} };
      }
    }
  );

  assert.equal(result.status, 'DOWN');
  assert.equal(result.errorType, 'redirect');
  assert.equal(requestCount, 4);
});

test('URL validation rejects malformed DNS lookup results safely', async () => {
  for (const lookup of [
    async () => null,
    async () => [null],
    async () => [{ address: 'not-an-ip', family: 4 }],
    async () => [{ address: '93.184.216.34', family: 6 }]
  ]) {
    await assert.rejects(
      validatePublicUrl('https://example.test', { lookup }),
      /Private or reserved/
    );
  }
});

test('SSRF protection rejects IPv4-mapped IPv6 addresses', () => {
  assert.equal(isPrivate('::ffff:127.0.0.1'), true);
  assert.equal(isPrivate('::ffff:192.168.1.1'), true);
});
