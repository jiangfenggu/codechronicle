import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Git } from "../git";
import { run } from "../exec";

export interface BenchmarkCase {
  id: string;
  kind: "defect" | "control";
  rule: "CONTRACT" | "DISTRIBUTED";
  scope: string;
  query: string;
  requiredEvidence: string[];
  matchEvidence: string[];
  expected: { accepted: boolean; debitCount: number };
  actual: { accepted: boolean; debitCount: number };
  base: Record<string, string>;
}

const variants = ["response-change", "retry-without-key", "paired-response-change", "retry-with-key"] as const;

function client(field: string, key: boolean): string {
  return `export async function placeOrder(order, send) {
  const request = { orderId: order.id, amountCents: order.amountCents,
    headers: ${key ? '{ "Idempotency-Key": order.id }' : '{}'} };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await send(request);
      return response.${field} === "approved";
    } catch (error) {
      if (attempt === 1) throw error;
    }
  }
}
`;
}

function api(field: string): string {
  return `const requests = new Map();
let debitCount = 0;
export async function charge(request) {
  const key = request.headers?.["Idempotency-Key"];
  if (key && requests.has(key)) return requests.get(key);
  debitCount++;
  const response = { ${field}: "approved", transactionId: "tx-" + debitCount };
  if (key) requests.set(key, response);
  return response;
}
export function stats() { return { debitCount }; }
`;
}

function contract(field: string): string {
  return `# Payment contract

The orders service sends amountCents as integer minor currency units.
The payment response contains ${field} with value approved on success.
Consumers must read that field before accepting an order.
Use the same Idempotency-Key header (order ID) for retries of one payment.
If a response is lost after the debit, retrying without that key may debit again.
The key lookup and request store are in-memory in this sample and not production storage.
`;
}

async function commit(git: Git, root: string): Promise<string> {
  await git.raw(root, ["add", "--all", "--", "."]);
  await git.raw(root, ["-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "Update payment handling"]);
  return (await git.raw(root, ["rev-parse", "HEAD"])).trim();
}

/** Only built-in synthetic modules are executed; no user repository code is run. */
async function reproduce(root: string, lostResponse: boolean): Promise<BenchmarkCase["actual"]> {
  const program = `import { placeOrder } from ${JSON.stringify(pathToFileURL(path.join(root, "orders", "client.mjs")).href)};
import { charge, stats } from ${JSON.stringify(pathToFileURL(path.join(root, "payments", "api.mjs")).href)};
let first = true;
const send = async (request) => {
  const response = await charge(request);
  if (${lostResponse} && first) { first = false; throw new Error("Synthetic lost response"); }
  return response;
};
const accepted = await placeOrder({ id: "example-order", amountCents: 100 }, send);
process.stdout.write(JSON.stringify({ accepted, ...stats() }));`;
  const result = await run(process.execPath, ["--input-type=module"], { stdin: program, timeoutMs: 10000, maxBuffer: 10000 });
  if (result.code !== 0 || result.timedOut) throw new Error("合成样例行为复现失败");
  const actual: unknown = JSON.parse(result.stdout);
  if (!actual || typeof actual !== "object" || typeof (actual as BenchmarkCase["actual"]).accepted !== "boolean" ||
    !Number.isInteger((actual as BenchmarkCase["actual"]).debitCount)) throw new Error("合成样例行为输出无效");
  return actual as BenchmarkCase["actual"];
}

export async function createBenchmarkFixture(root: string, variant: number, gitExe = "git"): Promise<BenchmarkCase> {
  const id = variants[variant]; if (!id) throw new Error("未知评估样例");
  const git = new Git(gitExe, 30000);
  const write = (rel: string, text: string) => fs.writeFileSync(path.join(root, rel), text);
  for (const repo of ["orders", "payments"]) {
    const dir = path.join(root, repo); fs.mkdirSync(dir, { recursive: true });
    await git.raw(dir, ["-c", "init.templateDir=", "init", "--quiet"]);
    await git.raw(dir, ["config", "user.name", "Benchmark"]);
    await git.raw(dir, ["config", "user.email", "benchmark@example.invalid"]);
    await git.raw(dir, ["config", "core.hooksPath", path.join(dir, ".git", "no-hooks")]);
    await git.raw(dir, ["config", "core.autocrlf", "false"]);
    await git.raw(dir, ["config", "core.attributesFile", path.join(dir, ".git", "no-attributes")]);
  }
  write("orders/client.mjs", client("status", true)); write("payments/api.mjs", api("status"));
  write("payments/contract.md", contract("status"));
  // Similar business vocabulary without implementation evidence tests context competition.
  write("orders/catalog.mjs", 'export const paymentLabels = ["approved", "pending"];\n');
  write("payments/health.mjs", 'export function health() { return { status: "ok" }; }\n');
  for (const repo of ["orders", "payments"]) for (let module = 0; module < 12; module++) {
    const text = Array.from({ length: 45 }, (_, n) =>
      `export function inventoryRecord${module}_${n}(item) { return { sku: item.sku, count: item.count ?? 0, label: "catalog-${module}-${n}" }; }`).join("\n");
    write(`${repo}/inventory-${module}.mjs`, text + "\n");
  }
  const base: Record<string, string> = {};
  for (const repo of ["orders", "payments"]) base[repo] = await commit(git, path.join(root, repo));
  const changedResponse = variant === 0 || variant === 2;
  const field = changedResponse ? "state" : "status";
  write("payments/api.mjs", api(field));
  write("orders/client.mjs", client(variant === 2 ? "state" : "status", variant !== 1));
  write("payments/contract.md", contract(variant === 2 ? "state" : "status"));
  for (const repo of ["orders", "payments"]) await commit(git, path.join(root, repo));
  const actual = await reproduce(root, variant === 1 || variant === 3);
  const expected = { accepted: true, debitCount: 1 };
  return { id, kind: variant < 2 ? "defect" : "control", rule: variant === 0 || variant === 2 ? "CONTRACT" : "DISTRIBUTED",
    scope: changedResponse ? "payments/api.mjs" : "orders/client.mjs",
    query: "Check payment response contract compatibility and retry idempotency across orders and payments. 核对订单支付接口契约、响应字段与重试幂等。",
    requiredEvidence: ["F:orders/client.mjs", "F:payments/api.mjs", "F:payments/contract.md"],
    matchEvidence: ["F:orders/client.mjs", "F:payments/api.mjs"], expected, actual, base };
}

export const BENCHMARK_CASES = variants.length;
