import db from '../database.js';
import { config } from '../config.js';
import { logActivity, ActivityType } from './activity.js';

/**
 * Crée un nouvel événement bingo
 */
export function createEvent(streamerId, options = {}) {
  const minNumber = options.minNumber || config.bingo.defaultMinNumber;
  const maxNumber = options.maxNumber || config.bingo.defaultMaxNumber;
  const winnersCount = options.winnersCount || 1;

  const stmt = db.prepare(`
    INSERT INTO events (streamer_id, name, min_number, max_number, claim_duration_seconds, one_per_user, draw_mode, show_usernames, winners_count, auto_confirm)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // claimDurationSeconds: 0 = pas d'expiration, donc on doit utiliser ?? au lieu de ||
  const claimDurationSeconds = options.claimDurationSeconds ?? config.bingo.defaultClaimDurationSeconds;

  const result = stmt.run(
    streamerId,
    options.name || `Bingo ${new Date().toLocaleDateString('fr-FR')}`,
    minNumber,
    maxNumber,
    claimDurationSeconds,
    options.onePerUser !== false ? 1 : 0,
    options.drawMode || 'manual',
    options.showUsernames !== false ? 1 : 0,
    winnersCount,
    options.autoConfirm ? 1 : 0
  );

  const eventId = result.lastInsertRowid;

  // Générer les numéros gagnants aléatoirement (CACHÉS)
  const allNumbers = [];
  for (let i = minNumber; i <= maxNumber; i++) {
    allNumbers.push(i);
  }

  // Mélanger et prendre les X premiers
  for (let i = allNumbers.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [allNumbers[i], allNumbers[j]] = [allNumbers[j], allNumbers[i]];
  }

  const winningNumbers = allNumbers.slice(0, Math.min(winnersCount, allNumbers.length));

  // Stocker les numéros gagnants (non révélés)
  const insertWinner = db.prepare(`
    INSERT INTO winners (event_id, number, draw_order, revealed)
    VALUES (?, ?, ?, 0)
  `);

  winningNumbers.forEach((num, index) => {
    insertWinner.run(eventId, num, index + 1);
  });

  console.log(`Événement créé avec numéros gagnants: ${winningNumbers.join(', ')}`);

  const eventName = options.name || `Bingo ${new Date().toLocaleDateString('fr-FR')}`;

  // Logger l'activité avec détails enrichis
  logActivity(eventId, ActivityType.EVENT_CREATED, {
    details: {
      eventName,
      minNumber,
      maxNumber,
      totalNumbers: maxNumber - minNumber + 1,
      winnersCount,
      claimDurationSeconds,
      noExpiration: claimDurationSeconds === 0,
      onePerUser: options.onePerUser !== false,
      drawMode: options.drawMode || 'manual',
      showUsernames: options.showUsernames !== false,
      autoConfirm: options.autoConfirm || false
    }
  });

  return getEventById(eventId);
}

/**
 * Récupère un événement par son ID
 */
export function getEventById(id) {
  return db.prepare('SELECT * FROM events WHERE id = ?').get(id);
}

/**
 * Récupère l'événement actif d'un streamer (open ou drawing)
 */
export function getActiveEvent(streamerId) {
  return db.prepare(`
    SELECT * FROM events
    WHERE streamer_id = ? AND status IN ('open', 'drawing')
    ORDER BY created_at DESC
    LIMIT 1
  `).get(streamerId);
}

/**
 * Récupère un streamer par son login Twitch
 */
export function getStreamerByLogin(twitchLogin) {
  return db.prepare(`
    SELECT * FROM streamers WHERE LOWER(twitch_login) = LOWER(?)
  `).get(twitchLogin);
}

/**
 * Récupère tous les événements d'un streamer
 */
export function getStreamerEvents(streamerId, limit = 20) {
  return db.prepare(`
    SELECT * FROM events 
    WHERE streamer_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(streamerId, limit);
}

/**
 * Ferme les participations (passe en mode tirage)
 */
export function stopClaims(eventId) {
  const event = getEventById(eventId);
  if (!event) throw new Error('Événement introuvable');
  if (event.status !== 'open') throw new Error('L\'événement n\'est pas ouvert');

  // Compter les participants avant de fermer
  const stats = db.prepare(`
    SELECT 
      COUNT(CASE WHEN status = 'claimed' THEN 1 END) as claimed,
      COUNT(CASE WHEN status = 'pending' THEN 1 END) as pending
    FROM claims WHERE event_id = ?
  `).get(eventId);

  db.prepare(`UPDATE events SET status = 'drawing' WHERE id = ?`).run(eventId);

  logActivity(eventId, ActivityType.EVENT_CLOSED, {
    details: {
      eventName: event.name,
      claimedCount: stats.claimed,
      pendingCount: stats.pending,
      totalParticipants: stats.claimed + stats.pending
    }
  });

  return getEventById(eventId);
}

/**
 * Rouvre les participations
 */
export function reopenClaims(eventId) {
  const event = getEventById(eventId);
  if (!event) throw new Error('Événement introuvable');
  if (event.status !== 'drawing') throw new Error('L\'événement n\'est pas en mode tirage');

  db.prepare(`UPDATE events SET status = 'open' WHERE id = ?`).run(eventId);

  logActivity(eventId, ActivityType.EVENT_REOPENED, {
    details: {
      eventName: event.name
    }
  });

  return getEventById(eventId);
}

/**
 * Termine l'événement
 */
export function finishEvent(eventId) {
  const event = getEventById(eventId);
  if (!event) throw new Error('Événement introuvable');
  if (event.status === 'completed') throw new Error('L\'événement est déjà terminé');

  // Récupérer les stats finales
  const stats = db.prepare(`
    SELECT COUNT(*) as claimed FROM claims WHERE event_id = ? AND status = 'claimed'
  `).get(eventId);

  const winners = db.prepare(`
    SELECT COUNT(*) as revealed FROM winners WHERE event_id = ? AND revealed = 1
  `).get(eventId);

  db.prepare(`UPDATE events SET status = 'completed', closed_at = unixepoch() WHERE id = ?`).run(eventId);

  logActivity(eventId, ActivityType.EVENT_FINISHED, {
    details: {
      eventName: event.name,
      totalParticipants: stats.claimed,
      winnersRevealed: winners.revealed,
      duration: Math.floor(Date.now() / 1000) - event.created_at
    }
  });

  return getEventById(eventId);
}

/**
 * Ferme un événement (legacy)
 */
export function closeEvent(eventId) {
  return stopClaims(eventId);
}

/**
 * Révèle une case : on découvre si elle est gagnante ou non
 */
export function revealNumber(eventId, number) {
  const event = getEventById(eventId);
  if (!event) throw new Error('Événement introuvable');
  if (event.status !== 'drawing') throw new Error('L\'événement doit être en mode révélation');

  // Vérifier que le numéro est dans la plage
  if (number < event.min_number || number > event.max_number) {
    throw new Error('Numéro hors de la plage');
  }

  // Vérifier si déjà révélé
  const alreadyRevealed = db.prepare(`
    SELECT * FROM revealed_cells WHERE event_id = ? AND number = ?
  `).get(eventId, number);

  if (alreadyRevealed) {
    return {
      number,
      isWinner: !!alreadyRevealed.is_winner,
      alreadyRevealed: true
    };
  }

  // Vérifier si ce numéro est un gagnant
  const winner = db.prepare(`
    SELECT * FROM winners WHERE event_id = ? AND number = ?
  `).get(eventId, number);

  // Récupérer le claim associé (si quelqu'un a pris ce numéro)
  const claim = db.prepare(`
    SELECT twitch_id, twitch_name 
    FROM claims 
    WHERE event_id = ? AND number = ? AND status = 'claimed'
  `).get(eventId, number);

  const isWinner = !!winner;

  // Enregistrer la révélation dans revealed_cells
  db.prepare(`
    INSERT INTO revealed_cells (event_id, number, is_winner)
    VALUES (?, ?, ?)
  `).run(eventId, number, isWinner ? 1 : 0);

  if (isWinner) {
    // Marquer aussi dans winners
    db.prepare(`
      UPDATE winners 
      SET revealed = 1, revealed_at = unixepoch(), twitch_id = ?, twitch_name = ?
      WHERE event_id = ? AND number = ?
    `).run(claim?.twitch_id || null, claim?.twitch_name || null, eventId, number);

    // Compter les gagnants révélés
    const progress = db.prepare(`
      SELECT 
        COUNT(*) as total,
        SUM(CASE WHEN revealed = 1 THEN 1 ELSE 0 END) as revealed
      FROM winners WHERE event_id = ?
    `).get(eventId);

    // Logger l'activité avec détails enrichis
    logActivity(eventId, ActivityType.WINNER_REVEALED, {
      twitchId: claim?.twitch_id,
      twitchName: claim?.twitch_name,
      number,
      details: {
        eventName: event.name,
        drawOrder: winner.draw_order,
        hasClaim: !!claim,
        winnersRevealed: progress.revealed,
        winnersTotal: progress.total
      }
    });

    return {
      number,
      isWinner: true,
      alreadyRevealed: false,
      twitchName: claim?.twitch_name || null,
      hasClaim: !!claim,
      drawOrder: winner.draw_order
    };
  } else {
    // Logger l'activité avec détails enrichis
    // NOTE: Désactivé car trop de logs pour les cases non gagnantes
    // logActivity(eventId, ActivityType.CELL_REVEALED, {
    //   number,
    //   details: {
    //     eventName: event.name,
    //     hasClaim: !!claim,
    //     twitchName: claim?.twitch_name || null
    //   }
    // });

    return {
      number,
      isWinner: false,
      alreadyRevealed: false,
      twitchName: claim?.twitch_name || null,
      hasClaim: !!claim
    };
  }
}

/**
 * Récupère toutes les cases révélées d'un événement
 */
export function getRevealedCells(eventId) {
  return db.prepare(`
    SELECT * FROM revealed_cells WHERE event_id = ?
  `).all(eventId);
}

/**
 * Récupère les numéros gagnants (pour l'admin - tous, pour public - seulement révélés)
 */
export function getWinningNumbers(eventId, includeHidden = false) {
  if (includeHidden) {
    return db.prepare(`
      SELECT * FROM winners WHERE event_id = ? ORDER BY draw_order
    `).all(eventId);
  } else {
    return db.prepare(`
      SELECT * FROM winners WHERE event_id = ? AND revealed = 1 ORDER BY draw_order
    `).all(eventId);
  }
}

/**
 * Vérifie si un numéro est gagnant (admin only)
 */
export function isWinningNumber(eventId, number) {
  const winner = db.prepare(`
    SELECT * FROM winners WHERE event_id = ? AND number = ?
  `).get(eventId, number);
  return !!winner;
}

/**
 * Récupère les gagnants révélés d'un événement (public)
 */
export function getEventWinners(eventId) {
  return db.prepare(`
    SELECT * FROM winners WHERE event_id = ? AND revealed = 1 ORDER BY draw_order
  `).all(eventId);
}

/**
 * Récupère TOUS les numéros gagnants (admin) - inclut les non-révélés
 */
export function getAllWinningNumbers(eventId) {
  return db.prepare(`
    SELECT * FROM winners WHERE event_id = ? ORDER BY draw_order
  `).all(eventId);
}

/**
 * Compte les gagnants révélés vs total
 */
export function getRevealProgress(eventId) {
  const stats = db.prepare(`
    SELECT 
      COUNT(*) as total,
      SUM(CASE WHEN revealed = 1 THEN 1 ELSE 0 END) as revealed
    FROM winners WHERE event_id = ?
  `).get(eventId);
  return { total: stats.total, revealed: stats.revealed };
}

/**
 * Régénère les numéros gagnants (reset les révélations, garde les participants)
 */
export function regenerateWinningNumbers(eventId) {
  const event = getEventById(eventId);
  if (!event) throw new Error('Événement introuvable');
  if (event.status !== 'drawing') throw new Error('L\'événement doit être en mode révélation');

  // Supprimer toutes les cases révélées
  db.prepare(`DELETE FROM revealed_cells WHERE event_id = ?`).run(eventId);

  // Supprimer les anciens numéros gagnants
  db.prepare(`DELETE FROM winners WHERE event_id = ?`).run(eventId);

  // Générer les nouveaux numéros gagnants aléatoirement
  const allNumbers = [];
  for (let i = event.min_number; i <= event.max_number; i++) {
    allNumbers.push(i);
  }

  // Mélanger et prendre les X premiers
  for (let i = allNumbers.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [allNumbers[i], allNumbers[j]] = [allNumbers[j], allNumbers[i]];
  }

  const winningNumbers = allNumbers.slice(0, Math.min(event.winners_count, allNumbers.length));

  // Stocker les nouveaux numéros gagnants (non révélés)
  const insertWinner = db.prepare(`
    INSERT INTO winners (event_id, number, draw_order, revealed)
    VALUES (?, ?, ?, 0)
  `);

  winningNumbers.forEach((num, index) => {
    insertWinner.run(eventId, num, index + 1);
  });

  console.log(`Numéros gagnants régénérés pour l'événement ${eventId}: ${winningNumbers.join(', ')}`);

  // Logger l'activité
  logActivity(eventId, ActivityType.WINNING_NUMBERS_REGENERATED, {
    details: {
      eventName: event.name,
      winnersCount: event.winners_count,
      newWinningNumbers: winningNumbers
    }
  });

  return {
    success: true,
    winnersCount: winningNumbers.length
  };
}

/**
 * Effectue le tirage au sort automatique (legacy)
 */
export function drawWinner(eventId) {
  const event = getEventById(eventId);
  if (!event) throw new Error('Événement introuvable');
  if (event.status !== 'closed') throw new Error('L\'événement doit être fermé avant le tirage');

  const existingWinners = getEventWinners(eventId);
  if (existingWinners.length > 0) throw new Error('Le tirage a déjà été effectué');

  let winningNumber;
  let winner = null;

  if (event.draw_mode === 'claimed_only') {
    const claimedNumbers = db.prepare(`
      SELECT number, twitch_id, twitch_name 
      FROM claims 
      WHERE event_id = ? AND status = 'claimed'
    `).all(eventId);

    if (claimedNumbers.length === 0) {
      throw new Error('Aucun numéro claimé pour effectuer le tirage');
    }

    const randomIndex = Math.floor(Math.random() * claimedNumbers.length);
    const selected = claimedNumbers[randomIndex];
    winningNumber = selected.number;
    winner = { twitchId: selected.twitch_id, twitchName: selected.twitch_name };
  } else {
    winningNumber = Math.floor(Math.random() * (event.max_number - event.min_number + 1)) + event.min_number;

    const claim = db.prepare(`
      SELECT twitch_id, twitch_name 
      FROM claims 
      WHERE event_id = ? AND number = ? AND status = 'claimed'
    `).get(eventId, winningNumber);

    if (claim) {
      winner = { twitchId: claim.twitch_id, twitchName: claim.twitch_name };
    }
  }

  // Utiliser la nouvelle fonction
  return selectWinner(eventId, winningNumber);
}

/**
 * Récupère les statistiques d'un événement
 */
export function getEventStats(eventId) {
  const event = getEventById(eventId);
  if (!event) return null;

  const totalNumbers = event.max_number - event.min_number + 1;

  const stats = db.prepare(`
    SELECT 
      COUNT(CASE WHEN status = 'claimed' THEN 1 END) as claimed,
      COUNT(CASE WHEN status = 'pending' THEN 1 END) as pending,
      COUNT(CASE WHEN status = 'expired' THEN 1 END) as expired,
      COUNT(DISTINCT twitch_id) as unique_participants
    FROM claims
    WHERE event_id = ?
  `).get(eventId);

  const revealedWinners = getEventWinners(eventId); // Seulement les révélés
  const revealProgress = getRevealProgress(eventId);

  return {
    ...event,
    totalNumbers,
    claimedCount: stats.claimed,
    pendingCount: stats.pending,
    expiredCount: stats.expired,
    availableCount: totalNumbers - stats.claimed - stats.pending,
    uniqueParticipants: stats.unique_participants,
    winners: revealedWinners,
    winnersRevealed: revealProgress.revealed,
    winnersTotal: revealProgress.total,
    winnersRemaining: revealProgress.total - revealProgress.revealed
  };
}

