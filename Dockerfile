# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY ui ./ui
RUN npm run build && npm prune --omit=dev \
	# The CPU build of onnxruntime is all openWakeWord needs; drop the GPU providers (~500 MB).
	&& rm -f node_modules/onnxruntime-node/bin/napi-v*/linux/*/libonnxruntime_providers_cuda.so \
	         node_modules/onnxruntime-node/bin/napi-v*/linux/*/libonnxruntime_providers_tensorrt.so

FROM node:22-bookworm-slim
RUN apt-get update \
	&& apt-get install -y --no-install-recommends alsa-utils mpg123 ca-certificates \
	&& rm -rf /var/lib/apt/lists/* \
	&& npm install -g @anthropic-ai/claude-code \
	&& npm cache clean --force
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json config.example.yaml ./
COPY claude-workspace ./claude-workspace
# Claude Code keeps its sessions under $HOME/.claude; log in with CLAUDE_CODE_OAUTH_TOKEN in config/.env.
ENV NODE_ENV=production CASA_CONFIG=/config/config.yaml HOME=/data
VOLUME ["/config", "/data"]
ENTRYPOINT ["node", "/app/dist/cli.js"]
CMD ["voice"]
