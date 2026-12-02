// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createRequire, isBuiltin } from 'node:module';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import json from '@rollup/plugin-json';
import terser from '@rollup/plugin-terser';

const require = createRequire(import.meta.url);

// XRPL ships its browser distribution as a classic script. Use its Wallet
// implementation with the upstream browser codec and expose it as an ESM import.
const xrplBrowser = require.resolve('xrpl/build/xrpl-latest-min.js');
const browserModules = {
    name: 'postfiat-browser-modules',
    resolveId(source) {
        if (isBuiltin(source)) { this.error(`Node builtin in browser build: ${source}`); }
        if (source === 'xrpl') { return xrplBrowser; }
        return null;
    },
    transform(code, id) {
        if (id === xrplBrowser) {
            return { code: code + '\nexport const Wallet = xrpl.Wallet;', map: null };
        }
    },
    resolveImportMeta(property, { moduleId }) {
        // Sodium embeds its WASM. Its URL probe must also work in classic workers.
        if (property === 'url' && moduleId.endsWith('/libsodium/dist/modules-esm/libsodium.mjs')) {
            return 'globalThis.location?.href';
        }
    },
};

export function browserBundle(input, file, name) {
    return {
        input,
        preserveEntrySignatures: name ? 'strict' : false,
        output: {
            name,
            file,
            format: 'iife',
            plugins: [terser({ format: { comments: false, ecma: '2015' } })],
        },
        plugins: [
            json(),
            browserModules,
            nodeResolve({ browser: true, preferBuiltins: false }),
            commonjs(),
        ],
        onwarn(warning, warn) {
            if (['UNRESOLVED_IMPORT', 'CIRCULAR_DEPENDENCY'].includes(warning.code)) {
                throw new Error(warning.message);
            }
            warn(warning);
        },
    };
}

export default browserBundle('./src/postfiat/wallet-core.mjs',
    './www/common/postfiat-wallet-core.bundle.js', 'PostFiatWalletCore');
