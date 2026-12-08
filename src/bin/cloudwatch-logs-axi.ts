#!/usr/bin/env node
import { tryFastPath } from "axi-sdk-js/fast-path";
// Leaf module: node builtins only, so `--version` never loads the command graph.
import { VERSION } from "../version.js";

if (!tryFastPath(process.argv.slice(2), { version: VERSION })) {
  const { main } = await import("../cli.js");
  await main();
}
