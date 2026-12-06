import type { CloudFormationCustomResourceEvent } from "aws-lambda";
import { getPool } from "@lt/shared/db";
import { migrate } from "@lt/shared/db/migrations";

const PHYSICAL_ID = "lt-db-migrations";

/**
 * onEvent handler for the CDK Provider framework, which handles the CloudFormation response
 * from outside the VPC. Delete is a no-op: dropping the stack drops the database.
 */
export async function handler(event: CloudFormationCustomResourceEvent) {
  if (event.RequestType === "Delete") return { PhysicalResourceId: event.PhysicalResourceId };
  const applied = await migrate(getPool());
  console.log(JSON.stringify({ msg: "migrations done", applied }));
  return { PhysicalResourceId: PHYSICAL_ID, Data: { Applied: applied.join(",") || "none" } };
}
