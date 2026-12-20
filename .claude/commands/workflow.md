---
description: 读取需求并生成 specs，Claude 负责开发和修复，Codex 负责代码审查、独立测试和回归验收
argument-hint: <项目目录> [补充说明]
---

输入：

$ARGUMENTS

第一个参数为目标目录，其余为补充说明。读取目标目录 `docs/` 中的需求和 `AGENTS.md` 中的技术背景，按独立功能在 `specs/` 下建目录，每个目录生成且仅生成 `requirements.md`、`design.md`、`task.md`，然后逐个目录开发直到交付。使用中文。

```mermaid
flowchart TD
    A["输入项目目录"] --> B["读取 docs/ 需求"]
    B --> C["读取 AGENTS.md，核对代码"]
    C --> D["按功能拆分目录"]
    D --> E["生成三份文档"]
    E --> F["检查文档"]
    F --> G["进入 specs/，取下一个需求目录"]
    G --> H{"有可并行的任务？"}
    H -->|是| I["开启 agents 群组并行开发，相互校验"]
    H -->|否| J["Claude 按依赖顺序开发"]
    I --> K["Codex 审查代码并运行测试"]
    J --> K
    K -->|有问题| L["Claude 核实问题，不修复项在 task.md 写明理由"]
    L --> V["Claude 修复"]
    V -->|回归验证，最多两轮| K
    K -->|通过| R["勾选 task.md 和 design.md"]
    K -->|无法验证或两轮回归仍未通过| Q["记录阻塞，保留未完成状态"]
    R --> S["坑和注意事项写入永久记忆"]
    Q --> T{"还有剩余目录？"}
    S --> T
    T -->|是| G
    T -->|否| U["交付实现、验证结果与完成状态"]
```
