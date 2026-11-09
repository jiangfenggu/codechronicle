/** 前端显式构建：先在新目录生成和验收，再发布；旧目录移入独立归档，不递归清除未知文件。 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { build } from "vite";
import assets from "../dist/project/web-assets.js";
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),".."),target=path.join(root,"web-dist");
const inputs=assets.webBuildInputs(root),scratch=fs.mkdtempSync(path.join(os.tmpdir(),"gitpull-web-build-"));
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
await build({configFile:false,root:path.join(root,"web"),base:"/ui/",publicDir:false,
  esbuild:{jsx:"automatic"},build:{outDir:scratch,emptyOutDir:false,sourcemap:false,target:"es2022",minify:true},worker:{format:"es"}});
const files=fs.readdirSync(scratch,{recursive:true,withFileTypes:true}).filter(row=>row.isFile()).map(row=>{
  const full=path.join(row.parentPath,row.name),name=path.relative(scratch,full).replaceAll("\\","/"),bytes=fs.readFileSync(full);
  if(!assets.webAssetName(name))throw new Error("构建输出存在未声明资源");return {path:name,bytes:bytes.length,sha256:digest(bytes)};
}).sort((a,b)=>a.path<b.path?-1:1);
fs.writeFileSync(path.join(scratch,"manifest.json"),JSON.stringify({version:1,kind:"web-build",inputs,files},null,2)+"\n");
assets.inspectWebBuild(scratch);
if(JSON.stringify(inputs)!==JSON.stringify(assets.webBuildInputs(root)))throw new Error("构建期间前端输入变化");
// rename 在跨盘时不可靠；先复制到工具目录内的新位置，再进行同盘原子目录切换。
const archive=path.join(root,".local/web-builds");fs.mkdirSync(archive,{recursive:true});
const candidate=fs.mkdtempSync(path.join(archive,"candidate-"));fs.cpSync(scratch,candidate,{recursive:true,errorOnExist:true,force:false});
assets.inspectWebBuild(candidate);
if(fs.existsSync(target)){
  // 升级时旧清单可能采用旧输入集合，不能用新版协议阻止合法重建；保留整个普通目录供核对。
  const stat=fs.lstatSync(target);if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error("拒绝替换非普通 Web 产物目录");
  fs.renameSync(target,path.join(archive,`previous-${Date.now()}`));
}
fs.renameSync(candidate,target);
process.stdout.write(`WEB_BUILD=${target} files=${files.length} bytes=${files.reduce((sum,file)=>sum+file.bytes,0)}\n`);
