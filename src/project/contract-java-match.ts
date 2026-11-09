/**
 * Java HTTP 解释与匹配：仅白名单框架身份、可证明常量和显式客户端配置参与。
 * 纯函数从已核对事实重新产生 endpoint/关系，缓存读取可重复计算，不能自报 static-linked。
 */
import { hash } from "./paths";
import { semanticContains } from "./semantic-source";
import { context, evaluate, uniqueSources, type Evaluation } from "./contract-java-expression";
import type { ContractConfig } from "./contract-types";
import type { ContractHttpGraph, ContractHttpEndpoint, JavaContractFacts, JavaContractAnnotation, JavaContractSource } from "./contract-java-types";
const WEB = "org.springframework.web.bind.annotation.", FEIGN = "org.springframework.cloud.openfeign.FeignClient";
const SPECIAL: Record<string, string> = { GetMapping: "GET", PostMapping: "POST", PutMapping: "PUT", PatchMapping: "PATCH", DeleteMapping: "DELETE" };
// Spring RequestMethod 的固定枚举集合；通用 HTTP 动词不一定是该框架支持的枚举值。
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS", "TRACE", "PATCH"]);
/** 组合静态路径只消除拼接边界的重复斜线；尾斜杠、大小写等路由含义保持。 */
function route(...parts: string[]): string | null {
  let result = "";
  for (const part of parts) {
    if (!part)
      continue;
    if (!part.startsWith("/"))
      result += "/";
    if (result.endsWith("/") && part.startsWith("/"))
      result = result.slice(0, -1);
    result += part;
  }
  if (!result)
    result = "/";
  if (/[\s?*#\\%]|\$\{|#\{|\{[^}]*:/.test(result) || result.split("/").some(part => part === "." || part === "..") || /[{}]/.test(result.replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, "")))
    return null;
  return result.replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, "{}");
}
/**
 * 从已核验事实重算框架声明与关系，纯函数不启动工具、不读配置环境变量。
 * @param config 明确服务/客户端映射及规格处理后剩余预算。
 * @param factsList 按服务/仓库隔离且具有原文来源的事实。
 * @param initialCoverage 所有选中、遗漏、失败或预算排除文件，决定唯一匹配是否可证明。
 * @returns 带固定假设的 static-linked 或明确 unresolved；关系不代表运行时调用已执行。
 */
export function matchJavaHttp(config: ContractConfig, factsList: JavaContractFacts[], initialCoverage: ContractHttpGraph["coverage"]): ContractHttpGraph {
  const evaluationBudget = { remaining: config.maxNodes * 4 };
  const started = performance.now(), check = () => { if (performance.now() - started > config.timeoutMs)
    throw new Error("http-match-time-budget"); };
  const result: ContractHttpGraph = { version: 1, kind: "java-http-contracts", facts: factsList, endpoints: [], relations: [], unresolved: [], coverage: structuredClone(initialCoverage), limitations: ["syntax-import-identity-not-classpath-verification", "network-and-runtime-not-verified", "inheritance-and-meta-annotations-not-covered"] };
  const gap = (serviceId: string, fileId: string, reason: string) => { const row = result.coverage.find(row => row.serviceId === serviceId && row.fileId === fileId); if (row) {
    if (row.status === "parsed")
      row.status = "partial";
    if (!row.reasons.includes(reason) && row.reasons.length < 100)
      row.reasons.push(reason);
  } };
  for (const facts of factsList) {
    check();
    const service = config.services.find(service => service.id === facts.serviceId)!;
    for (const file of facts.files)
      if (file.status !== "parsed")
        gap(service.id, file.fileId, file.status);
    for (const type of facts.types) {
      check();
      const ctx = context(facts, type);
      const ann = (list: JavaContractAnnotation[]) => list.map(value => ({ value, resolution: ctx.resolve(value.name) }));
      const classAnnotations = ann(type.annotations), feign = classAnnotations.find(item => item.resolution.name === FEIGN), controller = classAnnotations.some(item => [WEB + "RestController", "org.springframework.stereotype.Controller"].includes(item.resolution.name ?? ""));
      const direction = feign && service.adapters.includes("openfeign") ? "client" : controller && service.adapters.includes("spring-web") ? "provider" : null;
      if (!direction) {
        for (const annotation of classAnnotations)
          gap(service.id, type.source.fileId, annotation.resolution.reason ?? "custom-class-annotation-not-covered");
        continue;
      }
      const issues: string[] = [], evidence: JavaContractSource[] = [type.source];
      const value = (annotation: JavaContractAnnotation, key: string): Evaluation | null => { const argument = annotation.arguments.find(arg => arg.name === key); return argument ? evaluate(argument.expression, type, facts, config.maxSchemaDepth, evaluationBudget) : null; };
      const values = (annotation: JavaContractAnnotation, key: string, defaultValue: string[] = []): string[] => { const found = value(annotation, key); if (!found)
        return defaultValue; evidence.push(...found.evidence); if (found.reason || found.values.some(item => typeof item !== "string")) {
        issues.push(found.reason ?? "annotation-value-not-string");
        return [];
      } return found.values as string[]; };
      const mapping = (annotations: ReturnType<typeof ann>) => annotations.filter(item => item.resolution.name === WEB + "RequestMapping" || Object.keys(SPECIAL).some(name => item.resolution.name === WEB + name));
      const parseMapping = (annotation: JavaContractAnnotation, resolved: string) => {
        evidence.push(annotation.source, ...ctx.resolve(annotation.name).evidence);
        const a = values(annotation, "value"), b = values(annotation, "path");
        if (a.length && b.length && JSON.stringify(a) !== JSON.stringify(b))
          issues.push("mapping-alias-conflict");
        for (const key of ["headers", "params", "consumes", "produces"])
          if (values(annotation, key).length)
            issues.push("conditional-mapping-not-covered");
        if (annotation.arguments.some(arg => !["value", "path", "method", "headers", "params", "consumes", "produces", "name"].includes(arg.name)))
          issues.push("mapping-attribute-unsupported");
        const specialized = SPECIAL[resolved.slice(WEB.length)], methods = specialized ? [specialized] : values(annotation, "method");
        const methodExpression = value(annotation, "method");
        if (!specialized && methodExpression && !methodExpression.methodConstants)
          issues.push("http-method-enum-not-proven");
        if (specialized && value(annotation, "method"))
          issues.push("mapping-method-attribute-invalid");
        if (methods.some(method => !METHODS.has(method)))
          issues.push("http-method-unresolved");
        return { paths: b.length ? b : a.length ? a : [""], methods };
      };
      for (const item of classAnnotations) {
        evidence.push(item.value.source, ...item.resolution.evidence);
        if (item.resolution.reason)
          issues.push(item.resolution.reason);
        if ([WEB + "RestController", "org.springframework.stereotype.Controller"].includes(item.resolution.name ?? "") && item.value.arguments.some(arg => arg.name !== "value"))
          issues.push("controller-attribute-unsupported");
        if (item.resolution.name && !([FEIGN, WEB + "RestController", WEB + "RequestMapping", WEB + "ResponseBody", "org.springframework.stereotype.Controller", "java.lang.Deprecated"].includes(item.resolution.name)))
          issues.push("class-annotation-conditions-unverified");
      }
      if (type.parents.length)
        issues.push("inherited-contract-not-covered");
      if (type.typeParameters.length)
        issues.push("generic-type-context-not-covered");
      if (facts.types.some(other => other !== type && semanticContains(other.source, type.source)))
        issues.push("nested-controller-context-not-covered");
      if (type.modifiers.includes("abstract") || direction === "client" && type.kind !== "INTERFACE" || direction === "provider" && type.kind !== "CLASS")
        issues.push("type-kind-not-instantiable");
      if (factsList.filter(group => group.serviceId === service.id).flatMap(group => group.types).filter(item => item.qualifiedName === type.qualifiedName).length !== 1)
        issues.push("type-symbol-ambiguous");
      const classMappings = mapping(classAnnotations);
      if (classMappings.length > 1)
        issues.push("multiple-class-mappings");
      let base = { paths: [""], methods: [] as string[] };
      if (classMappings.length === 1)
        base = parseMapping(classMappings[0]!.value, classMappings[0]!.resolution.name!);
      let prefix = "", environment = service.environment ?? null, target: string | null = null;
      if (direction === "provider" && (!environment || service.basePath === undefined || service.basePath === null))
        issues.push("service-http-context-not-declared");
      if (direction === "client") {
        if (feign!.value.arguments.some(arg => arg.expression.kind === "array"))
          issues.push("feign-scalar-attribute-array");
        if (classMappings.length)
          issues.push("feign-class-request-mapping-not-covered");
        const clients = config.clients.filter(client => client.fromService === service.id && client.symbol === type.qualifiedName);
        if (clients.length !== 1)
          issues.push(clients.length ? "client-mapping-ambiguous" : "client-mapping-missing");
        else {
          target = clients[0]!.toService;
          environment = clients[0]!.environment;
        }
        if (values(feign!.value, "url").some(url => url !== ""))
          issues.push("feign-url-not-bound");
        const prefixes = values(feign!.value, "path", [""]);
        if (prefixes.length !== 1)
          issues.push("feign-path-ambiguous");
        else
          prefix = prefixes[0]!;
        const names = [...values(feign!.value, "name"), ...values(feign!.value, "value")];
        if (!names.length || names.some(name=>!name.trim()))
          issues.push("feign-name-missing");
        if (new Set(names).size > 1)
          issues.push("feign-name-alias-conflict");
        if (value(feign!.value, "configuration"))
          issues.push("feign-custom-configuration-unverified");
        if (feign!.value.arguments.some(arg => !["name", "value", "path", "url", "contextId", "qualifiers", "primary", "dismiss404", "fallback", "fallbackFactory"].includes(arg.name)))
          issues.push("feign-attribute-unsupported");
      }
      const classIssues = [...issues], classEvidence = [...evidence];
      for (const method of type.methods) {
        check();
        issues.splice(0, issues.length, ...classIssues);
        evidence.splice(0, evidence.length, ...classEvidence, method.source);
        const annotations = ann(method.annotations), mappings = mapping(annotations);
        if (!mappings.length) {
          for (const item of annotations)
            gap(service.id, method.source.fileId, item.resolution.reason ?? "custom-method-annotation-not-covered");
          continue;
        }
        if (mappings.length !== 1)
          issues.push("multiple-method-mappings");
        if (method.modifiers.some(item => ["private", "protected", "static"].includes(item)))
          issues.push("method-dispatch-not-covered");
        if (method.typeParameters.length)
          issues.push("generic-method-context-not-covered");
        for (const item of annotations) {
          if (item.resolution.reason)
            issues.push(item.resolution.reason);
          else if (!mapping([item]).length && item.resolution.name !== WEB + "ResponseBody" && item.resolution.name !== "java.lang.Deprecated")
            issues.push("method-annotation-conditions-unverified");
        }
        for (const item of mappings) {
          const parsed = parseMapping(item.value, item.resolution.name!);
          const methods = parsed.methods.length ? base.methods.length ? parsed.methods.filter(method => base.methods.includes(method)) : parsed.methods : base.methods;
          if (!methods.length)
            issues.push("http-method-unresolved");
          for (const left of base.paths)
            for (const right of parsed.paths)
              for (const httpMethod of methods.length ? methods : ["UNKNOWN"]) {
                check();
                if (result.endpoints.length >= config.maxOperations) {
                  gap(service.id, type.source.fileId, "http-operation-budget");
                  continue;
                }
                const normalized = route(direction === "provider" ? service.basePath ?? "" : prefix, left, right);
                if (normalized === null)
                  issues.push("path-expression-unresolved");
                const body: Omit<ContractHttpEndpoint, "id"> = { serviceId: service.id, direction, symbol: type.qualifiedName, methodName: method.name, methodSignature: `(${method.parameterTypes.join(",")})${method.returnType}`,
                  httpMethod, path: normalized ?? "", environment, targetService: target, source: method.source, evidence: uniqueSources(evidence), eligible: issues.length === 0, gaps: [...new Set(issues)] };
                const endpoint: ContractHttpEndpoint = { id: hash(JSON.stringify(["java-http-v1", body])), ...body };
                result.endpoints.push(endpoint);
                for (const reason of endpoint.gaps)
                  gap(service.id, type.source.fileId, reason);
              }
        }
      }
    }
  }
  const providers = result.endpoints.filter(endpoint => endpoint.direction === "provider");
  for (const client of result.endpoints.filter(endpoint => endpoint.direction === "client")) {
    check();
    const candidates = providers.filter(provider => provider.serviceId === client.targetService && provider.environment === client.environment && provider.httpMethod === client.httpMethod && provider.path === client.path);
    const duplicateClient = result.endpoints.filter(other => other.direction === "client" && other.symbol === client.symbol && other.serviceId === client.serviceId && other.methodSignature === client.methodSignature && other.methodName === client.methodName && other.httpMethod === client.httpMethod && other.path === client.path).length > 1;
    const targetCoverage = result.coverage.filter(row => row.serviceId === client.targetService);
    const targetIncomplete = !targetCoverage.length || targetCoverage.some(row => row.status !== "parsed");
    const sourceIncomplete = result.coverage.filter(row => row.serviceId === client.serviceId).some(row => row.status !== "parsed");
    const reason = !client.eligible ? "client-ineligible" : sourceIncomplete ? "client-coverage-incomplete" : duplicateClient ? "client-method-ambiguous" : candidates.length > 1 ? "provider-ambiguous" : !candidates.length ? "provider-unresolved" : !candidates[0]!.eligible || targetIncomplete ? "provider-coverage-incomplete" : null;
    if (reason) {
      result.unresolved.push({ client: client.id, reason, candidates: candidates.map(item => item.id) });
      continue;
    }
    if (result.relations.length >= config.maxRelations) {
      result.unresolved.push({ client: client.id, reason: "http-relation-budget", candidates: [] });
      continue;
    }
    const body = { grade: "static-linked" as const, client: client.id, provider: candidates[0]!.id, environment: client.environment!, assumptions: ["explicit-client-service-environment-map", "static-annotation-and-constant-evidence", "classpath-and-runtime-not-verified"] };
    result.relations.push({ id: hash(JSON.stringify(body)), ...body });
  }
  for (const client of config.clients)
    if (!result.endpoints.some(endpoint => endpoint.direction === "client" && endpoint.serviceId === client.fromService && endpoint.symbol === client.symbol))
      result.limitations.push(`client-symbol-not-bound:${client.fromService}:${client.symbol}`);
  return result;
}
