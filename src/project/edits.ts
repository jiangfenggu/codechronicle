import { checkedEvidence, checkedText, jsonObject, ModelOutputError, stringList, textField } from "./model";
import { relativePath } from "./paths";
import { excluded } from "./scan";
import type { ProjectConfig, ProjectIndex } from "./types";

export interface CodeEdit {
  file: string;
  operation: "replace" | "create" | "delete";
  search: string;
  replace: string;
  reason: string;
  evidence: string[];
}

export interface EditProposal { summary: string; edits: CodeEdit[]; questions: string[] }

export function parseProposal(raw: string, index: ProjectIndex, cfg: ProjectConfig, evidence: Set<string>): EditProposal {
  const o = jsonObject(raw);
  if (!Array.isArray(o.edits) || o.edits.length > 100) throw new Error("edits 必须是最多 100 个精确编辑的数组");
  const repos = new Set(index.repositories.map((r) => r.id));
  const edits = o.edits.map((v: unknown): CodeEdit => {
    if (!v || typeof v !== "object") throw new Error("编辑格式错误");
    const e = v as Record<string, unknown>;
    const file = relativePath(textField(e.file, "file"));
    const slash = file.indexOf("/");
    const repo = file.slice(0, slash);
    const rel = file.slice(slash + 1);
    if (slash < 1 || !repos.has(repo) || excluded(file, cfg.exclude) || excluded(rel, cfg.exclude)) throw new Error(`不允许编辑路径 ${file}`);
    if (e.operation !== "replace" && e.operation !== "create" && e.operation !== "delete") throw new Error("未知编辑类型");
    if (e.operation !== "create" && !evidence.has(`F:${file}`)) throw new Error(`禁止编辑未读取的文件: ${file}`);
    if (typeof e.search !== "string" || typeof e.replace !== "string" || e.search.length + e.replace.length > cfg.maxFileBytes * 2) {
      throw new Error("search/replace 格式错误或过大");
    }
    return { file, operation: e.operation, search: e.search, replace: e.replace,
      reason: checkedText(e.reason, "reason", evidence), evidence: checkedEvidence(e.evidence, evidence) };
  });
  return { summary: checkedText(o.summary, "summary", evidence), edits, questions: stringList(o.questions, "questions").map((item) => checkedText(item, "question", evidence)) };
}

/** Validate every edit in memory before writing anything. No fuzzy replacements. */
export function materializeEdits(index: ProjectIndex, edits: CodeEdit[]): Map<string, string | null> {
  const originals = new Map(index.files.map((f) => [f.id, f.text]));
  const changed = new Map<string, string | null>();
  const aliases = new Map(index.files.map((f) => [f.id.toLowerCase(), f.id]));
  for (const e of edits) {
    const alias = aliases.get(e.file.toLowerCase());
    if (alias && alias !== e.file) throw new Error(`路径大小写不一致: ${e.file} / ${alias}`);
    aliases.set(e.file.toLowerCase(), e.file);
    const before = changed.has(e.file) ? changed.get(e.file) : originals.get(e.file);
    // Context excerpts use LF; translate their exact text back to the file's newline convention.
    // This is newline normalization only, never whitespace/fuzzy matching.
    const crlf = typeof before === "string" && before.includes("\r\n") && !/(?<!\r)\n/.test(before);
    const preserveNewlines = (s: string): string => crlf ? s.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n") : s;
    const search = preserveNewlines(e.search);
    const replacement = preserveNewlines(e.replace);
    if (e.operation === "create") {
      if (before !== undefined || originals.has(e.file) || e.search !== "" || !e.replace.length) throw new Error(`不能创建已有/空文件: ${e.file}`);
      changed.set(e.file, e.replace);
    } else if (e.operation === "delete") {
      if (typeof before !== "string" || search !== before || e.replace !== "") throw new Error(`删除必须精确匹配整份原文件: ${e.file}`);
      changed.set(e.file, null);
    } else {
      if (typeof before !== "string" || !e.search.length) throw new Error(`编辑缺少原文: ${e.file}`);
      const at = before.indexOf(search);
      if (at < 0 || before.indexOf(search, at + 1) >= 0) throw new ModelOutputError(`search 必须唯一且精确匹配: ${e.file}`, at < 0
        ? `${e.file} 的某条 replace 编辑里，search 在该文件原文中找不到。search 必须从材料里逐字复制，包括缩进、空格和标点，不能改写或省略。`
        : `${e.file} 的某条 replace 编辑里，search 在该文件中出现多次。请加长 search，带上相邻的行，使它只匹配一处。`);
      if (search === replacement) throw new Error(`无变化编辑: ${e.file}`);
      changed.set(e.file, before.slice(0, at) + replacement + before.slice(at + search.length));
    }
  }
  for (const [id, content] of changed) {
    if (content === originals.get(id)) changed.delete(id);
  }
  if (!changed.size) throw new Error("模型未产生任何实际代码变化");
  return changed;
}
