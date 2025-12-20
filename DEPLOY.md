# Guide de déploiement avec Docker

Ce guide explique comment déployer l'application Twitch Simple Bingo sur un serveur avec Docker Compose.

## Prérequis

- Docker et Docker Compose installés sur le serveur
- Un domaine configuré (optionnel mais recommandé)
- Les identifiants Twitch (Client ID, Client Secret)

## Configuration

### 1. Préparer le fichier `.env`

Copiez `env.example` vers `.env` et remplissez les valeurs :

```bash
cp env.example .env
```

Modifiez `.env` avec vos valeurs :

```env
PORT=3000
BASE_URL=https://votre-domaine.com
TWITCH_CLIENT_ID=votre_client_id
TWITCH_CLIENT_SECRET=votre_client_secret
TWITCH_REDIRECT_URI=https://votre-domaine.com/auth/callback
JWT_SECRET=$(openssl rand -hex 32)
DEFAULT_MIN_NUMBER=1
DEFAULT_MAX_NUMBER=25
DEFAULT_CLAIM_DURATION_SECONDS=120
```

**Important** : 
- `BASE_URL` doit correspondre à votre domaine public
- `TWITCH_REDIRECT_URI` doit correspondre à `BASE_URL/auth/callback`
- Générez un `JWT_SECRET` sécurisé avec `openssl rand -hex 32`

### 2. Configurer Twitch

Dans la [console Twitch](https://dev.twitch.tv/console), configurez l'URL de redirection :
- `https://votre-domaine.com/auth/callback`

## Déploiement

### 1. Cloner le projet (si pas déjà fait)

```bash
git clone <votre-repo>
cd twitch-simple-bingo
```

### 2. Construire et démarrer

```bash
docker-compose up -d --build
```

### 3. Vérifier les logs

```bash
docker-compose logs -f
```

### 4. Vérifier le statut

```bash
docker-compose ps
```

## Gestion

### Arrêter l'application

```bash
docker-compose down
```

### Redémarrer l'application

```bash
docker-compose restart
```

### Mettre à jour l'application

```bash
git pull
docker-compose up -d --build
```

### Voir les logs

```bash
docker-compose logs -f twitch-bingo
```

## Persistance des données

La base de données SQLite est stockée dans le dossier `./data` sur l'hôte, qui est monté dans le conteneur à `/app/data`.

**Important** : Assurez-vous de sauvegarder régulièrement le dossier `data/` !

## Reverse Proxy (Nginx)

Si vous utilisez Nginx comme reverse proxy, voici une configuration exemple :

```nginx
server {
    listen 80;
    server_name votre-domaine.com;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        
        # Support WebSocket
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
```

N'oubliez pas d'activer HTTPS avec Let's Encrypt :

```bash
sudo certbot --nginx -d votre-domaine.com
```

## Dépannage

### Le conteneur ne démarre pas

Vérifiez les logs :
```bash
docker-compose logs twitch-bingo
```

### Problème de permissions sur la base de données

Assurez-vous que le dossier `data/` existe et a les bonnes permissions :
```bash
mkdir -p data
chmod 755 data
```

### Port déjà utilisé

Modifiez le port dans `docker-compose.yml` et `.env` :
```yaml
ports:
  - "3001:3000"  # Utilisez un autre port
```

## Sécurité

- ✅ Ne commitez jamais le fichier `.env`
- ✅ Utilisez HTTPS en production
- ✅ Générez un `JWT_SECRET` fort et unique
- ✅ Limitez l'accès au port 3000 avec un firewall
- ✅ Sauvegardez régulièrement le dossier `data/`
