// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
    EPOCH_PROVENANCE_STATES as WORKER_PROVENANCE_STATES,
    SHARED_PQ_UI_NOTICE as WORKER_SHARED_PQ_NOTICE,
} from '../../src/common/pqc-mailbox-drive.mjs';
import * as PqcPadCrypto from '../../src/common/pqc-pad-crypto.mjs';
import { bytesToHex, randomBytes } from '../../src/common/pqc-provider.mjs';
import {
    PQC_KEM_EPOCH_GRACE_DAYS,
    PQC_KEM_EPOCH_ROTATION_DAYS,
    createKemEpochState,
} from '../../src/postfiat/wallet-core.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

const PqcMigration = require('../../www/app/postfiat/pqc-migration.js');
const Hash = require('../../src/common/common-hash.js');
const ChainpadCrypto = require('../../www/components/chainpad-crypto/crypto.js');

ChainpadCrypto.setPqcRuntime(PqcPadCrypto);
Hash.setPqcRuntime(PqcPadCrypto);

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function loadAmdModule(relativePath, depsResolver) {
    const fullPath = path.join(repoRoot, relativePath);
    const source = fs.readFileSync(fullPath, 'utf8');
    let exported = null;
    let capturedDeps = null;
    const fakeWindow = {
        location: { origin: 'https://docs.postfiat.test' },
        cryptpadStore: { get: () => {}, put: () => {} },
    };
    const context = {
        window: fakeWindow,
        self: fakeWindow,
        globalThis: fakeWindow,
        console,
        setTimeout,
        clearTimeout,
        define: (deps, factory) => {
            if (typeof deps === 'function') {
                capturedDeps = [];
                exported = deps();
                return;
            }
            capturedDeps = Array.from(deps);
            const resolved = depsResolver ? capturedDeps.map((dep) => depsResolver(dep)) : [];
            exported = factory(...resolved);
        },
    };
    context.define.amd = true;
    vm.createContext(context);
    vm.runInContext(source, context, { filename: fullPath });
    return { exported, deps: capturedDeps, window: fakeWindow };
}

// ---------------------------------------------------------------------------
// 1. §1.3.1 epochProvenance Status Badges & Onward-Sharing Disclaimers
// ---------------------------------------------------------------------------

test('§1.3.1 getEpochProvenanceBadge returns structured metadata for all 5 exact states', () => {
    assert.deepEqual(PqcMigration.EPOCH_PROVENANCE_STATES, WORKER_PROVENANCE_STATES);
    assert.equal(PqcMigration.SHARED_PQ_UI_NOTICE, WORKER_SHARED_PQ_NOTICE);

    const expected = [
        { state: 'local-only', tone: 'success', labelMatch: /Local only/i, requiresUpgrade: false },
        { state: 'shared-pq', tone: 'info', labelMatch: /Shared PQ/i, requiresUpgrade: false },
        { state: 'passphrase-bounded', tone: 'warning', labelMatch: /Passphrase-bounded/i, requiresUpgrade: false },
        { state: 'not-protected', tone: 'danger', labelMatch: /Not quantum-protected/i, requiresUpgrade: true },
        { state: 'unknown', tone: 'neutral', labelMatch: /Unverified/i, requiresUpgrade: false },
    ];

    for (const item of expected) {
        const badge = PqcMigration.getEpochProvenanceBadge(item.state);
        assert.equal(badge.state, item.state);
        assert.equal(badge.tone, item.tone);
        assert.match(badge.label, item.labelMatch);
        assert.ok(typeof badge.shortText === 'string' && badge.shortText.length > 0);
        assert.ok(typeof badge.tooltip === 'string' && badge.tooltip.length > 10);
        assert.equal(badge.requiresUpgrade, item.requiresUpgrade);

        // Object form ({ status }) resolves identically
        const fromRecord = PqcMigration.getEpochProvenanceBadge({ status: item.state });
        assert.deepEqual(fromRecord, badge);
    }

    // shared-pq MUST include the explicit onward-sharing disclaimer
    const sharedBadge = PqcMigration.getEpochProvenanceBadge('shared-pq');
    assert.ok(sharedBadge.disclaimer.includes(WORKER_SHARED_PQ_NOTICE));
    assert.match(sharedBadge.disclaimer, /copy or forward/i);
    assert.ok(sharedBadge.tooltip.includes(WORKER_SHARED_PQ_NOTICE));

    // Unrecognized values fall back safely to 'unknown'
    assert.equal(PqcMigration.getEpochProvenanceBadge('bogus-state').state, 'unknown');
    assert.equal(PqcMigration.getEpochProvenanceBadge(null).state, 'unknown');
});

test('isUpgradeableLegacyDoc and getClassicalShareWarning distinguish legacy /2/ from /4h/ docs', () => {
    const legacyV2 = {
        id: '1',
        title: 'Legacy V2',
        href: '/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/',
        urlVersion: '2',
        epochProvenance: 'not-protected',
    };
    const legacyV1 = {
        id: '2',
        title: 'Legacy V1',
        href: '/pad/#/1/edit/3Ujt4F2Sjnjbis6CoYWpoQ/usn4+9CqVja8Q7RZOGTfRgqI/',
    };
    const downgraded4h = {
        id: '3',
        title: 'Downgraded 4h',
        href: '/pad/#/4h/pad/edit/VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU/',
        epochProvenance: 'not-protected',
    };
    const fresh4h = {
        id: '4',
        title: 'Fresh 4h',
        href: '/pad/#/4h/pad/edit/VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU/',
        urlVersion: '4h',
        epochProvenance: 'local-only',
    };

    assert.equal(PqcMigration.isUpgradeableLegacyDoc(legacyV2), true);
    assert.equal(PqcMigration.isUpgradeableLegacyDoc(legacyV1), true);
    assert.equal(PqcMigration.isUpgradeableLegacyDoc(downgraded4h), true);
    assert.equal(PqcMigration.isUpgradeableLegacyDoc(fresh4h), false);
    assert.equal(PqcMigration.isUpgradeableLegacyDoc(null), false);

    const warn4h = PqcMigration.getClassicalShareWarning(fresh4h);
    assert.equal(warn4h.isPqcUrl, true);
    assert.equal(warn4h.willDowngradeEpoch, true);
    assert.match(warn4h.message, /not-protected/i);

    const warnV2 = PqcMigration.getClassicalShareWarning(legacyV2);
    assert.equal(warnV2.isPqcUrl, false);
    assert.equal(warnV2.willDowngradeEpoch, false);
});

// ---------------------------------------------------------------------------
// 2. §5.4 / §7.4 Encrypted /2/ Tombstones & E_TOMBSTONE_KEY_LEAK Enforcement
// ---------------------------------------------------------------------------

test('§5.4 buildEncryptedV2Tombstone and parseUpgradeTombstone round-trip cleanly', () => {
    assert.equal(PqcMigration.PFTDOCS_UPGRADE_TOMBSTONE_TYPE, 'PFTDOCS_UPGRADE_TOMBSTONE');
    assert.equal(PqcMigration.TOMBSTONE_SCHEMA_VERSION, 1);

    const validKeyId = 'RrrI0zpiE2a9YloECab89WS79zju5pqQksQ0sBgX4xO6FMGGc8FV1dDIT5xaniR_';
    const tombstone = PqcMigration.buildEncryptedV2Tombstone({
        oldHref: 'https://docs.postfiat.test/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/',
        upgradedAt: '2026-12-02T22:00:00.000Z',
        newDocTitle: 'Q4 Treasury Memo',
        newSuite: 'PQC_HYBRID_CNSA2_V1',
        deliveryChannel: 'pq-inbox',
        senderKeyId: validKeyId,
        note: 'Moved to post-quantum channel. Check your PQ inbox.',
    });

    assert.equal(tombstone.type, 'PFTDOCS_UPGRADE_TOMBSTONE');
    assert.equal(tombstone.version, 1);
    assert.equal(tombstone.newSuite, 'PQC_HYBRID_CNSA2_V1');
    assert.equal(tombstone.senderKeyId, validKeyId);
    // Old edit key is stripped from oldDocRef
    assert.equal(tombstone.oldDocRef.includes('u5ACvxAYmhvG0FtrNn9FJQcf'), false);

    const json = JSON.stringify(tombstone);
    const parsedFromString = PqcMigration.parseUpgradeTombstone(json);
    assert.ok(parsedFromString);
    assert.equal(parsedFromString.isTombstone, true);
    assert.equal(parsedFromString.newDocTitle, 'Q4 Treasury Memo');
    assert.match(parsedFromString.bannerMessage, /\/4h\//);

    // Unwraps pad content wrapper too
    const parsedWrapped = PqcMigration.parseUpgradeTombstone({ content: json });
    assert.ok(parsedWrapped);
    assert.equal(parsedWrapped.type, 'PFTDOCS_UPGRADE_TOMBSTONE');

    // Non-tombstone content returns null
    assert.equal(PqcMigration.parseUpgradeTombstone('regular markdown document'), null);
    assert.equal(PqcMigration.parseUpgradeTombstone(JSON.stringify({ type: 'OTHER', version: 1 })), null);
});

test('§5.4 SECURITY NEGATIVE: buildEncryptedV2Tombstone rejects /4h/, /4s/, 43-char keys, and forbiddenSecrets with E_TOMBSTONE_KEY_LEAK', () => {
    const fakeEditKey43 = 'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU';
    const fakeViewKey43 = 'Tg2wKGPeZCxlE2E9V5oM17EJBTu_BNK7frGL5stwU-s';
    const rawSeedBytes = new Uint8Array(32).fill(0x5a);
    const rawSeedHex = bytesToHex(rawSeedBytes);

    // 1. /4h/ URL in note
    assert.throws(
        () => PqcMigration.buildEncryptedV2Tombstone({
            oldHref: '/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/',
            note: 'Open /pad/#/4h/pad/edit/' + fakeEditKey43 + '/',
        }),
        (err) => err && err.code === 'E_TOMBSTONE_KEY_LEAK'
    );

    // 2. /4s/ URL in oldHref
    assert.throws(
        () => PqcMigration.buildEncryptedV2Tombstone({
            oldHref: '/pad/#/4s/pad/edit/short/',
            note: 'Moved.',
        }),
        (err) => err && err.code === 'E_TOMBSTONE_KEY_LEAK'
    );

    // 3. URL-encoded %2F4h%2F in note
    assert.throws(
        () => PqcMigration.buildEncryptedV2Tombstone({
            oldHref: '/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/',
            note: 'Redirect %2F4h%2Fpad%2Fedit',
        }),
        (err) => err && err.code === 'E_TOMBSTONE_KEY_LEAK'
    );

    // 4. Bare 43-char base64url key in newDocTitle (without /4h/ prefix!)
    assert.throws(
        () => PqcMigration.buildEncryptedV2Tombstone({
            oldHref: '/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/',
            newDocTitle: 'Doc ' + fakeViewKey43,
        }),
        (err) => err && err.code === 'E_TOMBSTONE_KEY_LEAK'
    );

    // 5. Raw 64-char hex seed in note
    assert.throws(
        () => PqcMigration.buildEncryptedV2Tombstone({
            oldHref: '/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/',
            note: 'Backup seed: ' + rawSeedHex,
        }),
        (err) => err && err.code === 'E_TOMBSTONE_KEY_LEAK'
    );

    // 6. Explicit forbiddenSecrets substring (both string and Uint8Array)
    assert.throws(
        () => PqcMigration.buildEncryptedV2Tombstone({
            oldHref: '/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/',
            note: 'Custom marker secret-channel-token-998877',
            forbiddenSecrets: ['secret-channel-token-998877'],
        }),
        (err) => err && err.code === 'E_TOMBSTONE_KEY_LEAK'
    );

    assert.throws(
        () => PqcMigration.buildEncryptedV2Tombstone({
            oldHref: '/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/',
            senderKeyId: rawSeedHex.toUpperCase(),
            forbiddenSecrets: [rawSeedBytes],
        }),
        (err) => err && err.code === 'E_TOMBSTONE_KEY_LEAK'
    );
});

// ---------------------------------------------------------------------------
// 3. §5.4 End-to-End executeDocumentUpgradeTo4h with Real /4h/ Seed Creation
// ---------------------------------------------------------------------------

test('§5.4 executeDocumentUpgradeTo4h creates real /4h/ seed, exports local history, writes zero-leak /2/ tombstone, and delivers ONLY to pinned PQ contacts', async () => {
    const legacyDoc = {
        id: 'legacy-42',
        title: 'Board Strategy',
        type: 'pad',
        href: 'https://docs.postfiat.test/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/',
        urlVersion: '2',
        epochProvenance: 'not-protected',
    };
    const latestCheckpoint = '# Board Strategy\nLatest approved checkpoint content.';

    const pinnedAlice = {
        id: 'rAlicePinned1111111111111111111111',
        walletAddress: 'rAlicePinned1111111111111111111111',
        publicKeyHex: 'a'.repeat(64),
        pinnedPqKeyId: 'RrrI0zpiE2a9YloECab89WS79zju5pqQksQ0sBgX4xO6FMGGc8FV1dDIT5xaniR_',
        pinnedBundle: 'AAAA_MOCK_BUNDLE',
        pinnedSuite: 0x01,
    };
    const unpinnedBob = {
        id: 'rBobUnpinned2222222222222222222222',
        walletAddress: 'rBobUnpinned2222222222222222222222',
        publicKeyHex: 'b'.repeat(64),
        // No pinnedPqKeyId / pinnedBundle
    };
    const classicalCarol = {
        id: 'rCarolClassical3333333333333333333',
        walletAddress: 'rCarolClassical3333333333333333333',
        publicKeyHex: 'c'.repeat(64),
        classicalOnly: true,
        version: 1,
    };

    const legacyV2ChannelWrites = [];
    const pqShareDeliveries = [];
    const historyExports = [];
    let created4hArtifacts = null;

    const result = await PqcMigration.executeDocumentUpgradeTo4h({
        legacyDoc,
        checkpointContent: latestCheckpoint,
        pinnedContacts: [pinnedAlice, unpinnedBob, classicalCarol],
        includeHistoryExport: true,
        senderKeyId: 'RrrI0zpiE2a9YloECab89WS79zju5pqQksQ0sBgX4xO6FMGGc8FV1dDIT5xaniR_',
        now: '2026-12-02T23:00:00.000Z',
        exportEncryptedHistory: async (ctx) => {
            const exported = {
                type: 'LOCAL_ENCRYPTED_HISTORY',
                sourceTitle: ctx.legacyDoc.title,
                exportedAt: ctx.exportedAt,
                checkpointLength: ctx.checkpointContent.length,
            };
            historyExports.push(exported);
            return exported;
        },
        createNew4hDoc: async (opts) => {
            // Confirm history is NEVER uploaded to /4h/
            assert.equal(opts.importHistory, false);
            assert.equal(opts.checkpointContent, latestCheckpoint);
            assert.equal(opts.urlVersion, '4h');

            // Generate a real /4h/ hash via common-hash.js + pqc-pad-crypto.mjs!
            const editHash = Hash.createRandomPqcHash('pad', opts.password || '', '4h');
            const parsed = Hash.parseTypeHash('pad', editHash);
            const editKeys = PqcPadCrypto.deriveDocumentEditKeys({
                urlSuite: 0x01,
                editKeyStr: parsed.editKeyStr,
                password: opts.password || '',
                docType: 'pad',
            });
            const viewHash = Hash.getViewHashFromKeys({
                version: '4h',
                suite: 0x01,
                type: 'pad',
                password: Boolean(opts.password),
                keys: {
                    viewKeyStr: editKeys.viewKeyStr,
                    vkCommit: editKeys.vkCommit,
                },
            });
            created4hArtifacts = {
                title: opts.title,
                type: 'pad',
                href: 'https://docs.postfiat.test/pad/#' + editHash,
                roHref: 'https://docs.postfiat.test/pad/#' + viewHash,
                editKeyStr: editKeys.editKeyStr,
                viewKeyStr: editKeys.viewKeyStr,
                vkCommit: editKeys.vkCommit,
                editSeed: editKeys.editSeed,
                editSeedHex: bytesToHex(editKeys.editSeed),
                viewSeed: editKeys.viewSeed,
                contentKey: editKeys.contentKey,
            };
            return created4hArtifacts;
        },
        writeV2Tombstone: async ({ tombstoneJson, tombstone }) => {
            legacyV2ChannelWrites.push({ tombstoneJson, tombstone });
        },
        deliverViaPqShare: async ({ contact, newDoc }) => {
            pqShareDeliveries.push({
                walletAddress: contact.walletAddress,
                pinnedPqKeyId: contact.pinnedPqKeyId,
                href: newDoc.href,
            });
            return { accepted: 1 };
        },
    });

    assert.equal(result.status, 'upgraded');
    assert.equal(historyExports.length, 1);
    assert.equal(result.historyExport.type, 'LOCAL_ENCRYPTED_HISTORY');

    // Verify real /4h/ URL was created
    assert.ok(created4hArtifacts);
    assert.match(result.newDoc.href, /#\/4h\/pad\/edit\/[A-Za-z0-9_-]{43}\//);

    // Verify encrypted /2/ tombstone was written and contains ZERO bytes of /4h/ URL, seed, or keys!
    assert.equal(legacyV2ChannelWrites.length, 1);
    const writtenJson = legacyV2ChannelWrites[0].tombstoneJson;
    assert.equal(writtenJson.includes('/4h/'), false);
    assert.equal(writtenJson.includes('/4s/'), false);
    assert.equal(writtenJson.includes(created4hArtifacts.href), false);
    assert.equal(writtenJson.includes(created4hArtifacts.roHref), false);
    assert.equal(writtenJson.includes(created4hArtifacts.editKeyStr), false);
    assert.equal(writtenJson.includes(created4hArtifacts.viewKeyStr), false);
    assert.equal(writtenJson.includes(created4hArtifacts.vkCommit), false);
    assert.equal(writtenJson.toLowerCase().includes(created4hArtifacts.editSeedHex.toLowerCase()), false);
    assert.equal(writtenJson.toLowerCase().includes(bytesToHex(created4hArtifacts.contentKey).toLowerCase()), false);

    // Tombstone parses cleanly for legacy /2/ viewers
    const parsedBanner = PqcMigration.parseUpgradeTombstone(writtenJson);
    assert.ok(parsedBanner);
    assert.equal(parsedBanner.isTombstone, true);

    // Verify ONLY pinned PQ contact received delivery; unpinned & classical contacts were surfaced separately
    assert.equal(pqShareDeliveries.length, 1);
    assert.equal(pqShareDeliveries[0].walletAddress, pinnedAlice.walletAddress);
    assert.equal(result.deliveredContacts.length, 1);
    assert.equal(result.unpinnedContacts.length, 2);
    assert.deepEqual(
        result.unpinnedContacts.map((u) => u.contact.walletAddress).sort(),
        [unpinnedBob.walletAddress, classicalCarol.walletAddress].sort()
    );

    // Verify new drive entry epochProvenance is 'shared-pq' with exact §1.3.1 uiNotice
    assert.equal(result.epochProvenance.status, 'shared-pq');
    assert.equal(result.epochProvenance.seedOrigin, 'local-v4');
    assert.equal(result.epochProvenance.uiNotice, WORKER_SHARED_PQ_NOTICE);
    assert.equal(result.newDoc.epochProvenance.status, 'shared-pq');
});

test('§5.4 executeDocumentUpgradeTo4h marks unshared /4h/ upgrade as local-only', async () => {
    const editHash = Hash.createRandomPqcHash('pad', '', '4h');
    const result = await PqcMigration.executeDocumentUpgradeTo4h({
        legacyDoc: {
            id: 'solo-1',
            title: 'Personal Notes',
            type: 'pad',
            href: '/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/',
        },
        checkpointContent: 'private text',
        pinnedContacts: [],
        includeHistoryExport: false,
        createNew4hDoc: async () => ({
            title: 'Personal Notes',
            type: 'pad',
            href: '/pad/#' + editHash,
        }),
        writeV2Tombstone: async () => {},
    });

    assert.equal(result.historyExport, null);
    assert.equal(result.deliveredContacts.length, 0);
    assert.equal(result.epochProvenance.status, 'local-only');
});

// ---------------------------------------------------------------------------
// 4. §5.1.5 90-Day KEM Rotation, 30-Day Grace Erasure & Multi-Device Purge Sync
// ---------------------------------------------------------------------------

test('§5.1.5 automated 90-day rotation, manual trigger, 30-day grace pruning/zeroization, and multi-device purge sync', async () => {
    assert.equal(PqcMigration.PQC_KEM_EPOCH_ROTATION_DAYS, PQC_KEM_EPOCH_ROTATION_DAYS);
    assert.equal(PqcMigration.PQC_KEM_EPOCH_GRACE_DAYS, PQC_KEM_EPOCH_GRACE_DAYS);

    const t0 = Date.parse('2026-01-01T00:00:00.000Z');
    const seedEpoch1 = randomBytes(32);
    const seedEpoch1Snapshot = seedEpoch1.slice();

    // Device A and Device B start in sync at Epoch 1
    let deviceAState = {
        ...createKemEpochState({ epoch: 1, now: t0, seed: seedEpoch1 }),
        blockVersion: 1,
    };
    const deviceBSeed1 = seedEpoch1Snapshot.slice();
    let deviceBState = {
        ...createKemEpochState({ epoch: 1, now: t0, seed: deviceBSeed1 }),
        blockVersion: 1,
    };

    // Day 45: Not due yet -> automated check is a no-op
    const t45 = t0 + 45 * MS_PER_DAY;
    const sched45 = PqcMigration.evaluateKemRotationSchedule({ kemState: deviceAState, nowMs: t45 });
    assert.equal(sched45.rotationDue, false);
    assert.equal(sched45.daysUntilRotation, 45);
    assert.equal(sched45.nextAction, 'none');

    const noopRes = await PqcMigration.runKemEpochRotation({
        kemState: deviceAState,
        nowMs: t45,
        manual: false,
    });
    assert.equal(noopRes.rotated, false);
    assert.equal(noopRes.pruned, false);
    assert.equal(noopRes.reason, 'not-due');

    // Day 90: Automated rotation triggers (Epoch 1 -> Epoch 2, Epoch 1 gets 30-day grace window)
    const t90 = t0 + 90 * MS_PER_DAY;
    const dirPublishes = [];
    const blockPersists = [];
    const purgeBroadcasts = [];
    const seedEpoch2 = randomBytes(32);

    const autoRotate = await PqcMigration.runKemEpochRotation({
        kemState: deviceAState,
        nowMs: t90,
        manual: false,
        generateEpochKemSeed: () => seedEpoch2,
        signRotation: (ctx) => ({ rotationSig: 'sig-epoch-' + ctx.activeEpoch, epoch: ctx.activeEpoch }),
        persistLoginBlockV2: (ctx) => {
            blockPersists.push(ctx.blockVersion);
            return { ok: true, blockVersion: ctx.blockVersion };
        },
        publishDirectoryV2: (ctx) => {
            dirPublishes.push(ctx.kemEpoch);
            return { published: true };
        },
        broadcastPurgeSync: (rec) => {
            purgeBroadcasts.push(rec);
        },
    });

    assert.equal(autoRotate.rotated, true);
    assert.equal(autoRotate.previousEpoch, 1);
    assert.equal(autoRotate.activeEpoch, 2);
    assert.equal(autoRotate.blockVersion, 2);
    assert.deepEqual(dirPublishes, [2]);
    assert.deepEqual(blockPersists, [2]);
    assert.equal(autoRotate.purgedEpochs.length, 0);
    assert.equal(autoRotate.kemState.activeKemEpochs.length, 2);
    assert.equal(autoRotate.schedule.activeGraceEpochs.length, 1);
    assert.equal(autoRotate.schedule.activeGraceEpochs[0].epoch, 1);
    assert.equal(autoRotate.schedule.activeGraceEpochs[0].daysRemaining, 30);

    deviceAState = autoRotate.kemState;
    // Device B also caches Epoch 2 locally alongside Epoch 1
    deviceBState = {
        kemEpoch: 2,
        rotatedAt: deviceAState.rotatedAt,
        blockVersion: 2,
        activeKemEpochs: [
            { epoch: 2, seed: seedEpoch2.slice(), createdAt: deviceAState.rotatedAt, expiresAt: null },
            { epoch: 1, seed: deviceBSeed1, createdAt: new Date(t0).toISOString(), expiresAt: autoRotate.kemState.activeKemEpochs[1].expiresAt },
        ],
    };

    // Day 121 (31 days after rotation): Epoch 1 grace window has expired!
    // Automated check prunes & zeroizes Epoch 1 on Device A AND emits purge sync for Device B
    const t121 = t90 + 31 * MS_PER_DAY;
    const sched121 = PqcMigration.evaluateKemRotationSchedule({ kemState: deviceAState, nowMs: t121 });
    assert.equal(sched121.rotationDue, false);
    assert.equal(sched121.nextAction, 'prune');
    assert.equal(sched121.expiredGraceEpochs.length, 1);
    assert.equal(sched121.expiredGraceEpochs[0].epoch, 1);

    const pruneRes = await PqcMigration.runKemEpochRotation({
        kemState: deviceAState,
        nowMs: t121,
        manual: false,
        signRotation: (ctx) => ({ rotationSig: 'sig-prune-' + ctx.blockVersion }),
        broadcastPurgeSync: (rec) => { purgeBroadcasts.push(rec); },
    });

    assert.equal(pruneRes.rotated, false);
    assert.equal(pruneRes.pruned, true);
    assert.deepEqual(pruneRes.purgedEpochs, [1]);
    assert.equal(pruneRes.kemState.activeKemEpochs.length, 1);
    assert.equal(pruneRes.kemState.activeKemEpochs[0].epoch, 2);
    // Original Epoch 1 seed buffer on Device A was zeroized in memory!
    assert.equal(deviceAState.activeKemEpochs[1].seed.every((b) => b === 0), true);

    // Multi-device purge sync: Device B applies purgeSyncRecord and deletes/zeroizes its local copy of Epoch 1!
    const purgeRecord = pruneRes.purgeSyncRecord;
    assert.equal(purgeRecord.type, 'PFTDOCS_KEM_EPOCH_PURGE_SYNC');
    assert.deepEqual(purgeRecord.purgedEpochs, [1]);
    assert.equal(purgeRecord.activeEpoch, 2);
    assert.equal(purgeRecord.blockVersion, 3);

    const syncedB = PqcMigration.applyRemotePurgeSync(deviceBState, purgeRecord, {
        verifySignature: (rec) => rec.rotationSig === 'sig-prune-3',
        lastSeenBlockVersion: 2,
    });
    assert.deepEqual(syncedB.purgedEpochs, [1]);
    assert.equal(syncedB.state.activeKemEpochs.length, 1);
    assert.equal(syncedB.state.activeKemEpochs[0].epoch, 2);
    assert.equal(deviceBSeed1.every((b) => b === 0), true);

    // Rollback attack on Device B is rejected with E_BLOCK_ROLLBACK
    assert.throws(
        () => PqcMigration.applyRemotePurgeSync(syncedB.state, {
            ...purgeRecord,
            blockVersion: 1,
        }, { lastSeenBlockVersion: 3 }),
        (err) => err && err.code === 'E_BLOCK_ROLLBACK'
    );

    // Invalid purge sync signature is rejected with E_INVALID_PURGE_SYNC
    assert.throws(
        () => PqcMigration.applyRemotePurgeSync(syncedB.state, purgeRecord, {
            verifySignature: () => false,
        }),
        (err) => err && err.code === 'E_INVALID_PURGE_SYNC'
    );

    // Manual "Rotate KEM Keys" trigger works immediately even when rotation is NOT yet due
    deviceAState = pruneRes.kemState;
    const manualRes = await PqcMigration.runKemEpochRotation({
        kemState: deviceAState,
        nowMs: t121 + MS_PER_DAY,
        manual: true,
        publishDirectoryV2: (ctx) => { dirPublishes.push(ctx.kemEpoch); },
    });
    assert.equal(manualRes.rotated, true);
    assert.equal(manualRes.manual, true);
    assert.equal(manualRes.previousEpoch, 2);
    assert.equal(manualRes.activeEpoch, 3);
    assert.equal(dirPublishes[dirPublishes.length - 1], 3);
});

// ---------------------------------------------------------------------------
// 5. docs-data.js Normalization & Browser AMD/UMD Loading of Migration + Share UI
// ---------------------------------------------------------------------------

test('docs-data.js normalizes epochProvenance, urlVersion, and upgradeTombstone cleanly', () => {
    const { exported: docsData, deps } = loadAmdModule('www/app/postfiat/docs-data.js');
    assert.deepEqual(deps, []);

    const tombstone = PqcMigration.buildEncryptedV2Tombstone({
        oldHref: '/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/',
        newDocTitle: 'Upgraded Memo',
    });

    const rows = docsData.normalizeDriveDocs({
        drive: {
            root: { A: 1, B: 2, C: 3, D: 4 },
            filesData: {
                1: {
                    filename: 'PQ Local',
                    href: '/pad/#/4h/pad/edit/VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU/',
                    atime: 40,
                },
                2: {
                    filename: 'PQ Shared',
                    href: '/pad/#/4h/pad/edit/VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU/',
                    epochProvenance: { status: 'shared-pq', seedOrigin: 'local-v4', shares: [] },
                    atime: 30,
                },
                3: {
                    filename: 'PQ Password',
                    href: '/pad/#/4h/pad/edit/VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU/p/',
                    password: 'secret',
                    atime: 20,
                },
                4: {
                    filename: 'Legacy V2 Tombstoned',
                    href: '/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/',
                    upgradeTombstone: tombstone,
                    atime: 10,
                },
            },
        },
    });

    assert.equal(rows.length, 4);
    assert.equal(rows[0].urlVersion, '4h');
    assert.equal(rows[0].epochProvenance, 'local-only');
    assert.equal(rows[1].epochProvenance, 'shared-pq');
    assert.equal(rows[1].epochProvenanceRecord.status, 'shared-pq');
    assert.equal(rows[2].epochProvenance, 'passphrase-bounded');
    assert.equal(rows[3].urlVersion, '2');
    assert.equal(rows[3].epochProvenance, 'not-protected');
    assert.equal(rows[3].upgradeTombstone.type, 'PFTDOCS_UPGRADE_TOMBSTONE');
});

test('browser AMD/UMD load of pqc-migration.js and share.js renders provenance banner and classical share warning', () => {
    // 1. AMD load of pqc-migration.js
    const amdMig = loadAmdModule('www/app/postfiat/pqc-migration.js');
    assert.deepEqual(amdMig.deps, []);
    assert.equal(typeof amdMig.exported.getEpochProvenanceBadge, 'function');
    assert.equal(typeof amdMig.exported.executeDocumentUpgradeTo4h, 'function');
    assert.equal(typeof amdMig.exported.runKemEpochRotation, 'function');

    // 2. Browser global (non-AMD, non-CJS) load of pqc-migration.js
    const migSource = fs.readFileSync(path.join(repoRoot, 'www/app/postfiat/pqc-migration.js'), 'utf8');
    const globalCtx = { console };
    globalCtx.globalThis = globalCtx;
    vm.createContext(globalCtx);
    vm.runInContext(migSource, globalCtx);
    assert.ok(globalCtx.PostFiatPqcMigration);
    assert.equal(globalCtx.PostFiatPqcMigration.PFTDOCS_UPGRADE_TOMBSTONE_TYPE, 'PFTDOCS_UPGRADE_TOMBSTONE');

    // 3. AMD load of www/common/inner/share.js with lightweight DOM stubs
    const stubH = (tag, attrsOrChildren, maybeChildren) => ({
        tag,
        attrs: (attrsOrChildren && !Array.isArray(attrsOrChildren) && typeof attrsOrChildren === 'object')
            ? attrsOrChildren
            : {},
        children: Array.isArray(maybeChildren)
            ? maybeChildren
            : (maybeChildren !== undefined
                ? [maybeChildren]
                : (Array.isArray(attrsOrChildren) ? attrsOrChildren : (typeof attrsOrChildren === 'string' ? [attrsOrChildren] : []))),
    });
    const flattenText = (node) => {
        if (!node) { return ''; }
        if (typeof node === 'string') { return node; }
        if (Array.isArray(node)) { return node.map(flattenText).join(' '); }
        return flattenText(node.children || []);
    };

    const shareLoaded = loadAmdModule('www/common/inner/share.js', (dep) => {
        if (dep === '/app/postfiat/pqc-migration.js') { return amdMig.exported; }
        if (dep === '/common/hyperscript.js') { return stubH; }
        if (dep === '/customize/messages.js') { return {}; }
        if (dep === '/common/common-hash.js') { return Hash; }
        if (dep === '/api/config') { return {}; }
        return {};
    });

    assert.ok(shareLoaded.deps.includes('/app/postfiat/pqc-migration.js'));
    const Share = shareLoaded.exported;
    assert.equal(typeof Share.getShareModal, 'function');
    assert.equal(typeof Share.renderPqcProvenanceBanner, 'function');
    assert.equal(typeof Share.renderClassicalShareWarning, 'function');

    const pqHref = '/pad/#/4h/pad/edit/VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU/';
    const banner = Share.renderPqcProvenanceBanner(pqHref, { epochProvenance: 'shared-pq' });
    const bannerText = flattenText(banner);
    assert.match(bannerText, /Quantum-resistant \(Shared PQ\)/);
    assert.ok(bannerText.includes(WORKER_SHARED_PQ_NOTICE));

    const classicalWarn = Share.renderClassicalShareWarning(pqHref, { epochProvenance: 'local-only' });
    assert.ok(classicalWarn);
    const warnText = flattenText(classicalWarn);
    assert.match(warnText, /not-protected/i);
    assert.match(warnText, /\/4h\//);

    // Classical /2/ doc does not emit a /4h/ downgrade warning
    const v2Warn = Share.renderClassicalShareWarning('/pad/#/2/pad/edit/u5ACvxAYmhvG0FtrNn9FJQcf/', {});
    assert.equal(v2Warn, null);
});
