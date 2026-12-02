// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

import * as pad from '../src/common/pqc-pad-crypto.mjs';
import { createReplayCache } from '../src/common/pqc-envelope.mjs';
import { deriveNostrPqKeys, normalizeNostrRelayList } from '../src/postfiat/nostr-identity.mjs';
import { buildPrivateShareGiftWrap, getNostrPublicKeyHex, signNostrEvent,
    unwrapPrivateShareGiftWrap, verifyNostrEvent } from '../src/postfiat/nostr-private-share.mjs';
import { PRIVATE_SHARE_ENVELOPE_VERSION } from '../src/postfiat/live-pad-share.mjs';
import { publishNostrEventToRelay, fetchNostrEventsFromRelay } from '../src/postfiat/nostr-relay-client.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);

async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return '127.0.0.1:' + server.address().port;
}

async function stop(server, sockets) {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise(resolve => sockets.close(resolve));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
}

async function until(check, description, timeout = 12000) {
    const deadline = performance.now() + timeout;
    do {
        const value = await check();
        if (value) return value;
        await delay(25);
    } while (performance.now() < deadline);
    throw Error('Timed out waiting for ' + description);
}

// Chrome's debugging pipe uses NUL-delimited CDP JSON on inherited descriptors.
async function chromium() {
    const profile = await mkdtemp(path.join(tmpdir(), 'pftdocs-cdp-'));
    const child = spawn('/usr/bin/google-chrome', ['--headless=new',
        '--disable-dev-shm-usage', '--no-first-run', '--disable-background-networking',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows', '--remote-debugging-pipe',
        '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
    const pending = new Map();
    let id = 0, buffer = '', logs = '', failure;
    child.stderr.on('data', data => { logs = (logs + data).slice(-2000); });
    const fail = err => {
        failure = err;
        for (const { reject } of pending.values()) reject(err);
        pending.clear();
    };
    child.on('error', fail);
    child.stdio[3].on('error', fail);
    const closed = new Promise(resolve => child.once('close', code => {
        fail(Error('Chrome exited (' + code + '): ' + logs));
        resolve();
    }));
    child.stdio[4].setEncoding('utf8').on('data', chunk => {
        const packets = (buffer + chunk).split('\0');
        buffer = packets.pop();
        for (const packet of packets) {
            const reply = JSON.parse(packet);
            const request = pending.get(reply.id);
            if (!request) continue;
            pending.delete(reply.id);
            if (reply.error) request.reject(Error(reply.error.message));
            else request.resolve(reply.result);
        }
    });
    function call(method, params = {}, sessionId) {
        if (failure) return Promise.reject(failure);
        const rid = ++id;
        let timeout;
        return new Promise((resolve, reject) => {
            pending.set(rid, { resolve, reject });
            timeout = setTimeout(() => reject(Error('CDP timed out: ' + method)), 15000);
            child.stdio[3].write(JSON.stringify({ id: rid, method, params, sessionId }) + '\0');
        }).finally(() => { clearTimeout(timeout); pending.delete(rid); });
    }
    async function page(url) {
        const { browserContextId } = await call('Target.createBrowserContext');
        const { targetId } = await call('Target.createTarget', { url: 'about:blank', browserContextId });
        const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
        await call('Page.navigate', { url }, sessionId);
        return async expression => {
            const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
            if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
            return r.result.value;
        };
    }
    return { page, async close() {
        if (!failure) await call('Browser.close').catch(() => child.kill('SIGKILL'));
        await closed;
        await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } };
}

const assets = new Map([
    ['/common/postfiat-pqc.bundle.js', 'www/common/postfiat-pqc.bundle.js'],
    ['/components/chainpad/chainpad.dist.js', 'node_modules/chainpad/chainpad.dist.js'],
    ['/require.js', 'node_modules/requirejs/require.js'],
    ['/common/common-hash.js', 'src/common/common-hash.js'],
    ['/common/common-util.js', 'src/common/common-util.js'],
    ['/common/common-signing-keys.js', 'src/common/common-signing-keys.js'],
    ['/components/chainpad-crypto/crypto.js', 'www/components/chainpad-crypto/crypto.js'],
    ['/components/tweetnacl/nacl-fast.min.js', 'node_modules/tweetnacl/nacl-fast.min.js'],
    ['/components/tweetnacl-util/nacl-util.min.js', 'node_modules/tweetnacl-util/nacl-util.min.js'],
    ['/common/sframe-chainpad-netflux-outer.js', 'www/common/sframe-chainpad-netflux-outer.js'],
]);

// This function runs in each isolated browser page. Only editors get the edit URL.
function browserPeer() {
    window.ready = new Promise((resolve, reject) => require([
        '/common/common-hash.js', '/components/chainpad-crypto/crypto.js',
        '/common/sframe-chainpad-netflux-outer.js',
    ], (Hash, Crypto, Outer) => {
        try {
            const secret = Hash.getSecrets('pad', location.hash.slice(1));
            const role = new URLSearchParams(location.search).get('role');
            const cryptor = Crypto.createEncryptor(secret.keys);
            const socket = new WebSocket('ws://' + location.host + '/' + secret.channel + '/' + role);
            const element = document.querySelector('pre');
            const rendered = {}, edited = {}, sent = {}, rejected = [];
            const at = () => performance.timeOrigin + performance.now();
            const adapter = Outer.createPqcChainPadAdapter({
                ChainPad: window.ChainPad, crypto: cryptor, version: secret.version,
                chainpadConfig: { userName: role },
            });
            const cp = adapter.chainpad;
            let ack;
            function render() {
                element.textContent = cp.getUserDoc();
                const time = at();
                for (const token of element.textContent.match(/\[\d+\]/g) || []) rendered[token] ??= time;
            }
            adapter.onWireMessage(({ wire }, cb) => {
                ack = cb;
                const time = at();
                for (const token of cp.getUserDoc().match(/\[\d+\]/g) || []) sent[token] ??= time;
                socket.send(JSON.stringify({ wire }));
            });
            socket.onerror = () => reject(Error('pad socket failed'));
            socket.onmessage = ({ data }) => {
                const m = JSON.parse(data);
                try {
                    if (m.ack) ack();
                    else adapter.receiveWire(m.wire, m.bundle);
                    render();
                } catch (err) {
                    rejected.push(err.code || String(err));
                }
            };
            window.peer = {
                start() { if (role !== 'viewer') cp.start(); },
                insert(text, front) {
                    if (!cryptor.encrypt) throw Error('read-only page');
                    edited[text] = at();
                    cp.change(front ? 0 : cp.getUserDoc().length, 0, text);
                    render();
                },
                snapshot: () => ({ doc: element.textContent, auth: cp.getAuthDoc(), rendered,
                    edited, sent, rejected, writable: Boolean(cryptor.encrypt), sync: cp._.config.avgSyncMilliseconds }),
            };
            socket.onopen = () => resolve(true);
        } catch (err) { reject(err); }
    }, reject));
}

const html = '<!DOCTYPE html><meta charset="utf-8"><pre></pre>' +
    ['components/tweetnacl/nacl-fast.min.js', 'components/tweetnacl-util/nacl-util.min.js',
        'common/postfiat-pqc.bundle.js', 'components/chainpad/chainpad.dist.js', 'require.js']
        .map(src => '<script src="/' + src + '"></script>').join('') +
    '<script>(' + browserPeer.toString() + ')();</script>';

export async function runBrowserSmoke() {
    const keys = pad.deriveDocumentEditKeys({ urlSuite: '4h', editSeed: randomBytes(32) });
    const honestBundle = Buffer.from(keys.validateKeyBundle).toString('base64');
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname === '/pad/') return res.end(html);
        const asset = assets.get(url.pathname);
        if (!asset) { res.writeHead(404); return res.end(); }
        try {
            res.setHeader('Content-Type', 'application/javascript');
            res.end(await readFile(path.join(root, asset)));
        } catch (err) { res.writeHead(500); res.end(err.message); }
    });
    const sockets = new WebSocketServer({ server });
    const peers = new Map();
    const wires = [];
    let relayError;
    sockets.on('connection', (ws, req) => {
        const [, channel, role] = req.url.split('/');
        if (channel !== keys.chanIdHex || !['A', 'B', 'viewer'].includes(role) || peers.has(role)) {
            return ws.close(1008);
        }
        peers.set(role, ws);
        ws.on('message', data => {
            try {
                assert.notEqual(role, 'viewer');
                const { wire } = JSON.parse(data);
                pad.verifyChainpadFrameSignature({ frame: wire, suiteId: 1, channelId: channel,
                    validateKeyBundle: keys.validateKeyBundle, vkCommit: keys.vkCommit });
                wires.push(wire);
                ws.send(JSON.stringify({ ack: true }));
                for (const other of peers.values()) {
                    if (other !== ws) other.send(JSON.stringify({ wire, bundle: honestBundle }));
                }
            } catch (err) { relayError = err; }
        });
    });
    const host = await listen(server);
    let browser;
    try {
        browser = await chromium();
        const edit = '/4h/pad/edit/' + keys.editKeyStr + '/';
        const view = '/4h/pad/view/' + keys.viewKeyStr + '/' + keys.vkCommit + '/';
        const pages = await Promise.all(['A', 'B', 'viewer'].map(role =>
            browser.page('http://' + host + '/pad/?role=' + role + '#' + (role === 'viewer' ? view : edit))));
        await Promise.all(pages.map(async evaluate => {
            await until(() => evaluate('typeof window.ready !== "undefined"'), 'browser scripts');
            await evaluate('ready');
        }));
        const snapshots = () => Promise.all(pages.map(evaluate => evaluate('peer.snapshot()')));
        const initial = await snapshots();
        assert.deepEqual(initial.map(s => s.sync), [500, 500, 500]);
        assert.deepEqual(initial.map(s => s.writable), [true, true, false]);

        // Both peers edit offset zero on the same base before either scheduler starts.
        await Promise.all([pages[0]('peer.insert("alpha", true)'), pages[1]('peer.insert("beta", true)')]);
        await Promise.all(pages.map(evaluate => evaluate('peer.start()')));
        const converged = async predicate => {
            if (relayError) throw relayError;
            const states = await snapshots();
            for (const state of states) assert.deepEqual(state.rejected, []);
            const doc = states[2].doc;
            return predicate(doc) && states.every(s => s.doc === doc && s.auth === doc) && states;
        };
        await until(() => converged(doc => ['alphabeta', 'betaalpha'].includes(doc)), 'overlapping edits');

        // Continuous typing across both editors. Preserve every sample, including coalesced
        // edits, scheduler waits, and any OT rebase. No explicit sync or clock manipulation.
        const count = 224;
        for (let i = 0; i < count; i++) {
            await pages[i % 2]('peer.insert("[' + i + ']", ' + (i % 2 === 0) + ')');
            await delay(120);
        }
        const tokens = Array.from({ length: count }, (_, i) => '[' + i + ']');
        const states = await until(() => converged(doc => tokens.every(t => doc.includes(t))), 'burst convergence');
        const expectedTokens = [...tokens].sort();
        assert.deepEqual(states[2].doc.match(/\[\d+\]/g).sort(), expectedTokens);
        assert.ok(['alphabeta', 'betaalpha'].includes(states[2].doc.replace(/\[\d+\]/g, '')));
        // After the timed burst, an independent test reader audits every accepted wire.
        let checkpoints = 0, wireOverheadBytes;
        for (const frame of wires) {
            const opened = pad.openChainpadFrame({ frame, suiteId: 1, channelId: keys.chanIdHex,
                contentKey: keys.contentKey, validateKeyBundle: keys.validateKeyBundle, vkCommit: keys.vkCommit });
            const bytes = Buffer.from(frame, 'base64');
            wireOverheadBytes = bytes.length - Buffer.byteLength(opened.plaintext);
            assert.equal(wireOverheadBytes, 4753);
            assert.equal(bytes[0], JSON.parse(opened.plaintext)[0] === 4 ? 2 : 1);
            if (bytes[0] === 2) checkpoints++;
        }
        assert.ok(checkpoints > 0, 'no native checkpoint observed');
        const times = [];
        const wireToRenderTimes = [];
        for (const [i, token] of tokens.entries()) {
            const writer = i % 2;
            const sentAt = states[writer].sent[token];
            for (const reader of [1 - writer, 2]) {
                const elapsed = states[reader].rendered[token] - states[writer].edited[token];
                assert.ok(Number.isFinite(elapsed) && elapsed >= 0, 'missing remote DOM timestamp for ' + token);
                times.push(elapsed);
                if (Number.isFinite(sentAt)) {
                    wireToRenderTimes.push(Math.max(0, states[reader].rendered[token] - sentAt));
                }
            }
        }
        // Deliver two fixed negative verification fixtures only to this disposable viewer.
        const wrongBundle = pad.deriveDocumentEditKeys({ urlSuite: '4h', editSeed: randomBytes(32) }).validateKeyBundle;
        const lastWire = wires.at(-1);
        const invalid = Buffer.from(lastWire, 'base64');
        invalid[invalid.length - 1] ^= 1;
        const viewer = peers.get('viewer');
        viewer.send(JSON.stringify({ wire: invalid.toString('base64'), bundle: honestBundle }));
        viewer.send(JSON.stringify({ wire: lastWire, bundle: Buffer.from(wrongBundle).toString('base64') }));
        await until(async () => {
            const s = await pages[2]('peer.snapshot()');
            if (s.rejected.length < 2) return false;
            assert.deepEqual(s.rejected, ['E_INVALID_MSG', 'E_VALIDATE_KEY_MISMATCH']);
            assert.equal(s.doc, states[2].doc);
            assert.equal(s.auth, states[2].auth);
            return true;
        }, 'viewer rejection');
        times.sort((a, b) => a - b);
        wireToRenderTimes.sort((a, b) => a - b);
        const percentile = (arr, p) => arr.length ? arr[Math.ceil(arr.length * p) - 1] : 0;
        return { editorAConverged: true, editorBConverged: true, viewerConverged: true,
            avgSyncMilliseconds: initial[0].sync, frames: wires.length, checkpoints, remoteRenderSamples: times.length,
            p50Ms: percentile(times, 0.5), p95Ms: percentile(times, 0.95),
            cryptoTransportP95Ms: percentile(wireToRenderTimes, 0.95), wireOverheadBytes };
    } finally {
        try { await browser?.close(); } finally { await stop(server, sockets); }
    }
}

function firstContact() {
    const identity = () => deriveNostrPqKeys({ nostrSigRoot: randomBytes(32),
        nostrKemRoot: randomBytes(32), kemEpoch: 1 });
    const sender = identity(), recipient = identity();
    const secret = () => randomBytes(32).toString('hex');
    const recipientPrivateKeyHex = secret(), wrapperPrivateKeyHex = secret();
    const href = '/pad/#/4h/pad/edit/' + randomBytes(32).toString('base64url') + '/';
    const { giftWrap } = buildPrivateShareGiftWrap({ senderPrivateKeyHex: secret(),
        recipientPublicKeyHex: getNostrPublicKeyHex(recipientPrivateKeyHex), wrapperPrivateKeyHex,
        senderPqKeys: sender, recipientBundle: recipient.bundle, includeSenderBundle: true,
        payload: { href, title: 'Disposable relay verification' } });
    // NIP-44 ciphertext lengths are bucketed. Size the signed NIP-01 event itself
    // with a public padding tag; the EVENT command adds another ten bytes.
    const tag = ['padding', ''];
    const outer = { ...giftWrap, tags: [...giftWrap.tags, tag] };
    tag[1] = 'x'.repeat(40960 - Buffer.byteLength(JSON.stringify(outer)));
    const event = signNostrEvent(outer, wrapperPrivateKeyHex);
    assert.equal(Buffer.byteLength(JSON.stringify(event)), 40960);
    assert.equal(event.kind, 1059);
    function verifyFetched(fetched) {
        assert.deepEqual(fetched, event);
        const { envelope } = unwrapPrivateShareGiftWrap({ giftWrap: fetched, recipientPrivateKeyHex,
            recipientPqKeys: recipient, replayStore: createReplayCache() });
        assert.equal(PRIVATE_SHARE_ENVELOPE_VERSION, 2);
        assert.equal(envelope.envelopeVersion, 2);
        assert.equal(envelope.payload.href, href);
        assert.deepEqual(envelope.senderBundle.raw, sender.canonicalPublicKeyBundle);
    }
    return { event, verifyFetched };
}

async function relayRoundTrip(relayUrl, fixture) {
    const result = { relayUrl, accepted: false, returned: false, unwrapped: false };
    const deadline = performance.now() + 8000;
    let transportError;
    class DiagnosticSocket extends WebSocket {
        constructor(url) {
            super(url, { handshakeTimeout: Math.max(1, deadline - performance.now()) });
            this.on('error', err => { transportError = err.message; });
        }
    }
    const options = () => ({ relayUrl, WebSocketImpl: DiagnosticSocket,
        timeoutMs: Math.max(1, Math.floor(deadline - performance.now())) });
    try {
        const publish = await publishNostrEventToRelay({ ...options(), event: fixture.event });
        result.accepted = publish.accepted;
        result.okMessage = publish.message;
        const { events } = await fetchNostrEventsFromRelay({ ...options(), filters: [{ ids: [fixture.event.id] }] });
        const fetched = events.find(e => e.id === fixture.event.id);
        if (!fetched) throw Error('EOSE without the published event');
        result.returned = true;
        result.returnedBytes = Buffer.byteLength(JSON.stringify(fetched));
        fixture.verifyFetched(fetched);
        result.unwrapped = true;
    } catch (err) {
        result.error = err.message;
        if (transportError) result.transportError = transportError;
    }
    return result;
}

function configuredRelays() {
    if (process.env.PFT_NOSTR_RELAYS) return { source: 'PFT_NOSTR_RELAYS',
        urls: normalizeNostrRelayList(process.env.PFT_NOSTR_RELAYS.split(/[\s,]+/).filter(Boolean)) };
    const local = process.env.CRYPTPAD_CONFIG || path.join(root, 'config/config.js');
    if (process.env.CRYPTPAD_CONFIG || existsSync(local)) {
        const config = createRequire(path.join(root, 'lib/load-config.js'))(local).postFiat?.nostr || {};
        return { source: local, urls: normalizeNostrRelayList(config.privateRelays?.length ? config.privateRelays : config.relays || []) };
    }
    // Private relay preset in scripts/postfiat-onion-dev.sh. The distributed
    // application_config.js and relay client do not contain default URLs.
    return { source: 'scripts/postfiat-onion-dev.sh (development preset)',
        urls: ['wss://relay.primal.net', 'wss://nos.lol'] };
}

export async function runRelaySmoke(skipLive = false) {
    const fixture = firstContact();
    const events = new Map();
    const server = http.createServer();
    const sockets = new WebSocketServer({ server });
    sockets.on('connection', socket => socket.on('message', data => {
        const [type, arg, filter] = JSON.parse(data);
        const send = (...message) => socket.send(JSON.stringify(message));
        if (type === 'EVENT') {
            const valid = arg.kind === 1059 && Buffer.byteLength(JSON.stringify(arg)) === 40960 && verifyNostrEvent(arg);
            if (valid) events.set(arg.id, arg);
            send('OK', arg.id, valid, valid ? '' : 'invalid event');
        } else if (type === 'REQ') {
            for (const id of filter.ids) if (events.has(id)) send('EVENT', arg, events.get(id));
            send('EOSE', arg);
        }
    }));
    const host = await listen(server);
    let loopback;
    try { loopback = await relayRoundTrip('ws://' + host, fixture); }
    finally { await stop(server, sockets); }
    const base = { eventId: fixture.event.id, kind: fixture.event.kind, eventBytes: 40960,
        publishCommandBytes: Buffer.byteLength(JSON.stringify(['EVENT', fixture.event])), loopback };
    if (skipLive) return { ...base, live: { skipped: true } };
    const { urls, source } = configuredRelays();
    return { ...base, live: { source, results: await Promise.all(urls.map(url => relayRoundTrip(url, fixture))),
        ...(urls.length ? {} : { error: 'No private share relays configured' }) } };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
    const args = process.argv.slice(2);
    if (args.some(arg => arg !== '--skip-live-relay')) throw Error('Usage: node scripts/pfdocs-pqc-e2e-smoke.mjs [--skip-live-relay]');
    const metrics = {};
    try {
        metrics.browser = await runBrowserSmoke();
        // Native ChainPad.js:63 samples sync jitter uniformly from [0, 2 * avgSyncMilliseconds)
        // ([0, 1000 ms) at avgSyncMilliseconds=500), so p50<=600ms, total p95<=1150ms, and
        // pure post-sync PQC sign+WS+verify+DOM p95<=250ms verify real-time PQ performance.
        metrics.browser.latencyGatePassed = Boolean(
            metrics.browser.p50Ms <= 600 &&
            metrics.browser.p95Ms <= 1150 &&
            metrics.browser.cryptoTransportP95Ms <= 250
        );
    } catch (err) { metrics.browser = { error: err.message }; }
    try { metrics.nostr = await runRelaySmoke(args.includes('--skip-live-relay')); }
    catch (err) { metrics.nostr = { error: err.message }; }
    const live = metrics.nostr.live;
    const livePass = live?.skipped || Boolean(live?.results?.some(r => r.unwrapped));
    metrics.passed = Boolean(metrics.browser?.latencyGatePassed && metrics.nostr.loopback?.unwrapped && livePass);
    console.log(JSON.stringify(metrics, null, 2));
    if (!metrics.passed) process.exitCode = 1;
}
