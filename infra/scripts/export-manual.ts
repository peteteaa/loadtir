/**
 * Synthesizes the CDK app in-process (default context, no AWS calls) and writes the artifacts you
 * need to build the same system by hand in the console, to <repo>/dist/manual/.
 *   pnpm --filter @lt/infra export:manual
 * Optional infra/manual.config.json substitutes the non-secret <<PLACEHOLDERS>>.
 */
import { App, type CfnElement, type Stack } from "aws-cdk-lib";
import type { WebRuntimeConfig } from "@lt/shared/api";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../lib/app";
import { LtFunction, REPO_ROOT } from "../lib/lambda";

const OUT = path.join(REPO_ROOT, "dist", "manual");
const REGION = "us-east-1";
const ACCOUNT = "<<ACCOUNT_ID>>";
const SECRET_ENV: Record<string, string> = {
  DB_PASSWORD: "<<DB_PASSWORD>>",
  TURNSTILE_SECRET: "<<TURNSTILE_SECRET>>",
  GEMINI_API_KEY: "<<GEMINI_API_KEY>>",
};
// Non-secret placeholders that infra/manual.config.json may fill in.
const CONFIG_KEYS = [
  "ACCOUNT_ID", "DOMAIN", "DATA_BUCKET", "DB_HOST", "DB_PORT", "DB_NAME", "DB_USER",
  "PUBLIC_SUBNET_1", "PUBLIC_SUBNET_2", "PRIVATE_SUBNET_1", "PRIVATE_SUBNET_2", "K6_SG_ID",
  "LAMBDA_SG_ID", "USER_POOL_ID", "USER_POOL_ARN", "COGNITO_DOMAIN", "COGNITO_CLIENT_ID",
  "API_URL", "TURNSTILE_SITE_KEY",
];

// ---------------------------------------------------------------- synth
const cdkOut = fs.mkdtempSync(path.join(os.tmpdir(), "lt-manual-"));
const app = new App({ outdir: cdkOut, context: { "aws:cdk:enable-asset-metadata": true, "aws:cdk:enable-path-metadata": true } });
const s = buildApp(app);
app.synth();

type Tpl = { Resources: Record<string, any>; Outputs?: Record<string, any> };
interface Ctx { stack: string; tpl: Tpl }
const ctxs: Record<string, Ctx> = {};
for (const st of Object.values(s) as Stack[]) {
  ctxs[st.stackName] = {
    stack: st.stackName,
    tpl: JSON.parse(fs.readFileSync(path.join(cdkOut, `${st.artifactId}.template.json`), "utf8")),
  };
}

// ---------------------------------------------------------------- registry (logical id -> manual name)
type Entry =
  | { kind: "lambda"; name: string }
  | { kind: "sm"; name: string }
  | { kind: "cluster" | "taskdef" | "role" | "loggroup"; name: string }
  | { kind: "bucket" | "userpool" | "subnet" | "sg" | "db"; name: string };
const registry = new Map<string, Entry>();
const key = (stack: string, id: string) => `${stack}/${id}`;
function reg(c: { node: { defaultChild?: any } }, entry: Entry) {
  const el = c.node.defaultChild as CfnElement;
  const st = (el as any).stack as Stack;
  registry.set(key(st.stackName, st.getLogicalId(el)), entry);
}

const EXPECTED_LAMBDAS = ["lt-ai", "lt-api", "lt-approve-run", "lt-create-test", "lt-engine", "lt-migrate", "lt-pre-signup"];
const lambdas: { fn: LtFunction; name: string; stack: string; logicalId: string }[] = [];
for (const st of Object.values(s) as Stack[]) {
  for (const c of st.node.findAll()) {
    if (!(c instanceof LtFunction)) continue;
    const name = `lt-${path.basename(c.entry, ".ts")}`;
    const el = c.node.defaultChild as CfnElement;
    lambdas.push({ fn: c, name, stack: st.stackName, logicalId: st.getLogicalId(el) });
    reg(c, { kind: "lambda", name });
    reg(c.role!, { kind: "role", name: `${name}-role` });
  }
}
{
  const got = lambdas.map((l) => l.name).sort();
  if (JSON.stringify(got) !== JSON.stringify(EXPECTED_LAMBDAS)) throw new Error(`expected lambdas ${EXPECTED_LAMBDAS.join(", ")}; got ${got.join(", ")}`);
}
reg(s.engine.runStateMachine, { kind: "sm", name: "lt-run" });
reg(s.engine.runStateMachine.role, { kind: "role", name: "lt-run-role" });
reg(s.engine.planningStateMachine, { kind: "sm", name: "lt-planning" });
reg(s.engine.planningStateMachine.role, { kind: "role", name: "lt-planning-role" });
reg(s.engine.cluster, { kind: "cluster", name: "lt-k6" });
reg(s.engine.taskDefinition, { kind: "taskdef", name: "lt-k6-runner" });
reg(s.engine.taskDefinition.taskRole, { kind: "role", name: "lt-k6-task-role" });
reg(s.engine.taskDefinition.executionRole!, { kind: "role", name: "lt-k6-execution-role" });
reg(s.engine.node.findChild("K6Logs"), { kind: "loggroup", name: "/ecs/lt-k6-runner" });
reg(s.data.dataBucket, { kind: "bucket", name: "<<DATA_BUCKET>>" });
reg(s.data.db, { kind: "db", name: "<<DB_HOST>>" });
reg(s.auth.userPool, { kind: "userpool", name: "<<USER_POOL_ID>>" });
s.network.vpc.publicSubnets.forEach((n, i) => reg(n, { kind: "subnet", name: `<<PUBLIC_SUBNET_${i + 1}>>` }));
s.network.vpc.isolatedSubnets.forEach((n, i) => reg(n, { kind: "subnet", name: `<<PRIVATE_SUBNET_${i + 1}>>` }));
reg(s.network.k6Sg, { kind: "sg", name: "<<K6_SG_ID>>" });
reg(s.network.lambdaSg, { kind: "sg", name: "<<LAMBDA_SG_ID>>" });

// ---------------------------------------------------------------- intrinsic resolver
const exportsByName = new Map<string, { value: any; ctx: Ctx }>();
for (const c of Object.values(ctxs)) {
  for (const o of Object.values(c.tpl.Outputs ?? {}) as any[]) {
    if (o.Export?.Name) exportsByName.set(o.Export.Name, { value: o.Value, ctx: c });
  }
}

const sub = (tmpl: string, ctx: Ctx, vars: Record<string, any> = {}): string =>
  tmpl.replace(/\$\{([^}]+)\}/g, (_m, name: string) => {
    if (name in vars) return String(resolve(vars[name], ctx));
    if (name.includes(".")) {
      const [id, attr] = name.split(".");
      return String(getAtt(ctx, id, attr));
    }
    return String(ref(ctx, name));
  });

function ref(ctx: Ctx, id: string): string {
  switch (id) {
    case "AWS::Partition": return "aws";
    case "AWS::Region": return REGION;
    case "AWS::AccountId": return ACCOUNT;
    case "AWS::URLSuffix": return "amazonaws.com";
  }
  const e = registry.get(key(ctx.stack, id));
  if (!e) throw new Error(`unresolved Ref ${ctx.stack}/${id} (${ctx.tpl.Resources[id]?.Type})`);
  switch (e.kind) {
    case "lambda": return e.name;
    case "sm": return `arn:aws:states:${REGION}:${ACCOUNT}:stateMachine:${e.name}`;
    case "cluster": return e.name;
    case "taskdef": return `arn:aws:ecs:${REGION}:${ACCOUNT}:task-definition/${e.name}`;
    default: return e.name;
  }
}

function getAtt(ctx: Ctx, id: string, attr: string): string {
  const e = registry.get(key(ctx.stack, id));
  if (!e) throw new Error(`unresolved GetAtt ${ctx.stack}/${id}.${attr} (${ctx.tpl.Resources[id]?.Type})`);
  const a = `${e.kind}.${attr}`;
  switch (a) {
    case "lambda.Arn": return `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${e.name}`;
    case "sm.Arn": return ref(ctx, id);
    case "sm.Name": return e.name;
    case "cluster.Arn": return `arn:aws:ecs:${REGION}:${ACCOUNT}:cluster/${e.name}`;
    case "taskdef.TaskDefinitionArn": return ref(ctx, id);
    case "role.Arn": return `arn:aws:iam::${ACCOUNT}:role/${e.name}`;
    case "loggroup.Arn": return `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:${e.name}:*`;
    case "bucket.Arn": return `arn:aws:s3:::${e.name}`;
    case "bucket.DomainName": return `${e.name}.s3.amazonaws.com`;
    case "userpool.Arn": return "<<USER_POOL_ARN>>";
    case "db.Endpoint.Address": return "<<DB_HOST>>";
    case "db.Endpoint.Port": return "<<DB_PORT>>";
    case "sg.GroupId": return e.name;
  }
  throw new Error(`unresolved GetAtt ${ctx.stack}/${id}.${attr} (${a})`);
}

function resolve(v: any, ctx: Ctx): any {
  if (Array.isArray(v)) return v.map((x) => resolve(x, ctx));
  if (v === null || typeof v !== "object") return v;
  const keys = Object.keys(v);
  if (keys.length === 1) {
    const k = keys[0];
    const a = v[k];
    switch (k) {
      case "Ref": return ref(ctx, a);
      case "Fn::GetAtt": {
        const [id, attr] = Array.isArray(a) ? a : String(a).split(/\.(.*)/s);
        return getAtt(ctx, resolve(id, ctx), resolve(attr, ctx));
      }
      case "Fn::Join": return (resolve(a[1], ctx) as unknown[]).map(String).join(a[0]);
      case "Fn::Sub": return Array.isArray(a) ? sub(a[0], ctx, a[1]) : sub(a, ctx);
      case "Fn::ImportValue": {
        const name = resolve(a, ctx);
        const ex = exportsByName.get(name);
        if (!ex) throw new Error(`unknown export ${name}`);
        return resolve(ex.value, ex.ctx);
      }
      case "Fn::Select": return resolve(a[1], ctx)[Number(a[0])];
      case "Fn::Split": return String(resolve(a[1], ctx)).split(a[0]);
    }
    if (k.startsWith("Fn::") || k === "Ref") throw new Error(`unsupported intrinsic ${k}`);
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x, ctx)]));
}

function assertNoIntrinsics(what: string, v: unknown) {
  const text = JSON.stringify(v);
  if (/Fn::|"Ref"/.test(text)) throw new Error(`${what}: unresolved intrinsic survived`);
}

// ---------------------------------------------------------------- output helpers
let config: Record<string, string> = {};
const cfgPath = path.join(REPO_ROOT, "infra", "manual.config.json");
if (fs.existsSync(cfgPath)) config = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
// AWS Academy Learner Lab can't create IAM roles: everything runs as the pre-made LabRole, and
// iam/ is kept only as the least-privilege design (what each role would get outside the lab).
const learnerLab = String(config.LEARNER_LAB ?? "") === "true";
function substitute(text: string): string {
  for (const k of CONFIG_KEYS) {
    if (config[k]) text = text.replaceAll(`<<${k}>>`, config[k]);
  }
  // CORS origin is derived from the domain (default context bakes in example.com)
  return text;
}
const written: string[] = [];
function write(rel: string, text: string) {
  const f = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, substitute(text));
  written.push(rel);
}
const writeJson = (rel: string, v: unknown) => write(rel, JSON.stringify(v, null, 2) + "\n");

// Clear everything from earlier exports so stale zips (e.g. the old per-step functions) don't linger.
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// ---------------------------------------------------------------- 1. zips
for (const l of lambdas) {
  const tpl = ctxs[l.stack].tpl;
  const assetPath = tpl.Resources[l.logicalId].Metadata?.["aws:asset:path"];
  if (!assetPath) throw new Error(`no asset path for ${l.name}`);
  const dir = path.join(cdkOut, assetPath);
  const zip = path.join(OUT, "lambdas", `${l.name}.zip`);
  fs.mkdirSync(path.dirname(zip), { recursive: true });
  execFileSync("zip", ["-q", "-r", "-X", zip, "."], { cwd: dir });
  written.push(`lambdas/${l.name}.zip`);
}

// ---------------------------------------------------------------- 2. lambdas.md
const lines: string[] = [
  "# Lambda functions",
  "",
  "All: runtime `nodejs22.x`, architecture `arm64`, handler `index.handler` (zip root contains `index.js`).",
  learnerLab
    ? "Execution role: **LabRole** for every function (Learner Lab can't create roles). iam/<function>-role.json is the least-privilege policy the role would get outside the lab, for reference only."
    : "Create each role as `<function>-role` using iam/<function>-role.json (trust policy + managed policies + inline policy).",
  "Env vars marked (optional) can be omitted. `<<...>>` values are placeholders: see README.md.",
  "",
  "| function | zip | memory MB | timeout s | VPC | env |",
  "|---|---|---|---|---|---|",
];
// Machine-readable copy of the same settings, for infra/scripts/create-lambdas.py.
const specs: { name: string; memoryMb: number; timeoutSec: number; vpc: boolean; env: Record<string, string> }[] = [];
for (const l of lambdas.sort((a, b) => a.name.localeCompare(b.name))) {
  const c = ctxs[l.stack];
  const props = c.tpl.Resources[l.logicalId].Properties;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(props.Environment?.Variables ?? {})) {
    if (k in SECRET_ENV) env[k] = SECRET_ENV[k];
    else if (k === "DB_NAME") env[k] = "<<DB_NAME>>";
    else if (k === "DB_USER") env[k] = "<<DB_USER>>";
    else env[k] = String(resolve(v, c));
    env[k] = env[k].replaceAll("app.example.com", "app.<<DOMAIN>>");
  }
  const rows = Object.entries(env).map(([k, v]) => `\`${k}=${v}\``);
  if (l.name === "lt-ai") {
    rows.push("`GEMINI_API_KEY=<<GEMINI_API_KEY>>` (optional: without it the Gemini step fails; planning fails cleanly, the run report is skipped)");
    rows.push("`GEMINI_MODEL=<model>[,<model>...]` (optional: tried in order, moving on when one is out of quota or overloaded; unset uses gemini-3.5-flash-lite, gemini-3.1-flash-lite, gemini-3.8-flash)");
    rows.push("`GEMINI_PLANNER_MODEL=<model>[,<model>...]` (optional: the same, for writing plans only; unset uses GEMINI_MODEL, else gemini-3.8-flash, gemini-3.5-flash-lite, gemini-3.1-flash-lite)");
  }
  if (l.name === "lt-create-test") {
    rows.push("(`TURNSTILE_SECRET`: CDK default is Cloudflare's always-pass test secret `1x0000000000000000000000000000000AA`; use your real one)");
  }
  const vpc = props.VpcConfig ? "private subnets + lambda-sg" : "no VPC";
  lines.push(
    `| ${l.name} | lambdas/${l.name}.zip | ${props.MemorySize} | ${props.Timeout} | ${vpc} | ${rows.join("<br>")} |`,
  );
  if (props.Handler !== "index.handler") throw new Error(`${l.name}: handler ${props.Handler}`);
  specs.push({ name: l.name, memoryMb: props.MemorySize, timeoutSec: props.Timeout, vpc: Boolean(props.VpcConfig), env });
}
writeJson("lambdas.json", specs);
lines.push(
  "",
  "Notes:",
  "- `lt-migrate` is a CloudFormation custom-resource handler. To run it by hand, test-invoke it with `{\"RequestType\":\"Create\"}`; it applies pending DB migrations and returns the list.",
  "- Env vars on VPC functions include the DB settings; `NODE_EXTRA_CA_CERTS` makes the RDS CA bundle load.",
);
write("lambdas.md", lines.join("\n") + "\n");

// ---------------------------------------------------------------- 3. state machines
const taskDefLogicalId = s.engine.getLogicalId(s.engine.taskDefinition.node.defaultChild as CfnElement);
for (const [sm, file] of [
  [s.engine.runStateMachine, "run-pipeline.asl.json"],
  [s.engine.planningStateMachine, "planning-pipeline.asl.json"],
] as const) {
  const c = ctxs[sm.stack.stackName];
  const id = (sm.node.defaultChild as CfnElement).stack.getLogicalId(sm.node.defaultChild as CfnElement);
  const def = JSON.parse(resolve(c.tpl.Resources[id].Properties.DefinitionString, c));
  // CDK passes the family name; the manual build uses the family ARN (latest ACTIVE revision).
  for (const st of Object.values(def.States) as any[]) {
    const states = st.Type === "Map" ? Object.values(st.ItemProcessor.States) : [st];
    for (const x of states as any[]) {
      const p = x.Parameters;
      if (p?.TaskDefinition === "lt-k6-runner") p.TaskDefinition = ref(ctxs[s.engine.stackName], taskDefLogicalId);
    }
  }
  assertNoIntrinsics(file, def);
  writeJson(file, def);
}

// ---------------------------------------------------------------- 4. IAM
const roleEntries = [...registry.entries()].filter(([, e]) => e.kind === "role") as [string, Entry][];
for (const [k, e] of roleEntries) {
  const [stack, id] = [k.slice(0, k.indexOf("/")), k.slice(k.indexOf("/") + 1)];
  const c = ctxs[stack];
  const role = c.tpl.Resources[id];
  const statements: any[] = [];
  for (const [pid, p] of Object.entries(c.tpl.Resources) as [string, any][]) {
    if (p.Type !== "AWS::IAM::Policy") continue;
    const attached = (p.Properties.Roles as any[]).some((r) => r.Ref === id);
    if (!attached) continue;
    statements.push(...resolve(p.Properties.PolicyDocument.Statement, c));
    void pid;
  }
  let managed = resolve(role.Properties.ManagedPolicyArns ?? [], c);
  let inline: any = statements.length
    ? { policyName: `${e.name}-inline`, document: { Version: "2012-10-17", Statement: statements } }
    : null;
  let note: string | undefined;
  if (e.name === "lt-k6-execution-role") {
    // CDK's version pulls from its bootstrap ECR repo; by hand, use your own repo + the AWS managed policy.
    managed = ["arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"];
    inline = null;
    note = "Replaces CDK's inline ECR/logs statements (those targeted the CDK bootstrap repo). The managed policy covers ECR pull and awslogs for any repo and log group.";
  }
  const out = {
    roleName: e.name,
    ...(note && { note }),
    trustPolicy: resolve(role.Properties.AssumeRolePolicyDocument, c),
    managedPolicies: managed,
    inlinePolicy: inline,
  };
  assertNoIntrinsics(e.name, out);
  writeJson(`iam/${e.name}.json`, out);
}

// ---------------------------------------------------------------- 5. EventBridge
const ebRules: unknown[] = [];
for (const [rid, r] of Object.entries(ctxs[s.engine.stackName].tpl.Resources) as [string, any][]) {
  if (r.Type !== "AWS::Events::Rule") continue;
  const c = ctxs[s.engine.stackName];
  const pattern = resolve(r.Properties.EventPattern, c);
  const t = r.Properties.Targets[0];
  const fnName = String(resolve(t.Arn, c)).split(":function:")[1];
  const it = resolve(t.InputTransformer, c);
  const machine = pattern.detail.stateMachineArn[0].endsWith(":lt-run") ? "run" : "planning";
  ebRules.push({
    ruleName: `lt-${machine}-backstop`,
    description: `Backstop: marks the ${machine === "run" ? "run" : "test"} failed when an execution times out or is aborted`,
    eventPattern: pattern,
    target: {
      type: "Lambda function",
      functionName: fnName,
      retryAttempts: t.RetryPolicy?.MaximumRetryAttempts ?? 2,
      inputTransformer: { inputPathsMap: it.InputPathsMap, inputTemplate: it.InputTemplate },
    },
  });
  void rid;
}
if (ebRules.length !== 2) throw new Error(`expected 2 EventBridge rules, got ${ebRules.length}`);
writeJson("eventbridge-rules.json", ebRules);

// ---------------------------------------------------------------- 6. web config
const webConfig: WebRuntimeConfig = {
  apiUrl: "<<API_URL>>",
  // GOOGLE_ENABLED: "true" once the Google identity provider is on the user pool and the app client.
  auth: { domain: "<<COGNITO_DOMAIN>>", clientId: "<<COGNITO_CLIENT_ID>>", googleEnabled: String(config.GOOGLE_ENABLED ?? "") === "true" },
  turnstileSiteKey: "<<TURNSTILE_SITE_KEY>>",
};
writeJson("web-config.json", webConfig);

// ---------------------------------------------------------------- 7. README
write("README.md", `# Manual console build

Generated by \`pnpm --filter @lt/infra export:manual\` from the CDK app (default context). Re-run after changing infra/ or services/.
Placeholders look like \`<<NAME>>\`. Copy infra/manual.config.example.json to infra/manual.config.json, fill it in, and re-run to pre-fill the non-secret ones. Secrets always stay as placeholders.

## Naming (the files depend on it)
- Lambda: \`lt-<file>\` (lt-api, lt-engine, lt-ai, lt-create-test, lt-approve-run, lt-pre-signup, lt-migrate). Role: ${learnerLab ? "**LabRole**" : "\`lt-<file>-role\`"}.
- State machines \`lt-run\` and \`lt-planning\`, roles ${learnerLab ? "**LabRole**" : "\`lt-run-role\` and \`lt-planning-role\`"}.
- ECS cluster \`lt-k6\`, task definition family \`lt-k6-runner\`, container name **\`k6\`** (the state machine's containerOverrides name this container; a different name makes the override fail).
- ECS roles: ${learnerLab ? "**LabRole** for both the task role and the task execution role" : "\`lt-k6-execution-role\` (task execution) and \`lt-k6-task-role\` (no permissions; the runner uses presigned URLs)"}.

## Order
1. Network: VPC with 2 public + 2 private-isolated subnets, no NAT, S3 gateway endpoint on the private route tables; security groups lambda-sg, rds-sg, k6-sg (see infra/lib/network-stack.ts). Fill PUBLIC_SUBNET_*, PRIVATE_SUBNET_*, K6_SG_ID, LAMBDA_SG_ID.
2. RDS Postgres 17 (db.t4g.micro, private subnets, rds-sg). Fill DB_HOST, DB_PORT, DB_NAME, DB_USER; DB_PASSWORD only goes into the console.
3. S3 data bucket (private; lifecycle 30 days on runs/ and discovery/). Fill DATA_BUCKET.
4. Cognito user pool + app client + domain (infra/lib/auth-stack.ts). Fill USER_POOL_ID, USER_POOL_ARN, COGNITO_DOMAIN, COGNITO_CLIENT_ID.
5. IAM roles: ${learnerLab ? "skip: Learner Lab can't create roles, so pick **LabRole** wherever a role is asked for. iam/*.json documents the least-privilege design for the write-up." : "create every iam/*.json (trust policy, managed policies, inline policy). Lambda roles need the Lambda roles to exist before the state machines."}
6. Lambdas: lambdas.md has the settings and env per function; upload lambdas/<name>.zip. Create lt-migrate first and run it once (test event \`{"RequestType":"Create"}\`).
7. ECS: build and push the runner image (runner/Dockerfile, linux/arm64) to your own ECR repo; create cluster lt-k6 and task definition lt-k6-runner (Fargate, ARM64, 1 vCPU, 2 GB, container "k6", awslogs to log group \`/ecs/lt-k6-runner\`, create it first, 2-week retention). Put the image URI into the task definition.
8. State machines: create lt-run (run-pipeline.asl.json, timeout comes from the definition's TimeoutSeconds) and lt-planning (planning-pipeline.asl.json), type Standard, with ${learnerLab ? "LabRole" : "the matching roles"}.
9. API Gateway REST API (stage v1) with the routes in infra/lib/api-stack.ts and a Cognito authorizer; fill API_URL.
10. EventBridge: eventbridge-rules.json (two rules; target = Lambda, use the input transformer).
11. Website: build web/, upload web/dist plus web-config.json saved as \`config.json\` at the bucket root.

## Placeholders
${[...CONFIG_KEYS, "DB_PASSWORD", "TURNSTILE_SECRET", "GEMINI_API_KEY"].map((k) => `- \`<<${k}>>\`${k in SECRET_ENV ? " (secret, never substituted)" : ""}`).join("\n")}
`);

// ---------------------------------------------------------------- leftover check
const leftover = new Set<string>();
for (const rel of written) {
  if (rel.endsWith(".zip")) continue;
  for (const m of fs.readFileSync(path.join(OUT, rel), "utf8").matchAll(/<<([A-Z0-9_]+)>>/g)) leftover.add(m[1]);
}
console.log(`wrote ${written.length} files to ${OUT}`);
// The API Gateway import file needs the real user pool ARN, so it's only written once the config has one.
if (config.USER_POOL_ARN) {
  execFileSync("python3", [path.join(REPO_ROOT, "infra", "scripts", "make-openapi.py")], { stdio: "inherit" });
}
console.log(`placeholders still present: ${[...leftover].sort().join(", ") || "none"}`);
