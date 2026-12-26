const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET =
  process.env.JWT_SECRET || 'pulsewatch-test-secret-at-least-32-characters-long';

const state = {
  status: 'OPEN',
  incidentUserId: 'user-1',
  failConnectionAcquire: false,
  failEventInsert: false,
  calls: [],
  commits: 0,
  rollbacks: 0,
  released: 0
};

const connection = {
  async beginTransaction() {
    state.calls.push('BEGIN');
  },
  async execute(sql, params) {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    state.calls.push({ sql: normalized, params });

    if (normalized.startsWith('SELECT id, status FROM incidents')) {
      return [[{ id: 'incident-1', status: state.status }], []];
    }

    if (normalized.startsWith('UPDATE incidents')) {
      if (normalized.includes("status = 'ACKNOWLEDGED'")) {
        state.status = 'ACKNOWLEDGED';
      } else if (normalized.includes("status = 'RESOLVED'")) {
        state.status = 'RESOLVED';
      }
      return [{ affectedRows: 1 }, []];
    }

    if (normalized.startsWith('INSERT INTO incident_events')) {
      if (state.failEventInsert) {
        throw new Error('simulated event insert failure');
      }
      return [{ affectedRows: 1 }, []];
    }

    throw new Error(`Unexpected connection SQL: ${normalized}`);
  },
  async commit() {
    state.commits += 1;
  },
  async rollback() {
    state.rollbacks += 1;
    state.status = 'OPEN';
  },
  release() {
    state.released += 1;
  }
};

const pool = {
  async getConnection() {
    if (state.failConnectionAcquire) {
      throw new Error('simulated connection acquisition failure');
    }
    return connection;
  },
  async execute(sql, params) {
    state.calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
    if (params?.[1] !== state.incidentUserId) return [[], []];

    return [[{
      id: 'event-1',
      incident_id: 'incident-1',
      event_type: 'CREATED',
      actor_user_id: null,
      message: 'Monitor failed'
    }], []];
  }
};

// Load the real router with isolated DB and authentication dependencies.
const dbPath = require.resolve('../src/db');
const authPath = require.resolve('../src/middleware/auth');
const originalDb = require.cache[dbPath];
const originalAuth = require.cache[authPath];

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: { pool }
};

require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: (req, res, next) => {
    req.user = { userId: 'user-1' };
    next();
  }
};

const incidentsRouter = require('../src/routes/incidents');

if (originalDb) require.cache[dbPath] = originalDb;
else delete require.cache[dbPath];

if (originalAuth) require.cache[authPath] = originalAuth;
else delete require.cache[authPath];

const app = express();
app.use(express.json());
app.use('/api/incidents', incidentsRouter);

let server;
let baseUrl;

test.before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve())
  );
});

test.beforeEach(() => {
  state.status = 'OPEN';
  state.incidentUserId = 'user-1';
  state.failConnectionAcquire = false;
  state.failEventInsert = false;
  state.calls = [];
  state.commits = 0;
  state.rollbacks = 0;
  state.released = 0;
});

async function request(pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...options.headers
    }
  });

  return {
    status: response.status,
    body: await response.json()
  };
}

test('acknowledgment records actor and audit event in the same transaction', async () => {
  const result = await request('/api/incidents/incident-1/acknowledge', {
    method: 'POST',
    body: '{}'
  });

  assert.equal(result.status, 200);
  assert.equal(state.status, 'ACKNOWLEDGED');
  assert.equal(state.commits, 1);
  assert.equal(state.rollbacks, 0);

  const event = state.calls.find((call) =>
    typeof call === 'object' && call.sql.startsWith('INSERT INTO incident_events')
  );

  assert.ok(event);
  assert.deepEqual(event.params.slice(1), [
    'incident-1',
    'ACKNOWLEDGED',
    'user-1',
    'Incident acknowledged'
  ]);
});

test('manual resolution records actor and supplied note transactionally', async () => {
  const result = await request('/api/incidents/incident-1/resolve', {
    method: 'POST',
    body: JSON.stringify({ note: 'Fixed the failing service' })
  });

  assert.equal(result.status, 200);
  assert.equal(state.status, 'RESOLVED');
  assert.equal(state.commits, 1);
  assert.equal(state.rollbacks, 0);

  const event = state.calls.find((call) =>
    typeof call === 'object' && call.sql.startsWith('INSERT INTO incident_events')
  );

  assert.ok(event);
  assert.deepEqual(event.params.slice(1), [
    'incident-1',
    'RESOLVED',
    'user-1',
    'Fixed the failing service'
  ]);
});

test('event persistence failure rolls back acknowledgment', async () => {
  state.failEventInsert = true;

  const result = await request('/api/incidents/incident-1/acknowledge', {
    method: 'POST',
    body: '{}'
  });

  assert.equal(result.status, 500);
  assert.equal(state.commits, 0);
  assert.equal(state.rollbacks, 1);
  assert.equal(state.status, 'OPEN');
});

test('already acknowledged incident does not create a duplicate event', async () => {
  state.status = 'ACKNOWLEDGED';

  const result = await request('/api/incidents/incident-1/acknowledge', {
    method: 'POST',
    body: '{}'
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.data.alreadyAcknowledged, true);
  assert.equal(state.commits, 0);
  assert.equal(state.rollbacks, 1);
  assert.equal(
    state.calls.some((call) =>
      typeof call === 'object' && call.sql.startsWith('INSERT INTO incident_events')
    ),
    false
  );
});

test('audit endpoint returns events using the authenticated user ownership filter', async () => {
  const result = await request('/api/incidents/incident-1/events');

  assert.equal(result.status, 200);
  assert.equal(result.body.data[0].event_type, 'CREATED');

  const query = state.calls.find((call) =>
    typeof call === 'object' && call.sql.includes('FROM incident_events')
  );

  assert.ok(query);
  assert.deepEqual(query.params, ['incident-1', 'user-1']);
});


test('event persistence failure rolls back manual resolution', async () => {
  state.failEventInsert = true;

  const result = await request('/api/incidents/incident-1/resolve', {
    method: 'POST',
    body: JSON.stringify({ note: 'Resolution must roll back' })
  });

  assert.equal(result.status, 500);
  assert.equal(state.commits, 0);
  assert.equal(state.rollbacks, 1);
  assert.equal(state.status, 'OPEN');
  assert.equal(state.released, 1);
});

test('audit endpoint does not return events for another user', async () => {
  state.incidentUserId = 'another-user';

  const result = await request('/api/incidents/incident-1/events');

  assert.equal(result.status, 200);
  assert.deepEqual(result.body.data, []);
  assert.deepEqual(
    state.calls.find((call) =>
      typeof call === 'object' && call.sql.includes('FROM incident_events')
    ).params,
    ['incident-1', 'user-1']
  );
});


test('connection acquisition failures return 500 for acknowledge and resolve', async () => {
  state.failConnectionAcquire = true;

  const acknowledge = await request('/api/incidents/incident-1/acknowledge', {
    method: 'POST',
    body: '{}'
  });

  const resolve = await request('/api/incidents/incident-1/resolve', {
    method: 'POST',
    body: JSON.stringify({ note: 'Test' })
  });

  assert.equal(acknowledge.status, 500);
  assert.equal(resolve.status, 500);
  assert.equal(state.rollbacks, 0);
  assert.equal(state.released, 0);
});
