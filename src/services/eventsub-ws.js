import WebSocket from 'ws';
import * as twitchService from './twitch.js';
import * as eventsService from './events.js';
import * as claimsService from './claims.js';
import * as pickerService from './picker.js';
import * as wheelService from './wheel.js';
import db from '../database.js';

const EVENTSUB_WS_URL = 'wss://eventsub.wss.twitch.tv/ws';

/**
 * Délai maximum pour établir la connexion avant de la considérer perdue
 *
 * Un socket bloqué en CONNECTING n'émet ni 'open' ni 'close' : sans ce garde-fou
 * son entrée resterait indéfiniment dans streamerConnections et bloquerait
 * toute reconnexion ultérieure.
 */
const CONNECT_TIMEOUT_MS = 15000;

/** Marge ajoutée au keepalive annoncé par Twitch avant de déclarer la session morte */
const KEEPALIVE_GRACE_MS = 5000;

/** Valeur de repli si session_welcome n'annonce pas de keepalive */
const DEFAULT_KEEPALIVE_SECONDS = 10;

/** Backoff de reconnexion (exponentiel, borné) */
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 60000;

/** Temps laissé à une nouvelle connexion pour recevoir son welcome et s'abonner */
const SUBSCRIBE_TIMEOUT_MS = 20000;

/**
 * Connexions EventSub par streamer_id
 *
 * @typedef {Object} EventSubConnection
 * @property {WebSocket} ws
 * @property {string|null} sessionId - Renseigné à la réception du welcome
 * @property {number} attempt - Numéro de tentative, pour le backoff
 * @property {boolean} superseded - Connexion volontairement remplacée
 * @property {boolean} inherited - Ouverte via un reconnect_url Twitch
 * @property {number} keepaliveMs
 * @property {NodeJS.Timeout|null} keepaliveTimer
 * @property {NodeJS.Timeout|null} connectTimer
 * @property {{promise: Promise<Object|null>, resolve: Function, reject: Function}} subscribed
 */
const streamerConnections = new Map();

// Dernier état des subscriptions par streamer_id, exposé au dashboard pour
// diagnostiquer un module qui ne réagit pas (scope manquant, quota, etc.)
const subscriptionStatus = new Map();

/**
 * Types EventSub nécessaires à chaque module activable
 *
 * channel.chat.message est en version 1 et demande le scope user:read:chat ;
 * les prédictions demandent channel:read:predictions. Plusieurs modules
 * partagent les mêmes types : un abonnement n'est créé qu'une fois.
 */
const MODULE_SUBSCRIPTIONS = {
  picker: [
    'channel.prediction.begin',
    'channel.prediction.lock',
    'channel.prediction.end',
    'channel.chat.message'
  ],
  // progress porte les plus gros parieurs au fil de l'eau : on en voit ainsi
  // davantage que les seuls présents dans l'événement de fin.
  wheel: [
    'channel.prediction.begin',
    'channel.prediction.progress',
    'channel.prediction.lock',
    'channel.prediction.end',
    'channel.chat.message'
  ]
};

const ALL_MODULE_TYPES = new Set(Object.values(MODULE_SUBSCRIPTIONS).flat());

/**
 * Types EventSub dont les modules activés d'un streamer ont besoin
 *
 * @param {Object} streamer - Ligne de la table streamers
 * @returns {Set<string>}
 */
function requiredModuleTypes(streamer) {
  const types = new Set();
  if (streamer?.picker_enabled) MODULE_SUBSCRIPTIONS.picker.forEach(t => types.add(t));
  if (streamer?.wheel_enabled) MODULE_SUBSCRIPTIONS.wheel.forEach(t => types.add(t));
  return types;
}

/**
 * Indique si un streamer a besoin d'une connexion EventSub
 *
 * @param {Object} streamer - Ligne de la table streamers
 * @returns {boolean}
 */
function needsConnection(streamer) {
  return !!(streamer?.bingo_reward_id || streamer?.picker_enabled || streamer?.wheel_enabled);
}

/**
 * Reconnaît l'erreur Twitch signalant une session WebSocket morte
 *
 * Twitch répond 400 « websocket transport session does not exist or has already
 * disconnected » quand on s'abonne sur un session_id périmé. C'est le signe
 * qu'il faut rouvrir une connexion, pas que l'abonnement est invalide.
 *
 * @param {Error} err
 * @returns {boolean}
 */
function isDeadSessionError(err) {
  return /session does not exist|already disconnected/i.test(err?.message || '');
}

/**
 * Petite promesse externalisée, résolue quand les subscriptions sont créées
 *
 * @returns {{promise: Promise<any>, resolve: Function, reject: Function}}
 */
function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Personne n'attend forcément le résultat : éviter un unhandled rejection
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/**
 * @param {EventSubConnection} conn
 */
function clearConnectionTimers(conn) {
  clearTimeout(conn.connectTimer);
  clearTimeout(conn.keepaliveTimer);
  conn.connectTimer = null;
  conn.keepaliveTimer = null;
}

/**
 * Retourne la connexion d'un streamer seulement si sa session est utilisable
 *
 * La simple présence d'une entrée dans la map ne prouve rien : le socket peut
 * être encore en cours d'ouverture, ou son session_welcome pas encore arrivé.
 *
 * @param {number} streamerId
 * @returns {EventSubConnection|null}
 */
function getLiveConnection(streamerId) {
  const conn = streamerConnections.get(streamerId);
  if (!conn || !conn.sessionId) return null;
  if (conn.ws.readyState !== WebSocket.OPEN) return null;
  return conn;
}

/**
 * Réarme le chien de garde : Twitch envoie un keepalive à intervalle fixe,
 * son absence signifie que la session est morte même si le socket TCP tient.
 *
 * @param {EventSubConnection} conn
 * @param {number} streamerId
 */
function armKeepalive(conn, streamerId) {
  clearTimeout(conn.keepaliveTimer);
  conn.keepaliveTimer = setTimeout(() => {
    console.warn(`[EventSub] Aucun message depuis ${conn.keepaliveMs}ms (streamer ${streamerId}), session considérée morte`);
    conn.ws.terminate();
  }, conn.keepaliveMs);
}

/**
 * Met une connexion hors service sans déclencher de reconnexion automatique
 *
 * @param {number} streamerId
 * @param {EventSubConnection} conn
 */
function retireConnection(streamerId, conn) {
  conn.superseded = true;
  clearConnectionTimers(conn);

  if (streamerConnections.get(streamerId) === conn) {
    streamerConnections.delete(streamerId);
  }

  conn.subscribed.reject(new Error('Connexion EventSub remplacée'));

  try {
    conn.ws.terminate();
  } catch {
    // Socket déjà fermé
  }
}

/**
 * Ouvre une connexion WebSocket EventSub et branche son cycle de vie
 *
 * @param {number} streamerId
 * @param {string} url - URL Twitch, ou reconnect_url lors d'une migration
 * @param {number} attempt - Tentative courante (backoff)
 * @param {boolean} [inherited=false] - true si Twitch transfère les abonnements
 * @returns {EventSubConnection}
 */
function openConnection(streamerId, url, attempt, inherited = false) {
  console.log(`[EventSub] Connexion pour streamer ${streamerId} (tentative ${attempt})...`);

  const ws = new WebSocket(url);

  /** @type {EventSubConnection} */
  const conn = {
    ws,
    sessionId: null,
    attempt,
    superseded: false,
    inherited,
    keepaliveMs: DEFAULT_KEEPALIVE_SECONDS * 1000 + KEEPALIVE_GRACE_MS,
    keepaliveTimer: null,
    connectTimer: null,
    subscribed: createDeferred()
  };

  streamerConnections.set(streamerId, conn);

  conn.connectTimer = setTimeout(() => {
    console.warn(`[EventSub] Connexion non établie après ${CONNECT_TIMEOUT_MS}ms (streamer ${streamerId})`);
    ws.terminate();
  }, CONNECT_TIMEOUT_MS);

  ws.on('open', () => {
    clearTimeout(conn.connectTimer);
    conn.connectTimer = null;
    console.log(`[EventSub] WebSocket ouvert pour streamer ${streamerId}`);
    armKeepalive(conn, streamerId);
  });

  ws.on('message', async (data) => {
    armKeepalive(conn, streamerId);
    try {
      const message = JSON.parse(data.toString());
      await handleMessage(message, streamerId, conn);
    } catch (err) {
      console.error('[EventSub] Erreur traitement message:', err);
    }
  });

  ws.on('error', (err) => {
    console.error(`[EventSub] Erreur WebSocket pour streamer ${streamerId}:`, err.message);
  });

  ws.on('close', (code, reason) => {
    handleClose(streamerId, conn, code, reason);
  });

  return conn;
}

/**
 * Nettoie et reprogramme une reconnexion après la fermeture d'un socket
 *
 * @param {number} streamerId
 * @param {EventSubConnection} conn
 * @param {number} code
 * @param {Buffer} reason
 */
function handleClose(streamerId, conn, code, reason) {
  clearConnectionTimers(conn);
  console.log(`[EventSub] WebSocket fermé pour streamer ${streamerId} (${code}): ${reason}`);

  conn.subscribed.reject(new Error(`Connexion EventSub fermée (${code})`));

  // Connexion déjà remplacée : la nouvelle a pris sa place dans la map et
  // gère sa propre reconnexion, il n'y a rien à faire ici.
  if (conn.superseded) return;

  if (streamerConnections.get(streamerId) === conn) {
    streamerConnections.delete(streamerId);
  }

  // La session est morte : son id ne doit plus jamais servir à s'abonner.
  // On ne touche pas à la base si une connexion plus récente y a déjà écrit.
  const stored = twitchService.getStreamerById(streamerId)?.eventsub_session_id;
  if (!conn.sessionId || stored === conn.sessionId) {
    twitchService.setEventSubSessionId(streamerId, null);
  }

  const currentStreamer = twitchService.getStreamerById(streamerId);
  if (!needsConnection(currentStreamer)) {
    console.log(`[EventSub] Plus rien à écouter pour streamer ${streamerId}, reconnexion désactivée`);
    return;
  }

  const attempt = conn.attempt + 1;
  const delay = Math.min(RECONNECT_BASE_MS * 2 ** (attempt - 1), RECONNECT_MAX_MS);
  console.log(`[EventSub] Reconnexion dans ${delay}ms pour streamer ${streamerId}`);

  setTimeout(() => {
    // Une reconnexion manuelle a pu prendre les devants entre-temps
    if (streamerConnections.has(streamerId)) return;
    if (!needsConnection(twitchService.getStreamerById(streamerId))) return;
    openConnection(streamerId, EVENTSUB_WS_URL, attempt);
  }, delay);
}

/**
 * Démarre une connexion WebSocket EventSub pour un streamer
 *
 * Une seule connexion par streamer porte à la fois les récompenses du bingo et
 * les événements du module picker.
 *
 * @param {number} streamerId
 * @param {{force?: boolean}} [options] - force: remplace la connexion existante
 * @returns {Promise<EventSubConnection|null>} null si le streamer n'a rien à écouter
 */
export async function connectEventSub(streamerId, { force = false } = {}) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer) {
    throw new Error('Streamer introuvable');
  }

  // Ni récompense liée, ni module picker actif : rien à écouter
  if (!needsConnection(streamer)) {
    console.log(`[EventSub] Rien à écouter pour streamer ${streamerId}, connexion non nécessaire`);
    return null;
  }

  const existing = streamerConnections.get(streamerId);
  if (existing) {
    const alive = existing.ws.readyState === WebSocket.CONNECTING
      || existing.ws.readyState === WebSocket.OPEN;

    if (alive && !force) {
      console.log(`[EventSub] Déjà connecté pour streamer ${streamerId}`);
      return existing;
    }

    console.log(`[EventSub] Remplacement de la connexion existante (streamer ${streamerId})`);
    retireConnection(streamerId, existing);
  }

  return openConnection(streamerId, EVENTSUB_WS_URL, 0);
}

/**
 * Gère les messages reçus du WebSocket
 *
 * @param {Object} message
 * @param {number} streamerId
 * @param {EventSubConnection} conn
 */
async function handleMessage(message, streamerId, conn) {
  const { metadata, payload } = message;

  switch (metadata.message_type) {
    case 'session_welcome':
      await handleSessionWelcome(payload.session, streamerId, conn);
      break;

    case 'session_keepalive':
      // Le chien de garde est déjà réarmé à chaque message reçu
      break;

    case 'notification':
      await handleNotification(payload, streamerId);
      break;

    case 'session_reconnect':
      handleSessionReconnect(payload.session, streamerId, conn);
      break;

    case 'revocation':
      console.warn(`[EventSub] Abonnement révoqué (streamer ${streamerId}): ${payload.subscription?.type} — ${payload.subscription?.status}`);
      break;

    default:
      console.log(`[EventSub] Message type inconnu: ${metadata.message_type}`);
  }
}

/**
 * Migre vers la nouvelle URL fournie par Twitch
 *
 * Twitch transfère lui-même les abonnements sur la nouvelle session : il ne
 * faut pas les recréer. L'ancien socket ne se ferme qu'une fois le nouveau
 * accueilli, et il est marqué « remplacé » pour ne pas déclencher une
 * reconnexion concurrente.
 *
 * @param {Object} session - payload.session du message session_reconnect
 * @param {number} streamerId
 * @param {EventSubConnection} conn
 */
function handleSessionReconnect(session, streamerId, conn) {
  const url = session?.reconnect_url || EVENTSUB_WS_URL;
  console.log(`[EventSub] Migration demandée par Twitch pour streamer ${streamerId}`);

  conn.superseded = true;
  clearConnectionTimers(conn);

  const next = openConnection(streamerId, url, 0, true);

  next.subscribed.promise
    .catch(() => {})
    .then(() => {
      try {
        conn.ws.close();
      } catch {
        // Socket déjà fermé
      }
    });
}

/**
 * Gère le message de bienvenue avec le session_id
 *
 * @param {Object} session
 * @param {number} streamerId
 * @param {EventSubConnection} conn
 */
async function handleSessionWelcome(session, streamerId, conn) {
  const { id: sessionId } = session;
  const keepalive = session.keepalive_timeout_seconds || DEFAULT_KEEPALIVE_SECONDS;

  conn.sessionId = sessionId;
  conn.attempt = 0;
  conn.keepaliveMs = keepalive * 1000 + KEEPALIVE_GRACE_MS;
  armKeepalive(conn, streamerId);

  console.log(`[EventSub] Session welcome pour streamer ${streamerId}, session_id: ${sessionId} (keepalive ${keepalive}s)`);

  // Sauvegarder le session_id
  twitchService.setEventSubSessionId(streamerId, sessionId);

  if (conn.inherited) {
    console.log(`[EventSub] Abonnements transférés par Twitch pour streamer ${streamerId}`);
    conn.subscribed.resolve(subscriptionStatus.get(streamerId) || null);
    return;
  }

  try {
    conn.subscribed.resolve(await createSubscriptions(streamerId, sessionId));
  } catch (err) {
    conn.subscribed.reject(err);
  }
}

/**
 * Crée toutes les subscriptions dont le streamer a besoin
 *
 * Chaque subscription est indépendante : l'échec de l'une (scope manquant sur
 * un vieux token, par exemple) ne doit pas empêcher les autres de fonctionner.
 *
 * @param {number} streamerId
 * @param {string} sessionId - Session EventSub WebSocket
 * @returns {Promise<Object|null>} Statut des abonnements, null si indisponible
 */
async function createSubscriptions(streamerId, sessionId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer || !streamer.access_token) {
    console.warn(`[EventSub] Pas de token pour streamer ${streamerId}`);
    return null;
  }

  let accessToken;
  try {
    accessToken = await twitchService.getValidAccessToken(streamer);
  } catch (err) {
    console.error(`[EventSub] Impossible de rafraîchir le token du streamer ${streamerId}:`, err.message);
    return null;
  }

  const status = { ok: [], failed: {}, sessionLost: false, updatedAt: Math.floor(Date.now() / 1000) };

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
      // Session périmée : inutile d'insister sur les types suivants, l'appelant
      // doit rouvrir une connexion.
      if (isDeadSessionError(err)) status.sessionLost = true;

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

  // --- Picker et Wheel : prédictions + chat ---
  for (const type of requiredModuleTypes(streamer)) {
    // Session périmée : inutile d'insister, l'appelant va rouvrir une connexion
    if (status.sessionLost) break;

    // channel.chat.message exige aussi user_id (l'utilisateur qui lit le chat)
    const condition = type === 'channel.chat.message'
      ? { broadcaster_user_id: streamer.twitch_id, user_id: streamer.twitch_id }
      : { broadcaster_user_id: streamer.twitch_id };

    await subscribe(type, condition);
  }

  subscriptionStatus.set(streamerId, status);
  return status;
}

/**
 * Supprime chez Twitch les subscriptions dont plus aucun module n'a besoin
 *
 * Appelé quand le streamer désactive un module : sans ça les abonnements
 * restent actifs côté Twitch et continuent de consommer le quota. Un type
 * encore utilisé par un autre module activé (le chat, par exemple) est gardé.
 *
 * @param {number} streamerId
 * @returns {Promise<number>} Nombre de subscriptions supprimées
 */
export async function pruneModuleSubscriptions(streamerId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer?.access_token) return 0;

  let accessToken;
  try {
    accessToken = await twitchService.getValidAccessToken(streamer);
  } catch (err) {
    console.error(`[EventSub] Token indisponible pour nettoyer streamer ${streamerId}:`, err.message);
    return 0;
  }

  const stillNeeded = requiredModuleTypes(streamer);
  const isUnused = type => ALL_MODULE_TYPES.has(type) && !stillNeeded.has(type);

  let removed = 0;

  try {
    const subscriptions = await twitchService.listEventSubSubscriptions(accessToken);

    for (const sub of subscriptions) {
      if (!isUnused(sub.type)) continue;
      if (sub.condition?.broadcaster_user_id !== streamer.twitch_id) continue;

      await twitchService.deleteEventSubSubscription(accessToken, sub.id);
      removed++;
    }

    console.log(`[EventSub] ${removed} subscription(s) inutilisée(s) supprimée(s) pour streamer ${streamerId}`);
  } catch (err) {
    console.error(`[EventSub] Erreur nettoyage subscriptions (streamer ${streamerId}):`, err.message);
  }

  // Le statut affiché ne doit plus mentionner les abonnements retirés
  const status = subscriptionStatus.get(streamerId);
  if (status) {
    status.ok = status.ok.filter(t => !isUnused(t));
    for (const type of Object.keys(status.failed)) {
      if (isUnused(type)) delete status.failed[type];
    }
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
    // Une session vivante, pas seulement une entrée dans la map
    connected: !!getLiveConnection(streamerId),
    ok: status?.ok || [],
    failed: status?.failed || {},
    updatedAt: status?.updatedAt || null
  };
}

/**
 * (Re)crée les subscriptions, en repartant d'une connexion neuve si besoin
 *
 * La session en mémoire peut avoir été invalidée par Twitch sans que le socket
 * l'ait signalé : dans ce cas on rouvre une connexion et on attend son
 * session_welcome, pour que l'appelant reçoive un statut sincère.
 *
 * @param {number} streamerId
 * @returns {Promise<Object|null>} Statut des abonnements
 */
export async function refreshSubscriptions(streamerId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer) throw new Error('Streamer introuvable');

  const live = getLiveConnection(streamerId);

  if (live) {
    const status = await createSubscriptions(streamerId, live.sessionId);
    if (!status?.sessionLost) return status;

    console.warn(`[EventSub] Session ${live.sessionId} refusée par Twitch, reconnexion complète (streamer ${streamerId})`);
    retireConnection(streamerId, live);
  }

  return reconnectAndSubscribe(streamerId);
}

/**
 * Ouvre une connexion neuve et attend que ses abonnements soient créés
 *
 * @param {number} streamerId
 * @returns {Promise<Object|null>}
 */
async function reconnectAndSubscribe(streamerId) {
  const conn = await connectEventSub(streamerId, { force: true });
  if (!conn) return null;

  let timer;
  try {
    return await Promise.race([
      conn.subscribed.promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("La connexion EventSub n'a pas répondu à temps")),
          SUBSCRIBE_TIMEOUT_MS
        );
      })
    ]);
  } catch (err) {
    // Remonter l'échec au dashboard plutôt que de lever : le streamer doit voir
    // pourquoi son module reste muet.
    const status = {
      ok: [],
      failed: { 'connexion EventSub': err.message },
      sessionLost: false,
      updatedAt: Math.floor(Date.now() / 1000)
    };
    subscriptionStatus.set(streamerId, status);
    return status;
  } finally {
    clearTimeout(timer);
  }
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

    // Picker et wheel écoutent les mêmes événements : chacun est isolé pour
    // qu'une erreur dans l'un n'empêche pas l'autre de réagir.
    case 'channel.prediction.begin':
      runSafely('picker', () => handlePredictionBegin(event, streamerId));
      runSafely('wheel', () => handleWheelPrediction(event, streamerId, 'active'));
      break;

    case 'channel.prediction.progress':
      runSafely('wheel', () => handleWheelPrediction(event, streamerId, 'active'));
      break;

    case 'channel.prediction.lock':
      runSafely('picker', () => handlePredictionLock(event, streamerId));
      runSafely('wheel', () => handleWheelPrediction(event, streamerId, 'locked'));
      break;

    case 'channel.prediction.end':
      runSafely('picker', () => handlePredictionEnd(event, streamerId));
      // status vaut « resolved » ou « canceled »
      runSafely('wheel', () => handleWheelPrediction(event, streamerId, event.status));
      break;

    case 'channel.chat.message':
      runSafely('picker', () => handleChatMessage(event, streamerId));
      runSafely('wheel', () => handleWheelChatMessage(event, streamerId));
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
// MODULE PREDICTION WHEEL
// ============================================

/**
 * Exécute le handler d'un module en journalisant ses erreurs
 *
 * @param {string} moduleName - Pour le log
 * @param {Function} handler
 * @returns {void}
 */
function runSafely(moduleName, handler) {
  try {
    handler();
  } catch (err) {
    console.error(`[EventSub] Erreur du module ${moduleName}:`, err);
  }
}

/**
 * Archive l'état d'une prédiction à chaque étape de sa vie
 *
 * begin crée la ligne, progress et lock enrichissent la liste des parieurs,
 * end fixe l'issue gagnante (ou l'annulation).
 *
 * @param {Object} event - Payload channel.prediction.*
 * @param {number} streamerId
 * @param {'active'|'locked'|'resolved'|'canceled'} status
 */
function handleWheelPrediction(event, streamerId, status) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer?.wheel_enabled) return;

  const { prediction, created } = wheelService.upsertPrediction(streamerId, event, { status });

  if (created) {
    console.log(`[Wheel] Prédiction "${prediction.title}" archivée (streamer ${streamerId})`);
  }

  wheelService.broadcastToChannel(streamer, {
    type: 'wheel_prediction_updated',
    data: { predictionId: prediction.id, status: prediction.status }
  });

  // La prédiction affichée à l'écran vient de changer : l'overlay suit
  if (streamer.wheel_staged_prediction === prediction.id) {
    wheelService.broadcastToChannel(streamer, {
      type: 'wheel_state',
      data: wheelService.getPublicState(streamer)
    });
  }
}

/**
 * Un viewer déclare son pari dans le chat (« !pari 2 »)
 *
 * @param {Object} event - Payload channel.chat.message
 * @param {number} streamerId
 */
function handleWheelChatMessage(event, streamerId) {
  const streamer = twitchService.getStreamerById(streamerId);
  if (!streamer?.wheel_enabled || !streamer.wheel_chat_entries) return;

  const entry = wheelService.recordChatEntry(streamerId, event);
  if (!entry) return;

  wheelService.broadcastToChannel(streamer, {
    type: 'wheel_prediction_updated',
    data: { predictionId: entry.prediction.id, status: entry.prediction.status }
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
    SELECT id
    FROM streamers
    WHERE access_token IS NOT NULL
      AND (bingo_reward_id IS NOT NULL OR picker_enabled = 1 OR wheel_enabled = 1)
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
 *
 * La connexion est retirée avant fermeture pour que son handler 'close' ne
 * reprogramme pas une reconnexion.
 *
 * @param {number} streamerId
 */
export function disconnectStreamer(streamerId) {
  const conn = streamerConnections.get(streamerId);
  if (conn) {
    retireConnection(streamerId, conn);
  }
  twitchService.setEventSubSessionId(streamerId, null);
  subscriptionStatus.delete(streamerId);
}
