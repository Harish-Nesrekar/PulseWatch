const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const servicePath = path.resolve(
  __dirname,
  '../src/services/pushNotifications.js'
);

const lockToken = '2026-12-26 01:00:00.123000';

let claimRows;
let claimedRows;
let notificationRows;
let subscriptions;
let sendError;
let statusAffectedRows;
let statusUpdates;
let deletedSubscriptions;
let sentNotifications;
let warnings;
let errors;
let connectionQueries;

const fakeConfig = {
  vapidPublicKey: 'test-public-key',
  vapidPrivateKey: 'test-private-key',
  vapidSubject: 'mailto:test@example.com'
};

const fakeWebpush = {
  setVapidDetails() { },
  async sendNotification(subscription, payload, options) {
    sentNotifications.push({ subscription, payload, options });

    if (sendError) {
      throw sendError;
    }

    return {};
  }
};

const fakeLogger = {
  info() { },
  warn(...args) {
    warnings.push(args);
  },
  error(...args) {
    errors.push(args);
  }
};

const fakePool = {
  async getConnection() {
    return {
      async beginTransaction() { },
      async commit() { },
      async rollback() { },
      release() { },

      async execute(sql, params = []) {
        connectionQueries.push({ sql, params });

        if (sql.includes('DATE_FORMAT')) {
          return [claimedRows];
        }

        if (/SELECT\s+id\s+FROM push_delivery_outbox/.test(sql)) {
          const rows = claimRows;
          claimRows = [];
          return [rows];
        }

        if (sql.includes('UPDATE push_delivery_outbox')) {
          return [{ affectedRows: 1 }];
        }

        throw new Error(`Unexpected connection query: ${sql}`);
      }
    };
  },
   async execute(sql, params = []) {
  if (sql.includes('DELETE FROM push_subscriptions')) {
    deletedSubscriptions.push(params[0]);
    return [{ affectedRows: 1 }];
  }

  if (sql.includes('FROM notifications')) {
    return [notificationRows];
  }

  if (sql.includes('FROM push_subscriptions')) {
    return [subscriptions];
  }

  if (sql.includes('UPDATE push_delivery_outbox')) {
    statusUpdates.push({ sql, params });
    return [{ affectedRows: statusAffectedRows }];
  }

  throw new Error(`Unexpected pool query: ${sql}`);
}
  }
;

// Mock dependencies before loading the production service.
const originalLoad = Module._load;

Module._load = function (request, parent, isMain) {
  if (parent?.filename === servicePath) {
    if (request === '../db') return { pool: fakePool };
    if (request === '../config/env') {
      return { getConfig: () => fakeConfig };
    }
    if (request === '../utils/logger') return fakeLogger;
    if (request === 'web-push') return fakeWebpush;
  }

  return originalLoad.call(this, request, parent, isMain);
};

let service;

try {
  service = require(servicePath);
} finally {
  Module._load = originalLoad;
}

function resetMocks() {
  claimRows = [{ id: 'delivery-1' }];

  claimedRows = [{
    id: 'delivery-1',
    notification_id: 'notification-1',
    user_id: 'user-1',
    attempts: 1,
    lockToken
  }];

  notificationRows = [{
    id: 'notification-1',
    type: 'MONITOR_DOWN',
    title: 'Monitor is down',
    message: 'Example monitor is unavailable',
    link: '/incidents/incident-1'
  }];

  subscriptions = [{
    id: 'subscription-1',
    endpoint: 'https://push.example.com/subscription',
    p256dh: 'test-p256dh',
    auth: 'test-auth',
    expiration_time: null
  }];

  sendError = null;
  statusAffectedRows = 1;
  statusUpdates = [];
  deletedSubscriptions = [];
  sentNotifications = [];
  warnings = [];
  errors = [];
  connectionQueries = [];
}

test.beforeEach(resetMocks);

test('successfully delivers push and marks outbox row SENT', async () => {
  await service.processPendingPushDeliveries();

  assert.equal(sentNotifications.length, 1);
  assert.equal(statusUpdates.length, 1);

  assert.match(
    statusUpdates[0].sql,
    /status = 'SENT'/
  );

  assert.equal(statusUpdates[0].params[0], 'delivery-1');
  assert.equal(statusUpdates[0].params[1], lockToken);

  const payload = JSON.parse(sentNotifications[0].payload);

  assert.equal(payload.id, 'notification-1');
  assert.equal(payload.data.notificationId, 'notification-1');
});

test('retries a temporary push failure using the existing outbox row', async () => {
  sendError = new Error('Temporary provider failure');

  await service.processPendingPushDeliveries();

  assert.equal(sentNotifications.length, 1);
  assert.equal(statusUpdates.length, 1);

  assert.match(
    statusUpdates[0].sql,
    /status = \?/
  );

  assert.equal(statusUpdates[0].params[0], 'PENDING');
  assert.equal(statusUpdates[0].params[1], 2);
  assert.equal(statusUpdates[0].params[2], '1 of 1 push deliveries failed');
  assert.equal(statusUpdates[0].params[3], 'delivery-1');
  assert.equal(statusUpdates[0].params[4], lockToken);
});

test('removes expired subscriptions after HTTP 410', async () => {
  sendError = Object.assign(
    new Error('Subscription expired'),
    { statusCode: 410 }
  );

  await service.processPendingPushDeliveries();

  assert.deepEqual(deletedSubscriptions, ['subscription-1']);
  assert.equal(statusUpdates.length, 1);
  assert.equal(statusUpdates[0].params[0], 'PENDING');
});

test('marks delivery SENT when the user has no push subscriptions', async () => {
  subscriptions = [];

  await service.processPendingPushDeliveries();

  assert.equal(sentNotifications.length, 0);
  assert.equal(statusUpdates.length, 1);
  assert.match(statusUpdates[0].sql, /status = 'SENT'/);
});

test('does not overwrite a delivery reclaimed by another worker', async () => {
  statusAffectedRows = 0;

  await service.processPendingPushDeliveries();

  assert.equal(sentNotifications.length, 1);
  assert.equal(statusUpdates.length, 1);
  assert.match(statusUpdates[0].sql, /status = 'SENT'/);

  assert.ok(
    warnings.some(args =>
      String(args[1]).includes('claim expired before completion')
    )
  );
});

test('does not overwrite a newer claim after a push failure', async () => {
  sendError = new Error('Temporary provider failure');
  statusAffectedRows = 0;

  await service.processPendingPushDeliveries();

  assert.equal(statusUpdates.length, 1);
  assert.match(statusUpdates[0].sql, /status = \?/);

  assert.ok(
    warnings.some(args =>
      String(args[1]).includes('claim is no longer owned')
    )
  );
});

test('marks delivery FAILED after the maximum number of attempts', async () => {
  claimedRows[0].attempts = 8;
  sendError = new Error('Permanent provider failure');

  await service.processPendingPushDeliveries();

  assert.equal(statusUpdates.length, 1);
  assert.equal(statusUpdates[0].params[0], 'FAILED');
  assert.equal(statusUpdates[0].params[1], 60);

  assert.ok(
    errors.some(args =>
      String(args[1]).includes('push delivery permanently failed')
    )
  );
});

test('does not claim another delivery when the queue is empty', async () => {
  claimRows = [];

  await service.processPendingPushDeliveries();

  assert.equal(sentNotifications.length, 0);
  assert.equal(statusUpdates.length, 0);
});
