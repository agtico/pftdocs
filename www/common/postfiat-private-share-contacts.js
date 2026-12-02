// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

define([], function () {
    var Contacts = {};
    var ATTR_PATH = ['postFiat', 'privateShareContacts'];
    var publicKeyPattern = /^[0-9a-f]{64}$/u;

    var normalizeRelayList = function (relays) {
        var values = Array.isArray(relays) ? relays : [relays].filter(Boolean);
        var seen = {};
        return values.map(function (relay) {
            return String(relay || '').trim();
        }).filter(function (relay) {
            if (!relay || seen[relay]) { return false; }
            seen[relay] = true;
            return true;
        });
    };

    var pinFields = ['pinnedPqKeyId', 'pinnedBundle', 'pinnedSuite', 'pinnedKemEpoch',
        'pinnedSigningKeyFingerprint', 'pinnedAt', 'verifiedHistory'];
    var copyPin = function (target, source) {
        if (source && source.pinnedPqKeyId) {
            pinFields.forEach(function (field) { target[field] = source[field]; });
        }
        return target;
    };

    var normalizeContact = Contacts.normalize = function (input) {
        input = input || {};
        var publicKeyHex = String(input.nostrPubkey || input.publicKeyHex || input.pubkey || '').trim().toLowerCase();
        if (!publicKeyPattern.test(publicKeyHex)) {
            throw new Error('INVALID_POSTFIAT_CONTACT_PUBLIC_KEY');
        }
        var walletAddress = String(input.walletAddress || '').trim();
        var relays = normalizeRelayList(input.relays);
        var label = String(input.label || walletAddress || publicKeyHex.slice(0, 12)).trim();
        var contact = {
            id: walletAddress || publicKeyHex,
            label: label.slice(0, 80),
            publicKeyHex: publicKeyHex,
            relays: relays,
            updatedAt: new Date().toISOString()
        };
        if (walletAddress) { contact.walletAddress = walletAddress; }
        return copyPin(contact, input);
    };

    Contacts.toRecipient = function (contact) {
        var normalized = normalizeContact(contact);
        var recipient = {
            publicKeyHex: normalized.publicKeyHex,
            relays: normalized.relays
        };
        if (normalized.walletAddress) {
            recipient.walletAddress = normalized.walletAddress;
        }
        return copyPin(recipient, normalized);
    };

    Contacts.getLabel = function (contact) {
        return contact.walletAddress || contact.label || contact.publicKeyHex.slice(0, 12);
    };

    var matchesContact = function (contact, id) {
        var normalizedId = String(id || '').trim().toLowerCase();
        if (!normalizedId) { return false; }
        return [
            contact.id,
            contact.walletAddress,
            contact.publicKeyHex,
            contact.label
        ].filter(Boolean).some(function (value) {
            return String(value).trim().toLowerCase() === normalizedId;
        });
    };

    Contacts.list = function (common, cb) {
        common.getAttribute(ATTR_PATH, function (err, val) {
            if (err) { return void cb(err); }
            var contacts = Array.isArray(val) ? val : [];
            cb(void 0, contacts.map(function (contact) {
                try {
                    return normalizeContact(contact);
                } catch (e) {
                    return null;
                }
            }).filter(Boolean).sort(function (a, b) {
                return Contacts.getLabel(a).localeCompare(Contacts.getLabel(b));
            }));
        });
    };

    var upsert = function (common, input, cb, pinDirectory) {
        cb = cb || function () {};
        var raw = input || {};
        var contact;
        var directory = raw.version === 2 ? raw : null;
        try {
            contact = normalizeContact({
                walletAddress: raw.walletAddress, publicKeyHex: raw.nostrPubkey || raw.publicKeyHex || raw.pubkey,
                relays: raw.relays, label: raw.label
            });
        } catch (err) {
            return void cb(err);
        }
        Contacts.list(common, function (err, contacts) {
            if (err) { return void cb(err); }
            var existing = contacts.find(function (entry) {
                if (contact.walletAddress && entry.walletAddress) { return entry.walletAddress === contact.walletAddress; }
                return entry.publicKeyHex === contact.publicKeyHex;
            });
            if (existing) {
                if (!contact.walletAddress) { contact.walletAddress = existing.walletAddress; }
                if (!raw.label) { contact.label = existing.label; }
                if (!contact.relays.length) { contact.relays = existing.relays; }
                contact = copyPin(normalizeContact(contact), existing);
            }
            var save = function (pin) {
                copyPin(contact, pin);
                if (existing) { contacts[contacts.indexOf(existing)] = contact; }
                else { contacts.push(contact); }
                contacts.sort(function (a, b) {
                    return Contacts.getLabel(a).localeCompare(Contacts.getLabel(b));
                });
                common.setAttribute(ATTR_PATH, contacts, function (setErr) {
                    cb(setErr, contact);
                });
            };
            if (!directory) { return void save(); }
            if (typeof pinDirectory !== 'function') { return void cb(new Error('E_NOSTR_PQ_KEYS_REQUIRED')); }
            pinDirectory(directory, existing && existing.pinnedPqKeyId ? existing : undefined).then(save, cb);
        });
    };

    Contacts.upsert = function (common, input, cb) {
        if (input && input.version === 2) {
            require(['/common/postfiat-private-share.bundle.js'], function () {
                upsert(common, input, cb, window.PostFiatPrivateShare && window.PostFiatPrivateShare.pinNostrInboxDirectory);
            }, cb);
            return;
        }
        upsert(common, input, cb);
    };

    Contacts.find = function (common, id, cb) {
        cb = cb || function () {};
        Contacts.list(common, function (err, contacts) {
            if (err) { return void cb(err); }
            cb(void 0, contacts.find(function (contact) {
                return matchesContact(contact, id);
            }) || null);
        });
    };

    Contacts.remove = function (common, id, cb) {
        cb = cb || function () {};
        Contacts.list(common, function (err, contacts) {
            if (err) { return void cb(err); }
            common.setAttribute(ATTR_PATH, contacts.filter(function (contact) {
                return !matchesContact(contact, id);
            }), cb);
        });
    };

    return Contacts;
});
