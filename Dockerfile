FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends stockfish && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install

COPY tsconfig.json ./
COPY src ./src

RUN npm run build

ENV NODE_ENV=production
ENV PORT=3001
ENV STOCKFISH_PATH=/usr/games/stockfish

EXPOSE 3001
CMD ["npm", "start"]
