/**
 * 内置 JS/TS 静态图提供器，沿用已验收的 TypeScript 编译器绑定算法。
 * Java 对照：固定 Strategy；CompilerHost 只能读传入索引，不读配置、库、磁盘或仓库插件。
 */
import * as path from "node:path";
import * as ts from "typescript";
import { hash } from "../paths";
import { fileLanguageCapabilities, TYPESCRIPT_GRAPH_PROVIDER_ID } from "../../languages/registry";
import type { GraphConfig, ProjectIndex, SourceFile } from "../types";
import type { GraphContribution, GraphEdge, GraphNode, StaticGraphProvider } from "../graph-types";
export const TYPESCRIPT_GRAPH_PROVIDER_VERSION = `typescript-${ts.version}-indexed-host-v3`;
const supported = (file: SourceFile): boolean => fileLanguageCapabilities(file.path).staticGraph.providerId === TYPESCRIPT_GRAPH_PROVIDER_ID;
const nodeId = (file: string, name: string, pos: number): string => hash(`${file}\n${name}\n${pos}`).slice(0, 24);
function resolveImport(from: string, specifier: string, files: Map<string, SourceFile>): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const candidate = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
  if (candidate.split("/")[0] !== from.split("/")[0]) return undefined;
  const roots = [candidate];
  if (/\.mjs$/.test(candidate)) roots.push(candidate.replace(/\.mjs$/, ".mts"));
  else if (/\.cjs$/.test(candidate)) roots.push(candidate.replace(/\.cjs$/, ".cts"));
  else if (/\.jsx?$/.test(candidate)) roots.push(candidate.replace(/\.jsx?$/, ".ts"), candidate.replace(/\.jsx?$/, ".tsx"));
  for (const root of roots) for (const suffix of ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", "/index.ts", "/index.js"]) {
    if (files.has(root + suffix)) return "/" + root + suffix;
  }
  return undefined;
}

/**
 * 从明确索引构造 JS/TS 静态绑定图，保留既有相对导入及调用算法。
 * @param index 仅包含本次可读文件的索引；CompilerHost 不读取磁盘、tsconfig、库或插件。
 * @param config 编排层已经分配的文件、节点及边预算。
 * @returns 统一节点、边及逐文件语法诊断；动态调用和未解析导入明确计数。
 * @throws 编译器异常时抛错，不把异常误报成语言不支持。
 */
export function buildTypeScriptGraph(index: ProjectIndex, config: GraphConfig): GraphContribution {
  const eligible = index.files.filter(supported);
  const selected = config.enabled ? eligible.slice(0, config.maxFiles) : [];
  const files = new Map(selected.map((file) => [file.id, file]));
  const graph: GraphContribution = { nodes: [], edges: [], fileDiagnostics: [],
    coverage: { supportedFiles: eligible.length, analyzedFiles: selected.length, unsupportedFiles: index.files.filter((f) => f.kind === "code" && !supported(f)).map((f) => f.id),
      unresolvedImports: 0, unresolvedCalls: 0, parseErrors: 0, limitations: ["Static binding is not a runtime call trace", "Only indexed relative JS/TS modules are resolved; aliases, external libraries and other languages are not resolved"] } };
  if (!config.enabled) { graph.coverage.limitations.push("Graph disabled by operator"); return graph; }
  if (eligible.length > selected.length) graph.coverage.limitations.push("Graph file limit reached");
  const sourceFiles = new Map<string, ts.SourceFile>();
  const host: ts.CompilerHost = {
    getSourceFile: (name, languageVersion) => {
      const file = files.get(name.replace(/^\//, "")); if (!file) return undefined;
      if (!sourceFiles.has(name)) sourceFiles.set(name, ts.createSourceFile(name, file.text, languageVersion, true));
      return sourceFiles.get(name);
    },
    getDefaultLibFileName: () => "/__no_library__.d.ts", writeFile: () => {}, getCurrentDirectory: () => "/",
    getDirectories: () => [], fileExists: (name) => files.has(name.replace(/^\//, "")),
    readFile: (name) => files.get(name.replace(/^\//, ""))?.text, getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    resolveModuleNames: (names, containing) => names.map((name) => {
      const resolvedFileName = resolveImport(containing.replace(/^\//, ""), name, files);
      return resolvedFileName ? { resolvedFileName, isExternalLibraryImport: false } : undefined;
    }),
  };
  // 注册表已限定实际 JS/TS 文件；允许编译器接收大写后缀，避免它跳过 .TS/.JS 后造成来源缺失。
  const program = ts.createProgram(selected.map((f) => "/" + f.id), { noLib: true, noEmit: true, allowJs: true, allowNonTsExtensions: true, checkJs: true, target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext, skipLibCheck: true, noResolve: false, types: [] }, host);
  const checker = program.getTypeChecker();
  const fileNodes = new Map<string, GraphNode>(); const declarations = new Map<ts.Node, GraphNode>();
  const addNode = (node: GraphNode) => {
    if (graph.nodes.length >= config.maxNodes) return undefined;
    graph.nodes.push(node); return node;
  };
  for (const file of selected) {
    const sf = program.getSourceFile("/" + file.id)!;
    const errors = program.getSyntacticDiagnostics(sf).length;
    graph.coverage.parseErrors += errors;
    graph.fileDiagnostics.push({ fileId: file.id, parseErrors: errors });
    const fileNode = addNode({ id: nodeId(file.id, "file", 0), kind: "file", file: file.id, name: file.path,
      startLine: 1, endLine: file.text.split(/\r?\n/).length, hash: file.hash });
    if (fileNode) fileNodes.set(file.id, fileNode);
    const visit = (node: ts.Node) => {
      if (ts.isFunctionLike(node) && "body" in node && node.body) {
        const named = node as ts.FunctionLikeDeclaration;
        const name = named.name?.getText(sf) ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(sf) : "<anonymous>");
        const symbol = addNode({ id: nodeId(file.id, name, node.getStart(sf)), kind: "symbol", file: file.id, name,
          startLine: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          endLine: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1, hash: file.hash });
        if (symbol) declarations.set(node, symbol);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  const seen = new Set<string>();
  const addEdge = (edge: GraphEdge) => {
    const key = JSON.stringify(edge); if (seen.has(key)) return;
    if (graph.edges.length < config.maxEdges) { graph.edges.push(edge); seen.add(key); }
  };
  const implementation = (declaration: ts.Declaration): GraphNode | undefined => {
    if (declarations.has(declaration)) return declarations.get(declaration);
    if (ts.isVariableDeclaration(declaration) && declaration.initializer &&
      (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) return declarations.get(declaration.initializer);
    if (ts.isClassDeclaration(declaration)) {
      const constructor = declaration.members.find((member) => ts.isConstructorDeclaration(member) && !!member.body);
      if (constructor) return declarations.get(constructor);
    }
    return undefined;
  };
  for (const file of selected) {
    const sf = program.getSourceFile("/" + file.id)!; const fileNode = fileNodes.get(file.id); if (!fileNode) continue;
    const visit = (node: ts.Node) => {
      const position = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      const line = position.line + 1; const column = position.character + 1;
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveImport(file.id, node.moduleSpecifier.text, files);
        const to = target ? fileNodes.get(target.slice(1)) : undefined;
        if (to) addEdge({ from: fileNode.id, to: to.id, file: file.id, line, column, kind: "imports", resolution: "static-binding" });
        else graph.coverage.unresolvedImports++;
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          ts.isIdentifier(node.expression) && node.expression.text === "require" && !checker.getSymbolAtLocation(node.expression)?.declarations?.length)) {
          const specifier = node.arguments[0];
          const target = specifier && ts.isStringLiteral(specifier) ? resolveImport(file.id, specifier.text, files) : undefined;
          const to = target ? fileNodes.get(target.slice(1)) : undefined;
          if (to) addEdge({ from: fileNode.id, to: to.id, file: file.id, line, column, kind: "imports", resolution: "static-binding" });
          else graph.coverage.unresolvedImports++;
          ts.forEachChild(node, visit); return;
        }
        const expression = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
        let symbol = ts.isIdentifier(expression) ? checker.getSymbolAtLocation(expression) : undefined;
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        const targets = symbol?.declarations?.map(implementation).filter((v): v is GraphNode => !!v) ?? [];
        // Parameters, arbitrary function values, dynamic properties and interface signatures are unresolved.
        const to = targets.length === 1 ? targets[0] : undefined;
        const owner = ts.findAncestor(node.parent, (parent) => declarations.has(parent));
        const from = owner ? declarations.get(owner)! : fileNode;
        if (to) addEdge({ from: from.id, to: to.id, kind: "calls", file: file.id, line, column, resolution: "static-binding" });
        else graph.coverage.unresolvedCalls++;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  if (graph.nodes.length >= config.maxNodes) graph.coverage.limitations.push("Graph node limit reached");
  if (graph.edges.length >= config.maxEdges) graph.coverage.limitations.push("Graph edge limit reached");
  return graph;
}

/** 应用固定注册的提供器，不接受配置或仓库提供的可执行实现。 */
export const TYPESCRIPT_GRAPH_PROVIDER: StaticGraphProvider = Object.freeze({
  id: TYPESCRIPT_GRAPH_PROVIDER_ID, version: TYPESCRIPT_GRAPH_PROVIDER_VERSION,
  supports: supported, analyze: buildTypeScriptGraph,
});
