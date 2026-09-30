import 'dotenv/config';

export const config = {
  port: parseInt(process.env.PORT || '3000'),
  baseUrl: process.env.BASE_URL || 'http://localhost:3000',

  twitch: {
    clientId: process.env.TWITCH_CLIENT_ID || '',
    clientSecret: process.env.TWITCH_CLIENT_SECRET || '',
    redirectUri: process.env.TWITCH_REDIRECT_URI || 'http://localhost:3000/auth/callback',
    scopes: [
      'channel:read:redemptions',
      'channel:manage:redemptions',
      'user:manage:whispers',
      // Module Number Picker : déclenchement par prédiction + lecture du chat
      'channel:read:predictions',
      'user:read:chat',
      // Annonce du gagnant dans le chat (module Number Picker)
      'user:write:chat'
    ]
  },

  /**
   * Scopes ajoutés après la mise en ligne du module Number Picker.
   * Les streamers connectés avant cette mise à jour ont un token sans ces
   * scopes : le dashboard leur propose de se reconnecter.
   */
  pickerScopes: ['channel:read:predictions', 'user:read:chat'],

  /**
   * Scope nécessaire pour écrire dans le chat.
   *
   * Ajouté après coup : sans lui les modules fonctionnent, seule l'annonce
   * du gagnant est indisponible et le dashboard propose une reconnexion.
   */
  chatWriteScopes: ['user:write:chat'],

  /**
   * Scopes du module Prediction Wheel : les mêmes que le picker (prédictions
   * pour l'historique et les parieurs, chat pour les déclarations `!pari`).
   */
  wheelScopes: ['channel:read:predictions', 'user:read:chat'],

  jwt: {
    secret: process.env.JWT_SECRET || 'dev-secret-change-in-production',
    expiresIn: '24h'
  },

  bingo: {
    defaultMinNumber: parseInt(process.env.DEFAULT_MIN_NUMBER || '1'),
    defaultMaxNumber: parseInt(process.env.DEFAULT_MAX_NUMBER || '25'),
    defaultClaimDurationSeconds: parseInt(process.env.DEFAULT_CLAIM_DURATION_SECONDS || '600')
  },

  picker: {
    defaultMinNumber: parseInt(process.env.PICKER_MIN_NUMBER || '1'),
    defaultMaxNumber: parseInt(process.env.PICKER_MAX_NUMBER || '100'),
    // Nombre de numéros gardés dans le flux "récents" envoyé aux overlays
    recentFeedSize: parseInt(process.env.PICKER_RECENT_FEED_SIZE || '30')
  },

  wheel: {
    // Commande de chat par laquelle un viewer déclare son pari (« !pari 2 »)
    chatCommand: (process.env.WHEEL_CHAT_COMMAND || '!pari').toLowerCase(),
    // Au-delà, les pseudos ne tiennent plus sur les parts de la roue
    labeledMax: parseInt(process.env.WHEEL_LABELED_MAX || '24'),
    // Au-delà, la roue devient illisible : on passe à la machine à sous
    wheelMax: parseInt(process.env.WHEEL_MAX_SEGMENTS || '120'),
    // Plafond absolu si le streamer force la roue (1 part par degré)
    forcedWheelMax: 360,
    // Durées d'animation, identiques pour le dashboard et l'overlay
    wheelSpinMs: 9000,
    slotSpinMs: 7500,
    // Temps pendant lequel le gagnant reste affiché avant de pouvoir relancer
    revealHoldMs: 3500
  }
};

