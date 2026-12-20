import { FORBIDDEN_FETCH_HEADERS } from '../config.js';

export function headerValue(headers, name) {
  if (!headers) return '';
  const lower = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && value) return String(value);
  }
  return '';
}

/**
 * Browsers refuse to let fetch() set Referer, Origin and User-Agent.
 * The extension's tab-scoped DNR rule sets those headers at the network layer.
 * This helper keeps only headers that fetch() is allowed to send.
 */
export function sanitizeFetchHeaders(headers) {
  const result = {};
  if (!headers || typeof headers !== 'object') return result;
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null || value === '') continue;
    const lower = String(name).toLowerCase();
    if (FORBIDDEN_FETCH_HEADERS.has(lower)) continue;
    if (lower.startsWith('sec-') || lower.startsWith('proxy-')) continue;
    result[name] = String(value);
  }
  return result;
}

export function capturedHeaderEntries(headers) {
  if (!headers || typeof headers !== 'object') return [];
  return Object.entries(headers).filter(([, value]) => Boolean(value));
}
