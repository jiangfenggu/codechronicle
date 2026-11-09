/**
 * 从当前原生配置、完整存储闭包及保留报告取得namespace保护证明。
 * 弱引用注册表将纯DTO与已读取证据区分：函数返回内容可展示，但调用者不能手写complete:true获准退役。
 */
import * as fs from "node:fs";
import { sourceVectorIdentity, parseSourceVectorReceipt } from "./vector-namespace-identity";
import { parseStorageInspection, STORAGE_INSPECTION_DEFAULTS } from "./storage-config";
import { StorageReadBudget, readStorageBody } from "./storage-inventory";
import { backupIdentity, snapshotProjectBackup, inspectBackupClosure } from "./project-backup-snapshot";
import { BackupBudget } from "./project-backup-files";
import { safeJoin, hash } from "./paths";
import { parseContractJson } from "./contract-json-source";
import { assertNativeNamespaceInventory } from "./namespace-inventory-execution";
import type { ProjectConfig } from "./types";
import type { describeNamespaceInventory } from "./vector-namespace-inventory";

export interface NamespaceProtection {
    version: 1;
    kind: "namespace-retirement-protection";
    projectId: string;
    inventoryHash: string;
    configHash: string;
    storageSnapshotHash: string;
    closureHash: string;
    current: ReturnType<typeof sourceVectorIdentity>;
    references: { namespace: string; path: string; reason: string }[];
    wholeDatabaseReferences: { path: string; reason: string }[];
    protectionHash: string;
}
const verified = new WeakMap<object, { hash: string; inventoryHash: string; assertCurrent: () => void }>();

/**
 * 使用备份已有的持锁快照边界，固定过程锁仅排除自身临时文件，其他未知内容照常阻断。
 * 普通在线storage-inspect的目录mtime随取得锁变化，不能用其显示指纹直接作为写阶段资格。
 */
function protectionSnapshot(cfg: ProjectConfig) {
    try {
        const saved = snapshotProjectBackup(cfg, "full-output", new BackupBudget());
        const { files, protection } = inspectBackupClosure(cfg.output, saved.projectId, saved.files);
        return { status: "complete" as const, snapshotHash: saved.snapshotHash, closure: protection.closure, files };
    } catch { throw new Error("namespace-protection-closure-incomplete"); }
}

/** 普通对象/序列化旧证明一律重读原生资料；冻结DTO不能替代当前性检查。 */
export function assertNamespaceProtection(raw: NamespaceProtection, inventory: ReturnType<typeof describeNamespaceInventory>) {
    const saved = verified.get(raw);
    if (!saved || saved.inventoryHash !== inventory.inventoryHash || inventory.projectId !== raw.projectId || saved.hash !== hash(JSON.stringify(raw))) throw new Error("namespace-protection-not-native-or-changed");
    const { inventoryHash, ...body } = inventory; if (hash(JSON.stringify(body)) !== inventoryHash) throw new Error("namespace-inventory-changed");
    saved.assertCurrent();
}

/**
 * 旧向量检索报告只记录generation而无namespace，不能猜测其依赖，保守保护整库。
 * 新回执具备精确身份才保护对应namespace；“未找到文本”不是无引用证明，先要求原完整格式闭包。
 */
export function inspectNamespaceProtection(cfg: ProjectConfig, inventory: ReturnType<typeof describeNamespaceInventory>, hooks: { beforeVerify?: () => void } = {}): NamespaceProtection {
    assertNativeNamespaceInventory(inventory, cfg);
    const projectId = backupIdentity(cfg.output), current = sourceVectorIdentity(cfg, projectId); // 缺embedding明确失败。
    if (inventory.projectId !== projectId) throw new Error("namespace-inventory-project-mismatch");
    const { inventoryHash, ...inventoryBody } = inventory; if (hash(JSON.stringify(inventoryBody)) !== inventoryHash) throw new Error("namespace-inventory-hash");
    const before = protectionSnapshot(cfg);
    if (before.status !== "complete" || !before.closure.complete) throw new Error("namespace-protection-closure-incomplete");
    const budget = new StorageReadBudget(parseStorageInspection(cfg.storageInspection) ?? { ...STORAGE_INSPECTION_DEFAULTS });
    const namespaces = new Set(inventory.namespaces.map(row => row.namespace)), references: NamespaceProtection["references"] = [], whole: NamespaceProtection["wholeDatabaseReferences"] = [];
    const add = (namespace: string, path: string, reason: string) => { if (references.length + whole.length >= budget.config.maxReferences) throw new Error("namespace-reference-budget"); references.push({ namespace, path, reason }); };
    const all = (path: string, reason: string) => { if (references.length + whole.length >= budget.config.maxReferences) throw new Error("namespace-reference-budget"); whole.push({ path, reason }); };
    // 已由闭包严格解释的维护历史描述过去的物理库，不能将它当成当前检索依赖永久保护所有namespace。
    const history = (name: string) => /^maintenance\/(storage-plans|storage-operations|sqlite-compaction-plans|sqlite-compactions|namespace-isolations|namespace-isolation-records|namespace-plans|namespace-operations)\//.test(name) || /^storage\/(migrations|restores)\//.test(name);
    let visited = 0;
    for (const file of before.files) {
        if (file.kind !== "file" || !file.protected || file.category === "database" || history(file.path)) continue;
        budget.check();
        // 索引/源码知识对象记录原文，不能把其中的任意业务字段“backend:sqlite”当本工具检索回执。
        const report = /^(runs|audits|reviews|sync|service-jobs|knowledge\/(extractions|experience-extractions))\//.test(file.path);
        const body = readStorageBody(cfg.output, file, budget, 32000000), text = new TextDecoder("utf-8", { fatal: true }).decode(body);
        if (!file.path.endsWith(".json")) {
            if (text.includes("rag/vectors.sqlite")) all(file.path, "retained-database-text-reference");
            for (const name of namespaces) if (text.includes(name)) add(name, file.path, "retained-namespace-text-reference");
            continue;
        }
        parseContractJson(text, 1000000, 64);
        const walk = (raw: unknown, depth: number) => {
            budget.check(); if (++visited > budget.config.maxReferences * 16 || depth > 64) throw new Error("namespace-reference-node-budget");
            if (typeof raw === "string") {
                if (raw.includes("rag/vectors.sqlite")) all(file.path, "retained-database-path");
                // 原生人审 rationale 等字段是说明文字，namespace 常嵌在句子中。
                // 只做整串相等会漏掉实际保留意图；文本只能增加保护，不能授予删除资格。
                // 每次比较都核时间预算，避免大量namespace与长文本形成无界嵌套扫描。
                for (const name of namespaces) {
                    budget.check();
                    if (raw.includes(name)) add(name, file.path, raw === name ? "retained-namespace-value" : "retained-namespace-text-reference");
                }
            } else if (Array.isArray(raw)) raw.forEach(value => walk(value, depth + 1));
            else if (raw && typeof raw === "object") {
                const value = raw as Record<string, unknown>;
                if (report && (value.backend === "sqlite" || value.namespaceReceipt !== undefined)) {
                    if (value.namespaceReceipt === undefined) all(file.path, "legacy-sqlite-report-namespace-unknown");
                    else {
                        const receipt = parseSourceVectorReceipt(value.namespaceReceipt);
                        if (value.backend !== "sqlite" || receipt.projectId !== projectId || receipt.generation !== value.generation) throw new Error("namespace-report-binding-invalid");
                        if (namespaces.has(receipt.namespace)) add(receipt.namespace, file.path, "native-source-vector-receipt");
                    }
                }
                for (const item of Object.values(value)) walk(item, depth + 1);
            }
        };
        walk(JSON.parse(text), 0);
    }
    hooks.beforeVerify?.();
    const after = protectionSnapshot(cfg);
    if (after.status !== "complete" || after.snapshotHash !== before.snapshotHash || after.closure.hash !== before.closure.hash || backupIdentity(cfg.output) !== projectId || JSON.stringify(sourceVectorIdentity(cfg, projectId)) !== JSON.stringify(current)) throw new Error("namespace-protection-changed");
    // 原始库存由维护worker事务读取；这里绑定原生库文件仍存在，写执行层还须重新核实际库存/physical快照。
    if (!fs.lstatSync(safeJoin(cfg.output, "rag/vectors.sqlite")).isFile()) throw new Error("namespace-native-database-missing");
    assertNativeNamespaceInventory(inventory, cfg);
    const unique = <T>(rows: T[]) => [...new Map(rows.map(row => [JSON.stringify(row), row])).entries()].sort(([a],[b])=>a < b ? -1 : 1).map(([,row])=>row);
    const resultBody = { version: 1 as const, kind: "namespace-retirement-protection" as const, projectId, inventoryHash, configHash: hash(JSON.stringify(cfg)), storageSnapshotHash: before.snapshotHash, closureHash: before.closure.hash,
        current, references: unique(references), wholeDatabaseReferences: unique(whole) };
    const result = { ...resultBody, protectionHash: hash(JSON.stringify(resultBody)) };
    verified.set(result, { hash: hash(JSON.stringify(result)), inventoryHash, assertCurrent: () => {
        assertNativeNamespaceInventory(inventory, cfg);
        const observed = protectionSnapshot(cfg);
        if (hash(JSON.stringify(cfg)) !== resultBody.configHash || observed.status !== "complete" || observed.snapshotHash !== before.snapshotHash) throw new Error("namespace-protection-no-longer-current");
    } }); return result;
}
