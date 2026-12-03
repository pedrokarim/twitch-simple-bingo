/**
 * Notifications en haut à droite, les mêmes sur tous les tableaux de bord.
 * Dépend de Toastify, chargé avant ce fichier.
 *
 * Usage :
 *   toast('Lien copié', 'success');
 *   toastError(err);   // « Erreur : <message> »
 */

/** Fond et texte de chaque type : un texte sombre sur les fonds clairs (vert, or, bleu, corail). */
const TOAST_COLORS = {
  info: { background: 'var(--accent-primary)', color: 'var(--accent-ink)' },
  success: { background: 'var(--success)', color: '#00261a' },
  error: { background: 'var(--danger)', color: '#ffffff' },
  warning: { background: 'var(--warning)', color: '#241703' }
};

/**
 * @param {string} text - Le fait à annoncer, sans émoji
 * @param {'info'|'success'|'error'|'warning'} [type]
 * @param {number} [duration] - Durée d'affichage, en ms
 * @returns {void}
 */
function toast(text, type = 'info', duration = 3500) {
  Toastify({
    text, duration, gravity: 'top', position: 'right',
    style: { ...(TOAST_COLORS[type] || TOAST_COLORS.info), borderRadius: '12px', padding: '16px', fontWeight: '600' }
  }).showToast();
}

/**
 * @param {Error} err
 * @returns {void}
 */
function toastError(err) {
  toast(`Erreur : ${err.message}`, 'error', 4000);
}
