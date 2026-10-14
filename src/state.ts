/**
 * M-state 幂等状态 + 仓库锁。
 *
 * 幂等：以 commit SHA 为准。若某仓库的远端 SHA 没变、且上次是成功状态，
 *       本次可以直接跳过，省掉重复的 fetch/merge 开销与风险。
 *
 * 锁：同一仓库同一时刻只允许一个任务。
 *     主要防止与本工具自身的多次运行冲突（任务计划 + 你手动跑）。
 *     与 IDEA 的争抢由 preflight 的 index.lock 检查负责。
 */

import * as fs from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------- 状态

export interface RepoState {
  /** 上次成功拉取后的远端 SHA */
  lastRemoteSha: string;
  /** 上次成功时间 (ISO) */
  lastSuccessAt: string;
  lastHeadSha: string;
}

export interface State {
  version: 1;
  repos: Record<string, RepoState>;
}

function emptyState(): State {
  return { version: 1, repos: {} };
}

export class StateStore {
  private state: State;
  private dirty = false;

  constructor(private readonly file: string) {
    this.state = this.load();
  }

  private load(): State {
    try {
      const raw = fs.readFileSync(this.file, "utf8");
      const parsed = JSON.parse(raw) as State;
      if (parsed && typeof parsed === "object" && parsed.repos) return parsed;
      return emptyState();
    } catch {
      // 文件不存在或损坏 → 视为全新（幂等性失效只会多跑一次，不会丢数据）
      return emptyState();
    }
  }

  get(repoName: string): RepoState | undefined {
    return this.state.repos[repoName];
  }

  /** 判断是否可跳过：远端 SHA 未变 + 上次成功 + 当前 HEAD 与上次记录一致 */
  canSkip(repoName: string, remoteSha: string | null, headSha: string): boolean {
    if (remoteSha === null) return false;
    const s = this.state.repos[repoName];
    if (!s) return false;
    return s.lastRemoteSha === remoteSha && s.lastHeadSha === headSha;
  }

  record(repoName: string, remoteSha: string, headSha: string): void {
    this.state.repos[repoName] = {
      lastRemoteSha: remoteSha,
      lastSuccessAt: new Date().toISOString(),
      lastHeadSha: headSha,
    };
    this.dirty = true;
  }

  save(): void {
    if (!this.dirty) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2) + "\n", "utf8");
    this.dirty = false;
  }
}

// ---------------------------------------------------------------- 锁

export interface LockInfo {
  pid: number;
  startedAt: string;
  host: string;
}

/** 锁超过此时长视为陈旧，可抢占（正常一次仓库操作远小于 10 分钟） */
const STALE_MS = 10 * 60 * 1000;

export class RepoLock {
  private readonly lockFile: string;

  constructor(
    lockDir: string,
    repoName: string,
  ) {
    const safe = repoName.replace(/[^\w\-.]/g, "_");
    this.lockFile = path.posix.join(lockDir, `${safe}.lock`);
  }

  get path(): string {
    return this.lockFile;
  }

  /**
   * 尝试加锁。
   * 返回 true = 拿到锁；false = 被占用（调用方应跳过该仓库）。
   */
  acquire(): { ok: boolean; holder?: LockInfo } {
    fs.mkdirSync(path.dirname(this.lockFile), { recursive: true });

    if (fs.existsSync(this.lockFile)) {
      const holder = this.read();
      if (holder && Date.now() - Date.parse(holder.startedAt) < STALE_MS) {
        return { ok: false, holder };
      }
      // 陈旧锁 → 抢占（上次进程可能被强杀）
    }

    const info: LockInfo = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      host: process.env["COMPUTERNAME"] ?? "unknown",
    };
    try {
      // wx = 独占创建，已存在则失败
      fs.writeFileSync(this.lockFile, JSON.stringify(info, null, 2), { flag: "wx" });
      return { ok: true };
    } catch {
      // 并发下被别人抢先
      return { ok: false, holder: this.read() };
    }
  }

  release(): void {
    try {
      if (fs.existsSync(this.lockFile)) fs.unlinkSync(this.lockFile);
    } catch {
      // 释放失败不影响主流程
    }
  }

  private read(): LockInfo | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.lockFile, "utf8")) as LockInfo;
    } catch {
      return undefined;
    }
  }
}

/** 进程异常退出时尽力释放锁 */
export function installLockCleanup(locks: RepoLock[]): void {
  const cleanup = (): void => {
    for (const l of locks) l.release();
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });
}
