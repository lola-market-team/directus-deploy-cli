import type { DirectusClient } from "./types.js";
import { stripSqlComments } from "./sql.js";

// One SQL statement against the target, in the response shape the
// third-party /raw-query/execute returns, so every reconciler keeps a single
// parser:
//   { success, results: [{ success, error?, data? }] }
//
// With a sql-runner token the statement goes to /sql-runner/execute (the
// backend's own endpoint: admin token AND runner token, one transaction).
// Without one it falls back to /raw-query/execute, which is being
// uninstalled. Errors keep raw-query's semantics:
//   - SQL error         → { success: true, results: [{ success: false, error }] }
//   - endpoint missing  → throws an error whose message contains " 404 "
//   - anything else     → throws (auth, disabled runner, network)
export interface RawShape {
  success: boolean;
  results?: Array<{ success: boolean; error?: string; data?: unknown[]; query?: string }>;
}

export async function execSql(
  client: DirectusClient,
  sql: string,
  sqlRunnerToken?: string,
): Promise<RawShape> {
  if (!sqlRunnerToken) {
    // raw-query re-splits at every ';' (comments included) and answers one
    // result per piece. Send the statement without comments, and fold the
    // pieces into one result: a single failed piece fails the statement.
    // Reading only results[0] let a migration do nothing and still be marked
    // applied (lola-market-backend#3236).
    const query = stripSqlComments(sql) || sql;
    const r = (await client.postRaw("/raw-query/execute", { query })) as unknown as RawShape;
    return foldRawQueryPieces(r);
  }
  try {
    const r = (await client.postRaw(
      "/sql-runner/execute",
      { sql },
      { "x-sql-runner-token": sqlRunnerToken },
    )) as { success?: unknown; rows?: unknown; error?: unknown } | null;
    if (r && r.success === true) {
      return { success: true, results: [{ success: true, data: Array.isArray(r.rows) ? r.rows : [], query: sql }] };
    }
    return { success: true, results: [{ success: false, error: String(r?.error ?? "sql-runner reported failure"), query: sql }] };
  } catch (e) {
    // sql-runner answers a SQL error with HTTP 400 { rolledBack: true, error }.
    const err = e as { status?: number; body?: string };
    if (err.status === 400 && typeof err.body === "string") {
      try {
        const b = JSON.parse(err.body) as { rolledBack?: unknown; error?: unknown };
        if (b.rolledBack === true) {
          return { success: true, results: [{ success: false, error: String(b.error ?? "sql error"), query: sql }] };
        }
      } catch {
        /* not JSON: rethrow below */
      }
    }
    throw e;
  }
}

/** What to tell the user when neither SQL endpoint is usable. */
export function noSqlEndpointReason(sqlRunnerToken?: string, detail?: string): string {
  const why = detail ? ` (${detail})` : "";
  return sqlRunnerToken
    ? `sql-runner unavailable on this target${why} — check that the sql-runner extension is deployed and the runner token matches`
    : `no SQL endpoint: /raw-query/execute is not installed and no sql-runner token is set${why} — ` +
        `set SQL_RUNNER_<TARGET>_TOKEN (or SQL_RUNNER_TOKEN) to use sql-runner`;
}

// One result for one statement, whatever number of pieces raw-query cut it into.
export function foldRawQueryPieces(r: RawShape): RawShape {
  if (!r || typeof r !== "object" || !Array.isArray(r.results) || r.results.length <= 1) return r;
  const failed = r.results.find((p) => !p?.success);
  if (failed) return { ...r, results: [{ ...failed, success: false, error: failed.error ?? "statement failed" }] };
  const withData = [...r.results].reverse().find((p) => Array.isArray(p.data) && p.data.length > 0);
  return { ...r, results: [withData ?? r.results[r.results.length - 1]!] };
}
