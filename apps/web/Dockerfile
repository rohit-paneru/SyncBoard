FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/web/package.json apps/web/

RUN npm ci --workspace=@syncboard/shared --workspace=@syncboard/web

COPY packages/shared packages/shared
COPY apps/web apps/web

RUN npm --workspace=@syncboard/shared run build && npm --workspace=@syncboard/web run build

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared packages/shared
COPY --from=builder /app/apps/web/.next apps/web/.next
COPY --from=builder /app/apps/web/package.json apps/web/package.json

EXPOSE 3000
CMD ["npm", "--workspace=@syncboard/web", "run", "start"]
