/**
 * 纯契约方向比较：输入必须先由快照读取器验证。这里无文件/网络/模型/构建副作用。
 * Java对照：一个有预算的领域比较器。请求接受集合应扩大，响应输出集合应缩小；结论逐规则保存。
 */
import { hash } from "./paths";
import type { ContractGraph, ContractOperation, ContractSchema, ContractSource, ContractScalar } from "./contract-types";
import type { ContractComparisonSide, ContractDiffDirection, ContractDiffFinding, ContractDiffOptions, ContractDiffReport, ContractOperationComparison } from "./contract-diff-types";
export const CONTRACT_DIFF_DEFAULTS: Readonly<ContractDiffOptions> = Object.freeze({ maxOperations: 10000, maxComparisons: 100000, maxFindings: 20000, maxDepth: 32 });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const operationKey = (op: ContractOperation) => JSON.stringify([op.serviceId, op.protocol, op.signature.environment, op.signature.path, op.signature.method]);
const bindingKey = (b: ContractOperation["bindings"][number]) => JSON.stringify([b.location, b.name, b.status, b.mediaType]);
const scalar = (v: unknown): ContractScalar | ContractScalar[] => v === undefined ? null : v as ContractScalar | ContractScalar[];
const strings = (v: unknown) => Array.isArray(v) && v.every(s => typeof s === "string") ? [...new Set(v as string[])].sort() : [];
function types(schema: ContractSchema): Set<string> {
    const raw = schema.attributes.type, all = ["object", "array", "string", "integer", "fractional-number", "boolean", "null"];
    const out = new Set(raw === undefined ? all : (Array.isArray(raw) ? raw : [raw]).flatMap(t => t === "number" ? ["integer", "fractional-number"] : [String(t)]));
    if (schema.attributes.nullable === true && raw !== undefined) out.add("null"); return out;
}
const subset = (small: Set<string>, large: Set<string>) => [...small].every(v => large.has(v));
const enumSet = (schema: ContractSchema) => Array.isArray(schema.attributes.enum) ? new Set(schema.attributes.enum.map(v => JSON.stringify(v))) : null;
const grouping = <T>(rows: T[], key: (row: T) => string): Map<string, T[]> => { const out = new Map<string, T[]>(); for (const row of rows) { const k = key(row); out.set(k, [...out.get(k) ?? [], row]); } return out; };

class Comparison {
    readonly findings: ContractDiffFinding[] = [];
    readonly operations: ContractOperationComparison[] = [];
    comparisons = 0;
    omittedFindings = 0;
    omittedOperations = 0;
    readonly schemas: [Map<string, ContractSchema>, Map<string, ContractSchema>];
    readonly children: [Map<string, string[]>, Map<string, string[]>];
    readonly refs: [Map<string, string[]>, Map<string, string[]>];
    readonly fieldTypes: [Map<string, string[]>, Map<string, string[]>];
    readonly rpcRequests: [Map<string, string[]>, Map<string, string[]>];
    readonly rpcResponses: [Map<string, string[]>, Map<string, string[]>];
    private readonly consumerMap = new Map<string, ContractDiffFinding["potentialConsumers"]>();
    private findingBytes = 0;
    private readonly schemaMemo = new Map<string, { base: string; findings: ContractDiffFinding[] }>();
    private memoReferences = 0;
    constructor(readonly before: ContractComparisonSide, readonly after: ContractComparisonSide, readonly options: ContractDiffOptions, readonly signal?: AbortSignal) {
        this.schemas = [new Map(before.graph.schemas.map(s => [s.id, s])), new Map(after.graph.schemas.map(s => [s.id, s]))];
        const links = (g: ContractGraph, kind: string) => { const out = new Map<string, string[]>(); for (const r of g.relations.filter(r => r.kind === kind)) out.set(r.from, [...out.get(r.from) ?? [], r.to]); return out; };
        this.children = [links(before.graph, "schema-child"), links(after.graph, "schema-child")]; this.refs = [links(before.graph, "schema-reference"), links(after.graph, "schema-reference")];
        this.fieldTypes = [links(before.graph, "field-type"), links(after.graph, "field-type")];
        this.rpcRequests = [links(before.graph, "rpc-request"), links(after.graph, "rpc-request")]; this.rpcResponses = [links(before.graph, "rpc-response"), links(after.graph, "rpc-response")];
        this.indexConsumers();
    }
    check(): boolean {
        this.signal?.throwIfAborted();
        // 只计实际获准的比较。预算耗尽后的操作继续列为遗漏，不能把拒绝次数算作已比较数。
        if (this.comparisons >= this.options.maxComparisons) return false;
        this.comparisons++; return true;
    }
    private indexConsumers() {
        for (const [snapshot, side] of [["before", this.before], ["after", this.after]] as const) {
            const specs = grouping(side.graph.operations.filter(op => op.protocol === "http"), op => JSON.stringify([op.serviceId, op.signature.method, op.signature.path])), http = side.graph.http;
            if (!http) continue;
            const endpoints = new Map(http.endpoints.map(e => [e.id, e]));
            for (const relation of http.relations) {
                this.signal?.throwIfAborted();
                const endpoint = endpoints.get(relation.provider), client = endpoints.get(relation.client);
                // 只列静态服务/路径一致的潜在调用方；环境/版本/字段语义并未与规格建立证明。
                if (!endpoint || !client) continue;
                const candidates = specs.get(JSON.stringify([endpoint.serviceId, endpoint.httpMethod, endpoint.path])); if (candidates?.length !== 1) continue;
                const operation = operationKey(candidates[0]!), consumers = this.consumerMap.get(operation) ?? [];
                consumers.push({ snapshot, client: client.id, serviceId: client.serviceId, source: client.source, assumptions: [...relation.assumptions, "spec-environment-version-not-linked", "response-field-consumption-not-proven"], fieldRead: "not-proven" });
                this.consumerMap.set(operation, consumers);
            }
        }
    }
    emit(operation: string, direction: ContractDiffDirection, path: string, ruleId: string, result: ContractDiffFinding["result"], explanation: string, before: ContractSource | null, after: ContractSource | null, beforeValue: unknown = null, afterValue: unknown = null): void {
        this.signal?.throwIfAborted();
        if (this.findings.length >= this.options.maxFindings) { this.omittedFindings++; return; }
        const consumers = this.consumerMap.get(operation) ?? [];
        const body = { operation, direction, path, ruleId, result, explanation, before, after, beforeValue: scalar(beforeValue), afterValue: scalar(afterValue), potentialConsumers: consumers.slice(0, 20), omittedConsumers: Math.max(0, consumers.length - 20) };
        const bytes = Buffer.byteLength(JSON.stringify(body)) + 100;
        if (this.findingBytes + bytes > 16000000) { this.omittedFindings++; return; } this.findingBytes += bytes;
        this.findings.push({ id: hash(JSON.stringify(body)), ...body });
    }
    complete(g: ContractGraph, op: ContractOperation) {
        const coverage = g.coverage.find(c => c.serviceId === op.serviceId && c.fileId === op.source.fileId);
        const service = g.services.find(s => s.id === op.serviceId);
        // 语义不支持仍可给出unknown，只有未完整读取/解析/选择时才不能比较该操作。
        const unsafe = [...coverage?.reasons ?? [], ...op.gaps].some(r => /budget|excluded|truncated|unresolved|missing|invalid|ambiguous|outside|failed|timeout/.test(r));
        return !!coverage && ["parsed", "partial"].includes(coverage.status) && !unsafe && !!service && !service.missingRoots.length && !service.ambiguousFiles;
    }
    /** 缺目标侧完整覆盖时，不将空列表当作删除/新增事实。 */
    oppositeCovered(g: ContractGraph, op: ContractOperation) {
        const service = g.services.find(s => s.id === op.serviceId);
        // 规格文件解析成功也不代表整个已声明服务范围完整；缺根/归属歧义不能被空操作列表掩盖。
        return !!service && !service.missingRoots.length && !service.ambiguousFiles &&
            g.coverage.some(c => c.serviceId === op.serviceId && c.fileId === op.source.fileId && c.status === "parsed" && !c.reasons.length);
    }
    compareOperation(key: string, old: ContractOperation[], next: ContractOperation[]) {
        const record: ContractOperationComparison = { key, status: "compared", reasons: [], before: old.map(o => o.id), after: next.map(o => o.id) }; this.operations.push(record);
        if (!this.check()) { record.status = "budget-excluded"; record.reasons.push("comparison-budget"); this.omittedOperations++; return; }
        if (old.length > 1 || next.length > 1) { record.status = "incomparable"; record.reasons.push("ambiguous-operation-identity"); return; }
        const a = old[0], b = next[0];
        if (a && !this.complete(this.before.graph, a) || b && !this.complete(this.after.graph, b)) { record.status = "incomparable"; record.reasons.push("operation-coverage-incomplete"); return; }
        if (!a || !b) {
            const present = (a ?? b)!;
            if (!this.oppositeCovered(a ? this.after.graph : this.before.graph, present)) { record.status = "incomparable"; record.reasons.push("opposite-coverage-incomplete"); return; }
            // 没有配对操作时也要比较同一来源规格的方言。不能因新解析规则没产出旧路径就认定接口删除。
            // Java对照：删除判定同样有前置条件，不是 Map.get 返回 null 就能执行的 else 分支。
            const oldDialect = this.before.dialects[present.source.fileId], nextDialect = this.after.dialects[present.source.fileId];
            if (!oldDialect || !nextDialect || oldDialect !== nextDialect) { record.status = "incomparable"; record.reasons.push("schema-dialect-or-provider-changed"); return; }
            record.status = a ? "removed" : "added";
            this.emit(key, "operation", "", a ? "operation-removed" : "operation-added", a ? "potentially-breaking" : "unknown", a ? "新侧完整覆盖中已无此操作；旧消费者可能仍依赖它。" : "新增操作不证明消费者已适配，也不验证运行时可达。", a?.source ?? null, b?.source ?? null); return;
        }
        const dialectA = this.before.dialects[a.source.fileId], dialectB = this.after.dialects[b.source.fileId];
        if (!dialectA || !dialectB || dialectA !== dialectB || a.source.providerVersion !== b.source.providerVersion) { record.status = "incomparable"; record.reasons.push("schema-dialect-or-provider-changed"); return; }
        const count = this.findings.length, omitted = this.omittedFindings;
        // info.version是待观察的API发布标签，不是解析方言；版本升级不能屏蔽真正的结构破坏。
        if (a.signature.version !== b.signature.version) this.emit(key, "operation", "", "api-version-label-changed", "unknown", "API版本标签改变；继续比较同服务/操作的支持结构，不推断版本路由或旧客户端适配。", a.source, b.source, a.signature.version, b.signature.version);
        if (a.gaps.length || b.gaps.length) this.emit(key, "operation", "", "operation-unsupported-subset", "unknown", "操作包含尚未支持的规则；以下差异仅适用于已支持子集。", a.source, b.source, a.gaps, b.gaps);
        if (a.protocol === "http") this.http(key, a, b); else this.rpc(key, a, b);
        if (this.findings.length === count && this.omittedFindings === omitted) record.status = "unchanged";
    }
    http(key: string, a: ContractOperation, b: ContractOperation) {
        const left = grouping(a.bindings, bindingKey), right = grouping(b.bindings, bindingKey);
        for (const binding of [...new Set([...left.keys(), ...right.keys()])].sort()) {
            const aa = left.get(binding) ?? [], bb = right.get(binding) ?? [], x = aa[0], y = bb[0], direction = (x ?? y)!.location === "response" ? "response" : "request";
            if (aa.length > 1 || bb.length > 1) { this.emit(key, direction, binding, "binding-ambiguous", "unknown", "同一参数/状态/媒体类型有多个绑定，不能猜测覆盖顺序。", x?.source ?? null, y?.source ?? null); continue; }
            if (!x || !y) { this.emit(key, direction, binding, "binding-added-or-removed", direction === "request" && y?.required === true || direction === "response" && !y ? "potentially-breaking" : "unknown", "参数、请求体或响应状态/媒体类型发生增删，需要按该方向核对消费者。", x?.source ?? null, y?.source ?? null); continue; }
            if (x.required !== y.required && direction === "request") this.emit(key, direction, binding, "request-binding-required-changed", y.required === true ? "potentially-breaking" : x.required === true && y.required === false ? "compatible" : "unknown", "只比较该绑定是否必需，不推断其他请求约束或消费者行为。", x.source, y.source, x.required, y.required);
            if (x.schemaId && y.schemaId) this.schema(key, direction, binding, x.schemaId, y.schemaId, new Set(), 0);
            else if (x.schemaId !== y.schemaId) this.emit(key, direction, binding, "binding-schema-missing", "unknown", "一侧缺少结构声明，不能从缺失推出无约束或兼容。", x.source, y.source);
        }
    }
    /** 对允许值集合做方向判断：请求old⊆new，响应new⊆old。 */
    allowed(direction: ContractDiffDirection, old: Set<string>, next: Set<string>): boolean { return direction === "request" ? subset(old, next) : subset(next, old); }
    /**
     * 共享schema对子只计算一次，重用时仍按当前操作重建来源/潜在消费者和字段路径。
     * 循环和预算结论依赖当前遍历路径，不能缓存为另一分支的“已比较”。
     * Java对照：有界memoization；缓存的是本次比较的纯规则模板，不是跨项目资格。
     */
    schema(key: string, direction: ContractDiffDirection, at: string, oldId: string, newId: string, stack: Set<string>, depth: number) {
        const memoKey = JSON.stringify([direction, oldId, newId, this.options.maxDepth - depth]), cached = this.schemaMemo.get(memoKey);
        if (cached && depth <= this.options.maxDepth && !stack.has(`${oldId}:${newId}`)) {
            if (!this.check()) { this.emit(key, direction, at, "schema-comparison-budget", "unknown", "该结构超过比较次数或深度预算。", this.schemas[0].get(oldId)?.source ?? null, this.schemas[1].get(newId)?.source ?? null); return; }
            for (const finding of cached.findings) this.emit(key, direction, at + finding.path.slice(cached.base.length), finding.ruleId, finding.result, finding.explanation, finding.before, finding.after, finding.beforeValue, finding.afterValue);
            return;
        }
        const start = this.findings.length, omitted = this.omittedFindings;
        this.compareSchema(key, direction, at, oldId, newId, stack, depth);
        const generated = this.findings.slice(start);
        if (!this.schemaMemo.has(memoKey) && this.schemaMemo.size < 10000 && this.memoReferences + generated.length <= 50000 && omitted === this.omittedFindings &&
            !generated.some(f => f.ruleId === "schema-cycle" || f.ruleId === "schema-comparison-budget")) {
            this.schemaMemo.set(memoKey, { base: at, findings: generated }); this.memoReferences += generated.length;
        }
    }
    private compareSchema(key: string, direction: ContractDiffDirection, at: string, oldId: string, newId: string, stack: Set<string>, depth: number) {
        const a = this.schemas[0].get(oldId), b = this.schemas[1].get(newId);
        if (!a || !b) { this.emit(key, direction, at, "schema-target-missing", "unknown", "声明引用缺失，不自动补读磁盘或远端。", a?.source ?? null, b?.source ?? null); return; }
        if (!this.check() || depth > this.options.maxDepth) { this.emit(key, direction, at, "schema-comparison-budget", "unknown", "该结构超过比较次数或深度预算。", a.source, b.source); return; }
        const pair = `${oldId}:${newId}`;
        if (stack.has(pair)) { this.emit(key, direction, at, "schema-cycle", "unknown", "循环引用保留图关系，本规则不证明递归结构的整体兼容性。", a.source, b.source); return; }
        if (a.gaps.length || b.gaps.length) { this.emit(key, direction, at, "schema-unsupported", "unknown", "原生解析器已记录未支持构造或覆盖缺口。", a.source, b.source, a.gaps, b.gaps); return; }
        if (this.before.dialects[a.source.fileId] !== this.after.dialects[b.source.fileId] || !this.before.dialects[a.source.fileId]) { this.emit(key, direction, at, "referenced-schema-dialect", "unknown", "引用目标方言变化或未声明，不能沿用本操作文件的方言规则。", a.source, b.source); return; }
        const nextStack = new Set(stack); nextStack.add(pair);
        if (a.kind !== b.kind) { this.emit(key, direction, at, "schema-kind-changed", "unknown", "结构种类不同，不能用另一协议的规则比较。", a.source, b.source, a.kind, b.kind); return; }
        if (a.kind.startsWith("proto-")) { this.proto(key, direction, at, a, b, nextStack, depth); return; }
        const ar = this.refs[0].get(oldId) ?? [], br = this.refs[1].get(newId) ?? [];
        if (ar.length || br.length) {
            const pure = (s: ContractSchema, side: 0 | 1, refs: string[]) => refs.length === 1 && !Object.keys(s.attributes).length && !(this.children[side].get(s.id)?.length);
            if (ar.length && !pure(a, 0, ar) || br.length && !pure(b, 1, br)) this.emit(key, direction, at, "schema-ref-composition", "unknown", "$ref兄弟约束或多个引用不能按单个目标替代。", a.source, b.source);
            else this.schema(key, direction, at, ar[0] ?? oldId, br[0] ?? newId, nextStack, depth + 1);
            return;
        }
        if (a.attributes.booleanSchema !== undefined || b.attributes.booleanSchema !== undefined) { if (!same(a.attributes, b.attributes)) this.emit(key, direction, at, "boolean-schema-change", "unknown", "布尔schema与对象约束组合未在本规则中证明。", a.source, b.source); return; }
        const ta = types(a), tb = types(b);
        if (!subset(ta, tb) || !subset(tb, ta)) this.emit(key, direction, at, "type-allowed-set", this.allowed(direction, ta, tb) ? "compatible" : "potentially-breaking", "仅按允许类型集合判断，integer作为number的子集；其他约束单独比较。", a.source, b.source, [...ta].sort(), [...tb].sort());
        const ea = enumSet(a), eb = enumSet(b);
        if (!same(ea ? [...ea].sort() : null, eb ? [...eb].sort() : null)) {
            const accepting = direction === "request" ? eb : ea, emitted = direction === "request" ? ea : eb;
            const compatible = accepting === null || emitted !== null && subset(emitted, accepting);
            this.emit(key, direction, at, "enum-allowed-set", compatible ? "compatible" : "potentially-breaking", "仅比较枚举允许集合，未证明消费者对新枚举值的业务处理。", a.source, b.source, a.attributes.enum, b.attributes.enum);
        }
        const ra = new Set(strings(a.attributes.required)), rb = new Set(strings(b.attributes.required));
        if (!subset(ra, rb) || !subset(rb, ra)) this.emit(key, direction, at, "object-required-set", (direction === "request" ? subset(rb, ra) : subset(ra, rb)) ? "compatible" : "potentially-breaking", "仅比较必须出现的字段集合，不推断字段值或业务必需性。", a.source, b.source, [...ra], [...rb]);
        const extraPolicy = (s: ContractSchema, side: 0 | 1) => (this.children[side].get(s.id) ?? []).some(id => this.schemas[side].get(id)?.source.pointer === s.source.pointer + "/additionalProperties") ? "schema-constrained" : s.attributes.additionalProperties ?? true;
        const ap = extraPolicy(a, 0), bp = extraPolicy(b, 1);
        if (typeof ap === "boolean" && typeof bp === "boolean" && ap !== bp) this.emit(key, direction, at, "additional-properties", direction === "request" ? bp ? "compatible" : "potentially-breaking" : bp ? "potentially-breaking" : "unknown", "额外字段策略按请求/响应方向解释，严格消费者策略未声明时保留未知。", a.source, b.source, ap, bp);
        for (const attribute of ["format", "readOnly", "writeOnly"]) if (!same(a.attributes[attribute], b.attributes[attribute])) this.emit(key, direction, at, `schema-${attribute}`, "unknown", "格式或读写过滤语义依赖具体序列化/消费实现，本规则不猜测。", a.source, b.source, a.attributes[attribute], b.attributes[attribute]);
        const children = (s: ContractSchema, side: 0 | 1) => grouping((this.children[side].get(s.id) ?? []).map(id => this.schemas[side].get(id)!).filter(Boolean).filter(c => c.source.pointer.startsWith(s.source.pointer + "/properties/") || c.source.pointer === s.source.pointer + "/items" || c.source.pointer === s.source.pointer + "/additionalProperties"), c => c.source.pointer.slice(s.source.pointer.length));
        const ac = children(a, 0), bc = children(b, 1);
        for (const name of [...new Set([...ac.keys(), ...bc.keys()])].sort()) {
            const aa = ac.get(name) ?? [], bb = bc.get(name) ?? [], x = aa[0], y = bb[0], location = at + name;
            if (aa.length > 1 || bb.length > 1) { this.emit(key, direction, location, "schema-child-ambiguous", "unknown", "同一结构位置出现多个声明。", x?.source ?? null, y?.source ?? null); continue; }
            if (x && y) this.schema(key, direction, location, x.id, y.id, nextStack, depth + 1);
            else this.emit(key, direction, location, y ? "schema-child-added" : "schema-child-removed", !y && (direction === "response" || bp === false) ? "potentially-breaking" : "unknown", "字段/items结构增删只列潜在影响；没有绑定到该响应的字段消费证明，不生成具体受影响代码。", x?.source ?? null, y?.source ?? null);
        }
    }
    proto(key: string, direction: ContractDiffDirection, at: string, a: ContractSchema, b: ContractSchema, stack: Set<string>, depth: number) {
        if (a.kind === "proto-enum") {
            const av = new Set((a.attributes.numbers as ContractScalar[] ?? []).map(String)), bv = new Set((b.attributes.numbers as ContractScalar[] ?? []).map(String));
            if (!subset(av, bv) || !subset(bv, av)) this.emit(key, direction, at, "proto-enum-numbers", this.allowed(direction, av, bv) ? "compatible" : "potentially-breaking", "仅枚举编号集合方向规则；能反序列化不证明业务分支处理正确。", a.source, b.source, a.attributes.numbers, b.attributes.numbers);
            if (!same(a.attributes.names, b.attributes.names)) this.emit(key, direction, at, "proto-enum-names", "unknown", "枚举名称影响生成API/JSON，不能由wire编号推断。", a.source, b.source, a.attributes.names, b.attributes.names); return;
        }
        if (a.kind === "proto-field") {
            for (const attr of ["tag", "type", "repeated", "map", "keyType"]) if (!same(a.attributes[attr], b.attributes[attr])) this.emit(key, direction, at, `proto-field-${attr}`, "potentially-breaking", "字段编号、类型或容器形状变化可能改变wire解释及生成API。", a.source, b.source, a.attributes[attr], b.attributes[attr]);
            if (a.name.split(".").at(-1) !== b.name.split(".").at(-1)) this.emit(key, direction, at, "proto-tag-reused-or-field-renamed", "potentially-breaking", "相同tag出现不同字段名，必须区分重用与明确重命名；JSON/生成API可能受影响。", a.source, b.source, a.name, b.name);
            const aa = this.fieldTypes[0].get(a.id) ?? [], bb = this.fieldTypes[1].get(b.id) ?? [];
            if (aa.length || bb.length) {
                if (aa.length === 1 && bb.length === 1) this.schema(key, direction, at + "/type", aa[0]!, bb[0]!, stack, depth + 1);
                else this.emit(key, direction, at, "proto-field-type-unresolved", "unknown", "消息或枚举字段缺少唯一类型目标。", a.source, b.source);
            }
            return;
        }
        const children = (s: ContractSchema, side: 0 | 1) => grouping((this.children[side].get(s.id) ?? []).map(id => this.schemas[side].get(id)!).filter(c => c?.kind === "proto-field"), c => String(c.attributes.tag));
        const ac = children(a, 0), bc = children(b, 1);
        for (const tag of [...new Set([...ac.keys(), ...bc.keys()])].sort()) {
            const old = ac.get(tag) ?? [], next = bc.get(tag) ?? [], x = old[0], y = next[0], location = `${at}/tag/${tag}`;
            if (old.length > 1 || next.length > 1) { this.emit(key, direction, location, "proto-tag-ambiguous", "unknown", "tag重复，不能覆盖前一字段。", x?.source ?? null, y?.source ?? null); continue; }
            if (x && y) this.schema(key, direction, location, x.id, y.id, stack, depth + 1);
            else {
                this.emit(key, direction, location, y ? "proto-field-added" : "proto-field-removed", y ? "unknown" : "potentially-breaking", "Proto3默认值不能证明业务允许省略或接受新字段。", x?.source ?? null, y?.source ?? null);
                if (x && !y) {
                    let reserved = false; for (const raw of strings(b.attributes.reserved)) { try { const v: unknown = JSON.parse(raw); if (v === Number(tag) || Array.isArray(v) && v.length === 2 && Number.isInteger(v[0]) && Number.isInteger(v[1]) && Number(v[0]) <= Number(tag) && Number(v[1]) >= Number(tag)) reserved = true; } catch { /* 未知保留声明不授予wire保护结论。 */ } }
                    this.emit(key, direction, location, "proto-removed-tag-reserved", reserved ? "compatible" : "unknown", "只判断删除字段编号是否被保留，名称reserved不能阻止编号重用；不证明应用语义兼容。", x.source, b.source, Number(tag), reserved);
                }
            }
        }
    }
    rpc(key: string, a: ContractOperation, b: ContractOperation) {
        for (const attr of ["requestType", "responseType", "requestStream", "responseStream"] as const) if (a.signature[attr] !== b.signature[attr]) this.emit(key, attr.startsWith("request") ? "request" : "response", attr, "rpc-signature-changed", "potentially-breaking", "RPC消息类型或stream模式改变，需要独立客户端适配。", a.source, b.source, a.signature[attr], b.signature[attr]);
        for (const [kind, direction] of [["rpc-request", "request"], ["rpc-response", "response"]] as const) {
            const map = kind === "rpc-request" ? this.rpcRequests : this.rpcResponses, aa = map[0].get(a.id) ?? [], bb = map[1].get(b.id) ?? [];
            if (aa.length === 1 && bb.length === 1) this.schema(key, direction, kind, aa[0]!, bb[0]!, new Set(), 0);
            else this.emit(key, direction, kind, "rpc-schema-unresolved", "unknown", "一侧消息类型没有唯一已封存目标。", a.source, b.source);
        }
    }
}

/** 即使两侧协议不可比也要先验证预算结构，不能把拒绝比较当成接受任意字段的旁路。 */
export function assertContractDiffBudget(options: ContractDiffOptions): void {
    if (Object.keys(options).sort().join(",") !== "maxComparisons,maxDepth,maxFindings,maxOperations" || !Object.values(options).every(n => Number.isSafeInteger(n) && n > 0) || options.maxDepth > 64 || options.maxOperations > 10000 || options.maxComparisons > 1000000 || options.maxFindings > 50000) throw new Error("contract-diff-budget-invalid");
}
/** 调用方传入经过封存读取器核验的两侧资料；本函数不接受任意路径。 */
export function compareContractSnapshots(before: ContractComparisonSide, after: ContractComparisonSide, options: ContractDiffOptions = CONTRACT_DIFF_DEFAULTS, signal?: AbortSignal): ContractDiffReport {
    assertContractDiffBudget(options);
    signal?.throwIfAborted(); const reasons = [];
    for (const field of ["projectId", "scopeHash", "protocolHash", "toolHash"] as const) if (before[field] !== after[field]) reasons.push(`${field}-mismatch`);
    const c = new Comparison(before, after, options, signal), a = grouping(before.graph.operations, operationKey), b = grouping(after.graph.operations, operationKey);
    if (!reasons.length) for (const key of [...new Set([...a.keys(), ...b.keys()])].sort()) {
        if (c.operations.length >= options.maxOperations) { c.omittedOperations++; c.operations.push({ key, status: "budget-excluded", reasons: ["operation-budget"], before: (a.get(key) ?? []).map(o => o.id), after: (b.get(key) ?? []).map(o => o.id) }); continue; }
        c.compareOperation(key, a.get(key) ?? [], b.get(key) ?? []);
    }
    const incomparable = c.operations.filter(o => o.status === "incomparable").length;
    const body: Omit<ContractDiffReport, "reportHash"> = { version: 1, kind: "contract-direction-diff", ruleVersion: "contract-direction-v1", projectId: before.projectId, beforeHash: before.snapshotHash, afterHash: after.snapshotHash,
        status: reasons.length ? "incomparable" : incomparable || c.omittedOperations || c.omittedFindings || c.findings.some(f => f.result === "unknown") || before.graph.status === "partial" || after.graph.status === "partial" || !!before.graph.messages || !!after.graph.messages ? "partial" : "observed", reasons, operations: c.operations, findings: c.findings,
        coverage: { beforeOperations: before.graph.operations.length, afterOperations: after.graph.operations.length, compared: c.operations.filter(o => ["compared", "unchanged"].includes(o.status)).length, incomparable, omittedOperations: c.omittedOperations, comparisons: c.comparisons, omittedFindings: c.omittedFindings },
        limitations: ["每个兼容结论仅对应支持的单条规则，不表示全服务兼容或运行时通过。", "规格声明不升级为spec-checked或知识接受。", "未证明消费者具体字段读取；未选择/缺失覆盖不能推断无受影响方。", "真实业务效果与目标环境仍需独立验证。", "消息生产消费关联可封存，但本方向比较器尚未比较消息端点或payload兼容性。"] };
    return { ...body, reportHash: hash(JSON.stringify(body)) };
}
