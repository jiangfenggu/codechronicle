/**
 * 统一开关体系 —— 所有风险操作的唯一判据。
 *
 * ★ 设计目标（来自你的要求）：
 *    「先把所有逻辑代码做完，然后用开关总控所有的风险操作（落盘 + AI）」
 *
 * 因此本模块的职责是：
 *   1. 代码层面把能力全部实现（P1~P3e、知识库）
 *   2. 每个风险操作在动手前必须经过 SwitchGuard 判定
 *   3. 默认全部关闭 —— 装好即安全，需要时才逐级打开
 *
 * ★ 三条设计原则：
 *
 *   原则一：总开关优先
 *      master=false 时，任何风险操作一律拒绝，不受下层开关影响。
 *
 *   原则二：逐级放大
 *      master → pull/resolve → apply → apply.deterministic / apply.ai
 *      每级都要为 true 才能走到下一步。
 *
 *   原则三：每次判定都留痕
 *      Decision 带 reason，写进报告与审计。这样"为什么没落盘"永远可查。
 *
 * ★ 与旧配置的关系：
 *   旧的 `safety.allowMerge` 仍然被识别（向后兼容），
 *   但新配置 `switches.*` 优先。两者都为 true 才允许。
 */

import type { Confidence } from "./types";

// ---------------------------------------------------------------- 开关结构

export interface PullSwitch {
  /** 允许执行 git merge（会修改工作区） */
  enabled: boolean;
  /**
   * 拉取前必须备份。
   * ★ 强制安全项：设计上不建议关闭，但保留开关以满足"总控"要求。
   */
  requireBackup: boolean;
}

export interface ApplySwitch {
  /** 落盘总开关 */
  enabled: boolean;
  /** 允许确定性层（第 2/3 层）的结果落盘 */
  deterministic: boolean;
  /** 允许 AI 层（第 4 层）的结果落盘 */
  ai: boolean;
  /** AI 落盘的最低置信度（默认 high） */
  minConfidence: Confidence;
  /**
   * 不落盘时是否写 `.suggested` 文件供人工参考。
   * 默认 true —— 这样即使不开落盘，也能拿到建议结果。
   */
  writeSuggested: boolean;
}

export interface ResolveSwitch {
  /** 允许做冲突消解（只分析、不落盘） */
  enabled: boolean;
  /** 第 1 层 rerere（默认 false，见 docs/12） */
  rerere: boolean;
  /** 第 2 层 union */
  union: boolean;
  /** 第 3 层 纯新增联合 */
  pureAdd: boolean;
  /** 第 4 层 AI（调用会产生 API 成本，默认 false） */
  ai: boolean;
  /** 落盘相关 */
  apply: ApplySwitch;
}

export interface SwitchConfig {
  /** ★ 总开关：false 时所有风险操作一律拒绝 */
  master: boolean;
  pull: PullSwitch;
  resolve: ResolveSwitch;
  /** 推送（设计上恒为 false，保留字段以明确表达"不 push"） */
  push: boolean;
  /** 知识库写入 */
  kb: boolean;
}

// ---------------------------------------------------------------- 判定结果

export type SwitchDecision = {
  allowed: boolean;
  /** 权威判据（被拒绝时说明原因；允许时说明依据） */
  reason: string;
  /** 决策链，便于审计 */
  chain: string[];
};

const ALLOW = (reason: string, chain: string[]): SwitchDecision => ({
  allowed: true,
  reason,
  chain,
});
const DENY = (reason: string, chain: string[]): SwitchDecision => ({
  allowed: false,
  reason,
  chain,
});

// ---------------------------------------------------------------- 判定器

const CONFIDENCE_RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };

/**
 * 开关判定器 —— 所有风险操作的唯一入口。
 *
 * ★ 使用方式：任何会"改东西"或"花钱"的操作，动手前先问它。
 *   不要在各处自己 `if (config.xxx)` 判断，否则迟早漏掉某一级。
 */
export class SwitchGuard {
  constructor(private readonly cfg: SwitchConfig) {}

  get raw(): SwitchConfig {
    return this.cfg;
  }

  /** 总开关检查：所有判定的第一道 */
  private masterCheck(): SwitchDecision | null {
    if (!this.cfg.master) {
      return DENY(
        "总开关 switches.master=false，所有风险操作一律拒绝",
        ["master=false"],
      );
    }
    return null;
  }

  // ---------------- 拉取 ----------------

  /** 是否允许执行 git merge */
  canPull(): SwitchDecision {
    const chain = [`master=${this.cfg.master}`, `pull.enabled=${this.cfg.pull.enabled}`];
    const m = this.masterCheck();
    if (m) return DENY(m.reason, [...m.chain, ...chain]);
    if (!this.cfg.pull.enabled) {
      return DENY("switches.pull.enabled=false，不执行拉取", chain);
    }
    return ALLOW("允许拉取", chain);
  }

  /** 是否必须备份（拉取前） */
  mustBackupBeforePull(): boolean {
    return this.cfg.pull.requireBackup;
  }

  // ---------------- 消解（只分析） ----------------

  /** 是否允许做冲突消解分析 */
  canResolve(): SwitchDecision {
    const chain = [`master=${this.cfg.master}`, `resolve.enabled=${this.cfg.resolve.enabled}`];
    const m = this.masterCheck();
    if (m) return DENY(m.reason, [...m.chain, ...chain]);
    if (!this.cfg.resolve.enabled) {
      return DENY("switches.resolve.enabled=false，不做冲突消解", chain);
    }
    return ALLOW("允许消解分析", chain);
  }

  /** 第 1 层 rerere */
  canUseRerere(): SwitchDecision {
    const chain = [`resolve.rerere=${this.cfg.resolve.rerere}`];
    const r = this.canResolve();
    if (!r.allowed) return DENY(r.reason, [...r.chain, ...chain]);
    if (!this.cfg.resolve.rerere) {
      return DENY("switches.resolve.rerere=false（见 docs/12）", chain);
    }
    return ALLOW("允许使用 rerere", chain);
  }

  /** 第 2 层 union */
  canUseUnion(): SwitchDecision {
    const chain = [`resolve.union=${this.cfg.resolve.union}`];
    const r = this.canResolve();
    if (!r.allowed) return DENY(r.reason, [...r.chain, ...chain]);
    if (!this.cfg.resolve.union) {
      return DENY("switches.resolve.union=false", chain);
    }
    return ALLOW("允许 union 合并", chain);
  }

  /** 第 3 层 纯新增联合 */
  canUsePureAdd(): SwitchDecision {
    const chain = [`resolve.pureAdd=${this.cfg.resolve.pureAdd}`];
    const r = this.canResolve();
    if (!r.allowed) return DENY(r.reason, [...r.chain, ...chain]);
    if (!this.cfg.resolve.pureAdd) {
      return DENY("switches.resolve.pureAdd=false", chain);
    }
    return ALLOW("允许纯新增联合", chain);
  }

  /**
   * 第 4 层 AI。
   * ★ 这是唯一会"花钱"的开关，默认关闭。
   */
  canUseAi(): SwitchDecision {
    const chain = [`resolve.ai=${this.cfg.resolve.ai}`];
    const r = this.canResolve();
    if (!r.allowed) return DENY(r.reason, [...r.chain, ...chain]);
    if (!this.cfg.resolve.ai) {
      return DENY("switches.resolve.ai=false，不调用 AI（无 API 成本）", chain);
    }
    return ALLOW("允许调用 AI", chain);
  }

  // ---------------- 落盘 ----------------

  /** 落盘总开关 */
  canApplyAny(): SwitchDecision {
    const chain = [`resolve.apply.enabled=${this.cfg.resolve.apply.enabled}`];
    const r = this.canResolve();
    if (!r.allowed) return DENY(r.reason, [...r.chain, ...chain]);
    if (!this.cfg.resolve.apply.enabled) {
      return DENY("switches.resolve.apply.enabled=false，不落盘（只出建议）", chain);
    }
    return ALLOW("允许落盘", chain);
  }

  /** 确定性层落盘 */
  canApplyDeterministic(): SwitchDecision {
    const chain = [
      `resolve.apply.enabled=${this.cfg.resolve.apply.enabled}`,
      `resolve.apply.deterministic=${this.cfg.resolve.apply.deterministic}`,
    ];
    const a = this.canApplyAny();
    if (!a.allowed) return DENY(a.reason, [...a.chain, ...chain]);
    if (!this.cfg.resolve.apply.deterministic) {
      return DENY("switches.resolve.apply.deterministic=false，确定性层不落盘", chain);
    }
    return ALLOW("允许确定性层落盘", chain);
  }

  /**
   * AI 层落盘。
   * ★ 需要同时满足：落盘总开关 + AI 落盘开关 + 置信度达标。
   */
  canApplyAi(confidence: Confidence | null): SwitchDecision {
    const chain = [
      `resolve.apply.enabled=${this.cfg.resolve.apply.enabled}`,
      `resolve.apply.ai=${this.cfg.resolve.apply.ai}`,
      `置信度=${confidence ?? "未提供"}`,
    ];
    const a = this.canApplyAny();
    if (!a.allowed) return DENY(a.reason, [...a.chain, ...chain]);
    if (!this.cfg.resolve.apply.ai) {
      return DENY("switches.resolve.apply.ai=false，AI 结果不落盘", chain);
    }
    if (confidence === null) {
      return DENY("AI 未提供置信度，不落盘", chain);
    }
    const need = this.cfg.resolve.apply.minConfidence;
    const gotRank = CONFIDENCE_RANK[confidence] ?? 0;
    const needRank = CONFIDENCE_RANK[need] ?? 2;
    if (gotRank < needRank) {
      return DENY(`置信度 ${confidence} 低于要求 ${need}，不落盘`, chain);
    }
    return ALLOW(`置信度 ${confidence} 达标，允许 AI 结果落盘`, chain);
  }

  // ---------------- 其他 ----------------

  canPush(): SwitchDecision {
    const chain = [`push=${this.cfg.push}`];
    const m = this.masterCheck();
    if (m) return DENY(m.reason, [...m.chain, ...chain]);
    if (!this.cfg.push) {
      return DENY("switches.push=false，不推送（设计如此）", chain);
    }
    return ALLOW("允许推送", chain);
  }

  /**
   * 通用的「AI 辅助只读功能」判定 —— 问答 / 审计 / 生成。
   *
   * ★ 为什么与 canUseAi 分开：
   *   canUseAi 是【自动冲突消解】用的，依赖 resolve.enabled。
   *   而问答/审计/生成都是【人工主动发起】的只读功能，
   *   不应因为"没开自动消解"就用不了（否则会逼着用户开一堆不想开的开关）。
   *
   * 共享的前提：master + resolve.ai（都消耗 API，语义一致）。
   */
  canUseAiTools(): SwitchDecision {
    const chain = [
      `master=${this.cfg.master}`,
      `resolve.ai=${this.cfg.resolve.ai}`,
    ];
    const m = this.masterCheck();
    if (m) return DENY(m.reason, [...m.chain, ...chain]);
    if (!this.cfg.resolve.ai) {
      return DENY("switches.resolve.ai=false，未允许调用 AI（会产生 API 成本）", chain);
    }
    return ALLOW("允许调用 AI（只读辅助功能）", chain);
  }

  /**
   * 知识库问答（K4'）。
   *
   * ★ 与冲突消解的 AI 分开判定：
   *   问答是"人主动发起"的操作，与自动消解无关，
   *   不应受 resolve.enabled 影响（否则想问答就得开整个消解流程）。
   *   但它确实要调 AI → 仍需 resolve.ai 或 kb.ai 打开。
   */
  canAskKb(): SwitchDecision {
    const chain = [`kb=${this.cfg.kb}`];
    if (!this.cfg.kb) {
      return DENY("switches.kb=false，知识库未启用", [...chain]);
    }
    const t = this.canUseAiTools();
    if (!t.allowed) return DENY(t.reason, [...t.chain, ...chain]);
    return ALLOW("允许知识库问答", [...t.chain, ...chain]);
  }

  canWriteKb(): SwitchDecision {
    const chain = [`kb=${this.cfg.kb}`];
    const m = this.masterCheck();
    if (m) return DENY(m.reason, [...m.chain, ...chain]);
    if (!this.cfg.kb) {
      return DENY("switches.kb=false，不写知识库", chain);
    }
    return ALLOW("允许写知识库", chain);
  }

  /** 是否应该写 .suggested 文件（不落盘时的替代产物） */
  shouldWriteSuggested(): boolean {
    if (!this.cfg.master) return false;
    return this.cfg.resolve.enabled && this.cfg.resolve.apply.writeSuggested;
  }

  /** 生成一份可读的开关状态摘要（进报告） */
  describe(): { name: string; value: string; effect: string }[] {
    const S = (v: boolean): string => (v ? "开" : "关");
    const c = this.cfg;
    return [
      {
        name: "switches.master",
        value: S(c.master),
        effect: "总开关。关 → 所有风险操作一律拒绝",
      },
      {
        name: "switches.pull.enabled",
        value: S(c.pull.enabled),
        effect: "允许 git merge（会修改工作区）",
      },
      {
        name: "switches.resolve.enabled",
        value: S(c.resolve.enabled),
        effect: "允许冲突消解分析",
      },
      { name: "switches.resolve.rerere", value: S(c.resolve.rerere), effect: "第1层 rerere" },
      { name: "switches.resolve.union", value: S(c.resolve.union), effect: "第2层 union" },
      { name: "switches.resolve.pureAdd", value: S(c.resolve.pureAdd), effect: "第3层 纯新增联合" },
      {
        name: "switches.resolve.ai",
        value: S(c.resolve.ai),
        effect: "第4层 AI（**有 API 成本**）",
      },
      {
        name: "switches.resolve.apply.enabled",
        value: S(c.resolve.apply.enabled),
        effect: "落盘总开关（关 → 只出建议）",
      },
      {
        name: "switches.resolve.apply.deterministic",
        value: S(c.resolve.apply.deterministic),
        effect: "确定性层结果落盘",
      },
      {
        name: "switches.resolve.apply.ai",
        value: S(c.resolve.apply.ai),
        effect: `AI 结果落盘（最低置信度 ${c.resolve.apply.minConfidence}）`,
      },
      {
        name: "switches.resolve.apply.writeSuggested",
        value: S(c.resolve.apply.writeSuggested),
        effect: "不落盘时写 .suggested 文件供参考",
      },
      { name: "switches.push", value: S(c.push), effect: "推送（设计为恒关）" },
      { name: "switches.kb", value: S(c.kb), effect: "知识库写入" },
    ];
  }
}

/** 默认开关：全部关闭（装好即安全） */
export function defaultSwitches(): SwitchConfig {
  return {
    master: false,
    pull: { enabled: false, requireBackup: true },
    resolve: {
      enabled: false,
      rerere: false,
      union: true,
      pureAdd: true,
      ai: false,
      apply: {
        enabled: false,
        deterministic: false,
        ai: false,
        minConfidence: "high",
        writeSuggested: true,
      },
    },
    push: false,
    kb: false,
  };
}
