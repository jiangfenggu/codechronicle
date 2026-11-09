# 用这个项目学习 TypeScript 与 Agent 开发

先掌握数据如何流动，再读具体语法。项目里有大量中文核心注释和 Java 对照，
建议从下面这条路径开始，每次读一个模块和它对应的行为测试。

## 第一条完整路径：源码如何成为引用

1. [types.ts](../../src/project/types.ts)：看 `SourceFile`、`ProjectIndex`，理解interface是编译期描述。
2. [config.ts](../../src/project/config.ts)：看`unknown`如何经字段和范围检查变成合法配置。
3. [scan.ts](../../src/project/scan.ts)：看文件排除、内容摘要、增量复用与遗漏报告。
4. [chunks.ts](../../src/project/chunks.ts)：看如何保留整行切块，再做BM25排序。
5. [context.ts](../../src/project/context.ts)：看预算如何决定实际进入正文的片段和引用。
6. [rag.ts](../../src/project/rag.ts)：看词法、图和可选向量怎样组合；排序不代表审核。

练习：在临时项目新增一段代码，索引两次，比较hash、复用数与引用行号。
不要拿你唯一一份真实项目做破坏性实验。

## TypeScript 与 Java 对照

| TypeScript | Java 类比 | 实际区别 |
| --- | --- | --- |
| `interface` / `type` | DTO / 接口声明 | 编译后消失，不会验证JSON |
| `unknown` | 需要校验的`Object` | 必须先缩小类型才能使用字段 |
| `as SomeType` | 类型转换的书写意图 | 不生成运行时转换或检查 |
| `Promise<T>`、`async/await` | `CompletableFuture<T>` | `await`暂停当前异步流程，不代表阻塞整个进程 |
| `Map` / `Set` | `Map` / `Set` | 用于索引和去重；去重不应掩盖非法重复输入 |
| `readonly` | 只读接口视图 | 不能冻结磁盘或证明外部对象可信 |
| 联合类型 | 有限状态集合 | 配合可辨识字段检查不同分支，运行时仍需校验 |
| `AbortSignal` | 取消令牌 | 取消不证明请求没有执行或事务没有提交 |

## 第二条路径：Agent为什么不能自己批准自己

阅读[domain.ts](../../src/project/domain.ts)、
[memory-eligibility.ts](../../src/project/memory-eligibility.ts)与
[memory-retrieval.ts](../../src/project/memory-retrieval.ts)。

模型提出知识候选，审核写入明确修订。进入上下文前还要检查当前修订、来源、关系和场景。
embedding只能改变合格集合内的排序，不能让一个被驳回或来源过期的条目重新获得资格。

练习：在临时夹具中让同一候选经历接受、来源变化、重新审核，观察它什么时候进入上下文。
从测试接口建立真实记录，不手写`accepted: true`冒充原生审核。

## 第三条路径：工具输出是不可信输入

阅读[semantic-process.ts](../../src/project/semantic-process.ts)和
[semantic-validation.ts](../../src/project/semantic-validation.ts)。
父进程限制请求、超时和输出容量；助手返回后仍独立验证身份、来源范围、作用域和双边锚点。
即使助手由自己编写，它也可能因为解析器边界给出错误结果。

Java record真实反例在[semantic.test.ts](../../src/project/semantic.test.ts)：
JDK补出的紧凑构造器参数，位置可能还在record头部。修复助手的归属选择，
比删除来源包含校验更能保持系统边界。

## 第四条路径：网页如何只读且一致

阅读[query-snapshot.ts](../../src/project/query-snapshot.ts)、
[storage-web-operation.ts](../../src/project/storage-web-operation.ts)和
[graph-page.tsx](../../web/src/graph-page.tsx)。

`useState`保存界面状态；`useRef`保存不会自动触发渲染的值；`useEffect`负责生命周期与清理。
查询条件变化时取消旧请求，快照变化时清除旧路径，防止上次结果覆盖本次选择。
读取观察接口累计实际字节并绑定目录集合，不能替换原生数据或提供一个“已验证”的布尔值。

## 第五条路径：失败恢复是产品功能

阅读[namespace-maintenance-service.ts](../../src/project/namespace-maintenance-service.ts)
及其[测试](../../src/project/namespace-retirement.test.ts)。
意图先保存，执行后再保存回执。提交后丢响应时，重复调用先查记录，不自动再发DELETE。
数据库事务与文件日志不是同一事务，因此“调用失败”和“没有变化”必须分开表达。

再读[source-object-roles.ts](../../src/project/source-object-roles.ts)：源码文本里的路径示例，
不能直接当作输出目录引用；但同一文本若也是人工说明，引用保护仍需保留。
这是Agent开发里很常见的边界：数据里的文字不等于可执行指令或权限。

## 怎样把它讲成一个可信的项目经历

先做一次演示：索引一个脱敏小仓库、沿图查看双边源码、展示一个过期来源或恢复失败反例。
再讲你能解释清楚的取舍：为什么审核与检索分离、为什么保存未知结果、为什么只读查询不补建。

简历可以写具体实现，例如“实现基于完整源码摘要的证据链、版本化人工审核账本和可恢复写操作”。
测试数字注明环境与范围；不要把10个工程定位案例写成“通用问答准确率100%”。
如果使用了AI辅助开发，清楚说明自己的需求判断、代码理解、问题定位和验证工作，比隐藏过程更有说服力。
