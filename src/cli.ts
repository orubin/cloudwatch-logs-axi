import { runAxiCli } from "axi-sdk-js";
import { BIN, errors, groups, home, request, routes, search } from "./commands.js";
import { VERSION } from "./version.js";

export const DESCRIPTION = "Read AWS CloudWatch Logs for agents: errors grouped by cause, one request's story, per-route status and latency, with PII redacted";

const AWS = `  --profile <name>   AWS profile (default: $AWS_PROFILE)
  --region <region>  AWS region (default: $AWS_REGION or the profile's)`;

export const TOP_LEVEL_HELP = `usage: ${BIN} [command] [args] [flags]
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
  ${BIN} groups --prefix /aws/eks
  ${BIN} errors /aws/containers/orders --since 2h
  ${BIN} request /aws/containers/orders 7f3c2a90-1b2c-4d5e-8f90-123456789abc
  ${BIN} routes /aws/containers/orders --since 6h --sort p95
`;

const COMMAND_HELP: Record<string, string> = {
  groups: `usage: ${BIN} groups [flags]
Log groups with stored size and retention.
flags[4]:
  --prefix <text>    only groups whose name starts with text
  --limit <n>        groups to show (default 50)
${AWS}
examples:
  ${BIN} groups --prefix /aws/lambda/
`,
  errors: `usage: ${BIN} errors <log-group> [flags]
ERROR lines (WARN too with --warn) grouped by cause: message plus the error field, numbers and ids normalized.
flags[9]:
  --since <time>     15m, 2h, 3d, an ISO date or time (2026-01-05, 2026-01-05T10:00:00Z) or epoch ms (default 1h); also --start, --start-time
  --until <time>     end of the window (default now)
  --warn             include WARN lines
  --limit <n>        groups to show (default 15)
  --scan <n>         candidate lines to read at most (default 200000, paged)
  --raw              do not redact
  --full             do not truncate the example line
${AWS}
examples:
  ${BIN} errors /aws/containers/orders --since 6h
  ${BIN} errors /aws/containers/orders --since 2026-01-05T10:00:00Z --until 2026-01-05T11:00:00Z --warn
`,
  request: `usage: ${BIN} request <log-group> <id> [flags]
Every line that contains the id (request id, trace id, record or order number), oldest first, with a summary.
flags[7]:
  --since <time>     default 24h
  --until <time>     default now
  --limit <n>        lines to show (default 100)
  --full             do not truncate lines
  --raw              do not redact
${AWS}
examples:
  ${BIN} request /aws/containers/orders 7f3c2a90-1b2c-4d5e-8f90-123456789abc --since 2h
`,
  routes: `usage: ${BIN} routes <log-group> [flags]
Aggregates request log lines that carry a path and a status (and a latency, if any) per method and route; ids in paths become :id.
Latency: a key ending in _ms/_us/_ns/_s says its unit; a bare integer field is read as nanoseconds (Go time.Duration) when its median is 100,000 or more or a value reaches 1,000,000, else as ms; a bare fraction is ms; "12ms" / "1.5s" strings carry their unit; --latency-unit overrides.
flags[11]:
  --since <time>     default 1h
  --until <time>     default now
  --pattern <p>      CloudWatch filter pattern for request lines (default '"status"'; '"status" -"health"' drops health checks)
  --prefix <path>    only routes whose path starts with this
  --sort <key>       errors (default), count or p95
  --limit <n>        routes to show (default 20)
  --errors-only      only 4xx/5xx lines, filtered by CloudWatch: much faster for "which routes fail" (no totals or latency)
  --latency-unit <u> ns, us, ms or s, when the logs use another convention
  --scan <n>         lines to read at most (default 500000, paged)
${AWS}
examples:
  ${BIN} routes /aws/containers/orders --since 6h --errors-only
  ${BIN} routes /aws/containers/orders --pattern '"request handled"' --prefix /api/v1/orders --sort p95
`,
  search: `usage: ${BIN} search <log-group> [flags]
Lines in a window, latest last. --pattern is filtered by CloudWatch; --level and --grep after parsing.
flags[11]:
  --since <time>     default 1h
  --until <time>     default now
  --pattern <p>      CloudWatch filter pattern, for example '"timeout"' or '{ $.status = 500 }'
  --level <level>    ERROR, WARN, INFO, DEBUG
  --grep <text>      case-insensitive text match on the line before redaction (output stays redacted)
  --scan <n>         lines to read at most (default 200000, paged); the newest matches are kept
  --limit <n>        lines to show (default 50)
  --full             do not truncate lines
  --raw              do not redact
${AWS}
examples:
  ${BIN} search /aws/containers/orders --level ERROR --since 30m
  ${BIN} search /aws/containers/orders --pattern '"payment"' --grep declined
`,
};

export async function main(argv = process.argv.slice(2)): Promise<void> {
  await runAxiCli({
    description: DESCRIPTION,
    version: VERSION,
    argv,
    topLevelHelp: TOP_LEVEL_HELP,
    getCommandHelp: (command) => (Object.hasOwn(COMMAND_HELP, command) ? COMMAND_HELP[command] : undefined),
    home: () => home(),
    commands: Object.assign(Object.create(null) as Record<string, (args: string[]) => unknown>, {
      groups: (args: string[]) => groups(args),
      errors: (args: string[]) => errors(args),
      request: (args: string[]) => request(args),
      routes: (args: string[]) => routes(args),
      search: (args: string[]) => search(args),
    }) as Parameters<typeof runAxiCli>[0]["commands"],
  });
}
