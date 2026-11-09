/**
 * 契约 worker/缓存统一校验：来源必须落在本次输入，ID 重算，声明等级固定，引用不得跨服务/范围。
 * “工具正常退出”不能替代这些检查；JSON 类型断言没有任何运行时验证效果。
 */
import { contractId, contractSource } from "./contract-core";
import { parseContractJson, jsonProperty } from "./contract-json-source";
import type { ContractGraph, ContractInput, ContractSource } from "./contract-types";
import type { ProjectIndex } from "./types";
import { hasJavaMessages, validateCombinedJavaContracts, combinedMessageContractStatus } from "./contract-message";
import { hasJavaContracts, validateJavaHttp, combinedContractStatus } from "./contract-java";
const exact = (value: unknown, names: string): boolean => !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === names;
const strings = (raw: unknown, max: number, length = 2000): raw is string[] => Array.isArray(raw) && raw.length <= max && raw.every(value => typeof value === "string" && value.length <= length);
/**
 * 校验完整图及逐文件覆盖，不读取额外文件、不执行解析器或用户代码。
 * @param raw 未受信任的磁盘/进程 JSON。
 * @param input 主控从真实原生索引构造的唯一允许输入。
 * @returns 仅通过全部不变量的 ContractGraph。
 * @throws 篡改、伪造位置/范围、错误等级、缺覆盖或超预算时拒绝整份图。
 */
export function parseStoredContractGraph(raw: unknown, input: ContractInput, index?:ProjectIndex, verifySealedTool?: (tool: import("./semantic-types").SemanticToolIdentity) => boolean): ContractGraph {
  if (raw && typeof raw === "object" && (raw as ContractGraph).version === 3) {
    if (!index || !hasJavaMessages(input) || !exact(raw, "basisHash,coverage,http,kind,limitations,messages,operations,projectId,relations,schemas,services,status,version")) throw new Error("contract-v3-shape");
    const graph = raw as ContractGraph, { http, messages, ...base } = graph;
    const partial = !input.config.specs.length || input.services.some(row => !input.config.specs.some(spec => spec.serviceId === row.id)) || base.coverage.some(row => row.status !== "parsed") ||
      input.services.some(row => row.missingRoots.length || row.ambiguousFiles || row.unsupportedAdapters.length) || input.config.clients.length || input.config.channels.length;
    parseStoredContractGraph({ ...base, version: 1, status: partial ? "partial" : "complete" }, input);
    const checked = validateCombinedJavaContracts({ http, messages }, index, input, graph, verifySealedTool);
    if (graph.status !== combinedMessageContractStatus(graph, input, checked) || Buffer.byteLength(JSON.stringify(graph)) > input.config.maxOutputBytes) throw new Error("contract-message-status-or-budget");
    return graph;
  }
  if(raw&&typeof raw==="object"&&(raw as ContractGraph).version===2){
    if(!index||!hasJavaContracts(input)||!exact(raw,"basisHash,coverage,http,kind,limitations,operations,projectId,relations,schemas,services,status,version"))throw new Error("contract-v2-shape");
    const graph=raw as ContractGraph,{http,...base}=graph;
    const partial=!input.config.specs.length||input.services.some(row=>!input.config.specs.some(spec=>spec.serviceId===row.id))||base.coverage.some(row=>row.status!=="parsed")||
      input.services.some(row=>row.missingRoots.length||row.ambiguousFiles||row.unsupportedAdapters.length)||input.config.clients.length||input.config.channels.length;
    parseStoredContractGraph({...base,version:1,status:partial?"partial":"complete"},input);
    const checked=validateJavaHttp(http,index,input,graph,verifySealedTool);
    if(graph.status!==combinedContractStatus(graph,input,checked)||Buffer.byteLength(JSON.stringify(graph))>input.config.maxOutputBytes)throw new Error("contract-http-status-or-budget");
    return graph;
  }
  if (!exact(raw, "basisHash,coverage,kind,limitations,operations,projectId,relations,schemas,services,status,version"))
    throw new Error("contract-shape");
  const graph = raw as ContractGraph, config = input.config;
  if (graph.version !== 1 || graph.kind !== "contract-graph" || graph.projectId !== input.projectId || graph.basisHash !== input.basisHash || !["complete", "partial"].includes(graph.status) ||
    !Array.isArray(graph.operations) || graph.operations.length > config.maxOperations || !Array.isArray(graph.schemas) || graph.schemas.length > config.maxNodes ||
    !Array.isArray(graph.relations) || graph.relations.length > config.maxRelations || !Array.isArray(graph.coverage) || graph.coverage.length !== input.coverage.length ||
    JSON.stringify(graph.services) !== JSON.stringify(input.services) || !strings(graph.limitations, 100))
    throw new Error("contract-capacity-or-identity");
  const selected = new Map(input.files.map(item => [`${item.spec.serviceId}\0${item.source.id}`, item]));
  const jsonTrees = new Map<string, ReturnType<typeof parseContractJson>>();
  let verifiedJsonNodes = 0;
  const coverageByFile = new Map(graph.coverage.map(row => [`${row.serviceId}\0${row.fileId}`, row]));
  const source = (value: ContractSource, service: string) => {
    if (!exact(value, "contentHash,end,endColumn,endLine,fileId,pointer,provider,providerVersion,start,startColumn,startLine") || typeof value.pointer !== "string" || value.pointer.length > 32000)
      throw new Error("contract-source-shape");
    const item = selected.get(`${service}\0${value.fileId}`);
    if (!item || item.source.hash !== value.contentHash || value.end <= value.start)
      throw new Error("contract-source-not-selected");
    if (JSON.stringify(contractSource(item.source, value.start, value.end, value.pointer, item.spec.format)) !== JSON.stringify(value))
      throw new Error("contract-source-mismatch");
    if (item.spec.format === "openapi") {
      let tree = jsonTrees.get(item.source.id);
      if (!tree) {
        tree = parseContractJson(item.source.text, config.maxNodes, Math.min(128, config.maxSchemaDepth + 16), () => { if (++verifiedJsonNodes > config.maxNodes)
          throw new Error("contract-json-validation-budget"); });
        jsonTrees.set(item.source.id, tree);
      }
      const node = tree.byPointer.get(value.pointer);
      if (!node || node.start !== value.start || node.end !== value.end)
        throw new Error("contract-json-source-pointer");
    }
  };
  const ids = new Set<string>(), nodes = new Map<string, {
    serviceId: string;
    source: ContractSource;
  }>();
  for (const node of [...graph.schemas, ...graph.operations]) {
    if (ids.has(node.id))
      throw new Error("contract-id-duplicate");
    ids.add(node.id);
    source(node.source, node.serviceId);
    nodes.set(node.id, node);
    if (!strings(node.gaps, 100))
      throw new Error("contract-gaps");
    const coverage = coverageByFile.get(`${node.serviceId}\0${node.source.fileId}`);
    if (!coverage || coverage.status !== "parsed" && !node.gaps.includes("file-coverage-incomplete") || node.gaps.length && coverage.status === "parsed")
      throw new Error("contract-node-coverage");
  }
  for (const schema of graph.schemas) {
    if (!exact(schema, "attributes,gaps,id,kind,name,serviceId,source") || typeof schema.name !== "string" || schema.name.length > 4000 || !["json-schema", "proto-message", "proto-field", "proto-enum"].includes(schema.kind) ||
      schema.id !== contractId("schema", input.projectId, schema.serviceId, schema.source) || !schema.attributes || typeof schema.attributes !== "object" || Array.isArray(schema.attributes) || Object.keys(schema.attributes).length > 100)
      throw new Error("contract-schema");
    if (schema.source.provider === "native-openapi-json") {
      if (schema.kind !== "json-schema")
        throw new Error("contract-schema-provider");
      const ast = jsonTrees.get(schema.source.fileId)!.byPointer.get(schema.source.pointer)!;
      for (const [key, value] of Object.entries(schema.attributes)) {
        const actual = key === "booleanSchema" ? ast : jsonProperty(ast, key);
        const expected = actual?.kind === "array" ? actual.items!.map(item => item.scalar) : actual?.scalar;
        if (!actual || JSON.stringify(value) !== JSON.stringify(expected))
          throw new Error("contract-schema-not-in-source");
      }
    }
    else if (!schema.kind.startsWith("proto-"))
      throw new Error("contract-schema-provider");
    for (const value of Object.values(schema.attributes))
      for (const item of Array.isArray(value) ? value : [value])
        if (item !== null && typeof item !== "boolean" && typeof item !== "string" && typeof item !== "number" || typeof item === "number" && !Number.isFinite(item))
          throw new Error("contract-schema-value");
  }
  const schemaIds = new Set(graph.schemas.map(row => row.id));
  for (const op of graph.operations) {
    if (!exact(op, "bindings,direction,gaps,grade,id,protocol,schemaIds,serviceId,signature,source,stableId") || op.grade !== "declared" || op.direction !== "specification" || !["http", "rpc"].includes(op.protocol) ||
      op.id !== contractId("operation", input.projectId, op.serviceId, op.source) || !strings(op.schemaIds, config.maxNodes, 64) || new Set(op.schemaIds).size !== op.schemaIds.length ||
      op.schemaIds.some(id => !schemaIds.has(id) || nodes.get(id)!.serviceId !== op.serviceId))
      throw new Error("contract-operation");
    if (!Array.isArray(op.bindings) || op.bindings.length > config.maxReferences || op.protocol === "rpc" && op.bindings.length)
      throw new Error("contract-bindings");
    for (const binding of op.bindings) {
      if (!exact(binding, "location,mediaType,name,required,schemaId,source,status") || !["query", "path", "header", "cookie", "request-body", "response"].includes(binding.location) ||
        typeof binding.name !== "string" || binding.name.length > 4000 || binding.required !== null && typeof binding.required !== "boolean" ||
        [binding.status, binding.mediaType].some(value => value !== null && (typeof value !== "string" || value.length > 4000)) ||
        binding.schemaId !== null && (!op.schemaIds.includes(binding.schemaId) || !schemaIds.has(binding.schemaId)))
        throw new Error("contract-binding-shape");
      source(binding.source, op.serviceId);
      if (binding.source.fileId !== op.source.fileId || binding.location === "response" && (binding.status === null || binding.required !== null) || binding.location !== "response" && binding.status !== null)
        throw new Error("contract-binding-source");
    }
    const sig = op.signature;
    if (!exact(sig, "environment,method,name,path,requestStream,requestType,responseStream,responseType,version") ||
      [sig.environment, sig.method, sig.name, sig.path, sig.version].some(value => typeof value !== "string" || value.length > 4000) || sig.environment !== "specification" ||
      [sig.requestType, sig.responseType].some(value => value !== null && (typeof value !== "string" || value.length > 4000)) || typeof sig.requestStream !== "boolean" || typeof sig.responseStream !== "boolean")
      throw new Error("contract-signature");
    if (op.protocol === "http") {
      if (op.source.provider !== "native-openapi-json")
        throw new Error("contract-http-source");
      const parts = op.source.pointer.split("/");
      if (parts.length !== 4 || parts[1] !== "paths" || parts[3]!.toUpperCase() !== sig.method)
        throw new Error("contract-http-pointer");
      const route = parts[2]!.replaceAll("~1", "/").replaceAll("~0", "~");
      if (route.replace(/\{[^{}\/]+\}/g, "{}") !== sig.path)
        throw new Error("contract-http-path-source");
      const tree = jsonTrees.get(op.source.fileId)!, ast = tree.byPointer.get(op.source.pointer)!;
      const name = jsonProperty(ast, "operationId"), version = jsonProperty(jsonProperty(tree.root, "info"), "version");
      if (sig.name !== (name?.kind === "string" ? name.scalar : `${sig.method} ${route}`) || sig.version !== (version?.kind === "string" ? version.scalar : "unknown"))
        throw new Error("contract-http-name-source");
    }
    else if (op.source.provider !== "protobufjs" || sig.version !== "proto3" || sig.name !== `${sig.path}.${sig.method}` || op.source.pointer !== sig.name)
      throw new Error("contract-rpc-source");
    const stable = op.protocol === "http" ? [sig.method, sig.path, sig.environment, sig.version] : [sig.path, sig.method, "proto3"];
    if (op.stableId !== contractId(op.protocol, input.projectId, op.serviceId, stable) || op.protocol === "http" && (!["GET", "PUT", "POST", "DELETE", "OPTIONS", "HEAD", "PATCH", "TRACE"].includes(sig.method) || !sig.path.startsWith("/")))
      throw new Error("contract-stable-identity");
  }
  const relations = new Set<string>();
  for (const edge of graph.relations) {
    const from = nodes.get(edge.from), to = nodes.get(edge.to);
    if (!exact(edge, "from,grade,id,kind,source,target,to") || edge.grade !== "declared" || !["schema-reference", "schema-child", "rpc-request", "rpc-response", "field-type"].includes(edge.kind) ||
      !from || !to || from.serviceId !== to.serviceId || !schemaIds.has(edge.to) || relations.has(edge.id))
      throw new Error("contract-relation");
    source(edge.source, from.serviceId);
    source(edge.target, to.serviceId);
    if (JSON.stringify(edge.target) !== JSON.stringify(to.source))
      throw new Error("contract-relation-target");
    if (edge.source.fileId !== from.source.fileId || edge.source.start < from.source.start || edge.source.end > from.source.end)
      throw new Error("contract-relation-origin");
    const { id, ...body } = edge;
    if (id !== contractId("relation", input.projectId, from.serviceId, body))
      throw new Error("contract-relation-id");
    relations.add(id);
  }
  graph.coverage.forEach((row, i) => {
    const original = input.coverage[i]!;
    if (!exact(row, "contentHash,fileId,format,reasons,serviceId,status") || row.fileId !== original.fileId || row.serviceId !== original.serviceId || row.contentHash !== original.contentHash || row.format !== original.format ||
      !strings(row.reasons, 100) || !row.status || (!selected.has(`${row.serviceId}\0${row.fileId}`) ? JSON.stringify(row) !== JSON.stringify(original) : !["parsed", "partial", "parse-error", "budget-excluded", "failed", "timeout"].includes(row.status)))
      throw new Error("contract-coverage");
    if (row.status === "parsed" && row.reasons.length || row.status !== "parsed" && !row.reasons.length)
      throw new Error("contract-coverage-reasons");
    if (["parse-error", "missing", "truncated", "service-ambiguous", "outside-service", "failed", "timeout"].includes(row.status) && [...graph.operations, ...graph.schemas].some(node => node.serviceId === row.serviceId && node.source.fileId === row.fileId))
      throw new Error("contract-unparsed-node");
  });
  const partial = !config.specs.length || graph.services.some(row => !config.specs.some(spec => spec.serviceId === row.id)) || graph.coverage.some(row => row.status !== "parsed") || graph.services.some(row => row.missingRoots.length || row.ambiguousFiles || row.unsupportedAdapters.length) || config.clients.length || config.channels.length;
  if (graph.status !== (partial ? "partial" : "complete"))
    throw new Error("contract-completion");
  // 摘要函数调用也明确限制序列化容量，避免缓存绕过 worker 的输出预算。
  if (Buffer.byteLength(JSON.stringify(graph)) > config.maxOutputBytes)
    throw new Error("contract-output-budget");
  return graph;
}
