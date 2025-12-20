# 🎮 Guide d'intégration Twitch API

Ce guide t'explique comment configurer l'API Twitch pour utiliser Twitch Simple Bingo.

---

## 📋 Table des matières

1. [Créer une application Twitch](#1-créer-une-application-twitch)
2. [Configurer le fichier .env](#2-configurer-le-fichier-env)
3. [Tester en local](#3-tester-en-local)
4. [Configurer EventSub (production)](#4-configurer-eventsub-production)
5. [Créer la récompense de points de chaîne](#5-créer-la-récompense-de-points-de-chaîne)

---

## 1. Créer une application Twitch

### Étape 1 : Accéder à la console développeur

1. Va sur **https://dev.twitch.tv/console**
2. Connecte-toi avec ton compte Twitch
3. Clique sur **"Applications"** dans le menu de gauche

### Étape 2 : Enregistrer une nouvelle application

1. Clique sur **"Enregistrer votre application"**
2. Remplis le formulaire :

| Champ | Valeur |
|-------|--------|
| **Nom** | `Mon Bingo` (ou ce que tu veux) |
| **URL de redirection OAuth** | `http://localhost:3000/auth/callback` |
| **Catégorie** | `Website Integration` |
| **Type de client** | `Confidentiel` |

3. Clique sur **"Créer"**

### Étape 3 : Récupérer les credentials

Après la création, tu verras ta nouvelle application dans la liste.

1. Clique sur **"Gérer"**
2. Note le **Client ID** (affiché directement)
3. Clique sur **"Nouveau secret"** pour générer le **Client Secret**
4. **⚠️ IMPORTANT** : Copie le secret immédiatement, il ne sera plus affiché après !

---

## 2. Configurer le fichier .env

### Créer le fichier

```bash
# Windows
copy env.example .env

# Linux/Mac
cp env.example .env
```

### Éditer le fichier .env

Ouvre le fichier `.env` et remplis ces valeurs :

```env
# Configuration du serveur
PORT=3000
BASE_URL=http://localhost:3000

# Twitch Application (remplace par tes valeurs)
TWITCH_CLIENT_ID=ton_client_id_ici
TWITCH_CLIENT_SECRET=ton_client_secret_ici
TWITCH_REDIRECT_URI=http://localhost:3000/auth/callback

# Secret pour signer les tokens JWT (génère une chaîne aléatoire)
JWT_SECRET=une_chaine_aleatoire_longue_et_complexe

# Configuration par défaut du bingo
DEFAULT_MIN_NUMBER=1
DEFAULT_MAX_NUMBER=25
DEFAULT_CLAIM_DURATION_SECONDS=120
```

### Générer un JWT_SECRET sécurisé

Tu peux utiliser cette commande :

```bash
# PowerShell
[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }) -as [byte[]])

# Bash/Linux
openssl rand -hex 32
```

---

## 3. Tester en local

### Lancer le serveur

```bash
npm run dev
```

### Se connecter

1. Ouvre **http://localhost:3000**
2. Clique sur **"Connexion Twitch"**
3. Autorise l'application sur Twitch
4. Tu es redirigé vers le dashboard !

### Mode simulation

En local, tu peux tester sans avoir besoin d'EventSub :

1. Crée un événement bingo depuis le dashboard
2. Utilise le panneau **"🧪 Simulation (test)"** sur la droite
3. Entre un pseudo et clique **"Simuler une récompense"**
4. Un numéro est attribué et tu obtiens un lien de claim !

---

## 4. Configurer EventSub (production)

EventSub permet à Twitch d'envoyer des notifications quand quelqu'un utilise une récompense de points de chaîne.

### Prérequis

- Un serveur accessible depuis Internet (HTTPS obligatoire)
- Ou un tunnel local comme **ngrok** pour les tests

### Option A : Utiliser ngrok (tests)

1. Installe ngrok : https://ngrok.com/download
2. Lance le tunnel :
   ```bash
   ngrok http 3000
   ```
3. Note l'URL HTTPS (ex: `https://abc123.ngrok.io`)
4. Mets à jour ton `.env` :
   ```env
   BASE_URL=https://abc123.ngrok.io
   TWITCH_REDIRECT_URI=https://abc123.ngrok.io/auth/callback
   ```
5. **Important** : Ajoute aussi cette URL dans la console Twitch (URL de redirection OAuth)

### Option B : Serveur de production

Déploie sur un VPS/cloud avec HTTPS configuré (Let's Encrypt, etc.)

### Créer la subscription EventSub

Une fois que ton serveur est accessible, tu dois créer une subscription EventSub.

#### Via l'API Twitch (recommandé)

Tu peux utiliser cURL ou Postman. Voici l'exemple cURL :

```bash
# 1. D'abord, obtenir un token d'application
curl -X POST "https://id.twitch.tv/oauth2/token" \
  -d "client_id=TON_CLIENT_ID" \
  -d "client_secret=TON_CLIENT_SECRET" \
  -d "grant_type=client_credentials"

# Récupère le access_token de la réponse

# 2. Créer la subscription EventSub
curl -X POST "https://api.twitch.tv/helix/eventsub/subscriptions" \
  -H "Authorization: Bearer TON_ACCESS_TOKEN" \
  -H "Client-Id: TON_CLIENT_ID" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "channel.channel_points_custom_reward_redemption.add",
    "version": "1",
    "condition": {
      "broadcaster_user_id": "TON_USER_ID_TWITCH"
    },
    "transport": {
      "method": "webhook",
      "callback": "https://ton-domaine.com/eventsub/callback",
      "secret": "TON_CLIENT_SECRET"
    }
  }'
```

#### Trouver ton User ID Twitch

```bash
curl -X GET "https://api.twitch.tv/helix/users?login=TON_PSEUDO" \
  -H "Authorization: Bearer TON_ACCESS_TOKEN" \
  -H "Client-Id: TON_CLIENT_ID"
```

#### Via Twitch CLI (alternative)

1. Installe Twitch CLI : https://dev.twitch.tv/docs/cli
2. Configure-le :
   ```bash
   twitch configure
   ```
3. Crée la subscription :
   ```bash
   twitch api post eventsub/subscriptions \
     -b '{
       "type": "channel.channel_points_custom_reward_redemption.add",
       "version": "1",
       "condition": {"broadcaster_user_id": "TON_USER_ID"},
       "transport": {
         "method": "webhook",
         "callback": "https://ton-domaine.com/eventsub/callback",
         "secret": "TON_CLIENT_SECRET"
       }
     }'
   ```

### Vérifier la subscription

Twitch va envoyer une requête de vérification à ton endpoint. Le serveur est déjà configuré pour répondre automatiquement.

Tu peux vérifier tes subscriptions actives :

```bash
curl -X GET "https://api.twitch.tv/helix/eventsub/subscriptions" \
  -H "Authorization: Bearer TON_ACCESS_TOKEN" \
  -H "Client-Id: TON_CLIENT_ID"
```

---

## 5. Créer la récompense de points de chaîne

### Depuis le dashboard Twitch

1. Va sur **https://dashboard.twitch.tv**
2. Menu **"Viewer Rewards"** → **"Channel Points"**
3. Clique sur **"Add New Custom Reward"**

### Configuration recommandée

| Paramètre | Valeur suggérée |
|-----------|-----------------|
| **Nom** | `🎲 Bingo - Obtenir un numéro` |
| **Coût** | 100 - 500 points (à toi de voir) |
| **Description** | `Utilise tes points pour recevoir un numéro de bingo !` |
| **Require Viewer to Enter Text** | ❌ Non |
| **Skip Reward Requests Queue** | ✅ Oui (recommandé) |
| **Cooldown** | 0 ou faible |
| **Max Per Stream** | Selon ta grille (ex: 25) |
| **Max Per User Per Stream** | 1 (si tu veux limiter) |

### Note importante

L'option **"Skip Reward Requests Queue"** est recommandée car le système gère automatiquement les attributions. Si tu la désactives, tu devras manuellement valider chaque demande dans le dashboard Twitch.

---

## 🔧 Dépannage

### "Invalid redirect URI"

- Vérifie que l'URL dans ton `.env` correspond **exactement** à celle dans la console Twitch
- N'oublie pas le `/auth/callback` à la fin

### "EventSub subscription failed"

- Ton serveur doit être accessible depuis Internet (HTTPS)
- Le secret dans la requête doit correspondre à ton `TWITCH_CLIENT_SECRET`
- Vérifie les logs du serveur pour voir les erreurs

### "No channel points events received"

- Vérifie que la subscription EventSub est bien active (status: `enabled`)
- Assure-toi d'avoir un événement bingo ouvert
- Regarde les logs du serveur quand tu utilises la récompense

### Tester EventSub en local avec Twitch CLI

Tu peux simuler des événements EventSub :

```bash
twitch event trigger channel.channel_points_custom_reward_redemption.add \
  -F https://ton-url.ngrok.io/eventsub/callback \
  -s TON_CLIENT_SECRET
```

---

## 📚 Ressources utiles

- [Documentation Twitch API](https://dev.twitch.tv/docs/api)
- [Documentation EventSub](https://dev.twitch.tv/docs/eventsub)
- [Twitch CLI](https://dev.twitch.tv/docs/cli)
- [Channel Points API](https://dev.twitch.tv/docs/api/reference#get-custom-reward-redemption)

---

## ✅ Checklist de déploiement

- [ ] Application Twitch créée
- [ ] Client ID et Secret récupérés
- [ ] Fichier `.env` configuré
- [ ] Serveur accessible en HTTPS
- [ ] URL de redirection mise à jour dans la console Twitch
- [ ] Subscription EventSub créée et vérifiée
- [ ] Récompense de points de chaîne créée
- [ ] Test de bout en bout effectué

