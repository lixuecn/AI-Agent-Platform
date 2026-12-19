---
description: 读取目录下 docs/ 的需求和 AGENTS.md，在该目录 specs/ 下生成文档，并逐个需求开发、CR、测试直到交付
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
    I --> K["Codex 进行 CR"]
    J --> K
    K --> L["Claude 品审 CR，确认可修复项"]
    L --> M["修复"]
    M --> N["按项目类型运行自动化测试"]
    N --> O{"测试通过？"}
    O -->|否| P{"可以继续修复？"}
    P -->|是| M
    P -->|否| Q["报告阻塞，保留实际进度"]
    O -->|是| R["勾选 task.md 和 design.md"]
    R --> S["坑和注意事项写入永久记忆"]
    Q --> T{"还有剩余目录？"}
    S --> T
    T -->|是| G
    T -->|否| U["交付实现、验证结果与完成状态"]
```
