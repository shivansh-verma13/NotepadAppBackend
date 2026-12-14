import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

const scope = "notes:meeting:create";
const audience = "notes-meeting-bridge";
const proposalPattern = /^[a-zA-Z0-9_-]{8,100}$/;
const refPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const idPattern = /^[a-zA-Z0-9._~:-]{1,120}$/;
const validId = value => typeof value === "string" && idPattern.test(value);
const keyFor = proposalId => "meeting-note:v1:" + proposalId;

function payloadDigest(payload) {
  const {proposalId, title, body, sources} = payload ?? {};
  if (typeof proposalId !== "string" || !proposalPattern.test(proposalId) ||
      typeof title !== "string" || !title.trim() || title.length > 120 ||
      typeof body !== "string" || !body.trim() || body.length > 16000 ||
      !Array.isArray(sources) || sources.length > 50 ||
      !sources.every(s => s && typeof s.meetingId === "string" && refPattern.test(s.meetingId) &&
        typeof s.segmentId === "string" && refPattern.test(s.segmentId))) return null;
  return createHash("sha256").update(JSON.stringify([
    proposalId, title.trim(), body, sources.map(s => [s.meetingId, s.segmentId])
  ])).digest("hex");
}

/**
 * Notes-side authority. These callbacks are trusted SERVER adapters, not browser input.
 * consumeConsent must atomically consume a recent two-account consent receipt. resolveVideoSession
 * and resolveNotesSession must revalidate real sessions, and readApproved must fetch an immutable
 * owner-bound record. The link store must uniquely key subject and atomically replace or revoke links.
 * Issue never accepts a requested Notes owner or a caller-supplied approved draft.
 */
export function createMeetingDelegation({
  signingKey, linkStore, consumeConsent, resolveVideoSession, resolveNotesSession,
  readApproved, now = () => Date.now(), lifetimeMs = 60_000,
}) {
  if (!Buffer.isBuffer(signingKey) || signingKey.length < 32 ||
      !Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1000 || lifetimeMs > 120_000) {
    throw new TypeError("INVALID_DELEGATION_SETTINGS");
  }
  const key = Buffer.from(signingKey);
  const sign = data => createHmac("sha256", key).update(data).digest();

  async function link(consentProof) {
    const accepted = await consumeConsent(consentProof);
    if (accepted?.scope !== scope || !validId(accepted.videoUserId) || !validId(accepted.notesOwnerId)) {
      throw new Error("LINK_CONSENT_REQUIRED");
    }
    const record = { subject: accepted.videoUserId, ownerId: accepted.notesOwnerId, linkId: randomUUID() };
    await linkStore.replace(record);
    return { linked: true };
  }

  async function unlink(notesSession, subject) {
    const actor = await resolveNotesSession(notesSession);
    if (!validId(actor?.userId) || !validId(subject)) throw new Error("AUTH_REQUIRED");
    return { revoked: Boolean(await linkStore.revokeIfOwned(subject, actor.userId)) };
  }

  async function issue(videoSession, proposalId) {
    const actor = await resolveVideoSession(videoSession);
    if (!validId(actor?.userId)) throw new Error("AUTH_REQUIRED");
    if (typeof proposalId !== "string" || !proposalPattern.test(proposalId)) throw new Error("INVALID_PROPOSAL");
    const [mapping, approved] = await Promise.all([
      linkStore.get(actor.userId), readApproved(actor.userId, proposalId),
    ]);
    if (mapping?.subject !== actor.userId || !validId(mapping.ownerId) || !validId(mapping.linkId)) {
      throw new Error("LINK_REQUIRED");
    }
    if (approved?.userId !== actor.userId || approved?.proposalId !== proposalId ||
        approved?.status !== "approved") throw new Error("APPROVAL_REQUIRED");
    const digest = payloadDigest(approved);
    if (!digest) throw new Error("INVALID_PROPOSAL");
    const claims = {
      aud: audience, scope, sub: actor.userId, owner: mapping.ownerId, link: mapping.linkId,
      key: keyFor(proposalId), digest, exp: now() + lifetimeMs,
    };
    const encoded = "v1." + Buffer.from(JSON.stringify(claims)).toString("base64url");
    return encoded + "." + sign(encoded).toString("base64url");
  }

  async function authorize(transport, payload) {
    const token = transport?.delegation;
    if (typeof token !== "string" || token.length > 4096 ||
        !/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const [version, data, signature] = token.split(".");
    const expected = sign(version + "." + data);
    const presented = Buffer.from(signature, "base64url");
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
    let claims;
    try { claims = JSON.parse(Buffer.from(data, "base64url").toString("utf8")); } catch { return null; }
    const digest = payloadDigest(payload);
    if (!digest || claims?.aud !== audience || claims.scope !== scope || !validId(claims.sub) ||
        !validId(claims.owner) || !validId(claims.link) || !Number.isSafeInteger(claims.exp) ||
        claims.exp <= now() || claims.key !== transport.idempotencyKey ||
        claims.key !== keyFor(payload.proposalId) || claims.digest !== digest) return null;
    const mapping = await linkStore.get(claims.sub);
    if (mapping?.subject !== claims.sub || mapping.ownerId !== claims.owner ||
        mapping.linkId !== claims.link) return null;
    return { ownerId: mapping.ownerId, scope };
  }

  return { link, unlink, issue, authorize };
}
