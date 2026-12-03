import db from '../database.js';
import { config } from '../config.js';

/**
 * MODULE NUMBER PICKER
 *
 * Une prédiction Twitch ouvre une session de collecte. Les viewers envoient un
 * message ne contenant qu'un numéro dans le chat : le premier arrivé réserve le
 * numéro, les suivants sont rejetés.
 *
 * Portage de src/number-manager.ts du prototype twitch-labs, avec persistance
 * SQLite pour survivre à un redémarrage du conteneur.
 */

/**
 * @typedef {Object} PickerSession
 * @property {number} id
 * @property {number} streamer_id
 * @property {string} name
 * @property {'collecting'|'locked'|'ended'} status
 * @property {string|null} prediction_id - ID de la prédiction Twitch déclencheuse
 * @property {string|null} prediction_title
 * @property {number} min_number
 * @property {number} max_number
 * @property {number} one_per_user - 1 = un seul numéro par viewer
 * @property {number} created_at
 * @property {number|null} locked_at
 * @property {number|null} ended_at
 */

/**
 * @typedef {Object} PickerNumber
 * @property {number} id
 * @property {number} session_id
 * @property {number} number
 * @property {string} twitch_id
 * @property {string} twitch_login
 * @property {string} twitch_name
 * @property {number} created_at
 */

/**
 * Types d'actions journalisées pour le module picker
 */
export const PickerActivityType = {
  SESSION_STARTED: 'session_started',
  SESSION_LOCKED: 'session_locked',
  SESSION_REOPENED: 'session_reopened',
  SESSION_ENDED: 'session_ended',
  PREDICTION_LINKED: 'prediction_linked',
  NUMBER_RESERVED: 'number_reserved',
  NUMBER_REJECTED: 'number_rejected',
  NUMBER_RELEASED: 'number_released',
  WINNER_DECLARED: 'winner_declared',
  WINNER_CLEARED: 'winner_cleared'
};

// ============================================
// PARSING DES MESSAGES DE CHAT
// ============================================

/**
 * Extrait un numéro d'un message de chat
 *
 * Seuls les messages ne contenant QUE des chiffres comptent : "42" est valide,
 * "je prends 42" ne l'est pas. Cela évite de réserver un numéro à chaque fois
 * qu'un viewer écrit un nombre au milieu d'une phrase.
 *
 * @param {string} message - Message brut du chat
 * @returns {number|null} Le numéro, ou null si le message n'en est pas un
 */
export function extractNumber(message) {
  const trimmed = (message || '').trim();

  // Un message trop long est forcément autre chose qu'un numéro
  if (!/^\d{1,9}$/.test(trimmed)) return null;

  return parseInt(trimmed, 10);
}

// ============================================
// SESSIONS
// ============================================

/**
 * Crée une session de collecte et la met immédiatement en mode "collecting"
 *
 * @param {number} streamerId - ID interne du streamer
 * @param {Object} [options]
 * @param {string} [options.name] - Nom affiché de la session
 * @param {string} [options.predictionId] - ID de la prédiction Twitch
 * @param {string} [options.predictionTitle] - Titre de la prédiction
 * @param {number} [options.minNumber]
 * @param {number} [options.maxNumber]
 * @param {boolean} [options.onePerUser]
 * @returns {PickerSession}
 */
export function createSession(streamerId, options = {}) {
  const minNumber = options.minNumber ?? config.picker.defaultMinNumber;
  const maxNumber = options.maxNumber ?? config.picker.defaultMaxNumber;
  const name = options.name
    || options.predictionTitle
    || `Session ${new Date().toLocaleDateString('fr-FR')}`;

  const result = db.prepare(`
    INSERT INTO picker_sessions
      (streamer_id, name, status, prediction_id, prediction_title, min_number, max_number, one_per_user)
    VALUES (?, ?, 'collecting', ?, ?, ?, ?, ?)
  `).run(
    streamerId,
    name,
    options.predictionId || null,
    options.predictionTitle || null,
    minNumber,
    maxNumber,
    options.onePerUser === false ? 0 : 1
  );

  const sessionId = result.lastInsertRowid;

  logPickerActivity(sessionId, PickerActivityType.SESSION_STARTED, {
    details: {
      name,
      minNumber,
      maxNumber,
      predictionTitle: options.predictionTitle || null,
      triggeredBy: options.predictionId ? 'prediction' : 'manual'
    }
  });

  return getSessionById(sessionId);
}

/**
 * Récupère une session par son ID
 *
 * @param {number} id
 * @returns {PickerSession|undefined}
 */
export function getSessionById(id) {
  return db.prepare('SELECT * FROM picker_sessions WHERE id = ?').get(id);
}

/**
 * Récupère la session en cours d'un streamer (collecte ouverte ou verrouillée)
 *
 * @param {number} streamerId
 * @returns {PickerSession|undefined}
 */
export function getActiveSession(streamerId) {
  return db.prepare(`
    SELECT * FROM picker_sessions
    WHERE streamer_id = ? AND status IN ('collecting', 'locked')
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `).get(streamerId);
}

/**
 * Récupère la session liée à une prédiction Twitch
 *
 * @param {number} streamerId
 * @param {string} predictionId
 * @returns {PickerSession|undefined}
 */
export function getSessionByPredictionId(streamerId, predictionId) {
  return db.prepare(`
    SELECT * FROM picker_sessions
    WHERE streamer_id = ? AND prediction_id = ?
    ORDER BY id DESC
    LIMIT 1
  `).get(streamerId, predictionId);
}

/**
 * Liste les sessions d'un streamer, la plus récente d'abord
 *
 * @param {number} streamerId
 * @param {number} [limit=20]
 * @returns {Array<PickerSession & {total_numbers: number}>}
 */
export function getStreamerSessions(streamerId, limit = 200) {
  return db.prepare(`
    SELECT
      s.*,
      COUNT(n.id) AS total_numbers,
      COUNT(DISTINCT n.twitch_id) AS total_participants
    FROM picker_sessions s
    LEFT JOIN picker_numbers n ON n.session_id = s.id
    WHERE s.streamer_id = ?
    GROUP BY s.id
    ORDER BY s.created_at DESC, s.id DESC
    LIMIT ?
  `).all(streamerId, limit);
}

/**
 * Verrouille la collecte : plus aucun numéro n'est accepté
 *
 * @param {number} sessionId
 * @returns {PickerSession}
 * @throws {Error} Si la session n'est pas en cours de collecte
 */
export function lockSession(sessionId) {
  const session = getSessionById(sessionId);
  if (!session) throw new Error('Session introuvable');
  if (session.status !== 'collecting') {
    throw new Error('La collecte n\'est pas ouverte');
  }

  db.prepare(`
    UPDATE picker_sessions SET status = 'locked', locked_at = unixepoch() WHERE id = ?
  `).run(sessionId);

  logPickerActivity(sessionId, PickerActivityType.SESSION_LOCKED, {
    details: { totalNumbers: countNumbers(sessionId) }
  });

  return getSessionById(sessionId);
}

/**
 * Rouvre la collecte d'une session verrouillée
 *
 * @param {number} sessionId
 * @returns {PickerSession}
 * @throws {Error} Si la session est déjà terminée
 */
export function reopenSession(sessionId) {
  const session = getSessionById(sessionId);
  if (!session) throw new Error('Session introuvable');
  if (session.status === 'ended') {
    throw new Error('Session déjà terminée');
  }

  db.prepare(`
    UPDATE picker_sessions SET status = 'collecting', locked_at = NULL WHERE id = ?
  `).run(sessionId);

  logPickerActivity(sessionId, PickerActivityType.SESSION_REOPENED);

  return getSessionById(sessionId);
}

/**
 * Désigne le numéro gagnant de la session
 *
 * Le streamer choisit dans la liste des numéros réservés. Peut être appelé
 * avant ou après la clôture, et rejoué pour corriger une erreur.
 *
 * @param {number} sessionId
 * @param {number} number - Numéro gagnant (doit être réservé)
 * @returns {PickerSession}
 * @throws {Error} Si le numéro n'a été réservé par personne
 */
export function declareWinner(sessionId, number) {
  const session = getSessionById(sessionId);
  if (!session) throw new Error('Session introuvable');

  const claim = db.prepare(`
    SELECT * FROM picker_numbers WHERE session_id = ? AND number = ?
  `).get(sessionId, number);

  if (!claim) {
    throw new Error(`Le numéro ${number} n'a été réservé par personne`);
  }

  db.prepare(`
    UPDATE picker_sessions
    SET winning_number = ?, winner_twitch_id = ?, winner_twitch_name = ?, winner_declared_at = unixepoch()
    WHERE id = ?
  `).run(number, claim.twitch_id, claim.twitch_name, sessionId);

  logPickerActivity(sessionId, PickerActivityType.WINNER_DECLARED, {
    twitchId: claim.twitch_id,
    twitchName: claim.twitch_name,
    number,
    details: { previousWinner: session.winning_number ?? null }
  });

  return getSessionById(sessionId);
}

/**
 * Retire le gagnant désigné
 *
 * @param {number} sessionId
 * @returns {PickerSession}
 */
export function clearWinner(sessionId) {
  const session = getSessionById(sessionId);
  if (!session) throw new Error('Session introuvable');

  db.prepare(`
    UPDATE picker_sessions
    SET winning_number = NULL, winner_twitch_id = NULL, winner_twitch_name = NULL, winner_declared_at = NULL
    WHERE id = ?
  `).run(sessionId);

  if (session.winning_number != null) {
    logPickerActivity(sessionId, PickerActivityType.WINNER_CLEARED, {
      number: session.winning_number,
      twitchName: session.winner_twitch_name
    });
  }

  return getSessionById(sessionId);
}

/**
 * Tire un gagnant au hasard parmi les numéros réservés
 *
 * Raccourci pour le streamer qui ne veut pas choisir lui-même.
 *
 * @param {number} sessionId
 * @returns {PickerSession}
 * @throws {Error} Si aucun numéro n'a été réservé
 */
export function drawRandomWinner(sessionId) {
  const numbers = getSessionNumbers(sessionId);
  if (numbers.length === 0) {
    throw new Error('Aucun numéro réservé, impossible de tirer un gagnant');
  }

  const pick = numbers[Math.floor(Math.random() * numbers.length)];
  return declareWinner(sessionId, pick.number);
}

/**
 * Termine la session et fige le récap
 *
 * @param {number} sessionId
 * @param {Object} [options]
 * @param {number|null} [options.winningNumber] - Gagnant désigné au moment de clore
 * @returns {PickerSession}
 */
export function endSession(sessionId, options = {}) {
  const session = getSessionById(sessionId);
  if (!session) throw new Error('Session introuvable');
  if (session.status === 'ended') return session;

  // Désigner le gagnant avant de clore : le récap part complet aux overlays
  if (options.winningNumber != null) {
    declareWinner(sessionId, options.winningNumber);
  }

  db.prepare(`
    UPDATE picker_sessions SET status = 'ended', ended_at = unixepoch() WHERE id = ?
  `).run(sessionId);

  const final = getSessionById(sessionId);

  logPickerActivity(sessionId, PickerActivityType.SESSION_ENDED, {
    details: {
      totalNumbers: countNumbers(sessionId),
      uniqueParticipants: countParticipants(sessionId),
      winningNumber: final.winning_number ?? null,
      winnerName: final.winner_twitch_name ?? null
    }
  });

  return final;
}

/**
 * Met à jour les réglages d'une session en cours
 *
 * @param {number} sessionId
 * @param {Object} settings
 * @param {string} [settings.name]
 * @param {number} [settings.minNumber]
 * @param {number} [settings.maxNumber]
 * @param {boolean} [settings.onePerUser]
 * @returns {PickerSession}
 */
export function updateSessionSettings(sessionId, settings = {}) {
  const session = getSessionById(sessionId);
  if (!session) throw new Error('Session introuvable');

  const minNumber = settings.minNumber ?? session.min_number;
  const maxNumber = settings.maxNumber ?? session.max_number;

  if (minNumber > maxNumber) {
    throw new Error('Le minimum doit être inférieur ou égal au maximum');
  }

  db.prepare(`
    UPDATE picker_sessions
    SET name = ?, min_number = ?, max_number = ?, one_per_user = ?
    WHERE id = ?
  `).run(
    settings.name || session.name,
    minNumber,
    maxNumber,
    settings.onePerUser === undefined ? session.one_per_user : (settings.onePerUser ? 1 : 0),
    sessionId
  );

  return getSessionById(sessionId);
}

/**
 * Rattache une prédiction à une collecte déjà ouverte
 *
 * Le streamer a ouvert sa collecte à la main puis lancé sa prédiction : les
 * deux vont ensemble, la collecte prend le titre de la prédiction.
 *
 * @param {number} sessionId
 * @param {string} predictionId - ID de la prédiction Twitch
 * @param {string} [predictionTitle]
 * @returns {PickerSession}
 */
export function attachPrediction(sessionId, predictionId, predictionTitle) {
  db.prepare(`
    UPDATE picker_sessions SET prediction_id = ?, prediction_title = ? WHERE id = ?
  `).run(predictionId, predictionTitle || null, sessionId);

  logPickerActivity(sessionId, PickerActivityType.PREDICTION_LINKED, {
    details: { predictionTitle: predictionTitle || null }
  });

  return getSessionById(sessionId);
}

/**
 * Décide de ce que provoque le début d'une prédiction
 *
 * Trois issues : la prédiction adopte la collecte ouverte à la main, elle en
 * ouvre une nouvelle, ou elle ne fait rien (collecte déjà liée ailleurs,
 * démarrage auto coupé).
 *
 * @param {Object} streamer - Ligne de la table streamers
 * @param {Object} event - Payload channel.prediction.begin
 * @returns {{action: 'created'|'adopted'|'ignored', session: PickerSession|null, reason?: string}}
 */
export function handlePredictionStart(streamer, event) {
  const active = getActiveSession(streamer.id);

  if (active) {
    if (active.prediction_id === event.id) {
      return { action: 'ignored', reason: 'already_linked', session: active };
    }
    // Collecte déjà liée à une autre prédiction : on n'y touche pas
    if (active.prediction_id) {
      return { action: 'ignored', reason: 'other_prediction', session: active };
    }
    return { action: 'adopted', session: attachPrediction(active.id, event.id, event.title) };
  }

  if (!streamer.picker_auto_start) {
    return { action: 'ignored', reason: 'auto_start_off', session: null };
  }

  return {
    action: 'created',
    session: createSession(streamer.id, {
      predictionId: event.id,
      predictionTitle: event.title,
      name: event.title
    })
  };
}

/**
 * Collecte qu'une prédiction a le droit de verrouiller ou de clore
 *
 * Seule la collecte réellement liée à cette prédiction est concernée : sans
 * cette règle, une prédiction fermait la collecte ouverte à la main pour tout
 * autre chose. Et encore faut-il que le streamer ait demandé la fermeture
 * automatique, coupée par défaut.
 *
 * @param {Object} streamer - Ligne de la table streamers
 * @param {string} predictionId - ID de la prédiction Twitch
 * @returns {PickerSession|null}
 */
export function getSessionToClose(streamer, predictionId) {
  if (!streamer.picker_auto_close) return null;

  const session = getSessionByPredictionId(streamer.id, predictionId);
  return session && session.status !== 'ended' ? session : null;
}

// ============================================
// RÉSERVATION DES NUMÉROS
// ============================================

/**
 * @typedef {Object} ReserveResult
 * @property {'reserved'|'rejected'} type
 * @property {number} number
 * @property {string} user - Nom d'affichage de l'auteur du message
 * @property {string} [owner] - Nom du propriétaire actuel (si rejeté)
 * @property {string} [reason] - 'taken' | 'out_of_range' | 'already_played'
 * @property {number} [ownedNumber] - Numéro déjà détenu (si already_played)
 */

/**
 * Tente de réserver un numéro pour un viewer
 *
 * Premier arrivé, premier servi. Le rejet est renvoyé au lieu d'être lancé en
 * exception : l'overlay affiche une animation différente selon le cas.
 *
 * @param {number} sessionId
 * @param {number} number - Numéro demandé
 * @param {string} twitchId - ID Twitch du viewer
 * @param {string} twitchLogin - Login du viewer
 * @param {string} twitchName - Nom d'affichage du viewer
 * @returns {ReserveResult}
 * @throws {Error} Si la session n'accepte pas de numéros
 */
export function tryReserve(sessionId, number, twitchId, twitchLogin, twitchName) {
  const session = getSessionById(sessionId);
  if (!session) throw new Error('Session introuvable');
  if (session.status !== 'collecting') {
    throw new Error('La collecte est fermée');
  }

  // Hors bornes : on ignore silencieusement côté chat, mais on remonte le rejet
  if (number < session.min_number || number > session.max_number) {
    return {
      type: 'rejected',
      reason: 'out_of_range',
      number,
      user: twitchName,
      min: session.min_number,
      max: session.max_number
    };
  }

  const existing = db.prepare(`
    SELECT * FROM picker_numbers WHERE session_id = ? AND number = ?
  `).get(sessionId, number);

  if (existing) {
    // Renvoyer son propre numéro n'est pas une erreur à signaler bruyamment
    const result = {
      type: 'rejected',
      reason: existing.twitch_id === twitchId ? 'own_number' : 'taken',
      number,
      user: twitchName,
      owner: existing.twitch_name
    };

    if (result.reason === 'taken') {
      logPickerActivity(sessionId, PickerActivityType.NUMBER_REJECTED, {
        twitchId,
        twitchName,
        number,
        details: { reason: 'taken', owner: existing.twitch_name }
      });
    }

    return result;
  }

  if (session.one_per_user) {
    const owned = db.prepare(`
      SELECT number FROM picker_numbers WHERE session_id = ? AND twitch_id = ?
    `).get(sessionId, twitchId);

    if (owned) {
      return {
        type: 'rejected',
        reason: 'already_played',
        number,
        user: twitchName,
        ownedNumber: owned.number
      };
    }
  }

  try {
    db.prepare(`
      INSERT INTO picker_numbers (session_id, number, twitch_id, twitch_login, twitch_name)
      VALUES (?, ?, ?, ?, ?)
    `).run(sessionId, number, twitchId, twitchLogin, twitchName);
  } catch (err) {
    // Course entre deux messages simultanés : la contrainte UNIQUE tranche
    const winner = db.prepare(`
      SELECT twitch_name FROM picker_numbers WHERE session_id = ? AND number = ?
    `).get(sessionId, number);

    return {
      type: 'rejected',
      reason: 'taken',
      number,
      user: twitchName,
      owner: winner?.twitch_name || 'quelqu\'un'
    };
  }

  logPickerActivity(sessionId, PickerActivityType.NUMBER_RESERVED, {
    twitchId,
    twitchName,
    number
  });

  return { type: 'reserved', number, user: twitchName };
}

/**
 * Libère un numéro réservé (action modérateur depuis le dashboard)
 *
 * @param {number} sessionId
 * @param {number} number
 * @returns {boolean} true si un numéro a bien été libéré
 */
export function releaseNumber(sessionId, number) {
  const existing = db.prepare(`
    SELECT * FROM picker_numbers WHERE session_id = ? AND number = ?
  `).get(sessionId, number);

  if (!existing) return false;

  db.prepare('DELETE FROM picker_numbers WHERE id = ?').run(existing.id);

  logPickerActivity(sessionId, PickerActivityType.NUMBER_RELEASED, {
    twitchId: existing.twitch_id,
    twitchName: existing.twitch_name,
    number
  });

  return true;
}

/**
 * Vide tous les numéros d'une session sans la clore
 *
 * @param {number} sessionId
 * @returns {number} Nombre de numéros supprimés
 */
export function clearNumbers(sessionId) {
  const result = db.prepare('DELETE FROM picker_numbers WHERE session_id = ?').run(sessionId);
  return result.changes;
}

// ============================================
// LECTURE
// ============================================

/**
 * Liste les numéros d'une session, du plus ancien au plus récent
 *
 * @param {number} sessionId
 * @returns {PickerNumber[]}
 */
export function getSessionNumbers(sessionId) {
  return db.prepare(`
    SELECT * FROM picker_numbers
    WHERE session_id = ?
    ORDER BY number ASC
  `).all(sessionId);
}

/**
 * Participants uniques d'une session, dans l'ordre de leur premier numéro
 *
 * Sert à remplir une roue personnalisée : chaque viewer n'y figure qu'une
 * fois, même s'il a réservé plusieurs numéros.
 *
 * @param {number} sessionId
 * @returns {Array<{twitch_id: string, twitch_login: string, twitch_name: string}>}
 */
export function getSessionParticipants(sessionId) {
  return db.prepare(`
    SELECT twitch_id, twitch_login, twitch_name, MIN(created_at) AS first_at, MIN(id) AS first_id
    FROM picker_numbers
    WHERE session_id = ?
    GROUP BY twitch_id
    ORDER BY first_at ASC, first_id ASC
  `).all(sessionId);
}

/**
 * Compte les numéros réservés
 *
 * @param {number} sessionId
 * @returns {number}
 */
export function countNumbers(sessionId) {
  return db.prepare(`
    SELECT COUNT(*) AS c FROM picker_numbers WHERE session_id = ?
  `).get(sessionId).c;
}

/**
 * Compte les participants uniques
 *
 * @param {number} sessionId
 * @returns {number}
 */
export function countParticipants(sessionId) {
  return db.prepare(`
    SELECT COUNT(DISTINCT twitch_id) AS c FROM picker_numbers WHERE session_id = ?
  `).get(sessionId).c;
}

/**
 * Construit l'état complet d'une session pour les overlays et le dashboard
 *
 * @param {number} sessionId
 * @returns {Object|null} État sérialisable, ou null si la session n'existe pas
 */
export function getSessionState(sessionId) {
  const session = getSessionById(sessionId);
  if (!session) return null;

  const numbers = getSessionNumbers(sessionId);

  // Flux "derniers arrivés" pour l'overlay, indépendant du tri par numéro
  const recent = [...numbers]
    .sort((a, b) => b.created_at - a.created_at || b.id - a.id)
    .slice(0, config.picker.recentFeedSize)
    .map(serializeNumber);

  const range = session.max_number - session.min_number + 1;

  return {
    session: {
      id: session.id,
      name: session.name,
      status: session.status,
      predictionTitle: session.prediction_title,
      minNumber: session.min_number,
      maxNumber: session.max_number,
      onePerUser: !!session.one_per_user,
      createdAt: session.created_at,
      lockedAt: session.locked_at,
      endedAt: session.ended_at
    },
    winner: session.winning_number != null
      ? {
          number: session.winning_number,
          user: session.winner_twitch_name,
          declaredAt: session.winner_declared_at
        }
      : null,
    numbers: numbers.map(serializeNumber),
    recent,
    stats: {
      total: numbers.length,
      participants: new Set(numbers.map(n => n.twitch_id)).size,
      range,
      available: Math.max(0, range - numbers.length),
      fillPercent: range > 0 ? Math.round((numbers.length / range) * 100) : 0
    }
  };
}

/**
 * Sérialise un numéro pour l'API publique (pas d'ID Twitch exposé)
 *
 * @param {PickerNumber} n
 * @returns {{number: number, user: string, login: string, at: number}}
 */
function serializeNumber(n) {
  return {
    number: n.number,
    user: n.twitch_name,
    login: n.twitch_login,
    at: n.created_at
  };
}

// ============================================
// JOURNAL D'ACTIVITÉ
// ============================================

/**
 * Enregistre une activité du module picker
 *
 * @param {number} sessionId
 * @param {string} action - Valeur de PickerActivityType
 * @param {Object} [options]
 * @param {string} [options.twitchId]
 * @param {string} [options.twitchName]
 * @param {number} [options.number]
 * @param {Object} [options.details]
 * @returns {void}
 */
export function logPickerActivity(sessionId, action, options = {}) {
  const { twitchId, twitchName, number, details } = options;
  const detailsStr = details
    ? (typeof details === 'string' ? details : JSON.stringify(details))
    : null;

  db.prepare(`
    INSERT INTO picker_activity (session_id, action, twitch_id, twitch_name, number, details)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(sessionId, action, twitchId || null, twitchName || null, number ?? null, detailsStr);
}

/**
 * Récupère les activités d'une session, formatées pour l'affichage
 *
 * @param {number} sessionId
 * @param {number} [limit=100]
 * @returns {Array<Object>}
 */
export function getSessionActivities(sessionId, limit = 100) {
  const rows = db.prepare(`
    SELECT * FROM picker_activity
    WHERE session_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `).all(sessionId, limit);

  return rows.map(formatPickerActivity);
}

/**
 * Formate une ligne d'activité pour le dashboard
 *
 * @param {Object} activity - Ligne brute de picker_activity
 * @returns {Object} Activité enrichie (icon, message, subtitle, timeStr)
 */
export function formatPickerActivity(activity) {
  const time = new Date(activity.created_at * 1000);
  const timeStr = time.toLocaleTimeString('fr-FR', {
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });

  let details = null;
  if (activity.details) {
    try {
      details = JSON.parse(activity.details);
    } catch (e) {
      details = { raw: activity.details };
    }
  }

  let icon, message, subtitle = '';

  switch (activity.action) {
    case PickerActivityType.SESSION_STARTED:
      icon = '🚀';
      message = 'Collecte lancée';
      subtitle = details?.triggeredBy === 'prediction'
        ? `Prédiction : ${details.predictionTitle || 'sans titre'}`
        : 'Lancement manuel';
      break;
    case PickerActivityType.SESSION_LOCKED:
      icon = '🔒';
      message = 'Collecte verrouillée';
      subtitle = details?.totalNumbers != null ? `${details.totalNumbers} numéros` : '';
      break;
    case PickerActivityType.PREDICTION_LINKED:
      icon = '🔗';
      message = 'Prédiction rattachée à la collecte';
      subtitle = details?.predictionTitle || '';
      break;
    case PickerActivityType.SESSION_REOPENED:
      icon = '🔓';
      message = 'Collecte rouverte';
      break;
    case PickerActivityType.SESSION_ENDED:
      icon = '🏁';
      message = 'Session terminée';
      subtitle = details?.totalNumbers != null
        ? `${details.totalNumbers} numéros, ${details.uniqueParticipants} participants`
          + (details.winningNumber != null ? `, gagnant #${details.winningNumber} (${details.winnerName})` : '')
        : '';
      break;
    case PickerActivityType.WINNER_DECLARED:
      icon = '👑';
      message = `Gagnant désigné : <strong>${activity.twitch_name}</strong> avec le #${activity.number}`;
      subtitle = details?.previousWinner != null ? `Remplace le #${details.previousWinner}` : '';
      break;
    case PickerActivityType.WINNER_CLEARED:
      icon = '↩️';
      message = 'Gagnant retiré';
      subtitle = activity.number != null ? `C'était le #${activity.number}` : '';
      break;
    case PickerActivityType.NUMBER_RESERVED:
      icon = '✅';
      message = `#${activity.number} réservé par <strong>${activity.twitch_name}</strong>`;
      break;
    case PickerActivityType.NUMBER_REJECTED:
      icon = '❌';
      message = `#${activity.number} refusé à <strong>${activity.twitch_name}</strong>`;
      subtitle = details?.owner ? `Déjà pris par ${details.owner}` : '';
      break;
    case PickerActivityType.NUMBER_RELEASED:
      icon = '🗑️';
      message = `#${activity.number} libéré`;
      subtitle = activity.twitch_name ? `Était à ${activity.twitch_name}` : '';
      break;
    default:
      icon = '📋';
      message = activity.action;
  }

  return { ...activity, icon, message, subtitle, timeStr, details };
}
