#!/usr/bin/env node
/**
 * E4b 准备与执行 CLI。Java 对照：严格参数 Controller；业务模块按动作延迟加载。
 * stdout 只输出帮助或 JSON，stderr 输出固定诊断；只有显式 run 才能调用已绑定 embedding。
 */
import * as path from "node:path";
import { parseArgs } from "node:util";
import type { BenchmarkPackage } from "./memory-benchmark-types";

const COMMANDS = ["init", "annotate", "inspect", "plan", "inspect-plan", "bind", "inspect-binding", "run", "inspect-run", "completions"] as const;
export const MEMORY_BENCHMARK_HELP = `用法：npm run benchmark:memory -- <命令> [选项]

init --output <新目录>                         创建未标注的资料草稿
annotate --dataset <资料目录> --output <新文件>  在包外创建空人工标签，不计算标准答案
inspect --dataset <资料目录>                    只读核对，输出 datasetHash 和准备缺口
plan --dataset <资料目录> --expected-hash <datasetHash> --output <新目录>
                                               封存资料、标签、提供器与保守请求预算
inspect-plan --plan <计划目录> --expected-hash <planHash>
                                               只读复核原字节及当前准备协议
bind --plan <计划目录> --expected-hash <planHash> --config <原生配置> --output <新目录>
                                               只读核对原生来源，封存执行绑定
inspect-binding --binding <绑定目录> --expected-hash <bindingHash>
                                               只读核对绑定及原生资料当前性
run --binding <绑定目录> --expected-hash <bindingHash> --output <新目录>
                                               显式执行 K/X 词法、冷、热、E3 重建对照
inspect-run --run <运行目录>                    只读核对完整性、失败、中断与独立指标
completions [--shell powershell|bash|zsh]        输出补全脚本，默认 PowerShell
--help / --version                             帮助或软件版本

准备与绑定不访问模型端点；run 仅发送已绑定查询与合格 K/X，不执行源码或生成模型。
原生项目只读，缓存与结果写入新目录。Ctrl+C 保留现场，不自动重放请求。
inspect 的 ready 只表示资料准备完整；只有显式 run 才授予本次提供器调用权限。
stdout 为 JSON；退出码：0 完成，1 资料缺口或未完成运行，2 输入或核对失败，130 中断。
`;

/** 控制台摘要只包含计数、缺口、摘要和来源能力，不回显源码、查询、Gold 或提供器地址。 */
function summary(input: BenchmarkPackage) {
  return { status: input.ready ? "ready" : "incomplete", ready: input.ready, datasetHash: input.datasetHash,
    materialHash: input.materialHash, issues: input.issues,
    counts: { repositories: input.dataset.repositories.length, sources: input.sources.length,
      memories: input.dataset.memories.length, tasks: input.dataset.tasks.length },
    sources: input.sources, files: input.files.map(file => ({ path: file.path, sha256: file.sha256, bytes: file.bytes.length })),
    execution: "not-authorized", identityVerification: "user-declared" };
}

/**
 * 输出固定补全词，不执行补全建议中的代码或读取用户配置。
 * @param shell 明确支持的 shell。
 * @returns 可保存为脚本的文本；安装补全由用户选择。
 */
function completions(shell: string): string {
  const words = [...COMMANDS, "--dataset", "--plan", "--binding", "--run", "--config", "--output", "--expected-hash", "--shell", "--help", "--version"];
  if (shell === "powershell") return `Register-ArgumentCompleter -Native -CommandName memory-benchmark -ScriptBlock { param($wordToComplete) ${words.map(word => `'${word}'`).join(",")} | Where-Object { $_ -like "$wordToComplete*" } }\n`;
  if (shell === "bash") return `complete -W '${words.join(" ")}' memory-benchmark\n`;
  if (shell === "zsh") return `#compdef memory-benchmark\n_arguments '*:argument:(${words.join(" ")})'\n`;
  throw new Error("E4b completions 的 shell 必须为 powershell、bash 或 zsh");
}

/**
 * 严格绑定命令参数；重复参数和无效动作都不能被最后一个值静默覆盖。
 * @param argv 进程参数数组，不允许隐式读取项目配置。
 * @returns 退出码；错误由进程边界转为脱敏诊断，便于测试精确失败。
 * @throws 参数、资料或计划校验失败时抛错，保留已经创建的失败现场。
 */
export async function memoryBenchmarkMain(argv: string[], signal?: AbortSignal): Promise<number> {
  const parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, tokens: true, options: {
    output: { type: "string" }, dataset: { type: "string" }, plan: { type: "string" }, "expected-hash": { type: "string" },
    binding: { type: "string" }, run: { type: "string" }, config: { type: "string" },
    shell: { type: "string" }, help: { type: "boolean", short: "h" }, version: { type: "boolean" },
  } });
  const { values, positionals, tokens } = parsed;
  const names = tokens.filter(token => token.kind === "option").map(token => token.name);
  if (new Set(names).size !== names.length) throw new Error("E4b 不接受重复参数");
  if (values.help || values.version) {
    if (Object.keys(values).length !== 1 || positionals.length > (values.help ? 1 : 0) ||
      positionals.length === 1 && !COMMANDS.includes(positionals[0] as typeof COMMANDS[number])) throw new Error("E4b 帮助／版本参数不能与执行参数混用");
    process.stdout.write(values.help ? MEMORY_BENCHMARK_HELP : `${(await import("../../package.json")).version}\n`);
    return 0;
  }
  if (positionals.length !== 1 || !COMMANDS.includes(positionals[0] as typeof COMMANDS[number])) throw new Error("E4b 需要明确的准备命令；请运行 --help");
  const action = positionals[0]!;
  const allowed = action === "init" ? ["output"] : action === "annotate" ? ["dataset", "output"] :
    action === "inspect" ? ["dataset"] : action === "plan" ? ["dataset", "expected-hash", "output"] :
      action === "inspect-plan" ? ["plan", "expected-hash"] : action === "bind" ? ["plan", "expected-hash", "config", "output"] :
        action === "inspect-binding" ? ["binding", "expected-hash"] : action === "run" ? ["binding", "expected-hash", "output"] :
          action === "inspect-run" ? ["run"] : ["shell"];
  if (Object.keys(values).some(key => !allowed.includes(key)) || action !== "completions" && allowed.some(key =>
    typeof values[key as keyof typeof values] !== "string" || !(values[key as keyof typeof values] as string).trim())) {
    throw new Error("E4b 参数与动作不符或缺少必填参数；请运行 --help");
  }
  if (action === "completions") { process.stdout.write(completions(values.shell ?? "powershell")); return 0; }
  const print = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + "\n");
  if (action === "bind" || action === "inspect-binding") {
    const binder = await import("./memory-benchmark-binding");
    const result = action === "bind" ? await binder.bindMemoryBenchmark({ plan: path.resolve(values.plan!), expectedHash: values["expected-hash"]!,
      config: path.resolve(values.config!), output: path.resolve(values.output!) }) :
      await binder.inspectMemoryBenchmarkBinding({ binding: path.resolve(values.binding!), expectedHash: values["expected-hash"]! });
    print(result); return 0;
  }
  if (action === "run") {
    const result = await (await import("./memory-benchmark-run")).runMemoryBenchmark({ binding: path.resolve(values.binding!),
      expectedHash: values["expected-hash"]!, output: path.resolve(values.output!) }, { signal });
    print(result); return result.status === "completed" ? 0 : result.status === "interrupted" ? 130 : 1;
  }
  if (action === "inspect-run") {
    const result = (await import("./memory-benchmark-run-storage")).inspectMemoryBenchmarkRun({ run: path.resolve(values.run!) });
    print(result); return result.status === "completed" ? 0 : result.status === "invalid" ? 2 : 1;
  }
  if (action === "plan" || action === "inspect-plan") {
    const planner = await import("./memory-benchmark-plan");
    const result = action === "plan"
      ? planner.planMemoryBenchmark({ dataset: path.resolve(values.dataset!), expectedHash: values["expected-hash"]!, output: path.resolve(values.output!) })
      : planner.inspectMemoryBenchmarkPlan({ plan: path.resolve(values.plan!), expectedHash: values["expected-hash"]! });
    print(result);
    return 0;
  }
  const packages = await import("./memory-benchmark-package");
  if (action === "annotate") {
    const result = packages.annotateMemoryBenchmark({ dataset: path.resolve(values.dataset!), output: path.resolve(values.output!) });
    print({ output: path.resolve(values.output!), materialHash: result.materialHash, tasks: result.tasks.length, status: "unreviewed" });
    return 0;
  }
  const result = action === "init"
    ? packages.initMemoryBenchmark({ output: path.resolve(values.output!) })
    : packages.inspectMemoryBenchmark(path.resolve(values.dataset!));
  print(summary(result));
  return action === "inspect" && !result.ready ? 1 : 0;
}

if (require.main === module) {
  const controller = new AbortController();
  // 网络收到取消后保存本次回执与未完成覆盖；绝不把 Ctrl+C 当作重试许可。
  process.once("SIGINT", () => { controller.abort(); process.exitCode = 130; });
  process.once("SIGTERM", () => { controller.abort(); process.exitCode = 130; });
  memoryBenchmarkMain(process.argv.slice(2), controller.signal).then(code => { if (process.exitCode !== 130) process.exitCode = code; }).catch(error => {
    const message = error instanceof Error && /^E4b [^\r\n]{1,240}$/.test(error.message)
      ? error.message : "E4b 输入或文件核对失败；请用 --help 检查参数、资料格式、独立目录及精确摘要";
    process.stderr.write(message + "\n");
    if (process.exitCode !== 130) process.exitCode = 2;
  });
}
