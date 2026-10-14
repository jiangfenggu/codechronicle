import * as fs from "node:fs";
import * as path from "node:path";
import type { CommandSpec, ProjectConfig } from "./types";
import { realLocation, validateOutput } from "./paths";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("配置必须是对象");
  return value as Record<string, unknown>;
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`配置数值须为 ${min}～${max} 之间的整数`);
  }
  return value;
}

function command(value: unknown): CommandSpec {
  const o = object(value);
  if (typeof o.command !== "string" || !o.command.trim() || !Array.isArray(o.args) ||
    o.args.some((a) => typeof a !== "string" || /[\x00\r\n]/.test(a))) {
    throw new Error("命令必须包含 command 字符串和 args 字符串数组");
  }
  return { command: o.command, args: o.args as string[], timeoutMs: integer(o.timeoutMs, 180000, 100, 3600000) };
}

export function parseProjectConfig(value: unknown, base = process.cwd()): ProjectConfig {
  const o = object(value);
  if (typeof o.root !== "string" || typeof o.output !== "string" || !o.root || !o.output) {
    throw new Error("必须配置 root（源码目录）和 output（仓库外产物目录）");
  }
  const root = realLocation(path.resolve(base, o.root));
  if (!fs.statSync(root).isDirectory()) throw new Error("root 必须是目录");
  const output = realLocation(path.resolve(base, o.output));
  validateOutput(root, output);
  const validation: Record<string, CommandSpec[]> = Object.create(null) as Record<string, CommandSpec[]>;
  if (o.validation !== undefined) {
    for (const [repo, specs] of Object.entries(object(o.validation))) {
      if (!Array.isArray(specs)) throw new Error("validation 的每个仓库必须配置命令数组");
      validation[repo] = specs.map(command);
    }
  }
  const exclude = o.exclude ?? [];
  if (!Array.isArray(exclude) || exclude.some((v) => typeof v !== "string" || !v)) {
    throw new Error("exclude 必须是非空路径前缀字符串数组");
  }
  return {
    root, output, gitExe: typeof o.gitExe === "string" ? o.gitExe : "git",
    maxFiles: integer(o.maxFiles, 10000, 1, 200000),
    maxFileBytes: integer(o.maxFileBytes, 256000, 1024, 2000000),
    maxIndexBytes: integer(o.maxIndexBytes, 32000000, 1024, 512000000),
    historyBatch: integer(o.historyBatch, 100, 1, 10000),
    maxHistory: integer(o.maxHistory, 10000, 1, 1000000),
    maxDiffChars: integer(o.maxDiffChars, 12000, 0, 100000),
    contextChars: integer(o.contextChars, 100000, 4000, 500000),
    maxReadFiles: integer(o.maxReadFiles, 20, 1, 100),
    exclude: exclude as string[], validation,
    ...(o.ai === undefined ? {} : { ai: command(o.ai) }),
  };
}

export function loadProjectConfig(file: string): ProjectConfig {
  return parseProjectConfig(JSON.parse(fs.readFileSync(file, "utf8")), path.dirname(path.resolve(file)));
}
