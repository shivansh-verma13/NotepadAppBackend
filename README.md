# Notes API

Express and MongoDB API for [Notes](https://github.com/shivansh-verma13/MERN-NotePadApp-Frontend). It handles sign-in, saves notes, and sends approved excerpts to Cloudflare for the owner review account.

[Open Notes](https://nottepaddapp.netlify.app/) · [Render readiness](https://notepadapp.onrender.com/health)

## Run locally

Install Node 22+ and run `npm ci`. Configure `MONGODB_URL`, `JWT_SECRET`, `COOKIE_SECRET`, and the exact `FRONTEND_ORIGINS` in an ignored `.env` file, then run `npm start`. The API defaults to port 4040. See [local integration](docs/LOCAL_INTEGRATION.md) for local cookie and proxy settings.

## Notes and research

- The note routes are under `/notepad/notes`. A signed cookie identifies the account. Writes also require an allowed origin and the `X-Notes-Request: 1` header.
- Updates and deletes check the note revision. If a create response gets lost, retry with the same key to avoid creating a second note.
- Notes stores formatting alongside the text. Search and citations still use the original character offsets.
- The owner review account can send a question and approved excerpts to Cloudflare. Each preview can be approved once. The API keeps the Cloudflare credentials server-side.

## Checks and deployment

```sh
npm run lint
npm test
npm run test:integration
```

Integration tests use disposable local MongoDB with synthetic data. Render deploys `master` after CI passes. `GET /health` reports database readiness and, on Render, the running Git commit. The frontend release gate checks that revision and its GitHub CI before Netlify builds a production release.

## Password recovery

Notes accounts have a username but no verified email. A signed-in user can confirm their current password and generate a one-time recovery code. Only its hash is stored; generating another invalidates the prior code. An accepted reset consumes the saved code, returns a replacement once, and invalidates old sessions. A code identifies one exact account even if legacy usernames are duplicated. The part before the dot is the optional account ID used with username and password at sign-in. Accounts that never enrolled cannot use self-service recovery. No email, external provider, or database migration is required.

## Enable verified-email recovery

Recovery is off unless the exact HTTPS Notes origin in `FRONTEND_ORIGINS`, a sender address, and an API key for the selected provider are configured. Set `NOTES_RECOVERY_ORIGIN=https://nottepaddapp.netlify.app` in Render. Store the key in Render only, never Git, the frontend, or chat.

- **Mailjet Free:** Use a sender marked Active in **Account Settings → Senders and Domains**. Set `NOTES_RECOVERY_PROVIDER=mailjet`, `NOTES_RECOVERY_FROM` to the active sender, and set `NOTES_RECOVERY_MAILJET_KEY` and `NOTES_RECOVERY_MAILJET_SECRET` from [Mailjet API key management](https://dev.mailjet.com/docs/email-api/email-api-overview/authentication). Store credentials only in the backend environment. The adapter uses HTTPS Send API v3.1 with click/open tracking disabled. A sender on a free webmail domain may hit spam filters or delivery failures even when marked Active; verify delivery and the direct, unmodified recovery link with a separate test inbox before rollout.
- **Brevo Free, no custom domain:** Create a dedicated [free Brevo account](https://www.brevo.com/products/transactional-email/) for Notes. In **Settings → Senders, Domains, IPs → Senders**, add the address you control and enter the verification code in Brevo. Set `NOTES_RECOVERY_PROVIDER=brevo`, `NOTES_RECOVERY_FROM` to the verified address (not the rewritten From address) and `NOTES_RECOVERY_BREVO_KEY` to the account's API key. Keep it on Free and do not add payment details. Brevo may rewrite an unauthenticated From address to its own transactional sender; verify actual inbox delivery before enabling broadly. [Brevo documents this as a temporary fallback](https://help.brevo.com/hc/en-us/articles/14925263522578-Comply-with-Gmail-Yahoo-and-Microsoft-s-requirements-for-email-senders). Enable per-contact tracking consent in Brevo; Notes sets consent to false on each recipient. Disable link rewriting and email previews where available. Verify with a test inbox other than the sender that the URL points directly to Notes and preserves its fragment before approving public rollout.
- **Resend:** Leave `NOTES_RECOVERY_PROVIDER` unset or set it to `resend`. Set `NOTES_RECOVERY_FROM` to an address on your verified sending domain and `NOTES_RECOVERY_RESEND_KEY` to a sending-only key. Disable link tracking and use a dedicated transactional subdomain.

Unknown providers or missing settings leave email recovery disabled without affecting saved-code recovery.

The account owner must be signed in and re-enter their current password to request an enrollment link. The pending address does not replace a verified address until the link is explicitly confirmed. Reset uses the stored verified address, provides the same response for matched and unmatched accounts, and revokes older sessions. Links have 256-bit random secrets, are hashed at rest, expire after 30 minutes, and are consumed atomically. The token is in the URL fragment, not its request path. The provider receives the recipient and the transactional message only; disable payload logging and link tracking. A per-address-account cooldown and existing per-peer limits curb delivery abuse. Delivery is best-effort under bounded load; requests may need to be retried after the cooldown. If duplicate legacy accounts share the same username and verified address, include the account ID to select one. Saved codes stay available. Users who were already locked out without a saved code or verified address still cannot recover.

Test with a dedicated account and inbox before announcing availability. The GitHub integration uses a captured mail fixture and never sends real email. To disable new email flows, remove the recovery provider key; keep backend session-version enforcement in place so previously revoked sessions stay revoked.

### Recovery email send limits

Verification and password-reset emails share two limits, enforced together before contacting the provider: **three attempts per normalized recipient per UTC clock hour** and **30 total attempts per UTC calendar day**. Both are fixed UTC windows, not rolling windows. For the recipient limit only, case variants are grouped; actual delivery still uses the enrolled address. The limits count reserved provider attempts, even if delivery fails or times out, so retries cannot spend extra beyond the cap.

To lower the total or deliberately raise it, set `NOTES_RECOVERY_DAILY_SEND_CAP` on the backend to a plain integer from **1 to 50**. Omit it for the default. An invalid value disables email sends without disabling saved recovery codes. Keep this configuration and `COOKIE_SECRET` the same across all backend instances for shared recipient keys; rotating that secret changes the hourly recipient keys, but does not reset the global daily cap.

The existing MongoDB principal needs ordinary write and index-creation access to the dedicated `notes_recovery_send_budget` collection. On first use, Notes explicitly ensures a TTL index on `expiresAt` (no automatic schema indexing). Counters store no recipient addresses, links, or tokens: only per-hour keyed hashes and counts. One document per UTC day expires after the following UTC day; MongoDB TTL deletion is asynchronous. If MongoDB or index creation fails, email sends fail closed; reset requests still give the same generic response and saved codes still work. Verify using a synthetic mailbox only; do not load-test against the live provider.

## Note storage and moving notes

`users.notesStore` says where an account's notes are: missing means inside the user document, `2` means the `notes` collection. New accounts keep notes in the user document until `NOTES_NEW_ACCOUNT_STORE=collection` is set. `users.movedAt` records when an account moved, or signed up into the collection. Saving notes in that collection and deleting any account use transactions, so MongoDB must be a replica set (Atlas is; a local server needs `--replSet` and `rs.initiate()`).

Nothing moves by itself. The scripts read `MONGODB_URL` from the shell only, not from `.env`. Without `--apply` they do the full work inside a transaction, check it, cancel it and print counts.

1. Take a database backup and prove it restores.
2. Set `NOTES_REGISTRATION_PAUSED=true`, leave `NOTES_NEW_ACCOUNT_STORE` unset, deploy this code and wait until no older server is running: older code does not know the flag, so a save through it on a moved account would be lost from view.
3. `node scripts/create-indexes.mjs`, then again with `--apply` (builds `owner_notes`). Build it before anything uses the collection.
4. `node scripts/move-notes.mjs` (dry run of every account; this also proves transactions work).
5. `node scripts/move-notes.mjs --apply --username <made-up account>`, check it in the app, then the same for your own account.
6. `node scripts/move-notes.mjs --apply --all`, then run step 4 again: it should find 0.
7. Set `NOTES_NEW_ACCOUNT_STORE=collection` and restart every server.
8. To open sign-up, set `NOTES_TURNSTILE_SECRET` and `NOTES_REGISTRATION_PAUSED=false`.

A run stops at the first account that does not match and leaves it unchanged. If a run is killed, wait a minute (MongoDB holds the unfinished transaction for up to 60 seconds) and run it again.

The move leaves the old `notes` array in place. Deleting a note also removes it there. After at least 14 days, and only after a verified backup, empty the old arrays with `node scripts/clear-old-notes.mjs` (dry run), then with `--apply --all`. It only touches accounts that moved more than 14 days ago.

### Going back

1. Set `NOTES_REGISTRATION_PAUSED=true` and remove `NOTES_NEW_ACCOUNT_STORE` on every server.
2. `node scripts/move-notes-back.mjs` (dry run), then with `--apply --all`. It replaces each old array with the current notes and deletes that account's rows in the same transaction.
3. Run step 2 again: it should find 0. Only then deploy older code.

The run stops if an old array holds a note newer than `movedAt` that is not in the collection: an older server saved it after the move. Copy that note from the account's `users.notes` somewhere safe, add it again in the app, remove it from the array, then run again.

## Sign-up limits and browser check

`NOTES_MAX_ACCOUNTS` (default 1000) and `NOTES_MAX_LIBRARY_CHARS` (default 1,000,000 characters of note text) are enforced by the server. A library already over the limit can still be read, shortened and deleted from.

Sign-up is also limited to `NOTES_SIGNUPS_PER_DAY` (default 5) per network address per day. In production registration stays paused without `NOTES_TURNSTILE_SECRET`, whatever `NOTES_REGISTRATION_PAUSED` says.

With `NOTES_TURNSTILE_SECRET` set, `POST /notepad/user/register` needs a `turnstileToken` made with action `sign-up`, and `POST /notepad/user/login` needs one made with action `sign-in` after 5 failures for that username in 15 minutes. The token's hostname must match `FRONTEND_ORIGINS`. Cloudflare's test keys report another hostname and no action, so they are refused; use a real widget with `localhost` allowed for local checks. Failures are `403 turnstile-required`, `403 turnstile-failed` and `503 turnstile-unavailable` in the `status` field.

Sign-in also needs the check after 10 failures from one address, and under pressure: while three unchecked sign-ins are on their way or three password checks are waiting. Checked sign-ins, signed-in people and valid recovery codes go ahead in the queue (`utils/sign-in-gate.js`, `utils/password.js`). If three calls in a row to the check service fail, sign-in goes on without it for a minute at a time, with five more unchecked attempts per username in each 15 minutes. Sign-up still needs it.

## Shared daily and monthly limits

`utils/fair-share.js` divides each AI pool and the monthly voice allowance. Accounts less than 7 days old (read from the account ID) share 70% of it when the audience is `all`; 10% is kept for the owner when `NOTES_OWNER_ID` or `NOTES_AI_OWNER_ID` (or a username setting) is set; and an account stops once it has taken more than is left for everyone else. A `used-up` reply has a `scope`: `you`, `share`, `new-accounts` or `everyone`.
