// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
    bytesToHex,
} from '../../src/common/pqc-provider.mjs';

import * as PqcMailboxDrive from '../../src/common/pqc-mailbox-drive.mjs';

const {
    DEFAULT_MAILBOX_RETENTION_MS,
    EPOCH_PROVENANCE_STATES,
    INTERNAL_MAILBOX_DELAYED_THRESHOLD_MS,
    MAILBOX_HYBRID_OVERHEAD_BYTES,
    MAILBOX_MAX_CLOCK_SKEW_MS,
    MAILBOX_STRICT_OVERHEAD_BYTES,
    MAX_ROTATION_CHAIN_LENGTH,
    PQC_CHAT_WIRE_PREFIX,
    PQC_MAILBOX_WIRE_PREFIX,
    PQ_CHAT_INIT_MSG_TYPE,
    SHARED_PQ_UI_NOTICE,
    SUITE_IDS,
    acceptPqChatInvitation,
    buildKeyRotationCertificate,
    buildKeyRotationChain,
    computeChatMessageId,
    computeInitialEpochProvenance,
    createAccountIdentityKeypair,
    createContactPinStore,
    createEpochProvenanceRecord,
    createPersistentReplayStore,
    createPqChatEncryptor,
    createPqChatInvitation,
    isPqcChatFrame,
    isPqcMailboxWireFrame,
    mergeEpochProvenance,
    openInternalMailboxMessage,
    sealInternalMailboxMessage,
    transitionEpochProvenance,
} = PqcMailboxDrive;

const require = createRequire(import.meta.url);
const Crypto = require('chainpad-crypto');
const Nacl = require('tweetnacl/nacl-fast');
const Util = require('../../src/common/common-util.js');
const Mailbox = require('../../src/worker/modules/mailbox.js');
const Messenger = require('../../src/worker/modules/messenger.js');
const Support = require('../../src/worker/modules/support.js');
const MergeDrive = require('../../src/worker/components/merge-drive.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

// Wire the universal ESM runtime into worker modules (mirrors browser PostFiatPqc bridge)
Mailbox.setPqcRuntime(PqcMailboxDrive);
Messenger.setPqcRuntime(PqcMailboxDrive);
Support.setPqcRuntime(PqcMailboxDrive);
MergeDrive.setPqcRuntime(PqcMailboxDrive);

function makeClassicalCurveKeypair() {
    const kp = Nacl.box.keyPair();
    return {
        curvePublic: Util.encodeBase64(kp.publicKey),
        curvePrivate: Util.encodeBase64(kp.secretKey),
    };
}

// ---------------------------------------------------------------------------
// 1. §4.3.2 Internal Mailbox Envelopes: Exact Overhead & First-Contact Bundle
// ---------------------------------------------------------------------------

test('§4.3.2 internal mailbox: exact 6,329 B hybrid / 6,233 B strict steady-state overhead & first-contact senderBundle', () => {
    const aliceHybrid = createAccountIdentityKeypair({ bundleSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1, kemEpoch: 1 });
    const bobHybrid = createAccountIdentityKeypair({ bundleSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1, kemEpoch: 1 });

    // Steady-state hybrid (pinned contact, no embedded senderBundle)
    const steadyHybrid = sealInternalMailboxMessage({
        recipientBundle: bobHybrid.bundle,
        senderKeys: aliceHybrid,
        msgType: 'SHARE_PAD',
        body: { href: '/4h/pad/edit/test', title: 'Roadmap' },
        includeSenderBundle: false,
    });

    assert.equal(steadyHybrid.envelopeSuite, SUITE_IDS.PQC_HYBRID_CNSA2_V1);
    assert.equal(steadyHybrid.framingOverheadBytes, MAILBOX_HYBRID_OVERHEAD_BYTES);
    assert.equal(steadyHybrid.framingOverheadBytes, 6329);
    assert.equal(steadyHybrid.payload.senderPubKeyBundle, undefined);
    assert.equal(isPqcMailboxWireFrame(steadyHybrid.wireString), true);
    assert.ok(steadyHybrid.wireString.startsWith(PQC_MAILBOX_WIRE_PREFIX));

    const openedHybrid = openInternalMailboxMessage({
        wireString: steadyHybrid.wireString,
        recipientKeys: bobHybrid,
        pinnedSenderBundle: aliceHybrid.bundle,
    });
    assert.equal(openedHybrid.msgType, 'SHARE_PAD');
    assert.deepEqual(openedHybrid.body, { href: '/4h/pad/edit/test', title: 'Roadmap' });
    assert.equal(openedHybrid.senderKeyId, aliceHybrid.keyId);
    assert.equal(openedHybrid.delayed, false);

    // Steady-state strict-cnsa2 (0x02)
    const aliceStrict = createAccountIdentityKeypair({ bundleSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1, kemEpoch: 1 });
    const bobStrict = createAccountIdentityKeypair({ bundleSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1, kemEpoch: 1 });

    const steadyStrict = sealInternalMailboxMessage({
        recipientBundle: bobStrict.bundle,
        senderKeys: aliceStrict,
        msgType: 'SHARE_PAD',
        body: { href: '/4s/pad/edit/strict-test' },
        includeSenderBundle: false,
    });

    assert.equal(steadyStrict.envelopeSuite, SUITE_IDS.PQC_STRICT_CNSA2_V1);
    assert.equal(steadyStrict.framingOverheadBytes, MAILBOX_STRICT_OVERHEAD_BYTES);
    assert.equal(steadyStrict.framingOverheadBytes, 6233);

    const openedStrict = openInternalMailboxMessage({
        frame: steadyStrict.frame,
        recipientKeys: bobStrict,
        pinnedSenderBundle: aliceStrict.bundle,
    });
    assert.equal(openedStrict.envelopeSuite, SUITE_IDS.PQC_STRICT_CNSA2_V1);
    assert.equal(openedStrict.senderKeyId, aliceStrict.keyId);
    assert.equal(openedStrict.body.href, '/4s/pad/edit/strict-test');

    // Cross-profile anti-downgrade (§1.2 rule 3): strict recipient rejects 0x01 hybrid sender
    assert.throws(() => {
        sealInternalMailboxMessage({
            recipientBundle: bobStrict.bundle,
            senderKeys: aliceHybrid,
            msgType: 'SHARE_PAD',
            body: { href: '/4s/pad/edit/x' },
        });
    }, (err) => err && err.code === 'E_SUITE_NOT_ALLOWED');

    // First-contact message embedding senderPubKeyBundle + automatic TOFU pin
    const firstContact = sealInternalMailboxMessage({
        recipientBundle: bobHybrid.bundle,
        senderKeys: aliceHybrid,
        msgType: 'FRIEND_REQUEST',
        body: { displayName: 'Alice' },
        includeSenderBundle: true,
    });
    assert.equal(typeof firstContact.payload.senderPubKeyBundle, 'string');
    assert.equal(firstContact.payload.senderPubKeyBundle, aliceHybrid.bundleBase64);
    assert.equal(firstContact.framingOverheadBytes, MAILBOX_HYBRID_OVERHEAD_BYTES);

    const bobPins = createContactPinStore();
    const openedFirst = openInternalMailboxMessage({
        wireString: firstContact.wireString,
        recipientKeys: bobHybrid,
        contactPinStore: bobPins,
        contactId: 'alice@path-c',
    });
    assert.equal(openedFirst.senderKeyId, aliceHybrid.keyId);
    assert.equal(bobPins.hasPin('alice@path-c'), true);
    assert.equal(bobPins.getPin('alice@path-c').pinnedKeyId, aliceHybrid.keyId);
});

// ---------------------------------------------------------------------------
// 2. §4.3.2 Replay Rejection (E_REPLAY), Clock Skew (E_CLOCK_SKEW), Delayed (> 7d)
// ---------------------------------------------------------------------------

test('§4.3.2 replay protection (365d persistent), clock skew > 15m (E_CLOCK_SKEW), expiration, and > 7d delayed tagging', () => {
    const alice = createAccountIdentityKeypair();
    const bob = createAccountIdentityKeypair();
    const nowMs = Date.parse('2026-12-02T22:00:00.000Z');
    const replayStore = createPersistentReplayStore();

    // Normal recent message (2 hours old) -> accepted, delayed: false
    const recentSentAt = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
    const recentMsg = sealInternalMailboxMessage({
        recipientBundle: bob.bundle,
        senderKeys: alice,
        msgType: 'NOTIFY',
        body: { seq: 1 },
        sentAt: recentSentAt,
        includeSenderBundle: true,
    });

    const firstOpen = openInternalMailboxMessage({
        frame: recentMsg.frame,
        recipientKeys: bob,
        replayStore,
        nowMs,
    });
    assert.equal(firstOpen.delayed, false);
    assert.equal(replayStore.size, 1);

    // Duplicate delivery -> E_REPLAY
    assert.throws(() => {
        openInternalMailboxMessage({
            frame: recentMsg.frame,
            recipientKeys: bob,
            replayStore,
            nowMs,
        });
    }, (err) => err && err.code === 'E_REPLAY');

    // Persisted replay store survives exportState -> importState (encrypted drive restart)
    const serializedReplay = JSON.parse(JSON.stringify(replayStore.exportState()));
    const restoredReplay = createPersistentReplayStore({ initialEntries: serializedReplay });
    assert.equal(restoredReplay.size, 1);
    assert.throws(() => {
        openInternalMailboxMessage({
            frame: recentMsg.frame,
            recipientKeys: bob,
            replayStore: restoredReplay,
            nowMs,
        });
    }, (err) => err && err.code === 'E_REPLAY');

    // Future clock skew > 15 min (+16 min) -> E_CLOCK_SKEW
    const futureSkew16m = new Date(nowMs + 16 * 60 * 1000).toISOString();
    const futureMsg = sealInternalMailboxMessage({
        recipientBundle: bob.bundle,
        senderKeys: alice,
        msgType: 'NOTIFY',
        body: { seq: 2 },
        sentAt: futureSkew16m,
        includeSenderBundle: true,
    });
    assert.throws(() => {
        openInternalMailboxMessage({
            frame: futureMsg.frame,
            recipientKeys: bob,
            replayStore: restoredReplay,
            nowMs,
        });
    }, (err) => err && err.code === 'E_CLOCK_SKEW');

    // Future clock skew just over spec 10 min (+11 min) -> also E_CLOCK_SKEW
    assert.equal(MAILBOX_MAX_CLOCK_SKEW_MS, 10 * 60 * 1000);
    const futureMsg11m = sealInternalMailboxMessage({
        recipientBundle: bob.bundle,
        senderKeys: alice,
        msgType: 'NOTIFY',
        body: { seq: 3 },
        sentAt: new Date(nowMs + 11 * 60 * 1000).toISOString(),
        includeSenderBundle: true,
    });
    assert.throws(() => {
        openInternalMailboxMessage({
            frame: futureMsg11m.frame,
            recipientKeys: bob,
            replayStore: restoredReplay,
            nowMs,
        });
    }, (err) => err && err.code === 'E_CLOCK_SKEW');

    // Message > 7 days old (8 days old) -> accepted (NOT dropped) and tagged delayed: true
    assert.equal(INTERNAL_MAILBOX_DELAYED_THRESHOLD_MS, 7 * 24 * 60 * 60 * 1000);
    const eightDaysOld = new Date(nowMs - 8 * 24 * 60 * 60 * 1000).toISOString();
    const delayedMsg = sealInternalMailboxMessage({
        recipientBundle: bob.bundle,
        senderKeys: alice,
        msgType: 'NOTIFY',
        body: { seq: 4, note: 'offline delivery' },
        sentAt: eightDaysOld,
        includeSenderBundle: true,
    });
    const openedDelayed = openInternalMailboxMessage({
        frame: delayedMsg.frame,
        recipientKeys: bob,
        replayStore: restoredReplay,
        nowMs,
    });
    assert.equal(openedDelayed.delayed, true);
    assert.equal(openedDelayed.body.note, 'offline delivery');

    // Message older than 365 days -> E_MESSAGE_EXPIRED
    const expiredSentAt = new Date(nowMs - (DEFAULT_MAILBOX_RETENTION_MS + 60 * 1000)).toISOString();
    const expiredMsg = sealInternalMailboxMessage({
        recipientBundle: bob.bundle,
        senderKeys: alice,
        msgType: 'NOTIFY',
        body: { seq: 5 },
        sentAt: expiredSentAt,
        includeSenderBundle: true,
    });
    assert.throws(() => {
        openInternalMailboxMessage({
            frame: expiredMsg.frame,
            recipientKeys: bob,
            replayStore: restoredReplay,
            nowMs,
        });
    }, (err) => err && err.code === 'E_MESSAGE_EXPIRED');

    // Prune removes entries older than 365 days
    restoredReplay.add('old-sender', 'old-msg', nowMs - DEFAULT_MAILBOX_RETENTION_MS - 1000);
    assert.equal(restoredReplay.has('old-sender', 'old-msg'), true);
    const prunedCount = restoredReplay.prune(nowMs);
    assert.equal(prunedCount, 1);
    assert.equal(restoredReplay.has('old-sender', 'old-msg'), false);
    assert.equal(restoredReplay.has(alice.keyId, delayedMsg.payload.msgId), true);
});

// ---------------------------------------------------------------------------
// 3. §5.2.3 Path C Non-Wallet Contact TOFU Pinning, O(1) Catch-Up, Chain (Max 8), Anti-Downgrade
// ---------------------------------------------------------------------------

test('§5.2.3 Path C contact pinning: TOFU, O(1) multi-epoch KEM catch-up, rotation chain (8 OK vs 9 rejected), anti-downgrade', () => {
    const pinStore = createContactPinStore({ clientSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1 });

    // Alice epoch 1
    const aliceE1 = createAccountIdentityKeypair({ kemEpoch: 1 });
    const pinRes = pinStore.pinContact({ contactId: 'alice-path-c', bundle: aliceE1.bundle, kemEpoch: 1 });
    assert.equal(pinRes.action, 'pinned');
    assert.equal(pinRes.pin.pinnedKeyId, aliceE1.keyId);
    assert.equal(pinRes.pin.pinnedSigningKeyFingerprint, aliceE1.signingFingerprint);
    assert.equal(pinRes.pin.pinnedKemEpoch, 1);
    assert.ok(pinRes.pin.safetyFingerprint.includes('-'));

    // Unauthenticated replacement throws E_PINNED_PQ_KEY_MISMATCH
    const mallory = createAccountIdentityKeypair({ kemEpoch: 2 });
    assert.throws(() => {
        pinStore.pinContact({ contactId: 'alice-path-c', bundle: mallory.bundle, kemEpoch: 2 });
    }, (err) => err && err.code === 'E_PINNED_PQ_KEY_MISMATCH');

    // O(1) multi-epoch KEM catch-up: jump directly from epoch 1 -> epoch 12 under unchanged signing key
    const aliceE12 = createAccountIdentityKeypair({
        kemEpoch: 12,
        existingSigningKeys: {
            pkMldsa87: aliceE1.pkMldsa87,
            skMldsa87: aliceE1.skMldsa87,
            pkEd25519: aliceE1.pkEd25519,
            skEd25519: aliceE1.skEd25519,
        },
    });
    assert.equal(aliceE12.signingFingerprint, aliceE1.signingFingerprint);
    assert.notEqual(aliceE12.keyId, aliceE1.keyId);

    const kemCert = buildKeyRotationCertificate({
        previousKeys: aliceE1,
        nextKeys: aliceE12,
        kemEpoch: 12,
    });
    const kemJump = pinStore.advancePin({
        contactId: 'alice-path-c',
        newBundle: aliceE12.bundle,
        kemEpoch: 12,
        prevKeyId: kemCert.prevKeyId,
        rotationSig: kemCert.rotationSig,
    });
    assert.equal(kemJump.action, 'advanced');
    assert.equal(kemJump.rotationType, 'kem-epoch');
    assert.equal(kemJump.pin.pinnedKemEpoch, 12);
    assert.equal(kemJump.pin.pinnedKeyId, aliceE12.keyId);

    // KEM epoch rollback rejected
    const rollbackCert = buildKeyRotationCertificate({
        previousKeys: aliceE12,
        nextKeys: aliceE1,
        kemEpoch: 5,
    });
    assert.throws(() => {
        pinStore.advancePin({
            contactId: 'alice-path-c',
            newBundle: aliceE1.bundle,
            kemEpoch: 5,
            prevKeyId: rollbackCert.prevKeyId,
            rotationSig: rollbackCert.rotationSig,
        });
    }, (err) => err && err.code === 'E_PINNED_PQ_KEY_MISMATCH');

    // Signed emergency signing-key rotation chain: max 8 links SUCCEEDS
    const seq8 = [aliceE12];
    for (let i = 1; i <= MAX_ROTATION_CHAIN_LENGTH; i += 1) {
        seq8.push(createAccountIdentityKeypair({ kemEpoch: 12 + i }));
    }
    const chain8 = buildKeyRotationChain(seq8);
    assert.equal(chain8.length, 8);

    const chainRes = pinStore.advancePin({
        contactId: 'alice-path-c',
        newBundle: seq8[8].bundle,
        kemEpoch: seq8[8].kemEpoch,
        rotationChain: chain8,
    });
    assert.equal(chainRes.action, 'advanced');
    assert.equal(chainRes.rotationType, 'signing-chain');
    assert.equal(chainRes.pin.pinnedKeyId, seq8[8].keyId);
    assert.equal(chainRes.pin.pinnedSigningKeyFingerprint, seq8[8].signingFingerprint);

    // Signed rotation chain of length 9 REJECTED (exceeds max 8)
    const seq9 = [seq8[8]];
    for (let i = 1; i <= MAX_ROTATION_CHAIN_LENGTH + 1; i += 1) {
        seq9.push(createAccountIdentityKeypair({ kemEpoch: 20 + i }));
    }
    const chain9 = buildKeyRotationChain(seq9);
    assert.equal(chain9.length, 9);

    assert.throws(() => {
        pinStore.advancePin({
            contactId: 'alice-path-c',
            newBundle: seq9[9].bundle,
            kemEpoch: seq9[9].kemEpoch,
            rotationChain: chain9,
        });
    }, (err) => err && err.code === 'E_ROTATION_CHAIN_TOO_LONG');

    // Manual out-of-band fingerprint re-verification works when explicitly confirmed
    assert.throws(() => {
        pinStore.reverifyPin({ contactId: 'alice-path-c', bundle: seq9[9].bundle, kemEpoch: 29, outOfBandVerified: false });
    }, (err) => err && err.code === 'E_OOB_VERIFICATION_REQUIRED');

    const reverified = pinStore.reverifyPin({
        contactId: 'alice-path-c',
        bundle: seq9[9].bundle,
        kemEpoch: 29,
        outOfBandVerified: true,
    });
    assert.equal(reverified.action, 'reverified');
    assert.equal(reverified.pin.pinnedKeyId, seq9[9].keyId);

    // Anti-downgrade hard-fail: missing/withheld PQ bundle for a PINNED contact ALWAYS throws E_PINNED_PQ_KEY_MISSING
    assert.throws(() => {
        pinStore.verifyOrResolveContact({
            contactId: 'alice-path-c',
            bundle: null,
            acknowledgeClassicalFallback: true, // even with ack, pinned contacts MUST NOT downgrade!
        });
    }, (err) => err && err.code === 'E_PINNED_PQ_KEY_MISSING');

    // Never-pinned classical contact gating: requires explicit acknowledgment in hybrid mode
    assert.throws(() => {
        pinStore.verifyOrResolveContact({
            contactId: 'legacy-charlie',
            bundle: null,
            acknowledgeClassicalFallback: false,
        });
    }, (err) => err && err.code === 'E_CLASSICAL_FALLBACK_ACK_REQUIRED');

    const fallbackOk = pinStore.verifyOrResolveContact({
        contactId: 'legacy-charlie',
        bundle: null,
        acknowledgeClassicalFallback: true,
    });
    assert.equal(fallbackOk.mode, 'classical-fallback');
    assert.equal(fallbackOk.requiresProvenanceDowngrade, true);
    assert.equal(fallbackOk.provenanceEvent.type, 'CLASSICAL_SHARE');

    // Strict-cnsa2 client forbids classical fallback even with acknowledgment
    assert.throws(() => {
        pinStore.verifyOrResolveContact({
            contactId: 'legacy-charlie',
            bundle: null,
            acknowledgeClassicalFallback: true,
            clientSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1,
        });
    }, (err) => err && err.code === 'E_SUITE_NOT_ALLOWED');
});

// ---------------------------------------------------------------------------
// 4. §4.3.2 1:1 PQ Chat Bootstrap (/4h/ & /4s/) Replacing Curve.deriveKeys
// ---------------------------------------------------------------------------

test('§4.3.2 1:1 PQ chat bootstrap: Alice invites Bob via PQ mailbox, both derive identical /4h/ keys & exchange signed messages', () => {
    const alice = createAccountIdentityKeypair({ bundleSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1 });
    const bob = createAccountIdentityKeypair({ bundleSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1 });
    const bobReplay = createPersistentReplayStore();
    const bobPins = createContactPinStore();

    const invite = createPqChatInvitation({
        recipientBundle: bob.bundle,
        senderKeys: alice,
        suiteId: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        includeSenderBundle: true,
    });

    assert.equal(invite.type, PQ_CHAT_INIT_MSG_TYPE);
    assert.equal(invite.invitation.version, 1);
    assert.equal(invite.invitation.suiteId, SUITE_IDS.PQC_HYBRID_CNSA2_V1);
    assert.equal(typeof invite.invitation.chatSeedB64, 'string');
    assert.equal(invite.invitation.vkCommit.length, 43);
    assert.equal(invite.invitation.chanId.length, 32);

    const accepted = acceptPqChatInvitation({
        wireString: invite.wireString,
        recipientKeys: bob,
        contactPinStore: bobPins,
        contactId: 'alice-chat',
        replayStore: bobReplay,
    });

    assert.equal(accepted.senderKeyId, alice.keyId);
    assert.equal(accepted.chatKeys.chanId, invite.chatKeys.chanId);
    assert.equal(accepted.chatKeys.vkCommit, invite.chatKeys.vkCommit);
    assert.equal(bytesToHex(accepted.chatKeys.contentKey), bytesToHex(invite.chatKeys.contentKey));
    assert.equal(accepted.chatKeys.validateKeyBundleBase64, invite.chatKeys.validateKeyBundleBase64);

    // Replay of chat invitation is rejected
    assert.throws(() => {
        acceptPqChatInvitation({
            wireString: invite.wireString,
            recipientKeys: bob,
            contactPinStore: bobPins,
            contactId: 'alice-chat',
            replayStore: bobReplay,
        });
    }, (err) => err && err.code === 'E_REPLAY');

    // Both peers encrypt & verify signed /4h/ chat messages
    const aliceChat = createPqChatEncryptor(invite.chatKeys);
    const bobChat = createPqChatEncryptor(accepted.chatKeys);

    const msg1Wire = aliceChat.encrypt(JSON.stringify(['MSG', alice.keyId, 1733177800000, 'Hello Bob over /4h/ PQ!']));
    assert.ok(isPqcChatFrame(msg1Wire));
    assert.ok(msg1Wire.startsWith(PQC_CHAT_WIRE_PREFIX));
    assert.equal(computeChatMessageId(msg1Wire).length, 64);

    const decryptedByBob = JSON.parse(bobChat.decrypt(msg1Wire));
    assert.equal(decryptedByBob[3], 'Hello Bob over /4h/ PQ!');

    const msg2Wire = bobChat.encrypt(JSON.stringify(['MSG', bob.keyId, 1733177801000, 'Verified ML-DSA-87 reply!']));
    const decryptedByAlice = JSON.parse(aliceChat.decrypt(msg2Wire));
    assert.equal(decryptedByAlice[3], 'Verified ML-DSA-87 reply!');
    assert.notEqual(computeChatMessageId(msg1Wire), computeChatMessageId(msg2Wire));

    // Tampered /4h/ chat ciphertext fails closed
    const tamperedWire = msg1Wire.slice(0, -4) + (msg1Wire.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    assert.throws(() => {
        bobChat.decrypt(tamperedWire);
    }, (err) => err && (err.code === 'E_INVALID_MSG' || err.code === 'E_DECRYPT_FAILED'));

    // Strict /4s/ chat bootstrap & strict rejection of /4h/
    const aliceStrict = createAccountIdentityKeypair({ bundleSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1 });
    const bobStrict = createAccountIdentityKeypair({ bundleSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1 });

    assert.throws(() => {
        createPqChatInvitation({
            recipientBundle: bobStrict.bundle,
            senderKeys: aliceStrict,
            suiteId: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        });
    }, (err) => err && err.code === 'E_SUITE_NOT_ALLOWED');

    const strictInvite = createPqChatInvitation({
        recipientBundle: bobStrict.bundle,
        senderKeys: aliceStrict,
    });
    assert.equal(strictInvite.invitation.suiteId, SUITE_IDS.PQC_STRICT_CNSA2_V1);
    const strictAccepted = acceptPqChatInvitation({
        frame: strictInvite.frame,
        recipientKeys: bobStrict,
    });
    assert.equal(strictAccepted.chatKeys.chanId, strictInvite.chatKeys.chanId);
});

// ---------------------------------------------------------------------------
// 5. §1.3.1 Drive `epochProvenance` State Machine & Sticky Irreversibility
// ---------------------------------------------------------------------------

test('§1.3.1 epochProvenance: initial state computation, transitions, sticky not-protected irreversibility, and merge precedence', () => {
    // Initial states
    assert.equal(computeInitialEpochProvenance({ urlVersion: '2' }), EPOCH_PROVENANCE_STATES.NOT_PROTECTED);
    assert.equal(computeInitialEpochProvenance({ urlVersion: '1' }), EPOCH_PROVENANCE_STATES.NOT_PROTECTED);
    assert.equal(computeInitialEpochProvenance({ urlVersion: '4h', migratedFromV2: true }), EPOCH_PROVENANCE_STATES.NOT_PROTECTED);
    assert.equal(computeInitialEpochProvenance({ urlVersion: '4h', storedInV1Drive: true }), EPOCH_PROVENANCE_STATES.NOT_PROTECTED);
    assert.equal(computeInitialEpochProvenance({ urlVersion: '4h', isPasswordProtected: true }), EPOCH_PROVENANCE_STATES.PASSPHRASE_BOUNDED);
    assert.equal(computeInitialEpochProvenance({ urlVersion: '4s', createdUnderPassphrase: true }), EPOCH_PROVENANCE_STATES.PASSPHRASE_BOUNDED);
    assert.equal(computeInitialEpochProvenance({ href: '/4h/pad/edit/VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU/p/' }), EPOCH_PROVENANCE_STATES.PASSPHRASE_BOUNDED);
    assert.equal(computeInitialEpochProvenance({ urlVersion: '4h' }), EPOCH_PROVENANCE_STATES.LOCAL_ONLY);
    assert.equal(computeInitialEpochProvenance({ urlVersion: '4s' }), EPOCH_PROVENANCE_STATES.LOCAL_ONLY);
    assert.equal(computeInitialEpochProvenance({ urlVersion: '4h', seedOrigin: 'imported-link' }), EPOCH_PROVENANCE_STATES.UNKNOWN);
    assert.equal(computeInitialEpochProvenance({}), EPOCH_PROVENANCE_STATES.UNKNOWN);

    // String state transitions
    let state = computeInitialEpochProvenance({ urlVersion: '4h' });
    assert.equal(state, 'local-only');

    state = transitionEpochProvenance(state, { type: 'PQ_SHARE', envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1 });
    assert.equal(state, 'shared-pq');

    state = transitionEpochProvenance(state, { type: 'PASSWORD_ADDED' });
    assert.equal(state, 'passphrase-bounded');

    // PQ_SHARE on passphrase-bounded stays passphrase-bounded
    state = transitionEpochProvenance(state, { type: 'PQ_SHARE', envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1 });
    assert.equal(state, 'passphrase-bounded');

    // CLASSICAL_SHARE permanently flips to not-protected
    state = transitionEpochProvenance(state, { type: 'CLASSICAL_SHARE', recipientKeyId: 'legacy-peer' });
    assert.equal(state, 'not-protected');

    // Sticky irreversibility: NO subsequent event can upgrade 'not-protected'
    assert.equal(transitionEpochProvenance('not-protected', { type: 'PQ_SHARE', envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1 }), 'not-protected');
    assert.equal(transitionEpochProvenance('not-protected', { type: 'PQ_SHARE', envelopeSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1 }), 'not-protected');
    assert.equal(transitionEpochProvenance('not-protected', { type: 'PASSWORD_ADDED' }), 'not-protected');
    assert.equal(transitionEpochProvenance('not-protected', { type: 'PASSPHRASE_WRAPPED' }), 'not-protected');
    assert.equal(transitionEpochProvenance('not-protected', { type: 'IMPORTED_LINK' }), 'not-protected');

    // Defense in depth: PQ_SHARE with legacy suite 0x00 degrades to not-protected
    assert.equal(
        transitionEpochProvenance('local-only', { type: 'PQ_SHARE', envelopeSuite: SUITE_IDS.LEGACY_NACL_V2 }),
        'not-protected'
    );

    // Full §1.3.1 record object transitions & UI notice
    let rec = createEpochProvenanceRecord({ urlVersion: '4h' });
    assert.equal(rec.status, 'local-only');
    assert.equal(rec.seedOrigin, 'local-v4');
    assert.equal(rec.rootStrength, 'full-256');
    assert.deepEqual(rec.shares, []);

    rec = transitionEpochProvenance(rec, { type: 'PQ_SHARE', envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1, recipientKeyId: 'bob-key' });
    assert.equal(rec.status, 'shared-pq');
    assert.equal(rec.uiNotice, SHARED_PQ_UI_NOTICE);
    assert.equal(rec.shares.length, 1);

    rec = transitionEpochProvenance(rec, { type: 'CLASSICAL_SHARE', recipientKeyId: 'legacy-peer' });
    assert.equal(rec.status, 'not-protected');
    assert.equal(rec.uiNotice, undefined);
    assert.equal(rec.shares.length, 2);

    rec = transitionEpochProvenance(rec, { type: 'PQ_SHARE', envelopeSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1, recipientKeyId: 'carol-key' });
    assert.equal(rec.status, 'not-protected');
    assert.equal(rec.shares.length, 3);

    // Conservative merge precedence: not-protected > unknown > passphrase-bounded > shared-pq > local-only
    const ordered = [
        'local-only',
        'shared-pq',
        'passphrase-bounded',
        'unknown',
        'not-protected',
    ];
    for (let i = 0; i < ordered.length; i += 1) {
        for (let j = 0; j < ordered.length; j += 1) {
            const expected = ordered[Math.max(i, j)];
            assert.equal(mergeEpochProvenance(ordered[i], ordered[j]), expected);
            assert.equal(mergeEpochProvenance(ordered[j], ordered[i]), expected);
        }
    }

    // Record merge preserves sticky not-protected and deduplicates shares
    const recA = createEpochProvenanceRecord({ urlVersion: '4h' });
    const recB = transitionEpochProvenance(
        createEpochProvenanceRecord({ urlVersion: '4h' }),
        { type: 'CLASSICAL_SHARE', recipientKeyId: 'legacy-1', timestamp: '2026-12-02T10:00:00.000Z' }
    );
    const mergedRec = mergeEpochProvenance(recA, recB);
    assert.equal(mergedRec.status, 'not-protected');
    assert.equal(mergedRec.shares.length, 1);
});

// ---------------------------------------------------------------------------
// 6. Worker Module Integration Tests (mailbox.js, messenger.js, support.js, merge-drive.js, drive.ts)
// ---------------------------------------------------------------------------

test('worker integration: mailbox.js PQ send/receive, replay rejection, delayed flag, contact pinning, and legacy NaCl compat', async () => {
    const alicePq = createAccountIdentityKeypair();
    const bobPq = createAccountIdentityKeypair();
    const aliceCurve = makeClassicalCurveKeypair();
    const bobCurve = makeClassicalCurveKeypair();

    const sentWires = [];
    const aliceCtx = {
        store: {
            anon_rpc: {
                send(cmd, args, cb) {
                    sentWires.push({ cmd, channel: args[0], wire: args[1] });
                    cb(null, [Date.now()]);
                },
            },
            proxy: {
                curvePublic: aliceCurve.curvePublic,
                curvePrivate: aliceCurve.curvePrivate,
                pqcIdentity: alicePq,
                mailboxes: { notifications: { channel: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } },
            },
        },
    };
    const bobCtx = {
        store: {
            proxy: {
                curvePublic: bobCurve.curvePublic,
                curvePrivate: bobCurve.curvePrivate,
                pqcIdentity: bobPq,
            },
        },
    };

    // 1. Send PQ mailbox message via Mailbox.sendTo
    const sendRes = await new Promise((resolve) => {
        Mailbox.sendTo(aliceCtx, 'SHARE_PAD', { href: '/4h/pad/edit/abc' }, {
            channel: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            pqcBundle: bobPq.bundleBase64,
            pqcContactId: 'bob-path-c',
        }, resolve);
    });
    assert.equal(sendRes.pqc, true);
    assert.equal(sendRes.framingOverheadBytes, MAILBOX_HYBRID_OVERHEAD_BYTES);
    assert.equal(sentWires.length, 1);
    assert.ok(isPqcMailboxWireFrame(sentWires[0].wire));
    assert.ok(aliceCtx.store.proxy.pqcContactPins.pins['bob-path-c']);

    // 2. Decrypt via Mailbox.createHybridEncryptor on Bob's side
    const legacyBobCrypto = Crypto.Mailbox.createEncryptor(bobCurve);
    const hybridBobCrypto = Mailbox.createHybridEncryptor(bobCtx, legacyBobCrypto, {});
    const dec = hybridBobCrypto.decrypt(sentWires[0].wire, { contactId: 'alice-path-c' });
    assert.equal(dec.pqc, true);
    assert.equal(dec.delayed, false);
    assert.equal(dec.author, alicePq.keyId);
    const parsedContent = JSON.parse(dec.content);
    assert.equal(parsedContent.type, 'SHARE_PAD');
    assert.equal(parsedContent.content.href, '/4h/pad/edit/abc');
    assert.ok(bobCtx.store.proxy.pqcMailboxReplay.entries.length === 1);
    assert.ok(bobCtx.store.proxy.pqcContactPins.pins['alice-path-c']);

    // 3. Replaying same wire frame through mailbox encryptor fails with E_REPLAY
    assert.throws(() => {
        hybridBobCrypto.decrypt(sentWires[0].wire, { contactId: 'alice-path-c' });
    }, (err) => err && err.code === 'E_REPLAY');

    // 4. Delayed (> 7 days) PQ message propagates delayed: true
    const nowMs = Date.now();
    const oldSentAt = new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString();
    const oldRes = await new Promise((resolve) => {
        Mailbox.sendTo(aliceCtx, 'SHARE_PAD', { href: '/4h/pad/edit/old' }, {
            channel: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            pqcBundle: bobPq.bundleBase64,
            pqcContactId: 'bob-path-c',
            sentAt: oldSentAt,
        }, resolve);
    });
    const oldDec = hybridBobCrypto.decrypt(oldRes.wireString, { contactId: 'alice-path-c', nowMs });
    assert.equal(oldDec.delayed, true);
    assert.equal(JSON.parse(oldDec.content).delayed, true);

    // 5. Anti-downgrade: withholding pqcBundle for pinned 'bob-path-c' fails with E_PINNED_PQ_KEY_MISSING
    const downgradeRes = await new Promise((resolve) => {
        Mailbox.sendTo(aliceCtx, 'SHARE_PAD', { href: '/4h/pad/edit/downgrade' }, {
            channel: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            curvePublic: bobCurve.curvePublic,
            pqcContactId: 'bob-path-c',
            acknowledgeClassicalFallback: true,
        }, resolve);
    });
    assert.equal(downgradeRes.code, 'E_PINNED_PQ_KEY_MISSING');

    // 6. Legacy NaCl mailbox send & decrypt still work for unpinned classical contacts
    const legacyRes = await new Promise((resolve) => {
        Mailbox.sendTo(aliceCtx, 'PING', { hello: 'legacy' }, {
            channel: 'cccccccccccccccccccccccccccccccc',
            curvePublic: bobCurve.curvePublic,
        }, resolve);
    });
    assert.equal(legacyRes.error, undefined);
    const legacyWire = sentWires[sentWires.length - 1].wire;
    assert.equal(isPqcMailboxWireFrame(legacyWire), false);
    const decLegacy = hybridBobCrypto.decrypt(legacyWire);
    assert.equal(JSON.parse(decLegacy.content).type, 'PING');
    assert.equal(JSON.parse(decLegacy.content).content.hello, 'legacy');
});

test('worker integration: messenger.js 1:1 /4h/ PQ chat bootstrap (zero Curve.deriveKeys calls) & legacy Curve read compat', async () => {
    const alicePq = createAccountIdentityKeypair();
    const bobPq = createAccountIdentityKeypair();
    const aliceCurve = makeClassicalCurveKeypair();
    const bobCurve = makeClassicalCurveKeypair();

    const delivered = [];
    const aliceCtx = {
        store: {
            anon_rpc: {
                send(cmd, args, cb) {
                    delivered.push({ cmd, channel: args[0], wire: args[1] });
                    cb(null);
                },
            },
            proxy: {
                curvePublic: aliceCurve.curvePublic,
                curvePrivate: aliceCurve.curvePrivate,
                pqcIdentity: alicePq,
                friends: {
                    [bobCurve.curvePublic]: {
                        curvePublic: bobCurve.curvePublic,
                        channel: '11111111111111111111111111111111',
                        notifications: '22222222222222222222222222222222',
                        pqcBundle: bobPq.bundleBase64,
                        pqcContactId: 'bob-friend',
                    },
                },
            },
        },
    };
    const bobCtx = {
        store: {
            proxy: {
                curvePublic: bobCurve.curvePublic,
                curvePrivate: bobCurve.curvePrivate,
                pqcIdentity: bobPq,
                friends: {
                    [aliceCurve.curvePublic]: {
                        curvePublic: aliceCurve.curvePublic,
                        channel: '11111111111111111111111111111111',
                        pqcContactId: 'alice-friend',
                    },
                },
            },
        },
    };

    // Spy on Crypto.Curve.deriveKeys to prove PQ 1:1 chat NEVER calls it
    const origDeriveKeys = Crypto.Curve.deriveKeys;
    let curveDeriveCalls = 0;
    Crypto.Curve.deriveKeys = function () {
        curveDeriveCalls += 1;
        return origDeriveKeys.apply(this, arguments);
    };

    try {
        const initRes = await new Promise((resolve) => {
            Messenger.initiatePqFriendChat(aliceCtx, bobCurve.curvePublic, {}, resolve);
        });
        assert.equal(initRes.ok, true);
        assert.equal(initRes.type, PQ_CHAT_INIT_MSG_TYPE);
        assert.equal(delivered.length, 1);
        assert.equal(curveDeriveCalls, 0);

        const acceptRes = await new Promise((resolve) => {
            Messenger.acceptPqFriendChat(bobCtx, delivered[0].wire, {
                friendKey: aliceCurve.curvePublic,
                curvePublic: aliceCurve.curvePublic,
                contactId: 'alice-friend',
            }, resolve);
        });
        assert.equal(acceptRes.ok, true);
        assert.equal(acceptRes.chanId, initRes.chanId);
        assert.equal(acceptRes.vkCommit, initRes.vkCommit);
        assert.equal(curveDeriveCalls, 0);

        // Both build PQ channel encryptors with ZERO Curve.deriveKeys calls
        const aliceFriend = aliceCtx.store.proxy.friends[bobCurve.curvePublic];
        const bobFriend = bobCtx.store.proxy.friends[aliceCurve.curvePublic];
        assert.equal(aliceFriend.legacyChannel, '11111111111111111111111111111111');
        assert.equal(aliceFriend.channel, initRes.chanId);

        const aliceChanCrypto = Messenger.createFriendChannelCrypto(aliceCtx, aliceFriend);
        const bobChanCrypto = Messenger.createFriendChannelCrypto(bobCtx, bobFriend);
        assert.equal(aliceChanCrypto.isPqc, true);
        assert.equal(bobChanCrypto.isPqc, true);
        assert.equal(curveDeriveCalls, 0);

        const pqCiphertext = aliceChanCrypto.encryptor.encrypt(JSON.stringify(['MSG', aliceCurve.curvePublic, 1234, 'PQ hello!']));
        assert.ok(isPqcChatFrame(pqCiphertext));
        assert.equal(JSON.parse(bobChanCrypto.encryptor.decrypt(pqCiphertext))[3], 'PQ hello!');
        assert.equal(curveDeriveCalls, 0);

        // Historical legacy Curve chat message remains readable seamlessly!
        const legacyOnlyFriend = {
            curvePublic: bobCurve.curvePublic,
            channel: 'legacy-chan-id',
        };
        const legacyAliceCrypto = Messenger.createFriendChannelCrypto(aliceCtx, legacyOnlyFriend);
        assert.equal(legacyAliceCrypto.isPqc, false);
        const legacyCiphertext = legacyAliceCrypto.encryptor.encrypt(JSON.stringify(['MSG', aliceCurve.curvePublic, 1000, 'Historical Curve msg']));
        // Bob's upgraded friend encryptor can STILL read the historical Curve message!
        assert.equal(JSON.parse(bobChanCrypto.encryptor.decrypt(legacyCiphertext))[3], 'Historical Curve msg');
    } finally {
        Crypto.Curve.deriveKeys = origDeriveKeys;
    }
});

test('worker integration: support.js PQ ticket encryption/decryption, delayed flag, replay rejection, and legacy compat', () => {
    const userPq = createAccountIdentityKeypair();
    const adminPq = createAccountIdentityKeypair();
    const userCurve = makeClassicalCurveKeypair();
    const adminCurve = makeClassicalCurveKeypair();

    const userCtx = {
        store: {
            proxy: {
                curvePublic: userCurve.curvePublic,
                curvePrivate: userCurve.curvePrivate,
                pqcIdentity: userPq,
            },
        },
    };
    const adminCtx = {
        store: {
            proxy: {
                mailboxes: {
                    supportteam: {
                        keys: adminCurve,
                        pqcKeys: adminPq,
                    },
                },
            },
        },
    };

    const userTicketCrypto = Support.createTicketCrypto(userCtx, {
        isAdmin: false,
        theirPublic: adminCurve.curvePublic,
        myCurve: userCurve.curvePrivate,
        theirPqcBundle: adminPq.bundleBase64,
        contactId: 'support-admin',
    });
    assert.equal(userTicketCrypto.isPqc, true);

    const nowMs = Date.now();
    const ticketWire = userTicketCrypto.encrypt(JSON.stringify({ title: 'Help PQC', body: 'Need help' }));
    assert.ok(isPqcMailboxWireFrame(ticketWire));

    const adminTicketCrypto = Support.createTicketCrypto(adminCtx, {
        isAdmin: true,
        theirPublic: userCurve.curvePublic,
        myCurve: adminCurve.curvePrivate,
        theirPqcBundle: userPq.bundleBase64,
        contactId: 'ticket-user',
    });

    const decTicket = JSON.parse(adminTicketCrypto.decrypt(ticketWire, { nowMs }));
    assert.equal(decTicket.title, 'Help PQC');
    assert.equal(decTicket.pqc, true);
    assert.equal(decTicket.delayed, false);
    assert.equal(decTicket.senderKeyId, userPq.keyId);

    // Replay rejected on support ticket channel
    assert.throws(() => {
        adminTicketCrypto.decrypt(ticketWire, { nowMs });
    }, (err) => err && err.code === 'E_REPLAY');

    // Delayed (> 7d) support message sets delayed: true
    const delayedCrypto = Support.createTicketCrypto(userCtx, {
        isAdmin: false,
        theirPqcBundle: adminPq.bundleBase64,
        contactId: 'support-admin',
        sentAt: new Date(nowMs - 9 * 24 * 60 * 60 * 1000).toISOString(),
    });
    const delayedWire = delayedCrypto.encrypt(JSON.stringify({ title: 'Delayed ticket' }));
    const decDelayed = JSON.parse(adminTicketCrypto.decrypt(delayedWire, { nowMs }));
    assert.equal(decDelayed.delayed, true);

    // Legacy Curve support ticket decryption still works
    const legacyUserCrypto = Support.createTicketCrypto(userCtx, {
        isAdmin: false,
        theirPublic: adminCurve.curvePublic,
        myCurve: userCurve.curvePrivate,
        contactId: 'unpinned-legacy-support',
    });
    assert.equal(legacyUserCrypto.isPqc, false);
    const legacyWire = legacyUserCrypto.encrypt(JSON.stringify({ title: 'Legacy ticket' }));
    assert.equal(JSON.parse(adminTicketCrypto.decrypt(legacyWire)).title, 'Legacy ticket');
});

test('worker integration: merge-drive.js concurrent multi-device merge & anonDriveIntoUser keep not-protected sticky', () => {
    const chanId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const v4Href = '/4h/pad/edit/VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU/';

    // Device A thinks the doc is local-only; Device B acknowledged a classical share (not-protected)
    const deviceA = {
        '101': {
            channel: chanId,
            href: v4Href,
            title: 'Strategy',
            epochProvenance: 'local-only',
        },
        '102': {
            channel: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            href: '/4h/pad/edit/WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWU/',
            epochProvenance: 'shared-pq',
        },
    };
    const deviceB = {
        '201': {
            channel: chanId,
            href: v4Href,
            title: 'Strategy',
            epochProvenance: 'not-protected',
        },
        '202': {
            channel: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            href: '/4h/pad/edit/WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWU/',
            epochProvenance: 'passphrase-bounded',
        },
    };

    // Merging in BOTH directions yields 'not-protected' for chanId and 'passphrase-bounded' for chan 2
    const mergedAB = MergeDrive.mergeDriveSnapshots(deviceA, deviceB);
    assert.equal(mergedAB['101'].epochProvenance, 'not-protected');
    assert.equal(mergedAB['102'].epochProvenance, 'passphrase-bounded');

    const mergedBA = MergeDrive.mergeDriveSnapshots(deviceB, deviceA);
    assert.equal(mergedBA['201'].epochProvenance, 'not-protected');
    assert.equal(mergedBA['202'].epochProvenance, 'passphrase-bounded');

    // MergeDrive.mergeDriveEntry with read-only incoming not-protected still downgrades local-only
    const existingEdit = {
        channel: chanId,
        href: v4Href,
        epochProvenance: 'shared-pq',
    };
    const incomingRoLegacy = {
        channel: chanId,
        roHref: '/2/pad/view/legacy-ro/',
        epochProvenance: 'not-protected',
    };
    const mergedEntry = MergeDrive.mergeDriveEntry(existingEdit, incomingRoLegacy);
    assert.equal(mergedEntry.href, v4Href);
    assert.equal(mergedEntry.epochProvenance, 'not-protected');

    // Legacy /2/ entry without explicit epochProvenance infers 'not-protected'
    const inferredV2 = MergeDrive.inferEntryEpochProvenance({
        channel: 'cccccccccccccccccccccccccccccccc',
        href: '/2/pad/edit/legacykey/',
    });
    assert.equal(inferredV2, 'not-protected');
});

test('worker integration: drive.ts TypeScript transpile & runtime epochProvenance API (get/set/recordShare/getProvenance)', async () => {
    const ts = require('typescript');
    const driveTsPath = path.join(repoRoot, 'src/worker/components/drive.ts');
    const driveTsSource = fs.readFileSync(driveTsPath, 'utf8');
    const transpiled = ts.transpileModule(driveTsSource, {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2020,
            esModuleInterop: true,
        },
        fileName: driveTsPath,
    });
    assert.equal(transpiled.diagnostics?.length || 0, 0);

    const driveModule = { exports: {} };
    const localRequire = createRequire(driveTsPath);
    const fn = new Function('require', 'module', 'exports', transpiled.outputText);
    fn(localRequire, driveModule, driveModule.exports);

    const { Drive } = driveModule.exports;
    const Constants = require('../../src/common/common-constants.js');
    const storageKey = Constants.storageKey;

    const chanV4 = 'dddddddddddddddddddddddddddddddd';
    const chanV2 = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const driveProxy = {
        [storageKey]: {
            '1': {
                channel: chanV4,
                href: '/4h/pad/edit/VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU/',
            },
            '2': {
                channel: chanV2,
                href: '/2/pad/edit/legacykey/',
            },
        },
    };

    const api = Drive.initAPI({
        broadcast() {},
        account: {},
        store: {
            proxy: { drive: driveProxy },
            drive: { proxy: driveProxy },
        },
        Store: {
            onSync(_teamId, cb) { if (cb) { cb(); } },
        },
    });

    // get() attaches initial epochProvenance automatically
    const getRes = await new Promise((resolve) => api.get('c1', {}, resolve));
    assert.equal(getRes.drive[storageKey]['1'].epochProvenance, 'local-only');
    assert.equal(getRes.drive[storageKey]['2'].epochProvenance, 'not-protected');

    // recordShare PQ_SHARE transitions local-only -> shared-pq
    const pqShareRes = await new Promise((resolve) => api.recordShare('c1', {
        id: '1',
        event: { type: 'PQ_SHARE', envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1, recipientKeyId: 'bob' },
    }, resolve));
    assert.equal(pqShareRes.epochProvenance, 'shared-pq');

    // recordShare CLASSICAL_SHARE permanently flips to not-protected
    const classShareRes = await new Promise((resolve) => api.recordShare('c1', {
        id: '1',
        event: { type: 'CLASSICAL_SHARE', recipientKeyId: 'legacy' },
    }, resolve));
    assert.equal(classShareRes.epochProvenance, 'not-protected');

    // Subsequent PQ_SHARE cannot upgrade not-protected
    const retryPqRes = await new Promise((resolve) => api.recordShare('c1', {
        id: '1',
        event: { type: 'PQ_SHARE', envelopeSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1, recipientKeyId: 'carol' },
    }, resolve));
    assert.equal(retryPqRes.epochProvenance, 'not-protected');

    // drive.set() attempting to overwrite with stale 'local-only' from another device CANNOT launder 'not-protected'
    await new Promise((resolve) => api.set('c1', {
        value: {
            [storageKey]: {
                '1': {
                    channel: chanV4,
                    href: '/4h/pad/edit/VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU/',
                    epochProvenance: 'local-only',
                },
            },
        },
    }, resolve));

    const provRes = await new Promise((resolve) => api.getProvenance('c1', { channel: chanV4 }, resolve));
    assert.equal(provRes.epochProvenance, 'not-protected');
});

test('§4.3.2 & §5.2.3 security negative tests: spoofed pinned sender key, tampered chat invitation chanId, and in-band O(1) rotation', () => {
    const aliceE1 = createAccountIdentityKeypair({ kemEpoch: 1 });
    const bob = createAccountIdentityKeypair({ kemEpoch: 1 });
    const mallory = createAccountIdentityKeypair({ kemEpoch: 2 });

    const bobPins = createContactPinStore();
    const bobReplay = createPersistentReplayStore();

    // First contact from Alice pins alice@example
    const m1 = sealInternalMailboxMessage({
        recipientBundle: bob.bundle,
        senderKeys: aliceE1,
        msgType: 'HELLO',
        body: { text: 'first' },
        includeSenderBundle: true,
    });
    const r1 = openInternalMailboxMessage({
        wireString: m1.wireString,
        recipientKeys: bob,
        contactPinStore: bobPins,
        contactId: 'alice@example',
        replayStore: bobReplay,
    });
    assert.equal(r1.senderKeyId, aliceE1.keyId);

    // Mallory tries to send as alice@example with her own embedded bundle -> E_PINNED_PQ_KEY_MISMATCH
    const spoofed = sealInternalMailboxMessage({
        recipientBundle: bob.bundle,
        senderKeys: mallory,
        msgType: 'HELLO',
        body: { text: 'spoofed' },
        includeSenderBundle: true,
    });
    assert.throws(() => {
        openInternalMailboxMessage({
            wireString: spoofed.wireString,
            recipientKeys: bob,
            contactPinStore: bobPins,
            contactId: 'alice@example',
            replayStore: bobReplay,
        });
    }, (err) => err && err.code === 'E_PINNED_PQ_KEY_MISMATCH');
    // Replay store was NOT polluted by rejected spoofed message
    assert.equal(bobReplay.size, 1);

    // Alice rotates KEM epoch 1 -> 5 with valid O(1) rotation proof inside message body
    const aliceE5 = createAccountIdentityKeypair({
        kemEpoch: 5,
        existingSigningKeys: {
            pkMldsa87: aliceE1.pkMldsa87,
            skMldsa87: aliceE1.skMldsa87,
            pkEd25519: aliceE1.pkEd25519,
            skEd25519: aliceE1.skEd25519,
        },
    });
    const rotCert = buildKeyRotationCertificate({ previousKeys: aliceE1, nextKeys: aliceE5, kemEpoch: 5 });
    const m2 = sealInternalMailboxMessage({
        recipientBundle: bob.bundle,
        senderKeys: aliceE5,
        msgType: 'HELLO',
        body: {
            text: 'rotated to epoch 5',
            keyRotation: {
                prevKeyId: rotCert.prevKeyId,
                kemEpoch: rotCert.kemEpoch,
                rotationSig: rotCert.rotationSig,
            },
        },
        includeSenderBundle: true,
    });
    const r2 = openInternalMailboxMessage({
        wireString: m2.wireString,
        recipientKeys: bob,
        contactPinStore: bobPins,
        contactId: 'alice@example',
        replayStore: bobReplay,
    });
    assert.equal(r2.senderKeyId, aliceE5.keyId);
    assert.equal(bobPins.getPin('alice@example').pinnedKemEpoch, 5);
    assert.equal(bobPins.getPin('alice@example').pinnedKeyId, aliceE5.keyId);

    // Tampered pqc-chat-init-v1 invitation with mismatched chanId fails closed
    const badChat = sealInternalMailboxMessage({
        recipientBundle: bob.bundle,
        senderKeys: aliceE5,
        msgType: PQ_CHAT_INIT_MSG_TYPE,
        body: {
            version: 1,
            suiteId: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
            chatSeedB64: createPqChatInvitation({
                recipientBundle: bob.bundle,
                senderKeys: aliceE5,
            }).invitation.chatSeedB64,
            vkCommit: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            chanId: 'ffffffffffffffffffffffffffffffff',
        },
        includeSenderBundle: true,
    });
    assert.throws(() => {
        acceptPqChatInvitation({
            wireString: badChat.wireString,
            recipientKeys: bob,
            pinnedSenderBundle: aliceE5.bundle,
        });
    }, (err) => err && (err.code === 'E_VALIDATE_KEY_MISMATCH' || err.code === 'E_INVALID_CHAT_INVITATION'));
});

