/**
 * 本地工作台的配置与只读查询 DTO。会话是本地令牌持有者，不代表团队用户身份。
 * Java 对照：interface 是编译期约束，配置/请求仍须通过各自的 unknown 校验器。
 */
export interface WebConfig {
    enabled: boolean;
    /** 显式开放任务提交/取消；默认 false，动作仍必须属于 server.allowedActions。 */
    allowTasks:boolean;
    /** 独立开放精确 K/X 人审，默认 false；任务开关不扩大审核权限。 */
    allowReview: boolean;
    /** 独立开放 D 记忆整理应用/展示恢复；不授予 E3 隔离、清除或配置写入。 */
    allowApply: boolean;
    /** 仅候选导入/展示恢复，默认false；旧allowApply和allowTasks不扩大此权限。 */
    allowCandidateImport?: boolean;
    /** 仅Web维护生成实际发送请求，默认false；不替代allowTasks或原生生成开关。 */
    allowGeneration?: boolean;
    /** 空闲有效期，毫秒；每次成功认证滑动，默认 30 分钟。 */
    sessionIdleMs: number;
    /** 从登录起的绝对有效期，毫秒；默认 8 小时，不受滑动续期影响。 */
    sessionMaxMs: number;
    /** 同实例最多 8 个活动会话；不是 8 个团队用户。 */
    maxSessions: number;
    /** 整个 JSON 回复的 UTF-8 字节预算，包含元数据、游标和 JSON 转义，默认 2MB。 */
    maxQueryBytes: number;
    /** 单页节点/边上限；被省略的边必须在返回中计数。 */
    maxGraphNodes: number;
    maxGraphEdges: number;
    /** 原生材料读取及原生预览保守预留的总预算，默认 256MB；不作为性能统计。 */
    maxReadBytes: number;
}
/** 前端构建的相对文件摘要，字节单位为 UTF-8 / 原始产物字节。 */
export interface WebBuildFile { path: string; bytes: number; sha256: string }
/** 显式构建生成，运行时与发行核对；无时间字段，便于相同输入的确定性比对。 */
export interface WebBuildManifest { version: 1; kind: "web-build"; inputs: WebBuildFile[]; files: WebBuildFile[] }
export interface QueryEnvelope<T = unknown> {
    version: 1;
    snapshotId: string;
    generatedAt: string | null;
    freshness: "current" | "stale" | "not-built";
    /** 不把分页遗漏、解析覆盖和当前性合成一个“全部完成”布尔值。 */
    coverage: {
        indexedFiles: number;
        sourceOmissions: number;
        total: number;
        returned: number;
        omitted: number;
    };
    nextCursor: string | null;
    data: T;
}
export interface QueryGraphNode {
    id: string;
    language: string;
    name: string;
    kind: string;
    fileId: string;
    contentHash: string;
    startLine: number;
    endLine: number;
}
export interface QueryGraphEdge {
    id: string;
    from: string;
    to: string;
    kind: string;
    resolution: string;
    /** 目标声明来源，不把目标行号误称为调用位置。 */
    target: { fileId: string; contentHash: string; startLine: number; endLine: number };
    assumptions: string[];
    source: {
        fileId: string;
        contentHash: string;
        startLine: number;
        endLine: number;
    };
}
/** 本次响应结束后丢弃；不是可由 HTTP 客户端指定 root/path 的文件访问协议。 */
export interface QueryFileBinding {
    relative: string;
    sha256: string | null;
    bytes: number;
}
export interface QueryDirectoryBinding {
    relative: string;
    entries: string[];
    kind?:"file"|"directory";
}
/** 内部测试时钟，不从配置或请求接受可执行函数。 */
export interface WebSessionHooks {
    now?: () => number;
    /** 仅用于本地协议测试的响应前同步点；HTTP/配置均不接受回调。 */
    beforeQueryVerify?: () => void | Promise<void>;
}
export interface WebSessionView {
    csrfToken: string;
    actor: "local-operator";
    expiresAt: number;
    absoluteExpiresAt: number;
}
