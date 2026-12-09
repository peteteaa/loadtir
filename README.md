# LoadTester

AI-planned load testing on AWS. You register a target, either a REST API with an OpenAPI spec or an MCP server, and describe a goal in plain words ("can checkout hold 200 rps for 5 minutes?"). The AI reads the target's endpoints and drafts a k6 plan. You review or edit the plan, then approve it. Step Functions fans the plan out to k6 tasks on Fargate, merges their latency histograms into Postgres, and asks the AI for a report.

PLAN.md has the full design, the checklist and the open decisions.

## Architecture

```
Browser ── Cloudflare ──┬─ app.<domain> → S3 website (config.json written at deploy)
                        └─ api.<domain> → API Gateway REST + Cognito authorizer

API (Lambda)
  targets, tests, runs ............ in the VPC (Postgres)
  POST /tests ..................... create-test (no VPC): Turnstile → tests-insert (VPC) → planning state machine
  POST /tests/{id}/runs ........... approve-run (no VPC): runs-create (VPC) → run state machine

Planning state machine           discovery (OpenAPI / MCP tools/list → S3)
  (no DB outside the VPC)        → planner (Gemini, schema-validated, 1 retry) → save-plan (VPC)

Run state machine                render-script (VPC: k6 script → S3, presigned URLs per shard)
                                 → Map: Fargate k6 tasks (arm64, public IP, no inbound)
                                 → merge (VPC: exact histogram merge → Postgres)
                                 → reporter (Gemini; optional) → mark-complete (VPC)
Failures: Catch → cleanup / mark-plan-failed, plus an EventBridge backstop for timed-out or aborted executions.
```

Some design rules worth knowing:

- **No NAT gateway.** Lambdas in the VPC only reach Postgres, and S3 through the free gateway endpoint. Anything that needs the internet runs outside the VPC and either invokes the in-VPC Lambdas directly or passes data through Step Functions.
- **Plans pick paths, never hosts.** Every URL is built from the target's base URL and checked again before the run. Redirects are off, and k6 blocks private, loopback and cloud-metadata addresses, which also defeats DNS rebinding. Discovery uses an SSRF-safe fetch that applies the same rule.
- **Exact percentiles across shards.** Each shard counts requests into fixed latency buckets (5 ms … 10 s, plus an overflow bucket). The merge sums the counts, and p50/p95/p99 are interpolated within a bucket.
- **Per-user caps.** 600 VUs, 1200 rps, 10 minutes and 4 shards per plan; 1 active run, 20 runs and 30 tests per day; 25 targets.
- **Open sign-up for the testing phase.** Cognito handles sign-up with email verification. There's no admin approval, and users only ever see their own rows.

## Repo layout

```
packages/shared/   plan schema + caps, histogram merge, contracts, HTTP DTOs, LLM wrapper, Postgres helpers + migrations
services/api/      HTTP handlers and the in-VPC data Lambdas they invoke
services/engine/   k6 script renderer, render-script, merge, mark-complete, cleanup, save-plan, mark-plan-failed, migrate
services/ai/       discovery, planner, reporter
services/auth/     Cognito pre sign-up trigger (links Google to an existing email account)
services/lib/      shared Lambda plumbing (HTTP, Lambda-to-Lambda, Turnstile, SSRF-safe fetch)
runner/            k6 container: fetch script, run one shard, upload the summary
web/               React + Vite SPA
infra/             CDK app: Network, Data, Auth, Engine, Api, Web, Observability stacks
```

## Local development

Requirements: Node 22 (see `.nvmrc`), pnpm 10, and Docker Desktop for the runner image tests.

```sh
pnpm install
pnpm typecheck
pnpm test                         # Postgres tests use embedded-postgres; no Docker needed
pnpm --filter @lt/web dev         # SPA against the in-memory mock API and a mock user
```

- k6 tests run when `k6` is on your PATH. Docker tests run when Docker is running.
- Some integration tests need a demo target that only exists locally and isn't in the repository. They skip when it's absent.
- The infra test synthesizes every stack in-process. It needs no AWS credentials.

## Configuration

Set CDK context in `infra/cdk.json`, or pass it with `-c key=value`:

| Key | Purpose | Default |
|---|---|---|
| `domain` | Your domain: the app runs at `app.<domain>`, the API at `api.<domain>` | `example.com` (placeholder: no custom domain) |
| `alertEmail` | Where CloudWatch alarms send email | none |
| `googleClientId`, `googleClientSecretName` | Google sign-in (the secret's name in Secrets Manager) | off |
| `geminiSecretName`, `geminiModel` | Gemini API key (the secret's name in Secrets Manager) and model | no key: the planner fails cleanly, and you can hand-edit plans |
| `turnstileSecretName`, `turnstileSiteKey` | Cloudflare Turnstile | Cloudflare's always-pass test keys |
| `authDomainPrefix` | Cognito managed login domain prefix | `lt-auth-<account>` |

Secrets reach Lambda as CloudFormation dynamic references at deploy time. Nothing reads Secrets Manager at runtime.

## Deploying (later: needs AWS credentials)

```sh
aws login                                   # or any credentials for the target account
pnpm --filter @lt/infra exec cdk bootstrap  # once per account/region
pnpm deploy                                 # builds the SPA, deploys every stack (builds the k6 image with Docker)
```

Then, in Cloudflare:

1. While the Api stack deploys, add the ACM validation CNAME it prints. The deploy waits for it.
2. Add a CNAME from `api` to the `ApiDomainTarget` output, proxied, with a Configuration Rule that sets SSL to **Full (strict)**.
3. Add a CNAME from `app` to the `WebsiteEndpoint` output, proxied, with SSL **Flexible**. The bucket only accepts Cloudflare's IP ranges.
4. Turn on Always Use HTTPS, and add a rate-limit rule on the api host.

Notes:

- Cognito's default email sender allows about 50 emails a day. That's enough for testing; switch to SES for more.
- `pnpm deploy:web` rebuilds and redeploys only the SPA.

## Teardown

```sh
pnpm destroy
```

Every stack uses removal policies that delete their data, including the RDS instance, the buckets and the log groups. Take a manual RDS snapshot first if the data matters.

## Cost while deployed (us-east-1, rough)

- RDS db.t4g.micro: about $14/mo (free tier: $0).
- k6 runs: cents each.
- Lambda, API Gateway, Step Functions, S3 and Cognito: about $0 at this scale.
- No NAT gateway and no interface endpoints.
