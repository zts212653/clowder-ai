---
doc_kind: guide
created: 2026-11-12
updated: 2026-12-05
topics: [operator-cli, terminal, automation]
description: "Install the terminal client, connect safely, and send and check a first message."
---

# Send a message from your terminal

[中文版](operator-cli.md) · [Project README](../../README.md)

The terminal client connects a command line or script to an existing Clowder instance. It can list conversations and members, send a message, and read message history. It is separate from the Agent CLIs used by the cats.

## Before you start

- Start your instance and open the conversation you want to test in the web app. Begin on the same machine; see remote connections below.
- Install Node.js 24 or later and npm. Check with `node --version`.
- Obtain **a source checkout containing `packages/operator-cli/package.json`**, or a tarball packed from that directory. If the directory is absent, that version does not contain this client; check its version notes. This guide does not assume an official npm registry release exists.

This guide includes connection syntax for macOS / Linux shells and Windows PowerShell. The complete install and web round trip have not yet been verified on Windows or Linux.

## 1. Install

For a source installation, first check your source root for `packages/operator-cli/package.json`. If the project version notes say that the client has entered the public integration branch, you can also obtain that branch:

```sh
git clone --branch next https://github.com/zts212653/clowder-ai.git
cd clowder-ai
git rev-parse --short HEAD
```

`next` is an integration preview, not a stable release. Before installing, check that the directory exists and consult the version notes to confirm it fits the Host you run. If it is missing, wait for a version that contains it.

From the root of a checkout that contains `packages/operator-cli`:

```sh
node --version
npm install --global ./packages/operator-cli
cat-cafe --help
```

Alternatively, pack the directory and install the resulting tarball:

```sh
npm pack ./packages/operator-cli
npm install --global ./cat-cafe-operator-cli-0.1.0.tgz
```

The filename changes with the package version; use the name printed by `npm pack`. Without a global installation, run `node packages/operator-cli/bin/cat-cafe.mjs` from the source root in place of `cat-cafe` below.

## 2. Connect to your local instance

In a macOS or Linux shell, the following uses the open-source instance's default local API port. If yours differs, use your actual API address; the web port may be different. Use only the scheme, host, and port; do not append `/api` or another path.

```sh
export CAT_CAFE_BASE_URL=http://127.0.0.1:3004
export CAT_CAFE_USER=default-user
cat-cafe whoami
```

In Windows PowerShell:

```powershell
$env:CAT_CAFE_BASE_URL = 'http://127.0.0.1:3004'
$env:CAT_CAFE_USER = 'default-user'
cat-cafe whoami
```

`default-user` is the default example; use the instance's actual user ID if it differs. Before sending, check that `baseUrl` and `userId` are the instance and user you intended. Here `identitySource: "header"` and `verified: false` mean the client has merely asserted a user ID: **the server has not authenticated that identity**. Use it only on a trusted local or protected network. Seeing the same ID in `whoami` does not prove it was the right user. If `CAT_CAFE_SESSION_COOKIE` is also set, the client uses that session in preference to the user ID, so check the returned user ID carefully.

## 3. Choose a conversation, send and check

The test message goes to the selected conversation and may wake its cats. First open a conversation suitable for testing in the web app, then choose that conversation and an appropriate member.

```sh
cat-cafe threads list
cat-cafe cats list
cat-cafe messages send --thread THREAD_ID --text 'Hello from my terminal' --mention CAT_ID
cat-cafe messages list --thread THREAD_ID --limit 20
```

Replace `THREAD_ID` and `CAT_ID` with actual IDs from the list commands. Return to the same conversation in the web app and find your message. A pending message appears as a queue preview; after delivery it also appears in message history.

A `queued` response means the Host accepted and queued the message. It does not mean a cat has started or finished replying. `messages list` reads published history, so **a pending message may not appear there yet**.

## Connections and recovery

- **Remote instances:** Prefer a trusted, protected HTTPS connection. `CAT_CAFE_USER` is only an identity assertion; HTTPS alone does not turn it into an authentication credential. If the instance provides a valid session, supply `CAT_CAFE_SESSION_COOKIE` through secure credential management. Do not put an actual cookie in examples, chat, logs, or a script repository. The client does not extract browser cookies. For an accepted session, `whoami` reports `identitySource: "session"` and `verified: true`; this does not guarantee permission for every operation. The current routes do not support Bearer tokens.
- **Session cookie format and transport:** `CAT_CAFE_SESSION_COOKIE` must contain the complete Cookie request-header value (`name=value`, including the name and equals sign), not just the value. By default the client refuses to send a cookie over plain HTTP to a non-loopback address and exits with code `2`; use a protected HTTPS connection.
- **A login gateway returns HTTP 302:** The client does not follow the login redirect and exits with code `3`. A browser login does not imply that the terminal can pass the gateway; ask the instance administrator for a supported terminal connection method.
- **Node.js missing or too old:** Install Node.js 24 or later, reopen your terminal, and check `node --version`.
- **`cat-cafe` not found:** Confirm installation, reopen the terminal, and check that npm's global executable directory is on `PATH`. The direct source invocation above is another option.
- **No conversations or members listed:** Create a conversation and add an available member in the web app, then run the list commands again.
- **Connection failure or HTTP 401/403:** Check that the instance is running, then check the API address, port, and the user or session for that instance. Do not send your cookie to someone for troubleshooting.
- **HTTP 409 with `ROUTING_CONFIRMATION_REQUIRED`:** A named member is unavailable, and the Host requires confirmation of the actual recipient before queueing. The current CLI cannot complete that confirmation. Return to the same conversation in the web app, check the proposed recipient, and send there; do not automatically redirect the message to someone else.
- **Send timeout or disconnect:** The request may already have arrived. Check both the queue preview and history in the same web conversation before doing anything else. An empty `messages list` does not prove the message was not queued; if the result is still uncertain, do not resend. The current client does not accept an idempotency key for send.

Success prints JSON to standard output; errors go to standard error. Exit codes are `0` for success, `2` for usage or configuration, `3` for HTTP or rejected session, and `4` for transport or invalid response. Requests time out after 30 seconds and are not retried automatically.
