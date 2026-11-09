/**
 * STORAGE-2d 命令适配层：把终端字符串转换成原生服务输入，不自行决定退役资格。
 * 学习顺序：固定命令表 → 参数验证 → unknown JSON 验证 → 原生服务 → JSON/退出码。
 * 这也是 Agent 工具入口的常见结构：输入可由模型提出，写入许可必须由服务重新核验。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { taskSignal } from "../cancellation";
import { loadProjectConfig } from "./config";
import { readCacheFile } from "./cache-storage";
import { parseContractJson } from "./contract-json-source";
import { storageMaintenanceSettings } from "./storage-maintenance-config";
import { inNamespaceMaintenance } from "./namespace-maintenance-window";
import { inspectNativeNamespaces } from "./namespace-inventory-execution";
import { inspectNamespaceProtection } from "./namespace-retirement-protection";
import { parseNamespaceRetentionPolicy, qualifyNamespaceRetirement } from "./namespace-retirement-policy";
import { isolateNamespaceSelection, inspectNamespaceIsolation } from "./namespace-isolation";
import {
    planNamespaceRetirement, planNamespaceRestore, reviewNamespaceMaintenance,
    applyNamespaceMaintenance, statusNamespaceMaintenance, observeNamespaceMaintenance,
} from "./namespace-maintenance-service";

export const NAMESPACE_MAINTENANCE_HELP = `SQLite v2 命名空间维护（停止项目服务后显式执行）：
  storage-namespace-inspect --config <配置> [--profile <名称>]
  storage-namespace-qualify --config <配置> --policy-file <保留策略JSON>
  storage-namespace-isolate --config <配置> --policy-file <策略JSON> --selection-file <选择JSON> --expected-hash <inventoryHash> --output <新隔离目录>
  storage-namespace-isolation-inspect --isolation <隔离目录> --expected-hash <manifestHash>
  storage-namespace-plan --config <配置> --policy-file <策略JSON> --isolation <隔离目录> --expected-hash <manifestHash> --backup <当前完整备份>
  storage-namespace-restore-plan --config <配置> --operation-id <已完成退役ID> --expected-hash <resultHash> --backup <恢复前完整备份>
  storage-namespace-review --config <配置> --id <计划ID> --expected-hash <planHash> --decision accept/reject --note <人工理由>
  storage-namespace-apply --config <配置> --id <计划ID> --expected-hash <planHash> --approval-hash <approvalHash> --operation-id <同计划ID>
  storage-namespace-status --config <配置> --operation-id <计划ID>
  storage-namespace-observe --config <配置> --operation-id <计划ID>
所有使用 --config 的命令均支持 --profile。摘要必须为完整的64位小写SHA-256。
策略JSON：{"minimumAgeDays":30,"keepNewest":2,"maxCandidates":100}
选择JSON：{"namespaces":["从盘点/资格结果复制的精确namespace"]}；空数组不创建隔离包。
isolate/plan/review/apply 需要 storageMaintenance.enabled 和独立 allowNamespaceRetirement。
inspect/qualify/status/observe 不修改业务资料；盘点/观察临时取得维护锁，status 只读保存记录。
isolate 仅保存独立副本；plan 还会登记原生隔离包。恢复需要新的计划和独立人审。
重复 apply 只读已有操作；中断用 observe 核实，不自动重放、不补造成功回执。
逻辑退役不代表物理磁盘释放；不执行VACUUM、不清除隔离包、不调用模型。
退出码：0 查询/准备成功或执行已完成；1 已保存的失败/中断/未决操作；2 参数或执行错误。
`;

// Record 相当于 Java 的 Map<String, CommandSpec>；真正存在的键仍须在运行时检查。
const commands: Record<string, { required: readonly string[]; optional: readonly string[] }> = {
    "storage-namespace-inspect": { required: ["config"], optional: ["profile"] },
    "storage-namespace-qualify": { required: ["config", "policy-file"], optional: ["profile"] },
    "storage-namespace-isolate": { required: ["config", "policy-file", "selection-file", "expected-hash", "output"], optional: ["profile"] },
    "storage-namespace-isolation-inspect": { required: ["isolation", "expected-hash"], optional: [] },
    "storage-namespace-plan": { required: ["config", "policy-file", "isolation", "expected-hash", "backup"], optional: ["profile"] },
    "storage-namespace-restore-plan": { required: ["config", "operation-id", "expected-hash", "backup"], optional: ["profile"] },
    "storage-namespace-review": { required: ["config", "id", "expected-hash", "decision", "note"], optional: ["profile"] },
    "storage-namespace-apply": { required: ["config", "id", "expected-hash", "approval-hash", "operation-id"], optional: ["profile"] },
    "storage-namespace-status": { required: ["config", "operation-id"], optional: ["profile"] },
    "storage-namespace-observe": { required: ["config", "operation-id"], optional: ["profile"] },
};

/**
 * JSON.parse 的返回类型不能证明内容可信，故本函数只返回 unknown。
 * UTF-8、大小、重复键、结构深度、链接边界都先检查，之后才交给具体业务解析器。
 */
function readInput(file: string, maxBytes: number): unknown {
    const absolute = path.resolve(file), bytes = readCacheFile(path.dirname(absolute), path.basename(absolute), maxBytes).bytes;
    if (fs.lstatSync(absolute).nlink !== 1) throw new Error("namespace-cli-input-hardlink");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parseContractJson(text, 10000, 12);
    return JSON.parse(text) as unknown;
}

/** 显式选择只表达意图；即使字符串格式合法，当前/被引用/无归属对象也会被原生服务拒绝。 */
function readSelection(file: string): string[] {
    const raw = readInput(file, 600000);
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).join(",") !== "namespaces") throw new Error("namespace-cli-selection-shape");
    const names: unknown = (raw as Record<string, unknown>).namespaces;
    if (!Array.isArray(names) || names.length > 1000 || names.some(name => typeof name !== "string" || !name.trim() || name.length > 512) || new Set(names).size !== names.length) throw new Error("namespace-cli-selection-invalid");
    return names as string[];
}

export async function namespaceMaintenanceMain(argv: string[]): Promise<number> {
    const options: Record<string, { type: "string" | "boolean" }> = Object.fromEntries(
        [...new Set(Object.values(commands).flatMap(spec => [...spec.required, ...spec.optional]))].map(name => [name, { type: "string" as const }]),
    );
    options.help = { type: "boolean" };
    const { values, positionals, tokens } = parseArgs({ args: argv, allowPositionals: true, strict: true, tokens: true, options });
    const keys = tokens.filter(token => token.kind === "option").map(token => token.name);
    if (new Set(keys).size !== keys.length) throw new Error("namespace-cli-duplicate-option：参数不能重复");
    const action = positionals[0], spec = action && Object.hasOwn(commands, action) ? commands[action] : undefined;
    if (!spec || positionals.length !== 1) throw new Error("namespace-cli-action：请选择 --help 中的命令");
    if (values.help) {
        if (keys.length !== 1) throw new Error("namespace-cli-help-fields：帮助不能混入执行参数");
        process.stdout.write(NAMESPACE_MAINTENANCE_HELP);
        return 0;
    }
    if (spec.required.some(name => !keys.includes(name)) || keys.some(name => ![...spec.required, ...spec.optional].includes(name) || typeof values[name] !== "string" || !String(values[name]).trim())) throw new Error("namespace-cli-arguments：参数缺失或跨动作混用");
    // 在读取配置/文件或取得维护锁之前拒绝摘要缩写、错误ID及错配操作，避免输入错误产生副作用。
    for (const name of ["expected-hash", "approval-hash"]) if (values[name] !== undefined && !/^[a-f0-9]{64}$/.test(String(values[name]))) throw new Error("namespace-cli-hash：需要完整64位小写摘要");
    for (const name of ["id", "operation-id"]) if (values[name] !== undefined && !/^[a-f0-9]{32}$/.test(String(values[name]))) throw new Error("namespace-cli-id：需要完整32位小写操作ID");
    if (action === "storage-namespace-apply" && values.id !== values["operation-id"]) throw new Error("namespace-cli-operation-mismatch");
    if (action === "storage-namespace-review" && !["accept", "reject"].includes(String(values.decision))) throw new Error("namespace-cli-decision");
    const value = (name: string): string => values[name] as string; // 上面的运行时校验已缩小本次命令需要的字段。
    taskSignal()?.throwIfAborted();
    let result: unknown;
    if (action === "storage-namespace-isolation-inspect") {
        // 独立隔离包可在原项目离线后核验；此分支不读取任何原配置或凭证。
        result = await inspectNamespaceIsolation(value("isolation"), value("expected-hash"));
    } else {
        const cfg = loadProjectConfig(value("config"), values.profile as string | undefined);
        if (action === "storage-namespace-inspect") result = await inspectNativeNamespaces(cfg);
        else if (action === "storage-namespace-qualify" || action === "storage-namespace-isolate") {
            const policy = parseNamespaceRetentionPolicy(readInput(value("policy-file"), 64000));
            const selected = action === "storage-namespace-isolate" ? readSelection(value("selection-file")) : [];
            if (action === "storage-namespace-isolate") {
                const settings = storageMaintenanceSettings(cfg);
                if (!settings.enabled || !settings.allowNamespaceRetirement) throw new Error("namespace-maintenance-default-disabled");
            }
            // 同一维护窗口覆盖盘点、引用检查和隔离，避免释放锁后继续使用已经过期的资格对象。
            result = await inNamespaceMaintenance(cfg, async () => {
                const inventory = await inspectNativeNamespaces(cfg), protection = inspectNamespaceProtection(cfg, inventory);
                if (action === "storage-namespace-qualify") return {
                    inventory, eligibility: qualifyNamespaceRetirement(inventory, protection, policy, new Date().toISOString()),
                };
                if (inventory.inventoryHash !== value("expected-hash")) throw new Error("namespace-cli-inventory-stale");
                return isolateNamespaceSelection(cfg, inventory, protection, policy, selected, value("output"));
            });
        } else if (action === "storage-namespace-plan") result = await planNamespaceRetirement(cfg, {
            backup: value("backup"), isolation: value("isolation"), expectedHash: value("expected-hash"),
            policy: parseNamespaceRetentionPolicy(readInput(value("policy-file"), 64000)),
        });
        else if (action === "storage-namespace-restore-plan") result = await planNamespaceRestore(cfg, {
            operationId: value("operation-id"), expectedHash: value("expected-hash"), backup: value("backup"),
        });
        else if (action === "storage-namespace-review") result = await reviewNamespaceMaintenance(cfg, {
            id: value("id"), expectedHash: value("expected-hash"), decision: value("decision") as "accept" | "reject", note: value("note"),
        });
        else if (action === "storage-namespace-apply") result = await applyNamespaceMaintenance(cfg, {
            id: value("id"), expectedHash: value("expected-hash"), approvalHash: value("approval-hash"), operationId: value("operation-id"),
        });
        else if (action === "storage-namespace-status") result = statusNamespaceMaintenance(cfg, value("operation-id"));
        else result = await observeNamespaceMaintenance(cfg, value("operation-id"));
    }
    // stdout 只输出可解析结果；异常交给主 CLI 在 stderr 报告。未知提交结果不能返回“执行成功”。
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    if (action === "storage-namespace-apply" || action === "storage-namespace-status") {
        const status = (result as { status: string }).status;
        return ["committed", "not-started"].includes(status) ? 0 : 1;
    }
    if (action === "storage-namespace-observe") {
        const observed = result as { status?: string; action?: string; recordedStatus?: string; observation?: { state: string } };
        const expected = observed.action === "retire" ? "retired-observed-without-receipt" : "restored-original-inventory-observed";
        // 历史日志成功而当前库已经恢复/改变时，观察仍报告未匹配，不能只看历史 committed 就返回成功。
        return observed.status === "not-started" || observed.recordedStatus === "committed" && observed.observation?.state === expected ? 0 : 1;
    }
    return 0;
}
