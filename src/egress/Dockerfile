FROM node:22.22.3-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src/egress/ ./src/egress/
USER node
EXPOSE 8080
CMD ["node", "--experimental-strip-types", "src/egress/server.ts"]
