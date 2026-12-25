import { describe, expect, it } from "vitest";
import { splitSql, stripSqlComments } from "../../src/sql.js";

describe("splitSql", () => {
  it("splits simple statements on ;", () => {
    expect(splitSql("SELECT 1; SELECT 2;")).toEqual(["SELECT 1;", "SELECT 2;"]);
  });

  it("ignores ; inside -- line comments", () => {
    const s = `
      -- foo; bar
      CREATE INDEX IF NOT EXISTS x ON y (z);
    `;
    const parts = splitSql(s);
    expect(parts.length).toBe(1);
    expect(parts[0]).toMatch(/CREATE INDEX/);
  });

  it("ignores ; inside /* block comments */", () => {
    const s = `/* one; two; three */ SELECT 1;`;
    expect(splitSql(s)).toEqual(["/* one; two; three */ SELECT 1;"]);
  });

  it("ignores ; inside single-quoted strings", () => {
    const s = `INSERT INTO t (msg) VALUES ('a; b'); SELECT 1;`;
    expect(splitSql(s)).toEqual([
      "INSERT INTO t (msg) VALUES ('a; b');",
      "SELECT 1;",
    ]);
  });

  it("handles doubled-quote escape inside strings", () => {
    const s = `INSERT INTO t VALUES ('it''s ok'); SELECT 1;`;
    expect(splitSql(s)).toEqual(["INSERT INTO t VALUES ('it''s ok');", "SELECT 1;"]);
  });

  it("respects dollar-quoted blocks", () => {
    const s = `DO $$ BEGIN RAISE NOTICE 'a; b'; END $$; SELECT 1;`;
    const parts = splitSql(s);
    expect(parts.length).toBe(2);
    expect(parts[0]).toMatch(/DO \$\$/);
    expect(parts[1]).toBe("SELECT 1;");
  });

  it("handles tagged dollar-quotes", () => {
    const s = `DO $body$ SELECT 'a; b'; $body$; SELECT 1;`;
    const parts = splitSql(s);
    expect(parts.length).toBe(2);
  });

  it("collapses trailing whitespace / blank output", () => {
    expect(splitSql("   ")).toEqual([]);
    expect(splitSql(";;;")).toEqual([";", ";", ";"]);
  });
});

describe("stripSqlComments", () => {
  it("drops -- and /* */ comments with ';' in them", () => {
    expect(stripSqlComments("-- a; b\nSELECT 1 /* c; d */ ;")).toBe("SELECT 1   ;");
  });
  it("keeps strings and dollar blocks that look like comments", () => {
    const sql = "SELECT '-- not; a comment', $$ /* keep; */ $$, 'it''s'";
    expect(stripSqlComments(sql)).toBe(sql);
  });
  it("the #3056 migration header leaves only the statement", () => {
    const sql = "-- Mapping by code (codes and ids stay; the seed only gives these a new parent):\n--   22 -> 3\n\nWITH map AS (SELECT 1) UPDATE t SET a = 1 WHERE b ~ '^[0-9]+$';";
    expect(stripSqlComments(sql)).toBe("WITH map AS (SELECT 1) UPDATE t SET a = 1 WHERE b ~ '^[0-9]+$';");
  });
});

