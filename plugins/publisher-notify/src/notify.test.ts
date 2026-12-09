import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PublishRequest } from "@open-factory/spec";
import { NotifyPublisherDriver } from "./index.js";

function makeReq(overrides: Partial<PublishRequest> = {}): PublishRequest {
  return {
    runId: "run_notify1",
    factoryName: "nightly-audit",
    publisherName: "slack-summary",
    task: {
      id: "cron-1",
      type: "cron",
      title: "Nightly security scan",
      payload: {},
    },
    artifacts: {
      review: {
        name: "review.md",
        digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        sizeBytes: 512,
        mediaType: "text/markdown",
        casUri: "cas://sha256/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      },
    },
    ledger: {
      runId: "run_notify1",
      slsaBuildLevel: 3,
      verifiedSignerCount: 2,
      predicateTypes: ["https://slsa.dev/provenance/v1"],
      summaries: {
        eval: { passed: true, passRate: 1, metrics: {} },
        sbom: { criticalVulns: 0, highVulns: 0, mediumVulns: 0, lowVulns: 0 },
      },
      attestations: [],
    },
    options: {},
    ...overrides,
  };
}

describe("NotifyPublisherDriver", () => {
  it("posts Slack Block Kit payload to Slack Incoming Webhook", async () => {
    let seenUrl = "";
    let seenBody = "";
    const driver = new NotifyPublisherDriver({
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenBody = String(init?.body ?? "");
        return new Response("ok", { status: 200 });
      },
    });

    const res = await driver.publish(
      makeReq({ options: { webhookUrl: "https://hooks.slack.com/services/T/B/X" } }),
    );
    assert.ok(res.publishId.startsWith("notify_"));
    assert.equal(seenUrl, "https://hooks.slack.com/services/T/B/X");
    assert.ok(seenBody.includes('"blocks"'));
    assert.ok(seenBody.includes("Nightly security scan"));
  });

  it("writes dry-run JSON receipt when no webhook URL is set", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-notify-dry-"));
    const prevSlack = process.env.SLACK_WEBHOOK_URL;
    const prevNotify = process.env.FACTORY_NOTIFY_WEBHOOK_URL;
    delete process.env.SLACK_WEBHOOK_URL;
    delete process.env.FACTORY_NOTIFY_WEBHOOK_URL;

    try {
      const driver = new NotifyPublisherDriver({ publicationsDir: tmpDir });
      const res = await driver.publish(makeReq());
      assert.ok(res.url?.startsWith("file://"));
      const filePath = res.url!.slice("file://".length);
      const saved = JSON.parse(await readFile(filePath, "utf8")) as { event: string; runId: string };
      assert.equal(saved.event, "factory.published");
      assert.equal(saved.runId, "run_notify1");
    } finally {
      if (prevSlack !== undefined) process.env.SLACK_WEBHOOK_URL = prevSlack;
      if (prevNotify !== undefined) process.env.FACTORY_NOTIFY_WEBHOOK_URL = prevNotify;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
