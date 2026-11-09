/**
 * 浏览器入口与会话状态机。应用以 cookie 恢复会话，CSRF 只在内存；退出/401 时卸载所有受保护页面。
 * Java 对照：React state 是界面状态，更新触发重渲染；effect 管理生命周期，返回函数负责撤销监听。
 */
import { Component, useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { request, ApiError } from "./api";
import { SourceDrawer } from "./components";
import { Overview, Sources, Records, Contracts } from "./pages";
import { WorkflowPage } from "./workflow-page";
import { CommitTriggersPage } from "./commit-triggers";
import {SemanticMaintenancePage} from "./semantic-maintenance";
import {TermsPage} from "./terms-page";
import {EvolutionPage} from "./evolution-page";
import {CachePage} from "./cache-page";
import { StoragePage } from "./storage-page";
import {TaskPage} from "./task-page";
import { GraphPage } from "./graph-page";
import type { Page, Session, SourceSelection } from "./types";
import "./styles.css";
const navigation: {
    id: Page;
    label: string;
    icon: string;
}[] = [{ id: "overview", label: "项目概览", icon: "◈" }, { id: "sources", label: "源码浏览", icon: "≡" }, { id: "graph", label: "代码图探索", icon: "⌘" }, { id: "contracts", label: "契约关系", icon: "⇄" }, { id: "memories", label: "知识与经验", icon: "K" }, { id: "maintenance", label: "整理提案", icon: "◇" }, { id: "jobs", label: "运行记录", icon: "◷" }, { id: "artifacts", label: "结果产物", icon: "▤" },{id:"cache",label:"缓存与隔离",icon:"▥"},{id:"storage",label:"存储维护",icon:"▦"},{id:"evolution",label:"知识演进",icon:"↝"},{id:"terms",label:"术语与别名",icon:"T"},{id:"workflow",label:"候选工作区",icon:"W"},{id:"commit-triggers",label:"提交触发记录",icon:"C"},{id:"semantic-memory",label:"语义维护观察",icon:"S"}];
function selectedPage(): Page { const value = location.hash.slice(1).split("?")[0]; return navigation.find(item => item.id === value)?.id ?? "overview"; }
function App() {
    const [session, setSession] = useState<Session | null>(null), [checking, setChecking] = useState(true), [page, setPage] = useState<Page>(selectedPage), [source, setSource] = useState<SourceSelection | null>(null), [notice, setNotice] = useState("");
    useEffect(() => {
        const controller = new AbortController();
        void request<Session>("session", { signal: controller.signal, notifyUnauthorized: false }).then(setSession).catch(e => { if (!controller.signal.aborted && !(e instanceof ApiError && e.status === 401))
            setNotice(e.message); }).finally(() => { if (!controller.signal.aborted)
            setChecking(false); });
        const expire = () => { setSession(null); setSource(null); setNotice("会话已失效，请重新登录。"); };
        const route = () => { setPage(selectedPage()); setSource(null); };
        window.addEventListener("gitpull-session-expired", expire);
        window.addEventListener("hashchange", route);
        return () => { controller.abort(); window.removeEventListener("gitpull-session-expired", expire); window.removeEventListener("hashchange", route); };
    }, []);
    const navigate = (next: Page) => { setSource(null); setPage(next); location.hash = next; };
    const logout = async () => { if (!session)
        return; try {
        await request("session", { method: "DELETE", csrf: session.csrfToken });
        setSession(null);
        setSource(null);
        setNotice("已退出。重新进入需要本机令牌。");
    }
    catch (error) {
        setNotice(error instanceof Error ? error.message : "退出失败，请重试。");
    } };
    if (checking)
        return <div className="boot"><Brand /><p role="status">正在确认本机会话…</p></div>;
    if (!session)
        return <Login notice={notice} onLogin={value => { setSession(value); setNotice(""); }}/>;
    return <div className="app-shell"><a className="skip-link" href="#main-content" onClick={e => { e.preventDefault(); document.getElementById("main-content")?.focus(); }}>跳到主要内容</a>
    <aside className="sidebar"><Brand /><div className="sidebar-caption">工程知识工作台</div><nav aria-label="工作台导航">{navigation.map(item => <a key={item.id} href={`#${item.id}`} aria-current={page === item.id ? "page" : undefined} onClick={() => setSource(null)}><span className="nav-icon" aria-hidden="true">{item.icon}</span>{item.label}</a>)}</nav><footer><span className="connection-dot"/> 本地 · 单操作者<span className="sidebar-note">所有查询均保留来源边界</span></footer></aside>
    <div className="workspace"><header className="topbar"><span>工作台 <span className="crumb">/ {navigation.find(item => item.id === page)?.label}</span></span><div><span className="readonly-tag">本地工作台</span><button className="quiet" onClick={() => void logout()}>退出登录</button></div></header>
      <main id="main-content" tabIndex={-1}>{notice && <p role="alert" className="notice error">{notice}</p>}
        <PageBoundary key={page}>{page === "overview" ? <Overview navigate={navigate}/> : page === "sources" ? <Sources onSource={setSource}/> : page === "graph" ? <GraphPage onSource={setSource}/> : page === "contracts" ? <Contracts onSource={setSource}/> : page === "jobs" ? <TaskPage session={session} onSource={setSource}/> : page === "storage" ? <StoragePage/> : page === "cache" ? <CachePage session={session}/> : page === "workflow" ? <WorkflowPage csrf={session.csrfToken}/> : page === "commit-triggers" ? <CommitTriggersPage/> : page === "semantic-memory" ? <SemanticMaintenancePage/> : page === "terms" ? <TermsPage csrf={session.csrfToken}/> : page === "evolution" ? <EvolutionPage onSource={setSource} csrf={session.csrfToken}/> : <Records key={page} kind={page} onSource={setSource} csrf={session.csrfToken}/>}</PageBoundary>
      </main><footer className="workspace-footer">Gitpull · 原生证据与工程记忆<span>模型质量、真实构建与目标环境需独立验收</span></footer>
    </div>{source && <SourceDrawer key={source.fileId + source.contentHash + source.startLine} source={source} onClose={() => setSource(null)}/>}</div>;
}
/** React 渲染错误边界：出错时保留导航，清除损坏视图；不把异常正文或业务对象放到错误提示中。 */
class PageBoundary extends Component<{children:ReactNode},{failed:boolean}> {
    state={failed:false};
    static getDerivedStateFromError(){return {failed:true};}
    render(){return this.state.failed?<section className="notice error" role="alert"><p>页面资料无法显示，请重新加载。来源与原生记录未被修改。</p><button onClick={()=>this.setState({failed:false})}>重新加载页面</button></section>:this.props.children;}
}
function Brand() { return <div className="brand"><span className="brand-mark" aria-hidden="true">g<span>↗</span></span><strong>gitpull</strong></div>; }
function Login({ notice, onLogin }: {
    notice: string;
    onLogin: (session: Session) => void;
}) {
    const [token, setToken] = useState(""), [pending, setPending] = useState(false), [error, setError] = useState("");
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (pending)
            return;
        setPending(true);
        setError("");
        const secret = token;
        setToken("");
        try {
            const session = await request<Session>("session", { method: "POST", body: { token: secret }, notifyUnauthorized: false });
            if (typeof session.csrfToken !== "string" || session.actor !== "local-operator")
                throw new Error("会话响应无效");
            onLogin(session);
        }
        catch (e) {
            setError(e instanceof Error ? e.message : "登录失败");
        }
        finally {
            setPending(false);
        }
    };
    return <div className="login-shell"><section className="login-story"><Brand /><div><span className="eyebrow">LOCAL KNOWLEDGE / 本地工程证据</span><h1>读懂代码，<br />留住判断的依据。</h1><p>把源码、关系和经过审核的记忆，<br />放在同一张工作台上。</p><div className="evidence-chain"><span><b>F</b>源码</span><i>→</i><span><b>K</b>知识</span><i>→</i><span><b>X</b>经验</span></div></div><small>固定项目 · 本机连接 · 来源可核对</small></section>
    <section className="login-panel"><div className="login-form-wrap"><span className="eyebrow">进入工作台</span><h2>连接你的本地项目</h2><p className="muted">输入服务配置使用的本机令牌。会话仅在当前本地服务中有效。</p>
      <form onSubmit={e => void submit(e)}><label htmlFor="local-token">本机访问令牌</label><input id="local-token" name="token" type="password" autoComplete="off" spellCheck={false} required maxLength={4096} value={token} onChange={e => setToken(e.target.value)} placeholder="输入本机服务令牌"/><button className="primary login-submit" disabled={pending || !token}>{pending ? "正在连接…" : "进入工作台 →"}</button></form>
      {(error || notice) && <p role="alert" className="notice">{error || notice}</p>}<div className="login-hint"><strong>默认只读，任务需显式开放</strong><p>你可以查看源码、图与记忆。任务开关打开后可明确提交；人审需单独开放，应用仍使用已有 CLI。</p></div></div></section></div>;
}
const root = document.getElementById("root");
if (!root)
    throw new Error("工作台入口缺失");
createRoot(root).render(<App />);
