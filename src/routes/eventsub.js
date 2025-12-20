import { Router } from 'express';
import crypto from 'crypto';
import { config } from '../config.js';
import * as eventsService from '../services/events.js';
import * as claimsService from '../services/claims.js';
import * as twitchService from '../services/twitch.js';

const router = Router();

// Secret pour vérifier les signatures EventSub
const TWITCH_MESSAGE_SIGNATURE = 'Twitch-Eventsub-Message-Signature';
const TWITCH_MESSAGE_ID = 'Twitch-Eventsub-Message-Id';
const TWITCH_MESSAGE_TIMESTAMP = 'Twitch-Eventsub-Message-Timestamp';
const TWITCH_MESSAGE_TYPE = 'Twitch-Eventsub-Message-Type';

// Cache des message IDs pour éviter les duplicatas
const processedMessages = new Set();

/**
 * Vérifie la signature du message Twitch
 */
function verifySignature(req) {
  const messageId = req.headers[TWITCH_MESSAGE_ID.toLowerCase()];
  const timestamp = req.headers[TWITCH_MESSAGE_TIMESTAMP.toLowerCase()];
  const signature = req.headers[TWITCH_MESSAGE_SIGNATURE.toLowerCase()];
  
  if (!messageId || !timestamp || !signature) {
    return false;
  }
  
  const message = messageId + timestamp + JSON.stringify(req.body);
  const expectedSignature = 'sha256=' + crypto
    .createHmac('sha256', config.twitch.clientSecret)
    .update(message)
    .digest('hex');
  
  return crypto.timingSafeEqual(
    Buffer.from(signature),
    Buffer.from(expectedSignature)
  );
}

/**
 * Endpoint pour les callbacks EventSub
 */
router.post('/callback', async (req, res) => {
  try {
    // Vérifier la signature
    if (!verifySignature(req)) {
      console.warn('Signature EventSub invalide');
      return res.status(403).send('Signature invalide');
    }
    
    const messageType = req.headers[TWITCH_MESSAGE_TYPE.toLowerCase()];
    const messageId = req.headers[TWITCH_MESSAGE_ID.toLowerCase()];
    
    // Éviter les duplicatas
    if (processedMessages.has(messageId)) {
      return res.status(200).send('OK');
    }
    processedMessages.add(messageId);
    
    // Nettoyer le cache périodiquement
    if (processedMessages.size > 1000) {
      const arr = [...processedMessages];
      processedMessages.clear();
      arr.slice(-500).forEach(id => processedMessages.add(id));
    }
    
    // Gérer les différents types de messages
    switch (messageType) {
      case 'webhook_callback_verification':
        // Twitch vérifie notre endpoint
        console.log('✓ EventSub vérifié pour:', req.body.subscription.type);
        return res.status(200).type('text/plain').send(req.body.challenge);
      
      case 'notification':
        await handleNotification(req.body, req.app);
        return res.status(200).send('OK');
      
      case 'revocation':
        console.warn('Subscription révoquée:', req.body.subscription);
        return res.status(200).send('OK');
      
      default:
        return res.status(400).send('Type inconnu');
    }
  } catch (err) {
    console.error('Erreur EventSub:', err);
    res.status(500).send('Erreur interne');
  }
});

/**
 * Gère les notifications EventSub
 */
async function handleNotification(body, app) {
  const { subscription, event } = body;
  
  console.log('Notification EventSub:', subscription.type, event);
  
  if (subscription.type === 'channel.channel_points_custom_reward_redemption.add') {
    await handleRewardRedemption(event, app);
  }
}

/**
 * Gère une utilisation de récompense
 */
async function handleRewardRedemption(event, app) {
  const { broadcaster_user_id, user_id, user_login, user_name, reward } = event;
  
  console.log(`Récompense "${reward.title}" utilisée par ${user_name} (${user_id})`);
  
  // Trouver le streamer et son événement actif
  const streamer = twitchService.getStreamerByTwitchId(broadcaster_user_id);
  if (!streamer) {
    console.warn('Streamer non trouvé:', broadcaster_user_id);
    return;
  }
  
  const activeEvent = eventsService.getActiveEvent(streamer.id);
  if (!activeEvent) {
    console.warn('Pas d\'événement actif pour ce streamer');
    return;
  }
  
  try {
    // Attribuer un numéro
    const result = claimsService.assignNumber(activeEvent.id, user_id, user_name);
    
    console.log(`Numéro ${result.number} attribué à ${user_name}`);
    console.log(`Lien de claim: ${result.claimUrl}`);
    
    // Notifier via WebSocket
    if (app.locals.broadcast) {
      const grid = claimsService.getEventGrid(activeEvent.id);
      app.locals.broadcast(activeEvent.id, { type: 'grid_update', data: grid });
    }
    
    // TODO: Envoyer le lien au viewer (via chat bot, whisper, etc.)
    // Pour l'instant, le lien est dans les logs
    
  } catch (err) {
    console.error('Erreur attribution numéro:', err.message);
  }
}

export default router;

