/**
 * 固定契约解析进程入口。只读 stdin 的受限规格文本，不接受 URL、磁盘加载器、插件或命令。
 * worker 独立运行让同步语法解析可以被父进程超时/取消；其结果仍需主控校验才能发布。
 */
import { parseContractConfig } from "./contract-config";
import { ContractCollector } from "./contract-core";
import { parseOpenApiContracts } from "./contract-providers/openapi";
import { parseProtoContracts } from "./contract-providers/proto";
import type { ContractInput } from "./contract-types";
/**
 * 纯输入→声明图；公开 API 不通过这里接受任意配置文件路径。
 * @param input 主控已按范围和预算封存的规格文本。
 * @returns 带 declared 等级、来源与逐文件覆盖的图，不能直接当成权威知识。
 * @throws 全局预算/配置无效时拒绝；普通文件解析失败保留在 coverage 内。
 */
export function parseContractInput(input: ContractInput) {
  const config = parseContractConfig(input.config);
  if (!config?.enabled)
    throw new Error("contracts-disabled");
  const collector = new ContractCollector(input);
  parseOpenApiContracts(collector);
  parseProtoContracts(collector);
  return collector.finish();
}
async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const raw of process.stdin) {
    const bytes = Buffer.from(raw);
    size += bytes.length;
    if (size > 256000000)
      throw new Error("input-budget");
    chunks.push(bytes);
  }
  const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as ContractInput;
  if (!input || Object.keys(input).sort().join(",") !== "basisHash,config,coverage,files,projectId,services" || !Array.isArray(input.files))
    throw new Error("input-shape");
  const config = parseContractConfig(input.config)!;
  if (input.files.length > config.maxFiles || input.files.reduce((sum, item) => sum + Buffer.byteLength(item.source.text), 0) > config.maxInputBytes)
    throw new Error("input-budget");
  const result = parseContractInput(input), text = JSON.stringify(result);
  if (Buffer.byteLength(text) > config.maxOutputBytes)
    throw new Error("output-budget");
  process.stdout.write(text + "\n");
}
if (require.main === module)
  main().catch(() => { process.stderr.write("契约解析未完成：输入、语法或预算未通过；不回显规格正文。\n"); process.exitCode = 2; });
