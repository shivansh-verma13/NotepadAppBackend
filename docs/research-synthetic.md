# Synthetic research service

The backend test suite can exercise the consent and citation flow in Research Folio with fictional notes. The service is internal and defaults to disabled. The Express app does not import it. The fixture adapter, owner reader, account reservation and claim adjudicator are supplied by tests.

The preview shows the exact question, excerpts, fixture destination and privacy terms. It returns a confirmation function scoped to that preview and the trusted owner. The function lives in the process for up to two minutes and needs a fresh preview after use, including failed attempts. It is not an HTTP token. The fixture budget reservation is synchronous. The service rereads the same selected sources immediately before the fixture call and again before returning claims. It compares ID, revision, offsets and exact text with the preview.

Requests accept at most 500 UTF-16 code units for the question and up to five selected excerpts, each at most 1,000 units and together at most 4,000. Only the question and excerpt text with request-local aliases go to the fixture adapter. Responses are bounded to 32,000 UTF-16 code units and five items, with at most three citations per account. Each confirmation has one five-second deadline and accepts cancellation. An unresponsive dependency may finish late, but its result cannot advance the workflow.

Citations identify spans inside the selected excerpts and are converted to original-note offsets only if the quote matches exactly. Separate fixture labels adjudicate support for each claim and for both accounts of a reversal. Unknown or unsupported claims are omitted. An answer with no verified claims abstains. The labels exercise behavior on known examples and do not establish general semantic quality.

The browser consent flow, authenticated HTTP transport, current account binding, durable usage accounting and any real provider integration are outside this synthetic slice. Existing Notes features run independently.
