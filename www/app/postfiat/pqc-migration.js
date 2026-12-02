// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Post-Quantum Migration UI Controller, Encrypted /2/ Tombstones,
 * epochProvenance Badges, and 90-Day KEM Epoch Rotation UX (UMD/AMD).
 *
 * Implements QUANTUM_RESISTANT_CRYPTPAD_SPEC.md:
 *   - §1.3.1 Client-evaluable per-epoch HNDL provenance badges & onward-sharing disclaimers
 *   - §5.1.5 Automated 90-day KEM epoch rotation, 30-day grace-window erasure & multi-device purge sync
 *   - §5.4 / §7.4 One-click /2/ -> /4h/ document upgrade & zero-leak encrypted /2/ tombstones
 */
(function (root, factory) {
    if (typeof define === 'function' && define.amd) {
        define([], factory);
    } else if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.PostFiatPqcMigration = factory();
    }
}(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
    'use strict';

    var MS_PER_DAY = 24 * 60 * 60 * 1000;
    var PQC_KEM_EPOCH_ROTATION_DAYS = 90;
    var PQC_KEM_EPOCH_GRACE_DAYS = 30;

    var PFTDOCS_UPGRADE_TOMBSTONE_TYPE = 'PFTDOCS_UPGRADE_TOMBSTONE';
    var TOMBSTONE_SCHEMA_VERSION = 1;

    var KEM_EPOCH_PURGE_SYNC_TYPE = 'PFTDOCS_KEM_EPOCH_PURGE_SYNC';
    var KEM_EPOCH_PURGE_SYNC_VERSION = 1;

    var EPOCH_PROVENANCE_STATES = Object.freeze({
        LOCAL_ONLY: 'local-only',
        SHARED_PQ: 'shared-pq',
        PASSPHRASE_BOUNDED: 'passphrase-bounded',
        NOT_PROTECTED: 'not-protected',
        UNKNOWN: 'unknown',
    });

    var VALID_PROVENANCE_STATES = {};
    Object.keys(EPOCH_PROVENANCE_STATES).forEach(function (k) {
        VALID_PROVENANCE_STATES[EPOCH_PROVENANCE_STATES[k]] = true;
    });

    var SHARED_PQ_UI_NOTICE = "Onward sharing by recipients is outside this client's visibility";

    var ERROR_CODES = Object.freeze({
        E_TOMBSTONE_KEY_LEAK: 'E_TOMBSTONE_KEY_LEAK',
        E_INVALID_TOMBSTONE: 'E_INVALID_TOMBSTONE',
        E_INVALID_UPGRADE_INPUT: 'E_INVALID_UPGRADE_INPUT',
        E_INVALID_KEM_STATE: 'E_INVALID_KEM_STATE',
        E_INVALID_PURGE_SYNC: 'E_INVALID_PURGE_SYNC',
        E_BLOCK_ROLLBACK: 'E_BLOCK_ROLLBACK',
        E_PINNED_PQ_KEY_MISSING: 'E_PINNED_PQ_KEY_MISSING',
    });

    var createError = function (code, message) {
        var err = new Error(message || code);
        err.code = code;
        return err;
    };

    var normalizeTimestampMs = function (value) {
        if (value instanceof Date) {
            var dms = value.getTime();
            if (Number.isFinite(dms)) { return dms; }
            return Date.now();
        }
        if (typeof value === 'number' && Number.isFinite(value)) {
            return value;
        }
        if (typeof value === 'string' && value.trim()) {
            var parsed = Date.parse(value);
            if (Number.isFinite(parsed)) { return parsed; }
        }
        return Date.now();
    };

    var bytesToHex = function (bytes) {
        var out = '';
        for (var i = 0; i < bytes.length; i += 1) {
            out += bytes[i].toString(16).padStart(2, '0');
        }
        return out;
    };

    var bytesToBase64 = function (bytes) {
        if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
            return Buffer.from(bytes).toString('base64');
        }
        if (typeof btoa === 'function') {
            var bin = '';
            for (var i = 0; i < bytes.length; i += 1) {
                bin += String.fromCharCode(bytes[i]);
            }
            return btoa(bin);
        }
        throw createError('E_BASE64_UNAVAILABLE', 'No base64 encoder available');
    };

    var bytesToBase64Url = function (bytes) {
        return bytesToBase64(bytes)
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/g, '');
    };

    var defaultRandomBytes32 = function () {
        var out = new Uint8Array(32);
        if (typeof globalThis !== 'undefined' && globalThis.crypto &&
                typeof globalThis.crypto.getRandomValues === 'function') {
            globalThis.crypto.getRandomValues(out);
            return out;
        }
        if (typeof require === 'function') {
            try {
                var nodeCrypto = require('node:crypto');
                return new Uint8Array(nodeCrypto.randomBytes(32));
            } catch (err) {
                // fall through
            }
        }
        throw createError('E_CSPRNG_UNAVAILABLE', 'CSPRNG is not available in this runtime');
    };

    // -----------------------------------------------------------------------
    // §1.3.1 URL Version, epochProvenance Badges & Onward-Sharing Disclaimers
    // -----------------------------------------------------------------------

    var extractUrlVersion = function (href) {
        if (typeof href !== 'string' || !href) {
            return { urlVersion: undefined, isPasswordProtected: false };
        }
        var hashIdx = href.indexOf('#');
        var fragment = hashIdx !== -1 ? href.slice(hashIdx + 1) : href;
        var trimmed = fragment.charAt(0) === '/' ? fragment.slice(1) : fragment;
        var parts = trimmed.split('/').filter(function (part) { return part.length > 0; });
        if (!parts.length) {
            return { urlVersion: undefined, isPasswordProtected: false };
        }
        var ver = parts[0];
        var isPasswordProtected = parts[parts.length - 1] === 'p';
        if (ver === '4h' || ver === '4s' || ver === '1' || ver === '2' || ver === '3') {
            return { urlVersion: ver, isPasswordProtected: isPasswordProtected };
        }
        return { urlVersion: undefined, isPasswordProtected: isPasswordProtected };
    };

    var normalizeEpochProvenanceState = function (stateOrRecord) {
        if (typeof stateOrRecord === 'string') {
            return VALID_PROVENANCE_STATES[stateOrRecord]
                ? stateOrRecord
                : EPOCH_PROVENANCE_STATES.UNKNOWN;
        }
        if (stateOrRecord && typeof stateOrRecord === 'object' &&
                typeof stateOrRecord.status === 'string') {
            return VALID_PROVENANCE_STATES[stateOrRecord.status]
                ? stateOrRecord.status
                : EPOCH_PROVENANCE_STATES.UNKNOWN;
        }
        return EPOCH_PROVENANCE_STATES.UNKNOWN;
    };

    var inferEpochProvenance = function (doc) {
        if (!doc || typeof doc !== 'object') {
            return EPOCH_PROVENANCE_STATES.UNKNOWN;
        }
        if (doc.epochProvenance !== undefined && doc.epochProvenance !== null) {
            var explicit = normalizeEpochProvenanceState(doc.epochProvenance);
            if (typeof doc.epochProvenance === 'string' && VALID_PROVENANCE_STATES[doc.epochProvenance]) {
                return explicit;
            }
            if (typeof doc.epochProvenance === 'object' && VALID_PROVENANCE_STATES[doc.epochProvenance.status]) {
                return explicit;
            }
        }
        var href = doc.href || doc.roHref || '';
        var parsed = extractUrlVersion(href);
        var ver = doc.urlVersion || parsed.urlVersion;
        var hasPassword = Boolean(doc.password || doc.hasPassword || parsed.isPasswordProtected);
        if (ver === '0' || ver === '1' || ver === '2') {
            return EPOCH_PROVENANCE_STATES.NOT_PROTECTED;
        }
        if (ver === '4h' || ver === '4s') {
            if (doc.seedOrigin === 'imported-link') {
                return EPOCH_PROVENANCE_STATES.UNKNOWN;
            }
            if (hasPassword || doc.rootStrength === 'passphrase-bounded') {
                return EPOCH_PROVENANCE_STATES.PASSPHRASE_BOUNDED;
            }
            return EPOCH_PROVENANCE_STATES.LOCAL_ONLY;
        }
        return EPOCH_PROVENANCE_STATES.UNKNOWN;
    };

    var BADGE_DEFINITIONS = Object.freeze({
        'local-only': Object.freeze({
            state: 'local-only',
            label: 'Quantum-resistant (Local only)',
            tone: 'success',
            shortText: 'PQ · Local',
            tooltip: 'Locally created 256-bit post-quantum seed stored in a full-entropy v2 drive and never shared.',
            disclaimer: '',
            requiresUpgrade: false,
        }),
        'shared-pq': Object.freeze({
            state: 'shared-pq',
            label: 'Quantum-resistant (Shared PQ)',
            tone: 'info',
            shortText: 'PQ · Shared',
            tooltip: 'Shared exclusively over post-quantum ML-KEM-1024 envelopes. ' + SHARED_PQ_UI_NOTICE + '.',
            disclaimer: SHARED_PQ_UI_NOTICE +
                '. Recipients with decryption access could independently copy or forward content outside post-quantum channels.',
            requiresUpgrade: false,
        }),
        'passphrase-bounded': Object.freeze({
            state: 'passphrase-bounded',
            label: 'Passphrase-bounded PQ',
            tone: 'warning',
            shortText: 'PQ · Passphrase',
            tooltip: 'Post-quantum document or drive whose protection is bounded by passphrase entropy rather than a full 256-bit root.',
            disclaimer: 'Protection is bounded by passphrase entropy. Use a 24-word mnemonic or high-entropy keyfile for full 256-bit security.',
            requiresUpgrade: false,
        }),
        'not-protected': Object.freeze({
            state: 'not-protected',
            label: 'Not quantum-protected',
            tone: 'danger',
            shortText: 'Not PQ',
            tooltip: 'Classical /2/ or /1/ document, v1 drive entry, or /4h/ epoch shared over a classical channel. Upgrade to a fresh /4h/ document to protect future edits.',
            disclaimer: 'This document epoch is not quantum-protected. Upgrade to a fresh /4h/ document to restore post-quantum protection.',
            requiresUpgrade: true,
        }),
        'unknown': Object.freeze({
            state: 'unknown',
            label: 'Unverified provenance',
            tone: 'neutral',
            shortText: 'Unverified',
            tooltip: 'Received from another collaborator or missing local provenance metadata. Prior or third-party handling cannot be audited by this client.',
            disclaimer: 'Prior or third-party handling of this document seed cannot be verified locally.',
            requiresUpgrade: false,
        }),
    });

    var getEpochProvenanceBadge = function (stateOrRecord) {
        var state = normalizeEpochProvenanceState(stateOrRecord);
        var def = BADGE_DEFINITIONS[state] || BADGE_DEFINITIONS.unknown;
        return {
            state: def.state,
            label: def.label,
            tone: def.tone,
            shortText: def.shortText,
            tooltip: def.tooltip,
            disclaimer: def.disclaimer,
            requiresUpgrade: def.requiresUpgrade,
        };
    };

    var isUpgradeableLegacyDoc = function (doc) {
        if (!doc || typeof doc !== 'object') {
            return false;
        }
        var hrefInfo = extractUrlVersion(doc.href || doc.roHref || '');
        var ver = doc.urlVersion || hrefInfo.urlVersion;
        if (ver === '1' || ver === '2' || ver === '0') {
            return true;
        }
        var provenance = inferEpochProvenance(doc);
        return provenance === EPOCH_PROVENANCE_STATES.NOT_PROTECTED;
    };

    var getClassicalShareWarning = function (docOrHref) {
        var href = typeof docOrHref === 'string'
            ? docOrHref
            : ((docOrHref && (docOrHref.href || docOrHref.roHref)) || '');
        var info = extractUrlVersion(href);
        var ver = (docOrHref && typeof docOrHref === 'object' && docOrHref.urlVersion) || info.urlVersion;
        var isPqcUrl = ver === '4h' || ver === '4s';
        var provenance = (docOrHref && typeof docOrHref === 'object')
            ? inferEpochProvenance(docOrHref)
            : (isPqcUrl ? EPOCH_PROVENANCE_STATES.LOCAL_ONLY : EPOCH_PROVENANCE_STATES.NOT_PROTECTED);
        var willDowngradeEpoch = isPqcUrl && provenance !== EPOCH_PROVENANCE_STATES.NOT_PROTECTED;

        return {
            isPqcUrl: isPqcUrl,
            urlVersion: ver || null,
            provenance: provenance,
            willDowngradeEpoch: willDowngradeEpoch,
            title: isPqcUrl ? 'Classical sharing removes post-quantum protection' : '',
            message: isPqcUrl
                ? 'Sharing this /' + ver + '/ link classically (link copy, legacy contacts, or unpinned recipient) permanently marks this document epoch not-protected. Use Post Fiat PQ sharing to pinned PQ contacts to keep quantum resistance.'
                : '',
        };
    };

    // -----------------------------------------------------------------------
    // §5.4 / §7.4 Encrypted /2/ Tombstones & Zero-Leak Enforcement
    // -----------------------------------------------------------------------

    var PQC_PREFIX_LEAK_RE = /(?:^|[^A-Za-z0-9])(?:#?\/4[hs]\/|%2f4[hs]%2f|4[hs]%2f)/i;
    var BASE64URL_43_TOKEN_RE = /(?:^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?:$|[^A-Za-z0-9_-])/;
    var HEX_64_SEED_RE = /(?:^|[^0-9a-fA-F])[0-9a-fA-F]{64}(?:$|[^0-9a-fA-F])/;

    var collectForbiddenSecretStrings = function (forbiddenSecrets) {
        var out = [];
        var seen = {};
        var pushToken = function (tok) {
            if (typeof tok !== 'string') { return; }
            var trimmed = tok.trim();
            if (trimmed.length < 6) { return; }
            if (!seen[trimmed]) {
                seen[trimmed] = true;
                out.push(trimmed);
            }
        };
        if (!Array.isArray(forbiddenSecrets)) {
            return out;
        }
        for (var i = 0; i < forbiddenSecrets.length; i += 1) {
            var item = forbiddenSecrets[i];
            if (!item) { continue; }
            if (item instanceof Uint8Array) {
                var b64 = bytesToBase64(item);
                pushToken(bytesToHex(item));
                pushToken(b64);
                pushToken(b64.replace(/=+$/, ''));
                pushToken(b64.replace(/\+/g, '-').replace(/\//g, '_'));
                pushToken(bytesToBase64Url(item));
            } else if (typeof item === 'string') {
                pushToken(item);
                // Also extract individual path segments from any URL passed as a forbidden secret
                var segs = item.split(/[/?#&]+/);
                for (var j = 0; j < segs.length; j += 1) {
                    if (segs[j] && segs[j].length >= 24) {
                        pushToken(segs[j]);
                    }
                }
            }
        }
        return out;
    };

    var assertStringFreeOfLeaks = function (value, fieldName, secretTokens) {
        if (typeof value !== 'string' || !value) { return; }
        if (PQC_PREFIX_LEAK_RE.test(value)) {
            throw createError(
                ERROR_CODES.E_TOMBSTONE_KEY_LEAK,
                'Refusing to write /4h/ or /4s/ reference inside legacy /2/ tombstone (' + fieldName + ')'
            );
        }
        if (BASE64URL_43_TOKEN_RE.test(value)) {
            throw createError(
                ERROR_CODES.E_TOMBSTONE_KEY_LEAK,
                'Refusing to write 43-char base64url key/seed material inside legacy /2/ tombstone (' + fieldName + ')'
            );
        }
        if (fieldName !== 'senderKeyId' && fieldName !== 'contactOwner' && HEX_64_SEED_RE.test(value)) {
            throw createError(
                ERROR_CODES.E_TOMBSTONE_KEY_LEAK,
                'Refusing to write 32-byte hex seed material inside legacy /2/ tombstone (' + fieldName + ')'
            );
        }
        var lowerVal = value.toLowerCase();
        for (var i = 0; i < secretTokens.length; i += 1) {
            var token = secretTokens[i];
            if (value.indexOf(token) !== -1) {
                throw createError(
                    ERROR_CODES.E_TOMBSTONE_KEY_LEAK,
                    'Forbidden secret substring detected inside legacy /2/ tombstone (' + fieldName + ')'
                );
            }
            if (/^[0-9a-fA-F]{16,}$/.test(token) && lowerVal.indexOf(token.toLowerCase()) !== -1) {
                throw createError(
                    ERROR_CODES.E_TOMBSTONE_KEY_LEAK,
                    'Forbidden hex secret substring detected inside legacy /2/ tombstone (' + fieldName + ')'
                );
            }
        }
    };

    var assertNoTombstoneKeyLeak = function (payloadOrJson, forbiddenSecrets) {
        var secretTokens = collectForbiddenSecretStrings(forbiddenSecrets);
        var serialized;
        if (typeof payloadOrJson === 'string') {
            serialized = payloadOrJson;
            assertStringFreeOfLeaks(serialized, 'serialized', secretTokens);
            return true;
        }
        if (!payloadOrJson || typeof payloadOrJson !== 'object') {
            throw createError(ERROR_CODES.E_INVALID_TOMBSTONE, 'Tombstone payload must be an object or JSON string');
        }

        var walk = function (obj, pathLabel) {
            if (obj === null || obj === undefined) { return; }
            if (typeof obj === 'string') {
                assertStringFreeOfLeaks(obj, pathLabel, secretTokens);
                return;
            }
            if (Array.isArray(obj)) {
                for (var i = 0; i < obj.length; i += 1) {
                    walk(obj[i], pathLabel + '[' + i + ']');
                }
                return;
            }
            if (typeof obj === 'object') {
                var keys = Object.keys(obj);
                for (var k = 0; k < keys.length; k += 1) {
                    var key = keys[k];
                    assertStringFreeOfLeaks(key, pathLabel + '.key', secretTokens);
                    walk(obj[key], pathLabel ? pathLabel + '.' + key : key);
                }
            }
        };

        walk(payloadOrJson, 'tombstone');
        serialized = JSON.stringify(payloadOrJson);
        // Also scan full serialized JSON for forbidden tokens and /4h/ or /4s/ markers
        if (PQC_PREFIX_LEAK_RE.test(serialized)) {
            throw createError(
                ERROR_CODES.E_TOMBSTONE_KEY_LEAK,
                'Serialized tombstone contains forbidden /4h/ or /4s/ reference'
            );
        }
        var lowerSerialized = serialized.toLowerCase();
        for (var s = 0; s < secretTokens.length; s += 1) {
            var tok = secretTokens[s];
            if (serialized.indexOf(tok) !== -1 ||
                    (/^[0-9a-fA-F]{16,}$/.test(tok) && lowerSerialized.indexOf(tok.toLowerCase()) !== -1)) {
                throw createError(
                    ERROR_CODES.E_TOMBSTONE_KEY_LEAK,
                    'Serialized tombstone contains forbidden /4h/ secret material'
                );
            }
        }
        return true;
    };

    var sanitizeOldHrefRef = function (oldHref) {
        if (typeof oldHref !== 'string' || !oldHref.trim()) {
            return '';
        }
        var trimmed = oldHref.trim();
        var hashIdx = trimmed.indexOf('#');
        if (hashIdx === -1) {
            return trimmed;
        }
        // Strip secret key material from the fragment while preserving path and legacy version/type
        var base = trimmed.slice(0, hashIdx);
        var info = extractUrlVersion(trimmed);
        if (info.urlVersion) {
            return base + '#/' + info.urlVersion + '/';
        }
        return base;
    };

    var buildEncryptedV2Tombstone = function (opts) {
        opts = opts || {};
        var secretTokens = collectForbiddenSecretStrings(opts.forbiddenSecrets);

        // Validate ALL raw input fields FIRST (including oldHref before sanitization)
        // so passing a /4h/ URL or 43-char key in ANY field fails closed immediately.
        var rawFields = {
            oldHref: opts.oldHref,
            newDocTitle: opts.newDocTitle,
            newSuite: opts.newSuite,
            deliveryChannel: opts.deliveryChannel,
            senderKeyId: opts.senderKeyId,
            contactOwner: opts.contactOwner,
            note: opts.note,
        };
        Object.keys(rawFields).forEach(function (field) {
            if (typeof rawFields[field] === 'string') {
                assertStringFreeOfLeaks(rawFields[field], field, secretTokens);
            }
        });

        var upgradedAt = new Date(normalizeTimestampMs(opts.upgradedAt)).toISOString();
        var newSuite = String(opts.newSuite || 'PQC_HYBRID_CNSA2_V1').trim();
        var deliveryChannel = String(opts.deliveryChannel || 'pq-inbox').trim();
        var senderKeyId = typeof opts.senderKeyId === 'string' ? opts.senderKeyId.trim() : '';
        var contactOwner = typeof opts.contactOwner === 'string' && opts.contactOwner.trim()
            ? opts.contactOwner.trim()
            : senderKeyId;
        var newDocTitle = typeof opts.newDocTitle === 'string' ? opts.newDocTitle.trim() : '';
        var note = typeof opts.note === 'string' && opts.note.trim()
            ? opts.note.trim()
            : 'This document was upgraded to a quantum-resistant copy. Check your PQ inbox or drive for the new link.';

        var tombstone = {
            type: PFTDOCS_UPGRADE_TOMBSTONE_TYPE,
            version: TOMBSTONE_SCHEMA_VERSION,
            upgradedAt: upgradedAt,
            newSuite: newSuite,
            deliveryChannel: deliveryChannel,
            contactOwner: contactOwner,
            senderKeyId: senderKeyId,
            newDocTitle: newDocTitle,
            oldDocRef: sanitizeOldHrefRef(opts.oldHref),
            note: note,
        };

        assertNoTombstoneKeyLeak(tombstone, opts.forbiddenSecrets);
        return tombstone;
    };

    var parseUpgradeTombstone = function (rawContent) {
        if (!rawContent) { return null; }
        var candidate = rawContent;

        if (typeof candidate === 'string') {
            var trimmed = candidate.trim();
            if (!trimmed || trimmed.charAt(0) !== '{') {
                return null;
            }
            try {
                candidate = JSON.parse(trimmed);
            } catch (err) {
                return null;
            }
        }

        if (!candidate || typeof candidate !== 'object') {
            return null;
        }

        // Unwrap common pad content envelopes ({ content: '...' }, { text: '...' }, { body: '...' })
        if (candidate.type !== PFTDOCS_UPGRADE_TOMBSTONE_TYPE) {
            var nestedKeys = ['content', 'text', 'body', 'userDoc', 'document', 'data', 'upgradeTombstone'];
            for (var i = 0; i < nestedKeys.length; i += 1) {
                var inner = candidate[nestedKeys[i]];
                if (inner && inner !== candidate) {
                    var parsedInner = parseUpgradeTombstone(inner);
                    if (parsedInner) { return parsedInner; }
                }
            }
            return null;
        }

        if (candidate.version !== TOMBSTONE_SCHEMA_VERSION) {
            return null;
        }

        return {
            isTombstone: true,
            type: PFTDOCS_UPGRADE_TOMBSTONE_TYPE,
            version: candidate.version,
            upgradedAt: typeof candidate.upgradedAt === 'string' ? candidate.upgradedAt : '',
            newSuite: typeof candidate.newSuite === 'string' ? candidate.newSuite : 'PQC_HYBRID_CNSA2_V1',
            deliveryChannel: typeof candidate.deliveryChannel === 'string' ? candidate.deliveryChannel : 'pq-inbox',
            contactOwner: typeof candidate.contactOwner === 'string' ? candidate.contactOwner : '',
            senderKeyId: typeof candidate.senderKeyId === 'string' ? candidate.senderKeyId : '',
            newDocTitle: typeof candidate.newDocTitle === 'string' ? candidate.newDocTitle : '',
            oldDocRef: typeof candidate.oldDocRef === 'string' ? candidate.oldDocRef : '',
            note: typeof candidate.note === 'string' ? candidate.note : '',
            bannerTitle: 'Upgraded to quantum-resistant /4h/ copy',
            bannerMessage: 'This document was upgraded to a quantum-resistant /4h/ copy — check your PQ inbox or drive.',
        };
    };

    var classifyContactsForPqDelivery = function (contacts) {
        var pinnedPqContacts = [];
        var unpinnedContacts = [];
        var list = Array.isArray(contacts) ? contacts : [];

        for (var i = 0; i < list.length; i += 1) {
            var contact = list[i];
            if (!contact || typeof contact !== 'object') { continue; }
            var hasPinnedKeyId = Boolean(
                (typeof contact.pinnedPqKeyId === 'string' && contact.pinnedPqKeyId.trim().length > 0) ||
                (typeof contact.pqKeyId === 'string' && contact.pqKeyId.trim().length > 0 && contact.pinned === true)
            );
            var hasBundle = Boolean(
                contact.pinnedBundle ||
                contact.canonicalPublicKeyBundle ||
                contact.bundle ||
                contact.pinnedSuite === 0x01 ||
                contact.pinnedSuite === 0x02
            );
            var isClassicalOnly = Boolean(contact.classicalOnly || contact.version === 1);
            if (hasPinnedKeyId && hasBundle && !isClassicalOnly) {
                pinnedPqContacts.push(contact);
            } else {
                unpinnedContacts.push({
                    contact: contact,
                    reason: isClassicalOnly ? 'classical-only-contact' : 'unpinned-pq-identity',
                });
            }
        }

        return {
            pinnedPqContacts: pinnedPqContacts,
            unpinnedContacts: unpinnedContacts,
        };
    };

    var extractSecretsFromNewDoc = function (newDoc) {
        var secrets = [];
        if (!newDoc || typeof newDoc !== 'object') { return secrets; }
        var keys = [
            'href', 'editHref', 'roHref', 'viewHref', 'hash', 'editHash', 'viewHash',
            'editKeyStr', 'viewKeyStr', 'vkCommit', 'fileKeyStr',
            'editSeed', 'editSeedHex', 'viewSeed', 'viewSeedHex', 'contentKey', 'contentKeyHex',
        ];
        for (var i = 0; i < keys.length; i += 1) {
            var val = newDoc[keys[i]];
            if (val instanceof Uint8Array || (typeof val === 'string' && val.trim())) {
                secrets.push(val);
            }
        }
        if (newDoc.keys && typeof newDoc.keys === 'object') {
            var subKeys = ['editKeyStr', 'viewKeyStr', 'vkCommit', 'fileKeyStr', 'editSeed', 'viewSeed', 'contentKey'];
            for (var j = 0; j < subKeys.length; j += 1) {
                var subVal = newDoc.keys[subKeys[j]];
                if (subVal instanceof Uint8Array || (typeof subVal === 'string' && subVal.trim())) {
                    secrets.push(subVal);
                }
            }
        }
        return secrets;
    };

    var executeDocumentUpgradeTo4h = async function (opts) {
        opts = opts || {};
        var legacyDoc = opts.legacyDoc;
        if (!legacyDoc || typeof legacyDoc !== 'object') {
            throw createError(ERROR_CODES.E_INVALID_UPGRADE_INPUT, 'legacyDoc is required');
        }
        if (typeof opts.createNew4hDoc !== 'function') {
            throw createError(ERROR_CODES.E_INVALID_UPGRADE_INPUT, 'createNew4hDoc callback is required');
        }
        if (typeof opts.writeV2Tombstone !== 'function') {
            throw createError(ERROR_CODES.E_INVALID_UPGRADE_INPUT, 'writeV2Tombstone callback is required');
        }

        var nowMs = normalizeTimestampMs(opts.now);
        var upgradedAt = new Date(nowMs).toISOString();
        var newSuite = opts.newSuite || 'PQC_HYBRID_CNSA2_V1';
        var targetVersion = newSuite === 'PQC_STRICT_CNSA2_V1' ? '4s' : '4h';
        var checkpointContent = opts.checkpointContent !== undefined ? opts.checkpointContent : '';

        // Step 1: Optional local encrypted history backup (never uploaded to /4h/)
        var historyExport = null;
        if (opts.includeHistoryExport) {
            if (typeof opts.exportEncryptedHistory === 'function') {
                historyExport = await opts.exportEncryptedHistory({
                    legacyDoc: legacyDoc,
                    checkpointContent: checkpointContent,
                    exportedAt: upgradedAt,
                });
            } else {
                historyExport = {
                    type: 'PFTDOCS_LOCAL_HISTORY_BACKUP',
                    version: 1,
                    sourceTitle: legacyDoc.title || 'Untitled document',
                    sourceDocRef: sanitizeOldHrefRef(legacyDoc.href || legacyDoc.roHref || ''),
                    exportedAt: upgradedAt,
                    checkpointOnly: false,
                    content: checkpointContent,
                };
            }
        }

        // Step 2: Create a brand-new /4h/ document with fresh 32-byte seed & latest checkpoint ONLY
        var newDoc = await opts.createNew4hDoc({
            title: legacyDoc.title || 'Untitled document',
            type: legacyDoc.type || 'pad',
            checkpointContent: checkpointContent,
            suite: newSuite,
            urlVersion: targetVersion,
            password: legacyDoc.password || '',
            importHistory: false,
        });

        if (!newDoc || typeof newDoc !== 'object') {
            throw createError(ERROR_CODES.E_INVALID_UPGRADE_INPUT, 'createNew4hDoc must return a new document object');
        }
        var newHref = newDoc.href || newDoc.editHref || '';
        var parsedNew = extractUrlVersion(newHref);
        if (parsedNew.urlVersion !== '4h' && parsedNew.urlVersion !== '4s') {
            throw createError(
                ERROR_CODES.E_INVALID_UPGRADE_INPUT,
                'createNew4hDoc must return a /4h/ or /4s/ document href'
            );
        }

        // Collect all sensitive key/seed/URL substrings from the new /4h/ document
        var forbiddenSecrets = extractSecretsFromNewDoc(newDoc);
        if (Array.isArray(opts.forbiddenSecrets)) {
            forbiddenSecrets = forbiddenSecrets.concat(opts.forbiddenSecrets);
        }

        // Step 3: Build and verify zero-leak encrypted /2/ tombstone
        var tombstone = buildEncryptedV2Tombstone({
            oldHref: legacyDoc.href || legacyDoc.roHref || '',
            upgradedAt: upgradedAt,
            newDocTitle: newDoc.title || legacyDoc.title || 'Untitled document',
            newSuite: newSuite,
            deliveryChannel: opts.deliveryChannel || 'pq-inbox',
            senderKeyId: opts.senderKeyId || '',
            contactOwner: opts.contactOwner || opts.senderKeyId || '',
            note: opts.note,
            forbiddenSecrets: forbiddenSecrets,
        });
        var tombstoneJson = JSON.stringify(tombstone);
        assertNoTombstoneKeyLeak(tombstoneJson, forbiddenSecrets);

        await opts.writeV2Tombstone({
            legacyDoc: legacyDoc,
            tombstone: tombstone,
            tombstoneJson: tombstoneJson,
        });

        // Step 4: Deliver the new /4h/ link ONLY to pinned PQ contacts (never fall back classically)
        var classified = classifyContactsForPqDelivery(opts.pinnedContacts || []);
        var deliveredContacts = [];
        var failedContacts = [];
        var shareLogs = [];

        if (classified.pinnedPqContacts.length > 0 && typeof opts.deliverViaPqShare === 'function') {
            for (var i = 0; i < classified.pinnedPqContacts.length; i += 1) {
                var contact = classified.pinnedPqContacts[i];
                try {
                    var deliveryResult = await opts.deliverViaPqShare({
                        contact: contact,
                        newDoc: newDoc,
                        legacyDoc: legacyDoc,
                        upgradedAt: upgradedAt,
                    });
                    deliveredContacts.push({
                        contact: contact,
                        result: deliveryResult,
                    });
                    shareLogs.push({
                        envelopeSuite: contact.pinnedSuite === 0x02 ? 0x02 : 0x01,
                        recipientKeyId: contact.pinnedPqKeyId || contact.pqKeyId || null,
                        timestamp: upgradedAt,
                    });
                } catch (err) {
                    failedContacts.push({
                        contact: contact,
                        error: err,
                    });
                }
            }
        }

        // Step 5: Compute clean epochProvenance for the new /4h/ drive entry
        var hasPassword = Boolean(newDoc.password || parsedNew.isPasswordProtected);
        var rootStrength = newDoc.rootStrength || (hasPassword ? 'passphrase-bounded' : 'full-256');
        var provenanceStatus;
        if (rootStrength === 'passphrase-bounded' || hasPassword) {
            provenanceStatus = EPOCH_PROVENANCE_STATES.PASSPHRASE_BOUNDED;
        } else if (deliveredContacts.length > 0) {
            provenanceStatus = EPOCH_PROVENANCE_STATES.SHARED_PQ;
        } else {
            provenanceStatus = EPOCH_PROVENANCE_STATES.LOCAL_ONLY;
        }

        var epochProvenance = {
            seedOrigin: 'local-v4',
            rootStrength: rootStrength,
            shares: shareLogs,
            status: provenanceStatus,
        };
        if (provenanceStatus === EPOCH_PROVENANCE_STATES.SHARED_PQ) {
            epochProvenance.uiNotice = SHARED_PQ_UI_NOTICE;
        }

        var upgradedNewDoc = Object.assign({}, newDoc, {
            urlVersion: parsedNew.urlVersion,
            epochProvenance: epochProvenance,
        });

        return {
            status: 'upgraded',
            upgradedAt: upgradedAt,
            legacyDoc: legacyDoc,
            newDoc: upgradedNewDoc,
            epochProvenance: epochProvenance,
            tombstone: tombstone,
            tombstoneJson: tombstoneJson,
            historyExport: historyExport,
            deliveredContacts: deliveredContacts,
            failedContacts: failedContacts,
            unpinnedContacts: classified.unpinnedContacts,
        };
    };

    // -----------------------------------------------------------------------
    // §5.1.5 90-Day KEM Epoch Rotation, 30-Day Grace Erasure & Purge Sync
    // -----------------------------------------------------------------------

    var validateKemState = function (kemState) {
        if (!kemState || typeof kemState !== 'object' ||
                !Number.isInteger(kemState.kemEpoch) || kemState.kemEpoch < 0 ||
                !Array.isArray(kemState.activeKemEpochs)) {
            throw createError(
                ERROR_CODES.E_INVALID_KEM_STATE,
                'kemState must contain integer kemEpoch and activeKemEpochs array'
            );
        }
    };

    var zeroizeSeed = function (entry) {
        if (!entry || typeof entry !== 'object') { return; }
        if (entry.seed instanceof Uint8Array) {
            entry.seed.fill(0);
        } else if (typeof entry.seed === 'string') {
            entry.seed = '';
        }
    };

    var evaluateKemRotationSchedule = function (opts) {
        opts = opts || {};
        var kemState = opts.kemState;
        validateKemState(kemState);

        var rotationDays = Number.isFinite(opts.rotationDays) && opts.rotationDays > 0
            ? opts.rotationDays
            : PQC_KEM_EPOCH_ROTATION_DAYS;
        var graceDays = Number.isFinite(opts.graceDays) && opts.graceDays > 0
            ? opts.graceDays
            : PQC_KEM_EPOCH_GRACE_DAYS;
        var nowMs = normalizeTimestampMs(opts.nowMs !== undefined ? opts.nowMs : opts.now);

        var currentEpoch = kemState.kemEpoch;
        var rotatedAtMs = kemState.rotatedAt ? Date.parse(kemState.rotatedAt) : NaN;
        var rotationDue = true;
        var daysUntilRotation = 0;
        var nextRotationAt = null;

        if (Number.isFinite(rotatedAtMs)) {
            var nextRotationAtMs = rotatedAtMs + (rotationDays * MS_PER_DAY);
            nextRotationAt = new Date(nextRotationAtMs).toISOString();
            var remainingMs = nextRotationAtMs - nowMs;
            rotationDue = remainingMs <= 0;
            daysUntilRotation = rotationDue ? 0 : Math.ceil(remainingMs / MS_PER_DAY);
        }

        var expiredGraceEpochs = [];
        var activeGraceEpochs = [];

        for (var i = 0; i < kemState.activeKemEpochs.length; i += 1) {
            var entry = kemState.activeKemEpochs[i];
            if (!entry || entry.epoch === currentEpoch) { continue; }
            var expMs = entry.expiresAt ? Date.parse(entry.expiresAt) : NaN;
            if (Number.isFinite(expMs) && expMs <= nowMs) {
                expiredGraceEpochs.push({
                    epoch: entry.epoch,
                    expiresAt: entry.expiresAt,
                });
            } else {
                var graceRemainingDays = Number.isFinite(expMs)
                    ? Math.max(0, Math.ceil((expMs - nowMs) / MS_PER_DAY))
                    : graceDays;
                activeGraceEpochs.push({
                    epoch: entry.epoch,
                    expiresAt: entry.expiresAt || null,
                    daysRemaining: graceRemainingDays,
                });
            }
        }

        var nextAction = 'none';
        if (rotationDue) {
            nextAction = 'rotate';
        } else if (expiredGraceEpochs.length > 0) {
            nextAction = 'prune';
        }

        return {
            currentEpoch: currentEpoch,
            rotatedAt: kemState.rotatedAt || null,
            nextRotationAt: nextRotationAt,
            rotationDays: rotationDays,
            graceDays: graceDays,
            rotationDue: rotationDue,
            daysUntilRotation: daysUntilRotation,
            expiredGraceEpochs: expiredGraceEpochs,
            activeGraceEpochs: activeGraceEpochs,
            needsPrune: expiredGraceEpochs.length > 0,
            nextAction: nextAction,
        };
    };

    var runKemEpochRotation = async function (opts) {
        opts = opts || {};
        var kemState = opts.kemState;
        validateKemState(kemState);

        var nowMs = normalizeTimestampMs(opts.nowMs !== undefined ? opts.nowMs : opts.now);
        var nowIso = new Date(nowMs).toISOString();
        var rotationDays = Number.isFinite(opts.rotationDays) && opts.rotationDays > 0
            ? opts.rotationDays
            : PQC_KEM_EPOCH_ROTATION_DAYS;
        var graceDays = Number.isFinite(opts.graceDays) && opts.graceDays > 0
            ? opts.graceDays
            : PQC_KEM_EPOCH_GRACE_DAYS;
        var manual = Boolean(opts.manual);

        var initialSchedule = evaluateKemRotationSchedule({
            kemState: kemState,
            nowMs: nowMs,
            rotationDays: rotationDays,
            graceDays: graceDays,
        });

        var shouldRotate = manual || initialSchedule.rotationDue;
        var shouldPrune = initialSchedule.expiredGraceEpochs.length > 0;

        if (!shouldRotate && !shouldPrune) {
            return {
                rotated: false,
                pruned: false,
                manual: manual,
                reason: 'not-due',
                previousEpoch: kemState.kemEpoch,
                activeEpoch: kemState.kemEpoch,
                blockVersion: Number.isSafeInteger(opts.blockVersion)
                    ? opts.blockVersion
                    : (kemState.blockVersion || 1),
                kemState: kemState,
                purgedEpochs: [],
                rotationCertificate: null,
                loginBlockResult: null,
                directoryResult: null,
                purgeSyncRecord: null,
                schedule: initialSchedule,
            };
        }

        var previousEpoch = kemState.kemEpoch;
        var workingEpoch = previousEpoch;
        var workingRotatedAt = kemState.rotatedAt || nowIso;
        var workingEntries = kemState.activeKemEpochs.map(function (entry) {
            return Object.assign({}, entry);
        });

        if (shouldRotate) {
            var nextEpoch = previousEpoch + 1;
            var graceUntilIso = new Date(nowMs + (graceDays * MS_PER_DAY)).toISOString();
            var freshSeed = typeof opts.generateEpochKemSeed === 'function'
                ? await opts.generateEpochKemSeed({ epoch: nextEpoch, nowMs: nowMs })
                : defaultRandomBytes32();

            if (freshSeed instanceof Uint8Array && freshSeed.length !== 32) {
                throw createError(ERROR_CODES.E_INVALID_KEM_STATE, 'epochKemSeed must be 32 bytes');
            }
            if (!(freshSeed instanceof Uint8Array) && (typeof freshSeed !== 'string' || !freshSeed.trim())) {
                throw createError(ERROR_CODES.E_INVALID_KEM_STATE, 'epochKemSeed must be a 32-byte Uint8Array or non-empty string');
            }

            workingEntries = workingEntries.map(function (entry) {
                return Object.assign({}, entry, {
                    expiresAt: entry.expiresAt || graceUntilIso,
                });
            });

            workingEntries.unshift({
                epoch: nextEpoch,
                seed: freshSeed instanceof Uint8Array ? freshSeed.slice() : freshSeed,
                createdAt: nowIso,
                expiresAt: null,
            });
            workingEpoch = nextEpoch;
            workingRotatedAt = nowIso;
        }

        // Prune & zeroize any non-current epochs past their 30-day grace window
        var keptEntries = [];
        var purgedEpochs = [];
        for (var i = 0; i < workingEntries.length; i += 1) {
            var item = workingEntries[i];
            var isCurrent = item.epoch === workingEpoch;
            var expMs = item.expiresAt ? Date.parse(item.expiresAt) : NaN;
            var expired = !isCurrent && Number.isFinite(expMs) && expMs <= nowMs;
            if (expired) {
                // Zeroize both working copy AND original reference in kemState
                zeroizeSeed(item);
                for (var j = 0; j < kemState.activeKemEpochs.length; j += 1) {
                    if (kemState.activeKemEpochs[j] && kemState.activeKemEpochs[j].epoch === item.epoch) {
                        zeroizeSeed(kemState.activeKemEpochs[j]);
                    }
                }
                purgedEpochs.push(item.epoch);
            } else {
                keptEntries.push(item);
            }
        }

        var baseBlockVersion = Number.isSafeInteger(opts.blockVersion) && opts.blockVersion >= 1
            ? opts.blockVersion
            : (Number.isSafeInteger(kemState.blockVersion) && kemState.blockVersion >= 1 ? kemState.blockVersion : 1);
        var nextBlockVersion = baseBlockVersion + 1;

        var updatedKemState = {
            kemEpoch: workingEpoch,
            rotatedAt: workingRotatedAt,
            blockVersion: nextBlockVersion,
            activeKemEpochs: keptEntries,
        };

        var rotationCertificate = null;
        if (typeof opts.signRotation === 'function') {
            rotationCertificate = await opts.signRotation({
                previousEpoch: previousEpoch,
                activeEpoch: workingEpoch,
                purgedEpochs: purgedEpochs.slice(),
                blockVersion: nextBlockVersion,
                rotatedAt: workingRotatedAt,
                manual: manual,
            });
        }

        var loginBlockResult = null;
        if (typeof opts.persistLoginBlockV2 === 'function') {
            loginBlockResult = await opts.persistLoginBlockV2({
                kemState: updatedKemState,
                blockVersion: nextBlockVersion,
                rotationCertificate: rotationCertificate,
            });
            if (loginBlockResult && Number.isSafeInteger(loginBlockResult.blockVersion) &&
                    loginBlockResult.blockVersion >= nextBlockVersion) {
                nextBlockVersion = loginBlockResult.blockVersion;
                updatedKemState.blockVersion = nextBlockVersion;
            }
        }

        var directoryResult = null;
        if (shouldRotate && typeof opts.publishDirectoryV2 === 'function') {
            directoryResult = await opts.publishDirectoryV2({
                kemEpoch: workingEpoch,
                previousEpoch: previousEpoch,
                rotatedAt: workingRotatedAt,
                rotationCertificate: rotationCertificate,
            });
        }

        var activeEpochIds = keptEntries.map(function (e) { return e.epoch; });
        var purgeSyncRecord = {
            type: KEM_EPOCH_PURGE_SYNC_TYPE,
            version: KEM_EPOCH_PURGE_SYNC_VERSION,
            activeEpoch: workingEpoch,
            activeEpochs: activeEpochIds,
            purgedEpochs: purgedEpochs.slice(),
            blockVersion: nextBlockVersion,
            timestamp: nowIso,
            rotationSig: (rotationCertificate && (rotationCertificate.rotationSig || rotationCertificate.signature)) || null,
        };

        if (typeof opts.broadcastPurgeSync === 'function') {
            await opts.broadcastPurgeSync(purgeSyncRecord);
        }

        var postSchedule = evaluateKemRotationSchedule({
            kemState: updatedKemState,
            nowMs: nowMs,
            rotationDays: rotationDays,
            graceDays: graceDays,
        });

        return {
            rotated: shouldRotate,
            pruned: purgedEpochs.length > 0,
            manual: manual,
            previousEpoch: previousEpoch,
            activeEpoch: workingEpoch,
            blockVersion: nextBlockVersion,
            kemState: updatedKemState,
            purgedEpochs: purgedEpochs,
            rotationCertificate: rotationCertificate,
            loginBlockResult: loginBlockResult,
            directoryResult: directoryResult,
            purgeSyncRecord: purgeSyncRecord,
            schedule: postSchedule,
        };
    };

    var applyRemotePurgeSync = function (localKemState, purgeSyncRecord, opts) {
        opts = opts || {};
        validateKemState(localKemState);

        if (!purgeSyncRecord || typeof purgeSyncRecord !== 'object' ||
                purgeSyncRecord.type !== KEM_EPOCH_PURGE_SYNC_TYPE ||
                !Number.isInteger(purgeSyncRecord.activeEpoch) ||
                purgeSyncRecord.activeEpoch < 0) {
            throw createError(
                ERROR_CODES.E_INVALID_PURGE_SYNC,
                'Invalid PFTDOCS_KEM_EPOCH_PURGE_SYNC record'
            );
        }

        if (typeof opts.verifySignature === 'function') {
            var sigOk = opts.verifySignature(purgeSyncRecord);
            if (!sigOk) {
                throw createError(
                    ERROR_CODES.E_INVALID_PURGE_SYNC,
                    'Invalid signature on PFTDOCS_KEM_EPOCH_PURGE_SYNC record'
                );
            }
        }

        var localBlockVersion = Number.isSafeInteger(opts.lastSeenBlockVersion)
            ? opts.lastSeenBlockVersion
            : (Number.isSafeInteger(localKemState.blockVersion) ? localKemState.blockVersion : 0);
        if (Number.isSafeInteger(purgeSyncRecord.blockVersion) &&
                purgeSyncRecord.blockVersion < localBlockVersion) {
            throw createError(
                ERROR_CODES.E_BLOCK_ROLLBACK,
                'Purge sync blockVersion is older than local lastSeenBlockVersion'
            );
        }

        var explicitPurgeSet = {};
        if (Array.isArray(purgeSyncRecord.purgedEpochs)) {
            for (var p = 0; p < purgeSyncRecord.purgedEpochs.length; p += 1) {
                explicitPurgeSet[purgeSyncRecord.purgedEpochs[p]] = true;
            }
        }

        var remoteActiveSet = null;
        if (Array.isArray(purgeSyncRecord.activeEpochs)) {
            remoteActiveSet = {};
            for (var a = 0; a < purgeSyncRecord.activeEpochs.length; a += 1) {
                remoteActiveSet[purgeSyncRecord.activeEpochs[a]] = true;
            }
        }

        var kept = [];
        var purgedEpochs = [];

        for (var i = 0; i < localKemState.activeKemEpochs.length; i += 1) {
            var entry = localKemState.activeKemEpochs[i];
            if (!entry) { continue; }
            var explicitlyPurged = Boolean(explicitPurgeSet[entry.epoch]);
            var absentFromAuthoritativeActiveList = Boolean(
                remoteActiveSet &&
                entry.epoch < purgeSyncRecord.activeEpoch &&
                !remoteActiveSet[entry.epoch]
            );
            if (explicitlyPurged || absentFromAuthoritativeActiveList) {
                zeroizeSeed(entry);
                purgedEpochs.push(entry.epoch);
            } else {
                kept.push(entry);
            }
        }

        var updatedState = Object.assign({}, localKemState, {
            kemEpoch: Math.max(localKemState.kemEpoch, purgeSyncRecord.activeEpoch),
            blockVersion: Number.isSafeInteger(purgeSyncRecord.blockVersion)
                ? Math.max(localBlockVersion, purgeSyncRecord.blockVersion)
                : localBlockVersion,
            lastPurgeSyncAt: purgeSyncRecord.timestamp || new Date().toISOString(),
            activeKemEpochs: kept,
        });

        return {
            state: updatedState,
            purgedEpochs: purgedEpochs,
            blockVersion: updatedState.blockVersion,
            unchanged: purgedEpochs.length === 0,
        };
    };

    return {
        EPOCH_PROVENANCE_STATES: EPOCH_PROVENANCE_STATES,
        SHARED_PQ_UI_NOTICE: SHARED_PQ_UI_NOTICE,
        PFTDOCS_UPGRADE_TOMBSTONE_TYPE: PFTDOCS_UPGRADE_TOMBSTONE_TYPE,
        TOMBSTONE_SCHEMA_VERSION: TOMBSTONE_SCHEMA_VERSION,
        KEM_EPOCH_PURGE_SYNC_TYPE: KEM_EPOCH_PURGE_SYNC_TYPE,
        KEM_EPOCH_PURGE_SYNC_VERSION: KEM_EPOCH_PURGE_SYNC_VERSION,
        PQC_KEM_EPOCH_ROTATION_DAYS: PQC_KEM_EPOCH_ROTATION_DAYS,
        PQC_KEM_EPOCH_GRACE_DAYS: PQC_KEM_EPOCH_GRACE_DAYS,
        MS_PER_DAY: MS_PER_DAY,
        ERROR_CODES: ERROR_CODES,

        extractUrlVersion: extractUrlVersion,
        normalizeEpochProvenanceState: normalizeEpochProvenanceState,
        inferEpochProvenance: inferEpochProvenance,
        getEpochProvenanceBadge: getEpochProvenanceBadge,
        isUpgradeableLegacyDoc: isUpgradeableLegacyDoc,
        getClassicalShareWarning: getClassicalShareWarning,

        assertNoTombstoneKeyLeak: assertNoTombstoneKeyLeak,
        buildEncryptedV2Tombstone: buildEncryptedV2Tombstone,
        parseUpgradeTombstone: parseUpgradeTombstone,
        classifyContactsForPqDelivery: classifyContactsForPqDelivery,
        executeDocumentUpgradeTo4h: executeDocumentUpgradeTo4h,

        evaluateKemRotationSchedule: evaluateKemRotationSchedule,
        runKemEpochRotation: runKemEpochRotation,
        applyRemotePurgeSync: applyRemotePurgeSync,
    };
}));
