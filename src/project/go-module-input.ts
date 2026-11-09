/**
 * Go包映射的纯输入准备：只解析索引内go.mod的静态模块声明，不读取磁盘/网络/module cache。
 * Java对照：先把构建元数据解析为不可变DTO，再交给固定工具；元数据不提供执行权限。
 */
import * as path from "node:path";
import { hash, relativePath } from "./paths";
import type { SourceFile } from "./types";

export interface GoModuleReplacement { repository: string; importPath: string; moduleRoot: string }
/** replace只在声明它的模块中生效，不能污染同仓库的另一嵌套模块。 */
export interface GoModuleBinding extends GoModuleReplacement { sourceRoot: string }
export interface GoModuleInput { repository: string; root: string; importPath: string }
export interface GoModulePlan {
    modules: GoModuleInput[];
    replacements: GoModuleBinding[];
    sources: { fileId: string; contentHash: string }[];
    hash: string;
}
const moduleName = (v: string) => v.length <= 1000 && /^[A-Za-z0-9][A-Za-z0-9._~+\-/]*$/.test(v) && !v.split("/").some(s => !s || s === "." || s === "..");
const moduleVersion = (v: string) => /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(v);
/** 去除行尾注释时保留引号内的//；元数据每个token都有固定词法边界，不执行shell展开。 */
function tokens(line: string): string[] {
    const out: string[] = []; let offset = 0;
    while (offset < line.length) {
        while (/\s/.test(line[offset] ?? "") && offset < line.length) offset++;
        if (offset >= line.length || line.slice(offset, offset + 2) === "//") break;
        if (line[offset] === '"') {
            const start = offset++; let escaped = false;
            for (; offset < line.length; offset++) { const ch = line[offset]; if (!escaped && ch === '"') break; if (!escaped && ch === "\\") escaped = true; else escaped = false; }
            if (offset >= line.length) throw new Error("go-module-quote-invalid");
            const value: unknown = JSON.parse(line.slice(start, ++offset)); if (typeof value !== "string") throw new Error("go-module-token-invalid"); out.push(value);
        } else {
            const start = offset;
            while (offset < line.length && !/\s/.test(line[offset]!) && line.slice(offset, offset + 2) !== "//") offset++;
            const value = line.slice(start, offset); if (!value || /["`\x00]/.test(value)) throw new Error("go-module-token-invalid"); out.push(value);
        }
        if (out.length > 8) throw new Error("go-module-line-budget");
    }
    return out;
}

/**
 * 原生基线仍绑定全部索引；这里进一步要求模块元数据完整，任何replace都须与明确配置逐项相符。
 * 不把依赖缺失静默替换成同名源码包。相同importPath的多模块可保留，实际importer将报告歧义。
 */
export function prepareGoModuleInput(files: readonly SourceFile[], selectedRepositories: readonly string[], configured: readonly GoModuleReplacement[] = []): GoModulePlan {
    const repositories = new Set(selectedRepositories), modules: GoModuleInput[] = [], sources: GoModulePlan["sources"] = [];
    const declared: { repository: string; root: string; from: string; to: string }[] = [];
    const roots = new Set<string>();
    for (const file of files.filter(f => repositories.has(f.repo) && path.posix.basename(f.path) === "go.mod").sort((a, b) => a.id.localeCompare(b.id))) {
        relativePath(file.path);
        if (file.id !== `${file.repo}/${file.path}` || file.truncated || file.bytes > 1000000 || Buffer.byteLength(file.text) !== file.bytes || hash(file.text) !== file.hash) throw new Error("go-module-source-invalid");
        const root = path.posix.dirname(file.path), key = `${file.repo}:${root}`;
        if (roots.has(key) || roots.size >= 100) throw new Error("go-module-root-duplicate-or-budget"); roots.add(key);
        let name: string | undefined, block: string | undefined, goSeen = false, toolchainSeen = false;
        for (const line of file.text.split(/\r?\n/)) {
            const words = tokens(line); if (!words.length) continue;
            if (words.length === 1 && words[0] === ")") { if (!block) throw new Error("go-module-unexpected-block-end"); block = undefined; continue; }
            if (words.at(-1) === "(") { if (block || words.length !== 2 || !["require", "replace", "exclude", "retract"].includes(words[0]!)) throw new Error("go-module-block-invalid"); block = words[0]; continue; }
            const directive = block ?? words.shift()!;
            if (directive === "module") { if (block || name || words.length !== 1 || !moduleName(words[0]!)) throw new Error("go-module-declaration-invalid"); name = words[0]; }
            else if (directive === "go") { if (block || goSeen || words.length !== 1 || !/^1\.(?:[0-9]|1[0-9]|2[0-3])(?:\.[0-9]+)?$/.test(words[0]!)) throw new Error("go-module-language-not-supported"); goSeen = true; }
            else if (directive === "replace") {
                const arrow = words.indexOf("=>");
                if (![1, 2].includes(arrow) || words.length - arrow < 2 || words.length - arrow > 3 || !moduleName(words[0]!) || words.lastIndexOf("=>") !== arrow) throw new Error("go-module-replace-invalid");
                // 版本限定的replace不能扩大为所有版本，首批要求不带旧版本的精确映射。
                if (arrow === 2) throw new Error("go-module-versioned-replace-unsupported");
                // 模块版本不能由一个本地目录冒充；本批只接受显式本地相对路径替换。
                if (words.length !== 3 || !/^(?:\.\/|\.\.\/|\.$)/.test(words[2]!)) throw new Error("go-module-remote-replace-unverified");
                declared.push({ repository: file.repo, root, from: words[0]!, to: words[arrow + 1]! });
            } else if (directive === "require" || directive === "exclude") {
                if (words.length !== 2 || !moduleName(words[0]!) || !moduleVersion(words[1]!)) throw new Error("go-module-dependency-syntax");
            } else if (directive === "toolchain") {
                if (block || toolchainSeen || words.length !== 1 || words[0] !== "default" && !/^go1\.[0-9]+\.[0-9]+$/.test(words[0]!)) throw new Error("go-module-toolchain-syntax"); toolchainSeen = true;
            } else if (directive === "retract") {
                const range = words.join("");
                if (!moduleVersion(range) && !(range.startsWith("[") && range.endsWith("]") && range.slice(1, -1).split(",").length === 2 && range.slice(1, -1).split(",").every(moduleVersion))) throw new Error("go-module-retract-syntax");
            } else throw new Error("go-module-directive-unsupported");
        }
        if (block || !name) throw new Error("go-module-incomplete");
        modules.push({ repository: file.repo, root, importPath: name }); sources.push({ fileId: file.id, contentHash: file.hash });
    }
    const replacements: GoModuleReplacement[] = [], seen = new Set<string>();
    for (const value of configured) {
        if (!repositories.has(value.repository) || !moduleName(value.importPath) || value.moduleRoot !== "." && relativePath(value.moduleRoot) !== value.moduleRoot || !roots.has(`${value.repository}:${value.moduleRoot}`)) throw new Error("go-module-replacement-outside-index");
        const key = `${value.repository}:${value.importPath}`; if (seen.has(key)) throw new Error("go-module-replacement-duplicate"); seen.add(key); replacements.push({ ...value });
    }
    const scoped: GoModuleBinding[] = [];
    for (const declaration of declared) {
        const configured = replacements.find(r => r.repository === declaration.repository && r.importPath === declaration.from);
        if (!configured) throw new Error("go-module-replace-not-explicit");
        const target = modules.find(m => m.repository === configured.repository && m.root === configured.moduleRoot)!;
        if (declaration.to.startsWith(".")) {
            const resolved = path.posix.normalize(path.posix.join(declaration.root, declaration.to));
            if (resolved !== ".") relativePath(resolved);
            if (resolved !== configured.moduleRoot) throw new Error("go-module-replace-target-conflict");
        } else if (declaration.to !== target.importPath) throw new Error("go-module-replace-target-conflict");
        if (scoped.some(r => r.repository === configured.repository && r.importPath === configured.importPath && r.sourceRoot === declaration.root)) throw new Error("go-module-replace-ambiguous");
        scoped.push({ ...configured, sourceRoot: declaration.root });
    }
    if (replacements.some(r => !scoped.some(s => s.repository === r.repository && s.importPath === r.importPath))) throw new Error("go-module-replace-not-declared");
    const body = { modules, replacements: scoped.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), sources };
    return { ...body, hash: hash(JSON.stringify(body)) };
}
