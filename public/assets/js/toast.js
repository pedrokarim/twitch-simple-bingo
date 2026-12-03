/**
 * Notifications en haut à droite, les mêmes sur tous les tableaux de bord.
 * Dépend de Toastify, chargé avant ce fichier.
 *
 * Usage :
 *   toast('Lien copié', 'success');
 *   toastError(err);   // « Erreur : <message> »
 */

const TOAST_COLORS = {
  info: 'var(--accent-primary)',
  success: 'var(--success)',
  error: 'var(--danger)',
  warning: 'var(--warning)'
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
    style: { background: TOAST_COLORS[type] || TOAST_COLORS.info, borderRadius: '12px', padding: '16px' }
  }).showToast();
}

/**
 * @param {Error} err
 * @returns {void}
 */
function toastError(err) {
  toast(`Erreur : ${err.message}`, 'error', 4000);
}
