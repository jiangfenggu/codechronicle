import * as path from "node:path";
import { atomicWrite, withProjectLock } from "./paths";
import type { ProjectConfig } from "./types";

export interface LinuxDeployment {
  nodePath: string; cliPath: string; configPath: string; workingDirectory: string;
  user: string; name: string; environmentFile?: string; calendar: string; timeoutSeconds: number;
  enableApi: boolean; enableSync: boolean;
}

export function parseLinuxDeployment(raw: unknown): LinuxDeployment {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("deployment必须为对象");
  const o = raw as Record<string, unknown>;
  const allowed = ["nodePath", "cliPath", "configPath", "workingDirectory", "user", "name", "environmentFile", "calendar", "timeoutSeconds", "enableApi", "enableSync"];
  if (Object.keys(o).some((k) => !allowed.includes(k))) throw new Error("deployment包含不支持的字段");
  const absolute = (k: string) => {
    const v = o[k];
    if (typeof v !== "string" || !path.posix.isAbsolute(v) || /[\x00-\x1f\x7f\\]/.test(v) || v.split("/").some((p) => p === ".." || p === ".")) throw new Error(`deployment.${k}需要目标Linux主机的绝对路径`);
    return v;
  };
  const name = o.name ?? "codechronicle";
  if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) throw new Error("deployment.name无效");
  if (typeof o.user !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(o.user) || o.user === "root") throw new Error("deployment.user需要专用非root账号");
  const calendar = o.calendar ?? "*-*-* 09:00:00";
  if (typeof calendar !== "string" || !calendar.trim() || calendar.length > 200 || /[\x00-\x1f\x7f%$\\"#;]/.test(calendar)) throw new Error("deployment.calendar无效");
  const timeout = o.timeoutSeconds ?? 7200;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 60 || timeout > 86400) throw new Error("deployment.timeoutSeconds需要60～86400整数");
  for (const k of ["enableApi", "enableSync"]) if (o[k] !== undefined && typeof o[k] !== "boolean") throw new Error(`deployment.${k}需要布尔值`);
  return { nodePath: absolute("nodePath"), cliPath: absolute("cliPath"), configPath: absolute("configPath"), workingDirectory: absolute("workingDirectory"),
    user: o.user, name, ...(o.environmentFile === undefined ? {} : { environmentFile: absolute("environmentFile") }),
    calendar, timeoutSeconds: timeout, enableApi: o.enableApi !== false, enableSync: o.enableSync !== false };
}

// systemd quoting: no shell expansion, percent specifiers and dollar variables escaped.
const unitArg = (value: string) => '"' + value.replace(/%/g, "%%").replace(/\$/g, () => "$$").replace(/"/g, '\\"') + '"';
const unitValue = (value: string) => '"' + value.replace(/%/g, "%%").replace(/"/g, '\\"') + '"';

export async function exportLinuxDeployment(cfg: ProjectConfig, profile?: string): Promise<{ files: string[] }> {
  if (!cfg.deployment) throw new Error("Linux导出需要deployment目标路径配置");
  const d = parseLinuxDeployment(cfg.deployment);
  if (!d.enableApi && !d.enableSync) throw new Error("至少启用API或同步部署入口");
  if (d.enableApi && !cfg.server) throw new Error("API部署需要server配置");
  if (d.enableSync && !cfg.sync?.enabled) throw new Error("同步部署需要启用sync");
  if (profile !== undefined && !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(profile)) throw new Error("profile无效");
  const exec = (action: string) => [d.nodePath, d.cliPath, action, "--config", d.configPath, ...(profile ? ["--profile", profile] : [])].map(unitArg).join(" ");
  const service = (action: "serve" | "sync") => ["[Unit]", "Description=CodeChronicle " + action, "Wants=network-online.target", "After=network-online.target", "", "[Service]",
    `Type=${action === "serve" ? "simple" : "oneshot"}`, `User=${d.user}`, `WorkingDirectory=${unitValue(d.workingDirectory)}`,
    ...(d.environmentFile ? [`EnvironmentFile=${unitValue(d.environmentFile)}`] : []),
    "UMask=0077", "NoNewPrivileges=true", `ExecStart=${exec(action)}`,
    ...(action === "serve" ? ["Restart=on-failure", "RestartSec=10", `TimeoutStopSec=${Math.ceil((cfg.server?.shutdownGraceMs ?? 30000) / 1000) + 10}`] : [`TimeoutStartSec=${d.timeoutSeconds}`]),
    ...(action === "serve" ? ["", "[Install]", "WantedBy=multi-user.target"] : []), ""].join("\n");
  const data: Record<string, string> = {};
  if (d.enableApi) data[`${d.name}-api.service`] = service("serve");
  if (d.enableSync) {
    data[`${d.name}-sync.service`] = service("sync");
    data[`${d.name}-sync.timer`] = ["[Unit]", "Description=CodeChronicle scheduled sync", "", "[Timer]", `OnCalendar=${d.calendar}`,
      "Persistent=true", `Unit=${d.name}-sync.service`, "", "[Install]", "WantedBy=timers.target", ""].join("\n");
  }
  return withProjectLock(cfg.output, async () => {
    const files = Object.entries(data).map(([name, text]) => { const file = path.join(cfg.output, "deployment", name); atomicWrite(file, text); return file; });
    return { files };
  });
}
