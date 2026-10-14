/**
 * 开关体系测试 —— 安全关键。
 *
 * ★ 为什么必须测：
 *   开关是"唯一一道挡住风险操作的闸"。
 *   如果它判错，就等于闸门坏了 —— 本该拒绝的落盘会被放行。
 *
 * 运行: node --test dist/switches.test.js
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { SwitchGuard, defaultSwitches, type SwitchConfig } from "./switches";

function cfg(over: (c: SwitchConfig) => void = () => {}): SwitchConfig {
  const c = defaultSwitches();
  over(c);
  return c;
}

/** 全部打开的配置（用于验证"该允许时确实允许"） */
function allOn(): SwitchConfig {
  const c = defaultSwitches();
  c.master = true;
  c.pull.enabled = true;
  c.resolve.enabled = true;
  c.resolve.rerere = true;
  c.resolve.union = true;
  c.resolve.pureAdd = true;
  c.resolve.ai = true;
  c.resolve.apply.enabled = true;
  c.resolve.apply.deterministic = true;
  c.resolve.apply.ai = true;
  c.push = true;
  c.kb = true;
  return c;
}

// ---------------------------------------------------------------- 默认状态

test("默认：总开关关闭，所有风险操作被拒", () => {
  const g = new SwitchGuard(defaultSwitches());
  assert.equal(g.canPull().allowed, false);
  assert.equal(g.canResolve().allowed, false);
  assert.equal(g.canUseAi().allowed, false);
  assert.equal(g.canApplyAny().allowed, false);
  assert.equal(g.canApplyDeterministic().allowed, false);
  assert.equal(g.canApplyAi("high").allowed, false);
  assert.equal(g.canPush().allowed, false);
  assert.equal(g.canWriteKb().allowed, false);
});

test("默认：拒绝原因必须说清是总开关", () => {
  const g = new SwitchGuard(defaultSwitches());
  const d = g.canPull();
  assert.match(d.reason, /master=false/);
});

test("默认：pull.requireBackup 为 true（强制备份）", () => {
  const g = new SwitchGuard(defaultSwitches());
  assert.equal(g.mustBackupBeforePull(), true);
});

test("默认：writeSuggested 为 true（不落盘也出建议文件）", () => {
  const g = new SwitchGuard(defaultSwitches());
  // master=false 时不应写
  assert.equal(g.shouldWriteSuggested(), false);
  // master+resolve 开时应该写
  const g2 = new SwitchGuard(cfg((c) => {
    c.master = true;
    c.resolve.enabled = true;
  }));
  assert.equal(g2.shouldWriteSuggested(), true);
});

// ---------------------------------------------------------------- 总开关优先（最重要）

test("【关键】总开关关闭时，下层全开也一律拒绝", () => {
  const c = allOn();
  c.master = false; // 只关总开关
  const g = new SwitchGuard(c);
  assert.equal(g.canPull().allowed, false, "拉取应被拒");
  assert.equal(g.canUseAi().allowed, false, "AI 应被拒");
  assert.equal(g.canApplyAny().allowed, false, "落盘应被拒");
  assert.equal(g.canApplyDeterministic().allowed, false);
  assert.equal(g.canApplyAi("high").allowed, false);
  assert.equal(g.canPush().allowed, false);
  assert.equal(g.canWriteKb().allowed, false);
  assert.equal(g.shouldWriteSuggested(), false, "总开关关时连建议文件也不该写");
});

test("【关键】总开关关闭时，拒绝链里必须体现 master=false", () => {
  const c = allOn();
  c.master = false;
  const g = new SwitchGuard(c);
  const d = g.canApplyAi("high");
  assert.ok(d.chain.includes("master=false"), `chain 应含 master=false，实际 ${JSON.stringify(d.chain)}`);
});

// ---------------------------------------------------------------- 逐级放大

test("逐级：master 开但 pull 关 → 仍不拉取", () => {
  const g = new SwitchGuard(cfg((c) => {
    c.master = true;
    c.pull.enabled = false;
  }));
  assert.equal(g.canPull().allowed, false);
  assert.match(g.canPull().reason, /pull\.enabled=false/);
});

test("逐级：resolve 关 → AI/落盘全被拒（即使各自为 true）", () => {
  const c = allOn();
  c.resolve.enabled = false;
  const g = new SwitchGuard(c);
  assert.equal(g.canResolve().allowed, false);
  assert.equal(g.canUseAi().allowed, false);
  assert.equal(g.canApplyDeterministic().allowed, false);
  assert.ok(g.canApplyAi("high").allowed === false);
});

test("逐级：apply.enabled 关 → 确定性层与 AI 层都不能落盘", () => {
  const c = allOn();
  c.resolve.apply.enabled = false;
  const g = new SwitchGuard(c);
  assert.equal(g.canApplyDeterministic().allowed, false);
  assert.equal(g.canApplyAi("high").allowed, false);
  assert.match(g.canApplyDeterministic().reason, /apply\.enabled=false/);
});

test("逐级：apply.enabled 开、deterministic 关 → 只有确定性层被拒", () => {
  const c = allOn();
  c.resolve.apply.deterministic = false;
  const g = new SwitchGuard(c);
  assert.equal(g.canApplyDeterministic().allowed, false);
  assert.match(g.canApplyDeterministic().reason, /deterministic=false/);
  // AI 层不受影响
  assert.equal(g.canApplyAi("high").allowed, true);
});

// ---------------------------------------------------------------- AI 落盘的置信度门禁

test("AI 落盘：置信度 high 通过", () => {
  const g = new SwitchGuard(allOn());
  assert.equal(g.canApplyAi("high").allowed, true);
});

test("AI 落盘：置信度 medium/low 被拒（默认门槛 high）", () => {
  const g = new SwitchGuard(allOn());
  assert.equal(g.canApplyAi("medium").allowed, false);
  assert.equal(g.canApplyAi("low").allowed, false);
  assert.match(g.canApplyAi("medium").reason, /低于要求 high/);
});

test("AI 落盘：置信度未提供（null）被拒", () => {
  const g = new SwitchGuard(allOn());
  const d = g.canApplyAi(null);
  assert.equal(d.allowed, false);
  assert.match(d.reason, /未提供置信度/);
});

test("AI 落盘：门槛可调为 medium", () => {
  const c = allOn();
  c.resolve.apply.minConfidence = "medium";
  const g = new SwitchGuard(c);
  assert.equal(g.canApplyAi("medium").allowed, true);
  assert.equal(g.canApplyAi("low").allowed, false);
});

test("AI 落盘：apply.ai 关 → 即使置信度 high 也不落盘", () => {
  const c = allOn();
  c.resolve.apply.ai = false;
  const g = new SwitchGuard(c);
  assert.equal(g.canApplyAi("high").allowed, false);
  assert.match(g.canApplyAi("high").reason, /apply\.ai=false/);
});

// ---------------------------------------------------------------- 各层独立

test("层开关：rerere 关不影响 union/pureAdd", () => {
  const c = allOn();
  c.resolve.rerere = false;
  const g = new SwitchGuard(c);
  assert.equal(g.canUseRerere().allowed, false);
  assert.equal(g.canUseUnion().allowed, true);
  assert.equal(g.canUsePureAdd().allowed, true);
});

test("层开关：union 关不影响 pureAdd", () => {
  const c = allOn();
  c.resolve.union = false;
  const g = new SwitchGuard(c);
  assert.equal(g.canUseUnion().allowed, false);
  assert.equal(g.canUsePureAdd().allowed, true);
});

test("层开关：AI 关不影响 union/pureAdd", () => {
  const c = allOn();
  c.resolve.ai = false;
  const g = new SwitchGuard(c);
  assert.equal(g.canUseAi().allowed, false);
  assert.match(g.canUseAi().reason, /无 API 成本/);
  assert.equal(g.canUseUnion().allowed, true);
  assert.equal(g.canUsePureAdd().allowed, true);
});

test("层开关：只要 resolve 开，就能做消解分析（不落盘、不调 AI）", () => {
  const g = new SwitchGuard(cfg((c) => {
    c.master = true;
    c.resolve.enabled = true;
    // 其余保持默认关闭
  }));
  assert.equal(g.canResolve().allowed, true, "分析应允许");
  assert.equal(g.canUseAi().allowed, false, "AI 应仍关闭");
  assert.equal(g.canApplyAny().allowed, false, "落盘应仍关闭");
});

// ---------------------------------------------------------------- push 恒关

test("push：默认关闭，且设计上不应开启", () => {
  const g = new SwitchGuard(defaultSwitches());
  assert.equal(g.canPush().allowed, false);
});

// ---------------------------------------------------------------- 决策链可审计

test("决策链：允许时也给出依据", () => {
  const g = new SwitchGuard(allOn());
  const d = g.canApplyAi("high");
  assert.equal(d.allowed, true);
  assert.ok(d.chain.length >= 3, `chain 应有足够信息，实际 ${JSON.stringify(d.chain)}`);
  assert.ok(d.chain.some((x) => x.includes("置信度")), "chain 应含置信度");
});

test("describe()：能列出全部开关状态", () => {
  const g = new SwitchGuard(defaultSwitches());
  const rows = g.describe();
  assert.ok(rows.length >= 12, `应列出所有开关，实际 ${rows.length} 条`);
  const names = rows.map((r) => r.name);
  for (const need of ["switches.master", "switches.pull.enabled", "switches.resolve.ai",
                      "switches.resolve.apply.enabled", "switches.resolve.apply.ai"]) {
    assert.ok(names.includes(need), `缺少 ${need}`);
  }
});

test("describe()：关闭的开关显示为「关」", () => {
  const g = new SwitchGuard(defaultSwitches());
  const rows = g.describe();
  const master = rows.find((r) => r.name === "switches.master");
  assert.equal(master?.value, "关");
});

test("describe()：全开时显示为「开」", () => {
  const g = new SwitchGuard(allOn());
  const rows = g.describe();
  assert.equal(rows.find((r) => r.name === "switches.master")?.value, "开");
  assert.equal(rows.find((r) => r.name === "switches.resolve.ai")?.value, "开");
});

// ---------------------------------------------------------------- 真实场景组合

test("场景：只想看建议（最保守）", () => {
  const g = new SwitchGuard(cfg((c) => {
    c.master = true;
    c.resolve.enabled = true;
    // apply 全关、ai 关
  }));
  assert.equal(g.canResolve().allowed, true, "能分析");
  assert.equal(g.canUseAi().allowed, false, "不花钱");
  assert.equal(g.canApplyAny().allowed, false, "不动工作区");
  assert.equal(g.shouldWriteSuggested(), true, "写建议文件");
});

test("场景：确定性层落盘，AI 只看不写（折中）", () => {
  const g = new SwitchGuard(cfg((c) => {
    c.master = true;
    c.pull.enabled = true;
    c.resolve.enabled = true;
    c.resolve.ai = true;              // AI 参与（花钱）
    c.resolve.apply.enabled = true;   // 落盘
    c.resolve.apply.deterministic = true; // 确定性层落盘
    c.resolve.apply.ai = false;       // AI 结果不落盘
  }));
  assert.equal(g.canApplyDeterministic().allowed, true);
  assert.equal(g.canApplyAi("high").allowed, false);
  assert.match(g.canApplyAi("high").reason, /apply\.ai=false/);
});

test("场景：全自动（所有开关打开）", () => {
  const g = new SwitchGuard(allOn());
  assert.equal(g.canPull().allowed, true);
  assert.equal(g.canUseAi().allowed, true);
  assert.equal(g.canApplyDeterministic().allowed, true);
  assert.equal(g.canApplyAi("high").allowed, true);
});
