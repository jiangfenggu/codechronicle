/**
 * M13 通知 —— 通道抽象。
 *
 * 现在只实现 FileChannel（写 alerts/）。
 * WebhookChannel 接口已预留：P4 只需实现 send()，主流程不用改。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Config } from "./types";

export type AlertLevel = "info" | "warn" | "error";

export interface Alert {
  level: AlertLevel;
  title: string;
  /** Markdown 正文 */
  body: string;
  /** 触发来源，例如 "run" / "repo:pm" */
  source: string;
}

export interface NotifyChannel {
  readonly name: string;
  readonly enabled: boolean;
  send(alert: Alert): Promise<void>;
}

/** 写文件。每个告警一个 .md，文件名带时间戳。 */
export class FileChannel implements NotifyChannel {
  readonly name = "file";

  constructor(
    private readonly dir: string,
    readonly enabled: boolean,
  ) {}

  async send(alert: Alert): Promise<void> {
    if (!this.enabled) return;
    fs.mkdirSync(this.dir, { recursive: true });
    const ts = new Date();
    const pad = (n: number): string => String(n).padStart(2, "0");
    const stamp =
      `${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}-` +
      `${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`;
    const safeSource = alert.source.replace(/[^\w\-.]/g, "_");
    const file = path.join(this.dir, `${stamp}-${alert.level}-${safeSource}.md`);
    const content =
      `# [${alert.level.toUpperCase()}] ${alert.title}\n\n` +
      `- 时间: ${ts.toISOString()}\n` +
      `- 来源: ${alert.source}\n\n` +
      `${alert.body}\n`;
    fs.writeFileSync(file, content, "utf8");
  }
}

/**
 * Webhook 通道 —— P4 实现。
 * 预留原因：方案要求"后续补充"，现在只留位，不引入网络依赖。
 */
export class WebhookChannel implements NotifyChannel {
  readonly name = "webhook";
  readonly enabled: boolean;

  constructor(
    url: string,
    enabled: boolean,
    private readonly onlyOnProblem: boolean,
  ) {
    this.enabled = enabled && url.trim() !== "";
  }

  async send(alert: Alert): Promise<void> {
    if (!this.enabled) return;
    if (this.onlyOnProblem && alert.level === "info") return;
    // P4: 在此实现 HTTP POST。当前刻意留空并由主流程提示。
    throw new Error("WebhookChannel 尚未实现（P4 阶段接入）");
  }
}

export function buildChannels(config: Config): NotifyChannel[] {
  return [
    new FileChannel(config.paths.alerts, config.notify.fileChannel.enabled),
    new WebhookChannel(
      config.notify.webhook.url,
      config.notify.webhook.enabled,
      config.notify.webhook.onlyOnProblem,
    ),
  ];
}

/** 只把非 info 级别推给通道；成功静默 —— 避免"每天都说一切正常"导致你把它静音 */
export async function dispatch(
  channels: NotifyChannel[],
  alert: Alert,
): Promise<{ channel: string; error: string }[]> {
  const failures: { channel: string; error: string }[] = [];
  for (const ch of channels) {
    if (!ch.enabled) continue;
    try {
      await ch.send(alert);
    } catch (err) {
      failures.push({ channel: ch.name, error: (err as Error).message });
    }
  }
  return failures;
}
