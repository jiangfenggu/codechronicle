import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWrite, withProjectLock } from "./paths";
import type { ProjectConfig } from "./types";

const ps = (value: string) => "'" + value.replace(/'/g, "''") + "'";

export function parseSchedule(raw: unknown): NonNullable<ProjectConfig["schedule"]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("schedule必须为对象");
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).some((k) => !["at", "taskName", "timeoutSeconds"].includes(k))) throw new Error("schedule包含不支持的字段");
  const at = o.at ?? "09:00", taskName = o.taskName ?? "CodeChronicleSync", timeoutSeconds = o.timeoutSeconds ?? 7200;
  if (typeof at !== "string" || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(at)) throw new Error("schedule.at需要HH:mm");
  if (typeof taskName !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(taskName)) throw new Error("schedule.taskName无效");
  if (typeof timeoutSeconds !== "number" || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 60 || timeoutSeconds > 86400) throw new Error("schedule.timeoutSeconds需要60～86400整数");
  return { at, taskName, timeoutSeconds };
}

/** Export only. Registering a real task remains an explicit action on the deployment host. */
export async function exportWindowsSchedule(cfg: ProjectConfig, config: string, at = "09:00", taskName = "CodeChronicleSync", profile?: string, timeoutSeconds = 7200): Promise<{ file: string }> {
  if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(at)) throw new Error("--at需要24小时制HH:mm");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(taskName)) throw new Error("--task-name只允许英文数字、点、下划线和连字符（最多100字符）");
  if (!cfg.sync?.enabled) throw new Error("导出前请先配置并启用sync");
  if (process.platform !== "win32") throw new Error("Windows调度脚本需要在Windows部署主机上生成；Linux可直接调度sync命令");
  const configFile = fs.realpathSync.native(config); const cli = path.join(__dirname, "cli.js");
  if ([configFile, cli, process.execPath].some((p) => /["\r\n\x00]/.test(p))) throw new Error("部署路径包含不支持的字符");
  if (profile !== undefined && !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(profile)) throw new Error("profile无效");
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 60 || timeoutSeconds > 86400) throw new Error("timeoutSeconds需要60～86400整数");
  const args = `"${cli}" sync --config "${configFile}"` + (profile ? ` --profile "${profile}"` : "");
  const [hour, minute] = at.split(":").map(Number);
  const script = [
    "# Generated locally. Run on this Windows host after a successful manual sync.",
    "# No credentials or proxy values are stored in this script.",
    "$ErrorActionPreference = 'Stop'",
    `$taskName = ${ps(taskName)}`,
    "if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw 'A task with this name exists; choose another name or remove it explicitly.' }",
    `$action = New-ScheduledTaskAction -Execute ${ps(process.execPath)} -Argument ${ps(args)} -WorkingDirectory ${ps(path.dirname(cli))}`,
    `$trigger = New-ScheduledTaskTrigger -Daily -At ([DateTime]::Today.AddHours(${hour}).AddMinutes(${minute}))`,
    `$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds ${timeoutSeconds}) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries`,
    "$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name",
    "$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited",
    "Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Refresh configured Git repositories and local project knowledge.' | Out-Null",
    "Write-Output ('Registered daily task: ' + $taskName)", "",
  ].join("\r\n");
  return withProjectLock(cfg.output, async () => {
    const file = path.join(cfg.output, "deployment", `register-${taskName}.ps1`); atomicWrite(file, script); return { file };
  });
}
