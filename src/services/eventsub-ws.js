import WebSocket from 'ws';
import * as twitchService from './twitch.js';
import * as eventsService from './events.js';
import * as claimsService from './claims.js';
import * as pickerService from './picker.js';
import db from '../database.js';

const EVENTSUB_WS_URL = 'wss://eventsub.wss.twitch.tv/ws';

// Map des connexions WebSocket par streamer_id
const streamerConnections = new Map();

// Dernier état des subscriptions par streamer_id, exposé au dashboard pour
// diagnostiquer un module qui ne réagit pas (scope manquant, quota, etc.)
const subscriptionStatus = new Map();

/**
 * Types EventSub nécessaires au module Number Picker
 *
 * channel.chat.message est en version 1 et demande le scope user:read:chat ;
 * les prédictions demandent channel:read:predictions.
 */
const PICKER_SUBSCRIPTIONS = [
  'channel.prediction.begin',
  'channel.prediction.lock',
  'channel.prediction.end',
  'channel.chat.message'
];

/**
 * Indique si un streamer a besoin d'une connexion EventSub
 *
 * @param {Object} streamer - Ligne de la table streamers
 * @returns {boolean}
 */
function needsConnection(streamer) {
  return !!(streamer?.bingo_reward_id || streamer?.picker_enabled);
}

/**
 * Démarre une connexion WebSocket EventSub pour un streamer
 *
 * Une seule connexion par streamer porte à la fois les récompenses du bingo et
 * les événements du module picker.
 *
 * @param {number} streamerId
 * @returns {Promise<void>}
 */
export async function connectEventSub(streamerId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer) {
    throw new Error('Streamer introuvable');
  }

  // Ni récompense liée, ni module picker actif : rien à écouter
  if (!needsConnection(streamer)) {
    console.log(`[EventSub] Rien à écouter pour streamer ${streamerId}, connexion non nécessaire`);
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

    // Code 4003 = "connection unused" = aucune subscription active
    const currentStreamer = twitchService.getStreamerById(streamerId);
    if (code === 4003 && !needsConnection(currentStreamer)) {
      console.log(`[EventSub] Connexion fermée car inutilisée. Reconnexion désactivée.`);
      return;
    }

    // Réessayer seulement s'il y a encore quelque chose à écouter
    if (needsConnection(currentStreamer)) {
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
  const { id: sessionId } = session;

  console.log(`[EventSub] Session welcome pour streamer ${streamerId}, session_id: ${sessionId}`);

  // Sauvegarder le session_id
  twitchService.setEventSubSessionId(streamerId, sessionId);

  await createSubscriptions(streamerId, sessionId);
}

/**
 * Crée toutes les subscriptions dont le streamer a besoin
 *
 * Chaque subscription est indépendante : l'échec de l'une (scope manquant sur
 * un vieux token, par exemple) ne doit pas empêcher les autres de fonctionner.
 *
 * @param {number} streamerId
 * @param {string} sessionId - Session EventSub WebSocket
 * @returns {Promise<void>}
 */
async function createSubscriptions(streamerId, sessionId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer || !streamer.access_token) {
    console.warn(`[EventSub] Pas de token pour streamer ${streamerId}`);
    return;
  }

  let accessToken;
  try {
    accessToken = await twitchService.getValidAccessToken(streamer);
  } catch (err) {
    console.error(`[EventSub] Impossible de rafraîchir le token du streamer ${streamerId}:`, err.message);
    return;
  }

  const status = { ok: [], failed: {}, updatedAt: Math.floor(Date.now() / 1000) };

  /**
   * Crée une subscription en traitant le doublon comme un succès
   *
   * Twitch répond 409 quand la subscription existe déjà sur cette session :
   * c'est le cas après un simple désactiver/réactiver du module. L'abonnement
   * étant bien actif, le signaler comme une erreur serait mensonger.
   *
   * @param {string} type
   * @param {Object} condition
   */
  async function subscribe(type, condition) {
    try {
      await twitchService.createEventSubSubscriptionOfType(accessToken, sessionId, type, condition);
      status.ok.push(type);
      console.log(`[EventSub] Subscription ${type} créée pour streamer ${streamerId}`);
    } catch (err) {
      if (err.status === 409 || /already exists/i.test(err.message)) {
        status.ok.push(type);
        console.log(`[EventSub] Subscription ${type} déjà active pour streamer ${streamerId}`);
        return;
      }
      status.failed[type] = err.message;
      console.error(`[EventSub] Erreur subscription ${type} (streamer ${streamerId}):`, err.message);
    }
  }

  // --- Bingo : récompense de points de chaîne ---
  if (streamer.bingo_reward_id) {
    await subscribe(
      'channel.channel_points_custom_reward_redemption.add',
      { broadcaster_user_id: streamer.twitch_id }
    );
  }

  // --- Picker : prédictions + chat ---
  if (streamer.picker_enabled) {
    for (const type of PICKER_SUBSCRIPTIONS) {
      // channel.chat.message exige aussi user_id (l'utilisateur qui lit le chat)
      const condition = type === 'channel.chat.message'
        ? { broadcaster_user_id: streamer.twitch_id, user_id: streamer.twitch_id }
        : { broadcaster_user_id: streamer.twitch_id };

      await subscribe(type, condition);
    }
  }

  subscriptionStatus.set(streamerId, status);
}

/**
 * Supprime chez Twitch les subscriptions du module picker
 *
 * Appelé quand le streamer désactive le module : sans ça les abonnements
 * restent actifs côté Twitch et continuent de consommer le quota.
 *
 * @param {number} streamerId
 * @returns {Promise<number>} Nombre de subscriptions supprimées
 */
export async function removePickerSubscriptions(streamerId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer?.access_token) return 0;

  let accessToken;
  try {
    accessToken = await twitchService.getValidAccessToken(streamer);
  } catch (err) {
    console.error(`[EventSub] Token indisponible pour nettoyer streamer ${streamerId}:`, err.message);
    return 0;
  }

  let removed = 0;

  try {
    const subscriptions = await twitchService.listEventSubSubscriptions(accessToken);

    for (const sub of subscriptions) {
      if (!PICKER_SUBSCRIPTIONS.includes(sub.type)) continue;
      if (sub.condition?.broadcaster_user_id !== streamer.twitch_id) continue;

      await twitchService.deleteEventSubSubscription(accessToken, sub.id);
      removed++;
    }

    console.log(`[EventSub] ${removed} subscription(s) picker supprimée(s) pour streamer ${streamerId}`);
  } catch (err) {
    console.error(`[EventSub] Erreur nettoyage subscriptions (streamer ${streamerId}):`, err.message);
  }

  // Le statut affiché ne doit plus mentionner les abonnements retirés
  const status = subscriptionStatus.get(streamerId);
  if (status) {
    status.ok = status.ok.filter(t => !PICKER_SUBSCRIPTIONS.includes(t));
    for (const type of PICKER_SUBSCRIPTIONS) delete status.failed[type];
  }

  return removed;
}

/**
 * Retourne l'état des subscriptions d'un streamer (diagnostic dashboard)
 *
 * @param {number} streamerId
 * @returns {{connected: boolean, ok: string[], failed: Object, updatedAt: number|null}}
 */
export function getSubscriptionStatus(streamerId) {
  const status = subscriptionStatus.get(streamerId);
  return {
    connected: streamerConnections.has(streamerId),
    ok: status?.ok || [],
    failed: status?.failed || {},
    updatedAt: status?.updatedAt || null
  };
}

/**
 * Force la recréation des subscriptions (après activation d'un module)
 *
 * Si le streamer est déjà connecté on réutilise sa session EventSub, sinon on
 * ouvre une nouvelle connexion.
 *
 * @param {number} streamerId
 * @returns {Promise<void>}
 */
export async function refreshSubscriptions(streamerId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer) throw new Error('Streamer introuvable');

  if (streamerConnections.has(streamerId) && streamer.eventsub_session_id) {
    await createSubscriptions(streamerId, streamer.eventsub_session_id);
    return;
  }

  await connectEventSub(streamerId);
}

/**
 * Gère une notification d'événement
 */
async function handleNotification(payload, streamerId) {
  const { subscription, event } = payload;

  switch (subscription.type) {
    case 'channel.channel_points_custom_reward_redemption.add':
      await handleRewardRedemption(event, streamerId);
      break;

    case 'channel.prediction.begin':
      handlePredictionBegin(event, streamerId);
      break;

    case 'channel.prediction.lock':
      handlePredictionLock(event, streamerId);
      break;

    case 'channel.prediction.end':
      handlePredictionEnd(event, streamerId);
      break;

    case 'channel.chat.message':
      handleChatMessage(event, streamerId);
      break;
  }
}

// ============================================
// MODULE NUMBER PICKER
// ============================================

/**
 * Diffuse un message à tous les clients branchés sur une session de picking
 *
 * @param {number} sessionId
 * @param {Object} message
 * @returns {void}
 */
function broadcastPicker(sessionId, message) {
  if (global.broadcastFunction) {
    global.broadcastFunction(`picker:${sessionId}`, message);
  }
}

/**
 * Une prédiction démarre : on ouvre une session de collecte
 *
 * @param {Object} event - Payload channel.prediction.begin
 * @param {number} streamerId
 */
function handlePredictionBegin(event, streamerId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer?.picker_enabled) return;

  if (!streamer.picker_auto_start) {
    console.log(`[Picker] Prédiction détectée mais démarrage auto désactivé (streamer ${streamerId})`);
    return;
  }

  // Une session déjà ouverte ne doit pas être écrasée
  const active = pickerService.getActiveSession(streamerId);
  if (active) {
    console.log(`[Picker] Session ${active.id} déjà en cours, prédiction ignorée`);
    return;
  }

  const session = pickerService.createSession(streamerId, {
    predictionId: event.id,
    predictionTitle: event.title,
    name: event.title
  });

  console.log(`[Picker] Session ${session.id} ouverte par la prédiction "${event.title}"`);

  broadcastPicker(session.id, {
    type: 'picker_session_started',
    data: pickerService.getSessionState(session.id)
  });

  // Notifier la page live du streamer, qui n'a pas encore l'ID de session
  if (global.broadcastFunction) {
    global.broadcastFunction(`picker-channel:${streamer.twitch_login.toLowerCase()}`, {
      type: 'picker_session_started',
      data: { sessionId: session.id }
    });
  }
}

/**
 * La prédiction est verrouillée : plus aucun numéro n'est accepté
 *
 * @param {Object} event - Payload channel.prediction.lock
 * @param {number} streamerId
 */
function handlePredictionLock(event, streamerId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer?.picker_enabled) return;

  const session = pickerService.getSessionByPredictionId(streamerId, event.id)
    || pickerService.getActiveSession(streamerId);

  if (!session || session.status !== 'collecting') return;

  pickerService.lockSession(session.id);
  console.log(`[Picker] Session ${session.id} verrouillée par la prédiction`);

  broadcastPicker(session.id, {
    type: 'picker_locked',
    data: pickerService.getSessionState(session.id)
  });
}

/**
 * La prédiction est résolue : on termine la session et on affiche le récap
 *
 * @param {Object} event - Payload channel.prediction.end
 * @param {number} streamerId
 */
function handlePredictionEnd(event, streamerId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer?.picker_enabled) return;

  const session = pickerService.getSessionByPredictionId(streamerId, event.id)
    || pickerService.getActiveSession(streamerId);

  if (!session || session.status === 'ended') return;

  pickerService.endSession(session.id);
  console.log(`[Picker] Session ${session.id} terminée par la prédiction`);

  broadcastPicker(session.id, {
    type: 'picker_ended',
    data: pickerService.getSessionState(session.id)
  });
}

/**
 * Un message de chat arrive : on regarde si c'est un numéro à réserver
 *
 * @param {Object} event - Payload channel.chat.message
 * @param {number} streamerId
 */
function handleChatMessage(event, streamerId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer?.picker_enabled) return;

  const session = pickerService.getActiveSession(streamerId);
  if (!session || session.status !== 'collecting') return;

  const text = event.message?.text ?? '';
  const number = pickerService.extractNumber(text);
  if (number === null) return;

  let result;
  try {
    result = pickerService.tryReserve(
      session.id,
      number,
      event.chatter_user_id,
      event.chatter_user_login,
      event.chatter_user_name
    );
  } catch (err) {
    // La session a pu se verrouiller entre les deux lectures
    return;
  }

  // Les rejets discrets (son propre numéro, hors bornes) ne polluent pas l'overlay
  if (result.type === 'rejected' && result.reason !== 'taken') return;

  broadcastPicker(session.id, {
    type: 'picker_number',
    data: {
      event: result,
      state: pickerService.getSessionState(session.id)
    }
  });
}

// ============================================
// MODULE BINGO (récompenses de points de chaîne)
// ============================================

/**
 * Gère une utilisation de récompense
 */
async function handleRewardRedemption(event, streamerId) {
  const { broadcaster_user_id, user_id, user_name, reward, id: redemption_id } = event;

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
      const accessToken = await twitchService.getValidAccessToken(streamer);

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
        const accessToken = await twitchService.getValidAccessToken(streamer);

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

// ============================================
// CYCLE DE VIE
// ============================================

/**
 * Démarre les connexions EventSub pour tous les streamers actifs
 */
export function startAllConnections() {
  const streamers = db.prepare(`
    SELECT id, bingo_reward_id, picker_enabled
    FROM streamers
    WHERE access_token IS NOT NULL
      AND (bingo_reward_id IS NOT NULL OR picker_enabled = 1)
  `).all();

  console.log(`[EventSub] Démarrage des connexions pour ${streamers.length} streamer(s)...`);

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
  subscriptionStatus.delete(streamerId);
}
