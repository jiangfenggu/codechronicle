/**
 * 门禁 6：编译 / 测试验证。
 *
 * ★ 定位（来自评审结论）：
 *   文本门禁与声明门禁都只能证明「没明显丢东西」，
 *   只有编译和测试能证明「代码还能用」。因此本门禁是落盘前的最后一道。
 *
 * ★ 三条设计约束：
 *   1. **默认关闭**：跑 mvn/npm 代价大，且需要每仓库配置命令，不由工具猜。
 *   2. **只跑已配置命令**：没有配置的仓库直接判「未配置」，不阻断也不假装通过。
 *   3. **区分环境失败与代码失败**：命令不存在/超时标为 inconclusive，
 *      由开关决定是否阻断；只有明确的非零退出码才算代码失败。
 */

import { run } from "../exec";

export type VerifyOutcome = "pass" | "fail" | "inconclusive" | "not-configured";

export interface VerifyResult {
  repo: string;
  outcome: VerifyOutcome;
  /** 实际执行的命令（便于审计） */
  commands: string[][];
  /** 失败或异常命令的输出尾部 */
  detail: string;
  durationMs: number;
}

export interface VerifyConfig {
  enabled: boolean;
  timeoutMs: number;
  /** 仓库名 → 命令数组（如 pm → [["mvn","-q","-pl","projectProducer","test"]]） */
  commands: Record<string, string[][]>;
  /** inconclusive 时是否阻断落盘（默认 true：宁可不动也不猜） */
  blockOnInconclusive: boolean;
}

/** 从配置读取验证命令，兼容单命令与多命令两种写法 */
export function parseVerifyConfig(raw: unknown): VerifyConfig {
  const o = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const commands: Record<string, string[][]> = {};
  const src = (typeof o["commands"] === "object" && o["commands"] !== null
    ? o["commands"]
    : {}) as Record<string, unknown>;
  for (const [repo, value] of Object.entries(src)) {
    if (!Array.isArray(value)) continue;
    const list: string[][] = [];
    for (const item of value) {
      if (Array.isArray(item) && item.every((x) => typeof x === "string") && item.length > 0) {
        list.push(item as string[]);
      } else if (typeof item === "string" && item.trim() !== "") {
        // 允许写成 "mvn -q test" 这种字符串，便于手写配置
        list.push(item.trim().split(/\s+/));
      }
    }
    if (list.length > 0) commands[repo] = list;
  }
  return {
    enabled: o["enabled"] === true,
    timeoutMs: typeof o["timeoutMs"] === "number" ? o["timeoutMs"] : 900_000,
    commands,
    blockOnInconclusive: o["blockOnInconclusive"] !== false,
  };
}

function tail(text: string, lines = 20): string {
  const arr = text.split(/\r?\n/).filter((x) => x.trim() !== "");
  return arr.slice(-lines).join(" | ");
}

/**
 * 对一个仓库执行验证命令。
 *
 * 不在 shell 里执行（与 git 调用同一原则）：命令必须写成数组，
 * 首个元素是可执行文件，其余是参数。
 */
export async function verifyRepo(
  repoRoot: string,
  repoName: string,
  cfg: VerifyConfig,
): Promise<VerifyResult> {
  const started = Date.now();
  const required = cfg.commands[repoName];
  if (!cfg.enabled || !required || required.length === 0) {
    return {
      repo: repoName,
      outcome: "not-configured",
      commands: required ?? [],
      detail: cfg.enabled ? "该仓库未配置验证命令" : "验证门禁未启用",
      durationMs: Date.now() - started,
    };
  }

  const cwd = `${repoRoot.replace(/\\/g, "/").replace(/\/+$/, "")}/${repoName}`;
  for (const command of required) {
    const [cmd, ...args] = command;
    if (!cmd) continue;
    try {
      const r = await run(cmd, args, { timeoutMs: cfg.timeoutMs, cwd });
      if (r.timedOut) {
        return {
          repo: repoName,
          outcome: "inconclusive",
          commands: required,
          detail: `命令超时（${cfg.timeoutMs}ms）：${command.join(" ")}`,
          durationMs: Date.now() - started,
        };
      }
      if (r.code !== 0) {
        return {
          repo: repoName,
          outcome: "fail",
          commands: required,
          detail: `${command.join(" ")} 退出码 ${r.code}：${tail(r.stdout + "\n" + r.stderr)}`,
          durationMs: Date.now() - started,
        };
      }
    } catch (err) {
      // 命令不存在 / 无法启动 → 环境问题，不能当成代码错误
      return {
        repo: repoName,
        outcome: "inconclusive",
        commands: required,
        detail: `无法执行 ${command.join(" ")}：${(err as Error).message}`,
        durationMs: Date.now() - started,
      };
    }
  }

  return {
    repo: repoName,
    outcome: "pass",
    commands: required,
    detail: `${required.length} 条命令全部退出码 0`,
    durationMs: Date.now() - started,
  };
}

/** 把验证结果转成落盘决策（不通过则回滚已写文件） */
export function verifyBlocks(result: VerifyResult, cfg: VerifyConfig): boolean {
  if (result.outcome === "fail") return true;
  if (result.outcome === "inconclusive") return cfg.blockOnInconclusive;
  return false;
}
