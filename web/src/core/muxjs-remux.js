import muxjs from 'mux.js';

const Transmuxer = muxjs.mp4.Transmuxer;

/**
 * Transmux MPEG-TS (or ADTS AAC) segments into separate fMP4 video/audio
 * streams. Using remux:false lets mux.js emit one track per data event, so
 * the caller can merge tracks with the fMP4 muxer or keep audio only.
 */
export async function transmuxTs(segments, { onProgress } = {}) {
  const transmuxer = new Transmuxer({
    remux: false,
    keepOriginalTimestamps: false
  });

  let videoInit = null;
  let audioInit = null;
  const videoFragments = [];
  const audioFragments = [];

  transmuxer.on('data', (event) => {
    const type = event.type;
    if (type !== 'video' && type !== 'audio') return;

    const init = event.initSegment;
    const data = event.data;
    if (type === 'video') {
      if (!videoInit && init?.byteLength) videoInit = new Uint8Array(init);
      if (data?.byteLength) videoFragments.push(new Uint8Array(data));
    } else {
      if (!audioInit && init?.byteLength) audioInit = new Uint8Array(init);
      if (data?.byteLength) audioFragments.push(new Uint8Array(data));
    }
  });

  for (let i = 0; i < segments.length; i += 1) {
    transmuxer.push(segments[i]);
    transmuxer.flush();
    onProgress?.(i + 1, segments.length);
    if (i % 8 === 7) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  return {
    video: videoInit && videoFragments.length
      ? { init: videoInit, fragments: videoFragments }
      : null,
    audio: audioInit && audioFragments.length
      ? { init: audioInit, fragments: audioFragments }
      : null
  };
}
