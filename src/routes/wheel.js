import { Router } from 'express';
import * as wheelService from '../services/wheel.js';
import * as pickerService from '../services/picker.js';
import * as twitchService from '../services/twitch.js';
import * as eventsService from '../services/events.js';
import * as eventsubService from '../services/eventsub-ws.js';
import { config } from '../config.js';

const router = Router();

/**
 * ROUTES DU MODULE PREDICTION WHEEL
 *
 * Public  : /api/wheel/live/:twitchLogin
 * Admin   : /api/wheel/admin/*
 */

function requireAuth(req, res, next) {
  if (!req.streamer) {
    return res.status(401).json({ error: 'Non authentifié' });
  }
  next();
}

/**
 * Relit le streamer en base : req.streamer date du début de la requête et ne
 * voit pas une prédiction qu'on vient de mettre à l'écran.
 *
 * @param {import('express').Request} req
 * @returns {Object}
 */
function freshStreamer(req) {
  return twitchService.getStreamerById(req.streamer.id);
}

/**
 * Charge la prédiction demandée et vérifie qu'elle appartient au streamer connecté
 *
 * @returns {import('../services/wheel.js').WheelPrediction|null}
 */
function loadOwnedPrediction(req, res) {
  const prediction = wheelService.getPredictionById(parseInt(req.params.predictionId));
  if (!prediction || prediction.streamer_id !== req.streamer.id) {
    res.status(404).json({ error: 'Prédiction introuvable' });
    return null;
  }
  return prediction;
}

/**
 * Pousse l'état public à l'overlay de la chaîne
 *
 * @param {Object} streamer
 * @returns {Object} L'état envoyé
 */
function pushPublicState(streamer) {
  const state = wheelService.getPublicState(streamer);
  wheelService.broadcastToChannel(streamer, { type: 'wheel_state', data: state });
  return state;
}

/**
 * Prévient les écrans qu'une prédiction a changé
 *
 * Le dashboard recharge le détail ; l'overlay ne se met à jour que si c'est
 * la prédiction affichée.
 *
 * @param {import('express').Request} req
 * @param {number} predictionRowId
 * @returns {void}
 */
function afterChange(req, predictionRowId) {
  const streamer = freshStreamer(req);

  wheelService.broadcastToChannel(streamer, {
    type: 'wheel_prediction_updated',
    data: { predictionId: predictionRowId }
  });

  if (streamer.wheel_staged_prediction === predictionRowId) {
    pushPublicState(streamer);
  }
}

/**
 * Détail d'une prédiction tel qu'attendu par le dashboard
 *
 * @param {import('express').Request} req
 * @param {number} predictionRowId
 * @returns {Object}
 */
function detail(req, predictionRowId) {
  return wheelService.getPredictionDetail(predictionRowId, freshStreamer(req));
}

// ============================================
// ROUTE PUBLIQUE
// ============================================

/**
 * État de la roue pour une chaîne : utilisé par l'overlay OBS
 */
router.get('/live/:twitchLogin', (req, res) => {
  try {
    const twitchLogin = req.params.twitchLogin.toLowerCase();
    const streamer = eventsService.getStreamerByLogin(twitchLogin);

    if (!streamer) {
      return res.json({ status: 'no_streamer', twitchLogin });
    }

    res.json({
      twitchLogin,
      streamerName: streamer.twitch_display_name,
      wheelEnabled: !!streamer.wheel_enabled,
      ...wheelService.getPublicState(streamer)
    });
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
    const streamer = freshStreamer(req);

    res.json({
      enabled: !!streamer.wheel_enabled,
      chatEntries: !!streamer.wheel_chat_entries,
      chatCommand: config.wheel.chatCommand,
      scopes: twitchService.checkWheelScopes(streamer),
      eventsub: eventsubService.getSubscriptionStatus(streamer.id),
      twitchLogin: streamer.twitch_login,
      baseUrl: config.baseUrl,
      stagedPredictionId: streamer.wheel_staged_prediction || null,
      limits: {
        labeledMax: config.wheel.labeledMax,
        wheelMax: config.wheel.wheelMax,
        forcedWheelMax: config.wheel.forcedWheelMax
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Active ou désactive le module (et ajuste les subscriptions EventSub)
 */
router.post('/admin/enable', requireAuth, async (req, res) => {
  try {
    const enabled = req.body.enabled !== false;

    if (enabled) {
      const scopes = twitchService.checkWheelScopes(req.streamer);
      if (!scopes.ok) {
        return res.status(403).json({
          error: 'MISSING_SCOPES',
          message: 'Reconnecte ton compte Twitch pour autoriser la lecture des prédictions et du chat.',
          missing: scopes.missing
        });
      }
    }

    twitchService.setWheelEnabled(req.streamer.id, enabled);

    if (enabled) {
      await eventsubService.refreshSubscriptions(req.streamer.id);
    } else {
      // Le chat et les prédictions restent abonnés si le picker s'en sert encore
      await eventsubService.pruneModuleSubscriptions(req.streamer.id);
    }

    res.json({ success: true, enabled, eventsub: eventsubService.getSubscriptionStatus(req.streamer.id) });
  } catch (err) {
    console.error('Erreur activation wheel:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Réglages du module (déclarations dans le chat)
 */
router.post('/admin/settings', requireAuth, (req, res) => {
  try {
    if (req.body.chatEntries !== undefined) {
      twitchService.setWheelChatEntries(req.streamer.id, !!req.body.chatEntries);
    }
    res.json({ success: true, chatEntries: !!freshStreamer(req).wheel_chat_entries });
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

/**
 * Importe les dernières prédictions de la chaîne depuis l'API Twitch
 *
 * Rattrape celles faites avant l'activation du module ou pendant une coupure.
 */
router.post('/admin/import', requireAuth, async (req, res) => {
  try {
    const scopes = twitchService.checkWheelScopes(req.streamer);
    if (!scopes.ok) {
      return res.status(403).json({
        error: 'MISSING_SCOPES',
        message: 'Reconnecte ton compte Twitch pour autoriser la lecture des prédictions.',
        missing: scopes.missing
      });
    }

    const streamer = freshStreamer(req);
    const accessToken = await twitchService.getValidAccessToken(streamer);
    const predictions = await twitchService.getPredictions(accessToken, streamer.twitch_id, 25);
    const result = wheelService.importPredictions(streamer.id, predictions);

    res.json({ success: true, fetched: predictions.length, ...result });
  } catch (err) {
    console.error('Erreur import prédictions:', err);
    res.status(502).json({ error: err.message });
  }
});

/**
 * Crée une prédiction de test avec de faux parieurs
 */
router.post('/admin/simulate', requireAuth, (req, res) => {
  try {
    const prediction = wheelService.createSimulatedPrediction(req.streamer.id, req.body.participants);
    res.json(detail(req, prediction.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ============================================
// ROUTES ADMIN — ROUE PERSONNALISÉE
// ============================================

/**
 * Participants d'une session picker du streamer connecté, prêts pour la roue
 *
 * @param {import('express').Request} req
 * @param {unknown} rawSessionId
 * @returns {{session: Object, entries: Array<{twitchId: string, login: string, name: string}>}}
 * @throws {Error} Si la session n'existe pas ou n'appartient pas au streamer
 */
function loadPickerEntries(req, rawSessionId) {
  const session = pickerService.getSessionById(parseInt(rawSessionId));
  if (!session || session.streamer_id !== req.streamer.id) {
    throw new Error('Session du Number Picker introuvable');
  }

  const entries = pickerService.getSessionParticipants(session.id).map(p => ({
    twitchId: p.twitch_id,
    login: p.twitch_login,
    name: p.twitch_name
  }));

  return { session, entries };
}

/**
 * Sessions du Number Picker qui ont des participants, pour remplir une roue
 */
router.get('/admin/picker-sessions', requireAuth, (req, res) => {
  try {
    const sessions = pickerService.getStreamerSessions(req.streamer.id, 50)
      .filter(s => s.total_participants > 0)
      .map(s => ({
        id: s.id,
        name: s.name,
        status: s.status,
        participants: s.total_participants,
        createdAt: s.created_at
      }));
    res.json(sessions);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Crée une roue personnalisée, vide ou déjà remplie depuis une session picker
 */
router.post('/admin/custom', requireAuth, (req, res) => {
  try {
    const picked = req.body.pickerSessionId ? loadPickerEntries(req, req.body.pickerSessionId) : null;
    const prediction = wheelService.createCustomWheel(
      req.streamer.id,
      req.body.title || picked?.session.name
    );

    if (picked) {
      wheelService.fillCustomWheel(prediction.id, picked.entries, { replace: true, source: 'picker' });
    }

    res.json(detail(req, prediction.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Remplit une roue personnalisée avec une liste collée (remplacement ou ajout)
 */
router.post('/admin/predictions/:predictionId/names', requireAuth, (req, res) => {
  const prediction = loadOwnedPrediction(req, res);
  if (!prediction) return;

  try {
    const names = wheelService.parseNameList(req.body.names);
    const result = wheelService.fillCustomWheel(
      prediction.id,
      names.map(name => ({ name })),
      { replace: !!req.body.replace, source: 'manual' }
    );
    afterChange(req, prediction.id);
    res.json({ ...result, detail: detail(req, prediction.id) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Vide la roue et la remplit avec les participants d'une session picker
 */
router.post('/admin/predictions/:predictionId/import-picker', requireAuth, (req, res) => {
  const prediction = loadOwnedPrediction(req, res);
  if (!prediction) return;

  try {
    const { session, entries } = loadPickerEntries(req, req.body.sessionId);
    const result = wheelService.fillCustomWheel(prediction.id, entries, { replace: true, source: 'picker' });
    afterChange(req, prediction.id);
    res.json({ ...result, sessionName: session.name, detail: detail(req, prediction.id) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ============================================
// ROUTES ADMIN — PRÉDICTIONS
// ============================================

/**
 * Historique des prédictions
 */
router.get('/admin/predictions', requireAuth, (req, res) => {
  try {
    const limit = Math.min(500, parseInt(req.query.limit) || 200);
    res.json(wheelService.getStreamerPredictions(req.streamer.id, limit));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Détail d'une prédiction : issues, parieurs, tirages
 */
router.get('/admin/predictions/:predictionId', requireAuth, (req, res) => {
  const prediction = loadOwnedPrediction(req, res);
  if (!prediction) return;
  res.json(detail(req, prediction.id));
});

/**
 * Réglages du tirage : nombre de gagnants, mode, vérifiés seulement, issue gagnante
 */
router.patch('/admin/predictions/:predictionId', requireAuth, (req, res) => {
  const prediction = loadOwnedPrediction(req, res);
  if (!prediction) return;

  try {
    wheelService.updateDrawSettings(prediction.id, {
      winnersTarget: req.body.winnersTarget,
      drawMode: req.body.drawMode,
      verifiedOnly: req.body.verifiedOnly,
      winningOutcomeId: req.body.winningOutcomeId
    });
    afterChange(req, prediction.id);
    res.json(detail(req, prediction.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Supprime une prédiction de l'historique
 */
router.delete('/admin/predictions/:predictionId', requireAuth, (req, res) => {
  const prediction = loadOwnedPrediction(req, res);
  if (!prediction) return;

  try {
    const wasStaged = req.streamer.wheel_staged_prediction === prediction.id;
    wheelService.deletePrediction(prediction.id);
    if (wasStaged) pushPublicState(freshStreamer(req));
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Ajoute à la main un parieur absent de la liste Twitch
 */
router.post('/admin/predictions/:predictionId/participants', requireAuth, (req, res) => {
  const prediction = loadOwnedPrediction(req, res);
  if (!prediction) return;

  try {
    wheelService.addManualParticipant(prediction.id, req.body.name, req.body.outcomeId || null);
    afterChange(req, prediction.id);
    res.json(detail(req, prediction.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Retire un parieur du tirage, ou l'y remet
 */
router.patch('/admin/predictions/:predictionId/participants/:participantId', requireAuth, (req, res) => {
  const prediction = loadOwnedPrediction(req, res);
  if (!prediction) return;

  try {
    const found = wheelService.setParticipantExcluded(
      prediction.id,
      parseInt(req.params.participantId),
      !!req.body.excluded
    );
    if (!found) return res.status(404).json({ error: 'Parieur introuvable' });

    afterChange(req, prediction.id);
    res.json(detail(req, prediction.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Affiche la prédiction sur l'overlay, ou vide l'overlay
 */
router.post('/admin/predictions/:predictionId/stage', requireAuth, (req, res) => {
  const prediction = loadOwnedPrediction(req, res);
  if (!prediction) return;

  try {
    const staged = req.body.staged !== false;
    const current = freshStreamer(req).wheel_staged_prediction;

    // Masquer une prédiction qui n'est plus à l'écran ne doit pas vider l'overlay
    if (staged || current === prediction.id) {
      twitchService.setWheelStagedPrediction(req.streamer.id, staged ? prediction.id : null);
      pushPublicState(freshStreamer(req));
    }

    res.json(detail(req, prediction.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Tire le prochain gagnant : la roue tourne sur l'overlay et le dashboard
 */
router.post('/admin/predictions/:predictionId/spin', requireAuth, (req, res) => {
  const prediction = loadOwnedPrediction(req, res);
  if (!prediction) return;

  try {
    // Lancer la roue affiche d'office la prédiction sur l'overlay
    if (freshStreamer(req).wheel_staged_prediction !== prediction.id) {
      twitchService.setWheelStagedPrediction(req.streamer.id, prediction.id);
    }

    const streamer = freshStreamer(req);
    const spin = wheelService.spin(prediction.id);

    // L'état joint est celui d'après le tirage : les écrans ne l'appliquent
    // qu'une fois la roue arrêtée, pour ne pas dévoiler le gagnant.
    wheelService.broadcastToChannel(streamer, {
      type: 'wheel_spin',
      data: { spin, state: wheelService.getPublicState(streamer) }
    });

    wheelService.broadcastToChannel(streamer, {
      type: 'wheel_prediction_updated',
      data: { predictionId: prediction.id }
    });

    res.json({ spin, detail: detail(req, prediction.id) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Gagnant absent : il sort du tirage et libère sa place
 */
router.post('/admin/predictions/:predictionId/draws/:drawId/reroll', requireAuth, (req, res) => {
  const prediction = loadOwnedPrediction(req, res);
  if (!prediction) return;

  try {
    const done = wheelService.rerollDraw(prediction.id, parseInt(req.params.drawId));
    if (!done) return res.status(404).json({ error: 'Tirage introuvable' });

    afterChange(req, prediction.id);
    res.json(detail(req, prediction.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Efface tous les tirages de la prédiction
 */
router.delete('/admin/predictions/:predictionId/draws', requireAuth, (req, res) => {
  const prediction = loadOwnedPrediction(req, res);
  if (!prediction) return;

  try {
    const removed = wheelService.resetDraws(prediction.id);
    afterChange(req, prediction.id);
    res.json({ removed, detail: detail(req, prediction.id) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

export default router;
