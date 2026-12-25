import { describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { adoptMigrations, normalizeSqlForHash, reconcileMigrations } from "../../src/reconcilers/migrations.js";
import type { DirectusClient } from "../../src/types.js";

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

async function writeMigrations(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mig-"));
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(dir, name), body, "utf8");
  }
  return dir;
}

// Mock /raw-query/execute. Each call gets routed by looking at the SQL text.
// The mock keeps an in-memory tracker map that mimics the real table.
interface FakeRawQuery {
  client: DirectusClient;
  tracker: Map<string, string>; // filename → sha256
  executedStatements: string[];
  sqlRunnerCalls: Array<{ sql: string; wrap: unknown; token?: string }>;
  sqlRunnerReads: Array<{ sql: string; token?: string }>;
  rawQueryCalls: () => number;
  probeAvailable: boolean;
}

function makeMockClient(
  opts: { probeAvailable?: boolean; runnerAvailable?: boolean; preSeed?: Map<string, string> } = {},
): FakeRawQuery {
  const tracker = new Map(opts.preSeed ?? []);
  const executedStatements: string[] = [];
  const sqlRunnerCalls: Array<{ sql: string; wrap: unknown; token?: string }> = [];
  const probeAvailable = opts.probeAvailable ?? true;
  const runnerAvailable = opts.runnerAvailable ?? true;
  const sqlRunnerReads: Array<{ sql: string; token?: string }> = [];
  let rawQueryCalls = 0;

  const route = (query: string) => {
    const trimmed = query.trim();
    // Probe.
    if (/^SELECT\s+1\s+AS\s+ok/i.test(trimmed)) {
      return { success: true, results: [{ success: true, data: [{ ok: 1 }] }] };
    }
    // CREATE TABLE tracker.
    if (/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+_directus_deploy_migrations/i.test(trimmed)) {
      return { success: true, results: [{ success: true, data: [] }] };
    }
    // SELECT tracker.
    if (/^SELECT\s+filename,\s+sha256\s+FROM\s+_directus_deploy_migrations/i.test(trimmed)) {
      const data = Array.from(tracker.entries()).map(([filename, sha256]) => ({ filename, sha256 }));
      return { success: true, results: [{ success: true, data }] };
    }
    // INSERT tracker.
    const insertMatch = trimmed.match(/^INSERT\s+INTO\s+_directus_deploy_migrations\s+\(filename,\s+sha256\)\s+VALUES\s+\('([^']+)',\s+'([^']+)'\)/i);
    if (insertMatch) {
      const [, filename, sha256] = insertMatch;
      if (!tracker.has(filename!)) tracker.set(filename!, sha256!);
      return { success: true, results: [{ success: true, data: [] }] };
    }
    // Anything else: real migration SQL statement.
    executedStatements.push(query);
    return { success: true, results: [{ success: true, data: [] }] };
  };

  const postRaw = vi.fn(async (path: string, body: unknown, headers?: Record<string, string>) => {
    if (path === "/sql-runner/execute") {
      const b = body as { sql?: string; wrap?: unknown };
      if (!runnerAvailable) throw new Error("404 /sql-runner/execute :: not found");
      // Whole-file execution path (wrap:false). Records the call so tests can
      // assert routing + header, then reports success like the real endpoint.
      if (b?.wrap === false) {
        sqlRunnerCalls.push({ sql: b?.sql ?? "", wrap: b?.wrap, token: headers?.["x-sql-runner-token"] });
        return { success: true, durationMs: 1 };
      }
      // Probe / tracker statements: same routing as raw-query, answered in
      // sql-runner's { success, rows } shape.
      sqlRunnerReads.push({ sql: b?.sql ?? "", token: headers?.["x-sql-runner-token"] });
      const r = route(b?.sql ?? "");
      return { success: true, rows: r.results[0]!.data };
    }
    if (path !== "/raw-query/execute") return {};
    rawQueryCalls += 1;
    // Endpoint unavailable — simulate 404. The reconciler matches ' 404 '.
    if (!probeAvailable) throw new Error(" 404 /raw-query/execute :: not found");
    return route((body as { query?: string })?.query ?? "");
  });

  const client: DirectusClient = {
    get: vi.fn(async () => null),
    post: vi.fn(async () => ({})),
    patch: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined),
    postRaw,
  };

  return {
    client,
    tracker,
    executedStatements,
    sqlRunnerCalls,
    sqlRunnerReads,
    rawQueryCalls: () => rawQueryCalls,
    probeAvailable,
  };
}

describe("reconcileMigrations", () => {
  it("marks unchanged when filename+hash match tracker (no execution)", async () => {
    const body = "CREATE TABLE IF NOT EXISTS x (id int);";
    const dir = await writeMigrations({ "001.sql": body });
    const fake = makeMockClient({ preSeed: new Map([["001.sql", sha256(body)]]) });

    const results = await reconcileMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: false },
    });

    expect(results).toEqual([{ kind: "migrations", label: "migrations/001.sql", action: "unchanged" }]);
    expect(fake.executedStatements).toEqual([]);
  });

  it("applies a NEW file, then inserts a tracker row with the file's hash", async () => {
    const body = "CREATE TABLE IF NOT EXISTS y (id int);";
    const dir = await writeMigrations({ "002.sql": body });
    const fake = makeMockClient();

    const results = await reconcileMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: false },
    });

    expect(results).toEqual([{ kind: "migrations", label: "migrations/002.sql", action: "created" }]);
    expect(fake.executedStatements).toEqual(["CREATE TABLE IF NOT EXISTS y (id int);"]);
    expect(fake.tracker.get("002.sql")).toBe(sha256(body));
  });

  it("with sqlRunnerToken, sends the WHOLE file to /sql-runner/execute (wrap:false) — never per-statement raw-query", async () => {
    // A self-transacting, dollar-quoted file: the exact shape the raw-query
    // per-statement path chokes on. Multiple statements, one sql-runner call.
    const body = [
      "BEGIN;",
      "CREATE OR REPLACE FUNCTION f() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql;",
      "COMMIT;",
    ].join("\n");
    const dir = await writeMigrations({ "075.sql": body });
    const fake = makeMockClient();

    const results = await reconcileMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: false },
      sqlRunnerToken: "runner-secret",
    });

    expect(results).toEqual([{ kind: "migrations", label: "migrations/075.sql", action: "created" }]);
    // Executed as one whole-file call, with wrap:false and the token header.
    expect(fake.sqlRunnerCalls).toEqual([{ sql: body, wrap: false, token: "runner-secret" }]);
    // The per-statement raw-query execution path was NOT used.
    expect(fake.executedStatements).toEqual([]);
    // Tracker recorded — through sql-runner too: raw-query was never called.
    expect(fake.tracker.get("075.sql")).toBe(sha256(normalizeSqlForHash(body)));
    expect(fake.rawQueryCalls()).toBe(0);
    expect(fake.sqlRunnerReads.every((c) => c.token === "runner-secret")).toBe(true);
  });

  it("without sqlRunnerToken, still uses the per-statement raw-query path (back-compat)", async () => {
    const body = "CREATE TABLE IF NOT EXISTS legacy (id int);";
    const dir = await writeMigrations({ "002b.sql": body });
    const fake = makeMockClient();

    const results = await reconcileMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: false },
    });

    expect(results).toEqual([{ kind: "migrations", label: "migrations/002b.sql", action: "created" }]);
    expect(fake.sqlRunnerCalls).toEqual([]);
    expect(fake.executedStatements).toEqual([body]);
  });

  it("with sqlRunnerToken, a sql-runner failure fails the file and skips the tracker insert", async () => {
    const body = "CREATE TABLE broken (id int);";
    const dir = await writeMigrations({ "076.sql": body });
    const fake = makeMockClient();
    (fake.client.postRaw as ReturnType<typeof vi.fn>).mockImplementation(
      async (path: string, b: unknown, headers?: Record<string, string>) => {
        if (path === "/sql-runner/execute") {
          // Probe / tracker reads succeed; only the migration file itself fails.
          if ((b as { wrap?: unknown }).wrap !== false) return { success: true, rows: [] };
          fake.sqlRunnerCalls.push({
            sql: (b as { sql?: string }).sql ?? "",
            wrap: (b as { wrap?: unknown }).wrap,
            token: headers?.["x-sql-runner-token"],
          });
          return { success: false, rolledBack: true, error: "boom in the migration" };
        }
        const q = (b as { query?: string }).query ?? "";
        if (/^SELECT\s+1\s+AS\s+ok/i.test(q.trim())) return { success: true, results: [{ success: true, data: [{ ok: 1 }] }] };
        return { success: true, results: [{ success: true, data: [] }] };
      },
    );

    const results = await reconcileMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: false },
      sqlRunnerToken: "runner-secret",
    });

    expect(results).toHaveLength(1);
    expect(results[0]!.label).toBe("migrations/076.sql");
    expect(results[0]!.action).toBe("failed");
    expect(results[0]!.reason).toMatch(/boom in the migration/);
    expect(fake.tracker.has("076.sql")).toBe(false);
  });

  it("fails hard when hash differs from tracker (MUTATED — never rewrites silently)", async () => {
    const body = "CREATE TABLE IF NOT EXISTS z (id int);";
    const staleHash = sha256("something else");
    const dir = await writeMigrations({ "003.sql": body });
    const fake = makeMockClient({ preSeed: new Map([["003.sql", staleHash]]) });

    const results = await reconcileMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: false },
    });

    expect(results).toHaveLength(1);
    expect(results[0]!.action).toBe("failed");
    expect(results[0]!.reason).toMatch(/content mismatch/);
    expect(fake.executedStatements).toEqual([]);
    // Tracker unchanged.
    expect(fake.tracker.get("003.sql")).toBe(staleHash);
  });

  it("does not insert a tracker row when the SQL fails partway", async () => {
    const body = "CREATE TABLE x (id int); INSERT INTO x VALUES (1);";
    const dir = await writeMigrations({ "004.sql": body });
    const fake = makeMockClient();
    // Fail the INSERT statement.
    (fake.client.postRaw as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => ({
      success: true,
      results: [{ success: true, data: [{ ok: 1 }] }], // probe
    })).mockImplementationOnce(async () => ({
      success: true,
      results: [{ success: true, data: [] }], // create tracker
    })).mockImplementationOnce(async () => ({
      success: true,
      results: [{ success: true, data: [] }], // fetch tracker (empty)
    })).mockImplementationOnce(async () => ({
      success: true,
      results: [{ success: true, data: [] }], // CREATE TABLE ok
    })).mockImplementationOnce(async () => ({
      success: true,
      results: [{ success: false, error: "insert broke" }], // INSERT fails
    }));

    const results = await reconcileMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: false },
    });

    expect(results).toHaveLength(1);
    expect(results[0]!.action).toBe("failed");
    expect(results[0]!.reason).toBe("insert broke");
    expect(fake.tracker.has("004.sql")).toBe(false);
  });

  // lola-market-backend#3236: raw-query cuts a statement at a ';' in a comment and answers one result
  // per piece. A failed later piece used to be ignored (only results[0] was read) and the tracker row
  // was written for a migration that changed nothing.
  it("raw-query: a failed later piece fails the file and writes no tracker row", async () => {
    const body = "-- codes stay; the seed moves them\nUPDATE x SET a = 1;";
    const dir = await writeMigrations({ "006.sql": body });
    const fake = makeMockClient();
    const base = (fake.client.postRaw as ReturnType<typeof vi.fn>).getMockImplementation()!;
    const sent: string[] = [];
    (fake.client.postRaw as ReturnType<typeof vi.fn>).mockImplementation(async (path: string, b: unknown, h?: Record<string, string>) => {
      const q = (b as { query?: string })?.query ?? "";
      if (path === "/raw-query/execute" && q.includes("UPDATE x")) {
        sent.push(q);
        // What the old server answered for the commented statement: comment piece ok, the rest broken.
        return { success: true, results: [{ success: true, data: [] }, { success: false, error: 'syntax error at or near "the"' }] };
      }
      return base(path, b, h);
    });

    const results = await reconcileMigrations({ migrationsDir: dir, client: fake.client, opts: { dryRun: false } });

    expect(results[0]!.action).toBe("failed");
    expect(results[0]!.reason).toContain("syntax error");
    expect(fake.tracker.has("006.sql")).toBe(false);
    expect(sent).toEqual(["UPDATE x SET a = 1;"]); // sent without the comment
  });

  it("FAILS (never skips) when raw-query is gone and no sql-runner token is set", async () => {
    const dir = await writeMigrations({ "005.sql": "SELECT 1;" });
    const fake = makeMockClient({ probeAvailable: false });

    const results = await reconcileMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: false },
    });

    expect(results).toEqual([
      { kind: "migrations", label: "migrations", action: "failed", reason: expect.stringContaining("SQL_RUNNER_") },
    ]);
  });

  it("with a token, runs entirely on sql-runner when raw-query is not installed", async () => {
    const body = "CREATE TABLE IF NOT EXISTS t (id int);";
    const dir = await writeMigrations({ "001.sql": body, "002.sql": "SELECT 2;" });
    const fake = makeMockClient({
      probeAvailable: false,
      preSeed: new Map([["002.sql", sha256(normalizeSqlForHash("SELECT 2;"))]]),
    });

    const results = await reconcileMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: false },
      sqlRunnerToken: "runner-secret",
    });

    expect(results).toEqual([
      { kind: "migrations", label: "migrations/001.sql", action: "created" },
      { kind: "migrations", label: "migrations/002.sql", action: "unchanged" },
    ]);
    expect(fake.sqlRunnerCalls).toEqual([{ sql: body, wrap: false, token: "runner-secret" }]);
    expect(fake.tracker.has("001.sql")).toBe(true);
    expect(fake.rawQueryCalls()).toBe(0);
  });

  it("with a token but sql-runner not deployed, fails with a sql-runner hint", async () => {
    const dir = await writeMigrations({ "001.sql": "SELECT 1;" });
    const fake = makeMockClient({ runnerAvailable: false });

    const results = await reconcileMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: true },
      sqlRunnerToken: "runner-secret",
    });

    expect(results).toEqual([
      { kind: "migrations", label: "migrations", action: "failed", reason: expect.stringContaining("sql-runner unavailable") },
    ]);
    expect(fake.rawQueryCalls()).toBe(0);
  });

  it("dry-run reports NEW as created (would apply) without executing", async () => {
    const body = "CREATE TABLE IF NOT EXISTS q (id int);";
    const dir = await writeMigrations({ "006.sql": body });
    const fake = makeMockClient();

    const results = await reconcileMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: true },
    });

    expect(results[0]!.action).toBe("created");
    expect(results[0]!.reason).toMatch(/would apply/);
    expect(fake.executedStatements).toEqual([]);
    expect(fake.tracker.has("006.sql")).toBe(false);
  });
});

describe("adoptMigrations", () => {
  it("inserts (filename, sha256) rows without executing SQL", async () => {
    const bodyA = "CREATE TABLE a (id int);";
    const bodyB = "CREATE TABLE b (id int);";
    const dir = await writeMigrations({ "01.sql": bodyA, "02.sql": bodyB });
    const fake = makeMockClient();

    const results = await adoptMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: false },
    });

    expect(results.map((r) => r.action)).toEqual(["created", "created"]);
    expect(fake.executedStatements).toEqual([]);
    expect(fake.tracker.get("01.sql")).toBe(sha256(bodyA));
    expect(fake.tracker.get("02.sql")).toBe(sha256(bodyB));
  });

  it("is idempotent: re-adopting matched rows is a no-op", async () => {
    const body = "CREATE TABLE a (id int);";
    const dir = await writeMigrations({ "01.sql": body });
    const fake = makeMockClient({ preSeed: new Map([["01.sql", sha256(body)]]) });

    const results = await adoptMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: false },
    });

    expect(results.map((r) => r.action)).toEqual(["unchanged"]);
  });

  it("refuses to overwrite a tracker row with a different hash", async () => {
    const body = "CREATE TABLE a (id int);";
    const staleHash = sha256("earlier version");
    const dir = await writeMigrations({ "01.sql": body });
    const fake = makeMockClient({ preSeed: new Map([["01.sql", staleHash]]) });

    const results = await adoptMigrations({
      migrationsDir: dir,
      client: fake.client,
      opts: { dryRun: false },
    });

    expect(results[0]!.action).toBe("failed");
    expect(results[0]!.reason).toMatch(/already adopted/);
    expect(fake.tracker.get("01.sql")).toBe(staleHash);
  });
});

describe("normalizeSqlForHash", () => {
  it("ignores comment-only differences", () => {
    // The whole point: fixing a typo or removing a ';' from a comment in an
    // applied migration must not trip the immutability check.
    const before = `-- adds max_uses to cap redemptions;\nALTER TABLE t ADD COLUMN a int;\n`;
    const after = `-- adds max_uses to cap redemptions.\n-- extra prose nobody executes\nALTER TABLE t ADD COLUMN a int;\n`;
    expect(normalizeSqlForHash(before)).toBe(normalizeSqlForHash(after));
  });

  it("ignores whitespace and blank-line churn", () => {
    const a = `ALTER TABLE t ADD COLUMN a int;`;
    const b = `\n\nALTER  TABLE   t\n  ADD COLUMN a int;\n\n`;
    expect(normalizeSqlForHash(a)).toBe(normalizeSqlForHash(b));
  });

  it("still detects a real SQL change", () => {
    const a = `ALTER TABLE t ADD COLUMN a int;`;
    const b = `ALTER TABLE t ADD COLUMN a bigint;`;
    expect(normalizeSqlForHash(a)).not.toBe(normalizeSqlForHash(b));
  });

  it("does not strip a '--' inside a string literal", () => {
    // Naive comment stripping would truncate this INSERT mid-value and make
    // two genuinely different migrations hash identically.
    const a = `INSERT INTO t (note) VALUES ('a -- not a comment');`;
    const b = `INSERT INTO t (note) VALUES ('a -- different text');`;
    expect(normalizeSqlForHash(a)).toContain("-- not a comment");
    expect(normalizeSqlForHash(a)).not.toBe(normalizeSqlForHash(b));
  });

  it("handles doubled quotes without losing track of the literal", () => {
    // SQL escapes a quote by doubling it; parity must survive that.
    const sql = `INSERT INTO t (note) VALUES ('it''s fine'); -- trailing comment`;
    const out = normalizeSqlForHash(sql);
    expect(out).toContain("it''s fine");
    expect(out).not.toContain("trailing comment");
  });

  it("leaves block comments alone", () => {
    // /* */ can sit mid-expression where removing it would join tokens.
    const sql = `SELECT a /* inline */ FROM t;`;
    expect(normalizeSqlForHash(sql)).toContain("/* inline */");
  });
});
