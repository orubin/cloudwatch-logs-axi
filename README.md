<h1 align="center">cloudwatch-logs-axi</h1>

<h3 align="center">Your agent should read what your logs say, not scroll through them</h3>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" />
  <img alt="AXI validate: 12/12" src="https://img.shields.io/badge/axi--axi%20validate-12%2F12-brightgreen?style=flat-square" />
  <img alt="Read-only" src="https://img.shields.io/badge/AWS-read--only-orange?style=flat-square" />
  <img alt="Node 20+" src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" />
</p>

AWS CloudWatch Logs for coding agents, designed with [AXI](https://axi.md) (Agent eXperience Interface).

Ten hours of one busy service is easily 100 MB of `filter-log-events` JSON, and it's mostly health checks. On Kubernetes, every line is a shipper envelope with the app's own JSON line inside it as a string. Agents page through that with `aws logs` and `jq`, cap it to fit their context, and then answer from part of the window. They also copy emails, phone numbers and tokens into their transcript on the way.

`cloudwatch-logs-axi` answers the usual questions in a few lines of [TOON](https://toonformat.dev):

- **`errors`**: what is failing, grouped by cause, with counts and first and last seen.
- **`request`**: everything one request, order or record id logged, in time order.
- **`routes`**: which endpoints return 4xx or 5xx (`--errors-only` gets just those, fast), and how slow they are (p50 and p95).
- **`search`**: the raw lines behind a cause, filtered by pattern, level or text.

How it works:

- **Read-only.** It calls only `sts get-caller-identity`, `logs describe-log-groups` and `logs filter-log-events`, through your `aws` CLI and its login. A test fails if any other call appears.
- **Redacted by default.** Emails, phone numbers (Israeli and international), Israeli ID numbers, card numbers (Luhn-checked), IPv4 addresses, JWTs, bearer tokens, passwords in URLs, `password=` / `"token": "..."` style pairs, and fields named like secrets or personal data (`home_address`, `dateOfBirth`, `client_ip` and more) never reach the agent. Names that only contain such a word (`tokenCount`, `className`), version strings, and 9-digit numbers in JSON fields under non-person keys (latencies, `orderId`) stay readable. In plain-text lines every 9-digit run is hidden, since there is no field name to go by. Use `--raw` only when you must.
- **Kubernetes-aware.** fluent-bit and fluentd envelopes are unwrapped to the app's own JSON line, and the pod becomes the source. Lambda and ECS stream names are shortened the same way.
- **Whole windows.** Scans page through `filter-log-events`, so `routes` counts every request in a long window, and anything cut short is marked PARTIAL.

## Benchmark

<!-- bench:start -->
The same headless Claude Code agent (Sonnet 5.5) answered 4 questions about a real service's logs, 3 times with the plugin and 3 times without. The logs were a fixed 10-hour window of a Kubernetes service on a dev account: 73,466 events and 123 MB of `filter-log-events` JSON, each line in a fluent-bit envelope. Both conditions got the identical prompt, the same tools, and the same read-only AWS login. The only difference was `--plugin-dir`. A separate script that used only the raw `aws` CLI computed the right answers beforehand. The 4th question was added after the speed work below, as a check on cases the tool wasn't tuned for.

| Question (3 runs each) | Correct: without / with | Cost per question | Time | Tokens read |
| --- | --- | --- | --- | --- |
| Which routes returned 4xx/5xx (72,838 requests) | 100% / 100% | $0.103 / **$0.057** (-45%) | 56s / **13s** (-77%) | 126k / **68k** |
| ERROR lines grouped by cause (138 lines) | 100% / 100% | $0.073 / **$0.050** (-31%) | 19s / **10s** (-46%) | 88k / **67k** |
| When one error cause started and stopped | 100% / 100% | $0.045 / **$0.063** (+42%) | 13s / **16s** (+22%) | 58k / **93k** |
| *Held out:* one route's request and 4xx count | 100% / 100% | $0.078 / **$0.047** (-40%) | 40s / **32s** (-20%) | 93k / **67k** |
| **All 24 runs** | 100% / 100% | $0.075 / **$0.054** (-27%) | 32s / **18s** (-44%) | 91k / **74k** (-19%) |

**Cost per question** is the API cost Claude Code reports for one whole session (`total_cost_usd`, Sonnet 5.5 prices, caching included).

### What made the first version slow, and what changed

The first run of this benchmark had the plugin 14% cheaper but **15% slower**. Measuring where the time went:

| Cause | Measured | Change | Effect |
| --- | --- | --- | --- |
| Agents tried the AWS CLI's `--start`/`--end` flag names first and got an error | +1 turn in every run | Those names, and `--start-time`/`--end-time`, now work too | the wasted turn is gone |
| `routes` read every line to answer "which routes fail" | 68% of the bytes were health checks, and only 13% of each event is the app's own line (the rest is shipper metadata) | `routes --errors-only` asks CloudWatch for 4xx/5xx lines only | 62 s → 4.5 s, the same 288 errors as the independent count |
| The full scan fetched pages one after another | 15 API calls per 10,000-event page, and FilterLogEvents allows 5 calls a second | 3 time slices at once, with the CLI's adaptive retries on throttling | 63 s → about 25 s |
| `search --grep` downloaded the whole window and filtered locally | about 30 s for 132 lines | plain-word search text goes to CloudWatch as a case-insensitive regex (`%[tT][oO]...%`) | 3.5 s, the same 132 lines |

What's still not a win:

- **The timeline question costs more with the plugin (+42%).** The agent finds the answer with `errors`, then double-checks it with `search`. That costs 2 more turns than the agent without the plugin needs.
- **One run in ten of the parallel full scan came back 9 lines short** (72,829 against 72,838), right after a rebuild. The cause wasn't found. Nine runs after it were exact, and CloudWatch's own per-slice counts add up exactly. Use `--errors-only` or a narrower window when exact totals matter.

Measured on 08.12.2026 with Claude Code 2.1.339, on version 0.2.0. Later versions changed redaction, latency units and the error filter terms. Each was checked against the same right answers on the real window (138 errors, 288 error responses, 72,838 requests, 132 grep lines), but the agent benchmark was not run again.
<!-- bench:end -->

## Quick start

```sh
npx -y cloudwatch-logs-axi --profile <profile> --region <region>      # needs the aws CLI v2 and a login
cloudwatch-logs-axi groups --prefix /aws/containers --profile <profile>
```

As a Claude Code plugin:

```text
/plugin marketplace add orubin/cloudwatch-logs-axi
/plugin install cloudwatch-logs-axi@cloudwatch-logs-axi
```

The plugin brings the bundled CLI and a skill. It has **no session-start hook** on purpose: a hook would call AWS at the start of every session and fail whenever the login expired. The skill makes the agent pick the tool up when logs come up.

## Usage

These examples use made-up services and data.

```text
$ cloudwatch-logs-axi errors /aws/containers/orders --since 2h
group: /aws/containers/orders
window: "2026-01-05 10:00:00 to 2026-01-05 12:00:00 UTC"
count: 4 ERROR lines in 2 groups
groups[2]{group,count,first,last,sources,cause}:
  1,3,"10:57:48.178","10:57:50.178",1,request handled | payment gateway timeout after Ns
  2,1,"10:57:53.178","10:57:53.178",1,"plain text line: panic: runtime error: index out of range"
example:
  time: "10:57:48.178"
  source: orders-7d9f-fghij
  level: ERROR
  text: "request handled | method=POST path=/api/v1/orders status=502 latency=1200000000 error=payment gateway timeout after 30s request_id=req-42"
help[1]: "Run `cloudwatch-logs-axi search /aws/containers/orders --level ERROR --grep \"<words from a cause>\"` for the lines of one group"
```

```text
$ cloudwatch-logs-axi request /aws/containers/orders req-42
id: req-42
group: /aws/containers/orders
summary: "3 lines from 2026-01-05T10:57:48.178Z over 4.0s, 1 error, 1 warning, sources: orders-7d9f-fghij, orders-7d9f-abcde"
lines[3]{time,source,level,text}:
  "10:57:48.178",orders-7d9f-fghij,ERROR,request handled | method=POST path=/api/v1/orders status=502 latency=1200000000 error=payment gateway timeout after 30s request_id=req-42
  "10:57:51.178",orders-7d9f-abcde,WARN,slow query | took_ms=812 request_id=req-42
  "10:57:52.178",orders-7d9f-abcde,INFO,"customer updated | email=<personal> note=call <phone>, id <id-number> authorization=<secret> request_id=req-42"
```

```text
$ cloudwatch-logs-axi routes /aws/containers/orders --since 2h
count: "53 requests on 3 routes, 3 5xx, 0 4xx"
routes[3]{route,count,http5xx,http4xx,p50_ms,p95_ms}:
  POST /api/v1/orders,3,3,0,1200,1200
  GET /api/v1/orders,40,0,0,0.1,0.12
  "GET /api/v1/orders/:id",10,0,0,5.5,5.9
```

Ids in paths become `:id`, so `/orders/123` and `/orders/456` count as one route. Latency: a key ending in `_ms`, `_us`, `_ns` or `_s` states its unit. A bare integer field (`latency`, `duration`...) is always read as Go's `time.Duration` in nanoseconds, `routes` says so, and it adds a hint when the values look like milliseconds. A bare fraction is milliseconds. `--latency-unit` overrides both.

| Command | What it answers |
| --- | --- |
| *(none)* | Which AWS account, identity and region am I using? |
| `groups [--prefix]` | Which log groups exist, how big are they, how long are they kept? |
| `errors <group>` | What is failing, grouped by cause, with counts and first and last seen? `--warn` adds WARN. |
| `request <group> <id>` | What did one request, order or record do, in order? |
| `routes <group>` | Which routes return 4xx or 5xx, and what are p50 and p95? `--sort errors\|count\|p95`. |
| `search <group>` | The lines themselves, by `--pattern`, `--level` or `--grep`, newest last. |

Every command takes `--since` and `--until` (`15m`, `2h`, `3d`, an ISO date or time, or epoch ms; `--start`/`--end` work too) and `--profile` and `--region`. Every command has `--help`, and an unknown flag fails with exit code 2 and the valid flags.

## Known limits

These are deliberate choices, not bugs:

- **Bare integer latencies are nanoseconds.** A number alone does not say its unit, and a fast Go service overlaps a slow Node one, so the tool does not guess. A service that logs `duration: 245` in milliseconds needs `--latency-unit ms` (the output hints at it).
- **Redaction errs on the side of hiding.** Any dotted quad after a space (`version 1.2.3.4`) is hidden as an IP, and a 15 or 16 digit number that passes the card check is hidden as a card under any key. A real IP or card looks the same. Use `--raw` when you need them.
- **Secret names come from a list.** Keys such as `password`, `*_token`, `*_secret`, `*_key` for API, signing and private keys, `sid` and cookies are hidden, but no list is complete. An unquoted secret value with spaces is hidden up to the next `key=` or `key:` it meets, so `password=abc def:ghi` shows `def:ghi`. Quote secrets in logs, and treat the output as reduced, not clean.
- **Server-side filters cover the usual spellings.** `errors`, `routes --errors-only` and `--grep` let CloudWatch filter first, for speed. A level or status written in an unusual form may need `search --pattern`.

## Development

```sh
npm ci
npm run check        # build, skill and bundle freshness, 73 tests (against a fake aws CLI)
npx -y axi-axi validate "node dist/bin/cloudwatch-logs-axi.js" --dir .
```

The tests use `test/fake/aws.mjs` and hand-written events in `test/fake/events.json`. Never commit real log events, group names, account ids or profile names.

## License

MIT
