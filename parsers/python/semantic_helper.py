"""固定 Python 解析助手：只用 ast 读取 stdin 原文，不 import 或执行目标模块。

Python 与 TS 的共同边界是“代码是数据”。即使输入含 os.remove、装饰器或顶层异常，
这里也只查看语法节点；真实执行必须经过另一套显式验证命令。
"""
import ast
import json
import re
import sys


def unique_object(pairs):
    """禁止重复 JSON 键，避免两端对相同请求解释不同。"""
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate-key")
        result[key] = value
    return result


class Scope:
    """词法作用域；一名字出现多次写入时不猜测某条路径最终执行了哪个赋值。"""
    def __init__(self, parent, kind, owner, module, source):
        self.parent, self.kind, self.owner = parent, kind, owner
        self.module, self.source = module, source
        self.bindings = {}
        self.wildcard = False

    def bind(self, name, value):
        self.bindings.setdefault(name, []).append(value)


class Analyzer:
    """两遍分析：先封存各文件的声明及写入集合，再连接能唯一解释的引用。"""
    def __init__(self, request):
        self.request = request
        self.nodes, self.edges, self.unresolved, self.files = [], [], [], []
        self.max_nodes, self.max_edges = request["maxNodes"], request["maxEdges"]
        self.limits, self.edge_keys = set(), set()
        self.scopes, self.targets, self.modules, self.roots = {}, {}, {}, {}
        self.sources = {}
        self.calls = []
        self.imports = []
        self.bases = []
        self.attribute_writes = set()
        self.global_writes = set()
        self.decorator_checks = {}

    def offsets(self, source, tree):
        """AST 的列是 UTF-8 字节；先转到 Python 字符再转 UTF-16 code unit。"""
        starts = source["starts"]
        def point(line, byte_column):
            prefix = source["lines"][line - 1].encode("utf-8")[:byte_column].decode("utf-8", "strict")
            return starts[line - 1] + len(prefix.encode("utf-16-le")) // 2
        return point(tree.lineno, tree.col_offset), point(tree.end_lineno, tree.end_col_offset)

    def node(self, source, tree, kind, name, qualified, parent):
        if len(self.nodes) >= self.max_nodes:
            self.limits.add("node-budget")
            return None
        start, end = (0, len(source["text"].encode("utf-16-le")) // 2) if tree is None else self.offsets(source, tree)
        key = "n" + str(len(self.nodes))
        signature = qualified
        if isinstance(tree, (ast.FunctionDef, ast.AsyncFunctionDef)):
            args = tree.args
            signature += "(" + ",".join(arg.arg for arg in args.posonlyargs + args.args + args.kwonlyargs)
            signature += (",*" + args.vararg.arg if args.vararg else "") + (",**" + args.kwarg.arg if args.kwarg else "") + ")"
        self.nodes.append({"key": key, "kind": kind, "name": name, "qualifiedName": qualified,
                           "signature": signature, "parent": parent, "fileId": source["id"], "start": start, "end": end})
        if parent is not None:
            self.edge(source, tree, "declares", parent, key, "syntax-reference")
        return key

    def edge(self, source, tree, kind, owner, target, resolution):
        if owner is None or target is None:
            return
        start, end = self.offsets(source, tree)
        identity = (kind, owner, target, source["id"], start, end)
        if identity in self.edge_keys:
            return
        self.edge_keys.add(identity)
        if len(self.edges) >= self.max_edges:
            self.limits.add("edge-budget")
            return
        self.edges.append({"kind": kind, "from": owner, "to": target, "fileId": source["id"],
                           "start": start, "end": end, "resolution": resolution})

    def missing(self, source, tree, reason):
        if len(self.unresolved) >= max(100, self.max_edges):
            self.limits.add("unresolved-budget")
            return
        start, end = self.offsets(source, tree)
        self.unresolved.append({"fileId": source["id"], "start": start, "end": end, "reason": reason})

    def module_name(self, source):
        """显式 sourceRoots 里重叠匹配会产生歧义；不按磁盘工作目录猜模块。"""
        candidates = []
        for root in self.request["sourceRoots"]:
            prefix = "" if root == "." else root + "/"
            if not source["path"].startswith(prefix):
                continue
            relative = source["path"][len(prefix):]
            suffix = ".pyi" if relative.endswith(".pyi") else ".py"
            if not relative.endswith(suffix):
                continue
            parts = relative[:-len(suffix)].split("/")
            if any(not part.isidentifier() for part in parts):
                continue
            if parts[-1] == "__init__":
                parts.pop()
            # namespace package 需要单独配置，本批要求中间目录有实际索引到的 __init__.py。
            packages = parts if relative.endswith("/__init__.py") or relative == "__init__.py" else parts[:-1]
            if any((source["repo"], prefix + "/".join(packages[:i]) + "/__init__.py") not in self.sources for i in range(1, len(packages) + 1)):
                continue
            candidates.append(".".join(parts))
        return candidates[0] if len(candidates) == 1 else None

    def collect(self, tree, scope, conditional=False):
        """收集名称写入：参数、循环变量、with/except 和赋值都会遮蔽外部同名符号。"""
        self.scopes[id(tree)] = scope
        source = scope.source
        if isinstance(tree, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            is_class = isinstance(tree, ast.ClassDef)
            qualified = (self.nodes[int(scope.owner[1:])]["qualifiedName"] + "." if scope.owner else "") + tree.name
            kind = "type" if is_class else "method" if scope.kind == "class" else "function"
            key = self.node(source, tree, kind, tree.name, qualified, scope.owner)
            decorators = [item.id if isinstance(item, ast.Name) else "unknown" for item in tree.decorator_list]
            known_decorator = not is_class and scope.kind == "class" and decorators in (["staticmethod"], ["classmethod"])
            # .pyi 描述接口而不是运行实现；可以展示声明，不能当成实际调用目标。
            safe = not source["path"].endswith(".pyi") and not conditional and (not decorators or known_decorator)
            definition = ("node", key, safe, "static" if decorators == ["staticmethod"] else "method" if scope.kind == "class" else kind)
            scope.bind(tree.name, definition)
            if key:
                self.targets[key] = definition
                if known_decorator:
                    self.decorator_checks[key] = decorators
            inner = Scope(scope, "class" if is_class else "function", key or scope.owner, scope.module, source)
            if key:
                self.roots[key] = inner
            if not is_class:
                args = tree.args
                for arg in args.posonlyargs + args.args + args.kwonlyargs + ([args.vararg] if args.vararg else []) + ([args.kwarg] if args.kwarg else []):
                    inner.bind(arg.arg, ("unknown", None, False, "parameter"))
                positional = args.posonlyargs + args.args
                if scope.kind == "class" and positional and not decorators:
                    # self 的静态类型并不确定；只允许后续标为 possible-dispatch 的类成员线索。
                    inner.bindings[positional[0].arg] = [("instance", scope.owner, True, "instance")]
            else:
                self.bases.extend((base, inner, scope) for base in tree.bases)
            for decorator in tree.decorator_list:
                self.collect(decorator, scope, conditional)
            if not is_class:
                for default in tree.args.defaults + [value for value in tree.args.kw_defaults if value is not None]:
                    self.collect(default, scope, conditional)
            for statement in tree.body:
                self.collect(statement, inner, False)
            return
        if isinstance(tree, (ast.Import, ast.ImportFrom)):
            for alias in tree.names:
                if alias.name == "*":
                    scope.wildcard = True
                    continue
                if isinstance(tree, ast.Import):
                    local = alias.asname or alias.name.split(".")[0]
                    target = alias.name if alias.asname else alias.name.split(".")[0]
                    binding = ("module", target, not conditional, "module")
                else:
                    package = scope.module.split(".") if scope.module is not None else []
                    if not source["path"].endswith("__init__.py"):
                        package = package[:-1]
                    base = tree.module or ""
                    if tree.level:
                        base = ".".join(package[:len(package) - tree.level + 1] + ([base] if base else [])) if tree.level <= len(package) + 1 else "?"
                    binding = ("import", (base, alias.name), not conditional, "import")
                    local = alias.asname or alias.name
                scope.bind(local, binding)
                self.imports.append((tree, scope, binding))
            return
        if isinstance(tree, (ast.Global, ast.Nonlocal)):
            self.global_writes.update((source["repo"], name) for name in tree.names)
            for name in tree.names:
                scope.bind(name, ("unknown", None, False, "global"))
        if isinstance(tree, ast.Name) and isinstance(tree.ctx, (ast.Store, ast.Del)):
            scope.bind(tree.id, ("unknown", None, False, "assignment"))
        if isinstance(tree, ast.Attribute) and isinstance(tree.ctx, (ast.Store, ast.Del)):
            self.attribute_writes.add((source["repo"], tree.attr))
        if isinstance(tree, ast.ExceptHandler) and tree.name:
            scope.bind(tree.name, ("unknown", None, False, "exception"))
        if isinstance(tree, (ast.MatchAs, ast.MatchStar)) and tree.name:
            scope.bind(tree.name, ("unknown", None, False, "pattern"))
        if isinstance(tree, ast.MatchMapping) and tree.rest:
            scope.bind(tree.rest, ("unknown", None, False, "pattern"))
        if isinstance(tree, ast.Call):
            self.calls.append((tree, scope))
        if isinstance(tree, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp, ast.Lambda)):
            # 有局部作用域但暂不建独立节点；不把其局部变量误解析到外部同名函数。
            inner = Scope(scope, "expression", scope.owner, scope.module, source)
            inner.wildcard = True
            for child in ast.iter_child_nodes(tree):
                self.collect(child, inner, conditional)
            return
        condition = conditional or isinstance(tree, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.Try, ast.TryStar, ast.Match))
        for child in ast.iter_child_nodes(tree):
            self.collect(child, scope, condition)

    def module(self, repo, name):
        entries = self.modules.get((repo, name), [])
        return entries[0] if len(entries) == 1 else None

    def binding(self, scope, name):
        if (scope.source["repo"], name) in self.global_writes:
            return None
        current = scope
        while current:
            if current.wildcard:
                return None
            candidates = current.bindings.get(name)
            if candidates is not None:
                return (current, candidates[0]) if len(candidates) == 1 and candidates[0][2] else None
            parent = current.parent
            # Python 方法内部的裸名称不在类字典查找，但嵌套函数仍可捕获函数作用域。
            while parent and parent.kind == "class":
                parent = parent.parent
            current = parent
        return None

    def target(self, scope, value, seen=None):
        seen = set() if seen is None else seen
        token = (id(scope), str(value))
        if token in seen or len(seen) >= 64 or not value[2]:
            return None
        seen.add(token)
        kind, target, _, _ = value
        if kind == "node":
            for decorator in self.decorator_checks.get(target, []):
                current = scope
                while current:
                    if current.wildcard or decorator in current.bindings:
                        return None
                    current = current.parent
            return (target, value[3]) if target else None
        if kind == "instance":
            return (target, "instance") if target else None
        if kind == "module":
            module = self.module(scope.source["repo"], target)
            return (module.owner, "module") if module and module.owner else None
        if kind == "import":
            module_name, name = target
            module = self.module(scope.source["repo"], module_name)
            if module:
                binding = self.binding(module, name)
                if binding:
                    return self.target(*binding, seen)
                # 包里已写入同名属性时，不能为了找到一条边而转去猜同名子模块。
                if name in module.bindings or module.wildcard:
                    return None
            module = self.module(scope.source["repo"], module_name + "." + name)
            return (module.owner, "module") if module and module.owner else None
        return None

    def resolve(self, tree, scope):
        if isinstance(tree, ast.Name):
            binding = self.binding(scope, tree.id)
            return self.target(*binding) if binding else None
        if isinstance(tree, ast.Attribute):
            if (scope.source["repo"], tree.attr) in self.attribute_writes:
                return None
            parent = self.resolve(tree.value, scope)
            if parent and parent[0] in self.roots:
                owner = self.roots[parent[0]]
                binding = self.binding(owner, tree.attr)
                if binding and binding[0] is owner:
                    return self.target(*binding)
                if parent[1] == "module":
                    if tree.attr in owner.bindings or owner.wildcard:
                        return None
                    module = self.module(scope.source["repo"], owner.module + "." + tree.attr)
                    return (module.owner, "module") if module and module.owner else None
        return None

    def analyze(self):
        raw_files = self.request["files"]
        if not isinstance(raw_files, list) or len(raw_files) > 20000:
            raise ValueError("files")
        if not all(type(value) is int and 0 <= value <= 500000 for value in (self.max_nodes, self.max_edges)):
            raise ValueError("limits")
        version = tuple(int(part) for part in self.request["languageVersion"].split("."))
        if version not in ((3, 11), (3, 12)) or sys.version_info[:2] < version:
            raise ValueError("language-version")
        for value in raw_files:
            source = dict(value)
            # str.splitlines 还会把 U+2028 等当换行；Python AST 和本协议只接受 CR/LF。
            source["lines"] = re.findall(r"[^\r\n]*(?:\r\n|\r|\n|$)", source["text"])
            if not source["lines"]:
                source["lines"] = [""]
            source["starts"] = [0]
            for line in source["lines"]:
                source["starts"].append(source["starts"][-1] + len(line.encode("utf-16-le")) // 2)
            identity = (source["repo"], source["path"])
            if identity in self.sources:
                raise ValueError("duplicate-file")
            self.sources[identity] = source
        for source in self.sources.values():
            name = self.module_name(source)
            key = self.node(source, None, "file", source["id"], name or source["id"], None)
            scope = Scope(None, "module", key, name, source)
            if key:
                self.roots[key] = scope
            if name is not None:
                self.modules.setdefault((source["repo"], name), []).append(scope)
            try:
                tree = ast.parse(source["text"], filename=source["id"], feature_version=version, type_comments=True)
                self.collect(tree, scope)
                errors = 0
            except (SyntaxError, ValueError):
                errors = 1
            self.files.append({"fileId": source["id"], "syntaxErrors": errors, "bindingErrors": 0,
                               "omissions": [] if name is not None else ["ambiguous-module"]})
        for module_scopes in self.modules.values():
            if len(module_scopes) > 1:
                for scope in module_scopes:
                    scope.wildcard = True
                self.limits.add("ambiguous-module")
        for tree, scope, binding in self.imports:
            target = self.target(scope, binding)
            if target:
                self.edge(scope.source, tree, "imports", scope.owner, target[0], "static-binding")
            else:
                self.missing(scope.source, tree, "external-target")
        for tree, inner, outer in self.bases:
            target = self.resolve(tree, outer)
            if target and target[1] == "type":
                self.edge(inner.source, tree, "extends", inner.owner, target[0], "static-binding")
            else:
                self.missing(inner.source, tree, "unresolved-symbol")
        for tree, scope in self.calls:
            target = self.resolve(tree.func, scope)
            if not target or target[1] == "module":
                self.missing(scope.source, tree, "dynamic-call")
                continue
            resolution = "possible-dispatch" if target[1] in ("method", "type") else "static-binding"
            self.edge(scope.source, tree, "calls", scope.owner, target[0], resolution)
        for row in self.files:
            row["omissions"] = sorted(set(row["omissions"]) | self.limits)
        return {"nodes": self.nodes, "edges": self.edges, "unresolved": self.unresolved, "files": self.files, "limitations": sorted(self.limits)}


def main():
    """唯一数据入口；-I -S 启动后不加载用户 sitecustomize 或仓库模块。"""
    header = sys.stdin.buffer.read(9)
    if len(header) != 9 or header[8:] != b"\n" or any(char not in b"0123456789abcdef" for char in header[:8]):
        raise ValueError("frame-header")
    count = int(header[:8], 16)
    if not 2 <= count <= 128000000:
        raise ValueError("frame-limit")
    body = sys.stdin.buffer.read(count)
    if len(body) != count or sys.stdin.buffer.read(1):
        raise ValueError("frame-length")
    request = json.loads(body.decode("utf-8", "strict"), object_pairs_hook=unique_object)
    output = {"version": 1, "requestId": request["requestId"], "providerId": "python-ast-semantic",
              "providerVersion": "python-ast-semantic-v1", "runtimeVersion": ".".join(map(str, sys.version_info[:3])), "result": None, "error": None}
    try:
        if request["version"] != 1:
            raise ValueError("version")
        if request["action"] == "probe":
            output["result"] = {"parser": "ast", "runtimeSupported": sys.version_info[:2] in ((3, 11), (3, 12))}
        elif request["action"] == "analyze" and sys.version_info[:2] in ((3, 11), (3, 12)):
            output["result"] = Analyzer(request).analyze()
        else:
            raise ValueError("action-or-runtime")
    except (Exception, MemoryError):
        output["error"] = "python-analysis-failed"
    encoded = json.dumps(output, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
    if len(encoded) > 128000000:
        raise ValueError("output-limit")
    sys.stdout.buffer.write(("%08x\n" % len(encoded)).encode("ascii") + encoded)
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
