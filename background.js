(() => {
  'use strict';

  const REQUEST_TIMEOUT_MS = 6000;
  const TG_OFFSET_KEY = 'fbgmm_tg_offset';
  const CLIENT = 'manager';

  async function fetchJson(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, { ...options, signal: controller.signal });
      const data = await resp.json().catch(() => ({}));
      return { ok: resp.ok, status: resp.status, data };
    } catch (err) {
      return { ok: false, status: 0, data: {}, error: err && err.name === 'AbortError' ? 'timeout' : 'offline' };
    } finally {
      clearTimeout(timer);
    }
  }

  function postBridgeJson(port, secret, path, body) {
    const safePort = Math.min(65535, Math.max(1, parseInt(port, 10) || 8787));
    const headers = { 'Content-Type': 'application/json' };
    if (secret && String(secret).trim()) {
      headers['X-Bridge-Token'] = String(secret).trim();
    }
    return fetchJson(`http://127.0.0.1:${safePort}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body || {})
    }, 4000);
  }

  function cleanToken(raw) {
    return String(raw || '').trim();
  }

  function isValidTokenFormat(token) {
    return /^\d+:[A-Za-z0-9_-]{20,}$/.test(token);
  }

  function tgApi(token, method, payload = null, timeoutMs = 8000) {
    const url = `https://api.telegram.org/bot${token}/${method}`;
    const opts = payload
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }
      : { method: 'GET' };
    return fetchJson(url, opts, timeoutMs);
  }

  function buildMenuMarkup() {
    return {
      inline_keyboard: [
        [
          { text: '📊 Status', callback_data: '/status' },
          { text: '🧪 Test 1', callback_data: '/test' }
        ],
        [
          { text: '▶️ Run 20', callback_data: '/run 20' },
          { text: '▶️ Run 50', callback_data: '/run 50' }
        ],
        [
          { text: '🚫 Mode: Ban', callback_data: '/mode ban' },
          { text: '🧹 Mode: Remove', callback_data: '/mode remove' },
          { text: '⚡ Mode: GQL', callback_data: '/mode graphql' }
        ],
        [
          { text: '⏸ Pause', callback_data: '/pause' },
          { text: '▶️ Resume', callback_data: '/resume' },
          { text: '⏹ Stop', callback_data: '/stop' }
        ],
        [
          { text: '🔄 Reload', callback_data: '/reload' }
        ]
      ]
    };
  }

  function formatStatusText(st) {
    if (!st) return 'FB Group Member Manager: Waiting for status...';
    const runState = st.paused ? 'Paused' : (st.running ? 'Running' : 'Idle');
    const onMembers = st.onMembersPage ? 'Yes' : 'No';
    const gql = st.graphqlReady ? `Ready (${st.graphqlMutation || 'ok'})` : 'Not captured';
    return (
      `FB Group Member Manager — 🟢 Online\n` +
      `• Group: ${st.groupSlug || '—'}\n` +
      `• State: ${runState} (${st.statusText || 'Unknown'}) | List page: ${onMembers}\n` +
      `• FB: ${st.fbCountText || '—'} | Rows: ${st.visibleRows || 0}\n` +
      `• Done: ${st.processedCount || 0} | Skipped: ${st.skippedCount || 0} | Batch: ${st.batchDone || 0}/${st.effectiveLimit || 0}\n` +
      `• Mode: ${st.mode || 'row_ban'} | Refresh/${st.refreshEvery || 0} | GQL: ${gql}\n` +
      `• Delay: ${st.minDelaySec || 3}-${st.maxDelaySec || 6}s`
    );
  }

  function sendTgMessage(token, chatId, text, withMenu = false) {
    if (!token || !chatId) return Promise.resolve({ ok: false });
    const payload = {
      chat_id: String(chatId),
      text: String(text || ''),
      disable_web_page_preview: true
    };
    if (withMenu) payload.reply_markup = buildMenuMarkup();
    return tgApi(token, 'sendMessage', payload, 8000);
  }

  function storageGetOffset() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get({ [TG_OFFSET_KEY]: 0 }, (items) => resolve(Number(items[TG_OFFSET_KEY]) || 0));
      } catch {
        resolve(0);
      }
    });
  }

  function storageSetOffset(offset) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set({ [TG_OFFSET_KEY]: offset }, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  async function handleTgCommandText(token, chatId, rawText, statusSnapshot, commandsOut) {
    const text = String(rawText || '').trim();
    if (!text) return;
    const parts = text.split(/\s+/);
    const cmd = parts[0].split('@')[0].toLowerCase();

    if (cmd === '/myid') {
      await sendTgMessage(token, chatId, `Your Chat ID: ${chatId}`);
      return;
    }

    if (cmd === '/menu' || cmd === '/help' || cmd === '/start') {
      await sendTgMessage(
        token,
        chatId,
        `FB Group Member Manager — Remote Control\n\n` +
        `/status — Live status & counts\n` +
        `/test — Test 1 member in current mode\n` +
        `/run [N] — Start batch (aliases: /ban, /clean)\n` +
        `/mode <ban|remove|hovercard|graphql>\n` +
        `/setrefresh <N> — Hard refresh every N (0 = off)\n` +
        `/setdelay <min> <max> — Delay seconds\n` +
        `/pause, /resume, /stop, /reload\n` +
        `/myid — Show your chat ID`,
        true
      );
      return;
    }

    if (cmd === '/status') {
      await sendTgMessage(token, chatId, formatStatusText(statusSnapshot), true);
      return;
    }

    if (cmd === '/run' || cmd === '/ban' || cmd === '/clean' || cmd === '/remove') {
      let modeOverride = null;
      if (cmd === '/ban') modeOverride = 'row_ban';
      else if (cmd === '/clean' || cmd === '/remove') modeOverride = 'hovercard_remove';

      let limit = null;
      if (parts.length >= 2) {
        const val = parseInt(parts[1], 10);
        if (Number.isNaN(val)) {
          await sendTgMessage(token, chatId, `Usage: ${cmd} <number> (example: ${cmd} 20)`);
          return;
        }
        limit = Math.max(1, Math.min(500, val));
      }
      if (modeOverride && (!statusSnapshot || statusSnapshot.mode !== 'graphql_direct')) {
        commandsOut.push({ type: 'SET_MODE', mode: modeOverride });
      }
      commandsOut.push({ type: 'START_BATCH', limit });
      await sendTgMessage(token, chatId, `Starting batch (${limit !== null ? limit : 'saved limit'}).`);
      return;
    }

    if (cmd === '/test' || cmd === '/bantest' || cmd === '/cleantest') {
      commandsOut.push({ type: 'TEST_ONE' });
      await sendTgMessage(token, chatId, 'Queued: Test 1 Member.');
      return;
    }

    if (cmd === '/mode' || cmd === '/banmode' || cmd === '/cleanmode') {
      const modeMap = {
        ban: 'row_ban',
        row_ban: 'row_ban',
        remove: 'row_remove',
        row_remove: 'row_remove',
        hovercard: 'hovercard_remove',
        hovercard_remove: 'hovercard_remove',
        graphql: 'graphql_direct',
        graphql_direct: 'graphql_direct',
        gql: 'graphql_direct'
      };
      if (parts.length !== 2 || !modeMap[parts[1].toLowerCase()]) {
        await sendTgMessage(token, chatId, 'Usage: /mode <ban|remove|hovercard|graphql>');
        return;
      }
      const mapped = modeMap[parts[1].toLowerCase()];
      commandsOut.push({ type: 'SET_MODE', mode: mapped });
      await sendTgMessage(token, chatId, `Mode set: ${mapped}`);
      return;
    }

    if (cmd === '/pause') {
      commandsOut.push({ type: 'PAUSE' });
      return;
    }

    if (cmd === '/resume') {
      commandsOut.push({ type: 'RESUME' });
      return;
    }

    if (cmd === '/stop') {
      commandsOut.push({ type: 'STOP' });
      return;
    }

    if (cmd === '/reload') {
      commandsOut.push({ type: 'RELOAD' });
      return;
    }

    if (cmd === '/setdelay') {
      if (parts.length !== 3) {
        await sendTgMessage(token, chatId, 'Usage: /setdelay <min> <max> (example: /setdelay 8 15)');
        return;
      }
      const minD = parseInt(parts[1], 10);
      const maxD = parseInt(parts[2], 10);
      if (Number.isNaN(minD) || Number.isNaN(maxD) || minD < 1 || maxD < minD || maxD > 180) {
        await sendTgMessage(token, chatId, 'Invalid range. Use: 1 <= min <= max <= 180.');
        return;
      }
      commandsOut.push({ type: 'SET_DELAY', min: minD, max: maxD });
      return;
    }

    if (cmd === '/setrefresh') {
      if (parts.length !== 2) {
        await sendTgMessage(token, chatId, 'Usage: /setrefresh <N> (0 = off, 1-100)');
        return;
      }
      const val = parseInt(parts[1], 10);
      if (Number.isNaN(val) || val < 0 || val > 100) {
        await sendTgMessage(token, chatId, 'Invalid value. Use 0 to 100.');
        return;
      }
      commandsOut.push({ type: 'SET_REFRESH', value: val });
      return;
    }

    await sendTgMessage(token, chatId, 'Unknown command. Send /menu for options.');
  }

  async function directTgPoll(botToken, chatId, statusSnapshot) {
    const token = cleanToken(botToken);
    const allowedId = String(chatId || '').trim();
    if (!isValidTokenFormat(token) || !allowedId) {
      return { ok: false, error: 'config' };
    }

    const offset = await storageGetOffset();
    const res = await tgApi(token, 'getUpdates', { offset, timeout: 0, limit: 20 }, 8000);
    if (!res.ok || !res.data || !res.data.ok) {
      if (res.status === 409) {
        return {
          ok: false,
          error: 'conflict',
          detail: 'Another poller is using this bot token. Stop any other poller or use a fresh bot token.'
        };
      }
      if (res.status === 401) {
        return { ok: false, error: 'auth', detail: 'Invalid Telegram bot token.' };
      }
      return { ok: false, error: res.error || 'offline', detail: (res.data && res.data.description) || '' };
    }

    const updates = Array.isArray(res.data.result) ? res.data.result : [];
    let nextOffset = offset;
    const commandsOut = [];

    for (const upd of updates) {
      const uid = Number(upd.update_id);
      if (!Number.isNaN(uid) && uid + 1 > nextOffset) {
        nextOffset = uid + 1;
      }

      let msgChatId = null;
      let text = '';
      if (upd.message && upd.message.chat) {
        msgChatId = upd.message.chat.id;
        text = upd.message.text || '';
      } else if (upd.callback_query) {
        if (upd.callback_query.id) {
          tgApi(token, 'answerCallbackQuery', { callback_query_id: upd.callback_query.id }, 5000);
        }
        if (upd.callback_query.message && upd.callback_query.message.chat) {
          msgChatId = upd.callback_query.message.chat.id;
          text = upd.callback_query.data || '';
        }
      }

      if (msgChatId === null || !text) continue;
      if (String(msgChatId) !== allowedId) continue;

      await handleTgCommandText(token, allowedId, text, statusSnapshot, commandsOut);
    }

    if (nextOffset !== offset) {
      await storageSetOffset(nextOffset);
    }

    return { ok: true, commands: commandsOut };
  }

  async function detectChatId(botToken) {
    const token = cleanToken(botToken);
    if (!isValidTokenFormat(token)) {
      return { ok: false, error: 'Invalid token format. Paste the full token from @BotFather.' };
    }
    const me = await tgApi(token, 'getMe', null, 8000);
    if (!me.ok || !me.data || !me.data.ok) {
      return { ok: false, error: (me.data && me.data.description) || 'Bot token rejected by Telegram.' };
    }
    const botUsername = (me.data.result && me.data.result.username) || '';
    const upd = await tgApi(token, 'getUpdates', { timeout: 0, limit: 25 }, 8000);
    if (!upd.ok || !upd.data || !upd.data.ok) {
      if (upd.status === 409) {
        return { ok: false, error: 'HTTP 409 Conflict: stop any other poller or use a fresh bot token.' };
      }
      return { ok: false, error: (upd.data && upd.data.description) || 'Could not read bot updates.' };
    }

    const list = Array.isArray(upd.data.result) ? upd.data.result : [];
    for (let i = list.length - 1; i >= 0; i--) {
      const u = list[i];
      const chat = (u.message && u.message.chat) || (u.callback_query && u.callback_query.message && u.callback_query.message.chat);
      if (chat && chat.id !== undefined) {
        return {
          ok: true,
          chatId: String(chat.id),
          username: chat.username || '',
          firstName: chat.first_name || '',
          botUsername
        };
      }
    }
    return {
      ok: false,
      botUsername,
      error: botUsername
        ? `No messages found yet. Open @${botUsername} in Telegram, send /start, then click Detect ID again.`
        : 'No messages found yet. Send /start to your bot in Telegram, then click Detect ID again.'
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'BRIDGE_POLL') {
      postBridgeJson(msg.port, msg.secret, '/poll', {
        client: msg.client || CLIENT,
        status: msg.status || {}
      })
        .then((res) => {
          if (!res.ok) {
            sendResponse({ ok: false, error: res.error || `HTTP ${res.status}`, status: res.status || 0 });
            return;
          }
          sendResponse({
            ok: true,
            commands: Array.isArray(res.data && res.data.commands) ? res.data.commands : []
          });
        })
        .catch(() => sendResponse({ ok: false, error: 'offline' }));
      return true;
    }

    if (msg.type === 'BRIDGE_NOTIFY') {
      postBridgeJson(msg.port, msg.secret, '/notify', {
        client: msg.client || CLIENT,
        message: String(msg.message || ''),
        level: String(msg.level || 'info')
      })
        .then((res) => sendResponse({ ok: Boolean(res.ok), sent: Boolean(res.data && res.data.sent) }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    if (msg.type === 'TG_DETECT_CHAT_ID') {
      detectChatId(msg.botToken)
        .then((res) => sendResponse(res))
        .catch(() => sendResponse({ ok: false, error: 'Network error talking to Telegram.' }));
      return true;
    }

    if (msg.type === 'TG_TEST') {
      const token = cleanToken(msg.botToken);
      const chatId = String(msg.chatId || '').trim();
      if (!isValidTokenFormat(token) || !chatId) {
        sendResponse({ ok: false, error: 'Enter both Bot Token and Chat ID first.' });
        return true;
      }
      sendTgMessage(token, chatId, '✅ FB Group Member Manager connected! Send /menu for control buttons.', true)
        .then((res) => {
          sendResponse({
            ok: Boolean(res.ok && res.data && res.data.ok),
            error: (res.data && res.data.description) || res.error || ''
          });
        })
        .catch(() => sendResponse({ ok: false, error: 'Network error.' }));
      return true;
    }

    if (msg.type === 'TG_POLL') {
      directTgPoll(msg.botToken, msg.chatId, msg.status || {})
        .then((res) => sendResponse(res))
        .catch(() => sendResponse({ ok: false, error: 'offline' }));
      return true;
    }

    if (msg.type === 'TG_NOTIFY') {
      const token = cleanToken(msg.botToken);
      const chatId = String(msg.chatId || '').trim();
      if (!isValidTokenFormat(token) || !chatId) {
        sendResponse({ ok: false });
        return true;
      }
      const prefixMap = { ok: '✅ ', warn: '⚠️ ', err: '🛑 ', info: 'ℹ️ ' };
      const formatted = `${prefixMap[msg.level] || ''}${String(msg.message || '')}`;
      sendTgMessage(token, chatId, formatted, false)
        .then((res) => sendResponse({ ok: Boolean(res.ok && res.data && res.data.ok) }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
  });
})();
