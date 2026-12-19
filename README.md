# AI-Agent-Platform

Agent Studio：创建、发布和复用 AI Agent，提交任务后由平台异步调度执行。需求见 [docs/](docs/AI-Agent-Platform-PRD.md)，分目录规格见 [specs/](specs/)。

## 本地开发

```bash
cp .env.example .env   # 按本机 PostgreSQL / Redis 修改
pnpm install
pnpm db:migrate && pnpm db:seed
pnpm dev               # web http://localhost:5173，api http://localhost:3000
```

测试：`pnpm test`（单元与集成）、`pnpm test:e2e`（浏览器端到端）。
