/** 真实索引与固定语言助手产生图；查询只读取保存图，不把纯算法夹具当解析验收。 */
import { test, mock } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { projectGraph } from "./graph";
import { resolveSemanticGraph } from "./semantic-service";
import { ProjectQueryService } from "./query-service";
import { hash } from "./paths";
import { QueryError } from "./query-snapshot";
import { buildJavaHelper } from "./semantic-tools";
import { buildGoHelper } from "./go-tools";
import type { QueryGraphNode, QueryGraphEdge } from "./web-types";

type View = { status: string; nodes: QueryGraphNode[]; edges: QueryGraphEdge[]; totalNodes: number; totalEdges: number; omittedEdges: number; omissions: Record<string, number>; unresolved: { origin: {fileId:string}; candidateIds: string[] }[]; coverage:{files:number}; languages:{id:string}[] };
const tree = (root: string) => fs.readdirSync(root, { recursive:true, withFileTypes:true }).filter(e=>e.isFile()).map(e=>{const file=path.join(e.parentPath,e.name);return[path.relative(root,file),hash(fs.readFileSync(file)),fs.statSync(file).mtimeMs];}).sort();
test("原生混合语言图按双端来源筛选、等级/方向与分页绑定，查询不启动助手或修改文件", async () => {
    const base=fs.mkdtempSync(path.join(os.tmpdir(),"graph-exploration-"));
    try {
        const root=path.join(base,"source");fs.mkdirSync(root);
        for(const [name,text] of Object.entries({
            "helper.ts":"export function helper(){return 1;}\n",
            "app.ts":"import {helper} from './helper'; export function run(){return helper();}\n",
            "other.js":"export function other(){return 2;}\n",
            "worker.py":"class Service:\n    def target(self): return 1\n    def run(self): return self.target()\ndef dynamic(fn): return fn()\n",
            "unused.go":"package sample\nfunc Value() int { return 1 }\n",
        }))fs.writeFileSync(path.join(root,name),text);
        const cfg=parseProjectConfig({root,output:path.join(base,"out"),semanticAnalysis:{enabled:true,providers:["python"]},web:{}}),index=await buildProjectIndex(cfg);
        projectGraph(index,cfg);await resolveSemanticGraph(index,cfg,async()=>{});
        const service=new ProjectQueryService(cfg),before=tree(cfg.output),source=tree(root),exec=require("../exec") as typeof import("../exec"),run=exec.runExpect;let helpers=0;
        const watcher=mock.method(exec,"runExpect",(...args:Parameters<typeof run>)=>{if(args[1].some(arg=>/semantic|helper|\.py$/.test(arg)))helpers++;return run(...args);});
        try {
            const all=(await service.query("graph",{kind:"code",resolution:"all"})).data as View;
            assert.ok(all.nodes.some(node=>node.language==="typescript"));assert.ok(all.nodes.some(node=>node.language==="javascript"));
            const ts=(await service.query("graph",{kind:"code",language:"typescript"})).data as View;
            assert.ok(ts.nodes.length);assert.ok(ts.nodes.every(node=>node.language==="typescript"));
            for(const edge of ts.edges){assert.ok(ts.nodes.some(node=>node.id===edge.to));assert.equal(edge.target.contentHash,index.files.find(file=>file.id===edge.target.fileId)!.hash);assert.deepEqual(edge.assumptions,[]);}
            const call=ts.edges.find(edge=>edge.kind==="calls")!;assert.ok(call);
            const outgoing=(await service.query("graph",{seed:call.from,direction:"outgoing",depth:"1",language:"typescript"})).data as View;
            assert.ok(outgoing.nodes.some(node=>node.id===call.to));
            const only=(await service.query("graph",{seed:call.from,depth:"0"})).data as View;assert.equal(only.nodes.length,1);
            await assert.rejects(()=>service.query("graph",{seed:call.from,language:"javascript"}),(e:QueryError)=>e.status===404);
            const first=await service.query("graph",{language:"typescript",limit:"1"});assert.ok(first.nextCursor);
            await assert.rejects(()=>service.query("graph",{language:"javascript",limit:"1",cursor:first.nextCursor!}),(e:QueryError)=>e.status===409);
            const invalid: Record<string,string>[] = [{language:"Python"},{direction:"sideways"},{resolution:"certain"},{depth:"4"}];
            for(const params of invalid)await assert.rejects(()=>service.query("graph",params),(e:QueryError)=>e.status===400);
            const possible=(await service.query("graph",{kind:"semantic",language:"python",resolution:"possible-dispatch"})).data as View;
            assert.ok(possible.edges.length);assert.ok(possible.edges.every(edge=>edge.resolution==="possible-dispatch"));
            assert.ok(possible.edges.every(edge=>edge.target.fileId.endsWith(".py")&&edge.source.fileId.endsWith(".py")));
            assert.ok(possible.unresolved.some(row=>row.origin.fileId.endsWith("worker.py")));
            const unsupported=(await service.query("graph",{kind:"semantic",language:"go"})).data as View;
            assert.equal(unsupported.nodes.length,0);assert.equal(unsupported.unresolved.length,0);assert.equal(unsupported.coverage.files,1);
            const scoped=(await service.query("graph",{kind:"code",scope:"root/app.ts"})).data as View;
            assert.ok(scoped.edges.every(edge=>edge.source.fileId==="root/app.ts"&&edge.target.fileId==="root/app.ts"));
            assert.equal(helpers,0);assert.deepEqual(tree(cfg.output),before);assert.deepEqual(tree(root),source);
        } finally {watcher.mock.restore();}
    } finally {assert.equal(path.dirname(base),os.tmpdir());assert.ok(path.basename(base).startsWith("graph-exploration-"));fs.rmSync(base,{recursive:true,force:true});}
});

test("Java/Python/Go实际助手的保存图可按语言查询，目标锚点保持原生声明且GET不执行助手", async () => {
    const base=fs.mkdtempSync(path.join(os.tmpdir(),"graph-languages-"));
    try {
        const go=process.env.GITPULL_TEST_GO;assert.ok(go,"Go图验证需显式真实工具链，不跳过为通过");
        const java=await buildJavaHelper(),goHelper=await buildGoHelper({go});
        const root=path.join(base,"source");fs.mkdirSync(root);
        const sources={"Helper.java":"class Helper { static int value(){return 1;} } class App { int run(){return Helper.value();} }",
            "worker.py":"def target(): return 2\ndef use(): return target()\n",
            "main.go":"package example\nfunc Target() int { return 3 }\nfunc Use() int { return Target() }\n",
            "go.mod":"module example.test/graph\ngo 1.23\n","main.ts":"export function target(){return 4;} export function use(){return target();}"};
        for(const [name,source]of Object.entries(sources))fs.writeFileSync(path.join(root,name),source);
        const cfg=parseProjectConfig({root,output:path.join(base,"output"),semanticAnalysis:{enabled:true,providers:["java","python","go"],java:{helperDirectory:java.directory},go:{goos:"windows",goarch:"amd64",languageVersion:"1.23",helperDirectory:goHelper.directory}}});
        const index=await buildProjectIndex(cfg);await resolveSemanticGraph(index,cfg,async()=>{});
        const before=tree(cfg.output),source=tree(root),query=new ProjectQueryService(cfg),exec=require("../exec") as typeof import("../exec"),run=exec.runExpect;let helpers=0;
        const watcher=mock.method(exec,"runExpect",(...args:Parameters<typeof run>)=>{if(args[0]!==cfg.gitExe)helpers++;return run(...args);});
        try {
            for(const language of ["java","python","go","typescript"]){
                const result=(await query.query("graph",{kind:"semantic",language,resolution:"all"})).data as View;
                assert.ok(result.nodes.length,language);assert.ok(result.nodes.every(node=>node.language===language));
                assert.ok(result.edges.some(edge=>edge.kind==="calls"),language);
                for(const edge of result.edges){const target=result.nodes.find(node=>node.id===edge.to)!;assert.equal(target.fileId,edge.target.fileId);assert.equal(target.contentHash,edge.target.contentHash);assert.ok(edge.target.startLine>=target.startLine);}
            }
            assert.equal(helpers,0);assert.deepEqual(tree(cfg.output),before);assert.deepEqual(tree(root),source);
        }finally{watcher.mock.restore();}
    }finally{assert.equal(path.dirname(base),os.tmpdir());assert.ok(path.basename(base).startsWith("graph-languages-"));fs.rmSync(base,{recursive:true,force:true});}
});

test("图页节点与边预算精确计数，来源变化拒绝旧响应，缺图只读不补建", async () => {
    const base=fs.mkdtempSync(path.join(os.tmpdir(),"graph-page-budgets-"));
    try{
        const root=path.join(base,"source");fs.mkdirSync(root);const source=path.join(root,"chain.ts");
        fs.writeFileSync(source,"export function a(){return b();} export function b(){return c();} export function c(){return 1;}\n");
        const cfg=parseProjectConfig({root,output:path.join(base,"output")}),index=await buildProjectIndex(cfg);projectGraph(index,cfg);
        const query=new ProjectQueryService(cfg),all=(await query.query("graph",{limit:"200"})).data as View;
        const first=(await query.query("graph",{limit:"1"})).data as View;assert.equal(first.nodes.length,1);assert.equal(first.totalNodes,all.nodes.length);
        assert.equal(first.omittedEdges,all.edges.length-first.edges.length);assert.ok(first.edges.every(edge=>first.nodes.some(node=>node.id===edge.from)&&first.nodes.some(node=>node.id===edge.to)));
        const budgeted=new ProjectQueryService({...cfg,web:{...cfg.web!,maxGraphNodes:2,maxGraphEdges:1}});
        const limited=(await budgeted.query("graph",{limit:"200"})).data as View;assert.equal(limited.nodes.length,2);assert.ok(limited.edges.length<=1);assert.equal(limited.omittedEdges,all.edges.length-limited.edges.length);
        await assert.rejects(()=>query.query("graph",{}, {beforeVerify:()=>fs.appendFileSync(source,"// source changed\n")}), (e:QueryError)=>e.status===409);
        const current=await buildProjectIndex(cfg);projectGraph(current,cfg);
        const file=path.join(cfg.output,"graph/code-graph.json"),saved=fs.readFileSync(file);fs.unlinkSync(file);
        const before=tree(cfg.output),missing=(await query.query("graph")).data as View;assert.equal(missing.status,"not-built");assert.equal(missing.nodes.length,0);assert.deepEqual(tree(cfg.output),before);
        fs.writeFileSync(file,saved);
        await assert.rejects(()=>query.query("graph",{}, {beforeVerify:()=>fs.appendFileSync(file,"\nchanged")}), (e:QueryError)=>e.status===409);
    }finally{assert.equal(path.dirname(base),os.tmpdir());assert.ok(path.basename(base).startsWith("graph-page-budgets-"));fs.rmSync(base,{recursive:true,force:true});}
});
