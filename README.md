# Postpilot

An AI content agent for small-business social media marketing. Paste your website
or a short description, and Postpilot extracts a brand profile (offer, audience,
tone of voice, do's and don'ts), then drafts a content calendar for Instagram,
LinkedIn and Facebook in Swedish or English. Every post can be approved, edited
or regenerated with feedback before it is (mock-)published.

It is a portfolio demo for an AI engineering role. The scope is small on purpose,
and the effort goes into making an LLM product reliable: structured output
validated with Zod, grounding (no invented facts), prompt-injection handling,
and an eval suite with deterministic checks and an LLM judge. It runs locally
with only an OpenAI API key. See [`CLAUDE.md`](./CLAUDE.md) for the full
engineering guide.

> **Status:** foundation, the brand-extraction API (`POST /api/brand`) and its
> eval suite. There is no UI yet; the content calendar and review flow are not
> built yet.

## Tech stack

Next.js 16 (App Router) · React 19 · TypeScript (strict) · Tailwind CSS 4 · Zod ·
OpenAI API · SQLite + Drizzle · Vitest · Playwright · GitHub Actions · pnpm

## Getting started

### Prerequisites

- Node.js 24 (see `.nvmrc`)
- pnpm, via Corepack: `corepack enable` (the version is pinned in `package.json`)

### Setup

```bash
pnpm install
cp .env.example .env.local   # then set OPENAI_API_KEY and OPENAI_MODEL
pnpm dev                     # http://localhost:3000
```

Every environment variable is documented in [`.env.example`](./.env.example) and
validated at server start by [`src/lib/env.ts`](./src/lib/env.ts). If anything is
missing or malformed, the server logs the full list of problems and exits.
Secret values are never printed. Only `OPENAI_API_KEY` and `OPENAI_MODEL` are
required; everything else has a default. `pnpm build` does not need real secrets.

For end-to-end tests, install Playwright's browser once. On Linux/WSL this also
needs system libraries, which require sudo:

```bash
pnpm exec playwright install chromium
sudo pnpm exec playwright install-deps chromium   # Linux/WSL only
```

## Commands

| Command            | What it does                                                  |
| ------------------ | ------------------------------------------------------------- |
| `pnpm dev`         | Start the dev server                                          |
| `pnpm build`       | Production build                                              |
| `pnpm start`       | Serve the production build (needs a valid env)                |
| `pnpm lint`        | ESLint (zero warnings allowed)                                |
| `pnpm format`      | Format with Prettier (`format:check` to verify only)          |
| `pnpm typecheck`   | Generate Next.js route types, then `tsc --noEmit`             |
| `pnpm test`        | Vitest unit and integration tests                             |
| `pnpm test:e2e`    | Playwright e2e against a production build (mocked LLM)        |
| `pnpm eval`        | Full eval suite against the real model (costs tokens)         |
| `pnpm eval:smoke`  | Small eval subset used in CI (costs tokens)                   |
| `pnpm db:generate` | Generate Drizzle migrations (stub until persistence is added) |
| `pnpm db:migrate`  | Apply migrations (stub until persistence is added)            |

Before calling a change done: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.

## Project layout

```
src/
  app/            Next.js routes: api/health, api/brand
  components/     presentational React components
  features/       brand/, calendar/, posts/ feature modules
  lib/
    env.ts        Zod-validated env (fails fast at startup)
    logger.ts     structured JSON logger with requestId and redaction
    errors.ts     typed errors + mapping to { error: { code, message, requestId } }
    request-id.ts request ID propagation
    http/         route() wrapper: request IDs, body limits, Zod validation, error mapping, logging
    llm/          LLM client: structured output, repair, retries, cost guards, usage logs
    fetch/        SSRF-safe fetching and HTML-to-text for untrusted pages
  db/             Drizzle schema and migrations for SQLite (to come)
evals/            fixtures, deterministic checks, runner and committed results
tests/e2e/        Playwright tests
```

## API

### `POST /api/brand`

Extracts a brand profile from a website or a pasted description.

```jsonc
// Request: one of
{ "source": { "kind": "url", "url": "https://bakery.example" } }
{ "source": { "kind": "text", "text": "We are a sourdough bakery in Uppsala…" } } // ≤ 6,000 chars

// 200
{
  "profile": { "businessName": "…", "offer": "…", "audience": "…",
               "toneOfVoice": { "description": "…", "adjectives": ["…"] },
               "dos": [], "donts": [], "keyProducts": [{ "name": "…", "description": "…", "price": null }],
               "facts": [] },
  "promptVersion": "brand@1",
  "source": { "kind": "url", "trimmed": false }
}
```

A URL is fetched with the SSRF-safe fetcher and converted to text. The page text
is treated as untrusted: it goes to the model only inside a delimited
`<website_content>` block, never in the instructions. Long pages are trimmed
(`trimmed: true`) to what fits the input cap with room left for one repair call:
about 11,000 characters with the default cap, and never more than 15,000. Errors use the standard error body:
400 for an invalid request, 413 for input over the token cap, 422
(`SOURCE_UNREADABLE`) when the site can't be read or has no text (with the same
message whatever the cause, so the endpoint can't be used to probe the network),
and 502 when the model fails or returns unusable output.

## Evals

`pnpm eval` runs brand extraction on six fictional businesses (one with an
injected "ignore previous instructions" page) against the real model, then
checks the output: schema, grounding (no invented numbers, names or prices),
key products, English output and injection resistance. It stops with a
non-zero exit when a threshold is missed or the run's token budget
(`EVAL_MAX_TOKENS_PER_RUN`) is spent. The latest baseline is in
[`evals/results/`](./evals/results/); see [`evals/README.md`](./evals/README.md)
for the details.

## CI

`.github/workflows/ci.yml` runs on every PR and push to `main`:

1. **checks:** install (cached) → format check → lint → typecheck → test → build
2. **e2e:** Playwright against a production build
3. **eval-smoke:** `pnpm eval:smoke` against the real model, only when
   `src/lib/llm/`, `src/features/brand/` or `evals/` change. It needs the
   `OPENAI_API_KEY` secret and the `OPENAI_MODEL` repository variable, and is
   skipped with a warning without them.

`.github/workflows/eval.yml` runs the full eval suite nightly and on demand.

Dependabot opens weekly update PRs for npm packages and GitHub Actions.

## Production considerations

Postpilot runs locally and is not deployed, so some things a public deployment
would need are deliberately left out. This is how they would be done:

- **Token-based rate limiting.** Limit by tokens, not requests, because one
  request can cost anywhere from 500 to 20,000+ tokens. Before each model call,
  estimate the cost (input tokens plus the output cap) and atomically reserve it
  from per-visitor, per-IP and global budgets in Redis using a Lua script.
  Reject with 429 and `Retry-After` if any budget is short. After the call,
  refund the difference between the reservation and actual usage. If Redis is
  down, fail closed on the global budget to protect cost.
- **Visitor identity.** Give anonymous visitors a signed, `HttpOnly` session
  cookie to key per-visitor budgets on, with the per-IP budget catching
  cookie-clearing. Switch to user IDs once there is login.
- **Database.** Swap SQLite for managed Postgres. Drizzle keeps the schema and
  queries nearly unchanged.
- **Hosting.** Preview deployments per PR, with secrets in the platform's
  secret store.

What the demo does keep is a set of cost guards in the LLM client: an
output-token cap on every call, an input-size check that rejects oversized
requests with 413 before calling the model, timeouts, bounded retries, and
token usage logged on every call. The eval runner also stops
when a run exceeds its token budget, because evals are the one place that makes
many real calls in a row. Outside evals there is no overall spend ceiling, so a
usage limit on the OpenAI account is a sensible outer guard.
