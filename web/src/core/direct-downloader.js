import { MAX_RETRIES, RETRY_BASE_DELAY_MS } from '../config.js';
import { sanitizeFetchHeaders } from '../utils/headers.js';
import { extensionForMime, mimeForExtension } from '../utils/mime.js';
import { SpeedMeter } from '../utils/speed-meter.js';
import { HttpError, isAbortError, isRetryableStatus, sleep } from '../utils/retry.js';

function abortError() {
  return new DOMException('Aborted', 'AbortError');
}

function concatChunks(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Single-stream direct downloader for MP4, WebM and VTT files.
 * Pause aborts the active fetch. Resume uses an HTTP Range request when the
 * server supports it, otherwise it restarts cleanly.
 */
export class DirectDownloader {
  constructor({ url, headers = {}, mediaType = '', onProgress = () => {} }) {
    this.url = url;
    this.headers = sanitizeFetchHeaders(headers);
    this.mediaType = mediaType;
    this.onProgress = onProgress;
    this.paused = false;
    this.cancelled = false;
    this.controller = null;
    this.resumeResolve = null;
    this.meter = new SpeedMeter();
  }

  waitForResume() {
    if (!this.paused) return Promise.resolve();
    return new Promise((resolve) => {
      this.resumeResolve = resolve;
    });
  }

  pause() {
    if (this.paused || this.cancelled) return;
    this.paused = true;
    this.controller?.abort();
  }

  resume() {
    if (!this.paused || this.cancelled) return;
    this.paused = false;
    const resolve = this.resumeResolve;
    this.resumeResolve = null;
    resolve?.();
  }

  cancel() {
    this.cancelled = true;
    this.controller?.abort();
    const resolve = this.resumeResolve;
    this.resumeResolve = null;
    resolve?.();
  }

  emit(loadedBytes, totalBytes, contentType) {
    const percent = totalBytes > 0 ? Math.min(100, (loadedBytes / totalBytes) * 100) : null;
    this.onProgress({
      phase: 'downloading',
      loadedBytes,
      totalBytes: totalBytes > 0 ? totalBytes : null,
      percent: percent ?? 0,
      speed: this.meter.speed(),
      activeThreads: 1,
      completed: 0,
      total: 0,
      contentType
    });
  }

  async start() {
    const chunks = [];
    let receivedBytes = 0;
    let totalBytes = 0;
    let contentType = '';
    let attempt = 0;

    while (!this.cancelled) {
      if (this.paused) await this.waitForResume();
      if (this.cancelled) throw abortError();
      if (totalBytes > 0 && receivedBytes >= totalBytes) break;

      const headers = { ...this.headers };
      if (receivedBytes > 0) headers.Range = `bytes=${receivedBytes}-`;
      const controller = new AbortController();
      this.controller = controller;

      try {
        const response = await fetch(this.url, {
          method: 'GET',
          headers,
          signal: controller.signal,
          cache: 'no-store',
          credentials: 'same-origin'
        });

        if (!response.ok) {
          const error = new HttpError(response.status, response.statusText, this.url);
          if (!isRetryableStatus(response.status) || attempt >= MAX_RETRIES) throw error;
          attempt += 1;
          await sleep(Math.min(8000, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)) + Math.random() * 250);
          continue;
        }

        attempt = 0;
        contentType = response.headers.get('content-type') || contentType;
        const contentLength = Number(response.headers.get('content-length')) || 0;
        const contentRange = response.headers.get('content-range') || '';
        const rangeTotal = contentRange.match(/\/(\d+)$/);

        if (receivedBytes > 0 && response.status !== 206) {
          chunks.length = 0;
          receivedBytes = 0;
          this.meter.reset();
        }

        if (response.status === 206) {
          totalBytes = rangeTotal ? Number(rangeTotal[1]) : (contentLength ? receivedBytes + contentLength : 0);
        } else {
          totalBytes = contentLength;
        }

        this.emit(receivedBytes, totalBytes, contentType);

        if (response.body) {
          const reader = response.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (this.paused || this.cancelled) {
              controller.abort();
              break;
            }
            if (!value?.byteLength) continue;
            chunks.push(value);
            receivedBytes += value.byteLength;
            this.meter.add(value.byteLength);
            this.emit(receivedBytes, totalBytes, contentType);
          }
        } else {
          const buffer = await response.arrayBuffer();
          if (buffer.byteLength) {
            const value = new Uint8Array(buffer);
            chunks.push(value);
            receivedBytes += value.byteLength;
            this.meter.add(value.byteLength);
            this.emit(receivedBytes, totalBytes, contentType);
          }
        }

        if (this.cancelled) throw abortError();
        if (this.paused) {
          await this.waitForResume();
          continue;
        }
        if (totalBytes > 0 && receivedBytes >= totalBytes) break;
        if (totalBytes === 0) break;
        // The server closed the body early. Retry from the current byte offset.
        if (attempt >= MAX_RETRIES) throw new Error('The server closed the connection before the file completed.');
        attempt += 1;
        await sleep(Math.min(8000, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)) + Math.random() * 250);
      } catch (error) {
        if (this.cancelled) throw abortError();
        if (this.paused || isAbortError(error)) {
          if (this.paused) {
            await this.waitForResume();
            continue;
          }
          throw abortError();
        }
        if (error instanceof HttpError && !isRetryableStatus(error.status)) throw error;
        if (attempt >= MAX_RETRIES) throw error;
        attempt += 1;
        await sleep(Math.min(8000, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)) + Math.random() * 250);
      }
    }

    if (this.cancelled) throw abortError();

    const bytes = concatChunks(chunks, receivedBytes);
    const mimeFromServer = String(contentType || '').split(';')[0].trim();
    let extension = this.mediaType;
    if (!extension) extension = extensionForMime(mimeFromServer) || 'mp4';
    if (extension === 'mp4' && mimeFromServer.includes('audio/mp4')) extension = 'm4a';
    const mime = mimeFromServer || mimeForExtension(extension);
    const blob = new Blob([bytes], { type: mime });

    this.onProgress({
      phase: 'downloading',
      loadedBytes: bytes.byteLength,
      totalBytes: bytes.byteLength,
      percent: 100,
      speed: 0,
      activeThreads: 0,
      completed: 1,
      total: 1,
      contentType: mime
    });

    return { blob, extension, mime };
  }
}
