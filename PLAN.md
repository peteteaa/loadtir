# LoadTester: AI-planned load testing on AWS

The user registers a target (a REST API with an OpenAPI spec, or an MCP server). The user then describes a goal ("can checkout hold 200 rps for 5 min?"). The AI discovers the endpoints and drafts a k6 plan. The user reviews or edits the plan and approves it. Step Functions fans the plan out to k6 tasks on Fargate, merges their latency histograms into Postgres, and asks the AI for a report.

Tags: `[local]` can be built and verified on this laptop now · `[aws]` needs AWS login · `[docker]` needs Docker Desktop running · `[gemini]` needs a Gemini API key · `[cf]` needs the Cloudflare domain and Turnstile keys · `[google]` needs a Google OAuth client

---

## Changes from the original inventory

1. **In-VPC Lambdas only talk to RDS and S3.** The S3 gateway endpoint is the only free endpoint. A Lambda in a private subnet cannot reach Turnstile, Gemini, Step Functions or the Lambda API without a NAT (about $32/mo) or paid interface endpoints. Rule: anything that needs the internet or another AWS API runs outside the VPC. It calls the in-VPC "data" Lambdas directly (Lambda Invoke from outside the VPC works), or Step Functions passes data between the two kinds. This affects:
   - **Create test**: `create-test` runs outside the VPC. It verifies Turnstile, invokes `tests-insert` (in the VPC) synchronously, then starts the planning state machine.
   - **Approve and run**: `approve-run` runs outside the VPC. It invokes `runs-create` (in the VPC) to check ownership and caps and insert the run, then calls `StartExecution`.
   - **AI Lambdas** never touch the database. They get their input from Step Functions or S3 and return their output to it.
2. **DB password.** CDK generates it into Secrets Manager ($0.40/mo). CloudFormation injects it into the encrypted Lambda environment at deploy time. Lambdas never call Secrets Manager at runtime, so no endpoint is needed. Runtime secret fetching stays in future scope.
3. **Cloudflare SSL.** Flexible only works for the S3 website, which is HTTP-only. API Gateway is HTTPS-only, so `api.` needs a Configuration Rule that sets SSL to **Full (strict)**, plus an API Gateway custom domain with an ACM certificate.
4. **Infrastructure as code (CDK, TypeScript) instead of console clicks.** It's reproducible, reviewable, and `cdk destroy` tears the whole thing down so it stops costing money. Cloudflare stays manual unless an API token is provided.
5. **Plan editor.** In the review screen the user can edit the plan JSON (validated against the schema) before approving. This lets the load engine work end to end in Phase 4, before the AI layer exists. It's real user input, not a stub.
6. **No admin approval, open sign-up** (testing phase). There are no roles and no approval queue: anyone can sign up (email verified by Cognito) and a target is usable as soon as it's registered. What still limits use: the caps, 1 active run and 20 runs per user per day, Turnstile on test creation, and the Cloudflare rate-limit rule. The Pre sign-up trigger links a Google sign-in to an existing email/password user with the same email, so there are no duplicate accounts. Users only see their own targets, tests and runs.
7. **The demo target needs a stable public URL.** Discovery (outside the VPC) and k6 must both reach it, and a Fargate task's public IP changes on every restart. See the open decisions.
8. **AWS resources are created by hand in the console** (the user's choice). The CDK app stays as the written record. `pnpm --filter @lt/infra export:manual` turns it into console-ready artifacts in `dist/manual/`: one zip per Lambda, both state machine definitions, IAM policies, env vars per function, EventBridge rules and the SPA's `config.json`.
9. **7 Lambdas, not 18** (fewer to create by hand). `lt-api` (in VPC) serves the targets, tests and runs routes plus the tests-insert / runs-create invokes; `lt-engine` (in VPC) runs every database step of both pipelines; `lt-ai` (no VPC) runs discovery, planner and reporter; create-test, approve-run, pre-signup and migrate stay separate. Each step keeps its own module and tests; a small dispatcher routes on `action` or `step` (`ApiDataInvoke`, `EngineStep`, `AiStep` in contracts.ts). The VPC split is unchanged. In Learner Lab every function runs as LabRole, so per-function roles were moot anyway.

## Architecture

```
Browser ── Cloudflare ──┬─ app.<domain> → S3 website (Flexible SSL)
                        └─ api.<domain> → API Gateway REST + Cognito authorizer (Full strict)

API routes
  targets CRUD ........................... targets        (VPC)
  POST /tests (Turnstile) ................ create-test    (no VPC) → tests-insert (VPC) → StartExecution(planning)
  GET /tests/{id}, PUT /tests/{id}/plan .. tests          (VPC)
  POST /tests/{id}/runs .................. approve-run    (no VPC) → runs-create (VPC) → StartExecution(run)
  GET /runs/{id}, /runs/{id}/results ..... runs           (VPC)

Planning state machine (timeout 5 min, Catch → mark-plan-failed)
  discovery (no VPC: OpenAPI fetch or MCP tools/list → S3)
  → planner (no VPC: Gemini, JSON schema, ajv validate, 1 retry with errors fed back)
  → save-plan (VPC)

Run state machine (timeout = plan duration + 10 min, Catch → cleanup)
  render-script (VPC: load plan, enforce caps, render k6, upload S3, presign URLs per shard)
  → Map over shards: ecs:runTask.sync (Fargate, public subnet, public IP, no inbound)
  → merge (VPC: sum bucket counters from S3 into RDS, compute p50/p95/p99)
  → reporter (no VPC: Gemini report; Catch → continue without report)
  → mark-complete (VPC)
```

**k6 runner:** Alpine with curl plus the k6 binary copied from `grafana/k6`. The entrypoint curls the script from a presigned GET, runs k6, and PUTs `handleSummary` JSON to a presigned PUT. The task role needs no S3 permissions.

**Histograms:** fixed bucket bounds (ms) `5,10,25,50,75,100,150,200,300,400,500,750,1000,1500,2000,3000,5000,10000,+Inf`. There is one k6 `Counter` per (endpoint, bucket), plus request and error counters. Merging is an exact sum across shards. Percentiles are interpolated within the bucket.

**Caps** (schema and render-script both enforce them): ≤600 VUs, ≤1200 rps, ≤10 min, ≤4 shards, and only a target the caller owns. The renderer builds every URL from the target's base URL, so a plan can never hit another host.

## Repo layout

```
packages/shared/   plan schema + validator, caps, histogram buckets/merge/percentiles, contracts, LLM wrapper,
                   db pool + migrations (SQL kept as TS strings so the migrate Lambda bundles without file copies)
services/api/      targets, tests, runs, create-test, approve-run, tests-insert, runs-create
services/ai/       discovery, planner, reporter
services/engine/   render-script, merge, mark-complete, cleanup, save-plan, mark-plan-failed, migrate
services/auth/     pre-signup
runner/            k6 Dockerfile + entrypoint
demo-target/       REST (OpenAPI) + MCP server, one deliberately slow endpoint, Dockerfile (local-only test fixture: gitignored, installed standalone, not in the pnpm workspace; holds its own Demo CDK stack)
web/               React + Vite SPA
infra/             CDK app: Network, Data, Auth, Engine, Api, Web, Observability stacks
```

Toolchain: Node 22 (`.nvmrc`; the machine default is 18, which is too old for Vite), pnpm workspaces, TypeScript, vitest, Lambda runtime `nodejs22.x`, region `us-east-1`.

---

## Checklist

### Phase 0: Scaffold
- [x] `[local]` pnpm workspace, TS config, vitest, `.nvmrc`, `.gitignore`
- [x] `[local]` CDK app skeleton with empty stacks; `cdk synth` passes

### Phase 1: Foundation
- [x] `[local]` CDK Network stack: 2 AZs, public + private-isolated subnets, no NAT, S3 gateway endpoint
- [x] `[local]` Security groups: lambda-sg → rds-sg:5432 (+443 out, which only reaches S3 since the subnets are isolated); k6-sg no inbound
- [ ] `[local]` demo-sg, in the Demo stack once the demo URL decision is made
- [x] `[local]` CDK Data stack: RDS Postgres 17 (db.t4g.micro, gp3, private, encrypted, generated secret); data bucket (30-day lifecycle on runs/ and discovery/). The site bucket moved to the Web stack.
- [x] `[local]` DB schema: targets, tests, runs, run_histograms, run_endpoint_stats; migrate Lambda + custom resource (bundled handler verified against local Postgres 17)
- [x] `[local]` DB helpers (targets, tests, runs; per-user scoping, caps, state transitions) tested against local Postgres 17 (embedded-postgres, no Docker)
- [ ] `[local]` IAM: least-privilege grants written per stack as each resource is created (Engine, Api, AI stacks), not as a separate step; CDK grants need the real resources
- [ ] `[aws]` Deploy Network + Data; confirm migrate ran

### Phase 2: Frontend and edge
- [x] `[local]` React SPA shell: router, layout, API client, pages: sign-in, targets, create test, plan review, run status, results. Runs on an in-memory mock API (same contract and rules as the real one) and a mock sign-in until the API and Cognito exist; checked in headless Chrome at 1280 px light/dark and 390 px.
- [ ] `[aws]` Web stack: S3 website hosting, bucket policy limited to Cloudflare IP ranges, `deploy:web` script
- [ ] `[aws]` `[cf]` ACM cert for `api.<domain>` (DNS validation CNAME in Cloudflare); API Gateway custom domain
- [ ] `[cf]` Proxied DNS for app and api; SSL Flexible + Configuration Rule Full (strict) for api; Always Use HTTPS
- [ ] `[cf]` Turnstile site key in SPA, secret in create-test env; rate-limit rule on api host

### Phase 3: Auth
- [ ] `[local]` Auth stack: user pool (email/password, open sign-up, email verification), app client (PKCE, no secret), managed login domain
- [x] `[local]` Pre sign-up trigger (link Google → existing email user; links only when both the Google email and the existing account's email are verified; blocks an email/password sign-up that duplicates a Google user)
- [ ] `[google]` Google IdP on the pool
- [ ] `[local]` API stack: REST API + Cognito authorizer; handlers scope every query to the caller's `sub`
- [x] `[local]` SPA sign-in: Cognito managed login, OAuth code + PKCE written with fetch and Web Crypto (no Amplify dependency); refresh, revoke and logout; runtime `/config.json`
- [ ] `[aws]` Verify sign-up, sign-in and Google linking against the real pool

### Phase 4: Load engine (no AI)
- [x] `[local]` Plan JSON schema + ajv validator + caps (REST requests and MCP `tools/call`)
- [x] `[local]` Demo target: REST + OpenAPI 3.1, MCP server (official SDK, streamable HTTP, SSE or JSON replies), slow endpoint that degrades under load; bundles to one file; Dockerfile written, not built
- [x] `[local]` Renderer: plan → k6 script with bucket counters and handleSummary. URLs built from the target only and re-checked; redirects off; k6 IP blocklist for private/metadata ranges
- [x] `[local]` Run the rendered script with real k6 against the local demo target; merge + percentiles tested on that real output (2 REST shards and MCP in both reply modes; merged buckets equal k6's raw timings bucket-for-bucket)
- [x] `[local]` Targets CRUD; tests (create, get, edit plan); runs (create, status, results): API handlers, create-test (Turnstile → tests-insert → StartExecution) and approve-run, plus render-script, merge, mark-complete and cleanup; in-process end-to-end test from run creation to results
- [x] `[local]` `[docker]` Runner image builds and runs locally against the demo target (Alpine + curl + k6 2.4.0, arm64, 114 MB; two containers run shards and their summaries merge; failure path tested)
- [ ] `[local]` Engine stack: ECR repo, ECS cluster, task def, run state machine with Catch + timeout
- [ ] `[aws]` `[docker]` Push runner image; deploy Engine + Api + Demo
- [ ] `[aws]` End to end: register demo target → hand-edited plan → run → results charts

### Phase 5: AI layer
- [x] `[local]` LLM wrapper: provider interface, Gemini default (structured output via `responseJsonSchema`, schema also in the prompt, always ajv-validated); live test skips when no key
- [x] `[local]` Discovery: OpenAPI 3.x / Swagger 2.0 (JSON or YAML) fetch + normalize; MCP initialize + `tools/list`; output to S3 (verified live against the demo target, REST and MCP in both reply modes). SSRF-safe fetch checks every resolved address and every redirect hop
- [ ] `[gemini]` Planner: prompt, schema, validate, one retry with validation errors (written and tested with a fake model; endpoints must exist in discovery; needs a live check with a key)
- [x] `[local]` save-plan / mark-plan-failed handlers (user-safe error messages; the state machine itself is in the Engine stack item)
- [ ] `[gemini]` Reporter: merged stats + plan → markdown report (written and tested with a fake model; needs a live check)
- [ ] `[aws]` `[gemini]` End to end with AI: goal → plan → approve → run → report

### Phase 6: Polish
- [ ] `[local]` Observability stack: dashboard (runs, Lambda errors/duration, RDS CPU/connections), alarms (SFN ExecutionsFailed, Lambda Errors, RDS storage) → SNS email
- [x] `[local]` Loading, empty and error states; run status polling backoff (2 s ×1.5 to 15 s, resets on change, pauses while the tab is hidden)
- [x] `[local]` README: architecture, setup, configuration, deploy, teardown
- [ ] `[aws]` Cost check in Cost Explorer; scale demo target to 0 when not demoing

---

## Open decisions
- **Demo target URL.** (a) Fargate + ALB: stable, about $16–18/mo extra. (b) Fargate with a public IP, plus a small Lambda that updates a Cloudflare DNS record whenever the task restarts (needs a Cloudflare API token). (c) A Lambda Function URL instead of Fargate: free and stable, but it deviates from the spec. Default: (a), with the service scaled to 0 between demos.
- **CDK or console clicks.** Default: CDK. If the class requires console work, CDK can still be the record, and you can screenshot the console for the write-up.

## Known risks
- **Presigned URL lifetime.** A presigned URL stops working when the credentials that signed it expire, even if its own expiry is later. render-script signs with the Lambda role's temporary credentials, and the shard's summary PUT happens up to ~20 min later. Before building render-script, check the signing credentials' expiration and fail the run early if it's shorter than the run timeout. Fallback: give the task role `s3:PutObject` on `runs/<runId>/shard-*.json` only.

## Rough cost while deployed (us-east-1)
RDS db.t4g.micro + 20 GB: about $14/mo, $0 on free tier · Demo Fargate 24/7: about $13/mo incl. public IPv4 · ALB if chosen: about $17/mo · k6 runs: cents each · Lambda, API GW, Step Functions, S3, Cognito: about $0 at class scale · Secret $0.40 · dashboard $3 beyond 3 free · no NAT, no interface endpoints.

## Future scope
Admin approval of users and targets, or invite-only sign-up (removed for the testing phase; add back with a migration adding `targets.status`, groups in the Auth stack, and an admin view) · Runtime Secrets Manager via interface endpoint · NAT for in-VPC outbound · target ownership verification (DNS TXT / well-known token) · scheduled and recurring tests · multi-region load generation · compare runs · Bedrock or Claude as alternate LLM providers.
