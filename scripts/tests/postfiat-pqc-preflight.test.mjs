// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { meetsMinimum, parseVersion, probeFallback, probeNative, probeOpenSSL } from '../postfiat-pqc-preflight.mjs';

const script = fileURLToPath(new URL('../postfiat-pqc-preflight.mjs', import.meta.url));
function cli(args, options = {}) {
    return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 15000, ...options });
}

test('parses Node releases, OpenSSL banners, prereleases and build metadata', () => {
    assert.deepEqual(parseVersion(' v24.7.0 '), { parts: [24, 7, 0], prerelease: false });
    for (const version of ['v24.7.0', '24.7.0+build.2', '24.10.0', '25.0.0']) {
        assert.ok(meetsMinimum(version, '24.7.0'), version);
    }
    for (const version of ['24.7.0-rc.2', '24.6.99', '9.99.99', '24.7', 'junk24.7.0', '24.7.0oops', null]) {
        assert.equal(meetsMinimum(version, '24.7.0'), false, String(version));
    }
    assert.ok(meetsMinimum('OpenSSL 3.5.0 8 Apr 2025', '3.5.0'));
    assert.ok(meetsMinimum('OpenSSL 3.10.1 1 Jan 2026', '3.5.0'));
    assert.equal(meetsMinimum('OpenSSL 3.5.0-beta1', '3.5.0'), false);
    assert.equal(meetsMinimum('OpenSSL 3.0.13 (Library: OpenSSL 3.5.1)', '3.5.0'), false);
    assert.equal(meetsMinimum('LibreSSL 4.0.0', '3.5.0'), false);
});

function workingCrypto() {
    return {
        generateKeyPairSync(type) {
            assert.ok(['ml-kem-1024', 'ml-dsa-87'].includes(type));
            return { publicKey: 'pk', privateKey: 'sk' };
        },
        encapsulate: () => ({ ciphertext: Buffer.from([1]), sharedKey: Buffer.from([2]) }),
        decapsulate: () => Buffer.from([2]),
        sign: (_algorithm, _message, { context }) => Buffer.from(context),
        verify: (_algorithm, _message, { context }, signature) => signature.equals(context),
    };
}

test('native provider requires a KEM round trip and a context-bound signature', () => {
    const api = workingCrypto();
    assert.deepEqual(probeNative(api), { mlKem1024: true, mlDsa87: true, dsaContext: true });
    assert.equal(probeNative({ ...api, decapsulate: () => Buffer.from([3]) }).mlKem1024, false);
    for (const verify of [() => true, () => false, () => { throw Error(); }]) {
        assert.deepEqual(probeNative({ ...api, verify }), { mlKem1024: true, mlDsa87: true, dsaContext: false });
    }
});

test('probes each native algorithm even if the other keygen fails', () => {
    for (const missing of ['ml-dsa-87', 'ml-kem-1024']) {
        const api = workingCrypto();
        const keygen = api.generateKeyPairSync;
        api.generateKeyPairSync = type => {
            if (type === missing) throw Error('disabled');
            return keygen(type);
        };
        assert.deepEqual(probeNative(api), {
            mlKem1024: missing !== 'ml-kem-1024', mlDsa87: missing !== 'ml-dsa-87', dsaContext: missing !== 'ml-dsa-87',
        });
    }
});

test('fallback must load both optional modules and execute their algorithms', async () => {
    assert.equal(await probeFallback(() => { throw Error('not installed'); }), false);
    assert.equal(await probeFallback(() => ({})), false);
});

test('installed noble fallback passes the KEM and context probes', async t => {
    try {
        createRequire(import.meta.url).resolve('@noble/post-quantum/ml-kem.js');
    } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
        t.skip('optional fallback is absent');
        return;
    }
    assert.equal(await probeFallback(), true);
});

test('reads whole provider aliases and distinguishes KEM entries from TLS groups', () => {
    const outputs = {
        version: 'OpenSSL 3.5.1',
        'list -kem-algorithms': '{ 2.16.840.1.101.3.4.4.3, ML-KEM-1024 } @ default\nX25519MLKEM7680 @ default',
        'list -tls-groups -tls1_3': 'x25519:X25519MLKEM768:SecP384r1MLKEM1024',
    };
    const result = probeOpenSSL(args => outputs[args.join(' ')] ?? null);
    assert.equal(result.meetsMinimum, true);
    assert.deepEqual(result.kemAlgorithms, { MLKEM1024: true, X25519MLKEM768: false, SecP384r1MLKEM1024: false });
    assert.deepEqual(result.tlsGroups, { MLKEM1024: false, X25519MLKEM768: true, SecP384r1MLKEM1024: true });
});

test('unsupported list commands, missing openssl and other SSL implementations', () => {
    for (const version of [null, 'LibreSSL 4.0.0', 'OpenSSL 3.0.13']) {
        const report = probeOpenSSL(args => args[0] === 'version' ? version : null);
        assert.equal(report.version, version);
        assert.equal(report.meetsMinimum, false);
        assert.equal(report.kemAlgorithms, null);
        assert.equal(report.tlsGroups, null);
    }
});

test('JSON is a single report even with no OpenSSL executable in PATH', async () => {
    const result = cli(['--json', '--check-fallback'], { env: { ...process.env, PATH: '' } });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.node.version, process.version);
    assert.equal(report.node.linkedOpenSSL, process.versions.openssl);
    assert.equal(report.openssl.version, null);
    assert.equal(report.nobleAvailable, await probeFallback());
    const native = probeNative();
    assert.deepEqual(report.native, native);
    const nativeReady = meetsMinimum(process.version, '24.7.0') && Object.values(native).every(Boolean);
    const fallback = report.nobleAvailable ? '@noble/post-quantum' : 'unavailable';
    assert.equal(report.provider, nativeReady ? 'node:crypto' : fallback);

    const strict = cli(['--require-native', '--json'], { env: { ...process.env, PATH: '' } });
    assert.equal(strict.status, nativeReady ? 0 : 1, strict.stderr);
    assert.deepEqual(JSON.parse(strict.stdout), report);
});

test('default human output and usage errors', () => {
    const result = cli([]);
    assert.equal(result.status, 0);
    for (const label of ['Node.js', 'ML-KEM-1024', 'ML-DSA-87', 'ctx', 'selected provider', 'TLS 1.3 groups']) {
        assert.ok(result.stdout.includes(label), label);
    }
    assert.match(cli(['--help']).stdout, /Usage:/);
    for (const args of [['--unknown'], ['--require-native', '--check-fallback']]) {
        const invalid = cli(args);
        assert.equal(invalid.status, 2);
        assert.equal(invalid.stdout, '');
        assert.match(invalid.stderr, /Usage:/);
    }
});
