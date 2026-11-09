import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseProjectConfig } from "./config";
import { exportLinuxDeployment, parseLinuxDeployment } from "./deployment";
import { exportWindowsSchedule, parseSchedule } from "./schedule";
import { run } from "../exec";

const deployment = { nodePath: "/usr/bin/node", cliPath: "/opt/code chronicle/dist/project/cli.js", configPath: "/etc/codechronicle/project.local.json",
  workingDirectory: "/opt/code chronicle", user: "knowledge", environmentFile: "/etc/codechronicle/runtime.env", calendar: "*-*-* 02:30:00 Asia/Shanghai", timeoutSeconds: 3600 };

test("Linux导出使用目标路径、非root账号、环境文件、profile和可配置日历，不安装服务", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cc-deploy-"));
  try {
    fs.mkdirSync(path.join(temp, "source"));
    const cfg = parseProjectConfig({ root: path.join(temp, "source"), output: path.join(temp, "out"), deployment,
      sync: { enabled: true, repositories: ["root"] }, server: { tokenEnv: "SERVICE_TOKEN" } });
    const result = await exportLinuxDeployment(cfg, "server"); assert.equal(result.files.length, 3);
    const api = fs.readFileSync(result.files.find((f) => f.endsWith("-api.service"))!, "utf8");
    assert.match(api, /User=knowledge/); assert.match(api, /UMask=0077/); assert.match(api, /NoNewPrivileges=true/);
    assert.ok(api.includes('"/opt/code chronicle/dist/project/cli.js" "serve" "--config" "/etc/codechronicle/project.local.json" "--profile" "server"'));
    assert.ok(api.includes('EnvironmentFile="/etc/codechronicle/runtime.env"'));
    assert.equal(api.includes(process.execPath), false);
    const sync = fs.readFileSync(result.files.find((f) => f.endsWith("-sync.service"))!, "utf8"); assert.match(sync, /TimeoutStartSec=3600/);
    const timer = fs.readFileSync(result.files.find((f) => f.endsWith(".timer"))!, "utf8"); assert.ok(timer.includes("OnCalendar=*-*-* 02:30:00 Asia/Shanghai")); assert.match(timer, /Persistent=true/);
    cfg.deployment!.enableSync = false; assert.equal((await exportLinuxDeployment(cfg)).files.length, 1);
    cfg.deployment!.cliPath = '/opt/100%/$literal/cli.js';
    const escaped = await exportLinuxDeployment(cfg); assert.ok(fs.readFileSync(escaped.files[0]!, "utf8").includes('/opt/100%%/$$literal/cli.js'));
    cfg.deployment!.enableSync = true; cfg.sync!.enabled = false; await assert.rejects(exportLinuxDeployment(cfg), /sync/);
    if (process.platform === "win32") {
      cfg.sync!.enabled = true; const file = path.join(temp, "project.local.json"); fs.writeFileSync(file, JSON.stringify(cfg));
      const script = await exportWindowsSchedule(cfg, file, "10:45", "ProfileTest", "server", 3600);
      const text = fs.readFileSync(script.file, "utf8"); assert.match(text, /--profile "server"/); assert.match(text, /New-TimeSpan -Seconds 3600/);
    }
    const config = path.join(temp, "project.local.json"); fs.writeFileSync(config, JSON.stringify(cfg));
    const checked = await run(process.execPath, [path.join(__dirname, "cli.js"), "config-check", "--config", config], { timeoutMs: 10000 });
    assert.equal(checked.code, 0, checked.stderr); assert.equal(JSON.parse(checked.stdout).valid, true); assert.equal(checked.stdout.includes("/etc/codechronicle"), false);
  } finally {
    assert.equal(path.dirname(temp), os.tmpdir()); assert.ok(path.basename(temp).startsWith("cc-deploy-")); fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("部署配置拒绝跨平台路径猜测、注入、root和无效超时", () => {
  for (const invalid of [
    { ...deployment, cliPath: "E:\\build\\cli.js" }, { ...deployment, nodePath: "/usr/bin/node\nExecStart=bad" },
    { ...deployment, workingDirectory: "/opt/../elsewhere" }, { ...deployment, user: "root" },
    { ...deployment, calendar: "daily\nOnBootSec=1" }, { ...deployment, calendar: "%h daily" },
    { ...deployment, timeoutSeconds: 0 }, { ...deployment, apiKey: "bad" },
  ]) assert.throws(() => parseLinuxDeployment(invalid));
  assert.equal(parseSchedule({ at: "01:00", timeoutSeconds: 600 }).timeoutSeconds, 600);
  for (const invalid of [{ at: "25:00" }, { taskName: "bad;name" }, { timeoutSeconds: 1 }, { password: "bad" }]) assert.throws(() => parseSchedule(invalid));
});
