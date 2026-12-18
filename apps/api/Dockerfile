FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/

RUN npm ci --workspace=@syncboard/shared --workspace=@syncboard/api

COPY packages/shared packages/shared
COPY apps/api apps/api

RUN npm --workspace=@syncboard/shared run build && npm --workspace=@syncboard/api run build

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

RUN addgroup -S syncboard && adduser -S syncboard -G syncboard

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json packages/shared/
COPY --from=builder /app/packages/shared/dist packages/shared/dist
COPY --from=builder /app/apps/api/package.json apps/api/
COPY --from=builder /app/apps/api/dist apps/api/dist
COPY --from=builder /app/apps/api/src/db/schema.sql apps/api/dist/db/schema.sql

USER syncboard
EXPOSE 4000
CMD ["node", "apps/api/dist/index.js"]
