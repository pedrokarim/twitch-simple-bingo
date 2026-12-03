/**
 * Dialog - Système de dialogue personnalisé réutilisable
 * 
 * Usage:
 *   await Dialog.confirm('Fermer la collecte ?');
 *   await Dialog.alert('Événement créé.');
 *   await Dialog.error('Le serveur ne répond pas.');
 *   await Dialog.danger('Supprimer cet événement ?', 'Supprimer');
 *
 * Le message dit seul ce qui se passe : la boîte n'affiche pas d'icône.
 */

const Dialog = {
  overlay: null,
  messageEl: null,
  buttonsEl: null,
  resolvePromise: null,
  initialized: false,

  /**
   * Initialise le dialog (appelé automatiquement)
   */
  init() {
    if (this.initialized) return;

    // Créer le HTML du dialog s'il n'existe pas
    if (!document.getElementById('dialog-overlay')) {
      const dialogHTML = `
        <div class="dialog-overlay" id="dialog-overlay">
          <div class="dialog-box">
            <div class="dialog-message" id="dialog-message"></div>
            <div class="dialog-buttons" id="dialog-buttons"></div>
          </div>
        </div>
      `;
      document.body.insertAdjacentHTML('beforeend', dialogHTML);
    }

    this.overlay = document.getElementById('dialog-overlay');
    this.messageEl = document.getElementById('dialog-message');
    this.buttonsEl = document.getElementById('dialog-buttons');

    // Fermer avec Escape
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.overlay.classList.contains('active')) {
        this.close(false);
      }
    });

    // Fermer en cliquant sur l'overlay (hors de la box)
    this.overlay.addEventListener('click', (e) => {
      if (e.target === this.overlay) {
        this.close(false);
      }
    });

    this.initialized = true;
  },

  /**
   * Affiche le dialog
   */
  show(message, buttons) {
    this.init();
    this.messageEl.innerHTML = message;
    this.buttonsEl.innerHTML = buttons;
    this.overlay.classList.add('active');

    // Focus sur le premier bouton
    setTimeout(() => {
      const firstBtn = this.buttonsEl.querySelector('button');
      if (firstBtn) firstBtn.focus();
    }, 100);
  },

  /**
   * Ferme le dialog
   */
  close(result) {
    this.overlay.classList.remove('active');
    if (this.resolvePromise) {
      this.resolvePromise(result);
      this.resolvePromise = null;
    }
  },

  /**
   * Alert simple avec bouton OK
   * @param {string} message - Message à afficher
   * @returns {Promise<boolean>}
   */
  alert(message) {
    return new Promise((resolve) => {
      this.resolvePromise = resolve;
      this.show(message, `
        <button class="btn btn-primary" onclick="Dialog.close(true)">OK</button>
      `);
    });
  },

  /**
   * Confirmation avec boutons Annuler/Confirmer
   * @param {string} message - Message à afficher
   * @returns {Promise<boolean>}
   */
  confirm(message) {
    return new Promise((resolve) => {
      this.resolvePromise = resolve;
      this.show(message, `
        <button class="btn btn-secondary" onclick="Dialog.close(false)">Annuler</button>
        <button class="btn btn-primary" onclick="Dialog.close(true)">Confirmer</button>
      `);
    });
  },

  /**
   * Confirmation d'action dangereuse (bouton rouge)
   * @param {string} message - Message à afficher
   * @param {string} confirmText - Texte du bouton de confirmation (défaut: Confirmer)
   * @returns {Promise<boolean>}
   */
  danger(message, confirmText = 'Confirmer') {
    return new Promise((resolve) => {
      this.resolvePromise = resolve;
      this.show(message, `
        <button class="btn btn-secondary" onclick="Dialog.close(false)">Annuler</button>
        <button class="btn btn-danger" onclick="Dialog.close(true)">${confirmText}</button>
      `);
    });
  },

  /**
   * Message de succès
   * @param {string} message - Message à afficher
   * @returns {Promise<boolean>}
   */
  success(message) {
    return this.alert(message);
  },

  /**
   * Message d'erreur
   * @param {string} message - Message à afficher
   * @returns {Promise<boolean>}
   */
  error(message) {
    return this.alert(message);
  },

  /**
   * Message d'info
   * @param {string} message - Message à afficher
   * @returns {Promise<boolean>}
   */
  info(message) {
    return this.alert(message);
  },

  /**
   * Message d'avertissement
   * @param {string} message - Message à afficher
   * @returns {Promise<boolean>}
   */
  warning(message) {
    return this.alert(message);
  }
};

// Auto-init quand le DOM est prêt
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => Dialog.init());
} else {
  Dialog.init();
}
