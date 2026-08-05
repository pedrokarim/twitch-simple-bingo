/**
 * PickerStage — moteur d'animation du Number Picker
 *
 * Partagé par l'overlay OBS (/picker/overlay/:login) et la page live publique
 * (/picker/live/:login) pour que le public voie exactement la même chose que
 * le stream : bulles qui poppent, doublons qui tremblent, séries, jalons,
 * révélation du gagnant et récap final.
 *
 * La page hôte fournit le markup (voir picker-overlay.css pour les classes) et
 * appelle applyState() / handleMessage() ; le moteur ne fait aucun appel réseau.
 *
 * Usage :
 *   const stage = PickerStage.create({ root: document.body });
 *   stage.applyState(stateVenantDeLAPI);
 *   stage.handleMessage(messageWebSocket);
 */
const PickerStage = {
  /**
   * @param {Object} options
   * @param {HTMLElement} [options.root=document.body] - Où sont injectées les bulles
   * @param {boolean} [options.ambient=true] - Bulles de décor en fond
   * @param {boolean} [options.confetti=true] - Confettis aux jalons et au récap
   * @param {number} [options.sidebarTop=168] - Position verticale du 1er slot
   * @param {number} [options.sidebarRow=40] - Hauteur d'une ligne de la liste
   * @returns {Object} instance du moteur
   */
  create(options = {}) {
    const root = options.root || document.body;
    const useAmbient = options.ambient !== false;
    const useConfetti = options.confetti !== false;
    const SIDEBAR_TOP = options.sidebarTop ?? 168;
    const SIDEBAR_ROW = options.sidebarRow ?? 40;

    const el = {
      ambient: root.querySelector('#ambient'),
      header: root.querySelector('#header'),
      headerKicker: root.querySelector('#header-kicker'),
      headerTitle: root.querySelector('#header-title'),
      chipCount: root.querySelector('#chip-count'),
      chipRange: root.querySelector('#chip-range'),
      progressFill: root.querySelector('#progress-fill'),
      streak: root.querySelector('#streak'),
      streakCount: root.querySelector('#streak-count'),
      sidebar: root.querySelector('#sidebar'),
      idle: root.querySelector('#idle'),
      idleSub: root.querySelector('#idle-sub'),
      lockedBanner: root.querySelector('#locked-banner'),
      winner: root.querySelector('#winner'),
      winnerNumber: root.querySelector('#winner-number'),
      winnerUser: root.querySelector('#winner-user'),
      recap: root.querySelector('#recap'),
      recapStats: root.querySelector('#recap-stats'),
      recapList: root.querySelector('#recap-list')
    };

    let state = null;
    let renderedNumbers = new Set();
    let lastMilestone = 0;
    let streakCount = 0;
    let streakTimer = null;
    const bubbleQueue = [];
    let isAnimating = false;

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

    function stageRect() {
      return root === document.body
        ? { width: window.innerWidth, height: window.innerHeight, left: 0, top: 0 }
        : root.getBoundingClientRect();
    }

    function fireConfetti(x, y, count) {
      if (!useConfetti || typeof confetti !== 'function') return;
      confetti({
        particleCount: count,
        spread: 70,
        origin: { x, y },
        zIndex: 9999,
        colors: ['#9147FF', '#00F593', '#FFD700', '#FF6B6B', '#4ECDC4', '#FFE66D']
      });
    }

    // ============================================
    // DÉCOR D'AMBIANCE
    // ============================================

    // Chiffres qui montent doucement en fond : de la vie sur l'écran d'attente
    // sans jamais masquer le contenu.
    function spawnAmbientBubble() {
      if (!el.ambient) return;

      const bubble = document.createElement('div');
      bubble.className = 'ambient-bubble';
      bubble.textContent = Math.floor(Math.random() * 99) + 1;

      const size = 24 + Math.random() * 40;
      bubble.style.left = Math.random() * 100 + '%';
      bubble.style.width = size + 'px';
      bubble.style.height = size + 'px';
      bubble.style.fontSize = (size * 0.4) + 'px';

      const duration = 9000 + Math.random() * 8000;
      bubble.style.animationDuration = duration + 'ms';

      el.ambient.appendChild(bubble);
      setTimeout(() => bubble.remove(), duration);
    }

    if (useAmbient && el.ambient) {
      setInterval(spawnAmbientBubble, 900);
      for (let i = 0; i < 5; i++) setTimeout(spawnAmbientBubble, i * 300);
    }

    // ============================================
    // FILE D'ANIMATION DES BULLES
    // ============================================

    // Les numéros arrivent parfois par rafales : on les anime un par un pour
    // que chaque viewer voie bien son pseudo passer à l'écran.
    function enqueueBubble(payload) {
      bubbleQueue.push(payload);
      processQueue();
    }

    function processQueue() {
      if (isAnimating || bubbleQueue.length === 0) return;
      isAnimating = true;

      const data = bubbleQueue.shift();
      // En cas de gros rush, on accélère pour ne pas prendre du retard
      const rush = bubbleQueue.length > 6;

      if (data.type === 'reserved') {
        animateReserved(data.number, data.user, rush);
      } else {
        animateRejected(data.number, data.user, data.owner, rush);
      }
    }

    function finishAnimation() {
      isAnimating = false;
      processQueue();
    }

    function randomStagePosition() {
      const rect = stageRect();
      const marginX = Math.min(280, rect.width * 0.25);
      const marginY = Math.min(140, rect.height * 0.2);
      return {
        x: marginX + Math.random() * Math.max(80, rect.width - marginX * 2),
        y: marginY + Math.random() * Math.max(80, rect.height - marginY * 2)
      };
    }

    function createBubble(number, user, rejected, extra) {
      const bubble = document.createElement('div');
      bubble.className = 'bubble' + (rejected ? ' rejected' : '');
      bubble.innerHTML = `
        <span class="bubble-num">${escapeHtml(number)}</span>
        <span class="bubble-user">@${escapeHtml(user)}</span>
        ${extra ? `<span class="bubble-status">${escapeHtml(extra)}</span>` : ''}
      `;

      const pos = randomStagePosition();
      bubble.style.left = (pos.x - 80) + 'px';
      bubble.style.top = (pos.y - 80) + 'px';

      root.appendChild(bubble);
      return bubble;
    }

    /**
     * Numéro accepté : pop, temps de lecture, puis vol vers la liste de gauche.
     */
    function animateReserved(number, user, rush) {
      const bubble = createBubble(number, user, false);
      const speed = rush ? 0.55 : 1;

      burstSparkles(bubble);

      const popIn = bubble.animate([
        { transform: 'scale(0) rotate(-15deg)', opacity: 0 },
        { transform: 'scale(1.18) rotate(3deg)', opacity: 1, offset: 0.6 },
        { transform: 'scale(1) rotate(0deg)', opacity: 1 }
      ], { duration: 450 * speed, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)', fill: 'forwards' });

      popIn.onfinish = () => {
        setTimeout(() => {
          const target = getNextSidebarSlot();

          const flyAway = bubble.animate([
            {
              left: bubble.style.left, top: bubble.style.top,
              width: '160px', height: '160px', opacity: 1
            },
            {
              left: target.x + 'px', top: target.y + 'px',
              width: '54px', height: '54px', opacity: 0.35
            }
          ], { duration: 500 * speed, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' });

          flyAway.onfinish = () => {
            bubble.remove();
            addToSidebar(number, user);
            finishAnimation();
          };
        }, 600 * speed);
      };
    }

    /**
     * Numéro déjà pris : la bulle rougit, tremble, puis se dégonfle.
     */
    function animateRejected(number, user, owner, rush) {
      const bubble = createBubble(number, user, true, 'Déjà pris !');
      const speed = rush ? 0.6 : 1;

      if (owner) {
        const hint = document.createElement('span');
        hint.className = 'bubble-owner';
        hint.textContent = '@' + owner;
        bubble.appendChild(hint);
      }

      const popIn = bubble.animate([
        { transform: 'scale(0) rotate(10deg)', opacity: 0 },
        { transform: 'scale(1.2) rotate(-2deg)', opacity: 1, offset: 0.5 },
        { transform: 'scale(1) rotate(0deg)', opacity: 1 }
      ], { duration: 400 * speed, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)', fill: 'forwards' });

      popIn.onfinish = () => {
        const shake = bubble.animate([
          { transform: 'scale(1) rotate(0deg)' },
          { transform: 'scale(1.05) rotate(-5deg)' },
          { transform: 'scale(1.05) rotate(5deg)' },
          { transform: 'scale(1.05) rotate(-5deg)' },
          { transform: 'scale(1.05) rotate(5deg)' },
          { transform: 'scale(1.05) rotate(-2deg)' },
          { transform: 'scale(1) rotate(0deg)' }
        ], { duration: 500 * speed, easing: 'ease-in-out', fill: 'forwards' });

        shake.onfinish = () => {
          setTimeout(() => {
            const fadeOut = bubble.animate([
              { transform: 'scale(1)', opacity: 1 },
              { transform: 'scale(0.3)', opacity: 0 }
            ], { duration: 400 * speed, easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'forwards' });

            fadeOut.onfinish = () => {
              bubble.remove();
              finishAnimation();
            };
          }, 400 * speed);
        };
      };
    }

    /** Étincelles projetées autour d'une bulle qui vient d'apparaître */
    function burstSparkles(bubble) {
      const origin = {
        x: parseFloat(bubble.style.left) + 80,
        y: parseFloat(bubble.style.top) + 80
      };

      for (let i = 0; i < 8; i++) {
        const spark = document.createElement('div');
        spark.className = 'sparkle';
        spark.style.left = origin.x + 'px';
        spark.style.top = origin.y + 'px';
        root.appendChild(spark);

        const angle = (Math.PI * 2 * i) / 8 + Math.random() * 0.4;
        const distance = 70 + Math.random() * 50;

        const anim = spark.animate([
          { transform: 'translate(-50%, -50%) scale(1)', opacity: 1 },
          {
            transform: `translate(calc(-50% + ${Math.cos(angle) * distance}px), calc(-50% + ${Math.sin(angle) * distance}px)) scale(0)`,
            opacity: 0
          }
        ], { duration: 600, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)', fill: 'forwards' });

        anim.onfinish = () => spark.remove();
      }
    }

    // ============================================
    // LISTE LATÉRALE
    // ============================================

    function maxSidebarRows() {
      return Math.max(1, Math.floor((stageRect().height - SIDEBAR_TOP - 40) / SIDEBAR_ROW));
    }

    function getNextSidebarSlot() {
      const rows = el.sidebar ? el.sidebar.children.length : 0;
      return {
        x: 20,
        y: SIDEBAR_TOP + Math.min(rows, maxSidebarRows() - 1) * SIDEBAR_ROW
      };
    }

    function addToSidebar(number, user) {
      if (!el.sidebar || renderedNumbers.has(number)) return;
      renderedNumbers.add(number);

      const row = document.createElement('div');
      row.className = 'settled';
      row.innerHTML = `
        <span class="settled-num">${escapeHtml(number)}</span>
        <span class="settled-user">@${escapeHtml(user)}</span>
      `;
      el.sidebar.appendChild(row);

      while (el.sidebar.children.length > maxSidebarRows() && el.sidebar.firstChild) {
        el.sidebar.firstChild.remove();
      }
    }

    function rebuildSidebar(numbers) {
      if (!el.sidebar) return;

      el.sidebar.innerHTML = '';
      renderedNumbers = new Set();

      // Garder les derniers arrivés, les plus pertinents à l'écran
      const visible = [...numbers].sort((a, b) => a.at - b.at).slice(-maxSidebarRows());
      for (const n of visible) addToSidebar(n.number, n.user);

      // Les numéros hors écran restent connus pour ne pas être ré-animés
      for (const n of numbers) renderedNumbers.add(n.number);
    }

    // ============================================
    // SÉRIE ET JALONS
    // ============================================

    // Trois numéros en moins de 4 s : compteur de série
    function bumpStreak() {
      streakCount++;
      clearTimeout(streakTimer);

      if (streakCount >= 3 && el.streak) {
        if (el.streakCount) el.streakCount.textContent = streakCount;
        el.streak.classList.add('active');
        el.streak.animate([
          { transform: 'scale(1.25)' },
          { transform: 'scale(1)' }
        ], { duration: 300, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)' });
      }

      streakTimer = setTimeout(() => {
        streakCount = 0;
        el.streak?.classList.remove('active');
      }, 4000);
    }

    const MILESTONES = [10, 25, 50, 100];

    function checkMilestone(total) {
      const reached = MILESTONES.filter(m => m <= total).pop();
      if (!reached || reached <= lastMilestone) return;

      lastMilestone = reached;
      showToast(`🎉 ${reached} numéros !`);
      fireConfetti(0.5, 0.35, 60);
    }

    function showToast(text) {
      const toast = document.createElement('div');
      toast.className = 'milestone-toast';
      toast.textContent = text;
      root.appendChild(toast);

      const anim = toast.animate([
        { transform: 'translate(-50%, 30px) scale(0.8)', opacity: 0 },
        { transform: 'translate(-50%, 0) scale(1)', opacity: 1, offset: 0.15 },
        { transform: 'translate(-50%, 0) scale(1)', opacity: 1, offset: 0.8 },
        { transform: 'translate(-50%, -30px) scale(0.9)', opacity: 0 }
      ], { duration: 2600, easing: 'ease-out', fill: 'forwards' });

      anim.onfinish = () => toast.remove();
    }

    // ============================================
    // RENDU DES ÉTATS
    // ============================================

    function setMode(mode) {
      root.dataset.mode = mode;
      const collecting = mode === 'collecting' || mode === 'locked';

      el.idle?.classList.toggle('active', mode === 'idle');
      el.header?.classList.toggle('active', collecting);
      el.sidebar?.classList.toggle('active', collecting);
      el.lockedBanner?.classList.toggle('active', mode === 'locked');
      el.recap?.classList.toggle('active', mode === 'ended');
    }

    function renderIdle(message) {
      state = null;
      setMode('idle');
      if (message && el.idleSub) el.idleSub.textContent = message;
      if (el.sidebar) el.sidebar.innerHTML = '';
      el.winner?.classList.remove('active');
      renderedNumbers = new Set();
      bubbleQueue.length = 0;
      isAnimating = false;
      lastMilestone = 0;
    }

    /** Bandeau (titre, compteur, jauge) sans toucher aux bulles en vol */
    function renderHeader() {
      if (!state) return;
      const s = state.session;

      if (el.headerTitle) el.headerTitle.textContent = s.predictionTitle || s.name;
      if (el.headerKicker) {
        el.headerKicker.textContent = s.status === 'locked' ? 'Collecte fermée' : 'Choisis ton numéro !';
      }

      const total = state.stats.total;
      if (el.chipCount) el.chipCount.textContent = `${total} numéro${total > 1 ? 's' : ''}`;
      if (el.chipRange) el.chipRange.textContent = `${s.minNumber}–${s.maxNumber}`;
      if (el.progressFill) el.progressFill.style.width = Math.min(100, state.stats.fillPercent) + '%';
    }

    /**
     * Révélation du gagnant : roulette sur les numéros réservés, puis arrêt sur
     * le bon. Précède l'affichage du récap.
     *
     * @param {Object} winner - { number, user }
     * @param {Function} done - Appelé à la fin de la séquence
     */
    function revealWinner(winner, done) {
      if (!el.winner) return done();

      setMode('winner');
      el.winner.classList.add('active');
      el.recap?.classList.remove('active');

      const pool = state.numbers.length > 1 ? state.numbers : [{ number: winner.number, user: winner.user }];
      let ticks = 0;
      const totalTicks = 22;

      // Roulette qui ralentit progressivement avant de s'arrêter sur le gagnant
      function tick() {
        const pick = pool[Math.floor(Math.random() * pool.length)];
        if (el.winnerNumber) el.winnerNumber.textContent = pick.number;
        if (el.winnerUser) el.winnerUser.textContent = '@' + pick.user;
        ticks++;

        if (ticks < totalTicks) {
          const delay = 45 + Math.pow(ticks / totalTicks, 3) * 260;
          setTimeout(tick, delay);
          return;
        }

        if (el.winnerNumber) el.winnerNumber.textContent = winner.number;
        if (el.winnerUser) el.winnerUser.textContent = '@' + winner.user;

        el.winner.classList.add('locked-in');
        el.winner.animate([
          { transform: 'translate(-50%, -50%) scale(1)' },
          { transform: 'translate(-50%, -50%) scale(1.15)', offset: 0.4 },
          { transform: 'translate(-50%, -50%) scale(1)' }
        ], { duration: 700, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)' });

        fireConfetti(0.5, 0.4, 160);
        setTimeout(() => fireConfetti(0.15, 0.45, 80), 250);
        setTimeout(() => fireConfetti(0.85, 0.45, 80), 450);

        setTimeout(done, 4200);
      }

      tick();
    }

    function renderRecap() {
      setMode('ended');
      el.winner?.classList.remove('active', 'locked-in');

      const entries = [...state.numbers].sort((a, b) => a.number - b.number);
      const winner = state.winner;

      if (el.recapStats) {
        el.recapStats.innerHTML = `
          <div class="recap-stat"><span class="recap-stat-value">${state.stats.total}</span><span class="recap-stat-label">numéros</span></div>
          <div class="recap-stat"><span class="recap-stat-value">${state.stats.participants}</span><span class="recap-stat-label">participants</span></div>
        `;
      }

      if (!el.recapList) return;
      el.recapList.innerHTML = '';

      if (winner) {
        const banner = document.createElement('div');
        banner.className = 'recap-winner';
        banner.innerHTML = `
          <span class="recap-winner-crown">👑</span>
          <span class="recap-winner-num">${escapeHtml(winner.number)}</span>
          <span class="recap-winner-user">${escapeHtml(winner.user)}</span>
        `;
        el.recapList.appendChild(banner);
      }

      if (entries.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'recap-empty';
        empty.textContent = 'Aucun numéro réservé cette fois-ci 😶';
        el.recapList.appendChild(empty);
        return;
      }

      entries.forEach((entry, index) => {
        const row = document.createElement('div');
        row.className = 'recap-entry' + (winner && entry.number === winner.number ? ' is-winner' : '');
        row.innerHTML = `
          <span class="recap-num">${escapeHtml(entry.number)}</span>
          <span class="recap-user">${escapeHtml(entry.user)}</span>
        `;
        // Apparition en cascade : la liste se dévoile ligne par ligne
        row.style.animationDelay = Math.min(index * 45, 1400) + 'ms';
        el.recapList.appendChild(row);
      });

      if (!winner) {
        fireConfetti(0.5, 0.4, 120);
        setTimeout(() => fireConfetti(0.2, 0.5, 60), 300);
        setTimeout(() => fireConfetti(0.8, 0.5, 60), 500);
      }
    }

    /**
     * Applique un état complet reçu du serveur
     *
     * @param {Object} next - État renvoyé par l'API
     * @param {Object} [options]
     * @param {boolean} [options.resync=true] - Repeindre la liste d'un coup
     *   (chargement, reconnexion) au lieu de laisser les animations la remplir
     */
    function applyState(next, options = {}) {
      const previousStatus = state?.session?.status;
      const previousSessionId = state?.session?.id;
      const previousWinner = state?.winner?.number;
      state = next;

      const status = state.session.status;

      if (previousSessionId !== state.session.id) {
        if (el.sidebar) el.sidebar.innerHTML = '';
        renderedNumbers = new Set();
        bubbleQueue.length = 0;
        isAnimating = false;
        lastMilestone = 0;
        el.winner?.classList.remove('active', 'locked-in');
      }

      if (status === 'ended') {
        const justEnded = previousStatus && previousStatus !== 'ended';
        const winnerIsNew = state.winner && state.winner.number !== previousWinner;

        // Roulette seulement au moment de la clôture, pas à chaque rechargement
        if (state.winner && (justEnded || winnerIsNew)) {
          revealWinner(state.winner, renderRecap);
        } else {
          renderRecap();
        }
        return;
      }

      setMode(status === 'locked' ? 'locked' : 'collecting');
      renderHeader();

      if (options.resync !== false) rebuildSidebar(state.numbers);

      if (previousStatus === 'collecting' && status === 'locked' && el.lockedBanner) {
        el.lockedBanner.animate([
          { transform: 'translate(-50%, -50%) scale(0.7)', opacity: 0 },
          { transform: 'translate(-50%, -50%) scale(1.05)', opacity: 1, offset: 0.6 },
          { transform: 'translate(-50%, -50%) scale(1)', opacity: 1 }
        ], { duration: 600, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)', fill: 'forwards' });
      }
    }

    /**
     * Traite un message temps réel du WebSocket
     *
     * @param {Object} message - { type, data }
     * @returns {void}
     */
    function handleMessage(message) {
      if (!message?.data) return;

      if (message.type === 'picker_number') {
        const { event, state: nextState } = message.data;

        // L'état sert au bandeau ; la liste est alimentée par l'animation
        applyState(nextState, { resync: false });

        if (event.type === 'reserved') {
          bumpStreak();
          checkMilestone(nextState.stats.total);
        }

        enqueueBubble(event);
        return;
      }

      applyState(message.data);
    }

    return {
      applyState,
      handleMessage,
      renderIdle,
      getState: () => state,
      escapeHtml
    };
  }
};
