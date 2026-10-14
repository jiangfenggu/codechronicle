/**
 * 进程执行层 —— 安全关键代码。
 *
 * 两条硬约束（来自方案评审）：
 *  1. spawn 一律传参数数组、shell:false。绝不把路径/内容拼进命令行字符串，
 *     以规避中文路径、空格、引号带来的转义问题。
 *  2. 只接受预期退出码（runExpect）。任何未预期的退出码都抛错，
 *     绝不允许"没见过的错误"被当成成功继续往下走。
 */

import { spawn } from "node:child_process";
import type { ExecResult } from "./types";

/** 预期的 git 退出码 */
export const GIT_OK = 0;
/** git 合并产生冲突 */
export const GIT_CONFLICT = 1;
/** git 致命错误 */
export const GIT_FATAL = 128;

export class ExecError extends Error {
  readonly result: ExecResult;
  readonly reason: "spawn-failed" | "timeout" | "unexpected-exit-code" | "output-limit";

  constructor(
    reason: "spawn-failed" | "timeout" | "unexpected-exit-code" | "output-limit",
    message: string,
    result: ExecResult,
  ) {
    super(message);
    this.name = "ExecError";
    this.reason = reason;
    this.result = result;
  }
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  /** 超过该字节数时截断保留（默认 8 MiB），避免单条输出打爆内存 */
  maxBuffer?: number;
  /**
   * 写入子进程 stdin 的内容（写完即关闭）。
   * 用途：把长提示词传给 AI，避免命令行长度限制与转义问题。
   */
  stdin?: string;
}

const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;

function emptyResult(cmd: string, args: string[], ms: number): ExecResult {
  return { cmd, args, code: -1, stdout: "", stderr: "", ms, timedOut: false };
}

/**
 * Windows 下启动 .cmd/.bat 需要特殊处理（Node 直接 spawn 会报 EINVAL/ENOENT）。
 *
 * ★ 实测踩过的三个坑（全部已修）：
 *   1) 直接 spawn .cmd → EINVAL
 *   2) 路径用正斜杠传给 cmd.exe → ENOENT（cmd.exe 要反斜杠）
 *   3) 把命令路径单独加引号作为独立 argv → 被 cmd 当成字面命令名，报“不是内部或外部命令”
 *
 * 正确做法：把【命令 + 参数】拼成单个命令行字符串，
 * 整体作为 cmd.exe 的 /c 参数。这是 cmd.exe 的原生用法。
 * 参数中的双引号按 cmd 规则转义。
 */
export function spawnTarget(
  cmd: string,
  args: string[],
): { cmd: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd)) {
    // cmd.exe is a shell even with spawn(shell:false). Reject expansion/operators.
    if ([cmd, ...args].some((s) => /[&|<>^%!"\r\n\x00]/.test(s))) {
      throw new Error("Windows 批处理参数包含不安全的 shell 字符，请使用原生可执行文件或 Node 脚本");
    }
    const winCmd = cmd.replace(/\//g, "\\");
    const quote = (s: string): string => `"${s}"`;
    const line = [quote(winCmd), ...args.map(quote)].join(" ");
    // /d 跳过 AutoRun；/s 允许 /c 后的整体作为一个命令行
    return { cmd: process.env["COMSPEC"] ?? "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
  }
  return { cmd, args };
}

/**
 * 执行子进程。非零退出码也会正常 resolve（由调用方用 runExpect 判定），
 * 只有 spawn 本身失败或超时才 reject。
 */
export function run(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const started = Date.now();
  const target = spawnTarget(cmd, args);

  return new Promise<ExecResult>((resolve, reject) => {
    let child;
    try {
      child = spawn(target.cmd, target.args, {
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        shell: false,
        windowsHide: true,
        ...(target.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (err) {
      reject(
        new ExecError(
          "spawn-failed",
          `无法启动进程: ${cmd} :: ${(err as Error).message}`,
          emptyResult(cmd, args, Date.now() - started),
        ),
      );
      return;
    }

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      // Windows 下 SIGKILL 由 libuv 映射为 TerminateProcess
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    child.stdout?.on("data", (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk, "utf8");
      if (stdoutBytes <= maxBuffer) stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderrBytes += Buffer.byteLength(chunk, "utf8");
      if (stderrBytes <= maxBuffer) stderrChunks.push(chunk);
    });

    // ---- 写入 stdin（若有）。写完后 end() 关闭，否则子进程可能一直等待
    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // 子进程可能提前退出导致 EPIPE，忽略即可（退出码会反映真实情况）
      });
      try {
        child.stdin.write(opts.stdin, "utf8");
        child.stdin.end();
      } catch {
        // 同上，不因写 stdin 失败而中断
      }
    } else if (child.stdin) {
      child.stdin.end();
    }

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new ExecError(
          "spawn-failed",
          `进程错误: ${cmd} :: ${err.message}`,
          emptyResult(cmd, args, Date.now() - started),
        ),
      );
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stdoutBytes > maxBuffer || stderrBytes > maxBuffer) {
        reject(new ExecError("output-limit", `命令输出超过 ${maxBuffer} 字节，拒绝使用不完整结果: ${cmd}`,
          { cmd, args, code: code ?? -1, stdout: stdoutChunks.join(""), stderr: stderrChunks.join(""),
            ms: Date.now() - started, timedOut }));
        return;
      }
      resolve({
        cmd,
        args,
        code: code ?? -1,
        stdout: stdoutChunks.join(""),
        stderr: stderrChunks.join(""),
        ms: Date.now() - started,
        timedOut,
      });
    });
  });
}

/**
 * 执行并断言退出码属于 expected。否则抛 ExecError。
 * 这是"只接受预期退出码"规则的唯一执行点。
 */
export async function runExpect(
  cmd: string,
  args: string[],
  expected: number[],
  opts: ExecOptions = {},
): Promise<ExecResult> {
  const result = await run(cmd, args, opts);

  if (result.timedOut) {
    throw new ExecError(
      "timeout",
      `命令超时(${opts.timeoutMs ?? 300_000}ms): ${cmd} ${args.join(" ")}`,
      result,
    );
  }
  if (!expected.includes(result.code)) {
    const tail = (result.stderr || result.stdout).trim().split(/\r?\n/).slice(-6).join(" | ");
    throw new ExecError(
      "unexpected-exit-code",
      `退出码 ${result.code} 不在预期 ${JSON.stringify(expected)} 内: ${cmd} ${args.join(" ")}\n  ${tail}`,
      result,
    );
  }
  return result;
}

/** 按行切分并去掉空行与行尾 \r */
export function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/\r$/, ""))
    .filter((l) => l.length > 0);
}
