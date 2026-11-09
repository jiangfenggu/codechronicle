/** go.mod元数据边界用合成索引验证，不启动Go或补读本地依赖。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { prepareGoModuleInput } from "./go-module-input";
import { hash } from "./paths";
import type { SourceFile } from "./types";
function source(name: string, text: string, repo = "root"): SourceFile { return { id: `${repo}/${name}`, repo, path: name, text, hash: hash(text), bytes: Buffer.byteLength(text), truncated: false, language: "go", kind: "build", symbols: [], imports: [] }; }
test("Go模块准备绑定完整索引正文、嵌套根与显式本地替换", () => {
    const files = [source("go.mod", 'module "example.test/app" // comment\ngo 1.23.0\nrequire (\n example.test/old v1.0.0\n)\nreplace example.test/old => ./nested\n'), source("nested/go.mod", "module example.test/new\ngo 1.22\n")];
    const cfg = [{ repository: "root", importPath: "example.test/old", moduleRoot: "nested" }];
    const value = prepareGoModuleInput(files, ["root"], cfg); assert.equal(value.modules.length, 2); assert.equal(value.sources.length, 2); assert.equal(value.replacements[0]!.moduleRoot, "nested"); assert.equal(value.replacements[0]!.sourceRoot, ".");
    assert.throws(() => prepareGoModuleInput(files, ["root"]), /not-explicit/);
    assert.throws(() => prepareGoModuleInput(files, ["root"], [{ ...cfg[0]!, moduleRoot: "." }]), /target-conflict/);
    assert.deepEqual(prepareGoModuleInput(files, ["other"]).sources, []);
});
test("Go replace范围来自真实声明模块，配置不能给未声明模块追加映射",()=>{
    const files=[source("go.mod","module example.test/root\ngo 1.23"),source("sub/go.mod","module example.test/sub\ngo 1.23\nreplace example.test/old => ../lib"),source("lib/go.mod","module example.test/lib\ngo 1.23")];
    const mapped=prepareGoModuleInput(files,["root"],[{repository:"root",importPath:"example.test/old",moduleRoot:"lib"}]);assert.equal(mapped.replacements[0]!.sourceRoot,"sub");
    assert.throws(()=>prepareGoModuleInput(files,["root"],[{repository:"root",importPath:"never-declared",moduleRoot:"lib"}]),/not-explicit|not-declared/);
});
test("Go元数据拒绝截断、伪造hash、重复模块、路径逃逸和未验收语言", () => {
    const file = source("go.mod", "module example.test/app\ngo 1.23\n");
    for (const files of [[{ ...file, truncated: true }], [{ ...file, hash: "0".repeat(64) }], [file, file], [source("../go.mod", file.text)], [source("go.mod", "module example.test/a\nmodule example.test/b")], [source("go.mod", "module example.test/a\ngo 1.24")]]) assert.throws(() => prepareGoModuleInput(files, ["root"]));
    assert.throws(() => prepareGoModuleInput([file], ["root"], [{ repository: "root", importPath: "example.test/dependency", moduleRoot: "../private" }]));
    assert.throws(() => prepareGoModuleInput([source("go.mod", "module example.test/app\nreplace x v1.0.0 => ./nested")], ["root"]), /versioned/);
});
test("Go无执行元数据仍校验依赖版本与块语法，不把无版本本地源码冒充远端版本替换",()=>{
    const header="module example.test/app\ngo 1.23\n";
    for(const tail of ["require missing-version", "require example.test/lib bogus", "exclude x v1", "go 1.22", "toolchain go1.23.0 extra", "retract [v1.0.0,garbage]", "replace old.test/lib => new.test/lib v1.2.3", "require (\n x v1.0.0", "replace old.test/lib => ./local v1.0.0"])assert.throws(()=>prepareGoModuleInput([source("go.mod",header+tail)],["root"]));
    const valid=prepareGoModuleInput([source("go.mod",header+"toolchain go1.23.12\nrequire example.test/lib v1.2.3-rc.1+incompatible // indirect\nexclude example.test/lib v1.0.0\nretract (\n[v1.0.0, v1.1.0]\nv1.2.0\n)")],["root"]);assert.equal(valid.modules[0]!.importPath,"example.test/app");
});
