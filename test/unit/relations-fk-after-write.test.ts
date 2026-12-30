import { describe, expect, it, vi } from "vitest";
import { reconcileRelations } from "../../src/reconcilers/relations.js";
import type { DirectusClient } from "../../src/types.js";

// lola-market-backend#3415: one apply must leave a new M2O with its Postgres FK.
//
// A stateful fake of one Directus target: Postgres FKs per (table, column), the
// directus_relations meta rows, and the Directus 11 behaviour that broke it.
// With CACHE_SCHEMA_FREEZE_ENABLED=true, PATCH /relations on a relation whose FK
// exists runs only the DROP of its alterTable (the frozen-schema assignment
// throws before `table.foreign(...)`), still writes the meta row and answers
// 200. Reproduced on a real Directus 11.14.0 + Postgres, 2026-12-30.

interface Fk {
  referenced_table: string;
  referenced_column: string;
  constraint_name: string;
}

interface FakeOpts {
  // Directus 11 + CACHE_SCHEMA_FREEZE_ENABLED: PATCH /relations drops the FK.
  patchDropsFk?: boolean;
  // POST /relations creates the FK (Directus does, normally).
  postCreatesFk?: boolean;
  // ALTER TABLE ADD CONSTRAINT fails (e.g. orphan rows).
  alterFails?: boolean;
}

const TOKEN = "t";

function fakeTarget(opts: FakeOpts = {}) {
  const fks = new Map<string, Fk>(); // key `${table}.${column}`
  const meta = new Map<string, Record<string, unknown>>();
  const sql: string[] = [];
  const writes: string[] = [];

  const relationRow = (collection: string, field: string) => {
    const fk = fks.get(`${collection}.${field}`);
    const m = meta.get(`${collection}.${field}`);
    if (!fk && !m) return [];
    return {
      collection,
      field,
      related_collection: fk?.referenced_table ?? (m?.one_collection as string | undefined) ?? null,
      schema: fk
        ? {
            table: collection,
            column: field,
            constraint_name: fk.constraint_name,
            foreign_key_table: fk.referenced_table,
            foreign_key_column: fk.referenced_column,
          }
        : null,
      meta: m ?? null,
    };
  };

  const client: DirectusClient = {
    get: vi.fn(async (path: string) => {
      const m = /^\/relations\/([^/]+)\/([^/]+)$/.exec(path);
      if (!m) throw new Error(`unexpected GET ${path}`);
      return relationRow(m[1]!, m[2]!);
    }) as DirectusClient["get"],
    post: vi.fn(async (path: string, body: unknown) => {
      if (path !== "/relations") throw new Error(`unexpected POST ${path}`);
      const b = body as Record<string, unknown>;
      const key = `${b.collection}.${b.field}`;
      writes.push(`POST ${key}`);
      meta.set(key, { ...(b.meta as Record<string, unknown>), many_collection: b.collection, many_field: b.field });
      if (opts.postCreatesFk !== false) {
        fks.set(key, {
          referenced_table: String(b.related_collection),
          referenced_column: "id",
          constraint_name: `${b.collection}_${b.field}_foreign`,
        });
      }
      return {};
    }) as DirectusClient["post"],
    patch: vi.fn(async (path: string, body: unknown) => {
      const m = /^\/relations\/([^/]+)\/([^/]+)$/.exec(path);
      if (!m) throw new Error(`unexpected PATCH ${path}`);
      const key = `${m[1]}.${m[2]}`;
      writes.push(`PATCH ${key}`);
      const b = body as { meta?: Record<string, unknown> };
      meta.set(key, { ...(meta.get(key) ?? {}), ...(b.meta ?? {}) });
      if (opts.patchDropsFk) fks.delete(key);
      return {};
    }) as DirectusClient["patch"],
    delete: vi.fn(async () => undefined) as DirectusClient["delete"],
    postRaw: vi.fn(async (path: string, body: unknown) => {
      if (path !== "/sql-runner/execute") throw new Error(`unexpected postRaw ${path}`);
      const q = (body as { sql: string }).sql;
      sql.push(q);
      if (q.includes("information_schema.table_constraints")) {
        const tables = [...q.matchAll(/'([a-z_]+)'/g)].map((x) => x[1]!);
        const rows = [...fks.entries()]
          .filter(([k]) => tables.includes(k.split(".")[0]!))
          .map(([k, v]) => ({ table_name: k.split(".")[0], column_name: k.split(".")[1], ...v }));
        return { success: true, rows };
      }
      const alter = /^ALTER TABLE "(\w+)" ADD CONSTRAINT "(\w+)" FOREIGN KEY \("(\w+)"\) REFERENCES "(\w+)"\("(\w+)"\)/.exec(q);
      if (alter) {
        if (opts.alterFails) return { success: false, error: "violates foreign key constraint" };
        const key = `${alter[1]}.${alter[3]}`;
        if (fks.has(key)) return { success: false, error: `constraint "${alter[2]}" already exists` };
        fks.set(key, { constraint_name: alter[2]!, referenced_table: alter[4]!, referenced_column: alter[5]! });
        return { success: true, rows: [] };
      }
      if (q.startsWith("SELECT COUNT")) return { success: true, rows: [{ n: 3 }] };
      throw new Error(`unexpected SQL ${q}`);
    }) as DirectusClient["postRaw"],
  };
  return { client, fks, meta, sql, writes };
}

// The snapshot relation of lola-market-backend#3397.
const interestPhoto = {
  collection: "categories",
  field: "interest_photo",
  meta: {
    junction_field: null,
    many_collection: "categories",
    many_field: "interest_photo",
    one_allowed_collections: null,
    one_collection: "directus_files",
    one_collection_field: null,
    one_deselect_action: "nullify",
    one_field: null,
    sort_field: null,
  },
  related_collection: "directus_files",
  schema: {
    column: "interest_photo",
    constraint_name: "categories_interest_photo_foreign",
    foreign_key_column: "id",
    foreign_key_schema: "public",
    foreign_key_table: "directus_files",
    on_delete: "SET NULL",
    on_update: "NO ACTION",
    table: "categories",
  },
};

function rels(...r: Record<string, unknown>[]) {
  const m = new Map<string, Record<string, unknown>[]>();
  for (const x of r) {
    const c = String(x.collection);
    m.set(c, [...(m.get(c) ?? []), x]);
  }
  return m;
}

const apply = (client: DirectusClient, dryRun = false) =>
  reconcileRelations({ relationsByCollection: rels(interestPhoto), client, opts: { dryRun }, sqlRunnerToken: TOKEN });

const migrationFk: Fk = {
  referenced_table: "directus_files",
  referenced_column: "id",
  constraint_name: "categories_interest_photo_foreign",
};

describe("relations: the FK survives the Directus write (lola-market-backend#3415)", () => {
  it("new column + FK by migration, schema-only relation, PATCH drops the FK → one apply re-adds it, verify clean", async () => {
    const t = fakeTarget({ patchDropsFk: true });
    t.fks.set("categories.interest_photo", { ...migrationFk }); // the migration's ALTER TABLE ADD CONSTRAINT

    const first = await apply(t.client);
    expect(first).toHaveLength(1);
    expect(first[0]!.action).toBe("updated");
    expect(first[0]!.reason).toMatch(/^meta\.many_collection.*; FK constraint missing in Postgres after the Directus write — re-added/);
    expect(t.writes).toEqual(["PATCH categories.interest_photo"]);
    expect(t.fks.get("categories.interest_photo")).toMatchObject({
      constraint_name: "categories_interest_photo_foreign",
      referenced_table: "directus_files",
    });
    expect(t.sql.find((q) => q.startsWith("ALTER TABLE"))).toMatch(/ON UPDATE NO ACTION ON DELETE SET NULL$/);

    // verify == apply --dry-run: nothing left to do.
    const verify = await apply(t.client, true);
    expect(verify.map((r) => r.action)).toEqual(["unchanged"]);
  });

  it("brand-new relation (no FK, no meta) → POST creates the FK → no extra ALTER, verify clean", async () => {
    const t = fakeTarget();
    const first = await apply(t.client);
    expect(first[0]).toMatchObject({ action: "created" });
    expect(first[0]!.reason).toBeUndefined();
    expect(t.sql.filter((q) => q.startsWith("ALTER TABLE"))).toHaveLength(0);
    // Up-front FK read + the post-write re-read.
    expect(t.sql.filter((q) => q.includes("table_constraints"))).toHaveLength(2);
    expect((await apply(t.client, true)).map((r) => r.action)).toEqual(["unchanged"]);
  });

  it("POST that leaves no FK → re-added in the same apply", async () => {
    const t = fakeTarget({ postCreatesFk: false });
    const first = await apply(t.client);
    expect(first[0]).toMatchObject({ action: "created" });
    expect(first[0]!.reason).toMatch(/re-added via ALTER TABLE ADD CONSTRAINT/);
    expect(t.fks.has("categories.interest_photo")).toBe(true);
    expect((await apply(t.client, true)).map((r) => r.action)).toEqual(["unchanged"]);
  });

  it("existing relation with its FK and matching meta is untouched: no write, no ALTER, one FK read", async () => {
    const t = fakeTarget({ patchDropsFk: true });
    t.fks.set("categories.interest_photo", { ...migrationFk });
    t.meta.set("categories.interest_photo", { ...interestPhoto.meta });
    const r = await apply(t.client);
    expect(r.map((x) => x.action)).toEqual(["unchanged"]);
    expect(t.writes).toEqual([]);
    expect(t.sql).toHaveLength(1);
    expect(t.sql[0]).toMatch(/table_constraints/);
    expect(t.fks.get("categories.interest_photo")).toEqual(migrationFk);
  });

  it("existing relation, meta drift only, Directus keeps the FK → PATCH, no ALTER", async () => {
    const t = fakeTarget({ patchDropsFk: false });
    t.fks.set("categories.interest_photo", { ...migrationFk });
    t.meta.set("categories.interest_photo", { ...interestPhoto.meta, one_deselect_action: "delete" });
    const r = await apply(t.client);
    expect(r[0]).toMatchObject({ action: "updated", reason: "meta.one_deselect_action: \"delete\" → \"nullify\"" });
    expect(t.writes).toEqual(["PATCH categories.interest_photo"]);
    expect(t.sql.filter((q) => q.startsWith("ALTER TABLE"))).toHaveLength(0);
    expect(t.fks.get("categories.interest_photo")).toEqual(migrationFk);
  });

  it("FK missing AND meta drift → ALTER, then PATCH (which drops it again), then re-add: one apply, verify clean", async () => {
    const t = fakeTarget({ patchDropsFk: true });
    t.meta.set("categories.interest_photo", { ...interestPhoto.meta, one_deselect_action: "delete" });
    const r = await apply(t.client);
    expect(r[0]!.action).toBe("updated");
    expect(r[0]!.reason).toMatch(/^FK constraint missing in Postgres — recreated.*; meta\.one_deselect_action.*; FK constraint missing in Postgres after the Directus write — re-added/);
    expect(t.sql.filter((q) => q.startsWith("ALTER TABLE"))).toHaveLength(2);
    expect((await apply(t.client, true)).map((x) => x.action)).toEqual(["unchanged"]);
  });

  it("PATCH drops the FK and the re-add fails → failed with the orphan count, not a silent 'updated'", async () => {
    const t = fakeTarget({ patchDropsFk: true, alterFails: true });
    t.fks.set("categories.interest_photo", { ...migrationFk });
    const r = await apply(t.client);
    expect(r[0]!.action).toBe("failed");
    expect(r[0]!.reason).toMatch(/after the Directus write — ALTER TABLE ADD CONSTRAINT failed: violates foreign key constraint — likely cause: 3 orphan row/);
  });

  it("dry run writes nothing and runs no post-write check", async () => {
    const t = fakeTarget({ patchDropsFk: true });
    t.fks.set("categories.interest_photo", { ...migrationFk });
    const r = await apply(t.client, true);
    expect(r[0]!.action).toBe("updated");
    expect(t.writes).toEqual([]);
    expect(t.sql).toHaveLength(1);
  });

  it("no SQL endpoint → PATCH still runs, no post-write FK queries (the #19 warning covers it)", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const t = fakeTarget({ patchDropsFk: true });
    t.fks.set("categories.interest_photo", { ...migrationFk });
    (t.client.postRaw as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      throw new Error("404 not found");
    });
    const r = await apply(t.client);
    expect(r[0]!.action).toBe("updated");
    expect(r[0]!.reason).not.toMatch(/re-added/);
    expect((t.client.postRaw as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    stderr.mockRestore();
  });
});
