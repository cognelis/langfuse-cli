import type { ApiOperation, JsonValue } from "./contracts/types";
import { CliError } from "./errors";

// Only offer the shortcut when the active contract supplies both bounds.
export function timeWindow(operation: ApiOperation) {
  if (operation.method !== "GET" || operation.parameters.some(p => p.cliName === "since" || p.cliAliases?.includes("since"))) return;
  const params = operation.parameters.filter(p => p.location === "query" && p.kind === "string");
  for (const suffix of ["StartTime", "Timestamp", "UpdatedAt"]) {
    const from = params.find(p => p.name === "from" + suffix);
    const to = params.find(p => p.name === "to" + suffix);
    if (from && to) return { from, to };
  }
}

function endTime(value: JsonValue, flag: string): number {
  const match = typeof value === "string" && /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (match && Number.isFinite(Date.parse(value)) && new Date(match[1]).toISOString().slice(0, 10) === match[1]) {
    return Date.parse(value);
  }
  throw new CliError(`--${flag} with --since needs an ISO timestamp with a timezone and at most millisecond precision`);
}

export function setTimeWindow(operation: ApiOperation, query: Record<string, JsonValue>, since: string) {
  const window = timeWindow(operation);
  if (!window) throw new CliError("--since requires a GET operation with paired time filters");
  const { from, to } = window;
  if (query[from.name] !== undefined) throw new CliError(`Use either --since or --${from.cliName}`);
  const duration = /^([1-9]\d*)(s|m|h|d)$/.exec(since);
  if (!duration) throw new CliError("--since expects a positive duration such as 30s, 15m, 1h or 7d");
  const scale: Record<string, number> = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  const ms = Number(duration[1]) * scale[duration[2]];
  const end = query[to.name] === undefined ? Date.now() : endTime(query[to.name], to.cliName);
  const start = new Date(end - ms);
  if (!Number.isSafeInteger(ms) || !Number.isFinite(start.getTime()) || start.getUTCFullYear() < 1) {
    throw new CliError("--since is outside the supported date range");
  }
  query[from.name] = start.toISOString();
  query[to.name] ??= new Date(end).toISOString();
}
