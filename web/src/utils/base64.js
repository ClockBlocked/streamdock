export function decodeBase64Url(value) {
  const normalized = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function parseJobHash(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const encoded = params.get('job');
  if (!encoded) return null;
  try {
    const bytes = decodeBase64Url(encoded);
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    if (!payload || typeof payload.url !== 'string') return null;
    return payload;
  } catch {
    return null;
  }
}
