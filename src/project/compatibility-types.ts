/**
 * 存储兼容 DTO。程序版本用于发行，格式 epoch 用于数据读写，不能用测试通过数代替兼容声明。
 * unknown 版本保持不可写；允许读取也不代表允许迁移或覆盖。
 */
export interface StorageCompatibilityMarker {
  version: 1;
  kind: "project-storage-compatibility";
  projectId: string;
  schemaEpoch: number;
  minReaderEpoch: number;
  minWriterEpoch: number;
  /** 固定格式名到实际版本的映射；未知格式不能通过省略解析器而获得写权限。 */
  formats: Record<string, number>;
}

/** 按家族分别描述；这些数组由应用代码固定，不从项目配置加载执行插件。 */
export interface StorageFormatSupport {
  family: string;
  authority: "authoritative" | "derived" | "operational";
  read: readonly number[];
  write: readonly number[];
}

export interface StorageCompatibility {
  version: 1;
  supportedEpoch: number;
  marker: "absent" | "present" | "invalid";
  markerHash: string | null;
  projectId: string | null;
  readable: boolean;
  writable: boolean;
  reasons: string[];
  matrix: readonly StorageFormatSupport[];
}
