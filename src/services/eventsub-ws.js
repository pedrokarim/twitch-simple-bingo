import WebSocket from 'ws';
import { config } from '../config.js';
import * as twitchService from './twitch.js';
import * as eventsService from './events.js';
import * as claimsService from './claims.js';
import db from '../database.js';

const EVENTSUB_WS_URL = 'wss://eventsub.wss.twitch.tv/ws';

// Map des connexions WebSocket par streamer_id
const streamerConnections = new Map();

/**
 * Démarre une connexion WebSocket EventSub pour un streamer
 */
export async function connectEventSub(streamerId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer) {
    throw new Error('Streamer introuvable');
  }

  // Si pas de reward_id configuré, ne pas se connecter (pas besoin)
  if (!streamer.bingo_reward_id) {
    console.log(`[EventSub] Pas de récompense liée pour streamer ${streamerId}, connexion non nécessaire`);
    return;
  }

  // Si déjà connecté, ne pas reconnecter
  if (streamerConnections.has(streamerId)) {
    console.log(`[EventSub] Déjà connecté pour streamer ${streamerId}`);
    return;
  }

  console.log(`[EventSub] Connexion pour streamer ${streamerId}...`);

  const ws = new WebSocket(EVENTSUB_WS_URL);

  ws.on('open', () => {
    console.log(`[EventSub] WebSocket ouvert pour streamer ${streamerId}`);
  });

  ws.on('message', async (data) => {
    try {
      const message = JSON.parse(data.toString());
      await handleMessage(message, streamerId, ws);
    } catch (err) {
      console.error(`[EventSub] Erreur traitement message:`, err);
    }
  });

  ws.on('error', (err) => {
    console.error(`[EventSub] Erreur WebSocket pour streamer ${streamerId}:`, err);
  });

  ws.on('close', (code, reason) => {
    console.log(`[EventSub] WebSocket fermé pour streamer ${streamerId} (${code}): ${reason}`);
    streamerConnections.delete(streamerId);

    // Code 4003 = "connection unused" = pas de subscription active
    // Si c'est le cas et qu'on n'a pas de reward_id, ne pas se reconnecter
    const currentStreamer = twitchService.getStreamerById(streamerId);
    if (code === 4003 && !currentStreamer?.bingo_reward_id) {
      console.log(`[EventSub] Connexion fermée car inutilisée (pas de récompense liée). Reconnexion désactivée.`);
      return;
    }

    // Réessayer de se connecter après 5 secondes seulement si on a un reward_id
    if (currentStreamer?.bingo_reward_id) {
      setTimeout(() => {
        console.log(`[EventSub] Tentative de reconnexion pour streamer ${streamerId}...`);
        connectEventSub(streamerId).catch(console.error);
      }, 5000);
    }
  });

  streamerConnections.set(streamerId, ws);
}

/**
 * Gère les messages reçus du WebSocket
 */
async function handleMessage(message, streamerId, ws) {
  const { metadata, payload } = message;

  switch (metadata.message_type) {
    case 'session_welcome':
      await handleSessionWelcome(payload.session, streamerId);
      break;

    case 'session_keepalive':
      // Juste maintenir la connexion, rien à faire
      break;

    case 'notification':
      await handleNotification(payload, streamerId);
      break;

    case 'session_reconnect':
      console.log(`[EventSub] Reconnexion demandée pour streamer ${streamerId}`);
      // Fermer et rouvrir la connexion
      ws.close();
      setTimeout(() => connectEventSub(streamerId), 1000);
      break;

    default:
      console.log(`[EventSub] Message type inconnu: ${metadata.message_type}`);
  }
}

/**
 * Gère le message de bienvenue avec le session_id
 */
async function handleSessionWelcome(session, streamerId) {
  const { id: sessionId, status } = session;

  console.log(`[EventSub] Session welcome pour streamer ${streamerId}, session_id: ${sessionId}`);

  // Sauvegarder le session_id
  twitchService.setEventSubSessionId(streamerId, sessionId);

  // Créer la subscription si le streamer a un reward_id configuré
  const streamer = twitchService.getStreamerById(streamerId);
  if (streamer.bingo_reward_id) {
    await createSubscription(streamerId, sessionId);
  }
}

/**
 * Crée une subscription EventSub pour un streamer
 */
async function createSubscription(streamerId, sessionId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer || !streamer.access_token) {
    console.warn(`[EventSub] Pas de token pour streamer ${streamerId}`);
    return;
  }

  try {
    // Vérifier si le token est expiré et le rafraîchir si nécessaire
    const now = Math.floor(Date.now() / 1000);
    if (streamer.token_expires_at && now >= streamer.token_expires_at - 60) {
      console.log(`[EventSub] Rafraîchissement du token pour streamer ${streamerId}`);
      const tokens = await twitchService.refreshAccessToken(streamer.refresh_token);
      const expiresAt = Math.floor(Date.now() / 1000) + tokens.expires_in;
      db.prepare(`
        UPDATE streamers SET access_token = ?, token_expires_at = ? WHERE id = ?
      `).run(tokens.access_token, expiresAt, streamerId);
      streamer.access_token = tokens.access_token;
    }

    const result = await twitchService.createEventSubSubscription(
      streamer.access_token,
      sessionId,
      streamer.twitch_id
    );

    console.log(`[EventSub] Subscription créée pour streamer ${streamerId}:`, result.data?.[0]?.id);
  } catch (err) {
    console.error(`[EventSub] Erreur création subscription pour streamer ${streamerId}:`, err.message);
  }
}

/**
 * Gère une notification d'événement
 */
async function handleNotification(payload, streamerId) {
  const { subscription, event } = payload;

  if (subscription.type === 'channel.channel_points_custom_reward_redemption.add') {
    await handleRewardRedemption(event, streamerId);
  }
}

/**
 * Gère une utilisation de récompense
 */
async function handleRewardRedemption(event, streamerId) {
  const { broadcaster_user_id, user_id, user_login, user_name, reward, id: redemption_id } = event;

  const streamer = twitchService.getStreamerById(streamerId);

  // Filtrer par reward_id si configuré
  if (streamer.bingo_reward_id && reward.id !== streamer.bingo_reward_id) {
    console.log(`[EventSub] Récompense ignorée (ID différent): ${reward.title}`);
    return;
  }

  console.log(`[EventSub] Récompense "${reward.title}" utilisée par ${user_name} (${user_id})`);

  const activeEvent = eventsService.getActiveEvent(streamerId);
  if (!activeEvent) {
    console.warn(`[EventSub] Pas d'événement actif pour streamer ${streamerId}`);
    return;
  }

  try {
    // Attribuer un numéro
    const result = claimsService.assignNumber(activeEvent.id, user_id, user_name);

    console.log(`[EventSub] Numéro ${result.number} attribué à ${user_name}`);
    console.log(`[EventSub] Lien de claim: ${result.claimUrl}`);

    // Envoyer le lien par whisper (message privé)
    try {
      // Vérifier si le token est expiré
      const now = Math.floor(Date.now() / 1000);
      let accessToken = streamer.access_token;

      if (streamer.token_expires_at && now >= streamer.token_expires_at - 60) {
        const tokens = await twitchService.refreshAccessToken(streamer.refresh_token);
        const expiresAt = Math.floor(Date.now() / 1000) + tokens.expires_in;
        db.prepare(`
          UPDATE streamers SET access_token = ?, token_expires_at = ? WHERE id = ?
        `).run(tokens.access_token, expiresAt, streamerId);
        accessToken = tokens.access_token;
      }

      const whisperMessage = `🎲 Bingo ! Tu as reçu le numéro ${result.number} !\n\nClique ici pour confirmer ta place :\n${result.claimUrl}\n\n⏰ Tu as ${Math.floor(result.expiresIn / 60)} minutes pour confirmer.`;

      await twitchService.sendWhisper(
        accessToken,
        streamer.twitch_id,
        user_id,
        whisperMessage
      );

      console.log(`[EventSub] Whisper envoyé à ${user_name}`);
    } catch (whisperErr) {
      // Fallback : répondre à la récompense avec le lien
      console.warn(`[EventSub] Whisper échoué pour ${user_name}:`, whisperErr.message);
      console.log(`[EventSub] Tentative fallback via réponse récompense...`);

      try {
        // Message court pour la réponse de récompense (max 500 caractères)
        const redemptionMessage = `🎲 Numéro ${result.number} ! Lien: ${result.claimUrl}`;

        await twitchService.updateRedemptionStatus(
          accessToken,
          broadcaster_user_id,
          reward.id,
          redemption_id,
          'FULFILLED',
          redemptionMessage
        );

        console.log(`[EventSub] Réponse récompense envoyée à ${user_name} (fallback)`);
      } catch (redemptionErr) {
        // Si même le fallback échoue, on log juste l'erreur
        console.error(`[EventSub] Fallback échoué pour ${user_name}:`, redemptionErr.message);
        console.warn(`[EventSub] ⚠️ Lien de claim (à envoyer manuellement): ${result.claimUrl}`);
        console.warn(`[EventSub] Utilisateur: ${user_name} (${user_id})`);
      }
    }

    // Notifier via WebSocket interne (pour le dashboard)
    if (global.broadcastFunction) {
      const grid = claimsService.getEventGrid(activeEvent.id);
      global.broadcastFunction(activeEvent.id, { type: 'grid_update', data: grid });
    }
  } catch (err) {
    console.error(`[EventSub] Erreur attribution numéro:`, err.message);
  }
}

/**
 * Démarre les connexions EventSub pour tous les streamers actifs
 */
export function startAllConnections() {
  const streamers = db.prepare(`
    SELECT id, bingo_reward_id 
    FROM streamers 
    WHERE access_token IS NOT NULL AND bingo_reward_id IS NOT NULL
  `).all();

  console.log(`[EventSub] Démarrage des connexions pour ${streamers.length} streamer(s) avec récompense liée...`);

  for (const streamer of streamers) {
    connectEventSub(streamer.id).catch(err => {
      console.error(`[EventSub] Erreur connexion streamer ${streamer.id}:`, err);
    });
  }
}

/**
 * Déconnecte un streamer
 */
export function disconnectStreamer(streamerId) {
  const ws = streamerConnections.get(streamerId);
  if (ws) {
    ws.close();
    streamerConnections.delete(streamerId);
  }
}

