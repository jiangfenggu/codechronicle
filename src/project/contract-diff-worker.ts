/** 固定差异worker：把历史解析/比较隔离出HTTP/CLI主事件循环，超时或取消由父进程终止。 */
import { createContractDiff, inspectContractDiff } from "./contract-diff-service";
import { inspectContractSnapshot, createContractSnapshot } from "./contract-snapshot";
import { loadProjectConfig } from "./config";
import { parseContractJson } from "./contract-json-source";
async function main() {
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const raw of process.stdin) { const chunk = Buffer.from(raw); if ((bytes += chunk.length) > 16000) throw new Error("contract-diff-worker-input-budget"); chunks.push(chunk); }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); parseContractJson(text, 100, 8);
    const input: unknown = JSON.parse(text);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("contract-diff-worker-input");
    const v = input as Record<string, unknown>, keys = Object.keys(v).sort().join(",");
    const string = (k: string) => { if (typeof v[k] !== "string" || !v[k] || v[k].length > 4000 || /[\x00\r\n]/.test(v[k])) throw new Error("contract-diff-worker-path"); return v[k] as string; };
    let result: unknown;
    if (v.action === "snapshot-create" && keys === "action,config,output,profile") {
        const saved = await createContractSnapshot(loadProjectConfig(string("config"), v.profile === null ? undefined : string("profile")), string("output"));
        result = { directory: saved.directory, manifestHash: saved.manifestHash, snapshotHash: saved.snapshot.snapshotHash, projectId: saved.snapshot.projectId, status: "saved-current-contract-snapshot" };
    } else if (v.action === "create" && keys === "action,after,before,output") result = createContractDiff({ before: string("before"), after: string("after"), output: string("output") });
    else if (v.action === "inspect" && keys === "action,directory,expectedHash") result = inspectContractDiff(string("directory"), v.expectedHash === null ? undefined : string("expectedHash"));
    else if (v.action === "snapshot-inspect" && keys === "action,directory,expectedHash") {
        const value = inspectContractSnapshot(string("directory"), v.expectedHash === null ? undefined : string("expectedHash"));
        result = { directory: value.directory, manifestHash: value.manifestHash, snapshotHash: value.snapshotHash, projectId: value.projectId, status: value.status, execution: "read-only-no-source-recheck" };
    } else throw new Error("contract-diff-worker-action");
    const output = JSON.stringify(result); if (Buffer.byteLength(output) > 32000000) throw new Error("contract-diff-worker-output-budget"); process.stdout.write(output + "\n");
}
if (require.main === module) main().catch(() => { process.stderr.write("契约差异未完成：输入、协议、来源或预算未通过；原现场保留。\n"); process.exitCode = 2; });
