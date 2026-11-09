/**
 * 原生知识对象的内容角色。源码里的Markdown示例是业务文本，不是知识输出目录里的依赖。
 * 必须先核模块对象/文本对象完整摘要和文件锚点，再区分角色；仅看.txt路径不能跳过引用保护。
 * 同一正文可能同时被人工说明使用，此时人工说明角色优先，继续按输出目录解释引用。
 */
import { relativePath } from "./paths";
import { readStorageBody, type StorageReadBudget } from "./storage-inventory";
import { validateStorageDocument } from "./storage-formats";
import { parseContractJson } from "./contract-json-source";
import type { StorageFile } from "./storage-types";
import { reusableCache } from "./index";

/** 固定源码容器没有输出缓存依赖。只接受原生已知字段，未知扩展仍阻断，不能借此隐藏新引用。 */
export function sourceDocumentReferences(relative: string, raw: unknown): { path: string; hash?: string }[] | null {
    const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
    const keys = (value: unknown, allowed: string[]) => {
        if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new Error("source-document-unknown-field");
        return value;
    };
    const checkHistory = (history: unknown) => {
        if (!object(history)) throw new Error("source-history-invalid");
        for (const item of Object.values(history)) {
            const h = keys(item, ["head", "complete", "shallow", "entries", "added", "reset"]);
            if (!Array.isArray(h.entries)) throw new Error("source-history-entries");
            for (const entry of h.entries) {
                const commit = keys(entry, ["sha", "parents", "date", "subject", "body", "files", "diff", "truncated"]);
                if (!Array.isArray(commit.files)) throw new Error("source-history-files");
                for (const file of commit.files) keys(file, ["status", "path", "previousPath"]);
            }
        }
    };
    if (relative === "index.json") {
        const index = keys(raw, ["version", "projectId", "historyPolicy", "sourcePolicy", "inventory", "root", "generatedAt", "repositories", "files", "history", "omissions", "reusedFiles"]);
        if (typeof index.root !== "string" || !reusableCache(index, index.root)) throw new Error("source-index-invalid");
        for (const file of index.files) keys(file, ["id", "repo", "path", "hash", "bytes", "mode", "language", "kind", "text", "truncated", "symbols", "imports"]);
        for (const repo of index.repositories) keys(repo, ["id", "root", "git", "head"]);
        for (const omission of index.omissions) keys(omission, ["path", "reason"]);
        checkHistory(index.history); return [];
    }
    if (!/^knowledge\/objects\/[a-f0-9]{64}\.json$/.test(relative) || !object(raw) || Array.isArray(raw.revisions)) return null;
    if (Array.isArray(raw.files) && Array.isArray(raw.commits)) {
        keys(raw, ["id", "repo", "directory", "files", "commits"]);
        const refs: { path: string; hash: string }[] = [];
        for (const item of raw.files) {
            const file = keys(item, ["id", "hash", "mode", "language", "kind", "symbols", "imports", "object"]);
            if (typeof file.hash !== "string" || !/^[a-f0-9]{64}$/.test(file.hash) || file.object !== `knowledge/objects/${file.hash}.txt`) throw new Error("source-module-reference");
            refs.push({ path: String(file.object), hash: file.hash });
        }
        for (const commit of raw.commits) keys(commit, ["sha", "parents", "date", "subject", "diffHash", "truncated"]);
        return refs;
    }
    // validateStorageDocument已经判定这里是历史映射；保留diff/body原文但不按输出目录解释它。
    checkHistory(raw); return [];
}

export function sourceObjectRoles(root: string, projectId: string, files: StorageFile[], budget: StorageReadBudget) {
    const byPath = new Map(files.map(file => [file.path, file])), sourceText = new Set<string>(), curatedText = new Set<string>(), blockers: string[] = [];
    const readJson = (file: StorageFile) => {
        const bytes = readStorageBody(root, file, budget, 32000000), text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        parseContractJson(text, 1000000, 64); const raw = JSON.parse(text);
        validateStorageDocument(file.path, raw, projectId, bytes); return raw;
    };
    for (const file of files) {
        if (file.kind !== "file") continue;
        try {
            if (/^knowledge\/snapshots\/[a-f0-9-]+\.json$/.test(file.path)) {
                const snapshot = readJson(file), target = byPath.get(snapshot.curated);
                if (!target || !/^knowledge\/objects\/[a-f0-9]{64}\.txt$/.test(target.path)) throw new Error("curated-object-missing");
                curatedText.add(target.path);
            } else if (/^knowledge\/objects\/[a-f0-9]{64}\.json$/.test(file.path)) {
                const raw = readJson(file);
                if (!raw || !Array.isArray(raw.files) || !Array.isArray(raw.commits)) continue;
                // 历史模块不要求当前索引仍有该文件，但完整来源ID与内容寻址必须自洽。
                const candidates: string[] = [];
                for (const row of raw.files) {
                    if (!row || typeof row.id !== "string" || !row.id.startsWith(raw.repo + "/") || !/^[a-f0-9]{64}$/.test(row.hash) || row.object !== `knowledge/objects/${row.hash}.txt`) throw new Error("source-object-anchor");
                    relativePath(row.id);
                    const target = byPath.get(row.object);
                    if (!target || target.kind !== "file" || target.links !== 1 || target.sha256 !== row.hash) throw new Error("source-object-bytes");
                    candidates.push(row.object);
                }
                for (const name of candidates) sourceText.add(name);
            }
        } catch { blockers.push(`source-object-role-unverified:${file.path}`); }
    }
    // 文本对象包括孤立的历史对象。无论何种角色，其内容寻址摘要都必须匹配实际字节。
    for (const file of files) {
        const match = /^knowledge\/objects\/([a-f0-9]{64})\.txt$/.exec(file.path);
        if (file.kind === "file" && match && (file.sha256 !== match[1] || file.links !== 1)) blockers.push(`source-text-object-changed:${file.path}`);
    }
    return { sourceText, curatedText, blockers };
}
