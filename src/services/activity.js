import { db } from '../database.js';

/**
 * Types d'actions pour les logs d'activité
 */
export const ActivityType = {
  LINK_CREATED: 'link_created',
  LINK_CLAIMED: 'link_claimed',
  LINK_EXPIRED: 'link_expired',
  LINK_REGENERATED: 'link_regenerated',
  LINK_REVOKED: 'link_revoked',
  EVENT_CREATED: 'event_created',
  EVENT_CLOSED: 'event_closed',
  EVENT_REOPENED: 'event_reopened',
  EVENT_FINISHED: 'event_finished',
  WINNER_REVEALED: 'winner_revealed',
  CELL_REVEALED: 'cell_revealed',
  WINNING_NUMBERS_REGENERATED: 'winning_numbers_regenerated'
};

/**
 * Enregistre une activité avec détails enrichis
 * @param {number} eventId - ID de l'événement
 * @param {string} action - Type d'action (ActivityType)
 * @param {object} options - Options supplémentaires
 * @param {string} options.twitchId - ID Twitch de l'utilisateur
 * @param {string} options.twitchName - Nom Twitch de l'utilisateur
 * @param {number} options.number - Numéro de case concerné
 * @param {object} options.details - Détails supplémentaires (sera JSON stringifié)
 */
export function logActivity(eventId, action, options = {}) {
  const { twitchId, twitchName, number, details } = options;

  // Convertir les détails en JSON si c'est un objet
  const detailsStr = details ? (typeof details === 'string' ? details : JSON.stringify(details)) : null;

  db.prepare(`
    INSERT INTO activity_logs (event_id, action, twitch_id, twitch_name, number, details)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(eventId, action, twitchId || null, twitchName || null, number || null, detailsStr);
}

/**
 * Récupère les activités d'un événement
 */
export function getEventActivities(eventId, limit = 100) {
  return db.prepare(`
    SELECT * FROM activity_logs 
    WHERE event_id = ? 
    ORDER BY created_at DESC 
    LIMIT ?
  `).all(eventId, limit);
}

/**
 * Récupère les activités récentes pour un streamer (tous ses événements)
 */
export function getRecentActivities(streamerId, limit = 50) {
  return db.prepare(`
    SELECT al.*, e.name as event_name
    FROM activity_logs al
    JOIN events e ON e.id = al.event_id
    WHERE e.streamer_id = ?
    ORDER BY al.created_at DESC
    LIMIT ?
  `).all(streamerId, limit);
}

/**
 * Formate une activité pour l'affichage
 */
export function formatActivity(activity) {
  const time = new Date(activity.created_at * 1000);
  const timeStr = time.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const dateStr = time.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
  const fullDateStr = `${dateStr} à ${timeStr}`;

  // Parser les détails JSON
  let details = null;
  if (activity.details) {
    try {
      details = typeof activity.details === 'string' ? JSON.parse(activity.details) : activity.details;
    } catch (e) {
      details = { raw: activity.details };
    }
  }

  let icon, message, subtitle;

  switch (activity.action) {
    case ActivityType.LINK_CREATED:
      icon = '🎫';
      message = `Lien créé pour <strong>${activity.twitch_name}</strong>`;
      subtitle = `Case #${activity.number}`;
      break;
    case ActivityType.LINK_CLAIMED:
      icon = '✅';
      message = `<strong>${activity.twitch_name}</strong> a confirmé`;
      subtitle = `Case #${activity.number}${details?.responseTime ? ` • Temps de réponse: ${formatDuration(details.responseTime)}` : ''}`;
      break;
    case ActivityType.LINK_EXPIRED:
      icon = '⏰';
      message = `Lien expiré`;
      subtitle = `${activity.twitch_name} - Case #${activity.number}`;
      break;
    case ActivityType.LINK_REGENERATED:
      icon = '🔄';
      message = `Lien régénéré pour <strong>${activity.twitch_name}</strong>`;
      subtitle = `Case #${activity.number}`;
      break;
    case ActivityType.LINK_REVOKED:
      icon = '🗑️';
      message = `Participation révoquée`;
      subtitle = `${activity.twitch_name || 'Inconnu'} - Case #${activity.number}`;
      break;
    case ActivityType.EVENT_CREATED:
      icon = '🎲';
      message = `Événement créé`;
      subtitle = details?.eventName || '';
      break;
    case ActivityType.EVENT_CLOSED:
      icon = '🛑';
      message = `Participations fermées`;
      subtitle = details?.totalParticipants ? `${details.totalParticipants} participants` : '';
      break;
    case ActivityType.EVENT_REOPENED:
      icon = '↩️';
      message = `Participations réouvertes`;
      subtitle = details?.eventName || '';
      break;
    case ActivityType.EVENT_FINISHED:
      icon = '🏁';
      message = `Événement terminé`;
      subtitle = details?.totalParticipants ? `${details.totalParticipants} participants, ${details.winnersRevealed} gagnants` : '';
      break;
    case ActivityType.WINNER_REVEALED:
      icon = '🏆';
      message = `Gagnant révélé : case #${activity.number}`;
      subtitle = activity.twitch_name ? `🎉 ${activity.twitch_name}${details?.drawOrder ? ` (${details.drawOrder}${details.drawOrder === 1 ? 'er' : 'ème'} gagnant)` : ''}` : 'Case non réclamée';
      break;
    case ActivityType.CELL_REVEALED:
      icon = '📦';
      message = `Case #${activity.number} révélée`;
      subtitle = details?.twitchName ? `Réclamée par ${details.twitchName}` : 'Non réclamée';
      break;
    case ActivityType.WINNING_NUMBERS_REGENERATED:
      icon = '🔀';
      message = `Cases gagnantes recalculées`;
      subtitle = details?.winnersCount ? `${details.winnersCount} nouveaux numéros gagnants` : '';
      break;
    default:
      icon = '📋';
      message = activity.action;
      subtitle = '';
  }

  // Indicateur si l'activité a des détails
  const hasDetails = !!details && Object.keys(details).length > 0;

  return {
    ...activity,
    icon,
    message,
    subtitle,
    timeStr,
    dateStr,
    fullDateStr,
    details,
    hasDetails
  };
}

/**
 * Formate une durée en secondes en texte lisible
 */
function formatDuration(seconds) {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  return `${hours}h ${mins}m`;
}
