import { randomInt } from 'crypto';
import db from '../database.js';
import { config } from '../config.js';

/**
 * MODULE PREDICTION WHEEL
 *
 * Chaque prédiction Twitch est archivée avec ses issues et ses parieurs. Une
 * fois la prédiction terminée, le streamer tire un ou plusieurs gagnants parmi
 * les parieurs de l'issue gagnante : une roue (ou une machine à sous quand il y
 * a trop de monde) s'anime sur le dashboard et sur l'overlay OBS.
 *
 * Twitch ne donne pas la liste complète des votants : seulement les plus gros
 * miseurs de chaque issue (top_predictors). On complète avec les déclarations
 * du chat (« !pari 2 ») et les ajouts manuels du streamer. Seuls les parieurs
 * vus chez Twitch sont marqués « vérifiés ».
 *
 * Le tirage est fait ici, côté serveur, avec crypto.randomInt : les clients ne
 * font qu'animer un résultat déjà décidé, identique pour tout le monde.
 *
 * Une « roue personnalisée » (source « custom ») est une fausse prédiction
 * déjà terminée, à issue unique : le streamer y colle sa propre liste de noms
 * ou reprend les participants d'un Number Picker, et profite du même tirage.
 */

/**
 * @typedef {Object} WheelPrediction
 * @property {number} id
 * @property {number} streamer_id
 * @property {string} prediction_id - ID Twitch (ou « sim-… » pour une simulation)
 * @property {string} title
 * @property {'active'|'locked'|'resolved'|'canceled'} status
 * @property {string|null} winning_outcome_id
 * @property {'eventsub'|'import'|'simulation'|'custom'} source
 * @property {number} winners_target - Nombre de gagnants à tirer
 * @property {'auto'|'wheel'|'slot'} draw_mode
 * @property {number} verified_only - 1 = ne tirer que parmi les parieurs vérifiés
 * @property {number|null} started_at
 * @property {number|null} locked_at
 * @property {number|null} ended_at
 * @property {number} created_at
 */

/**
 * @typedef {Object} WheelParticipant
 * @property {number} id
 * @property {number} prediction_row_id
 * @property {string} twitch_id
 * @property {string} twitch_login
 * @property {string} twitch_name
 * @property {string|null} outcome_id
 * @property {number|null} channel_points_used
 * @property {number|null} channel_points_won
 * @property {'twitch'|'chat'|'manual'|'simulation'|'picker'} source
 * @property {number} verified - 1 = vu dans les top_predictors de Twitch
 * @property {number} excluded - 1 = retiré du tirage par le streamer
 * @property {number} shuffle_key - Ordre stable des parts sur la roue
 */

export const DrawMode = {
  AUTO: 'auto',
  WHEEL: 'wheel',
  SLOT: 'slot'
};

// Un statut ne recule jamais : un « progress » arrivé en retard ne doit pas
// rouvrir une prédiction déjà résolue.
const STATUS_RANK = { active: 0, locked: 1, resolved: 2, canceled: 2 };

// Nombre de pseudos qui défilent dans la machine à sous
const REEL_LENGTH = 48;
// Pseudos affichés après le gagnant, pour que la bande ne s'arrête pas sur du vide
const REEL_TAIL = 3;

// Streamers dont une roue tourne encore : on n'empile pas deux tirages à l'écran
const spinningUntil = new Map();

// Roue personnalisée : taille maximale de la liste et d'un nom
const CUSTOM_MAX_NAMES = 2000;
const CUSTOM_NAME_MAX_LENGTH = 40;
const CUSTOM_TITLE_MAX_LENGTH = 80;

// ============================================
// OUTILS
// ============================================

/**
 * Convertit une date RFC3339 de Twitch en timestamp Unix
 *
 * @param {string|null|undefined} iso
 * @returns {number|null}
 */
function toUnix(iso) {
  if (!iso) return null;
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : Math.floor(time / 1000);
}

/**
 * Ramène un statut Twitch (« RESOLVED » chez Helix, « resolved » chez
 * EventSub) à nos quatre valeurs
 *
 * @param {string|null|undefined} raw
 * @returns {'active'|'locked'|'resolved'|'canceled'|null}
 */
function normalizeStatus(raw) {
  const value = String(raw || '').toLowerCase();
  return value in STATUS_RANK ? value : null;
}

/**
 * Supprime accents et casse pour comparer un titre d'issue tapé dans le chat
 *
 * @param {string} text
 * @returns {string}
 */
function normalizeText(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim();
}

/**
 * Sérialise une personne pour l'overlay public (pas d'ID Twitch exposé)
 *
 * @param {{twitch_name: string, twitch_login: string}} row
 * @returns {{name: string, login: string}}
 */
function serializePerson(row) {
  return { name: row.twitch_name, login: row.twitch_login };
}

// ============================================
// ARCHIVAGE DES PRÉDICTIONS
// ============================================

/**
 * Enregistre ou met à jour une prédiction à partir d'un payload Twitch
 *
 * Accepte indifféremment un événement EventSub (begin, progress, lock, end)
 * ou une prédiction renvoyée par Helix : les champs sont les mêmes, seule la
 * casse des statuts et des couleurs change.
 *
 * @param {number} streamerId
 * @param {Object} payload - Prédiction Twitch
 * @param {Object} [options]
 * @param {string} [options.status] - Statut imposé (les événements EventSub
 *   begin/progress/lock n'en portent pas)
 * @param {'eventsub'|'import'|'simulation'} [options.source='eventsub']
 * @returns {{prediction: WheelPrediction, created: boolean}}
 */
export function upsertPrediction(streamerId, payload, options = {}) {
  const status = normalizeStatus(options.status) || normalizeStatus(payload.status) || 'active';
  const outcomes = Array.isArray(payload.outcomes) ? payload.outcomes : [];

  const run = db.transaction(() => {
    const existing = db.prepare(`
      SELECT * FROM wheel_predictions WHERE streamer_id = ? AND prediction_id = ?
    `).get(streamerId, payload.id);

    let rowId;

    if (!existing) {
      const result = db.prepare(`
        INSERT INTO wheel_predictions
          (streamer_id, prediction_id, title, status, winning_outcome_id, source, started_at, locked_at, ended_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        streamerId,
        payload.id,
        payload.title || 'Prédiction sans titre',
        status,
        payload.winning_outcome_id || null,
        options.source || 'eventsub',
        toUnix(payload.started_at || payload.created_at) ?? Math.floor(Date.now() / 1000),
        toUnix(payload.locked_at),
        toUnix(payload.ended_at)
      );
      rowId = result.lastInsertRowid;
    } else {
      rowId = existing.id;
      const nextStatus = STATUS_RANK[status] >= STATUS_RANK[existing.status] ? status : existing.status;

      // L'issue gagnante déjà connue n'est pas écrasée : le streamer a pu la
      // corriger à la main depuis le dashboard.
      db.prepare(`
        UPDATE wheel_predictions
        SET title = ?, status = ?,
            winning_outcome_id = COALESCE(winning_outcome_id, ?),
            started_at = COALESCE(started_at, ?),
            locked_at = COALESCE(locked_at, ?),
            ended_at = COALESCE(ended_at, ?)
        WHERE id = ?
      `).run(
        payload.title || existing.title,
        nextStatus,
        payload.winning_outcome_id || null,
        toUnix(payload.started_at || payload.created_at),
        toUnix(payload.locked_at),
        toUnix(payload.ended_at),
        rowId
      );
    }

    outcomes.forEach((outcome, index) => upsertOutcome(rowId, outcome, index));

    for (const outcome of outcomes) {
      for (const predictor of outcome.top_predictors || []) {
        upsertParticipant(rowId, {
          twitchId: predictor.user_id,
          login: predictor.user_login,
          name: predictor.user_name,
          outcomeId: outcome.id,
          pointsUsed: predictor.channel_points_used ?? null,
          pointsWon: predictor.channel_points_won ?? null,
          source: 'twitch',
          verified: true
        });
      }
    }

    return { rowId, created: !existing };
  });

  const { rowId, created } = run();
  return { prediction: getPredictionById(rowId), created };
}

/**
 * Enregistre une issue ou met à jour ses compteurs
 *
 * L'événement begin n'a pas encore de compteurs : on ne remet pas à zéro ceux
 * déjà reçus.
 *
 * @param {number} rowId
 * @param {Object} outcome - Issue Twitch
 * @param {number} position - Ordre d'affichage chez Twitch (0 = première)
 * @returns {void}
 */
function upsertOutcome(rowId, outcome, position) {
  const existing = db.prepare(`
    SELECT id FROM wheel_outcomes WHERE prediction_row_id = ? AND outcome_id = ?
  `).get(rowId, outcome.id);

  const color = outcome.color ? String(outcome.color).toLowerCase() : null;

  if (!existing) {
    db.prepare(`
      INSERT INTO wheel_outcomes (prediction_row_id, outcome_id, title, color, position, users, channel_points)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(rowId, outcome.id, outcome.title || `Issue ${position + 1}`, color, position,
      outcome.users ?? 0, outcome.channel_points ?? 0);
    return;
  }

  db.prepare(`
    UPDATE wheel_outcomes
    SET title = ?, color = COALESCE(?, color), position = ?,
        users = COALESCE(?, users), channel_points = COALESCE(?, channel_points)
    WHERE id = ?
  `).run(outcome.title || `Issue ${position + 1}`, color, position,
    outcome.users ?? null, outcome.channel_points ?? null, existing.id);
}

/**
 * Ajoute un parieur, ou complète celui qui existe déjà
 *
 * Priorités : Twitch fait foi (il écrase une déclaration de chat contraire) ;
 * entre deux déclarations non vérifiées, la première compte, comme sur Twitch
 * où l'on ne peut pas changer d'issue une fois le pari posé.
 *
 * @param {number} rowId
 * @param {Object} person
 * @param {string} person.twitchId
 * @param {string} person.login
 * @param {string} person.name
 * @param {string|null} person.outcomeId
 * @param {number|null} [person.pointsUsed]
 * @param {number|null} [person.pointsWon]
 * @param {'twitch'|'chat'|'manual'|'simulation'} person.source
 * @param {boolean} [person.verified=false]
 * @returns {{participant: WheelParticipant, created: boolean, changed: boolean}}
 */
export function upsertParticipant(rowId, person) {
  const existing = db.prepare(`
    SELECT * FROM wheel_participants WHERE prediction_row_id = ? AND twitch_id = ?
  `).get(rowId, person.twitchId);

  if (!existing) {
    const result = db.prepare(`
      INSERT INTO wheel_participants
        (prediction_row_id, twitch_id, twitch_login, twitch_name, outcome_id,
         channel_points_used, channel_points_won, source, verified, shuffle_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rowId,
      person.twitchId,
      (person.login || person.name || '').toLowerCase(),
      person.name || person.login,
      person.outcomeId,
      person.pointsUsed ?? null,
      person.pointsWon ?? null,
      person.source,
      person.verified ? 1 : 0,
      randomInt(0, 2 ** 31 - 1)
    );

    return {
      participant: db.prepare('SELECT * FROM wheel_participants WHERE id = ?').get(result.lastInsertRowid),
      created: true,
      changed: true
    };
  }

  if (!person.verified) {
    return { participant: existing, created: false, changed: false };
  }

  db.prepare(`
    UPDATE wheel_participants
    SET twitch_login = ?, twitch_name = ?, outcome_id = ?, verified = 1,
        channel_points_used = COALESCE(?, channel_points_used),
        channel_points_won = COALESCE(?, channel_points_won)
    WHERE id = ?
  `).run(
    (person.login || existing.twitch_login).toLowerCase(),
    person.name || existing.twitch_name,
    person.outcomeId,
    person.pointsUsed ?? null,
    person.pointsWon ?? null,
    existing.id
  );

  return {
    participant: db.prepare('SELECT * FROM wheel_participants WHERE id = ?').get(existing.id),
    created: false,
    changed: true
  };
}

/**
 * Importe les dernières prédictions renvoyées par Helix
 *
 * @param {number} streamerId
 * @param {Object[]} predictions - Réponse de twitchService.getPredictions
 * @returns {{created: number, updated: number}}
 */
export function importPredictions(streamerId, predictions) {
  let created = 0;
  let updated = 0;

  for (const prediction of predictions) {
    const result = upsertPrediction(streamerId, prediction, { source: 'import' });
    if (result.created) created++;
    else updated++;
  }

  return { created, updated };
}

// ============================================
// LECTURE
// ============================================

/**
 * @param {number} id
 * @returns {WheelPrediction|undefined}
 */
export function getPredictionById(id) {
  return db.prepare('SELECT * FROM wheel_predictions WHERE id = ?').get(id);
}

/**
 * Prédiction encore ouverte aux paris (une seule à la fois chez Twitch)
 *
 * @param {number} streamerId
 * @returns {WheelPrediction|undefined}
 */
export function getOpenPrediction(streamerId) {
  return db.prepare(`
    SELECT * FROM wheel_predictions
    WHERE streamer_id = ? AND status = 'active' AND source = 'eventsub'
    ORDER BY started_at DESC, id DESC
    LIMIT 1
  `).get(streamerId);
}

/**
 * Issues d'une prédiction, dans l'ordre de Twitch
 *
 * @param {number} rowId
 * @returns {Object[]}
 */
export function getOutcomes(rowId) {
  return db.prepare(`
    SELECT * FROM wheel_outcomes WHERE prediction_row_id = ? ORDER BY position ASC, id ASC
  `).all(rowId);
}

/**
 * Historique des prédictions d'un streamer, la plus récente d'abord
 *
 * @param {number} streamerId
 * @param {number} [limit=200]
 * @returns {Object[]}
 */
export function getStreamerPredictions(streamerId, limit = 200) {
  return db.prepare(`
    SELECT
      p.*,
      (SELECT COUNT(*) FROM wheel_participants x WHERE x.prediction_row_id = p.id) AS known_participants,
      (SELECT COALESCE(SUM(o.users), 0) FROM wheel_outcomes o WHERE o.prediction_row_id = p.id) AS total_users,
      (SELECT o.title FROM wheel_outcomes o
        WHERE o.prediction_row_id = p.id AND o.outcome_id = p.winning_outcome_id) AS winning_outcome_title,
      (SELECT o.color FROM wheel_outcomes o
        WHERE o.prediction_row_id = p.id AND o.outcome_id = p.winning_outcome_id) AS winning_outcome_color,
      (SELECT COUNT(*) FROM wheel_participants x
        WHERE x.prediction_row_id = p.id AND x.outcome_id = p.winning_outcome_id) AS winning_participants,
      (SELECT GROUP_CONCAT(name, ', ') FROM (
        SELECT d.twitch_name AS name FROM wheel_draws d
        WHERE d.prediction_row_id = p.id AND d.status = 'won' ORDER BY d.id
      )) AS winner_names
    FROM wheel_predictions p
    WHERE p.streamer_id = ?
    ORDER BY COALESCE(p.started_at, p.created_at) DESC, p.id DESC
    LIMIT ?
  `).all(streamerId, limit);
}

/**
 * Tirages d'une prédiction, dans l'ordre
 *
 * @param {number} rowId
 * @returns {Object[]}
 */
function getDraws(rowId) {
  return db.prepare(`
    SELECT * FROM wheel_draws WHERE prediction_row_id = ? ORDER BY id ASC
  `).all(rowId);
}

/**
 * Parieurs encore tirables : issue gagnante, pas exclus, pas déjà tirés
 *
 * L'ordre (shuffle_key) est fixé à l'insertion : la roue garde la même
 * disposition entre l'aperçu et le tirage, sur tous les écrans.
 *
 * @param {WheelPrediction} prediction
 * @returns {WheelParticipant[]}
 */
export function getEligiblePool(prediction) {
  if (!prediction?.winning_outcome_id) return [];

  return db.prepare(`
    SELECT * FROM wheel_participants
    WHERE prediction_row_id = ?
      AND outcome_id = ?
      AND excluded = 0
      AND (? = 0 OR verified = 1)
      AND twitch_id NOT IN (SELECT twitch_id FROM wheel_draws WHERE prediction_row_id = ?)
    ORDER BY shuffle_key ASC, id ASC
  `).all(prediction.id, prediction.winning_outcome_id, prediction.verified_only ? 1 : 0, prediction.id);
}

/**
 * Choisit l'animation selon le nombre de parieurs
 *
 * @param {'auto'|'wheel'|'slot'} requested - Réglage du streamer
 * @param {number} poolSize
 * @returns {'wheel'|'slot'}
 */
export function resolveMode(requested, poolSize) {
  if (requested === DrawMode.SLOT) return DrawMode.SLOT;
  if (requested === DrawMode.WHEEL) {
    return poolSize <= config.wheel.forcedWheelMax ? DrawMode.WHEEL : DrawMode.SLOT;
  }
  return poolSize <= config.wheel.wheelMax ? DrawMode.WHEEL : DrawMode.SLOT;
}

/**
 * Détail complet d'une prédiction pour le dashboard
 *
 * @param {number} rowId
 * @param {Object} [streamer] - Pour savoir si elle est affichée sur l'overlay
 * @returns {Object|null}
 */
export function getPredictionDetail(rowId, streamer = null) {
  const prediction = getPredictionById(rowId);
  if (!prediction) return null;

  const outcomes = getOutcomes(rowId);
  const participants = db.prepare(`
    SELECT * FROM wheel_participants WHERE prediction_row_id = ?
    ORDER BY verified DESC, COALESCE(channel_points_used, 0) DESC, twitch_name COLLATE NOCASE ASC
  `).all(rowId);
  const draws = getDraws(rowId);
  const pool = getEligiblePool(prediction);

  const drawStatusById = new Map(draws.map(d => [d.twitch_id, d.status]));
  const knownByOutcome = new Map();
  for (const p of participants) {
    knownByOutcome.set(p.outcome_id, (knownByOutcome.get(p.outcome_id) || 0) + 1);
  }

  let wonOrder = 0;

  return {
    prediction: {
      id: prediction.id,
      predictionId: prediction.prediction_id,
      title: prediction.title,
      status: prediction.status,
      source: prediction.source,
      winningOutcomeId: prediction.winning_outcome_id,
      winnersTarget: prediction.winners_target,
      drawMode: prediction.draw_mode,
      verifiedOnly: !!prediction.verified_only,
      startedAt: prediction.started_at,
      lockedAt: prediction.locked_at,
      endedAt: prediction.ended_at,
      createdAt: prediction.created_at
    },
    outcomes: outcomes.map(o => ({
      id: o.outcome_id,
      title: o.title,
      color: o.color,
      position: o.position,
      users: o.users,
      channelPoints: o.channel_points,
      knownParticipants: knownByOutcome.get(o.outcome_id) || 0,
      isWinner: o.outcome_id === prediction.winning_outcome_id
    })),
    participants: participants.map(p => ({
      id: p.id,
      name: p.twitch_name,
      login: p.twitch_login,
      outcomeId: p.outcome_id,
      pointsUsed: p.channel_points_used,
      pointsWon: p.channel_points_won,
      source: p.source,
      verified: !!p.verified,
      excluded: !!p.excluded,
      drawStatus: drawStatusById.get(p.twitch_id) || null
    })),
    draws: draws.map(d => ({
      id: d.id,
      name: d.twitch_name,
      login: d.twitch_login,
      status: d.status,
      order: d.status === 'won' ? ++wonOrder : null,
      poolSize: d.pool_size,
      mode: d.mode,
      drawnAt: d.drawn_at
    })),
    pool: {
      size: pool.length,
      mode: resolveMode(prediction.draw_mode, pool.length),
      people: pool.map(p => ({ id: p.id, ...serializePerson(p) }))
    },
    stats: {
      knownParticipants: participants.length,
      totalUsers: outcomes.reduce((sum, o) => sum + o.users, 0),
      winnersDrawn: wonOrder,
      eligible: pool.length
    },
    staged: !!streamer && streamer.wheel_staged_prediction === prediction.id
  };
}

/**
 * État public de l'overlay d'une chaîne
 *
 * @param {Object} streamer - Ligne de la table streamers
 * @returns {Object}
 */
export function getPublicState(streamer) {
  const prediction = streamer.wheel_staged_prediction
    ? getPredictionById(streamer.wheel_staged_prediction)
    : null;

  if (!prediction || prediction.streamer_id !== streamer.id) {
    return { status: 'hidden' };
  }

  const pool = getEligiblePool(prediction);
  const mode = resolveMode(prediction.draw_mode, pool.length);
  const winningOutcome = prediction.winning_outcome_id
    ? db.prepare(`
        SELECT title, color FROM wheel_outcomes WHERE prediction_row_id = ? AND outcome_id = ?
      `).get(prediction.id, prediction.winning_outcome_id)
    : null;

  const winners = getDraws(prediction.id)
    .filter(d => d.status === 'won')
    .map((d, index) => ({ order: index + 1, ...serializePerson(d) }));

  return {
    status: 'staged',
    prediction: {
      id: prediction.id,
      title: prediction.title,
      status: prediction.status,
      custom: isCustom(prediction),
      winningOutcome: winningOutcome ? { title: winningOutcome.title, color: winningOutcome.color } : null
    },
    mode,
    poolSize: pool.length,
    // La roue a besoin de tout le monde ; la machine à sous d'un simple aperçu
    pool: mode === DrawMode.WHEEL
      ? pool.map(serializePerson)
      : sample(pool, 40).map(serializePerson),
    winnersTarget: prediction.winners_target,
    winners
  };
}

/**
 * Tire n éléments au hasard, sans remise
 *
 * @template T
 * @param {T[]} items
 * @param {number} count
 * @returns {T[]}
 */
function sample(items, count) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, count);
}

// ============================================
// CHAT : DÉCLARATIONS « !pari »
// ============================================

/**
 * Lit une déclaration de pari dans un message de chat
 *
 * « !pari 2 » désigne la 2e issue ; « !pari Mario » l'issue dont le titre
 * correspond (accents et casse ignorés, préfixe accepté s'il est unique).
 *
 * @param {string} message - Message brut du chat
 * @param {Object[]} outcomes - Issues de la prédiction (getOutcomes)
 * @returns {Object|null} L'issue désignée, ou null
 */
export function parseChatEntry(message, outcomes) {
  const text = String(message || '').trim();
  const command = config.wheel.chatCommand;

  if (!text.toLowerCase().startsWith(command)) return null;

  const rest = text.slice(command.length);
  // « !parisien » n'est pas « !pari »
  if (rest && !/^\s/.test(rest)) return null;

  const argument = rest.trim();
  if (!argument) return null;

  if (/^\d{1,2}$/.test(argument)) {
    return outcomes[parseInt(argument, 10) - 1] || null;
  }

  const wanted = normalizeText(argument);
  const exact = outcomes.find(o => normalizeText(o.title) === wanted);
  if (exact) return exact;

  const prefixed = outcomes.filter(o => normalizeText(o.title).startsWith(wanted));
  return prefixed.length === 1 ? prefixed[0] : null;
}

/**
 * Enregistre la déclaration d'un viewer pendant une prédiction ouverte
 *
 * @param {number} streamerId
 * @param {Object} event - Payload channel.chat.message
 * @returns {{prediction: WheelPrediction, participant: WheelParticipant}|null}
 *   null si le message n'est pas une déclaration valable
 */
export function recordChatEntry(streamerId, event) {
  const prediction = getOpenPrediction(streamerId);
  if (!prediction) return null;

  const outcome = parseChatEntry(event.message?.text, getOutcomes(prediction.id));
  if (!outcome) return null;

  const result = upsertParticipant(prediction.id, {
    twitchId: event.chatter_user_id,
    login: event.chatter_user_login,
    name: event.chatter_user_name,
    outcomeId: outcome.outcome_id,
    source: 'chat',
    verified: false
  });

  return result.created ? { prediction, participant: result.participant } : null;
}

// ============================================
// ACTIONS DU STREAMER
// ============================================

/**
 * Modifie les réglages de tirage d'une prédiction
 *
 * @param {number} rowId
 * @param {Object} settings
 * @param {number} [settings.winnersTarget] - 1 à 100
 * @param {'auto'|'wheel'|'slot'} [settings.drawMode]
 * @param {boolean} [settings.verifiedOnly]
 * @param {string} [settings.winningOutcomeId] - Correction de l'issue gagnante
 * @returns {WheelPrediction}
 * @throws {Error} Si une valeur est invalide
 */
export function updateDrawSettings(rowId, settings = {}) {
  const prediction = getPredictionById(rowId);
  if (!prediction) throw new Error('Prédiction introuvable');

  let winnersTarget = prediction.winners_target;
  if (settings.winnersTarget !== undefined) {
    winnersTarget = parseInt(settings.winnersTarget, 10);
    if (!Number.isInteger(winnersTarget) || winnersTarget < 1 || winnersTarget > 100) {
      throw new Error('Le nombre de gagnants doit être compris entre 1 et 100');
    }
  }

  let drawMode = prediction.draw_mode;
  if (settings.drawMode !== undefined) {
    if (!Object.values(DrawMode).includes(settings.drawMode)) {
      throw new Error('Mode de tirage inconnu');
    }
    drawMode = settings.drawMode;
  }

  let winningOutcomeId = prediction.winning_outcome_id;
  if (settings.winningOutcomeId !== undefined && settings.winningOutcomeId !== winningOutcomeId) {
    const outcome = getOutcomes(rowId).find(o => o.outcome_id === settings.winningOutcomeId);
    if (!outcome) throw new Error('Issue introuvable');

    const won = getDraws(rowId).some(d => d.status === 'won');
    if (won) {
      throw new Error('Des gagnants ont déjà été tirés : réinitialise les tirages avant de changer l\'issue gagnante');
    }
    winningOutcomeId = outcome.outcome_id;
  }

  const verifiedOnly = settings.verifiedOnly === undefined
    ? prediction.verified_only
    : (settings.verifiedOnly ? 1 : 0);

  db.prepare(`
    UPDATE wheel_predictions
    SET winners_target = ?, draw_mode = ?, verified_only = ?, winning_outcome_id = ?
    WHERE id = ?
  `).run(winnersTarget, drawMode, verifiedOnly, winningOutcomeId, rowId);

  return getPredictionById(rowId);
}

/**
 * Ajoute à la main un parieur que Twitch n'a pas remonté
 *
 * Sur une roue personnalisée, le nom est libre (espaces, ponctuation) : on
 * peut y faire tourner autre chose que des pseudos Twitch.
 *
 * @param {number} rowId
 * @param {string} rawName - Pseudo Twitch, ou nom libre sur une roue personnalisée
 * @param {string|null} [outcomeId] - Issue ; l'issue gagnante par défaut
 * @returns {WheelParticipant}
 * @throws {Error} Si le pseudo est invalide ou déjà présent
 */
export function addManualParticipant(rowId, rawName, outcomeId = null) {
  const prediction = getPredictionById(rowId);
  if (!prediction) throw new Error('Prédiction introuvable');

  const custom = isCustom(prediction);
  const name = custom
    ? cleanCustomName(rawName)
    : String(rawName || '').trim().replace(/^@/, '');

  if (custom && !name) {
    throw new Error('Écris un nom à ajouter');
  }
  if (!custom && !/^[\p{L}\p{N}_]{2,25}$/u.test(name)) {
    throw new Error('Pseudo invalide (2 à 25 lettres, chiffres ou _)');
  }

  const targetOutcome = outcomeId || prediction.winning_outcome_id;
  if (!targetOutcome) throw new Error('Choisis d\'abord l\'issue gagnante');

  const login = name.toLowerCase();
  const existing = db.prepare(`
    SELECT * FROM wheel_participants WHERE prediction_row_id = ? AND twitch_login = ?
  `).get(rowId, login);

  if (existing) {
    // Un parieur retiré par erreur revient simplement dans le tirage
    if (existing.excluded) {
      db.prepare('UPDATE wheel_participants SET excluded = 0 WHERE id = ?').run(existing.id);
      return db.prepare('SELECT * FROM wheel_participants WHERE id = ?').get(existing.id);
    }
    throw new Error(`${existing.twitch_name} est déjà dans la liste`);
  }

  if (custom && countParticipants(rowId) >= CUSTOM_MAX_NAMES) {
    throw new Error(`Une roue accepte ${CUSTOM_MAX_NAMES.toLocaleString('fr-FR')} noms au maximum`);
  }

  return upsertParticipant(rowId, {
    twitchId: `${custom ? 'name' : 'manual'}-${login}`,
    login,
    name,
    outcomeId: targetOutcome,
    source: 'manual',
    verified: false
  }).participant;
}

/**
 * Retire un parieur du tirage, ou l'y remet
 *
 * @param {number} rowId
 * @param {number} participantId
 * @param {boolean} excluded
 * @returns {boolean} true si le parieur existe
 */
export function setParticipantExcluded(rowId, participantId, excluded) {
  const result = db.prepare(`
    UPDATE wheel_participants SET excluded = ? WHERE id = ? AND prediction_row_id = ?
  `).run(excluded ? 1 : 0, participantId, rowId);
  return result.changes > 0;
}

/**
 * Tire le prochain gagnant et prépare l'animation
 *
 * Le résultat est décidé ici puis envoyé aux clients avec tout ce qu'il faut
 * pour que la roue s'arrête au même endroit sur chaque écran : l'ordre des
 * parts, l'index gagnant, le nombre de tours et le décalage dans la part.
 *
 * @param {number} rowId
 * @returns {Object} Données de l'animation (spin)
 * @throws {Error} Si le tirage est impossible
 */
export function spin(rowId) {
  const prediction = getPredictionById(rowId);
  if (!prediction) throw new Error('Prédiction introuvable');

  if (prediction.status === 'active') {
    throw new Error('La prédiction est encore ouverte aux paris');
  }
  if (!prediction.winning_outcome_id) {
    throw new Error('Choisis d\'abord l\'issue gagnante');
  }

  const wonCount = getDraws(rowId).filter(d => d.status === 'won').length;
  if (wonCount >= prediction.winners_target) {
    throw new Error(`Les ${prediction.winners_target} gagnant${prediction.winners_target > 1 ? 's sont' : ' est'} déjà tiré${prediction.winners_target > 1 ? 's' : ''}. Augmente le nombre de gagnants pour continuer.`);
  }

  if ((spinningUntil.get(prediction.streamer_id) || 0) > Date.now()) {
    throw new Error('Une roue tourne déjà, attends la fin du tirage');
  }

  const pool = getEligiblePool(prediction);
  if (pool.length === 0) {
    throw new Error(isCustom(prediction)
      ? 'Plus personne à tirer dans la roue'
      : 'Plus personne à tirer parmi les parieurs de l\'issue gagnante');
  }

  const winnerIndex = randomInt(pool.length);
  const winner = pool[winnerIndex];
  const mode = resolveMode(prediction.draw_mode, pool.length);

  const result = db.prepare(`
    INSERT INTO wheel_draws
      (prediction_row_id, participant_id, twitch_id, twitch_login, twitch_name, pool_size, mode)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(rowId, winner.id, winner.twitch_id, winner.twitch_login, winner.twitch_name, pool.length, mode);

  const durationMs = mode === DrawMode.WHEEL ? config.wheel.wheelSpinMs : config.wheel.slotSpinMs;
  spinningUntil.set(prediction.streamer_id, Date.now() + durationMs + config.wheel.revealHoldMs);

  const data = {
    id: result.lastInsertRowid,
    predictionId: rowId,
    mode,
    durationMs,
    revealHoldMs: config.wheel.revealHoldMs,
    poolSize: pool.length,
    order: wonCount + 1,
    target: prediction.winners_target,
    winner: serializePerson(winner)
  };

  if (mode === DrawMode.WHEEL) {
    data.pool = pool.map(serializePerson);
    data.winnerIndex = winnerIndex;
    // 5 à 7 tours complets, et un arrêt ni pile au centre ni sur un bord
    data.turns = 5 + randomInt(3);
    data.offset = randomInt(15, 86) / 100;
  } else {
    data.reel = buildReel(pool, winner);
    data.winnerIndex = data.reel.length - 1 - REEL_TAIL;
  }

  return data;
}

/**
 * Construit la bande de la machine à sous
 *
 * Des pseudos au hasard, sans deux fois le même d'affilée, avec le gagnant
 * placé à REEL_TAIL cases de la fin.
 *
 * @param {WheelParticipant[]} pool
 * @param {WheelParticipant} winner
 * @returns {Array<{name: string, login: string}>}
 */
function buildReel(pool, winner) {
  const reel = [];
  let previous = null;

  for (let i = 0; i < REEL_LENGTH; i++) {
    let pick = pool[randomInt(pool.length)];
    if (pool.length > 1) {
      while (pick.id === previous?.id) pick = pool[randomInt(pool.length)];
    }
    reel.push(pick);
    previous = pick;
  }

  const winnerSlot = REEL_LENGTH - 1 - REEL_TAIL;
  reel[winnerSlot] = winner;

  // Pas de doublon collé au gagnant : l'œil croirait à un arrêt raté
  if (pool.length > 2) {
    for (const index of [winnerSlot - 1, winnerSlot + 1]) {
      while (reel[index].id === winner.id) reel[index] = pool[randomInt(pool.length)];
    }
  }

  return reel.map(serializePerson);
}

/**
 * Déclare absent un gagnant tiré : il sort du tirage et libère sa place
 *
 * @param {number} rowId
 * @param {number} drawId
 * @returns {boolean} true si un gagnant a bien été retiré
 */
export function rerollDraw(rowId, drawId) {
  const result = db.prepare(`
    UPDATE wheel_draws SET status = 'rerolled' WHERE id = ? AND prediction_row_id = ? AND status = 'won'
  `).run(drawId, rowId);
  return result.changes > 0;
}

/**
 * Efface tous les tirages d'une prédiction
 *
 * @param {number} rowId
 * @returns {number} Nombre de tirages supprimés
 */
export function resetDraws(rowId) {
  return db.prepare('DELETE FROM wheel_draws WHERE prediction_row_id = ?').run(rowId).changes;
}

/**
 * Supprime une prédiction de l'historique, avec tout ce qui s'y rattache
 *
 * @param {number} rowId
 * @returns {void}
 */
export function deletePrediction(rowId) {
  db.transaction(() => {
    db.prepare('DELETE FROM wheel_draws WHERE prediction_row_id = ?').run(rowId);
    db.prepare('DELETE FROM wheel_participants WHERE prediction_row_id = ?').run(rowId);
    db.prepare('DELETE FROM wheel_outcomes WHERE prediction_row_id = ?').run(rowId);
    db.prepare('UPDATE streamers SET wheel_staged_prediction = NULL WHERE wheel_staged_prediction = ?').run(rowId);
    db.prepare('DELETE FROM wheel_predictions WHERE id = ?').run(rowId);
  })();
}

// ============================================
// ROUE PERSONNALISÉE
// ============================================

/**
 * @param {WheelPrediction|undefined} prediction
 * @returns {boolean} true pour une roue remplie à la main ou depuis le picker
 */
export function isCustom(prediction) {
  return prediction?.source === 'custom';
}

/**
 * Nettoie un nom libre : pas de caractère invisible, espaces resserrés,
 * « @ » de mention retiré, longueur bornée
 *
 * @param {unknown} raw
 * @returns {string} Le nom propre, ou '' s'il ne reste rien
 */
function cleanCustomName(raw) {
  return String(raw ?? '')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^@+/, '')
    .slice(0, CUSTOM_NAME_MAX_LENGTH)
    .trim();
}

/**
 * Découpe une liste collée : un nom par ligne, ou séparés par des virgules
 * ou des points-virgules
 *
 * @param {string|string[]} input
 * @returns {string[]} Noms nettoyés, vides écartés (doublons conservés)
 */
export function parseNameList(input) {
  const parts = Array.isArray(input) ? input : String(input ?? '').split(/[\r\n,;]+/);
  return parts.map(cleanCustomName).filter(Boolean);
}

/**
 * @param {number} rowId
 * @returns {number} Nombre de noms dans la roue, exclus compris
 */
function countParticipants(rowId) {
  return db.prepare('SELECT COUNT(*) AS c FROM wheel_participants WHERE prediction_row_id = ?').get(rowId).c;
}

/**
 * Raccourcit un titre trop long à la fin d'un mot, avec des points de suspension
 *
 * @param {string} title
 * @returns {string}
 */
function shortenTitle(title) {
  if (title.length <= CUSTOM_TITLE_MAX_LENGTH) return title;
  const cut = title.slice(0, CUSTOM_TITLE_MAX_LENGTH - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > CUSTOM_TITLE_MAX_LENGTH / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/**
 * Crée une roue personnalisée vide
 *
 * C'est une prédiction déjà terminée, avec une seule issue gagnante qui
 * regroupe tout le monde : le tirage, l'overlay et l'historique marchent
 * sans rien changer.
 *
 * @param {number} streamerId
 * @param {string} [rawTitle]
 * @returns {WheelPrediction}
 */
export function createCustomWheel(streamerId, rawTitle) {
  const title = shortenTitle(String(rawTitle ?? '').replace(/\s+/g, ' ').trim())
    || `Roue du ${new Date().toLocaleDateString('fr-FR')}`;
  const key = `custom-${Date.now()}-${randomInt(1e6)}`;
  const outcomeId = `${key}-all`;

  const { prediction } = upsertPrediction(streamerId, {
    id: key,
    title,
    status: 'resolved',
    winning_outcome_id: outcomeId,
    outcomes: [{ id: outcomeId, title: 'Participants', color: null }],
    started_at: new Date().toISOString()
  }, { source: 'custom' });

  return prediction;
}

/**
 * Met des noms dans une roue personnalisée
 *
 * En mode remplacement, la roue est d'abord vidée, tirages compris : une
 * nouvelle liste appelle un nouveau tirage. Les doublons (casse ignorée) et
 * les noms déjà présents sont ignorés.
 *
 * @param {number} rowId
 * @param {Array<{name: string, login?: string, twitchId?: string}>} entries
 *   twitchId et login viennent du picker ; un nom tapé n'a que name
 * @param {Object} [options]
 * @param {boolean} [options.replace=false] - Vider la roue avant
 * @param {'manual'|'picker'} [options.source='manual']
 * @returns {{added: number, skipped: number, total: number}}
 * @throws {Error} Si ce n'est pas une roue personnalisée ou si la liste est trop longue
 */
export function fillCustomWheel(rowId, entries, options = {}) {
  const prediction = getPredictionById(rowId);
  if (!isCustom(prediction)) {
    throw new Error('Seule une roue personnalisée accepte une liste de noms');
  }

  const source = options.source === 'picker' ? 'picker' : 'manual';

  const run = db.transaction(() => {
    if (options.replace) {
      db.prepare('DELETE FROM wheel_draws WHERE prediction_row_id = ?').run(rowId);
      db.prepare('DELETE FROM wheel_participants WHERE prediction_row_id = ?').run(rowId);
    }

    const known = new Set(
      db.prepare('SELECT twitch_login FROM wheel_participants WHERE prediction_row_id = ?')
        .pluck().all(rowId)
    );

    let added = 0;
    let skipped = 0;

    for (const entry of entries) {
      const name = cleanCustomName(entry.name);
      const login = String(entry.login || name).toLowerCase();

      if (!name || known.has(login)) {
        skipped++;
        continue;
      }
      if (known.size >= CUSTOM_MAX_NAMES) {
        // La transaction est annulée : la roue reste telle qu'elle était
        throw new Error(`Une roue accepte ${CUSTOM_MAX_NAMES.toLocaleString('fr-FR')} noms au maximum`);
      }

      known.add(login);
      upsertParticipant(rowId, {
        twitchId: entry.twitchId || `name-${login}`,
        login,
        name,
        outcomeId: prediction.winning_outcome_id,
        source,
        verified: false
      });
      added++;
    }

    return { added, skipped, total: known.size };
  });

  return run();
}

// ============================================
// SIMULATION
// ============================================

const FAKE_NAME_PARTS = {
  start: ['Pixel', 'Luna', 'Shadow', 'Croissant', 'Baguette', 'Zephyr', 'Cookie', 'Manga',
    'Turbo', 'Neko', 'Kraken', 'Mochi', 'Nova', 'Raptor', 'Frite', 'Pingu', 'Chaton', 'Blaze'],
  end: ['Master', 'Gaming', 'Royale', 'Hunter', 'Lover', 'Wind', 'Monstre', 'TV', 'Legend',
    'Kid', 'Sensei', 'Queen', 'Boss', 'Ninja', 'Wizard', 'Fox', 'Pro', 'Zen']
};

/**
 * Crée une prédiction terminée avec de faux parieurs, pour tester la roue
 * sans lancer de stream
 *
 * @param {number} streamerId
 * @param {number} participantCount - 1 à 2000
 * @returns {WheelPrediction}
 */
export function createSimulatedPrediction(streamerId, participantCount) {
  const count = Math.min(2000, Math.max(1, parseInt(participantCount, 10) || 12));
  const stamp = Date.now();

  const outcomes = [
    { id: `sim-${stamp}-a`, title: 'Victoire', color: 'blue' },
    { id: `sim-${stamp}-b`, title: 'Défaite', color: 'pink' }
  ];

  const { prediction } = upsertPrediction(streamerId, {
    id: `sim-${stamp}`,
    title: `Test – ${count} parieur${count > 1 ? 's' : ''} gagnant${count > 1 ? 's' : ''}`,
    status: 'resolved',
    winning_outcome_id: outcomes[0].id,
    outcomes: outcomes.map((o, i) => ({ ...o, users: i === 0 ? count : Math.ceil(count / 2), channel_points: 0 })),
    started_at: new Date(stamp - 120000).toISOString(),
    locked_at: new Date(stamp - 60000).toISOString(),
    ended_at: new Date(stamp).toISOString()
  }, { source: 'simulation' });

  const used = new Set();
  const insert = db.transaction(() => {
    // Les gagnants, puis une poignée de perdants pour que la liste ait l'air vraie
    const total = count + Math.ceil(count / 2);
    for (let i = 0; i < total; i++) {
      let name;
      do {
        name = FAKE_NAME_PARTS.start[randomInt(FAKE_NAME_PARTS.start.length)]
          + FAKE_NAME_PARTS.end[randomInt(FAKE_NAME_PARTS.end.length)]
          + (randomInt(3) === 0 ? '' : randomInt(10, 999));
      } while (used.has(name));
      used.add(name);

      const verified = randomInt(3) === 0;
      upsertParticipant(prediction.id, {
        twitchId: `sim-${stamp}-${i}`,
        login: name.toLowerCase(),
        name,
        outcomeId: i < count ? outcomes[0].id : outcomes[1].id,
        pointsUsed: verified ? 100 * (1 + randomInt(50)) : null,
        source: 'simulation',
        verified
      });
    }
  });
  insert();

  return getPredictionById(prediction.id);
}

// ============================================
// TEMPS RÉEL
// ============================================

/**
 * Diffuse un message sur le canal wheel d'une chaîne
 *
 * Topic écouté par l'overlay OBS et par le dashboard du streamer.
 *
 * @param {Object} streamer - Ligne de la table streamers
 * @param {Object} message - { type, data }
 * @returns {void}
 */
export function broadcastToChannel(streamer, message) {
  if (!global.broadcastFunction || !streamer?.twitch_login) return;
  global.broadcastFunction(`wheel-channel:${streamer.twitch_login.toLowerCase()}`, message);
}
