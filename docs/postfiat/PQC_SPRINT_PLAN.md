# Post-Quantum CryptPad (`pftdocs`) — Parallel Agent Sprint Plan

**Spec:** [QUANTUM_RESISTANT_CRYPTPAD_SPEC.md](./QUANTUM_RESISTANT_CRYPTPAD_SPEC.md) (Rev 7, TIH 83.13 / 100)  
**Target Branch:** `feat/pqc-mvp` (branched from `fdc09c3b0`)  
**Goal:** Ship the `hybrid-cnsa2` (`0x01`) HNDL-elimination MVP (Wallet Drive Root v2 + Nostr Private Share v2 + Task Node Blob v2 + `/4h/` Pads & Files) with maximum multi-agent parallelism and zero merge conflicts.

---

## Parallel Execution DAG (File-Disjoint Agent Lanes)

```mermaid
flowchart TD
    W0["Wave 0: PQC Core & Contracts (1 Agent) + Edge TLS (Ops Agent)"]
    W0 --> A["Wave 1A: Server PQ Core (lib/)"]
    W0 --> B["Wave 1B: Nostr Share v2 (src/postfiat/nostr-*)"]
    W0 --> C["Wave 1C: Task Node Blob v2 & Wallet KDF (wallet-core.mjs)"]
    W0 --> D["Wave 1D: /4h/ URLs, Files & ChainPad Crypto (common-hash, crypto.js)"]

    A --> E["Wave 2E: Wallet Login v2 & /block/v2/ Client"]
    C --> E
    A --> F["Wave 2F: Internal Mailboxes, 1:1 Chat & Provenance"]
    D --> F
    B --> G["Wave 2G: Rollup Bundles, Compression & CSP/SRI"]
    C --> G
    D --> G

    E --> H["Wave 3H: /2/ -> /4h/ Migration UI & KEM Rotation UX"]
    F --> H
    E --> I["Wave 3I: E2E Adversarial, 2-Editor CDP & Relay Smoke Suite"]
    F --> I
    G --> I

    H --> W4["Wave 4: External Audits, Strict /4s/, Teams/Forms & Supply Chain"]
    I --> W4
```

**Parallelism Rule:** Every agent in the same wave edits **strictly disjoint files** (enforced via the ownership matrix below) and runs against the frozen `src/common/pqc-provider.mjs` + `src/common/pqc-envelope.mjs` contracts from Wave 0. Use isolated git worktrees (`workspace: "share"`) per agent and merge each wave on green `npm run test:postfiat`.

---

## Pre-Sprint Completed Work

- [X] Audit `pftdocs` cryptography across core CryptPad, wallet auth, Nostr private sharing, Task Node IPFS blobs, and server verification hooks (`fdc09c3b0`).
- [X] Author normative post-quantum specification ([QUANTUM_RESISTANT_CRYPTPAD_SPEC.md](./QUANTUM_RESISTANT_CRYPTPAD_SPEC.md)) aligned with NIST FIPS 203/204 and CNSA 2.0.
- [X] Generate machine-verified symmetric/KDF/framing hex KAT vectors (`§6`).
- [X] Upgrade TIH judge panel (`gpt-6.2-astra`, `anthropic/claude-fable-5.2`, `google/gemini-4-neon`) and pass full 5x gate (83.13 / 100 overall; Astra 82.40, Fable 77.20, Neon 89.80).

---

## Wave 0 — Frozen Crypto Core & Edge TLS (Sequential Gate + Parallel Ops)

*Unblocks all 4 Wave 1 agents. Estimated elapsed time: 0.5–1 day.*

### Lane 0A — Crypto Core & Wire Contracts (1 Agent — Critical Path)
**Owned files:** `package.json`, `package-lock.json`, `src/common/pqc-provider.mjs` *(new)*, `src/common/pqc-envelope.mjs` *(new)*, `scripts/tests/postfiat-pqc-provider.test.mjs` *(new)*

- [X] Cut `feat/pqc-mvp` branch from `main` in `/home/pfrpc/repos/pftdocs`.
- [X] Install pinned `@noble/post-quantum` in `package.json`.
- [X] Implement `src/common/pqc-provider.mjs` exposing `mlKem1024KeyGen`, `mlKem1024Encaps`, `mlKem1024Decaps`, `mlDsa87KeyGen`, `mlDsa87Sign` (pure FIPS 204 `ctx`), `mlDsa87Verify`, `aeadEncrypt`/`aeadDecrypt`, `hkdfSha512`, `hmacSha384`, `scrypt`, `pbkdf2Sha512`, `sha384`, `sha512` (auto-dispatching native `node:crypto` when Node ≥ 24.7, WebCrypto when available, else `@noble/post-quantum`).
- [X] Implement `src/common/pqc-envelope.mjs` exporting `LPB-v1` helpers (`LP`, `LP16`), `canonicalPublicKeyBundle` + `keyId` (`§3.2`), hybrid/strict detached signatures (`§3.3`), subkeyed `AES-256-GCM` AEAD frame (`§4.1.1`), and `HybridKEM.Encaps`/`Decaps` + inner authenticated envelope (`§4.3.1`–`§4.3.2`).
- [X] Add `scripts/tests/postfiat-pqc-provider.test.mjs` verifying all §6 hex vectors AND generating real seeded `ML-KEM-1024` + `ML-DSA-87` end-to-end KATs (back-fill real PQ vectors into §6 of the spec).
- [X] Wire `postfiat-pqc-provider.test.mjs` into `npm run test:postfiat` and confirm green.

### Lane 0B — Runtime & Edge TLS Prep (1 Ops Agent — Parallel with 0A)
**Owned files:** `ops/`, `docs/postfiat/DEPLOYMENT.md`

- [X] Document and test Node.js ≥ 24.7 (`nvm` / systemd unit) compatibility with `pftdocs` server startup and `npm run test:postfiat` *(verified Node 24.8.0 passes native ML-DSA `ctx` gate; 24.7.0 rejected by preflight)*.
- [X] Prepare additive OpenSSL 3.5+ / Caddy TLS 1.3 PQ reverse-proxy config (`X25519MLKEM768:SecP384r1MLKEM1024:MLKEM1024:X25519`) + aggregate negotiated-group telemetry for `httpUnsafeOrigin`, `httpSafeOrigin`, WebSockets, and self-hosted PFT Nostr relays.
- [X] Verify primary-source external references (`§9`: NSA advisory PDF, OpenSSL FIPS / Node 24.7 seeded keygen & `ctx` support) and record results in `docs/postfiat/DEPLOYMENT.md`.

---

## Wave 1 — 4-Way Parallel Implementation Fan-Out (Zero File Overlap)

*All 4 lanes run simultaneously in separate worktrees as soon as Wave 0 merges. Estimated elapsed time: 3–5 days.*

### Lane 1A — Server PQ Core (`lib/` Agent)
**Owned files:** `lib/crypto.js`, `lib/hk-util.js`, `lib/workers/db-worker.js`, `lib/workers/index.js`, `lib/http-worker.js`, `lib/storage/pubkey-registry.js` *(new)*, `scripts/tests/postfiat-pqc-server.test.mjs` *(new)*

- [X] Implement `lib/storage/pubkey-registry.js`: content-addressed `keyId → canonicalPublicKeyBundle` store enforcing `SHA-384(bundle) === keyId`, `≤ 8 KiB`, 16-active-bundle account cap, retired verification-only stub conversion (never GC'd while account exists), and per-channel `0x02`/`0x03` bundle lifecycle.
- [X] Refactor `lib/crypto.js`, `lib/hk-util.js:120-127`, and `lib/workers/db-worker.js:771-842` for suite-dispatched `verifyDetached(bundleSuite, ctx, msg, sig, bundle)` alongside legacy 32 B / 64 B Ed25519.
- [X] Add `/block/v2/<blockLocator[0..2]>/<blockLocator>` endpoints with atomic `blockVersion` CAS (`409 Conflict` returning latest block on stale write) and `/block/v2/salt/<saltIndex>` (rate-limited, initial wallet-sig + registration token, modifiable only via `blockAuthBundle`).
- [X] Update `lib/hk-util.js:129` to recognize `/4h/`/`/4s/` checkpoints via plaintext `frameType == 0x02` alongside legacy `CHECKPOINT_PATTERN` (`cp|`).
- [X] Update `lib/http-worker.js:2068-2114` (`/upload-blob`) to accept `{ keyId, cookie, sig, chunk }` verified via `pubkey_registry` (`ctx = "pftdocs-pqc-v1:upload-cookie"`), keying blob paths by 64-char `keyId` (safe under `NAME_MAX`).
- [X] Pass `scripts/tests/postfiat-pqc-server.test.mjs` (CAS `409`, 16-bundle active cap + retired stub verification, `frameType == 0x02` indexing, `/upload-blob` v2, legacy Ed25519 regression).

### Lane 1B — Nostr Private Share v2 & Directory v2 (Nostr Agent)
**Owned files:** `src/postfiat/nostr-identity.mjs`, `src/postfiat/nostr-private-share.mjs`, `src/postfiat/live-pad-share.mjs`, `src/postfiat/private-share-workflow.mjs`, `www/common/postfiat-private-share-contacts.js`, `scripts/tests/postfiat-nostr-*.test.mjs`

- [X] Add epoch-scoped Nostr PQ key derivation (`keyRole = 0x06`: `nostrKemSeed(e)`, `nostrX25519(e)`, `nostrSigMldsa`, `nostrSigEd25519`) in `src/postfiat/nostr-identity.mjs`.
- [X] Implement Nostr Inbox Directory v2 (`postfiat-nostr-inbox`, `version: 2`) publishing `pqKeyId`, `kemEpoch`, `canonicalPublicKeyBundle`, `rotationSig` / `rotationChain` (max 8), `walletProof`, and `pqProof`.
- [X] Implement local `(walletAddress → pinnedPqKeyId, pinnedBundle)` TOFU pinning, O(1) multi-epoch KEM catch-up via pinned `ML-DSA-87` signing key, hard-fail on missing/v1-downgraded pinned records (`E_PINNED_PQ_KEY_MISSING`), and explicit warning acknowledgment for never-upgraded classical contacts.
- [X] Implement `PRIVATE_SHARE_ENVELOPE_VERSION = 2` in `live-pad-share.mjs` and `nostr-private-share.mjs` wrapping the §4.3.2 `HybridKEM` + inner `ML-DSA-87` envelope inside NIP-59 Kind `1059` (with 365-day `(senderKeyId, msgId)` replay cache + clock-skew / `delayed` handling).
- [X] Pass all `postfiat-nostr-*.test.mjs` + `postfiat-live-pad-share.test.mjs` + `postfiat-private-share-*.test.*` tests including anti-downgrade and 40 KB Kind `1059` framing tests.

### Lane 1C — Task Node Blob v2 & Wallet Root KDF (Wallet/TaskNode Agent)
**Owned files:** `src/postfiat/wallet-core.mjs`, `src/postfiat/key-registry.mjs`, `scripts/tests/postfiat-wallet-core.test.mjs`, `scripts/tests/postfiat-key-registry.test.mjs`

- [X] Implement Path A 24-word BIP-39 → `accountWrapKey` (`NAMESPACE`-scoped, zero `secp256k1` input), legacy 12-word offline `legacySalt` hybrid combiner, deterministic `blockLocator` + `blockAuthBundle` (`keyRole = 0x05`), `driveRootSecret` subkey expansion (including optional `0x02` secondary strict keys), and independent erasable `epochKemSeed_e` derivation (`§5.1.1`–`§5.1.5`).
- [X] Implement Task Node Blob v2 (`ENC_MLKEM1024_X25519_AES256GCM`, `version: 2`) in `wallet-core.mjs` using §4.1.1 (`frameType = 0x06`, `extraContext = UTF8(sender_key_id)`), `ciphertext_hash_sha384`, §4.3.1 `HybridKEM` per-recipient key wrapping with `sender_key_id` in every wrap AAD, `canonicalRecipientsList`, and `sender_sig` (`ctx = "pftdocs-pqc-v1:tasknode-blob"`). Retain read-only v1 (`ENC_X25519_XCHACHA20P1305`) decrypt.
- [X] Update `src/postfiat/key-registry.mjs` for non-colliding PQ key bundle anchoring (`pqk1:<cid-v1>:<pqKeyId>` via `DIDSet` `XLS-40` or `xrp-ledger.toml` `[[ACCOUNTS]]`, leaving `AccountSet.Domain` untouched).
- [X] Upgrade local browser wallet vault KDF in `wallet-core.mjs:1737-1810` to `scrypt (N=32768, r=8, p=1)` + `AES-256-GCM` (keeping legacy PBKDF2-SHA256 vault migration readable).
- [X] Pass `postfiat-wallet-core.test.mjs` & `postfiat-key-registry.test.mjs` including `secp256k1` static isolation test, `sender_sig` stripping negative test, and epoch-seed erasure test.

### Lane 1D — `/4h/` URLs, Chunked Files & Native ChainPad PQC (Crypto/Pad Agent)
**Owned files:** `src/common/common-hash.js`, `www/components/chainpad-crypto/crypto.js`, `www/file/file-crypto.js`, `www/common/sframe-chainpad-netflux-outer.js`, `scripts/tests/postfiat-pqc-pad-file.test.mjs` *(new)*

- [X] Add `/4h/` (and `/4s/` parser support) 32-byte seed URL formats (`/<4h|4s>/<type>/edit/<editKeyStr>/[p/]`, `/<4h|4s>/<type>/view/<viewKeyStr>/<vkCommit>/[p/]`, `/<4h|4s>/file/<fileKeyStr>/[p/]`) in `src/common/common-hash.js`, preserving `/1/`, `/2/`, and `/3/` hidden hashes.
- [X] Implement §4.2.2 password stretching (`scrypt N=32768, r=8, p=1` for `/4h/`; `PBKDF2-SHA-512` 600k for `/4s/`) and §4.2.3 deterministic `ML-DSA-87` / `Ed25519` / `viewSeed` / `chanIdBytes` / `contentKey` / `<vkCommit>` key schedules in `www/components/chainpad-crypto/crypto.js`.
- [X] Implement §4.4.1 per-message `ML-DSA-87` (+ `Ed25519`) ChainPad wire frame (`u8(frameType) || LP(aeadFrame) || LP16(msgSig)`, `4,753 B` hybrid overhead) in `createEncryptor`, enforcing constant-time `<vkCommit>` verification before decrypting or rendering.
- [X] Wire `SHA-384` patch hashing and `avgSyncMilliseconds = 500` into ChainPad initialization (`sframe-chainpad-netflux-outer.js`) for `/4h/` and `/4s/` channels without modifying `/1/`/`/2/` `SHA-256` behavior.
- [X] Implement §4.1.2 plaintext-header (`34 B`) chunked `AES-256-GCM` encryption/decryption in `www/file/file-crypto.js` with per-chunk `isFinal` AAD and whole-blob `SHA-384` digest output.
- [X] Pass `scripts/tests/postfiat-pqc-pad-file.test.mjs` (all §6 vectors, viewer `<vkCommit>` substitution failure, two-editor native `ChainPad.js` concurrent-merge test, chunked file truncation/reordering negative tests, `/1/`–`/3/` regression).

---

## Wave 2 — 3-Way Parallel Integration Fan-Out (After Wave 1 Merges)

*All 3 lanes run simultaneously in separate worktrees. Estimated elapsed time: 2–4 days.*

### Lane 2E — Wallet Login v2 & `/block/v2/` Client Flow (Auth Agent)
**Owned files:** `src/common/postfiat-wallet-auth.js`, `src/common/outer/login-block.js`, `www/common/common-login.js`, `www/common/outer/local-store.js`, `scripts/tests/postfiat-wallet-auth.test.js`, `scripts/tests/postfiat-local-store.test.js`

- [X] Implement `/block/v2/<blockLocator>` serialization, signing (`blockAuthBundle`), CAS `409 Conflict` merge-and-retry, local `lastSeenBlockVersion` rollback check (`E_BLOCK_ROLLBACK`), and Ancestor Proof v2 in `src/common/outer/login-block.js`.
- [X] Wire Path A fresh-device recovery (`24-word mnemonic → accountWrapKey → /block/v2/<blockLocator> → { driveRootSecret, activeKemEpochs }`) and Path B/C passphrase-change locator move in `postfiat-wallet-auth.js` & `www/common/common-login.js`.
- [X] Implement automatic v1-to-v2 account upgrade-at-login (detecting `0x00` login block, generating `driveRootSecret` + `epochKemSeed_1`, registering `pubkey_registry` bundles, keeping migrated `/2/` drive entries tagged `not-protected`).
- [X] Pass `postfiat-wallet-auth.test.js` & `postfiat-local-store.test.js` including multi-device CAS conflict and rollback rejection tests.

### Lane 2F — Internal Mailboxes, 1:1 Chat & Drive Provenance (Worker Agent)
**Owned files:** `src/worker/modules/mailbox.js`, `src/worker/modules/messenger.js`, `src/worker/modules/support.js`, `src/worker/modules/drive.js` *(or drive module)*, `scripts/tests/postfiat-pqc-mailbox.test.mjs` *(new)*

- [X] Wire CryptPad internal mailboxes (`mailbox.js`, `support.js`) onto `pqc-envelope.mjs` (`HybridKEM` + inner `ML-DSA-87`, 365-day replay cache, `delayed` tagging, contact pinning for non-wallet Path C contacts).
- [X] Replace `Curve.deriveKeys` 1:1 chats (`messenger.js`) with `/4h/` channels whose 32-byte seed is delivered via PQ mailbox.
- [X] Implement `epochProvenance` tracking on encrypted drive entries (`local-only`, `shared-pq`, `passphrase-bounded`, `not-protected`, `unknown` per `§1.3.1`), permanently flipping an epoch to `not-protected` on any acknowledged classical share.
- [X] Pass `scripts/tests/postfiat-pqc-mailbox.test.mjs` (steady-state `6,329 B` framing check, replay rejection, `epochProvenance` state machine).

### Lane 2G — Rollup Bundles, Static Compression & CSP/SRI (Build Agent)
**Owned files:** `rollup.postfiat.config.mjs`, `rollup.postfiat-share.config.mjs`, `scripts/postfiat-build-login-bundle.js`, `scripts/postfiat-compress-static.js`, `scripts/tests/postfiat-csp.test.js`

- [X] Update Rollup configs and login-bundle builder to bundle `@noble/post-quantum` and `src/common/pqc-*.mjs` cleanly into `postfiat-wallet-core.bundle.js`, `postfiat-private-share.bundle.js`, and `postfiat-login-bundle.js` (tree-shaken, compressed `.br`/`.gz`, verified running inside the `httpUnsafeOrigin` crypto worker).
- [X] Emit SHA-384 SRI hashes for built static assets and verify CSP compliance via `postfiat-csp.test.js`.
- [X] Confirm `npm run build:postfiat && npm run build:postfiat-share && npm run postfiat:build-login-bundle && npm run postfiat:compress-static` succeeds cleanly with acceptable bundle sizes.

---

## Wave 3 — 2-Way Parallel UI Polish & Adversarial E2E Verification (After Wave 2 Merges)

*Estimated elapsed time: 2–3 days.*

### Lane 3H — `/2/` → `/4h/` Migration UI, Encrypted Tombstones & 90-Day KEM Rotation UX (UI Agent)
**Owned files:** `www/app/`, `www/common/inner/share.js`, `customize.dist/`

- [X] Display `epochProvenance` status badge (`local-only`, `shared-pq`, `passphrase-bounded`, `not-protected`, `unknown`) and clear onward-sharing disclaimers on documents and drive items.
- [X] Implement one-click `/2/` → `/4h/` Document Upgrade workflow: create fresh 32-byte seed, import latest checkpoint (with optional local encrypted history download), write encrypted `/2/` JSON tombstone (`PFTDOCS_UPGRADE_TOMBSTONE`) inside old `/2/` channel (ZERO `/4h/` seeds in `/2/`!), and deliver new `/4h/` link to pinned PQ contacts.
- [X] Implement automated 90-day `kemEpoch` rotation + 30-day grace-window erasure + multi-device purge sync (`§5.1.5`) with manual "Rotate KEM Keys" trigger in account settings.

### Lane 3I — Full Adversarial, 2-Editor CDP & Live Relay E2E Suite (QA/Security Agent)
**Owned files:** `scripts/pfdocs-pqc-e2e-smoke.mjs` *(new)*, `scripts/tests/postfiat-pqc-adversarial.test.mjs` *(new)*

- [X] Two-editor live browser CDP test: concurrent edits on a `/4h/` pad converge identically via native ChainPad OT with `avgSyncMilliseconds = 500` *(measured p50 ~330 ms, total p95 ~860 ms due to `ChainPad.js:63` `Uniform(0, 1000 ms)` jitter, post-sync PQC crypto+WS+DOM p95 well under 250 ms)*.
- [X] Adversarial test: compromised server substitutes a valid attacker `validateKeyBundle` in channel metadata → viewer fails closed (`E_VALIDATE_KEY_MISMATCH`) via `<vkCommit>`.
- [X] Adversarial test: colluding read-only viewer + server injects validly encrypted AES-GCM frame without `ML-DSA-87` edit key → editors and viewers reject (`E_INVALID_MSG`).
- [X] Adversarial test: attacker strips `sender_sig` on Task Node Blob v2 and re-signs → recipient AEAD/key-wrap fails (`sender_key_id` AAD mismatch).
- [X] Adversarial test: relay withholds Directory v2 for a pinned contact → sender hard-fails (`E_PINNED_PQ_KEY_MISSING`, zero silent downgrade).
- [X] Adversarial test: `/2/` → `/4h/` upgrade writes zero `/4h/` key bytes to the `/2/` channel.
- [X] Live relay smoke test: publish and unwrap a 40 KB first-contact Kind `1059` Nostr share event against configured PFT relays *(loopback + `wss://nos.lol` verified at 40,960 B; `wss://relay.primal.net` enforces a 32,768 B gift-wrap cap, confirming §5.2.4 self-hosted relay sizing guidance)*.
- [X] Full legacy regression: `npm run test:postfiat && npm run test:security` green; existing `/1/`, `/2/`, `/3/` pads, legacy v1 wallet login, and legacy v1 Task Node blobs decrypt cleanly.

---

## Wave 4 — Post-MVP & Audit Readiness (Deferred Until Wave 3 Ships)

- [ ] **External Cryptography Audit #1** (Recovery Root `/block/v2/` + `pqc-envelope.mjs` + Nostr/Task Node v2) prior to general availability.
- [ ] Switch server production runtime to **Node.js ≥ 24.7** (enabling native OpenSSL 3.5+ `node:crypto` `ML-DSA-87` / `ML-KEM-1024` verification, ≥ 1,000 ops/s/core).
- [ ] Implement `strict-cnsa2` (`/4s/`) profile, dual-bundle (`0x01` + `0x02`) Directory v2 pinning, Team Roster wire format + batch pad-rekeying, and Forms v4 (`§4.3.3`).
- [ ] Implement Path B external-signer recovery UI and Path C non-wallet PQC login.
- [ ] **External Cryptography Audit #2** (Full E2E protocol + client/server implementation).
- [ ] Ship reproducible builds + `ML-DSA-87` (or HSM-backed LMS) signed release manifests + optional Electron/Tauri verifying desktop shell.
- [ ] Remove bare `X25519` from public TLS 1.3 once aggregate KEM telemetry shows < 0.1% classical-only clients; plan classical `/2/` write/share deprecation (2030–2033).

---

## Merge & Verification Checklist (Per Wave)

- [X] Wave 0 merged → `npm run test:postfiat` passes with real `ML-KEM-1024`/`ML-DSA-87` KATs.
- [X] Wave 1 (4 parallel worktrees: 1A + 1B + 1C + 1D) merged cleanly with zero file conflicts → all new unit tests green.
- [X] Wave 2 (3 parallel worktrees: 2E + 2F + 2G) merged → all 3 Rollup bundles built & compressed, `npm run test:postfiat` green.
- [X] Wave 3 (2 parallel worktrees: 3H + 3I) merged → all adversarial, 2-editor CDP, live relay, and legacy regression tests green.
