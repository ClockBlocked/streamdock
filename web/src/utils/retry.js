import { MAX_RETRIES, RETRY_BASE_DELAY_MS } from '../config.js';
import { sanitizeFetchHeaders } from './headers.js';

export class HttpError extends Error {
  constructor(status, statusText, url) {
    super(`HTTP ${status}${statusText ? ` ${statusText}` : ''} for ${url}`);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
  }
}

export function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 20;
}

export async function fetchWithRetry(url, options = {}) {
  const {
    headers = {},
    range = null,
    retries = MAX_RETRIES,
    signal = null,
    method = 'GET',
    cache = 'no-store',
    credentials = 'same-origin'
  } = options;

  const requestHeaders = sanitizeFetchHeaders(headers);
  if (range) {
    requestHeaders.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
  }

  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const response = await fetch(url, {
        method,
        headers: requestHeaders,
        signal,
        cache,
        credentials
      });
      if (!response.ok) {
        const error = new HttpError(response.status, response.statusText, url);
        if (!isRetryableStatus(response.status) || attempt >= retries) throw error;
        lastError = error;
      } else {
        return response;
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (error instanceof HttpError && !isRetryableStatus(error.status)) throw error;
      lastError = error;
      if (attempt >= retries) throw error;
    }
    const delay = Math.min(8000, RETRY_BASE_DELAY_MS * 2 ** attempt) + Math.random() * 250;
    await sleep(delay);
  }
  throw lastError || new Error(`Request failed: ${url}`);
}

export async function fetchBuffer(url, options = {}) {
  const response = await fetchWithRetry(url, options);
  const buffer = await response.arrayBuffer();
  if (options.range && response.status === 200) {
    const start = options.range.offset;
    const end = start + options.range.length;
    return buffer.slice(start, Math.min(end, buffer.byteLength));
  }
  return buffer;
}

export async function fetchText(url, options = {}) {
  const response = await fetchWithRetry(url, options);
  return response.text();
}
