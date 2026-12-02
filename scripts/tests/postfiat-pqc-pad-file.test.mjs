// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import {
    base64ToBytes,
    bytesToBase64,
    bytesToHex,
    bytesToUtf8,
    sha384,
    utf8ToBytes,
} from '../../src/common/pqc-provider.mjs';

import {
    FRAME_TYPES,
    KEY_ROLES,
    LP,
    LP16,
    SUITE_IDS,
    concatBytes,
    decodePublicKeyBundle,
    encryptAeadFrame,
    u8,
} from '../../src/common/pqc-envelope.mjs';

import * as PqcPadCrypto from '../../src/common/pqc-pad-crypto.mjs';

const require = createRequire(import.meta.url);
const Hash = require('../../src/common/common-hash.js');
const ChainpadCrypto = require('../../www/components/chainpad-crypto/crypto.js');
const FileCrypto = require('../../www/file/file-crypto.js');
const CpNfOuter = require('../../www/common/sframe-chainpad-netflux-outer.js');
const ChainPad = require('chainpad/client/ChainPad.js');
const Nacl = require('tweetnacl/nacl-fast');

// Ensure all UMD modules share the exact same ESM PQC runtime
ChainpadCrypto.setPqcRuntime(PqcPadCrypto);
Hash.setPqcRuntime(PqcPadCrypto);
FileCrypto.setPqcRuntime(PqcPadCrypto);
CpNfOuter.setPqcRuntime(PqcPadCrypto);

function fillBytes(len, byteVal) {
    return new Uint8Array(len).fill(byteVal);
}

// ---------------------------------------------------------------------------
// 1. §6.3 Vector 3 — /4h/ & /4s/ Password Stretching & Key Schedules (§4.2.2-§4.2.3)
// ---------------------------------------------------------------------------

test('§6.3 Vector 3: /4h/ password-stretched document key schedule matches spec hex vectors', async () => {
    const editSeed = fillBytes(32, 0x55);
    const password = 'correct-horse-battery-staple';

    const editKeys = PqcPadCrypto.deriveDocumentEditKeys({
        urlSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        editSeed,
        password,
    });

    assert.equal(editKeys.editKeyStr, 'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU');
    assert.equal(
        bytesToHex(editKeys.pwdSaltEdit),
        'ca06062d7157c4f17535a14619513390d0c434598a79b4f5c04175c846c8eb72'
    );
    assert.equal(
        bytesToHex(editKeys.pwdKeyEdit),
        '7cb4b3fee9aa71e0c94cb663465cc71242feba9fe543b921ae7fc753aa24e90b'
    );
    assert.equal(
        bytesToHex(editKeys.mldsaSeed),
        '4a0e4d7864e1aa7ab5361eef6b9b1e08880fb770569fcd40f52175b35ed7c95f'
    );
    assert.equal(
        bytesToHex(editKeys.ed25519Seed),
        'f234d1acad930a92e1f4ceacca177316b84eae883d6ea860469d043e0a5fa9b3'
    );
    assert.equal(
        bytesToHex(editKeys.viewSeed),
        '4e0db02863de642c6513613d579a0cd7b109053bbf04d2bb7eb18be6cb7053eb'
    );
    assert.equal(editKeys.viewKeyStr, 'Tg2wKGPeZCxlE2E9V5oM17EJBTu_BNK7frGL5stwU-s');
    assert.equal(
        bytesToHex(editKeys.pwdKeyView),
        '3cc2bb14538e5eed20a58cb97fefb485fa96592736872e376ec14710eb065b0d'
    );
    assert.equal(bytesToHex(editKeys.chanIdBytes), '041dc26d552c38ab7cc1281a7e9c2fa1');
    assert.equal(editKeys.chanIdHex, '041dc26d552c38ab7cc1281a7e9c2fa1');
    assert.equal(
        bytesToHex(editKeys.contentKey),
        '6fd77f267a944d16c21b8d84458abd25f30e50d13629162d763da7316c15d0f4'
    );

    // Async scrypt matches sync scrypt identically
    const asyncPwdKeyEdit = await PqcPadCrypto.stretchUrlPasswordAsync({
        urlSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        seedBytes: editSeed,
        password,
    });
    assert.equal(bytesToHex(asyncPwdKeyEdit), bytesToHex(editKeys.pwdKeyEdit));

    // Validate bundle metadata & <vkCommit>
    const decodedBundle = decodePublicKeyBundle(editKeys.validateKeyBundle);
    assert.equal(decodedBundle.bundleSuite, SUITE_IDS.PQC_HYBRID_CNSA2_V1);
    assert.equal(decodedBundle.keyRole, KEY_ROLES.CHANNEL_WRITE);
    assert.equal(decodedBundle.pkMlkem1024.length, 0);
    assert.equal(decodedBundle.pkX25519.length, 0);
    assert.equal(decodedBundle.pkMldsa87.length, 2592);
    assert.equal(decodedBundle.pkEd25519.length, 32);
    assert.equal(editKeys.vkCommit.length, 43);
    assert.equal(editKeys.validateKeyId.length, 64);

    // View-only derivation yields identical chanIdBytes & contentKey, and NEVER produces edit signing keys
    const viewKeys = PqcPadCrypto.deriveDocumentViewKeys({
        urlSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        viewKeyStr: editKeys.viewKeyStr,
        vkCommit: editKeys.vkCommit,
        password,
    });
    assert.equal(bytesToHex(viewKeys.chanIdBytes), bytesToHex(editKeys.chanIdBytes));
    assert.equal(bytesToHex(viewKeys.contentKey), bytesToHex(editKeys.contentKey));
    assert.equal(viewKeys.skMldsa87, undefined);
    assert.equal(viewKeys.skEd25519, undefined);
    assert.equal(viewKeys.mldsaSeed, undefined);
    assert.equal(viewKeys.ed25519Seed, undefined);
    assert.equal(viewKeys.editKeyStr, undefined);
    assert.equal(viewKeys.secondaryKey, undefined);
    assert.equal(viewKeys.signKey, undefined);
});

test('§4.2.2–§4.2.3: /4s/ strict-cnsa2 PBKDF2-SHA-512 (600k), unpassworded zero-salt, and form key schedules', async () => {
    const editSeed = fillBytes(32, 0x77);
    const password = 'strict-cnsa2-passphrase';

    const strictEdit = PqcPadCrypto.deriveDocumentEditKeys({
        urlSuite: '4s',
        editSeed,
        password,
    });
    const asyncStrictPwd = await PqcPadCrypto.stretchUrlPasswordAsync({
        urlSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1,
        seedBytes: editSeed,
        password,
    });
    assert.equal(bytesToHex(asyncStrictPwd), bytesToHex(strictEdit.pwdKeyEdit));
    assert.equal(strictEdit.ed25519Seed, null);
    assert.equal(strictEdit.skEd25519, null);
    assert.equal(strictEdit.pkEd25519, null);

    const decodedStrict = decodePublicKeyBundle(strictEdit.validateKeyBundle);
    assert.equal(decodedStrict.bundleSuite, SUITE_IDS.PQC_STRICT_CNSA2_V1);
    assert.equal(decodedStrict.pkEd25519.length, 0);

    const strictView = PqcPadCrypto.deriveDocumentViewKeys({
        urlSuite: '4s',
        viewKeyStr: strictEdit.viewKeyStr,
        vkCommit: strictEdit.vkCommit,
        password,
    });
    assert.equal(strictView.chanIdHex, strictEdit.chanIdHex);
    assert.equal(bytesToHex(strictView.contentKey), bytesToHex(strictEdit.contentKey));
    assert.equal(strictView.skMldsa87, undefined);

    // Absent password => pwdKey = 0x00 * 32
    const noPwd = PqcPadCrypto.stretchUrlPassword({
        urlSuite: '4h',
        seedBytes: editSeed,
        password: '',
    });
    assert.equal(bytesToHex(noPwd), '00'.repeat(32));

    // Form key schedule uses keyRole = 0x03 (FORM_CHANNEL) with ML-KEM-1024 + X25519 + ML-DSA-87 + Ed25519
    const formEdit = PqcPadCrypto.deriveDocumentEditKeys({
        urlSuite: '4h',
        editSeed: fillBytes(32, 0x88),
        docType: 'form',
    });
    const decodedForm = decodePublicKeyBundle(formEdit.validateKeyBundle);
    assert.equal(decodedForm.keyRole, KEY_ROLES.FORM_CHANNEL);
    assert.equal(decodedForm.pkMlkem1024.length, 1568);
    assert.equal(decodedForm.pkX25519.length, 32);
    assert.equal(decodedForm.pkMldsa87.length, 2592);
    assert.equal(decodedForm.pkEd25519.length, 32);

    const formView = PqcPadCrypto.deriveDocumentViewKeys({
        urlSuite: '4h',
        viewKeyStr: formEdit.viewKeyStr,
        vkCommit: formEdit.vkCommit,
        docType: 'form',
    });
    assert.equal(formView.submitValidateKeyId, formEdit.submitValidateKeyId);
    assert.equal(formView.formKemSecretKey, undefined);
    assert.equal(formView.skMldsa87, undefined);
});

// ---------------------------------------------------------------------------
// 2. §4.2.1 URL Generation & Parsing in src/common/common-hash.js
// ---------------------------------------------------------------------------

test('§4.2.1 common-hash.js: /4h/ and /4s/ edit, view (with <vkCommit>), and file URLs + password flags', () => {
    for (const version of ['4h', '4s']) {
        const suite = version === '4h' ? SUITE_IDS.PQC_HYBRID_CNSA2_V1 : SUITE_IDS.PQC_STRICT_CNSA2_V1;
        const password = 'url-password-test';

        // Pad edit + view without password
        const editHash = Hash.createRandomPqcHash('pad', undefined, version);
        assert.match(editHash, new RegExp(`^/${version}/pad/edit/[A-Za-z0-9_-]{43}/$`));
        const parsedEdit = Hash.parseTypeHash('pad', editHash);
        assert.equal(parsedEdit.version, version);
        assert.equal(parsedEdit.suite, suite);
        assert.equal(parsedEdit.mode, 'edit');
        assert.equal(parsedEdit.password, false);
        assert.equal(parsedEdit.key.length, 43);

        const editSecret = Hash.getSecrets('pad', editHash);
        assert.equal(editSecret.version, version);
        assert.equal(editSecret.suite, suite);
        assert.equal(editSecret.channel.length, 32);
        assert.equal(editSecret.keys.vkCommit.length, 43);

        const hashes = Hash.getHashes(editSecret);
        assert.equal(hashes.editHash, editHash);
        assert.match(
            hashes.viewHash,
            new RegExp(`^/${version}/pad/view/[A-Za-z0-9_-]{43}/${editSecret.keys.vkCommit}/$`)
        );

        const parsedView = Hash.parseTypeHash('pad', hashes.viewHash);
        assert.equal(parsedView.version, version);
        assert.equal(parsedView.suite, suite);
        assert.equal(parsedView.mode, 'view');
        assert.equal(parsedView.vkCommit, editSecret.keys.vkCommit);
        assert.equal(parsedView.getHash({}), hashes.viewHash);
        assert.equal(parsedView.getHash({ embed: true }), hashes.viewHash + 'embed/');

        const viewSecret = Hash.getSecrets('pad', hashes.viewHash);
        assert.equal(viewSecret.channel, editSecret.channel);
        assert.equal(bytesToHex(viewSecret.keys.contentKey), bytesToHex(editSecret.keys.contentKey));
        assert.equal(viewSecret.keys.skMldsa87, undefined);
        assert.equal(viewSecret.vkCommit, editSecret.keys.vkCommit);

        // Full href validation (including base64url '_' and '-' chars!)
        const fullViewHref = `https://docs.postfiat.org/pad/#${hashes.viewHash}`;
        const validView = Hash.isValidHref(fullViewHref);
        assert.ok(validView);
        assert.equal(validView.hashData.vkCommit, editSecret.keys.vkCommit);

        // Reject view URL missing <vkCommit>
        const brokenViewHref = `https://docs.postfiat.org/pad/#/${version}/pad/view/${editSecret.keys.viewKeyStr}/`;
        assert.equal(Hash.isValidHref(brokenViewHref), undefined);
        assert.throws(() => Hash.getSecrets('pad', `/${version}/pad/view/${editSecret.keys.viewKeyStr}/`));

        // Password-protected edit + view URLs
        const pwdEditHash = Hash.createRandomPqcHash('sheet', password, version);
        assert.match(pwdEditHash, new RegExp(`^/${version}/sheet/edit/[A-Za-z0-9_-]{43}/p/$`));
        const pwdEditSecret = Hash.getSecrets('sheet', pwdEditHash, password);
        const pwdHashes = Hash.getHashes(pwdEditSecret);
        assert.equal(pwdHashes.editHash, pwdEditHash);
        assert.match(
            pwdHashes.viewHash,
            new RegExp(`^/${version}/sheet/view/[A-Za-z0-9_-]{43}/${pwdEditSecret.keys.vkCommit}/p/$`)
        );
        const pwdViewSecret = Hash.getSecrets('sheet', pwdHashes.viewHash, password);
        assert.equal(pwdViewSecret.channel, pwdEditSecret.channel);
        assert.equal(bytesToHex(pwdViewSecret.keys.contentKey), bytesToHex(pwdEditSecret.keys.contentKey));

        // File URLs (with & without password)
        const fileHash = Hash.createRandomPqcHash('file', undefined, version);
        assert.match(fileHash, new RegExp(`^/${version}/file/[A-Za-z0-9_-]{43}/$`));
        const fileSecret = Hash.getSecrets('file', fileHash);
        assert.equal(fileSecret.channel.length, 48);
        assert.equal(Hash.getFileHashFromKeys(fileSecret), fileHash);
        assert.ok(Hash.isValidHref(`https://docs.postfiat.org/file/#${fileHash}`));

        const pwdFileHash = Hash.createRandomPqcHash('file', password, version);
        assert.match(pwdFileHash, new RegExp(`^/${version}/file/[A-Za-z0-9_-]{43}/p/$`));
        const parsedPwdFile = Hash.parseTypeHash('file', pwdFileHash);
        assert.equal(parsedPwdFile.password, true);
        assert.equal(parsedPwdFile.suite, suite);
    }

    // Explicitly verify Vector 3 viewKeyStr with '_' and '-' passes isValidHref
    const v3Edit = PqcPadCrypto.deriveDocumentEditKeys({
        urlSuite: '4h',
        editSeed: fillBytes(32, 0x55),
        password: 'correct-horse-battery-staple',
    });
    const v3ViewUrl = `https://docs.postfiat.org/pad/#/4h/pad/view/${v3Edit.viewKeyStr}/${v3Edit.vkCommit}/p/`;
    assert.ok(v3Edit.viewKeyStr.includes('_') && v3Edit.viewKeyStr.includes('-'));
    assert.ok(Hash.isValidHref(v3ViewUrl));
});

// ---------------------------------------------------------------------------
// 3. §4.4.1 Wire Overhead, Checkpoint Prefix & chainpad-crypto/crypto.js
// ---------------------------------------------------------------------------

test('§4.4.1 ChainPad wire overhead (4,753 B hybrid / 4,689 B strict) and plaintext frameType=0x02 checkpoint prefix', () => {
    const patchMsg = '[2,[[0,0,"hello pqc"],"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],"0000000000000000000000000000000000000000000000000000000000000000"]';
    const checkpointMsg = '[4,[[0,9,"hello pqc"],"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],"1111111111111111111111111111111111111111111111111111111111111111"]';

    // Hybrid (0x01): exact 4,753 B overhead
    const hEdit = ChainpadCrypto.createEditCryptor4(undefined, fillBytes(32, 0x11), undefined, '4h');
    const hView = ChainpadCrypto.createViewCryptor4(hEdit.viewKeyStr, hEdit.vkCommit, undefined, '4h');
    const hEditor = ChainpadCrypto.createEncryptor(hEdit);
    const hViewer = ChainpadCrypto.createEncryptor(hView);

    assert.equal(hEditor.isPqc, true);
    assert.equal(hViewer.isPqc, true);
    assert.equal(hViewer.encrypt, undefined);

    const hPatchSealed = hEditor.encryptBytes(patchMsg);
    assert.equal(hPatchSealed.frameType, FRAME_TYPES.CHAINPAD_PATCH);
    assert.equal(hPatchSealed.frame[0], 0x01);
    assert.equal(
        hPatchSealed.frame.length - utf8ToBytes(patchMsg).length,
        PqcPadCrypto.CHAINPAD_HYBRID_OVERHEAD_BYTES
    );
    assert.equal(PqcPadCrypto.CHAINPAD_HYBRID_OVERHEAD_BYTES, 4753);

    const hCpSealed = hEditor.encryptBytes(checkpointMsg);
    assert.equal(hCpSealed.frameType, FRAME_TYPES.CHAINPAD_CHECKPOINT);
    assert.equal(hCpSealed.frame[0], 0x02);
    assert.equal(hCpSealed.isCheckpoint, true);
    assert.equal(hCpSealed.frame.length - utf8ToBytes(checkpointMsg).length, 4753);

    // Server inspects checkpoint plaintext prefix without decrypting
    const inspected = PqcPadCrypto.inspectChainpadFrame(hCpSealed.frameBase64);
    assert.equal(inspected.frameType, 0x02);
    assert.equal(inspected.isCheckpoint, true);

    // Viewer decrypts both patch & checkpoint with authentic validateKeyBundle
    assert.equal(hViewer.decrypt(hPatchSealed.frameBase64, hEdit.validateKeyBundle), patchMsg);
    assert.equal(hViewer.decrypt(hCpSealed.frameBase64, hEdit.validateKeyBundleBase64), checkpointMsg);

    // Strict (0x02): exact 4,689 B overhead
    const sEdit = ChainpadCrypto.createEditCryptor4(undefined, fillBytes(32, 0x22), undefined, '4s');
    const sView = ChainpadCrypto.createViewCryptor4(sEdit.viewKeyStr, sEdit.vkCommit, undefined, '4s');
    const sEditor = ChainpadCrypto.createEncryptor(sEdit);
    const sViewer = ChainpadCrypto.createEncryptor(sView);

    const sPatchSealed = sEditor.encryptBytes(patchMsg);
    assert.equal(
        sPatchSealed.frame.length - utf8ToBytes(patchMsg).length,
        PqcPadCrypto.CHAINPAD_STRICT_OVERHEAD_BYTES
    );
    assert.equal(PqcPadCrypto.CHAINPAD_STRICT_OVERHEAD_BYTES, 4689);
    assert.equal(sViewer.decrypt(sPatchSealed.frameBase64, sEdit.validateKeyBundle), patchMsg);
});

// ---------------------------------------------------------------------------
// 4. Adversarial Security Tests (A2 <vkCommit> Substitution & A3 Forgery)
// ---------------------------------------------------------------------------

test('Adversarial A2: server-substituted validateKeyBundle fails closed with E_VALIDATE_KEY_MISMATCH BEFORE decrypting', () => {
    const honestEdit = ChainpadCrypto.createEditCryptor4(undefined, fillBytes(32, 0x31), undefined, '4h');
    const attackerEdit = ChainpadCrypto.createEditCryptor4(undefined, fillBytes(32, 0x99), undefined, '4h');

    // Viewer opens honest view URL (pinning honestEdit.vkCommit)
    const honestView = ChainpadCrypto.createViewCryptor4(honestEdit.viewKeyStr, honestEdit.vkCommit, undefined, '4h');
    const viewer = ChainpadCrypto.createEncryptor(honestView);

    // Even if attacker encrypts a validly encrypted AEAD frame under honest contentKey
    // AND signs it validly with attacker's own ML-DSA-87 + Ed25519 keys...
    const forgedFrame = PqcPadCrypto.sealChainpadFrame({
        suiteId: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        channelId: honestEdit.chanIdHex,
        contentKey: honestEdit.contentKey,
        skMldsa87: attackerEdit.skMldsa87,
        skEd25519: attackerEdit.skEd25519,
        plaintext: '[2,[[0,0,"evil"],"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],"0000000000000000000000000000000000000000000000000000000000000000"]',
    });

    // ...the viewer MUST fail closed with E_VALIDATE_KEY_MISMATCH before decrypting!
    assert.throws(
        () => viewer.decrypt(forgedFrame.frameBase64, attackerEdit.validateKeyBundle),
        (err) => err && err.code === 'E_VALIDATE_KEY_MISMATCH'
    );

    // Also verify missing bundle fails closed
    assert.throws(
        () => viewer.decrypt(forgedFrame.frameBase64, undefined),
        (err) => err && err.code === 'E_VALIDATE_KEY_MISMATCH'
    );

    // Also verify suite mismatch (0x02 bundle presented on /4h/ channel) fails closed
    const strictBundle = ChainpadCrypto.createEditCryptor4(undefined, fillBytes(32, 0x41), undefined, '4s').validateKeyBundle;
    assert.throws(
        () => PqcPadCrypto.verifyVkCommit({
            validateKeyBundle: strictBundle,
            vkCommit: PqcPadCrypto.computeVkCommit(strictBundle).vkCommitStr,
            expectedSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        }),
        (err) => err && err.code === 'E_VALIDATE_KEY_MISMATCH'
    );
});

test('Adversarial A3: colluding read-only viewer + server injecting validly encrypted AEAD frame fails closed with E_INVALID_MSG', () => {
    const honestEdit = ChainpadCrypto.createEditCryptor4(undefined, fillBytes(32, 0x51), undefined, '4h');
    const honestView = ChainpadCrypto.createViewCryptor4(honestEdit.viewKeyStr, honestEdit.vkCommit, undefined, '4h');
    const editor = ChainpadCrypto.createEncryptor(honestEdit);
    const viewer = ChainpadCrypto.createEncryptor(honestView);

    // Colluding viewer holds contentKey and encrypts a genuinely valid §4.1.1 AEAD frame
    const validAeadFrame = encryptAeadFrame({
        envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        frameType: FRAME_TYPES.CHAINPAD_PATCH,
        channelId: honestView.chanIdHex,
        masterSymKey: honestView.contentKey,
        plaintext: utf8ToBytes('[2,[[0,0,"forged edit"],"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],"0000000000000000000000000000000000000000000000000000000000000000"]'),
    });

    // Case 1: Fake/zeroed signature bytes
    const fakeSig = concatBytes(LP16(new Uint8Array(4627)), LP16(new Uint8Array(64)));
    const forgedWire1 = concatBytes(u8(FRAME_TYPES.CHAINPAD_PATCH), LP(validAeadFrame), LP16(fakeSig));

    // Must fail closed on BOTH editor AND viewer — even if skipCheck=true is passed!
    assert.throws(
        () => viewer.decrypt(bytesToBase64(forgedWire1), honestEdit.validateKeyBundle, true),
        (err) => err && err.code === 'E_INVALID_MSG'
    );
    assert.throws(
        () => editor.decrypt(bytesToBase64(forgedWire1), honestEdit.validateKeyBundle, true),
        (err) => err && err.code === 'E_INVALID_MSG'
    );

    // Case 2: Validly signed by a DIFFERENT edit key, presented with honest validateKeyBundle
    const otherEdit = ChainpadCrypto.createEditCryptor4(undefined, fillBytes(32, 0x61), undefined, '4h');
    const forgedByOther = PqcPadCrypto.sealChainpadFrame({
        suiteId: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        channelId: honestEdit.chanIdHex,
        contentKey: honestView.contentKey,
        skMldsa87: otherEdit.skMldsa87,
        skEd25519: otherEdit.skEd25519,
        plaintext: '[2,[[0,0,"forged by other"],"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],"0000000000000000000000000000000000000000000000000000000000000000"]',
    });
    assert.throws(
        () => viewer.decrypt(forgedByOther.frameBase64, honestEdit.validateKeyBundle, true),
        (err) => err && err.code === 'E_INVALID_MSG'
    );

    // Case 3: Tampering outer frameType byte on an otherwise genuine signed message
    const genuine = editor.encryptBytes('[2,[[0,0,"legit"],"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],"0000000000000000000000000000000000000000000000000000000000000000"]');
    const tampered = genuine.frame.slice();
    tampered[0] = FRAME_TYPES.CHAINPAD_CHECKPOINT;
    assert.throws(
        () => viewer.decrypt(bytesToBase64(tampered), honestEdit.validateKeyBundle),
        (err) => err && err.code === 'E_INVALID_MSG'
    );
});

// ---------------------------------------------------------------------------
// 5. Real Two-Editor Native ChainPad.js Concurrent-Merge Test (§4.4.1)
// ---------------------------------------------------------------------------

test('§4.4.1 Native ChainPad.js two-editor concurrent merge + viewer convergence over /4h/ ML-DSA-87 frames (avgSyncMilliseconds=500, SHA-384)', async () => {
    const editKeys = ChainpadCrypto.createEditCryptor4(undefined, fillBytes(32, 0xa1), undefined, '4h');
    const viewKeys = ChainpadCrypto.createViewCryptor4(editKeys.viewKeyStr, editKeys.vkCommit, undefined, '4h');

    const cryptoA = ChainpadCrypto.createEncryptor(editKeys);
    const cryptoB = ChainpadCrypto.createEncryptor(editKeys);
    const cryptoV = ChainpadCrypto.createEncryptor(viewKeys);

    // Verify getChainPadInitConfig sets avgSyncMilliseconds=500 & SHA-384 for /4h/ and leaves /2/ untouched
    const pqcInit = CpNfOuter.getChainPadInitConfig({ version: '4h', crypto: cryptoA });
    assert.equal(pqcInit.avgSyncMilliseconds, 500);
    assert.equal(pqcInit.hashAlgorithm, 'SHA-384');
    assert.equal(pqcInit.hashHexLength, 96);
    assert.equal(pqcInit.hash('hello').length, 96);
    assert.equal(pqcInit.validateParentHash(pqcInit.hash('hello')), true);

    const legacyInit = CpNfOuter.getChainPadInitConfig({ version: 2 });
    assert.equal(legacyInit.isPqc, false);
    assert.equal(legacyInit.avgSyncMilliseconds, undefined);
    assert.equal(legacyInit.hashAlgorithm, 'SHA-256');
    assert.equal(legacyInit.hashHexLength, 64);

    // Create two real native ChainPad.js editors + one read-only viewer via PQC adapter
    const adapterA = CpNfOuter.createPqcChainPadAdapter({
        ChainPad,
        crypto: cryptoA,
        version: '4h',
        validateKeyBundle: editKeys.validateKeyBundle,
        chainpadConfig: { userName: 'editorA', initialState: 'Hello World', logLevel: 0 },
    });
    const adapterB = CpNfOuter.createPqcChainPadAdapter({
        ChainPad,
        crypto: cryptoB,
        version: '4h',
        validateKeyBundle: editKeys.validateKeyBundle,
        chainpadConfig: { userName: 'editorB', initialState: 'Hello World', logLevel: 0 },
    });
    const adapterV = CpNfOuter.createPqcChainPadAdapter({
        ChainPad,
        crypto: cryptoV,
        version: '4h',
        validateKeyBundle: editKeys.validateKeyBundle,
        chainpadConfig: { userName: 'viewerV', initialState: 'Hello World', logLevel: 0 },
    });

    assert.equal(adapterA.avgSyncMilliseconds, 500);
    assert.equal(adapterA.chainpad._.config.avgSyncMilliseconds, 500);
    assert.equal(adapterB.chainpad._.config.avgSyncMilliseconds, 500);
    assert.equal(adapterA.hashAlgorithm, 'SHA-384');

    // Simulated broadcast relay with server-side signature verification
    const relayLog = [];
    const wireFramesSent = [];

    function createRelayHandler(senderName, peers) {
        return (sealed, cb) => {
            // Confirm NO legacy 'cp|' prefix on PQC wire frames
            assert.equal(sealed.wire.startsWith('cp|'), false);
            assert.equal(CpNfOuter.isValidSha384Hex(sealed.msgSha384), true);

            // Server verifies ML-DSA-87 + Ed25519 signature BEFORE accepting/broadcasting
            const verified = PqcPadCrypto.verifyChainpadFrameSignature({
                frame: sealed.wire,
                suiteId: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
                channelId: editKeys.chanIdHex,
                validateKeyBundle: editKeys.validateKeyBundle,
                vkCommit: editKeys.vkCommit,
            });
            assert.equal(verified.frameType, sealed.frameType);

            wireFramesSent.push({ sender: senderName, wire: sealed.wire, frameType: sealed.frameType });
            relayLog.push({ sender: senderName, wire: sealed.wire, peers });

            // Acknowledge sender immediately (like Netflux/HistoryKeeper ACK)
            cb();
        };
    }

    adapterA.onWireMessage(createRelayHandler('A', [adapterB, adapterV]));
    adapterB.onWireMessage(createRelayHandler('B', [adapterA, adapterV]));

    async function flushRelay() {
        await new Promise((resolve) => setTimeout(resolve, 10));
        while (relayLog.length > 0) {
            const item = relayLog.shift();
            for (const peer of item.peers) {
                peer.receiveWire(item.wire, editKeys.validateKeyBundle);
            }
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }

    adapterA.chainpad.start();
    adapterB.chainpad.start();

    try {
        // Step 1: Sync initial state ("Hello World") from A to B and V
        adapterA.chainpad.sync();
        await flushRelay();
        assert.equal(adapterA.chainpad.getAuthDoc(), 'Hello World');
        assert.equal(adapterB.chainpad.getAuthDoc(), 'Hello World');
        assert.equal(adapterV.chainpad.getAuthDoc(), 'Hello World');

        // Step 2: Concurrent edits from identical base state BEFORE relay delivers!
        // Editor A inserts "[PQC] " at offset 0 -> "[PQC] Hello World"
        // Editor B inserts "!" at offset 11 -> "Hello World!"
        adapterA.chainpad.change(0, 0, '[PQC] ');
        adapterB.chainpad.change(11, 0, '!');

        // Both emit their signed /4h/ patches concurrently before seeing each other's patch
        adapterA.chainpad.sync();
        adapterB.chainpad.sync();

        // Deliver both conflicting patches across the network (triggers ChainPad OT & fork resolution)
        await flushRelay();

        // Next sync ticks resolve transformed uncommitted operations onto the winning chain
        for (let round = 0; round < 3; round += 1) {
            adapterA.chainpad.sync();
            adapterB.chainpad.sync();
            await flushRelay();
        }

        // All three clients MUST converge identically!
        const docA = adapterA.chainpad.getUserDoc();
        const docB = adapterB.chainpad.getUserDoc();
        const docV = adapterV.chainpad.getAuthDoc();

        assert.equal(docA, '[PQC] Hello World!');
        assert.equal(docB, '[PQC] Hello World!');
        assert.equal(docV, '[PQC] Hello World!');
        assert.equal(adapterA.chainpad.getAuthDoc(), '[PQC] Hello World!');
        assert.equal(adapterB.chainpad.getAuthDoc(), '[PQC] Hello World!');

        // Verify SHA-384 (96 hex chars) state digests match across all three participants
        assert.equal(adapterA.hashDocSha384(), adapterB.hashDocSha384());
        assert.equal(adapterA.hashDocSha384(), adapterV.hashDocSha384());
        assert.equal(CpNfOuter.isValidSha384Hex(adapterA.hashDocSha384()), true);
        assert.ok(adapterA.getTrackedMessageHashes().length >= 3);
        assert.ok(wireFramesSent.length >= 3);
    } finally {
        adapterA.chainpad.abort();
        adapterB.chainpad.abort();
        adapterV.chainpad.abort();
    }
});

test('§4.4.1 Native ChainPad.js checkpoint emission emits plaintext frameType=0x02 and bootstraps joining viewer', async () => {
    const editKeys = ChainpadCrypto.createEditCryptor4(undefined, fillBytes(32, 0xb2), undefined, '4h');
    const viewKeys = ChainpadCrypto.createViewCryptor4(editKeys.viewKeyStr, editKeys.vkCommit, undefined, '4h');

    const adapterA = CpNfOuter.createPqcChainPadAdapter({
        ChainPad,
        crypto: ChainpadCrypto.createEncryptor(editKeys),
        version: '4h',
        validateKeyBundle: editKeys.validateKeyBundle,
        chainpadConfig: { userName: 'editorA', initialState: '', checkpointInterval: 3, logLevel: 0 },
    });

    const emittedFrames = [];
    adapterA.onWireMessage((sealed, cb) => {
        emittedFrames.push(sealed);
        cb();
    });

    const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

    adapterA.chainpad.start();
    try {
        // Patch 1, Patch 2, then Edit 3 triggers a ChainPad CHECKPOINT (interval=3) followed by Patch 3
        adapterA.chainpad.change(0, 0, 'A');
        adapterA.chainpad.sync();
        await tick();

        adapterA.chainpad.change(1, 0, 'B');
        adapterA.chainpad.sync();
        await tick();

        adapterA.chainpad.change(2, 0, 'C');
        adapterA.chainpad.sync();
        await tick();

        adapterA.chainpad.sync();
        await tick();

        const checkpointFrame = emittedFrames.find((f) => f.isCheckpoint);
        assert.ok(checkpointFrame, 'expected ChainPad to emit a checkpoint frame');
        assert.equal(checkpointFrame.frameType, FRAME_TYPES.CHAINPAD_CHECKPOINT);
        assert.equal(base64ToBytes(checkpointFrame.wire)[0], 0x02);
        assert.equal(checkpointFrame.wire.startsWith('cp|'), false);

        // Fresh joining viewer starts at the checkpoint and replays subsequent patches
        const cpIdx = emittedFrames.indexOf(checkpointFrame);
        const joiningViewer = CpNfOuter.createPqcChainPadAdapter({
            ChainPad,
            crypto: ChainpadCrypto.createEncryptor(viewKeys),
            version: '4h',
            validateKeyBundle: editKeys.validateKeyBundle,
            chainpadConfig: { userName: 'joiningViewer', initialState: '', logLevel: 0 },
        });
        for (let i = cpIdx; i < emittedFrames.length; i += 1) {
            joiningViewer.receiveWire(emittedFrames[i].wire, editKeys.validateKeyBundle);
        }
        assert.equal(joiningViewer.chainpad.getAuthDoc(), adapterA.chainpad.getAuthDoc());
        assert.equal(joiningViewer.chainpad.getAuthDoc(), 'ABC');
        joiningViewer.chainpad.abort();
    } finally {
        adapterA.chainpad.abort();
    }
});

test('sframe-chainpad-netflux-outer.js start(): PQC outer channel enforces <vkCommit>, no cp| prefix, and emits avgSyncMilliseconds=500', () => {
    const editKeys = ChainpadCrypto.createEditCryptor4(undefined, fillBytes(32, 0xc3), undefined, '4h');
    const viewKeys = ChainpadCrypto.createViewCryptor4(editKeys.viewKeyStr, editKeys.vkCommit, undefined, '4h');
    const attackerKeys = ChainpadCrypto.createEditCryptor4(undefined, fillBytes(32, 0xd4), undefined, '4h');

    function makeMockChannel() {
        const listeners = new Map();
        const events = [];
        const queries = [];
        return {
            events,
            queries,
            whenReg(ev, fn) { fn(); },
            on(ev, fn) { listeners.set(ev, fn); },
            trigger(ev, payload, cb) {
                const fn = listeners.get(ev);
                if (fn) { fn(payload, cb || (() => {})); }
            },
            event(ev, data) { events.push({ ev, data }); },
            query(ev, data, cb) { queries.push({ ev, data }); if (cb) { cb(); } },
        };
    }

    function makeMockPadRpc() {
        const mkEv = () => {
            const fns = [];
            return {
                reg(fn) { fns.push(fn); },
                fire(v) { fns.forEach((f) => f(v)); },
            };
        };
        const sent = [];
        return {
            sent,
            onReadyEvent: mkEv(),
            onMessageEvent: mkEv(),
            onDisconnectEvent: mkEv(),
            onCacheReadyEvent: mkEv(),
            onCacheEvent: mkEv(),
            onConnectEvent: mkEv(),
            onJoinEvent: mkEv(),
            onLeaveEvent: mkEv(),
            onMetadataEvent: mkEv(),
            onErrorEvent: mkEv(),
            joinPad() {},
            sendPadMsg(msg, cb) { sent.push(msg); if (cb) { cb(); } },
        };
    }

    // Editor outer session: emits checkpoint WITHOUT 'cp|' prefix
    const editChan = makeMockChannel();
    const editRpc = makeMockPadRpc();
    CpNfOuter.start({
        channel: editKeys.chanIdHex,
        version: '4h',
        suite: 0x01,
        crypto: ChainpadCrypto.createEncryptor(editKeys),
        isNewHash: true,
        readOnly: false,
        padRpc: editRpc,
        sframeChan: editChan,
        metadata: { validateKeyBundle: editKeys.validateKeyBundleBase64 },
        vkCommit: editKeys.vkCommit,
    });
    editRpc.onConnectEvent.fire({ id: editKeys.chanIdHex, myID: 'ed1', members: ['ed1'] });
    const connectEv = editChan.events.find((e) => e.ev === 'EV_RT_CONNECT');
    assert.equal(connectEv.data.avgSyncMilliseconds, 500);
    assert.equal(connectEv.data.hashAlgorithm, 'SHA-384');
    assert.equal(connectEv.data.hashHexLength, 96);

    const cpPlaintext = '[4,[[0,0,"checkpoint-doc"],"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],"0000000000000000000000000000000000000000000000000000000000000000"]';
    editChan.trigger('Q_RT_MESSAGE', cpPlaintext);
    assert.equal(editRpc.sent.length, 1);
    assert.equal(editRpc.sent[0].startsWith('cp|'), false);
    assert.equal(base64ToBytes(editRpc.sent[0])[0], 0x02);

    // Viewer outer session rejects server-substituted attacker bundle via <vkCommit>
    const viewChan = makeMockChannel();
    const viewRpc = makeMockPadRpc();
    const errors = [];
    CpNfOuter.start({
        channel: viewKeys.chanIdHex,
        version: '4h',
        suite: 0x01,
        crypto: ChainpadCrypto.createEncryptor(viewKeys),
        isNewHash: true,
        readOnly: true,
        padRpc: viewRpc,
        sframeChan: viewChan,
        metadata: { validateKeyBundle: attackerKeys.validateKeyBundleBase64 },
        vkCommit: viewKeys.vkCommit,
        onError(err) { errors.push(err); },
    });
    viewRpc.onMessageEvent.fire({ user: 'hk', msg: editRpc.sent[0], time: Date.now() });
    assert.equal(viewChan.queries.length, 0);
    assert.ok(errors.some((e) => e && e.code === 'E_VALIDATE_KEY_MISMATCH'));
});

// ---------------------------------------------------------------------------
// 6. §6.2 Vector 2 & §4.1.2 Chunked File Encryption / Decryption
// ---------------------------------------------------------------------------

test('§6.2 Vector 2: chunked file plaintext header (34 B) + chunk 0 matches spec hex vector exactly', () => {
    const fileChanId = 'aabbccddeeff00112233445566778899aabbccddeeff0011';
    const fileMasterKey = fillBytes(32, 0x33);
    const fileSalt = fillBytes(32, 0x44);
    const metaBytes = utf8ToBytes('{"name":"spec.pdf","type":"application/pdf"}');

    const res = FileCrypto.encryptPqc(new Uint8Array(0), metaBytes, {
        envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        fileChanId,
        fileMasterKey,
        fileSalt,
    });

    assert.equal(
        bytesToHex(res.fileKey),
        'c68e16f02c07b75cf43a2c6cf0441aca90fb7fb666e62b8c12030320ee23717f'
    );
    assert.equal(res.wire.length, 98);
    assert.equal(
        bytesToHex(res.wire),
        '010144444444444444444444444444444444444444444444444444444444444444440000003c89ae630d4df48498c43211045a5b685832474105ececd24344b65ad5c26eb761ab0af67b82b3360e67f2fc5084d481ef716abb35b64baca419e5ea63'
    );
    assert.equal(res.sha384Hex, bytesToHex(sha384(res.wire)));

    const dec = FileCrypto.decryptPqc(res.wire, {
        fileChanId,
        fileMasterKey,
        expectedSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        expectedSha384: res.sha384Hex,
    });
    assert.deepEqual(dec.metadata, { name: 'spec.pdf', type: 'application/pdf' });
    assert.equal(dec.content.length, 0);
    assert.equal(dec.sha384Hex, res.sha384Hex);
});

test('§4.1.2 Chunked files: multi-chunk round-trip, streaming API, whole-blob SHA-384, truncation & reordering rejection', async () => {
    const fileKeys = ChainpadCrypto.createFileCryptor4(undefined, 'file-pass', '4h');
    const metadata = { name: 'report.bin', type: 'application/octet-stream' };

    // 300 KiB payload -> 3 body chunks (128 KiB + 128 KiB + 44 KiB) + chunk 0 metadata = 4 chunks
    const plaintext = new Uint8Array(300 * 1024);
    for (let i = 0; i < plaintext.length; i += 1) {
        plaintext[i] = (i * 31 + 7) & 0xff;
    }

    const expectedSize = FileCrypto.computeEncryptedSize(plaintext.length, metadata, { version: '4h' });
    const enc = FileCrypto.encryptPqc(plaintext, metadata, {
        fileMasterKey: fileKeys.fileMasterKey,
        fileChanId: fileKeys.fileChanIdHex,
        envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
    });

    assert.equal(enc.wire.length, expectedSize);
    assert.equal(enc.chunkCount, 4);
    assert.equal(enc.sha384Hex.length, 96);
    assert.equal(enc.sha384Hex, bytesToHex(sha384(enc.wire)));

    // Streaming encryptPqcStream produces identical wire bytes + SHA-384
    const next = FileCrypto.encryptPqcStream(plaintext, metadata, {
        fileMasterKey: fileKeys.fileMasterKey,
        fileChanId: fileKeys.fileChanIdHex,
        envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        fileSalt: enc.fileHeaderPrefix.slice(2, 34),
    });
    const streamedParts = [];
    await new Promise((resolve, reject) => {
        const pull = () => {
            next((err, chunk) => {
                if (err) { return reject(err); }
                if (!chunk) { return resolve(); }
                streamedParts.push(chunk);
                pull();
            });
        };
        pull();
    });
    const streamedWire = concatBytes(...streamedParts);
    assert.deepEqual(streamedWire, enc.wire);
    assert.equal(next.getSha384Hex(), enc.sha384Hex);

    // Sync decrypt round-trip
    const dec = FileCrypto.decryptPqc(enc.wire, {
        fileMasterKey: fileKeys.fileMasterKey,
        fileChanId: fileKeys.fileChanIdHex,
        expectedSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        expectedSha384: enc.sha384Hex,
    });
    assert.deepEqual(dec.metadata, metadata);
    assert.deepEqual(dec.content, plaintext);
    assert.equal(dec.chunkCount, 4);

    // Async callback decrypt round-trip
    const asyncDec = await new Promise((resolve, reject) => {
        FileCrypto.decryptPqcAsync(
            enc.wire,
            {
                fileMasterKey: fileKeys.fileMasterKey,
                fileChanId: fileKeys.fileChanIdHex,
                expectedSuite: '4h',
            },
            (err, res) => (err ? reject(new Error(String(err))) : resolve(res))
        );
    });
    assert.deepEqual(asyncDec.metadata, metadata);
    assert.deepEqual(asyncDec.contentBytes, plaintext);
    assert.equal(asyncDec.sha384Hex, enc.sha384Hex);

    // Whole-blob SHA-384 mismatch rejected BEFORE decrypting
    assert.throws(
        () => FileCrypto.decryptPqc(enc.wire, {
            fileMasterKey: fileKeys.fileMasterKey,
            fileChanId: fileKeys.fileChanIdHex,
            expectedSha384: '00'.repeat(48),
        }),
        (err) => err && err.code === 'E_FILE_HASH_MISMATCH'
    );

    // Compute exact chunk offsets in wire
    const view = new DataView(enc.wire.buffer, enc.wire.byteOffset, enc.wire.byteLength);
    const chunk0Len = view.getUint32(34, false);
    const chunk1Start = 38 + chunk0Len;
    const cipherChunkLen = 128 * 1024 + 16; // 131088 B
    const chunk2Start = chunk1Start + cipherChunkLen;
    const chunk3Start = chunk2Start + cipherChunkLen;

    // Negative Test 1: Silent truncation (drop final chunk 3) -> isFinal AAD mismatch!
    const truncatedMissingChunk3 = enc.wire.slice(0, chunk3Start);
    assert.throws(
        () => FileCrypto.decryptPqc(truncatedMissingChunk3, {
            fileMasterKey: fileKeys.fileMasterKey,
            fileChanId: fileKeys.fileChanIdHex,
        }),
        (err) => err && err.code === 'E_DECRYPT_FAILED'
    );

    // Negative Test 2: Silent truncation (drop ALL body chunks, leaving only chunk 0) -> isFinal AAD mismatch!
    const truncatedOnlyChunk0 = enc.wire.slice(0, chunk1Start);
    assert.throws(
        () => FileCrypto.decryptPqc(truncatedOnlyChunk0, {
            fileMasterKey: fileKeys.fileMasterKey,
            fileChanId: fileKeys.fileChanIdHex,
        }),
        (err) => err && err.code === 'E_DECRYPT_FAILED'
    );

    // Negative Test 3: Chunk reordering (swap identical-length chunk 1 and chunk 2) -> chunkIndex AAD/nonce mismatch!
    const reordered = concatBytes(
        enc.wire.slice(0, chunk1Start),
        enc.wire.slice(chunk2Start, chunk3Start), // chunk 2 placed at index 1
        enc.wire.slice(chunk1Start, chunk2Start), // chunk 1 placed at index 2
        enc.wire.slice(chunk3Start)               // chunk 3 intact
    );
    assert.throws(
        () => FileCrypto.decryptPqc(reordered, {
            fileMasterKey: fileKeys.fileMasterKey,
            fileChanId: fileKeys.fileChanIdHex,
        }),
        (err) => err && err.code === 'E_DECRYPT_FAILED'
    );

    // Negative Test 4: Plaintext 34-byte header prefix tampering -> AAD mismatch!
    const badHeader = enc.wire.slice();
    badHeader[5] ^= 0x01;
    assert.throws(
        () => FileCrypto.decryptPqc(badHeader, {
            fileMasterKey: fileKeys.fileMasterKey,
            fileChanId: fileKeys.fileChanIdHex,
        }),
        (err) => err && err.code === 'E_DECRYPT_FAILED'
    );

    // Strict /4s/ (0x02) file round-trip
    const strictFileKeys = ChainpadCrypto.createFileCryptor4(undefined, undefined, '4s');
    const strictEnc = FileCrypto.encryptPqc(utf8ToBytes('strict-file-body'), metadata, {
        fileMasterKey: strictFileKeys.fileMasterKey,
        fileChanId: strictFileKeys.fileChanIdHex,
        envelopeSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1,
    });
    const strictDec = FileCrypto.decryptPqc(strictEnc.wire, {
        fileMasterKey: strictFileKeys.fileMasterKey,
        fileChanId: strictFileKeys.fileChanIdHex,
        expectedSuite: SUITE_IDS.PQC_STRICT_CNSA2_V1,
    });
    assert.equal(bytesToUtf8(strictDec.content), 'strict-file-body');
});

// ---------------------------------------------------------------------------
// 7. Legacy /1/, /2/, /3/ & /4/ URL and Crypto Regression
// ---------------------------------------------------------------------------

test('Regression: legacy /1/, /2/, /3/ hidden hashes, /4/ data URLs, legacy ChainPad & XSalsa20 files remain 100% intact', async () => {
    // Legacy /1/ edit & view
    const v1EditKeys = ChainpadCrypto.createEditCryptor();
    const v1Channel = Hash.createChannelId();
    const v1EditHash = Hash.getEditHashFromKeys({ version: 1, channel: v1Channel, keys: v1EditKeys });
    assert.ok(v1EditHash.startsWith('/1/edit/'));
    const v1EditSecret = Hash.getSecrets('pad', v1EditHash);
    assert.equal(v1EditSecret.version, 1);
    assert.equal(v1EditSecret.channel, v1Channel);
    const v1ViewHash = Hash.getViewHashFromKeys(v1EditSecret);
    assert.ok(v1ViewHash.startsWith('/1/view/'));
    const v1ViewSecret = Hash.getSecrets('pad', v1ViewHash);
    assert.equal(v1ViewSecret.channel, v1Channel);

    // Legacy /1/ encryptor (both signed verify and .subarray(64) skipCheck=true)
    const v1Enc = ChainpadCrypto.createEncryptor(v1EditSecret.keys);
    const v1Dec = ChainpadCrypto.createEncryptor(v1ViewSecret.keys);
    const v1Cipher = v1Enc.encrypt('legacy-v1-message');
    assert.equal(v1Dec.decrypt(v1Cipher, v1EditSecret.keys.validateKey, false), 'legacy-v1-message');
    assert.equal(v1Dec.decrypt(v1Cipher, false, true), 'legacy-v1-message');

    // Legacy /2/ pad (with & without password) + file
    const v2Hash = Hash.createRandomHash('pad');
    assert.ok(v2Hash.startsWith('/2/pad/edit/'));
    const v2Secret = Hash.getSecrets('pad', v2Hash);
    const v2Hashes = Hash.getHashes(v2Secret);
    assert.equal(v2Hashes.editHash, v2Hash);
    assert.ok(v2Hashes.viewHash.startsWith('/2/pad/view/'));
    const v2ViewSecret = Hash.getSecrets('pad', v2Hashes.viewHash);
    assert.equal(v2ViewSecret.channel, v2Secret.channel);
    assert.ok(Hash.isValidHref(`https://docs.postfiat.org/pad/#${v2Hash}`));
    assert.ok(Hash.isValidHref(`https://docs.postfiat.org/pad/#${v2Hashes.viewHash}`));

    const v2FileHash = Hash.createRandomHash('file', 'legacy-pwd');
    assert.ok(v2FileHash.startsWith('/2/file/') && v2FileHash.endsWith('/p/'));
    const v2FileSecret = Hash.getSecrets('file', v2FileHash, 'legacy-pwd');
    assert.equal(v2FileSecret.channel.length, 48);

    // Legacy /3/ hidden hashes (getHiddenHashFromKeys) preserved untouched
    const v3EditHidden = Hash.getHiddenHashFromKeys('pad', v2Secret);
    assert.equal(v3EditHidden, `/3/pad/edit/${v2Secret.channel}/`);
    const v3ViewHidden = Hash.getHiddenHashFromKeys('pad', v2Secret, { view: true });
    assert.equal(v3ViewHidden, `/3/pad/view/${v2Secret.channel}/`);
    const v3FileHidden = Hash.getHiddenHashFromKeys('file', v2FileSecret);
    assert.equal(v3FileHidden, `/3/file/${v2FileSecret.channel}/p/`);

    // Existing /4/ data URLs unaffected by /4h/ and /4s/
    const dataUrl = Hash.parsePadUrl('https://docs.postfiat.org/drive/#/4/drive/login=e30%3D/');
    assert.equal(dataUrl.hashData.version, 4);
    assert.equal(dataUrl.hashData.loginOpts, 'e30%3D');

    // Legacy XSalsa20 chunked file encrypt/decrypt intact
    const legacyKey = Nacl.randomBytes(32);
    const legacyPlain = utf8ToBytes('legacy-xsalsa20-file-content');
    const legacyMeta = { name: 'legacy.txt', type: 'text/plain' };
    const legacyNext = FileCrypto.encrypt(legacyPlain, legacyMeta, legacyKey);
    const legacyChunks = [];
    await new Promise((resolve, reject) => {
        const pull = () => {
            legacyNext((err, chunk) => {
                if (err) { return reject(err); }
                if (!chunk) { return resolve(); }
                legacyChunks.push(chunk);
                pull();
            });
        };
        pull();
    });
    const legacyWire = concatBytes(...legacyChunks);
    const legacyDec = await new Promise((resolve, reject) => {
        FileCrypto.decrypt(legacyWire, legacyKey, (err, res) => (err ? reject(err) : resolve(res)));
    });
    assert.deepEqual(legacyDec.metadata, legacyMeta);
    const legacyOutBytes = new Uint8Array(await legacyDec.content.arrayBuffer());
    assert.deepEqual(legacyOutBytes, legacyPlain);
});
