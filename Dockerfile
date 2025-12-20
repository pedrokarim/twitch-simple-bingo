# Stage 1: Build dependencies
FROM node:20-alpine AS builder

WORKDIR /app

# Installer les dépendances de build pour better-sqlite3
RUN apk add --no-cache python3 make g++

# Copier les fichiers de dépendances
COPY package*.json ./

# Installer les dépendances
RUN npm ci --only=production

# Stage 2: Production image
FROM node:20-alpine

WORKDIR /app

# Installer les dépendances runtime pour better-sqlite3 et su-exec
RUN apk add --no-cache python3 make g++ su-exec

# Copier les node_modules depuis le builder
COPY --from=builder /app/node_modules ./node_modules

# Copier le code source
COPY . .

# Créer un utilisateur non-root pour la sécurité
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001 && \
    mkdir -p /app/data && \
    chown -R nodejs:nodejs /app

# Copier et configurer le script d'entrée
COPY docker-entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Exposer le port
EXPOSE 3000

# Variables d'environnement par défaut
ENV NODE_ENV=production
ENV PORT=3000

# Utiliser le script d'entrée (s'exécute en root pour fixer les permissions)
ENTRYPOINT ["docker-entrypoint.sh"]

# Commande de démarrage
CMD ["node", "src/server.js"]
