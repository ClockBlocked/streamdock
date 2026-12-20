export const MAX_THREADS = 16;
export const DEFAULT_THREADS = 8;
export const MAX_RETRIES = 3;
export const RETRY_BASE_DELAY_MS = 500;
export const SPEED_WINDOW_MS = 4000;
export const PROGRESS_INTERVAL_MS = 120;
export const MAX_STREAMS_PER_TAB = 60;

export const FORBIDDEN_FETCH_HEADERS = new Set([
  'accept-charset',
  'accept-encoding',
  'access-control-request-headers',
  'access-control-request-method',
  'connection',
  'content-length',
  'cookie',
  'cookie2',
  'date',
  'dnt',
  'expect',
  'host',
  'keep-alive',
  'origin',
  'referer',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'user-agent',
  'via'
]);
