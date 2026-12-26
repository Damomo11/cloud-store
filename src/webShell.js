// Common markup for the landing page, account setup and signed-in dashboard.
const mark = `<svg class="brand-mark" viewBox="0 0 36 38" fill="none" aria-hidden="true">
  <path fill="#ffd18b" d="M18 0 35 9 18 18 1 9z"/>
  <path fill="#f5aa53" d="M1 12 16.5 20v17L1 29z"/>
  <path fill="#ce7637" d="m35 12-15.5 8v17L35 29z"/>
  <path fill="#362218" d="m9 4.7 5-2.6 17 9-4.8 2.5zM26 16.7l5-2.6v7l-5 2.6z"/>
</svg>`

const brand = `<div class="brand">${mark}<div class="brand-type"><strong data-site-title>云仓库</strong><small>CLOUD STORE</small></div></div>`

// Original isometric parcel illustration, rendered without loading external assets.
const artwork = `<svg class="warehouse-art" viewBox="0 0 400 302" aria-hidden="true">
  <defs>
    <pattern id="grid" width="100" height="52" patternUnits="userSpaceOnUse">
      <path d="M0 26 50 0l50 26-50 26z" stroke="#c8b993" stroke-opacity=".24" fill="none"/>
    </pattern>
    <g id="parcel">
      <path fill="#ffd79c" d="m0 26 50-26 50 26-50 26z"/>
      <path fill="#dc8841" d="m0 26 50 26v53L0 79z"/>
      <path fill="#ad552e" d="m100 26-50 26v53l50-26z"/>
      <path fill="#fbf2cd" d="m21 15 10-5 50 26-10 5z"/>
      <path fill="#dfb58d" d="m71 41 10-5v17l-10 5z"/>
      <path fill="#ffdc99" d="m26 66 17 9v16l-17-9z"/>
      <path fill="none" stroke="#925028" stroke-width="2" d="m29 72 11 6m-11-1 6 3"/>
      <path fill="none" stroke="#f5aa53" stroke-width="2" d="m2 29 46 24v49"/>
    </g>
  </defs>
  <path fill="url(#grid)" d="M0 130 200 26l200 104v78L200 312 0 208z"/>
  <path stroke="#ffcb80" stroke-dasharray="4 4" opacity=".65" fill="none" d="M32 218 200 130l168 88M200 273V24"/>
  <path fill="#17191a" stroke="#786249" d="m43 184 156-81 158 81v12l-158 81-156-81z"/>
  <path fill="#524131" stroke="#a77f50" d="m43 184 156-81 158 81-158 81z"/>
  <use href="#parcel" x="150" y="55"/>
  <use href="#parcel" x="95" y="84"/>
  <use href="#parcel" x="205" y="84"/>
  <use href="#parcel" x="150" y="113"/>
  <use href="#parcel" x="150" y="49"/>
  <g fill="#ffe3a1">
    <path d="M77 71h5v8h7v5h-7v8h-5v-8h-7v-5h7zM300 32h4v7h7v4h-7v7h-4v-7h-7v-4h7z"/>
    <path d="M121 36h5v5h-5zM326 111h6v6h-6zM33 160h4v4h-4z"/>
  </g>
</svg>`

function botForm (prefix) {
  const setup = prefix === 'setup'
  return `<form id="${prefix}BotForm" class="bot-entry">
    ${setup ? '<label>一次性设置码<input id="setupCode" type="password" autocomplete="one-time-code" required placeholder="查看服务启动终端"></label>' : ''}
    <label>登录方式
      <select id="${prefix}BotAuth">
        <option value="microsoft">Microsoft 设备码</option>
        <option value="offline">离线服务器</option>
      </select>
    </label>
    <label><span id="${prefix}BotLabel">机器人标识</span>
      <input id="${prefix}BotName" required autocomplete="off" spellcheck="false" autocapitalize="off"
        aria-describedby="${prefix}BotHint" placeholder="例如 Warehouse01">
    </label>
    <p id="${prefix}BotHint" class="muted"></p>
    <button id="${prefix}BotAdd" class="solid" type="submit">${setup ? '连接第一台机器人' : '添加并连接'}</button>
  </form>`
}

const login = `
  <div id="login" class="login hidden">
    <div class="login-frame">
      <div class="login-art">
        ${brand}
        ${artwork}
        <div class="login-caption">在游戏内存取物品，在这里管理库存。</div>
      </div>
      <div class="login-body">
        <section id="setupPanel" class="hidden">
          <h1>连接服务器</h1>
          <p class="muted">首次部署需要服主添加一个机器人。</p>
          ${botForm('setup')}
        </section>
        <section id="signInPanel" class="hidden">
          <h1>登录仓库</h1>
          <p id="setupResult" class="hidden" role="status"></p>
          <div class="login-tabs">
            <button id="loginCodeTab" class="active" aria-pressed="true" type="button">游戏内验证</button>
            <button id="loginTokenTab" aria-pressed="false" type="button">密码登录</button>
          </div>
          <section id="loginCodePanel">
            <p class="muted">获取验证码后，将生成的私聊命令复制到游戏聊天栏并发送。验证成功后本页会自动登录。</p>
            <button id="loginCodeStart" class="solid">获取验证码</button>
            <div id="loginCodeWait" class="login-wait hidden">
              <code class="codebox" id="loginCodeCommand"></code>
              <div id="loginCodeStatus" class="muted">等待验证…</div>
              <div class="login-actions">
                <button id="loginCodeCopy" class="solid" type="button">复制命令</button>
                <button id="loginCodeCancel" class="ghost" type="button">取消</button>
              </div>
            </div>
          </section>
          <form id="loginTokenPanel" class="hidden">
            <label>仓库密码<input id="tokenInput" type="password" autocomplete="current-password" placeholder="输入你在游戏内设置的密码"></label>
            <button id="loginBtn" class="solid" type="submit">登录</button>
            <details>
              <summary>如何设置或重置密码？</summary>
              <p class="muted">在游戏内私聊机器人，每次设置都会替换旧密码。请使用独立的仓库密码。</p>
              <code class="codebox" id="loginCommand"></code>
            </details>
          </form>
        </section>
        <p id="loginError" role="alert"></p>
      </div>
    </div>
  </div>`

const client = String.raw`
    function showSiteSettings(data) {
      document.title = data.siteTitle || '云仓库';
      document.querySelectorAll('[data-site-title]').forEach(el => { el.textContent = document.title; });
      state.features = data.features || {};
      state.localDelivery = Boolean(data.localDelivery);
      const deposit = $('deposit');
      deposit.dataset.defaultText = state.localDelivery ? '现场存储' : '远程存储';
      deposit.textContent = deposit.dataset.defaultText;
      const localHint = '存取物品前，请先到仓库，站在机器人 3 格内。代取时，收货玩家也需要到场。';
      $('deliveryHint').textContent = state.localDelivery ? localHint : '';
      $('helpDelivery').textContent = state.localDelivery ? localHint : '机器人会发起传送请求。请在游戏内接受请求，然后按私聊提示完成存取。';
      for (const key of ['subscriptions', 'referrals', 'mods', 'botPlatform']) {
        document.querySelectorAll('[data-feature="' + key + '"], [data-admin-tab="' + key + '"]').forEach(el => {
          el.classList.toggle('hidden', !state.features[key]);
        });
      }
      const setup = Boolean(data.needsSetup);
      $('setupPanel').classList.toggle('hidden', !setup);
      $('signInPanel').classList.toggle('hidden', setup);
    }

    function bindBotForm(prefix) {
      const setup = prefix === 'setup';
      const auth = $(prefix + 'BotAuth');
      const name = $(prefix + 'BotName');
      const submit = $(prefix + 'BotAdd');
      function showMode() {
        const offline = auth.value === 'offline';
        $(prefix + 'BotLabel').textContent = offline ? '机器人游戏名' : '机器人标识';
        name.maxLength = offline ? 16 : 32;
        name.pattern = offline ? '[A-Za-z0-9_]{3,16}' : '[A-Za-z0-9_\\-]{2,32}';
        name.title = offline ? '3 至 16 位字母、数字或下划线' : '2 至 32 位字母、数字、下划线或连字符';
        $(prefix + 'BotHint').textContent = offline
          ? '游戏名由 3 至 16 位字母、数字或下划线组成。只在可信的离线服务器上使用。'
          : '只需填写本地标识。添加后，请按' + (setup ? '服务终端' : '下方列表') + '的提示前往 Microsoft 完成授权。';
      }
      auth.addEventListener('change', showMode);
      showMode();
      $(prefix + 'BotForm').addEventListener('submit', async event => {
        event.preventDefault();
        if (submit.disabled) return;
        const body = { auth: auth.value, botName: name.value.trim() };
        if (setup) body.code = $('setupCode').value.trim();
        const original = submit.textContent;
        submit.disabled = true;
        submit.textContent = '正在添加…';
        toast('');
        try {
          const result = await post(setup ? '/api/setup/bot' : '/api/admin/bots/add', body);
          name.value = '';
          if (setup) {
            $('setupCode').value = '';
            $('setupResult').textContent = result.message || '机器人已添加，连接成功后即可登录。';
            $('setupResult').classList.remove('hidden');
            await loadMe();
          } else {
            toast(result.message || '机器人已添加。');
            await loadAdminBots();
          }
        } catch (error) {
          toast(error.message);
        } finally {
          submit.disabled = false;
          submit.textContent = original;
        }
      });
    }
    bindBotForm('setup');
    bindBotForm('admin');
`

const styles = `
    /* Shared identity */
    .brand { display: flex; align-items: center; gap: 11px; min-width: 0; }
    .brand-mark { flex: 0 0 34px; width: 34px; }
    .brand-type { min-width: 0; }
    .brand-type strong { display: block; font-size: 21px; line-height: 1.35; font-weight: 750; overflow-wrap: anywhere; }
    .brand-type small { display: block; color: var(--muted); font: 600 10px/1.6 system-ui, sans-serif; letter-spacing: .18em; }
    :focus-visible { outline: 2px solid var(--gold); outline-offset: 3px; }
    input::placeholder, textarea::placeholder { color: #918f93; }
    button:not(.solid,.danger):enabled:hover { color: #fff; border-color: #615344; }
    button.solid:enabled:hover { background: #ffcf81; }
    button:enabled:active { filter: brightness(.88); }
    .toast:not(:empty) {
      position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); z-index: 150;
      background: #33291d; border: 1px solid #6a4e2d; color: #ffdeaa; border-radius: 10px;
      width: max-content; max-width: min(580px, 90vw); margin: 0; padding: 12px 20px;
      overflow-wrap: anywhere; box-shadow: 0 6px 28px #0006;
    }
    .toast:empty, #loginError:empty { display: none; }
    #loginError { color: #ffaaaa; margin: 12px 0 0; overflow-wrap: anywhere; }
    #setupResult { color: #abe4bc; overflow-wrap: anywhere; }

    /* Sign-in and first boot */
    .login {
      height: 100vh; height: 100dvh; overflow: auto; display: grid; padding: 28px;
      background: radial-gradient(ellipse at 26% 38%, #30261dc0, transparent 49%), var(--bg);
    }
    .login-frame {
      margin: auto; width: min(920px, 100%); display: grid; grid-template-columns: .94fr 1.06fr;
      border: 1px solid #3a3632; border-radius: 22px; overflow: hidden; background: var(--panel);
      box-shadow: 0 36px 80px #0005;
    }
    .login-art {
      min-height: 476px; min-width: 0; background: radial-gradient(circle at 50% 45%, #493521, #231f1b 76%);
      display: flex; flex-direction: column; justify-content: space-between; padding: 36px;
      border-right: 1px solid #453b2f;
    }
    .warehouse-art { display: block; align-self: center; width: 100%; max-width: 364px; }
    .login-caption { font-size: 14px; color: #dfc9ab; }
    .login-body { min-width: 0; align-self: center; padding: clamp(28px, 4.5vw, 56px); }
    .login-body h1 { margin: 0 0 12px; font-size: 27px; line-height: 1.3; }
    .login-body p.muted { margin: 0 0 22px; font-size: 14px; line-height: 1.8; }
    .login-body .solid { width: 100%; min-height: 45px; }
    .login-body details { margin-top: 16px; font-size: 13px; color: var(--muted); }
    .login-body summary { cursor: pointer; }
    .login-body details[open] summary { margin-bottom: 8px; }
    .login-body details p.muted { margin-bottom: 6px; }
    .login-tabs { display: flex; background: #101012; padding: 4px; gap: 4px; border: 1px solid var(--line); border-radius: 11px; margin: 24px 0; }
    .login-tabs button { flex: 1; background: transparent; color: var(--muted); border: 0; font-size: 14px; }
    .login-tabs button.active { color: var(--gold); background: #332b21; font-weight: 650; }
    .login-actions { display: flex; gap: 8px; margin-top: 14px; }
    .login-actions > .ghost { flex: 0 0 auto; }
    #loginCodeStatus { font-size: 13px; }
    .codebox {
      display: block; background: #111114; color: var(--gold); padding: 12px;
      border: 1px solid #55422c; border-radius: 8px; font: 600 15px/1.6 Consolas, monospace;
      margin: 8px 0; overflow-wrap: anywhere; user-select: all;
    }
    .bot-entry, #loginTokenPanel { display: grid; gap: 16px; }
    #loginTokenPanel details { margin: 0; }
    .bot-entry label, #loginTokenPanel label { display: grid; gap: 6px; min-width: 0; font-size: 14px; }
    .bot-entry :is(input,select), #loginTokenPanel input { min-width: 0; min-height: 43px; width: 100%; }
    .bot-entry p.muted { margin: 0; font-size: 13px; line-height: 1.6; }
    #adminBotForm { grid-template-columns: minmax(160px, .75fr) minmax(180px, 1.25fr) auto; align-items: end; gap: 12px; }
    #adminBotHint { grid-column: 1 / -1; grid-row: 2; }
    #adminBotsTable td:last-child button { margin: 2px; }
    #adminBotsTable a { color: var(--gold); }

    /* Warehouse */
    #playerMenuToggle { display: none; }
    #playerNav .navbtn:hover { background: #ffffff09; }
    #playerNav .navbtn.active { background: #33291d; color: var(--gold); box-shadow: inset 3px 0 var(--gold); font-weight: 650; }
    aside .brand { padding: 0 10px; }
    #username { font-weight: 650; color: var(--text); overflow-wrap: anywhere; }
    #logout { margin-top: 12px; width: 100%; }
    .warehouse-title, .inventory-heading { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
    .warehouse-title > div { margin-right: auto; overflow-wrap: anywhere; }
    .warehouse-title h1 { margin: 0; font-size: clamp(25px, 3vw, 31px); line-height: 1.4; }
    #heroName { font-size: 13px; }
    #owner { width: min(315px, 42%); text-overflow: ellipsis; }
    .inventory-summary {
      display: grid; grid-template-columns: 1fr 1fr 1.24fr; margin: 22px 0 0; padding: 21px 0;
      border: 1px solid var(--line); border-radius: 14px; background: linear-gradient(95deg, #232224, var(--panel));
    }
    .inventory-summary > div { min-width: 0; padding: 0 clamp(15px, 2.2vw, 32px); border-left: 1px solid #353539; }
    .inventory-summary > div:first-child { border: none; }
    .inventory-summary span { color: var(--muted); font-size: 13px; }
    .inventory-summary strong { display: block; font: 650 clamp(22px, 2.4vw, 32px)/1.45 system-ui, sans-serif; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
    .capacity strong { color: var(--gold); font-size: 17px; margin: 2px 0 7px; }
    #capacityMeter { display: block; appearance: none; width: 100%; height: 6px; border-radius: 9px; overflow: hidden; background: #414044; border: none; }
    #capacityMeter::-webkit-progress-bar { background: #414044; }
    #capacityMeter::-webkit-progress-value { background: var(--gold); }
    #capacityMeter::-moz-progress-bar { background: var(--gold); }
    #heroReserved:not(:empty) { display: block; margin-top: 8px; color: var(--gold); font-size: 13px; }
    .delivery-hint { font-size: 14px; margin: 16px 0 0; color: #e9c797; border-left: 3px solid #825b32; padding-left: 10px; }
    .delivery-hint:empty { display: none; }
    #helpDelivery { margin: 0 0 16px; }
    #inventoryView .toolbar { margin: 24px 0 12px; font-size: 14px; gap: 8px; }
    #inventoryView .toolbar button { min-height: 42px; }
    #search { flex: 1 1 220px; min-width: 180px; }
    #inventoryView .toolbar-check { padding: 0 8px; }
    #inventoryView .withdrawbar { margin-bottom: 22px; }
    #inventoryView .pick { max-width: 100%; }
    #selectedList { border-style: dashed; border-color: #403f43; background: var(--panel); padding: 6px; }
    #withdraw { min-width: 90px; }
    .inventory-heading { margin-bottom: 12px; }
    .inventory-heading h2 { font-size: 17px; margin: 0; }
    #loaded { font-size: 13px; }
    #inventory { padding: 0; background: transparent; border: 0; }
    #inventory .grid { grid-template-columns: repeat(auto-fill, minmax(88px, 1fr)); }
    #inventory .item { width: 100%; min-width: 0; border-radius: 10px; border-color: var(--line); background: var(--panel); }
    #inventory .icon { width: 100%; height: 64px; }
    #inventory .fallback { color: #cfb893; font-size: 20px; font-weight: 650; margin-bottom: 8px; }
    #inventory .name { display: block; }
    #inventory .item:hover, #inventory .item.selected { border-color: var(--gold); color: #fff; }
    #inventory .item.selected, #inventory .item.selected .icon { background: #33291d; }
    #inventory .item.selected .name { color: var(--gold); }
    #inventory .empty-state { background: var(--panel); border: 1px dashed #47464b; border-radius: 14px; padding: 36px 16px; }
    #inventory .empty-state p { margin: 0; }
    @media (max-width: 860px) {
      .app:not(.admin-mode) aside { display: grid; grid-template-columns: minmax(0,1fr) auto; align-items: center; padding: 14px; gap: 12px; border-bottom: 1px solid var(--line); }
      .app:not(.admin-mode) .brand { padding: 0; }
      .app:not(.admin-mode) #playerMenuToggle { display: block; color: var(--gold); }
      .app:not(.admin-mode):not(.player-menu-open) :is(#playerNav,.userbox) { display: none; }
      #playerNav, .userbox { grid-column: 1 / -1; }
      #playerNav { grid-template-columns: repeat(2, minmax(0,1fr)); gap: 5px; }
      .navbtn { padding: 10px 8px; font-size: 14px; }
      .userbox { padding: 10px 4px 0; }
      #inventoryView .withdrawbar { grid-template-columns: 1fr auto; }
      #selectedList { grid-column: 1 / -1; }
      .toolbar input:not([type=checkbox]), .toolbar select { min-width: 0; max-width: 100%; flex-grow: 1; }
    }
    @media (max-width: 740px) {
      .login { padding: 16px; }
      .login-frame { grid-template-columns: minmax(0,1fr); max-width: 480px; border-radius: 16px; }
      .login-art { position: relative; padding: 24px; min-height: 108px; justify-content: center; border: 0; border-bottom: 1px solid #453b2f; }
      .login-art .brand { margin-right: 94px; }
      .warehouse-art { width: 112px; position: absolute; right: 8px; }
      .login-caption { display: none; }
      .login-body { padding: 24px; }
      .login-body h1 { font-size: 23px; }
      #adminBotForm { grid-template-columns: minmax(0,1fr); }
      #adminBotHint { grid-row: auto; }
    }
    @media (max-width: 600px) {
      main { padding: 16px 14px; }
      .warehouse-title > div { width: 100%; }
      #owner { min-width: 0; flex: 1; }
      .inventory-summary { grid-template-columns: repeat(2,minmax(0,1fr)); margin-top: 16px; padding: 12px 0; }
      .inventory-summary .capacity { grid-column: 1 / -1; border: 0; margin-top: 8px; }
      .capacity strong { display: inline; margin-left: 10px; font-size: 14px; }
      #capacityMeter { margin-top: 6px; }
      #inventoryView .toolbar { margin-top: 16px; gap: 6px; }
      #inventoryView .toolbar button { flex: 1 1 auto; font-size: 13px; padding-inline: 7px; }
      #search { min-width: 140px; flex: 1 1 160px; }
      #inventory .grid { grid-template-columns: repeat(auto-fill,minmax(74px,1fr)); gap: 7px; }
      #inventory .item { padding: 5px; }
      #inventory .icon { height: 58px; }
      #adminBotsTable :is(table,tbody) { display: block; }
      #adminBotsTable thead { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); }
      #adminBotsTable tr { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); padding: 14px; border-bottom: 1px solid var(--line); gap: 8px; }
      #adminBotsTable td { padding: 0; border: 0; overflow-wrap: anywhere; }
      #adminBotsTable td:first-child { font-weight: 650; }
      #adminBotsTable td:last-child { grid-column: 1 / -1; }
    }
`

module.exports = { brand, login, botForm, client, styles }
