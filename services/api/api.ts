import type { APIGatewayProxyEvent } from "aws-lambda";
import type { ApiDataInvoke } from "@lt/shared/contracts";
import { handler as targets } from "./targets";
import { handler as tests } from "./tests";
import { handler as runs } from "./runs";
import { handler as testsInsert } from "./tests-insert";
import { handler as runsCreate } from "./runs-create";

type Fn = (arg: any) => Promise<unknown>;
export interface ApiHandlers {
  targets: Fn;
  tests: Fn;
  runs: Fn;
  testsInsert: Fn;
  runsCreate: Fn;
}

const ROUTES: Record<string, keyof ApiHandlers> = {
  "/targets": "targets",
  "/targets/{id}": "targets",
  "/tests": "tests",
  "/tests/{id}": "tests",
  "/tests/{id}/plan": "tests",
  "/tests/{id}/runs": "tests", // approve-run owns POST; tests answers its normal 404
  "/runs/{id}": "runs",
  "/runs/{id}/results": "runs",
};

/** One Lambda for the API: HTTP proxy events by resource, plus direct data invokes by `action`. */
export function makeHandler(h: ApiHandlers) {
  return async (event: APIGatewayProxyEvent | ApiDataInvoke): Promise<unknown> => {
    const e = event as any;
    if (typeof e?.httpMethod === "string") {
      // POST /tests and POST /tests/{id}/runs live in create-test / approve-run; tests answers 404 if they land here.
      const target = ROUTES[e.resource];
      if (!target) throw new Error("lt-api: unrecognized event");
      return h[target](event);
    }
    if (e?.action === "tests-insert") return h.testsInsert(e.request);
    if (e?.action === "runs-create") return h.runsCreate(e.request);
    throw new Error("lt-api: unrecognized event");
  };
}

export const handler = makeHandler({ targets, tests, runs, testsInsert, runsCreate });
