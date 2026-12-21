# The full address on purpose: a short name lets the host's registry settings
# decide where the image comes from. (nginxinc/nginx-unprivileged, the address
# this used before, was retired in October 2026 and gets no more updates.)
FROM docker.io/nginx/nginx-unprivileged:alpine-slim

# URL path segment the site is served under (config.webswr SUBPATH, passed as
# a build arg by docker-compose). "." serves at the domain root instead --
# nginx simply serves whatever directory layout lands under html/.
ARG SUBPATH=webswr

COPY css/*.css /usr/share/nginx/html/${SUBPATH}/css/
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html /usr/share/nginx/html/${SUBPATH}/index.html
COPY js/*.js /usr/share/nginx/html/${SUBPATH}/js/
