import { performance } from 'node:perf_hooks';

export const RESEARCH_PREVIEW_LIFETIME_MS = 120000;
const summaryQuestion = 'Summarize the selected excerpts.';

const limits = Object.freeze({
  question: 500, excerpts: 5, excerpt: 1000, excerptTotal: 4000,
  notes: 200, note: 20000, response: 32000, items: 5, claim: 500, citations: 3,
  timeoutMs: 5000,
});
const idPattern = /^[a-f0-9]{24}$/i;
const fixtureDestination = 'Local synthetic fixture';
const fixtureTerms = 'Fictional passages processed in memory by the test adapter. No external transfer.';
const isId = value => typeof value === 'string' && idPattern.test(value);
const inRange = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const textWithin = (value, max) => typeof value === 'string' && value.length <= max && value.trim().length > 0;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

class ResearchFailure extends Error {
  constructor(status) {
    super(status);
    this.status = status;
  }
}

function fail(status) {
  throw new ResearchFailure(status);
}

function normalizeInput(input) {
  if (!textWithin(input?.question, limits.question) || !Array.isArray(input.selections)
      || !inRange(input.selections.length, 1, limits.excerpts)) fail('invalid-input');
  if (input.intent !== undefined && (input.intent !== 'summary' || input.question !== summaryQuestion)) {
    fail('invalid-input');
  }

  let total = 0;
  const unique = new Set();
  const selections = Array.from(input.selections, selection => {
    if (!isRecord(selection)) fail('invalid-input');
    const { noteId, revision, start, end } = selection;
    if (!isId(noteId) || !inRange(revision, 0, Number.MAX_SAFE_INTEGER - 1)
        || !inRange(start, 0, limits.note - 1) || !inRange(end, start + 1, limits.note)
        || end - start > limits.excerpt) fail('invalid-input');
    const anchor = { noteId: noteId.toLowerCase(), revision, start, end };
    const key = JSON.stringify(anchor);
    total += end - start;
    if (unique.has(key) || total > limits.excerptTotal) fail('invalid-input');
    unique.add(key);
    return anchor;
  });
  return { question: input.question, selections, intent: input.intent };
}

function splitsSurrogate(value, index) {
  return index > 0 && index < value.length
    && inRange(value.charCodeAt(index - 1), 0xd800, 0xdbff)
    && inRange(value.charCodeAt(index), 0xdc00, 0xdfff);
}

function makePreview(input, notes, destination, privacyTerms) {
  if (!Array.isArray(notes) || notes.length > limits.notes) fail('source-unavailable');
  const byId = new Map(notes.map(note => [String(note?._id).toLowerCase(), note]));
  const excerpts = input.selections.map((selection, index) => {
    const { noteId, revision, start, end } = selection;
    const note = byId.get(noteId);
    if (!note) fail('source-unavailable');
    const content = note.content;
    const storedRevision = note.revision === undefined ? 0 : note.revision;
    if (storedRevision !== revision || typeof content !== 'string' || content.length > limits.note
        || end > content.length || splitsSurrogate(content, start) || splitsSurrogate(content, end)) {
      fail('source-changed');
    }
    const quote = content.slice(start, end);
    if (!textWithin(quote, limits.excerpt)) fail('invalid-input');
    return { alias: 'source-' + (index + 1), ...selection, quote };
  });
  return { question: input.question, destination, privacyTerms, excerpts };
}

// Stop waiting even when a fixture ignores the signal. No downstream step starts after abort.
async function withinDeadline(timeoutMs, parentSignal, operation) {
  if (parentSignal?.aborted) return { status: 'cancelled' };
  const controller = new AbortController();
  const cancel = () => controller.abort('cancelled');
  const deadline = performance.now() + timeoutMs;
  const timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
  const check = () => {
    if (!controller.signal.aborted && performance.now() >= deadline) controller.abort('timeout');
    if (controller.signal.aborted) fail(controller.signal.reason);
  };
  const step = async task => {
    check();
    const result = await task();
    check();
    return result;
  };
  let abort;
  const aborted = new Promise((_, reject) => {
    abort = () => reject(new ResearchFailure(controller.signal.reason));
  });
  controller.signal.addEventListener('abort', abort, { once: true });
  parentSignal?.addEventListener('abort', cancel, { once: true });
  try {
    const result = await Promise.race([aborted, step(() => operation({ signal: controller.signal, step }))]);
    return result;
  } catch (error) {
    return { status: error instanceof ResearchFailure ? error.status : 'unavailable' };
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', abort);
    parentSignal?.removeEventListener('abort', cancel);
  }
}

function resolveAccount(data, excerpts) {
  if (!isRecord(data) || !textWithin(data.text, limits.claim) || !Array.isArray(data.citations)
      || !inRange(data.citations.length, 1, limits.citations)) return null;
  const citations = [];
  for (const reference of data.citations) {
    if (!isRecord(reference)) return null;
    const excerpt = excerpts.find(item => item.alias === reference.alias);
    if (!excerpt) return null;
    const { start, end, quote } = reference;
    if (!inRange(start, 0, excerpt.quote.length - 1) || !inRange(end, start + 1, excerpt.quote.length)
        || splitsSurrogate(excerpt.quote, start) || splitsSurrogate(excerpt.quote, end)
        || !textWithin(quote, limits.excerpt) || excerpt.quote.slice(start, end) !== quote) return null;
    const anchor = { noteId: excerpt.noteId, revision: excerpt.revision,
      start: excerpt.start + start, end: excerpt.start + end, quote };
    if (citations.some(citation => sameSpan(citation, anchor))) return null;
    citations.push(anchor);
  }
  return { text: data.text, citations };
}

const sameSpan = (left, right) => left.noteId === right.noteId
  && left.revision === right.revision && left.start === right.start && left.end === right.end;

function sameCitationSet(left, right) {
  return left.length === right.length && left.every(anchor => right.some(other => sameSpan(anchor, other)));
}

async function verifyResponse(raw, preview, adjudicate, context, synthetic, summary) {
  if (typeof raw !== 'string' || raw.length > limits.response) fail('invalid-response');
  let response;
  try { response = JSON.parse(raw); } catch { fail('invalid-response'); }
  if (!Array.isArray(response?.items) || response.items.length > limits.items) fail('invalid-response');
  const items = [];
  let omitted = 0;
  for (const item of response.items) {
    const contradiction = item?.kind === 'contradiction';
    const expectedAccounts = contradiction ? 2 : 1;
    const accounts = ['claim', 'contradiction'].includes(item?.kind) && Array.isArray(item.accounts)
      && item.accounts.length === expectedAccounts
      ? item.accounts.map(account => resolveAccount(account, preview.excerpts)) : [];

    // Anchor correctness only says the quote exists at this span. A separate trusted fixture
    // adjudicator checks it supports the proposition and, for contradictions, both accounts.
    if (accounts.length !== expectedAccounts || accounts.some(account => account === null)
        || (contradiction && (accounts[0].text === accounts[1].text
          || sameCitationSet(accounts[0].citations, accounts[1].citations)))) {
      omitted++;
      continue;
    }
    if (summary && (contradiction || accounts[0].citations.length !== 1
        || accounts[0].text !== accounts[0].citations[0].quote)) {
      omitted++;
      continue;
    }
    const candidate = { kind: item.kind, accounts };
    const verdict = await context.step(() => adjudicate({
      question: preview.question, candidate: structuredClone(candidate),
      evidence: structuredClone(preview.excerpts),
    }, { signal: context.signal }));
    const accepted = contradiction ? verdict === 'contradictory' : ['supported', 'qualified'].includes(verdict);
    if (accepted) items.push({ ...candidate, support: verdict });
    else omitted++;
  }
  return { status: items.length ? 'answered' : 'abstained', synthetic, items, omitted };
}

export function createResearchService({
  fixtureMode = false, readOwnedNotes, fixtureAdapter, adjudicate, reserve,
  timeoutMs = limits.timeoutMs, liveProvider, adapter, ownerId,
} = {}) {
  const synthetic = !liveProvider;
  const selectedAdapter = synthetic ? fixtureAdapter : adapter;
  const modeAllowed = synthetic
    ? fixtureMode === true && fixtureAdapter?.kind === 'synthetic-fixture'
    : isId(ownerId) && typeof liveProvider.destination === 'string' && typeof liveProvider.privacyTerms === 'string';
  const enabled = modeAllowed
    && typeof selectedAdapter?.answer === 'function' && typeof readOwnedNotes === 'function'
    && typeof adjudicate === 'function' && typeof reserve === 'function'
    && inRange(timeoutMs, 1, synthetic ? limits.timeoutMs : 10000);
  const supportsSummary = enabled && !synthetic && selectedAdapter.supportsSummary === true;

  const availableFor = owner => enabled && (synthetic || owner === ownerId);

  async function preview(trustedOwner, input, { signal } = {}) {
    if (!enabled) return { status: 'disabled' };
    if (!isId(trustedOwner)) return { status: 'unauthenticated' };
    const owner = trustedOwner.toLowerCase();
    if (!availableFor(owner)) return { status: 'disabled' };
    return withinDeadline(timeoutMs, signal, async context => {
      const selection = normalizeInput(input);
      const summary = selection.intent === 'summary';
      if (summary && !synthetic && !supportsSummary) fail('disabled');
      const mode = summary ? { intent: 'summary' } : {};
      const readPreview = async ({ step, signal: readSignal }) => makePreview(selection,
        await step(() => readOwnedNotes(owner, { signal: readSignal })),
        liveProvider?.destination ?? fixtureDestination, liveProvider?.privacyTerms ?? fixtureTerms);
      const original = await readPreview(context);
      const canonical = JSON.stringify(original);
      const expires = performance.now() + RESEARCH_PREVIEW_LIFETIME_MS;
      let confirmed = false;

      const confirm = async (currentOwner, { explicitConsent, signal: confirmSignal } = {}) => {
        if (!isId(currentOwner) || currentOwner.toLowerCase() !== owner) return { status: 'unauthenticated' };
        if (explicitConsent !== true) return { status: 'consent-required' };
        if (confirmed || performance.now() >= expires) return { status: 'preview-expired' };
        confirmed = true;

        let reservation;
        let result;
        try {
          result = await withinDeadline(timeoutMs, confirmSignal, async answerContext => {
            // Keep the promise so the outer finally can release a claim that
            // completes after the deadline, even if a later dependency never resolves.
            reservation = (async () => reserve(owner, { requestUnits: 1 }))().catch(() => undefined);
            if (typeof await reservation !== 'function') fail('budget-unavailable');
            const current = await readPreview(answerContext);
            if (performance.now() >= expires) fail('preview-expired');
            if (JSON.stringify(current) !== canonical) fail('source-changed');
            const payload = {
              ...mode,
              question: current.question,
              excerpts: current.excerpts.map(({ alias, quote }) => ({ alias, quote })),
            };
            const raw = await answerContext.step(() => selectedAdapter.answer(payload, { signal: answerContext.signal }));
            const result = await verifyResponse(raw, current, adjudicate, answerContext, synthetic, summary);
            const latest = await readPreview(answerContext);
            if (JSON.stringify(latest) !== canonical) fail('source-changed');
            return { ...result, ...mode };
          });
        } finally {
          try {
            const release = await reservation;
            if (typeof release === 'function') await release();
          }
          catch { result = { status: 'unavailable' }; }
        }
        return result;
      };

      return { status: 'preview', synthetic, ...mode, display: structuredClone(original), confirm };
    });
  }

  return { available: enabled, availableFor, synthetic, supportsSummary, preview };
}
