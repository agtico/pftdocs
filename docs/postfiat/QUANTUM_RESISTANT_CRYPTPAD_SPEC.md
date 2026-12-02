# Quantum-Resistant CryptPad Specification (Post Fiat Docs / `pftdocs`)

**Status:** Draft Engineering Specification (Revision 7)  
**Target Codebase:** `pftdocs` pinned at commit `fdc09c3b003e86e0e9e5ae8ea8a24f285d5feeaa` (2026-11-16, CryptPad `2026.2.2` fork + Post Fiat wallet, Nostr, and Task Node extensions)  
**Algorithm Alignment Target:** NIST FIPS 203 (`ML-KEM-1024`), NIST FIPS 204 (`ML-DSA-87`), AES-256-GCM, SHA-384 / SHA-512 (CNSA 2.0 algorithm set)  
**Date:** 2026-12-02

---

## 1. Purpose, Profiles, Target Outcomes, and Threat Model

### 1.1 Purpose
This specification defines the cryptographic primitives, deterministic wire encodings, key-derivation schedules, server validation interfaces, Post Fiat extensions, and phased rollout plan required to migrate `pftdocs` from classical elliptic-curve cryptography (`X25519`, `Ed25519`, `secp256k1`) to a post-quantum architecture aligned with the NSA CNSA 2.0 algorithm set.

### 1.2 Operating Profiles and Cross-Profile Interoperability
Implementations MUST support cryptographic agility via two explicitly configured profiles:

| Profile | Suite ID (`u8` / JSON / URL Prefix) | KEM | Signatures | Symmetric AEAD | Hash / KDF |
|---|---|---|---|---|---|
| `hybrid-cnsa2` (Default) | `0x01` / `"PQC_HYBRID_CNSA2_V1"` / `/4h/` | `ML-KEM-1024` + `X25519` | `ML-DSA-87` + `Ed25519` | Subkeyed `AES-256-GCM` | `SHA-384` / `SHA-512`, `HKDF-SHA-512` |
| `strict-cnsa2` | `0x02` / `"PQC_STRICT_CNSA2_V1"` / `/4s/` | `ML-KEM-1024` | `ML-DSA-87` | Subkeyed `AES-256-GCM` | `SHA-384` / `SHA-512`, `HKDF-SHA-512` |
| Legacy (Migration Compatibility) | `0x00` / `"LEGACY_NACL_V2"` / `/1/`, `/2/` | `X25519` | `Ed25519` | `XSalsa20-Poly1305` | `SHA-512` |

**Cross-Profile Interoperability and Anti-Downgrade Rules (Normative):**
1. Every published `canonicalPublicKeyBundle` (§3.2) carries its own `bundleSuite` (`0x01` or `0x02`) and an `allowedEnvelopeMask` bitfield (`0x01` = accepts `0x01` KEM/AEAD envelopes; `0x02` = accepts `0x02` KEM/AEAD envelopes).
2. **Envelope Suite Selection (KEM/AEAD Only):** Every encrypted frame carries `envelopeSuite` (`0x01` or `0x02`), which selects KEM and AEAD parameters only. `strict-cnsa2` recipients publish `allowedEnvelopeMask = 0x02` and MUST reject `0x01` or `0x00` envelopes. `hybrid-cnsa2` recipients publish `allowedEnvelopeMask = 0x03` (preferring `0x01`); a `hybrid-cnsa2` sender encapsulating to a `strict-cnsa2` recipient selects `envelopeSuite = 0x02`.
3. **Signature Suite Independence:** Signature verification NEVER reads `envelopeSuite`. Verifiers MUST verify every signature algorithm present in the signer's pinned bundle (`signerBundle.bundleSuite`, §3.3). A `strict-cnsa2` client MUST NOT accept signatures from a `0x01` bundle. A `hybrid-cnsa2` user who communicates with `strict-cnsa2` contacts publishes a separate `0x02` identity bundle (with its own `keyId`) and signs messages to strict contacts using that `0x02` bundle.
4. **Mixed-Profile Pads and Teams:** Each channel has one immutable suite encoded in its URL prefix (`/4h/` or `/4s/`). `strict-cnsa2` clients MUST NOT open `/4h/` channels; mixed hybrid and strict collaboration MUST use a `/4s/` channel (which `hybrid-cnsa2` clients operate in pure `0x02` mode).
5. **Excluded KEMs:** `X-Wing` and `X25519MLKEM768` MUST NOT be used in the application-layer E2E envelope because both instantiate `ML-KEM-768` rather than CNSA 2.0's `ML-KEM-1024`.

### 1.3 Target Outcomes, Provenance States, Deviations, and Non-Goals
This specification defines target properties and release criteria; a deployed instance provides these properties only after passing the verification gates in §8.

#### 1.3.1 Client-Evaluable Per-Epoch HNDL Provenance
A client MUST NOT label a document epoch as HNDL-protected solely because it uses a `/4h/` or `/4s/` URL. Each encrypted drive entry maintains an `epochProvenance` record (`{ seedOrigin: "local-v4" | "imported-link", rootStrength: "full-256" | "passphrase-bounded", shares: [{ envelopeSuite, recipientKeyId, timestamp }], status }`) resolving to one of five locally checkable states:

| Provenance State | Required Local Conditions |
|---|---|
| `local-only` | Locally created fresh 256-bit `/4h/` or `/4s/` seed (`seedOrigin == "local-v4"`), stored exclusively in a `full-256` v2 drive (Path A 24-word mnemonic or ≥ 256-bit keyfile), never shared by any means |
| `shared-pq` | Same as `local-only`, except shared exclusively via `0x01`/`0x02` PQ envelopes to PQ-capable recipients; UI MUST display *"Onward sharing by recipients is outside this client's visibility"* |
| `passphrase-bounded` | Otherwise `local-only` or `shared-pq`, but stored in a Path B or Path C drive backed by a < 256-bit passphrase |
| `not-protected` | Any legacy `/1/` or `/2/` seed, any seed ever stored in a classical v1 drive, or any `/4h/`/`/4s/` epoch where the user explicitly acknowledged a classical `0x00` share (permanent for that epoch) |
| `unknown` | Any `/4h/` or `/4s/` seed received from another collaborator (the receiving client cannot audit prior or third-party handling) |

#### 1.3.2 CNSA 2.0 Deviations and Residual Classical Exposures

| Area | Deviation / Residual Exposure | Scope | End-State / Mitigation |
|---|---|---|---|
| `hybrid-cnsa2` profile | Retains `X25519` and `Ed25519` alongside `ML-KEM-1024` / `ML-DSA-87` | Transition default | Eliminated in `strict-cnsa2` (`0x02`) |
| Password stretching | `hybrid-cnsa2` uses `scrypt` (RFC 7914); `strict-cnsa2` uses `PBKDF2-HMAC-SHA-512` (600,000 iterations) | Login and `/4h/`/`/4s/` password pads | `PBKDF2` trades memory-hardness for CNSA hash compliance; `strict-cnsa2` requires high-entropy passphrases or keyfiles for account roots |
| Public-browser TLS edge | Stock browsers negotiate `X25519MLKEM768` (ML-KEM-768) and rely on classical X.509 server certificates | Clearnet transit | Private `strict-cnsa2` edges enforce `SecP384r1MLKEM1024:MLKEM1024` + `TLS_AES_256_GCM_SHA384`; PQ TLS certificates depend on browser root programs (§7.2) |
| Nostr outer wrapper | Outer NIP-59/NIP-44 gift wrap uses classical `secp256k1` | Nostr routing metadata / social graph | Inner `0x01`/`0x02` envelope protects document links and payloads; relay metadata remains classically exposed |
| First-contact identity bootstrap | `walletProof` (`secp256k1`) and XRPL anchor are classical; Path B salt endpoint allows existence probing for a known wallet address | Active post-CRQC MitM on unpinned first contact; Path B registration enumeration | Mitigated after first contact by local `pqKeyId` pinning and `ML-DSA-87`-signed rotations (§5.2.3); rate-limit `/block/v2/salt/` lookups and require invite/session auth for new Path B registrations (§5.1.1) |
| Static KEM forward secrecy | Per-epoch KEM seeds are erased from `/block/v2/` after the 30-day grace window (§5.1.5) | Compromise of `driveRootSecret`, live device memory, or future `/block/v2/` snapshots | Protects expired epochs against live device or `driveRootSecret` compromise; does not protect against an adversary who holds both an archived pre-erasure `/block/v2/` server backup and `accountWrapKey` |

#### 1.3.3 Explicit Non-Goals
- **No NSA Approval or NSS Accreditation:** Algorithm alignment is distinct from FIPS 140-3 module validation, NIAP Common Criteria evaluation, and CSfC listing. Browser-delivered JavaScript has no CMVP-validated browser PQC module and trusts the serving origin for code integrity (§7.3).
- **No Retroactive Secrecy:** Seeds previously sent over `X25519`, `NIP-44`, or derived from an exposed XRPL `secp256k1` signature must be assumed recoverable if archived. Key rotation protects future epochs only.

### 1.4 Consolidated Adversarial Threat Model

| Adversary | Capabilities | Protected By | Residual Exposure |
|---|---|---|---|
| A1: Passive Archiver (HNDL) | Records TLS traffic, Nostr relays, IPFS blobs, and server disks for future CRQC decryption | `ML-KEM-1024` envelopes (§4.3, §5.2, §5.3), 256-bit `/4h/`/`/4s/` seeds (§4.2), subkeyed `AES-256-GCM` (§4.1), mnemonic-isolated drive root (§5.1) | Legacy `0x00` ciphertexts; outer Nostr NIP-59 metadata; stock-browser `ML-KEM-768` TLS metadata; static KEM exfiltration prior to epoch expiry |
| A2: Compromised Storage Server (No Keys) | Reads stored pads/blobs/metadata; attempts to substitute `validateKeyBundle` or inject forged patches | AEAD confidentiality (`contentKey` never leaves client); `<vkCommit>` in `/4h/`/`/4s/` view URLs pins `validateKeyBundle` (§4.2); `ML-DSA-87` batch signatures (§4.4.1) | Traffic/timing metadata; withholding, truncation, rollback to stale checkpoints, or equivocation across viewers; malicious JS delivery unless mitigated by verifying desktop client (§7.3) |
| A3: Compromised Server + Colluding Read-Only Viewer | Holds `viewKeyStr` (`contentKey`) and controls relay/storage; attempts to forge edits displayed to editors or other viewers | Per-message `ML-DSA-87` (+ `Ed25519`) signatures over ChainPad messages verified by all clients against `<vkCommit>`-pinned `validateKeyBundle` (§4.4) | **Pads:** Cannot forge edits, but can withhold messages, truncate recent history, serve a stale checkpoint to joining clients, or equivocate unless clients compare checkpoint hashes out-of-band. **Uploaded files (§4.1.2):** Symmetric AEAD only (no writer signature); link-holders colluding with the server can substitute file blobs unless the referencing pad/drive pins the blob's `SHA-384` ciphertext hash |
| A4: Active Post-CRQC Attacker | Breaks `secp256k1`, `X25519`, and `Ed25519` in real time | Pinned `pqKeyId` continuity (§5.2.3), `ML-DSA-87` signatures on rotations/batches/RPC, Path A mnemonic-isolated drive root (§5.1) | First-contact (unpinned) XRPL/Nostr identity bootstrap and Path B initial salt registration prior to local pinning; unmigrated `v1` accounts |

---

## 2. Current `pftdocs` Inventory and Codebase Constraints

All repository file and line citations below were audited locally against commit `fdc09c3b003e86e0e9e5ae8ea8a24f285d5feeaa` (2026-11-16).

### 2.1 Cryptographic Surface Inventory

| Surface | File and Lines (`fdc09c3b0`) | Current Primitives | Quantum Exposure | Target Replacement |
|---|---|---|---|---|
| Pad and drive symmetric content | `www/components/chainpad-crypto/crypto.js:35-51` | `XSalsa20-Poly1305` (256-bit key, 192-bit nonce) | Low (Grover); non-CNSA | Subkeyed `AES-256-GCM` (§4.1.1) |
| Encrypted file uploads | `www/file/file-crypto.js:70-220` | Chunked `XSalsa20-Poly1305` (128 KiB chunks) | Low (Grover); non-CNSA | Plaintext-header chunked `AES-256-GCM` (§4.1.2) |
| URL seeds (`editKeyStr`, `fileKeyStr`, team seed) | `www/components/chainpad-crypto/crypto.js:163,239,285,783` | 18 random bytes (144 bits) | Medium (~72-bit Grover) | 32 random bytes (256 bits) under `/4h/` and `/4s/` (§4.2) |
| Seed-to-key derivation | `www/components/chainpad-crypto/crypto.js:196-310` | Unstretched `SHA-512(pwd \|\| seed)` | Fast offline password crack; non-HKDF | `scrypt` / `PBKDF2-SHA-512` + `HKDF-SHA-512` (§4.2) |
| Pad write signatures | `www/components/chainpad-crypto/crypto.js:119-143`, `lib/crypto.js:11-16` | Per-patch `Ed25519` | Medium (forgery post-CRQC) | Per-sync-message `ML-DSA-87` (+ `Ed25519`) signatures with 500 ms ChainPad coalescing (§4.4) |
| Mailboxes, Teams, 1:1 Curve chat, Forms | `www/components/chainpad-crypto/crypto.js:314-705`, `src/worker/modules/mailbox.js`, `team.js`, `support.js` | Double-layer `X25519` `nacl.box` + `Ed25519` | Critical (HNDL — leaks pad seeds) | Transcript-bound Hybrid `ML-KEM-1024 + X25519` + inner `ML-DSA-87` (§4.3) |
| Login block and KDF (password and wallet) | `src/common/common-credential.js:106-113`, `src/common/outer/login-block.js:62-90` | `scrypt` → `XSalsa20-Poly1305` + `Ed25519` | Low confidentiality; `Ed25519` auth | Deterministic `/block/v2/<blockLocator>` + `blockAuthBundle` (`ML-DSA-87`) wrapping `driveRootSecret` (§4.5, §5.1) |
| Post Fiat wallet-derived login | `src/common/postfiat-wallet-auth.js:75-98`, `www/common/common-login.js:366-378` | XRPL `secp256k1` signature → iterated `SHA-512` → master drive entropy | Critical (HNDL — on-chain pubkey break unlocks drive) | `accountWrapKey` from 24-word BIP-39 seed (Path A) or passphrase + wallet-indexed salt (Path B) wrapping `driveRootSecret` (§5.1) |
| Post Fiat Nostr private sharing | `src/postfiat/nostr-private-share.mjs:100-109,469-580`, `src/postfiat/nostr-identity.mjs:76-240`, `src/postfiat/live-pad-share.mjs` | NIP-44 v2 + NIP-59 (`secp256k1` ECDH + Schnorr + ChaCha20/HMAC-SHA256) | Critical (HNDL — archived relay events leak pad links) | Inner PQC Share Envelope v2 (`0x01`/`0x02`) inside NIP-59 + Inbox Directory v2 with `pqKeyId` pinning (§5.2) |
| Task Node encrypted blobs (IPFS) | `src/postfiat/wallet-core.mjs:32,379-460`, `src/postfiat/key-registry.mjs:5-131` | `ENC_X25519_XCHACHA20P1305` (`X25519` key wrap) | Critical (HNDL — archived IPFS blobs) | `ENC_MLKEM1024_X25519_AES256GCM` (v2) with `sender_key_id` bound in all AADs + XRPL DID/`xrpl.toml` anchor (§5.3) |
| Local browser wallet vault | `src/postfiat/wallet-core.mjs:1737-1810` | `PBKDF2-SHA256` (250k) + `AES-256-GCM` | Low (password-bounded) | `scrypt` (`N=32768, r=8, p=1`) → `AES-256-GCM` (`PBKDF2-SHA-512` 600k in strict) |
| Ownership, pinning, upload cookies, RPC | `lib/hk-util.js:120-127`, `lib/workers/db-worker.js:771-842`, `lib/http-worker.js:2068-2114` | `Ed25519` | Medium (forgery post-CRQC) | `pubkey_registry` (`keyId`) + native `ML-DSA-87` detached verify (§4.5) |
| ChainPad internal patch-chain hash | `chainpad` | `SHA-256` | Low; non-CNSA | `SHA-384` for `/4h/` and `/4s/` channels (§4.4.1) |

### 2.2 Hard-Coded Codebase Assumptions Requiring Refactor
1. **URL Hash `/3/` Collision:** `src/common/common-hash.js:81-95` (`Hash.getHiddenHashFromKeys`) already reserves `/3/` for seedless hidden drive-only links (`/3/<type>/<mode>/<channel>/`). PQ seed-bearing URLs MUST use `/4h/` (hybrid) and `/4s/` (strict).
2. **Hard-Coded 64-Byte Signature Stripping:** `www/components/chainpad-crypto/crypto.js:139,352,524,551,683` and `lib/http-worker.js:2087` slice signatures with `.subarray(64)`. All signed envelopes MUST move to length-prefixed framing (`LPB-v1`).
3. **Hard-Coded Key and Signature Byte Lengths:** `lib/hk-util.js:120-127` rejects keys `!== 32` bytes; `lib/workers/db-worker.js:821-827` rejects `pubBuffer.length !== 32` and `signatureBuffer.length !== 64`.
4. **Raw Public Keys in Storage Paths (`NAME_MAX` Overflow):** `src/common/outer/login-block.js:124-131` (`/block/<pub[0..2]>/<pub>`) and `lib/http-worker.js:2089` embed raw public keys in paths. A 2,592-byte `ML-DSA-87` public key exceeds Linux `NAME_MAX` (255 bytes) and MUST be replaced by bounded `blockLocator` (43 chars) or `keyId` (64 chars) paths.
5. **XRPL Field Limits:** `src/postfiat/key-registry.mjs` uses `MessageKey` (33 B max) and `Domain` (256 B max, shared with `xrp-ledger.toml`). A 1,568-byte `ML-KEM-1024` public key requires an off-chain content-addressed bundle anchored without colliding with `Domain` (§5.3.2).

---

## 3. Canonical Encoding, Enumerations, Key Identifiers, and Primitives

### 3.1 Canonical Binary Encoding (`LPB-v1`) and JSON Boundary
All binary cryptographic frames, key bundles, AADs, HKDF `info` strings, and signature inputs MUST use big-endian **Length-Prefixed Binary v1 (`LPB-v1`)**:
- `u8(x)`: 1-byte unsigned integer; `u16(x)`: 2-byte BE; `u32(x)`: 4-byte BE; `u64(x)`: 8-byte BE
- `LP(b)`: `u32(len(b)) || b` (for byte slices or UTF-8 strings)
- `LP16(b)`: `u16(len(b)) || b` (for keys, ciphertexts, and signatures ≤ 65,535 bytes)

High-level JSON payloads (mailbox inner payloads in §4.3.2, Task Node v2 envelopes in §5.3.3) MUST use **RFC 8785 (JCS)** canonical JSON serialization with standard base64 for embedded binary fields (base64url without padding where explicitly specified).

### 3.2 Canonical Public Key Bundle, Roles, Frame Types, and `keyId`

`keyRole` Enumeration (`u8`):
- `0x01` = `account-identity` (mailbox / drive / team KEM + signing bundle)
- `0x02` = `channel-write` (pad / drive channel write-verification bundle; KEM lengths = `0`)
- `0x03` = `form-channel` (form write-verification + respondent encryption KEM bundle)
- `0x04` = `tasknode` (Task Node IPFS KEM + sender signing bundle)
- `0x05` = `login-block-auth` (login block write-authorization bundle; KEM lengths = `0`)
- `0x06` = `nostr-share` (Nostr private sharing KEM + signing bundle)

`frameType` Enumeration (`u8`):
- `0x01` = `chainpad-patch`, `0x02` = `chainpad-checkpoint`, `0x03` = `drive-entry`, `0x04` = `mailbox`, `0x05` = `login-block`, `0x06` = `tasknode-blob`, `0x07` = `form-response`

`canonicalPublicKeyBundle` Layout:
```text
canonicalPublicKeyBundle :=
    u8(0x01)                 // bundleVersion
 || u8(bundleSuite)          // 0x01 (hybrid-cnsa2) or 0x02 (strict-cnsa2)
 || u8(keyRole)              // 0x01..0x06
 || u8(allowedEnvelopeMask)  // 0x03 (hybrid+strict) for 0x01; 0x02 (strict only) for 0x02
 || LP16(pk_mlkem1024)       // 1568 B if role has KEM (0x01,0x03,0x04,0x06), else 0 B
 || LP16(pk_x25519)          // 32 B if bundleSuite==0x01 & role has KEM, else 0 B
 || LP16(pk_mldsa87)         // 2592 B (always present)
 || LP16(pk_ed25519)         // 32 B if bundleSuite==0x01, else 0 B
```
A full `bundleSuite = 0x01`, `keyRole = 0x01` bundle is `4 + (2+1568) + (2+32) + (2+2592) + (2+32) = 4,236 bytes`.
- `keyId_bytes = SHA-384(canonicalPublicKeyBundle)` (48 bytes)
- `keyId_str = base64url_nopad(keyId_bytes)` (64 URL- and filename-safe ASCII characters)

### 3.3 Standardized HKDF and Pure FIPS 204 Signing Conventions
1. **HKDF-SHA-512 (RFC 5869):** All calls use named parameters `HKDF-SHA-512(salt, ikm, info, len) := HKDF-Expand(HKDF-Extract(salt, ikm), info, len)` with `LP`-framed `info` components.
2. **Pure FIPS 204 `ML-DSA-87` Signing (No Ad-Hoc Pre-Hashing):**
   - `ML-DSA-87` MUST be called in pure FIPS 204 mode `ML-DSA.Sign(sk_mldsa87, M, ctx)` with an explicit ASCII `ctx` string (1..255 bytes).
   - **Hybrid Signature (`bundleSuite = 0x01`, 4,695 bytes):**
     ```text
     hybridSig := LP16(sig_mldsa87) || LP16(sig_ed25519)   // (2+4627) + (2+64) = 4,695 B
     ```
     where `sig_mldsa87 = ML-DSA-87.Sign(sk_mldsa87, M, ctx)` and `sig_ed25519 = Ed25519.Sign(sk_ed25519, LP("pftdocs-pqc-v1:ed25519-ctx") || LP(ctx) || SHA-512(M))`. Verifiers MUST check both signatures over `(M, ctx)` and fail closed if either fails.
   - **Strict Signature (`bundleSuite = 0x02`, 4,631 bytes):**
     ```text
     strictSig := LP16(sig_mldsa87) || u16(0)              // (2+4627) + 2 = 4,631 B
     ```

### 3.4 Execution Isolation and Decapsulation Hygiene
1. Prefer native `crypto.subtle` / Node `node:crypto` over pure-JS implementations (§7.1).
2. Execute all key derivation, decapsulation, signing, and AEAD decryption inside the dedicated crypto Web Worker on the main application origin (`httpUnsafeOrigin`), keeping all raw key material isolated from the untrusted UI/document rendering sandbox (`httpSafeOrigin`, per `config/config.example.js:40-72`).
3. Return one uniform local error (`E_DECRYPT_FAILED`) on any KEM, MAC, or GCM failure; never emit decryption-failure telemetry or timing signals to the server or sender.

### 3.5 Key Hierarchy and Trust-Boundary Overview
```text
[Recovery Credential: 24-word BIP-39 Mnemonic | Path B Passphrase + Salt | Path C Password]
        |
        v (HKDF-SHA-512 / scrypt / PBKDF2-SHA-512)
  accountWrapKey (32 B) ---> blockLocator (43 chars) + blockAuthBundle (ML-DSA-87, role 0x05)
        |                               |
        | decrypts                      v authenticates /block/v2/<blockLocator> (monotonic blockVersion)
        +--------------------> Encrypted Login Block Payload:
                                 |-- driveRootSecret (32 B, CSPRNG) --> driveSymKey + long-term ML-DSA-87 signing keys
                                 |-- activeKemEpochs[E] (32 B, CSPRNG; NOT derived from driveRootSecret)
                                 |     --> Account / Nostr / Task Node ML-KEM-1024 + X25519 decapsulation keys
                                 +-- activeKemEpochs[E-1] (retained 30d grace, then erased from /block/v2/)

Browser Boundary: [httpUnsafeOrigin Crypto Web Worker: all keys/KEM/DSA] <--postMessage--> [httpSafeOrigin Sandbox: untrusted UI/docs only]
```

---

## 4. Core CryptPad PQC Protocol Specifications

### 4.1 Subkeyed `AES-256-GCM` and Plaintext-Header Chunked Files

#### 4.1.1 Single-Message AEAD Frame (`overhead = 51 bytes`)
Every symmetric message derives a unique 256-bit key and 96-bit nonce from a fresh 32-byte random `salt`, avoiding NIST SP 800-38D §8.3 random-nonce limits on multi-writer document keys:

```text
// extraContext: raw bytes (empty 0 bytes unless specified; e.g., UTF8(sender_key_id) for frameType=0x06)
salt       = CSPRNG(32)
aad        = u8(0x01) || u8(envelopeSuite) || u8(frameType) || LP(channelId) || LP(extraContext)
aadHash    = SHA-384(aad)                                     // 48 bytes
okm        = HKDF-SHA-512(
               salt = salt,
               ikm  = masterSymKey,
               info = LP("pftdocs-pqc-v1:aead-subkey") || LP(aadHash),
               len  = 44
             )
msgKey     = okm[0..32]; msgNonce = okm[32..44]
ct_and_tag = AES-256-GCM-Encrypt(msgKey, msgNonce, plaintext, aad)
```
Binary AEAD Frame: `u8(0x01) || u8(envelopeSuite) || u8(frameType) || u8[32](salt) || ct_and_tag` (`1 + 1 + 1 + 32 + 16 = 51 B` fixed overhead). Drive entries use `frameType = 0x03`, `channelId = driveChannelId`, `masterSymKey = driveSymKey`, `extraContext = ""`.

#### 4.1.2 Chunked File Encryption (`www/file/file-crypto.js`)
The 32-byte `fileSalt` is stored in an unencrypted, AAD-authenticated 34-byte header prefix before chunk 0:
```text
fileHeaderPrefix := u8(0x01) || u8(envelopeSuite) || u8[32](fileSalt)   // 34 B plaintext prefix
fileKey          := HKDF-SHA-512(
                      salt = fileSalt,
                      ikm  = fileMasterKey,
                      info = LP("pftdocs-pqc-v1:file:key") || LP(fileChanId),
                      len  = 32
                    )
```
For chunk `i` (`i = 0` for JSON metadata; `i = 1..N` for 128 KiB plaintext chunks; `isFinal = 1` iff `i == N`):
```text
chunkNonce = u32(0) || u64(i)
chunkAad   = fileHeaderPrefix || LP(fileChanId) || u64(i) || u8(isFinal)
chunkBox   = AES-256-GCM-Encrypt(fileKey, chunkNonce, chunkPlaintext, chunkAad)
```
Wire Layout: `fileHeaderPrefix (34 B) || u32(len(chunk0)) || chunk0 || chunk1 || ... || chunkN`. When a `/4h/` or `/4s/` pad or drive references an uploaded file, the referencing metadata SHOULD record `SHA-384` of the complete uploaded wire blob so viewers detect server-assisted file substitution (A3).

### 4.2 Suite-Tagged `/4h/` and `/4s/` URLs, Password Stretching, and Viewer Key Binding

#### 4.2.1 URL Formats (Preserving `/1/`, `/2/`, and `/3/` Hidden Hashes)
The URL prefix explicitly encodes `suiteId` (`4h` = `0x01` hybrid; `4s` = `0x02` strict) so clients never guess the password KDF or signature suite before fetching metadata:
- Edit URL: `/<4h|4s>/<type>/edit/<editKeyStr>/[p/]` (`editKeyStr`: 32 B → 43 base64url chars)
- View URL: `/<4h|4s>/<type>/view/<viewKeyStr>/<vkCommit>/[p/]` (`viewKeyStr`: 43 chars; `vkCommit`: 32 B → 43 chars)
- File URL: `/<4h|4s>/file/<fileKeyStr>/[p/]` (`fileKeyStr`: 43 chars)

#### 4.2.2 Password Stretching
When `p/` is set, clients stretch `UTF8(password)` before HKDF extraction:
```text
pwdSalt = SHA-384(LP("pftdocs-pqc-v1:url-pwd-salt") || LP(seedBytes))[0..32]
if urlSuite == 0x01 (/4h/):
    pwdKey = scrypt(password=UTF8(password), salt=pwdSalt, N=32768, r=8, p=1, dkLen=32)
else (urlSuite == 0x02 /4s/):
    pwdKey = PBKDF2-HMAC-SHA-512(password=UTF8(password), salt=pwdSalt, iterations=600000, dkLen=32)
```
When `p/` is absent, `pwdKey = 0x00 * 32`.

#### 4.2.3 Deterministic Document, Form, and File Key Schedule
From `editSeed = decodeBase64Url(editKeyStr)` (32 B) and `pwdKeyEdit` (computed with `seedBytes = editSeed`):
```text
mldsaSeed    = HKDF-SHA-512(salt=pwdKeyEdit, ikm=editSeed, info=LP("pftdocs-pqc-v1:doc:mldsa87-seed"), len=32)
ed25519Seed  = HKDF-SHA-512(salt=pwdKeyEdit, ikm=editSeed, info=LP("pftdocs-pqc-v1:doc:ed25519-seed"), len=32)   // 0x01 only
secondaryKey = HKDF-SHA-512(salt=pwdKeyEdit, ikm=editSeed, info=LP("pftdocs-pqc-v1:doc:secondary-sym"), len=32)  // matches crypto.js:259
viewSeed     = HKDF-SHA-512(salt=pwdKeyEdit, ikm=editSeed, info=LP("pftdocs-pqc-v1:doc:view-seed"), len=32)

// Form owner decryption KEM (only when type == "form"):
formKemSeed  = HKDF-SHA-512(salt=pwdKeyEdit, ikm=editSeed, info=LP("pftdocs-pqc-v1:form:mlkem1024-seed"), len=64)
formX25519Sk = HKDF-SHA-512(salt=pwdKeyEdit, ikm=editSeed, info=LP("pftdocs-pqc-v1:form:x25519-seed"), len=32)   // 0x01 only
```
Deterministic FIPS keygen: `(pk_mldsa87, sk_mldsa87) = ML-DSA-87.KeyGen_internal(mldsaSeed)` (FIPS 204); `(pk_mlkem1024, sk_mlkem1024) = ML-KEM-1024.KeyGen_internal(formKemSeed[0..32], formKemSeed[32..64])` (FIPS 203). Assemble `validateKeyBundle` per §3.2 (`keyRole = 0x02` for pads, `0x03` for forms) and compute `vkCommit = SHA-384(validateKeyBundle)[0..32]`.

From `viewSeed` (32 B) and `pwdKeyView` (computed with `seedBytes = viewSeed`):
```text
chanIdBytes    = HKDF-SHA-512(salt=pwdKeyView, ikm=viewSeed, info=LP("pftdocs-pqc-v1:doc:chan-id"), len=16)       // 32 hex chars
contentKey     = HKDF-SHA-512(salt=pwdKeyView, ikm=viewSeed, info=LP("pftdocs-pqc-v1:doc:content-key"), len=32)
formSubMldsa   = HKDF-SHA-512(salt=pwdKeyView, ikm=viewSeed, info=LP("pftdocs-pqc-v1:form:submit-mldsa"), len=32) // forms only
formSubEd25519 = HKDF-SHA-512(salt=pwdKeyView, ikm=viewSeed, info=LP("pftdocs-pqc-v1:form:submit-ed25519"), len=32) // forms 0x01
```
**Viewer and Respondent Key-Binding Rule (Mandatory):** Before rendering any document or encrypting any form answer, the client MUST verify `SHA-384(metadata.validateKeyBundle)[0..32] === decodeBase64Url(vkCommit)` (constant-time) and `metadata.validateKeyBundle.bundleSuite === urlSuite`. Any mismatch MUST fail closed (`E_VALIDATE_KEY_MISMATCH`).

File Schedule (`fileSeed = decodeBase64Url(fileKeyStr)`, 32 B; `pwdKeyFile` computed with `fileSeed`):
```text
fileChanId    = HKDF-SHA-512(salt=pwdKeyFile, ikm=fileSeed, info=LP("pftdocs-pqc-v1:file:chan-id"), len=24)       // 48 hex chars
fileMasterKey = HKDF-SHA-512(salt=pwdKeyFile, ikm=fileSeed, info=LP("pftdocs-pqc-v1:file:master-key"), len=32)
```

### 4.3 Transcript-Bound Hybrid KEM Combiner, Mailboxes, Teams, and Forms

#### 4.3.1 Transcript-Bound Hybrid KEM Combiner (`HybridKEM.Encaps` / `Decaps`)
*Design Rationale:* Standardized HPKE-PQ and LAMPS composite KEM drafts did not yet have uniform WebCrypto and `node:crypto` library support at draft time. The combiner below follows their full-transcript binding pattern over `HKDF-SHA-512` so migrating to a finalized HPKE-PQ suite requires only a new `envelopeSuite` ID.

- `envelopeSuite = 0x01` (`hybrid-cnsa2`):
  1. `(ct_pq, ss_pq) = ML-KEM-1024.Encaps(recipient.pk_mlkem1024)`; generate ephemeral X25519 `(eph_sk, eph_pk)`; `ss_cl = X25519(eph_sk, recipient.pk_x25519)` (reject all-zero shared secret).
  2. Derive `(encKey, encNonce)` (`contextLabel` = `"mailbox"`, `"form-response"`, or `"tasknode-filekey-wrap:" || recipient_key_id`):
     ```text
     kemTranscript  = u8(0x01) || LP16(ct_pq) || LP16(eph_pk) || LP16(recipient.pk_mlkem1024) || LP16(recipient.pk_x25519)
     transcriptHash = SHA-384(kemTranscript)
     okm = HKDF-SHA-512(
             salt = transcriptHash,
             ikm  = ss_pq || ss_cl,
             info = LP("pftdocs-pqc-v1:hybrid-kem-aead") || u8(0x01) || LP(contextLabel),
             len  = 44
           )
     encKey = okm[0..32]; encNonce = okm[32..44]
     ```
- `envelopeSuite = 0x02` (`strict-cnsa2`):
  ```text
  kemTranscript  = u8(0x02) || LP16(ct_pq) || LP16(recipient.pk_mlkem1024)
  transcriptHash = SHA-384(kemTranscript)
  okm = HKDF-SHA-512(
          salt = transcriptHash,
          ikm  = ss_pq,
          info = LP("pftdocs-pqc-v1:strict-kem-aead") || u8(0x02) || LP(contextLabel),
          len  = 44
        )
  ```

#### 4.3.2 Inner Authenticated Mailbox Envelope, Replay Policy, and Team Rotation
Sender identity and signature are encrypted inside AEAD to preserve server-side sender anonymity (`contextLabel = "mailbox"`):
```text
innerPayloadBytes := UTF8(JCS({   // RFC 8785
  "version": 1,
  "msgId": "<base64url 16-byte CSPRNG nonce>",
  "sentAt": "<RFC 3339 UTC timestamp>",
  "senderKeyId": "<64-char base64url SHA-384 of sender's canonicalPublicKeyBundle>",
  "senderPubKeyBundle": "<optional base64 bundle; required on first contact or rotation>",
  "msgType": "<string>",
  "body": { ... }
}))
sigM       = u8(0x01) || u8(envelopeSuite) || u8(senderBundle.bundleSuite)
          || LP(recipientKeyId_bytes) || LP(transcriptHash) || LP(innerPayloadBytes)
innerSig   = Sign(sender.sigKey, M=sigM, ctx="pftdocs-pqc-v1:mailbox-inner")   // §3.3
plaintext  = LP(innerPayloadBytes) || LP16(innerSig)
aad        = u8(0x01) || u8(envelopeSuite) || u8(0x04) || LP(recipientKeyId_bytes) || LP(transcriptHash)
ct_and_tag = AES-256-GCM-Encrypt(encKey, encNonce, plaintext, aad)
```
Outer Mailbox Wire Frame: `u8(0x01) || u8(envelopeSuite) || LP16(ct_pq) || LP16(eph_pk) || LP(ct_and_tag) || LP16(outerWriteGateSig)`.
In `envelopeSuite = 0x02`, `eph_pk` MUST be empty (`u16(0)`). When spam control is enabled on a mailbox channel, `outerWriteGateSig` is a §3.3 detached signature (`ctx = "pftdocs-pqc-v1:mailbox-gate"`) over all preceding bytes under the channel's shared write key; otherwise `u16(0)`.

- **Store-and-Forward Replay Policy:** Recipients persist `(senderKeyId, msgId)` in the encrypted drive for `R = mailboxRetentionWindow` (default 365 days) and reject duplicates (`E_REPLAY`). Messages MUST be rejected if `sentAt < (now - R)` (`E_MESSAGE_EXPIRED`) or `sentAt > (now + 10 minutes)` (`E_CLOCK_SKEW`). Messages with `(now - R) <= sentAt < (now - 30 days)` are accepted and tagged `delayed` in the UI rather than silently dropped.
- **Contact Pinning (All Accounts):** Mailbox recipients pin every sender's identity on first contact—indexed by `walletAddress` for wallet/Nostr contacts (§5.2.3) and by long-term signing `keyId` for Path C non-wallet accounts—requiring `rotationSig` from the pinned long-term `ML-DSA-87` signing key for any key update.
- **Overhead:** Steady-state binary framing overhead = `6,329 bytes` (§6.4), excluding mandatory inner JSON fields (`msgId`, `sentAt`, `senderKeyId`, `msgType`, ~180 B). First-contact messages embedding a base64-encoded 4,236 B bundle (~5,648 B JSON string) total ~12 KB raw.
- **Privacy Trade-Off:** Inner `ML-DSA-87` signatures are non-repudiable (unlike `nacl.box`); document in `docs/postfiat/SECURITY_MODEL.md`.
- **Team, Shared Folder, and 1:1 Chat Surfaces:**
  - **Shared folders and 1:1 chats** are standard `/4h/` or `/4s/` channels (§4.2, §4.4) whose 32-byte edit seed is generated by the initiator and delivered to peers via the §4.3.2 mailbox envelope (replacing legacy `Curve.deriveKeys` static-static X25519 channels in `crypto.js:356-379`).
  - **Team rosters** use a `/4h/` or `/4s/` roster channel whose member list is signed by team admin identity bundles; rotating a team from epoch `N` to `N+1` generates a fresh 32-byte team seed, creates a new `/4h/` or `/4s/` team drive channel, and runs a batch pad-rekey workflow over individual pads/folders inside the team drive (rotating the team drive seed alone does not revoke a removed member's copies of individual pad seeds).

#### 4.3.3 Form Submission Protocol
1. At form creation, the author derives the form's `validateKeyBundle` (`keyRole = 0x03`, containing `pk_mlkem1024`, `pk_x25519`, `pk_mldsa87`, `pk_ed25519`) and `submitValidateBundle` (`keyRole = 0x02`, derived from `viewSeed` via `formSubMldsa`/`formSubEd25519`, §4.2.3), registering both on the form's schema and response channels.
2. Respondent opens `/<4h|4s>/form/view/<viewKeyStr>/<vkCommit>/`, verifies `metadata.validateKeyBundle` against `<vkCommit>` (§4.2.3), extracts `(pk_mlkem1024, pk_x25519)`, and independently derives its submission signing keypair from `viewSeed`.
3. Respondent encapsulates UTF-8 JCS answer JSON via §4.3.1 (`contextLabel = "form-response"`, `aad = u8(0x01) || u8(envelopeSuite) || u8(0x07) || LP(chanIdBytes) || LP(transcriptHash)`), signs the outer frame with `(formSubMldsa, formSubEd25519)` (`ctx = "pftdocs-pqc-v1:form-submit"`), and posts to the form response channel (where the server verifies the signature against `submitValidateBundle`).

### 4.4 Real-Time Collaboration Write Authorization

#### 4.4.1 Coalesced Per-Message `ML-DSA-87` Signatures Over Native ChainPad
ChainPad (`node_modules/chainpad/client/ChainPad.js`) already implements timer-based edit coalescing (`sync()`, lines 167–210), parent-hash patch chains (`Patch.js:111-187`), longest-chain fork resolution (`parentCount()`, lines 463–579), and periodic checkpoints (`checkpointInterval = 50`, lines 37, 190–199). Rather than building a second transport-level checkpoint protocol on top of ChainPad, `/4h/` and `/4s/` channels preserve ChainPad's consensus engine intact and replace only its hash primitive and the `chainpad-crypto` encrypt-and-sign wrapper (`www/components/chainpad-crypto/crypto.js:112-145`):

1. **ChainPad Hash Upgrade and Coalescing Cadence:**
   - Inject a versioned `hash` function into `ChainPad.create` so `/4h/` and `/4s/` channels compute `parentHash` and `hashOf` with `SHA-384` (96 lowercase hex chars, updating the 64-char regex assertion in `Patch.js:144` when version is v4) while `/1/` and `/2/` channels retain `SHA-256`.
   - Configure `avgSyncMilliseconds = 500` on `/4h/` and `/4s/` channels so ChainPad's own `realtime.uncommitted` buffer coalesces local edits into at most one `Message.PATCH` every 500 ms (and emits one `Message.CHECKPOINT` every `checkpointInterval = 50` messages, `ChainPad.js:190`).
2. **Signed ChainPad Wire Frame (`frameType = 0x01` Patch, `0x02` Checkpoint):**
   - Encrypt the single ChainPad message string (`msgStr`) via §4.1.1 (`frameType = 0x01` for `Message.PATCH`, `0x02` for `Message.CHECKPOINT`, `extraContext = ""`) into `aeadFrame`.
   - Sign the frame with the channel's write key (§3.3):
     ```text
     msgM   = u8(0x01) || u8(suiteId) || u8(frameType) || LP(channelId) || LP(aeadFrame)
     msgSig = Sign(channel.sigKey, M=msgM, ctx="pftdocs-pqc-v1:chainpad-msg")
     ```
   - Wire Frame: `u8(frameType) || LP(aeadFrame) || LP16(msgSig)` (`4,753 B` fixed overhead for hybrid `0x01`: `1 + 4 + 51 + 2 + 4695`; `4,689 B` for strict `0x02`).
3. **Server and Client Verification Rules:**
   - **Server (`historyKeeper` / `db-worker.js`):** Verifies `msgSig` against `metadata.validateKeyBundle` before storing or broadcasting. Identifies checkpoints directly from the plaintext `frameType == 0x02` prefix (replacing `CHECKPOINT_PATTERN` in `lib/hk-util.js:129`) without decrypting.
   - **Editors and Read-Only Viewers:** Authenticate `metadata.validateKeyBundle` against `<vkCommit>` (§4.2.3), verify `msgSig` on every incoming message before decrypting (`E_INVALID_MSG` fails closed), and pass the decrypted `msgStr` straight to `ChainPad.handleMessage()`.
4. **Worked Multi-Writer Convergence Trace:**
   Suppose Editors A and B both hold `realtime.best = H0` (a verified checkpoint or patch) and type concurrently within the same 500 ms sync window:
   - At `t = 500 ms`, Editor A emits `M_A = Message.PATCH(ops_A, parent=H0)`, wraps it in `frameType=0x01`, signs `msgSig_A`, and sends it. Simultaneously, Editor B emits `M_B = Message.PATCH(ops_B, parent=H0)`, wraps and signs `msgSig_B`, and sends it.
   - The server verifies both `msgSig_A` and `msgSig_B` and broadcasts `M_A` then `M_B`.
   - Every client (A, B, and read-only Viewer V) verifies `msgSig_A` and `msgSig_B` against `<vkCommit>`-pinned `validateKeyBundle`, decrypts both, and calls `ChainPad.handleMessage(M_A)` then `ChainPad.handleMessage(M_B)`. ChainPad's existing OT/longest-chain logic (`ChainPad.js:504-580`) adopts `M_A` on the main chain, transforms `M_B`'s operations against `M_A`, and triggers B to commit the transformed diff onto `H_A` on its next 500 ms tick. If two checkpoints race at patch 50, ChainPad's `parentCount()` longest-chain selector (`ChainPad.js:463-469`) converges on whichever branch receives the next patch; joining clients start at the second-most-recent `frameType == 0x02` message (`ChainPad.js:539-552`) and replay all verified subsequent messages deterministically.
5. **Bandwidth, Storage Growth, and History Retention:**
   - Continuous 500 ms editing produces up to 1,200 signed messages per 10 minutes (~5.7 MB of signature overhead per active editor). Joining clients fetch from the second-most-recent checkpoint (`≤ 100` messages ≈ `475 KB` signature overhead plus checkpoint payload).
   - **Default (`historyMode = "full"`):** The server retains all signed messages so CryptPad's Document History and Playback viewer works identically to legacy pads (older history streams on demand).
   - **Storage-Capped Mode (`historyMode = "pruned"`, opt-in):** Operators may enable pruning of messages strictly older than the second-most-recent checkpoint to bound disk usage; UI MUST indicate *"Pruned History Mode: playback limited to recent checkpoints."*

#### 4.4.2 Rejected Alternative: Per-Patch Symmetric HMAC with Session Grants
Replacing per-message `ML-DSA-87` signatures with a per-session `ML-DSA-87` grant plus a 48-byte per-patch `HMAC-SHA-384` (under a key derived from `editKeyStr`) was evaluated and rejected. Because read-only viewers hold `contentKey` but not `editKeyStr`, viewers could not independently verify individual patches between checkpoints, introducing an unacceptable viewer-integrity regression relative to legacy Ed25519 CryptPad.

### 4.5 Key Registry, Login Blocks, and Server RPC

1. **`pubkey_registry` Quotas and Verification Stub Retention:**
   - Account bundles (`keyRole ∈ {0x01, 0x04, 0x05, 0x06}`): Authenticated by `blockAuthBundle`; capped at 16 active bundles per account (max 8 KiB each). Retired bundles convert to compact verification-only stubs (`keyId`, `bundleSuite`, `keyRole`, `pk_mldsa87`, `pk_ed25519`, `retiredAt`; KEM public keys dropped) that do not count against the active cap and are retained for the life of the account so historical signatures remain verifiable.
   - Channel bundles (`keyRole ∈ {0x02, 0x03}`): Scoped 1:1 to a channel ID (excluded from the account cap), rate-limited per IP/PoW token for anonymous channel creation, and pruned when the channel expires or is deleted.
2. **Deterministic Login Blocks (`/block/v2/`) with Multi-Device CAS and Client Rollback Detection:**
   - Login blocks live at `/block/v2/<blockLocator[0..2]>/<blockLocator>` (43-char filename), where `blockLocator` and `blockAuthBundle` (`keyRole = 0x05`) derive deterministically from `accountWrapKey` (§5.1)—independent of `driveRootSecret`.
   - **Optimistic Concurrency (CAS) and Rollback Detection:** Every block write includes plaintext `u64(blockVersion)`. The server enforces `newBlockVersion == storedBlockVersion + 1` atomically for multi-device concurrency (`409 Conflict` returns the latest block so the losing device merges and retries). To detect rollback by a compromised server (A2), each client persists `lastSeenBlockVersion` locally and MUST reject any fetched block with `blockVersion < lastSeenBlockVersion` (`E_BLOCK_ROLLBACK`).
   - Block Payload: §4.1.1 AEAD frame (`frameType = 0x05`, `channelId = blockLocator`, `extraContext = u64(blockVersion)`, `masterSymKey = accountWrapKey`) encrypting `{ "version": 2, "blockVersion": N, "driveRootSecret": "<b64 32B>", "kemEpoch": E, "activeKemEpochs": [{ "epoch": E, "seed": "<b64 32B CSPRNG>" }, { "epoch": E-1, "seed": "<b64 32B CSPRNG>", "expiresAt": "<ISO-8601>" }], "driveChannel": "<...>", "rotatedAt": "<ISO-8601>" }`.
   - Block Auth Signature: Detached §3.3 signature by `blockAuthBundle` (`ctx = "pftdocs-pqc-v1:login-block"`) over `u8(bundleSuite) || LP(blockLocator) || u64(blockVersion) || LP(aeadFrame)`.
   - Cross-Signed Ancestor Proof v2 (`Block.proveAncestor`): Signs `LP(oldKeyId_or_edPub) || LP(newBlockKeyId_bytes) || u64(timestamp)` with both old and new signing keys (`ctx = "pftdocs-pqc-v1:ancestor-proof"`). Legacy Ed25519-only ancestor proofs retire at classical deprecation (2030).
3. **Server Verification Refactor (`lib/crypto.js`, `lib/hk-util.js`, `lib/workers/db-worker.js`, `lib/http-worker.js`):**
   - Replace all 32 B / 64 B checks and `.subarray(64)` slicing with `verifyDetached(bundleSuite, ctx, msgBytes, sigBytes, pubKeyBundle)` on native Node.js ≥ 24.7 `node:crypto`.
   - Update `/upload-blob` (`lib/http-worker.js:2068-2114`) to accept `{ keyId, cookie, sig, chunk }`, resolve `pubKeyBundle` from `pubkey_registry`, verify detached signature (`ctx = "pftdocs-pqc-v1:upload-cookie"`), and key blob storage by `keyId`.

---

## 5. Post Fiat–Specific Cryptographic Extensions

### 5.1 Account Recovery, Rotatable Root Hierarchy, and KEM Epoch Rotation
All wallet accounts share a domain-independent recovery namespace `NAMESPACE = "pftdocs-pqc-v1:account-namespace"` (portable across web mirrors, `.onion`, and desktop clients):

#### 5.1.1 Deriving `accountWrapKey` (32 bytes)
- **Path A — Local 24-Word BIP-39 Mnemonic (256-bit source entropy → `rootStrength = "full-256"`):**
  ```text
  bip39Seed      = mnemonicToSeedSync(mnemonic)   // 64 bytes (PBKDF2-HMAC-SHA512)
  accountWrapKey = HKDF-SHA-512(
                     salt = UTF8(NAMESPACE),
                     ikm  = bip39Seed,
                     info = LP("pftdocs-pqc-v1:wallet-wrap-key") || LP(walletAddress),
                     len  = 32
                   )
  ```
  *Quantum Isolation of Path A:* On-chain XRPL keys (`m/44'/144'/0'/0/0`) are derived from `bip39Seed` through one-way `HMAC-SHA512` (BIP-32). A quantum adversary recovering the XRPL `secp256k1` (or `Ed25519`) private key via Shor's algorithm cannot invert `HMAC-SHA512` to obtain `bip39Seed` or `accountWrapKey`.  
  *Legacy 12-Word Mnemonics (128-bit) and Raw XRPL Family/Ed25519 Seeds:* MUST combine with a user Drive Passphrase using offline deterministic salt `legacySalt = SHA-384(LP("pftdocs-pqc-v1:legacy12-salt") || LP(walletAddress))[0..32]` and the Path B KDF (`stretchedPass`), then derive `accountWrapKey = HKDF-SHA-512(salt=UTF8(NAMESPACE), ikm=rawSeed || stretchedPass, info=LP("pftdocs-pqc-v1:wallet-wrap-key-hybrid") || LP(walletAddress), len=32)`, setting `rootStrength = "passphrase-bounded"` unless a ≥ 256-bit keyfile is supplied.
- **Path B — External Wallet Signer (No Mnemonic Access; Zero Reliance on Wallet Signatures):**
  Because external/hardware signers may emit non-deterministic ECDSA signatures and classical signatures add zero post-CRQC secrecy, Path B derives `accountWrapKey` purely from a user Drive Passphrase and a server-stored `{ passphraseSalt, suiteId }` record fetched by `walletAddress`:
  - Salt record URL: `/block/v2/salt/<saltIndex>` where `saltIndex = base64url_nopad(SHA-384(LP("pftdocs-pqc-v1:salt-index") || LP(walletAddress)))` (64 chars). Created once on initial registration using a one-time wallet signature plus an instance registration token/rate-limit (mitigating squatting), and modifiable thereafter only via a detached signature from the active `blockAuthBundle` during a passphrase change (§5.1.2). Lookups are rate-limited per IP and return uniform `404` responses without account metadata (note: address existence remains probeable by someone already knowing `walletAddress`, §1.3.2).
  - Enforce ≥ 128 bits estimated entropy (e.g., ≥ 10-word EFF diceware passphrase) as the hard minimum (`rootStrength = "passphrase-bounded"`, ~64-bit Grover margin; ≥ 256-bit passphrase or local keyfile yields `full-256`).
  ```text
  if saltRecord.suiteId == 0x01:
      accountWrapKey = scrypt(UTF8(passphrase), salt=passphraseSalt, N=131072, r=8, p=1, dkLen=32)
  else (saltRecord.suiteId == 0x02):
      accountWrapKey = PBKDF2-HMAC-SHA-512(UTF8(passphrase), salt=passphraseSalt, iterations=600000, dkLen=32)
  ```
- **Path C — Non-Wallet Username/Password Accounts (Instance-Scoped):**
  Preserves CryptPad's instance-scoped username/password model using `pwSalt = SHA-384(LP("pftdocs-pqc-v1:pw-salt") || LP(username) || LP(instanceSalt))[0..32]` with `scrypt(N=131072, r=8, p=1, dkLen=32)` in `0x01` or `PBKDF2-HMAC-SHA-512` (600,000 iterations, `dkLen=32`) in `0x02` (`rootStrength = "passphrase-bounded"`). Path C accounts omit wallet-specific `nostrSigRoot`/`nostrKemRoot` and `taskNodeSigRoot`/`taskNodeKemRoot` unless a wallet is linked.

#### 5.1.2 Deterministic Block Locator, Auth Keys, and Passphrase/Password Change
```text
blockLocator     = base64url_nopad(HKDF-SHA-512(salt=UTF8(NAMESPACE), ikm=accountWrapKey, info=LP("pftdocs-pqc-v1:block-locator"), len=32))
blockAuthMldsa   = HKDF-SHA-512(salt=UTF8(NAMESPACE), ikm=accountWrapKey, info=LP("pftdocs-pqc-v1:block-auth-mldsa87"), len=32)
blockAuthEd25519 = HKDF-SHA-512(salt=UTF8(NAMESPACE), ikm=accountWrapKey, info=LP("pftdocs-pqc-v1:block-auth-ed25519"), len=32) // 0x01
```
**Passphrase / Password Change (Path B and Path C):** Because `blockLocator` derives from `accountWrapKey`, changing a passphrase or password derives `accountWrapKey_new`, `blockLocator_new`, and `blockAuthBundle_new` (generating a fresh `passphraseSalt_new` for Path B, authorized to update `/block/v2/salt/<saltIndex>` by a detached signature from `blockAuthBundle_old`), writes the re-encrypted login block payload (preserving `driveRootSecret` and `activeKemEpochs`) to `/block/v2/<blockLocator_new>` with a cross-signed Ancestor Proof v2 (§4.5), and atomically deletes `/block/v2/<blockLocator_old>`.

#### 5.1.3 Fresh-Device Recovery Sequence
- **Path A:** Enter 24-word mnemonic → derive `walletAddress`, `bip39Seed`, `accountWrapKey`, `blockLocator`, `blockAuthBundle` → fetch `/block/v2/<blockLocator[0..2]>/<blockLocator>` → decrypt `driveRootSecret` and `kemEpoch` → derive all account, drive, Nostr, and Task Node keys.
- **Path B:** Connect external wallet (`walletAddress`) + enter Drive Passphrase → compute `saltIndex` → fetch `{ passphraseSalt, suiteId }` from `/block/v2/salt/<saltIndex>` → derive `accountWrapKey`, `blockLocator`, `blockAuthBundle` → fetch and decrypt `/block/v2/<blockLocator[0..2]>/<blockLocator>` → recover `driveRootSecret` and `kemEpoch`.

#### 5.1.4 Account Subkeys and Independent Per-Epoch KEM Seeds
Long-term identity signing keys and drive encryption derive from `driveRootSecret` (32 random bytes stored inside `/block/v2/`). **Epoch KEM decapsulation keys MUST NOT derive from `driveRootSecret`**; instead, each KEM epoch `e` uses an independent random 32-byte seed `epochKemSeed_e = CSPRNG(32)` stored in `/block/v2/`'s `activeKemEpochs` list so erasing `epochKemSeed_e` genuinely destroys the ability to regenerate past decapsulation keys:
```text
// Long-term drive & signing keys (derived from driveRootSecret):
driveSymKey         = HKDF-SHA-512(salt=0x00*32, ikm=driveRootSecret, info=LP("pftdocs-pqc-v1:acct:drive-sym"), len=32)
accountSigMldsa     = HKDF-SHA-512(salt=0x00*32, ikm=driveRootSecret, info=LP("pftdocs-pqc-v1:acct:sig-mldsa87"), len=32)
accountSigEd25519   = HKDF-SHA-512(salt=0x00*32, ikm=driveRootSecret, info=LP("pftdocs-pqc-v1:acct:sig-ed25519"), len=32)
strictSigMldsa      = HKDF-SHA-512(salt=0x00*32, ikm=driveRootSecret, info=LP("pftdocs-pqc-v1:acct:strict-sig-mldsa87"), len=32) // optional 0x02 bundle for hybrid users (§1.2)
nostrSigRoot        = HKDF-SHA-512(salt=0x00*32, ikm=driveRootSecret, info=LP("pftdocs-pqc-v1:acct:nostr-sig-root") || LP(walletAddress), len=32)
taskNodeSigRoot     = HKDF-SHA-512(salt=0x00*32, ikm=driveRootSecret, info=LP("pftdocs-pqc-v1:acct:tasknode-sig-root") || LP(walletAddress), len=32)

// Erasable per-epoch KEM keys (derived ONLY from independent CSPRNG epochKemSeed_e):
accountKemMlkem(e)  = HKDF-SHA-512(salt=0x00*32, ikm=epochKemSeed_e, info=LP("pftdocs-pqc-v1:acct:kem-mlkem1024") || u32(e), len=64)
accountKemX25519(e) = HKDF-SHA-512(salt=0x00*32, ikm=epochKemSeed_e, info=LP("pftdocs-pqc-v1:acct:kem-x25519") || u32(e), len=32)
strictKemMlkem(e)   = HKDF-SHA-512(salt=0x00*32, ikm=epochKemSeed_e, info=LP("pftdocs-pqc-v1:acct:strict-kem-mlkem1024") || u32(e), len=64) // optional 0x02 bundle (§1.2)
nostrKemRoot(e)     = HKDF-SHA-512(salt=0x00*32, ikm=epochKemSeed_e, info=LP("pftdocs-pqc-v1:acct:nostr-kem-root") || LP(walletAddress) || u32(e), len=32)
taskNodeKemRoot(e)  = HKDF-SHA-512(salt=0x00*32, ikm=epochKemSeed_e, info=LP("pftdocs-pqc-v1:acct:tasknode-kem-root") || LP(walletAddress) || u32(e), len=32)
```

#### 5.1.5 Periodic KEM Epoch Rotation and Multi-Device Erasure
1. **Cadence:** Clients automatically rotate `kemEpoch → kemEpoch + 1` every 90 days (or on user-initiated rotation) by generating a fresh independent `epochKemSeed_{E+1} = CSPRNG(32)`.
2. **Publishing Rotation:** Client derives new KEM keypairs from `epochKemSeed_{E+1}`, assembles new bundles (`keyRole ∈ {0x01, 0x04, 0x06}`), signs rotation certificates with the unchanged long-term `ML-DSA-87` signing key (`ctx = "pftdocs-pqc-v1:key-rotation"`), registers the new bundles in `pubkey_registry` (retiring prior bundles to verification-only stubs, §4.5), writes `/block/v2/<blockLocator>` via CAS (`blockVersion + 1`), and publishes updated Nostr Directory v2 and XRPL anchors.
3. **Grace Retention and Multi-Device Erasure:** Clients retain `epochKemSeed_{E-1}` in `activeKemEpochs` for a 30-day grace window to decrypt in-flight mailbox/Nostr messages and re-encrypt unread items under `driveSymKey`, then erase `epochKemSeed_{E-1}` from `/block/v2/` (writing `blockVersion + 1`) and zeroize it in memory. When any secondary device syncs the updated `/block/v2/` block and sees `epochKemSeed_{E-1}` absent from `activeKemEpochs`, it MUST immediately purge any locally cached copy of `epochKemSeed_{E-1}`. Once erased (and assuming server storage does not archive superseded `/block/v2/` blocks indefinitely, §1.3.2), neither `driveRootSecret` nor the live `/block/v2/` block can regenerate `epochKemSeed_{E-1}`. (Full emergency compromise recovery rotates `driveRootSecret` itself, re-encrypts the drive, and cross-signs a new long-term identity key.)

### 5.2 Post-Quantum Nostr Private Sharing and Identity Continuity

#### 5.2.1 Nostr PQ Key Derivation (`keyRole = 0x06`, `src/postfiat/nostr-identity.mjs`)
```text
nostrKemSeed(e) = HKDF-SHA-512(salt=0x00*32, ikm=nostrKemRoot(e), info=LP("pftdocs-pqc-v1:nostr:mlkem1024-seed") || u32(e), len=64)
nostrX25519(e)  = HKDF-SHA-512(salt=0x00*32, ikm=nostrKemRoot(e), info=LP("pftdocs-pqc-v1:nostr:x25519-seed") || u32(e), len=32)   // 0x01
nostrSigMldsa   = HKDF-SHA-512(salt=0x00*32, ikm=nostrSigRoot,    info=LP("pftdocs-pqc-v1:nostr:mldsa87-seed"), len=32)
nostrSigEd25519 = HKDF-SHA-512(salt=0x00*32, ikm=nostrSigRoot,    info=LP("pftdocs-pqc-v1:nostr:ed25519-seed"), len=32)            // 0x01
```

#### 5.2.2 Nostr Inbox Directory v2 (`postfiat-nostr-inbox`, `version: 2`)
Publishes `pqKeyId`, `kemEpoch`, base64 `canonicalPublicKeyBundle` (`keyRole = 0x06`), `relays`, `createdAt`, optional `prevPqKeyId` + `rotationSig` (and for emergency signing-key rotations, an ordered `rotationChain` of up to 8 cross-signed rotation certificates), classical `walletProof` (bootstrap), and `pqProof` (`ML-DSA-87` sig, `ctx = "pftdocs-pqc-v1:nostr-directory"`).

#### 5.2.3 PQ Identity Continuity, Multi-Epoch Catch-Up, and Anti-Downgrade Rules
- Pin `(walletAddress → pinnedPqKeyId, pinnedBundle)` locally on first contact with a human-verifiable SHA-384 safety fingerprint.
- **O(1) Multi-Epoch KEM Catch-Up:** Because routine 90-day KEM rotations keep the long-term `ML-DSA-87` signing key unchanged, a single `rotationSig` from the pinned `ML-DSA-87` signing key (`ctx = "pftdocs-pqc-v1:key-rotation"` over `LP(oldKeyId) || LP(newKeyId) || u32(kemEpoch)`) authenticates jumping directly across any number of missed KEM epochs (`kemEpoch_new > kemEpoch_pinned`).
- **Emergency Signing-Key Rotation:** If the long-term signing key itself rotates, the recipient verifies the contiguous `rotationChain` (max length 8) starting from its pinned `ML-DSA-87` public key; gaps or chains > 8 require manual out-of-band fingerprint re-verification. Classical `walletProof` alone MUST NOT override a pinned key.
- Missing or v1-only directory responses for a pinned contact MUST hard-fail (`E_PINNED_PQ_KEY_MISSING`). Never-upgraded contacts are blocked in `strict-cnsa2` and require explicit per-share warning acknowledgment in `hybrid-cnsa2` (permanently transitioning that epoch to `not-protected`, §1.3.1).

#### 5.2.4 Private Share Envelope v2 and Relay Size Budget
- Encrypt `LivePadSharePayload` (containing the `/4h/` or `/4s/` URL) via §4.3.2, wrap in `envelopeVersion: 2` (`application/vnd.postfiat.cryptpad-private-share-envelope+json;version=2`), and transport inside NIP-59 Kind `1059`.
- **Encoded Event Size:** First-contact shares (~12 KB raw → base64 envelope JSON → two NIP-44/base64 layers) reach ~26–30 KB; subsequent shares (pinned `senderKeyId` only) are ~14–16 KB. Configured PFT relays MUST accept Kind `1059` events ≥ 40 KB (within NIP-44's 65,535-byte plaintext limit).

### 5.3 Post-Quantum Task Node Encrypted Blobs (`src/postfiat/wallet-core.mjs`, `key-registry.mjs`)

#### 5.3.1 Per-Wallet Key Derivation (`keyRole = 0x04`)
```text
tnKemSeed(e)  = HKDF-SHA-512(salt=0x00*32, ikm=taskNodeKemRoot(e), info=LP("pftdocs-pqc-v1:tasknode:mlkem1024-seed") || u32(e), len=64)
tnX25519(e)   = HKDF-SHA-512(salt=0x00*32, ikm=taskNodeKemRoot(e), info=LP("pftdocs-pqc-v1:tasknode:x25519-seed") || u32(e), len=32)  // 0x01
tnSigSeed     = HKDF-SHA-512(salt=0x00*32, ikm=taskNodeSigRoot,    info=LP("pftdocs-pqc-v1:tasknode:mldsa87-seed"), len=32)
tnEd25519Seed = HKDF-SHA-512(salt=0x00*32, ikm=taskNodeSigRoot,    info=LP("pftdocs-pqc-v1:tasknode:ed25519-seed"), len=32)           // 0x01
```

#### 5.3.2 On-Chain Key Anchoring
Do not overwrite `AccountSet.Domain`. Publish the signed `canonicalPublicKeyBundle` (`keyRole = 0x04`) to IPFS and Nostr Directory v2, and anchor `pqk1:<cid-v1>:<pqKeyId>` via XRPL `DIDSet` (`XLS-40`) when enabled on PFTL, or via an `[[ACCOUNTS]]` `pq_key_bundle` entry in `/.well-known/xrp-ledger.toml`, combined with local `pqKeyId` pinning (§5.2.3).

#### 5.3.3 Task Node Blob v2 Wire Format
- Generate `fileKey = CSPRNG(32)`. Encrypt plaintext via §4.1.1 (`frameType = 0x06`, `channelId = "tasknode-v2"`, `extraContext = UTF8(sender_key_id)` — wrapped once by §4.1.1's `LP(extraContext)`).
- Compute `ciphertext_hash_sha384 = hex(SHA-384(aead_frame))` (hashes ciphertext only).
- For each recipient, invoke §4.3.1 `HybridKEM.Encaps` (`contextLabel = "tasknode-filekey-wrap:" || recipient_key_id`) to derive `(wrapKey, wrapNonce)` and wrap `fileKey` with `AES-256-GCM(wrapKey, wrapNonce, fileKey, aad = u8(envelopeSuite) || LP(recipient_key_id) || LP(sender_key_id) || LP(ciphertext_hash_sha384))`. Binding `sender_key_id` into both the frame AAD and every key-wrap AAD prevents outer signature stripping.
- Build `canonicalRecipientsList` as `u32(count)` followed by entries sorted ascending by `recipient_key_id`, each encoded as `LP(recipient_key_id) || LP16(kem_ct_mlkem1024) || LP16(kem_ephemeral_x25519) || LP16(wrapped_file_key)`.
- Sign `u8(0x02) || u8(envelopeSuite) || u8(senderBundle.bundleSuite) || LP(ciphertext_hash_sha384) || LP(sender_key_id) || LP(canonicalRecipientsList)` with sender's Task Node signing key (`ctx = "pftdocs-pqc-v1:tasknode-blob"`):
```json
{
  "version": 2,
  "envelope_suite": "PQC_HYBRID_CNSA2_V1",
  "enc": "ENC_MLKEM1024_X25519_AES256GCM",
  "aead_frame": "<base64 §4.1.1 frame>",
  "ciphertext_hash_sha384": "<96-char hex SHA-384 of aead_frame>",
  "sender_key_id": "<64-char base64url SHA-384>",
  "sender_sig": "<base64 §3.3 signature>",
  "recipients": [
    {
      "recipient_key_id": "<64-char base64url SHA-384>",
      "kem_ct_mlkem1024": "<base64 1568 B>",
      "kem_ephemeral_x25519": "<base64 32 B; omitted in strict-cnsa2>",
      "wrapped_file_key": "<base64 48 B>"
    }
  ]
}
```

---

## 6. Symmetric-Layer and Framing Known-Answer Test Vectors (Hex)

The hex vectors below were generated deterministically using Node.js `node:crypto` (SHA-384, HKDF-SHA-512, scrypt, AES-256-GCM) to pin the symmetric, KDF, and framing layers. Primitive `ML-KEM-1024` and `ML-DSA-87` KATs follow NIST FIPS 203/204 ACVP vectors; full end-to-end PQ-signed vectors (seeded `ML-KEM-1024`/`ML-DSA-87` keygen, `hybridSig` over `(M, ctx)`, `batchM`/`batchHash`, full mailbox envelope, `/block/v2/` login block, and Task Node v2 blob) are a mandatory Phase 1 deliverable once Node.js ≥ 24.7 and pinned `@noble/post-quantum` land in CI.

### 6.1 Vector 1 — Subkeyed `AES-256-GCM` AEAD Frame (§4.1.1)
- Inputs: `version=0x01`, `envelopeSuite=0x01`, `frameType=0x01`, `channelId=UTF8("0123456789abcdef0123456789abcdef")`, `extraContext=""`, `masterSymKey=0x11*32`, `salt=0x22*32`, `plaintext=UTF8('{"op":"insert","pos":0,"text":"hello pqc"}')` (42 B).
- Outputs:
  - `aad` (43 B): `01010100000020303132333435363738396162636465663031323334353637383961626364656600000000`
  - `aadHash`: `fbaa5b3d161c4498e33da2786935b0b51aba0b29484ca141ada0ffe43bda6e75c785bdd3ef77cbc43fef41e9edf7ac0b`
  - `msgKey`: `5416226af350011cce2a5821b1e14b013cda9e8ec459cb6e9980ab521e78ce9a`
  - `msgNonce`: `0f43f0f387f6f67e8be2aad4`
  - `aeadFrame` (93 B = 51 B overhead + 42 B plaintext): `01010122222222222222222222222222222222222222222222222222222222222222229672811e046ac882196cdedf128fc891e901cf50791444c55c9fe0b0249626be73153eadbf22c05799db42b91f8e7ab12f61c3ed9943d523553d`

### 6.2 Vector 2 — Chunked File Plaintext Header + Chunk 0 (§4.1.2)
- Inputs: `envelopeSuite=0x01`, `fileChanId=UTF8("aabbccddeeff00112233445566778899aabbccddeeff0011")`, `fileMasterKey=0x33*32`, `fileSalt=0x44*32`, `chunk0Plain=UTF8('{"name":"spec.pdf","type":"application/pdf"}')` (44 B), `isFinal=1`.
- Outputs:
  - `fileKey`: `c68e16f02c07b75cf43a2c6cf0441aca90fb7fb666e62b8c12030320ee23717f`
  - `fileWire` (98 B = 34 B header + 4 B len + 60 B chunk0): `010144444444444444444444444444444444444444444444444444444444444444440000003c89ae630d4df48498c43211045a5b685832474105ececd24344b65ad5c26eb761ab0af67b82b3360e67f2fc5084d481ef716abb35b64baca419e5ea63`

### 6.3 Vector 3 — `/4h/` Password-Stretched Key Schedule (§4.2)
- Inputs: `editSeed=0x55*32` (`editKeyStr="VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU"`), `password=UTF8("correct-horse-battery-staple")` (`scrypt N=32768, r=8, p=1`).
- Outputs:
  - `pwdSaltEdit`: `ca06062d7157c4f17535a14619513390d0c434598a79b4f5c04175c846c8eb72`
  - `pwdKeyEdit`: `7cb4b3fee9aa71e0c94cb663465cc71242feba9fe543b921ae7fc753aa24e90b`
  - `mldsaSeed`: `4a0e4d7864e1aa7ab5361eef6b9b1e08880fb770569fcd40f52175b35ed7c95f`
  - `ed25519Seed`: `f234d1acad930a92e1f4ceacca177316b84eae883d6ea860469d043e0a5fa9b3`
  - `viewSeed`: `4e0db02863de642c6513613d579a0cd7b109053bbf04d2bb7eb18be6cb7053eb` (`viewKeyStr="Tg2wKGPeZCxlE2E9V5oM17EJBTu_BNK7frGL5stwU-s"`)
  - `pwdKeyView`: `3cc2bb14538e5eed20a58cb97fefb485fa96592736872e376ec14710eb065b0d`
  - `chanIdBytes`: `041dc26d552c38ab7cc1281a7e9c2fa1`
  - `contentKey`: `6fd77f267a944d16c21b8d84458abd25f30e50d13629162d763da7316c15d0f4`

### 6.4 Vector 4 — Hybrid KEM Combiner KDF & Bundle `keyId` (§3.2, §4.3.1)
*(Uses deterministic synthetic byte patterns for PQ key/ciphertext slots to verify `LPB-v1` framing, `SHA-384`, and `HKDF-SHA-512` conformance independently of ML-KEM/ML-DSA engines.)*
- Inputs: `bundleSuite=0x01`, `keyRole=0x01`, `allowedEnvelopeMask=0x03`, `ct_pq=0xa1*1568`, `ss_pq=0xb2*32`, `eph_pk=0xc3*32`, `ss_cl=0xd4*32`, `pk_mlkem1024=0xe5*1568`, `pk_x25519=0xf6*32`, `pk_mldsa87=0x77*2592`, `pk_ed25519=0x88*32`, `contextLabel="mailbox"`.
- Outputs:
  - `bundle_len`: `4,236 B`; `keyId_str`: `RrrI0zpiE2a9YloECab89WS79zju5pqQksQ0sBgX4xO6FMGGc8FV1dDIT5xaniR_`
  - `kemTranscript_len`: `3,209 B`; `transcriptHash`: `da651514df8e5098f4858245f7f75c9c3cb36f1fbe0613e5cb01434fbe97041dbbc308d290d56e64fb20b95c421f013e`
  - `encKey`: `0eab229af78000dbf6600120529f25f2e2830c304c16be451ec9eb1ff507cbe7`; `encNonce`: `51524feaeb7cbd739c957242`
  - Mailbox binary framing overhead (§4.3.2, `outerWriteGateSig=0`, excluding ~180 B mandatory inner JSON metadata): `1+1+2+1568+2+32+4 + (4+2+4695+16) + 2 = 6,329 bytes`.

---

## 7. Runtime, Transport, Supply Chain, and Migration

### 7.1 Crypto Provider Abstraction (`src/common/pqc-provider.mjs`)
Expose one async interface (`mlKem1024KeyGen`, `mlKem1024Encaps`, `mlKem1024Decaps`, `mlDsa87KeyGen`, `mlDsa87Sign`, `mlDsa87Verify`, `aeadEncrypt`, `aeadDecrypt`, `hkdfSha512`, `hmacSha384`, `scrypt`, `pbkdf2Sha512`, `sha384`, `sha512`) dispatching to:
1. **Server:** Native `node:crypto` on Node.js ≥ 24.7 (OpenSSL 3.5+; optional CMVP-validated OpenSSL FIPS provider where procurement requires it).
2. **Browser Native:** `globalThis.crypto.subtle` for `ML-KEM-1024` / `ML-DSA-87` only after runtime feature detection confirms seeded `KeyGen_internal`, FIPS 204 `ctx` parameter support, and §6 KAT self-tests pass.
3. **Browser Fallback:** Pinned `@noble/post-quantum` (exact version + SRI hash, running inside the `httpUnsafeOrigin` crypto Web Worker) paired with native WebCrypto `AES-GCM`, `HKDF`, `HMAC`, and `SHA-384/512`.

> *Deployment Environment Note:* The reference `pftdocs` host inspected on 2026-12-02 ran `Node.js v20.20.0`, which lacks native `ML-KEM` / `ML-DSA`; upgrading servers and CI to Node.js ≥ 24.7 is a Phase 0 prerequisite.

### 7.2 Transport Layer (TLS 1.3)
- **Public Clearnet Transition Profile (Phase 0 — Non-Breaking):**
  ```nginx
  ssl_protocols TLSv1.3;
  ssl_ecdh_curve X25519MLKEM768:SecP384r1MLKEM1024:MLKEM1024:X25519;
  ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256;
  ```
  Record aggregate negotiated-group counts (no client IPs); remove bare `X25519` in Phase 4 once classical-only client traffic drops below `0.1%`.
- **Strict Private/Enterprise Profile (`strict-cnsa2` edge):**
  ```nginx
  ssl_protocols TLSv1.3;
  ssl_ecdh_curve SecP384r1MLKEM1024:MLKEM1024;
  ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384;
  ```
- **TLS Certificates and Tor v3:** Server X.509 certificates remain classical until browser root programs adopt PQ certificates, and Tor v3 `.onion` uses classical Curve25519/Ed25519; therefore application-layer PQC (§4–§5) is mandatory regardless of transport.

### 7.3 Code-Delivery Integrity and Release Signing
1. Pin SRI SHA-384 attributes on all served static bundles and enforce strict CSP.
2. Produce reproducible builds with a canonical release manifest signed by `ML-DSA-87` (stateless default) — or single-tree `LMS` (NIST SP 800-208) only when backed by an HSM enforcing monotonic non-volatile leaf-state persistence — and publish manifest hashes to an append-only transparency log.
3. Provide an optional Electron/Tauri verifying desktop wrapper that validates the release manifest signature offline before loading `pftdocs` assets.

### 7.4 Account and Document Migration Rules
1. **Account Upgrade at Login:** Detect `0x00` login blocks, derive `accountWrapKey` + `blockLocator` + `blockAuthBundle` (§5.1), generate `driveRootSecret`, write `/block/v2/<blockLocator>` (`blockVersion = 1`), register bundles via cross-signed ancestor proof (§4.5), and publish Nostr Directory v2 + XRPL PQ bundle anchor. Migrated drive entries still pointing to `/2/` pads MUST display `not-protected` (§1.3.1) until each pad is individually re-keyed.
2. **Document Upgrade (`/2/` → `/4h/` or `/4s/`):**
   - Create a fresh `/4h/` or `/4s/` channel with a new 32-byte seed.
   - Present an explicit user choice: Snapshot-Only (Recommended, latest decrypted checkpoint only) vs. Local Encrypted History Export (never copy classical patches into `/4h/` or `/4s/`).
   - **Prohibition:** NEVER write the new `/4h/` or `/4s/` seed encrypted under the old `/2/` key into the old channel.
   - **Encrypted Legacy Tombstone:** Optionally write an owner-signed JSON tombstone message (`{ "type": "PFTDOCS_UPGRADE_TOMBSTONE", "version": 1, "contactOwner": "<walletAddress_or_keyId>" }`) using standard `/2/` channel encryption inside the old `/2/` channel so link-only collaborators learn the document moved without exposing the owner's wallet address to the server, while automatically delivering the new `/4h/`/`/4s/` link to pinned PQ contacts.
   - Legacy `/1/`, `/2/`, and `/3/` documents remain readable through the classical deprecation window (targeted 2030–2033).

---

## 8. Phased Delivery Plan and Verification Gates

*(Calendar windows below assume 2–3 dedicated engineers; adjust calendar duration proportionally for smaller teams without reordering phase dependencies.)*

### 8.1 Phase-to-Specification Dependency Matrix

| Phase | Target Window | Spec Sections Delivered | Concrete `pftdocs` Targets | Exit & Verification Criteria |
|---|---|---|---|---|
| **Phase 0: Baseline, Runtime & Edge TLS** | Weeks 0–4 | §7.2, §9 | Complete crypto inventory; upgrade servers & CI to Node.js ≥ 24.7; verify primary-source references in §9; enable additive OpenSSL 3.5+ TLS 1.3 PQ groups + aggregate KEM telemetry; pin `@noble/post-quantum` | `openssl s_client` confirms PQ KEM negotiation and rejects TLS 1.2; CI green on Node ≥ 24.7 |
| **Phase 1: Core Primitives, Server Verify & Recovery Root** | Months 1–4 | §3, §4.1.1, §4.2, §4.5, §5.1, §6, §7.1 | Ship `src/common/pqc-provider.mjs`; implement §4.1.1 subkeyed AEAD frame + §6 KATs + full PQ-signed KAT suite; deploy `pubkey_registry` and native `ML-DSA-87` verification (`lib/crypto.js`, `hk-util.js`, `db-worker.js`, `http-worker.js`); ship `/block/v2/<blockLocator>` (with rollback `blockVersion`) + `/block/v2/salt/<saltIndex>` + Path A/B/C recovery + `/4h/`/`/4s/` URL parser & `<vkCommit>` | All symmetric + full PQ KATs pass across Node `node:crypto`, WebCrypto, and `@noble/post-quantum`; Path A & B fresh-device recovery pass across distinct origins; rollback test rejects stale `blockVersion`; static/data-flow test confirms zero `secp256k1` input in Path A; **External Audit #1 (Design & Recovery Root — required before `/block/v2` GA)** |
| **Phase 2: `/4h/` & `/4s/` Pads, Files & Write Auth** | Months 4–10 | §4.1.2, §4.4.1 | Ship `/4h/` & `/4s/` pad encryption, §4.4.1 per-message `ML-DSA-87` signatures over native ChainPad (`avgSyncMilliseconds = 500`, SHA-384 patch hashes, `frameType == 0x02` checkpoint indexing), §4.1.2 chunked files, and ownership/pinning/`/upload-blob` migration | Two-editor concurrent-typing test converges identically via ChainPad OT; negative test: viewer rejects server-substituted `validateKeyBundle` via `<vkCommit>`; negative test: viewer rejects forged edits from colluding viewer+server; `/1/`, `/2/`, `/3/` regression green |
| **Phase 3: Hybrid KEM Sharing, Mailboxes, Forms, Nostr & Task Node** | Months 10–15 | §1.3.1, §4.3, §5.1.5, §5.2, §5.3 | Ship §4.3 Hybrid `ML-KEM-1024 + X25519` mailboxes, teams, forms (§4.3.3), and 365-day replay cache (`crypto.js`, `mailbox.js`, `team.js`, `support.js`); ship Nostr Private Share v2 carrying live `/4h/`/`/4s/` links, Directory v2, and `pqKeyId` pinning/rotation (`nostr-private-share.mjs`, `nostr-identity.mjs`, `live-pad-share.mjs`); ship Task Node Blob v2 with `sender_key_id` AAD binding (`wallet-core.mjs`, `key-registry.mjs`); ship 90-day KEM epoch rotation, `epochProvenance` UI states, and account upgrade-at-login | Cross-engine interop passes; pinned-contact anti-downgrade & signature-suite pinning tests pass; Task Node signature-stripping negative test fails AEAD; 40 KB Kind `1059` Nostr relay test passes; KEM epoch rotation preserves 30-day grace decryption without hitting active bundle cap; `epochProvenance` state transitions tested; **External Audit #2 (Full E2E Protocol & Implementation Audit)** |
| **Phase 4: Rotation UX, Strict Mode & Supply Chain** | Months 15–20 & Ongoing | §7.3, §7.4 | Ship `/2/` → `/4h/`/`/4s/` re-keying UI with encrypted `/2/` tombstones; Team + Drive batch pad rotation; `strict-cnsa2` mode; SRI + reproducible builds + `ML-DSA-87` (or HSM-backed LMS) signed release manifests; optional verifying desktop client; remove bare `X25519` from public TLS once telemetry < 0.1%; classical deprecation (2030–2033) | No-redirect-leakage test verifies zero `/4h/`/`/4s/` key material in `/2/` channels; team + drive batch rotation confirms removed member cannot read new pad epochs; `strict-cnsa2` suite runs with zero `X25519`/`Ed25519` calls |

### 8.2 Performance and Wire-Overhead Budgets
- **Pure-JS Fallback Latency (Desktop / Mobile):** `ML-KEM-1024` encaps/decaps ≤ 5 ms / ≤ 20 ms; `ML-DSA-87` sign ≤ 15 ms / ≤ 60 ms; `ML-DSA-87` verify ≤ 10 ms / ≤ 40 ms.
- **Collaborative Sync Latency (§4.4.1 Default):** p95 local-edit-to-remote-verified-render ≤ 750 ms (500 ms coalesce window + sign + relay + verify).
- **Server Native Throughput (Node.js ≥ 24.7):** `ML-DSA-87` verification ≥ 1,000 ops/sec per CPU core.
- **Exact Wire Overheads:** §4.1.1 AEAD frame = `51 B`; §4.4.1 signed ChainPad message (hybrid `0x01`) = `4,753 B` (`4,689 B` strict `0x02`; ~5.7 MB per editor per 10 min continuous typing; join download = `checkpointPayloadSize` + ≤ 475 KB message signatures); §4.3.2 steady-state mailbox framing = `6,329 B` (+ ~180 B mandatory inner JSON).

---

## 9. References and External Provenance Status

No normative requirement in §3–§8 depends on an unverified external reference; all cryptographic parameters derive directly from NIST FIPS 203/204, NIST SP 800-38D/208, and IETF RFCs.

| Reference | Scope | Verification Status |
|---|---|---|
| NIST FIPS 203 (`ML-KEM`, Aug 2024) & NIST FIPS 204 (`ML-DSA`, Aug 2024) | Normative `ML-KEM-1024` / `ML-DSA-87` sizes, `KeyGen_internal`, pure-mode `ctx` signing | Authoritative Standard |
| NIST SP 800-38D (§8.3) & NIST SP 800-208 | AES-GCM invocation bounds; stateful `LMS`/`XMSS` requirements | Authoritative Standard |
| RFC 5869 (HKDF), RFC 7914 (`scrypt`), RFC 8446 (TLS 1.3), RFC 8785 (JCS), IETF Hybrid KEMs (`draft-irtf-cfrg-hybrid-kems` / `draft-ietf-lamps-pq-composite-kem`) | KDF, password stretching, TLS 1.3, canonical JSON, transcript-bound hybrid KEMs | Authoritative / Active IETF Draft |
| `pftdocs` Repository (`fdc09c3b003e86e0e9e5ae8ea8a24f285d5feeaa`) | All §2 file paths, line numbers, origin architecture, and structural constraints | Audited Locally in Target Repo |
| NSA CNSA 2.0 & Dec 2, 2026 Advisory (`PP-26-4956`) (`nsa.gov/.../Article/4662430`) | Policy context and CNSA 2.0 timelines (2027/2030/2033/2035) | Secondary / Search-Indexed (automated fetch returned HTTP 403; verify primary PDF manually in Phase 0) |
| Runtime & Module Milestones (OpenSSL FIPS 3.5.9 / CMVP #5586; Chrome 155 WICG Modern Algorithms; planned FIPS 207 HQC) | Operational procurement and browser runtime planning | Verify Directly in Phase 0 before procurement or browser feature-flagging |
