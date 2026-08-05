import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { nanoid } from 'nanoid';
import { config } from '../config.js';
import * as twitchService from '../services/twitch.js';

const router = Router();

// Stockage temporaire des états OAuth (en prod, utiliser Redis)
const oauthStates = new Map();

/**
 * Initie le flux OAuth Twitch
 */
router.get('/login', (req, res) => {
  const state = nanoid(32);
  // Mémoriser la page demandée pour y revenir après l'autorisation Twitch.
  // Seuls les chemins internes sont acceptés (pas de redirection ouverte).
  const next = typeof req.query.next === 'string' && /^\/[^/\\]/.test(req.query.next)
    ? req.query.next
    : null;
  oauthStates.set(state, { createdAt: Date.now(), next });

  // Nettoyer les vieux états
  for (const [key, value] of oauthStates.entries()) {
    if (Date.now() - value.createdAt > 600000) { // 10 min
      oauthStates.delete(key);
    }
  }

  const authUrl = twitchService.getAuthUrl(state);
  res.redirect(authUrl);
});

/**
 * Callback OAuth Twitch
 */
router.get('/callback', async (req, res) => {
  try {
    const { code, state, error } = req.query;

    console.log('OAuth callback - code:', code ? 'présent' : 'absent', 'state:', state);

    if (error) {
      console.log('OAuth callback - Erreur Twitch:', error);
      return res.redirect('/?error=' + encodeURIComponent(error));
    }

    if (!state || !oauthStates.has(state)) {
      console.log('OAuth callback - State invalide');
      return res.redirect('/?error=invalid_state');
    }

    const { next } = oauthStates.get(state);
    oauthStates.delete(state);

    // Échanger le code contre des tokens
    console.log('OAuth callback - Échange du code...');
    const tokens = await twitchService.exchangeCode(code);
    console.log('OAuth callback - Tokens reçus');

    // Récupérer les infos utilisateur
    const userInfo = await twitchService.getUserInfo(tokens.access_token);
    console.log('OAuth callback - User info:', userInfo.login);

    // Créer/mettre à jour le streamer en base
    const streamer = twitchService.upsertStreamer(userInfo, tokens);
    console.log('OAuth callback - Streamer créé/mis à jour, id:', streamer.id);

    // Générer un JWT de session
    const sessionToken = jwt.sign(
      { streamerId: streamer.id, twitchId: userInfo.id, twitchLogin: userInfo.login },
      config.jwt.secret,
      { expiresIn: config.jwt.expiresIn }
    );

    // Stocker le token dans un cookie
    res.cookie('session', sessionToken, {
      httpOnly: true,
      secure: config.baseUrl.startsWith('https'),
      sameSite: 'lax',
      maxAge: 24 * 60 * 60 * 1000 // 24h
    });

    const destination = next || '/dashboard/bingo';
    console.log('OAuth callback - Session créée, redirection vers', destination);
    res.redirect(destination);
  } catch (err) {
    console.error('Erreur callback OAuth:', err);
    res.redirect('/?error=auth_failed');
  }
});

/**
 * Déconnexion
 */
router.get('/logout', (req, res) => {
  res.clearCookie('session');
  res.redirect('/');
});

/**
 * Infos utilisateur courant (API)
 */
router.get('/me', (req, res) => {
  if (!req.streamer) {
    return res.status(401).json({ error: 'Non authentifié' });
  }
  res.json({
    id: req.streamer.id,
    twitchId: req.streamer.twitch_id,
    twitchLogin: req.streamer.twitch_login,
    displayName: req.streamer.twitch_display_name,
    profileImageUrl: req.streamer.profile_image_url
  });
});

export default router;

