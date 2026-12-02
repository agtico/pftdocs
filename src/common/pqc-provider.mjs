// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Universal ESM Post-Quantum Cryptography Provider (Node.js + Browser/Rollup).
 *
 * Implements NIST FIPS 203 (ML-KEM-1024), NIST FIPS 204 (ML-DSA-87, pure mode
 * with explicit context), AES-256-GCM, SHA-384/SHA-512, HMAC-SHA-384,
 * HKDF-SHA-512, scrypt, PBKDF2-HMAC-SHA-512, X25519, and Ed25519 without
 * requiring Node-only built-in imports.
 */

import { gcm } from '@noble/ciphers/aes.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { pbkdf2, pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { scrypt as nobleScrypt, scryptAsync as nobleScryptAsync } from '@noble/hashes/scrypt.js';
import { sha384 as nobleSha384, sha512 as nobleSha512 } from '@noble/hashes/sha2.js';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';

export const ML_KEM_1024_PUBLIC_KEY_BYTES = 1568;
export const ML_KEM_1024_SECRET_KEY_BYTES = 3168;
export const ML_KEM_1024_CIPHERTEXT_BYTES = 1568;
export const ML_KEM_1024_SHARED_SECRET_BYTES = 32;
export const ML_KEM_1024_SEED_BYTES = 64;

export const ML_DSA_87_PUBLIC_KEY_BYTES = 2592;
export const ML_DSA_87_SECRET_KEY_BYTES = 4896;
export const ML_DSA_87_SIGNATURE_BYTES = 4627;
export const ML_DSA_87_SEED_BYTES = 32;

export const X25519_KEY_BYTES = 32;
export const ED25519_KEY_BYTES = 32;
export const ED25519_SIGNATURE_BYTES = 64;

export const AES_256_GCM_KEY_BYTES = 32;
export const AES_256_GCM_NONCE_BYTES = 12;
export const AES_256_GCM_TAG_BYTES = 16;

const MAX_RANDOM_CHUNK = 65536;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

const HEX_CHARS = '0123456789abcdef';
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const B64_LOOKUP = new Int16Array(128).fill(-1);
const B64URL_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < 64; i += 1) {
    B64_LOOKUP[B64_ALPHABET.charCodeAt(i)] = i;
    B64URL_LOOKUP[B64URL_ALPHABET.charCodeAt(i)] = i;
}

export function createPqcError(code, message) {
    const err = new Error(message || code);
    err.code = code;
    return err;
}

function assertBytes(value, label, expectedLen) {
    if (!(value instanceof Uint8Array)) {
        throw new TypeError(`${label} must be a Uint8Array`);
    }
    if (expectedLen !== undefined && value.length !== expectedLen) {
        throw new RangeError(`${label} must be ${expectedLen} bytes (got ${value.length})`);
    }
    return value;
}

function asPlainUint8Array(value) {
    // Normalize Node Buffer or Uint8Array view into a plain Uint8Array copy when needed
    return value.constructor === Uint8Array
        ? value
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

export function utf8ToBytes(str) {
    if (typeof str !== 'string') {
        throw new TypeError('utf8ToBytes expects a string');
    }
    return TEXT_ENCODER.encode(str);
}

export function bytesToUtf8(bytes) {
    assertBytes(bytes, 'bytes');
    return TEXT_DECODER.decode(bytes);
}

function normalizeContextBytes(ctx) {
    let ctxBytes;
    if (typeof ctx === 'string') {
        // Enforce pure ASCII per §3.3
        for (let i = 0; i < ctx.length; i += 1) {
            if (ctx.charCodeAt(i) > 0x7f) {
                throw new RangeError('ML-DSA-87 ctx string must be ASCII');
            }
        }
        ctxBytes = utf8ToBytes(ctx);
    } else if (ctx instanceof Uint8Array) {
        ctxBytes = ctx;
    } else {
        throw new TypeError('ML-DSA-87 ctx must be a non-empty ASCII string or Uint8Array');
    }
    if (ctxBytes.length < 1 || ctxBytes.length > 255) {
        throw new RangeError(`ML-DSA-87 ctx must be 1..255 bytes (got ${ctxBytes.length})`);
    }
    return ctxBytes;
}

export function randomBytes(len) {
    if (!Number.isInteger(len) || len < 0) {
        throw new RangeError('randomBytes length must be a non-negative integer');
    }
    const out = new Uint8Array(len);
    if (len === 0) {
        return out;
    }
    const cryptoApi = globalThis.crypto;
    if (!cryptoApi || typeof cryptoApi.getRandomValues !== 'function') {
        throw new Error('CSPRNG globalThis.crypto.getRandomValues is unavailable');
    }
    for (let offset = 0; offset < len; offset += MAX_RANDOM_CHUNK) {
        const end = Math.min(offset + MAX_RANDOM_CHUNK, len);
        cryptoApi.getRandomValues(out.subarray(offset, end));
    }
    return out;
}

export function constantTimeEqual(a, b) {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) {
        return false;
    }
    if (a.length !== b.length) {
        return false;
    }
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) {
        diff |= a[i] ^ b[i];
    }
    return diff === 0;
}

export function bytesToHex(bytes) {
    assertBytes(bytes, 'bytes');
    let out = '';
    for (let i = 0; i < bytes.length; i += 1) {
        const b = bytes[i];
        out += HEX_CHARS[(b >>> 4) & 0x0f] + HEX_CHARS[b & 0x0f];
    }
    return out;
}

function hexNibble(code) {
    if (code >= 0x30 && code <= 0x39) {
        return code - 0x30;
    }
    if (code >= 0x61 && code <= 0x66) {
        return code - 0x61 + 10;
    }
    if (code >= 0x41 && code <= 0x46) {
        return code - 0x41 + 10;
    }
    return -1;
}

export function hexToBytes(hex) {
    if (typeof hex !== 'string') {
        throw new TypeError('hexToBytes expects a string');
    }
    if (hex.length % 2 !== 0) {
        throw new RangeError('hex string must have even length');
    }
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) {
        const hi = hexNibble(hex.charCodeAt(i * 2));
        const lo = hexNibble(hex.charCodeAt(i * 2 + 1));
        if (hi < 0 || lo < 0) {
            throw new RangeError('invalid hex character');
        }
        out[i] = (hi << 4) | lo;
    }
    return out;
}

function encodeBase64Alphabet(bytes, alphabet, pad) {
    assertBytes(bytes, 'bytes');
    const len = bytes.length;
    if (len === 0) {
        return '';
    }
    let out = '';
    let i = 0;
    for (; i + 2 < len; i += 3) {
        const triple = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
        out += alphabet[(triple >>> 18) & 0x3f]
            + alphabet[(triple >>> 12) & 0x3f]
            + alphabet[(triple >>> 6) & 0x3f]
            + alphabet[triple & 0x3f];
    }
    const rem = len - i;
    if (rem === 1) {
        const v = bytes[i];
        out += alphabet[(v >>> 2) & 0x3f]
            + alphabet[(v << 4) & 0x3f]
            + (pad ? '==' : '');
    } else if (rem === 2) {
        const v = (bytes[i] << 8) | bytes[i + 1];
        out += alphabet[(v >>> 10) & 0x3f]
            + alphabet[(v >>> 4) & 0x3f]
            + alphabet[(v << 2) & 0x3f]
            + (pad ? '=' : '');
    }
    return out;
}

function decodeBase64Alphabet(str, lookup, requirePadding) {
    if (typeof str !== 'string') {
        throw new TypeError('base64 decode expects a string');
    }
    if (str.length === 0) {
        return new Uint8Array(0);
    }
    let cleanLen = str.length;
    let padCount = 0;
    if (requirePadding) {
        if (str.length % 4 !== 0) {
            throw new RangeError('invalid base64 length');
        }
        if (str.charCodeAt(cleanLen - 1) === 0x3d) {
            padCount += 1;
            cleanLen -= 1;
            if (str.charCodeAt(cleanLen - 1) === 0x3d) {
                padCount += 1;
                cleanLen -= 1;
            }
        }
    } else {
        if (str.indexOf('=') !== -1) {
            throw new RangeError('base64url must not contain padding');
        }
        const mod = cleanLen % 4;
        if (mod === 1) {
            throw new RangeError('invalid base64url length');
        }
        padCount = mod === 0 ? 0 : (4 - mod);
    }
    const outLen = Math.floor((cleanLen * 3) / 4);
    const out = new Uint8Array(outLen);
    let outPos = 0;
    let i = 0;
    const fullGroups = Math.floor(cleanLen / 4) * 4;
    for (; i < fullGroups; i += 4) {
        const c0 = str.charCodeAt(i);
        const c1 = str.charCodeAt(i + 1);
        const c2 = str.charCodeAt(i + 2);
        const c3 = str.charCodeAt(i + 3);
        const v0 = c0 < 128 ? lookup[c0] : -1;
        const v1 = c1 < 128 ? lookup[c1] : -1;
        const v2 = c2 < 128 ? lookup[c2] : -1;
        const v3 = c3 < 128 ? lookup[c3] : -1;
        if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
            throw new RangeError('invalid base64 character');
        }
        const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
        out[outPos] = (triple >>> 16) & 0xff;
        out[outPos + 1] = (triple >>> 8) & 0xff;
        out[outPos + 2] = triple & 0xff;
        outPos += 3;
    }
    const tail = cleanLen - fullGroups;
    if (tail === 2) {
        const c0 = str.charCodeAt(i);
        const c1 = str.charCodeAt(i + 1);
        const v0 = c0 < 128 ? lookup[c0] : -1;
        const v1 = c1 < 128 ? lookup[c1] : -1;
        if (v0 < 0 || v1 < 0 || (v1 & 0x0f) !== 0) {
            throw new RangeError('invalid base64 trailing group');
        }
        out[outPos] = (v0 << 2) | (v1 >>> 4);
    } else if (tail === 3) {
        const c0 = str.charCodeAt(i);
        const c1 = str.charCodeAt(i + 1);
        const c2 = str.charCodeAt(i + 2);
        const v0 = c0 < 128 ? lookup[c0] : -1;
        const v1 = c1 < 128 ? lookup[c1] : -1;
        const v2 = c2 < 128 ? lookup[c2] : -1;
        if (v0 < 0 || v1 < 0 || v2 < 0 || (v2 & 0x03) !== 0) {
            throw new RangeError('invalid base64 trailing group');
        }
        out[outPos] = (v0 << 2) | (v1 >>> 4);
        out[outPos + 1] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
    } else if (tail !== 0 || (requirePadding && padCount !== 0)) {
        throw new RangeError('invalid base64 encoding');
    }
    return out;
}

export function bytesToBase64(bytes) {
    return encodeBase64Alphabet(bytes, B64_ALPHABET, true);
}

export function base64ToBytes(b64) {
    return decodeBase64Alphabet(b64, B64_LOOKUP, true);
}

export function bytesToBase64Url(bytes) {
    return encodeBase64Alphabet(bytes, B64URL_ALPHABET, false);
}

export function base64UrlToBytes(b64u) {
    return decodeBase64Alphabet(b64u, B64URL_LOOKUP, false);
}

export function sha384(bytes) {
    assertBytes(bytes, 'bytes');
    return nobleSha384(asPlainUint8Array(bytes));
}

export function sha512(bytes) {
    assertBytes(bytes, 'bytes');
    return nobleSha512(asPlainUint8Array(bytes));
}

export function hmacSha384(key, data) {
    assertBytes(key, 'key');
    assertBytes(data, 'data');
    return hmac(nobleSha384, asPlainUint8Array(key), asPlainUint8Array(data));
}

export function hkdfSha512({ salt, ikm, info, len }) {
    assertBytes(ikm, 'ikm');
    if (!Number.isInteger(len) || len < 0 || len > 255 * 64) {
        throw new RangeError(`hkdfSha512 len must be 0..${255 * 64} (got ${len})`);
    }
    const saltBytes = salt === undefined ? undefined : assertBytes(salt, 'salt');
    const infoBytes = info === undefined ? undefined : assertBytes(info, 'info');
    return hkdf(
        nobleSha512,
        asPlainUint8Array(ikm),
        saltBytes ? asPlainUint8Array(saltBytes) : undefined,
        infoBytes ? asPlainUint8Array(infoBytes) : undefined,
        len
    );
}

function normalizeKdfBytes(input, label) {
    if (typeof input === 'string') {
        return utf8ToBytes(input);
    }
    return asPlainUint8Array(assertBytes(input, label));
}

export function scryptKdf({ password, salt, N, r, p, dkLen }) {
    const pwBytes = normalizeKdfBytes(password, 'password');
    const saltBytes = normalizeKdfBytes(salt, 'salt');
    return nobleScrypt(pwBytes, saltBytes, { N, r, p, dkLen });
}

export async function scryptKdfAsync({ password, salt, N, r, p, dkLen, asyncTick }) {
    const pwBytes = normalizeKdfBytes(password, 'password');
    const saltBytes = normalizeKdfBytes(salt, 'salt');
    const opts = asyncTick === undefined ? { N, r, p, dkLen } : { N, r, p, dkLen, asyncTick };
    return nobleScryptAsync(pwBytes, saltBytes, opts);
}

export function pbkdf2Sha512({ password, salt, iterations, dkLen }) {
    const pwBytes = normalizeKdfBytes(password, 'password');
    const saltBytes = normalizeKdfBytes(salt, 'salt');
    if (!Number.isInteger(iterations) || iterations < 1) {
        throw new RangeError('pbkdf2Sha512 iterations must be a positive integer');
    }
    if (!Number.isInteger(dkLen) || dkLen < 1) {
        throw new RangeError('pbkdf2Sha512 dkLen must be a positive integer');
    }
    return pbkdf2(nobleSha512, pwBytes, saltBytes, { c: iterations, dkLen });
}

export async function pbkdf2Sha512Async({ password, salt, iterations, dkLen }) {
    const pwBytes = normalizeKdfBytes(password, 'password');
    const saltBytes = normalizeKdfBytes(salt, 'salt');
    if (!Number.isInteger(iterations) || iterations < 1) {
        throw new RangeError('pbkdf2Sha512Async iterations must be a positive integer');
    }
    if (!Number.isInteger(dkLen) || dkLen < 1) {
        throw new RangeError('pbkdf2Sha512Async dkLen must be a positive integer');
    }
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (subtle && typeof subtle.importKey === 'function' && typeof subtle.deriveBits === 'function') {
        const baseKey = await subtle.importKey('raw', pwBytes, 'PBKDF2', false, ['deriveBits']);
        const bits = await subtle.deriveBits(
            { name: 'PBKDF2', hash: 'SHA-512', salt: saltBytes, iterations },
            baseKey,
            dkLen * 8
        );
        return new Uint8Array(bits);
    }
    return pbkdf2Async(nobleSha512, pwBytes, saltBytes, { c: iterations, dkLen });
}

export function aes256GcmEncrypt({ key, nonce, plaintext, aad }) {
    assertBytes(key, 'key', AES_256_GCM_KEY_BYTES);
    assertBytes(nonce, 'nonce', AES_256_GCM_NONCE_BYTES);
    assertBytes(plaintext, 'plaintext');
    const aadBytes = aad === undefined ? undefined : asPlainUint8Array(assertBytes(aad, 'aad'));
    return gcm(asPlainUint8Array(key), asPlainUint8Array(nonce), aadBytes)
        .encrypt(asPlainUint8Array(plaintext));
}

export function aes256GcmDecrypt({ key, nonce, ciphertext, aad }) {
    try {
        assertBytes(key, 'key', AES_256_GCM_KEY_BYTES);
        assertBytes(nonce, 'nonce', AES_256_GCM_NONCE_BYTES);
        assertBytes(ciphertext, 'ciphertext');
        if (ciphertext.length < AES_256_GCM_TAG_BYTES) {
            throw createPqcError('E_DECRYPT_FAILED');
        }
        const aadBytes = aad === undefined ? undefined : asPlainUint8Array(assertBytes(aad, 'aad'));
        return gcm(asPlainUint8Array(key), asPlainUint8Array(nonce), aadBytes)
            .decrypt(asPlainUint8Array(ciphertext));
    } catch (_) {
        throw createPqcError('E_DECRYPT_FAILED');
    }
}

export function mlKem1024KeyGen(seed64) {
    if (seed64 !== undefined) {
        assertBytes(seed64, 'seed64', ML_KEM_1024_SEED_BYTES);
        return ml_kem1024.keygen(asPlainUint8Array(seed64));
    }
    return ml_kem1024.keygen();
}

export function mlKem1024Encaps(publicKey, msgRand32) {
    assertBytes(publicKey, 'publicKey', ML_KEM_1024_PUBLIC_KEY_BYTES);
    const enc = msgRand32 === undefined
        ? ml_kem1024.encapsulate(asPlainUint8Array(publicKey))
        : ml_kem1024.encapsulate(
            asPlainUint8Array(publicKey),
            asPlainUint8Array(assertBytes(msgRand32, 'msgRand32', 32))
        );
    const result = {
        ciphertext: enc.cipherText,
        sharedSecret: enc.sharedSecret,
    };
    Object.defineProperty(result, 'cipherText', {
        enumerable: false,
        get() {
            return enc.cipherText;
        },
    });
    return result;
}

export function mlKem1024Decaps(ciphertext, secretKey) {
    assertBytes(ciphertext, 'ciphertext', ML_KEM_1024_CIPHERTEXT_BYTES);
    assertBytes(secretKey, 'secretKey', ML_KEM_1024_SECRET_KEY_BYTES);
    return ml_kem1024.decapsulate(asPlainUint8Array(ciphertext), asPlainUint8Array(secretKey));
}

export function mlDsa87KeyGen(seed32) {
    if (seed32 !== undefined) {
        assertBytes(seed32, 'seed32', ML_DSA_87_SEED_BYTES);
        return ml_dsa87.keygen(asPlainUint8Array(seed32));
    }
    return ml_dsa87.keygen();
}

export function mlDsa87Sign({ secretKey, message, ctx, extraEntropy }) {
    assertBytes(secretKey, 'secretKey', ML_DSA_87_SECRET_KEY_BYTES);
    assertBytes(message, 'message');
    const ctxBytes = normalizeContextBytes(ctx);
    const opts = { context: ctxBytes };
    if (extraEntropy !== undefined) {
        opts.extraEntropy = asPlainUint8Array(assertBytes(extraEntropy, 'extraEntropy', 32));
    }
    return ml_dsa87.sign(asPlainUint8Array(message), asPlainUint8Array(secretKey), opts);
}

export function mlDsa87Verify({ publicKey, message, signature, ctx }) {
    const ctxBytes = normalizeContextBytes(ctx);
    if (!(publicKey instanceof Uint8Array) || publicKey.length !== ML_DSA_87_PUBLIC_KEY_BYTES) {
        return false;
    }
    if (!(signature instanceof Uint8Array) || signature.length !== ML_DSA_87_SIGNATURE_BYTES) {
        return false;
    }
    if (!(message instanceof Uint8Array)) {
        return false;
    }
    try {
        return ml_dsa87.verify(
            asPlainUint8Array(signature),
            asPlainUint8Array(message),
            asPlainUint8Array(publicKey),
            { context: ctxBytes }
        );
    } catch (_) {
        return false;
    }
}

export function x25519KeyGen(seed32) {
    if (seed32 !== undefined) {
        assertBytes(seed32, 'seed32', X25519_KEY_BYTES);
        const secretKey = seed32.slice();
        const publicKey = x25519.getPublicKey(secretKey);
        return { publicKey, secretKey };
    }
    return x25519.keygen();
}

export function x25519SharedSecret(secretKey, publicKey) {
    assertBytes(secretKey, 'secretKey', X25519_KEY_BYTES);
    assertBytes(publicKey, 'publicKey', X25519_KEY_BYTES);
    let shared;
    try {
        shared = x25519.getSharedSecret(asPlainUint8Array(secretKey), asPlainUint8Array(publicKey));
    } catch (_) {
        throw createPqcError('E_X25519_LOW_ORDER', 'X25519 rejected low-order or invalid public key');
    }
    // RFC 7748 §6.1: constant-time check rejecting all-zero shared secret
    let acc = 0;
    for (let i = 0; i < shared.length; i += 1) {
        acc |= shared[i];
    }
    if (acc === 0) {
        throw createPqcError('E_X25519_LOW_ORDER', 'X25519 derived all-zero shared secret');
    }
    return shared;
}

export function ed25519KeyGen(seed32) {
    if (seed32 !== undefined) {
        assertBytes(seed32, 'seed32', ED25519_KEY_BYTES);
        const secretKey = seed32.slice();
        const publicKey = ed25519.getPublicKey(secretKey);
        return { publicKey, secretKey };
    }
    return ed25519.keygen();
}

export function ed25519Sign(secretKey, message) {
    assertBytes(secretKey, 'secretKey', ED25519_KEY_BYTES);
    assertBytes(message, 'message');
    return ed25519.sign(asPlainUint8Array(message), asPlainUint8Array(secretKey));
}

export function ed25519Verify(publicKey, message, signature) {
    if (!(publicKey instanceof Uint8Array) || publicKey.length !== ED25519_KEY_BYTES) {
        return false;
    }
    if (!(signature instanceof Uint8Array) || signature.length !== ED25519_SIGNATURE_BYTES) {
        return false;
    }
    if (!(message instanceof Uint8Array)) {
        return false;
    }
    try {
        return ed25519.verify(
            asPlainUint8Array(signature),
            asPlainUint8Array(message),
            asPlainUint8Array(publicKey)
        );
    } catch (_) {
        return false;
    }
}

export function getProviderCapabilities() {
    const isNode = typeof process !== 'undefined' && Boolean(process.versions && process.versions.node);
    return {
        runtime: isNode ? `node-${process.versions.node}` : 'browser',
        mlKemBackend: '@noble/post-quantum',
        mlDsaBackend: '@noble/post-quantum',
        aeadBackend: '@noble/ciphers',
        subtleAvailable: Boolean(globalThis.crypto && globalThis.crypto.subtle),
    };
}

// Spec §7.1 convenience aliases
export const aeadEncrypt = aes256GcmEncrypt;
export const aeadDecrypt = aes256GcmDecrypt;
export const scrypt = scryptKdf;
