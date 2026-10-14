#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { loadProjectConfig, parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { answerProject, configuredModel, explainProject } from "./model";
import { atomicWrite } from "./paths";
import { developProject } from "./review";

export const HELP = `用法：npm run project -- <命令> [选项]

命令：
  index       从当前源码和 Git 历史建立/增量更新知识库（无模型也可用）
  explain     更新索引并生成带证据的 AI 项目理解文档
  ask         更新索引，自动补读代码并回答问题
  develop     分析需求、补读源码、生成独立代码副本和审查 patch
  completions 输出 PowerShell 命令补全脚本

选项：
  --config <文件>       项目配置（根路径相对该文件解析）
  --root <源码目录>     单仓库、多仓库父目录或无 Git 的源码目录
  --output <产物目录>   必须与源码目录分离
  --question <问题>     用于 ask
  --requirement <需求>  用于 develop
  --requirement-file <文件>  从 UTF-8 文件读取多行需求
  --help               显示帮助
  --version            显示版本

示例：
  npm run project -- index --root ../my-project --output ../my-project-knowledge
  npm run project -- explain --config project.config.json
  npm run project -- ask --config project.config.json --question "项目怎么启动？"
  npm run project -- develop --config project.config.json --requirement "增加筛选功能并补测试"

退出码：0 完成；1 需要审查/补充信息或验证失败；2 配置/执行错误。
本入口不执行 pull/push，不修改源工作区。AI 命令须遵循 stdin 输入、stdout 文本输出且无文件工具权限的协议。
`;

export async function projectMain(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: {
    help: { type: "boolean", short: "h" }, version: { type: "boolean" }, config: { type: "string" },
    root: { type: "string" }, output: { type: "string" }, question: { type: "string" },
    requirement: { type: "string" }, "requirement-file": { type: "string" },
  } });
  if (values.help || !argv.length) { process.stdout.write(HELP); return 0; }
  if (values.version) {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")) as { version: string };
    process.stdout.write(pkg.version + "\n"); return 0;
  }
  const action = positionals[0];
  if (positionals.length !== 1 || !["index", "explain", "ask", "develop", "completions"].includes(action ?? "")) {
    throw new Error("请选择 index/explain/ask/develop；使用 --help 查看示例");
  }
  if (action === "completions") {
    process.stdout.write("Register-ArgumentCompleter -Native -CommandName project-knowledge -ScriptBlock { param($wordToComplete) 'index','explain','ask','develop','--config','--root','--output','--question','--requirement','--requirement-file','--help','--version' | Where-Object { $_ -like \"$wordToComplete*\" } }\n");
    return 0;
  }
  if (values.config && (values.root || values.output)) throw new Error("--config 与 --root/--output 二选一，避免路径歧义");
  if (values.requirement && values["requirement-file"]) throw new Error("--requirement 和 --requirement-file 二选一");
  if (action !== "ask" && values.question) throw new Error("--question 只用于 ask");
  if (action !== "develop" && (values.requirement || values["requirement-file"])) throw new Error("需求参数只用于 develop");
  const requirement = values["requirement-file"] ? fs.readFileSync(values["requirement-file"], "utf8") : values.requirement;
  if (action === "ask" && !values.question?.trim()) throw new Error("ask 需要 --question");
  if (action === "develop" && !requirement?.trim()) throw new Error("develop 需要 --requirement 或 --requirement-file");
  const cfg = values.config ? loadProjectConfig(values.config) : parseProjectConfig({ root: values.root, output: values.output });
  const model = action === "index" ? undefined : configuredModel(cfg);
  process.stderr.write("正在更新当前源码基线与 Git 历史…\n");
  const index = await buildProjectIndex(cfg);
  process.stderr.write(`文本 ${index.files.length} 个，复用 ${index.reusedFiles} 个，未纳入 ${index.omissions.length} 个。\n`);
  if (action === "index") {
    process.stdout.write(path.join(cfg.output, "knowledge.md") + "\n"); return 0;
  }
  if (action === "explain") {
    process.stdout.write(await explainProject(index, cfg, model!) + "\n"); return 0;
  }
  if (action === "ask") {
    const answer = await answerProject(index, cfg, values.question!, model!);
    atomicWrite(path.join(cfg.output, "answer.md"), answer);
    process.stdout.write(answer); return 0;
  }
  const result = await developProject(index, cfg, requirement!, model!);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  return result.status === "ready-for-review" ? 0 : result.status === "failed" ? 2 : 1;
}

if (require.main === module) {
  projectMain(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e: unknown) => {
    process.stderr.write(`错误：${(e as Error).message}\n`); process.exitCode = 2;
  });
}
