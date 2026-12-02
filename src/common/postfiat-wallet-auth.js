// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

(function (window) {
const factory = function (Nacl) {
    var Auth = {};

    Auth.requiredEntropyBytes = 192;
    Auth.loginMessageTemplate = 'I am willing to sign up as <ADDRESS> on a postfiat.org domain to use Post Fiat Services. DO NOT SIGN THIS MESSAGE ON ANY OTHER DOMAINS!';
    Auth.v3AccessMessageTemplate = 'PostFiat Access: <ADDRESS>';

    var getNacl = function () {
        if (!Nacl || typeof(Nacl.hash) !== 'function') {
            throw new Error('NACL_HASH_UNAVAILABLE');
        }
        return Nacl;
    };

    var encodeUTF8 = function (str) {
        if (typeof(TextEncoder) !== 'undefined') {
            return new TextEncoder().encode(str);
        }

        var encoded = unescape(encodeURIComponent(str));
        var out = new Uint8Array(encoded.length);
        for (var i = 0; i < encoded.length; i++) {
            out[i] = encoded.charCodeAt(i);
        }
        return out;
    };

    Auth.getLoginMessage = function (address) {
        return Auth.loginMessageTemplate.replace('<ADDRESS>', address);
    };

    Auth.getV3AccessMessage = function (address) {
        return Auth.v3AccessMessageTemplate.replace('<ADDRESS>', address);
    };

    Auth.hexToUint8Array = function (hex) {
        var clean = String(hex || '').trim().replace(/^0x/i, '');
        if (!clean || clean.length % 2 || /[^a-f0-9]/i.test(clean)) {
            throw new Error('INVALID_HEX_SIGNATURE');
        }

        var bytes = new Uint8Array(clean.length / 2);
        for (var i = 0; i < bytes.length; i++) {
            bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
        }
        return bytes;
    };

    Auth.normalizeSignature = function (signature) {
        if (signature instanceof Uint8Array) { return signature; }
        if (Array.isArray(signature)) { return new Uint8Array(signature); }
        return Auth.hexToUint8Array(signature);
    };

    Auth.uint8ArrayJoin = function (arrays) {
        var length = 0;
        arrays.forEach(function (array) {
            length += array.length;
        });

        var joined = new Uint8Array(length);
        var offset = 0;
        arrays.forEach(function (array) {
            joined.set(array, offset);
            offset += array.length;
        });
        return joined;
    };

    Auth.deriveCryptPadEntropy = function (signature, bytes) {
        var nacl = getNacl();
        var required = bytes || Auth.requiredEntropyBytes;
        var derived = new Uint8Array(0);
        var currentInput = Auth.normalizeSignature(signature);
        var counter = 0;

        while (derived.length < required) {
            var counterBytes = encodeUTF8(String(counter));
            var input = Auth.uint8ArrayJoin([currentInput, counterBytes]);
            var hash = nacl.hash(input);
            derived = Auth.uint8ArrayJoin([derived, hash]);
            currentInput = hash;
            counter++;
        }

        return derived.slice(0, required);
    };

    Auth.deriveWalletChannelBytes = function (encryptionSeed) {
        var nacl = getNacl();
        var hash = nacl.hash(new Uint8Array(encryptionSeed));
        return hash.subarray(32, 48);
    };

    const scryptParams = {N: 131072, r: 8, p: 1, dkLen: 32};
    Auth.deriveV2Access = async function (client, credentials, saltRecord) {
        const {core, pqc} = client;
        const {mnemonic, passphrase, keyfile, username, instanceSalt} = credentials;
        let walletAddress = credentials.walletAddress;
        let suiteId = credentials.suiteId || 1;
        let root;
        if (mnemonic) {
            walletAddress = walletAddress || core.deriveWalletFromMnemonic(mnemonic).address;
            root = core.deriveAccountWrapKeyPathA({mnemonic, walletAddress});
        } else if (walletAddress) {
            const index = core.derivePathBSaltIndex(walletAddress);
            saltRecord = saltRecord || await client.getSalt(index);
            suiteId = saltRecord.suiteId;
            root = await core.deriveAccountWrapKeyPathB({walletAddress, passphrase, keyfile, suiteId, scryptParams,
                passphraseSalt: core.base64ToBytes(saltRecord.passphraseSalt)});
        } else {
            if (!username || typeof instanceSalt !== 'string' || !passphrase) { throw new Error('E_PATH_C_INPUT'); }
            const salt = pqc.sha384(pqc.concatBytes(pqc.LP('pftdocs-pqc-v1:pw-salt'),
                pqc.LP(username), pqc.LP(instanceSalt))).slice(0, 32);
            const password = pqc.utf8ToBytes(passphrase);
            const accountWrapKey = suiteId === 2 ?
                await pqc.pbkdf2Sha512Async({password, salt, iterations: 600000, dkLen: 32}) :
                await pqc.scryptKdfAsync({password, salt, ...scryptParams});
            root = {accountWrapKey};
        }
        return {...client.access(root.accountWrapKey, suiteId), walletAddress, saltRecord};
    };

    function deriveSession(client, access, payload) {
        if (payload.locatorMove) { throw new Error('E_BLOCK_MOVED'); }
        const {core} = client;
        const {walletAddress, suiteId, blockLocator} = access;
        const driveRootSubkeys = core.deriveDriveRootSubkeys({walletAddress,
            driveRootSecret: core.base64ToBytes(payload.driveRootSecret)});
        const epochKemSubkeys = payload.activeKemEpochs.map(({epoch, seed}) =>
            core.deriveEpochKemSubkeys({walletAddress, epoch, epochKemSeed: core.base64ToBytes(seed)}));
        const identity = core.deriveAccountIdentityBundle({driveRootSubkeys, bundleSuite: suiteId,
            epochKemSubkeys: epochKemSubkeys.find(item => item.epoch === payload.kemEpoch)});
        return {payload, driveRootSubkeys, epochKemSubkeys, identity, metadata: {
            blockLocator, suiteId, blockVersion: payload.blockVersion, activeKemEpoch: payload.kemEpoch,
            upgradedFromV1: payload.legacyMigrated === true
        }};
    }
    async function finishRecovery(client, access, payload, registering) {
        const session = deriveSession(client, access, payload);
        // Registry writes are idempotent. Replay after a partial initial upgrade.
        if (payload.legacyMigrated && !payload.ancestorProof?.oldBlockAuthBundle) {
            const publish = registering ? client.register : client.ensureRegistered;
            await publish(access, access.blockAuthBundle, access.blockAuthKeys);
            await publish(access, session.identity.publicKeyBundle, session.identity.sig);
        }
        return session;
    }
    Auth.recoverLoginV2 = async function (client, access) {
        return finishRecovery(client, access, await client.read(access));
    };

    Auth.upgradeLoginV1 = async function (client, access, drive, legacyKeys) {
        const {core} = client;
        if (!drive?.User_hash || !drive.edPublic) { throw new Error('E_LEGACY_BLOCK'); }
        const epoch = core.createKemEpochState();
        const initial = {...epoch, drive, legacyMigrated: true, suitePolicy: access.suiteId,
            driveRootSecret: core.bytesToBase64(core.generateDriveRootSecret()),
            activeKemEpochs: epoch.activeKemEpochs.map(e => ({...e, seed: core.bytesToBase64(e.seed)}))};
        if (legacyKeys) { initial.ancestorProof = client.ancestorProof(legacyKeys, access); }
        let payload;
        try {
            payload = await client.write(access, null, initial);
        } catch (err) {
            // Concurrent first logins generate independent roots. Adopt the
            // authenticated winner whole, provided it points at the same drive.
            if (!err.latest || err.latest.drive?.User_hash !== drive.User_hash ||
                    err.latest.drive.edPublic !== drive.edPublic) { throw err; }
            payload = err.latest;
        }
        return finishRecovery(client, access, payload, true);
    };

    Auth.tagMigratedDrive = function (drive, resolveHref) {
        if (!drive) { return; }
        for (const table of [drive.filesData, drive.sharedFolders, drive.sharedFoldersTemp]) {
            for (const entry of Object.values(table || {})) {
                if (!entry || entry.epochProvenance === 'not-protected') { continue; }
                const href = resolveHref ? resolveHref(entry) : entry.href;
                if ([href, entry.href, entry.roHref].some(url => typeof url === 'string' && /(?:^|#)\/2\//.test(url))) {
                    entry.epochProvenance = 'not-protected';
                }
            }
        }
    };

    // Commit the replacement ciphertext and the authorized salt change inside
    // the old locator's CAS. A retry can finish publication after a disconnect
    // without storing the new passphrase or wrap key at the old locator.
    Auth.changePassphraseV2 = async function (client, credentials, newPassphrase, newKeyfile) {
        if (credentials.mnemonic) { throw new Error('E_PASSPHRASE_PATH'); }
        const old = await Auth.deriveV2Access(client, credentials);
        let current = await client.read(old);
        const index = old.walletAddress && client.core.derivePathBSaltIndex(old.walletAddress);
        let move = current.locatorMove;
        const salt = index && (move ? client.core.base64ToBytes(move.saltUpdate.passphraseSalt) :
            client.pqc.randomBytes(32));
        const record = index && {suiteId: old.suiteId, passphraseSalt: client.core.bytesToBase64(salt)};
        const next = await Auth.deriveV2Access(client, {...credentials, passphrase: newPassphrase,
            keyfile: newKeyfile}, record);
        if (next.blockLocator === old.blockLocator) { throw new Error('E_SAME_LOCATOR'); }
        if (move && move.blockLocator !== next.blockLocator) { throw new Error('E_MOVE_CREDENTIALS'); }
        if (!move) {
            try {
                await client.read(next);
                throw new Error('E_LOCATOR_OCCUPIED');
            } catch (err) {
                if (!err.missingBlock) { throw err; }
            }
            const payload = {...current, ancestorProof: client.ancestorProof(old, next)};
            move = {blockLocator: next.blockLocator, block: client.seal(next, 1, payload)};
            if (index) {
                move.saltUpdate = client.saltUpdate(index, old.saltRecord.saltVersion + 1, salt, old, next);
            }
            // A concurrent edit must restart from the winning snapshot before
            // a locator move can commit. Never merge a tombstone with a drive.
            current = await client.put(old, client.seal(old, current.blockVersion + 1, {locatorMove: move}));
        }
        let payload;
        try {
            payload = move.block ? await client.put(next, move.block) : await client.read(next);
        } catch (err) {
            if (!err.latest) { throw err; }
            payload = err.latest;
        }
        const proof = payload.ancestorProof;
        if (proof?.oldBlockAuthBundle !== client.core.bytesToBase64(old.blockAuthBundle.raw) ||
            proof.newKeyId !== next.blockAuthBundle.keyIdStr) { throw new Error('E_LOCATOR_OCCUPIED'); }
        if (move.block) {
            // Discard the staged ciphertext before switching the salt. Keeping
            // it would archive epoch seeds after a future erasure at the target.
            const completed = {blockLocator: next.blockLocator};
            if (index) { completed.saltUpdate = move.saltUpdate; }
            await client.put(old, client.seal(old, current.blockVersion + 1, {locatorMove: completed}));
        }
        await client.register(next, next.blockAuthBundle, next.blockAuthKeys);
        if (index) {
            try {
                await client.putSalt(index, move.saltUpdate);
            } catch (err) {
                // The response may be lost after the salt CAS commits.
                const published = await client.getSalt(index);
                if (published.saltVersion !== move.saltUpdate.saltVersion ||
                    published.passphraseSalt !== record.passphraseSalt || published.suiteId !== next.suiteId) { throw err; }
            }
        }
        const session = deriveSession(client, next, payload);
        if (client.store.getPqcSession?.()?.blockLocator === old.blockLocator) {
            client.store.setPqcSession(session.metadata);
        }
        return session;
    };

    return Auth;
};

    if (typeof(module) !== 'undefined' && module.exports) {
        module.exports = factory(require('tweetnacl/nacl-fast'));
    } else if ((typeof(define) !== 'undefined' && define !== null) && (define.amd !== null)) {
        define(['/components/tweetnacl/nacl-fast.min.js'], function () {
            return factory(globalThis.nacl);
        });
    } else {
        window.PostFiatWalletAuth = factory(window.nacl);
    }
}(typeof(self) !== 'undefined'? self: this));
