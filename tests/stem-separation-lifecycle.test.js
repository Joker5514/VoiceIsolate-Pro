/**
 * Shared StemSeparation worker lifecycle regression tests.
 */
'use strict';

let StemSeparation;

beforeAll(async () => {
  StemSeparation = await import('../src/pipeline/StemSeparation.js');
});

describe('StemSeparation worker lifecycle', () => {
  let workers;

  function createWorker() {
    const listeners = new Map();
    return {
      postMessage: jest.fn(),
      terminate: jest.fn(),
      addEventListener: jest.fn((type, listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(listener);
      }),
      removeEventListener: jest.fn((type, listener) => listeners.get(type)?.delete(listener)),
      dispatch(type, event = {}) {
        for (const listener of [...(listeners.get(type) || [])]) listener(event);
      },
    };
  }

  beforeEach(() => {
    workers = [];
    global.Worker = jest.fn(() => {
      const worker = createWorker();
      workers.push(worker);
      return worker;
    });
    StemSeparation.clearStemCache();
    StemSeparation.resetStemSeparation();
  });

  afterEach(() => {
    StemSeparation.resetStemSeparation();
    delete global.Worker;
  });

  async function readyWorker() {
    const ready = StemSeparation.default.ensureReady();
    const worker = workers.at(-1);
    worker.dispatch('message', { data: { type: 'ready', backend: 'wasm' } });
    await ready;
    return worker;
  }

  async function waitForPost(worker, type) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const call = worker.postMessage.mock.calls.find(([message]) => message.type === type);
      if (call) return call;
      await Promise.resolve();
    }
    throw new Error(`Worker never posted ${type}`);
  }

  test('recycles a failed init and permits a clean retry', async () => {
    const first = StemSeparation.default.ensureReady();
    const failedWorker = workers[0];
    failedWorker.dispatch('error', { message: 'init crashed' });

    await expect(first).rejects.toThrow('init crashed');
    expect(failedWorker.terminate).toHaveBeenCalledTimes(1);

    const retry = StemSeparation.default.ensureReady();
    const replacement = workers[1];
    replacement.dispatch('message', { data: { type: 'ready', backend: 'wasm' } });
    await expect(retry).resolves.toBe('wasm');
  });

  test('reset during init rejects ready waiters instead of abandoning them', async () => {
    const pending = StemSeparation.default.ensureReady();
    const rejection = expect(pending).rejects.toThrow('MLWorker reset');
    StemSeparation.resetStemSeparation();
    await rejection;
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
    // A clean retry still works after the reset.
    const worker = await readyWorker();
    expect(worker).not.toBe(workers[0]);
  });

  test('reset rejects warmup waiters instead of abandoning their timers', async () => {
    await readyWorker();
    const pending = StemSeparation.warmupModels(['bsrnn_vocals']);
    const rejection = expect(pending).rejects.toThrow('MLWorker reset');
    await waitForPost(workers.at(-1), 'warmup');

    StemSeparation.resetStemSeparation();

    await rejection;
  });

  test('recycles when a warmup message cannot be posted', async () => {
    const worker = await readyWorker();
    worker.postMessage.mockImplementation((message) => {
      if (message.type === 'warmup' && message.modelIds.includes('rnnoise')) {
        throw new Error('warmup clone failed');
      }
    });

    await expect(StemSeparation.warmupModels(['rnnoise']))
      .rejects.toThrow('warmup clone failed');
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  test('keeps the original deadline across partial warmed responses', async () => {
    jest.useFakeTimers();
    const worker = await readyWorker();
    const pending = StemSeparation.warmupModels(['bsrnn_vocals', 'rnnoise']);
    await waitForPost(worker, 'warmup');
    worker.dispatch('message', { data: { type: 'warmed', modelIds: ['bsrnn_vocals'] } });
    let settled = false;
    pending.finally(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    worker.dispatch('message', { data: { type: 'warmed', modelIds: ['rnnoise'] } });
    await expect(pending).resolves.toMatchObject({ modelIds: ['bsrnn_vocals', 'rnnoise'] });
    jest.useRealTimers();
  });

  test('partial warmup still times out and removes its waiter', async () => {
    jest.useFakeTimers();
    const worker = await readyWorker();
    const pending = StemSeparation.warmupModels(['bsrnn_vocals', 'rnnoise']);
    await waitForPost(worker, 'warmup');
    worker.dispatch('message', { data: { type: 'warmed', modelIds: ['bsrnn_vocals'] } });
    const rejection = expect(pending).rejects.toThrow('warmup timeout');
    await jest.advanceTimersByTimeAsync(120000);
    await rejection;
    jest.useRealTimers();
  });

  test('rejects unknown model IDs before creating a worker', async () => {
    await expect(StemSeparation.warmupModels(['not-in-manifest']))
      .rejects.toThrow('Unknown or unsupported model ID');
    expect(global.Worker).not.toHaveBeenCalled();
  });

  test('ignores unscoped results and resolves only its matching request', async () => {
    const worker = await readyWorker();
    const pending = StemSeparation.separateStems(
      [new Float32Array([0.1, -0.1])],
      48000,
      { transferOwned: true, sourceName: 'strict-id.wav' },
    );
    const processCall = await waitForPost(worker, 'process');
    const requestId = processCall[0].requestId;

    worker.dispatch('message', { data: { type: 'stems', clean: ['stale'], noise: ['stale'] } });
    worker.dispatch('message', {
      data: {
        type: 'stems',
        requestId,
        clean: [new Float32Array([0.1])],
        noise: [new Float32Array([0])],
        sampleRate: 48000,
      },
    });

    await expect(pending).resolves.toMatchObject({ sampleRate: 48000 });
  });

  test('exported cancellation targets the active request and owns its grace timeout', async () => {
    const worker = await readyWorker();
    const pending = StemSeparation.separateStems(
      [new Float32Array([0.1, -0.1])],
      48000,
      { transferOwned: true, sourceName: 'cancel.wav' },
    );
    const processCall = await waitForPost(worker, 'process');
    const requestId = processCall[0].requestId;

    expect(StemSeparation.cancelStemSeparation()).toBe(true);
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'cancel', requestId });
    worker.dispatch('message', { data: { type: 'cancelled', requestId } });

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('F02: a worker that never acks cancel is recycled within the grace window', async () => {
    jest.useFakeTimers();
    try {
      const worker = await readyWorker();
      const ac = new AbortController();
      const pending = StemSeparation.separateStems(
        [new Float32Array([0.1, -0.1])],
        48000,
        { transferOwned: true, sourceName: 'stalled-cancel.wav', signal: ac.signal },
      );
      pending.catch(() => {});
      await waitForPost(worker, 'process');
      ac.abort();
      // Stalled inference: no 'cancelled' arrives, so the host must not wait.
      await jest.advanceTimersByTimeAsync(1499);
      expect(worker.terminate).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(2);
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      // The next job gets a fresh worker at once instead of queuing behind it.
      const next = await readyWorker();
      expect(next).not.toBe(worker);
      const second = StemSeparation.separateStems(
        [new Float32Array([0.4])],
        48000,
        { transferOwned: true, sourceName: 'after-cancel.wav' },
      );
      const requestId = (await waitForPost(next, 'process'))[0].requestId;
      next.dispatch('message', {
        data: { type: 'stems', requestId, clean: [new Float32Array([0.4])], noise: [new Float32Array([0])], sampleRate: 48000 },
      });
      await expect(second).resolves.toMatchObject({ sampleRate: 48000 });
    } finally {
      jest.useRealTimers();
    }
  });

  test('a throwing progress callback cannot strand the active request', async () => {
    const worker = await readyWorker();
    const pending = StemSeparation.separateStems(
      [new Float32Array([0.1])],
      48000,
      {
        transferOwned: true,
        sourceName: 'progress-callback.wav',
        onProgress: () => { throw new Error('render callback failed'); },
      },
    );
    const requestId = (await waitForPost(worker, 'process'))[0].requestId;
    worker.dispatch('message', { data: { type: 'progress', requestId, percent: 20 } });
    worker.dispatch('message', {
      data: {
        type: 'stems',
        requestId,
        clean: [new Float32Array([0.1])],
        noise: [new Float32Array([0])],
        sampleRate: 48000,
      },
    });

    await expect(pending).resolves.toMatchObject({ sampleRate: 48000 });
  });

  test.each([
    ['error', { message: 'process crashed' }, 'process crashed'],
    ['messageerror', {}, 'deserialize failed'],
  ])('rejects and recycles an active process after worker %s', async (type, event, expected) => {
    const worker = await readyWorker();
    const pending = StemSeparation.separateStems(
      [new Float32Array([0.2])],
      48000,
      { transferOwned: true, sourceName: `${type}.wav` },
    );
    await waitForPost(worker, 'process');

    worker.dispatch(type, event);

    await expect(pending).rejects.toThrow(expected);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  test('reset rejects an active process immediately', async () => {
    const worker = await readyWorker();
    const pending = StemSeparation.separateStems(
      [new Float32Array([0.3])],
      48000,
      { transferOwned: true, sourceName: 'reset-active.wav' },
    );
    await waitForPost(worker, 'process');

    StemSeparation.resetStemSeparation();

    await expect(pending).rejects.toThrow('MLWorker reset');
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  test('worker load heartbeats keep a long model compile alive past the stall window', async () => {
    jest.useFakeTimers();
    try {
      const worker = await readyWorker();
      const onProgress = jest.fn();
      const pending = StemSeparation.separateStems(
        [new Float32Array([0.3])],
        48000,
        { transferOwned: true, sourceName: 'slow-compile.wav', onProgress },
      );
      const requestId = (await waitForPost(worker, 'process'))[0].requestId;
      for (let t = 0; t < 90000; t += 10000) {
        worker.dispatch('message', { data: { type: 'heartbeat', requestId, stage: 'load' } });
        await jest.advanceTimersByTimeAsync(10000);
      }
      expect(worker.terminate).not.toHaveBeenCalled();
      // Heartbeats are liveness only: the sole progress callback is the
      // initial route stage (5e75c212), never a heartbeat/progress event.
      expect(onProgress.mock.calls.map(([event]) => event.stage)).toEqual(['route']);
      worker.dispatch('message', {
        data: {
          type: 'stems', requestId, clean: [new Float32Array([0.3])],
          noise: [new Float32Array([0])], sampleRate: 48000,
        },
      });
      await expect(pending).resolves.toMatchObject({ sampleRate: 48000 });
    } finally {
      jest.useRealTimers();
    }
  });

  test('cleans up and rejects when process dispatch throws', async () => {
    const worker = await readyWorker();
    worker.postMessage.mockImplementationOnce(() => {
      throw new Error('process clone failed');
    });

    await expect(StemSeparation.separateStems(
      [new Float32Array([0.2])],
      48000,
      { transferOwned: true, sourceName: 'post-failure.wav' },
    )).rejects.toThrow('process clone failed');
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
});
