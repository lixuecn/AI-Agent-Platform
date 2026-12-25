FROM node:22-bookworm-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS build
RUN npm install -g pnpm@10.12.1
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build

FROM build AS migrate
USER node
CMD ["sh","-ec","pnpm db:deploy && pnpm db:seed && node packages/database/scripts/grant-runtime.mjs"]

FROM build AS api-package
RUN pnpm --filter @agent-studio/api deploy --legacy --prod /release
FROM build AS worker-package
RUN pnpm --filter @agent-studio/worker deploy --legacy --prod /release

FROM base AS runtime
ENV NODE_ENV=production
RUN mkdir /data && chown node:node /data
USER node
CMD ["node","dist/main.js"]

FROM runtime AS api
COPY --from=api-package /release/node_modules ./node_modules
COPY --from=build /app/apps/api/package.json ./
COPY --from=build /app/apps/api/dist ./dist

FROM runtime AS worker
COPY --from=worker-package /release/node_modules ./node_modules
COPY --from=build /app/apps/worker/package.json ./
COPY --from=build /app/apps/worker/dist ./dist

FROM nginx:1.28-alpine AS web
COPY infra/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
