# TSL Hub 库存与建筑查询

旧版 `/api/inventory` 和 `/api/action/withdraw/plan` 保持兼容。所有新接口沿用登录会话和仓库访问权限检查；数量查询不预留、扣账、合成或取货。

- `GET /api/inventory?owner=…&view=summary` 返回 `format: 2` 的物品列表，按指纹汇总 `loose` 和 `boxed`，只附带名称、别名、附魔、耐久等轻量展示信息。完整容器组件和槽位留在服务端。数量按扣除有效预留后的可用库存计算。
- 携带上次 `revision` 为 `since`：没有变化时返回 `unchanged: true`；服务器保留该玩家和仓库的基线时，只返回 `delta: true`、`baseRevision`、变化的 `items` 和删除的 `removed`。缓存缺失、重启或不同基线返回完整摘要；客户端必须校验基线及仓库后再合并。服务端最多保留 32 个玩家/仓库基线。
- `POST /api/inventory/query`：`{ "ownerUuid": "…", "items": [{ "item": "minecraft:stone", "amount": 64 }] }`。每次 1–512 项，返回需求、已覆盖数量和缺口，不返回整仓 NBT、实物桶位或合成配方。复用实际取货的源选择、预留和组织补取规则，盒内覆盖按物品件数计算。
- `POST /api/inventory/details`：`{ "ownerUuid": "…", "itemKeys": ["…"] }`。每次最多 16 项，只能读取本仓库物品及本仓库盒内物品，返回完整原版展示数据、盒内预览及 `detailsVersion`。详情缓存按该版本失效。

建筑页普通刷新使用数量接口；玩家点击合成后再使用原有取货规划接口获取完整配方。摘要不是取货承诺，下单时仍重新核对与预留。

回归：`node --test test/web-inventory-query.test.js test/web-withdraw-shortage.test.js test/shortage-planner.test.js test/web-own-active.test.js test/web-shulker-bulk-view.test.js`。
