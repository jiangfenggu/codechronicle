/** 离线契约差异应用服务：先核对两份快照，再在新目录保存完整输入副本和可复核结果。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { hash, safeJoin, realLocation, isWithin } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { parseContractJson } from "./contract-json-source";
import { inspectContractSnapshot } from "./contract-snapshot";
import { compareContractSnapshots, CONTRACT_DIFF_DEFAULTS, assertContractDiffBudget } from "./contract-diff-core";
import { taskSignal } from "../cancellation";
import type { ContractDiffOptions, ContractDiffReport } from "./contract-diff-types";
const MAX_REPORT = 32000000;
const exact = (v: unknown, keys: string): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join(",") === keys;
const inline = (v: unknown) => String(v ?? "未知").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\\`*_[\]{}()#!|]/g, "\\$&").replace(/[\r\n]/g, " ");
/** 只导出差异摘要，源正文保留在输入快照副本，不混入报告或执行Markdown内HTML。 */
export function contractDiffMarkdown(report: ContractDiffReport): string {
    const rows = ["# 契约方向差异", "", `项目：${inline(report.projectId)}`, `报告摘要：${report.reportHash}`, `状态：${inline(report.status)}`, "", "逐规则结论不表示全服务兼容或部署验证通过。", "", "## 比较范围", ""];
    for (const op of report.operations) rows.push(`- ${inline(op.key)}：${inline(op.status)}；${op.reasons.map(inline).join("、") || "无附加阻断"}`);
    rows.push("", "## 方向与规则", "");
    for (const f of report.findings) rows.push(`- ${inline(f.direction)} / ${inline(f.ruleId)}：${inline(f.result)}；${inline(f.operation)} ${inline(f.path)}。${inline(f.explanation)}`);
    rows.push("", "## 覆盖与限制", "", `- 比较次数：${report.coverage.comparisons}；未比较操作：${report.coverage.omittedOperations}；遗漏发现：${report.coverage.omittedFindings}。`);
    for (const limit of report.limitations) rows.push(`- ${inline(limit)}`); rows.push(""); return rows.join("\n");
}
function read(root: string, name: string, max = MAX_REPORT) {
    const st = fs.lstatSync(safeJoin(root, name)); if (!st.isFile() || st.nlink !== 1 || st.size > Math.min(max, 128000000)) throw new Error("contract-diff-file-invalid");
    const body = readCacheFile(root, name, st.size); if (body.bytes.length !== st.size || fs.lstatSync(safeJoin(root, name)).nlink !== 1) throw new Error("contract-diff-file-changed"); return body;
}
function json(root: string, name: string, max = MAX_REPORT) { const body = read(root, name, max), text = new TextDecoder("utf-8", { fatal: true }).decode(body.bytes); parseContractJson(text, 2000000, 128); return { ...body, value: JSON.parse(text) as unknown }; }
function write(root: string, name: string, text: string | Buffer) { assertCacheRoot(root); if (Buffer.byteLength(text) > 128000000) throw new Error("contract-diff-output-budget"); const fd = fs.openSync(safeJoin(root, name), "wx", 0o600); try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } assertCacheRoot(root); return { path: name, bytes: Buffer.byteLength(text), sha256: hash(text) }; }
/** 没有对应历史解释器时不读旧graph语义，报告不可比且覆盖总数保持未知。 */
function compareInspected(before: ReturnType<typeof inspectContractSnapshot>, after: ReturnType<typeof inspectContractSnapshot>, budget: ContractDiffOptions): ContractDiffReport {
    assertContractDiffBudget(budget); taskSignal()?.throwIfAborted();
    if (before.snapshot && after.snapshot) return compareContractSnapshots(before.snapshot, after.snapshot, budget, taskSignal());
    const body: Omit<ContractDiffReport, "reportHash"> = { version: 1, kind: "contract-direction-diff", ruleVersion: "contract-direction-v1", projectId: before.projectId, beforeHash: before.snapshotHash, afterHash: after.snapshotHash, status: "incomparable",
        reasons: [...(before.snapshot ? [] : ["before-protocol-not-supported"]), ...(after.snapshot ? [] : ["after-protocol-not-supported"]), ...(["projectId", "scopeHash", "toolHash"] as const).filter(key => before[key] !== after[key]).map(key => `${key}-mismatch`)], operations: [], findings: [],
        coverage: { beforeOperations: before.snapshot?.graph.operations.length ?? null, afterOperations: after.snapshot?.graph.operations.length ?? null, compared: 0, incomparable: 0, omittedOperations: 0, comparisons: 0, omittedFindings: 0 },
        limitations: ["原始快照容器和字节摘要已核对；未知历史协议的图语义未验证。", "没有运行对应历史解释器，操作数量未知且不生成增删/兼容结论。"] };
    return { ...body, reportHash: hash(JSON.stringify(body)) };
}
export function createContractDiff(options: { before: string; after: string; output: string; budget?: ContractDiffOptions }, hooks: { beforePublish?: () => void } = {}) {
    taskSignal()?.throwIfAborted();
    // 先拒绝原路径链接，再解析真实位置；反过来会把junction痕迹隐藏掉。
    assertCacheRoot(options.before); assertCacheRoot(options.after); assertCacheRoot(options.output);
    const output = realLocation(options.output), beforePath = realLocation(options.before), afterPath = realLocation(options.after);
    if (fs.existsSync(output) || [beforePath, afterPath].some(p => isWithin(output, p) || isWithin(p, output))) throw new Error("contract-diff-output-overlap"); assertCacheRoot(output);
    const before = inspectContractSnapshot(beforePath), after = inspectContractSnapshot(afterPath), budget = options.budget ?? CONTRACT_DIFF_DEFAULTS;
    for (const side of [before, after]) if (side.originLocations.platform === process.platform) {
        // 只做路径拒绝，不打开旧项目；同机生成差异仍不能写进原业务源码或原生输出。
        const roots = [side.originLocations.sourceRoot, side.originLocations.nativeOutput];
        if (roots.some(p => isWithin(output, p) || isWithin(p, output))) throw new Error("contract-diff-native-output-overlap");
    }
    const report = compareInspected(before, after, budget), data = JSON.stringify(report, null, 2) + "\n", markdown = contractDiffMarkdown(report);
    if (Buffer.byteLength(data) + Buffer.byteLength(markdown) > MAX_REPORT) throw new Error("contract-diff-report-budget");
    hooks.beforePublish?.(); taskSignal()?.throwIfAborted(); inspectContractSnapshot(beforePath, before.manifestHash); inspectContractSnapshot(afterPath, after.manifestHash);
    fs.mkdirSync(path.dirname(output), { recursive: true }); assertCacheRoot(output); fs.mkdirSync(output);
    const files = [write(output, "start.json", JSON.stringify({ version: 1, kind: "contract-diff-start", beforeHash: before.manifestHash, afterHash: after.manifestHash, budget }) + "\n")];
    for (const [name, source] of [["before", beforePath], ["after", afterPath]] as const) {
        fs.mkdirSync(safeJoin(output, name)); for (const file of ["start.json", "snapshot.json", "manifest.json"]) { taskSignal()?.throwIfAborted(); files.push(write(output, `${name}/${file}`, read(source, file, 128000000).bytes)); }
    }
    // 副本再次核验预期manifest，原始输入和目标副本均不可用旧内存对象冒充实际字节。
    inspectContractSnapshot(path.join(output, "before"), before.manifestHash); inspectContractSnapshot(path.join(output, "after"), after.manifestHash);
    files.push(write(output, "report.json", data), write(output, "report.md", markdown));
    inspectContractSnapshot(beforePath, before.manifestHash); inspectContractSnapshot(afterPath, after.manifestHash); taskSignal()?.throwIfAborted();
    write(output, "manifest.json", JSON.stringify({ version: 1, kind: "contract-diff-manifest", projectId: report.projectId, reportHash: report.reportHash, files }, null, 2) + "\n");
    return inspectContractDiff(output);
}
/** 只读检查实际输入副本和重算结果，缺manifest/被改结果不自动修复或覆盖。 */
export function inspectContractDiff(directory: string, expectedHash?: string) {
    assertCacheRoot(directory); const entries = fs.readdirSync(directory, { withFileTypes: true });
    if (entries.length !== 6 || entries.some(e => e.name === "before" || e.name === "after" ? !e.isDirectory() || e.isSymbolicLink() : !e.isFile() || !["start.json", "report.json", "report.md", "manifest.json"].includes(e.name))) throw new Error("contract-diff-layout");
    const manifest = json(directory, "manifest.json", 16000), m = manifest.value;
    if (expectedHash !== undefined && expectedHash !== manifest.hash || !exact(m, "files,kind,projectId,reportHash,version") || m.version !== 1 || m.kind !== "contract-diff-manifest" || !Array.isArray(m.files) || m.files.length !== 9) throw new Error("contract-diff-manifest");
    const names = ["start.json", "before/start.json", "before/snapshot.json", "before/manifest.json", "after/start.json", "after/snapshot.json", "after/manifest.json", "report.json", "report.md"];
    let total = 0; const hashes = new Map<string, string>();
    for (let i = 0; i < names.length; i++) {
        const row = m.files[i]; if (!exact(row, "bytes,path,sha256") || row.path !== names[i] || !Number.isSafeInteger(row.bytes) || Number(row.bytes) < 1 || (total += Number(row.bytes)) > 288000000) throw new Error("contract-diff-files");
        const file = read(directory, names[i]!, Number(row.bytes)); if (file.hash !== row.sha256 || file.bytes.length !== row.bytes) throw new Error("contract-diff-file-digest"); hashes.set(names[i]!, file.hash);
    }
    const start = json(directory, "start.json", 16000).value;
    if (!exact(start, "afterHash,beforeHash,budget,kind,version") || start.version !== 1 || start.kind !== "contract-diff-start" || typeof start.beforeHash !== "string" || typeof start.afterHash !== "string") throw new Error("contract-diff-start");
    const before = inspectContractSnapshot(path.join(directory, "before"), start.beforeHash), after = inspectContractSnapshot(path.join(directory, "after"), start.afterHash);
    const report = compareInspected(before, after, start.budget as ContractDiffOptions);
    if (m.projectId !== report.projectId || m.reportHash !== report.reportHash || JSON.stringify(json(directory, "report.json").value) !== JSON.stringify(report) || read(directory, "report.md").bytes.toString("utf8") !== contractDiffMarkdown(report)) throw new Error("contract-diff-not-reproducible");
    if (read(directory, "manifest.json", 16000).hash !== manifest.hash || [...hashes].some(([name, expected]) => read(directory, name, 128000000).hash !== expected)) throw new Error("contract-diff-changed-during-read");
    return { directory: path.resolve(directory), manifestHash: manifest.hash, report, execution: "read-only-inspection-no-replay" };
}
