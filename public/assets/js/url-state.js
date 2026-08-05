/**
 * UrlState — état de l'interface porté par les search params
 *
 * Onglet actif, recherche, tri, pagination : tout vit dans l'URL, ce qui rend
 * chaque vue partageable, rechargeable et compatible avec les boutons
 * précédent/suivant du navigateur.
 *
 * Usage :
 *   UrlState.get('tab', 'current')
 *   UrlState.set({ tab: 'history', session: 12 })
 *   UrlState.onChange(render)
 */
const UrlState = {
  listeners: [],
  bound: false,

  /**
   * Lit un paramètre
   *
   * @param {string} key
   * @param {*} [fallback=null] - Valeur si le paramètre est absent
   * @returns {string|*}
   */
  get(key, fallback = null) {
    const value = new URLSearchParams(window.location.search).get(key);
    return value === null || value === '' ? fallback : value;
  },

  /**
   * Lit un paramètre entier
   *
   * @param {string} key
   * @param {number} [fallback=0]
   * @returns {number}
   */
  getInt(key, fallback = 0) {
    const parsed = parseInt(this.get(key, ''));
    return Number.isInteger(parsed) ? parsed : fallback;
  },

  /**
   * Écrit des paramètres dans l'URL
   *
   * Une valeur null, undefined ou '' retire le paramètre, ce qui garde les
   * URLs courtes : on ne trimballe pas `?q=&page=1` quand rien n'est filtré.
   *
   * @param {Object} values - Paires clé/valeur à appliquer
   * @param {Object} [options]
   * @param {boolean} [options.replace=false] - Remplacer l'entrée d'historique
   *   au lieu d'en empiler une (pour la frappe au clavier)
   * @param {boolean} [options.notify=true] - Déclencher les abonnés
   * @returns {void}
   */
  set(values, options = {}) {
    const params = new URLSearchParams(window.location.search);

    for (const [key, value] of Object.entries(values)) {
      if (value === null || value === undefined || value === '') {
        params.delete(key);
      } else {
        params.set(key, String(value));
      }
    }

    const query = params.toString();
    const url = window.location.pathname + (query ? `?${query}` : '') + window.location.hash;

    if (options.replace) {
      window.history.replaceState({}, '', url);
    } else {
      window.history.pushState({}, '', url);
    }

    if (options.notify !== false) this.emit();
  },

  /**
   * S'abonne aux changements d'URL (y compris navigation précédent/suivant)
   *
   * @param {Function} callback
   * @returns {void}
   */
  onChange(callback) {
    this.listeners.push(callback);

    if (!this.bound) {
      window.addEventListener('popstate', () => this.emit());
      this.bound = true;
    }
  },

  emit() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        console.error('UrlState listener error:', err);
      }
    }
  }
};

/**
 * Câble un groupe d'onglets sur un search param
 *
 * Les boutons doivent porter data-tab="<valeur>" et les panneaux
 * data-tab-panel="<valeur>".
 *
 * @param {Object} options
 * @param {string} [options.param='tab'] - Nom du search param
 * @param {string} options.defaultTab - Onglet affiché sans paramètre
 * @param {string} [options.navSelector='[data-tabs]'] - Conteneur des boutons
 * @param {Function} [options.onChange] - Appelé avec l'onglet actif
 * @returns {{apply: Function, current: Function}}
 */
function setupTabs(options) {
  const param = options.param || 'tab';
  const nav = document.querySelector(options.navSelector || '[data-tabs]');

  function current() {
    return UrlState.get(param, options.defaultTab);
  }

  function apply() {
    const active = current();

    document.querySelectorAll('[data-tab]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === active);
    });

    document.querySelectorAll('[data-tab-panel]').forEach(panel => {
      panel.classList.toggle('active', panel.dataset.tabPanel === active);
    });

    if (options.onChange) options.onChange(active);
  }

  if (nav) {
    nav.addEventListener('click', (event) => {
      const button = event.target.closest('[data-tab]');
      if (!button) return;
      event.preventDefault();
      UrlState.set({ [param]: button.dataset.tab });
    });
  }

  UrlState.onChange(apply);
  apply();

  return { apply, current };
}

/**
 * Filtre, trie et pagine un tableau de lignes selon les search params
 *
 * @param {Array<Object>} rows - Données brutes
 * @param {Object} options
 * @param {string[]} options.searchFields - Champs balayés par la recherche
 * @param {Object<string, Function>} [options.sorters] - Comparateurs par clé de tri
 * @param {string} [options.defaultSort]
 * @param {number} [options.perPage=15]
 * @param {string} [options.prefix=''] - Préfixe des params (plusieurs tables par page)
 * @returns {{rows: Array, page: number, pageCount: number, total: number, filtered: number}}
 */
function applyTableState(rows, options) {
  const p = options.prefix || '';
  const query = (UrlState.get(`${p}q`, '') || '').trim().toLowerCase();
  const sortKey = UrlState.get(`${p}sort`, options.defaultSort || null);
  const perPage = options.perPage || 15;
  let page = Math.max(1, UrlState.getInt(`${p}page`, 1));

  let result = rows;

  if (query) {
    result = result.filter(row =>
      options.searchFields.some(field =>
        String(row[field] ?? '').toLowerCase().includes(query)
      )
    );
  }

  const sorter = options.sorters?.[sortKey];
  if (sorter) result = [...result].sort(sorter);

  const filtered = result.length;
  const pageCount = Math.max(1, Math.ceil(filtered / perPage));
  page = Math.min(page, pageCount);

  return {
    rows: result.slice((page - 1) * perPage, page * perPage),
    page,
    pageCount,
    total: rows.length,
    filtered
  };
}
