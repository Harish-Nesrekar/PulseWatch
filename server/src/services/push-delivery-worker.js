const DEFAULT_INTERVAL_MS = 5000;

function createPushDeliveryWorker(options = {}) {
  const processDeliveries = options.processDeliveries;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;

  if (typeof processDeliveries !== 'function') {
    throw new TypeError('processDeliveries must be a function');
  }

  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000) {
    throw new RangeError('intervalMs must be at least 1000ms');
  }

  let stopped = false;
  let timer;
  let inFlight = null;

  function runOnce() {
    if (stopped) return Promise.resolve();
    if (inFlight) return inFlight;

    inFlight = Promise.resolve()
      .then(processDeliveries)
      .catch(error => {
        options.onError?.(error);
      })
      .finally(() => {
        inFlight = null;
      });

    return inFlight;
  }

  function start() {
    if (stopped || timer) return;

    timer = setInterval(() => {
      void runOnce();
    }, intervalMs);

    timer.unref?.();

    void runOnce();
  }

  async function stop() {
    if (stopped) {
      if (inFlight) await inFlight;
      return;
    }

    stopped = true;
    clearInterval(timer);
    timer = null;

    if (inFlight) await inFlight;
  }

  return { start, stop, runOnce };
}

module.exports = {
  createPushDeliveryWorker,
  DEFAULT_INTERVAL_MS
};
