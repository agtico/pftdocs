// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const assert = require('node:assert/strict');
const test = require('node:test');

const Auth = require('../../lib/postfiat-wallet-auth');

test('formats domain-separated Post Fiat wallet messages', () => {
    assert.equal(
        Auth.getLoginMessage('rTEST'),
        'I am willing to sign up as rTEST on a postfiat.org domain to use Post Fiat Services. DO NOT SIGN THIS MESSAGE ON ANY OTHER DOMAINS!'
    );
    assert.equal(Auth.getV3AccessMessage('rTEST'), 'PostFiat Access: rTEST');
});

test('derives deterministic CryptPad entropy from a wallet signature', () => {
    const entropy = Auth.deriveCryptPadEntropy('00'.repeat(64));

    assert.equal(entropy.length, 192);
    assert.equal(
        Buffer.from(entropy.slice(0, 32)).toString('hex'),
        '0ae3b85d61aaf39ac43503444cc3bbe06a73ec67022a2f3741eb3ea5492b4b1c'
    );
    assert.equal(
        Buffer.from(entropy.slice(160, 192)).toString('hex'),
        'b58057a67c88f6c4fdac8a42cde6e6a4fad4c64f4dc3dd73f30ae01a4d629c55'
    );
});

test('derives the legacy PFT wallet channel bytes from the encryption seed', () => {
    const entropy = Auth.deriveCryptPadEntropy('00'.repeat(64));
    const channelBytes = Auth.deriveWalletChannelBytes(entropy.slice(0, 18));

    assert.equal(channelBytes.length, 16);
    assert.equal(Buffer.from(channelBytes).toString('hex'), '15e229c9333121d82ac04213c8800134');
});

test('rejects malformed hex signatures', () => {
    assert.throws(() => Auth.deriveCryptPadEntropy('xyz'), /INVALID_HEX_SIGNATURE/);
    assert.throws(() => Auth.deriveCryptPadEntropy('abc'), /INVALID_HEX_SIGNATURE/);
});

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { once } = require('node:events');
const express = require('express');
const Registry = require('../../lib/storage/pubkey-registry');
const Block = require('../../src/common/outer/login-block');
const mnemonic = Array(23).fill('abandon').concat('art').join(' ');

function deviceStore() {
    const versions = new Map();
    return {
        getLastSeenBlockVersion: id => versions.get(id) || 0,
        rememberBlockVersion(id, n) {
            if (n < (versions.get(id) || 0)) { throw Error('E_BLOCK_ROLLBACK'); }
            versions.set(id, n);
        },
        setSessionToken() {},
        pqcLogin(hash, name, meta, wallet, cb) { this.metadata = meta; cb(); }
    };
}

async function fixture(t) {
    const core = await import('../../src/postfiat/wallet-core.mjs');
    const crypto = await require('../../lib/crypto').init();
    const pqc = {...crypto.envelope, ...crypto.provider};
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'login-v2-'));
    const registry = await Registry.init(path.join(root, 'registry'));
    const services = {root, registry, crypto, registrationToken: 'invite'};
    const app = express();
    const exchanges = [];
    app.use((req, res, next) => {
        res.on('finish', () => exchanges.push([req.method, req.path, res.statusCode]));
        next();
    });
    app.use(express.json({limit: '2mb'}));
    require('../../lib/http-worker').installPqcRoutes(app, () => services);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await fs.rm(root, {recursive: true, force: true});
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const device = (opts = {}) => Block.createV2Client({core, pqc, origin, store: deviceStore(), ...opts});
    return {core, pqc, root, app, registry, exchanges, origin, device};
}

test('Path A recovers a sealed drive and its independent epoch keys on a fresh device', async t => {
    const {device, core, exchanges} = await fixture(t);
    const first = device();
    const credentials = {mnemonic};
    const access = await Auth.deriveV2Access(first, credentials);
    await assert.rejects(first.read(access), {code: 'E_BLOCK_NOT_FOUND'});
    const created = await Auth.upgradeLoginV1(first, access, {User_hash: '/1/edit/drive/', edPublic: 'drive-owner'});
    const other = device({core: {...core, signMessage: assert.fail, deriveWalletFromMnemonic: assert.fail}});
    const recovered = await Auth.recoverLoginV2(other, await Auth.deriveV2Access(other, {
        mnemonic, walletAddress: access.walletAddress
    }));
    assert.deepEqual(recovered, created);
    assert.equal(recovered.metadata.activeKemEpoch, 1);
    assert.equal(recovered.payload.suitePolicy, 1);
    assert.notEqual(recovered.payload.driveRootSecret, recovered.payload.activeKemEpochs[0].seed);
    assert.deepEqual(exchanges.filter(([,url]) => url === access.blockPath), [
        ['GET', access.blockPath, 404], ['PUT', access.blockPath, 200], ['GET', access.blockPath, 200]
    ]);
});

test('concurrent editors merge independent changes, preserve erasure, and reject stale or corrupt responses', async t => {
    const {device, core, exchanges, root} = await fixture(t);
    const a = device(), b = device();
    const access = a.access(core.generateDriveRootSecret());
    await a.write(access, null, {drive: {title: 'x'}, activeKemEpochs: [{epoch: 2}, {epoch: 1}],
        kemEpoch: 2, revokedEpochs: [], retiredKeyIds: []});
    const [one, two] = await Promise.all([a.read(access), b.read(access)]);
    const record = path.join(root, 'blocks', access.blockLocator.slice(0, 2), access.blockLocator);
    const original = await fs.readFile(record);
    await Promise.all([
        a.write(access, one, {...one, activeKemEpochs: [{epoch: 2}], revokedEpochs: [1],
            drive: {...one.drive, left: 1}, retiredKeyIds: ['A']}),
        b.write(access, two, {...two, drive: {...two.drive, right: 2}, retiredKeyIds: ['B']})
    ]);
    const latest = await a.read(access);
    assert.equal(latest.blockVersion, 3);
    assert.deepEqual(latest.activeKemEpochs, [{epoch: 2}]);
    assert.deepEqual(latest.revokedEpochs, [1]);
    assert.deepEqual(latest.retiredKeyIds, ['A', 'B']);
    assert.deepEqual(latest.drive, {title: 'x', left: 1, right: 2});
    assert.equal(exchanges.filter(([,,code]) => code === 409).length, 1);
    const wire = JSON.parse(await fs.readFile(record));
    await fs.writeFile(record, JSON.stringify({...wire, sig: JSON.parse(original).sig}));
    await assert.rejects(a.read(access), {code: 'E_DECRYPT_FAILED'});
    await fs.writeFile(record, original);
    await assert.rejects(a.read(access), {code: 'E_BLOCK_ROLLBACK'});
    await assert.rejects(a.write(access, latest, latest), {code: 'E_BLOCK_ROLLBACK'});
    await fs.unlink(record);
    await assert.rejects(a.read(access), {code: 'E_BLOCK_ROLLBACK'});
});

test('Path B and C locator moves cross-sign both identities and can resume an interrupted publication', async t => {
    const {device, core, pqc, origin, root} = await fixture(t);
    const wallet = core.deriveWalletFromMnemonic(mnemonic);
    const client = device();
    const oldPass = core.createMnemonic();
    const nextPass = core.createMnemonic();
    const salt = pqc.randomBytes(32);
    const index = core.derivePathBSaltIndex(wallet.address);
    const record = {passphraseSalt: core.bytesToBase64(salt), suiteId: 1};
    const b = {walletAddress: wallet.address, passphrase: oldPass};
    const initial = await Auth.deriveV2Access(client, b, record);
    const msg = pqc.concatBytes(pqc.LP('pftdocs-pqc-v1:salt-record'), pqc.LP(index), pqc.u64(1), pqc.u8(1),
        pqc.LP(salt), pqc.LP(initial.blockAuthBundle.keyIdBytes));
    const registered = await fetch(origin + '/block/v2/salt/' + index, {method: 'PUT',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify({...record, saltVersion: 1,
            blockAuthBundle: core.bytesToBase64(initial.blockAuthBundle.raw), walletAddress: wallet.address,
            walletPublicKey: wallet.publicKey, registrationToken: 'invite',
            walletSig: require('ripple-keypairs').sign(Buffer.from(msg).toString('hex'), wallet.privateKey)})});
    assert.equal(registered.status, 200);
    for (const credentials of [b, {username: 'alice', passphrase: oldPass, instanceSalt: 'test', suiteId: 2}]) {
        const old = await Auth.deriveV2Access(client, credentials);
        const previous = await Auth.upgradeLoginV1(client, old, {User_hash: '/1/edit/drive/', edPublic: 'owner'});
        if (credentials === b) {
            const interrupted = {...client, putSalt() { throw Error('offline'); }};
            await assert.rejects(Auth.changePassphraseV2(interrupted, credentials, nextPass), /offline/);
        }
        const moved = await Auth.changePassphraseV2(client, credentials, nextPass);
        assert.equal(moved.metadata.blockVersion, 1);
        assert.notEqual(moved.metadata.blockLocator, old.blockLocator);
        assert.equal(moved.identity.keyId, previous.identity.keyId);
        const tombstone = await client.read(old);
        assert.equal(tombstone.driveRootSecret, undefined);
        assert.equal(tombstone.activeKemEpochs, undefined);
        assert.equal(tombstone.locatorMove.block, undefined);
        await assert.rejects(Auth.recoverLoginV2(client, old), /E_BLOCK_MOVED/);
        const next = await Auth.deriveV2Access(client, {...credentials, passphrase: nextPass});
        const recovered = await Auth.recoverLoginV2(client, next);
        assert.deepEqual(recovered, moved);
        const proof = moved.payload.ancestorProof;
        assert.equal(proof.oldBlockAuthBundle, core.bytesToBase64(old.blockAuthBundle.raw));
        const message = pqc.concatBytes(pqc.LP(old.blockAuthBundle.keyIdBytes), pqc.LP(next.blockAuthBundle.keyIdBytes),
            pqc.u64(proof.timestamp));
        for (const [key, sig] of [[old, proof.oldSig], [next, proof.newSig]]) {
            assert.ok(pqc.verifyBundleDetached({signerBundle: key.blockAuthBundle, signature: core.base64ToBytes(sig),
                message, ctx: 'pftdocs-pqc-v1:ancestor-proof'}));
        }
        if (credentials === b) {
            assert.equal(next.saltRecord.saltVersion, 2);
            assert.notEqual(next.saltRecord.passphraseSalt, record.passphraseSalt);
        }
        const damaged = client.seal(next, 2, {...moved.payload, ancestorProof: {...proof, oldSig: proof.newSig}});
        await fs.writeFile(path.join(root, 'blocks', next.blockLocator.slice(0, 2), next.blockLocator),
            JSON.stringify(damaged));
        await assert.rejects(client.read(next), {code: 'E_ANCESTOR_PROOF'});
    }
});

async function loadAmd(file, dependencies, globals) {
    let api;
    function define(names, factory) { api = factory(...dependencies); }
    define.amd = {};
    const source = await fs.readFile(path.resolve(__dirname, '../..', file), 'utf8');
    vm.runInNewContext(source, {define, Uint8Array, globalThis: globals, window: globals,
        console, fetch, setTimeout}, {filename: file});
    return api;
}

test('AMD loginOrRegister upgrades a real 0x00 block, tags drive entries, and recovers without the v1 block', async t => {
    const {core, pqc, origin, app, registry, exchanges} = await fixture(t);
    const nacl = require('tweetnacl/nacl-fast');
    const util = require('../../src/common/common-util');
    const cred = require('../../src/common/common-credential');
    const constants = require('../../src/common/common-constants');
    const walletAddress = core.deriveWalletFromMnemonic(mnemonic).address;
    const globals = {nacl, location: {origin}, PostFiatPqc: pqc, PostFiatWalletCore: core, fetch};
    const auth = await loadAmd('src/common/postfiat-wallet-auth.js', [], globals);
    const block = await loadAmd('src/common/outer/login-block.js', [util, {httpUnsafeOrigin: origin}], globals);
    const store = deviceStore();
    const drive = {filesData: {
        legacy: {href: '/pad/#/2/pad/edit/example/'},
        reader: {roHref: '/sheet/#/2/sheet/view/example/'},
        modern: {href: '/pad/#/4s/pad/edit/example/'}
    }};
    const proxy = {drive, edPublic: 'owner', edPrivate: 'private', on(event, cb) {
        if (event === 'ready') { setImmediate(cb); }
        return proxy;
    }};
    const login = await loadAmd('www/common/common-login.js', [
        {create: () => ({proxy})}, {createEncryptor() {}, createEditCryptor: () => ({editKeyStr: 'x'})},
        util, {getWebsocketURL() {}}, cred, {}, {whenRealtimeSyncs: (_, cb) => cb()},
        constants, {send() {}}, store, {}, require('nthen'), block,
        {getSecrets: () => ({channel: 'drive', keys: {}})}, {}, auth, require('../../src/common/user-object')
    ], globals);
    const signed = core.signMessage(mnemonic, auth.getLoginMessage(walletAddress));
    const opt = login.allocateBytes(auth.deriveCryptPadEntropy(signed.signature), {walletDerived: true});
    const legacy = {User_hash: opt.userHash, edPublic: opt.edPublic};
    const bytes = block.encrypt(0, JSON.stringify(legacy), opt.blockKeys);
    assert.equal(bytes[0], 0);
    const legacyPath = new URL(block.getBlockUrl(opt.blockKeys)).pathname;
    let legacyReads = 0;
    app.get(legacyPath, (_req, res) => { legacyReads++; res.end(bytes); });
    const signIn = () => new Promise((resolve, reject) => login.loginOrRegister({
        walletAuth: {address: walletAddress, mnemonic}
    }, (err, result) => err ? reject(new Error(err)) : resolve(result)));
    assert.equal((await signIn()).proxy, proxy);
    const {blockLocator} = store.metadata;
    assert.equal(store.metadata.blockVersion, 1);
    assert.equal(store.metadata.upgradedFromV1, true);
    assert.deepEqual((await registry.listAccountBundles(blockLocator)).map(x => x.keyRole).sort(), [1, 5]);
    assert.equal(drive.filesData.legacy.epochProvenance, 'not-protected');
    assert.equal(drive.filesData.reader.epochProvenance, 'not-protected');
    assert.equal(drive.filesData.modern.epochProvenance, undefined);
    assert.equal((await signIn()).userHash, opt.userHash);
    assert.equal(legacyReads, 1);
    const blockPath = '/block/v2/' + blockLocator.slice(0, 2) + '/' + blockLocator;
    assert.deepEqual(exchanges.filter(([,url]) => url === blockPath).map(([method,,code]) => [method, code]),
        [['GET', 404], ['PUT', 200], ['GET', 200]]);
});

test('CAS retry authenticates conflict records and stops after five competing writes', async t => {
    const {device, core} = await fixture(t);
    const other = device();
    const access = other.access(core.generateDriveRootSecret(), 2);
    const base = await other.write(access, null, {drive: {name: 'drive'}});
    let attempts = 0;
    const contended = device({fetch: async (url, options) => {
        if (options.method === 'PUT') {
            const latest = await other.read(access);
            await other.write(access, latest, {...latest, remote: ++attempts});
        }
        return fetch(url, options);
    }});
    await assert.rejects(contended.write(access, base, {...base, local: true}), {code: 'E_BLOCK_VERSION_CONFLICT'});
    assert.equal(attempts, 5);
    const latest = await other.read(access);
    assert.equal(latest.blockVersion, 6);
    assert.equal(latest.local, undefined);
    const corrupt = device({fetch: async (url, opts) => {
        const response = await fetch(url, opts);
        assert.equal(response.status, 409);
        const conflict = await response.json();
        conflict.latestBlock.sig = other.seal(access, 6, {forged: true}).sig;
        return Response.json(conflict, {status: 409});
    }});
    await assert.rejects(corrupt.write(access, base, {...base, local: true}), {code: 'E_DECRYPT_FAILED'});
    assert.equal((await other.read(access)).blockVersion, 6);
});
