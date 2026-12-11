# Synthetic research service

The backend test suite exercises the consent and citation flow in Research Folio with fictional notes. A test can pass `{ researchFixture }` as the second argument to `createApp` to supply a synthetic fixture adapter, owner reader, account reservation and claim adjudicator. The server entry point supplies no fixture, and production configuration discards any fixture. There is no environment setting for activation.

The preview shows the exact question, excerpts, fixture destination and privacy terms. The server stores the confirmation function under an opaque ID bound to the authenticated owner and expiring after two minutes. An accepted confirmation attempt consumes the handle before any asynchronous work. The fixture budget reservation is synchronous. The service rereads the same selected sources immediately before the fixture call and again before returning claims. It compares ID, revision, offsets and exact text with the preview.

The existing signed proxy, origin, write header and signed-cookie requirements apply to `/notepad/research`. The routes set `Cache-Control: no-store` and use the owner ID from the verified session.

- `GET /capabilities` returns `{ available: true, synthetic: true }` only for an enabled fixture. Disabled requests return HTTP 503 with `{ status: "disabled" }`.
- `POST /preview` accepts `{ question, selections: [{ noteId, revision, start, end }] }` and returns `{ status: "preview", synthetic: true, display, previewId }`. The preview caps are two per owner and 32 per process. Unused handles expire.
- `POST /confirm` accepts `{ previewId, explicitConsent: true }` and returns a synthetic answer or abstention. Missing, expired, replayed and wrong-owner handles receive the same HTTP 410 response. A disconnect cancels the current operation. The fixture routes limit concurrent operations to one per owner and 16 per process.

Requests accept at most 500 UTF-16 code units for the question and up to five selected excerpts, each at most 1,000 units and together at most 4,000. Only the question and excerpt text with request-local aliases go to the fixture adapter. Responses are bounded to 32,000 UTF-16 code units and five items, with at most three citations per account. Each confirmation has one five-second deadline and accepts cancellation. An unresponsive dependency may finish late, but its result cannot advance the workflow.

Citations identify spans inside the selected excerpts and are converted to original-note offsets only if the quote matches exactly. Separate fixture labels adjudicate support for each claim and for both accounts of a reversal. Unknown or unsupported claims are omitted. An answer with no verified claims abstains. The labels exercise behavior on known examples and do not establish general semantic quality.

Durable usage accounting and any real provider integration are outside this synthetic slice. Existing Notes features run independently.
