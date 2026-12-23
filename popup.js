(() => {
  'use strict';

  const DEFAULT_GROUPS_URL = 'https://www.facebook.com/groups/joins/';
  const statusBox = document.getElementById('status-box');
  const toggleBtn = document.getElementById('toggle-btn');
  const openMembersBtn = document.getElementById('open-members-btn');

  let activeTab = null;

  function renderNotGroup() {
    statusBox.innerHTML = 'This tab is not on a Facebook group page.<br>Open any Facebook group\'s <strong>People</strong> list to manage members.';
    toggleBtn.style.display = 'none';
    openMembersBtn.textContent = 'Open Your Facebook Groups';
  }

  function renderGroupStatus(res) {
    if (!res.onMembersPage) {
      statusBox.innerHTML = 'On a Facebook group page, but not on the <strong>People / Members</strong> list yet.';
      toggleBtn.style.display = 'block';
      toggleBtn.textContent = res.minimized || res.panelHidden ? 'Show On-Page Panel' : 'Minimize On-Page Panel';
      openMembersBtn.textContent = 'Go to People List';
      return;
    }

    const fbLine = res.fbCountText ? `<div><strong>Facebook:</strong> ${escapeHtml(res.fbCountText)}</div>` : '';
    const modeLine = res.mode ? `<div><strong>Mode:</strong> ${escapeHtml(res.mode)}</div>` : '';
    statusBox.innerHTML = `
      <div><strong>Status:</strong> ${escapeHtml(res.statusText)}</div>
      ${modeLine}
      ${fbLine}
      <div><strong>Rows:</strong> ${res.visibleRows} | <strong>Done:</strong> ${res.processedCount} | <strong>Skipped:</strong> ${res.skippedCount}</div>
    `;
    toggleBtn.style.display = 'block';
    toggleBtn.textContent = res.minimized || res.panelHidden ? 'Show On-Page Panel' : 'Minimize On-Page Panel';
    openMembersBtn.textContent = 'Reload People Page';
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    activeTab = tabs && tabs[0] ? tabs[0] : null;
    if (!activeTab || !activeTab.url || !activeTab.url.startsWith('https://www.facebook.com/groups/')) {
      renderNotGroup();
      return;
    }

    chrome.tabs.sendMessage(activeTab.id, { type: 'GET_STATUS' }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) {
        statusBox.innerHTML = 'On a Facebook group tab, but the panel is not injected yet.<br>Reload the page once after installing the extension.';
        toggleBtn.style.display = 'none';
        openMembersBtn.textContent = 'Open Group People Page';
        return;
      }
      renderGroupStatus(res);
    });
  });

  toggleBtn.addEventListener('click', () => {
    if (!activeTab) return;
    chrome.tabs.sendMessage(activeTab.id, { type: 'TOGGLE_PANEL' }, () => {
      window.close();
    });
  });

  openMembersBtn.addEventListener('click', () => {
    if (activeTab && activeTab.url && activeTab.url.startsWith('https://www.facebook.com/groups/')) {
      chrome.tabs.sendMessage(activeTab.id, { type: 'NAVIGATE_MEMBERS' }, (res) => {
        if (chrome.runtime.lastError || !res) {
          const m = activeTab.url.match(/^https:\/\/www\.facebook\.com\/groups\/([^/?#]+)/i);
          const slug = m ? m[1] : null;
          const url = slug && !/^(feed|joins|discover|create)$/i.test(slug)
            ? `https://www.facebook.com/groups/${slug}/people/`
            : DEFAULT_GROUPS_URL;
          chrome.tabs.update(activeTab.id, { url });
        }
        window.close();
      });
    } else {
      chrome.tabs.create({ url: DEFAULT_GROUPS_URL });
      window.close();
    }
  });
})();
