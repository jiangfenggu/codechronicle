/**
 * namespace维护计划协议：退役与恢复具有独立动作、审批摘要和数据库基线。
 * 本模块只验证持久数据与生成新审核版本。真实备份/隔离/当前资格必须由应用层读取核验，不能凭DTO自授执行。
 */
import * as path from "node:path";
import { hash } from "./paths";
import { parseVectorSnapshot } from "./storage-maintenance-validation";
import { parseNamespaceSelection } from "./namespace-retirement-selection";
import { parseNamespaceRetentionPolicy } from "./namespace-retirement-policy";
import type { NamespaceRetirementSelection } from "./namespace-retirement-selection";
import type { NamespaceRetentionPolicy } from "./namespace-retirement-policy";
import type { VectorDatabaseSnapshot } from "./storage-maintenance-types";

interface NamespacePlanBase {
    version: 1;
    kind: "namespace-maintenance-plan";
    id: string;
    projectId: string;
    createdAt: string;
    protocolHash: string;
    configHash: string;
    identityHash: string;
    /** 保存计划/审核/日志本身会增长；仅排除本操作固定路径后绑定其余完整材料与保护边。 */
    guardHash: string;
    database: VectorDatabaseSnapshot;
    databaseHash: string;
    currentNamespace: string;
    backup: { directory: string; manifestHash: string };
    isolation: { directory: string; manifestHash: string; databaseHash: string };
    selection: NamespaceRetirementSelection;
    effects: { physicalFreedBytes: null; vacuum: false; isolationPreserved: true; knowledgeChanged: false };
}
/** discriminated union使恢复计划不能携带退役policy字段，反之也不能冒用历史操作ID。 */
export type NamespaceMaintenancePlan = NamespacePlanBase & (
    { action: "retire"; policy: NamespaceRetentionPolicy; protectionHash: string; previousOperationId?: never } |
    { action: "restore"; previousOperationId: string; previousResultHash: string; policy?: never; protectionHash?: never }
);
export interface NamespaceMaintenanceReview {
    revision: number;
    action: "retire" | "restore";
    decision: "approved" | "rejected";
    reviewedAt: string;
    note: string;
    previousHash: string | null;
    approvalHash: string;
}
export interface NamespaceMaintenanceRecord { version: 1; plan: NamespaceMaintenancePlan; planHash: string; reviews: NamespaceMaintenanceReview[] }
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const id = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{32}$/.test(v);
const date = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
function exact(raw: unknown, names: string[]): Record<string, unknown> {
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||Object.keys(raw).sort().join(",")!==[...names].sort().join(","))throw new Error("namespace-plan-fields");
    return raw as Record<string,unknown>;
}
function artifact(raw:unknown,isolation:boolean){
    const value=exact(raw,["directory","manifestHash",...(isolation?["databaseHash"]:[])]);
    if(typeof value.directory!=="string"||value.directory.length>32000||/[\x00-\x1f]/.test(value.directory)||!(path.win32.isAbsolute(value.directory)||path.posix.isAbsolute(value.directory))||!digest(value.manifestHash)||isolation&&!digest(value.databaseHash))throw new Error("namespace-plan-artifact");
}
/** 形状、摘要与动作不变量；调用成功仅证明可解释记录，不证明某个人实际批准过操作。 */
export function parseNamespaceMaintenancePlan(raw:unknown):NamespaceMaintenancePlan{
    const action=raw&&typeof raw==="object"?(raw as Record<string,unknown>).action:null;
    if(action!=="retire"&&action!=="restore")throw new Error("namespace-plan-action");
    const value=exact(raw,["version","kind","action","id","projectId","createdAt","protocolHash","configHash","identityHash","guardHash","database","databaseHash","currentNamespace","backup","isolation","selection","effects",...(action==="retire"?["policy","protectionHash"]:["previousOperationId","previousResultHash"])]);
    if(value.version!==1||value.kind!=="namespace-maintenance-plan"||!id(value.id)||typeof value.projectId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.projectId)||!date(value.createdAt)||![value.protocolHash,value.configHash,value.identityHash,value.guardHash,value.databaseHash,value.currentNamespace].every(digest))throw new Error("namespace-plan-identity");
    const database=parseVectorSnapshot(value.database),selection=parseNamespaceSelection(value.selection);
    if(database.userVersion!==2||hash(JSON.stringify(database))!==value.databaseHash||selection.projectId!==value.projectId||!selection.targets.length||selection.observedAt>value.createdAt)throw new Error("namespace-plan-baseline");
    artifact(value.backup,false);artifact(value.isolation,true);
    const effects=exact(value.effects,["physicalFreedBytes","vacuum","isolationPreserved","knowledgeChanged"]);
    if(effects.physicalFreedBytes!==null||effects.vacuum!==false||effects.isolationPreserved!==true||effects.knowledgeChanged!==false)throw new Error("namespace-plan-effects");
    if(action==="retire"){
        const policy=parseNamespaceRetentionPolicy(value.policy);
        if(value.protectionHash!==selection.protectionHash||hash(JSON.stringify(policy))!==selection.policyHash||selection.targets.length>policy.maxCandidates||selection.targets.some(row=>row.namespace===value.currentNamespace)||selection.targetRows>database.rows)throw new Error("namespace-retire-plan-selection");
    }else if(!id(value.previousOperationId)||value.previousOperationId===value.id||!digest(value.previousResultHash))throw new Error("namespace-restore-plan-origin");
    return value as unknown as NamespaceMaintenancePlan;
}
export function namespaceMaintenanceApprovalHash(planHash:string,review:Omit<NamespaceMaintenanceReview,"approvalHash">){return hash(JSON.stringify(["namespace-maintenance-review-v1",planHash,review]));}
export function parseNamespaceMaintenanceRecord(raw:unknown):NamespaceMaintenanceRecord{
    const value=exact(raw,["version","plan","planHash","reviews"]),plan=parseNamespaceMaintenancePlan(value.plan);
    if(value.version!==1||value.planHash!==hash(JSON.stringify(plan))||!Array.isArray(value.reviews)||value.reviews.length>1000)throw new Error("namespace-plan-record");
    let previous:string|null=null,time=plan.createdAt;
    for(let i=0;i<value.reviews.length;i++){
        const review=exact(value.reviews[i],["revision","action","decision","reviewedAt","note","previousHash","approvalHash"]);
        if(review.revision!==i+1||review.action!==plan.action||!["approved","rejected"].includes(String(review.decision))||!date(review.reviewedAt)||review.reviewedAt<time||typeof review.note!=="string"||!review.note.trim()||review.note.length>2000||review.previousHash!==previous)throw new Error("namespace-review-chain");
        const {approvalHash,...body}=review;
        if(approvalHash!==namespaceMaintenanceApprovalHash(String(value.planHash),body as unknown as Omit<NamespaceMaintenanceReview,"approvalHash">))throw new Error("namespace-review-hash");
        previous=String(approvalHash);time=review.reviewedAt;
    }
    return value as unknown as NamespaceMaintenanceRecord;
}
/** 审核是深拷贝的追加版本；不能原地修改传入计划或把退役批准贴到恢复计划。 */
export function appendNamespaceMaintenanceReview(raw:NamespaceMaintenanceRecord,decision:"approved"|"rejected",note:string,reviewedAt:string):NamespaceMaintenanceRecord{
    const record=parseNamespaceMaintenanceRecord(raw),body={revision:record.reviews.length+1,action:record.plan.action,decision,note,reviewedAt,previousHash:record.reviews.at(-1)?.approvalHash??null};
    return parseNamespaceMaintenanceRecord(structuredClone({...record,reviews:[...record.reviews,{...body,approvalHash:namespaceMaintenanceApprovalHash(record.planHash,body)}]}));
}
