#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const Fs = require('node:fs');
const Fsp = require('node:fs/promises');
const { createHash } = require('node:crypto');
const Path = require('node:path');
const Zlib = require('node:zlib');
const { promisify } = require('node:util');

const gzip = promisify(Zlib.gzip);
const brotliCompress = promisify(Zlib.brotliCompress);

const encodings = {
    br: input => brotliCompress(input, { params: { [Zlib.constants.BROTLI_PARAM_QUALITY]: 6 } }),
    gz: input => gzip(input, { level: 9 }),
};

const root = Path.resolve(process.argv[2] || 'www');
const bundlePaths = [
    'common/postfiat-wallet-core.bundle.js',
    'common/postfiat-private-share.bundle.js',
    'common/postfiat-pqc.bundle.js',
    'login/postfiat-login-bundle.js',
].sort();
const minBytes = Number.parseInt(process.env.POSTFIAT_COMPRESS_MIN_BYTES || '1024', 10);
const extensions = new Set([
    '.css',
    '.html',
    '.js',
    '.json',
    '.mjs',
    '.svg',
    '.txt',
    '.wasm',
    '.xml',
]);

const shouldCompress = (file, stat) => {
    if (!stat.isFile()) { return false; }
    if (file.endsWith('.gz') || file.endsWith('.br') || file.endsWith('.zst')) { return false; }
    if (stat.size < minBytes) { return false; }
    return extensions.has(Path.extname(file).toLowerCase());
};

const isCurrent = async (target, sourceStat) => {
    try {
        const targetStat = await Fsp.stat(target);
        return targetStat.mtimeMs >= sourceStat.mtimeMs && targetStat.size > 0;
    } catch {
        return false;
    }
};

async function* walk(dir) {
    const entries = await Fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
        const full = Path.join(dir, entry.name);
        if (entry.isDirectory()) {
            yield* walk(full);
        } else {
            yield full;
        }
    }
}

const writeCompressed = async (source, sourceStat, bundle) => {
    let input;
    let written = 0;
    for (const [extension, compress] of Object.entries(encodings)) {
        const target = source + '.' + extension;
        // Check release assets by content even on a checkout with identical mtimes.
        if (!bundle && await isCurrent(target, sourceStat)) { continue; }
        input ??= await Fsp.readFile(source);
        const compressed = await compress(input);
        if (bundle) {
            bundle[extension + 'Bytes'] = compressed.length;
            if (Fs.existsSync(target) && compressed.equals(await Fsp.readFile(target))) { continue; }
        }
        await Fsp.writeFile(target, compressed);
        written++;
    }
    if (bundle) {
        bundle.integrity = 'sha384-' + createHash('sha384').update(input).digest('base64');
        bundle.rawBytes = input.length;
    }
    return written;
};

(async () => {
    if (!Fs.existsSync(root)) {
        throw new Error(`Static root does not exist: ${root}`);
    }

    let files = 0;
    let writes = 0;
    let sourceBytes = 0;

    const bundleFiles = new Set();
    const manifest = {};
    for (const relative of bundlePaths) {
        const file = Path.join(root, relative);
        // A custom static root can also be used for a subset of the site.
        if (root !== Path.resolve(__dirname, '../www') && !Fs.existsSync(file)) { continue; }
        const bundle = {};
        writes += await writeCompressed(file, undefined, bundle);
        bundleFiles.add(file);
        manifest['/' + relative] = bundle;
        files++;
        sourceBytes += bundle.rawBytes;
    }
    if (bundleFiles.size) {
        await Fsp.mkdir(Path.join(root, 'common'), { recursive: true });
        await Fsp.writeFile(Path.join(root, 'common/postfiat-sri-manifest.json'),
            JSON.stringify(manifest, null, 2) + '\n');
        console.table(Object.entries(manifest).map(([file, sizes]) => ({
            file,
            'raw KiB': (sizes.rawBytes / 1024).toFixed(2),
            'gz KiB': (sizes.gzBytes / 1024).toFixed(2),
            'br KiB': (sizes.brBytes / 1024).toFixed(2),
        })));
    }

    for await (const file of walk(root)) {
        if (bundleFiles.has(file)) { continue; }
        const stat = await Fsp.stat(file);
        if (!shouldCompress(file, stat)) { continue; }
        files++;
        sourceBytes += stat.size;
        writes += await writeCompressed(file, stat);
    }

    console.log(JSON.stringify({
        root,
        files,
        writes,
        sourceBytes,
    }));
})().catch((err) => {
    console.error(err && err.stack || err);
    process.exit(1);
});
