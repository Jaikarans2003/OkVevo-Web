# Cloud Run Job: Fal billing-events capture. Build context = OkVevo-Web/.
# Only the capture graph is copied (.dockerignore). Never FAL_KEY.
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src/lib src/lib
COPY src/config src/config
COPY src/types src/types
COPY scripts/fal-capture-job.ts scripts/fal-capture-job.ts
RUN npx --yes esbuild scripts/fal-capture-job.ts \
  --bundle --platform=node --format=esm \
  --outfile=dist/capture.mjs --packages=external \
  --alias:@=./src
USER node
CMD ["node", "dist/capture.mjs"]
