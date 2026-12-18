import type { Scope } from "./context.js";
import type { Policy } from "./policy.js";
import { extendedCliCommand } from "./cli-extended.js";

/**
 * Central tool -> scope matrix (pattern: ARC-1 ACTION_POLICY). Every registered tool must have an entry;
 * a test fails otherwise. The scope is the user right needed to call the tool at all. Inside the tool
 * the tenant ceiling (DSP_ALLOW_* / tenants.json policy) and Datasphere's own authorizations still apply.
 */
export const TOOL_SCOPES: Readonly<Record<string, Scope>> = Object.freeze({
  // Session / housekeeping
  auth_status: "read",
  login_interactive: "read",
  logout: "read",
  clear_cache: "read",
  warm_cache: "read",
  test_connection: "read",
  get_current_user: "read",
  list_tenants: "read",
  // Catalog + consumption
  list_spaces: "read",
  get_space_info: "read",
  get_space_assets: "read",
  list_catalog_assets: "read",
  get_asset_details: "read",
  search_catalog: "read",
  get_analytical_model: "read",
  get_analytical_fields: "read",
  get_analytical_service: "read",
  query_analytical_model: "read",
  list_relational_entities: "read",
  get_relational_metadata: "read",
  query_relational_entity: "read",
  count_relational_entity: "read",
  // Monitoring (read)
  get_task_log_history: "read",
  get_task_log: "read",
  get_task_log_v2: "read",
  list_replication_flows: "read",
  get_replication_flow_status: "read",
  get_replication_flow_run_details: "read",
  get_replication_flow_object_messages: "read",
  get_space_runs_in_window: "read",
  get_task_consent: "read",
  search_api_discovery: "read",
  list_connections: "read",
  get_connection: "read",
  validate_connection: "read",
  list_table_names: "read",
  list_folders: "read",
  prepare_object_copy: "read",
  read_object: "read",
  validate_analytic_model: "read",
  validate_view: "read",
  audit_model_data: "read",
  get_object_deploy_status: "read",
  validate_csv_for_local_table: "read",
  prepare_table_preview_view: "read",
  datasphere_cli_status: "read",
  cli_list_connections: "read",
  cli_get_connection: "read",
  cli_validate_connection: "read",
  // Generic CLI runner: read at tool level; write/delete commands need the matching scope (see cliArgsScopes).
  datasphere_cli_run: "read",
  // Tenant-wide administration data
  list_certificates: "admin",
  list_users: "admin",
  get_user: "admin",
  // Running / controlling tasks and replication flows
  run_task_chain: "task-run",
  retry_task_chain: "task-run",
  cancel_task_chain: "task-run",
  control_replication_flow: "task-run",
  control_replication_flow_object: "task-run",
  // Connections carry credentials
  cli_create_connection: "connections",
  cli_edit_connection: "connections",
  // Repository writes
  create_folder: "write",
  move_objects_to_folder: "write",
  update_object: "write",
});

export function toolScope(name: string): Scope {
  const scope = TOOL_SCOPES[name];
  if (!scope) throw new Error(`Tool '${name}' has no entry in the tool policy matrix (fail closed).`);
  return scope;
}

const CLI_WRITE_ACTIONS = new Set(["create", "update", "move-to-folder", "edit"]);

/** Scopes a datasphere_cli_run argument list needs beyond `read`. */
export function cliArgsScopes(args: unknown): Scope[] {
  if (!Array.isArray(args)) return [];
  // Extended CLI commands (users, roles, dbusers, marketplace, tasks, ...) always need "admin", plus the
  // operation scope for writes and deletes. Checked first: spaces connections delete is an extended command.
  const extended = extendedCliCommand(args);
  if (extended) {
    if (extended.spec.op === "delete") return ["admin", "delete"];
    if (extended.spec.op === "write") return ["admin", "write"];
    return ["admin"];
  }
  const [group, second, third] = args.map((a) => (typeof a === "string" ? a : ""));
  if (group === "spaces" && second === "connections") {
    return CLI_WRITE_ACTIONS.has(third) ? ["write", "connections"] : [];
  }
  if (group === "objects") {
    if (third === "delete") return ["delete"];
    if (CLI_WRITE_ACTIONS.has(third)) return ["write"];
  }
  return [];
}

/** True when the call can change tenant state (needs an explicit tenant when several are configured). */
export function toolMayWrite(name: string, args: Record<string, unknown> | undefined): boolean {
  const scope = toolScope(name);
  if (scope !== "read" && scope !== "admin") return true;
  if (name === "datasphere_cli_run") return cliArgsScopes(args?.args).some((s) => s !== "admin");
  return false;
}

/** Scopes a concrete call needs: the tool's scope plus, for the generic CLI runner, the command's scopes. */
export function requiredScopes(name: string, args: Record<string, unknown> | undefined): Scope[] {
  const scopes = new Set<Scope>([toolScope(name)]);
  if (name === "datasphere_cli_run") for (const s of cliArgsScopes(args?.args)) scopes.add(s);
  return [...scopes];
}

export type EffectivePolicyInput = Readonly<{
  tenantPolicy: Policy;
  scopes: readonly Scope[];
  tool: string;
  /** Aggregated multi-tenant route: read-only by design (ARC-1 ADR-0006). */
  readOnlyRoute?: boolean;
  /** HTTP caller on a tenant whose Datasphere identity is a shared token: read-only (plan phase 2). */
  sharedIdentityOverHttp?: boolean;
}>;

/**
 * Server ceiling (tenant policy) AND user scopes AND route/identity restrictions. Roles can only narrow
 * the tenant policy, never widen it. Datasphere's own authorization is the third, independent gate.
 */
export function effectivePolicy(input: EffectivePolicyInput): Policy {
  const base = input.tenantPolicy;
  const has = new Set(input.scopes);
  const toolScopeName = toolScope(input.tool);
  // Task runs and connection writes use the "write" operation internally but have their own scope.
  const writeScope: Scope = toolScopeName === "task-run" ? "task-run" : toolScopeName === "connections" ? "connections" : "write";
  const locked = Boolean(input.readOnlyRoute || input.sharedIdentityOverHttp);
  return Object.freeze({
    ...base,
    read: base.read && has.has("read"),
    write: base.write && has.has(writeScope) && !locked,
    delete: base.delete && has.has("delete") && !locked,
    // Extended CLI commands are administration: tenant switch AND the admin scope (roles only narrow).
    extendedCli: base.extendedCli && has.has("admin"),
  });
}
