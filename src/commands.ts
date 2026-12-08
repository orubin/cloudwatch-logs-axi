import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { AxiError, installSessionStartHooks, sessionStartHookStatus } from "axi-sdk-js";
import { bool, num, parseArgs, str, type CommandSpec } from "./args.js";
import {
  fieldsText,
  groupErrors,
  hhmmss,
  parseEvent,
  parseTime,
  percentile,
  routeStats,
  type LogLine,
  type RawEvent,
} from "./logs.js";
import { plural, truncate } from "./util.js";

export const BIN = "cloudwatch-logs-axi";
type Out = Record<string, unknown>;

const AWS_FLAGS = { profile: "string", region: "string" } as const;

export const SPECS = {
  groups: { name: "groups", flags: { prefix: "string", limit: "number", ...AWS_FLAGS }, maxPositionals: 0, usage: `${BIN} groups [--prefix <text>] [--limit <n>]` },
  search: {
    name: "search",
    flags: { since: "string", until: "string", pattern: "string", grep: "string", level: "string", limit: "number", full: "boolean", raw: "boolean", ...AWS_FLAGS },
    maxPositionals: 1,
    usage: `${BIN} search <log-group> [--since 1h] [--until <time>] [--pattern '<filter pattern>'] [--grep <text>] [--level ERROR] [--limit <n>] [--full] [--raw]`,
  },
  request: {
    name: "request",
    flags: { since: "string", until: "string", limit: "number", full: "boolean", raw: "boolean", ...AWS_FLAGS },
    maxPositionals: 2,
    usage: `${BIN} request <log-group> <id> [--since 24h] [--until <time>] [--limit <n>] [--full] [--raw]`,
  },
  errors: {
    name: "errors",
    flags: { since: "string", until: "string", warn: "boolean", limit: "number", scan: "number", raw: "boolean", ...AWS_FLAGS },
    maxPositionals: 1,
    usage: `${BIN} errors <log-group> [--since 1h] [--until <time>] [--warn] [--limit <n>] [--scan <n>] [--raw]`,
  },
  routes: {
    name: "routes",
    flags: { since: "string", until: "string", pattern: "string", prefix: "string", sort: "string", limit: "number", scan: "number", ...AWS_FLAGS },
    maxPositionals: 1,
    usage: `${BIN} routes <log-group> [--since 1h] [--until <time>] [--pattern '<filter pattern>'] [--prefix /api] [--sort count|errors|p95] [--limit <n>] [--scan <n>]`,
  },
  setup: { name: "setup", flags: { project: "boolean" }, maxPositionals: 1, usage: `${BIN} setup hooks [--project]` },
} satisfies Record<string, CommandSpec>;

// ---------------------------------------------------------------------------

let cached: string | undefined;
export function cmd(): string {
  if (cached) return cached;
  const self = process.argv[1] ? safeRealpath(process.argv[1]) : undefined;
  cached = BIN;
  if (self) {
    const onPath = (process.env.PATH ?? "").split(delimiter).some((d) => d && safeRealpath(join(d, BIN)) === self);
    if (!onPath) cached = self.includes("'") ? `node "${self}"` : `node '${self}'`;
  }
  return cached;
}

function safeRealpath(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The aws CLI, read-only calls only.

interface AwsOpts {
  profile?: string;
  region?: string;
}

function awsOpts(p: { flags: Record<string, unknown> }): AwsOpts {
  return {
    profile: typeof p.flags.profile === "string" ? p.flags.profile : process.env.AWS_PROFILE,
    region: typeof p.flags.region === "string" ? p.flags.region : process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION,
  };
}

function scopeFlags(o: AwsOpts): string {
  return [o.profile ? `--profile ${o.profile}` : "", o.region ? `--region ${o.region}` : ""].filter(Boolean).join(" ");
}

/** Runs `aws <args> --output json`. Set CWL_AXI_AWS to use another binary (the tests use a fake). */
export function aws(args: string[], o: AwsOpts): Promise<unknown> {
  const full = [...args, "--output", "json", "--no-cli-pager"];
  if (o.profile) full.push("--profile", o.profile);
  if (o.region) full.push("--region", o.region);
  const bin = process.env.CWL_AXI_AWS || "aws";
  // A JavaScript stand-in (the tests' fake) runs through node, which also works on Windows.
  const [exe, argv] = /\.(mjs|cjs|js)$/.test(bin) ? [process.execPath, [bin, ...full]] : [bin, full];
  return new Promise((resolve, reject) => {
    const child = spawn(exe, argv, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) =>
      reject(new AxiError(`cannot run the aws CLI: ${e.message}`, "AWS_CLI_MISSING", ["Install AWS CLI v2 and put `aws` on PATH"])),
    );
    child.on("close", (code) => {
      if (code === 0) {
        try {
          resolve(out.trim() ? JSON.parse(out) : {});
        } catch {
          reject(new AxiError("the aws CLI returned output that is not JSON", "AWS_BAD_OUTPUT", ["Check `aws --version` (v2 is needed)"]));
        }
        return;
      }
      reject(translateAwsError(err, o));
    });
  });
}

function translateAwsError(stderr: string, o: AwsOpts): AxiError {
  const first = stderr.trim().split("\n").filter(Boolean).pop() ?? "unknown error";
  const login = o.profile ? `aws sso login --profile ${o.profile}` : "aws sso login";
  if (/Token has expired|SSO session|ExpiredToken|refresh failed|UnauthorizedSSOToken|Unable to locate credentials|credentials/i.test(stderr)) {
    return new AxiError("AWS credentials are missing or expired", "AWS_AUTH", [`Run \`${login}\` (a person has to finish it in the browser), then try again`]);
  }
  if (/ResourceNotFoundException/.test(stderr)) {
    return new AxiError("that log group does not exist in this account and region", "NOT_FOUND", [`Run \`${cmd()} groups --prefix <start of the name>\` ${scopeFlags(o)}`.trim()]);
  }
  if (/AccessDenied|not authorized/i.test(stderr)) {
    return new AxiError("this AWS identity may not read these logs", "AWS_DENIED", ["Use a profile with logs:FilterLogEvents and logs:DescribeLogGroups (`--profile <name>`)"]);
  }
  if (/region/i.test(stderr) && /must specify|could not be found|NoRegion/i.test(stderr)) {
    return new AxiError("no AWS region set", "AWS_REGION", ["Pass `--region <region>` or set AWS_REGION"]);
  }
  return new AxiError(`aws: ${first.slice(0, 300)}`, "AWS_ERROR", ["Check the log group name, the time window and `--profile` / `--region`"]);
}

interface Window {
  start: number;
  end: number;
  label: string;
}

function windowOf(since: string | undefined, until: string | undefined, fallback: string): Window {
  const now = Date.now();
  const start = parseTime(since ?? fallback, now);
  const end = until ? parseTime(until, now) : now;
  if (start === undefined) throw new AxiError(`cannot read --since "${since}"`, "VALIDATION_ERROR", ["Use 15m, 2h, 3d, an ISO time like 2026-01-05T10:00:00Z, or epoch ms"]);
  if (end === undefined) throw new AxiError(`cannot read --until "${until}"`, "VALIDATION_ERROR", ["Use 15m, 2h, 3d, an ISO time, or epoch ms"]);
  if (start >= end) throw new AxiError("the window is empty: --since is not before --until", "VALIDATION_ERROR", ["Swap them, or widen --since"]);
  const iso = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");
  return { start, end, label: `${iso(start)} to ${iso(end)} UTC` };
}

async function filterEvents(group: string, w: Window, pattern: string | undefined, max: number, o: AwsOpts): Promise<{ events: RawEvent[]; capped: boolean }> {
  const args = ["logs", "filter-log-events", "--log-group-name", group, "--start-time", String(w.start), "--end-time", String(w.end), "--max-items", String(max + 1)];
  if (pattern) args.push("--filter-pattern", pattern);
  const res = (await aws(args, o)) as { events?: RawEvent[] };
  const events = res.events ?? [];
  return { events: events.slice(0, max), capped: events.length > max };
}

function requireGroup(p: { positionals: string[] }, spec: CommandSpec): string {
  const g = p.positionals[0];
  if (!g) throw new AxiError("a log group is required", "VALIDATION_ERROR", [`Usage: ${spec.usage}`, `Run \`${cmd()} groups\` to list them`]);
  return g;
}

function row(l: LogLine, full: boolean) {
  const text = l.text ?? [l.msg, fieldsText(l.fields, full ? 100_000 : 240)].filter(Boolean).join(" | ");
  return { time: hhmmss(l.time), source: l.source, level: l.level || "-", text: full ? text : truncate(text, 400).text };
}

// ---------------------------------------------------------------------------

export async function home(): Promise<Out> {
  const o: AwsOpts = { profile: process.env.AWS_PROFILE, region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION };
  const out: Out = {};
  try {
    const id = (await aws(["sts", "get-caller-identity"], o)) as { Account?: string; Arn?: string };
    out.account = id.Account ?? "?";
    out.identity = (id.Arn ?? "").split("/").slice(0, 2).join("/") || "?";
  } catch (e) {
    out.account = `not signed in (${(e as AxiError).message})`;
    out.help = [`Run \`aws sso login${o.profile ? ` --profile ${o.profile}` : ""}\`, then \`${cmd()}\` again`, `Or pick a profile: \`${cmd()} groups --profile <name> --region <region>\``];
    return out;
  }
  out.profile = o.profile ?? "(default)";
  out.region = o.region ?? "(from the profile)";
  out.help = [
    `Run \`${cmd()} groups --prefix <text>\` to find a log group`,
    `Run \`${cmd()} errors <log-group> --since 1h\` for errors grouped by cause`,
    `Run \`${cmd()} request <log-group> <request or record id>\` for everything one request logged`,
  ];
  return out;
}

export async function groups(args: string[]): Promise<Out | string> {
  const p = parseArgs(args, SPECS.groups);
  const o = awsOpts(p);
  const limit = num(p, "limit", 50);
  const a = ["logs", "describe-log-groups", "--max-items", String(limit + 1)];
  if (str(p, "prefix")) a.push("--log-group-name-prefix", str(p, "prefix")!);
  const res = (await aws(a, o)) as { logGroups?: { logGroupName: string; storedBytes?: number; retentionInDays?: number }[] };
  const list = res.logGroups ?? [];
  if (!list.length) return `groups: 0 log groups${str(p, "prefix") ? ` starting with "${str(p, "prefix")}"` : ""} ${scopeFlags(o)}`.trim();
  const out: Out = {
    count: list.length > limit ? `first ${limit} (more exist)` : String(list.length),
    groups: list.slice(0, limit).map((g) => ({ name: g.logGroupName, stored: mb(g.storedBytes), retention: g.retentionInDays ? `${g.retentionInDays}d` : "forever" })),
  };
  if (list.length > limit) out.help = [`Run with \`--limit ${limit * 4}\` or narrow with \`--prefix\``];
  return out;
}

function mb(bytes: number | undefined): string {
  if (!bytes) return "0";
  if (bytes < 1e6) return `${Math.round(bytes / 1e3)} KB`;
  if (bytes < 1e9) return `${Math.round(bytes / 1e6)} MB`;
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

export async function search(args: string[]): Promise<Out | string> {
  const p = parseArgs(args, SPECS.search);
  const group = requireGroup(p, SPECS.search);
  const o = awsOpts(p);
  const w = windowOf(str(p, "since"), str(p, "until"), "1h");
  const limit = num(p, "limit", 50);
  const level = str(p, "level")?.toUpperCase();
  const grep = str(p, "grep")?.toLowerCase();
  // --grep and --level filter after parsing, so scan more than we show.
  const scan = grep || level ? Math.max(limit * 20, 1000) : limit;
  const { events, capped } = await filterEvents(group, w, str(p, "pattern"), scan, o);
  let lines = events.map((e) => parseEvent(e, !bool(p, "raw")));
  if (level) lines = lines.filter((l) => l.level === level);
  if (grep) lines = lines.filter((l) => JSON.stringify(l).toLowerCase().includes(grep));
  const scope = [str(p, "pattern") && `pattern ${str(p, "pattern")}`, level && `level ${level}`, grep && `grep "${grep}"`].filter(Boolean).join(", ");
  if (!lines.length) return `search: 0 matching log lines in ${group}${scope ? ` (${scope})` : ""}, ${w.label}`;
  const shown = lines.slice(-limit);
  const out: Out = {
    group,
    window: w.label,
    count: `${shown.length} of ${lines.length}${capped ? "+" : ""} matching lines${scope ? ` (${scope})` : ""}, latest last`,
    lines: shown.map((l) => row(l, bool(p, "full"))),
  };
  const help: string[] = [];
  if (capped || lines.length > limit) help.push(`More lines exist: narrow with \`--pattern\`, \`--since\` / \`--until\`, or raise \`--limit\``);
  help.push(`Run \`${cmd()} errors ${group} --since <window>\` for errors grouped by cause`);
  out.help = help;
  return out;
}

export async function request(args: string[]): Promise<Out | string> {
  const p = parseArgs(args, SPECS.request);
  const group = requireGroup(p, SPECS.request);
  const id = p.positionals[1];
  if (!id) throw new AxiError("an id is required: a request id, trace id or record id", "VALIDATION_ERROR", [`Usage: ${SPECS.request.usage}`]);
  const o = awsOpts(p);
  const w = windowOf(str(p, "since"), str(p, "until"), "24h");
  const limit = num(p, "limit", 100);
  const { events, capped } = await filterEvents(group, w, `"${id.replace(/"/g, "")}"`, limit, o);
  if (!events.length) return `request: 0 log lines mention "${id}" in ${group}, ${w.label}`;
  const lines = events.map((e) => parseEvent(e, !bool(p, "raw"))).sort((a, b) => a.time - b.time);
  const errors = lines.filter((l) => l.level === "ERROR").length;
  const warns = lines.filter((l) => l.level === "WARN").length;
  const span = lines.at(-1)!.time - lines[0].time;
  const out: Out = {
    id,
    group,
    summary: `${plural(lines.length, "line")}${capped ? "+" : ""} from ${new Date(lines[0].time).toISOString().slice(0, 23)}Z over ${span < 1000 ? `${span}ms` : `${(span / 1000).toFixed(1)}s`}, ${plural(errors, "error")}, ${plural(warns, "warning")}, sources: ${[...new Set(lines.map((l) => l.source))].join(", ")}`,
    lines: lines.map((l) => row(l, bool(p, "full"))),
  };
  if (capped) out.help = [`More lines mention it: raise \`--limit\` or narrow \`--since\` / \`--until\``];
  return out;
}

export async function errors(args: string[]): Promise<Out | string> {
  const p = parseArgs(args, SPECS.errors);
  const group = requireGroup(p, SPECS.errors);
  const o = awsOpts(p);
  const w = windowOf(str(p, "since"), str(p, "until"), "1h");
  const scan = num(p, "scan", 5000);
  const levels = bool(p, "warn") ? ["ERROR", "WARN"] : ["ERROR"];
  // A broad server-side filter keeps the scan small; levels are then checked on the parsed line.
  const pattern = bool(p, "warn") ? '?ERROR ?error ?WARN ?warn ?Error ?Warn ?panic ?FATAL' : "?ERROR ?error ?Error ?panic ?FATAL ?Exception";
  const { events, capped } = await filterEvents(group, w, pattern, scan, o);
  const lines = events.map((e) => parseEvent(e, !bool(p, "raw"))).filter((l) => levels.includes(l.level));
  if (!lines.length) return `errors: 0 ${levels.join("/")} lines in ${group}, ${w.label}${capped ? ` (scanned the first ${scan} candidate lines)` : ""}`;
  const gs = groupErrors(lines);
  const limit = num(p, "limit", 15);
  const out: Out = {
    group,
    window: w.label,
    count: `${plural(lines.length, `${levels.join("/")} line`)} in ${plural(gs.length, "group")}${capped ? ` (scan stopped at ${scan} candidates: narrow the window for exact counts)` : ""}`,
    groups: gs.slice(0, limit).map((g, i) => ({
      group: i + 1,
      count: g.count,
      first: hhmmss(g.first),
      last: hhmmss(g.last),
      sources: g.sources.size,
      cause: g.key,
    })),
    example: row(gs[0].example, false),
  };
  const help = [`Run \`${cmd()} search ${group} --level ERROR --grep "<words from a cause>"\` for the lines of one group`];
  if (gs.length > limit) help.push(`Run with \`--limit ${gs.length}\` for all groups`);
  out.help = help;
  return out;
}

export async function routes(args: string[]): Promise<Out | string> {
  const p = parseArgs(args, SPECS.routes);
  const group = requireGroup(p, SPECS.routes);
  const o = awsOpts(p);
  const w = windowOf(str(p, "since"), str(p, "until"), "1h");
  const scan = num(p, "scan", 20000);
  const sort = str(p, "sort") ?? "errors";
  if (!["count", "errors", "p95"].includes(sort)) throw new AxiError(`unknown --sort "${sort}"`, "VALIDATION_ERROR", ["Use count, errors or p95"]);
  const { events, capped } = await filterEvents(group, w, str(p, "pattern") ?? '"status"', scan, o);
  let stats = routeStats(events.map((e) => parseEvent(e, true)));
  const prefix = str(p, "prefix");
  if (prefix) stats = stats.filter((s) => s.route.replace(/^[A-Z]+ /, "").startsWith(prefix));
  if (!stats.length) return `routes: 0 request lines with a path and status in ${group}, ${w.label}${str(p, "pattern") ? "" : ' (searched lines containing "status"; pass --pattern to change it)'}`;
  const total = stats.reduce((n, s) => n + s.count, 0);
  const key = (s: (typeof stats)[number]) => (sort === "count" ? s.count : sort === "p95" ? (percentile(s.latencies, 95) ?? 0) : s.s5xx * 1e6 + s.s4xx * 1e3 + s.count);
  stats.sort((a, b) => key(b) - key(a));
  const limit = num(p, "limit", 20);
  const ms = (v: number | undefined) => (v === undefined ? null : v < 10 ? Math.round(v * 100) / 100 : Math.round(v));
  const out: Out = {
    group,
    window: w.label,
    count: `${total} requests on ${plural(stats.length, "route")}, ${stats.reduce((n, s) => n + s.s5xx, 0)} 5xx, ${stats.reduce((n, s) => n + s.s4xx, 0)} 4xx${capped ? ` (scan stopped at ${scan} lines: narrow the window for exact counts)` : ""}`,
    routes: stats.slice(0, limit).map((s) => ({ route: s.route, count: s.count, http5xx: s.s5xx, http4xx: s.s4xx, p50_ms: ms(percentile(s.latencies, 50)), p95_ms: ms(percentile(s.latencies, 95)) })),
  };
  const help: string[] = [];
  if (stats.length > limit) help.push(`Run with \`--limit ${stats.length}\` for every route`);
  help.push(`Run \`${cmd()} search ${group} --grep "<route>" --since <window>\` for one route's lines`);
  out.help = help;
  return out;
}

export async function setup(args: string[]): Promise<Out> {
  const p = parseArgs(args, SPECS.setup);
  if (p.positionals[0] !== "hooks") throw new AxiError(`unknown setup target "${p.positionals[0] ?? ""}"`, "VALIDATION_ERROR", [`Run \`${cmd()} setup hooks\``]);
  const self = (process.argv[1] ?? "").replace(/\\/g, "/");
  if (self.endsWith(`/plugin/${BIN}.mjs`)) return { setup: "nothing to do: the Claude Code plugin already loads this tool's skill" };
  const scope = bool(p, "project") ? "project" : "user";
  const errs: string[] = [];
  await installSessionStartHooks({ scope, marker: BIN, binaryNames: [BIN], distEntrypoints: [`dist/bin/${BIN}.js`], onError: (m) => errs.push(m) });
  const status = sessionStartHookStatus({ scope, marker: BIN });
  const installed = [status.claude, status.codex, status.opencode].filter((s) => s.installed).length;
  if (!installed) throw new AxiError(`no session hook was installed (${scope} scope)`, "SETUP_FAILED", [...errs.slice(0, 3), `Install the CLI globally first: \`npm i -g ${BIN}\``]);
  return {
    setup: `session hooks installed or already up to date in ${installed} of 3 agents (${scope} scope)`,
    claude: status.claude.installed ? status.claude.path : "not installed",
    codex: status.codex.installed ? status.codex.path : "not installed",
    opencode: status.opencode.installed ? status.opencode.path : "not installed",
  };
}
