// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { browserBundle } from './rollup.postfiat.config.mjs';

export default browserBundle('./src/common/pqc-browser-entry.mjs',
    './www/common/postfiat-pqc.bundle.js');
