#!/usr/bin/env python3
"""
Create or update the LoadTester Lambdas from the console kit (dist/manual/), for a hand-built
account such as an AWS Academy Learner Lab.

    python3 infra/scripts/create-lambdas.py              # every function except lt-migrate
    python3 infra/scripts/create-lambdas.py lt-api       # just these
    python3 infra/scripts/create-lambdas.py --dry-run    # show the plan; no AWS calls

Settings come from dist/manual/lambdas.json (written by `pnpm --filter @lt/infra export:manual`)
and infra/manual.config.json (your IDs; gitignored). The DB settings, password included, are
copied from the existing lt-migrate function, which is known to work, so nothing secret is
typed or printed. Re-running is safe: existing functions get the new code and settings, and
keep values you set by hand (GEMINI_API_KEY, GEMINI_MODEL, a real TURNSTILE_SECRET,
the DISCOVERY_* "off" switches).
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
KIT = ROOT / "dist" / "manual"
CONFIG = ROOT / "infra" / "manual.config.json"
REGION = "us-east-1"
DB_KEYS = ["DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD", "NODE_EXTRA_CA_CERTS"]
KEEP_IF_SET = ["GEMINI_API_KEY", "GEMINI_MODEL", "TURNSTILE_SECRET", "DISCOVERY_SITE", "DISCOVERY_APIS_GURU", "DISCOVERY_SEARCH"]
TURNSTILE_TEST_SECRET = "1x0000000000000000000000000000000AA"  # Cloudflare's always-pass test key

args = [a for a in sys.argv[1:] if not a.startswith("--")]
dry_run = "--dry-run" in sys.argv


def die(msg: str) -> None:
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(1)


def aws(*cmd: str, check: bool = True) -> subprocess.CompletedProcess:
    r = subprocess.run(["aws", *cmd, "--region", REGION, "--output", "json"],
                       capture_output=True, text=True, env={**os.environ, "AWS_PAGER": ""})
    if check and r.returncode != 0:
        die(f"aws {cmd[0]} {cmd[1]} failed: {r.stderr.strip()}")
    return r


if not (KIT / "lambdas.json").exists():
    die("dist/manual/lambdas.json is missing: run `pnpm --filter @lt/infra export:manual` first")
if not CONFIG.exists():
    die("infra/manual.config.json is missing")
specs = json.loads((KIT / "lambdas.json").read_text())
cfg = json.loads(CONFIG.read_text())
for k in ["ACCOUNT_ID", "PRIVATE_SUBNET_1", "PRIVATE_SUBNET_2", "LAMBDA_SG_ID"]:
    if not cfg.get(k):
        die(f"infra/manual.config.json needs {k}")

wanted = args or [s["name"] for s in specs if s["name"] != "lt-migrate"]
unknown = set(wanted) - {s["name"] for s in specs}
if unknown:
    die(f"unknown function(s): {', '.join(sorted(unknown))}")

learner_lab = str(cfg.get("LEARNER_LAB", "")).lower() == "true"
account = cfg["ACCOUNT_ID"]


def role_for(name: str) -> str:
    return f"arn:aws:iam::{account}:role/" + ("LabRole" if learner_lab else f"{name}-role")


# DB settings from lt-migrate (only needed if some wanted function is in the VPC).
db_env: dict = {}
if any(s["vpc"] for s in specs if s["name"] in wanted) and not dry_run:
    r = aws("lambda", "get-function-configuration", "--function-name", "lt-migrate", check=False)
    if r.returncode != 0:
        err = r.stderr.strip()
        if "ExpiredToken" in err or "InvalidClientTokenId" in err:
            die("your AWS credentials expired: start the lab, copy AWS Details → AWS CLI into ~/.aws/credentials, and re-run")
        die(f"couldn't read lt-migrate (create it and run its test first): {err}")
    live = json.loads(r.stdout).get("Environment", {}).get("Variables", {})
    missing = [k for k in DB_KEYS if not live.get(k, "").strip()]
    if missing:
        die(f"lt-migrate is missing {', '.join(missing)}")
    db_env = {k: (live[k] if k == "DB_PASSWORD" else live[k].strip()) for k in DB_KEYS}


def build_env(spec: dict, existing: dict) -> dict:
    env = {}
    for k, v in spec["env"].items():
        if k in DB_KEYS:
            v = db_env.get(k, f"<from lt-migrate>")
        elif k == "CORS_ORIGINS":
            v = ",".join(o for o in v.split(",") if "<<" not in o)  # drop app.<<DOMAIN>> until there is one
        elif k == "TURNSTILE_SECRET":
            v = TURNSTILE_TEST_SECRET
        env[k] = v
    # Values set by hand in the console win over the defaults on a re-run.
    for k in KEEP_IF_SET:
        if not existing.get(k, "").strip():
            continue
        if k == "TURNSTILE_SECRET":
            if k in env and existing[k] != TURNSTILE_TEST_SECRET:
                env[k] = existing[k]
        else:  # GEMINI_*, DISCOVERY_*: not in the kit (optional), so keep whatever was set
            env[k] = existing[k]
    leftover = [k for k, v in env.items() if "<<" in v]
    if leftover:
        die(f"{spec['name']}: unfilled placeholders in {', '.join(leftover)}")
    return env


def vpc_config(spec: dict) -> str:
    if not spec["vpc"]:
        return json.dumps({"SubnetIds": [], "SecurityGroupIds": []})
    return json.dumps({"SubnetIds": [cfg["PRIVATE_SUBNET_1"], cfg["PRIVATE_SUBNET_2"]],
                       "SecurityGroupIds": [cfg["LAMBDA_SG_ID"]]})


tmpdir = tempfile.mkdtemp(prefix="lt-lambdas-")
os.chmod(tmpdir, 0o700)
try:
    for spec in [s for s in specs if s["name"] in wanted]:
        name = spec["name"]
        zip_path = KIT / "lambdas" / f"{name}.zip"
        if not zip_path.exists():
            die(f"{zip_path} is missing")
        where = "VPC" if spec["vpc"] else "no VPC"
        summary = f"{where}, {spec['memoryMb']} MB, {spec['timeoutSec']} s"

        if dry_run:
            print(f"{name}: would create or update ({summary}); role {role_for(name).split('/')[-1]}")
            for k, v in build_env(spec, {}).items():
                print(f"    {k} = {'<hidden>' if k in ('DB_PASSWORD', 'GEMINI_API_KEY') else v}")
            continue

        r = aws("lambda", "get-function-configuration", "--function-name", name, check=False)
        exists = r.returncode == 0
        existing = json.loads(r.stdout).get("Environment", {}).get("Variables", {}) if exists else {}
        env_file = Path(tmpdir) / f"{name}.env.json"
        env_file.write_text(json.dumps({"Variables": build_env(spec, existing)}))
        os.chmod(env_file, 0o600)
        common = ["--role", role_for(name), "--handler", "index.handler", "--runtime", "nodejs22.x",
                  "--memory-size", str(spec["memoryMb"]), "--timeout", str(spec["timeoutSec"]),
                  "--environment", f"file://{env_file}", "--vpc-config", vpc_config(spec)]

        if exists:
            print(f"{name}: updating code…", flush=True)
            aws("lambda", "update-function-code", "--function-name", name,
                "--zip-file", f"fileb://{zip_path}", "--architectures", "arm64")
            aws("lambda", "wait", "function-updated-v2", "--function-name", name)
            aws("lambda", "update-function-configuration", "--function-name", name, *common)
            aws("lambda", "wait", "function-updated-v2", "--function-name", name)
            print(f"{name}: updated ({summary})")
        else:
            print(f"{name}: creating…", flush=True)
            aws("lambda", "create-function", "--function-name", name, "--package-type", "Zip",
                "--architectures", "arm64", "--zip-file", f"fileb://{zip_path}", *common)
            aws("lambda", "wait", "function-active-v2", "--function-name", name)
            print(f"{name}: created ({summary})")
        env_file.unlink()
finally:
    for f in Path(tmpdir).glob("*"):
        f.unlink()
    os.rmdir(tmpdir)

if not dry_run:
    print("done. Nothing secret was printed; the DB password was copied from lt-migrate.")
