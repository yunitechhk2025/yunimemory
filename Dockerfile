FROM node:22.23-alpine

ENV NODE_ENV=production
WORKDIR /app

# WhatsApp voice notes are ogg. Gemini's OpenAI-compatible audio API accepts wav and mp3.
RUN apk add --no-cache ffmpeg

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY db ./db
COPY prompts ./prompts

# Created here so the named volumes mounted on them inherit node's ownership.
# linked-auth is the companion session; media holds voice notes and PDFs.
RUN mkdir -p /app/data/media /app/data/linked-auth && chown -R node:node /app/data
USER node

ENV PORT=3000 MEDIA_DIR=/app/data/media LINKED_AUTH_DIR=/app/data/linked-auth
EXPOSE 3000
CMD ["node", "src/server.ts"]
