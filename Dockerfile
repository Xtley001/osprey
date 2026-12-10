FROM node:26-bookworm-slim
WORKDIR /opt/osprey
COPY package*.json ./
COPY apps/web/package.json apps/web/
COPY packages/engine/package.json packages/engine/
COPY packages/server/package.json packages/server/
COPY packages/sdk/package.json packages/sdk/
COPY packages/server/bin packages/server/bin
RUN npm ci
COPY packages packages
COPY apps/web apps/web
RUN npm run build && mkdir /data && chown node:node /data
USER node
ENV HOST=0.0.0.0 OSPREY_STATE=/data/paper.sqlite
VOLUME /data
EXPOSE 8787
ENTRYPOINT ["node", "packages/server/bin/osprey.mjs"]
CMD ["run"]
