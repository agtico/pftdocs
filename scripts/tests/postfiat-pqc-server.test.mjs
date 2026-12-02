// SPDX-License-Identifier: AGPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import Fs from 'node:fs/promises';
import os from 'node:os';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import Express from 'express';
import nacl from 'tweetnacl';
import wallet from 'ripple-keypairs';
import Registry from '../../lib/storage/pubkey-registry.js';
import CPCrypto from '../../lib/crypto.js';
import HK from '../../lib/hk-util.js';
import HttpWorker from '../../lib/http-worker.js';
import BlobStore from '../../lib/storage/blob.js';
import Util from '../../lib/common-util.js';
import * as P from '../../src/common/pqc-provider.mjs';
import { encodePublicKeyBundle, computeKeyId, signBundleDetached, encryptAeadFrame,
    u8, u64, LP, LP16, concatBytes } from '../../src/common/pqc-envelope.mjs';

const crypto = await CPCrypto.init();
const b64 = bytes => Buffer.from(bytes).toString('base64');
const domain = 'pftdocs-pqc-v1:';
const channelId = randomBytes(16).toString('hex');
const locator = randomBytes(32).toString('base64url');
function identity(bundleSuite, keyRole) {
    const dsa = P.mlDsa87KeyGen(randomBytes(32));
    const ed = bundleSuite === 1 ? P.ed25519KeyGen(randomBytes(32)) : {};
    const kem = [1, 3, 4, 6].includes(keyRole);
    const raw = encodePublicKeyBundle({ bundleSuite, keyRole, pkMldsa87: dsa.publicKey, pkEd25519: ed.publicKey,
        pkMlkem1024: kem ? P.mlKem1024KeyGen(randomBytes(64)).publicKey : undefined,
        pkX25519: kem && bundleSuite === 1 ? P.x25519KeyGen(randomBytes(32)).publicKey : undefined });
    const { keyIdStr: keyId, keyIdBytes } = computeKeyId(raw);
    const sign = (ctx, message) => signBundleDetached({ bundleSuite, message, ctx: domain + ctx,
        skMldsa87: dsa.secretKey, skEd25519: ed.secretKey });
    return { raw, keyId, keyIdBytes, bundleSuite, sign, bundle: b64(raw) };
}
const account = identity(1, 1);
const auth = identity(2, 5);
const doc = identity(2, 2);
const form = identity(1, 3);
const requestData = (id, scope) => ({ bundleBytes: id.raw, keyId: id.keyId, ...scope });
async function temp(t) {
    const root = await Fs.mkdtemp(path.join(os.tmpdir(), 'pftdocs-pqc-'));
    t.after(() => Fs.rm(root, { recursive: true, force: true }));
    return root;
}
function aead(suite, type, channel, text, extraContext) {
    return encryptAeadFrame({ envelopeSuite: suite, frameType: type, channelId: channel, extraContext,
        masterSymKey: randomBytes(32), plaintext: Buffer.from(text) });
}
function chainFrame(key, type, channel) {
    const frame = aead(key.bundleSuite, type, channel, 'patch');
    const msg = concatBytes(u8(1), u8(key.bundleSuite), u8(type), LP(channel), LP(frame));
    return concatBytes(u8(type), LP(frame), LP16(key.sign('chainpad-msg', msg)));
}

test('registry validates addresses, size, canonical encoding, cap, and permanent verification stubs', async t => {
    const dir = await temp(t);
    const registry = await Registry.init(dir);
    const args = requestData(account, { accountId: locator });
    const put = changes => registry.registerBundle({ ...args, ...changes });
    await assert.rejects(put({ keyId: '/'.repeat(64) }), { code: 'E_INVALID_KEY_ID' });
    await assert.rejects(put({ keyId: auth.keyId }), { code: 'E_PUBKEY_MISMATCH' });
    await assert.rejects(put({ bundleBytes: Buffer.alloc(8193) }), { code: 'E_INVALID_BUNDLE_SIZE' });
    await assert.rejects(put({ bundleBytes: Buffer.concat([account.raw, Buffer.of(1)]) }), { code: 'E_INVALID_BUNDLE' });
    assert.equal((await put({})).bundle, account.bundle);
    assert.equal((await put({})).bundle, account.bundle);
    assert.deepEqual(await Fs.readFile(path.join(dir, account.keyId.slice(0, 2), account.keyId)), Buffer.from(account.raw));
    await assert.rejects(put({ accountId: 'another' }), { code: 'E_PUBKEY_OWNER_CONFLICT' });
    // Simultaneous registrations contend for the remaining fifteen slots.
    const candidates = Array.from({ length: 16 }, () => identity(2, 4));
    const results = await Promise.allSettled(candidates.map(id => registry.registerBundle(requestData(id, { accountId: locator }))));
    const failures = results.filter(r => r.status === 'rejected');
    assert.equal(failures.length, 1);
    assert.equal(failures[0].reason.code, 'E_PUBKEY_CAP_EXCEEDED');
    assert.equal(failures[0].reason.status, 409);
    const signed = Buffer.from('historical message');
    const signature = account.sign('history', signed);
    await registry.retireAccountBundle(locator, account.keyId);
    const reopened = await Registry.init(dir);
    const stub = await reopened.getBundle(account.keyId);
    assert.equal(stub.retired, true);
    assert.deepEqual(Object.keys(stub).sort(),
        ['bundleSuite', 'keyId', 'keyRole', 'pkEd25519', 'pkMldsa87', 'retired', 'retiredAt'].sort());
    assert.equal(crypto.verifyPqcDetached(1, domain + 'history', signed, signature, stub), true);
    await assert.rejects(put({}), { code: 'E_PUBKEY_RETIRED' });
    await reopened.registerBundle(requestData(candidates[results.findIndex(r => r.status === 'rejected')], { accountId: locator }));
    assert.equal((await reopened.listAccountBundles(locator)).filter(b => !b.retired).length, 16);
    assert.deepEqual(await reopened.retireAccountBundle(locator, account.keyId), stub);
});

test('channel and form keys have one-to-one scope and purge on deletion', async t => {
    const registry = await Registry.init(await temp(t));
    for (const key of [doc, form]) {
        await assert.rejects(registry.registerBundle(requestData(key, { accountId: locator })));
        await registry.registerBundle(requestData(key, { channelId }));
        assert.equal((await registry.getChannelBundle(channelId)).bundle, key.bundle);
        const other = key === doc ? form : doc;
        await assert.rejects(registry.registerBundle(requestData(other, { channelId })), { code: 'E_CHANNEL_KEY_CONFLICT' });
        const store = { removeChannel: (id, cb) => cb(), archiveChannel: (id, reason, cb) => cb() };
        Registry.attachChannelLifecycle(store, (id, cb) => registry.purgeChannelBundle(id).then(cb, cb));
        await promisify(store.removeChannel)(channelId);
        await assert.rejects(registry.getBundle(key.keyId), { status: 404 });
    }
});

test('hybrid and strict detached verification, validateKey discrimination, and checkpoint framing', () => {
    const ed = nacl.sign.keyPair();
    const msg = Buffer.from('hello');
    assert.ok(HK.isValidValidateKeyString(b64(ed.publicKey)));
    assert.equal(HK.isPqcValidateKeyString(b64(ed.publicKey)), false);
    assert.ok(crypto.detachedVerify(msg, nacl.sign.detached(msg, ed.secretKey), ed.publicKey));
    assert.deepEqual(Buffer.from(crypto.open(nacl.sign(msg, ed.secretKey), ed.publicKey)), msg);
    assert.equal(HK.isValidValidateKeyString(b64(Buffer.alloc(33))), false);
    assert.equal(HK.isValidValidateKeyString(b64(Buffer.alloc(4236))), false);
    assert.equal(HK.isCheckpoint('cp|abcd|ciphertext'), true);
    for (const key of [form, doc]) {
        const sig = key.sign('test', msg);
        assert.ok(crypto.verifyPqcDetached(key.bundleSuite, domain + 'test', msg, sig, key.raw));
        assert.equal(crypto.verifyPqcDetached(3 - key.bundleSuite, domain + 'test', msg, sig, key.raw), false);
        assert.equal(crypto.verifyPqcDetached(key.bundleSuite, domain + 'other', msg, sig, key.raw), false);
        for (const idx of [20, sig.length - 1]) {
            const tampered = sig.slice();
            tampered[idx] ^= 1;
            assert.equal(crypto.verifyPqcDetached(key.bundleSuite, domain + 'test', msg, tampered, key.raw), false);
        }
        assert.ok(HK.isValidValidateKeyString(key.bundle));
        assert.ok(HK.isValidValidateKeyString(key.keyId));
        for (const type of [1, 2]) {
            const frame = chainFrame(key, type, channelId);
            assert.equal(HK.isPqcCheckpointFrame(frame), type === 2);
            assert.equal(HK.isCheckpoint(b64(frame)), type === 2);
            assert.equal(crypto.parsePqcChainpadFrame(frame).frameType, type);
            assert.equal(crypto.parsePqcChainpadFrame(frame.slice(0, -1)), null);
            assert.equal(HK.isCheckpoint(b64(concatBytes(frame, u8(0)))), false);
        }
    }
});

async function serve(t) {
    const dir = await temp(t);
    const root = Registry.storageRoot(path.join(dir, 'archive'));
    const registry = await Registry.init(path.join(root, 'pubkey_registry'));
    const sessions = {};
    const blobStore = await promisify(BlobStore.create)({ blobStagingPath: dir, blobPath: path.join(dir, 'blobs'),
        archivePath: path.join(dir, 'archive'), getSession: key => sessions[key] });
    const app = Express();
    app.use(Express.json({ limit: '2mb' }));
    const svc = { root, staging: dir, registry, crypto, maxUploadSize: 10000, registrationToken: 'test-invite' };
    HttpWorker.installPqcRoutes(app, () => svc, (req, res) => HttpWorker.legacyUpload(req, res, crypto, { blobStore }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const request = async (url, method = 'GET', body, headers) => {
        const res = await fetch('http://127.0.0.1:' + server.address().port + url, { method,
            headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json() };
    };
    return { request, registry, dir, sessions, blobStore };
}
const blockUrl = '/block/v2/' + locator.slice(0, 2) + '/' + locator;
function block(key, ver) {
    const frame = aead(key.bundleSuite, 5, locator, 'wrapped block', u64(ver));
    const sig = key.sign('login-block-v2', concatBytes(u8(key.bundleSuite), LP(locator), u64(ver), LP(frame)));
    return { blockVersion: ver, aeadFrame: b64(frame), blockAuthBundle: key.bundle, sig: b64(sig) };
}
test('HTTP block pins its author, authenticates reads, and serializes competing CAS writes', async t => {
    const { request } = await serve(t);
    assert.deepEqual((await request(blockUrl, 'POST', block(auth, 2))).body,
        { error: 'E_BLOCK_VERSION_CONFLICT', currentVersion: 0, latestBlock: null });
    const first = block(auth, 1);
    assert.equal((await request(blockUrl, 'PUT', first)).status, 200);
    assert.equal((await request(blockUrl)).status, 403);
    const timestamp = Date.now();
    const headers = { 'X-PQC-Timestamp': String(timestamp), 'X-PQC-Signature':
        b64(auth.sign('login-block-v2', concatBytes(LP('GET'), LP(locator), u64(timestamp)))) };
    assert.deepEqual((await request(blockUrl, 'GET', undefined, headers)).body, first);
    const next = [block(auth, 2), block(auth, 2)];
    const writes = await Promise.all(next.map(record => request(blockUrl, 'PUT', record)));
    assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
    const winner = writes.find(r => r.status === 200).body;
    assert.deepEqual(writes.find(r => r.status === 409).body,
        { error: 'E_BLOCK_VERSION_CONFLICT', currentVersion: 2, latestBlock: winner });
    const fake = block(identity(2, 5), 2);
    assert.equal((await request(blockUrl, 'POST', fake)).status, 403);
    assert.equal((await request(blockUrl, 'PUT', { ...first, blockVersion: 3 })).status, 403);
    assert.equal((await request(blockUrl.replace('/' + locator.slice(0, 2) + '/', '/zzx/'), 'PUT', first)).status, 400);
    assert.equal((await request('/block/v2/zz/%2e%2e%2fsecret', 'PUT', first)).status, 400);
    assert.deepEqual((await request(blockUrl, 'GET', undefined, headers)).body, winner);
});

test('HTTP wallet salt creation, authenticated rotation, replay rejection, and bounded lookups', async t => {
    const { request } = await serve(t);
    const kp = wallet.deriveKeypair(wallet.generateSeed({ algorithm: 'secp256k1' }));
    const walletAddress = wallet.deriveAddress(kp.publicKey);
    const id = createHash('sha384').update(LP(domain + 'salt-index')).update(LP(walletAddress)).digest('base64url');
    const url = '/block/v2/salt/' + id;
    function saltRecord(key, saltVersion) {
        const salt = randomBytes(32);
        const message = concatBytes(LP(domain + 'salt-record'), LP(id), u64(saltVersion), u8(key.bundleSuite),
            LP(salt), LP(key.keyIdBytes));
        return { message, record: { blockAuthBundle: key.bundle, passphraseSalt: b64(salt),
            suiteId: key.bundleSuite, saltVersion } };
    }
    const { record, message } = saltRecord(auth, 1);
    const first = { ...record, walletAddress, registrationToken: 'test-invite', walletPublicKey: kp.publicKey,
        walletSig: wallet.sign(Buffer.from(message).toString('hex'), kp.privateKey) };
    assert.equal((await request(url)).status, 404);
    assert.equal((await request(url, 'POST', { ...first, registrationToken: '' })).status, 403);
    assert.equal((await request(url, 'POST', { ...first, walletSig: '00' })).status, 403);
    assert.equal((await request(url, 'POST', first)).status, 200);
    const rotated = identity(1, 5);
    const second = saltRecord(rotated, 2);
    const change = { ...second.record, sig: b64(auth.sign('salt-record', second.message)) };
    assert.equal((await request(url, 'PUT', { ...change, sig: b64(rotated.sign('salt-record', second.message)) })).status, 403);
    assert.equal((await request(url, 'PUT', change)).status, 200);
    assert.equal((await request(url, 'PUT', change)).status, 403);
    assert.deepEqual((await request(url)).body, { suiteId: 1, passphraseSalt: change.passphraseSalt });
    let last;
    for (let i = 0; i < 60; i++) { last = await request(url); }
    assert.equal(last.status, 429);
});

test('HTTP registry authorization, PQ staged uploads, single-use cookies, and Ed25519 upload compatibility', async t => {
    const { request, dir, sessions, blobStore } = await serve(t);
    await request(blockUrl, 'PUT', block(auth, 1));
    const register = concatBytes(LP('register'), LP(locator), LP(account.keyId));
    const registration = { accountId: locator, keyId: account.keyId, bundle: account.bundle,
        sig: b64(auth.sign('pubkey-registry', register)), bundleSig: b64(account.sign('pubkey-registry', register)) };
    assert.equal((await request('/pubkey-registry', 'POST', { ...registration, sig: registration.bundleSig })).status, 403);
    assert.equal((await request('/pubkey-registry', 'POST', registration)).status, 200);
    assert.equal((await request('/pubkey-registry/' + account.keyId)).body.bundle, account.bundle);
    const size = 4;
    const timestamp = Date.now();
    const begin = { keyId: account.keyId, size, timestamp, sig: b64(account.sign('upload-start',
        concatBytes(LP(account.keyId), u64(size), u64(timestamp)))) };
    const started = await request('/upload-blob/cookie', 'POST', begin);
    assert.equal(started.status, 200);
    assert.equal((await request('/upload-blob/cookie', 'POST', begin)).status, 409);
    const chunk = (cookie, text) => ({ keyId: account.keyId, chunk: b64(Buffer.from(text)), cookie,
        sig: b64(account.sign('upload-cookie', Buffer.from(cookie))) });
    const first = chunk(started.body.cookie, 'ab');
    assert.equal((await request('/upload-blob', 'POST', { ...first, sig: begin.sig })).status, 403);
    const results = await Promise.all([first, first].map(r => request('/upload-blob', 'POST', r)));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 403]);
    const second = chunk(results.find(r => r.status === 200).body.cookie, 'cd');
    assert.equal((await request('/upload-blob', 'POST', { ...second, chunk: b64(Buffer.from('cde')) })).status, 400);
    assert.equal((await request('/upload-blob', 'POST', second)).status, 200);
    assert.equal(await Fs.readFile(path.join(dir, account.keyId.slice(0, 2), account.keyId), 'utf8'), 'abcd');
    const retire = concatBytes(LP('retire'), LP(locator), LP(account.keyId));
    assert.equal((await request('/pubkey-registry', 'POST', { accountId: locator, keyId: account.keyId,
        action: 'retire', sig: b64(auth.sign('pubkey-registry', retire)) })).body.retired, true);
    assert.equal((await request('/upload-blob', 'POST', second)).status, 403);

    const ed = nacl.sign.keyPair();
    const edPublic = b64(ed.publicKey);
    const safeKey = Util.escapeKeyCharacters(edPublic);
    sessions[safeKey] = { currentUploadSize: 0, pendingUploadSize: 2 };
    const cookie = await promisify(blobStore.uploadCookie)(safeKey);
    const legacy = { edPublic, sig: b64(nacl.sign(Buffer.from(cookie), ed.secretKey)), chunk: b64(Buffer.from('ok')) };
    assert.equal((await request('/upload-blob', 'POST', legacy)).status, 200);
    assert.equal((await request('/upload-blob', 'POST', legacy)).status, 403);
    assert.equal(await Fs.readFile(path.join(dir, safeKey.slice(0, 2), safeKey), 'utf8'), 'ok');
});

test('DB worker IPC verifies scoped channel frames, RPC signatures, and legacy signed messages', async t => {
    const dir = await temp(t);
    const worker = fork(new URL('../../lib/workers/db-worker.js', import.meta.url), [],
        { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [] });
    t.after(async () => { const exit = once(worker, 'exit'); worker.kill(); await exit; });
    let seq = 1;
    function rpc(command, data = {}) {
        const txid = String(seq++);
        return new Promise((resolve, reject) => {
            function receive(msg) {
                if (msg.txid !== txid) { return; }
                worker.off('message', receive);
                if (msg.error) { return reject(new Error(String(msg.error))); }
                resolve(msg.value);
            }
            worker.on('message', receive);
            worker.send({ command, txid, pid: process.pid, ...data });
        });
    }
    const config = Object.fromEntries(['pinPath', 'blockPath', 'filePath', 'archivePath', 'taskPath',
        'blobPath', 'blobStagingPath'].map(k => [k, path.join(dir, k)]));
    await rpc('INIT', { config });
    await rpc('REGISTER_BUNDLE', { data: { channelId, keyId: doc.keyId, bundle: doc.bundle } });
    const frame = { msg: b64(chainFrame(doc, 2, channelId)), key: doc.keyId, channel: channelId };
    await rpc('INLINE', frame);
    await rpc('INLINE', { ...frame, key: doc.bundle });
    await assert.rejects(rpc('INLINE', { ...frame, channel: 'f'.repeat(32) }));
    const bad = Buffer.from(frame.msg, 'base64');
    bad[0] = 1;
    await assert.rejects(rpc('INLINE', { ...frame, msg: b64(bad) }));
    const logDir = path.join(config.filePath, channelId.slice(0, 2));
    await Fs.mkdir(logDir, { recursive: true });
    const lines = ['legacy', frame.msg, b64(chainFrame(doc, 1, channelId))].map(
        msg => JSON.stringify([0, 'user', 'MSG', channelId, msg]) + '\n');
    await Fs.writeFile(path.join(logDir, channelId + '.ndjson'), lines.join(''));
    const index = await rpc('COMPUTE_INDEX', { channel: channelId });
    assert.deepEqual(index.cpIndex, [{ offset: Buffer.byteLength(lines[0]), line: 2 }]);
    await rpc('PURGE_CHANNEL_BUNDLE', { channel: channelId });
    await assert.rejects(rpc('GET_BUNDLE', { keyId: doc.keyId }));

    await rpc('REGISTER_BUNDLE', { data: { accountId: locator, keyId: account.keyId, bundle: account.bundle } });
    const msg = 'signed RPC';
    const detached = { msg, key: account.keyId, sig: b64(account.sign('rpc', Buffer.from(msg))) };
    await rpc('DETACHED', detached);
    await assert.rejects(rpc('DETACHED', { ...detached, msg: 'changed' }));
    await rpc('RETIRE_ACCOUNT_BUNDLE', { accountId: locator, keyId: account.keyId });
    assert.equal((await rpc('LIST_ACCOUNT_BUNDLES', { accountId: locator }))[0].retired, true);
    await assert.rejects(rpc('DETACHED', detached));
    const ed = nacl.sign.keyPair();
    const key = b64(ed.publicKey);
    await rpc('INLINE', { key, msg: b64(nacl.sign(Buffer.from(msg), ed.secretKey)) });
    const sig = b64(nacl.sign.detached(Buffer.from(msg), ed.secretKey));
    await rpc('DETACHED', { msg, key, sig });
    await assert.rejects(rpc('DETACHED', { msg: 'changed', key, sig }));
    await assert.rejects(rpc('DETACHED', { msg, key, sig: b64(Buffer.alloc(63)) }));
});

test('separate HTTP worker processes commit a single winning block revision', async t => {
    const dir = await temp(t);
    await Fs.mkdir(path.join(dir, "www"));
    async function start(name) {
        const socketPath = path.join(dir, name);
        const env = { httpAddress: '127.0.0.1', httpPort: socketPath, httpUnsafeOrigin: 'http://localhost',
            permittedEmbedders: 'http://localhost', websocketPort: 3003, maxUploadSize: 10000,
            paths: Object.fromEntries(['block', 'archive', 'blob', 'staging', 'data'].map(k => [k, path.join(dir, k)])) };
        const child = fork(new URL('../../lib/http-worker.js', import.meta.url), [], { cwd: dir,
            env: { ...process.env, Env: JSON.stringify(env) }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [] });
        t.after(async () => {
            if (child.exitCode !== null || child.signalCode) { return; }
            const exited = once(child, 'exit');
            child.kill();
            await exited;
        });
        const request = (url, body) => new Promise((resolve, reject) => {
            const req = http.request({ socketPath, path: url, method: body ? 'PUT' : 'GET',
                headers: { 'Content-Type': 'application/json' } }, async res => {
                try {
                    const chunks = [];
                    for await (const chunk of res) { chunks.push(chunk); }
                    resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) });
                } catch (err) { reject(err); }
            });
            req.on('error', reject);
            req.end(JSON.stringify(body));
        });
        for (let i = 0; i < 200; i++) {
            if (child.exitCode !== null) { throw new Error('HTTP worker exited during startup'); }
            try {
                if ((await request('/pubkey-registry/' + doc.keyId)).status === 404) { return request; }
            } catch (err) {
                if (err.code !== 'ENOENT' && err.code !== 'ECONNREFUSED') { throw err; }
            }
            await delay(25);
        }
        throw new Error('HTTP worker did not become ready');
    }
    const workers = await Promise.all([start('a.sock'), start('b.sock')]);
    assert.equal((await workers[0](blockUrl, block(auth, 1))).status, 200);
    const results = await Promise.all(workers.map(req => req(blockUrl, block(auth, 2))));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.deepEqual(results.find(r => r.status === 409).body.latestBlock, results.find(r => r.status === 200).body);
});
