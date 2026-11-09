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
import * as path from "node:path";
import type { ExecResult } from "./types";
import { taskSignal } from "./cancellation";

/** 预期的 git 退出码 */
export const GIT_OK = 0;
/** git 合并产生冲突 */
export const GIT_CONFLICT = 1;
/** git 致命错误 */
export const GIT_FATAL = 128;

export class ExecError extends Error {
  readonly result: ExecResult;
  readonly reason: "spawn-failed" | "timeout" | "unexpected-exit-code" | "output-limit" | "invalid-encoding";

  constructor(
    reason: "spawn-failed" | "timeout" | "unexpected-exit-code" | "output-limit" | "invalid-encoding",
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
  /** Per-child overrides; never change the parent process environment. */
  env?: NodeJS.ProcessEnv;
  /** Replacement is required for untrusted validation children. Default preserves legacy overrides. */
  envMode?: "merge" | "replace";
  signal?: AbortSignal;
  cwd?: string;
  timeoutMs?: number;
  /** 超过该字节数时截断保留（默认 8 MiB），避免单条输出打爆内存 */
  maxBuffer?: number;
  /** stderr 可使用更小的独立字节预算；不传时沿用 maxBuffer，保持旧调用行为。 */
  maxStderrBytes?: number;
  /** 固定工具协议要求真实 UTF-8；非法字节不能被替换字符悄悄修复。普通命令默认兼容旧行为。 */
  strictUtf8?: boolean;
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
  const maxStderrBytes = opts.maxStderrBytes ?? maxBuffer;
  if (![timeoutMs, maxBuffer, maxStderrBytes].every(value => Number.isSafeInteger(value) && value > 0)) {
    return Promise.reject(new Error("进程超时与输出预算必须为正整数"));
  }
  const started = Date.now();
  const target = spawnTarget(cmd, args);
  const signal = opts.signal ?? taskSignal();
  if (signal?.aborted) return Promise.reject(new Error("任务已取消"));

  return new Promise<ExecResult>((resolve, reject) => {
    let child;
    try {
      child = spawn(target.cmd, target.args, {
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.envMode === "replace" ? { env: opts.env ?? {} } : opts.env ? { env: { ...process.env, ...opts.env } } : {}),
        shell: false,
        windowsHide: true,
        // A dedicated process group lets timeout cleanup include descendants on POSIX.
        detached: process.platform !== "win32",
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
    let invalidEncoding = false;
    let settled = false;
    let stopping = false;
    let shutdownTimer: ReturnType<typeof setTimeout> | undefined;

    const stopProcess = (): void => {
      if (stopping || settled) return;
      stopping = true;
      if (process.platform === "win32" && child.pid) {
        const systemRoot = process.env["SystemRoot"];
        const taskkill = systemRoot ? path.join(systemRoot, "System32", "taskkill.exe") : "taskkill.exe";
        try {
          const killer = spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
          killer.once("error", () => { child.kill("SIGKILL"); });
          killer.once("exit", () => { child.kill("SIGKILL"); });
          killer.unref();
        } catch { child.kill("SIGKILL"); }
      } else if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch { child.kill("SIGKILL"); }
      }
      // Inherited pipe handles must not make the caller wait indefinitely, even
      // when a descendant escaped the process group or cleanup was denied.
      shutdownTimer = setTimeout(() => {
        child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
        child.unref();
        finish(-1);
      }, 1500);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stopProcess();
    }, timeoutMs);
    const cancel = () => stopProcess();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();

    // 从 Buffer 计算实际字节；流式解码器保留跨 chunk 的中文/emoji 前缀，避免半个字符误报。
    // ignoreBOM=true 表示保留 BOM 字符，让上层协议决定是否接受，而不是传输层偷偷移除。
    const stdoutDecoder = new TextDecoder("utf-8", { fatal: opts.strictUtf8 === true, ignoreBOM: true });
    const stderrDecoder = new TextDecoder("utf-8", { fatal: opts.strictUtf8 === true, ignoreBOM: true });
    const collect = (chunk: Buffer, target: "stdout" | "stderr"): void => {
      const decoder = target === "stdout" ? stdoutDecoder : stderrDecoder;
      const chunks = target === "stdout" ? stdoutChunks : stderrChunks;
      const bytes = target === "stdout" ? (stdoutBytes += chunk.length) : (stderrBytes += chunk.length);
      const limit = target === "stdout" ? maxBuffer : maxStderrBytes;
      if (bytes > limit) { stopProcess(); return; }
      try { chunks.push(decoder.decode(chunk, { stream: true })); }
      catch { invalidEncoding = true; stopProcess(); }
    };
    child.stdout?.on("data", (chunk: Buffer) => collect(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => collect(chunk, "stderr"));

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
      clearTimeout(shutdownTimer);
      signal?.removeEventListener("abort", cancel);
      reject(
        new ExecError(
          "spawn-failed",
          `进程错误: ${cmd} :: ${err.message}`,
          emptyResult(cmd, args, Date.now() - started),
        ),
      );
    });

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(shutdownTimer);
      signal?.removeEventListener("abort", cancel);
      if (signal?.aborted) { reject(new Error("任务已取消")); return; }
      try {
        stdoutChunks.push(stdoutDecoder.decode()); stderrChunks.push(stderrDecoder.decode());
      } catch { invalidEncoding = true; }
      if (invalidEncoding) {
        reject(new ExecError("invalid-encoding", "固定工具返回了非 UTF-8 输出，拒绝使用替换后的文本",
          { cmd, args, code: code ?? -1, stdout: "", stderr: "", ms: Date.now() - started, timedOut }));
        return;
      }
      if (stdoutBytes > maxBuffer || stderrBytes > maxStderrBytes) {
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
    };
    child.on("close", finish);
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
