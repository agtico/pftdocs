// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { schnorr, secp256k1 } from '@noble/curves/secp256k1';

import {
    base64ToBytes, base64UrlToBytes, bytesToBase64, bytesToBase64Url, createPqcError,
    ed25519KeyGen, hkdfSha512, mlDsa87KeyGen, mlKem1024KeyGen, sha384, x25519KeyGen,
} from '../common/pqc-provider.mjs';
import {
    KEY_ROLES, LP, canonicalizeJson, decodePublicKeyBundle, encodePublicKeyBundle,
    signBundleDetached, u32, verifyBundleDetached,
} from '../common/pqc-envelope.mjs';

import {
    deriveWalletFromMnemonic,
    signMessage,
    verifyMessage,
} from './wallet-core.mjs';

export const NOSTR_IDENTITY_VERSION = 1;
export const DEFAULT_NOSTR_PURPOSE = 'cryptpad-private-sharing';
export const NOSTR_INBOX_DIRECTORY_KIND = 'postfiat-nostr-inbox';
export const NOSTR_INBOX_DIRECTORY_VERSION = 2;
export const NOSTR_INBOX_DIRECTORY_PROOF_VERSION = 1;
export const NOSTR_PUBLIC_KEY_HEX_LENGTH = 64;

const textEncoder = new TextEncoder();
const walletAddressPattern = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const secp256k1Order = secp256k1.CURVE.n;

const isHex = (value) => /^[0-9a-f]+$/u.test(value);

export const isWalletAddress = (value) =>
    typeof value === 'string' && walletAddressPattern.test(value);

const assertWalletAddress = (value) => {
    if (!isWalletAddress(value)) {
        throw new Error('INVALID_WALLET_ADDRESS');
    }
};

const getCrypto = () => {
    const cryptoApi = globalThis.crypto;
    if (!cryptoApi?.subtle) {
        throw new Error('WEB_CRYPTO_UNAVAILABLE');
    }
    return cryptoApi;
};

const bytesToLowerHex = (bytes) =>
    Array.from(bytes).map((byte) => byte.toString(16).padStart(2, '0')).join('');

const lowerHexToBytes = (hex) => {
    const normalized = String(hex || '').trim().toLowerCase();
    if (normalized.length % 2 !== 0 || !isHex(normalized)) {
        throw new Error('INVALID_HEX');
    }
    const bytes = new Uint8Array(normalized.length / 2);
    for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
};

const sha256Bytes = async (value) => {
    const digest = await getCrypto().subtle.digest('SHA-256', value);
    return new Uint8Array(digest);
};

const concatBytes = (...chunks) => {
    const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
    const out = new Uint8Array(length);
    let offset = 0;
    chunks.forEach((chunk) => {
        out.set(chunk, offset);
        offset += chunk.length;
    });
    return out;
};

const bytesToBigInt = (bytes) => BigInt(`0x${bytesToLowerHex(bytes)}`);

const digestToValidSecp256k1PrivateKey = async (seedBytes) => {
    let digest = await sha256Bytes(seedBytes);
    for (let counter = 0; counter < 256; counter += 1) {
        const scalar = bytesToBigInt(digest);
        if (scalar > 0n && scalar < secp256k1Order) {
            return digest;
        }
        digest = await sha256Bytes(concatBytes(
            seedBytes,
            textEncoder.encode(`\nretry:${counter + 1}`)
        ));
    }
    throw new Error('NOSTR_PRIVATE_KEY_DERIVATION_FAILED');
};

const sortObject = (value) => {
    if (Array.isArray(value)) {
        return value.map(sortObject);
    }
    if (!value || typeof value !== 'object') {
        return value;
    }
    return Object.keys(value).sort().reduce((acc, key) => {
        if (typeof value[key] !== 'undefined') {
            acc[key] = sortObject(value[key]);
        }
        return acc;
    }, {});
};

export const stableStringify = (value) => JSON.stringify(sortObject(value));

export const normalizeNostrPublicKeyHex = (value) => {
    const normalized = String(value || '').trim().toLowerCase();
    if (normalized.length !== NOSTR_PUBLIC_KEY_HEX_LENGTH || !isHex(normalized)) {
        throw new Error('INVALID_NOSTR_PUBLIC_KEY_HEX');
    }
    return normalized;
};

export const normalizeNostrPrivateKeyHex = (value) => {
    const normalized = String(value || '').trim().toLowerCase();
    if (normalized.length !== NOSTR_PUBLIC_KEY_HEX_LENGTH || !isHex(normalized)) {
        throw new Error('INVALID_NOSTR_PRIVATE_KEY_HEX');
    }
    const scalar = bytesToBigInt(lowerHexToBytes(normalized));
    if (scalar <= 0n || scalar >= secp256k1Order) {
        throw new Error('INVALID_NOSTR_PRIVATE_KEY_HEX');
    }
    return normalized;
};

export const normalizeNostrOrigin = (origin) => {
    const fallback = globalThis.location?.origin || 'postfiat://cryptpad';
    const normalized = String(origin || fallback).trim().replace(/\/+$/u, '');
    if (!normalized || /[\u0000-\u001f]/u.test(normalized)) {
        throw new Error('INVALID_NOSTR_ORIGIN');
    }
    return normalized;
};

export const normalizeNostrPurpose = (purpose) => {
    const normalized = String(purpose || DEFAULT_NOSTR_PURPOSE).trim();
    if (!normalized || /[\u0000-\u001f]/u.test(normalized)) {
        throw new Error('INVALID_NOSTR_PURPOSE');
    }
    return normalized;
};

export const buildNostrDerivationMessage = ({
    walletAddress,
    origin,
    purpose,
} = {}) => {
    assertWalletAddress(walletAddress);
    return [
        `Post Fiat Nostr Identity v${NOSTR_IDENTITY_VERSION}`,
        `Wallet: ${walletAddress}`,
        `Origin: ${normalizeNostrOrigin(origin)}`,
        `Purpose: ${normalizeNostrPurpose(purpose)}`,
        'This signature derives a local Nostr key. It is not a transaction.',
    ].join('\n');
};

export const deriveNostrIdentityFromWalletSignature = async ({
    walletAddress,
    walletPublicKey,
    signature,
    message,
    origin,
    purpose,
} = {}) => {
    assertWalletAddress(walletAddress);
    const normalizedOrigin = normalizeNostrOrigin(origin);
    const normalizedPurpose = normalizeNostrPurpose(purpose);
    const expectedMessage = buildNostrDerivationMessage({
        walletAddress,
        origin: normalizedOrigin,
        purpose: normalizedPurpose,
    });
    if (message !== expectedMessage) {
        throw new Error('INVALID_NOSTR_DERIVATION_MESSAGE');
    }
    let validSignature = false;
    try {
        validSignature = verifyMessage({
            message,
            signature,
            publicKey: walletPublicKey,
            address: walletAddress,
        });
    } catch (err) {
        validSignature = false;
    }
    if (!validSignature) {
        throw new Error('INVALID_NOSTR_DERIVATION_SIGNATURE');
    }

    const derivationMaterial = stableStringify({
        domain: 'postfiat.cryptpad.nostr.identity',
        version: NOSTR_IDENTITY_VERSION,
        origin: normalizedOrigin,
        purpose: normalizedPurpose,
        walletAddress,
        walletPublicKey: String(walletPublicKey || '').trim().toUpperCase(),
        walletSignature: String(signature || '').trim().toUpperCase(),
    });
    const privateKeyBytes = await digestToValidSecp256k1PrivateKey(
        textEncoder.encode(derivationMaterial)
    );
    const privateKeyHex = normalizeNostrPrivateKeyHex(bytesToLowerHex(privateKeyBytes));
    const publicKeyHex = normalizeNostrPublicKeyHex(bytesToLowerHex(
        schnorr.getPublicKey(privateKeyBytes)
    ));

    return {
        version: NOSTR_IDENTITY_VERSION,
        walletAddress,
        origin: normalizedOrigin,
        purpose: normalizedPurpose,
        publicKeyHex,
        privateKeyHex,
        derivationMessage: message,
    };
};

export const deriveNostrIdentityFromMnemonic = async (mnemonic, options = {}) => {
    const wallet = deriveWalletFromMnemonic(mnemonic);
    const origin = normalizeNostrOrigin(options.origin);
    const purpose = normalizeNostrPurpose(options.purpose);
    const message = buildNostrDerivationMessage({
        walletAddress: wallet.address,
        origin,
        purpose,
    });
    const signed = signMessage(mnemonic, message);
    return deriveNostrIdentityFromWalletSignature({
        walletAddress: wallet.address,
        walletPublicKey: signed.publicKey,
        signature: signed.signature,
        message,
        origin,
        purpose,
    });
};

export const normalizeNostrRelayUrl = (value) => {
    const text = String(value || '').trim();
    if (!text) { throw new Error('INVALID_NOSTR_RELAY_URL'); }
    let url;
    try {
        url = new URL(text);
    } catch (err) {
        throw new Error('INVALID_NOSTR_RELAY_URL');
    }
    if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
        throw new Error('INVALID_NOSTR_RELAY_URL');
    }
    if (url.username || url.password) {
        throw new Error('INVALID_NOSTR_RELAY_URL');
    }
    url.hash = '';
    if (url.pathname === '/' && !url.search) {
        return `${url.protocol}//${url.host}`;
    }
    return url.toString().replace(/\/$/u, '');
};

export const normalizeNostrRelayList = (relays) => {
    const values = Array.isArray(relays) ? relays : [relays].filter(Boolean);
    return Array.from(new Set(values.map(normalizeNostrRelayUrl)));
};

const normalizeCreatedAt = (createdAt) => {
    const value = createdAt || new Date().toISOString();
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        throw new Error('INVALID_NOSTR_DIRECTORY_CREATED_AT');
    }
    return date.toISOString();
};

const normalizeOptionalOrigin = (origin) =>
    typeof origin === 'undefined' || origin === null || origin === '' ?
        undefined : normalizeNostrOrigin(origin);

const buildDirectoryProofPayload = ({
    walletAddress,
    publicKeyHex,
    relays,
    createdAt,
    origin,
} = {}) => {
    assertWalletAddress(walletAddress);
    const payload = {
        domain: 'postfiat.cryptpad.nostr.inbox-directory',
        version: NOSTR_INBOX_DIRECTORY_PROOF_VERSION,
        walletAddress,
        publicKeyHex: normalizeNostrPublicKeyHex(publicKeyHex),
        relays: normalizeNostrRelayList(relays),
        createdAt: normalizeCreatedAt(createdAt),
    };
    const normalizedOrigin = normalizeOptionalOrigin(origin);
    if (normalizedOrigin) {
        payload.origin = normalizedOrigin;
    }
    return payload;
};

export const buildNostrInboxDirectoryProofMessage = (record = {}) => record.version === 2 ? walletBinding(record) : [
    `Post Fiat CryptPad Nostr Inbox Directory v${NOSTR_INBOX_DIRECTORY_PROOF_VERSION}`,
    stableStringify(buildDirectoryProofPayload(record)),
    'This signature authorizes this Nostr inbox for wallet-address document sharing.',
    'It is not a transaction.',
].join('\n');

const normalizeNostrInboxDirectoryWalletProof = (proof) => {
    if (!proof || typeof proof !== 'object') {
        throw new Error('INVALID_NOSTR_DIRECTORY_WALLET_PROOF');
    }
    const normalized = {
        version: Number.parseInt(String(proof.version), 10),
        walletPublicKey: String(proof.walletPublicKey || proof.publicKey || '')
            .trim().toUpperCase(),
        signature: String(proof.signature || '').trim().toUpperCase(),
    };
    if (normalized.version !== NOSTR_INBOX_DIRECTORY_PROOF_VERSION ||
            !normalized.walletPublicKey || !normalized.signature) {
        throw new Error('INVALID_NOSTR_DIRECTORY_WALLET_PROOF');
    }
    if (proof.message) {
        normalized.message = String(proof.message);
    }
    return normalized;
};

export const buildNostrInboxDirectoryWalletProof = ({
    mnemonic, version, nostrPubkey, pqKeyId,
    walletAddress,
    publicKeyHex,
    relays,
    createdAt,
    origin,
} = {}) => {
    if (version === 2) { return signNostrWalletBinding(mnemonic, { walletAddress, nostrPubkey, pqKeyId }); }
    const message = buildNostrInboxDirectoryProofMessage({
        walletAddress,
        publicKeyHex,
        relays,
        createdAt,
        origin,
    });
    const signed = signMessage(mnemonic, message);
    if (signed.address !== walletAddress) {
        throw new Error('NOSTR_DIRECTORY_WALLET_PROOF_ADDRESS_MISMATCH');
    }
    return {
        version: NOSTR_INBOX_DIRECTORY_PROOF_VERSION,
        walletPublicKey: signed.publicKey,
        signature: signed.signature,
        message,
    };
};

export const verifyNostrInboxDirectoryWalletProof = (record = {}, options = {}) => {
    if (record.version === 2) {
        try { checkWalletBinding(record, options); return true; } catch { return false; }
    }
    let proof;
    try {
        proof = normalizeNostrInboxDirectoryWalletProof(record.walletProof);
    } catch (err) {
        return false;
    }
    const expectedMessage = buildNostrInboxDirectoryProofMessage(record);
    if (proof.message && proof.message !== expectedMessage) {
        return false;
    }
    try {
        return verifyMessage({
            message: expectedMessage,
            signature: proof.signature,
            publicKey: proof.walletPublicKey,
            address: record.walletAddress,
        });
    } catch (err) {
        return false;
    }
};

const buildClassicalDirectoryRecord = ({
    walletAddress,
    publicKeyHex,
    relays,
    createdAt,
    origin,
    walletProof,
} = {}) => {
    assertWalletAddress(walletAddress);
    const record = {
        kind: NOSTR_INBOX_DIRECTORY_KIND,
        version: 1,
        walletAddress,
        publicKeyHex: normalizeNostrPublicKeyHex(publicKeyHex),
        relays: normalizeNostrRelayList(relays),
        createdAt: normalizeCreatedAt(createdAt),
    };
    const normalizedOrigin = normalizeOptionalOrigin(origin);
    if (normalizedOrigin) {
        record.origin = normalizedOrigin;
    }
    if (walletProof) {
        record.walletProof = normalizeNostrInboxDirectoryWalletProof(walletProof);
    }
    return record;
};

export function buildNostrInboxDirectoryRecord(options = {}) {
    if (options.pqKeys) { return buildNostrInboxDirectoryV2(options); }
    if (options.version === 2) { return verifyDirectoryV2(options); }
    return buildClassicalDirectoryRecord(options);
}

export const serializeNostrInboxDirectoryRecord = (record) =>
    record.version === 2 ? canonicalizeJson(record) : stableStringify(buildNostrInboxDirectoryRecord(record));

export const parseNostrInboxDirectoryRecord = (serialized, options = {}) => {
    const parsed = typeof serialized === 'string' ? JSON.parse(serialized) : serialized;
    if (!parsed || typeof parsed !== 'object') {
        throw new Error('INVALID_NOSTR_DIRECTORY_RECORD');
    }
    if (parsed.version === 2) {
        return verifyDirectoryV2(parsed, options);
    }
    if (parsed.kind !== NOSTR_INBOX_DIRECTORY_KIND ||
        parsed.version !== 1) {
        throw new Error('UNSUPPORTED_NOSTR_DIRECTORY_RECORD');
    }
    const record = buildNostrInboxDirectoryRecord(parsed);
    if (options.requireWalletProof !== false &&
            !verifyNostrInboxDirectoryWalletProof(record)) {
        throw new Error('INVALID_NOSTR_DIRECTORY_WALLET_PROOF');
    }
    return record;
};

const DIRECTORY_CONTEXT = 'pftdocs-pqc-v1:nostr-directory';
const ROTATION_CONTEXT = 'pftdocs-pqc-v1:nostr-key-rotation';
const MAX_ROTATION_LINKS = 8;

export function deriveNostrPqKeys({ nostrSigRoot, nostrKemRoot, kemEpoch, bundleSuite = 1 }) {
    const epoch = u32(kemEpoch);
    const derive = (root, label, suffix, length, keyGen) => {
        if (!(root instanceof Uint8Array) || root.length !== 32) {
            throw new TypeError('Nostr roots must be 32 bytes');
        }
        const seed = hkdfSha512({
            ikm: root, salt: new Uint8Array(32),
            info: concatBytes(LP('pftdocs-pqc-v1:nostr:' + label), suffix), len: length,
        });
        try { return keyGen(seed); } finally { seed.fill(0); }
    };
    const empty = new Uint8Array();
    const kem = derive(nostrKemRoot, 'mlkem1024-seed', epoch, 64, mlKem1024KeyGen);
    const sig = derive(nostrSigRoot, 'mldsa87-seed', empty, 32, mlDsa87KeyGen);
    const x = bundleSuite === 1 && derive(nostrKemRoot, 'x25519-seed', epoch, 32, x25519KeyGen);
    const ed = bundleSuite === 1 && derive(nostrSigRoot, 'ed25519-seed', empty, 32, ed25519KeyGen);
    const canonicalPublicKeyBundle = encodePublicKeyBundle({
        keyRole: KEY_ROLES.NOSTR_SHARE, bundleSuite,
        pkMlkem1024: kem.publicKey, pkMldsa87: sig.publicKey,
        pkX25519: x?.publicKey, pkEd25519: ed?.publicKey,
    });
    const bundle = decodePublicKeyBundle(canonicalPublicKeyBundle);
    return {
        kemEpoch, bundleSuite, bundle, canonicalPublicKeyBundle, pqKeyId: bundle.keyIdStr,
        skMlkem1024: kem.secretKey, skX25519: x?.secretKey,
        skMldsa87: sig.secretKey, skEd25519: ed?.secretKey,
    };
}

export function decodeNostrBundle(encoded) {
    const bytes = typeof encoded === 'string' ? base64ToBytes(encoded) : encoded;
    const bundle = decodePublicKeyBundle(bytes);
    if (bundle.keyRole !== KEY_ROLES.NOSTR_SHARE) {
        throw createPqcError('E_INVALID_NOSTR_KEY_ROLE');
    }
    return bundle;
}

export const nostrSigningFingerprint = (bundle) => bytesToBase64Url(sha384(concatBytes(
    LP(bundle.pkMldsa87), LP(bundle.pkEd25519)
)));

function walletBinding({ walletAddress, nostrPubkey, pqKeyId }) {
    return canonicalizeJson({ domain: DIRECTORY_CONTEXT, version: 2, walletAddress, nostrPubkey, pqKeyId });
}

export function signNostrWalletBinding(mnemonic, record) {
    const { publicKey, signature, address } = signMessage(mnemonic, walletBinding(record));
    if (address !== record.walletAddress) { throw new Error('NOSTR_DIRECTORY_WALLET_PROOF_ADDRESS_MISMATCH'); }
    return { walletPublicKey: publicKey, signature };
}

function checkWalletBinding(record, options = {}) {
    const proof = record.walletProof;
    const verifier = options.verifyWalletProof ?? verifyMessage;
    try {
        if (proof?.signature && verifier({
            message: walletBinding(record), signature: proof.signature,
            publicKey: options.walletPublicKey ?? proof.walletPublicKey, address: record.walletAddress,
        }) === true) { return; }
    } catch { /* XRPL verification can throw on malformed input. */ }
    throw new Error('INVALID_NOSTR_DIRECTORY_WALLET_PROOF');
}

const directoryMessage = (record) => {
    const payload = { ...record };
    delete payload.pqProof;
    return textEncoder.encode(canonicalizeJson(payload));
};

function rotationMessage(previousIdBytes, next, kemEpoch) {
    return concatBytes(LP(previousIdBytes), LP(next.keyIdBytes), u32(kemEpoch));
}

// Each certificate carries its verification key so a directory can be verified
// in isolation. Trust is anchored separately against the local pin.
export function buildNostrRotationCertificate(previousKeys, nextKeys) {
    const previous = previousKeys.bundle;
    const next = nextKeys.bundle;
    return {
        prevPqKeyId: previous.keyIdStr, previousBundle: bytesToBase64(previous.raw),
        pqKeyId: next.keyIdStr, kemEpoch: nextKeys.kemEpoch,
        rotationSig: bytesToBase64(signBundleDetached({
            ...previousKeys, signerBundle: previous, ctx: ROTATION_CONTEXT,
            message: rotationMessage(previous.keyIdBytes, next, nextKeys.kemEpoch),
        })),
    };
}

export function buildNostrInboxDirectoryV2({
    mnemonic, walletAddress, nostrPubkey, relays, createdAt, pqKeys, walletProof, pin,
    prevPqKeyId, previousBundle, rotationSig, rotationChain,
}) {
    const publicKeyHex = normalizeNostrPublicKeyHex(nostrPubkey);
    const record = {
        kind: NOSTR_INBOX_DIRECTORY_KIND, version: NOSTR_INBOX_DIRECTORY_VERSION, walletAddress,
        nostrPubkey: publicKeyHex, publicKeyHex, pqKeyId: pqKeys.bundle.keyIdStr,
        bundleSuite: pqKeys.bundle.bundleSuite, kemEpoch: pqKeys.kemEpoch,
        canonicalPublicKeyBundle: bytesToBase64(pqKeys.bundle.raw),
        relays: normalizeNostrRelayList(relays), createdAt: normalizeCreatedAt(createdAt),
    };
    for (const [key, value] of Object.entries({ prevPqKeyId, previousBundle, rotationSig, rotationChain })) {
        if (value !== undefined) { record[key] = value; }
    }
    record.walletProof = walletProof ?? signNostrWalletBinding(mnemonic, record);
    record.pqProof = bytesToBase64(signBundleDetached({
        ...pqKeys, signerBundle: pqKeys.bundle, ctx: DIRECTORY_CONTEXT, message: directoryMessage(record),
    }));
    return verifyDirectoryV2(record, { pin });
}

function verifyRotations(record, current, pin) {
    const chain = record.rotationChain ?? [];
    const mismatch = () => createPqcError('E_PINNED_PQ_KEY_MISMATCH');
    const anchoredKeys = new Set();
    const verifyLink = (link, next, previous, previousIdBytes) => {
        if (next.keyIdStr !== link.pqKeyId || !verifyBundleDetached({
            signerBundle: previous, ctx: ROTATION_CONTEXT, signature: base64ToBytes(link.rotationSig),
            message: rotationMessage(previousIdBytes, next, link.kemEpoch),
        })) { throw mismatch(); }
        anchoredKeys.add(nostrSigningFingerprint(previous));
    };
    try {
        let next = current;
        let epoch = record.kemEpoch;
        for (let i = chain.length - 1; i >= 0; i--) {
            const link = chain[i];
            if (link.kemEpoch > epoch || (i === chain.length - 1 && link.kemEpoch !== epoch)) {
                throw mismatch();
            }
            const previous = decodeNostrBundle(link.previousBundle);
            if (previous.keyIdStr !== link.prevPqKeyId) { throw mismatch(); }
            verifyLink(link, next, previous, previous.keyIdBytes);
            next = previous;
            epoch = link.kemEpoch;
        }
        if (record.rotationSig !== undefined || record.prevPqKeyId !== undefined || record.previousBundle !== undefined) {
            const last = chain[chain.length - 1];
            const embedded = record.previousBundle ?? last?.previousBundle;
            const previousBytes = base64UrlToBytes(record.prevPqKeyId);
            if (previousBytes.length !== 48 || (last && record.prevPqKeyId !== last.prevPqKeyId)) { throw mismatch(); }
            // A bare signature may refer to a KEM epoch this device skipped.
            // Verify it under the pinned signing key while signing the actual wire IDs.
            const history = pin?.verifiedHistory ?? [];
            const historical = history.find(entry => entry.pqKeyId === record.prevPqKeyId);
            const lastSigner = pin?.pinnedPqKeyId === record.pqKeyId ? history.at(-1) : undefined;
            const previous = decodeNostrBundle(embedded ?? historical?.bundle ?? lastSigner?.bundle ?? pin?.pinnedBundle);
            if (embedded && previous.keyIdStr !== record.prevPqKeyId) { throw mismatch(); }
            verifyLink(record, current, previous, previousBytes);
        }
    } catch {
        throw mismatch();
    }
    return anchoredKeys;
}

function verifyDirectoryV2(record, options = {}) {
    assertWalletAddress(record.walletAddress);
    if (record.rotationChain !== undefined &&
        (!Array.isArray(record.rotationChain) || record.rotationChain.length > MAX_ROTATION_LINKS)) {
        throw createPqcError('E_PINNED_PQ_KEY_MISMATCH');
    }
    const bundle = decodeNostrBundle(record.canonicalPublicKeyBundle);
    if ((record.kind !== undefined && record.kind !== NOSTR_INBOX_DIRECTORY_KIND) ||
        normalizeNostrPublicKeyHex(record.nostrPubkey) !== record.nostrPubkey ||
        (record.publicKeyHex !== undefined && record.publicKeyHex !== record.nostrPubkey) ||
        bundle.keyIdStr !== record.pqKeyId || bundle.bundleSuite !== record.bundleSuite ||
        !Array.isArray(record.relays) || !record.createdAt || !Number.isFinite(Date.parse(record.createdAt))) {
        throw createPqcError('E_INVALID_NOSTR_DIRECTORY');
    }
    u32(record.kemEpoch);
    normalizeNostrRelayList(record.relays);
    const pin = options.pin;
    const fingerprint = nostrSigningFingerprint(bundle);
    let verifier = bundle;
    if (pin) {
        const pinned = decodeNostrBundle(pin.pinnedBundle);
        u32(pin.pinnedKemEpoch);
        if (pin.walletAddress !== record.walletAddress || pin.pinnedPqKeyId !== pinned.keyIdStr ||
            pin.pinnedSuite !== pinned.bundleSuite || pin.pinnedSigningKeyFingerprint !== nostrSigningFingerprint(pinned) ||
            record.kemEpoch < pin.pinnedKemEpoch ||
            (record.kemEpoch === pin.pinnedKemEpoch && pin.pinnedPqKeyId !== record.pqKeyId &&
                pin.pinnedSigningKeyFingerprint === fingerprint)) {
            throw createPqcError('E_PINNED_PQ_KEY_MISMATCH');
        }
        if (fingerprint === pin.pinnedSigningKeyFingerprint) { verifier = pinned; }
    }
    let directoryValid = false;
    try {
        directoryValid = verifyBundleDetached({
            signerBundle: verifier, message: directoryMessage(record),
            ctx: DIRECTORY_CONTEXT, signature: base64ToBytes(record.pqProof),
        });
    } catch { /* Invalid base64 is an invalid directory proof. */ }
    if (!directoryValid) { throw createPqcError('E_INVALID_NOSTR_DIRECTORY_PQ_PROOF'); }
    checkWalletBinding(record, options);
    const anchors = verifyRotations(record, bundle, pin);
    if (pin && fingerprint !== pin.pinnedSigningKeyFingerprint && !anchors.has(pin.pinnedSigningKeyFingerprint)) {
        throw createPqcError('E_PINNED_PQ_KEY_MISMATCH');
    }
    return record;
}

export function advanceNostrDirectoryPin(pin, record) {
    if (record?.version !== 2) {
        throw createPqcError('E_PINNED_PQ_KEY_MISSING');
    }
    verifyDirectoryV2(record, { pin });
    if (pin?.pinnedPqKeyId === record.pqKeyId && pin.pinnedKemEpoch === record.kemEpoch) { return pin; }
    return makePin(pin, record);
}

function makePin(pin, record) {
    return {
        walletAddress: record.walletAddress, pinnedPqKeyId: record.pqKeyId,
        pinnedBundle: record.canonicalPublicKeyBundle, pinnedSuite: record.bundleSuite,
        pinnedKemEpoch: record.kemEpoch,
        pinnedSigningKeyFingerprint: nostrSigningFingerprint(decodeNostrBundle(record.canonicalPublicKeyBundle)),
        pinnedAt: pin?.pinnedAt ?? new Date().toISOString(),
        verifiedHistory: pin ? [...pin.verifiedHistory.slice(-7), {
            pqKeyId: pin.pinnedPqKeyId, bundle: pin.pinnedBundle, kemEpoch: pin.pinnedKemEpoch,
        }] : [],
    };
}


// Only used after openMailboxEnvelope has authenticated the embedded signing
// key, body and recipient. The XRPL proof binds the transport author and wallet
// to that key on first contact, including when directory relays are offline.
export function verifyNostrSenderBootstrap(envelope, nostrPubkey) {
    const { senderBinding, senderBundle, senderKeyId, payload } = envelope;
    if (!senderBinding) { return; }
    const { walletProof, kemEpoch } = senderBinding;
    const record = {
        walletAddress: payload.sharedByWallet, nostrPubkey, pqKeyId: senderKeyId,
        canonicalPublicKeyBundle: bytesToBase64(senderBundle.raw),
        bundleSuite: senderBundle.bundleSuite, kemEpoch, walletProof,
    };
    assertWalletAddress(record.walletAddress);
    u32(kemEpoch);
    checkWalletBinding(record);
    return makePin(null, record);
}
