/**
 * WheelStage – moteur d'animation du module Prediction Wheel
 *
 * Partagé par l'overlay OBS (/wheel/overlay/:login) et le dashboard, pour que
 * le streamer voie exactement ce que voit son public : même roue, mêmes parts,
 * même arrêt sur le même gagnant.
 *
 * Le serveur décide du gagnant et envoie l'ordre des parts, l'index gagnant,
 * le nombre de tours et le décalage dans la part. Le moteur ne fait qu'animer :
 * aucun hasard côté client sur le résultat.
 *
 * Deux animations selon le nombre de parieurs :
 *   - « wheel » : roue de la fortune (pseudos écrits sur les parts jusqu'à
 *     labeledMax, puis parts fines et pseudo affiché sous le pointeur) ;
 *   - « slot »  : machine à sous, une bande de pseudos qui défile puis ralentit.
 *
 * Usage :
 *   const stage = WheelStage.create({ root: el, variant: 'overlay' });
 *   stage.applyState(etatPublic);
 *   await stage.spin(donneesDuTirage, etatApresTirage);
 */
const WheelStage = {
  /**
   * @param {Object} options
   * @param {HTMLElement} options.root - Conteneur où le moteur injecte sa scène
   * @param {'overlay'|'panel'} [options.variant='overlay'] - Mise en page
   * @param {boolean} [options.sound=true] - Cliquetis et fanfare (WebAudio)
   * @param {boolean} [options.confetti=true] - Confettis à la révélation
   * @param {number} [options.labeledMax=24] - Au-delà, pas de pseudo sur les parts
   * @returns {Object} instance du moteur
   */
  create(options = {}) {
    const root = options.root;
    const variant = options.variant || 'overlay';
    const labeledMax = options.labeledMax ?? 24;
    let soundEnabled = options.sound !== false;
    const useConfetti = options.confetti !== false;

    const PALETTE = ['#9147ff', '#00b4ff', '#ff4fa3', '#ffb800', '#00d68f', '#ff6b3d', '#6f5cff', '#1fd1c1'];
    const OUTCOME_COLORS = { blue: '#387aff', pink: '#f5009b' };
    const BULB_COUNT = 28;
    const SLOT_VISIBLE_ROWS = 5;
    const WIND_UP_MS = 320;

    // ============================================
    // SCÈNE
    // ============================================

    root.classList.add('ws-root', `ws-${variant}`);
    root.innerHTML = `
      <div class="ws-stage" data-state="hidden">
        <div class="ws-header">
          <div class="ws-kicker">Tirage au sort</div>
          <div class="ws-title"></div>
          <div class="ws-chips">
            <span class="ws-chip ws-chip-outcome"></span>
            <span class="ws-chip ws-chip-pool"></span>
            <span class="ws-chip ws-chip-progress"></span>
          </div>
        </div>

        <div class="ws-body">
          <div class="ws-wheel">
            <div class="ws-rim"></div>
            <canvas class="ws-disc"></canvas>
            <div class="ws-hub"><svg class="mark" aria-hidden="true"><use href="/assets/img/marks.svg#mark-wheel"/></svg></div>
            <svg class="ws-pointer" viewBox="0 0 60 72" aria-hidden="true">
              <defs>
                <linearGradient id="wsPointerGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" stop-color="#fff6d5"/>
                  <stop offset="1" stop-color="#ffb800"/>
                </linearGradient>
              </defs>
              <path d="M30 70 L6 14 A26 26 0 0 1 54 14 Z" fill="url(#wsPointerGrad)" stroke="#1a0f00" stroke-width="3" stroke-linejoin="round"/>
              <circle cx="30" cy="20" r="7" fill="#1a0f00" opacity="0.35"/>
            </svg>
          </div>

          <div class="ws-slot">
            <div class="ws-slot-window">
              <div class="ws-slot-strip"></div>
            </div>
            <div class="ws-slot-payline"></div>
          </div>

          <div class="ws-nameplate"><span></span></div>
          <div class="ws-empty"></div>

          <!-- Dans le corps : la carte se centre sur la roue, pas sur toute la scène -->
          <div class="ws-reveal">
            <div class="ws-reveal-crown">👑</div>
            <div class="ws-reveal-kicker"></div>
            <div class="ws-reveal-name"></div>
          </div>
        </div>

        <div class="ws-winners">
          <div class="ws-winners-title">Gagnants</div>
          <div class="ws-winners-list"></div>
        </div>
      </div>
    `;

    const el = {
      stage: root.querySelector('.ws-stage'),
      title: root.querySelector('.ws-title'),
      kicker: root.querySelector('.ws-kicker'),
      chipOutcome: root.querySelector('.ws-chip-outcome'),
      chipPool: root.querySelector('.ws-chip-pool'),
      chipProgress: root.querySelector('.ws-chip-progress'),
      wheel: root.querySelector('.ws-wheel'),
      rim: root.querySelector('.ws-rim'),
      disc: root.querySelector('.ws-disc'),
      pointer: root.querySelector('.ws-pointer'),
      slot: root.querySelector('.ws-slot'),
      slotWindow: root.querySelector('.ws-slot-window'),
      slotStrip: root.querySelector('.ws-slot-strip'),
      nameplate: root.querySelector('.ws-nameplate'),
      nameplateText: root.querySelector('.ws-nameplate span'),
      empty: root.querySelector('.ws-empty'),
      winnersList: root.querySelector('.ws-winners-list'),
      reveal: root.querySelector('.ws-reveal'),
      revealKicker: root.querySelector('.ws-reveal-kicker'),
      revealName: root.querySelector('.ws-reveal-name')
    };

    for (let i = 0; i < BULB_COUNT; i++) {
      const bulb = document.createElement('span');
      bulb.className = 'ws-bulb';
      bulb.style.setProperty('--angle', `${(360 / BULB_COUNT) * i}deg`);
      bulb.style.setProperty('--i', i);
      el.rim.appendChild(bulb);
    }

    let state = null;          // Dernier état public appliqué
    let pendingState = null;   // État reçu pendant qu'une roue tourne
    let busy = false;
    let pool = [];             // Parts actuellement dessinées
    let highlightIndex = null; // Part gagnante mise en valeur
    let angle = 0;             // Rotation de la roue, en degrés (sens horaire)
    let idleFrame = null;
    let lastIdleTime = null;

    // ============================================
    // OUTILS
    // ============================================

    function escapeHtml(value) {
      return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function plural(count, word) {
      return `${count} ${word}${count > 1 ? 's' : ''}`;
    }

    function segmentColor(index, total) {
      const color = PALETTE[index % PALETTE.length];
      // La dernière part touche la première : jamais deux couleurs identiques côte à côte
      if (total > 1 && index === total - 1 && color === PALETTE[0]) {
        return PALETTE[(index + 2) % PALETTE.length];
      }
      return color;
    }

    /** Courbe de décélération : lancé franc, long ralenti final */
    function easeOut(t) {
      return 1 - Math.pow(1 - t, 4);
    }

    function fireConfetti(x, y, count) {
      if (!useConfetti || typeof confetti !== 'function') return;
      confetti({
        particleCount: count,
        spread: 75,
        startVelocity: 42,
        origin: { x, y },
        zIndex: 9999,
        colors: ['#9147FF', '#00F593', '#FFD700', '#FF4FA3', '#00B4FF', '#FFFFFF']
      });
    }

    // ============================================
    // SON
    // ============================================

    let audio = null;
    let lastTickAt = 0;

    function audioContext() {
      if (!soundEnabled) return null;
      if (!audio) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        audio = new Ctx();
      }
      if (audio.state === 'suspended') audio.resume().catch(() => {});
      return audio;
    }

    /** Cliquetis du pointeur qui passe une part */
    function playTick() {
      const ctx = audioContext();
      const now = performance.now();
      // À pleine vitesse, un clic par frame devient un bourdonnement
      if (!ctx || now - lastTickAt < 38) return;
      lastTickAt = now;

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'square';
      osc.frequency.value = 1500 + Math.random() * 300;
      gain.gain.setValueAtTime(0.05, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.035);
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.04);
    }

    /** Petite fanfare à l'arrêt sur le gagnant */
    function playFanfare() {
      const ctx = audioContext();
      if (!ctx) return;

      [523.25, 659.25, 783.99, 1046.5].forEach((freq, i) => {
        const start = ctx.currentTime + i * 0.11;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.12, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + (i === 3 ? 0.9 : 0.25));
        osc.connect(gain).connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 1);
      });
    }

    // ============================================
    // ROUE : DESSIN
    // ============================================

    function wheelSize() {
      return Math.max(120, Math.round(el.wheel.clientWidth));
    }

    /**
     * Dessine le disque (sans rotation : elle est portée par le CSS, ce qui
     * évite de redessiner des centaines de parts à chaque frame)
     */
    function drawDisc() {
      const size = wheelSize();
      const dpr = window.devicePixelRatio || 1;
      const canvas = el.disc;

      canvas.width = Math.round(size * dpr);
      canvas.height = Math.round(size * dpr);

      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);

      const center = size / 2;
      const radius = size / 2 - 2;
      const count = pool.length;

      if (count === 0) {
        ctx.beginPath();
        ctx.arc(center, center, radius, 0, Math.PI * 2);
        ctx.fillStyle = '#1b1530';
        ctx.fill();
        return;
      }

      const seg = (Math.PI * 2) / count;
      const labeled = count <= labeledMax;

      for (let i = 0; i < count; i++) {
        // La part 0 démarre sous le pointeur (en haut) et les suivantes
        // s'enchaînent dans le sens horaire.
        const start = -Math.PI / 2 + i * seg;
        const end = start + seg;
        const base = segmentColor(i, count);
        const dimmed = highlightIndex !== null && highlightIndex !== i;

        const gradient = ctx.createRadialGradient(center, center, radius * 0.15, center, center, radius);
        gradient.addColorStop(0, shade(base, 0.35));
        gradient.addColorStop(0.75, base);
        gradient.addColorStop(1, shade(base, -0.25));

        ctx.beginPath();
        ctx.moveTo(center, center);
        ctx.arc(center, center, radius, start, end);
        ctx.closePath();
        ctx.fillStyle = gradient;
        ctx.globalAlpha = dimmed ? 0.28 : 1;
        ctx.fill();
        ctx.globalAlpha = 1;

        // Séparateurs fins : au-delà de 200 parts ils mangeraient la couleur
        if (count > 1 && count <= 200) {
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
          ctx.lineWidth = count > 60 ? 0.6 : 1.4;
          ctx.stroke();
        }

        if (labeled) drawLabel(ctx, pool[i].name, center, radius, start + seg / 2, seg, dimmed);
      }

      // Voile qui donne du relief au disque
      const sheen = ctx.createRadialGradient(center, center * 0.7, 0, center, center, radius);
      sheen.addColorStop(0, 'rgba(255, 255, 255, 0.16)');
      sheen.addColorStop(0.6, 'rgba(255, 255, 255, 0)');
      sheen.addColorStop(1, 'rgba(0, 0, 0, 0.25)');
      ctx.beginPath();
      ctx.arc(center, center, radius, 0, Math.PI * 2);
      ctx.fillStyle = sheen;
      ctx.fill();

      if (highlightIndex !== null) {
        const start = -Math.PI / 2 + highlightIndex * seg;
        ctx.beginPath();
        ctx.moveTo(center, center);
        ctx.arc(center, center, radius - 2, start, start + seg);
        ctx.closePath();
        ctx.strokeStyle = '#fff6d5';
        ctx.lineWidth = 4;
        ctx.shadowColor = '#ffd700';
        ctx.shadowBlur = 18;
        ctx.stroke();
        ctx.shadowBlur = 0;
      }
    }

    /** Pseudo écrit le long du rayon, calé contre le bord */
    function drawLabel(ctx, name, center, radius, mid, seg, dimmed) {
      const maxWidth = radius * 0.64;
      // La taille suit la place disponible : épaisseur de la part et rayon
      const fontSize = Math.max(10, Math.min(radius * 0.085, radius * seg * 0.42));

      ctx.save();
      ctx.translate(center, center);
      ctx.rotate(mid);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.font = `800 ${fontSize}px Outfit, system-ui, sans-serif`;
      ctx.fillStyle = dimmed ? 'rgba(255, 255, 255, 0.45)' : '#ffffff';
      ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
      ctx.shadowBlur = 4;

      let text = name;
      if (ctx.measureText(text).width > maxWidth) {
        while (text.length > 1 && ctx.measureText(text + '…').width > maxWidth) text = text.slice(0, -1);
        text += '…';
      }
      ctx.fillText(text, radius - radius * 0.08, 0);
      ctx.restore();
    }

    /** Éclaircit (amount > 0) ou assombrit (< 0) une couleur hexadécimale */
    function shade(hex, amount) {
      const num = parseInt(hex.slice(1), 16);
      const channels = [(num >> 16) & 255, (num >> 8) & 255, num & 255].map(c => {
        const target = amount > 0 ? 255 : 0;
        return Math.round(c + (target - c) * Math.abs(amount));
      });
      return `rgb(${channels.join(',')})`;
    }

    function setAngle(value) {
      angle = value;
      el.disc.style.transform = `rotate(${angle}deg)`;
    }

    /** Index de la part sous le pointeur pour une rotation donnée */
    function indexAtPointer(rotation) {
      if (pool.length === 0) return -1;
      const seg = 360 / pool.length;
      const local = ((-rotation % 360) + 360) % 360;
      return Math.min(pool.length - 1, Math.floor(local / seg));
    }

    function flickPointer() {
      el.pointer.animate([
        { transform: 'translateX(-50%) rotate(0deg)' },
        { transform: 'translateX(-50%) rotate(-16deg)', offset: 0.35 },
        { transform: 'translateX(-50%) rotate(0deg)' }
      ], { duration: 140, easing: 'ease-out' });
    }

    // Rotation lente au repos : la roue vit, sans jamais tourner pour de vrai
    function startIdle() {
      if (idleFrame || busy) return;
      lastIdleTime = null;

      const loop = (time) => {
        if (lastIdleTime !== null) setAngle(angle + (time - lastIdleTime) * 0.006);
        lastIdleTime = time;
        if (el.nameplate.classList.contains('active')) updateNameplate(indexAtPointer(angle));
        idleFrame = requestAnimationFrame(loop);
      };
      idleFrame = requestAnimationFrame(loop);
    }

    function stopIdle() {
      if (idleFrame) cancelAnimationFrame(idleFrame);
      idleFrame = null;
    }

    function updateNameplate(index) {
      const person = pool[index];
      el.nameplateText.textContent = person ? person.name : '';
    }

    // ============================================
    // MACHINE À SOUS : DESSIN
    // ============================================

    function slotRowHeight() {
      return el.slotWindow.clientHeight / SLOT_VISIBLE_ROWS;
    }

    const SLOT_CENTER_ROW = Math.floor(SLOT_VISIBLE_ROWS / 2);
    let slotIdleTimer = null;

    /** Décalage de la bande qui place la case `row` dans la ligne de gain */
    function slotOffsetFor(row) {
      return (SLOT_CENTER_ROW - row) * slotRowHeight();
    }

    function setStripOffset(y, transition) {
      el.slotStrip.style.transition = transition || 'none';
      el.slotStrip.style.transform = `translateY(${y}px)`;
    }

    /**
     * Remplit la bande de pseudos
     *
     * Au repos (loop), la liste est doublée pour boucler sans raccord visible
     * et la bande avance d'une case à la fois : un pseudo est toujours
     * pile dans la ligne de gain, jamais à cheval sur le cadre.
     *
     * @param {Array<{name: string}>} people
     * @param {boolean} loop
     */
    function fillStrip(people, loop) {
      stopSlotIdle();

      const rows = loop ? [...people, ...people] : people;
      el.slotStrip.innerHTML = rows
        .map(p => `<div class="ws-slot-row"><span>${escapeHtml(p.name)}</span></div>`)
        .join('');
      el.slotStrip.style.filter = '';

      // La bande démarre pleine : la case centrale est la 3e, pas la 1re
      setStripOffset(slotOffsetFor(SLOT_CENTER_ROW));

      if (loop && people.length > SLOT_VISIBLE_ROWS) startSlotIdle(people.length);
    }

    function startSlotIdle(count) {
      let row = SLOT_CENTER_ROW;

      slotIdleTimer = setInterval(() => {
        row++;
        setStripOffset(slotOffsetFor(row), 'transform 0.5s cubic-bezier(0.34, 1.4, 0.64, 1)');

        // Arrivé au bout de la première moitié, on revient au début sans
        // animation : la seconde moitié en est une copie, rien ne saute à l'œil.
        if (row >= SLOT_CENTER_ROW + count) {
          setTimeout(() => {
            row = SLOT_CENTER_ROW;
            setStripOffset(slotOffsetFor(row));
          }, 560);
        }
      }, 1300);
    }

    function stopSlotIdle() {
      clearInterval(slotIdleTimer);
      slotIdleTimer = null;
    }

    // ============================================
    // RENDU DES ÉTATS
    // ============================================

    function renderWinners(winners, animateLast) {
      el.winnersList.innerHTML = winners.map((w, i) => `
        <div class="ws-winner-chip ${animateLast && i === winners.length - 1 ? 'fresh' : ''}">
          <span class="ws-winner-order">${w.order}</span>
          <span class="ws-winner-name">${escapeHtml(w.name)}</span>
        </div>
      `).join('');
      el.stage.classList.toggle('has-winners', winners.length > 0);
    }

    function renderHeader(s) {
      const outcome = s.prediction.winningOutcome;
      const done = s.winners.length >= s.winnersTarget;

      el.title.textContent = s.prediction.title;
      el.kicker.textContent = done ? 'Tirage terminé' : 'Tirage au sort';

      // Une roue personnalisée n'a qu'une issue fictive : rien à afficher
      const custom = !!s.prediction.custom;
      el.chipOutcome.hidden = !outcome || custom;
      if (outcome && !custom) {
        el.chipOutcome.innerHTML = `🏆 ${escapeHtml(outcome.title)}`;
        el.chipOutcome.style.setProperty('--chip-color', OUTCOME_COLORS[outcome.color] || '#9147ff');
      }

      el.chipPool.textContent = `👥 ${plural(s.poolSize, custom ? 'participant' : 'parieur')}`;
      el.chipPool.hidden = !outcome;
      el.chipProgress.textContent = `👑 ${Math.min(s.winners.length, s.winnersTarget)}/${s.winnersTarget}`;
    }

    /** Message affiché à la place de la roue quand il n'y a rien à tirer */
    function emptyMessage(s) {
      if (!s.prediction.winningOutcome) {
        return s.prediction.status === 'canceled'
          ? 'Prédiction annulée'
          : 'En attente du résultat de la prédiction…';
      }
      if (s.winners.length >= s.winnersTarget) return '';
      if (s.winners.length > 0) return 'Plus personne à tirer';
      return s.prediction.custom
        ? 'Aucun nom dans la roue'
        : 'Aucun parieur connu sur l\'issue gagnante';
    }

    /**
     * Applique un état public complet
     *
     * Pendant une rotation, l'état est mis de côté : il contient déjà le
     * gagnant et le dévoilerait avant l'arrêt de la roue.
     *
     * @param {Object} next - Réponse de /api/wheel/live ou message wheel_state
     * @returns {void}
     */
    function applyState(next) {
      if (busy) {
        pendingState = next;
        return;
      }

      state = next;

      if (!next || next.status !== 'staged') {
        el.stage.dataset.state = 'hidden';
        stopIdle();
        return;
      }

      el.stage.dataset.state = 'visible';
      el.reveal.classList.remove('active');
      renderHeader(next);
      renderWinners(next.winners, false);

      const message = emptyMessage(next);
      const showDraw = next.poolSize > 0 && !!next.prediction.winningOutcome;
      const finished = next.winners.length >= next.winnersTarget && next.winners.length > 0;

      el.empty.textContent = message;
      el.empty.classList.toggle('active', !showDraw && !!message);
      el.stage.classList.toggle('finished', finished);

      const mode = showDraw ? next.mode : null;
      el.wheel.classList.toggle('active', mode === 'wheel');
      el.slot.classList.toggle('active', mode === 'slot');
      el.nameplate.classList.toggle('active', mode === 'wheel' && next.pool.length > labeledMax);

      highlightIndex = null;
      el.rim.classList.remove('spinning', 'win');

      if (mode === 'wheel') {
        pool = next.pool;
        drawDisc();
        startIdle();
      } else {
        stopIdle();
      }

      if (mode === 'slot') fillStrip(next.pool, true);
      else stopSlotIdle();
    }

    // ============================================
    // TIRAGE
    // ============================================

    /**
     * Lance l'animation d'un tirage décidé par le serveur
     *
     * @param {Object} spin - Données « spin » renvoyées par l'API
     * @param {Object} [nextState] - État public d'après tirage, appliqué à la fin
     * @returns {Promise<void>} Résolue une fois le gagnant affiché et rangé
     */
    async function spin(spin, nextState) {
      if (busy) return;
      busy = true;
      pendingState = nextState || null;

      el.stage.dataset.state = 'visible';
      el.reveal.classList.remove('active');
      el.empty.classList.remove('active');
      el.stage.classList.add('spinning');
      el.chipProgress.textContent = `👑 ${spin.order}/${spin.target}`;
      const custom = !!(nextState || state)?.prediction?.custom;
      el.chipPool.textContent = `👥 ${plural(spin.poolSize, custom ? 'participant' : 'parieur')}`;

      try {
        if (spin.mode === 'wheel') await spinWheel(spin);
        else await spinSlot(spin);

        await revealWinner(spin);
      } finally {
        el.stage.classList.remove('spinning');
        busy = false;
        const next = pendingState;
        pendingState = null;
        if (next) {
          applyState(next);
          renderWinners(next.winners || [], true);
        }
      }
    }

    function spinWheel(spin) {
      stopIdle();
      el.slot.classList.remove('active');
      el.wheel.classList.add('active');
      el.nameplate.classList.toggle('active', spin.pool.length > labeledMax);

      // Le serveur envoie l'ordre exact des parts : on redessine si besoin
      pool = spin.pool;
      highlightIndex = null;
      drawDisc();

      const seg = 360 / pool.length;
      const startAngle = ((angle % 360) + 360) % 360;
      // Rotation qui amène le point (winnerIndex + offset) sous le pointeur
      const targetLocal = (spin.winnerIndex + spin.offset) * seg;
      const delta = (((-targetLocal - startAngle) % 360) + 360) % 360;
      const finalAngle = startAngle + spin.turns * 360 + delta;
      const windUpAngle = startAngle - Math.min(12, seg * 0.8);

      el.rim.classList.add('spinning');
      setAngle(startAngle);

      return new Promise(resolve => {
        const began = performance.now();
        const mainDuration = Math.max(1000, spin.durationMs - WIND_UP_MS);
        let lastIndex = indexAtPointer(startAngle);

        const frame = (now) => {
          const elapsed = now - began;

          if (elapsed < WIND_UP_MS) {
            // Petit recul avant le lancer, comme une main qui arme la roue
            const t = elapsed / WIND_UP_MS;
            setAngle(startAngle + (windUpAngle - startAngle) * Math.sin(t * Math.PI / 2));
          } else {
            const t = Math.min(1, (elapsed - WIND_UP_MS) / mainDuration);
            setAngle(windUpAngle + (finalAngle - windUpAngle) * easeOut(t));

            if (t >= 1) {
              setAngle(finalAngle);
              updateNameplate(spin.winnerIndex);
              resolve();
              return;
            }
          }

          const index = indexAtPointer(angle);
          if (index !== lastIndex) {
            lastIndex = index;
            playTick();
            flickPointer();
            if (el.nameplate.classList.contains('active')) updateNameplate(index);
          }

          requestAnimationFrame(frame);
        };

        requestAnimationFrame(frame);
      });
    }

    function spinSlot(spin) {
      stopIdle();
      el.wheel.classList.remove('active');
      el.nameplate.classList.remove('active');
      el.slot.classList.add('active');

      fillStrip(spin.reel, false);

      const rowHeight = slotRowHeight();
      // Bande pleine au départ, case gagnante dans la ligne de gain à l'arrivée
      const startY = slotOffsetFor(SLOT_CENTER_ROW);
      const endY = slotOffsetFor(spin.winnerIndex);

      return new Promise(resolve => {
        const began = performance.now();
        let lastRow = 0;
        let previousY = startY;

        const frame = (now) => {
          const t = Math.min(1, (now - began) / spin.durationMs);
          const y = startY + (endY - startY) * easeOut(t);

          // Flou de mouvement proportionnel à la vitesse
          const speed = Math.abs(y - previousY);
          previousY = y;
          el.slotStrip.style.transform = `translateY(${y}px)`;
          el.slotStrip.style.filter = speed > 4 ? `blur(${Math.min(3, speed / 12)}px)` : '';

          const row = Math.round((startY - y) / rowHeight);
          if (row !== lastRow) {
            lastRow = row;
            playTick();
          }

          if (t >= 1) {
            el.slotStrip.style.filter = '';
            el.slotStrip.children[spin.winnerIndex]?.classList.add('winner');
            resolve();
            return;
          }
          requestAnimationFrame(frame);
        };

        requestAnimationFrame(frame);
      });
    }

    function revealWinner(spin) {
      if (spin.mode === 'wheel') {
        highlightIndex = spin.winnerIndex;
        drawDisc();
        el.rim.classList.remove('spinning');
        el.rim.classList.add('win');
      }

      el.revealKicker.textContent = spin.target > 1
        ? `Gagnant ${spin.order} sur ${spin.target}`
        : 'Le gagnant est';
      el.revealName.textContent = spin.winner.name;
      el.reveal.classList.add('active');

      playFanfare();
      fireConfetti(0.5, 0.45, 160);
      setTimeout(() => fireConfetti(0.2, 0.55, 80), 250);
      setTimeout(() => fireConfetti(0.8, 0.55, 80), 450);

      return new Promise(resolve => setTimeout(resolve, spin.revealHoldMs || 3500));
    }

    // ============================================
    // REDIMENSIONNEMENT
    // ============================================

    let resizeTimer = null;
    new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (el.wheel.classList.contains('active')) drawDisc();
      }, 80);
    }).observe(el.wheel);

    // Les pseudos sont dessinés en Outfit : redessiner une fois la police prête
    if (document.fonts?.load) {
      document.fonts.load('800 20px Outfit').then(() => {
        if (el.wheel.classList.contains('active')) drawDisc();
      }).catch(() => {});
    }

    return {
      applyState,
      spin,
      isBusy: () => busy,
      getState: () => state,
      setSound(enabled) {
        soundEnabled = !!enabled;
      }
    };
  }
};
