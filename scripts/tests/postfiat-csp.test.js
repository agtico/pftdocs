const test = require('node:test');
const assert = require('node:assert/strict');
const Fs = require('node:fs');
const Path = require('node:path');
const Vm = require('node:vm');
const { createHash, webcrypto } = require('node:crypto');
const { brotliDecompressSync, gunzipSync } = require('node:zlib');

const Default = require('../../lib/defaults');

test('Post Fiat Nostr relays are allowed by CSP connect-src', () => {
    const csp = Default.contentSecurity({
        httpUnsafeOrigin: 'https://docs.example',
        httpSafeOrigin: 'https://sandbox.example',
        postFiat: {
            nostr: {
                relays: ['wss://relay.example/path'],
                privateRelays: ['wss://relay.primal.net', 'wss://nos.lol'],
                relayProxy: 'https://relay-proxy.example/api',
            },
        },
    });

    assert.match(csp, /connect-src[^;]+wss:\/\/relay\.example/u);
    assert.match(csp, /connect-src[^;]+wss:\/\/relay\.primal\.net/u);
    assert.match(csp, /connect-src[^;]+wss:\/\/nos\.lol/u);
    assert.match(csp, /connect-src[^;]+https:\/\/relay-proxy\.example/u);
    assert.doesNotMatch(csp, /relay\.example\/path/u);
    assert.doesNotMatch(csp, /relay-proxy\.example\/api/u);
});

test('Post Fiat AI providers are allowed by CSP connect-src', () => {
    const csp = Default.postFiatContentSecurity({
        httpUnsafeOrigin: 'https://docs.example',
        httpSafeOrigin: 'https://sandbox.example',
        postFiat: {
            ai: {},
        },
    });

    assert.match(csp, /connect-src[^;]+https:\/\/api\.ambient\.xyz/u);
    assert.match(csp, /connect-src[^;]+https:\/\/openrouter\.ai/u);
    assert.match(csp, /connect-src[^;]+https:\/\/\*\.proxy\.runpod\.net/u);
});

test('Post Fiat app CSP allows wallet decryption WebAssembly', () => {
    const csp = Default.postFiatContentSecurity({
        httpUnsafeOrigin: 'https://docs.example',
        httpSafeOrigin: 'https://sandbox.example',
        postFiat: {},
    });

    assert.match(csp, /script-src[^;]+'wasm-unsafe-eval'/u);
    assert.doesNotMatch(csp, /script-src[^;]+'unsafe-eval'/u);
    assert.doesNotMatch(csp, /script-src[^;]+'unsafe-inline'/u);
});

test('wallet login, registration, and outer editor routes use the Post Fiat WebAssembly CSP', () => {
    const worker = require('node:fs').readFileSync(
        require('node:path').join(__dirname, '../../lib/http-worker.js'),
        'utf8'
    );

    assert.match(worker, /\(\?:app\|login\|register\|pad\|code\|sheet\|/u);
});

const www = Path.resolve(__dirname, '../../www');
const pqc = '/common/postfiat-pqc.bundle.js';
const share = '/common/postfiat-private-share.bundle.js';
const wallet = '/common/postfiat-wallet-core.bundle.js';
const login = '/login/postfiat-login-bundle.js';
const readAsset = (url, encoding) => Fs.readFileSync(Path.join(www, url), encoding);

test('SRI manifest covers each bundle in URL order and authenticates all three representations', () => {
    const manifest = JSON.parse(readAsset('/common/postfiat-sri-manifest.json', 'utf8'));
    assert.deepEqual(Object.keys(manifest), [pqc, share, wallet, login]);
    for (const [url, entry] of Object.entries(manifest)) {
        assert.deepEqual(Object.keys(entry), ['brBytes', 'gzBytes', 'integrity', 'rawBytes']);
        const raw = readAsset(url);
        assert.equal(entry.integrity, 'sha384-' + createHash('sha384').update(raw).digest('base64'), url);
        assert.equal(entry.rawBytes, raw.length, url);
        const gz = readAsset(url + '.gz');
        const br = readAsset(url + '.br');
        assert.equal(entry.gzBytes, gz.length, url);
        assert.equal(entry.brBytes, br.length, url);
        assert.ok(gunzipSync(gz).equals(raw), url + '.gz');
        assert.ok(brotliDecompressSync(br).equals(raw), url + '.br');
    }
});

test('login embeds the current PQC runtime before hash and ChainPad initialization', () => {
    const source = readAsset(login, 'utf8');
    new Vm.Script(source, { filename: login });
    const runtime = source.indexOf(readAsset(pqc, 'utf8'));
    assert.ok(runtime >= 0);
    for (const url of ['/common/common-hash.js', '/components/chainpad-crypto/crypto.js']) {
        assert.ok(source.indexOf('/* ' + url + ' */') > runtime, url);
    }
});

test('browser IIFEs contain no Node specifiers or string code generation', () => {
    for (const url of [pqc, wallet, share]) {
        const source = readAsset(url, 'utf8');
        for (const disallowed of [/["'`]node:/u, /\beval\s*\(/u, /\bnew\s+Function\s*\(/u]) {
            assert.equal(disallowed.test(source), false, url + ' contains ' + disallowed);
        }
    }
});

function loadWorkerBundle(url) {
    const context = Vm.createContext({
        crypto: webcrypto, TextEncoder, TextDecoder, atob, btoa, URL, setTimeout, clearTimeout,
        location: new URL(url, 'https://docs.example'),
    }, { codeGeneration: { strings: false, wasm: true } });
    Vm.runInContext(`
        globalThis.self = globalThis;
        // Web APIs in a browser return typed arrays from the calling realm.
        globalThis.TextEncoder = class extends TextEncoder {
            encode(value) { return new Uint8Array(super.encode(value)); }
        };
    `, context);
    Vm.runInContext(readAsset(url, 'utf8'), context, { filename: url });
    for (const name of ['window', 'document', 'process', 'require', 'Buffer']) {
        assert.equal(Vm.runInContext('typeof ' + name, context), 'undefined');
    }
    return context;
}

test('worker global exposes all PQC exports and completes KEM, signature and /4h/ frame round trips', async () => {
    const context = loadWorkerBundle(pqc);
    const api = context.self.PostFiatPqc;
    const modules = await Promise.all([
        import('../../src/common/pqc-provider.mjs'), import('../../src/common/pqc-envelope.mjs'),
        import('../../src/common/pqc-pad-crypto.mjs'), import('../../src/common/pqc-mailbox-drive.mjs'),
    ]);
    assert.deepEqual(Object.keys(api).sort(), Object.keys(Object.assign({}, ...modules)).sort());

    const kem = api.mlKem1024KeyGen();
    const { sharedSecret, ciphertext } = api.mlKem1024Encaps(kem.publicKey);
    assert.equal(ciphertext.length, 1568);
    assert.deepEqual(api.mlKem1024Decaps(ciphertext, kem.secretKey), sharedSecret);

    const dsa = api.mlDsa87KeyGen();
    const message = api.utf8ToBytes('worker signature');
    const ctx = 'worker-test';
    const signature = api.mlDsa87Sign({ secretKey: dsa.secretKey, message, ctx });
    assert.equal(signature.length, 4627);
    assert.ok(api.mlDsa87Verify({ publicKey: dsa.publicKey, message, signature, ctx }));
    assert.equal(api.mlDsa87Verify({ publicKey: dsa.publicKey, message, signature, ctx: ctx + '2' }), false);

    const edit = api.deriveDocumentEditKeys({ urlSuite: '4h', editSeed: api.randomBytes(32) });
    const view = api.deriveDocumentViewKeys({ urlSuite: '4h', viewKeyStr: edit.viewKeyStr, vkCommit: edit.vkCommit });
    const plaintext = '[2,[],0]';
    const sealed = api.sealChainpadFrame({
        suiteId: '4h', channelId: edit.chanIdHex, contentKey: edit.contentKey,
        skMldsa87: edit.skMldsa87, skEd25519: edit.skEd25519, plaintext,
    });
    const options = {
        frame: sealed.frameBase64, suiteId: '4h', channelId: view.chanIdHex,
        contentKey: view.contentKey, vkCommit: view.vkCommit, validateKeyBundle: edit.validateKeyBundle,
    };
    assert.equal(api.openChainpadFrame(options).plaintext, plaintext);
    sealed.frame[sealed.frame.length - 1] ^= 1;
    assert.throws(() => api.openChainpadFrame({ ...options, frame: sealed.frame }));
});

const testMnemonic = 'abandon '.repeat(23) + 'art';

test('wallet worker bundle derives Path A and opens a Task Node v2 blob', async () => {
    const api = loadWorkerBundle(wallet).PostFiatWalletCore;
    const { address } = api.deriveWalletFromMnemonic(testMnemonic);
    assert.equal(address, 'rKxpJQ6hLWYbo7p1oo7WHjrcrRFv1TUQeC');
    const keys = api.deriveAccountWrapKeyPathA({ mnemonic: testMnemonic, walletAddress: address });
    assert.equal(keys.rootStrength, 'full-256');
    assert.equal(keys.accountWrapKey.length, 32);
    const actor = api.deriveTaskNodeKeyBundle({
        taskNodeSigRoot: api.generateDriveRootSecret(), taskNodeKemRoot: api.generateEpochKemSeed(), epoch: 1,
    });
    const plaintext = 'worker blob';
    const blob = api.encryptTaskNodeBlobV2({
        plaintext, recipientBundles: [actor.publicKeyBundle], senderBundle: actor.publicKeyBundle,
        senderSkMldsa87: actor.sig.mldsa87.secretKey, senderSkEd25519: actor.sig.ed25519.secretKey,
    });
    assert.equal(blob.version, 2);
    const opened = api.decryptTaskNodeBlobV2({
        blob, recipientBundle: actor.publicKeyBundle, senderBundle: actor.publicKeyBundle,
        recipientSkMlkem1024: actor.kem.mlkem1024.secretKey, recipientSkX25519: actor.kem.x25519.secretKey,
    });
    assert.equal(opened.plaintext, plaintext);
    // Await the bundled sodium WASM initialization in the same document-free worker.
    const legacy = await api.deriveTaskNodeX25519KeypairFromMnemonic(testMnemonic);
    assert.equal(legacy.publicKey.length, 32);
});

test('private-share worker bundle signs a v2 directory and opens a v2 private share', async () => {
    const worker = loadWorkerBundle(share);
    const api = worker.PostFiatPrivateShare;
    const makeKeys = () => api.deriveNostrPqKeys({
        nostrSigRoot: Vm.runInContext('crypto.getRandomValues(new Uint8Array(32))', worker),
        nostrKemRoot: Vm.runInContext('crypto.getRandomValues(new Uint8Array(32))', worker),
        kemEpoch: 1,
    });
    const origin = worker.location.origin;
    const recipientMnemonic = 'legal winner thank year wave sausage worth useful '.repeat(2) +
        'legal winner thank year wave sausage worth title';
    const recipientPqKeys = makeKeys();
    const recipientDirectory = await api.buildOwnNostrInboxDirectory({ mnemonic: recipientMnemonic, origin, pqKeys: recipientPqKeys });
    assert.equal(recipientDirectory.version, 2);
    const href = '/pad/#/4h/pad/edit/' + 'A'.repeat(43) + '/';
    const { giftWrap } = await api.buildLivePadPrivateShare({
        senderMnemonic: testMnemonic, origin, recipientDirectory, senderPqKeys: makeKeys(), href,
    });
    const opened = await api.openLivePadPrivateShare({ recipientMnemonic, recipientPqKeys, origin, giftWrap });
    assert.equal(opened.envelope.envelopeVersion, 2);
    assert.equal(opened.payload.href, href);
});
