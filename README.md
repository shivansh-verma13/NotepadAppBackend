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
