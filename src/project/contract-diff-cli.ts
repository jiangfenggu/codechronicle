/** 契约快照/差异CLI先解析固定动作字段，再读取配置；不借普通index路径产生副作用。 */
import { parseArgs } from "node:util";
import * as path from "node:path";
import { executeContractDiff } from "./contract-diff-execution";
export const CONTRACT_DIFF_HELP = `契约快照和方向差异（不执行项目代码或业务服务）：
  contract-snapshot --config <配置> [--profile <名称>] --output <新目录>
  contract-snapshot-inspect --snapshot <目录> [--expected-hash <manifestHash>]
  contract-diff --before <快照目录> --after <快照目录> --output <新目录>
  contract-diff-inspect --diff <目录> [--expected-hash <manifestHash>]
快照只读现有当前索引/图；输出目录须全新且位于源码、原生输出及输入快照之外。
差异按支持规则解释，未知和不可比保留，不证明部署或消费者已适配。
inspect只读，不修复或重放；独立快照/差异目录需要单独备份。
`;
export async function contractDiffMain(argv: string[]): Promise<number> {
    const options: Record<string, { type: "string" | "boolean" }> = Object.fromEntries(["config", "profile", "output", "snapshot", "before", "after", "diff", "expected-hash"].map(key => [key, { type: "string" as const }]));
    options.help = { type: "boolean" };
    const parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, tokens: true, options });
    const { values, positionals, tokens } = parsed;
    const keys = new Set<string>(); for (const token of tokens) if (token.kind === "option") { if (keys.has(token.name)) throw new Error("contract-diff-duplicate-option"); keys.add(token.name); }
    if (values.help) { if (keys.size !== 1 || positionals.length > 1) throw new Error("contract-diff-help-fields"); process.stdout.write(CONTRACT_DIFF_HELP); return 0; }
    const action = positionals[0], definitions: Record<string, { required: string[]; optional: string[] }> = {
        "contract-snapshot": { required: ["config", "output"], optional: ["profile"] }, "contract-snapshot-inspect": { required: ["snapshot"], optional: ["expected-hash"] },
        "contract-diff": { required: ["before", "after", "output"], optional: [] }, "contract-diff-inspect": { required: ["diff"], optional: ["expected-hash"] },
    };
    const def = action && Object.hasOwn(definitions, action) ? definitions[action] : undefined;
    if (positionals.length !== 1 || !def || def.required.some(k => !values[k]) || [...keys].some(k => ![...def.required, ...def.optional].includes(k)) || [...keys].some(k => typeof values[k] !== "string" || !String(values[k]).trim())) throw new Error("contract-diff-arguments-invalid");
    // 摘要是完整 SHA-256，不是文件路径或缩写；在启动worker和读取任何目录前拒绝拼写错误。
    if (values["expected-hash"] !== undefined && !/^[a-f0-9]{64}$/.test(String(values["expected-hash"]))) throw new Error("contract-diff-expected-hash-invalid");
    let result: unknown;
    if (action === "contract-snapshot") result = await executeContractDiff({ action: "snapshot-create", config: path.resolve(values.config as string), profile: values.profile as string | undefined ?? null, output: path.resolve(values.output as string) });
    else if (action === "contract-snapshot-inspect") result = await executeContractDiff({ action: "snapshot-inspect", directory: path.resolve(values.snapshot as string), expectedHash: values["expected-hash"] as string | undefined ?? null });
    else if (action === "contract-diff") result = await executeContractDiff({ action: "create", before: path.resolve(values.before as string), after: path.resolve(values.after as string), output: path.resolve(values.output as string) });
    else result = await executeContractDiff({ action: "inspect", directory: path.resolve(values.diff as string), expectedHash: values["expected-hash"] as string | undefined ?? null });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return 0;
}
