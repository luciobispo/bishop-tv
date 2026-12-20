# BishopTV em container: o Electron roda num display virtual (Xvfb) e a tela
# é servida no navegador via noVNC. Veja docker-compose.yml.
FROM node:24-trixie-slim

ENV DEBIAN_FRONTEND=noninteractive

# Bibliotecas de runtime do Electron/Chromium + display virtual + VNC web.
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
      libgtk-3-0t64 libnss3 libasound2t64 libpulse0 libgbm1 libdrm2 libxss1 libxtst6 \
      libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2 libcups2t64 libatk-bridge2.0-0t64 \
      xvfb x11vnc openbox novnc websockify \
      fonts-dejavu-core fonts-noto-color-emoji ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
# O Electron é devDependency, então não dá para usar --omit=dev. Desde a versão
# 42 ele não baixa o binário no npm ci: sem o install-electron, baixaria ao abrir,
# já como usuário "node", que não pode gravar em /app.
RUN npm ci && npx install-electron && npm cache clean --force

# O app não usa npm nem yarn para rodar, e as dependências deles têm falhas
# conhecidas que só são corrigidas quando a imagem base é atualizada.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
      /usr/local/lib/node_modules/corepack /usr/local/bin/corepack \
      /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg

COPY . .

COPY docker/entrypoint.sh /usr/local/bin/bishoptv-entrypoint
# Protege contra CRLF caso o arquivo tenha passado por um checkout no Windows.
RUN sed -i 's/\r$//' /usr/local/bin/bishoptv-entrypoint \
    && chmod +x /usr/local/bin/bishoptv-entrypoint \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix \
    && mkdir -p /home/node/.config/BishopTV /home/node/listas \
    && chown -R node:node /home/node

USER node

ENV SCREEN_RESOLUTION=1440x900 \
    NOVNC_PORT=6080

EXPOSE 6080

ENTRYPOINT ["bishoptv-entrypoint"]
