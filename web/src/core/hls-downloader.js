import { MAX_RETRIES } from '../config.js';
import { decryptAes128Cbc, sequenceToIv } from './aes-128.js';
import { isAdtsAudio, isTransportStream, looksLikeMp4 } from './fmp4.js';
import { remuxStreams } from './remuxer.js';
import { SegmentPool } from './segment-pool.js';
import { fetchBuffer } from '../utils/retry.js';

function abortError() {
  return new DOMException('Aborted', 'AbortError');
}

/**
 * Orchestrates one HLS download:
 *  - prefetch AES-128 keys and EXT-X-MAP init sections
 *  - download all segments through the worker pool
 *  - hand the ordered segments to the remuxer
 */
export class HlsDownloader {
  constructor({
    videoPlaylist = null,
    audioPlaylist = null,
    headers = {},
    threads = 8,
    extractAudio = false,
    retries = MAX_RETRIES,
    onProgress = () => {}
  }) {
    this.videoPlaylist = videoPlaylist;
    this.audioPlaylist = audioPlaylist;
    this.headers = headers;
    this.threads = threads;
    this.extractAudio = extractAudio;
    this.retries = retries;
    this.onProgress = onProgress;

    this.pool = null;
    this.cancelled = false;
    this.paused = false;
    this.resumeResolve = null;
    this.lastLoadedBytes = 0;
  }

  waitForResume() {
    if (!this.paused) return Promise.resolve();
    return new Promise((resolve) => {
      this.resumeResolve = resolve;
    });
  }

  async prepareAssets(plans) {
    const keyRequests = new Map();
    const mapRequests = new Map();

    for (const plan of plans) {
      for (const segment of plan.playlist.segments) {
        if (segment.key) {
          if (segment.key.method !== 'AES-128') {
            throw new Error(`Unsupported encryption method: ${segment.key.method}`);
          }
          keyRequests.set(segment.key.uri, segment.key);
        }
        if (segment.map) {
          mapRequests.set(segment.map.cacheKey, segment.map);
          const mapKey = segment.map.encryptionKey;
          if (mapKey) {
            if (mapKey.method !== 'AES-128') {
              throw new Error(`Unsupported EXT-X-MAP encryption method: ${mapKey.method}`);
            }
            keyRequests.set(mapKey.uri, mapKey);
          }
        }
      }
    }

    const keyCache = new Map();
    await Promise.all([...keyRequests.keys()].map(async (uri) => {
      const buffer = await fetchBuffer(uri, { headers: this.headers, retries: this.retries });
      const bytes = new Uint8Array(buffer);
      if (bytes.byteLength !== 16) {
        throw new Error(`AES-128 key at ${uri} is ${bytes.byteLength} bytes; expected 16.`);
      }
      keyCache.set(uri, bytes);
    }));

    const mapCache = new Map();
    await Promise.all([...mapRequests.entries()].map(async ([cacheKey, map]) => {
      const buffer = await fetchBuffer(map.url, {
        headers: this.headers,
        range: map.byteRange,
        retries: this.retries
      });
      let bytes = new Uint8Array(buffer);
      const encryptionKey = map.encryptionKey;
      if (encryptionKey && encryptionKey.method === 'AES-128' && !looksLikeMp4(bytes)) {
        const keyBytes = keyCache.get(encryptionKey.uri);
        if (!keyBytes) throw new Error('EXT-X-MAP encryption key was not downloaded.');
        const iv = encryptionKey.iv || sequenceToIv(map.sequence || 0);
        bytes = await decryptAes128Cbc(keyBytes, iv, bytes);
        if (!looksLikeMp4(bytes)) {
          throw new Error('Could not decrypt the EXT-X-MAP init segment.');
        }
      }
      mapCache.set(cacheKey, bytes);
    }));

    return { keyCache, mapCache };
  }

  buildTasks(plans, keyCache) {
    const tasks = [];
    for (const plan of plans) {
      for (let index = 0; index < plan.playlist.segments.length; index += 1) {
        const segment = plan.playlist.segments[index];
        let keyBytes = null;
        let ivBytes = null;

        if (segment.key) {
          if (segment.key.method !== 'AES-128') {
            throw new Error(`Unsupported encryption method: ${segment.key.method}`);
          }
          keyBytes = keyCache.get(segment.key.uri) || null;
          if (!keyBytes) throw new Error('AES-128 key was not downloaded.');
          ivBytes = segment.key.iv || sequenceToIv(segment.sequence);
        }

        tasks.push({
          stream: plan.role,
          index,
          url: segment.url,
          byteRange: segment.byteRange,
          keyId: segment.key?.uri || null,
          keyBytes,
          ivBytes,
          mapKey: segment.map?.cacheKey || null
        });
      }
    }
    return tasks;
  }

  async start() {
    const plans = [];
    if (this.videoPlaylist && !(this.extractAudio && this.audioPlaylist)) {
      plans.push({ role: 'video', playlist: this.videoPlaylist });
    }
    if (this.audioPlaylist) {
      plans.push({ role: 'audio', playlist: this.audioPlaylist });
    }
    if (!plans.length) throw new Error('No HLS media playlist selected.');

    this.onProgress({
      phase: 'preparing',
      percent: 0,
      loadedBytes: 0,
      speed: 0,
      activeThreads: 0,
      completed: 0,
      total: 0
    });

    const { keyCache, mapCache } = await this.prepareAssets(plans);
    if (this.cancelled) throw abortError();
    if (this.paused) await this.waitForResume();
    if (this.cancelled) throw abortError();

    const tasks = this.buildTasks(plans, keyCache);
    this.pool = new SegmentPool({
      tasks,
      headers: this.headers,
      threads: this.threads,
      retries: this.retries,
      onProgress: (progress) => {
        this.lastLoadedBytes = progress.loadedBytes;
        this.onProgress({ ...progress, phase: 'downloading' });
      }
    });

    const results = await this.pool.start();
    if (this.cancelled) throw abortError();

    const streamMap = new Map();
    for (const plan of plans) {
      streamMap.set(plan.role, {
        role: plan.role,
        segments: new Array(plan.playlist.segments.length),
        maps: mapCache,
        mapKeys: plan.playlist.segments.map((segment) => segment.map?.cacheKey || null),
        container: null
      });
    }

    tasks.forEach((task, taskIndex) => {
      streamMap.get(task.stream).segments[task.index] = results[taskIndex];
    });

    const streams = [...streamMap.values()];
    for (const stream of streams) {
      if (stream.mapKeys.some(Boolean)) stream.container = 'fmp4';
      else stream.container = (isTransportStream(stream.segments[0]) || isAdtsAudio(stream.segments[0])) ? 'ts' : 'fmp4';
    }

    const durationSeconds = Math.max(...plans.map((plan) => plan.playlist.duration), 0);
    this.onProgress({
      phase: 'remuxing',
      percent: 0,
      loadedBytes: this.lastLoadedBytes,
      speed: 0,
      activeThreads: 0,
      completed: 0,
      total: 0
    });

    const output = await remuxStreams({
      streams,
      extractAudio: this.extractAudio,
      durationSeconds,
      onProgress: (progress) => {
        this.onProgress({
          phase: 'remuxing',
          percent: progress.percent,
          loadedBytes: this.lastLoadedBytes,
          speed: 0,
          activeThreads: 0,
          completed: 0,
          total: 0
        });
      }
    });

    if (this.cancelled) throw abortError();
    const blob = new Blob([output.data], { type: output.mime });
    return { blob, extension: output.extension, mime: output.mime };
  }

  pause() {
    if (this.cancelled) return;
    this.paused = true;
    this.pool?.pause();
  }

  resume() {
    if (this.cancelled) return;
    this.paused = false;
    const resolve = this.resumeResolve;
    this.resumeResolve = null;
    resolve?.();
    this.pool?.resume();
  }

  cancel() {
    this.cancelled = true;
    const resolve = this.resumeResolve;
    this.resumeResolve = null;
    resolve?.();
    this.pool?.cancel();
  }
}
