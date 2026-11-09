/** 契约输入绑定：只使用已有索引的显式规格，服务根只缩小范围，缺失/重叠/截断均留覆盖记录。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { hash, relativePath } from "./paths";
import { projectIdentity } from "./identity";
import { parseContractConfig } from "./contract-config";
import { readCacheFile } from "./cache-storage";
import { CONTRACT_VERSION } from "./contract-core";
import { javaHelperSources } from "./semantic-tools";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { ContractInput, ContractCoverage, ContractConfig } from "./contract-types";
const MODULES = ["contract-core", "contract-config", "contract-types", "contract-input", "contract-json-source", "contract-worker", "contract-validation", "contract-store", "contract-service", "contract-providers/openapi", "contract-providers/proto", "semantic-source", "contract-java-types", "contract-java-facts", "contract-java-match", "contract-java", "contract-java-expression", "contract-java-validation-common", "contract-channel-config", "contract-message-types", "contract-message-facts", "contract-message-match", "contract-message"];
/** 绑定实际安装的固定库和助手代码；包同名版本被改字节也不能沿用旧结果。 */
export function contractProtocolHash(): string {
  const extension = path.extname(__filename), files: {
    path: string;
    hash: string;
  }[] = [];
  for (const file of MODULES)
    files.push({ path: `application/${file}`, hash: readCacheFile(__dirname, file + extension, 2000000).hash });
  for (const pkg of ["protobufjs", "long"]) {
    const root = pkg === "long" ? path.resolve(path.dirname(require.resolve("long")), "..") : path.dirname(require.resolve("protobufjs/package.json"));
    const entry = path.join(root, "package.json"), manifest = JSON.parse(fs.readFileSync(entry, "utf8")) as {
      version: string;
    };
    if (pkg === "protobufjs" && manifest.version !== "8.8.1")
      throw new Error("Proto 解析器安装版本与固定协议不符");
    const pending = [""];
    let count = 0, total = 0;
    while (pending.length) {
      const dir = pending.pop()!;
      for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
        if (++count > 3000)
          throw new Error("契约依赖文件预算超限");
        const relative = dir ? `${dir}/${item.name}` : item.name;
        if (item.isSymbolicLink())
          throw new Error("契约依赖不接受链接");
        if (item.isDirectory()) {
          if (!["node_modules", "tests", "scripts", "dist", "bench", "docs", "cli"].includes(item.name))
            pending.push(relative);
        }
        else if (item.isFile() && (/\.js$/.test(item.name) || item.name === "package.json" || item.name === "LICENSE")) {
          const body = readCacheFile(root, relative, 16000000 - total);
          total += body.bytes.length;
          files.push({ path: `${pkg}/${relative}`, hash: body.hash });
        }
      }
    }
  }
  return hash(JSON.stringify([CONTRACT_VERSION, process.version, javaHelperSources().hash, files.sort((a, b) => a.path < b.path ? -1 : 1)]));
}
/**
 * 创建整个构建和缓存读取共用的输入；不读规格外文件，不初始化索引。
 * @param index 已保存的原生索引，主控负责核对磁盘当前性。
 * @param cfg 服务范围、明确规格清单和有限预算。
 * @returns files 是实际选中输入，coverage 始终包含每条已配置规格。
 * @throws 索引内部摘要/身份矛盾或配置无效时拒绝，不用缓存掩盖错误。
 */
export function contractInput(index: ProjectIndex, cfg: ProjectConfig): ContractInput {
  const config = parseContractConfig(cfg.contracts);
  if (!config)
    throw new Error("未配置 contracts");
  const projectId = projectIdentity(cfg);
  if (!index.projectId || index.projectId !== projectId)
    throw new Error("契约需要当前原生项目身份索引");
  const byId = new Map(index.files.map(file => [file.id, file]));
  if (byId.size !== index.files.length)
    throw new Error("契约索引文件重复");
  for (const file of index.files) {
    relativePath(file.id);
    relativePath(file.path);
    if (file.id !== `${file.repo}/${file.path}` || hash(file.text) !== file.hash ||
      Buffer.byteLength(file.text) !== file.bytes || !index.repositories.some(repo => repo.id === file.repo))
      throw new Error("契约索引文本或身份无效");
  }
  const { files, coverage, services } = selectContractInputs(index, config);
  const basisHash = hash(JSON.stringify([contractProtocolHash(), projectId, config, index.repositories.map(repo => [repo.id, repo.head]),
    index.files.map(file => [file.id, file.hash, file.truncated]), index.omissions, coverage, services]));
  return { projectId, basisHash, config, files, coverage, services };
}

/** 仅从已校验索引元数据选择来源；不读项目身份或运行工具，封存读取与live构建共用。 */
export function selectContractInputs(index: Pick<ProjectIndex, "files" | "omissions">, config: ContractConfig) {
  const byId = new Map(index.files.map(file => [file.id, file]));
  const includes = (root: string, fileId: string) => fileId === root || fileId.startsWith(root + "/");
  const owners = (fileId: string) => config.services.filter(service => service.roots.some(root => includes(root, fileId)));
  const services = config.services.map(service => {
    const files = index.files.filter(file => service.roots.some(root => includes(root, file.id)));
    return { id: service.id, indexedFiles: files.length, ambiguousFiles: files.filter(file => owners(file.id).length > 1).length,
      missingRoots: service.roots.filter(root => !index.files.some(file => includes(root, file.id))), unsupportedAdapters: service.adapters.filter(adapter=>!["spring-web","openfeign"].includes(adapter)) };
  });
  const files: ContractInput["files"] = [], coverage: ContractCoverage[] = [];
  let bytes = 0;
  for (const spec of config.specs) {
    const source = byId.get(spec.fileId), owned = owners(spec.fileId);
    const row: ContractCoverage = { fileId: spec.fileId, serviceId: spec.serviceId, format: spec.format, contentHash: source?.hash ?? null, status: "parsed", reasons: [] };
    coverage.push(row);
    if (!source) {
      row.status = "missing";
      row.reasons.push("spec-not-in-index");
      continue;
    }
    if (owned.length > 1) {
      row.status = "service-ambiguous";
      row.reasons.push("overlapping-service-roots");
      continue;
    }
    if (owned[0]?.id !== spec.serviceId) {
      row.status = "outside-service";
      row.reasons.push("spec-outside-declared-service");
      continue;
    }
    if (source.truncated) {
      row.status = "truncated";
      row.reasons.push("indexed-spec-truncated");
      continue;
    }
    if (files.length >= config.maxFiles || bytes + source.bytes > config.maxInputBytes) {
      row.status = "budget-excluded";
      row.reasons.push("spec-input-budget");
      continue;
    }
    bytes += source.bytes;
    files.push({ spec, source });
  }
  return { files, coverage, services };
}
