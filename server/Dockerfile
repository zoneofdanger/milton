# Build from repository root. Release must select/pin both base images by digest.
FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS build
WORKDIR /repo
COPY package.json bun.lock ./
COPY server/package.json server/package.json
COPY packages/theme/package.json packages/theme/package.json
COPY packages/forwarded-client/package.json packages/forwarded-client/package.json
COPY packages/runtime/package.json packages/runtime/package.json
COPY packages/voice/package.json packages/voice/package.json
COPY apps/site/package.json apps/site/package.json
COPY apps/auth/package.json apps/auth/package.json
RUN bun install --frozen-lockfile --filter @milton/server
COPY server/src server/src
COPY server/scripts/build.ts server/scripts/build.ts
COPY server/scripts/e2e.ts server/scripts/e2e.ts
COPY server/scripts/e2e-http.ts server/scripts/e2e-http.ts
COPY server/scripts/finish.ts server/scripts/finish.ts
COPY apps/auth/src/recipient.ts apps/auth/src/recipient.ts
COPY server/vite.config.ts server/vite.config.ts
COPY server/tsconfig.json server/tsconfig.json
COPY packages/theme packages/theme
COPY packages/forwarded-client packages/forwarded-client
COPY packages/runtime packages/runtime
COPY packages/voice packages/voice
RUN bun run --cwd server build

FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
ENV NODE_ENV=production
WORKDIR /repo
COPY server/package.json ./server/package.json
COPY --from=build /repo/server/dist/cloud-run.js ./server/dist/cloud-run.js
COPY --from=build /repo/server/dist/e2e.js ./server/dist/e2e.js
COPY --from=build /repo/server/dist/finish.js ./server/dist/finish.js
COPY --from=build /repo/server/dist/voice-api.js ./server/dist/voice-api.js
COPY --from=build /repo/server/dist/voice-worker.js ./server/dist/voice-worker.js
COPY --from=build /repo/server/public ./server/public
USER node
EXPOSE 8080
CMD ["node", "server/dist/cloud-run.js"]
