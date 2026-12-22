import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDirectusClient,
  parseSqlTimeoutMs,
  REQUEST_TIMEOUT_MS,
  resolveSqlTimeoutMs,
  setSqlTimeoutOverride,
  SQL_TIMEOUT_MS,
} from "../../src/http.js";
import { reconcileMigrations } from "../../src/reconcilers/migrations.js";

// #2966: sql-runner calls (whole migration files) get their own, longer
// client timeout; every other call keeps 30 s.

afterEach(() => setSqlTimeoutOverride(undefined));

const ok = (body: unknown = { data: {} }) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

// Records the deadline each attempt was given by watching when its signal fires.
function deadlineProbe() {
  const calls: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
  const fetchImpl: typeof globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), signal: init?.signal });
    return ok({ success: true });
  };
  return { calls, fetchImpl };
}

describe("sql timeout resolution", () => {
  it("defaults to 15 minutes; other calls stay at 30 s", () => {
    expect(SQL_TIMEOUT_MS).toBe(900_000);
    expect(REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(resolveSqlTimeoutMs({})).toBe(900_000);
  });

  it("reads DIRECTUS_DEPLOY_SQL_TIMEOUT_MS", () => {
    expect(resolveSqlTimeoutMs({ DIRECTUS_DEPLOY_SQL_TIMEOUT_MS: "120000" })).toBe(120_000);
  });

  it("the flag override wins over the env var", () => {
    setSqlTimeoutOverride(5000);
    expect(resolveSqlTimeoutMs({ DIRECTUS_DEPLOY_SQL_TIMEOUT_MS: "120000" })).toBe(5000);
  });

  it.each(["0", "-5", "1.5", "abc", "", "10s", "1e3"])("rejects invalid value %j", (v) => {
    expect(() => parseSqlTimeoutMs(v)).toThrow(/positive integer/);
  });

  it("rejects an invalid env value", () => {
    expect(() => resolveSqlTimeoutMs({ DIRECTUS_DEPLOY_SQL_TIMEOUT_MS: "nope" })).toThrow(
      /DIRECTUS_DEPLOY_SQL_TIMEOUT_MS.*positive integer/,
    );
  });

  it("accepts a valid flag value", () => {
    expect(parseSqlTimeoutMs("600000")).toBe(600_000);
  });
});

describe("client applies the sql timeout only to /sql-runner/ calls", () => {
  it("sql-runner POST aborts on the sql timeout, a plain call on the default", async () => {
    const seen: Array<{ url: string; ms: number }> = [];
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      seen.push({ url: "", ms });
      return new AbortController().signal;
    });
    try {
      const { fetchImpl } = deadlineProbe();
      const client = createDirectusClient({ baseUrl: "https://x.invalid", token: "t", fetch: fetchImpl, sqlTimeoutMs: 777_000 });
      await client.postRaw("/sql-runner/execute", { sql: "select 1" }, { "x-sql-runner-token": "r" });
      await client.get("/items/a");
      await client.postRaw("/other/route", {});
      expect(seen.map((s) => s.ms)).toEqual([777_000, REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS]);
    } finally {
      spy.mockRestore();
    }
  });

  it("uses the 15 min default when nothing is configured", async () => {
    const seen: number[] = [];
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      seen.push(ms);
      return new AbortController().signal;
    });
    try {
      const { fetchImpl } = deadlineProbe();
      const client = createDirectusClient({ baseUrl: "https://x.invalid", token: "t", fetch: fetchImpl });
      await client.postRaw("/sql-runner/execute", { sql: "select 1" });
      expect(seen).toEqual([900_000]);
    } finally {
      spy.mockRestore();
    }
  });

  it("a timed-out sql-runner POST is not replayed", async () => {
    let n = 0;
    const hang: typeof globalThis.fetch = (_u, init) =>
      new Promise((_res, rej) => {
        n += 1;
        init?.signal?.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.name = "TimeoutError";
          rej(e);
        });
      });
    const client = createDirectusClient({ baseUrl: "https://x.invalid", token: "t", fetch: hang, sqlTimeoutMs: 20 });
    const err = await client.postRaw("/sql-runner/execute", { sql: "x" }).catch((e) => e);
    expect((err as Error).message).toMatch(/timeout after 20ms/);
    expect(n).toBe(1);
  });
});

describe("migration apply on a client-side timeout", () => {
  it("says the request timed out, Postgres may still run the file, and how to check", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mig-to-"));
    await writeFile(join(dir, "900_long.sql"), "CREATE INDEX idx_x ON t (c);", "utf8");

    const hang: typeof globalThis.fetch = async (_u, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { sql?: string; wrap?: boolean };
      if (body.wrap === false) {
        return await new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "TimeoutError";
            rej(e);
          });
        });
      }
      // probe / tracker reads
      return ok({ success: true, rows: [] });
    };
    const client = createDirectusClient({ baseUrl: "https://x.invalid", token: "t", fetch: hang, sqlTimeoutMs: 25 });

    const results = await reconcileMigrations({
      migrationsDir: dir,
      client,
      opts: { dryRun: false },
      sqlRunnerToken: "runner",
    });
    const failed = results.find((r) => r.label === "migrations/900_long.sql")!;
    expect(failed.action).toBe("failed");
    expect(failed.reason).toMatch(/request timed out after 25ms/);
    expect(failed.reason).toMatch(/Postgres may still be running this file/);
    expect(failed.reason).toMatch(/pg_stat_activity/);
    expect(failed.reason).toMatch(/pg_stat_progress_create_index/);
    expect(failed.reason).toMatch(/tracker row was NOT recorded/);
    expect(failed.reason).toMatch(/--sql-timeout/);
  });
});
