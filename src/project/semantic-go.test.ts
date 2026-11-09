/** Go固定助手真实构建/进程/原生来源和缓存集成；业务文本从不执行。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { buildGoHelper, inspectGoHelper } from "./go-tools";
import { executeGoSemantic } from "./go-process";
import { buildJavaHelper } from "./semantic-tools";
import { diagnoseProject } from "./doctor";
import { inspectProjectLanguages } from "./language-inspect";
import { projectMain } from "./cli";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { GO_SEMANTIC } from "./language-providers/go-semantic";
import { parseSemanticConfig } from "./semantic-config";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { inspectSemanticGraph, resolveSemanticGraph, buildSemanticGraph } from "./semantic-service";
import { semanticRangeText } from "./semantic-source";
import { hash } from "./paths";
import type { SourceFile } from "./types";
function file(name: string, text: string): SourceFile { return { id: `root/${name}`, repo: "root", path: name, text, hash: hash(text), bytes: Buffer.byteLength(text), language: "go", kind: "code", truncated: false, symbols: [], imports: [] }; }
const before = (root: string) => fs.readdirSync(root,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>{const p=path.join(e.parentPath,e.name);return[path.relative(root,p),hash(fs.readFileSync(p)),fs.statSync(p).mtimeMs]}).sort();
test("LANG4真实Go助手与原生来源验证", async t => {
    const go = process.env.GITPULL_TEST_GO;
    assert.ok(go, "真实Go工具链必须显式提供，缺工具不能把模拟测试当通过");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-go-test-"));
    try {
        const helper = await buildGoHelper({ go, output: path.join(base, "helper") });
        const config = parseSemanticConfig({ enabled:true,providers:["go"],go:{goos:"windows",goarch:"amd64",helperDirectory:helper.directory,languageVersion:"1.23"} })!;
        await t.test("固定工具实际身份、探测、源版本与平台必须吻合", async()=>{
            const probe=await executeGoSemantic(config,{action:"probe"});assert.match(probe.tool.runtimeVersion,/^go1\.23\./);assert.equal(probe.tool.helperHash,helper.helperHash);
            assert.throws(()=>parseSemanticConfig({providers:["go"]}));assert.throws(()=>parseSemanticConfig({providers:["go"],go:{goos:"windows",goarch:"amd64",tags:["x","x"]}}));
        });
        const a=file("lib/value.go","package lib;func Value()int{return 2}"),b=file("app.go","package app\r\n// 中文🙂\r\nimport alias \"example.test/app/lib\"\r\nfunc Use()int{return alias.Value()+alias.Value()}\r\n"),mod=file("go.mod","module example.test/app\ngo 1.23\n");
        await t.test("跨包真实调用与UTF16来源交统一validator，重复调用位置分开",async()=>{
            const value=await GO_SEMANTIC.analyze({projectId:"synthetic-go",files:[a,b],metadataFiles:[mod],config,limits:{maxNodes:1000,maxEdges:2000}},{});
            const calls=value.edges.filter(e=>e.kind==="calls");assert.equal(calls.length,2);for(const edge of calls){assert.equal(edge.targetAnchor.fileId,a.id);assert.equal(semanticRangeText(b,edge.origin),"alias.Value()");}assert.notEqual(calls[0]!.id,calls[1]!.id);
        });
        await t.test("平台排除仍逐文件列出且没有事实，接口只可能分派",async()=>{
            const value=await GO_SEMANTIC.analyze({projectId:"synthetic-go",files:[file("a_windows.go","package app;type Api interface{Get()};func Use(a Api){a.Get()}"),file("a_linux.go","package app;func Linux(){}")],metadataFiles:[mod],config,limits:{maxNodes:1000,maxEdges:2000}},{});
            assert.equal(value.files[1]!.status,"platform-excluded");assert.ok(!value.nodes.some(n=>n.source.fileId==="root/a_linux.go"));assert.equal(value.edges.find(e=>e.kind==="calls")!.resolution,"possible-dispatch");
        });
        await t.test("helper文件被改、额外文件、取消与输入预算都先拒绝",async()=>{
            fs.writeFileSync(path.join(helper.directory,"extra.txt"),"synthetic");assert.throws(()=>inspectGoHelper(helper.directory));fs.unlinkSync(path.join(helper.directory,"extra.txt"));
            const controller=new AbortController();controller.abort();await assert.rejects(()=>executeGoSemantic(config,{action:"probe"},controller.signal));
            await assert.rejects(()=>executeGoSemantic({...config,maxInputBytes:20},{action:"probe"}));
            await assert.rejects(()=>executeGoSemantic({...config,maxOutputBytes:20},{action:"probe"}));
            await assert.rejects(()=>executeGoSemantic({...config,timeoutMs:1},{action:"probe"}));
            const manifest=path.join(helper.directory,"manifest.json"),bytes=fs.readFileSync(manifest);fs.writeFileSync(manifest,"{}");assert.throws(()=>inspectGoHelper(helper.directory));fs.writeFileSync(manifest,bytes);
        });
        await t.test("混合源码index使用实际Go提供器，热只读图不修改来源或原生文件",async()=>{
            const root=path.join(base,"source"),output=path.join(base,"native");fs.mkdirSync(path.join(root,"lib"),{recursive:true});for(const f of [a,b,mod,file("x.ts","export function source(){return 1}"),file("ignored_linux.go","package app;func Ignored(){}")])fs.writeFileSync(path.join(root,f.path),f.text);
            const cfg=parseProjectConfig({root,output,gitExe:process.platform==="win32"?"C:/Program Files/Git/cmd/git.exe":"git",semanticAnalysis:config});
            const source=before(root),index=await buildProjectIndex(cfg),state=before(output),view=inspectSemanticGraph(index,cfg);assert.equal(view.status,"current");assert.ok(view.graph!.providers.some(p=>p.providerId==="go-types-semantic"));assert.ok(view.graph!.edges.some(e=>e.provider==="go-types-semantic"&&e.kind==="calls"));
            assert.deepEqual(before(root),source);assert.deepEqual(before(output),state);
            const hot=await resolveSemanticGraph(index,cfg,async()=>{});assert.equal(hot.basisHash,view.graph!.basisHash);assert.deepEqual(before(output),state);
            const missing={...cfg,semanticAnalysis:{...cfg.semanticAnalysis!,go:{...config.go!,helperDirectory:path.join(base,"missing-helper")}}};
            const partial=await buildSemanticGraph(index,missing);assert.equal(partial.status,"partial");assert.ok(partial.files.filter(f=>f.fileId.endsWith(".go")).every(f=>f.status==="tool-unavailable"));
            await assert.rejects(()=>resolveSemanticGraph(index,{...missing,semanticAnalysis:{...missing.semanticAnalysis,strict:true}},async()=>{}),/严格/);
            const disabled=await buildSemanticGraph(index,{...missing,semanticAnalysis:{...missing.semanticAnalysis,enabled:false}});assert.ok(disabled.files.filter(f=>f.fileId.endsWith(".go")).every(f=>f.status==="disabled"));
            assert.deepEqual(before(root),source);
        });
        await t.test("Java/Python/Go/TS混合仓库保留语言边界、只读能力和备份恢复，CLI只探测助手",async()=>{
            const java=await buildJavaHelper(),root=path.join(base,"mixed-source"),output=path.join(base,"mixed-output");fs.mkdirSync(root);
            const entries={"a.go":"package sample;func Target()int{return 2};func Use()int{return Target()}","go.mod":"module example.test/mixed\ngo 1.23\n","Demo.java":"class Demo { static int target(){return 2;} static int use(){return target();} }","sample.py":"def target():\n    return 2\ndef use():\n    return target()\n","sample.ts":"export function target(){return 2} export function use(){return target()}"};
            for(const [name,text]of Object.entries(entries))fs.writeFileSync(path.join(root,name),text);
            const cfg=parseProjectConfig({root,output,gitExe:process.platform==="win32"?"C:/Program Files/Git/cmd/git.exe":"git",semanticAnalysis:{...config,providers:["java","python","go"],java:{...config.java,helperDirectory:java.directory},python:{...config.python,languageVersion:"3.12"}}});
            const sources=before(root),index=await buildProjectIndex(cfg),graph=inspectSemanticGraph(index,cfg);assert.equal(graph.status,"current");
            for(const language of ["js-ts-static-graph","java-jdk-semantic","python-ast-semantic","go-types-semantic"])assert.ok(graph.graph!.providers.some(p=>p.providerId===language),language);
            for(const language of ["java-jdk-semantic","python-ast-semantic","go-types-semantic"])assert.ok(graph.graph!.edges.some(e=>e.provider===language&&e.kind==="calls"),language);
            const native=before(output),diagnosis=await diagnoseProject(cfg);assert.equal(diagnosis.observations.toolProbes,0);
            const capability=inspectProjectLanguages(index,cfg);assert.ok(capability.deepAnalysis?.graph?.providers.some(p=>p.providerId==="go-types-semantic"));assert.deepEqual(before(output),native);
            const configFile=path.join(base,"mixed.json");fs.writeFileSync(configFile,JSON.stringify(cfg));assert.equal(await projectMain(["semantic-toolcheck","--config",configFile]),0);assert.deepEqual(before(output),native);
            const bp=planProjectBackup({config:configFile,kind:"full-output",output:path.join(base,"backup-plan")}),backup=await runProjectBackup({plan:bp.directory,expectedHash:bp.planHash,output:path.join(base,"backup")});
            const rp=planProjectRestore({backup:backup.directory,output:path.join(base,"restore-plan")}),restored=await runProjectRestore({plan:rp.directory,expectedHash:rp.planHash,output:path.join(base,"restored")});
            assert.equal(inspectSemanticGraph(index,{...cfg,output:restored.directory}).status,"current");assert.deepEqual(before(root),sources);
        });
    } finally { assert.equal(path.dirname(base),os.tmpdir());assert.ok(path.basename(base).startsWith("semantic-go-test-"));fs.rmSync(base,{recursive:true,force:true}); }
});
