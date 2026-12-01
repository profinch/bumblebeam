# Shared by every API location of default.conf (`include /etc/nginx/puzzle-api.inc;`; the Dockerfile copies it there,
# not under conf.d, which nginx reads on its own): puzzle-api resolved per request (nginx starts while it is down), and
# an add_header of the location's own, so the server's headers (Cache-Control among them) aren't added to API answers.
add_header X-Robots-Tag "noindex" always;
resolver 127.0.0.11 valid=30s;
set $api puzzle-api:8080;
proxy_pass http://$api;
