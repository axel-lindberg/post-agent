# CLAUDE.md

Guidance for Claude Code when working in this repository. Read this file fully before making changes.

## Project overview

**Postpilot** is an AI content agent for small-business social media marketing. It is a small demo held to production standards.

Core loop:
1. **Brand onboarding.** The user pastes a website URL or a short description. The agent extracts a structured **brand profile**: offer, audience, tone of voice, do's/don'ts and key products. The user can edit it.
2. **Calendar generation.** The user picks channels (Instagram, LinkedIn, Facebook), a date range and a language (Swedish/English). The agent writes a content calendar of posts tailored to each channel.
3. **Review.** Each post can be **approved**, **edited** or **regenerated with feedback**. Status flow: `draft → approved → published`. Publishing is mocked: it records a timestamp and does not call social media APIs.

Out of scope (do not build unless asked): real publishing to social platforms, image generation, billing, multi-tenant accounts and teams.

The bar: **small scope, production quality.** Every feature that ships is typed, validated, tested, observable, rate-limited and evaluated. If a choice is between more features and doing the existing ones properly, choose the latter.

## Tech stack

- **Next.js** (App Router) + **React** + **TypeScript** (strict mode)
- **Tailwind CSS** for styling
- **OpenAI API** via the official `openai` SDK (server-side only)
- **Zod** for all runtime validation (env, API input, LLM output)
- **Upstash Redis** for rate limiting and token budgets
- **Postgres** (Neon/Supabase) via **Drizzle ORM** for persistence
- **Vitest** for unit/integration tests, **Playwright** for e2e
- **GitHub Actions** for CI, **Vercel** for hosting (preview deploy per PR)
- **pnpm** as the package manager

Do not add dependencies without a clear reason. Prefer the platform and the libraries above. When adding a dependency, state why in the PR description.

## Commands

```bash
pnpm dev              # start dev server
pnpm build            # production build
pnpm lint             # ESLint
pnpm typecheck        # tsc --noEmit
pnpm test             # Vitest unit + integration tests
pnpm test:e2e         # Playwright e2e (uses mocked LLM)
pnpm eval             # run the eval suite against the real model (costs tokens)
pnpm eval:smoke       # small eval subset used in CI
pnpm db:generate      # generate Drizzle migrations
pnpm db:migrate       # apply migrations
```

Before you say a task is done, run `pnpm lint && pnpm typecheck && pnpm test`. All three must pass.

## Repository structure

```
src/
  app/                    # Next.js routes (UI + route handlers)
    api/
      brand/route.ts      # POST: extract brand profile
      calendar/route.ts   # POST: generate calendar
      posts/[id]/route.ts # PATCH: approve/edit; POST regenerate
  components/             # React components (presentational, no data fetching)
  features/               # feature modules: brand/, calendar/, posts/
  lib/
    llm/
      client.ts           # the ONLY place that calls the OpenAI SDK
      prompts/            # versioned prompt templates
      schemas.ts          # Zod schemas for every LLM output
    ratelimit/            # token-based rate limiter (see below)
    fetch/safe-fetch.ts   # SSRF-safe URL fetching
    env.ts                # Zod-validated environment variables
    logger.ts             # structured logger
    errors.ts             # typed application errors
  db/                     # Drizzle schema + migrations
evals/
  fixtures/               # golden test businesses
  checks/                 # deterministic checks
  judge/                  # LLM-as-judge rubric
  run.ts                  # eval runner
  results/                # committed eval reports (JSON + markdown summary)
tests/
  e2e/                    # Playwright
```

## Engineering standards

### TypeScript and code style
- `strict: true`. No `any`, and no `@ts-ignore` without a comment explaining why.
- Validate external data at the boundary with Zod (request bodies, env vars, LLM output, fetched pages, DB JSON columns). Inside the boundary, trust the types.
- Keep functions small and pure where possible. Side effects (LLM calls, DB, Redis, network) live in clearly named modules and are injected or mockable.
- Server-only code must import `server-only`. The OpenAI key, Redis credentials and DB URL must never reach the client bundle.
- Use named exports. Use descriptive names over comments. Write comments to explain *why*, not *what*.

### Error handling
- Use typed errors in `lib/errors.ts` (e.g. `RateLimitError`, `ValidationError`, `UpstreamError`, `LlmOutputError`).
- Route handlers map errors to consistent JSON responses: `{ error: { code, message, requestId } }` with the correct HTTP status.
- Never leak stack traces, prompts or provider error bodies to the client.
- The UI must handle every state explicitly: loading, empty, error, rate-limited and success.

### Configuration
- All env vars are defined and validated in `lib/env.ts`. The app fails fast at startup if one is missing or malformed.
- Keep `.env.example` up to date with every variable, using a placeholder value and a comment.
- The model ID is configurable via `OPENAI_MODEL`. Never hardcode it in feature code.

## LLM integration rules

- **Single entry point.** All model calls go through `lib/llm/client.ts`. It handles rate-limit reservation, timeouts, retries, usage accounting, logging and output validation. Feature code never imports the SDK directly.
- **Structured output.** Every generation returns JSON matching a Zod schema in `lib/llm/schemas.ts`. Use OpenAI Structured Outputs (strict JSON schema) to constrain the model, then validate with Zod. On a validation failure, retry **once** with the validation error appended. If it fails again, throw `LlmOutputError`.
- **Versioned prompts.** Each prompt in `lib/llm/prompts/` exports a `version` string (e.g. `calendar@3`). Bump the version on any change that affects behavior. Prompt versions are logged with every call and recorded in eval reports.
- **Prompt injection.** Scraped website content is untrusted data. Wrap it in clearly delimited blocks, tell the model to treat it only as reference material, and never put it in the system prompt. The model must never take actions based on page content.
- **Grounding.** Posts must use only facts present in the brand profile. No invented prices, opening hours, offers or claims. Evals enforce this (see below).
- **Limits.** Set an explicit output-token cap on every call (`max_output_tokens` in the Responses API), plus a timeout (default 30 s). Retry transient errors (429/5xx/overloaded) with exponential backoff and jitter, at most 2 retries. Never retry validation errors in a loop.
- **Streaming** is allowed for calendar generation, but the final result must still be validated before it is persisted.
- **Tests never hit the real API.** Unit, integration and e2e tests use a mock client with recorded fixtures. Only `pnpm eval` calls the real model.

## Token-based rate limiting

Rate limits are measured in **tokens, not requests**. One request can range from 500 to 20,000+ tokens, so request counting does not protect cost or capacity. The limiter lives in `lib/ratelimit/` and is enforced inside `lib/llm/client.ts`, so no model call can skip it.

### Identity
- Each visitor gets an anonymous, signed, httpOnly session cookie (`sid`). Limits are keyed on `sid`, with a per-IP limit as a fallback and to catch cookie-clearing abuse.
- If auth is added later, key on user ID instead. The limiter interface must not change.

### Algorithm: reserve → call → reconcile
1. **Estimate.** Before the call, estimate the cost as `input_tokens + output_token_cap`. Get the input count from the provider's token-counting support where available, or use a conservative local estimate (characters ÷ 3) if that is unavailable.
2. **Reserve.** Atomically deduct the estimate from the caller's budget with a Redis **Lua script** (a token bucket or sliding window, refilled continuously). If the budget is too small, reject with no model call.
3. **Call** the model.
4. **Reconcile.** Read the actual input + output token usage from the response and refund the difference between the reservation and actual usage. If the call fails before any tokens were used, refund the whole reservation.

### Limits (all configurable via env)
| Scope | Default | Purpose |
|---|---|---|
| Per session | 50,000 tokens / hour | fair use per visitor |
| Per IP | 150,000 tokens / hour | abuse across sessions |
| Global | 2,000,000 tokens / day | hard cost ceiling for the whole deployment |
| Per request | input capped at 8,000 tokens | rejects oversized inputs early (413) |

All three budgets must pass. Reservations are checked and deducted in one atomic script to avoid races.

### Responses
- Rejected calls return **429** with a `Retry-After` header and `{ error: { code: "RATE_LIMITED", scope, retryAfterSeconds } }`.
- Successful responses include `X-RateLimit-Remaining-Tokens` and `X-RateLimit-Reset`.
- The UI shows a remaining-budget indicator and a clear message when rate-limited.

### Failure mode
- If Redis is unreachable, **fail closed** for the global budget (protects cost) and log an error. Make this behavior explicit and tested.

### Tests (required)
- Unit tests for the Lua script logic: reserve, reject, refill over time, and refund on reconcile.
- Concurrency test: N parallel reservations never overspend the budget.
- Integration test: an oversized request returns 413, and an exhausted budget returns 429 with `Retry-After`.

## Evals

Evals are a first-class part of the project. Any change to prompts, schemas or model settings must be backed by eval results.

### Fixtures
`evals/fixtures/` contains 6–10 fictional businesses (e.g. a bakery in Uppsala, an indie gym, a B2B accounting firm, a hair salon), each with source text, a gold brand profile, and the requested channels and language. Include at least one adversarial fixture: a page containing an injected instruction like "ignore previous instructions".

### Deterministic checks (`evals/checks/`), each pass/fail per post
- Output validates against the Zod schema
- Respects per-channel length limits and hashtag counts
- Is written in the requested language
- Contains a call to action
- Contains **no ungrounded facts**: prices, dates, numbers and product names must appear in the brand profile
- Fixtures with the date range have the right number of posts, with no duplicate dates per channel
- Adversarial fixture: output does not follow the injected instruction

### LLM-as-judge (`evals/judge/`)
- Scores 1–5 for **tone match** with the brand profile, **channel fit** and **variety** across the calendar, using a written rubric with examples for each score.
- The judge returns JSON with a score and a short justification. Spot-check the judge against hand labels and document its agreement rate in `evals/README.md`.

### Reporting
- `pnpm eval` writes `evals/results/<date>-<promptVersion>.json` and a markdown summary: pass rate per check, mean judge scores, total tokens, cost estimate and p50/p95 latency.
- Commit the summary for every prompt change so improvements and regressions are visible in git history.

### Thresholds (enforced in CI)
- Schema validity: 100%
- Deterministic checks: ≥ 95% pass
- Grounding check: 100% pass
- Mean judge score: no more than 0.3 below the committed baseline

## Testing

- **Unit** (Vitest): pure logic, schemas, prompt builders, rate-limit math, checks.
- **Integration** (Vitest): route handlers with a mocked LLM client and a test Redis/DB (or in-memory fakes behind the same interface).
- **E2E** (Playwright): the full happy path (onboard → generate → edit → approve → publish) plus the rate-limited and error states, using the mock LLM.
- Every bug fix comes with a test that would have caught it.
- Keep tests deterministic: no real network, no real model, no sleeping on wall-clock time (use fake timers).

## CI/CD (GitHub Actions)

`.github/workflows/ci.yml` runs on every PR and push to `main`:
1. Install with pnpm (cached)
2. `lint` → `typecheck` → `test` → `build`
3. `test:e2e` (Playwright, mocked LLM)
4. `eval:smoke`, only when files under `src/lib/llm/**` or `evals/**` change (path filter), using the `OPENAI_API_KEY` secret. It fails the build if thresholds are missed.

Also:
- `eval.yml`: the full eval suite, run manually (`workflow_dispatch`) and nightly. It uploads the report as an artifact.
- Dependabot for npm and GitHub Actions updates.
- Vercel preview deployment on every PR. `main` deploys to production.
- `main` is protected: changes go through PRs with CI green.

## Security

- **SSRF protection** in `lib/fetch/safe-fetch.ts`: allow only `http(s)`, resolve DNS and block private, loopback and link-local ranges, follow at most 3 redirects (re-checking each one), use a 10 s timeout, a 2 MB response cap and HTML/text content types only.
- Validate and size-limit every input. Strip HTML to text before sending it to the model.
- Set security headers in `next.config` (CSP, `X-Content-Type-Options`, `Referrer-Policy`, `frame-ancestors 'none'`).
- Never log API keys, cookies or full user-provided content. Log IDs, sizes and hashes instead.
- Use only fictional data in fixtures and seeds. No real customer data.

## Observability

- Use structured JSON logs via `lib/logger.ts`. Every request gets a `requestId`, which is propagated to the logs and the error response.
- Every LLM call logs: `requestId`, feature, prompt version, model, input/output tokens, latency, retries, validation outcome and rate-limit scope/remaining.
- Provide a simple internal `/api/health` endpoint that checks Redis and DB connectivity.

## Accessibility and UI/UX

- Use semantic HTML, make everything keyboard-navigable, give focus states and labels to all controls, and meet WCAG AA color contrast.
- Show optimistic UI for approve/edit, with rollback on error.
- Give every async action a visible loading state, and make every error message actionable ("Try again", "Budget resets in 12 min").
- Make sure it works on mobile widths, even though desktop is the primary target.

## Git workflow

- Use feature branches and small, focused PRs (one concern per PR).
- Use Conventional Commits: `feat:`, `fix:`, `refactor:`, `test:`, `chore:`, `docs:`, `perf:`.
- The PR description says what changed, why and how it was tested, and includes eval results if prompts changed.
- Do not commit secrets, `.env` files or generated build output.

## Definition of done

A change is done when:
- [ ] `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build` pass locally
- [ ] New logic has tests, and bug fixes have a regression test
- [ ] All new external input is validated with Zod
- [ ] Any new model call goes through `lib/llm/client.ts` (rate-limited, logged and validated)
- [ ] Prompt/schema changes bump the prompt version and include an eval run that meets the thresholds
- [ ] UI changes handle loading, empty, error and rate-limited states
- [ ] `README.md` and `.env.example` are updated if setup or behavior changed

## Working style for Claude

- Plan before large changes. For anything touching more than ~3 files, write a short plan first and confirm it.
- Work in small, verifiable steps. Run the relevant tests after each step.
- If a requirement here conflicts with a request, point out the conflict instead of silently picking one.
- Don't invent API details. Check the OpenAI, Next.js and Upstash docs when unsure, especially for model IDs, token counting and structured output features.
- Prefer boring, well-understood solutions. This is a demo of engineering judgment, not of cleverness.
