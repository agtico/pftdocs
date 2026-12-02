// SPDX-FileCopyrightText: 2024 XWiki CryptPad Team <contact@cryptpad.org> and contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const Nacl = require('tweetnacl/nacl-fast');
const CPCrypto = module.exports;
const plugins = require('./plugin-manager');

let envelope;
let provider;
let loading;

CPCrypto.decodePqcPublicKeyBundle = bytes => envelope.decodePublicKeyBundle(bytes);
CPCrypto.computePqcKeyId = bytes => envelope.computeKeyId(bytes);

CPCrypto.verifyPqcDetached = (bundleSuite, ctx, message, signature, bundle) => {
    try {
        let signerBundle = bundle;
        if (bundle.retired === true) {
            // Wave 0 accepts canonical bundles. Project the retained signing keys
            // onto a signing-only role for verification, never for identity lookup.
            signerBundle = envelope.encodePublicKeyBundle({
                bundleSuite: bundle.bundleSuite,
                keyRole: envelope.KEY_ROLES.LOGIN_BLOCK_AUTH,
                pkMldsa87: provider.base64ToBytes(bundle.pkMldsa87),
                pkEd25519: provider.base64ToBytes(bundle.pkEd25519),
            });
        }
        if (!(signerBundle instanceof Uint8Array) || signerBundle[1] !== bundleSuite) { return false; }
        return envelope.verifyBundleDetached({ signerBundle, message, signature, ctx });
    } catch (err) { return false; }
};

CPCrypto.parsePqcChainpadFrame = bytes => {
    if (!(bytes instanceof Uint8Array) || bytes.length < 7) { return null; }
    const frame = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const frameType = frame[0];
    if (frameType !== 1 && frameType !== 2) { return null; }
    const end = 5 + frame.readUInt32BE(1);
    if (end + 2 > frame.length || end === 5) { return null; }
    const length = frame.readUInt16BE(end);
    if (!length || end + 2 + length !== frame.length) { return null; }
    return { frameType, aeadFrame: frame.subarray(5, end), msgSig: frame.subarray(end + 2) };
};

CPCrypto.init = async (cb) => {
    loading ||= Promise.all([
        import('../src/common/pqc-envelope.mjs'),
        import('../src/common/pqc-provider.mjs'),
    ]);
    try {
        [envelope, provider] = await loading;
    } catch (err) {
        if (cb) { return cb(err); }
        throw err;
    }
    const crypto = {};
    crypto.open = (signedMsg, validateKey) => {
        return Nacl.sign.open(signedMsg, validateKey);
    };
    crypto.detachedVerify = (signedBuffer, signatureBuffer, validateKey) => {
        return Nacl.sign.detached.verify(signedBuffer, signatureBuffer, validateKey);
    };
    if (plugins.SODIUM && plugins.SODIUM.crypto) {
        let c = plugins.SODIUM.crypto;
        if (c.open) { crypto.open = c.open; }
        if (c.detachedVerify) { crypto.detachedVerify = c.detachedVerify; }
    }

    Object.assign(crypto, {
        verifyPqcDetached: CPCrypto.verifyPqcDetached,
        decodePqcPublicKeyBundle: CPCrypto.decodePqcPublicKeyBundle,
        computePqcKeyId: CPCrypto.computePqcKeyId,
        parsePqcChainpadFrame: CPCrypto.parsePqcChainpadFrame,
        envelope, provider,
    });
    if (cb) { cb(undefined, crypto); }
    return crypto;
};
