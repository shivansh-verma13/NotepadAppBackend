# Save to Notes: linking and delegated authority

The Notes API owns the signer. A delegated save is not a general Notes session. It is valid for at most two minutes, for one approved proposal, one normalized recap, one linked owner, and one create scope. Repeat delivery of that same snapshot goes through the receiver's durable idempotency receipt. A relink creates a new link generation; an old token cannot regain access. Unlink stops subsequently authorized writes; it does not roll back previously authorized or completed saves.

## Integration contract

1. Authenticate both accounts independently. Show the two account identities and the single create-note scope; consume an explicit, recent, one-use consent receipt on the server. The consent adapter must enforce session binding and anti-CSRF; denying consent leaves both accounts unchanged. Never link from free-text names or client-provided account IDs.
2. Store the active mapping, unique by the verified VideoMeet subject. Replace or revoke atomically; require the Notes owner to revoke. Use a distinct server-only signing secret (not the Notes session secret). Do not log token claims or bearer values.
3. Verify the active VideoMeet session and load the owner's immutable approved draft. Mint and hand the bounded grant directly to server-to-server transport. The receiver checks the grant against the payload and receipt key before authorizing the write. Neither the browser nor the draft agent can mint permissions or choose a Notes owner.
4. Use `node --test test/meeting-note-delegation.test.js` for the fictional loopback and consent tests. The test uses injected fixture identity, consent and link storage. It deliberately has no public account-link route and does not share live credentials.

## Remaining integration gates

The current VideoMeet call lobby uses transient Socket.IO identifiers rather than a durable signed-in user identity. Those are not valid account identities. Before mounting account linking, provide a real authenticated VideoMeet principal, a dual-session one-time consent ceremony, a configured linkage collection and a confirmed nonproduction environment for live verification. Keep optional Notes linking off in the deployed app until these gates are met.
