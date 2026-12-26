# ChatGPT OAuth protocol boundary

`ChatGptOAuthService` independently implements the documented public-client
registration and token lifecycle. It does not use the current Codex login,
environment credentials, or code from the noncommercial SIWC devkit.

The constructor makes no network requests. The host must start an HTTP listener
on `127.0.0.1` before calling `begin`, using its exact
`http://127.0.0.1:<port>/auth/callback` URI. `begin` returns a **server-only**
authorization URL: redirect the browser with an HTTP `Location` header or open the
system browser. A returning URL may contain an ID-token hint and must never enter
browser JavaScript, logs, analytics, or JSON responses. The host must protect its
sign-in initiation routes against cross-site requests. Call `complete` with the
server-held attempt ID and the callback URL; its returned account contains no
credentials. Attempts are in memory, single-use, and expire after ten minutes.
A process restart cancels pending sign-in rather than trying to redeem stale codes.

The injected `ChatGptAuthStorage.runExclusive` contract must hold a cross-process
credential lock throughout each callback, including refresh HTTP, and atomically
replace the encrypted state. `SqliteChatGptAuthStorage` in `chatgpt-storage.ts`
implements this for a local Windows host using the project's DPAPI CurrentUser
vault. Supply an explicit absolute filename inside an ignored local directory,
for example `.local/chatgpt/auth.sqlite`. Its constructor does not create files;
the first operation creates the databases. No account cache is imported.

The adapter uses **two independent SQLite files**. The requested filename holds
one encrypted state record. `<filename>.lock.sqlite` holds SQLite's writer lock
across the complete asynchronous operation. Each state write commits separately,
so the refresh-pending marker is durable before HTTP while the other file keeps
competing processes out. Lock release follows connection close or process death;
the adapter never steals a lock based on its age, PID, or timeout. The configurable
`lockTimeoutMs` defaults to 30 seconds and only limits how long a waiter waits.
Database opening and first-time initialization contention use the same budget.
No main novel database transaction or connection is involved.

Use a local filesystem, not a network share or concurrently synchronized copy.
Keep both files together and never delete, replace, or copy them while a process
is active. Canonical paths avoid symlink/case aliases; hardlinked database files
are rejected because aliases could acquire different mutex files. DPAPI scope is
bound to the canonical database path, so moving a populated database requires an
explicit migration; it is not a portable credential export. Non-Windows hosts
have no default plaintext fallback. The optional vault injection is a trusted
host/testing capability, never a workbench request parameter.

Writes snapshot caller input, encrypt before storage, and atomically replace the
single record with synchronous SQLite transactions. Reads decrypt a fresh object.
Escaped transaction methods become invalid once the operation callback returns;
unawaited encryption cannot commit late. `runExclusive` is an exclusive-operation
scope, **not a rollback wrapper**: a write already acknowledged remains committed
if later work in the callback fails. Only bounded error codes leave this layer.

The workbench now supplies the loopback callback, browser-bound sign-in ticket,
account settings, and a separate official Responses adapter. See
[the workbench implementation](../app/chatgpt-workbench.ts) and
[its integration tests](../../test/chatgpt-workbench.test.mjs). Protocol
tests use synthetic identities; storage tests exercise actual Windows DPAPI and
real child processes. No real sign-in or subscription inference has been verified.
For credential commits, `write(state, signal)` must finish asynchronous encryption
before checking cancellation immediately before the atomic commit. Cancellation
before this boundary rejects without saving; successful commits return success
even if cancellation arrives afterwards. Cancellation cannot undo a committed
transaction and must never be reported as doing so.

Refresh writes a durable pending marker before sending a rotating grant. A crash,
unknown network outcome, or failed credential commit leaves the registration
requiring fresh authorization; it never retries the possibly consumed token.
Known terminal refresh errors clear tokens and retain the registration. A normal
refresh near expiry saves the replacement token set together. The optional
provider `earliest_refresh_at` field is not interpreted because the currently
referenced documentation does not define its wire type; refresh uses the saved
`expires_in` value and a sixty-second margin.

`logout` cancels this service's pending work for the registration, attempts remote
revocation, and clears local tokens while retaining client/account and host
identities. `remoteRevocationConfirmed: false` requires the host to explain that
the user can disconnect the app in ChatGPT Settings. It also returns false when a
previous rotating grant has an unknown replacement, even if revoking the old
token returns HTTP 200. The workbench pauses the registration's jobs and drains
their requests before revocation. This service also aborts its registered
`useAccessToken` operations when signing out or closing.

`listAccounts`, `complete`, and `refresh` return safe account views. `signedIn`
means verified identity with a retained token set; `planEnabled` additionally
requires the token response's `chatgpt.tokens.use.direct` scope. An access-token
expiry is exposed separately. No browser-visible method returns an access/refresh
token. `useAccessToken(id, trustedHostCallback, signal)` refreshes/checks the
selected registration and passes its token only to the trusted transport callback.
The credential lock is released before inference; the callback must honor its
abort signal and must never return or log the token. The Responses adapter applies
route-specific filtering and durable accounting. Passing offline tests does not
establish account eligibility or a successful real login.

Official sources checked on 2026-10-11:

- [Registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)
- [Accounts, refresh and revocation](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)
- [Token reference](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)
- [Discovery and ID-token verification](https://developers.openai.com/siwc/website)
- [Authorization and refresh recovery](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery)

Verification: `npm run build` then
`node --test --test-timeout=20000 test/chatgpt-oauth.test.mjs test/chatgpt-storage.test.mjs`.
Protocol tests generate local RSA/EC keys and replace fetch with an in-memory
endpoint fixture. Storage tests cover encrypted files, two-process mutual
exclusion, six-process first initialization, killing a process after the durable
pending write, contention timeout, failed encryption/commit, and cancellation
around the commit boundary. No test contacts an authentication or inference
service. SQLite's [locking](https://www.sqlite.org/lockingv3.html) and
[atomic-commit](https://www.sqlite.org/atomiccommit.html) documentation underpins
the lock and durable-state design; process-kill tests exercise those properties
on the actual Windows runtime.
