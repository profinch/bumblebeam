# puzzle.bumblebeam.org's API (/api/*): bitcoin/puzzle/api/server.js and pool.js (the coordinator), Node, no
# dependencies; reads a Bitcoin node's REST API (NODE_API, from the server's .env) and keeps its state in /data
# (state.json, pool.db, pool-secret unless POOL_SECRET is set, vault/: found keys sealed under POOL_VAULT_KEY). Built by CI from the repo root:
#   docker build -f deploy/docker/containers/puzzle-api/Dockerfile .
# pinned by digest (a tag can be moved): node:22-alpine as of 2026-11-26; bump it on purpose
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
COPY bitcoin/puzzle/api/server.js bitcoin/puzzle/api/pool.js bitcoin/puzzle/api/ranges.js bitcoin/puzzle/api/finds.js bitcoin/puzzle/api/vault.js bitcoin/puzzle/api/pages.js bitcoin/puzzle/api/limits.js bitcoin/puzzle/api/ringers.js bitcoin/puzzle/api/faults.js bitcoin/puzzle/api/report.js bitcoin/puzzle/api/slices.js bitcoin/puzzle/api/db.js bitcoin/puzzle/api/dash.js bitcoin/puzzle/api/mcp.js bitcoin/puzzle/api/msgsig.js bitcoin/puzzle/api/bprx-shadow.js bitcoin/puzzle/api/bprx-build.js bitcoin/puzzle/api/knock-notes.json /app/
# BPRX shadow mode (off unless POOL_BPRX=1): the protocol and the pool's chunk search
COPY bitcoin/puzzle/api/bprx4/ /app/bprx4/
# the browser engine's reference and address checks, the 160 puzzle addresses, the claim's split and checks, the
# benchmark's card names, and the public API's description (apicat.js: its index, OpenAPI, MCP tools), shared with
# the site
COPY bitcoin/puzzle/web/engine/secp.js bitcoin/puzzle/web/engine/puzzles.js bitcoin/puzzle/web/engine/tx.js bitcoin/puzzle/web/engine/claimkit.js bitcoin/puzzle/web/engine/seal.js bitcoin/puzzle/web/engine/gpuname.js bitcoin/puzzle/web/render.js bitcoin/puzzle/web/apicat.js /app/
# the release and commit this image was built from (the CI's build args), for /api/version
ARG VERSION=dev
ARG COMMIT=
ENV PUZZLE_VERSION=${VERSION} PUZZLE_COMMIT=${COMMIT}
USER node
WORKDIR /app
# 8095: the dash stats (DASH_PORT), only when set
EXPOSE 8080
# node:sqlite (the pool's database) still prints an experimental warning
CMD ["node", "--no-warnings", "server.js"]
