/**
 * Pied de page commun à toutes les pages du site (hors overlays OBS).
 *
 * Une page l'affiche en posant `<site-footer></site-footer>` puis en chargeant
 * ce fichier : le copyright, les liens légaux et la mention sur la marque
 * Twitch sont écrits ici une seule fois.
 */

/** Première année de publication du site, pour le copyright. */
const SITE_FIRST_YEAR = 2025;

const SITE_FOOTER_LINKS = [
  { href: '/legal/notice', label: 'Mentions légales' },
  { href: '/legal/privacy', label: 'Confidentialité' },
  { href: '/legal/terms', label: "Conditions d'utilisation" },
  { href: '/#projects', label: 'Autres projets' },
  { href: 'https://github.com/pedrokarim/twitch-simple-bingo', label: 'Code source', external: true }
];

class SiteFooter extends HTMLElement {
  connectedCallback() {
    const year = new Date().getFullYear();
    const years = year > SITE_FIRST_YEAR ? `${SITE_FIRST_YEAR}–${year}` : `${SITE_FIRST_YEAR}`;
    const here = window.location.pathname;

    const links = SITE_FOOTER_LINKS.map(link => {
      const current = link.href === here ? ' aria-current="page"' : '';
      const external = link.external ? ' target="_blank" rel="noopener noreferrer"' : '';
      return `<a href="${link.href}"${current}${external}>${link.label}</a>`;
    }).join('');

    this.innerHTML = `
      <footer class="site-footer">
        <div class="site-footer-inner">
          <p class="site-footer-copy">© ${years} <a href="https://ascencia.re" target="_blank" rel="noopener noreferrer">Ascencia</a>. Twitch Simple Bingo, code publié sous licence MIT.</p>
          <nav class="site-footer-links" aria-label="Informations légales">${links}</nav>
          <p class="site-footer-note">Twitch est une marque de Twitch Interactive, Inc. Ce site n'est ni affilié à Twitch ni approuvé par Twitch.</p>
        </div>
      </footer>`;
  }
}

customElements.define('site-footer', SiteFooter);
