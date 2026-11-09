/** 报告导出安全边界：格式错误不得选择全库，业务正文不能逃逸Markdown代码围栏。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { workflowSelection, workflowMarkdown, type WorkflowReport } from "./workflow-report";
test("闭环报告选择限制不重复的明确ID与总上限，全文选项不接受真值字符串", () => {
    assert.throws(() => workflowSelection({}));
    assert.throws(() => workflowSelection({ operationIds: "a".repeat(32), includeBodies: "1" }));
    assert.throws(() => workflowSelection({ runIds: "../elsewhere" }));
    const ids = Array.from({ length: 17 }, (_, i) => i.toString(16).padStart(32, "0"));
    assert.throws(() => workflowSelection({ runIds: ids.slice(0, 16).join(","), bundleIds: ids[16]! }));
    assert.equal(workflowSelection({ runIds: ids.slice(0, 2).join(",") }).includeBodies, false);
});
test("Markdown全文中长反引号与HTML保持原文，不能关闭围栏注入活动内容", () => {
    const malicious = "```\n<img src=x onerror=alert(1)>\n[click](javascript:alert(1))\n``````";
    const report = { projectId: "project<unsafe>", reportHash: "a".repeat(64), triggers: [], generations: [], candidates: [], imports: [], fullText: malicious } as unknown as WorkflowReport;
    const output = workflowMarkdown(report);
    assert.ok(output.includes("project&lt;unsafe&gt;"));
    const fenced = output.match(/\n(`{7,})json\n([\s\S]*?)\n\1\n/); assert.ok(fenced);
    assert.equal(JSON.parse(fenced[2]!).fullText, malicious); assert.ok(output.includes("结论：未测"));
});
