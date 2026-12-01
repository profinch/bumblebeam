# puzzle.bumblebeam.org: the static site plus the shared ui/ library, served by nginx, which also proxies /api/
# to puzzle-api. Built by CI from the repository root:
#   docker build -f deploy/docker/containers/puzzle-web/Dockerfile --build-arg VERSION=<v> .
# pinned by digest (a tag can move): nginx:1.30-alpine as of 2026-11-26 (alpine 3.24, busybox wget for compose's
# healthcheck); bump it on purpose
FROM nginx:1.30-alpine@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3
ARG VERSION=dev
COPY bitcoin/puzzle/web/ /usr/share/nginx/html/
COPY ui/ /usr/share/nginx/html/ui/
# version the asset URLs, so a release never mixes cached and new files
RUN sed -i "s/?v=dev/?v=${VERSION}/g" /usr/share/nginx/html/*.html
# each text file kept gzipped at level 9 beside itself, sent as is (gzip_static): 12% fewer bytes than nginx's gzip
# at level 1, and no compressing per request
RUN find /usr/share/nginx/html -type f \( -name '*.html' -o -name '*.js' -o -name '*.css' -o -name '*.svg' -o -name '*.json' -o -name '*.txt' \) -size +1k \
    -exec sh -c 'for f; do gzip -9 -c "$f" > "$f.gz" && touch -r "$f" "$f.gz"; done' sh {} +
COPY deploy/docker/containers/puzzle-web/default.conf /etc/nginx/conf.d/default.conf
COPY deploy/docker/containers/puzzle-web/puzzle-api.inc /etc/nginx/puzzle-api.inc
