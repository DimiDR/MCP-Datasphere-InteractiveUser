/**
 * Replication flow delta safeguard.
 *
 * In SAP Datasphere a replication task with load type "Initial and Delta" polls the source every
 * `deltaCheckInterval` seconds. 0 means "replicate continuously": the flow never idles and keeps pulling
 * from the source system (e.g. S/4HANA CDS extraction), which loads the source and consumes capacity.
 * This guard rejects payloads (create/update) and start/resume actions whose delta interval is below a
 * configured minimum. It is independent of DSP_ALLOW_WRITE_OBJECT_PREFIXES and always active unless
 * DSP_MIN_DELTA_INTERVAL_SECONDS=0.
 */

const DEFAULT_MIN_SECONDS = 3600;

export function minDeltaIntervalSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DSP_MIN_DELTA_INTERVAL_SECONDS?.trim();
  if (!raw) return DEFAULT_MIN_SECONDS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 86_400) {
    throw new Error("DSP_MIN_DELTA_INTERVAL_SECONDS must be an integer between 0 (guard disabled) and 86400.");
  }
  return n;
}

/** Load types that never run delta polling. Anything else is treated as delta-capable (fail closed). */
const INITIAL_ONLY = new Set(["INITIAL", "INITIAL_ONLY", "INITIALONLY"]);
const KNOWN_TRIGGERS = new Set(["ON_DELTA_INTERVAL"]);

type Map = Record<string, unknown>;
const isMap = (v: unknown): v is Map => v !== null && typeof v === "object" && !Array.isArray(v);

function intervalValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

export type DeltaViolation = { flow: string; path: string; problem: string };

/** Inspect every flow in a `replicationflows` payload. Returns all violations (empty = OK). */
export function replicationDeltaViolations(payload: unknown, minSeconds = minDeltaIntervalSeconds()): DeltaViolation[] {
  if (minSeconds === 0) return [];
  if (!isMap(payload) || !isMap(payload.replicationflows)) return [];
  const violations: DeltaViolation[] = [];
  for (const [flow, definition] of Object.entries(payload.replicationflows)) {
    if (!isMap(definition)) continue;
    const contents = isMap(definition.contents) ? definition.contents : undefined;
    const base = `/replicationflows/${flow}/contents`;

    // Any explicit deltaCheckInterval anywhere in the flow (task, task settings, flow settings) must respect the minimum.
    const walk = (node: unknown, path: string) => {
      if (Array.isArray(node)) { node.forEach((child, i) => walk(child, `${path}/${i}`)); return; }
      if (!isMap(node)) return;
      for (const [key, child] of Object.entries(node)) {
        if (/^deltaCheckInterval$/i.test(key)) {
          const seconds = intervalValue(child);
          if (seconds === undefined) violations.push({ flow, path: `${path}/${key}`, problem: `non-numeric value ${JSON.stringify(child)}` });
          else if (seconds < minSeconds) {
            violations.push({ flow, path: `${path}/${key}`, problem: `${seconds}s is below the minimum of ${minSeconds}s${seconds === 0 ? " (0 = continuous replication)" : ""}` });
          }
        } else {
          walk(child, `${path}/${key}`);
        }
      }
    };
    walk(contents, base);

    const trigger = contents?.deltaLoadTrigger;
    const tasks = Array.isArray(contents?.replicationTasks) ? contents.replicationTasks : [];
    const deltaTasks = tasks.filter((task) => isMap(task) && !INITIAL_ONLY.has(String(task.loadType ?? "").toUpperCase()));
    if (deltaTasks.length && trigger !== undefined && !KNOWN_TRIGGERS.has(String(trigger))) {
      violations.push({ flow, path: `${base}/deltaLoadTrigger`, problem: `unverified trigger '${String(trigger)}' (only ON_DELTA_INTERVAL is allowed)` });
    }
    const flowDefault = intervalValue(isMap(contents?.replicationTaskSetting) ? contents.replicationTaskSetting.deltaCheckInterval : undefined);
    tasks.forEach((task, i) => {
      if (!isMap(task) || INITIAL_ONLY.has(String(task.loadType ?? "").toUpperCase())) return;
      // A delta task without an explicit interval relies on an unknown backend default.
      // (A present but non-numeric value was already reported by the walk above.)
      if (task.deltaCheckInterval === undefined && flowDefault === undefined) {
        violations.push({
          flow,
          path: `${base}/replicationTasks/${i}/deltaCheckInterval`,
          problem: `missing for delta task '${String(task.name ?? i)}' (loadType ${String(task.loadType ?? "unset")})`,
        });
      }
    });
  }
  return violations;
}

export function assertReplicationDelta(payload: unknown, context: string, minSeconds = minDeltaIntervalSeconds()): void {
  const violations = replicationDeltaViolations(payload, minSeconds);
  if (!violations.length) return;
  const lines = violations.slice(0, 20).map((v) => `- ${v.flow}: ${v.path}: ${v.problem}`).join("\n");
  throw new Error(
    `Safeguard: ${context} blocked - replication flow delta interval too short.\n${lines}\n` +
    `Set "deltaCheckInterval" (seconds) on every delta replication task to >= ${minSeconds} (e.g. 3600 = 1 hour), ` +
    `or use loadType INITIAL_ONLY. 0 means continuous replication and keeps pulling from the source system. ` +
    `The minimum is configured by DSP_MIN_DELTA_INTERVAL_SECONDS (0 disables this guard).`,
  );
}
