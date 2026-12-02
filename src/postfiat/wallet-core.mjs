// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import sodium from 'libsodium-wrappers';
import * as keypairs from 'ripple-keypairs';
import { Wallet } from 'xrpl';

import {
    ML_KEM_1024_CIPHERTEXT_BYTES,
    X25519_KEY_BYTES,
    aes256GcmDecrypt,
    aes256GcmEncrypt,
    base64ToBytes as pqcBase64ToBytes,
    bytesToBase64 as pqcBytesToBase64,
    bytesToBase64Url,
    bytesToHex as pqcBytesToHex,
    bytesToUtf8,
    constantTimeEqual,
    createPqcError,
    ed25519KeyGen,
    hkdfSha512,
    mlDsa87KeyGen,
    mlKem1024KeyGen,
    pbkdf2Sha512Async,
    randomBytes,
    scryptKdf,
    scryptKdfAsync,
    sha384,
    utf8ToBytes,
    x25519KeyGen,
} from '../common/pqc-provider.mjs';
import {
    ALLOWED_ENVELOPE_MASK,
    FRAME_TYPES,
    KEY_ROLES,
    LP,
    LP16,
    SUITE_IDS,
    SUITE_NAMES,
    canonicalizeJson,
    concatBytes,
    decodePublicKeyBundle,
    decryptAeadFrame,
    encodePublicKeyBundle,
    encryptAeadFrame,
    hybridKemDecaps,
    hybridKemEncaps,
    signBundleDetached,
    u8,
    u32,
    u64,
    verifyBundleDetached,
} from '../common/pqc-envelope.mjs';

export const DEFAULT_DERIVATION_PATH = "m/44'/144'/0'/0/0";
export const DEFAULT_WORD_COUNT = 24;
export const DEFAULT_ENTROPY_BITS = 256;
export const WALLET_VAULT_STORAGE_KEY = 'PFT_wallet_vault';
export const WALLET_VAULT_VERSION = 2;
export const WALLET_VAULT_LEGACY_VERSION = 1;
export const WALLET_VAULT_KDF_ITERATIONS = 250000;
export const WALLET_VAULT_SALT_BYTES = 16;
export const WALLET_VAULT_V2_SALT_BYTES = 32;
export const WALLET_VAULT_IV_BYTES = 12;
export const WALLET_VAULT_SCRYPT_N = 32768;
export const WALLET_VAULT_SCRYPT_R = 8;
export const WALLET_VAULT_SCRYPT_P = 1;
export const WALLET_VAULT_STRICT_PBKDF2_ITERATIONS = 600000;
export const PQC_ACCOUNT_NAMESPACE = 'pftdocs-pqc-v1:account-namespace';
export const PQC_KEM_EPOCH_ROTATION_DAYS = 90;
export const PQC_KEM_EPOCH_GRACE_DAYS = 30;
export const PQC_PATH_B_SCRYPT_PARAMS = Object.freeze({ N: 32768, r: 8, p: 1, dkLen: 32 });
export const PQC_PATH_B_STRICT_PBKDF2_ITERATIONS = 600000;
export const PQC_CTX_LOGIN_BLOCK = 'pftdocs-pqc-v1:login-block';
export const PQC_CTX_KEY_ROTATION = 'pftdocs-pqc-v1:key-rotation';
export const PQC_CTX_TASKNODE_BLOB = 'pftdocs-pqc-v1:tasknode-blob';
export const TASKNODE_ENC_SUITE_V1 = 'ENC_X25519_XCHACHA20P1305';
export const TASKNODE_ENC_SUITE_V2_HYBRID = 'ENC_MLKEM1024_X25519_AES256GCM';
export const TASKNODE_ENC_SUITE_V2_STRICT = 'ENC_MLKEM1024_AES256GCM';
export const TASKNODE_V2_CHANNEL_ID = 'tasknode-v2';
export const SESSION_WALLET_STORAGE_KEY = 'PFT_session_wallet';
export const SESSION_WALLET_DB_NAME = 'postfiat_session_wallet';
export const SESSION_WALLET_DB_VERSION = 1;
export const SESSION_WALLET_STORE = 'session_keys';
export const SESSION_WALLET_RECORD_KEY = 'active';
export const SESSION_WALLET_CHANNEL_NAME = 'PFT_core_wallet_session_channel';
export const SESSION_WALLET_REQUEST = 'PFT_CORE_WALLET_SESSION_REQUEST';
export const SESSION_WALLET_RESPONSE = 'PFT_CORE_WALLET_SESSION_RESPONSE';
export const SESSION_WALLET_REQUEST_TIMEOUT_MS = 800;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
let sessionWalletResponder;

const TASKNODE_ENC_SUITE = TASKNODE_ENC_SUITE_V1;
const ZERO_SALT_32 = new Uint8Array(32);
const EMPTY_BYTES = new Uint8Array(0);
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const PQ_KEY_ID_RE = /^[A-Za-z0-9_-]{64}$/u;
const SHA384_HEX_RE = /^[0-9a-f]{96}$/u;
const TASKNODE_CONTENT_KIND = Object.freeze({
    UNSPECIFIED: 0,
    TASK: 1,
    TASK_UPDATE: 2,
    TASK_SUBMISSION: 3,
    CHAT: 4,
    CONTEXT: 5,
    REWARD: 6,
    POLICY: 7,
    IDENTITY: 8,
    ASSET: 9,
    DOCUMENT: 10,
    SYSTEM: 11,
    TEST: 99,
});
const TASKNODE_KIND_LABELS = Object.freeze(Object.keys(TASKNODE_CONTENT_KIND)
    .reduce((acc, key) => {
        acc[TASKNODE_CONTENT_KIND[key]] = key;
        return acc;
    }, {}));
const TASKNODE_TASK_KINDS = new Set([
    TASKNODE_CONTENT_KIND.TASK,
    TASKNODE_CONTENT_KIND.TASK_UPDATE,
    TASKNODE_CONTENT_KIND.TASK_SUBMISSION,
    TASKNODE_CONTENT_KIND.REWARD,
]);
const RIPPLE_EPOCH_OFFSET = 946684800;
const DEFAULT_TASKNODE_ACCOUNT_TX_LIMIT = 200;
const DEFAULT_TASKNODE_MAX_PAGES = 8;
const DEFAULT_TASKNODE_MAX_TASK_DETAILS = 120;
const DEFAULT_TASKNODE_MAX_CONTEXT_DETAILS = 5;
const DEFAULT_TASKNODE_FETCH_TIMEOUT_MS = 12000;
const TASKNODE_IPFS_CACHE_PREFIX = 'PFT_tasknode_ipfs_json_v1:';
const TASKNODE_IPFS_CACHE_INDEX_KEY = 'PFT_tasknode_ipfs_json_v1:index';
const TASKNODE_IPFS_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_PFT_CURRENCY = 'PFT';
export const DEFAULT_PFT_PAYMENT_FEE_DROPS = '12';
export const DEFAULT_PFT_PAYMENT_LAST_LEDGER_OFFSET = 20;
export const DEFAULT_PFT_DROPS_PER_PFT = 1000000n;
const XRPL_ACCOUNT_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/u;

const getCrypto = () => {
    const cryptoApi = globalThis.crypto;
    if (!cryptoApi?.subtle || typeof cryptoApi.getRandomValues !== 'function') {
        throw new Error('WEB_CRYPTO_UNAVAILABLE');
    }
    return cryptoApi;
};

const getStorage = (storage) => {
    if (storage) { return storage; }
    if (globalThis.localStorage) { return globalThis.localStorage; }
    throw new Error('LOCAL_STORAGE_UNAVAILABLE');
};

const getSessionStorage = (storage) => {
    if (storage) { return storage; }
    if (globalThis.sessionStorage) { return globalThis.sessionStorage; }
    throw new Error('SESSION_STORAGE_UNAVAILABLE');
};

const openSessionDb = () => new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
        reject(new Error('INDEXEDDB_UNAVAILABLE'));
        return;
    }
    const request = indexedDB.open(SESSION_WALLET_DB_NAME, SESSION_WALLET_DB_VERSION);
    request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(SESSION_WALLET_STORE)) {
            db.createObjectStore(SESSION_WALLET_STORE);
        }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});

const transactionRequest = async (mode, handler) => {
    const db = await openSessionDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(SESSION_WALLET_STORE, mode);
        const store = tx.objectStore(SESSION_WALLET_STORE);
        let result = null;
        let settled = false;
        const settle = (fn) => {
            if (settled) { return; }
            settled = true;
            try {
                db.close();
            } catch (err) {
                console.error(err);
            }
            fn();
        };

        tx.oncomplete = () => settle(() => resolve(result));
        tx.onerror = () => settle(() => reject(tx.error ||
            new Error('INDEXEDDB_TRANSACTION_ERROR')));
        tx.onabort = () => settle(() => reject(tx.error ||
            new Error('INDEXEDDB_TRANSACTION_ABORTED')));

        let request;
        try {
            request = handler(store);
        } catch (err) {
            try {
                tx.abort();
            } catch (abortErr) {
                console.error(abortErr);
            }
            settle(() => reject(err));
            return;
        }

        request.onsuccess = () => {
            result = typeof(request.result) === 'undefined' ? null : request.result;
        };
        request.onerror = () => {
            try {
                tx.abort();
            } catch (err) {
                console.error(err);
            }
        };
    });
};

const defaultSessionKeyStore = {
    put: (key) => transactionRequest('readwrite', (store) =>
        store.put(key, SESSION_WALLET_RECORD_KEY)),
    get: () => transactionRequest('readonly', (store) =>
        store.get(SESSION_WALLET_RECORD_KEY)),
    delete: () => transactionRequest('readwrite', (store) =>
        store.delete(SESSION_WALLET_RECORD_KEY)),
};

const getSessionKeyStore = (keyStore) => keyStore || defaultSessionKeyStore;

export const bytesToBase64 = (bytes) => {
    const normalized = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof btoa === 'function') {
        let binary = '';
        for (let i = 0; i < normalized.length; i += 1) {
            binary += String.fromCharCode(normalized[i]);
        }
        return btoa(binary);
    }
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(normalized).toString('base64');
    }
    throw new Error('BASE64_UNAVAILABLE');
};

export const base64ToBytes = (value) => {
    if (typeof atob === 'function') {
        const binary = atob(value);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }
    if (typeof Buffer !== 'undefined') {
        return new Uint8Array(Buffer.from(value, 'base64'));
    }
    throw new Error('BASE64_UNAVAILABLE');
};

export const normalizeMnemonic = (mnemonic) =>
    String(mnemonic || '').trim().toLowerCase().replace(/\s+/g, ' ');

export const createMnemonic = () => generateMnemonic(wordlist, DEFAULT_ENTROPY_BITS);

export const isValidMnemonic = (mnemonic) =>
    validateMnemonic(normalizeMnemonic(mnemonic), wordlist);

const deriveXrplWalletFromMnemonic = (mnemonic) => {
    const normalized = normalizeMnemonic(mnemonic);
    if (!isValidMnemonic(normalized)) {
        throw new Error('INVALID_MNEMONIC');
    }
    return Wallet.fromMnemonic(normalized, {
        mnemonicEncoding: 'bip39',
        derivationPath: DEFAULT_DERIVATION_PATH,
    });
};

export const deriveWalletFromMnemonic = (mnemonic) => {
    const normalized = normalizeMnemonic(mnemonic);
    const wallet = deriveXrplWalletFromMnemonic(normalized);

    return {
        mnemonic: normalized,
        privateKey: wallet.privateKey,
        publicKey: wallet.publicKey,
        address: wallet.classicAddress,
        derivationPath: DEFAULT_DERIVATION_PATH,
    };
};

export const bytesToHex = (bytes) =>
    Array.from(bytes).map((byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase();

const bytesToLowerHex = (bytes) =>
    Array.from(bytes).map((byte) => byte.toString(16).padStart(2, '0')).join('');

const isHex = (value) => typeof value === 'string' && value.length % 2 === 0 &&
    /^[0-9a-fA-F]*$/u.test(value);

const hexToBytes = (value) => {
    if (!isHex(value)) { return null; }
    const bytes = new Uint8Array(value.length / 2);
    for (let i = 0; i < value.length; i += 2) {
        bytes[i / 2] = Number.parseInt(value.slice(i, i + 2), 16);
    }
    return bytes;
};

const hexToUtf8 = (value) => {
    const bytes = hexToBytes(String(value || ''));
    if (!bytes) { return ''; }
    try {
        return textDecoder.decode(bytes);
    } catch (err) {
        return '';
    }
};

const readVarint = (bytes, offset) => {
    let result = 0;
    let shift = 0;
    let pos = offset;
    while (pos < bytes.length) {
        const byte = bytes[pos];
        result |= (byte & 0x7f) << shift;
        pos += 1;
        if ((byte & 0x80) === 0) {
            return { value: result, nextOffset: pos };
        }
        shift += 7;
        if (shift > 35) { return null; }
    }
    return null;
};

const readLengthDelimited = (bytes, offset) => {
    const len = readVarint(bytes, offset);
    if (!len) { return null; }
    const end = len.nextOffset + len.value;
    if (end > bytes.length) { return null; }
    return { data: bytes.subarray(len.nextOffset, end), nextOffset: end };
};

const skipPointerField = (bytes, offset, wireType) => {
    switch (wireType) {
    case 0: {
        const next = readVarint(bytes, offset);
        return next ? next.nextOffset : -1;
    }
    case 1:
        return offset + 8;
    case 2: {
        const field = readLengthDelimited(bytes, offset);
        return field ? field.nextOffset : -1;
    }
    case 5:
        return offset + 4;
    default:
        return -1;
    }
};

const readPointerString = (bytes, offset) => {
    const field = readLengthDelimited(bytes, offset);
    if (!field) { return null; }
    return {
        value: textDecoder.decode(field.data),
        nextOffset: field.nextOffset,
    };
};

export const messageToHex = (message) => bytesToHex(textEncoder.encode(String(message)));

export const signMessage = (mnemonic, message) => {
    const wallet = deriveWalletFromMnemonic(mnemonic);
    const messageHex = messageToHex(message);
    const signature = keypairs.sign(messageHex, wallet.privateKey);

    return {
        address: wallet.address,
        publicKey: wallet.publicKey,
        signature,
        messageHex,
    };
};

export const verifyMessage = ({ message, signature, publicKey, address }) => {
    if (address && keypairs.deriveAddress(publicKey) !== address) {
        return false;
    }
    return keypairs.verify(messageToHex(message), signature, publicKey);
};

const getSodium = async () => {
    await sodium.ready;
    return sodium;
};

const sha256Bytes = async (bytes) => {
    if (globalThis.crypto?.subtle?.digest) {
        const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
        return new Uint8Array(hash);
    }
    const libsodium = await getSodium();
    return libsodium.crypto_generichash(32, bytes);
};

const deriveTaskNodeSeedBytes = async (mnemonic) => {
    const normalized = normalizeMnemonic(mnemonic);
    if (!isValidMnemonic(normalized)) {
        throw new Error('INVALID_MNEMONIC');
    }
    return sha256Bytes(mnemonicToSeedSync(normalized));
};

export const deriveTaskNodeX25519KeypairFromMnemonic = async (mnemonic) => {
    const libsodium = await getSodium();
    const seedBytes = await deriveTaskNodeSeedBytes(mnemonic);
    return libsodium.crypto_box_seed_keypair(seedBytes);
};

export const encodeTaskNodePublicKey = async (publicKeyBytes) =>
    bytesToBase64(publicKeyBytes);

const deriveTaskNodeRecipientId = async (publicKeyBytes) =>
    bytesToLowerHex(await sha256Bytes(publicKeyBytes));

const buildNoTaskNodeKeyShardError = () => {
    const err = new Error('No matching Task Node key shard for this wallet');
    err.code = 'NO_KEY_SHARD';
    return err;
};

// ---------------------------------------------------------------------------
// §5.1 Wallet Drive Root v2 KDF, Login Block Access & Epoch Key Hierarchy
// ---------------------------------------------------------------------------

const assertPqcSuiteId = (suiteId, label = 'suiteId') => {
    if (suiteId !== SUITE_IDS.PQC_HYBRID_CNSA2_V1 && suiteId !== SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        throw new RangeError(`${label} must be 0x01 (hybrid) or 0x02 (strict), got ${suiteId}`);
    }
    return suiteId;
};

const assertNonEmptyString = (value, errorCode) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) {
        throw new Error(errorCode);
    }
    return text;
};

const assertBytesLen = (value, expectedLen, errorCode) => {
    if (!(value instanceof Uint8Array) || value.length !== expectedLen) {
        throw new Error(errorCode);
    }
    return value;
};

const assertUint32 = (value, errorCode) => {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
        throw new Error(errorCode);
    }
    return value;
};

const normalizePublicKeyBundle = (bundleOrBytes) => {
    if (bundleOrBytes instanceof Uint8Array) {
        return decodePublicKeyBundle(bundleOrBytes);
    }
    if (bundleOrBytes && typeof bundleOrBytes === 'object') {
        if (bundleOrBytes.raw instanceof Uint8Array) {
            return decodePublicKeyBundle(bundleOrBytes.raw);
        }
        return decodePublicKeyBundle(encodePublicKeyBundle(bundleOrBytes));
    }
    throw new TypeError('INVALID_PUBLIC_KEY_BUNDLE');
};

const normalizeTimestampMs = (value) => {
    if (value instanceof Date) {
        const ms = value.getTime();
        if (!Number.isFinite(ms)) { throw new Error('INVALID_TIMESTAMP'); }
        return ms;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string') {
        const ms = Date.parse(value);
        if (!Number.isFinite(ms)) { throw new Error('INVALID_TIMESTAMP'); }
        return ms;
    }
    return Date.now();
};

/**
 * §5.1.1 Path A: 24-word BIP-39 mnemonic -> 32-byte `accountWrapKey`.
 * Strictly isolated from secp256k1 / XRPL private keys: depends ONLY on the
 * normalized BIP-39 seed, `PQC_ACCOUNT_NAMESPACE`, and `walletAddress`.
 */
export const deriveAccountWrapKeyPathA = ({ mnemonic, walletAddress } = {}) => {
    const normalized = normalizeMnemonic(mnemonic);
    if (!isValidMnemonic(normalized)) {
        throw new Error('INVALID_MNEMONIC');
    }
    const words = normalized.split(' ');
    if (words.length !== DEFAULT_WORD_COUNT) {
        throw new Error('PATH_A_REQUIRES_24_WORD_MNEMONIC');
    }
    const address = assertNonEmptyString(walletAddress, 'INVALID_WALLET_ADDRESS');
    const bip39Seed = mnemonicToSeedSync(normalized);
    const accountWrapKey = hkdfSha512({
        salt: utf8ToBytes(PQC_ACCOUNT_NAMESPACE),
        ikm: bip39Seed,
        info: concatBytes(LP('pftdocs-pqc-v1:wallet-wrap-key'), LP(address)),
        len: 32,
    });
    return {
        accountWrapKey,
        rootStrength: 'full-256',
        path: 'A',
        walletAddress: address,
    };
};

/**
 * §5.1.1 Deterministic offline salt for legacy 12-word / raw-seed hybrid combiner.
 */
export const deriveLegacy12Salt = (walletAddress) => {
    const address = assertNonEmptyString(walletAddress, 'INVALID_WALLET_ADDRESS');
    return sha384(concatBytes(LP('pftdocs-pqc-v1:legacy12-salt'), LP(address))).slice(0, 32);
};

const stretchPassphraseForAccountRoot = async ({
    passphrase,
    salt,
    suiteId,
    scryptParams,
    pbkdf2Iterations,
}) => {
    if (suiteId === SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        const iterations = pbkdf2Iterations ?? PQC_PATH_B_STRICT_PBKDF2_ITERATIONS;
        return pbkdf2Sha512Async({
            password: passphrase,
            salt,
            iterations,
            dkLen: 32,
        });
    }
    const N = scryptParams?.N ?? PQC_PATH_B_SCRYPT_PARAMS.N;
    const r = scryptParams?.r ?? PQC_PATH_B_SCRYPT_PARAMS.r;
    const p = scryptParams?.p ?? PQC_PATH_B_SCRYPT_PARAMS.p;
    return scryptKdfAsync({
        password: passphrase,
        salt,
        N,
        r,
        p,
        dkLen: 32,
    });
};

/**
 * §5.1.1 Legacy 12-word mnemonic (or raw seed) hybrid combiner.
 * Combines 12-word BIP-39 seed (or raw seed bytes) with a 32-byte offline
 * `legacySalt` and/or stretched Drive Passphrase / >=256-bit keyfile via
 * HKDF-SHA-512 without touching secp256k1 keys.
 */
export const deriveAccountWrapKeyLegacy12 = async ({
    mnemonic,
    rawSeed,
    walletAddress,
    passphrase,
    legacySalt,
    keyfile,
    suiteId = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
    scryptParams,
    pbkdf2Iterations,
} = {}) => {
    assertPqcSuiteId(suiteId, 'suiteId');
    const address = assertNonEmptyString(walletAddress, 'INVALID_WALLET_ADDRESS');

    let seedBytes;
    if (mnemonic !== undefined && mnemonic !== null) {
        const normalized = normalizeMnemonic(mnemonic);
        if (!isValidMnemonic(normalized)) {
            throw new Error('INVALID_MNEMONIC');
        }
        const words = normalized.split(' ');
        if (words.length !== 12) {
            throw new Error('LEGACY_12_REQUIRES_12_WORD_MNEMONIC');
        }
        seedBytes = mnemonicToSeedSync(normalized);
    } else if (rawSeed instanceof Uint8Array && rawSeed.length >= 16) {
        seedBytes = rawSeed;
    } else {
        throw new Error('MISSING_LEGACY_SEED');
    }

    const hasExplicitLegacySalt = legacySalt !== undefined && legacySalt !== null;
    const effectiveSalt = hasExplicitLegacySalt
        ? assertBytesLen(legacySalt, 32, 'INVALID_LEGACY_SALT')
        : deriveLegacy12Salt(address);

    const hasPassphrase = typeof passphrase === 'string' && passphrase.length > 0;
    const hasKeyfile = keyfile instanceof Uint8Array && keyfile.length >= 32;
    if (!hasPassphrase && !hasKeyfile && !hasExplicitLegacySalt) {
        throw new Error('LEGACY_MNEMONIC_REQUIRES_SALT_OR_PASSPHRASE');
    }

    const ikmParts = [seedBytes];
    if (hasPassphrase) {
        const stretchedPass = await stretchPassphraseForAccountRoot({
            passphrase,
            salt: effectiveSalt,
            suiteId,
            scryptParams,
            pbkdf2Iterations,
        });
        ikmParts.push(stretchedPass);
    } else if (hasExplicitLegacySalt) {
        ikmParts.push(effectiveSalt);
    }
    if (hasKeyfile) {
        ikmParts.push(keyfile);
    }

    const accountWrapKey = hkdfSha512({
        salt: utf8ToBytes(PQC_ACCOUNT_NAMESPACE),
        ikm: concatBytes(...ikmParts),
        info: concatBytes(LP('pftdocs-pqc-v1:wallet-wrap-key-hybrid'), LP(address)),
        len: 32,
    });

    const rootStrength = (hasKeyfile || (!hasPassphrase && hasExplicitLegacySalt))
        ? 'full-256'
        : 'passphrase-bounded';

    return {
        accountWrapKey,
        legacySalt: effectiveSalt.slice(),
        rootStrength,
        path: 'A-legacy12',
        suiteId,
        walletAddress: address,
    };
};

/**
 * §5.1.1 Path B salt-record index (64-char base64url SHA-384).
 */
export const derivePathBSaltIndex = (walletAddress) => {
    const address = assertNonEmptyString(walletAddress, 'INVALID_WALLET_ADDRESS');
    return bytesToBase64Url(
        sha384(concatBytes(LP('pftdocs-pqc-v1:salt-index'), LP(address)))
    );
};

/**
 * §5.1.1 Path B: External wallet signer `accountWrapKey` derivation from Drive
 * Passphrase + wallet-indexed `passphraseSalt` (scrypt for 0x01, PBKDF2-SHA-512
 * for 0x02). Zero reliance on wallet signatures or secp256k1.
 */
export const deriveAccountWrapKeyPathB = async ({
    passphrase,
    passphraseSalt,
    suiteId = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
    walletAddress,
    keyfile,
    scryptParams,
    pbkdf2Iterations,
} = {}) => {
    assertPqcSuiteId(suiteId, 'suiteId');
    const isValidPass = (typeof passphrase === 'string' && passphrase.length > 0)
        || (passphrase instanceof Uint8Array && passphrase.length > 0);
    if (!isValidPass) {
        throw new Error('MISSING_DRIVE_PASSPHRASE');
    }
    if (!(passphraseSalt instanceof Uint8Array) || passphraseSalt.length < 16) {
        throw new Error('INVALID_PASSPHRASE_SALT');
    }

    let accountWrapKey = await stretchPassphraseForAccountRoot({
        passphrase,
        salt: passphraseSalt,
        suiteId,
        scryptParams,
        pbkdf2Iterations,
    });

    const hasKeyfile = keyfile instanceof Uint8Array && keyfile.length >= 32;
    if (hasKeyfile) {
        accountWrapKey = hkdfSha512({
            salt: utf8ToBytes(PQC_ACCOUNT_NAMESPACE),
            ikm: concatBytes(accountWrapKey, keyfile),
            info: LP('pftdocs-pqc-v1:path-b-keyfile'),
            len: 32,
        });
    }

    const saltIndex = walletAddress ? derivePathBSaltIndex(walletAddress) : null;
    return {
        accountWrapKey,
        suiteId,
        rootStrength: hasKeyfile ? 'full-256' : 'passphrase-bounded',
        path: 'B',
        saltIndex,
        saltRecordUrl: saltIndex ? `/block/v2/salt/${saltIndex}` : null,
    };
};

/**
 * §5.1.2 Deterministic `blockLocator` (43-char base64url) and `blockAuthBundle`
 * (`keyRole = 0x05`, ML-DSA-87 + optional Ed25519) derived from `accountWrapKey`.
 */
export const deriveLoginBlockAccess = (
    accountWrapKey,
    { bundleSuite = SUITE_IDS.PQC_HYBRID_CNSA2_V1 } = {}
) => {
    assertBytesLen(accountWrapKey, 32, 'INVALID_ACCOUNT_WRAP_KEY');
    assertPqcSuiteId(bundleSuite, 'bundleSuite');

    const nsSalt = utf8ToBytes(PQC_ACCOUNT_NAMESPACE);
    const blockLocatorBytes = hkdfSha512({
        salt: nsSalt,
        ikm: accountWrapKey,
        info: LP('pftdocs-pqc-v1:block-locator'),
        len: 32,
    });
    const blockLocator = bytesToBase64Url(blockLocatorBytes);
    const blockAuthMldsaSeed = hkdfSha512({
        salt: nsSalt,
        ikm: accountWrapKey,
        info: LP('pftdocs-pqc-v1:block-auth-mldsa87'),
        len: 32,
    });
    const mldsa87 = mlDsa87KeyGen(blockAuthMldsaSeed);

    let ed25519 = null;
    let rawBundle;
    if (bundleSuite === SUITE_IDS.PQC_HYBRID_CNSA2_V1) {
        const blockAuthEd25519Seed = hkdfSha512({
            salt: nsSalt,
            ikm: accountWrapKey,
            info: LP('pftdocs-pqc-v1:block-auth-ed25519'),
            len: 32,
        });
        ed25519 = ed25519KeyGen(blockAuthEd25519Seed);
        rawBundle = encodePublicKeyBundle({
            bundleSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
            keyRole: KEY_ROLES.LOGIN_BLOCK_AUTH,
            allowedEnvelopeMask: ALLOWED_ENVELOPE_MASK.HYBRID_AND_STRICT,
            pkMldsa87: mldsa87.publicKey,
            pkEd25519: ed25519.publicKey,
        });
    } else {
        rawBundle = encodePublicKeyBundle({
            bundleSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1,
            keyRole: KEY_ROLES.LOGIN_BLOCK_AUTH,
            allowedEnvelopeMask: ALLOWED_ENVELOPE_MASK.STRICT,
            pkMldsa87: mldsa87.publicKey,
        });
    }

    const blockAuthBundle = decodePublicKeyBundle(rawBundle);
    return {
        blockLocator,
        blockLocatorBytes,
        blockPath: `/block/v2/${blockLocator.slice(0, 2)}/${blockLocator}`,
        blockAuthBundle,
        blockAuthKeys: {
            mldsa87,
            ed25519,
        },
    };
};

/**
 * §4.5 Seals an authenticated `/block/v2/<blockLocator>` login block payload.
 */
export const sealLoginBlockV2 = ({
    accountWrapKey,
    blockVersion,
    payload,
    bundleSuite = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
} = {}) => {
    if (!Number.isSafeInteger(blockVersion) || blockVersion < 1) {
        throw new RangeError('blockVersion must be a positive safe integer');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new TypeError('payload must be a plain object');
    }
    const access = deriveLoginBlockAccess(accountWrapKey, { bundleSuite });
    const body = {
        ...payload,
        version: 2,
        blockVersion,
    };
    const plaintext = utf8ToBytes(canonicalizeJson(body));
    const aeadFrame = encryptAeadFrame({
        envelopeSuite: bundleSuite,
        frameType: FRAME_TYPES.LOGIN_BLOCK,
        channelId: access.blockLocator,
        extraContext: u64(blockVersion),
        masterSymKey: accountWrapKey,
        plaintext,
    });
    const sigMessage = concatBytes(
        u8(bundleSuite),
        LP(access.blockLocator),
        u64(blockVersion),
        LP(aeadFrame)
    );
    const authSignature = signBundleDetached({
        signerBundle: access.blockAuthBundle,
        skMldsa87: access.blockAuthKeys.mldsa87.secretKey,
        skEd25519: access.blockAuthKeys.ed25519?.secretKey,
        message: sigMessage,
        ctx: PQC_CTX_LOGIN_BLOCK,
    });
    return {
        version: 2,
        bundleSuite,
        blockLocator: access.blockLocator,
        blockPath: access.blockPath,
        blockVersion,
        blockAuthKeyId: access.blockAuthBundle.keyIdStr,
        aeadFrame: pqcBytesToBase64(aeadFrame),
        authSignature: pqcBytesToBase64(authSignature),
    };
};

/**
 * §4.5 Verifies and decrypts a `/block/v2/<blockLocator>` login block with
 * monotonic `blockVersion` rollback detection (`E_BLOCK_ROLLBACK`).
 */
export const openLoginBlockV2 = ({
    accountWrapKey,
    block,
    lastSeenBlockVersion = 0,
    bundleSuite,
} = {}) => {
    if (!block || typeof block !== 'object' || block.version !== 2) {
        throw createPqcError('E_DECRYPT_FAILED', 'invalid login block v2');
    }
    const resolvedSuite = bundleSuite ?? block.bundleSuite ?? SUITE_IDS.PQC_HYBRID_CNSA2_V1;
    const access = deriveLoginBlockAccess(accountWrapKey, { bundleSuite: resolvedSuite });
    if (!Number.isSafeInteger(block.blockVersion) || block.blockVersion < 1) {
        throw createPqcError('E_DECRYPT_FAILED', 'invalid blockVersion');
    }
    if (Number.isSafeInteger(lastSeenBlockVersion) && block.blockVersion < lastSeenBlockVersion) {
        throw createPqcError('E_BLOCK_ROLLBACK', 'fetched login block version is older than lastSeenBlockVersion');
    }
    if (block.blockLocator !== access.blockLocator) {
        throw createPqcError('E_DECRYPT_FAILED', 'blockLocator mismatch');
    }
    const aeadFrame = pqcBase64ToBytes(block.aeadFrame || '');
    const authSignature = pqcBase64ToBytes(block.authSignature || '');
    const sigMessage = concatBytes(
        u8(resolvedSuite),
        LP(access.blockLocator),
        u64(block.blockVersion),
        LP(aeadFrame)
    );
    const sigOk = verifyBundleDetached({
        signerBundle: access.blockAuthBundle,
        message: sigMessage,
        signature: authSignature,
        ctx: PQC_CTX_LOGIN_BLOCK,
    });
    if (!sigOk) {
        throw createPqcError('E_DECRYPT_FAILED', 'login block auth signature invalid');
    }
    const opened = decryptAeadFrame({
        frame: aeadFrame,
        expectedEnvelopeSuite: resolvedSuite,
        expectedFrameType: FRAME_TYPES.LOGIN_BLOCK,
        channelId: access.blockLocator,
        extraContext: u64(block.blockVersion),
        masterSymKey: accountWrapKey,
    });
    const payload = JSON.parse(bytesToUtf8(opened.plaintext));
    if (!payload || payload.version !== 2 || payload.blockVersion !== block.blockVersion) {
        throw createPqcError('E_DECRYPT_FAILED', 'login block inner payload mismatch');
    }
    return {
        blockLocator: access.blockLocator,
        blockVersion: block.blockVersion,
        bundleSuite: resolvedSuite,
        payload,
    };
};

export const generateDriveRootSecret = () => randomBytes(32);

/**
 * §5.1.4 Expands long-term drive & identity signing subkeys from `driveRootSecret`.
 * Never derives per-epoch KEM decapsulation keys.
 */
export const deriveDriveRootSubkeys = ({
    driveRootSecret,
    walletAddress,
    includeStrict = true,
} = {}) => {
    assertBytesLen(driveRootSecret, 32, 'INVALID_DRIVE_ROOT_SECRET');
    const address = typeof walletAddress === 'string' ? walletAddress.trim() : '';

    const driveSymKey = hkdfSha512({
        salt: ZERO_SALT_32,
        ikm: driveRootSecret,
        info: LP('pftdocs-pqc-v1:acct:drive-sym'),
        len: 32,
    });
    const accountSigMldsa = hkdfSha512({
        salt: ZERO_SALT_32,
        ikm: driveRootSecret,
        info: LP('pftdocs-pqc-v1:acct:sig-mldsa87'),
        len: 32,
    });
    const accountSigEd25519 = hkdfSha512({
        salt: ZERO_SALT_32,
        ikm: driveRootSecret,
        info: LP('pftdocs-pqc-v1:acct:sig-ed25519'),
        len: 32,
    });
    const strictSigMldsa = includeStrict
        ? hkdfSha512({
            salt: ZERO_SALT_32,
            ikm: driveRootSecret,
            info: LP('pftdocs-pqc-v1:acct:strict-sig-mldsa87'),
            len: 32,
        })
        : null;
    const nostrSigRoot = address
        ? hkdfSha512({
            salt: ZERO_SALT_32,
            ikm: driveRootSecret,
            info: concatBytes(LP('pftdocs-pqc-v1:acct:nostr-sig-root'), LP(address)),
            len: 32,
        })
        : null;
    const taskNodeSigRoot = address
        ? hkdfSha512({
            salt: ZERO_SALT_32,
            ikm: driveRootSecret,
            info: concatBytes(LP('pftdocs-pqc-v1:acct:tasknode-sig-root'), LP(address)),
            len: 32,
        })
        : null;

    return {
        driveSymKey,
        accountSigMldsa,
        accountSigEd25519,
        strictSigMldsa,
        nostrSigRoot,
        taskNodeSigRoot,
    };
};

export const generateEpochKemSeed = () => randomBytes(32);

/**
 * §5.1.4 Expands erasable per-epoch KEM subkeys strictly from independent
 * `CSPRNG(32)` `epochKemSeed_e`. Deleting `epochKemSeed_e` irreversibly
 * destroys decryption capability for epoch `e`.
 */
export const deriveEpochKemSubkeys = ({
    epochKemSeed,
    epoch,
    walletAddress,
    includeStrict = true,
} = {}) => {
    assertBytesLen(epochKemSeed, 32, 'INVALID_EPOCH_KEM_SEED');
    assertUint32(epoch, 'INVALID_KEM_EPOCH');
    const address = typeof walletAddress === 'string' ? walletAddress.trim() : '';
    const epochBytes = u32(epoch);

    const accountKemMlkem = hkdfSha512({
        salt: ZERO_SALT_32,
        ikm: epochKemSeed,
        info: concatBytes(LP('pftdocs-pqc-v1:acct:kem-mlkem1024'), epochBytes),
        len: 64,
    });
    const accountKemX25519 = hkdfSha512({
        salt: ZERO_SALT_32,
        ikm: epochKemSeed,
        info: concatBytes(LP('pftdocs-pqc-v1:acct:kem-x25519'), epochBytes),
        len: 32,
    });
    const strictKemMlkem = includeStrict
        ? hkdfSha512({
            salt: ZERO_SALT_32,
            ikm: epochKemSeed,
            info: concatBytes(LP('pftdocs-pqc-v1:acct:strict-kem-mlkem1024'), epochBytes),
            len: 64,
        })
        : null;
    const nostrKemRoot = address
        ? hkdfSha512({
            salt: ZERO_SALT_32,
            ikm: epochKemSeed,
            info: concatBytes(LP('pftdocs-pqc-v1:acct:nostr-kem-root'), LP(address), epochBytes),
            len: 32,
        })
        : null;
    const taskNodeKemRoot = address
        ? hkdfSha512({
            salt: ZERO_SALT_32,
            ikm: epochKemSeed,
            info: concatBytes(LP('pftdocs-pqc-v1:acct:tasknode-kem-root'), LP(address), epochBytes),
            len: 32,
        })
        : null;

    return {
        epoch,
        accountKemMlkem,
        accountKemX25519,
        strictKemMlkem,
        nostrKemRoot,
        taskNodeKemRoot,
    };
};

/**
 * Assembles an account-identity (`keyRole = 0x01`) keypair + canonical bundle
 * from `driveRootSubkeys` (signing) and `epochKemSubkeys` (KEM).
 */
export const deriveAccountIdentityBundle = ({
    driveRootSubkeys,
    epochKemSubkeys,
    bundleSuite = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
} = {}) => {
    assertPqcSuiteId(bundleSuite, 'bundleSuite');
    if (!driveRootSubkeys || !epochKemSubkeys) {
        throw new Error('MISSING_ACCOUNT_SUBKEYS');
    }
    if (bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        const sigSeed = driveRootSubkeys.strictSigMldsa || driveRootSubkeys.accountSigMldsa;
        const kemSeed = epochKemSubkeys.strictKemMlkem || epochKemSubkeys.accountKemMlkem;
        const mlkem1024 = mlKem1024KeyGen(kemSeed);
        const mldsa87 = mlDsa87KeyGen(sigSeed);
        const raw = encodePublicKeyBundle({
            bundleSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1,
            keyRole: KEY_ROLES.ACCOUNT_IDENTITY,
            allowedEnvelopeMask: ALLOWED_ENVELOPE_MASK.STRICT,
            pkMlkem1024: mlkem1024.publicKey,
            pkMldsa87: mldsa87.publicKey,
        });
        const publicKeyBundle = decodePublicKeyBundle(raw);
        return {
            epoch: epochKemSubkeys.epoch,
            bundleSuite,
            publicKeyBundle,
            keyId: publicKeyBundle.keyIdStr,
            keyIdBytes: publicKeyBundle.keyIdBytes,
            kem: { mlkem1024, x25519: null },
            sig: { mldsa87, ed25519: null },
        };
    }

    const mlkem1024 = mlKem1024KeyGen(epochKemSubkeys.accountKemMlkem);
    const x25519 = x25519KeyGen(epochKemSubkeys.accountKemX25519);
    const mldsa87 = mlDsa87KeyGen(driveRootSubkeys.accountSigMldsa);
    const ed25519 = ed25519KeyGen(driveRootSubkeys.accountSigEd25519);
    const raw = encodePublicKeyBundle({
        bundleSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        keyRole: KEY_ROLES.ACCOUNT_IDENTITY,
        allowedEnvelopeMask: ALLOWED_ENVELOPE_MASK.HYBRID_AND_STRICT,
        pkMlkem1024: mlkem1024.publicKey,
        pkX25519: x25519.publicKey,
        pkMldsa87: mldsa87.publicKey,
        pkEd25519: ed25519.publicKey,
    });
    const publicKeyBundle = decodePublicKeyBundle(raw);
    return {
        epoch: epochKemSubkeys.epoch,
        bundleSuite,
        publicKeyBundle,
        keyId: publicKeyBundle.keyIdStr,
        keyIdBytes: publicKeyBundle.keyIdBytes,
        kem: { mlkem1024, x25519 },
        sig: { mldsa87, ed25519 },
    };
};

/**
 * §5.3.1 Per-wallet Task Node key derivation (`keyRole = 0x04`).
 */
export const deriveTaskNodeKeyBundle = ({
    taskNodeSigRoot,
    taskNodeKemRoot,
    epoch,
    bundleSuite = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
} = {}) => {
    assertBytesLen(taskNodeSigRoot, 32, 'INVALID_TASKNODE_SIG_ROOT');
    assertBytesLen(taskNodeKemRoot, 32, 'INVALID_TASKNODE_KEM_ROOT');
    assertUint32(epoch, 'INVALID_KEM_EPOCH');
    assertPqcSuiteId(bundleSuite, 'bundleSuite');

    const epochBytes = u32(epoch);
    const tnKemSeed = hkdfSha512({
        salt: ZERO_SALT_32,
        ikm: taskNodeKemRoot,
        info: concatBytes(LP('pftdocs-pqc-v1:tasknode:mlkem1024-seed'), epochBytes),
        len: 64,
    });
    const tnSigSeed = hkdfSha512({
        salt: ZERO_SALT_32,
        ikm: taskNodeSigRoot,
        info: LP('pftdocs-pqc-v1:tasknode:mldsa87-seed'),
        len: 32,
    });

    const mlkem1024 = mlKem1024KeyGen(tnKemSeed);
    const mldsa87 = mlDsa87KeyGen(tnSigSeed);

    if (bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        const raw = encodePublicKeyBundle({
            bundleSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1,
            keyRole: KEY_ROLES.TASKNODE,
            allowedEnvelopeMask: ALLOWED_ENVELOPE_MASK.STRICT,
            pkMlkem1024: mlkem1024.publicKey,
            pkMldsa87: mldsa87.publicKey,
        });
        const publicKeyBundle = decodePublicKeyBundle(raw);
        return {
            epoch,
            bundleSuite,
            publicKeyBundle,
            keyId: publicKeyBundle.keyIdStr,
            keyIdBytes: publicKeyBundle.keyIdBytes,
            kem: { mlkem1024, x25519: null },
            sig: { mldsa87, ed25519: null },
        };
    }

    const tnX25519Seed = hkdfSha512({
        salt: ZERO_SALT_32,
        ikm: taskNodeKemRoot,
        info: concatBytes(LP('pftdocs-pqc-v1:tasknode:x25519-seed'), epochBytes),
        len: 32,
    });
    const tnEd25519Seed = hkdfSha512({
        salt: ZERO_SALT_32,
        ikm: taskNodeSigRoot,
        info: LP('pftdocs-pqc-v1:tasknode:ed25519-seed'),
        len: 32,
    });
    const x25519 = x25519KeyGen(tnX25519Seed);
    const ed25519 = ed25519KeyGen(tnEd25519Seed);

    const raw = encodePublicKeyBundle({
        bundleSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        keyRole: KEY_ROLES.TASKNODE,
        allowedEnvelopeMask: ALLOWED_ENVELOPE_MASK.HYBRID_AND_STRICT,
        pkMlkem1024: mlkem1024.publicKey,
        pkX25519: x25519.publicKey,
        pkMldsa87: mldsa87.publicKey,
        pkEd25519: ed25519.publicKey,
    });
    const publicKeyBundle = decodePublicKeyBundle(raw);
    return {
        epoch,
        bundleSuite,
        publicKeyBundle,
        keyId: publicKeyBundle.keyIdStr,
        keyIdBytes: publicKeyBundle.keyIdBytes,
        kem: { mlkem1024, x25519 },
        sig: { mldsa87, ed25519 },
    };
};

/**
 * §5.1.5 Initializes an account's erasable KEM epoch state (`kemEpoch = 1`).
 */
export const createKemEpochState = ({ epoch = 1, now = new Date(), seed } = {}) => {
    assertUint32(epoch, 'INVALID_KEM_EPOCH');
    const nowIso = new Date(normalizeTimestampMs(now)).toISOString();
    const epochSeed = seed === undefined
        ? generateEpochKemSeed()
        : assertBytesLen(seed, 32, 'INVALID_EPOCH_KEM_SEED').slice();
    return {
        kemEpoch: epoch,
        rotatedAt: nowIso,
        activeKemEpochs: [{
            epoch,
            seed: epochSeed,
            createdAt: nowIso,
            expiresAt: null,
        }],
    };
};

/**
 * §5.1.5 Returns true once `rotationDays` (default 90 days) have elapsed since
 * the last KEM epoch rotation.
 */
export const isKemEpochRotationDue = (
    state,
    { now = new Date(), rotationDays = PQC_KEM_EPOCH_ROTATION_DAYS } = {}
) => {
    if (!state || !state.rotatedAt) { return true; }
    const rotatedMs = normalizeTimestampMs(state.rotatedAt);
    const nowMs = normalizeTimestampMs(now);
    return (nowMs - rotatedMs) >= rotationDays * MS_PER_DAY;
};

/**
 * §5.1.5 Rotates `kemEpoch -> kemEpoch + 1` with a fresh independent CSPRNG(32)
 * seed, placing prior epoch(s) into a `graceDays` (default 30-day) retention window.
 */
export const rotateKemEpoch = (
    state,
    { now = new Date(), graceDays = PQC_KEM_EPOCH_GRACE_DAYS, newSeed } = {}
) => {
    if (!state || !Array.isArray(state.activeKemEpochs)) {
        throw new Error('INVALID_KEM_EPOCH_STATE');
    }
    const nextEpoch = assertUint32(state.kemEpoch + 1, 'INVALID_KEM_EPOCH');
    const nowMs = normalizeTimestampMs(now);
    const nowIso = new Date(nowMs).toISOString();
    const graceExpiryIso = new Date(nowMs + graceDays * MS_PER_DAY).toISOString();
    const freshSeed = newSeed === undefined
        ? generateEpochKemSeed()
        : assertBytesLen(newSeed, 32, 'INVALID_EPOCH_KEM_SEED').slice();

    const updatedExisting = state.activeKemEpochs.map((entry) => ({
        ...entry,
        expiresAt: entry.expiresAt || graceExpiryIso,
    }));

    return {
        kemEpoch: nextEpoch,
        rotatedAt: nowIso,
        activeKemEpochs: [{
            epoch: nextEpoch,
            seed: freshSeed,
            createdAt: nowIso,
            expiresAt: null,
        }, ...updatedExisting],
    };
};

/**
 * §5.1.5 Prunes and zeroizes all non-current KEM epoch seeds whose grace window
 * (`expiresAt`) has elapsed.
 */
export const pruneExpiredKemEpochs = (
    state,
    { now = new Date(), zeroize = true } = {}
) => {
    if (!state || !Array.isArray(state.activeKemEpochs)) {
        throw new Error('INVALID_KEM_EPOCH_STATE');
    }
    const nowMs = normalizeTimestampMs(now);
    const kept = [];
    const prunedEpochs = [];

    for (let i = 0; i < state.activeKemEpochs.length; i += 1) {
        const entry = state.activeKemEpochs[i];
        const isCurrent = entry.epoch === state.kemEpoch;
        const expired = !isCurrent && entry.expiresAt && normalizeTimestampMs(entry.expiresAt) <= nowMs;
        if (expired) {
            if (zeroize && entry.seed instanceof Uint8Array) {
                entry.seed.fill(0);
            }
            prunedEpochs.push(entry.epoch);
        } else {
            kept.push(entry);
        }
    }

    return {
        state: {
            ...state,
            activeKemEpochs: kept,
        },
        prunedEpochs,
    };
};

/**
 * §5.1.5 Immediately erases (and optionally zeroizes) a specific epoch seed
 * from `activeKemEpochs` (e.g., on multi-device erasure sync or explicit purge).
 */
export const eraseKemEpoch = (state, targetEpoch, { zeroize = true } = {}) => {
    if (!state || !Array.isArray(state.activeKemEpochs)) {
        throw new Error('INVALID_KEM_EPOCH_STATE');
    }
    assertUint32(targetEpoch, 'INVALID_KEM_EPOCH');
    const kept = [];
    let erased = false;
    for (let i = 0; i < state.activeKemEpochs.length; i += 1) {
        const entry = state.activeKemEpochs[i];
        if (entry.epoch === targetEpoch) {
            if (zeroize && entry.seed instanceof Uint8Array) {
                entry.seed.fill(0);
            }
            erased = true;
        } else {
            kept.push(entry);
        }
    }
    return {
        state: {
            ...state,
            activeKemEpochs: kept,
        },
        erased,
    };
};

const buildKeyRotationMessage = ({ oldKeyId, newKeyId, kemEpoch }) => {
    const oldId = assertNonEmptyString(oldKeyId, 'INVALID_OLD_KEY_ID');
    const newId = assertNonEmptyString(newKeyId, 'INVALID_NEW_KEY_ID');
    assertUint32(kemEpoch, 'INVALID_KEM_EPOCH');
    return concatBytes(LP(oldId), LP(newId), u32(kemEpoch));
};

export const signKeyRotationCertificate = ({
    oldKeyId,
    newKeyId,
    kemEpoch,
    signerBundle,
    skMldsa87,
    skEd25519,
} = {}) => signBundleDetached({
    signerBundle,
    skMldsa87,
    skEd25519,
    message: buildKeyRotationMessage({ oldKeyId, newKeyId, kemEpoch }),
    ctx: PQC_CTX_KEY_ROTATION,
});

export const verifyKeyRotationCertificate = ({
    oldKeyId,
    newKeyId,
    kemEpoch,
    signature,
    signerBundle,
} = {}) => {
    try {
        return verifyBundleDetached({
            signerBundle,
            message: buildKeyRotationMessage({ oldKeyId, newKeyId, kemEpoch }),
            signature,
            ctx: PQC_CTX_KEY_ROTATION,
        });
    } catch (_) {
        return false;
    }
};

// ---------------------------------------------------------------------------
// §5.3.3 Task Node Encrypted Blobs (v1 Legacy Read-Only + v2 PQC Hybrid/Strict)
// ---------------------------------------------------------------------------

export const isTaskNodeEncryptedBlobV1 = (obj) =>
    Boolean(obj && obj.version === 1 && obj.enc === TASKNODE_ENC_SUITE_V1);

export const isTaskNodeEncryptedBlobV2 = (obj) =>
    Boolean(
        obj
        && obj.version === 2
        && (
            (obj.envelope_suite === SUITE_NAMES[SUITE_IDS.PQC_HYBRID_CNSA2_V1]
                && obj.enc === TASKNODE_ENC_SUITE_V2_HYBRID)
            || (obj.envelope_suite === SUITE_NAMES[SUITE_IDS.PQC_STRICT_CNSA2_V1]
                && obj.enc === TASKNODE_ENC_SUITE_V2_STRICT)
        )
    );

export const isTaskNodeEncryptedBlob = (obj) =>
    isTaskNodeEncryptedBlobV1(obj) || isTaskNodeEncryptedBlobV2(obj);

const resolveTaskNodeV2EnvelopeSuite = (blob) => {
    if (
        blob.envelope_suite === SUITE_NAMES[SUITE_IDS.PQC_HYBRID_CNSA2_V1]
        && blob.enc === TASKNODE_ENC_SUITE_V2_HYBRID
    ) {
        return SUITE_IDS.PQC_HYBRID_CNSA2_V1;
    }
    if (
        blob.envelope_suite === SUITE_NAMES[SUITE_IDS.PQC_STRICT_CNSA2_V1]
        && blob.enc === TASKNODE_ENC_SUITE_V2_STRICT
    ) {
        return SUITE_IDS.PQC_STRICT_CNSA2_V1;
    }
    return null;
};

const compareCodeUnits = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));

const buildTaskNodeFileKeyWrapAad = ({
    envelopeSuite,
    recipientKeyId,
    senderKeyId,
    ciphertextHashSha384,
}) => concatBytes(
    u8(envelopeSuite),
    LP(recipientKeyId),
    LP(senderKeyId),
    LP(ciphertextHashSha384)
);

/**
 * §5.3.3 Builds deterministic `canonicalRecipientsList`:
 * `u32(count)` followed by entries sorted ascending by `recipient_key_id`, each
 * encoded as `LP(recipient_key_id) || LP16(kem_ct_mlkem1024) || LP16(kem_ephemeral_x25519) || LP16(wrapped_file_key)`.
 */
export const encodeTaskNodeCanonicalRecipientsList = (recipients, envelopeSuite) => {
    assertPqcSuiteId(envelopeSuite, 'envelopeSuite');
    if (!Array.isArray(recipients) || recipients.length === 0) {
        throw createPqcError('E_DECRYPT_FAILED', 'recipients must be a non-empty array');
    }
    const normalized = recipients.map((entry) => {
        if (!entry || typeof entry !== 'object') {
            throw createPqcError('E_DECRYPT_FAILED', 'invalid recipient entry');
        }
        const recipientKeyId = entry.recipient_key_id;
        if (typeof recipientKeyId !== 'string' || !PQ_KEY_ID_RE.test(recipientKeyId)) {
            throw createPqcError('E_DECRYPT_FAILED', 'invalid recipient_key_id');
        }
        const ctBytes = pqcBase64ToBytes(entry.kem_ct_mlkem1024 || '');
        if (ctBytes.length !== ML_KEM_1024_CIPHERTEXT_BYTES) {
            throw createPqcError('E_DECRYPT_FAILED', 'invalid kem_ct_mlkem1024 length');
        }
        let ephBytes = EMPTY_BYTES;
        if (envelopeSuite === SUITE_IDS.PQC_HYBRID_CNSA2_V1) {
            if (typeof entry.kem_ephemeral_x25519 !== 'string') {
                throw createPqcError('E_DECRYPT_FAILED', 'missing kem_ephemeral_x25519');
            }
            ephBytes = pqcBase64ToBytes(entry.kem_ephemeral_x25519);
            if (ephBytes.length !== X25519_KEY_BYTES) {
                throw createPqcError('E_DECRYPT_FAILED', 'invalid kem_ephemeral_x25519 length');
            }
        } else if (entry.kem_ephemeral_x25519 !== undefined) {
            throw createPqcError('E_DECRYPT_FAILED', 'strict-cnsa2 must omit kem_ephemeral_x25519');
        }
        const wrappedBytes = pqcBase64ToBytes(entry.wrapped_file_key || '');
        if (wrappedBytes.length !== 48) {
            throw createPqcError('E_DECRYPT_FAILED', 'invalid wrapped_file_key length');
        }
        return {
            recipientKeyId,
            ctBytes,
            ephBytes,
            wrappedBytes,
        };
    });

    normalized.sort((a, b) => compareCodeUnits(a.recipientKeyId, b.recipientKeyId));
    for (let i = 1; i < normalized.length; i += 1) {
        if (normalized[i].recipientKeyId === normalized[i - 1].recipientKeyId) {
            throw createPqcError('E_DECRYPT_FAILED', 'duplicate recipient_key_id');
        }
    }

    const parts = [u32(normalized.length)];
    for (let i = 0; i < normalized.length; i += 1) {
        const item = normalized[i];
        parts.push(
            LP(item.recipientKeyId),
            LP16(item.ctBytes),
            LP16(item.ephBytes),
            LP16(item.wrappedBytes)
        );
    }
    return concatBytes(...parts);
};

const buildTaskNodeV2SigInput = ({
    envelopeSuite,
    senderBundleSuite,
    ciphertextHashSha384,
    senderKeyId,
    canonicalRecipientsList,
}) => concatBytes(
    u8(0x02),
    u8(envelopeSuite),
    u8(senderBundleSuite),
    LP(ciphertextHashSha384),
    LP(senderKeyId),
    LP(canonicalRecipientsList)
);

/**
 * §3.1 / §5.3.3 Serializes a Task Node Blob v2 object using RFC 8785 (JCS).
 */
export const serializeTaskNodeBlobV2 = (blob) => canonicalizeJson(blob);

/**
 * §5.3.3 Encrypts a Task Node payload into a v2 hybrid (`0x01`) or strict (`0x02`)
 * signed multi-recipient blob with `sender_key_id` bound in both the AEAD frame
 * `extraContext` and every recipient key-wrap AAD.
 */
export const encryptTaskNodeBlobV2 = ({
    plaintext,
    senderBundle,
    senderSkMldsa87,
    senderSkEd25519,
    recipientBundles,
    envelopeSuite,
    fileKey,
} = {}) => {
    const sender = normalizePublicKeyBundle(senderBundle);
    if (!Array.isArray(recipientBundles) || recipientBundles.length === 0) {
        throw new Error('MISSING_TASKNODE_RECIPIENTS');
    }
    const recipientsNormalized = recipientBundles.map((bundle) => normalizePublicKeyBundle(bundle));

    let selectedSuite = envelopeSuite;
    const requiresStrict = sender.bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1
        || recipientsNormalized.some((r) =>
            r.bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1
            || (r.allowedEnvelopeMask & SUITE_IDS.PQC_HYBRID_CNSA2_V1) === 0
        );
    if (selectedSuite === undefined) {
        selectedSuite = requiresStrict
            ? SUITE_IDS.PQC_STRICT_CNSA2_V1
            : SUITE_IDS.PQC_HYBRID_CNSA2_V1;
    }
    assertPqcSuiteId(selectedSuite, 'envelopeSuite');

    // §1.2 anti-downgrade rules: strict recipients never accept 0x01 envelopes or 0x01 signatures
    for (let i = 0; i < recipientsNormalized.length; i += 1) {
        const recipient = recipientsNormalized[i];
        if ((recipient.allowedEnvelopeMask & selectedSuite) === 0) {
            throw createPqcError(
                'E_SUITE_NOT_ALLOWED',
                `recipient ${recipient.keyIdStr} rejects envelopeSuite 0x${selectedSuite.toString(16)}`
            );
        }
        if (recipient.bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1
            && sender.bundleSuite !== SUITE_IDS.PQC_STRICT_CNSA2_V1) {
            throw createPqcError(
                'E_SUITE_NOT_ALLOWED',
                'strict-cnsa2 recipient requires a 0x02 sender bundle'
            );
        }
    }

    const plaintextBytes = plaintext instanceof Uint8Array
        ? plaintext
        : utf8ToBytes(String(plaintext ?? ''));
    const contentKey = fileKey === undefined
        ? randomBytes(32)
        : assertBytesLen(fileKey, 32, 'INVALID_TASKNODE_FILE_KEY');

    const aeadFrame = encryptAeadFrame({
        envelopeSuite: selectedSuite,
        frameType: FRAME_TYPES.TASKNODE_BLOB,
        channelId: TASKNODE_V2_CHANNEL_ID,
        extraContext: utf8ToBytes(sender.keyIdStr),
        masterSymKey: contentKey,
        plaintext: plaintextBytes,
    });
    const ciphertextHashSha384 = pqcBytesToHex(sha384(aeadFrame));

    const seenRecipients = new Set();
    const sortedRecipients = recipientsNormalized
        .slice()
        .sort((a, b) => compareCodeUnits(a.keyIdStr, b.keyIdStr));

    const recipientEntries = [];
    for (let i = 0; i < sortedRecipients.length; i += 1) {
        const recipient = sortedRecipients[i];
        if (seenRecipients.has(recipient.keyIdStr)) {
            throw new Error('DUPLICATE_TASKNODE_RECIPIENT');
        }
        seenRecipients.add(recipient.keyIdStr);

        const kem = hybridKemEncaps({
            recipientBundle: recipient,
            envelopeSuite: selectedSuite,
            contextLabel: `tasknode-filekey-wrap:${recipient.keyIdStr}`,
        });
        const wrapAad = buildTaskNodeFileKeyWrapAad({
            envelopeSuite: selectedSuite,
            recipientKeyId: recipient.keyIdStr,
            senderKeyId: sender.keyIdStr,
            ciphertextHashSha384,
        });
        const wrappedFileKey = aes256GcmEncrypt({
            key: kem.encKey,
            nonce: kem.encNonce,
            plaintext: contentKey,
            aad: wrapAad,
        });

        const entry = {
            recipient_key_id: recipient.keyIdStr,
            kem_ct_mlkem1024: pqcBytesToBase64(kem.ctPq),
            wrapped_file_key: pqcBytesToBase64(wrappedFileKey),
        };
        if (selectedSuite === SUITE_IDS.PQC_HYBRID_CNSA2_V1) {
            entry.kem_ephemeral_x25519 = pqcBytesToBase64(kem.ephPk);
        }
        recipientEntries.push(entry);
    }

    const canonicalRecipientsList = encodeTaskNodeCanonicalRecipientsList(
        recipientEntries,
        selectedSuite
    );
    const sigMessage = buildTaskNodeV2SigInput({
        envelopeSuite: selectedSuite,
        senderBundleSuite: sender.bundleSuite,
        ciphertextHashSha384,
        senderKeyId: sender.keyIdStr,
        canonicalRecipientsList,
    });
    const senderSig = signBundleDetached({
        signerBundle: sender,
        skMldsa87: senderSkMldsa87,
        skEd25519: senderSkEd25519,
        message: sigMessage,
        ctx: PQC_CTX_TASKNODE_BLOB,
    });

    return {
        version: 2,
        envelope_suite: SUITE_NAMES[selectedSuite],
        enc: selectedSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1
            ? TASKNODE_ENC_SUITE_V2_STRICT
            : TASKNODE_ENC_SUITE_V2_HYBRID,
        aead_frame: pqcBytesToBase64(aeadFrame),
        ciphertext_hash_sha384: ciphertextHashSha384,
        sender_key_id: sender.keyIdStr,
        sender_sig: pqcBytesToBase64(senderSig),
        recipients: recipientEntries,
    };
};

/**
 * §5.3.3 Verifies `ciphertext_hash_sha384`, `sender_sig` (over header +
 * `canonicalRecipientsList`), recipient key-wrap AAD (`sender_key_id`), and
 * AEAD frame `extraContext`, then decrypts a Task Node Blob v2.
 */
export const decryptTaskNodeBlobV2 = ({
    blob,
    recipientBundle,
    recipientSkMlkem1024,
    recipientSkX25519,
    senderBundle,
    resolveSenderBundle,
} = {}) => {
    if (!isTaskNodeEncryptedBlobV2(blob)) {
        throw createPqcError('E_DECRYPT_FAILED', 'unsupported Task Node v2 blob');
    }
    const envelopeSuite = resolveTaskNodeV2EnvelopeSuite(blob);
    if (envelopeSuite === null) {
        throw createPqcError('E_DECRYPT_FAILED', 'invalid envelope_suite');
    }

    let recipient;
    let sender;
    let aeadFrameBytes;
    let senderSigBytes;
    let shard;

    try {
        recipient = normalizePublicKeyBundle(recipientBundle);
        if ((recipient.allowedEnvelopeMask & envelopeSuite) === 0) {
            throw createPqcError('E_DECRYPT_FAILED', 'recipient rejects envelope suite');
        }
        if (typeof blob.sender_key_id !== 'string' || !PQ_KEY_ID_RE.test(blob.sender_key_id)) {
            throw createPqcError('E_DECRYPT_FAILED', 'invalid sender_key_id');
        }
        if (typeof blob.ciphertext_hash_sha384 !== 'string' || !SHA384_HEX_RE.test(blob.ciphertext_hash_sha384)) {
            throw createPqcError('E_DECRYPT_FAILED', 'invalid ciphertext_hash_sha384');
        }

        aeadFrameBytes = pqcBase64ToBytes(blob.aead_frame || '');
        const actualHashHex = pqcBytesToHex(sha384(aeadFrameBytes));
        if (!constantTimeEqual(utf8ToBytes(actualHashHex), utf8ToBytes(blob.ciphertext_hash_sha384))) {
            throw createPqcError('E_DECRYPT_FAILED', 'ciphertext_hash_sha384 mismatch');
        }

        if (senderBundle !== undefined) {
            sender = normalizePublicKeyBundle(senderBundle);
        } else if (typeof resolveSenderBundle === 'function') {
            const resolved = resolveSenderBundle(blob.sender_key_id);
            if (!resolved) {
                throw createPqcError('E_DECRYPT_FAILED', 'sender bundle not resolved');
            }
            sender = normalizePublicKeyBundle(resolved);
        } else {
            throw createPqcError('E_DECRYPT_FAILED', 'sender bundle required');
        }

        if (!constantTimeEqual(utf8ToBytes(sender.keyIdStr), utf8ToBytes(blob.sender_key_id))) {
            throw createPqcError('E_DECRYPT_FAILED', 'sender_key_id mismatch');
        }
        // §1.2 rule 3: strict-cnsa2 recipients never accept signatures from a 0x01 bundle
        if (recipient.bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1
            && sender.bundleSuite !== SUITE_IDS.PQC_STRICT_CNSA2_V1) {
            throw createPqcError('E_DECRYPT_FAILED', 'strict recipient rejects hybrid sender signature');
        }

        const canonicalRecipientsList = encodeTaskNodeCanonicalRecipientsList(
            blob.recipients,
            envelopeSuite
        );
        const sigMessage = buildTaskNodeV2SigInput({
            envelopeSuite,
            senderBundleSuite: sender.bundleSuite,
            ciphertextHashSha384: blob.ciphertext_hash_sha384,
            senderKeyId: blob.sender_key_id,
            canonicalRecipientsList,
        });
        senderSigBytes = pqcBase64ToBytes(blob.sender_sig || '');
        const sigOk = verifyBundleDetached({
            signerBundle: sender,
            message: sigMessage,
            signature: senderSigBytes,
            ctx: PQC_CTX_TASKNODE_BLOB,
        });
        if (!sigOk) {
            throw createPqcError('E_DECRYPT_FAILED', 'sender_sig verification failed');
        }

        shard = blob.recipients.find((entry) => entry && entry.recipient_key_id === recipient.keyIdStr);
    } catch (err) {
        if (err && err.code === 'E_DECRYPT_FAILED') { throw err; }
        throw createPqcError('E_DECRYPT_FAILED');
    }

    if (!shard) {
        throw buildNoTaskNodeKeyShardError();
    }

    try {
        const ctPq = pqcBase64ToBytes(shard.kem_ct_mlkem1024 || '');
        const ephPk = envelopeSuite === SUITE_IDS.PQC_HYBRID_CNSA2_V1
            ? pqcBase64ToBytes(shard.kem_ephemeral_x25519 || '')
            : EMPTY_BYTES;
        const wrappedFileKey = pqcBase64ToBytes(shard.wrapped_file_key || '');

        const kem = hybridKemDecaps({
            envelopeSuite,
            ctPq,
            ephPk,
            recipientBundle: recipient,
            recipientSkMlkem1024,
            recipientSkX25519,
            contextLabel: `tasknode-filekey-wrap:${recipient.keyIdStr}`,
        });
        const wrapAad = buildTaskNodeFileKeyWrapAad({
            envelopeSuite,
            recipientKeyId: recipient.keyIdStr,
            senderKeyId: blob.sender_key_id,
            ciphertextHashSha384: blob.ciphertext_hash_sha384,
        });
        const fileKey = aes256GcmDecrypt({
            key: kem.encKey,
            nonce: kem.encNonce,
            ciphertext: wrappedFileKey,
            aad: wrapAad,
        });
        if (fileKey.length !== 32) {
            throw createPqcError('E_DECRYPT_FAILED');
        }

        const opened = decryptAeadFrame({
            frame: aeadFrameBytes,
            expectedEnvelopeSuite: envelopeSuite,
            expectedFrameType: FRAME_TYPES.TASKNODE_BLOB,
            channelId: TASKNODE_V2_CHANNEL_ID,
            extraContext: utf8ToBytes(blob.sender_key_id),
            masterSymKey: fileKey,
        });
        const plaintext = bytesToUtf8(opened.plaintext);
        return {
            plaintext,
            plaintextBytes: opened.plaintext,
            envelopeSuite,
            senderKeyId: blob.sender_key_id,
            ciphertextHashSha384: blob.ciphertext_hash_sha384,
            senderBundle: sender,
        };
    } catch (err) {
        if (err && err.code === 'E_DECRYPT_FAILED') { throw err; }
        throw createPqcError('E_DECRYPT_FAILED');
    }
};

export const decryptTaskNodePayload = async (options = {}) => {
    const {
        blob,
        mnemonic,
        recipientBundle,
        recipientSkMlkem1024,
        recipientSkX25519,
        senderBundle,
        resolveSenderBundle,
    } = options;
    if (!blob) {
        throw new Error('MISSING_TASKNODE_DECRYPT_INPUT');
    }
    if (isTaskNodeEncryptedBlobV2(blob)) {
        if (!recipientBundle || !recipientSkMlkem1024) {
            throw new Error('MISSING_TASKNODE_DECRYPT_INPUT');
        }
        const opened = decryptTaskNodeBlobV2({
            blob,
            recipientBundle,
            recipientSkMlkem1024,
            recipientSkX25519,
            senderBundle,
            resolveSenderBundle,
        });
        return opened.plaintext;
    }
    if (!isTaskNodeEncryptedBlobV1(blob)) {
        throw new Error('UNSUPPORTED_TASKNODE_PAYLOAD');
    }
    if (!mnemonic) {
        throw new Error('MISSING_TASKNODE_DECRYPT_INPUT');
    }

    const libsodium = await getSodium();
    const keypair = await deriveTaskNodeX25519KeypairFromMnemonic(mnemonic);
    const recipientId = await deriveTaskNodeRecipientId(keypair.publicKey);
    const recipients = Array.isArray(blob.recipients) ? blob.recipients : [];
    const shard = recipients.find((entry) => entry && entry.recipient_id === recipientId);
    if (!shard) {
        throw buildNoTaskNodeKeyShardError();
    }

    const fileKey = libsodium.crypto_box_open_easy(
        base64ToBytes(shard.encrypted_file_key || ''),
        base64ToBytes(shard.wrap_nonce || ''),
        base64ToBytes(shard.ephemeral_pubkey || ''),
        keypair.privateKey
    );
    const plaintextBytes = libsodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null,
        base64ToBytes(blob.ciphertext || ''),
        null,
        base64ToBytes(blob.nonce || ''),
        fileKey
    );
    if (blob.content_hash && isHex(blob.content_hash)) {
        const contentHash = bytesToLowerHex(await sha256Bytes(plaintextBytes));
        if (contentHash !== String(blob.content_hash).toLowerCase()) {
            throw new Error('TASKNODE_CONTENT_HASH_MISMATCH');
        }
    }
    return textDecoder.decode(plaintextBytes);
};

export const encryptTaskNodePayloadForTests = async ({ plaintext, recipientPublicKeys } = {}) => {
    const libsodium = await getSodium();
    const textBytes = textEncoder.encode(String(plaintext || ''));
    const fileKey = libsodium.randombytes_buf(
        libsodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES
    );
    const nonce = libsodium.randombytes_buf(
        libsodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES
    );
    const ciphertext = libsodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
        textBytes,
        null,
        null,
        nonce,
        fileKey
    );
    const recipients = [];
    const keys = Array.isArray(recipientPublicKeys) ? recipientPublicKeys : [];
    for (let i = 0; i < keys.length; i += 1) {
        const recipientKey = base64ToBytes(keys[i]);
        const ephKeypair = libsodium.crypto_box_keypair();
        const wrapNonce = libsodium.randombytes_buf(libsodium.crypto_box_NONCEBYTES);
        const encryptedFileKey = libsodium.crypto_box_easy(
            fileKey,
            wrapNonce,
            recipientKey,
            ephKeypair.privateKey
        );
        recipients.push({
            recipient_id: await deriveTaskNodeRecipientId(recipientKey),
            ephemeral_pubkey: bytesToBase64(ephKeypair.publicKey),
            wrap_nonce: bytesToBase64(wrapNonce),
            encrypted_file_key: bytesToBase64(encryptedFileKey),
        });
    }
    return {
        version: 1,
        enc: TASKNODE_ENC_SUITE,
        nonce: bytesToBase64(nonce),
        ciphertext: bytesToBase64(ciphertext),
        content_hash: bytesToLowerHex(await sha256Bytes(textBytes)),
        recipients,
    };
};

export const decodeTaskNodePointerMemo = (memoDataHex) => {
    const bytes = hexToBytes(String(memoDataHex || ''));
    if (!bytes) { return null; }

    const pointer = {};
    let offset = 0;
    try {
        while (offset < bytes.length) {
            const tag = readVarint(bytes, offset);
            if (!tag) { break; }
            offset = tag.nextOffset;
            const fieldNumber = tag.value >>> 3;
            const wireType = tag.value & 0x07;

            if (fieldNumber === 1 && wireType === 2) {
                const field = readPointerString(bytes, offset);
                if (!field) { return null; }
                pointer.cid = field.value;
                offset = field.nextOffset;
            } else if (fieldNumber === 2 && wireType === 0) {
                const field = readVarint(bytes, offset);
                if (!field) { return null; }
                pointer.target = field.value;
                offset = field.nextOffset;
            } else if (fieldNumber === 3 && wireType === 0) {
                const field = readVarint(bytes, offset);
                if (!field) { return null; }
                pointer.kind = field.value;
                pointer.kindLabel = TASKNODE_KIND_LABELS[field.value] || String(field.value);
                offset = field.nextOffset;
            } else if (fieldNumber === 4 && wireType === 0) {
                const field = readVarint(bytes, offset);
                if (!field) { return null; }
                pointer.schema = field.value;
                offset = field.nextOffset;
            } else if (fieldNumber === 5 && wireType === 2) {
                const field = readPointerString(bytes, offset);
                if (!field) { return null; }
                pointer.taskId = field.value;
                offset = field.nextOffset;
            } else if (fieldNumber === 6 && wireType === 2) {
                const field = readPointerString(bytes, offset);
                if (!field) { return null; }
                pointer.threadId = field.value;
                offset = field.nextOffset;
            } else if (fieldNumber === 7 && wireType === 2) {
                const field = readPointerString(bytes, offset);
                if (!field) { return null; }
                pointer.contextId = field.value;
                offset = field.nextOffset;
            } else if (fieldNumber === 8 && wireType === 0) {
                const field = readVarint(bytes, offset);
                if (!field) { return null; }
                pointer.flags = field.value;
                offset = field.nextOffset;
            } else {
                const next = skipPointerField(bytes, offset, wireType);
                if (next < 0 || next > bytes.length) { return null; }
                offset = next;
            }
        }
    } catch (err) {
        return null;
    }

    return pointer.cid ? pointer : null;
};

const normalizeAccountTxEntry = (entry) => {
    const tx = entry?.tx_json || entry?.tx || entry?.transaction || entry;
    if (!tx) { return null; }
    if (typeof tx === 'string') {
        try {
            return JSON.parse(tx);
        } catch (err) {
            return null;
        }
    }
    return tx;
};

const rippleTimeToIso = (txDate) => {
    if (typeof txDate !== 'number') { return null; }
    const date = new Date((txDate + RIPPLE_EPOCH_OFFSET) * 1000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

export const extractTaskNodePointerEvents = (transactions, walletAddress) => {
    const rows = Array.isArray(transactions) ? transactions : [];
    const pointers = [];
    rows.forEach((entry) => {
        const tx = normalizeAccountTxEntry(entry);
        if (!tx || !Array.isArray(tx.Memos)) { return; }
        const txHash = tx.hash || tx.Hash || entry?.hash || entry?.tx_hash || null;
        const ledgerIndex = tx.ledger_index || tx.ledgerIndex || entry?.ledger_index || null;
        const createdAt = rippleTimeToIso(tx.date);
        tx.Memos.forEach((memoWrapper, memoIndex) => {
            const memo = memoWrapper?.Memo || memoWrapper || {};
            const memoType = hexToUtf8(memo.MemoType || memo.memo_type || '');
            const memoFormat = hexToUtf8(memo.MemoFormat || memo.memo_format || '');
            if (memoType !== 'pf.ptr' || memoFormat !== 'v4') { return; }
            const pointer = decodeTaskNodePointerMemo(memo.MemoData || memo.memo_data || '');
            if (!pointer || !pointer.cid) { return; }
            pointers.push({
                cid: pointer.cid,
                kind: pointer.kind,
                kindLabel: pointer.kindLabel || TASKNODE_KIND_LABELS[pointer.kind] || '',
                schema: pointer.schema || null,
                flags: pointer.flags || 0,
                taskId: pointer.taskId || null,
                threadId: pointer.threadId || null,
                contextId: pointer.contextId || null,
                txHash,
                ledgerIndex,
                memoIndex,
                createdAt,
                account: tx.Account || null,
                destination: tx.Destination || null,
                direction: tx.Account === walletAddress ? 'outbound' :
                    (tx.Destination === walletAddress ? 'inbound' : 'related'),
            });
        });
    });
    const seen = new Set();
    return pointers.filter((event) => {
        const key = [
            event.txHash || 'nohash',
            event.memoIndex,
            event.cid,
            event.kind,
            event.taskId || '',
        ].join(':');
        if (seen.has(key)) { return false; }
        seen.add(key);
        return true;
    }).sort((a, b) => {
        const aTime = a.createdAt ? Date.parse(a.createdAt) : 0;
        const bTime = b.createdAt ? Date.parse(b.createdAt) : 0;
        if (aTime !== bTime) { return bTime - aTime; }
        return (b.ledgerIndex || 0) - (a.ledgerIndex || 0);
    });
};

const buildTaskNodeProxyUrl = (path, params) => {
    const query = Object.keys(params || {}).filter((key) => params[key] !== undefined &&
        params[key] !== null && params[key] !== '').map((key) =>
        encodeURIComponent(key) + '=' + encodeURIComponent(String(params[key]))
    ).join('&');
    return path + (query ? '?' + query : '');
};

const fetchJsonWithTimeout = async (url, options = {}) => {
    const controller = new AbortController();
    const timeout = Number(options.timeoutMs) > 0 ?
        Math.floor(Number(options.timeoutMs)) : DEFAULT_TASKNODE_FETCH_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
        const response = await fetch(url, {
            method: options.method || 'GET',
            headers: options.headers,
            body: options.body,
            signal: controller.signal,
            cache: 'no-store',
        });
        const text = await response.text();
        let payload = null;
        if (text) {
            try {
                payload = JSON.parse(text);
            } catch (err) {
                throw new Error('INVALID_JSON_RESPONSE');
            }
        }
        if (!response.ok) {
            throw new Error(payload?.error || `HTTP_${response.status}`);
        }
        return payload;
    } finally {
        clearTimeout(timer);
    }
};

const assertWalletAddress = (value, label = 'walletAddress') => {
    const text = String(value || '').trim();
    if (!XRPL_ACCOUNT_RE.test(text)) {
        throw new Error(`INVALID_${String(label).toUpperCase()}`);
    }
    return text;
};

const normalizePftCurrency = (currency) => {
    const text = String(currency || DEFAULT_PFT_CURRENCY).trim().toUpperCase();
    if (!text || text.length > 20) {
        throw new Error('INVALID_PFT_CURRENCY');
    }
    return text;
};

export const normalizePftAmountValue = (amount) => {
    const text = String(amount || '').trim();
    if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/u.test(text) || Number(text) <= 0) {
        throw new Error('INVALID_PFT_AMOUNT');
    }
    if (text.indexOf('.') === -1) { return text; }
    return text.replace(/0+$/u, '').replace(/\.$/u, '');
};

export const pftToDrops = (amount) => {
    const normalized = normalizePftAmountValue(amount);
    const [whole, fraction = ''] = normalized.split('.');
    const paddedFraction = `${fraction}000000`.slice(0, 6);
    const drops = BigInt(whole) * DEFAULT_PFT_DROPS_PER_PFT + BigInt(paddedFraction || '0');
    if (drops <= 0n) {
        throw new Error('INVALID_PFT_AMOUNT');
    }
    return drops.toString();
};

export const dropsToPft = (drops) => {
    const text = String(drops || '0').trim();
    if (!/^-?\d+$/u.test(text)) {
        throw new Error('INVALID_PFT_DROPS');
    }
    const negative = text.startsWith('-');
    const raw = BigInt(negative ? text.slice(1) : text);
    const whole = raw / DEFAULT_PFT_DROPS_PER_PFT;
    const fraction = raw % DEFAULT_PFT_DROPS_PER_PFT;
    const fractionText = fraction.toString().padStart(6, '0').replace(/0+$/u, '');
    return `${negative ? '-' : ''}${whole.toString()}${fractionText ? `.${fractionText}` : ''}`;
};

const requestPftlRpc = async ({ method, params, timeoutMs } = {}) =>
    fetchJsonWithTimeout('/api/postfiat/pftl/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            method,
            params: Array.isArray(params) ? params : [params || {}],
        }),
        timeoutMs,
    });

const unwrapRpcResult = (response) => {
    const result = response?.result || response;
    if (result?.error) {
        throw new Error(result.error_message || result.error);
    }
    return result || {};
};

export const fetchPftBalance = async ({
    walletAddress,
    currency,
    timeoutMs,
    fetchRpc,
} = {}) => {
    const account = assertWalletAddress(walletAddress, 'walletAddress');
    const normalizedCurrency = normalizePftCurrency(currency);
    const rpc = fetchRpc || requestPftlRpc;
    const response = await rpc({
        method: 'account_info',
        params: [{
            account,
            ledger_index: 'validated',
        }],
        timeoutMs,
    });
    const result = unwrapRpcResult(response);
    const accountData = result.account_data || result.accountData || {};
    const balanceDrops = String(accountData.Balance || '0');
    return {
        walletAddress: account,
        currency: normalizedCurrency,
        balance: dropsToPft(balanceDrops),
        balanceDrops,
        found: Boolean(accountData.Account || accountData.Balance !== undefined),
        accountData,
    };
};

const normalizeNetworkIdForTx = (networkId) => {
    if (networkId === undefined || networkId === null || networkId === '') { return null; }
    const parsed = Number.parseInt(String(networkId), 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error('INVALID_PFTL_NETWORK_ID');
    }
    return parsed;
};

const buildPaymentMemos = (memoText) => {
    const text = String(memoText || '').trim();
    if (!text) { return undefined; }
    return [{
        Memo: {
            MemoType: messageToHex('pftdocs.peer-payment'),
            MemoFormat: messageToHex('text/plain'),
            MemoData: messageToHex(text.slice(0, 512)),
        },
    }];
};

export const buildPftPaymentTransaction = ({
    account,
    destination,
    amount,
    currency,
    sequence,
    fee,
    networkId,
    lastLedgerSequence,
    memoText,
} = {}) => {
    const tx = {
        TransactionType: 'Payment',
        Account: assertWalletAddress(account, 'account'),
        Destination: assertWalletAddress(destination, 'destination'),
        Amount: pftToDrops(amount),
        Fee: String(fee || DEFAULT_PFT_PAYMENT_FEE_DROPS),
        Sequence: Number(sequence),
    };
    normalizePftCurrency(currency);
    if (!Number.isInteger(tx.Sequence) || tx.Sequence < 0) {
        throw new Error('INVALID_PFT_SEQUENCE');
    }
    const normalizedNetworkId = normalizeNetworkIdForTx(networkId);
    if (normalizedNetworkId !== null && normalizedNetworkId >= 1025) {
        tx.NetworkID = normalizedNetworkId;
    }
    const ledgerSequence = Number(lastLedgerSequence);
    if (Number.isInteger(ledgerSequence) && ledgerSequence > 0) {
        tx.LastLedgerSequence = ledgerSequence;
    }
    const memos = buildPaymentMemos(memoText);
    if (memos) { tx.Memos = memos; }
    return tx;
};

export const submitPftPayment = async ({
    mnemonic,
    destination,
    amount,
    currency,
    networkId,
    timeoutMs,
    memoText,
    fetchRpc,
} = {}) => {
    const wallet = deriveXrplWalletFromMnemonic(mnemonic);
    const account = wallet.classicAddress;
    const normalizedCurrency = normalizePftCurrency(currency);
    const rpc = fetchRpc || requestPftlRpc;

    const accountInfo = unwrapRpcResult(await rpc({
        method: 'account_info',
        params: [{
            account,
            ledger_index: 'validated',
        }],
        timeoutMs,
    }));
    const accountData = accountInfo.account_data || accountInfo.accountData || {};
    const sequence = Number(accountData.Sequence);
    let lastLedgerSequence;
    try {
        const currentLedger = unwrapRpcResult(await rpc({
            method: 'ledger_current',
            params: [{}],
            timeoutMs,
        }));
        const currentIndex = Number(currentLedger.ledger_current_index);
        if (Number.isInteger(currentIndex) && currentIndex > 0) {
            lastLedgerSequence = currentIndex + DEFAULT_PFT_PAYMENT_LAST_LEDGER_OFFSET;
        }
    } catch (err) {
        lastLedgerSequence = undefined;
    }

    const transaction = buildPftPaymentTransaction({
        account,
        destination,
        amount,
        currency: normalizedCurrency,
        sequence,
        networkId,
        lastLedgerSequence,
        memoText,
    });
    const signed = wallet.sign(transaction);
    const submitted = await rpc({
        method: 'submit',
        params: [{
            tx_blob: signed.tx_blob,
        }],
        timeoutMs,
    });
    const result = unwrapRpcResult(submitted);
    return {
        walletAddress: account,
        destination: transaction.Destination,
        amount: normalizePftAmountValue(amount),
        amountDrops: transaction.Amount,
        currency: normalizedCurrency,
        transaction,
        hash: signed.hash || result.tx_json?.hash || result.tx_hash || null,
        txBlob: signed.tx_blob,
        result,
    };
};

const fetchTaskNodeAccountTxPage = async ({ walletAddress, marker, limit, timeoutMs } = {}) => {
    const url = buildTaskNodeProxyUrl(
        `/api/postfiat/pftl/account-tx/${encodeURIComponent(walletAddress)}`,
        {
            limit: limit || DEFAULT_TASKNODE_ACCOUNT_TX_LIMIT,
            marker: marker ? JSON.stringify(marker) : '',
        }
    );
    return fetchJsonWithTimeout(url, { timeoutMs });
};

const fetchTaskNodeAccountTx = async ({ walletAddress, limit, maxPages, timeoutMs } = {}) => {
    let marker = null;
    const pages = [];
    const transactions = [];
    const pageLimit = Number.isInteger(limit) && limit > 0 ?
        limit : DEFAULT_TASKNODE_ACCOUNT_TX_LIMIT;
    const pageMax = Number.isInteger(maxPages) && maxPages > 0 ?
        maxPages : DEFAULT_TASKNODE_MAX_PAGES;
    for (let pageIndex = 0; pageIndex < pageMax; pageIndex += 1) {
        const page = await fetchTaskNodeAccountTxPage({
            walletAddress,
            marker,
            limit: pageLimit,
            timeoutMs,
        });
        const result = page?.result || page || {};
        const txs = result.transactions || result.tx || [];
        if (Array.isArray(txs)) {
            transactions.push(...txs);
        }
        pages.push({
            count: Array.isArray(txs) ? txs.length : 0,
            marker: result.marker || null,
        });
        marker = result.marker || null;
        if (!marker) { break; }
    }
    return { transactions, pages, complete: !marker, nextMarker: marker };
};

const getTaskNodeIpfsCacheStorage = () => {
    try {
        return globalThis.localStorage || null;
    } catch (err) {
        return null;
    }
};

const readTaskNodeIpfsCacheIndex = (storage) => {
    try {
        const raw = storage.getItem(TASKNODE_IPFS_CACHE_INDEX_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
        return [];
    }
};

const writeTaskNodeIpfsCacheIndex = (storage, entries) => {
    try {
        storage.setItem(TASKNODE_IPFS_CACHE_INDEX_KEY, JSON.stringify(entries));
    } catch (err) {
        // Cache writes are best-effort.
    }
};

const pruneTaskNodeIpfsCache = (storage, index) => {
    const ordered = index.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const keep = ordered.slice(0, TASKNODE_IPFS_CACHE_MAX_ENTRIES);
    const keepSet = new Set(keep.map((entry) => entry.cid));
    ordered.slice(TASKNODE_IPFS_CACHE_MAX_ENTRIES).forEach((entry) => {
        try {
            storage.removeItem(TASKNODE_IPFS_CACHE_PREFIX + entry.cid);
        } catch (err) {
            // Ignore quota/cache cleanup failures.
        }
    });
    return keep.filter((entry) => keepSet.has(entry.cid));
};

const readTaskNodeIpfsCache = (cid) => {
    if (!cid) { return undefined; }
    const storage = getTaskNodeIpfsCacheStorage();
    if (!storage) { return undefined; }
    try {
        const raw = storage.getItem(TASKNODE_IPFS_CACHE_PREFIX + cid);
        if (!raw) { return undefined; }
        const record = JSON.parse(raw);
        if (!record || record.cid !== cid || !isTaskNodeEncryptedBlob(record.payload)) {
            storage.removeItem(TASKNODE_IPFS_CACHE_PREFIX + cid);
            return undefined;
        }
        const now = Date.now();
        const index = readTaskNodeIpfsCacheIndex(storage).filter((entry) =>
            entry && entry.cid !== cid
        );
        index.unshift({ cid, updatedAt: now });
        writeTaskNodeIpfsCacheIndex(storage, pruneTaskNodeIpfsCache(storage, index));
        return record.payload;
    } catch (err) {
        return undefined;
    }
};

const writeTaskNodeIpfsCache = (cid, payload) => {
    if (!cid || !isTaskNodeEncryptedBlob(payload)) { return; }
    const storage = getTaskNodeIpfsCacheStorage();
    if (!storage) { return; }
    try {
        const now = Date.now();
        storage.setItem(TASKNODE_IPFS_CACHE_PREFIX + cid, JSON.stringify({
            version: 1,
            cid,
            updatedAt: now,
            payload,
        }));
        const index = readTaskNodeIpfsCacheIndex(storage).filter((entry) =>
            entry && entry.cid !== cid
        );
        index.unshift({ cid, updatedAt: now });
        writeTaskNodeIpfsCacheIndex(storage, pruneTaskNodeIpfsCache(storage, index));
    } catch (err) {
        // Cache writes are best-effort.
    }
};

const fetchTaskNodeIpfsJson = async ({ cid, timeoutMs } = {}) => {
    const cached = readTaskNodeIpfsCache(cid);
    if (cached !== undefined) {
        return cached;
    }
    const url = `/api/postfiat/ipfs/${encodeURIComponent(cid)}`;
    const response = await fetchJsonWithTimeout(url, { timeoutMs });
    const payload = response && Object.prototype.hasOwnProperty.call(response, 'payload') ?
        response.payload : response;
    if (isTaskNodeEncryptedBlob(payload)) {
        writeTaskNodeIpfsCache(cid, payload);
    }
    return payload;
};

const isPlainObject = (value) =>
    Boolean(value && typeof value === 'object' && !Array.isArray(value));

const parseMaybeJson = (text) => {
    if (typeof text !== 'string') { return text; }
    try {
        return JSON.parse(text);
    } catch (err) {
        return text;
    }
};

const asArray = (value) => Array.isArray(value) ? value : [];

const normalizeIndexedText = (value) => {
    if (typeof value !== 'string') { return ''; }
    return value.trim();
};

const normalizeIndexedDate = (value) => {
    if (!value) { return null; }
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }
    if (typeof value === 'number') {
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? null : date.toISOString();
    }
    const date = new Date(String(value));
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const parseIndexedJsonField = (value) => {
    if (typeof value !== 'string') { return value; }
    const trimmed = value.trim();
    if (!trimmed) { return null; }
    if (!/^[{[]/u.test(trimmed)) { return value; }
    try {
        return JSON.parse(trimmed);
    } catch (err) {
        return value;
    }
};

const pickIndexedField = (row, names) => {
    for (let i = 0; i < names.length; i += 1) {
        const value = row?.[names[i]];
        if (value !== undefined && value !== null && value !== '') {
            return value;
        }
    }
    return null;
};

const normalizeIndexedCid = (value) => {
    const text = normalizeIndexedText(value);
    return text || null;
};

const normalizeIndexedPayload = (payload) => {
    const parsed = parseIndexedJsonField(payload);
    return typeof parsed === 'undefined' ? null : parsed;
};

const findCidInIndexedPayload = (payload) => {
    const parsed = normalizeIndexedPayload(payload);
    if (!parsed) { return null; }
    if (typeof parsed === 'string') {
        return normalizeIndexedCid(parsed);
    }
    if (!isPlainObject(parsed)) { return null; }
    const direct = pickIndexedField(parsed, [
        'artifact_cid',
        'artifactCid',
        'encrypted_cid',
        'encryptedCid',
        'response_cid',
        'responseCid',
        'context_doc_cid',
        'contextDocCid',
        'cid',
    ]);
    if (direct) {
        return normalizeIndexedCid(direct);
    }
    const artifact = isPlainObject(parsed.artifact) ? parsed.artifact : null;
    const artifactCid = artifact && pickIndexedField(artifact, [
        'encrypted_cid',
        'encryptedCid',
        'cid',
        'artifact_cid',
        'artifactCid',
    ]);
    if (artifactCid) {
        return normalizeIndexedCid(artifactCid);
    }
    const artifacts = asArray(parsed.artifacts);
    for (let i = 0; i < artifacts.length; i += 1) {
        const entry = artifacts[i];
        const entryCid = pickIndexedField(entry, [
            'encrypted_cid',
            'encryptedCid',
            'cid',
            'artifact_cid',
            'artifactCid',
        ]) || pickIndexedField(entry?.artifact, [
            'encrypted_cid',
            'encryptedCid',
            'cid',
            'artifact_cid',
            'artifactCid',
        ]);
        if (entryCid) {
            return normalizeIndexedCid(entryCid);
        }
    }
    return null;
};

const normalizeReadableText = (value) => {
    if (typeof value !== 'string') { return ''; }
    return value.replace(/\r\n/g, '\n').trim();
};

const pickReadableField = (obj, names) => {
    for (let i = 0; i < names.length; i += 1) {
        const text = normalizeReadableText(obj?.[names[i]]);
        if (text) { return text; }
    }
    return '';
};

const artifactReadableText = (entry) => {
    const artifact = isPlainObject(entry?.artifact) ? entry.artifact :
        (isPlainObject(entry) ? entry : {});
    const direct = pickReadableField(artifact, [
        'response',
        'response_text',
        'responseText',
        'codeSnippet',
        'code_snippet',
        'text',
        'content',
        'description',
        'url',
        'repoUrl',
        'repo_url',
    ]);
    if (direct) { return direct; }

    const imageDescription = pickReadableField(entry, [
        'image_description',
        'imageDescription',
    ]);
    if (imageDescription) { return imageDescription; }

    const fileName = normalizeReadableText(artifact.fileName || artifact.file_name);
    const mimeType = normalizeReadableText(artifact.mimeType || artifact.mime_type);
    if (fileName || mimeType) {
        return [fileName, mimeType].filter(Boolean).join(' ');
    }
    return '';
};

export const extractTaskNodeReadableText = (payload, event = {}) => {
    if (typeof payload === 'string') {
        return normalizeReadableText(payload);
    }
    if (!isPlainObject(payload)) { return ''; }

    const sections = [];
    const add = (text) => {
        const normalized = normalizeReadableText(text);
        if (normalized && !sections.includes(normalized)) {
            sections.push(normalized);
        }
    };

    add(pickReadableField(payload, [
        'response_text',
        'responseText',
        'response',
        'reward_summary',
        'rewardSummary',
        'codeSnippet',
        'code_snippet',
        'image_description',
        'imageDescription',
        'text',
        'content',
        'description',
        'title',
    ]));

    add(artifactReadableText(payload.artifact));
    asArray(payload.artifacts).forEach((entry) => {
        add(artifactReadableText(entry));
    });

    if (isPlainObject(payload.reward_payload)) {
        add(pickReadableField(payload.reward_payload, [
            'summary',
            'reason',
            'response',
            'text',
            'description',
        ]));
    }

    if (!sections.length) {
        add(event.title || event.cid || '');
    }
    return sections.join('\n\n');
};

const summarizeTaskPayload = (payload, event = {}) => {
    const preview = extractTaskNodeReadableText(payload, event);
    if (typeof payload === 'string') {
        return {
            taskId: event.taskId || null,
            phase: event.eventType || event.kindLabel || '',
            verificationType: event.artifactType || '',
            createdAt: event.createdAt || null,
            artifactCount: event.artifactCount || 0,
            preview,
        };
    }
    const obj = isPlainObject(payload) ? payload : {};
    const artifacts = Array.isArray(obj.artifacts) ? obj.artifacts : [];
    const firstArtifact = artifacts[0] || {};
    return {
        taskId: obj.task_id || obj.taskId || event.taskId || null,
        phase: obj.phase || event.eventType || event.kindLabel || '',
        verificationType: obj.verification_type || obj.verificationType ||
            obj.artifact_type || obj.artifactType || firstArtifact.evidence_type ||
            event.artifactType || '',
        createdAt: obj.created_at || obj.createdAt || event.createdAt || null,
        artifactCount: artifacts.length || obj.artifact_count || obj.artifactCount ||
            event.artifactCount || (obj.artifact ? 1 : 0),
        preview,
    };
};

const hydratePointerEvents = async ({
    events,
    mnemonic,
    recipientBundle,
    recipientSkMlkem1024,
    recipientSkX25519,
    senderBundle,
    resolveSenderBundle,
    maxDetails,
    timeoutMs,
    fetchIpfsJson = fetchTaskNodeIpfsJson,
} = {}) => {
    const rows = [];
    const failures = [];
    const limit = Math.max(0, Number.isInteger(maxDetails) ? maxDetails : 0);
    const selected = (Array.isArray(events) ? events : []).slice(0, limit);
    for (let i = 0; i < selected.length; i += 1) {
        const event = selected[i];
        if (!event.cid) {
            rows.push({
                ...event,
                payload: event.payload || null,
                plaintext: null,
                decrypted: false,
                summary: summarizeTaskPayload(event.payload, event),
            });
            continue;
        }
        try {
            const blob = await fetchIpfsJson({ cid: event.cid, timeoutMs });
            let plaintext = null;
            let payload = blob;
            if (isTaskNodeEncryptedBlob(blob)) {
                plaintext = await decryptTaskNodePayload({
                    blob,
                    mnemonic,
                    recipientBundle,
                    recipientSkMlkem1024,
                    recipientSkX25519,
                    senderBundle,
                    resolveSenderBundle,
                });
                payload = parseMaybeJson(plaintext);
            }
            rows.push({
                ...event,
                payload,
                plaintext,
                decrypted: plaintext !== null,
                eventPayload: event.payload || null,
                summary: summarizeTaskPayload(payload, event),
            });
        } catch (err) {
            failures.push({
                cid: event.cid,
                txHash: event.txHash,
                taskId: event.taskId,
                kind: event.kindLabel,
                error: err?.message || String(err),
            });
            rows.push({
                ...event,
                payload: null,
                plaintext: null,
                decrypted: false,
                error: err?.message || String(err),
                eventPayload: event.payload || null,
                summary: summarizeTaskPayload(event.payload, event),
            });
        }
    }
    return { rows, failures };
};

const groupTaskHistoryRows = (events) => {
    const grouped = new Map();
    events.forEach((event) => {
        const summary = event.summary || {};
        const taskId = event.taskId || summary.taskId || event.contextId ||
            `cid:${event.cid}`;
        if (!grouped.has(taskId)) {
            grouped.set(taskId, {
                taskId,
                latestAt: event.createdAt || summary.createdAt || null,
                events: [],
                latest: event,
            });
        }
        const row = grouped.get(taskId);
        row.events.push(event);
        const eventTime = Date.parse(event.createdAt || summary.createdAt || '') || 0;
        const latestTime = Date.parse(row.latestAt || '') || 0;
        if (eventTime >= latestTime) {
            row.latestAt = event.createdAt || summary.createdAt || row.latestAt;
            row.latest = event;
        }
    });
    return Array.from(grouped.values()).sort((a, b) => {
        const aTime = Date.parse(a.latestAt || '') || 0;
        const bTime = Date.parse(b.latestAt || '') || 0;
        return bTime - aTime;
    });
};

const taskEventTypeToKind = (eventType) => {
    switch (eventType) {
    case 'submission_recorded':
    case 'evidence_uploaded':
    case 'verification_response_evidence':
    case 'verification_responded':
        return TASKNODE_CONTENT_KIND.TASK_SUBMISSION;
    case 'reward_paid':
    case 'reward_skipped':
        return TASKNODE_CONTENT_KIND.REWARD;
    case 'task_generated':
        return TASKNODE_CONTENT_KIND.TASK;
    default:
        return TASKNODE_CONTENT_KIND.TASK_UPDATE;
    }
};

const normalizeIndexedTaskRows = (rows) => {
    const map = new Map();
    asArray(rows).forEach((row) => {
        if (!row) { return; }
        const id = normalizeIndexedText(pickIndexedField(row, ['id', 'task_id', 'taskId']));
        if (!id) { return; }
        map.set(id, {
            id,
            title: pickIndexedField(row, ['title', 'task_title', 'taskTitle']) || '',
            status: pickIndexedField(row, ['status']) || '',
            verificationType: pickIndexedField(row, [
                'verification_type',
                'verificationType',
            ]) || '',
            createdAt: normalizeIndexedDate(pickIndexedField(row, ['created_at', 'createdAt'])),
        });
    });
    return map;
};

export const normalizeIndexedTaskNodeSnapshot = ({
    walletAddress,
    tasks,
    taskEvents,
    taskSubmissions,
    submissions,
    contextRevisions,
    context,
} = {}) => {
    const taskMap = normalizeIndexedTaskRows(tasks);
    const contextRows = asArray(contextRevisions || context).map((row, index) => {
        const cid = normalizeIndexedCid(pickIndexedField(row, [
            'cid',
            'context_doc_cid',
            'contextDocCid',
        ]));
        if (!cid) { return null; }
        return {
            cid,
            kind: TASKNODE_CONTENT_KIND.CONTEXT,
            kindLabel: TASKNODE_KIND_LABELS[TASKNODE_CONTENT_KIND.CONTEXT],
            schema: null,
            flags: 0,
            taskId: null,
            threadId: null,
            contextId: pickIndexedField(row, ['id', 'context_id', 'contextId']) || null,
            txHash: pickIndexedField(row, ['tx_hash', 'txHash', 'pftl_tx_hash', 'pftlTxHash']) || null,
            ledgerIndex: pickIndexedField(row, ['ledger_index', 'ledgerIndex']) || null,
            memoIndex: pickIndexedField(row, ['memo_index', 'memoIndex']) || index,
            createdAt: normalizeIndexedDate(pickIndexedField(row, [
                'created_at',
                'createdAt',
                'tx_timestamp',
                'txTimestamp',
            ])),
            account: walletAddress || null,
            destination: null,
            direction: 'indexed',
            source: 'pftasks.context_revisions',
            version: pickIndexedField(row, ['context_version', 'contextVersion']) || null,
            wordCount: pickIndexedField(row, ['word_count', 'wordCount']) || null,
        };
    }).filter(Boolean);

    const taskRows = asArray(taskEvents).map((row, index) => {
        const payload = normalizeIndexedPayload(pickIndexedField(row, [
            'event_payload',
            'eventPayload',
            'payload',
        ]));
        const taskId = normalizeIndexedText(pickIndexedField(row, [
            'task_id',
            'taskId',
        ]));
        const eventType = normalizeIndexedText(pickIndexedField(row, [
            'event_type',
            'eventType',
        ])) || 'task_update';
        const kind = taskEventTypeToKind(eventType);
        const task = taskMap.get(taskId) || {};
        return {
            cid: findCidInIndexedPayload(payload),
            kind,
            kindLabel: TASKNODE_KIND_LABELS[kind],
            schema: null,
            flags: 0,
            taskId: taskId || null,
            threadId: null,
            contextId: null,
            txHash: pickIndexedField(row, ['pftl_tx_hash', 'pftlTxHash', 'tx_hash', 'txHash']) || null,
            ledgerIndex: pickIndexedField(row, ['ledger_index', 'ledgerIndex']) || null,
            memoIndex: pickIndexedField(row, ['memo_index', 'memoIndex']) || index,
            createdAt: normalizeIndexedDate(pickIndexedField(row, ['created_at', 'createdAt'])),
            account: walletAddress || null,
            destination: null,
            direction: 'indexed',
            source: 'pftasks.task_events',
            eventId: pickIndexedField(row, ['id', 'event_id', 'eventId']) || null,
            eventType,
            payload,
            title: task.title || '',
            status: task.status || '',
            artifactType: task.verificationType || '',
        };
    });

    const seenSubmissionKeys = new Set(taskRows.map((row) => [
        row.taskId || '',
        row.cid || '',
        row.txHash || '',
        row.eventType || '',
    ].join(':')));
    asArray(taskSubmissions || submissions).forEach((row, index) => {
        const taskId = normalizeIndexedText(pickIndexedField(row, ['task_id', 'taskId']));
        const cid = normalizeIndexedCid(pickIndexedField(row, ['artifact_cid', 'artifactCid']));
        const txHash = pickIndexedField(row, ['pftl_tx_hash', 'pftlTxHash', 'tx_hash', 'txHash']) || null;
        const key = [taskId || '', cid || '', txHash || '', 'submission_recorded'].join(':');
        if (seenSubmissionKeys.has(key)) { return; }
        seenSubmissionKeys.add(key);
        const artifacts = asArray(normalizeIndexedPayload(pickIndexedField(row, [
            'evidence_artifacts',
            'evidenceArtifacts',
        ])));
        const task = taskMap.get(taskId) || {};
        taskRows.push({
            cid,
            kind: TASKNODE_CONTENT_KIND.TASK_SUBMISSION,
            kindLabel: TASKNODE_KIND_LABELS[TASKNODE_CONTENT_KIND.TASK_SUBMISSION],
            schema: null,
            flags: 0,
            taskId: taskId || null,
            threadId: null,
            contextId: null,
            txHash,
            ledgerIndex: pickIndexedField(row, ['ledger_index', 'ledgerIndex']) || null,
            memoIndex: pickIndexedField(row, ['memo_index', 'memoIndex']) || index,
            createdAt: normalizeIndexedDate(pickIndexedField(row, ['created_at', 'createdAt'])),
            account: walletAddress || null,
            destination: null,
            direction: 'indexed',
            source: 'pftasks.task_submissions',
            eventId: pickIndexedField(row, ['id', 'submission_id', 'submissionId']) || null,
            eventType: 'submission_recorded',
            artifactType: pickIndexedField(row, ['artifact_type', 'artifactType']) ||
                task.verificationType || '',
            artifactCount: artifacts.length || (cid ? 1 : 0),
            payload: {
                submission_id: pickIndexedField(row, ['id', 'submission_id', 'submissionId']) || null,
                task_id: taskId || null,
                artifact_cid: cid,
                artifact_type: pickIndexedField(row, ['artifact_type', 'artifactType']) || '',
                artifacts,
            },
            title: task.title || '',
            status: task.status || '',
        });
    });

    const sortDesc = (a, b) => {
        const aTime = Date.parse(a.createdAt || '') || 0;
        const bTime = Date.parse(b.createdAt || '') || 0;
        if (aTime !== bTime) { return bTime - aTime; }
        return (b.ledgerIndex || 0) - (a.ledgerIndex || 0);
    };

    return {
        contextEvents: contextRows.sort(sortDesc),
        taskEvents: taskRows.sort(sortDesc),
    };
};

const getIndexedSnapshot = (options) => {
    const indexedData = options.indexedData || options.snapshot || {};
    return {
        walletAddress: options.walletAddress ||
            pickIndexedField(indexedData.wallet || indexedData, [
                'wallet_address',
                'walletAddress',
                'address',
            ]) || null,
        contextRevisions: options.contextRevisions || indexedData.contextRevisions ||
            indexedData.context_revisions || indexedData.context || [],
        tasks: options.tasks || indexedData.tasks || [],
        taskEvents: options.taskEvents || indexedData.taskEvents ||
            indexedData.task_events || [],
        taskSubmissions: options.taskSubmissions || options.submissions ||
            indexedData.taskSubmissions || indexedData.task_submissions ||
            indexedData.submissions || [],
    };
};

export const loadIndexedTaskNodeHistory = async (options = {}) => {
    const {
        mnemonic,
        maxTaskDetails = DEFAULT_TASKNODE_MAX_TASK_DETAILS,
        maxContextDetails = DEFAULT_TASKNODE_MAX_CONTEXT_DETAILS,
        timeoutMs = DEFAULT_TASKNODE_FETCH_TIMEOUT_MS,
        fetchIpfsJson = fetchTaskNodeIpfsJson,
    } = options;
    if (!mnemonic) {
        throw new Error('POSTFIAT_WALLET_SESSION_REQUIRED');
    }
    const wallet = deriveWalletFromMnemonic(mnemonic);
    const snapshot = getIndexedSnapshot(options);
    const address = snapshot.walletAddress || wallet.address;
    if (address !== wallet.address) {
        throw new Error('POSTFIAT_WALLET_ACCOUNT_MISMATCH');
    }

    const normalized = normalizeIndexedTaskNodeSnapshot({
        walletAddress: address,
        contextRevisions: snapshot.contextRevisions,
        tasks: snapshot.tasks,
        taskEvents: snapshot.taskEvents,
        taskSubmissions: snapshot.taskSubmissions,
    });
    const taskHydration = await hydratePointerEvents({
        events: normalized.taskEvents,
        mnemonic,
        maxDetails: maxTaskDetails,
        timeoutMs,
        fetchIpfsJson,
    });
    const contextHydration = await hydratePointerEvents({
        events: normalized.contextEvents,
        mnemonic,
        maxDetails: maxContextDetails,
        timeoutMs,
        fetchIpfsJson,
    });
    const taskDetailLimit = Math.max(0, Number.isInteger(maxTaskDetails) ?
        maxTaskDetails : DEFAULT_TASKNODE_MAX_TASK_DETAILS);
    const taskRows = taskHydration.rows.concat(normalized.taskEvents.slice(taskDetailLimit)
        .map((event) => ({
            ...event,
            payload: event.payload || null,
            plaintext: null,
            decrypted: false,
            summary: summarizeTaskPayload(event.payload, event),
            detailDeferred: true,
        })));
    const latestContext = contextHydration.rows[0] || null;

    return {
        walletAddress: address,
        scannedTransactions: 0,
        accountTxPages: [],
        accountTxComplete: true,
        pointerCount: normalized.taskEvents.length + normalized.contextEvents.length,
        taskEventCount: normalized.taskEvents.length,
        contextUpdateCount: normalized.contextEvents.length,
        tasks: groupTaskHistoryRows(taskRows),
        taskEvents: taskRows,
        taskHydrationFailures: taskHydration.failures,
        contextUpdates: normalized.contextEvents,
        contextDetails: contextHydration.rows,
        contextHydrationFailures: contextHydration.failures,
        latestContext: latestContext ? {
            cid: latestContext.cid,
            txHash: latestContext.txHash,
            ledgerIndex: latestContext.ledgerIndex,
            createdAt: latestContext.createdAt,
            text: typeof latestContext.payload === 'string' ?
                latestContext.payload : latestContext.plaintext,
            payload: latestContext.payload,
            decrypted: latestContext.decrypted,
            error: latestContext.error || null,
        } : null,
        source: {
            indexed: 'pftasks',
            ipfs: '/api/postfiat/ipfs',
        },
    };
};

export const loadTaskNodeHistory = async ({
    mnemonic,
    walletAddress,
    accountTxLimit = DEFAULT_TASKNODE_ACCOUNT_TX_LIMIT,
    maxPages = DEFAULT_TASKNODE_MAX_PAGES,
    maxTaskDetails = DEFAULT_TASKNODE_MAX_TASK_DETAILS,
    maxContextDetails = DEFAULT_TASKNODE_MAX_CONTEXT_DETAILS,
    timeoutMs = DEFAULT_TASKNODE_FETCH_TIMEOUT_MS,
} = {}) => {
    if (!mnemonic) {
        throw new Error('POSTFIAT_WALLET_SESSION_REQUIRED');
    }
    const wallet = deriveWalletFromMnemonic(mnemonic);
    const address = walletAddress || wallet.address;
    if (address !== wallet.address) {
        throw new Error('POSTFIAT_WALLET_ACCOUNT_MISMATCH');
    }

    const txHistory = await fetchTaskNodeAccountTx({
        walletAddress: address,
        limit: accountTxLimit,
        maxPages,
        timeoutMs,
    });
    const pointerEvents = extractTaskNodePointerEvents(txHistory.transactions, address);
    const contextEvents = pointerEvents.filter((event) =>
        event.kind === TASKNODE_CONTENT_KIND.CONTEXT
    );
    const taskPointerEvents = pointerEvents.filter((event) =>
        TASKNODE_TASK_KINDS.has(event.kind) || event.taskId
    );

    const taskHydration = await hydratePointerEvents({
        events: taskPointerEvents,
        mnemonic,
        maxDetails: maxTaskDetails,
        timeoutMs,
    });
    const contextHydration = await hydratePointerEvents({
        events: contextEvents,
        mnemonic,
        maxDetails: maxContextDetails,
        timeoutMs,
    });
    const taskDetailLimit = Math.max(0, Number.isInteger(maxTaskDetails) ?
        maxTaskDetails : DEFAULT_TASKNODE_MAX_TASK_DETAILS);
    const taskRows = taskHydration.rows.concat(taskPointerEvents.slice(taskDetailLimit)
        .map((event) => ({
            ...event,
            payload: null,
            plaintext: null,
            decrypted: false,
            summary: {},
            detailDeferred: true,
        })));
    const latestContext = contextHydration.rows[0] || null;

    return {
        walletAddress: address,
        scannedTransactions: txHistory.transactions.length,
        accountTxPages: txHistory.pages,
        accountTxComplete: txHistory.complete,
        pointerCount: pointerEvents.length,
        taskEventCount: taskPointerEvents.length,
        contextUpdateCount: contextEvents.length,
        tasks: groupTaskHistoryRows(taskRows),
        taskEvents: taskRows,
        taskHydrationFailures: taskHydration.failures,
        contextUpdates: contextEvents,
        contextDetails: contextHydration.rows,
        contextHydrationFailures: contextHydration.failures,
        latestContext: latestContext ? {
            cid: latestContext.cid,
            txHash: latestContext.txHash,
            ledgerIndex: latestContext.ledgerIndex,
            createdAt: latestContext.createdAt,
            text: typeof latestContext.payload === 'string' ?
                latestContext.payload : latestContext.plaintext,
            payload: latestContext.payload,
            decrypted: latestContext.decrypted,
            error: latestContext.error || null,
        } : null,
        source: {
            accountTx: '/api/postfiat/pftl/account-tx',
            ipfs: '/api/postfiat/ipfs',
        },
    };
};

const deriveLegacyVaultKeyV1 = async ({ password, salt, iterations }) => {
    if (!password) {
        throw new Error('MISSING_WALLET_PASSWORD');
    }
    const cryptoApi = getCrypto();
    const keyMaterial = await cryptoApi.subtle.importKey(
        'raw',
        textEncoder.encode(password),
        { name: 'PBKDF2' },
        false,
        ['deriveKey']
    );

    return cryptoApi.subtle.deriveKey(
        {
            name: 'PBKDF2',
            salt,
            iterations,
            hash: 'SHA-256',
        },
        keyMaterial,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
    );
};

const buildVaultV2Aad = ({ address, kdfName }) =>
    utf8ToBytes(`pftdocs-wallet-vault-v2:${address || ''}:${kdfName || ''}`);

/**
 * Legacy v1 PBKDF2-SHA256 vault sealer retained for migration testing and
 * backwards-compatibility verification. New vaults MUST use `encryptMnemonicVault` (v2).
 */
export const encryptLegacyMnemonicVaultV1 = async ({ password, mnemonic, iterations, createdAt } = {}) => {
    const wallet = deriveWalletFromMnemonic(mnemonic);
    const normalizedIterations = iterations || WALLET_VAULT_KDF_ITERATIONS;
    const cryptoApi = getCrypto();
    const salt = cryptoApi.getRandomValues(new Uint8Array(WALLET_VAULT_SALT_BYTES));
    const iv = cryptoApi.getRandomValues(new Uint8Array(WALLET_VAULT_IV_BYTES));
    const key = await deriveLegacyVaultKeyV1({ password, salt, iterations: normalizedIterations });
    const payload = {
        mnemonic: wallet.mnemonic,
        address: wallet.address,
        derivationPath: wallet.derivationPath,
    };
    const ciphertext = await cryptoApi.subtle.encrypt(
        { name: 'AES-GCM', iv },
        key,
        textEncoder.encode(JSON.stringify(payload))
    );

    return {
        version: WALLET_VAULT_LEGACY_VERSION,
        address: wallet.address,
        derivationPath: wallet.derivationPath,
        createdAt: createdAt || new Date().toISOString(),
        kdf: {
            name: 'PBKDF2',
            hash: 'SHA-256',
            iterations: normalizedIterations,
            salt: bytesToBase64(salt),
        },
        cipher: {
            name: 'AES-GCM',
            iv: bytesToBase64(iv),
        },
        ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    };
};

/**
 * Seals a v2 local browser wallet vault using `scrypt (N=32768, r=8, p=1)` +
 * `AES-256-GCM` (hybrid default) or `PBKDF2-SHA-512` (600,000 iterations) in
 * strict mode (`suiteId = 0x02`).
 */
export const encryptMnemonicVault = async ({
    password,
    mnemonic,
    suiteId = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
    scryptParams,
    iterations,
    createdAt,
} = {}) => {
    if (!password) {
        throw new Error('MISSING_WALLET_PASSWORD');
    }
    assertPqcSuiteId(suiteId, 'suiteId');
    const wallet = deriveWalletFromMnemonic(mnemonic);
    const salt = randomBytes(WALLET_VAULT_V2_SALT_BYTES);
    const iv = randomBytes(WALLET_VAULT_IV_BYTES);

    let key;
    let kdf;
    if (suiteId === SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        const normalizedIterations = iterations || WALLET_VAULT_STRICT_PBKDF2_ITERATIONS;
        key = await pbkdf2Sha512Async({
            password,
            salt,
            iterations: normalizedIterations,
            dkLen: 32,
        });
        kdf = {
            name: 'PBKDF2',
            hash: 'SHA-512',
            iterations: normalizedIterations,
            dkLen: 32,
            salt: pqcBytesToBase64(salt),
        };
    } else {
        const N = scryptParams?.N ?? WALLET_VAULT_SCRYPT_N;
        const r = scryptParams?.r ?? WALLET_VAULT_SCRYPT_R;
        const p = scryptParams?.p ?? WALLET_VAULT_SCRYPT_P;
        key = scryptKdf({
            password,
            salt,
            N,
            r,
            p,
            dkLen: 32,
        });
        kdf = {
            name: 'scrypt',
            N,
            r,
            p,
            dkLen: 32,
            salt: pqcBytesToBase64(salt),
        };
    }

    const payload = {
        mnemonic: wallet.mnemonic,
        address: wallet.address,
        derivationPath: wallet.derivationPath,
    };
    const aad = buildVaultV2Aad({ address: wallet.address, kdfName: kdf.name });
    const ciphertext = aes256GcmEncrypt({
        key,
        nonce: iv,
        plaintext: utf8ToBytes(JSON.stringify(payload)),
        aad,
    });

    return {
        version: WALLET_VAULT_VERSION,
        suiteId,
        address: wallet.address,
        derivationPath: wallet.derivationPath,
        createdAt: createdAt || new Date().toISOString(),
        kdf,
        cipher: {
            name: 'AES-256-GCM',
            iv: pqcBytesToBase64(iv),
        },
        ciphertext: pqcBytesToBase64(ciphertext),
    };
};

export const decryptMnemonicVault = async ({ password, record } = {}) => {
    if (!password) {
        throw new Error('MISSING_WALLET_PASSWORD');
    }
    if (!record || (record.version !== WALLET_VAULT_LEGACY_VERSION && record.version !== WALLET_VAULT_VERSION)) {
        throw new Error('INVALID_WALLET_VAULT');
    }

    if (record.version === WALLET_VAULT_LEGACY_VERSION) {
        const cryptoApi = getCrypto();
        const salt = base64ToBytes(record.kdf?.salt || '');
        const iv = base64ToBytes(record.cipher?.iv || '');
        const ciphertext = base64ToBytes(record.ciphertext || '');
        const key = await deriveLegacyVaultKeyV1({
            password,
            salt,
            iterations: record.kdf?.iterations || WALLET_VAULT_KDF_ITERATIONS,
        });
        const plaintext = await cryptoApi.subtle.decrypt(
            { name: 'AES-GCM', iv },
            key,
            ciphertext
        );
        const payload = JSON.parse(textDecoder.decode(plaintext));
        const wallet = deriveWalletFromMnemonic(payload.mnemonic);
        if (record.address && wallet.address !== record.address) {
            throw new Error('WALLET_VAULT_ADDRESS_MISMATCH');
        }
        return wallet.mnemonic;
    }

    const kdf = record.kdf;
    if (!kdf || typeof kdf !== 'object') {
        throw new Error('INVALID_WALLET_VAULT');
    }
    const salt = pqcBase64ToBytes(kdf.salt || '');
    const iv = pqcBase64ToBytes(record.cipher?.iv || '');
    const ciphertext = pqcBase64ToBytes(record.ciphertext || '');
    if (salt.length < 16 || iv.length !== WALLET_VAULT_IV_BYTES || ciphertext.length < 16) {
        throw new Error('INVALID_WALLET_VAULT');
    }

    let key;
    if (kdf.name === 'scrypt') {
        if (!Number.isInteger(kdf.N) || !Number.isInteger(kdf.r) || !Number.isInteger(kdf.p)) {
            throw new Error('INVALID_WALLET_VAULT');
        }
        key = scryptKdf({
            password,
            salt,
            N: kdf.N,
            r: kdf.r,
            p: kdf.p,
            dkLen: 32,
        });
    } else if (kdf.name === 'PBKDF2' && kdf.hash === 'SHA-512') {
        if (!Number.isInteger(kdf.iterations) || kdf.iterations < 1) {
            throw new Error('INVALID_WALLET_VAULT');
        }
        key = await pbkdf2Sha512Async({
            password,
            salt,
            iterations: kdf.iterations,
            dkLen: 32,
        });
    } else {
        throw new Error('INVALID_WALLET_VAULT');
    }

    const aad = buildVaultV2Aad({ address: record.address, kdfName: kdf.name });
    const plaintextBytes = aes256GcmDecrypt({
        key,
        nonce: iv,
        ciphertext,
        aad,
    });
    const payload = JSON.parse(bytesToUtf8(plaintextBytes));
    const wallet = deriveWalletFromMnemonic(payload.mnemonic);
    if (record.address && wallet.address !== record.address) {
        throw new Error('WALLET_VAULT_ADDRESS_MISMATCH');
    }
    return wallet.mnemonic;
};

export const getSavedWalletRecord = (storage) => {
    const store = getStorage(storage);
    const raw = store.getItem(WALLET_VAULT_STORAGE_KEY);
    if (!raw) { return null; }
    return JSON.parse(raw);
};

export const getSavedWalletMeta = (storage) => {
    const record = getSavedWalletRecord(storage);
    if (!record) { return null; }
    const kdfMeta = record.kdf && {
        name: record.kdf.name,
        ...(record.kdf.hash !== undefined ? { hash: record.kdf.hash } : {}),
        ...(record.kdf.iterations !== undefined ? { iterations: record.kdf.iterations } : {}),
        ...(record.kdf.N !== undefined ? { N: record.kdf.N, r: record.kdf.r, p: record.kdf.p, dkLen: record.kdf.dkLen } : {}),
    };
    return {
        version: record.version,
        ...(record.suiteId !== undefined ? { suiteId: record.suiteId } : {}),
        address: record.address,
        derivationPath: record.derivationPath,
        createdAt: record.createdAt,
        kdf: kdfMeta,
    };
};

export const hasSavedWallet = (storage) => Boolean(getSavedWalletMeta(storage));

export const saveWallet = async (password, mnemonic, options = {}) => {
    const store = getStorage(options.storage);
    const record = await encryptMnemonicVault({
        password,
        mnemonic,
        suiteId: options.suiteId,
        scryptParams: options.scryptParams,
        iterations: options.iterations,
        createdAt: options.createdAt,
    });
    store.setItem(WALLET_VAULT_STORAGE_KEY, JSON.stringify(record));
    return getSavedWalletMeta(store);
};

export const unlockSavedWallet = async (password, options = {}) => {
    const store = getStorage(options.storage);
    const record = getSavedWalletRecord(store);
    if (!record) {
        throw new Error('NO_SAVED_WALLET');
    }
    const mnemonic = await decryptMnemonicVault({ password, record });
    let migrated = false;
    if (record.version === WALLET_VAULT_LEGACY_VERSION && options.autoMigrate !== false) {
        const upgraded = await encryptMnemonicVault({
            password,
            mnemonic,
            suiteId: options.suiteId,
            scryptParams: options.scryptParams,
            iterations: options.iterations,
            createdAt: record.createdAt,
        });
        store.setItem(WALLET_VAULT_STORAGE_KEY, JSON.stringify(upgraded));
        migrated = true;
    }
    return {
        mnemonic,
        wallet: deriveWalletFromMnemonic(mnemonic),
        meta: getSavedWalletMeta(store),
        migrated,
    };
};

export const clearSavedWallet = (storage) => {
    const store = getStorage(storage);
    store.removeItem(WALLET_VAULT_STORAGE_KEY);
};

export const createSessionWallet = async (mnemonic, options = {}) => {
    const wallet = deriveWalletFromMnemonic(mnemonic);
    const cryptoApi = getCrypto();
    const storage = getSessionStorage(options.storage);
    const keyStore = getSessionKeyStore(options.keyStore);
    const key = await cryptoApi.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
    );
    const iv = cryptoApi.getRandomValues(new Uint8Array(WALLET_VAULT_IV_BYTES));
    const payload = {
        mnemonic: wallet.mnemonic,
        address: wallet.address,
        derivationPath: wallet.derivationPath,
        createdAt: options.createdAt || new Date().toISOString(),
    };
    const ciphertext = await cryptoApi.subtle.encrypt(
        { name: 'AES-GCM', iv },
        key,
        textEncoder.encode(JSON.stringify(payload))
    );

    await keyStore.put(key);
    storage.setItem(SESSION_WALLET_STORAGE_KEY, JSON.stringify({
        version: 1,
        address: wallet.address,
        derivationPath: wallet.derivationPath,
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    }));

    return {
        address: wallet.address,
        derivationPath: wallet.derivationPath,
    };
};

export const restoreSessionWallet = async (options = {}) => {
    const cryptoApi = getCrypto();
    const storage = getSessionStorage(options.storage);
    const keyStore = getSessionKeyStore(options.keyStore);
    const raw = storage.getItem(SESSION_WALLET_STORAGE_KEY);
    if (!raw) {
        return null;
    }

    try {
        const record = JSON.parse(raw);
        if (!record || record.version !== 1) {
            throw new Error('INVALID_SESSION_WALLET');
        }
        const key = await keyStore.get();
        if (!key) {
            storage.removeItem(SESSION_WALLET_STORAGE_KEY);
            return null;
        }
        const plaintext = await cryptoApi.subtle.decrypt(
            { name: 'AES-GCM', iv: base64ToBytes(record.iv || '') },
            key,
            base64ToBytes(record.ciphertext || '')
        );
        const payload = JSON.parse(textDecoder.decode(plaintext));
        const wallet = deriveWalletFromMnemonic(payload.mnemonic);
        if (record.address && wallet.address !== record.address) {
            throw new Error('SESSION_WALLET_ADDRESS_MISMATCH');
        }
        return {
            mnemonic: wallet.mnemonic,
            wallet,
        };
    } catch (err) {
        storage.removeItem(SESSION_WALLET_STORAGE_KEY);
        await keyStore.delete();
        throw err;
    }
};

export const stopSessionWalletResponder = () => {
    if (!sessionWalletResponder) { return; }
    try {
        sessionWalletResponder.close();
    } catch (err) {
        console.error(err);
    }
    sessionWalletResponder = undefined;
};

export const clearSessionWallet = async (options = {}) => {
    const storage = getSessionStorage(options.storage);
    const keyStore = getSessionKeyStore(options.keyStore);
    storage.removeItem(SESSION_WALLET_STORAGE_KEY);
    await keyStore.delete();
    stopSessionWalletResponder();
};

export const startSessionWalletResponder = (options = {}) => {
    void options;
    stopSessionWalletResponder();
    return false;
};

export const requestSessionWallet = (options = {}) => {
    void options;
    return Promise.resolve(null);
};
