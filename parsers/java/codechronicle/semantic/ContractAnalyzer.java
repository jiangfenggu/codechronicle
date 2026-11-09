package codechronicle.semantic;

import com.sun.source.tree.*;
import com.sun.source.util.JavacTask;
import com.sun.source.util.SourcePositions;
import com.sun.source.util.Trees;
import java.io.StringWriter;
import java.net.URI;
import java.util.*;
import javax.tools.*;

/**
 * 契约语法事实助手：只调用 JDK parse，不执行 analyze/generate、不加载 Spring 或业务 class。
 * 与语义调用图使用独立 action/result DTO。类型/注解仅记录语法身份，真实框架归属由主控保守核验。
 * 注解表达式转为固定 AST 子集；不能在这里执行 Java 表达式或用反射读取常量。
 */
final class ContractAnalyzer {
    private final int maxNodes;
    private final int maxDepth;
    private int nodes;
    private int messageVisits;
    private boolean messages;
    private final List<Map<String,Object>> messageCalls = new ArrayList<>();
    private List<Map<String,Object>> currentCalls;
    private final List<Map<String,Object>> messageOmissions = new ArrayList<>();
    private List<Map<String,Object>> currentOmissions;

    /** 方法与文件共用整批访问额度，失败之后不退款或继续领取新额度。 */
    private void accountMessageVisit() {
        if (++messageVisits > (long) maxNodes * 8) throw new IllegalArgumentException("message-total-visit-budget");
    }
    private SourcePositions positions;
    private CompilationUnitTree unit;
    private Source source;

    private ContractAnalyzer(int maxNodes, int maxDepth) { this.maxNodes = maxNodes; this.maxDepth = maxDepth; }

    /** 输入正文由 Node 在已有索引内选择；文件 URI 只是身份，不指向磁盘读取。 */
    private static final class Source extends SimpleJavaFileObject {
        final String id;
        final String text;
        Source(String id, String text) throws Exception {
            super(new URI("memory", null, "/" + id, null), Kind.SOURCE);
            this.id = id; this.text = text;
        }
        @Override public CharSequence getCharContent(boolean ignoreEncodingErrors) { return text; }
    }

    /** 不开放应用 classpath/sourcepath、处理器或任何输出入口；parse 不读取依赖。 */
    private static final class ParseFiles extends ForwardingJavaFileManager<StandardJavaFileManager> {
        ParseFiles(StandardJavaFileManager delegate) { super(delegate); }
        @Override public Iterable<JavaFileObject> list(Location location, String pkg, Set<JavaFileObject.Kind> kinds, boolean recurse) { return List.of(); }
        @Override public JavaFileObject getJavaFileForInput(Location location, String name, JavaFileObject.Kind kind) { return null; }
        @Override public FileObject getFileForInput(Location location, String pkg, String name) { return null; }
        @Override public JavaFileObject getJavaFileForOutput(Location location, String name, JavaFileObject.Kind kind, FileObject sibling) { throw new IllegalStateException("output-forbidden"); }
        @Override public FileObject getFileForOutput(Location location, String pkg, String name, FileObject sibling) { throw new IllegalStateException("output-forbidden"); }
        @Override public ClassLoader getClassLoader(Location location) { return null; }
    }

    /**
     * 有界输入输出；一个文件预算失败时丢弃该文件的半成品类型，但保留完整覆盖行。
     * @param input 经过 Node 范围选择的纯文本文件、语言级别和节点/深度预算
     * @return 独立版本的契约事实，不包含编译成功或运行时可达声明
     * @throws Exception 协议、JDK 版本、文件身份或解析器初始化无效时退出
     */
    static Map<String, Object> analyze(Map<String, Object> input) throws Exception {
        return analyze(input, false);
    }

    /** 新动作独立封装旧声明和消息事实；旧contracts-v1输出结构保持不变。 */
    static Map<String, Object> analyzeMessages(Map<String, Object> input) throws Exception {
        return analyze(input, true);
    }

    private static Map<String, Object> analyze(Map<String, Object> input, boolean messages) throws Exception {
        int level = Integer.parseInt(Json.text(input.get("languageLevel")));
        if ((level != 17 && level != 21) || Runtime.version().feature() < level) throw new IllegalArgumentException("language-level");
        ContractAnalyzer analyzer = new ContractAnalyzer(Json.integer(input.get("maxNodes"), 1, 200000), Json.integer(input.get("maxDepth"), 1, 64));
        if (!(input.get("files") instanceof List<?> entries) || entries.size() > 1000) throw new IllegalArgumentException("files");
        analyzer.messages = messages;
        List<Source> sources = new ArrayList<>(); Set<String> ids = new HashSet<>();
        for (Object raw : entries) {
            Map<String,Object> item = Json.object(raw); String id = Json.text(item.get("id"));
            if (!ids.add(id)) throw new IllegalArgumentException("duplicate-file");
            sources.add(new Source(id, Json.text(item.get("text"))));
        }
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        if (compiler == null) throw new IllegalStateException("jdk-required");
        DiagnosticCollector<JavaFileObject> diagnostics = new DiagnosticCollector<>();
        List<Map<String,Object>> files = new ArrayList<>(); List<Map<String,Object>> types = new ArrayList<>();
        try (StandardJavaFileManager standard = compiler.getStandardFileManager(diagnostics, Locale.ROOT, java.nio.charset.StandardCharsets.UTF_8);
             ParseFiles manager = new ParseFiles(standard)) {
            standard.setLocationFromPaths(StandardLocation.CLASS_PATH, List.of());
            standard.setLocationFromPaths(StandardLocation.SOURCE_PATH, List.of());
            JavacTask task = (JavacTask) compiler.getTask(new StringWriter(), manager, diagnostics,
                    List.of("-proc:none", "-implicit:none", "-source", String.valueOf(level), "-encoding", "UTF-8"), null, sources);
            List<CompilationUnitTree> units = new ArrayList<>(); task.parse().forEach(units::add);
            analyzer.positions = Trees.instance(task).getSourcePositions();
            Map<String,CompilationUnitTree> byUri = new HashMap<>(); units.forEach(unit -> byUri.put(unit.getSourceFile().toUri().toString(), unit));
            for (Source source : sources) {
                analyzer.source = source; analyzer.unit = byUri.get(source.toUri().toString());
                long errors = diagnostics.getDiagnostics().stream().filter(d -> d.getKind() == Diagnostic.Kind.ERROR && d.getSource() != null && d.getSource().toUri().equals(source.toUri())).count();
                List<Map<String,Object>> imports = new ArrayList<>(); List<Map<String,Object>> local = new ArrayList<>(); String status = "parsed";
                analyzer.currentCalls = new ArrayList<>();
                analyzer.currentOmissions = new ArrayList<>();
                String pkg = analyzer.unit == null || analyzer.unit.getPackageName() == null ? "" : analyzer.unit.getPackageName().toString();
                if (errors > 0 || analyzer.unit == null) status = "parse-error";
                else try {
                    for (ImportTree tree : analyzer.unit.getImports()) {
                        Map<String,Object> item = analyzer.range(tree); item.put("name", tree.getQualifiedIdentifier().toString()); item.put("isStatic", tree.isStatic()); imports.add(item);
                    }
                    for (Tree tree : analyzer.unit.getTypeDecls()) if (tree instanceof ClassTree type) analyzer.type(type, pkg, local, 0);
                } catch (IllegalArgumentException error) { status = "budget-excluded"; local.clear(); imports.clear(); analyzer.currentCalls.clear(); analyzer.currentOmissions.clear(); }
                analyzer.messageCalls.addAll(analyzer.currentCalls);
                analyzer.messageOmissions.addAll(analyzer.currentOmissions);
                types.addAll(local);
                files.add(Map.of("fileId", source.id, "packageName", pkg, "imports", imports, "status", status, "syntaxErrors", errors));
            }
        }
        Map<String,Object> declarations = Map.of("version", 1, "kind", "java-contract-facts", "types", types, "files", files);
        return messages ? Map.of("version", 1, "kind", "java-message-facts", "declarations", declarations,
                "calls", analyzer.messageCalls, "omissions", analyzer.messageOmissions, "visits", analyzer.messageVisits) : declarations;
    }

    /** 所有实体都绑定原始 UTF-16 区间，JDK 位置缺失或越界时不猜测。 */
    private Map<String,Object> range(Tree tree) {
        if (++nodes > maxNodes) throw new IllegalArgumentException("node-budget");
        long start = positions.getStartPosition(unit, tree), end = positions.getEndPosition(unit, tree);
        if (start < 0 || end <= start || end > source.text.length()) throw new IllegalArgumentException("source-position");
        Map<String,Object> result = new LinkedHashMap<>(); result.put("fileId",source.id); result.put("start",start); result.put("end",end); return result;
    }

    private List<String> modifiers(ModifiersTree tree) { return tree.getFlags().stream().map(value -> value.name().toLowerCase(Locale.ROOT)).sorted().toList(); }

    /**
     * 类型内只读取成员声明，不访问方法体中的本地类或匿名对象，避免把它们误当 HTTP bean。
     * @param tree 当前类型语法树
     * @param parent 包名或外部类型名，用于构造语法限定名
     * @param output 当前文件局部结果，文件失败时整体丢弃
     * @param depth 类型嵌套深度，不能递归超过配置预算
     */
    private void type(ClassTree tree, String parent, List<Map<String,Object>> output, int depth) {
        if (depth > maxDepth) throw new IllegalArgumentException("type-depth");
        String name = tree.getSimpleName().toString(); if (name.isEmpty()) return;
        String qualified = parent.isEmpty() ? name : parent + "." + name;
        Map<String,Object> item = range(tree); item.put("name",name); item.put("qualifiedName",qualified); item.put("kind",tree.getKind().name());
        item.put("modifiers",modifiers(tree.getModifiers())); item.put("annotations",annotations(tree.getModifiers()));
        item.put("typeParameters",tree.getTypeParameters().stream().map(value -> value.getName().toString()).toList());
        List<String> parents = new ArrayList<>(); if (tree.getExtendsClause() != null) parents.add(tree.getExtendsClause().toString());
        tree.getImplementsClause().forEach(value -> parents.add(value.toString())); item.put("parents",parents);
        List<Map<String,Object>> methods = new ArrayList<>(), fields = new ArrayList<>();
        for (Tree member : tree.getMembers()) {
            if (member instanceof MethodTree method && method.getReturnType() != null) {
                Map<String,Object> value = range(method); value.put("name",method.getName().toString());
                value.put("returnType",method.getReturnType().toString()); value.put("parameterTypes",method.getParameters().stream().map(param -> param.getType().toString()).toList());
                value.put("typeParameters",method.getTypeParameters().stream().map(param -> param.getName().toString()).toList());
                value.put("modifiers",modifiers(method.getModifiers())); value.put("annotations",annotations(method.getModifiers())); methods.add(value);
            } else if (member instanceof VariableTree field) {
                Map<String,Object> value = range(field); value.put("name",field.getName().toString()); value.put("type",field.getType().toString());
                value.put("modifiers",modifiers(field.getModifiers()));
                // 接口字段的 implicit static/final 通过 owning type.kind 在 Node 侧明确判断。
                value.put("initializer",field.getInitializer() == null ? null : expression(field.getInitializer(),0)); fields.add(value);
            }
        }
        item.put("methods",methods); item.put("fields",fields); output.add(item);
        if (messages) {
            Map<String,List<VariableTree>> fieldTrees = new LinkedHashMap<>();
            for (Tree member : tree.getMembers()) if (member instanceof VariableTree field)
                fieldTrees.computeIfAbsent(field.getName().toString(), ignored -> new ArrayList<>()).add(field);
            for (Tree member : tree.getMembers()) if (member instanceof MethodTree method && method.getReturnType() != null)
                currentCalls.addAll(MessageScanner.collect(qualified, method, fieldTrees, this::range,
                        expression -> expression(expression, 0), maxDepth, maxNodes * 8, this::accountMessageVisit));
            // 首批方法调用分析不能让构造/初始化中的行为从覆盖报告消失。
            // 这些上下文没有现成的v1方法声明，先保留精确原文缺口，后续扩展独立context DTO。
            for (Tree member : tree.getMembers()) {
                if (member instanceof MethodTree method && method.getReturnType() == null && containsMessageCall(method.getBody()))
                    omission(method, qualified, "constructor-body-not-covered");
                else if (member instanceof BlockTree block && containsMessageCall(block))
                    omission(block, qualified, "initializer-block-not-covered");
                else if (member instanceof VariableTree field && containsMessageCall(field.getInitializer()))
                    omission(field.getInitializer(), qualified, "field-initializer-not-covered");
            }
        }
        for (Tree member : tree.getMembers()) if (member instanceof ClassTree nested) type(nested,qualified,output,depth+1);
    }

    /** 未支持执行上下文仍保存来源，不把未遍历解释为没有发送。 */
    private void omission(Tree tree, String ownerType, String reason) {
        Map<String,Object> value = range(tree);
        value.put("ownerType", ownerType); value.put("reason", reason); currentOmissions.add(value);
    }

    /**
     * 初始化/构造上下文只观察有界候选，不给没有send的普通依赖注入构造器制造消息缺口。
     * 发现候选后仍保存整个未支持上下文，不能借这个轻量检查授予字段绑定或消息资格。
     */
    private boolean containsMessageCall(Tree tree) {
        final boolean[] found = { false };
        new com.sun.source.util.TreeScanner<Void,Integer>() {
            @Override public Void scan(Tree value, Integer depth) {
                if (value == null) return null;
                accountMessageVisit();
                if (depth > maxDepth) throw new IllegalArgumentException("message-context-depth");
                return super.scan(value, depth + 1);
            }
            @Override public Void visitMethodInvocation(MethodInvocationTree call, Integer depth) {
                String name = call.getMethodSelect() instanceof MemberSelectTree member ? member.getIdentifier().toString() : call.getMethodSelect().toString();
                if (name.equals("send") || name.equals("sendDefault")) found[0] = true;
                return super.visitMethodInvocation(call, depth);
            }
        }.scan(tree, 0);
        return found[0];
    }

    /** 注解名/属性仍是语法，不在缺依赖情况下伪造编译器符号绑定。 */
    private List<Map<String,Object>> annotations(ModifiersTree modifiers) {
        List<Map<String,Object>> values = new ArrayList<>();
        for (AnnotationTree annotation : modifiers.getAnnotations()) {
            Map<String,Object> value = range(annotation); value.put("name",annotation.getAnnotationType().toString());
            List<Map<String,Object>> args = new ArrayList<>();
            for (ExpressionTree argument : annotation.getArguments()) {
                String name = "value"; ExpressionTree expression = argument;
                if (argument instanceof AssignmentTree assignment) { name = assignment.getVariable().toString(); expression = assignment.getExpression(); }
                args.add(Map.of("name",name,"expression",expression(expression,0)));
            }
            value.put("arguments",args); values.add(value);
        }
        return values;
    }

    /** 仅导出白名单表达式 AST，不调用 Java 的值执行器；未知节点一律 unknown。 */
    private Map<String,Object> expression(ExpressionTree tree, int depth) {
        if (depth > maxDepth) throw new IllegalArgumentException("expression-depth");
        Map<String,Object> value = range(tree); String kind = "unknown"; Object scalar = null; List<Map<String,Object>> children = new ArrayList<>();
        if (tree instanceof LiteralTree literal) {
            Object actual = literal.getValue();
            if (actual instanceof String) {kind="string";scalar=actual;} else if (actual instanceof Boolean) {kind="boolean";scalar=actual;}
            // 路由不需要数值运算；保持 raw 数字文本避免跨语言舍入导致假常量。
            else if (actual instanceof Number || actual instanceof Character) {kind="number";scalar=tree.toString();}
        } else if (tree instanceof IdentifierTree || tree instanceof MemberSelectTree) {kind="name";scalar=tree.toString();}
        else if (tree instanceof BinaryTree binary && tree.getKind()==Tree.Kind.PLUS) {kind="concat";children.add(expression(binary.getLeftOperand(),depth+1));children.add(expression(binary.getRightOperand(),depth+1));}
        else if (tree instanceof ParenthesizedTree group) {kind="group";children.add(expression(group.getExpression(),depth+1));}
        // 注解的简写数组没有显式 type；new String[]{...} 是运行时数组创建，不认作注解常量。
        else if (tree instanceof NewArrayTree array && array.getType()==null && array.getInitializers()!=null) {kind="array";for(ExpressionTree child:array.getInitializers())children.add(expression(child,depth+1));}
        value.put("kind",kind); value.put("value",scalar); value.put("children",children); return value;
    }
}
