// SPDX-FileCopyrightText: 2023 XWiki CryptPad Team <contact@cryptpad.org> and contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

(() => {
const factory = (Util, ApiConfig = {}, ServerCommand, Nacl) => {

    var Block = {};

    Block.setCustomize = data => {
        ApiConfig = data.ApiConfig;
        ServerCommand.setCustomize(data);
    };

    Block.join = Util.uint8ArrayJoin;

    // publickey <base64 string>

    // signature <base64 string>

    // block <base64 string>

    // [b64_public, b64_sig, b64_block [version, nonce, content]]

    Block.seed = function () {
        return Nacl.hash(Util.decodeUTF8('pewpewpew'));
    };

    // should be deterministic from a seed...
    Block.genkeys = function (seed) {
        if (!(seed instanceof Uint8Array)) {
            throw new Error('INVALID_SEED_FORMAT');
        }
        if (!seed || typeof(seed.length) !== 'number' || seed.length < 64) {
            throw new Error('INVALID_SEED_LENGTH');
        }

        var signSeed = seed.subarray(0, Nacl.sign.seedLength);
        var symmetric = seed.subarray(Nacl.sign.seedLength,
            Nacl.sign.seedLength + Nacl.secretbox.keyLength);

        return {
            sign: Nacl.sign.keyPair.fromSeed(signSeed), // 32 bytes
            symmetric: symmetric, // 32 bytes ...
        };
    };

    Block.keysToRPCFormat = function (keys) {
        try {
            var sign = keys.sign;
            return {
                edPrivate: Util.encodeBase64(sign.secretKey),
                edPublic: Util.encodeBase64(sign.publicKey),
            };
        } catch (err) {
            console.error(err);
            return;
        }
    };

    // (UTF8 content, keys object) => Uint8Array block
    Block.encrypt = function (version, content, keys) {
        var u8 = Util.decodeUTF8(content);
        var nonce = Nacl.randomBytes(Nacl.secretbox.nonceLength);
        return Block.join([
            [0],
            nonce,
            Nacl.secretbox(u8, nonce, keys.symmetric)
        ]);
    };

    // (uint8Array block) => payload object
    Block.decrypt = function (u8_content, keys) {
        // version is currently ignored since there is only one
        var nonce = u8_content.subarray(1, 1 + Nacl.secretbox.nonceLength);
        var box = u8_content.subarray(1 + Nacl.secretbox.nonceLength);

        var plaintext = Nacl.secretbox.open(box, nonce, keys.symmetric);
        try {
            return JSON.parse(Util.encodeUTF8(plaintext));
        } catch (e) {
            console.error(e);
            return;
        }
    };

    // (Uint8Array block) => signature
    Block.sign = function (ciphertext, keys) {
        return Nacl.sign.detached(Nacl.hash(ciphertext), keys.sign.secretKey);
    };

    Block.serialize = function (content, keys) {
        // encrypt the content
        var ciphertext = Block.encrypt(0, content, keys);

        // generate a detached signature
        var sig = Block.sign(ciphertext, keys);

        // serialize {publickey, sig, ciphertext}
        return {
            publicKey: Util.encodeBase64(keys.sign.publicKey),
            signature: Util.encodeBase64(sig),
            ciphertext: Util.encodeBase64(ciphertext),
        };
    };

    Block.proveAncestor = function (O /* oldBlockKeys, N, newBlockKeys */) {
        var u8_pub = Util.find(O, ['sign', 'publicKey']);
        var u8_secret = Util.find(O, ['sign', 'secretKey']);
        try {
        // sign your old publicKey with your old privateKey
            var u8_sig = Nacl.sign.detached(u8_pub, u8_secret);
        // return an array with the sig and the pubkey
            return JSON.stringify([u8_pub, u8_sig].map(Util.encodeBase64));
        } catch (err) {
            return void console.error(err);
        }
    };

    var urlSafeB64 = function (u8) {
        return Util.encodeBase64(u8).replace(/\//g, '-');
    };

    Block.getBlockUrl = function (keys) {
        var publicKey = urlSafeB64(keys.sign.publicKey);
        // 'block/' here is hardcoded because it's hardcoded on the server
        // if we want to make CryptPad work in server subfolders, we'll need
        // to update this path derivation
        return (ApiConfig.fileHost || ApiConfig.httpUnsafeOrigin || window.location.origin)
            + '/block/' + publicKey.slice(0, 2) + '/' +  publicKey;
    };

    Block.getBlockHash = function (keys) {
        var absolute = Block.getBlockUrl(keys);
        var symmetric = urlSafeB64(keys.symmetric);
        return absolute + '#' + symmetric;
    };

    var decodeSafeB64 = function (b64) {
        try {
            return Util.decodeBase64(b64.replace(/\-/g, '/'));
        } catch (e) {
            console.error(e);
            return;
        }
    };

    Block.parseBlockHash = function (hash) {
        if (typeof(hash) !== 'string') { return; }
        var parts = hash.split('#');
        if (parts.length !== 2) { return; }

        try {
            return {
                href: parts[0],
                keys: {
                    symmetric: decodeSafeB64(parts[1]),
                }
            };
        } catch (e) {
            console.error(e);
            return;
        }
    };

    Block.checkRights = function (data, _cb) {
        const cb = Util.mkAsync(_cb);
        const { blockKeys, auth } = data;

        var command = 'MFA_CHECK';
        if (auth && auth.type) { command = `${auth.type.toUpperCase()}_` + command; }

        ServerCommand(blockKeys.sign, {
            command: command,
            auth: auth && auth.data
        }, cb);
    };
    Block.writeLoginBlock = function (data, cb) {
        const { content, blockKeys, oldBlockKeys, auth, pw, session, token, userData } = data;

        var command = 'WRITE_BLOCK';
        if (auth && auth.type) { command = `${auth.type.toUpperCase()}_` + command; }

        var block = Block.serialize(JSON.stringify(content), blockKeys);
        block.auth = auth && auth.data;
        block.hasPassword = pw;
        block.registrationProof = oldBlockKeys && Block.proveAncestor(oldBlockKeys);
        if (token) { block.inviteToken = token; }
        if (userData) { block.userData = userData; }

        ServerCommand(blockKeys.sign, {
            command: command,
            content: block,
            session: session // sso session
        }, cb);
    };
    Block.removeLoginBlock = function (data, cb) {
        const { reason, blockKeys, auth, edPublic } = data;

        var command = 'REMOVE_BLOCK';
        if (auth && auth.type) { command = `${auth.type.toUpperCase()}_` + command; }

        ServerCommand(blockKeys.sign, {
            command: command,
            auth: auth && auth.data,
            edPublic: edPublic,
            reason: reason
        }, cb);
    };

    Block.updateSSOBlock = function (data, cb) {
        const { blockKeys, oldBlockKeys } = data;
        var oldProof = oldBlockKeys && Block.proveAncestor(oldBlockKeys);

        ServerCommand(blockKeys.sign, {
            command: 'SSO_UPDATE_BLOCK',
            ancestorProof: oldProof
        }, cb);

    };

    function failure(code) { return Object.assign(new Error(code), { code }); }

    // Three-way merge against the snapshot that the editor actually opened.
    // A missing epoch is an erasure. Never union old seeds back into the block.
    function mergePayload(pqc, base, edited, latest) {
        const same = (a, b) => a === b || (a !== undefined && b !== undefined &&
            pqc.canonicalizeJson(a) === pqc.canonicalizeJson(b));
        const object = x => x && typeof x === 'object' && !Array.isArray(x);
        function merge(b, e, l, key) {
            if (key === 'retiredKeyIds' || key === 'revokedEpochs') {
                return Array.from(new Set([...(b || []), ...(e || []), ...(l || [])])).sort();
            }
            if (same(b, e) || same(e, l)) { return l; }
            if (same(b, l)) { return e; }
            if (key === 'activeKemEpochs') {
                const byEpoch = entries => Object.fromEntries(entries.map(entry => [entry.epoch, entry]));
                const merged = merge(byEpoch(b || []), byEpoch(e), byEpoch(l));
                return Object.values(merged).sort((a, b) => b.epoch - a.epoch);
            }
            if ((b === undefined || object(b)) && object(e) && object(l)) {
                const result = Object.create(null);
                for (const name of new Set([...Object.keys(b || {}), ...Object.keys(e), ...Object.keys(l)])) {
                    const get = obj => obj && Object.hasOwn(obj, name) ? obj[name] : undefined;
                    const value = merge(get(b), get(e), get(l), name);
                    if (value !== undefined) { result[name] = value; }
                }
                return result;
            }
            throw failure('E_BLOCK_MERGE_CONFLICT');
        }
        const result = merge(base, edited, latest);
        if (result.activeKemEpochs && result.revokedEpochs) {
            result.activeKemEpochs = result.activeKemEpochs.filter(e => !result.revokedEpochs.includes(e.epoch));
            if (!result.activeKemEpochs.some(e => e.epoch === result.kemEpoch)) {
                throw failure('E_BLOCK_MERGE_CONFLICT');
            }
        }
        return result;
    }

    Block.createV2Client = function (options = {}) {
        const core = options.core || globalThis.PostFiatWalletCore;
        const pqc = options.pqc || globalThis.PostFiatPqc;
        const store = options.store;
        if (!core?.deriveLoginBlockAccess || !pqc?.signBundleDetached || !store) {
            throw failure('E_PQC_RUNTIME');
        }
        const origin = options.origin || ApiConfig.httpUnsafeOrigin || '';
        const send = options.fetch || globalThis.fetch.bind(globalThis);
        const {LP, concatBytes, u64, u8} = pqc;
        const b64 = core.bytesToBase64;
        async function request(path, method, body, headers) {
            const response = await send(origin + path, {
                method, cache: 'no-store', redirect: 'error',
                headers: body ? {'Content-Type': 'application/json'} : headers,
                body: body && JSON.stringify(body)
            });
            const data = await response.json();
            if (!response.ok) {
                throw Object.assign(failure(data.error || 'E_BLOCK_HTTP'), {status: response.status, data});
            }
            return {data, headers: response.headers};
        }
        function access(accountWrapKey, suiteId = 1) {
            return {...core.deriveLoginBlockAccess(accountWrapKey, {bundleSuite: suiteId}), accountWrapKey, suiteId};
        }
        function sign(bundle, keys, ctx, message) {
            return b64(pqc.signBundleDetached({signerBundle: bundle, skMldsa87: keys.mldsa87.secretKey,
                skEd25519: keys.ed25519?.secretKey, ctx, message}));
        }
        const authSign = (a, ctx, message) => sign(a.blockAuthBundle, a.blockAuthKeys, ctx, message);
        const ancestorContext = 'pftdocs-pqc-v1:ancestor-proof';
        const legacyAncestorMessage = message => concatBytes(LP(pqc.CTX_ED25519_DOMAIN),
            LP(ancestorContext), Nacl.hash(message));
        function seal(a, blockVersion, payload) {
            const block = core.sealLoginBlockV2({accountWrapKey: a.accountWrapKey, bundleSuite: a.suiteId,
                blockVersion, payload});
            return {blockVersion, blockAuthBundle: b64(a.blockAuthBundle.raw),
                aeadFrame: block.aeadFrame, sig: block.authSignature};
        }
        async function open(a, wire) {
            if (!wire || wire.blockAuthBundle !== b64(a.blockAuthBundle.raw)) { throw failure('E_BLOCK_AUTH'); }
            const opened = core.openLoginBlockV2({accountWrapKey: a.accountWrapKey, bundleSuite: a.suiteId,
                lastSeenBlockVersion: await store.getLastSeenBlockVersion(a.blockLocator),
                block: {version: 2, blockLocator: a.blockLocator, blockVersion: wire.blockVersion,
                    aeadFrame: wire.aeadFrame, authSignature: wire.sig}});
            const proof = opened.payload.ancestorProof;
            if (proof) {
                const old = proof.oldBlockAuthBundle && pqc.decodePublicKeyBundle(core.base64ToBytes(proof.oldBlockAuthBundle));
                const oldId = old ? old.keyIdBytes : core.base64ToBytes(proof.oldEdPublic);
                const message = concatBytes(LP(oldId), LP(a.blockAuthBundle.keyIdBytes), u64(proof.timestamp));
                const verify = (bundle, signature) => pqc.verifyBundleDetached({signerBundle: bundle,
                    ctx: ancestorContext, message, signature: core.base64ToBytes(signature)});
                const oldVerified = old ? old.keyRole === 5 && verify(old, proof.oldSig) :
                    Nacl.sign.detached.verify(legacyAncestorMessage(message), core.base64ToBytes(proof.oldSig), oldId);
                if (!oldVerified || proof.newKeyId !== a.blockAuthBundle.keyIdStr || !verify(a.blockAuthBundle, proof.newSig)) {
                    throw failure('E_ANCESTOR_PROOF');
                }
            }
            await store.rememberBlockVersion(a.blockLocator, opened.blockVersion);
            return opened.payload;
        }
        async function read(a) {
            const ts = Date.now();
            const message = concatBytes(LP('GET'), LP(a.blockLocator), u64(ts));
            let response;
            try {
                response = await request(a.blockPath, 'GET', undefined, {
                    'X-PQC-Timestamp': String(ts), 'X-PQC-Signature': authSign(a, core.PQC_CTX_LOGIN_BLOCK, message)
                });
            } catch (err) {
                if (err.status === 404 && err.code === 'E_NOT_FOUND') {
                    if (await store.getLastSeenBlockVersion(a.blockLocator)) { throw failure('E_BLOCK_ROLLBACK'); }
                    throw Object.assign(failure('E_BLOCK_NOT_FOUND'), {status: 404, missingBlock: true});
                }
                throw err;
            }
            return open(a, response.data);
        }
        // The HTTP worker echoes the accepted record. A conflict is useful only
        // after authenticating its record, including the claimed currentVersion.
        async function put(a, wire) {
            let response;
            try {
                response = await request(a.blockPath, 'PUT', wire);
            } catch (err) {
                if (err.status !== 409 || err.code !== 'E_BLOCK_VERSION_CONFLICT') { throw err; }
                if (!err.data.latestBlock && err.data.currentVersion === 0) {
                    throw failure('E_BLOCK_ROLLBACK');
                }
                const latest = await open(a, err.data.latestBlock);
                if (latest.blockVersion !== err.data.currentVersion) { throw failure('E_BLOCK_VERSION'); }
                err.latest = latest;
                throw err;
            }
            if (Object.keys(wire).some(k => wire[k] !== response.data[k])) { throw failure('E_BLOCK_ACK'); }
            return open(a, wire);
        }
        async function write(a, base, edited) {
            let version = base ? base.blockVersion : 0;
            let payload = edited;
            for (let attempt = 0; attempt < 5; attempt++) {
                if (base?.locatorMove) { throw failure('E_BLOCK_MOVED'); }
                try {
                    return await put(a, seal(a, version + 1, payload));
                } catch (err) {
                    if (!err.latest || !base || attempt === 4) { throw err; }
                    if (err.latest.blockVersion <= version) { throw failure('E_BLOCK_ROLLBACK'); }
                    if (err.latest.locatorMove) { throw failure('E_BLOCK_MOVED'); }
                    payload = mergePayload(pqc, base, payload, err.latest);
                    base = err.latest;
                    version = base.blockVersion;
                }
            }
        }
        function ancestorProof(old, next) {
            const timestamp = Date.now();
            const oldId = old.blockAuthBundle ? old.blockAuthBundle.keyIdBytes : old.sign.publicKey;
            const message = concatBytes(LP(oldId), LP(next.blockAuthBundle.keyIdBytes), u64(timestamp));
            const ancestor = old.blockAuthBundle ? {oldBlockAuthBundle: b64(old.blockAuthBundle.raw),
                oldSig: authSign(old, ancestorContext, message)} : {oldEdPublic: b64(old.sign.publicKey),
                oldSig: b64(Nacl.sign.detached(legacyAncestorMessage(message), old.sign.secretKey))};
            return {...ancestor, newKeyId: next.blockAuthBundle.keyIdStr, timestamp,
                newSig: authSign(next, ancestorContext, message)};
        }
        async function getSalt(index) {
            const {data, headers} = await request('/block/v2/salt/' + index, 'GET');
            const tag = /^"([1-9][0-9]*)"$/.exec(headers.get('etag'));
            if (!tag || !Number.isSafeInteger(Number(tag[1]))) { throw failure('E_SALT_VERSION'); }
            return {...data, saltVersion: Number(tag[1])};
        }
        function saltUpdate(index, version, salt, old, next) {
            const message = concatBytes(LP('pftdocs-pqc-v1:salt-record'), LP(index), u64(version),
                u8(next.suiteId), LP(salt), LP(next.blockAuthBundle.keyIdBytes));
            return {saltVersion: version, passphraseSalt: b64(salt), suiteId: next.suiteId,
                blockAuthBundle: b64(next.blockAuthBundle.raw), sig: authSign(old, 'pftdocs-pqc-v1:salt-record', message)};
        }
        async function register(a, bundle, keys) {
            const keyId = bundle.keyIdStr;
            const message = concatBytes(LP('register'), LP(a.blockLocator), LP(keyId));
            const ctx = 'pftdocs-pqc-v1:pubkey-registry';
            await request('/pubkey-registry', 'POST', {accountId: a.blockLocator, keyId, bundle: b64(bundle.raw),
                sig: authSign(a, ctx, message), bundleSig: sign(bundle, keys, ctx, message)});
        }
        async function ensureRegistered(a, bundle, keys) {
            try {
                const {data} = await request('/pubkey-registry/' + bundle.keyIdStr, 'GET');
                if (data.retired || data.keyId !== bundle.keyIdStr || data.bundle !== b64(bundle.raw)) {
                    throw failure('E_REGISTRY_BUNDLE');
                }
            } catch (err) {
                if (err.status !== 404 || err.code !== 'E_PUBKEY_NOT_FOUND') { throw err; }
                await register(a, bundle, keys);
            }
        }
        return {core, pqc, store, access, read, write, seal, put, ancestorProof, getSalt, saltUpdate, register, ensureRegistered,
            putSalt: (index, body) => request('/block/v2/salt/' + index, 'PUT', body)};
    };

    return Block;
};

if (typeof(module) !== 'undefined' && module.exports) {
    module.exports = factory(
        require('../common-util'),
        undefined,
        require('./http-command'),
        require('tweetnacl/nacl-fast')
    );
} else if ((typeof(define) !== 'undefined' && define !== null) && (define.amd !== null)) {
    define([
        '/common/common-util.js',
        '/api/config',
        '/common/outer/http-command.js',
        '/components/tweetnacl/nacl-fast.min.js',
    ], (Util, ApiConfig, ServerCommand) => {
        return factory(Util, ApiConfig, ServerCommand, window.nacl);
    });
} else {
    // unsupported initialization
}

})();
