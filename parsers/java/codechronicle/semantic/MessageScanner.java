package codechronicle.semantic;

import com.sun.source.tree.*;
import com.sun.source.util.TreeScanner;
import java.util.*;
import java.util.function.Function;

/**
 * 仅采集方法体中的消息候选调用与词法 receiver 事实，不判断 Spring 或 broker 身份。
 * <p>这是固定 JDK parse 的遍历器：不执行表达式，不查 classpath，不把名称相同当成同一个字段。</p>
 * <p>每个方法有独立作用域栈。Node 后续仍须核验声明、import、常量、通道和双边来源。</p>
 */
final class MessageScanner extends TreeScanner<Void, Integer> {
    private final String ownerType;
    private final MethodTree ownerMethod;
    private final Map<String, List<VariableTree>> fields;
    private final Function<Tree, Map<String, Object>> source;
    private final Function<ExpressionTree, Map<String, Object>> expression;
    private final int maxDepth;
    private final int maxVisits;
    private final Runnable accountVisit;
    private int visits;
    private int nestedClassDepth;
    private int uncertainFlowDepth;
    private final Deque<Map<String, VariableTree>> scopes = new ArrayDeque<>();
    private final Set<String> patternNames = new HashSet<>();
    private final List<Map<String, Object>> calls = new ArrayList<>();

    /**
     * 创建单方法遍历器，外部提供带共享节点预算的来源/表达式构造器。
     * @param ownerType 当前命名类型的语法限定名
     * @param method 顶层成员方法，调用锚点须包含在其源码范围内
     * @param fields 当前类型声明的全部同名字段，保留重复而不覆盖
     * @param source 原始UTF-16位置构造器，负责拒绝无效区间并计费
     * @param expression 固定表达式AST构造器，不负责执行表达式
     * @param maxDepth AST递归硬上限
     * @param maxVisits 本次遍历节点上限，超限抛错让调用方保留覆盖失败
     * @param accountVisit 整批共享访问计费，每个方法不能重复领取完整预算
     */
    private MessageScanner(String ownerType, MethodTree method, Map<String, List<VariableTree>> fields,
            Function<Tree, Map<String, Object>> source,
            Function<ExpressionTree, Map<String, Object>> expression, int maxDepth, int maxVisits, Runnable accountVisit) {
        this.ownerType = ownerType;
        this.ownerMethod = method;
        this.fields = fields;
        this.source = source;
        this.expression = expression;
        this.maxDepth = maxDepth;
        this.maxVisits = maxVisits;
        this.accountVisit = accountVisit;
    }

    /**
     * 遍历单个方法，不扫描其他成员或磁盘文件。
     * @return 保留源码顺序的候选调用，空列表只说明本方法支持遍历范围内没有候选
     * @throws IllegalArgumentException 节点/深度/来源预算失效，不能把半份结果发布为完整文件
     */
    static List<Map<String, Object>> collect(String ownerType, MethodTree method,
            Map<String, List<VariableTree>> fields, Function<Tree, Map<String, Object>> source,
            Function<ExpressionTree, Map<String, Object>> expression, int maxDepth, int maxVisits, Runnable accountVisit) {
        MessageScanner scanner = new MessageScanner(ownerType, method, fields, source, expression, maxDepth, maxVisits, accountVisit);
        scanner.scopes.push(new LinkedHashMap<>());
        method.getParameters().forEach(scanner::declare);
        // 模式变量可以在否定判断的提前return之后继续有效；仅if分支入栈无法证明后续receiver。
        // 首批记录整个方法出现的模式名字，所有同名裸receiver保持流作用域未知，this字段仍可绑定。
        scanner.hasPattern(method.getBody());
        scanner.scan(method.getBody(), 0);
        return scanner.calls;
    }

    /** 每个AST节点都消耗访问预算；仅调用节点计费会漏掉庞大无调用方法体。 */
    @Override public Void scan(Tree tree, Integer depth) {
        if (tree == null) return null;
        accountVisit.run();
        if (depth > maxDepth || ++visits > maxVisits) throw new IllegalArgumentException("message-visit-budget");
        return super.scan(tree, depth + 1);
    }

    /** 局部变量从其声明处进入当前作用域，不能偷用同名字段。 */
    private void declare(VariableTree variable) { scopes.peek().put(variable.getName().toString(), variable); }

    /** 最近的词法声明优先；返回其实际源码锚点供后续独立核对。 */
    private VariableTree local(String name) {
        for (Map<String, VariableTree> scope : scopes) if (scope.containsKey(name)) return scope.get(name);
        return null;
    }

    /** 普通块内局部变量在离开块后不再遮蔽字段。 */
    @Override public Void visitBlock(BlockTree block, Integer depth) {
        scopes.push(new LinkedHashMap<>());
        try { return super.visitBlock(block, depth); }
        finally { scopes.pop(); }
    }

    @Override public Void visitVariable(VariableTree variable, Integer depth) {
        declare(variable);
        // 类型/注解不会产生方法体send事实；初始化表达式内的调用仍然读取。
        return scan(variable.getInitializer(), depth);
    }

    /** for初始化声明只在该循环有效，不能污染后面的同名字段引用。 */
    @Override public Void visitForLoop(ForLoopTree loop, Integer depth) {
        scopes.push(new LinkedHashMap<>());
        try { return super.visitForLoop(loop, depth); }
        finally { scopes.pop(); }
    }

    /** 增强for的迭代表达式在循环变量进入作用域之前求值。 */
    @Override public Void visitEnhancedForLoop(EnhancedForLoopTree loop, Integer depth) {
        scan(loop.getExpression(), depth);
        scopes.push(new LinkedHashMap<>());
        try { declare(loop.getVariable()); return scan(loop.getStatement(), depth); }
        finally { scopes.pop(); }
    }

    @Override public Void visitCatch(CatchTree clause, Integer depth) {
        scopes.push(new LinkedHashMap<>());
        try { declare(clause.getParameter()); return scan(clause.getBlock(), depth); }
        finally { scopes.pop(); }
    }

    /** 资源变量只属于资源/try体；catch/finally不能继承它们。 */
    @Override public Void visitTry(TryTree statement, Integer depth) {
        scopes.push(new LinkedHashMap<>());
        try { scan(statement.getResources(), depth); scan(statement.getBlock(), depth); }
        finally { scopes.pop(); }
        scan(statement.getCatches(), depth);
        return scan(statement.getFinallyBlock(), depth);
    }

    @Override public Void visitLambdaExpression(LambdaExpressionTree lambda, Integer depth) {
        scopes.push(new LinkedHashMap<>());
        try { lambda.getParameters().forEach(this::declare); return scan(lambda.getBody(), depth); }
        finally { scopes.pop(); }
    }

    /**
     * 本地/匿名类有自己的this与成员作用域，不能借用外部bean字段。
     * 仍观察内部候选调用，但明确标记未解析上下文，不伪装“这个文件没有消息调用”。
     */
    @Override public Void visitClass(ClassTree type, Integer depth) {
        nestedClassDepth++;
        scopes.push(new LinkedHashMap<>());
        try { return super.visitClass(type, depth); }
        finally { scopes.pop(); nestedClassDepth--; }
    }

    /** 成员方法只可能来自上面的本地/匿名类；参数在它自己的作用域里。 */
    @Override public Void visitMethod(MethodTree method, Integer depth) {
        scopes.push(new LinkedHashMap<>());
        try { method.getParameters().forEach(this::declare); return scan(method.getBody(), depth); }
        finally { scopes.pop(); }
    }

    /**
     * JDK17的模式变量具有流敏感作用域；首批不猜复杂布尔表达式的支配关系。
     * 遇到包含binding pattern的控制结构时，该结构内未加this的receiver保持unknown。
     */
    private boolean hasPattern(Tree tree) {
        if (tree == null) return false;
        final boolean[] found = { false };
        new TreeScanner<Void, Integer>() {
            @Override public Void scan(Tree node, Integer depth) {
                if (node == null) return null;
                accountVisit.run();
                if (depth > maxDepth || ++visits > maxVisits) throw new IllegalArgumentException("message-pattern-budget");
                return super.scan(node, depth + 1);
            }
            @Override public Void visitBindingPattern(BindingPatternTree pattern, Integer depth) {
                patternNames.add(pattern.getVariable().getName().toString()); found[0] = true; return null;
            }
        }.scan(tree, 0);
        return found[0];
    }

    @Override public Void visitIf(IfTree statement, Integer depth) {
        boolean uncertain = hasPattern(statement.getCondition());
        if (uncertain) uncertainFlowDepth++;
        try { return super.visitIf(statement, depth); }
        finally { if (uncertain) uncertainFlowDepth--; }
    }

    @Override public Void visitWhileLoop(WhileLoopTree loop, Integer depth) {
        boolean uncertain = hasPattern(loop.getCondition());
        if (uncertain) uncertainFlowDepth++;
        try { return super.visitWhileLoop(loop, depth); }
        finally { if (uncertain) uncertainFlowDepth--; }
    }

    /** switch表达式/模式的流作用域首批保持未知，不从外层同名字段推断。 */
    @Override public Void visitSwitch(SwitchTree statement, Integer depth) {
        uncertainFlowDepth++;
        scopes.push(new LinkedHashMap<>());
        try { return super.visitSwitch(statement, depth); }
        finally { scopes.pop(); uncertainFlowDepth--; }
    }

    @Override public Void visitSwitchExpression(SwitchExpressionTree statement, Integer depth) {
        uncertainFlowDepth++;
        scopes.push(new LinkedHashMap<>());
        try { return super.visitSwitchExpression(statement, depth); }
        finally { scopes.pop(); uncertainFlowDepth--; }
    }

    /**
     * 参数里的名字与注解常量不同：方法参数/局部变量可能遮蔽同名静态字段或类型。
     * 这里只记录遮蔽依据，不能让Node的声明常量求值器跨过真实词法作用域。
     */
    private List<Map<String,Object>> argumentGaps(ExpressionTree argument) {
        List<Map<String,Object>> gaps = new ArrayList<>();
        new TreeScanner<Void,Integer>() {
            @Override public Void scan(Tree tree, Integer depth) {
                if (tree == null) return null;
                accountVisit.run();
                if (depth > maxDepth || ++visits > maxVisits) throw new IllegalArgumentException("message-argument-budget");
                return super.scan(tree, depth + 1);
            }
            @Override public Void visitIdentifier(IdentifierTree identifier, Integer depth) {
                String name = identifier.getName().toString();
                String reason = patternNames.contains(name) ? "topic-pattern-binding-unresolved" : local(name) != null ? "topic-local-binding-unresolved" : null;
                if (reason != null) {
                    Map<String,Object> gap = source.apply(identifier);
                    gap.put("reason", reason); gaps.add(gap);
                }
                return null;
            }
            @Override public Void visitMemberSelect(MemberSelectTree member, Integer depth) {
                Tree root = member.getExpression();
                while (root instanceof MemberSelectTree selected) { accountVisit.run(); root = selected.getExpression(); }
                // Topics.VALUE中的Topics可能是同名实例字段，不是常量类。不要跨字段接收者猜静态类型。
                if (root instanceof IdentifierTree identifier && fields.containsKey(identifier.getName().toString())) {
                    Map<String,Object> gap = source.apply(identifier); gap.put("reason", "topic-receiver-field-unresolved"); gaps.add(gap);
                }
                return super.visitMemberSelect(member, depth);
            }
        }.scan(argument, 0);
        return gaps;
    }

    /**
     * 记录send/sendDefault候选，不在Java层宣称Kafka发送或成功。
     * 参数表达式只生成原文AST；Node负责支持的重载、topic、框架与通道资格。
     */
    @Override public Void visitMethodInvocation(MethodInvocationTree call, Integer depth) {
        ExpressionTree select = call.getMethodSelect();
        String method = select instanceof MemberSelectTree member ? member.getIdentifier().toString() : select.toString();
        if (method.equals("send") || method.equals("sendDefault")) {
            Map<String, Object> result = source.apply(call);
            result.put("ownerType", ownerType);
            result.put("ownerMethod", source.apply(ownerMethod));
            result.put("methodName", method);
            ExpressionTree receiver = select instanceof MemberSelectTree member ? member.getExpression() : null;
            String receiverKind = "unknown", receiverName = "", reason = "receiver-expression-unsupported";
            VariableTree binding = null;
            if (receiver instanceof IdentifierTree identifier) {
                receiverKind = "name"; receiverName = identifier.getName().toString();
            } else if (receiver instanceof MemberSelectTree member && member.getExpression() instanceof IdentifierTree identifier && identifier.getName().contentEquals("this")) {
                receiverKind = "this-field"; receiverName = member.getIdentifier().toString();
            }
            if (!receiverName.isEmpty()) {
                List<VariableTree> candidates = fields.getOrDefault(receiverName, List.of());
                VariableTree shadow = local(receiverName);
                if (nestedClassDepth > 0) reason = "nested-class-receiver-unresolved";
                else if (receiverKind.equals("name") && (uncertainFlowDepth > 0 || patternNames.contains(receiverName))) reason = "flow-scope-unresolved";
                else if (receiverKind.equals("name") && shadow != null) { reason = "local-declaration-shadows-field"; binding = shadow; }
                else if (candidates.size() != 1) reason = candidates.isEmpty() ? "receiver-field-missing" : "receiver-field-ambiguous";
                else { binding = candidates.get(0); reason = null; }
            }
            result.put("receiverKind", receiverKind);
            result.put("receiverName", receiverName);
            result.put("receiverSource", receiver == null ? null : source.apply(receiver));
            result.put("bindingSource", binding == null ? null : source.apply(binding));
            Map<String,Object> bindingType = null;
            if (binding != null && reason == null) {
                // 使用JDK类型节点取得泛型原始类型。数组/类型注解/复杂类型不靠字符串删尖括号猜身份。
                Tree declared = binding.getType();
                Tree named = declared instanceof ParameterizedTypeTree parameterized ? parameterized.getType() : declared;
                bindingType = source.apply(declared);
                boolean supported = plainTypeName(named);
                bindingType.put("kind", supported ? "named" : "unsupported");
                bindingType.put("name", supported ? named.toString() : "");
                bindingType.put("nameSource", supported ? source.apply(named) : null);
            }
            result.put("bindingType", bindingType);
            result.put("reason", reason);
            List<Map<String, Object>> arguments = new ArrayList<>();
            List<List<Map<String,Object>>> argumentGaps = new ArrayList<>();
            for (ExpressionTree argument : call.getArguments()) {
                arguments.add(expression.apply(argument)); argumentGaps.add(argumentGaps(argument));
            }
            result.put("arguments", arguments);
            result.put("argumentGaps", argumentGaps);
            calls.add(result);
        }
        return super.visitMethodInvocation(call, depth);
    }

    /** 只接受纯命名链，Outer<T>.Inner等带类型参数的限定上下文保持unsupported。 */
    private boolean plainTypeName(Tree tree) {
        int depth = 0;
        while (tree instanceof MemberSelectTree member) {
            accountVisit.run();
            if (++depth > maxDepth) return false;
            tree = member.getExpression();
        }
        return tree instanceof IdentifierTree;
    }
}
