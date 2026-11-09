/** 固定只读namespace worker。读取真实WAL事务，不接受SQL/库名或范围过滤，不能以漏读资料缩小分母。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describeNamespaceInventory } from "./vector-namespace-inventory";
import { prepareVectorRead, vectorFiles, sameVectorFiles } from "./vector-database-files";
import { backupIdentity } from "./project-backup-snapshot";
import { parseContractJson } from "./contract-json-source";
import { parseVectorSnapshot } from "./storage-maintenance-validation";

async function main() {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of process.stdin) { const bytes = Buffer.from(chunk); if ((size += bytes.length) > 16000) throw new Error("namespace-input-budget"); chunks.push(bytes); }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); parseContractJson(text, 100, 8);
    const value = JSON.parse(text) as { version: number; action: string; output: string; projectId: string; maxBytes: number };
    if (!value || Object.keys(value).sort().join(",") !== "action,maxBytes,output,projectId,version" || value.version !== 1 || value.action !== "inventory" ||
        typeof value.output !== "string" || !path.isAbsolute(value.output) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.projectId) || !Number.isSafeInteger(value.maxBytes) || value.maxBytes < 1 || value.maxBytes > 2048000000) throw new Error("namespace-input-shape");
    if (backupIdentity(value.output) !== value.projectId) throw new Error("namespace-project-mismatch");
    const prepared = prepareVectorRead(value.output, process.cwd(), value.maxBytes), db = new DatabaseSync(prepared.file, { readOnly: !prepared.copied, allowExtension: false });
    let inventory: ReturnType<typeof describeNamespaceInventory>;
    try {
        if (prepared.copied) db.prepare("PRAGMA journal_mode=DELETE").get();
        db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000; PRAGMA query_only=ON; BEGIN;");
        try { inventory = describeNamespaceInventory(db, value.projectId, { maxRows: 1000000, maxNamespaces: 10000, maxVectorBytes: value.maxBytes }); }
        finally { db.exec("ROLLBACK"); }
    } finally { db.close(); if (prepared.copied) fs.unlinkSync(prepared.file); }
    const files = vectorFiles(value.output, value.maxBytes);
    if (!sameVectorFiles(files, prepared.files) || backupIdentity(value.output) !== value.projectId) throw new Error("namespace-source-drift");
    const snapshot = parseVectorSnapshot({ ...files, ...inventory!.database, userVersion: 2, integrity: "ok" });
    const output = JSON.stringify({ version: 1, inventory: inventory!, snapshot }); if (Buffer.byteLength(output) > 16000000) throw new Error("namespace-output-budget");
    process.stdout.write(output + "\n");
}
if (require.main === module) main().catch(() => { process.stderr.write("命名空间盘点未完成：项目、版本、来源或预算未通过，没有迁移或删除数据。\n"); process.exitCode = 2; });
