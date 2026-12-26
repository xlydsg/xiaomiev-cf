// xiaomiev-cf · Cloudflare Worker 入口
import { qrInit, qrPoll, loginDevice } from './xiaomi.js';
import { loadAuth, saveAuth, getState, setState } from './store.js';
import { syncStep } from './sync.js';
import { signSession, verifySession, sha256Hex } from './crypto.js';
import { syncChargeExtras, loadChargeExtrasView } from './chargeExtras.js';

const SESSION_COOKIE = 'evv_session';
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});
const err = (msg, status = 400) => json({ error: String(msg) }, status);

async function authed(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
  return verifySession(env.AUTH_SECRET, m?.[1] || '');
}

// 本地 HTTP（局域网 / EasyTier 内网 IP）下浏览器会拒绝带 Secure 的 Cookie；
// 仅当本地启动器显式传入 LOCAL_HTTP='1' 时省略 Secure，Cloudflare 部署默认仍带 Secure。
const cookieBase = env => `HttpOnly;${env?.LOCAL_HTTP === '1' ? '' : ' Secure;'} SameSite=Lax; Path=/`;
const clearCookie = env => `${SESSION_COOKIE}=; ${cookieBase(env)}; Max-Age=0`;
const setCookie = (env, token) => `${SESSION_COOKIE}=${token}; ${cookieBase(env)}; Max-Age=604800`;

// 自动同步必须由用户在设置里显式开启；没有该设置行时一律视为关闭（仅手动同步）。
async function isAutoSyncEnabled(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key='auto_sync_enabled'").first();
  return row?.value === '1';
}

// 首页驾驶评分汇总：对已入库 trip/detail 的 drivingPerformance 分项取算术平均。
// 仅接受 0~100 的数值；同一行程重复项不重复计权，不编造缺失项。
const DRIVING_SCORE_ITEMS = ['安全', '节能', '舒适', '智能', '文明'];
function summarizeDrivingScores(rows) {
  const dimensions = new Map();
  let detailCount = 0, tripCount = 0, totalSum = 0, totalCount = 0;
  for (const row of rows || []) {
    detailCount++;
    let perf = row?.perf;
    if (typeof perf === 'string') {
      try { perf = JSON.parse(perf); } catch { perf = null; }
    }
    if (!Array.isArray(perf)) continue;
    const seen = new Set();
    let used = false;
    for (const x of perf) {
      const name = String(x?.item ?? '').trim();
      const score = Number(x?.score);
      if (!name || seen.has(name) || x?.score == null || x?.score === '' || !Number.isFinite(score) || score < 0 || score > 100) continue;
      seen.add(name);
      used = true;
      let dim = dimensions.get(name);
      if (!dim) { dim = { item: name, sum: 0, count: 0, min: score, max: score }; dimensions.set(name, dim); }
      dim.sum += score; dim.count++; dim.min = Math.min(dim.min, score); dim.max = Math.max(dim.max, score);
      totalSum += score; totalCount++;
    }
    if (used) tripCount++;
  }
  const rank = new Map(DRIVING_SCORE_ITEMS.map((name, i) => [name, i]));
  const items = [...dimensions.values()]
    .sort((a, b) => (rank.has(a.item) ? rank.get(a.item) : 99) - (rank.has(b.item) ? rank.get(b.item) : 99) || a.item.localeCompare(b.item, 'zh-CN'))
    .map(d => ({ item: d.item, avg: Math.round((d.sum / d.count) * 100) / 100, count: d.count, min: d.min, max: d.max }));
  return { detailCount, tripCount, overallAvg: totalCount ? Math.round((totalSum / totalCount) * 100) / 100 : null, items };
}

// 管理账号：用户名来自 D1 settings.admin_username 或 Secret ADMIN_USERNAME（默认 admin）
// 密码摘要 = SHA256(AUTH_SECRET + ':' + 用户名 + ':' + 明文)，永不存明文
// 兼容 v0.4~v0.5 旧摘要 SHA256(AUTH_SECRET + ':' + 明文) 与初始 Secret 密码
async function getAdminUser(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key='admin_username'").first();
  return row?.value || env.ADMIN_USERNAME || 'admin';
}

async function checkCredentials(env, username, pwd) {
  const u = String(username ?? 'admin').trim();
  const p = String(pwd ?? '');
  if (!u || !p) return false;
  if (u !== (await getAdminUser(env))) return false;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key='password_hash'").first();
  if (row?.value) {
    if ((await sha256Hex(env.AUTH_SECRET + ':' + u + ':' + p)) === row.value) return true;
    return (await sha256Hex(env.AUTH_SECRET + ':' + p)) === row.value; // 旧格式兼容
  }
  return (await sha256Hex(env.AUTH_SECRET + ':' + p)) === await sha256Hex(env.AUTH_SECRET + ':' + (env.ADMIN_PASSWORD || ''));
}

async function handleApi(request, env, url) {
  const path = url.pathname;

  // 管理登录（用户名 + 密码；仅传 password 时用户名默认 admin，兼容旧客户端）
  if (path === '/api/login' && request.method === 'POST') {
    const { username, password } = await request.json().catch(() => ({}));
    if (!env.AUTH_SECRET || !(await checkCredentials(env, username ?? 'admin', password))) return err('用户名或密码错误', 401);
    const token = await signSession(env.AUTH_SECRET);
    return new Response(JSON.stringify({ ok: true, username: await getAdminUser(env) }), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': setCookie(env, token) },
    });
  }
  if (path === '/api/logout' && request.method === 'POST') {
    return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': clearCookie(env) } });
  }
  if (path === '/api/session') return json({ ok: await authed(request, env) });
  if (!(await authed(request, env))) return err('未登录', 401);

  // 查看当前管理账号
  if (path === '/api/account') return json({ username: await getAdminUser(env) });

  // 充电扩展数据（统计/费用/家充桩/公共订单）：独立于主同步游标，只读、手动低频触发
  if (path === '/api/charge-extras' && request.method === 'GET') {
    return json(await loadChargeExtrasView(env.DB));
  }
  if (path === '/api/charge-extras/sync' && request.method === 'POST') {
    const run = () => syncChargeExtras(env);
    return json(await (typeof env.runExclusiveSync === 'function' ? env.runExclusiveSync(run) : run()));
  }

  // 地图与展示配置：Key 仅来自 Worker Secret，绝不入库；未配置时前端降级免 Key 瓦片
  if (path === '/api/config') {
    const [en, prov, rep, auto] = await Promise.all([
      env.DB.prepare("SELECT value FROM settings WHERE key='map_enabled'").first(),
      env.DB.prepare("SELECT value FROM settings WHERE key='map_provider'").first(),
      env.DB.prepare("SELECT value FROM settings WHERE key='replay_enabled'").first(),
      env.DB.prepare("SELECT value FROM settings WHERE key='auto_sync_enabled'").first(),
    ]);
    return json({
      mapEnabled: en ? en.value !== '0' : true,
      mapProvider: prov?.value === 'amap' ? 'amap' : 'tiles',
      replayEnabled: !!rep && rep.value === '1',
      autoSyncEnabled: auto?.value === '1',
      amapKeyConfigured: !!env.AMAP_KEY,
      amapKey: env.AMAP_KEY || '',
      amapSecurityCode: env.AMAP_SECURITY_CODE || '',
    });
  }
  if (path === '/api/settings' && request.method === 'POST') {
    const { mapEnabled, mapProvider, replayEnabled, autoSyncEnabled } = await request.json().catch(() => ({}));
    const ts = new Date().toISOString();
    const items = [];
    if (mapEnabled !== undefined) items.push(['map_enabled', mapEnabled ? '1' : '0']);
    if (mapProvider !== undefined) items.push(['map_provider', mapProvider === 'amap' ? 'amap' : 'tiles']);
    if (replayEnabled !== undefined) items.push(['replay_enabled', replayEnabled ? '1' : '0']);
    if (autoSyncEnabled !== undefined) items.push(['auto_sync_enabled', autoSyncEnabled === true || autoSyncEnabled === '1' ? '1' : '0']);
    const stmt = env.DB.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at"
    );
    for (const [k, v] of items) await stmt.bind(k, v, ts).run();
    return json({ ok: true, mapEnabled: mapEnabled !== undefined ? !!mapEnabled : undefined, mapProvider,
      replayEnabled: replayEnabled !== undefined ? !!replayEnabled : undefined,
      autoSyncEnabled: autoSyncEnabled !== undefined ? (autoSyncEnabled === true || autoSyncEnabled === '1') : undefined });
  }

  // 行程之最：全部由已入库的 trip/detail 即时计算（SQL 只取所需字段，避免整包解析）
  if (path === '/api/extremes') {
    const r = await env.DB.prepare(
      `SELECT biz_key AS tripId,
        json_extract(raw_json,'$.tripStartTime') AS start,
        json_extract(raw_json,'$.tripEndTime') AS end,
        CAST(json_extract(raw_json,'$.drivingMileage') AS REAL) AS mileage,
        CAST(json_extract(raw_json,'$.drivingDuration') AS REAL) AS duration,
        CAST(json_extract(raw_json,'$.avgSpeed') AS REAL) AS avgSpeed,
        CAST(json_extract(raw_json,'$.maxSpeed') AS REAL) AS maxSpeed,
        json_extract(raw_json,'$.tripStartLocation') AS startLoc,
        json_extract(raw_json,'$.tripEndLocation') AS endLoc
       FROM raw_records WHERE source='trip/detail'`
    ).all();
    const rows = (r.results || []).map(x => ({ ...x, start: String(x.start || ''), end: String(x.end || '') }))
      .filter(x => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(x.start) && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(x.end));
    const meta = x => ({
      tripId: x.tripId, date: x.start.slice(0, 10), start: x.start.slice(11, 16), end: x.end.slice(11, 16),
      from: x.startLoc || '', to: x.endLoc || '',
    });
    const extreme = (list, score, max = true) => list.reduce((best, x) => {
      if (!best) return x;
      return (max ? score(x) > score(best) : score(x) < score(best)) ? x : best;
    }, null);
    const km = x => Number(x.mileage) / 1000;
    const min = x => Number(x.duration) / 60000;
    const byMileage = rows.filter(x => Number(x.mileage) > 0);
    const byDuration = rows.filter(x => Number(x.duration) > 0);
    const byAvg = rows.filter(x => Number(x.avgSpeed) > 0 && Number(x.mileage) > 0);
    // 最高车速只统计 ≥10 km 的行程，过滤短途 GPS 瞬时跳变；无符合条件的行程时回退全量
    const byMax = rows.filter(x => Number(x.maxSpeed) > 0 && Number(x.mileage) >= 10000);
    const maxPool = byMax.length ? byMax : rows.filter(x => Number(x.maxSpeed) > 0);
    const defs = [
      ['longest', '单次最远', extreme(byMileage, km), x => km(x), 1, 'km'],
      ['shortest', '单次最近', extreme(byMileage, km, false), x => km(x), 1, 'km'],
      ['longestTime', '单次最久', extreme(byDuration, min), x => min(x), 0, '分钟'],
      ['shortestTime', '单次最短', extreme(byDuration, min, false), x => min(x), 0, '分钟'],
      ['earliestStart', '最早出发', extreme(rows, x => x.start.slice(11, 19), false), x => x.start.slice(11, 16), null, ''],
      ['latestStart', '最晚出发', extreme(rows, x => x.start.slice(11, 19)), x => x.start.slice(11, 16), null, ''],
      ['earliestEnd', '最早抵达', extreme(rows, x => x.end.slice(11, 19), false), x => x.end.slice(11, 16), null, ''],
      ['latestEnd', '最晚抵达', extreme(rows, x => x.end.slice(11, 19)), x => x.end.slice(11, 16), null, ''],
      ['topSpeed', '最高速度', extreme(maxPool, x => Number(x.maxSpeed)), x => Number(x.maxSpeed), 0, 'km/h'],
      ['fastestAvg', '最快均速', extreme(byAvg, x => Number(x.avgSpeed)), x => Number(x.avgSpeed), 1, 'km/h'],
      ['slowestAvg', '最慢均速', extreme(byAvg, x => Number(x.avgSpeed), false), x => Number(x.avgSpeed), 1, 'km/h'],
    ];
    const out = [];
    for (const [key, label, x, valFn, digits, unit] of defs) {
      if (!x) continue;
      const v = valFn(x);
      out.push({ key, label, value: typeof v === 'number' ? Math.round(v * 10) / 10 : v, digits, unit, ...meta(x) });
    }
    return json({ total: rows.length, speedMinKm: 10, items: out });
  }

  // 地理数据：行程详情（含坐标/评分/能耗）+ 轨迹点，供行程地图与足迹地图使用
  if (path === '/api/geo') {
    const tripId = url.searchParams.get('tripId');
    if (tripId) {
      // 单条行程精准按主键读取，避免全表解析全部行程详情与轨迹
      const [d, t] = await Promise.all([
        env.DB.prepare('SELECT raw_json FROM raw_records WHERE source=? AND biz_key=? LIMIT 1').bind('trip/detail', tripId).first(),
        env.DB.prepare('SELECT raw_json FROM raw_records WHERE source=? AND biz_key=? LIMIT 1').bind('trip/track', tripId).first(),
      ]);
      return json({ tripId, detail: d ? JSON.parse(d.raw_json) : null, track: (t ? JSON.parse(t.raw_json) : null)?.locationTrack || [] });
    }
    const take = async (source, limit = 4000) => {
      const r = await env.DB.prepare(
        'SELECT biz_key, raw_json FROM raw_records WHERE source=? ORDER BY occurred_on DESC, id DESC LIMIT ?'
      ).bind(source, limit).all();
      return (r.results || []).map(x => ({ key: x.biz_key, data: JSON.parse(x.raw_json) }));
    };
    const [details, tracks] = await Promise.all([take('trip/detail'), take('trip/track')]);
    // 足迹总览对轨迹点抽稀（保留首尾），控制响应体积
    const slim = (pts, step = 4) => {
      if (!Array.isArray(pts)) return [];
      const arr = pts.filter(p => p && p.longitude != null && p.latitude != null);
      if (arr.length <= 8) return arr.map(p => [Number(p.longitude), Number(p.latitude)]);
      const out = [];
      for (let i = 0; i < arr.length; i += step) out.push([Number(arr[i].longitude), Number(arr[i].latitude)]);
      const last = arr[arr.length - 1];
      out.push([Number(last.longitude), Number(last.latitude)]);
      return out;
    };
    const coord = v => {
      const n = Number(v);
      return v != null && String(v).toLowerCase() !== 'null' && Number.isFinite(n) ? n : null;
    };
    return json({
      details: details.map(x => {
        const d = x.data || {};
        return {
          tripId: x.key, tripStartTime: d.tripStartTime, tripEndTime: d.tripEndTime,
          drivingMileage: d.drivingMileage, drivingDuration: d.drivingDuration,
          avgSpeed: d.avgSpeed, maxSpeed: d.maxSpeed,
          tripStartLongitude: coord(d.tripStartLongitude), tripStartLatitude: coord(d.tripStartLatitude),
          tripEndLongitude: coord(d.tripEndLongitude), tripEndLatitude: coord(d.tripEndLatitude),
          tripStartLocation: d.tripStartLocation, tripEndLocation: d.tripEndLocation,
          tripEnergyConsumption: d.tripEnergyConsumption, noaMileage: d.noaMileage,
          drivingPerformance: d.drivingPerformance, energyPerformance: d.energyPerformance,
          // 原版已入库但此前页面未使用的行程详情字段
          totalPowerConsumption: d.totalPowerConsumption, idlePowerConsumption: d.idlePowerConsumption,
          noaDuration: d.noaDuration, noaMileagePercent: d.noaMileagePercent, noaDurationPercent: d.noaDurationPercent,
          lccAccMileage: d.lccAccMileage, lccAccDuration: d.lccAccDuration,
          lccAccMileagePercent: d.lccAccMileagePercent, lccAccDurationPercent: d.lccAccDurationPercent,
          elecMileagePercent: d.elecMileagePercent, hybridMileagePercent: d.hybridMileagePercent,
          drivingEnergyPercentV2: d.drivingEnergyPercentV2, tempCtrlEnergyPercentV2: d.tempCtrlEnergyPercentV2,
          deviceEnergyPercentV2: d.deviceEnergyPercentV2, otherEnergyPercentV2: d.otherEnergyPercentV2,
        };
      }),
      tracks: tracks.map(x => ({ tripId: x.key, points: slim(x.data?.locationTrack) })),
    });
  }

  // 修改管理用户名 / 密码（改后旧凭据立即失效，需重新登录）
  if (path === '/api/password' && request.method === 'POST') {
    const { username, oldPassword, newPassword, newUsername } = await request.json().catch(() => ({}));
    const curUser = await getAdminUser(env);
    if (String(newPassword || '').length < 6) return err('新密码至少 6 位', 400);
    if (newUsername && !/^[A-Za-z0-9_.-]{3,32}$/.test(String(newUsername))) return err('用户名需为 3~32 位字母/数字/_.-', 400);
    if (!(await checkCredentials(env, username ?? curUser, oldPassword))) return err('当前用户名或密码错误', 401);
    const nextUser = newUsername ? String(newUsername) : curUser;
    const hash = await sha256Hex(env.AUTH_SECRET + ':' + nextUser + ':' + String(newPassword));
    const ts = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('password_hash', ?, ?), ('admin_username', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at"
    ).bind(hash, ts, nextUser, ts).run();
    return new Response(JSON.stringify({ ok: true, username: nextUser }), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': clearCookie(env) },
    });
  }

  // 小米扫码绑定
  if (path === '/api/auth/qr-init' && request.method === 'POST') {
    const q = await qrInit();
    await setState(env.DB, 'qr_session', { lp: q.lp, deviceId: q.deviceId, timeout: q.timeout, exp: Date.now() + q.timeout * 1000 });
    return json({ qr: q.qr, loginUrl: q.loginUrl, timeout: q.timeout });
  }
  if (path === '/api/auth/qr-poll' && request.method === 'POST') {
    const s = await getState(env.DB, 'qr_session');
    if (!s || s.exp < Date.now()) return err('二维码已过期，请刷新', 410);
    const res = await qrPoll(s.lp, s.deviceId);
    if (!res.scanned) return json({ scanned: false });
    const prevAuth = await loadAuth(env.DB, env.AUTH_SECRET).catch(() => null);
    const accountChanged = !prevAuth?.userId || String(prevAuth.userId) !== String(res.auth.userId || '');
    await saveAuth(env.DB, env.AUTH_SECRET, res.auth);
    // 扫码成功后立即注册车云设备会话，提前暴露设备/风控问题，而不是留到同步时莫名 401
    await loginDevice(res.auth);
    await setState(env.DB, 'qr_session', null);
    if (accountChanged) {
      // 换绑不同小米账号：清掉旧账号的同步游标（保留历史 raw_records 不删），下次同步从新账号车辆列表重新开始
      await env.DB.prepare("DELETE FROM sync_state WHERE key = 'sync_cursor'").run();
    }
    return json({ scanned: true, userId: res.auth.userId, accountChanged });
  }
  if (path === '/api/auth/status') {
    const a = await loadAuth(env.DB, env.AUTH_SECRET);
    return json({ bound: !!a, userId: a?.userId || null, cursor: await getState(env.DB, 'sync_cursor') });
  }

  // 同步（手动触发，分步推进，控制单次 CPU 与子请求）
  if (path === '/api/sync' && request.method === 'POST') {
    const run = async () => {
      let last;
      for (let i = 0; i < 4; i++) last = await syncStep(env, i > 0);
      return json({ ok: true, cursor: last });
    };
    // 本地自托管模式注入 runExclusiveSync，保证手动同步与后台定时同步互斥，不会并发写坏游标
    return typeof env.runExclusiveSync === 'function' ? await env.runExclusiveSync(run) : await run();
  }

  // 原始记录查询（分页，返回小米原格式 JSON）
  if (path === '/api/records') {
    const source = url.searchParams.get('source');
    const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200);
    const offset = Number(url.searchParams.get('offset') || 0);
    const sql = source
      ? 'SELECT * FROM raw_records WHERE source=? ORDER BY id DESC LIMIT ? OFFSET ?'
      : 'SELECT * FROM raw_records ORDER BY id DESC LIMIT ? OFFSET ?';
    const stmt = env.DB.prepare(sql);
    const rows = source ? await stmt.bind(source, limit, offset).all() : await stmt.bind(limit, offset).all();
    const total = await env.DB.prepare(source
      ? 'SELECT COUNT(*) AS n FROM raw_records WHERE source=?'
      : 'SELECT COUNT(*) AS n FROM raw_records').bind(...(source ? [source] : [])).first();
    return json({ total: total?.n || 0, rows: rows.results || [] });
  }

  // 车辆列表
  if (path === '/api/vehicles') {
    const rows = await env.DB.prepare('SELECT * FROM vehicles ORDER BY vid').all();
    return json({ rows: rows.results || [] });
  }

  // 概览统计（由原始记录重算，不存衍生结果）
  if (path === '/api/stats') {
    const counts = await env.DB.prepare('SELECT source, COUNT(*) AS n FROM raw_records GROUP BY source').all();
    const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM raw_records').first();
    return json({ total: total?.n || 0, bySource: counts.results || [] });
  }

  // 全量原格式导出（JSON 备份）
  if (path === '/api/export') {
    const rows = await env.DB.prepare('SELECT source, biz_key, vid, occurred_on, raw_json, r2_key, first_seen, updated_at FROM raw_records ORDER BY id').all();
    return new Response(JSON.stringify({ exportedAt: new Date().toISOString(), records: rows.results || [] }, null, 2), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="xiaomiev-cf-backup.json"' },
    });
  }

  // 业务视图：全部由原始 JSON 即时重算，不落衍生表
  if (path === '/api/views') {
    const take = async (source, limit = 200) => {
      const r = await env.DB.prepare(
        'SELECT biz_key, occurred_on, raw_json FROM raw_records WHERE source=? ORDER BY occurred_on DESC, id DESC LIMIT ?'
      ).bind(source, limit).all();
      return (r.results || []).map(x => ({ key: x.biz_key, date: x.occurred_on, data: JSON.parse(x.raw_json) }));
    };
    const [cars, statusRows, pageRows, monthRows, chargeRows, tripRows, spotRows] = await Promise.all([
      take('getUserCarListV3', 10),
      take('refreshResults', 1),
      take('trip/dataPage', 1),
      take('queryMonthStats', 60),
      take('charge/record', 400),
      take('trip/list', 60),
      take('parking-spot', 1),
    ]);
    const iids = statusRows[0]?.data?.iids || [];
    const numOrNull = (v) => {
      if (v == null || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const iidVal = (code) => {
      const it = iids.find(x => x.iid === code);
      return it && it.value !== undefined ? it.value : null;
    };
    const tireUnit = numOrNull(iidVal('9.5.1'));
    // 胎压统一换算为 kPa：9.5.1 中 0=KPA（实测直接返回 kPa 如 292，也兼容 Pa 量级 292000）、1=BAR、2=PSI
    const tireKpa = (v) => {
      const n = numOrNull(v);
      if (n == null) return null;
      const unit = tireUnit ?? (n > 10 ? 0 : 1);
      if (unit === 1) return Math.round(n * 100);
      if (unit === 2) return Math.round(n * 6.894757);
      return Math.round(n >= 1000 ? n / 1000 : n);
    };
    const status = {
      batteryLevel: numOrNull(iidVal('4.4.1')), remainingRange: numOrNull(iidVal('4.4.3')),
      totalMileage: numOrNull(iidVal('13.2.1')), speed: numOrNull(iidVal('13.3.1')),
      inTemp: numOrNull(iidVal('7.2.1')), targetTemp: numOrNull(iidVal('7.2.3')),
      gear: numOrNull(iidVal('13.6.1')),
      acOn: numOrNull(iidVal('7.1.1')), defrost: numOrNull(iidVal('7.1.4')),
      maxCool: numOrNull(iidVal('7.7.13')), maxHeat: numOrNull(iidVal('7.7.12')),
      lock: numOrNull(iidVal('2.1.3')), trunk: numOrNull(iidVal('2.8.3')),
      windows: {
        fl: numOrNull(iidVal('5.1.1')), fr: numOrNull(iidVal('5.2.1')),
        rl: numOrNull(iidVal('5.3.1')), rr: numOrNull(iidVal('5.4.1')),
      },
      tireKpa: {
        fl: tireKpa(iidVal('9.1.1')), fr: tireKpa(iidVal('9.2.1')),
        rl: tireKpa(iidVal('9.3.1')), rr: tireKpa(iidVal('9.4.1')),
      },
      tireUnit,
      remoteStart: numOrNull(iidVal('13.11.4')), lastRemoteStart: numOrNull(iidVal('13.11.5')),
      timestamp: iids[0]?.timestamp || null,
    };
    // 累计里程曲线：优先 queryMonthStats.dayStats.dayMileages 的官方月报日数据；
    // 当月（或其它尚无月报的月份）暂用 trip/list 的 summary.dayDrivingMileage（米）每日汇总补齐；
    // 小米月报、行程列表与实时里程表（iid 13.2.1）口径并不完全一致，差额由前端单独说明。
    const dayMileage = new Map();
    const reportMonths = new Set();
    for (const row of monthRows) {
      const list = row.data?.dayStats?.dayMileages || [];
      let validDays = 0;
      for (const d of Array.isArray(list) ? list : []) {
        const s = String(d?.date || '');
        if (!/^\d{8}$/.test(s)) continue;
        dayMileage.set(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`, Number(d.mileage) || 0);
        validDays++;
      }
      if (validDays > 0) reportMonths.add(String(row.data?.month || row.key || '').replace('-', ''));
    }
    const provisionalMonths = new Set();
    for (const row of tripRows) {
      const s = String(row.data?.dayStr || row.key || '').replace(/-/g, '');
      if (!/^\d{8}$/.test(s) || reportMonths.has(s.slice(0, 6))) continue;
      const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
      const meters = Number(row.data?.summary?.dayDrivingMileage);
      if (dayMileage.has(iso) || !Number.isFinite(meters) || meters < 0) continue;
      dayMileage.set(iso, Number((meters / 1000).toFixed(3)));
      provisionalMonths.add(`${s.slice(0, 4)}-${s.slice(4, 6)}`);
    }
    const days = [...dayMileage.keys()].sort();
    const mileagePoints = [];
    let cumMileage = 0;
    for (const day of days) {
      cumMileage += dayMileage.get(day);
      mileagePoints.push([day, Math.round(cumMileage * 10) / 10]);
    }
    const todayCST = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const lastStatDay = days[days.length - 1] || null;
    const currentMileage = status.totalMileage != null && mileagePoints.length ? status.totalMileage : null;
    const mileage = {
      points: mileagePoints,
      statsThrough: lastStatDay,
      current: currentMileage,
      today: todayCST,
      provisionalMonths: [...provisionalMonths].sort(),
      // 补齐后的最后一天可能已经是今天；此时实时里程仍可能大于日汇总累计（未计入行程的里程），
      // 所以用 >= 保留与今日同 x 的虚线尾点（前端用 <= 选择尾点显示当前总里程）。
      tail: currentMileage != null && lastStatDay && todayCST >= lastStatDay && currentMileage > mileagePoints[mileagePoints.length - 1][1]
        ? [todayCST, currentMileage] : null,
    };
    const charges = chargeRows.map(x => ({ ...x.data, key: x.key, date: x.date }))
      .sort((a, b) => Number(b.startTime || 0) - Number(a.startTime || 0));
    const trips = [];
    for (const row of tripRows) {
      const list = Array.isArray(row.data?.carTripList) ? row.data.carTripList : [];
      for (const t of list) trips.push({ ...t, dayStr: row.data.dayStr, summary: row.data.summary || null });
    }
    trips.sort((a, b) => Number(b.tripStartTime || 0) - Number(a.tripStartTime || 0));
    mileage.tripKm = Math.round(trips.reduce((s, t) => s + (Number(t.drivingMileage) || 0), 0) / 10) / 100;
    mileage.tripCount = trips.length;
    const counts = await env.DB.prepare('SELECT source, COUNT(*) AS n FROM raw_records GROUP BY source').all();
    const scoreRows = await env.DB.prepare(
      "SELECT json_extract(raw_json,'$.drivingPerformance') AS perf FROM raw_records WHERE source='trip/detail'"
    ).all();
    const drivingScores = summarizeDrivingScores(scoreRows.results || []);
    return json({
      vehicle: cars[0]?.data || null,
      status,
      summary: pageRows[0]?.data || null,
      months: monthRows.map(x => ({ ...x.data, key: x.key })),
      charges,
      trips,
      parking: spotRows[0]?.data || null,
      mileage,
      counts: counts.results || [],
      drivingScores,
      cursor: await getState(env.DB, 'sync_cursor'),
    });
  }

  return err('Not Found', 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await handleApi(request, env, url); }
      catch (e) { return err(e.message || 'Internal Error', 500); }
    }
    return env.ASSETS.fetch(request);
  },

  // Cron：自动批量补拉缺失历史（每次推进有限步）
  async scheduled(event, env, ctx) {
    const work = async () => {
      // 双重保护：即使部署了 Cron 触发器，也要用户在设置中显式开启后才会访问小米接口
      if (!(await isAutoSyncEnabled(env))) return;
      for (let i = 0; i < 4; i++) {
        try { await syncStep(env, i > 0); } catch (e) { break; }
      }
    };
    ctx.waitUntil(typeof env.runExclusiveSync === 'function' ? env.runExclusiveSync(work) : work());
  },
};
