import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  SPI_VERSION,
  type PluginHandshake,
  type PublisherDriver,
  type PublishRequest,
  type PublishResult,
} from "@open-factory/spec";

export interface NotifyPublisherOptions {
  publicationsDir?: string;
  webhookUrl?: string;
  fetchImpl?: typeof fetch;
}

export function buildNotifyPayload(req: PublishRequest, isSlack: boolean): Record<string, unknown> {
  const artifactCount = new Set(Object.values(req.artifacts).map((a) => a.digest)).size;
  const summaryLine = `🏭 Open Factory "${req.factoryName}" completed task "${req.task.title}" (Run ${req.runId} · SLSA L${req.ledger.slsaBuildLevel} · ${req.ledger.verifiedSignerCount} signed attestations · ${artifactCount} artifact(s))`;

  if (isSlack) {
    return {
      text: summaryLine,
      blocks: [
        {
          type: "header",
          text: {
            type: "plain_text",
            text: `Open Factory Run Completed: ${req.factoryName}`,
            emoji: true,
          },
        },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Run ID:*\n\`${req.runId}\`` },
            { type: "mrkdwn", text: `*SLSA Level:*\nL${req.ledger.slsaBuildLevel}` },
            { type: "mrkdwn", text: `*Task:*\n${req.task.title}` },
            {
              type: "mrkdwn",
              text: `*Attestations:*\n${req.ledger.verifiedSignerCount} verified`,
            },
          ],
        },
      ],
    };
  }

  return {
    event: "factory.published",
    runId: req.runId,
    factoryName: req.factoryName,
    publisherName: req.publisherName,
    task: {
      id: req.task.id,
      title: req.task.title,
      type: req.task.type,
    },
    ledger: {
      slsaBuildLevel: req.ledger.slsaBuildLevel,
      verifiedSignerCount: req.ledger.verifiedSignerCount,
      evalPassRate: req.ledger.summaries.eval?.passRate,
      criticalVulns: req.ledger.summaries.sbom?.criticalVulns,
    },
    artifacts: Object.entries(req.artifacts).map(([key, ref]) => ({
      key,
      name: ref.name,
      digest: ref.digest,
      sizeBytes: ref.sizeBytes,
    })),
    text: summaryLine,
  };
}

/**
 * Built-in End Notification Publisher (`driver: "notify"`).
 * Sends verified completion summaries to Slack (Block Kit) or any HTTP webhook,
 * falling back cleanly to a persisted dry-run JSON receipt when no URL is configured.
 */
export class NotifyPublisherDriver implements PublisherDriver {
  readonly handshake: PluginHandshake = {
    spiVersion: SPI_VERSION,
    name: "notify",
    capabilities: ["publisher.notify", "publisher.slack", "publisher.webhook"],
  };

  private readonly publicationsDir: string;
  private readonly defaultWebhookUrl?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: NotifyPublisherOptions = {}) {
    this.publicationsDir = opts.publicationsDir ?? path.join(process.cwd(), ".factory", "publications");
    this.defaultWebhookUrl = opts.webhookUrl;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    const optUrl =
      typeof req.options?.webhookUrl === "string" ? req.options.webhookUrl.trim() : undefined;
    const targetUrl =
      optUrl ||
      this.defaultWebhookUrl ||
      process.env.FACTORY_NOTIFY_WEBHOOK_URL ||
      process.env.SLACK_WEBHOOK_URL;
    const dryRun = req.options?.dryRun === true || !targetUrl;
    const isSlack = Boolean(targetUrl && targetUrl.includes("hooks.slack.com"));
    const payload = buildNotifyPayload(req, isSlack);
    const publishId = `notify_${randomUUID().slice(0, 10)}`;

    if (!dryRun && targetUrl) {
      const resp = await this.fetchImpl(targetUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(`Notify publisher webhook failed (${resp.status}): ${text.slice(0, 200)}`);
      }
      return {
        publishId,
        url: targetUrl,
        summary: `Delivered ${isSlack ? "Slack" : "webhook"} notification for run ${req.runId}`,
      };
    }

    await mkdir(this.publicationsDir, { recursive: true });
    const outFile = path.join(this.publicationsDir, `${req.runId}-${req.publisherName}-notify.json`);
    await writeFile(outFile, JSON.stringify(payload, null, 2) + "\n", "utf8");
    return {
      publishId,
      url: `file://${outFile}`,
      summary: `Wrote notification receipt to ${outFile} (dry-run)`,
    };
  }
}
