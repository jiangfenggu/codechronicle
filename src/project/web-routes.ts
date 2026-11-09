import type { CandidateWebAction } from "./candidate-web-types";
/**
 * 本地工作台 HTTP 适配：会话、只读 API、静态资源，以及显式 allowTasks 的提交/取消。
 * 旧 /v1/* Bearer 协议保留；K/X 人审、整理审核和 D 应用走独立精确命令；E3 与配置编辑未开放。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { hash } from "./paths";
import { QueryError } from "./query-snapshot";
import { ProjectQueryService } from "./query-service";
import { WebSessions } from "./web-session";
import { parseWebConfig } from "./web-config";
import { parseContractJson } from "./contract-json-source";
import { inspectWebBuild, readWebAsset, WEB_ASSET_ROOT, webAssetName } from "./web-assets";
import type { ProjectConfig } from "./types";
import type { WebSessionHooks } from "./web-types";
import type {WebJobPort} from "./job-types";
import {JobError} from "./job-store";
import {parseJobInput} from "./service-actions";
import type {WebGovernancePort} from "./web-command-types";
import type {TermWebAction} from "./term-web-validation";
import type {RelationWebAction} from "./relation-web-validation";
import type {EvolutionWebAction} from "./evolution-web-types";
import type {CacheWebAction} from "./cache-web-types";
/**
 * 创建固定项目的 HTTP 适配器，不建立索引、不写原生账本。
 * @param cfg 已规范化配置，Web 必须显式启用且只监听回环。
 * @param token 由现有 server 在启动时读取的令牌，不写会话存储。
 * @param hooks 内部测试时钟和响应同步点，不能从客户端传入。
 * @param jobs 由同一服务注入的任务端口，缺失时拒绝写任务，不能自行创建第二个队列。
 * @param governance 独立审核端口，缺失时拒绝治理写入；不复用模型任务 executor。
 * @returns 关闭时为 null；否则返回处理器和停机时撤销会话的函数。只读路由不创建任务记录。
 */
export function createWebRoutes(cfg: ProjectConfig, token: string, hooks: WebSessionHooks = {}, jobs?:WebJobPort,governance?:WebGovernancePort) {
    const settings = parseWebConfig(cfg.web, cfg.server);
    if (!settings?.enabled)
        return null;
    const sessions = new WebSessions(token, settings, hash(JSON.stringify([cfg.output, cfg.server!.host, cfg.server!.port])), hooks), query = new ProjectQueryService(cfg);
    let active = 0, stopping = false;
    const reply = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => {
        const encoded = JSON.stringify(body);
        if (Buffer.byteLength(encoded) > settings.maxQueryBytes)
            throw new QueryError(413, "web-response-budget");
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'", "Referrer-Policy": "no-referrer", ...extra });
        res.end(encoded);
    };
    /** 有界请求体；即使客户端不提供 Content-Length，也按实际 Buffer 字节计数。 */
    const body = async (req: IncomingMessage,maximum=8192) => {
        if ((req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json" || req.headers["content-encoding"] !== undefined)
            throw new QueryError(415, "web-json-required");
        if (Number(req.headers["content-length"]) > maximum)
            throw new QueryError(413, "web-body-budget");
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            const bytes = Buffer.from(chunk);
            if ((size += bytes.length) > maximum)
                throw new QueryError(413, "web-body-budget");
            chunks.push(bytes);
        }
        try {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
            // 复用纯 JSON 校验器拒绝重复解码键；不调用任何契约解析工具或读取业务文件。
            parseContractJson(text, maximum===8192?100:10000, maximum===8192?8:32);
            return JSON.parse(text) as unknown;
        }
        catch {
            throw new QueryError(400, "web-json-invalid");
        }
    };
    return { clear: () => { stopping = true; sessions.clear(); }, handle: async (req: IncomingMessage, res: ServerResponse, origin: string): Promise<boolean> => {
            if(!req.url)return false;
            const staticRequest=req.url==="/ui"||req.url?.startsWith("/ui/");
            if (!staticRequest&&!req.url?.startsWith("/ui-api/"))
                return false;
            let counted = false;
            try {
                sessions.checkOrigin(req, origin, req.method !== "GET");
                if (stopping)
                    throw new QueryError(503, "web-service-stopping");
                if(staticRequest){
                    if(req.method!=="GET"&&req.method!=="HEAD")throw new QueryError(405,"web-method-not-allowed");
                    if(Number(req.headers["content-length"]??0)>0||req.headers["transfer-encoding"])throw new QueryError(400,"web-body-not-allowed");
                    // 静态入口是公开登录壳，不含项目正文。路径必须原样匹配白名单，不能 URL 归一化后绕过穿越检查。
                    const relative=req.url==="/ui"||req.url==="/ui/"?"index.html":req.url!.slice(4);
                    if(!webAssetName(relative))throw new QueryError(404,"web-asset-not-found");
                    let bytes:Buffer;
                    try{const manifest=inspectWebBuild(WEB_ASSET_ROOT),file=manifest.files.find(file=>file.path===relative);
                        if(!file)throw new QueryError(404,"web-asset-not-found");bytes=readWebAsset(WEB_ASSET_ROOT,file);
                    }catch(error){throw error instanceof QueryError?error:new QueryError(503,"web-assets-not-built-or-changed");}
                    res.writeHead(200,{"Content-Type":relative.endsWith(".html")?"text/html; charset=utf-8":relative.endsWith(".css")?"text/css; charset=utf-8":"text/javascript; charset=utf-8",
                        "Content-Length":bytes.length,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer",
                        "Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; worker-src 'self'; img-src 'self' data:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
                        "Cross-Origin-Resource-Policy":"same-origin"});
                    res.end(req.method==="HEAD"?undefined:bytes);return true;
                }
                if (!req.url.startsWith("/ui-api/v1/") || req.url.length > 40000 || /%(?![a-f0-9]{2})/i.test(req.url) || req.url.includes("#"))
                    throw new QueryError(404, "web-route-not-found");
                const url = new URL(req.url, origin), params: Record<string, string> = Object.create(null) as Record<string, string>;
                for (const [key, value] of url.searchParams) {
                    if (Object.hasOwn(params, key))
                        throw new QueryError(400, "web-query-duplicate");
                    params[key] = value;
                }
                const route = url.pathname.slice("/ui-api/v1/".length);
                if ((req.method === "GET" || req.method === "DELETE") && (Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"]))
                    throw new QueryError(400, "web-body-not-allowed");
                if (route === "session") {
                    if (Object.keys(params).length)
                        throw new QueryError(400, "web-session-query-not-allowed");
                    if (req.method === "POST") {
                        const raw = await body(req);
                        if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).join(",") !== "token")
                            throw new QueryError(400, "web-session-fields-invalid");
                        if (stopping)
                            throw new QueryError(503, "web-service-stopping");
                        const result = sessions.login((raw as {
                            token: unknown;
                        }).token, req.socket.remoteAddress!);
                        reply(res, 201, result.view, { "Set-Cookie": result.cookie });
                    }
                    else if (req.method === "GET")
                        reply(res, 200, { ...sessions.authorize(req), candidateReview:cfg.web?.allowReview===true&&cfg.memoryEvolution?.enabled===true, candidateImport:cfg.web?.allowCandidateImport===true&&cfg.memoryEvolution?.enabled===true, allowGeneration:cfg.web?.allowGeneration===true });
                    else if (req.method === "DELETE")
                        reply(res, 200, { status: "signed-out" }, { "Set-Cookie": sessions.logout(req) });
                    else
                        throw new QueryError(405, "web-method-not-allowed");
                    return true;
                }
                sessions.authorize(req);
                const candidateCommand=/^candidate-commands\/([a-f0-9-]{36})$/.exec(route);
                if(candidateCommand&&req.method==="GET") {
                    if(Object.keys(params).length)throw new QueryError(400,"web-query-invalid");if(!governance)throw new QueryError(503,"web-governance-unavailable");if(active>=2)throw new QueryError(429,"web-query-capacity");active++;counted=true;
                    const result=governance.inspectCandidate(candidateCommand[1]!);sessions.authorize(req);reply(res,200,result);return true;
                }
                if(["commands/candidate-review","commands/candidate-import"].includes(route)&&req.method==="POST") {
                    if(Object.keys(params).length)throw new QueryError(400,"web-query-invalid");sessions.authorizeWrite(req);if(!governance)throw new QueryError(503,"web-governance-unavailable");
                    const raw=await body(req,Math.min(cfg.server!.maxBodyBytes,16000));if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorizeWrite(req);
                    const result=await governance.candidate(route.slice("commands/".length) as CandidateWebAction,raw,()=>{if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorizeWrite(req);});
                    sessions.authorize(req);reply(res,200,result);return true;
                }
                const cacheCommand=/^cache-commands\/([a-f0-9-]{36})$/.exec(route);
                if(cacheCommand&&req.method==="GET"){if(Object.keys(params).length)throw new QueryError(400,"web-query-invalid");if(!governance)throw new QueryError(503,"web-governance-unavailable");reply(res,200,governance.inspectCache(cacheCommand[1]!));return true;}
                if(["cache-plan","cache-review","cache-apply","cache-restore"].some(action=>route===`commands/${action}`)&&req.method==="POST"){
                    if(Object.keys(params).length)throw new QueryError(400,"web-query-invalid");sessions.authorizeWrite(req);if(!governance)throw new QueryError(503,"web-governance-unavailable");
                    const raw=await body(req,Math.min(cfg.server!.maxBodyBytes,16000));if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorizeWrite(req);
                    const result=await governance.cache(route.slice("commands/".length) as CacheWebAction,raw);if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorize(req);reply(res,200,result);return true;
                }
                const termCommand=/^term-commands\/([a-f0-9-]{36})$/.exec(route);
                if(termCommand&&req.method==="GET"){if(Object.keys(params).length)throw new QueryError(400,"web-query-invalid");if(!governance)throw new QueryError(503,"web-governance-unavailable");if(active>=2)throw new QueryError(429,"web-query-capacity");active++;counted=true;reply(res,200,governance.inspectTerm(termCommand[1]!));return true;}
                if(["commands/term-propose","commands/term-revise","commands/term-review"].includes(route)&&req.method==="POST"){
                    if(!settings.allowReview)throw new QueryError(403,"web-review-disabled");if(Object.keys(params).length)throw new QueryError(400,"web-query-invalid");sessions.authorizeWrite(req);if(!governance)throw new QueryError(503,"web-governance-unavailable");const raw=await body(req,Math.min(cfg.server!.maxBodyBytes,16000));if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorizeWrite(req);const result=await governance.term(route.slice("commands/".length) as TermWebAction,raw);if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorize(req);reply(res,200,result);return true;
                }
                const relationCommand=/^relation-commands\/([a-f0-9-]{36})$/.exec(route);
                if(relationCommand&&req.method==="GET"){
                    if(Object.keys(params).length)throw new QueryError(400,"web-query-invalid");if(!governance)throw new QueryError(503,"web-governance-unavailable");if(active>=2)throw new QueryError(429,"web-query-capacity");active++;counted=true;const result=await governance.inspectRelation(relationCommand[1]!);if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorize(req);reply(res,200,result);return true;
                }
                if(["commands/relation-save","commands/relation-review","commands/relation-convert"].includes(route)&&req.method==="POST"){
                    if(!settings.allowReview)throw new QueryError(403,"web-review-disabled");if(Object.keys(params).length)throw new QueryError(400,"web-query-invalid");sessions.authorizeWrite(req);if(!governance)throw new QueryError(503,"web-governance-unavailable");const raw=await body(req,Math.min(cfg.server!.maxBodyBytes,16000));if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorizeWrite(req);const result=await governance.relation(route.slice("commands/".length) as RelationWebAction,raw);if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorize(req);reply(res,200,result);return true;
                }
                const evolutionCommand=/^evolution-commands\/([a-f0-9-]{36})$/.exec(route);
                if(evolutionCommand&&req.method==="GET"){
                    if(Object.keys(params).length)throw new QueryError(400,"web-query-invalid");if(!governance)throw new QueryError(503,"web-governance-unavailable");if(active>=2)throw new QueryError(429,"web-query-capacity");active++;counted=true;reply(res,200,governance.inspectEvolution(evolutionCommand[1]!));return true;
                }
                if(["commands/evolution-review","commands/evolution-convert"].includes(route)&&req.method==="POST"){
                    if(!settings.allowReview)throw new QueryError(403,"web-review-disabled");if(Object.keys(params).length)throw new QueryError(400,"web-query-invalid");sessions.authorizeWrite(req);if(!governance)throw new QueryError(503,"web-governance-unavailable");
                    const raw=await body(req,Math.min(cfg.server!.maxBodyBytes,16000));if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorizeWrite(req);
                    const result=await governance.evolution(route.slice("commands/".length) as EvolutionWebAction,raw);if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorize(req);reply(res,200,result);return true;
                }
                const submission=/^submissions\/([a-f0-9-]{36})$/.exec(route),cancel=/^jobs\/([a-f0-9-]{36})\/cancel$/.exec(route);
                if(route==="capabilities"){
                    if(req.method!=="GET"||Object.keys(params).length)throw new QueryError(400,"web-capabilities-request-invalid");
                    const cacheEnabled=cfg.cacheMaintenance?.enabled===true;
                    reply(res,200,{version:1,candidateReview:cfg.web?.allowReview===true&&cfg.memoryEvolution?.enabled===true,candidateImport:cfg.web?.allowCandidateImport===true&&cfg.memoryEvolution?.enabled===true, allowGeneration:cfg.web?.allowGeneration===true,termReview:settings.allowReview&&cfg.memoryEvolution?.enabled===true,aliasRanking:cfg.memoryEvolution?.aliasRanking===true,relationGovernance:settings.allowReview&&cfg.memoryEvolution?.enabled===true&&cfg.memoryGovernance?.maintenance?.enabled===true,evolutionReview:settings.allowReview&&cfg.memoryEvolution?.enabled===true,evolutionConvert:settings.allowReview&&cfg.memoryEvolution?.enabled===true&&cfg.memoryGovernance?.maintenance?.enabled===true,allowTasks:settings.allowTasks,actions:settings.allowTasks?cfg.server!.allowedActions.filter(action=>action!=="cache-plan"):[],allowReview:settings.allowReview,reviewActions:settings.allowReview?["memory-review","maintenance-review",...(cacheEnabled?["cache-review"]:[])]:[],allowApply:settings.allowApply,applyActions:settings.allowApply?["maintenance-apply",...(cacheEnabled&&cfg.cacheMaintenance?.allowQuarantine?["cache-apply","cache-restore"]:[])]:[],cachePlan:settings.allowTasks&&cacheEnabled&&cfg.server!.allowedActions.includes("cache-plan"),maxBodyBytes:cfg.server!.maxBodyBytes});return true;
                }
                const command=/^commands\/([a-f0-9-]{36})$/.exec(route);
                if(command&&req.method==="GET"){
                    if(Object.keys(params).length)throw new QueryError(400,"web-path-query-not-allowed");if(!governance)throw new QueryError(503,"web-governance-unavailable");reply(res,200,governance.inspect(command[1]!));return true;
                }
                if(["commands/memory-review","commands/maintenance-review","commands/maintenance-apply"].includes(route)&&req.method==="POST"){
                    const apply=route==="commands/maintenance-apply";
                    if(apply?!settings.allowApply:!settings.allowReview)throw new QueryError(403,apply?"web-apply-disabled":"web-review-disabled");
                    if(Object.keys(params).length)throw new QueryError(400,"web-path-query-not-allowed");
                    sessions.authorizeWrite(req);if(!governance)throw new QueryError(503,"web-governance-unavailable");
                    const raw=await body(req,Math.min(cfg.server!.maxBodyBytes,128000));if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorizeWrite(req);
                    const result=await (apply?governance.applyMaintenance(raw):route==="commands/maintenance-review"?governance.reviewMaintenance(raw):governance.review(raw));if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorize(req);reply(res,200,result);return true;
                }
                if(submission&&req.method==="GET"){
                    if(Object.keys(params).length)throw new QueryError(400,"web-path-query-not-allowed");if(!jobs)throw new QueryError(503,"web-jobs-unavailable");
                    reply(res,200,jobs.inspect(submission[1]!));return true;
                }
                if(req.method==="POST"&&(route==="jobs"||cancel)&&(settings.allowTasks||cancel)){
                    if(Object.keys(params).length)throw new QueryError(400,"web-path-query-not-allowed");
                    sessions.authorizeWrite(req);if(!jobs)throw new QueryError(503,"web-jobs-unavailable");
                    const raw=await body(req,cfg.server!.maxBodyBytes);
                    if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorizeWrite(req);
                    if(cancel){if(!raw||typeof raw!=="object"||Array.isArray(raw)||Object.keys(raw).length)throw new QueryError(400,"web-cancel-fields-invalid");reply(res,200,jobs.cancel(cancel[1]!));return true;}
                    if(!raw||typeof raw!=="object"||Array.isArray(raw)||Object.keys(raw).sort().join(",")!=="input,requestId")throw new QueryError(400,"web-submission-fields-invalid");
                    const value=raw as {requestId:unknown;input:unknown};if(typeof value.requestId!=="string")throw new QueryError(400,"web-submission-fields-invalid");
                    let input;try{input=parseJobInput(value.input);}catch{throw new QueryError(400,"web-job-input-invalid");}
                    const result=await jobs.submit(value.requestId,input,()=>{if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorizeWrite(req);});
                    // 已受理后会话失效也不重放：客户端保留 requestId，重新登录后只读核对结果。
                    if(stopping)throw new QueryError(503,"web-service-stopping");sessions.authorize(req);reply(res,202,result);return true;
                }
                if (req.method !== "GET")
                    throw new QueryError(405, "web-read-only-route");
                if (active >= 2)
                    throw new QueryError(429, "web-query-capacity");
                active++;
                counted = true;
                const job = /^jobs\/([a-f0-9-]{36})$/.exec(route), artifact = /^artifacts\/([a-f0-9]{64})$/.exec(route);
                if ((job || artifact) && Object.keys(params).length)
                    throw new QueryError(400, "web-path-query-not-allowed");
                const result = await query.query(job ? "job" : artifact ? "artifact" : route, job || artifact ? { id: (job ?? artifact)![1]! } : params, { beforeVerify: hooks.beforeQueryVerify });
                if (stopping)
                    throw new QueryError(503, "web-service-stopping");
                sessions.authorize(req); // 查询等待期间退出/过期后，不再交付受保护正文。
                reply(res, 200, result, artifact ? { "Content-Disposition": `attachment; filename="artifact-${artifact[1]}.json"` } : {});
            }
            catch (error) {
                const status = error instanceof QueryError||error instanceof JobError ? error.status : 409, code = error instanceof QueryError||error instanceof JobError ? error.code : "query-state-invalid";
                if (!res.headersSent)
                    reply(res, status, { error: code });
                else
                    res.destroy();
                req.resume();
            }
            finally {
                if (counted)
                    active--;
            }
            return true;
        } };
}
