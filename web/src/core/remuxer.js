import { transmuxTs } from './muxjs-remux.js';
import {
  buildInit,
  filterAndPatchFragment,
  isTransportStream,
  parseFmp4Fragments,
  parseFmp4Stream
} from './fmp4.js';
import { mimeForExtension } from '../utils/mime.js';

function detectContainer(stream) {
  if (stream.container === 'ts' || stream.container === 'fmp4') return stream.container;
  if ((stream.mapKeys || []).some(Boolean)) return 'fmp4';
  return isTransportStream(stream.segments[0]) ? 'ts' : 'fmp4';
}

/**
 * Convert downloaded HLS segments into one playable MP4/M4A.
 *
 * streams: [{
 *   role: 'video' | 'audio',
 *   segments: Uint8Array[],
 *   maps: Map<string, Uint8Array>,
 *   mapKeys: (string|null)[],
 *   container?: 'ts' | 'fmp4'
 * }]
 */
export async function remuxStreams({
  streams,
  extractAudio = false,
  durationSeconds = 0,
  onProgress = () => {}
}) {
  const totalSegments = streams.reduce((sum, stream) => sum + stream.segments.length, 0);
  let processed = 0;
  const report = () => {
    onProgress({ percent: totalSegments ? (processed / totalSegments) * 100 : 0 });
  };

  const fmp4Streams = [];

  for (const stream of streams) {
    if (!stream.segments.length) continue;
    const container = detectContainer(stream);
    const baseProcessed = processed;

    if (container === 'ts') {
      const result = await transmuxTs(stream.segments, {
        onProgress: (done) => {
          processed = baseProcessed + done;
          report();
        }
      });
      if (result.video) {
        fmp4Streams.push({
          ...parseFmp4Fragments(result.video.init, result.video.fragments),
          role: stream.role
        });
      }
      if (result.audio) {
        fmp4Streams.push({
          ...parseFmp4Fragments(result.audio.init, result.audio.fragments),
          role: stream.role
        });
      }
    } else {
      const result = parseFmp4Stream(stream.segments, stream.maps, stream.mapKeys);
      fmp4Streams.push({ ...result, role: stream.role });
      processed += stream.segments.length;
      report();
    }
  }

  if (!fmp4Streams.length) {
    throw new Error('No playable audio or video tracks were found in the downloaded segments.');
  }

  const hasSeparateAudioSource = streams.some((stream) => stream.role === 'audio')
    && streams.some((stream) => stream.role === 'video');

  const entries = [];
  for (const stream of fmp4Streams) {
    const parsed = stream.parsedInit;
    let keepTrackIds;

    if (extractAudio) {
      keepTrackIds = new Set(parsed.tracks.filter((track) => track.type === 'audio').map((track) => track.id));
    } else if (hasSeparateAudioSource) {
      const wantedType = stream.role === 'audio' ? 'audio' : 'video';
      keepTrackIds = new Set(parsed.tracks.filter((track) => track.type === wantedType).map((track) => track.id));
    } else {
      keepTrackIds = new Set(parsed.tracks.map((track) => track.id));
    }

    if (keepTrackIds.size) entries.push({ stream, keepTrackIds });
  }

  if (!entries.length) {
    throw new Error(
      extractAudio
        ? 'No audio track was found. This stream may be video-only or use an unsupported audio codec.'
        : 'No playable tracks were found in the downloaded segments.'
    );
  }

  const initResult = buildInit(
    entries.map((entry) => ({
      parsedInit: entry.stream.parsedInit,
      keepTrackIds: entry.keepTrackIds
    })),
    { durationSeconds }
  );

  const hasVideo = initResult.tracks.some((track) => track.type === 'video');
  const extension = extractAudio || !hasVideo ? 'm4a' : 'mp4';

  const ordered = [];
  let order = 0;
  for (const entry of entries) {
    for (const fragment of entry.stream.fragments) {
      ordered.push({
        entry,
        fragment,
        order: order++
      });
    }
  }

  ordered.sort((a, b) => {
    if (a.fragment.baseTimeSeconds !== b.fragment.baseTimeSeconds) {
      return a.fragment.baseTimeSeconds - b.fragment.baseTimeSeconds;
    }
    return a.order - b.order;
  });

  const outputFragments = [];
  let sequence = 1;
  for (const item of ordered) {
    const trackMap = initResult.trackMaps.get(item.entry.stream.parsedInit);
    const bytes = filterAndPatchFragment(item.fragment, {
      keepTrackIds: item.entry.keepTrackIds,
      trackMap,
      sequence
    });
    if (!bytes) continue;
    outputFragments.push(bytes);
    sequence += 1;
  }

  if (!outputFragments.length) {
    throw new Error('No media fragments remained after remuxing.');
  }

  const totalBytes = initResult.bytes.byteLength
    + outputFragments.reduce((sum, fragment) => sum + fragment.byteLength, 0);
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  output.set(initResult.bytes, offset);
  offset += initResult.bytes.byteLength;
  for (const fragment of outputFragments) {
    output.set(fragment, offset);
    offset += fragment.byteLength;
  }

  onProgress({ percent: 100 });
  return {
    data: output,
    extension,
    mime: mimeForExtension(extension)
  };
}
