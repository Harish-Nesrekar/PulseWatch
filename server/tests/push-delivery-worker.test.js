const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createPushDeliveryWorker
} = require('../src/services/push-delivery-worker');

test('runs delivery immediately when started', async () => {
  let calls = 0;

  const worker = createPushDeliveryWorker({
    processDeliveries: async () => {
      calls += 1;
    },
    intervalMs: 60000
  });

  worker.start();
  await worker.runOnce();
  await worker.stop();

  assert.equal(calls, 1);
});

test('prevents overlapping delivery batches', async () => {
  let calls = 0;
  let release;

  const worker = createPushDeliveryWorker({
    processDeliveries: async () => {
      calls += 1;
      await new Promise(resolve => {
        release = resolve;
      });
    }
  });

  const first = worker.runOnce();
  const second = worker.runOnce();

  await new Promise(resolve => setImmediate(resolve));

  assert.equal(calls, 1);

  release();
  await Promise.all([first, second]);
});

test('waits for active delivery before shutdown completes', async () => {
  let release;
  let finished = false;

  const worker = createPushDeliveryWorker({
    processDeliveries: async () => {
      await new Promise(resolve => {
        release = resolve;
      });
      finished = true;
    }
  });

  const delivery = worker.runOnce();
  await new Promise(resolve => setImmediate(resolve));

  const stopping = worker.stop();

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);

  release();
  await Promise.all([delivery, stopping]);

  assert.equal(finished, true);
});

test('isolates delivery errors and allows subsequent processing', async () => {
  let calls = 0;
  const errors = [];

  const worker = createPushDeliveryWorker({
    processDeliveries: async () => {
      calls += 1;
      if (calls === 1) throw new Error('temporary failure');
    },
    onError: error => errors.push(error.message)
  });

  await worker.runOnce();
  await worker.runOnce();
  await worker.stop();

  assert.equal(calls, 2);
  assert.deepEqual(errors, ['temporary failure']);
});

test('rejects invalid delivery configuration', () => {
  assert.throws(
    () => createPushDeliveryWorker({ processDeliveries: async () => {}, intervalMs: 500 }),
    /intervalMs/
  );

  assert.throws(
    () => createPushDeliveryWorker({ processDeliveries: null }),
    /processDeliveries/
  );
});
