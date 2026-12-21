// Rendered into the same document as the player UI. Each entry owns exactly one panel.
const groups = [
  ['玩家与订阅', [
    ['players', '玩家管理', 'adminPlayers'],
    ['referrals', '邀请统计', 'adminReferrals'],
    ['subscriptions', '订阅管理', 'adminSubscriptions']
  ]],
  ['仓库运营', [
    ['inventory', '库存管理', 'adminInventory'],
    ['warehouses', '仓库管理', 'adminWarehouses'],
    ['mismatches', '库存异常', 'adminMismatches'],
    ['chests', '木桶视图', 'adminChests'],
    ['aliases', '全局别名', 'adminAliases']
  ]],
  ['记录查询', [
    ['transactions', '交易记录', 'adminTransactions'],
    ['commands', '命令记录', 'adminCommands'],
    ['logs', '运行日志', 'adminLogs']
  ]],
  ['系统设置', [
    ['bots', '机器人账号', 'adminBots'],
    ['admins', '系统管理员', 'adminUsers']
  ]]
]

const navigation = `
  <button id="adminMenuToggle" aria-controls="adminNav" aria-expanded="false">管理菜单</button>
  <nav id="adminNav" class="hidden" aria-label="管理菜单">
    <button id="adminExit">←　返回玩家端</button>
    ${groups.map(([label, pages]) => `
      <div class="admin-group">
        <div class="admin-group-name">${label}</div>
        ${pages.map(([tab, title, panel]) =>
          `<button aria-controls="${panel}" data-admin-tab="${tab}">${title}</button>`).join('')}
      </div>`).join('')}
  </nav>`

const heading = `
  <div class="admin-heading">
    <div>
      <div class="admin-path">管理面板　/　<span id="adminGroup"></span></div>
      <h1 id="adminTitle"></h1>
    </div>
    <div class="admin-heading-actions">
      <button id="adminForceRestart" class="danger hidden">强制重启</button>
      <button id="adminRefresh" class="primary">刷新</button>
    </div>
  </div>`

function sections (items) {
  return `<div class="admin-sections">${items.map(([id, title], index) =>
    `<button aria-controls="${id}" aria-pressed="${index === 0}">${title}</button>`).join('')}</div>`
}

const referrals = `
  <section id="adminReferrals" class="hidden">
    <p id="adminReferralError" class="referrals-error hidden" role="alert"></p>
    <div id="adminRanking">
      <div id="adminReferralMetrics" class="admin-metrics"></div>
      <div class="admin-ranking-head">
        <h2>邀请排行</h2>
        <form id="adminReferralSearch">
          <input type="search" id="adminReferralQ" placeholder="玩家名或 UUID" aria-label="搜索玩家名或 UUID">
          <button class="primary">查询</button>
          <button type="reset" class="ghost">重置</button>
        </form>
      </div>
      <div class="admin-sort">
        <select id="adminReferralSort" aria-label="排行方式">
          <option value="bound">按绑定人数</option>
          <option value="completed">按达标人数</option>
        </select>
        <span class="muted">好友完成存货和取货后，邀请人永久增加 27 格。</span>
      </div>
    </div>
    <div id="adminReferralDetail" class="hidden">
      <button id="adminReferralBack">← 返回排行</button>
      <div id="adminReferralProfile" class="panel"></div>
      <h2>受邀玩家</h2>
    </div>
    <div class="panel admin-referral-list">
      <div id="adminReferralRows"></div>
      <div class="pager">
        <button id="adminReferralPrev">上一页</button>
        <span id="adminReferralPage" aria-live="polite"></span>
        <button id="adminReferralNext">下一页</button>
      </div>
    </div>
  </section>`

const client = `
    const adminRef = { uuid: '', q: '', sort: 'bound', page: 1, detailPage: 1, request: 0 };

    function referralPlayerLink(row) {
      if (!row.username) return esc(row.uuid || '未知玩家');
      return '<button class="admin-player-link" data-ref-player="' + esc(row.uuid) + '" title="' + esc(row.uuid) + '">' + esc(row.username) + '</button>';
    }

    function renderAdminRanking(data) {
      const stats = data.summary;
      $('adminReferralMetrics').innerHTML = [
        ['邀请人总数', stats.inviters], ['累计绑定人数', stats.bound],
        ['累计达标人数', stats.completed], ['永久奖励总格数', stats.active * data.rewardSlots]
      ].map(([title, n]) => '<div><span>' + title + '</span><strong>' + num(n) + '</strong></div>').join('');
      renderTable('adminReferralRows', ['全服排名', '玩家', '绑定人数', '达标人数', '当前奖励', '操作'], data.rows.map(row =>
        '<tr><td class="admin-rank">' + (row[adminRef.sort] ? num(row.rank) : '—') +
        '</td><td>' + referralPlayerLink(row) +
        '</td><td data-label="已绑定">' + num(row.bound) +
        '</td><td data-label="已达标">' + num(row.completed) +
        '</td><td data-label="当前奖励">+' + num(row.bonusSlots) +
        ' 格</td><td><button data-ref-player="' + esc(row.uuid) + '">查看明细</button></td></tr>'
      ), adminRef.q ? '未找到匹配的玩家。' : '暂无玩家。');
    }

    function renderAdminReferralDetail(data) {
      const from = data.incoming;
      $('adminReferralProfile').innerHTML = '<h2>' + esc(data.player.username) + '</h2><div class="muted">' + esc(data.player.uuid) +
        '</div><p>邀请人　' + (from ? referralPlayerLink(from) + '　' + referralStatus(from) : '尚未绑定') +
        '</p><div>已邀请 <strong>' + num(data.total) + '</strong> 人　当前奖励 <strong>+' + num(data.bonusSlots) + ' 格</strong></div>';
      renderTable('adminReferralRows', ['玩家', '绑定时间', '存取进度', '达标时间', '永久奖励'], data.outgoing.map(row =>
        '<tr><td>' + referralPlayerLink(row) + '</td><td data-label="绑定时间">' + esc(dateTime(row.boundAtMs)) +
        '</td><td>' + referralStatus(row) + '</td><td data-label="达标时间">' + esc(dateTime(row.completedAtMs) || '—') +
        '</td><td data-label="永久奖励">' + (row.status === 'active' ? '+' + num(data.rewardSlots) + ' 格' : '—') + '</td></tr>'
      ), '该玩家还没有邀请记录。');
    }

    async function loadAdminReferrals() {
      const id = ++adminRef.request;
      const { uuid, sort, q } = adminRef;
      const key = uuid ? 'detailPage' : 'page';
      $('adminRanking').classList.toggle('hidden', !!uuid);
      $('adminReferralDetail').classList.toggle('hidden', !uuid);
      $('adminReferralProfile').textContent = '加载中…';
      $('adminReferralRows').textContent = '加载中…';
      $('adminReferralMetrics').textContent = '';
      $('adminReferralPrev').disabled = $('adminReferralNext').disabled = true;
      $('adminReferralPage').textContent = '';
      referralError('adminReferralError');
      try {
        const data = await api('/api/admin/referrals', { uuid, sort, q, page: adminRef[key] });
        if (id !== adminRef.request) return;
        adminRef[key] = data.page;
        if (uuid) renderAdminReferralDetail(data);
        else renderAdminRanking(data);
        $('adminReferralPrev').disabled = data.page <= 1;
        $('adminReferralNext').disabled = data.page >= data.totalPages;
        $('adminReferralPage').textContent = '共 ' + num(data.total) + ' 人 · ' + num(data.page) + ' / ' + num(data.totalPages) + ' 页';
      } catch (error) {
        if (id !== adminRef.request) return;
        $('adminReferralProfile').textContent = $('adminReferralRows').textContent = '';
        referralError('adminReferralError', error);
        throw error;
      }
    }

    function showReferralPlayer(uuid) {
      adminRef.uuid = uuid;
      adminRef.detailPage = 1;
      setAdminTab('referrals');
    }

    $('adminView').addEventListener('click', event => {
      const button = event.target.closest('[data-ref-player]');
      if (button) showReferralPlayer(button.dataset.refPlayer);
    });
    $('adminReferralBack').addEventListener('click', () => showReferralPlayer(''));
    function searchAdminReferrals(q) {
      adminRef.q = q;
      adminRef.page = 1;
      adminRef.sort = $('adminReferralSort').value;
      loadAdminReferrals().catch(error => toast(error.message));
    }
    $('adminReferralSearch').addEventListener('submit', event => {
      event.preventDefault();
      searchAdminReferrals($('adminReferralQ').value.trim());
    });
    $('adminReferralSearch').addEventListener('reset', () => searchAdminReferrals(''));
    $('adminReferralSort').addEventListener('change', () => searchAdminReferrals($('adminReferralQ').value.trim()));
    function pageAdminReferrals(delta) {
      adminRef[adminRef.uuid ? 'detailPage' : 'page'] += delta;
      loadAdminReferrals().catch(error => toast(error.message));
      $('adminReferrals').scrollIntoView({ block: 'start' });
    }
    $('adminReferralPrev').addEventListener('click', () => pageAdminReferrals(-1));
    $('adminReferralNext').addEventListener('click', () => pageAdminReferrals(1));
`

const styles = `
    .admin-mode { --muted: #aaa9b0; }
    .admin-mode aside { padding: 20px 16px; gap: 15px; }
    .admin-mode .brand { font-size: 24px; padding-left: 10px; }
    .admin-mode .userbox { font-size: 14px; padding: 12px 8px 0; }
    .admin-mode #sidebarSubscription { display: none; }
    #adminMenuToggle { display: none; }
    #adminNav { gap: 16px; padding-right: 5px; }
    #adminNav button { width: 100%; text-align: left; font-size: 14px; padding: 7px 14px; }
    #adminExit { color: #ddd9d1; }
    .admin-group-name, .admin-path { color: var(--muted); font-size: 13px; }
    .admin-group-name { padding: 0 14px 5px; font-weight: 600; }
    #adminNav [data-admin-tab] { border: none; color: #dedce1; background: transparent; }
    #adminNav button:hover, #adminView button:not(.solid,.danger):enabled:hover { background: #2a292b; color: #fff; }
    #adminNav button.active { color: var(--gold); font-weight: 650; background: #32291d; box-shadow: inset 3px 0 var(--gold); }
    #adminView { max-width: 1540px; margin: auto; scroll-margin-top: 20px; }
    .admin-heading, .admin-heading-actions, .admin-ranking-head, #adminReferralSearch, .admin-sort, .admin-sections {
      display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
    }
    .admin-heading, .admin-ranking-head { justify-content: space-between; }
    .admin-heading { margin-bottom: 24px; }
    .admin-heading h1 { margin: 4px 0 0; font-size: clamp(24px, 3vw, 31px); line-height: 1.3; }
    #adminView h2 { font-size: 19px; margin: 0; }
    #adminView h3 { font-size: 16px; margin-top: 0; }
    #adminView .section-title { margin: 22px 0 10px; color: var(--text); }
    .admin-sections { gap: 4px; margin-bottom: 18px; border-bottom: 1px solid var(--line); }
    .admin-sections button { background: transparent; color: #bcbac1; border: 0; border-radius: 0; padding: 9px 12px; }
    .admin-sections [aria-pressed=true] { color: var(--gold); box-shadow: inset 0 -2px var(--gold); }
    #adminView .panel { min-height: 0; border-style: solid; border-radius: 12px; min-width: 0; }
    #adminView .toolbar { padding: 12px; border-radius: 10px; background: var(--panel); margin-bottom: 14px; }
    #adminView .toolbar :is(input,select):not([type=checkbox]) { min-width: 0; max-width: 100%; }
    #adminView .toolbar > input:not([type=checkbox]) { flex: 1 1 170px; }
    #adminView .tablewrap { padding: 0; }
    #adminView table { font-size: 14px; font-variant-numeric: tabular-nums; }
    #adminView :is(td,th) { vertical-align: middle; padding: 12px 15px; }
    #adminView th { background: #202025; font-weight: 500; color: #bdbbc2; white-space: nowrap; }
    #adminView td { overflow-wrap: break-word; }
    #adminView .admin-stack td:first-child { min-width: 120px; overflow-wrap: anywhere; }
    #adminView .admin-stack .muted { font-size: 12px; }
    #adminView .settings-grid label:has(input[type=checkbox]) { display: flex; align-items: center; justify-content: space-between; }
    #adminView .settings-grid input[type=checkbox] { width: 17px; height: 17px; accent-color: var(--gold); }
    #adminView .admin-stack td:last-child button { margin-block: 2px; }
    #adminView tr:last-child td { border: none; }
    #adminView tbody tr:hover { background: #ffffff04; }
    #adminView td button { padding: 6px 10px; white-space: nowrap; }
    #adminInvStatus { flex-basis: 100%; font-size: 13px; }
    #adminInventory .admin-quick-alias { font-size: 13px; }
    #adminReferrals { scroll-margin-top: 12px; }
    .admin-metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 28px; }
    .admin-metrics div { background: var(--panel); padding: 16px 20px; border-radius: 12px; border: 1px solid var(--line); font-size: 14px; color: #bfbdc3; }
    .admin-metrics strong { display: block; margin-top: 5px; color: var(--text); font-size: 28px; line-height: 1.3; }
    .admin-metrics div:last-child { border-color: #544124; background: linear-gradient(125deg, #302619, #201e1d); }
    .admin-metrics div:last-child strong, .admin-rank, #adminReferralProfile strong { color: var(--gold); }
    .admin-ranking-head { margin-bottom: 12px; }
    #adminReferralSearch input { min-width: 0; flex: 1; }
    #adminReferralSearch, .admin-sort { font-size: 14px; }
    .admin-sort { margin-bottom: 16px; font-size: 13px; }
    #adminReferralProfile { margin: 14px 0 24px; overflow-wrap: anywhere; }
    #adminReferralProfile .muted { font-size: 13px; }
    #adminReferralDetail > h2 { margin-bottom: 12px; }
    #adminView .admin-player-link { padding: 0; border: 0; background: none; font-weight: 650; white-space: normal; overflow-wrap: anywhere; text-align: left; }
    #adminView .admin-player-link:hover { color: var(--gold); text-decoration: underline; }
    #adminReferralRows td:last-child, #adminReferralRows th:last-child { text-align: right; }
    .admin-referral-list { padding: 0; overflow: hidden; }
    .admin-referral-list .pager { border-top: 1px solid var(--line); margin: 0; padding: 12px; font-size: 14px; color: var(--muted); }
    @media (min-width: 861px) and (max-height: 845px) {
      .admin-mode aside { padding-block: 12px; gap: 8px; }
      .admin-mode .userbox { display: flex; align-items: center; justify-content: space-between; padding: 8px 0 0; }
      .admin-mode #logout { margin: 0 !important; width: auto !important; padding: 6px 10px; }
      #adminNav { padding-top: 8px; gap: 9px; }
      #adminNav button { padding-block: 5px; }
      .admin-group-name { padding-bottom: 2px; }
    }
    @media (max-width: 1120px) {
      .admin-mode main { padding: 22px; }
      #adminView .admin-subscription-layout { grid-template-columns: minmax(0, 1fr); }
      #adminView .admin-transfer-top { grid-template-columns: minmax(0, 1fr) auto; }
      #adminSelectedList { grid-column: 1 / -1; }
      .admin-metrics div { padding: 12px; }
      #adminView :is(td,th) { padding: 10px; }
    }
    @media (max-width: 860px) {
      .admin-mode { grid-template-columns: minmax(0, 1fr); }
      .admin-mode aside { display: grid; grid-template-columns: 1fr auto; align-items: center; padding: 12px 16px; border-bottom: 1px solid var(--line); }
      .admin-mode .brand { padding: 0; font-size: 21px; }
      .admin-mode #adminMenuToggle { display: block; color: var(--gold); font-size: 14px; }
      .admin-mode #adminNav, .admin-mode .userbox { grid-column: 1 / -1; }
      .admin-mode:not(.menu-open) :is(#adminNav,.userbox) { display: none; }
      .admin-group { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 3px; }
      .admin-group-name { grid-column: 1 / -1; }
      #adminNav [data-admin-tab] { text-align: center; padding: 8px 2px; }
      .admin-mode main { padding: 18px 14px; }
      .admin-heading { margin-bottom: 18px; }
      .admin-sections button { padding: 9px 7px; font-size: 14px; }
      #adminView .panel { max-width: 100%; }
      #adminView :is(input,select,textarea) { max-width: 100%; min-width: 0; }
      #adminView .alias-add input { flex-basis: 155px; }
      #adminView .admin-logs-layout { grid-template-columns: minmax(0, 1fr); }
    }
    @media (max-width: 650px), (min-width: 861px) and (max-width: 990px) {
      #adminView .admin-stack table, #adminView .admin-stack tbody { display: block; }
      #adminView .admin-stack thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
      #adminView .admin-stack tr { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; padding: 14px; border-bottom: 1px solid var(--line); }
      #adminView .admin-stack td { padding: 0; border: none; overflow-wrap: anywhere; }
      #adminView .admin-stack td:first-child { grid-column: 1 / -1; font-size: 16px; font-weight: 650; }
      #adminView .admin-stack td:first-child .muted { font-weight: 400; }
      #adminView .admin-stack td:not(:first-child,:last-child)::before { content: attr(data-label); display: block; color: var(--muted); font-size: 12px; margin-bottom: 2px; }
      #adminView .admin-stack td:last-child { grid-column: 1 / -1; }
      #adminView .admin-stack .usage-track { max-width: 100%; }
      #adminView .admin-stack td:last-child button + button { margin-left: 6px; }
      #adminView #adminInvOwner, #adminView #adminInvItem { flex-basis: 100%; }
      #adminView #adminInventory .toolbar-check { margin-right: auto; }
      #adminView #adminInvStats { grid-template-columns: repeat(3, minmax(0, 1fr)); font-size: 13px; }
      #adminView #adminInvStats .stat { padding: 10px 8px; overflow-wrap: anywhere; }
      .admin-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-bottom: 20px; }
      .admin-metrics strong { font-size: 24px; }
      #adminReferralSearch { width: 100%; gap: 6px; }
      .admin-sort { gap: 6px; }
      #adminReferralRows thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
      #adminReferralRows table, #adminReferralRows tbody { display: block; }
      #adminReferralRows tr { display: grid; grid-template-columns: auto minmax(0,1fr) auto; align-items: center; gap: 10px; padding: 14px; border-bottom: 1px solid var(--line); }
      #adminReferralRows td { overflow-wrap: anywhere; padding: 0; border: none; font-size: 14px; }
      #adminReferralRows td:nth-child(6), #adminReferralDetail:not(.hidden) + .admin-referral-list td:nth-child(3) { grid-column: 3; grid-row: 1; text-align: right; }
      #adminReferralDetail:not(.hidden) + .admin-referral-list td:first-child { grid-column: 1 / 3; }
      #adminReferralDetail:not(.hidden) + .admin-referral-list tr { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      #adminReferralRows .referrals-status { white-space: nowrap; float: right; }
      #adminReferralRows td[data-label] { grid-row: 2; font-size: 13px; }
      #adminReferralRows td[data-label]::before { display: block; content: attr(data-label); font-size: 12px; color: var(--muted); }
      .admin-referral-list .pager { font-size: 13px; gap: 6px; padding: 10px 4px; }
      .admin-referral-list .pager button { padding: 7px 9px; }
    }`

module.exports = { navigation, heading, sections, referrals, client, styles }
