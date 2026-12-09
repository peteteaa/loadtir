import type {
  CreateRunBody,
  CreateTargetBody,
  CreateTestBody,
  ListTargetsResponse,
  ListTestsResponse,
  RunDetailDto,
  RunResultsDto,
  RunSummaryDto,
  TargetDto,
  TestDetailDto,
  TestSummaryDto,
} from "@lt/shared/api";

/** One method per route in packages/shared/src/api.ts. Errors are thrown as ApiRequestError. */
export interface Api {
  listTargets(): Promise<ListTargetsResponse>;
  createTarget(body: CreateTargetBody): Promise<TargetDto>;
  getTarget(id: string): Promise<TargetDto>;
  deleteTarget(id: string): Promise<void>;
  deleteTest(id: string): Promise<void>;
  listTests(): Promise<ListTestsResponse>;
  createTest(body: CreateTestBody): Promise<TestSummaryDto>;
  getTest(id: string): Promise<TestDetailDto>;
  updatePlan(testId: string, plan: unknown): Promise<TestDetailDto>;
  createRun(testId: string, body?: CreateRunBody): Promise<RunSummaryDto>;
  getRun(id: string): Promise<RunDetailDto>;
  getRunResults(id: string): Promise<RunResultsDto>;
}
