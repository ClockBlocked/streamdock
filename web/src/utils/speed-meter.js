import { SPEED_WINDOW_MS } from '../config.js';

export class SpeedMeter {
  constructor(windowMs = SPEED_WINDOW_MS) {
    this.windowMs = windowMs;
    this.samples = [];
    this.totalBytes = 0;
  }

  reset() {
    this.samples = [];
    this.totalBytes = 0;
  }

  add(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    const now = performance.now();
    this.totalBytes += bytes;
    this.samples.push({ t: now, bytes: this.totalBytes });
    this.prune(now);
  }

  prune(now = performance.now()) {
    const cutoff = now - this.windowMs;
    while (this.samples.length > 1 && this.samples[0].t < cutoff) {
      this.samples.shift();
    }
  }

  speed() {
    const now = performance.now();
    this.prune(now);
    if (this.samples.length < 2) return 0;
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const elapsed = (last.t - first.t) / 1000;
    if (elapsed <= 0) return 0;
    return (last.bytes - first.bytes) / elapsed;
  }
}
