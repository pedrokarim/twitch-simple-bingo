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
      'user:manage:whispers'
    ]
  },
  
  jwt: {
    secret: process.env.JWT_SECRET || 'dev-secret-change-in-production',
    expiresIn: '24h'
  },
  
  bingo: {
    defaultMinNumber: parseInt(process.env.DEFAULT_MIN_NUMBER || '1'),
    defaultMaxNumber: parseInt(process.env.DEFAULT_MAX_NUMBER || '25'),
    defaultClaimDurationSeconds: parseInt(process.env.DEFAULT_CLAIM_DURATION_SECONDS || '120')
  }
};

