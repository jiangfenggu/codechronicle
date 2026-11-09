/**
 * D 阶段应用协调器：一次项目锁内核验批准、编译并提交唯一 K/X 账本。
 * Java 对照：Application Service 调用无锁 Repository；Promise 表示异步完成，
 * 不代表数据库事务。账本内回执是提交依据，独立提案与派生 JSON 都不能自报成功。
 */
import { assertIndexedBaseline } from "./baseline";
import { projectIdentity } from "./identity";
import { compileMaintenanceLedger } from "./maintenance-compiler";
import { commitMaintenanceLedger, readMaintenanceLedger, readMaintenancePrepared,
  recoverMaintenanceProjection, type MaintenanceOperationFault } from "./maintenance-operations";
import { loadMaintenanceProposal } from "./maintenance-store";
import { assertMaintenanceStorage, inspectMaintenanceProposal, validateMaintenancePlan } from "./memory-maintenance";
import { memoryRecord } from "./memory-ledger";
import { hash, withProjectLock } from "./paths";
import { maintenanceGovernance } from "./scenario-config";
import type { MaintenanceApplyInput, MaintenanceApplyResult, MemoryAppliedOperation, ProjectConfig, ProjectIndex } from "./types";
import type {MaintenanceApplyControl,MaintenanceNativeCommit} from "./maintenance-command-types";

/**
 * 严格解析应用授权 DTO，显式 undefined、额外字段和非规范 ID 一律拒绝。
 * @param raw 来自 CLI 或程序调用的未信任输入。
 * @returns 独立、全部字段必填的命令值对象，不允许调用方填写输出修订。
 * @throws 字段格式或容量错误时抛错；本函数不读写任何文件。
 */
export function parseMaintenanceApplyInput(raw: unknown): MaintenanceApplyInput {
  if (!memoryRecord(raw) || Object.keys(raw).some((key) =>
    !["kind", "id", "revision", "planHash", "approvalHash", "operationId"].includes(key)) ||
    (raw.kind !== "knowledge" && raw.kind !== "experience") ||
    typeof raw.id !== "string" || !/^[a-f0-9]{32}$/.test(raw.id) ||
    !Number.isSafeInteger(raw.revision) || (raw.revision as number) < 1 || (raw.revision as number) > 100 ||
    typeof raw.planHash !== "string" || !/^[a-f0-9]{64}$/.test(raw.planHash) ||
    typeof raw.approvalHash !== "string" || !/^[a-f0-9]{64}$/.test(raw.approvalHash) ||
    typeof raw.operationId !== "string" || !/^[a-f0-9]{32}$/.test(raw.operationId)) {
    throw new Error("整理应用需要 kind、32位 id、1～100 revision、planHash、approvalHash 和32位 operationId，禁止额外字段");
  }
  return { kind: raw.kind, id: raw.id, revision: raw.revision as number,
    planHash: raw.planHash, approvalHash: raw.approvalHash, operationId: raw.operationId };
}

/**
 * 验证回执与精确授权绑定，历史回执可以优先于应用后失效的提案基线。
 * @param operation 目标账本已通过完整解析的权威回执。
 * @param input 已解析输入；kind 由读取的账本及输出引用绑定。
 * @returns 无返回值，不把同 ID 但不同摘要当成幂等重试。
 * @throws 引用、计划或批准记录不一致时拒绝。
 */
export function assertMaintenanceOperationBinding(operation: MemoryAppliedOperation, input: MaintenanceApplyInput): void {
  const prefix = input.kind === "knowledge" ? "K:" : "X:";
  if (operation.operationId !== input.operationId || operation.proposalRef !== `M:${input.id}:${input.revision}` ||
    operation.planHash !== input.planHash || operation.approvalHash !== input.approvalHash ||
    !operation.outputRevisions.every((reference) => reference.startsWith(prefix))) {
    throw new Error("operationId 已绑定不同类型、提案修订、计划或批准摘要，不能复用");
  }
}

/** 只读原生 D 回执及其完整输出修订；没有回执返回 null，不修复提案、日志或展示。 */
export function inspectMaintenanceCommit(cfg:ProjectConfig,raw:MaintenanceApplyInput):MaintenanceNativeCommit|null{
  const input=parseMaintenanceApplyInput(raw),data=readMaintenanceLedger(cfg,input.kind);
  const operation=data.ledger.appliedOperations?.find(row=>row.operationId===input.operationId);if(!operation)return null;
  assertMaintenanceOperationBinding(operation,input);
  const records=operation.outputRevisions.map(ref=>{
    const parts=ref.split(":"),row=data.ledger.revisions.find(row=>row.id===parts[1]&&row.revision===Number(parts[2]));
    if(!row||row.operationId!==input.operationId)throw new Error("原生整理输出修订无法核对");return row;
  });
  return {operation,operationHash:hash(JSON.stringify(operation)),recordHash:hash(JSON.stringify(records))};
}

/**
 * 单账本应用与幂等恢复；不调用会再次取锁的普通知识/经验审核入口。
 * @param index 只读已有索引；首次提交严格复核，旧操作重试允许索引过期并报告展示待恢复。
 * @param cfg 已校验配置；maintenance 默认关闭且不能沿用检索 embedding 授权。
 * @param rawInput 精确绑定提案及批准的应用输入。
 * @param fault 仅测试使用的故障注入，不能从配置、CLI 或 HTTP 传入。
 * @param control 内部 Web 独立授权复核；首次提交和展示恢复分别检查，不能替代原生批准/回执规则。
 * @returns 已提交回执、是否重放和当前账本摘要；派生失败仍明确权威已提交。
 * @throws 提交前任何校验、容量或文件错误均拒绝；账本无法读取时不猜测提交结果。
 * @remarks 原始备份和 prepared 在权威提交前保存；唯一提交点是一个账本文件的原子替换。
 */
export async function applyMemoryMaintenance(index: ProjectIndex, cfg: ProjectConfig,
  rawInput: MaintenanceApplyInput, fault?: MaintenanceOperationFault, control?:MaintenanceApplyControl): Promise<MaintenanceApplyResult> {
  const input = parseMaintenanceApplyInput(rawInput);
  assertMaintenanceStorage(cfg);
  const settings = maintenanceGovernance(cfg);
  if (!settings.enabled) throw new Error("记忆整理尚未启用；不能应用或恢复写入");
  if (settings.useEmbedding) throw new Error("记忆整理 useEmbedding 尚未支持");
  const configuration = hash(JSON.stringify(cfg));
  return withProjectLock(cfg.output, async () => {
    let data = readMaintenanceLedger(cfg, input.kind);
    let operation = data.ledger.appliedOperations?.find((entry) => entry.operationId === input.operationId);
    const replayed = operation !== undefined;
    let interrupted = false;
    if (operation) {
      // 回执先于读取旧提案：原提案缺失或普通后续修订不能使已提交操作再次追加。
      assertMaintenanceOperationBinding(operation, input);
    } else {
      if (data.ledger.version === 1) throw new Error("整理应用需要显式迁移目标 v1 账本到 v2");
      await assertIndexedBaseline(index, cfg);
      if (index.projectId !== projectIdentity(cfg)) throw new Error("整理索引与当前项目身份不符");
      const proposal = loadMaintenanceProposal(cfg, input.id);
      if (!proposal) throw new Error("整理提案不存在，不能应用");
      const latest = proposal.revisions.at(-1)!;
      const approval = proposal.reviews.find((entry) => entry.revision === input.revision);
      if (latest.revision !== input.revision || latest.plan.kind !== input.kind || latest.planHash !== input.planHash ||
        !approval || approval.decision !== "accept" || approval.planHash !== input.planHash || approval.approvalHash !== input.approvalHash) {
        throw new Error("整理应用必须绑定最新已批准提案及精确计划/批准摘要");
      }
      const inspected = inspectMaintenanceProposal(index, cfg, proposal);
      if (inspected.state !== "approved" || !inspected.freshness.current) {
        throw new Error("整理提案未批准、已应用或已过期；请重新分析和审核");
      }
      validateMaintenancePlan(index, cfg, latest.plan);
      const prepared = readMaintenancePrepared(cfg, input.kind, input.operationId);
      if (prepared) {
        assertMaintenanceOperationBinding(prepared.operation, input);
        if (prepared.sourceHash !== data.hash) throw new Error("准备清单源账本已变化，不能重绑基线");
      }
      const binding = { operationId: input.operationId, proposalRef: `M:${input.id}:${input.revision}`,
        planHash: input.planHash, approvalHash: input.approvalHash };
      const createdAt = prepared?.createdAt ?? new Date().toISOString();
      const compiled = compileMaintenanceLedger(index, cfg, latest.plan, data.ledger, binding, createdAt);
      // 所有异步核验之后再检查配置和账本；无锁存储层还会在替换前校验原字节。
      if (configuration !== hash(JSON.stringify(cfg))) throw new Error("整理配置在应用期间变化");
      if(control?.beforeCommit)await control.beforeCommit();
      try {
        commitMaintenanceLedger(cfg, input.kind, { ...compiled, sourceHash: data.hash, createdAt }, fault);
      } catch (error) {
        // rename 后错误不可当作未提交。若再次读取失败，则提交状态不明，停止并保留全部准备材料。
        data = readMaintenanceLedger(cfg, input.kind);
        const committed = data.ledger.appliedOperations?.find((entry) => entry.operationId === input.operationId);
        if (!committed) throw error;
        assertMaintenanceOperationBinding(committed, input);
        operation = committed;
        interrupted = true;
      }
      data = readMaintenanceLedger(cfg, input.kind);
      operation = data.ledger.appliedOperations?.find((entry) => entry.operationId === input.operationId);
      if (!operation) throw new Error("账本未包含提交回执，提交状态需要人工核对");
      assertMaintenanceOperationBinding(operation, input);
    }
    if(control?.beforeProjection)await control.beforeProjection();
    const projection = interrupted ? { status: "pending" as const,
      warning: "权威账本已提交，提交后的展示步骤中断；请以相同 operationId 重试恢复" }
      : await recoverMaintenanceProjection(index, cfg, input.kind, operation, fault);
    const current = readMaintenanceLedger(cfg, input.kind);
    return { status: projection.status === "complete" ? "applied" : "applied-projection-pending",
      kind: input.kind, operation, replayed, ledgerHash: current.hash,
      projection: projection.status, ...(projection.warning ? { warning: projection.warning } : {}) };
  });
}
