// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';

import {
    AES_256_GCM_KEY_BYTES,
    AES_256_GCM_NONCE_BYTES,
    ED25519_KEY_BYTES,
    ED25519_SIGNATURE_BYTES,
    ML_DSA_87_PUBLIC_KEY_BYTES,
    ML_DSA_87_SECRET_KEY_BYTES,
    ML_DSA_87_SIGNATURE_BYTES,
    ML_KEM_1024_CIPHERTEXT_BYTES,
    ML_KEM_1024_PUBLIC_KEY_BYTES,
    ML_KEM_1024_SECRET_KEY_BYTES,
    ML_KEM_1024_SHARED_SECRET_BYTES,
    X25519_KEY_BYTES,
    aes256GcmDecrypt,
    aes256GcmEncrypt,
    base64ToBytes,
    base64UrlToBytes,
    bytesToBase64,
    bytesToBase64Url,
    bytesToHex,
    bytesToUtf8,
    constantTimeEqual,
    ed25519KeyGen,
    ed25519Sign,
    ed25519Verify,
    getProviderCapabilities,
    hexToBytes,
    hkdfSha512,
    hmacSha384,
    mlDsa87KeyGen,
    mlDsa87Sign,
    mlDsa87Verify,
    mlKem1024Decaps,
    mlKem1024Encaps,
    mlKem1024KeyGen,
    pbkdf2Sha512,
    pbkdf2Sha512Async,
    randomBytes,
    scryptKdf,
    scryptKdfAsync,
    sha384,
    sha512,
    utf8ToBytes,
    x25519KeyGen,
    x25519SharedSecret,
} from '../../src/common/pqc-provider.mjs';

import {
    AEAD_FRAME_OVERHEAD_BYTES,
    ALLOWED_ENVELOPE_MASK,
    FILE_HEADER_PREFIX_BYTES,
    FRAME_TYPES,
    HYBRID_KEM_TRANSCRIPT_BYTES,
    HYBRID_PUBLIC_KEY_BUNDLE_BYTES,
    HYBRID_SIGNATURE_BYTES,
    KEY_ROLES,
    LP,
    LP16,
    MAILBOX_HYBRID_OVERHEAD_BYTES,
    MAILBOX_STRICT_OVERHEAD_BYTES,
    STRICT_KEM_TRANSCRIPT_BYTES,
    STRICT_SIGNATURE_BYTES,
    SUITE_IDS,
    SUITE_NAMES,
    canonicalizeJson,
    combineKemSecrets,
    computeKeyId,
    concatBytes,
    createReplayCache,
    decodeFileHeaderPrefix,
    decodePublicKeyBundle,
    decryptAeadFrame,
    decryptFileChunk,
    deriveAeadFrameSubkey,
    deriveFileKey,
    encodeFileHeaderPrefix,
    encodePublicKeyBundle,
    encryptAeadFrame,
    encryptFileChunk,
    hybridKemDecaps,
    hybridKemEncaps,
    openMailboxEnvelope,
    readLpbCursor,
    sealMailboxEnvelope,
    signBundleDetached,
    u8,
    u16,
    u32,
    u64,
    validateReplayAndAge,
    verifyBundleDetached,
} from '../../src/common/pqc-envelope.mjs';

function fillBytes(len, val) {
    return new Uint8Array(len).fill(val);
}

function makeIdentity(suiteId, seedOffset) {
    const kem = mlKem1024KeyGen(fillBytes(64, seedOffset));
    const dsa = mlDsa87KeyGen(fillBytes(32, seedOffset + 1));
    const isHybrid = suiteId === SUITE_IDS.PQC_HYBRID_CNSA2_V1;
    const xk = isHybrid ? x25519KeyGen(fillBytes(32, seedOffset + 2)) : null;
    const ed = isHybrid ? ed25519KeyGen(fillBytes(32, seedOffset + 3)) : null;

    const bundleBytes = encodePublicKeyBundle({
        bundleSuite: suiteId,
        keyRole: KEY_ROLES.ACCOUNT_IDENTITY,
        allowedEnvelopeMask: isHybrid ? ALLOWED_ENVELOPE_MASK.HYBRID_AND_STRICT : ALLOWED_ENVELOPE_MASK.STRICT,
        pkMlkem1024: kem.publicKey,
        pkX25519: xk ? xk.publicKey : new Uint8Array(0),
        pkMldsa87: dsa.publicKey,
        pkEd25519: ed ? ed.publicKey : new Uint8Array(0),
    });
    const bundle = decodePublicKeyBundle(bundleBytes);
    return {
        bundle,
        bundleBytes,
        skMlkem1024: kem.secretKey,
        skX25519: xk ? xk.secretKey : undefined,
        skMldsa87: dsa.secretKey,
        skEd25519: ed ? ed.secretKey : undefined,
    };
}

// ---------------------------------------------------------------------------
// §6 Known-Answer Test Vectors (Byte-for-Byte Spec Conformance)
// ---------------------------------------------------------------------------

test('§6.1 Vector 1 — Subkeyed AES-256-GCM AEAD Frame (§4.1.1)', () => {
    const channelId = utf8ToBytes('0123456789abcdef0123456789abcdef');
    const extraContext = new Uint8Array(0);
    const masterSymKey = fillBytes(32, 0x11);
    const salt = fillBytes(32, 0x22);
    const plaintext = utf8ToBytes('{"op":"insert","pos":0,"text":"hello pqc"}');
    assert.equal(plaintext.length, 42);

    const { aad, aadHash, msgKey, msgNonce } = deriveAeadFrameSubkey({
        envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        frameType: FRAME_TYPES.CHAINPAD_PATCH,
        channelId,
        extraContext,
        masterSymKey,
        salt,
    });

    assert.equal(aad.length, 43);
    assert.equal(
        bytesToHex(aad),
        '01010100000020303132333435363738396162636465663031323334353637383961626364656600000000'
    );
    assert.equal(
        bytesToHex(aadHash),
        'fbaa5b3d161c4498e33da2786935b0b51aba0b29484ca141ada0ffe43bda6e75c785bdd3ef77cbc43fef41e9edf7ac0b'
    );
    assert.equal(
        bytesToHex(msgKey),
        '5416226af350011cce2a5821b1e14b013cda9e8ec459cb6e9980ab521e78ce9a'
    );
    assert.equal(
        bytesToHex(msgNonce),
        '0f43f0f387f6f67e8be2aad4'
    );

    const aeadFrame = encryptAeadFrame({
        envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        frameType: FRAME_TYPES.CHAINPAD_PATCH,
        channelId,
        extraContext,
        masterSymKey,
        plaintext,
        salt,
    });

    assert.equal(aeadFrame.length, AEAD_FRAME_OVERHEAD_BYTES + plaintext.length);
    assert.equal(aeadFrame.length, 93);
    assert.equal(
        bytesToHex(aeadFrame),
        '01010122222222222222222222222222222222222222222222222222222222222222229672811e046ac882196cdedf128fc891e901cf50791444c55c9fe0b0249626be73153eadbf22c05799db42b91f8e7ab12f61c3ed9943d523553d'
    );

    const decrypted = decryptAeadFrame({
        frame: aeadFrame,
        expectedEnvelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        expectedFrameType: FRAME_TYPES.CHAINPAD_PATCH,
        channelId,
        extraContext,
        masterSymKey,
    });
    assert.deepEqual(decrypted.plaintext, plaintext);
    assert.equal(decrypted.envelopeSuite, SUITE_IDS.PQC_HYBRID_CNSA2_V1);
    assert.equal(decrypted.frameType, FRAME_TYPES.CHAINPAD_PATCH);

    // Uniform E_DECRYPT_FAILED on tampering or AAD mismatch
    const tampered = aeadFrame.slice();
    tampered[tampered.length - 1] ^= 0x01;
    assert.throws(
        () => decryptAeadFrame({ frame: tampered, channelId, extraContext, masterSymKey }),
        (err) => err.message === 'E_DECRYPT_FAILED' && err.code === 'E_DECRYPT_FAILED'
    );
    assert.throws(
        () => decryptAeadFrame({ frame: aeadFrame, channelId: 'wrong', extraContext, masterSymKey }),
        (err) => err.message === 'E_DECRYPT_FAILED' && err.code === 'E_DECRYPT_FAILED'
    );
    assert.throws(
        () => decryptAeadFrame({
            frame: aeadFrame,
            expectedFrameType: FRAME_TYPES.DRIVE_ENTRY,
            channelId,
            extraContext,
            masterSymKey,
        }),
        (err) => err.message === 'E_DECRYPT_FAILED' && err.code === 'E_DECRYPT_FAILED'
    );
});

test('§6.2 Vector 2 — Chunked File Plaintext Header + Chunk 0 (§4.1.2)', () => {
    const fileChanId = utf8ToBytes('aabbccddeeff00112233445566778899aabbccddeeff0011');
    const fileMasterKey = fillBytes(32, 0x33);
    const fileSalt = fillBytes(32, 0x44);
    const chunk0Plain = utf8ToBytes('{"name":"spec.pdf","type":"application/pdf"}');
    assert.equal(chunk0Plain.length, 44);

    const fileHeaderPrefix = encodeFileHeaderPrefix({
        envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        fileSalt,
    });
    assert.equal(fileHeaderPrefix.length, FILE_HEADER_PREFIX_BYTES);

    const fileKey = deriveFileKey({ fileMasterKey, fileSalt, fileChanId });
    assert.equal(
        bytesToHex(fileKey),
        'c68e16f02c07b75cf43a2c6cf0441aca90fb7fb666e62b8c12030320ee23717f'
    );

    const chunk0Box = encryptFileChunk({
        fileHeaderPrefix,
        fileKey,
        fileChanId,
        chunkIndex: 0,
        isFinal: true,
        plaintext: chunk0Plain,
    });
    assert.equal(chunk0Box.length, 60);

    const fileWire = concatBytes(fileHeaderPrefix, u32(chunk0Box.length), chunk0Box);
    assert.equal(fileWire.length, 98);
    assert.equal(
        bytesToHex(fileWire),
        '010144444444444444444444444444444444444444444444444444444444444444440000003c89ae630d4df48498c43211045a5b685832474105ececd24344b65ad5c26eb761ab0af67b82b3360e67f2fc5084d481ef716abb35b64baca419e5ea63'
    );

    const decodedHeader = decodeFileHeaderPrefix(fileWire);
    assert.equal(decodedHeader.envelopeSuite, SUITE_IDS.PQC_HYBRID_CNSA2_V1);
    assert.deepEqual(decodedHeader.fileSalt, fileSalt);

    const recovered = decryptFileChunk({
        fileHeaderPrefix: decodedHeader.fileHeaderPrefix,
        fileKey,
        fileChanId,
        chunkIndex: 0,
        isFinal: true,
        ciphertext: chunk0Box,
    });
    assert.deepEqual(recovered, chunk0Plain);

    // Wrong isFinal flag or chunkIndex fails closed with uniform E_DECRYPT_FAILED
    assert.throws(
        () => decryptFileChunk({
            fileHeaderPrefix,
            fileKey,
            fileChanId,
            chunkIndex: 0,
            isFinal: false,
            ciphertext: chunk0Box,
        }),
        (err) => err.message === 'E_DECRYPT_FAILED'
    );
});

test('§6.3 Vector 3 — /4h/ Password-Stretched Key Schedule (§4.2)', async () => {
    const editSeed = fillBytes(32, 0x55);
    const editKeyStr = bytesToBase64Url(editSeed);
    assert.equal(editKeyStr, 'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU');
    assert.deepEqual(base64UrlToBytes(editKeyStr), editSeed);

    const password = utf8ToBytes('correct-horse-battery-staple');

    const pwdSaltEdit = sha384(
        concatBytes(LP('pftdocs-pqc-v1:url-pwd-salt'), LP(editSeed))
    ).slice(0, 32);
    assert.equal(
        bytesToHex(pwdSaltEdit),
        'ca06062d7157c4f17535a14619513390d0c434598a79b4f5c04175c846c8eb72'
    );

    const pwdKeyEdit = scryptKdf({
        password,
        salt: pwdSaltEdit,
        N: 32768,
        r: 8,
        p: 1,
        dkLen: 32,
    });
    assert.equal(
        bytesToHex(pwdKeyEdit),
        '7cb4b3fee9aa71e0c94cb663465cc71242feba9fe543b921ae7fc753aa24e90b'
    );

    const pwdKeyEditAsync = await scryptKdfAsync({
        password,
        salt: pwdSaltEdit,
        N: 32768,
        r: 8,
        p: 1,
        dkLen: 32,
    });
    assert.deepEqual(pwdKeyEditAsync, pwdKeyEdit);

    const mldsaSeed = hkdfSha512({
        salt: pwdKeyEdit,
        ikm: editSeed,
        info: LP('pftdocs-pqc-v1:doc:mldsa87-seed'),
        len: 32,
    });
    assert.equal(
        bytesToHex(mldsaSeed),
        '4a0e4d7864e1aa7ab5361eef6b9b1e08880fb770569fcd40f52175b35ed7c95f'
    );

    const ed25519Seed = hkdfSha512({
        salt: pwdKeyEdit,
        ikm: editSeed,
        info: LP('pftdocs-pqc-v1:doc:ed25519-seed'),
        len: 32,
    });
    assert.equal(
        bytesToHex(ed25519Seed),
        'f234d1acad930a92e1f4ceacca177316b84eae883d6ea860469d043e0a5fa9b3'
    );

    const viewSeed = hkdfSha512({
        salt: pwdKeyEdit,
        ikm: editSeed,
        info: LP('pftdocs-pqc-v1:doc:view-seed'),
        len: 32,
    });
    assert.equal(
        bytesToHex(viewSeed),
        '4e0db02863de642c6513613d579a0cd7b109053bbf04d2bb7eb18be6cb7053eb'
    );
    assert.equal(
        bytesToBase64Url(viewSeed),
        'Tg2wKGPeZCxlE2E9V5oM17EJBTu_BNK7frGL5stwU-s'
    );

    const pwdSaltView = sha384(
        concatBytes(LP('pftdocs-pqc-v1:url-pwd-salt'), LP(viewSeed))
    ).slice(0, 32);
    const pwdKeyView = scryptKdf({
        password,
        salt: pwdSaltView,
        N: 32768,
        r: 8,
        p: 1,
        dkLen: 32,
    });
    assert.equal(
        bytesToHex(pwdKeyView),
        '3cc2bb14538e5eed20a58cb97fefb485fa96592736872e376ec14710eb065b0d'
    );

    const chanIdBytes = hkdfSha512({
        salt: pwdKeyView,
        ikm: viewSeed,
        info: LP('pftdocs-pqc-v1:doc:chan-id'),
        len: 16,
    });
    assert.equal(bytesToHex(chanIdBytes), '041dc26d552c38ab7cc1281a7e9c2fa1');

    const contentKey = hkdfSha512({
        salt: pwdKeyView,
        ikm: viewSeed,
        info: LP('pftdocs-pqc-v1:doc:content-key'),
        len: 32,
    });
    assert.equal(
        bytesToHex(contentKey),
        '6fd77f267a944d16c21b8d84458abd25f30e50d13629162d763da7316c15d0f4'
    );
});

test('§6.4 Vector 4 — Hybrid KEM Combiner KDF & Bundle keyId (§3.2, §4.3.1)', () => {
    const ctPq = fillBytes(1568, 0xa1);
    const ssPq = fillBytes(32, 0xb2);
    const ephPk = fillBytes(32, 0xc3);
    const ssCl = fillBytes(32, 0xd4);
    const pkMlkem1024 = fillBytes(1568, 0xe5);
    const pkX25519 = fillBytes(32, 0xf6);
    const pkMldsa87 = fillBytes(2592, 0x77);
    const pkEd25519 = fillBytes(32, 0x88);

    const bundleBytes = encodePublicKeyBundle({
        bundleSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        keyRole: KEY_ROLES.ACCOUNT_IDENTITY,
        allowedEnvelopeMask: ALLOWED_ENVELOPE_MASK.HYBRID_AND_STRICT,
        pkMlkem1024,
        pkX25519,
        pkMldsa87,
        pkEd25519,
    });
    assert.equal(bundleBytes.length, HYBRID_PUBLIC_KEY_BUNDLE_BYTES);
    assert.equal(bundleBytes.length, 4236);

    const { keyIdBytes, keyIdStr } = computeKeyId(bundleBytes);
    assert.equal(keyIdBytes.length, 48);
    assert.equal(keyIdStr.length, 64);
    assert.equal(keyIdStr, 'RrrI0zpiE2a9YloECab89WS79zju5pqQksQ0sBgX4xO6FMGGc8FV1dDIT5xaniR_');

    const decoded = decodePublicKeyBundle(bundleBytes);
    assert.equal(decoded.bundleSuite, SUITE_IDS.PQC_HYBRID_CNSA2_V1);
    assert.equal(decoded.keyRole, KEY_ROLES.ACCOUNT_IDENTITY);
    assert.equal(decoded.allowedEnvelopeMask, ALLOWED_ENVELOPE_MASK.HYBRID_AND_STRICT);
    assert.equal(decoded.keyIdStr, keyIdStr);
    assert.deepEqual(decoded.pkMlkem1024, pkMlkem1024);
    assert.deepEqual(decoded.pkX25519, pkX25519);
    assert.deepEqual(decoded.pkMldsa87, pkMldsa87);
    assert.deepEqual(decoded.pkEd25519, pkEd25519);

    const { kemTranscript, transcriptHash, encKey, encNonce } = combineKemSecrets({
        envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        ctPq,
        ephPk,
        recipientPkMlkem1024: pkMlkem1024,
        recipientPkX25519: pkX25519,
        ssPq,
        ssCl,
        contextLabel: 'mailbox',
    });

    assert.equal(kemTranscript.length, HYBRID_KEM_TRANSCRIPT_BYTES);
    assert.equal(kemTranscript.length, 3209);
    assert.equal(
        bytesToHex(transcriptHash),
        'da651514df8e5098f4858245f7f75c9c3cb36f1fbe0613e5cb01434fbe97041dbbc308d290d56e64fb20b95c421f013e'
    );
    assert.equal(
        bytesToHex(encKey),
        '0eab229af78000dbf6600120529f25f2e2830c304c16be451ec9eb1ff507cbe7'
    );
    assert.equal(
        bytesToHex(encNonce),
        '51524feaeb7cbd739c957242'
    );
});

// ---------------------------------------------------------------------------
// Primitive Provider Tests (ML-KEM-1024, ML-DSA-87, X25519, Ed25519, KDFs)
// ---------------------------------------------------------------------------

test('ML-KEM-1024 deterministic 64-byte seeded keygen & encaps/decaps roundtrip', () => {
    const seed64 = fillBytes(64, 0x42);
    const kp1 = mlKem1024KeyGen(seed64);
    const kp2 = mlKem1024KeyGen(seed64);

    assert.equal(kp1.publicKey.length, ML_KEM_1024_PUBLIC_KEY_BYTES);
    assert.equal(kp1.secretKey.length, ML_KEM_1024_SECRET_KEY_BYTES);
    assert.deepEqual(kp1.publicKey, kp2.publicKey);
    assert.deepEqual(kp1.secretKey, kp2.secretKey);

    const enc1 = mlKem1024Encaps(kp1.publicKey);
    assert.equal(enc1.ciphertext.length, ML_KEM_1024_CIPHERTEXT_BYTES);
    assert.equal(enc1.cipherText.length, ML_KEM_1024_CIPHERTEXT_BYTES);
    assert.equal(enc1.sharedSecret.length, ML_KEM_1024_SHARED_SECRET_BYTES);

    const dec1 = mlKem1024Decaps(enc1.ciphertext, kp1.secretKey);
    assert.deepEqual(dec1, enc1.sharedSecret);

    // Deterministic encapsulation with explicit 32-byte randomness
    const msgRand = fillBytes(32, 0x7a);
    const det1 = mlKem1024Encaps(kp1.publicKey, msgRand);
    const det2 = mlKem1024Encaps(kp1.publicKey, msgRand);
    assert.deepEqual(det1.ciphertext, det2.ciphertext);
    assert.deepEqual(det1.sharedSecret, det2.sharedSecret);
    assert.deepEqual(mlKem1024Decaps(det1.ciphertext, kp1.secretKey), det1.sharedSecret);

    // Implicit rejection: tampered ciphertext yields a different shared secret
    const badCt = det1.ciphertext.slice();
    badCt[0] ^= 0xff;
    const decBad = mlKem1024Decaps(badCt, kp1.secretKey);
    assert.equal(constantTimeEqual(decBad, det1.sharedSecret), false);
});

test('ML-DSA-87 deterministic 32-byte seeded keygen & pure FIPS 204 ctx sign/verify', () => {
    const seed32 = fillBytes(32, 0x99);
    const kp1 = mlDsa87KeyGen(seed32);
    const kp2 = mlDsa87KeyGen(seed32);

    assert.equal(kp1.publicKey.length, ML_DSA_87_PUBLIC_KEY_BYTES);
    assert.equal(kp1.secretKey.length, ML_DSA_87_SECRET_KEY_BYTES);
    assert.deepEqual(kp1.publicKey, kp2.publicKey);
    assert.deepEqual(kp1.secretKey, kp2.secretKey);

    const message = utf8ToBytes('post-quantum cryptpad pure FIPS 204 test');
    const ctx = 'pftdocs-pqc-v1:unit-test';
    const sig = mlDsa87Sign({ secretKey: kp1.secretKey, message, ctx });
    assert.equal(sig.length, ML_DSA_87_SIGNATURE_BYTES);

    assert.equal(mlDsa87Verify({ publicKey: kp1.publicKey, message, signature: sig, ctx }), true);
    // Wrong context MUST fail
    assert.equal(
        mlDsa87Verify({ publicKey: kp1.publicKey, message, signature: sig, ctx: 'pftdocs-pqc-v1:wrong-ctx' }),
        false
    );
    // Tampered message MUST fail
    const badMsg = message.slice();
    badMsg[0] ^= 0x01;
    assert.equal(mlDsa87Verify({ publicKey: kp1.publicKey, message: badMsg, signature: sig, ctx }), false);
    // Tampered signature MUST fail
    const badSig = sig.slice();
    badSig[100] ^= 0x80;
    assert.equal(mlDsa87Verify({ publicKey: kp1.publicKey, message, signature: badSig, ctx }), false);
    // Missing or empty ctx MUST throw
    assert.throws(() => mlDsa87Sign({ secretKey: kp1.secretKey, message, ctx: '' }), RangeError);
    assert.throws(() => mlDsa87Sign({ secretKey: kp1.secretKey, message, ctx: 'a'.repeat(256) }), RangeError);
});

test('X25519 low-order rejection, Ed25519, HMAC-SHA-384, PBKDF2-SHA-512, AES-GCM, encodings', async () => {
    const alice = x25519KeyGen(fillBytes(32, 0x10));
    const bob = x25519KeyGen(fillBytes(32, 0x20));
    assert.equal(alice.publicKey.length, X25519_KEY_BYTES);
    assert.deepEqual(
        x25519SharedSecret(alice.secretKey, bob.publicKey),
        x25519SharedSecret(bob.secretKey, alice.publicKey)
    );
    // All-zero low-order public key MUST be rejected
    assert.throws(() => x25519SharedSecret(alice.secretKey, new Uint8Array(32)));

    const ed = ed25519KeyGen(fillBytes(32, 0x30));
    assert.equal(ed.publicKey.length, ED25519_KEY_BYTES);
    const msg = utf8ToBytes('ed25519 check');
    const esig = ed25519Sign(ed.secretKey, msg);
    assert.equal(esig.length, ED25519_SIGNATURE_BYTES);
    assert.equal(ed25519Verify(ed.publicKey, msg, esig), true);
    const badEsig = esig.slice();
    badEsig[0] ^= 0x01;
    assert.equal(ed25519Verify(ed.publicKey, msg, badEsig), false);

    // HMAC-SHA-384 & SHA-512
    const mac = hmacSha384(fillBytes(32, 0xaa), msg);
    assert.equal(mac.length, 48);
    assert.equal(sha512(msg).length, 64);

    // PBKDF2-SHA-512 sync vs async parity
    const pSync = pbkdf2Sha512({ password: 'test-password', salt: fillBytes(16, 0x5a), iterations: 1000, dkLen: 32 });
    const pAsync = await pbkdf2Sha512Async({ password: 'test-password', salt: fillBytes(16, 0x5a), iterations: 1000, dkLen: 32 });
    assert.deepEqual(pAsync, pSync);

    // AES-256-GCM uniform E_DECRYPT_FAILED
    const key = randomBytes(AES_256_GCM_KEY_BYTES);
    const nonce = randomBytes(AES_256_GCM_NONCE_BYTES);
    const aad = utf8ToBytes('aad-ctx');
    const ct = aes256GcmEncrypt({ key, nonce, plaintext: msg, aad });
    assert.deepEqual(aes256GcmDecrypt({ key, nonce, ciphertext: ct, aad }), msg);
    assert.throws(
        () => aes256GcmDecrypt({ key, nonce, ciphertext: ct, aad: utf8ToBytes('wrong') }),
        (err) => err.message === 'E_DECRYPT_FAILED' && err.code === 'E_DECRYPT_FAILED'
    );

    // Encoding roundtrips & constantTimeEqual
    for (const len of [0, 1, 2, 3, 4, 31, 32, 33, 64, 255]) {
        const buf = randomBytes(len);
        assert.deepEqual(hexToBytes(bytesToHex(buf)), buf);
        assert.deepEqual(base64ToBytes(bytesToBase64(buf)), buf);
        assert.deepEqual(base64UrlToBytes(bytesToBase64Url(buf)), buf);
    }
    assert.equal(bytesToUtf8(utf8ToBytes('hello Δ 🚀')), 'hello Δ 🚀');
    assert.equal(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true);
    assert.equal(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])), false);
    assert.equal(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3])), false);
    assert.ok(getProviderCapabilities().runtime.startsWith('node-'));
});

// ---------------------------------------------------------------------------
// LPB-v1 Cursor, RFC 8785 JCS, & Suite Constants
// ---------------------------------------------------------------------------

test('LPB-v1 cursor bounds checking and RFC 8785 JCS canonicalization', () => {
    assert.equal(SUITE_NAMES[SUITE_IDS.LEGACY_NACL_V2], 'LEGACY_NACL_V2');
    assert.equal(SUITE_NAMES[SUITE_IDS.PQC_HYBRID_CNSA2_V1], 'PQC_HYBRID_CNSA2_V1');
    assert.equal(SUITE_NAMES[SUITE_IDS.PQC_STRICT_CNSA2_V1], 'PQC_STRICT_CNSA2_V1');

    const encoded = concatBytes(u8(0x01), u16(0x1234), u32(0xdeadbeef), u64(0x0102030405060708n), LP('abc'), LP16('xy'));
    const cursor = readLpbCursor(encoded);
    assert.equal(cursor.readU8(), 0x01);
    assert.equal(cursor.readU16(), 0x1234);
    assert.equal(cursor.readU32(), 0xdeadbeef);
    assert.equal(cursor.readU64(), 0x0102030405060708n);
    assert.equal(bytesToUtf8(cursor.readLP()), 'abc');
    assert.equal(bytesToUtf8(cursor.readLP16()), 'xy');
    cursor.assertEOF();

    // Trailing bytes MUST fail closed
    const withTrailing = concatBytes(encoded, u8(0x00));
    const c2 = readLpbCursor(withTrailing);
    c2.readBytes(encoded.length);
    assert.throws(() => c2.assertEOF(), (err) => err.code === 'E_LPB_TRAILING_BYTES');

    // Truncated buffer MUST fail closed
    const truncated = encoded.slice(0, encoded.length - 1);
    const c3 = readLpbCursor(truncated);
    c3.readU8();
    c3.readU16();
    c3.readU32();
    c3.readU64();
    c3.readLP();
    assert.throws(() => c3.readLP16(), (err) => err.code === 'E_LPB_TRUNCATED');

    // RFC 8785 JCS key sorting & edge cases
    assert.equal(
        canonicalizeJson({ b: 2, a: 1, nested: { z: true, m: -0, skip: undefined }, arr: [1, undefined, 'x'] }),
        '{"a":1,"arr":[1,null,"x"],"b":2,"nested":{"m":0,"z":true}}'
    );
    assert.throws(() => canonicalizeJson({ bad: NaN }), RangeError);
    assert.throws(() => canonicalizeJson({ bad: Infinity }), RangeError);
});

// ---------------------------------------------------------------------------
// §3.3 Detached Hybrid & Strict Signatures (Bit-Flip & Suite Pinning)
// ---------------------------------------------------------------------------

test('§3.3 hybridSig (4,695 B) & strictSig (4,631 B) bit-flip & suite-pinning enforcement', () => {
    const hybridId = makeIdentity(SUITE_IDS.PQC_HYBRID_CNSA2_V1, 0x01);
    const strictId = makeIdentity(SUITE_IDS.PQC_STRICT_CNSA2_V1, 0x11);
    const message = utf8ToBytes('detached signature payload');
    const ctx = 'pftdocs-pqc-v1:chainpad-msg';

    const hybridSig = signBundleDetached({
        signerBundle: hybridId.bundle,
        skMldsa87: hybridId.skMldsa87,
        skEd25519: hybridId.skEd25519,
        message,
        ctx,
    });
    assert.equal(hybridSig.length, HYBRID_SIGNATURE_BYTES);
    assert.equal(hybridSig.length, 4695);
    assert.equal(
        verifyBundleDetached({ signerBundle: hybridId.bundle, message, signature: hybridSig, ctx }),
        true
    );

    // Flip 1 bit in ML-DSA-87 signature (offset 2..4628) -> MUST fail closed
    const flipMldsa = hybridSig.slice();
    flipMldsa[200] ^= 0x01;
    assert.equal(
        verifyBundleDetached({ signerBundle: hybridId.bundle, message, signature: flipMldsa, ctx }),
        false
    );

    // Flip 1 bit in Ed25519 signature (last 64 bytes) -> MUST fail closed
    const flipEd25519 = hybridSig.slice();
    flipEd25519[flipEd25519.length - 1] ^= 0x01;
    assert.equal(
        verifyBundleDetached({ signerBundle: hybridId.bundle, message, signature: flipEd25519, ctx }),
        false
    );

    // Wrong ctx -> MUST fail closed
    assert.equal(
        verifyBundleDetached({ signerBundle: hybridId.bundle, message, signature: hybridSig, ctx: 'wrong-ctx' }),
        false
    );

    // Strict signature (4,631 B)
    const strictSig = signBundleDetached({
        signerBundle: strictId.bundle,
        skMldsa87: strictId.skMldsa87,
        message,
        ctx,
    });
    assert.equal(strictSig.length, STRICT_SIGNATURE_BYTES);
    assert.equal(strictSig.length, 4631);
    assert.equal(
        verifyBundleDetached({ signerBundle: strictId.bundle, message, signature: strictSig, ctx }),
        true
    );

    // Flip 1 bit in strict ML-DSA-87 signature -> MUST fail closed
    const flipStrict = strictSig.slice();
    flipStrict[50] ^= 0x04;
    assert.equal(
        verifyBundleDetached({ signerBundle: strictId.bundle, message, signature: flipStrict, ctx }),
        false
    );

    // Suite pinning: hybrid bundle MUST reject a strict-formatted signature even with same ML-DSA-87 key
    const forgedStrictFromHybrid = signBundleDetached({
        bundleSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1,
        skMldsa87: hybridId.skMldsa87,
        message,
        ctx,
    });
    assert.equal(
        verifyBundleDetached({ signerBundle: hybridId.bundle, message, signature: forgedStrictFromHybrid, ctx }),
        false
    );
});

// ---------------------------------------------------------------------------
// §4.3.1 Hybrid & Strict KEM Encaps/Decaps & Anti-Downgrade
// ---------------------------------------------------------------------------

test('§4.3.1 hybridKemEncaps / hybridKemDecaps roundtrip (0x01 hybrid & 0x02 strict)', () => {
    const hybridRecip = makeIdentity(SUITE_IDS.PQC_HYBRID_CNSA2_V1, 0x21);
    const strictRecip = makeIdentity(SUITE_IDS.PQC_STRICT_CNSA2_V1, 0x31);

    // Hybrid 0x01
    const hEnc = hybridKemEncaps({
        recipientBundle: hybridRecip.bundle,
        envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        contextLabel: 'mailbox',
    });
    assert.equal(hEnc.kemTranscript.length, HYBRID_KEM_TRANSCRIPT_BYTES);
    assert.equal(hEnc.ephPk.length, 32);

    const hDec = hybridKemDecaps({
        envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        ctPq: hEnc.ctPq,
        ephPk: hEnc.ephPk,
        recipientBundle: hybridRecip.bundle,
        recipientSkMlkem1024: hybridRecip.skMlkem1024,
        recipientSkX25519: hybridRecip.skX25519,
        contextLabel: 'mailbox',
    });
    assert.deepEqual(hDec.transcriptHash, hEnc.transcriptHash);
    assert.deepEqual(hDec.encKey, hEnc.encKey);
    assert.deepEqual(hDec.encNonce, hEnc.encNonce);

    // Strict 0x02
    const sEnc = hybridKemEncaps({
        recipientBundle: strictRecip.bundle,
        envelopeSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1,
        contextLabel: 'mailbox',
    });
    assert.equal(sEnc.kemTranscript.length, STRICT_KEM_TRANSCRIPT_BYTES);
    assert.equal(sEnc.ephPk.length, 0);

    const sDec = hybridKemDecaps({
        envelopeSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1,
        ctPq: sEnc.ctPq,
        ephPk: sEnc.ephPk,
        recipientBundle: strictRecip.bundle,
        recipientSkMlkem1024: strictRecip.skMlkem1024,
        contextLabel: 'mailbox',
    });
    assert.deepEqual(sDec.transcriptHash, sEnc.transcriptHash);
    assert.deepEqual(sDec.encKey, sEnc.encKey);
    assert.deepEqual(sDec.encNonce, sEnc.encNonce);

    // Anti-downgrade: strict recipient (allowedEnvelopeMask = 0x02) rejects 0x01
    assert.throws(
        () => hybridKemEncaps({
            recipientBundle: strictRecip.bundle,
            envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
            contextLabel: 'mailbox',
        }),
        (err) => err.code === 'E_SUITE_NOT_ALLOWED'
    );
    assert.throws(
        () => hybridKemDecaps({
            envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
            ctPq: hEnc.ctPq,
            ephPk: hEnc.ephPk,
            recipientBundle: strictRecip.bundle,
            recipientSkMlkem1024: strictRecip.skMlkem1024,
            recipientSkX25519: fillBytes(32, 0x01),
            contextLabel: 'mailbox',
        }),
        (err) => err.message === 'E_DECRYPT_FAILED' && err.code === 'E_DECRYPT_FAILED'
    );
});

// ---------------------------------------------------------------------------
// §4.3.2 Full Mailbox Envelope Roundtrip, Tamper, Write Gate, Replay & Age
// ---------------------------------------------------------------------------

test('§4.3.2 sealMailboxEnvelope / openMailboxEnvelope (hybrid 0x01 + exact 6,329 B overhead & strict 0x02)', () => {
    const aliceHybrid = makeIdentity(SUITE_IDS.PQC_HYBRID_CNSA2_V1, 0x41);
    const bobHybrid = makeIdentity(SUITE_IDS.PQC_HYBRID_CNSA2_V1, 0x51);
    const nowMs = Date.parse('2026-12-02T22:00:00.000Z');
    const sentAt = '2026-12-02T21:55:00.000Z';

    const sealed = sealMailboxEnvelope({
        recipientBundle: bobHybrid.bundle,
        senderBundle: aliceHybrid.bundle,
        senderSkMldsa87: aliceHybrid.skMldsa87,
        senderSkEd25519: aliceHybrid.skEd25519,
        envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        msgType: 'PAD_SHARE',
        body: { href: '/4h/pad/edit/VVVV/', title: 'Roadmap' },
        sentAt,
    });

    // Exact 6,329 B binary framing overhead (outerWriteGateSig = 0)
    assert.equal(
        sealed.frame.length - sealed.innerPayloadBytes.length,
        MAILBOX_HYBRID_OVERHEAD_BYTES
    );
    assert.equal(sealed.frame.length - sealed.innerPayloadBytes.length, 6329);

    const replayStore = createReplayCache();
    const opened = openMailboxEnvelope({
        frame: sealed.frame,
        recipientBundle: bobHybrid.bundle,
        recipientSkMlkem1024: bobHybrid.skMlkem1024,
        recipientSkX25519: bobHybrid.skX25519,
        pinnedSenderBundle: aliceHybrid.bundle,
        replayStore,
        nowMs,
    });
    assert.equal(opened.envelopeSuite, SUITE_IDS.PQC_HYBRID_CNSA2_V1);
    assert.equal(opened.senderKeyId, aliceHybrid.bundle.keyIdStr);
    assert.deepEqual(opened.payload.body, { href: '/4h/pad/edit/VVVV/', title: 'Roadmap' });
    assert.equal(opened.delayed, false);
    assert.equal(opened.hasWriteGateSig, false);

    // Replay of identical message MUST throw E_REPLAY
    assert.throws(
        () => openMailboxEnvelope({
            frame: sealed.frame,
            recipientBundle: bobHybrid.bundle,
            recipientSkMlkem1024: bobHybrid.skMlkem1024,
            recipientSkX25519: bobHybrid.skX25519,
            pinnedSenderBundle: aliceHybrid.bundle,
            replayStore,
            nowMs,
        }),
        (err) => err.message === 'E_REPLAY' && err.code === 'E_REPLAY'
    );

    // Strict 0x02 roundtrip (with embedded senderPubKeyBundle for first contact)
    const aliceStrict = makeIdentity(SUITE_IDS.PQC_STRICT_CNSA2_V1, 0x61);
    const bobStrict = makeIdentity(SUITE_IDS.PQC_STRICT_CNSA2_V1, 0x71);

    const sealedStrict = sealMailboxEnvelope({
        recipientBundle: bobStrict.bundle,
        senderBundle: aliceStrict.bundle,
        senderSkMldsa87: aliceStrict.skMldsa87,
        envelopeSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1,
        msgType: 'FIRST_CONTACT',
        body: { hello: 'strict-cnsa2' },
        sentAt,
        includeSenderBundle: true,
    });
    assert.equal(
        sealedStrict.frame.length - sealedStrict.innerPayloadBytes.length,
        MAILBOX_STRICT_OVERHEAD_BYTES
    );
    assert.equal(sealedStrict.frame.length - sealedStrict.innerPayloadBytes.length, 6233);

    const openedStrict = openMailboxEnvelope({
        frame: sealedStrict.frame,
        recipientBundle: bobStrict.bundle,
        recipientSkMlkem1024: bobStrict.skMlkem1024,
        nowMs,
    });
    assert.equal(openedStrict.envelopeSuite, SUITE_IDS.PQC_STRICT_CNSA2_V1);
    assert.equal(openedStrict.senderKeyId, aliceStrict.bundle.keyIdStr);
    assert.deepEqual(openedStrict.payload.body, { hello: 'strict-cnsa2' });

    // Anti-downgrade §1.2 #3: strict recipient rejects 0x01 sender bundle
    assert.throws(
        () => sealMailboxEnvelope({
            recipientBundle: bobStrict.bundle,
            senderBundle: aliceHybrid.bundle,
            senderSkMldsa87: aliceHybrid.skMldsa87,
            senderSkEd25519: aliceHybrid.skEd25519,
            envelopeSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1,
            msgType: 'FORBIDDEN',
            body: {},
            sentAt,
        }),
        (err) => err.code === 'E_SUITE_NOT_ALLOWED'
    );
});

test('§4.3.2 mailbox tamper checks (AAD, ct, sig, outerWriteGateSig) throw uniform E_DECRYPT_FAILED', () => {
    const alice = makeIdentity(SUITE_IDS.PQC_HYBRID_CNSA2_V1, 0x81);
    const bob = makeIdentity(SUITE_IDS.PQC_HYBRID_CNSA2_V1, 0x91);
    const gate = makeIdentity(SUITE_IDS.PQC_HYBRID_CNSA2_V1, 0xa1);
    const nowMs = Date.parse('2026-12-02T22:00:00.000Z');
    const sentAt = '2026-12-02T21:59:00.000Z';

    const sealed = sealMailboxEnvelope({
        recipientBundle: bob.bundle,
        senderBundle: alice.bundle,
        senderSkMldsa87: alice.skMldsa87,
        senderSkEd25519: alice.skEd25519,
        msgType: 'GATED_MSG',
        body: { ok: true },
        sentAt,
        writeGateSigner: {
            bundle: gate.bundle,
            skMldsa87: gate.skMldsa87,
            skEd25519: gate.skEd25519,
        },
    });

    const opened = openMailboxEnvelope({
        frame: sealed.frame,
        recipientBundle: bob.bundle,
        recipientSkMlkem1024: bob.skMlkem1024,
        recipientSkX25519: bob.skX25519,
        pinnedSenderBundle: alice.bundle,
        writeGateBundle: gate.bundle,
        nowMs,
    });
    assert.equal(opened.hasWriteGateSig, true);

    // Flip outer version byte (AAD / framing tamper)
    const badHeader = sealed.frame.slice();
    badHeader[0] ^= 0x02;
    assert.throws(
        () => openMailboxEnvelope({
            frame: badHeader,
            recipientBundle: bob.bundle,
            recipientSkMlkem1024: bob.skMlkem1024,
            recipientSkX25519: bob.skX25519,
            pinnedSenderBundle: alice.bundle,
            writeGateBundle: gate.bundle,
            nowMs,
        }),
        (err) => err.message === 'E_DECRYPT_FAILED' && err.code === 'E_DECRYPT_FAILED'
    );

    // Flip ciphertext byte
    const badCt = sealed.frame.slice();
    badCt[1700] ^= 0x01;
    assert.throws(
        () => openMailboxEnvelope({
            frame: badCt,
            recipientBundle: bob.bundle,
            recipientSkMlkem1024: bob.skMlkem1024,
            recipientSkX25519: bob.skX25519,
            pinnedSenderBundle: alice.bundle,
            nowMs,
        }),
        (err) => err.message === 'E_DECRYPT_FAILED' && err.code === 'E_DECRYPT_FAILED'
    );

    // Flip outerWriteGateSig byte
    const badGate = sealed.frame.slice();
    badGate[badGate.length - 1] ^= 0x01;
    assert.throws(
        () => openMailboxEnvelope({
            frame: badGate,
            recipientBundle: bob.bundle,
            recipientSkMlkem1024: bob.skMlkem1024,
            recipientSkX25519: bob.skX25519,
            pinnedSenderBundle: alice.bundle,
            writeGateBundle: gate.bundle,
            nowMs,
        }),
        (err) => err.message === 'E_DECRYPT_FAILED' && err.code === 'E_DECRYPT_FAILED'
    );

    // Wrong pinned sender bundle -> uniform E_DECRYPT_FAILED
    assert.throws(
        () => openMailboxEnvelope({
            frame: sealed.frame,
            recipientBundle: bob.bundle,
            recipientSkMlkem1024: bob.skMlkem1024,
            recipientSkX25519: bob.skX25519,
            pinnedSenderBundle: gate.bundle,
            nowMs,
        }),
        (err) => err.message === 'E_DECRYPT_FAILED' && err.code === 'E_DECRYPT_FAILED'
    );
});

test('§4.3.2 validateReplayAndAge policy: replay, expired (>365d), clock skew (>10m), delayed (>30d, <=365d)', () => {
    const nowMs = Date.parse('2026-12-02T12:00:00.000Z');
    const DAY = 24 * 60 * 60 * 1000;
    const MIN = 60 * 1000;
    const senderKeyId = 'RrrI0zpiE2a9YloECab89WS79zju5pqQksQ0sBgX4xO6FMGGc8FV1dDIT5xaniR_';
    const cache = createReplayCache();

    // Fresh message (10 days old): accepted, delayed = false
    const fresh = validateReplayAndAge({
        senderKeyId,
        msgId: 'msg-fresh',
        sentAt: new Date(nowMs - 10 * DAY).toISOString(),
        replayStore: cache,
        nowMs,
    });
    assert.equal(fresh.delayed, false);

    // Duplicate (senderKeyId, msgId): E_REPLAY
    assert.throws(
        () => validateReplayAndAge({
            senderKeyId,
            msgId: 'msg-fresh',
            sentAt: new Date(nowMs - 10 * DAY).toISOString(),
            replayStore: cache,
            nowMs,
        }),
        (err) => err.message === 'E_REPLAY' && err.code === 'E_REPLAY'
    );

    // Delayed message (45 days old, >30d and <=365d): accepted with delayed = true
    const delayed = validateReplayAndAge({
        senderKeyId,
        msgId: 'msg-delayed',
        sentAt: new Date(nowMs - 45 * DAY).toISOString(),
        replayStore: cache,
        nowMs,
    });
    assert.equal(delayed.delayed, true);

    // Expired message (366 days old, >365d): E_MESSAGE_EXPIRED
    assert.throws(
        () => validateReplayAndAge({
            senderKeyId,
            msgId: 'msg-expired',
            sentAt: new Date(nowMs - 366 * DAY).toISOString(),
            replayStore: cache,
            nowMs,
        }),
        (err) => err.message === 'E_MESSAGE_EXPIRED' && err.code === 'E_MESSAGE_EXPIRED'
    );

    // Future message (+11 minutes, >10m): E_CLOCK_SKEW
    assert.throws(
        () => validateReplayAndAge({
            senderKeyId,
            msgId: 'msg-future',
            sentAt: new Date(nowMs + 11 * MIN).toISOString(),
            replayStore: cache,
            nowMs,
        }),
        (err) => err.message === 'E_CLOCK_SKEW' && err.code === 'E_CLOCK_SKEW'
    );

    // Within +10m skew (+5 minutes): accepted
    const slightSkew = validateReplayAndAge({
        senderKeyId,
        msgId: 'msg-slight-skew',
        sentAt: new Date(nowMs + 5 * MIN).toISOString(),
        replayStore: cache,
        nowMs,
    });
    assert.equal(slightSkew.delayed, false);
});
