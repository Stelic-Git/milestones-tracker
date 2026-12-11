# Stelic Milestone Center as a container, for Dokploy behind the Stelic Hub gate (see docker-compose.hub.yml).
# The base image comes from the public ECR mirror of Docker Hub's official images, as the Hub's do: the VPS hit
# Docker Hub's pull rate limit before.
FROM public.ecr.aws/docker/library/node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
# Only what the server needs: the API (server/), the page (public/), the entry point, and the admin scripts and SQL.
# Files stay owned by root, so the app cannot change its own code.
COPY serve.mjs ./
COPY server/ ./server/
COPY public/ ./public/
COPY scripts/ ./scripts/
COPY sql/ ./sql/
# serve.mjs listens on HOST:PORT; in a container it must listen on every interface.
ENV NODE_ENV=production HOST=0.0.0.0 PORT=5180
USER node
EXPOSE 5180
CMD ["node", "serve.mjs"]
