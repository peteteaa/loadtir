import { describe, expect, it } from "vitest";
import { dbConfigFromEnv } from "./pool";

const env = {
  DB_HOST: " loadtester-db.example.us-east-1.rds.amazonaws.com ",
  DB_PORT: " 5432\n",
  DB_NAME: "postgres ",
  DB_USER: "\tlt_admin",
  DB_PASSWORD: " pass word ",
};

describe("dbConfigFromEnv", () => {
  it("trims hand-typed values but leaves the password exactly as given", () => {
    expect(dbConfigFromEnv(env)).toMatchObject({
      host: "loadtester-db.example.us-east-1.rds.amazonaws.com",
      port: 5432,
      database: "postgres",
      user: "lt_admin",
      password: " pass word ",
      ssl: { rejectUnauthorized: true },
    });
  });

  it("rejects missing, blank and invalid values", () => {
    expect(() => dbConfigFromEnv({ ...env, DB_HOST: "   " })).toThrow(/DB_HOST/);
    expect(() => dbConfigFromEnv({ ...env, DB_PORT: "54x" })).toThrow(/DB_PORT/);
    expect(dbConfigFromEnv({ ...env, DB_PORT: undefined }).port).toBe(5432);
  });
});
