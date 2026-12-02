// SPDX-FileCopyrightText: 2025 XWiki CryptPad Team <contact@cryptpad.org> and contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import nacl from 'tweetnacl/nacl-fast';
import { Drive } from '../types';
import * as Merge from './merge-drive';

// node modules
import * as Listmap from 'chainpad-listmap';
import * as ChainPad from 'chainpad';
import * as Crypto from 'chainpad-crypto';
// custom modules
import * as NetConfig from '../../common/network-config.js';
import * as Constants from '../../common/common-constants.js';
import * as Hash from '../../common/common-hash.js';
import * as Util from '../../common/common-util.js';
import * as Cache from '../../common/cache-store.js';

const onCacheReadyEvt: any = Util.mkEvent(true);
const onReadyEvt: any = Util.mkEvent(true);
const onDisconnectEvt: any = Util.mkEvent();
const onReconnectEvt: any = Util.mkEvent();

export type EpochProvenanceState =
    | 'local-only'
    | 'shared-pq'
    | 'passphrase-bounded'
    | 'not-protected'
    | 'unknown';

export interface EpochProvenanceShare {
    envelopeSuite: number;
    recipientKeyId: string | null;
    timestamp: string;
}

export interface EpochProvenanceRecord {
    seedOrigin: 'local-v4' | 'imported-link' | 'legacy';
    rootStrength: 'full-256' | 'passphrase-bounded';
    shares: EpochProvenanceShare[];
    status: EpochProvenanceState;
    uiNotice?: string;
}

export interface EpochProvenanceEvent {
    type: 'CLASSICAL_SHARE' | 'PQ_SHARE' | 'PASSWORD_ADDED' | 'PASSPHRASE_WRAPPED' | 'PASSPHRASE_BOUND' | 'V1_DRIVE_STORE' | 'LEGACY_MIGRATION' | 'IMPORTED_LINK';
    envelopeSuite?: number;
    recipientKeyId?: string | null;
    recipientId?: string | null;
    timestamp?: string;
}

const SHARED_PQ_UI_NOTICE = "Onward sharing by recipients is outside this client's visibility";

const resolvePqcRuntime = (): any => {
    const g: any = typeof globalThis !== 'undefined' ? globalThis : {};
    if (g.PostFiatPqcMailbox) { return g.PostFiatPqcMailbox; }
    if (g.PostFiatPqc && typeof g.PostFiatPqc.transitionEpochProvenance === 'function') {
        return g.PostFiatPqc;
    }
    return null;
};

const transitionEpochProvenanceLocal = (
    current: EpochProvenanceState | EpochProvenanceRecord | undefined,
    event: EpochProvenanceEvent
): EpochProvenanceState | EpochProvenanceRecord => {
    const rt = resolvePqcRuntime();
    if (rt && typeof rt.transitionEpochProvenance === 'function') {
        return rt.transitionEpochProvenance(current, event);
    }

    const validStates: Record<string, boolean> = {
        'local-only': true,
        'shared-pq': true,
        'passphrase-bounded': true,
        'not-protected': true,
        'unknown': true,
    };
    const isRecord = Boolean(current && typeof current === 'object');
    const rawStatus = isRecord ? (current as EpochProvenanceRecord).status : current;
    const status: EpochProvenanceState = (typeof rawStatus === 'string' && validStates[rawStatus])
        ? (rawStatus as EpochProvenanceState)
        : 'unknown';

    let nextStatus: EpochProvenanceState = status;
    if (status === 'not-protected') {
        nextStatus = 'not-protected';
    } else if (
        event.type === 'CLASSICAL_SHARE'
        || event.type === 'V1_DRIVE_STORE'
        || event.type === 'LEGACY_MIGRATION'
    ) {
        nextStatus = 'not-protected';
    } else if (event.type === 'PQ_SHARE') {
        if (event.envelopeSuite === 0x00) {
            nextStatus = 'not-protected';
        } else if (status === 'local-only') {
            nextStatus = 'shared-pq';
        }
    } else if (
        event.type === 'PASSWORD_ADDED'
        || event.type === 'PASSPHRASE_WRAPPED'
        || event.type === 'PASSPHRASE_BOUND'
    ) {
        if (status === 'local-only' || status === 'shared-pq') {
            nextStatus = 'passphrase-bounded';
        }
    } else if (event.type === 'IMPORTED_LINK') {
        nextStatus = 'unknown';
    }

    if (!isRecord) {
        return nextStatus;
    }

    const prev = current as EpochProvenanceRecord;
    const shares = Array.isArray(prev.shares) ? prev.shares.map(s => ({ ...s })) : [];
    if (event.type === 'CLASSICAL_SHARE' || event.type === 'PQ_SHARE') {
        shares.push({
            envelopeSuite: event.envelopeSuite !== undefined
                ? event.envelopeSuite
                : (event.type === 'CLASSICAL_SHARE' ? 0x00 : 0x01),
            recipientKeyId: event.recipientKeyId || event.recipientId || null,
            timestamp: event.timestamp || new Date().toISOString(),
        });
    }
    const nextRootStrength = (
        event.type === 'PASSWORD_ADDED'
        || event.type === 'PASSPHRASE_WRAPPED'
        || event.type === 'PASSPHRASE_BOUND'
    ) ? 'passphrase-bounded' : (prev.rootStrength || 'full-256');

    const nextRecord: EpochProvenanceRecord = {
        seedOrigin: prev.seedOrigin || 'local-v4',
        rootStrength: nextRootStrength,
        shares,
        status: nextStatus,
    };
    if (nextStatus === 'shared-pq') {
        nextRecord.uiNotice = SHARED_PQ_UI_NOTICE;
    }
    return nextRecord;
};

const ensureDriveEntriesProvenance = (driveProxy: any, opts?: any): void => {
    if (!driveProxy || typeof driveProxy !== 'object') { return; }
    const storageKey = Constants.storageKey;
    const filesData = driveProxy[storageKey];
    if (!filesData || typeof filesData !== 'object') { return; }
    Object.keys(filesData).forEach(id => {
        const entry = filesData[id];
        if (!entry || typeof entry !== 'object') { return; }
        if (entry.epochProvenance === undefined || entry.epochProvenance === null) {
            entry.epochProvenance = (Merge as any).inferEntryEpochProvenance(entry, opts);
        }
    });
};

const transitionDriveEntryProvenance = (
    driveProxy: any,
    idOrChannel: string,
    event: EpochProvenanceEvent,
    opts?: any
): EpochProvenanceState | EpochProvenanceRecord | null => {
    if (!driveProxy || typeof driveProxy !== 'object') { return null; }
    const storageKey = Constants.storageKey;
    const filesData = driveProxy[storageKey];
    if (!filesData || typeof filesData !== 'object') { return null; }

    let targetEntry = filesData[idOrChannel];
    if (!targetEntry) {
        const keys = Object.keys(filesData);
        for (let i = 0; i < keys.length; i += 1) {
            const candidate = filesData[keys[i]];
            if (candidate && candidate.channel === idOrChannel) {
                targetEntry = candidate;
                break;
            }
        }
    }
    if (!targetEntry || typeof targetEntry !== 'object') { return null; }

    const currentProv = targetEntry.epochProvenance !== undefined && targetEntry.epochProvenance !== null
        ? targetEntry.epochProvenance
        : (Merge as any).inferEntryEpochProvenance(targetEntry, opts);
    const nextProv = transitionEpochProvenanceLocal(currentProv, event);
    targetEntry.epochProvenance = nextProv;
    return nextProv;
};

const copyObject = (src, target) => {
    const storageKey = Constants.storageKey;
    const prevFilesData = src && src[storageKey] && typeof src[storageKey] === 'object'
        ? Util.clone(src[storageKey])
        : null;
    const prevByChannel: Record<string, any> = {};
    if (prevFilesData) {
        Object.keys(prevFilesData).forEach(id => {
            const entry = prevFilesData[id];
            if (entry && entry.channel) {
                prevByChannel[entry.channel] = entry;
            }
        });
    }

    Object.keys(src).forEach(k => {
        delete src[k];
    });
    Object.keys(target).forEach(k => {
        src[k] = Util.clone(target[k]);
    });

    // Preserve sticky epochProvenance across drive writes so 'not-protected' can never be laundered
    const nextFilesData = src && src[storageKey];
    if (nextFilesData && typeof nextFilesData === 'object') {
        Object.keys(nextFilesData).forEach(id => {
            const nextEntry = nextFilesData[id];
            if (!nextEntry || typeof nextEntry !== 'object') { return; }
            const prevEntry = (prevFilesData && prevFilesData[id])
                || (nextEntry.channel ? prevByChannel[nextEntry.channel] : null);
            if (prevEntry) {
                const prevProv = (Merge as any).inferEntryEpochProvenance(prevEntry);
                const nextProv = (Merge as any).inferEntryEpochProvenance(nextEntry);
                nextEntry.epochProvenance = (Merge as any).mergeEpochProvenance(prevProv, nextProv);
            } else if (nextEntry.epochProvenance === undefined || nextEntry.epochProvenance === null) {
                nextEntry.epochProvenance = (Merge as any).inferEntryEpochProvenance(nextEntry);
            }
        });
    }
};
const getProxy = (ctx, teamId) => {
    const store = ctx.store;
    const Store = ctx.Store;
    let proxy;
    if (!teamId) {
        proxy = store.drive?.proxy;
    } else {
        const s = Store.getStore(teamId);
        proxy = s?.proxy?.drive;
    }
    return proxy;
};

const initAPI = (config) => {
    const { broadcast, store, Store, account } = config;
    const ctx = {
        store,
        Store
    };

    return {
        exists: (clientId, data, cb) => {
            cb({ state: Boolean(store.proxy) });
        },
        get: (clientId, data, cb) => {
            let proxy = getProxy(ctx, data.teamId);
            if (!proxy) { return void cb({error: 'ENOTFOUND'}); }
            ensureDriveEntriesProvenance(proxy);
            cb({drive: proxy});
        },
        set: (clientId, data, cb) => {
            let proxy = getProxy(ctx, data.teamId);
            if (!proxy) { return void cb({error: 'ENOTFOUND'}); }
            copyObject(proxy, data.value);
            Store.onSync(data.teamId, cb);
        },
        getProvenance: (clientId, data, cb) => {
            let proxy = getProxy(ctx, data && data.teamId);
            if (!proxy) { return void cb({ error: 'ENOTFOUND' }); }
            ensureDriveEntriesProvenance(proxy);
            const storageKey = Constants.storageKey;
            const filesData = proxy[storageKey] || {};
            const targetKey = data && (data.id || data.channel);
            if (!targetKey) {
                const map: Record<string, any> = {};
                Object.keys(filesData).forEach(id => {
                    if (filesData[id]) {
                        map[id] = filesData[id].epochProvenance;
                    }
                });
                return void cb({ provenance: map });
            }
            let entry = filesData[targetKey];
            if (!entry) {
                Object.keys(filesData).some(id => {
                    if (filesData[id] && filesData[id].channel === targetKey) {
                        entry = filesData[id];
                        return true;
                    }
                    return false;
                });
            }
            if (!entry) { return void cb({ error: 'ENOTFOUND' }); }
            cb({ epochProvenance: entry.epochProvenance });
        },
        recordShare: (clientId, data, cb) => {
            let proxy = getProxy(ctx, data && data.teamId);
            if (!proxy) { return void cb({ error: 'ENOTFOUND' }); }
            const targetKey = data && (data.id || data.channel);
            if (!targetKey || !data.event || typeof data.event.type !== 'string') {
                return void cb({ error: 'EINVAL' });
            }
            const nextProv = transitionDriveEntryProvenance(proxy, targetKey, data.event, data.opts);
            if (!nextProv) { return void cb({ error: 'ENOTFOUND' }); }
            Store.onSync(data.teamId, () => {
                cb({ epochProvenance: nextProv });
            });
        },
        migrateAnon: (clientId, data, cb) => {
            Merge.anonDriveIntoUser(store, data.anonHash, cb);
        }
    };

};
const init = (config) => {
    const { broadcast, store, Store, account } = config;

    const drive = store.drive ||= {};
    let data = store.proxy?.drive;

    const hash:string = data?.hash || Hash.createRandomHash('drive');

    // Update loading screen status
    const updateProgress = function (data) {
        /*
        data.type = 'drive';
        broadcast([], 'LOADING_DRIVE', data);
        */
    };

    // XXX remove and migrate instead
    if (!data.hash) {
        drive.proxy = data;
        ensureDriveEntriesProvenance(data);
        account.onAccountCacheReady(() => {
            onCacheReadyEvt.fire();
        });
        account.onAccountReady(() => {
            onReadyEvt.fire();
        });
        return {
            channel: '',
            onDriveCacheReady: onCacheReadyEvt.reg,
            onDriveReady: onReadyEvt.reg,
            onDisconnect: onDisconnectEvt.reg,
            onReconnect: onReconnectEvt.reg
        };
    }

    throw new Error('NOT IMPLEMENTED');

    // Create account secret from hash
    const secret = Hash.getSecrets('drive', hash);

    // Load proxy
    const listmapConfig = {
        data: {},
        websocketURL: NetConfig.getWebsocketURL(),
        network: config.store?.network,
        channel: secret.channel,
        readOnly: false,
        validateKey: secret.keys?.validateKey || undefined,
        crypto: Crypto.createEncryptor(secret.keys),
        Cache: Cache,
        userName: 'fs',
        logLevel: 1,
        ChainPad: ChainPad,
        updateProgress: updateProgress,
        classic: true,
    };
    const rt = globalThis.CP_drive_rt = Listmap.create(listmapConfig);

    drive.secret = secret;
    drive.proxy = rt.proxy;

    rt.proxy.on('create', function (info) {
        drive.realtime = info.realtime;
    }).on('cacheready', function (info) {
        if (!config.cache) { return; }
        onCacheReadyEvt.fire();
    }).on('ready', function (info) {
        onReadyEvt.fire();
    }).on('error', function (info) {
        if (info.error !== 'EDELETED') { return; }
        drive.isDeleted = true;
        broadcast([], "DRIVE_DELETED", info.message);
    }).on('disconnect', function () {
        drive.offline = true;
        onDisconnectEvt.fire();
        broadcast([], "UPDATE_METADATA");
    }).on('reconnect', function () {
        drive.offline = false;
        onReconnectEvt.fire();
        broadcast([], "UPDATE_METADATA");
    });

    return {
        channel: secret.channel,
        onDriveCacheReady: onCacheReadyEvt.reg,
        onDriveReady: onReadyEvt.reg,
        onDisconnect: onDisconnectEvt.reg,
        onReconnect: onReconnectEvt.reg
    };
};

const Drive: Drive = {
    init,
    initAPI
};

export {
    Drive,
    ensureDriveEntriesProvenance,
    transitionDriveEntryProvenance
};

