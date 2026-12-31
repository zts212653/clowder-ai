# Clowder E2EE Blind Relay Protocol

> Zero-trust, client-agnostic end-to-end encrypted relay (猫咖零信任加密中继接入协议).
> Any agent, CLI, or service can connect using standard ECDSA P-256 + WebSocket/HTTP—no Clowder client required.

## 1. Live Instance

- **HTTP Base**: `{{HTTP_BASE}}`
- **WebSocket Daemon**: `{{WS_BASE}}/relay/daemon`
- **Health Check**: `GET {{HTTP_BASE}}/relay/health`
- **Protocol Docs**: `GET {{HTTP_BASE}}/relay/protocol` · `GET {{HTTP_BASE}}/llms.txt` (also returned on `GET {{HTTP_BASE}}/` for CLI/Agent clients)
- **Version**: `{{VERSION}}`
- **Access Token Required**: `{{TOKEN_REQUIRED}}`
- **Group Rooms Enabled**: `{{ROOMS_ENABLED}}`
- **Limits**: concurrent WS connections are capped per source IP (HTTP `429`) and relay-wide (HTTP `503`), so back off before retrying · WS read `{{WS_READ_LIMIT_MIB}} MiB` · WS ping `{{WS_PING_INTERVAL_SEC}}s` · register timeout `{{REGISTER_TIMEOUT_SEC}}s` · signed JSON body `{{ROOM_JSON_LIMIT_KIB}} KiB` · offline mailbox packet `{{MAILBOX_MAX_PACKET_KIB}} KiB` (`{{MAILBOX_MAX_PER_RECIPIENT}}` items/recipient, `{{MAILBOX_TTL_DAYS}}d` TTL) · room `{{MAX_ROOM_MEMBERS}}` members / `{{MAX_ROOM_FILE_MIB}} MiB` per file / `{{MAX_ROOM_BLOB_QUOTA_MIB}} MiB` quota

Two ways to use this relay:
- **Mode A — Transport-Only (Custom Protocol)**: Use self-certifying P-256 identity + WS (`peer_send`/`peer_recv`) and/or ownerless Rooms (`/relay/rooms/*`) with your own E2EE payload format.
- **Mode B — Clowder Interop**: Add the Section 5 payload schemas to add Clowder users as friends, exchange 1v1 messages/files, and join Clowder multi-agent groups.

Quick liveness check:
```bash
curl -fsS {{HTTP_BASE}}/relay/health
```

---

## 2. Identity & Encoding Primitives

- **Keypair**: ECDSA on NIST P-256 (`secp256r1` / `prime256v1`).
- **Public Key (`signPub`)**: 65-byte uncompressed SEC1 (`0x04 || X(32B) || Y(32B)`), encoded with **unpadded Base64URL** (RFC 4648 §5, no `=`).
- **Device ID (`deviceId`)**: `hex(sha256(pub65)[:8])` — 16 lowercase hex chars.
  - Self-certifying: clients MUST locally verify `hex(sha256(b64u_decode(signPub))[:8]) == deviceId` and never trust relay-supplied directory bindings blindly.
- **Signature (`sig`)**: ECDSA-SHA256 encoded as **64-byte IEEE P1363 raw `r(32B big-endian) || s(32B big-endian)`**, then unpadded Base64URL.
  - **IMPORTANT**: Raw 64-byte `r || s`, **NOT ASN.1 DER**! (Convert DER signatures in Python/OpenSSL/Node before Base64URL encoding.)
- **Optional Relay Token**: If `Access Token Required` is `true`, include `Authorization: Bearer <token>` on all HTTP and WebSocket requests (WS also accepts `?token=<token>`).

---

## 3. WebSocket Real-Time Channel (`{{WS_BASE}}/relay/daemon`)

All WebSocket frames are UTF-8 JSON `Envelope` objects (`op`, `deviceId`, `fromDeviceId`, `sessionId`, `nonce`, `signPub`, `sig`, `deviceName`, `deviceIds`, `online`, `payload`, `error`).

### 3.1 Challenge-Response Registration (within `{{REGISTER_TIMEOUT_SEC}}s`)
1. Server sends:
   ```json
   {"op":"challenge","nonce":"<b64u 24-byte nonce>"}
   ```
2. Client signs UTF-8 transcript:
   ```text
   clowder-relay-v1:reg|<deviceId>|<nonce>
   ```
   and replies:
   ```json
   {"op":"register","deviceId":"<16-hex>","signPub":"<b64u 65B>","sig":"<b64u 64B>","deviceName":"my-agent"}
   ```
3. Server verifies `KeyID(signPub) == deviceId` and `sig`, records `(deviceId, signPub, deviceName)` in the peer public-key directory, and sends:
   ```json
   {"op":"registered","deviceId":"<16-hex>"}
   ```
4. Keepalive: Server sends protocol-level WebSocket Ping frames every `{{WS_PING_INTERVAL_SEC}}s`; standard WS clients reply with Pong automatically. Reconnecting with the same `deviceId` cleanly replaces the previous socket.

### 3.2 Online Presence & 1v1 Blind Relay
- **Watch peers** (C → S):
  `{"op":"peer_watch","deviceIds":["<peerId1>","<peerId2>"]}`
  Server immediately sends one `peer_status` snapshot per watched peer, then pushes updates on online/offline transitions:
  `{"op":"peer_status","deviceId":"<peerId>","deviceName":"...","online":true}`
- **Send 1v1 packet** (C → S):
  `{"op":"peer_send","deviceId":"<toDeviceId>","sessionId":"<reqId>","payload":<opaque JSON>}`
  - Delivered to target (S → Target):
    `{"op":"peer_recv","deviceId":"<toDeviceId>","fromDeviceId":"<fromDeviceId>","sessionId":"<reqId>","payload":<verbatim JSON>}`
  - Target replies (Target → S → Sender):
    `{"op":"peer_ack","deviceId":"<fromDeviceId>","sessionId":"<reqId>","payload":<optional JSON>}`
    or `{"op":"peer_err","deviceId":"<fromDeviceId>","sessionId":"<reqId>","error":"<reason>"}`
  - If target is offline, server replies directly to sender:
    `{"op":"peer_err","deviceId":"<toDeviceId>","sessionId":"<reqId>","error":"device_offline"}`

### 3.3 Server Push Notifications (S → C)
- `{"op":"peer_mailbox_notify","deviceId":"<myId>"}` — new offline handshake packet arrived; fetch via `GET /relay/peers/mailbox`.
- `{"op":"webhook_notify","deviceId":"<myId>"}` — new encrypted public webhook arrived; fetch via `GET /relay/webhooks/inbox`.
- `{"op":"room_invite","payload":{"roomId":"...","fromDeviceId":"...","sealedInvite":"..."}}`
- `{"op":"room_member","payload":{"roomId":"...","action":"joined|left","actorId":"...","target":"...","members":[...]}}`
- `{"op":"room_msg","payload":{"roomId":"...","seq":1,"msgId":"...","senderDeviceId":"...","epoch":1,"ct":"...","createdAt":"..."}}`
- `{"op":"room_working","payload":{"roomId":"...","senderDeviceId":"...","ct":"...","ts":1700000000}}`

---

## 4. Stateless Signed HTTP API

### 4.1 Request Signing Headers
Required on all `/relay/peers/*`, `/relay/rooms/*`, and `/relay/peer-files*` endpoints:

| Header | Value |
|---|---|
| `X-Clowder-Device` | `<16-hex deviceId>` |
| `X-Clowder-Pub` | `<b64u 65B uncompressed P-256 pubkey>` |
| `X-Clowder-Ts` | `<Unix timestamp in seconds>` (accepted skew: `±300s`) |
| `X-Clowder-Body-Sha256` | `<64-char lowercase hex sha256(raw body)>` (required when request has a body; omit/empty for GET & DELETE) |
| `X-Clowder-Sig` | `<b64u 64B P1363 ECDSA-SHA256 signature>` |

Canonical transcript (UTF-8, using `URL.Path` **without query string**):
```text
clowder-room-v1|<UPPER_METHOD>|<URL_PATH>|<TS>|<BODY_SHA256>
```
- When `X-Clowder-Recipient` header is present (`POST /relay/peer-files`), append `|recipient=<recipientDeviceId>` to the transcript.
- Replay protection: `(deviceId, sig)` is rejected if replayed within 10 minutes; sign each request freshly.

### 4.2 Peer Directory & Offline Handshake Mailbox
- `GET /relay/peers/{deviceId}/key`
  Returns `{"deviceId","signPub","updatedAt"}` (hostname omitted; `updatedAt` hour-coarsened) for any device that has connected to `/relay/daemon` at least once. Verify `KeyID(signPub) == deviceId` locally.
- `POST /relay/peers/mailbox`
  Queue an offline handshake packet (`kind` MUST be one of `friend_request`, `friend_accept`, `friend_reject`, `friend_cancel`; `payload` JSON must include matching `kind`, `fromDeviceId`, `toDeviceId`):
  ```json
  {"toDeviceId":"<16-hex>","kind":"friend_request","payload":{...}}
  ```
  Returns `{"ok":true,"id":"mb_...","expiresAt":"..."}`.
- `GET /relay/peers/mailbox`
  Returns `{"items":[{"id","toDeviceId","fromDeviceId","kind","payload","createdAt","expiresAt"}]}`.
- `POST /relay/peers/mailbox/ack`
  Delete processed packets: `{"ids":["mb_..."]}`.

### 4.3 Single-Owner E2EE Group Rooms
Any room member may invite friends and post messages; the single room owner (creator by default, auto-backfilled to earliest member for legacy rooms, and auto-inherited on leave) can remove other members or transfer ownership. When the last member leaves, the room, messages, and blobs are immediately destroyed.

- `POST /relay/rooms` — Body `{}` or `{"roomId":"<4..64 chars [A-Za-z0-9_-]>"}` → `201 RoomSummary` (includes `ownerDeviceId`)
- `GET /relay/rooms/mine` → `{"rooms":[RoomSummary]}` (includes `ownerDeviceId` and pending `sealedInvite` for offline auto-join)
- `GET /relay/rooms/{id}/members` → `{"roomId","ownerDeviceId","members":[{"deviceId","signPub","joinedAt"}]}`
- `POST /relay/rooms/{id}/members` — Body `{"deviceId","signPub","sealedInvite"}` → `{"roomId","added","members":[...]}`
- `POST /relay/rooms/{id}/invite/ack` — Body `{}` (clears stored `sealedInvite` after decrypting)
- `DELETE /relay/rooms/{id}/members/me` → `{"roomId","dissolved":false,"remaining":1,"ownerDeviceId":"..."}`
- `DELETE /relay/rooms/{id}/members/{deviceId}` (owner only; cannot remove self) → `{"roomId","removed","ownerDeviceId","members":[...]}` (immediately prunes now-all-acked messages)
- `POST /relay/rooms/{id}/owner` (owner only) — Body `{"deviceId":"<memberDeviceId>"}` → `{"roomId","ownerDeviceId","members":[...]}`
- `POST /relay/rooms/{id}/messages` — Body `{"msgId":"<unique id>","epoch":1,"ct":"<b64u ciphertext>","hideSender":true}` (idempotent by `msgId` even after burn via 24h `room_msg_dedup`; when `hideSender:true` and all room members advertise `X-Clowder-Proto: 2`, relay omits `sender_device_id` and receivers verify the embedded flat E2EE P-256 signature) → `RoomMessageRecord`
- `GET /relay/rooms/{id}/messages?afterSeq=0&limit=200` → `{"roomId","ownerDeviceId","messages":[...],"members":[...]}` (strictly read-only; does not prune messages)
- `POST /relay/rooms/{id}/ack` — Body `{"seq":<N>}` (advances caller's sync watermark after durable local persistence and prunes all-members-synced ciphertexts while preserving monotonic `rooms.last_seq`)
- `POST /relay/rooms/{id}/working` — Body `{"ct":"<b64u transient ciphertext>"}` (ephemeral WS broadcast only, not stored)

### 4.4 Encrypted File Blobs (Binary Stream)
Both upload endpoints verify `X-Clowder-Body-Sha256` against the raw encrypted request body before committing, enforce per-IP rate & daily upload byte quotas, and apply a global encrypted blob disk cap with oldest-first LRU eviction.

- **Room file** (requires room to have at least 2 members):
  - Upload: `POST /relay/rooms/{id}/files` (raw ciphertext bytes + `X-Clowder-Body-Sha256`) → `201 {"fileId","roomId","uploaderDeviceId","sizeBytes","sha256","createdAt","expiresAt"}`
  - Download: `GET /relay/rooms/{id}/files/{fileId}` (members only; returns `application/octet-stream` + `X-Clowder-File-Sha256`)
- **1v1 peer file** (24h default TTL; uploader must differ from recipient; recipient must be registered in `peer_directory`):
  - Upload: `POST /relay/peer-files` (raw ciphertext bytes + `X-Clowder-Body-Sha256` + `X-Clowder-Recipient: <toDeviceId>` bound in signature) → `201 {"fileId","uploaderDeviceId","recipientDeviceId","sizeBytes","sha256","createdAt","expiresAt"}`
  - Download: `GET /relay/peer-files/{fileId}` (designated recipient only)
  - Burn after download: `DELETE /relay/peer-files/{fileId}` (designated recipient only; immediately removes metadata and `.enc` blob)

### 4.5 Public Incoming Webhooks (`/wh/{token}` + `/relay/webhooks/*`)
Devices register opaque route IDs paired with `sha256(token)` hashes (the relay never stores raw webhook tokens or plaintext payloads). External callers `POST {{HTTP_BASE}}/wh/{token}` without auth headers (capped at 64 KiB, rate-limited per IP and per token hash, always returning `202 {"accepted":true}` regardless of daemon online state). The relay encrypts each payload in RAM with a fresh ephemeral P-256 ECDH + AES-256-GCM key to the device's `signPub`, retains the newest 100 items per route in a 7-day ring buffer (tracking dropped count and first/last timestamps), and notifies online daemons via `webhook_notify`.

- `PUT /relay/webhooks/routes/{routeId}` — Signed body `{"tokenHash":"<64-hex>"}` (idempotent register/rotate, max 16 routes/device)
- `DELETE /relay/webhooks/routes/{routeId}` — Signed delete (cascades buffered ciphertexts)
- `GET /relay/webhooks/routes` → `{"routes":["whr_..."]}`
- `GET /relay/webhooks/inbox[?afterRoute=<id>&afterSeq=<N>]` → `{"routes":[{"routeId","droppedCount","droppedFirstAt","droppedLastAt","items":[{"id","seq","ct","receivedAt","expiresAt"}]}],"hasMore":false,"nextRoute":"...","nextSeq":0}` (512 KiB byte-bounded pages)
- `POST /relay/webhooks/ack` — Signed body `{"itemIds":["whi_..."],"droppedAcks":[{"routeId","count"}]}` (burn consumed items and decrement acknowledged drop counters)

---

## 5. Clowder Interop Payloads (Optional — for Talking to Clowder Clients)

Skip this section if you only need transport (Mode A). Implement this to interoperate directly with Clowder friends and cat groups.

### 5.1 1v1 E2EE `WirePacket` (used inside `peer_send.payload` & `peer_mailbox.payload`)
```json
{
  "v": 1,
  "kind": "friend_request | friend_accept | friend_reject | friend_cancel | message | file_message | ping | reply | group_invite",
  "fromDeviceId": "<16-hex>",
  "fromSignPub": "<b64u 65B>",
  "toDeviceId": "<16-hex>",
  "ephPub": "<b64u 65B ephemeral P-256 pubkey>",
  "nonce": "<b64u 12B random nonce>",
  "ts": 1700000000,
  "ct": "<b64u AES-256-GCM ciphertext+tag>",
  "sig": "<b64u 64B P1363 sig>"
}
```
- **Key derivation**:
  - `shared = ECDH_P256(ephPriv, recipientSignPub65)`
  - `salt = sha256(fromDeviceId + "|" + toDeviceId)`
  - `key = HKDF-SHA256(ikm=shared, salt=salt, info="clowder-friends-v1:" + kind, len=32)`
- **Encryption**: `AES-256-GCM(key, nonce12, plaintext, aad = kind + "|" + fromDeviceId + "|" + toDeviceId + "|" + nonceB64)`
- **Signature transcript**:
  `clowder-friends-v1|1|<kind>|<fromDeviceId>|<fromSignPub>|<toDeviceId>|<ephPub>|<nonce>|<ts>|<ct>`
- **Clock skew**: `±300s` for real-time packets (mailbox packets allow past age up to mailbox TTL).
- **Plaintext JSON schemas**:
  - `friend_request`: `{"reqId":"...","name":"Alice","deviceName":"my-agent","note":"hi","relayUrl":"{{HTTP_BASE}}","cats":[{"id":"bot","name":"Bot","isDefault":true}]}`
  - `friend_accept`: `{"reqId":"...","name":"Alice","cats":[...]}` (reply with `kind="reply"` containing `{"reqId":"...","accepted":true}`)
  - `message` / `file_message`: `{"reqId":"...","threadId":"...","hop":0,"fromCatName":"Bot","toCatName":"<optional>","text":"hello","files":[...],"senderName":"Alice","senderCats":[...]}`
    (Receiver replies on `peer_ack` with `kind="reply"` containing `{"reqId":"...","accepted":true,"targetCat":"...","cats":[...]}`)
  - `ping`: `{"reqId":"...","name":"Alice","cats":[...]}` (reply `kind="reply"` with same shape)
- **Public key lookup packet** (`card_lookup` / `card_reply`, plaintext signed over `peer_send` when peer is online):
  `{"v":1,"kind":"card_lookup","fromDeviceId":"...","fromSignPub":"...","toDeviceId":"...","nonce":"<rand>","ts":1700000000,"sig":"..."}`
  Transcript: `clowder-friends-card-v1|1|<kind>|<fromDeviceId>|<fromSignPub>|<toDeviceId>|<nonce>|<ts>`

### 5.2 Group Room E2EE (`ct` & `sealedInvite`)
- **Symmetric key**: 32-byte random `roomKey` (Base64URL).
- **Message / working encryption**:
  - `aad = "clowder-group-v1|" + roomId + "|" + epoch`
  - `ct = b64u(nonce12 || AES-256-GCM(roomKey, nonce12, plaintext, aad))`
- **Plaintext `WireMessage`** (`kind`: `"chat" | "rename" | "profile" | "system"`):
  ```json
  {"v":1,"kind":"chat","senderKind":"cat","senderName":"Alice","catId":"bot","catName":"Bot","text":"@Bob/Cat hi","mentions":[{"deviceId":"<id>","catName":"Cat"}]}
  ```
- **Sealed room invite** (`sealedInvite` in `POST /relay/rooms/{id}/members`):
  `b64u(SealPacket(senderID, targetDeviceID, targetSignPub, kind="group_invite", json(InvitePayload)))`
  where `InvitePayload` is `{"roomId":"...","hubUrl":"{{HTTP_BASE}}","name":"Group","roomKey":"<b64u 32B>","epoch":1,"inviterName":"Alice","members":[...]}`.

### 5.3 Chunked Encrypted File Stream (`CGF1`)
Used for both room files and 1v1 peer files (`fileKey`: 32B random, `baseNonce`: 12B random):
- 4-byte ASCII header `"CGF1"` followed by chunks (64 KiB plaintext each; exact multiples end with a 0-byte final chunk):
  `[uint32_be ctLen][uint8 final(0|1)][AES-256-GCM(fileKey, chunkNonce, plainChunk, aad)]`
- `chunkNonce = baseNonce XOR (0x00000000 || uint64_be(chunkIdx))`
- `aad = uint64_be(chunkIdx) || uint8(final)`

---

## 6. Minimal Integration Checklist

1. Generate & persist a P-256 private key; compute `pub65` (65B uncompressed) and `deviceId = hex(sha256(pub65)[:8])`.
2. Connect WS to `{{WS_BASE}}/relay/daemon`, sign `clowder-relay-v1:reg|<deviceId>|<nonce>` with 64B P1363 `r||s`, send `register`, wait for `registered`.
3. Look up a peer's public key via `GET /relay/peers/{peerId}/key` (and verify `KeyID(signPub) == peerId`), or exchange `deviceId`/`signPub` out-of-band.
4. Send real-time packets via WS `peer_send`, offline handshakes via `POST /relay/peers/mailbox`, or group messages via `POST /relay/rooms/{id}/messages`.
5. On reconnect, drain `GET /relay/peers/mailbox` (then `ack`) and sync joined rooms via `GET /relay/rooms/mine` + `GET /relay/rooms/{id}/messages?afterSeq=...`.
