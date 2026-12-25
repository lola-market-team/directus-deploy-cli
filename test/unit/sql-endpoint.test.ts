import { describe, expect, it, vi } from "vitest";
import { execSql, foldRawQueryPieces } from "../../src/sql-endpoint.js";
import type { DirectusClient } from "../../src/types.js";

function client(postRaw: DirectusClient["postRaw"]): DirectusClient {
  return { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), postRaw } as unknown as DirectusClient;
}
function httpErr(status: number, body: string) {
  const e = new Error(`${status} https://x/sql-runner/execute :: ${body}`) as Error & { status: number; body: string };
  e.status = status;
  e.body = body;
  return e;
}

describe("execSql", () => {
  it("without a token uses raw-query unchanged", async () => {
    const postRaw = vi.fn(async () => ({ success: true, results: [{ success: true, data: [{ a: 1 }] }] }));
    const r = await execSql(client(postRaw), "SELECT 1");
    expect(postRaw).toHaveBeenCalledWith("/raw-query/execute", { query: "SELECT 1" });
    expect(r.results?.[0]?.data).toEqual([{ a: 1 }]);
  });

  it("with a token uses sql-runner and maps rows into raw-query's shape", async () => {
    const postRaw = vi.fn(async () => ({ success: true, rows: [{ n: 2 }], rowCount: 1 }));
    const r = await execSql(client(postRaw), "SELECT 2", "tok");
    expect(postRaw).toHaveBeenCalledWith("/sql-runner/execute", { sql: "SELECT 2" }, { "x-sql-runner-token": "tok" });
    expect(r).toEqual({ success: true, results: [{ success: true, data: [{ n: 2 }], query: "SELECT 2" }] });
  });

  it("maps a rolled-back SQL error (HTTP 400) to a per-statement failure", async () => {
    const postRaw = vi.fn(async () => {
      throw httpErr(400, JSON.stringify({ success: false, rolledBack: true, error: 'column "x" does not exist' }));
    });
    const r = await execSql(client(postRaw), "SELECT x", "tok");
    expect(r.success).toBe(true);
    expect(r.results?.[0]).toMatchObject({ success: false, error: 'column "x" does not exist' });
  });

  it("rethrows auth / disabled-runner errors", async () => {
    const postRaw = vi.fn(async () => {
      throw httpErr(403, JSON.stringify({ success: false, error: "invalid or missing sql-runner token" }));
    });
    await expect(execSql(client(postRaw), "SELECT 1", "bad")).rejects.toThrow(/403/);
  });

  // lola-market-backend#3236: raw-query re-splits at ';' in comments and answers one result per piece.
  it("raw-query: sends the statement without comments", async () => {
    const postRaw = vi.fn(async () => ({ success: true, results: [{ success: true, data: [] }] }));
    await execSql(client(postRaw), "-- codes stay; the seed moves\nUPDATE t SET a = 'x; -- y' WHERE b ~ '^[0-9]+$'; /* c; d */");
    expect(postRaw).toHaveBeenCalledWith("/raw-query/execute", { query: "UPDATE t SET a = 'x; -- y' WHERE b ~ '^[0-9]+$';" });
  });

  it("raw-query: a failed later piece fails the statement", async () => {
    const postRaw = vi.fn(async () => ({
      success: true,
      results: [{ success: true, data: [] }, { success: false, error: 'syntax error at or near "the"' }],
    }));
    const r = await execSql(client(postRaw), "UPDATE t SET a = 1");
    expect(r.results).toHaveLength(1);
    expect(r.results?.[0]).toMatchObject({ success: false, error: 'syntax error at or near "the"' });
  });

  it("raw-query: all pieces ok keeps the rows of the piece that has them", () => {
    const r = foldRawQueryPieces({ success: true, results: [{ success: true, data: [] }, { success: true, data: [{ n: 1 }] }] });
    expect(r.results).toEqual([{ success: true, data: [{ n: 1 }] }]);
  });

  it("sql-runner path is unchanged: comments go through as written", async () => {
    const postRaw = vi.fn(async () => ({ success: true, rows: [] }));
    await execSql(client(postRaw), "-- a; b\nSELECT 1", "tok");
    expect(postRaw).toHaveBeenCalledWith("/sql-runner/execute", { sql: "-- a; b\nSELECT 1" }, { "x-sql-runner-token": "tok" });
  });
});
