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
- **`routes`**: which endpoints return 4xx or 5xx, and how slow they are (p50 and p95).
- **`search`**: the raw lines behind a cause, filtered by pattern, level or text.

How it works:

- **Read-only.** It calls only `sts get-caller-identity`, `logs describe-log-groups` and `logs filter-log-events`, through your `aws` CLI and its login. A test fails if any other call appears.
- **Redacted by default.** Emails, Israeli phone and ID numbers, card numbers (Luhn-checked), JWTs, bearer tokens, `password=` and `access_token=` pairs, and fields named like secrets or personal data (`home_address`, `dateOfBirth`, `client_ip` and more) never reach the agent. Use `--raw` only when you must.
- **Kubernetes-aware.** fluent-bit and fluentd envelopes are unwrapped to the app's own JSON line, and the pod becomes the source. Lambda and ECS stream names are shortened the same way.
- **Whole windows.** Scans page through `filter-log-events`, so `routes` counts every request in a long window, and anything cut short is marked PARTIAL.

## Benchmark

<!-- bench:start -->
The same headless Claude Code agent (Sonnet 5.5) answered 3 questions about a real service's logs, 3 times with the plugin and 3 times without. The logs were a fixed 10-hour window of a production-style Kubernetes service on a dev account: 123 MB of `filter-log-events` JSON, with every line inside a fluent-bit envelope. Both conditions got the identical prompt, the same tools, and the same AWS login with read-only use. The only difference was `--plugin-dir`. The right answers were computed beforehand by a separate script that used the raw `aws` CLI.

| Question (3 runs each) | Correct: without / with | Cost per question | Tokens read | Time |
| --- | --- | --- | --- | --- |
| Which routes returned 4xx/5xx, how many (72,838 requests) | 100% / 100% | $0.105 / **$0.071** (-32%) | 145k / **93k** | 46s / **62s** |
| ERROR lines grouped by cause (138 lines) | 100% / 100% | $0.059 / **$0.056** (-7%) | 83k / **90k** | 16s / **14s** |
| When one error cause started and stopped | 100% / 100% | $0.048 / **$0.055** (+16%) | 59k / **91k** | 16s / **14s** |
| **All 18 runs** | 100% / 100% | $0.071 / **$0.061** (-14%) | 95k / **91k** (-4%) | 26s / **30s** (+15%) |

The plain result is that this plugin helps less than the other two.

- **Both conditions got every answer right.** A capable agent with the `aws` CLI is a strong baseline for logs, because CloudWatch filters on the server.
- **The plugin is cheaper on the aggregate question and slower.** For "which routes fail", the agent without the plugin wrote a narrow server-side filter for error lines and counted a few hundred of them. `routes` reads every request in the window (72,838 lines in about 60 s) so it can also report totals and p50/p95 latency. That cost 32% less and used 36% fewer tokens, but took longer.
- **It's about even on the narrow questions.** For causes and timelines, loading the skill and reading `--help` costs the plugin agent about two extra turns, as much as it saves.
- **Where it should matter most, this benchmark doesn't measure.** Every answer here was a count. The redaction (no emails, IDs or tokens in the transcript) and the unwrapped, readable lines matter most when an agent reads raw lines, as in `request` and `search`. Those questions are harder to grade automatically and are not in this benchmark.

An earlier run of this benchmark was thrown away: its prompt told agents to "work only from the files" while giving them none, so most runs never queried AWS. Measured on 08.12.2026 with Claude Code 2.1.339.
<!-- bench:end -->

## Quick start

```sh
npx -y cloudwatch-logs-axi --profile <profile> --region <region>      # needs the aws CLI v2 and a login
cloudwatch-logs-axi groups --prefix /aws/containers --profile <profile>
```

As a Claude Code plugin, from a local clone (this repository is private):

```text
/plugin marketplace add <path to this clone>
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

Ids in paths become `:id`, so `/orders/123` and `/orders/456` count as one route. Latency: a key ending in `_ms`, `_us`, `_ns` or `_s` states its unit. A bare integer is Go's `time.Duration` in nanoseconds, and a bare fraction is milliseconds. `--latency-unit` overrides both.

| Command | What it answers |
| --- | --- |
| *(none)* | Which AWS account, identity and region am I using? |
| `groups [--prefix]` | Which log groups exist, how big are they, how long are they kept? |
| `errors <group>` | What is failing, grouped by cause, with counts and first and last seen? `--warn` adds WARN. |
| `request <group> <id>` | What did one request, order or record do, in order? |
| `routes <group>` | Which routes return 4xx or 5xx, and what are p50 and p95? `--sort errors\|count\|p95`. |
| `search <group>` | The lines themselves, by `--pattern`, `--level` or `--grep`, newest last. |

Every command takes `--since` and `--until` (`15m`, `2h`, `3d`, an ISO date or time, or epoch ms) and `--profile` and `--region`. Every command has `--help`, and an unknown flag fails with exit code 2 and the valid flags.

## Development

```sh
npm ci
npm run check        # build, skill and bundle freshness, 50 tests (against a fake aws CLI)
npx -y axi-axi validate "node dist/bin/cloudwatch-logs-axi.js" --dir .
```

The tests use `test/fake/aws.mjs` and hand-written events in `test/fake/events.json`. Never commit real log events, group names, account ids or profile names.

## License

MIT
