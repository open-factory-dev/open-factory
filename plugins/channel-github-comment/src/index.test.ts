import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HumanApprovalResponse } from "@open-factory/spec";
import {
  GithubCommentHumanChannel,
  extractApprovalMarker,
  parseGithubApprovalReply,
  renderGithubApprovalComment,
} from "./index.js";

describe("GithubCommentHumanChannel (v0.8 bidirectional gh CLI channel)", () => {
  it("renders inline artifact previews and parses /approve, /revise, /reject replies", () => {
    const md = renderGithubApprovalComment({
      runId: "run_abc123",
      stepId: "clarify",
      resumeToken: "approve_tok_1",
      prompt: "Review spec.md and reply",
      canRevise: true,
      loopTo: "spec",
      artifacts: [
        { name: "spec.md", digest: "sha256:1234567890abcdef123456", preview: "# Spec\nAdd OAuth" },
      ],
    });
    assert.ok(md.includes("Review spec.md"));
    assert.ok(md.includes("Add OAuth"));
    assert.ok(md.includes("/revise <feedback>"));

    const marker = extractApprovalMarker(md);
    assert.deepEqual(marker, { runId: "run_abc123", stepId: "clarify" });
    assert.equal(md.includes("approve_tok_1"), false);

    assert.equal(parseGithubApprovalReply(md), undefined); // ignores bot's own prompt
    assert.deepEqual(parseGithubApprovalReply("/approve Use PKCE"), {
      decision: "approve",
      text: "Use PKCE",
    });
    assert.deepEqual(parseGithubApprovalReply("/revise Keep doctor command"), {
      decision: "revise",
      text: "Keep doctor command",
    });
    assert.deepEqual(parseGithubApprovalReply("/reject"), {
      decision: "reject",
      text: undefined,
    });
  });

  it("presents review comment via gh CLI and polls authorized human replies", async () => {
    const postedBodies: string[] = [];
    const responses: HumanApprovalResponse[] = [];

    const channel = new GithubCommentHumanChannel({
      repo: "open-factory-dev/open-factory",
      issueNumber: 42,
      allowedActors: ["maintainer1"],
      execGh: async (args) => {
        if (args[0] === "issue" && args[1] === "comment") {
          const bodyIdx = args.indexOf("--body");
          postedBodies.push(args[bodyIdx + 1]!);
          return "https://github.com/open-factory-dev/open-factory/issues/42#issuecomment-1";
        }
        if (args[0] === "issue" && args[1] === "view") {
          return JSON.stringify({
            comments: [
              { id: "c1", body: postedBodies[0]!, author: { login: "factory-bot" } },
              { id: "c2", body: "/approve ignored unauthorized", author: { login: "random-user" } },
              { id: "c3", body: "/revise Add edge case tests", author: { login: "maintainer1" } },
            ],
          });
        }
        throw new Error(`Unexpected gh call: ${args.join(" ")}`);
      },
    });

    await channel.present({
      runId: "run_gh_1",
      stepId: "clarify",
      resumeToken: "tok_gh_1",
      prompt: "Check spec",
      canRevise: true,
      loopTo: "spec",
      artifacts: [],
    });
    assert.equal(postedBodies.length, 1);

    const count = await channel.pollOnce((r) => {
      responses.push(r);
    });
    assert.equal(count, 1);
    assert.deepEqual(responses[0], {
      runId: "run_gh_1",
      resumeToken: "tok_gh_1",
      decision: "revise",
      text: "Add edge case tests",
      actor: "maintainer1",
    });
  });
});
