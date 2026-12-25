// 充电统计 / 费用 / 小米家充桩 / 公共充电订单：只读、独立于主同步游标的低频扩展同步。
// 不写入主 sync_cursor；主同步卡在其它阶段（如授权账号没有行程权限）也不影响这里。
import { api, loginDevice } from './xiaomi.js';
import { saveRaw, setState, getState } from './store.js';
import { validAuth, expandChargeMonths, cstDay } from './sync.js';

export const CHARGE_EXTRAS_STATUS_KEY = 'charge_extras_status';
const HISTORY_DAYS = 365;
const ORDER_PAGE_SIZE = 50;
const ORDER_MAX_PAGES = 20;

function assertIcccData(resp, label) {
  if (!resp || typeof resp !== 'object') throw new Error(`${label} 返回为空`);
  const code = resp.code;
  if (code != null && Number(code) !== 0 && Number(code) !== 200) {
    throw new Error(`${label} 业务错误 code=${code}${resp.message ? '：' + resp.message : ''}`);
  }
  if (resp.data == null) throw new Error(`${label} 返回缺少 data`);
  return resp.data;
}

function assertIcccOk(resp, label) {
  if (!resp || typeof resp !== 'object') throw new Error(`${label} 返回为空`);
  const code = resp.code;
  if (code != null && Number(code) !== 0 && Number(code) !== 200) {
    throw new Error(`${label} 业务错误 code=${code}${resp.message ? '：' + resp.message : ''}`);
  }
  return resp;
}

function errorText(e) {
  return String(e?.message || e || '未知错误').slice(0, 300);
}

function isAuthError(e) {
  return /HTTP 401|登录态失效|需重新扫码|code=1003|1003 在其他设备/i.test(String(e?.message || e));
}

function expandYears(range) {
  const a = Number(range?.beginYear), b = Number(range?.endYear);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a <= 0 || b <= 0) return [];
  const lo = Math.min(a, b), hi = Math.max(a, b), out = [];
  for (let y = hi; y >= lo; y--) out.push(String(y));
  return out;
}

async function existing(db, source, bizKey) {
  const r = await db.prepare('SELECT 1 AS ok FROM raw_records WHERE source=? AND biz_key=? LIMIT 1').bind(source, bizKey).first();
  return !!r;
}

async function resolveVid(db) {
  const cur = await getState(db, 'sync_cursor', null).catch(() => null);
  if (cur?.vid) return String(cur.vid);
  const row = await db.prepare('SELECT vid FROM vehicles ORDER BY updated_at DESC LIMIT 1').first();
  return row?.vid ? String(row.vid) : '';
}

async function guarded(errors, label, fn) {
  try { return await fn(); }
  catch (e) {
    if (isAuthError(e)) throw new Error(`${label}：${errorText(e)}`);
    errors.push(`${label}：${errorText(e)}`);
    return null;
  }
}

/**
 * 拉取并保存充电扩展数据。每个小类独立容错（单个接口无权限/不存在不会阻断其它接口）。
 * 仅由 POST /api/charge-extras/sync 手动触发；不会自动并入每小时主同步。
 */
export async function syncChargeExtras(env) {
  const db = env.DB;
  const prev = await getState(db, CHARGE_EXTRAS_STATUS_KEY, null).catch(() => null);
  const startedAt = new Date().toISOString();
  const errors = [];
  const counts = {
    monthStats: 0, yearStats: 0, price: 0, piles: 0, pileInfos: 0, pileStats: 0,
    pileHistory: 0, pileCars: 0, publicOrders: 0,
  };
  let status = { lastRun: startedAt, lastOk: prev?.lastOk || null, ok: false, errors: [], counts };

  try {
    const auth = await validAuth(env);
    assertIcccOk(await loginDevice(auth), '登录车云设备');
    const vid = await resolveVid(db);
    if (!vid) throw new Error('没有可用车辆 vid，请先完成一次基础同步');

    // 充电月份范围（正常应已由主同步存过；缺失时才补调一次）
    const rangeRow = await db.prepare("SELECT raw_json FROM raw_records WHERE source='queryChargeMonths' ORDER BY id DESC LIMIT 1").first();
    let range = null;
    try { range = rangeRow?.raw_json ? JSON.parse(rangeRow.raw_json) : null; } catch { /* ignore */ }
    if (!range || !range.endYear) {
      range = await guarded(errors, '查询充电月份范围', async () => {
        const r = await api.getChargeMonths(auth, vid);
        assertIcccData(r, 'queryMonths');
        await saveRaw(db, 'queryChargeMonths', r.data, vid);
        return r.data;
      });
    }
    const months = expandChargeMonths(range);
    const years = expandYears(range);
    const currentMonth = cstDay(0).slice(0, 6);
    const currentYear = cstDay(0).slice(0, 4);

    // 1) 月度充电统计（电量、官方估算费用、AC/DC 拆分、每日明细）
    for (const month of months) {
      const cached = await existing(db, 'charge/month-stats', month);
      if (cached && month !== currentMonth) continue;
      await guarded(errors, `月度充电统计 ${month}`, async () => {
        const r = await api.getChargeMonthStats(auth, vid, month);
        const data = assertIcccData(r, `charge month stats ${month}`);
        await saveRaw(db, 'charge/month-stats', { month, ...data }, vid);
        counts.monthStats++;
      });
    }

    // 2) 年度充电统计（按月 AC/DC 拆分）
    for (const year of years) {
      const cached = await existing(db, 'charge/year-stats', year);
      if (cached && year !== currentYear) continue;
      await guarded(errors, `年度充电统计 ${year}`, async () => {
        const r = await api.getChargeYearStats(auth, vid, year);
        const data = assertIcccData(r, `charge year stats ${year}`);
        await saveRaw(db, 'charge/year-stats', { year, ...data }, vid);
        counts.yearStats++;
      });
    }

    // 3) 充电单价配置（默认 / 自定义 AC、DC 单价）
    await guarded(errors, '充电单价配置', async () => {
      const r = await api.getChargePrice(auth, vid);
      const data = assertIcccData(r, 'chargePrice');
      await saveRaw(db, 'charge/price', data, vid);
      counts.price = 1;
    });

    // 4) 小米家用充电桩：列表 → 详情 / 月年电量 / 充电会话 / 绑定车辆
    const piles = await guarded(errors, '家充桩列表', async () => {
      const r = await api.getHomePileList(auth);
      return assertIcccData(r, 'pile-list').piles || [];
    });
    if (Array.isArray(piles) && piles.length) {
      counts.piles = piles.length;
      const nowMs = Date.now();
      const today = cstDay(0);
      for (const pile of piles) {
        const equipmentId = String(pile?.equipmentId || '');
        if (!equipmentId) continue;
        await saveRaw(db, 'charging/pile', pile, null);

        await guarded(errors, `家充桩详情 ${equipmentId}`, async () => {
          const r = await api.getHomePileInfo(auth, equipmentId);
          const data = assertIcccData(r, 'pile-info');
          await saveRaw(db, 'charging/pile-info', { equipmentId, ...data }, null);
          counts.pileInfos++;
        });
        await guarded(errors, `家充桩电量 ${equipmentId}`, async () => {
          const r = await api.getHomePileStats(auth, equipmentId, nowMs);
          const data = assertIcccData(r, 'charging-statistics');
          await saveRaw(db, 'charging/pile-stats', { equipmentId, snapshotDate: today, time: nowMs, ...data }, null);
          counts.pileStats++;
        });
        await guarded(errors, `家充桩充电历史 ${equipmentId}`, async () => {
          const r = await api.getHomePileHistory(auth, equipmentId, nowMs - HISTORY_DAYS * 86400000, nowMs);
          const data = assertIcccData(r, 'charging-history');
          for (const item of Array.isArray(data.list) ? data.list : []) {
            await saveRaw(db, 'charging/pile-history', { ...item, equipmentId }, null);
            counts.pileHistory++;
          }
        });
        await guarded(errors, `家充桩绑定车辆 ${equipmentId}`, async () => {
          const r = await api.getHomePileCars(auth, equipmentId);
          const data = assertIcccData(r, 'pile car-list');
          for (const car of Array.isArray(data.carList) ? data.carList : []) {
            await saveRaw(db, 'charging/pile-cars', { ...car, equipmentId }, null);
            counts.pileCars++;
          }
        });
      }
    }

    // 5) 公共充电订单（小米超充 / 合作快充的实付金额等），分页拉取，设上限避免异常翻页死循环
    await guarded(errors, '公共充电订单', async () => {
      const seen = new Set();
      for (let page = 1; page <= ORDER_MAX_PAGES; page++) {
        const r = await api.getPublicChargeOrders(auth, page, ORDER_PAGE_SIZE);
        const list = assertIcccData(r, 'public charge orders').list || [];
        let addedThisPage = 0;
        for (const order of list) {
          const id = String(order?.orderId || '');
          if (id && seen.has(id)) continue;
          if (id) seen.add(id);
          await saveRaw(db, 'charge/public-order', order, vid);
          counts.publicOrders++;
          addedThisPage++;
        }
        if (list.length < ORDER_PAGE_SIZE || addedThisPage === 0) break;
      }
    });
  } catch (e) {
    errors.push(errorText(e));
  }

  const finishedAt = new Date().toISOString();
  const storedErrors = errors.slice(0, 20);
  status = {
    ...status,
    ok: errors.length === 0,
    lastRun: startedAt,
    finishedAt,
    lastOk: errors.length === 0 ? finishedAt : (prev?.lastOk || null),
    errors: storedErrors,
    errorCount: errors.length,
    counts,
  };
  status.lastError = storedErrors[0] || null;
  await setState(db, CHARGE_EXTRAS_STATUS_KEY, status);
  return { ok: status.ok, status };
}

// 将已入库的充电扩展记录整理为前端视图；全部从 raw_records 读取，不访问上游
export async function loadChargeExtrasView(db) {
  const take = async (source, limit = 600) => {
    const r = await db.prepare(
      'SELECT biz_key, raw_json, updated_at FROM raw_records WHERE source=? ORDER BY updated_at DESC, id DESC LIMIT ?'
    ).bind(source, limit).all();
    return (r.results || []).map(x => {
      try { return { key: x.biz_key, updatedAt: x.updated_at, data: JSON.parse(x.raw_json) }; }
      catch { return null; }
    }).filter(Boolean);
  };
  const [monthRows, yearRows, priceRows, pileRows, infoRows, statsRows, historyRows, carRows, orderRows, status] = await Promise.all([
    take('charge/month-stats'), take('charge/year-stats', 30), take('charge/price', 1),
    take('charging/pile', 30), take('charging/pile-info', 30), take('charging/pile-stats', 100),
    take('charging/pile-history', 500), take('charging/pile-cars', 200),
    take('charge/public-order', 1000), getState(db, CHARGE_EXTRAS_STATUS_KEY, null),
  ]);
  const monthStats = monthRows.map(x => x.data).sort((a, b) => String(b.month || '').localeCompare(String(a.month || '')));
  const yearStats = yearRows.map(x => x.data).sort((a, b) => String(b.year || '').localeCompare(String(a.year || '')));
  const price = priceRows[0]?.data || null;
  const order = (list, keyFn) => { const seen = new Set(); return list.filter(x => { const k = keyFn(x); if (!k || seen.has(k)) return false; seen.add(k); return true; }); };
  const infoByEq = new Map(order(infoRows.map(x => x.data), x => x.equipmentId).map(x => [String(x.equipmentId), x]));
  const statsByEq = new Map(order(statsRows.map(x => x.data), x => x.equipmentId).map(x => [String(x.equipmentId), x]));
  const piles = order(pileRows.map(x => x.data), x => x.equipmentId).map(p => {
    const id = String(p.equipmentId || '');
    return { ...p, info: infoByEq.get(id) || null, stats: statsByEq.get(id) || null,
      cars: carRows.map(x => x.data).filter(c => String(c.equipmentId) === id) };
  });
  const timeValue = v => {
    if (v == null) return 0;
    if (typeof v === 'number') return v < 1e11 ? v * 1000 : v;
    const s = String(v);
    if (/^\d{10,}$/.test(s)) { const n = Number(s); return n < 1e11 ? n * 1000 : n; }
    const t = Date.parse(s.replace(' ', 'T'));
    return Number.isNaN(t) ? 0 : t;
  };
  const homeChargingSessions = historyRows.map(x => x.data).sort((a, b) => timeValue(b.chargingStartTime) - timeValue(a.chargingStartTime));
  const publicOrders = order(orderRows.map(x => x.data), x => x.orderId).sort((a, b) => timeValue(b.createTime) - timeValue(a.createTime));
  return {
    months: monthStats, years: yearStats, price, piles,
    homeChargingSessions, publicOrders,
    status: status || null,
  };
}
