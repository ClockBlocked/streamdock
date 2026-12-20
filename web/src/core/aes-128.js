/**
 * AES-128-CBC helpers for HLS segments.
 * Web Crypto handles PKCS#7 padding: encrypt adds it, decrypt removes it.
 */

export function sequenceToIv(sequence) {
  const iv = new Uint8Array(16);
  let value = BigInt(Math.max(0, Math.trunc(Number(sequence) || 0)));
  for (let i = 15; i >= 0 && value > 0n; i -= 1) {
    iv[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return iv;
}

export function parseHexIv(value) {
  const hex = String(value || '').replace(/^0x/i, '').padStart(32, '0').slice(-32);
  if (!/^[0-9a-f]+$/i.test(hex)) throw new Error(`Invalid IV: ${value}`);
  const iv = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    iv[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return iv;
}

export async function importAesKey(keyBytes) {
  const bytes = keyBytes instanceof Uint8Array ? keyBytes : new Uint8Array(keyBytes);
  if (bytes.byteLength !== 16) {
    throw new Error(`AES-128 key must be 16 bytes, got ${bytes.byteLength}.`);
  }
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-CBC' }, false, ['decrypt']);
}

export async function decryptAes128CbcWithKey(key, ivBytes, data) {
  const iv = ivBytes instanceof Uint8Array ? ivBytes : new Uint8Array(ivBytes);
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (iv.byteLength !== 16) throw new Error('AES-128 IV must be 16 bytes.');
  if (bytes.byteLength === 0 || bytes.byteLength % 16 !== 0) {
    throw new Error(`Encrypted segment length is not a multiple of 16 bytes (${bytes.byteLength}).`);
  }
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, bytes);
  return new Uint8Array(decrypted);
}

export async function decryptAes128Cbc(keyBytes, ivBytes, data) {
  const key = await importAesKey(keyBytes);
  return decryptAes128CbcWithKey(key, ivBytes, data);
}
