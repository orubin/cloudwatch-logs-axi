# cloudwatch-logs-axi

An [AXI](https://axi.md) CLI that reads AWS CloudWatch Logs for agents. Read `README.md` first.

- Read-only by design: the only AWS calls are `sts get-caller-identity`, `logs describe-log-groups` and `logs filter-log-events`, through the `aws` CLI (src/commands.ts `aws()`). A test fails if any other call appears. Never add a write call.
- Redaction is on by default (src/logs.ts): emails, Israeli phone and ID numbers, card-like numbers, JWTs, bearer tokens, and fields named like secrets or personal data. `--raw` turns it off.
- Kubernetes shipper envelopes (fluent-bit, fluentd) are unwrapped to the app's own line, and the pod name becomes the source.
- Tests run against `test/fake/aws.mjs` with synthetic events in `test/fake/events.json`. Never commit real log events, group names, account ids or profile names.
- No session-start hook: it would call AWS at every session start. The skill covers discovery.
- Generated files: `skills/cloudwatch-logs-axi/SKILL.md` (`npm run build:skill`) and `plugin/cloudwatch-logs-axi.mjs` (`npm run build:plugin`). `npm run check` fails when either is stale.

## Deliberate limits

Do not "fix" these with value-based guesses; each was tried and failed review:

- Bare integer latency fields are always nanoseconds. A median or max threshold misreads fast Go services or slow ms services. `--latency-unit` and the `routes` hint cover the rest.
- Redaction prefers hiding: dotted quads after a space are IPs, Luhn-valid 15-16 digit numbers are cards under any key. Narrowing these would let real IPs and cards through.
- Secret key names are a finite list (src/logs.ts SECRET_KEY). Add names when found; do not switch to matching "contains", which hid tokenCount and passengers.
