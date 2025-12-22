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
import eventsubRoutes from './routes/eventsub.js';
import * as eventsubService from './services/eventsub-ws.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const server = createServer(app);

// ============================================
// WEBSOCKET SERVER
// ============================================

const wss = new WebSocketServer({ server, path: '/ws' });

// Map des clients par eventId
const eventClients = new Map();

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const eventId = url.searchParams.get('eventId');

  if (!eventId) {
    ws.close(1008, 'eventId requis');
    return;
  }

  // Ajouter le client à la liste de l'événement
  if (!eventClients.has(eventId)) {
    eventClients.set(eventId, new Set());
  }
  eventClients.get(eventId).add(ws);

  console.log(`WS: Client connecté à l'événement ${eventId}`);

  ws.on('close', () => {
    const clients = eventClients.get(eventId);
    if (clients) {
      clients.delete(ws);
      if (clients.size === 0) {
        eventClients.delete(eventId);
      }
    }
  });

  ws.on('error', (err) => {
    console.error('WS Error:', err);
  });
});

// Fonction de broadcast pour notifier les clients d'un événement
function broadcast(eventId, message) {
  const clients = eventClients.get(String(eventId));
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

// EventSub webhooks
app.use('/eventsub', eventsubRoutes);

// Page de claim
app.get('/claim/:token', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'claim.html'));
});

// Dashboard (nécessite auth)
app.get('/dashboard', (req, res) => {
  if (!req.streamer) {
    return res.redirect('/auth/login');
  }
  res.sendFile(path.join(__dirname, '..', 'public', 'dashboard.html'));
});

// Grille publique d'un événement (avec ID)
app.get('/event/:eventId', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'grid.html'));
});

// Grille "live" d'un streamer (événement actif)
app.get('/live/:twitchLogin', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'live.html'));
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
║  • Dashboard:  ${(config.baseUrl + '/dashboard').padEnd(38)}║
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

