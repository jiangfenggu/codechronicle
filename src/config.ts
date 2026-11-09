/**
 * M1 配置加载 —— 读 config.json 并校验。
 * 校验不过直接致命退出（绝不带病运行）。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Config } from "./types";
import { defaultSwitches, type SwitchConfig } from "./switches";
import { parseVerifyConfig } from "./resolve/verify";
import { parseAiConfig } from "./ai/client";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** 统一成正斜杠，Windows 同样识别 */
function norm(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Resolve explicit paths relative to the config, or commands through PATH. */
function executable(command: string, base: string): string {
  const explicit = path.isAbsolute(command) || /[\\/]/.test(command);
  const candidates = explicit
    ? [path.resolve(base, command)]
    : (process.env["PATH"] ?? "").split(path.delimiter)
        .filter(Boolean).map((dir) => path.resolve(dir.replace(/^"|"$/g, ""), command));
  const extensions = process.platform === "win32" && !path.extname(command)
    ? ["", ...(process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM").split(";")]
    : [""];
  for (const candidate of candidates) {
    for (const extension of extensions) {
      const file = candidate + extension;
      try {
        if (!fs.statSync(file).isFile()) continue;
        fs.accessSync(file, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
        return norm(file);
      } catch { /* Try the next PATH entry. */ }
    }
  }
  return explicit ? norm(path.resolve(base, command)) : command;
}

function requireString(obj: Record<string, unknown>, key: string, where: string): string {
  const v = obj[key];
  if (typeof v !== "string" || v.trim() === "") {
    throw new ConfigError(`${where}.${key} 必须是配置了值的字符串`);
  }
  return v;
}

function optionalStringArray(obj: Record<string, unknown>, key: string): string[] {
  const v = obj[key];
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new ConfigError(`${key} 必须是字符串数组`);
  }
  return v as string[];
}

export function configPathOf(projectDir: string): string {
  return path.join(projectDir, "config.json");
}

export function loadConfig(projectDir: string): Config {
  return loadConfigFromFile(configPathOf(projectDir));
}

export function loadConfigFromFile(file: string): Config {
  if (!fs.existsSync(file)) {
    throw new ConfigError(
      `未找到配置文件: ${file}\n请先复制 config.example.json 为 config.json 并按需修改。`,
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new ConfigError(`config.json 解析失败: ${(err as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError("config.json 顶层必须是对象");
  }
  const o = raw as Record<string, unknown>;

  const base = path.dirname(path.resolve(file));
  const resolvePath = (value: string): string => norm(path.resolve(base, value));
  const repoRoot = resolvePath(requireString(o, "repoRoot", "config"));
  const gitExe = executable(requireString(o, "gitExe", "config"), base);
  const ai = o.ai === undefined ? undefined : parseAiConfig(o.ai);
  const piExe = typeof o.piExe === "string" && o.piExe.trim() ? executable(o.piExe, base) : "";

  if (!fs.existsSync(repoRoot)) {
    throw new ConfigError(`repoRoot 不存在: ${repoRoot}`);
  }
  if (!fs.existsSync(gitExe)) {
    throw new ConfigError(`gitExe 不存在: ${gitExe}`);
  }
  // piExe 在 P1 不使用，缺失只告警不致命（避免 P1 因环境问题跑不起来）
  if (!ai && piExe && !fs.existsSync(piExe)) {
    console.warn(`[WARN] piExe 不存在（P1 不使用，仅提示）: ${piExe}`);
  }

  const pathsRaw = o["paths"];
  if (typeof pathsRaw !== "object" || pathsRaw === null) {
    throw new ConfigError("config.paths 缺失");
  }
  const p = pathsRaw as Record<string, unknown>;
  const paths = {
    reports: resolvePath(requireString(p, "reports", "config.paths")),
    logs: resolvePath(requireString(p, "logs", "config.paths")),
    audit: resolvePath(requireString(p, "audit", "config.paths")),
    alerts: resolvePath(requireString(p, "alerts", "config.paths")),
    backups: resolvePath(requireString(p, "backups", "config.paths")),
    conflicts: resolvePath(requireString(p, "conflicts", "config.paths")),
    locks: resolvePath(requireString(p, "locks", "config.paths")),
  };

  // 关键安全校验：产物目录必须在仓库之外
  for (const [k, v] of Object.entries(paths)) {
    const relative = path.relative(repoRoot, v);
    if (!relative || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) {
      throw new ConfigError(
        `config.paths.${k} 位于仓库根之内（${v}）。产物目录必须放在仓库之外，否则任何 git 操作都可能误删。`,
      );
    }
  }

  const reposRaw = (o["repos"] ?? {}) as Record<string, unknown>;
  const notifyRaw = (o["notify"] ?? {}) as Record<string, unknown>;
  const reportRaw = (o["report"] ?? {}) as Record<string, unknown>;
  const safetyRaw = (o["safety"] ?? {}) as Record<string, unknown>;
  const resolveRaw = (o["resolve"] ?? {}) as Record<string, unknown>;
  const modelRaw = (o["model"] ?? {}) as Record<string, unknown>;

  const fileCh = (notifyRaw["fileChannel"] ?? {}) as Record<string, unknown>;
  const webhook = (notifyRaw["webhook"] ?? {}) as Record<string, unknown>;

  const config: Config = {
    repoRoot,
    gitExe,
    gitTimeoutMs: typeof o["gitTimeoutMs"] === "number" ? o["gitTimeoutMs"] : 300_000,
    piExe,
    ...(ai ? { ai } : {}),
    aiTimeoutMs: typeof o["aiTimeoutMs"] === "number" ? o["aiTimeoutMs"] : 180_000,
    model: {
      provider: typeof modelRaw["provider"] === "string" ? modelRaw["provider"] : "YOUR_PROVIDER",
      id: typeof modelRaw["id"] === "string" ? modelRaw["id"] : "YOUR_MODEL",
      ...(typeof modelRaw["thinking"] === "string" ? { thinking: modelRaw["thinking"] } : {}),
    },
    repos: {
      include: optionalStringArray(reposRaw, "include"),
      exclude: optionalStringArray(reposRaw, "exclude"),
    },
    paths,
    notify: {
      fileChannel: { enabled: fileCh["enabled"] !== false },
      webhook: {
        enabled: webhook["enabled"] === true,
        url: typeof webhook["url"] === "string" ? webhook["url"] : "",
        onlyOnProblem: webhook["onlyOnProblem"] !== false,
      },
    },
    report: {
      mergeCommitPrefixes:
        optionalStringArray(reportRaw, "mergeCommitPrefixes").length > 0
          ? optionalStringArray(reportRaw, "mergeCommitPrefixes")
          : ["Merge branch", "Merge remote-tracking", "Merge tag"],
      requirementPrefixStrip:
        optionalStringArray(reportRaw, "requirementPrefixStrip").length > 0
          ? optionalStringArray(reportRaw, "requirementPrefixStrip")
          : ["feat:", "fix:", "revert:", "Changes:", "bpm:", "chore:", "docs:", "refactor:"],
    },
    safety: {
      // P1 一律强制只读，忽略配置里的宽松值
      allowMerge: safetyRaw["allowMerge"] === true,
      allowAiMerge: safetyRaw["allowAiMerge"] === true,
      allowPush: safetyRaw["allowPush"] === true,
      requireBackupBeforeMerge: safetyRaw["requireBackupBeforeMerge"] !== false,
    },
    switches: parseSwitches(o["switches"], safetyRaw),
    verify: parseVerifyConfig(o["verify"]),
    knowledge: parseKnowledge(o["knowledge"]),
    resolve: {
      rerere: {
        // Reuse of recorded conflict resolutions is opt-in.
        enabled: resolveRaw["rerere"] !== undefined
          && typeof resolveRaw["rerere"] === "object"
          && (resolveRaw["rerere"] as Record<string, unknown>)["enabled"] === true,
      },
      // P3a 阶段恒为 false，不落盘
      applyResolved: false,
      ai: {
        enabled: resolveRaw["ai"] !== undefined
          && typeof resolveRaw["ai"] === "object"
          && (resolveRaw["ai"] as Record<string, unknown>)["enabled"] === true,
      },
    },
  };

  return config;
}

/** 确保所有产物目录存在 */
export function ensurePaths(config: Config): void {
  for (const dir of Object.values(config.paths)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}


// ---------------------------------------------------------------- 开关解析

/**
 * 解析 switches 配置。
 *
 * ★ 向后兼容：
 *   如果配置里没有 switches 段（旧配置），
 *   则从旧的 safety.allowMerge 推导 pull.enabled，
 *   其余开关保持默认关闭。
 *
 * ★ 关键安全语义：
 *   即使配置写了 switches.pull.enabled=true，
 *   若 master=false，运行时仍会被 SwitchGuard 拒绝。
 *   （这样"总开关"才是真正的一键停用）
 */
function parseKnowledge(raw: unknown): Config["knowledge"] {
  const o = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const num = (v: unknown, def: number): number =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : def;
  return {
    // Bound legacy extraction work for large repositories.
    maxFilesScan: num(o["maxFilesScan"], 1200),
    maxTables: num(o["maxTables"], 60),
    maxApis: num(o["maxApis"], 120),
    minImportance: typeof o["minImportance"] === "number" ? o["minImportance"] : 55,
  };
}

function parseSwitches(raw: unknown, safetyRaw: Record<string, unknown>): SwitchConfig {
  const d = defaultSwitches();
  const o = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;

  const bool = (v: unknown, def: boolean): boolean => (typeof v === "boolean" ? v : def);
  const obj = (v: unknown): Record<string, unknown> =>
    typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

  // 没有 switches 段 → 从旧 safety 推导（向后兼容）
  if (Object.keys(o).length === 0) {
    const legacyMerge = safetyRaw["allowMerge"] === true;
    return {
      ...d,
      // 旧配置里 allowMerge=true 时，等价于 master + pull 都开
      master: legacyMerge,
      pull: { enabled: legacyMerge, requireBackup: d.pull.requireBackup },
    };
  }

  const pull = obj(o["pull"]);
  const resolve = obj(o["resolve"]);
  const apply = obj(resolve["apply"]);

  const minConf = String(apply["minConfidence"] ?? d.resolve.apply.minConfidence);
  const minConfidence =
    minConf === "low" || minConf === "medium" || minConf === "high"
      ? (minConf as "low" | "medium" | "high")
      : d.resolve.apply.minConfidence;

  return {
    master: bool(o["master"], d.master),
    pull: {
      enabled: bool(pull["enabled"], d.pull.enabled),
      requireBackup: bool(pull["requireBackup"], d.pull.requireBackup),
    },
    resolve: {
      enabled: bool(resolve["enabled"], d.resolve.enabled),
      rerere: bool(resolve["rerere"], d.resolve.rerere),
      union: bool(resolve["union"], d.resolve.union),
      pureAdd: bool(resolve["pureAdd"], d.resolve.pureAdd),
      ai: bool(resolve["ai"], d.resolve.ai),
      apply: {
        enabled: bool(apply["enabled"], d.resolve.apply.enabled),
        deterministic: bool(apply["deterministic"], d.resolve.apply.deterministic),
        ai: bool(apply["ai"], d.resolve.apply.ai),
        minConfidence,
        writeSuggested: bool(apply["writeSuggested"], d.resolve.apply.writeSuggested),
      },
    },
    push: bool(o["push"], d.push),
    kb: bool(o["kb"], d.kb),
  };
}
