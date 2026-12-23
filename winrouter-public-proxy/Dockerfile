FROM node:20-alpine

WORKDIR /app

COPY package.json ./
COPY server.mjs ./server.mjs
COPY public ./public

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8767

EXPOSE 8767

USER node

CMD ["node", "server.mjs"]
