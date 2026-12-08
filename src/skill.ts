import { DESCRIPTION, TOP_LEVEL_HELP } from "./cli.js";
import { BIN } from "./commands.js";

/** SKILL.md, generated from the CLI's own help so the two never drift. */
export function createSkillMarkdown(): string {
  const help = TOP_LEVEL_HELP.replaceAll(`  ${BIN}`, `  npx -y ${BIN}`);
  return `---
name: ${BIN}
description: Use whenever AWS CloudWatch logs need reading - why a request failed, what errors a service logged, which routes return 5xx or are slow, or what one request, order or record id did. Read-only, redacts PII, unwraps Kubernetes log envelopes. Use it instead of raw \`aws logs filter-log-events\` or \`aws logs tail\`.
---

# ${BIN}

${DESCRIPTION}.

Prefer it over \`aws logs filter-log-events\`, \`aws logs tail\` and Logs Insights by hand: it answers in a few rows what raw events spread over thousands of JSON lines, and it never prints emails, phone or ID numbers, tokens or secret-named fields unless asked with \`--raw\`.

## Start here

Use the first form that works:

1. \`node "\${CLAUDE_PLUGIN_ROOT}/plugin/${BIN}.mjs"\` inside the Claude Code plugin (bundled, no install)
2. \`${BIN}\` when installed with \`npm i -g ${BIN}\`
3. \`npx -y ${BIN}\` anywhere else

It uses the AWS CLI's own login: pass \`--profile\` and \`--region\` (or set AWS_PROFILE / AWS_REGION). If it reports expired credentials, a person has to run \`aws sso login --profile <name>\`.

For a fixed window, pass both ends as ISO times (\`--start\`/\`--end\` and \`--start-time\`/\`--end-time\` work too):

\`\`\`
npx -y ${BIN} errors <log-group> --since 2026-01-05T06:00:00Z --until 2026-01-05T16:00:00Z --profile <p> --region <r>
\`\`\`

## Commands

\`\`\`
${help.trim()}
\`\`\`

## Typical investigation

1. \`npx -y ${BIN} groups --prefix <service>\`: find the log group.
2. \`npx -y ${BIN} errors <group> --since 2h\`: what is failing, grouped by cause, with first and last seen.
3. \`npx -y ${BIN} request <group> <id> --since 24h\`: everything one request, order or record logged, in order.
4. \`npx -y ${BIN} routes <group> --since 6h --errors-only\`: which endpoints return 4xx/5xx, fast (CloudWatch filters the error lines). Drop \`--errors-only\` for totals and p50/p95 latency (reads every request line).
5. \`npx -y ${BIN} search <group> --level ERROR --grep <words>\`: the raw lines behind one cause.
`;
}
