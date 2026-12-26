const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const Module = require('node:module');

const JWT_SECRET = 'phase5-isolated-test-secret-at-least-32-chars';

const mockPool = {
  execute: async () => [[{ auth_version: 0 }]]
};

const originalLoad = Module._load;

Module._load = function (request, parent, isMain) {
  if (request === '../db' && parent?.filename.endsWith('/middleware/auth.js')) {
    return { pool: mockPool };
  }

  return originalLoad.call(this, request, parent, isMain);
};

const { configure } = require('../src/config/env');
configure({
  NODE_ENV: 'test',
  JWT_SECRET,
  CLIENT_ORIGIN: 'http://localhost:3000'
});

const auth = require('../src/middleware/auth');

Module._load = originalLoad;

const { SESSION_COOKIE_NAME } = require('../src/utils/session-cookie');

function createResponse() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    cookie(name, value, options) {
      this.headers.cookie = { name, value, options };
      return this;
    },
    clearCookie(name, options) {
      this.headers.clearedCookie = { name, options };
      return this;
    }
  };
}

function createRequest(token) {
  return {
    cookies: token ? { [SESSION_COOKIE_NAME]: token } : {}
  };
}

function signToken(payload, options = {}) {
  return jwt.sign(payload, JWT_SECRET, options);
}

test('rejects requests without a session cookie', async () => {
  const req = createRequest();
  const res = createResponse();
  let nextCalled = false;

  await auth(req, res, () => {
    nextCalled = true;
  });

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.error.message, 'Authentication required');
  assert.equal(nextCalled, false);
});

test('rejects malformed JWT and clears the session cookie', async () => {
  const req = createRequest('not-a-valid-jwt');
  const res = createResponse();

  await auth(req, res, () => assert.fail('next must not be called'));

  assert.equal(res.statusCode, 401);
  assert.ok(res.headers.clearedCookie);
});

test('rejects expired JWT', async () => {
  const token = signToken(
    { userId: 'user-1', ver: 0 },
    { expiresIn: -1 }
  );
  const req = createRequest(token);
  const res = createResponse();

  await auth(req, res, () => assert.fail('next must not be called'));

  assert.equal(res.statusCode, 401);
  assert.ok(res.headers.clearedCookie);
});

test('rejects a token signed with another secret', async () => {
  const token = jwt.sign(
    { userId: 'user-1', ver: 0 },
    'a-different-test-secret'
  );
  const req = createRequest(token);
  const res = createResponse();

  await auth(req, res, () => assert.fail('next must not be called'));

  assert.equal(res.statusCode, 401);
});

test('rejects a token without a user identity', async () => {
  const token = signToken({ ver: 0 });
  const req = createRequest(token);
  const res = createResponse();

  await auth(req, res, () => assert.fail('next must not be called'));

  assert.equal(res.statusCode, 401);
});

test('rejects a token when the user does not exist', async () => {
  mockPool.execute = async () => [[]];

  const req = createRequest(signToken({ userId: 'missing-user', ver: 0 }));
  const res = createResponse();

  await auth(req, res, () => assert.fail('next must not be called'));

  assert.equal(res.statusCode, 401);
  assert.ok(res.headers.clearedCookie);

  mockPool.execute = async () => [[{ auth_version: 0 }]];
});

test('rejects a token with an outdated auth version', async () => {
  mockPool.execute = async () => [[{ auth_version: 2 }]];

  const req = createRequest(signToken({ userId: 'user-1', ver: 1 }));
  const res = createResponse();

  await auth(req, res, () => assert.fail('next must not be called'));

  assert.equal(res.statusCode, 401);

  mockPool.execute = async () => [[{ auth_version: 0 }]];
});

test('accepts a valid token and sets the authenticated user identity', async () => {
  const token = signToken({
    userId: 'user-1',
    sub: 'user-1',
    email: 'test@example.com',
    ver: 0
  });

  const req = createRequest(token);
  const res = createResponse();
  let nextCalled = false;

  await auth(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.user.userId, 'user-1');
  assert.equal(req.user.sub, 'user-1');
  assert.equal(req.user.email, 'test@example.com');
});

test('forwards unexpected database errors to Express error handling', async () => {
  const databaseError = new Error('Database unavailable');
  mockPool.execute = async () => {
    throw databaseError;
  };

  const req = createRequest(signToken({ userId: 'user-1', ver: 0 }));
  const res = createResponse();
  let forwardedError;

  await auth(req, res, (error) => {
    forwardedError = error;
  });

  assert.equal(forwardedError, databaseError);
  assert.equal(res.statusCode, 200);

  mockPool.execute = async () => [[{ auth_version: 0 }]];
});

