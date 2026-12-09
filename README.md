# Postpilot

An AI content agent for small-business social media marketing. Paste your website
or a short description, and Postpilot extracts a brand profile (offer, audience,
tone of voice, do's and don'ts), then drafts a content calendar for Instagram,
LinkedIn and Facebook in Swedish or English. Every post can be approved, edited
or regenerated with feedback before it is (mock-)published.

It is a small demo held to production standards: typed, validated, tested,
observable, token-rate-limited and evaluated. See [`CLAUDE.md`](./CLAUDE.md) for
the full engineering guide.

> **Status:** project foundation only. Env validation, logging, error handling,
> a health endpoint, CI and the test setup are in place; product features are
> not built yet.

## Tech stack

Next.js 16 (App Router) · React 19 · TypeScript (strict) · Tailwind CSS 4 · Zod ·
OpenAI API · Upstash Redis · Postgres + Drizzle · Vitest · Playwright · GitHub
Actions · Vercel · pnpm

## Getting started

### Prerequisites

- Node.js 24 (see `.nvmrc`)
- pnpm, via Corepack: `corepack enable` (the version is pinned in `package.json`)

### Setup

```bash
pnpm install
cp .env.example .env.local   # then fill in real values
pnpm dev                     # http://localhost:3000
```

Every environment variable is documented in [`.env.example`](./.env.example) and
validated at server start by [`src/lib/env.ts`](./src/lib/env.ts). If anything is
missing or malformed, the server logs the full list of problems and exits.
Secret values are never printed. `pnpm build` does not need real secrets.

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
| `pnpm eval`        | Full eval suite against the real model (stub for now)         |
| `pnpm eval:smoke`  | Small eval subset used in CI (stub for now)                   |
| `pnpm db:generate` | Generate Drizzle migrations (stub until persistence is added) |
| `pnpm db:migrate`  | Apply migrations (stub until persistence is added)            |

Before calling a change done: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.

## Project layout

```
src/
  app/            Next.js routes; api/health is the only endpoint so far
  components/     presentational React components
  features/       brand/, calendar/, posts/ feature modules
  lib/
    env.ts        Zod-validated env (fails fast at startup)
    logger.ts     structured JSON logger with requestId and redaction
    errors.ts     typed errors + mapping to { error: { code, message, requestId } }
    request-id.ts request ID propagation
    llm/          single entry point for model calls (to come)
    ratelimit/    token-based rate limiter (to come)
    fetch/        SSRF-safe fetching (to come)
  db/             Drizzle schema and migrations (to come)
evals/            fixtures, checks, LLM judge, results (to come)
tests/e2e/        Playwright tests
```

## CI

`.github/workflows/ci.yml` runs on every PR and push to `main`:

1. **checks:** install (cached) → format check → lint → typecheck → test → build
2. **e2e:** Playwright against a production build

Dependabot opens weekly update PRs for npm packages and GitHub Actions.
