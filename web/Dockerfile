# The Spoolify web app (docs/deploy.md): the built files, served by nginx, which also
# passes /api on to the server at API_URL. Build from the repo root:
#   docker build -f web/Dockerfile .

FROM node:22-bookworm-slim AS build
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web .
RUN npm run build

FROM nginx:1.28-alpine
# LOCAL_RESOLVERS makes nginx's start script fill in NGINX_LOCAL_RESOLVERS below.
ENV API_URL=http://server:4000 NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1
COPY web/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/web/dist /usr/share/nginx/html
