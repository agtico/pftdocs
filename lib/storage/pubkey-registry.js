// SPDX-License-Identifier: AGPL-3.0-or-later
'use strict';

const Fs = require('node:fs/promises');
const Path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');

const stubPrefix = '{'.charCodeAt(0);
const keyIdPattern = /^[A-Za-z0-9_-]{64}$/;
const channelPattern = /^[0-9a-f]{32}$/;
const isKeyId = value => typeof value === 'string' && value.length === 64 && keyIdPattern.test(value);
const failure = (code, status = 400) => Object.assign(new Error(code), { code, status });
// Keep permanent records alongside the configured archive on the data volume.
const storageRoot = archive => Path.join(Path.dirname(Path.resolve(archive)), 'pqc');

// Linux flock locks the inherited open file description. Closing the parent's
// descriptor (including on worker exit) releases it. No stale lock eviction.
async function withLock(directory, fn) {
    await Fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const dir = await Fs.open(directory, 'r');
    try {
        await new Promise((resolve, reject) => {
            const child = spawn('flock', ['-x', '3'], { stdio: ['ignore', 'ignore', 'ignore', dir.fd] });
            child.once('error', reject);
            child.once('exit', code => code === 0 ? resolve() : reject(new Error('flock failed')));
        });
        return await fn();
    } finally {
        await dir.close();
    }
}

async function atomicWrite(path, data) {
    const temp = Path.join(Path.dirname(path), '.' + randomUUID());
    try {
        await Fs.writeFile(temp, data, { flag: 'wx', mode: 0o600 });
        await Fs.rename(temp, path);
    } finally {
        await Fs.rm(temp, { force: true });
    }
}

async function optional(promise) {
    try { return await promise; } catch (err) {
        if (err.code === 'ENOENT') { return null; }
        throw err;
    }
}

async function readRecord(path) {
    const value = await optional(Fs.readFile(path, 'utf8'));
    return value === null ? null : JSON.parse(value);
}

// The callback authenticates the operation and compares versions against the
// same snapshot that it replaces. Readers see either complete revision.
function updateRecord(path, update) {
    return withLock(Path.dirname(path), async () => {
        const next = await update(await readRecord(path));
        await atomicWrite(path, JSON.stringify(next));
        return next;
    });
}

// The caller has verified the proposed block's signature. Check its signer
// against the stored pin *before* returning any conflict data.
function compareAndSwapBlock(path, next) {
    return updateRecord(path, current => {
        if (current && current.blockAuthBundle !== next.blockAuthBundle) { throw failure('E_BLOCK_AUTH', 403); }
        const currentVersion = current?.blockVersion || 0;
        if (BigInt(next.blockVersion) !== BigInt(currentVersion) + 1n) {
            throw Object.assign(failure('E_BLOCK_VERSION_CONFLICT', 409), { currentVersion, latestBlock: current });
        }
        return next;
    });
}

async function init(root) {
    const { decodePublicKeyBundle } = await import('../../src/common/pqc-envelope.mjs');
    root = Path.resolve(root);
    await Fs.mkdir(root, { recursive: true, mode: 0o700 });

    const address = keyId => {
        if (!isKeyId(keyId)) { throw failure('E_INVALID_KEY_ID'); }
        return Path.join(root, keyId.slice(0, 2), keyId);
    };
    const ownerDir = (accountId, channelId) => {
        if (channelId !== undefined && typeof channelId === 'string' &&
            channelId.length === 32 && channelPattern.test(channelId) && accountId === undefined) {
            return Path.join(root, 'channels', channelId);
        }
        if (channelId === undefined && typeof accountId === 'string' &&
            /^[A-Za-z0-9_-]{1,128}$/.test(accountId)) {
            return Path.join(root, 'accounts', accountId);
        }
        throw failure('E_INVALID_BUNDLE_OWNER');
    };
    const entries = async dir => (await optional(Fs.readdir(dir)) || []).filter(isKeyId);
    async function getBundle(keyId) {
        const bytes = await optional(Fs.readFile(address(keyId)));
        if (!bytes) { throw failure('E_PUBKEY_NOT_FOUND', 404); }
        if (bytes[0] === stubPrefix) { return JSON.parse(bytes.toString('utf8')); }
        const bundle = decodePublicKeyBundle(bytes);
        if (bundle.keyIdStr !== keyId) { throw failure('E_PUBKEY_MISMATCH'); }
        return { keyId, keyRole: bundle.keyRole, bundleSuite: bundle.bundleSuite,
            bundle: bytes.toString('base64'), retired: false };
    }

    async function listAccountBundles(accountId) {
        const ids = await entries(ownerDir(accountId));
        return Promise.all(ids.map(getBundle));
    }

    async function registerBundle({ keyId, bundleBytes, accountId, channelId }) {
        const path = address(keyId);
        if (!(bundleBytes instanceof Uint8Array) || bundleBytes.length > 8192) {
            throw failure('E_INVALID_BUNDLE_SIZE');
        }
        const bytes = Buffer.from(bundleBytes);
        let bundle;
        try { bundle = decodePublicKeyBundle(bytes); } catch (err) { throw failure('E_INVALID_BUNDLE'); }
        if (bundle.keyIdStr !== keyId) { throw failure('E_PUBKEY_MISMATCH'); }
        const channel = bundle.keyRole === 2 || bundle.keyRole === 3;
        if (channel !== (channelId !== undefined)) { throw failure('E_INVALID_BUNDLE_OWNER'); }
        const dir = ownerDir(accountId, channelId);
        const target = Path.join(dir, keyId);
        const link = Path.relative(Path.dirname(path), target);

        return withLock(root, async () => {
            let existing = await optional(Fs.readlink(path));
            if (existing && await optional(Fs.stat(path))) {
                if (existing !== link) { throw failure('E_PUBKEY_OWNER_CONFLICT', 409); }
                const record = await getBundle(keyId);
                if (record.retired) { throw failure('E_PUBKEY_RETIRED', 409); }
                return record;
            }
            if (existing && existing !== link) {
                // Recover a dangling publication left by an interrupted write or purge.
                await Fs.unlink(path);
                existing = null;
            }
            await Fs.mkdir(dir, { recursive: true });
            if (channel) {
                if ((await entries(dir)).length) { throw failure('E_CHANNEL_KEY_CONFLICT', 409); }
            } else {
                // Only these sixteen reservations matter to quota checks. The
                // account's historical stub count can grow without slowing writes.
                const index = Path.join(dir, '.active');
                const active = await readRecord(index) || [];
                if (!active.includes(keyId)) {
                    if (active.length >= 16) {
                        for (const id of active.slice()) {
                            const data = await optional(Fs.readFile(Path.join(dir, id)));
                            if (!data || data[0] === stubPrefix) { active.splice(active.indexOf(id), 1); }
                        }
                    }
                    if (active.length >= 16) { throw failure('E_PUBKEY_CAP_EXCEEDED', 409); }
                    // Reserve before publication. A crash leaves at most one
                    // empty reservation, reclaimed above on the next cap check.
                    await atomicWrite(index, JSON.stringify([...active, keyId]));
                }
            }
            await Fs.mkdir(Path.dirname(path), { recursive: true });
            // Publish the index first. The rename below makes the bundle visible
            // simultaneously through the owner index and the content address.
            if (!existing) { await Fs.symlink(link, path); }
            await atomicWrite(target, bytes);
            return getBundle(keyId);
        });
    }

    async function retireAccountBundle(accountId, keyId) {
        address(keyId);
        const target = Path.join(ownerDir(accountId), keyId);
        return withLock(root, async () => {
            if (!await optional(Fs.stat(target))) { throw failure('E_PUBKEY_NOT_FOUND', 404); }
            const current = await getBundle(keyId);
            if (current.retired) { return current; }
            const bundle = decodePublicKeyBundle(Buffer.from(current.bundle, 'base64'));
            const stub = { keyId, keyRole: bundle.keyRole, bundleSuite: bundle.bundleSuite,
                pkMldsa87: Buffer.from(bundle.pkMldsa87).toString('base64'),
                pkEd25519: Buffer.from(bundle.pkEd25519).toString('base64'),
                retired: true, retiredAt: new Date().toISOString() };
            await atomicWrite(target, JSON.stringify(stub));
            const index = Path.join(Path.dirname(target), '.active');
            const active = await readRecord(index);
            await atomicWrite(index, JSON.stringify(active.filter(id => id !== keyId)));
            return stub;
        });
    }

    async function getChannelBundle(channelId) {
        const [id] = await entries(ownerDir(undefined, channelId));
        if (!id) { throw failure('E_PUBKEY_NOT_FOUND', 404); }
        return getBundle(id);
    }

    async function purgeChannelBundle(channelId) {
        const dir = ownerDir(undefined, channelId);
        if (!await optional(Fs.stat(dir))) { return; }
        await withLock(root, async () => {
            for (const id of await entries(dir)) {
                await Fs.unlink(Path.join(dir, id));
                await Fs.rm(address(id), { force: true });
            }
            await optional(Fs.rmdir(dir));
        });
    }

    return { registerBundle, getBundle, retireAccountBundle, listAccountBundles,
        getChannelBundle, purgeChannelBundle };
}

// Install on each channel store used by the main server and DB workers. Their
// expiration, eviction and explicit deletion paths all use these two methods.
function attachChannelLifecycle(store, purge) {
    for (const method of ['archiveChannel', 'removeChannel']) {
        const original = store[method];
        store[method] = function (channel, ...args) {
            const callback = args.pop();
            original.call(store, channel, ...args, (err, result) => {
                if (err || !channelPattern.test(channel)) { return callback(err, result); }
                purge(channel, err => callback(err, result));
            });
        };
    }
}

module.exports = { init, isKeyId, failure, storageRoot, readRecord, updateRecord, compareAndSwapBlock,
    attachChannelLifecycle };
