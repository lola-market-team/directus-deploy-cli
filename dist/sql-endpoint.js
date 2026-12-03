export async function execSql(client, sql, sqlRunnerToken) {
    if (!sqlRunnerToken) {
        return (await client.postRaw("/raw-query/execute", { query: sql }));
    }
    try {
        const r = (await client.postRaw("/sql-runner/execute", { sql }, { "x-sql-runner-token": sqlRunnerToken }));
        if (r && r.success === true) {
            return { success: true, results: [{ success: true, data: Array.isArray(r.rows) ? r.rows : [], query: sql }] };
        }
        return { success: true, results: [{ success: false, error: String(r?.error ?? "sql-runner reported failure"), query: sql }] };
    }
    catch (e) {
        // sql-runner answers a SQL error with HTTP 400 { rolledBack: true, error }.
        const err = e;
        if (err.status === 400 && typeof err.body === "string") {
            try {
                const b = JSON.parse(err.body);
                if (b.rolledBack === true) {
                    return { success: true, results: [{ success: false, error: String(b.error ?? "sql error"), query: sql }] };
                }
            }
            catch {
                /* not JSON: rethrow below */
            }
        }
        throw e;
    }
}
/** What to tell the user when neither SQL endpoint is usable. */
export function noSqlEndpointReason(sqlRunnerToken, detail) {
    const why = detail ? ` (${detail})` : "";
    return sqlRunnerToken
        ? `sql-runner unavailable on this target${why} — check that the sql-runner extension is deployed and the runner token matches`
        : `no SQL endpoint: /raw-query/execute is not installed and no sql-runner token is set${why} — ` +
            `set SQL_RUNNER_<TARGET>_TOKEN (or SQL_RUNNER_TOKEN) to use sql-runner`;
}
//# sourceMappingURL=sql-endpoint.js.map