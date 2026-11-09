#!/usr/bin/env node
/** E4a 本地 CLI；Java 对照：严格请求绑定，不载入业务配置或外部端点。 */
import * as path from "node:path";
import { parseArgs } from "node:util";
import { prepareMemoryEvaluation, inspectMemoryEvaluation } from "./memory-evaluation-bundle";
import { runMemoryEvaluation } from "./memory-evaluation-run";

export const MEMORY_EVALUATION_HELP = `用法：npm run evaluate:memory -- <prepare|inspect|run|completions> [选项]
  prepare --output <新目录> [--cases <逗号分隔ID>]  独占创建多语言合成任务包和独立Gold
  inspect --bundle <任务包>                         只读核对全部内容及当前协议
  run --bundle <任务包> --expected-hash <planHash> [--output <运行父目录>]
                                                   本地词法、固定向量冷/热及隔离后重建对照
  completions                                      PowerShell补全
  --help / --version                               帮助/版本
只运行隔离的合成数据；不接收live、config、模型或外部端点。真实任务和真实embedding未测。
退出码：0 完成；1 案例失败或不可比；2 配置、绑定或执行错误。
`;

/**
 * 绑定本地命令并输出可管道消费的 JSON，所有输出路径与动作精确匹配。
 * @param argv CLI 参数。
 * @returns 明确退出码；Java 对照：Controller 到应用服务。
 * @throws 未知字段、缺失输入或外部服务参数时拒绝。
 */
export async function memoryEvaluationMain(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: {
    output: { type: "string" }, bundle: { type: "string" }, "expected-hash": { type: "string" }, cases: { type: "string" }, help: { type: "boolean", short: "h" }, version: { type: "boolean" } } });
  if (values.help) { process.stdout.write(MEMORY_EVALUATION_HELP); return 0; }
  if (values.version) { process.stdout.write("0.1.0\n"); return 0; }
  if (positionals.length !== 1 || !["prepare", "inspect", "run", "completions"].includes(positionals[0]!)) throw new Error("评测需要明确prepare/inspect/run/completions命令");
  const action = positionals[0]!, allowed = action === "prepare" ? ["output", "cases"] : action === "inspect" ? ["bundle"] : action === "run" ? ["bundle", "expected-hash", "output"] : [];
  if (Object.keys(values).some(key => !allowed.includes(key))) throw new Error("评测参数与动作不符");
  if (action === "completions") {
    process.stdout.write("Register-ArgumentCompleter -Native -CommandName memory-evaluate -ScriptBlock { param($wordToComplete) 'prepare','inspect','run','--output','--bundle','--expected-hash','--cases','--help','--version' | Where-Object { $_ -like \"$wordToComplete*\" } }\n"); return 0;
  }
  if (action === "prepare") {
    if (!values.output?.trim()) throw new Error("prepare需要--output新任务包目录");
    const result = prepareMemoryEvaluation({ output: path.resolve(values.output), ...(values.cases === undefined ? {} : { caseIds: values.cases.split(",") }) });
    process.stdout.write(JSON.stringify({ directory: path.resolve(values.output), plan: result.plan, planHash: result.planHash, bundleHash: result.bundleHash }, null, 2) + "\n"); return 0;
  }
  if (!values.bundle?.trim()) throw new Error("评测需要--bundle完整任务包");
  if (action === "inspect") {
    const result = inspectMemoryEvaluation(path.resolve(values.bundle));
    process.stdout.write(JSON.stringify({ plan: result.plan, planHash: result.planHash, bundleHash: result.bundleHash }, null, 2) + "\n"); return 0;
  }
  if (!/^[a-f0-9]{64}$/.test(values["expected-hash"] ?? "")) throw new Error("run需要所见精确--expected-hash planHash");
  const result = await runMemoryEvaluation({ bundle: path.resolve(values.bundle), expectedHash: values["expected-hash"]!, output: path.resolve(values.output ?? ".local/memory-evaluations") });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return result.status === "completed" ? 0 : 1;
}

if (require.main === module) memoryEvaluationMain(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(() => {
  process.stderr.write("评测输入或执行失败；请核对动作、完整任务包和planHash，已生成的运行资料保留。\n"); process.exitCode = 2;
});
