/**
 * Real (tenant-backed) AuditAdapter for audit_model_data. Read-only: definitions come from the guarded CLI read
 * (readObjectExport, with DSP_ALLOW_READ / read prefix safeguards), data from the analytical / relational consumption
 * OData helpers of datasphere.ts (same authorization, caching and SSRF guards as the query tools).
 */

import {
  countRelationalEntity,
  getAnalyticalFields,
  getRelationalMetadataForEntity,
  queryAnalyticalModel,
  queryRelationalEntity,
  type QueryResult,
} from "./datasphere.js";
import { readObjectExport } from "./object-ops.js";
import { relationalApply, toODataFilter, type AuditAdapter, type AuditFieldInfo, type AuditRows, type AuditTarget } from "./model-audit.js";

type Map = Record<string, unknown>;
const isMap = (v: unknown): v is Map => v !== null && typeof v === "object" && !Array.isArray(v);
const NUMERIC_EDM = new Set(["Edm.Decimal", "Edm.Double", "Edm.Single", "Edm.Int16", "Edm.Int32", "Edm.Int64", "Edm.Byte", "Edm.SByte"]);

/** Follow @odata.nextLink until `top` rows are collected. */
async function collect(first: () => Promise<QueryResult>, next: (link: string) => Promise<QueryResult>, top: number): Promise<AuditRows> {
  let page = await first();
  const rows = [...page.rows] as Record<string, unknown>[];
  for (let i = 0; page.next_link && rows.length < top && i < 100; i++) {
    page = await next(page.next_link);
    rows.push(...(page.rows as Record<string, unknown>[]));
  }
  return { rows: rows.slice(0, top), truncated: rows.length > top || Boolean(page.next_link) };
}

const names = (list: unknown): string[] =>
  Array.isArray(list) ? list.map((x) => (typeof x === "string" ? x : isMap(x) && typeof x.name === "string" ? x.name : undefined)).filter((x): x is string => !!x) : [];

export function createODataAuditAdapter(): AuditAdapter {
  const analytical = (t: AuditTarget, select: string, filter: string | undefined, top: number) =>
    collect(
      () => queryAnalyticalModel({ spaceId: t.spaceId, assetId: t.name, select, filter, top }),
      (link) => queryAnalyticalModel({ spaceId: t.spaceId, assetId: t.name, nextLink: link }),
      top,
    );
  const relational = (t: AuditTarget, options: { select?: string; filter?: string; apply?: string }, top: number) =>
    collect(
      () => queryRelationalEntity({ spaceId: t.spaceId, assetId: t.name, entityName: t.name, ...options, top }),
      (link) => queryRelationalEntity({ spaceId: t.spaceId, assetId: t.name, entityName: t.name, nextLink: link }),
      top,
    );

  return {
    async readDefinition(spaceId, technicalName, objectTypes) {
      let lastError: unknown;
      for (const objectType of objectTypes) {
        try {
          const payload = await readObjectExport(objectType, spaceId, technicalName);
          if (isMap(payload) && isMap(payload.definitions) && Object.keys(payload.definitions).length) return { objectType, payload };
        } catch (e) {
          lastError = e;
        }
      }
      if (lastError) throw lastError;
      return undefined;
    },

    async describeFields(target): Promise<AuditFieldInfo | undefined> {
      if (target.endpoint === "analytical") {
        const fields = await getAnalyticalFields({ spaceId: target.spaceId, assetId: target.name });
        return { measures: names(fields.measures), dimensions: names(fields.dimensions) };
      }
      const meta = await getRelationalMetadataForEntity({ spaceId: target.spaceId, assetId: target.name, entityName: target.name });
      const columns = Array.isArray(meta.columns) ? meta.columns.filter(isMap) : [];
      const keys = new Set(names(meta.keys));
      return {
        measures: columns.filter((c) => typeof c.type === "string" && NUMERIC_EDM.has(c.type) && !keys.has(String(c.name))).map((c) => String(c.name)),
        dimensions: columns.filter((c) => !(typeof c.type === "string" && NUMERIC_EDM.has(c.type)) || keys.has(String(c.name))).map((c) => String(c.name)),
      };
    },

    async aggregate(target, { groupBy, measures, filter, top }) {
      if (target.endpoint === "analytical") {
        // Analytic models aggregate over the selected dimensions automatically.
        return analytical(target, [...groupBy, ...measures].join(","), filter ? toODataFilter(filter) : undefined, top);
      }
      return relational(target, { apply: relationalApply(groupBy, measures, filter) }, top);
    },

    async rows(target, { columns, filter, top }) {
      if (target.endpoint !== "relational") throw new Error("Row-level records need the relational consumption endpoint.");
      return relational(target, { select: columns.join(","), filter: filter ? toODataFilter(filter) : undefined }, top);
    },

    async count(target, filter) {
      if (target.endpoint !== "relational") throw new Error("Row counts need the relational consumption endpoint.");
      const result = await countRelationalEntity({ spaceId: target.spaceId, assetId: target.name, entityName: target.name, filter: filter ? toODataFilter(filter) : undefined });
      const value = (result as { count?: number | string }).count;
      return typeof value === "number" ? value : typeof value === "string" ? Number(value) : undefined;
    },
  };
}
