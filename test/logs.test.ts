import { describe, expect, it } from "vitest";
import { errorKey, groupErrors, latencyMs, normalizeRoute, parseEvent, parseTime, percentile, redactText, redactValue, routeStats, bareLatencyMax } from "../src/logs.js";

const envelope = (inner: object, pod = "orders-7d9f-abcde") => ({
  timestamp: 1_700_000_000_000,
  logStreamName: `${pod}_shop_orders-0123`,
  message: JSON.stringify({ time: "t", stream: "stderr", _p: "F", log: JSON.stringify(inner), kubernetes: { pod_name: pod } }),
});

describe("parseEvent", () => {
  it("unwraps a fluent-bit envelope to the app's own JSON line", () => {
    const l = parseEvent(envelope({ time: "x", level: "error", msg: "boom", path: "/a", status: 500 }));
    expect(l).toMatchObject({ source: "orders-7d9f-abcde", level: "ERROR", msg: "boom", fields: { path: "/a", status: 500 } });
    expect(l.fields).not.toHaveProperty("time");
  });

  it("reads a plain JSON line and a plain text line", () => {
    expect(parseEvent({ timestamp: 1, message: '{"severity":"warning","message":"slow"}' })).toMatchObject({ level: "WARN", msg: "slow" });
    expect(parseEvent({ timestamp: 1, logStreamName: "api/x", message: "panic: nil map" })).toMatchObject({ level: "ERROR", text: "panic: nil map", source: "api" });
  });

  it("keeps a non-JSON log inside an envelope as text", () => {
    const e = { timestamp: 1, message: JSON.stringify({ log: "ERROR something broke\n", kubernetes: { pod_name: "p1" } }) };
    expect(parseEvent(e)).toMatchObject({ source: "p1", level: "ERROR", text: "ERROR something broke" });
  });
});

describe("redaction", () => {
  it("removes emails, phone numbers, ID numbers, JWTs and bearer tokens", () => {
    const t = redactText(
      "dana@example.com called 052-123-4567 and +972 3 555 1234, id 123456782, Bearer abcdefghijklmnop, eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.c2lnbmF0dXJlMTIz",
    );
    expect(t).toBe("<email> called <phone> and <phone>, id <id-number>, Bearer <token>, <jwt>");
  });

  it("leaves timestamps, durations, ports, versions and ordinary numbers alone", () => {
    const t = "2026-01-05T10:00:00Z took 1234567ns on port 8080 for order 12345, v1.2.3";
    expect(redactText(t)).toBe(t);
  });

  it("redacts IPv4 addresses, URL credentials, quoted and dict-style secrets, and international numbers", () => {
    expect(redactText("from 10.0.0.1:8080")).toBe("from <ip>:8080");
    expect(redactText("dsn=postgres://app:hunter2@db:5432/x")).toBe("dsn=postgres://app:<secret>@db:5432/x");
    expect(redactText("aws_secret_access_key=AbC123xyz")).toBe("aws_secret_access_key=<secret>");
    expect(redactText('body {"token": "abc123"}')).toBe('body {"token": <secret>}');
    expect(redactText("cfg {'password': 'pw'}")).toBe("cfg {'password': <secret>}");
    expect(redactText("call +1 212 555 0100 or +44 20 7946 0958")).toBe("call <phone> or <phone>");
  });

  it("does not hide fields whose names only contain a sensitive word", () => {
    for (const k of ["tokenCount", "customer_passengers", "className", "session_count_total"]) {
      expect(redactValue(k, "keep"), k).toBe("keep");
    }
    for (const k of ["access_token", "userPassword", "client_secret", "home_address", "ip"]) {
      expect(redactValue(k, "hide"), k).not.toBe("hide");
    }
  });

  it("avoids the second-round false positives and misses", () => {
    expect(redactText("node v20.11.1.0 at 1.2.3.4")).toBe("node v20.11.1.0 at <ip>");
    expect(redactText("count +12345678 and +2 1000000")).toBe("count +12345678 and +2 1000000");
    expect(redactText("call 050.123.4567")).toBe("call <phone>");
    expect(redactValue("amount", 4111111111111111)).toBe("<card>");
    expect(redactValue("orderId", 123456789)).toBe(123456789);
    expect(redactValue("valid", 123456789)).toBe(123456789);
  });

  it("fixes the final review: key rule in text, digit strings, impossible dates", () => {
    expect(redactText("private_key=abc tokenCount=5 passengers=3 passive=true")).toBe("private_key=<secret> tokenCount=5 passengers=3 passive=true");
    expect(redactValue("latency", "123456789")).toBe("123456789");
    expect(redactValue("orderId", "123456789")).toBe("123456789");
    expect(redactValue("resident_id", "123456782")).toBe("<id-number>");
    expect(redactValue("contact", "0501234567")).toBe("<phone>");
    expect(parseTime("2026-02-30", 0)).toBeUndefined();
    expect(parseTime("2026-02-28T10:00", 0)).toBe(Date.parse("2026-02-28T10:00Z"));
  });

  it("hides pass/pwd-suffixed keys, values with spaces, and AWS key ids", () => {
    for (const k of ["db_pass", "mysql_pwd", "apiKeyId", "signing_key", "sid", "auth_key", "JSESSIONID", "session_key", "refresh_token"]) expect(redactValue(k, "x"), k).toBe("<secret>");
    expect(redactText("sid=abc123 auth_key=xyz")).toBe("sid=<secret> auth_key=<secret>");
    expect(redactText("password: hunter 2")).toBe("password: <secret>");
    expect(redactText("password=hunter user=bob")).toBe("password=<secret> user=bob");
    expect(redactText("msg: login failed password=x for bob")).toBe("msg: login failed password=<secret>");
    expect(redactText("key AKIAIOSFODNN7EXAMPLE used")).toBe("key <aws-key-id> used");
    expect(redactValue("passengers", 3)).toBe(3);
  });

  it("folds redacted path ids into one route", () => {
    const lines = ["/api/v1/residents/123456782", "/api/v1/residents/42"].map((path) => parseEvent(envelope({ method: "GET", path, status: 200 })));
    expect(routeStats(lines).map((s) => [s.route, s.count])).toEqual([["GET /api/v1/residents/:id", 2]]);
  });

  it("gives digit-string latencies the same unit and hint as numbers", () => {
    const lines = ["250", "300"].map((d) => parseEvent(envelope({ method: "GET", path: "/a", status: 200, duration: d })));
    expect([...bareLatencyMax(lines)]).toEqual([["duration", 300]]);
  });

  it("keeps 9-digit numbers that are not ids, like latencies", () => {
    expect(redactValue("latency", 123456789)).toBe(123456789);
    expect(redactValue("resident_id", 123456782)).toBe("<id-number>");
  });

  it("blanks secret-named and personal fields by key", () => {
    expect(redactValue("authorization", "x")).toBe("<secret>");
    expect(redactValue("api_key", "x")).toBe("<secret>");
    expect(redactValue("email", "x")).toBe("<personal>");
    expect(redactValue("meta", { password: "p", note: "mail me at a@b.co" })).toEqual({ password: "<secret>", note: "mail me at <email>" });
  });

  it("redacts secrets in plain-text and logfmt lines", () => {
    expect(redactText("level=info msg=login user=bob password=hunter2hunter2")).toBe("level=info msg=login user=bob password=<secret>");
    expect(redactText("GET /cb?access_token=abcdef123456&x=1 200")).toBe("GET /cb?access_token=<secret>&x=1 200");
    expect(redactText("Authorization: Token abc123def456")).toBe("Authorization: <secret>");
  });

  it("parses JSON with leading spaces, so key rules apply", () => {
    expect(parseEvent({ timestamp: 1, message: '  {"password":"hunter2hunter2","msg":"x"}' }).fields.password).toBe("<secret>");
  });

  it("matches personal and secret keys in any spelling", () => {
    for (const k of ["home_address", "homeAddress", "date_of_birth", "customer-name", "credentials", "client_ip", "remoteAddr", "x-forwarded-for"]) {
      expect(redactValue(k, "value"), k).not.toBe("value");
    }
    expect(redactValue("status", 200)).toBe(200);
    expect(redactValue("path", "/a")).toBe("/a");
  });

  it("redacts ID and card numbers sent as JSON numbers", () => {
    expect(redactValue("resident_id", 123456782)).toBe("<id-number>");
    expect(redactValue("cc", 4111111111111111)).toBe("<card>");
    expect(redactValue("count", 42)).toBe(42);
  });

  it("catches 9-digit ids after a colon or dash and at a sentence end", () => {
    expect(redactText("tz:123456782 resident-123456782 id 123456782.")).toBe("tz:<id-number> resident-<id-number> id <id-number>.");
    expect(redactText("took 0.123456789s, at 1234567890123")).toBe("took 0.123456789s, at 1234567890123");
  });

  it("can be switched off", () => {
    expect(parseEvent(envelope({ msg: "a@b.co" }), false).msg).toBe("a@b.co");
  });
});

describe("errors", () => {
  it("groups the same cause across different numbers and ids", () => {
    const mk = (n: number, id: string) => parseEvent(envelope({ level: "ERROR", msg: "request failed", error: `timeout after ${n}s for 7f3c2a90-1b2c-4d5e-8f90-${id}` }));
    const groups = groupErrors([mk(30, "123456789abc"), mk(31, "abcdefabcdef"), parseEvent(envelope({ level: "ERROR", msg: "other" }))]);
    expect(groups.map((g) => g.count)).toEqual([2, 1]);
    expect(groups[0].key).toBe("request failed | timeout after Ns for <id>");
  });

  it("uses the error field as part of the key", () => {
    expect(errorKey(parseEvent(envelope({ msg: "m", err: "e1" })))).toBe("m | eN");
  });
});

describe("routes", () => {
  it("normalizes ids in paths and drops the query", () => {
    expect(normalizeRoute("/api/v1/orders/123/items/7f3c2a90-1b2c-4d5e-8f90-123456789abc?x=1")).toBe("/api/v1/orders/:id/items/:id");
    expect(normalizeRoute("/forms/FH260000222")).toBe("/forms/:id");
  });

  it("reads latency units", () => {
    expect(latencyMs("latency", "12.5ms")).toBe(12.5);
    expect(latencyMs("duration", "1.5s")).toBe(1500);
    expect(latencyMs("took_ms", 812)).toBe(812);
    expect(latencyMs("latency", 1_200_000_000)).toBe(1200);
  });

  it("always reads bare integer latencies as nanoseconds, whatever the values; --latency-unit ms overrides", () => {
    const fast = [50_000, 80_000].map((ns) => parseEvent(envelope({ method: "GET", path: "/a", status: 200, latency: ns })));
    routeStats(fast)[0].latencies.forEach((v, i) => expect(v).toBeCloseTo([0.05, 0.08][i], 9));
    const node = [245, 300, 1_200_000].map((ms) => parseEvent(envelope({ method: "GET", path: "/a", status: 200, duration: ms })));
    routeStats(node)[0].latencies.forEach((v, i) => expect(v).toBeCloseTo([0.000245, 0.0003, 1.2][i], 9));
    expect(routeStats(node, "ms")[0].latencies).toEqual([245, 300, 1_200_000]);
  });

  it("reports the largest value of each bare latency field, for the milliseconds hint", () => {
    const lines = [12, 900].map((v) => parseEvent(envelope({ method: "GET", path: "/a", status: 200, duration: v, took_ms: 5 })));
    expect([...bareLatencyMax(lines)]).toEqual([["duration", 900]]);
  });

  it("keeps the units a key name states, next to bare fields", () => {
    const lines = [
      parseEvent(envelope({ method: "GET", path: "/a", status: 200, latency: 123_456_789 })),
      parseEvent(envelope({ method: "GET", path: "/b", status: 200, duration_ms: 245 })),
    ];
    const stats = Object.fromEntries(routeStats(lines).map((s) => [s.route, s.latencies]));
    expect(stats["GET /a"]).toEqual([123.456789]);
    expect(stats["GET /b"]).toEqual([245]);
  });

  it("never lets one large value change the unit of the others", () => {
    const lines = [120, 130, 200_000].map((ms) => parseEvent(envelope({ method: "GET", path: "/a", status: 200, latency_ms: ms })));
    expect(routeStats(lines)[0].latencies).toEqual([120, 130, 200_000]);
  });

  it("takes an explicit unit when the logs use another convention", () => {
    const lines = [120, 130].map((ms) => parseEvent(envelope({ method: "GET", path: "/a", status: 200, latency: ms })));
    expect(routeStats(lines, "ms")[0].latencies).toEqual([120, 130]);
  });

  it("reads status before code, and ignores a non-numeric code", () => {
    const l = parseEvent(envelope({ method: "GET", path: "/a", code: "E42", status: 500 }));
    expect(routeStats([l])[0]).toMatchObject({ s5xx: 1 });
  });

  it("counts 4xx and 5xx per method and route", () => {
    const l = (status: number) => parseEvent(envelope({ method: "post", path: "/o/1", status, latency: 1_000_000 }));
    const [s] = routeStats([l(200), l(404), l(502), l(503)]);
    expect(s).toMatchObject({ route: "POST /o/:id", count: 4, s4xx: 1, s5xx: 2 });
  });

  it("computes percentiles", () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([], 95)).toBeUndefined();
  });
});

describe("parseTime", () => {
  const now = Date.parse("2026-01-05T12:00:00Z");
  it("reads relative, ISO and epoch values", () => {
    expect(parseTime("90m", now)).toBe(now - 90 * 60_000);
    expect(parseTime("2d", now)).toBe(now - 2 * 86_400_000);
    expect(parseTime("2026-01-05T10:00:00Z", now)).toBe(Date.parse("2026-01-05T10:00:00Z"));
    expect(parseTime("1700000000000", now)).toBe(1_700_000_000_000);
    expect(parseTime("yesterday-ish", now)).toBeUndefined();
    expect(parseTime("5", now)).toBeUndefined();
    expect(parseTime("2024", now)).toBeUndefined();
    expect(parseTime("2026-01-05", now)).toBe(Date.parse("2026-01-05"));
    expect(parseTime("2026-01-05T10:00:00", now)).toBe(Date.parse("2026-01-05T10:00:00Z"));
    expect(parseTime("2026-01-05 10:00", now)).toBe(Date.parse("2026-01-05T10:00Z"));
  });
});
