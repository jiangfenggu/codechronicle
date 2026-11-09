/**
 * 通用冲突流程的声明检查适配器，Java 检查只接收匹配文件，不复用为其他语言的语义证明。
 * Java 对照：固定 Strategy 注册表与结果 DTO；旧 ast 导出保留兼容，运行流程通过本入口调用。
 */
import { createHash } from "node:crypto";
import { gateAstDeclarations, type AstGateResult } from "../resolve/ast";
import { fileLanguageCapabilities, JAVA_CONFLICT_PROVIDER_ID, JAVA_CONFLICT_PROVIDER_VERSION, type FileLanguage } from "./registry";

/** 检查结果与本次完整四方内容绑定；unsupported 不假装已经完成结构验证。 */
export interface ConflictLanguageResult {
  language: FileLanguage;
  providerId: string | null;
  providerVersion: string | null;
  contentHash: string;
  status: "checked" | "semantic-unsupported";
  checks: AstGateResult | null;
}
/** 提供器只接受四份有界文本，没有文件系统、Git 或模型调用权限。 */
export interface ConflictDeclarationProvider {
  readonly id: string;
  readonly version: string;
  check(base: string, remote: string, local: string, merged: string): AstGateResult;
}
const providers: readonly ConflictDeclarationProvider[] = Object.freeze([
  Object.freeze({ id: JAVA_CONFLICT_PROVIDER_ID, version: JAVA_CONFLICT_PROVIDER_VERSION, check: gateAstDeclarations }),
]);

/**
 * 选择单文件的声明提供器；即使输入正文看起来像 Java，也不检查 .py/.go/.cs 等文件。
 * @param file 真正的冲突文件名，不能用旧分类中的语言标签代替。
 * @param sides 三份来源正文，逐份最大 512 KiB，不做语法猜测。
 * @param merged 待检查正文，限制与来源相同。
 * @returns checked 的实际结果或 semantic-unsupported，包含完整输入摘要。
 * @throws 非法文本、容量或提供器登记不一致时拒绝，不将异常包装成“不支持”。
 */
export function inspectConflictLanguage(file: string, sides: { base: string; remote: string; local: string }, merged: string): ConflictLanguageResult {
  const texts = [sides?.base, sides?.remote, sides?.local, merged];
  if (texts.some((value) => typeof value !== "string" || Buffer.byteLength(value) > 512 * 1024)) {
    throw new Error("语言冲突检查仅接受每份512KiB以内的文本");
  }
  const capability = fileLanguageCapabilities(file);
  const provider = capability.conflictDeclarations.providerId === null ? undefined
    : providers.find((value) => value.id === capability.conflictDeclarations.providerId);
  if (capability.conflictDeclarations.providerId !== null && !provider) throw new Error("冲突语言提供器登记不一致");
  const contentHash = createHash("sha256").update(JSON.stringify(texts)).digest("hex");
  return { language: capability.language, providerId: provider?.id ?? null, providerVersion: provider?.version ?? null,
    contentHash, status: provider ? "checked" : "semantic-unsupported",
    checks: provider?.check(sides.base, sides.remote, sides.local, merged) ?? null };
}
