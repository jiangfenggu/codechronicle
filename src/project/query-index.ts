/**
 * 只读边界的索引结构校验。复用建库的缓存结构检查，再收紧查询需要的身份、范围和正文绑定。
 * Java 对照：JSON 的 unknown 必须经过运行时校验，as ProjectIndex 不等于反序列化验证。
 */
import { reusableCache } from "./index";
import { hash, relativePath } from "./paths";
import type { ProjectConfig, ProjectIndex } from "./types";
/**
 * 校验已有索引，不修复、不重新扫描；源码当前性由上层原生 baseline 独立核对。
 * @param raw 有界读取的 JSON。
 * @param cfg 固定项目配置。
 * @param projectId 已验证的原生身份。
 * @returns 可安全访问的原生索引。
 * @throws 身份、字段、正文摘要或仓库集合异常时抛错。
 */
export function parseQueryIndex(raw: unknown, cfg: ProjectConfig, projectId: string | null): ProjectIndex {
    const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
    const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
    const date = (value: unknown): boolean => typeof value === "string" && Number.isFinite(Date.parse(value));
    if (!reusableCache(raw, cfg.root) || !projectId || raw.projectId !== projectId || raw.version !== 1 ||
        !date(raw.generatedAt) || !count(raw.reusedFiles) || typeof raw.sourcePolicy !== "string" ||
        !Array.isArray(raw.repositories) || !object(raw.inventory) || !Array.isArray(raw.omissions) || raw.files.length > cfg.maxFiles)
        throw new Error("index-invalid");
    const repositories = new Set<string>();
    for (const repo of raw.repositories) {
        if (!object(repo) || typeof repo.id !== "string" || typeof repo.root !== "string" || typeof repo.git !== "boolean" ||
            !(repo.head === null || typeof repo.head === "string" && /^[a-f0-9]{40,64}$/.test(repo.head)) || repositories.has(repo.id))
            throw new Error("index-repository-invalid");
        relativePath(repo.id);
        repositories.add(repo.id);
        const inventory = raw.inventory[repo.id];
        if (!Array.isArray(inventory) || inventory.some(item => typeof item !== "string") || new Set(inventory).size !== inventory.length)
            throw new Error("index-inventory-invalid");
        for (const item of inventory)
            relativePath(item);
    }
    if (Object.keys(raw.inventory).some(id => !repositories.has(id)) || Object.keys(raw.history).some(id => !repositories.has(id)))
        throw new Error("index-scope-invalid");
    for (const file of raw.files) {
        relativePath(file.id);
        relativePath(file.path);
        if (!repositories.has(file.repo) || hash(file.text) !== file.hash || !count(file.bytes) || Buffer.byteLength(file.text) !== file.bytes ||
            file.bytes > cfg.maxFileBytes || typeof file.truncated !== "boolean" ||
            file.mode !== undefined && (!count(file.mode) || file.mode > 0o777) ||
            file.symbols.some(symbol => symbol.line < 1 || !Number.isSafeInteger(symbol.line)))
            throw new Error("index-source-invalid");
    }
    for (const history of Object.values(raw.history)) {
        if (typeof history.complete !== "boolean" || typeof history.reset !== "boolean" || !count(history.added) ||
            !(history.head === null || typeof history.head === "string" && /^[a-f0-9]{40,64}$/.test(history.head)) ||
            history.entries.some(entry => !date(entry.date) || entry.parents.some(parent => !/^[a-f0-9]{40,64}$/.test(parent))))
            throw new Error("index-history-invalid");
    }
    if (raw.omissions.some(row => !object(row) || typeof row.path !== "string" || typeof row.reason !== "string"))
        throw new Error("index-omission-invalid");
    return raw;
}
