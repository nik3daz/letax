import { argon2id } from 'hash-wasm';

export interface EncryptedBlob {
  ivHex: string;
  ctBase64: string;
}

export class VaultAuthError extends Error {
  constructor(message = 'Invalid vault passphrase or corrupted ciphertext') {
    super(message);
    this.name = 'VaultAuthError';
  }
}

export function randomSaltHex(byteLen = 16): string {
  const b = new Uint8Array(byteLen);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Derive a non-extractable 256-bit WebCrypto AES-GCM key from a passphrase + salt using Argon2id.
 */
export async function deriveVaultKey(
  passphrase: string,
  saltHex: string,
  memorySize = 16384,
): Promise<CryptoKey> {
  if (!passphrase) {
    throw new VaultAuthError('Passphrase must not be empty');
  }
  const saltBytes = hexToBytes(saltHex);
  const keyBytes = await argon2id({
    password: passphrase,
    salt: saltBytes,
    iterations: 2,
    parallelism: 1,
    memorySize,
    hashLength: 32,
    outputType: 'binary',
  });

  try {
    return await crypto.subtle.importKey(
      'raw',
      keyBytes as BufferSource,
      { name: 'AES-GCM', length: 256 },
      false, // non-extractable session CryptoKey
      ['encrypt', 'decrypt'],
    );
  } finally {
    keyBytes.fill(0);
  }
}

export async function encryptJson(key: CryptoKey, value: unknown): Promise<EncryptedBlob> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const plainBytes = new TextEncoder().encode(JSON.stringify(value));
  const ctBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, plainBytes as BufferSource);
  return {
    ivHex: bytesToHex(iv),
    ctBase64: bytesToBase64(new Uint8Array(ctBuf)),
  };
}

export async function decryptJson<T>(key: CryptoKey, blob: EncryptedBlob): Promise<T> {
  try {
    const iv = hexToBytes(blob.ivHex);
    const ct = base64ToBytes(blob.ctBase64);
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, ct as BufferSource);
    const json = new TextDecoder().decode(plainBuf);
    return JSON.parse(json) as T;
  } catch {
    throw new VaultAuthError();
  }
}
