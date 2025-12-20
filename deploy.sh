#!/bin/bash

# Script de déploiement pour Twitch Simple Bingo (Version 1.0.0)
# Usage: ./deploy.sh [start|stop|restart|logs|status|build|update]

COMPOSE_FILE="docker-compose.yml"
SERVICE_NAME="twitch-bingo"

# Couleurs pour les messages
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color

# Fonction d'aide
show_help() {
    echo "Usage: $0 [commande]"
    echo ""
    echo "Commandes disponibles:"
    echo "  start     - Démarrer les conteneurs"
    echo "  stop      - Arrêter les conteneurs"
    echo "  restart   - Redémarrer les conteneurs"
    echo "  logs      - Afficher les logs (suivi)"
    echo "  status    - Afficher le statut des conteneurs"
    echo "  build     - Construire les images"
    echo "  update    - Mettre à jour et redémarrer"
    echo "  shell     - Ouvrir un shell dans le conteneur"
    echo "  help      - Afficher cette aide"
}

# Détecter la commande docker compose disponible
detect_docker_compose() {
    if command -v docker-compose &> /dev/null && docker-compose version &> /dev/null; then
        DOCKER_COMPOSE_CMD="docker-compose"
    elif command -v docker &> /dev/null && docker compose version &> /dev/null 2>/dev/null; then
        DOCKER_COMPOSE_CMD="docker compose"
    else
        echo -e "${RED}Erreur: docker-compose ou docker compose n'est pas installé${NC}"
        exit 1
    fi
    echo -e "${GREEN}Utilisation de: $DOCKER_COMPOSE_CMD${NC}"
}

# Démarrer
start() {
    echo -e "${GREEN}Démarrage des conteneurs...${NC}"
    $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE up -d
    if [ $? -eq 0 ]; then
        echo -e "${GREEN}✓ Conteneurs démarrés avec succès${NC}"
        $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE ps
    else
        echo -e "${RED}✗ Erreur lors du démarrage${NC}"
        exit 1
    fi
}

# Arrêter
stop() {
    echo -e "${YELLOW}Arrêt des conteneurs...${NC}"
    $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE down
    if [ $? -eq 0 ]; then
        echo -e "${GREEN}✓ Conteneurs arrêtés${NC}"
    else
        echo -e "${RED}✗ Erreur lors de l'arrêt${NC}"
        exit 1
    fi
}

# Redémarrer
restart() {
    echo -e "${YELLOW}Redémarrage des conteneurs...${NC}"
    $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE restart
    if [ $? -eq 0 ]; then
        echo -e "${GREEN}✓ Conteneurs redémarrés${NC}"
        $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE ps
    else
        echo -e "${RED}✗ Erreur lors du redémarrage${NC}"
        exit 1
    fi
}

# Logs
logs() {
    echo -e "${GREEN}Affichage des logs (Ctrl+C pour quitter)...${NC}"
    $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE logs -f $SERVICE_NAME
}

# Statut
status() {
    echo -e "${GREEN}Statut des conteneurs:${NC}"
    $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE ps
    echo ""
    echo -e "${GREEN}Utilisation des ressources:${NC}"
    docker stats --no-stream $($DOCKER_COMPOSE_CMD -f $COMPOSE_FILE ps -q)
}

# Construire
build() {
    echo -e "${GREEN}Construction des images...${NC}"
    $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE build --no-cache
    if [ $? -eq 0 ]; then
        echo -e "${GREEN}✓ Images construites avec succès${NC}"
    else
        echo -e "${RED}✗ Erreur lors de la construction${NC}"
        exit 1
    fi
}

# Mettre à jour
update() {
    echo -e "${GREEN}Mise à jour de l'application...${NC}"
    echo -e "${YELLOW}1. Arrêt des conteneurs...${NC}"
    $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE down
    echo -e "${YELLOW}2. Construction des nouvelles images...${NC}"
    $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE build
    echo -e "${YELLOW}3. Démarrage des conteneurs...${NC}"
    $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE up -d
    if [ $? -eq 0 ]; then
        echo -e "${GREEN}✓ Mise à jour terminée avec succès${NC}"
        $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE ps
    else
        echo -e "${RED}✗ Erreur lors de la mise à jour${NC}"
        exit 1
    fi
}

# Shell
shell() {
    echo -e "${GREEN}Ouverture d'un shell dans le conteneur...${NC}"
    $DOCKER_COMPOSE_CMD -f $COMPOSE_FILE exec $SERVICE_NAME sh
}

# Script principal
detect_docker_compose

case "${1:-help}" in
    start)
        start
        ;;
    stop)
        stop
        ;;
    restart)
        restart
        ;;
    logs)
        logs
        ;;
    status)
        status
        ;;
    build)
        build
        ;;
    update)
        update
        ;;
    shell)
        shell
        ;;
    help|--help|-h)
        show_help
        ;;
    *)
        echo -e "${RED}Commande inconnue: $1${NC}"
        echo ""
        show_help
        exit 1
        ;;
esac
