const html = `
  <section id="adminPlayers" class="hidden">
    <button id="accountsBack" class="hidden">← 返回列表</button>
    <div id="adminPlayerDetail" class="hidden"></div>
    <div class="accounts-tabs" id="accountsTabs">
      <button data-account-view="players">玩家总览</button>
      <button data-account-view="payments">充值记录</button>
      <button data-account-view="orders">订阅订单</button>
      <button data-account-view="storage" class="hidden">存取记录</button>
      <button data-account-view="ledger" class="hidden">余额流水</button>
    </div>
    <form id="accountsFilters">
      <input type="search" name="q" aria-label="搜索玩家" placeholder="玩家名或 UUID">
      <select name="plan" aria-label="个人套餐状态">
        <option value="">全部个人套餐</option><option value="paid">付费生效中</option>
        <option value="soon">7 天内到期</option><option value="free">免费 · 未订购</option>
        <option value="expired">已到期</option><option value="cancelled">已取消</option><option value="none">未开仓</option>
      </select>
      <select name="usage" aria-label="个人仓库使用情况">
        <option value="">全部使用情况</option><option value="recent">近 30 天有存取</option>
        <option value="idle">近 30 天无存取</option><option value="stored">当前有库存</option>
      </select>
      <select name="sort" aria-label="排序">
        <option value="use">最近存取优先</option><option value="payment">最近充值优先</option>
        <option value="expiry">最早到期优先</option><option value="balance">余额从高到低</option><option value="name">玩家名排序</option>
      </select>
      <select id="accountsPeriod" aria-label="快捷日期">
        <option value="">快捷日期</option><option value="1">今天</option><option value="7">近 7 天</option><option value="30">近 30 天</option>
      </select>
      <label>从 <input type="date" name="from" aria-label="开始日期"></label>
      <label>至 <input type="date" name="to" aria-label="结束日期"></label>
      <button class="solid">查询</button><button id="accountsClear" type="button">重置</button>
    </form>
    <p id="accountsError" class="referrals-error hidden" role="alert"></p>
    <div id="accountsSummary" aria-live="polite"></div>
    <div class="panel tablewrap admin-stack" id="adminPlayerTable"></div>
    <form class="pager" id="accountsPager">
      <select aria-label="每页条数" id="accountsSize"><option value="10">10 条/页</option><option value="20">20 条/页</option><option value="50">50 条/页</option></select>
      <button type="button" id="accountsPrev">上一页</button>
      <label>第 <input id="accountsPage" type="number" min="1" required aria-label="页码"> / <span id="accountsPages"></span> 页</label>
      <button>跳转</button><button type="button" id="accountsNext">下一页</button>
    </form>
  </section>`

const client = `
    const accounts = { list: { view: 'players', page: 1 }, detail: null, lists: {}, histories: {}, size: 10, request: 0 };
    const accountFilters = $('accountsFilters');
    const accountQuery = () => accounts.detail || accounts.list;
    const accountTime = value => value ? esc(dateTime(value)) : '—';
    const accountNote = text => '<div class="muted">' + esc(text) + '</div>';

    function accountName(row) {
      return row.uuid ? '<button class="admin-player-link" data-admin-sub-user="' + esc(row.uuid) + '" title="' +
        esc(row.uuid) + '">' + esc(row.username) + '</button>' : esc(row.username);
    }

    function accountPlan(warehouse, planState) {
      if (!warehouse) return '<span class="muted">未开仓</span>';
      const active = warehouse.status === 'active';
      const label = active ? dateTime(warehouse.expiresAtMs).split(' ')[0] + ' 到期'
        : planState === 'expired' ? '付费已到期' : planState === 'cancelled' ? '已取消订阅' : '';
      return '<span class="referrals-status ' + (active ? 'active' : 'expired') + '">' +
        esc(warehouse.name) + '</span>' + (label ? accountNote(label) : '');
    }

    function accountQuota(warehouse) {
      if (!warehouse) return '—';
      const ratio = warehouse.quotaSlots ? Math.min(100, 100 * warehouse.used / warehouse.quotaSlots) : (warehouse.used ? 100 : 0);
      const bonus = state.features.referrals && warehouse.bonus ? ' · 邀请 +' + num(warehouse.bonus) : '';
      return '<span>' + num(warehouse.used) + ' / ' + num(warehouse.quotaSlots) + ' 格</span>' +
        '<div class="account-meter"><div style="width:' + ratio + '%"></div></div>' +
        (state.features.subscriptions ? accountNote((warehouse.quotaMode === 'custom' ? '自定义 ' : '套餐 ') + num(warehouse.quotaSlots - warehouse.bonus) + bonus)
          : (bonus ? accountNote('邀请奖励 +' + num(warehouse.bonus)) : ''));
    }

    function accountActions(owner, warehouse) {
      if (!warehouse) return '';
      return (warehouse.status === 'active' ? '<button class="danger" data-admin-sub-cancel="' + esc(owner) + '">取消订阅</button>' : '') +
        (warehouse.quotaMode === 'custom' ? '<button data-admin-quota-restore="' + esc(owner) + '">恢复套餐额度</button>' : '');
    }

    function renderAccountProfile(p) {
      const id = esc(p.uuid);
      const metric = (name, value) => '<div><span>' + name + '</span><strong>' + value + '</strong></div>';
      const identity = '<div class="account-identity"><div><h2>' + esc(p.username) + '</h2>' + accountNote(p.uuid) + '</div>' +
        (state.features.referrals ? '<button data-ref-player="' + id + '">邀请明细</button>' : '') + '</div>';
      if (!state.features.subscriptions) {
        $('adminPlayerDetail').innerHTML = identity + '<div class="account-metrics">' +
          metric('最近存取', accountTime(p.lastUse)) + metric('个人仓库', accountQuota(p.warehouse)) +
          p.organizations.map(org => metric('组织 · ' + esc(org.name), accountQuota(org.warehouse))).join('') + '</div>';
        return;
      }
      $('adminPlayerDetail').innerHTML = identity +
        '<div class="account-metrics">' +
        metric('当前余额 · 游戏币', money(p.balanceCents)) + metric('累计充值 · 游戏币', money(p.totalCents)) +
        metric('个人套餐', accountPlan(p.warehouse, p.planState)) + metric('已用 / 总额度', accountQuota(p.warehouse)) +
        '</div><div class="account-times"><span>最近存取　' + accountTime(p.lastUse) +
        '</span><span>最近充值　' + accountTime(p.lastPayment) + '</span><span>累计订购　' + num(p.orderCount) + ' 笔</span></div>' +
        '<details class="account-tools"><summary>余额调整与订阅管理</summary><div class="alias-add">' +
        '<select data-admin-wallet-operation aria-label="调整方式"><option value="add">增加</option><option value="subtract">扣除</option><option value="set">设置为</option></select>' +
        '<input data-admin-wallet-amount placeholder="游戏币 金额，例如 1.00"><button data-admin-wallet-save="' + id + '">调整余额</button></div>' +
        '<div class="account-actions">个人仓库　' + accountPlan(p.warehouse) + accountActions(id, p.warehouse) + '</div>' +
        p.organizations.map(org => '<div class="account-actions">组织仓库 · ' + esc(org.name) + '　' +
          accountPlan(org.warehouse) + accountQuota(org.warehouse) + accountActions(esc(org.owner), org.warehouse) + '</div>').join('') + '</details>';
    }

    function renderAccounts(data, query) {
      const { view, uuid } = query;
      const players = view === 'players';
      const orders = view === 'orders';
      const ledger = view === 'ledger';
      const summary = data.summary;
      if (data.profile) renderAccountProfile(data.profile);
      accounts.now = data.now;
      const summaryText = view === 'storage'
        ? '个人仓库存取流水　存入 ' + num(summary.deposits) + ' 笔　取出 ' + num(data.total - summary.deposits) + ' 笔'
        : players
        ? '共 ' + num(data.total) + ' 人' +
          (state.features.subscriptions ? '　个人付费 ' + num(summary.paid) + ' 人　有充值 ' + num(summary.recharged) + ' 人' : '') +
          '　近 30 天有存取 ' + num(summary.recent) + ' 人'
        : '共 ' + num(data.total) + ' 笔　' + (uuid ? '' : num(summary.people) + ' 人　') +
          (orders ? '实付合计 ' : ledger ? '余额净变动 ' : '充值合计 ') + money(summary.amountCents) + ' 游戏币';
      $('accountsSummary').textContent = summaryText + '　·　北京时间' +
        (state.features.subscriptions && !data.trusted ? '　·　网络时间未同步，套餐按系统保护策略显示' : '');
      let headers;
      let rows;
      if (players) {
        const billing = state.features.subscriptions;
        headers = ['玩家', ...(billing ? ['余额 · 游戏币', '个人套餐'] : []), '已用 / 总额度', '最近存取', ...(billing ? ['最近充值'] : []), '操作'];
        rows = data.rows.map(row => [accountName(row), ...(billing ? [money(row.balanceCents), accountPlan(row.warehouse, row.planState)] : []),
          accountQuota(row.warehouse), accountTime(row.lastUse), ...(billing ? [accountTime(row.lastPayment)] : []),
          '<button data-admin-sub-user="' + esc(row.uuid) + '">详情</button>']);
      } else {
        const who = uuid ? [] : ['玩家'];
        const common = row => [accountTime(row.createdAtMs), ...(uuid ? [] : [accountName(row)])];
        if (view === 'storage') {
          headers = ['时间', '操作', '物品', '机器人'];
          rows = data.rows.map(row => {
            const items = row.items.map(item => esc(item.name) + ' × ' + num(item.amount));
            return [...common(row), (row.type === 'deposit' ? '存入' : '取出') + (row.status === 'partial' ? '（部分）' : ''),
              items.length > 2 ? '<details><summary>' + items.length + ' 种物品</summary>' + items.join('<br>') + '</details>' : items.join('<br>') || '—', esc(row.bot || '—')];
          });
        } else if (orders) {
          headers = ['订购时间', ...who, '目标仓库', '订购套餐', '实付 · 游戏币', '该单到期日', '仓库当前状态'];
          rows = data.rows.map(row => [...common(row), esc(row.owner.startsWith('vault:') ? '组织 · ' + row.owner.slice(6) : '个人仓库'),
            esc(row.plan) + accountNote(num(row.slots) + ' 格'), money(row.amountCents) + (row.creditCents != null ? accountNote('升级抵扣 ' + money(row.creditCents)) : ''), accountTime(row.newExpiry),
            accountPlan(row.warehouse) + accountQuota(row.warehouse)]);
        } else if (ledger) {
          const types = { server_payment: '充值', subscription_purchase: '订购套餐', admin_set_balance: '设置余额', admin_balance_add: '管理员增加', admin_balance_subtract: '管理员扣除' };
          headers = ['时间', '类型', '变动 · 游戏币', '变动后余额', '管理员'];
          rows = data.rows.map(row => [...common(row), esc(types[row.type] || row.type),
            (row.amountCents > 0 ? '+' : '') + money(row.amountCents), money(row.balanceAfterCents), esc(row.admin || '—')]);
        } else {
          headers = ['到账时间', ...who, '充值 · 游戏币', '到账后余额', '收款机器人', '凭据'];
          rows = data.rows.map(row => [...common(row), '<b>+' + money(row.amountCents) + '</b>', money(row.balanceAfterCents),
            esc(row.reference || '—'), row.message ? '<details><summary>原始消息</summary>' + esc(row.message) + '</details>' : '—']);
        }
      }
      renderTable('adminPlayerTable', headers, rows.map(cells => '<tr><td>' + cells.join('</td><td>') + '</td></tr>'), '没有符合条件的记录。');
      $('adminPlayerTable').scrollTop = 0;
      query.page = data.page;
      $('accountsPage').max = $('accountsPages').textContent = data.totalPages;
      $('accountsPage').value = data.page;
      $('accountsPrev').disabled = data.page <= 1;
      $('accountsNext').disabled = data.page >= data.totalPages;
      $('accountsPager').classList.remove('hidden');
    }
`

const controls = `
    function syncAccountFilters(query) {
      const personal = !!query.uuid;
      const roster = query.view === 'players';
      $('accountsTabs').querySelectorAll('button').forEach(button => {
        const view = button.dataset.accountView;
        const billing = ['payments', 'orders', 'ledger'].includes(view);
        button.classList.toggle('hidden', (billing && !state.features.subscriptions) || (personal && view === 'players') || (!personal && ['ledger', 'storage'].includes(view)));
        button.setAttribute('aria-pressed', String(query.view === view));
      });
      $('accountsPeriod').classList.toggle('hidden', roster);
      $('accountsPeriod').value = '';
      $('accountsBack').classList.toggle('hidden', !personal);
      $('adminPlayerDetail').classList.toggle('hidden', !personal);
      for (const option of accountFilters.elements.namedItem('sort').options) {
        option.hidden = option.disabled = !state.features.subscriptions && ['payment', 'expiry', 'balance'].includes(option.value);
      }
      for (const name of ['q', 'plan', 'usage', 'sort', 'from', 'to']) {
        const field = accountFilters.elements.namedItem(name);
        const date = name === 'from' || name === 'to';
        field.disabled = (name === 'plan' && !state.features.subscriptions) || (name === 'q' ? personal : (date ? roster : !roster));
        (date ? field.parentElement : field).classList.toggle('hidden', field.disabled);
        field.value = query[name] || (name === 'sort' ? 'use' : '');
      }
      accountFilters.elements.namedItem('q').placeholder = query.view === 'orders' ? '玩家、UUID、组织或套餐' : '玩家名或 UUID';
    }

    async function loadAccounts() {
      const request = ++accounts.request;
      const query = accountQuery();
      syncAccountFilters(query);
      referralError('accountsError');
      $('accountsSummary').textContent = '加载中…';
      $('adminPlayerTable').replaceChildren();
      $('accountsPager').classList.add('hidden');
      if (!query.uuid || $('adminPlayerDetail').dataset.uuid !== query.uuid) $('adminPlayerDetail').replaceChildren();
      try {
        const data = await api('/api/admin/accounts', { ...query, pageSize: accounts.size });
        if (request !== accounts.request) return;
        $('adminPlayerDetail').dataset.uuid = query.uuid || '';
        renderAccounts(data, query);
      } catch (error) {
        if (request !== accounts.request) return;
        $('accountsSummary').textContent = '';
        referralError('accountsError', error);
        throw error;
      }
    }

    function openAccountView(view, uuid = '') {
      if (uuid) {
        if (accounts.detail?.uuid !== uuid) accounts.histories = {};
        const source = accounts.list.view === view && !accounts.detail ? accounts.list : {};
        accounts.detail = { uuid, view, page: 1, from: source.from, to: source.to };
      } else {
        accounts.detail = null;
        accounts.list = { view, page: 1 };
      }
      setAdminTab('players');
    }

    function refreshAccounts() {
      loadAccounts().catch(error => toast(error.message));
    }
    function applyAccountFilters() {
      Object.assign(accountQuery(), Object.fromEntries(new FormData(accountFilters)), { page: 1 });
      refreshAccounts();
    }
    $('accountsPeriod').addEventListener('change', event => {
      const days = Number(event.target.value);
      if (!days) return;
      const today = (accounts.now || Date.now()) + 8 * 3600000;
      const day = offset => new Date(today - offset * 86400000).toISOString().slice(0, 10);
      accountFilters.elements.namedItem('from').value = day(days - 1);
      accountFilters.elements.namedItem('to').value = day(0);
      applyAccountFilters();
    });
    accountFilters.addEventListener('submit', event => { event.preventDefault(); applyAccountFilters(); });
    accountFilters.querySelectorAll('select').forEach(field => field.addEventListener('change', applyAccountFilters));
    $('accountsClear').addEventListener('click', () => {
      const { view, uuid } = accountQuery();
      openAccountView(view, uuid);
    });
    $('accountsTabs').addEventListener('click', event => {
      const view = event.target.dataset.accountView;
      if (!view || view === accountQuery().view) return;
      const previous = accountQuery();
      const saved = previous.uuid ? accounts.histories : accounts.lists;
      saved[previous.view] = previous;
      const next = saved[view] || { view, page: 1, uuid: previous.uuid };
      if (previous.uuid) accounts.detail = next;
      else accounts.list = next;
      refreshAccounts();
    });
    $('accountsBack').addEventListener('click', () => {
      accounts.detail = null;
      setAdminTab('players');
    });
    $('accountsShowPayments').addEventListener('click', () => openAccountView('payments'));
    function changeAccountPage(page) {
      accountQuery().page = page;
      refreshAccounts();
      $('accountsSummary').scrollIntoView({ block: 'start' });
    }
    $('accountsSize').addEventListener('change', event => {
      accounts.size = Number(event.target.value);
      changeAccountPage(1);
    });
    $('accountsPrev').addEventListener('click', () => changeAccountPage(accountQuery().page - 1));
    $('accountsNext').addEventListener('click', () => changeAccountPage(accountQuery().page + 1));
    $('accountsPager').addEventListener('submit', event => { event.preventDefault(); changeAccountPage(Number($('accountsPage').value)); });
`

const styles = `
    #accountsTabs, #accountsFilters, .account-times, .account-identity, .account-actions {
      display: flex; align-items: center; flex-wrap: wrap; gap: 10px;
    }
    #accountsTabs { border-bottom: 1px solid var(--line); gap: 16px; margin-bottom: 16px; }
    #accountsTabs button { border: 0; border-radius: 0; background: transparent; padding: 10px 4px; color: #bbb9c1; }
    #accountsTabs [aria-pressed=true] { box-shadow: inset 0 -2px var(--gold); color: var(--gold); font-weight: 650; }
    #accountsFilters { background: var(--panel); padding: 12px; border-radius: 12px; font-size: 14px; gap: 8px; }
    #accountsFilters > input { flex: 1 1 180px; min-width: 0; }
    #accountsFilters label, #accountsPager, #accountsSummary, .account-times { font-size: 13px; color: #bbb9c1; }
    #accountsSummary { margin: 14px 2px; line-height: 1.8; }
    #adminPlayerTable { max-height: none; }
    #adminPlayerTable td { font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
    #adminPlayerTable .muted { margin-top: 3px; }
    #adminPlayerTable summary, .account-tools summary { color: var(--gold); cursor: pointer; }
    #accountsPager { flex-wrap: wrap; }
    #accountsPager :is(input,select,button) { padding: 7px 9px; }
    #accountsPage { width: 66px; }
    .account-meter { width: 100%; min-width: 84px; max-width: 160px; height: 5px; border-radius: 5px; background: #353338; margin: 6px 0; overflow: hidden; }
    .account-meter div { height: 100%; background: var(--gold); }
    .account-identity { margin: 18px 0; justify-content: space-between; overflow-wrap: anywhere; }
    .account-identity .muted { font-size: 13px; }
    .account-metrics { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); gap: 10px; }
    .account-metrics > div { padding: 14px; border-radius: 12px; background: var(--panel); border: 1px solid var(--line); overflow-wrap: anywhere; }
    .account-metrics > div > span, .account-metrics .muted { font-weight: 400; color: var(--muted); font-size: 13px; }
    .account-metrics strong { display: block; margin-top: 6px; font-size: 20px; }
    .account-metrics .referrals-status { font-size: 15px; }
    .account-times { margin: 12px 0; gap: 6px 24px; }
    .account-tools { margin-bottom: 16px; font-size: 14px; }
    .account-tools > div { margin-top: 10px; padding: 12px; border: 1px solid var(--line); border-radius: 8px; }
    @media (max-width: 1100px) {
      .account-metrics { grid-template-columns: repeat(2, minmax(0,1fr)); }
    }
    @media (max-width: 650px), (min-width: 861px) and (max-width: 990px) {
      #accountsFilters > input, #accountsFilters label { flex-basis: 100%; }
      #accountsFilters select { flex: 1 1 40%; }
      #accountsFilters label { display: flex; align-items: center; gap: 8px; }
      #accountsFilters label input { flex: 1; }
      #accountsPager { gap: 6px; }
      #accountsPager :is(input,select,button) { padding: 7px 6px; }
      #accountsSize { flex-basis: 100%; }
      #accountsPage { width: 50px; }
      .account-metrics > div { padding: 10px; }
      .account-metrics strong { font-size: 17px; }
      #accountsTabs { gap: 8px; font-size: 14px; }
      #accountsTabs button { padding-inline: 1px; }
      #adminPlayerTable td:last-child[data-label="机器人"]::before,
      #adminPlayerTable td:last-child[data-label="仓库当前状态"]::before,
      #adminPlayerTable td:last-child[data-label="管理员"]::before { content: attr(data-label); display: block; font-size: 12px; color: var(--muted); }
    }`

module.exports = { html, client: client + controls, styles }
