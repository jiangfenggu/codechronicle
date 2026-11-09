/** 固定离线worker的内部控制。只执行本工具JS，不接受模型提供的命令、端点或参数。 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { runExpect } from "../exec";
import { semanticEnvironment } from "./semantic-tools";
import { taskSignal } from "../cancellation";
import { readCacheFile } from "./cache-storage";
import { parseContractJson } from "./contract-json-source";
import type { ContractDiffReport } from "./contract-diff-types";
export type ContractDiffJob = { action: "create"; before: string; after: string; output: string } | { action: "inspect" | "snapshot-inspect"; directory: string; expectedHash: string | null } | { action: "snapshot-create"; config: string; profile: string | null; output: string };
export async function executeContractDiff(job: ContractDiffJob, control: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown> {
    const signal = control.signal ?? taskSignal(); signal?.throwIfAborted();
    const timeoutMs = control.timeoutMs ?? 60000; if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw new Error("contract-diff-time-budget-invalid");
    const file = "contract-diff-worker.js", expected = readCacheFile(__dirname, file, 2000000).hash, stdin = JSON.stringify(job);
    if (Buffer.byteLength(stdin) > 16000) throw new Error("contract-diff-input-budget");
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "contract-diff-worker-"));
    try {
        const result = await runExpect(process.execPath, ["--max-old-space-size=512", path.join(__dirname, file)], [0], { cwd: temporary, env: semanticEnvironment(temporary), envMode: "replace", signal, stdin, timeoutMs, maxBuffer: 32000000, maxStderrBytes: 16000, strictUtf8: true });
        if (readCacheFile(__dirname, file, 2000000).hash !== expected) throw new Error("contract-diff-worker-changed");
        parseContractJson(result.stdout, 2000000, 128); const value: unknown = JSON.parse(result.stdout);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("contract-diff-worker-result-invalid");
        if (job.action === "snapshot-inspect" || job.action === "snapshot-create") {
            const r = value as Record<string, unknown>;
            if (typeof r.manifestHash !== "string" || !/^[a-f0-9]{64}$/.test(r.manifestHash) || typeof r.snapshotHash !== "string" || !/^[a-f0-9]{64}$/.test(r.snapshotHash) || r.directory !== path.resolve(job.action === "snapshot-create" ? job.output : job.directory) || !["verified", "protocol-incomparable", "saved-current-contract-snapshot"].includes(String(r.status))) throw new Error("contract-snapshot-worker-result-binding");
        } else {
            const r = value as { report?: ContractDiffReport; manifestHash?: unknown; directory?: unknown; execution?: unknown };
            if (typeof r.manifestHash !== "string" || !/^[a-f0-9]{64}$/.test(r.manifestHash) || r.directory !== path.resolve(job.action === "create" ? job.output : job.directory) || r.report?.kind !== "contract-direction-diff" || r.execution !== "read-only-inspection-no-replay") throw new Error("contract-diff-worker-result-binding");
        }
        signal?.throwIfAborted(); return value;
    } finally { if (path.dirname(temporary) === path.resolve(os.tmpdir()) && path.basename(temporary).startsWith("contract-diff-worker-")) { try { fs.rmdirSync(temporary); } catch { /* 意外文件留存，不递归删除未知内容。 */ } } }
}
