import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startLocalServer, resolveLocalConfig, listLanAddresses } from '../server.js';
import worker from '../src/index.js';
import { saveAuth, saveRaw, setState, formatDate, metaFor } from '../src/store.js';
import { syncStep } from '../src/sync.js';
import { syncChargeExtras, loadChargeExtrasView } from '../src/chargeExtras.js';

const ADMIN_PASSWORD = 'TestPass_123456!';
const AUTH_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaomiev-local-test-'));

function pad2(n) { return String(n).padStart(2, '0'); }
function cstDay(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000 + 8 * 3600000);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function cookieHeader(setCookieValue) {
  return String(setCookieValue || '').split(';')[0];
}

function rawGet(port, host, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: rawPath, method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('配置生成与持久化：自动生成强随机密钥、占位密码替换、重启后保持一致', () => {
  const envFilePath = path.join(tmpDir, 'cfg', '.env.local');
  fs.mkdirSync(path.dirname(envFilePath), { recursive: true });
  const first = resolveLocalConfig({ envFilePath, processEnv: {} });
  assert.equal(first.generatedPassword, true);
  assert.match(first.cfg.AUTH_SECRET, /^[0-9a-f]{64}$/);
  assert.ok(first.cfg.ADMIN_PASSWORD.length >= 16);
  assert.notEqual(first.cfg.ADMIN_PASSWORD, 'change_me');
  assert.ok(fs.existsSync(envFilePath));

  const second = resolveLocalConfig({ envFilePath, processEnv: {} });
  assert.equal(second.generatedPassword, false);
  assert.equal(second.cfg.AUTH_SECRET, first.cfg.AUTH_SECRET);
  assert.equal(second.cfg.ADMIN_PASSWORD, first.cfg.ADMIN_PASSWORD);

  const placeholder = resolveLocalConfig({ envFilePath: null, processEnv: { ADMIN_PASSWORD: 'change_me', AUTH_SECRET: 'generate_with_openssl_rand_hex_32' } });
  assert.notEqual(placeholder.cfg.ADMIN_PASSWORD, 'change_me');
  assert.match(placeholder.cfg.AUTH_SECRET, /^[0-9a-f]{64}$/);
});

test('formatDate 与 metaFor 日期映射：8位/6位格式切片正确且合法，轨迹从首点 times 提取日期', () => {
  assert.equal(formatDate('20261125'), '2026-11-25');
  assert.equal(formatDate('20261225'), '2026-12-25');
  assert.equal(formatDate('202611'), '2026-11');
  assert.equal(formatDate('202613'), null, '非法月份 13 返回 null');
  assert.equal(formatDate('20261132'), null, '非法日期 32 返回 null');
  assert.equal(formatDate('2026-11-07 21:49:50'), '2026-11-07');
  assert.equal(formatDate(null), null);

  assert.deepEqual(metaFor('trip/list', { dayStr: '20261125' }, 'v'), { bizKey: '20261125', occurredOn: '2026-11-25' });
  const msMeta = metaFor('queryMonthStats', { month: '202611' }, 'v');
  assert.equal(msMeta.bizKey, '202611');
  assert.equal(msMeta.occurredOn, '2026-11');

  const tr = metaFor('trip/track', { tripId: 't-track-1', locationTrack: [{ times: '2026-11-07 21:49:50', longitude: 116.4, latitude: 39.9 }] }, 'v');
  assert.deepEqual(tr, { bizKey: 't-track-1', occurredOn: '2026-11-07' });
});

test('本地 HTTP + 非 localhost 网卡 IP（含 EasyTier）访问、Cookie 标志、鉴权与静态路径安全', async (t) => {
  const s = await startLocalServer({
    port: 0, host: '0.0.0.0',
    dbPath: path.join(tmpDir, 'http-test.db'),
    envFilePath: null,
    credentials: { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD, AUTH_SECRET },
    autoSync: false, log: false,
  });
  t.after(() => s.close());

  const lanList = listLanAddresses();
  const hosts = [...new Set(['127.0.0.1', ...lanList.map(x => x.address)])];
  t.diagnostic(`测试访问地址：${hosts.join(', ')}`);

  for (const ip of hosts) {
    const base = `http://${ip}:${s.port}`;

    const page = await fetch(base + '/');
    assert.equal(page.status, 200, `首页应可通过 ${ip} 访问`);
    assert.match(await page.text(), /个人车辆数据台账/);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');

    assert.equal((await fetch(base + '/api/views')).status, 401, '未登录不能读车辆数据');
    assert.equal((await fetch(base + '/api/sync', { method: 'POST' })).status, 401, '未登录不能触发同步');

    const badLogin = await fetch(base + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
    });
    assert.equal(badLogin.status, 401);

    const login = await fetch(base + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
    });
    assert.equal(login.status, 200, `应可通过 ${ip} 登录`);
    assert.equal(login.headers.get('cache-control'), 'no-store');
    const setCookie = login.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.doesNotMatch(setCookie, /(?:^|;\s*)Secure(?:;|$)/i, `本地 HTTP 下 ${ip} 不得带 Secure，否则浏览器拒收 Cookie`);
    const cookie = cookieHeader(setCookie);

    const session = await (await fetch(base + '/api/session', { headers: { Cookie: cookie } })).json();
    assert.equal(session.ok, true);
    assert.equal((await fetch(base + '/api/views', { headers: { Cookie: cookie } })).status, 200);

    // GET 登出不再生效（防跨站链接触发），POST 正常登出
    const getLogout = await fetch(base + '/api/logout', { headers: { Cookie: cookie } });
    assert.equal(getLogout.status, 404);
    assert.equal((await (await fetch(base + '/api/session', { headers: { Cookie: cookie } })).json()).ok, true);

    const postLogout = await fetch(base + '/api/logout', { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(postLogout.status, 200);
    assert.match(postLogout.headers.get('set-cookie'), /Max-Age=0/);
    assert.doesNotMatch(postLogout.headers.get('set-cookie'), /(?:^|;\s*)Secure(?:;|$)/i);
  }

  // 未开启 LOCAL_HTTP（Cloudflare 生产模式）时 Cookie 仍必须带 Secure
  const cfLogin = await worker.fetch(new Request('https://cf.example.com/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
  }), { ...s.env, LOCAL_HTTP: '' }, { waitUntil() {} });
  assert.equal(cfLogin.status, 200);
  assert.match(cfLogin.headers.get('set-cookie'), /(?:^|;\s*)Secure(?:;|$)/i, 'Cloudflare 模式下必须保留 Secure');

  // 静态目录安全：不能读到 public/ 之外的源码或服务器文件
  const traversalPaths = ['/server.js', '/src/index.js', '/package.json', '/%2e%2e/server.js', '/%2e%2e%5cserver.js', '/..%2f..%2fserver.js'];
  for (const p of traversalPaths) {
    const r = await rawGet(s.port, '127.0.0.1', p);
    assert.equal(r.status, 404, `${p} 不应返回 200（实际返回内容长度 ${r.body.length}）`);
  }
  assert.equal((await rawGet(s.port, '127.0.0.1', '/app.js')).status, 200);
  assert.equal((await rawGet(s.port, '127.0.0.1', '/vendor/leaflet.js')).status, 200);
});

test('D1 SQLite shim：事务 batch 出错时回滚，不留半批数据', async (t) => {
  const s = await startLocalServer({
    port: 0, host: '127.0.0.1', dbPath: path.join(tmpDir, 'batch-test.db'),
    envFilePath: null, credentials: { ADMIN_PASSWORD, AUTH_SECRET }, autoSync: false, log: false,
  });
  t.after(() => s.close());

  await assert.rejects(s.env.DB.batch([
    s.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('k_batch', '1', 'now')"),
    s.env.DB.prepare('INSERT INTO non_existent_table VALUES (1)'),
  ]));
  const row = await s.env.DB.prepare("SELECT value FROM settings WHERE key='k_batch'").first();
  assert.equal(row, null, 'batch 失败后应整体回滚');
});

test('同步增量补拉：近 7 天行程与当月充电每次周期重拉、老归档不重拉、手动与定时同步严格互斥', async (t) => {
  const s = await startLocalServer({
    port: 0, host: '127.0.0.1', dbPath: path.join(tmpDir, 'sync-test.db'),
    envFilePath: null, credentials: { ADMIN_PASSWORD, AUTH_SECRET }, autoSync: false, log: false,
  });
  t.after(async () => {
    globalThis.fetch = realFetch;
    await s.close();
  });

  await saveAuth(s.env.DB, AUTH_SECRET, {
    passToken: 'fake-pass-token', userId: '123456', ssecurity: 'ss',
    serviceToken: 'stoken', cUserId: 'c123456', xiaomiUserId: 'c123456',
    ph: '', slh: '', deviceId: 'dev1', mobileId: 'mob1',
  });

  const realFetch = globalThis.fetch;
  const today = cstDay(0);
  const oldArchivedDay = cstDay(-20); // 不在近 7 天内
  const curMonth = today.slice(0, 6);
  const curYear = Number(curMonth.slice(0, 4));
  const curMon = Number(curMonth.slice(4, 6));

  const dayTrips = { [today]: [{ tripId: 'trip-1', drivingMileage: 8000, tripStartTime: Date.now() - 3600_000 }] };
  const charges = [{ chargeId: 'chg-1', startTime: Date.now() - 7200_000, energy: 25, duration: 1800, batteryEnergy: 24, type: 'AC' }];
  const tripListCalls = {};
  let archivedReturnedEmpty = true; // 若错误重拉老归档日，mock 会返回空数组从而覆盖它
  const callOrder = [];

  // 预置老日期本地归档，模拟之前已经攒下的历史
  await saveRaw(s.env.DB, 'trip/list', { dayStr: oldArchivedDay, carTripList: [{ tripId: 'old-archived-trip', drivingMileage: 9999 }] }, 'vid-test-1');

  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('https://account.xiaomi.com/')) {
      // 让静默续期失败，走现有 serviceToken 分支
      return new Response('&&&START&&&{"code":999}', { status: 200, headers: { 'Content-Type': 'text/plain' } });
    }
    if (url.startsWith('https://mobile.iccc.xiaomiev.com/')) {
      const body = init?.body ? JSON.parse(init.body) : {};
      let payload;
      if (url.endsWith('/getUserCarListV3')) {
        callOrder.push('getUserCarListV3');
        payload = { code: 200, data: { ownCarList: [{ vid: 'vid-test-1', carModel: 'YU7', carPlate: 'TEST001' }], authorizedCarList: [] } };
      } else if (url.endsWith('/loginDevice')) {
        callOrder.push('loginDevice');
        payload = { code: 200, message: '操作成功' };
      } else if (url.endsWith('/trip/queryTripMonths')) {
        payload = { code: 200, data: { list: [{ year: '2025', months: ['12'] }] } };
      } else if (url.endsWith('/trip/queryMonthStats')) {
        payload = { code: 200, data: { month: body.month, commonStats: {}, dayStats: { dayMileages: [{ date: oldArchivedDay, mileage: 8 }] } } };
      } else if (url.endsWith('/trip/dataPage')) {
        payload = { code: 200, data: { stat: { totalMileage: 12345 } } };
      } else if (url.endsWith('/parking-spot/query')) {
        payload = { code: 200, data: { parkingSpotNumber: 'B1-001' } };
      } else if (url.endsWith('/queryMonths')) {
        payload = { code: 200, data: { beginYear: curYear, beginMonth: curMon, endYear: curYear, endMonth: curMon } };
      } else if (url.endsWith('/chargeList')) {
        await sleep(5);
        payload = { code: 200, data: [{ month: curMonth, count: charges.length, list: charges }] };
      } else if (url.endsWith('/refreshResults')) {
        payload = { code: 200, data: { iids: [{ iid: '4.4.1', value: 80, timestamp: Date.now() }] } };
      } else if (url.endsWith('/trip/list')) {
        const d = body.beginDate;
        tripListCalls[d] = (tripListCalls[d] || 0) + 1;
        await sleep(10);
        if (d === oldArchivedDay) {
          payload = { code: 200, data: archivedReturnedEmpty ? [] : [{ dayStr: d, carTripList: [{ tripId: 'should-not-overwrite' }] }] };
        } else {
          payload = { code: 200, data: [{ dayStr: d, carTripList: dayTrips[d] || [] }] };
        }
      } else if (url.endsWith('/trip/detail')) {
        payload = { code: 200, data: { tripId: body.tripId, tripStartTime: '2026-12-25 08:00:00', drivingMileage: 5000, drivingDuration: 600000 } };
      } else if (url.endsWith('/trip/track')) {
        payload = { code: 200, data: { tripId: body.tripId, locationTrack: [{ longitude: 116.4, latitude: 39.9 }, { longitude: 116.41, latitude: 39.91 }] } };
      } else {
        throw new Error('测试 mock 未覆盖的上游接口：' + url);
      }
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return realFetch(input, init);
  };

  const base = `http://127.0.0.1:${s.port}`;
  const login = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
  });
  const cookie = cookieHeader(login.headers.get('set-cookie'));

  const runManualSyncHttp = () => fetch(base + '/api/sync', { method: 'POST', headers: { Cookie: cookie } });
  const runFullCycle = async () => {
    let sawNonCars = false;
    for (let i = 0; i < 40; i++) {
      const r = await runManualSyncHttp();
      assert.equal(r.status, 200);
      const d = await r.json();
      if (d.cursor.phase !== 'cars') sawNonCars = true;
      if (sawNonCars && d.cursor.phase === 'cars') return d.cursor;
    }
    throw new Error('40 次手动同步后仍未跑完一个完整周期');
  };

  const cursor1 = await runFullCycle();
  assert.ok(callOrder.indexOf('loginDevice') >= 0 && callOrder.indexOf('loginDevice') < callOrder.indexOf('getUserCarListV3'), 'loginDevice 必须先于 getCarList 调用');
  assert.equal(cursor1.lastError, null, `首轮同步不应报错：${cursor1.lastError}`);
  assert.ok(tripListCalls[today] >= 1, '今天首次拉取行程');
  assert.equal(tripListCalls[oldArchivedDay] || 0, 0, '已归档的非近期历史日不应重复请求 trip/list');
  const archivedRow = await s.env.DB.prepare("SELECT raw_json FROM raw_records WHERE source='trip/list' AND biz_key=?").bind(oldArchivedDay).first();
  assert.ok(archivedRow && archivedRow.raw_json.includes('old-archived-trip'), '老归档 raw_json 不得被覆盖');

  // 模拟当天下午新增一趟行程、傍晚新增一次充电
  dayTrips[today].push({ tripId: 'trip-2', drivingMileage: 6000, tripStartTime: Date.now() - 600_000 });
  charges.push({ chargeId: 'chg-2', startTime: Date.now() - 300_000, energy: 40, duration: 3600, batteryEnergy: 38, type: 'DC' });

  const cursor2 = await runFullCycle();
  assert.equal(cursor2.lastError, null, `第二轮同步不应报错：${cursor2.lastError}`);
  assert.ok(tripListCalls[today] >= 2, '当天行程在第二轮周期应被重新拉取');

  // 当月 1 号到今天（除已预置归档的非近期老日期）都应被覆盖拉取，不留月中空窗
  const monthPrefix = today.slice(0, 6);
  for (let d = 1; d <= Number(today.slice(6, 8)); d++) {
    const ds = `${monthPrefix}${pad2(d)}`;
    if (ds === oldArchivedDay) continue;
    assert.ok((tripListCalls[ds] || 0) >= 1, `当月日期 ${ds} 应被补拉，不留月中空窗`);
  }

  const detail2 = await s.env.DB.prepare("SELECT raw_json FROM raw_records WHERE source='trip/detail' AND biz_key='trip-2'").first();
  const track2 = await s.env.DB.prepare("SELECT raw_json FROM raw_records WHERE source='trip/track' AND biz_key='trip-2'").first();
  assert.ok(detail2, '当天下午新增行程 trip-2 的详情应被补入');
  assert.ok(track2, '当天下午新增行程 trip-2 的轨迹应被补入');
  const chg2 = await s.env.DB.prepare("SELECT raw_json FROM raw_records WHERE source='charge/record' AND biz_key='chg-2'").first();
  assert.ok(chg2, '当月新增充电记录 chg-2 应被补入');

  // 并发测试：后台定时同步与页面手动同步同时发起，验证严格串行不重叠
  // 自动同步默认关闭，这里先显式开启，让 runScheduledOnce 真正执行同步任务
  await s.env.DB.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('auto_sync_enabled','1','test') ON CONFLICT(key) DO UPDATE SET value='1'").run();
  for (let round = 0; round < 3; round++) {
    await Promise.all([
      s.runScheduledOnce('concurrent-test-' + round),
      runManualSyncHttp().then(r => r.json()),
      s.runScheduledOnce('duplicate-timer-' + round),
    ]);
  }
  assert.equal(s.getStats().maxConcurrentSyncs, 1, '任意时刻最多只能有一个同步循环在跑，手动/定时不得并发');
});

test('emptyDays 防误标：仅明确空数组记入跳过；业务异常码与 data 非数组均重试不跳过', async (t) => {
  const s = await startLocalServer({
    port: 0, host: '127.0.0.1', dbPath: path.join(tmpDir, 'empty-days-test.db'),
    envFilePath: null, credentials: { ADMIN_PASSWORD, AUTH_SECRET }, autoSync: false, log: false,
  });
  t.after(async () => {
    globalThis.fetch = realFetch;
    await s.close();
  });

  await saveAuth(s.env.DB, AUTH_SECRET, {
    passToken: 'p', userId: 'u', ssecurity: 's', serviceToken: 'st', cUserId: 'c', xiaomiUserId: 'c', deviceId: 'd', mobileId: 'm',
  });
  const realFetch = globalThis.fetch;
  const expiredDay = cstDay(-400); // 超过 365 天保留期
  let mode = 'null-data';
  let expiredCalls = 0;

  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('https://account.xiaomi.com/')) {
      return new Response('&&&START&&&{"code":999}', { status: 200 });
    }
    const body = init?.body ? JSON.parse(init.body) : {};
    let payload;
    if (url.endsWith('/getUserCarListV3')) {
      payload = { code: 200, data: { ownCarList: [{ vid: 'vid-exp-1' }], authorizedCarList: [] } };
    } else if (url.endsWith('/trip/queryTripMonths')) {
      payload = { code: 200, data: { list: [{ year: '2025', months: ['11'] }] } };
    } else if (url.endsWith('/trip/queryMonthStats')) {
      payload = { code: 200, data: { month: body.month, dayStats: { dayMileages: [{ date: expiredDay, mileage: 3 }] } } };
    } else if (url.endsWith('/trip/list')) {
      if (body.beginDate === expiredDay) {
        expiredCalls++;
        if (mode === 'null-data') return new Response(JSON.stringify({ code: 200, data: null }), { status: 200 });
        if (mode === 'biz-error') return new Response(JSON.stringify({ code: 50003, data: [] }), { status: 200 });
        payload = { code: 200, data: [] };
      } else {
        payload = { code: 200, data: [] };
      }
    } else if (url.endsWith('/trip/dataPage')) {
      payload = { code: 200, data: { stat: {} } };
    } else if (url.endsWith('/queryMonths')) {
      payload = { code: 200, data: { beginYear: 2026, beginMonth: 12, endYear: 2026, endMonth: 12 } };
    } else if (url.endsWith('/chargeList')) {
      payload = { code: 200, data: [] };
    } else if (url.endsWith('/refreshResults')) {
      payload = { code: 200, data: { iids: [] } };
    } else if (url.endsWith('/parking-spot/query')) {
      payload = { code: 200, data: {} };
    } else {
      payload = { code: 200, data: {} };
    }
    return new Response(JSON.stringify(payload), { status: 200 });
  };

  // 快进到 trip_days 阶段（刚由 status 提交切换过来时，dayIdx 还是 0，尚未执行 trip_days 循环）
  let reached = false;
  for (let i = 0; i < 30; i++) {
    const c = await syncStep(s.env, i > 0);
    if (c.phase === 'trip_days') { reached = true; break; }
  }
  assert.ok(reached, '应能推进到 trip_days 阶段');

  // 1) data: null 异常响应：报错且不记入 emptyDays
  let errCaught = null;
  try { await syncStep(s.env, true); } catch (e) { errCaught = e.message; }
  assert.ok(errCaught && errCaught.includes('格式异常'), 'data 非数组应报格式异常，实际：' + errCaught);
  assert.ok(expiredCalls >= 1, 'expiredDay 应已发起过 trip/list 请求');
  let row = await s.env.DB.prepare("SELECT value FROM sync_state WHERE key='sync_cursor'").first();
  let cur = JSON.parse(row.value);
  assert.ok(!cur.emptyDays.includes(expiredDay), 'data 非数组绝不可写入 emptyDays');

  // 把游标退回 trip_days 起点再测业务异常 code
  cur.phase = 'trip_days'; cur.dayIdx = 0; cur.lastError = null;
  await setState(s.env.DB, 'sync_cursor', cur);
  mode = 'biz-error';
  errCaught = null;
  try { await syncStep(s.env, true); } catch (e) { errCaught = e.message; }
  assert.ok(errCaught && errCaught.includes('code=50003'), '业务异常 code 应报错，实际：' + errCaught);
  row = await s.env.DB.prepare("SELECT value FROM sync_state WHERE key='sync_cursor'").first();
  cur = JSON.parse(row.value);
  assert.ok(!cur.emptyDays.includes(expiredDay), '业务错误码绝不可写入 emptyDays');

  // 2) 上游明确返回 code:200 + data:[]：确认无明细，记入 emptyDays
  mode = 'ok-empty';
  cur.phase = 'trip_days'; cur.dayIdx = 0; cur.lastError = null;
  await setState(s.env.DB, 'sync_cursor', cur);
  await syncStep(s.env, true);
  row = await s.env.DB.prepare("SELECT value FROM sync_state WHERE key='sync_cursor'").first();
  cur = JSON.parse(row.value);
  assert.ok(cur.emptyDays.includes(expiredDay), '明确空数组才允许写入 emptyDays');

  // 3) 已记入 emptyDays 后再次同步，不再重复请求该超窗日期
  const before = expiredCalls;
  cur.phase = 'trip_days'; cur.dayIdx = 0;
  await setState(s.env.DB, 'sync_cursor', cur);
  await syncStep(s.env, true);
  assert.equal(expiredCalls, before, '已确认无明细的超窗日期后续应直接跳过、不再请求上游');
});

test('换绑不同小米账号重置同步游标但保留历史数据；同一账号重绑保留游标', async (t) => {
  const s = await startLocalServer({
    port: 0, host: '127.0.0.1', dbPath: path.join(tmpDir, 'rebind-test.db'),
    envFilePath: null, credentials: { ADMIN_PASSWORD, AUTH_SECRET }, autoSync: false, log: false,
  });
  t.after(async () => {
    globalThis.fetch = realFetch;
    await s.close();
  });

  await saveAuth(s.env.DB, AUTH_SECRET, { userId: 'user-old-1', serviceToken: 'old-st', cUserId: 'oldc123' });
  await setState(s.env.DB, 'sync_cursor', { phase: 'details', vid: 'old-car-vid', pendingTrips: ['old-trip'] });
  await saveRaw(s.env.DB, 'trip/detail', { tripId: 'keep-old-history', tripStartTime: '2026-11-07 10:00:00' }, 'old-car-vid');

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('https://fake-lp.local/')) {
      return new Response('&&&START&&&' + JSON.stringify({
        location: 'https://fake-sts.local/cb',
        passToken: 'fake-pt-new', userId: 'user-new-2', ssecurity: 'ss-new',
      }), { status: 200 });
    }
    if (url === 'https://fake-sts.local/cb') {
      return new Response('ok', {
        status: 200,
        headers: { 'Set-Cookie': 'iccc_app_api_serviceToken=st-new-123456; Path=/, cUserId=cuserNewLongId12345678901; Path=/' },
      });
    }
    if (url.endsWith('/loginDevice')) {
      return new Response(JSON.stringify({ code: 200, message: '操作成功' }), { status: 200 });
    }
    return realFetch(input, init);
  };

  const base = `http://127.0.0.1:${s.port}`;
  const login = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
  });
  const cookie = cookieHeader(login.headers.get('set-cookie'));

  // 1) 换成不同 userId：游标删除、凭据替换、历史 raw_records 保留
  await setState(s.env.DB, 'qr_session', { lp: 'https://fake-lp.local/poll', deviceId: 'dev-new', timeout: 300, exp: Date.now() + 60000 });
  const r1 = await fetch(base + '/api/auth/qr-poll', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(r1.status, 200);
  const d1 = await r1.json();
  assert.equal(d1.scanned, true);
  assert.equal(d1.accountChanged, true);

  const st1 = await (await fetch(base + '/api/auth/status', { headers: { Cookie: cookie } })).json();
  assert.equal(st1.userId, 'user-new-2');
  assert.equal(st1.cursor, null, '换绑新账号后旧游标应已清除（下次同步走 emptyCursor 从 cars 开始）');
  const stillThere = await s.env.DB.prepare("SELECT COUNT(*) AS n FROM raw_records WHERE biz_key = 'keep-old-history'").first();
  assert.equal(stillThere.n, 1, '换绑只重置游标，不得删除已入库历史数据');

  // 2) 同一账号再次扫码重绑：保留当前游标，不误清进度
  await setState(s.env.DB, 'sync_cursor', { phase: 'month_stats', vid: 'new-car-vid', monthIdx: 3 });
  await setState(s.env.DB, 'qr_session', { lp: 'https://fake-lp.local/poll', deviceId: 'dev-new2', timeout: 300, exp: Date.now() + 60000 });
  const r2 = await fetch(base + '/api/auth/qr-poll', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(r2.status, 200);
  const d2 = await r2.json();
  assert.equal(d2.scanned, true);
  assert.equal(d2.accountChanged, false);
  const st2 = await (await fetch(base + '/api/auth/status', { headers: { Cookie: cookie } })).json();
  assert.equal(st2.cursor.phase, 'month_stats');
  assert.equal(st2.cursor.monthIdx, 3);
});

test('充电扩展：统计/费用/家充桩/公共订单只读落库、视图合并、历史跳过与失败隔离', async (t) => {
  const s = await startLocalServer({
    port: 0, host: '127.0.0.1', dbPath: path.join(tmpDir, 'charge-extras-test.db'),
    envFilePath: null, credentials: { ADMIN_PASSWORD, AUTH_SECRET }, autoSync: false, log: false,
  });
  const realFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = realFetch; await s.close(); });

  const today = cstDay(0);
  const cy = Number(today.slice(0, 4)), cm = Number(today.slice(4, 6));
  const py = cm === 1 ? cy - 1 : cy, pm = cm === 1 ? 12 : cm - 1;
  const curMonth = today.slice(0, 6), curYear = today.slice(0, 4);
  const prevMonth = `${py}${pad2(pm)}`;

  await saveAuth(s.env.DB, AUTH_SECRET, {
    passToken: 'fake-pass', userId: 'charge-user', ssecurity: 'ss',
    serviceToken: 'fake-service', cUserId: 'fake-cuser', xiaomiUserId: 'fake-cuser',
    ph: 'ph', slh: '', deviceId: 'dev', mobileId: 'mob',
  });
  await setState(s.env.DB, 'sync_cursor', { phase: 'trip_days', vid: 'vid-ce-test', dayIdx: 2 });
  await saveRaw(s.env.DB, 'queryChargeMonths', { beginYear: String(py), beginMonth: pad2(pm), endYear: String(cy), endMonth: pad2(cm) }, 'vid-ce-test');

  const orders = Array.from({ length: 52 }, (_, i) => ({
    orderId: `ord-${i + 1}`, stationName: `测试充电站${i + 1}`, createTime: 1798041603000 - i * 3600000,
    energy: '10.5', fee: '12.34', orderStatus: i === 0 ? 60 : 50,
    points: { pointsCount: i % 3 }, card: { cardDeductAmount: i % 2 ? '2.00' : '0' },
  }));
  const calls = [];
  let failMonthStats = false;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('https://account.xiaomi.com/')) return new Response('&&&START&&&{"code":999}', { status: 200 });
    if (!url.startsWith('https://mobile.iccc.xiaomiev.com/')) return realFetch(input, init);
    const pathname = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ path: pathname, body });
    let payload;
    if (pathname.endsWith('/loginDevice')) payload = { code: 200, message: '操作成功' };
    else if (pathname.endsWith('/data-stats/charging/queryMonthStats')) {
      if (failMonthStats) payload = { code: 1004, message: '人车绑定关系认证失败', data: null };
      else payload = { code: 200, data: { totalChargeEnergy: '100.5', totalPrice: '50.25', totalAcEnergy: '80.0', totalDcEnergy: '20.5', dayDetails: [{ day: 1, acEnergy: '30', dcEnergy: '0' }, { day: 2, acEnergy: '0', dcEnergy: '12.5' }, { day: 3, acEnergy: '0', dcEnergy: '0' }] } };
    } else if (pathname.endsWith('/data-stats/charging/queryYearStats')) payload = { code: 200, data: { totalChargeEnergy: '1200.5', totalPrice: '600.25', totalAcEnergy: '900', totalDcEnergy: '300.5', monthDetails: [{ month: Number(curMonth), acEnergy: '80', dcEnergy: '20' }] } };
    else if (pathname.endsWith('/data-stats/charging/chargePrice')) payload = { code: 200, data: { defaultAcPrice: '0.5', defaultDcPrice: '1.2', useCustomAcPrice: true, useCustomDcPrice: false, customAcPrice: '0.38', customDcPrice: '0' } };
    else if (pathname.endsWith('/charging/pri/info/pile-list')) payload = { code: 200, data: { piles: [{ equipmentId: 'PILE-1', name: '家充桩', onlineStatus: 1, bindStatus: 1, upgrade: 0 }] } };
    else if (pathname.endsWith('/charging/pri/info/pile-info')) payload = { code: 200, data: { equipmentModel: 'Mi Charger', firmwareVersion: '1.2.3', equipmentStatus: 1, signalLevel: 4, chargingPower: 7, clockCharge: { status: 1 } } };
    else if (pathname.endsWith('/charging/pri/info/charging-statistics')) payload = { code: 200, data: { monthChargingQuantity: '12.5', yearChargingQuantity: '345.6' } };
    else if (pathname.endsWith('/charging/pri/info/charging-history')) payload = { code: 200, data: { list: [
      { tradeId: 'trade-1', chargingStartTime: 1798041603000, chargingEndTime: 1798043403000, chargingQuantity: '12.5', time: 30, errorCode: '' },
      { tradeId: 'trade-2', chargingStartTime: 1798128003000, chargingEndTime: 1798131603000, chargingQuantity: '20.0', time: 60, errorCode: '' },
    ] } };
    else if (pathname.endsWith('/charging/pri/info/car-list')) payload = { code: 200, data: { carList: [{ vid: 'vid-ce-test', name: '测试车', status: 1 }] } };
    else if (pathname.endsWith('/charging/v2/pub/app/orderList')) {
      const p = Number(body.pageNum || 1), size = Number(body.pageSize || 20);
      payload = { code: 200, data: { list: orders.slice((p - 1) * size, p * size) } };
    } else throw new Error('未 mock 的充电接口：' + pathname);
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  // 第一次拉取：全部成功
  const first = await syncChargeExtras(s.env);
  assert.equal(first.ok, true, JSON.stringify(first.status));
  assert.deepEqual(first.status.errors, []);
  assert.equal(first.status.counts.monthStats, 2);
  assert.equal(first.status.counts.yearStats, 1);
  assert.equal(first.status.counts.price, 1);
  assert.equal(first.status.counts.piles, 1);
  assert.equal(first.status.counts.pileInfos, 1);
  assert.equal(first.status.counts.pileStats, 1);
  assert.equal(first.status.counts.pileHistory, 2);
  assert.equal(first.status.counts.pileCars, 1);
  assert.equal(first.status.counts.publicOrders, 52);

  const callCount = (suffix) => calls.filter(c => c.path.endsWith(suffix)).length;
  assert.equal(callCount('/data-stats/charging/queryMonthStats'), 2);
  assert.equal(callCount('/data-stats/charging/queryYearStats'), 1);
  assert.equal(callCount('/charging/pri/info/pile-info'), 1);
  assert.equal(callCount('/charging/v2/pub/app/orderList'), 2, '52 条订单应翻两页拉完');
  const pileListCall = calls.find(c => c.path.endsWith('/charging/pri/info/pile-list'));
  assert.equal(pileListCall.body.deviceModel, '25128PNA1C', 'pile-list 请求体需带设备画像');
  const pileInfoCall = calls.find(c => c.path.endsWith('/charging/pri/info/pile-info'));
  assert.equal(pileInfoCall.body.equipmentId, 'PILE-1');
  const pileStatsCall = calls.find(c => c.path.endsWith('/charging/pri/info/charging-statistics'));
  assert.equal(pileStatsCall.body.equipmentId, 'PILE-1');
  assert.equal(typeof pileStatsCall.body.time, 'number');
  const pileHistCall = calls.find(c => c.path.endsWith('/charging/pri/info/charging-history'));
  assert.ok(pileHistCall.body.endTime - pileHistCall.body.startTime === 365 * 86400000, '家充桩历史取近一年区间');
  const orderCall = calls.find(c => c.path.endsWith('/orderList'));
  assert.equal(orderCall.body.pageNum, 1);
  assert.equal(orderCall.body.pageSize, 50);

  // 原始记录按新 source/主键/日期落库
  const monthRow = await s.env.DB.prepare("SELECT biz_key, occurred_on, raw_json FROM raw_records WHERE source='charge/month-stats' AND biz_key=?").bind(curMonth).first();
  assert.ok(monthRow);
  assert.equal(monthRow.occurred_on, `${curYear}-${curMonth.slice(4, 6)}`);
  assert.equal(JSON.parse(monthRow.raw_json).totalPrice, '50.25');
  const priceRow = await s.env.DB.prepare("SELECT raw_json FROM raw_records WHERE source='charge/price' AND biz_key='config'").first();
  assert.equal(JSON.parse(priceRow.raw_json).customAcPrice, '0.38');
  const statsRow = await s.env.DB.prepare("SELECT biz_key, raw_json FROM raw_records WHERE source='charging/pile-stats'").first();
  assert.ok(statsRow.biz_key.startsWith('PILE-1:'));
  assert.equal(JSON.parse(statsRow.raw_json).monthChargingQuantity, '12.5');
  const histCount = await s.env.DB.prepare("SELECT COUNT(*) AS n FROM raw_records WHERE source='charging/pile-history'").first();
  assert.equal(histCount.n, 2);
  const orderCount = await s.env.DB.prepare("SELECT COUNT(*) AS n FROM raw_records WHERE source='charge/public-order'").first();
  assert.equal(orderCount.n, 52);

  // 主同步游标不被充电扩展同步改动
  const curRow = await s.env.DB.prepare("SELECT value FROM sync_state WHERE key='sync_cursor'").first();
  assert.deepEqual(JSON.parse(curRow.value), { phase: 'trip_days', vid: 'vid-ce-test', dayIdx: 2 });

  // 视图合并：家充桩 + 详情 + 统计 + 绑定车辆；订单/会话可读；价格配置可读
  const view = await loadChargeExtrasView(s.env.DB);
  assert.equal(view.months.length, 2);
  assert.equal(view.years.length, 1);
  assert.equal(view.price.defaultAcPrice, '0.5');
  assert.equal(view.piles.length, 1);
  assert.equal(view.piles[0].info.firmwareVersion, '1.2.3');
  assert.equal(view.piles[0].stats.monthChargingQuantity, '12.5');
  assert.equal(view.piles[0].cars.length, 1);
  assert.equal(view.homeChargingSessions.length, 2);
  assert.equal(view.publicOrders.length, 52);
  assert.equal(view.publicOrders[0].orderId, 'ord-1');
  assert.equal(view.status.ok, true);

  // 第二次拉取：已存储的历史月份/年份不重复请求，本月/当年仍会刷新
  calls.length = 0;
  const second = await syncChargeExtras(s.env);
  assert.equal(second.ok, true, JSON.stringify(second.status));
  assert.equal(second.status.counts.monthStats, 1, '只应刷新当月，历史月已存在跳过');
  assert.equal(second.status.counts.yearStats, 1, '当年每年刷新一次');
  assert.equal(callCount('/data-stats/charging/queryMonthStats'), 1);
  assert.ok(calls.some(c => c.body.month === curMonth));
  assert.ok(!calls.some(c => c.body.month === prevMonth));

  // 失败隔离：当月统计返回 1004 时只记录该错误，其它接口仍正常保存，主游标不动
  failMonthStats = true;
  calls.length = 0;
  const prevOk = second.status.lastOk;
  const third = await syncChargeExtras(s.env);
  assert.equal(third.ok, false);
  assert.ok(third.status.errors.some(x => x.includes('code=1004')), JSON.stringify(third.status.errors));
  assert.equal(third.status.lastOk, prevOk, '部分失败不应刷新 lastOk');
  assert.equal(third.status.counts.price, 1, '其它接口应继续成功');
  assert.equal(third.status.counts.piles, 1);
  failMonthStats = false;
});

test('自动同步默认关闭：不联网不触发；设置页开启后才定时触发，关闭后停止；手动接口始终可用', async (t) => {
  const realFetch = globalThis.fetch;
  const s = await startLocalServer({
    port: 0, host: '127.0.0.1', dbPath: path.join(tmpDir, 'auto-sync-optional-test.db'),
    envFilePath: null, credentials: { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD, AUTH_SECRET },
    log: false, intervalMs: 800, autoSyncCheckMs: 25,
  });
  t.after(async () => { globalThis.fetch = realFetch; await s.close(); });
  const base = `http://127.0.0.1:${s.port}`;
  let externalFetchAttempts = 0;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith(base + '/')) return realFetch(input, init);
    externalFetchAttempts++;
    throw new Error('默认关闭/关闭后不应访问外部（含小米）接口：' + url);
  };

  const login = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = cookieHeader(login.headers.get('set-cookie'));
  const getJson = async (path) => (await fetch(base + path, { headers: { Cookie: cookie } })).json();
  const postJson = async (path, body) => (await fetch(base + path, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json();

  // 1) 默认（数据库没有 auto_sync_enabled 行）：配置显示关闭，检查器 tick 多次也不触发任何同步，不访问外网
  const cfgDefault = await getJson('/api/config');
  assert.equal(cfgDefault.autoSyncEnabled, false, '自动同步默认必须关闭');
  await sleep(160);
  assert.equal(s.getStats().scheduledRuns, 0, '默认关闭时 ticker 不应触发同步');
  assert.equal(externalFetchAttempts, 0, '默认关闭时不得发起任何外部请求');

  // 2) Worker scheduled 同样受设置保护：关闭时直接返回，不创建主同步游标/不发请求
  const pending = [];
  await worker.scheduled({ cron: '0 * * * *' }, s.env, { waitUntil(p) { pending.push(p); } });
  await Promise.all(pending);
  const cursorAfterDisabledCron = await s.env.DB.prepare("SELECT COUNT(*) AS n FROM sync_state WHERE key='sync_cursor'").first();
  assert.equal(cursorAfterDisabledCron.n, 0, '未开启时 Worker scheduled 不应真正执行 syncStep');
  assert.equal(externalFetchAttempts, 0);

  // 3) 手动同步入口不依赖自动同步开关：仍会执行（本测试没有保存小米凭据，因此会快速返回未绑定错误）
  const manual = await fetch(base + '/api/sync', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(manual.status, 500);
  const manualBody = await manual.json();
  assert.match(manualBody.error, /未绑定小米账号/);

  // 4) 在设置页显式开启：配置变 true；ticker 在 1 秒内触发一次后台同步
  const on = await postJson('/api/settings', { autoSyncEnabled: true });
  assert.equal(on.ok, true);
  assert.equal(on.autoSyncEnabled, true);
  assert.equal((await getJson('/api/config')).autoSyncEnabled, true);
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && s.getStats().scheduledRuns < 1) await sleep(20);
  assert.ok(s.getStats().scheduledRuns >= 1, '开启后后台检查器应触发同步');
  assert.equal(externalFetchAttempts, 0, '没有保存小米凭据时 syncStep 应在本地就停止，不访问外网');

  // 5) 不到间隔不会重复触发（intervalMs=800ms）
  const runsAfterFirst = s.getStats().scheduledRuns;
  await sleep(180);
  assert.equal(s.getStats().scheduledRuns, runsAfterFirst, '未到间隔不应重复触发');

  // 6) 关闭后不再触发，并保存为关闭
  const off = await postJson('/api/settings', { autoSyncEnabled: false });
  assert.equal(off.autoSyncEnabled, false);
  await sleep(60);
  const runsAfterOff = s.getStats().scheduledRuns;
  await sleep(220);
  assert.equal(s.getStats().scheduledRuns, runsAfterOff, '关闭自动同步后 ticker 不应再触发');
  assert.equal((await getJson('/api/config')).autoSyncEnabled, false);
  const stored = await s.env.DB.prepare("SELECT value FROM settings WHERE key='auto_sync_enabled'").first();
  assert.equal(stored.value, '0');
});

test('里程视图：缺月报的月份用行程列表日汇总补齐，实时里程保留尾点并单独给出行程合计', async (t) => {
  const s = await startLocalServer({
    port: 0, host: '127.0.0.1', dbPath: path.join(tmpDir, 'mileage-view-test.db'),
    envFilePath: null, credentials: { ADMIN_PASSWORD, AUTH_SECRET }, autoSync: false, log: false,
  });
  t.after(async () => { await s.close(); });
  const cstNow = new Date(Date.now() + 8 * 3600000);
  const y = cstNow.getUTCFullYear(), m = cstNow.getUTCMonth() + 1, d = cstNow.getUTCDate();
  const today = `${y}${pad2(m)}${pad2(d)}`, todayIso = `${y}-${pad2(m)}-${pad2(d)}`;
  const prev = new Date(Date.UTC(y, m - 2, 1));
  const py = prev.getUTCFullYear(), pm = prev.getUTCMonth() + 1, pMonth = `${py}${pad2(pm)}`;

  await saveRaw(s.env.DB, 'queryMonthStats', {
    month: pMonth, commonStats: { monthMileage: '10.0' },
    dayStats: { dayMileages: [{ date: `${pMonth}01`, mileage: '5.0' }, { date: `${pMonth}02`, mileage: '5.0' }] },
  }, 'vid-mileage');
  await saveRaw(s.env.DB, 'trip/list', {
    dayStr: today, summary: { dayDrivingMileage: 2500 },
    carTripList: [{ tripId: 'mileage-trip-1', drivingMileage: 2500, drivingDuration: 600000, tripStartTime: Date.now() - 3600000 }],
  }, 'vid-mileage');
  await saveRaw(s.env.DB, 'refreshResults', { iids: [{ iid: '13.2.1', value: 15, timestamp: Date.now() }] }, 'vid-mileage');

  const base = `http://127.0.0.1:${s.port}`;
  const login = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = cookieHeader(login.headers.get('set-cookie'));
  const v = await (await fetch(base + '/api/views', { headers: { Cookie: cookie } })).json();
  assert.ok(v.mileage, '应返回里程视图');
  assert.deepEqual(v.mileage.provisionalMonths, [`${y}-${pad2(m)}`], '当前月没有月报时应标为行程列表暂补');
  const last = v.mileage.points[v.mileage.points.length - 1];
  assert.equal(last[0], todayIso);
  assert.equal(last[1], 12.5, '10 km 月报 + 2.5 km 行程列表日汇总');
  assert.equal(v.mileage.statsThrough, todayIso);
  assert.equal(v.mileage.current, 15);
  assert.deepEqual(v.mileage.tail, [todayIso, 15], '最后一天已补日数据时仍应保留实时里程尾点');
  assert.equal(v.mileage.tripKm, 2.5);
  assert.equal(v.mileage.tripCount, 1);
});

test('驾驶评分汇总：全部行程分项取平均、保持维度顺序、缺评分详情不参与', async (t) => {
  const s = await startLocalServer({
    port: 0, host: '127.0.0.1', dbPath: path.join(tmpDir, 'driving-scores-test.db'),
    envFilePath: null, credentials: { ADMIN_PASSWORD, AUTH_SECRET }, autoSync: false, log: false,
  });
  t.after(async () => { await s.close(); });
  const scores = (a, b, c, d, e) => [{ item: '安全', score: a }, { item: '节能', score: b }, { item: '舒适', score: c }, { item: '智能', score: d }, { item: '文明', score: e }];
  await saveRaw(s.env.DB, 'trip/detail', { tripId: 'score-trip-1', tripStartTime: '2026-12-25 10:00:00', drivingPerformance: scores(100, 100, 100, 100, 100) }, 'vid-score');
  await saveRaw(s.env.DB, 'trip/detail', { tripId: 'score-trip-2', tripStartTime: '2026-12-26 09:00:00', drivingPerformance: scores(80, 60, 70, 90, 100) }, 'vid-score');
  await saveRaw(s.env.DB, 'trip/detail', { tripId: 'score-trip-no-perf', tripStartTime: '2026-12-26 10:00:00', drivingPerformance: null }, 'vid-score');

  const base = `http://127.0.0.1:${s.port}`;
  const login = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = cookieHeader(login.headers.get('set-cookie'));
  const v = await (await fetch(base + '/api/views', { headers: { Cookie: cookie } })).json();
  const ds = v.drivingScores;
  assert.ok(ds, '首页视图应包含驾驶评分汇总');
  assert.equal(ds.detailCount, 3, '详情总数包含没有评分的记录');
  assert.equal(ds.tripCount, 2, '只有含有效评分的 2 条行程参与平均');
  assert.equal(ds.overallAvg, 90, '(500 + 400) / 10');
  assert.deepEqual(ds.items.map(x => x.item), ['安全', '节能', '舒适', '智能', '文明']);
  assert.deepEqual(ds.items.map(x => x.avg), [90, 80, 85, 95, 100]);
  assert.deepEqual(ds.items.map(x => x.count), [2, 2, 2, 2, 2]);
  assert.equal(ds.items[0].min, 80);
  assert.equal(ds.items[0].max, 100);
});
