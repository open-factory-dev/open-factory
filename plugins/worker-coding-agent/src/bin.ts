#!/usr/bin/env node
import { runCodingAgentWorker, type AgentBackend, type AgentMode } from "./index.js";

const inputDir = process.env.FACTORY_IN;
const outputDir = process.env.FACTORY_OUT;

if (!inputDir || !outputDir) {
  console.error("FACTORY_IN and FACTORY_OUT environment variables are required.");
  process.exit(1);
}

const argv = process.argv.slice(2);
let mode: AgentMode | undefined;
let agent: AgentBackend | undefined;
let model: string | undefined;
let promptFile: string | undefined;
let outputFile: string | undefined;

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--mode" && argv[i + 1]) {
    mode = argv[++i] as AgentMode;
  } else if (arg === "--agent" && argv[i + 1]) {
    agent = argv[++i] as AgentBackend;
  } else if (arg === "--model" && argv[i + 1]) {
    model = argv[++i];
  } else if (arg === "--prompt-file" && argv[i + 1]) {
    promptFile = argv[++i];
  } else if (arg === "--output" && argv[i + 1]) {
    outputFile = argv[++i];
  }
}

try {
  await runCodingAgentWorker({ inputDir, outputDir, mode, agent, model, promptFile, outputFile });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
