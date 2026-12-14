import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ArtifactRef } from "@open-factory/spec";
import {
  buildSlackApprovalBlocks,
  parseSlackSocketEnvelope,
  SlackApprovalWorkerDriver,
  SlackHumanChannel,
} from "./index.js";

const SAMPLE_ARTIFACT: ArtifactRef = {
  name: "spec.md",
  digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  sizeBytes: 1280,
  mediaType: "text/markdown",
  casUri: "cas://sha256/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
};

describe("SlackApprovalWorkerDriver", () => {
  it("builds Block Kit payload containing resume commands and CAS artifact digests", () => {
    const payload = buildSlackApprovalBlocks({
      runId: "run_abc123",
      stepId: "clarify_spec",
      resumeToken: "slack_tok999",
      prompt: "Please confirm OAuth scope requirements",
      inputs: { "spec.md": SAMPLE_ARTIFACT },
      channel: "C12345",
    });

    assert.equal(payload.channel, "C12345");
    assert.ok(payload.text.includes("run_abc123"));
    const serialized = JSON.stringify(payload.blocks);
    assert.ok(serialized.includes("factory resume run_abc123 --token slack_tok999 --approve"));
    assert.ok(serialized.includes("Please confirm OAuth scope requirements"));
    assert.ok(serialized.includes("spec.md"));
  });

  it("posts to Incoming Webhook and returns AWAITING_HUMAN with resumeToken", async () => {
    let capturedUrl = "";
    let capturedBody = "";
    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = String(init?.body ?? "");
      return new Response("ok", { status: 200 });
    };

    const driver = new SlackApprovalWorkerDriver({
      webhookUrl: "https://hooks.slack.com/services/T00/B00/XXXX",
      fetchImpl: mockFetch,
    });

    const result = await driver.execute({
      runId: "run_hook1",
      stepId: "approve_plan",
      workerRef: "slack-approval",
      prompt: "Approve rollout?",
      inputs: { "spec.md": SAMPLE_ARTIFACT },
      context: { iteration: 1 },
    });

    assert.equal(result.outcome, "AWAITING_HUMAN");
    assert.ok(result.resumeToken?.startsWith("slack_"));
    assert.equal(result.summary?.deliveryMode, "webhook");
    assert.equal(capturedUrl, "https://hooks.slack.com/services/T00/B00/XXXX");
    assert.ok(capturedBody.includes("Approve rollout?"));
  });

  it("posts via Slack Bot API chat.postMessage with Bearer token", async () => {
    let authHeader = "";
    const mockFetch: typeof fetch = async (_input, init) => {
      const headers = init?.headers as Record<string, string>;
      authHeader = headers.authorization ?? "";
      return new Response(JSON.stringify({ ok: true, ts: "1733600000.000100" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const driver = new SlackApprovalWorkerDriver({
      botToken: "xoxb-test-token",
      channel: "C99999",
      fetchImpl: mockFetch,
    });

    const result = await driver.execute({
      runId: "run_bot1",
      stepId: "approve_pr",
      workerRef: "slack-approval",
      inputs: {},
      context: {},
    });

    assert.equal(result.outcome, "AWAITING_HUMAN");
    assert.equal(authHeader, "Bearer xoxb-test-token");
    assert.equal(result.summary?.deliveryMode, "bot-api");
    assert.equal(result.summary?.messageTs, "1733600000.000100");
  });

  it("falls back cleanly to dry-run preview when no Slack credentials are set", async () => {
    const driver = new SlackApprovalWorkerDriver({
      webhookUrl: undefined,
      botToken: undefined,
      channel: undefined,
    });

    // Clear env temporarily if present in host environment
    const prevWebhook = process.env.SLACK_WEBHOOK_URL;
    const prevToken = process.env.SLACK_BOT_TOKEN;
    delete process.env.SLACK_WEBHOOK_URL;
    delete process.env.SLACK_BOT_TOKEN;

    try {
      const cleanDriver = new SlackApprovalWorkerDriver();
      const result = await cleanDriver.execute({
        runId: "run_dry1",
        stepId: "approve_spec",
        workerRef: "slack-approval",
        inputs: {},
        context: {},
      });
      assert.equal(result.outcome, "AWAITING_HUMAN");
      assert.equal(result.summary?.deliveryMode, "dry-run");
      assert.ok(result.resumeToken);
    } finally {
      if (prevWebhook !== undefined) process.env.SLACK_WEBHOOK_URL = prevWebhook;
      if (prevToken !== undefined) process.env.SLACK_BOT_TOKEN = prevToken;
    }
    assert.ok(driver.handshake.capabilities.includes("worker.slack"));
  });

  it("SlackHumanChannel posts inline spec.md preview + buttons and parses Socket Mode button clicks & thread replies", async () => {
    let postedBody: Record<string, unknown> | undefined;
    const acked: string[] = [];
    let messageHandler: ((ev: { data: string }) => void) | undefined;

    class MockWebSocket {
      constructor(public url: string) {}
      addEventListener(type: string, fn: (ev: { data: string }) => void) {
        if (type === "message") messageHandler = fn;
      }
      send(data: string) {
        acked.push(data);
      }
      close() {}
    }

    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("chat.postMessage")) {
        postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true, ts: "1734000000.000200" }), { status: 200 });
      }
      if (target.includes("apps.connections.open")) {
        return new Response(JSON.stringify({ ok: true, url: "wss://mock.slack.test/socket" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const channel = new SlackHumanChannel({
      botToken: "xoxb-test",
      appToken: "xapp-test",
      channel: "C123",
      fetchImpl: mockFetch,
      webSocketCtor: MockWebSocket as unknown as typeof WebSocket,
    });

    await channel.present({
      runId: "run_slk_1",
      stepId: "clarify",
      resumeToken: "tok_slk_1",
      prompt: "Review spec",
      canRevise: true,
      loopTo: "spec",
      artifacts: [
        { name: "spec.md", digest: "sha256:abcdef0123456789", preview: "# Spec\nAdd OAuth2 PKCE" },
      ],
    });

    assert.ok(JSON.stringify(postedBody).includes("Add OAuth2 PKCE"));
    assert.ok(JSON.stringify(postedBody).includes("of_approve"));
    assert.ok(JSON.stringify(postedBody).includes("of_revise"));

    const received: Array<{ runId: string; decision: string; text?: string; actor?: string }> = [];
    const stop = await channel.listen((resp) => {
      received.push(resp);
    });

    messageHandler?.({
      data: JSON.stringify({
        envelope_id: "env_1",
        type: "interactive",
        payload: {
          type: "block_actions",
          user: { username: "dev1" },
          actions: [
            {
              action_id: "of_approve",
              value: JSON.stringify({ runId: "run_slk_1", resumeToken: "tok_slk_1" }),
            },
          ],
        },
      }),
    });

    messageHandler?.({
      data: JSON.stringify({
        envelope_id: "env_2",
        type: "events_api",
        payload: {
          event: {
            type: "message",
            thread_ts: "1734000000.000200",
            user: "U999",
            text: "/revise Add SAML support too",
          },
        },
      }),
    });

    await new Promise((r) => setTimeout(r, 10));
    await stop();

    assert.equal(acked.length, 2);
    assert.equal(received.length, 2);
    assert.equal(received[0]!.decision, "approve");
    assert.equal(received[0]!.actor, "dev1");
    assert.equal(received[1]!.decision, "revise");
    assert.equal(received[1]!.text, "Add SAML support too");

    const threadMap = new Map([["ts1", { runId: "r1", resumeToken: "t1", stepId: "clarify" }]]);
    const plain = parseSlackSocketEnvelope(
      {
        type: "events_api",
        payload: { event: { type: "message", thread_ts: "ts1", user: "U1", text: "Use Okta" } },
      },
      threadMap,
    );
    assert.deepEqual(plain, {
      runId: "r1",
      resumeToken: "t1",
      decision: "approve",
      text: "Use Okta",
      actor: "U1",
    });
  });
});
