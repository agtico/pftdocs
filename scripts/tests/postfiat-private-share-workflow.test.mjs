// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';

import { hexToBytes } from '@noble/hashes/utils.js';

import { PRIVATE_SHARE_ENVELOPE_VERSION } from '../../src/postfiat/live-pad-share.mjs';
import { publishNostrEventToRelays } from '../../src/postfiat/nostr-relay-client.mjs';
import { signNostrEvent } from '../../src/postfiat/nostr-private-share.mjs';
import {
    buildNostrInboxDirectoryRecord, deriveNostrPqKeys,
    deriveNostrIdentityFromMnemonic,
    parseNostrInboxDirectoryRecord,
} from '../../src/postfiat/nostr-identity.mjs';
import {
    buildLivePadPrivateShare,
    buildPeerChatMessage,
    buildNostrInboxDirectoryDTag,
    buildOwnNostrInboxDirectory,
    buildSignedNostrInboxDirectoryEvent,
    fetchNostrInboxDirectories,
    fetchAndOpenPeerChatMessages,
    fetchAndOpenLivePadPrivateShares,
    normalizePrivateShareRecipient,
    NOSTR_KIND_POSTFIAT_DIRECTORY,
    openPeerChatMessage,
    openLivePadPrivateShare,
    parseNostrInboxDirectoryEvent,
    publishPeerChatMessage,
    publishOwnNostrInboxDirectory,
    publishLivePadPrivateShare,
    resolvePrivateShareRecipient,
    selectPrivateShareRelays,
} from '../../src/postfiat/private-share-workflow.mjs';

const SENDER_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';
const RECIPIENT_MNEMONIC = 'legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title';
const ORIGIN = 'https://docs.postfiat.example';

const makeRecipientDirectory = async (relays = ['wss://recipient-relay.example']) => {
    const built = await buildSignedNostrInboxDirectoryEvent({
        mnemonic: RECIPIENT_MNEMONIC,
        origin: ORIGIN,
        relayUrls: relays,
        createdAt: '2026-04-30T00:00:00.000Z',
    });
    return built.directory;
};

const createFakeWebSocket = ({ giftWrap, event, events } = {}) => {
    const relayEvents = events || [giftWrap, event].filter(Boolean);
    const sockets = [];
    class FakeWebSocket {
        constructor(url) {
            this.url = url;
            this.sent = [];
            this.closed = false;
            sockets.push(this);
            setTimeout(() => this.onopen && this.onopen(), 0);
        }
        send(message) {
            this.sent.push(message);
            const parsed = JSON.parse(message);
            if (parsed[0] === 'EVENT') {
                setTimeout(() => this.onmessage && this.onmessage({
                    data: JSON.stringify(['OK', parsed[1].id, true, '']),
                }), 0);
            }
            if (parsed[0] === 'REQ') {
                setTimeout(() => {
                    relayEvents.forEach((relayEvent) => {
                        this.onmessage && this.onmessage({
                            data: JSON.stringify(['EVENT', parsed[1], relayEvent]),
                        });
                    });
                    this.onmessage && this.onmessage({
                        data: JSON.stringify(['EOSE', parsed[1]]),
                    });
                }, 0);
            }
        }
        close() {
            this.closed = true;
        }
    }
    return { FakeWebSocket, sockets };
};

test('publishes and resolves wallet Nostr inbox directory events', async () => {
    const builtDirectory = await buildSignedNostrInboxDirectoryEvent({
        mnemonic: RECIPIENT_MNEMONIC,
        relayUrls: ['wss://directory-relay.example/'],
        origin: ORIGIN,
        createdAt: '2026-04-30T00:00:00.000Z',
        eventCreatedAt: 1777564800,
    });

    assert.equal(builtDirectory.directory.walletAddress, 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV');
    assert.equal(
        builtDirectory.event.tags[0][1],
        buildNostrInboxDirectoryDTag('rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV')
    );
    assert.deepEqual(parseNostrInboxDirectoryEvent(builtDirectory.event).directory, builtDirectory.directory);

    const { FakeWebSocket, sockets } = createFakeWebSocket({ event: builtDirectory.event });
    const fetched = await fetchNostrInboxDirectories({
        walletAddress: 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV',
        relayUrls: ['wss://directory-relay.example/'],
        WebSocketImpl: FakeWebSocket,
        timeoutMs: 100,
    });

    assert.equal(fetched.directories.length, 1);
    assert.deepEqual(fetched.directories[0].directory, builtDirectory.directory);
    assert.deepEqual(JSON.parse(sockets[0].sent[0])[2], {
        kinds: [30078],
        '#d': [buildNostrInboxDirectoryDTag('rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV')],
        limit: 10,
    });

    const resolved = await resolvePrivateShareRecipient(
        'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV',
        {
            relayUrls: ['wss://directory-relay.example/'],
            WebSocketImpl: FakeWebSocket,
            timeoutMs: 100,
        }
    );
    assert.deepEqual(resolved, builtDirectory.directory);
});

test('builds a wallet-proven inbox directory when createdAt is omitted', async () => {
    const builtDirectory = await buildSignedNostrInboxDirectoryEvent({
        mnemonic: RECIPIENT_MNEMONIC,
        relayUrls: ['wss://directory-relay.example/'],
        origin: ORIGIN,
        eventCreatedAt: 1777564800,
    });

    assert.doesNotThrow(() => parseNostrInboxDirectoryEvent(builtDirectory.event));
    assert.equal(
        builtDirectory.directory.walletProof.message.includes(
            `"createdAt":"${builtDirectory.directory.createdAt}"`
        ),
        true
    );
});

test('rejects forged wallet directory events without wallet proof', async () => {
    const attacker = await deriveNostrIdentityFromMnemonic(SENDER_MNEMONIC, {
        origin: ORIGIN,
    });
    const forgedDirectory = buildNostrInboxDirectoryRecord({
        walletAddress: 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV',
        publicKeyHex: attacker.publicKeyHex,
        relays: ['wss://attacker-relay.example'],
        createdAt: '2026-04-30T00:00:00.000Z',
    });

    assert.throws(() => parseNostrInboxDirectoryRecord(forgedDirectory), /INVALID_NOSTR_DIRECTORY_WALLET_PROOF/);

    const forgedEvent = signNostrEvent({
        kind: NOSTR_KIND_POSTFIAT_DIRECTORY,
        created_at: 1777564800,
        tags: [
            ['d', buildNostrInboxDirectoryDTag(forgedDirectory.walletAddress)],
        ],
        content: JSON.stringify(forgedDirectory),
    }, attacker.privateKeyHex);
    const { FakeWebSocket } = createFakeWebSocket({ event: forgedEvent });

    await assert.rejects(resolvePrivateShareRecipient(forgedDirectory.walletAddress, {
        relayUrls: ['wss://directory-relay.example/'],
        WebSocketImpl: FakeWebSocket,
        timeoutMs: 100,
    }), /POSTFIAT_RECIPIENT_DIRECTORY_INVALID/);
});

test('publishes own wallet directory to relays', async () => {
    const { FakeWebSocket } = createFakeWebSocket();
    const published = await publishOwnNostrInboxDirectory({
        mnemonic: RECIPIENT_MNEMONIC,
        relayUrls: ['wss://directory-relay.example/'],
        origin: ORIGIN,
        createdAt: '2026-04-30T00:00:00.000Z',
        eventCreatedAt: 1777564800,
        WebSocketImpl: FakeWebSocket,
        timeoutMs: 100,
    });

    assert.equal(published.publishResults[0].accepted, true);
    assert.equal(published.directory.walletAddress, 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV');
});

test('selects recipient relays before instance relay fallbacks', async () => {
    const directory = await makeRecipientDirectory(['wss://recipient.example/']);
    assert.deepEqual(selectPrivateShareRelays({
        recipientDirectory: directory,
        postFiatConfig: {
            nostr: {
                privateRelays: ['wss://private.example'],
                relays: ['wss://public.example'],
            },
        },
    }), ['wss://recipient.example']);

    assert.deepEqual(selectPrivateShareRelays({
        recipientDirectory: { ...directory, relays: [] },
        postFiatConfig: {
            nostr: {
                privateRelays: ['wss://private.example'],
                relays: ['wss://public.example'],
            },
        },
    }), ['wss://private.example']);
});

test('accepts pubkey-only private share recipients with configured relay fallback', async () => {
    const identity = await deriveNostrIdentityFromMnemonic(RECIPIENT_MNEMONIC, {
        origin: ORIGIN,
    });
    const recipient = normalizePrivateShareRecipient(identity.publicKeyHex);

    assert.deepEqual(recipient, {
        publicKeyHex: identity.publicKeyHex,
        relays: [],
    });

    const built = await buildLivePadPrivateShare({
        allowClassicalFallback: true,
        senderMnemonic: SENDER_MNEMONIC,
        recipientDirectory: {
            publicKeyHex: identity.publicKeyHex,
            relays: [],
        },
        postFiatConfig: {
            nostr: {
                privateRelays: ['wss://instance-relay.example/', 'wss://backup-relay.example'],
            },
        },
        origin: ORIGIN,
        href: '/pad/#/2/pad/edit/example/',
        title: 'Relay fallback share',
        mode: 'view',
    });

    assert.equal(built.recipient.publicKeyHex, identity.publicKeyHex);
    assert.equal(built.recipient.walletAddress, undefined);
    assert.deepEqual(built.relays, ['wss://instance-relay.example', 'wss://backup-relay.example']);
});

test('accepts wallet plus pubkey peer chat recipients without a signed directory record', async () => {
    const identity = await deriveNostrIdentityFromMnemonic(RECIPIENT_MNEMONIC, {
        origin: ORIGIN,
    });
    const recipient = normalizePrivateShareRecipient({
        walletAddress: 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV',
        publicKeyHex: identity.publicKeyHex,
        relays: ['wss://recipient.example/'],
    });

    assert.deepEqual(recipient, {
        walletAddress: 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV',
        publicKeyHex: identity.publicKeyHex,
        relays: ['wss://recipient.example'],
    });

    const built = await buildPeerChatMessage({
        senderMnemonic: SENDER_MNEMONIC,
        recipientDirectory: recipient,
        origin: ORIGIN,
        text: 'reply smoke',
        postFiatConfig: {
            nostr: {
                privateRelays: ['wss://fallback.example'],
            },
        },
    });

    assert.equal(built.recipient.walletAddress, 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV');
    assert.equal(built.recipient.publicKeyHex, identity.publicKeyHex);
    assert.deepEqual(built.relays, ['wss://recipient.example']);
});

test('builds an own inbox directory from the current wallet mnemonic', async () => {
    const directory = await buildOwnNostrInboxDirectory({
        mnemonic: RECIPIENT_MNEMONIC,
        postFiatConfig: {
            nostr: {
                privateRelays: ['wss://private.example'],
            },
        },
        origin: ORIGIN,
        createdAt: '2026-04-30T00:00:00.000Z',
    });

    assert.equal(directory.kind, 'postfiat-nostr-inbox');
    assert.equal(directory.walletAddress, 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV');
    assert.deepEqual(directory.relays, ['wss://private.example']);
    assert.equal(directory.origin, ORIGIN);
    assert.equal(directory.walletProof.version, 1);
    assert.deepEqual(parseNostrInboxDirectoryRecord(directory), directory);
});

test('builds and opens a live-pad private share from PFT wallet mnemonics', async () => {
    const directory = await makeRecipientDirectory();
    const built = await buildLivePadPrivateShare({
        allowClassicalFallback: true,
        senderMnemonic: SENDER_MNEMONIC,
        recipientDirectory: directory,
        origin: ORIGIN,
        href: '/pad/#/2/pad/edit/example/',
        title: 'Strategy note',
        mode: 'edit',
        createdAt: '2026-04-30T00:00:00.000Z',
        currentTime: 1777564800,
        rumorCreatedAt: 1777564800,
        sealCreatedAt: 1777564700,
        wrapCreatedAt: 1777564600,
        sealNonce: hexToBytes('77'.repeat(32)),
        wrapNonce: hexToBytes('88'.repeat(32)),
        wrapperPrivateKeyHex: '0000000000000000000000000000000000000000000000000000000000000003',
    });

    assert.equal(built.sender.walletAddress, 'rKxpJQ6hLWYbo7p1oo7WHjrcrRFv1TUQeC');
    assert.equal(built.recipient.walletAddress, 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV');
    assert.deepEqual(built.relays, ['wss://recipient-relay.example']);
    assert.equal(built.payload.sharedByWallet, 'rKxpJQ6hLWYbo7p1oo7WHjrcrRFv1TUQeC');

    const opened = await openLivePadPrivateShare({
        recipientMnemonic: RECIPIENT_MNEMONIC,
        giftWrap: built.giftWrap,
        origin: ORIGIN,
    });

    assert.equal(opened.recipient.walletAddress, 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV');
    assert.equal(opened.payload.href, '/pad/#/2/pad/edit/example/');
    assert.equal(opened.payload.title, 'Strategy note');
});

test('builds a private share by resolving a wallet address through directory relays', async () => {
    const builtDirectory = await buildSignedNostrInboxDirectoryEvent({
        mnemonic: RECIPIENT_MNEMONIC,
        relayUrls: ['wss://directory-relay.example/'],
        origin: ORIGIN,
        createdAt: '2026-04-30T00:00:00.000Z',
        eventCreatedAt: 1777564800,
    });
    const { FakeWebSocket } = createFakeWebSocket({ event: builtDirectory.event });

    const built = await buildLivePadPrivateShare({
        allowClassicalFallback: true,
        senderMnemonic: SENDER_MNEMONIC,
        recipientDirectory: 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV',
        directoryRelays: ['wss://directory-relay.example/'],
        origin: ORIGIN,
        href: '/pad/#/2/pad/edit/example/',
        title: 'Wallet address share',
        mode: 'edit',
        currentTime: 1777564800,
        rumorCreatedAt: 1777564800,
        sealCreatedAt: 1777564700,
        wrapCreatedAt: 1777564600,
        sealNonce: hexToBytes('bb'.repeat(32)),
        wrapNonce: hexToBytes('cc'.repeat(32)),
        wrapperPrivateKeyHex: '0000000000000000000000000000000000000000000000000000000000000003',
        WebSocketImpl: FakeWebSocket,
        timeoutMs: 100,
    });

    assert.equal(built.recipient.walletAddress, 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV');
    assert.equal(built.recipient.publicKeyHex, builtDirectory.directory.publicKeyHex);
    assert.equal(built.payload.title, 'Wallet address share');
});

test('builds and opens peer chat messages without treating them as document shares', async () => {
    const directory = await makeRecipientDirectory();
    const built = await buildPeerChatMessage({
        senderMnemonic: SENDER_MNEMONIC,
        recipientDirectory: directory,
        origin: ORIGIN,
        text: 'hello over nostr',
        payment: {
            amount: '12.5',
            currency: 'PFT',
            txHash: 'ABC123',
            destination: directory.walletAddress,
        },
        createdAt: '2026-05-03T00:00:00.000Z',
        currentTime: 1777766400,
        rumorCreatedAt: 1777766300,
        sealCreatedAt: 1777766200,
        wrapCreatedAt: 1777766100,
        sealNonce: hexToBytes('11'.repeat(32)),
        wrapNonce: hexToBytes('22'.repeat(32)),
        wrapperPrivateKeyHex: '0000000000000000000000000000000000000000000000000000000000000003',
    });

    const opened = await openPeerChatMessage({
        recipientMnemonic: RECIPIENT_MNEMONIC,
        giftWrap: built.giftWrap,
        origin: ORIGIN,
    });

    assert.equal(opened.payload.text, 'hello over nostr');
    assert.equal(opened.payload.fromWallet, 'rKxpJQ6hLWYbo7p1oo7WHjrcrRFv1TUQeC');
    assert.equal(opened.payload.payment.currency, 'PFT');
    await assert.rejects(openLivePadPrivateShare({
        recipientMnemonic: RECIPIENT_MNEMONIC,
        giftWrap: built.giftWrap,
        origin: ORIGIN,
    }), /NOT_PRIVATE_SHARE_MESSAGE/);
});

test('publishes and fetches live-pad private shares through relay helpers', async () => {
    const directory = await makeRecipientDirectory();
    const { FakeWebSocket: PublisherSocket, sockets: publishSockets } = createFakeWebSocket();
    const published = await publishLivePadPrivateShare({
        allowClassicalFallback: true,
        senderMnemonic: SENDER_MNEMONIC,
        recipientDirectory: directory,
        origin: ORIGIN,
        href: '/pad/#/2/pad/edit/example/',
        mode: 'view',
        createdAt: '2026-04-30T00:00:00.000Z',
        currentTime: 1777564800,
        rumorCreatedAt: 1777564800,
        sealCreatedAt: 1777564700,
        wrapCreatedAt: 1777564600,
        sealNonce: hexToBytes('99'.repeat(32)),
        wrapNonce: hexToBytes('aa'.repeat(32)),
        wrapperPrivateKeyHex: '0000000000000000000000000000000000000000000000000000000000000003',
        WebSocketImpl: PublisherSocket,
        timeoutMs: 100,
    });

    assert.equal(published.publishResults[0].accepted, true);
    assert.equal(JSON.parse(publishSockets[0].sent[0])[0], 'EVENT');

    const { FakeWebSocket: FetchSocket } = createFakeWebSocket({
        giftWrap: published.giftWrap,
    });
    const inbox = await fetchAndOpenLivePadPrivateShares({
        recipientMnemonic: RECIPIENT_MNEMONIC,
        relayUrls: published.relays,
        origin: ORIGIN,
        WebSocketImpl: FetchSocket,
        timeoutMs: 100,
    });

    assert.equal(inbox.shares.length, 1);
    assert.equal(inbox.failures.length, 0);
    assert.equal(inbox.shares[0].payload.mode, 'view');
    assert.equal(inbox.shares[0].payload.href, '/pad/#/2/pad/edit/example/');
});

test('publishes and fetches peer chat messages through relay helpers', async () => {
    const directory = await makeRecipientDirectory();
    const { FakeWebSocket: PublisherSocket } = createFakeWebSocket();
    const published = await publishPeerChatMessage({
        senderMnemonic: SENDER_MNEMONIC,
        recipientDirectory: directory,
        origin: ORIGIN,
        text: 'relay delivered chat',
        currentTime: 1777766400,
        rumorCreatedAt: 1777766300,
        sealCreatedAt: 1777766200,
        wrapCreatedAt: 1777766100,
        sealNonce: hexToBytes('33'.repeat(32)),
        wrapNonce: hexToBytes('44'.repeat(32)),
        wrapperPrivateKeyHex: '0000000000000000000000000000000000000000000000000000000000000003',
        WebSocketImpl: PublisherSocket,
        timeoutMs: 100,
    });
    const liveShare = await buildLivePadPrivateShare({
        allowClassicalFallback: true,
        senderMnemonic: SENDER_MNEMONIC,
        recipientDirectory: directory,
        origin: ORIGIN,
        href: '/pad/#/2/pad/edit/example/',
        mode: 'view',
        sealNonce: hexToBytes('55'.repeat(32)),
        wrapNonce: hexToBytes('66'.repeat(32)),
        wrapperPrivateKeyHex: '0000000000000000000000000000000000000000000000000000000000000003',
    });
    const { FakeWebSocket: FetchSocket } = createFakeWebSocket({
        events: [published.giftWrap, liveShare.giftWrap],
    });

    const inbox = await fetchAndOpenPeerChatMessages({
        recipientMnemonic: RECIPIENT_MNEMONIC,
        relayUrls: published.relays,
        origin: ORIGIN,
        WebSocketImpl: FetchSocket,
        timeoutMs: 100,
    });
    const shares = await fetchAndOpenLivePadPrivateShares({
        recipientMnemonic: RECIPIENT_MNEMONIC,
        relayUrls: published.relays,
        origin: ORIGIN,
        WebSocketImpl: FetchSocket,
        timeoutMs: 100,
    });

    assert.equal(inbox.messages.length, 1);
    assert.equal(inbox.failures.length, 0);
    assert.equal(inbox.messages[0].payload.text, 'relay delivered chat');
    assert.equal(shares.shares.length, 1);
    assert.equal(shares.failures.length, 0);
});

const pqKeys = (epoch, root) => deriveNostrPqKeys({
    nostrSigRoot: new Uint8Array(32).fill(root), nostrKemRoot: new Uint8Array(32).fill(root + epoch),
    kemEpoch: epoch,
});

test('relay lookup prefers v2, pins by wallet, catches up and rejects missing, classical and substituted records', async () => {
    const pinStore = new Map();
    const relayUrls = ['wss://directory.example'];
    const publish = (keys) => publishOwnNostrInboxDirectory({
        mnemonic: RECIPIENT_MNEMONIC, origin: ORIGIN, relayUrls, pqKeys: keys,
        WebSocketImpl: createFakeWebSocket().FakeWebSocket,
    });
    const classical = await publish();
    const first = await publish(pqKeys(1, 10));
    const wallet = first.directory.walletAddress;
    const lookup = (...events) => resolvePrivateShareRecipient(wallet, {
        relayUrls, pinStore, WebSocketImpl: createFakeWebSocket({ events }).FakeWebSocket,
        allowClassicalFallback: true,
    });
    assert.equal(first.event.kind, 30078);
    assert.deepEqual(first.event.tags[0], ['d', 'postfiat-nostr-inbox']);
    assert.ok(first.publishResults[0].accepted);
    assert.equal((await lookup(classical.event, first.event)).version, 2);
    assert.equal(pinStore.get(wallet).pinnedPqKeyId, first.directory.pqKeyId);
    const latest = await publish(pqKeys(5, 10));
    const stranger = await publish(pqKeys(6, 11));
    await lookup(latest.event);
    assert.equal(pinStore.get(wallet).pinnedKemEpoch, 5);
    await assert.rejects(lookup(stranger.event), { code: 'E_PINNED_PQ_KEY_MISMATCH' });
    await assert.rejects(lookup(first.event), { code: 'E_PINNED_PQ_KEY_MISMATCH' });
    await assert.rejects(lookup(classical.event), { code: 'E_PINNED_PQ_KEY_MISSING' });
    await assert.rejects(lookup(), { code: 'E_PINNED_PQ_KEY_MISSING' });
    await assert.rejects(resolvePrivateShareRecipient(null, { contact: pinStore.get(wallet), pinStore }), { code: 'E_PINNED_PQ_KEY_MISSING' });
    assert.equal(pinStore.get(wallet).pinnedPqKeyId, latest.directory.pqKeyId);
});

test('a never-upgraded contact requires a per-share acknowledgment, and a PQ pin overrides that acknowledgment', async () => {
    const directory = await makeRecipientDirectory();
    const pinStore = new Map();
    const options = {
        senderMnemonic: SENDER_MNEMONIC, recipientDirectory: directory, origin: ORIGIN,
        href: '/pad/#/2/pad/view/legacy/', pinStore,
    };
    await assert.rejects(buildLivePadPrivateShare(options), { code: 'E_CLASSICAL_FALLBACK_NOT_ALLOWED' });
    const share = await buildLivePadPrivateShare({ ...options, classicalFallbackAcknowledged: true });
    assert.ok((await openLivePadPrivateShare({
        origin: ORIGIN, recipientMnemonic: RECIPIENT_MNEMONIC, giftWrap: share.giftWrap,
    })).classical);
    await assert.rejects(buildLivePadPrivateShare({ ...options, allowClassicalFallback: true, profile: 'strict-cnsa2' }),
        { code: 'E_CLASSICAL_FALLBACK_NOT_ALLOWED' });
    const upgraded = await buildOwnNostrInboxDirectory({
        mnemonic: RECIPIENT_MNEMONIC, origin: ORIGIN, pqKeys: pqKeys(1, 10),
    });
    await resolvePrivateShareRecipient(upgraded, { pinStore });
    await assert.rejects(buildLivePadPrivateShare({ ...options, allowClassicalFallback: true }), { code: 'E_PINNED_PQ_KEY_MISSING' });
});

test('offline first contact pins the wallet-bound sender and atomically accepts one concurrent delivery', async () => {
    const pinStore = new Map();
    const recipientPqKeys = pqKeys(2, 30);
    const senderPqKeys = pqKeys(1, 40);
    const recipientDirectory = await buildOwnNostrInboxDirectory({
        mnemonic: RECIPIENT_MNEMONIC, pqKeys: recipientPqKeys, origin: ORIGIN,
    });
    const send = {
        senderMnemonic: SENDER_MNEMONIC, origin: ORIGIN, recipientDirectory,
        senderPqKeys, pinStore, href: '/pad/#/4h/pad/view/link/',
    };
    const first = await buildLivePadPrivateShare(send);
    const open = (giftWrap) => openLivePadPrivateShare({
        recipientMnemonic: RECIPIENT_MNEMONIC, recipientPqKeys, origin: ORIGIN, giftWrap, pinStore,
    });
    const deliveries = await Promise.allSettled([open(first.giftWrap), open(first.giftWrap)]);
    assert.equal(deliveries.filter(d => d.status === 'fulfilled').length, 1);
    assert.equal(deliveries.find(d => d.status === 'rejected').reason.code, 'E_REPLAY');
    assert.equal(pinStore.get(first.sender.walletAddress).pinnedPqKeyId, senderPqKeys.pqKeyId);
    const replaced = await buildLivePadPrivateShare({ ...send, senderPqKeys: pqKeys(2, 70) });
    await assert.rejects(open(replaced.giftWrap), { code: 'E_PINNED_PQ_KEY_MISMATCH' });
    assert.equal(pinStore.get(first.sender.walletAddress).pinnedPqKeyId, senderPqKeys.pqKeyId);
});

test('publishes a 40 KB PQ gift wrap and reads a reference-only follow-up through the same inbox', async () => {
    const senderPqKeys = pqKeys(1, 40);
    const recipientPqKeys = pqKeys(1, 30);
    const directory = await buildOwnNostrInboxDirectory({
        mnemonic: RECIPIENT_MNEMONIC, origin: ORIGIN, pqKeys: recipientPqKeys,
        fallbackRelays: ['wss://recipient.example'],
    });
    const options = {
        senderMnemonic: SENDER_MNEMONIC, recipientDirectory: directory, senderPqKeys,
        origin: ORIGIN, href: '/pad/#/4h/pad/view/secret/', title: 'Confidential title',
        pinStore: new Map(), WebSocketImpl: createFakeWebSocket().FakeWebSocket, wrapperPrivateKeyHex: '3'.repeat(64),
    };
    const first = await publishLivePadPrivateShare(options);
    assert.ok(first.publishResults[0].accepted);
    // NIP-44 uses padding buckets. Pad an optional signed outer tag to
    // exercise the precise relay EVENT boundary without modifying ciphertext.
    const event = { ...first.giftWrap, tags: [...first.giftWrap.tags, ['padding', '']] };
    const wireBytes = () => Buffer.byteLength(JSON.stringify(['EVENT', event]));
    event.tags.at(-1)[1] = 'x'.repeat(40 * 1024 - wireBytes());
    const exactWrap = signNostrEvent(event, options.wrapperPrivateKeyHex);
    const { FakeWebSocket: Relay, sockets } = createFakeWebSocket();
    await publishNostrEventToRelays({ event: exactWrap, relayUrls: first.relays, WebSocketImpl: Relay });
    assert.equal(Buffer.byteLength(sockets[0].sent[0]), 40 * 1024);
    assert.equal(first.giftWrap.kind, 1059);
    assert.ok(!JSON.stringify(first.rumor).includes('Confidential title'));
    assert.ok(!first.rumor.content.includes(options.href));
    const envelope = JSON.parse(first.rumor.content);
    assert.equal(envelope.envelopeVersion, PRIVATE_SHARE_ENVELOPE_VERSION);
    assert.equal(envelope.envelopeContentType, 'application/vnd.postfiat.cryptpad-private-share-envelope+json;version=2');
    const next = await publishLivePadPrivateShare({ ...options, includeSenderBundle: false });
    assert.ok(next.rumor.content.length < first.rumor.content.length);
    const inbox = await fetchAndOpenLivePadPrivateShares({
        recipientMnemonic: RECIPIENT_MNEMONIC, origin: ORIGIN, recipientPqKeys, relayUrls: first.relays,
        WebSocketImpl: createFakeWebSocket({ events: [exactWrap, next.giftWrap] }).FakeWebSocket,
    });
    assert.deepEqual(inbox.failures, []);
    assert.equal(inbox.shares.length, 2);
    assert.equal(inbox.shares[0].payload.href, options.href);
    assert.equal(inbox.shares[1].envelope.senderKeyId, senderPqKeys.pqKeyId);
});
