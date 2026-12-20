/**
 * Minimal ISO BMFF / fragmented MP4 helpers.
 *
 * mux.js produces fMP4 for TS segments. HLS fMP4 segments already contain
 * fMP4. This module parses init/media fragments, remaps track IDs, merges
 * separate audio/video tracks and filters a muxed fMP4 down to audio.
 */

const MP4_BOX_TYPES = new Set([
  'ftyp', 'moov', 'moof', 'mdat', 'styp', 'sidx', 'free', 'skip', 'emsg', 'prft', 'uuid'
]);

function fourcc(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function viewOf(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function readBoxes(bytes, start = 0, end = bytes.length) {
  const view = viewOf(bytes);
  const boxes = [];
  let offset = start;

  while (offset + 8 <= end) {
    let size = view.getUint32(offset);
    const type = fourcc(bytes, offset + 4);
    let headerSize = 8;

    if (size === 1) {
      if (offset + 16 > end) throw new Error(`Truncated 64-bit MP4 box: ${type}`);
      size = Number(view.getBigUint64(offset + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }

    if (type === 'uuid') headerSize += 16;
    if (size < headerSize || offset + size > end) {
      throw new Error(`Invalid MP4 box ${type} at byte ${offset} (size ${size}).`);
    }

    boxes.push({
      type,
      start: offset,
      size,
      headerSize,
      contentStart: offset + headerSize,
      contentEnd: offset + size
    });
    offset += size;
  }

  return boxes;
}

function boxBytes(bytes, box) {
  return bytes.slice(box.start, box.start + box.size);
}

function makeBox(type, payload) {
  const body = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const out = new Uint8Array(8 + body.byteLength);
  const view = viewOf(out);
  view.setUint32(0, out.byteLength);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function concatBytes(parts) {
  const arrays = parts.filter((part) => part && part.byteLength);
  const total = arrays.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of arrays) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function makeFtyp() {
  const payload = new Uint8Array(24);
  const view = viewOf(payload);
  payload.set([0x69, 0x73, 0x6f, 0x6d], 0); // isom
  view.setUint32(4, 512);
  payload.set([0x69, 0x73, 0x6f, 0x6d], 8);
  payload.set([0x69, 0x73, 0x6f, 0x32], 12);
  payload.set([0x61, 0x76, 0x63, 0x31], 16);
  payload.set([0x6d, 0x70, 0x34, 0x31], 20);
  return makeBox('ftyp', payload);
}

function parseTkhdTrackId(bytes, box) {
  const view = viewOf(bytes);
  const version = bytes[box.contentStart];
  const offset = box.contentStart + (version === 1 ? 20 : 12);
  return { offset, value: view.getUint32(offset) };
}

function parseTrexTrackId(bytes, box) {
  const view = viewOf(bytes);
  const offset = box.contentStart + 4;
  return { offset, value: view.getUint32(offset) };
}

function parseMdhdTimescale(bytes, box) {
  const view = viewOf(bytes);
  const version = bytes[box.contentStart];
  const offset = box.contentStart + (version === 1 ? 20 : 12);
  return view.getUint32(offset) || 90000;
}

function parseHdlrType(bytes, box) {
  return fourcc(bytes, box.contentStart + 8);
}

function parseMvhd(bytes, box) {
  const view = viewOf(bytes);
  const version = bytes[box.contentStart];
  const timescaleOffset = box.contentStart + (version === 1 ? 20 : 12);
  const durationOffset = box.contentStart + (version === 1 ? 24 : 16);
  const nextTrackOffset = box.contentStart + (version === 1 ? 108 : 96);
  return {
    version,
    timescale: view.getUint32(timescaleOffset),
    duration: version === 1 ? Number(view.getBigUint64(durationOffset)) : view.getUint32(durationOffset),
    nextTrackId: view.getUint32(nextTrackOffset),
    timescaleOffset,
    durationOffset,
    nextTrackOffset
  };
}

export function parseInit(initBytes) {
  const bytes = initBytes instanceof Uint8Array ? initBytes : new Uint8Array(initBytes);
  const top = readBoxes(bytes);
  const ftyp = top.find((box) => box.type === 'ftyp') || null;
  const moov = top.find((box) => box.type === 'moov');
  if (!moov) throw new Error('MP4 init segment has no moov box.');

  const moovChildren = readBoxes(bytes, moov.contentStart, moov.contentEnd);
  const mvhd = moovChildren.find((box) => box.type === 'mvhd') || null;
  const mvex = moovChildren.find((box) => box.type === 'mvex') || null;

  const trexByTrackId = new Map();
  if (mvex) {
    const mvexChildren = readBoxes(bytes, mvex.contentStart, mvex.contentEnd);
    for (const trex of mvexChildren.filter((box) => box.type === 'trex')) {
      const parsed = parseTrexTrackId(bytes, trex);
      trexByTrackId.set(parsed.value, { box: trex, trackIdOffset: parsed.offset, trackId: parsed.value });
    }
  }

  const tracks = [];
  for (const trak of moovChildren.filter((box) => box.type === 'trak')) {
    const trakChildren = readBoxes(bytes, trak.contentStart, trak.contentEnd);
    const tkhd = trakChildren.find((box) => box.type === 'tkhd');
    const mdia = trakChildren.find((box) => box.type === 'mdia');
    if (!tkhd || !mdia) continue;

    const parsedTkhd = parseTkhdTrackId(bytes, tkhd);
    const mdiaChildren = readBoxes(bytes, mdia.contentStart, mdia.contentEnd);
    const mdhd = mdiaChildren.find((box) => box.type === 'mdhd');
    const hdlr = mdiaChildren.find((box) => box.type === 'hdlr');
    const handler = hdlr ? parseHdlrType(bytes, hdlr) : '';
    const type = handler === 'soun' ? 'audio' : handler === 'vide' ? 'video' : handler;

    tracks.push({
      id: parsedTkhd.value,
      type,
      handler,
      timescale: mdhd ? parseMdhdTimescale(bytes, mdhd) : 90000,
      trakBox: trak,
      trackIdOffset: parsedTkhd.offset,
      trex: trexByTrackId.get(parsedTkhd.value) || null
    });
  }

  if (!tracks.length) throw new Error('MP4 init segment has no tracks.');

  return {
    bytes,
    ftyp,
    moov,
    moovChildren,
    mvhd,
    mvex,
    tracks,
    trackById: new Map(tracks.map((track) => [track.id, track]))
  };
}

function patchTrakTrackId(bytes, track, newId) {
  const out = boxBytes(bytes, track.trakBox);
  const relative = track.trackIdOffset - track.trakBox.start;
  viewOf(out).setUint32(relative, newId);
  return out;
}

function patchTrexTrackId(bytes, trex, newId) {
  const out = boxBytes(bytes, trex.box);
  const relative = trex.trackIdOffset - trex.box.start;
  viewOf(out).setUint32(relative, newId);
  return out;
}

function patchMvhd(bytes, mvhdBox, { durationSeconds, nextTrackId }) {
  const out = boxBytes(bytes, mvhdBox);
  const view = viewOf(out);
  const parsed = parseMvhd(out, { ...mvhdBox, start: 0, contentStart: mvhdBox.headerSize });
  const relativeDuration = parsed.durationOffset;
  const relativeNextTrack = parsed.nextTrackOffset;

  if (Number.isFinite(durationSeconds) && durationSeconds > 0 && parsed.timescale > 0) {
    const ticks = Math.round(durationSeconds * parsed.timescale);
    if (parsed.version === 1) {
      view.setBigUint64(relativeDuration, BigInt(Math.max(0, ticks)));
    } else {
      view.setUint32(relativeDuration, Math.min(0xffffffff, Math.max(0, ticks)));
    }
  }
  view.setUint32(relativeNextTrack, nextTrackId);
  return out;
}

/**
 * Build one init segment from one or more parsed init segments.
 * entries: [{ parsedInit, keepTrackIds?: Set<number> }]
 */
export function buildInit(entries, options = {}) {
  const { durationSeconds = 0 } = options;
  const selected = [];

  for (const entry of entries) {
    const keep = entry.keepTrackIds || new Set(entry.parsedInit.tracks.map((track) => track.id));
    const tracks = entry.parsedInit.tracks.filter((track) => keep.has(track.id));
    if (tracks.length) selected.push({ parsedInit: entry.parsedInit, tracks });
  }

  if (!selected.length) throw new Error('No MP4 tracks selected for output.');

  const first = selected[0].parsedInit;
  const ftypSource = selected.find((entry) => entry.parsedInit.ftyp)?.parsedInit;
  const ftyp = ftypSource ? boxBytes(ftypSource.bytes, ftypSource.ftyp) : makeFtyp();

  const mvhdSource = selected.find((entry) => entry.parsedInit.mvhd)?.parsedInit;
  if (!mvhdSource) throw new Error('MP4 init segment has no mvhd box.');

  let nextTrackId = 1;
  const trakBoxes = [];
  const trexBoxes = [];
  const trackMaps = new Map();
  const trackInfo = [];

  for (const entry of selected) {
    const map = new Map();
    for (const track of entry.tracks) {
      const newId = nextTrackId;
      nextTrackId += 1;
      map.set(track.id, newId);
      trakBoxes.push(patchTrakTrackId(entry.parsedInit.bytes, track, newId));
      if (!track.trex) {
        throw new Error(`MP4 track ${track.id} has no trex entry in mvex.`);
      }
      trexBoxes.push(patchTrexTrackId(entry.parsedInit.bytes, track.trex, newId));
      trackInfo.push({ oldId: track.id, newId, type: track.type, timescale: track.timescale });
    }
    trackMaps.set(entry.parsedInit, map);
  }

  const mvhd = patchMvhd(mvhdSource.bytes, mvhdSource.mvhd, {
    durationSeconds,
    nextTrackId
  });
  const mvex = makeBox('mvex', concatBytes(trexBoxes));

  const children = [];
  let insertedMvhd = false;
  let insertedTraks = false;
  let insertedMvex = false;

  for (const child of first.moovChildren) {
    if (child.type === 'mvhd') {
      if (!insertedMvhd) {
        children.push(mvhd);
        insertedMvhd = true;
      }
    } else if (child.type === 'trak') {
      if (!insertedTraks) {
        children.push(...trakBoxes);
        insertedTraks = true;
      }
    } else if (child.type === 'mvex') {
      if (!insertedMvex) {
        children.push(mvex);
        insertedMvex = true;
      }
    } else {
      children.push(boxBytes(first.bytes, child));
    }
  }

  if (!insertedMvhd) children.unshift(mvhd);
  if (!insertedTraks) children.push(...trakBoxes);
  if (!insertedMvex) children.push(mvex);

  const moov = makeBox('moov', concatBytes(children));
  return {
    bytes: concatBytes([ftyp, moov]),
    trackMaps,
    tracks: trackInfo
  };
}

function parseFragmentMeta(bytes, parsedInit) {
  const top = readBoxes(bytes);
  const moof = top.find((box) => box.type === 'moof');
  if (!moof) throw new Error('MP4 fragment has no moof box.');

  const children = readBoxes(bytes, moof.contentStart, moof.contentEnd);
  const trafs = children.filter((box) => box.type === 'traf');
  const view = viewOf(bytes);
  const trackIds = [];
  let minTime = Infinity;

  for (const traf of trafs) {
    const trafChildren = readBoxes(bytes, traf.contentStart, traf.contentEnd);
    const tfhd = trafChildren.find((box) => box.type === 'tfhd');
    if (!tfhd) throw new Error('MP4 traf has no tfhd box.');
    const trackId = view.getUint32(tfhd.contentStart + 4);
    const tfdt = trafChildren.find((box) => box.type === 'tfdt');
    let baseDecodeTime = 0;
    if (tfdt) {
      const version = bytes[tfdt.contentStart];
      baseDecodeTime = version === 1
        ? Number(view.getBigUint64(tfdt.contentStart + 4))
        : view.getUint32(tfdt.contentStart + 4);
    }
    const timescale = parsedInit.trackById.get(trackId)?.timescale || 90000;
    minTime = Math.min(minTime, baseDecodeTime / timescale);
    trackIds.push(trackId);
  }

  return {
    trackIds,
    baseTimeSeconds: Number.isFinite(minTime) ? minTime : 0
  };
}

export function parseFmp4Fragments(init, segments) {
  const parsedInit = parseInit(init);
  const fragments = [];

  for (const segment of segments) {
    const boxes = readBoxes(segment);
    const moofs = boxes.filter((box) => box.type === 'moof');
    for (let i = 0; i < moofs.length; i += 1) {
      const moof = moofs[i];
      const next = moofs[i + 1];
      const end = next ? next.start : segment.length;
      const bytes = segment.slice(moof.start, end);
      const meta = parseFragmentMeta(bytes, parsedInit);
      fragments.push({ bytes, ...meta });
    }
  }

  if (!fragments.length) throw new Error('fMP4 stream has no moof/mdat fragments.');

  return { init, parsedInit, fragments };
}

export function parseFmp4Stream(segments, maps, mapKeys) {
  const uniqueMapKeys = [...new Set((mapKeys || []).filter(Boolean))];
  if (uniqueMapKeys.length > 1) {
    throw new Error('Multiple EXT-X-MAP init sections in one stream are not supported.');
  }

  let init = null;
  if (uniqueMapKeys.length === 1) {
    init = maps.get(uniqueMapKeys[0]) || null;
    if (!init) throw new Error('EXT-X-MAP init segment was not downloaded.');
  }

  if (!init) {
    for (const segment of segments) {
      const boxes = readBoxes(segment);
      const hasInit = boxes.some((box) => box.type === 'ftyp' || box.type === 'moov');
      if (!hasInit) continue;
      const firstMoof = boxes.find((box) => box.type === 'moof');
      init = segment.slice(0, firstMoof ? firstMoof.start : segment.length);
      break;
    }
  }

  if (!init) throw new Error('fMP4 stream has no init segment (EXT-X-MAP or ftyp/moov).');

  return parseFmp4Fragments(init, segments);
}

function patchMfhd(bytes, mfhd, sequence) {
  const out = boxBytes(bytes, mfhd);
  const relative = mfhd.contentStart + 4 - mfhd.start;
  viewOf(out).setUint32(relative, sequence);
  return out;
}

function patchTraf(bytes, traf, newTrackId, removedBytes) {
  const out = bytes.slice(traf.start, traf.start + traf.size);
  const view = viewOf(out);
  const trafChildren = readBoxes(bytes, traf.contentStart, traf.contentEnd);

  for (const child of trafChildren) {
    if (child.type === 'tfhd') {
      const relative = child.contentStart + 4 - traf.start;
      view.setUint32(relative, newTrackId);
    } else if (child.type === 'trun' && removedBytes !== 0) {
      const flags = viewOf(bytes).getUint32(child.contentStart) & 0xffffff;
      if (!(flags & 0x1)) {
        throw new Error('Cannot filter this fMP4: trun has no data-offset field.');
      }
      const relative = child.contentStart + 8 - traf.start;
      const oldOffset = view.getInt32(relative);
      view.setInt32(relative, oldOffset - removedBytes);
    }
  }

  return out;
}

export function patchFragment(bytes, { trackMap, sequence }) {
  const out = bytes.slice();
  const top = readBoxes(out);
  const moof = top.find((box) => box.type === 'moof');
  if (!moof) throw new Error('MP4 fragment has no moof box.');

  const children = readBoxes(out, moof.contentStart, moof.contentEnd);
  const mfhd = children.find((box) => box.type === 'mfhd');
  if (!mfhd) throw new Error('MP4 moof has no mfhd box.');
  const view = viewOf(out);
  view.setUint32(mfhd.contentStart + 4, sequence);

  for (const traf of children.filter((box) => box.type === 'traf')) {
    const trafChildren = readBoxes(out, traf.contentStart, traf.contentEnd);
    const tfhd = trafChildren.find((box) => box.type === 'tfhd');
    if (!tfhd) throw new Error('MP4 traf has no tfhd box.');
    const oldId = view.getUint32(tfhd.contentStart + 4);
    const newId = trackMap.get(oldId);
    if (newId === undefined) throw new Error(`No output track mapping for MP4 track ${oldId}.`);
    view.setUint32(tfhd.contentStart + 4, newId);
  }

  return out;
}

/**
 * Keep only selected tracks in a fragment, remap track IDs, renumber mfhd,
 * and adjust trun data offsets when a traf is removed from a muxed moof.
 */
export function filterAndPatchFragment(fragment, { keepTrackIds, trackMap, sequence }) {
  const bytes = fragment.bytes || fragment;
  const top = readBoxes(bytes);
  const moof = top.find((box) => box.type === 'moof');
  if (!moof) throw new Error('MP4 fragment has no moof box.');

  const children = readBoxes(bytes, moof.contentStart, moof.contentEnd);
  const mfhd = children.find((box) => box.type === 'mfhd');
  if (!mfhd) throw new Error('MP4 moof has no mfhd box.');
  const trafs = children.filter((box) => box.type === 'traf');
  const view = viewOf(bytes);

  const kept = [];
  for (const traf of trafs) {
    const trafChildren = readBoxes(bytes, traf.contentStart, traf.contentEnd);
    const tfhd = trafChildren.find((box) => box.type === 'tfhd');
    if (!tfhd) throw new Error('MP4 traf has no tfhd box.');
    const trackId = view.getUint32(tfhd.contentStart + 4);
    if (keepTrackIds.has(trackId)) kept.push({ traf, trackId });
  }

  if (!kept.length) return null;
  if (kept.length === trafs.length) {
    return patchFragment(bytes, { trackMap, sequence });
  }

  const oldMoofSize = moof.size;
  const newMoofSize = 8 + mfhd.size + kept.reduce((sum, item) => sum + item.traf.size, 0);
  const removedBytes = oldMoofSize - newMoofSize;

  const mfhdBytes = patchMfhd(bytes, mfhd, sequence);
  const trafBytes = kept.map(({ traf, trackId }) => {
    const newId = trackMap.get(trackId);
    if (newId === undefined) throw new Error(`No output track mapping for MP4 track ${trackId}.`);
    return patchTraf(bytes, traf, newId, removedBytes);
  });

  const newMoof = makeBox('moof', concatBytes([mfhdBytes, ...trafBytes]));
  const tail = bytes.slice(moof.start + moof.size);
  return concatBytes([newMoof, tail]);
}

export function looksLikeMp4(bytes) {
  if (!bytes || bytes.byteLength < 8) return false;
  try {
    const type = fourcc(bytes, 4);
    return MP4_BOX_TYPES.has(type);
  } catch {
    return false;
  }
}

export function isTransportStream(bytes) {
  if (!bytes || bytes.byteLength < 189) return false;
  return bytes[0] === 0x47 && bytes[188] === 0x47;
}

export function isAdtsAudio(bytes) {
  if (!bytes || bytes.byteLength < 7) return false;
  let offset = 0;
  if (bytes.byteLength >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    offset = 10
      + (((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f));
  }
  if (bytes.byteLength < offset + 2) return false;
  return (bytes[offset] & 0xff) === 0xff
    && (bytes[offset + 1] & 0xf0) === 0xf0
    && (bytes[offset + 1] & 0x16) === 0x10;
}

export function concatUint8Arrays(parts) {
  return concatBytes(parts);
}
