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

function tryJson(raw: string): unknown {
  const s = raw.trim();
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
  let name: string;
  if (/^\d{4}\/\d{2}\/\d{2}\//.test(stream)) {
    // Lambda: `2026/01/05/[$LATEST]<instance id>`: the instance id tells invocations apart.
    name = stream.split("]").pop() || stream;
  } else if (stream.startsWith("ecs/") || stream.split("/").length === 3) {
    // ECS: `<prefix>/<container>/<task id>`.
    const [, container, task] = stream.split("/");
    name = `${container}/${(task ?? "").slice(0, 8)}`;
  } else {
    // fluent-bit: `<pod>_<namespace>_<container>-<hash>`: keep the pod (or the first path part).
    name = stream.split(/[_/]/).find(Boolean) ?? stream;
  }
  return name.length > 60 ? `${name.slice(0, 57)}...` : name;
}

function normalizeLevel(l: string): string {
  if (/^(WARN|WARNING)$/.test(l)) return "WARN";
  if (/^(ERR|ERROR|FATAL|CRITICAL|PANIC)$/.test(l)) return "ERROR";
  return l;
}

function guessLevel(text: string): string {
  if (/\b(ERROR|FATAL|PANIC|Exception)\b|\bpanic:|\bTraceback\b/.test(text) || /\blevel=(error|err|fatal|critical)\b/i.test(text)) return "ERROR";
  if (/\blevel=warn(ing)?\b/i.test(text)) return "WARN";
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
  [/(?<![\d-])(?:\+972[-\s.]?|0)(?:[23489]|5\d|7\d)[-\s.]?\d{3}[-\s.]?\d{4}(?![\d-])/g, "<phone>"],
  // International numbers (+1 212 555 0100, +44 20 7946 0958): a plus, a country code, then 7+ digits.
  // E.164 numbers have 10 to 15 digits in all, so shorter plus-prefixed counts stay.
  [/(?<![\w+])\+\d(?:[-\s().]*\d){9,14}(?!\d)/g, "<phone>"],
  // AWS access key ids.
  [/\b(?:AKIA|ASIA|AIDA|AROA)[A-Z0-9]{16}\b/g, "<aws-key-id>"],
  // 9-digit Israeli ID numbers (teudat zehut), not part of a longer number, a decimal or a time.
  [/(?<![\w.])\d{9}(?!\w|\.\d)/g, "<id-number>"],
  // IPv4 addresses (client IPs are personal data).
  // Not after a letter or a dot, so version strings like v20.11.1.0 stay.
  [/(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.]\d|\.\d)/g, "<ip>"],
];

// Card numbers: 15 or 16 digits (spaces or dashes allowed) that pass the Luhn check, so epoch
// milliseconds, order numbers and other long ids stay readable.
const CARD = /(?<![\w.])\d(?:[ -]?\d){14,15}(?![\w.]\d)/g;
function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

// Key names are compared lowercased with `_`, `-` and `.` removed: home_address = homeAddress = home.address.
// Whole normalized key names, or names that END in a sensitive word: access_token and userPassword are
// caught, tokenCount, customer_passengers and className are not.
const SECRET_KEY = /^(pass|passwd|passphrase|auth|authorization|authheader|cookie|setcookie|session|sessionid|sessiontoken|sid|credential|credentials|signature)$|(pass|pwd|passwd|password|passphrase|secret|secretkey|token|apikey|apikeyid|privatekey|accesskey|accesskeyid|clientsecret|signingkey|encryptionkey|masterkey|authkey|sessionkey|sessionid|cookie)$/;
const PERSONAL_KEY = /^(email|phone|phonenumber|mobile|idnumber|nationalid|tz|teudatzehut|ssn|passport|passportnumber|firstname|lastname|fullname|customername|patientname|residentname|address|birthdate|dateofbirth|dob|ip|ipaddress|clientip|remoteaddr|remoteip|xforwardedfor|xrealip|userip)$|(email|emailaddress|phone|phonenumber|mobile|homeaddress|streetaddress|address|birthdate|dateofbirth)$/;
// 9-digit numbers are personal IDs only under person-ID keys; latencies, counts, order and request ids stay.
const PERSON_ID_KEY = /^(id|tz|ssn|idnumber|nationalid|teudatzehut|personid|userid|customerid|patientid|residentid|passport|passportnumber|phone|mobile|phonenumber)$/;

const normKey = (k: string) => k.toLowerCase().replace(/[_.-]/g, "");

// `key=value`, `key: value`, `"key": "value"` and `{'key': 'value'}` in plain text, logfmt and JSON-in-text.
// The key is judged by the same rule as JSON field names (SECRET_KEY), so private_key=... is hidden and
// tokenCount=5 or passive=true stay.
// An unquoted value runs across spaces until the next `key=` / `key:`, so `password: hunter 2` hides all of it.
const KEY_VALUE = /(["']?)\b([A-Za-z_][\w.-]*)\1(\s*[=:]\s*)("[^"]*"|'[^']*'|(?:Bearer|Basic|Token)\s+\S+|[^\s&,;}]+(?:[ \t]+(?![\w.-]+\s*[=:])[^\s&,;}]+)*)/g;
// Credentials inside URLs: postgres://user:secret@host -> postgres://user:<secret>@host.
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi;

export function redactText(text: string): string {
  let out = text
    .replace(URL_CREDENTIALS, "$1<secret>@")
    .replace(KEY_VALUE, (m, q: string, key: string, sep: string) => (SECRET_KEY.test(normKey(key)) ? `${q}${key}${q}${sep}<secret>` : m));
  for (const [re, repl] of RULES) out = out.replace(re, repl);
  return out.replace(CARD, (m) => (luhn(m.replace(/\D/g, "")) ? "<card>" : m));
}

export function redactValue(key: string, v: unknown): unknown {
  const k = normKey(key);
  if (k && SECRET_KEY.test(k)) return "<secret>";
  if (k && PERSONAL_KEY.test(k)) return "<personal>";
  // A digit-only string is a number sent as text: a 9-digit one is an id only under a person-id key.
  if (typeof v === "string" && /^\d+$/.test(v) && !PERSON_ID_KEY.test(k)) {
    const red = redactText(v);
    return red === "<id-number>" ? v : red;
  }
  if (typeof v === "string") return redactText(v);
  // An ID or card number sent as a JSON number gets the same rules as text.
  if (typeof v === "number" && Number.isInteger(v)) {
    const str = String(v);
    // A card number is caught under any key (15-16 digits and a valid Luhn check).
    if (/^\d{15,16}$/.test(str) && luhn(str)) return "<card>";
    if (PERSON_ID_KEY.test(k)) {
      const red = redactText(str);
      return red === str ? v : red;
    }
    return v;
  }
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
const BARE_LATENCY_KEYS = ["latency", "duration", "elapsed", "took", "response_time"];
const LATENCY_KEYS = ["latency", "duration", "elapsed", "latency_ms", "duration_ms", "took", "response_time"];

export interface RouteStat {
  route: string;
  count: number;
  s4xx: number;
  s5xx: number;
  latencies: number[];
}

/** The first field named like `keys`, in the order of `keys` (status before code), optionally of one type. */
function pick(fields: Record<string, unknown>, keys: string[], type?: "number" | "string"): unknown {
  const byName = new Map(Object.entries(fields).map(([k, v]) => [k.toLowerCase(), v]));
  for (const key of keys) {
    const v = byName.get(key);
    if (v === undefined) continue;
    if (type === "number" && typeof v !== "number" && !(typeof v === "string" && /^\d{3}$/.test(v))) continue;
    if (type === "string" && typeof v !== "string") continue;
    return v;
  }
  return undefined;
}

/** `/api/v1/orders/123/items/9f8e...` -> `/api/v1/orders/:id/items/:id`, query dropped. */
export function normalizeRoute(path: string): string {
  return (path.split("?")[0] ?? "")
    .split("/")
    .map((seg) =>
      /^\d+$/.test(seg) || /^<[a-z-]+>$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(seg) || /^[0-9a-f]{16,}$/i.test(seg) || /^[A-Z]{1,4}\d{6,}$/.test(seg)
        ? ":id"
        : seg,
    )
    .join("/");
}

export type LatencyUnit = "ns" | "us" | "ms" | "s";

/**
 * Latency in milliseconds. A key ending in _ms, _us, _ns or _s says its unit. A bare key (latency,
 * duration, elapsed) holding an integer is Go's time.Duration in nanoseconds; holding a fraction it
 * is milliseconds. Strings like "12.3ms" or "1.5s" carry their own unit. `unit` overrides all of it.
 */
export function latencyMs(key: string, v: unknown, unit?: LatencyUnit): number | undefined {
  const factor = { ns: 1e-6, us: 1e-3, ms: 1, s: 1000 };
  if (typeof v === "string") {
    const m = /^([\d.]+)\s*(ns|µs|us|ms|s)$/.exec(v.trim());
    if (m) return Number(m[1]) * factor[(m[2] === "µs" ? "us" : m[2]) as LatencyUnit];
    if (!/^[\d.]+$/.test(v.trim())) return undefined;
    v = Number(v);
  }
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  if (unit) return v * factor[unit];
  const suffix = /_(ns|us|ms|s)$|(seconds|millis|micros|nanos)$/i.exec(key);
  if (suffix) {
    const u = (suffix[1] ?? { seconds: "s", millis: "ms", micros: "us", nanos: "ns" }[suffix[2].toLowerCase() as "seconds"]) as LatencyUnit;
    return v * factor[u];
  }
  return Number.isInteger(v) ? v * factor.ns : v;
}

/**
 * Bare integer latency fields (latency, duration...) and their largest value. Their unit cannot be told
 * from the numbers (a fast Go service and a slow Node one overlap), so they are always read as Go's
 * time.Duration in nanoseconds, stated in the output; --latency-unit overrides it.
 */
export function bareIntegerUnits(lines: LogLine[]): Map<string, LatencyUnit> {
  return new Map([...bareLatencyMax(lines).keys()].map((k) => [k, "ns" as LatencyUnit]));
}

/** Largest value of each bare integer latency field, for the "looks like milliseconds" hint. */
export function bareLatencyMax(lines: LogLine[]): Map<string, number> {
  const max = new Map<string, number>();
  for (const l of lines) {
    for (const [k, v] of Object.entries(l.fields)) {
      const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
      if (!BARE_LATENCY_KEYS.includes(k.toLowerCase()) || typeof n !== "number" || !Number.isInteger(n)) continue;
      max.set(k, Math.max(max.get(k) ?? 0, n));
    }
  }
  return max;
}

/** One line for the output: which unit each bare latency field was read in. */
export function describeUnits(units: Map<string, LatencyUnit>): string {
  if (!units.size) return "";
  return [...units].map(([k, u]) => `${k} read as ${u === "ns" ? "nanoseconds (Go time.Duration)" : "milliseconds"}`).join(", ");
}

export function routeStats(lines: LogLine[], unit?: LatencyUnit): RouteStat[] {
  const map = new Map<string, RouteStat>();
  for (const l of lines) {
    const path = pick(l.fields, PATH_KEYS, "string");
    const status = Number(pick(l.fields, STATUS_KEYS, "number"));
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
    const raw = latKey === undefined ? undefined : l.fields[latKey];
    // Only a key that does not state its unit (latency, duration...) gets the sample-wide guess.
    const bareInt = latKey !== undefined && BARE_LATENCY_KEYS.includes(latKey.toLowerCase()) && typeof raw === "number" && Number.isInteger(raw);
    const ms = latKey === undefined ? undefined : latencyMs(latKey, raw, unit ?? (bareInt ? "ns" : undefined));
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
  // Only real dates: Date.parse("5") or Date.parse("2024") would silently mean years ago.
  const iso = v.trim();
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(iso)) return undefined;
  // Date.parse rolls 2026-02-30 over to March 2: reject dates that do not exist.
  const [y, mo, d] = iso.slice(0, 10).split("-").map(Number);
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return undefined;
  // A date-time without a zone is UTC, as the output labels say (Date.parse would read it as local time).
  const withT = iso.replace(" ", "T");
  const t = Date.parse(/T/.test(withT) && !/(Z|[+-]\d{2}:?\d{2})$/.test(withT) ? `${withT}Z` : withT);
  return Number.isNaN(t) ? undefined : t;
}
