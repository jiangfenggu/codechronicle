/**
 * 工作台静态资源的固定根、构建输入与摘要清单。服务只读取清单登记的文件，不接受文件系统路径。
 * Java 对照：发布包的 ResourceRepository；来源核对供构建/发行使用，HTTP 读取只使用已验证文件集合。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { hash, safeJoin } from "./paths";
import { readCacheFile } from "./cache-storage";
import type {WebBuildFile,WebBuildManifest} from "./web-types";
const INPUTS = ["package.json", "package-lock.json", "web/tsconfig.json", "web/index.html", "scripts/build-web.mjs", "src/project/web-assets.ts"];
export const WEB_ASSET_ROOT = path.resolve(__dirname, "../../web-dist");
export const webAssetName = (name: string): boolean => name === "index.html" || /^assets\/[A-Za-z0-9_-]+(?:\.worker)?-[A-Za-z0-9_-]+\.(?:js|css)$/.test(name);
/** 固定应用目录内枚举前端输入；不跟随链接，不复制业务资料或工具 node_modules。 */
export function webBuildInputs(root: string): WebBuildFile[] {
    const names = [...INPUTS], pending = ["web/src"];
    while (pending.length) {
        const directory = pending.pop()!;
        for (const item of fs.readdirSync(safeJoin(root, directory), { withFileTypes: true })) {
            const name = `${directory}/${item.name}`;
            if (names.length > 200 || item.isSymbolicLink())
                throw new Error("Web 输入集合无效");
            if (item.isDirectory())
                pending.push(name);
            else if (item.isFile() && /\.(?:ts|tsx|css)$/.test(name))
                names.push(name);
            else
                throw new Error("Web 输入存在未声明文件");
        }
    }
    return names.sort().map(name => {
        const file = readCacheFile(root, name, 2000000);
        if (fs.statSync(safeJoin(root, name)).nlink !== 1)
            throw new Error("Web 输入不能是硬链接");
        return { path: name, bytes: file.bytes.length, sha256: file.hash };
    });
}
/**
 * 有界读取构建清单和完整输出集合，拒绝额外文件、缺失、链接、摘要或入口不符。
 * @param root 固定应用 web-dist 目录；测试使用独立临时副本。
 * @returns 已验证的不可变文件清单，HTTP 每次读取仍核对字节。
 * @throws 未构建或产物损坏时拒绝，不在服务启动时偷偷运行 Vite。
 */
export function inspectWebBuild(root: string): WebBuildManifest {
    const raw = JSON.parse(readCacheFile(root, "manifest.json", 128000).bytes.toString("utf8")) as WebBuildManifest;
    if (!raw || Object.keys(raw).sort().join(",") !== "files,inputs,kind,version" || raw.version !== 1 || raw.kind !== "web-build" ||
        !Array.isArray(raw.files) || !Array.isArray(raw.inputs) || raw.files.length > 64 || raw.inputs.length > 200)
        throw new Error("Web 清单结构无效");
    for (const entries of [raw.files, raw.inputs]) {
        if (new Set(entries.map(file => file.path)).size !== entries.length || entries.some(file => !file || Object.keys(file).sort().join(",") !== "bytes,path,sha256" ||
            typeof file.path !== "string" || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > 2000000 || !/^[a-f0-9]{64}$/.test(file.sha256)))
            throw new Error("Web 清单文件无效");
    }
    if (raw.files.reduce((sum, file) => sum + file.bytes, 0) > 8000000)
        throw new Error("Web 静态资源超过整体预算");
    if (!raw.files.some(file => file.path === "index.html") || raw.files.some(file => !webAssetName(file.path)) || INPUTS.some(name => !raw.inputs.some(file => file.path === name)))
        throw new Error("Web 清单入口无效");
    const actual: string[] = [];
    for (const item of fs.readdirSync(root, { withFileTypes: true })) {
        if (item.isFile())
            actual.push(item.name);
        else if (item.isDirectory() && item.name === "assets") {
            for (const child of fs.readdirSync(safeJoin(root, "assets"), { withFileTypes: true })) {
                if (!child.isFile() || actual.length > 64)
                    throw new Error("Web 产物目录无效");
                actual.push(`assets/${child.name}`);
            }
        }
        else
            throw new Error("Web 产物目录无效");
    }
    if (JSON.stringify(actual.sort()) !== JSON.stringify(["manifest.json", ...raw.files.map(file => file.path)].sort()))
        throw new Error("Web 产物集合不符");
    for (const file of raw.files)
        readWebAsset(root, file);
    return raw;
}
/** 每次请求重新核验文件身份与摘要，不能因启动时验证通过就信任后来替换的脚本。 */
export function readWebAsset(root: string, file: WebBuildFile): Buffer {
    const bytes = readCacheFile(root, file.path, file.bytes).bytes;
    if (fs.statSync(safeJoin(root, file.path)).nlink !== 1 || bytes.length !== file.bytes || hash(bytes) !== file.sha256)
        throw new Error("Web 资源已变化");
    return bytes;
}
