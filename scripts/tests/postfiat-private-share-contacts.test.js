// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const loadContactsModule = (workflow) => {
    const source = fs.readFileSync(
        path.join(__dirname, '../../www/common/postfiat-private-share-contacts.js'),
        'utf8'
    );
    let exported;
    vm.runInNewContext(source, {
        define: (deps, factory) => {
            exported = factory();
        },
        require: (deps, callback) => callback(),
        window: { PostFiatPrivateShare: workflow },
        console,
    });
    return exported;
};

const createCommon = () => {
    const attrs = {};
    return {
        attrs,
        getAttribute: (pathValue, cb) => cb(null, attrs[pathValue.join('.')]),
        setAttribute: (pathValue, value, cb) => {
            attrs[pathValue.join('.')] = value;
            if (cb) { cb(); }
        },
    };
};

test('stores, lists, updates, and removes Post Fiat private share contacts', async () => {
    const Contacts = loadContactsModule();
    const common = createCommon();
    const publicKeyHex = 'ab'.repeat(32);

    await new Promise((resolve, reject) => {
        Contacts.upsert(common, {
            walletAddress: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh',
            publicKeyHex,
            relays: ['wss://relay.example/', 'wss://relay.example/'],
        }, (err, contact) => {
            if (err) { return reject(err); }
            assert.equal(contact.walletAddress, 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh');
            resolve();
        });
    });

    await new Promise((resolve, reject) => {
        Contacts.list(common, (err, contacts) => {
            if (err) { return reject(err); }
            assert.equal(contacts.length, 1);
            assert.deepEqual(contacts[0].relays, ['wss://relay.example/']);
            resolve();
        });
    });

    await new Promise((resolve, reject) => {
        Contacts.upsert(common, {
            publicKeyHex,
            relays: ['wss://relay-two.example'],
        }, (err) => err ? reject(err) : resolve());
    });

    await new Promise((resolve, reject) => {
        Contacts.list(common, (err, contacts) => {
            if (err) { return reject(err); }
            assert.equal(contacts.length, 1);
            assert.equal(contacts[0].walletAddress, 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh');
            assert.deepEqual(contacts[0].relays, ['wss://relay-two.example']);
            resolve();
        });
    });

    await new Promise((resolve, reject) => {
        Contacts.find(common, 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', (err, contact) => {
            if (err) { return reject(err); }
            assert.equal(contact.publicKeyHex, publicKeyHex);
            resolve();
        });
    });

    await new Promise((resolve, reject) => {
        Contacts.remove(common, 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', (err) =>
            err ? reject(err) : resolve());
    });

    await new Promise((resolve, reject) => {
        Contacts.list(common, (err, contacts) => {
            if (err) { return reject(err); }
            assert.equal(contacts.length, 0);
            resolve();
        });
    });
});

test('rejects contacts without a normalized Nostr public key', () => {
    const Contacts = loadContactsModule();
    assert.throws(() => Contacts.normalize({ publicKeyHex: 'nope' }), {
        message: 'INVALID_POSTFIAT_CONTACT_PUBLIC_KEY',
    });
});

test('saves verified pins with contacts and preserves them during ordinary address-book edits', async () => {
    const workflow = await import('../../src/postfiat/private-share-workflow.mjs');
    const { deriveNostrPqKeys } = await import('../../src/postfiat/nostr-identity.mjs');
    const Contacts = loadContactsModule(workflow);
    const common = createCommon();
    const save = contact => new Promise((resolve, reject) => Contacts.upsert(common, contact,
        (err, value) => err ? reject(err) : resolve(value)));
    const directory = epoch => workflow.buildOwnNostrInboxDirectory({
        mnemonic: 'abandon '.repeat(23) + 'art', origin: 'https://docs.example',
        pqKeys: deriveNostrPqKeys({
            nostrSigRoot: new Uint8Array(32).fill(11), nostrKemRoot: new Uint8Array(32).fill(epoch), kemEpoch: epoch,
        }),
    });
    const first = await directory(1);
    await save(first);
    const later = await directory(5);
    await save(later);
    await save({ publicKeyHex: first.publicKeyHex, label: 'Colleague' });
    const [saved] = await new Promise((resolve, reject) => Contacts.list(common, (e, values) => e ? reject(e) : resolve(values)));
    assert.equal(saved.label, 'Colleague');
    assert.equal(saved.pinnedKemEpoch, 5);
    assert.equal(saved.pinnedPqKeyId, later.pqKeyId);
    assert.equal(saved.pinnedBundle, later.canonicalPublicKeyBundle);
    assert.equal(Contacts.toRecipient(saved).pinnedPqKeyId, later.pqKeyId);
    await assert.rejects(save(first), { code: 'E_PINNED_PQ_KEY_MISMATCH' });
    await assert.rejects(save({ ...later, relays: ['wss://different.example'] }), { code: 'E_INVALID_NOSTR_DIRECTORY_PQ_PROOF' });
});
