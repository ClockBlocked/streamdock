import { DownloadManager } from '../core/download-manager.js';
import { saveBlob } from '../core/output-saver.js';
import { audioTrackLabel, variantLabel } from '../core/m3u8-parser.js';
import { parseJobHash } from '../utils/base64.js';
import {
  escapeHtml,
  formatBytes,
  formatDuration,
  formatPercent,
  formatSpeed,
  hostOf,
  shortPath
} from '../utils/format.js';
import { capturedHeaderEntries } from '../utils/headers.js';

const jobsEl = document.getElementById('jobs');
const emptyEl = document.getElementById('empty');
const jobCountEl = document.getElementById('job-count');
const urlForm = document.getElementById('url-form');
const urlInput = document.getElementById('url-input');
const toastEl = document.getElementById('toast');

const manager = new DownloadManager();
let toastTimer = null;

function showToast(message, isError = false) {
  if (!toastEl) return;
  toastEl.textContent = message;
  toastEl.classList.toggle('toast-error', isError);
  toastEl.classList.add('toast-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('toast-visible'), 4200);
}

function typeLabel(job) {
  if (job.source?.kind === 'hls') return 'HLS';
  if (job.source?.kind === 'direct') return String(job.source.mediaType || 'file').toUpperCase();
  if (job.typeHint === 'hls') return 'HLS';
  if (job.typeHint === 'dash') return 'DASH';
  if (job.typeHint) return job.typeHint.toUpperCase();
  return 'MEDIA';
}

function badgeClass(job) {
  if (job.source?.kind === 'hls') return 'hls';
  if (job.source?.kind === 'direct') return job.source.mediaType || 'mp4';
  return job.typeHint || 'mp4';
}

function statusLabel(job) {
  switch (job.state) {
    case 'analyzing': return 'Reading…';
    case 'ready': return 'Ready';
    case 'queued': return 'Queued';
    case 'downloading': return job.progress.phase === 'preparing' ? 'Preparing…' : 'Downloading';
    case 'paused': return 'Paused';
    case 'remuxing': return 'Remuxing…';
    case 'done': return 'Ready to save';
    case 'error': return 'Error';
    default: return job.state;
  }
}

function statusClass(job) {
  if (job.state === 'error') return 'status-error';
  if (job.state === 'done') return 'status-done';
  if (job.state === 'downloading' || job.state === 'remuxing') return 'status-active';
  if (job.state === 'paused' || job.state === 'queued') return 'status-wait';
  return 'status-idle';
}

function renderHeaders(job) {
  const entries = capturedHeaderEntries(job.headers);
  if (!entries.length) return '';
  return `
    <details class="headers">
      <summary>Captured headers (${entries.length})</summary>
      <div class="header-list">
        ${entries.map(([name, value]) => `
          <div class="header-row">
            <span>${escapeHtml(name)}</span>
            <span title="${escapeHtml(value)}">${escapeHtml(value)}</span>
          </div>`).join('')}
      </div>
    </details>`;
}

function renderMeta(job) {
  const chips = [];
  if (job.resolution) chips.push(`<span class="chip">${escapeHtml(job.resolution)}</span>`);
  if (job.size) chips.push(`<span class="chip">${escapeHtml(formatBytes(job.size))}</span>`);
  if (job.pageUrl) chips.push(`<span class="chip">from ${escapeHtml(hostOf(job.pageUrl))}</span>`);
  if (!chips.length) return '';
  return `<div class="meta">${chips.join('')}</div>`;
}

function renderOptions(job) {
  const threads = job.selection.threads;
  const extractAudio = job.selection.extractAudio;

  if (job.source.kind === 'direct') {
    return `
      <div class="options">
        <div class="option-note">Direct file. No remuxing is needed.</div>
        <div class="option-row">
          <label class="check">
            <input type="checkbox" data-role="extract-audio" disabled />
            <span>Extract audio only (not available for direct files)</span>
          </label>
        </div>
        <div class="option-actions">
          <button class="button button-primary" type="button" data-action="start">Start download</button>
        </div>
      </div>`;
  }

  if (job.source.kind !== 'hls') return '';

  const isMaster = Boolean(job.source.master);
  let variantSelect = '';
  let audioSelect = '';
  let info = '';

  if (isMaster) {
    const variants = job.source.master.variants;
    const selectedVariant = variants[job.selection.variantIndex] || variants[0];
    const tracks = job.source.master.audioTracks || [];
    const matchingAudio = tracks
      .map((track, index) => ({ track, index }))
      .filter(({ track }) => track.url && (!selectedVariant.audioGroup || track.groupId === selectedVariant.audioGroup));

    variantSelect = `
      <div class="field">
        <label for="variant-${job.id}">Video quality</label>
        <select id="variant-${job.id}" data-role="variant">
          ${variants.map((variant, index) => `
            <option value="${index}" ${index === job.selection.variantIndex ? 'selected' : ''}>
              ${escapeHtml(variantLabel(variant))}
            </option>`).join('')}
        </select>
      </div>`;

    audioSelect = `
      <div class="field">
        <label for="audio-${job.id}">Audio track</label>
        <select id="audio-${job.id}" data-role="audio">
          <option value="-1" ${job.selection.audioTrackIndex < 0 ? 'selected' : ''}>Muxed / stream audio</option>
          ${matchingAudio.map(({ track, index }) => `
            <option value="${index}" ${index === job.selection.audioTrackIndex ? 'selected' : ''}>
              ${escapeHtml(audioTrackLabel(track))}
            </option>`).join('')}
        </select>
      </div>`;

    info = `${variants.length} qualities · ${matchingAudio.length} separate audio track${matchingAudio.length === 1 ? '' : 's'}`;
  } else {
    const media = job.source.media;
    info = `${media.segments.length} segments · ${formatDuration(media.duration)}`;
  }

  return `
    <div class="options">
      <div class="option-note">${escapeHtml(info)}</div>
      ${isMaster ? `<div class="option-grid">${variantSelect}${audioSelect}</div>` : ''}
      <div class="option-row">
        <label class="check">
          <input type="checkbox" data-role="extract-audio" ${extractAudio ? 'checked' : ''} />
          <span>Extract audio only (.m4a)</span>
        </label>
      </div>
      <div class="field field-range">
        <label for="threads-${job.id}">Threads <strong data-role="threads-value">${threads}</strong></label>
        <input id="threads-${job.id}" type="range" min="1" max="16" step="1" value="${threads}" data-role="threads" />
      </div>
      <div class="option-actions">
        <button class="button button-primary" type="button" data-action="start">Start download</button>
      </div>
    </div>`;
}

function renderProgress(job) {
  const progress = job.progress;
  const percent = Number.isFinite(progress.percent) ? Math.max(0, Math.min(100, progress.percent)) : 0;
  const phase = job.state === 'paused'
    ? 'Paused. Resume when you are ready.'
    : job.state === 'queued'
      ? 'Waiting for the active download to finish.'
      : progress.phase === 'preparing'
        ? 'Preparing keys and init segments…'
        : progress.phase === 'remuxing'
          ? 'Remuxing without re-encoding…'
          : 'Downloading…';

  const loaded = formatBytes(progress.loadedBytes || 0);
  const total = progress.totalBytes ? ` / ${formatBytes(progress.totalBytes)}` : '';
  const segments = progress.total > 0 ? `${progress.completed} / ${progress.total}` : '—';

  return `
    <div class="progress-panel">
      <div class="progress-head">
        <span data-field="phase">${escapeHtml(phase)}</span>
        <strong data-field="percent">${formatPercent(percent)}</strong>
      </div>
      <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(percent)}">
        <div class="progress-bar" data-field="progress-bar" style="width:${percent}%"></div>
      </div>
      <div class="stats">
        <div class="stat">
          <span>Speed</span>
          <strong data-field="speed">${formatSpeed(progress.speed || 0)}</strong>
        </div>
        <div class="stat">
          <span>Active threads</span>
          <strong data-field="threads">${progress.activeThreads || 0}</strong>
        </div>
        <div class="stat">
          <span>Downloaded</span>
          <strong data-field="loaded">${loaded}${total}</strong>
        </div>
        <div class="stat">
          <span>Segments</span>
          <strong data-field="segments">${segments}</strong>
        </div>
      </div>
      <div class="progress-actions">
        ${job.state === 'downloading' ? `
          <button class="button button-secondary" type="button" data-action="pause" ${job.engine ? '' : 'disabled'}>Pause</button>` : ''}
        ${job.state === 'paused' ? `
          <button class="button button-primary" type="button" data-action="resume">Resume</button>` : ''}
        ${job.state === 'remuxing' ? `
          <span class="working"><span class="spinner"></span> Building the final file…</span>` : ''}
      </div>
    </div>`;
}

function renderDone(job) {
  const output = job.output;
  const size = output ? formatBytes(output.size) : '';
  const extension = output?.extension ? `.${output.extension}` : '';
  return `
    <div class="done-panel">
      <div class="done-copy">
        <strong>File ready${extension ? ` (${escapeHtml(extension)})` : ''}</strong>
        <span>${escapeHtml(size)} · ${escapeHtml(output?.mime || '')}</span>
      </div>
      <button class="button button-primary" type="button" data-action="save">Save to Disk</button>
    </div>`;
}

function renderError(job) {
  return `
    <div class="error-panel">
      <strong>Could not load this stream</strong>
      <p>${escapeHtml(job.error || 'Unknown error.')}</p>
      <div class="error-actions">
        <button class="button button-secondary" type="button" data-action="retry">Retry</button>
        <button class="button button-ghost" type="button" data-action="remove">Remove</button>
      </div>
    </div>`;
}

function renderJobCard(job) {
  const type = typeLabel(job);
  const badge = badgeClass(job);
  const editable = job.state !== 'analyzing' && job.state !== 'remuxing';
  const canRemove = job.state !== 'remuxing';

  let body = '';
  if (job.state === 'analyzing') {
    body = `<div class="state-box"><span class="spinner"></span> Reading playlist and checking available tracks…</div>`;
  } else if (job.state === 'error') {
    body = renderError(job);
  } else if (job.state === 'ready') {
    body = renderOptions(job);
  } else if (job.state === 'queued') {
    body = renderProgress(job);
  } else if (job.state === 'downloading' || job.state === 'paused' || job.state === 'remuxing') {
    body = renderProgress(job);
  } else if (job.state === 'done') {
    body = renderDone(job);
  }

  return `
    <article class="job-card" data-job-id="${escapeHtml(job.id)}">
      <div class="job-head">
        <div class="job-title">
          <span class="badge badge-${escapeHtml(badge)}">${escapeHtml(type)}</span>
          <input
            class="filename-input"
            type="text"
            value="${escapeHtml(job.filename)}"
            data-role="filename"
            aria-label="File name"
            spellcheck="false"
            ${editable ? '' : 'disabled'}
          />
        </div>
        <div class="job-head-right">
          <span class="status ${statusClass(job)}">${escapeHtml(statusLabel(job))}</span>
          <button class="icon-button" type="button" data-action="remove" title="Remove download" aria-label="Remove download" ${canRemove ? '' : 'disabled'}>×</button>
        </div>
      </div>
      <div class="source-line" title="${escapeHtml(job.url)}">
        <span class="source-host">${escapeHtml(hostOf(job.url))}</span>
        <span class="source-path">${escapeHtml(shortPath(job.url))}</span>
      </div>
      ${renderMeta(job)}
      ${renderHeaders(job)}
      ${body}
    </article>`;
}

function renderJobs() {
  const jobs = manager.getJobs();
  jobCountEl.textContent = `${jobs.length} job${jobs.length === 1 ? '' : 's'}`;
  emptyEl.hidden = jobs.length > 0;
  jobsEl.innerHTML = jobs.map(renderJobCard).join('');
}

function updateProgressDom(detail) {
  const { jobId, progress } = detail;
  const card = jobsEl.querySelector(`[data-job-id="${CSS.escape(jobId)}"]`);
  if (!card) return;

  const percent = Number.isFinite(progress.percent) ? Math.max(0, Math.min(100, progress.percent)) : 0;
  const percentEl = card.querySelector('[data-field="percent"]');
  const barEl = card.querySelector('[data-field="progress-bar"]');
  const speedEl = card.querySelector('[data-field="speed"]');
  const threadsEl = card.querySelector('[data-field="threads"]');
  const loadedEl = card.querySelector('[data-field="loaded"]');
  const segmentsEl = card.querySelector('[data-field="segments"]');
  const phaseEl = card.querySelector('[data-field="phase"]');

  if (percentEl) percentEl.textContent = formatPercent(percent);
  if (barEl) barEl.style.width = `${percent}%`;
  if (speedEl) speedEl.textContent = formatSpeed(progress.speed || 0);
  if (threadsEl) threadsEl.textContent = String(progress.activeThreads || 0);
  if (loadedEl) {
    const total = progress.totalBytes ? ` / ${formatBytes(progress.totalBytes)}` : '';
    loadedEl.textContent = `${formatBytes(progress.loadedBytes || 0)}${total}`;
  }
  if (segmentsEl) {
    segmentsEl.textContent = progress.total > 0 ? `${progress.completed} / ${progress.total}` : '—';
  }
  if (phaseEl) {
    if (progress.phase === 'preparing') phaseEl.textContent = 'Preparing keys and init segments…';
    else if (progress.phase === 'remuxing') phaseEl.textContent = 'Remuxing without re-encoding…';
    else phaseEl.textContent = 'Downloading…';
  }
}

jobsEl.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const card = button.closest('[data-job-id]');
  const jobId = card?.dataset.jobId;
  if (!jobId) return;

  const action = button.dataset.action;
  if (action === 'start') {
    manager.startJob(jobId);
    return;
  }
  if (action === 'pause') {
    manager.pauseJob(jobId);
    return;
  }
  if (action === 'resume') {
    manager.resumeJob(jobId);
    return;
  }
  if (action === 'retry') {
    manager.retryJob(jobId);
    return;
  }
  if (action === 'remove') {
    manager.removeJob(jobId);
    return;
  }
  if (action === 'save') {
    const job = manager.jobs.get(jobId);
    if (!job?.output) return;
    button.disabled = true;
    try {
      const result = await saveBlob(job.output.blob, manager.getOutputFilename(job));
      showToast(result.method === 'picker' ? 'Video download finished.' : 'Download will start in a moment . . .');
    } catch (error) {
      if (error?.name !== 'AbortError') {
        showToast(error?.message || 'Could not save the file.', true);
      }
    } finally {
      button.disabled = false;
    }
  }
});

jobsEl.addEventListener('change', (event) => {
  const target = event.target;
  const card = target.closest('[data-job-id]');
  const jobId = card?.dataset.jobId;
  if (!jobId) return;

  if (target.matches('select[data-role="variant"]')) {
    manager.setVariant(jobId, Number(target.value));
  } else if (target.matches('select[data-role="audio"]')) {
    manager.setAudioTrack(jobId, Number(target.value));
  } else if (target.matches('input[data-role="extract-audio"]')) {
    manager.setExtractAudio(jobId, target.checked);
  }
});

jobsEl.addEventListener('input', (event) => {
  const target = event.target;
  const card = target.closest('[data-job-id]');
  const jobId = card?.dataset.jobId;
  if (!jobId) return;

  if (target.matches('input[data-role="filename"]')) {
    manager.setFilename(jobId, target.value);
  } else if (target.matches('input[data-role="threads"]')) {
    manager.setThreads(jobId, Number(target.value));
    const valueEl = card.querySelector('[data-role="threads-value"]');
    if (valueEl) valueEl.textContent = target.value;
  }
});

urlForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const value = urlInput.value.trim();
  if (!value) return;
  try {
    manager.addManualJob(value);
    urlInput.value = '';
  } catch (error) {
    showToast(error?.message || 'Could not add this URL.', true);
  }
});

manager.addEventListener('jobs:changed', renderJobs);
manager.addEventListener('job:progress', (event) => updateProgressDom(event.detail));

(function init() {
  const payload = parseJobHash(window.location.hash);
  if (payload) {
    history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    try {
      manager.addJobFromPayload(payload);
    } catch (error) {
      showToast(error?.message || 'Could not open the stream from the extension.', true);
    }
  }
  renderJobs();
})();
