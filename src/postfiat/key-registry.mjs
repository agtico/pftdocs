// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

export const MESSAGE_KEY_X25519_PREFIX = 'ED';
export const DOMAIN_X25519_PREFIX = 'x25519:';
export const X25519_PUBLIC_KEY_BYTES = 32;
export const X25519_PUBLIC_KEY_HEX_LENGTH = X25519_PUBLIC_KEY_BYTES * 2;
export const DEFAULT_PFTL_NETWORK_ID = 2025;
export const PQ_KEY_ANCHOR_PREFIX = 'pqk1';
export const PQ_KEY_ID_LENGTH = 64;
export const XRPL_DID_FIELD_MAX_BYTES = 256;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const isHex = (value) => /^[0-9a-f]+$/iu.test(value);
const walletAddressPattern = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const cidV1Pattern = /^(?:b[a-z2-7]{16,128}|k[0-9a-z]{16,128}|z[1-9A-HJ-NP-Za-km-z]{16,128}|f[0-9a-f]{32,128})$/u;
const pqKeyIdPattern = /^[A-Za-z0-9_-]{64}$/u;

export const isWalletAddress = (value) =>
    typeof value === 'string' && walletAddressPattern.test(value);

export const normalizeNetworkId = (value, fallback = DEFAULT_PFTL_NETWORK_ID) => {
    const parsed = Number.parseInt(String(value), 10);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 4294967295) {
        return parsed;
    }
    return fallback;
};

const bytesToBase64 = (bytes) => {
    const normalized = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(normalized).toString('base64');
    }
    let binary = '';
    for (let i = 0; i < normalized.length; i += 1) {
        binary += String.fromCharCode(normalized[i]);
    }
    return btoa(binary);
};

const base64ToBytes = (value) => {
    if (typeof Buffer !== 'undefined') {
        return new Uint8Array(Buffer.from(value, 'base64'));
    }
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
};

export const normalizeX25519PublicKeyHex = (value) => {
    const normalized = String(value || '').trim().toUpperCase();
    if (normalized.length !== X25519_PUBLIC_KEY_HEX_LENGTH || !isHex(normalized)) {
        throw new Error('INVALID_X25519_PUBLIC_KEY_HEX');
    }
    return normalized;
};

export const x25519PublicKeyHexToBase64 = (hex) => {
    const normalized = normalizeX25519PublicKeyHex(hex);
    const bytes = new Uint8Array(X25519_PUBLIC_KEY_BYTES);
    for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
    }
    return bytesToBase64(bytes);
};

export const x25519PublicKeyBase64ToHex = (base64) => {
    const bytes = base64ToBytes(String(base64 || '').trim());
    if (bytes.length !== X25519_PUBLIC_KEY_BYTES) {
        throw new Error('INVALID_X25519_PUBLIC_KEY_BASE64');
    }
    return Array.from(bytes)
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('')
        .toUpperCase();
};

export const parseMessageKeyX25519 = (messageKey) => {
    const normalized = String(messageKey || '').trim().toUpperCase();
    if (!normalized) { return null; }
    if (!normalized.startsWith(MESSAGE_KEY_X25519_PREFIX)) { return null; }
    const keyHex = normalized.slice(MESSAGE_KEY_X25519_PREFIX.length);
    return {
        source: 'messageKey',
        publicKeyHex: normalizeX25519PublicKeyHex(keyHex),
        publicKeyBase64: x25519PublicKeyHexToBase64(keyHex),
    };
};

export const parseDomainX25519 = (domain) => {
    const text = String(domain || '').trim();
    const match = text.match(/(?:^|[;\s])x25519:([A-Za-z0-9+/=]{43,44})(?:$|[;\s])/u);
    if (!match) { return null; }
    const publicKeyHex = x25519PublicKeyBase64ToHex(match[1]);
    return {
        source: 'domain',
        publicKeyHex,
        publicKeyBase64: bytesToBase64(base64ToBytes(match[1])),
    };
};

export const selectRecipientX25519Key = ({ messageKey, domain } = {}) => {
    const fromMessageKey = parseMessageKeyX25519(messageKey);
    if (fromMessageKey) { return fromMessageKey; }
    return parseDomainX25519(domain);
};

export const buildMessageKeyValue = (x25519PublicKeyHex) =>
    `${MESSAGE_KEY_X25519_PREFIX}${normalizeX25519PublicKeyHex(x25519PublicKeyHex)}`;

export const buildDomainValue = (x25519PublicKeyBase64) =>
    `${DOMAIN_X25519_PREFIX}${bytesToBase64(base64ToBytes(x25519PublicKeyBase64))}`;

export const buildMessageKeyAccountSet = ({
    account,
    x25519PublicKeyHex,
    networkId,
} = {}) => {
    if (!isWalletAddress(account)) {
        throw new Error('INVALID_ACCOUNT_WALLET');
    }
    const tx = {
        TransactionType: 'AccountSet',
        Account: account,
        MessageKey: buildMessageKeyValue(x25519PublicKeyHex),
    };
    const normalizedNetworkId = normalizeNetworkId(networkId, null);
    if (normalizedNetworkId !== null) {
        tx.NetworkID = normalizedNetworkId;
    }
    return tx;
};

// ---------------------------------------------------------------------------
// §5.3.2 Non-Colliding PQ Key Bundle Anchoring (`pqk1:<cid-v1>:<pqKeyId>`)
// ---------------------------------------------------------------------------

const utf8ToHexUpper = (text) => {
    const bytes = textEncoder.encode(String(text));
    let out = '';
    for (let i = 0; i < bytes.length; i += 1) {
        out += bytes[i].toString(16).padStart(2, '0');
    }
    return out.toUpperCase();
};

const hexToUtf8Strict = (hex) => {
    const text = String(hex || '').trim();
    if (!text || text.length % 2 !== 0 || !isHex(text)) {
        return null;
    }
    const bytes = new Uint8Array(text.length / 2);
    for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
    }
    try {
        return textDecoder.decode(bytes);
    } catch (_) {
        return null;
    }
};

export const isValidCidV1 = (cid) =>
    typeof cid === 'string' && cidV1Pattern.test(cid);

export const isValidPqKeyId = (pqKeyId) =>
    typeof pqKeyId === 'string' && pqKeyIdPattern.test(pqKeyId);

export const buildPqKeyAnchor = ({ cid, pqKeyId } = {}) => {
    const normalizedCid = typeof cid === 'string' ? cid.trim() : '';
    const normalizedKeyId = typeof pqKeyId === 'string' ? pqKeyId.trim() : '';
    if (!isValidCidV1(normalizedCid)) {
        throw new Error('INVALID_PQ_ANCHOR_CID');
    }
    if (!isValidPqKeyId(normalizedKeyId)) {
        throw new Error('INVALID_PQ_KEY_ID');
    }
    const anchor = `${PQ_KEY_ANCHOR_PREFIX}:${normalizedCid}:${normalizedKeyId}`;
    if (textEncoder.encode(anchor).length > XRPL_DID_FIELD_MAX_BYTES) {
        throw new Error('PQ_ANCHOR_TOO_LONG');
    }
    return anchor;
};

export const parsePqKeyAnchor = (value) => {
    if (typeof value !== 'string') { return null; }
    const trimmed = value.trim();
    if (!trimmed) { return null; }
    const parts = trimmed.split(':');
    if (parts.length !== 3) { return null; }
    const [scheme, cid, pqKeyId] = parts;
    if (scheme !== PQ_KEY_ANCHOR_PREFIX) { return null; }
    if (!isValidCidV1(cid) || !isValidPqKeyId(pqKeyId)) { return null; }
    if (textEncoder.encode(trimmed).length > XRPL_DID_FIELD_MAX_BYTES) {
        return null;
    }
    return {
        scheme,
        cid,
        pqKeyId,
        anchor: trimmed,
    };
};

export const isValidPqKeyAnchor = (value) => Boolean(parsePqKeyAnchor(value));

const encodeDidFieldHex = (value, errorCode) => {
    const text = String(value);
    const bytes = textEncoder.encode(text);
    if (bytes.length === 0 || bytes.length > XRPL_DID_FIELD_MAX_BYTES) {
        throw new Error(errorCode);
    }
    return utf8ToHexUpper(text);
};

/**
 * Builds an XRPL XLS-40 `DIDSet` transaction anchoring `pqk1:<cid-v1>:<pqKeyId>`.
 * Never modifies or collides with `AccountSet.Domain`.
 */
export const buildPqKeyDidSet = ({
    account,
    cid,
    pqKeyId,
    anchor,
    field = 'Data',
    uri,
    didDocument,
    networkId,
} = {}) => {
    if (!isWalletAddress(account)) {
        throw new Error('INVALID_ACCOUNT_WALLET');
    }
    if (field !== 'Data' && field !== 'URI') {
        throw new Error('INVALID_DID_ANCHOR_FIELD');
    }
    let anchorValue;
    if (anchor !== undefined) {
        const parsed = parsePqKeyAnchor(anchor);
        if (!parsed) {
            throw new Error('INVALID_PQ_KEY_ANCHOR');
        }
        anchorValue = parsed.anchor;
    } else {
        anchorValue = buildPqKeyAnchor({ cid, pqKeyId });
    }

    const tx = {
        TransactionType: 'DIDSet',
        Account: account,
        [field]: encodeDidFieldHex(anchorValue, 'PQ_ANCHOR_TOO_LONG'),
    };
    if (field === 'Data' && uri !== undefined && uri !== null && uri !== '') {
        tx.URI = encodeDidFieldHex(uri, 'INVALID_DID_URI');
    }
    if (didDocument !== undefined && didDocument !== null && didDocument !== '') {
        tx.DIDDocument = encodeDidFieldHex(didDocument, 'INVALID_DID_DOCUMENT');
    }
    const normalizedNetworkId = normalizeNetworkId(networkId, null);
    if (normalizedNetworkId !== null) {
        tx.NetworkID = normalizedNetworkId;
    }
    return tx;
};

/**
 * Parses a `pqk1:<cid-v1>:<pqKeyId>` anchor from an XRPL XLS-40 `DID` ledger
 * object or `DIDSet` transaction (`Data` preferred over `URI`).
 */
export const parsePqKeyFromDidObject = (didObject) => {
    if (!didObject || typeof didObject !== 'object') { return null; }
    const target = didObject.node && typeof didObject.node === 'object'
        ? didObject.node
        : didObject;
    const candidates = [
        { source: 'did.Data', raw: target.Data },
        { source: 'did.URI', raw: target.URI },
    ];
    for (let i = 0; i < candidates.length; i += 1) {
        const candidate = candidates[i];
        if (typeof candidate.raw !== 'string' || !candidate.raw.trim()) {
            continue;
        }
        const decoded = hexToUtf8Strict(candidate.raw);
        if (!decoded) { continue; }
        const parsed = parsePqKeyAnchor(decoded);
        if (parsed) {
            return {
                source: candidate.source,
                ...parsed,
            };
        }
    }
    return null;
};

const stripTomlComment = (line) => {
    let inDouble = false;
    let inSingle = false;
    let escaped = false;
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (inDouble) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inDouble = false;
            }
        } else if (inSingle) {
            if (ch === '\'') {
                inSingle = false;
            }
        } else if (ch === '"') {
            inDouble = true;
        } else if (ch === '\'') {
            inSingle = true;
        } else if (ch === '#') {
            return line.slice(0, i);
        }
    }
    return line;
};

const parseTomlStringValue = (rawValue) => {
    const trimmed = String(rawValue || '').trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
        try {
            return JSON.parse(trimmed);
        } catch (_) {
            return null;
        }
    }
    if (trimmed.length >= 2 && trimmed.startsWith('\'') && trimmed.endsWith('\'')) {
        return trimmed.slice(1, -1);
    }
    return null;
};

const escapeTomlBasicString = (value) =>
    JSON.stringify(String(value));

const parseTomlKeyValue = (cleanedLine) => {
    const eqIndex = cleanedLine.indexOf('=');
    if (eqIndex <= 0) { return null; }
    const key = cleanedLine.slice(0, eqIndex).trim();
    if (!/^[A-Za-z0-9_-]+$/u.test(key)) { return null; }
    const rawValue = cleanedLine.slice(eqIndex + 1).trim();
    return { key, rawValue };
};

/**
 * Parses `[[ACCOUNTS]]` `pq_key_bundle` entries from `/.well-known/xrp-ledger.toml`.
 */
export const parseXrpLedgerTomlPqBundles = (tomlText) => {
    if (typeof tomlText !== 'string' || !tomlText.trim()) {
        return [];
    }
    const lines = tomlText.replace(/\r\n/g, '\n').split('\n');
    const sections = [];
    let current = null;

    for (let i = 0; i < lines.length; i += 1) {
        const cleaned = stripTomlComment(lines[i]).trim();
        if (!cleaned) { continue; }
        if (cleaned.startsWith('[[')) {
            const match = cleaned.match(/^\[\[\s*([A-Za-z0-9_.-]+)\s*\]\]$/u);
            if (match && match[1] === 'ACCOUNTS') {
                current = {};
                sections.push(current);
            } else {
                current = null;
            }
            continue;
        }
        if (cleaned.startsWith('[')) {
            current = null;
            continue;
        }
        if (!current) { continue; }
        const kv = parseTomlKeyValue(cleaned);
        if (!kv) { continue; }
        const strValue = parseTomlStringValue(kv.rawValue);
        if (strValue !== null) {
            current[kv.key] = strValue;
        }
    }

    const entries = [];
    for (let i = 0; i < sections.length; i += 1) {
        const section = sections[i];
        if (!isWalletAddress(section.address)) { continue; }
        const parsed = parsePqKeyAnchor(section.pq_key_bundle);
        if (!parsed) { continue; }
        entries.push({
            source: 'xrp-ledger.toml',
            address: section.address,
            desc: section.desc || null,
            ...parsed,
        });
    }
    return entries;
};

export const findXrpLedgerTomlPqBundle = (tomlText, walletAddress) => {
    if (!isWalletAddress(walletAddress)) { return null; }
    const entries = parseXrpLedgerTomlPqBundles(tomlText);
    return entries.find((entry) => entry.address === walletAddress) || null;
};

export const formatXrpLedgerTomlAccountEntry = ({
    address,
    cid,
    pqKeyId,
    anchor,
    desc,
    extraFields,
} = {}) => {
    if (!isWalletAddress(address)) {
        throw new Error('INVALID_ACCOUNT_WALLET');
    }
    let anchorValue;
    if (anchor !== undefined) {
        const parsed = parsePqKeyAnchor(anchor);
        if (!parsed) {
            throw new Error('INVALID_PQ_KEY_ANCHOR');
        }
        anchorValue = parsed.anchor;
    } else {
        anchorValue = buildPqKeyAnchor({ cid, pqKeyId });
    }

    const lines = [
        '[[ACCOUNTS]]',
        `address = ${escapeTomlBasicString(address)}`,
    ];
    if (typeof desc === 'string' && desc.trim()) {
        lines.push(`desc = ${escapeTomlBasicString(desc.trim())}`);
    }
    lines.push(`pq_key_bundle = ${escapeTomlBasicString(anchorValue)}`);

    if (extraFields && typeof extraFields === 'object') {
        const keys = Object.keys(extraFields);
        for (let i = 0; i < keys.length; i += 1) {
            const key = keys[i];
            if (key === 'address' || key === 'desc' || key === 'pq_key_bundle') {
                continue;
            }
            if (!/^[A-Za-z0-9_-]+$/u.test(key)) {
                throw new Error('INVALID_TOML_FIELD_KEY');
            }
            const val = extraFields[key];
            if (typeof val === 'string') {
                lines.push(`${key} = ${escapeTomlBasicString(val)}`);
            } else if (typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) {
                lines.push(`${key} = ${String(val)}`);
            }
        }
    }
    return `${lines.join('\n')}\n`;
};

/**
 * Inserts or updates `pq_key_bundle` for `address` in `xrp-ledger.toml`
 * while preserving all unrelated sections and fields.
 */
export const upsertXrpLedgerTomlPqBundle = (tomlText, {
    address,
    cid,
    pqKeyId,
    anchor,
    desc,
} = {}) => {
    if (!isWalletAddress(address)) {
        throw new Error('INVALID_ACCOUNT_WALLET');
    }
    let anchorValue;
    if (anchor !== undefined) {
        const parsed = parsePqKeyAnchor(anchor);
        if (!parsed) {
            throw new Error('INVALID_PQ_KEY_ANCHOR');
        }
        anchorValue = parsed.anchor;
    } else {
        anchorValue = buildPqKeyAnchor({ cid, pqKeyId });
    }

    const source = typeof tomlText === 'string' ? tomlText.replace(/\r\n/g, '\n') : '';
    if (!source.trim()) {
        return formatXrpLedgerTomlAccountEntry({ address, anchor: anchorValue, desc });
    }

    const lines = source.split('\n');
    const blocks = [];
    let current = null;
    for (let i = 0; i < lines.length; i += 1) {
        const cleaned = stripTomlComment(lines[i]).trim();
        if (cleaned.startsWith('[[')) {
            if (current) { current.end = i; }
            const match = cleaned.match(/^\[\[\s*([A-Za-z0-9_.-]+)\s*\]\]$/u);
            if (match && match[1] === 'ACCOUNTS') {
                current = { start: i, end: lines.length, address: null, pqLine: -1 };
                blocks.push(current);
            } else {
                current = null;
            }
            continue;
        }
        if (cleaned.startsWith('[')) {
            if (current) { current.end = i; }
            current = null;
            continue;
        }
        if (!current || !cleaned) { continue; }
        const kv = parseTomlKeyValue(cleaned);
        if (!kv) { continue; }
        if (kv.key === 'address') {
            current.address = parseTomlStringValue(kv.rawValue);
        } else if (kv.key === 'pq_key_bundle') {
            current.pqLine = i;
        }
    }

    const targetBlock = blocks.find((block) => block.address === address);
    const pqLineText = `pq_key_bundle = ${escapeTomlBasicString(anchorValue)}`;
    if (targetBlock) {
        const updated = lines.slice();
        if (targetBlock.pqLine >= 0) {
            updated[targetBlock.pqLine] = pqLineText;
        } else {
            let insertAt = targetBlock.end;
            while (insertAt > targetBlock.start + 1 && !updated[insertAt - 1].trim()) {
                insertAt -= 1;
            }
            updated.splice(insertAt, 0, pqLineText);
        }
        const joined = updated.join('\n');
        return joined.endsWith('\n') ? joined : `${joined}\n`;
    }

    const trimmedEnd = source.replace(/\s+$/u, '');
    const entry = formatXrpLedgerTomlAccountEntry({ address, anchor: anchorValue, desc });
    return `${trimmedEnd}\n\n${entry}`;
};

/**
 * Selects the PQ key bundle anchor for a recipient, preferring on-chain XLS-40
 * `DIDSet` over `/.well-known/xrp-ledger.toml`. Never reads `AccountSet.Domain`.
 */
export const selectRecipientPqKeyAnchor = ({
    didObject,
    xrpLedgerToml,
    walletAddress,
} = {}) => {
    const fromDid = parsePqKeyFromDidObject(didObject);
    if (fromDid) { return fromDid; }
    if (xrpLedgerToml && walletAddress) {
        return findXrpLedgerTomlPqBundle(xrpLedgerToml, walletAddress);
    }
    return null;
};
