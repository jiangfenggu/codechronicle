/** 内部发行包的实际文件验收；不上传、不安装供应商客户端、不以目录名猜测内容安全。 */
import { test, before, after } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { prepareInternalRelease, inspectInternalRelease } from "./release-package";
import { projectMain } from "./cli";
import {hash} from "./paths";

let root: string, packageRoot: string, manifestHash: string;

/** 一次真实编译比对与独占组包，后续只在该隔离副本注入损坏。 */
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "release-test-"));
  packageRoot = path.join(root, "package");
  manifestHash = prepareInternalRelease(packageRoot).manifestHash;
});

after(() => {
  if (!root) return;
  assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(root).startsWith("release-test-")); fs.rmSync(root, { recursive: true, force: true });
});

test("release package includes only explicit source/runtime/template files and remains private", () => {
  const checked = inspectInternalRelease(packageRoot, manifestHash);
  assert.equal(checked.status, "verified"); assert.equal(checked.application.private, true);
  assert.equal(checked.distribution.goHelper, "explicit-build-required");
  assert.equal(checked.distribution.dependencies, "npm-ci-required"); assert.equal(checked.distribution.publicRelease, "not-authorized");
  assert.deepEqual(fs.readdirSync(packageRoot).filter(name => /^project\.config(?:\.[a-z-]+)?\.example\.json$/.test(name)), ["project.config.example.json"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(packageRoot, "project.config.example.json"), "utf8")).defaultProfile, "local");
  for (const file of [".git", ".local", "node_modules", "project.config.json", "config.json", "docs", "dist/parsers"]) assert.equal(fs.existsSync(path.join(packageRoot, file)), false);
  for (const file of ["dist/project/cli.js", "src/project/doctor.ts", "policies/retrieval.md", "parsers/python/semantic_helper.py", "parsers/java/codechronicle/semantic/Main.java", "parsers/java/codechronicle/semantic/MessageScanner.java", "parsers/go/main.go", "parsers/go/main_test.go"]) {
    assert.equal(fs.existsSync(path.join(packageRoot, file)), true);
  }
  for(const file of ["web/src/main.tsx","web/src/graph-layout.worker.ts","web/tsconfig.json","scripts/build-web.mjs","scripts/test-web-contract-messages.cjs","web-dist/index.html","web-dist/manifest.json","licenses/react-19.3.1.txt"])assert.equal(fs.existsSync(path.join(packageRoot,file)),true);
});

test("外层发行摘要被重新计算也不能掩盖前端源码与构建输入不一致",()=>{
  const source=path.join(packageRoot,"web/src/main.tsx"),manifestFile=path.join(packageRoot,"release-manifest.json"),originalSource=fs.readFileSync(source),originalManifest=fs.readFileSync(manifestFile);
  try{
    fs.appendFileSync(source,"\n// changed after browser build\n");const body=fs.readFileSync(source),manifest=JSON.parse(originalManifest.toString());
    const entry=manifest.files.find((file:{path:string})=>file.path==="web/src/main.tsx");entry.bytes=body.length;entry.sha256=hash(body);
    manifest.sourceHash=hash(JSON.stringify(manifest.files.filter((file:{path:string})=>!file.path.startsWith("dist/"))));fs.writeFileSync(manifestFile,JSON.stringify(manifest));
    assert.throws(()=>inspectInternalRelease(packageRoot),/Web 来源或构建不一致/);
  }finally{fs.writeFileSync(source,originalSource);fs.writeFileSync(manifestFile,originalManifest);}
});

test("Go助手发行v2要求完整源码并禁止自报捆绑，旧v1清单仍可只读解释", () => {
  const file=path.join(packageRoot,"release-manifest.json"),bytes=fs.readFileSync(file),manifest=JSON.parse(bytes.toString());
  assert.equal(manifest.version,3);
  try{
    fs.writeFileSync(file,JSON.stringify({...manifest,distribution:{...manifest.distribution,goHelper:"bundled"}}));assert.throws(()=>inspectInternalRelease(packageRoot));
    const previous=structuredClone(manifest);previous.version=2;fs.writeFileSync(file,JSON.stringify(previous));assert.equal(inspectInternalRelease(packageRoot).status,"verified");
    const legacy=structuredClone(manifest);legacy.version=1;delete legacy.distribution.goHelper;fs.writeFileSync(file,JSON.stringify(legacy));assert.equal(inspectInternalRelease(packageRoot).status,"verified");
    const goFile=path.join(packageRoot,"parsers/go/main.go"),original=fs.readFileSync(goFile);fs.writeFileSync(file,bytes);
    try{fs.appendFileSync(goFile,"\n// changed helper\n");assert.throws(()=>inspectInternalRelease(packageRoot));}finally{fs.writeFileSync(goFile,original);}
  }finally{fs.writeFileSync(file,bytes);}
});

test("release check is read-only and rejects mismatched external hash, changed bytes and extra empty directories", () => {
  const manifestFile = path.join(packageRoot, "release-manifest.json"), old = fs.readFileSync(manifestFile), time = fs.statSync(manifestFile).mtimeMs;
  inspectInternalRelease(packageRoot); assert.deepEqual(fs.readFileSync(manifestFile), old); assert.equal(fs.statSync(manifestFile).mtimeMs, time);
  assert.throws(() => inspectInternalRelease(packageRoot, "0".repeat(64)), /摘要/);
  const changed = path.join(packageRoot, "README.md"), prior = fs.readFileSync(changed);
  fs.appendFileSync(changed, "changed"); assert.throws(() => inspectInternalRelease(packageRoot), /摘要|容量/); fs.writeFileSync(changed, prior);
  const empty = path.join(packageRoot, "empty-extra"); fs.mkdirSync(empty);
  assert.throws(() => inspectInternalRelease(packageRoot), /目录/); fs.rmdirSync(empty);
  assert.equal(inspectInternalRelease(packageRoot, manifestHash).status, "verified");
});

test("发行v3要求消息助手与脚本，旧v2清单不要求尚未存在的消息文件", () => {
  const file = path.join(packageRoot, "release-manifest.json"), original = fs.readFileSync(file), manifest = JSON.parse(original.toString());
  const names = ["scripts/test-web-contract-messages.cjs", "parsers/java/codechronicle/semantic/MessageScanner.java"], saved = names.map(name => ({ name, bytes: fs.readFileSync(path.join(packageRoot, name)) }));
  try {
    for (const entry of saved) fs.unlinkSync(path.join(packageRoot, entry.name));
    const altered = { ...manifest, files: manifest.files.filter((entry: { path: string }) => !names.includes(entry.path)) };
    altered.sourceHash = hash(JSON.stringify(altered.files.filter((entry: { path: string }) => !entry.path.startsWith("dist/"))));
    fs.writeFileSync(file, JSON.stringify(altered)); assert.throws(() => inspectInternalRelease(packageRoot), /集合/);
    altered.version = 2; fs.writeFileSync(file, JSON.stringify(altered)); assert.equal(inspectInternalRelease(packageRoot).status, "verified");
  } finally {
    for (const entry of saved) fs.writeFileSync(path.join(packageRoot, entry.name), entry.bytes);
    fs.writeFileSync(file, original);
  }
});

test("release refuses overwrite and archive paths inside application code before changing source", () => {
  assert.throws(() => prepareInternalRelease(packageRoot), /新目录/);
  const protectedOutput = path.resolve(__dirname, "release-danger-output");
  assert.throws(() => prepareInternalRelease(protectedOutput), /源码目录/); assert.equal(fs.existsSync(protectedOutput), false);
});

test("release metadata cannot silently claim bundled dependencies or public publication", () => {
  const file = path.join(packageRoot, "release-manifest.json"), original = fs.readFileSync(file);
  const raw = JSON.parse(original.toString("utf8"));
  for (const mutation of [
    { ...raw, distribution: { ...raw.distribution, dependencies: "bundled" } },
    { ...raw, distribution: { ...raw.distribution, publicRelease: "approved" } },
    { ...raw, extra: true },
    { ...raw, application: { ...raw.application, version: "9.9.9" } },
  ]) {
    fs.writeFileSync(file, JSON.stringify(mutation)); assert.throws(() => inspectInternalRelease(packageRoot));
  }
  fs.writeFileSync(file, original);
});

test("package CLI works with an explicit existing dependency cache; no claim of target-machine installation", () => {
  const result = spawnSync(process.execPath, [path.join(packageRoot, "dist/project/cli.js"), "--help"], {
    cwd: packageRoot, windowsHide: true, encoding: "utf8", timeout: 30000,
    env: { ...process.env, NODE_PATH: path.resolve(__dirname, "../../node_modules") },
  });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /doctor/); assert.match(result.stdout, /release-check/);
});

test("release CLI rejects duplicate/unrelated flags before configuration and can verify a concrete package", async () => {
  for (const args of [["release-check", "--package", packageRoot, "--config", "unread.json"],
    ["release-prepare", "--output", "x", "--probe-services"], ["release-check", "--package", packageRoot, "--package", packageRoot]]) {
    await assert.rejects(() => projectMain(args));
  }
  assert.equal(await projectMain(["release-check", "--package", packageRoot, "--expected-hash", manifestHash]), 0);
});
