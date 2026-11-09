/** 维护请求专用账本：精确序列化字节预留先落盘，失败不返还预算；与E4b协议隔离。 */
import * as path from "node:path";
import { hash } from "./paths";
import { writeEvolution } from "./evolution-store";
import { parseEmbeddingConfig } from "./embedding-config";
import type { EmbeddingExecutionControl } from "./embedding-execution";
import type { ProjectConfig } from "./types";
import type { SemanticMemoryInput, SemanticMemoryAttempt, SemanticMemoryReceipt } from "./semantic-memory-types";
export class SemanticMemoryJournal {
    readonly attempts: SemanticMemoryAttempt[] = [];
    readonly receipts: SemanticMemoryReceipt[] = [];
    private inputBytes = 0;
    private bodyBytes = 0;
    private positions = new Set<number>();
    constructor(readonly root: string, readonly relative: string, readonly input: SemanticMemoryInput, readonly cfg: ProjectConfig) { }
    control(verify: () => Promise<void>, signal?: AbortSignal): EmbeddingExecutionControl {
        const authorized = this.input.candidates.length ? [{ reference: "query", text: this.input.request.query }, ...this.input.candidates.map(c => ({ reference: c.reference, text: c.text }))] : [];
        return { signal, beforeRequest: async (attempt) => {
                signal?.throwIfAborted();
                await verify();
                signal?.throwIfAborted();
                const { inputs, positions, body } = attempt;
                if (!inputs.length || inputs.length > 16 || inputs.length !== positions.length || new Set(positions).size !== positions.length || positions.some((p, i) => !Number.isSafeInteger(p) || this.positions.has(p) || !authorized[p] || inputs[i] !== authorized[p]!.text))
                    throw new Error("语义维护实际请求越出固定白名单");
                const expected = JSON.stringify({ model: parseEmbeddingConfig(this.cfg.rag!.embedding!).model, input: inputs, encoding_format: "float" });
                if (body !== expected)
                    throw new Error("语义维护请求序列化不符");
                const inputBytes = inputs.reduce((n, v) => n + Buffer.byteLength(v), 0), bodyBytes = Buffer.byteLength(body), b = this.input.request.budget;
                if (this.attempts.length + 1 > b.maxRequests || this.inputBytes + inputBytes > b.maxInputBytes || bodyBytes > b.maxBodyBytes || this.bodyBytes + bodyBytes > b.maxTotalBodyBytes)
                    throw new Error("语义维护请求预算耗尽");
                const id = String(this.attempts.length + 1).padStart(6, "0"), record: SemanticMemoryAttempt = { version: 1, id, analysisId: this.input.analysisId, inputHash: this.input.inputHash, providerHash: this.input.request.providerHash, createdAt: new Date().toISOString(), bodyHash: hash(body), bodyBytes, inputBytes, positions: [...positions], inputs: positions.map(p => ({ reference: authorized[p]!.reference, hash: hash(authorized[p]!.text), bytes: Buffer.byteLength(authorized[p]!.text) })) };
                writeEvolution(this.root, path.posix.join(this.relative, `requests/${id}-attempt.json`), record, 16000);
                this.attempts.push(record);
                this.inputBytes += inputBytes;
                this.bodyBytes += bodyBytes;
                positions.forEach(p => this.positions.add(p));
                return id;
            }, afterRequest: (id, receipt) => {
                if (!this.attempts.some(a => a.id === id) || this.receipts.some(r => r.id === id))
                    throw new Error("语义请求回执顺序无效");
                const record: SemanticMemoryReceipt = { version: 1, id, ...receipt, finishedAt: new Date().toISOString() };
                writeEvolution(this.root, path.posix.join(this.relative, `requests/${id}-receipt.json`), record, 16000);
                this.receipts.push(record);
            } };
    }
    totals() { const sum = (key: "promptTokens" | "totalTokens") => this.receipts.length !== this.attempts.length || this.receipts.some(r => r.usage?.[key] == null) ? null : this.receipts.reduce((n, r) => n + r.usage![key]!, 0); return { requestCount: this.attempts.length, inputBytes: this.inputBytes, bodyBytes: this.bodyBytes, tokens: { prompt: sum("promptTokens"), total: sum("totalTokens") } }; }
}
