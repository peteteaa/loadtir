#!/usr/bin/env python3
"""
Write dist/manual/api-openapi.json: the whole REST API (routes, Lambda proxy integrations,
Cognito authorizer, CORS preflight, CORS on gateway errors) as one file that API Gateway's
"Import API" turns into the same API the CDK Api stack defines (infra/lib/api-stack.ts).

    python3 infra/scripts/make-openapi.py

Reads ACCOUNT_ID and USER_POOL_ARN from infra/manual.config.json. Importing doesn't grant
API Gateway permission to call the Lambdas; see the README step after the import.
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
cfg = json.loads((ROOT / "infra" / "manual.config.json").read_text())
for k in ["ACCOUNT_ID", "USER_POOL_ARN"]:
    if not cfg.get(k):
        sys.exit(f"infra/manual.config.json needs {k}")
ACCOUNT, REGION = cfg["ACCOUNT_ID"], "us-east-1"

# path → {method: function}. Matches the route table in packages/shared/src/api.ts.
ROUTES = {
    "/targets": {"get": "lt-api", "post": "lt-api"},
    "/targets/{id}": {"get": "lt-api", "delete": "lt-api"},
    "/tests": {"get": "lt-api", "post": "lt-create-test"},
    "/tests/{id}": {"get": "lt-api", "delete": "lt-api"},
    "/tests/{id}/plan": {"put": "lt-api"},
    "/tests/{id}/runs": {"post": "lt-approve-run"},
    "/runs/{id}": {"get": "lt-api"},
    "/runs/{id}/results": {"get": "lt-api"},
}

# Preflight answers with "*": no cookies are involved (the ID token travels in the Authorization
# header), and the real responses still echo only the origins in each Lambda's CORS_ORIGINS.
CORS = {
    "Access-Control-Allow-Origin": "'*'",
    "Access-Control-Allow-Methods": "'GET,POST,PUT,DELETE,OPTIONS'",
    "Access-Control-Allow-Headers": "'Authorization,Content-Type'",
    "Access-Control-Max-Age": "'3600'",
}


def lambda_uri(fn: str) -> str:
    fn_arn = f"arn:aws:lambda:{REGION}:{ACCOUNT}:function:{fn}"
    return f"arn:aws:apigateway:{REGION}:lambda:path/2015-03-31/functions/{fn_arn}/invocations"


def path_params(path: str) -> list:
    return [{"name": "id", "in": "path", "required": True, "schema": {"type": "string"}}] if "{id}" in path else []


paths = {}
for path, methods in ROUTES.items():
    item = {}
    for method, fn in methods.items():
        item[method] = {
            "parameters": path_params(path),
            "security": [{"cognito": []}],
            "responses": {"200": {"description": "Lambda proxy response"}},
            "x-amazon-apigateway-integration": {
                "type": "aws_proxy",
                "httpMethod": "POST",  # Lambda is always invoked with POST
                "uri": lambda_uri(fn),
                "passthroughBehavior": "when_no_match",
            },
        }
    item["options"] = {
        "parameters": path_params(path),
        "responses": {
            "200": {
                "description": "CORS preflight",
                "headers": {h: {"schema": {"type": "string"}} for h in CORS},
            }
        },
        "x-amazon-apigateway-integration": {
            "type": "mock",
            "requestTemplates": {"application/json": '{"statusCode": 200}'},
            "passthroughBehavior": "when_no_match",
            "responses": {
                "default": {
                    "statusCode": "200",
                    "responseParameters": {f"method.response.header.{h}": v for h, v in CORS.items()},
                }
            },
        },
    }
    paths[path] = item

# Authorizer rejections (401/403) and throttling (429) come from API Gateway itself, not the
# Lambdas; without these headers the browser hides the error from the SPA.
gateway_cors = {f"gatewayresponse.header.{h}": v for h, v in CORS.items() if h != "Access-Control-Max-Age"}

doc = {
    "openapi": "3.0.1",
    "info": {"title": "lt-api", "version": "1.0", "description": "LoadTester REST API (imported)"},
    "paths": paths,
    "components": {
        "securitySchemes": {
            "cognito": {
                "type": "apiKey",
                "name": "Authorization",
                "in": "header",
                "x-amazon-apigateway-authtype": "cognito_user_pools",
                "x-amazon-apigateway-authorizer": {
                    "type": "cognito_user_pools",
                    "providerARNs": [cfg["USER_POOL_ARN"]],
                },
            }
        }
    },
    "x-amazon-apigateway-gateway-responses": {
        "DEFAULT_4XX": {"responseParameters": gateway_cors},
        "DEFAULT_5XX": {"responseParameters": gateway_cors},
    },
}

out = ROOT / "dist" / "manual" / "api-openapi.json"
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps(doc, indent=2) + "\n")
n = sum(len(m) for m in ROUTES.values())
print(f"wrote {out.relative_to(ROOT)}: {len(ROUTES)} paths, {n} methods + {len(ROUTES)} CORS preflights")
