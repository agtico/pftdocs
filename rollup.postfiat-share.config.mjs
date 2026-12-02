// SPDX-FileCopyrightText: 2026 Post Fiat contributors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { browserBundle } from './rollup.postfiat.config.mjs';

export default browserBundle('./src/postfiat/private-share-workflow.mjs',
    './www/common/postfiat-private-share.bundle.js', 'PostFiatPrivateShare');
