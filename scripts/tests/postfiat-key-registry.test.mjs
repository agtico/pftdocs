// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';

import {
    PQ_KEY_ANCHOR_PREFIX,
    buildDomainValue,
    buildMessageKeyAccountSet,
    buildMessageKeyValue,
    buildPqKeyAnchor,
    buildPqKeyDidSet,
    findXrpLedgerTomlPqBundle,
    formatXrpLedgerTomlAccountEntry,
    isValidCidV1,
    isValidPqKeyAnchor,
    isValidPqKeyId,
    normalizeNetworkId,
    parseDomainX25519,
    parseMessageKeyX25519,
    parsePqKeyAnchor,
    parsePqKeyFromDidObject,
    parseXrpLedgerTomlPqBundles,
    selectRecipientPqKeyAnchor,
    selectRecipientX25519Key,
    upsertXrpLedgerTomlPqBundle,
    x25519PublicKeyBase64ToHex,
    x25519PublicKeyHexToBase64,
} from '../../src/postfiat/key-registry.mjs';

const KEY_HEX = '000102030405060708090A0B0C0D0E0F101112131415161718191A1B1C1D1E1F';
const KEY_BASE64 = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
const TEST_WALLET = 'rKxpJQ6hLWYbo7p1oo7WHjrcrRFv1TUQeC';
const SECOND_WALLET = 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV';
const TEST_CID_V1 = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
const TEST_CID_V1_ALT = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const TEST_PQ_KEY_ID = 'RrrI0zpiE2a9YloECab89WS79zju5pqQksQ0sBgX4xO6FMGGc8FV1dDIT5xaniR_';
const TEST_PQ_KEY_ID_ALT = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-';

test('converts X25519 public keys between hex and base64', () => {
    assert.equal(x25519PublicKeyHexToBase64(KEY_HEX), KEY_BASE64);
    assert.equal(x25519PublicKeyBase64ToHex(KEY_BASE64), KEY_HEX);
    assert.throws(() => x25519PublicKeyHexToBase64('abcd'), /INVALID_X25519_PUBLIC_KEY_HEX/);
    assert.throws(() => x25519PublicKeyBase64ToHex('abcd'), /INVALID_X25519_PUBLIC_KEY_BASE64/);
});

test('parses Task Node MessageKey X25519 records', () => {
    assert.deepEqual(parseMessageKeyX25519(`ed${KEY_HEX.toLowerCase()}`), {
        source: 'messageKey',
        publicKeyHex: KEY_HEX,
        publicKeyBase64: KEY_BASE64,
    });
    assert.equal(buildMessageKeyValue(KEY_HEX), `ED${KEY_HEX}`);
    assert.equal(parseMessageKeyX25519(''), null);
    assert.equal(parseMessageKeyX25519('ABCDEF'), null);
});

test('parses legacy Domain X25519 records', () => {
    assert.deepEqual(parseDomainX25519(`profile=1; x25519:${KEY_BASE64}; ed25519:abc`), {
        source: 'domain',
        publicKeyHex: KEY_HEX,
        publicKeyBase64: KEY_BASE64,
    });
    assert.equal(buildDomainValue(KEY_BASE64), `x25519:${KEY_BASE64}`);
    assert.equal(parseDomainX25519('example.com'), null);
});

test('prefers MessageKey over Domain when both are available', () => {
    assert.equal(selectRecipientX25519Key({
        messageKey: buildMessageKeyValue(KEY_HEX),
        domain: buildDomainValue('//////////////////////////////////////////8='),
    }).publicKeyHex, KEY_HEX);
    assert.equal(selectRecipientX25519Key({
        domain: buildDomainValue(KEY_BASE64),
    }).source, 'domain');
    assert.equal(selectRecipientX25519Key({}), null);
});

test('builds an AccountSet transaction shape for MessageKey publication', () => {
    assert.deepEqual(buildMessageKeyAccountSet({
        account: 'rKxpJQ6hLWYbo7p1oo7WHjrcrRFv1TUQeC',
        x25519PublicKeyHex: KEY_HEX,
        networkId: '2025',
    }), {
        TransactionType: 'AccountSet',
        Account: 'rKxpJQ6hLWYbo7p1oo7WHjrcrRFv1TUQeC',
        MessageKey: `ED${KEY_HEX}`,
        NetworkID: 2025,
    });
    assert.equal(normalizeNetworkId('bad'), 2025);
    assert.throws(() => buildMessageKeyAccountSet({
        account: 'alice',
        x25519PublicKeyHex: KEY_HEX,
    }), /INVALID_ACCOUNT_WALLET/);
});

test('builds, validates, and parses pqk1:<cid-v1>:<pqKeyId> anchors', () => {
    const anchor = buildPqKeyAnchor({ cid: TEST_CID_V1, pqKeyId: TEST_PQ_KEY_ID });
    assert.equal(anchor, `${PQ_KEY_ANCHOR_PREFIX}:${TEST_CID_V1}:${TEST_PQ_KEY_ID}`);
    assert.equal(isValidCidV1(TEST_CID_V1), true);
    assert.equal(isValidPqKeyId(TEST_PQ_KEY_ID), true);
    assert.equal(isValidPqKeyAnchor(anchor), true);
    assert.deepEqual(parsePqKeyAnchor(anchor), {
        scheme: 'pqk1',
        cid: TEST_CID_V1,
        pqKeyId: TEST_PQ_KEY_ID,
        anchor,
    });

    // Rejects CIDv0 (Qm...), wrong prefixes, padded base64, and malformed keyIds
    assert.equal(isValidCidV1('QmYwAPJzv5CZsnAzt8auVZRn2X2xJ8L6u8P7c8J8p1v9aB'), false);
    assert.equal(isValidPqKeyId('short'), false);
    assert.equal(isValidPqKeyId(`${TEST_PQ_KEY_ID.slice(0, 63)}=`), false);
    assert.equal(parsePqKeyAnchor(`pqk2:${TEST_CID_V1}:${TEST_PQ_KEY_ID}`), null);
    assert.equal(parsePqKeyAnchor(`pqk1:QmLegacyCid0:${TEST_PQ_KEY_ID}`), null);
    assert.throws(() => buildPqKeyAnchor({ cid: 'QmLegacyCid0', pqKeyId: TEST_PQ_KEY_ID }), /INVALID_PQ_ANCHOR_CID/);
    assert.throws(() => buildPqKeyAnchor({ cid: TEST_CID_V1, pqKeyId: 'bad' }), /INVALID_PQ_KEY_ID/);
});

test('builds and parses XRPL XLS-40 DIDSet transactions without touching AccountSet.Domain', () => {
    const anchor = buildPqKeyAnchor({ cid: TEST_CID_V1, pqKeyId: TEST_PQ_KEY_ID });
    const expectedHex = Buffer.from(anchor, 'utf8').toString('hex').toUpperCase();

    const txData = buildPqKeyDidSet({
        account: TEST_WALLET,
        cid: TEST_CID_V1,
        pqKeyId: TEST_PQ_KEY_ID,
        networkId: 2025,
    });
    assert.equal(txData.TransactionType, 'DIDSet');
    assert.equal(txData.Account, TEST_WALLET);
    assert.equal(txData.Data, expectedHex);
    assert.equal(txData.NetworkID, 2025);
    assert.equal('Domain' in txData, false);
    assert.equal('MessageKey' in txData, false);

    assert.deepEqual(parsePqKeyFromDidObject(txData), {
        source: 'did.Data',
        scheme: 'pqk1',
        cid: TEST_CID_V1,
        pqKeyId: TEST_PQ_KEY_ID,
        anchor,
    });

    const txUri = buildPqKeyDidSet({
        account: TEST_WALLET,
        anchor,
        field: 'URI',
    });
    assert.equal(txUri.TransactionType, 'DIDSet');
    assert.equal(txUri.URI, expectedHex);
    assert.equal('Data' in txUri, false);
    assert.equal('Domain' in txUri, false);
    assert.deepEqual(parsePqKeyFromDidObject({ node: txUri }), {
        source: 'did.URI',
        scheme: 'pqk1',
        cid: TEST_CID_V1,
        pqKeyId: TEST_PQ_KEY_ID,
        anchor,
    });

    // AccountSet.Domain is never read or collided with by PQ anchor helpers
    const accountSetWithDomain = {
        TransactionType: 'AccountSet',
        Account: TEST_WALLET,
        Domain: expectedHex,
    };
    assert.equal(parsePqKeyFromDidObject(accountSetWithDomain), null);
    assert.equal(selectRecipientPqKeyAnchor({
        didObject: accountSetWithDomain,
        walletAddress: TEST_WALLET,
    }), null);

    // Existing AccountSet builder remains strictly MessageKey-only (never sets Domain)
    const msgKeyTx = buildMessageKeyAccountSet({
        account: TEST_WALLET,
        x25519PublicKeyHex: KEY_HEX,
    });
    assert.equal('Domain' in msgKeyTx, false);

    assert.throws(() => buildPqKeyDidSet({
        account: TEST_WALLET,
        cid: TEST_CID_V1,
        pqKeyId: TEST_PQ_KEY_ID,
        field: 'Domain',
    }), /INVALID_DID_ANCHOR_FIELD/);
});

test('parses, serializes, and upserts [[ACCOUNTS]] pq_key_bundle in xrp-ledger.toml', () => {
    const anchor1 = buildPqKeyAnchor({ cid: TEST_CID_V1, pqKeyId: TEST_PQ_KEY_ID });
    const anchor2 = buildPqKeyAnchor({ cid: TEST_CID_V1_ALT, pqKeyId: TEST_PQ_KEY_ID_ALT });

    const baseToml = [
        '[[PRINCIPALS]]',
        'name = "Post Fiat"',
        'email = "security@postfiat.org"',
        '',
        '[[ACCOUNTS]]',
        `address = "${TEST_WALLET}"`,
        'desc = "Primary Task Node Wallet"',
        `pq_key_bundle = "${anchor1}" # anchored bundle`,
        '',
        '[[ACCOUNTS]]',
        `address = "${SECOND_WALLET}"`,
        'desc = "Secondary Wallet without PQ anchor yet"',
        '',
    ].join('\n');

    const parsed = parseXrpLedgerTomlPqBundles(baseToml);
    assert.equal(parsed.length, 1);
    assert.deepEqual(parsed[0], {
        source: 'xrp-ledger.toml',
        address: TEST_WALLET,
        desc: 'Primary Task Node Wallet',
        scheme: 'pqk1',
        cid: TEST_CID_V1,
        pqKeyId: TEST_PQ_KEY_ID,
        anchor: anchor1,
    });

    assert.deepEqual(findXrpLedgerTomlPqBundle(baseToml, TEST_WALLET), parsed[0]);
    assert.equal(findXrpLedgerTomlPqBundle(baseToml, SECOND_WALLET), null);

    // Format standalone [[ACCOUNTS]] block and round-trip parse
    const formatted = formatXrpLedgerTomlAccountEntry({
        address: SECOND_WALLET,
        cid: TEST_CID_V1_ALT,
        pqKeyId: TEST_PQ_KEY_ID_ALT,
        desc: 'Delegated Agent',
    });
    assert.match(formatted, /^\[\[ACCOUNTS\]\]/u);
    assert.match(formatted, new RegExp(`pq_key_bundle = "${anchor2}"`, 'u'));
    assert.equal(findXrpLedgerTomlPqBundle(formatted, SECOND_WALLET).pqKeyId, TEST_PQ_KEY_ID_ALT);

    // Upsert updates existing account in-place and adds pq_key_bundle to second account while preserving PRINCIPALS
    const rotatedToml = upsertXrpLedgerTomlPqBundle(baseToml, {
        address: TEST_WALLET,
        cid: TEST_CID_V1_ALT,
        pqKeyId: TEST_PQ_KEY_ID_ALT,
    });
    assert.match(rotatedToml, /\[\[PRINCIPALS\]\]/u);
    assert.equal(findXrpLedgerTomlPqBundle(rotatedToml, TEST_WALLET).anchor, anchor2);

    const bothToml = upsertXrpLedgerTomlPqBundle(rotatedToml, {
        address: SECOND_WALLET,
        anchor: anchor1,
    });
    assert.equal(parseXrpLedgerTomlPqBundles(bothToml).length, 2);
    assert.equal(findXrpLedgerTomlPqBundle(bothToml, TEST_WALLET).anchor, anchor2);
    assert.equal(findXrpLedgerTomlPqBundle(bothToml, SECOND_WALLET).anchor, anchor1);

    // Selector prefers on-chain DIDSet over xrp-ledger.toml
    const didTx = buildPqKeyDidSet({
        account: TEST_WALLET,
        anchor: anchor1,
    });
    const selectedFromDid = selectRecipientPqKeyAnchor({
        didObject: didTx,
        xrpLedgerToml: bothToml,
        walletAddress: TEST_WALLET,
    });
    assert.equal(selectedFromDid.source, 'did.Data');
    assert.equal(selectedFromDid.anchor, anchor1);

    const selectedFromToml = selectRecipientPqKeyAnchor({
        xrpLedgerToml: bothToml,
        walletAddress: TEST_WALLET,
    });
    assert.equal(selectedFromToml.source, 'xrp-ledger.toml');
    assert.equal(selectedFromToml.anchor, anchor2);
});
