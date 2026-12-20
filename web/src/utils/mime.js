const EXTENSION_TYPES = {
  m3u8: 'hls',
  mpd: 'dash',
  mp4: 'mp4',
  m4v: 'mp4',
  webm: 'webm',
  vtt: 'vtt'
};

export function extensionOf(url) {
  try {
    const path = new URL(url).pathname;
    const match = path.match(/\.([a-z0-9]+)$/i);
    return match ? match[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

export function detectSourceKind(url, hintType = '') {
  const hint = String(hintType || '').toLowerCase();
  if (hint === 'hls') return 'hls';
  if (hint === 'dash') return 'dash';
  if (hint === 'mp4' || hint === 'webm' || hint === 'vtt') return hint;
  const ext = extensionOf(url);
  return EXTENSION_TYPES[ext] || 'unknown';
}

export function mimeForExtension(extension) {
  switch (String(extension || '').toLowerCase().replace(/^\./, '')) {
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'm4a':
      return 'audio/mp4';
    case 'webm':
      return 'video/webm';
    case 'vtt':
      return 'text/vtt';
    case 'm3u8':
      return 'application/vnd.apple.mpegurl';
    default:
      return 'application/octet-stream';
  }
}

export function extensionForMime(mime) {
  const value = String(mime || '').toLowerCase();
  if (value.includes('mpegurl')) return 'm3u8';
  if (value.includes('dash+xml')) return 'mpd';
  if (value.includes('video/mp4') || value.includes('audio/mp4')) return 'mp4';
  if (value.includes('video/webm') || value.includes('audio/webm')) return 'webm';
  if (value.includes('text/vtt')) return 'vtt';
  return '';
}

export function filenameFromUrl(url, fallback = 'video') {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : fallback;
  } catch {
    return fallback;
  }
}

export function suggestedOutputName(url, kind, typeHint = '') {
  const base = filenameFromUrl(url, 'video');
  const ext = extensionOf(url);
  if (kind === 'hls') {
    const stem = ext === 'm3u8' ? base.slice(0, -5) : base;
    return `${stem || 'video'}.mp4`;
  }
  if (kind === 'dash') {
    const stem = ext === 'mpd' ? base.slice(0, -4) : base;
    return `${stem || 'video'}.mp4`;
  }
  if (kind === 'mp4' || kind === 'webm' || kind === 'vtt') {
    return ext === kind ? base : `${base}.${kind}`;
  }
  if (typeHint) return `${base}.${typeHint}`;
  return base;
}
