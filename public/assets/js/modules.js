/**
 * Registre des modules du back-office.
 *
 * Ajouter un module au site = ajouter une entrée ici, créer sa page HTML, et
 * déclarer le fichier dans DASHBOARD_MODULES côté serveur (src/server.js).
 * Le sélecteur de module et le fil d'ariane se construisent tout seuls.
 * L'icône de chaque module est un symbole de assets/img/marks.svg, sa couleur
 * un jeton --mod-<id> de assets/css/identity.css.
 */
const SITE_MODULES = [
  {
    id: 'bingo',
    label: 'Bingo',
    mark: 'mark-bingo',
    description: 'Points de chaîne et tirage de cases'
  },
  {
    id: 'picker',
    label: 'Number Picker',
    mark: 'mark-picker',
    description: 'Prédictions et numéros dans le chat'
  },
  {
    id: 'wheel',
    label: 'Prediction Wheel',
    mark: 'mark-wheel',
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
            <svg class="mark module-tab-icon" style="--tab-mark: var(--mod-${m.id}-text)" aria-hidden="true"><use href="/assets/img/marks.svg#${m.mark}"/></svg>
            <span class="module-tab-label">${m.label}</span>
          </a>
        `).join('')}
      </nav>
    `;
  }
};
