# Private Notes receive rehearsal

This is not the NotepadApp start command or deployment. Use a separate,
operator-created free Render service named `videomeet-notes-rehearsal` with that
exact assigned HTTPS origin. Stop if either the host or free tier is unavailable.
Disable autodeploy. Node `24.24.0`; build `npm ci --omit=dev` from this pinned
Notes receiver commit and existing lock, start
`node staging/notes-review/server.mjs`, health probe `/health`. Do not copy any
production service settings. This change adds no dependencies or lock changes.

The launcher refuses to connect to Mongo or serve if any settings below are
missing, wrong, reused, expired or not on the exact expected provider service:
- `NOTES_REVIEW_ENABLED=true`, `NOTES_REVIEW_SERVICE_ID` matched to
  Render's provider-supplied `RENDER_SERVICE_ID` after creation, shared
  `NOTES_REVIEW_EXPIRES_AT` epoch milliseconds (no more than six hours away).
  Render supplies `RENDER_SERVICE_NAME`, `RENDER_EXTERNAL_URL`, and `PORT`.
- `NOTES_REVIEW_PREPARE_KEY` and `NOTES_REVIEW_READ_KEY`, distinct ephemeral
  32-byte random values as 64 lowercase hex characters (used as literal UTF-8
  HMAC keys) shared only with the named VideoMeet sender; same shared deadline.
- Notes-only `NOTES_REVIEW_BROWSER_KEY`, `JWT_SECRET`, `COOKIE_SECRET`, each an
  independent 32-byte random value as 64 hex characters. Browser HTTP Basic user
  `rehearsal` uses the browser key on the exact Notes origin. The separate Notes
  sign-in is still required; only fictional aliases `fictional-notes-alpha`
  and `fictional-notes-beta` exist on this surface.
- `NOTES_REVIEW_ATLAS_HOST`: verified exact isolated Atlas SRV hostname.
  `NOTES_REVIEW_MONGO_URL`: private Atlas SRV URI for the dedicated short-lived
  role, exact database `videomeet_notes_rehearsal`. Allowed options only
  `retryWrites=true`, `w=majority`, `authSource=admin`. No other database or
  origin allowed; don't widen existing Atlas allowlist.

Startup attempts index creation only on four exact names, permitting implicit
collection creation if Atlas allows the exact configured role. If Atlas
denies that bootstrap, pre-create those exact collections as the operator or
stop; do not add database-wide rights. The launcher reports the fixed
collection label and a sanitized failure, not Atlas exception details. Service
privileges:
- `users`: find, insert, update, createIndex. Native Notes bcrypt/JWT session
  checks use this collection; notes and durable meeting receipts are embedded
  in their owner's document and saved with one conditional update. No
  separate session or notes collection.
- `meeting_export_requests`: find, insert, update, remove, createIndex
  (existing Notes hashed proofs, short TTL, explicit decline).
- `meeting_export_replays`: insert, createIndex (_id uniqueness and TTL).
- `meeting_export_scopes`: find, insert, update, createIndex (fixed exact
  owner/proposal/revision routing and TTL).
The service does not list/drop databases, inspect indexes explicitly, or clean
up other collections. Revoke credentials and delete the exact disposable DB as
the owner after the close; do not grant the app drop rights. Keep the credential
lifetime at/below the rehearsal deadline if the provider allows.

Open the receiver `/export/meeting` first to establish private Basic access in
Windows Chrome. This does not create an account or save anything. Return to the
existing private VideoMeet origin, sign in as the authorized fictional host,
review/approve the exact recap, and opt in to Notes. Launch the popup from that
origin; it uses the existing exact opener+origin handshake and proof in memory.
Check that another Notes account cannot confirm a proof already bound to the
test owner, that decline leaves the library empty, and that confirmation/retry
leaves exactly one receipt/note. Reopen `/notes` in a new tab and verify the same
saved copy after Notes sign-in. Verify a second prepared proof is denied after
the participant withdraws. Expiry should block any new app routes and app
operations; stop the temporary Notes instance and disable only the sender's
rehearsal overlay after testing. Note already committed before withdrawal is not
retroactively removed; remove it via exact disposable DB cleanup.

No public registration, recovery, ordinary note creation, live speech, email,
or model functionality is mounted. Local tests validate launch guard/protocol,
not hosted service identity or actual Atlas auth/storage. Do not report success
until both named HTTPS origins, actual Notes login/receipt persistence and
post-expiry denial have been verified.

### Browser unlock fallback

If Chrome does not display an HTTP Basic prompt, open the private receiver's
`/export/meeting` or `/rehearsal/admission` directly in the same Windows
Chrome profile. Enter the private browser key into the same-origin password
form, never as a URL or chat message. The form issues a host-only Secure
HttpOnly SameSite=Lax cookie for at most 30 minutes and never beyond the
rehearsal deadline. This is only private site admission, not a Notes login.
Return to VideoMeet to open the export popup from its original opener. If the
popup itself requests unlock, use the same window: the form redirects within
the receiver origin and does not replace the opener or change the existing
one-time proof handshake. Existing signed internal prepare and health are
unchanged.
