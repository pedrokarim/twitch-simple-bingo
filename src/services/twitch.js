import { config } from '../config.js';
import db from '../database.js';

const TWITCH_AUTH_URL = 'https://id.twitch.tv/oauth2';
const TWITCH_API_URL = 'https://api.twitch.tv/helix';

/**
 * Génère l'URL d'autorisation OAuth Twitch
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

/**
 * Récupère les informations de l'utilisateur authentifié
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
 * Crée ou met à jour un streamer en base
 */
export function upsertStreamer(twitchUser, tokens) {
  const stmt = db.prepare(`
    INSERT INTO streamers (twitch_id, twitch_login, twitch_display_name, profile_image_url, access_token, refresh_token, token_expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch())
    ON CONFLICT(twitch_id) DO UPDATE SET
      twitch_login = excluded.twitch_login,
      twitch_display_name = excluded.twitch_display_name,
      profile_image_url = excluded.profile_image_url,
      access_token = excluded.access_token,
      refresh_token = excluded.refresh_token,
      token_expires_at = excluded.token_expires_at,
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
    expiresAt
  );

  return db.prepare('SELECT * FROM streamers WHERE twitch_id = ?').get(twitchUser.id);
}

/**
 * Récupère un streamer par son ID interne
 */
export function getStreamerById(id) {
  return db.prepare('SELECT * FROM streamers WHERE id = ?').get(id);
}

/**
 * Récupère un streamer par son twitch_id
 */
export function getStreamerByTwitchId(twitchId) {
  return db.prepare('SELECT * FROM streamers WHERE twitch_id = ?').get(twitchId);
}

/**
 * Met à jour le reward_id lié au bingo pour un streamer
 */
export function setBingoRewardId(streamerId, rewardId) {
  db.prepare(`
    UPDATE streamers SET bingo_reward_id = ?, updated_at = unixepoch() WHERE id = ?
  `).run(rewardId, streamerId);
}

/**
 * Met à jour le session_id EventSub pour un streamer
 */
export function setEventSubSessionId(streamerId, sessionId) {
  db.prepare(`
    UPDATE streamers SET eventsub_session_id = ?, updated_at = unixepoch() WHERE id = ?
  `).run(sessionId, streamerId);
}

/**
 * Récupère les récompenses de points de chaîne d'un streamer
 */
export async function getChannelRewards(accessToken, broadcasterId) {
  const response = await fetch(
    `${TWITCH_API_URL}/channel_points/custom_rewards?broadcaster_id=${broadcasterId}&only_manageable_rewards=true`,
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
 */
export async function createEventSubSubscription(accessToken, sessionId, broadcasterId) {
  const response = await fetch(`${TWITCH_API_URL}/eventsub/subscriptions`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Client-Id': config.twitch.clientId,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      type: 'channel.channel_points_custom_reward_redemption.add',
      version: '1',
      condition: {
        broadcaster_user_id: broadcasterId
      },
      transport: {
        method: 'websocket',
        session_id: sessionId
      }
    })
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.message || 'Échec de création de la subscription');
  }

  return response.json();
}

/**
 * Envoie un whisper (message privé) à un utilisateur
 * Note: L'utilisateur doit suivre le broadcaster ou le broadcaster doit être modérateur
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

  return response.json();
}

/**
 * Met à jour le statut d'une rédemption de récompense avec un message
 * Utilisé comme fallback si le whisper échoue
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

