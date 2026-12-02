// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { mnemonicToSeedSync } from '@scure/bip39';

import {
    aes256GcmEncrypt,
    bytesToBase64 as pqcBytesToBase64,
    bytesToHex as pqcBytesToHex,
    hkdfSha512,
    randomBytes,
    sha384,
    utf8ToBytes,
} from '../../src/common/pqc-provider.mjs';
import {
    FRAME_TYPES,
    KEY_ROLES,
    LP,
    SUITE_IDS,
    concatBytes,
    hybridKemEncaps,
    signBundleDetached,
    u8,
} from '../../src/common/pqc-envelope.mjs';

import {
    DEFAULT_DERIVATION_PATH,
    PQC_ACCOUNT_NAMESPACE,
    PQC_CTX_TASKNODE_BLOB,
    SESSION_WALLET_STORAGE_KEY,
    TASKNODE_ENC_SUITE_V2_HYBRID,
    TASKNODE_ENC_SUITE_V2_STRICT,
    WALLET_VAULT_SCRYPT_N,
    WALLET_VAULT_SCRYPT_P,
    WALLET_VAULT_SCRYPT_R,
    WALLET_VAULT_STORAGE_KEY,
    WALLET_VAULT_VERSION,
    buildPftPaymentTransaction,
    clearSavedWallet,
    clearSessionWallet,
    createKemEpochState,
    createMnemonic,
    createSessionWallet,
    decodeTaskNodePointerMemo,
    decryptMnemonicVault,
    decryptTaskNodeBlobV2,
    decryptTaskNodePayload,
    deriveAccountIdentityBundle,
    deriveAccountWrapKeyLegacy12,
    deriveAccountWrapKeyPathA,
    deriveAccountWrapKeyPathB,
    deriveDriveRootSubkeys,
    deriveEpochKemSubkeys,
    deriveLegacy12Salt,
    deriveLoginBlockAccess,
    derivePathBSaltIndex,
    deriveTaskNodeKeyBundle,
    deriveTaskNodeX25519KeypairFromMnemonic,
    deriveWalletFromMnemonic,
    dropsToPft,
    encodeTaskNodeCanonicalRecipientsList,
    encodeTaskNodePublicKey,
    encryptLegacyMnemonicVaultV1,
    encryptMnemonicVault,
    encryptTaskNodeBlobV2,
    encryptTaskNodePayloadForTests,
    eraseKemEpoch,
    extractTaskNodePointerEvents,
    extractTaskNodeReadableText,
    fetchPftBalance,
    generateDriveRootSecret,
    generateEpochKemSeed,
    getSavedWalletMeta,
    getSavedWalletRecord,
    isKemEpochRotationDue,
    isTaskNodeEncryptedBlob,
    isTaskNodeEncryptedBlobV1,
    isTaskNodeEncryptedBlobV2,
    isValidMnemonic,
    loadIndexedTaskNodeHistory,
    messageToHex,
    normalizeIndexedTaskNodeSnapshot,
    normalizeMnemonic,
    normalizePftAmountValue,
    openLoginBlockV2,
    pftToDrops,
    pruneExpiredKemEpochs,
    requestSessionWallet,
    restoreSessionWallet,
    rotateKemEpoch,
    saveWallet,
    sealLoginBlockV2,
    serializeTaskNodeBlobV2,
    signKeyRotationCertificate,
    signMessage,
    startSessionWalletResponder,
    stopSessionWalletResponder,
    unlockSavedWallet,
    verifyKeyRotationCertificate,
    verifyMessage,
} from '../../src/postfiat/wallet-core.mjs';

const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';
const TEST_MNEMONIC_12 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const TEST_MNEMONIC_BOB = 'legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title';
const TEST_MNEMONIC_MALLORY = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless';
const TEST_ADDRESS = 'rKxpJQ6hLWYbo7p1oo7WHjrcrRFv1TUQeC';
const TEST_ADDRESS_BOB = 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV';
const TEST_ADDRESS_MALLORY = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe';
const TEST_PUBLIC_KEY = '03543B859FF40BF433302D20A322DB4EAD92D112F6C20F52864468262E083DC9EE';
const TEST_ACCESS_MESSAGE = `PostFiat Access: ${TEST_ADDRESS}`;
const TEST_ACCESS_SIGNATURE = '30450221008A2DE9A6BC4185AF7B2332654148FD12886B3032B8E22EA215726CE68596987F022055C2B7B41E96E4FC9D67342B96F274AC6CD51DBE82F9DF97975A3A9D5E380AF3';

const encodeVarint = (value) => {
    const bytes = [];
    let current = value;
    while (current > 0x7f) {
        bytes.push((current & 0x7f) | 0x80);
        current >>>= 7;
    }
    bytes.push(current);
    return Buffer.from(bytes);
};

const encodeStringField = (fieldNumber, value) => {
    const body = Buffer.from(String(value), 'utf8');
    return Buffer.concat([
        encodeVarint((fieldNumber << 3) | 2),
        encodeVarint(body.length),
        body,
    ]);
};

const encodeVarintField = (fieldNumber, value) => Buffer.concat([
    encodeVarint((fieldNumber << 3) | 0),
    encodeVarint(value),
]);

const buildPointerMemoHex = ({ cid, kind, schema, taskId, flags }) => Buffer.concat([
    encodeStringField(1, cid),
    encodeVarintField(3, kind),
    encodeVarintField(4, schema),
    taskId ? encodeStringField(5, taskId) : Buffer.alloc(0),
    encodeVarintField(8, flags),
]).toString('hex').toUpperCase();

const makeStorage = () => {
    const values = new Map();
    return {
        getItem: (key) => values.get(key) || null,
        setItem: (key, value) => values.set(key, String(value)),
        removeItem: (key) => values.delete(key),
    };
};

const makeKeyStore = () => {
    let value = null;
    return {
        put: async (key) => {
            value = key;
        },
        get: async () => value,
        delete: async () => {
            value = null;
        },
    };
};

const makeBroadcastChannel = () => {
    const channels = new Map();
    return class MockBroadcastChannel {
        constructor(name) {
            this.name = name;
            this.onmessage = null;
            this.closed = false;
            if (!channels.has(name)) { channels.set(name, new Set()); }
            channels.get(name).add(this);
        }

        postMessage(data) {
            const peers = channels.get(this.name) || new Set();
            peers.forEach((peer) => {
                if (peer === this || peer.closed || typeof(peer.onmessage) !== 'function') {
                    return;
                }
                setTimeout(() => {
                    if (!peer.closed && typeof(peer.onmessage) === 'function') {
                        peer.onmessage({ data });
                    }
                });
            });
        }

        close() {
            this.closed = true;
            const peers = channels.get(this.name);
            if (peers) { peers.delete(this); }
        }
    };
};

test('normalizes and validates 24-word BIP39 mnemonics', () => {
    assert.equal(normalizeMnemonic(`  ${TEST_MNEMONIC.toUpperCase()}  `), TEST_MNEMONIC);
    assert.equal(isValidMnemonic(TEST_MNEMONIC), true);
    assert.equal(isValidMnemonic(TEST_MNEMONIC.replace(/ art$/, ' abandon')), false);
    assert.equal(createMnemonic().split(' ').length, 24);
});

test('derives the Task Node XRPL wallet path', () => {
    const wallet = deriveWalletFromMnemonic(TEST_MNEMONIC);

    assert.equal(wallet.derivationPath, DEFAULT_DERIVATION_PATH);
    assert.equal(wallet.address, TEST_ADDRESS);
    assert.equal(wallet.publicKey, TEST_PUBLIC_KEY);
});

test('decrypts Task Node X25519 payloads with the wallet mnemonic', async () => {
    const keypair = await deriveTaskNodeX25519KeypairFromMnemonic(TEST_MNEMONIC);
    const publicKey = await encodeTaskNodePublicKey(keypair.publicKey);
    const blob = await encryptTaskNodePayloadForTests({
        plaintext: JSON.stringify({ task_id: 'task-1', phase: 'submission' }),
        recipientPublicKeys: [publicKey],
    });

    const plaintext = await decryptTaskNodePayload({
        blob,
        mnemonic: TEST_MNEMONIC,
    });

    assert.deepEqual(JSON.parse(plaintext), {
        task_id: 'task-1',
        phase: 'submission',
    });
});

test('extracts readable text from Task Node payload envelopes', () => {
    assert.equal(extractTaskNodeReadableText({
        schema: 'pf.reward.v1',
        reward_summary: 'Strong execution with clear evidence.',
        task_id: 'task-1',
    }), 'Strong execution with clear evidence.');

    assert.equal(extractTaskNodeReadableText({
        phase: 'submission',
        artifact: {
            codeSnippet: 'function ship() { return true; }',
        },
    }), 'function ship() { return true; }');

    assert.equal(extractTaskNodeReadableText({
        artifacts: [{
            evidence_type: 'screenshot',
            image_description: 'Screenshot shows the completed task flow.',
            artifact: {
                fileName: 'done.png',
                mimeType: 'image/png',
            },
        }, {
            evidence_type: 'text',
            artifact: {
                response: 'Published the public writeup.',
            },
        }],
    }), 'Screenshot shows the completed task flow.\n\nPublished the public writeup.');
});

test('rejects Task Node blobs with mismatched content hashes', async () => {
    const keypair = await deriveTaskNodeX25519KeypairFromMnemonic(TEST_MNEMONIC);
    const publicKey = await encodeTaskNodePublicKey(keypair.publicKey);
    const blob = await encryptTaskNodePayloadForTests({
        plaintext: 'context update',
        recipientPublicKeys: [publicKey],
    });

    blob.content_hash = '00'.repeat(32);

    await assert.rejects(() => decryptTaskNodePayload({
        blob,
        mnemonic: TEST_MNEMONIC,
    }), /TASKNODE_CONTENT_HASH_MISMATCH/);
});

test('decodes pf.ptr v4 Task Node pointers from XRPL memos', () => {
    const memoData = buildPointerMemoHex({
        cid: 'bafybeigdyrztestcidforcontextpointer12345',
        kind: 5,
        schema: 1,
        flags: 1,
    });

    const pointer = decodeTaskNodePointerMemo(memoData);

    assert.equal(pointer.cid, 'bafybeigdyrztestcidforcontextpointer12345');
    assert.equal(pointer.kind, 5);
    assert.equal(pointer.kindLabel, 'CONTEXT');
    assert.equal(pointer.schema, 1);
    assert.equal(pointer.flags, 1);
});

test('extracts task and context pointer events from account_tx rows', () => {
    const contextMemo = buildPointerMemoHex({
        cid: 'bafybeigdyrzcontextcid000000000000000000',
        kind: 5,
        schema: 1,
        flags: 1,
    });
    const taskMemo = buildPointerMemoHex({
        cid: 'bafybeigdyrztaskcid000000000000000000000',
        kind: 3,
        schema: 1,
        taskId: 'task-123',
        flags: 1,
    });
    const events = extractTaskNodePointerEvents([{
        tx: {
            hash: 'ABC',
            Account: TEST_ADDRESS,
            Destination: 'rDestinationWallet1111111111111111',
            date: 820454400,
            ledger_index: 123,
            Memos: [{
                Memo: {
                    MemoType: Buffer.from('pf.ptr').toString('hex').toUpperCase(),
                    MemoFormat: Buffer.from('v4').toString('hex').toUpperCase(),
                    MemoData: contextMemo,
                },
            }, {
                Memo: {
                    MemoType: Buffer.from('pf.ptr').toString('hex').toUpperCase(),
                    MemoFormat: Buffer.from('v4').toString('hex').toUpperCase(),
                    MemoData: taskMemo,
                },
            }],
        },
    }], TEST_ADDRESS);

    assert.equal(events.length, 2);
    assert.equal(events[0].direction, 'outbound');
    assert.equal(events[0].ledgerIndex, 123);
    assert.deepEqual(events.map((event) => event.kindLabel).sort(), ['CONTEXT', 'TASK_SUBMISSION']);
    assert.equal(events.find((event) => event.kindLabel === 'TASK_SUBMISSION').taskId, 'task-123');
});

test('normalizes indexed pftasks rows into Task Node history events', () => {
    const normalized = normalizeIndexedTaskNodeSnapshot({
        walletAddress: TEST_ADDRESS,
        contextRevisions: [{
            id: 'context-1',
            cid: 'bafk-context-1',
            tx_hash: 'CTXHASH',
            word_count: 42,
            created_at: '2026-04-25T16:40:12.053Z',
        }],
        tasks: [{
            id: 'task-1',
            title: 'Ship indexed bridge',
            status: 'rewarded',
            verification_type: 'code',
        }],
        taskEvents: [{
            id: 'event-1',
            task_id: 'task-1',
            event_type: 'submission_recorded',
            event_payload: {
                artifact_cid: 'bafk-submission-1',
                artifact_type: 'text',
            },
            pftl_tx_hash: 'SUBMITTX',
            created_at: '2026-04-26T00:00:00.000Z',
        }],
    });

    assert.equal(normalized.contextEvents.length, 1);
    assert.equal(normalized.contextEvents[0].kindLabel, 'CONTEXT');
    assert.equal(normalized.contextEvents[0].wordCount, 42);
    assert.equal(normalized.taskEvents.length, 1);
    assert.equal(normalized.taskEvents[0].cid, 'bafk-submission-1');
    assert.equal(normalized.taskEvents[0].kindLabel, 'TASK_SUBMISSION');
    assert.equal(normalized.taskEvents[0].title, 'Ship indexed bridge');
});

test('loads indexed pftasks rows and decrypts IPFS payloads with the wallet mnemonic', async () => {
    const keypair = await deriveTaskNodeX25519KeypairFromMnemonic(TEST_MNEMONIC);
    const publicKey = await encodeTaskNodePublicKey(keypair.publicKey);
    const contextBlob = await encryptTaskNodePayloadForTests({
        plaintext: 'Post Fiat Operating Brief\n\nCurrent sprint: indexed bridge.',
        recipientPublicKeys: [publicKey],
    });
    const submissionBlob = await encryptTaskNodePayloadForTests({
        plaintext: JSON.stringify({
            task_id: 'task-1',
            phase: 'submission',
            artifact_type: 'text',
            response: 'Implemented indexed Task Node importer.',
        }),
        recipientPublicKeys: [publicKey],
    });
    const payloads = new Map([
        ['bafk-context-1', contextBlob],
        ['bafk-submission-1', submissionBlob],
    ]);

    const history = await loadIndexedTaskNodeHistory({
        mnemonic: TEST_MNEMONIC,
        walletAddress: TEST_ADDRESS,
        indexedData: {
            context_revisions: [{
                cid: 'bafk-context-1',
                tx_hash: 'CTXHASH',
                created_at: '2026-04-25T16:40:12.053Z',
            }],
            tasks: [{
                id: 'task-1',
                title: 'Ship indexed bridge',
                verification_type: 'code',
                status: 'rewarded',
            }],
            task_events: [{
                id: 'event-1',
                task_id: 'task-1',
                event_type: 'submission_recorded',
                event_payload: JSON.stringify({
                    artifact_cid: 'bafk-submission-1',
                    artifact_type: 'text',
                }),
                pftl_tx_hash: 'SUBMITTX',
                created_at: '2026-04-26T00:00:00.000Z',
            }],
        },
        fetchIpfsJson: async ({ cid }) => {
            if (!payloads.has(cid)) {
                throw new Error(`missing cid ${cid}`);
            }
            return payloads.get(cid);
        },
    });

    assert.equal(history.walletAddress, TEST_ADDRESS);
    assert.equal(history.source.indexed, 'pftasks');
    assert.equal(history.taskEventCount, 1);
    assert.equal(history.contextUpdateCount, 1);
    assert.equal(history.latestContext.decrypted, true);
    assert.match(history.latestContext.text, /Operating Brief/);
    assert.equal(history.tasks.length, 1);
    assert.equal(history.tasks[0].taskId, 'task-1');
    assert.equal(history.tasks[0].latest.summary.preview,
        'Implemented indexed Task Node importer.');
    assert.equal(history.taskHydrationFailures.length, 0);
    assert.equal(history.contextHydrationFailures.length, 0);
});

test('rejects indexed Task Node history for a different wallet', async () => {
    await assert.rejects(() => loadIndexedTaskNodeHistory({
        mnemonic: TEST_MNEMONIC,
        walletAddress: 'rDifferentWallet111111111111111111111',
        indexedData: {},
        fetchIpfsJson: async () => ({}),
    }), /POSTFIAT_WALLET_ACCOUNT_MISMATCH/);
});

test('signs and verifies canonical Post Fiat access messages', () => {
    const signed = signMessage(TEST_MNEMONIC, TEST_ACCESS_MESSAGE);

    assert.equal(messageToHex(TEST_ACCESS_MESSAGE), signed.messageHex);
    assert.equal(signed.address, TEST_ADDRESS);
    assert.equal(signed.publicKey, TEST_PUBLIC_KEY);
    assert.equal(signed.signature, TEST_ACCESS_SIGNATURE);
    assert.equal(verifyMessage({
        message: TEST_ACCESS_MESSAGE,
        signature: signed.signature,
        publicKey: signed.publicKey,
        address: signed.address,
    }), true);
    assert.equal(verifyMessage({
        message: `${TEST_ACCESS_MESSAGE}x`,
        signature: signed.signature,
        publicKey: signed.publicKey,
        address: signed.address,
    }), false);
});

test('normalizes native PFT balances and payment transactions', async () => {
    assert.equal(normalizePftAmountValue('10.0000'), '10');
    assert.equal(normalizePftAmountValue('0.5000'), '0.5');
    assert.equal(pftToDrops('10.25'), '10250000');
    assert.equal(dropsToPft('10250000'), '10.25');

    const balance = await fetchPftBalance({
        walletAddress: TEST_ADDRESS,
        fetchRpc: async ({ method, params }) => {
            assert.equal(method, 'account_info');
            assert.equal(params[0].account, TEST_ADDRESS);
            return {
                result: {
                    account_data: {
                        Account: TEST_ADDRESS,
                        Balance: '9750000',
                        Sequence: 7,
                    },
                },
            };
        },
    });

    assert.equal(balance.balance, '9.75');
    assert.equal(balance.balanceDrops, '9750000');
    assert.equal(balance.found, true);

    const tx = buildPftPaymentTransaction({
        account: TEST_ADDRESS,
        destination: 'rf1Xs7YGJpz1YzU9prwXhSrhz21v2LhtXV',
        amount: '10.000',
        currency: 'PFT',
        sequence: 7,
        networkId: 2025,
        lastLedgerSequence: 100,
        memoText: 'peer transfer',
    });

    assert.equal(tx.TransactionType, 'Payment');
    assert.equal(tx.Amount, '10000000');
    assert.equal(tx.NetworkID, 2025);
    assert.equal(tx.Memos[0].Memo.MemoType, messageToHex('pftdocs.peer-payment'));
});

test('encrypts and decrypts a saved wallet vault v2 using scrypt (N=32768, r=8, p=1) + AES-256-GCM', async () => {
    const record = await encryptMnemonicVault({
        password: 'correct horse battery staple',
        mnemonic: TEST_MNEMONIC,
        createdAt: '2026-04-30T00:00:00.000Z',
    });

    assert.equal(record.version, WALLET_VAULT_VERSION);
    assert.equal(record.suiteId, SUITE_IDS.PQC_HYBRID_CNSA2_V1);
    assert.equal(record.address, TEST_ADDRESS);
    assert.equal(record.derivationPath, DEFAULT_DERIVATION_PATH);
    assert.equal(record.createdAt, '2026-04-30T00:00:00.000Z');
    assert.equal(record.kdf.name, 'scrypt');
    assert.equal(record.kdf.N, WALLET_VAULT_SCRYPT_N);
    assert.equal(record.kdf.r, WALLET_VAULT_SCRYPT_R);
    assert.equal(record.kdf.p, WALLET_VAULT_SCRYPT_P);
    assert.equal(record.kdf.dkLen, 32);
    assert.equal(record.cipher.name, 'AES-256-GCM');
    assert.equal(record.mnemonic, undefined);

    const mnemonic = await decryptMnemonicVault({
        password: 'correct horse battery staple',
        record,
    });
    assert.equal(mnemonic, TEST_MNEMONIC);

    await assert.rejects(
        decryptMnemonicVault({ password: 'wrong password', record }),
        (err) => err && err.code === 'E_DECRYPT_FAILED'
    );

    // Tampering with bound address metadata fails AAD authentication
    const tampered = { ...record, address: TEST_ADDRESS_BOB };
    await assert.rejects(
        decryptMnemonicVault({ password: 'correct horse battery staple', record: tampered }),
        (err) => err && err.code === 'E_DECRYPT_FAILED'
    );
});

test('supports strict-cnsa2 wallet vault v2 (PBKDF2-SHA-512) and legacy v1 PBKDF2-SHA256 read + migration', async () => {
    // Strict 0x02 PBKDF2-SHA-512 vault round-trip
    const strictRecord = await encryptMnemonicVault({
        password: 'strict vault passphrase',
        mnemonic: TEST_MNEMONIC,
        suiteId: SUITE_IDS.PQC_STRICT_CNSA2_V1,
        iterations: 10000,
    });
    assert.equal(strictRecord.version, 2);
    assert.equal(strictRecord.suiteId, SUITE_IDS.PQC_STRICT_CNSA2_V1);
    assert.equal(strictRecord.kdf.name, 'PBKDF2');
    assert.equal(strictRecord.kdf.hash, 'SHA-512');
    assert.equal(strictRecord.kdf.iterations, 10000);
    assert.equal(
        await decryptMnemonicVault({ password: 'strict vault passphrase', record: strictRecord }),
        TEST_MNEMONIC
    );

    // Legacy v1 PBKDF2-SHA256 vault remains readable and transparently migrates on unlock
    const legacyRecord = await encryptLegacyMnemonicVaultV1({
        password: 'legacy wallet password',
        mnemonic: TEST_MNEMONIC,
        iterations: 1000,
        createdAt: '2026-04-30T00:00:00.000Z',
    });
    assert.equal(legacyRecord.version, 1);
    assert.equal(legacyRecord.kdf.name, 'PBKDF2');
    assert.equal(legacyRecord.kdf.hash, 'SHA-256');
    assert.equal(
        await decryptMnemonicVault({ password: 'legacy wallet password', record: legacyRecord }),
        TEST_MNEMONIC
    );

    const storage = makeStorage();
    storage.setItem(WALLET_VAULT_STORAGE_KEY, JSON.stringify(legacyRecord));

    const unlocked = await unlockSavedWallet('legacy wallet password', { storage });
    assert.equal(unlocked.mnemonic, TEST_MNEMONIC);
    assert.equal(unlocked.wallet.address, TEST_ADDRESS);
    assert.equal(unlocked.migrated, true);
    assert.equal(unlocked.meta.version, 2);
    assert.equal(unlocked.meta.kdf.name, 'scrypt');
    assert.equal(unlocked.meta.kdf.N, 32768);
    assert.equal(unlocked.meta.kdf.r, 8);
    assert.equal(unlocked.meta.kdf.p, 1);
    assert.equal(getSavedWalletRecord(storage).version, 2);

    // Subsequent unlock uses migrated v2 vault without re-migrating
    const unlockedAgain = await unlockSavedWallet('legacy wallet password', { storage });
    assert.equal(unlockedAgain.mnemonic, TEST_MNEMONIC);
    assert.equal(unlockedAgain.migrated, false);
});

test('saves, unlocks, and clears the browser wallet vault', async () => {
    const storage = makeStorage();

    const meta = await saveWallet('wallet password', TEST_MNEMONIC, {
        storage,
        createdAt: '2026-04-30T00:00:00.000Z',
    });
    assert.equal(meta.version, 2);
    assert.equal(meta.address, TEST_ADDRESS);
    assert.equal(meta.kdf.name, 'scrypt');
    assert.equal(meta.kdf.N, 32768);
    assert.ok(storage.getItem(WALLET_VAULT_STORAGE_KEY));

    assert.equal(getSavedWalletMeta(storage).address, TEST_ADDRESS);

    const unlocked = await unlockSavedWallet('wallet password', { storage });
    assert.equal(unlocked.mnemonic, TEST_MNEMONIC);
    assert.equal(unlocked.wallet.address, TEST_ADDRESS);
    assert.equal(unlocked.migrated, false);

    clearSavedWallet(storage);
    assert.equal(storage.getItem(WALLET_VAULT_STORAGE_KEY), null);
});

test('stores an unlocked wallet in session-scoped encrypted storage', async () => {
    const storage = makeStorage();
    const keyStore = makeKeyStore();

    const meta = await createSessionWallet(TEST_MNEMONIC, {
        storage,
        keyStore,
        createdAt: '2026-04-30T00:00:00.000Z',
    });

    assert.equal(meta.address, TEST_ADDRESS);
    assert.ok(storage.getItem(SESSION_WALLET_STORAGE_KEY));

    const restored = await restoreSessionWallet({ storage, keyStore });
    assert.equal(restored.mnemonic, TEST_MNEMONIC);
    assert.equal(restored.wallet.address, TEST_ADDRESS);

    await clearSessionWallet({ storage, keyStore });
    assert.equal(storage.getItem(SESSION_WALLET_STORAGE_KEY), null);
    assert.equal(await restoreSessionWallet({ storage, keyStore }), null);
});

test('missing session records do not delete the shared session wallet key', async () => {
    const storage = makeStorage();
    const keyStore = makeKeyStore();

    await createSessionWallet(TEST_MNEMONIC, {
        storage,
        keyStore,
        createdAt: '2026-04-30T00:00:00.000Z',
    });
    const sessionRecord = storage.getItem(SESSION_WALLET_STORAGE_KEY);

    storage.removeItem(SESSION_WALLET_STORAGE_KEY);
    assert.equal(await restoreSessionWallet({ storage, keyStore }), null);

    storage.setItem(SESSION_WALLET_STORAGE_KEY, sessionRecord);
    const restored = await restoreSessionWallet({ storage, keyStore });
    assert.equal(restored.wallet.address, TEST_ADDRESS);
});

test('does not export unlocked wallet seeds across browser contexts', async () => {
    const sourceStorage = makeStorage();
    const sourceKeyStore = makeKeyStore();
    const targetStorage = makeStorage();
    const targetKeyStore = makeKeyStore();
    const BroadcastChannelImpl = makeBroadcastChannel();

    await createSessionWallet(TEST_MNEMONIC, {
        storage: sourceStorage,
        keyStore: sourceKeyStore,
        BroadcastChannelImpl,
        startResponder: false,
    });
    assert.equal(startSessionWalletResponder({
        storage: sourceStorage,
        keyStore: sourceKeyStore,
        BroadcastChannelImpl,
    }), false);

    try {
        const imported = await requestSessionWallet({
            storage: targetStorage,
            keyStore: targetKeyStore,
            BroadcastChannelImpl,
            timeoutMs: 100,
            startResponder: false,
        });

        assert.equal(imported, null);
        assert.equal(targetStorage.getItem(SESSION_WALLET_STORAGE_KEY), null);
    } finally {
        stopSessionWalletResponder();
    }
});

// ---------------------------------------------------------------------------
// Wave 1C: Wallet Drive Root v2 KDF, secp256k1 Isolation, Epoch Erasure,
// and Task Node Blob v2 Tests
// ---------------------------------------------------------------------------

test('Path A PQ root KDF is strictly isolated from secp256k1 (runtime + static source audit)', async () => {
    // 1. Runtime equivalence with raw BIP-39 seed + HKDF-SHA-512 (zero secp256k1 input)
    const expectedWrapKey = hkdfSha512({
        salt: utf8ToBytes(PQC_ACCOUNT_NAMESPACE),
        ikm: mnemonicToSeedSync(TEST_MNEMONIC),
        info: concatBytes(LP('pftdocs-pqc-v1:wallet-wrap-key'), LP(TEST_ADDRESS)),
        len: 32,
    });

    const derived1 = deriveAccountWrapKeyPathA({
        mnemonic: `  ${TEST_MNEMONIC.toUpperCase()}  `,
        walletAddress: TEST_ADDRESS,
    });
    assert.deepEqual(derived1.accountWrapKey, expectedWrapKey);
    assert.equal(derived1.rootStrength, 'full-256');
    assert.equal(derived1.path, 'A');

    // Independence from XRPL secp256k1 derivation: even with a synthetic address
    // unrelated to m/44'/144'/0'/0/0, Path A never derives or touches any secp256k1 key
    const syntheticAddress = 'rArbitraryNonSecpPathAddress111111111';
    const derivedSynthetic = deriveAccountWrapKeyPathA({
        mnemonic: TEST_MNEMONIC,
        walletAddress: syntheticAddress,
    });
    const expectedSynthetic = hkdfSha512({
        salt: utf8ToBytes(PQC_ACCOUNT_NAMESPACE),
        ikm: mnemonicToSeedSync(TEST_MNEMONIC),
        info: concatBytes(LP('pftdocs-pqc-v1:wallet-wrap-key'), LP(syntheticAddress)),
        len: 32,
    });
    assert.deepEqual(derivedSynthetic.accountWrapKey, expectedSynthetic);

    // Rejects 12-word mnemonic on Path A
    assert.throws(() => deriveAccountWrapKeyPathA({
        mnemonic: TEST_MNEMONIC_12,
        walletAddress: TEST_ADDRESS,
    }), /PATH_A_REQUIRES_24_WORD_MNEMONIC/);

    // 2. Static source audit: PQ KDF & root derivation functions contain ZERO secp256k1 coupling
    const walletCorePath = fileURLToPath(new URL('../../src/postfiat/wallet-core.mjs', import.meta.url));
    const source = await fs.readFile(walletCorePath, 'utf8');
    const pqcSectionStart = source.indexOf('export const deriveAccountWrapKeyPathA');
    const pqcSectionEnd = source.indexOf('export const isTaskNodeEncryptedBlobV1');
    assert.ok(pqcSectionStart > 0 && pqcSectionEnd > pqcSectionStart);
    const pqcKdfSource = source
        .slice(pqcSectionStart, pqcSectionEnd)
        .replace(/\/\*[\s\S]*?\*\//gu, '')
        .replace(/\/\/[^\n]*/gu, '');

    assert.doesNotMatch(pqcKdfSource, /\bsecp256k1\b/i);
    assert.doesNotMatch(pqcKdfSource, /\bWallet\.fromMnemonic\b/);
    assert.doesNotMatch(pqcKdfSource, /\bderiveXrplWalletFromMnemonic\b/);
    assert.doesNotMatch(pqcKdfSource, /\bderiveWalletFromMnemonic\b/);
    assert.doesNotMatch(pqcKdfSource, /\bkeypairs\b/);
    assert.doesNotMatch(pqcKdfSource, /\bprivateKey\b/);
});

test('supports legacy 12-word offline legacySalt hybrid combiner and Path B KDFs', async () => {
    // 1. Legacy 12-word with random 32-byte offline legacySalt
    const offlineSalt1 = randomBytes(32);
    const offlineSalt2 = randomBytes(32);
    const legacyOffline1 = await deriveAccountWrapKeyLegacy12({
        mnemonic: TEST_MNEMONIC_12,
        walletAddress: TEST_ADDRESS,
        legacySalt: offlineSalt1,
    });
    const legacyOffline1Again = await deriveAccountWrapKeyLegacy12({
        mnemonic: TEST_MNEMONIC_12,
        walletAddress: TEST_ADDRESS,
        legacySalt: offlineSalt1,
    });
    const legacyOffline2 = await deriveAccountWrapKeyLegacy12({
        mnemonic: TEST_MNEMONIC_12,
        walletAddress: TEST_ADDRESS,
        legacySalt: offlineSalt2,
    });
    assert.equal(legacyOffline1.accountWrapKey.length, 32);
    assert.equal(legacyOffline1.rootStrength, 'full-256');
    assert.deepEqual(legacyOffline1.accountWrapKey, legacyOffline1Again.accountWrapKey);
    assert.notDeepEqual(legacyOffline1.accountWrapKey, legacyOffline2.accountWrapKey);

    // 2. Legacy 12-word with deterministic offline salt + Drive Passphrase
    const detSalt = deriveLegacy12Salt(TEST_ADDRESS);
    assert.equal(detSalt.length, 32);
    const legacyPass = await deriveAccountWrapKeyLegacy12({
        mnemonic: TEST_MNEMONIC_12,
        walletAddress: TEST_ADDRESS,
        passphrase: 'correct-horse-battery-staple-ten-word-diceware',
    });
    assert.equal(legacyPass.rootStrength, 'passphrase-bounded');
    assert.deepEqual(legacyPass.legacySalt, detSalt);

    await assert.rejects(() => deriveAccountWrapKeyLegacy12({
        mnemonic: TEST_MNEMONIC_12,
        walletAddress: TEST_ADDRESS,
    }), /LEGACY_MNEMONIC_REQUIRES_SALT_OR_PASSPHRASE/);

    // 3. Path B: saltIndex + scrypt (N=32768, r=8, p=1) hybrid & PBKDF2-SHA-512 strict
    const saltIndex = derivePathBSaltIndex(TEST_ADDRESS);
    assert.equal(saltIndex.length, 64);
    assert.match(saltIndex, /^[A-Za-z0-9_-]{64}$/u);

    const passphraseSalt = randomBytes(32);
    const pathBHybrid = await deriveAccountWrapKeyPathB({
        passphrase: 'alpha bravo charlie delta echo foxtrot golf hotel india juliet',
        passphraseSalt,
        suiteId: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        walletAddress: TEST_ADDRESS,
    });
    assert.equal(pathBHybrid.accountWrapKey.length, 32);
    assert.equal(pathBHybrid.rootStrength, 'passphrase-bounded');
    assert.equal(pathBHybrid.saltIndex, saltIndex);
    assert.equal(pathBHybrid.saltRecordUrl, `/block/v2/salt/${saltIndex}`);

    const pathBStrict = await deriveAccountWrapKeyPathB({
        passphrase: 'alpha bravo charlie delta echo foxtrot golf hotel india juliet',
        passphraseSalt,
        suiteId: SUITE_IDS.PQC_STRICT_CNSA2_V1,
        walletAddress: TEST_ADDRESS,
        pbkdf2Iterations: 10000,
    });
    assert.equal(pathBStrict.accountWrapKey.length, 32);
    assert.notDeepEqual(pathBStrict.accountWrapKey, pathBHybrid.accountWrapKey);

    const pathBKeyfile = await deriveAccountWrapKeyPathB({
        passphrase: 'alpha bravo charlie delta echo foxtrot golf hotel india juliet',
        passphraseSalt,
        suiteId: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        walletAddress: TEST_ADDRESS,
        keyfile: randomBytes(32),
    });
    assert.equal(pathBKeyfile.rootStrength, 'full-256');
    assert.notDeepEqual(pathBKeyfile.accountWrapKey, pathBHybrid.accountWrapKey);
});

test('derives deterministic blockLocator, blockAuthBundle (0x05), Login Block v2, and driveRootSecret subkeys', () => {
    const { accountWrapKey } = deriveAccountWrapKeyPathA({
        mnemonic: TEST_MNEMONIC,
        walletAddress: TEST_ADDRESS,
    });

    const access1 = deriveLoginBlockAccess(accountWrapKey);
    const access2 = deriveLoginBlockAccess(accountWrapKey);
    assert.equal(access1.blockLocator.length, 43);
    assert.match(access1.blockLocator, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(access1.blockLocator, access2.blockLocator);
    assert.equal(access1.blockPath, `/block/v2/${access1.blockLocator.slice(0, 2)}/${access1.blockLocator}`);
    assert.equal(access1.blockAuthBundle.keyRole, KEY_ROLES.LOGIN_BLOCK_AUTH);
    assert.equal(access1.blockAuthBundle.bundleSuite, SUITE_IDS.PQC_HYBRID_CNSA2_V1);
    assert.equal(access1.blockAuthBundle.keyIdStr, access2.blockAuthBundle.keyIdStr);
    assert.equal(access1.blockAuthBundle.pkMlkem1024.length, 0);
    assert.equal(access1.blockAuthBundle.pkMldsa87.length, 2592);
    assert.equal(access1.blockAuthBundle.pkEd25519.length, 32);

    // Fresh-device login block v2 seal/open + rollback rejection
    const driveRootSecret = generateDriveRootSecret();
    const epoch1Seed = generateEpochKemSeed();
    const sealedV1 = sealLoginBlockV2({
        accountWrapKey,
        blockVersion: 1,
        payload: {
            driveRootSecret: pqcBytesToBase64(driveRootSecret),
            kemEpoch: 1,
            activeKemEpochs: [{ epoch: 1, seed: pqcBytesToBase64(epoch1Seed) }],
            driveChannel: 'chan-v2-test',
        },
    });
    const openedV1 = openLoginBlockV2({
        accountWrapKey,
        block: sealedV1,
        lastSeenBlockVersion: 0,
    });
    assert.equal(openedV1.blockVersion, 1);
    assert.equal(openedV1.payload.driveChannel, 'chan-v2-test');

    // Rollback detection fails closed with E_BLOCK_ROLLBACK
    assert.throws(
        () => openLoginBlockV2({ accountWrapKey, block: sealedV1, lastSeenBlockVersion: 2 }),
        (err) => err && err.code === 'E_BLOCK_ROLLBACK'
    );

    // driveRootSecret subkey expansion produces distinct 32-byte keys
    const subkeys = deriveDriveRootSubkeys({ driveRootSecret, walletAddress: TEST_ADDRESS });
    const keySet = new Set([
        pqcBytesToHex(subkeys.driveSymKey),
        pqcBytesToHex(subkeys.accountSigMldsa),
        pqcBytesToHex(subkeys.accountSigEd25519),
        pqcBytesToHex(subkeys.strictSigMldsa),
        pqcBytesToHex(subkeys.nostrSigRoot),
        pqcBytesToHex(subkeys.taskNodeSigRoot),
    ]);
    assert.equal(keySet.size, 6);

    // Path C (no walletAddress) omits wallet-specific Nostr/TaskNode roots
    const pathCSubkeys = deriveDriveRootSubkeys({ driveRootSecret });
    assert.equal(pathCSubkeys.nostrSigRoot, null);
    assert.equal(pathCSubkeys.taskNodeSigRoot, null);
});

test('erasing epochKemSeed_1 permanently destroys epoch-1 decryption while epoch-2 and driveRootSecret remain intact', () => {
    const driveRootSecret = generateDriveRootSecret();
    const rootSubkeys = deriveDriveRootSubkeys({ driveRootSecret, walletAddress: TEST_ADDRESS });

    // Sender (Bob) Task Node keys
    const bobRoot = deriveDriveRootSubkeys({
        driveRootSecret: generateDriveRootSecret(),
        walletAddress: TEST_ADDRESS_BOB,
    });
    const bobKem = deriveEpochKemSubkeys({
        epochKemSeed: generateEpochKemSeed(),
        epoch: 1,
        walletAddress: TEST_ADDRESS_BOB,
    });
    const bobTn = deriveTaskNodeKeyBundle({
        taskNodeSigRoot: bobRoot.taskNodeSigRoot,
        taskNodeKemRoot: bobKem.taskNodeKemRoot,
        epoch: 1,
    });

    // Day 0: create epoch 1
    const day0 = Date.parse('2026-01-01T00:00:00.000Z');
    const state1 = createKemEpochState({ epoch: 1, now: day0 });
    const seed1Ref = state1.activeKemEpochs[0].seed;
    const epoch1Kem = deriveEpochKemSubkeys({
        epochKemSeed: seed1Ref,
        epoch: 1,
        walletAddress: TEST_ADDRESS,
    });
    const aliceTnE1 = deriveTaskNodeKeyBundle({
        taskNodeSigRoot: rootSubkeys.taskNodeSigRoot,
        taskNodeKemRoot: epoch1Kem.taskNodeKemRoot,
        epoch: 1,
    });
    const aliceAcctE1 = deriveAccountIdentityBundle({
        driveRootSubkeys: rootSubkeys,
        epochKemSubkeys: epoch1Kem,
    });

    // Encrypt epoch-1 Task Node blob to Alice (epoch 1)
    const blobEpoch1 = encryptTaskNodeBlobV2({
        plaintext: 'Epoch 1 confidential task payload',
        senderBundle: bobTn.publicKeyBundle,
        senderSkMldsa87: bobTn.sig.mldsa87.secretKey,
        senderSkEd25519: bobTn.sig.ed25519.secretKey,
        recipientBundles: [aliceTnE1.publicKeyBundle],
    });

    // Before 90 days rotation is not due; at 90 days rotation IS due
    const day89 = day0 + 89 * 24 * 60 * 60 * 1000;
    const day90 = day0 + 90 * 24 * 60 * 60 * 1000;
    assert.equal(isKemEpochRotationDue(state1, { now: day89 }), false);
    assert.equal(isKemEpochRotationDue(state1, { now: day90 }), true);

    // Rotate to epoch 2 at day 90 (independent CSPRNG seed, 30-day grace for epoch 1)
    const state2 = rotateKemEpoch(state1, { now: day90 });
    assert.equal(state2.kemEpoch, 2);
    assert.equal(state2.activeKemEpochs.length, 2);
    const epoch2Entry = state2.activeKemEpochs.find((e) => e.epoch === 2);
    const epoch1Entry = state2.activeKemEpochs.find((e) => e.epoch === 1);
    assert.ok(epoch2Entry && epoch1Entry && epoch1Entry.expiresAt);
    assert.notDeepEqual(epoch2Entry.seed, seed1Ref);

    const epoch2Kem = deriveEpochKemSubkeys({
        epochKemSeed: epoch2Entry.seed,
        epoch: 2,
        walletAddress: TEST_ADDRESS,
    });
    const aliceTnE2 = deriveTaskNodeKeyBundle({
        taskNodeSigRoot: rootSubkeys.taskNodeSigRoot,
        taskNodeKemRoot: epoch2Kem.taskNodeKemRoot,
        epoch: 2,
    });
    const aliceAcctE2 = deriveAccountIdentityBundle({
        driveRootSubkeys: rootSubkeys,
        epochKemSubkeys: epoch2Kem,
    });

    // Long-term ML-DSA-87 signing key stays identical across KEM epoch rotation
    assert.deepEqual(aliceTnE1.sig.mldsa87.publicKey, aliceTnE2.sig.mldsa87.publicKey);
    assert.deepEqual(aliceAcctE1.sig.mldsa87.publicKey, aliceAcctE2.sig.mldsa87.publicKey);
    assert.notDeepEqual(aliceTnE1.kem.mlkem1024.publicKey, aliceTnE2.kem.mlkem1024.publicKey);

    // Rotation certificate signed by unchanged long-term signing key verifies
    const rotationSig = signKeyRotationCertificate({
        oldKeyId: aliceTnE1.keyId,
        newKeyId: aliceTnE2.keyId,
        kemEpoch: 2,
        signerBundle: aliceTnE1.publicKeyBundle,
        skMldsa87: aliceTnE1.sig.mldsa87.secretKey,
        skEd25519: aliceTnE1.sig.ed25519.secretKey,
    });
    assert.equal(verifyKeyRotationCertificate({
        oldKeyId: aliceTnE1.keyId,
        newKeyId: aliceTnE2.keyId,
        kemEpoch: 2,
        signature: rotationSig,
        signerBundle: aliceTnE1.publicKeyBundle,
    }), true);

    // Encrypt epoch-2 Task Node blob to Alice (epoch 2)
    const blobEpoch2 = encryptTaskNodeBlobV2({
        plaintext: 'Epoch 2 confidential task payload',
        senderBundle: bobTn.publicKeyBundle,
        senderSkMldsa87: bobTn.sig.mldsa87.secretKey,
        senderSkEd25519: bobTn.sig.ed25519.secretKey,
        recipientBundles: [aliceTnE2.publicKeyBundle],
    });

    // Day 105 (mid grace window): epoch 1 is NOT pruned yet and both epochs decrypt
    const day105 = day90 + 15 * 24 * 60 * 60 * 1000;
    const midGrace = pruneExpiredKemEpochs(state2, { now: day105 });
    assert.deepEqual(midGrace.prunedEpochs, []);
    assert.equal(midGrace.state.activeKemEpochs.length, 2);
    assert.equal(
        decryptTaskNodeBlobV2({
            blob: blobEpoch1,
            recipientBundle: aliceTnE1.publicKeyBundle,
            recipientSkMlkem1024: aliceTnE1.kem.mlkem1024.secretKey,
            recipientSkX25519: aliceTnE1.kem.x25519.secretKey,
            senderBundle: bobTn.publicKeyBundle,
        }).plaintext,
        'Epoch 1 confidential task payload'
    );

    // Day 121 (after 30-day grace window): epoch 1 is pruned and zeroized
    const day121 = day90 + 31 * 24 * 60 * 60 * 1000;
    const pruned = pruneExpiredKemEpochs(state2, { now: day121, zeroize: true });
    assert.deepEqual(pruned.prunedEpochs, [1]);
    assert.equal(pruned.state.activeKemEpochs.length, 1);
    assert.equal(pruned.state.activeKemEpochs[0].epoch, 2);
    assert.equal(seed1Ref.every((byte) => byte === 0), true);

    // Attempting to regenerate epoch-1 keys from the zeroized seed or epoch-2 seed fails
    const fakeE1FromZero = deriveTaskNodeKeyBundle({
        taskNodeSigRoot: rootSubkeys.taskNodeSigRoot,
        taskNodeKemRoot: deriveEpochKemSubkeys({
            epochKemSeed: seed1Ref,
            epoch: 1,
            walletAddress: TEST_ADDRESS,
        }).taskNodeKemRoot,
        epoch: 1,
    });
    assert.notEqual(fakeE1FromZero.keyId, aliceTnE1.keyId);
    assert.throws(
        () => decryptTaskNodeBlobV2({
            blob: blobEpoch1,
            recipientBundle: aliceTnE1.publicKeyBundle,
            recipientSkMlkem1024: fakeE1FromZero.kem.mlkem1024.secretKey,
            recipientSkX25519: fakeE1FromZero.kem.x25519.secretKey,
            senderBundle: bobTn.publicKeyBundle,
        }),
        (err) => err && err.code === 'E_DECRYPT_FAILED'
    );
    assert.throws(
        () => decryptTaskNodeBlobV2({
            blob: blobEpoch1,
            recipientBundle: aliceTnE2.publicKeyBundle,
            recipientSkMlkem1024: aliceTnE2.kem.mlkem1024.secretKey,
            recipientSkX25519: aliceTnE2.kem.x25519.secretKey,
            senderBundle: bobTn.publicKeyBundle,
        }),
        (err) => err && err.code === 'NO_KEY_SHARD'
    );

    // Epoch 2 AND driveRootSecret remain completely intact
    assert.equal(
        decryptTaskNodeBlobV2({
            blob: blobEpoch2,
            recipientBundle: aliceTnE2.publicKeyBundle,
            recipientSkMlkem1024: aliceTnE2.kem.mlkem1024.secretKey,
            recipientSkX25519: aliceTnE2.kem.x25519.secretKey,
            senderBundle: bobTn.publicKeyBundle,
        }).plaintext,
        'Epoch 2 confidential task payload'
    );
    const rootSubkeysAfter = deriveDriveRootSubkeys({ driveRootSecret, walletAddress: TEST_ADDRESS });
    assert.deepEqual(rootSubkeysAfter.driveSymKey, rootSubkeys.driveSymKey);
    assert.deepEqual(rootSubkeysAfter.taskNodeSigRoot, rootSubkeys.taskNodeSigRoot);

    // Explicit eraseKemEpoch works on demand
    const erased = eraseKemEpoch(pruned.state, 2, { zeroize: true });
    assert.equal(erased.erased, true);
    assert.equal(erased.state.activeKemEpochs.length, 0);
});

test('Task Node Blob v2 round-trip (hybrid 0x01 single/multi-recipient & strict 0x02) + unified v1/v2 dispatch', async () => {
    const makeActor = (address, bundleSuite = SUITE_IDS.PQC_HYBRID_CNSA2_V1) => {
        const root = deriveDriveRootSubkeys({
            driveRootSecret: generateDriveRootSecret(),
            walletAddress: address,
        });
        const kem = deriveEpochKemSubkeys({
            epochKemSeed: generateEpochKemSeed(),
            epoch: 1,
            walletAddress: address,
        });
        return deriveTaskNodeKeyBundle({
            taskNodeSigRoot: root.taskNodeSigRoot,
            taskNodeKemRoot: kem.taskNodeKemRoot,
            epoch: 1,
            bundleSuite,
        });
    };

    const alice = makeActor(TEST_ADDRESS, SUITE_IDS.PQC_HYBRID_CNSA2_V1);
    const bob = makeActor(TEST_ADDRESS_BOB, SUITE_IDS.PQC_HYBRID_CNSA2_V1);
    const carol = makeActor(TEST_ADDRESS_MALLORY, SUITE_IDS.PQC_HYBRID_CNSA2_V1);

    // Multi-recipient hybrid 0x01 round-trip
    const payloadJson = JSON.stringify({ task_id: 'task-pqc-42', phase: 'submission', score: 100 });
    const multiBlob = encryptTaskNodeBlobV2({
        plaintext: payloadJson,
        senderBundle: alice.publicKeyBundle,
        senderSkMldsa87: alice.sig.mldsa87.secretKey,
        senderSkEd25519: alice.sig.ed25519.secretKey,
        recipientBundles: [carol.publicKeyBundle, bob.publicKeyBundle],
    });

    assert.equal(multiBlob.version, 2);
    assert.equal(multiBlob.envelope_suite, 'PQC_HYBRID_CNSA2_V1');
    assert.equal(multiBlob.enc, TASKNODE_ENC_SUITE_V2_HYBRID);
    assert.equal(multiBlob.sender_key_id, alice.keyId);
    assert.match(multiBlob.ciphertext_hash_sha384, /^[0-9a-f]{96}$/u);
    assert.equal(multiBlob.recipients.length, 2);
    assert.ok(multiBlob.recipients[0].recipient_key_id < multiBlob.recipients[1].recipient_key_id);
    assert.ok(typeof multiBlob.recipients[0].kem_ephemeral_x25519 === 'string');
    assert.equal(isTaskNodeEncryptedBlobV2(multiBlob), true);
    assert.equal(isTaskNodeEncryptedBlobV1(multiBlob), false);
    assert.equal(isTaskNodeEncryptedBlob(multiBlob), true);
    assert.equal(typeof serializeTaskNodeBlobV2(multiBlob), 'string');

    // Both Bob and Carol decrypt via unified decryptTaskNodePayload
    const bobPlain = await decryptTaskNodePayload({
        blob: multiBlob,
        recipientBundle: bob.publicKeyBundle,
        recipientSkMlkem1024: bob.kem.mlkem1024.secretKey,
        recipientSkX25519: bob.kem.x25519.secretKey,
        resolveSenderBundle: (keyId) => (keyId === alice.keyId ? alice.publicKeyBundle : null),
    });
    const carolPlain = await decryptTaskNodePayload({
        blob: multiBlob,
        recipientBundle: carol.publicKeyBundle,
        recipientSkMlkem1024: carol.kem.mlkem1024.secretKey,
        recipientSkX25519: carol.kem.x25519.secretKey,
        senderBundle: alice.publicKeyBundle,
    });
    assert.equal(bobPlain, payloadJson);
    assert.equal(carolPlain, payloadJson);

    // Non-recipient fails with NO_KEY_SHARD
    assert.throws(() => decryptTaskNodeBlobV2({
        blob: multiBlob,
        recipientBundle: alice.publicKeyBundle,
        recipientSkMlkem1024: alice.kem.mlkem1024.secretKey,
        recipientSkX25519: alice.kem.x25519.secretKey,
        senderBundle: alice.publicKeyBundle,
    }), (err) => err && err.code === 'NO_KEY_SHARD');

    // Strict 0x02 single-recipient round-trip (omits kem_ephemeral_x25519)
    const aliceStrict = makeActor(TEST_ADDRESS, SUITE_IDS.PQC_STRICT_CNSA2_V1);
    const bobStrict = makeActor(TEST_ADDRESS_BOB, SUITE_IDS.PQC_STRICT_CNSA2_V1);

    const strictBlob = encryptTaskNodeBlobV2({
        plaintext: 'Strict CNSA 2.0 Task Node secret',
        senderBundle: aliceStrict.publicKeyBundle,
        senderSkMldsa87: aliceStrict.sig.mldsa87.secretKey,
        recipientBundles: [bobStrict.publicKeyBundle],
    });
    assert.equal(strictBlob.version, 2);
    assert.equal(strictBlob.envelope_suite, 'PQC_STRICT_CNSA2_V1');
    assert.equal(strictBlob.enc, TASKNODE_ENC_SUITE_V2_STRICT);
    assert.equal('kem_ephemeral_x25519' in strictBlob.recipients[0], false);

    const strictDecrypted = await decryptTaskNodePayload({
        blob: strictBlob,
        recipientBundle: bobStrict.publicKeyBundle,
        recipientSkMlkem1024: bobStrict.kem.mlkem1024.secretKey,
        senderBundle: aliceStrict.publicKeyBundle,
    });
    assert.equal(strictDecrypted, 'Strict CNSA 2.0 Task Node secret');

    // Anti-downgrade: hybrid 0x01 sender cannot seal to strict 0x02 recipient
    assert.throws(() => encryptTaskNodeBlobV2({
        plaintext: 'downgrade attempt',
        senderBundle: alice.publicKeyBundle,
        senderSkMldsa87: alice.sig.mldsa87.secretKey,
        senderSkEd25519: alice.sig.ed25519.secretKey,
        recipientBundles: [bobStrict.publicKeyBundle],
    }), (err) => err && err.code === 'E_SUITE_NOT_ALLOWED');

    // Legacy v1 read-only decrypt regression still works via unified decryptTaskNodePayload
    const legacyKeypair = await deriveTaskNodeX25519KeypairFromMnemonic(TEST_MNEMONIC);
    const legacyPub = await encodeTaskNodePublicKey(legacyKeypair.publicKey);
    const legacyBlob = await encryptTaskNodePayloadForTests({
        plaintext: 'Legacy v1 Task Node payload',
        recipientPublicKeys: [legacyPub],
    });
    assert.equal(isTaskNodeEncryptedBlobV1(legacyBlob), true);
    assert.equal(
        await decryptTaskNodePayload({ blob: legacyBlob, mnemonic: TEST_MNEMONIC }),
        'Legacy v1 Task Node payload'
    );
});

test('Task Node Blob v2 fails closed on sender_sig stripping + re-signing (wrap AAD & frame extraContext)', () => {
    const makeActor = (address) => {
        const root = deriveDriveRootSubkeys({
            driveRootSecret: generateDriveRootSecret(),
            walletAddress: address,
        });
        const kem = deriveEpochKemSubkeys({
            epochKemSeed: generateEpochKemSeed(),
            epoch: 1,
            walletAddress: address,
        });
        return deriveTaskNodeKeyBundle({
            taskNodeSigRoot: root.taskNodeSigRoot,
            taskNodeKemRoot: kem.taskNodeKemRoot,
            epoch: 1,
            bundleSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        });
    };

    const alice = makeActor(TEST_ADDRESS);
    const bob = makeActor(TEST_ADDRESS_BOB);
    const mallory = makeActor(TEST_ADDRESS_MALLORY);

    // Honest sender Alice seals blob to Bob with explicit fileKey so we can test BOTH AAD layers
    const knownFileKey = randomBytes(32);
    const honestBlob = encryptTaskNodeBlobV2({
        plaintext: 'Authenticated Task Node evidence from Alice',
        senderBundle: alice.publicKeyBundle,
        senderSkMldsa87: alice.sig.mldsa87.secretKey,
        senderSkEd25519: alice.sig.ed25519.secretKey,
        recipientBundles: [bob.publicKeyBundle],
        fileKey: knownFileKey,
    });

    // Attack 1: Mallory strips Alice's sender_sig, swaps sender_key_id -> mallory.keyId,
    // and produces a cryptographically VALID sender_sig under Mallory's own signing key
    const canonicalRecipients = encodeTaskNodeCanonicalRecipientsList(
        honestBlob.recipients,
        SUITE_IDS.PQC_HYBRID_CNSA2_V1
    );
    const forgedSigMessage = concatBytes(
        u8(0x02),
        u8(SUITE_IDS.PQC_HYBRID_CNSA2_V1),
        u8(mallory.publicKeyBundle.bundleSuite),
        LP(honestBlob.ciphertext_hash_sha384),
        LP(mallory.keyId),
        LP(canonicalRecipients)
    );
    const mallorySig = signBundleDetached({
        signerBundle: mallory.publicKeyBundle,
        skMldsa87: mallory.sig.mldsa87.secretKey,
        skEd25519: mallory.sig.ed25519.secretKey,
        message: forgedSigMessage,
        ctx: PQC_CTX_TASKNODE_BLOB,
    });
    const strippedAndResignedBlob = {
        ...honestBlob,
        sender_key_id: mallory.keyId,
        sender_sig: pqcBytesToBase64(mallorySig),
    };

    // Bob's recipient key-wrap AAD binds Alice's sender_key_id -> MUST fail closed with E_DECRYPT_FAILED
    assert.throws(
        () => decryptTaskNodeBlobV2({
            blob: strippedAndResignedBlob,
            recipientBundle: bob.publicKeyBundle,
            recipientSkMlkem1024: bob.kem.mlkem1024.secretKey,
            recipientSkX25519: bob.kem.x25519.secretKey,
            senderBundle: mallory.publicKeyBundle,
        }),
        (err) => err && err.code === 'E_DECRYPT_FAILED'
    );

    // Attack 2: Even if Mallory re-wraps knownFileKey for Bob with mallory.keyId in wrap AAD
    // and re-signs, aead_frame extraContext STILL binds Alice's sender_key_id -> MUST fail closed!
    const reKem = hybridKemEncaps({
        recipientBundle: bob.publicKeyBundle,
        envelopeSuite: SUITE_IDS.PQC_HYBRID_CNSA2_V1,
        contextLabel: `tasknode-filekey-wrap:${bob.keyId}`,
    });
    const reWrapAad = concatBytes(
        u8(SUITE_IDS.PQC_HYBRID_CNSA2_V1),
        LP(bob.keyId),
        LP(mallory.keyId),
        LP(honestBlob.ciphertext_hash_sha384)
    );
    const reWrappedKey = aes256GcmEncrypt({
        key: reKem.encKey,
        nonce: reKem.encNonce,
        plaintext: knownFileKey,
        aad: reWrapAad,
    });
    const reWrappedRecipients = [{
        recipient_key_id: bob.keyId,
        kem_ct_mlkem1024: pqcBytesToBase64(reKem.ctPq),
        kem_ephemeral_x25519: pqcBytesToBase64(reKem.ephPk),
        wrapped_file_key: pqcBytesToBase64(reWrappedKey),
    }];
    const reCanonRecipients = encodeTaskNodeCanonicalRecipientsList(
        reWrappedRecipients,
        SUITE_IDS.PQC_HYBRID_CNSA2_V1
    );
    const reForgedSigMessage = concatBytes(
        u8(0x02),
        u8(SUITE_IDS.PQC_HYBRID_CNSA2_V1),
        u8(mallory.publicKeyBundle.bundleSuite),
        LP(honestBlob.ciphertext_hash_sha384),
        LP(mallory.keyId),
        LP(reCanonRecipients)
    );
    const reMallorySig = signBundleDetached({
        signerBundle: mallory.publicKeyBundle,
        skMldsa87: mallory.sig.mldsa87.secretKey,
        skEd25519: mallory.sig.ed25519.secretKey,
        message: reForgedSigMessage,
        ctx: PQC_CTX_TASKNODE_BLOB,
    });
    const reWrappedAttackBlob = {
        ...honestBlob,
        sender_key_id: mallory.keyId,
        sender_sig: pqcBytesToBase64(reMallorySig),
        recipients: reWrappedRecipients,
    };

    assert.throws(
        () => decryptTaskNodeBlobV2({
            blob: reWrappedAttackBlob,
            recipientBundle: bob.publicKeyBundle,
            recipientSkMlkem1024: bob.kem.mlkem1024.secretKey,
            recipientSkX25519: bob.kem.x25519.secretKey,
            senderBundle: mallory.publicKeyBundle,
        }),
        (err) => err && err.code === 'E_DECRYPT_FAILED'
    );

    // Attack 3: Tampering with ciphertext_hash_sha384 fails closed
    const tamperedHashBlob = {
        ...honestBlob,
        ciphertext_hash_sha384: pqcBytesToHex(sha384(utf8ToBytes('tampered'))),
    };
    assert.throws(
        () => decryptTaskNodeBlobV2({
            blob: tamperedHashBlob,
            recipientBundle: bob.publicKeyBundle,
            recipientSkMlkem1024: bob.kem.mlkem1024.secretKey,
            recipientSkX25519: bob.kem.x25519.secretKey,
            senderBundle: alice.publicKeyBundle,
        }),
        (err) => err && err.code === 'E_DECRYPT_FAILED'
    );

    // Silence unused import lint check if FRAME_TYPES is referenced for assertion
    assert.equal(FRAME_TYPES.TASKNODE_BLOB, 0x06);
});
