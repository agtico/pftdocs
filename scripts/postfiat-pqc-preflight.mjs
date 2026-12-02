// SPDX-License-Identifier: AGPL-3.0-or-later
import * as crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const nodeMinimum = '24.7.0';
const opensslMinimum = '3.5.0';
const groups = ['MLKEM1024', 'X25519MLKEM768', 'SecP384r1MLKEM1024'];
const message = Buffer.from('preflight');
const context = Buffer.from('pftdocs-pqc-v1:preflight');
const otherContext = Buffer.from('pftdocs-pqc-v1:negative-control');

// Accept Node's "v" prefix and the first version in an OpenSSL CLI banner.
export function parseVersion(input) {
    if (typeof input !== 'string') return null;
    const match = /^(?:OpenSSL\s+|v)?(\d+)\.(\d+)\.(\d+)(?:[a-z](?=\s|$))?(-[\w.-]+)?(?:\+[\w.-]+)?(?:\s|$)/.exec(input.trim());
    if (!match) return null;
    return { parts: match.slice(1, 4).map(Number), prerelease: Boolean(match[4]) };
}

export function meetsMinimum(input, minimum) {
    const actual = parseVersion(input);
    const required = parseVersion(minimum);
    if (!actual || !required) return false;
    for (const [i, part] of actual.parts.entries()) {
        if (part !== required.parts[i]) return part > required.parts[i];
    }
    return !actual.prerelease;
}

export function probeNative(api = crypto) {
    let mlKem1024 = false;
    let mlDsa87 = false;
    let dsaContext = false;
    try {
        const { publicKey, privateKey } = api.generateKeyPairSync('ml-kem-1024');
        const { ciphertext, sharedKey } = api.encapsulate(publicKey);
        mlKem1024 = sharedKey.equals(api.decapsulate(privateKey, ciphertext));
    } catch { /* Unsupported algorithm or disabled provider. */ }
    try {
        const { publicKey, privateKey } = api.generateKeyPairSync('ml-dsa-87');
        mlDsa87 = true;
        const signature = api.sign(null, message, { key: privateKey, context });
        dsaContext = api.verify(null, message, { key: publicKey, context }, signature) &&
            !api.verify(null, message, { key: publicKey, context: otherContext }, signature);
    } catch { /* Some Node releases generate keys but cannot sign with ctx. */ }
    return { mlKem1024, mlDsa87, dsaContext };
}

export async function probeFallback(load = specifier => import(specifier)) {
    try {
        const { ml_kem1024: kem } = await load('@noble/post-quantum/ml-kem.js');
        const { ml_dsa87: dsa } = await load('@noble/post-quantum/ml-dsa.js');
        const kemKeys = kem.keygen();
        const { cipherText, sharedSecret } = kem.encapsulate(kemKeys.publicKey);
        const dsaKeys = dsa.keygen();
        const signature = dsa.sign(message, dsaKeys.secretKey, { context });
        return Buffer.from(sharedSecret).equals(kem.decapsulate(cipherText, kemKeys.secretKey)) &&
            dsa.verify(signature, message, dsaKeys.publicKey, { context }) &&
            !dsa.verify(signature, message, dsaKeys.publicKey, { context: otherContext });
    } catch {
        return false;
    }
}

function runOpenSSL(args) {
    const result = spawnSync('openssl', args, { encoding: 'utf8', timeout: 5000 });
    return result.status === 0 ? result.stdout.trim() : null;
}

function listedGroups(list) {
    if (list === null) return null;
    const tokens = new Set(list.toUpperCase().match(/[A-Z0-9_-]+/g));
    return Object.fromEntries(groups.map(name => [
        name, tokens.has(name.toUpperCase()) || (name === 'MLKEM1024' && tokens.has('ML-KEM-1024')),
    ]));
}

export function probeOpenSSL(run = runOpenSSL) {
    const version = run(['version']);
    const isOpenSSL = version?.startsWith('OpenSSL ');
    return {
        version,
        minimum: opensslMinimum,
        meetsMinimum: Boolean(isOpenSSL && meetsMinimum(version, opensslMinimum)),
        kemAlgorithms: isOpenSSL ? listedGroups(run(['list', '-kem-algorithms'])) : null,
        tlsGroups: isOpenSSL ? listedGroups(run(['list', '-tls-groups', '-tls1_3'])) : null,
    };
}

export async function preflight() {
    const node = {
        version: process.version,
        minimum: nodeMinimum,
        meetsMinimum: meetsMinimum(process.version, nodeMinimum),
        linkedOpenSSL: process.versions.openssl,
    };
    const native = probeNative();
    const nativeReady = node.meetsMinimum && native.mlKem1024 && native.mlDsa87 && native.dsaContext;
    const nobleAvailable = await probeFallback();
    const provider = nativeReady ? 'node:crypto' : nobleAvailable ? '@noble/post-quantum' : 'unavailable';
    return { node, native, nobleAvailable, provider, openssl: probeOpenSSL() };
}

function summarize({ node, native, nobleAvailable, provider, openssl }) {
    const status = ok => ok ? 'yes' : 'no';
    const listing = data => data === null ? 'unavailable' :
        Object.entries(data).map(([name, ok]) => name + '=' + status(ok)).join(', ');
    return [
        `Node.js ${node.version} (>= ${node.minimum}: ${status(node.meetsMinimum)}, linked OpenSSL ${node.linkedOpenSSL})`,
        `Native ML-KEM-1024=${status(native.mlKem1024)}, ML-DSA-87=${status(native.mlDsa87)}, ML-DSA ctx=${status(native.dsaContext)}`,
        `@noble/post-quantum available=${status(nobleAvailable)}, selected provider: ${provider}`,
        `OpenSSL CLI: ${openssl.version ?? 'unavailable'} (>= ${openssl.minimum}: ${status(openssl.meetsMinimum)})`,
        `KEM algorithms: ${listing(openssl.kemAlgorithms)}`,
        `TLS 1.3 groups: ${listing(openssl.tlsGroups)}`,
    ].join('\n');
}

async function main(args) {
    const usage = 'Usage: node scripts/postfiat-pqc-preflight.mjs [--json] [--check-fallback | --require-native]';
    const flags = new Set(args);
    if (args.some(arg => !['--json', '--check-fallback', '--require-native', '--help'].includes(arg)) ||
        (flags.has('--check-fallback') && flags.has('--require-native'))) {
        console.error(usage);
        return 2;
    }
    if (flags.has('--help')) {
        console.log(usage);
        return 0;
    }
    const report = await preflight();
    console.log(flags.has('--json') ? JSON.stringify(report, null, 2) : summarize(report));
    return flags.has('--require-native') && report.provider !== 'node:crypto' ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = await main(process.argv.slice(2));
}
