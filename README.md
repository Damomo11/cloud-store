# 云仓库 · Cloud Store

让 Mineflayer 机器人在 Minecraft Java 版服务器中管理实体仓库。玩家可以在游戏中私聊机器人存取物品，也可以在网页上查库存、选取多种物品、查看交易记录和管理组织仓库。多台机器人共用任务队列和 SQLite 账本。

| 分支 | 适合谁 |
| --- | --- |
| [main](https://github.com/Damomo11/cloud-store/tree/main) | 新部署、其他服务器、离线服，以及希望自行选择插件的服主 |
| [tslserver](https://github.com/Damomo11/cloud-store/tree/tslserver) | 延续原 TSL 服的协议、命令、运营规则和补丁 |

[游戏命令](COMMANDS.md) · [客户端 API](云仓库接入指南.md) · [配置示例](config.example.json) · [升级旧服务](#升级旧服务)

![首次打开 Web 面板时设置第一台机器人](docs/images/setup.png)

## 快速开始

需要 Node.js 22 或更高版本和一台允许机器人连接的 Java 版服务器。建议先用少量木桶在测试区确认存取流程。

1. 在项目根目录运行 `npm ci`。复制 `config.example.json` 为 `config.json`，或运行一次 `npm start` 自动生成后停服编辑。
2. 设置 `server.host`、`server.port`、`server.version` 和 `admins`。请选择下文的远程或现场模式。
3. 运行 `npm start`，打开 [本机控制台](http://127.0.0.1:8787/)。没有 Bot 账号时，终端会打印一次性设置码，有效期 15 分钟。填入设置码，选择登录方式并连接首台 Bot。过期后可重启服务获取新码。
4. 让 Bot 到达有权限打开木桶的仓库。使用远程模式时，请为每台 Bot 设好仓库的家。用管理员账号在游戏内私聊 Bot 发送 `同步仓库 8`，确认扫描范围只覆盖指定仓库。
5. 在网页选择“游戏内验证”，把页面给出的命令发到游戏聊天栏。验证成功后，网页会显示该玩家的仓库。私聊 Bot 依次试用 `存`、`查 石头`、`取 石头1`，核对实际物品和账本。

**设置码只能添加首台 Bot。** 它不会创建管理员会话。请在 `admins` 填写自己的游戏名，进服后再进行网页验证。管理员可以在“管理面板 → 机器人账号”添加、停用或移除其他 Bot。

## 选择存取方式

支持带注释的 JSON。下面两份配置可以直接使用，请先替换地址和管理员名。启动时只在内存中补全默认值，保留文件格式和注释。修改配置后重启生效。

### 有传送插件的服务器

默认用 `/home` 回仓、`/tpa` 请求前往收货玩家处、`/msg` 私聊。玩家接受传送后，按私聊提示交付物品。模板中的 `{player}` 是目标游戏名，`{message}` 是正文。以下示例使用有名称的家和 `/tell` 私聊。

```json
{
  "server": { "host": "mc.example.org", "port": 25565, "version": "1.21.11" },
  "admins": ["Alex"],
  "web": { "title": "海岛仓库" },
  "commands": {
    "home": "/home warehouse",
    "tpa": "/tpa {player}",
    "tpaccept": "/tpaccept {player}",
    "tpacancel": "/tpacancel",
    "msg": "/tell {player} {message}"
  }
}
```

不支持定向接受或取消的插件，可分别把 `tpaccept`、`tpacancel` 设为 `""`。自动接受只对匹配到的在线管理员传送请求生效。默认识别原版私聊、`[Alex -> me] 消息` 和常见公屏格式。自定义聊天格式可参考 [解析器](src/serverChat.js) 和 [测试用例](test/server-chat.test.js)。

### 无传送插件的服务器

将 `home` 和 `tpa` **同时设为空字符串**。首次同步以 Bot 当前位置为中心，后续交付时需要在已登记、当前已加载的木桶附近，默认范围为 8 格。玩家要跟随 Bot，保持在 3 格内。存入时直接把物品丢到 Bot 脚下。取货人离开或身份无法确认时，Bot 会停止丢出物品。

```json
{
  "server": { "host": "127.0.0.1", "port": 25565, "version": "1.21.11" },
  "admins": ["Alex"],
  "commands": { "home": "", "tpa": "" }
}
```

## 登录和账号管理

两种存取方式都可以搭配 Microsoft 或离线账号。Bot 账号保存在 `data/cloud-store.sqlite`，登录信息无需写入 `config.json`。

| 模式 | 需要提供 | 首次连接 |
| --- | --- | --- |
| Microsoft | 本地标识，例如 `Warehouse01` | 按终端或管理员面板的提示打开微软验证页面，输入设备码。真实游戏名由微软返回，每个账号的缓存独立存放在 `auth-cache/` |
| 离线 | 3–16 位字母、数字或下划线组成的游戏名 | 以该名字直接连接允许离线登录的服务器。不会发起微软授权，也不会自动代发插件的 `/login` 或 `/register` |

**离线服要由服务器验证玩家身份。** 否则他人可以使用相同游戏名。建议使用可信代理或登录插件，限制未验证玩家发言和操作。通用版默认按服务端提供的 UUID 区分玩家，禁止同名离线与正版身份自动合账。请为不同服务器使用独立的数据库和运行目录。

无浏览器时可在项目目录运行 `npm run bots` 使用交互菜单，或直接执行以下命令。命令行修改在服务下次启动时生效，Web 管理页修改可即时生效。若关闭 `web.enabled`，请先从命令行添加 Bot。

```bash
npm run bots -- list
npm run bots -- add offline StoreBot
npm run bots -- add microsoft Warehouse01
npm run bots -- remove Warehouse01
```

移除账号会保留历史账本和本地缓存。不要公开数据库、授权缓存、设置码、设备码或未脱敏的日志。

## 常用选项

完整默认值见 [src/config.js](src/config.js)。示例中的点号表示嵌套对象。

| 配置项 | 默认值 | 作用 |
| --- | --- | --- |
| `server.version` | `1.21.11` | 指定连接和物品目录版本。只有选择 `26.3` 才加载实验性 Via 兼容层，其他版本受 Mineflayer 及协议数据支持范围限制 |
| `web.host` / `web.port` | `127.0.0.1` / `8787` | 默认仅本机可访问。公网部署建议通过 HTTPS 反向代理，设置 `web.dashboardUrl`，只在可信代理后启用 `web.trustProxy` |
| `web.title` | 云仓库 | 登录页、侧栏和浏览器标题 |
| `storage.autoRegister` | `true` | 在普通模式下首次存入或登录网页时自动创建个人仓库 |
| `storage.defaultQuotaSlots` / `storage.defaultCustomWarehouseQuotaSlots` | 各 270 格 | 个人和组织额度分开计算，可按仓库覆盖 |
| `warehouse.defaultSyncRadius` | 30 格 | 同步扫描半径。默认只登记木桶，未确认归属的物品进入暂存仓，历史账本内部名为 `momo` |
| `craft.enabled` | `true` | 使用已有材料合成。大配方需要附近可达的工作台，也可指定 `craft.table` |
| `timing.teleportRequestTimeoutMs` | 15000 | 传送等待时间，单位为毫秒 |
| `debugChat` / `debugRawChat` / `traceLog.enabled` | `false` | 按需开启聊天或存取排查日志 |

以下扩展默认关闭。启用前请确认服务器具备对应功能。

- `warehouse.quickShulkerExtractionEnabled` 需要能在背包内打开潜影盒的插件。也可按仓库单独设置。
- `timing.servux.enabled` 开启 Servux 读桶，`travel.cushion.enabled` 开启坐垫移动。默认使用普通寻路和开桶。
- `resourcePack.autoAccept` 和 `resourcePack.loadLanguage` 分别控制接受资源包及下载解析语言文件。只为信任的服务器开启。
- `features.subscriptions`、`features.referrals` 和 `features.dailyTasks` 分别开启订阅、邀请奖励和特定菜单格式的每日任务。普通模式直接使用配置额度，无需经济插件或外部对时。
- `features.mods` 开启下载页。把文件放入 `data/mods/` 并在 `web.mods` 登记，例如 `[{"id":"helper","name":"仓库助手","fileName":"helper.jar"}]`。
- `features.botPlatform` 开启外部 Bot 平台入口，需要设置 `web.botPlatformUrl` 并通过 `web.botPlatformSsoSecretFile` 提供双方共享的密钥。

## 升级旧服务

- **原 TSL 部署**请先让运行目录跟踪 `tslserver`，避免热重载从 `main` 拉取通用版。工作区干净时可运行 `git fetch origin` 和 `git switch tslserver`，再用 `git branch -vv` 核对跟踪分支。
- **迁移到通用版**前请停服，备份 `config.json`、`data/` 和 `auth-cache/`。同一服务器的旧数据库会沿用已有账号、标识和缓存路径，旧记录按 Microsoft 账号迁移。
- 如果账号只在旧配置中，数据库还没有账号，可在替换配置前运行 `npm run bots -- import`，或用 `npm run bots -- import path/to/old.json` 指定文件。确认登录后移除旧配置中的 `bots` 及 `server` 的账号字段。启动时这些字段会被忽略。
- 旧配置显式填写的命令和插件开关仍会生效。请检查服务器版本、传送模板、额度和权限。通用版不再附带旧服的附魔、药水和效果映射文件。已有的 `data/server-*.json` 仍会被读取，换服时请使用独立目录。

## 管理与开发

安装后运行 `npm run check` 做语法检查，`npm test` 运行回归测试。离线启动测试使用回环地址、临时数据库和本地协议模拟服，不需要微软账号。其他文档包括 [合成](docs/crafting.md)、[寻路](docs/pathfinder.md) 和 [库存接口](docs/hub-inventory-query.md)。

### 备用 Python 面板

旧的 Python 面板仍然保留，作为备用排查工具；日常不需要单独映射 8765 端口。

用户库存看板：

```bash
npm run dashboard
```

管理员本地查看器：

```bash
python data/warehouse_viewer.py
```
