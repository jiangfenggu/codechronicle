/**
 * 紧凑化将“生成候选”和“安装候选”分开。类型只描述内部协议，不代表已经获得操作许可。
 * Java对照：两个固定action的record联合；路径由主控按operationId构造，worker不接收SQL。
 */
import type { VectorDatabaseSnapshot } from "./storage-maintenance-types";
import type { describeVectorData } from "./vector-database";
export type CompactData = ReturnType<typeof describeVectorData>;

/** 字节身份用于文件替换前后核验，逻辑摘要用于确认VACUUM没有改变向量/归属。 */
export interface CompactFileIdentity {
    bytes: number;
    sha256: string;
    device: string;
    inode: string;
    mtimeNs: string;
    nlink: number;
}

export interface CompactCandidate {
    version: 1;
    kind: "sqlite-compaction-candidate";
    projectId: string;
    operationId: string;
    path: string;
    identity: CompactFileIdentity;
    userVersion: 1 | 2;
    data: CompactData;
    before: VectorDatabaseSnapshot;
    /** 只报告文件长度差；原库保留时不能声称实际释放了磁盘空间。 */
    logicalFileReduction: number;
    physicalFreedBytes: null;
}

export interface CompactWorkerInput {
    version: 1;
    action: "candidate" | "prepare-install";
    output: string;
    projectId: string;
    operationId: string;
    maxBytes: number;
    minFreeBytes: number;
    expected: VectorDatabaseSnapshot;
}

/** checkpoint后的物理快照仍具有原逻辑数据，安装只接受此明确关闭sidecar后的状态。 */
export interface CompactInstallReady {
    version: 1;
    kind: "sqlite-compaction-install-ready";
    projectId: string;
    operationId: string;
    snapshot: VectorDatabaseSnapshot;
}
