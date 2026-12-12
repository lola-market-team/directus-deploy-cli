// lola-market-backend#2635: seeds honour --only-collections, a prune over 2+
// collections needs --prune-all, and meta.remove ships a deletion with the seed.
import { describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcileSeeds } from "../../src/reconcilers/seeds.js";
import type { DirectusClient } from "../../src/types.js";

async function writeSeedDir(files: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "seed-"));
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(dir, name), JSON.stringify(body), "utf8");
  }
  return dir;
}

const idPk = (c: string) => [{ collection: c, field: "id", type: "integer", schema: { is_primary_key: true } }];

function mockClient(items: Record<string, Record<string, unknown>[]>, refs: Record<string, Record<string, unknown>[]> = {}): DirectusClient {
  return {
    get: vi.fn(async (path: string) => {
      const f = path.match(/^\/fields\/([^/?]+)/);
      if (f) return idPk(f[1]!);
      const i = path.match(/^\/items\/([^/?]+)/);
      if (i) return path.includes("filter[") ? (refs[i[1]!] ?? []) : (items[i[1]!] ?? []);
      return null;
    }),
    post: vi.fn(async () => ({})),
    patch: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined),
    postRaw: vi.fn(async () => ({})),
  };
}

// Two meta.delete tables, each with one stale server row.
const twoTables = {
  "a.json": { collection: "home_briefing_templates", meta: { delete: true, insert_order: 10 }, data: [{ id: 1, t: "keep" }] },
  "b.json": { collection: "prompts", meta: { delete: true, insert_order: 20 }, data: [{ id: 1, t: "keep" }] },
};
const twoServers = {
  home_briefing_templates: [{ id: 1, t: "keep" }, { id: 2, t: "stale" }],
  prompts: [{ id: 1, t: "keep" }, { id: 9, t: "someone else's" }],
};

describe("--prune reach", () => {
  it("HIDDEN: a prune that would delete in 2 collections is refused without --prune-all, nothing deleted", async () => {
    const client = mockClient(twoServers);
    const results = await reconcileSeeds({ seedDir: await writeSeedDir(twoTables), client, opts: { dryRun: false, prune: true } });
    const refusal = results.find((r) => r.label === "seeds/--prune");
    expect(refusal?.action).toBe("failed");
    expect(refusal?.reason).toMatch(/2 collections: prompts \(1\), home_briefing_templates \(1\)/);
    expect(client.delete).not.toHaveBeenCalled();
    expect(results.filter((r) => r.action === "extra")).toHaveLength(2); // still reported
  });

  it("--prune-all deletes in both", async () => {
    const client = mockClient(twoServers);
    await reconcileSeeds({ seedDir: await writeSeedDir(twoTables), client, opts: { dryRun: false, prune: true, pruneAll: true } });
    expect(client.delete).toHaveBeenCalledWith("/items/prompts/9");
    expect(client.delete).toHaveBeenCalledWith("/items/home_briefing_templates/2");
  });

  it("--only-collections narrows create/update/extras/prune to that table", async () => {
    const client = mockClient(twoServers);
    const results = await reconcileSeeds({
      seedDir: await writeSeedDir(twoTables),
      client,
      opts: { dryRun: false, prune: true, onlyCollections: new Set(["home_briefing_templates"]) },
    });
    expect(client.delete).toHaveBeenCalledTimes(1);
    expect(client.delete).toHaveBeenCalledWith("/items/home_briefing_templates/2");
    expect(results.some((r) => r.label.startsWith("seeds/prompts"))).toBe(false);
    expect(results.some((r) => r.action === "failed")).toBe(false);
  });

  it("a prune that touches one collection needs no --prune-all", async () => {
    const client = mockClient({ ...twoServers, prompts: [{ id: 1, t: "keep" }] });
    await reconcileSeeds({ seedDir: await writeSeedDir(twoTables), client, opts: { dryRun: false, prune: true } });
    expect(client.delete).toHaveBeenCalledWith("/items/home_briefing_templates/2");
  });
});

describe("meta.remove", () => {
  const seed = (remove: unknown[], extra: Record<string, unknown> = {}) => ({
    "a.json": { collection: "home_briefing_templates", meta: { delete: false, remove, ...extra }, data: [{ id: 1, t: "keep" }] },
  });
  const server = { home_briefing_templates: [{ id: 1, t: "keep" }, { id: 2, t: "old" }, { id: 3, t: "other" }] };

  it("plan reports a present row as `deleted` (meta.remove) and deletes nothing", async () => {
    const client = mockClient(server);
    const results = await reconcileSeeds({ seedDir: await writeSeedDir(seed([{ id: 2 }])), client, opts: { dryRun: true } });
    expect(results).toContainEqual({ kind: "seeds", label: "seeds/home_briefing_templates[2]", action: "deleted", reason: "meta.remove" });
    expect(client.delete).not.toHaveBeenCalled();
  });

  it("apply deletes it without --prune, and touches no other extra (meta.delete off)", async () => {
    const client = mockClient(server);
    const results = await reconcileSeeds({ seedDir: await writeSeedDir(seed([{ id: 2 }])), client, opts: { dryRun: false } });
    expect(client.delete).toHaveBeenCalledTimes(1);
    expect(client.delete).toHaveBeenCalledWith("/items/home_briefing_templates/2");
    // row 3 stays an unmanaged extra; the removed row is not counted twice
    expect(results.find((r) => r.action === "skipped")?.unmanaged).toBe(1);
  });

  it("already gone → nothing to do (idempotent)", async () => {
    const client = mockClient({ home_briefing_templates: [{ id: 1, t: "keep" }] });
    const results = await reconcileSeeds({ seedDir: await writeSeedDir(seed([{ id: 2 }])), client, opts: { dryRun: false } });
    expect(results.some((r) => r.action === "deleted" || r.action === "failed")).toBe(false);
    expect(client.delete).not.toHaveBeenCalled();
  });

  it("a row in both data and meta.remove fails", async () => {
    const client = mockClient(server);
    const results = await reconcileSeeds({ seedDir: await writeSeedDir(seed([{ id: 1 }])), client, opts: { dryRun: false } });
    expect(results).toContainEqual(expect.objectContaining({ action: "failed", reason: "row is in both data and meta.remove" }));
    expect(client.delete).not.toHaveBeenCalled();
  });

  it("HIDDEN: a removed row still referenced by user data fails instead of orphaning it", async () => {
    const client = mockClient(server, { listings: [{ briefing_id: 2 }] });
    const results = await reconcileSeeds({
      seedDir: await writeSeedDir(seed([{ id: 2 }], { referenced_by: [{ table: "listings", column: "briefing_id" }] })),
      client,
      opts: { dryRun: false },
    });
    expect(results).toContainEqual(expect.objectContaining({ label: "seeds/home_briefing_templates[2]", action: "failed" }));
    expect(client.delete).not.toHaveBeenCalled();
  });

  it("match_on collections name the row by its natural key", async () => {
    const client = mockClient({ t: [{ id: 7, code: "x", lang: "de" }, { id: 8, code: "y", lang: "de" }] });
    const dir = await writeSeedDir({
      "t.json": { collection: "t", meta: { match_on: ["code", "lang"], remove: [{ code: "y", lang: "de" }] }, data: [{ id: 7, code: "x", lang: "de" }] },
    });
    await reconcileSeeds({ seedDir: dir, client, opts: { dryRun: false } });
    expect(client.delete).toHaveBeenCalledWith("/items/t/8");
  });
});
