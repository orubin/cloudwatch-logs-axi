import { describe, expect, it } from "vitest";
import { errorKey, groupErrors, latencyMs, normalizeRoute, parseEvent, parseTime, percentile, redactText, redactValue, routeStats } from "../src/logs.js";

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

  it("leaves timestamps, durations, ports and ordinary numbers alone", () => {
    const t = "2026-01-05T10:00:00Z took 1234567ns on 10.0.0.1:8080 for order 12345";
    expect(redactText(t)).toBe(t);
  });

  it("blanks secret-named and personal fields by key", () => {
    expect(redactValue("authorization", "x")).toBe("<secret>");
    expect(redactValue("api_key", "x")).toBe("<secret>");
    expect(redactValue("email", "x")).toBe("<personal>");
    expect(redactValue("meta", { password: "p", note: "mail me at a@b.co" })).toEqual({ password: "<secret>", note: "mail me at <email>" });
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

  it("decides nanoseconds once per field, so fast requests are not read as seconds", () => {
    const lines = [80_000, 90_000, 1_200_000_000].map((ns) => parseEvent(envelope({ msg: "request handled", method: "GET", path: "/a", status: 200, latency: ns })));
    const [s] = routeStats(lines);
    expect(s.latencies).toEqual([0.08, 0.09, 1200]);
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
  });
});
