import { decryptAes128CbcWithKey, importAesKey } from '../core/aes-128.js';

const keyCache = new Map();

function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function readResponse(response, message) {
  const total = Number(response.headers.get('content-length')) || 0;
  let downloadedBytes = 0;
  let bytes;

  if (response.body) {
    const reader = response.body.getReader();
    const chunks = [];
    let lastPost = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      chunks.push(value);
      downloadedBytes += value.byteLength;
      const now = performance.now();
      if (now - lastPost >= 100 || (total > 0 && downloadedBytes >= total)) {
        lastPost = now;
        self.postMessage({
          type: 'progress',
          id: message.id,
          loaded: downloadedBytes,
          total
        });
      }
    }
    bytes = concatChunks(chunks, downloadedBytes);
  } else {
    const buffer = await response.arrayBuffer();
    bytes = new Uint8Array(buffer);
    downloadedBytes = bytes.byteLength;
  }

  if (message.range && response.status === 200) {
    const start = message.range.offset;
    const end = start + message.range.length;
    bytes = bytes.slice(start, Math.min(end, bytes.byteLength));
  }

  return { bytes, downloadedBytes };
}

async function fetchSegment(message) {
  const headers = new Headers(message.headers || {});
  if (message.range) {
    headers.set('Range', `bytes=${message.range.offset}-${message.range.offset + message.range.length - 1}`);
  }

  const retries = Number.isFinite(message.retries) ? message.retries : 3;
  let lastError = null;
  let result = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(message.url, {
        method: 'GET',
        headers,
        cache: 'no-store',
        credentials: 'same-origin'
      });

      if (!response.ok) {
        const error = new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim());
        error.status = response.status;
        if (!isRetryableStatus(response.status) || attempt >= retries) throw error;
        lastError = error;
      } else {
        result = await readResponse(response, message);
        break;
      }
    } catch (error) {
      lastError = error;
      if (error.status && !isRetryableStatus(error.status)) throw error;
      if (attempt >= retries) throw error;
    }

    const delay = Math.min(8000, 500 * 2 ** attempt) + Math.random() * 250;
    await sleep(delay);
  }

  if (!result) throw lastError || new Error('Segment fetch failed.');

  let bytes = result.bytes;
  if (message.keyBytes && message.ivBytes) {
    let key = keyCache.get(message.keyId);
    if (!key) {
      key = await importAesKey(message.keyBytes);
      keyCache.set(message.keyId, key);
    }
    bytes = await decryptAes128CbcWithKey(key, message.ivBytes, bytes);
  }

  return {
    buffer: bytes.buffer,
    downloadedBytes: result.downloadedBytes
  };
}

self.onmessage = async (event) => {
  const message = event.data;
  if (!message || message.type !== 'fetch') return;
  try {
    const result = await fetchSegment(message);
    self.postMessage(
      {
        type: 'done',
        id: message.id,
        buffer: result.buffer,
        downloadedBytes: result.downloadedBytes
      },
      [result.buffer]
    );
  } catch (error) {
    self.postMessage({
      type: 'error',
      id: message.id,
      message: error?.message || 'Segment download failed.',
      status: error?.status || null
    });
  }
};
