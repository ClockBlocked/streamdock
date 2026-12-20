import { DEFAULT_THREADS, MAX_THREADS } from '../config.js';
import { DirectDownloader } from './direct-downloader.js';
import { HlsDownloader } from './hls-downloader.js';
import { fetchMediaPlaylist, resolveSource } from './source-resolver.js';
import { detectSourceKind, suggestedOutputName } from '../utils/mime.js';
import { clamp, ensureExtension, sanitizeFilename, stripExtension } from '../utils/format.js';

function validateUrl(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    throw new Error('Enter a valid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS URLs are supported.');
  }
  return url.href;
}

export class DownloadManager extends EventTarget {
  constructor() {
    super();
    this.jobs = new Map();
    this.queue = [];
    this.activeJobId = null;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  getJobs() {
    return [...this.jobs.values()];
  }

  addJobFromPayload(payload) {
    const url = validateUrl(payload?.url);
    const typeHint = String(payload?.type || '').toLowerCase();
    const kind = detectSourceKind(url, typeHint);
    const suggested = payload?.suggestedName || suggestedOutputName(url, kind, typeHint);
    const job = {
      id: crypto.randomUUID(),
      url,
      typeHint,
      headers: payload?.headers && typeof payload.headers === 'object' ? payload.headers : {},
      pageUrl: payload?.pageUrl || '',
      size: payload?.size || null,
      resolution: payload?.resolution || null,
      filename: sanitizeFilename(suggested, 'video'),
      state: 'analyzing',
      error: null,
      source: null,
      selection: {
        variantIndex: 0,
        audioTrackIndex: -1,
        extractAudio: false,
        threads: DEFAULT_THREADS
      },
      progress: {
        phase: 'analyzing',
        percent: 0,
        loadedBytes: 0,
        totalBytes: null,
        speed: 0,
        activeThreads: 0,
        completed: 0,
        total: 0
      },
      output: null,
      engine: null,
      resumePending: false,
      cancelled: false,
      createdAt: Date.now()
    };

    this.jobs.set(job.id, job);
    this.emit('jobs:changed');
    this.analyzeJob(job);
    return job;
  }

  addManualJob(url) {
    return this.addJobFromPayload({ url, type: '', headers: {}, suggestedName: '' });
  }

  async analyzeJob(job) {
    job.state = 'analyzing';
    job.error = null;
    job.progress = { ...job.progress, phase: 'analyzing', percent: 0, speed: 0, activeThreads: 0 };
    this.emit('jobs:changed');

    try {
      const source = await resolveSource(job.url, job.headers, job.typeHint);
      if (job.cancelled || !this.jobs.has(job.id)) return;
      job.source = source;

      if (source.kind === 'hls') {
        if (source.master) {
          job.selection.variantIndex = 0;
          job.selection.audioTrackIndex = this.defaultAudioIndex(job, source.master.variants[0]);
          job.filename = ensureExtension(stripExtension(job.filename), '.mp4');
        } else {
          job.selection.variantIndex = -1;
          job.selection.audioTrackIndex = -1;
          job.filename = ensureExtension(stripExtension(job.filename), '.mp4');
        }
      } else if (source.kind === 'direct') {
        job.filename = ensureExtension(stripExtension(job.filename), `.${source.mediaType}`);
      }

      job.state = 'ready';
      job.progress = { ...job.progress, phase: 'ready' };
      this.emit('jobs:changed');
    } catch (error) {
      if (job.cancelled || !this.jobs.has(job.id)) return;
      job.state = 'error';
      job.error = error?.message || 'Could not analyze this URL.';
      this.emit('jobs:changed');
    }
  }

  defaultAudioIndex(job, variant) {
    if (!variant || !job.source?.master) return -1;
    const tracks = job.source.master.audioTracks || [];
    const candidates = tracks
      .map((track, index) => ({ track, index }))
      .filter(({ track }) => track.url && track.groupId === variant.audioGroup);
    if (!candidates.length) return -1;
    const preferred = candidates.find(({ track }) => track.default)
      || candidates.find(({ track }) => track.autoselect)
      || candidates[0];
    return preferred.index;
  }

  setVariant(jobId, index) {
    const job = this.jobs.get(jobId);
    if (!job || !job.source?.master) return;
    const variants = job.source.master.variants;
    const next = clamp(Number(index) || 0, 0, variants.length - 1);
    job.selection.variantIndex = next;
    job.selection.audioTrackIndex = this.defaultAudioIndex(job, variants[next]);
    this.emit('jobs:changed');
  }

  setAudioTrack(jobId, index) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.selection.audioTrackIndex = Number(index);
  }

  setExtractAudio(jobId, value) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.selection.extractAudio = Boolean(value);
  }

  setThreads(jobId, value) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.selection.threads = clamp(Math.round(Number(value) || DEFAULT_THREADS), 1, MAX_THREADS);
  }

  setFilename(jobId, value) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.filename = String(value ?? '');
  }

  getOutputFilename(job) {
    const extension = job.output?.extension
      || (job.source?.kind === 'direct' ? job.source.mediaType : (job.selection.extractAudio ? 'm4a' : 'mp4'));
    return ensureExtension(stripExtension(job.filename || 'video'), `.${extension}`);
  }

  startJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return;

    if (job.state === 'paused') {
      job.state = 'queued';
      job.resumePending = true;
      if (!this.queue.includes(jobId)) this.queue.push(jobId);
      this.emit('jobs:changed');
      this.pump();
      return;
    }

    if (job.state !== 'ready') return;
    job.state = 'queued';
    job.resumePending = false;
    job.error = null;
    if (!this.queue.includes(jobId)) this.queue.push(jobId);
    this.emit('jobs:changed');
    this.pump();
  }

  resumeJob(jobId) {
    this.startJob(jobId);
  }

  pump() {
    if (this.activeJobId || !this.queue.length) return;
    const jobId = this.queue.shift();
    const job = this.jobs.get(jobId);
    if (!job || job.state !== 'queued') {
      this.pump();
      return;
    }

    this.activeJobId = job.id;

    if (job.engine && job.resumePending) {
      job.resumePending = false;
      job.state = 'downloading';
      this.emit('jobs:changed');
      job.engine.resume();
      return;
    }

    this.runJob(job);
  }

  async prepareHlsPlan(job) {
    const source = job.source;
    const extractAudio = Boolean(job.selection.extractAudio);

    if (source.master) {
      const variants = source.master.variants;
      const variant = variants[job.selection.variantIndex] || variants[0];
      const videoPlaylist = await fetchMediaPlaylist(variant.url, job.headers);

      let audioPlaylist = null;
      const audioIndex = job.selection.audioTrackIndex;
      if (audioIndex >= 0) {
        const track = source.master.audioTracks[audioIndex];
        if (track?.url) audioPlaylist = await fetchMediaPlaylist(track.url, job.headers);
      }

      const extension = extractAudio || (!videoPlaylist && audioPlaylist) ? 'm4a' : 'mp4';
      job.filename = ensureExtension(stripExtension(job.filename), `.${extension}`);

      if (extractAudio && audioPlaylist) {
        return { videoPlaylist: null, audioPlaylist };
      }
      return { videoPlaylist, audioPlaylist };
    }

    job.filename = ensureExtension(stripExtension(job.filename), `.${extractAudio ? 'm4a' : 'mp4'}`);
    return { videoPlaylist: source.media, audioPlaylist: null };
  }

  async runJob(job) {
    job.state = 'downloading';
    job.error = null;
    job.progress = {
      phase: 'preparing',
      percent: 0,
      loadedBytes: 0,
      totalBytes: null,
      speed: 0,
      activeThreads: 0,
      completed: 0,
      total: 0
    };
    this.emit('jobs:changed');

    try {
      let output;
      if (job.source.kind === 'direct') {
        const engine = new DirectDownloader({
          url: job.url,
          headers: job.headers,
          mediaType: job.source.mediaType,
          onProgress: (progress) => this.handleProgress(job, progress)
        });
        job.engine = engine;
        this.emit('jobs:changed');
        output = await engine.start();
      } else {
        const plan = await this.prepareHlsPlan(job);
        if (job.cancelled || !this.jobs.has(job.id)) return;

        const engine = new HlsDownloader({
          videoPlaylist: plan.videoPlaylist,
          audioPlaylist: plan.audioPlaylist,
          headers: job.headers,
          threads: job.selection.threads,
          extractAudio: job.selection.extractAudio,
          onProgress: (progress) => this.handleProgress(job, progress)
        });
        job.engine = engine;
        this.emit('jobs:changed');
        output = await engine.start();
      }

      if (job.cancelled || !this.jobs.has(job.id)) return;

      job.output = {
        blob: output.blob,
        extension: output.extension,
        mime: output.mime,
        size: output.blob.size
      };
      job.filename = ensureExtension(stripExtension(job.filename), `.${output.extension}`);
      job.state = 'done';
      job.error = null;
      job.engine = null;
      job.progress = {
        ...job.progress,
        phase: 'done',
        percent: 100,
        loadedBytes: output.blob.size,
        totalBytes: output.blob.size,
        speed: 0,
        activeThreads: 0
      };
      this.emit('jobs:changed');
    } catch (error) {
      if (job.cancelled || !this.jobs.has(job.id)) return;
      if (error?.name === 'CancelError' || error?.name === 'AbortError') return;
      job.state = 'error';
      job.error = error?.message || 'Download failed.';
      job.engine = null;
      job.progress = { ...job.progress, speed: 0, activeThreads: 0 };
      this.emit('jobs:changed');
    } finally {
      if (this.activeJobId === job.id) {
        this.activeJobId = null;
        this.pump();
      }
    }
  }

  handleProgress(job, progress) {
    if (job.cancelled || !this.jobs.has(job.id)) return;
    job.progress = { ...job.progress, ...progress };

    let stateChanged = false;
    if (progress.phase === 'remuxing' && job.state !== 'remuxing') {
      job.state = 'remuxing';
      stateChanged = true;
    } else if (progress.phase === 'preparing' && job.state !== 'downloading') {
      job.state = 'downloading';
      stateChanged = true;
    }

    if (stateChanged) this.emit('jobs:changed');
    this.emit('job:progress', { jobId: job.id, progress: job.progress, state: job.state });
  }

  pauseJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return;

    if (job.state === 'queued') {
      this.queue = this.queue.filter((id) => id !== jobId);
      job.state = 'paused';
      job.resumePending = true;
      job.progress = { ...job.progress, speed: 0, activeThreads: 0 };
      this.emit('jobs:changed');
      return;
    }

    if (job.state !== 'downloading' || !job.engine) return;
    job.engine.pause();
    job.state = 'paused';
    job.resumePending = true;
    job.progress = { ...job.progress, speed: 0, activeThreads: 0 };
    if (this.activeJobId === job.id) this.activeJobId = null;
    this.emit('jobs:changed');
    this.pump();
  }

  removeJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.cancelled = true;
    this.queue = this.queue.filter((id) => id !== jobId);
    if (job.engine) {
      const engine = job.engine;
      job.engine = null;
      engine.cancel();
    }
    this.jobs.delete(jobId);
    if (this.activeJobId === jobId) this.activeJobId = null;
    this.emit('jobs:changed');
    this.pump();
  }

  retryJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job || job.state !== 'error') return;
    job.error = null;
    job.output = null;
    if (job.source) {
      job.state = 'ready';
      job.progress = { ...job.progress, phase: 'ready', percent: 0, speed: 0, activeThreads: 0 };
      this.emit('jobs:changed');
    } else {
      this.analyzeJob(job);
    }
  }
}
