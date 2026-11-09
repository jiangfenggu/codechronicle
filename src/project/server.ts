/** 固定本地项目的服务适配器。认证/HTTP 与唯一 JobCoordinator 分离，旧 Bearer 契约保持。 */
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { executeJob, parseJobInput, type JobInput } from "./service-actions";
import { parseServerConfig } from "./server-config";
import type { ProjectConfig } from "./types";
import { acquireLock } from "./lock";
import { assertWritableStorage } from "./storage-compatibility";
import { acquireServiceTransition } from "./service-lifecycle";
import { createWebRoutes } from "./web-routes";
import { JobCoordinator } from "./job-coordinator";
import { ProjectActivity } from "./project-activity";
import type { JobCoordinatorHooks } from "./job-types";
import type { GenerationJobControl } from "./generation-job-service";
import {WebGovernance} from "./web-governance";
import type {WebGovernanceHooks} from "./web-command-types";
const digest = (s: string) => createHash("sha256").update(s).digest();
/**
 * 持服务锁启动唯一队列；Web 必须显式启用，写任务另受 allowTasks 和原动作白名单约束。
 * @param cfg 固定原生项目配置，不能由 HTTP 请求替换 root/output/命令。
 * @param executor 默认原生任务执行器；测试可注入受控本地执行器。
 * @param hooks 仅供故障测试的持久化同步点，不读取客户端提供的函数。
 * @param governanceHooks 只供治理命令提交边界测试，不能由配置或请求注入。
 * @returns 已监听 server 和幂等的优雅停止函数；停止会标记排队任务并等待活动任务。
 */
export async function startProjectServer(cfg: ProjectConfig, executor = (input: JobInput, control?: GenerationJobControl) => executeJob(cfg, input, control), hooks: JobCoordinatorHooks = {},governanceHooks:WebGovernanceHooks={}): Promise<{
    server: http.Server;
    close: () => Promise<void>;
}> {
    if (!cfg.server)
        throw new Error("serve需要server配置");
    assertWritableStorage(cfg.output, cfg.projectId);
    const config = parseServerConfig(cfg.server);
    const token = process.env[config.tokenEnv];
    if (!token || token.length < 32 || /[\s\x00-\x1f\x7f]/.test(token))
        throw new Error("服务令牌环境变量未设置或不足32字符/包含空白");
    const secret = digest(`Bearer ${token}`);
    // Web 默认为关闭；启用时在创建目录和锁之前校验固定回环配置。
    const activity = new ProjectActivity();
    const coordinator = new JobCoordinator(cfg, executor, hooks, activity);
    const governance=new WebGovernance(cfg,governanceHooks,activity);
    const web = createWebRoutes(cfg, token, {}, coordinator,governance);
    const dir = path.join(cfg.output, "service-jobs"), lock = path.join(dir, ".service.lock");
    let release: () => void;
    const transition = acquireServiceTransition(cfg.output);
    try {
        fs.mkdirSync(dir, { recursive: true });
        try {
            release = acquireLock(lock);
        }
        catch {
            throw new Error("服务目录已被占用；确认旧进程退出后检查service-jobs/.service.lock及恢复门");
        }
    }
    finally {
        transition();
    }
    let stopping = false;
    const reply = (res: http.ServerResponse, status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        res.end(JSON.stringify(body));
    };
    const server = http.createServer(async (req, res) => {
        try {
            if (web) {
                const address = server.address();
                if (address && typeof address !== "string") {
                    const host = config.host.includes(":") ? `[${config.host}]` : config.host;
                    if (await web.handle(req, res, `http://${host}:${address.port}`))
                        return;
                }
            }
            if (req.method === "GET" && req.url === "/health") {
            reply(res, stopping || coordinator.isStopping() ? 503 : 200, { status: stopping || coordinator.isStopping() ? "stopping" : "ok" });
                return;
            }
            if (!timingSafeEqual(digest(req.headers.authorization ?? ""), secret)) {
                reply(res, 401, { error: "Unauthorized" });
                req.resume();
                return;
            }
            if (req.method === "GET" && req.url === "/v1/capabilities") {
                reply(res, 200, { actions: config.allowedActions.filter(action=>action!=="cache-plan"), maxBodyBytes: config.maxBodyBytes, maxQueue: config.maxQueue });
                return;
            }
            const match = /^\/v1\/jobs\/([a-f0-9-]{36})$/.exec(req.url ?? "");
            if (req.method === "GET" && match) {
                const job = coordinator.inspectJob(match[1]!);
                if (!job) {
                    reply(res, 404, { error: "Job not found" });
                    return;
                }
                reply(res, 200, job);
                return;
            }
            if (req.method !== "POST" || req.url !== "/v1/jobs") {
                reply(res, 404, { error: "Not found" });
                req.resume();
                return;
            }
            if (stopping || coordinator.isStopping()) {
                reply(res, 503, { error: "Service stopping" });
                req.resume();
                return;
            }
            if (coordinator.atCapacity()) {
                reply(res, 429, { error: "Job capacity reached; retry later or archive completed job files while the service is stopped" });
                req.resume();
                return;
            }
            if ((req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") {
                reply(res, 415, { error: "Expected application/json" });
                req.resume();
                return;
            }
            if (Number(req.headers["content-length"]) > config.maxBodyBytes) {
                reply(res, 413, { error: "Request too large" });
                req.resume();
                return;
            }
            const chunks: Buffer[] = [];
            let bytes = 0;
            for await (const chunk of req.iterator({ destroyOnReturn: false })) {
                bytes += chunk.length;
                if (bytes > config.maxBodyBytes) {
                    reply(res, 413, { error: "Request too large" });
                    req.resume();
                    return;
                }
                chunks.push(Buffer.from(chunk));
            }
            let input: JobInput;
            try {
                input = parseJobInput(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            }
            catch {
                reply(res, 400, { error: "Invalid job fields" });
                return;
            }
            if (!config.allowedActions.includes(input.action)) {
                reply(res, 403, { error: "Action disabled" });
                return;
            }
            // Recheck after reading the body: concurrent uploads may have filled capacity.
            if (stopping || coordinator.isStopping() || coordinator.atCapacity()) {
                reply(res, 503, { error: "Job capacity unavailable" });
                return;
            }
            const job = coordinator.submitLegacy(input);
            reply(res, 202, { id: job.id, status: job.status });
            coordinator.kick();
        }
        catch {
            if (!res.headersSent)
                reply(res, 500, { error: "Service could not complete request" });
            else
                res.destroy();
        }
    });
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    server.maxHeadersCount = 64;
    server.maxConnections = 128;
    try {
        coordinator.load();
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(config.port, config.host, () => { server.removeListener("error", reject); resolve(); });
        });
    }
    catch (e) {
        release();
        throw e;
    }
    let closing: Promise<void> | undefined;
    return { server, close: () => closing ??= (async () => {
        stopping = true;governance.stop();
            web?.clear();
            coordinator.stop();
            const deadline = setTimeout(() => { coordinator.abortActive(); server.closeAllConnections(); }, config.shutdownGraceMs);
            try {
            await Promise.all([new Promise<void>((resolve) => server.close(() => resolve())), coordinator.drain(),governance.drain()]);
            }
            finally {
                clearTimeout(deadline);
                server.closeAllConnections();
                release();
            }
        })() };
}
