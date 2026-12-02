// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Post-Quantum Pad, File, and Native ChainPad Cryptography (Universal ESM).
 *
 * Implements QUANTUM_RESISTANT_CRYPTPAD_SPEC.md:
 *   - §4.1.2 Plaintext-header (34 B) chunked AES-256-GCM files + whole-blob SHA-384
 *   - §4.2.1 Suite-tagged /4h/ (0x01 hybrid) & /4s/ (0x02 strict) URL identifiers
 *   - §4.2.2 Password stretching (scrypt N=32768,r=8,p=1 for /4h/; PBKDF2-SHA-512 600k for /4s/)
 *   - §4.2.3 Deterministic document, form, and file key schedules + constant-time <vkCommit>
 *   - §4.4.1 Per-message ML-DSA-87 (+ Ed25519) ChainPad wire frames (4,753 B / 4,689 B overhead)
 *           and SHA-384 patch hashing (96 lowercase hex chars, avgSyncMilliseconds = 500)
 */

import {
    AES_256_GCM_KEY_BYTES,
    AES_256_GCM_TAG_BYTES,
    base64ToBytes,
    base64UrlToBytes,
    bytesToBase64,
    bytesToBase64Url,
    bytesToHex,
    bytesToUtf8,
    constantTimeEqual,
    createPqcError,
    ed25519KeyGen,
    hexToBytes,
    hkdfSha512,
    mlDsa87KeyGen,
    mlKem1024KeyGen,
    pbkdf2Sha512,
    pbkdf2Sha512Async,
    randomBytes,
    scryptKdf,
    scryptKdfAsync,
    sha384,
    utf8ToBytes,
    x25519KeyGen,
} from './pqc-provider.mjs';

import {
    AEAD_FRAME_OVERHEAD_BYTES,
    ALLOWED_ENVELOPE_MASK,
    FILE_HEADER_PREFIX_BYTES,
    FRAME_TYPES,
    HYBRID_SIGNATURE_BYTES,
    KEY_ROLES,
    LP,
    LP16,
    PROTOCOL_VERSION,
    STRICT_SIGNATURE_BYTES,
    SUITE_IDS,
    computeKeyId,
    concatBytes,
    decodeFileHeaderPrefix,
    decodePublicKeyBundle,
    decryptAeadFrame,
    decryptFileChunk,
    deriveFileKey,
    encodeFileHeaderPrefix,
    encodePublicKeyBundle,
    encryptAeadFrame,
    encryptFileChunk,
    readLpbCursor,
    signBundleDetached,
    u8,
    u32,
    verifyBundleDetached,
} from './pqc-envelope.mjs';

export const URL_VERSIONS = Object.freeze({
    HYBRID: '4h',
    STRICT: '4s',
});

export const PQC_SEED_BYTES = 32;
export const PQC_VK_COMMIT_BYTES = 32;
export const PQC_BASE64URL_32B_CHARS = 43;
export const PQC_CHAINPAD_AVG_SYNC_MS = 500;

export const FILE_PLAIN_CHUNK_BYTES = 128 * 1024;
export const FILE_CIPHER_CHUNK_BYTES = FILE_PLAIN_CHUNK_BYTES + AES_256_GCM_TAG_BYTES;

export const CHAINPAD_HYBRID_OVERHEAD_BYTES = 1 + 4 + AEAD_FRAME_OVERHEAD_BYTES + 2 + HYBRID_SIGNATURE_BYTES; // 4,753 B
export const CHAINPAD_STRICT_OVERHEAD_BYTES = 1 + 4 + AEAD_FRAME_OVERHEAD_BYTES + 2 + STRICT_SIGNATURE_BYTES; // 4,689 B

export const URL_SCRYPT_PARAMS = Object.freeze({
    N: 32768,
    r: 8,
    p: 1,
    dkLen: 32,
});

export const URL_PBKDF2_PARAMS = Object.freeze({
    iterations: 600000,
    dkLen: 32,
});

export const CTX_URL_PWD_SALT = 'pftdocs-pqc-v1:url-pwd-salt';
export const CTX_DOC_MLDSA87_SEED = 'pftdocs-pqc-v1:doc:mldsa87-seed';
export const CTX_DOC_ED25519_SEED = 'pftdocs-pqc-v1:doc:ed25519-seed';
export const CTX_DOC_SECONDARY_SYM = 'pftdocs-pqc-v1:doc:secondary-sym';
export const CTX_DOC_VIEW_SEED = 'pftdocs-pqc-v1:doc:view-seed';
export const CTX_DOC_CHAN_ID = 'pftdocs-pqc-v1:doc:chan-id';
export const CTX_DOC_CONTENT_KEY = 'pftdocs-pqc-v1:doc:content-key';

export const CTX_FORM_MLKEM1024_SEED = 'pftdocs-pqc-v1:form:mlkem1024-seed';
export const CTX_FORM_X25519_SEED = 'pftdocs-pqc-v1:form:x25519-seed';
export const CTX_FORM_SUBMIT_MLDSA = 'pftdocs-pqc-v1:form:submit-mldsa';
export const CTX_FORM_SUBMIT_ED25519 = 'pftdocs-pqc-v1:form:submit-ed25519';

export const CTX_FILE_CHAN_ID = 'pftdocs-pqc-v1:file:chan-id';
export const CTX_FILE_MASTER_KEY = 'pftdocs-pqc-v1:file:master-key';

export const CTX_CHAINPAD_MSG = 'pftdocs-pqc-v1:chainpad-msg';

const EMPTY_BYTES = new Uint8Array(0);
const ZERO_PWD_KEY = new Uint8Array(32);

// ---------------------------------------------------------------------------
// Suite & Encoding Helpers
// ---------------------------------------------------------------------------

export function isPqcUrlVersion(version) {
    return version === URL_VERSIONS.HYBRID || version === URL_VERSIONS.STRICT;
}

export function resolveUrlSuite(suiteOrVersion) {
    if (suiteOrVersion === SUITE_IDS.PQC_HYBRID_CNSA2_V1 || suiteOrVersion === URL_VERSIONS.HYBRID) {
        return SUITE_IDS.PQC_HYBRID_CNSA2_V1;
    }
    if (suiteOrVersion === SUITE_IDS.PQC_STRICT_CNSA2_V1 || suiteOrVersion === URL_VERSIONS.STRICT) {
        return SUITE_IDS.PQC_STRICT_CNSA2_V1;
    }
    throw new RangeError(`unsupported PQC URL suite/version: ${suiteOrVersion}`);
}

export function suiteToUrlVersion(suiteId) {
    const resolved = resolveUrlSuite(suiteId);
    return resolved === SUITE_IDS.PQC_HYBRID_CNSA2_V1 ? URL_VERSIONS.HYBRID : URL_VERSIONS.STRICT;
}

export function isValidBase64Url32(str) {
    if (typeof str !== 'string' || str.length !== PQC_BASE64URL_32B_CHARS) {
        return false;
    }
    try {
        return base64UrlToBytes(str).length === PQC_SEED_BYTES;
    } catch (_) {
        return false;
    }
}

function normalizeSeed32(seed, keyStr, label, generateIfMissing) {
    if (seed !== undefined && seed !== null) {
        if (!(seed instanceof Uint8Array) || seed.length !== PQC_SEED_BYTES) {
            throw new RangeError(`${label} must be ${PQC_SEED_BYTES} bytes`);
        }
        return seed.slice();
    }
    if (keyStr !== undefined && keyStr !== null && keyStr !== '') {
        if (typeof keyStr !== 'string' || keyStr.length !== PQC_BASE64URL_32B_CHARS) {
            throw new RangeError(`${label} string must be ${PQC_BASE64URL_32B_CHARS} base64url chars`);
        }
        const decoded = base64UrlToBytes(keyStr);
        if (decoded.length !== PQC_SEED_BYTES) {
            throw new RangeError(`${label} decoded length must be ${PQC_SEED_BYTES} bytes`);
        }
        return decoded;
    }
    if (generateIfMissing) {
        return randomBytes(PQC_SEED_BYTES);
    }
    throw new RangeError(`${label} is required`);
}

function normalizePassword(password) {
    if (password === undefined || password === null) {
        return null;
    }
    if (typeof password === 'string') {
        return password.length === 0 ? null : utf8ToBytes(password);
    }
    if (password instanceof Uint8Array) {
        return password.length === 0 ? null : password;
    }
    throw new TypeError('password must be a string, Uint8Array, or undefined');
}

function normalizeBundleInput(bundleInput) {
    if (bundleInput instanceof Uint8Array) {
        return decodePublicKeyBundle(bundleInput);
    }
    if (typeof bundleInput === 'string') {
        return decodePublicKeyBundle(base64ToBytes(bundleInput));
    }
    if (bundleInput && typeof bundleInput === 'object') {
        if (bundleInput.raw instanceof Uint8Array) {
            return decodePublicKeyBundle(bundleInput.raw);
        }
        return decodePublicKeyBundle(encodePublicKeyBundle(bundleInput));
    }
    throw new TypeError('validateKeyBundle must be a Uint8Array, base64 string, or bundle object');
}

// ---------------------------------------------------------------------------
// §4.2.2 Password Stretching
// ---------------------------------------------------------------------------

export function computeUrlPwdSalt(seedBytes) {
    if (!(seedBytes instanceof Uint8Array) || seedBytes.length !== PQC_SEED_BYTES) {
        throw new RangeError(`seedBytes must be ${PQC_SEED_BYTES} bytes`);
    }
    const input = concatBytes(LP(CTX_URL_PWD_SALT), LP(seedBytes));
    return sha384(input).slice(0, 32);
}

export function stretchUrlPassword({ urlSuite, seedBytes, password }) {
    const suite = resolveUrlSuite(urlSuite);
    const pwBytes = normalizePassword(password);
    if (!pwBytes) {
        return ZERO_PWD_KEY.slice();
    }
    const pwdSalt = computeUrlPwdSalt(seedBytes);
    if (suite === SUITE_IDS.PQC_HYBRID_CNSA2_V1) {
        return scryptKdf({
            password: pwBytes,
            salt: pwdSalt,
            N: URL_SCRYPT_PARAMS.N,
            r: URL_SCRYPT_PARAMS.r,
            p: URL_SCRYPT_PARAMS.p,
            dkLen: URL_SCRYPT_PARAMS.dkLen,
        });
    }
    return pbkdf2Sha512({
        password: pwBytes,
        salt: pwdSalt,
        iterations: URL_PBKDF2_PARAMS.iterations,
        dkLen: URL_PBKDF2_PARAMS.dkLen,
    });
}

export async function stretchUrlPasswordAsync({ urlSuite, seedBytes, password }) {
    const suite = resolveUrlSuite(urlSuite);
    const pwBytes = normalizePassword(password);
    if (!pwBytes) {
        return ZERO_PWD_KEY.slice();
    }
    const pwdSalt = computeUrlPwdSalt(seedBytes);
    if (suite === SUITE_IDS.PQC_HYBRID_CNSA2_V1) {
        return scryptKdfAsync({
            password: pwBytes,
            salt: pwdSalt,
            N: URL_SCRYPT_PARAMS.N,
            r: URL_SCRYPT_PARAMS.r,
            p: URL_SCRYPT_PARAMS.p,
            dkLen: URL_SCRYPT_PARAMS.dkLen,
        });
    }
    return pbkdf2Sha512Async({
        password: pwBytes,
        salt: pwdSalt,
        iterations: URL_PBKDF2_PARAMS.iterations,
        dkLen: URL_PBKDF2_PARAMS.dkLen,
    });
}

// ---------------------------------------------------------------------------
// §4.2.3 <vkCommit> & Deterministic Document / Form / File Key Schedules
// ---------------------------------------------------------------------------

export function computeVkCommit(bundleOrBytes) {
    let raw;
    if (bundleOrBytes instanceof Uint8Array) {
        raw = bundleOrBytes;
    } else if (typeof bundleOrBytes === 'string') {
        raw = base64ToBytes(bundleOrBytes);
    } else if (bundleOrBytes && bundleOrBytes.raw instanceof Uint8Array) {
        raw = bundleOrBytes.raw;
    } else if (bundleOrBytes && typeof bundleOrBytes === 'object') {
        raw = encodePublicKeyBundle(bundleOrBytes);
    } else {
        throw new TypeError('computeVkCommit expects a canonicalPublicKeyBundle Uint8Array, base64 string, or object');
    }
    const vkCommitBytes = sha384(raw).slice(0, PQC_VK_COMMIT_BYTES);
    const vkCommitStr = bytesToBase64Url(vkCommitBytes);
    return { vkCommitBytes, vkCommitStr };
}

/**
 * Constant-time §4.2.3 viewer/respondent key-binding verification.
 * Verifies SHA-384(validateKeyBundle)[0..32] === decodeBase64Url(vkCommit)
 * and bundleSuite === expectedSuite. Fails closed with E_VALIDATE_KEY_MISMATCH.
 */
export function verifyVkCommit({ validateKeyBundle, vkCommit, expectedSuite }) {
    let decoded;
    try {
        decoded = normalizeBundleInput(validateKeyBundle);
    } catch (_) {
        throw createPqcError('E_VALIDATE_KEY_MISMATCH', 'Invalid or missing validateKeyBundle');
    }

    if (expectedSuite !== undefined && expectedSuite !== null) {
        let resolvedExpected;
        try {
            resolvedExpected = resolveUrlSuite(expectedSuite);
        } catch (_) {
            throw createPqcError('E_VALIDATE_KEY_MISMATCH', 'Invalid expected suite');
        }
        if (decoded.bundleSuite !== resolvedExpected) {
            throw createPqcError(
                'E_VALIDATE_KEY_MISMATCH',
                `validateKeyBundle suite 0x${decoded.bundleSuite.toString(16)} does not match URL suite 0x${resolvedExpected.toString(16)}`
            );
        }
    }

    let expectedBytes;
    try {
        if (vkCommit instanceof Uint8Array) {
            expectedBytes = vkCommit;
        } else if (typeof vkCommit === 'string' && vkCommit.length === PQC_BASE64URL_32B_CHARS) {
            expectedBytes = base64UrlToBytes(vkCommit);
        } else {
            throw createPqcError('E_VALIDATE_KEY_MISMATCH', 'Invalid vkCommit encoding');
        }
        if (expectedBytes.length !== PQC_VK_COMMIT_BYTES) {
            throw createPqcError('E_VALIDATE_KEY_MISMATCH', 'Invalid vkCommit byte length');
        }
    } catch (err) {
        if (err && err.code === 'E_VALIDATE_KEY_MISMATCH') {
            throw err;
        }
        throw createPqcError('E_VALIDATE_KEY_MISMATCH', 'Failed to decode vkCommit');
    }

    const actualBytes = sha384(decoded.raw).slice(0, PQC_VK_COMMIT_BYTES);
    if (!constantTimeEqual(actualBytes, expectedBytes)) {
        throw createPqcError('E_VALIDATE_KEY_MISMATCH', 'validateKeyBundle does not match URL vkCommit');
    }

    return decoded;
}

export function deriveDocumentViewKeys({
    urlSuite = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
    viewKeyStr,
    viewSeed,
    password,
    vkCommit,
    docType = 'pad',
}) {
    const suite = resolveUrlSuite(urlSuite);
    const version = suiteToUrlVersion(suite);
    const isHybrid = suite === SUITE_IDS.PQC_HYBRID_CNSA2_V1;
    const seedBytes = normalizeSeed32(viewSeed, viewKeyStr, 'viewSeed', false);
    const canonicalViewKeyStr = bytesToBase64Url(seedBytes);

    if (vkCommit !== undefined && vkCommit !== null && vkCommit !== '') {
        if (!isValidBase64Url32(vkCommit)) {
            throw createPqcError('E_VALIDATE_KEY_MISMATCH', 'vkCommit must be 43-char base64url (32 bytes)');
        }
    }

    const pwdSaltView = computeUrlPwdSalt(seedBytes);
    const pwdKeyView = stretchUrlPassword({ urlSuite: suite, seedBytes, password });

    const chanIdBytes = hkdfSha512({
        salt: pwdKeyView,
        ikm: seedBytes,
        info: LP(CTX_DOC_CHAN_ID),
        len: 16,
    });
    const chanIdHex = bytesToHex(chanIdBytes);
    const contentKey = hkdfSha512({
        salt: pwdKeyView,
        ikm: seedBytes,
        info: LP(CTX_DOC_CONTENT_KEY),
        len: AES_256_GCM_KEY_BYTES,
    });

    const out = {
        isPqc: true,
        version,
        suite,
        docType,
        viewSeed: seedBytes,
        viewKeyStr: canonicalViewKeyStr,
        vkCommit: vkCommit || undefined,
        pwdSaltView,
        pwdKeyView,
        chanIdBytes,
        chanIdHex,
        chanId: chanIdHex,
        contentKey,
        cryptKey: contentKey,
    };

    if (docType === 'form') {
        const formSubMldsaSeed = hkdfSha512({
            salt: pwdKeyView,
            ikm: seedBytes,
            info: LP(CTX_FORM_SUBMIT_MLDSA),
            len: 32,
        });
        const submitMldsaKp = mlDsa87KeyGen(formSubMldsaSeed);
        const formSubEd25519Seed = isHybrid
            ? hkdfSha512({
                salt: pwdKeyView,
                ikm: seedBytes,
                info: LP(CTX_FORM_SUBMIT_ED25519),
                len: 32,
            })
            : null;
        const submitEd25519Kp = isHybrid ? ed25519KeyGen(formSubEd25519Seed) : null;

        const submitValidateBundle = encodePublicKeyBundle({
            bundleSuite: suite,
            keyRole: KEY_ROLES.CHANNEL_WRITE,
            allowedEnvelopeMask: isHybrid
                ? ALLOWED_ENVELOPE_MASK.HYBRID_AND_STRICT
                : ALLOWED_ENVELOPE_MASK.STRICT,
            pkMlkem1024: EMPTY_BYTES,
            pkX25519: EMPTY_BYTES,
            pkMldsa87: submitMldsaKp.publicKey,
            pkEd25519: submitEd25519Kp ? submitEd25519Kp.publicKey : EMPTY_BYTES,
        });
        const { keyIdBytes: submitValidateKeyIdBytes, keyIdStr: submitValidateKeyId } = computeKeyId(submitValidateBundle);

        out.formSubMldsaSeed = formSubMldsaSeed;
        out.formSubEd25519Seed = formSubEd25519Seed;
        out.submitSkMldsa87 = submitMldsaKp.secretKey;
        out.submitPkMldsa87 = submitMldsaKp.publicKey;
        out.submitSkEd25519 = submitEd25519Kp ? submitEd25519Kp.secretKey : null;
        out.submitPkEd25519 = submitEd25519Kp ? submitEd25519Kp.publicKey : null;
        out.submitValidateBundle = submitValidateBundle;
        out.submitValidateBundleBase64 = bytesToBase64(submitValidateBundle);
        out.submitValidateKeyId = submitValidateKeyId;
        out.submitValidateKeyIdBytes = submitValidateKeyIdBytes;
    }

    return out;
}

export function deriveDocumentEditKeys({
    urlSuite = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
    editKeyStr,
    editSeed,
    password,
    docType = 'pad',
} = {}) {
    const suite = resolveUrlSuite(urlSuite);
    const version = suiteToUrlVersion(suite);
    const isHybrid = suite === SUITE_IDS.PQC_HYBRID_CNSA2_V1;
    const seedBytes = normalizeSeed32(editSeed, editKeyStr, 'editSeed', true);
    const canonicalEditKeyStr = bytesToBase64Url(seedBytes);

    const pwdSaltEdit = computeUrlPwdSalt(seedBytes);
    const pwdKeyEdit = stretchUrlPassword({ urlSuite: suite, seedBytes, password });

    const mldsaSeed = hkdfSha512({
        salt: pwdKeyEdit,
        ikm: seedBytes,
        info: LP(CTX_DOC_MLDSA87_SEED),
        len: 32,
    });
    const ed25519Seed = isHybrid
        ? hkdfSha512({
            salt: pwdKeyEdit,
            ikm: seedBytes,
            info: LP(CTX_DOC_ED25519_SEED),
            len: 32,
        })
        : null;
    const secondaryKey = hkdfSha512({
        salt: pwdKeyEdit,
        ikm: seedBytes,
        info: LP(CTX_DOC_SECONDARY_SYM),
        len: 32,
    });
    const viewSeed = hkdfSha512({
        salt: pwdKeyEdit,
        ikm: seedBytes,
        info: LP(CTX_DOC_VIEW_SEED),
        len: 32,
    });

    const mldsaKp = mlDsa87KeyGen(mldsaSeed);
    const ed25519Kp = isHybrid ? ed25519KeyGen(ed25519Seed) : null;

    let formKemSeed = null;
    let formKemKp = null;
    let formX25519Seed = null;
    let formX25519Kp = null;
    if (docType === 'form') {
        formKemSeed = hkdfSha512({
            salt: pwdKeyEdit,
            ikm: seedBytes,
            info: LP(CTX_FORM_MLKEM1024_SEED),
            len: 64,
        });
        formKemKp = mlKem1024KeyGen(formKemSeed);
        if (isHybrid) {
            formX25519Seed = hkdfSha512({
                salt: pwdKeyEdit,
                ikm: seedBytes,
                info: LP(CTX_FORM_X25519_SEED),
                len: 32,
            });
            formX25519Kp = x25519KeyGen(formX25519Seed);
        }
    }

    const keyRole = docType === 'form' ? KEY_ROLES.FORM_CHANNEL : KEY_ROLES.CHANNEL_WRITE;
    const validateKeyBundle = encodePublicKeyBundle({
        bundleSuite: suite,
        keyRole,
        allowedEnvelopeMask: isHybrid
            ? ALLOWED_ENVELOPE_MASK.HYBRID_AND_STRICT
            : ALLOWED_ENVELOPE_MASK.STRICT,
        pkMlkem1024: formKemKp ? formKemKp.publicKey : EMPTY_BYTES,
        pkX25519: formX25519Kp ? formX25519Kp.publicKey : EMPTY_BYTES,
        pkMldsa87: mldsaKp.publicKey,
        pkEd25519: ed25519Kp ? ed25519Kp.publicKey : EMPTY_BYTES,
    });

    const { keyIdBytes: validateKeyIdBytes, keyIdStr: validateKeyId } = computeKeyId(validateKeyBundle);
    const { vkCommitBytes, vkCommitStr: vkCommit } = computeVkCommit(validateKeyBundle);

    const viewKeys = deriveDocumentViewKeys({
        urlSuite: suite,
        viewSeed,
        password,
        vkCommit,
        docType,
    });

    const validateKeyBundleBase64 = bytesToBase64(validateKeyBundle);

    const out = {
        ...viewKeys,
        version,
        suite,
        editSeed: seedBytes,
        editKeyStr: canonicalEditKeyStr,
        pwdSaltEdit,
        pwdKeyEdit,
        mldsaSeed,
        ed25519Seed,
        secondaryKey,
        skMldsa87: mldsaKp.secretKey,
        pkMldsa87: mldsaKp.publicKey,
        skEd25519: ed25519Kp ? ed25519Kp.secretKey : null,
        pkEd25519: ed25519Kp ? ed25519Kp.publicKey : null,
        validateKeyBundle,
        validateKeyBundleBase64,
        validateKey: validateKeyBundleBase64,
        validateKeyId,
        validateKeyIdBytes,
        vkCommit,
        vkCommitBytes,
    };

    if (docType === 'form') {
        out.formKemSeed = formKemSeed;
        out.formKemPublicKey = formKemKp.publicKey;
        out.formKemSecretKey = formKemKp.secretKey;
        out.formX25519Seed = formX25519Seed;
        out.formX25519PublicKey = formX25519Kp ? formX25519Kp.publicKey : null;
        out.formX25519SecretKey = formX25519Kp ? formX25519Kp.secretKey : null;
    }

    return out;
}

export function deriveFileKeys({
    urlSuite = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
    fileKeyStr,
    fileSeed,
    password,
} = {}) {
    const suite = resolveUrlSuite(urlSuite);
    const version = suiteToUrlVersion(suite);
    const seedBytes = normalizeSeed32(fileSeed, fileKeyStr, 'fileSeed', true);
    const canonicalFileKeyStr = bytesToBase64Url(seedBytes);

    const pwdSaltFile = computeUrlPwdSalt(seedBytes);
    const pwdKeyFile = stretchUrlPassword({ urlSuite: suite, seedBytes, password });

    const fileChanIdBytes = hkdfSha512({
        salt: pwdKeyFile,
        ikm: seedBytes,
        info: LP(CTX_FILE_CHAN_ID),
        len: 24,
    });
    const fileChanIdHex = bytesToHex(fileChanIdBytes);
    const fileMasterKey = hkdfSha512({
        salt: pwdKeyFile,
        ikm: seedBytes,
        info: LP(CTX_FILE_MASTER_KEY),
        len: AES_256_GCM_KEY_BYTES,
    });

    return {
        isPqc: true,
        version,
        suite,
        fileSeed: seedBytes,
        fileKeyStr: canonicalFileKeyStr,
        pwdSaltFile,
        pwdKeyFile,
        fileChanIdBytes,
        fileChanIdHex,
        chanId: fileChanIdHex,
        chanIdHex: fileChanIdHex,
        fileMasterKey,
        cryptKey: fileMasterKey,
    };
}

// ---------------------------------------------------------------------------
// §4.4.1 Per-Message ML-DSA-87 (+ Ed25519) ChainPad Wire Frames & SHA-384
// ---------------------------------------------------------------------------

export function hashChainpadSha384(text) {
    if (typeof text !== 'string') {
        text = String(text);
    }
    return bytesToHex(sha384(utf8ToBytes(text)));
}

export function isValidSha384Hex(hex) {
    return typeof hex === 'string' && /^[0-9a-f]{96}$/.test(hex);
}

export function detectChainpadFrameType(msg) {
    if (typeof msg === 'string' && msg.indexOf('[4') === 0) {
        return FRAME_TYPES.CHAINPAD_CHECKPOINT;
    }
    if (msg instanceof Uint8Array && msg.length >= 2 && msg[0] === 0x5b && msg[1] === 0x34) {
        return FRAME_TYPES.CHAINPAD_CHECKPOINT;
    }
    return FRAME_TYPES.CHAINPAD_PATCH;
}

export function buildChainpadSigInput({ suiteId, frameType, channelId, aeadFrame }) {
    const suite = resolveUrlSuite(suiteId);
    if (frameType !== FRAME_TYPES.CHAINPAD_PATCH && frameType !== FRAME_TYPES.CHAINPAD_CHECKPOINT) {
        throw new RangeError(`invalid ChainPad frameType: ${frameType}`);
    }
    if (!(aeadFrame instanceof Uint8Array)) {
        throw new TypeError('aeadFrame must be a Uint8Array');
    }
    return concatBytes(
        u8(PROTOCOL_VERSION),
        u8(suite),
        u8(frameType),
        LP(channelId),
        LP(aeadFrame)
    );
}

export function inspectChainpadFrame(frameBytesOrBase64) {
    let wireBytes;
    try {
        wireBytes = typeof frameBytesOrBase64 === 'string'
            ? base64ToBytes(frameBytesOrBase64)
            : frameBytesOrBase64;
        if (!(wireBytes instanceof Uint8Array) || wireBytes.length === 0) {
            throw createPqcError('E_INVALID_MSG', 'Empty or non-binary ChainPad frame');
        }
        const cursor = readLpbCursor(wireBytes);
        const frameType = cursor.readU8();
        if (frameType !== FRAME_TYPES.CHAINPAD_PATCH && frameType !== FRAME_TYPES.CHAINPAD_CHECKPOINT) {
            throw createPqcError('E_INVALID_MSG', `Unsupported ChainPad frameType: ${frameType}`);
        }
        const aeadFrame = cursor.readLP();
        const msgSig = cursor.readLP16();
        cursor.assertEOF();
        return {
            frameType,
            isCheckpoint: frameType === FRAME_TYPES.CHAINPAD_CHECKPOINT,
            aeadFrame,
            msgSig,
            wireBytes,
        };
    } catch (err) {
        if (err && err.code === 'E_INVALID_MSG') {
            throw err;
        }
        throw createPqcError('E_INVALID_MSG', 'Malformed ChainPad PQC wire frame');
    }
}

export function sealChainpadFrame({
    suiteId = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
    channelId,
    contentKey,
    skMldsa87,
    skEd25519,
    plaintext,
    frameType,
    salt,
    sigExtraEntropy,
}) {
    const suite = resolveUrlSuite(suiteId);
    const resolvedFrameType = frameType === undefined
        ? detectChainpadFrameType(plaintext)
        : frameType;
    if (
        resolvedFrameType !== FRAME_TYPES.CHAINPAD_PATCH
        && resolvedFrameType !== FRAME_TYPES.CHAINPAD_CHECKPOINT
    ) {
        throw new RangeError(`ChainPad frameType must be 0x01 or 0x02 (got ${resolvedFrameType})`);
    }
    const plaintextBytes = typeof plaintext === 'string'
        ? utf8ToBytes(plaintext)
        : plaintext;
    if (!(plaintextBytes instanceof Uint8Array)) {
        throw new TypeError('plaintext must be a UTF-8 string or Uint8Array');
    }

    const aeadFrame = encryptAeadFrame({
        envelopeSuite: suite,
        frameType: resolvedFrameType,
        channelId,
        extraContext: EMPTY_BYTES,
        masterSymKey: contentKey,
        plaintext: plaintextBytes,
        salt,
    });

    const msgM = buildChainpadSigInput({
        suiteId: suite,
        frameType: resolvedFrameType,
        channelId,
        aeadFrame,
    });
    const msgSig = signBundleDetached({
        bundleSuite: suite,
        skMldsa87,
        skEd25519,
        message: msgM,
        ctx: CTX_CHAINPAD_MSG,
        extraEntropy: sigExtraEntropy,
    });

    const frame = concatBytes(
        u8(resolvedFrameType),
        LP(aeadFrame),
        LP16(msgSig)
    );

    return {
        frame,
        frameBase64: bytesToBase64(frame),
        frameType: resolvedFrameType,
        isCheckpoint: resolvedFrameType === FRAME_TYPES.CHAINPAD_CHECKPOINT,
        aeadFrame,
        msgSig,
    };
}

export function verifyChainpadFrameSignature({
    frame,
    suiteId,
    channelId,
    validateKeyBundle,
    vkCommit,
}) {
    const suite = resolveUrlSuite(suiteId);

    // Mandatory §4.2.3 constant-time <vkCommit> & bundleSuite verification FIRST
    let bundle;
    if (vkCommit !== undefined && vkCommit !== null && vkCommit !== '') {
        bundle = verifyVkCommit({
            validateKeyBundle,
            vkCommit,
            expectedSuite: suite,
        });
    } else {
        try {
            bundle = normalizeBundleInput(validateKeyBundle);
        } catch (_) {
            throw createPqcError('E_VALIDATE_KEY_MISMATCH', 'Invalid or missing validateKeyBundle');
        }
        if (bundle.bundleSuite !== suite) {
            throw createPqcError('E_VALIDATE_KEY_MISMATCH', 'validateKeyBundle suite mismatch');
        }
    }

    const parsed = inspectChainpadFrame(frame);
    if (
        parsed.aeadFrame.length < AEAD_FRAME_OVERHEAD_BYTES
        || parsed.aeadFrame[0] !== PROTOCOL_VERSION
        || parsed.aeadFrame[1] !== suite
        || parsed.aeadFrame[2] !== parsed.frameType
    ) {
        throw createPqcError('E_INVALID_MSG', 'ChainPad AEAD header does not match outer frame or suite');
    }

    const msgM = buildChainpadSigInput({
        suiteId: suite,
        frameType: parsed.frameType,
        channelId,
        aeadFrame: parsed.aeadFrame,
    });

    const sigOk = verifyBundleDetached({
        signerBundle: bundle,
        message: msgM,
        signature: parsed.msgSig,
        ctx: CTX_CHAINPAD_MSG,
    });
    if (!sigOk) {
        throw createPqcError('E_INVALID_MSG', 'ChainPad message signature verification failed');
    }

    return {
        ...parsed,
        bundle,
    };
}

export function openChainpadFrame({
    frame,
    suiteId,
    channelId,
    contentKey,
    validateKeyBundle,
    vkCommit,
}) {
    const verified = verifyChainpadFrameSignature({
        frame,
        suiteId,
        channelId,
        validateKeyBundle,
        vkCommit,
    });

    const decrypted = decryptAeadFrame({
        frame: verified.aeadFrame,
        expectedEnvelopeSuite: resolveUrlSuite(suiteId),
        expectedFrameType: verified.frameType,
        channelId,
        extraContext: EMPTY_BYTES,
        masterSymKey: contentKey,
    });

    return {
        frameType: verified.frameType,
        isCheckpoint: verified.isCheckpoint,
        plaintextBytes: decrypted.plaintext,
        plaintext: bytesToUtf8(decrypted.plaintext),
        bundle: verified.bundle,
    };
}

// ---------------------------------------------------------------------------
// §4.1.2 Plaintext-Header Chunked AES-256-GCM File Encryption & Decryption
// ---------------------------------------------------------------------------

export function computePqcFileEncryptedSize(plaintextByteLength, metadata, chunkSize = FILE_PLAIN_CHUNK_BYTES) {
    if (!Number.isInteger(plaintextByteLength) || plaintextByteLength < 0) {
        throw new RangeError('plaintextByteLength must be a non-negative integer');
    }
    const metaBytes = metadata instanceof Uint8Array
        ? metadata
        : utf8ToBytes(JSON.stringify(metadata || {}));
    const bodyChunks = plaintextByteLength === 0 ? 0 : Math.ceil(plaintextByteLength / chunkSize);
    return FILE_HEADER_PREFIX_BYTES
        + 4
        + metaBytes.length + AES_256_GCM_TAG_BYTES
        + plaintextByteLength
        + (bodyChunks * AES_256_GCM_TAG_BYTES);
}

export function encryptPqcFile({
    plaintext = EMPTY_BYTES,
    metadata = {},
    fileMasterKey,
    fileChanId,
    envelopeSuite = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
    fileSalt,
    chunkSize = FILE_PLAIN_CHUNK_BYTES,
}) {
    const suite = resolveUrlSuite(envelopeSuite);
    if (!(plaintext instanceof Uint8Array)) {
        throw new TypeError('plaintext must be a Uint8Array');
    }
    if (!Number.isInteger(chunkSize) || chunkSize < 1) {
        throw new RangeError('chunkSize must be a positive integer');
    }
    const metadataBytes = metadata instanceof Uint8Array
        ? metadata
        : utf8ToBytes(JSON.stringify(metadata));

    const salt = fileSalt === undefined ? randomBytes(32) : fileSalt;
    const fileHeaderPrefix = encodeFileHeaderPrefix({
        envelopeSuite: suite,
        fileSalt: salt,
    });
    const fileKey = deriveFileKey({
        fileMasterKey,
        fileSalt: salt,
        fileChanId,
    });

    const hasBody = plaintext.length > 0;
    const chunk0 = encryptFileChunk({
        fileHeaderPrefix,
        fileKey,
        fileChanId,
        chunkIndex: 0,
        isFinal: !hasBody,
        plaintext: metadataBytes,
    });

    const wireParts = [fileHeaderPrefix, u32(chunk0.length), chunk0];
    let chunkCount = 1;

    if (hasBody) {
        const bodyChunks = Math.ceil(plaintext.length / chunkSize);
        for (let i = 1; i <= bodyChunks; i += 1) {
            const start = (i - 1) * chunkSize;
            const end = Math.min(start + chunkSize, plaintext.length);
            const slice = plaintext.subarray(start, end);
            const box = encryptFileChunk({
                fileHeaderPrefix,
                fileKey,
                fileChanId,
                chunkIndex: i,
                isFinal: i === bodyChunks,
                plaintext: slice,
            });
            wireParts.push(box);
            chunkCount += 1;
        }
    }

    const wire = concatBytes(...wireParts);
    const sha384Bytes = sha384(wire);
    const sha384Hex = bytesToHex(sha384Bytes);

    return {
        wire,
        sha384Bytes,
        sha384Hex,
        fileKey,
        fileHeaderPrefix,
        envelopeSuite: suite,
        chunkCount,
    };
}

export function decryptPqcFile({
    wire,
    fileMasterKey,
    fileChanId,
    expectedSuite,
    expectedSha384,
    chunkSize = FILE_PLAIN_CHUNK_BYTES,
}) {
    if (!(wire instanceof Uint8Array)) {
        throw createPqcError('E_DECRYPT_FAILED', 'wire must be a Uint8Array');
    }
    if (!Number.isInteger(chunkSize) || chunkSize < 1) {
        throw new RangeError('chunkSize must be a positive integer');
    }

    const sha384Bytes = sha384(wire);
    const sha384Hex = bytesToHex(sha384Bytes);

    if (expectedSha384 !== undefined && expectedSha384 !== null) {
        let expectedBytes;
        try {
            expectedBytes = typeof expectedSha384 === 'string'
                ? hexToBytes(expectedSha384)
                : expectedSha384;
        } catch (_) {
            throw createPqcError('E_FILE_HASH_MISMATCH', 'Invalid expectedSha384 digest');
        }
        if (!(expectedBytes instanceof Uint8Array) || !constantTimeEqual(sha384Bytes, expectedBytes)) {
            throw createPqcError('E_FILE_HASH_MISMATCH', 'Uploaded file SHA-384 digest mismatch');
        }
    }

    if (wire.length < FILE_HEADER_PREFIX_BYTES + 4 + AES_256_GCM_TAG_BYTES) {
        throw createPqcError('E_DECRYPT_FAILED', 'Encrypted file wire buffer too short');
    }

    const header = decodeFileHeaderPrefix(wire);
    if (expectedSuite !== undefined && expectedSuite !== null) {
        const resolvedExpected = resolveUrlSuite(expectedSuite);
        if (header.envelopeSuite !== resolvedExpected) {
            throw createPqcError('E_DECRYPT_FAILED', 'Encrypted file suite mismatch');
        }
    }

    const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
    const chunk0Len = view.getUint32(FILE_HEADER_PREFIX_BYTES, false);
    const chunk0Start = FILE_HEADER_PREFIX_BYTES + 4;
    const chunk0End = chunk0Start + chunk0Len;
    if (chunk0Len < AES_256_GCM_TAG_BYTES || chunk0End > wire.length) {
        throw createPqcError('E_DECRYPT_FAILED', 'Invalid chunk 0 length prefix');
    }

    const fileKey = deriveFileKey({
        fileMasterKey,
        fileSalt: header.fileSalt,
        fileChanId,
    });

    const chunk0Cipher = wire.subarray(chunk0Start, chunk0End);
    const bodyBytes = wire.subarray(chunk0End);
    const hasBody = bodyBytes.length > 0;

    const metadataBytes = decryptFileChunk({
        fileHeaderPrefix: header.fileHeaderPrefix,
        fileKey,
        fileChanId,
        chunkIndex: 0,
        isFinal: !hasBody,
        ciphertext: chunk0Cipher,
    });

    let metadata;
    try {
        metadata = JSON.parse(bytesToUtf8(metadataBytes));
    } catch (_) {
        throw createPqcError('E_DECRYPT_FAILED', 'Invalid JSON in decrypted file metadata chunk');
    }

    if (!hasBody) {
        return {
            metadata,
            metadataBytes,
            content: new Uint8Array(0),
            sha384Bytes,
            sha384Hex,
            envelopeSuite: header.envelopeSuite,
            chunkCount: 1,
        };
    }

    const cipherChunkSize = chunkSize + AES_256_GCM_TAG_BYTES;
    const bodyChunkCount = Math.ceil(bodyBytes.length / cipherChunkSize);
    const plainChunks = new Array(bodyChunkCount);
    for (let i = 1; i <= bodyChunkCount; i += 1) {
        const start = (i - 1) * cipherChunkSize;
        const end = Math.min(start + cipherChunkSize, bodyBytes.length);
        const cipherSlice = bodyBytes.subarray(start, end);
        plainChunks[i - 1] = decryptFileChunk({
            fileHeaderPrefix: header.fileHeaderPrefix,
            fileKey,
            fileChanId,
            chunkIndex: i,
            isFinal: i === bodyChunkCount,
            ciphertext: cipherSlice,
        });
    }

    const content = concatBytes(...plainChunks);
    return {
        metadata,
        metadataBytes,
        content,
        sha384Bytes,
        sha384Hex,
        envelopeSuite: header.envelopeSuite,
        chunkCount: bodyChunkCount + 1,
    };
}
