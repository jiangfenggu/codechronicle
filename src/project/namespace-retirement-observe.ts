/**
 * COMMIT后回执可能丢失，只读观察精确前/后集合。无回执不自动补写“成功”，也不重放DELETE。
 * 本函数不提供当前资格判断；开始执行前的来源/备份/人审必须由独立应用层证明。
 */
import { hash } from "./paths";
import { parseNamespaceSelection } from "./namespace-retirement-selection";
import { assertNativeNamespaceInventory } from "./namespace-inventory-execution";
import type { ProjectConfig } from "./types";
import type { describeNamespaceInventory } from "./vector-namespace-inventory";

export function observeNamespaceRetirement(cfg:ProjectConfig,current:ReturnType<typeof describeNamespaceInventory>,selectionRaw:unknown) {
    assertNativeNamespaceInventory(current,cfg);const selection=parseNamespaceSelection(selectionRaw);
    if(selection.projectId!==current.projectId)throw new Error("namespace-retirement-observation-project");
    if(current.inventoryHash===selection.inventoryHash)return{state:"not-retired" as const,selectionHash:selection.selectionHash,inventoryHash:current.inventoryHash,execution:"readonly-no-replay" as const};
    const targets=new Set(selection.targets.map(row=>row.namespace)),present=current.namespaces.filter(row=>targets.has(row.namespace));
    const retained=current.namespaces.filter(row=>!targets.has(row.namespace)),retainedHash=hash(JSON.stringify(retained.map(row=>[row.namespace,row.rowsHash,row.metadataHash,row.rows,row.vectorBytes])));
    // 名字重新出现时，无论是否看似同内容，都不覆盖新世代。非目标改变也不能把隔离包当回滚许可。
    if(!present.length&&retainedHash===selection.retainedHash)return{state:"retired-observed-without-receipt" as const,selectionHash:selection.selectionHash,inventoryHash:current.inventoryHash,execution:"readonly-no-replay" as const};
    return{state:"conflict-or-unproven" as const,selectionHash:selection.selectionHash,inventoryHash:current.inventoryHash,presentTargetCount:present.length,retainedUnchanged:retainedHash===selection.retainedHash,execution:"readonly-no-replay" as const};
}
