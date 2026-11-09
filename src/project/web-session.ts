/**
 * 本地浏览器会话：只存随机 session ID 的摘要，不写 output、不把凭证放 URL/日志/本地存储。
 * Java 对照：有界内存 SessionRepository；这只识别令牌持有者，不能解释为多人角色权限。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { QueryError } from "./query-snapshot";
import type { WebConfig, WebSessionHooks, WebSessionView } from "./web-types";
interface Session {
    created: number;
    touched: number;
    csrf: string;
}
const digest = (text: string) => createHash("sha256").update(text).digest();
const equal = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));
export class WebSessions {
    readonly cookieName: string;
    private readonly secret: Buffer;
    private readonly entries = new Map<string, Session>();
    private readonly failures = new Map<string, number[]>();
    private readonly clock: () => number;
    constructor(token: string, readonly config: WebConfig, readonly instanceId: string, hooks: WebSessionHooks = {}) {
        this.secret = digest(token);
        this.cookieName = `cc_session_${digest(instanceId + randomBytes(16).toString("hex")).toString("hex").slice(0, 20)}`;
        this.clock = hooks.now ?? Date.now;
    }
    /** 精确 origin/Host，不相信 X-Forwarded-*；只由绑定监听器提供预期 authority。 */
    checkOrigin(req: IncomingMessage, origin: string, requireOrigin = false): void {
        const expected = new URL(origin), hosts = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i]!.toLowerCase() === "host");
        const origins = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i]!.toLowerCase() === "origin");
        const remote = req.socket.remoteAddress;
        if (!remote || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote) || hosts.length !== 1 || req.headers.host !== expected.host || origins.length > 1 ||
            (requireOrigin ? req.headers.origin !== origin : req.headers.origin !== undefined && req.headers.origin !== origin) ||
            req.headers["sec-fetch-site"] !== undefined && !["same-origin", "none"].includes(String(req.headers["sec-fetch-site"])))
            throw new QueryError(403, "web-origin-rejected");
    }
    private prune(): void {
        const now = this.clock();
        for (const [key, value] of this.entries)
            if (now - value.created >= this.config.sessionMaxMs || now - value.touched >= this.config.sessionIdleMs || now < value.created || now < value.touched)
                this.entries.delete(key);
        for (const [key, values] of this.failures) {
            const kept = values.filter(time => now - time < 600000 && now >= time);
            if (kept.length)
                this.failures.set(key, kept);
            else
                this.failures.delete(key);
        }
    }
    private view(session: Session): WebSessionView { return { csrfToken: session.csrf, actor: "local-operator", expiresAt: Math.min(session.created + this.config.sessionMaxMs, session.touched + this.config.sessionIdleMs), absoluteExpiresAt: session.created + this.config.sessionMaxMs }; }
    private cookie(value: string, maxAge: number, secure: boolean): string { return `${this.cookieName}=${value}; Path=/ui-api/v1; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`; }
    /** 登录令牌只做恒定时间摘要比较；失败次数保留在有界连接来源窗口，不回显请求正文。 */
    login(token: unknown, remote: string, secure = false) {
        this.prune();
        const now = this.clock(), failures = this.failures.get(remote) ?? [];
        if (failures.length >= 20 || failures.filter(time => now - time < 60000).length >= 5)
            throw new QueryError(429, "web-login-rate-limited");
        if (typeof token !== "string" || token.length > 4096 || !timingSafeEqual(digest(token), this.secret)) {
            if (!this.failures.has(remote) && this.failures.size >= 16)
                throw new QueryError(429, "web-login-rate-limited");
            failures.push(now);
            this.failures.set(remote, failures);
            throw new QueryError(401, "web-login-invalid");
        }
        if (this.entries.size >= this.config.maxSessions)
            throw new QueryError(429, "web-session-capacity");
        const raw = randomBytes(32).toString("base64url"), key = digest(raw).toString("hex"), session: Session = { created: now, touched: now, csrf: randomBytes(32).toString("base64url") };
        this.entries.set(key, session);
        return { view: this.view(session), cookie: this.cookie(raw, Math.floor(this.config.sessionMaxMs / 1000), secure) };
    }
    private find(req: IncomingMessage): {
        key: string;
        session: Session;
    } {
        this.prune();
        const text = req.headers.cookie;
        if (typeof text !== "string" || text.length > 8192)
            throw new QueryError(401, "web-session-required");
        const cookies = text.split(";").map(value => value.trim()).filter(value => value.startsWith(this.cookieName + "="));
        if (cookies.length !== 1)
            throw new QueryError(401, "web-session-required");
        const raw = cookies[0]!.slice(this.cookieName.length + 1);
        if (!/^[A-Za-z0-9_-]{43}$/.test(raw))
            throw new QueryError(401, "web-session-invalid");
        const key = digest(raw).toString("hex"), session = this.entries.get(key);
        if (!session)
            throw new QueryError(401, "web-session-expired");
        return { key, session };
    }
    /** 认证后更新空闲时间；返回对象只含 CSRF/到期时间，不含会话原始秘密或配置令牌。 */
    authorize(req: IncomingMessage): WebSessionView { const { session } = this.find(req); session.touched = this.clock(); return this.view(session); }
    /** 写动作与退出共用 CSRF 校验，HTTP 路由还必须独立核对 Origin 和动作开关。 */
    authorizeWrite(req:IncomingMessage):WebSessionView{
        const view=this.authorize(req),csrf=req.headers["x-csrf-token"];
        if(typeof csrf!=="string"||!equal(csrf,view.csrfToken))throw new QueryError(403,"web-csrf-rejected");return view;
    }
    /** 登出也属于写操作，必须同时持有 cookie 和同会话 CSRF，删除后等待中的响应也会失败。 */
    logout(req: IncomingMessage, secure = false): string {
        const { key, session } = this.find(req), csrf = req.headers["x-csrf-token"];
        if (typeof csrf !== "string" || !equal(csrf, session.csrf))
            throw new QueryError(403, "web-csrf-rejected");
        this.entries.delete(key);
        return this.cookie("", 0, secure);
    }
    /** 服务停止/重启撤销全部会话；持久任务文件不保存 cookie/CSRF 或原令牌。 */
    clear(): void { this.entries.clear(); this.failures.clear(); }
}
