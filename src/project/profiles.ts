import { parseAiConfig, type AiConfig } from "../ai/client";

export const MODEL_TASKS = ["default", "ask", "explain", "audit", "develop", "knowledge-extract", "experience-extract"] as const;
export type ModelTask = typeof MODEL_TASKS[number];
const id = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

function record(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("档案和模型注册表必须是对象");
  return v as Record<string, unknown>;
}

/** Objects merge, arrays replace, null deletes. Dangerous keys are rejected at any depth. */
function clean(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === "object") {
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(v)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error("配置包含不安全的键名");
      result[key] = clean(value);
    }
    return result;
  }
  return v;
}

function merge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const result = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      const prev = result[key];
      result[key] = merge(prev && typeof prev === "object" && !Array.isArray(prev) ? record(prev) : {}, record(value));
    } else result[key] = value;
  }
  return result;
}

export function resolveProfile(raw: unknown, selected?: string): Record<string, unknown> {
  const value = record(clean(raw));
  const { profiles, defaultProfile, ...base } = value;
  if (defaultProfile !== undefined && (typeof defaultProfile !== "string" || !id.test(defaultProfile))) throw new Error("defaultProfile无效");
  const entries = profiles === undefined ? {} : record(profiles);
  for (const [name, patch] of Object.entries(entries)) {
    if (!id.test(name)) throw new Error("profile名称无效");
    const p = record(patch);
    if ("profiles" in p || "defaultProfile" in p) throw new Error("档案不允许嵌套profiles/defaultProfile");
  }
  if (defaultProfile !== undefined && !Object.hasOwn(entries, defaultProfile as string)) throw new Error("defaultProfile引用不存在的档案");
  const name = selected ?? defaultProfile;
  if (name === undefined) return base;
  if (typeof name !== "string" || !id.test(name) || !Object.hasOwn(entries, name)) throw new Error("选择的profile不存在");
  return merge(base, record(entries[name]));
}

export function parseModelRegistry(models: unknown, routing: unknown): {
  models?: Record<string, AiConfig>; modelRouting?: Partial<Record<ModelTask, string>>;
} {
  const entries: Record<string, AiConfig> = Object.create(null);
  if (models !== undefined) {
    if (Object.keys(record(models)).length > 100) throw new Error("models最多100个");
    for (const [name, value] of Object.entries(record(models))) {
      if (!id.test(name) || ["constructor", "prototype", "__proto__"].includes(name)) throw new Error("模型名称无效");
      entries[name] = parseAiConfig(value);
    }
  }
  const routes: Partial<Record<ModelTask, string>> = {};
  if (routing !== undefined) for (const [task, name] of Object.entries(record(routing))) {
    if (!MODEL_TASKS.includes(task as ModelTask) || typeof name !== "string" || !Object.hasOwn(entries, name)) throw new Error("modelRouting包含无效任务或不存在的模型引用");
    routes[task as ModelTask] = name;
  }
  return { ...(models === undefined ? {} : { models: entries }), ...(routing === undefined ? {} : { modelRouting: routes }) };
}
