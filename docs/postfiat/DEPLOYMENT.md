# Post Fiat CryptPad Deployment

This fork is AGPL-3.0-or-later. If you run a modified public instance, make the complete corresponding source available to users of that instance, including local modifications, build scripts, and deployment glue needed to rebuild the running service.

## Instance Shape

Run this as a CryptPad instance with Post Fiat defaults enabled:

- wallet-first login enabled;
- legacy username/password login visible only for migration unless explicitly disabled;
- normal private sharing routed through encrypted Nostr relay delivery;
- PFTL/IPFS durable publishing kept behind explicit user action;
- production traffic served through either Tor onion services or HTTPS with separate main and sandbox origins.

Do not run production on a single origin. CryptPad's sandbox origin is part of its XSS containment model.

Cloudflare Tunnel is deprecated as the default public testing/deployment path for this fork. It is easy to run, but it centralizes metadata and gives the instance a provider-owned URL. Prefer onion services for no-KYC/no-origin-IP access, or use a VPS/Caddy/WireGuard edge if you need normal browser clearnet access.

## Onion Deployment

Read `docs/postfiat/ONION_DEPLOYMENT.md` first.

For local onion development:

```sh
npm run dev:onion
```

This creates two v3 onion services, one for `httpUnsafeOrigin` and one for `httpSafeOrigin`, writes the local gitignored `config/config.js`, and keeps CryptPad bound to localhost.

For a manually managed Tor deployment, set:

```js
module.exports = {
    httpUnsafeOrigin: 'http://main-address.onion',
    httpSafeOrigin: 'http://sandbox-address.onion',
    httpAddress: '127.0.0.1',
    httpPort: 3200,
    websocketPort: 3203,
    logIP: false,
    postFiat: {
        walletFirst: true,
        disableLegacyLogin: false,
        nostr: {
            privateRelays: ['wss://relay.example.com'],
        },
    },
};
```

HTTP is acceptable for `.onion` origins because onion services provide authenticated encrypted transport. The main and sandbox origins must still be distinct.

## Minimal Docker Compose

The example at `docs/postfiat/docker-compose.example.yml` builds this repository instead of pulling the upstream `cryptpad/cryptpad` image.

Prepare a `config/config.js` from `config/config.example.js` and set at least:

```js
module.exports = {
    httpUnsafeOrigin: 'https://docs.example.com',
    httpSafeOrigin: 'https://sandbox.docs.example.com',
    httpAddress: '0.0.0.0',
    httpPort: 3000,
    websocketPort: 3003,
    postFiat: {
        walletFirst: true,
        disableLegacyLogin: false,
        pftl: {
            networkId: 2025,
            rpcUrl: '',
            wssUrl: '',
            archiveWssUrl: '',
            ipfsGateway: '',
        },
        nostr: {
            relays: ['wss://relay.example.com'],
            privateRelays: ['wss://relay.example.com'],
            relayProxy: '',
        },
    },
};
```

## Relay Privacy Notes

Nostr relays do not see document plaintext or CryptPad capability payloads, but they can still observe IP addresses, timing, relay choice, approximate event sizes, and retention behavior. Operators should prefer relays they control, make retention policy explicit, and avoid silently routing private document activity through public third-party relays.

## Durable PFTL/IPFS Notes

PFTL/IPFS publication is not the default sharing mode. Durable publication can expose CIDs, gateway access patterns, pinning providers, timing, and long-lived pointer existence. Label it as export/publication and do not trigger it from normal share-to-wallet flows.

## AI Provider Key Notes

The `/app/#ai` page stores Ambient and OpenRouter API keys in the user's browser local storage and checks them directly against the provider APIs. It also stores the selected AI provider and selected model settings for OpenRouter and RunPod. These settings are not stored as CryptPad document content, are not synced as encrypted document state, and are not protected by CryptPad document E2E encryption. The configured Post Fiat CSP allows `https://api.ambient.xyz`, `https://openrouter.ai`, and `https://*.proxy.runpod.net` by default.

RunPod SGLang endpoints do not consistently expose browser CORS headers, so RunPod chat calls are proxied through `/api/postfiat/runpod/openai/*`. That proxy only accepts `https://*.proxy.runpod.net` base URLs and forwards active model/chat requests; it does not store prompts or responses.

OpenRouter requests from the Post Fiat AI settings should include `provider.zdr=true` and `provider.data_collection="deny"`. The model selector filters against OpenRouter's live `/api/v1/endpoints/zdr` data when that endpoint is reachable, but account-wide ZDR should still be enabled in OpenRouter privacy settings for defense in depth.

The `/app/#chat` page uses the same browser-local provider keys. When a user enables Context Doc, Tasks, or named document references in the chat source popup, the decrypted selected text is assembled in the browser and sent directly to the chosen AI provider with the user's prompt. Chat transcripts and source selections are browser-local UI state; they are not CryptPad document E2E content and should be treated as local provider-facing data.

## Spreadsheet Data Provider Key Notes

Spreadsheet formulas such as `=CORBANU("msft us","px last")` and
`=CORBANU("msft us","revenue","3Q 2024")`, along with provider-first
compatibility formulas such as `=PFDATA("tiingo","V US Equity","PX_LAST")`,
call the same-origin
`/api/postfiat/data/query` endpoint. Configure Tiingo with the
server-only `TIINGO_API_KEY` environment variable. The token must not be written
to `config/config.js`, browser storage, spreadsheet content, or `/api/config`.
See `docs/postfiat/SPREADSHEET_DATA_QUERIES.md` for the formula contract,
supported fields, caching behavior, and provider-extension boundary.

## Operational Checklist

- Configure Tor onion services or TLS and reverse proxy websocket traffic for `/cryptpad_websocket`.
- Use distinct main and sandbox origins, even for onion services.
- Set `logIP: false` unless there is a concrete legal requirement.
- Configure PFT-operated or self-hosted Nostr relay defaults before enabling share-by-wallet-address for users.
- Configure `TIINGO_API_KEY` and verify the account's display/redistribution entitlement before enabling spreadsheet market data for the intended audience.
- Keep backups of `blob`, `block`, `data`, and `datastore`.
- Publish the exact source for the running instance to satisfy AGPL obligations.

## Task Node embedded Docs and spreadsheet chat

Task Node owns the library unlock screen, encrypted folder organization, and the header's Chat / Full context controls. PFDocs provides the encrypted document and conversation. Both pad and sheet editors use `customize.dist/src/less2/include/tasknode-chat.less`; the spreadsheet composer must remain inside the editor viewport at mobile widths.

Each editor publishes readiness after initialization, waiting for the outer `EV_TASKNODE_INNER_READY` handler. OnlyOffice publishes after its workbook loads; the rich-text framework publishes after its ready callbacks. The toolbar starts chat closed for every Task Node editor and ignores late preference reads after Task Node takes control.

The shared `www/common/tasknode-chat-protocol.js` parses explicit assistant mentions and historical response labels without regex. Rich text uses visible document content; spreadsheet requests use a bounded read of A1:AN200 on up to eight sheets (maximum 80,000 characters), preserving row numbers and worksheet names. Task Node remains responsible for account authorization and Vercel inference with Ambient backup.

Focused verification:

```sh
node --test scripts/tests/postfiat-tasknode-chat-protocol.test.js scripts/tests/postfiat-tasknode-bridge.test.js
CDP_PORT=9349 DOC_TYPE=sheet node scripts/pfdocs-tasknode-chat-visual-smoke.mjs
CDP_PORT=9349 DOC_TYPE=pad node scripts/pfdocs-tasknode-chat-visual-smoke.mjs
```

The browser checks require a fresh Chrome profile with remote debugging enabled. They create a private encrypted test document on the PFDocs service, overlay the local bridge/stylesheet sources in that browser, and simulate assistant responses. They do not deploy the sources or test live model inference. `SCREENSHOT_DIR` sets the evidence directory. Deploy the PFDocs main app alongside Task Node's folder migration and frontend changes; the sandbox proxies the main app's static source.

## Post-Quantum Edge TLS & Runtime Preflight

**Server runtime.** Use Node.js 24.7.0 or later. With nvm, run `nvm install 24` and `nvm use 24`. For systemd, use the absolute binary path from `nvm which 24` in both `ExecStartPre` (preflight) and `ExecStart` (server). Run these from the repository root with the service environment and installed lockfile dependencies.

```sh
node scripts/postfiat-pqc-preflight.mjs --check-fallback
node scripts/postfiat-pqc-preflight.mjs --require-native --json
node --test scripts/tests/postfiat-pqc-preflight.test.mjs
npm run test:postfiat
```

The default and `--check-fallback` modes exit 0 after reporting the usable provider or `unavailable`. Use `--require-native` as the server startup gate. It exits 1 if the runtime misses the version floor, the ML-KEM-1024 round trip fails, or ML-DSA-87 fails to bind the signing context. The OpenSSL CLI and its TLS group inventory are reported separately from Node’s linked library. A JSON `null` inventory means the listing was unavailable.

In a loopback startup check, Node 24.7.0 served `/api/config` and passed all 155 existing Post Fiat tests. It generated both PQ key types, but verification accepted a different context, so the diagnostic selected the pinned `@noble/post-quantum` fallback. Passing the same `seed` option twice to `generateKeyPairSync` on 24.7.0 produced different public keys for both algorithms. Node 24.8.0 passed the context check and native gate. Browser seeded key generation and the §6 known-answer tests remain separate §7.1 gates. [Node 24.7 key generation](https://nodejs.org/download/release/v24.7.0/docs/api/crypto.html#cryptogeneratekeypairsynctype-options) · [Node 24.8 signing history](https://nodejs.org/download/release/v24.8.0/docs/api/crypto.html#cryptosignalgorithm-data-key-callback)

**TLS edge.** Set the main and sandbox template hostnames to the instance’s distinct `httpUnsafeOrigin` and `httpSafeOrigin` HTTPS hosts. Both forward to `httpPort` (3000), with `/cryptpad_websocket` forwarded to `websocketPort` (3003). Point the relay hostname at your self-hosted relay (example port 7000) and use its `wss://` URL in the Nostr configuration. Keep the upstreams private and `logIP: false`.

- **Nginx** enforces the full §7.2 public transition policy. Supply the SAN certificate and key, check `nginx -V` for the linked OpenSSL build, and run `nginx -t -c /absolute/path/to/pqc-tls-nginx.conf` before reload. For a private `strict-cnsa2` listener, use the commented replacement profile on a dedicated edge. [Nginx template](../../ops/pqc-tls-nginx.conf)
- **Caddy** automates HTTPS and offers `X25519MLKEM768` and `X25519` on TLS 1.3. Stock Caddy uses Go’s TLS 1.3 cipher selection. Use Nginx when the exact ciphersuite allowlist, both 1024 groups, or group counts are required. Validate with `caddy validate --adapter caddyfile --config ops/pqc-tls-caddy.Caddyfile`. [Caddy template](../../ops/pqc-tls-caddy.Caddyfile) · [Caddy TLS options](https://caddyserver.com/docs/caddyfile/directives/tls) · [Go TLS configuration](https://pkg.go.dev/crypto/tls#Config)
- **Validation and telemetry.** From an OpenSSL 3.5+ client, run `openssl s_client -brief -tls1_3 -groups X25519MLKEM768 -connect docs.example.com:443 -servername docs.example.com -verify_hostname docs.example.com -verify_return_error </dev/null`. Repeat for each public hostname. Nginx records one group label per connection completing its first request. Rotate and reopen the log, then run `sort /var/log/nginx/pqc-groups.log.1 | uniq -c` and retain the counts. Investigate `unknown` labels before using the §7.2 Phase 4 threshold of less than 0.1% bare X25519. [Nginx negotiated group variable](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#var_ssl_curve)

**§9 provenance.** NIST lists OpenSSL FIPS Provider 3.5.9 under certificate #5586 with specific tested configurations. A successful preflight establishes algorithm availability only. NSA’s December 2, 2026 release confirms publication of *Immediate Actions to Push Toward Post-Quantum*. The linked advisory PDF returned HTTP 403 during verification, leaving its document number and timeline unconfirmed here. [NIST certificate #5586](https://csrc.nist.gov/projects/cryptographic-module-validation-program/certificate/5586) · [NSA release and advisory link](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/)
