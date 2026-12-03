import express from 'express';
import cookieParser from 'cookie-parser';
import { WebSocketServer } from 'ws';
import { createServer } from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

import { config } from './config.js';
import './database.js'; // Initialise la DB
import { sessionMiddleware } from './middleware/auth.js';
import authRoutes from './routes/auth.js';
import apiRoutes from './routes/api.js';
import pickerRoutes from './routes/picker.js';
import wheelRoutes from './routes/wheel.js';
import eventsubRoutes from './routes/eventsub.js';
import * as eventsubService from './services/eventsub-ws.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const server = createServer(app);

// ============================================
// WEBSOCKET SERVER
// ============================================

const wss = new WebSocketServer({ server, path: '/ws' });

/**
 * Clients groupés par topic.
 *
 * Topics utilisés :
 *   event:<id>            — grille d'un événement bingo
 *   picker:<sessionId>    — session du module Number Picker
 *   picker-channel:<login> — chaîne d'un streamer, pour être prévenu de
 *                            l'ouverture d'une nouvelle session picker
 *   wheel-channel:<login> — roue de tirage d'une chaîne (overlay + dashboard)
 *
 * @type {Map<string, Set<import('ws').WebSocket>>}
 */
const topicClients = new Map();

/**
 * Normalise une clé de broadcast en topic
 *
 * Les appels historiques passent un ID d'événement bingo brut (nombre ou
 * chaîne numérique) : on les mappe sur le topic "event:<id>".
 *
 * @param {string|number} key
 * @returns {string}
 */
function toTopic(key) {
  const str = String(key);
  return /^\d+$/.test(str) ? `event:${str}` : str;
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const eventId = url.searchParams.get('eventId');
  const rawTopic = url.searchParams.get('topic');

  const topic = rawTopic ? rawTopic : (eventId ? `event:${eventId}` : null);

  if (!topic) {
    ws.close(1008, 'topic ou eventId requis');
    return;
  }

  if (!topicClients.has(topic)) {
    topicClients.set(topic, new Set());
  }
  topicClients.get(topic).add(ws);

  console.log(`WS: Client connecté au topic ${topic}`);

  ws.on('close', () => {
    const clients = topicClients.get(topic);
    if (clients) {
      clients.delete(ws);
      if (clients.size === 0) {
        topicClients.delete(topic);
      }
    }
  });

  ws.on('error', (err) => {
    console.error('WS Error:', err);
  });
});

/**
 * Diffuse un message à tous les clients d'un topic
 *
 * @param {string|number} key - Topic, ou ID d'événement bingo (compatibilité)
 * @param {Object} message - Message JSON à envoyer
 */
function broadcast(key, message) {
  const clients = topicClients.get(toTopic(key));
  if (!clients) return;

  const payload = JSON.stringify(message);
  for (const client of clients) {
    if (client.readyState === 1) { // OPEN
      client.send(payload);
    }
  }
}

// Exposer la fonction broadcast à l'app
app.locals.broadcast = broadcast;

// Exposer aussi globalement pour EventSub
global.broadcastFunction = broadcast;

// ============================================
// MIDDLEWARE
// ============================================

app.use(express.json());
app.use(cookieParser());
app.use(sessionMiddleware);

// Fichiers statiques
app.use(express.static(path.join(__dirname, '..', 'public')));

// ============================================
// ROUTES
// ============================================

// Auth Twitch
app.use('/auth', authRoutes);

// API
app.use('/api', apiRoutes);

// API du module Number Picker
app.use('/api/picker', pickerRoutes);

// API du module Prediction Wheel
app.use('/api/wheel', wheelRoutes);

// EventSub webhooks
app.use('/eventsub', eventsubRoutes);

// Page de claim
app.get('/claim/:token', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'claim.html'));
});

// ============================================
// DASHBOARDS PAR MODULE
// ============================================

/**
 * Registre des modules du back-office.
 *
 * Ajouter un module = une entrée ici + le fichier HTML correspondant.
 * Le même registre existe côté client dans public/assets/js/modules.js.
 */
const DASHBOARD_MODULES = {
  bingo: 'dashboard.html',
  picker: 'picker-dashboard.html',
  wheel: 'wheel-dashboard.html'
};

const DEFAULT_MODULE = 'bingo';

app.get('/dashboard/:module', (req, res, next) => {
  const file = DASHBOARD_MODULES[req.params.module];
  if (!file) return next();

  if (!req.streamer) {
    // Revenir sur le module demandé une fois connecté
    return res.redirect(`/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
  }

  res.sendFile(path.join(__dirname, '..', 'public', file));
});

// Anciennes URLs : /dashboard et /picker restent valides (favoris, OBS, liens partagés)
app.get('/dashboard', (req, res) => {
  res.redirect(301, `/dashboard/${DEFAULT_MODULE}${toQueryString(req.query)}`);
});

app.get('/picker', (req, res) => {
  res.redirect(301, `/dashboard/picker${toQueryString(req.query)}`);
});

/**
 * Reconstruit une query string à partir des paramètres reçus
 *
 * Préserve les search params lors des redirections d'anciennes URLs.
 *
 * @param {Object} query - req.query
 * @returns {string} "?a=1&b=2" ou "" si vide
 */
function toQueryString(query) {
  const params = new URLSearchParams(query);
  const str = params.toString();
  return str ? `?${str}` : '';
}

// Grille publique d'un événement (avec ID)
app.get('/event/:eventId', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'grid.html'));
});

// Grille "live" d'un streamer (événement actif)
app.get('/live/:twitchLogin', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'live.html'));
});

// ---- Module Number Picker (pages publiques) ----

// Page live publique
app.get('/picker/live/:twitchLogin', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'picker-live.html'));
});

// Overlay transparent pour OBS (Browser Source)
app.get('/picker/overlay/:twitchLogin', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'picker-overlay.html'));
});

// ---- Module Prediction Wheel ----

// Overlay transparent pour OBS : la roue n'apparaît que pendant un tirage
app.get('/wheel/overlay/:twitchLogin', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'wheel-overlay.html'));
});

// ---- Pages légales ----

const LEGAL_PAGES = new Set(['notice', 'privacy', 'terms']);

app.get('/legal/:page', (req, res, next) => {
  if (!LEGAL_PAGES.has(req.params.page)) return next();
  res.sendFile(path.join(__dirname, '..', 'public', 'legal', `${req.params.page}.html`));
});

// Page d'accueil
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// ============================================
// DÉMARRAGE
// ============================================

server.listen(config.port, () => {
  console.log(`
╔═══════════════════════════════════════════════════════╗
║           🎲 TWITCH SIMPLE BINGO 🎲                   ║
╠═══════════════════════════════════════════════════════╣
║  Serveur démarré sur: ${config.baseUrl.padEnd(30)}║
║                                                       ║
║  Pages:                                               ║
║  • Accueil:    ${(config.baseUrl + '/').padEnd(38)}║
║  • Bingo:      ${(config.baseUrl + '/dashboard/bingo').padEnd(38)}║
║  • Picker:     ${(config.baseUrl + '/dashboard/picker').padEnd(38)}║
║  • Wheel:      ${(config.baseUrl + '/dashboard/wheel').padEnd(38)}║
║  • Grille:     ${(config.baseUrl + '/event/:id').padEnd(38)}║
║                                                       ║
║  API:                                                 ║
║  • Auth:       /auth/login                            ║
║  • EventSub:   WebSocket (EventSub)                  ║
╚═══════════════════════════════════════════════════════╝
  `);

  // Démarrer les connexions EventSub WebSocket
  eventsubService.startAllConnections();
});

