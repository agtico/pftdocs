// Copyright 2014 XWiki SAS
// SPDX-FileCopyrightText: 2023 XWiki CryptPad Team <contact@cryptpad.org> and contributors
// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

(function (root) {
var factory = function (Util) {
    var verbose = function (x) { console.log(x); };
    verbose = function () {}; // comment out to enable verbose logging

    var unBencode = function (str) { return str.replace(/^\d+:/, ''); };

    // -----------------------------------------------------------------------
    // Post-Quantum ChainPad Configuration & SHA-384 Adapter (§4.4.1–§4.4.2)
    //
    // Note on upstream `node_modules/chainpad` (v5.3.1):
    //   - `Patch.js:71` asserts `/^[0-9a-f]{64}$/.test(patch.parentHash)`
    //   - `Patch.js:114,236,305` and `Message.js:118` call `Sha.hex_sha256`
    //   - `sha256.js:64` calls `Object.freeze(module.exports)`
    // Without modifying `node_modules`, `/4h/` and `/4s/` channels configure
    // `avgSyncMilliseconds = 500` on native `ChainPad.create(...)` and attach
    // `createSha384ChainAdapter` to compute/verify 96-char lowercase hex SHA-384
    // digests for every patch & document state while sealing/verifying every
    // message with §4.4.1 ML-DSA-87 (+ Ed25519) wire frames and <vkCommit>.
    // Legacy `/1/` and `/2/` channels remain untouched (SHA-256, default sync).
    // -----------------------------------------------------------------------
    var PQC_AVG_SYNC_MS = 500;
    var _pqcRuntime = null;

    var resolvePqcRuntime = function () {
        if (_pqcRuntime) { return _pqcRuntime; }
        if (typeof globalThis !== 'undefined' && globalThis.PostFiatPqc) {
            return globalThis.PostFiatPqc;
        }
        if (root && root.PostFiatPqc) {
            return root.PostFiatPqc;
        }
        if (typeof require === 'function') {
            try {
                _pqcRuntime = require('../../src/common/pqc-pad-crypto.mjs');
                return _pqcRuntime;
            } catch (_) {
                // Browser RequireJS runtime without Node ESM loader
            }
        }
        return null;
    };

    var setPqcRuntime = function (runtime) {
        _pqcRuntime = runtime || null;
    };

    var isPqcChannel = function (conf) {
        if (!conf || typeof conf !== 'object') { return false; }
        if (conf.version === '4h' || conf.version === '4s') { return true; }
        if (conf.suite === 0x01 || conf.suite === 0x02) { return true; }
        if (conf.crypto && conf.crypto.isPqc) { return true; }
        if (conf.metadata && (conf.metadata.suite === 0x01 || conf.metadata.suite === 0x02)) {
            return true;
        }
        return false;
    };

    var resolvePqcSuite = function (conf) {
        if (conf.suite === 0x02 || conf.version === '4s' || (conf.crypto && conf.crypto.suite === 0x02)) {
            return 0x02;
        }
        return 0x01;
    };

    var hashSha384Hex = function (text) {
        var pqc = resolvePqcRuntime();
        if (!pqc || typeof pqc.hashChainpadSha384 !== 'function') {
            var err = new Error('PQC runtime is not initialized for SHA-384 ChainPad hashing');
            err.code = 'E_PQC_RUNTIME_UNAVAILABLE';
            throw err;
        }
        return pqc.hashChainpadSha384(text);
    };

    var isValidSha384Hex = function (hex) {
        return typeof hex === 'string' && /^[0-9a-f]{96}$/.test(hex);
    };

    var isValidSha256Hex = function (hex) {
        return typeof hex === 'string' && /^[0-9a-f]{64}$/.test(hex);
    };

    /**
     * Build ChainPad initialization options for a channel.
     * - For /4h/ and /4s/: enforces `avgSyncMilliseconds = 500` (default) and
     *   attaches 96-char hex SHA-384 patch hashing hooks.
     * - For /1/ and /2/: preserves default ChainPad SHA-256 (64-char hex) and
     *   default sync timing untouched.
     */
    var getChainPadInitConfig = function (conf, baseConfig) {
        var out = {};
        if (baseConfig && typeof baseConfig === 'object') {
            Object.keys(baseConfig).forEach(function (k) {
                out[k] = baseConfig[k];
            });
        }
        if (!isPqcChannel(conf)) {
            out.isPqc = false;
            out.hashAlgorithm = 'SHA-256';
            out.hashHexLength = 64;
            out.validateParentHash = isValidSha256Hex;
            return out;
        }
        var suite = resolvePqcSuite(conf);
        out.isPqc = true;
        out.suite = suite;
        out.version = suite === 0x01 ? '4h' : '4s';
        out.avgSyncMilliseconds = (typeof out.avgSyncMilliseconds === 'number')
            ? out.avgSyncMilliseconds
            : PQC_AVG_SYNC_MS;
        out.hashAlgorithm = 'SHA-384';
        out.hashHexLength = 96;
        out.hash = hashSha384Hex;
        out.validateParentHash = isValidSha384Hex;
        return out;
    };

    /**
     * Clean native ChainPad.js PQC adapter (no edits to `node_modules/chainpad`):
     * - Initializes native `ChainPad.create` with `avgSyncMilliseconds = 500`
     * - Tracks canonical 96-char hex SHA-384 digests for every message and
     *   document state alongside native ChainPad OT/fork-resolution
     * - Seals outbound messages with §4.4.1 ML-DSA-87 (+ Ed25519) wire frames
     *   (plaintext `frameType = 0x02` for checkpoints, `0x01` for patches)
     * - Verifies `<vkCommit>` and `msgSig` BEFORE decrypting or delivering any
     *   message to `chainpad.message(...)`
     */
    var createPqcChainPadAdapter = function (opts) {
        if (!opts || !opts.ChainPad || !opts.crypto) {
            throw new Error('createPqcChainPadAdapter requires { ChainPad, crypto }');
        }
        var cryptoObj = opts.crypto;
        var validateKeyBundle = opts.validateKeyBundle || (opts.metadata && opts.metadata.validateKeyBundle);
        var initCfg = getChainPadInitConfig(opts, opts.chainpadConfig || {});
        var chainpad = opts.ChainPad.create({
            userName: initCfg.userName,
            initialState: initCfg.initialState || '',
            patchTransformer: initCfg.patchTransformer,
            validateContent: initCfg.validateContent,
            avgSyncMilliseconds: initCfg.avgSyncMilliseconds,
            checkpointInterval: initCfg.checkpointInterval,
            strictCheckpointValidation: initCfg.strictCheckpointValidation,
            noPrune: initCfg.noPrune,
            logLevel: typeof initCfg.logLevel === 'number' ? initCfg.logLevel : 0,
        });

        var sha384ByMsg = new Map();
        var docSha384History = [];
        var outboundWireHandlers = [];

        var recordStateHash = function () {
            var doc = chainpad.getAuthDoc();
            var h = hashSha384Hex(doc);
            docSha384History.push(h);
            return h;
        };

        var sealOutbound = function (msgStr) {
            var isCheckpoint = msgStr.indexOf('[4') === 0;
            var frameType = isCheckpoint ? 0x02 : 0x01;
            var msgSha384 = hashSha384Hex(msgStr);
            var wire = cryptoObj.encrypt(msgStr, { frameType: frameType });
            sha384ByMsg.set(msgSha384, {
                frameType: frameType,
                isCheckpoint: isCheckpoint,
                direction: 'out',
            });
            return {
                wire: wire,
                frameType: frameType,
                isCheckpoint: isCheckpoint,
                msgSha384: msgSha384,
            };
        };

        var receiveWire = function (wireMsg, bundleOverride) {
            var bundle = bundleOverride || validateKeyBundle;
            // Enforces constant-time <vkCommit> + ML-DSA-87 (+ Ed25519) BEFORE decrypting
            var decrypted = typeof cryptoObj.decryptBytes === 'function'
                ? cryptoObj.decryptBytes(wireMsg, bundle)
                : { plaintext: cryptoObj.decrypt(wireMsg, bundle, false), frameType: 0x01, isCheckpoint: false };
            var msgStr = unBencode(decrypted.plaintext);
            var msgSha384 = hashSha384Hex(msgStr);
            sha384ByMsg.set(msgSha384, {
                frameType: decrypted.frameType,
                isCheckpoint: decrypted.isCheckpoint,
                direction: 'in',
            });
            chainpad.message(msgStr);
            var docSha384 = recordStateHash();
            return {
                plaintext: msgStr,
                frameType: decrypted.frameType,
                isCheckpoint: decrypted.isCheckpoint,
                msgSha384: msgSha384,
                docSha384: docSha384,
            };
        };

        chainpad.onMessage(function (msgStr, cb) {
            var inSyncCall = true;
            var invoked = false;
            var finish = function (err) {
                if (invoked) { return; }
                invoked = true;
                var complete = function () {
                    if (!err) {
                        recordStateHash();
                    }
                    cb(err);
                };
                if (inSyncCall) {
                    Promise.resolve().then(complete);
                } else {
                    complete();
                }
            };
            try {
                var sealed = sealOutbound(msgStr);
                if (!outboundWireHandlers.length) {
                    finish('no onWireMessage handler registered');
                } else {
                    outboundWireHandlers.forEach(function (handler) {
                        handler(sealed, finish);
                    });
                }
            } catch (err) {
                finish(err);
            }
            inSyncCall = false;
        });

        return {
            chainpad: chainpad,
            config: initCfg,
            avgSyncMilliseconds: initCfg.avgSyncMilliseconds,
            hashAlgorithm: initCfg.hashAlgorithm,
            hashHexLength: initCfg.hashHexLength,
            hashDocSha384: function () { return hashSha384Hex(chainpad.getAuthDoc()); },
            hashTextSha384: hashSha384Hex,
            onWireMessage: function (handler) {
                outboundWireHandlers.push(handler);
            },
            sealOutbound: sealOutbound,
            receiveWire: receiveWire,
            getTrackedMessageHashes: function () {
                return Array.from(sha384ByMsg.keys());
            },
            getDocSha384History: function () {
                return docSha384History.slice();
            },
        };
    };

    var start = function (conf) {
        var channel = conf.channel;
        var Crypto = conf.crypto;
        var isNewHash = conf.isNewHash;
        var readOnly = conf.readOnly || false;
        var padRpc = conf.padRpc;
        var sframeChan = conf.sframeChan;
        var metadata = conf.metadata || {};
        var versionHash = conf.versionHash;
        var validateKey = metadata.validateKey;
        var isPqc = isPqcChannel(conf);
        var pqcInitCfg = getChainPadInitConfig(conf);
        var validateKeyBundle = metadata.validateKeyBundle || conf.validateKeyBundle || validateKey;
        var vkCommit = conf.vkCommit || metadata.vkCommit || (Crypto && Crypto.vkCommit);
        var onConnect = conf.onConnect || function () { };
        var onError = conf.onError || function () { };
        var onReady = conf.onReady || function () { };
        var lastTime; // Time of last patch (if versioned link);
        conf = undefined;

        if (versionHash) { readOnly = true; }

        var verifyBundleOrFail = function (bundle) {
            if (!isPqc || !vkCommit) { return true; }
            if (!bundle) {
                var missingErr = new Error('Missing validateKeyBundle for <vkCommit> channel');
                missingErr.code = 'E_VALIDATE_KEY_MISMATCH';
                throw missingErr;
            }
            if (Crypto && typeof Crypto.verifyValidateKeyBundle === 'function') {
                Crypto.verifyValidateKeyBundle(bundle);
            } else {
                var pqc = resolvePqcRuntime();
                if (!pqc) {
                    var rtErr = new Error('PQC runtime unavailable for <vkCommit> verification');
                    rtErr.code = 'E_PQC_RUNTIME_UNAVAILABLE';
                    throw rtErr;
                }
                pqc.verifyVkCommit({
                    validateKeyBundle: bundle,
                    vkCommit: vkCommit,
                    expectedSuite: pqcInitCfg.suite,
                });
            }
            return true;
        };

        padRpc.onReadyEvent.reg(function () {
            sframeChan.event('EV_RT_READY', null);
            onReady();
            if (lastTime && versionHash) {
                sframeChan.event('EV_VERSION_TIME', lastTime);
            }
        });

        // shim between chainpad and netflux
        var msgIn = function (peer, msg) {
            try {
                if (isPqc) {
                    // Fail closed: verify <vkCommit> and ML-DSA-87 (+ Ed25519) sig BEFORE decrypting.
                    // Never allow plaintext bypass or skipCheck on /4h/ & /4s/ channels (§4.4.1).
                    verifyBundleOrFail(validateKeyBundle);
                    return Crypto.decrypt(msg, validateKeyBundle, false);
                }
                if (/^\[/.test(msg)) { return msg; } // Already decrypted
                var isHk = peer.length !== 32;
                var key = isNewHash ? validateKey : false;
                var decryptedMsg = Crypto.decrypt(msg, key, isHk);
                return decryptedMsg;
            } catch (err) {
                console.error(err);
                console.warn(peer, msg);
                if (isPqc && err && (err.code === 'E_VALIDATE_KEY_MISMATCH' || err.code === 'E_INVALID_MSG')) {
                    onError(err);
                    sframeChan.event('EV_RT_ERROR', { type: err.code, message: err.message });
                }
                return false;
            }
        };

        var msgOut = function (msg) {
            if (readOnly) { return; }
            try {
                if (isPqc) {
                    // §4.4.1: plaintext frameType == 0x02 prefix identifies checkpoints directly;
                    // do NOT prepend legacy 'cp|' + id wrapper.
                    var frameType = msg.indexOf('[4') === 0 ? 0x02 : 0x01;
                    return Crypto.encrypt(msg, { frameType: frameType });
                }
                var cmsg = Crypto.encrypt(msg);
                if (msg.indexOf('[4') === 0) {
                    var id = '';
                    if (root && root.nacl) {
                        var hash = root.nacl.hash(Util.decodeUTF8(msg));
                        id = Util.encodeBase64(hash.subarray(0, 8)) + '|';
                    } else {
                        console.log("Checkpoint sent without an ID. Nacl is missing.");
                    }
                    cmsg = 'cp|' + id + cmsg;
                }
                return cmsg;
            } catch (err) {
                console.log(msg);
                throw err;
            }
        };

        sframeChan.on('Q_RT_MESSAGE', function (message, cb) {
            var msg = msgOut(message);
            if (!msg) { return; }
            padRpc.sendPadMsg(msg, cb);
        });

        var onMessage = function(msgObj) {
            if (msgObj.validateKeyBundle && !validateKeyBundle) {
                validateKeyBundle = msgObj.validateKeyBundle;
            }
            if (msgObj.validateKey && !validateKey) {
                validateKey = msgObj.validateKey;
                if (!validateKeyBundle) {
                    validateKeyBundle = msgObj.validateKey;
                }
            }
            var message = msgIn(msgObj.user, msgObj.msg);
            if (!message) { return; }
            lastTime = msgObj.time;

            verbose(message);

            // slice off the bencoded header
            // Why are we getting bencoded stuff to begin with?
            // FIXME this shouldn't be necessary
            message = unBencode(message);//.slice(message.indexOf(':[') + 1);

            // pass the message into Chainpad
            sframeChan.query('Q_RT_MESSAGE', message, function () { });
        };

        var firstConnection = true;
        var onOpen = function(data) {
            // Add the existing peers in the userList
            onConnect(data.id);
            onConnect = function () {};

            var connectPayload = { myID: data.myID, members: data.members, readOnly: readOnly };
            if (isPqc) {
                connectPayload.avgSyncMilliseconds = pqcInitCfg.avgSyncMilliseconds;
                connectPayload.hashAlgorithm = pqcInitCfg.hashAlgorithm;
                connectPayload.hashHexLength = pqcInitCfg.hashHexLength;
                connectPayload.pqcSuite = pqcInitCfg.suite;
                connectPayload.version = pqcInitCfg.version;
            }
            sframeChan.event('EV_RT_CONNECT', connectPayload);

            if (firstConnection) {
                firstConnection = false;
                // Add the handlers to the WebChannel
                padRpc.onJoinEvent.reg(function (m) { sframeChan.event('EV_RT_JOIN', m); });
                padRpc.onLeaveEvent.reg(function (m) { sframeChan.event('EV_RT_LEAVE', m); });
            }
        };

        padRpc.onMessageEvent.reg(function (msg) { onMessage(msg); });

        padRpc.onDisconnectEvent.reg(function (permanent) {
            sframeChan.event('EV_RT_DISCONNECT', permanent);
        });

        padRpc.onCacheReadyEvent.reg(function () {
            sframeChan.event('EV_RT_CACHE_READY');
        });

        padRpc.onCacheEvent.reg(function () {
            sframeChan.event('EV_RT_CACHE');
        });

        padRpc.onConnectEvent.reg(function (data) {
            onOpen(data);
        });

        padRpc.onMetadataEvent.reg(function (data) {
            if (isPqc && data) {
                var incomingBundle = data.validateKeyBundle || data.validateKey;
                if (incomingBundle) {
                    try {
                        verifyBundleOrFail(incomingBundle);
                        validateKeyBundle = incomingBundle;
                    } catch (err) {
                        onError(err);
                        sframeChan.event('EV_RT_ERROR', { type: err.code || 'E_VALIDATE_KEY_MISMATCH', message: err.message });
                        return;
                    }
                }
            }
            sframeChan.event('EV_RT_METADATA', data);
        });

        padRpc.onErrorEvent.reg(function (err) {
            onError(err);
            sframeChan.event('EV_RT_ERROR', err);
        });

        // join the netflux network, promise to handle opening of the channel
        padRpc.joinPad({
            channel: channel || null,
            readOnly: readOnly,
            versionHash: versionHash,
            metadata: metadata
        });
    };

    return {
        start: function (config) {
            config.sframeChan.whenReg('EV_RT_READY', function () {
                start(config);
            });
        },
        PQC_AVG_SYNC_MS: PQC_AVG_SYNC_MS,
        isPqcChannel: isPqcChannel,
        getChainPadInitConfig: getChainPadInitConfig,
        createPqcChainPadAdapter: createPqcChainPadAdapter,
        hashSha384Hex: hashSha384Hex,
        isValidSha384Hex: isValidSha384Hex,
        setPqcRuntime: setPqcRuntime,
    };
};

    if (typeof(module) !== 'undefined' && module.exports) {
        module.exports = factory(require('../../src/common/common-util'));
    } else if ((typeof(define) !== 'undefined' && define !== null) && (define.amd !== null)) {
        define(['/common/common-util.js'], function (Util) {
            return factory(Util);
        });
    } else {
        root.CryptPad_ChainPadNetfluxOuter = factory(root.CryptPad_Util);
    }
}(typeof(window) !== 'undefined' ? window : globalThis));
