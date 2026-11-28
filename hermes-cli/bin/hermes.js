#!/usr/bin/env node
import { runCliCommand } from "../src/cli/commands.js";
import { startInteractiveTui } from "../src/tui/app.js";

const args = process.argv.slice(2);

if (args.length === 0) {
  await startInteractiveTui();
} else {
  const code = await runCliCommand(args);
  process.exit(code);
}
