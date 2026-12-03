/**
 * Pages légales : sélecteur entre les trois pages et sommaire de la page.
 *
 * Le sommaire se construit à partir des `<section id>` de `.legal-body` et de
 * leur `<h2>` : ajouter une section suffit, rien à recopier ailleurs.
 */

const LEGAL_PAGES = [
  { href: '/legal/notice', label: 'Mentions légales' },
  { href: '/legal/privacy', label: 'Confidentialité' },
  { href: '/legal/terms', label: "Conditions d'utilisation" }
];

function renderLegalSwitch() {
  const nav = document.querySelector('[data-legal-switch]');
  if (!nav) return;
  const here = window.location.pathname.replace(/\/$/, '');
  nav.innerHTML = LEGAL_PAGES.map(page => {
    const current = page.href === here ? ' aria-current="page"' : '';
    return `<a href="${page.href}"${current}>${page.label}</a>`;
  }).join('');
}

function renderLegalToc() {
  const toc = document.querySelector('[data-legal-toc]');
  const sections = [...document.querySelectorAll('.legal-body section[id]')];
  if (!toc || sections.length === 0) return;

  toc.innerHTML = sections.map(section => {
    const title = section.querySelector('h2')?.textContent ?? section.id;
    return `<a href="#${section.id}">${title}</a>`;
  }).join('');

  const links = new Map([...toc.querySelectorAll('a')].map(a => [a.hash.slice(1), a]));
  const setCurrent = id => {
    links.forEach((link, key) => link.classList.toggle('is-current', key === id));
  };

  // La section courante est celle qui traverse le premier tiers de l'écran
  const observer = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (entry.isIntersecting) setCurrent(entry.target.id);
    });
  }, { rootMargin: '-20% 0px -70% 0px' });

  sections.forEach(section => observer.observe(section));
  setCurrent(window.location.hash.slice(1) || sections[0].id);
}

renderLegalSwitch();
renderLegalToc();
