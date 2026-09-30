import { Router } from 'express';
import * as pickerService from '../services/picker.js';
import * as twitchService from '../services/twitch.js';
import * as eventsService from '../services/events.js';
import * as eventsubService from '../services/eventsub-ws.js';
import { config } from '../config.js';

const router = Router();

/**
 * ROUTES DU MODULE NUMBER PICKER
 *
 * Public  : /api/picker/live/:twitchLogin, /api/picker/sessions/:id
 * Admin   : /api/picker/admin/*
 */

function requireAuth(req, res, next) {
  if (!req.streamer) {
    return res.status(401).json({ error: 'Non authentifié' });
  }
  next();
}

/**
 * Charge la session demandée et vérifie qu'elle appartient au streamer connecté
 *
 * @returns {import('../services/picker.js').PickerSession|null}
 */
function loadOwnedSession(req, res) {
  const session = pickerService.getSessionById(parseInt(req.params.sessionId));
  if (!session || session.streamer_id !== req.streamer.id) {
    res.status(404).json({ error: 'Session introuvable' });
    return null;
  }
  return session;
}

/**
 * Pousse le nouvel état de la session à tous les overlays connectés
 *
 * @param {import('express').Request} req
 * @param {number} sessionId
 * @param {string} type - Type de message WebSocket
 */
function broadcastState(req, sessionId, type) {
  if (!req.app.locals.broadcast) return;
  req.app.locals.broadcast(`picker:${sessionId}`, {
    type,
    data: pickerService.getSessionState(sessionId)
  });
}

/**
 * Annonce le gagnant dans le chat de la chaîne
 *
 * Le streamer parle en son propre nom. L'envoi est « au mieux » : si Twitch
 * refuse (scope manquant, message bloqué), le tirage reste valide et seule
 * une ligne de log est écrite.
 *
 * @param {Object} streamer - Ligne de la table streamers
 * @param {Object} state - État de la session (pickerService.getSessionState)
 * @returns {Promise<void>}
 */
async function announceWinner(streamer, state) {
  const winner = state?.winner;
  if (!winner || !streamer.picker_announce_winner) return;

  if (!twitchService.checkChatWriteScopes(streamer).ok) {
    console.warn(`[Picker] Annonce impossible pour streamer ${streamer.id} : scope user:write:chat manquant`);
    return;
  }

  // Le login mentionne l'utilisateur de façon fiable, même si son nom
  // d'affichage contient des majuscules ou des caractères non latins.
  const login = state.numbers.find(n => n.number === winner.number)?.login || winner.user;

  try {
    const accessToken = await twitchService.getValidAccessToken(streamer);
    await twitchService.sendChatMessage(
      accessToken,
      streamer.twitch_id,
      streamer.twitch_id,
      `👑 Le numéro ${winner.number} remporte le tirage ! Bravo @${login} 🎉`
    );
    console.log(`[Picker] Gagnant annoncé dans le chat : #${winner.number} (${login})`);
  } catch (err) {
    console.error(`[Picker] Annonce du gagnant impossible (streamer ${streamer.id}):`, err.message);
  }
}

// ============================================
// ROUTES PUBLIQUES
// ============================================

/**
 * État du picker pour une chaîne : utilisé par l'overlay OBS et la page live
 */
router.get('/live/:twitchLogin', (req, res) => {
  try {
    const twitchLogin = req.params.twitchLogin.toLowerCase();
    const streamer = eventsService.getStreamerByLogin(twitchLogin);

    if (!streamer) {
      return res.json({ status: 'no_streamer', twitchLogin });
    }

    const session = pickerService.getActiveSession(streamer.id);
    if (!session) {
      return res.json({
        status: 'no_session',
        twitchLogin,
        streamerName: streamer.twitch_display_name,
        pickerEnabled: !!streamer.picker_enabled
      });
    }

    res.json({
      status: 'active',
      twitchLogin,
      streamerName: streamer.twitch_display_name,
      ...pickerService.getSessionState(session.id)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * État d'une session précise (permet de garder un overlay branché après la fin)
 */
router.get('/sessions/:sessionId', (req, res) => {
  try {
    const state = pickerService.getSessionState(parseInt(req.params.sessionId));
    if (!state) {
      return res.status(404).json({ error: 'Session introuvable' });
    }
    res.json(state);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// ROUTES ADMIN — CONFIGURATION DU MODULE
// ============================================

/**
 * État global du module pour le streamer connecté
 */
router.get('/admin/status', requireAuth, (req, res) => {
  try {
    const streamer = req.streamer;
    const scopes = twitchService.checkPickerScopes(streamer);
    const active = pickerService.getActiveSession(streamer.id);

    res.json({
      enabled: !!streamer.picker_enabled,
      autoStart: !!streamer.picker_auto_start,
      autoClose: !!streamer.picker_auto_close,
      announceWinner: !!streamer.picker_announce_winner,
      chatWriteScopes: twitchService.checkChatWriteScopes(streamer),
      scopes,
      eventsub: eventsubService.getSubscriptionStatus(streamer.id),
      twitchLogin: streamer.twitch_login,
      baseUrl: config.baseUrl,
      defaults: {
        minNumber: config.picker.defaultMinNumber,
        maxNumber: config.picker.defaultMaxNumber
      },
      activeSession: active ? pickerService.getSessionState(active.id) : null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Active ou désactive le module (et (re)crée les subscriptions EventSub)
 */
router.post('/admin/enable', requireAuth, async (req, res) => {
  try {
    const enabled = req.body.enabled !== false;

    if (enabled) {
      const scopes = twitchService.checkPickerScopes(req.streamer);
      if (!scopes.ok) {
        return res.status(403).json({
          error: 'MISSING_SCOPES',
          message: 'Reconnecte ton compte Twitch pour autoriser la lecture des prédictions et du chat.',
          missing: scopes.missing
        });
      }
    }

    twitchService.setPickerEnabled(req.streamer.id, enabled);

    if (enabled) {
      await eventsubService.refreshSubscriptions(req.streamer.id);
    } else {
      // Libérer les abonnements chez Twitch, sinon ils restent actifs et
      // une réactivation se heurte à un « subscription already exists »
      await eventsubService.pruneModuleSubscriptions(req.streamer.id);
    }

    const status = eventsubService.getSubscriptionStatus(req.streamer.id);
    res.json({ success: true, enabled, eventsub: status });
  } catch (err) {
    console.error('Erreur activation picker:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Active ou désactive le démarrage automatique sur prédiction
 */
router.post('/admin/auto-start', requireAuth, (req, res) => {
  try {
    const autoStart = req.body.autoStart !== false;
    twitchService.setPickerAutoStart(req.streamer.id, autoStart);
    res.json({ success: true, autoStart });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Active ou désactive la fermeture de la collecte par la prédiction
 */
router.post('/admin/auto-close', requireAuth, (req, res) => {
  try {
    const autoClose = req.body.autoClose !== false;
    twitchService.setPickerAutoClose(req.streamer.id, autoClose);
    res.json({ success: true, autoClose });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Active ou désactive l'annonce du gagnant dans le chat
 */
router.post('/admin/announce-winner', requireAuth, (req, res) => {
  try {
    const enabled = req.body.enabled !== false;
    twitchService.setPickerAnnounceWinner(req.streamer.id, enabled);
    res.json({
      success: true,
      announceWinner: enabled,
      chatWriteScopes: twitchService.checkChatWriteScopes(req.streamer)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Relance les subscriptions EventSub (bouton de diagnostic du dashboard)
 */
router.post('/admin/reconnect', requireAuth, async (req, res) => {
  try {
    await eventsubService.refreshSubscriptions(req.streamer.id);
    res.json({ success: true, eventsub: eventsubService.getSubscriptionStatus(req.streamer.id) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================
// ROUTES ADMIN — SESSIONS
// ============================================

/**
 * Session en cours du streamer connecté
 */
router.get('/admin/sessions/active', requireAuth, (req, res) => {
  try {
    const session = pickerService.getActiveSession(req.streamer.id);
    res.json(session ? pickerService.getSessionState(session.id) : null);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Historique des sessions
 */
router.get('/admin/sessions', requireAuth, (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 20;
    res.json(pickerService.getStreamerSessions(req.streamer.id, limit));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Lance une session à la main (sans attendre une prédiction)
 */
router.post('/admin/sessions', requireAuth, (req, res) => {
  try {
    const active = pickerService.getActiveSession(req.streamer.id);
    if (active) {
      return res.status(400).json({ error: 'Une session est déjà en cours. Termine-la d\'abord.' });
    }

    const session = pickerService.createSession(req.streamer.id, {
      name: req.body.name,
      minNumber: req.body.minNumber,
      maxNumber: req.body.maxNumber,
      onePerUser: req.body.onePerUser
    });

    broadcastState(req, session.id, 'picker_session_started');

    // La page live du streamer attend l'ID de la nouvelle session
    if (req.app.locals.broadcast) {
      req.app.locals.broadcast(`picker-channel:${req.streamer.twitch_login.toLowerCase()}`, {
        type: 'picker_session_started',
        data: { sessionId: session.id }
      });
    }

    res.json(pickerService.getSessionState(session.id));
  } catch (err) {
    console.error('Erreur création session picker:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Détail d'une session
 */
router.get('/admin/sessions/:sessionId', requireAuth, (req, res) => {
  const session = loadOwnedSession(req, res);
  if (!session) return;
  res.json(pickerService.getSessionState(session.id));
});

/**
 * Verrouille la collecte
 */
router.post('/admin/sessions/:sessionId/lock', requireAuth, (req, res) => {
  const session = loadOwnedSession(req, res);
  if (!session) return;

  try {
    pickerService.lockSession(session.id);
    broadcastState(req, session.id, 'picker_locked');
    res.json(pickerService.getSessionState(session.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Rouvre la collecte
 */
router.post('/admin/sessions/:sessionId/reopen', requireAuth, (req, res) => {
  const session = loadOwnedSession(req, res);
  if (!session) return;

  try {
    pickerService.reopenSession(session.id);
    broadcastState(req, session.id, 'picker_reopened');
    res.json(pickerService.getSessionState(session.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Termine la session et déclenche le récap sur les overlays
 *
 * Accepte un winningNumber optionnel : le gagnant part alors dans le même
 * broadcast que le récap, sans état intermédiaire visible à l'écran.
 */
router.post('/admin/sessions/:sessionId/end', requireAuth, (req, res) => {
  const session = loadOwnedSession(req, res);
  if (!session) return;

  try {
    const winningNumber = req.body?.winningNumber;
    const previousWinner = session.winning_number;

    pickerService.endSession(session.id, {
      winningNumber: winningNumber == null || winningNumber === '' ? null : parseInt(winningNumber)
    });
    broadcastState(req, session.id, 'picker_ended');

    const state = pickerService.getSessionState(session.id);
    if (state.winner && state.winner.number !== previousWinner) {
      announceWinner(req.streamer, state);
    }

    res.json(state);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Désigne le numéro gagnant
 *
 * `random: true` tire au sort parmi les numéros réservés.
 */
router.post('/admin/sessions/:sessionId/winner', requireAuth, (req, res) => {
  const session = loadOwnedSession(req, res);
  if (!session) return;

  try {
    const previousWinner = session.winning_number;

    if (req.body?.random) {
      pickerService.drawRandomWinner(session.id);
    } else {
      const number = parseInt(req.body?.number);
      if (!Number.isInteger(number)) {
        return res.status(400).json({ error: 'Numéro invalide' });
      }
      pickerService.declareWinner(session.id, number);
    }

    broadcastState(req, session.id, 'picker_winner_declared');

    const state = pickerService.getSessionState(session.id);
    if (state.winner && state.winner.number !== previousWinner) {
      announceWinner(req.streamer, state);
    }

    res.json(state);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Retire le gagnant désigné
 */
router.delete('/admin/sessions/:sessionId/winner', requireAuth, (req, res) => {
  const session = loadOwnedSession(req, res);
  if (!session) return;

  try {
    pickerService.clearWinner(session.id);
    broadcastState(req, session.id, 'picker_winner_cleared');
    res.json(pickerService.getSessionState(session.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Modifie les réglages de la session en cours
 */
router.patch('/admin/sessions/:sessionId', requireAuth, (req, res) => {
  const session = loadOwnedSession(req, res);
  if (!session) return;

  try {
    pickerService.updateSessionSettings(session.id, {
      name: req.body.name,
      minNumber: req.body.minNumber,
      maxNumber: req.body.maxNumber,
      onePerUser: req.body.onePerUser
    });
    broadcastState(req, session.id, 'picker_settings_updated');
    res.json(pickerService.getSessionState(session.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Libère un numéro réservé
 */
router.delete('/admin/sessions/:sessionId/numbers/:number', requireAuth, (req, res) => {
  const session = loadOwnedSession(req, res);
  if (!session) return;

  try {
    const released = pickerService.releaseNumber(session.id, parseInt(req.params.number));
    if (!released) {
      return res.status(404).json({ error: 'Numéro non réservé' });
    }
    broadcastState(req, session.id, 'picker_number_released');
    res.json({ success: true, state: pickerService.getSessionState(session.id) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Vide tous les numéros sans fermer la session
 */
router.post('/admin/sessions/:sessionId/clear', requireAuth, (req, res) => {
  const session = loadOwnedSession(req, res);
  if (!session) return;

  try {
    const removed = pickerService.clearNumbers(session.id);
    broadcastState(req, session.id, 'picker_cleared');
    res.json({ success: true, removed, state: pickerService.getSessionState(session.id) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Simule un message de chat (tests sans viewers)
 */
router.post('/admin/sessions/:sessionId/simulate', requireAuth, (req, res) => {
  const session = loadOwnedSession(req, res);
  if (!session) return;

  try {
    const { number, username } = req.body;
    const parsed = parseInt(number);

    if (!Number.isInteger(parsed)) {
      return res.status(400).json({ error: 'Numéro invalide' });
    }

    const name = (username || '').trim() || `Viewer${Math.floor(Math.random() * 1000)}`;
    const login = name.toLowerCase();

    const result = pickerService.tryReserve(
      session.id,
      parsed,
      `sim-${login}`,
      login,
      name
    );

    if (req.app.locals.broadcast) {
      req.app.locals.broadcast(`picker:${session.id}`, {
        type: 'picker_number',
        data: { event: result, state: pickerService.getSessionState(session.id) }
      });
    }

    res.json({ result, state: pickerService.getSessionState(session.id) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Journal d'activité d'une session
 */
router.get('/admin/sessions/:sessionId/activities', requireAuth, (req, res) => {
  const session = loadOwnedSession(req, res);
  if (!session) return;

  try {
    const limit = parseInt(req.query.limit) || 100;
    res.json(pickerService.getSessionActivities(session.id, limit));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
