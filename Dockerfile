FROM apify/actor-node:22 AS builder

COPY --chown=myuser:myuser package*.json ./
RUN npm ci --include=dev --no-audit

COPY --chown=myuser:myuser tsconfig*.json ./
COPY --chown=myuser:myuser src ./src
COPY --chown=myuser:myuser tests ./tests
RUN npm run build && npm prune --omit=dev --no-audit

FROM apify/actor-node:22

RUN rm -rf ./node_modules ./main.js
COPY --from=builder --chown=myuser:myuser /usr/src/app/node_modules ./node_modules
COPY --from=builder --chown=myuser:myuser /usr/src/app/package.json ./package.json
COPY --from=builder --chown=myuser:myuser /usr/src/app/dist ./dist

USER myuser

CMD ["node", "--max-old-space-size=192", "dist/main.js"]
