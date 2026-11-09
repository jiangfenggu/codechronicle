/** MEMORY-4合成原生项目+真实本机HTTP协议验收，无外部embedding/生成/业务构建。 */
import { test, mock } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { saveKnowledgeLedger, loadKnowledgeLedger, bindEvidence } from "./domain-store";
import { reviewKnowledge } from "./domain";
import { parseScenarioRule } from "./scenario-rules";
import { appendEvents } from "./events";
import { bindExperience, saveExperiences } from "./experience-store";
import { reviewExperience } from "./experience";
import { planSemanticMemory, runSemanticMemory, inspectSemanticMemory } from "./semantic-memory";
import { semanticProviderHash } from "./semantic-memory-validation";
import { readSemanticMemory, semanticMemoryDirectory } from "./semantic-memory-store";
import { SemanticMemoryJournal } from "./semantic-memory-journal";
import { inspectSemanticDecision, reviewSemanticSuggestion, convertSemanticSuggestion, statusSemanticConversion } from "./semantic-memory-review";
import { listMaintenanceProposals, loadMaintenanceProposal } from "./maintenance-store";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { ProjectQueryService } from "./query-service";
import { projectMain } from "./cli";
import { hash } from "./paths";
import { projectIdentity } from "./identity";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { SemanticMemoryRequest } from "./semantic-memory-types";
interface Fixture {
    base: string;
    cfg: ProjectConfig;
    index: ProjectIndex;
    request: SemanticMemoryRequest;
    requests: {
        body: string;
        inputs: string[];
    }[];
    respond: (req: http.IncomingMessage, res: http.ServerResponse, body: any) => void | Promise<void>;
}
async function fixture(action: (f: Fixture) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-memory-"));
    let server: http.Server | undefined;
    try {
        const root = path.join(base, "source");
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, "a.ts"), "// SOURCE_SENTINEL_NEVER_SEND\nexport const pay=1;\n");
        let f: Fixture;
        server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", c => chunks.push(c));
            req.on("end", () => {
                const text = Buffer.concat(chunks).toString();
                let body;
                try {
                    body = JSON.parse(text);
                }
                catch {
                    res.statusCode = 400;
                    res.end();
                    return;
                }
                f.requests.push({ body: text, inputs: body.input });
                void Promise.resolve(f.respond(req, res, body)).catch(() => { res.statusCode = 500; res.end(); });
            });
        });
        await new Promise<void>(r => server!.listen(0, "127.0.0.1", r));
        const cfg = parseProjectConfig({ root, output: path.join(base, "native"), memoryEvolution: { enabled: true, semantic: { enabled: true } }, memoryGovernance: { scenario: { mode: "enforce" } }, rag: { embedding: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "synthetic", timeoutMs: 1000 } } }), index = await buildProjectIndex(cfg), evidence = ["F:root/a.ts"];
        saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: ["a", "b", "c"].map(id => ({ id: id.repeat(24), revision: 1, kind: "rule", title: "合成支付", statement: id === "c" ? "REJECTED_SENTINEL" : "支付 \\\"金额\\\" 😀\n仅合成资料。", evidence, anchors: bindEvidence(index, evidence), uncertainties: ["非真实效果"], decision: "candidate", origin: "human", createdAt: "2026-11-07T00:00:00.000Z", rationale: "合成", lifecycle: "active", scenarioRule: parseScenarioRule({ version: 1, mode: "scope-only" }) })) });
        for (const id of ["a", "b"])
            await reviewKnowledge(index, cfg, { id: id.repeat(24), revision: 1, decision: "accept", note: "合成原生人审，不是独立真实标注" });
        await reviewKnowledge(index, cfg, { id: "c".repeat(24), revision: 1, decision: "reject", note: "合成负例" });
        f = { base, cfg, index, requests: [], request: { version: 1, projectId: projectIdentity(cfg), query: "支付 \"金额\" 😀", taskKind: "ask", repositories: ["root"], memoryReferences: [`K:${"a".repeat(24)}:1`, `K:${"a".repeat(24)}:2`, `K:${"b".repeat(24)}:2`, `K:${"c".repeat(24)}:2`], providerHash: semanticProviderHash(cfg), minSimilarity: 0.5, budget: { maxRequests: 10, maxInputBytes: 1000000, maxBodyBytes: 1000000, maxTotalBodyBytes: 2000000, maxPairs: 100 }, cache: { mode: "cold", sourceAnalysisId: null } }, respond: (_req, res, body) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ data: body.input.map((text: string, i: number) => ({ index: i, embedding: [1, text.includes("合成支付") ? 2 : 1] })), usage: { prompt_tokens: 7, total_tokens: 7 } })); } };
        await action(f);
    }
    finally {
        if (server) {
            server.closeAllConnections();
            await new Promise<void>(r => server!.close(() => r()));
        }
        assert.equal(path.dirname(base), os.tmpdir());
        assert.ok(path.basename(base).startsWith("semantic-memory-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const f = path.join(e.parentPath, e.name); return [path.relative(root, f), hash(fs.readFileSync(f)), fs.statSync(f).mtimeMs]; }).sort();
test("语义计划零请求，显式run只发送原query/合格全文并独立计量，原生权威/源码不写", () => fixture(async (f) => {
    const before = fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), source = snapshot(f.cfg.root), p = await planSemanticMemory(f.cfg, f.request);
    assert.equal(f.requests.length, 0);
    assert.equal(p.coverage.eligible, 2);
    assert.equal(p.coverage.excluded.length, 2);
    assert.equal((await inspectSemanticMemory(f.cfg, p.analysisId)).status, "planned");
    const r = await runSemanticMemory(f.cfg, p.analysisId, p.inputHash);
    assert.equal(r.observation.requestCount, 1);
    assert.equal(r.observation.tokens.total, 7);
    assert.equal(r.observation.suggestions.length, 1);
    const saved = readSemanticMemory(f.cfg.output, p.analysisId);
    assert.equal(saved.status, "complete");
    assert.equal(saved.observation!.cacheHits, 0);
    assert.deepEqual(f.requests[0]!.inputs, [f.request.query, ...saved.input.candidates.map(c => c.text)]);
    assert.ok(!f.requests[0]!.body.includes("SOURCE_SENTINEL"));
    assert.ok(!f.requests[0]!.body.includes("REJECTED_SENTINEL"));
    assert.equal(saved.attempts[0]!.bodyBytes, Buffer.byteLength(f.requests[0]!.body));
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), before);
    assert.deepEqual(snapshot(f.cfg.root), source);
    assert.equal(fs.existsSync(path.join(f.cfg.output, "rag/vectors")), false);
    const current = snapshot(f.cfg.output);
    await inspectSemanticMemory(f.cfg, p.analysisId);
    assert.deepEqual(snapshot(f.cfg.output), current);
    await assert.rejects(() => runSemanticMemory(f.cfg, p.analysisId, p.inputHash));
    assert.equal(f.requests.length, 1);
}));
test("缺开关/提供器/身份/预算/未知Gold字段/旧索引在网络前拒绝", () => fixture(async (f) => {
    for (const request of [{ ...f.request, gold: "FORBIDDEN" }, { ...f.request, projectId: "other" }, { ...f.request, providerHash: "0".repeat(64) }, { ...f.request, budget: { ...f.request.budget, maxRequests: -1 } }])
        await assert.rejects(() => planSemanticMemory(f.cfg, request));
    await assert.rejects(() => planSemanticMemory({ ...f.cfg, memoryEvolution: { ...f.cfg.memoryEvolution!, semantic: { enabled: false } } }, f.request));
    fs.appendFileSync(path.join(f.cfg.root, "a.ts"), "// drift");
    await assert.rejects(() => planSemanticMemory(f.cfg, f.request));
    assert.equal(f.requests.length, 0);
}));
test("精确多字节/转义请求body预算边界；失败请求计数不返还", () => fixture(async (f) => {
    const p = await planSemanticMemory(f.cfg, f.request), input = readSemanticMemory(f.cfg.output, p.analysisId).input, texts = [f.request.query, ...input.candidates.map(c => c.text)], size = Buffer.byteLength(JSON.stringify({ model: "synthetic", input: texts, encoding_format: "float" }));
    const low = await planSemanticMemory(f.cfg, { ...f.request, budget: { ...f.request.budget, maxBodyBytes: size - 1 } });
    await assert.rejects(() => runSemanticMemory(f.cfg, low.analysisId, low.inputHash));
    assert.equal(f.requests.length, 0);
    assert.equal(readSemanticMemory(f.cfg.output, low.analysisId).attempts.length, 0);
    const exact = await planSemanticMemory(f.cfg, { ...f.request, budget: { ...f.request.budget, maxBodyBytes: size, maxTotalBodyBytes: size } });
    f.respond = (_req, res) => { res.statusCode = 429; res.end("rate limited secret"); };
    await assert.rejects(() => runSemanticMemory(f.cfg, exact.analysisId, exact.inputHash));
    const failed = readSemanticMemory(f.cfg.output, exact.analysisId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.attempts.length, 1);
    assert.equal(failed.receipts[0]!.httpStatus, 429);
    assert.equal(failed.attempts[0]!.bodyBytes, size);
    assert.ok(!JSON.stringify(failed).includes("rate limited secret"));
}));
test("冷/热/重建为独立分析专属缓存，重建不改旧缓存且差异如实记录", () => fixture(async (f) => {
    const cold = await planSemanticMemory(f.cfg, f.request), a = await runSemanticMemory(f.cfg, cold.analysisId, cold.inputHash), old = snapshot(path.join(f.cfg.output, semanticMemoryDirectory(cold.analysisId)));
    const hot = await planSemanticMemory(f.cfg, { ...f.request, cache: { mode: "reuse", sourceAnalysisId: cold.analysisId } }), b = await runSemanticMemory(f.cfg, hot.analysisId, hot.inputHash);
    assert.equal(b.observation.cacheHits, 3);
    assert.equal(b.observation.requestCount, 0);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(b.observation.vectors, a.observation.vectors);
    const rebuilt = await planSemanticMemory(f.cfg, { ...f.request, cache: { mode: "rebuild", sourceAnalysisId: cold.analysisId } });
    f.respond = (_req, res, body) => { res.end(JSON.stringify({ data: body.input.map((_t: string, i: number) => ({ index: i, embedding: [2, 1] })) })); };
    const c = await runSemanticMemory(f.cfg, rebuilt.analysisId, rebuilt.inputHash);
    assert.equal(c.observation.cacheHits, 0);
    assert.equal(c.observation.tokens.total, null);
    assert.notDeepEqual(c.observation.vectors, a.observation.vectors);
    assert.deepEqual(snapshot(path.join(f.cfg.output, semanticMemoryDirectory(cold.analysisId))), old);
}));
test("零合格候选不发query请求；pair预算截断保留未比较覆盖", () => fixture(async (f) => {
    const zero = await planSemanticMemory(f.cfg, { ...f.request, memoryReferences: [`K:${"c".repeat(24)}:2`], budget: { ...f.request.budget, maxRequests: 0, maxInputBytes: 0, maxBodyBytes: 0, maxTotalBodyBytes: 0 } }), r = await runSemanticMemory(f.cfg, zero.analysisId, zero.inputHash);
    assert.equal(r.observation.requestCount, 0);
    assert.equal(r.observation.dimensions, null);
    assert.equal(f.requests.length, 0);
    const truncated = await planSemanticMemory(f.cfg, { ...f.request, budget: { ...f.request.budget, maxPairs: 0 } });
    assert.equal(truncated.coverage.budgetOmitted, 1);
    const result = await runSemanticMemory(f.cfg, truncated.analysisId, truncated.inputHash);
    assert.equal(result.observation.comparedPairs, 0);
    assert.equal(result.observation.suggestions.length, 0);
}));
test("401/403/非法向量/断连/超时都保留回执且不重试或改提供器", () => fixture(async (f) => {
    for (const mode of ["401", "403", "invalid", "disconnect", "timeout"]) {
        f.respond = (req, res, body) => {
            if (mode === "disconnect") {
                req.socket.destroy();
                return;
            }
            if (mode === "timeout")
                return;
            if (mode === "invalid") {
                res.end(JSON.stringify({ data: body.input.map((_t: string, i: number) => ({ index: i, embedding: [0, 0] })) }));
                return;
            }
            res.statusCode = Number(mode);
            res.end("provider-private");
        };
        const p = await planSemanticMemory(f.cfg, f.request), count = f.requests.length;
        await assert.rejects(() => runSemanticMemory(f.cfg, p.analysisId, p.inputHash));
        const result = readSemanticMemory(f.cfg.output, p.analysisId);
        assert.equal(result.status, "failed");
        assert.equal(result.attempts.length, 1);
        assert.equal(result.receipts[0]!.status, "failed");
        assert.equal(f.requests.length, count + 1);
        await assert.rejects(() => runSemanticMemory(f.cfg, p.analysisId, p.inputHash));
        assert.equal(f.requests.length, count + 1);
    }
}));
test("请求前/响应后资料变化或取消停止发布，未完成请求不回放", () => fixture(async (f) => {
    const p = await planSemanticMemory(f.cfg, f.request);
    await assert.rejects(() => runSemanticMemory(f.cfg, p.analysisId, p.inputHash, { point: point => {
            if (point === "before-request")
                fs.appendFileSync(path.join(f.cfg.root, "a.ts"), "// drift");
        } }));
    assert.equal(f.requests.length, 0);
    assert.equal(readSemanticMemory(f.cfg.output, p.analysisId).status, "failed");
}));
test("运行取消保留interrupted，计划/运行与普通GET都不自动重放", () => fixture(async (f) => {
    const controller = new AbortController(), p = await planSemanticMemory(f.cfg, f.request);
    await assert.rejects(() => runSemanticMemory(f.cfg, p.analysisId, p.inputHash, { signal: controller.signal, point: point => {
            if (point === "after-request")
                controller.abort();
        } }));
    const saved = readSemanticMemory(f.cfg.output, p.analysisId);
    assert.equal(saved.status, "interrupted");
    assert.equal(saved.attempts.length, 1);
    const before = snapshot(f.cfg.output);
    await inspectSemanticMemory(f.cfg, p.analysisId);
    assert.deepEqual(snapshot(f.cfg.output), before);
    assert.equal(f.requests.length, 1);
}));
test("响应批次维度变化或重复文本不同向量拒绝，不登记虚假缓存", () => fixture(async (f) => {
    f.respond = (_req, res, body) => { res.end(JSON.stringify({ data: body.input.map((_t: string, i: number) => ({ index: i, embedding: [1, i + 1] })) })); };
    const p = await planSemanticMemory(f.cfg, f.request);
    await assert.rejects(() => runSemanticMemory(f.cfg, p.analysisId, p.inputHash));
    const saved = readSemanticMemory(f.cfg.output, p.analysisId);
    assert.equal(saved.status, "failed");
    assert.equal(saved.cache.size, 0);
    assert.equal(saved.receipts[0]!.status, "completed");
}));
test("请求控制拒绝伪正文/Gold/位置重放，序列化预留落盘失败不调用HTTP", () => fixture(async (f) => {
    const p = await planSemanticMemory(f.cfg, f.request), input = readSemanticMemory(f.cfg.output, p.analysisId).input, dir = semanticMemoryDirectory(p.analysisId);
    fs.mkdirSync(path.join(f.cfg.output, dir, "requests"));
    const journal = new SemanticMemoryJournal(f.cfg.output, dir, input, f.cfg), c = journal.control(async () => { });
    await assert.rejects(() => c.beforeRequest({ inputs: ["GOLD"], positions: [0], body: "{}" }));
    const body = JSON.stringify({ model: "synthetic", input: [f.request.query], encoding_format: "float" });
    const id = await c.beforeRequest({ inputs: [f.request.query], positions: [0], body });
    assert.equal(id, "000001");
    await assert.rejects(() => c.beforeRequest({ inputs: [f.request.query], positions: [0], body }));
    assert.equal(journal.attempts.length, 1);
    assert.equal(f.requests.length, 0);
}));
test("完整/失败缓存生产记录受保护，备份恢复只读检查不重放", () => fixture(async (f) => {
    const p = await planSemanticMemory(f.cfg, f.request);
    await runSemanticMemory(f.cfg, p.analysisId, p.inputHash);
    const storage = inspectProjectStorage(f.cfg);
    assert.equal(storage.closure.complete, true, JSON.stringify(storage.blockers));
    assert.ok(storage.files.some(row => row.producer === "semantic-memory-vector-v1" && row.protected));
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    const bp = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "bp") }), b = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "rp") }), r = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") }), cfg = { ...f.cfg, output: r.directory }, before = snapshot(cfg.output);
    assert.equal((await inspectSemanticMemory(cfg, p.analysisId)).status, "complete");
    assert.deepEqual(snapshot(cfg.output), before);
    assert.equal(f.requests.length, 1);
}));
test("只读Web分页和CLI参数专用分派，检查不创建请求或缓存", () => fixture(async (f) => {
    const p = await planSemanticMemory(f.cfg, f.request);
    await runSemanticMemory(f.cfg, p.analysisId, p.inputHash);
    const before = snapshot(f.cfg.output), q = new ProjectQueryService(f.cfg);
    assert.equal((await q.query("semantic-maintenance", { analysisId: p.analysisId })).coverage.total, 1);
    await q.query("semantic-maintenance", { analysisId: p.analysisId, section: "requests" });
    assert.deepEqual(snapshot(f.cfg.output), before);
    await assert.rejects(() => q.query("semantic-maintenance", { analysisId: p.analysisId, path: "../" }));
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    for (const args of [["evolution-semantic-run", "--config", config], ["evolution-semantic-inspect", "--config", config, "--analysis-id", p.analysisId, "--apply"], ["evolution-semantic-plan", "--config", config, "--config", config]])
        await assert.rejects(() => projectMain(args));
    const writer = mock.method(process.stdout, "write", () => true);
    try {
        assert.equal(await projectMain(["evolution-semantic-provider", "--config", config]), 0);
        assert.equal(await projectMain(["evolution-semantic-inspect", "--config", config, "--analysis-id", p.analysisId]), 0);
    }
    finally {
        writer.mock.restore();
    }
    assert.deepEqual(snapshot(f.cfg.output), before);
    assert.equal(f.requests.length, 1);
}));
test("过滤后重新按16批次发送，跨批维度变更终止，累计预算不退还", () => fixture(async (f) => {
    const ledger = loadKnowledgeLedger(f.cfg), sample = ledger.revisions.find(r => r.id === "a".repeat(24) && r.revision === 2)!;
    for (let i = 1; i <= 18; i++)
        ledger.revisions.push({ ...sample, id: i.toString(16).padStart(24, "0"), revision: 1, title: `合成唯一${i}`, statement: `候选${i}` });
    saveKnowledgeLedger(f.cfg, ledger);
    const request = { ...f.request, memoryReferences: ledger.revisions.map(r => `K:${r.id}:${r.revision}`) };
    const p = await planSemanticMemory(f.cfg, request);
    let calls = 0;
    f.respond = (_req, res, body) => { calls++; res.end(JSON.stringify({ data: body.input.map((_t: string, i: number) => ({ index: i, embedding: calls === 1 ? [1, 1] : [1, 1, 1] })) })); };
    await assert.rejects(() => runSemanticMemory(f.cfg, p.analysisId, p.inputHash));
    const saved = readSemanticMemory(f.cfg.output, p.analysisId);
    assert.equal(saved.attempts.length, 2);
    assert.deepEqual(saved.attempts.map(a => a.positions.length), [16, 5]);
    assert.ok(saved.receipts.every(r => r.status === "completed"));
    assert.equal(saved.cache.size, 0);
    assert.equal(saved.status, "failed");
    const limited = await planSemanticMemory(f.cfg, { ...request, budget: { ...request.budget, maxRequests: 1 } });
    f.respond = (_req, res, body) => { res.end(JSON.stringify({ data: body.input.map((_t: string, i: number) => ({ index: i, embedding: [1, 1] })) })); };
    const count = f.requests.length;
    await assert.rejects(() => runSemanticMemory(f.cfg, limited.analysisId, limited.inputHash));
    assert.equal(f.requests.length, count + 1);
    assert.equal(readSemanticMemory(f.cfg.output, limited.analysisId).attempts.length, 1);
}));
test("部分热缓存仅发缺失输入位置，新query保留原文，旧cache未改写", () => fixture(async (f) => {
    const cold = await planSemanticMemory(f.cfg, { ...f.request, memoryReferences: [`K:${"a".repeat(24)}:2`] }), a = await runSemanticMemory(f.cfg, cold.analysisId, cold.inputHash), before = snapshot(path.join(f.cfg.output, semanticMemoryDirectory(cold.analysisId)));
    assert.equal(a.observation.requestCount, 1);
    const hot = await planSemanticMemory(f.cfg, { ...f.request, query: "新query 😀", cache: { mode: "reuse", sourceAnalysisId: cold.analysisId } }), b = await runSemanticMemory(f.cfg, hot.analysisId, hot.inputHash);
    assert.equal(b.observation.cacheHits, 2);
    assert.deepEqual(f.requests[1]!.inputs, ["新query 😀"]);
    assert.deepEqual(readSemanticMemory(f.cfg.output, hot.analysisId).attempts[0]!.positions, [0]);
    assert.deepEqual(snapshot(path.join(f.cfg.output, semanticMemoryDirectory(cold.analysisId))), before);
}));
test("X条件/反例保留全文，引用产物失效、未声明和场景不匹配条目不能发送", () => fixture(async (f) => {
    const artifact = "audits/synthetic.txt", file = path.join(f.cfg.output, artifact);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "ARTIFACT_NEVER_SEND");
    const e = appendEvents(f.cfg, [{ kind: "audit", repositories: ["root"], source: artifact, occurredAt: "2026-11-07T00:00:00.000Z", summary: "合成", outcome: "unverified", evidence: ["F:root/a.ts"], artifact: { path: artifact, hash: hash("ARTIFACT_NEVER_SEND") } }])[0]!, draft = { title: "经验反例", problem: "支付", conditions: ["仅合成条件"], solution: "核对支付", contraindications: ["退款不适用"], repositories: ["root"], sourceEvents: [e.id], evidence: ["F:root/a.ts"], scenarioRule: parseScenarioRule({ version: 1, mode: "scope-only" }) };
    saveExperiences(f.cfg, { version: 2, appliedOperations: [], revisions: [{ ...draft, id: "d".repeat(24), revision: 1, decision: "candidate", origin: "human", rationale: "合成", createdAt: "2026-11-07T00:00:00.000Z", lifecycle: "active", project: projectIdentity(f.cfg), ...bindExperience(draft, f.index, f.cfg) }] });
    await reviewExperience(f.index, f.cfg, { id: "d".repeat(24), revision: 1, decision: "accept", note: "合成原生审核" });
    const request = { ...f.request, memoryReferences: [...f.request.memoryReferences, `X:${"d".repeat(24)}:2`] }, p = await planSemanticMemory(f.cfg, request);
    await runSemanticMemory(f.cfg, p.analysisId, p.inputHash);
    assert.ok(f.requests[0]!.inputs.some(text => text.includes("退款不适用") && text.includes("仅合成条件")));
    assert.ok(f.requests[0]!.inputs.every(text => !text.includes("ARTIFACT_NEVER_SEND")));
    assert.equal(p.coverage.prefilterOmitted, 2);
    fs.appendFileSync(file, " changed");
    const failed = await planSemanticMemory(f.cfg, request);
    assert.ok(failed.coverage.excluded.includes(`X:${"d".repeat(24)}:2`));
    const ledger = loadKnowledgeLedger(f.cfg), b = ledger.revisions.find(r => r.id === "b".repeat(24) && r.revision === 2)!;
    delete b.scenarioRule;
    saveKnowledgeLedger(f.cfg, ledger);
    const filtered = await planSemanticMemory(f.cfg, request);
    assert.ok(filtered.coverage.excluded.includes(`K:${"b".repeat(24)}:2`));
    const count = f.requests.length;
    await runSemanticMemory(f.cfg, filtered.analysisId, filtered.inputHash);
    assert.ok(f.requests.slice(count).flatMap(r => r.inputs).every(text => !text.includes("退款不适用")));
}));
test("运行不持项目写锁等待网络，响应后原生审核变化阻止结果发布", () => fixture(async (f) => {
    const p = await planSemanticMemory(f.cfg, f.request), original = f.respond;
    f.respond = async (req, res, body) => { await reviewKnowledge(f.index, f.cfg, { id: "b".repeat(24), revision: 2, decision: "reject", note: "网络等待时另一次明确审核" }); await original(req, res, body); };
    await assert.rejects(() => runSemanticMemory(f.cfg, p.analysisId, p.inputHash));
    assert.equal(readSemanticMemory(f.cfg.output, p.analysisId).status, "failed");
    assert.equal(loadKnowledgeLedger(f.cfg).revisions.at(-1)!.decision, "rejected");
    assert.equal(f.requests.length, 1);
}));
test("凭证只执行时读取且不落盘；missing/auth不发送，多次新计划互不重放", () => fixture(async (f) => {
    const name = "CC_SEMANTIC_TEST_SECRET", old = process.env[name];
    f.cfg.rag!.embedding!.apiKeyEnv = name;
    f.request.providerHash = semanticProviderHash(f.cfg);
    delete process.env[name];
    try {
        const p = await planSemanticMemory(f.cfg, f.request);
        await assert.rejects(() => runSemanticMemory(f.cfg, p.analysisId, p.inputHash));
        assert.equal(f.requests.length, 0);
        process.env[name] = "credential-value-never-record";
        const next = await planSemanticMemory(f.cfg, f.request);
        assert.notEqual(next.analysisId, p.analysisId);
        await runSemanticMemory(f.cfg, next.analysisId, next.inputHash);
        for (const file of readSemanticMemory(f.cfg.output, next.analysisId).files)
            assert.ok(!fs.readFileSync(path.join(f.cfg.output, semanticMemoryDirectory(next.analysisId), file.path), "utf8").includes(process.env[name]!));
    }
    finally {
        if (old === undefined)
            delete process.env[name];
        else
            process.env[name] = old;
    }
}));
test("manifest/缓存/原始观测篡改不被新摘要放行，额外文件与硬链接拒绝", () => fixture(async (f) => {
    const p = await planSemanticMemory(f.cfg, f.request);
    await runSemanticMemory(f.cfg, p.analysisId, p.inputHash);
    const dir = path.join(f.cfg.output, semanticMemoryDirectory(p.analysisId)), obs = path.join(dir, "observations.json"), original = fs.readFileSync(obs), manifest = path.join(dir, "manifest.json"), mbytes = fs.readFileSync(manifest), o = JSON.parse(original.toString());
    o.suggestions[0].similarity = 0.123;
    const bytes = Buffer.from(JSON.stringify(o));
    fs.writeFileSync(obs, bytes);
    const m = JSON.parse(mbytes.toString()), file = m.files.find((x: {
        path: string;
    }) => x.path === "observations.json");
    file.sha256 = hash(bytes);
    file.bytes = bytes.length;
    fs.writeFileSync(manifest, JSON.stringify(m));
    assert.throws(() => readSemanticMemory(f.cfg.output, p.analysisId));
    fs.writeFileSync(obs, original);
    fs.writeFileSync(manifest, mbytes);
    fs.linkSync(obs, path.join(f.base, "alias"));
    await assert.rejects(() => inspectSemanticMemory(f.cfg, p.analysisId));
    fs.unlinkSync(path.join(f.base, "alias"));
    fs.writeFileSync(path.join(dir, "unknown.json"), "{}");
    assert.throws(() => readSemanticMemory(f.cfg.output, p.analysisId));
}));
test("半写观测与无receipt中断保留，只读检查不补写；缓存归属冲突不接管", () => fixture(async (f) => {
    const p = await planSemanticMemory(f.cfg, f.request), dir = path.join(f.cfg.output, semanticMemoryDirectory(p.analysisId));
    fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify({ version: 1, kind: "semantic-memory-run", analysisId: p.analysisId, inputHash: p.inputHash, startedAt: new Date().toISOString() }));
    fs.mkdirSync(path.join(dir, "requests"));
    const input = readSemanticMemory(f.cfg.output, p.analysisId).input, journal = new SemanticMemoryJournal(f.cfg.output, semanticMemoryDirectory(p.analysisId), input, f.cfg), text = f.request.query;
    await journal.control(async () => { }).beforeRequest({ inputs: [text], positions: [0], body: JSON.stringify({ model: "synthetic", input: [text], encoding_format: "float" }) });
    fs.writeFileSync(path.join(dir, "observations.json"), '{"partial":');
    const before = snapshot(f.cfg.output), inspected = await inspectSemanticMemory(f.cfg, p.analysisId);
    assert.equal(inspected.status, "incomplete");
    assert.deepEqual(inspected.missingReceipts, ["000001"]);
    assert.deepEqual(snapshot(f.cfg.output), before);
    await assert.rejects(() => runSemanticMemory(f.cfg, p.analysisId, p.inputHash));
    assert.equal(f.requests.length, 0);
}));
test("语义接受只保存独立决定，转换再次证明严格重复且原提案未批准", () => fixture(async (f) => {
    f.cfg.memoryGovernance!.maintenance = { enabled: true, useEmbedding: false, maxEntries: 2000, maxPairs: 5000, maxProposals: 100 };
    const p = await planSemanticMemory(f.cfg, f.request), r = await runSemanticMemory(f.cfg, p.analysisId, p.inputHash), refs = r.observation.suggestions[0]!.references, view = await inspectSemanticDecision(f.cfg, p.analysisId, refs), before = fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json"));
    const input = { analysisId: p.analysisId, references: refs, expectedHash: view.suggestionHash, decision: "accept" as const, note: "合成语义候选独立确认，不授予合并", operationId: "1".repeat(32) }, review = await reviewSemanticSuggestion(f.cfg, input);
    assert.equal(listMaintenanceProposals(f.cfg).length, 0);
    const conversion = { analysisId: p.analysisId, references: refs, expectedHash: view.suggestionHash, reviewHash: review.review.reviewHash, operationId: "2".repeat(32) }, converted = await convertSemanticSuggestion(f.cfg, conversion), proposal = loadMaintenanceProposal(f.cfg, converted.proposalId)!;
    assert.equal(proposal.reviews.length, 0);
    assert.equal(proposal.revisions[0]!.plan.action, "exact-duplicate");
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), before);
    const saved = snapshot(f.cfg.output);
    await reviewSemanticSuggestion(f.cfg, input);
    await convertSemanticSuggestion(f.cfg, conversion);
    assert.equal((await statusSemanticConversion(f.cfg, conversion.operationId)).status, "converted");
    assert.deepEqual(snapshot(f.cfg.output), saved);
    assert.equal(inspectProjectStorage(f.cfg).closure.complete, true);
}));
test("仅语义相似而正文/反例不相同不能转为exact-duplicate，拒绝也不能转换", () => fixture(async (f) => {
    f.cfg.memoryGovernance!.maintenance = { enabled: true, useEmbedding: false, maxEntries: 2000, maxPairs: 5000, maxProposals: 100 };
    const ledger = loadKnowledgeLedger(f.cfg);
    ledger.revisions.find(r => r.id === "b".repeat(24) && r.revision === 2)!.statement = "不同业务条件，虽然固定向量相似";
    saveKnowledgeLedger(f.cfg, ledger);
    const p = await planSemanticMemory(f.cfg, f.request), r = await runSemanticMemory(f.cfg, p.analysisId, p.inputHash), refs = r.observation.suggestions[0]!.references, view = await inspectSemanticDecision(f.cfg, p.analysisId, refs), review = await reviewSemanticSuggestion(f.cfg, { analysisId: p.analysisId, references: refs, expectedHash: view.suggestionHash, decision: "accept", note: "仍需复核", operationId: "1".repeat(32) });
    await assert.rejects(() => convertSemanticSuggestion(f.cfg, { analysisId: p.analysisId, references: refs, expectedHash: view.suggestionHash, reviewHash: review.review.reviewHash, operationId: "2".repeat(32) }));
    assert.equal(listMaintenanceProposals(f.cfg).length, 0);
    assert.equal(f.requests.length, 1);
}));
test("语义目标写后回执丢失保留且可显式恢复，原始请求不再发送", () => fixture(async (f) => {
    f.cfg.memoryGovernance!.maintenance = { enabled: true, useEmbedding: false, maxEntries: 2000, maxPairs: 5000, maxProposals: 100 };
    const p = await planSemanticMemory(f.cfg, f.request), r = await runSemanticMemory(f.cfg, p.analysisId, p.inputHash), refs = r.observation.suggestions[0]!.references, view = await inspectSemanticDecision(f.cfg, p.analysisId, refs), review = await reviewSemanticSuggestion(f.cfg, { analysisId: p.analysisId, references: refs, expectedHash: view.suggestionHash, decision: "accept", note: "合成", operationId: "1".repeat(32) }), input = { analysisId: p.analysisId, references: refs, expectedHash: view.suggestionHash, reviewHash: review.review.reviewHash, operationId: "2".repeat(32) };
    await assert.rejects(() => convertSemanticSuggestion(f.cfg, input, { fault: point => {
            if (point === "after-proposal")
                throw new Error("receipt loss");
        } }));
    assert.equal((await statusSemanticConversion(f.cfg, input.operationId)).status, "target-written-receipt-missing");
    assert.equal(inspectProjectStorage(f.cfg).closure.complete, true);
    const result = await convertSemanticSuggestion(f.cfg, input);
    assert.equal(result.status, "converted");
    assert.equal(listMaintenanceProposals(f.cfg).length, 1);
    assert.equal(f.requests.length, 1);
}));
test("计划后规范/配置/规则变化请求前拒绝；响应后产物只保存失败而不发布成功", () => fixture(async (f) => {
    const policy = path.join(f.base, "retrieval.md");
    fs.writeFileSync(policy, "固定规范一");
    f.cfg.policies = { retrieval: policy };
    const p = await planSemanticMemory(f.cfg, f.request);
    fs.writeFileSync(policy, "固定规范二");
    await assert.rejects(() => runSemanticMemory(f.cfg, p.analysisId, p.inputHash));
    assert.equal(f.requests.length, 0);
    const next = await planSemanticMemory(f.cfg, f.request);
    await assert.rejects(() => runSemanticMemory(f.cfg, next.analysisId, next.inputHash, { point: point => {
            if (point === "before-publish")
                fs.appendFileSync(path.join(f.cfg.output, "knowledge/domain.json"), " ");
        } }));
    assert.equal(readSemanticMemory(f.cfg.output, next.analysisId).status, "failed");
    assert.equal(f.requests.length, 1);
}));
test("实际在途取消保留attempt/失败回执，日志原字节变动阻止后续批次", () => fixture(async (f) => {
    const controller = new AbortController(), p = await planSemanticMemory(f.cfg, f.request);
    f.respond = () => { controller.abort(); };
    await assert.rejects(() => runSemanticMemory(f.cfg, p.analysisId, p.inputHash, { signal: controller.signal }));
    const saved = readSemanticMemory(f.cfg.output, p.analysisId);
    assert.equal(saved.status, "interrupted");
    assert.equal(saved.receipts[0]!.error, "cancelled");
    assert.equal(f.requests.length, 1);
    const ledger = loadKnowledgeLedger(f.cfg), sample = ledger.revisions.find(r => r.id === "a".repeat(24) && r.revision === 2)!;
    for (let i = 1; i <= 17; i++)
        ledger.revisions.push({ ...sample, id: i.toString(16).padStart(24, "0"), revision: 1, title: `extra${i}`, statement: `unique${i}` });
    saveKnowledgeLedger(f.cfg, ledger);
    const next = await planSemanticMemory(f.cfg, { ...f.request, memoryReferences: ledger.revisions.map(r => `K:${r.id}:${r.revision}`) });
    f.respond = (_req, res, body) => { res.end(JSON.stringify({ data: body.input.map((_t: string, i: number) => ({ index: i, embedding: [1, 1] })) })); };
    let attempts = 0;
    const count = f.requests.length;
    await assert.rejects(() => runSemanticMemory(f.cfg, next.analysisId, next.inputHash, { point: point => {
            if (point === "before-request" && ++attempts === 2)
                fs.appendFileSync(path.join(f.cfg.output, semanticMemoryDirectory(next.analysisId), "requests/000001-attempt.json"), " ");
        } }));
    assert.equal(f.requests.length, count + 1);
    assert.equal(readSemanticMemory(f.cfg.output, next.analysisId).status, "failed");
}));
test("语义建议拒绝/旧hash/同请求改理由不转换，源变化审核不写假决定", () => fixture(async (f) => {
    f.cfg.memoryGovernance!.maintenance = { enabled: true, useEmbedding: false, maxEntries: 2000, maxPairs: 5000, maxProposals: 100 };
    const p = await planSemanticMemory(f.cfg, f.request), r = await runSemanticMemory(f.cfg, p.analysisId, p.inputHash), refs = r.observation.suggestions[0]!.references, view = await inspectSemanticDecision(f.cfg, p.analysisId, refs);
    await assert.rejects(() => reviewSemanticSuggestion(f.cfg, { analysisId: p.analysisId, references: refs, expectedHash: "0".repeat(64), decision: "accept", note: "bad", operationId: "1".repeat(32) }));
    const rejected = await reviewSemanticSuggestion(f.cfg, { analysisId: p.analysisId, references: refs, expectedHash: view.suggestionHash, decision: "reject", note: "明确驳回", operationId: "1".repeat(32) });
    await assert.rejects(() => reviewSemanticSuggestion(f.cfg, { analysisId: p.analysisId, references: refs, expectedHash: view.suggestionHash, decision: "accept", note: "覆盖", operationId: "1".repeat(32) }));
    await assert.rejects(() => convertSemanticSuggestion(f.cfg, { analysisId: p.analysisId, references: refs, expectedHash: view.suggestionHash, reviewHash: rejected.review.reviewHash, operationId: "2".repeat(32) }));
    assert.equal(listMaintenanceProposals(f.cfg).length, 0);
    const next = await planSemanticMemory(f.cfg, f.request);
    await runSemanticMemory(f.cfg, next.analysisId, next.inputHash);
    const nextView = await inspectSemanticDecision(f.cfg, next.analysisId, refs);
    fs.appendFileSync(path.join(f.cfg.root, "a.ts"), "// drift");
    await assert.rejects(() => reviewSemanticSuggestion(f.cfg, { analysisId: next.analysisId, references: refs, expectedHash: nextView.suggestionHash, decision: "accept", note: "stale", operationId: "3".repeat(32) }));
}));
test("原生全组多于语义二元组不能截半组转换；治理与请求历史可备份恢复", () => fixture(async (f) => {
    f.cfg.memoryGovernance!.maintenance = { enabled: true, useEmbedding: false, maxEntries: 2000, maxPairs: 5000, maxProposals: 100 };
    const ledger = loadKnowledgeLedger(f.cfg), sample = ledger.revisions.find(r => r.id === "a".repeat(24) && r.revision === 2)!;
    ledger.revisions.push({ ...sample, id: "d".repeat(24), revision: 1 });
    saveKnowledgeLedger(f.cfg, ledger);
    const p = await planSemanticMemory(f.cfg, f.request), r = await runSemanticMemory(f.cfg, p.analysisId, p.inputHash), refs = r.observation.suggestions[0]!.references, view = await inspectSemanticDecision(f.cfg, p.analysisId, refs), review = await reviewSemanticSuggestion(f.cfg, { analysisId: p.analysisId, references: refs, expectedHash: view.suggestionHash, decision: "accept", note: "合成整组反例", operationId: "1".repeat(32) });
    await assert.rejects(() => convertSemanticSuggestion(f.cfg, { analysisId: p.analysisId, references: refs, expectedHash: view.suggestionHash, reviewHash: review.review.reviewHash, operationId: "2".repeat(32) }));
    assert.equal(listMaintenanceProposals(f.cfg).length, 0);
    assert.equal(inspectProjectStorage(f.cfg).closure.complete, true);
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    const bp = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "bp") }), b = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "rp") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
    assert.equal((await inspectSemanticDecision({ ...f.cfg, output: restored.directory }, p.analysisId, refs)).review!.reviewHash, review.review.reviewHash);
}));
test("热缓存来源在plan后变化run前拒绝，不重绑缓存或访问服务", () => fixture(async (f) => {
    const cold = await planSemanticMemory(f.cfg, f.request);
    await runSemanticMemory(f.cfg, cold.analysisId, cold.inputHash);
    const hot = await planSemanticMemory(f.cfg, { ...f.request, cache: { mode: "reuse", sourceAnalysisId: cold.analysisId } }), file = path.join(f.cfg.output, semanticMemoryDirectory(cold.analysisId), "manifest.json");
    fs.appendFileSync(file, " ");
    const before = snapshot(f.cfg.output);
    await assert.rejects(() => runSemanticMemory(f.cfg, hot.analysisId, hot.inputHash));
    assert.equal(f.requests.length, 1);
    assert.deepEqual(snapshot(f.cfg.output), before);
    assert.equal((await inspectSemanticMemory(f.cfg, hot.analysisId)).freshness, "stale");
}));
test("普通提供器配置本身不授权维护网络，关闭语义仍允许只读旧观测", () => fixture(async (f) => {
    const p = await planSemanticMemory(f.cfg, f.request);
    await runSemanticMemory(f.cfg, p.analysisId, p.inputHash);
    const off = { ...f.cfg, memoryEvolution: { ...f.cfg.memoryEvolution!, semantic: { enabled: false } } }, before = snapshot(f.cfg.output);
    await assert.rejects(() => planSemanticMemory(off, f.request));
    assert.equal((await inspectSemanticMemory(off, p.analysisId)).status, "complete");
    assert.deepEqual(snapshot(f.cfg.output), before);
    assert.equal(f.requests.length, 1);
}));
