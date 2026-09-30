import { config } from '../config.js';
import db from '../database.js';

const TWITCH_AUTH_URL = 'https://id.twitch.tv/oauth2';
const TWITCH_API_URL = 'https://api.twitch.tv/helix';

// ============================================
// TYPES - Basés sur la documentation Twitch API
// https://dev.twitch.tv/docs/api/reference/
// ============================================

/**
 * @typedef {Object} TwitchOAuthTokens
 * @property {string} access_token - Token d'accès pour les requêtes API
 * @property {string} refresh_token - Token pour rafraîchir l'access_token
 * @property {number} expires_in - Durée de validité en secondes (environ 4h)
 * @property {string[]} scope - Liste des scopes accordés
 * @property {string} token_type - Toujours "bearer"
 * 
 * @see https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#authorization-code-grant-flow
 */

/**
 * @typedef {Object} TwitchUser
 * @property {string} id - ID Twitch de l'utilisateur
 * @property {string} login - Nom d'utilisateur en minuscules
 * @property {string} display_name - Nom d'affichage avec casse
 * @property {string} type - Type de compte: "" | "admin" | "global_mod" | "staff"
 * @property {string} broadcaster_type - "" | "affiliate" | "partner"
 * @property {string} description - Bio du profil
 * @property {string} profile_image_url - URL de l'avatar
 * @property {string} offline_image_url - URL de l'image hors-ligne
 * @property {number} view_count - Nombre total de vues (deprecated)
 * @property {string} email - Email (si scope user:read:email)
 * @property {string} created_at - Date de création au format RFC3339
 * 
 * @see https://dev.twitch.tv/docs/api/reference/#get-users
 */

/**
 * @typedef {Object} TwitchCustomReward
 * @property {string} id - ID unique de la récompense
 * @property {string} broadcaster_id - ID du broadcaster
 * @property {string} broadcaster_login - Login du broadcaster
 * @property {string} broadcaster_name - Display name du broadcaster
 * @property {string} title - Titre de la récompense
 * @property {string} prompt - Description/instructions pour l'utilisateur
 * @property {number} cost - Coût en points de chaîne
 * @property {Object} image - Images personnalisées (null si défaut)
 * @property {string} image.url_1x - Image 28x28
 * @property {string} image.url_2x - Image 56x56
 * @property {string} image.url_4x - Image 112x112
 * @property {Object} default_image - Images par défaut
 * @property {string} default_image.url_1x
 * @property {string} default_image.url_2x
 * @property {string} default_image.url_4x
 * @property {string} background_color - Couleur de fond en hex (#RRGGBB)
 * @property {boolean} is_enabled - Si la récompense est activée
 * @property {boolean} is_user_input_required - Si l'utilisateur doit entrer du texte
 * @property {Object} max_per_stream_setting
 * @property {boolean} max_per_stream_setting.is_enabled
 * @property {number} max_per_stream_setting.max_per_stream
 * @property {Object} max_per_user_per_stream_setting
 * @property {boolean} max_per_user_per_stream_setting.is_enabled
 * @property {number} max_per_user_per_stream_setting.max_per_user_per_stream
 * @property {Object} global_cooldown_setting
 * @property {boolean} global_cooldown_setting.is_enabled
 * @property {number} global_cooldown_setting.global_cooldown_seconds
 * @property {boolean} is_paused - Si la récompense est en pause
 * @property {boolean} is_in_stock - Si la récompense est disponible
 * @property {boolean} should_redemptions_skip_request_queue - Auto-fulfill
 * @property {number|null} redemptions_redeemed_current_stream - Redemptions ce stream
 * @property {string|null} cooldown_expires_at - Fin du cooldown (RFC3339)
 * 
 * @see https://dev.twitch.tv/docs/api/reference/#get-custom-reward
 */

/**
 * @typedef {Object} TwitchRedemption
 * @property {string} id - ID unique de la rédemption
 * @property {string} broadcaster_id
 * @property {string} broadcaster_login
 * @property {string} broadcaster_name
 * @property {string} user_id - ID de l'utilisateur qui a racheté
 * @property {string} user_login
 * @property {string} user_name
 * @property {string} user_input - Texte entré par l'utilisateur (si requis)
 * @property {string} status - "CANCELED" | "FULFILLED" | "UNFULFILLED"
 * @property {string} redeemed_at - Date de rédemption (RFC3339)
 * @property {Object} reward - Infos sur la récompense
 * @property {string} reward.id
 * @property {string} reward.title
 * @property {number} reward.cost
 * @property {string} reward.prompt
 * 
 * @see https://dev.twitch.tv/docs/api/reference/#get-custom-reward-redemption
 */

/**
 * @typedef {Object} TwitchEventSubSubscription
 * @property {string} id - ID de la subscription
 * @property {string} type - Type d'événement (ex: "channel.channel_points_custom_reward_redemption.add")
 * @property {string} version - Version de l'API
 * @property {string} status - "enabled" | "webhook_callback_verification_pending" | etc.
 * @property {Object} condition - Conditions de déclenchement
 * @property {string} condition.broadcaster_user_id
 * @property {string} [condition.reward_id] - Optionnel, pour filtrer par récompense
 * @property {Object} transport
 * @property {string} transport.method - "webhook" | "websocket"
 * @property {string} [transport.session_id] - Pour WebSocket
 * @property {string} created_at - Date de création (RFC3339)
 * @property {number} cost - Coût en quota (0 pour WebSocket)
 * 
 * @see https://dev.twitch.tv/docs/api/reference/#create-eventsub-subscription
 */

/**
 * @typedef {Object} Streamer
 * @property {number} id - ID interne (SQLite)
 * @property {string} twitch_id - ID Twitch
 * @property {string} twitch_login - Login Twitch
 * @property {string} twitch_display_name - Nom d'affichage
 * @property {string|null} profile_image_url - URL de l'avatar
 * @property {string} access_token - Token d'accès OAuth
 * @property {string} refresh_token - Token de rafraîchissement
 * @property {number} token_expires_at - Timestamp d'expiration
 * @property {string|null} bingo_reward_id - ID de la récompense liée au bingo
 * @property {string|null} eventsub_session_id - ID de session EventSub WebSocket
 * @property {number} created_at - Timestamp de création
 * @property {number} updated_at - Timestamp de mise à jour
 */

// ============================================
// FONCTIONS OAUTH
// ============================================

/**
 * Génère l'URL d'autorisation OAuth Twitch
 * @param {string} state - État anti-CSRF
 * @returns {string} URL complète pour rediriger l'utilisateur
 */
export function getAuthUrl(state) {
  const params = new URLSearchParams({
    client_id: config.twitch.clientId,
    redirect_uri: config.twitch.redirectUri,
    response_type: 'code',
    scope: config.twitch.scopes.join(' '),
    state
  });
  return `${TWITCH_AUTH_URL}/authorize?${params}`;
}

/**
 * Échange le code d'autorisation contre des tokens
 * 
 * @param {string} code - Code d'autorisation reçu du callback
 * @returns {Promise<TwitchOAuthTokens>} Tokens OAuth
 * @throws {Error} Si l'échange échoue
 * 
 * @see https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#authorization-code-grant-flow
 */
export async function exchangeCode(code) {
  const response = await fetch(`${TWITCH_AUTH_URL}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.twitch.clientId,
      client_secret: config.twitch.clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: config.twitch.redirectUri
    })
  });

  if (!response.ok) {
    throw new Error('Échec de l\'échange du code OAuth');
  }

  return response.json();
}

/**
 * Rafraîchit les tokens d'accès
 * 
 * @param {string} refreshToken - Token de rafraîchissement
 * @returns {Promise<TwitchOAuthTokens>} Nouveaux tokens OAuth
 * @throws {Error} Si le rafraîchissement échoue
 * 
 * @see https://dev.twitch.tv/docs/authentication/refresh-tokens/
 */
export async function refreshAccessToken(refreshToken) {
  const response = await fetch(`${TWITCH_AUTH_URL}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.twitch.clientId,
      client_secret: config.twitch.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    })
  });

  if (!response.ok) {
    throw new Error('Échec du rafraîchissement du token');
  }

  return response.json();
}

// ============================================
// FONCTIONS API HELIX
// ============================================

/**
 * Récupère les informations de l'utilisateur authentifié
 * 
 * @param {string} accessToken - Token d'accès OAuth
 * @returns {Promise<TwitchUser>} Informations de l'utilisateur
 * @throws {Error} Si la requête échoue
 * 
 * @see https://dev.twitch.tv/docs/api/reference/#get-users
 */
export async function getUserInfo(accessToken) {
  const response = await fetch(`${TWITCH_API_URL}/users`, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Client-Id': config.twitch.clientId
    }
  });

  if (!response.ok) {
    throw new Error('Échec de récupération des infos utilisateur');
  }

  const data = await response.json();
  return data.data[0];
}

/**
 * Récupère les récompenses de points de chaîne d'un streamer
 * 
 * Note: Ne PAS utiliser only_manageable_rewards=true car cela ne retourne
 * que les récompenses créées par cette application, pas celles créées manuellement
 * via le dashboard Twitch par le streamer.
 * 
 * @param {string} accessToken - Token d'accès OAuth
 * @param {string} broadcasterId - ID Twitch du broadcaster
 * @returns {Promise<TwitchCustomReward[]>} Liste des récompenses personnalisées
 * @throws {Error} "NOT_AFFILIATE" si le streamer n'est pas Affiliate/Partner
 * 
 * @see https://dev.twitch.tv/docs/api/reference/#get-custom-reward
 */
export async function getChannelRewards(accessToken, broadcasterId) {
  const response = await fetch(
    `${TWITCH_API_URL}/channel_points/custom_rewards?broadcaster_id=${broadcasterId}`,
    {
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Client-Id': config.twitch.clientId
      }
    }
  );

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const status = response.status;

    // Erreur 403 = Pas accès aux récompenses (pas Affiliate/Partner)
    if (status === 403) {
      throw new Error('NOT_AFFILIATE');
    }

    // Erreur 404 = Pas de récompenses créées
    if (status === 404) {
      return [];
    }

    throw new Error(errorData.message || `Échec de récupération des récompenses (${status})`);
  }

  const data = await response.json();
  return data.data || [];
}

/**
 * Crée une subscription EventSub via WebSocket
 * 
 * @param {string} accessToken - Token d'accès OAuth
 * @param {string} sessionId - ID de session WebSocket EventSub
 * @param {string} broadcasterId - ID Twitch du broadcaster
 * @returns {Promise<{data: TwitchEventSubSubscription[], total: number, total_cost: number, max_total_cost: number}>}
 * @throws {Error} Si la création échoue
 * 
 * @see https://dev.twitch.tv/docs/api/reference/#create-eventsub-subscription
 * @see https://dev.twitch.tv/docs/eventsub/eventsub-subscription-types/#channelchannel_points_custom_reward_redemptionadd
 */
export async function createEventSubSubscription(accessToken, sessionId, broadcasterId) {
  return createEventSubSubscriptionOfType(
    accessToken,
    sessionId,
    'channel.channel_points_custom_reward_redemption.add',
    { broadcaster_user_id: broadcasterId }
  );
}

/**
 * Crée une subscription EventSub WebSocket pour n'importe quel type d'événement
 *
 * Utilisé par le module Number Picker pour s'abonner aux prédictions
 * (channel.prediction.*) et aux messages de chat (channel.chat.message) sur la
 * même connexion WebSocket que les récompenses du bingo.
 *
 * @param {string} accessToken - Token d'accès OAuth
 * @param {string} sessionId - ID de session WebSocket EventSub
 * @param {string} type - Type d'événement EventSub
 * @param {Object} condition - Condition de la subscription
 * @param {string} [version="1"] - Version du type d'événement
 * @returns {Promise<{data: TwitchEventSubSubscription[]}>}
 * @throws {Error} Si la création échoue
 *
 * @see https://dev.twitch.tv/docs/eventsub/eventsub-subscription-types/
 */
export async function createEventSubSubscriptionOfType(accessToken, sessionId, type, condition, version = '1') {
  const response = await fetch(`${TWITCH_API_URL}/eventsub/subscriptions`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Client-Id': config.twitch.clientId,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      type,
      version,
      condition,
      transport: {
        method: 'websocket',
        session_id: sessionId
      }
    })
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    const err = new Error(error.message || `Échec de création de la subscription ${type} (${response.status})`);
    // 409 = la subscription existe déjà : l'appelant peut vouloir l'ignorer
    err.status = response.status;
    throw err;
  }

  return response.json();
}

/**
 * Liste les subscriptions EventSub de l'application pour ce token
 *
 * @param {string} accessToken - Token d'accès OAuth
 * @returns {Promise<TwitchEventSubSubscription[]>}
 *
 * @see https://dev.twitch.tv/docs/api/reference/#get-eventsub-subscriptions
 */
export async function listEventSubSubscriptions(accessToken) {
  const response = await fetch(`${TWITCH_API_URL}/eventsub/subscriptions`, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Client-Id': config.twitch.clientId
    }
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || `Échec de récupération des subscriptions (${response.status})`);
  }

  const data = await response.json();
  return data.data || [];
}

/**
 * Supprime une subscription EventSub
 *
 * @param {string} accessToken - Token d'accès OAuth
 * @param {string} subscriptionId - ID de la subscription
 * @returns {Promise<void>}
 *
 * @see https://dev.twitch.tv/docs/api/reference/#delete-eventsub-subscription
 */
export async function deleteEventSubSubscription(accessToken, subscriptionId) {
  const response = await fetch(
    `${TWITCH_API_URL}/eventsub/subscriptions?id=${encodeURIComponent(subscriptionId)}`,
    {
      method: 'DELETE',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Client-Id': config.twitch.clientId
      }
    }
  );

  // 404 = déjà supprimée, ce n'est pas un problème
  if (!response.ok && response.status !== 404) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || `Échec de suppression de la subscription (${response.status})`);
  }
}

/**
 * Récupère les dernières prédictions d'une chaîne
 *
 * Sert au module Prediction Wheel pour rattraper les prédictions faites
 * avant l'activation du module ou pendant une coupure du serveur. Chaque issue
 * ne liste que ses plus gros parieurs (top_predictors), pas tous les votants.
 *
 * @param {string} accessToken - Token d'accès OAuth (scope channel:read:predictions)
 * @param {string} broadcasterId - ID Twitch du broadcaster
 * @param {number} [first=25] - Nombre de prédictions (25 au maximum)
 * @returns {Promise<Object[]>} Prédictions, la plus récente d'abord
 *
 * @see https://dev.twitch.tv/docs/api/reference/#get-predictions
 */
export async function getPredictions(accessToken, broadcasterId, first = 25) {
  const params = new URLSearchParams({
    broadcaster_id: broadcasterId,
    first: String(Math.min(25, Math.max(1, first)))
  });

  const response = await fetch(`${TWITCH_API_URL}/predictions?${params}`, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Client-Id': config.twitch.clientId
    }
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || `Échec de récupération des prédictions (${response.status})`);
  }

  const data = await response.json();
  return data.data || [];
}

/**
 * Envoie un message dans le chat d'une chaîne
 *
 * Le streamer parle en son propre nom : l'expéditeur est le broadcaster
 * lui-même, ce qui évite de faire passer un compte de bot.
 *
 * @param {string} accessToken - Token d'accès OAuth (scope user:write:chat)
 * @param {string} broadcasterId - ID Twitch de la chaîne
 * @param {string} senderId - ID Twitch de l'expéditeur
 * @param {string} message - Message (500 caractères au maximum)
 * @returns {Promise<void>}
 * @throws {Error} Si Twitch refuse l'envoi (scope manquant, message rejeté…)
 *
 * @see https://dev.twitch.tv/docs/api/reference/#send-chat-message
 */
export async function sendChatMessage(accessToken, broadcasterId, senderId, message) {
  const response = await fetch(`${TWITCH_API_URL}/chat/messages`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Client-Id': config.twitch.clientId,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      broadcaster_id: broadcasterId,
      sender_id: senderId,
      message: message.slice(0, 500)
    })
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || `Échec d'envoi du message (${response.status})`);
  }

  // Twitch répond 200 même quand il bloque le message (AutoMod, doublon…)
  const data = await response.json().catch(() => ({}));
  const sent = data.data?.[0];
  if (sent && sent.is_sent === false) {
    throw new Error(sent.drop_reason?.message || 'Message refusé par Twitch');
  }
}

/**
 * Envoie un whisper (message privé) à un utilisateur
 * 
 * Note: L'utilisateur doit suivre le broadcaster OU avoir un whisper récent avec lui.
 * Le broadcaster doit aussi être vérifié (email/téléphone).
 * 
 * @param {string} accessToken - Token d'accès OAuth
 * @param {string} fromUserId - ID Twitch de l'expéditeur
 * @param {string} toUserId - ID Twitch du destinataire
 * @param {string} message - Message à envoyer (max 500 caractères)
 * @returns {Promise<void>} Pas de contenu retourné (204 No Content)
 * @throws {Error} 403 si l'utilisateur ne peut pas recevoir de whispers
 * 
 * @see https://dev.twitch.tv/docs/api/reference/#send-whisper
 */
export async function sendWhisper(accessToken, fromUserId, toUserId, message) {
  const params = new URLSearchParams({
    from_user_id: fromUserId,
    to_user_id: toUserId
  });

  const response = await fetch(`${TWITCH_API_URL}/whispers?${params}`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Client-Id': config.twitch.clientId,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ message })
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    // Erreur 403 = utilisateur ne suit pas ou pas modérateur
    // Erreur 400 = message trop long ou autre problème
    throw new Error(error.message || `Échec envoi whisper (${response.status})`);
  }

  // 204 No Content - pas de body
  return;
}

/**
 * Met à jour le statut d'une rédemption de récompense
 * 
 * @param {string} accessToken - Token d'accès OAuth
 * @param {string} broadcasterId - ID Twitch du broadcaster
 * @param {string} rewardId - ID de la récompense
 * @param {string} redemptionId - ID de la rédemption à mettre à jour
 * @param {"CANCELED"|"FULFILLED"} [status="FULFILLED"] - Nouveau statut
 * @param {string|null} [message=null] - Message optionnel (non utilisé par l'API)
 * @returns {Promise<{data: TwitchRedemption[]}>} Rédemption mise à jour
 * @throws {Error} Si la mise à jour échoue
 * 
 * @see https://dev.twitch.tv/docs/api/reference/#update-redemption-status
 */
export async function updateRedemptionStatus(accessToken, broadcasterId, rewardId, redemptionId, status = 'FULFILLED', message = null) {
  const params = new URLSearchParams({
    broadcaster_id: broadcasterId,
    reward_id: rewardId,
    id: redemptionId
  });

  const body = { status };
  if (message) {
    body.message = message;
  }

  const response = await fetch(
    `${TWITCH_API_URL}/channel_points/custom_rewards/redemptions?${params}`,
    {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Client-Id': config.twitch.clientId,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    }
  );

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || `Échec mise à jour rédemption (${response.status})`);
  }

  return response.json();
}

// ============================================
// FONCTIONS BASE DE DONNÉES
// ============================================

/**
 * Crée ou met à jour un streamer en base
 * 
 * @param {TwitchUser} twitchUser - Données utilisateur Twitch
 * @param {TwitchOAuthTokens} tokens - Tokens OAuth
 * @returns {Streamer} Le streamer créé ou mis à jour
 */
export function upsertStreamer(twitchUser, tokens) {
  const stmt = db.prepare(`
    INSERT INTO streamers (twitch_id, twitch_login, twitch_display_name, profile_image_url, access_token, refresh_token, token_expires_at, granted_scopes, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
    ON CONFLICT(twitch_id) DO UPDATE SET
      twitch_login = excluded.twitch_login,
      twitch_display_name = excluded.twitch_display_name,
      profile_image_url = excluded.profile_image_url,
      access_token = excluded.access_token,
      refresh_token = excluded.refresh_token,
      token_expires_at = excluded.token_expires_at,
      granted_scopes = excluded.granted_scopes,
      updated_at = unixepoch()
  `);

  const expiresAt = Math.floor(Date.now() / 1000) + tokens.expires_in;
  stmt.run(
    twitchUser.id,
    twitchUser.login,
    twitchUser.display_name,
    twitchUser.profile_image_url || null,
    tokens.access_token,
    tokens.refresh_token,
    expiresAt,
    Array.isArray(tokens.scope) ? tokens.scope.join(' ') : (tokens.scope || null)
  );

  return db.prepare('SELECT * FROM streamers WHERE twitch_id = ?').get(twitchUser.id);
}

/**
 * Indique si le streamer a accordé les scopes nécessaires au module picker
 *
 * Les comptes connectés avant l'ajout du module ont granted_scopes à NULL :
 * on les considère comme non autorisés pour forcer une reconnexion.
 *
 * @param {Streamer} streamer
 * @returns {{ok: boolean, missing: string[]}}
 */
export function checkPickerScopes(streamer) {
  return checkScopes(streamer, config.pickerScopes);
}

/**
 * Indique si le streamer peut écrire dans le chat
 *
 * @param {Streamer} streamer
 * @returns {{ok: boolean, missing: string[]}}
 */
export function checkChatWriteScopes(streamer) {
  return checkScopes(streamer, config.chatWriteScopes);
}

/**
 * Indique si le streamer a accordé les scopes nécessaires au module wheel
 *
 * @param {Streamer} streamer
 * @returns {{ok: boolean, missing: string[]}}
 */
export function checkWheelScopes(streamer) {
  return checkScopes(streamer, config.wheelScopes);
}

/**
 * Compare les scopes accordés lors du dernier OAuth à une liste requise
 *
 * @param {Streamer} streamer
 * @param {string[]} required
 * @returns {{ok: boolean, missing: string[]}}
 */
function checkScopes(streamer, required) {
  const granted = (streamer?.granted_scopes || '').split(' ').filter(Boolean);
  const missing = required.filter(scope => !granted.includes(scope));
  return { ok: missing.length === 0, missing };
}

/**
 * Active ou désactive le module Prediction Wheel pour un streamer
 *
 * @param {number} streamerId - ID interne du streamer
 * @param {boolean} enabled
 * @returns {void}
 */
export function setWheelEnabled(streamerId, enabled) {
  db.prepare(`
    UPDATE streamers SET wheel_enabled = ?, updated_at = unixepoch() WHERE id = ?
  `).run(enabled ? 1 : 0, streamerId);
}

/**
 * Autorise ou non les déclarations de pari dans le chat (« !pari 2 »)
 *
 * @param {number} streamerId - ID interne du streamer
 * @param {boolean} enabled
 * @returns {void}
 */
export function setWheelChatEntries(streamerId, enabled) {
  db.prepare(`
    UPDATE streamers SET wheel_chat_entries = ?, updated_at = unixepoch() WHERE id = ?
  `).run(enabled ? 1 : 0, streamerId);
}

/**
 * Choisit la prédiction affichée sur l'overlay de la roue
 *
 * @param {number} streamerId - ID interne du streamer
 * @param {number|null} predictionRowId - null pour vider l'overlay
 * @returns {void}
 */
export function setWheelStagedPrediction(streamerId, predictionRowId) {
  db.prepare(`
    UPDATE streamers SET wheel_staged_prediction = ?, updated_at = unixepoch() WHERE id = ?
  `).run(predictionRowId ?? null, streamerId);
}

/**
 * Active ou désactive le module picker pour un streamer
 *
 * @param {number} streamerId - ID interne du streamer
 * @param {boolean} enabled
 * @returns {void}
 */
export function setPickerEnabled(streamerId, enabled) {
  db.prepare(`
    UPDATE streamers SET picker_enabled = ?, updated_at = unixepoch() WHERE id = ?
  `).run(enabled ? 1 : 0, streamerId);
}

/**
 * Active ou désactive la fermeture de la collecte par la prédiction
 *
 * @param {number} streamerId - ID interne du streamer
 * @param {boolean} enabled
 * @returns {void}
 */
export function setPickerAutoClose(streamerId, enabled) {
  db.prepare(`
    UPDATE streamers SET picker_auto_close = ?, updated_at = unixepoch() WHERE id = ?
  `).run(enabled ? 1 : 0, streamerId);
}

/**
 * Active ou désactive l'annonce du gagnant dans le chat
 *
 * @param {number} streamerId - ID interne du streamer
 * @param {boolean} enabled
 * @returns {void}
 */
export function setPickerAnnounceWinner(streamerId, enabled) {
  db.prepare(`
    UPDATE streamers SET picker_announce_winner = ?, updated_at = unixepoch() WHERE id = ?
  `).run(enabled ? 1 : 0, streamerId);
}

/**
 * Active ou désactive le démarrage automatique sur prédiction
 *
 * @param {number} streamerId - ID interne du streamer
 * @param {boolean} autoStart
 * @returns {void}
 */
export function setPickerAutoStart(streamerId, autoStart) {
  db.prepare(`
    UPDATE streamers SET picker_auto_start = ?, updated_at = unixepoch() WHERE id = ?
  `).run(autoStart ? 1 : 0, streamerId);
}

/**
 * Retourne un access_token valide, en le rafraîchissant si nécessaire
 *
 * Centralise la logique dupliquée dans eventsub-ws.js et api.js.
 *
 * @param {Streamer} streamer - Streamer (tel que lu en base)
 * @returns {Promise<string>} Access token utilisable
 */
export async function getValidAccessToken(streamer) {
  const now = Math.floor(Date.now() / 1000);

  if (!streamer.token_expires_at || now < streamer.token_expires_at - 60) {
    return streamer.access_token;
  }

  const tokens = await refreshAccessToken(streamer.refresh_token);
  const expiresAt = Math.floor(Date.now() / 1000) + tokens.expires_in;

  db.prepare(`
    UPDATE streamers SET access_token = ?, token_expires_at = ? WHERE id = ?
  `).run(tokens.access_token, expiresAt, streamer.id);

  // Garder l'objet en mémoire cohérent pour les appels suivants
  streamer.access_token = tokens.access_token;
  streamer.token_expires_at = expiresAt;

  return tokens.access_token;
}

/**
 * Récupère un streamer par son ID interne
 * 
 * @param {number} id - ID interne du streamer
 * @returns {Streamer|undefined} Le streamer ou undefined
 */
export function getStreamerById(id) {
  return db.prepare('SELECT * FROM streamers WHERE id = ?').get(id);
}

/**
 * Récupère un streamer par son twitch_id
 * 
 * @param {string} twitchId - ID Twitch du streamer
 * @returns {Streamer|undefined} Le streamer ou undefined
 */
export function getStreamerByTwitchId(twitchId) {
  return db.prepare('SELECT * FROM streamers WHERE twitch_id = ?').get(twitchId);
}

/**
 * Met à jour le reward_id lié au bingo pour un streamer
 * 
 * @param {number} streamerId - ID interne du streamer
 * @param {string} rewardId - ID de la récompense Twitch
 * @returns {void}
 */
export function setBingoRewardId(streamerId, rewardId) {
  db.prepare(`
    UPDATE streamers SET bingo_reward_id = ?, updated_at = unixepoch() WHERE id = ?
  `).run(rewardId, streamerId);
}

/**
 * Met à jour le session_id EventSub pour un streamer
 * 
 * @param {number} streamerId - ID interne du streamer
 * @param {string} sessionId - ID de session WebSocket EventSub
 * @returns {void}
 */
export function setEventSubSessionId(streamerId, sessionId) {
  db.prepare(`
    UPDATE streamers SET eventsub_session_id = ?, updated_at = unixepoch() WHERE id = ?
  `).run(sessionId, streamerId);
}
