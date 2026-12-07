import { describe, expect, it } from "vitest";
import { BUCKET_COUNT } from "@lt/shared/histogram";
import { parseShardSummary } from "./merge";

const ids = new Set(["a"]);
const summary = (step: Record<string, unknown>) => ({
  version: 1,
  shard: 0,
  testRunDurationMs: 1000,
  steps: { a: { errors: 3, buckets: new Array(BUCKET_COUNT).fill(0), ...step } },
  k6: { iterations: 0, droppedIterations: 0, vusMax: 1 },
});

describe("parseShardSummary errorReasons", () => {
  it("accepts a summary without errorReasons", () => expect(parseShardSummary(summary({}), 0, ids)).not.toBeNull());
  it("accepts valid reasons", () => {
    expect(parseShardSummary(summary({ errorReasons: { http_401: 2, timeout: 1 } }), 0, ids)).not.toBeNull();
  });
  it("rejects unknown keys, non-integer or negative values, and non-objects", () => {
    expect(parseShardSummary(summary({ errorReasons: { bogus: 1 } }), 0, ids)).toBeNull();
    expect(parseShardSummary(summary({ errorReasons: { http_401: 1.5 } }), 0, ids)).toBeNull();
    expect(parseShardSummary(summary({ errorReasons: { http_401: -1 } }), 0, ids)).toBeNull();
    expect(parseShardSummary(summary({ errorReasons: [1] }), 0, ids)).toBeNull();
    expect(parseShardSummary(summary({ errorReasons: null }), 0, ids)).toBeNull();
  });
});
