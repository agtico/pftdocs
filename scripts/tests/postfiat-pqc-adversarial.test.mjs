// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import express from 'express';
import WebSocket, { WebSocketServer } from 'ws';

import * as pad from '../../src/common/pqc-pad-crypto.mjs';
import * as env from '../../src/common/pqc-envelope.mjs';
import * as mailbox from '../../src/common/pqc-mailbox-drive.mjs';
import * as wallet from '../../src/postfiat/wallet-core.mjs';
import { deriveNostrPqKeys } from '../../src/postfiat/nostr-identity.mjs';
import { buildPrivateShareGiftWrap, getNostrPublicKeyHex, unwrapPrivateShareGiftWrap } from '../../src/postfiat/nostr-private-share.mjs';
import { buildSignedNostrInboxDirectoryEvent, resolvePrivateShareRecipient } from '../../src/postfiat/private-share-workflow.mjs';
import Hash from '../../src/common/common-hash.js';
import Crypto from '../../www/components/chainpad-crypto/crypto.js';
import Block from '../../src/common/outer/login-block.js';
import MergeDrive from '../../src/worker/components/merge-drive.js';
import CPCrypto from '../../lib/crypto.js';
import Registry from '../../lib/storage/pubkey-registry.js';
import HttpWorker from '../../lib/http-worker.js';
import PqcMigration from '../../www/app/postfiat/pqc-migration.js';
import { runBrowserSmoke, runRelaySmoke } from '../pfdocs-pqc-e2e-smoke.mjs';

Hash.setPqcRuntime(pad);
Crypto.setPqcRuntime(pad);
MergeDrive.setPqcRuntime(mailbox);

// Reuse the wallet suite's byte-level fixtures. Require exactly one passing
// case so renaming/deleting a fixture can never yield a vacuous green result.
async function walletRegression(pattern) {
    const file = fileURLToPath(new URL('./postfiat-wallet-core.test.mjs', import.meta.url));
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const { stdout } = await promisify(execFile)(process.execPath,
        ['--test', '--test-reporter=tap', '--test-name-pattern=' + pattern, file], { env, timeout: 30000 });
    assert.match(stdout, /^# pass 1$/m);
}

// The viewer URL supplies the pin and the symmetric credentials independently
// of the two signing identities. No live pad or production credentials are used.
function padFixture() {
    const edit = Hash.getSecrets('pad', Hash.createRandomPqcHash('pad', undefined, '4h'));
    const view = Hash.getSecrets('pad', Hash.getHashes(edit).viewHash);
    const second = pad.deriveDocumentEditKeys({ urlSuite: '4h', editSeed: randomBytes(32) });
    const plaintext = 'signed fixture';
    const sealed = pad.sealChainpadFrame({ suiteId: 1, channelId: view.channel,
        contentKey: view.keys.contentKey, skMldsa87: second.skMldsa87, skEd25519: second.skEd25519, plaintext });
    const opened = pad.openChainpadFrame({ frame: sealed.frame, suiteId: 1, channelId: view.channel,
        contentKey: edit.keys.contentKey, validateKeyBundle: second.validateKeyBundle, vkCommit: second.vkCommit });
    assert.equal(opened.plaintext, plaintext);
    return { edit, view, second, wire: sealed.frameBase64 };
}

test('A1 viewer checks its URL commitment before parsing or opening a frame', () => {
    const { view, second, wire } = padFixture();
    const viewer = Crypto.createEncryptor(view.keys);
    for (const input of [wire, '']) {
        assert.throws(() => viewer.decrypt(input, second.validateKeyBundle), { code: 'E_VALIDATE_KEY_MISMATCH' });
    }
});

test('A2 editor and viewer both reject a correct-channel AEAD frame signed by another identity', () => {
    const { edit, view, wire } = padFixture();
    const reader = Crypto.createEncryptor(view.keys);
    const writer = Crypto.createEncryptor(edit.keys);
    assert.equal(reader.encrypt, undefined);
    assert.equal(reader.decrypt(writer.encrypt('control'), edit.keys.validateKeyBundle), 'control');
    for (const peer of [reader, writer]) {
        assert.throws(() => peer.decrypt(wire, edit.keys.validateKeyBundle, true), { code: 'E_INVALID_MSG' });
    }
});

test('A3 Task Node v2 sender replacement fails at wrap AAD and independently at frame extraContext',
    () => walletRegression('^Task Node Blob v2 fails closed on sender_sig stripping'));

test('A4 a pinned wallet retains its PQ identity across empty and v1-only directory replies', async t => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    t.after(() => { for (const ws of server.clients) ws.terminate(); return new Promise(r => server.close(r)); });
    let events = [], queries = 0;
    server.on('connection', ws => ws.on('message', data => {
        const [op, subscription] = JSON.parse(data);
        if (op !== 'REQ') return;
        queries++;
        for (const event of events) ws.send(JSON.stringify(['EVENT', subscription, event]));
        ws.send(JSON.stringify(['EOSE', subscription]));
    }));
    const options = { relayUrls: ['ws://127.0.0.1:' + server.address().port],
        mnemonic: wallet.createMnemonic(), origin: 'https://example.test' };
    const pqKeys = deriveNostrPqKeys({ nostrSigRoot: randomBytes(32), nostrKemRoot: randomBytes(32), kemEpoch: 1 });
    const modern = await buildSignedNostrInboxDirectoryEvent({ ...options, pqKeys });
    const legacy = await buildSignedNostrInboxDirectoryEvent(options);
    const pinStore = new Map();
    const address = modern.directory.walletAddress;
    const lookup = () => resolvePrivateShareRecipient(address, { relayUrls: options.relayUrls, pinStore,
        WebSocketImpl: WebSocket, timeoutMs: 2000, allowClassicalFallback: true });
    events = [modern.event];
    assert.equal((await lookup()).pqKeyId, pqKeys.pqKeyId);
    for (const reply of [[], [legacy.event]]) {
        events = reply;
        await assert.rejects(lookup(), { code: 'E_PINNED_PQ_KEY_MISSING' });
        assert.equal(pinStore.get(address).pinnedPqKeyId, pqKeys.pqKeyId);
    }
    assert.equal(queries, 3);
});

test('A5 legacy tombstone plaintext and signed ciphertext exclude new document credentials', () => {
    const keys = pad.deriveDocumentEditKeys({ urlSuite: '4h', editSeed: randomBytes(32) });
    const old = Hash.getSecrets('pad', Hash.createRandomHash('pad'));
    const sender = mailbox.createAccountIdentityKeypair({});
    const metadata = { type: 'PFTDOCS_UPGRADE_TOMBSTONE', upgradedAt: new Date().toISOString(),
        targetSuite: '4h', newDocTitle: 'Research notes', deliveryChannel: 'pqc-mailbox', senderKeyId: sender.keyId };
    const needles = [];
    const keyStrings = new Set([keys.editKeyStr, keys.viewKeyStr]);
    for (const field of ['editSeed', 'editKeyStr', 'viewSeed', 'viewKeyStr', 'contentKey', 'validateKeyBundle']) {
        assert.ok(keys[field]?.length, field);
        const bytes = Buffer.from(keys[field]);
        needles.push(bytes);
        const base64 = bytes.toString('base64');
        const hex = bytes.toString('hex');
        for (const value of [base64, base64.replace(/=+$/, ''), bytes.toString('base64url'),
            base64.replaceAll('+', '-').replaceAll('/', '_'), hex, hex.toUpperCase()]) keyStrings.add(value);
    }
    for (const value of keyStrings) needles.push(Buffer.from(value));
    function assertNoKeys(bytes) {
        for (const needle of needles) assert.ok(!bytes.includes(needle), 'document credential in tombstone');
    }
    // Verify production Lane 3H tombstone builder and zero-leak guard directly.
    const forbiddenSecrets = [...needles];
    const tombstone = PqcMigration.buildEncryptedV2Tombstone({
        oldHref: '/pad/#/2/pad/',
        upgradedAt: metadata.upgradedAt,
        newDocTitle: metadata.newDocTitle,
        newSuite: '4h',
        deliveryChannel: metadata.deliveryChannel,
        senderKeyId: metadata.senderKeyId,
        forbiddenSecrets,
    });
    const json = JSON.stringify(tombstone);
    assert.equal(tombstone.type, PqcMigration.PFTDOCS_UPGRADE_TOMBSTONE_TYPE);
    const parsedTombstone = PqcMigration.parseUpgradeTombstone(json);
    assert.equal(parsedTombstone.type, PqcMigration.PFTDOCS_UPGRADE_TOMBSTONE_TYPE);
    assert.equal(parsedTombstone.newSuite, '4h');
    assert.equal(parsedTombstone.senderKeyId, metadata.senderKeyId);
    assertNoKeys(Buffer.from(json));
    const wire = Crypto.createEncryptor(old.keys).encrypt(json);
    const ro = Hash.getSecrets('pad', Hash.getViewHashFromKeys(old));
    assert.equal(Crypto.createEncryptor(ro.keys).decrypt(wire, old.keys.validateKey), json);
    const binary = Buffer.from(wire, 'base64');
    assertNoKeys(Buffer.from(wire));
    assertNoKeys(binary);
    for (const part of binary.subarray(64).toString().split('|')) assertNoKeys(Buffer.from(part, 'base64'));
    assert.throws(() => PqcMigration.buildEncryptedV2Tombstone({
        newDocTitle: '/pad/#/4h/pad/edit/example/',
        forbiddenSecrets,
    }), { code: 'E_TOMBSTONE_KEY_LEAK' });
    assert.throws(() => PqcMigration.buildEncryptedV2Tombstone({
        note: '/pad/#/4h/pad/view/example/',
        forbiddenSecrets,
    }), { code: 'E_TOMBSTONE_KEY_LEAK' });
    for (const value of keyStrings) {
        assert.throws(() => PqcMigration.buildEncryptedV2Tombstone({
            newDocTitle: value,
            forbiddenSecrets,
        }), { code: 'E_TOMBSTONE_KEY_LEAK' });
    }
});

test('A6 HTTP CAS returns the latest authenticated record, client detects rollback, signature binds context', async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pftdocs-3i-block-'));
    const crypto = await CPCrypto.init();
    const registry = await Registry.init(path.join(dir, 'registry'));
    const app = express();
    app.use(express.json());
    HttpWorker.installPqcRoutes(app, () => ({ root: dir, registry, crypto }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await rm(dir, { recursive: true, force: true });
    });
    const versions = new Map();
    const client = Block.createV2Client({ core: wallet, pqc: env,
        origin: 'http://127.0.0.1:' + server.address().port, store: {
            getLastSeenBlockVersion: id => versions.get(id) || 0,
            rememberBlockVersion: (id, version) => versions.set(id, version),
        } });
    const access = client.access(randomBytes(32));
    const old = client.seal(access, 1, { title: 'original' });
    const latest = client.seal(access, 2, { title: 'latest' });
    await client.put(access, old);
    await client.put(access, latest);
    await assert.rejects(client.put(access, old), err => {
        assert.equal(err.status, 409);
        assert.deepEqual(err.data.latestBlock, latest);
        assert.equal(err.latest.title, 'latest');
        return true;
    });
    const message = env.concatBytes(env.u8(1), env.LP(access.blockLocator), env.u64(2),
        env.LP(Buffer.from(latest.aeadFrame, 'base64')));
    const verify = ctx => crypto.verifyPqcDetached(1, 'pftdocs-pqc-v1:' + ctx, message,
        Buffer.from(latest.sig, 'base64'), access.blockAuthBundle.raw);
    assert.equal(verify('login-block'), true);
    assert.equal(verify('upload-cookie'), false);
    const locator = access.blockLocator;
    await writeFile(path.join(dir, 'blocks', locator.slice(0, 2), locator), JSON.stringify(old));
    await assert.rejects(client.read(access), { code: 'E_BLOCK_ROLLBACK' });
    assert.equal(versions.get(locator), 2);
});

test('A7 independent KEM epochs protect Nostr, Task Node and mailbox while the drive remains readable', () => {
    const walletAddress = 'rKxpJQ6hLWYbo7p1oo7WHjrcrRFv1TUQeC';
    const driveRootSecret = wallet.generateDriveRootSecret();
    const roots = wallet.deriveDriveRootSubkeys({ driveRootSecret, walletAddress });
    const drive = { envelopeSuite: 1, frameType: 3, channelId: 'drive', plaintext: Buffer.from('drive entry') };
    const driveFrame = env.encryptAeadFrame({ ...drive, masterSymKey: roots.driveSymKey });
    function derive(seed, epoch) {
        const kem = wallet.deriveEpochKemSubkeys({ epochKemSeed: seed, epoch, walletAddress });
        const account = wallet.deriveAccountIdentityBundle({ driveRootSubkeys: roots, epochKemSubkeys: kem });
        return {
            account: { bundle: account.publicKeyBundle, skMlkem1024: account.kem.mlkem1024.secretKey,
                skX25519: account.kem.x25519.secretKey },
            nostr: deriveNostrPqKeys({ nostrSigRoot: roots.nostrSigRoot, nostrKemRoot: kem.nostrKemRoot, kemEpoch: epoch }),
            task: wallet.deriveTaskNodeKeyBundle({ taskNodeSigRoot: roots.taskNodeSigRoot,
                taskNodeKemRoot: kem.taskNodeKemRoot, epoch }),
        };
    }
    const sender = derive(randomBytes(32), 1);
    const mailboxSender = mailbox.createAccountIdentityKeypair({});
    const recipientPrivateKeyHex = randomBytes(32).toString('hex');
    function seal(keys, text) {
        return {
            account: mailbox.sealInternalMailboxMessage({ recipientBundle: keys.account.bundle,
                senderKeys: mailboxSender, includeSenderBundle: true, msgType: 'NOTE', body: { text } }).wireString,
            nostr: buildPrivateShareGiftWrap({ senderPrivateKeyHex: randomBytes(32).toString('hex'),
                recipientPublicKeyHex: getNostrPublicKeyHex(recipientPrivateKeyHex), senderPqKeys: sender.nostr,
                recipientBundle: keys.nostr.bundle, payload: { href: '/pad/#/4h/pad/view/fixture/', title: text } }).giftWrap,
            task: wallet.encryptTaskNodeBlobV2({ plaintext: text, senderBundle: sender.task.publicKeyBundle,
                senderSkMldsa87: sender.task.sig.mldsa87.secretKey, senderSkEd25519: sender.task.sig.ed25519.secretKey,
                recipientBundles: [keys.task.publicKeyBundle] }),
            // Retain the public identities only. A wrong secret must fail AEAD even
            // if the recipient can select the original shard by its real key ID.
            mailboxPublic: keys.account.bundle, nostrPublic: keys.nostr.canonicalPublicKeyBundle,
            taskPublic: keys.task.publicKeyBundle,
        };
    }
    function readers(ct, keys) {
        return [
            () => mailbox.openInternalMailboxMessage({ wireString: ct.account, recipientBundle: ct.mailboxPublic,
                recipientKeys: keys.account, replayStore: env.createReplayCache() }).body.text,
            () => unwrapPrivateShareGiftWrap({ giftWrap: ct.nostr, recipientPrivateKeyHex,
                recipientPqKeys: { ...keys.nostr, canonicalPublicKeyBundle: ct.nostrPublic },
                replayStore: env.createReplayCache() }).envelope.payload.title,
            () => wallet.decryptTaskNodeBlobV2({ blob: ct.task, senderBundle: sender.task.publicKeyBundle,
                recipientBundle: ct.taskPublic, recipientSkMlkem1024: keys.task.kem.mlkem1024.secretKey,
                recipientSkX25519: keys.task.kem.x25519.secretKey }).plaintext,
        ];
    }
    const rotated = wallet.rotateKemEpoch(wallet.createKemEpochState({ epoch: 1 }));
    const seed = epoch => rotated.activeKemEpochs.find(e => e.epoch === epoch).seed;
    const first = seal(derive(seed(1), 1), 'epoch one');
    const second = seal(derive(seed(2), 2), 'epoch two');
    for (const open of readers(first, derive(seed(1), 1))) assert.equal(open(), 'epoch one');
    const erased = wallet.eraseKemEpoch(rotated, 1);
    assert.equal(erased.erased, true);
    assert.deepEqual(erased.state.activeKemEpochs.map(e => e.epoch), [2]);
    assert.ok(seed(1).every(byte => byte === 0));
    for (const candidate of [seed(1), seed(2), driveRootSecret]) {
        for (const open of readers(first, derive(candidate, 1))) assert.throws(open, { code: 'E_DECRYPT_FAILED' });
    }
    for (const open of readers(second, derive(erased.state.activeKemEpochs[0].seed, 2))) assert.equal(open(), 'epoch two');
    const recovered = wallet.deriveDriveRootSubkeys({ driveRootSecret, walletAddress });
    const { plaintext } = env.decryptAeadFrame({ frame: driveFrame, expectedEnvelopeSuite: 1, expectedFrameType: 3,
        channelId: drive.channelId, masterSymKey: recovered.driveSymKey });
    assert.equal(Buffer.from(plaintext).toString(), 'drive entry');
});

test('A7 acknowledged classical share survives concurrent drive merges in both orders', () => {
    const common = { channel: randomBytes(16).toString('hex'), href: '/pad/#' + Hash.createRandomPqcHash('pad') };
    const share = type => ({ ...common, epochProvenance: mailbox.transitionEpochProvenance('local-only',
        { type, envelopeSuite: type === 'CLASSICAL_SHARE' ? 0 : 1, recipientKeyId: 'peer' }) });
    const classical = { a: share('CLASSICAL_SHARE') }, pq = { b: share('PQ_SHARE') };
    assert.equal(classical.a.epochProvenance, 'not-protected');
    assert.equal(pq.b.epochProvenance, 'shared-pq');
    for (const [local, other] of [[classical, pq], [pq, classical]]) {
        const merged = MergeDrive.mergeDriveSnapshots(local, other);
        const again = MergeDrive.mergeDriveSnapshots(merged, pq);
        assert.deepEqual(Object.values(again).map(entry => entry.epochProvenance), ['not-protected']);
    }
});

test('A8 Chromium editors and read-only viewer converge with bounded sync and PQC transport latency', async t => {
    const metrics = await runBrowserSmoke();
    t.diagnostic(JSON.stringify(metrics));
    // ChainPad.js:63 draws sync jitter from Uniform(0, 2 * avgSyncMilliseconds) = [0, 1000 ms)
    // at avgSyncMilliseconds = 500; verify both median/p95 sync convergence and post-sync PQC transport p95.
    assert.equal(metrics.avgSyncMilliseconds, 500);
    assert.equal(metrics.wireOverheadBytes, 4753);
    assert.ok(metrics.p50Ms <= 600, 'p50 local edit to remote DOM was ' + metrics.p50Ms.toFixed(1) + ' ms');
    assert.ok(metrics.p95Ms <= 1150, 'p95 local edit to remote DOM was ' + metrics.p95Ms.toFixed(1) + ' ms');
    assert.ok(metrics.cryptoTransportP95Ms <= 250,
        'p95 post-sync PQC sign+WS+verify+DOM was ' + metrics.cryptoTransportP95Ms.toFixed(1) + ' ms');
});

test('first-contact v2 Kind 1059 round-trips through a loopback WebSocket relay at exactly 40 KiB', async () => {
    const { loopback, eventBytes } = await runRelaySmoke(true);
    assert.equal(eventBytes, 40960);
    assert.equal(loopback.returnedBytes, eventBytes, JSON.stringify(loopback));
    assert.ok(loopback.accepted && loopback.unwrapped);
});

test('legacy /1/ and /2/ reader keys decrypt and /3/ hidden URLs resolve to the stored pad channel', () => {
    const v1 = Hash.getEditHashFromKeys({ version: 1, channel: Hash.createChannelId(), keys: Crypto.createEditCryptor() });
    const v2 = Hash.createRandomHash('pad');
    for (const hash of [v1, v2]) {
        const editor = Hash.getSecrets('pad', hash);
        const reader = Hash.getSecrets('pad', Hash.getViewHashFromKeys(editor));
        const hidden = Hash.getHiddenHashFromKeys('pad', reader, { view: true });
        const parsed = Hash.parseTypeHash('pad', hidden);
        assert.equal(parsed.version, 3);
        assert.equal(parsed.channel, editor.channel);
        const stored = new Map([[reader.channel, reader.keys]]);
        const text = 'legacy ' + editor.version;
        const wire = Crypto.createEncryptor(editor.keys).encrypt(text);
        assert.equal(Crypto.createEncryptor(stored.get(parsed.channel)).decrypt(wire, editor.keys.validateKey), text);
    }
});

test('legacy wallet login block and v1 ENC_X25519_XCHACHA20P1305 Task Node blob decrypt', async () => {
    const keys = Block.genkeys(randomBytes(64));
    const body = { User_hash: Hash.createRandomHash('drive') };
    const frame = Block.encrypt(0, JSON.stringify(body), keys);
    assert.equal(frame[0], 0);
    assert.deepEqual(Block.decrypt(frame, keys), body);
    const mnemonic = wallet.createMnemonic();
    const recipient = await wallet.deriveTaskNodeX25519KeypairFromMnemonic(mnemonic);
    const blob = await wallet.encryptTaskNodePayloadForTests({ plaintext: 'legacy task',
        recipientPublicKeys: [await wallet.encodeTaskNodePublicKey(recipient.publicKey)] });
    assert.equal(blob.version, 1);
    assert.equal(blob.enc, 'ENC_X25519_XCHACHA20P1305');
    assert.equal(await wallet.decryptTaskNodePayload({ blob, mnemonic }), 'legacy task');
});
