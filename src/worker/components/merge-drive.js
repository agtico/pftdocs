// SPDX-FileCopyrightText: 2023 XWiki CryptPad Team <contact@cryptpad.org> and contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const factory = (Crypt, FO, Hash, Realtime) => {
    var exp = {};

    var _pqcRuntime = null;
    var resolvePqcRuntime = function () {
        if (_pqcRuntime) { return _pqcRuntime; }
        if (typeof globalThis !== 'undefined') {
            if (globalThis.PostFiatPqcMailbox) { return globalThis.PostFiatPqcMailbox; }
            if (globalThis.PostFiatPqc && typeof globalThis.PostFiatPqc.mergeEpochProvenance === 'function') {
                return globalThis.PostFiatPqc;
            }
        }
        return null;
    };

    exp.setPqcRuntime = function (rt) {
        _pqcRuntime = rt || null;
        return exp;
    };
    exp.getPqcRuntime = function () {
        return resolvePqcRuntime();
    };

    // Conservative lower-assurance precedence (§1.3.1):
    // not-protected > unknown > passphrase-bounded > shared-pq > local-only
    var PROVENANCE_RANK = {
        'local-only': 0,
        'shared-pq': 1,
        'passphrase-bounded': 2,
        'unknown': 3,
        'not-protected': 4
    };
    var SHARED_PQ_UI_NOTICE = "Onward sharing by recipients is outside this client's visibility";

    var normalizeProvenanceStatus = function (value) {
        if (typeof value === 'string' && Object.prototype.hasOwnProperty.call(PROVENANCE_RANK, value)) {
            return value;
        }
        if (value && typeof value === 'object' && typeof value.status === 'string'
            && Object.prototype.hasOwnProperty.call(PROVENANCE_RANK, value.status)) {
            return value.status;
        }
        return 'unknown';
    };

    var fallbackExtractUrlVersion = function (href) {
        if (typeof href !== 'string' || !href) {
            return { urlVersion: undefined, isPasswordProtected: false };
        }
        var hashIdx = href.indexOf('#');
        var frag = hashIdx !== -1 ? href.slice(hashIdx + 1) : href;
        var trimmed = frag.charAt(0) === '/' ? frag.slice(1) : frag;
        var parts = trimmed.split('/').filter(function (s) { return s.length > 0; });
        if (!parts.length) {
            return { urlVersion: undefined, isPasswordProtected: false };
        }
        var ver = parts[0];
        var isPwd = parts[parts.length - 1] === 'p';
        if (ver === '4h' || ver === '4s' || ver === '1' || ver === '2' || ver === '3') {
            return { urlVersion: ver, isPasswordProtected: isPwd };
        }
        return { urlVersion: undefined, isPasswordProtected: isPwd };
    };

    var inferEntryEpochProvenance = exp.inferEntryEpochProvenance = function (entry, opts) {
        opts = opts || {};
        var rt = resolvePqcRuntime();
        if (rt && typeof rt.inferDriveEntryEpochProvenance === 'function') {
            return rt.inferDriveEntryEpochProvenance(entry, opts);
        }
        if (!entry || typeof entry !== 'object') { return 'unknown'; }
        if (entry.epochProvenance !== undefined && entry.epochProvenance !== null) {
            return entry.epochProvenance;
        }
        var parsed = fallbackExtractUrlVersion(entry.href || entry.roHref || '');
        if (opts.migratedFromV2 || opts.storedInV1Drive || parsed.urlVersion === '1' || parsed.urlVersion === '2') {
            return 'not-protected';
        }
        if (parsed.urlVersion === '4h' || parsed.urlVersion === '4s') {
            if (opts.seedOrigin === 'imported-link') { return 'unknown'; }
            if (parsed.isPasswordProtected || entry.password || opts.createdUnderPassphrase || opts.rootStrength === 'passphrase-bounded') {
                return 'passphrase-bounded';
            }
            return 'local-only';
        }
        return 'unknown';
    };

    var mergeEpochProvenance = exp.mergeEpochProvenance = function (a, b) {
        var rt = resolvePqcRuntime();
        if (rt && typeof rt.mergeEpochProvenance === 'function') {
            return rt.mergeEpochProvenance(a, b);
        }
        var statusA = normalizeProvenanceStatus(a);
        var statusB = normalizeProvenanceStatus(b);
        var winner = PROVENANCE_RANK[statusA] >= PROVENANCE_RANK[statusB] ? statusA : statusB;
        var aIsObj = Boolean(a && typeof a === 'object');
        var bIsObj = Boolean(b && typeof b === 'object');
        if (!aIsObj && !bIsObj) {
            return winner;
        }
        var shares = [];
        var seen = {};
        [aIsObj ? a.shares : null, bIsObj ? b.shares : null].forEach(function (list) {
            if (!Array.isArray(list)) { return; }
            list.forEach(function (s) {
                if (!s || typeof s !== 'object') { return; }
                var key = String(s.envelopeSuite) + '\0' + String(s.recipientKeyId || '') + '\0' + String(s.timestamp || '');
                if (!seen[key]) {
                    seen[key] = true;
                    shares.push(Object.assign({}, s));
                }
            });
        });
        var seedOrigin = 'local-v4';
        if ((aIsObj && a.seedOrigin === 'legacy') || (bIsObj && b.seedOrigin === 'legacy')) {
            seedOrigin = 'legacy';
        } else if ((aIsObj && a.seedOrigin === 'imported-link') || (bIsObj && b.seedOrigin === 'imported-link')) {
            seedOrigin = 'imported-link';
        }
        var rootStrength = (
            (aIsObj && a.rootStrength === 'passphrase-bounded')
            || (bIsObj && b.rootStrength === 'passphrase-bounded')
            || winner === 'passphrase-bounded'
        ) ? 'passphrase-bounded' : 'full-256';
        var merged = {
            seedOrigin: seedOrigin,
            rootStrength: rootStrength,
            shares: shares,
            status: winner
        };
        if (winner === 'shared-pq') {
            merged.uiNotice = SHARED_PQ_UI_NOTICE;
        }
        return merged;
    };

    var mergeDriveEntry = exp.mergeDriveEntry = function (existingEntry, incomingEntry, opts) {
        opts = opts || {};
        if (!existingEntry && !incomingEntry) { return null; }
        if (!existingEntry) {
            var copyIn = Object.assign({}, incomingEntry);
            copyIn.epochProvenance = inferEntryEpochProvenance(copyIn, opts);
            return copyIn;
        }
        if (!incomingEntry) {
            var copyEx = Object.assign({}, existingEntry);
            copyEx.epochProvenance = inferEntryEpochProvenance(copyEx, opts);
            return copyEx;
        }
        var merged = Object.assign({}, incomingEntry, existingEntry);
        // Preserve stronger edit link if existing lacked one
        if (!merged.href && incomingEntry.href) {
            merged.href = incomingEntry.href;
        }
        if (!merged.roHref && incomingEntry.roHref) {
            merged.roHref = incomingEntry.roHref;
        }
        var provExisting = inferEntryEpochProvenance(existingEntry, opts);
        var provIncoming = inferEntryEpochProvenance(incomingEntry, opts);
        merged.epochProvenance = mergeEpochProvenance(provExisting, provIncoming);
        return merged;
    };

    exp.mergeDriveSnapshots = function (localFilesData, remoteFilesData, opts) {
        var result = {};
        var channelToId = {};
        var local = localFilesData || {};
        var remote = remoteFilesData || {};

        Object.keys(local).forEach(function (id) {
            var entry = mergeDriveEntry(local[id], null, opts);
            if (!entry) { return; }
            result[id] = entry;
            if (entry.channel) {
                channelToId[entry.channel] = id;
            }
        });

        Object.keys(remote).forEach(function (id) {
            var incoming = remote[id];
            if (!incoming || typeof incoming !== 'object') { return; }
            var targetId = (incoming.channel && channelToId[incoming.channel])
                ? channelToId[incoming.channel]
                : (Object.prototype.hasOwnProperty.call(result, id) ? id : null);
            if (targetId !== null) {
                result[targetId] = mergeDriveEntry(result[targetId], incoming, opts);
            } else {
                var added = mergeDriveEntry(null, incoming, opts);
                result[id] = added;
                if (added && added.channel) {
                    channelToId[added.channel] = id;
                }
            }
        });

        return result;
    };

    exp.anonDriveIntoUser = function (proxyData, fsHash, cb) {
        // Make sure we have an FS_hash and we don't use it, otherwise just stop the migration and cb
        if (!fsHash || !proxyData.loggedIn) {
            if (typeof(cb) === "function") { return void cb(); }
        }
        // Get the content of FS_hash and then merge the objects, remove the migration key and cb
        var todo = function (err, doc) {
            if (err) { console.error("Cannot migrate recent pads", err); return; }
            var parsed;
            if (!doc) {
                if (typeof(cb) === "function") { cb(); }
                return;
            }
            try { parsed = JSON.parse(doc); } catch (e) {
                if (typeof(cb) === "function") { cb(); }
                console.error("Cannot parsed recent pads", e);
                return;
            }
            if (parsed) {
                var proxy = proxyData.proxy;
                var oldFo = FO.init(parsed.drive, {
                    readOnly: false,
                    loggedIn: true,
                    outer: true
                });
                var onMigrated = function () {
                    oldFo.fixFiles(true);
                    var manager = proxyData.manager;
                    var oldFiles = oldFo.getFiles([oldFo.FILES_DATA]);
                    oldFiles.forEach(function (id) {
                        var data = oldFo.getFileData(id);
                        var channel = data.channel;
                        var incomingProv = inferEntryEpochProvenance(data);

                        var datas = manager.findChannel(channel);
                        // Do not migrate a pad if we already have it, it would create a duplicate
                        // in the drive
                        if (datas.length !== 0) {
                            // Always merge epochProvenance conservatively so 'not-protected' is sticky
                            datas.forEach(function (pad) {
                                if (pad.data) {
                                    var existingProv = inferEntryEpochProvenance(pad.data);
                                    pad.data.epochProvenance = mergeEpochProvenance(existingProv, incomingProv);
                                }
                            });

                            // We want to merge a read-only pad: it can't be stronger than what
                            // we already have so abort
                            if (!data.href) { return; }

                            // We want to merge an edit pad: check if we have the same channel
                            // but read-only and upgrade it in that case
                            datas.forEach(function (pad) {
                                if (pad.data && !pad.data.href) {
                                    pad.userObject.setHref(channel, null, data.href);
                                }
                            });
                            return;
                        }
                        // Here it means we have a new href, so we should add it to the drive
                        if (data) {
                            if (data.epochProvenance === undefined) {
                                data.epochProvenance = incomingProv;
                            }
                            manager.addPad(null, data, function (err) {
                                if (err) {
                                    return void console.error("Cannot import file:", data, err);
                                }
                            });
                        }
                    });
                    if (!proxy.FS_hashes || !Array.isArray(proxy.FS_hashes)) {
                        proxy.FS_hashes = [];
                    }
                    if (proxy.FS_hashes.indexOf(fsHash) === -1) {
                        proxy.FS_hashes.push(fsHash);
                    }
                    if (typeof(cb) === "function") {
                        Realtime.whenRealtimeSyncs(proxyData.realtime, cb);
                    }
                };
                if (oldFo && typeof(oldFo.migrate) === 'function') {
                    oldFo.migrate(onMigrated);
                } else {
                    console.log('oldFo.migrate is not a function');
                    onMigrated();
                }
                return;
            }
            if (typeof(cb) === "function") { cb(); }
        };
        Crypt.get(fsHash, todo);
    };

    return exp;
};

module.exports = factory(
    require('../../common/cryptget'),
    require('../../common/user-object'),
    require('../../common/common-hash'),
    require('../../common/common-realtime')
);
