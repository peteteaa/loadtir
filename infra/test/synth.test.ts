import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../lib/app";

type Stacks = ReturnType<typeof buildApp>;
interface Synth {
  stacks: Stacks;
  t: Record<keyof Stacks, Template>;
}

function synth(context: Record<string, string>): Synth {
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "lt-synth-"));
  const app = new App({ outdir, context });
  const stacks = buildApp(app);
  const t = Object.fromEntries(
    Object.entries(stacks).map(([k, s]) => [k, Template.fromStack(s)]),
  ) as Synth["t"];
  return { stacks, t };
}

const CUSTOM = {
  domain: "loadtest.dev",
  googleClientId: "gid.apps.googleusercontent.com",
  googleClientSecretName: "lt/google",
  geminiSecretName: "lt/gemini",
  turnstileSecretName: "lt/turnstile",
};

const IN_VPC = ["ApiFn", "EngineFn", "MigrateFn"];
const NO_VPC = ["CreateTestFn", "ApproveRunFn", "AiFn", "PreSignUpFn"];

function fnByPrefix(t: Template, prefix: string): any {
  const all = t.findResources("AWS::Lambda::Function");
  const hits = Object.entries(all).filter(([id]) => id.startsWith(prefix) && /^[A-F0-9]{8}$/.test(id.slice(prefix.length)));
  expect(hits.length, `function ${prefix}`).toBe(1);
  return hits[0][1];
}
function find(s: Synth, prefix: string) {
  for (const t of Object.values(s.t)) {
    const all = t.findResources("AWS::Lambda::Function");
    if (Object.keys(all).some((id) => id.startsWith(prefix) && /^[A-F0-9]{8}$/.test(id.slice(prefix.length)))) {
      return fnByPrefix(t, prefix);
    }
  }
  throw new Error(`no function ${prefix}`);
}
const json = (x: unknown) => JSON.stringify(x);

describe("default context", () => {
  let s: Synth;
  beforeAll(() => {
    s = synth({});
  }, 600_000);

  it("has no NAT gateway", () => {
    s.t.network.resourceCountIs("AWS::EC2::NatGateway", 0);
  });

  it("VPC config only on data functions", () => {
    for (const f of IN_VPC) expect(find(s, f).Properties.VpcConfig, f).toBeDefined();
    for (const f of NO_VPC) expect(find(s, f).Properties.VpcConfig, f).toBeUndefined();
  });

  it("exactly 7 app functions", () => {
    const names = new Set<string>();
    for (const t of Object.values(s.t)) {
      for (const [id, f] of Object.entries(t.findResources("AWS::Lambda::Function")) as [string, any][]) {
        if (f.Properties.Runtime && json(f.Properties.Code ?? {}).includes("S3Key") && /^[A-Za-z]+Fn[A-F0-9]{8}$/.test(id)) {
          names.add(id.replace(/[A-F0-9]{8}$/, ""));
        }
      }
    }
    expect([...names].sort()).toEqual([...IN_VPC, ...NO_VPC].sort());
    expect(names.size).toBe(7);
  });

  it("k6 task definition", () => {
    s.t.engine.hasResourceProperties("AWS::ECS::TaskDefinition", {
      Cpu: "1024",
      Memory: "2048",
      RuntimePlatform: { CpuArchitecture: "ARM64", OperatingSystemFamily: "LINUX" },
    });
    const taskRoleId = Object.keys(s.t.engine.findResources("AWS::IAM::Role")).find((id) => id.startsWith("K6TaskTaskRole"))!;
    expect(taskRoleId).toBeDefined();
    const pols = { ...s.t.engine.findResources("AWS::IAM::Policy"), ...s.t.engine.findResources("AWS::IAM::ManagedPolicy") };
    for (const p of Object.values(pols) as any[]) {
      expect(json(p.Properties.Roles ?? []), "task role policy").not.toContain(taskRoleId);
    }
    expect(json(s.t.engine.findResources("AWS::IAM::Role")[taskRoleId].Properties.ManagedPolicyArns ?? [])).toBe("[]");
  });

  it("run state machine", () => {
    const sms = Object.values(s.t.engine.findResources("AWS::StepFunctions::StateMachine")) as any[];
    const run = sms.find((m) => json(m.Properties.DefinitionString).includes("ecs:runTask.sync"))!;
    const def = json(run.Properties.DefinitionString);
    expect(def).toContain("TimeoutSecondsPath");
    expect(def).toContain("MaxConcurrency\\\":4");
    expect(def).toContain("Cleanup");
    expect(def).toContain("\\\"step\\\":\\\"render-script\\\"");
    expect(def).toContain("RunFailed");
    expect(def).toContain("ECS.AmazonECSException");
    expect(def).toContain("NoReport");
    expect(def).toContain("LlmError"); // Reporter retries Gemini failures
    expect(run.Properties.DefinitionString).toBeDefined();
    const plan = sms.find((m) => m !== run && json(m.Properties.DefinitionString).includes("LlmError"))!;
    expect(plan).toBeDefined();
    expect(json(plan.Properties.DefinitionString)).toContain("MarkPlanFailed");
  });

  it("EventBridge backstops cover TIMED_OUT for both machines", () => {
    const rules = Object.values(s.t.engine.findResources("AWS::Events::Rule")) as any[];
    const sm = rules.filter((r) => r.Properties.EventPattern?.detail?.status?.includes("TIMED_OUT"));
    expect(sm.length).toBe(2);
    expect(new Set(sm.map((r) => json(r.Properties.EventPattern.detail.stateMachineArn))).size).toBe(2);
    const targetInputs = rules.map((r) => json(r.Properties.Targets[0].InputTransformer));
    expect(targetInputs.some((x) => x.includes('\\"step\\":\\"cleanup\\"'))).toBe(true);
    expect(targetInputs.some((x) => x.includes('\\"step\\":\\"mark-plan-failed\\"'))).toBe(true);
  });

  it("API methods: Cognito except OPTIONS", () => {
    const methods = Object.values(s.t.api.findResources("AWS::ApiGateway::Method")) as any[];
    const options = methods.filter((m) => m.Properties.HttpMethod === "OPTIONS");
    const others = methods.filter((m) => m.Properties.HttpMethod !== "OPTIONS");
    expect(options.length).toBeGreaterThan(0);
    expect(others.length).toBe(12);
    for (const m of options) expect(m.Properties.AuthorizationType).toBe("NONE");
    for (const m of others) {
      expect(m.Properties.AuthorizationType).toBe("COGNITO_USER_POOLS");
      expect(m.Properties.AuthorizerId).toBeDefined();
    }
    s.t.api.hasResourceProperties("AWS::ApiGateway::GatewayResponse", {
      ResponseType: "DEFAULT_4XX",
      ResponseParameters: { "gatewayresponse.header.Access-Control-Allow-Origin": "'*'" },
    });
  });

  it("no wildcard IAM actions; S3 scoped per function", () => {
    for (const t of Object.values(s.t)) {
      for (const p of Object.values(t.findResources("AWS::IAM::Policy")) as any[]) {
        for (const st of p.Properties.PolicyDocument.Statement) {
          const actions = ([] as string[]).concat(st.Action);
          expect(actions, json(st)).not.toContain("*");
        }
      }
    }
    const s3Of = (prefix: string, other: string) => {
      const pols = Object.entries(s.t.engine.findResources("AWS::IAM::Policy")).filter(([id]) => id.startsWith(prefix)) as any[];
      expect(pols.length).toBe(1);
      const st3 = pols[0][1].Properties.PolicyDocument.Statement.filter((st: any) => json(st.Action).includes("s3:"));
      expect(st3.length).toBeGreaterThan(0);
      return { st3, other };
    };
    const lastSegment = (r: any): string[] => ([] as any[]).concat(r).map((x) => {
      const parts = x["Fn::Join"]?.[1] ?? [x];
      const last = parts[parts.length - 1];
      return typeof last === "string" ? last : "";
    });
    for (const { st3 } of [s3Of("EngineFnServiceRole", "discovery")]) {
      for (const st of st3) {
        for (const r of lastSegment(st.Resource).filter((x) => x !== "")) expect(r.endsWith("runs/*"), r).toBe(true);
        expect(json(st.Resource)).not.toContain("discovery");
      }
    }
    for (const { st3 } of [s3Of("AiFnServiceRole", "runs")]) {
      for (const st of st3) {
        for (const r of lastSegment(st.Resource).filter((x) => x !== "")) expect(r.endsWith("discovery/*"), r).toBe(true);
        expect(json(st.Resource)).not.toContain("runs/");
      }
    }
  });

  it("web bucket restricted to Cloudflare IPs", () => {
    expect(json(s.t.web.toJSON())).toContain("aws:SourceIp");
    s.t.web.hasResourceProperties("AWS::S3::Bucket", {
      WebsiteConfiguration: { IndexDocument: "index.html", ErrorDocument: "index.html" },
    });
  });

  it("optional pieces are absent", () => {
    s.t.api.resourceCountIs("AWS::CertificateManager::Certificate", 0);
    s.t.api.resourceCountIs("AWS::ApiGateway::DomainName", 0);
    s.t.auth.resourceCountIs("AWS::Cognito::UserPoolIdentityProvider", 0);
    expect(json(find(s, "AiFn").Properties.Environment)).not.toContain("GEMINI_API_KEY");
    expect(find(s, "CreateTestFn").Properties.Environment.Variables.TURNSTILE_SECRET).toBe("1x0000000000000000000000000000000AA");
  });
});

describe("custom context", () => {
  let s: Synth;
  beforeAll(() => {
    s = synth(CUSTOM);
  }, 600_000);

  it("custom domain, certificate, Google IdP, secrets", () => {
    s.t.api.resourceCountIs("AWS::CertificateManager::Certificate", 1);
    s.t.api.hasResourceProperties("AWS::CertificateManager::Certificate", {
      DomainName: "api.loadtest.dev",
      ValidationMethod: "DNS",
    });
    s.t.api.resourceCountIs("AWS::ApiGateway::DomainName", 1);
    s.t.auth.resourceCountIs("AWS::Cognito::UserPoolIdentityProvider", 1);
    s.t.web.hasResourceProperties("AWS::S3::Bucket", { BucketName: "app.loadtest.dev" });
    expect(json(find(s, "AiFn").Properties.Environment)).toContain("GEMINI_API_KEY");
    expect(json(find(s, "CreateTestFn").Properties.Environment)).toContain("resolve:secretsmanager:lt/turnstile");
    expect(s.stacks.api.apiUrl).toBe("https://api.loadtest.dev");
  });
});
