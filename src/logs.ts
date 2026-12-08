/** One CloudWatch event, unwrapped and parsed. */
export interface LogLine {
  /** Event time, ms since epoch. */
  time: number;
  /** Short source: Kubernetes pod name when present, else the log stream name. */
  source: string;
  level: string;
  msg: string;
  /** Remaining structured fields (already redacted). */
  fields: Record<string, unknown>;
  /** The raw message when it was not JSON (already redacted). */
  text?: string;
}

export interface RawEvent {
  timestamp?: number;
  message?: string;
  logStreamName?: string;
}

const LEVEL_KEYS = ["level", "lvl", "severity", "levelname", "log.level"];
const MSG_KEYS = ["msg", "message", "event"];
const TIME_KEYS = ["time", "ts", "timestamp", "@timestamp"];

/**
 * Parses an event. Unwraps Kubernetes log shippers (fluent-bit, fluentd, Vector): their envelope
 * holds the container's line under `log` (or `message`), plus `kubernetes.pod_name`.
 */
export function parseEvent(e: RawEvent, redact = true): LogLine {
  const time = e.timestamp ?? 0;
  let source = shortStream(e.logStreamName ?? "");
  let body: unknown = tryJson(e.message ?? "");
  if (isObject(body)) {
    const k8s = body.kubernetes;
    if (isObject(k8s) && typeof k8s.pod_name === "string") source = k8s.pod_name;
    const inner = typeof body.log === "string" ? body.log : undefined;
    if (inner !== undefined) {
      const parsed = tryJson(inner.trim());
      body = isObject(parsed) ? parsed : inner.trim();
    }
  }
  if (!isObject(body)) {
    const text = String(body ?? "").trim();
    return { time, source, level: guessLevel(text), msg: "", fields: {}, text: redact ? redactText(text) : text };
  }
  const fields: Record<string, unknown> = {};
  let level = "";
  let msg = "";
  for (const [k, v] of Object.entries(body)) {
    const key = k.toLowerCase();
    if (!level && LEVEL_KEYS.includes(key) && typeof v === "string") level = v.toUpperCase();
    else if (!msg && MSG_KEYS.includes(key) && typeof v === "string") msg = v;
    else if (TIME_KEYS.includes(key) || key === "stream" || key === "_p" || key === "kubernetes") continue;
    else fields[k] = redact ? redactValue(k, v) : v;
  }
  return { time, source, level: normalizeLevel(level), msg: redact ? redactText(msg) : msg, fields };
}

function tryJson(s: string): unknown {
  if (!s.startsWith("{")) return s;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function shortStream(stream: string): string {
  // fluent-bit names streams like `<pod>_<ns>_<container>-<hash>`: keep the pod part.
  const first = stream.split(/[_/]/).find(Boolean) ?? stream;
  return first.length > 60 ? `${first.slice(0, 57)}...` : first;
}

function normalizeLevel(l: string): string {
  if (/^(WARN|WARNING)$/.test(l)) return "WARN";
  if (/^(ERR|ERROR|FATAL|CRITICAL|PANIC)$/.test(l)) return "ERROR";
  return l;
}

function guessLevel(text: string): string {
  if (/\b(ERROR|FATAL|PANIC|Exception)\b|\bpanic:|\bTraceback\b/.test(text)) return "ERROR";
  if (/\bWARN(ING)?\b/.test(text)) return "WARN";
  return "";
}

// ---------------------------------------------------------------------------
// Redaction: logs of real systems carry people's data. On by default.

const RULES: [RegExp, string][] = [
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "<jwt>"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <token>"],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<email>"],
  // Israeli mobile and landline numbers, local or +972 form.
  [/(?<![\d-])(?:\+972[-\s]?|0)(?:[23489]|5\d|7\d)[-\s]?\d{3}[-\s]?\d{4}(?![\d-])/g, "<phone>"],
  // 9-digit Israeli ID numbers (teudat zehut) standing alone.
  [/(?<![\w.:-])\d{9}(?![\w.:-])/g, "<id-number>"],
  // Card-like digit runs.
  [/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g, "<card>"],
];

const SECRET_KEY = /pass(word)?|secret|token|authorization|cookie|api[-_]?key|session/i;
const PERSONAL_KEY = /^(email|phone|mobile|id_?number|national_?id|tz|first_?name|last_?name|full_?name|address|birth_?date|dob)$/i;

export function redactText(text: string): string {
  let out = text;
  for (const [re, repl] of RULES) out = out.replace(re, repl);
  return out;
}

export function redactValue(key: string, v: unknown): unknown {
  if (SECRET_KEY.test(key)) return "<secret>";
  if (PERSONAL_KEY.test(key)) return "<personal>";
  if (typeof v === "string") return redactText(v);
  if (Array.isArray(v)) return v.map((x) => redactValue("", x));
  if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactValue(k, x)]));
  return v;
}

// ---------------------------------------------------------------------------
// Rendering one line compactly.

export function fieldsText(fields: Record<string, unknown>, limit = 240): string {
  const parts = Object.entries(fields).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
  const s = parts.join(" ");
  return s.length > limit ? `${s.slice(0, limit)}...` : s;
}

export function hhmmss(ms: number): string {
  return new Date(ms).toISOString().slice(11, 23);
}

// ---------------------------------------------------------------------------
// Errors grouped by cause.

export interface ErrorGroup {
  key: string;
  count: number;
  first: number;
  last: number;
  sources: Set<string>;
  example: LogLine;
}

export function errorKey(l: LogLine): string {
  const err = l.fields.error ?? l.fields.err ?? l.fields.Error ?? "";
  const base = `${l.msg || l.text || ""}${err ? ` | ${typeof err === "string" ? err : JSON.stringify(err)}` : ""}`;
  return base
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<hex>")
    .replace(/\d+(\.\d+)?/g, "N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
}

export function groupErrors(lines: LogLine[]): ErrorGroup[] {
  const map = new Map<string, ErrorGroup>();
  for (const l of lines) {
    const key = errorKey(l);
    const g = map.get(key);
    if (g) {
      g.count += 1;
      g.first = Math.min(g.first, l.time);
      g.last = Math.max(g.last, l.time);
      g.sources.add(l.source);
    } else {
      map.set(key, { key, count: 1, first: l.time, last: l.time, sources: new Set([l.source]), example: l });
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count || b.last - a.last);
}

// ---------------------------------------------------------------------------
// HTTP request lines: per-route counts, error rates and latency.

const PATH_KEYS = ["path", "route", "uri", "url", "endpoint"];
const STATUS_KEYS = ["status", "status_code", "statuscode", "code", "http_status"];
const METHOD_KEYS = ["method", "http_method", "verb"];
const LATENCY_KEYS = ["latency", "duration", "elapsed", "latency_ms", "duration_ms", "took", "response_time"];

export interface RouteStat {
  route: string;
  count: number;
  s4xx: number;
  s5xx: number;
  latencies: number[];
}

function pick(fields: Record<string, unknown>, keys: string[]): unknown {
  for (const [k, v] of Object.entries(fields)) if (keys.includes(k.toLowerCase())) return v;
  return undefined;
}

/** `/api/v1/orders/123/items/9f8e...` -> `/api/v1/orders/:id/items/:id`, query dropped. */
export function normalizeRoute(path: string): string {
  return (path.split("?")[0] ?? "")
    .split("/")
    .map((seg) =>
      /^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(seg) || /^[0-9a-f]{16,}$/i.test(seg) || /^[A-Z]{1,4}\d{6,}$/.test(seg)
        ? ":id"
        : seg,
    )
    .join("/");
}

/**
 * Latency in milliseconds. Go's time.Duration in JSON is integer nanoseconds; keys ending in _ms are ms;
 * strings like "12.3ms" or "1.2s" are parsed; other plain numbers are taken as ms.
 */
export function latencyMs(key: string, v: unknown): number | undefined {
  if (typeof v === "string") {
    const m = /^([\d.]+)\s*(ns|µs|us|ms|s)$/.exec(v.trim());
    if (!m) return undefined;
    const n = Number(m[1]);
    return { ns: n / 1e6, "µs": n / 1e3, us: n / 1e3, ms: n, s: n * 1000 }[m[2] as "ns"];
  }
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  if (/_ms$/i.test(key)) return v;
  if (/_s$|seconds/i.test(key)) return v * 1000;
  if (Number.isInteger(v) && v >= 100_000) return v / 1e6; // integer nanoseconds (Go time.Duration)
  return v;
}

/**
 * One unit per latency field for the whole sample: integer values with any above 1e5 mean Go's
 * time.Duration (nanoseconds), so a fast 80000ns request is 0.08ms, not 80 seconds.
 */
function latencyUnits(lines: LogLine[]): Map<string, "ns" | "auto"> {
  const seen = new Map<string, { ints: boolean; big: boolean }>();
  for (const l of lines) {
    for (const [k, v] of Object.entries(l.fields)) {
      if (!LATENCY_KEYS.includes(k.toLowerCase()) || typeof v !== "number") continue;
      const s = seen.get(k) ?? { ints: true, big: false };
      if (!Number.isInteger(v)) s.ints = false;
      if (v > 1e5) s.big = true;
      seen.set(k, s);
    }
  }
  return new Map([...seen].map(([k, s]) => [k, s.ints && s.big && !/_ms$|_s$|seconds/i.test(k) ? "ns" : "auto"]));
}

export function routeStats(lines: LogLine[]): RouteStat[] {
  const map = new Map<string, RouteStat>();
  const units = latencyUnits(lines);
  for (const l of lines) {
    const path = pick(l.fields, PATH_KEYS);
    const status = Number(pick(l.fields, STATUS_KEYS));
    if (typeof path !== "string" || !Number.isFinite(status) || status < 100 || status > 599) continue;
    const method = pick(l.fields, METHOD_KEYS);
    const route = `${typeof method === "string" ? `${method.toUpperCase()} ` : ""}${normalizeRoute(path)}`;
    let s = map.get(route);
    if (!s) {
      s = { route, count: 0, s4xx: 0, s5xx: 0, latencies: [] };
      map.set(route, s);
    }
    s.count += 1;
    if (status >= 500) s.s5xx += 1;
    else if (status >= 400) s.s4xx += 1;
    const latKey = Object.keys(l.fields).find((k) => LATENCY_KEYS.includes(k.toLowerCase()));
    const raw = latKey ? l.fields[latKey] : undefined;
    const ms = latKey === undefined ? undefined : units.get(latKey) === "ns" && typeof raw === "number" ? raw / 1e6 : latencyMs(latKey, raw);
    if (ms !== undefined) s.latencies.push(ms);
  }
  return [...map.values()];
}

export function percentile(values: number[], p: number): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

// ---------------------------------------------------------------------------
// Time windows.

/** `15m`, `2h`, `3d`, an ISO time, or epoch ms -> epoch ms. Relative values count back from `now`. */
export function parseTime(v: string, now = Date.now()): number | undefined {
  const rel = /^(\d+)\s*(s|m|h|d)$/.exec(v.trim());
  if (rel) return now - Number(rel[1]) * { s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7 }[rel[2] as "s"];
  if (/^\d{13}$/.test(v)) return Number(v);
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}
