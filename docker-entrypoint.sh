#!/bin/sh
set -e

# Créer le répertoire de données s'il n'existe pas
mkdir -p /app/data

# S'assurer que l'utilisateur nodejs peut écrire dans /app/data
# Si le volume est monté depuis l'hôte, on peut avoir besoin de changer les permissions
chown -R nodejs:nodejs /app/data 2>/dev/null || true
chmod -R 755 /app/data 2>/dev/null || true

# Passer à l'utilisateur nodejs et exécuter la commande
exec su-exec nodejs "$@"
