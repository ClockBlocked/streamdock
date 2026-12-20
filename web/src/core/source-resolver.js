import { MAX_RETRIES } from '../config.js';
import { parseM3u8 } from './m3u8-parser.js';
import { fetchText, fetchWithRetry } from '../utils/retry.js';
import { detectSourceKind, extensionOf, suggestedOutputName } from '../utils/mime.js';
import { isTransportStream, looksLikeMp4 } from './fmp4.js';

function kindFromContentType(contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('mpegurl')) return 'hls';
  if (ct.includes('dash+xml')) return 'dash';
  if (ct.includes('video/mp4') || ct.includes('audio/mp4')) return 'mp4';
  if (ct.includes('video/webm') || ct.includes('audio/webm')) return 'webm';
  if (ct.includes('text/vtt')) return 'vtt';
  return '';
}

async function resolveHls(url, headers) {
  const text = await fetchText(url, { headers, retries: MAX_RETRIES });
  const parsed = parseM3u8(text, url);
  return {
    kind: 'hls',
    playlistUrl: url,
    master: parsed.isMaster ? parsed : null,
    media: parsed.isMaster ? null : parsed,
    suggestedName: suggestedOutputName(url, 'hls')
  };
}

function directResult(url, mediaType) {
  return {
    kind: 'direct',
    mediaType,
    url,
    suggestedName: suggestedOutputName(url, mediaType)
  };
}

async function readFirstBytes(response, maxBytes = 2048) {
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.byteLength) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, out.byteLength - offset);
    if (take <= 0) break;
    out.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

async function probeUnknown(url, headers) {
  let contentType = '';
  try {
    const head = await fetchWithRetry(url, { headers, method: 'HEAD', retries: 1 });
    contentType = head.headers.get('content-type') || '';
  } catch {
    // Some servers reject HEAD. Fall back to a small ranged GET.
  }

  const fromHead = kindFromContentType(contentType);
  if (fromHead === 'hls') return resolveHls(url, headers);
  if (fromHead === 'dash') {
    throw new Error('DASH (.mpd) manifests are detected by the extension, but this downloader supports HLS and direct media files.');
  }
  if (fromHead) return directResult(url, fromHead);

  const response = await fetchWithRetry(url, {
    headers,
    range: { offset: 0, length: 2048 },
    retries: 1
  });
  contentType = response.headers.get('content-type') || contentType;
  const fromGet = kindFromContentType(contentType);
  if (fromGet === 'hls') {
    await response.body?.cancel().catch(() => {});
    return resolveHls(url, headers);
  }
  if (fromGet === 'dash') {
    await response.body?.cancel().catch(() => {});
    throw new Error('DASH (.mpd) manifests are detected by the extension, but this downloader supports HLS and direct media files.');
  }
  if (fromGet) {
    await response.body?.cancel().catch(() => {});
    return directResult(url, fromGet);
  }

  const bytes = await readFirstBytes(response, 2048);
  const text = new TextDecoder().decode(bytes).trimStart();
  if (text.startsWith('#EXTM3U')) return resolveHls(url, headers);
  if (text.startsWith('WEBVTT')) return directResult(url, 'vtt');
  if (looksLikeMp4(bytes)) return directResult(url, 'mp4');
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return directResult(url, 'webm');
  }
  if (isTransportStream(bytes)) {
    throw new Error('Raw MPEG-TS files are not supported as direct downloads. Use an HLS playlist.');
  }
  const ext = extensionOf(url);
  if (ext === 'mp4' || ext === 'webm' || ext === 'vtt') return directResult(url, ext);
  throw new Error('Unsupported media type. Use an HLS .m3u8 playlist or a direct MP4, WebM or VTT file.');
}

export async function resolveSource(url, headers = {}, typeHint = '') {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error('Invalid URL.');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS URLs are supported.');
  }

  const kind = detectSourceKind(url, typeHint);
  if (kind === 'hls') return resolveHls(url, headers);
  if (kind === 'dash') {
    throw new Error('DASH (.mpd) manifests are detected by the extension, but this downloader supports HLS and direct media files.');
  }
  if (kind === 'mp4' || kind === 'webm' || kind === 'vtt') return directResult(url, kind);
  return probeUnknown(url, headers);
}

export async function fetchMediaPlaylist(url, headers = {}) {
  const text = await fetchText(url, { headers, retries: MAX_RETRIES });
  const parsed = parseM3u8(text, url);
  if (parsed.isMaster) {
    throw new Error('Expected a media playlist, but received a master playlist.');
  }
  return parsed;
}
