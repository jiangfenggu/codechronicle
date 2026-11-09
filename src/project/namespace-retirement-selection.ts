/** 精确退役选择：只从原生资格结果取子集，保留非目标摘要；本模块不落盘、不审批、不删行。 */
import { hash } from "./paths";
import { qualifyNamespaceRetirement } from "./namespace-retirement-policy";
import type { NamespaceProtection } from "./namespace-retirement-protection";
import type { describeNamespaceInventory, NamespaceInventoryRow } from "./vector-namespace-inventory";
import { vectorV2Namespace } from "./vector-v2";

export interface NamespaceRetirementSelection {
    version: 1;
    kind: "namespace-retirement-selection";
    projectId: string;
    inventoryHash: string;
    protectionHash: string;
    eligibilityHash: string;
    policyHash: string;
    observedAt: string;
    targets: NamespaceInventoryRow[];
    targetRows: number;
    targetVectorBytes: number;
    retainedHash: string;
    selectionHash: string;
    execution: "requires-full-backup-isolation-and-independent-review";
}

/** 序列化选择仅用于解释历史隔离材料；通过形状校验也不能替代原生资格证明。 */
export function parseNamespaceSelection(raw: unknown): NamespaceRetirementSelection {
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||Object.keys(raw).sort().join(",")!=="eligibilityHash,execution,inventoryHash,kind,observedAt,policyHash,projectId,protectionHash,retainedHash,selectionHash,targetRows,targetVectorBytes,targets,version")throw new Error("namespace-selection-shape");
    const value=raw as NamespaceRetirementSelection,{selectionHash,...body}=value;
    const digest=(v:unknown)=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
    if(value.version!==1||value.kind!=="namespace-retirement-selection"||value.execution!=="requires-full-backup-isolation-and-independent-review"||typeof value.projectId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.projectId)||
        ![value.inventoryHash,value.protectionHash,value.eligibilityHash,value.policyHash,value.retainedHash,selectionHash].every(digest)||hash(JSON.stringify(body))!==selectionHash||typeof value.observedAt!=="string"||!Number.isFinite(Date.parse(value.observedAt))||
        !Array.isArray(value.targets)||value.targets.length>1000)throw new Error("namespace-selection-binding");
    let previous="",rows=0,bytes=0;
    for(const row of value.targets){
        if(!row||Object.keys(row).sort().join(",")!=="configHash,createdAt,dimensions,generation,lastSyncedAt,metadataHash,namespace,ownership,rows,rowsHash,vectorBytes"||row.ownership!=="managed"||
            ![row.namespace,row.configHash,row.generation,row.metadataHash,row.rowsHash].every(digest)||row.namespace<=previous||row.namespace!==vectorV2Namespace(value.projectId,row.configHash!)||
            typeof row.createdAt!=="string"||typeof row.lastSyncedAt!=="string"||!Number.isFinite(Date.parse(row.createdAt))||!Number.isFinite(Date.parse(row.lastSyncedAt))||row.createdAt>row.lastSyncedAt||
            !Number.isSafeInteger(row.rows)||row.rows<0||!Number.isSafeInteger(row.vectorBytes)||row.vectorBytes<0||!Array.isArray(row.dimensions)||row.dimensions.length>32||row.dimensions.some(d=>!Number.isSafeInteger(d)||d<1||d>8192)||
            JSON.stringify([...new Set(row.dimensions)].sort((a,b)=>a-b))!==JSON.stringify(row.dimensions)||(row.rows===0)!==(row.dimensions.length===0)||row.rows===0&&(row.vectorBytes!==0||row.rowsHash!==hash("")))throw new Error("namespace-selection-target");
        previous=row.namespace;rows+=row.rows;bytes+=row.vectorBytes;
    }
    if(!Number.isSafeInteger(rows)||!Number.isSafeInteger(bytes)||value.targetRows!==rows||value.targetVectorBytes!==bytes)throw new Error("namespace-selection-totals");
    return value;
}

/**
 * 默认只生成明确选中的候选；空数组有效，表示本次没有退役意图。
 * 使用数组再Set验证，不能用Set自动去重掩盖重复输入，顺序按namespace二进制排序后绑定。
 */
export function selectNamespaceRetirement(inventory: ReturnType<typeof describeNamespaceInventory>, protection: NamespaceProtection,
    policy: unknown, at: string, selected: readonly string[]): NamespaceRetirementSelection {
    const eligibility = qualifyNamespaceRetirement(inventory, protection, policy, at);
    if (!Array.isArray(selected) || selected.length > eligibility.policy.maxCandidates || selected.some(name => typeof name !== "string" || !/^[a-f0-9]{64}$/.test(name)) || new Set(selected).size !== selected.length) throw new Error("namespace-selection-invalid");
    const wanted = new Set(selected);
    for (const namespace of wanted) if (!eligibility.decisions.some(row => row.namespace === namespace && row.eligible)) throw new Error("namespace-selection-ineligible-or-missing");
    const targets = inventory.namespaces.filter(row=>wanted.has(row.namespace)).map(row=>structuredClone(row)).sort((a,b)=>a.namespace < b.namespace ? -1 : 1);
    const retained = inventory.namespaces.filter(row=>!wanted.has(row.namespace)).map(row=>[row.namespace,row.rowsHash,row.metadataHash,row.rows,row.vectorBytes]);
    const body = { version: 1 as const, kind: "namespace-retirement-selection" as const, projectId: inventory.projectId, inventoryHash: inventory.inventoryHash,
        protectionHash: protection.protectionHash, eligibilityHash: eligibility.eligibilityHash, policyHash: eligibility.policyHash, observedAt: at, targets,
        targetRows: targets.reduce((n,row)=>n+row.rows,0), targetVectorBytes: targets.reduce((n,row)=>n+row.vectorBytes,0), retainedHash: hash(JSON.stringify(retained)),
        execution: "requires-full-backup-isolation-and-independent-review" as const };
    return parseNamespaceSelection({ ...body, selectionHash: hash(JSON.stringify(body)) });
}
