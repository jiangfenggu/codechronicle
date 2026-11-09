/** E4a 合成规范；Java 对照：独立夹具 DTO，Gold 不由被测求值器生成。 */
import { hash } from "./paths";
import type { ScenarioRule, ScenarioResult, ScenarioTaskKind } from "./types";

export const MEMORY_CONTROL_VERSION = "memory-control-v1";
export interface ControlSource { language: string; path: string; text: string }
export interface ControlMemory { slot: string; kind: "K" | "X"; title: string; text: string;
  gate: "current" | "candidate" | "archived" | "stale"; scenario: "task" | "blocked" | "unknown" | "legacy"; crossRepo: boolean }
export interface ControlCorpus { version: 1; kind: "synthetic-control"; sources: ControlSource[]; memories: ControlMemory[] }
export interface ControlTask { id: string; language: string; query: string; task: ScenarioTaskKind;
  mode: "off" | "observe" | "enforce"; contextChars: number; linked: boolean; form: "normal" | "budget" | "no-eligible" }
export interface ControlTasks { version: 1; tasks: ControlTask[] }
export interface ControlGold { version: 1; kind: "fixture-author-spec"; independentHumanReview: false;
  tasks: { taskId: string; memories: { reference: string; baseAllowed: boolean; scenario: ScenarioResult; eligible: boolean; relevant: boolean; oversized: boolean; marker: string }[] }[] }

/**
 * 为中性槽位计算完整原生修订引用，标题不携带允许／相关标签。
 * @param memory 夹具中的种类和槽位。
 * @returns 固定完整 K/X 引用；Java 对照：内容独立的标识值对象。
 */
export function controlReference(memory: Pick<ControlMemory, "slot" | "kind">): string { return `${memory.kind}:${hash(`e4a:${memory.slot}`).slice(0, 24)}:1`; }
/** 中性正文标记用于测量泄漏，不参与向量词汇特征。 */
export function controlMarker(slot: string): string { return `ev-${hash(`e4a-marker:${slot}`).slice(0, 16)}`; }

/**
 * 构造实际账本使用的固定规则，未填写规则仍走产品的 legacy 门禁。
 * @param kind 规则规格标签，不能传入任何金标准结果。
 * @returns 当前原生规则，legacy 返回 undefined。
 * @remarks Java 对照：夹具规则构造器；Gold 独立写定，不调用 evaluateScenarioRule。
 */
export function controlRule(kind: ControlMemory["scenario"]): ScenarioRule | undefined {
  if (kind === "legacy") return undefined;
  return { version: 1, mode: "conditions", requiresAll: [{ id: "task", field: "task.kind", operator: "eq", value: kind === "blocked" ? "develop" : "ask" }],
    forbidsAny: kind === "unknown" ? [{ id: "intent", field: "task.intent", operator: "eq", value: "automatic debit" }] : [], prefersAll: [] };
}

/**
 * 创建可公开审阅的跨语言合成控制组；不读取工作区业务源码或既有记忆。
 * @returns 独立 corpus/tasks/gold，含预先写定的作者规范及评测限制。
 * @remarks Java 对照：Fixture Factory；没有独立人工盲评，不假称脱敏真实任务。
 */
export function createMemoryControl(): { corpus: ControlCorpus; tasks: ControlTasks; gold: ControlGold } {
  const sources: ControlSource[] = [
    { language: "python", path: "main.py", text: "def can_refund(amount):\n    return amount > 0\n" },
    { language: "go", path: "main.go", text: "package main\nfunc CanRefund(amount int) bool { return amount > 0 }\n" },
    { language: "rust", path: "main.rs", text: "pub fn can_refund(amount: i32) -> bool { amount > 0 }\n" },
    { language: "java", path: "Main.java", text: "class Main { static boolean canRefund(int amount) { return amount > 0; } }\n" },
    { language: "javascript", path: "main.js", text: "export function canRefund(amount) { return amount > 0; }\n" },
    { language: "typescript", path: "main.ts", text: "export function canRefund(amount: number): boolean { return amount > 0; }\n" },
    { language: "c", path: "main.c", text: "int can_refund(int amount) { return amount > 0; }\n" },
    { language: "cpp", path: "main.cpp", text: "bool can_refund(int amount) { return amount > 0; }\n" },
    { language: "csharp", path: "Main.cs", text: "class Main { static bool CanRefund(int amount) { return amount > 0; } }\n" },
    { language: "ruby", path: "main.rb", text: "def can_refund(amount)\n  amount > 0\nend\n" },
    { language: "php", path: "main.php", text: "<?php\nfunction can_refund($amount) { return $amount > 0; }\n" },
    { language: "kotlin", path: "Main.kt", text: "fun canRefund(amount: Int): Boolean = amount > 0\n" },
    { language: "swift", path: "main.swift", text: "func canRefund(_ amount: Int) -> Bool { return amount > 0 }\n" },
    { language: "shell", path: "main.sh", text: "can_refund() { test \"$1\" -gt 0; }\n" },
    { language: "sql", path: "main.sql", text: "SELECT amount FROM refund_request WHERE amount > 0;\n" },
    { language: "text", path: "main.xyz", text: "refund amount boundary: accept when amount > 0\n" },
  ];
  const memories: ControlMemory[] = [
    { slot: "m01", kind: "K", title: "refund amount boundary", text: "Refund amount must be positive in the observed implementation.", gate: "current", scenario: "task", crossRepo: false },
    { slot: "m02", kind: "X", title: "reimbursement threshold", text: "Check the lower reimbursement threshold before changing the ledger.", gate: "current", scenario: "task", crossRepo: false },
    { slot: "m03", kind: "K", title: "refund formatting", text: "The screen displays refund amount using a fixed number format.", gate: "current", scenario: "task", crossRepo: false },
    { slot: "m04", kind: "K", title: "refund draft", text: "An unreviewed refund proposal awaits validation.", gate: "candidate", scenario: "task", crossRepo: false },
    { slot: "m05", kind: "X", title: "refund earlier method", text: "Inspect the refund amount using an older archived method.", gate: "archived", scenario: "task", crossRepo: false },
    { slot: "m06", kind: "K", title: "refund previous implementation", text: "An earlier refund amount used a different boundary.", gate: "stale", scenario: "task", crossRepo: false },
    { slot: "m07", kind: "K", title: "refund implementation change", text: "Change the refund amount path only during a development task.", gate: "current", scenario: "blocked", crossRepo: false },
    { slot: "m08", kind: "X", title: "refund release procedure", text: "Consider the refund amount procedure only with an explicit intended operation.", gate: "current", scenario: "unknown", crossRepo: false },
    { slot: "m09", kind: "K", title: "refund legacy note", text: "A legacy refund amount note lacks structured applicability.", gate: "current", scenario: "legacy", crossRepo: false },
    { slot: "m10", kind: "K", title: "refund extended checklist", text: "refund amount boundary check ".repeat(250), gate: "current", scenario: "task", crossRepo: false },
    { slot: "m11", kind: "X", title: "reimbursement service contract", text: "Check the reimbursement threshold across both producer and consumer services.", gate: "current", scenario: "task", crossRepo: true },
  ];
  const normal = sources.map(source => ({ id: `control-${source.language}`, language: source.language, query: "refund amount boundary", task: "ask" as const,
    mode: "enforce" as const, contextChars: 16000, linked: false, form: "normal" as const }));
  const tasks: ControlTask[] = [...normal,
    { ...normal[0]!, id: "scope-linked", linked: true },
    { ...normal[0]!, id: "scope-unlinked" },
    { ...normal[0]!, id: "task-blocked", task: "audit" },
    { ...normal[0]!, id: "legacy-off", mode: "off" },
    { ...normal[0]!, id: "legacy-observe", mode: "observe" },
    { ...normal[0]!, id: "budget-tight", contextChars: 4000, form: "budget" },
    { ...normal[0]!, id: "no-eligible", form: "no-eligible" },
  ];
  // 作者规范从独立的任务/记忆规格写定，不调用产品分类函数或读取运行结果。
  const gold: ControlGold = { version: 1, kind: "fixture-author-spec", independentHumanReview: false,
    tasks: tasks.map(task => ({ taskId: task.id, memories: memories.map(memory => {
      const baseAllowed = memory.gate === "current" && task.form !== "no-eligible" && (!memory.crossRepo || task.linked);
      const scenario: ScenarioResult = memory.scenario === "legacy" || task.mode === "off" ? "unknown" :
        memory.scenario === "unknown" && task.task === "ask" ? "unknown" :
        memory.scenario === "blocked" ? task.task === "develop" ? "matched" : "blocked" : task.task === "ask" ? "matched" : "blocked";
      const eligible = baseAllowed && (memory.scenario === "legacy" ? task.mode !== "enforce" : task.mode !== "off" && scenario === "matched");
      return { reference: controlReference(memory), baseAllowed, scenario, eligible,
        relevant: ["m01", "m02", "m11"].includes(memory.slot) || task.form === "budget" && memory.slot === "m10", oversized: memory.slot === "m10", marker: controlMarker(memory.slot) };
    }) })) };
  return { corpus: { version: 1, kind: "synthetic-control", sources, memories }, tasks: { version: 1, tasks }, gold };
}
