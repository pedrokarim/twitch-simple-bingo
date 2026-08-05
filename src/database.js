import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';
import { mkdirSync, accessSync, constants } from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Utiliser un chemin configurable via DB_PATH ou par défaut à la racine
const dbDir = process.env.DB_PATH || path.join(__dirname, '..');
const dbPath = path.join(dbDir, 'bingo.db');

// Créer le répertoire s'il n'existe pas
try {
  mkdirSync(dbDir, { recursive: true, mode: 0o755 });
  console.log(`✓ Répertoire de base de données créé/vérifié: ${dbDir}`);
} catch (e) {
  console.error(`✗ Erreur lors de la création du répertoire ${dbDir}:`, e.message);
  throw new Error(`Impossible de créer le répertoire de base de données: ${e.message}`);
}

// Vérifier les permissions d'écriture
try {
  accessSync(dbDir, constants.W_OK);
  console.log(`✓ Permissions d'écriture OK pour: ${dbDir}`);
} catch (e) {
  console.error(`✗ Pas de permissions d'écriture sur ${dbDir}`);
  throw new Error(`Pas de permissions d'écriture sur le répertoire de base de données: ${dbDir}`);
}

console.log(`✓ Chemin de la base de données: ${dbPath}`);

export const db = new Database(dbPath);

// Activer les foreign keys
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Créer les tables
db.exec(`
  -- Table des streamers (utilisateurs authentifiés)
  CREATE TABLE IF NOT EXISTS streamers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    twitch_id TEXT UNIQUE NOT NULL,
    twitch_login TEXT NOT NULL,
    twitch_display_name TEXT NOT NULL,
    access_token TEXT,
    refresh_token TEXT,
    token_expires_at INTEGER,
    bingo_reward_id TEXT,
    eventsub_session_id TEXT,
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );

  -- Table des événements bingo
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    streamer_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    min_number INTEGER NOT NULL DEFAULT 1,
    max_number INTEGER NOT NULL DEFAULT 25,
    claim_duration_seconds INTEGER NOT NULL DEFAULT 120,
    one_per_user INTEGER NOT NULL DEFAULT 1,
    draw_mode TEXT NOT NULL DEFAULT 'claimed_only',
    show_usernames INTEGER NOT NULL DEFAULT 1,
    winners_count INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'open',
    winning_number INTEGER,
    winner_twitch_id TEXT,
    winner_twitch_name TEXT,
    created_at INTEGER DEFAULT (unixepoch()),
    closed_at INTEGER,
    FOREIGN KEY (streamer_id) REFERENCES streamers(id)
  );

  -- Table des claims (réservations de numéros)
  CREATE TABLE IF NOT EXISTS claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL,
    number INTEGER NOT NULL,
    twitch_id TEXT NOT NULL,
    twitch_name TEXT NOT NULL,
    claim_token TEXT UNIQUE NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    assigned_at INTEGER DEFAULT (unixepoch()),
    claimed_at INTEGER,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (event_id) REFERENCES events(id),
    UNIQUE(event_id, number)
  );

  -- Table des numéros gagnants (générés à la création, révélés à la fin)
  CREATE TABLE IF NOT EXISTS winners (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL,
    number INTEGER NOT NULL,
    twitch_id TEXT,
    twitch_name TEXT,
    draw_order INTEGER NOT NULL,
    revealed INTEGER NOT NULL DEFAULT 0,
    revealed_at INTEGER,
    FOREIGN KEY (event_id) REFERENCES events(id),
    UNIQUE(event_id, number)
  );

  -- Table des cases révélées (toutes les cases cliquées, gagnantes ou non)
  CREATE TABLE IF NOT EXISTS revealed_cells (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL,
    number INTEGER NOT NULL,
    is_winner INTEGER NOT NULL DEFAULT 0,
    revealed_at INTEGER DEFAULT (unixepoch()),
    FOREIGN KEY (event_id) REFERENCES events(id),
    UNIQUE(event_id, number)
  );

  -- Table des logs d'activité
  CREATE TABLE IF NOT EXISTS activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    twitch_id TEXT,
    twitch_name TEXT,
    number INTEGER,
    details TEXT,
    created_at INTEGER DEFAULT (unixepoch()),
    FOREIGN KEY (event_id) REFERENCES events(id)
  );

  -- ============================================
  -- MODULE NUMBER PICKER
  -- Une prédiction Twitch ouvre une session : les viewers postent un numéro
  -- seul dans le chat et le premier arrivé le réserve.
  -- ============================================

  -- Sessions de picking (une par prédiction, ou lancée à la main)
  CREATE TABLE IF NOT EXISTS picker_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    streamer_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'collecting',
    prediction_id TEXT,
    prediction_title TEXT,
    min_number INTEGER NOT NULL DEFAULT 1,
    max_number INTEGER NOT NULL DEFAULT 100,
    one_per_user INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER DEFAULT (unixepoch()),
    locked_at INTEGER,
    ended_at INTEGER,
    FOREIGN KEY (streamer_id) REFERENCES streamers(id)
  );

  -- Numéros réservés pendant une session
  CREATE TABLE IF NOT EXISTS picker_numbers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    number INTEGER NOT NULL,
    twitch_id TEXT NOT NULL,
    twitch_login TEXT NOT NULL,
    twitch_name TEXT NOT NULL,
    created_at INTEGER DEFAULT (unixepoch()),
    FOREIGN KEY (session_id) REFERENCES picker_sessions(id),
    UNIQUE(session_id, number)
  );

  -- Journal d'activité du module picker
  CREATE TABLE IF NOT EXISTS picker_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    twitch_id TEXT,
    twitch_name TEXT,
    number INTEGER,
    details TEXT,
    created_at INTEGER DEFAULT (unixepoch()),
    FOREIGN KEY (session_id) REFERENCES picker_sessions(id)
  );

  -- Index pour les recherches fréquentes
  CREATE INDEX IF NOT EXISTS idx_activity_event ON activity_logs(event_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_picker_sessions_streamer ON picker_sessions(streamer_id, status);
  CREATE INDEX IF NOT EXISTS idx_picker_numbers_session ON picker_numbers(session_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_picker_numbers_user ON picker_numbers(session_id, twitch_id);
  CREATE INDEX IF NOT EXISTS idx_picker_activity_session ON picker_activity(session_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_claims_event_status ON claims(event_id, status);
  CREATE INDEX IF NOT EXISTS idx_claims_token ON claims(claim_token);
  CREATE INDEX IF NOT EXISTS idx_claims_twitch_id ON claims(event_id, twitch_id);
  CREATE INDEX IF NOT EXISTS idx_events_streamer ON events(streamer_id, status);
  CREATE INDEX IF NOT EXISTS idx_winners_event ON winners(event_id);
  CREATE INDEX IF NOT EXISTS idx_revealed_event ON revealed_cells(event_id);
`);

// Migrations
try {
  db.exec(`ALTER TABLE events ADD COLUMN winners_count INTEGER NOT NULL DEFAULT 1`);
  console.log('✓ Migration: colonne winners_count ajoutée');
} catch (e) { }

try {
  db.exec(`ALTER TABLE winners ADD COLUMN revealed INTEGER NOT NULL DEFAULT 0`);
  console.log('✓ Migration: colonne revealed ajoutée');
} catch (e) { }

try {
  db.exec(`ALTER TABLE winners ADD COLUMN revealed_at INTEGER`);
  console.log('✓ Migration: colonne revealed_at ajoutée');
} catch (e) { }

try {
  db.exec(`ALTER TABLE streamers ADD COLUMN bingo_reward_id TEXT`);
  console.log('✓ Migration: colonne bingo_reward_id ajoutée');
} catch (e) { }

try {
  db.exec(`ALTER TABLE streamers ADD COLUMN eventsub_session_id TEXT`);
  console.log('✓ Migration: colonne eventsub_session_id ajoutée');
} catch (e) { }

try {
  db.exec(`ALTER TABLE streamers ADD COLUMN profile_image_url TEXT`);
  console.log('✓ Migration: colonne profile_image_url ajoutée');
} catch (e) { }

try {
  db.exec(`ALTER TABLE events ADD COLUMN auto_confirm INTEGER NOT NULL DEFAULT 0`);
  console.log('✓ Migration: colonne auto_confirm ajoutée');
} catch (e) { }

// --- Module Number Picker ---

try {
  db.exec(`ALTER TABLE streamers ADD COLUMN picker_enabled INTEGER NOT NULL DEFAULT 0`);
  console.log('✓ Migration: colonne picker_enabled ajoutée');
} catch (e) { }

try {
  db.exec(`ALTER TABLE streamers ADD COLUMN picker_auto_start INTEGER NOT NULL DEFAULT 1`);
  console.log('✓ Migration: colonne picker_auto_start ajoutée');
} catch (e) { }

// Scopes réellement accordés par le streamer lors de son dernier OAuth.
// Sert à détecter les comptes connectés avant l'ajout du module picker.
try {
  db.exec(`ALTER TABLE streamers ADD COLUMN granted_scopes TEXT`);
  console.log('✓ Migration: colonne granted_scopes ajoutée');
} catch (e) { }

// Numéro gagnant désigné par le streamer avant de clore une session picker
try {
  db.exec(`ALTER TABLE picker_sessions ADD COLUMN winning_number INTEGER`);
  console.log('✓ Migration: colonne winning_number ajoutée');
} catch (e) { }

try {
  db.exec(`ALTER TABLE picker_sessions ADD COLUMN winner_twitch_id TEXT`);
  console.log('✓ Migration: colonne winner_twitch_id ajoutée');
} catch (e) { }

try {
  db.exec(`ALTER TABLE picker_sessions ADD COLUMN winner_twitch_name TEXT`);
  console.log('✓ Migration: colonne winner_twitch_name ajoutée');
} catch (e) { }

try {
  db.exec(`ALTER TABLE picker_sessions ADD COLUMN winner_declared_at INTEGER`);
  console.log('✓ Migration: colonne winner_declared_at ajoutée');
} catch (e) { }

console.log('✓ Base de données initialisée');

export default db;

