# CodeChronicle

**让代码理解有据可查，让项目记忆经过审核。**

[English](README.md) · [使用指南](docs/public/getting-started.md) · [架构与代码地图](docs/public/architecture.md) · [验证记录](docs/public/validation.md) · [MIT 许可](LICENSE)

CodeChronicle 把源码和 Git 历史组织成可追溯的本地知识库与图工作台。
你可以沿关系查看双边源码，让知识经过审核后进入长期记忆，也可以先审查 AI 提案再应用代码改动。

索引和图浏览无需大模型。问答、知识提取、代码提案使用你显式配置的模型；embedding 单独可选。

![图工作台：语言筛选、可能分派关系与双边源码依据](docs/public/images/graph-explorer.png)

*真实界面截图，内容来自合成 Python 样例。当前界面与 npm 包沿用早期名称 `gitpull`。*

## 它解决哪些问题

| 场景 | 已实现能力 |
| --- | --- |
| 接手陌生代码库 | 增量源码／Git 索引、BM25 检索、文件与完整提交证据、明确的覆盖缺口 |
| 追踪代码关系 | JS/TS 静态图；Java、Python、Go 有限深度解析；语言、边等级、方向与跳数筛选 |
| 理解跨服务边界 | OpenAPI/Proto 声明、受支持的 Spring Web/OpenFeign 与 Spring Kafka 静态关联、快照与差异 |
| 积累可复用知识 | 知识／经验修订账本、人工审核、来源与场景资格、术语及演进记录 |
| 生成可审查改动 | 独立提案工作区、patch、验证结果与依据，不自动合并 |
| 维护本地知识库 | 鉴权工作台、任务回执与取消、一致备份恢复、独立审核的缓存维护 |
| 验证检索行为 | 封存资料、只读原生绑定、独立计分、词法／向量冷／热／重建对照和真实请求预算 |

## 五分钟开始：无需模型

准备 **Node.js 22.13+** 和 **Git**。当前完整验收环境为 Windows x64，
其他操作系统尚未获得同等端到端验收结论。

```bash
git clone https://github.com/jiangfenggu/codechronicle.git
cd codechronicle
npm ci
npm run build

# 替换为你的项目；输出目录必须与源码目录互不包含。
node dist/project/cli.js index --root ../my-project --output ../my-project-knowledge
node dist/project/cli.js language-inspect --root ../my-project --output ../my-project-knowledge
node dist/project/cli.js graph --root ../my-project --output ../my-project-knowledge
```

输出包含索引、源码快照、Git 证据和图产物。这些命令不运行目标项目的业务代码。
首次图使用 JS/TS 提供器；Java/Python/Go 深度解析需准备固定助手并显式开启配置。

现在只需一份[统一配置模板](project.config.example.json)。复制为 `project.config.json`，
修改顶部源码和输出目录即可默认离线使用；打开只读工作台时，索引和启动都选择 `--profile web`，
并设置本机访问令牌。高级功能统一放在文件内的 `profiles`，见[配置选择说明](docs/public/configuration.md)。
[使用指南](docs/public/getting-started.md)包含 PowerShell／Shell 命令、模型接入和备份恢复步骤。

## 核心工程取舍

- **证据有版本。** 文件引用绑定完整摘要与行号，Git 引用使用完整提交 ID。资料过期时保留缺口。
- **检索不能代替审核。** 向量排序只对合格条目生效，模型输出先成为候选，人工批准是独立操作。
- **关系图有可信等级。** 语法引用、静态绑定和可能分派分别展示；未知目标不猜成确定调用。
- **超时不等于回滚。** 写操作记录意图与回执，结果未知时先观察，不能自动重放请求。
- **查看不触发执行。** 工作台 GET 不偷偷建库、调用模型、打开 SQLite 做维护或运行业务命令。

[架构文档](docs/public/architecture.md)逐项说明检索、资格门禁、工具结果校验、
快照一致性和恢复记录，并链接到实际代码，方便从系统设计追到实现。

## 验证过什么

2026 年 11 月的实现验收：**1392 项测试，1391 通过、0 失败、1 项 Windows 文件符号链接权限跳过**；
另有 124 项联合专项和 24 组浏览器流程通过。这是本机验收记录，不冒充 GitHub CI 或跨平台通过。

两个真实工作区分别索引 **611／633 份文本**，验证了索引、引用、工作台和备份恢复。
10 个预先确定的工程定位问题：前十候选命中 10/10，默认上下文命中 9/10，
实际候选显式补读后命中 10/10；362 段引用逐段核对原文、行号与摘要。

这些问题包含实际定位时会用到的符号名，参照由开发者阅读代码后固定，
**不是独立人工基准，也不是通用业务问答准确率**。真实生成模型与 embedding 效果仍未测。
公开仓库只保留脱敏汇总，真实项目正文、本机路径、密钥和原始运行资料不提交。
详见[验收边界与复现方式](docs/public/validation.md)。

## 当前边界

定位是**单操作者、本机可信项目工具**。团队权限、永久清除、在线数据库维护和完整外部依赖语义尚未完成。
静态解析不等于操作系统沙箱。接入模型后，选定材料可能发送给配置的服务；本地索引无需外部服务。

| 能力 | 支持边界 |
| --- | --- |
| Git／文本证据 | 语言无关，未知语言也进入通用路径 |
| JS/TS | 已索引文件内的静态关系；动态行为和运行时关系仍有缺口 |
| Java／Python／Go | 显式固定助手、有限语义与来源校验，依赖和平台缺口逐项报告 |
| 契约 | 支持的声明／框架子集，不证明完整兼容或真实消息运行效果 |
| AI 问答与提案 | 需你的模型、允许发送的资料范围与真实验证命令 |
| 备份 | 备份本工具的知识／输出状态，源仓库需另行备份 |

## 阅读源码与参与贡献

主要技术：**TypeScript、React、SQLite、TypeScript Compiler API、JDK Compiler Trees、Python AST、Go parser/types**。
核心代码含中文注释，并用 Java 概念解释 TypeScript、异步调用和 Agent 工具边界。

- [使用指南](docs/public/getting-started.md)：CLI、Web、模型、语言工具和维护。
- [架构与代码地图](docs/public/architecture.md)：关键设计与实现入口。
- [TypeScript 与 Agent 学习路线](docs/public/learning.zh-CN.md)：从真实模块和失败反例入门。
- [贡献指南](CONTRIBUTING.md)：环境、专项测试与全量回归前提。
- [安全说明](SECURITY.md)：资料边界和问题反馈方式。

欢迎提交最小可复现的解析缺口、脱敏回归样例、文档改进和平台验证结果。
问题反馈尽量包含工具版本、期望行为、实际覆盖报告和最小源码，方便复现。

如果这个项目帮助你理解代码库或设计更可审查的 Agent 工作流，欢迎点 Star，让更多开发者发现它。

## 许可

[MIT](LICENSE)。第三方依赖保留各自许可，见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
