// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';
import { hkdfSync } from 'node:crypto';
import { canonicalizeJson, signBundleDetached } from '../../src/common/pqc-envelope.mjs';
import { bytesToBase64, mlKem1024KeyGen, mlDsa87KeyGen, ed25519KeyGen, x25519KeyGen } from '../../src/common/pqc-provider.mjs';

import {
    advanceNostrDirectoryPin, buildNostrInboxDirectoryV2, buildNostrRotationCertificate, deriveNostrPqKeys,
    buildNostrDerivationMessage,
    buildNostrInboxDirectoryRecord,
    buildNostrInboxDirectoryWalletProof,
    deriveNostrIdentityFromMnemonic,
    normalizeNostrRelayList,
    parseNostrInboxDirectoryRecord,
    serializeNostrInboxDirectoryRecord,
} from '../../src/postfiat/nostr-identity.mjs';

const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';
const TEST_ADDRESS = 'rKxpJQ6hLWYbo7p1oo7WHjrcrRFv1TUQeC';
const ORIGIN = 'https://docs.postfiat.example';

test('derives a deterministic Nostr identity from a Post Fiat wallet signature', async () => {
    const identity = await deriveNostrIdentityFromMnemonic(TEST_MNEMONIC, {
        origin: ORIGIN,
    });
    const sameIdentity = await deriveNostrIdentityFromMnemonic(TEST_MNEMONIC, {
        origin: `${ORIGIN}/`,
    });
    const chatIdentity = await deriveNostrIdentityFromMnemonic(TEST_MNEMONIC, {
        origin: ORIGIN,
        purpose: 'cryptpad-private-chat',
    });

    assert.equal(identity.walletAddress, TEST_ADDRESS);
    assert.equal(identity.origin, ORIGIN);
    assert.equal(identity.purpose, 'cryptpad-private-sharing');
    assert.match(identity.publicKeyHex, /^[0-9a-f]{64}$/u);
    assert.match(identity.privateKeyHex, /^[0-9a-f]{64}$/u);
    assert.equal(identity.publicKeyHex, sameIdentity.publicKeyHex);
    assert.equal(identity.privateKeyHex, sameIdentity.privateKeyHex);
    assert.notEqual(identity.publicKeyHex, chatIdentity.publicKeyHex);
    assert.equal(
        identity.derivationMessage,
        buildNostrDerivationMessage({
            walletAddress: TEST_ADDRESS,
            origin: ORIGIN,
            purpose: 'cryptpad-private-sharing',
        })
    );
});

test('normalizes Nostr relay lists for config and directory records', () => {
    assert.deepEqual(normalizeNostrRelayList([
        'wss://relay.example/',
        'wss://relay.example',
        'ws://localhost:7777/path/',
    ]), [
        'wss://relay.example',
        'ws://localhost:7777/path',
    ]);
    assert.throws(() => normalizeNostrRelayList(['https://relay.example']), /INVALID_NOSTR_RELAY_URL/);
    assert.throws(() => normalizeNostrRelayList(['wss://user:pass@relay.example']), /INVALID_NOSTR_RELAY_URL/);
});

test('serializes Nostr inbox directory records canonically', () => {
    const record = buildNostrInboxDirectoryRecord({
        walletAddress: TEST_ADDRESS,
        publicKeyHex: 'A'.repeat(64),
        relays: ['wss://relay.postfiat.example/', 'wss://relay.postfiat.example'],
        createdAt: '2026-04-30T00:00:00.000Z',
        origin: ORIGIN,
        walletProof: buildNostrInboxDirectoryWalletProof({
            mnemonic: TEST_MNEMONIC,
            walletAddress: TEST_ADDRESS,
            publicKeyHex: 'A'.repeat(64),
            relays: ['wss://relay.postfiat.example/', 'wss://relay.postfiat.example'],
            createdAt: '2026-04-30T00:00:00.000Z',
            origin: ORIGIN,
        }),
    });

    assert.equal(record.kind, 'postfiat-nostr-inbox');
    assert.equal(record.version, 1);
    assert.equal(record.walletAddress, TEST_ADDRESS);
    assert.equal(record.publicKeyHex, 'a'.repeat(64));
    assert.deepEqual(record.relays, ['wss://relay.postfiat.example']);
    assert.equal(record.createdAt, '2026-04-30T00:00:00.000Z');
    assert.equal(record.origin, ORIGIN);
    assert.equal(record.walletProof.version, 1);
    assert.equal(record.walletProof.walletPublicKey.length, 66);
    assert.ok(record.walletProof.signature);
    assert.equal(
        serializeNostrInboxDirectoryRecord(record),
        stableSerializedDirectory(record)
    );
    assert.deepEqual(parseNostrInboxDirectoryRecord(record), record);
});

test('rejects wallet directory records without a wallet proof', () => {
    const record = buildNostrInboxDirectoryRecord({
        walletAddress: TEST_ADDRESS,
        publicKeyHex: 'A'.repeat(64),
        relays: ['wss://relay.postfiat.example/'],
        createdAt: '2026-04-30T00:00:00.000Z',
    });

    assert.throws(() => parseNostrInboxDirectoryRecord(record), /INVALID_NOSTR_DIRECTORY_WALLET_PROOF/);
});

const stableSerializedDirectory = (record) => serializeNostrInboxDirectoryRecord(
    JSON.parse(JSON.stringify(record))
);

test('Nostr inbox KDF binds both KEM keys to the epoch and keeps signing keys stable', () => {
    const inputs = { nostrSigRoot: new Uint8Array(32).fill(11), nostrKemRoot: new Uint8Array(32).fill(22), kemEpoch: 1 };
    const first = deriveNostrPqKeys(inputs);
    const later = deriveNostrPqKeys({ ...inputs, kemEpoch: 5 });
    assert.deepEqual(first, deriveNostrPqKeys(inputs));
    assert.equal(first.bundle.keyRole, 6);
    assert.match(first.pqKeyId, /^[A-Za-z0-9_-]{64}$/);
    assert.notEqual(first.pqKeyId, later.pqKeyId);
    assert.notDeepEqual(first.bundle.pkMlkem1024, later.bundle.pkMlkem1024);
    assert.notDeepEqual(first.bundle.pkX25519, later.bundle.pkX25519);
    assert.deepEqual(first.bundle.pkMldsa87, later.bundle.pkMldsa87);
    assert.deepEqual(first.bundle.pkEd25519, later.bundle.pkEd25519);
    // Independent HKDF and LPB construction catches domain / endianness changes.
    const expectedKey = (root, label, epoch, length, keygen) => {
        const domain = Buffer.from('pftdocs-pqc-v1:nostr:' + label);
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32BE(domain.length);
        const info = Buffer.concat([prefix, domain, epoch ? Buffer.from([0, 0, 0, 1]) : Buffer.alloc(0)]);
        const seed = hkdfSync('sha512', root, Buffer.alloc(32), info, length);
        return keygen(new Uint8Array(seed)).publicKey;
    };
    assert.deepEqual(first.bundle.pkMlkem1024, expectedKey(inputs.nostrKemRoot, 'mlkem1024-seed', true, 64, mlKem1024KeyGen));
    assert.deepEqual(first.bundle.pkX25519, expectedKey(inputs.nostrKemRoot, 'x25519-seed', true, 32, x25519KeyGen));
    assert.deepEqual(first.bundle.pkMldsa87, expectedKey(inputs.nostrSigRoot, 'mldsa87-seed', false, 32, mlDsa87KeyGen));
    assert.deepEqual(first.bundle.pkEd25519, expectedKey(inputs.nostrSigRoot, 'ed25519-seed', false, 32, ed25519KeyGen));
});

const keysFor = (epoch, signingSeed = epoch, suite = 1) => deriveNostrPqKeys({
    nostrSigRoot: new Uint8Array(32).fill(signingSeed), nostrKemRoot: new Uint8Array(32).fill(epoch),
    kemEpoch: epoch, bundleSuite: suite,
});
const directoryFor = (pqKeys, fields = {}) => buildNostrInboxDirectoryV2({
    mnemonic: TEST_MNEMONIC, walletAddress: TEST_ADDRESS, nostrPubkey: 'a'.repeat(64),
    relays: ['wss://relay.example'], pqKeys, ...fields,
});
function resignDirectory(record, keys, fields) {
    const { pqProof, ...payload } = { ...record, ...fields };
    return { ...payload, pqProof: bytesToBase64(signBundleDetached({
        ...keys, signerBundle: keys.bundle, ctx: 'pftdocs-pqc-v1:nostr-directory',
        message: new TextEncoder().encode(canonicalizeJson(payload)),
    })) };
}

test('directory verification binds both proofs, suite, bundle role and full signed payload', () => {
    for (const suite of [1, 2]) {
        const keys = keysFor(1, 1, suite);
        const record = directoryFor(keys);
        assert.deepEqual(parseNostrInboxDirectoryRecord(serializeNostrInboxDirectoryRecord(record)), record);
        assert.throws(() => parseNostrInboxDirectoryRecord({ ...record, extension: 1 }), { code: 'E_INVALID_NOSTR_DIRECTORY_PQ_PROOF' });
        const invalid = Uint8Array.from(Buffer.from(record.pqProof, 'base64'));
        invalid[invalid.length - 4] ^= 1;
        assert.throws(() => parseNostrInboxDirectoryRecord({ ...record, pqProof: bytesToBase64(invalid) }), { code: 'E_INVALID_NOSTR_DIRECTORY_PQ_PROOF' });
        assert.throws(() => parseNostrInboxDirectoryRecord(resignDirectory(record, keys, { nostrPubkey: 'b'.repeat(64), publicKeyHex: 'b'.repeat(64) })), /WALLET_PROOF/);
        assert.throws(() => parseNostrInboxDirectoryRecord(record, { verifyWalletProof: () => false }), /WALLET_PROOF/);
        assert.throws(() => parseNostrInboxDirectoryRecord({ ...record, pqKeyId: 'b'.repeat(64) }), /INVALID_NOSTR_DIRECTORY/);
        const otherRole = keys.canonicalPublicKeyBundle.slice();
        otherRole[2] = 1;
        assert.throws(() => parseNostrInboxDirectoryRecord({ ...record, canonicalPublicKeyBundle: bytesToBase64(otherRole) }), /INVALID_NOSTR_KEY_ROLE/);
    }
});

test('TOFU accepts epoch 1 to 5 via the pinned signing keys and rejects rollback and unlinked replacements', () => {
    const first = directoryFor(keysFor(1));
    const pin = advanceNostrDirectoryPin(undefined, first);
    const laterKeys = keysFor(5, 1);
    const later = directoryFor(laterKeys);
    const updated = advanceNostrDirectoryPin(pin, later);
    assert.equal(updated.pinnedKemEpoch, 5);
    assert.equal(updated.pinnedPqKeyId, later.pqKeyId);
    assert.equal(updated.pinnedSigningKeyFingerprint, pin.pinnedSigningKeyFingerprint);
    assert.deepEqual(updated.verifiedHistory.map(entry => entry.pqKeyId), [pin.pinnedPqKeyId]);
    assert.throws(() => advanceNostrDirectoryPin(updated, first), { code: 'E_PINNED_PQ_KEY_MISMATCH' });
    assert.throws(() => advanceNostrDirectoryPin(pin, directoryFor(keysFor(5))), { code: 'E_PINNED_PQ_KEY_MISMATCH' });
    const replacement = keysFor(6);
    const cert = buildNostrRotationCertificate(laterKeys, replacement);
    const rotated = directoryFor(replacement, cert);
    assert.equal(advanceNostrDirectoryPin(pin, rotated).pinnedPqKeyId, replacement.pqKeyId);
    const bare = directoryFor(replacement, { pin, prevPqKeyId: cert.prevPqKeyId, rotationSig: cert.rotationSig });
    const pinnedReplacement = advanceNostrDirectoryPin(pin, bare);
    assert.equal(pinnedReplacement.pinnedPqKeyId, replacement.pqKeyId);
    assert.equal(advanceNostrDirectoryPin(pinnedReplacement, bare), pinnedReplacement);
    assert.throws(() => parseNostrInboxDirectoryRecord(bare), { code: 'E_PINNED_PQ_KEY_MISMATCH' });
});

test('accepts eight contiguous cross-signatures, rejects nine, a broken link or an unrelated anchor', () => {
    const keys = Array.from({ length: 10 }, (_, i) => keysFor(i + 1));
    const links = keys.slice(1).map((key, i) => buildNostrRotationCertificate(keys[i], key));
    const pin = advanceNostrDirectoryPin(null, directoryFor(keys[0]));
    const record = directoryFor(keys[8], { rotationChain: links.slice(0, 8) });
    assert.equal(advanceNostrDirectoryPin(pin, record).pinnedPqKeyId, keys[8].pqKeyId);
    const oversized = resignDirectory(directoryFor(keys[9]), keys[9], { rotationChain: links });
    const shortened = resignDirectory(record, keys[8], { rotationChain: links.slice(1, 8) });
    const broken = resignDirectory(record, keys[8], { rotationChain: [links[0], ...links.slice(2, 8)] });
    const corrupt = resignDirectory(record, keys[8], { rotationChain: [
        { ...links[0], rotationSig: links[1].rotationSig }, ...links.slice(1, 8),
    ] });
    for (const candidate of [oversized, shortened, broken, corrupt]) {
        assert.throws(() => advanceNostrDirectoryPin(pin, candidate), { code: 'E_PINNED_PQ_KEY_MISMATCH' });
    }
});
