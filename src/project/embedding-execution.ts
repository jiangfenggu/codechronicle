/**
 * 内部执行控制：请求正文仅短暂交给受信任核验器，持久化由核验器保存摘要。
 * Java 对照：客户端拦截器；不改变默认调用，也不允许从项目 JSON 注入回调。
 */
export interface EmbeddingRequestAttempt {
  inputs: readonly string[];
  positions: readonly number[];
  body: string;
}

/** 用量只接受提供器返回的合法整数，缺失值不按字节估计。 */
export interface EmbeddingUsage { promptTokens: number | null; totalTokens: number | null }
export interface EmbeddingRequestReceipt {
  status: "completed" | "failed";
  httpStatus: number | null;
  usage: EmbeddingUsage | null;
  error: string | null;
}

export interface EmbeddingExecutionControl {
  signal?: AbortSignal;
  /** 仅内部独立生产者可替换缓存I/O，不改变文本、请求顺序或响应校验；旧调用省略保持原行为。 */
  cache?: {
    read(key:string):number[]|null;
    write(key:string,vector:readonly number[],positions:readonly number[]):void;
  };
  /** 完成来源复核和持久预算预留后才返回；拒绝时不能发送请求。 */
  beforeRequest(attempt: EmbeddingRequestAttempt): Promise<string>;
  /** 回执无响应正文、认证头或凭证值；中断时可能只有已预留的尝试记录。 */
  afterRequest(id: string, receipt: EmbeddingRequestReceipt): void;
}

/** 固定错误类别供执行器区分整次停止与单任务失败，消息不含原始服务响应。 */
export class EmbeddingError extends Error {
  constructor(message: string, readonly category: "auth" | "http" | "protocol" | "network" | "timeout" | "cancelled" = "protocol",
    readonly httpStatus: number | null = null) { super(message); }
}
