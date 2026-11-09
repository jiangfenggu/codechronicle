/**
 * OpenAPI 3.0/3.1 JSON 声明解析。只处理传入的明确规格文本，所有 $ref 在同服务显式输入中解析。
 * 复杂 schema 保留 unknown 缺口；规格存在不代表调用存在、接口可达或双方兼容。
 */
import * as path from "node:path";
import { relativePath } from "../paths";
import { ContractCollector, contractId, contractSource, contractParseFailure } from "../contract-core";
import { parseContractJson, jsonProperty } from "../contract-json-source";
import type { ContractInput, ContractJsonNode, ContractOperation, ContractSchema, ContractSource } from "../contract-types";
type Document = {
  entry: ContractInput["files"][number];
  parsed: ReturnType<typeof parseContractJson>;
  version: string;
};
const string = (node: ContractJsonNode | undefined): string | null => node?.kind === "string" ? node.scalar as string : null;
const methods = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
/**
 * 解析选定 OpenAPI 文件和 schema 片段，链接预算共享，循环引用按图保存而不递归无限展开。
 * @param collector 已绑定服务、输入来源和预算的整次收集器。
 * @returns 无返回值，向 collector 追加已核验位置的声明/引用/缺口。
 */
export function parseOpenApiContracts(collector: ContractCollector): void {
  const docs: Document[] = [], schemas = new Map<string, ContractSchema>();
  const pending: {
    from: ContractSchema;
    value: string;
    source: ContractSource;
    doc: Document;
  }[] = [];
  for (const entry of collector.input.files.filter(item => item.spec.format === "openapi")) {
    const row = collector.graph.coverage.find(item => item.serviceId === entry.spec.serviceId && item.fileId === entry.source.id)!;
    try {
      const parsed = parseContractJson(entry.source.text, collector.input.config.maxNodes, Math.min(128, collector.input.config.maxSchemaDepth + 16), () => {
        if (++collector.parsedNodes > collector.input.config.maxNodes)
          throw new Error("json-budget");
      });
      const version = entry.spec.role === "definition" ? "json-schema" : string(jsonProperty(parsed.root, "openapi"));
      if (entry.spec.role === "api" && (!version || !/^3\.(0|1)\.\d+$/.test(version)))
        throw new Error("openapi-version-unsupported");
      if (parsed.root.kind !== "object" && entry.spec.role !== "definition")
        throw new Error("openapi-root-object-required");
      docs.push({ entry, parsed, version: version! });
    }
    catch (error) {
      contractParseFailure(row, error);
    }
  }
  const key = (doc: Document, node: ContractJsonNode) => `${doc.entry.spec.serviceId}\0${doc.entry.source.id}\0${node.pointer}`;
  const source = (doc: Document, node: ContractJsonNode) => contractSource(doc.entry.source, node.start, node.end, node.pointer, "openapi");
  const gap = (doc: Document, reason: string) => collector.gap(doc.entry.spec.serviceId, doc.entry.source.id, reason);
  const schema = (doc: Document, node: ContractJsonNode, name: string, depth = 0): ContractSchema | null => {
    collector.check();
    const prior = schemas.get(key(doc, node));
    if (prior)
      return prior;
    if (depth > collector.input.config.maxSchemaDepth) {
      gap(doc, "schema-depth-excluded");
      return null;
    }
    const gaps: string[] = [], attributes: ContractSchema["attributes"] = Object.create(null) as ContractSchema["attributes"];
    const anchor = source(doc, node), serviceId = doc.entry.spec.serviceId;
    if (node.kind === "boolean") {
      attributes.booleanSchema = node.scalar!;
      if (doc.version.startsWith("3.0"))
        gaps.push("boolean-schema-not-openapi30");
    }
    else if (node.kind !== "object") {
      gap(doc, "schema-object-required");
      return null;
    }
    const supported = new Set(["type", "required", "enum", "nullable", "properties", "items", "additionalProperties", "$ref", "$defs", "definitions", "title", "description", "format", "default", "example", "examples", "deprecated", "readOnly", "writeOnly"]);
    if (node.properties)
      for (const [field, property] of node.properties) {
        const value = property.value;
        if (field.startsWith("x-"))
          continue;
        if (!supported.has(field)) {
          gaps.push(`schema-unsupported:${field.slice(0, 80)}`);
          continue;
        }
        if (["type", "required", "enum"].includes(field) && value.kind === "array") {
          const elements = value.items!;
          if (elements.some(item => item.kind === "object" || item.kind === "array")) {
            gaps.push(`schema-invalid:${field}`);
            continue;
          }
          attributes[field] = elements.map(item => item.scalar!);
          if (field === "type" && (elements.some(item => item.kind !== "string" || !["object", "array", "string", "integer", "number", "boolean", "null"].includes(String(item.scalar))) || new Set(elements.map(item => item.scalar)).size !== elements.length))
            gaps.push("schema-invalid:type");
          if (field === "enum" && !elements.length)
            gaps.push("schema-invalid:enum");
          if (field === "type" && doc.version.startsWith("3.0"))
            gaps.push("type-array-not-openapi30");
          if (field === "required" && (elements.some(item => item.kind !== "string") || new Set(elements.map(item => item.scalar)).size !== elements.length))
            gaps.push("schema-invalid:required");
        }
        else if (["type", "nullable", "format", "readOnly", "writeOnly", "deprecated"].includes(field)) {
          if (value.kind === "object" || value.kind === "array") {
            gaps.push(`schema-invalid:${field}`);
            continue;
          }
          attributes[field] = value.scalar!;
          if (field === "type" && (value.kind !== "string" || !["object", "array", "string", "integer", "number", "boolean", "null"].includes(String(value.scalar))))
            gaps.push("schema-invalid:type");
          if (field === "type" && value.scalar === "null" && doc.version.startsWith("3.0"))
            gaps.push("type-null-not-openapi30");
          if (field !== "type" && field !== "format" && value.kind !== "boolean")
            gaps.push(`schema-invalid:${field}`);
          if (field === "nullable" && doc.version.startsWith("3.1"))
            gaps.push("nullable-not-openapi31");
        }
      }
    for (const field of ["required", "enum"]) {
      const nodeValue = jsonProperty(node, field);
      if (nodeValue && nodeValue.kind !== "array")
        gaps.push(`schema-invalid:${field}`);
    }
    const value: ContractSchema = { id: contractId("schema", collector.input.projectId, serviceId, anchor), serviceId, name, kind: "json-schema", attributes, source: anchor, gaps: [...new Set(gaps)] };
    if (!collector.addSchema(value))
      return null;
    schemas.set(key(doc, node), value);
    const reference = jsonProperty(node, "$ref");
    if (reference) {
      const target = string(reference);
      if (target === null) {
        gap(doc, "ref-string-required");
      }
      else
        pending.push({ from: value, value: target, source: source(doc, reference), doc });
    }
    // OpenAPI 3.0 Reference Object 的结构兄弟字段不参与语义；不能把它们合并成 allOf。
    if (reference && doc.version.startsWith("3.0")) {
      if ([...(node.properties?.keys() ?? [])].some(key => key !== "$ref"))
        gap(doc, "openapi30-ref-siblings-ignored");
      value.attributes = {};
      return value;
    }
    for (const field of ["properties", "$defs", "definitions"]) {
      const children = jsonProperty(node, field);
      if (children) {
        if (children.kind !== "object") {
          gap(doc, `schema-invalid:${field}`);
          continue;
        }
        for (const [childName, item] of children.properties!) {
          const child = schema(doc, item.value, childName, depth + 1);
          if (child)
            collector.relation("schema-child", value, child);
        }
      }
    }
    for (const field of ["items", "additionalProperties"]) {
      const childNode = jsonProperty(node, field);
      if (childNode) {
        if (field === "additionalProperties" && childNode.kind === "boolean") {
          attributes.additionalProperties = childNode.scalar!;
          continue;
        }
        const child = schema(doc, childNode, field, depth + 1);
        if (child)
          collector.relation("schema-child", value, child);
      }
    }
    return value;
  };
  for (const doc of docs) {
    const root = doc.parsed.root;
    if (doc.entry.spec.role === "definition") {
      schema(doc, root, "definition");
      continue;
    }
    const components = jsonProperty(jsonProperty(root, "components"), "schemas");
    if (components && components.kind !== "object")
      gap(doc, "components-schemas-invalid");
    if (components?.kind === "object")
      for (const [name, item] of components.properties!)
        schema(doc, item.value, name);
    const info = jsonProperty(root, "info"), version = string(jsonProperty(info, "version")) ?? "unknown";
    if (!info || string(jsonProperty(info, "title")) === null || version === "unknown")
      gap(doc, "openapi-info-incomplete");
    const paths = jsonProperty(root, "paths");
    if (paths?.kind !== "object") {
      gap(doc, "openapi-paths-missing-or-invalid");
      continue;
    }
    if (jsonProperty(root, "webhooks"))
      gap(doc, "webhooks-not-covered");
    for (const [route, item] of paths.properties!) {
      if (route.startsWith("x-"))
        continue;
      if (!route.startsWith("/") || item.value.kind !== "object") {
        gap(doc, "http-path-invalid");
        continue;
      }
      const pathItem = item.value;
      if (jsonProperty(pathItem, "$ref")) {
        gap(doc, "path-item-ref-not-covered");
        continue;
      }
      for (const [verb, property] of pathItem.properties!) {
        if (!methods.has(verb)) {
          if (!["summary", "description", "servers", "parameters"].includes(verb) && !verb.startsWith("x-"))
            gap(doc, "path-item-member-not-covered");
          continue;
        }
        const operation = property.value;
        if (operation.kind !== "object") {
          gap(doc, "operation-object-required");
          continue;
        }
        const anchor = source(doc, operation), serviceId = doc.entry.spec.serviceId;
        const signature = { name: string(jsonProperty(operation, "operationId")) ?? `${verb.toUpperCase()} ${route}`, method: verb.toUpperCase(), path: route.replace(/\{[^{}\/]+\}/g, "{}"), environment: "specification", version,
          requestType: null, responseType: null, requestStream: false, responseStream: false };
        const op: ContractOperation = { id: contractId("operation", collector.input.projectId, serviceId, anchor), stableId: contractId("http", collector.input.projectId, serviceId, [signature.method, signature.path, signature.environment, version]),
          serviceId, grade: "declared", direction: "specification", protocol: "http", signature, source: anchor, schemaIds: [], bindings: [], gaps: [] };
        const servers = jsonProperty(operation, "servers") ?? jsonProperty(pathItem, "servers") ?? jsonProperty(root, "servers");
        if (servers) {
          op.gaps.push("server-base-environment-not-bound");
        }
        if (/[{}]/.test(route.replace(/\{[^{}\/]+\}/g, "")) || /[?*]/.test(route))
          op.gaps.push("path-template-not-covered");
        if (jsonProperty(operation, "callbacks"))
          op.gaps.push("callbacks-not-covered");
        if (!collector.addOperation(op))
          continue;
        const attach = (node: ContractJsonNode | undefined, name: string): string | null => {
          if (node) {
            const result = schema(doc, node, name);
            if (result && !op.schemaIds.includes(result.id))
              op.schemaIds.push(result.id);
            return result?.id ?? null;
          }
          return null;
        };
        const binding = (owner: ContractJsonNode, base: Omit<ContractOperation["bindings"][number], "source" | "schemaId">, schemaNode?: ContractJsonNode) => {
          if (!collector.reference(serviceId, doc.entry.source.id))
            return;
          if (op.bindings.length >= collector.input.config.maxReferences) {
            gap(doc, "binding-budget-excluded");
            return;
          }
          op.bindings.push({ ...base, schemaId: attach(schemaNode, `${base.location}:${base.name}:${base.status ?? ""}:${base.mediaType ?? ""}`), source: source(doc, owner) });
        };
        const content = (node: ContractJsonNode | undefined, base: Omit<ContractOperation["bindings"][number], "source" | "schemaId" | "mediaType">) => {
          if (!node)
            return;
          if (node.kind !== "object") {
            gap(doc, "content-object-required");
            return;
          }
          for (const [media, item] of node.properties!) {
            if (!/^[^\s/]+\/[^\s/]+/.test(media) || item.value.kind !== "object") {
              gap(doc, "content-media-invalid");
              continue;
            }
            binding(item.value, { ...base, mediaType: media }, jsonProperty(item.value, "schema"));
          }
        };
        for (const params of [jsonProperty(pathItem, "parameters"), jsonProperty(operation, "parameters")])
          if (params) {
            if (params.kind !== "array") {
              gap(doc, "parameters-array-required");
              continue;
            }
            for (const param of params.items!) {
              if (jsonProperty(param, "$ref")) {
                gap(doc, "parameter-ref-not-covered");
                continue;
              }
              const name = string(jsonProperty(param, "name")), location = string(jsonProperty(param, "in"));
              if (!name || !location || !["query", "path", "header", "cookie"].includes(location)) {
                gap(doc, "parameter-identity-invalid");
                continue;
              }
              if (location === "path" && jsonProperty(param, "required")?.scalar !== true)
                gap(doc, "path-parameter-required-missing");
              if (jsonProperty(param, "schema") && jsonProperty(param, "content"))
                gap(doc, "parameter-schema-and-content-conflict");
              const requiredNode = jsonProperty(param, "required");
              const base = { location: location as "query" | "path" | "header" | "cookie", name, required: requiredNode ? requiredNode.kind === "boolean" ? requiredNode.scalar as boolean : null : false, status: null };
              if (requiredNode && requiredNode.kind !== "boolean")
                gap(doc, "parameter-required-invalid");
              if (jsonProperty(param, "content"))
                content(jsonProperty(param, "content"), base);
              else
                binding(param, { ...base, mediaType: null }, jsonProperty(param, "schema"));
            }
          }
        const body = jsonProperty(operation, "requestBody");
        if (body) {
          if (body.kind !== "object") {
            gap(doc, "request-body-invalid");
          }
          if (jsonProperty(body, "required") && jsonProperty(body, "required")!.kind !== "boolean")
            gap(doc, "request-body-required-invalid");
          if (jsonProperty(body, "$ref"))
            gap(doc, "request-body-ref-not-covered");
          else
            content(jsonProperty(body, "content"), { location: "request-body", name: "body", required: jsonProperty(body, "required") ? jsonProperty(body, "required")!.kind === "boolean" ? jsonProperty(body, "required")!.scalar as boolean : null : false, status: null });
        }
        const responses = jsonProperty(operation, "responses");
        if (responses?.kind !== "object" || !responses.properties!.size)
          gap(doc, "responses-missing-or-invalid");
        else
          for (const [status, response] of responses.properties!) {
            if (!/^(?:[1-5][0-9]{2}|[1-5]XX|default)$/.test(status)) {
              gap(doc, "response-status-invalid");
              continue;
            }
            if (response.value.kind !== "object") {
              gap(doc, "response-object-required");
              continue;
            }
            if (jsonProperty(response.value, "$ref"))
              gap(doc, "response-ref-not-covered");
            else if (jsonProperty(response.value, "content"))
              content(jsonProperty(response.value, "content"), { location: "response", name: "response", required: null, status });
            else
              binding(response.value, { location: "response", name: "response", required: null, status, mediaType: null });
          }
      }
    }
  }
  // 延迟链接支持前向/跨文件和循环引用，新增被引用节点仍受整次节点预算限制。
  for (let i = 0; i < pending.length; i++) {
    const item = pending[i]!, doc = item.doc;
    if (!collector.reference(item.from.serviceId, item.source.fileId))
      break;
    try {
      // JSON Schema $id 可改变后代 ref 的基准 URI。首版不解释该作用域，不能猜成文件相对路径。
      const hasScopedId = [...doc.parsed.byPointer.entries()].some(([pointer]) => pointer.endsWith("/$id") &&
        (item.source.pointer === pointer.slice(0, -4) || item.source.pointer.startsWith(pointer.slice(0, -3))));
      if (hasScopedId)
        throw new Error("ref-base-id-unsupported");
      if (/^[a-z][a-z0-9+.-]*:|^\/\/|\\/i.test(item.value))
        throw new Error("remote-or-unsafe-ref");
      const [rawFile, rawFragment, ...extra] = item.value.split("#");
      if (extra.length)
        throw new Error("invalid-ref");
      const file = rawFile ? decodeURIComponent(rawFile) : "", fragment = rawFragment === undefined ? "" : decodeURIComponent(rawFragment);
      if (file.includes("?") || file.startsWith("/") || /[\\:\x00-\x1f]/.test(file))
        throw new Error("unsafe-ref-path");
      const targetId = file ? path.posix.normalize(path.posix.join(path.posix.dirname(doc.entry.source.id), file)) : doc.entry.source.id;
      relativePath(targetId);
      if (targetId.split("/")[0] !== doc.entry.source.repo)
        throw new Error("cross-repository-ref");
      if (fragment !== "" && !fragment.startsWith("/") || /~(?![01])/g.test(fragment))
        throw new Error("json-pointer-invalid");
      const targetDoc = docs.find(other => other.entry.spec.serviceId === item.from.serviceId && other.entry.source.id === targetId);
      if (!targetDoc)
        throw new Error("ref-target-not-selected");
      const node = targetDoc.parsed.byPointer.get(fragment);
      if (!node)
        throw new Error("ref-target-missing");
      const target = schema(targetDoc, node, fragment.split("/").at(-1) ?? "root");
      if (target)
        collector.relation("schema-reference", item.from, target, item.source);
    }
    catch (error) {
      gap(doc, error instanceof Error && /^[a-z-]+$/.test(error.message) ? error.message : "ref-unresolved");
    }
  }
}
