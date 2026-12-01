FROM docker:29-cli@sha256:4e60c31615e83523afbb59773b25d055c0da9edcd5f80a4c6a6eebad49de1a25 AS docker_cli

FROM node:24-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY nest-cli.json tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git postgresql-client \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN install -d -m 0755 /data /backups
COPY --from=docker_cli /usr/local/bin/docker /usr/local/bin/docker
COPY --chmod=0555 deploy/rootless-docker.sh /usr/local/bin/typstoria-rootless-docker
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 \
    BLOB_STORAGE_PATH=/data/blobs GIT_STORAGE_PATH=/data/history \
    COMPILE_WORK_PATH=/data/compile EDITOR_WORK_PATH=/data/editor
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
