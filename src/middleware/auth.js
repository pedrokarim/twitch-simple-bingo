import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import * as twitchService from '../services/twitch.js';

/**
 * Middleware qui extrait les infos de session du cookie
 */
export function sessionMiddleware(req, res, next) {
  const token = req.cookies?.session;
  
  if (!token) {
    req.streamer = null;
    return next();
  }
  
  try {
    const decoded = jwt.verify(token, config.jwt.secret);
    const streamer = twitchService.getStreamerById(decoded.streamerId);
    
    if (!streamer) {
      console.log('Session: Streamer non trouvé en base pour id:', decoded.streamerId);
      res.clearCookie('session');
      req.streamer = null;
      return next();
    }
    
    req.streamer = streamer;
    next();
  } catch (err) {
    console.log('Session: Erreur JWT:', err.message);
    res.clearCookie('session');
    req.streamer = null;
    next();
  }
}

