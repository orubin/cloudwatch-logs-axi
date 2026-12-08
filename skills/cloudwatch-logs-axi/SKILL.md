---
name: cloudwatch-logs-axi
description: Use whenever AWS CloudWatch logs need reading - why a request failed, what errors a service logged, which routes return 5xx or are slow, or what one request, order or record id did. Read-only, redacts PII, unwraps Kubernetes log envelopes. Use it instead of raw `aws logs filter-log-events` or `aws logs tail`.
---

# cloudwatch-logs-axi

Read AWS CloudWatch Logs for agents: errors grouped by cause, one request's story, per-route status and latency, with PII redacted.

Prefer it over `aws logs filter-log-events`, `aws logs tail` and Logs Insights by hand: it answers in a few rows what raw events spread over thousands of JSON lines, and it never prints emails, phone or ID numbers, tokens or secret-named fields unless asked with `--raw`.

## Start here

Use the first form that works:

1. `node "${CLAUDE_PLUGIN_ROOT}/plugin/cloudwatch-logs-axi.mjs"` inside the Claude Code plugin (bundled, no install)
2. `cloudwatch-logs-axi` when installed with `npm i -g cloudwatch-logs-axi`
3. `npx -y cloudwatch-logs-axi` anywhere else

It uses the AWS CLI's own login: pass `--profile` and `--region` (or set AWS_PROFILE / AWS_REGION). If it reports expired credentials, a person has to run `aws sso login --profile <name>`.

For a fixed window, pass both ends as ISO times (`--start`/`--end` and `--start-time`/`--end-time` work too):

```
npx -y cloudwatch-logs-axi errors <log-group> --since 2026-01-05T06:00:00Z --until 2026-01-05T16:00:00Z --profile <p> --region <r>
```

## Commands

```
usage: cloudwatch-logs-axi [command] [args] [flags]
commands[6]{command,description}:
  (none),"home view: the AWS account and region in use, and what to run next"
  groups,"log groups by name prefix, with size and retention"
  errors,"ERROR lines in a window, grouped by cause, with counts, first and last seen"
  request,"every line that mentions one request, trace or record id, in time order"
  routes,"HTTP request lines per route: count, 4xx, 5xx, p50 and p95 latency (--errors-only: just the failing routes, fast)"
  search,"lines in a window by CloudWatch filter pattern, level or text"
Read-only: it only calls sts get-caller-identity, logs describe-log-groups and logs filter-log-events.
Emails, phone and ID numbers, JWTs and secret-named fields are redacted unless --raw.
Kubernetes shipper envelopes (fluent-bit, fluentd) are unwrapped to the app's own JSON line.
examples:
  npx -y cloudwatch-logs-axi groups --prefix /aws/eks
  npx -y cloudwatch-logs-axi errors /aws/containers/orders --since 2h
  npx -y cloudwatch-logs-axi request /aws/containers/orders 7f3c2a90-1b2c-4d5e-8f90-123456789abc
  npx -y cloudwatch-logs-axi routes /aws/containers/orders --since 6h --sort p95
```

## Typical investigation

1. `npx -y cloudwatch-logs-axi groups --prefix <service>`: find the log group.
2. `npx -y cloudwatch-logs-axi errors <group> --since 2h`: what is failing, grouped by cause, with first and last seen.
3. `npx -y cloudwatch-logs-axi request <group> <id> --since 24h`: everything one request, order or record logged, in order.
4. `npx -y cloudwatch-logs-axi routes <group> --since 6h --errors-only`: which endpoints return 4xx/5xx, fast (CloudWatch filters the error lines). Drop `--errors-only` for totals and p50/p95 latency (reads every request line).
5. `npx -y cloudwatch-logs-axi search <group> --level ERROR --grep <words>`: the raw lines behind one cause.
