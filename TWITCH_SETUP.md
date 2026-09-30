# 🎮 Guide d'intégration Twitch API

Ce guide t'explique comment configurer l'API Twitch pour utiliser Twitch Simple Bingo.

---

## 📋 Table des matières

1. [Créer une application Twitch](#1-créer-une-application-twitch)
2. [Configurer le fichier .env](#2-configurer-le-fichier-env)
3. [Tester en local](#3-tester-en-local)
4. [Configurer EventSub (production)](#4-configurer-eventsub-production)
5. [Créer la récompense de points de chaîne](#5-créer-la-récompense-de-points-de-chaîne)
6. [Module Number Picker (prédictions + chat)](#6-module-number-picker-prédictions--chat)
7. [Module Prediction Wheel (tirage parmi les parieurs)](#7-module-prediction-wheel-tirage-parmi-les-parieurs)

---

## ⚡ Scopes demandés

L'application demande ces autorisations lors de la connexion Twitch :

| Scope | Module | À quoi il sert |
|-------|--------|----------------|
| `channel:read:redemptions` | Bingo | Détecter l'utilisation d'une récompense |
| `channel:manage:redemptions` | Bingo | Répondre à une récompense (fallback whisper) |
| `user:manage:whispers` | Bingo | Envoyer le lien de claim en message privé |
| `channel:read:predictions` | Picker, Wheel | Suivre les prédictions et récupérer leurs parieurs |
| `user:read:chat` | Picker, Wheel | Lire les numéros (Picker) et les déclarations `!pari` (Wheel) |
| `user:write:chat` | Picker | Annoncer le gagnant dans le chat |

> **Compte connecté avant l'ajout du module Picker ?** Les deux derniers scopes
> manquent à ton token. Le dashboard `/picker` affiche une bannière avec un
> bouton de reconnexion. Tes événements et ton historique sont conservés.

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

## 6. Module Number Picker (prédictions + chat)

Le module Picker n'a **aucune récompense à créer** : il se déclenche sur les
prédictions Twitch et lit le chat.

### Activer le module

1. Va sur **`/picker`** (bouton « 🎯 Module Picker » depuis le dashboard bingo)
2. Si une bannière demande une reconnexion, clique dessus : c'est que ton token
   date d'avant l'ajout du module
3. Active l'interrupteur **Number Picker** dans le panneau de droite
4. La pastille **EventSub** passe au vert quand les 4 abonnements sont créés

### Les abonnements EventSub créés

Le module ouvre **une seule connexion WebSocket** par streamer, partagée avec le
module bingo. Aucun webhook, aucune URL publique à configurer.

| Type | Rôle |
|------|------|
| `channel.prediction.begin` | Ouvre la collecte, ou rattache celle déjà ouverte |
| `channel.prediction.lock` | Verrouille la collecte, si la fermeture auto est activée |
| `channel.prediction.end` | Termine la session, si la fermeture auto est activée |
| `channel.chat.message` | Récupère les numéros envoyés dans le chat |

### Qui commande la collecte ?

Une prédiction ne touche jamais qu'à **sa** collecte, c'est-à-dire celle qui lui
est rattachée. Trois cas au démarrage d'une prédiction :

| Situation | Ce qui se passe |
|---|---|
| Aucune collecte ouverte | La prédiction en ouvre une (si **Démarrage auto** est activé) |
| Une collecte ouverte à la main | La prédiction **l'adopte** : elle s'y rattache et lui donne son titre |
| Une collecte déjà liée à une autre prédiction | Rien, la collecte en cours est laissée tranquille |

L'interrupteur **Fermeture auto** décide de la suite, et il est **désactivé par
défaut** :

- **désactivé** : la prédiction ne verrouille ni ne clôt rien. Tu gardes la main
  avec les boutons du dashboard ;
- **activé** : la collecte se verrouille quand la prédiction se verrouille, et se
  termine quand la prédiction est résolue.

> Ce réglage existe parce qu'une prédiction verrouillée coupait la collecte
> ouverte à la main quelques minutes plus tôt, sans que personne l'ait demandé.

### Utilisation en live

1. Ajoute l'overlay dans OBS : **Browser Source** →
   `https://ton-domaine.com/picker/overlay/ton_pseudo`
   (fond transparent, 1920×1080 recommandé)
2. Lance une prédiction sur ta chaîne — la collecte s'ouvre toute seule
3. Les viewers écrivent **uniquement un numéro** dans le chat (`42`, pas
   « je prends 42 »). Premier arrivé, premier servi.
4. Quand la prédiction se verrouille, la collecte se ferme
5. À la résolution de la prédiction, le récap final s'affiche

### Paramètres d'URL de l'overlay

| Paramètre | Effet |
|-----------|-------|
| `?preview` | Affiche un fond visible (pour tester hors OBS) |
| `?compact` | Réduit le bandeau et la liste pour les petites sources |

### Tester sans viewers

Le panneau **🧪 Simulation** du dashboard `/picker` envoie de faux messages de
chat. Le bouton **🎲 ×10** balance une rafale de 10 numéros aléatoires, ce qui
permet de voir les animations et les doublons sans lancer de stream.

### Annoncer le gagnant dans le chat

Activé par défaut. Dès que tu désignes le gagnant (bouton « Au hasard » ou choix
manuel, puis clôture de la session), le bot écrit dans ton chat, en ton nom :

> 👑 Le numéro 42 remporte le tirage ! Bravo @croissantgaming 🎉

Le viewer est mentionné par son login, ce qui le notifie même si son nom
d'affichage contient des majuscules ou des caractères non latins.

Quelques garde-fous :

- redésigner le même gagnant n'envoie pas deux fois le message ;
- si Twitch refuse le message (AutoMod, doublon, autorisation manquante), le
  tirage reste valide : seul le message est perdu ;
- l'interrupteur **Annoncer le gagnant** du dashboard coupe la fonction.

> **Compte connecté avant cette fonction ?** Il manque l'autorisation
> `user:write:chat` à ton token. Le dashboard affiche une bannière avec un
> bouton de reconnexion ; l'interrupteur reste grisé en attendant. Tes sessions
> et ton historique sont conservés.

### Sans prédiction

Si tu préfères garder la main, désactive **Démarrage auto** et utilise le bouton
**Démarrer une collecte** du dashboard.

---

## 7. Module Prediction Wheel (tirage parmi les parieurs)

Le module archive chaque prédiction avec ses issues et ses parieurs. Une fois la
prédiction terminée, tu tires un ou plusieurs gagnants parmi ceux qui ont misé
sur l'issue gagnante : une roue s'anime sur le dashboard et sur l'overlay OBS.

### Activer le module

1. Va sur **`/dashboard/wheel`**
2. Active l'interrupteur **Prediction Wheel** dans le panneau de droite
3. La pastille **EventSub** passe au vert. Les abonnements sont partagés avec
   le Number Picker : activer les deux ne crée pas de doublon.

### D'où viennent les parieurs ?

Twitch **ne donne pas la liste complète** des votants d'une prédiction : seulement
les plus gros miseurs de chaque issue. Le module combine trois sources :

| Source | Fiabilité | Comment |
|--------|-----------|---------|
| Données Twitch | ✔ vérifié | Plus gros miseurs, relevés à chaque mise à jour de la prédiction |
| Chat | déclaratif | Le viewer tape `!pari 1` (ou `!pari <titre de l'issue>`) pendant la prédiction |
| Ajout manuel | déclaratif | Le streamer ajoute un pseudo depuis le dashboard |

Si Twitch contredit une déclaration de chat, c'est Twitch qui l'emporte. Entre
deux déclarations d'un même viewer, la première compte. L'interrupteur
**Parieurs vérifiés uniquement** exclut du tirage tout ce qui n'est pas confirmé
par Twitch.

La commande se change avec `WHEEL_CHAT_COMMAND` dans le `.env` (défaut : `!pari`).

### Les abonnements EventSub utilisés

| Type | Rôle |
|------|------|
| `channel.prediction.begin` | Archive la prédiction et ses issues |
| `channel.prediction.progress` | Relève les plus gros miseurs au fil de l'eau |
| `channel.prediction.lock` | Ferme les déclarations dans le chat |
| `channel.prediction.end` | Fixe l'issue gagnante (ou l'annulation) |
| `channel.chat.message` | Lit les déclarations `!pari` |

### Lancer un tirage

1. Ajoute l'overlay dans OBS : **Browser Source** →
   `https://ton-domaine.com/wheel/overlay/ton_pseudo`
   (fond transparent, 1920×1080 recommandé). Il reste invisible tant qu'aucun
   tirage n'est affiché.
2. Ouvre une prédiction terminée dans l'historique du dashboard
3. Règle le **nombre de gagnants**, puis clique **Lancer la roue** : un tour de
   roue par gagnant, le gagnant sort de la roue avant le tour suivant
4. Un gagnant ne répond pas ? Bouton **Absent** : il sort du tirage et tu peux
   relancer pour le remplacer

Le tirage est fait par le serveur (`crypto.randomInt`) : le dashboard et
l'overlay ne font qu'animer le même résultat.

### Roue ou machine à sous ?

| Parieurs tirables | Animation (mode Auto) |
|-------------------|-----------------------|
| jusqu'à 24 | Roue, pseudos écrits sur les parts |
| 25 à 120 | Roue à parts fines, pseudo affiché sous le pointeur |
| au-delà | Machine à sous : une bande de pseudos qui ralentit sur le gagnant |

Le mode peut être forcé par prédiction (la roue reste plafonnée à 360 parts).
Les seuils se règlent avec `WHEEL_LABELED_MAX` et `WHEEL_MAX_SEGMENTS`.

### Paramètres d'URL de l'overlay

| Paramètre | Effet |
|-----------|-------|
| `?preview` | Affiche un fond visible (pour tester hors OBS) |
| `?mute` | Coupe les cliquetis et la fanfare |

### Rattraper des prédictions manquées

Le bouton **📥 Importer depuis Twitch** récupère les 25 dernières prédictions de
la chaîne, y compris celles faites quand le module était éteint. Pour celles-ci,
seuls les plus gros miseurs sont connus.

### Tester sans stream

Le panneau **🧪 Simulation** crée une prédiction terminée avec de faux parieurs
(6, 24, 80 ou 400) : de quoi voir chaque animation sans lancer de prédiction.

---

## 🔧 Dépannage

### Le module Picker ne réagit pas au chat

- Vérifie la pastille **EventSub** du dashboard `/picker` : si un abonnement a
  échoué, le message d'erreur exact de Twitch s'affiche dans une bannière rouge
- L'erreur `missing scope` signifie qu'il faut se reconnecter (bouton dans la
  bannière jaune)
- Le bouton **🔄 Relancer EventSub** recrée les abonnements sans redémarrer le
  serveur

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

### Module Number Picker

- [ ] Compte reconnecté avec les scopes `channel:read:predictions` et `user:read:chat`
- [ ] Module activé sur `/picker` (pastille EventSub verte)
- [ ] Overlay ajouté dans OBS (`/picker/overlay/ton_pseudo`)
- [ ] Compte reconnecté avec le scope `user:write:chat` (annonce du gagnant)
- [ ] Rafale de simulation testée depuis le dashboard
- [ ] Prédiction de test lancée sur la chaîne

### Module Prediction Wheel

- [ ] Module activé sur `/dashboard/wheel` (pastille EventSub verte)
- [ ] Overlay ajouté dans OBS (`/wheel/overlay/ton_pseudo`)
- [ ] Tirage testé sur une prédiction de simulation
- [ ] Vraie prédiction archivée avec ses parieurs

