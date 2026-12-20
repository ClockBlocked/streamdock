import { MAX_RETRIES, MAX_THREADS, PROGRESS_INTERVAL_MS } from '../config.js';
import { sanitizeFetchHeaders } from '../utils/headers.js';
import { SpeedMeter } from '../utils/speed-meter.js';

class PauseError extends Error {
  constructor() {
    super('Paused');
    this.name = 'PauseError';
  }
}

class CancelError extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'CancelError';
  }
}

/**
 * Concurrent segment downloader backed by real Web Workers.
 * Each worker fetches one segment at a time, reports byte progress, retries
 * transient failures and decrypts AES-128-CBC segments with Web Crypto.
 */
export class SegmentPool {
  constructor({ tasks, headers = {}, threads = 8, retries = MAX_RETRIES, onProgress = () => {} }) {
    this.tasks = tasks;
    this.headers = sanitizeFetchHeaders(headers);
    this.threads = Math.max(1, Math.min(MAX_THREADS, Number(threads) || 1));
    this.retries = retries;
    this.onProgress = onProgress;

    this.pending = tasks.map((_, index) => index);
    this.inFlight = new Map();
    this.pendingRequests = new Map();
    this.results = new Array(tasks.length);
    this.completed = 0;
    this.loadedBytes = 0;
    this.taskLoaded = new Map();
    this.speedMeter = new SpeedMeter();
    this.workers = new Set();

    this.paused = false;
    this.cancelled = false;
    this.failed = false;
    this.started = false;
    this.lastEmit = 0;
    this.donePromise = null;
    this.resolveDone = null;
    this.rejectDone = null;
  }

  start() {
    if (this.started) return this.donePromise;
    this.started = true;
    this.donePromise = new Promise((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    if (!this.tasks.length) {
      this.resolveDone([]);
      return this.donePromise;
    }
    this.startWorkers();
    return this.donePromise;
  }

  startWorkers() {
    if (this.paused || this.cancelled || this.failed) return;
    const count = Math.min(this.threads, this.pending.length);
    for (let i = 0; i < count; i += 1) {
      const worker = new Worker(new URL('../workers/segment-worker.js', import.meta.url), {
        type: 'module'
      });
      worker.onmessage = (event) => this.handleMessage(worker, event.data);
      worker.onerror = (event) => this.fail(new Error(event.message || 'Segment worker failed.'));
      worker.onmessageerror = () => this.fail(new Error('Segment worker message error.'));
      this.workers.add(worker);
      this.runWorker(worker);
    }
  }

  async runWorker(worker) {
    try {
      while (!this.paused && !this.cancelled && !this.failed) {
        const index = this.pending.shift();
        if (index === undefined) break;
        const task = this.tasks[index];
        this.inFlight.set(index, { worker, task });
        try {
          const result = await this.request(worker, index, task);
          if (this.cancelled || this.failed) return;
          this.results[index] = result;
          this.completed += 1;
          this.inFlight.delete(index);
          this.emitProgress(true);
        } catch (error) {
          this.inFlight.delete(index);
          if (error.name === 'PauseError' || error.name === 'CancelError') return;
          this.fail(error);
          return;
        }
      }
    } finally {
      if (!this.paused && !this.cancelled) {
        this.workers.delete(worker);
        worker.terminate();
      }
    }
  }

  request(worker, index, task) {
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(index, { resolve, reject });
      worker.postMessage({
        type: 'fetch',
        id: index,
        url: task.url,
        headers: this.headers,
        range: task.byteRange || null,
        keyId: task.keyId || null,
        keyBytes: task.keyBytes || null,
        ivBytes: task.ivBytes || null,
        retries: this.retries
      });
    });
  }

  handleMessage(_worker, message) {
    if (!message || this.cancelled || this.failed) return;
    const id = message.id;

    if (message.type === 'progress') {
      const previous = this.taskLoaded.get(id) || 0;
      const loaded = Number(message.loaded) || 0;
      if (loaded > previous) {
        const delta = loaded - previous;
        this.taskLoaded.set(id, loaded);
        this.loadedBytes += delta;
        this.speedMeter.add(delta);
        this.emitProgress();
      }
      return;
    }

    const pending = this.pendingRequests.get(id);
    if (!pending) return;
    this.pendingRequests.delete(id);

    if (message.type === 'done') {
      const previous = this.taskLoaded.get(id) || 0;
      const downloaded = Number(message.downloadedBytes) || 0;
      if (downloaded > previous) {
        const delta = downloaded - previous;
        this.loadedBytes += delta;
        this.speedMeter.add(delta);
      }
      this.taskLoaded.delete(id);
      pending.resolve(new Uint8Array(message.buffer));
    } else if (message.type === 'error') {
      const error = new Error(message.message || 'Segment download failed.');
      error.status = message.status || null;
      pending.reject(error);
    }
  }

  emitProgress(force = false) {
    const now = performance.now();
    if (!force && now - this.lastEmit < PROGRESS_INTERVAL_MS) return;
    this.lastEmit = now;

    const total = this.tasks.length;
    this.onProgress({
      phase: 'downloading',
      completed: this.completed,
      total,
      percent: total ? (this.completed / total) * 100 : 100,
      loadedBytes: this.loadedBytes,
      speed: this.speedMeter.speed(),
      activeThreads: this.inFlight.size,
      contentLength: this.contentLength
    });

    if (this.completed === total && !this.paused && !this.cancelled && !this.failed) {
      const resolve = this.resolveDone;
      this.resolveDone = null;
      this.rejectDone = null;
      resolve?.(this.results);
    }
  }

  pause() {
    if (!this.started || this.paused || this.cancelled || this.failed) return;
    this.paused = true;
    const inFlightIndices = [...this.inFlight.keys()].sort((a, b) => a - b);

    for (const worker of this.workers) worker.terminate();
    this.workers.clear();

    for (const [, pending] of this.pendingRequests) pending.reject(new PauseError());
    this.pendingRequests.clear();
    this.inFlight.clear();

    for (const index of inFlightIndices) {
      this.taskLoaded.delete(index);
      this.pending.unshift(index);
    }

    this.emitProgress(true);
  }

  resume() {
    if (!this.started || !this.paused || this.cancelled || this.failed) return;
    this.paused = false;
    if (this.pending.length) {
      this.startWorkers();
    } else if (this.completed === this.tasks.length) {
      const resolve = this.resolveDone;
      this.resolveDone = null;
      this.rejectDone = null;
      resolve?.(this.results);
    }
  }

  cancel() {
    if (this.cancelled) return;
    this.cancelled = true;
    for (const worker of this.workers) worker.terminate();
    this.workers.clear();
    for (const [, pending] of this.pendingRequests) pending.reject(new CancelError());
    this.pendingRequests.clear();
    this.inFlight.clear();
    const reject = this.rejectDone;
    this.rejectDone = null;
    this.resolveDone = null;
    reject?.(new CancelError());
  }

  fail(error) {
    if (this.failed || this.cancelled) return;
    this.failed = true;
    for (const worker of this.workers) worker.terminate();
    this.workers.clear();
    for (const [, pending] of this.pendingRequests) pending.reject(error);
    this.pendingRequests.clear();
    this.inFlight.clear();
    const reject = this.rejectDone;
    this.rejectDone = null;
    this.resolveDone = null;
    reject?.(error);
  }
}
