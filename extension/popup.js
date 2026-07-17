const $ = (id) => document.getElementById(id);
const statusChip = $('status-chip');
const statusText = $('status-text');
const portInput = $('port');
const tabHero = $('tab-hero');

const closeIcon = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;
const globeIcon = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>`;
const lockIcon = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>`;
const checkIcon = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"></path></svg>`;

let latestAccess = null;

function renderStatus(connected) {
  statusChip.classList.toggle('on', !!connected);
  statusChip.classList.toggle('off', !connected);
  statusText.textContent = connected ? '已连接' : '未连接';
}

async function send(msg) {
  return chrome.runtime.sendMessage(msg).catch(() => null);
}

function switchView(view) {
  $('view-home').classList.toggle('active', view === 'home');
  $('view-manage').classList.toggle('active', view === 'manage');
}

async function refreshAll() {
  const s = await send({ kind: 'get-status' });
  renderStatus(s && s.connected);
  await refreshAccess();
}

async function refreshAccess() {
  const a = await send({ kind: 'get-access' });
  if (!a) return;
  latestAccess = a;
  renderTabHero(a);
  renderOrigins(a.originAllowlist);
  renderSessionTabs(a.sessionTabs);
  $('globalAllow').checked = !!a.globalAllow;
  $('globalWarn').classList.toggle('hidden', !a.globalAllow);
  $('nav-alert-dot').classList.toggle('hidden', !a.globalAllow);
}

function restrictedCard(icon, title, message) {
  return `<div class="restricted-card">
    <span class="restricted-icon">${icon}</span>
    <strong>${title}</strong>
    <p>${message}</p>
  </div>`;
}

function renderTabHero(a) {
  const t = a.currentTab;

  if (!t) {
    tabHero.innerHTML = restrictedCard(lockIcon, '没有活动标签页', '打开一个网页标签后即可在这里管理访问权限。');
    return;
  }
  if (t.internal) {
    tabHero.innerHTML = restrictedCard(lockIcon, '此页面无法被控制', `内部页面 <code>${escape(t.origin || t.url)}</code> 受浏览器安全限制保护。`);
    return;
  }

  const originLabel = escape(t.origin || '(无来源)');
  const titleLabel = escape((t.title || '').slice(0, 90));

  if (a.globalAllow) {
    tabHero.innerHTML = `
      <div class="tab-hero-card">
        <div class="tab-hero-top">
          <span class="tab-hero-favicon">${globeIcon}</span>
          <div class="tab-hero-info">
            <span class="tab-hero-origin">${originLabel}</span>
            <span class="tab-hero-title">${titleLabel}</span>
          </div>
        </div>
        <div class="global-override-badge">${checkIcon}<span>已通过“全局放行”开放，AI 可访问此页面</span></div>
        <button type="button" class="btn" id="goto-danger-zone">管理全局设置</button>
      </div>
    `;
    $('goto-danger-zone')?.addEventListener('click', () => {
      $('nav-manage').checked = true;
      switchView('manage');
      $('danger-zone').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return;
  }

  const level = t.allowedOrigin ? 'origin' : (t.allowedSession ? 'session' : 'blocked');
  const hints = {
    blocked: 'AI 无法读取或操作此页面的任何内容。',
    session: '本次会话内 AI 可访问此标签页，关闭标签页或重启浏览器后自动撤销。',
    origin: `AI 可长期访问 ${originLabel}，直到你在「管理权限」中手动撤销。`,
  };

  tabHero.innerHTML = `
    <div class="tab-hero-card">
      <div class="tab-hero-top">
        <span class="tab-hero-favicon">${globeIcon}</span>
        <div class="tab-hero-info">
          <span class="tab-hero-origin">${originLabel}</span>
          <span class="tab-hero-title">${titleLabel}</span>
        </div>
      </div>
      <div class="segmented-control" id="access-level-control">
        <input type="radio" name="accessLevel" value="blocked" id="level-blocked">
        <label for="level-blocked">已阻止</label>
        <input type="radio" name="accessLevel" value="session" id="level-session">
        <label for="level-session">本次会话</label>
        <input type="radio" name="accessLevel" value="origin" id="level-origin" ${t.origin ? '' : 'disabled'}>
        <label for="level-origin">始终允许</label>
      </div>
      <p class="access-level-hint" id="access-level-hint">${hints[level]}</p>
    </div>
  `;
  $(`level-${level}`).checked = true;
}

tabHero.addEventListener('change', async (e) => {
  if (e.target.name !== 'accessLevel') return;
  const t = latestAccess && latestAccess.currentTab;
  if (!t) return;
  const level = e.target.value;
  if (level === 'session') {
    if (!t.allowedSession) await send({ kind: 'allow-tab', tabId: t.id });
  } else if (level === 'origin') {
    if (t.origin && !t.allowedOrigin) await send({ kind: 'allow-origin', origin: t.origin });
  } else if (level === 'blocked') {
    if (t.allowedSession) await send({ kind: 'revoke-tab', tabId: t.id });
    if (t.allowedOrigin && t.origin) await send({ kind: 'revoke-origin', origin: t.origin });
  }
  refreshAccess();
});

function renderOrigins(list) {
  const root = $('origins');
  $('origins-count').textContent = list ? list.length : 0;
  if (!list || !list.length) { root.innerHTML = '<div class="empty-state">暂无</div>'; return; }
  root.innerHTML = list.map((o) =>
    `<div class="entry-card">
      <div class="entry-value"><code>${escape(o)}</code></div>
      <button data-origin="${escape(o)}" class="entry-remove revoke-origin" title="撤销">${closeIcon}</button>
    </div>`
  ).join('');
  root.querySelectorAll('.revoke-origin').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await send({ kind: 'revoke-origin', origin: btn.dataset.origin });
      refreshAccess();
    });
  });
}

async function renderSessionTabs(ids) {
  const root = $('tabs');
  $('tabs-count').textContent = ids ? ids.length : 0;
  if (!ids || !ids.length) { root.innerHTML = '<div class="empty-state">暂无</div>'; return; }
  const tabs = await Promise.all(ids.map((id) => chrome.tabs.get(id).catch(() => null)));
  root.innerHTML = tabs.filter(Boolean).map((t) =>
    `<div class="entry-card">
      <div class="entry-value"><code>#${t.id} ${escape((t.url || '').slice(0, 60))}</code></div>
      <button data-id="${t.id}" class="entry-remove revoke-tab" title="撤销">${closeIcon}</button>
    </div>`
  ).join('') || '<div class="empty-state">暂无</div>';
  root.querySelectorAll('.revoke-tab').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await send({ kind: 'revoke-tab', tabId: Number(btn.dataset.id) });
      refreshAccess();
    });
  });
}

function escape(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.kind === 'status') renderStatus(msg.connected);
  if (msg.kind === 'access') refreshAccess();
});

$('nav-home').addEventListener('change', () => switchView('home'));
$('nav-manage').addEventListener('change', () => switchView('manage'));

$('status-chip').addEventListener('click', () => {
  $('nav-manage').checked = true;
  switchView('manage');
  $('accordion-connection').open = true;
  $('accordion-connection').scrollIntoView({ behavior: 'smooth', block: 'center' });
});

$('save').addEventListener('click', async () => {
  const port = Number(portInput.value) || 38765;
  await send({ kind: 'set-port', port });
  setTimeout(refreshAll, 300);
});
$('reconnect').addEventListener('click', async () => {
  await send({ kind: 'reconnect' });
  setTimeout(refreshAll, 300);
});
$('globalAllow').addEventListener('change', async (e) => {
  if (e.target.checked) {
    const ok = confirm('允许 AI 控制你现在和以后打开的每一个标签页？建议仅临时使用。');
    if (!ok) { e.target.checked = false; return; }
  }
  await send({ kind: 'set-global-allow', value: e.target.checked });
  refreshAccess();
});
$('revokeAll').addEventListener('click', async () => {
  if (!confirm('撤销所有权限 — 全局、所有来源以及所有本次会话标签页？')) return;
  await send({ kind: 'revoke-all' });
  refreshAccess();
});

(async () => {
  const { mcpbrowserPort } = await chrome.storage.local.get('mcpbrowserPort');
  if (mcpbrowserPort) portInput.value = mcpbrowserPort;
  refreshAll();
})();
