#!/usr/bin/env node
import { runMcpWorker } from "./index.js";

function parseCliArgs(argv: string[]) {
  let server = process.env.FACTORY_MCP_SERVER ?? "";
  let tool = process.env.FACTORY_MCP_TOOL ?? "";
  let argsJson = process.env.FACTORY_MCP_ARGS ?? "{}";
  let output = process.env.FACTORY_OUTPUT_FILE;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--server" && argv[i + 1]) {
      server = argv[++i]!;
    } else if (a === "--tool" && argv[i + 1]) {
      tool = argv[++i]!;
    } else if (a === "--args" && argv[i + 1]) {
      argsJson = argv[++i]!;
    } else if (a === "--output" && argv[i + 1]) {
      output = argv[++i]!;
    }
  }
  return { server, tool, argsJson, output };
}

const { server, tool, argsJson, output } = parseCliArgs(process.argv.slice(2));
if (!server || !tool) {
  console.error("Usage: open-factory-mcp-worker --server \"<cmd args...>\" --tool <toolName> [--args '<json>'] [--output <file>]");
  process.exit(1);
}

const inputDir = process.env.FACTORY_IN ?? "/factory/in";
const outputDir = process.env.FACTORY_OUT ?? "/factory/out";
const serverCommand = server.trim().split(/\s+/);
const toolArgs = JSON.parse(argsJson) as Record<string, unknown>;

runMcpWorker({
  inputDir,
  outputDir,
  serverCommand,
  toolName: tool,
  toolArgs,
  outputFile: output,
  cwd: process.env.FACTORY_WORKSPACE_ROOT ?? process.cwd(),
}).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
