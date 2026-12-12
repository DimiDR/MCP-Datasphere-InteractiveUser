import { appendFileSync, chmodSync, existsSync } from "node:fs";

/**
 * Structured audit events (pattern: ARC-1 src/server/audit.ts). Every event carries requestId, user and
 * tenant where known. Secrets are redacted centrally before any sink sees the event.
 */
export type AuditEventName =
  | "server_start"
  | "tool_call_start"
  | "tool_call_end"
  | "auth_failed"
  | "auth_scope_denied"
  | "safety_blocked"
  | "rate_limited"
  | "token_refresh"
  | "connect_started"
  | "connect_completed"
  | "connect_failed"
  | "consent_missing"
  | "logout"
  | "extended_cli_command"
  | "oauth_facade_dcr"
  | "oauth_facade_callback"
  | "oauth_facade_token";

export type AuditEvent = {
  event: AuditEventName;
  level?: "info" | "warn" | "error";
  requestId?: string;
  user?: string;
  principalKind?: string;
  clientAgent?: string;
  tenant?: string;
  tool?: string;
  [key: string]: unknown;
};

export type AuditRecord = AuditEvent & { timestamp: string; level: "info" | "warn" | "error" };
export type AuditSink = (record: AuditRecord) => void;

const sinks = new Set<AuditSink>();

const SECRET_KEY = /(token|secret|password|passwd|authorization|credential|api[_-]?key|cookie|code_verifier|assertion|private[_-]?key)/i;
const JWT = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const INLINE = /("?(?:access_token|refresh_token|client_secret|password)"?\s*[:=]\s*"?)[^"\s,}&]+/gi;
const MAX_STRING = 500;
const MAX_DEPTH = 6;

/** Deep-redact secrets by key name and by value pattern; truncate long strings. */
export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    const cleaned = value.replace(JWT, "[REDACTED_JWT]").replace(BEARER, "$1 [REDACTED]").replace(INLINE, "$1[REDACTED]");
    return cleaned.length > MAX_STRING ? `${cleaned.slice(0, MAX_STRING)}…[${cleaned.length - MAX_STRING} more chars]` : cleaned;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[…]";
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_KEY.test(key) && child !== undefined && child !== null && typeof child !== "boolean"
      ? "[REDACTED]"
      : redact(child, depth + 1);
  }
  return out;
}

export function audit(event: AuditEvent): void {
  if (!sinks.size) return;
  const record = { timestamp: new Date().toISOString(), ...(redact(event) as AuditEvent), level: event.level ?? "info" } as AuditRecord;
  for (const sink of sinks) {
    try { sink(record); } catch { /* an audit sink must never break a tool call */ }
  }
}

export function addAuditSink(sink: AuditSink): () => void {
  sinks.add(sink);
  return () => { sinks.delete(sink); };
}

export function stderrSink(): AuditSink {
  return (record) => { process.stderr.write(`${JSON.stringify(record)}\n`); };
}

/** JSON lines, file mode 0600. */
export function fileSink(path: string): AuditSink {
  return (record) => {
    const fresh = !existsSync(path);
    appendFileSync(path, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    if (fresh) { try { chmodSync(path, 0o600); } catch { /* best effort on Windows */ } }
  };
}

/** DSP_AUDIT = off | stderr | file | both. Default: off for stdio (backwards compatible), stderr for HTTP. */
export function configureAuditFromEnv(transport: "stdio" | "http-streamable", env: NodeJS.ProcessEnv = process.env): string {
  const mode = env.DSP_AUDIT?.trim() || (transport === "stdio" ? "off" : "stderr");
  if (!["off", "stderr", "file", "both"].includes(mode)) throw new Error("DSP_AUDIT must be off, stderr, file or both.");
  sinks.clear();
  if (mode === "stderr" || mode === "both") sinks.add(stderrSink());
  if (mode === "file" || mode === "both") {
    const path = env.DSP_AUDIT_FILE?.trim();
    if (!path) throw new Error("DSP_AUDIT=file|both requires DSP_AUDIT_FILE.");
    sinks.add(fileSink(path));
  }
  return mode;
}
