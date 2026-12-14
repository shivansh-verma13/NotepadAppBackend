# Notes API

Express and MongoDB backend for the [Notes frontend](https://github.com/shivansh-verma13/MERN-NotePadApp-Frontend). It handles sign-in, private notes, and the owner-only Cloudflare research pilot.

[Open Notes](https://nottepaddapp.netlify.app/) · [Render readiness](https://notepadapp.onrender.com/health)

## Run locally

Install Node 22+ and run `npm ci`. Configure `MONGODB_URL`, `JWT_SECRET`, `COOKIE_SECRET`, and the exact `FRONTEND_ORIGINS` in an ignored `.env` file, then run `npm start`. The API defaults to port 4040. See [local integration](docs/LOCAL_INTEGRATION.md) for local cookie and proxy settings.

## Notes and research

- Notes operations live under `/notepad/notes`. Signed cookies identify the owner. Writes require an allowed origin and the `X-Notes-Request: 1` header.
- Updates and deletes check the saved revision. The create retry key prevents duplicate notes when the client retries an uncertain save.
- Formatting saves alongside the plain note text. Search and source citations use the original text offsets. Existing notes need no migration.
- The owner-only AI pilot sends approved questions and excerpts to Cloudflare after a preview and one-use confirmation. Provider credentials stay on the backend.

## Checks and deployment

```sh
npm run lint
npm test
npm run test:integration
```

Integration tests use disposable local MongoDB with synthetic data. Render deploys `master` after CI passes. `GET /health` reports database readiness and, on Render, the running Git commit. The frontend release gate checks that revision and its GitHub CI before Netlify builds a production release.
