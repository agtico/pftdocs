// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    DEFAULT_MAILBOX_RETENTION_MS, createReplayCache, openMailboxEnvelope, sealMailboxEnvelope, validateReplayAndAge,
} from '../common/pqc-envelope.mjs';
import { base64ToBytes, bytesToBase64, createPqcError } from '../common/pqc-provider.mjs';
import { decodeNostrBundle } from './nostr-identity.mjs';

export const LIVE_PAD_SHARE_KIND = 'cryptpad-live-pad';
export const LIVE_PAD_SHARE_VERSION = 1;
export const LIVE_PAD_SHARE_CONTENT_TYPE = 'application/vnd.postfiat.cryptpad-live-pad+json;version=1';
export const LIVE_PAD_SHARE_MODES = Object.freeze(['edit', 'view']);
export const PRIVATE_SHARE_ENVELOPE_VERSION = 2;
export const CLASSICAL_PRIVATE_SHARE_CONTENT_TYPE = 'application/vnd.postfiat.cryptpad-private-share-envelope+json;version=1';
export const PRIVATE_SHARE_ENVELOPE_CONTENT_TYPE = 'application/vnd.postfiat.cryptpad-private-share-envelope+json;version=2';
export const PRIVATE_SHARE_TRANSPORTS = Object.freeze(['nostr']);
export const PFTL_CONTENT_ENVELOPE_VERSION = 1;

const walletAddressPattern = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;

export const isWalletAddress = (value) =>
    typeof value === 'string' && walletAddressPattern.test(value);

const assertWalletAddress = (value, name) => {
    if (!isWalletAddress(value)) {
        throw new Error(`INVALID_${name.toUpperCase()}_WALLET`);
    }
};

const normalizeMode = (mode) => {
    const normalized = String(mode || 'edit').trim().toLowerCase();
    if (!LIVE_PAD_SHARE_MODES.includes(normalized)) {
        throw new Error('INVALID_LIVE_PAD_SHARE_MODE');
    }
    return normalized;
};

const normalizeHref = (href) => {
    const normalized = String(href || '').trim();
    if (!normalized) { throw new Error('MISSING_LIVE_PAD_HREF'); }
    if (/[\u0000-\u001f]/u.test(normalized)) {
        throw new Error('INVALID_LIVE_PAD_HREF');
    }
    if (!/^(\/|https?:\/\/)/u.test(normalized)) {
        throw new Error('INVALID_LIVE_PAD_HREF');
    }
    return normalized;
};

const normalizeTitle = (title) => {
    const normalized = String(title || '').trim();
    return normalized || 'Untitled document';
};

const normalizeCreatedAt = (createdAt) => {
    const value = createdAt || new Date().toISOString();
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        throw new Error('INVALID_LIVE_PAD_CREATED_AT');
    }
    return date.toISOString();
};

const normalizeTransport = (transport) => {
    const normalized = String(transport || 'nostr').trim().toLowerCase();
    if (!PRIVATE_SHARE_TRANSPORTS.includes(normalized)) {
        throw new Error('INVALID_PRIVATE_SHARE_TRANSPORT');
    }
    return normalized;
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

export const buildLivePadSharePayload = ({
    href,
    title,
    mode,
    ownerWallet,
    sharedByWallet,
    createdAt,
    metadata,
} = {}) => {
    const payload = {
        kind: LIVE_PAD_SHARE_KIND,
        version: LIVE_PAD_SHARE_VERSION,
        href: normalizeHref(href),
        title: normalizeTitle(title),
        mode: normalizeMode(mode),
        createdAt: normalizeCreatedAt(createdAt),
    };

    if (ownerWallet) {
        assertWalletAddress(ownerWallet, 'owner');
        payload.ownerWallet = ownerWallet;
    }
    if (sharedByWallet) {
        assertWalletAddress(sharedByWallet, 'shared_by');
        payload.sharedByWallet = sharedByWallet;
    }
    if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
        payload.metadata = sortObject(metadata);
    }

    return payload;
};

export const serializeLivePadSharePayload = (payload) =>
    stableStringify(buildLivePadSharePayload(payload));

export const parseLivePadSharePayload = (serialized) => {
    const parsed = typeof serialized === 'string' ? JSON.parse(serialized) : serialized;
    if (!parsed || typeof parsed !== 'object') {
        throw new Error('INVALID_LIVE_PAD_SHARE_PAYLOAD');
    }
    if (parsed.kind !== LIVE_PAD_SHARE_KIND || parsed.version !== LIVE_PAD_SHARE_VERSION) {
        throw new Error('UNSUPPORTED_LIVE_PAD_SHARE_PAYLOAD');
    }
    return buildLivePadSharePayload(parsed);
};

const replayCaches = new Map();

export function requireClassicalAcknowledgment(options) {
    if (options.contact?.pinnedPqKeyId || options.pin?.pinnedPqKeyId || options.recipientBundle) {
        throw createPqcError('E_PINNED_PQ_KEY_MISSING');
    }
    if (options.senderPqKeys?.bundleSuite === 2 || options.profile === 'strict-cnsa2' ||
        (options.allowClassicalFallback !== true && options.classicalFallbackAcknowledged !== true)) {
        throw createPqcError('E_CLASSICAL_FALLBACK_NOT_ALLOWED');
    }
}

export function buildPrivateShareEnvelope(payload, options = {}) {
    const transport = normalizeTransport(options.transport);
    if (!options.recipientBundle) {
        requireClassicalAcknowledgment(options);
        return {
            envelopeVersion: 1, envelopeContentType: CLASSICAL_PRIVATE_SHARE_CONTENT_TYPE,
            transport, contentType: LIVE_PAD_SHARE_CONTENT_TYPE,
            plaintext: serializeLivePadSharePayload(payload), createdAt: normalizeCreatedAt(options.createdAt),
        };
    }
    const keys = options.senderPqKeys;
    if (!keys) { throw createPqcError('E_NOSTR_PQ_KEYS_REQUIRED'); }
    const body = buildLivePadSharePayload(payload);
    if (options.senderBinding) { body.senderBinding = options.senderBinding; }
    const sealed = sealMailboxEnvelope({
        recipientBundle: decodeNostrBundle(options.recipientBundle.raw ?? options.recipientBundle),
        senderBundle: decodeNostrBundle(keys.canonicalPublicKeyBundle),
        senderSkMldsa87: keys.skMldsa87, senderSkEd25519: keys.skEd25519,
        envelopeSuite: keys.bundleSuite === 2 ? 2 : undefined,
        msgType: LIVE_PAD_SHARE_KIND, body,
        sentAt: options.sentAt, includeSenderBundle: options.includeSenderBundle ?? true,
    });
    return {
        envelopeVersion: PRIVATE_SHARE_ENVELOPE_VERSION, envelopeContentType: PRIVATE_SHARE_ENVELOPE_CONTENT_TYPE,
        transport, ciphertext: bytesToBase64(sealed.frame),
    };
}

function readEnvelopeHeader(serialized) {
    const record = typeof serialized === 'string' ? JSON.parse(serialized) : serialized;
    if (!record || typeof record !== 'object') { throw new Error('INVALID_PRIVATE_SHARE_ENVELOPE'); }
    const { envelopeVersion, envelopeContentType } = record;
    const transport = normalizeTransport(record.transport);
    if (envelopeVersion === 2 && envelopeContentType === PRIVATE_SHARE_ENVELOPE_CONTENT_TYPE) {
        if (typeof record.ciphertext !== 'string' || !record.ciphertext) {
            throw new Error('INVALID_PRIVATE_SHARE_ENVELOPE');
        }
        return { envelopeVersion, envelopeContentType, transport, ciphertext: record.ciphertext };
    }
    if (envelopeVersion !== 1 || envelopeContentType !== CLASSICAL_PRIVATE_SHARE_CONTENT_TYPE) {
        throw new Error('UNSUPPORTED_PRIVATE_SHARE_ENVELOPE');
    }
    if (record.contentType !== LIVE_PAD_SHARE_CONTENT_TYPE) { throw new Error('UNSUPPORTED_PRIVATE_SHARE_CONTENT_TYPE'); }
    return {
        envelopeVersion, envelopeContentType, transport, contentType: record.contentType,
        plaintext: String(record.plaintext || ''), createdAt: normalizeCreatedAt(record.createdAt),
    };
}

export function parsePrivateShareEnvelope(serialized, options = {}) {
    const envelope = readEnvelopeHeader(serialized);
    if (envelope.envelopeVersion === 1) {
        return { ...envelope, classical: true, payload: parseLivePadSharePayload(envelope.plaintext) };
    }
    const keys = options.recipientPqKeys;
    if (!keys) { throw createPqcError('E_NOSTR_PQ_KEYS_REQUIRED'); }
    const opened = openMailboxEnvelope({
        frame: base64ToBytes(envelope.ciphertext), recipientBundle: decodeNostrBundle(keys.canonicalPublicKeyBundle),
        recipientSkMlkem1024: keys.skMlkem1024, recipientSkX25519: keys.skX25519,
        pinnedSenderBundle: options.pinnedSenderBundle, resolveSenderBundle: options.resolveSenderBundle,
        skipReplayCheck: true,
    });
    if (opened.payload.msgType !== LIVE_PAD_SHARE_KIND) { throw new Error('UNSUPPORTED_PRIVATE_SHARE_CONTENT_TYPE'); }
    decodeNostrBundle(opened.senderBundle.raw);
    const payload = parseLivePadSharePayload(opened.payload.body);
    let replayStore = options.replayStore;
    if (!replayStore) {
        const recipient = options.recipientWalletAddress ?? keys.pqKeyId;
        if (!replayCaches.has(recipient)) { replayCaches.set(recipient, createReplayCache()); }
        replayStore = replayCaches.get(recipient);
    }
    const nowMs = options.nowMs ?? Date.now();
    replayStore.prune?.(nowMs - DEFAULT_MAILBOX_RETENTION_MS);
    const { delayed } = validateReplayAndAge({
        ...opened.payload, replayStore, nowMs, retentionWindowMs: DEFAULT_MAILBOX_RETENTION_MS,
        delayedThresholdMs: 7 * 86400000, maxClockSkewMs: 15 * 60000,
    });
    return {
        ...envelope, classical: false, delayed, senderKeyId: opened.senderKeyId,
        senderBundle: opened.senderBundle, senderBinding: opened.payload.body.senderBinding,
        msgId: opened.payload.msgId, sentAt: opened.payload.sentAt,
        payload,
    };
}

export const serializePrivateShareEnvelope = (envelope) => stableStringify(readEnvelopeHeader(envelope));

export const buildPftlContentEnvelope = (payload) => ({
    envelopeVersion: PFTL_CONTENT_ENVELOPE_VERSION,
    transport: 'pftl',
    contentType: LIVE_PAD_SHARE_CONTENT_TYPE,
    plaintext: serializeLivePadSharePayload(payload),
});
