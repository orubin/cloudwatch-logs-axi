#!/usr/bin/env node
// A stand-in for the aws CLI. It answers the three read-only calls the tool makes from
// test/fake/events.json, and records each call so tests can check the arguments.
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
if (process.env.FAKE_AWS_CALLS) appendFileSync(process.env.FAKE_AWS_CALLS, `${JSON.stringify([...args, `retry=${process.env.AWS_RETRY_MODE ?? ""}`])}\n`);
const mode = process.env.FAKE_AWS_MODE ?? "ok";
if (mode === "expired") {
  process.stderr.write("Error when retrieving token from sso: Token has expired and refresh failed\n");
  process.exit(255);
}
if (mode === "throttled" || mode === "invalid") {
  const code = mode === "throttled" ? "ThrottlingException" : "InvalidParameterException";
  process.stderr.write(`\nAn error occurred (${code}) when calling the FilterLogEvents operation: internal detail /home/someone/.aws xyz\n`);
  process.exit(254);
}
const arg = (name) => args[args.indexOf(name) + 1];
if (args[0] === "sts") {
  process.stdout.write(JSON.stringify({ Account: "123456789012", Arn: "arn:aws:sts::123456789012:assumed-role/Reader/someone" }));
} else if (args[1] === "describe-log-groups") {
  const all = ["/aws/containers/orders", "/aws/containers/payments", "/aws/lambda/mailer"].filter((g) => g.startsWith(arg("--log-group-name-prefix") ?? ""));
  process.stdout.write(JSON.stringify({ logGroups: all.map((g, i) => ({ logGroupName: g, storedBytes: 5e6 * (i + 1), retentionInDays: 14 })) }));
} else if (args[1] === "filter-log-events") {
  if (arg("--log-group-name") === "/missing") {
    process.stderr.write("An error occurred (ResourceNotFoundException) when calling the FilterLogEvents operation: The specified log group does not exist.\n");
    process.exit(254);
  }
  // Shift the fixed events so the newest is 5 minutes old: tests stay independent of the clock.
  const raw = JSON.parse(readFileSync(new URL("./events.json", import.meta.url), "utf8"));
  const shift = Date.now() - 5 * 60_000 - Math.max(...raw.map((e) => e.timestamp));
  const events = raw.map((e) => ({ ...e, timestamp: e.timestamp + shift }));
  if (mode === "long") {
    const inner = { level: "ERROR", msg: "request handled", path: "/api/v1/orders", status: 500, detail: "x".repeat(600), error: "Fatal: upstream exploded" };
    events.push({ timestamp: Date.now() - 4 * 60_000, logStreamName: "orders-7d9f-abcde_shop_orders-0123", message: JSON.stringify({ log: JSON.stringify(inner), kubernetes: { pod_name: "orders-7d9f-abcde" } }) });
  }
  const start = Number(arg("--start-time"));
  const end = Number(arg("--end-time"));
  const pattern = arg("--filter-pattern");
  // Like CloudWatch, compare text with quotes and escapes ignored, so "status\":5 also matches inside an envelope.
  const plain = (t) => t.replace(/[\\"]/g, "");
  // %regex% patterns (CloudWatch's regex filter) are matched as a regex on the raw message.
  if (pattern && /^%.*%$/.test(pattern)) {
    const re = new RegExp(pattern.slice(1, -1));
    const hits = events.filter((e) => e.timestamp >= start && e.timestamp <= end && re.test(e.message));
    process.stdout.write(JSON.stringify({ events: hits }));
    process.exit(0);
  }
  const terms = pattern ? [...pattern.matchAll(/\?("(?:[^"\\]|\\.)*"|\S+)|"((?:[^"\\]|\\.)*)"/g)].map((m) => plain(m[1] ?? m[2])) : [];
  const hits = events.filter((e) => e.timestamp >= start && e.timestamp <= end && (!terms.length || terms.some((t) => plain(e.message).includes(t))));
  // Pages like the real CLI: --max-items per call, a NextToken while more remain, --starting-token to go on.
  const from = Number(args.includes("--starting-token") ? arg("--starting-token") : 0);
  const size = Number(arg("--max-items") ?? 1e9);
  const page = hits.slice(from, from + size);
  const out = { events: page };
  if (from + size < hits.length) out.NextToken = String(from + size);
  process.stdout.write(JSON.stringify(out));
} else {
  process.stderr.write(`fake aws: unexpected call ${args.join(" ")}\n`);
  process.exit(2);
}
