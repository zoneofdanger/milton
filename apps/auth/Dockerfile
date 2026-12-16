# Build from repository root. Release must select/pin both base images by digest.
FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS build
WORKDIR /src
COPY package.json bun.lock tsconfig.base.json ./
COPY apps/site/package.json apps/site/package.json
COPY packages/theme packages/theme
COPY packages/forwarded-client packages/forwarded-client
COPY packages/runtime packages/runtime
COPY packages/voice/package.json packages/voice/package.json
COPY server/package.json server/package.json
COPY apps/auth apps/auth
RUN bun --no-env-file install --frozen-lockfile && bun --no-env-file run --cwd apps/auth build
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS runtime
ENV NODE_ENV=production
WORKDIR /app
# Only what production runs: the service and the two jobs, and the public assets.
# The build also writes app.js for the integration fixtures; it stays out.
COPY --from=build --chown=node:node /src/apps/auth/dist/cloud-run.js /src/apps/auth/dist/deliver.js /src/apps/auth/dist/maintain.js ./
COPY --from=build --chown=node:node /src/apps/auth/dist/public ./public
USER node
EXPOSE 8080
CMD ["node", "cloud-run.js"]
