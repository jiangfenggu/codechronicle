package codechronicle.semantic;

import com.sun.source.tree.*;
import com.sun.source.util.JavacTask;
import com.sun.source.util.TreePath;
import com.sun.source.util.TreePathScanner;
import com.sun.source.util.Trees;
import java.io.IOException;
import java.io.StringWriter;
import java.net.URI;
import java.util.*;
import javax.lang.model.element.*;
import javax.tools.*;

/**
 * 使用 JDK 的语法树和符号归属分析有限源码，绝不调用 generate()/call() 生成业务 class。
 * 每个仓库单独归属，避免两个仓库同名 package/class 被错误拼成一个 Java 项目。
 * 缺失依赖、语法错误和虚调用均保留边界；只有实际符号绑定到输入声明时才建立确定关系。
 */
final class Analyzer {
    private final List<Map<String, Object>> nodes = new ArrayList<>();
    private final List<Map<String, Object>> edges = new ArrayList<>();
    private final List<Map<String, Object>> unresolved = new ArrayList<>();
    private final List<Map<String, Object>> coverage = new ArrayList<>();
    private final Set<String> limitations = new LinkedHashSet<>();
    private final Set<String> edgeKeys = new HashSet<>();
    private final int maxNodes;
    private final int maxEdges;

    private Analyzer(int maxNodes, int maxEdges) { this.maxNodes = maxNodes; this.maxEdges = maxEdges; }

    /** 验证内存输入并按仓库隔离编译器上下文；不读取目标项目目录。 */
    static Map<String, Object> analyze(Map<String, Object> input) throws Exception {
        int level = Integer.parseInt(Json.text(input.get("languageLevel")));
        if ((level != 17 && level != 21) || Runtime.version().feature() < level) throw new IllegalArgumentException("language-level");
        Analyzer analyzer = new Analyzer(Json.integer(input.get("maxNodes"), 0, 200000),
                Json.integer(input.get("maxEdges"), 0, 500000));
        if (!(input.get("files") instanceof List<?> entries) || entries.size() > 20000) throw new IllegalArgumentException("files");
        Map<String, List<Source>> repositories = new LinkedHashMap<>();
        Set<String> ids = new HashSet<>();
        for (Object entry : entries) {
            Map<String, Object> file = Json.object(entry);
            Source source = new Source(Json.text(file.get("id")), Json.text(file.get("text")));
            if (!ids.add(source.id)) throw new IllegalArgumentException("duplicate-source");
            repositories.computeIfAbsent(Json.text(file.get("repo")), key -> new ArrayList<>()).add(source);
        }
        for (List<Source> files : repositories.values()) analyzer.repository(files, level);
        return Map.of("nodes", analyzer.nodes, "edges", analyzer.edges, "unresolved", analyzer.unresolved,
                "files", analyzer.coverage, "limitations", new ArrayList<>(analyzer.limitations));
    }

    /** 将字符串伪装成编译器可读的文件对象；URI 仅为身份标识，openInputStream 不访问磁盘。 */
    private static final class Source extends SimpleJavaFileObject {
        final String id;
        final String text;

        Source(String id, String text) throws Exception {
            super(new URI("memory", null, "/" + id, null), Kind.SOURCE);
            this.id = id; this.text = text;
        }
        @Override public CharSequence getCharContent(boolean ignoreEncodingErrors) { return text; }
        @Override public String getName() { return id; }
    }

    /**
     * 文件管理器仅允许 JDK 平台类型与已经传入的 compilation units。
     * 隔断默认 classpath/sourcepath，防止 javac 顺手读取工作目录、用户模块或注解处理器。
     */
    private static final class MemoryFiles extends ForwardingJavaFileManager<StandardJavaFileManager> {
        MemoryFiles(StandardJavaFileManager delegate) { super(delegate); }
        private boolean platform(Location location) {
            return location == StandardLocation.PLATFORM_CLASS_PATH || location == StandardLocation.SYSTEM_MODULES
                    || location.getName().startsWith("SYSTEM_MODULES[");
        }
        @Override public boolean hasLocation(Location location) { return platform(location) && super.hasLocation(location); }
        @Override public Iterable<JavaFileObject> list(Location location, String packageName, Set<JavaFileObject.Kind> kinds, boolean recurse) throws IOException {
            return platform(location) ? super.list(location, packageName, kinds, recurse) : List.of();
        }
        @Override public JavaFileObject getJavaFileForInput(Location location, String name, JavaFileObject.Kind kind) throws IOException {
            return platform(location) ? super.getJavaFileForInput(location, name, kind) : null;
        }
        @Override public FileObject getFileForInput(Location location, String packageName, String name) throws IOException {
            return platform(location) ? super.getFileForInput(location, packageName, name) : null;
        }
        @Override public JavaFileObject getJavaFileForOutput(Location location, String name, JavaFileObject.Kind kind, FileObject sibling) {
            throw new IllegalStateException("output-forbidden");
        }
        @Override public FileObject getFileForOutput(Location location, String packageName, String name, FileObject sibling) {
            throw new IllegalStateException("output-forbidden");
        }
        @Override public ClassLoader getClassLoader(Location location) { return null; }
    }

    /** 在一个编译器上下文完成两遍扫描：先建立全部声明，再连接引用，避免文件顺序影响绑定。 */
    private void repository(List<Source> files, int level) throws Exception {
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        if (compiler == null) throw new IllegalStateException("jdk-required");
        DiagnosticCollector<JavaFileObject> diagnostics = new DiagnosticCollector<>();
        try (StandardJavaFileManager standard = compiler.getStandardFileManager(diagnostics, Locale.ROOT, java.nio.charset.StandardCharsets.UTF_8);
             MemoryFiles manager = new MemoryFiles(standard)) {
            standard.setLocationFromPaths(StandardLocation.CLASS_PATH, List.of());
            standard.setLocationFromPaths(StandardLocation.SOURCE_PATH, List.of());
            List<String> options = List.of("-proc:none", "-implicit:none", "-source", String.valueOf(level),
                    "-target", String.valueOf(level), "-Xlint:none", "-Xmaxerrs", "100000", "-encoding", "UTF-8");
            JavacTask task = (JavacTask) compiler.getTask(new StringWriter(), manager, diagnostics, options, null, files);
            List<CompilationUnitTree> units = new ArrayList<>();
            task.parse().forEach(units::add);
            Map<String, Integer> parseErrors = counts(diagnostics.getDiagnostics());
            int parseCount = diagnostics.getDiagnostics().size();
            // analyze 只归属符号；不调用 generate，因此业务静态初始化、方法和处理器均不会执行。
            task.analyze();
            Map<String, Integer> bindingErrors = counts(diagnostics.getDiagnostics().subList(parseCount, diagnostics.getDiagnostics().size()));
            Trees trees = Trees.instance(task);
            Map<Tree, String> declarations = new IdentityHashMap<>();
            Map<Element, String> symbols = new HashMap<>();
            Map<String, Source> sources = new HashMap<>();
            files.forEach(file -> sources.put(file.toUri().toString(), file));
            Map<String, String> fileNodes = new HashMap<>();
            for (Source file : files) fileNodes.put(file.id, addNode("file", file.id, file.id, file.id, null, file, 0, file.text.length()));
            for (CompilationUnitTree unit : units) {
                Source file = sources.get(unit.getSourceFile().toUri().toString());
                new TreePathScanner<Void, Void>() {
                    private String owner() {
                        for (TreePath current = getCurrentPath().getParentPath(); current != null; current = current.getParentPath()) {
                            String found = declarations.get(current.getLeaf());
                            if (found != null) return found;
                        }
                        return fileNodes.get(file.id);
                    }
                    private void declare(Tree tree, String kind, String name) {
                        long start = trees.getSourcePositions().getStartPosition(unit, tree);
                        long end = trees.getSourcePositions().getEndPosition(unit, tree);
                        if (start < 0 || end < start || end > file.text.length() || name.isEmpty()) return;
                        Element element = trees.getElement(getCurrentPath());
                        String qualified = element instanceof TypeElement type ? type.getQualifiedName().toString()
                                : element == null ? name : element.getEnclosingElement().toString() + "#" + name;
                        String signature = element == null ? name : element.asType().toString();
                        String parent = owner();
                        String key = addNode(kind, name, qualified, signature, parent, file, start, end);
                        if (key == null) return;
                        declarations.put(tree, key);
                        if (element != null) symbols.put(element, key);
                        if (parent != null) addEdge("declares", parent, key, file, start, end, "syntax-reference");
                    }
                    @Override public Void visitClass(ClassTree tree, Void unused) {
                        declare(tree, "type", tree.getSimpleName().toString());
                        return super.visitClass(tree, unused);
                    }
                    @Override public Void visitMethod(MethodTree tree, Void unused) {
                        declare(tree, tree.getReturnType() == null ? "constructor" : "method", tree.getName().toString());
                        return super.visitMethod(tree, unused);
                    }
                    @Override public Void visitVariable(VariableTree tree, Void unused) {
                        Element element = trees.getElement(getCurrentPath());
                        if (element != null && (element.getKind().isField())) declare(tree, "field", tree.getName().toString());
                        return super.visitVariable(tree, unused);
                    }
                }.scan(unit, null);
            }
            for (CompilationUnitTree unit : units) {
                Source file = sources.get(unit.getSourceFile().toUri().toString());
                int syntax = parseErrors.getOrDefault(file.id, 0), binding = bindingErrors.getOrDefault(file.id, 0);
                if (syntax == 0) new TreePathScanner<Void, Void>() {
                    /**
                     * 选择同时是语法祖先且实际包含引用源码范围的声明。
                     * <p>javac会给record紧凑构造器补出参数，其位置仍指向record头部。
                     * 因而AST祖先不必包含源码位置；此时继续寻找record类型，不能把头部引用挂到构造器体。
                     * @param start 引用在原文中的起始UTF-16偏移
                     * @param end 引用在原文中的结束偏移（开区间）
                     * @return 最近的实际包含者；预算未创建声明时回落到文件节点
                     */
                    private String owner(long start, long end) {
                        for (TreePath current = getCurrentPath(); current != null; current = current.getParentPath()) {
                            String found = declarations.get(current.getLeaf());
                            if (found != null) {
                                Map<String, Object> candidate = nodes.get(Integer.parseInt(found.substring(1)));
                                if (((Number) candidate.get("start")).longValue() <= start
                                        && ((Number) candidate.get("end")).longValue() >= end) return found;
                            }
                        }
                        return fileNodes.get(file.id);
                    }
                    private void connect(Tree expression, TreePath targetPath, String kind, boolean dispatch) {
                        long start = trees.getSourcePositions().getStartPosition(unit, expression);
                        long end = trees.getSourcePositions().getEndPosition(unit, expression);
                        if (start < 0 || end < start || end > file.text.length()) return;
                        Element target = trees.getElement(targetPath);
                        String targetKey = symbols.get(target), from = owner(start, end);
                        String targetFile = targetKey == null ? null : (String) nodes.get(Integer.parseInt(targetKey.substring(1))).get("fileId");
                        if (binding > 0 || targetFile != null && (parseErrors.getOrDefault(targetFile, 0) > 0 || bindingErrors.getOrDefault(targetFile, 0) > 0)) {
                            missing(file, start, end, "binding-diagnostic"); return;
                        }
                        if (targetKey == null) { missing(file, start, end, target == null ? "unresolved-symbol" : "external-target"); return; }
                        if (from == null) { missing(file, start, end, "node-budget"); return; }
                        boolean virtual = dispatch && target instanceof ExecutableElement method && method.getKind() != ElementKind.CONSTRUCTOR
                                && !method.getModifiers().contains(Modifier.STATIC) && !method.getModifiers().contains(Modifier.PRIVATE)
                                && !method.getModifiers().contains(Modifier.FINAL)
                                && !method.getEnclosingElement().getModifiers().contains(Modifier.FINAL);
                        addEdge(kind, from, targetKey, file, start, end, virtual ? "possible-dispatch" : "static-binding");
                    }
                    @Override public Void visitMethodInvocation(MethodInvocationTree tree, Void unused) {
                        connect(tree, new TreePath(getCurrentPath(), tree.getMethodSelect()), "calls", true);
                        return super.visitMethodInvocation(tree, unused);
                    }
                    @Override public Void visitNewClass(NewClassTree tree, Void unused) {
                        connect(tree, getCurrentPath(), "calls", false);
                        return super.visitNewClass(tree, unused);
                    }
                    @Override public Void visitMemberReference(MemberReferenceTree tree, Void unused) {
                        connect(tree, getCurrentPath(), "references", true);
                        return super.visitMemberReference(tree, unused);
                    }
                    @Override public Void visitClass(ClassTree tree, Void unused) {
                        if (tree.getExtendsClause() != null) connect(tree.getExtendsClause(), new TreePath(getCurrentPath(), tree.getExtendsClause()), "extends", false);
                        for (Tree contract : tree.getImplementsClause()) connect(contract, new TreePath(getCurrentPath(), contract), "implements", false);
                        return super.visitClass(tree, unused);
                    }
                    @Override public Void visitImport(ImportTree tree, Void unused) {
                        connect(tree, new TreePath(getCurrentPath(), tree.getQualifiedIdentifier()), "imports", false);
                        return super.visitImport(tree, unused);
                    }
                    @Override public Void visitIdentifier(IdentifierTree tree, Void unused) {
                        Element element = trees.getElement(getCurrentPath());
                        if (element != null && (element.getKind().isField() || element instanceof TypeElement)) connect(tree, getCurrentPath(), "references", false);
                        return super.visitIdentifier(tree, unused);
                    }
                    @Override public Void visitMemberSelect(MemberSelectTree tree, Void unused) {
                        Element element = trees.getElement(getCurrentPath());
                        if (element != null && element.getKind().isField()) connect(tree, getCurrentPath(), "references", false);
                        return super.visitMemberSelect(tree, unused);
                    }
                }.scan(unit, null);
                coverage.add(Map.of("fileId", file.id, "syntaxErrors", syntax, "bindingErrors", binding,
                        "omissions", new ArrayList<>(limitations)));
            }
        }
    }

    /** 只统计固定严重性与文件 ID，不输出 compiler.getMessage 中可能包含的项目正文。 */
    private static Map<String, Integer> counts(List<Diagnostic<? extends JavaFileObject>> diagnostics) {
        Map<String, Integer> result = new HashMap<>();
        for (Diagnostic<? extends JavaFileObject> diagnostic : diagnostics) {
            if (diagnostic.getKind() == Diagnostic.Kind.ERROR && diagnostic.getSource() != null) {
                result.merge(diagnostic.getSource().getName(), 1, Integer::sum);
            }
        }
        return result;
    }

    /** 节点预算在分配前检查；key 只是本进程局部引用，最终稳定 ID 由 Node 验证后计算。 */
    private String addNode(String kind, String name, String qualified, String signature, String parent, Source file, long start, long end) {
        if (nodes.size() >= maxNodes) { limitations.add("node-budget"); return null; }
        String key = "n" + nodes.size();
        Map<String, Object> node = new LinkedHashMap<>();
        node.put("key", key); node.put("kind", kind); node.put("name", name); node.put("qualifiedName", qualified);
        node.put("signature", signature); node.put("parent", parent); node.put("fileId", file.id);
        node.put("start", start); node.put("end", end); nodes.add(node); return key;
    }

    private void addEdge(String kind, String from, String to, Source file, long start, long end, String resolution) {
        String unique = String.join(":", kind, from, to, file.id, String.valueOf(start), String.valueOf(end));
        if (!edgeKeys.add(unique)) return;
        if (edges.size() >= maxEdges) { limitations.add("edge-budget"); return; }
        edges.add(Map.of("kind", kind, "from", from, "to", to, "fileId", file.id,
                "start", start, "end", end, "resolution", resolution));
    }

    /** 未解决项同样有预算，防止动态或损坏源码无限放大失败报告。 */
    private void missing(Source file, long start, long end, String reason) {
        if (unresolved.size() >= Math.max(100, maxEdges)) { limitations.add("unresolved-budget"); return; }
        unresolved.add(Map.of("fileId", file.id, "start", start, "end", end, "reason", reason));
    }
}
