/** 请求审计与准确预算预留；失败不退还，已预留而无回执的请求不会自动重放。 */
import { hash } from "./paths";
import { writeBenchmarkFile } from "./memory-benchmark-storage";
import { benchmarkSerialize } from "./memory-benchmark-binding";
import { BenchmarkStop, type BenchmarkRequestRecord, type BenchmarkReceiptRecord } from "./memory-benchmark-runtime-types";
import type { EmbeddingExecutionControl } from "./embedding-execution";
import type { BenchmarkInput, BenchmarkProvider } from "./memory-benchmark-types";

export class BenchmarkRequestJournal {
  readonly attempts: BenchmarkRequestRecord[] = [];
  readonly receipts: BenchmarkReceiptRecord[] = [];
  #inputBytes = 0;
  constructor(readonly directory: string, readonly provider: BenchmarkProvider) {}

  /**
   * 只为一次固定候选排序创建拦截器；positions 防止跨批次重复发送同一输入位置。
   * @param observationId 完整观测 ID。
   * @param authorized 原生资格通过后得到的 query + K/X 文本，保留合法重复输入。
   * @param verify 每批发送前重查绑定、资格和文本的异步检查。
   * @param signal 可选外部取消信号。
   * @returns 原生客户端的内部控制对象；不接受资料或模型提供的可执行回调。
   */
  control(observationId: string, authorized: { input: BenchmarkInput; text: string }[], verify: () => Promise<void>,
    signal?: AbortSignal): EmbeddingExecutionControl {
    const used = new Set<number>();
    return { signal, beforeRequest: async attempt => {
      if (signal?.aborted) throw new BenchmarkStop("cancelled");
      await verify();
      if (signal?.aborted) throw new BenchmarkStop("cancelled");
      const { inputs, positions, body } = attempt;
      if (!inputs.length || inputs.length > 16 || inputs.length !== positions.length || new Set(positions).size !== positions.length ||
        positions.some((position, i) => !Number.isSafeInteger(position) || used.has(position) || !authorized[position] ||
          inputs[i] !== authorized[position]!.text || hash(inputs[i]!) !== authorized[position]!.input.sha256)) throw new BenchmarkStop("input-invalid");
      const expected = JSON.stringify({ model: this.provider.embedding!.model, input: inputs, encoding_format: "float" });
      if (body !== expected) throw new BenchmarkStop("input-invalid");
      const bodyBytes = Buffer.byteLength(body), inputBytes = inputs.reduce((sum, input) => sum + Buffer.byteLength(input), 0);
      const budget = this.provider.budget;
      if (this.attempts.length + 1 > budget.maxRequests || this.#inputBytes + inputBytes > budget.maxInputBytes ||
        bodyBytes > budget.maxRequestBodyBytes) throw new BenchmarkStop("budget-exhausted");
      const id = String(this.attempts.length + 1).padStart(6, "0");
      const record: BenchmarkRequestRecord = { version: 1, id, observationId, reservedAt: new Date().toISOString(),
        bodyHash: hash(body), bodyBytes, inputBytes, inputs: positions.map(position => ({ ...authorized[position]!.input })), positions: [...positions] };
      try { writeBenchmarkFile(this.directory, `requests/${id}-attempt.json`, benchmarkSerialize(record)); }
      catch { throw new BenchmarkStop("storage-invalid"); }
      this.attempts.push(record); this.#inputBytes += inputBytes; positions.forEach(position => used.add(position));
      return id;
    }, afterRequest: (id, receipt) => {
      if (!this.attempts.some(attempt => attempt.id === id && attempt.observationId === observationId) || this.receipts.some(item => item.id === id)) throw new BenchmarkStop("storage-invalid");
      const record: BenchmarkReceiptRecord = { version: 1, id, ...receipt, finishedAt: new Date().toISOString() };
      try { writeBenchmarkFile(this.directory, `requests/${id}-receipt.json`, benchmarkSerialize(record)); }
      catch { throw new BenchmarkStop("storage-invalid"); }
      this.receipts.push(record);
    } };
  }
}
