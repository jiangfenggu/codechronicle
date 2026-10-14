/**
 * 日志。同时写文件（logs/YYYY-MM-DD.log）与 stdout。
 * 文件一律 UTF-8；控制台输出交给 run.cmd 重定向。
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

function pad(n: number, w = 2): string {
  return String(n).padStart(w, "0");
}

export function dateStamp(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function timeStamp(d = new Date()): string {
  return `${dateStamp(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export class Logger {
  private readonly stream: fs.WriteStream;
  private readonly logFilePath: string;
  private readonly logDir: string;

  constructor(logDir: string, runId: string) {
    this.logDir = logDir;
    fs.mkdirSync(logDir, { recursive: true });
    this.logFilePath = path.join(logDir, `${dateStamp()}.log`);
    this.stream = fs.createWriteStream(this.logFilePath, { flags: "a", encoding: "utf8" });
    this.write("INFO", `========== 运行开始 runId=${runId} ==========`);
  }

  get filePath(): string {
    return this.logFilePath;
  }

  get dir(): string {
    return this.logDir;
  }

  private write(level: LogLevel, message: string): void {
    const line = `[${timeStamp()}] [${level}] ${message}`;
    this.stream.write(line + "\n");
    if (level === "ERROR") console.error(line);
    else if (level === "WARN") console.warn(line);
    else console.log(line);
  }

  debug(message: string): void {
    if (process.env.GITPULL_DEBUG === "1") this.write("DEBUG", message);
  }
  info(message: string): void {
    this.write("INFO", message);
  }
  warn(message: string): void {
    this.write("WARN", message);
  }
  error(message: string): void {
    this.write("ERROR", message);
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.stream.end(resolve));
  }
}
