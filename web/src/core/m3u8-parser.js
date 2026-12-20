/**
 * Small, dependency-free HLS playlist parser.
 * Supports master playlists, media playlists, separate audio renditions,
 * EXT-X-MAP init sections, byte ranges and AES-128 key tags.
 */

function parseAttributes(text) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    attrs[match[1]] = value;
  }
  return attrs;
}

function parseResolution(value) {
  if (!value) return null;
  const match = String(value).match(/^(\d+)x(\d+)$/i);
  if (!match) return null;
  return { width: Number(match[1]), height: Number(match[2]) };
}

function parseByteRange(value, previousEnd = 0) {
  const [lengthText, offsetText] = String(value).split('@');
  const length = Number(lengthText);
  if (!Number.isFinite(length) || length <= 0) {
    throw new Error(`Invalid byte range: ${value}`);
  }
  const offset = offsetText !== undefined && offsetText !== ''
    ? Number(offsetText)
    : previousEnd;
  if (!Number.isFinite(offset) || offset < 0) {
    throw new Error(`Invalid byte range offset: ${value}`);
  }
  return { offset, length, end: offset + length - 1 };
}

function parseIv(value) {
  const hex = String(value || '').replace(/^0x/i, '').padStart(32, '0').slice(-32);
  if (!/^[0-9a-f]+$/i.test(hex)) throw new Error(`Invalid AES-128 IV: ${value}`);
  const iv = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    iv[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return iv;
}

function parseKey(attrs, baseUrl) {
  const method = String(attrs.METHOD || '').toUpperCase();
  if (!method || method === 'NONE') return null;
  if (method !== 'AES-128') {
    throw new Error(`Unsupported HLS encryption method: ${method}. Only AES-128 is supported.`);
  }
  const keyFormat = attrs.KEYFORMAT || 'identity';
  if (keyFormat.toLowerCase() !== 'identity') {
    throw new Error(`Unsupported HLS key format: ${keyFormat}. Only identity keys are supported.`);
  }
  if (!attrs.URI) throw new Error('AES-128 key tag is missing URI.');
  return {
    method: 'AES-128',
    uri: new URL(attrs.URI, baseUrl).href,
    iv: attrs.IV ? parseIv(attrs.IV) : null,
    keyFormat
  };
}

function parseMap(attrs, baseUrl, encryptionKey, lastRangeEndByUri) {
  if (!attrs.URI) throw new Error('EXT-X-MAP is missing URI.');
  const url = new URL(attrs.URI, baseUrl).href;
  let byteRange = null;
  if (attrs.BYTERANGE) {
    byteRange = parseByteRange(attrs.BYTERANGE, lastRangeEndByUri.get(url) || 0);
    lastRangeEndByUri.set(url, byteRange.end + 1);
  }
  const rangeKey = byteRange ? `${byteRange.offset}-${byteRange.length}` : 'full';
  return {
    uri: attrs.URI,
    url,
    byteRange,
    encryptionKey: encryptionKey ? { ...encryptionKey } : null,
    cacheKey: `${url}|${rangeKey}`
  };
}

function parseMasterPlaylist(lines, baseUrl) {
  const variants = [];
  const audioTracks = [];
  let pendingVariant = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if (String(attrs.TYPE || '').toUpperCase() === 'AUDIO') {
        audioTracks.push({
          groupId: attrs['GROUP-ID'] || '',
          name: attrs.NAME || 'Audio',
          language: attrs.LANGUAGE || '',
          default: String(attrs.DEFAULT || '').toUpperCase() === 'YES',
          autoselect: String(attrs.AUTOSELECT || '').toUpperCase() === 'YES',
          forced: String(attrs.FORCED || '').toUpperCase() === 'YES',
          channels: attrs.CHANNELS || '',
          url: attrs.URI ? new URL(attrs.URI, baseUrl).href : null
        });
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      pendingVariant = {
        bandwidth: Number(attrs.BANDWIDTH) || 0,
        averageBandwidth: Number(attrs['AVERAGE-BANDWIDTH']) || 0,
        resolution: parseResolution(attrs.RESOLUTION),
        codecs: attrs.CODECS || '',
        frameRate: Number(attrs['FRAME-RATE']) || 0,
        audioGroup: attrs.AUDIO || '',
        videoGroup: attrs.VIDEO || '',
        name: attrs.NAME || '',
        videoRange: attrs['VIDEO-RANGE'] || '',
        url: ''
      };
      continue;
    }

    if (line.startsWith('#')) continue;

    if (pendingVariant) {
      pendingVariant.url = new URL(line, baseUrl).href;
      variants.push(pendingVariant);
      pendingVariant = null;
    }
  }

  variants.sort((a, b) => {
    const heightA = a.resolution?.height || 0;
    const heightB = b.resolution?.height || 0;
    if (heightA !== heightB) return heightB - heightA;
    return b.bandwidth - a.bandwidth;
  });

  audioTracks.forEach((track, index) => {
    track.id = `audio-${index}`;
  });

  if (!variants.length) {
    throw new Error('Master playlist has no EXT-X-STREAM-INF variants.');
  }

  return {
    isMaster: true,
    variants,
    audioTracks,
    segments: [],
    duration: 0,
    mediaSequence: 0,
    targetDuration: 0,
    endList: false,
    playlistType: '',
    version: 0,
    independentSegments: false
  };
}

function parseMediaPlaylist(lines, baseUrl) {
  const segments = [];
  const lastRangeEndByUri = new Map();

  let mediaSequence = 0;
  let targetDuration = 0;
  let version = 0;
  let playlistType = '';
  let endList = false;
  let independentSegments = false;
  let currentKey = null;
  let currentMap = null;
  let pendingDuration = null;
  let pendingTitle = '';
  let pendingByteRange = null;
  let pendingDiscontinuity = false;
  let pendingGap = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length)) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.slice('#EXT-X-TARGETDURATION:'.length)) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-VERSION:')) {
      version = Number(line.slice('#EXT-X-VERSION:'.length)) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice('#EXT-X-PLAYLIST-TYPE:'.length).trim();
      continue;
    }
    if (line === '#EXT-X-ENDLIST') {
      endList = true;
      continue;
    }
    if (line === '#EXT-X-INDEPENDENT-SEGMENTS') {
      independentSegments = true;
      continue;
    }
    if (line === '#EXT-X-DISCONTINUITY') {
      pendingDiscontinuity = true;
      continue;
    }
    if (line === '#EXT-X-GAP') {
      pendingGap = true;
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      currentKey = parseKey(parseAttributes(line.slice('#EXT-X-KEY:'.length)), baseUrl);
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      currentMap = parseMap(
        parseAttributes(line.slice('#EXT-X-MAP:'.length)),
        baseUrl,
        currentKey,
        lastRangeEndByUri
      );
      currentMap.sequence = mediaSequence + segments.length;
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const value = line.slice('#EXTINF:'.length);
      const comma = value.indexOf(',');
      const durationText = comma >= 0 ? value.slice(0, comma) : value;
      pendingDuration = Number(durationText);
      pendingTitle = comma >= 0 ? value.slice(comma + 1) : '';
      continue;
    }
    if (line.startsWith('#')) continue;

    const url = new URL(line, baseUrl).href;
    let byteRange = null;
    if (pendingByteRange) {
      byteRange = parseByteRange(pendingByteRange, lastRangeEndByUri.get(url) || 0);
      lastRangeEndByUri.set(url, byteRange.end + 1);
    }

    const sequence = mediaSequence + segments.length;
    segments.push({
      url,
      duration: Number.isFinite(pendingDuration) ? pendingDuration : 0,
      title: pendingTitle,
      sequence,
      byteRange,
      key: currentKey ? { ...currentKey } : null,
      map: currentMap,
      discontinuity: pendingDiscontinuity,
      gap: pendingGap
    });

    pendingDuration = null;
    pendingTitle = '';
    pendingByteRange = null;
    pendingDiscontinuity = false;
    pendingGap = false;
  }

  if (!segments.length) {
    throw new Error('Media playlist has no media segments.');
  }

  return {
    isMaster: false,
    variants: [],
    audioTracks: [],
    segments,
    duration: segments.reduce((sum, segment) => sum + segment.duration, 0),
    mediaSequence,
    targetDuration,
    endList,
    playlistType,
    version,
    independentSegments
  };
}

export function parseM3u8(text, baseUrl) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/);
  const first = lines.find((line) => line.trim().length > 0);
  if (!first || !first.trim().startsWith('#EXTM3U')) {
    throw new Error('Not an M3U8 playlist: missing #EXTM3U header.');
  }

  const hasStreamInf = lines.some((line) => line.trim().startsWith('#EXT-X-STREAM-INF:'));
  return hasStreamInf
    ? parseMasterPlaylist(lines, baseUrl)
    : parseMediaPlaylist(lines, baseUrl);
}

export function variantLabel(variant) {
  const parts = [];
  if (variant.resolution) parts.push(`${variant.resolution.height}p`);
  else if (variant.name) parts.push(variant.name);
  else parts.push('Auto');
  if (variant.bandwidth) {
    parts.push(`${(variant.bandwidth / 1_000_000).toFixed(2)} Mbps`);
  }
  if (variant.codecs) parts.push(variant.codecs.split(',')[0]);
  return parts.join(' · ');
}

export function audioTrackLabel(track) {
  const parts = [track.name || 'Audio'];
  if (track.language) parts.push(track.language);
  if (track.channels) parts.push(track.channels);
  if (track.default) parts.push('default');
  return parts.join(' · ');
}
