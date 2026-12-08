import { AxiError } from "axi-sdk-js";

export type FlagKind = "string" | "number" | "boolean";

export interface CommandSpec {
  name: string;
  flags: Record<string, FlagKind>;
  /** Most positionals the command takes. */
  maxPositionals: number;
  usage: string;
}

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | number | boolean>;
}

/**
 * Parses `args` against one command's flags. Unknown flags, missing values and extra positionals
 * fail before any work, with exit code 2 and the valid flags listed (AXI principle 6).
 */
export function parseArgs(args: string[], spec: CommandSpec): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | number | boolean> = {};
  const valid = Object.keys(spec.flags)
    .map((f) => `--${f}`)
    .join(", ");
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--") || arg === "-") {
      if (arg.startsWith("-") && arg.length > 1 && !/^-\d/.test(arg)) {
        throw usageError(`unknown flag ${arg} for \`${spec.name}\``, spec, valid);
      }
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    const kind = spec.flags[name];
    if (!kind) throw usageError(`unknown flag --${name} for \`${spec.name}\``, spec, valid);
    if (kind === "boolean") {
      if (eq >= 0) throw usageError(`--${name} takes no value`, spec, valid);
      flags[name] = true;
      continue;
    }
    const value = eq >= 0 ? arg.slice(eq + 1) : args[++i];
    if (value === undefined || (eq < 0 && value.startsWith("--"))) {
      throw usageError(`--${name} needs a value`, spec, valid);
    }
    if (kind === "number") {
      const n = Number(value);
      if (!Number.isInteger(n) || n <= 0) throw usageError(`--${name} must be a positive whole number, got "${value}"`, spec, valid);
      flags[name] = n;
    } else {
      flags[name] = value;
    }
  }
  if (positionals.length > spec.maxPositionals) {
    throw usageError(
      `\`${spec.name}\` takes at most ${spec.maxPositionals} argument${spec.maxPositionals === 1 ? "" : "s"}, got ${positionals.length}: ${positionals.join(" ")}`,
      spec,
      valid,
    );
  }
  return { positionals, flags };
}

function usageError(message: string, spec: CommandSpec, valid: string): AxiError {
  return new AxiError(message, "VALIDATION_ERROR", [
    `Usage: ${spec.usage}`,
    valid ? `Valid flags for \`${spec.name}\`: ${valid} (--help always works)` : `\`${spec.name}\` takes no flags`,
  ]);
}

export function str(p: ParsedArgs, name: string): string | undefined {
  const v = p.flags[name];
  return typeof v === "string" ? v : undefined;
}

export function num(p: ParsedArgs, name: string, fallback: number): number {
  const v = p.flags[name];
  return typeof v === "number" ? v : fallback;
}

export function bool(p: ParsedArgs, name: string): boolean {
  return p.flags[name] === true;
}
