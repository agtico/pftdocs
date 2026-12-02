// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Post-Quantum CryptPad Wire Contracts & Envelopes (LPB-v1).
 *
 * Implements QUANTUM_RESISTANT_CRYPTPAD_SPEC.md:
 *   - §1.2 Suite IDs & cross-profile anti-downgrade rules
 *   - §3.1 LPB-v1 binary framing & RFC 8785 JCS canonical JSON
 *   - §3.2 Canonical Public Key Bundle (4,236 B hybrid) & SHA-384 keyId
 *   - §3.3 Hybrid (4,695 B) & Strict (4,631 B) detached signatures
 *   - §4.1.1 Subkeyed AES-256-GCM AEAD frame (51 B overhead)
 *   - §4.1.2 Plaintext-header chunked file encryption (34 B header)
 *   - §4.3.1 Transcript-bound Hybrid/Strict KEM combiner
 *   - §4.3.2 Inner authenticated mailbox envelope (6,329 B hybrid overhead)
 *           and store-and-forward replay / age validation
 */

import {
    AES_256_GCM_KEY_BYTES,
    ED25519_KEY_BYTES,
    ED25519_SIGNATURE_BYTES,
    ML_DSA_87_PUBLIC_KEY_BYTES,
    ML_DSA_87_SIGNATURE_BYTES,
    ML_KEM_1024_CIPHERTEXT_BYTES,
    ML_KEM_1024_PUBLIC_KEY_BYTES,
    ML_KEM_1024_SHARED_SECRET_BYTES,
    X25519_KEY_BYTES,
    aes256GcmDecrypt,
    aes256GcmEncrypt,
    base64ToBytes,
    bytesToBase64,
    bytesToBase64Url,
    bytesToUtf8,
    constantTimeEqual,
    createPqcError,
    ed25519Sign,
    ed25519Verify,
    hkdfSha512,
    mlDsa87Sign,
    mlDsa87Verify,
    mlKem1024Decaps,
    mlKem1024Encaps,
    randomBytes,
    sha384,
    sha512,
    utf8ToBytes,
    x25519KeyGen,
    x25519SharedSecret,
} from './pqc-provider.mjs';

export const PROTOCOL_VERSION = 0x01;
export const BUNDLE_VERSION = 0x01;

export const SUITE_IDS = Object.freeze({
    LEGACY_NACL_V2: 0x00,
    PQC_HYBRID_CNSA2_V1: 0x01,
    PQC_STRICT_CNSA2_V1: 0x02,
});

export const SUITE_NAMES = Object.freeze({
    [SUITE_IDS.LEGACY_NACL_V2]: 'LEGACY_NACL_V2',
    [SUITE_IDS.PQC_HYBRID_CNSA2_V1]: 'PQC_HYBRID_CNSA2_V1',
    [SUITE_IDS.PQC_STRICT_CNSA2_V1]: 'PQC_STRICT_CNSA2_V1',
});

export const ALLOWED_ENVELOPE_MASK = Object.freeze({
    HYBRID: 0x01,
    STRICT: 0x02,
    HYBRID_AND_STRICT: 0x03,
});

export const KEY_ROLES = Object.freeze({
    ACCOUNT_IDENTITY: 0x01,
    CHANNEL_WRITE: 0x02,
    FORM_CHANNEL: 0x03,
    TASKNODE: 0x04,
    LOGIN_BLOCK_AUTH: 0x05,
    NOSTR_SHARE: 0x06,
});

export const KEY_ROLE_NAMES = Object.freeze({
    [KEY_ROLES.ACCOUNT_IDENTITY]: 'account-identity',
    [KEY_ROLES.CHANNEL_WRITE]: 'channel-write',
    [KEY_ROLES.FORM_CHANNEL]: 'form-channel',
    [KEY_ROLES.TASKNODE]: 'tasknode',
    [KEY_ROLES.LOGIN_BLOCK_AUTH]: 'login-block-auth',
    [KEY_ROLES.NOSTR_SHARE]: 'nostr-share',
});

export const FRAME_TYPES = Object.freeze({
    CHAINPAD_PATCH: 0x01,
    CHAINPAD_CHECKPOINT: 0x02,
    DRIVE_ENTRY: 0x03,
    MAILBOX: 0x04,
    LOGIN_BLOCK: 0x05,
    TASKNODE_BLOB: 0x06,
    FORM_RESPONSE: 0x07,
});

export const HYBRID_PUBLIC_KEY_BUNDLE_BYTES = 4236;
export const HYBRID_SIGNATURE_BYTES = 4695;
export const STRICT_SIGNATURE_BYTES = 4631;
export const AEAD_FRAME_OVERHEAD_BYTES = 51;
export const FILE_HEADER_PREFIX_BYTES = 34;
export const HYBRID_KEM_TRANSCRIPT_BYTES = 3209;
export const STRICT_KEM_TRANSCRIPT_BYTES = 3141;
export const MAILBOX_HYBRID_OVERHEAD_BYTES = 6329;
export const MAILBOX_STRICT_OVERHEAD_BYTES = 6233;

export const DEFAULT_MAILBOX_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
export const MAILBOX_DELAYED_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;
export const MAILBOX_MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;

export const CTX_ED25519_DOMAIN = 'pftdocs-pqc-v1:ed25519-ctx';
export const CTX_AEAD_SUBKEY = 'pftdocs-pqc-v1:aead-subkey';
export const CTX_FILE_KEY = 'pftdocs-pqc-v1:file:key';
export const CTX_HYBRID_KEM_AEAD = 'pftdocs-pqc-v1:hybrid-kem-aead';
export const CTX_STRICT_KEM_AEAD = 'pftdocs-pqc-v1:strict-kem-aead';
export const CTX_MAILBOX_INNER = 'pftdocs-pqc-v1:mailbox-inner';
export const CTX_MAILBOX_GATE = 'pftdocs-pqc-v1:mailbox-gate';

const VALID_KEY_ROLES = new Set(Object.values(KEY_ROLES));
const KEM_KEY_ROLES = new Set([
    KEY_ROLES.ACCOUNT_IDENTITY,
    KEY_ROLES.FORM_CHANNEL,
    KEY_ROLES.TASKNODE,
    KEY_ROLES.NOSTR_SHARE,
]);
const VALID_FRAME_TYPES = new Set(Object.values(FRAME_TYPES));
const EMPTY_BYTES = new Uint8Array(0);

// ---------------------------------------------------------------------------
// §3.1 LPB-v1 Binary Encoding Primitives
// ---------------------------------------------------------------------------

function toSliceBytes(input, label) {
    if (typeof input === 'string') {
        return utf8ToBytes(input);
    }
    if (input instanceof Uint8Array) {
        return input;
    }
    throw new TypeError(`${label} must be a Uint8Array or UTF-8 string`);
}

export function u8(x) {
    if (!Number.isInteger(x) || x < 0 || x > 0xff) {
        throw new RangeError(`u8 out of range: ${x}`);
    }
    const out = new Uint8Array(1);
    out[0] = x;
    return out;
}

export function u16(x) {
    if (!Number.isInteger(x) || x < 0 || x > 0xffff) {
        throw new RangeError(`u16 out of range: ${x}`);
    }
    const out = new Uint8Array(2);
    out[0] = (x >>> 8) & 0xff;
    out[1] = x & 0xff;
    return out;
}

export function u32(x) {
    if (!Number.isInteger(x) || x < 0 || x > 0xffffffff) {
        throw new RangeError(`u32 out of range: ${x}`);
    }
    const out = new Uint8Array(4);
    out[0] = (x >>> 24) & 0xff;
    out[1] = (x >>> 16) & 0xff;
    out[2] = (x >>> 8) & 0xff;
    out[3] = x & 0xff;
    return out;
}

export function u64(x) {
    let val;
    if (typeof x === 'bigint') {
        if (x < 0n || x > 0xffffffffffffffffn) {
            throw new RangeError(`u64 bigint out of range: ${x}`);
        }
        val = x;
    } else if (Number.isSafeInteger(x) && x >= 0) {
        val = BigInt(x);
    } else {
        throw new RangeError(`u64 out of range: ${x}`);
    }
    const out = new Uint8Array(8);
    const view = new DataView(out.buffer);
    view.setBigUint64(0, val, false);
    return out;
}

export function concatBytes(...arrays) {
    let total = 0;
    for (let i = 0; i < arrays.length; i += 1) {
        const arr = arrays[i];
        if (!(arr instanceof Uint8Array)) {
            throw new TypeError(`concatBytes argument ${i} must be a Uint8Array`);
        }
        total += arr.length;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < arrays.length; i += 1) {
        out.set(arrays[i], offset);
        offset += arrays[i].length;
    }
    return out;
}

export function LP(input) {
    const bytes = toSliceBytes(input, 'LP');
    return concatBytes(u32(bytes.length), bytes);
}

export function LP16(input) {
    const bytes = toSliceBytes(input, 'LP16');
    if (bytes.length > 0xffff) {
        throw new RangeError(`LP16 exceeds 65535 bytes (got ${bytes.length})`);
    }
    return concatBytes(u16(bytes.length), bytes);
}

export function readLpbCursor(bytes) {
    if (!(bytes instanceof Uint8Array)) {
        throw new TypeError('readLpbCursor expects a Uint8Array');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 0;

    function requireBytes(n) {
        if (!Number.isInteger(n) || n < 0 || pos + n > bytes.length) {
            throw createPqcError('E_LPB_TRUNCATED', `LPB buffer truncated: need ${n} bytes at offset ${pos} of ${bytes.length}`);
        }
    }

    return {
        get offset() {
            return pos;
        },
        get length() {
            return bytes.length;
        },
        get remaining() {
            return bytes.length - pos;
        },
        readU8() {
            requireBytes(1);
            const v = bytes[pos];
            pos += 1;
            return v;
        },
        readU16() {
            requireBytes(2);
            const v = view.getUint16(pos, false);
            pos += 2;
            return v;
        },
        readU32() {
            requireBytes(4);
            const v = view.getUint32(pos, false);
            pos += 4;
            return v;
        },
        readU64() {
            requireBytes(8);
            const v = view.getBigUint64(pos, false);
            pos += 8;
            return v;
        },
        readBytes(n) {
            requireBytes(n);
            const slice = bytes.slice(pos, pos + n);
            pos += n;
            return slice;
        },
        readLP() {
            const len = this.readU32();
            return this.readBytes(len);
        },
        readLP16() {
            const len = this.readU16();
            return this.readBytes(len);
        },
        assertEOF() {
            if (pos !== bytes.length) {
                throw createPqcError('E_LPB_TRAILING_BYTES', `LPB buffer has ${bytes.length - pos} trailing bytes`);
            }
        },
    };
}

// ---------------------------------------------------------------------------
// §3.1 RFC 8785 (JCS) Canonical JSON
// ---------------------------------------------------------------------------

function compareUtf16CodeUnits(a, b) {
    if (a < b) {
        return -1;
    }
    if (a > b) {
        return 1;
    }
    return 0;
}

function serializeJcs(value, seen) {
    if (value === null) {
        return 'null';
    }
    const t = typeof value;
    if (t === 'boolean') {
        return value ? 'true' : 'false';
    }
    if (t === 'number') {
        if (!Number.isFinite(value)) {
            throw new RangeError('JCS cannot serialize non-finite numbers');
        }
        return JSON.stringify(value);
    }
    if (t === 'string') {
        return JSON.stringify(value);
    }
    if (t === 'bigint') {
        throw new TypeError('JCS cannot serialize BigInt');
    }
    if (t !== 'object') {
        throw new TypeError(`JCS cannot serialize top-level ${t}`);
    }

    if (typeof value.toJSON === 'function') {
        return serializeJcs(value.toJSON(), seen);
    }

    if (seen.has(value)) {
        throw new TypeError('JCS cannot serialize circular structure');
    }
    seen.add(value);

    try {
        if (Array.isArray(value)) {
            const parts = new Array(value.length);
            for (let i = 0; i < value.length; i += 1) {
                const elem = value[i];
                const et = typeof elem;
                if (elem === undefined || et === 'function' || et === 'symbol') {
                    parts[i] = 'null';
                } else {
                    parts[i] = serializeJcs(elem, seen);
                }
            }
            return `[${parts.join(',')}]`;
        }

        const keys = Object.keys(value).sort(compareUtf16CodeUnits);
        const parts = [];
        for (let i = 0; i < keys.length; i += 1) {
            const k = keys[i];
            const v = value[k];
            const vt = typeof v;
            if (v === undefined || vt === 'function' || vt === 'symbol') {
                continue;
            }
            parts.push(`${JSON.stringify(k)}:${serializeJcs(v, seen)}`);
        }
        return `{${parts.join(',')}}`;
    } finally {
        seen.delete(value);
    }
}

export function canonicalizeJson(value) {
    return serializeJcs(value, new Set());
}

// ---------------------------------------------------------------------------
// §3.2 Canonical Public Key Bundle & keyId
// ---------------------------------------------------------------------------

function assertPqcSuite(suiteId, label) {
    if (suiteId !== SUITE_IDS.PQC_HYBRID_CNSA2_V1 && suiteId !== SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        throw new RangeError(`${label} must be 0x01 (hybrid) or 0x02 (strict), got ${suiteId}`);
    }
}

function validateBundleFields({
    bundleVersion,
    bundleSuite,
    keyRole,
    allowedEnvelopeMask,
    pkMlkem1024,
    pkX25519,
    pkMldsa87,
    pkEd25519,
}) {
    if (bundleVersion !== BUNDLE_VERSION) {
        throw new RangeError(`unsupported bundleVersion: ${bundleVersion}`);
    }
    assertPqcSuite(bundleSuite, 'bundleSuite');
    if (!VALID_KEY_ROLES.has(keyRole)) {
        throw new RangeError(`invalid keyRole: ${keyRole}`);
    }
    if (bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        if (allowedEnvelopeMask !== ALLOWED_ENVELOPE_MASK.STRICT) {
            throw new RangeError(`strict-cnsa2 bundle must set allowedEnvelopeMask=0x02 (got ${allowedEnvelopeMask})`);
        }
    } else if (
        allowedEnvelopeMask !== ALLOWED_ENVELOPE_MASK.HYBRID
        && allowedEnvelopeMask !== ALLOWED_ENVELOPE_MASK.STRICT
        && allowedEnvelopeMask !== ALLOWED_ENVELOPE_MASK.HYBRID_AND_STRICT
    ) {
        throw new RangeError(`invalid allowedEnvelopeMask for hybrid-cnsa2: ${allowedEnvelopeMask}`);
    }

    const hasKem = KEM_KEY_ROLES.has(keyRole);
    const expectedMlkemLen = hasKem ? ML_KEM_1024_PUBLIC_KEY_BYTES : 0;
    const expectedX25519Len = (hasKem && bundleSuite === SUITE_IDS.PQC_HYBRID_CNSA2_V1) ? X25519_KEY_BYTES : 0;
    const expectedEd25519Len = bundleSuite === SUITE_IDS.PQC_HYBRID_CNSA2_V1 ? ED25519_KEY_BYTES : 0;

    if (!(pkMlkem1024 instanceof Uint8Array) || pkMlkem1024.length !== expectedMlkemLen) {
        throw new RangeError(`pkMlkem1024 must be ${expectedMlkemLen} bytes`);
    }
    if (!(pkX25519 instanceof Uint8Array) || pkX25519.length !== expectedX25519Len) {
        throw new RangeError(`pkX25519 must be ${expectedX25519Len} bytes`);
    }
    if (!(pkMldsa87 instanceof Uint8Array) || pkMldsa87.length !== ML_DSA_87_PUBLIC_KEY_BYTES) {
        throw new RangeError(`pkMldsa87 must be ${ML_DSA_87_PUBLIC_KEY_BYTES} bytes`);
    }
    if (!(pkEd25519 instanceof Uint8Array) || pkEd25519.length !== expectedEd25519Len) {
        throw new RangeError(`pkEd25519 must be ${expectedEd25519Len} bytes`);
    }
}

export function encodePublicKeyBundle(input) {
    if (!input || typeof input !== 'object') {
        throw new TypeError('encodePublicKeyBundle expects an options object');
    }
    const bundleVersion = input.bundleVersion === undefined ? BUNDLE_VERSION : input.bundleVersion;
    const bundleSuite = input.bundleSuite;
    const keyRole = input.keyRole;
    const allowedEnvelopeMask = input.allowedEnvelopeMask === undefined
        ? (bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1
            ? ALLOWED_ENVELOPE_MASK.STRICT
            : ALLOWED_ENVELOPE_MASK.HYBRID_AND_STRICT)
        : input.allowedEnvelopeMask;

    const pkMlkem1024 = input.pkMlkem1024 ?? input.pk_mlkem1024 ?? EMPTY_BYTES;
    const pkX25519 = input.pkX25519 ?? input.pk_x25519 ?? EMPTY_BYTES;
    const pkMldsa87 = input.pkMldsa87 ?? input.pk_mldsa87 ?? EMPTY_BYTES;
    const pkEd25519 = input.pkEd25519 ?? input.pk_ed25519 ?? EMPTY_BYTES;

    validateBundleFields({
        bundleVersion,
        bundleSuite,
        keyRole,
        allowedEnvelopeMask,
        pkMlkem1024,
        pkX25519,
        pkMldsa87,
        pkEd25519,
    });

    return concatBytes(
        u8(bundleVersion),
        u8(bundleSuite),
        u8(keyRole),
        u8(allowedEnvelopeMask),
        LP16(pkMlkem1024),
        LP16(pkX25519),
        LP16(pkMldsa87),
        LP16(pkEd25519)
    );
}

export function computeKeyId(bundleOrBytes) {
    let raw;
    if (bundleOrBytes instanceof Uint8Array) {
        raw = bundleOrBytes;
    } else if (bundleOrBytes && bundleOrBytes.raw instanceof Uint8Array) {
        raw = bundleOrBytes.raw;
    } else if (bundleOrBytes && typeof bundleOrBytes === 'object') {
        raw = encodePublicKeyBundle(bundleOrBytes);
    } else {
        throw new TypeError('computeKeyId expects a canonicalPublicKeyBundle Uint8Array or bundle object');
    }
    const keyIdBytes = sha384(raw);
    const keyIdStr = bytesToBase64Url(keyIdBytes);
    return { keyIdBytes, keyIdStr };
}

export function decodePublicKeyBundle(bytes) {
    if (!(bytes instanceof Uint8Array)) {
        throw new TypeError('decodePublicKeyBundle expects a Uint8Array');
    }
    const cursor = readLpbCursor(bytes);
    const bundleVersion = cursor.readU8();
    const bundleSuite = cursor.readU8();
    const keyRole = cursor.readU8();
    const allowedEnvelopeMask = cursor.readU8();
    const pkMlkem1024 = cursor.readLP16();
    const pkX25519 = cursor.readLP16();
    const pkMldsa87 = cursor.readLP16();
    const pkEd25519 = cursor.readLP16();
    cursor.assertEOF();

    validateBundleFields({
        bundleVersion,
        bundleSuite,
        keyRole,
        allowedEnvelopeMask,
        pkMlkem1024,
        pkX25519,
        pkMldsa87,
        pkEd25519,
    });

    const raw = bytes.slice();
    const { keyIdBytes, keyIdStr } = computeKeyId(raw);
    return {
        bundleVersion,
        bundleSuite,
        keyRole,
        allowedEnvelopeMask,
        pkMlkem1024,
        pkX25519,
        pkMldsa87,
        pkEd25519,
        keyIdBytes,
        keyIdStr,
        raw,
    };
}

function normalizeBundle(bundleOrBytes, label) {
    if (bundleOrBytes instanceof Uint8Array) {
        return decodePublicKeyBundle(bundleOrBytes);
    }
    if (bundleOrBytes && typeof bundleOrBytes === 'object') {
        if (bundleOrBytes.raw instanceof Uint8Array) {
            return decodePublicKeyBundle(bundleOrBytes.raw);
        }
        return decodePublicKeyBundle(encodePublicKeyBundle(bundleOrBytes));
    }
    throw new TypeError(`${label} must be a decoded public key bundle or Uint8Array`);
}

// ---------------------------------------------------------------------------
// §3.3 Detached Hybrid & Strict Signatures
// ---------------------------------------------------------------------------

function buildEd25519ContextMessage(ctx, message) {
    const ctxBytes = typeof ctx === 'string' ? utf8ToBytes(ctx) : ctx;
    return concatBytes(
        LP(CTX_ED25519_DOMAIN),
        LP(ctxBytes),
        sha512(message)
    );
}

export function signBundleDetached({
    bundleSuite,
    signerBundle,
    skMldsa87,
    skEd25519,
    message,
    ctx,
    extraEntropy,
}) {
    const resolvedSuite = signerBundle !== undefined
        ? normalizeBundle(signerBundle, 'signerBundle').bundleSuite
        : bundleSuite;
    assertPqcSuite(resolvedSuite, 'bundleSuite');

    if (!(message instanceof Uint8Array)) {
        throw new TypeError('message must be a Uint8Array');
    }

    const sigMldsa87 = mlDsa87Sign({
        secretKey: skMldsa87,
        message,
        ctx,
        extraEntropy,
    });

    if (resolvedSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        return concatBytes(LP16(sigMldsa87), u16(0));
    }

    const edMsg = buildEd25519ContextMessage(ctx, message);
    const sigEd25519 = ed25519Sign(skEd25519, edMsg);
    return concatBytes(LP16(sigMldsa87), LP16(sigEd25519));
}

/**
 * Verifies a §3.3 detached signature strictly against `signerBundle.bundleSuite`
 * (NEVER reading an untrusted suite ID from an outer envelope).
 */
export function verifyBundleDetached({ signerBundle, message, signature, ctx }) {
    if (!(message instanceof Uint8Array) || !(signature instanceof Uint8Array)) {
        return false;
    }
    let bundle;
    try {
        bundle = normalizeBundle(signerBundle, 'signerBundle');
    } catch (_) {
        return false;
    }

    let sigMldsa87;
    let sigEd25519;
    try {
        const cursor = readLpbCursor(signature);
        sigMldsa87 = cursor.readLP16();
        sigEd25519 = cursor.readLP16();
        cursor.assertEOF();
    } catch (_) {
        return false;
    }

    if (sigMldsa87.length !== ML_DSA_87_SIGNATURE_BYTES) {
        return false;
    }

    if (bundle.bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        if (signature.length !== STRICT_SIGNATURE_BYTES || sigEd25519.length !== 0) {
            return false;
        }
        try {
            return mlDsa87Verify({
                publicKey: bundle.pkMldsa87,
                message,
                signature: sigMldsa87,
                ctx,
            });
        } catch (_) {
            return false;
        }
    }

    if (bundle.bundleSuite === SUITE_IDS.PQC_HYBRID_CNSA2_V1) {
        if (signature.length !== HYBRID_SIGNATURE_BYTES || sigEd25519.length !== ED25519_SIGNATURE_BYTES) {
            return false;
        }
        try {
            const okPq = mlDsa87Verify({
                publicKey: bundle.pkMldsa87,
                message,
                signature: sigMldsa87,
                ctx,
            });
            const edMsg = buildEd25519ContextMessage(ctx, message);
            const okEd = ed25519Verify(bundle.pkEd25519, edMsg, sigEd25519);
            return Boolean(okPq && okEd);
        } catch (_) {
            return false;
        }
    }

    return false;
}

// ---------------------------------------------------------------------------
// §4.1.1 Subkeyed AES-256-GCM AEAD Frame (51 B fixed overhead)
// ---------------------------------------------------------------------------

export function deriveAeadFrameSubkey({
    envelopeSuite,
    frameType,
    channelId,
    extraContext = EMPTY_BYTES,
    masterSymKey,
    salt,
}) {
    assertPqcSuite(envelopeSuite, 'envelopeSuite');
    if (!VALID_FRAME_TYPES.has(frameType)) {
        throw new RangeError(`invalid frameType: ${frameType}`);
    }
    if (!(masterSymKey instanceof Uint8Array) || masterSymKey.length !== AES_256_GCM_KEY_BYTES) {
        throw new RangeError('masterSymKey must be 32 bytes');
    }
    if (!(salt instanceof Uint8Array) || salt.length !== 32) {
        throw new RangeError('salt must be 32 bytes');
    }

    const aad = concatBytes(
        u8(PROTOCOL_VERSION),
        u8(envelopeSuite),
        u8(frameType),
        LP(channelId),
        LP(extraContext)
    );
    const aadHash = sha384(aad);
    const info = concatBytes(LP(CTX_AEAD_SUBKEY), LP(aadHash));
    const okm = hkdfSha512({ salt, ikm: masterSymKey, info, len: 44 });
    const msgKey = okm.slice(0, 32);
    const msgNonce = okm.slice(32, 44);
    return { aad, aadHash, msgKey, msgNonce };
}

export function encryptAeadFrame({
    envelopeSuite,
    frameType,
    channelId,
    extraContext = EMPTY_BYTES,
    masterSymKey,
    plaintext,
    salt,
}) {
    if (!(plaintext instanceof Uint8Array)) {
        throw new TypeError('plaintext must be a Uint8Array');
    }
    const frameSalt = salt === undefined ? randomBytes(32) : salt;
    const { aad, msgKey, msgNonce } = deriveAeadFrameSubkey({
        envelopeSuite,
        frameType,
        channelId,
        extraContext,
        masterSymKey,
        salt: frameSalt,
    });
    const ctAndTag = aes256GcmEncrypt({
        key: msgKey,
        nonce: msgNonce,
        plaintext,
        aad,
    });
    return concatBytes(
        u8(PROTOCOL_VERSION),
        u8(envelopeSuite),
        u8(frameType),
        frameSalt,
        ctAndTag
    );
}

export function decryptAeadFrame({
    frame,
    expectedEnvelopeSuite,
    expectedFrameType,
    channelId,
    extraContext = EMPTY_BYTES,
    masterSymKey,
}) {
    try {
        if (!(frame instanceof Uint8Array) || frame.length < AEAD_FRAME_OVERHEAD_BYTES) {
            throw createPqcError('E_DECRYPT_FAILED');
        }
        const version = frame[0];
        const envelopeSuite = frame[1];
        const frameType = frame[2];
        if (version !== PROTOCOL_VERSION) {
            throw createPqcError('E_DECRYPT_FAILED');
        }
        assertPqcSuite(envelopeSuite, 'envelopeSuite');
        if (!VALID_FRAME_TYPES.has(frameType)) {
            throw createPqcError('E_DECRYPT_FAILED');
        }
        if (expectedEnvelopeSuite !== undefined && envelopeSuite !== expectedEnvelopeSuite) {
            throw createPqcError('E_DECRYPT_FAILED');
        }
        if (expectedFrameType !== undefined && frameType !== expectedFrameType) {
            throw createPqcError('E_DECRYPT_FAILED');
        }
        const salt = frame.subarray(3, 35);
        const ctAndTag = frame.subarray(35);
        const { aad, msgKey, msgNonce } = deriveAeadFrameSubkey({
            envelopeSuite,
            frameType,
            channelId,
            extraContext,
            masterSymKey,
            salt,
        });
        const plaintext = aes256GcmDecrypt({
            key: msgKey,
            nonce: msgNonce,
            ciphertext: ctAndTag,
            aad,
        });
        return {
            version,
            envelopeSuite,
            frameType,
            plaintext,
        };
    } catch (_) {
        throw createPqcError('E_DECRYPT_FAILED');
    }
}

// ---------------------------------------------------------------------------
// §4.1.2 Plaintext-Header Chunked File Helpers (34 B header)
// ---------------------------------------------------------------------------

export function encodeFileHeaderPrefix({ envelopeSuite, fileSalt }) {
    assertPqcSuite(envelopeSuite, 'envelopeSuite');
    const salt = fileSalt === undefined ? randomBytes(32) : fileSalt;
    if (!(salt instanceof Uint8Array) || salt.length !== 32) {
        throw new RangeError('fileSalt must be 32 bytes');
    }
    return concatBytes(u8(PROTOCOL_VERSION), u8(envelopeSuite), salt);
}

export function decodeFileHeaderPrefix(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < FILE_HEADER_PREFIX_BYTES) {
        throw createPqcError('E_DECRYPT_FAILED');
    }
    const version = bytes[0];
    const envelopeSuite = bytes[1];
    if (version !== PROTOCOL_VERSION) {
        throw createPqcError('E_DECRYPT_FAILED');
    }
    assertPqcSuite(envelopeSuite, 'envelopeSuite');
    return {
        version,
        envelopeSuite,
        fileSalt: bytes.slice(2, 34),
        fileHeaderPrefix: bytes.slice(0, 34),
    };
}

export function deriveFileKey({ fileMasterKey, fileSalt, fileChanId }) {
    if (!(fileMasterKey instanceof Uint8Array) || fileMasterKey.length !== AES_256_GCM_KEY_BYTES) {
        throw new RangeError('fileMasterKey must be 32 bytes');
    }
    if (!(fileSalt instanceof Uint8Array) || fileSalt.length !== 32) {
        throw new RangeError('fileSalt must be 32 bytes');
    }
    const info = concatBytes(LP(CTX_FILE_KEY), LP(fileChanId));
    return hkdfSha512({ salt: fileSalt, ikm: fileMasterKey, info, len: 32 });
}

export function encryptFileChunk({
    fileHeaderPrefix,
    fileKey,
    fileChanId,
    chunkIndex,
    isFinal,
    plaintext,
}) {
    if (!(fileHeaderPrefix instanceof Uint8Array) || fileHeaderPrefix.length !== FILE_HEADER_PREFIX_BYTES) {
        throw new RangeError('fileHeaderPrefix must be 34 bytes');
    }
    if (!(plaintext instanceof Uint8Array)) {
        throw new TypeError('plaintext must be a Uint8Array');
    }
    const chunkNonce = concatBytes(u32(0), u64(chunkIndex));
    const chunkAad = concatBytes(
        fileHeaderPrefix,
        LP(fileChanId),
        u64(chunkIndex),
        u8(isFinal ? 1 : 0)
    );
    return aes256GcmEncrypt({
        key: fileKey,
        nonce: chunkNonce,
        plaintext,
        aad: chunkAad,
    });
}

export function decryptFileChunk({
    fileHeaderPrefix,
    fileKey,
    fileChanId,
    chunkIndex,
    isFinal,
    ciphertext,
}) {
    try {
        if (!(fileHeaderPrefix instanceof Uint8Array) || fileHeaderPrefix.length !== FILE_HEADER_PREFIX_BYTES) {
            throw createPqcError('E_DECRYPT_FAILED');
        }
        const chunkNonce = concatBytes(u32(0), u64(chunkIndex));
        const chunkAad = concatBytes(
            fileHeaderPrefix,
            LP(fileChanId),
            u64(chunkIndex),
            u8(isFinal ? 1 : 0)
        );
        return aes256GcmDecrypt({
            key: fileKey,
            nonce: chunkNonce,
            ciphertext,
            aad: chunkAad,
        });
    } catch (_) {
        throw createPqcError('E_DECRYPT_FAILED');
    }
}

// ---------------------------------------------------------------------------
// §4.3.1 Transcript-Bound Hybrid / Strict KEM Combiner
// ---------------------------------------------------------------------------

export function combineKemSecrets({
    envelopeSuite,
    ctPq,
    ephPk,
    recipientPkMlkem1024,
    recipientPkX25519,
    ssPq,
    ssCl,
    contextLabel,
}) {
    assertPqcSuite(envelopeSuite, 'envelopeSuite');
    if (!(ctPq instanceof Uint8Array) || ctPq.length !== ML_KEM_1024_CIPHERTEXT_BYTES) {
        throw new RangeError('ctPq must be 1568 bytes');
    }
    if (!(recipientPkMlkem1024 instanceof Uint8Array) || recipientPkMlkem1024.length !== ML_KEM_1024_PUBLIC_KEY_BYTES) {
        throw new RangeError('recipientPkMlkem1024 must be 1568 bytes');
    }
    if (!(ssPq instanceof Uint8Array) || ssPq.length !== ML_KEM_1024_SHARED_SECRET_BYTES) {
        throw new RangeError('ssPq must be 32 bytes');
    }

    const labelBytes = toSliceBytes(contextLabel, 'contextLabel');
    if (labelBytes.length === 0) {
        throw new RangeError('contextLabel must be non-empty');
    }

    if (envelopeSuite === SUITE_IDS.PQC_HYBRID_CNSA2_V1) {
        if (!(ephPk instanceof Uint8Array) || ephPk.length !== X25519_KEY_BYTES) {
            throw new RangeError('ephPk must be 32 bytes for hybrid-cnsa2');
        }
        if (!(recipientPkX25519 instanceof Uint8Array) || recipientPkX25519.length !== X25519_KEY_BYTES) {
            throw new RangeError('recipientPkX25519 must be 32 bytes for hybrid-cnsa2');
        }
        if (!(ssCl instanceof Uint8Array) || ssCl.length !== X25519_KEY_BYTES) {
            throw new RangeError('ssCl must be 32 bytes for hybrid-cnsa2');
        }
        const kemTranscript = concatBytes(
            u8(SUITE_IDS.PQC_HYBRID_CNSA2_V1),
            LP16(ctPq),
            LP16(ephPk),
            LP16(recipientPkMlkem1024),
            LP16(recipientPkX25519)
        );
        const transcriptHash = sha384(kemTranscript);
        const info = concatBytes(
            LP(CTX_HYBRID_KEM_AEAD),
            u8(SUITE_IDS.PQC_HYBRID_CNSA2_V1),
            LP(labelBytes)
        );
        const okm = hkdfSha512({
            salt: transcriptHash,
            ikm: concatBytes(ssPq, ssCl),
            info,
            len: 44,
        });
        return {
            kemTranscript,
            transcriptHash,
            encKey: okm.slice(0, 32),
            encNonce: okm.slice(32, 44),
        };
    }

    // Strict CNSA 2.0 (0x02): zero X25519 inputs
    const kemTranscript = concatBytes(
        u8(SUITE_IDS.PQC_STRICT_CNSA2_V1),
        LP16(ctPq),
        LP16(recipientPkMlkem1024)
    );
    const transcriptHash = sha384(kemTranscript);
    const info = concatBytes(
        LP(CTX_STRICT_KEM_AEAD),
        u8(SUITE_IDS.PQC_STRICT_CNSA2_V1),
        LP(labelBytes)
    );
    const okm = hkdfSha512({
        salt: transcriptHash,
        ikm: ssPq,
        info,
        len: 44,
    });
    return {
        kemTranscript,
        transcriptHash,
        encKey: okm.slice(0, 32),
        encNonce: okm.slice(32, 44),
    };
}

export function hybridKemEncaps({
    recipientBundle,
    envelopeSuite,
    contextLabel,
    kemMsgRand,
    ephX25519Seed,
}) {
    const bundle = normalizeBundle(recipientBundle, 'recipientBundle');
    if (!KEM_KEY_ROLES.has(bundle.keyRole)) {
        throw new RangeError(`recipient bundle keyRole ${bundle.keyRole} does not support KEM`);
    }

    let selectedSuite = envelopeSuite;
    if (selectedSuite === undefined) {
        if ((bundle.allowedEnvelopeMask & SUITE_IDS.PQC_HYBRID_CNSA2_V1) !== 0
            && bundle.bundleSuite === SUITE_IDS.PQC_HYBRID_CNSA2_V1) {
            selectedSuite = SUITE_IDS.PQC_HYBRID_CNSA2_V1;
        } else {
            selectedSuite = SUITE_IDS.PQC_STRICT_CNSA2_V1;
        }
    }
    assertPqcSuite(selectedSuite, 'envelopeSuite');

    if ((bundle.allowedEnvelopeMask & selectedSuite) === 0) {
        throw createPqcError(
            'E_SUITE_NOT_ALLOWED',
            `recipient allowedEnvelopeMask 0x${bundle.allowedEnvelopeMask.toString(16)} rejects suite 0x${selectedSuite.toString(16)}`
        );
    }

    const { ciphertext: ctPq, sharedSecret: ssPq } = mlKem1024Encaps(bundle.pkMlkem1024, kemMsgRand);

    let ephPk = EMPTY_BYTES;
    let ssCl;
    if (selectedSuite === SUITE_IDS.PQC_HYBRID_CNSA2_V1) {
        const eph = x25519KeyGen(ephX25519Seed);
        ephPk = eph.publicKey;
        ssCl = x25519SharedSecret(eph.secretKey, bundle.pkX25519);
    }

    const { kemTranscript, transcriptHash, encKey, encNonce } = combineKemSecrets({
        envelopeSuite: selectedSuite,
        ctPq,
        ephPk,
        recipientPkMlkem1024: bundle.pkMlkem1024,
        recipientPkX25519: bundle.pkX25519,
        ssPq,
        ssCl,
        contextLabel,
    });

    return {
        envelopeSuite: selectedSuite,
        ctPq,
        ephPk,
        kemTranscript,
        transcriptHash,
        encKey,
        encNonce,
    };
}

export function hybridKemDecaps({
    envelopeSuite,
    ctPq,
    ephPk = EMPTY_BYTES,
    recipientBundle,
    recipientSkMlkem1024,
    recipientSkX25519,
    contextLabel,
}) {
    try {
        const bundle = normalizeBundle(recipientBundle, 'recipientBundle');
        assertPqcSuite(envelopeSuite, 'envelopeSuite');
        if (!KEM_KEY_ROLES.has(bundle.keyRole)) {
            throw createPqcError('E_DECRYPT_FAILED');
        }
        if ((bundle.allowedEnvelopeMask & envelopeSuite) === 0) {
            throw createPqcError('E_DECRYPT_FAILED');
        }

        let ssCl;
        if (envelopeSuite === SUITE_IDS.PQC_HYBRID_CNSA2_V1) {
            if (!(ephPk instanceof Uint8Array) || ephPk.length !== X25519_KEY_BYTES) {
                throw createPqcError('E_DECRYPT_FAILED');
            }
            ssCl = x25519SharedSecret(recipientSkX25519, ephPk);
        } else if (ephPk instanceof Uint8Array && ephPk.length !== 0) {
            throw createPqcError('E_DECRYPT_FAILED');
        }

        const ssPq = mlKem1024Decaps(ctPq, recipientSkMlkem1024);

        const { kemTranscript, transcriptHash, encKey, encNonce } = combineKemSecrets({
            envelopeSuite,
            ctPq,
            ephPk,
            recipientPkMlkem1024: bundle.pkMlkem1024,
            recipientPkX25519: bundle.pkX25519,
            ssPq,
            ssCl,
            contextLabel,
        });

        return {
            envelopeSuite,
            kemTranscript,
            transcriptHash,
            encKey,
            encNonce,
        };
    } catch (_) {
        throw createPqcError('E_DECRYPT_FAILED');
    }
}

// ---------------------------------------------------------------------------
// §4.3.2 Store-and-Forward Replay Cache & Age Policy
// ---------------------------------------------------------------------------

export function createReplayCache() {
    const entries = new Map();
    return {
        has(senderKeyId, msgId) {
            return entries.has(`${senderKeyId}\0${msgId}`);
        },
        add(senderKeyId, msgId, sentAtMs) {
            entries.set(`${senderKeyId}\0${msgId}`, sentAtMs);
        },
        prune(cutoffMs) {
            for (const [key, ts] of entries.entries()) {
                if (ts < cutoffMs) {
                    entries.delete(key);
                }
            }
        },
        get size() {
            return entries.size;
        },
    };
}

function parseRfc3339Ms(sentAt) {
    if (typeof sentAt !== 'string' || sentAt.length < 20) {
        return NaN;
    }
    const tPos = sentAt.indexOf('T');
    if (tPos !== 10) {
        return NaN;
    }
    const lastChar = sentAt.charAt(sentAt.length - 1);
    const hasUtcZ = lastChar === 'Z' || lastChar === 'z';
    const hasOffset = sentAt.length >= 25
        && (sentAt.charAt(sentAt.length - 6) === '+' || sentAt.charAt(sentAt.length - 6) === '-')
        && sentAt.charAt(sentAt.length - 3) === ':';
    if (!hasUtcZ && !hasOffset) {
        return NaN;
    }
    return Date.parse(sentAt);
}

export function validateReplayAndAge({
    senderKeyId,
    msgId,
    sentAt,
    replayStore,
    nowMs = Date.now(),
    retentionWindowMs = DEFAULT_MAILBOX_RETENTION_MS,
    delayedThresholdMs = MAILBOX_DELAYED_THRESHOLD_MS,
    maxClockSkewMs = MAILBOX_MAX_CLOCK_SKEW_MS,
}) {
    if (typeof senderKeyId !== 'string' || senderKeyId.length === 0) {
        throw createPqcError('E_DECRYPT_FAILED');
    }
    if (typeof msgId !== 'string' || msgId.length === 0) {
        throw createPqcError('E_DECRYPT_FAILED');
    }
    const sentAtMs = parseRfc3339Ms(sentAt);
    if (!Number.isFinite(sentAtMs)) {
        throw createPqcError('E_MESSAGE_EXPIRED', 'invalid sentAt timestamp');
    }
    if (sentAtMs < nowMs - retentionWindowMs) {
        throw createPqcError('E_MESSAGE_EXPIRED');
    }
    if (sentAtMs > nowMs + maxClockSkewMs) {
        throw createPqcError('E_CLOCK_SKEW');
    }

    if (replayStore) {
        const compositeKey = `${senderKeyId}\0${msgId}`;
        if (replayStore instanceof Set) {
            if (replayStore.has(compositeKey)) {
                throw createPqcError('E_REPLAY');
            }
            replayStore.add(compositeKey);
        } else if (replayStore instanceof Map) {
            if (replayStore.has(compositeKey)) {
                throw createPqcError('E_REPLAY');
            }
            replayStore.set(compositeKey, sentAtMs);
        } else if (typeof replayStore.has === 'function' && typeof replayStore.add === 'function') {
            if (replayStore.has(senderKeyId, msgId)) {
                throw createPqcError('E_REPLAY');
            }
            replayStore.add(senderKeyId, msgId, sentAtMs);
        } else {
            throw new TypeError('replayStore must be a Set, Map, or { has, add } object');
        }
    }

    const ageMs = nowMs - sentAtMs;
    const delayed = sentAtMs < (nowMs - delayedThresholdMs);
    return {
        delayed,
        sentAtMs,
        ageMs,
    };
}

// ---------------------------------------------------------------------------
// §4.3.2 Inner Authenticated Mailbox Envelope
// ---------------------------------------------------------------------------

function buildMailboxSigInput({
    envelopeSuite,
    senderBundleSuite,
    recipientKeyIdBytes,
    transcriptHash,
    innerPayloadBytes,
}) {
    return concatBytes(
        u8(PROTOCOL_VERSION),
        u8(envelopeSuite),
        u8(senderBundleSuite),
        LP(recipientKeyIdBytes),
        LP(transcriptHash),
        LP(innerPayloadBytes)
    );
}

function buildMailboxAad({ envelopeSuite, recipientKeyIdBytes, transcriptHash }) {
    return concatBytes(
        u8(PROTOCOL_VERSION),
        u8(envelopeSuite),
        u8(FRAME_TYPES.MAILBOX),
        LP(recipientKeyIdBytes),
        LP(transcriptHash)
    );
}

export function sealMailboxEnvelope({
    recipientBundle,
    senderBundle,
    senderSkMldsa87,
    senderSkEd25519,
    envelopeSuite,
    msgType,
    body,
    msgId,
    sentAt,
    includeSenderBundle = false,
    writeGateSigner,
    kemMsgRand,
    ephX25519Seed,
    sigExtraEntropy,
}) {
    const recipient = normalizeBundle(recipientBundle, 'recipientBundle');
    const sender = normalizeBundle(senderBundle, 'senderBundle');

    if (typeof msgType !== 'string' || msgType.length === 0) {
        throw new TypeError('msgType must be a non-empty string');
    }
    if (body === undefined) {
        throw new TypeError('body is required');
    }
    // §1.2 rule 3: strict-cnsa2 recipients never accept 0x01 signatures
    if (recipient.bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1
        && sender.bundleSuite !== SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        throw createPqcError(
            'E_SUITE_NOT_ALLOWED',
            'strict-cnsa2 recipient requires a 0x02 sender identity bundle'
        );
    }

    const kem = hybridKemEncaps({
        recipientBundle: recipient,
        envelopeSuite,
        contextLabel: 'mailbox',
        kemMsgRand,
        ephX25519Seed,
    });

    const payloadObj = {
        version: 1,
        msgId: msgId === undefined ? bytesToBase64Url(randomBytes(16)) : msgId,
        sentAt: sentAt === undefined ? new Date().toISOString() : sentAt,
        senderKeyId: sender.keyIdStr,
        msgType,
        body,
    };
    if (includeSenderBundle) {
        payloadObj.senderPubKeyBundle = bytesToBase64(sender.raw);
    }

    const innerPayloadBytes = utf8ToBytes(canonicalizeJson(payloadObj));
    const sigM = buildMailboxSigInput({
        envelopeSuite: kem.envelopeSuite,
        senderBundleSuite: sender.bundleSuite,
        recipientKeyIdBytes: recipient.keyIdBytes,
        transcriptHash: kem.transcriptHash,
        innerPayloadBytes,
    });
    const innerSig = signBundleDetached({
        bundleSuite: sender.bundleSuite,
        skMldsa87: senderSkMldsa87,
        skEd25519: senderSkEd25519,
        message: sigM,
        ctx: CTX_MAILBOX_INNER,
        extraEntropy: sigExtraEntropy,
    });

    const plaintext = concatBytes(LP(innerPayloadBytes), LP16(innerSig));
    const aad = buildMailboxAad({
        envelopeSuite: kem.envelopeSuite,
        recipientKeyIdBytes: recipient.keyIdBytes,
        transcriptHash: kem.transcriptHash,
    });
    const ctAndTag = aes256GcmEncrypt({
        key: kem.encKey,
        nonce: kem.encNonce,
        plaintext,
        aad,
    });

    const outerBody = concatBytes(
        u8(PROTOCOL_VERSION),
        u8(kem.envelopeSuite),
        LP16(kem.ctPq),
        LP16(kem.ephPk),
        LP(ctAndTag)
    );

    let outerWriteGateSig = EMPTY_BYTES;
    if (writeGateSigner) {
        const gateBundle = normalizeBundle(writeGateSigner.bundle, 'writeGateSigner.bundle');
        outerWriteGateSig = signBundleDetached({
            bundleSuite: gateBundle.bundleSuite,
            skMldsa87: writeGateSigner.skMldsa87,
            skEd25519: writeGateSigner.skEd25519,
            message: outerBody,
            ctx: CTX_MAILBOX_GATE,
        });
    }

    const frame = concatBytes(outerBody, LP16(outerWriteGateSig));
    return {
        frame,
        envelopeSuite: kem.envelopeSuite,
        transcriptHash: kem.transcriptHash,
        innerPayloadBytes,
        payload: payloadObj,
    };
}

export function openMailboxEnvelope({
    frame,
    recipientBundle,
    recipientSkMlkem1024,
    recipientSkX25519,
    pinnedSenderBundle,
    resolveSenderBundle,
    writeGateBundle,
    replayStore,
    nowMs = Date.now(),
    retentionWindowMs = DEFAULT_MAILBOX_RETENTION_MS,
    delayedThresholdMs = MAILBOX_DELAYED_THRESHOLD_MS,
    maxClockSkewMs = MAILBOX_MAX_CLOCK_SKEW_MS,
    skipReplayCheck = false,
}) {
    let envelopeSuite;
    let transcriptHash;
    let innerPayloadBytes;
    let payload;
    let signerBundle;
    let hasWriteGateSig = false;

    try {
        if (!(frame instanceof Uint8Array)) {
            throw createPqcError('E_DECRYPT_FAILED');
        }
        const recipient = normalizeBundle(recipientBundle, 'recipientBundle');

        const cursor = readLpbCursor(frame);
        const version = cursor.readU8();
        if (version !== PROTOCOL_VERSION) {
            throw createPqcError('E_DECRYPT_FAILED');
        }
        envelopeSuite = cursor.readU8();
        assertPqcSuite(envelopeSuite, 'envelopeSuite');

        const ctPq = cursor.readLP16();
        const ephPk = cursor.readLP16();
        const ctAndTag = cursor.readLP();
        const outerBodyEnd = cursor.offset;
        const outerWriteGateSig = cursor.readLP16();
        cursor.assertEOF();

        if (envelopeSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1 && ephPk.length !== 0) {
            throw createPqcError('E_DECRYPT_FAILED');
        }

        hasWriteGateSig = outerWriteGateSig.length > 0;
        if (writeGateBundle !== undefined) {
            if (!hasWriteGateSig) {
                throw createPqcError('E_DECRYPT_FAILED');
            }
            const gateOk = verifyBundleDetached({
                signerBundle: writeGateBundle,
                message: frame.subarray(0, outerBodyEnd),
                signature: outerWriteGateSig,
                ctx: CTX_MAILBOX_GATE,
            });
            if (!gateOk) {
                throw createPqcError('E_DECRYPT_FAILED');
            }
        }

        const kem = hybridKemDecaps({
            envelopeSuite,
            ctPq,
            ephPk,
            recipientBundle: recipient,
            recipientSkMlkem1024,
            recipientSkX25519,
            contextLabel: 'mailbox',
        });
        transcriptHash = kem.transcriptHash;

        const aad = buildMailboxAad({
            envelopeSuite,
            recipientKeyIdBytes: recipient.keyIdBytes,
            transcriptHash,
        });
        const plaintext = aes256GcmDecrypt({
            key: kem.encKey,
            nonce: kem.encNonce,
            ciphertext: ctAndTag,
            aad,
        });

        const innerCursor = readLpbCursor(plaintext);
        innerPayloadBytes = innerCursor.readLP();
        const innerSig = innerCursor.readLP16();
        innerCursor.assertEOF();

        payload = JSON.parse(bytesToUtf8(innerPayloadBytes));
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw createPqcError('E_DECRYPT_FAILED');
        }
        if (
            payload.version !== 1
            || typeof payload.msgId !== 'string' || payload.msgId.length === 0
            || typeof payload.sentAt !== 'string'
            || typeof payload.senderKeyId !== 'string' || payload.senderKeyId.length === 0
            || typeof payload.msgType !== 'string' || payload.msgType.length === 0
            || payload.body === undefined
        ) {
            throw createPqcError('E_DECRYPT_FAILED');
        }

        const embeddedBytes = typeof payload.senderPubKeyBundle === 'string'
            ? base64ToBytes(payload.senderPubKeyBundle)
            : undefined;

        if (pinnedSenderBundle !== undefined) {
            signerBundle = normalizeBundle(pinnedSenderBundle, 'pinnedSenderBundle');
        } else if (typeof resolveSenderBundle === 'function') {
            const resolved = resolveSenderBundle(payload.senderKeyId, embeddedBytes);
            if (!resolved) {
                throw createPqcError('E_DECRYPT_FAILED');
            }
            signerBundle = normalizeBundle(resolved, 'resolvedSenderBundle');
        } else if (embeddedBytes !== undefined) {
            signerBundle = decodePublicKeyBundle(embeddedBytes);
        } else {
            throw createPqcError('E_DECRYPT_FAILED');
        }

        // Bind senderKeyId to signerBundle (constant-time comparison on UTF-8 bytes)
        if (!constantTimeEqual(utf8ToBytes(signerBundle.keyIdStr), utf8ToBytes(payload.senderKeyId))) {
            throw createPqcError('E_DECRYPT_FAILED');
        }

        // §1.2 rule 3: strict-cnsa2 clients MUST NOT accept signatures from a 0x01 bundle
        if (recipient.bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1
            && signerBundle.bundleSuite !== SUITE_IDS.PQC_STRICT_CNSA2_V1) {
            throw createPqcError('E_DECRYPT_FAILED');
        }

        const sigM = buildMailboxSigInput({
            envelopeSuite,
            senderBundleSuite: signerBundle.bundleSuite,
            recipientKeyIdBytes: recipient.keyIdBytes,
            transcriptHash,
            innerPayloadBytes,
        });
        const sigOk = verifyBundleDetached({
            signerBundle,
            message: sigM,
            signature: innerSig,
            ctx: CTX_MAILBOX_INNER,
        });
        if (!sigOk) {
            throw createPqcError('E_DECRYPT_FAILED');
        }
    } catch (_) {
        throw createPqcError('E_DECRYPT_FAILED');
    }

    let delayed = false;
    if (!skipReplayCheck) {
        const check = validateReplayAndAge({
            senderKeyId: payload.senderKeyId,
            msgId: payload.msgId,
            sentAt: payload.sentAt,
            replayStore,
            nowMs,
            retentionWindowMs,
            delayedThresholdMs,
            maxClockSkewMs,
        });
        delayed = check.delayed;
    }

    return {
        version: PROTOCOL_VERSION,
        envelopeSuite,
        payload,
        innerPayloadBytes,
        senderBundle: signerBundle,
        senderKeyId: payload.senderKeyId,
        transcriptHash,
        delayed,
        hasWriteGateSig,
    };
}
