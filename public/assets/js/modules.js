/**
 * Registre des modules du back-office.
 *
 * Ajouter un module au site = ajouter une entrée ici, créer sa page HTML, et
 * déclarer le fichier dans DASHBOARD_MODULES côté serveur (src/server.js).
 * Le sélecteur de module et le fil d'ariane se construisent tout seuls.
 */
const SITE_MODULES = [
  {
    id: 'bingo',
    label: 'Bingo',
    icon: '🎲',
    description: 'Points de chaîne et tirage de cases'
  },
  {
    id: 'picker',
    label: 'Number Picker',
    icon: '🎯',
    description: 'Prédictions et numéros dans le chat'
  },
  {
    id: 'wheel',
    label: 'Prediction Wheel',
    icon: '🎡',
    description: 'Tirage au sort parmi les parieurs gagnants'
  }
];

const ModuleNav = {
  /**
   * Chemin du dashboard d'un module
   * @param {string} id
   * @returns {string}
   */
  path(id) {
    return `/dashboard/${id}`;
  },

  /**
   * Module actif d'après l'URL courante
   * @returns {Object|undefined}
   */
  current() {
    const match = window.location.pathname.match(/^\/dashboard\/([^/?#]+)/);
    const id = match ? match[1] : null;
    return SITE_MODULES.find(m => m.id === id);
  },

  /**
   * Injecte le sélecteur de module dans un conteneur
   *
   * @param {string|HTMLElement} target - Sélecteur CSS ou élément
   * @returns {void}
   */
  render(target) {
    const container = typeof target === 'string' ? document.querySelector(target) : target;
    if (!container) return;

    const currentId = this.current()?.id;

    container.innerHTML = `
      <nav class="module-switcher" aria-label="Modules">
        ${SITE_MODULES.map(m => `
          <a href="${this.path(m.id)}"
             class="module-tab ${m.id === currentId ? 'active' : ''}"
             ${m.id === currentId ? 'aria-current="page"' : ''}
             title="${m.description}">
            <span class="module-tab-icon">${m.icon}</span>
            <span class="module-tab-label">${m.label}</span>
          </a>
        `).join('')}
      </nav>
    `;
  }
};
