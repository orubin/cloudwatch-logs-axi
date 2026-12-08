#!/usr/bin/env node
// Benchmark: the same headless Claude Code agent answers the same questions about the same test
// artifacts, once with this plugin loaded (axi) and once with only its built-in tools (baseline).
//
//   node bench/run.mjs --tasks tasks.json --out results/ [--reps 3] [--model claude-sonnet-5-5] [--jobs 4]
//
// tasks.json: [{ "id", "prompt", "files": { "<name in workspace>": "<source path>" }, "expect": ["<regex>", ...] }]
// Every run gets a fresh temp workspace holding only that task's files. Both conditions get the
// identical prompt and tools; the axi run differs only by `--plugin-dir` (session hook + skill).
// User settings, MCP servers and other plugins are left out of both.
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
if (!args.tasks || !args.out) {
  console.error("usage: node bench/run.mjs --tasks tasks.json --out <dir> [--reps 3] [--model <id>] [--jobs 4] [--only <task>]");
  process.exit(2);
}
const PLUGIN = resolve(fileURLToPath(new URL("..", import.meta.url)));
const TOOL = JSON.parse(readFileSync(join(PLUGIN, "package.json"), "utf8")).name;
const tasks = JSON.parse(readFileSync(args.tasks, "utf8")).filter((t) => !args.only || t.id === args.only);
const reps = Number(args.reps ?? 3);
const jobs = Number(args.jobs ?? 4);
const model = args.model ?? "claude-sonnet-5-5";
const conditions = (args.conditions ?? "baseline,axi").split(",");
mkdirSync(args.out, { recursive: true });

// Only tasks that bring files are told to work from them; others (live services) are not restricted.
const suffix = (task) =>
  (Object.keys(task.files).length ? "\n\nThe files are in the current directory. Work only from them." : "") +
  " End your reply with one line that starts with `ANSWER:` and gives the answer.";

function runOne(task, condition, rep) {
  const ws = mkdtempSync(join(tmpdir(), `bench-${task.id}-${condition}-`));
  for (const [name, src] of Object.entries(task.files)) cpSync(src, name === "." ? ws : join(ws, name), { recursive: true });
  const cli = [
    "-p",
    task.prompt + suffix(task),
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    model,
    "--setting-sources",
    "project",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--allowedTools",
    "Bash Read Grep Glob",
    "--max-budget-usd",
    "2",
  ];
  if (condition === "axi") cli.push("--plugin-dir", PLUGIN);
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn("claude", cli, { cwd: ws, stdio: ["ignore", "pipe", "pipe"] });
    child.on("error", (e) => {
      console.error(`cannot start claude: ${e.message}. Install Claude Code and put \`claude\` on PATH.`);
      process.exit(1);
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      // stream-json: one event per line; the last `result` event carries cost, turns and usage.
      let r = { is_error: true, result: err.slice(-500) };
      const commands = [];
      for (const line of out.split("\n")) {
        if (!line.trim()) continue;
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (e.type === "result") r = e;
        for (const c of e.message?.content ?? []) {
          if (c.type === "tool_use") commands.push(`${c.name}: ${String(c.input?.command ?? c.input?.file_path ?? c.input?.pattern ?? "").slice(0, 160)}`);
        }
      }
      const answer = String(r.result ?? "");
      const checks = task.expect.map((re) => new RegExp(re, "i").test(answer));
      if (checks.length === 0) throw new Error(`task ${task.id} has no expect patterns`);
      const u = r.usage ?? {};
      const row = {
        task: task.id,
        condition,
        rep,
        exit: code,
        correct: checks.every(Boolean),
        checks,
        cost_usd: r.total_cost_usd ?? null,
        turns: r.num_turns ?? null,
        seconds: Math.round((r.duration_ms ?? Date.now() - started) / 100) / 10,
        input_tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
        output_tokens: u.output_tokens ?? 0,
        tool_calls: commands.length,
        used_axi: commands.some((c) => c.includes(TOOL)),
        commands,
        answer: answer.slice(-1500),
      };
      writeFileSync(join(args.out, `${task.id}-${condition}-${rep}.json`), JSON.stringify(row, null, 2));
      rmSync(ws, { recursive: true, force: true });
      console.error(
        `${row.correct ? "PASS" : "FAIL"} ${task.id} ${condition}#${rep} $${row.cost_usd?.toFixed?.(3)} ${row.turns} turns ${row.seconds}s${row.used_axi ? " (axi)" : ""}`,
      );
      done(row);
    });
  });
}

const queue = [];
for (let rep = 1; rep <= reps; rep += 1) for (const t of tasks) for (const c of conditions) queue.push([t, c, rep]);
const rows = [];
await Promise.all(
  Array.from({ length: jobs }, async () => {
    while (queue.length) rows.push(await runOne(...queue.shift()));
  }),
);

// Aggregate: per condition and per task x condition.
const agg = (list) => ({
  runs: list.length,
  success: list.filter((r) => r.correct).length / list.length,
  avg_cost_usd: list.reduce((s, r) => s + (r.cost_usd ?? 0), 0) / list.length,
  avg_turns: list.reduce((s, r) => s + (r.turns ?? 0), 0) / list.length,
  avg_seconds: list.reduce((s, r) => s + r.seconds, 0) / list.length,
  avg_input_tokens: list.reduce((s, r) => s + r.input_tokens, 0) / list.length,
  avg_output_tokens: list.reduce((s, r) => s + r.output_tokens, 0) / list.length,
  avg_tool_calls: list.reduce((s, r) => s + r.tool_calls, 0) / list.length,
  used_axi: list.filter((r) => r.used_axi).length,
});
const summary = {
  model,
  reps,
  date: new Date().toISOString().slice(0, 10),
  overall: Object.fromEntries(conditions.map((c) => [c, agg(rows.filter((r) => r.condition === c))])),
  tasks: Object.fromEntries(
    tasks.map((t) => [t.id, Object.fromEntries(conditions.map((c) => [c, agg(rows.filter((r) => r.task === t.id && r.condition === c))]))]),
  ),
};
writeFileSync(join(args.out, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary.overall, null, 2));
console.error(`wrote ${join(args.out, "summary.json")} (${basename(args.tasks)}, ${rows.length} runs)`);
