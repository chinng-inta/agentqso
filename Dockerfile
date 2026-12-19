# workerd needs glibc: use Debian (bookworm), not alpine
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
# Copy only what the Worker needs (never the whole folder)
COPY wrangler.jsonc tsconfig.json ./
COPY src ./src
COPY migrations ./migrations
EXPOSE 8787
CMD ["sh", "-c", "npx wrangler d1 migrations apply agentqso --local --persist-to /data && npx wrangler dev --ip 0.0.0.0 --port 8787 --persist-to /data"]
