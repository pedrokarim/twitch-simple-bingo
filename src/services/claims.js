import db from '../database.js';
import jwt from 'jsonwebtoken';
import { nanoid } from 'nanoid';
import { config } from '../config.js';
import { getEventById } from './events.js';
import { logActivity, ActivityType } from './activity.js';

/**
 * Génère un token de claim signé
 */
function generateClaimToken(eventId, number, twitchId) {
  const uniqueId = nanoid(16);
  return jwt.sign(
    { eventId, number, twitchId, jti: uniqueId },
    config.jwt.secret,
    { expiresIn: '1h' }
  );
}

/**
 * Vérifie si un utilisateur a déjà un claim actif sur l'événement
 */
export function hasUserClaim(eventId, twitchId) {
  const claim = db.prepare(`
    SELECT * FROM claims 
    WHERE event_id = ? AND twitch_id = ? AND status IN ('pending', 'claimed')
  `).get(eventId, twitchId);
  return !!claim;
}

/**
 * Attribue un numéro aléatoire à un utilisateur
 */
export function assignNumber(eventId, twitchId, twitchName) {
  const event = getEventById(eventId);
  if (!event) throw new Error('Événement introuvable');
  if (event.status !== 'open') throw new Error('L\'événement n\'est plus ouvert');

  // Vérifier si l'utilisateur a déjà un claim (si one_per_user activé)
  if (event.one_per_user && hasUserClaim(eventId, twitchId)) {
    throw new Error('Vous avez déjà un numéro attribué');
  }

  // Nettoyer les claims expirés
  expirePendingClaims(eventId);

  // Récupérer les numéros déjà pris
  const takenNumbers = db.prepare(`
    SELECT number FROM claims 
    WHERE event_id = ? AND status IN ('pending', 'claimed')
  `).all(eventId).map(r => r.number);

  // Générer la liste des numéros disponibles
  const allNumbers = [];
  for (let i = event.min_number; i <= event.max_number; i++) {
    if (!takenNumbers.includes(i)) {
      allNumbers.push(i);
    }
  }

  if (allNumbers.length === 0) {
    throw new Error('Plus de numéros disponibles');
  }

  // Choisir un numéro aléatoire
  const randomIndex = Math.floor(Math.random() * allNumbers.length);
  const number = allNumbers[randomIndex];

  // Générer le token de claim
  const claimToken = generateClaimToken(eventId, number, twitchId);

  // Si claim_duration_seconds est 0, pas d'expiration (on met une valeur très lointaine)
  const hasExpiration = event.claim_duration_seconds > 0;
  const expiresAt = hasExpiration
    ? Math.floor(Date.now() / 1000) + event.claim_duration_seconds
    : 2147483647; // Max timestamp (année 2038) = pas d'expiration

  // Vérifier si auto-confirmation est activée
  const autoConfirm = event.auto_confirm === 1;
  const claimedAt = autoConfirm ? Math.floor(Date.now() / 1000) : null;
  const status = autoConfirm ? 'claimed' : 'pending';

  // Insérer le claim
  const stmt = db.prepare(`
    INSERT INTO claims (event_id, number, twitch_id, twitch_name, claim_token, expires_at, status, claimed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  try {
    stmt.run(eventId, number, twitchId, twitchName, claimToken, expiresAt, status, claimedAt);
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT') {
      // Collision, réessayer
      return assignNumber(eventId, twitchId, twitchName);
    }
    throw err;
  }

  const claimUrl = `${config.baseUrl}/claim/${claimToken}`;

  // Logger l'activité avec détails enrichis
  if (autoConfirm) {
    // Si auto-confirmé, logger directement comme confirmé
    logActivity(eventId, ActivityType.LINK_CLAIMED, {
      twitchId,
      twitchName,
      number,
      details: {
        autoConfirm: true,
        eventName: event.name
      }
    });
  } else {
    logActivity(eventId, ActivityType.LINK_CREATED, {
      twitchId,
      twitchName,
      number,
      details: {
        claimUrl,
        expiresAt: hasExpiration ? expiresAt : null,
        expiresIn: hasExpiration ? event.claim_duration_seconds : null,
        noExpiration: !hasExpiration,
        eventName: event.name
      }
    });
  }

  return {
    number,
    claimToken,
    claimUrl,
    expiresAt: hasExpiration ? expiresAt : null,
    expiresIn: hasExpiration ? event.claim_duration_seconds : null,
    noExpiration: !hasExpiration,
    autoConfirmed: autoConfirm,
    status
  };
}

/**
 * Régénère le token et le lien de claim pour un utilisateur
 */
export function regenerateClaimToken(eventId, twitchId) {
  const event = getEventById(eventId);
  if (!event) throw new Error('Événement introuvable');

  // Trouver le claim existant (même s'il est expiré, on peut le régénérer)
  const claim = db.prepare(`
    SELECT * FROM claims 
    WHERE event_id = ? AND twitch_id = ? AND status IN ('pending', 'expired')
  `).get(eventId, twitchId);

  if (!claim) {
    throw new Error('Aucun claim trouvé pour cet utilisateur');
  }

  // Si le claim est expiré, on le remet en pending avant de régénérer
  const now = Math.floor(Date.now() / 1000);
  if (claim.status === 'expired' || now > claim.expires_at) {
    // Remettre le statut à pending
    db.prepare(`UPDATE claims SET status = 'pending' WHERE id = ?`).run(claim.id);
  }

  // Générer un nouveau token
  const newToken = generateClaimToken(eventId, claim.number, twitchId);

  // Si claim_duration_seconds est 0, pas d'expiration
  const hasExpiration = event.claim_duration_seconds > 0;
  const newExpiresAt = hasExpiration
    ? Math.floor(Date.now() / 1000) + event.claim_duration_seconds
    : 2147483647; // Max timestamp = pas d'expiration

  // Mettre à jour le claim
  db.prepare(`
    UPDATE claims 
    SET claim_token = ?, expires_at = ?, assigned_at = unixepoch()
    WHERE id = ?
  `).run(newToken, newExpiresAt, claim.id);

  const claimUrl = `${config.baseUrl}/claim/${newToken}`;

  // Logger l'activité avec détails enrichis
  logActivity(eventId, ActivityType.LINK_REGENERATED, {
    twitchId,
    twitchName: claim.twitch_name,
    number: claim.number,
    details: {
      claimUrl,
      previousStatus: claim.status,
      expiresAt: hasExpiration ? newExpiresAt : null,
      expiresIn: hasExpiration ? event.claim_duration_seconds : null,
      noExpiration: !hasExpiration,
      eventName: event.name
    }
  });

  return {
    number: claim.number,
    claimToken: newToken,
    claimUrl,
    expiresAt: hasExpiration ? newExpiresAt : null,
    expiresIn: hasExpiration ? event.claim_duration_seconds : null,
    noExpiration: !hasExpiration,
    twitchName: claim.twitch_name
  };
}

/**
 * Valide un claim via son token
 */
export function validateClaim(claimToken) {
  const claim = db.prepare(`
    SELECT c.*, e.status as event_status 
    FROM claims c
    JOIN events e ON c.event_id = e.id
    WHERE c.claim_token = ?
  `).get(claimToken);

  if (!claim) {
    throw new Error('Token de claim invalide');
  }

  if (claim.status === 'claimed') {
    return { success: true, alreadyClaimed: true, claim };
  }

  if (claim.status === 'expired') {
    throw new Error('Ce claim a expiré');
  }

  if (claim.event_status !== 'open') {
    throw new Error('L\'événement est terminé');
  }

  const now = Math.floor(Date.now() / 1000);
  // Vérifier l'expiration seulement si le claim a une limite (expires_at < 2147483647)
  if (claim.expires_at < 2147483647 && now > claim.expires_at) {
    // Marquer comme expiré
    db.prepare(`UPDATE claims SET status = 'expired' WHERE id = ?`).run(claim.id);
    throw new Error('Ce claim a expiré');
  }

  // Valider le claim
  const claimedAt = Math.floor(Date.now() / 1000);
  db.prepare(`
    UPDATE claims SET status = 'claimed', claimed_at = ? WHERE id = ?
  `).run(claimedAt, claim.id);

  // Calculer le temps de réponse
  const responseTime = claimedAt - claim.assigned_at;

  // Logger l'activité avec détails enrichis
  logActivity(claim.event_id, ActivityType.LINK_CLAIMED, {
    twitchId: claim.twitch_id,
    twitchName: claim.twitch_name,
    number: claim.number,
    details: {
      responseTime,
      assignedAt: claim.assigned_at,
      claimedAt
    }
  });

  return {
    success: true,
    alreadyClaimed: false,
    claim: db.prepare('SELECT * FROM claims WHERE id = ?').get(claim.id)
  };
}

/**
 * Récupère les infos d'un claim par son token (sans le valider)
 */
export function getClaimByToken(claimToken) {
  return db.prepare(`
    SELECT c.*, e.name as event_name, e.status as event_status, e.min_number, e.max_number
    FROM claims c
    JOIN events e ON c.event_id = e.id
    WHERE c.claim_token = ?
  `).get(claimToken);
}

/**
 * Récupère tous les claims d'un événement
 */
export function getEventClaims(eventId) {
  return db.prepare(`
    SELECT * FROM claims 
    WHERE event_id = ?
    ORDER BY number
  `).all(eventId);
}

/**
 * Expire les claims en attente dépassés
 * Note: Les claims avec expires_at >= 2147483647 (pas d'expiration) ne sont jamais expirés
 */
export function expirePendingClaims(eventId) {
  const now = Math.floor(Date.now() / 1000);
  return db.prepare(`
    UPDATE claims 
    SET status = 'expired'
    WHERE event_id = ? AND status = 'pending' AND expires_at < ? AND expires_at < 2147483647
  `).run(eventId, now);
}

/**
 * Libère manuellement un numéro (admin)
 */
export function releaseNumber(eventId, number) {
  // Récupérer les infos complètes du claim avant de le supprimer
  const claim = db.prepare(`
    SELECT c.*, e.name as event_name 
    FROM claims c 
    JOIN events e ON e.id = c.event_id
    WHERE c.event_id = ? AND c.number = ?
  `).get(eventId, number);

  const result = db.prepare(`
    DELETE FROM claims 
    WHERE event_id = ? AND number = ?
  `).run(eventId, number);

  // Logger l'activité si le claim existait
  if (claim) {
    logActivity(eventId, ActivityType.LINK_REVOKED, {
      twitchId: claim.twitch_id,
      twitchName: claim.twitch_name,
      number,
      details: {
        previousStatus: claim.status,
        assignedAt: claim.assigned_at,
        claimedAt: claim.claimed_at,
        eventName: claim.event_name
      }
    });
  }

  return result;
}

/**
 * Récupère la grille complète d'un événement
 * @param {number} eventId
 * @param {boolean} isAdmin - Si true, montre quelles cases sont gagnantes (pour le streamer)
 */
export function getEventGrid(eventId, isAdmin = false) {
  const event = getEventById(eventId);
  if (!event) return null;

  const claims = getEventClaims(eventId);
  const now = Math.floor(Date.now() / 1000);

  // Récupérer les gagnants
  const winners = db.prepare(`
    SELECT number, twitch_name, draw_order, revealed FROM winners WHERE event_id = ? ORDER BY draw_order
  `).all(eventId);

  // Récupérer TOUTES les cases révélées (gagnantes ou non)
  const revealedCells = db.prepare(`
    SELECT number, is_winner FROM revealed_cells WHERE event_id = ?
  `).all(eventId);

  const revealedCellsMap = new Map(revealedCells.map(r => [r.number, r.is_winner]));
  const allWinnerNumbers = new Set(winners.map(w => w.number));
  const revealedWinners = winners.filter(w => w.revealed);

  // Construire la grille
  const grid = [];
  for (let i = event.min_number; i <= event.max_number; i++) {
    const claim = claims.find(c => c.number === i);
    const winnerInfo = winners.find(w => w.number === i);
    const isRevealed = revealedCellsMap.has(i);
    const isWinningNumber = allWinnerNumbers.has(i);
    const revealedAsWinner = revealedCellsMap.get(i) === 1;

    let cellData = { number: i, revealed: isRevealed };

    if (!claim) {
      cellData.status = 'available';
    } else if (claim.status === 'claimed') {
      cellData.status = 'claimed';
      cellData.twitchName = event.show_usernames ? claim.twitch_name : null;
      cellData.claimedAt = claim.claimed_at;
    } else if (claim.status === 'pending') {
      // Vérifier si le claim a une expiration (expires_at < 2147483647)
      const hasExpiration = claim.expires_at < 2147483647;
      const expired = hasExpiration && now > claim.expires_at;
      if (expired) {
        cellData.status = 'available';
      } else {
        cellData.status = 'pending';
        cellData.twitchName = event.show_usernames ? claim.twitch_name : null;
        if (hasExpiration) {
          cellData.expiresAt = claim.expires_at;
          cellData.remainingSeconds = claim.expires_at - now;
        } else {
          cellData.noExpiration = true;
        }
      }
    } else {
      cellData.status = 'available';
    }

    // Info de révélation
    if (isRevealed) {
      cellData.isWinner = revealedAsWinner;
      if (revealedAsWinner && winnerInfo) {
        cellData.drawOrder = winnerInfo.draw_order;
        cellData.winnerName = winnerInfo.twitch_name;
      }
    } else if (isAdmin && isWinningNumber) {
      // Admin peut voir que c'est un numéro gagnant (mais pas révélé)
      cellData.isWinningNumber = true;
    }

    grid.push(cellData);
  }

  // Stats de révélation
  const revealProgress = {
    total: winners.length,
    revealed: revealedWinners.length,
    cellsRevealed: revealedCells.length,
    totalCells: event.max_number - event.min_number + 1
  };

  return {
    event: {
      id: event.id,
      name: event.name,
      status: event.status,
      minNumber: event.min_number,
      maxNumber: event.max_number,
      winnersCount: event.winners_count
    },
    winners: revealedWinners,
    revealProgress,
    grid
  };
}

