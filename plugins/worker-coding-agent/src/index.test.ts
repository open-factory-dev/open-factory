import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatClaudeStreamEvent, parseClaudeJsonOutput } from "./index.js";

describe("worker-coding-agent live stream-json logging", () => {
  it("formats Claude stream-json init, tool calls (repo-relative), errors, and result metrics", () => {
    const repoDir = "/tmp/open-factory-agent-ws-123/repo";

    const initLine = JSON.stringify({
      type: "system",
      subtype: "init",
      model: "claude-sonnet-4-6",
      tools: ["Read", "Glob", "Grep"],
    });
    assert.deepEqual(formatClaudeStreamEvent(initLine, repoDir), [
      "[claude] model=claude-sonnet-4-6 · tools=Read,Glob,Grep",
    ]);

    const toolUseLine = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Checking where studio is wired up.\nMore details..." },
          {
            type: "tool_use",
            id: "tu_1",
            name: "Read",
            input: { file_path: `${repoDir}/packages/cli/src/studio.ts` },
          },
          {
            type: "tool_use",
            id: "tu_2",
            name: "Grep",
            input: { pattern: "startStudioServer", path: `${repoDir}/packages/cli` },
          },
        ],
      },
    });
    assert.deepEqual(formatClaudeStreamEvent(toolUseLine, repoDir), [
      "[claude] Checking where studio is wired up.",
      "[claude] → Read packages/cli/src/studio.ts",
      '[claude] → Grep "startStudioServer" in packages/cli',
    ]);

    const toolErrLine = JSON.stringify({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tu_1", is_error: true, content: "File not found" },
        ],
      },
    });
    assert.deepEqual(formatClaudeStreamEvent(toolErrLine, repoDir), [
      "[claude] ! tool error: File not found",
    ]);

    const resultLine = JSON.stringify({
      type: "result",
      subtype: "success",
      result: "# Spec\nRemove studio cleanly.",
      num_turns: 4,
      total_cost_usd: 0.0321,
      model: "claude-sonnet-4-6",
      usage: { input_tokens: 9500, output_tokens: 820 },
    });
    assert.deepEqual(formatClaudeStreamEvent(resultLine, repoDir), [
      "[claude] done (4 turns · $0.0321 · 9500 in / 820 out)",
    ]);

    const parsed = parseClaudeJsonOutput([initLine, toolUseLine, resultLine].join("\n"));
    assert.equal(parsed.resultText, "# Spec\nRemove studio cleanly.");
    assert.equal(parsed.model, "claude-sonnet-4-6");
    assert.equal(parsed.toolCalls, 4);
    assert.equal(parsed.costUsd, 0.0321);
    assert.equal(parsed.inputTokens, 9500);
    assert.equal(parsed.outputTokens, 820);
  });
});
