export type ParameterValue = string | number | boolean;

/** EDM types whose URL literals are written without quotes (OData V4 ABNF; SAP KBA 3435969). */
const UNQUOTED_TYPES: Readonly<Record<string, RegExp>> = Object.freeze({
  "Edm.Byte": /^\+?\d+$/,
  "Edm.SByte": /^[+-]?\d+$/,
  "Edm.Int16": /^[+-]?\d+$/,
  "Edm.Int32": /^[+-]?\d+$/,
  "Edm.Int64": /^[+-]?\d+$/,
  "Edm.Decimal": /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/,
  "Edm.Double": /^([+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?|-?INF|NaN)$/,
  "Edm.Single": /^([+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?|-?INF|NaN)$/,
  "Edm.Boolean": /^(true|false)$/,
  "Edm.Date": /^-?\d{4,}-\d{2}-\d{2}$/,
  "Edm.DateTimeOffset": /^-?\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,12})?)?(Z|[+-]\d{2}:\d{2})$/i,
  "Edm.TimeOfDay": /^\d{2}:\d{2}(:\d{2}(\.\d{1,12})?)?$/,
  "Edm.Guid": /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
});

/** True if `edmType` is written unquoted in an OData URL. */
export function isUnquotedEdmType(edmType: string | undefined): boolean {
  return Boolean(edmType && edmType in UNQUOTED_TYPES);
}

/**
 * One URL-encoded OData literal for a key/parameter segment.
 * - Edm.String and unknown EDM types: '...' with single quotes doubled.
 * - Numeric, Boolean, Date, DateTimeOffset, TimeOfDay, Guid: unquoted; the value is validated so it cannot
 *   escape the segment.
 * - No type known (no $metadata entry): JS numbers/booleans unquoted, strings quoted (previous behaviour).
 * The literal is percent-encoded, so #, ?, %, /, &, + and spaces cannot change the URL structure.
 */
export function formatODataLiteral(name: string, value: ParameterValue, edmType?: string): string {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error(`Parameter '${name}': ${value} is not a valid number.`);
  }
  const text = String(value);
  let literal: string;
  if (edmType && isUnquotedEdmType(edmType)) {
    if (!UNQUOTED_TYPES[edmType].test(text)) {
      throw new Error(`Parameter '${name}' expects ${edmType}; '${text.slice(0, 60)}' is not a valid ${edmType} literal.`);
    }
    literal = text;
  } else if (!edmType && typeof value !== "string") {
    literal = text;
  } else {
    literal = `'${text.replace(/'/g, "''")}'`;
  }
  return encodeURIComponent(literal);
}

/**
 * Path segment for a parameterized entity: `Entity(P1=<lit>,P2=<lit>)/Set`. Only the entity name, the
 * parameter names and the literals are encoded - never the parentheses, separators or the navigation.
 * `types` maps parameter names to EDM types from $metadata.
 */
export function buildParameterizedEntityPath(
  entitySetName: string,
  parameters: Record<string, ParameterValue>,
  types: Record<string, string | undefined> = {},
  navigation = "Set",
): string {
  const parts = Object.entries(parameters).map(
    ([key, value]) => `${encodeURIComponent(key)}=${formatODataLiteral(key, value, types[key])}`,
  );
  return `${encodeURIComponent(entitySetName)}(${parts.join(",")})/${encodeURIComponent(navigation)}`;
}

/**
 * SSRF guard for client-supplied @odata.nextLink values. Relative links resolve against `baseUrl`; the result
 * must have exactly the origin (protocol, host, port) of `baseUrl`, no user info or fragment, and a
 * (normalized) path below `allowedPathPrefix`.
 */
export function validateNextLink(nextLink: string, baseUrl: string, allowedPathPrefix: string): URL {
  const reject = (why: string): never => {
    throw new Error(`Safeguard: next_link rejected (${why}). Pass the @odata.nextLink returned by the previous call of this tool for the same space/asset.`);
  };
  if (typeof nextLink !== "string" || !nextLink.trim() || /[\u0000-\u001f\\]/.test(nextLink)) reject("invalid value");
  const base = new URL(baseUrl);
  let url: URL;
  try {
    url = new URL(nextLink.trim(), base);
  } catch {
    return reject("not a URL");
  }
  if (url.username || url.password) reject("user info is not allowed");
  if (url.protocol !== base.protocol) reject("protocol differs from the tenant URL");
  if (url.host !== base.host || url.origin !== base.origin) reject("host differs from the tenant URL");
  if (url.hash) reject("fragment is not allowed");
  if (!allowedPathPrefix.endsWith("/") || !url.pathname.startsWith(allowedPathPrefix)) reject("path is outside the selected asset");
  return url;
}

/** Absolute form of a returned @odata.nextLink (relative links resolve against the request URL). */
export function absoluteNextLink(nextLink: unknown, requestUrl: string): string | undefined {
  if (typeof nextLink !== "string" || !nextLink) return undefined;
  try {
    return new URL(nextLink, requestUrl).toString();
  } catch {
    return undefined;
  }
}

export function requireSpaceAsset(
  spaceId?: string,
  assetId?: string,
  defaults?: { spaceId?: string; assetId?: string },
): { spaceId: string; assetId: string } {
  const space = spaceId?.trim() || defaults?.spaceId?.trim();
  const asset = assetId?.trim() || defaults?.assetId?.trim();
  if (!space || !asset) {
    throw new Error(
      "space_id and asset_id are required (or set DSP_SPACE_ID and DSP_ASSET_ID in .env).",
    );
  }
  return { spaceId: space, assetId: asset };
}
