/** Java 固定助手结果的独立位置/结构核验；模型或工具不能通过自报 serviceId 扩大源码范围。 */
import { semanticContains } from "./semantic-source";
import { javaFactObject as object, javaFactText as text, javaFactList as list, javaFactStrings as strings, javaFactValidator } from "./contract-java-validation-common";
import { executeJavaSemantic } from "./semantic-process";
import type { SourceFile } from "./types";
import type { SemanticConfig, SemanticToolIdentity } from "./semantic-types";
import type { JavaContractFacts, JavaContractType, JavaContractAnnotation, JavaContractExpression, JavaContractSource } from "./contract-java-types";
/**
 * 将纯语法事实转为有原生摘要的 DTO，不伪造依赖绑定或编译通过状态。
 * @param files 同服务/仓库内选定 Java 输入。
 * @param raw 固定助手 result，来自 unknown JSON。
 * @returns 带完整原文锚点的事实；保存和重新读取均使用相同规范。
 */
export function validateJavaContractFacts(raw: unknown, files: SourceFile[], serviceId: string, repository: string, tool: SemanticToolIdentity, maxNodes: number, maxDepth: number, accountNode?: () => void): JavaContractFacts {
  const data = object(raw, ["version", "kind", "types", "files"]), byId = new Map(files.map(file => [file.id, file]));
  if (data.version !== 1 || data.kind !== "java-contract-facts") throw new Error("Java 契约事实协议无效");
  const { source, expression: expr } = javaFactValidator(files, repository, maxNodes, maxDepth, accountNode);
  const annotations = (raw: unknown, parent: JavaContractSource): JavaContractAnnotation[] => list(raw, 1000).map(item => {
    const row = object(item, ["fileId", "start", "end", "name", "arguments"]), anchor = source(row);
    if (!semanticContains(parent, anchor))
      throw new Error("Java 注解来源越界");
    const args = list(row.arguments, 1000).map(arg => { const value = object(arg, ["name", "expression"]); return { name: text(value.name), expression: expr(value.expression, anchor) }; });
    if (new Set(args.map(arg => arg.name)).size !== args.length)
      throw new Error("Java 注解属性重复");
    return { source: anchor, name: text(row.name), arguments: args };
  });
  const coverage = list(data.files, files.length).map(raw => {
    const row = object(raw, ["fileId", "packageName", "imports", "status", "syntaxErrors"]), file = byId.get(text(row.fileId));
    if (!file || !["parsed", "parse-error", "budget-excluded"].includes(String(row.status)) || !Number.isSafeInteger(row.syntaxErrors) || Number(row.syntaxErrors) < 0)
      throw new Error("Java 契约覆盖无效");
    const imports = list(row.imports, maxNodes).map(raw => { const item = object(raw, ["fileId", "start", "end", "name", "isStatic"]), anchor = source(item); if (anchor.fileId !== file.id || typeof item.isStatic !== "boolean")
      throw new Error("Java import 来源无效"); return { source: anchor, name: text(item.name), isStatic: item.isStatic }; });
    return { fileId: file.id, contentHash: file.hash, packageName: text(row.packageName), imports, status: row.status as JavaContractFacts["files"][number]["status"], syntaxErrors: Number(row.syntaxErrors) };
  });
  if (coverage.length !== files.length || new Set(coverage.map(row => row.fileId)).size !== files.length)
    throw new Error("Java 覆盖缺失或重复");
  const types: JavaContractType[] = list(data.types, maxNodes).map(raw => {
    const row = object(raw, ["fileId", "start", "end", "name", "qualifiedName", "kind", "modifiers", "parents", "typeParameters", "annotations", "fields", "methods"]), anchor = source(row);
    if (!["CLASS", "INTERFACE", "ENUM", "ANNOTATION_TYPE", "RECORD"].includes(String(row.kind)) || coverage.find(file => file.fileId === anchor.fileId)?.status !== "parsed")
      throw new Error("Java 类型身份或覆盖无效");
    const fields = list(row.fields, maxNodes).map(raw => { const item = object(raw, ["fileId", "start", "end", "name", "type", "modifiers", "initializer"]), field = source(item); if (!semanticContains(anchor, field))
      throw new Error("Java 字段越界"); return { source: field, name: text(item.name), type: text(item.type), modifiers: strings(item.modifiers, 32), initializer: item.initializer === null ? null : expr(item.initializer, field) }; });
    const methods = list(row.methods, maxNodes).map(raw => { const item = object(raw, ["fileId", "start", "end", "name", "returnType", "parameterTypes", "typeParameters", "modifiers", "annotations"]), method = source(item); if (!semanticContains(anchor, method))
      throw new Error("Java 方法越界"); return { source: method, name: text(item.name), returnType: text(item.returnType), parameterTypes: strings(item.parameterTypes), typeParameters: strings(item.typeParameters), modifiers: strings(item.modifiers, 32), annotations: annotations(item.annotations, method) }; });
    return { source: anchor, name: text(row.name), qualifiedName: text(row.qualifiedName), kind: row.kind as JavaContractType["kind"], modifiers: strings(row.modifiers, 32), parents: strings(row.parents), typeParameters: strings(row.typeParameters), annotations: annotations(row.annotations, anchor), fields, methods };
  });
  return { version: 1, kind: "java-contract-facts", serviceId, repository, tool, types, files: coverage };
}
/** 固定 action 仍复用原有端点、帧、环境、超时和取消边界；绝不读取业务 classpath。 */
export async function analyzeJavaContracts(files: SourceFile[], serviceId: string, repository: string, config: SemanticConfig, maxNodes: number, maxDepth: number, signal?: AbortSignal) {
  const response = await executeJavaSemantic(config, { action: "contracts-v1", languageLevel: config.java.languageLevel, files: files.map(file => ({ id: file.id, text: file.text })), maxNodes, maxDepth }, signal);
  return validateJavaContractFacts(response.result, files, serviceId, repository, response.tool, maxNodes, maxDepth);
}
/** 缓存 DTO 反向投影原助手协议，再经过同一位置/字段校验；不是重新执行 Java。 */
export function javaContractFactsToProtocol(facts: JavaContractFacts): unknown {
  const range = (value: JavaContractSource) => ({ fileId: value.fileId, start: value.start, end: value.end });
  const expr = (value: JavaContractExpression): unknown => ({ ...range(value.source), kind: value.kind, value: value.value, children: value.children.map(expr) });
  const annotations = (values: JavaContractAnnotation[]) => values.map(value => ({ ...range(value.source), name: value.name, arguments: value.arguments.map(arg => ({ name: arg.name, expression: expr(arg.expression) })) }));
  const raw = { version: 1, kind: "java-contract-facts", files: facts.files.map(row => ({ fileId: row.fileId, packageName: row.packageName, imports: row.imports.map(item => ({ ...range(item.source), name: item.name, isStatic: item.isStatic })), status: row.status, syntaxErrors: row.syntaxErrors })),
    types: facts.types.map(type => ({ ...range(type.source), name: type.name, qualifiedName: type.qualifiedName, kind: type.kind, modifiers: type.modifiers, parents: type.parents, typeParameters: type.typeParameters, annotations: annotations(type.annotations),
      fields: type.fields.map(field => ({ ...range(field.source), name: field.name, type: field.type, modifiers: field.modifiers, initializer: field.initializer ? expr(field.initializer) : null })),
      methods: type.methods.map(method => ({ ...range(method.source), name: method.name, returnType: method.returnType, parameterTypes: method.parameterTypes, typeParameters: method.typeParameters, modifiers: method.modifiers, annotations: annotations(method.annotations) })) })) };
  return raw;
}
/** 保存与读取使用同一个反向投影，消息不复制声明协议的字段转换。 */
export function validateStoredJavaFacts(facts: JavaContractFacts, files: SourceFile[], maxNodes: number, maxDepth: number): JavaContractFacts {
  const checked = validateJavaContractFacts(javaContractFactsToProtocol(facts), files, facts.serviceId, facts.repository, facts.tool, maxNodes, maxDepth);
  if (JSON.stringify(checked) !== JSON.stringify(facts))
    throw new Error("Java 契约缓存事实与原文不符");
  return checked;
}
