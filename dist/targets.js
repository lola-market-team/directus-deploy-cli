import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
// Admin token for a target, by convention: token_env field, else
// DIRECTUS_<UPPER>_TOKEN. Pure — exported for tests.
export function resolveAdminToken(name, target, env) {
    const tokenEnv = target.token_env ?? `DIRECTUS_${name.toUpperCase()}_TOKEN`;
    const token = env[tokenEnv];
    if (!token)
        throw new Error(`target '${name}': $${tokenEnv} is not set in env`);
    return token;
}
export async function loadTargets(path) {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw);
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
export function resolveSqlRunnerToken(target, targetsFile) {
    if (process.env.SQL_RUNNER_TOKEN)
        return process.env.SQL_RUNNER_TOKEN;
    if (!target)
        return undefined;
    let tokenEnv = `SQL_RUNNER_${target.toUpperCase()}_TOKEN`;
    if (existsSync(targetsFile)) {
        try {
            const parsed = JSON.parse(readFileSync(targetsFile, "utf8"));
            const field = parsed.targets?.[target]?.sql_runner_token_env;
            if (field)
                tokenEnv = field;
        }
        catch {
            /* fall through to the convention */
        }
    }
    return process.env[tokenEnv];
}
//# sourceMappingURL=targets.js.map