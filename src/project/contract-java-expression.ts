/** HTTP和消息共用框架身份、常量求值及原文依据规则；本模块没有IO或表达式执行。 */
import type { JavaContractFacts, JavaContractType, JavaContractExpression, JavaContractSource } from "./contract-java-types";
const WEB = "org.springframework.web.bind.annotation.";
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS", "TRACE", "PATCH"]);
export const uniqueSources = (values: JavaContractSource[]) => [...new Map(values.map(value => [JSON.stringify(value), value])).values()];
export interface Evaluation {
  values: (string | boolean)[];
  evidence: JavaContractSource[];
  reason: string | null;
  methodConstants?: boolean;
  /** 保留数组形态，不能把一项数组或嵌套数组伪装成标量常量。 */
  arrayValue?: boolean;
}
const unknown = (reason: string): Evaluation => ({ values: [], evidence: [], reason });
/** 框架 FQN 从显式 import/全限定语法获得；当前输入同名类型及通配 import 无法消歧时退出。 */
export function context(facts: JavaContractFacts, type: JavaContractType) {
  const file = facts.files.find(file => file.fileId === type.source.fileId)!;
  const resolve = (name: string): {
    name: string | null;
    evidence: JavaContractSource[];
    reason: string | null;
  } => {
    const base = name.split(".")[0]!, direct = file.imports.filter(item => !item.isStatic && !item.name.endsWith(".*") && item.name.split(".").at(-1) === base);
    const shadow = facts.types.filter(item => (item.qualifiedName === name || item.name === base && (item.qualifiedName.startsWith(type.qualifiedName + ".") || item.qualifiedName === (file.packageName ? file.packageName + "." : "") + base)));
    if (shadow.length)
      return { name: null, evidence: shadow.map(item => item.source), reason: "local-type-shadows-framework" };
    if (name.includes(".") && /^[a-z]/.test(base) && direct.length === 0)
      return { name, evidence: [], reason: null };
    if (direct.length !== 1)
      return { name: null, evidence: [], reason: direct.length > 1 ? "ambiguous-import" : "annotation-import-unresolved" };
    const qualified = direct[0]!.name + name.slice(base.length);
    if (facts.types.some(item => item.qualifiedName === qualified))
      return { name: null, evidence: [direct[0]!.source], reason: "local-type-shadows-framework" };
    return { name: qualified, evidence: [direct[0]!.source], reason: null };
  };
  return { file, resolve };
}
/**
 * 固定表达式求值：只字符串/布尔/数组/字符串拼接和当前输入唯一 static final 字段。
 * 数值加法、函数、配置插值、未知字段/继承/循环全部拒绝；常量依赖来源随值返回。
 */
export function evaluate(expr: JavaContractExpression, type: JavaContractType, facts: JavaContractFacts, maxDepth: number, budget: {
  remaining: number;
}, visited = new Set<string>(), depth = 0): Evaluation {
  if (--budget.remaining < 0)
    return unknown("constant-evaluation-budget");
  if (depth > maxDepth)
    return unknown("constant-depth-budget");
  const wrap = (value: Evaluation) => ({ ...value, evidence: uniqueSources([expr.source, ...value.evidence]) });
  if (expr.kind === "string")
    return /\$\{|#\{/.test(String(expr.value)) ? unknown("dynamic-configuration-expression") : { values: [String(expr.value)], evidence: [expr.source], reason: null };
  if (expr.kind === "boolean")
    return { values: [expr.value as boolean], evidence: [expr.source], reason: null };
  if (expr.kind === "array" || expr.kind === "group" || expr.kind === "concat") {
    const children = expr.children.map(item => evaluate(item, type, facts, maxDepth, budget, visited, depth + 1));
    if (children.some(item => item.reason))
      return unknown(children.find(item => item.reason)!.reason!);
    if(expr.kind==="group")return wrap(children[0]!);
    if(expr.kind==="array"&&children.some(item=>item.arrayValue))return unknown("nested-annotation-array-unsupported");
    if (expr.kind === "concat") {
      if (children.some(item => item.arrayValue || item.values.length !== 1 || typeof item.values[0] !== "string"))
        return unknown("non-string-constant-concat");
      const joined = children.map(item => item.values[0]).join("");
      if (joined.length > 4000)
        return unknown("constant-size-budget");
      return wrap({ values: [joined], evidence: children.flatMap(item => item.evidence), reason: null });
    }
    const values = children.flatMap(item => item.values);
    if (values.length > 100)
      return unknown("constant-array-budget");
    return wrap({ values, evidence: children.flatMap(item => item.evidence), reason: null, arrayValue:true, ...(children.length && children.every(item => item.methodConstants) ? { methodConstants: true } : {}) });
  }
  if (expr.kind !== "name")
    return unknown("unsupported-constant-expression");
  const name = String(expr.value), parts = name.split("."), fieldName = parts.at(-1)!, ctx = context(facts, type);
  // RequestMethod 是固定枚举语法，不查找项目 class 或执行反射。必须显式全名/import。
  if (parts.length > 1 && !type.fields.some(field => field.name === parts[0]) && !type.typeParameters.includes(parts[0]!)) {
    const enumType = ctx.resolve(parts.slice(0, -1).join("."));
    if (enumType.name === WEB + "RequestMethod" && METHODS.has(fieldName))
      return { values: [fieldName], evidence: [expr.source, ...enumType.evidence], reason: null, methodConstants: true };
  }
  const candidates: {
    owner: JavaContractType;
    field: JavaContractType["fields"][number];
    evidence: JavaContractSource[];
  }[] = [];
  if (parts.length === 1) {
    for (const field of type.fields.filter(field => field.name === fieldName))
      candidates.push({ owner: type, field, evidence: [] });
    const staticImports = ctx.file.imports.filter(item => item.isStatic && item.name.split(".").at(-1) === fieldName);
    if (!candidates.length && staticImports.length > 1)
      return unknown("static-import-ambiguous");
    if (!candidates.length)
      for (const item of staticImports) {
        const full = item.name.slice(0, -fieldName.length - 1);
        for (const owner of facts.types.filter(type => type.qualifiedName === full))
          for (const field of owner.fields.filter(field => field.name === fieldName))
            candidates.push({ owner, field, evidence: [item.source] });
        if (full === WEB + "RequestMethod" && METHODS.has(fieldName) && !facts.types.some(type => type.qualifiedName === full))
          return { values: [fieldName], evidence: [expr.source, item.source], reason: null, methodConstants: true };
      }
  }
  else {
    const typeName = parts.slice(0, -1).join("."), imports = ctx.file.imports.filter(item => !item.isStatic && item.name.split(".").at(-1) === parts[0]);
    const fullNames = new Set([typeName, (ctx.file.packageName ? ctx.file.packageName + "." : "") + typeName, ...imports.map(item => item.name + typeName.slice(parts[0]!.length))]);
    for (const owner of facts.types.filter(item => fullNames.has(item.qualifiedName)))
      for (const field of owner.fields.filter(item => item.name === fieldName))
        candidates.push({ owner, field, evidence: imports.map(item => item.source) });
  }
  if (candidates.length !== 1)
    return unknown(candidates.length ? "constant-ambiguous" : "constant-unresolved");
  const candidate = candidates[0]!, key = `${candidate.owner.qualifiedName}#${candidate.field.name}`;
  if (visited.has(key))
    return unknown("constant-cycle");
  if (candidate.owner.parents.length || candidate.owner.kind !== "INTERFACE" && (!candidate.field.modifiers.includes("static") || !candidate.field.modifiers.includes("final")) || !candidate.field.initializer)
    return unknown("constant-not-static-final");
  if (candidate.owner !== type && !candidate.field.modifiers.includes("public") && candidate.owner.kind !== "INTERFACE")
    return unknown("constant-access-not-proven");
  const result = evaluate(candidate.field.initializer, candidate.owner, facts, maxDepth, budget, new Set([...visited, key]), depth + 1);
  if (result.methodConstants && context(facts, candidate.owner).resolve(candidate.field.type).name !== WEB + "RequestMethod")
    return unknown("constant-declared-type-mismatch");
  if (!result.methodConstants && result.values.some(value => typeof value === "string") && (!["String", "java.lang.String"].includes(candidate.field.type) || facts.types.some(item => item.name === "String")))
    return unknown("constant-declared-type-mismatch");
  return wrap({ ...result, evidence: [candidate.field.source, ...candidate.evidence, ...result.evidence] });
}
