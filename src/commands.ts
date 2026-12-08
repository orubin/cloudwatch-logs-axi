import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { AxiError } from "axi-sdk-js";
import { bool, num, parseArgs, str, type CommandSpec } from "./args.js";
import {
  fieldsText,
  groupErrors,
  hhmmss,
  parseEvent,
  parseTime,
  percentile,
  routeStats,
  bareIntegerUnits,
  bareLatencyMax,
  describeUnits,
  type LatencyUnit,
  type LogLine,
  type RawEvent,
} from "./logs.js";
import { plural, truncate } from "./util.js";

export const BIN = "cloudwatch-logs-axi";
type Out = Record<string, unknown>;

const AWS_FLAGS = { profile: "string", region: "string" } as const;
// Agents reach for the AWS CLI's names first, so --start / --end / --start-time / --end-time work too.
const TIME_FLAGS = { since: "string", until: "string", start: "string", end: "string", "start-time": "string", "end-time": "string" } as const;

export const SPECS = {
  groups: { name: "groups", flags: { prefix: "string", limit: "number", ...AWS_FLAGS }, maxPositionals: 0, usage: `${BIN} groups [--prefix <text>] [--limit <n>]` },
  search: {
    name: "search",
    flags: { ...TIME_FLAGS, pattern: "string", grep: "string", level: "string", limit: "number", scan: "number", full: "boolean", raw: "boolean", ...AWS_FLAGS },
    maxPositionals: 1,
    usage: `${BIN} search <log-group> [--since 1h] [--until <time>] [--pattern '<filter pattern>'] [--grep <text>] [--level ERROR] [--limit <n>] [--full] [--raw]`,
  },
  request: {
    name: "request",
    flags: { ...TIME_FLAGS, limit: "number", full: "boolean", raw: "boolean", ...AWS_FLAGS },
    maxPositionals: 2,
    usage: `${BIN} request <log-group> <id> [--since 24h] [--until <time>] [--limit <n>] [--full] [--raw]`,
  },
  errors: {
    name: "errors",
    flags: { ...TIME_FLAGS, warn: "boolean", limit: "number", scan: "number", raw: "boolean", full: "boolean", ...AWS_FLAGS },
    maxPositionals: 1,
    usage: `${BIN} errors <log-group> [--since 1h] [--until <time>] [--warn] [--limit <n>] [--scan <n>] [--raw] [--full]`,
  },
  routes: {
    name: "routes",
    flags: { ...TIME_FLAGS, pattern: "string", prefix: "string", sort: "string", limit: "number", scan: "number", "latency-unit": "string", "errors-only": "boolean", ...AWS_FLAGS },
    maxPositionals: 1,
    usage: `${BIN} routes <log-group> [--since 1h] [--until <time>] [--pattern '<filter pattern>'] [--prefix /api] [--sort count|errors|p95] [--latency-unit ns|us|ms|s] [--errors-only] [--limit <n>] [--scan <n>]`,
  },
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
    // FilterLogEvents is throttled per account (5/s by default): let the CLI back off instead of failing.
    const env = { AWS_RETRY_MODE: "adaptive", AWS_MAX_ATTEMPTS: "10", ...process.env };
    const child = spawn(exe, argv, { stdio: ["ignore", "pipe", "pipe"], env });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) =>
      // Naming the AWS CLI here is the fix itself: this tool reads logs through it.
      reject(new AxiError("the AWS CLI is not installed or not on PATH", "AWS_CLI_MISSING", ["Install AWS CLI v2 and put `aws` on PATH"])),
    );
    child.on("close", (code) => {
      if (code === 0) {
        try {
          resolve(out.trim() ? JSON.parse(out) : {});
        } catch {
          reject(new AxiError("unexpected response from AWS (not JSON)", "AWS_BAD_OUTPUT", ["Check that AWS CLI v2 is installed: `aws --version`"]));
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
  const code = /An error occurred \(([A-Za-z]+)\)/.exec(stderr)?.[1];
  if (code === "ThrottlingException" || code === "LimitExceededException") {
    return new AxiError("CloudWatch Logs is throttling requests even after retries", "AWS_THROTTLED", ["Narrow the window or wait a minute, then run again"]);
  }
  if (code === "InvalidParameterException") {
    return new AxiError("CloudWatch Logs rejected the request: check the filter pattern and the time window", "AWS_INVALID", ["Patterns: '\"exact phrase\"', '?a ?b', '{ $.status = 500 }'"]);
  }
  return new AxiError(`CloudWatch Logs request failed${code ? ` (${code})` : ""}`, "AWS_ERROR", ["Check the log group name, the time window and `--profile` / `--region`"]);
}

interface Window {
  start: number;
  end: number;
  label: string;
}

/** --since/--until or one of their aliases; two different values for the same end is a usage error. */
function timeFlag(p: { flags: Record<string, unknown> }, names: string[]): string | undefined {
  const given = names.map((n) => [n, p.flags[n]] as const).filter(([, v]) => typeof v === "string") as [string, string][];
  const values = [...new Set(given.map(([, v]) => v))];
  if (values.length > 1) {
    throw new AxiError(`${given.map(([n]) => `--${n}`).join(" and ")} disagree: pass one`, "VALIDATION_ERROR", ["Use --since and --until"]);
  }
  return values[0];
}

function windowFrom(p: { flags: Record<string, unknown> }, fallback: string): Window {
  return windowOf(timeFlag(p, ["since", "start", "start-time"]), timeFlag(p, ["until", "end", "end-time"]), fallback);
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

const PAGE = 10_000;

/** 4xx and 5xx status fields as JSON, as escaped JSON inside a shipper envelope, or as logfmt. */
const ERROR_STATUS_PATTERN = ['"status\\":4', '"status\\":5', '"status\\": 4', '"status\\": 5', '"status=4', '"status=5', '"status_code\\":4', '"status_code\\":5', '"statusCode\\":4', '"statusCode\\":5']
  .map((t) => `?${t}"`)
  .join(" ");

const SLICES = Math.max(1, Number(process.env.CWL_AXI_SLICES) || 3);

/**
 * Reads the window through filter-log-events and hands batches to `onBatch` in time order, oldest first.
 * The window is cut into up to 3 time slices fetched at once (FilterLogEvents allows about 5 calls a
 * second per account, so more would only be throttled), each paged with `--max-items` +
 * `--starting-token`. Later slices are held until the earlier ones are done, so order is kept.
 * Stops after `maxTotal` events in all.
 */
async function scanEvents(
  group: string,
  w: Window,
  pattern: string | undefined,
  maxTotal: number,
  o: AwsOpts,
  onBatch: (events: RawEvent[]) => void,
): Promise<{ scanned: number; capped: boolean }> {
  const span = w.end - w.start;
  const n = span >= 30 * 60_000 ? SLICES : 1;
  const bounds = Array.from({ length: n }, (_, i) => [w.start + Math.floor((span * i) / n), i === n - 1 ? w.end : w.start + Math.floor((span * (i + 1)) / n) - 1]);
  let scanned = 0;
  let capped = false;
  let next = 0; // the slice whose batches may be delivered now
  const held: RawEvent[][][] = bounds.map(() => []);
  const finished = bounds.map(() => false);
  const flush = () => {
    while (next < bounds.length) {
      for (const batch of held[next].splice(0)) onBatch(batch);
      if (!finished[next]) return;
      next += 1;
    }
  };
  await Promise.all(
    bounds.map(async ([start, end], i) => {
      let token: string | undefined;
      do {
        const size = Math.min(PAGE, maxTotal - scanned);
        if (size <= 0) {
          capped = true;
          break;
        }
        const args = ["logs", "filter-log-events", "--log-group-name", group, "--start-time", String(start), "--end-time", String(end), "--max-items", String(size)];
        if (pattern) args.push("--filter-pattern", pattern);
        if (token) args.push("--starting-token", token);
        const res = (await aws(args, o)) as { events?: RawEvent[]; NextToken?: string; nextToken?: string };
        const events = res.events ?? [];
        scanned += events.length;
        held[i].push(events);
        if (i === next) flush();
        token = res.NextToken ?? res.nextToken;
        if (token && scanned >= maxTotal) capped = true;
      } while (token && scanned < maxTotal);
      finished[i] = true;
      flush();
    }),
  );
  flush();
  return { scanned, capped };
}

async function filterEvents(group: string, w: Window, pattern: string | undefined, max: number, o: AwsOpts): Promise<{ events: RawEvent[]; capped: boolean }> {
  const args = ["logs", "filter-log-events", "--log-group-name", group, "--start-time", String(w.start), "--end-time", String(w.end), "--max-items", String(max + 1)];
  if (pattern) args.push("--filter-pattern", pattern);
  const res = (await aws(args, o)) as { events?: RawEvent[] };
  const events = res.events ?? [];
  return { events: events.slice(0, max), capped: events.length > max };
}

/** What --grep searches: the app's own line (unwrapped, unescaped) and its rendered fields, unredacted, lowercased. */
function grepHaystack(e: RawEvent): string {
  const l = parseEvent(e, false);
  let inner = e.message ?? "";
  let compact = "";
  try {
    const o = JSON.parse(inner.trim()) as { log?: unknown };
    if (typeof o.log === "string") inner = o.log;
    // The same line as compact JSON, so `"status":502` matches however the logger spaced it.
    compact = JSON.stringify(JSON.parse(inner.trim()));
  } catch {
    // not JSON: the message is the line
  }
  return `${inner}\n${compact}\n${l.msg} ${l.text ?? ""} ${fieldsText(l.fields, 100_000)}`.toLowerCase();
}

/** `token failed` -> `%[tT][oO][kK][eE][nN] [fF]...%` (CloudWatch regex patterns are case-sensitive), or undefined if not plain words. */
export function grepPattern(text: string): string | undefined {
  // ASCII letters, digits, space, dot, dash and underscore only: anything JSON may escape in the raw envelope
  // (non-ASCII as \u, "/" as \/, quotes) would make a regex on the raw message miss lines, so it scans locally.
  if (!/^[A-Za-z0-9 _.-]{3,80}$/.test(text)) return undefined;
  const body = [...text].map((c) => (/[a-zA-Z]/.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : /[.]/.test(c) ? "\\." : c)).join("");
  return `%${body}%`;
}

function requireGroup(p: { positionals: string[] }, spec: CommandSpec): string {
  const g = p.positionals[0];
  if (!g) throw new AxiError("a log group is required", "VALIDATION_ERROR", [`Usage: ${spec.usage}`, `Run \`${cmd()} groups\` to list them`]);
  return g;
}

let cut = false;
function row(l: LogLine, full: boolean) {
  const text = l.text ?? [l.msg, fieldsText(l.fields, full ? 100_000 : 240)].filter(Boolean).join(" | ");
  const t = full ? { text, truncated: false } : truncate(text, 400);
  if (t.truncated || (!full && fieldsText(l.fields, 100_000).length > 240)) cut = true;
  return { time: hhmmss(l.time), source: l.source, level: l.level || "-", text: t.text };
}
const fullHint = (cmdline: string) => (cut ? [`Some lines are cut: run \`${cmdline} --full\` for complete lines`] : []);

// ---------------------------------------------------------------------------

export async function home(): Promise<Out> {
  const o: AwsOpts = { profile: process.env.AWS_PROFILE, region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION };
  const out: Out = {};
  try {
    const id = (await aws(["sts", "get-caller-identity"], o)) as { Account?: string; Arn?: string };
    out.account = id.Account ?? "?";
    out.identity = (id.Arn ?? "").split("/").slice(0, 2).join("/") || "?";
  } catch (e) {
    const err = e as AxiError;
    out.account = err.code === "AWS_AUTH" ? `not signed in (${err.message})` : `unknown (${err.message})`;
    out.help = err.code === "AWS_AUTH"
      ? [`Run \`aws sso login${o.profile ? ` --profile ${o.profile}` : ""}\`, then \`${cmd()}\` again`, `Or pick a profile: \`${cmd()} groups --profile <name> --region <region>\``]
      : err.suggestions;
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
  const w = windowFrom(p, "1h");
  const limit = num(p, "limit", 50);
  const level = str(p, "level")?.toUpperCase();
  const grep = str(p, "grep")?.toLowerCase();
  const raw = bool(p, "raw");
  // Walk the whole window (CloudWatch pages oldest first) and keep the newest matches, so "latest
  // last" holds. --grep matches the unredacted line, so an id the user typed still finds its lines.
  let lines: LogLine[] = [];
  let matched = 0;
  // Plain-word --grep text also goes to CloudWatch as a case-insensitive regex, so only candidate lines
  // travel; text with quotes or punctuation can differ between the raw envelope and the parsed line,
  // so it keeps the exact local scan.
  const serverPattern = str(p, "pattern") ?? (grep ? grepPattern(str(p, "grep")!) : undefined);
  const { capped } = await scanEvents(group, w, serverPattern, num(p, "scan", 200_000), o, (batch) => {
    for (const e of batch) {
      if (grep && !grepHaystack(e).includes(grep)) continue;
      const l = parseEvent(e, !raw);
      if (level && l.level !== level) continue;
      matched += 1;
      lines.push(l);
      if (lines.length > limit * 2) lines = lines.slice(-limit);
    }
  });
  lines = lines.slice(-limit);
  const scope = [str(p, "pattern") && `pattern ${str(p, "pattern")}`, level && `level ${level}`, grep && `grep "${grep}"`].filter(Boolean).join(", ");
  if (!lines.length) return `search: 0 matching log lines in ${group}${scope ? ` (${scope})` : ""}, ${w.label}${capped ? " (PARTIAL: the scan stopped before the end of the window; narrow it or raise --scan)" : ""}`;
  const shown = lines;
  const out: Out = {
    group,
    window: w.label,
    count: `${shown.length} of ${matched}${capped ? "+" : ""} matching lines${scope ? ` (${scope})` : ""}, latest last${capped ? " (PARTIAL: the scan stopped before the end of the window)" : ""}`,
    lines: shown.map((l) => row(l, bool(p, "full"))),
  };
  const help: string[] = [...fullHint(`${cmd()} search ${group} ...`)];
  if (capped || matched > limit) help.push(`More lines exist: narrow with \`--pattern\`, \`--since\` / \`--until\`, or raise \`--limit\``);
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
  const w = windowFrom(p, "24h");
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
  const rh = [...fullHint(`${cmd()} request ${group} ${id}`)];
  if (capped) rh.push(`These are the first ${lines.length} lines in time: more mention it. Raise \`--limit\` or move \`--since\` later`);
  if (rh.length) out.help = rh;
  return out;
}

export async function errors(args: string[]): Promise<Out | string> {
  const p = parseArgs(args, SPECS.errors);
  const group = requireGroup(p, SPECS.errors);
  const o = awsOpts(p);
  const w = windowFrom(p, "1h");
  const scan = num(p, "scan", 200_000);
  const levels = bool(p, "warn") ? ["ERROR", "WARN"] : ["ERROR"];
  // A broad server-side filter keeps the scan small; levels are then checked on the parsed line.
  const pattern = bool(p, "warn")
    ? "?ERROR ?error ?Error ?ERR ?err ?WARN ?warn ?Warn ?panic ?PANIC ?Panic ?FATAL ?fatal ?Fatal ?Exception ?Traceback ?CRITICAL ?critical ?Critical"
    : "?ERROR ?error ?Error ?ERR ?err ?panic ?PANIC ?Panic ?FATAL ?fatal ?Fatal ?Exception ?Traceback ?CRITICAL ?critical ?Critical";
  const lines: LogLine[] = [];
  const { capped } = await scanEvents(group, w, pattern, scan, o, (batch) => {
    for (const e of batch) {
      const l = parseEvent(e, !bool(p, "raw"));
      if (levels.includes(l.level)) lines.push(l);
    }
  });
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
    example: row(gs[0].example, bool(p, "full")),
  };
  const help = [...fullHint(`${cmd()} errors ${group} ...`), `Run \`${cmd()} search ${group} --level ERROR --grep "<words from a cause>"\` for the lines of one group`];
  if (gs.length > limit) help.push(`Run with \`--limit ${gs.length}\` for all groups`);
  out.help = help;
  return out;
}

export async function routes(args: string[]): Promise<Out | string> {
  const p = parseArgs(args, SPECS.routes);
  const group = requireGroup(p, SPECS.routes);
  const o = awsOpts(p);
  const w = windowFrom(p, "1h");
  const scan = num(p, "scan", 500_000);
  const sort = str(p, "sort") ?? "errors";
  if (!["count", "errors", "p95"].includes(sort)) throw new AxiError(`unknown --sort "${sort}"`, "VALIDATION_ERROR", ["Use count, errors or p95"]);
  const unit = str(p, "latency-unit") as LatencyUnit | undefined;
  if (unit && !["ns", "us", "ms", "s"].includes(unit)) throw new AxiError(`unknown --latency-unit "${unit}"`, "VALIDATION_ERROR", ["Use ns, us, ms or s"]);
  const errorsOnly = bool(p, "errors-only");
  const lines: LogLine[] = [];
  // --errors-only asks CloudWatch for 4xx/5xx lines only (JSON, escaped JSON inside an envelope, logfmt),
  // which skips the health checks and successes that make up most of a window; statuses are re-checked here.
  const pattern = str(p, "pattern") ?? (errorsOnly ? ERROR_STATUS_PATTERN : '"status"');
  const { capped } = await scanEvents(group, w, pattern, scan, o, (batch) => {
    // Keep only what route stats need: a parsed line per request, nothing else.
    for (const e of batch) {
      const l = parseEvent(e, true);
      if (l.fields.path !== undefined || l.fields.route !== undefined || l.fields.uri !== undefined || l.fields.url !== undefined) lines.push(l);
    }
  });
  let stats = routeStats(lines, unit);
  if (errorsOnly) stats = stats.filter((s) => s.s4xx + s.s5xx > 0);
  const prefix = str(p, "prefix");
  if (prefix) stats = stats.filter((s) => s.route.replace(/^[A-Z]+ /, "").startsWith(prefix));
  const limit = num(p, "limit", 20);
  if (!stats.length && errorsOnly) return `routes: 0 error responses (4xx/5xx) in ${group}, ${w.label}`;
  if (!stats.length) return `routes: 0 request lines with a path and status in ${group}, ${w.label}${str(p, "pattern") ? "" : ' (searched lines containing "status"; pass --pattern to change it)'}`;
  const total = stats.reduce((n, s) => n + s.count, 0);
  const p95 = (s: (typeof stats)[number]) => percentile(s.latencies, 95) ?? 0;
  stats.sort((a, b) =>
    sort === "count" ? b.count - a.count : sort === "p95" ? p95(b) - p95(a) : b.s5xx - a.s5xx || b.s4xx - a.s4xx || b.count - a.count,
  );
  const ms = (v: number | undefined) => (v === undefined ? null : v < 10 ? Math.round(v * 100) / 100 : Math.round(v));
  if (errorsOnly) {
    const e4 = stats.reduce((n, s) => n + s.s4xx, 0);
    const e5 = stats.reduce((n, s) => n + s.s5xx, 0);
    stats.sort((a, b) => b.s5xx - a.s5xx || b.s4xx - a.s4xx);
    const outE: Out = {
      group,
      window: w.label,
      count: `${e5 + e4} error responses on ${plural(stats.length, "route")}: ${e5} 5xx, ${e4} 4xx${capped ? ` (PARTIAL: stopped after ${scan} lines)` : ""}`,
      routes: stats.slice(0, limit).map((s) => ({ route: s.route, http5xx: s.s5xx, http4xx: s.s4xx })),
      help: [`Totals, success counts and latency need the full scan: run without --errors-only`],
    };
    if (stats.length > limit) (outE.help as string[]).push(`Run with \`--limit ${stats.length}\` for every route`);
    return outE;
  }
  const out: Out = {
    group,
    window: w.label,
    count: `${total} requests on ${plural(stats.length, "route")}, ${stats.reduce((n, s) => n + s.s5xx, 0)} 5xx, ${stats.reduce((n, s) => n + s.s4xx, 0)} 4xx${capped ? ` (PARTIAL: stopped after ${scan} lines; narrow the window, raise --scan, or exclude noise like --pattern '"status" -"health"')` : ""}`,
    routes: stats.slice(0, limit).map((s) => ({ route: s.route, count: s.count, http5xx: s.s5xx, http4xx: s.s4xx, p50_ms: ms(percentile(s.latencies, 50)), p95_ms: ms(percentile(s.latencies, 95)) })),
    latency_unit: unit ? `${unit} (--latency-unit)` : `${describeUnits(bareIntegerUnits(lines)) || "units taken from the field names"}; pass --latency-unit if wrong`,
  };
  // A whole field under 0.1 ms as nanoseconds is more likely milliseconds: say so, do not change the figures.
  const smallFields = unit ? [] : [...bareLatencyMax(lines)].filter(([, max]) => max < 100_000).map(([k]) => k);
  const help: string[] = [];
  if (smallFields.length) help.push(`${smallFields.join(", ")} never reaches 0.1 ms as nanoseconds: if the values are milliseconds, run again with \`--latency-unit ms\``);
  if (stats.length > limit) help.push(`Run with \`--limit ${stats.length}\` for every route`);
  help.push(`Run \`${cmd()} search ${group} --grep "<route>" --since <window>\` for one route's lines`);
  out.help = help;
  return out;
}
