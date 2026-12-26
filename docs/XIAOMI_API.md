# 小米汽车接口与数据说明（权威维护文档）

> **本文件是仓库内唯一权威的小米汽车接口与数据说明文档，随代码持续维护。**
> 每次新增/调整取数接口、请求参数、字段映射、D1 表结构或同步策略时，必须同步更新本文件。
> 协议事实来自对自有账号数据的实测与公开资料核对，仅记录协议事实与字段含义，用于个人数据管理。
> 凭据、令牌、车牌、VIN、坐标等敏感信息绝不写入本文件。

## 1. 登录与授权链路（小米 Passport）

| 步骤 | 接口 | 说明 |
|---|---|---|
| 二维码 | `GET https://account.xiaomi.com/longPolling/loginUrl` | 参数 `_qrsize=480`、`qs=?sid=iccc_app_api&_json=true`、`callback=https://mobile.iccc.xiaomiev.com/mobile/sts`、`sid=iccc_app_api`、`_locale=zh_CN`、`_dc=<ms>`；Cookie `deviceId=<uuid>`；返回 `lp` / `loginUrl` / `qr` / `timeout` |
| 长轮询 | `GET <lp>` | 返回 `location`；再请求 location 取 `Set-Cookie` 中的 `iccc_app_api_serviceToken`、`cUserId` 等 |
| 续期 | `GET https://account.xiaomi.com/pass/serviceLogin` | `_json=true&appName=com.mi.car.mobile&sid=iccc_app_api&_locale=zh_CN`，Cookie `passToken=...;userId=...;deviceId=...` |
| 设备列表 | `POST https://account.xiaomi.com/v3/device/user/list` | `userId/page=1/pageSize=20/_locale=zh_CN`；扫码后选择登录设备 |

**关键坑**：
- 扫码后若未完成设备确认，`passToken` 刷新得到的 `serviceToken` 仍可调用业务接口，但必须把 `cUserId` 设为账号绑定后的 `xiaomiUserId`（长 ID），而不是 `passToken` 里的短数字 `uid`，否则全部业务接口返回 HTTP 401。
- 其他端再次扫码登录会顶掉 `passToken`；此时续期会失败，但现有 `serviceToken` 仍可能有效。同步引擎在续期失败时保留现有凭据继续尝试业务接口，只有接口明确返回 401 才提示重新扫码。

## 2. 小米 ICCC 业务接口（均为 POST + JSON）

Base：`https://mobile.iccc.xiaomiev.com/mobile`
鉴权头：`Cookie: serviceToken=<token>;cUserId=<xiaomiUserId>;ph=<iccc_app_api_ph>[;slh=<iccc_app_api_slh>];ssecurity=<ssecurity>`、`User-Agent: okhttp/3.14.9`、`request-source: app`、`mobileid: <uuid>`、`deviceostype: android`、`devicevendor: Xiaomi`、`devicemodel: 25128PNA1C`、`deviceappversion: 2.3.25`、`deviceappversioncode: 26040914` 等安卓设备头。

> **关键：先注册车云设备会话**：首次调用车辆/行程等业务接口前，必须先 `POST /clientbusiness/IcccUserDeviceService/loginDevice`（请求体含 `infoBoxGroups:["interact","notice","car","chosen"]` 与 `deviceAppVersion/deviceModel/deviceOsType/deviceOsVersion/deviceVendor`）。若跳过 `loginDevice` 或缺少 `ph`/`ssecurity` Cookie 与安卓 `device*` 请求头（尤其使用 iOS UA 搭配 `an_` 设备号），`getUserCarListV3` 会返回 HTTP 401 `{"code":1003,"message":"…在其他设备上登录"}`。项目已在扫码成功回调与每轮同步 `cars` 阶段自动调用 `loginDevice`。

| 能力 | 路径 | 请求体 | 响应要点 |
|---|---|---|---|
| 车辆列表 | `/clientbusiness/IcccUserAuthService/getUserCarListV3` | `{"viewList":["SIDE_VIEW_DARK","TOP_VIEW_DARK","OBLIQUE_VIEW_HALF","SIDE_VIEW_DARK_HD"]}` | `data.ownCarList[]`、`data.authorizedCarList[]`；`vid` 需由 `encodeVin` 做 Base64 解码获得（`carId` 为 null、`vin` 为空） |
| 有数据的月份 | `/trip/queryTripMonths` | `{"vid":"..."}` | `data.list=[{"year":"2025","months":["10","11","12"]},...]` |
| 月度统计 | `/trip/queryMonthStats` | `{"vid":"...","month":"YYYYMM"}` | `commonStats`（月里程/活跃天数）、`dayStats.dayMileages`（每日里程）、`energyStats`、`adStats`、`pilotStats` 等 |
| 行程数据页 | `/trip/dataPage` | `{"vid":"..."}` | `stat`（绑定天数/总里程/车型）、`energyStat`（排名/能耗）、`noaStat`（智驾占比）、`sharePoster` |
| 行程列表 | `/trip/list` | `{"vid":"...","direction":1,"beginDate":"YYYYMMDD"}` | `data=[]` 或 `[{"dayStr":"YYYYMMDD","summary":{...},"carTripList":[{tripId,drivingMileage,drivingDuration,startLocation,endLocation,tripStartTime,tripEndTime,...}]}]` |
| 行程详情 | `/trip/detail` | `{"vid":"...","tripId":"..."}` | 经纬度、平均/最高车速、驾驶评分、能耗、NOA 里程等 |
| 行程轨迹 | `/trip/track` | `{"vid":"...","tripId":"..."}` | 轨迹点数组 |
| 充电月份 | `/data-stats/charging/queryMonths` | `{"vid":"..."}` | `beginYear/endYear/beginMonth/endMonth` |
| 充电记录 | `/data-stats/charging/chargeList` | `{"vid":"...","direction":1,"beginMonth":"YYYYMM"}` | `data=[{"month":"YYYYMM","count":4,"totalEnergy":"254.7","list":[{startTime,energy,type,duration,batteryEnergy,chargeId}]}]`；一次可返回多个月份 |
| 停车位 | `/datasync/widget/parking-spot/query` | `{"vid":"..."}` | `data.parkingSpotNumber` |
| 实时车况 | `/clientbusiness/IcccCarControlService/refreshResults` | `{"vid":"...","iids":["7.2.1",...]}` | `data.iids=[{iid,value,timestamp}]` |
| 哨兵事件 | `/mobile/sentry/eventTotal`、`/eventList`、`/download` | — | 需额外设备权限，未纳入本项目 |

### 2.1 充电统计、费用与家充桩（只读扩展，手动低频拉取）

以下接口均为 POST + JSON，走同一 `mobile.iccc.xiaomiev.com` 会话；`pile-*` 等接口的 body 需带 `deviceAppVersion/deviceModel/deviceOsType/deviceOsVersion/deviceVendor`（当前与 `ICCC_DEVICE` 一致）。本项目的 `loginDevice` 已在开头调用。**这些接口不由每小时主同步触发**，只由充电页按钮/`POST /api/charge-extras/sync` 触发；主游标 `sync_cursor` 不动，进度/结果保存在 `sync_state['charge_extras_status']`。

| 能力 | 路径（相对 `/mobile`） | 请求体 | 响应要点 |
|---|---|---|---|
| 充电月度统计 | `/data-stats/charging/queryMonthStats` | `{"vid","month":"YYYYMM"}` | `data.totalChargeEnergy`（kWh）、`totalPrice`（元，官方估算）、`totalAcEnergy`、`totalDcEnergy`、`dayDetails:[{day,acEnergy,dcEnergy}]` |
| 充电年度统计 | `/data-stats/charging/queryYearStats` | `{"vid","year":"YYYY"}` | `data.totalChargeEnergy`、`totalPrice`、`totalAcEnergy`、`totalDcEnergy`、`monthDetails:[{month,acEnergy,dcEnergy}]` |
| 充电电价配置 | `/data-stats/charging/chargePrice` | `{"vid"}` | `defaultAcPrice/defaultDcPrice/useCustomAcPrice/useCustomDcPrice/customAcPrice/customDcPrice` |
| 小米家充桩列表 | `/charging/pri/info/pile-list` | `{...deviceBody}` | `data.piles:[{equipmentId,name,onlineStatus,bindStatus,upgrade}]` |
| 家充桩详情 | `/charging/pri/info/pile-info` | `{...deviceBody,equipmentId}` | `equipmentModel/firmwareVersion/equipmentStatus/signalLevel/chargingPower/clockCharge.status` |
| 家充桩电量统计 | `/charging/pri/info/charging-statistics` | `{...deviceBody,equipmentId,time(ms)}` | `monthChargingQuantity`、`yearChargingQuantity`（kWh） |
| 家充桩充电历史 | `/charging/pri/info/charging-history` | `{...deviceBody,equipmentId,startTime(ms),endTime(ms)}` | `data.list:[{tradeId,chargingStartTime,chargingEndTime,chargingQuantity,time(分钟),errorCode}]`；`chargingEndTime-startTime` 为插枪窗口，`time` 为实际充电分钟 |
| 家充桩绑定车辆 | `/charging/pri/info/car-list` | `{...deviceBody,equipmentId}` | `data.carList:[{vid,vin,name,carPlate,status}]` |
| 公共充电订单 | `/charging/v2/pub/app/orderList` | `{...deviceBody,pageNum,pageSize}` | `data.list:[{orderId,stationName,createTime,energy,fee,orderStatus,points.pointsCount,card.cardDeductAmount}]`；`orderStatus=50` 正常完成，`60` 取消/零电量（参考实现约定，待更多样本核对） |

同步细节：取出已存的 `queryChargeMonths` 范围；历史月份/年份已有记录则跳过，当月/当年重拉；家充桩充电历史取近 365 天；公共订单每页 50 条、最多 20 页，遇到不足一页或没有新订单即停。单个接口返回非 `0/200` 业务码或异常时记录到 `charge_extras_status.errors` 并继续其它项目；认证失效才终止本轮。

`refreshResults` 的 `iid` 字段字典（本项目 `REFRESH_IIDS`，实测 24 项均有返回，并与公开逆向项目交叉核对）：

| iid | 含义 | 值域 / 单位 | 前端用途 |
|---|---|---|---|
| `4.4.1` | 剩余电量 | % | 总览 / 车况 |
| `4.4.3` | 预估续航 | km | 总览 / 车况 |
| `13.2.1` | 累计总里程 | km | 总览 / 车况 / 里程曲线末段锚点 |
| `13.3.1` | 当前车速 | km/h | 车况 |
| `13.6.1` | 档位 | 0=P 1=R 2=N 3=D | 车况 |
| `7.2.1` | 车内温度 | °C | 总览 / 车况 |
| `7.2.3` | 空调目标温度 | °C | 总览 / 车况（注意：不是车外温度） |
| `7.1.1` | 空调开关 | 0=关 1=开 | 车况 |
| `7.1.4` | 空调除霜状态 | 0=关 1=开 | 车况 |
| `7.7.13` | 空调极速制冷状态 | 0=关 1=开 | 车况 |
| `7.7.12` | 空调极速制热状态 | 0=关 1=开 | 车况 |
| `2.1.3` | 车门锁状态 | 1=解锁 2=锁定 | 车况 |
| `2.8.3` | 电动后备箱状态 | 0=关 6=开（2/3=关闭中/停，5=开启中） | 车况 |
| `5.1.1` / `5.2.1` / `5.3.1` / `5.4.1` | 主驾/副驾/左后/右后车窗位置 | %（0=全关） | 车况 |
| `9.1.1` / `9.2.1` / `9.3.1` / `9.4.1` | 主驾/副驾/左后/右后胎压 | 随 `9.5.1` 单位 | 车况（统一换算为 kPa 展示） |
| `9.5.1` | 胎压单位 | 0=KPA 1=BAR 2=PSI（实测返回 `292` 即 kPa，另兼容 Pa 量级 `292000`） | 胎压换算（`status.tireKpa`，BAR×100、PSI×6.894757） |
| `13.11.4` | 远程启动状态 | 0=未启动 1=已启动 | 车况 |
| `13.11.5` | 上次远程启动时间 | 毫秒时间戳 | 车况 |

> 已弃用：`4.2.2` 曾被旧版误映射为「档位」；其语义未确证（实测与 `13.6.1` 同值 0），按「宁缺毋滥」原则不再请求、不展示。GPS 坐标（`13.1.8` / `13.1.9` / `13.1.10`）属位置隐私且当前页面无地图展示场景，亦不纳入车况页。

## 3. 数据可用性实测

| 数据 | 实测结果 | 实现策略 |
|---|---|---|
| 车辆信息 | 可获取车型、车牌与车辆图片 | 必须 |
| 逐月统计 | 覆盖历史多个自然月，含每日里程、能耗、智驾；实测 `queryTripMonths` 与 `queryMonthStats` 仅可查最近约 14 个月，更早月份返回空 | 核心数据源，全量补拉（已入库数据长期归档保留） |
| 充电记录 | 每次含电量、时长、交直流、时间，可跨月批量返回 | 核心数据源，全量补拉 |
| 行程明细 | 服务端滚动清理：`trip/list`、`trip/detail`、`trip/track` 仅保留最近 365 天（更早日期返回 `code 200, data []`；`direction` 仅接受 `1`）；月度统计 `queryMonthStats` 可查约 14 个月 | 按活跃日增量补拉列表，再逐条补详情与轨迹；超出 365 天且已确认无明细的活跃日记入游标永久跳过 |
| 实时车况 | 电量、续航、总里程、车速、档位、座舱空调、门锁/后备箱、四车窗、四轮胎压、远程启动（共 24 项 iid） | 每次同步刷新 |
| 当月月报 | `queryTripMonths` 不含当月；直接请求 `queryMonthStats` 当月时 `commonStats` / `dayStats` 均为 `null`（月报未生成） | 里程曲线缺月报的月份用 `trip/list` 的 `summary.dayDrivingMileage` 暂补；末段仍以实时总里程 `13.2.1` 锚定 |
| 哨兵/AI 助手 | 需额外权限或外部 AI 服务 | 暂不实现 |

## 4. 常见字段与单位（小米原格式，不转换入库）

| 字段 | 所在对象 | 含义 | 单位 |
|---|---|---|---|
| `drivingMileage` | `carTripList[]` | 单次行程里程 | 米（展示时 /1000 转 km） |
| `drivingDuration` | `carTripList[]` | 单次行程时长 | 毫秒（展示时 /60000 转分钟） |
| `tripStartTime` / `startTime` | 行程 / 充电 | 时间戳 | `trip/list` 为毫秒 Unix 时间；`trip/detail` 的 `tripStartTime`/`tripEndTime` 为 `"YYYY-MM-DD HH:mm:ss"` 字符串（本地时间），前端需兼容两种格式 |
| `energy` | 充电记录 | 充电电量 | kWh |
| `batteryEnergy` | 充电记录 | 进入电池的电量 | kWh |
| `duration` | 充电记录 | 充电时长 | 秒（展示时 /60 转分钟） |
| `type` | 充电记录 | 交直流类型 | `DC` 快充 / 其他慢充 |
| `monthMileage` | `commonStats` | 月里程 | km |
| `dayMileages[].date` | `dayStats` | 活跃日期 | `YYYYMMDD` |
| `dayMileages[].mileage` | `dayStats` | 当日里程 | km（>0 视为活跃日） |

## 5. 本地存储映射（D1 `raw_records`）

每条小米接口返回对象存一行 `raw_json`（完整原始 JSON，不裁剪字段），`source` 与主键规则如下：

| `source` | 来源接口 / 粒度 | `biz_key` 规则 | `occurred_on` |
|---|---|---|---|
| `getUserCarListV3` | 车辆列表，每辆车一行 | 解码后的 `vid` / `carPlate` / `carName` | — |
| `queryTripMonths` | 月份目录，一份 | `catalog` | — |
| `queryMonthStats` | 月度统计，每月一行 | `month`（`YYYYMM`） | `YYYY-MM` |
| `trip/dataPage` | 总览统计，一份 | `summary` | — |
| `trip/list` | 逐日行程列表，每日一行 | `dayStr` / `tripId` | `YYYY-MM-DD` |
| `trip/detail` | 单次行程详情（含起终点经纬度、评分、能耗、NOA） | `tripId` | 由时间戳推导 |
| `trip/track` | 单次行程 GPS 轨迹点（`locationTrack[]`） | `tripId` | 轨迹点 `locationTrack[0].times`（`YYYY-MM-DD HH:mm:ss` 取日期部分） |
| `queryChargeMonths` | 充电月份范围，一份 | `months` | — |
| `charge/month` | 月度充电汇总 | `month` | `YYYY-MM` |
| `charge/record` | 单次充电记录 | `chargeId` 或 `startTime_energy` | `YYYY-MM-DD` |
| `parking-spot` | 停车位，一份 | `parking` | — |
| `refreshResults` | 实时车况快照，一份 | `latest` | — |
| `charge/month-stats` | 充电月度统计（电量/费用/AC-DC 拆分/日明细） | `month`（`YYYYMM`） | `YYYY-MM` |
| `charge/year-stats` | 充电年度统计 | `year`（`YYYY`） | `YYYY-01` |
| `charge/price` | 充电电价配置，一份 | `config` | — |
| `charge/public-order` | 公共充电订单，每单一行 | `orderId` | `createTime` |
| `charging/pile` | 小米家充桩列表项 | `equipmentId` | — |
| `charging/pile-info` | 家充桩详情（附加 equipmentId 包装存 raw_json） | `equipmentId` | — |
| `charging/pile-stats` | 家充桩月/年电量快照（按天一行） | `equipmentId:YYYYMMDD` | `YYYY-MM-DD` |
| `charging/pile-history` | 家充桩充电会话（每会话一行） | `equipmentId:tradeId` | `chargingStartTime` 日期 |
| `charging/pile-cars` | 家充桩绑定车辆 | `equipmentId:vid/vin/name` | — |

唯一约束 `(source, biz_key)`，UPSERT 幂等去重。业务视图 `/api/views` 全部由原始 JSON 即时重算，不落衍生表；`/api/export` 可按原格式全量导出备份。

## 6. 同步策略（游标 `sync_cursor`）

单次请求受 Workers Free 限制（10ms CPU / 50 子请求），按 9 阶段游标分步推进，每步最多 `SYNC_BATCH=6` 个子请求：

1. `cars` 车辆列表 → 解码 `vid`
2. `months` 月份目录 → 展开为 `YYYYMM`
3. `month_stats` 逐月补拉月度统计 → 从 `dayStats.dayMileages` 提取活跃日
4. `data_page` 总览统计 + 停车位
5. `charge_months` 充电月份范围
6. `charges` 逐月补拉充电记录（按 `charge/month` 去重）
7. `status` 实时车况快照
8. `trip_days` 按活跃日 + 近 7 天逐日补拉行程列表，收集 `pendingTrips`
9. `details` 逐条补拉缺失的行程详情与轨迹 → 回到 `cars` 做增量检查

自动同步默认关闭：`settings.auto_sync_enabled` 默认为不存在（视为关闭）；本地启动器只在设置中显式开启后才按 `SYNC_INTERVAL_MINUTES`（默认 60 分钟）触发，关闭时只读本地 SQLite 设置、不访问小米。Cloudflare 默认配置（`wrangler.toml`）不包含 `[triggers] crons`，且即使额外触发 `scheduled`，也会先检查该设置，未开启就直接返回；手动 `POST /api/sync` 始终可用，每次最多推进 4 个 syncStep（每步最多 `SYNC_BATCH=6` 个请求步）并返回当前游标，首次补历史需多次点击；前端会显示行程列表/待补详情进度。

**充电扩展同步（不属于主同步游标）**：`POST /api/charge-extras/sync`（本地模式与主同步共用 `runExclusiveSync` 串行队列）→ `syncChargeExtras()`；`GET /api/charge-extras` 返回合并视图；本地启动器把结果写入 `sync_state['charge_extras_status']`。调用次数受控：历史月份/年份已有记录则跳过，当月/当年统计、电价配置和家充桩列表每次重拉，家充桩历史近 365 天，公共订单分页上限 20×50。前端在充电页手动点按钮触发，不自动轮询，也不受「自动同步」设置影响。

**累计里程曲线（`/api/views` 的 `mileage`）**：优先用 `queryMonthStats.dayStats.dayMileages` 的月报每日里程（km）逐日累加；对还没有月报、但已入库 `trip/list` 的月份，用每日 `summary.dayDrivingMileage`（米→km）暂补并记入 `provisionalMonths`，不改写原始记录。接口返回 `{ points: [[YYYY-MM-DD, 累计km]], statsThrough, current, today, tail, provisionalMonths, tripKm, tripCount }`；前端用 SVG 折线图展示，`tail` 以虚线连接到今日实时总里程（即使补齐后的最后一天就是今天，当日同 x 的尾点仍保留）。注意小米三套数字口径并不完全一致：月报 `commonStats.monthMileage`、行程列表/详情合计、实时里程表 `13.2.1` 可能有差额（例如未计入行程记录的短距离移动、月报更新时间差）；前端分别展示并说明，不能把差额直接当成“当月未汇总”或漏同步。游标新增 `lastOk` 记录最近一次成功同步时间（失败不覆盖），页面「最后同步」优先展示 `lastOk || lastRun`。

**首页驾驶评分汇总（`/api/views` 的 `drivingScores`）**：后台用 `json_extract(raw_json,'$.drivingPerformance')` 读取全部 `trip/detail`，仅统计 `score` 为 0~100 数值的条目（同一行程内同名维度去重），按行程分别累计再求算术平均；返回 `{ detailCount, tripCount, overallAvg, items:[{item,avg,count,min,max}] }`。`tripCount` 为至少含一个有效分项的行程数，`overallAvg` 为所有有效分项等权平均（五项均分），并非小米官方综合分；固定维度顺序为安全、节能、舒适、智能、文明，缺评分详情不参与均值。首页总览卡片据此渲染五项进度条和综合均分圆环。

**行程之最（前端 `/api/extremes`）**：基于全部 `trip/detail` 用 SQL `json_extract` 仅取起止时间、里程、时长、均速、最高速与起终点，计算单次最远 / 最近 / 最久 / 最短、最早 / 最晚出发与抵达（时刻 HH:mm，非日期）、最高速度、最快 / 最慢均速，并返回对应 `tripId` 供点击跳转行程。最高速度仅统计里程 ≥ 10 km 的行程，过滤短途 GPS 瞬时跳变（无符合条件行程时回退全量）。

**地图渲染（前端 `/api/geo`）**：从 `trip/detail` 提取起终点经纬度与驾驶评分/能耗，从 `trip/track` 的 `locationTrack[]` 提取 GPS 轨迹点（足迹总览按 step=4 抽稀，行程详情按 `tripId` 取全量点）。注意：`trip/detail` 的起终点经纬度与轨迹首尾点存在数百米偏差，地图起终点标记实际取轨迹首尾点；两者都可点击显示地点名称。小米个别行程经纬度返回字符串 `'null'`，需在接口层过滤为 `null`。地图引擎默认 Leaflet + 高德公开瓦片（免 Key）；可选高德官方 JS API 2.0（Key 与安全密钥来自 Worker Secret `AMAP_KEY` / `AMAP_SECURITY_CODE`），设置页 `map_enabled` / `map_provider` 可开关与切换，关闭则不渲染地图。

**已入库但原版未展示的字段**：`queryMonthStats` 的 `noaStats`（`adMileage/adDuration/hnoaMileage/cnoaMileage/basicPilotMileage` 及占比、`apaCnt/avpCnt`）、`energyStats` 的驱动/温控/设备/其他能耗占比与燃油字段、`dayStats.maxTripDuration`；`trip/detail` 的 `totalPowerConsumption`、`idlePowerConsumption`、`lccAccMileage/Duration/Percent`、`noaDuration/Percent`、`noaMileagePercent`、`elecMileagePercent/hybridMileagePercent`；`getUserCarListV3` 的 `otaVersion/version/coldTirePressure/hasRemoteControlPermission/hasCarPositionPermission`。能效页/行程详情/车况页已展示这些字段；`/api/geo` 的详情投影已补上相应行程字段。

## 7. 维护约定

- 本文件随代码一起提交到 git，保持唯一权威；`README.md` 链接到本文件。
- 变更 `src/constants.js`、`src/xiaomi.js`、`src/store.js`、`src/sync.js`、`src/index.js` 中任一接口、参数、iid、字段单位、`source` 映射或 `/api/geo` 字段时，**同一提交内更新本文件**。
- 小米接口变更或风控导致失效时，先更新本文件的实测记录，再调整代码。
- 本文件只写协议与字段事实，不写任何 token、密码、车牌、VIN、坐标或个人身份信息。
