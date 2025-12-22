import { Router } from 'express';
import * as eventsService from '../services/events.js';
import * as claimsService from '../services/claims.js';
import * as twitchService from '../services/twitch.js';
import * as eventsubService from '../services/eventsub-ws.js';
import * as activityService from '../services/activity.js';
import { config } from '../config.js';

const router = Router();

// Middleware d'authentification requis pour les routes admin
function requireAuth(req, res, next) {
  if (!req.streamer) {
    return res.status(401).json({ error: 'Non authentifié' });
  }
  next();
}

// ============================================
// ROUTES PUBLIQUES
// ============================================

/**
 * Récupère les valeurs par défaut de configuration (pour le formulaire)
 */
router.get('/config/defaults', (req, res) => {
  res.json({
    defaultClaimDurationSeconds: config.bingo.defaultClaimDurationSeconds,
    defaultMinNumber: config.bingo.defaultMinNumber,
    defaultMaxNumber: config.bingo.defaultMaxNumber
  });
});

/**
 * Récupère la grille d'un événement (publique - sans révéler les gagnants non découverts)
 */
router.get('/events/:eventId/grid', (req, res) => {
  try {
    const grid = claimsService.getEventGrid(parseInt(req.params.eventId), false);
    if (!grid) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }
    res.json(grid);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Récupère l'événement actif d'un streamer par son login (pour l'URL live)
 */
router.get('/live/:twitchLogin', (req, res) => {
  try {
    const twitchLogin = req.params.twitchLogin.toLowerCase();

    // Trouver le streamer par son login
    const streamer = eventsService.getStreamerByLogin(twitchLogin);
    if (!streamer) {
      return res.json({
        status: 'no_streamer',
        message: 'Streamer introuvable',
        twitchLogin
      });
    }

    // Récupérer l'événement actif
    const event = eventsService.getActiveEvent(streamer.id);
    if (!event) {
      return res.json({
        status: 'no_event',
        message: 'Aucun événement en cours',
        streamerName: streamer.twitch_display_name,
        twitchLogin
      });
    }

    // Récupérer la grille
    const grid = claimsService.getEventGrid(event.id, false);

    res.json({
      status: 'active',
      eventId: event.id,
      streamerName: streamer.twitch_display_name,
      twitchLogin,
      ...grid
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Récupère la grille d'un événement (admin - peut voir les numéros gagnants)
 */
router.get('/admin/events/:eventId/grid', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }
    const grid = claimsService.getEventGrid(event.id, true); // isAdmin = true
    res.json(grid);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Récupère les infos d'un claim (pour la page de claim)
 */
router.get('/claim/:token', (req, res) => {
  try {
    const claim = claimsService.getClaimByToken(req.params.token);
    if (!claim) {
      return res.status(404).json({ error: 'Claim introuvable' });
    }

    const now = Math.floor(Date.now() / 1000);
    // Vérifier si le claim a une expiration (expires_at < 2147483647)
    const hasExpiration = claim.expires_at < 2147483647;
    const expired = claim.status === 'pending' && hasExpiration && now > claim.expires_at;

    res.json({
      number: claim.number,
      eventName: claim.event_name,
      eventStatus: claim.event_status,
      status: expired ? 'expired' : claim.status,
      twitchName: claim.twitch_name,
      expiresAt: hasExpiration ? claim.expires_at : null,
      remainingSeconds: hasExpiration ? Math.max(0, claim.expires_at - now) : null,
      noExpiration: !hasExpiration
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Valide un claim
 */
router.post('/claim/:token/validate', (req, res) => {
  try {
    const result = claimsService.validateClaim(req.params.token);

    // Notifier via WebSocket
    if (req.app.locals.broadcast) {
      const grid = claimsService.getEventGrid(result.claim.event_id);
      req.app.locals.broadcast(result.claim.event_id, { type: 'grid_update', data: grid });
    }

    res.json({
      success: true,
      message: result.alreadyClaimed ? 'Déjà confirmé' : 'Numéro confirmé !',
      number: result.claim.number
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ============================================
// ROUTES ADMIN (STREAMER)
// ============================================

/**
 * Liste les événements du streamer
 */
router.get('/admin/events', requireAuth, (req, res) => {
  try {
    const events = eventsService.getStreamerEvents(req.streamer.id);
    res.json(events);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Récupère l'événement actif
 */
router.get('/admin/events/active', requireAuth, (req, res) => {
  try {
    const event = eventsService.getActiveEvent(req.streamer.id);
    if (!event) {
      return res.json(null);
    }
    res.json(eventsService.getEventStats(event.id));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Crée un nouvel événement
 */
router.post('/admin/events', requireAuth, (req, res) => {
  try {
    console.log('Création événement - Body:', req.body);
    console.log('Création événement - Streamer:', req.streamer?.id);

    // Vérifier qu'il n'y a pas d'événement actif
    const active = eventsService.getActiveEvent(req.streamer.id);
    if (active) {
      return res.status(400).json({ error: 'Un événement est déjà en cours. Fermez-le d\'abord.' });
    }

    const event = eventsService.createEvent(req.streamer.id, {
      name: req.body.name,
      minNumber: req.body.minNumber,
      maxNumber: req.body.maxNumber,
      claimDurationSeconds: req.body.claimDurationSeconds,
      onePerUser: req.body.onePerUser,
      drawMode: req.body.drawMode || 'manual',
      showUsernames: req.body.showUsernames,
      winnersCount: req.body.winnersCount,
      autoConfirm: req.body.autoConfirm
    });

    console.log('Événement créé:', event);
    res.json(event);
  } catch (err) {
    console.error('Erreur création événement:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Récupère un événement spécifique avec stats
 */
router.get('/admin/events/:eventId', requireAuth, (req, res) => {
  try {
    const stats = eventsService.getEventStats(parseInt(req.params.eventId));
    if (!stats || stats.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Récupère les claims d'un événement (admin)
 */
router.get('/admin/events/:eventId/claims', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }
    const claims = claimsService.getEventClaims(event.id);
    res.json(claims);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Régénère le lien de claim pour un utilisateur
 */
router.post('/admin/events/:eventId/claims/regenerate', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const { twitchId } = req.body;
    if (!twitchId) {
      return res.status(400).json({ error: 'twitchId requis' });
    }

    const result = claimsService.regenerateClaimToken(event.id, twitchId);

    // Notifier via WebSocket
    if (req.app.locals.broadcast) {
      const grid = claimsService.getEventGrid(event.id);
      req.app.locals.broadcast(event.id, { type: 'grid_update', data: grid });
    }

    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Ferme les participations (passe en mode tirage)
 */
router.post('/admin/events/:eventId/stop-claims', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const updated = eventsService.stopClaims(event.id);

    if (req.app.locals.broadcast) {
      const grid = claimsService.getEventGrid(event.id);
      req.app.locals.broadcast(event.id, { type: 'status_change', data: { status: 'drawing', grid } });
    }

    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Rouvre les participations
 */
router.post('/admin/events/:eventId/reopen', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const updated = eventsService.reopenClaims(event.id);

    if (req.app.locals.broadcast) {
      const grid = claimsService.getEventGrid(event.id);
      req.app.locals.broadcast(event.id, { type: 'status_change', data: { status: 'open', grid } });
    }

    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Régénère les numéros gagnants (reset les révélations, garde les participants)
 */
router.post('/admin/events/:eventId/regenerate-winners', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const result = eventsService.regenerateWinningNumbers(event.id);

    // Notifier via WebSocket
    if (req.app.locals.broadcast) {
      const grid = claimsService.getEventGrid(event.id, true);
      req.app.locals.broadcast(event.id, { type: 'grid_update', data: grid });
    }

    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Termine l'événement
 */
router.post('/admin/events/:eventId/finish', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const updated = eventsService.finishEvent(event.id);

    if (req.app.locals.broadcast) {
      const grid = claimsService.getEventGrid(event.id);
      req.app.locals.broadcast(event.id, { type: 'event_completed', data: grid });
    }

    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Ferme un événement (legacy - redirige vers stop-claims)
 */
router.post('/admin/events/:eventId/close', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const updated = eventsService.stopClaims(event.id);

    if (req.app.locals.broadcast) {
      const grid = claimsService.getEventGrid(event.id);
      req.app.locals.broadcast(event.id, { type: 'event_closed', data: grid });
    }

    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Révèle une case : découvre si elle est gagnante ou non
 */
router.post('/admin/events/:eventId/reveal/:number', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const result = eventsService.revealNumber(event.id, parseInt(req.params.number));

    // Notifier via WebSocket
    if (req.app.locals.broadcast) {
      const grid = claimsService.getEventGrid(event.id);
      req.app.locals.broadcast(event.id, {
        type: 'number_revealed',
        data: {
          ...result,
          grid
        }
      });
    }

    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Récupère les gagnants d'un événement
 */
router.get('/admin/events/:eventId/winners', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const winners = eventsService.getEventWinners(event.id);
    res.json(winners);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Annule un gagnant
 */
router.delete('/admin/events/:eventId/winners/:number', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const removed = eventsService.removeWinner(event.id, parseInt(req.params.number));

    if (req.app.locals.broadcast) {
      const grid = claimsService.getEventGrid(event.id);
      req.app.locals.broadcast(event.id, { type: 'grid_update', data: grid });
    }

    res.json({ success: removed });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Récupère les activités d'un événement
 */
router.get('/admin/events/:eventId/activities', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const limit = parseInt(req.query.limit) || 100;
    const activities = activityService.getEventActivities(event.id, limit);

    // Formater les activités
    const formatted = activities.map(a => activityService.formatActivity(a));

    res.json(formatted);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Récupère les activités récentes du streamer (tous événements)
 */
router.get('/admin/activities', requireAuth, (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const activities = activityService.getRecentActivities(req.streamer.id, limit);

    // Formater les activités
    const formatted = activities.map(a => activityService.formatActivity(a));

    res.json(formatted);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Récupère tous les claims d'un événement (pour l'historique)
 */
router.get('/admin/events/:eventId/all-claims', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const claims = claimsService.getEventClaims(event.id);
    res.json(claims);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Effectue le tirage au sort automatique (legacy)
 */
router.post('/admin/events/:eventId/draw', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const result = eventsService.drawWinner(event.id);

    // Notifier via WebSocket
    if (req.app.locals.broadcast) {
      req.app.locals.broadcast(event.id, {
        type: 'draw_result',
        data: {
          winningNumber: result.number,
          winner: { twitchName: result.twitchName, twitchId: result.twitchId }
        }
      });
    }

    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Libère un numéro (admin)
 */
router.delete('/admin/events/:eventId/claims/:number', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    claimsService.releaseNumber(event.id, parseInt(req.params.number));

    // Notifier via WebSocket
    if (req.app.locals.broadcast) {
      const grid = claimsService.getEventGrid(event.id);
      req.app.locals.broadcast(event.id, { type: 'grid_update', data: grid });
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Simule une récompense Twitch (pour tests sans EventSub)
 */
router.post('/admin/events/:eventId/simulate-reward', requireAuth, (req, res) => {
  try {
    const event = eventsService.getEventById(parseInt(req.params.eventId));
    if (!event || event.streamer_id !== req.streamer.id) {
      return res.status(404).json({ error: 'Événement introuvable' });
    }

    const { twitchId, twitchName } = req.body;
    if (!twitchId || !twitchName) {
      return res.status(400).json({ error: 'twitchId et twitchName requis' });
    }

    const result = claimsService.assignNumber(event.id, twitchId, twitchName);

    // Notifier via WebSocket
    if (req.app.locals.broadcast) {
      const grid = claimsService.getEventGrid(event.id);
      req.app.locals.broadcast(event.id, { type: 'grid_update', data: grid });
    }

    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Récupère les récompenses de points de chaîne du streamer
 */
router.get('/admin/rewards', requireAuth, async (req, res) => {
  try {
    const streamer = req.streamer;

    // Vérifier si le token est expiré
    const now = Math.floor(Date.now() / 1000);
    let accessToken = streamer.access_token;

    if (streamer.token_expires_at && now >= streamer.token_expires_at - 60) {
      // Rafraîchir le token
      const tokens = await twitchService.refreshAccessToken(streamer.refresh_token);
      const expiresAt = Math.floor(Date.now() / 1000) + tokens.expires_in;
      const db = (await import('../database.js')).db;
      db.prepare(`
        UPDATE streamers SET access_token = ?, token_expires_at = ? WHERE id = ?
      `).run(tokens.access_token, expiresAt, streamer.id);
      accessToken = tokens.access_token;
    }

    const rewards = await twitchService.getChannelRewards(accessToken, streamer.twitch_id);

    res.json({
      rewards: rewards.map(r => ({
        id: r.id,
        title: r.title,
        cost: r.cost,
        prompt: r.prompt,
        is_enabled: r.is_enabled,
        is_user_input_required: r.is_user_input_required,
        max_per_stream: r.max_per_stream_setting?.max_per_stream,
        max_per_user_per_stream: r.max_per_user_per_stream_setting?.max_per_user_per_stream
      })),
      linkedRewardId: streamer.bingo_reward_id || null
    });
  } catch (err) {
    console.error('Erreur récupération récompenses:', err);

    // Si l'utilisateur n'est pas Affiliate, retourner un code spécial
    if (err.message === 'NOT_AFFILIATE') {
      return res.status(403).json({
        error: 'NOT_AFFILIATE',
        message: 'Tu dois être Twitch Affiliate ou Partner pour utiliser les récompenses de points de chaîne.'
      });
    }

    res.status(500).json({ error: err.message });
  }
});

/**
 * Lie une récompense au bingo
 */
router.post('/admin/rewards/link', requireAuth, async (req, res) => {
  try {
    const { rewardId } = req.body;

    if (!rewardId) {
      return res.status(400).json({ error: 'rewardId requis' });
    }

    const streamer = req.streamer;

    // Sauvegarder le reward_id
    twitchService.setBingoRewardId(streamer.id, rewardId);

    // Si on a un session_id EventSub, créer/mettre à jour la subscription
    if (streamer.eventsub_session_id) {
      try {
        // Vérifier si le token est expiré
        const now = Math.floor(Date.now() / 1000);
        let accessToken = streamer.access_token;

        if (streamer.token_expires_at && now >= streamer.token_expires_at - 60) {
          const tokens = await twitchService.refreshAccessToken(streamer.refresh_token);
          const expiresAt = Math.floor(Date.now() / 1000) + tokens.expires_in;
          const db = (await import('../database.js')).db;
          db.prepare(`
            UPDATE streamers SET access_token = ?, token_expires_at = ? WHERE id = ?
          `).run(tokens.access_token, expiresAt, streamer.id);
          accessToken = tokens.access_token;
        }

        await twitchService.createEventSubSubscription(
          accessToken,
          streamer.eventsub_session_id,
          streamer.twitch_id
        );
      } catch (err) {
        console.error('Erreur création subscription:', err);
        // Ne pas bloquer, on continue quand même
      }
    } else {
      // Pas de session EventSub, démarrer la connexion
      await eventsubService.connectEventSub(streamer.id);
    }

    res.json({ success: true, rewardId });
  } catch (err) {
    console.error('Erreur liaison récompense:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Démarre la connexion EventSub pour le streamer
 */
router.post('/admin/eventsub/connect', requireAuth, async (req, res) => {
  try {
    await eventsubService.connectEventSub(req.streamer.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;

