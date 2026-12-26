# 本地自托管（Node + SQLite，支持局域网 / EasyTier）

不依赖 Cloudflare，也不需要 `npm install` 下载任何第三方依赖：直接复用 `src/index.js` 的接口逻辑，用 Node 内置 `node:sqlite` 替代 D1，把网页和 API 跑在你自己的电脑上。

## 环境要求

- Node.js **22.13+**（推荐 Node 24 LTS，内置 `node:sqlite` 开箱可用）。

## 启动

在仓库目录下执行：

```powershell
npm start
# 或直接：node server.js
```

首次启动会自动生成强随机的 `ADMIN_PASSWORD` 和 `AUTH_SECRET`，保存到本地 `.env.local`（权限 0600，已被 `.gitignore` 忽略），并在终端打印登录地址和初始密码。

也可以在 `.env.local` 里提前自己写好（参考）：

```ini
ADMIN_USERNAME=admin
ADMIN_PASSWORD=你自己的强密码
AUTH_SECRET=64位随机十六进制字符串
# 以下可选，默认值已适合局域网与 EasyTier：
# HOST=0.0.0.0
# PORT=8787
# 仅当在网页「设置 → 自动同步」显式开启后才生效（默认关闭，仅手动）：
# SYNC_INTERVAL_MINUTES=60
# AUTO_SYNC_CHECK_SECONDS=30
```

环境变量优先级高于 `.env.local`（例如临时换端口：`$env:PORT=18788; npm start`）。

**同步默认全部手动**：启动后不会自动请求小米接口（也不会执行原先的“启动 15 秒自动同步”）。只有点击左上角菜单「立即同步」或充电页的「拉取充电统计 / 费用 / 家充桩」按钮才会访问小米。若确实需要定时自动同步，在网页「设置 → 同步状态」点击「自动同步：已关闭（点击开启）」后才会按间隔（默认 60 分钟）在后台推进；随时可关闭。Cloudflare 部署默认也没有 Cron，需要额外按 `wrangler.toml` 注释启用。

每次点击「立即同步」只推进一批（最多 4×6 个请求步），首次补历史需要多点几次；总览/设置页会显示「本轮进度」（如「行程列表 25/49 天」「待补详情 149 条」），继续点击即可，不是同步失败。

## 局域网 / EasyTier 访问

- 默认监听 `HOST=0.0.0.0`（所有 IPv4 网卡），启动横幅会列出本机所有局域网 IP 和 EasyTier 虚拟网卡 IP 对应的完整 URL。
- 本地模式会自动省略会话 Cookie 的 `Secure` 标记（只在本地启动器生效，Cloudflare 部署仍保留 `Secure`），否则浏览器在 `http://10.144.x.x` 这类非 HTTPS 内网地址下会拒存 Cookie。
- 建议只在你自己的可信内网或 EasyTier 虚拟网络里访问。**Windows 防火墙若拦截外部入站**，用管理员 PowerShell 放行 EasyTier 网段（比全网放行安全）：

  ```powershell
  New-NetFirewallRule -DisplayName "xiaomiev-local (EasyTier)" -Direction Inbound -Protocol TCP -LocalPort 8787 -RemoteAddress 10.144.144.0/24 -Action Allow -Profile Any
  ```

  若还想允许物理局域网访问，把 `-RemoteAddress` 换成你的局域网网段（如 `192.168.8.0/24`）。如果改了 `PORT`，同步改 `-LocalPort`。
- 如果只想本机 `127.0.0.1` 访问、不允许任何局域网设备连入：`$env:HOST='127.0.0.1'; npm start`。
- 注意：地图瓦片默认来自高德公网服务器，查看页面的设备仍需能访问互联网才能加载地图底图；不看地图可在「设置」中关闭地图显示。

## 数据位置与备份

- 默认数据库文件：`data/xiaomiev.db`（WAL 模式，同目录会有 `-wal` / `-shm` 临时文件，正常）。
- 小米账号凭据用 `AUTH_SECRET` 做 AES-GCM 加密后存库；`AUTH_SECRET` 丢了需要重新扫码绑定小米账号。
- 备份方法：网页「设置 → 导出全量原格式 JSON」，或停止服务后复制 `data/` 目录。
- 修改管理密码后，网页内的新密码保存在数据库 `settings` 表里，`.env.local` 里的 `ADMIN_PASSWORD` 只在首次（数据库无改密记录时）生效。

## 相对原版修复/调整的行为

1. **自动同步可选且默认关闭 / 与手动同步互斥**：`server.js` 默认不启动任何小米同步；只有数据库 `settings.auto_sync_enabled='1'` 时才检查并按间隔触发，关闭时只读本地 SQLite 设置、不访问小米。开启后由 `runExclusiveSync` 串行队列保证与手动 `/api/sync` 不并发；并等待 `worker.scheduled` 内部 `waitUntil` 的任务真正完成才释放锁。
2. **当天/近 7 天行程持续补拉**：近 7 天的 `trip/list` 每个完整同步周期都会重拉一次，新行程的详情与轨迹会自动补库；近 7 天以外且本地已有记录的老日期**不再重拉**，防止上游 365 天滚动过期后返回的空列表覆盖你攒下的历史归档。
3. **当月充电持续补拉**：当月的 `charge/month` 每个完整周期重拉一次，历史月份拉到后不再重复请求。
4. **超窗 `emptyDays` 防误标**：只有上游返回正常业务码且 `data` 明确为空数组 `[]` 时才记入 `emptyDays`；若 `data` 非数组（如 `null`）或业务 `code` 异常，则报错停止当轮并保留重试机会，不会把某天永久标记为无数据。
5. 登出接口只接受 POST；登录、改密与导出响应增加 `Cache-Control: no-store`。
6. **补齐月中空窗与车云设备注册**：`queryTripMonths` 不含未出月报的当月时，除“月报活跃日 + 近 7 天”外还会覆盖“本月 1 号到今天”的所有自然日；并补齐了原版缺失的 ICCC `loginDevice` 设备会话注册、完整 `ph`/`ssecurity` Cookie 与安卓设备请求头（修复扫码后同步报 `HTTP 401 / code=1003 在其他设备上登录`）。
7. **修复 `occurred_on` 日期索引列**：原版 `formatDate` 对 `YYYYMMDD` / `YYYYMM` 切片偏移（误输出 `2026-26-11` / `2026-26`），已修正并加月/日范围校验；`trip/track` 改从首轨迹点 `locationTrack[0].times` 提取日期，不再写 `NULL`（只影响索引列，不影响 `raw_json` 与 `biz_key`）。
8. **充电统计/费用/家充桩（手动低频只读扩展）**：充电页新增「拉取充电统计 / 费用 / 家充桩」按钮，调用 `POST /api/charge-extras/sync` 拉取小米充电月/年统计（含官方估算费用、AC/DC 拆分）、充电电价配置、公共充电订单、小米家充桩详情/电量/近一年充电会话并存入 `raw_records`；`GET /api/charge-extras` 汇总展示。**不属于自动同步**，始终需手动点击；单接口失败只记录在 `charge_extras_status.errors`，不会阻断其它项目或改动主同步游标。相关原始数据也会随全量 JSON 导出。
9. **手动同步后页面缓存失效 + 里程口径说明**：`loadViews()` 同步后会清空 `state.geo` 与轨迹缓存，避免仪表盘已更新（170 条）而行程页仍用旧详情缓存（如 21 条）的问题；行程页详情未齐时会明确显示“列表 N 条 / 详情 M 条”。里程曲线对无月报月份用已入库的 `trip/list` 每日汇总暂补（标注 `provisionalMonths`），实时尾点单独显示，并在总览列明「月报 / 行程列表 / 实时里程表」三者差额来自小米上游口径（实测 11 月月报 1988.9 km、行程合计 1993.5 km；全量行程 4036.45 km、实时里程表 4065.3 km、差 28.85 km）。手动同步单次仍只推进一批，已到 `done` 后下一轮从 `cars` 重查。
10. **首页驾驶评分汇总**：`/api/views` 新增 `drivingScores`，由全部已入库 `trip/detail.drivingPerformance` 计算各维度（安全/节能/舒适/智能/文明）均分与五项等权均分；首页 KPI 下方显示圆环 + 五条进度条，并在卡片注明样本行程数与“非官方综合分”。当前实测 170 条行程都有完整评分：安全 98.47、节能 80.57、舒适 85.81、智能 79.61、文明 97.79，五项均分 88.45。

## 运行测试

测试不访问真实小米接口（上游全部 mock），不启动子进程，直接在本进程内验证 SQLite 事务、LAN/EasyTier IP 访问、Cookie、路径安全和同步逻辑：

```powershell
npm test
```

## 与 Cloudflare 原版相同、仍需注意的点

- 非官方接口，存在风控、接口变更或失效风险；只读不控车。
- 改密/退出不会立即作废其他设备已持有的未过期 Cookie（服务端无会话撤销表）。
- 登录无应用级限流：不要直接暴露到公网（EasyTier 私网访问一般够用，别把 8787 端口映射到公网路由器）。
- 行程明细服务端只保留近 365 天、月度统计约 14 个月，尽早绑定开始同步。
