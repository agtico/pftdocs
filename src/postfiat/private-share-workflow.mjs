// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createPqcError, bytesToBase64, bytesToBase64Url, sha384, utf8ToBytes } from '../common/pqc-provider.mjs';
import { createReplayCache, DEFAULT_MAILBOX_RETENTION_MS } from '../common/pqc-envelope.mjs';
import {
    buildLivePadSharePayload, requireClassicalAcknowledgment,
} from './live-pad-share.mjs';
import {
    advanceNostrDirectoryPin, buildNostrInboxDirectoryV2, decodeNostrBundle,
    nostrSigningFingerprint, NOSTR_INBOX_DIRECTORY_KIND, signNostrWalletBinding, verifyNostrSenderBootstrap,
    buildNostrInboxDirectoryRecord,
    buildNostrInboxDirectoryWalletProof,
    deriveNostrIdentityFromMnemonic,
    isWalletAddress,
    normalizeNostrPublicKeyHex,
    normalizeNostrRelayList,
    parseNostrInboxDirectoryRecord,
    serializeNostrInboxDirectoryRecord,
} from './nostr-identity.mjs';
import {
    buildPrivateShareGiftWrap,
    buildNostrPrivateDirectMessageGiftWrap,
    signNostrEvent,
    unwrapNostrPrivateDirectMessageGiftWrap,
    openPrivateShareRumor,
    verifyNostrEvent,
} from './nostr-private-share.mjs';
import {
    fetchNostrEventsFromRelays,
    fetchGiftWrapsFromRelays,
    publishNostrEventToRelays,
} from './nostr-relay-client.mjs';

export { deriveNostrPqKeys, buildNostrRotationCertificate } from './nostr-identity.mjs';

export const NOSTR_KIND_POSTFIAT_DIRECTORY = 30078;
export const POSTFIAT_NOSTR_DIRECTORY_D_TAG_PREFIX = 'postfiat:cryptpad:nostr-inbox:v1';
export const POSTFIAT_NOSTR_DIRECTORY_TAG = 'cryptpad-nostr-inbox';
export const POSTFIAT_NOSTR_DIRECTORY_TAG_VERSION = '1';
export const POSTFIAT_NOSTR_CHAT_TAG = 'pft-chat';
export const POSTFIAT_NOSTR_CHAT_TAG_VERSION = '1';
export const POSTFIAT_NOSTR_CHAT_CONTENT_TYPE =
    'application/vnd.postfiat.nostr-chat+json;version=1';
export const POSTFIAT_NOSTR_CHAT_PAYLOAD_KIND = 'postfiat-peer-chat-message';

const nowSeconds = () => Math.floor(Date.now() / 1000);

const getTagValues = (event, name) =>
    (event?.tags || []).filter((tag) => tag[0] === name).map((tag) => tag[1]);

export const buildNostrInboxDirectoryDTag = (walletAddress) => {
    if (!isWalletAddress(walletAddress)) {
        throw new Error('INVALID_WALLET_ADDRESS');
    }
    return `${POSTFIAT_NOSTR_DIRECTORY_D_TAG_PREFIX}:${walletAddress}`;
};

const selectDirectoryRelays = ({ relayUrls, postFiatConfig, fallbackRelays } = {}) => {
    const nostrConfig = postFiatConfig?.nostr || postFiatConfig || {};
    const configured = relayUrls?.length ? relayUrls :
        nostrConfig.privateRelays?.length ? nostrConfig.privateRelays : nostrConfig.relays;
    return normalizeNostrRelayList(configured?.length ? configured : fallbackRelays);
};

export const normalizePrivateShareRecipient = (record) => {
    const parsed = typeof record === 'string' ? (() => {
        const text = record.trim();
        if (text.startsWith('{')) {
            return JSON.parse(text);
        }
        if (isWalletAddress(text)) {
            return { walletAddress: text };
        }
        return { publicKeyHex: text };
    })() : record;
    if (parsed?.kind || parsed?.version !== undefined) {
        return parseNostrInboxDirectoryRecord(parsed);
    }
    if (parsed?.walletAddress && (parsed.publicKeyHex || parsed.pubkey)) {
        if (!isWalletAddress(parsed.walletAddress)) {
            throw new Error('INVALID_WALLET_ADDRESS');
        }
        return {
            ...(parsed.pinnedPqKeyId ? parsed : {}),
            walletAddress: parsed.walletAddress,
            publicKeyHex: normalizeNostrPublicKeyHex(parsed.publicKeyHex || parsed.pubkey),
            relays: normalizeNostrRelayList(parsed.relays || []),
        };
    }
    if (parsed?.walletAddress && isWalletAddress(parsed.walletAddress)) {
        return { walletAddress: parsed.walletAddress };
    }
    return {
        publicKeyHex: normalizeNostrPublicKeyHex(parsed?.publicKeyHex || parsed?.pubkey),
        relays: normalizeNostrRelayList(parsed?.relays || []),
    };
};

export const buildNostrInboxDirectoryFilter = ({ walletAddress, limit } = {}) => ({
    kinds: [NOSTR_KIND_POSTFIAT_DIRECTORY],
    '#d': [buildNostrInboxDirectoryDTag(walletAddress)],
    limit: Number.isInteger(limit) && limit > 0 ? limit : 10,
});

export const parseNostrInboxDirectoryEvent = (event, options = {}) => {
    if (!event || event.kind !== NOSTR_KIND_POSTFIAT_DIRECTORY ||
            !verifyNostrEvent(event)) {
        throw new Error('INVALID_POSTFIAT_NOSTR_DIRECTORY_EVENT');
    }
    const directory = parseNostrInboxDirectoryRecord(event.content, options);
    if (event.pubkey !== (directory.nostrPubkey ?? directory.publicKeyHex)) {
        throw new Error('POSTFIAT_NOSTR_DIRECTORY_PUBKEY_MISMATCH');
    }
    const expectedTag = directory.version === 2 ? NOSTR_INBOX_DIRECTORY_KIND : buildNostrInboxDirectoryDTag(directory.walletAddress);
    if (getTagValues(event, 'd')[0] !== expectedTag) {
        throw new Error('POSTFIAT_NOSTR_DIRECTORY_WALLET_MISMATCH');
    }
    return {
        event,
        directory,
    };
};

function buildOwnDirectoryRecord({ mnemonic, identity, relays, createdAt, origin, pqKeys, ...rotation }) {
    if (pqKeys) {
        return buildNostrInboxDirectoryV2({
            mnemonic, walletAddress: identity.walletAddress, nostrPubkey: identity.publicKeyHex,
            pqKeys, relays, createdAt, ...rotation,
        });
    }
    const directoryBase = buildNostrInboxDirectoryRecord({
        walletAddress: identity.walletAddress,
        publicKeyHex: identity.publicKeyHex,
        relays,
        createdAt,
        origin,
    });
    return buildNostrInboxDirectoryRecord({
        ...directoryBase,
        walletProof: buildNostrInboxDirectoryWalletProof({
            mnemonic,
            ...directoryBase,
        }),
    });
}

export const buildSignedNostrInboxDirectoryEvent = async ({
    mnemonic,
    postFiatConfig,
    fallbackRelays,
    relayUrls,
    origin,
    createdAt,
    eventCreatedAt,
    ...pqOptions
} = {}) => {
    const identity = await deriveNostrIdentityFromMnemonic(mnemonic, { origin });
    const relays = selectDirectoryRelays({
        relayUrls,
        postFiatConfig,
        fallbackRelays,
    });
    const directory = buildOwnDirectoryRecord({ mnemonic, identity, relays, createdAt, origin, ...pqOptions });
    const event = signNostrEvent({
        kind: NOSTR_KIND_POSTFIAT_DIRECTORY,
        created_at: eventCreatedAt || nowSeconds(),
        tags: [
            ['d', directory.version === 2 ? NOSTR_INBOX_DIRECTORY_KIND : buildNostrInboxDirectoryDTag(directory.walletAddress)],
            ...(directory.version === 2 ? [['w', directory.walletAddress]] : [['wallet', directory.walletAddress]]),
            ['postfiat', POSTFIAT_NOSTR_DIRECTORY_TAG, String(directory.version)],
        ],
        content: serializeNostrInboxDirectoryRecord(directory),
    }, identity.privateKeyHex);
    return {
        identity: {
            walletAddress: identity.walletAddress,
            publicKeyHex: identity.publicKeyHex,
        },
        directory,
        event,
        relays,
    };
};

export const publishOwnNostrInboxDirectory = async (options = {}) => {
    const built = await buildSignedNostrInboxDirectoryEvent(options);
    const publishResults = await publishNostrEventToRelays({
        relayUrls: built.relays,
        event: built.event,
        WebSocketImpl: options.WebSocketImpl,
        timeoutMs: options.timeoutMs,
    });
    return {
        ...built,
        publishResults,
    };
};

export const fetchNostrInboxDirectories = async ({
    walletAddress,
    relayUrls,
    postFiatConfig,
    fallbackRelays,
    WebSocketImpl,
    timeoutMs,
    limit,
    pin,
} = {}) => {
    const relays = selectDirectoryRelays({
        relayUrls,
        postFiatConfig,
        fallbackRelays,
    });
    const fetched = await fetchNostrEventsFromRelays({
        relayUrls: relays,
        filters: [
            buildNostrInboxDirectoryFilter({ walletAddress, limit }),
            { kinds: [NOSTR_KIND_POSTFIAT_DIRECTORY], '#d': [NOSTR_INBOX_DIRECTORY_KIND], '#w': [walletAddress], limit: limit || 10 },
        ],
        WebSocketImpl,
        timeoutMs,
    });
    const directories = [];
    const failures = [];
    fetched.events.forEach((event) => {
        try {
            const parsed = parseNostrInboxDirectoryEvent(event, { pin });
            if (parsed.directory.walletAddress === walletAddress) { directories.push(parsed); }
        } catch (err) {
            failures.push({
                eventId: event?.id,
                error: err.message || String(err),
            });
        }
    });
    directories.sort((a, b) => b.directory.version - a.directory.version ||
        (b.directory.kemEpoch ?? 0) - (a.directory.kemEpoch ?? 0) || b.event.created_at - a.event.created_at);
    return {
        walletAddress,
        relays,
        fetched,
        directories,
        failures,
    };
};

// Both pin comparison and replay insertion must be atomic across browser tabs.
const memoryRecords = new Map();
let database;
function openLocalRecords() {
    if (!database) {
        database = new Promise((resolve, reject) => {
            const request = indexedDB.open('postfiat-nostr-private-share-v2', 1);
            request.onupgradeneeded = () => {
                request.result.createObjectStore('records').createIndex('expiry', 'expiresAt');
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        }).catch((err) => { database = undefined; throw err; });
    }
    return database;
}

// update() runs synchronously against one snapshot. All changes become
// visible together, or none do if verification, storage or the transaction fails.
async function localRecords(keys, update, pruneBefore) {
    if (!globalThis.indexedDB) {
        const values = keys.map(key => memoryRecords.get(key));
        if (!update) { return values; }
        const next = update(values);
        keys.forEach((key, i) => {
            if (next[i] !== values[i]) { memoryRecords.set(key, next[i]); }
        });
        if (pruneBefore !== undefined) {
            for (const [key, value] of memoryRecords) {
                if (value.expiresAt < pruneBefore) { memoryRecords.delete(key); }
            }
        }
        return next;
    }
    const db = await openLocalRecords();
    return new Promise((resolve, reject) => {
        const tx = db.transaction('records', update ? 'readwrite' : 'readonly');
        const records = tx.objectStore('records');
        let result;
        let cause;
        const reads = keys.map(key => records.get(key));
        // IndexedDB serves requests in queue order within the transaction.
        reads.at(-1).onsuccess = () => {
            try {
                const values = reads.map(read => read.result);
                result = update ? update(values) : values;
                keys.forEach((key, i) => {
                    if (result[i] !== values[i]) { records.put(result[i], key); }
                });
                if (pruneBefore !== undefined) {
                    const expired = records.index('expiry').openKeyCursor(IDBKeyRange.upperBound(pruneBefore, true));
                    expired.onsuccess = () => {
                        if (!expired.result) { return; }
                        records.delete(expired.result.primaryKey);
                        expired.result.continue();
                    };
                }
            } catch (err) { cause = err; tx.abort(); }
        };
        tx.onabort = () => reject(cause ?? tx.error);
        tx.oncomplete = () => resolve(result);
    });
}

async function contactPinRecord(wallet, update, store) {
    if (store) {
        const previous = store.get(wallet);
        if (!update) { return previous; }
        const next = update(previous);
        if (next !== previous) { store.set(wallet, next); }
        return next;
    }
    const [pin] = await localRecords([wallet], update && (([previous]) => [update(previous)]));
    return pin;
}

export function pinNostrInboxDirectory(directory, contactPin, store) {
    return contactPinRecord(directory.walletAddress, (current) => {
        if (contactPin && current && current.pinnedPqKeyId !== contactPin.pinnedPqKeyId &&
            !current.verifiedHistory.some(entry => entry.pqKeyId === contactPin.pinnedPqKeyId)) {
            advanceNostrDirectoryPin(contactPin, directory);
        }
        return advanceNostrDirectoryPin(current ?? contactPin, directory);
    }, store);
}

export const resolvePrivateShareRecipient = async (record, options = {}) => {
    // A saved contact is a hint for lookup. A verified directory is the authority.
    const input = typeof record === 'string' ? record.trim() : record;
    const hint = typeof input === 'string' && input.startsWith('{') ? JSON.parse(input) : input;
    const contact = options.contact ?? (hint?.pinnedPqKeyId && !hint.version ? hint : undefined);
    const wallet = contact?.walletAddress ?? hint?.walletAddress ?? (isWalletAddress(hint) ? hint : undefined);
    const storedPin = wallet && await contactPinRecord(wallet, undefined, options.pinStore);
    const contactPin = contact?.pinnedPqKeyId ? contact : undefined;
    const pin = storedPin ?? contactPin;
    if (pin && (!hint || hint.version === 1 || (typeof hint === 'object' && !hint.walletAddress))) {
        throw createPqcError('E_PINNED_PQ_KEY_MISSING');
    }
    let directory = hint?.version === 2 ? hint : normalizePrivateShareRecipient(hint);
    if (wallet && directory.walletAddress !== wallet) { throw createPqcError('E_PINNED_PQ_KEY_MISMATCH'); }
    const direct = directory.publicKeyHex && !directory.version ? directory : undefined;
    const lookupRelays = selectDirectoryRelays({
        ...options, relayUrls: options.directoryRelays ?? options.relayUrls,
        fallbackRelays: options.fallbackRelays ?? directory.relays,
    });
    const needsLookup = wallet && !directory.version &&
        (!direct || pin || (options.discoverDirectory && lookupRelays.length));
    if (needsLookup) {
        if (pin && !lookupRelays.length) { throw createPqcError('E_PINNED_PQ_KEY_MISSING'); }
        const resolved = await fetchNostrInboxDirectories({
            ...options, walletAddress: wallet, relayUrls: lookupRelays,
            limit: options.directoryLimit, pin,
        });
        directory = resolved.directories[0]?.directory;
        if (!directory && !pin && !resolved.failures.length) { directory = direct; }
        if (directory?.version !== 2 && resolved.failures.some((f) => f.error === 'E_PINNED_PQ_KEY_MISMATCH')) {
            throw createPqcError('E_PINNED_PQ_KEY_MISMATCH');
        }
        if (!directory && !pin) {
            throw new Error(resolved.failures.length ? 'POSTFIAT_RECIPIENT_DIRECTORY_INVALID' : 'POSTFIAT_RECIPIENT_DIRECTORY_NOT_FOUND');
        }
    }
    if (directory?.version === 2) {
        await pinNostrInboxDirectory(directory, contactPin, options.pinStore);
    } else if (pin || (wallet && await contactPinRecord(wallet, undefined, options.pinStore))) {
        throw createPqcError('E_PINNED_PQ_KEY_MISSING');
    }
    return directory;
};

export const selectPrivateShareRelays = ({
    recipientDirectory,
    postFiatConfig,
    fallbackRelays,
} = {}) => {
    const recipientRelays = recipientDirectory?.relays || [];
    if (recipientRelays.length) {
        return normalizeNostrRelayList(recipientRelays);
    }
    const nostrConfig = postFiatConfig?.nostr || postFiatConfig || {};
    const configured = nostrConfig.privateRelays?.length ?
        nostrConfig.privateRelays : nostrConfig.relays;
    return normalizeNostrRelayList(configured?.length ? configured : fallbackRelays);
};

const normalizeChatText = (text) => {
    const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!normalized) {
        throw new Error('MISSING_POSTFIAT_CHAT_TEXT');
    }
    if (normalized.length > 8000) {
        throw new Error('POSTFIAT_CHAT_TEXT_TOO_LONG');
    }
    return normalized;
};

export const buildPeerChatMessagePayload = ({
    text,
    fromWallet,
    toWallet,
    createdAt,
    payment,
} = {}) => {
    const payload = {
        version: 1,
        kind: POSTFIAT_NOSTR_CHAT_PAYLOAD_KIND,
        text: normalizeChatText(text),
        fromWallet: fromWallet || null,
        toWallet: toWallet || null,
        createdAt: createdAt || new Date().toISOString(),
    };
    if (payment && typeof payment === 'object') {
        payload.payment = {
            currency: String(payment.currency || 'PFT'),
            amount: String(payment.amount || ''),
            txHash: payment.txHash ? String(payment.txHash) : null,
            destination: payment.destination ? String(payment.destination) : null,
        };
    }
    return payload;
};

const hasPeerChatTag = (rumor) => (rumor?.tags || []).some((tag) =>
    tag[0] === 'postfiat' &&
    tag[1] === POSTFIAT_NOSTR_CHAT_TAG &&
    tag[2] === POSTFIAT_NOSTR_CHAT_TAG_VERSION
);

const parsePeerChatPayload = (rumor) => {
    if (!hasPeerChatTag(rumor)) {
        throw new Error('NOT_POSTFIAT_CHAT_MESSAGE');
    }
    const payload = JSON.parse(String(rumor.content || '{}'));
    if (!payload || payload.kind !== POSTFIAT_NOSTR_CHAT_PAYLOAD_KIND ||
            payload.version !== 1) {
        throw new Error('INVALID_POSTFIAT_CHAT_PAYLOAD');
    }
    return buildPeerChatMessagePayload(payload);
};

export const buildPeerChatMessage = async ({
    senderMnemonic,
    recipientDirectory,
    postFiatConfig,
    fallbackRelays,
    origin,
    text,
    payment,
    createdAt,
    currentTime,
    rumorCreatedAt,
    sealCreatedAt,
    wrapCreatedAt,
    sealNonce,
    wrapNonce,
    wrapperPrivateKeyHex,
    directoryRelays,
    directoryLimit,
    WebSocketImpl,
    timeoutMs,
} = {}) => {
    const senderIdentity = await deriveNostrIdentityFromMnemonic(senderMnemonic, { origin });
    const directory = await resolvePrivateShareRecipient(recipientDirectory, {
        relayUrls: directoryRelays,
        postFiatConfig,
        fallbackRelays,
        WebSocketImpl,
        timeoutMs,
        directoryLimit,
    });
    const relays = selectPrivateShareRelays({
        recipientDirectory: directory,
        postFiatConfig,
        fallbackRelays,
    });
    const payload = buildPeerChatMessagePayload({
        text,
        fromWallet: senderIdentity.walletAddress,
        toWallet: directory.walletAddress || null,
        payment,
        createdAt,
    });
    const wrapped = buildNostrPrivateDirectMessageGiftWrap({
        senderPrivateKeyHex: senderIdentity.privateKeyHex,
        recipientPublicKeyHex: directory.nostrPubkey ?? directory.publicKeyHex,
        recipientRelay: relays[0],
        tags: [
            ['postfiat', POSTFIAT_NOSTR_CHAT_TAG, POSTFIAT_NOSTR_CHAT_TAG_VERSION],
            ['content-type', POSTFIAT_NOSTR_CHAT_CONTENT_TYPE],
            ['wallet', senderIdentity.walletAddress],
        ],
        content: JSON.stringify(payload),
        currentTime,
        rumorCreatedAt,
        sealCreatedAt,
        wrapCreatedAt,
        sealNonce,
        wrapNonce,
        wrapperPrivateKeyHex,
    });

    return {
        sender: {
            walletAddress: senderIdentity.walletAddress,
            publicKeyHex: senderIdentity.publicKeyHex,
        },
        recipient: directory,
        payload,
        ...wrapped,
        relays,
    };
};

export const buildLivePadPrivateShare = async ({
    senderMnemonic,
    recipientDirectory,
    postFiatConfig,
    fallbackRelays,
    origin,
    href,
    title,
    mode,
    ownerWallet,
    createdAt,
    metadata,
    currentTime,
    rumorCreatedAt,
    sealCreatedAt,
    wrapCreatedAt,
    sealNonce,
    wrapNonce,
    wrapperPrivateKeyHex,
    directoryRelays,
    directoryLimit,
    WebSocketImpl,
    timeoutMs,
    ...shareOptions
} = {}) => {
    const senderIdentity = await deriveNostrIdentityFromMnemonic(senderMnemonic, { origin });
    const directory = await resolvePrivateShareRecipient(recipientDirectory, {
        ...shareOptions, relayUrls: directoryRelays, discoverDirectory: true,
        postFiatConfig,
        fallbackRelays,
        WebSocketImpl,
        timeoutMs,
        directoryLimit,
    });
    if (directory.version !== 2) { requireClassicalAcknowledgment(shareOptions); }
    const relays = selectPrivateShareRelays({
        recipientDirectory: directory,
        postFiatConfig,
        fallbackRelays,
    });
    const payload = buildLivePadSharePayload({
        href,
        title,
        mode,
        ownerWallet,
        sharedByWallet: senderIdentity.walletAddress,
        createdAt,
        metadata,
    });
    const senderKeys = shareOptions.senderPqKeys;
    const senderBinding = directory.version === 2 && senderKeys && shareOptions.includeSenderBundle !== false ? {
        kemEpoch: senderKeys.kemEpoch,
        walletProof: signNostrWalletBinding(senderMnemonic, {
            walletAddress: senderIdentity.walletAddress, nostrPubkey: senderIdentity.publicKeyHex, pqKeyId: senderKeys.pqKeyId,
        }),
    } : undefined;
    const wrapped = buildPrivateShareGiftWrap({
        senderBinding, senderPqKeys: shareOptions.senderPqKeys, recipientBundle: directory.canonicalPublicKeyBundle,
        includeSenderBundle: shareOptions.includeSenderBundle, sentAt: shareOptions.sentAt,
        allowClassicalFallback: shareOptions.allowClassicalFallback,
        classicalFallbackAcknowledged: shareOptions.classicalFallbackAcknowledged,
        senderPrivateKeyHex: senderIdentity.privateKeyHex,
        recipientPublicKeyHex: directory.nostrPubkey ?? directory.publicKeyHex,
        recipientRelay: relays[0],
        payload,
        subject: title || payload.title,
        currentTime,
        rumorCreatedAt,
        sealCreatedAt,
        wrapCreatedAt,
        sealNonce,
        wrapNonce,
        wrapperPrivateKeyHex,
    });

    return {
        sender: {
            walletAddress: senderIdentity.walletAddress,
            publicKeyHex: senderIdentity.publicKeyHex,
        },
        recipient: directory,
        payload,
        ...wrapped,
        relays,
    };
};

export const buildOwnNostrInboxDirectory = async ({
    mnemonic,
    postFiatConfig,
    fallbackRelays,
    origin,
    createdAt,
    ...pqOptions
} = {}) => {
    const identity = await deriveNostrIdentityFromMnemonic(mnemonic, { origin });
    const relays = selectPrivateShareRelays({
        recipientDirectory: { relays: [] },
        postFiatConfig,
        fallbackRelays,
    });
    return buildOwnDirectoryRecord({ mnemonic, identity, relays, createdAt, origin, ...pqOptions });
};

export const publishLivePadPrivateShare = async (options = {}) => {
    const built = await buildLivePadPrivateShare(options);
    const publishResults = await publishNostrEventToRelays({
        relayUrls: built.relays,
        event: built.giftWrap,
        WebSocketImpl: options.WebSocketImpl,
        timeoutMs: options.timeoutMs,
    });
    return {
        ...built,
        publishResults,
    };
};

export const publishPeerChatMessage = async (options = {}) => {
    const built = await buildPeerChatMessage(options);
    const publishResults = await publishNostrEventToRelays({
        relayUrls: built.relays,
        event: built.giftWrap,
        WebSocketImpl: options.WebSocketImpl,
        timeoutMs: options.timeoutMs,
    });
    return {
        ...built,
        publishResults,
    };
};

async function openShareForIdentity(identity, giftWrap, options) {
    const transport = unwrapNostrPrivateDirectMessageGiftWrap({
        giftWrap, recipientPrivateKeyHex: identity.privateKeyHex,
    });
    const senderSlot = 'sender:' + identity.publicKeyHex + ':' + transport.senderPublicKeyHex;
    const [known] = await localRecords([senderSlot]);
    const contact = options.contact;
    const pinnedSenderBundle = options.pinnedSenderBundle ?? (contact?.pinnedBundle && decodeNostrBundle(contact.pinnedBundle));
    const opened = openPrivateShareRumor(transport, {
        ...options, pinnedSenderBundle, recipientWalletAddress: identity.walletAddress,
        resolveSenderBundle: options.resolveSenderBundle ?? ((_id, embedded) =>
            embedded ?? (known && decodeNostrBundle(known.bundle))),
        // Commit the durable replay marker only after authenticating the sender.
        replayStore: createReplayCache(),
    });
    const { envelope } = opened;
    if (envelope.classical) { return opened; }
    const wallet = envelope.payload.sharedByWallet;
    if (contact?.walletAddress && contact.walletAddress !== wallet) { throw createPqcError('E_PINNED_PQ_KEY_MISMATCH'); }
    const bootstrap = verifyNostrSenderBootstrap(envelope, transport.senderPublicKeyHex);
    const fingerprint = nostrSigningFingerprint(envelope.senderBundle);
    const replayKey = 'replay:' + bytesToBase64Url(sha384(utf8ToBytes(JSON.stringify([
        identity.walletAddress, envelope.senderKeyId, envelope.msgId,
    ]))));
    const now = options.nowMs ?? Date.now();
    const keys = [replayKey, senderSlot];
    if (wallet) { keys.push(wallet); }
    const next = await localRecords(keys, ([replay, sender, walletPin]) => {
        const suppliedPin = options.pinStore?.get(wallet);
        const pin = walletPin ?? suppliedPin;
        if ((suppliedPin && suppliedPin.pinnedSigningKeyFingerprint !== fingerprint) ||
            (pin && pin.pinnedSigningKeyFingerprint !== fingerprint) ||
            (sender && sender.fingerprint !== fingerprint && (!pin || sender.wallet !== wallet))) {
            throw createPqcError('E_PINNED_PQ_KEY_MISMATCH');
        }
        if (replay && replay.expiresAt >= now) { throw createPqcError('E_REPLAY'); }
        const senderRecord = sender?.keyId === envelope.senderKeyId ? sender : {
            keyId: envelope.senderKeyId, bundle: bytesToBase64(envelope.senderBundle.raw), fingerprint, wallet,
        };
        const marker = { expiresAt: Date.parse(envelope.sentAt) + DEFAULT_MAILBOX_RETENTION_MS };
        return [marker, senderRecord, pin ?? bootstrap];
    }, now);
    if (wallet && options.pinStore && next[2]) { options.pinStore.set(wallet, next[2]); }
    return opened;
}

export const openLivePadPrivateShare = async ({
    recipientMnemonic,
    giftWrap,
    origin,
    ...options
} = {}) => {
    const recipientIdentity = await deriveNostrIdentityFromMnemonic(recipientMnemonic, { origin });
    const opened = await openShareForIdentity(recipientIdentity, giftWrap, options);
    return {
        recipient: {
            walletAddress: recipientIdentity.walletAddress,
            publicKeyHex: recipientIdentity.publicKeyHex,
        },
        ...opened,
        payload: opened.envelope.payload,
    };
};

export const openPeerChatMessage = async ({
    recipientMnemonic,
    giftWrap,
    origin,
} = {}) => {
    const recipientIdentity = await deriveNostrIdentityFromMnemonic(recipientMnemonic, { origin });
    const opened = unwrapNostrPrivateDirectMessageGiftWrap({
        giftWrap,
        recipientPrivateKeyHex: recipientIdentity.privateKeyHex,
    });
    return {
        recipient: {
            walletAddress: recipientIdentity.walletAddress,
            publicKeyHex: recipientIdentity.publicKeyHex,
        },
        ...opened,
        payload: parsePeerChatPayload(opened.rumor),
    };
};

export const fetchAndOpenLivePadPrivateShares = async ({
    recipientMnemonic,
    relayUrls,
    postFiatConfig,
    fallbackRelays,
    origin,
    WebSocketImpl,
    since,
    until,
    limit,
    timeoutMs,
    ...options
} = {}) => {
    const recipientIdentity = await deriveNostrIdentityFromMnemonic(recipientMnemonic, { origin });
    const relays = normalizeNostrRelayList(
        relayUrls?.length ? relayUrls :
            postFiatConfig?.nostr?.privateRelays?.length ? postFiatConfig.nostr.privateRelays :
                postFiatConfig?.nostr?.relays?.length ? postFiatConfig.nostr.relays :
                    fallbackRelays
    );
    const inbox = await fetchGiftWrapsFromRelays({
        relayUrls: relays,
        recipientPublicKeyHex: recipientIdentity.publicKeyHex,
        WebSocketImpl,
        since,
        until,
        limit,
        timeoutMs,
    });
    const shares = [];
    const failures = [];
    for (const giftWrap of inbox.events) {
        try {
            const opened = await openShareForIdentity(recipientIdentity, giftWrap, options);
            shares.push({
                ...opened,
                payload: opened.envelope.payload,
            });
        } catch (err) {
            if (err?.message === 'NOT_PRIVATE_SHARE_MESSAGE') {
                continue;
            }
            failures.push({
                eventId: giftWrap?.id,
                error: err.message || String(err),
            });
        }
    }
    return {
        recipient: {
            walletAddress: recipientIdentity.walletAddress,
            publicKeyHex: recipientIdentity.publicKeyHex,
        },
        relays,
        inbox,
        shares,
        failures,
    };
};

export const fetchAndOpenPeerChatMessages = async ({
    recipientMnemonic,
    relayUrls,
    postFiatConfig,
    fallbackRelays,
    origin,
    WebSocketImpl,
    since,
    until,
    limit,
    timeoutMs,
} = {}) => {
    const recipientIdentity = await deriveNostrIdentityFromMnemonic(recipientMnemonic, { origin });
    const relays = normalizeNostrRelayList(
        relayUrls?.length ? relayUrls :
            postFiatConfig?.nostr?.privateRelays?.length ? postFiatConfig.nostr.privateRelays :
                postFiatConfig?.nostr?.relays?.length ? postFiatConfig.nostr.relays :
                    fallbackRelays
    );
    const inbox = await fetchGiftWrapsFromRelays({
        relayUrls: relays,
        recipientPublicKeyHex: recipientIdentity.publicKeyHex,
        WebSocketImpl,
        since,
        until,
        limit,
        timeoutMs,
    });
    const messages = [];
    const failures = [];
    inbox.events.forEach((giftWrap) => {
        try {
            const opened = unwrapNostrPrivateDirectMessageGiftWrap({
                giftWrap,
                recipientPrivateKeyHex: recipientIdentity.privateKeyHex,
            });
            messages.push({
                ...opened,
                payload: parsePeerChatPayload(opened.rumor),
            });
        } catch (err) {
            if (err?.message === 'NOT_POSTFIAT_CHAT_MESSAGE' ||
                    err?.message === 'NOT_PRIVATE_SHARE_MESSAGE') {
                return;
            }
            failures.push({
                eventId: giftWrap?.id,
                error: err.message || String(err),
            });
        }
    });
    messages.sort((a, b) => {
        const aTime = Date.parse(a.payload?.createdAt || '') || a.rumor?.created_at || 0;
        const bTime = Date.parse(b.payload?.createdAt || '') || b.rumor?.created_at || 0;
        return aTime - bTime;
    });
    return {
        recipient: {
            walletAddress: recipientIdentity.walletAddress,
            publicKeyHex: recipientIdentity.publicKeyHex,
        },
        relays,
        inbox,
        messages,
        failures,
    };
};
