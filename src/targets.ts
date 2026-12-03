import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

// The targets file (directus-deploy.targets.json) — one entry per environment.
// Shared by extensions push/promote, overview, and vm control.

export interface TargetsFile {
  targets: Record<string, TargetConfig>;
  // Repo-declared custom drift checks, run per target by `overview` (#38).
  // cmd placeholders: {url} → base_url, {token_env} → resolved token env var
  // name, {target} → target name. The command must print one JSON line:
  //   { "clean": true|false, "summary": "…" }   (or { "error": "…" })
  drift_probes?: Array<{ name: string; cmd: string }>;

  // Cross-env parity check: a command printing one JSON line
  //   { "ok": true|false, "findings": ["..."], "source"?: "..." }
  // Rendered by `overview` as an env-parity section (e.g. `node scripts/env-diff.mjs --json`).
  env_check?: string;
}

export interface TargetConfig {
  base_url: string;                // https://test.lola.market — for /_meta verify + health
  ssh_host: string;                // hostname/IP the SSH client resolves
  ssh_user: string;                // the user on the VM (typically "runner")
  remote_extensions_path: string;  // e.g. /opt/directus/extensions
  ssh_key_env?: string;            // env var holding path to private key (defaults to $LOLA_EXT_SSH_KEY)
  artifact_bucket?: string;        // gs:// URI for build-once/promote-many artifacts (default: gs://lola-market-extensions)
  build_forbidden?: boolean;       // set true for prod-like targets: `promote` refuses when the artifact is missing instead of building
  ref?: string;                    // git ref this env is deployed from (e.g. "origin/develop") — used by `overview`
  token_env?: string;              // env var holding the admin token (default: DIRECTUS_<UPPER>_TOKEN)
  control_url?: string;            // vm-control endpoint (cloudfunctions/vm-control) — used by `vm start|stop|status` and `promote --via control`
  control_token_env?: string;      // env var holding the control token (default: DIRECTUS_<UPPER>_CONTROL_TOKEN)
  control_invoker_key_env?: string; // env var holding a base64 SA key with run.invoker on the control fn, for orgs that forbid public endpoints (default: DIRECTUS_<UPPER>_INVOKER_KEY_B64)
  control_key_env?: string;        // env var holding a plain API key when control_url is an API Gateway URL (x-api-key header; default: DIRECTUS_<UPPER>_CONTROL_KEY). Takes precedence over the invoker key — no JWT minting needed.
}

// Admin token for a target, by convention: token_env field, else
// DIRECTUS_<UPPER>_TOKEN. Pure — exported for tests.
export function resolveAdminToken(
  name: string,
  target: TargetConfig,
  env: Record<string, string | undefined>,
): string {
  const tokenEnv = target.token_env ?? `DIRECTUS_${name.toUpperCase()}_TOKEN`;
  const token = env[tokenEnv];
  if (!token) throw new Error(`target '${name}': $${tokenEnv} is not set in env`);
  return token;
}

export async function loadTargets(path: string): Promise<TargetsFile> {
  const raw = await readFile(path, "utf8");
  const parsed = JSON.parse(raw) as TargetsFile;
  if (!parsed?.targets || typeof parsed.targets !== "object") {
    throw new Error(`invalid targets file at ${path}: missing 'targets' object`);
  }
  return parsed;
}

// Token for the sql-runner extension's /sql-runner/execute endpoint (distinct
// from the Directus admin token — see the extension's guard). Migrations route
// through sql-runner only when this resolves; otherwise the reconciler falls
// back to the raw-query path. Resolution order:
//   1. SQL_RUNNER_TOKEN — generic override, also the only path when --url is
//      used without a named target.
//   2. per-target `sql_runner_token_env` field in the targets file, else
//   3. SQL_RUNNER_<UPPER>_TOKEN convention (e.g. SQL_RUNNER_TEST_TOKEN).
export function resolveSqlRunnerToken(
  target: string | undefined,
  targetsFile: string,
): string | undefined {
  if (process.env.SQL_RUNNER_TOKEN) return process.env.SQL_RUNNER_TOKEN;
  if (!target) return undefined;
  let tokenEnv = `SQL_RUNNER_${target.toUpperCase()}_TOKEN`;
  if (existsSync(targetsFile)) {
    try {
      const parsed = JSON.parse(readFileSync(targetsFile, "utf8")) as {
        targets?: Record<string, { sql_runner_token_env?: string }>;
      };
      const field = parsed.targets?.[target]?.sql_runner_token_env;
      if (field) tokenEnv = field;
    } catch {
      /* fall through to the convention */
    }
  }
  return process.env[tokenEnv];
}
