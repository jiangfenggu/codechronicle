/**
 * Proto3 规格提供器：锁版 protobufjs 负责语法与声明结构，固定词法扫描器仅补充原文范围。
 * 不调用 load/resolveAll/生成代码，不运行 protoc，不从磁盘补读 import；所有关联限同服务显式输入。
 */
import * as protobuf from "protobufjs";
import * as path from "node:path";
import { relativePath } from "../paths";
import { ContractCollector, contractId, contractParseFailure, contractSource } from "../contract-core";
import type { ContractInput, ContractOperation, ContractSchema } from "../contract-types";
interface Token {
  value: string;
  start: number;
  end: number;
  kind: "word" | "string" | "symbol";
}
interface Location {
  start: number;
  end: number;
}
type Document = {
  entry: ContractInput["files"][number];
  root: protobuf.Root;
  imports: string[];
  publicImports: Set<string>;
  locations: Map<string, Location>;
  gaps: string[];
};
const scalarTypes = new Set(["double", "float", "int32", "uint32", "sint32", "fixed32", "sfixed32", "int64", "uint64", "sint64", "fixed64", "sfixed64", "bool", "string", "bytes"]);
/**
 * 只保留 token 位置；忽略注释但严格匹配字符串和括号，不使用全文正则猜同名声明。
 * @throws 超预算、不配对括号或未结束文本时拒绝，第三方解析器随后仍要验证完整语法。
 */
function tokens(text: string, maxNodes: number, maxDepth: number): Token[] {
  const output: Token[] = [];
  let offset = 0;
  const stack: string[] = [];
  while (offset < text.length) {
    const start = offset, ch = text[offset]!;
    if (/\s/.test(ch)) {
      offset++;
      continue;
    }
    if (text.startsWith("//", offset)) {
      const end = text.indexOf("\n", offset + 2);
      offset = end === -1 ? text.length : end;
      continue;
    }
    if (text.startsWith("/*", offset)) {
      const end = text.indexOf("*/", offset + 2);
      if (end === -1)
        throw new Error("proto-comment-unclosed");
      offset = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      offset++;
      let closed = false;
      while (offset < text.length) {
        const c = text[offset++]!;
        if (c === '\\') {
          offset++;
          continue;
        }
        if (c === ch) {
          closed = true;
          break;
        }
      }
      if (!closed)
        throw new Error("proto-string-unclosed");
      output.push({ value: text.slice(start, offset), start, end: offset, kind: "string" });
    }
    else {
      const match = /[A-Za-z_][A-Za-z_0-9]*|(?:0[xX][0-9a-fA-F]+|[0-9]+)/y;
      match.lastIndex = offset;
      const found = match.exec(text);
      if (found) {
        offset += found[0].length;
        output.push({ value: found[0], start, end: offset, kind: "word" });
      }
      else {
        offset++;
        output.push({ value: ch, start, end: offset, kind: "symbol" });
        if ("{[(".includes(ch)) {
          stack.push(ch);
          if (stack.length > maxDepth)
            throw new Error("proto-depth-budget");
        }
        if ("}])".includes(ch) && stack.pop() !== ({ "}": "{", "]": "[", ")": "(" } as Record<string, string>)[ch])
          throw new Error("proto-bracket-mismatch");
      }
    }
    if (output.length > maxNodes * 16)
      throw new Error("proto-token-budget");
  }
  if (stack.length)
    throw new Error("proto-bracket-mismatch");
  return output;
}
/** 用已验证 token 的作用域定位实体；字段名只在所属 message/oneof 内查找。 */
function locations(items: Token[], pkg: string): Map<string, Location> {
  const result = new Map<string, Location>(), matches = new Map<number, number>(), stack: number[] = [];
  items.forEach((item, i) => {
    if (item.value === "{")
      stack.push(i);
    if (item.value === "}") {
      const start = stack.pop();
      if (start !== undefined)
        matches.set(start, i);
    }
  });
  const add = (name: string, start: number, end: number) => {
    if (result.has(name))
      throw new Error("proto-duplicate-location");
    result.set(name, { start, end });
  };
  const walk = (start: number, end: number, scope: string) => {
    let i = start;
    while (i < end) {
      const token = items[i]!;
      if (token.value === ";") {
        i++;
        continue;
      }
      if (["message", "enum", "service", "oneof"].includes(token.value)) {
        const name = items[i + 1];
        if (name?.kind !== "word")
          throw new Error("proto-declaration-name");
        let open = i + 2;
        while (open < end && items[open]!.value !== "{")
          open++;
        const close = matches.get(open);
        if (close === undefined)
          throw new Error("proto-declaration-block");
        const full = scope ? `${scope}.${name.value}` : name.value;
        if (token.value !== "oneof")
          add(full, token.start, items[close]!.end);
        walk(open + 1, close, token.value === "oneof" ? scope : full);
        i = close + 1;
        continue;
      }
      if (token.value === "rpc") {
        const name = items[i + 1];
        if (name?.kind !== "word")
          throw new Error("proto-rpc-name");
        let stop = i + 2;
        while (stop < end && items[stop]!.value !== ";" && items[stop]!.value !== "{")
          stop++;
        const close = items[stop]?.value === "{" ? matches.get(stop) : stop;
        if (close === undefined || !items[close])
          throw new Error("proto-rpc-end");
        add(`${scope}.${name.value}`, token.start, items[close]!.end);
        i = close + 1;
        continue;
      }
      let stop = i;
      while (stop < end && items[stop]!.value !== ";") {
        if (items[stop]!.value === "{") {
          const close = matches.get(stop);
          if (close === undefined)
            throw new Error("proto-block");
          stop = close;
        }
        stop++;
      }
      const segment = items.slice(i, stop), equal = segment.findIndex(item => item.value === "="), name = segment[equal - 1];
      if (equal > 0 && name?.kind === "word" && !["syntax", "package", "import", "option", "reserved", "extensions", "edition"].includes(token.value))
        add(`${scope}.${name.value}`, token.start, items[stop]?.end ?? segment.at(-1)!.end);
      i = stop + 1;
    }
  };
  walk(0, items.length, pkg);
  return result;
}
/** 读取本批全部 Proto 声明，再在受限 import 图中解决前向/相对类型名。 */
export function parseProtoContracts(collector: ContractCollector): void {
  const docs: Document[] = [], definitions: {
    doc: Document;
    name: string;
    schema: ContractSchema;
  }[] = [], references: {
    doc: Document;
    name: string;
    scope: string;
    from: ContractSchema | ContractOperation;
    kind: "field-type" | "rpc-request" | "rpc-response";
  }[] = [];
  for (const entry of collector.input.files.filter(item => item.spec.format === "proto")) {
    const row = collector.graph.coverage.find(item => item.serviceId === entry.spec.serviceId && item.fileId === entry.source.id)!;
    try {
      const list = tokens(entry.source.text, collector.input.config.maxNodes, collector.input.config.maxSchemaDepth);
      collector.parsedNodes += list.length;
      if (collector.parsedNodes > collector.input.config.maxNodes * 16)
        throw new Error("proto-node-budget");
      if (list[0]?.value !== "syntax" || list[1]?.value !== "=" || !["\"proto3\"", "'proto3'"].includes(list[2]?.value ?? ""))
        throw new Error("proto3-syntax-required");
      const parsed = protobuf.parse(entry.source.text, new protobuf.Root(), { keepCase: true });
      const imports = [...(parsed.imports ?? []), ...(parsed.weakImports ?? [])], gaps: string[] = [];
      const publicImports = new Set<string>();
      for (let i = 0; i < list.length; i++) {
        if (["option", "extend", "extensions", "oneof", "group"].includes(list[i]!.value))
          gaps.push(`proto-unsupported:${list[i]!.value}`);
        if (list[i]!.value === "import" && list[i + 1]?.value === "public") {
          const raw = list[i + 2]!.value;
          publicImports.add(raw.slice(1, -1));
        }
        if (list[i]!.value === "import" && list[i + 1]?.value === "weak")
          gaps.push("proto-weak-import-not-covered");
      }
      docs.push({ entry, root: parsed.root, imports, publicImports, locations: locations(list, parsed.package ?? ""), gaps: [...new Set(gaps)] });
    }
    catch (error) {
      contractParseFailure(row, error);
    }
  }
  const anchor = (doc: Document, name: string) => {
    const position = doc.locations.get(name);
    if (!position)
      throw new Error("proto-location-missing");
    return contractSource(doc.entry.source, position.start, position.end, name, "proto");
  };
  const add = (doc: Document, name: string, kind: ContractSchema["kind"], attributes: ContractSchema["attributes"], gaps: string[] = []) => {
    const source = anchor(doc, name), serviceId = doc.entry.spec.serviceId;
    const value: ContractSchema = { id: contractId("schema", collector.input.projectId, serviceId, source), serviceId, name, kind, attributes, source, gaps };
    if (!collector.addSchema(value))
      return null;
    if (kind !== "proto-field")
      definitions.push({ doc, name, schema: value });
    return value;
  };
  for (const doc of docs) {
    for (const reason of doc.gaps)
      collector.gap(doc.entry.spec.serviceId, doc.entry.source.id, reason);
    const visit = (namespace: protobuf.NamespaceBase) => {
      for (const value of namespace.nestedArray) {
        collector.check();
        const name = value.fullName.replace(/^\./, "");
        if (value instanceof protobuf.Type) {
          // reserved 可以写在字段之后；不依赖第三方构造顺序，完整声明后再核对一次。
          if (value.fieldsArray.some(field => value.isReservedId(field.id) || value.isReservedName(field.name))) {
            collector.gap(doc.entry.spec.serviceId, doc.entry.source.id, "proto-reserved-field-conflict");
            continue;
          }
          const parent = add(doc, name, "proto-message", { reserved: (value.reserved ?? []).map(item => JSON.stringify(item)) });
          for (const field of value.fieldsArray) {
            const fieldName = `${name}.${field.name}`;
            const fieldGaps = field.options ? ["proto-field-options-not-covered"] : [];
            const child = add(doc, fieldName, "proto-field", { tag: field.id, type: field.type, repeated: field.repeated, optional: field.optional, map: field.map, keyType: field instanceof protobuf.MapField ? field.keyType : null }, fieldGaps);
            if (child && parent)
              collector.relation("schema-child", parent, child);
            if (child && !scalarTypes.has(field.type))
              references.push({ doc, name: field.type, scope: name, from: child, kind: "field-type" });
          }
          visit(value);
        }
        else if (value instanceof protobuf.Enum) {
          if (Object.entries(value.values).some(([name, number]) => value.isReservedId(number) || value.isReservedName(name)) || Object.values(value.values)[0] !== 0) {
            collector.gap(doc.entry.spec.serviceId, doc.entry.source.id, "proto-enum-invalid");
            continue;
          }
          add(doc, name, "proto-enum", { names: Object.keys(value.values), numbers: Object.values(value.values), reserved: (value.reserved ?? []).map(item => JSON.stringify(item)) });
        }
        else if (value instanceof protobuf.Service) {
          for (const method of value.methodsArray) {
            const source = anchor(doc, `${name}.${method.name}`), serviceId = doc.entry.spec.serviceId;
            const signature = { name: `${name}.${method.name}`, method: method.name, path: name, environment: "specification", version: "proto3", requestType: method.requestType, responseType: method.responseType, requestStream: method.requestStream === true, responseStream: method.responseStream === true };
            const op: ContractOperation = { id: contractId("operation", collector.input.projectId, serviceId, source), stableId: contractId("rpc", collector.input.projectId, serviceId, [name, method.name, "proto3"]), serviceId,
              protocol: "rpc", grade: "declared", direction: "specification", signature, source, schemaIds: [], bindings: [], gaps: method.options ? ["proto-rpc-options-not-covered"] : [] };
            if (collector.addOperation(op))
              for (const [kind, type] of [["rpc-request", method.requestType], ["rpc-response", method.responseType]] as const)
                references.push({ doc, name: type, scope: name, from: op, kind });
          }
        }
        else if (value instanceof protobuf.Namespace)
          visit(value);
      }
    };
    try {
      visit(doc.root);
    }
    catch {
      collector.gap(doc.entry.spec.serviceId, doc.entry.source.id, "proto-declaration-source-unresolved");
    }
  }
  const duplicateDefinitions = new Map<string, typeof definitions>();
  for (const definition of definitions) {
    const key = `${definition.doc.entry.spec.serviceId}\0${definition.name}`, group = duplicateDefinitions.get(key) ?? [];
    group.push(definition);
    duplicateDefinitions.set(key, group);
  }
  for (const group of duplicateDefinitions.values())
    if (group.length > 1)
      for (const definition of group)
        collector.gap(definition.doc.entry.spec.serviceId, definition.doc.entry.source.id, "proto-definition-ambiguous");
  const imported = new Map<Document, Document[]>();
  for (const doc of docs) {
    const list: Document[] = [];
    for (const name of doc.imports) {
      if (!collector.reference(doc.entry.spec.serviceId, doc.entry.source.id))
        break;
      try {
        relativePath(name);
        const fileId = path.posix.normalize(path.posix.join(path.posix.dirname(doc.entry.source.id), name));
        const target = docs.find(item => item.entry.spec.serviceId === doc.entry.spec.serviceId && item.entry.source.id === fileId);
        if (!target)
          throw new Error("missing");
        list.push(target);
      }
      catch {
        collector.gap(doc.entry.spec.serviceId, doc.entry.source.id, "proto-import-not-selected");
      }
    }
    imported.set(doc, list);
  }
  for (const reference of references) {
    if (!collector.reference(reference.from.serviceId, reference.doc.entry.source.id))
      break;
    const allowed = new Set([reference.doc, ...(imported.get(reference.doc) ?? [])]), queue = [...(imported.get(reference.doc) ?? [])];
    for (let i = 0; i < queue.length; i++) {
      const doc = queue[i]!;
      for (const child of imported.get(doc) ?? []) {
        const name = path.posix.relative(path.posix.dirname(doc.entry.source.id), child.entry.source.id);
        if (doc.publicImports.has(name) && !allowed.has(child)) {
          allowed.add(child);
          queue.push(child);
        }
      }
    }
    const names: string[] = [];
    if (reference.name.startsWith("."))
      names.push(reference.name.slice(1));
    else {
      let scope = reference.scope;
      for (;;) {
        names.push(scope ? `${scope}.${reference.name}` : reference.name);
        if (!scope)
          break;
        scope = scope.includes(".") ? scope.slice(0, scope.lastIndexOf(".")) : "";
      }
    }
    let matches: typeof definitions = [];
    for (const name of names) {
      matches = definitions.filter(item => allowed.has(item.doc) && item.name === name);
      if (matches.length)
        break;
    }
    if (matches.length !== 1 || reference.kind !== "field-type" && matches[0]!.schema.kind !== "proto-message") {
      collector.gap(reference.from.serviceId, reference.doc.entry.source.id, matches.length > 1 ? "proto-type-ambiguous" : "proto-type-unresolved");
      continue;
    }
    const target = matches[0]!.schema;
    collector.relation(reference.kind, reference.from, target);
    if ("schemaIds" in reference.from && !reference.from.schemaIds.includes(target.id))
      reference.from.schemaIds.push(target.id);
  }
}
