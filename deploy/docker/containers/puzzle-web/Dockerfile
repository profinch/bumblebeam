# puzzle.bumblebeam.org: the static site plus the shared ui/ library, served by nginx, which also proxies /api/
# to puzzle-api. Built by CI from the repository root:
#   docker build -f deploy/docker/containers/puzzle-web/Dockerfile --build-arg VERSION=<v> --build-arg COMMIT=<sha> .
# pinned by digest (a tag can move): nginx:1.30-alpine as of 2026-11-26 (alpine 3.24, busybox wget for compose's
# healthcheck); bump it on purpose
# The release (web/release.js, in a Node stage: the image itself has no Node): the release in every asset URL (?v=, so
# a release never mixes cached and new files), every page's scripts and stylesheets pinned (integrity="sha384-…"),
# and /version.json with the commit and each text file's sha256, which /verify compares with GitHub's
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS release
ARG VERSION=dev
ARG COMMIT=
COPY bitcoin/puzzle/web/ /site/
COPY ui/ /site/ui/
RUN node /site/release.js /site "${VERSION}" "${COMMIT}"

FROM nginx:1.30-alpine@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3
# only the release's files (not nginx's own index.html and 50x.html, which /version.json does not list)
RUN rm -rf /usr/share/nginx/html/*
COPY --from=release /site/ /usr/share/nginx/html/
# each text file kept gzipped at level 9 beside itself, sent as is (gzip_static): 12% fewer bytes than nginx's gzip
# at level 1, and no compressing per request
RUN find /usr/share/nginx/html -type f \( -name '*.html' -o -name '*.js' -o -name '*.css' -o -name '*.svg' -o -name '*.json' -o -name '*.txt' \) -size +1k \
    -exec sh -c 'for f; do gzip -9 -c "$f" > "$f.gz" && touch -r "$f" "$f.gz"; done' sh {} +
COPY deploy/docker/containers/puzzle-web/default.conf /etc/nginx/conf.d/default.conf
COPY deploy/docker/containers/puzzle-web/puzzle-api.inc /etc/nginx/puzzle-api.inc
