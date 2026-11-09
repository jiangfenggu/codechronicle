import * as fs from "node:fs";
import * as os from "node:os";
import { createHash, randomUUID } from "node:crypto";

// Hashed host marker avoids publishing the workstation name. Locks on shared
// storage from another host, old formats and unknown process state fail closed.
const host = createHash("sha256").update(`${os.hostname()}\0${os.platform()}\0${os.arch()}`).digest("hex");
const owner = () => JSON.stringify({ version: 1, host, pid: process.pid, token: randomUUID(), started: new Date().toISOString() });

function dead(text: string): boolean {
  try {
    const o = JSON.parse(text);
    if (!o || o.version !== 1 || o.host !== host || !Number.isSafeInteger(o.pid) || o.pid < 1 ||
      typeof o.token !== "string" || !/^[a-f0-9-]{36}$/.test(o.token) || typeof o.started !== "string") return false;
    try { process.kill(o.pid, 0); return false; }
    catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
  } catch { return false; }
}

/** Cooperative local lock. All acquisitions pass the same exclusive recovery
 * gate, so two recoverers cannot remove each other's newly acquired lock.
 * A crash during this short synchronous gate leaves it for manual inspection.
 * No age-based recovery; live/reused PIDs and permission errors stay locked.
 */
export function acquireLock(file: string): () => void {
  const gate = file + ".recovery";
  let gateFd: number;
  try { gateFd = fs.openSync(gate, "wx", 0o600); }
  catch { throw new Error("锁正在恢复或恢复门需要人工检查"); }
  const value = owner();
  try {
    fs.writeFileSync(gateFd, value);
    let old: string | undefined;
    try {
      if (fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size > 4096) throw new Error("无效锁文件");
      old = fs.readFileSync(file, "utf8");
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (old !== undefined) {
      if (!dead(old)) throw new Error("锁被活动、外部主机或无法确认的进程持有");
      fs.unlinkSync(file);
    }
    const fd = fs.openSync(file, "wx", 0o600);
    try { fs.writeFileSync(fd, value); } finally { fs.closeSync(fd); }
  } finally {
    fs.closeSync(gateFd);
    // Do not remove another owner's marker after external/manual interference.
    if (fs.readFileSync(gate, "utf8") === value) fs.unlinkSync(gate);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { if (fs.readFileSync(file, "utf8") === value) fs.unlinkSync(file); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  };
}
