// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Post-Quantum Internal Mailboxes, Path C Contact Pinning, 1:1 PQ Chat Bootstrap,
 * and Drive `epochProvenance` State Machine (Universal ESM).
 *
 * Implements QUANTUM_RESISTANT_CRYPTPAD_SPEC.md:
 *   - §1.3.1 Client-evaluable per-epoch HNDL provenance (`epochProvenance`)
 *   - §4.3.1–§4.3.2 Internal PQ mailbox envelopes (6,329 B hybrid / 6,233 B strict
 *           steady-state framing overhead), 365-day replay protection, clock skew
 *           rejection, delayed message tagging, and 1:1 /4h/ & /4s/ chat seed bootstrap
 *   - §5.1.5 & §5.2.3 Path C non-wallet TOFU contact pinning, O(1) KEM epoch
 *           catch-up, bounded signed rotation chains (max 8), anti-downgrade
 *           hard-fail (`E_PINNED_PQ_KEY_MISSING`), and classical fallback gating
 */

import {
    base64ToBytes,
    base64UrlToBytes,
    bytesToBase64,
    bytesToBase64Url,
    bytesToHex,
    constantTimeEqual,
    createPqcError,
    ed25519KeyGen,
    mlDsa87KeyGen,
    mlKem1024KeyGen,
    randomBytes,
    sha384,
    utf8ToBytes,
    x25519KeyGen,
} from './pqc-provider.mjs';

import {
    ALLOWED_ENVELOPE_MASK,
    DEFAULT_MAILBOX_RETENTION_MS,
    FRAME_TYPES,
    KEY_ROLES,
    LP,
    MAILBOX_DELAYED_THRESHOLD_MS,
    MAILBOX_HYBRID_OVERHEAD_BYTES,
    MAILBOX_MAX_CLOCK_SKEW_MS,
    MAILBOX_STRICT_OVERHEAD_BYTES,
    SUITE_IDS,
    concatBytes,
    createReplayCache,
    decodePublicKeyBundle,
    encodePublicKeyBundle,
    openMailboxEnvelope,
    sealMailboxEnvelope,
    signBundleDetached,
    u32,
    validateReplayAndAge,
    verifyBundleDetached,
} from './pqc-envelope.mjs';

import {
    PQC_SEED_BYTES,
    deriveDocumentEditKeys,
    deriveDocumentViewKeys,
    openChainpadFrame,
    sealChainpadFrame,
    verifyVkCommit,
} from './pqc-pad-crypto.mjs';

export {
    ALLOWED_ENVELOPE_MASK,
    DEFAULT_MAILBOX_RETENTION_MS,
    FRAME_TYPES,
    KEY_ROLES,
    MAILBOX_DELAYED_THRESHOLD_MS,
    MAILBOX_HYBRID_OVERHEAD_BYTES,
    MAILBOX_MAX_CLOCK_SKEW_MS,
    MAILBOX_STRICT_OVERHEAD_BYTES,
    SUITE_IDS,
    createReplayCache,
    validateReplayAndAge,
};

export const PQC_MAILBOX_WIRE_PREFIX = 'pqc-mbx1:';
export const PQC_CHAT_WIRE_PREFIX = 'pqc-msg1:';
export const PQ_CHAT_INIT_MSG_TYPE = 'pqc-chat-init-v1';

export const INTERNAL_MAILBOX_DELAYED_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
export const CTX_KEY_ROTATION = 'pftdocs-pqc-v1:key-rotation';
export const MAX_ROTATION_CHAIN_LENGTH = 8;

export const EPOCH_PROVENANCE_STATES = Object.freeze({
    LOCAL_ONLY: 'local-only',
    SHARED_PQ: 'shared-pq',
    PASSPHRASE_BOUNDED: 'passphrase-bounded',
    NOT_PROTECTED: 'not-protected',
    UNKNOWN: 'unknown',
});

export const SHARED_PQ_UI_NOTICE = "Onward sharing by recipients is outside this client's visibility";

const EPOCH_PROVENANCE_RANK = Object.freeze({
    [EPOCH_PROVENANCE_STATES.LOCAL_ONLY]: 0,
    [EPOCH_PROVENANCE_STATES.SHARED_PQ]: 1,
    [EPOCH_PROVENANCE_STATES.PASSPHRASE_BOUNDED]: 2,
    [EPOCH_PROVENANCE_STATES.UNKNOWN]: 3,
    [EPOCH_PROVENANCE_STATES.NOT_PROTECTED]: 4,
});

const VALID_PROVENANCE_STATES = new Set(Object.values(EPOCH_PROVENANCE_STATES));
const EMPTY_BYTES = new Uint8Array(0);
const KEY_ID_BYTES_LEN = 48;

// ---------------------------------------------------------------------------
// Bundle & Identity Helpers
// ---------------------------------------------------------------------------

function normalizeBundleInput(bundleInput, label = 'bundle') {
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
        if (bundleInput.bundle) {
            return normalizeBundleInput(bundleInput.bundle, label);
        }
        if (bundleInput.bundleBytes instanceof Uint8Array) {
            return decodePublicKeyBundle(bundleInput.bundleBytes);
        }
        if (typeof bundleInput.bundleBase64 === 'string') {
            return decodePublicKeyBundle(base64ToBytes(bundleInput.bundleBase64));
        }
        return decodePublicKeyBundle(encodePublicKeyBundle(bundleInput));
    }
    throw new TypeError(`${label} must be a public key bundle object, base64 string, or Uint8Array`);
}

function normalizeKeyIdBytes(keyIdOrBytes, label = 'keyId') {
    if (keyIdOrBytes instanceof Uint8Array) {
        if (keyIdOrBytes.length !== KEY_ID_BYTES_LEN) {
            throw new RangeError(`${label} must be ${KEY_ID_BYTES_LEN} bytes`);
        }
        return keyIdOrBytes;
    }
    if (typeof keyIdOrBytes === 'string' && keyIdOrBytes.length > 0) {
        const decoded = base64UrlToBytes(keyIdOrBytes);
        if (decoded.length !== KEY_ID_BYTES_LEN) {
            throw new RangeError(`${label} must decode to ${KEY_ID_BYTES_LEN} bytes`);
        }
        return decoded;
    }
    throw new TypeError(`${label} must be a base64url string or 48-byte Uint8Array`);
}

function normalizeSignatureBytes(sigInput, label = 'signature') {
    if (sigInput instanceof Uint8Array) {
        return sigInput;
    }
    if (typeof sigInput === 'string' && sigInput.length > 0) {
        return base64ToBytes(sigInput);
    }
    throw new TypeError(`${label} must be a Uint8Array or base64 string`);
}

function extractSigningCredentials(keysObj, fallbackSkMldsa87, fallbackSkEd25519) {
    const skMldsa87 = fallbackSkMldsa87 !== undefined
        ? fallbackSkMldsa87
        : (keysObj && keysObj.skMldsa87);
    const skEd25519 = fallbackSkEd25519 !== undefined
        ? fallbackSkEd25519
        : (keysObj && keysObj.skEd25519);
    return { skMldsa87, skEd25519 };
}

function extractRecipientCredentials({
    recipientBundle,
    recipientSkMlkem1024,
    recipientSkX25519,
    recipientKeys,
}) {
    if (recipientKeys && typeof recipientKeys === 'object') {
        const bundle = recipientBundle !== undefined
            ? normalizeBundleInput(recipientBundle, 'recipientBundle')
            : normalizeBundleInput(recipientKeys.bundle || recipientKeys.bundleBytes || recipientKeys.bundleBase64, 'recipientKeys.bundle');
        return {
            bundle,
            skMlkem1024: recipientSkMlkem1024 !== undefined ? recipientSkMlkem1024 : recipientKeys.skMlkem1024,
            skX25519: recipientSkX25519 !== undefined ? recipientSkX25519 : recipientKeys.skX25519,
        };
    }
    return {
        bundle: normalizeBundleInput(recipientBundle, 'recipientBundle'),
        skMlkem1024: recipientSkMlkem1024,
        skX25519: recipientSkX25519,
    };
}

export function computeSigningKeyFingerprint(bundleOrBytes) {
    const decoded = normalizeBundleInput(bundleOrBytes, 'bundle');
    const digest = sha384(concatBytes(
        LP(decoded.pkMldsa87),
        LP(decoded.pkEd25519)
    ));
    return bytesToBase64Url(digest);
}

export function formatSafetyFingerprint(bundleOrBytes) {
    const decoded = normalizeBundleInput(bundleOrBytes, 'bundle');
    const hex = bytesToHex(sha384(concatBytes(
        LP(decoded.pkMldsa87),
        LP(decoded.pkEd25519)
    ))).toUpperCase();
    const groups = [];
    for (let i = 0; i < 48; i += 4) {
        groups.push(hex.slice(i, i + 4));
    }
    return groups.join('-');
}

/**
 * Generates an account identity PQ keypair and canonicalPublicKeyBundle
 * suitable for Path C non-wallet accounts and internal CryptPad mailboxes.
 */
export function createAccountIdentityKeypair({
    bundleSuite = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
    keyRole = KEY_ROLES.ACCOUNT_IDENTITY,
    kemEpoch = 0,
    kemSeed64,
    x25519Seed32,
    mldsaSeed32,
    ed25519Seed32,
    existingSigningKeys,
} = {}) {
    if (bundleSuite !== SUITE_IDS.PQC_HYBRID_CNSA2_V1 && bundleSuite !== SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        throw new RangeError(`bundleSuite must be 0x01 (hybrid) or 0x02 (strict), got ${bundleSuite}`);
    }
    u32(kemEpoch);

    const isHybrid = bundleSuite === SUITE_IDS.PQC_HYBRID_CNSA2_V1;
    const kemKp = mlKem1024KeyGen(kemSeed64);
    const x25519Kp = isHybrid ? x25519KeyGen(x25519Seed32) : null;

    let pkMldsa87;
    let skMldsa87;
    let pkEd25519 = EMPTY_BYTES;
    let skEd25519 = null;

    if (existingSigningKeys && existingSigningKeys.pkMldsa87 && existingSigningKeys.skMldsa87) {
        pkMldsa87 = existingSigningKeys.pkMldsa87;
        skMldsa87 = existingSigningKeys.skMldsa87;
        if (isHybrid) {
            if (!existingSigningKeys.pkEd25519 || !existingSigningKeys.skEd25519) {
                throw new RangeError('existingSigningKeys must include Ed25519 keys for hybrid-cnsa2');
            }
            pkEd25519 = existingSigningKeys.pkEd25519;
            skEd25519 = existingSigningKeys.skEd25519;
        }
    } else {
        const dsaKp = mlDsa87KeyGen(mldsaSeed32);
        pkMldsa87 = dsaKp.publicKey;
        skMldsa87 = dsaKp.secretKey;
        if (isHybrid) {
            const edKp = ed25519KeyGen(ed25519Seed32);
            pkEd25519 = edKp.publicKey;
            skEd25519 = edKp.secretKey;
        }
    }

    const bundleBytes = encodePublicKeyBundle({
        bundleSuite,
        keyRole,
        allowedEnvelopeMask: isHybrid
            ? ALLOWED_ENVELOPE_MASK.HYBRID_AND_STRICT
            : ALLOWED_ENVELOPE_MASK.STRICT,
        pkMlkem1024: kemKp.publicKey,
        pkX25519: x25519Kp ? x25519Kp.publicKey : EMPTY_BYTES,
        pkMldsa87,
        pkEd25519,
    });
    const bundle = decodePublicKeyBundle(bundleBytes);
    const signingFingerprint = computeSigningKeyFingerprint(bundle);

    return {
        bundle,
        bundleBytes,
        bundleBase64: bytesToBase64(bundleBytes),
        keyId: bundle.keyIdStr,
        keyIdStr: bundle.keyIdStr,
        keyIdBytes: bundle.keyIdBytes,
        bundleSuite,
        keyRole,
        kemEpoch,
        signingFingerprint,
        safetyFingerprint: formatSafetyFingerprint(bundle),
        pkMlkem1024: kemKp.publicKey,
        skMlkem1024: kemKp.secretKey,
        pkX25519: x25519Kp ? x25519Kp.publicKey : null,
        skX25519: x25519Kp ? x25519Kp.secretKey : null,
        pkMldsa87,
        skMldsa87,
        pkEd25519: isHybrid ? pkEd25519 : null,
        skEd25519,
    };
}

// ---------------------------------------------------------------------------
// §4.3.2 Persistent Replay Store (365-Day Retention)
// ---------------------------------------------------------------------------

export function createPersistentReplayStore({
    initialEntries,
    retentionWindowMs = DEFAULT_MAILBOX_RETENTION_MS,
} = {}) {
    const entries = new Map();

    function keyOf(senderKeyId, msgId) {
        return `${senderKeyId}\0${msgId}`;
    }

    function importEntries(list) {
        if (!Array.isArray(list)) {
            return;
        }
        for (let i = 0; i < list.length; i += 1) {
            const item = list[i];
            if (Array.isArray(item) && item.length >= 3) {
                const [senderKeyId, msgId, sentAtMs] = item;
                if (typeof senderKeyId === 'string' && typeof msgId === 'string' && Number.isFinite(sentAtMs)) {
                    entries.set(keyOf(senderKeyId, msgId), sentAtMs);
                }
            }
        }
    }

    if (initialEntries) {
        if (Array.isArray(initialEntries)) {
            importEntries(initialEntries);
        } else if (initialEntries && Array.isArray(initialEntries.entries)) {
            importEntries(initialEntries.entries);
        }
    }

    return {
        has(senderKeyId, msgId) {
            return entries.has(keyOf(senderKeyId, msgId));
        },
        add(senderKeyId, msgId, sentAtMs) {
            entries.set(keyOf(senderKeyId, msgId), Number.isFinite(sentAtMs) ? sentAtMs : Date.now());
        },
        prune(nowMs = Date.now(), customRetentionMs = retentionWindowMs) {
            const cutoffMs = nowMs - customRetentionMs;
            let removed = 0;
            for (const [k, ts] of entries.entries()) {
                if (ts < cutoffMs) {
                    entries.delete(k);
                    removed += 1;
                }
            }
            return removed;
        },
        exportState() {
            const out = [];
            for (const [k, ts] of entries.entries()) {
                const sep = k.indexOf('\0');
                out.push([k.slice(0, sep), k.slice(sep + 1), ts]);
            }
            return {
                version: 1,
                retentionWindowMs,
                entries: out,
            };
        },
        importState(snapshot) {
            if (snapshot && Array.isArray(snapshot.entries)) {
                importEntries(snapshot.entries);
            } else if (Array.isArray(snapshot)) {
                importEntries(snapshot);
            }
        },
        clear() {
            entries.clear();
        },
        get size() {
            return entries.size;
        },
    };
}

// ---------------------------------------------------------------------------
// §5.2.3 Path C Non-Wallet Contact Pinning & Rotation Chains
// ---------------------------------------------------------------------------

export function buildKeyRotationMessage({ oldKeyId, newKeyId, kemEpoch }) {
    const oldBytes = normalizeKeyIdBytes(oldKeyId, 'oldKeyId');
    const newBytes = normalizeKeyIdBytes(newKeyId, 'newKeyId');
    return concatBytes(LP(oldBytes), LP(newBytes), u32(kemEpoch));
}

export function buildKeyRotationCertificate({ previousKeys, nextKeys, kemEpoch }) {
    if (!previousKeys || !nextKeys) {
        throw new TypeError('buildKeyRotationCertificate requires previousKeys and nextKeys');
    }
    const prevBundle = normalizeBundleInput(previousKeys.bundle || previousKeys, 'previousKeys');
    const nextBundle = normalizeBundleInput(nextKeys.bundle || nextKeys, 'nextKeys');
    const resolvedEpoch = kemEpoch !== undefined ? kemEpoch : (nextKeys.kemEpoch ?? 0);
    u32(resolvedEpoch);

    const { skMldsa87, skEd25519 } = extractSigningCredentials(previousKeys);
    const message = buildKeyRotationMessage({
        oldKeyId: prevBundle.keyIdBytes,
        newKeyId: nextBundle.keyIdBytes,
        kemEpoch: resolvedEpoch,
    });
    const sigBytes = signBundleDetached({
        signerBundle: prevBundle,
        skMldsa87,
        skEd25519,
        message,
        ctx: CTX_KEY_ROTATION,
    });

    return {
        prevKeyId: prevBundle.keyIdStr,
        nextKeyId: nextBundle.keyIdStr,
        kemEpoch: resolvedEpoch,
        previousBundle: bytesToBase64(prevBundle.raw),
        nextBundle: bytesToBase64(nextBundle.raw),
        rotationSig: bytesToBase64(sigBytes),
    };
}

export function buildKeyRotationChain(keySequence) {
    if (!Array.isArray(keySequence) || keySequence.length < 2) {
        throw new RangeError('keySequence must contain at least 2 key objects');
    }
    const chain = [];
    for (let i = 0; i < keySequence.length - 1; i += 1) {
        chain.push(buildKeyRotationCertificate({
            previousKeys: keySequence[i],
            nextKeys: keySequence[i + 1],
            kemEpoch: keySequence[i + 1].kemEpoch,
        }));
    }
    return chain;
}

export function verifyKeyRotationCertificate({ certificate, previousBundle, nextBundle }) {
    if (!certificate || typeof certificate !== 'object') {
        return false;
    }
    try {
        const prev = previousBundle !== undefined
            ? normalizeBundleInput(previousBundle, 'previousBundle')
            : normalizeBundleInput(certificate.previousBundle, 'certificate.previousBundle');
        const next = nextBundle !== undefined
            ? normalizeBundleInput(nextBundle, 'nextBundle')
            : normalizeBundleInput(certificate.nextBundle, 'certificate.nextBundle');
        const prevKeyIdBytes = normalizeKeyIdBytes(certificate.prevKeyId || prev.keyIdBytes, 'prevKeyId');
        const nextKeyIdBytes = normalizeKeyIdBytes(certificate.nextKeyId || next.keyIdBytes, 'nextKeyId');
        if (!constantTimeEqual(nextKeyIdBytes, next.keyIdBytes)) {
            return false;
        }
        if (certificate.previousBundle !== undefined && !constantTimeEqual(prevKeyIdBytes, prev.keyIdBytes)) {
            return false;
        }
        const message = buildKeyRotationMessage({
            oldKeyId: prevKeyIdBytes,
            newKeyId: nextKeyIdBytes,
            kemEpoch: certificate.kemEpoch,
        });
        const sigBytes = normalizeSignatureBytes(certificate.rotationSig, 'rotationSig');
        return verifyBundleDetached({
            signerBundle: prev,
            message,
            signature: sigBytes,
            ctx: CTX_KEY_ROTATION,
        });
    } catch (_) {
        return false;
    }
}

export function createContactPinStore({
    initialPins,
    clientSuite = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
} = {}) {
    const pins = new Map();

    function makePinRecord(contactId, decodedBundle, kemEpoch, prevPin, pinnedAt) {
        u32(kemEpoch);
        const signingFingerprint = computeSigningKeyFingerprint(decodedBundle);
        const history = prevPin
            ? [
                ...(Array.isArray(prevPin.verifiedHistory) ? prevPin.verifiedHistory.slice(-(MAX_ROTATION_CHAIN_LENGTH - 1)) : []),
                {
                    keyId: prevPin.pinnedKeyId,
                    bundle: prevPin.pinnedBundle,
                    kemEpoch: prevPin.pinnedKemEpoch,
                    signingKeyFingerprint: prevPin.pinnedSigningKeyFingerprint,
                },
            ]
            : [];

        return {
            contactId,
            pinnedKeyId: decodedBundle.keyIdStr,
            pinnedBundle: bytesToBase64(decodedBundle.raw),
            pinnedSuite: decodedBundle.bundleSuite,
            pinnedSigningKeyFingerprint: signingFingerprint,
            safetyFingerprint: formatSafetyFingerprint(decodedBundle),
            pinnedKemEpoch: kemEpoch,
            pinnedAt: (prevPin && prevPin.pinnedAt) || pinnedAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            verifiedHistory: history,
        };
    }

    function clonePin(pin) {
        if (!pin) {
            return null;
        }
        return {
            ...pin,
            verifiedHistory: Array.isArray(pin.verifiedHistory)
                ? pin.verifiedHistory.map((h) => ({ ...h }))
                : [],
        };
    }

    function importPins(source) {
        if (!source) {
            return;
        }
        const entries = Array.isArray(source)
            ? source
            : (source.pins && typeof source.pins === 'object' ? Object.values(source.pins) : Object.values(source));
        for (let i = 0; i < entries.length; i += 1) {
            const p = entries[i];
            if (!p || typeof p.contactId !== 'string' || !p.pinnedBundle) {
                continue;
            }
            const decoded = decodePublicKeyBundle(base64ToBytes(p.pinnedBundle));
            if (p.pinnedKeyId && p.pinnedKeyId !== decoded.keyIdStr) {
                continue;
            }
            pins.set(p.contactId, {
                contactId: p.contactId,
                pinnedKeyId: decoded.keyIdStr,
                pinnedBundle: bytesToBase64(decoded.raw),
                pinnedSuite: decoded.bundleSuite,
                pinnedSigningKeyFingerprint: computeSigningKeyFingerprint(decoded),
                safetyFingerprint: formatSafetyFingerprint(decoded),
                pinnedKemEpoch: Number.isInteger(p.pinnedKemEpoch) ? p.pinnedKemEpoch : 0,
                pinnedAt: p.pinnedAt || new Date().toISOString(),
                updatedAt: p.updatedAt || p.pinnedAt || new Date().toISOString(),
                verifiedHistory: Array.isArray(p.verifiedHistory)
                    ? p.verifiedHistory.slice(-MAX_ROTATION_CHAIN_LENGTH).map((h) => ({ ...h }))
                    : [],
            });
        }
    }

    if (initialPins) {
        importPins(initialPins);
    }

    function getPin(contactId) {
        if (typeof contactId !== 'string' || contactId.length === 0) {
            return null;
        }
        return clonePin(pins.get(contactId) || null);
    }

    function hasPin(contactId) {
        return typeof contactId === 'string' && pins.has(contactId);
    }

    function pinContact({ contactId, bundle, kemEpoch = 0, pinnedAt }) {
        if (typeof contactId !== 'string' || contactId.length === 0) {
            throw new TypeError('contactId must be a non-empty string');
        }
        const decoded = normalizeBundleInput(bundle, 'bundle');
        u32(kemEpoch);

        const existing = pins.get(contactId);
        if (existing) {
            if (existing.pinnedKeyId === decoded.keyIdStr && existing.pinnedKemEpoch === kemEpoch) {
                return { action: 'unchanged', pin: clonePin(existing) };
            }
            throw createPqcError(
                'E_PINNED_PQ_KEY_MISMATCH',
                `Contact ${contactId} is already pinned to keyId ${existing.pinnedKeyId}; signed rotation required`
            );
        }

        const record = makePinRecord(contactId, decoded, kemEpoch, null, pinnedAt);
        pins.set(contactId, record);
        return { action: 'pinned', pin: clonePin(record) };
    }

    function verifySigningRotationChain(pinnedBundle, existingPin, targetBundle, targetEpoch, rotationChain) {
        if (!Array.isArray(rotationChain) || rotationChain.length === 0) {
            throw createPqcError('E_PINNED_PQ_KEY_MISMATCH', 'Missing signed rotation chain for signing key change');
        }
        if (rotationChain.length > MAX_ROTATION_CHAIN_LENGTH) {
            throw createPqcError(
                'E_ROTATION_CHAIN_TOO_LONG',
                `Rotation chain length ${rotationChain.length} exceeds maximum ${MAX_ROTATION_CHAIN_LENGTH}; manual out-of-band fingerprint verification required`
            );
        }

        let currentVerifier = pinnedBundle;
        let currentEpoch = existingPin.pinnedKemEpoch;
        let currentSigningFp = existingPin.pinnedSigningKeyFingerprint;

        for (let i = 0; i < rotationChain.length; i += 1) {
            const link = rotationChain[i];
            if (!link || typeof link !== 'object') {
                throw createPqcError('E_PINNED_PQ_KEY_MISMATCH', `Invalid rotation chain link at index ${i}`);
            }
            u32(link.kemEpoch);
            if (link.kemEpoch < currentEpoch) {
                throw createPqcError('E_PINNED_PQ_KEY_MISMATCH', `KEM epoch regression at chain index ${i}`);
            }

            // Link 0 must anchor to our pinned signing key (either exact pinnedKeyId or same signing key after skipped KEM epochs)
            if (i === 0) {
                if (link.previousBundle !== undefined) {
                    const linkPrev = normalizeBundleInput(link.previousBundle, 'link.previousBundle');
                    if (computeSigningKeyFingerprint(linkPrev) !== currentSigningFp) {
                        throw createPqcError('E_PINNED_PQ_KEY_MISMATCH', 'Rotation chain root does not match pinned signing key');
                    }
                    if (link.prevKeyId && link.prevKeyId !== linkPrev.keyIdStr) {
                        throw createPqcError('E_PINNED_PQ_KEY_MISMATCH', 'Rotation chain link 0 prevKeyId mismatch');
                    }
                } else if (link.prevKeyId && link.prevKeyId !== existingPin.pinnedKeyId) {
                    const inHistory = (existingPin.verifiedHistory || []).some((h) => h.keyId === link.prevKeyId);
                    if (!inHistory) {
                        throw createPqcError('E_PINNED_PQ_KEY_MISMATCH', 'Rotation chain link 0 prevKeyId not anchored to pin');
                    }
                }
            } else if (link.prevKeyId !== currentVerifier.keyIdStr) {
                throw createPqcError('E_PINNED_PQ_KEY_MISMATCH', `Discontiguous rotation chain at index ${i}`);
            }

            const isLast = i === rotationChain.length - 1;
            const linkNext = link.nextBundle !== undefined
                ? normalizeBundleInput(link.nextBundle, `rotationChain[${i}].nextBundle`)
                : (isLast ? targetBundle : null);
            if (!linkNext) {
                throw createPqcError('E_PINNED_PQ_KEY_MISMATCH', `Missing nextBundle at chain index ${i}`);
            }
            if (link.nextKeyId && link.nextKeyId !== linkNext.keyIdStr) {
                throw createPqcError('E_PINNED_PQ_KEY_MISMATCH', `nextKeyId mismatch at chain index ${i}`);
            }

            const prevIdForSig = link.prevKeyId || currentVerifier.keyIdStr;
            const ok = verifyKeyRotationCertificate({
                certificate: {
                    prevKeyId: prevIdForSig,
                    nextKeyId: linkNext.keyIdStr,
                    kemEpoch: link.kemEpoch,
                    rotationSig: link.rotationSig,
                },
                previousBundle: currentVerifier,
                nextBundle: linkNext,
            });
            if (!ok) {
                throw createPqcError('E_PINNED_PQ_KEY_MISMATCH', `Invalid rotation signature at chain index ${i}`);
            }

            currentVerifier = linkNext;
            currentEpoch = link.kemEpoch;
            currentSigningFp = computeSigningKeyFingerprint(linkNext);
        }

        if (currentVerifier.keyIdStr !== targetBundle.keyIdStr || currentEpoch !== targetEpoch) {
            throw createPqcError('E_PINNED_PQ_KEY_MISMATCH', 'Rotation chain terminal bundle or epoch does not match target');
        }
    }

    function advancePin({
        contactId,
        newBundle,
        kemEpoch,
        prevKeyId,
        rotationSig,
        rotationChain,
    }) {
        if (typeof contactId !== 'string' || contactId.length === 0) {
            throw new TypeError('contactId must be a non-empty string');
        }

        const existing = pins.get(contactId);
        if (!newBundle) {
            if (existing) {
                throw createPqcError(
                    'E_PINNED_PQ_KEY_MISSING',
                    `Pinned contact ${contactId} is missing PQ public key bundle (anti-downgrade)`
                );
            }
            throw createPqcError('E_INVALID_BUNDLE', 'newBundle is required');
        }

        const targetBundle = normalizeBundleInput(newBundle, 'newBundle');
        const targetEpoch = kemEpoch !== undefined ? kemEpoch : (existing ? existing.pinnedKemEpoch : 0);
        u32(targetEpoch);

        if (!existing) {
            return pinContact({ contactId, bundle: targetBundle, kemEpoch: targetEpoch });
        }

        if (existing.pinnedKeyId === targetBundle.keyIdStr && existing.pinnedKemEpoch === targetEpoch) {
            return { action: 'unchanged', pin: clonePin(existing), rotationType: 'none' };
        }

        if (targetEpoch < existing.pinnedKemEpoch) {
            throw createPqcError(
                'E_PINNED_PQ_KEY_MISMATCH',
                `KEM epoch rollback rejected (${targetEpoch} < ${existing.pinnedKemEpoch})`
            );
        }

        const pinnedBundle = decodePublicKeyBundle(base64ToBytes(existing.pinnedBundle));
        const targetSigningFp = computeSigningKeyFingerprint(targetBundle);

        // Same long-term signing key: O(1) multi-epoch KEM catch-up (§5.2.3)
        if (targetSigningFp === existing.pinnedSigningKeyFingerprint && (!rotationChain || rotationChain.length === 0)) {
            if (targetEpoch === existing.pinnedKemEpoch && targetBundle.keyIdStr !== existing.pinnedKeyId) {
                throw createPqcError(
                    'E_PINNED_PQ_KEY_MISMATCH',
                    'Conflicting PQ keyId for identical KEM epoch'
                );
            }
            if (!rotationSig) {
                throw createPqcError(
                    'E_PINNED_PQ_KEY_MISMATCH',
                    'Missing rotationSig for KEM epoch advancement'
                );
            }
            const ok = verifyKeyRotationCertificate({
                certificate: {
                    prevKeyId: prevKeyId || existing.pinnedKeyId,
                    nextKeyId: targetBundle.keyIdStr,
                    kemEpoch: targetEpoch,
                    rotationSig,
                },
                previousBundle: pinnedBundle,
                nextBundle: targetBundle,
            });
            if (!ok) {
                throw createPqcError(
                    'E_PINNED_PQ_KEY_MISMATCH',
                    'Invalid O(1) KEM rotation signature under pinned signing key'
                );
            }

            const updated = makePinRecord(contactId, targetBundle, targetEpoch, existing);
            pins.set(contactId, updated);
            return { action: 'advanced', pin: clonePin(updated), rotationType: 'kem-epoch' };
        }

        // Signing key rotation (or explicit chain): verify contiguous chain up to max length 8
        verifySigningRotationChain(pinnedBundle, existing, targetBundle, targetEpoch, rotationChain);
        const updated = makePinRecord(contactId, targetBundle, targetEpoch, existing);
        pins.set(contactId, updated);
        return { action: 'advanced', pin: clonePin(updated), rotationType: 'signing-chain' };
    }

    function verifyOrResolveContact({
        contactId,
        bundle,
        kemEpoch,
        prevKeyId,
        rotationSig,
        rotationChain,
        acknowledgeClassicalFallback = false,
        clientSuite: overrideClientSuite,
    }) {
        if (typeof contactId !== 'string' || contactId.length === 0) {
            throw new TypeError('contactId must be a non-empty string');
        }
        const effectiveSuite = overrideClientSuite !== undefined ? overrideClientSuite : clientSuite;
        const existing = pins.get(contactId);

        if (!bundle) {
            // Hard-fail anti-downgrade for ANY pinned contact — even if classical fallback was acknowledged!
            if (existing) {
                throw createPqcError(
                    'E_PINNED_PQ_KEY_MISSING',
                    `Pinned contact ${contactId} withheld or downgraded PQ bundle`
                );
            }
            if (effectiveSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1) {
                throw createPqcError(
                    'E_SUITE_NOT_ALLOWED',
                    'strict-cnsa2 mode forbids classical fallback for non-PQ contacts'
                );
            }
            if (acknowledgeClassicalFallback !== true) {
                throw createPqcError(
                    'E_CLASSICAL_FALLBACK_ACK_REQUIRED',
                    `Explicit classical fallback acknowledgment required for non-PQ contact ${contactId}`
                );
            }
            return {
                mode: 'classical-fallback',
                contactId,
                acknowledged: true,
                requiresProvenanceDowngrade: true,
                provenanceEvent: {
                    type: 'CLASSICAL_SHARE',
                    envelopeSuite: SUITE_IDS.LEGACY_NACL_V2,
                    recipientKeyId: contactId,
                    timestamp: new Date().toISOString(),
                },
            };
        }

        const decoded = normalizeBundleInput(bundle, 'bundle');
        if (effectiveSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1
            && decoded.bundleSuite !== SUITE_IDS.PQC_STRICT_CNSA2_V1) {
            throw createPqcError(
                'E_SUITE_NOT_ALLOWED',
                'strict-cnsa2 mode requires a 0x02 contact identity bundle'
            );
        }

        if (!existing) {
            const pinned = pinContact({
                contactId,
                bundle: decoded,
                kemEpoch: kemEpoch !== undefined ? kemEpoch : 0,
            });
            return {
                mode: 'pq-pinned',
                action: pinned.action,
                pin: pinned.pin,
                bundle: decoded,
            };
        }

        if (existing.pinnedKeyId === decoded.keyIdStr
            && (kemEpoch === undefined || kemEpoch === existing.pinnedKemEpoch)) {
            return {
                mode: 'pq-pinned',
                action: 'unchanged',
                pin: clonePin(existing),
                bundle: decoded,
            };
        }

        const advanced = advancePin({
            contactId,
            newBundle: decoded,
            kemEpoch: kemEpoch !== undefined ? kemEpoch : existing.pinnedKemEpoch,
            prevKeyId,
            rotationSig,
            rotationChain,
        });
        return {
            mode: 'pq-pinned',
            action: advanced.action,
            rotationType: advanced.rotationType,
            pin: advanced.pin,
            bundle: decoded,
        };
    }

    function reverifyPin({ contactId, bundle, kemEpoch = 0, outOfBandVerified = false }) {
        if (typeof contactId !== 'string' || contactId.length === 0) {
            throw new TypeError('contactId must be a non-empty string');
        }
        if (outOfBandVerified !== true) {
            throw createPqcError(
                'E_OOB_VERIFICATION_REQUIRED',
                'Out-of-band safety fingerprint verification is required to override a pinned contact'
            );
        }
        const decoded = normalizeBundleInput(bundle, 'bundle');
        const existing = pins.get(contactId) || null;
        const record = makePinRecord(contactId, decoded, kemEpoch, existing);
        pins.set(contactId, record);
        return { action: 'reverified', pin: clonePin(record) };
    }

    function listPins() {
        const out = [];
        for (const p of pins.values()) {
            out.push(clonePin(p));
        }
        return out;
    }

    function exportState() {
        const out = {};
        for (const [id, p] of pins.entries()) {
            out[id] = clonePin(p);
        }
        return {
            version: 1,
            clientSuite,
            pins: out,
        };
    }

    function importState(snapshot) {
        importPins(snapshot);
    }

    return {
        getPin,
        hasPin,
        listPins,
        pinContact,
        advancePin,
        verifyOrResolveContact,
        reverifyPin,
        exportState,
        importState,
        get size() {
            return pins.size;
        },
    };
}

// ---------------------------------------------------------------------------
// §4.3.2 Internal Mailbox Wire Encoding, Seal, and Open
// ---------------------------------------------------------------------------

export function encodeMailboxWireString(frameBytes) {
    if (!(frameBytes instanceof Uint8Array)) {
        throw new TypeError('frameBytes must be a Uint8Array');
    }
    return PQC_MAILBOX_WIRE_PREFIX + bytesToBase64(frameBytes);
}

export function decodeMailboxWireString(wireString) {
    if (typeof wireString !== 'string' || !wireString.startsWith(PQC_MAILBOX_WIRE_PREFIX)) {
        throw createPqcError('E_DECRYPT_FAILED', 'Invalid PQ mailbox wire string');
    }
    try {
        return base64ToBytes(wireString.slice(PQC_MAILBOX_WIRE_PREFIX.length));
    } catch (_) {
        throw createPqcError('E_DECRYPT_FAILED', 'Malformed PQ mailbox base64 payload');
    }
}

export function isPqcMailboxWireFrame(input) {
    if (typeof input === 'string') {
        return input.startsWith(PQC_MAILBOX_WIRE_PREFIX);
    }
    if (input instanceof Uint8Array) {
        return input.length >= 2 && input[0] === 0x01 && (input[1] === 0x01 || input[1] === 0x02);
    }
    return false;
}

export function sealInternalMailboxMessage({
    recipientBundle,
    senderBundle,
    senderSkMldsa87,
    senderSkEd25519,
    senderKeys,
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
    const resolvedSenderBundle = senderBundle !== undefined
        ? normalizeBundleInput(senderBundle, 'senderBundle')
        : normalizeBundleInput(senderKeys && (senderKeys.bundle || senderKeys.bundleBytes || senderKeys.bundleBase64), 'senderKeys.bundle');
    const { skMldsa87, skEd25519 } = extractSigningCredentials(senderKeys, senderSkMldsa87, senderSkEd25519);
    const resolvedRecipient = normalizeBundleInput(recipientBundle, 'recipientBundle');

    const sealed = sealMailboxEnvelope({
        recipientBundle: resolvedRecipient,
        senderBundle: resolvedSenderBundle,
        senderSkMldsa87: skMldsa87,
        senderSkEd25519: skEd25519,
        envelopeSuite,
        msgType,
        body,
        msgId,
        sentAt,
        includeSenderBundle,
        writeGateSigner,
        kemMsgRand,
        ephX25519Seed,
        sigExtraEntropy,
    });

    const wireString = encodeMailboxWireString(sealed.frame);
    return {
        ...sealed,
        frameBytes: sealed.frame,
        wireString,
        framingOverheadBytes: sealed.frame.length - sealed.innerPayloadBytes.length,
    };
}

export function openInternalMailboxMessage({
    frame,
    wireString,
    recipientBundle,
    recipientSkMlkem1024,
    recipientSkX25519,
    recipientKeys,
    pinnedSenderBundle,
    resolveSenderBundle,
    contactPinStore,
    contactId,
    rotationProof,
    writeGateBundle,
    replayStore,
    nowMs = Date.now(),
    retentionWindowMs = DEFAULT_MAILBOX_RETENTION_MS,
    delayedThresholdMs = INTERNAL_MAILBOX_DELAYED_THRESHOLD_MS,
    maxClockSkewMs = MAILBOX_MAX_CLOCK_SKEW_MS,
    skipReplayCheck = false,
    autoPinFirstContact = true,
}) {
    const rawFrame = frame !== undefined
        ? (typeof frame === 'string' ? decodeMailboxWireString(frame) : frame)
        : decodeMailboxWireString(wireString);
    if (!(rawFrame instanceof Uint8Array)) {
        throw createPqcError('E_DECRYPT_FAILED', 'Mailbox frame must be a Uint8Array or pqc-mbx1 wire string');
    }

    const recipient = extractRecipientCredentials({
        recipientBundle,
        recipientSkMlkem1024,
        recipientSkX25519,
        recipientKeys,
    });

    const existingPin = (contactPinStore && contactId) ? contactPinStore.getPin(contactId) : null;
    let effectiveResolveSenderBundle = resolveSenderBundle;
    let effectivePinnedBundle = pinnedSenderBundle;

    if (!effectivePinnedBundle && !effectiveResolveSenderBundle && existingPin) {
        effectiveResolveSenderBundle = (senderKeyId, embeddedBytes) => {
            if (senderKeyId === existingPin.pinnedKeyId) {
                return base64ToBytes(existingPin.pinnedBundle);
            }
            // Allow cryptographic signature check against embedded bundle; pin continuity is enforced immediately below
            if (embeddedBytes instanceof Uint8Array && embeddedBytes.length > 0) {
                return embeddedBytes;
            }
            return null;
        };
    }

    // Step 1: Decrypt and verify inner signature before checking pin rotation & replay
    const opened = openMailboxEnvelope({
        frame: rawFrame,
        recipientBundle: recipient.bundle,
        recipientSkMlkem1024: recipient.skMlkem1024,
        recipientSkX25519: recipient.skX25519,
        pinnedSenderBundle: effectivePinnedBundle,
        resolveSenderBundle: effectiveResolveSenderBundle,
        writeGateBundle,
        skipReplayCheck: true,
    });

    // Step 2: Contact pin verification & TOFU pinning
    let contactPin = existingPin;
    if (contactPinStore) {
        const effectiveContactId = contactId || opened.senderKeyId;
        const pinBefore = contactPinStore.getPin(effectiveContactId);
        const proof = rotationProof
            || (opened.payload && opened.payload.body && opened.payload.body.keyRotation)
            || null;

        if (pinBefore) {
            if (pinBefore.pinnedKeyId !== opened.senderKeyId) {
                if (!proof) {
                    throw createPqcError(
                        'E_PINNED_PQ_KEY_MISMATCH',
                        `Sender keyId ${opened.senderKeyId} does not match pinned contact ${effectiveContactId}`
                    );
                }
                const advanced = contactPinStore.advancePin({
                    contactId: effectiveContactId,
                    newBundle: opened.senderBundle,
                    kemEpoch: proof.kemEpoch,
                    prevKeyId: proof.prevKeyId,
                    rotationSig: proof.rotationSig,
                    rotationChain: proof.rotationChain,
                });
                contactPin = advanced.pin;
            } else {
                contactPin = pinBefore;
            }
        } else if (autoPinFirstContact) {
            const kemEpoch = (proof && Number.isInteger(proof.kemEpoch)) ? proof.kemEpoch : 0;
            const pinned = contactPinStore.pinContact({
                contactId: effectiveContactId,
                bundle: opened.senderBundle,
                kemEpoch,
            });
            contactPin = pinned.pin;
        }
    }

    // Step 3: Replay protection, clock skew & delayed message tagging
    let delayed = false;
    let sentAtMs;
    let ageMs;
    if (!skipReplayCheck) {
        const replayResult = validateReplayAndAge({
            senderKeyId: opened.senderKeyId,
            msgId: opened.payload.msgId,
            sentAt: opened.payload.sentAt,
            replayStore,
            nowMs,
            retentionWindowMs,
            delayedThresholdMs,
            maxClockSkewMs,
        });
        delayed = replayResult.delayed;
        sentAtMs = replayResult.sentAtMs;
        ageMs = replayResult.ageMs;
    }

    return {
        ...opened,
        msgType: opened.payload.msgType,
        body: opened.payload.body,
        msgId: opened.payload.msgId,
        sentAt: opened.payload.sentAt,
        sentAtMs,
        ageMs,
        delayed,
        contactPin,
    };
}

// ---------------------------------------------------------------------------
// §4.3.2 1:1 PQ Chat Bootstrap (/4h/ & /4s/ Channel Seed via PQ Mailbox)
// ---------------------------------------------------------------------------

function decodeSeed32FromB64(chatSeedB64) {
    if (typeof chatSeedB64 !== 'string' || chatSeedB64.length === 0) {
        throw createPqcError('E_INVALID_CHAT_INVITATION', 'chatSeedB64 must be a non-empty string');
    }
    let seed;
    try {
        seed = chatSeedB64.length === 43 && chatSeedB64.indexOf('=') === -1
            && chatSeedB64.indexOf('+') === -1 && chatSeedB64.indexOf('/') === -1
            ? base64UrlToBytes(chatSeedB64)
            : base64ToBytes(chatSeedB64);
    } catch (_) {
        throw createPqcError('E_INVALID_CHAT_INVITATION', 'chatSeedB64 is not valid base64');
    }
    if (seed.length !== PQC_SEED_BYTES) {
        throw createPqcError('E_INVALID_CHAT_INVITATION', `chatSeedB64 must decode to ${PQC_SEED_BYTES} bytes`);
    }
    return seed;
}

export function derivePqChatChannelKeys({
    chatSeed,
    chatSeedB64,
    suiteId = SUITE_IDS.PQC_HYBRID_CNSA2_V1,
} = {}) {
    if (suiteId !== SUITE_IDS.PQC_HYBRID_CNSA2_V1 && suiteId !== SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        throw new RangeError(`PQ chat suiteId must be 0x01 or 0x02, got ${suiteId}`);
    }
    let seedBytes;
    if (chatSeed instanceof Uint8Array) {
        if (chatSeed.length !== PQC_SEED_BYTES) {
            throw new RangeError(`chatSeed must be ${PQC_SEED_BYTES} bytes`);
        }
        seedBytes = chatSeed.slice();
    } else if (chatSeedB64 !== undefined) {
        seedBytes = decodeSeed32FromB64(chatSeedB64);
    } else {
        seedBytes = randomBytes(PQC_SEED_BYTES);
    }

    const derived = deriveDocumentEditKeys({
        urlSuite: suiteId,
        editSeed: seedBytes,
        docType: 'pad',
    });

    return {
        isPqc: true,
        suiteId: derived.suite,
        version: derived.version,
        chatSeed: seedBytes,
        chatSeedB64: bytesToBase64(seedBytes),
        chanId: derived.chanIdHex,
        chanIdBytes: derived.chanIdBytes,
        contentKey: derived.contentKey,
        validateKeyBundle: derived.validateKeyBundle,
        validateKeyBundleBase64: derived.validateKeyBundleBase64,
        validateKey: derived.validateKeyBundleBase64,
        validateKeyId: derived.validateKeyId,
        vkCommit: derived.vkCommit,
        vkCommitBytes: derived.vkCommitBytes,
        skMldsa87: derived.skMldsa87,
        pkMldsa87: derived.pkMldsa87,
        skEd25519: derived.skEd25519,
        pkEd25519: derived.pkEd25519,
        editKeyStr: derived.editKeyStr,
        viewKeyStr: derived.viewKeyStr,
        keys: derived,
    };
}

export function isPqcChatFrame(input) {
    return typeof input === 'string' && input.startsWith(PQC_CHAT_WIRE_PREFIX);
}

export function computeChatMessageId(wireMsg) {
    if (typeof wireMsg !== 'string') {
        return '';
    }
    if (isPqcChatFrame(wireMsg)) {
        return bytesToHex(sha384(utf8ToBytes(wireMsg))).slice(0, 64);
    }
    return wireMsg.slice(0, 64);
}

export function createPqChatEncryptor(chatKeys) {
    if (!chatKeys || !chatKeys.chanId || !chatKeys.contentKey || !chatKeys.validateKeyBundle) {
        throw new TypeError('createPqChatEncryptor requires derived PQ chat channel keys');
    }
    const suiteId = chatKeys.suiteId || chatKeys.suite || SUITE_IDS.PQC_HYBRID_CNSA2_V1;

    return {
        isPqc: true,
        suiteId,
        chanId: chatKeys.chanId,
        vkCommit: chatKeys.vkCommit,
        validateKey: chatKeys.validateKeyBundleBase64,
        encrypt(plaintextStr) {
            const sealed = sealChainpadFrame({
                suiteId,
                channelId: chatKeys.chanId,
                contentKey: chatKeys.contentKey,
                skMldsa87: chatKeys.skMldsa87,
                skEd25519: chatKeys.skEd25519,
                plaintext: String(plaintextStr),
                frameType: FRAME_TYPES.CHAINPAD_PATCH,
            });
            return PQC_CHAT_WIRE_PREFIX + sealed.frameBase64;
        },
        decrypt(ciphertextStr) {
            if (typeof ciphertextStr !== 'string') {
                throw createPqcError('E_DECRYPT_FAILED', 'PQ chat ciphertext must be a string');
            }
            const frameB64 = ciphertextStr.startsWith(PQC_CHAT_WIRE_PREFIX)
                ? ciphertextStr.slice(PQC_CHAT_WIRE_PREFIX.length)
                : ciphertextStr;
            const opened = openChainpadFrame({
                frame: frameB64,
                suiteId,
                channelId: chatKeys.chanId,
                contentKey: chatKeys.contentKey,
                validateKeyBundle: chatKeys.validateKeyBundle,
                vkCommit: chatKeys.vkCommit,
            });
            return opened.plaintext;
        },
    };
}

export function createPqChatInvitation({
    recipientBundle,
    senderBundle,
    senderSkMldsa87,
    senderSkEd25519,
    senderKeys,
    suiteId,
    envelopeSuite,
    chatSeed,
    includeSenderBundle = true,
    msgId,
    sentAt,
    metadata,
}) {
    const resolvedRecipient = normalizeBundleInput(recipientBundle, 'recipientBundle');
    const resolvedSuiteId = suiteId !== undefined
        ? suiteId
        : (resolvedRecipient.bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1
            ? SUITE_IDS.PQC_STRICT_CNSA2_V1
            : SUITE_IDS.PQC_HYBRID_CNSA2_V1);

    // §1.2 rule 4: strict-cnsa2 recipients MUST NOT open /4h/ channels
    if (resolvedRecipient.bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1
        && resolvedSuiteId !== SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        throw createPqcError(
            'E_SUITE_NOT_ALLOWED',
            'strict-cnsa2 recipient requires a /4s/ (0x02) chat channel suite'
        );
    }

    const chatKeys = derivePqChatChannelKeys({
        chatSeed,
        suiteId: resolvedSuiteId,
    });

    const body = {
        version: 1,
        suiteId: chatKeys.suiteId,
        chatSeedB64: chatKeys.chatSeedB64,
        vkCommit: chatKeys.vkCommit,
        chanId: chatKeys.chanId,
    };
    if (metadata && typeof metadata === 'object') {
        body.metadata = metadata;
    }

    const sealed = sealInternalMailboxMessage({
        recipientBundle: resolvedRecipient,
        senderBundle,
        senderSkMldsa87,
        senderSkEd25519,
        senderKeys,
        envelopeSuite,
        msgType: PQ_CHAT_INIT_MSG_TYPE,
        body,
        msgId,
        sentAt,
        includeSenderBundle,
    });

    return {
        type: PQ_CHAT_INIT_MSG_TYPE,
        invitation: body,
        chatKeys,
        envelope: sealed,
        frame: sealed.frame,
        wireString: sealed.wireString,
    };
}

export function acceptPqChatInvitation({
    frame,
    wireString,
    recipientBundle,
    recipientSkMlkem1024,
    recipientSkX25519,
    recipientKeys,
    pinnedSenderBundle,
    resolveSenderBundle,
    contactPinStore,
    contactId,
    rotationProof,
    writeGateBundle,
    replayStore,
    nowMs = Date.now(),
    retentionWindowMs = DEFAULT_MAILBOX_RETENTION_MS,
    delayedThresholdMs = INTERNAL_MAILBOX_DELAYED_THRESHOLD_MS,
    maxClockSkewMs = MAILBOX_MAX_CLOCK_SKEW_MS,
    skipReplayCheck = false,
    autoPinFirstContact = true,
}) {
    const recipient = extractRecipientCredentials({
        recipientBundle,
        recipientSkMlkem1024,
        recipientSkX25519,
        recipientKeys,
    });

    const opened = openInternalMailboxMessage({
        frame,
        wireString,
        recipientBundle: recipient.bundle,
        recipientSkMlkem1024: recipient.skMlkem1024,
        recipientSkX25519: recipient.skX25519,
        pinnedSenderBundle,
        resolveSenderBundle,
        contactPinStore,
        contactId,
        rotationProof,
        writeGateBundle,
        replayStore,
        nowMs,
        retentionWindowMs,
        delayedThresholdMs,
        maxClockSkewMs,
        skipReplayCheck,
        autoPinFirstContact,
    });

    if (opened.msgType !== PQ_CHAT_INIT_MSG_TYPE) {
        throw createPqcError(
            'E_INVALID_CHAT_INVITATION',
            `Expected mailbox msgType ${PQ_CHAT_INIT_MSG_TYPE}, got ${opened.msgType}`
        );
    }

    const body = opened.body;
    if (
        !body || typeof body !== 'object'
        || body.version !== 1
        || (body.suiteId !== SUITE_IDS.PQC_HYBRID_CNSA2_V1 && body.suiteId !== SUITE_IDS.PQC_STRICT_CNSA2_V1)
        || typeof body.chatSeedB64 !== 'string'
        || typeof body.vkCommit !== 'string'
        || typeof body.chanId !== 'string'
    ) {
        throw createPqcError('E_INVALID_CHAT_INVITATION', 'Malformed pqc-chat-init-v1 invitation body');
    }

    // §1.2 rule 4: strict-cnsa2 clients MUST NOT open /4h/ channels
    if (recipient.bundle.bundleSuite === SUITE_IDS.PQC_STRICT_CNSA2_V1
        && body.suiteId !== SUITE_IDS.PQC_STRICT_CNSA2_V1) {
        throw createPqcError(
            'E_SUITE_NOT_ALLOWED',
            'strict-cnsa2 client rejects /4h/ chat invitation'
        );
    }

    const chatKeys = derivePqChatChannelKeys({
        chatSeedB64: body.chatSeedB64,
        suiteId: body.suiteId,
    });

    // Constant-time verification that delivered chanId & vkCommit match derived seed
    verifyVkCommit({
        validateKeyBundle: chatKeys.validateKeyBundle,
        vkCommit: body.vkCommit,
        expectedSuite: body.suiteId,
    });
    if (!constantTimeEqual(utf8ToBytes(chatKeys.chanId), utf8ToBytes(body.chanId))) {
        throw createPqcError('E_INVALID_CHAT_INVITATION', 'Invitation chanId does not match derived chatSeed');
    }

    // Also verify view derivation consistency
    const viewKeys = deriveDocumentViewKeys({
        urlSuite: body.suiteId,
        viewKeyStr: chatKeys.viewKeyStr,
        vkCommit: chatKeys.vkCommit,
        docType: 'pad',
    });
    if (!constantTimeEqual(viewKeys.contentKey, chatKeys.contentKey)) {
        throw createPqcError('E_INVALID_CHAT_INVITATION', 'Derived view key mismatch');
    }

    return {
        type: PQ_CHAT_INIT_MSG_TYPE,
        invitation: body,
        chatKeys,
        senderBundle: opened.senderBundle,
        senderKeyId: opened.senderKeyId,
        contactPin: opened.contactPin,
        msgId: opened.msgId,
        sentAt: opened.sentAt,
        delayed: opened.delayed,
        envelope: opened,
    };
}

// ---------------------------------------------------------------------------
// §1.3.1 Drive `epochProvenance` State Machine & Conservative Merge
// ---------------------------------------------------------------------------

export function extractUrlVersionFromHref(href) {
    if (typeof href !== 'string' || href.length === 0) {
        return { urlVersion: undefined, isPasswordProtected: false };
    }
    const hashIdx = href.indexOf('#');
    const fragment = hashIdx !== -1 ? href.slice(hashIdx + 1) : href;
    const trimmed = fragment.startsWith('/') ? fragment.slice(1) : fragment;
    const parts = trimmed.split('/').filter((s) => s.length > 0);
    if (parts.length === 0) {
        return { urlVersion: undefined, isPasswordProtected: false };
    }
    const ver = parts[0];
    const isPasswordProtected = parts[parts.length - 1] === 'p';
    if (ver === '4h' || ver === '4s' || ver === '1' || ver === '2' || ver === '3') {
        return { urlVersion: ver, isPasswordProtected };
    }
    return { urlVersion: undefined, isPasswordProtected };
}

export function isValidEpochProvenanceState(state) {
    return typeof state === 'string' && VALID_PROVENANCE_STATES.has(state);
}

export function normalizeEpochProvenanceState(stateOrRecord) {
    if (typeof stateOrRecord === 'string') {
        return VALID_PROVENANCE_STATES.has(stateOrRecord)
            ? stateOrRecord
            : EPOCH_PROVENANCE_STATES.UNKNOWN;
    }
    if (stateOrRecord && typeof stateOrRecord === 'object' && typeof stateOrRecord.status === 'string') {
        return VALID_PROVENANCE_STATES.has(stateOrRecord.status)
            ? stateOrRecord.status
            : EPOCH_PROVENANCE_STATES.UNKNOWN;
    }
    return EPOCH_PROVENANCE_STATES.UNKNOWN;
}

export function computeInitialEpochProvenance({
    urlVersion,
    href,
    isPasswordProtected = false,
    migratedFromV2 = false,
    createdUnderPassphrase = false,
    seedOrigin,
    rootStrength,
    storedInV1Drive = false,
} = {}) {
    let resolvedVersion = urlVersion;
    let resolvedPwd = Boolean(isPasswordProtected);

    if ((resolvedVersion === undefined || resolvedVersion === null || resolvedVersion === '') && typeof href === 'string') {
        const parsed = extractUrlVersionFromHref(href);
        resolvedVersion = parsed.urlVersion;
        if (parsed.isPasswordProtected) {
            resolvedPwd = true;
        }
    }

    const versionStr = resolvedVersion !== undefined && resolvedVersion !== null
        ? String(resolvedVersion)
        : '';

    if (
        migratedFromV2 === true
        || storedInV1Drive === true
        || versionStr === '0'
        || versionStr === '1'
        || versionStr === '2'
    ) {
        return EPOCH_PROVENANCE_STATES.NOT_PROTECTED;
    }

    if (versionStr === '4h' || versionStr === '4s') {
        if (seedOrigin === 'imported-link') {
            return EPOCH_PROVENANCE_STATES.UNKNOWN;
        }
        if (resolvedPwd || createdUnderPassphrase === true || rootStrength === 'passphrase-bounded') {
            return EPOCH_PROVENANCE_STATES.PASSPHRASE_BOUNDED;
        }
        return EPOCH_PROVENANCE_STATES.LOCAL_ONLY;
    }

    return EPOCH_PROVENANCE_STATES.UNKNOWN;
}

export function createEpochProvenanceRecord(opts = {}) {
    const status = computeInitialEpochProvenance(opts);
    const seedOrigin = opts.seedOrigin
        || (status === EPOCH_PROVENANCE_STATES.NOT_PROTECTED ? 'legacy' : (status === EPOCH_PROVENANCE_STATES.UNKNOWN ? 'imported-link' : 'local-v4'));
    const rootStrength = (opts.rootStrength === 'passphrase-bounded' || opts.createdUnderPassphrase || opts.isPasswordProtected)
        ? 'passphrase-bounded'
        : 'full-256';

    const record = {
        seedOrigin,
        rootStrength,
        shares: Array.isArray(opts.shares) ? opts.shares.map((s) => ({ ...s })) : [],
        status,
    };
    if (status === EPOCH_PROVENANCE_STATES.SHARED_PQ) {
        record.uiNotice = SHARED_PQ_UI_NOTICE;
    }
    return record;
}

function transitionStatusString(currentStatus, event) {
    const state = normalizeEpochProvenanceState(currentStatus);
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
        throw new TypeError('transitionEpochProvenance requires an event object with a string type');
    }

    // Sticky irreversibility: 'not-protected' can NEVER be upgraded for the same epoch (§1.3.1)
    if (state === EPOCH_PROVENANCE_STATES.NOT_PROTECTED) {
        return EPOCH_PROVENANCE_STATES.NOT_PROTECTED;
    }

    switch (event.type) {
        case 'CLASSICAL_SHARE':
        case 'V1_DRIVE_STORE':
        case 'LEGACY_MIGRATION':
            return EPOCH_PROVENANCE_STATES.NOT_PROTECTED;

        case 'PQ_SHARE': {
            if (event.envelopeSuite === SUITE_IDS.LEGACY_NACL_V2) {
                return EPOCH_PROVENANCE_STATES.NOT_PROTECTED;
            }
            if (state === EPOCH_PROVENANCE_STATES.LOCAL_ONLY) {
                return EPOCH_PROVENANCE_STATES.SHARED_PQ;
            }
            // 'shared-pq', 'passphrase-bounded', and 'unknown' remain unchanged
            return state;
        }

        case 'PASSWORD_ADDED':
        case 'PASSPHRASE_WRAPPED':
        case 'PASSPHRASE_BOUND': {
            if (state === EPOCH_PROVENANCE_STATES.LOCAL_ONLY || state === EPOCH_PROVENANCE_STATES.SHARED_PQ) {
                return EPOCH_PROVENANCE_STATES.PASSPHRASE_BOUNDED;
            }
            // 'passphrase-bounded' stays 'passphrase-bounded'; 'unknown' stays 'unknown' (conservative)
            return state;
        }

        case 'IMPORTED_LINK':
            return EPOCH_PROVENANCE_STATES.UNKNOWN;

        default:
            throw new RangeError(`Unsupported epochProvenance event type: ${event.type}`);
    }
}

export function transitionEpochProvenance(currentStateOrRecord, event) {
    if (typeof currentStateOrRecord === 'string') {
        return transitionStatusString(currentStateOrRecord, event);
    }

    if (currentStateOrRecord && typeof currentStateOrRecord === 'object') {
        const nextStatus = transitionStatusString(currentStateOrRecord.status, event);
        const nextShares = Array.isArray(currentStateOrRecord.shares)
            ? currentStateOrRecord.shares.map((s) => ({ ...s }))
            : [];

        if (event.type === 'CLASSICAL_SHARE' || event.type === 'PQ_SHARE') {
            nextShares.push({
                envelopeSuite: event.envelopeSuite !== undefined
                    ? event.envelopeSuite
                    : (event.type === 'CLASSICAL_SHARE'
                        ? SUITE_IDS.LEGACY_NACL_V2
                        : SUITE_IDS.PQC_HYBRID_CNSA2_V1),
                recipientKeyId: event.recipientKeyId || event.recipientId || null,
                timestamp: event.timestamp || new Date().toISOString(),
            });
        }

        let nextRootStrength = currentStateOrRecord.rootStrength || 'full-256';
        if (event.type === 'PASSWORD_ADDED' || event.type === 'PASSPHRASE_WRAPPED' || event.type === 'PASSPHRASE_BOUND') {
            nextRootStrength = 'passphrase-bounded';
        }

        const nextRecord = {
            seedOrigin: currentStateOrRecord.seedOrigin || 'local-v4',
            rootStrength: nextRootStrength,
            shares: nextShares,
            status: nextStatus,
        };
        if (nextStatus === EPOCH_PROVENANCE_STATES.SHARED_PQ) {
            nextRecord.uiNotice = SHARED_PQ_UI_NOTICE;
        }
        return nextRecord;
    }

    return transitionStatusString(EPOCH_PROVENANCE_STATES.UNKNOWN, event);
}

function mergeShareLogs(sharesA, sharesB) {
    const combined = [];
    const seen = new Set();
    const lists = [sharesA, sharesB];
    for (let l = 0; l < lists.length; l += 1) {
        const list = lists[l];
        if (!Array.isArray(list)) {
            continue;
        }
        for (let i = 0; i < list.length; i += 1) {
            const s = list[i];
            if (!s || typeof s !== 'object') {
                continue;
            }
            const key = `${s.envelopeSuite}\0${s.recipientKeyId || ''}\0${s.timestamp || ''}`;
            if (!seen.has(key)) {
                seen.add(key);
                combined.push({ ...s });
            }
        }
    }
    return combined;
}

/**
 * Deterministic conservative merge for `epochProvenance` across concurrent
 * multi-device drive syncs or anonymous drive imports.
 *
 * Strict lower-assurance precedence:
 *   not-protected > unknown > passphrase-bounded > shared-pq > local-only
 *
 * Accepts either two status strings or record objects (or a mix).
 */
export function mergeEpochProvenance(a, b) {
    const statusA = normalizeEpochProvenanceState(a);
    const statusB = normalizeEpochProvenanceState(b);
    const rankA = EPOCH_PROVENANCE_RANK[statusA];
    const rankB = EPOCH_PROVENANCE_RANK[statusB];
    const winningStatus = rankA >= rankB ? statusA : statusB;

    const aIsObj = Boolean(a && typeof a === 'object');
    const bIsObj = Boolean(b && typeof b === 'object');
    if (!aIsObj && !bIsObj) {
        return winningStatus;
    }

    const seedOriginA = aIsObj ? a.seedOrigin : undefined;
    const seedOriginB = bIsObj ? b.seedOrigin : undefined;
    let seedOrigin = 'local-v4';
    if (seedOriginA === 'legacy' || seedOriginB === 'legacy') {
        seedOrigin = 'legacy';
    } else if (seedOriginA === 'imported-link' || seedOriginB === 'imported-link') {
        seedOrigin = 'imported-link';
    } else if (seedOriginA || seedOriginB) {
        seedOrigin = seedOriginA || seedOriginB;
    }

    const rootStrength = (
        (aIsObj && a.rootStrength === 'passphrase-bounded')
        || (bIsObj && b.rootStrength === 'passphrase-bounded')
        || winningStatus === EPOCH_PROVENANCE_STATES.PASSPHRASE_BOUNDED
    )
        ? 'passphrase-bounded'
        : 'full-256';

    const merged = {
        seedOrigin,
        rootStrength,
        shares: mergeShareLogs(aIsObj ? a.shares : null, bIsObj ? b.shares : null),
        status: winningStatus,
    };
    if (winningStatus === EPOCH_PROVENANCE_STATES.SHARED_PQ) {
        merged.uiNotice = SHARED_PQ_UI_NOTICE;
    }
    return merged;
}

export function inferDriveEntryEpochProvenance(entry, opts = {}) {
    if (!entry || typeof entry !== 'object') {
        return EPOCH_PROVENANCE_STATES.UNKNOWN;
    }
    if (entry.epochProvenance !== undefined && entry.epochProvenance !== null) {
        return entry.epochProvenance;
    }
    const href = entry.href || entry.roHref || '';
    return computeInitialEpochProvenance({
        href,
        isPasswordProtected: Boolean(entry.password || opts.isPasswordProtected),
        migratedFromV2: Boolean(opts.migratedFromV2),
        createdUnderPassphrase: Boolean(opts.createdUnderPassphrase),
        seedOrigin: opts.seedOrigin,
        rootStrength: opts.rootStrength,
        storedInV1Drive: Boolean(opts.storedInV1Drive),
    });
}
