/**
 * PickerClient — couche réseau des pages Number Picker
 *
 * Charge l'état d'une chaîne, garde un WebSocket ouvert sur la session en cours
 * et un second sur la chaîne (pour être prévenu de l'ouverture d'une session),
 * puis pousse le tout dans un PickerStage.
 *
 * Partagé par l'overlay OBS et la page live publique.
 */
const PickerClient = {
  /**
   * @param {Object} options
   * @param {string} options.twitchLogin - Chaîne à suivre
   * @param {Object} options.stage - Instance PickerStage
   * @param {Function} [options.onData] - Appelé à chaque chargement complet,
   *   avec la réponse brute de l'API (habillage propre à la page)
   * @param {number} [options.pollMs=20000] - Filet de sécurité si un message se perd
   * @returns {Object} { reload }
   */
  connect(options) {
    const { twitchLogin, stage } = options;
    const pollMs = options.pollMs ?? 20000;

    let ws = null;
    let channelWs = null;
    let sessionId = null;

    function wsUrl(topic) {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${protocol}//${window.location.host}/ws?topic=${encodeURIComponent(topic)}`;
    }

    function disconnectSession() {
      if (ws) {
        ws.onclose = null;
        ws.close();
        ws = null;
      }
    }

    function connectSession() {
      disconnectSession();
      if (!sessionId) return;

      const target = sessionId;
      ws = new WebSocket(wsUrl(`picker:${target}`));
      ws.onmessage = (raw) => {
        try {
          stage.handleMessage(JSON.parse(raw.data));
          if (options.onData) options.onData(null, stage.getState());
        } catch (err) {
          console.error('[Picker] Message illisible:', err);
        }
      };
      ws.onclose = () => {
        ws = null;
        if (sessionId === target) setTimeout(connectSession, 3000);
      };
    }

    // Socket permanent sur la chaîne : prévient de l'ouverture d'une session
    // même quand la page est au repos.
    function connectChannel() {
      channelWs = new WebSocket(wsUrl(`picker-channel:${twitchLogin}`));
      channelWs.onmessage = () => reload();
      channelWs.onclose = () => {
        channelWs = null;
        setTimeout(connectChannel, 5000);
      };
    }

    async function reload() {
      try {
        const response = await fetch(`/api/picker/live/${encodeURIComponent(twitchLogin)}`);
        const data = await response.json();

        if (options.onData) options.onData(data);

        if (data.status === 'no_streamer') {
          sessionId = null;
          disconnectSession();
          stage.renderIdle(`Chaîne « ${twitchLogin} » introuvable.`);
          return;
        }

        if (data.status === 'no_session') {
          sessionId = null;
          disconnectSession();
          stage.renderIdle(data.pickerEnabled
            ? 'Dès que le stream lance une prédiction, envoie ton numéro dans le chat !'
            : 'Le module n\'est pas encore activé sur cette chaîne.');
          return;
        }

        if (sessionId !== data.session.id) {
          sessionId = data.session.id;
          connectSession();
        }

        stage.applyState(data);
      } catch (err) {
        console.error('[Picker] Erreur de chargement:', err);
      }
    }

    stage.renderIdle();
    reload();
    connectChannel();
    setInterval(reload, pollMs);

    return { reload };
  }
};
