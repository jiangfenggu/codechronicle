#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { withCancellation } from "../cancellation";
import { loadProjectConfig, parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { answerProject, configuredModel, explainProject } from "./model";
import { developProject } from "./review";
import { extractKnowledge, listKnowledge, reviewKnowledge } from "./domain";
import { auditProject } from "./audit";
import { projectGraph, renderGraph } from "./graph";
import { renderSemanticGraph, resolveSemanticGraph } from "./semantic-service";
import { SEMANTIC_PROVIDERS } from "./semantic-registry";
import { inspectProjectStorage } from "./storage-inspect";
import { diagnoseProject } from "./doctor";
import { sourceChunks } from "./chunks";
import { searchVectors } from "./vector-store";
import { assertIndexedBaseline } from "./baseline";
import { atomicWrite, hash, withProjectLock } from "./paths";
import { syncProject, syncStatus } from "./sync";
import { exportWindowsSchedule } from "./schedule";
import { startProjectServer } from "./server";
import { exportLinuxDeployment } from "./deployment";
import type { ModelTask } from "./profiles";
import { extractExperiences, listExperiences, reviewExperience } from "./experience";
import { loadEvents, eventAvailable } from "./events";
import { migrateMemory, type MemoryMigrationKind } from "./memory-migration";
import { loadScenarioDeclaration, maintenanceGovernance, parseScenarioDeclaration, scenarioGovernance } from "./scenario-config";
import { SCENARIO_TASK_KINDS } from "./scenario-rules";
import type { MaintenanceAction, MaintenanceKind, ScenarioTaskKind } from "./types";
import { inspectScenario } from "./scenario-inspect";
import { loadMaintenanceIndex } from "./maintenance-index";
import { listMemoryMaintenance, planMemoryMaintenance, reviewMemoryMaintenance } from "./memory-maintenance";
import { applyMemoryMaintenance, parseMaintenanceApplyInput } from "./memory-apply";
import { inspectProjectLanguages } from "./language-inspect";
import { inspectCacheMaintenance } from "./retained-reference-closure";
import { planCacheMaintenance, listCacheMaintenance, reviewCacheMaintenance } from "./cache-maintenance-plan";
import { cacheSettings } from "./cache-config";
import { applyCacheMaintenance, restoreCacheMaintenance, statusCacheMaintenance, parseCacheApplyInput, parseCacheRestoreInput } from "./cache-quarantine-operations";
import { NAMESPACE_MAINTENANCE_HELP } from "./namespace-maintenance-cli";

export const HELP = `用法：npm run project -- <命令> [选项]

命令：
  evolution-generation-provider --config：只读明确生成模型摘要，不读取凭证
  evolution-generation-plan --config --entry-file：封存实际prompt与硬预算，不联网
  evolution-generation-run --config --id --expected-hash：显式单次请求，失败不重试
  evolution-generation-inspect --config --id：只读请求/用量/完整文本与当前性
  evolution-generation-materialize --config --id --expected-hash --operation-id：本地生成model-draft，仍需独立检查
  evolution-candidate-plan --config --entry-file：封存完整人类草稿和F/C/E证据，不导入
  evolution-candidate-review --config --entry-file：独立accept/reject，仅批准导入候选
  evolution-candidate-import --config --entry-file：精确operationId导入v3 candidate，仍需原生人审
  evolution-candidate-inspect --config --id：只读完整草稿、决定和当前性
  evolution-candidate-status --config --operation-id：只读原生导入回执/冲突
  evolution-trigger-baseline-preview --config --scope 仓库 --target-ref 完整分支：只读新世代预览
  evolution-trigger-baseline-accept --config --scope --target-ref --expected-hash --operation-id --note：显式新基线
  evolution-trigger-run --config 配置：显式处理已建索引的提交范围；首次只保存基线
  evolution-trigger-inspect --config 配置 [--id 触发ID]：只读触发、失败、覆盖与当前性
  evolution-trigger-resume --config 配置 --id 触发ID --expected-hash 受理摘要：显式恢复本地分析
  index       从当前源码和 Git 历史建立/增量更新知识库（无模型也可用）
  explain     更新索引并生成带证据的 AI 项目理解文档
  ask         更新索引，自动补读代码并回答问题
  develop     分析需求、补读源码、生成独立代码副本和审查 patch
  audit       只读审查指定当前源码范围，输出规则、原文证据和待验证发现
  graph       建立静态代码关系图，导出JSON与Mermaid，可选--scope
  vector-index 建立/增量同步SQLite全库向量索引（需配置embedding）
  sync        显式启用后快进同步白名单仓库，再更新知识库
  sync-status 查看最近同步和最近成功记录（不联网）
  schedule-export 导出Windows定时同步注册脚本，不自动安装任务
  deployment-export 导出Linux systemd API服务和同步timer，不自动安装
  serve       启动HTTP任务服务；web.enabled开启时提供本地只读工作台/ui/
  config-check 校验配置，输出脱敏的能力摘要（不联网）
  knowledge-extract 按主题提取业务知识候选，不自动确认
  knowledge-list    查看知识清单或指定条目的修订历史
  knowledge-review  人工确认、驳回或修订知识
  events-list       查看指定仓库工程事件及原始产物引用（--scope仓库ID）
  experience-extract 从工程事件提取经验候选（--scope仓库ID，--topic主题）
  experience-list   查看经验及验证状态或指定条目的修订历史
  experience-review 人工确认、驳回或修订经验；不代表采纳代码或合并
  memory-upgrade-plan --config 配置 --kind knowledge/experience/both --backup 完整备份 --output 新计划目录
  memory-upgrade-run --plan 计划 --expected-hash 摘要 --output 新输出副本：v2→v3，不修改原目录
  memory-upgrade-inspect --output 副本：只读升级阶段、失败和当前格式，不恢复任务
  memory-migrate    预览或显式迁移一个 K/X 账本到 v2，不扫描源码、不调用模型
  scenario-inspect  更新索引并诊断场景事实、条件与未知原因，不调用模型或embedding
  maintenance-plan  本地分析既有 K/X，生成独立整理提案，必填--kind
  maintenance-list  查看整理提案、完整差异和当前性，--id可选
  maintenance-review 人工批准、驳回或修订提案；批准不会应用到 K/X
  maintenance-apply  按精确批准摘要与operationId应用一个账本，或重试恢复展示
  language-inspect   只读已有索引，查看各文件语言能力、覆盖缺口和未执行的验证配置
  semantic-toolcheck 显式启动固定语言助手检查版本，不建库、不执行业务源码
  storage-inspect   只读容量、产物归属和引用保护；不打开SQLite、不创建锁、不清理文件
  storage-plan      --config配置 --kind sqlite-maintain/sqlite-compact --backup完整备份：封存独立维护计划
  storage-review    --config配置 --id计划 --expected-hash计划摘要 --decision accept/reject --note理由
  storage-apply     --config配置 --id计划 --expected-hash计划摘要 --approval-hash批准摘要 --operation-id同计划ID
  storage-resume    --config配置 --id计划 --expected-hash计划摘要 --approval-hash批准摘要 --operation-id同计划ID：显式恢复紧凑化安装
  storage-status    --config配置 --operation-id计划ID：只读查看计划、日志及当前文件状态
  doctor            只读环境、数据格式和兼容诊断；可显式--probe-tools/--probe-services
  release-prepare   --output新目录：封存内部源码交付包，不安装或发布
  release-check     --package目录：只读核对内部交付清单，--expected-hash可选
  backup-plan       --config配置 --kind authority/full-output --output新计划目录
  backup-run        --plan目录 --expected-hash摘要 --output新备份目录：显式一致备份
  backup-inspect    --backup目录：只读核验备份完整性，不恢复或重放任务
  restore-plan      --backup目录 --output新计划目录：准备新目录恢复
  restore-run       --plan目录 --expected-hash摘要 --output新输出目录：恢复原字节
  migration-plan    --config配置 --target sqlite-v2 --backup完整备份 --output新计划目录
  migration-run     --plan目录 --expected-hash摘要 --output新副本目录：升级副本，保留原输出
  migration-inspect --output副本目录：只读查看迁移阶段及当前性
  contract-build    --config配置：解析 OpenAPI/Proto 规格及显式 Java HTTP/Spring Kafka adapter，不建库、不执行业务代码
  evolution-semantic-provider --config：只读提供器配置摘要，不读取凭证
  evolution-semantic-plan --config --entry-file：封存原生资格、请求白名单与硬预算，不联网
  evolution-semantic-run --config --analysis-id --expected-hash：显式执行一次语义维护，不自动重试
  evolution-semantic-inspect --config --analysis-id：只读完整/失败/中断、用量和建议
  evolution-semantic-decision --config --analysis-id --owner-ref --target-ref：只读完整建议/建议hash/审核
  evolution-semantic-review/convert --config --entry-file：独立决定/仅原生严格重复转换，仍需C/D批准
  evolution-semantic-status --config --operation-id：只读转换恢复状态
  term-plan --config配置 --entry-file请求JSON：本地有出处候选，只写独立分析
  term-propose/term-revise --config配置 --entry-file完整草稿JSON：只追加术语candidate
  term-review --config --term-id --revision --expected-hash --decision accept|reject|revoke --note --operation-id
  term-inspect --config [--term-id历史 | --analysis-id候选]：只读，别名排名未接入
  evolution-plan   --config配置 [--scope仓库 --since UTC时间]：本地确定性演进分析，不写K/X
  evolution-inspect --config配置 [--analysis-id UUID --id 建议ID]：只读保存分析/完整建议及人审
  evolution-review --config配置 --analysis-id UUID --id 建议ID --expected-hash 摘要 --decision accept|reject --note 理由 --operation-id ID
  evolution-convert --config配置 --analysis-id UUID --id 建议ID --expected-hash 摘要 --review-hash 审核摘要 --operation-id ID
  evolution-status --config配置 --operation-id ID：只读转换与原生目标状态
  evolution-relation-preview --config --analysis-id --id --expected-hash建议摘要 --owner-ref --target-ref --action --relation：只读明确关系预览
  evolution-relation-save 同上，--expected-hash改为previewHash，另传--suggestion-hash：显式保存意图
  evolution-relation-inspect --config --intent-id：只读保存意图/审核
  evolution-relation-review --config --intent-id --expected-hash意图摘要 --decision accept|reject --note --operation-id：独立确认
  evolution-relation-convert --config --intent-id --expected-hash意图摘要 --review-hash --operation-id：生成未审核手工提案
  evolution-relation-status --config --operation-id：只读关系转换与原生状态
  contract-snapshot --config <配置> --output <新目录>：只读当前契约与源码封存，不建库\n  contract-snapshot-inspect --snapshot <目录>：离线只读核验，不重建\n  contract-diff --before <快照> --after <快照> --output <新目录>：有方向差异\n  contract-diff-inspect --diff <目录>：核对封存输入和实际报告\n  contract-inspect  --config配置 [--scope服务ID]：只读查看规格图、来源和覆盖缺口
  cache-inspect      只读缓存所有权与原生保护引用报告，不建库、不移动缓存
  cache-maintenance-plan   显式开启后保存完整未引用缓存计划，不移动文件
  cache-maintenance-list   只读查看缓存计划、审核历史和当前性
  cache-maintenance-review 本地审核精确planHash，批准不会移动或删除缓存
  cache-maintenance-apply  显式授权后按完整批准计划隔离缓存，支持精确重试
  cache-maintenance-restore 按operationId和bindingHash恢复，遇到新缓存保留两份
  cache-maintenance-status 只读查看隔离日志及源／目标实际状态，--operation-id可选
  completions 输出 PowerShell 命令补全脚本

选项：
  --config <文件>       项目配置（根路径相对该文件解析）
  --profile <名称>      选择配置档案，默认使用defaultProfile
  --root <源码目录>     单仓库、多仓库父目录或无 Git 的源码目录
  --output <产物目录>   必须与源码目录分离
  --question <问题>     用于 ask 或 scenario-inspect
  --intent <文本>       生成任务/场景诊断的明确业务意图，与--scenario-file二选一
  --scenario-file <文件>  最多16KB的UTF-8 JSON声明，仅含intent和repositories
  --task-kind <任务>    scenario-inspect必填：ask/explain/audit/develop/knowledge-extract/experience-extract
  --requirement <需求>  用于 develop
  --requirement-file <文件>  从 UTF-8 文件读取多行需求
  --scope <仓库ID/路径> audit必填，graph可选
  --base <提交引用>    audit可选：基准提交到当前工作区的变更文件
  --topic <主题>       用于 knowledge-extract / audit
  --id <条目ID>        知识/经验查看审核；手工整理来源；整理查看审核应用用32位提案ID
  --revision <修订号>  审核时明确指定看到的版本
  --decision <决定>    accept / reject / revise
  --note <理由>        人工审核理由
  --entry-file <文件>  revise 使用的完整知识条目 JSON
  --kind <种类>       memory-migrate / maintenance-plan / maintenance-apply 使用 knowledge 或 experience
  --action <动作>     maintenance-plan可选：exact-duplicate/revalidate/structure-conditions/supersede/conflict/remove-relation/archive/restore
  --target-id <ID>    手工K关系动作的24位目标条目ID
  --relation <关系>   remove-relation必填 supersedes 或 conflicts
  --survivor-id <ID>  整理修订精确重复提案时指定保留的24位条目ID
  --apply             memory-migrate 正式应用；缺省仅预览
  --expected-hash <SHA256>  迁移用sourceHash；审核/应用用planHash；缓存恢复用bindingHash
  --approval-hash <SHA256>  maintenance-apply/cache-maintenance-apply必填所见approvalHash
  --operation-id <ID>  应用用32位ID，重试保持不变；缓存隔离必须等于计划ID
  --at <HH:mm>         schedule-export每日时间，默认09:00
  --task-name <名称>   schedule-export任务名称，默认CodeChronicleSync
  --help               显示帮助
  --probe-tools        仅doctor：显式探测Git及已启用语言助手，不执行项目验证
  --probe-services     仅doctor：显式探测已启用知识服务状态，不调用生成或embedding
  --package <目录>     release-check需要的内部交付包目录
  --plan <目录>        backup-run/restore-run的封存计划目录
  --backup <目录>      backup-inspect/restore-plan的备份目录；storage-plan 必须提供当前 full-output 备份
  --target <格式>      migration-plan 必填 sqlite-v2；其 --backup 必须是当前完整备份
  --version            显示版本

示例：
  npm run project -- index --root ../my-project --output ../my-project-knowledge
  npm run project -- explain --config project.config.json
  npm run project -- ask --config project.config.json --question "项目怎么启动？"
  npm run project -- develop --config project.config.json --requirement "增加筛选功能并补测试"
  npm run project -- audit --config project.config.json --scope root/src --topic "接口与重试风险"

${NAMESPACE_MAINTENANCE_HELP}
退出码：0 完成；1 需要审查/补充信息或验证失败；2 配置/执行错误。
除显式sync执行fetch和快进更新外，其余知识命令不修改源工作区；所有命令不push。
AI支持直接API或可选命令适配器，不需要Pi。
`;

export async function projectMain(argv: string[]): Promise<number> {
  if (argv[0]?.startsWith("storage-namespace-")) return (await import("./namespace-maintenance-cli")).namespaceMaintenanceMain(argv);
  if (["contract-snapshot", "contract-snapshot-inspect", "contract-diff", "contract-diff-inspect"].includes(argv[0] ?? "")) return (await import("./contract-diff-cli")).contractDiffMain(argv);
  const { values, positionals, tokens } = parseArgs({ args: argv, allowPositionals: true, strict: true, tokens: true, options: {
    help: { type: "boolean", short: "h" }, version: { type: "boolean" }, config: { type: "string" },
    root: { type: "string" }, output: { type: "string" }, question: { type: "string" },
    requirement: { type: "string" }, "requirement-file": { type: "string" },
    scope: { type: "string" }, base: { type: "string" }, topic: { type: "string" }, id: { type: "string" }, revision: { type: "string" },
    decision: { type: "string" }, note: { type: "string" }, "entry-file": { type: "string" },
    at: { type: "string" }, "task-name": { type: "string" },
    profile: { type: "string" },
    kind: { type: "string" }, apply: { type: "boolean" }, "expected-hash": { type: "string" },
    intent: { type: "string" }, "scenario-file": { type: "string" }, "task-kind": { type: "string" }, "survivor-id": { type: "string" },
    action: { type: "string" }, "target-id": { type: "string" }, relation: { type: "string" },
    "approval-hash": { type: "string" }, "operation-id": { type: "string" },
    "probe-tools": { type: "boolean" }, "probe-services": { type: "boolean" },
    package: { type: "string" },
    plan: { type: "string" }, backup: { type: "string" }, target: { type: "string" }, since:{type:"string"},"analysis-id":{type:"string"},"review-hash":{type:"string"},"owner-ref":{type:"string"},"target-ref":{type:"string"},"intent-id":{type:"string"},"suggestion-hash":{type:"string"},"term-id":{type:"string"},
  } });
  if (values.help || !argv.length) { process.stdout.write(HELP); return 0; }
  if (values.version) {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")) as { version: string };
    process.stdout.write(pkg.version + "\n"); return 0;
  }
  const action = positionals[0];
  if (["evolution-generation-provider", "evolution-generation-plan", "evolution-generation-run", "evolution-generation-inspect", "evolution-generation-materialize"].includes(action ?? "")) {
    const required = ["config", ...(action === "evolution-generation-plan" ? ["entry-file"] : action === "evolution-generation-provider" ? [] : ["id"]), ...(["evolution-generation-run", "evolution-generation-materialize"].includes(action!) ? ["expected-hash"] : []), ...(action === "evolution-generation-materialize" ? ["operation-id"] : [])];
    const names = tokens.filter(t => t.kind === "option").map(t => t.name);
    if (positionals.length !== 1 || new Set(names).size !== names.length || names.some(name => ![...required, "profile"].includes(name) || typeof values[name as keyof typeof values] !== "string" || !String(values[name as keyof typeof values]).trim()) || required.some(name => !names.includes(name as typeof names[number]))) throw new Error("受控生成命令参数缺失、重复或跨动作混用");
    const cfg = loadProjectConfig(values.config!, values.profile), service = await import("./generation-service"); let result;
    if (action === "evolution-generation-provider") result = { status: "ready", providerHash: (await import("./generation-validation")).generationProviderHash(cfg), execution: "read-only-no-credential-read" };
    else if (action === "evolution-generation-plan") { const file = path.resolve(values["entry-file"]!), { readCacheFile } = await import("./cache-storage"); const bytes = readCacheFile(path.dirname(file), path.basename(file), 2000000).bytes; if (fs.lstatSync(file).nlink !== 1) throw new Error("生成请求拒绝硬链接"); const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); (await import("./contract-json-source")).parseContractJson(text, 20000, 32); result = await service.planGeneration(cfg, JSON.parse(text)); }
    else if (action === "evolution-generation-run") result = await service.runGeneration(cfg, values.id!, values["expected-hash"]!);
    else if (action === "evolution-generation-materialize") result = await (await import("./generation-materialize")).materializeGeneration(cfg, values.id!, values["expected-hash"]!, values["operation-id"]!);
    else { result = await service.inspectGeneration(cfg, values.id!); }
    process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return ["failed", "interrupted", "outcome-unknown", "incomplete"].includes(result.status) ? 1 : 0;
  }

  if (["evolution-candidate-plan", "evolution-candidate-review", "evolution-candidate-import", "evolution-candidate-inspect", "evolution-candidate-status"].includes(action ?? "")) {
    const fileAction = ["evolution-candidate-plan", "evolution-candidate-review", "evolution-candidate-import"].includes(action!);
    const required = ["config", fileAction ? "entry-file" : action === "evolution-candidate-status" ? "operation-id" : "id"], names = tokens.filter(t => t.kind === "option").map(t => t.name);
    if (positionals.length !== 1 || new Set(names).size !== names.length || names.some(name => ![...required, "profile"].includes(name) || typeof values[name as keyof typeof values] !== "string" || !String(values[name as keyof typeof values]).trim()) || required.some(name => !names.includes(name as typeof names[number]))) throw new Error("候选命令参数缺失、重复或跨动作混用");
    const cfg = loadProjectConfig(values.config!, values.profile), service = await import("./candidate-service"); let raw: unknown;
    if (fileAction) { const file = path.resolve(values["entry-file"]!), { readCacheFile } = await import("./cache-storage"); const bytes = readCacheFile(path.dirname(file), path.basename(file), 2000000).bytes; if (fs.lstatSync(file).nlink !== 1) throw new Error("候选请求拒绝硬链接"); const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); (await import("./contract-json-source")).parseContractJson(text, 20000, 32); raw = JSON.parse(text); }
    const result = action === "evolution-candidate-plan" ? await service.planCandidates(cfg, raw) : action === "evolution-candidate-review" ? await service.reviewCandidates(cfg, raw) : action === "evolution-candidate-import" ? await service.importCandidates(cfg, raw) : action === "evolution-candidate-inspect" ? await service.inspectCandidates(cfg, values.id!) : service.candidateImportStatus(cfg, values["operation-id"]!);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return ["conflict", "incomplete", "prepared-not-committed"].includes(result.status) ? 1 : 0;
  }

  if (["evolution-trigger-baseline-preview", "evolution-trigger-baseline-accept"].includes(action ?? "")) {
    const required = ["config", "scope", "target-ref", ...(action === "evolution-trigger-baseline-accept" ? ["expected-hash", "operation-id", "note"] : [])], names = tokens.filter(t => t.kind === "option").map(t => t.name);
    if (positionals.length !== 1 || new Set(names).size !== names.length || names.some(name => ![...required, "profile"].includes(name) || typeof values[name as keyof typeof values] !== "string" || !String(values[name as keyof typeof values]).trim()) || required.some(name => !names.includes(name as typeof names[number]))) throw new Error("提交新基线命令需完整专用参数");
    const cfg = loadProjectConfig(values.config!, values.profile), service = await import("./trigger-generation");
    const result = action === "evolution-trigger-baseline-preview" ? await service.previewTriggerGeneration(cfg, values.scope!, values["target-ref"]!) : await service.acceptTriggerGeneration(cfg, { repository: values.scope!, targetRef: values["target-ref"]!, expectedHash: values["expected-hash"]!, operationId: values["operation-id"]!, reason: values.note! });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return 0;
  }

  if (["memory-upgrade-plan", "memory-upgrade-run", "memory-upgrade-inspect"].includes(action ?? "")) {
    const required = action === "memory-upgrade-plan" ? ["config", "kind", "backup", "output"] : action === "memory-upgrade-run" ? ["plan", "expected-hash", "output"] : ["output"];
    const allowed = [...required, ...(action === "memory-upgrade-plan" ? ["profile"] : [])], names = tokens.filter(token => token.kind === "option").map(token => token.name);
    if (positionals.length !== 1 || new Set(names).size !== names.length || names.some(name => !allowed.includes(name) || typeof values[name as keyof typeof values] !== "string" || !String(values[name as keyof typeof values]).trim()) || required.some(name => !names.includes(name as typeof names[number]))) throw new Error("账本升级命令参数缺失、重复或跨动作混用");
    const service = await import("./memory-upgrade");
    const result = action === "memory-upgrade-plan" ? await service.planMemoryUpgrade({ config: values.config!, profile: values.profile, kind: values.kind!, backup: values.backup!, output: values.output! }) : action === "memory-upgrade-run" ? await service.runMemoryUpgrade({ plan: values.plan!, expectedHash: values["expected-hash"]!, output: values.output! }) : service.inspectMemoryUpgrade(values.output!);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return ["planned", "complete", "not-built"].includes(result.status) ? 0 : 1;
  }

  if (["evolution-trigger-run", "evolution-trigger-inspect", "evolution-trigger-resume"].includes(action ?? "")) {
    const required = action === "evolution-trigger-resume" ? ["config", "id", "expected-hash"] : ["config"];
    const allowed = [...required, "profile", ...(action === "evolution-trigger-inspect" ? ["id"] : [])];
    const names = tokens.filter(token => token.kind === "option").map(token => token.name);
    if (positionals.length !== 1 || new Set(names).size !== names.length || names.some(name => !allowed.includes(name) || typeof values[name as keyof typeof values] !== "string" || !String(values[name as keyof typeof values]).trim()) || required.some(name => !names.includes(name as typeof names[number]))) throw new Error("提交触发参数缺失、重复或跨动作混用");
    const cfg = loadProjectConfig(values.config!, values.profile), service = await import("./commit-trigger");
    const result = action === "evolution-trigger-run" ? await service.runCommitTriggers(cfg) : action === "evolution-trigger-resume" ? await service.resumeCommitTrigger(cfg, values.id!, values["expected-hash"]!) : await service.inspectCommitTriggers(cfg, values.id);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return Array.isArray(result) ? result.some(row => ["blocked", "failed", "interrupted"].includes(row.status)) ? 1 : 0 : ["failed", "interrupted", "accepted"].includes(result.status) ? 1 : 0;
  }

  if(["evolution-semantic-review","evolution-semantic-convert","evolution-semantic-decision","evolution-semantic-status"].includes(action??"")){
    const required=action==="evolution-semantic-status"?["config","operation-id"]:action==="evolution-semantic-decision"?["config","analysis-id","owner-ref","target-ref"]:["config","entry-file"],names=tokens.filter(t=>t.kind==="option").map(t=>t.name);
    if(positionals.length!==1||new Set(names).size!==names.length||names.some(name=>![...required,"profile"].includes(name)||typeof values[name as keyof typeof values]!=="string"||!String(values[name as keyof typeof values]).trim())||required.some(name=>!names.includes(name as typeof names[number])))throw new Error("语义建议审核/转换需要完整专用参数");
    const cfg=loadProjectConfig(values.config!,values.profile),service=await import("./semantic-memory-review");let raw;
    if(values["entry-file"]){const f=path.resolve(values["entry-file"]),{readCacheFile}=await import("./cache-storage"),bytes=readCacheFile(path.dirname(f),path.basename(f),1000000).bytes;if(fs.lstatSync(f).nlink!==1)throw new Error("语义审核输入拒绝硬链接");const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);(await import("./contract-json-source")).parseContractJson(text,10000,32);raw=JSON.parse(text);}
    const result=action==="evolution-semantic-review"?await service.reviewSemanticSuggestion(cfg,raw):action==="evolution-semantic-convert"?await service.convertSemanticSuggestion(cfg,raw):action==="evolution-semantic-status"?await service.statusSemanticConversion(cfg,values["operation-id"]!):await service.inspectSemanticDecision(cfg,values["analysis-id"]!,[values["owner-ref"]!,values["target-ref"]!]);process.stdout.write(JSON.stringify(result,null,2)+"\n");return ["reviewed","converted","observed"].includes(result.status)?0:1;
  }
  if(["evolution-semantic-provider","evolution-semantic-plan","evolution-semantic-run","evolution-semantic-inspect"].includes(action??"")){
    const required=action==="evolution-semantic-provider"?["config"]:action==="evolution-semantic-plan"?["config","entry-file"]:action==="evolution-semantic-run"?["config","analysis-id","expected-hash"]:["config","analysis-id"],names=tokens.filter(t=>t.kind==="option").map(t=>t.name);
    if(positionals.length!==1||new Set(names).size!==names.length||names.some(name=>![...required,"profile"].includes(name)||typeof values[name as keyof typeof values]!=="string"||!String(values[name as keyof typeof values]).trim())||required.some(name=>!names.includes(name as typeof names[number])))throw new Error("语义维护命令需要完整专用参数，不接受生成/业务执行字段");
    const cfg=loadProjectConfig(values.config!,values.profile),service=await import("./semantic-memory");let result;
    if(action==="evolution-semantic-provider")result={status:"ready",providerHash:(await import("./semantic-memory-validation")).semanticProviderHash(cfg),execution:"read-only-no-credential-access"};
    else if(action==="evolution-semantic-plan"){const filename=path.resolve(values["entry-file"]!),{readCacheFile}=await import("./cache-storage"),bytes=readCacheFile(path.dirname(filename),path.basename(filename),1000000).bytes;if(fs.lstatSync(filename).nlink!==1)throw new Error("语义请求文件拒绝硬链接");const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);(await import("./contract-json-source")).parseContractJson(text,10000,32);result=await service.planSemanticMemory(cfg,JSON.parse(text));}
    else result=action==="evolution-semantic-run"?await service.runSemanticMemory(cfg,values["analysis-id"]!,values["expected-hash"]!):await service.inspectSemanticMemory(cfg,values["analysis-id"]!);
    process.stdout.write(JSON.stringify(result,null,2)+"\n");return ["ready","planned","complete"].includes(result.status)?0:1;
  }
  if(["term-plan","term-propose","term-revise","term-review","term-inspect"].includes(action??"")){
    const fileAction=["term-plan","term-propose","term-revise"].includes(action!);
    const required=fileAction?["config","entry-file"]:action==="term-review"?["config","term-id","revision","expected-hash","decision","note","operation-id"]:["config"],allowed=[...required,"profile",...(action==="term-inspect"?["term-id","analysis-id"]:[])];
    const names=tokens.filter(t=>t.kind==="option").map(t=>t.name);
    if(positionals.length!==1||new Set(names).size!==names.length||names.some(name=>!allowed.includes(name)||typeof values[name as keyof typeof values]!=="string"||!String(values[name as keyof typeof values]).trim())||required.some(name=>!names.includes(name as typeof names[number]))||action==="term-inspect"&&values["term-id"]&&values["analysis-id"])throw new Error("术语命令参数缺失、重复或跨动作混用");
    const cfg=loadProjectConfig(values.config!,values.profile),service=await import("./terms");let raw:unknown;
    if(fileAction){const filename=path.resolve(values["entry-file"]!),{readCacheFile}=await import("./cache-storage");const body=readCacheFile(path.dirname(filename),path.basename(filename),1000000);if(fs.lstatSync(filename).nlink!==1)throw new Error("术语请求拒绝硬链接");const text=new TextDecoder("utf-8",{fatal:true}).decode(body.bytes);(await import("./contract-json-source")).parseContractJson(text,10000,32);raw=JSON.parse(text);}
    const result=action==="term-plan"?await service.planTerms(cfg,raw as import("./term-types").TermRequest):action==="term-propose"||action==="term-revise"?await service.proposeTerm(cfg,raw as import("./term-types").TermDraftInput,action==="term-revise"):action==="term-review"?await service.reviewTerm(cfg,{termId:values["term-id"]!,revision:Number(values.revision),expectedHash:values["expected-hash"]!,decision:values.decision as "accept"|"reject"|"revoke",note:values.note!,operationId:values["operation-id"]!}):values["analysis-id"]?await service.inspectTermCandidates(cfg,values["analysis-id"]):await service.inspectTerms(cfg,values["term-id"]);
    process.stdout.write(JSON.stringify(result,null,2)+"\n");return ["complete","committed"].includes(result.status)?0:1;
  }
  if(values["term-id"]!==undefined)throw new Error("--term-id 仅用于术语命令");
  if(["evolution-relation-preview","evolution-relation-save","evolution-relation-inspect","evolution-relation-review","evolution-relation-convert","evolution-relation-status"].includes(action??"")){
    const selecting=action==="evolution-relation-preview"||action==="evolution-relation-save";
    const required=selecting?["config","analysis-id","id","expected-hash","owner-ref","target-ref","action","relation",...(action==="evolution-relation-save"?["suggestion-hash"]:[])]:action==="evolution-relation-inspect"?["config","intent-id"]:action==="evolution-relation-status"?["config","operation-id"]:["config","intent-id","expected-hash","operation-id",...(action==="evolution-relation-review"?["decision","note"]:["review-hash"])];
    const names=tokens.filter(token=>token.kind==="option").map(token=>token.name);
    if(positionals.length!==1||new Set(names).size!==names.length||names.some(name=>![...required,"profile"].includes(name)||typeof values[name as keyof typeof values]!=="string"||!String(values[name as keyof typeof values]).trim())||required.some(name=>!names.includes(name as typeof names[number])))throw new Error("关系意图需要完整、不重复的专用参数");
    const cfg=loadProjectConfig(values.config!,values.profile),service=await import("./evolution-relation");
    const selection={analysisId:values["analysis-id"]!,suggestionId:values.id!,expectedHash:(action==="evolution-relation-save"?values["suggestion-hash"]:values["expected-hash"])!,ownerRef:values["owner-ref"]!,targetRef:values["target-ref"]!,action:values.action as "supersede"|"conflict"|"remove-relation",relation:values.relation as "supersedes"|"conflicts"};
    const result=action==="evolution-relation-preview"?await service.previewEvolutionRelation(cfg,selection):action==="evolution-relation-save"?await service.saveEvolutionRelation(cfg,selection,values["expected-hash"]!):action==="evolution-relation-inspect"?await service.inspectEvolutionRelation(cfg,values["intent-id"]!):action==="evolution-relation-status"?await service.statusEvolutionRelation(cfg,values["operation-id"]!):action==="evolution-relation-review"?await service.reviewEvolutionRelation(cfg,{intentId:values["intent-id"]!,expectedHash:values["expected-hash"]!,decision:values.decision as "accept"|"reject",note:values.note!,operationId:values["operation-id"]!}):await service.convertEvolutionRelation(cfg,{intentId:values["intent-id"]!,expectedHash:values["expected-hash"]!,reviewHash:values["review-hash"]!,operationId:values["operation-id"]!});
    process.stdout.write(JSON.stringify(result,null,2)+"\n");return "status"in result?["current","saved","reviewed","converted"].includes(result.status)?0:1:result.plan.validationErrors.length?1:0;
  }
  if([values["owner-ref"],values["target-ref"],values["intent-id"],values["suggestion-hash"]].some(value=>value!==undefined))throw new Error("关系意图参数不能用于其他命令");
  if(["evolution-review","evolution-convert","evolution-status"].includes(action??"")){
    const required=action==="evolution-status"?["config","operation-id"]:["config","analysis-id","id","expected-hash","operation-id",...(action==="evolution-review"?["decision","note"]:["review-hash"])];
    const names=tokens.filter(token=>token.kind==="option").map(token=>token.name);
    if(positionals.length!==1||new Set(names).size!==names.length||names.some(name=>![...required,"profile"].includes(name))||required.some(name=>typeof values[name as keyof typeof values]!=="string"||!String(values[name as keyof typeof values]).trim()))throw new Error("演进治理需要完整且不重复的专用参数");
    const cfg=loadProjectConfig(values.config!,values.profile),service=await import("./evolution-governance");
    const result=action==="evolution-status"?await service.statusEvolutionConversion(cfg,values["operation-id"]!):action==="evolution-review"?
      await service.reviewEvolution(cfg,{analysisId:values["analysis-id"]!,suggestionId:values.id!,expectedHash:values["expected-hash"]!,decision:values.decision as "accept"|"reject",note:values.note!,operationId:values["operation-id"]!}):
      await service.convertEvolution(cfg,{analysisId:values["analysis-id"]!,suggestionId:values.id!,expectedHash:values["expected-hash"]!,reviewHash:values["review-hash"]!,operationId:values["operation-id"]!});
    process.stdout.write(JSON.stringify(result,null,2)+"\n");return ["reviewed","converted"].includes(result.status)?0:1;
  }
  if(values["review-hash"]!==undefined)throw new Error("--review-hash 仅用于演进转换");
  if(action==="evolution-plan"||action==="evolution-inspect"){
    const names=tokens.filter(token=>token.kind==="option").map(token=>token.name),allowed=["config","profile",...(action==="evolution-plan"?["scope","since"]:["analysis-id","id"])];
    if(positionals.length!==1||!values.config?.trim()||new Set(names).size!==names.length||names.some(name=>!allowed.includes(name)||typeof values[name as keyof typeof values]!=="string"||!String(values[name as keyof typeof values]).trim()))throw new Error("演进命令只接受明确配置及其专用范围/分析ID参数");
    const service=await import("./evolution-service"),cfg=loadProjectConfig(values.config,values.profile);
    if(values.id&&!values["analysis-id"])throw new Error("单建议查看需要明确 --analysis-id");
    const result=values.id?await (await import("./evolution-governance")).inspectEvolutionSuggestion(cfg,values["analysis-id"]!,values.id):action==="evolution-plan"?await service.planEvolution(cfg,{...(values.scope?{scope:values.scope}:{}),...(values.since?{since:values.since}:{})}):await service.inspectEvolution(cfg,values["analysis-id"]);
    process.stdout.write(JSON.stringify(result,null,2)+"\n");return ["complete","current"].includes(result.status)?0:1;
  }
  if(values.since!==undefined||values["analysis-id"]!==undefined)throw new Error("演进参数不能用于其他命令");
  if (action === "contract-build" || action === "contract-inspect") {
    // 契约命令独立返回，避免进入默认建库路径或误执行模型/构建任务。
    const names = tokens.filter(token => token.kind === "option").map(token => token.name);
    const allowed = ["config", "profile", ...(action === "contract-inspect" ? ["scope"] : [])];
    if (positionals.length !== 1 || !values.config?.trim() || new Set(names).size !== names.length || names.some(name => !allowed.includes(name))) {
      throw new Error("契约命令只接受明确配置及检查服务范围");
    }
    const cfg = loadProjectConfig(values.config, values.profile), service = await import("./contract-service");
    const result = action === "contract-build" ? await service.buildContracts(cfg) : await service.inspectContracts(cfg, values.scope);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return result.graph?.status === "complete" ? 0 : 1;
  }
  if (["migration-plan", "migration-run", "migration-inspect"].includes(action ?? "")) {
    // 副本迁移在索引和任务分派之前独立处理，不允许混入生成/构建/同步参数。
    const names = tokens.filter(token => token.kind === "option").map(token => token.name);
    const required = action === "migration-plan" ? ["config", "target", "backup", "output"] :
      action === "migration-run" ? ["plan", "expected-hash", "output"] : ["output"];
    const allowed = [...required, ...(action === "migration-plan" ? ["profile"] : [])];
    if (positionals.length !== 1 || new Set(names).size !== names.length || names.some(name => !allowed.includes(name)) ||
      required.some(name => typeof values[name as keyof typeof values] !== "string" || !(values[name as keyof typeof values] as string).trim())) throw new Error("迁移命令需要完整且不重复的专用参数");
    const migration = await import("./project-migration");
    const result = action === "migration-plan" ? await migration.planProjectMigration({ config: values.config!, profile: values.profile, target: values.target!, backup: values.backup!, output: values.output! }) :
      action === "migration-run" ? await migration.runProjectMigration({ plan: values.plan!, expectedHash: values["expected-hash"]!, output: values.output! }) : migration.inspectProjectMigration(values.output!);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return "status" in result && result.status !== "complete" ? 1 : 0;
  }
  if (values.target !== undefined) throw new Error("--target 只用于 migration-plan");
  if (["storage-plan", "storage-review", "storage-apply", "storage-resume", "storage-status"].includes(action ?? "")) {
    // 参数完整性先于配置和原生计划读取，拒绝重复/跨动作字段。
    const names = tokens.filter(token => token.kind === "option").map(token => token.name);
    const executing = action === "storage-apply" || action === "storage-resume";
    const required = action === "storage-plan" ? ["config", "kind", "backup"] : action === "storage-review" ?
      ["config", "id", "expected-hash", "decision", "note"] : executing ? ["config", "id", "expected-hash", "approval-hash", "operation-id"] : ["config", "operation-id"];
    if (positionals.length !== 1 || new Set(names).size !== names.length || names.some(name => ![...required, "profile"].includes(name)) ||
      required.some(name => typeof values[name as keyof typeof values] !== "string" || !(values[name as keyof typeof values] as string).trim()) ||
      action === "storage-plan" && !["sqlite-maintain", "sqlite-compact"].includes(values.kind!) || action === "storage-review" && !["accept", "reject"].includes(values.decision!)) throw new Error("存储维护命令参数缺失、重复或不受支持；使用 --help 查看用法");
    const cfg = loadProjectConfig(values.config!, values.profile), maintenance = await import("./storage-maintenance"), compaction = await import("./storage-compaction");
    const compact = action === "storage-plan" ? values.kind === "sqlite-compact" : compaction.usesCompactionPlan(cfg, action === "storage-status" ? values["operation-id"]! : values.id!);
    if (action === "storage-resume" && !compact) throw new Error("storage-resume仅支持已存在的紧凑化计划；checkpoint不重放");
    let result;
    if (action === "storage-plan") result = compact ? await compaction.planStorageCompaction(cfg, values.backup!) : await maintenance.planStorageMaintenance(cfg, values.kind!, values.backup!);
    else if (action === "storage-review") {
      const input = { id: values.id!, expectedHash: values["expected-hash"]!, decision: values.decision as "accept" | "reject", note: values.note! };
      result = compact ? await compaction.reviewStorageCompaction(cfg, input) : await maintenance.reviewStorageMaintenance(cfg, input);
    } else if (executing) {
      const input = { id: values.id!, expectedHash: values["expected-hash"]!, approvalHash: values["approval-hash"]!, operationId: values["operation-id"]! };
      result = compact ? await (action === "storage-resume" ? compaction.resumeStorageCompaction : compaction.applyStorageCompaction)(cfg, input) : await maintenance.applyStorageMaintenance(cfg, input);
    } else result = compact ? compaction.statusStorageCompaction(cfg, values["operation-id"]!) : maintenance.statusStorageMaintenance(cfg, values["operation-id"]!);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    if (!compact) return !result || "status" in result && ["incomplete", "prepared", "failed", "interrupted"].includes(String(result.status)) ? 1 : 0;
    return !result || "status" in result && !["complete", "not-started"].includes(String(result.status)) ? 1 : 0;
  }
  if (["backup-plan", "backup-run", "backup-inspect", "restore-plan", "restore-run"].includes(action ?? "")) {
    const names = tokens.filter(token => token.kind === "option").map(token => token.name);
    const allowed = action === "backup-plan" ? ["config", "profile", "kind", "output"] : action === "backup-inspect" ? ["backup"] :
      action === "restore-plan" ? ["backup", "output"] : ["plan", "expected-hash", "output"];
    if (positionals.length !== 1 || names.some(name => !allowed.includes(name)) || new Set(names).size !== names.length ||
      allowed.filter(name => name !== "profile").some(name => typeof values[name as keyof typeof values] !== "string" || !(values[name as keyof typeof values] as string).trim())) {
      throw new Error("备份/恢复命令需要完整且不重复的专用参数，不接受模型或执行开关");
    }
    const backup = await import("./project-backup");
    let result;
    if (action === "backup-plan") result = backup.planProjectBackup({ config: values.config!, profile: values.profile,
      kind: values.kind as "authority" | "full-output", output: values.output! });
    else if (action === "backup-run") result = await backup.runProjectBackup({ plan: values.plan!, expectedHash: values["expected-hash"]!, output: values.output! });
    else if (action === "backup-inspect") result = backup.inspectProjectBackup(values.backup!);
    else {
      const restore = await import("./project-restore");
      result = action === "restore-plan" ? restore.planProjectRestore({ backup: values.backup!, output: values.output! }) :
        await restore.runProjectRestore({ plan: values.plan!, expectedHash: values["expected-hash"]!, output: values.output! });
    }
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return "status" in result && result.status === "invalid" ? 2 : "status" in result && result.status === "incomplete" ? 1 : 0;
  }
  if (values.plan !== undefined || values.backup !== undefined) throw new Error("--plan/--backup 只用于备份恢复命令");
  if (action === "release-prepare" || action === "release-check") {
    const names = tokens.filter(token => token.kind === "option").map(token => token.name);
    const allowed = action === "release-prepare" ? ["output"] : ["package", "expected-hash"];
    const directory = action === "release-prepare" ? values.output : values.package;
    if (positionals.length !== 1 || !directory?.trim() || names.some(name => !allowed.includes(name)) || new Set(names).size !== names.length) {
      throw new Error("release 命令只接受明确的包目录和摘要，不能混用项目、模型或审核参数");
    }
    const release = await import("./release-package");
    const result = action === "release-prepare" ? release.prepareInternalRelease(directory) : release.inspectInternalRelease(directory, values["expected-hash"]);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return 0;
  }
  if (values.package !== undefined) throw new Error("--package 只用于 release-check");
  if (action !== "doctor" && (values["probe-tools"] !== undefined || values["probe-services"] !== undefined)) throw new Error("probe 开关只用于 doctor");
  if (action === "doctor") {
    const names = tokens.filter(token => token.kind === "option").map(token => token.name);
    if (new Set(names).size !== names.length || names.some(name => !["config", "profile", "root", "output", "probe-tools", "probe-services"].includes(name))) {
      throw new Error("doctor 参数重复或包含任务、审核、执行参数");
    }
  }
  if (["semantic-toolcheck", "storage-inspect"].includes(action ?? "")) {
    const options = tokens.filter(token => token.kind === "option").map(token => token.name);
    if (new Set(options).size !== options.length) throw new Error("只读工具诊断不接受重复参数");
  }
  if (["language-inspect", "semantic-toolcheck", "storage-inspect"].includes(action ?? "") && Object.keys(values).some(key => !["config", "profile", "root", "output"].includes(key))) {
    throw new Error("language-inspect只接受项目位置或配置，不接受模型、审核、范围或应用参数");
  }
  if (positionals.length !== 1 || !["index", "explain", "ask", "develop", "audit", "graph", "vector-index", "sync", "sync-status", "schedule-export", "deployment-export", "serve", "config-check", "knowledge-extract", "knowledge-list", "knowledge-review", "events-list", "experience-extract", "experience-list", "experience-review", "memory-migrate", "scenario-inspect", "maintenance-plan", "maintenance-list", "maintenance-review", "maintenance-apply", "language-inspect", "semantic-toolcheck", "storage-inspect", "doctor", "cache-inspect", "cache-maintenance-plan", "cache-maintenance-list", "cache-maintenance-review", "cache-maintenance-apply", "cache-maintenance-restore", "cache-maintenance-status", "completions"].includes(action ?? "")) {
    throw new Error("请选择项目或知识管理命令；使用 --help 查看示例");
  }
  const acceptsDeclaration = SCENARIO_TASK_KINDS.includes(action as ScenarioTaskKind) || action === "scenario-inspect";
  if (!acceptsDeclaration && (values.intent !== undefined || values["scenario-file"] !== undefined)) throw new Error("--intent与--scenario-file只用于生成任务或scenario-inspect");
  if (values.intent !== undefined && values["scenario-file"] !== undefined) throw new Error("--intent与--scenario-file二选一");
  if (action !== "scenario-inspect" && values["task-kind"] !== undefined) throw new Error("--task-kind只用于scenario-inspect");
  if (action === "scenario-inspect" && !SCENARIO_TASK_KINDS.includes(values["task-kind"] as ScenarioTaskKind)) throw new Error("scenario-inspect需要合法的--task-kind生成任务");
  if (action === "completions") {
    process.stdout.write("Register-ArgumentCompleter -Native -CommandName project-knowledge -ScriptBlock { param($wordToComplete) 'index','explain','ask','develop','audit','graph','vector-index','sync','sync-status','schedule-export','deployment-export','serve','config-check','knowledge-extract','knowledge-list','knowledge-review','events-list','experience-extract','experience-list','experience-review','memory-upgrade-plan','memory-upgrade-run','memory-upgrade-inspect','memory-migrate','scenario-inspect','maintenance-plan','maintenance-list','maintenance-review','maintenance-apply','language-inspect','semantic-toolcheck','storage-inspect','storage-namespace-inspect','storage-namespace-qualify','storage-namespace-isolate','storage-namespace-isolation-inspect','storage-namespace-plan','storage-namespace-restore-plan','storage-namespace-review','storage-namespace-apply','storage-namespace-status','storage-namespace-observe','--policy-file','--selection-file','--isolation','storage-plan','storage-review','storage-apply','storage-resume','storage-status','doctor','release-prepare','release-check','backup-plan','backup-run','backup-inspect','restore-plan','restore-run','migration-plan','migration-run','migration-inspect','contract-build','contract-inspect','contract-snapshot','contract-snapshot-inspect','contract-diff','contract-diff-inspect','--before','--after','--snapshot','--diff','evolution-generation-provider','evolution-generation-plan','evolution-generation-run','evolution-generation-inspect','evolution-generation-materialize','evolution-candidate-plan','evolution-candidate-review','evolution-candidate-import','evolution-candidate-inspect','evolution-candidate-status','evolution-trigger-baseline-preview','evolution-trigger-baseline-accept','evolution-trigger-run','evolution-trigger-inspect','evolution-trigger-resume','evolution-semantic-decision','evolution-semantic-review','evolution-semantic-convert','evolution-semantic-status','evolution-semantic-provider','evolution-semantic-plan','evolution-semantic-run','evolution-semantic-inspect','term-plan','term-propose','term-revise','term-review','term-inspect','--term-id','evolution-plan','evolution-inspect','evolution-review','evolution-convert','evolution-status','evolution-relation-preview','evolution-relation-save','evolution-relation-inspect','evolution-relation-review','evolution-relation-convert','evolution-relation-status','--owner-ref','--target-ref','--intent-id','--suggestion-hash','--review-hash','--analysis-id','--since','--target','--plan','--backup','--package','--probe-tools','--probe-services','cache-inspect','cache-maintenance-plan','cache-maintenance-list','cache-maintenance-review','cache-maintenance-apply','cache-maintenance-restore','cache-maintenance-status','--action','--target-id','--relation','--approval-hash','--operation-id','--survivor-id','--intent','--scenario-file','--task-kind','--config','--profile','--root','--output','--question','--requirement','--requirement-file','--scope','--base','--topic','--id','--revision','--decision','--note','--entry-file','--kind','--apply','--expected-hash','--at','--task-name','--help','--version' | Where-Object { $_ -like \"$wordToComplete*\" } }\n");
    return 0;
  }
  if (values.config && (values.root || values.output)) throw new Error("--config 与 --root/--output 二选一，避免路径歧义");
  if (values.profile !== undefined && !values.config) throw new Error("--profile需要--config");
  if (["cache-maintenance-apply", "cache-maintenance-restore", "cache-maintenance-status"].includes(action!)) {
    const extra = action === "cache-maintenance-apply" ? ["id", "expected-hash", "approval-hash", "operation-id"] :
      action === "cache-maintenance-restore" ? ["operation-id", "expected-hash"] : ["operation-id"];
    if (Object.keys(values).some(key => !["config", "profile", "root", "output", ...extra].includes(key))) throw new Error("缓存隔离命令不接受其他动作、模型或源码参数");
    const input = action === "cache-maintenance-apply" ? parseCacheApplyInput({ id: values.id, expectedHash: values["expected-hash"],
      approvalHash: values["approval-hash"], operationId: values["operation-id"] }) : action === "cache-maintenance-restore" ?
      parseCacheRestoreInput({ operationId: values["operation-id"], expectedHash: values["expected-hash"] }) : undefined;
    const cfg = values.config ? loadProjectConfig(values.config, values.profile) : parseProjectConfig({ root: values.root, output: values.output });
    if (action === "cache-maintenance-status") { process.stdout.write(JSON.stringify(statusCacheMaintenance(cfg, values["operation-id"]), null, 2) + "\n"); return 0; }
    const result = action === "cache-maintenance-apply" ? await applyCacheMaintenance(cfg, input as ReturnType<typeof parseCacheApplyInput>) :
      await restoreCacheMaintenance(cfg, input as ReturnType<typeof parseCacheRestoreInput>);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return result.journal.status === "complete" ? 0 : 1;
  }
  if (["cache-inspect", "cache-maintenance-plan", "cache-maintenance-list", "cache-maintenance-review"].includes(action!)) {
    const extra = action === "cache-maintenance-list" ? ["id"] : action === "cache-maintenance-review" ? ["id", "expected-hash", "decision", "note"] : [];
    if (Object.keys(values).some(key => !["config", "profile", "root", "output", ...extra].includes(key))) throw new Error("缓存命令不接受模型、源码范围、K/X应用或移动参数");
    if (action === "cache-maintenance-review" && (!/^[a-f0-9]{32}$/.test(values.id ?? "") ||
      !/^[a-f0-9]{64}$/.test(values["expected-hash"] ?? "") || !["accept", "reject"].includes(values.decision ?? "") || !values.note?.trim())) {
      throw new Error("缓存审核需要--id、--expected-hash、--decision accept/reject和--note");
    }
    const cfg = values.config ? loadProjectConfig(values.config, values.profile) : parseProjectConfig({ root: values.root, output: values.output });
    const result = action === "cache-inspect" ? inspectCacheMaintenance(cfg) : action === "cache-maintenance-plan" ? await planCacheMaintenance(cfg)
      : action === "cache-maintenance-list" ? listCacheMaintenance(cfg, values.id) : await reviewCacheMaintenance(cfg, {
        id: values.id!, expectedHash: values["expected-hash"]!, decision: values.decision as "accept" | "reject", note: values.note! });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return action === "cache-inspect" && !(result as ReturnType<typeof inspectCacheMaintenance>).complete ? 1 : 0;
  }
  const declaration = values["scenario-file"] !== undefined ? loadScenarioDeclaration(values["scenario-file"]) :
    values.intent !== undefined ? parseScenarioDeclaration({ intent: values.intent }) : undefined;
  if (!["memory-migrate", "maintenance-plan", "maintenance-apply"].includes(action!) && values.kind !== undefined) throw new Error("--kind只用于memory-migrate、maintenance-plan或maintenance-apply");
  if (action !== "memory-migrate" && values.apply !== undefined) throw new Error("--apply只用于memory-migrate；整理应用使用maintenance-apply命令");
  if (!["memory-migrate", "maintenance-review", "maintenance-apply"].includes(action!) && values["expected-hash"] !== undefined) throw new Error("--expected-hash只用于memory-migrate、maintenance-review或maintenance-apply");
  if (action === "maintenance-review" && !/^[a-f0-9]{64}$/.test(values["expected-hash"] ?? "")) throw new Error("整理审核需要--expected-hash明确绑定所见planHash");
  if (action === "maintenance-plan" && !["knowledge", "experience"].includes(values.kind ?? "")) throw new Error("maintenance-plan需要--kind knowledge或experience");
  const maintenanceActions: MaintenanceAction[] = ["exact-duplicate", "revalidate", "structure-conditions", "supersede", "conflict", "remove-relation", "archive", "restore"];
  if (action !== "maintenance-plan" && [values.action, values["target-id"], values.relation].some((value) => value !== undefined)) throw new Error("--action、--target-id和--relation只用于maintenance-plan");
  if (action === "maintenance-plan") {
    if (values.action !== undefined && !maintenanceActions.includes(values.action as MaintenanceAction)) throw new Error("无效整理动作，使用--help查看允许值");
    if (values.id !== undefined && (!values.action || !/^[a-f0-9]{24}$/.test(values.id))) throw new Error("整理来源--id需要明确--action与24位条目ID");
    const relationAction = ["supersede", "conflict", "remove-relation"].includes(values.action ?? "");
    const manualAction = relationAction || ["archive", "restore"].includes(values.action ?? "");
    if (manualAction && !values.id) throw new Error("手工整理动作必须明确来源--id");
    if (relationAction) {
      if (values.kind !== "knowledge" || !/^[a-f0-9]{24}$/.test(values["target-id"] ?? "") || values["target-id"] === values.id) throw new Error("K关系动作需要不同的24位--target-id");
      if (values.action === "remove-relation" ? !["supersedes", "conflicts"].includes(values.relation ?? "") : values.relation !== undefined) throw new Error("仅remove-relation需要--relation supersedes或conflicts");
    } else if (values["target-id"] !== undefined || values.relation !== undefined) throw new Error("该整理动作不接受关系参数");
  }
  if (action !== "maintenance-apply" && [values["approval-hash"], values["operation-id"]].some((value) => value !== undefined)) throw new Error("--approval-hash与--operation-id只用于maintenance-apply");
  const applyInput = action === "maintenance-apply" ? parseMaintenanceApplyInput({ kind: values.kind, id: values.id,
    revision: Number(values.revision), planHash: values["expected-hash"], approvalHash: values["approval-hash"], operationId: values["operation-id"] }) : undefined;
  if (action === "maintenance-apply" && (!/^[1-9][0-9]*$/.test(values.revision ?? "") || [values.decision, values.note, values["entry-file"]].some((value) => value !== undefined))) throw new Error("maintenance-apply只接受明确修订号与批准绑定，不接受审核参数");
  if (values["survivor-id"] !== undefined && (action !== "maintenance-review" || values.decision !== "revise" || !/^[a-f0-9]{24}$/.test(values["survivor-id"]))) throw new Error("--survivor-id只用于maintenance-review revise且必须是24位条目ID");
  if (action === "memory-migrate") {
    if (!["knowledge", "experience"].includes(values.kind ?? "")) throw new Error("memory-migrate 需要 --kind knowledge 或 experience");
    if (values["expected-hash"] !== undefined && !/^[a-f0-9]{64}$/.test(values["expected-hash"])) throw new Error("--expected-hash 必须是 64 位小写 SHA-256");
  }
  if (values.requirement && values["requirement-file"]) throw new Error("--requirement 和 --requirement-file 二选一");
  if (!["ask", "scenario-inspect"].includes(action!) && values.question !== undefined) throw new Error("--question 只用于 ask 或 scenario-inspect");
  if (action !== "develop" && (values.requirement || values["requirement-file"])) throw new Error("需求参数只用于 develop");
  const requirement = values["requirement-file"] ? fs.readFileSync(values["requirement-file"], "utf8") : values.requirement;
  if (["ask", "scenario-inspect"].includes(action!) && !values.question?.trim()) throw new Error("ask或scenario-inspect需要--question");
  if (action === "develop" && !requirement?.trim()) throw new Error("develop 需要 --requirement 或 --requirement-file");
  if (values.topic !== undefined && !["knowledge-extract", "audit", "experience-extract", "events-list"].includes(action!)) throw new Error("--topic 只用于知识/经验提取、事件查看或audit");
  if (action === "audit" && !values.scope?.trim()) throw new Error("audit 需要 --scope 明确指定仓库ID/路径范围");
  if (!["audit", "graph", "experience-extract", "events-list", "scenario-inspect", "maintenance-plan"].includes(action!) && values.scope !== undefined) throw new Error("--scope只用于audit、graph、经验提取、事件查看、场景诊断或整理计划");
  if (["experience-extract", "events-list"].includes(action!) && !values.scope?.trim()) throw new Error("经验提取和事件查看需要--scope仓库ID");
  if (action !== "audit" && values.base !== undefined) throw new Error("--base 只用于 audit");
  if (action !== "schedule-export" && (values.at !== undefined || values["task-name"] !== undefined)) throw new Error("--at与--task-name只用于schedule-export");
  if (["sync", "sync-status", "schedule-export", "deployment-export", "serve", "config-check"].includes(action!) && !values.config) throw new Error("同步、服务和部署命令需要--config明确指定本地配置");
  if (values.id !== undefined && !["knowledge-list", "knowledge-review", "experience-list", "experience-review", "maintenance-plan", "maintenance-list", "maintenance-review", "maintenance-apply"].includes(action!)) throw new Error("--id只用于知识/经验/整理提案来源、查看、审核和应用");
  if (!["knowledge-review", "experience-review", "maintenance-review", "maintenance-apply"].includes(action!) && [values.revision, values.decision, values.note, values["entry-file"]].some((v) => v !== undefined)) {
    throw new Error("修订号、决定、理由和条目文件只用于 knowledge-review");
  }
  let draft: unknown;
  if (["knowledge-review", "experience-review", "maintenance-review"].includes(action!)) {
    if (!(action === "maintenance-review" ? /^[a-f0-9]{32}$/ : /^[a-f0-9]{24}$/).test(values.id ?? "") || !/^[1-9][0-9]*$/.test(values.revision ?? "") || !Number.isSafeInteger(Number(values.revision)) ||
      !["accept", "reject", "revise"].includes(values.decision ?? "") || !values.note?.trim()) {
      throw new Error("审核需要有效的 --id、--revision、--decision 和 --note");
    }
    if (values.decision === "revise") {
      if (!values["entry-file"]) throw new Error("revise 需要 --entry-file");
      if (fs.statSync(values["entry-file"]).size > 64000) throw new Error("条目文件超过64KB限制");
      try { draft = JSON.parse(fs.readFileSync(values["entry-file"], "utf8")); }
      catch { throw new Error("条目文件不是有效的 UTF-8 JSON"); }
    } else if (values["entry-file"]) throw new Error("--entry-file 只用于 revise");
  }
  const cfg = values.config ? loadProjectConfig(values.config, values.profile) : parseProjectConfig({ root: values.root, output: values.output });
  if (action === "doctor") {
    const report = await diagnoseProject(cfg, { probeTools: values["probe-tools"] === true, probeServices: values["probe-services"] === true });
    process.stdout.write(JSON.stringify(report, null, 2) + "\n"); return report.status === "ok" ? 0 : 1;
  }
  if (action === "storage-inspect") {
    const report = inspectProjectStorage(cfg);
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return report.status === "complete" ? 0 : 1;
  }
  if (action === "semantic-toolcheck") {
    if (!cfg.semanticAnalysis?.enabled) throw new Error("semantic-toolcheck 需要显式开启 semanticAnalysis 并准备固定助手");
    const tools = [];
    for (const entry of SEMANTIC_PROVIDERS) {
      if (cfg.semanticAnalysis.providers.includes(entry.language)) tools.push(await entry.probe(cfg.semanticAnalysis, { action: "probe" }));
    }
    process.stdout.write(JSON.stringify({ status: "ready", tools }, null, 2) + "\n");
    return 0;
  }
  if (action === "language-inspect") {
    const index = await loadMaintenanceIndex(cfg);
    process.stdout.write(JSON.stringify(inspectProjectLanguages(index, cfg), null, 2) + "\n");
    return 0;
  }
  if (action?.startsWith("maintenance-")) {
    // 先只读加载现存索引，不能经过buildProjectIndex新增索引事件。
    if (action === "maintenance-list" && values.id !== undefined && !/^[a-f0-9]{32}$/.test(values.id)) throw new Error("整理提案ID必须为32位小写十六进制");
    const index = await loadMaintenanceIndex(cfg, { verifyLive: !["maintenance-list", "maintenance-apply"].includes(action) });
    const result = action === "maintenance-apply" ? await applyMemoryMaintenance(index, cfg, applyInput!) :
      action === "maintenance-plan" ? await planMemoryMaintenance(index, cfg, { kind: values.kind as MaintenanceKind, scope: values.scope,
        ...(values.action === undefined ? {} : { action: values.action as MaintenanceAction }),
        ...(values.id === undefined ? {} : { id: values.id }), ...(values["target-id"] === undefined ? {} : { targetId: values["target-id"] }),
        ...(values.relation === undefined ? {} : { relation: values.relation as "supersedes" | "conflicts" }) }) :
      action === "maintenance-list" ? await listMemoryMaintenance(index, cfg, values.id) :
        await reviewMemoryMaintenance(index, cfg, { id: values.id!, revision: Number(values.revision),
          planHash: values["expected-hash"]!, decision: values.decision as "accept" | "reject" | "revise", note: values.note!,
          ...(draft === undefined ? {} : { draft }), ...(values["survivor-id"] === undefined ? {} : { survivorId: values["survivor-id"] }) });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return 0;
  }
  if (action === "memory-migrate") {
    // 迁移只能操作明确选择的账本；提前返回，避免建库隐式创建身份或工程事件。
    const result = await migrateMemory(cfg, values.kind as MemoryMigrationKind, {
      ...(values.apply === undefined ? {} : { apply: values.apply }),
      ...(values["expected-hash"] === undefined ? {} : { expectedHash: values["expected-hash"] }),
    });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return 0;
  }
  if (action === "config-check") {
    const models = [...Object.values(cfg.models ?? {}), ...(cfg.ai ? [cfg.ai] : [])];
    process.stdout.write(JSON.stringify({ valid: true, models: models.length, protocols: [...new Set(models.map((m) => m.type ?? "command"))],
      modelCredentialsReady: models.every((m) => !("apiKeyEnv" in m) || !m.apiKeyEnv || !!process.env[m.apiKeyEnv]?.trim()),
      embedding: !!cfg.rag?.embedding, server: !!cfg.server, sync: cfg.sync?.enabled === true, linuxDeployment: !!cfg.deployment,
      // 单独显示记忆开关：有源码向量配置不代表已授权发送 K/X 文本。
      memorySemantic: cfg.rag?.memory?.enabled === true,
      deepSemanticAnalysis: cfg.semanticAnalysis?.enabled === true,
      contracts: cfg.contracts?.enabled === true,
      scenarioMode: scenarioGovernance(cfg).mode,
      memoryMaintenance: maintenanceGovernance(cfg).enabled,
      cacheMaintenance: cacheSettings(cfg).enabled,
      storageMaintenance: cfg.storageMaintenance?.enabled === true,
      knowledgeServices: (cfg.knowledgeServices ?? []).filter((service) => service.enabled).map((service) => ({ id: service.id, type: service.type, assets: service.assets.length })) }, null, 2) + "\n"); return 0;
  }
  if (action === "serve") {
    const service = await startProjectServer(cfg);
    process.stderr.write("HTTP知识服务已启动；使用已配置的监听地址和令牌访问。\n");
    await new Promise<void>((resolve, reject) => {
      let stopping = false;
      const stop = () => {
        if (stopping) return; stopping = true;
        service.close().then(resolve, reject).finally(() => { process.off("SIGINT", stop); process.off("SIGTERM", stop); });
      };
      process.on("SIGINT", stop); process.on("SIGTERM", stop);
    }); return 0;
  }
  if (action === "deployment-export") {
    process.stdout.write(JSON.stringify(await exportLinuxDeployment(cfg, values.profile), null, 2) + "\n"); return 0;
  }
  if (action === "schedule-export") {
    process.stdout.write(JSON.stringify(await exportWindowsSchedule(cfg, values.config!, values.at ?? cfg.schedule?.at, values["task-name"] ?? cfg.schedule?.taskName, values.profile, cfg.schedule?.timeoutSeconds), null, 2) + "\n"); return 0;
  }
  if (action === "sync-status") {
    const status = syncStatus(cfg); process.stdout.write(JSON.stringify(status, null, 2) + "\n");
    return status.latest?.status === "complete" ? 0 : status.latest?.status === "failed" ? 2 : 1;
  }
  if (action === "sync") {
    const result = await syncProject(cfg); process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return result.report.status === "complete" ? 0 : result.report.status === "partial" ? 1 : 2;
  }
  const model = action === "audit" ? (prompt: string) => configuredModel(cfg, "audit")(prompt) :
    ["explain", "ask", "develop", "knowledge-extract", "experience-extract"].includes(action!) ? configuredModel(cfg, action as ModelTask) : undefined;
  process.stderr.write("正在更新当前源码基线与 Git 历史…\n");
  const index = await buildProjectIndex(cfg, { commitTriggers: action === "index" });
  process.stderr.write(`文本 ${index.files.length} 个，复用 ${index.reusedFiles} 个，未纳入 ${index.omissions.length} 个。\n`);
  if (action === "index") {
    process.stdout.write(path.join(cfg.output, "knowledge.md") + "\n"); return 0;
  }
  if (action === "scenario-inspect") {
    process.stdout.write(JSON.stringify(await inspectScenario(index, cfg, values["task-kind"] as ScenarioTaskKind, values.question!, values.scope, declaration), null, 2) + "\n");
    return 0;
  }
  if (action === "graph" || action === "vector-index") {
    const result = await withProjectLock(cfg.output, async () => {
      await assertIndexedBaseline(index, cfg);
      if (action === "graph") {
        if (values.scope !== undefined && (!values.scope.trim() || !index.files.some((f) => f.id === values.scope || f.id.startsWith(values.scope + "/")))) {
          throw new Error("graph --scope 必须匹配已索引的仓库ID/路径");
        }
        if (cfg.semanticAnalysis?.enabled) {
          const graph = await resolveSemanticGraph(index, cfg, () => assertIndexedBaseline(index, cfg));
          const view = renderSemanticGraph(graph, values.scope);
          const prefix = path.join(cfg.output, "graph", `semantic-view-${hash(values.scope ?? "all").slice(0, 12)}`);
          await assertIndexedBaseline(index, cfg);
          atomicWrite(prefix + ".mmd", view.mermaid);
          atomicWrite(prefix + ".json", JSON.stringify({ ...view, mermaid: undefined, basis: graph.basisHash, status: graph.status, files: graph.files }, null, 2));
          return { file: prefix + ".mmd", nodes: view.nodes.length, edges: view.edges.length, truncated: view.truncated,
            status: graph.status, coverage: graph.files, limitations: graph.limitations };
        }
        const graph = projectGraph(index, cfg); const view = renderGraph(graph, values.scope);
        const prefix = path.join(cfg.output, "graph", `view-${hash(values.scope ?? "all").slice(0, 12)}`);
        await assertIndexedBaseline(index, cfg);
        atomicWrite(prefix + ".mmd", view.mermaid);
        atomicWrite(prefix + ".json", JSON.stringify({ ...view, mermaid: undefined, basis: graph.basis, coverage: graph.coverage }, null, 2));
        return { file: prefix + ".mmd", nodes: view.nodes.length, edges: view.edges.length, truncated: view.truncated, coverage: graph.coverage };
      }
      const { chunks } = sourceChunks(index);
      if (!chunks.length) throw new Error("没有可建立向量索引的源码片段");
      const result = await searchVectors(cfg, chunks, "Project code index", 1);
      await assertIndexedBaseline(index, cfg);
      atomicWrite(path.join(cfg.output, "rag", "vector-index.json"), JSON.stringify(result.stats, null, 2));
      return result.stats;
    });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return 0;
  }
  if (action === "explain") {
    process.stdout.write(await explainProject(index, cfg, model!, declaration) + "\n"); return 0;
  }
  if (action === "ask") {
    const answer = await answerProject(index, cfg, values.question!, model!, declaration);
    process.stdout.write(answer); return 0;
  }
  if (action === "audit") {
    process.stdout.write(JSON.stringify(await auditProject(index, cfg, values.scope!, values.topic ?? "正确性、安全、服务契约、分布式一致性与运维风险", model!, { base: values.base, scenario: declaration }), null, 2) + "\n");
    return 1;
  }
  if (action === "knowledge-extract") {
    process.stdout.write(JSON.stringify(await extractKnowledge(index, cfg, values.topic ?? "业务概念、规则、架构决策与接口契约", model!, declaration), null, 2) + "\n");
    return 0;
  }
  if (action === "knowledge-list") {
    process.stdout.write(JSON.stringify(await listKnowledge(index, cfg, values.id), null, 2) + "\n"); return 0;
  }
  if (action === "events-list") {
    const result = await withProjectLock(cfg.output, async () => {
      await assertIndexedBaseline(index, cfg);
      if (!index.repositories.some((r) => r.id === values.scope)) throw new Error("scope需要已索引仓库ID");
      const events = loadEvents(cfg).filter((e) => e.repositories.every((r) => r === values.scope) &&
        (!values.topic || e.summary.toLowerCase().includes(values.topic.toLowerCase()))).reverse();
      return { events: events.slice(0, 100).map((e) => ({ ...e, available: eventAvailable(e, index, cfg) })), omitted: Math.max(0, events.length - 100) };
    });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return 0;
  }
  if (action === "experience-extract") {
    process.stdout.write(JSON.stringify(await extractExperiences(index, cfg, values.scope!, values.topic ?? "故障处理、验证与可复用实现方法", model!, declaration), null, 2) + "\n"); return 0;
  }
  if (action === "experience-list") {
    process.stdout.write(JSON.stringify(await listExperiences(index, cfg, values.id), null, 2) + "\n"); return 0;
  }
  if (action === "experience-review") {
    process.stdout.write(JSON.stringify(await reviewExperience(index, cfg, { id: values.id!, revision: Number(values.revision),
      decision: values.decision as "accept" | "reject" | "revise", note: values.note!, draft }), null, 2) + "\n"); return 0;
  }
  if (action === "knowledge-review") {
    process.stdout.write(JSON.stringify(await reviewKnowledge(index, cfg, { id: values.id!, revision: Number(values.revision),
      decision: values.decision as "accept" | "reject" | "revise", note: values.note!, draft }), null, 2) + "\n");
    return 0;
  }
  const result = await developProject(index, cfg, requirement!, model!, declaration);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  return result.status === "ready-for-review" ? 0 : result.status === "failed" ? 2 : 1;
}

if (require.main === module) {
  // serve 有独立的优雅停机流程。其他 CLI 任务通过任务上下文把取消传到 Git、模型和语言助手。
  // 使用 once/off 配对，作为库导入 projectMain 时不注册进程级事件，方便测试和服务复用。
  const argv = process.argv.slice(2), controller = new AbortController();
  const isServer = argv.includes("serve");
  const cancel = () => { controller.abort(); process.exitCode = 130; };
  if (!isServer) { process.once("SIGINT", cancel); process.once("SIGTERM", cancel); }
  withCancellation(controller.signal, () => projectMain(argv)).then(code => {
    if (!controller.signal.aborted) process.exitCode = code;
  }).catch((error: unknown) => {
    process.stderr.write(`错误：${controller.signal.aborted ? "任务已取消；未完成产物保留" : (error as Error).message}\n`);
    process.exitCode = controller.signal.aborted ? 130 : 2;
  }).finally(() => {
    if (!isServer) { process.off("SIGINT", cancel); process.off("SIGTERM", cancel); }
  });
}
