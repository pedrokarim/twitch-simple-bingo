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
      'user:read:chat'
    ]
  },

  /**
   * Scopes ajoutés après la mise en ligne du module Number Picker.
   * Les streamers connectés avant cette mise à jour ont un token sans ces
   * scopes : le dashboard leur propose de se reconnecter.
   */
  pickerScopes: ['channel:read:predictions', 'user:read:chat'],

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
  }
};

