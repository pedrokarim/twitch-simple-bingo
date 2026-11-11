/**
 * Select — dropdown aux couleurs du site
 *
 * Les <select> natifs affichent leur liste d'options avec le rendu de l'OS :
 * impossible de leur appliquer la DA. Ce composant remplace le champ par un
 * bouton + un panneau maison, tout en gardant le <select> d'origine dans le DOM
 * (masqué) pour que la valeur reste lisible via document.getElementById(...).value.
 *
 * Usage :
 *   <select class="form-select" id="mon-champ" data-select>…</select>
 *   Select.enhanceAll();          // à l'init et après chaque rendu
 *   Select.refresh('mon-champ');  // après avoir changé les options en JS
 */
const Select = {
  openInstance: null,
  bound: false,

  /**
   * Transforme tous les <select data-select> pas encore traités
   * @returns {void}
   */
  enhanceAll() {
    document.querySelectorAll('select[data-select]').forEach(el => this.enhance(el));
    this.bindGlobal();
  },

  /**
   * Transforme un <select> en dropdown maison
   * @param {HTMLSelectElement} select
   * @returns {void}
   */
  enhance(select) {
    if (select.dataset.selectReady === '1') return;
    select.dataset.selectReady = '1';

    const wrapper = document.createElement('div');
    wrapper.className = 'select';

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'select-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    if (select.disabled) trigger.disabled = true;

    const panel = document.createElement('div');
    panel.className = 'select-panel';
    panel.setAttribute('role', 'listbox');

    select.parentNode.insertBefore(wrapper, select);
    wrapper.appendChild(select);
    wrapper.appendChild(trigger);
    wrapper.appendChild(panel);

    select.classList.add('select-native');

    const instance = { select, wrapper, trigger, panel };
    select._selectInstance = instance;

    trigger.addEventListener('click', (event) => {
      event.stopPropagation();
      this.toggle(instance);
    });

    trigger.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        this.open(instance);
      }
    });

    // Une modification programmatique du <select> doit se refléter au bouton
    select.addEventListener('change', () => this.syncTrigger(instance));

    this.buildOptions(instance);
    this.syncTrigger(instance);
  },

  /**
   * (Re)construit la liste d'options du panneau
   * @param {Object} instance
   */
  buildOptions(instance) {
    const { select, panel } = instance;

    panel.innerHTML = '';

    for (const option of Array.from(select.options)) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'select-option';
      item.setAttribute('role', 'option');
      item.dataset.value = option.value;
      item.disabled = option.disabled;
      // Libellé tronqué par l'ellipse : le texte complet reste en infobulle
      item.title = option.textContent.trim();

      // data-icon sur l'<option> permet une pastille à gauche du libellé
      const icon = option.dataset.icon;
      item.innerHTML = `
        ${icon ? `<span class="select-option-icon">${icon}</span>` : ''}
        <span class="select-option-label">${option.textContent}</span>
        <span class="select-option-check">✓</span>
      `;

      item.addEventListener('click', (event) => {
        event.stopPropagation();
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        this.close();
      });

      panel.appendChild(item);
    }
  },

  /**
   * Met le libellé du bouton et la coche en accord avec la valeur courante
   * @param {Object} instance
   */
  syncTrigger(instance) {
    const { select, trigger, panel } = instance;
    const selected = select.options[select.selectedIndex];
    const icon = selected?.dataset.icon;

    trigger.innerHTML = `
      ${icon ? `<span class="select-value-icon">${icon}</span>` : ''}
      <span class="select-value">${selected ? selected.textContent : ''}</span>
      <span class="select-arrow" aria-hidden="true">▾</span>
    `;
    trigger.title = selected ? selected.textContent.trim() : '';

    panel.querySelectorAll('.select-option').forEach(item => {
      item.classList.toggle('selected', item.dataset.value === select.value);
    });
  },

  toggle(instance) {
    if (this.openInstance === instance) {
      this.close();
    } else {
      this.open(instance);
    }
  },

  open(instance) {
    this.close();
    if (instance.trigger.disabled) return;

    instance.wrapper.classList.add('open');
    instance.trigger.setAttribute('aria-expanded', 'true');
    this.openInstance = instance;

    // Ouvrir vers le haut quand le bas de l'écran est trop proche
    const rect = instance.trigger.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    instance.wrapper.classList.toggle('drop-up', spaceBelow < 220 && rect.top > spaceBelow);

    const selected = instance.panel.querySelector('.select-option.selected');
    if (selected) selected.scrollIntoView({ block: 'nearest' });
  },

  close() {
    if (!this.openInstance) return;
    this.openInstance.wrapper.classList.remove('open', 'drop-up');
    this.openInstance.trigger.setAttribute('aria-expanded', 'false');
    this.openInstance = null;
  },

  /**
   * Reconstruit un dropdown après modification des options en JS
   * @param {string|HTMLSelectElement} target - id ou élément
   */
  refresh(target) {
    const select = typeof target === 'string' ? document.getElementById(target) : target;
    const instance = select?._selectInstance;
    if (!instance) return;

    this.buildOptions(instance);
    this.syncTrigger(instance);
  },

  bindGlobal() {
    if (this.bound) return;
    this.bound = true;

    document.addEventListener('click', () => this.close());
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') this.close();
    });
    window.addEventListener('resize', () => this.close());
  }
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => Select.enhanceAll());
} else {
  Select.enhanceAll();
}
