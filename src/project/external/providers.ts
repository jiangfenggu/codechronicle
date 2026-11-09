import { TencentKnowledgeProvider } from "./tencent";
import { KnowledgeServiceError } from "./http";
import type { KnowledgeProviderFactory } from "./types";

export const createKnowledgeProvider: KnowledgeProviderFactory = (config) => {
  if (!config.enabled) throw new KnowledgeServiceError("disabled", "禁用的外部服务不能初始化客户端");
  return new TencentKnowledgeProvider(config);
};
