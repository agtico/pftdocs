// SPDX-FileCopyrightText: 2023 XWiki CryptPad Team <contact@cryptpad.org> and contributors
// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

(function (root) {
var factory = function (Util, Nacl) {
    //var PARANOIA = true;

    var plainChunkLength = 128 * 1024;
    var cypherChunkLength = 131088;

    // -----------------------------------------------------------------------
    // Post-Quantum Cryptography (§4.1.2 Chunked AES-256-GCM) Runtime Bridge
    // -----------------------------------------------------------------------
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
                // Browser AMD/RequireJS runtime without Node ESM loader
            }
        }
        return null;
    };

    var requirePqcRuntime = function () {
        var rt = resolvePqcRuntime();
        if (!rt) {
            var err = new Error('PQC runtime is not initialized; load PostFiatPqc or call FileCrypto.setPqcRuntime()');
            err.code = 'E_PQC_RUNTIME_UNAVAILABLE';
            throw err;
        }
        return rt;
    };

    var setPqcRuntime = function (runtime) {
        _pqcRuntime = runtime || null;
    };

    var getPqcRuntime = function () {
        return resolvePqcRuntime();
    };

    var isPqcOpts = function (opts) {
        if (!opts || typeof opts !== 'object') { return false; }
        return Boolean(
            opts.isPqc
            || opts.version === '4h'
            || opts.version === '4s'
            || opts.suite === 0x01
            || opts.suite === 0x02
            || opts.envelopeSuite === 0x01
            || opts.envelopeSuite === 0x02
        );
    };

    var resolvePqcSuite = function (opts) {
        var candidate = opts && (
            opts.envelopeSuite !== undefined ? opts.envelopeSuite
                : (opts.suite !== undefined ? opts.suite : opts.version)
        );
        if (candidate === '4s' || candidate === 0x02) { return 0x02; }
        return 0x01;
    };

    var computePqcEncryptedSize = function (bytes, meta) {
        var metasize = Util.decodeUTF8(JSON.stringify(meta || {})).length;
        var chunks = bytes === 0 ? 0 : Math.ceil(bytes / plainChunkLength);
        return 34 + 4 + (metasize + 16) + bytes + (chunks * 16);
    };

    var computeEncryptedSize = function (bytes, meta, opts) {
        if (isPqcOpts(opts)) {
            return computePqcEncryptedSize(bytes, meta);
        }
        var metasize = Util.decodeUTF8(JSON.stringify(meta)).length;
        var chunks = Math.ceil(bytes / plainChunkLength);
        return metasize + 18 + (chunks * 16) + bytes;
    };

    var encodePrefix = function (p) {
        return [
            65280, // 255 << 8
            255,
        ].map(function (n, i) {
            return (p & n) >> ((1 - i) * 8);
        });
    };
    var decodePrefix = function (A) {
        return (A[0] << 8) | A[1];
    };

    var slice = function (A) {
        return Array.prototype.slice.call(A);
    };

    var createNonce = function () {
        return new Uint8Array(new Array(24).fill(0));
    };

    // New version of "increment" from @ansuz
    const increment = N => {
        // start from the last element directly without relying on confusing post-decrement behaviour
        let l = N.length - 1;
        while (l >= 0) {
            // increment the least significant byte unless it's already at its maximum
            if (N[l] !== 255) {
                N[l] += 1;
                return;
            }
            // if the loop reaches the most significant byte and the above block fails to return
            // then the nonce's state-space has been exhausted
            if (l === 0) {
                throw new Error("E_NONCE_TOO_LARGE");
            }
            // otherwise reset the lesser bytes to zero
            N[l] = 0;
            // and proceed to the next more significant byte
            l -= 1;
        }
        // the loop body will never be executed if a zero-length nonce is supplied
        // this handles that case
        throw new Error("E_EMPTY_NONCE");
    };

    var joinChunks = function (chunks) {
        return new Blob(chunks);
    };

    var _setTimeout = function (fn) {
        if (typeof setTimeout === 'function') { return setTimeout(fn); }
        return root.setTimeout(fn);
    };

    // -----------------------------------------------------------------------
    // Legacy XSalsa20-Poly1305 Chunked File Decrypt / Encrypt (Preserved)
    // -----------------------------------------------------------------------

    var decrypt = function (u8, key, done, progress) {
        var MAX = u8.length;
        var _progress = function (offset) {
            if (typeof(progress) !== 'function') { return; }
            progress(Math.min(1, offset / MAX));
        };

        var nonce = createNonce();
        var i = 0;

        var prefix = u8.subarray(0, 2);
        var metadataLength = decodePrefix(prefix);

        var res = {
            metadata: undefined,
        };

        var cancelled = false;
        var cancel = function () {
            cancelled = true;
        };

        var metaBox = new Uint8Array(u8.subarray(2, 2 + metadataLength));

        var metaChunk = Nacl.secretbox.open(metaBox, nonce, key);
        increment(nonce);

        try {
            res.metadata = JSON.parse(Util.encodeUTF8(metaChunk));
        } catch (e) {
            return _setTimeout(function () {
                done('E_METADATA_DECRYPTION');
            });
        }

        if (!res.metadata) {
            return void _setTimeout(function () {
                done('NO_METADATA');
            });
        }

        var takeChunk = function (cb) {
            _setTimeout(function () {
                var start = i * cypherChunkLength + 2 + metadataLength;
                var end = start + cypherChunkLength;
                i++;
                var box = new Uint8Array(u8.subarray(start, end));

                // decrypt the chunk
                var plaintext = Nacl.secretbox.open(box, nonce, key);
                increment(nonce);

                if (!plaintext) { return cb('DECRYPTION_ERROR'); }

                _progress(end);
                cb(void 0, plaintext);
            });
        };

        var chunks = [];

        var again = function () {
            if (cancelled) { return; }
            takeChunk(function (e, plaintext) {
                if (e) {
                    return _setTimeout(function () {
                        done(e);
                    });
                }
                if (plaintext) {
                    if ((2 + metadataLength + i * cypherChunkLength) < u8.length) { // not done
                        chunks.push(plaintext);
                        return _setTimeout(again);
                    }
                    chunks.push(plaintext);
                    res.content = joinChunks(chunks);
                    return done(void 0, res);
                }
                done('UNEXPECTED_ENDING');
            });
        };

        again();

        return {
            cancel: cancel
        };
    };

    // metadata
    /* { filename: 'raccoon.jpg', type: 'image/jpeg' } */
    var encrypt = function (u8, metadata, key) {
        var nonce = createNonce();

        // encode metadata
        var plaintext = Util.decodeUTF8(JSON.stringify(metadata));

        // if metadata is too large, drop the thumbnail.
        if (plaintext.length > 65535) {
            var temp = JSON.parse(JSON.stringify(metadata));
            delete temp.thumbnail;
            plaintext = Util.decodeUTF8(JSON.stringify(temp));
        }

        var i = 0;

        var state = 0;
        var next = function (cb) {
            if (state === 2) { return void _setTimeout(cb); }

            var start;
            var end;
            var part;
            var box;

            if (state === 0) { // metadata...
                part = new Uint8Array(plaintext);
                box = Nacl.secretbox(part, nonce, key);
                increment(nonce);

                if (box.length > 65535) {
                    return void cb('METADATA_TOO_LARGE');
                }
                var prefixed = new Uint8Array(encodePrefix(box.length)
                    .concat(slice(box)));
                state++;

                return void _setTimeout(function () {
                    cb(void 0, prefixed);
                });
            }

            // encrypt the rest of the file...
            start = i * plainChunkLength;
            end = start + plainChunkLength;

            part = u8.subarray(start, end);
            box = Nacl.secretbox(part, nonce, key);
            increment(nonce);
            i++;

            // regular data is done
            if (i * plainChunkLength >= u8.length) { state = 2; }

            _setTimeout(function () {
                cb(void 0, box);
            });
        };

        return next;
    };

    // -----------------------------------------------------------------------
    // §4.1.2 Post-Quantum Plaintext-Header Chunked AES-256-GCM File Crypto
    // Wire: fileHeaderPrefix (34 B) || u32(len(chunk0)) || chunk0 || chunk1 .. chunkN
    // -----------------------------------------------------------------------

    var encryptPqc = function (u8, metadata, opts) {
        opts = opts || {};
        var pqc = requirePqcRuntime();
        return pqc.encryptPqcFile({
            plaintext: u8 instanceof Uint8Array ? u8 : new Uint8Array(u8 || 0),
            metadata: metadata || {},
            fileMasterKey: opts.fileMasterKey || opts.cryptKey || opts.key,
            fileChanId: opts.fileChanId || opts.chanIdHex || opts.chanId,
            envelopeSuite: resolvePqcSuite(opts),
            fileSalt: opts.fileSalt,
            chunkSize: opts.chunkSize || plainChunkLength,
        });
    };

    var encryptPqcStream = function (u8, metadata, opts) {
        opts = opts || {};
        var chunkSize = opts.chunkSize || plainChunkLength;
        var result = encryptPqc(u8, metadata, opts);
        var wire = result.wire;
        var view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
        var chunk0Len = view.getUint32(34, false);
        var headerAndMetaEnd = 34 + 4 + chunk0Len;
        var cipherChunkSize = chunkSize + 16;

        var slices = [wire.subarray(0, headerAndMetaEnd)];
        for (var pos = headerAndMetaEnd; pos < wire.length; pos += cipherChunkSize) {
            slices.push(wire.subarray(pos, Math.min(pos + cipherChunkSize, wire.length)));
        }

        var idx = 0;
        var next = function (cb) {
            if (idx >= slices.length) {
                return void _setTimeout(function () {
                    cb();
                });
            }
            var out = slices[idx++];
            _setTimeout(function () {
                cb(void 0, out);
            });
        };
        next.getSha384Hex = function () { return result.sha384Hex; };
        next.getSha384Bytes = function () { return result.sha384Bytes; };
        next.getResult = function () { return result; };
        return next;
    };

    var decryptPqc = function (wireBytes, opts) {
        opts = opts || {};
        var pqc = requirePqcRuntime();
        return pqc.decryptPqcFile({
            wire: wireBytes instanceof Uint8Array ? wireBytes : new Uint8Array(wireBytes),
            fileMasterKey: opts.fileMasterKey || opts.cryptKey || opts.key,
            fileChanId: opts.fileChanId || opts.chanIdHex || opts.chanId,
            expectedSuite: opts.expectedSuite !== undefined
                ? opts.expectedSuite
                : (opts.suite !== undefined ? opts.suite : opts.version),
            expectedSha384: opts.expectedSha384,
            chunkSize: opts.chunkSize || plainChunkLength,
        });
    };

    var decryptPqcAsync = function (wireBytes, opts, done, progress) {
        var cancelled = false;
        var cancel = function () {
            cancelled = true;
        };
        _setTimeout(function () {
            if (cancelled) { return; }
            try {
                var decrypted = decryptPqc(wireBytes, opts);
                if (typeof progress === 'function') {
                    progress(1);
                }
                if (cancelled) { return; }
                done(void 0, {
                    metadata: decrypted.metadata,
                    content: typeof Blob !== 'undefined' ? joinChunks([decrypted.content]) : decrypted.content,
                    contentBytes: decrypted.content,
                    sha384Hex: decrypted.sha384Hex,
                    sha384Bytes: decrypted.sha384Bytes,
                    envelopeSuite: decrypted.envelopeSuite,
                    chunkCount: decrypted.chunkCount,
                });
            } catch (err) {
                if (cancelled) { return; }
                done((err && err.code) || 'E_DECRYPT_FAILED');
            }
        });
        return { cancel: cancel };
    };

    return {
        decrypt: decrypt,
        encrypt: encrypt,
        joinChunks: joinChunks,
        computeEncryptedSize: computeEncryptedSize,
        computePqcEncryptedSize: computePqcEncryptedSize,
        encryptPqc: encryptPqc,
        encryptPqcStream: encryptPqcStream,
        decryptPqc: decryptPqc,
        decryptPqcAsync: decryptPqcAsync,
        setPqcRuntime: setPqcRuntime,
        getPqcRuntime: getPqcRuntime,
    };
};

    if (typeof(module) !== 'undefined' && module.exports) {
        module.exports = factory(
            require('../../src/common/common-util'),
            require('tweetnacl/nacl-fast')
        );
    } else if ((typeof(define) !== 'undefined' && define !== null) && (define.amd !== null)) {
        define([
            '/common/common-util.js',
            '/components/tweetnacl/nacl-fast.min.js',
        ], function (Util) {
            return factory(Util, root.nacl);
        });
    } else {
        root.CryptPad_FileCrypto = factory(root.CryptPad_Util, root.nacl);
    }
}(typeof(window) !== 'undefined' ? window : globalThis));
