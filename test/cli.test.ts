import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Runs the built binary against a fake aws CLI (test/fake/aws.mjs) that serves synthetic events.
const BIN = fileURLToPath(new URL("../dist/bin/cloudwatch-logs-axi.js", import.meta.url));
const FAKE = fileURLToPath(new URL("./fake/aws.mjs", import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), "cwl-axi-"));

function run(args: string[], env: Record<string, string> = {}) {
  const calls = join(tmp(), "calls.jsonl");
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: tmp(),
    encoding: "utf8",
    env: { ...process.env, CWL_AXI_AWS: FAKE, FAKE_AWS_CALLS: calls, AWS_PROFILE: "", AWS_REGION: "", ...env },
  });
  let made: string[][] = [];
  try {
    made = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    // no aws call made
  }
  return { out: r.stdout, err: r.stderr, code: r.status, calls: made };
}

const G = "/aws/containers/orders";

describe("home", () => {
  it("shows the account and what to run next", () => {
    const r = run([]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('account: "123456789012"');
    expect(r.out).toMatch(/help\[3\]/);
    expect(r.err).toBe("");
  });

  it("says plainly when the login expired", () => {
    const r = run([], { FAKE_AWS_MODE: "expired", AWS_PROFILE: "dev" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("not signed in (AWS credentials are missing or expired)");
    expect(r.out).toContain("aws sso login --profile dev");
  });
});

describe("read-only", () => {
  it("only ever calls sts get-caller-identity, logs describe-log-groups and logs filter-log-events", () => {
    const calls = [
      ...run([]).calls,
      ...run(["groups"]).calls,
      ...run(["errors", G, "--since", "2h"]).calls,
      ...run(["search", G, "--since", "2h"]).calls,
      ...run(["request", G, "req-42"]).calls,
      ...run(["routes", G, "--since", "2h"]).calls,
    ];
    const ops = new Set(calls.map((c) => `${c[0]} ${c[1]}`));
    expect([...ops].sort()).toEqual(["logs describe-log-groups", "logs filter-log-events", "sts get-caller-identity"]);
  });

  it("passes --profile and --region through", () => {
    const r = run(["groups", "--profile", "dev", "--region", "eu-west-1"]);
    expect(r.calls[0]).toEqual(expect.arrayContaining(["--profile", "dev", "--region", "eu-west-1"]));
  });
});

describe("groups", () => {
  it("lists log groups with size and retention", () => {
    const r = run(["groups", "--prefix", "/aws/containers"]);
    expect(r.out).toContain("groups[2]{name,stored,retention}:");
    expect(r.out).toContain("/aws/containers/payments,10 MB,14d");
  });

  it("says 0 when the prefix matches nothing", () => {
    expect(run(["groups", "--prefix", "/nope"]).out).toMatch(/^groups: 0 log groups starting with "\/nope"/);
  });
});

describe("errors", () => {
  it("groups ERROR lines by cause and redacts the example", () => {
    const r = run(["errors", G, "--since", "2h"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("4 ERROR lines in 2 groups");
    expect(r.out).toContain("request handled | payment gateway timeout after Ns");
  });

  it("includes WARN with --warn", () => {
    expect(run(["errors", G, "--since", "2h", "--warn"]).out).toContain("slow query");
  });

  it("explains a missing log group", () => {
    const r = run(["errors", "/missing"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("code: NOT_FOUND");
    expect(r.out).toContain("groups --prefix");
  });
});

describe("request", () => {
  it("tells one request's story in time order, with PII redacted", () => {
    const r = run(["request", G, "req-42"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/summary: "3 lines from .* 1 error, 1 warning, sources: orders-7d9f-fghij, orders-7d9f-abcde"/);
    expect(r.out).toContain("email=<personal>");
    expect(r.out).toContain("<phone>");
    expect(r.out).toContain("<id-number>");
    expect(r.out).toContain("authorization=<secret>");
    expect(r.out).not.toContain("dana@example.com");
    expect(r.out).not.toContain("052-123-4567");
  });

  it("shows raw values only with --raw", () => {
    expect(run(["request", G, "req-42", "--raw"]).out).toContain("dana@example.com");
  });

  it("says 0 for an id nobody logged", () => {
    expect(run(["request", G, "req-none"]).out).toMatch(/^request: 0 log lines mention "req-none"/);
  });
});

describe("routes", () => {
  it("aggregates per method and route with ids folded and ns latencies", () => {
    const r = run(["routes", G, "--since", "2h"]);
    expect(r.out).toContain("53 requests on 3 routes, 3 5xx, 0 4xx");
    expect(r.out).toMatch(/POST \/api\/v1\/orders,3,3,0,1200,1200/);
    expect(r.out).toMatch(/"GET \/api\/v1\/orders\/:id",10,0,0,5\.5,5\.9/);
    expect(r.out).toContain("GET /api/v1/orders,40,0,0,0.1,0.12");
  });
});

describe("review fixes", () => {
  it("search keeps the newest lines when a window spans many pages", () => {
    const r = run(["search", G, "--since", "2h", "--limit", "2", "--scan", "100000"]);
    expect(r.out).toContain("2 of 56 matching lines");
    expect(r.out).toContain("panic: runtime error");
  });

  it("search --grep finds an id even though the output redacts it", () => {
    const r = run(["search", G, "--since", "2h", "--grep", "123456782"]);
    expect(r.out).toContain("1 of 1 matching lines");
    expect(r.out).toContain("<id-number>");
    // The id appears only where the agent's own --grep is echoed back, never in a log line.
    expect(r.out.split("\n").filter((l) => l.includes("123456782")).every((l) => l.startsWith("count:"))).toBe(true);
  });

  it("routes pages through the whole window", () => {
    const r = run(["routes", G, "--since", "2h"]);
    const pages = r.calls.filter((c) => c[1] === "filter-log-events");
    expect(pages.length).toBeGreaterThanOrEqual(1);
    expect(r.out).toContain("53 requests on 3 routes");
  });

  it("puts a route with a 5xx above one with many 4xx", () => {
    expect(run(["routes", G, "--since", "2h"]).out).toMatch(/routes\[3\][^\n]*\n {2}POST \/api\/v1\/orders,3,3,0/);
  });

  it("rejects a bare number as a time", () => {
    expect(run(["errors", G, "--since", "2024"]).code).toBe(2);
  });

  it("has no setup command (no session hook by design)", () => {
    expect(run(["setup", "hooks"]).code).toBe(2);
  });
});

describe("speed", () => {
  it("routes --errors-only asks CloudWatch for 4xx/5xx lines only, and lists just those routes", () => {
    const r = run(["routes", G, "--since", "2h", "--errors-only"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("3 error responses on 1 route: 3 5xx, 0 4xx");
    expect(r.out).toContain("POST /api/v1/orders,3,0");
    expect(r.out).not.toContain("GET /api/v1/orders");
    const pattern = r.calls.find((c) => c[1] === "filter-log-events")!;
    expect(pattern[pattern.indexOf("--filter-pattern") + 1]).toContain('?"status\\":5"');
  });

  it("splits a long window into time slices and still counts every line once", () => {
    const r = run(["routes", G, "--since", "2h"]);
    const slices = new Set(r.calls.filter((c) => c[1] === "filter-log-events").map((c) => c[c.indexOf("--start-time") + 1]));
    expect(slices.size).toBe(3);
    expect(r.out).toContain("53 requests on 3 routes");
  });

  it("search sends plain-word --grep to CloudWatch as a case-insensitive regex", () => {
    const r = run(["search", G, "--since", "2h", "--grep", "Payment Gateway"]);
    expect(r.out).toContain("3 of 3 matching lines");
    const call = r.calls.find((c) => c[1] === "filter-log-events")!;
    expect(call[call.indexOf("--filter-pattern") + 1]).toBe("%[pP][aA][yY][mM][eE][nN][tT] [gG][aA][tT][eE][wW][aA][yY]%");
  });

  it("search keeps --grep local when the text has punctuation the envelope escapes", () => {
    const r = run(["search", G, "--since", "2h", "--grep", '"status":502']);
    expect(r.out).toContain("3 of 3 matching lines");
    expect(r.calls.every((c) => !c.includes("--filter-pattern"))).toBe(true);
  });

  it("search keeps --grep local for a slash, which JSON may escape", () => {
    const r = run(["search", G, "--since", "2h", "--grep", "v1/orders"]);
    expect(r.calls.every((c) => !c.includes("--filter-pattern"))).toBe(true);
    expect(r.out).toMatch(/[1-9]\d* of \d+ matching lines/);
  });

  it("keeps a short window in one call", () => {
    const r = run(["routes", G, "--since", "20m"]);
    expect(r.calls.filter((c) => c[1] === "filter-log-events")).toHaveLength(1);
  });

  it("turns on the AWS CLI's adaptive retries, so throttling backs off instead of failing", () => {
    const r = run(["groups"]);
    expect(r.calls[0].at(-1)).toBe("retry=adaptive");
  });
});

describe("time flag aliases", () => {
  it("accepts the AWS CLI's names for the window", () => {
    for (const [a, b] of [["--start", "--end"], ["--start-time", "--end-time"]]) {
      const r = run(["errors", G, a, "2h", b, "1m"]);
      expect(r.code, a).toBe(0);
      expect(r.out).toContain("4 ERROR lines");
    }
  });

  it("refuses two different values for the same end", () => {
    const r = run(["errors", G, "--since", "2h", "--start", "3h"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("--since and --start disagree");
    expect(r.calls).toHaveLength(0);
  });
});

describe("search", () => {
  it("filters by level and grep after parsing", () => {
    const r = run(["search", G, "--since", "2h", "--level", "ERROR", "--grep", "gateway"]);
    expect(r.out).toContain("3 of 3 matching lines");
  });

  it("says 0 with the filters it used", () => {
    expect(run(["search", G, "--since", "2h", "--grep", "nothing-like-this"]).out).toMatch(/^search: 0 matching log lines .*grep "nothing-like-this"/);
  });
});

describe("review v0.2.0 fixes", () => {
  it("translates AWS errors without passing raw output through", () => {
    for (const [mode, code] of [["throttled", "AWS_THROTTLED"], ["invalid", "AWS_INVALID"]]) {
      const r = run(["errors", G, "--since", "1h"], { FAKE_AWS_MODE: mode });
      expect(r.code).toBe(1);
      expect(r.out).toContain(`code: ${code}`);
      expect(r.out).not.toContain("internal detail");
    }
  });

  it("offers --full when a line was cut, and the server error filter includes Fatal and Traceback", () => {
    const r = run(["search", G, "--since", "1h", "--level", "ERROR"], { FAKE_AWS_MODE: "long" });
    expect(r.out).toContain("--full");
    const e = run(["errors", G, "--since", "1h"], { FAKE_AWS_MODE: "long" });
    const pattern = e.calls.find((c) => c[1] === "filter-log-events")!;
    expect(pattern[pattern.indexOf("--filter-pattern") + 1]).toMatch(/\?Fatal .*\?Traceback/);
  });

  it("states the latency unit it assumed", () => {
    expect(run(["routes", G, "--since", "2h"]).out).toMatch(/latency_unit: "?latency read as nanoseconds \(Go time\.Duration\)/);
  });

  it("answers --version about as fast as node starts", () => {
    const time = (argv: string[]) => {
      const t = process.hrtime.bigint();
      spawnSync(process.execPath, argv);
      return Number(process.hrtime.bigint() - t) / 1e6;
    };
    const floor = Math.min(...[1, 2, 3].map(() => time(["-e", "1"])));
    const ours = Math.min(...[1, 2, 3].map(() => time([BIN, "--version"])));
    expect(ours).toBeLessThan(floor * 3 + 150);
  });
});

describe("AXI contract", () => {
  it("prints the bare version", () => {
    for (const f of ["--version", "-v", "-V"]) expect(run([f]).out.trim()).toBe("0.2.6");
  });

  it("fails loud on an unknown flag (exit 2), listing valid ones", () => {
    const r = run(["errors", G, "--sinse", "1h"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("unknown flag --sinse for `errors`");
    expect(r.out).toContain("--since, --until, --start, --end, --start-time, --end-time, --warn");
    expect(r.calls).toHaveLength(0);
  });

  it("rejects a bad time before calling AWS", () => {
    const r = run(["errors", G, "--since", "last tuesday"]);
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
  });

  it("requires a log group", () => {
    expect(run(["errors"]).code).toBe(2);
  });

  it("has per-command help with examples", () => {
    const r = run(["routes", "--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("examples:");
  });

  it("treats Object members as unknown commands", () => {
    expect(run(["constructor"]).code).toBe(2);
  });
});
