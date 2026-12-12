FROM apify/actor-node:22

COPY --chown=myuser:myuser package*.json ./
RUN npm ci --include=dev

COPY --chown=myuser:myuser tsconfig*.json ./
COPY --chown=myuser:myuser src ./src
COPY --chown=myuser:myuser tests ./tests
RUN npm run build && npm prune --omit=dev

CMD ["npm", "start"]
