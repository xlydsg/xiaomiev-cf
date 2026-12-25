// 小米 Passport 扫码协议 + ICCC 数据接口（Cloudflare Workers Fetch 实现）
import { ICCC_BASE, ACCOUNT_BASE, SID, CALLBACK, APP_PACKAGE, UA_HTTP, UA_PASSPORT, ICCC_DEVICE, CAR_VIEW_LIST, REFRESH_IIDS } from './constants.js';

export function parseXiaomi(text) {
  return JSON.parse(text.replace(/^\s*&&&START&&&/, '').replace('&&&START&&&', ''));
}

export function collectCookies(headers) {
  const out = {};
  const raw = headers.get('set-cookie');
  if (!raw) return out;
  for (const part of raw.split(/,(?=[^;,]+=)/)) {
    const first = part.split(';')[0].trim();
    const idx = first.indexOf('=');
    if (idx > 0) out[first.slice(0, idx).trim()] = first.slice(idx + 1).trim();
  }
  return out;
}

function passportInit(deviceId) {
  return {
    headers: {
      'User-Agent': UA_PASSPORT,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cookie': `deviceId=${deviceId}`,
    },
  };
}

// 1) 生成扫码登录二维码
export async function qrInit() {
  const deviceId = 'an_' + crypto.randomUUID().replace(/-/g, '');
  const p = new URLSearchParams({
    '_qrsize': '480',
    'qs': `%3Fsid%3D${SID}%26_json%3Dtrue`,
    'callback': CALLBACK,
    '_hasLogo': 'false',
    'sid': SID,
    'serviceParam': '',
    '_locale': 'zh_CN',
    '_dc': String(Date.now()),
  });
  const r = await fetch(`https://account.xiaomi.com/longPolling/loginUrl?${p}`, passportInit(deviceId));
  if (!r.ok) throw new Error(`qrInit HTTP ${r.status}`);
  const d = parseXiaomi(await r.text());
  if (!d.lp) throw new Error('qrInit 未返回长轮询地址');
  return { qr: d.qr, loginUrl: d.loginUrl, lp: d.lp, timeout: Number(d.timeout || 300), deviceId };
}

// 2) 长轮询等待扫码一次（约 55s，前端可循环调用）
export async function qrPoll(lpUrl, deviceId) {
  const r = await fetch(lpUrl, { ...passportInit(deviceId), signal: AbortSignal.timeout(58000) });
  if (r.status !== 200) return { scanned: false };
  const d = parseXiaomi(await r.text());
  if (!d.location) return { scanned: false };
  const loc = await fetch(d.location, passportInit(deviceId));
  const cookies = collectCookies(loc.headers);
  const serviceToken = cookies[`${SID}_serviceToken`] || cookies.serviceToken || '';
  // 关键：业务接口鉴权需要账号绑定的长 cUserId，不能用短数字 uid
  const cUserId = cookies.cUserId || d.cUserId || '';
  const auth = {
    passToken: d.passToken || cookies.passToken || '',
    userId: String(d.userId || ''),
    ssecurity: d.ssecurity || '',
    serviceToken,
    cUserId,
    xiaomiUserId: cUserId,
    ph: cookies[`${SID}_ph`] || cookies.ph || '',
    slh: cookies[`${SID}_slh`] || cookies.slh || '',
    deviceId,
    mobileId: crypto.randomUUID(),
  };
  if (!auth.serviceToken) throw new Error('扫码成功但未拿到 serviceToken');
  return { scanned: true, auth };
}

// 3) 用 passToken 静默续期 serviceToken（保留绑定的 cUserId）
export async function refreshAuth(auth) {
  const p = new URLSearchParams({
    '_json': 'true', 'appName': APP_PACKAGE, 'sid': SID, '_locale': 'zh_CN',
  });
  const cookie = `passToken=${auth.passToken}; userId=${auth.userId || ''}; deviceId=${auth.deviceId || ''}`;
  const r = await fetch(`${ACCOUNT_BASE}/serviceLogin?${p}`, {
    headers: { 'User-Agent': UA_PASSPORT, 'Cookie': cookie },
  });
  const d = parseXiaomi(await r.text());
  if (d.code !== 0 || !d.location) throw new Error(`passToken 失效(code=${d.code})，需重新扫码`);
  const loc = await fetch(d.location, { headers: { 'User-Agent': UA_PASSPORT, 'Cookie': cookie } });
  const c = collectCookies(loc.headers);
  return {
    ...auth,
    passToken: d.passToken || c.passToken || auth.passToken,
    serviceToken: c[`${SID}_serviceToken`] || c.serviceToken || auth.serviceToken,
    ssecurity: d.ssecurity || auth.ssecurity,
    cUserId: auth.cUserId || c.cUserId || d.cUserId || '',
    xiaomiUserId: auth.xiaomiUserId || auth.cUserId || c.cUserId || d.cUserId || '',
    ph: c[`${SID}_ph`] || c.ph || auth.ph,
    slh: c[`${SID}_slh`] || c.slh || auth.slh,
  };
}

function icccHeaders(auth) {
  const cUserId = auth.xiaomiUserId || auth.cUserId;
  const cookies = [`serviceToken=${auth.serviceToken}`, `cUserId=${cUserId}`];
  // 实测需要携带 ph / slh（若有）/ ssecurity 才会被 ICCC 认可
  if (auth.ph) cookies.push(`ph=${auth.ph}`, `${SID}_ph=${auth.ph}`);
  if (auth.slh) cookies.push(`slh=${auth.slh}`, `${SID}_slh=${auth.slh}`);
  if (auth.ssecurity) cookies.push(`ssecurity=${auth.ssecurity}`);
  return {
    'Content-Type': 'application/json; charset=UTF-8',
    'User-Agent': UA_HTTP,
    'accept': 'application/json, text/plain, */*',
    'accept-language': 'zh-CN',
    'request-source': 'app',
    'mobileid': auth.mobileId || '00000000-0000-0000-0000-000000000000',
    'deviceostype': ICCC_DEVICE.osType,
    'devicevendor': ICCC_DEVICE.vendor,
    'devicemodel': ICCC_DEVICE.model,
    'deviceosversion': ICCC_DEVICE.osVersion,
    'androidsdkversion': ICCC_DEVICE.androidSdk,
    'deviceappversion': ICCC_DEVICE.appVersion,
    'deviceappversionname': ICCC_DEVICE.appVersion,
    'deviceappversioncode': ICCC_DEVICE.appVersionCode,
    'devicereleasechannel': '1',
    'devicepackagetype': '1',
    'Cookie': cookies.join('; '),
  };
}

// 4) 调用 ICCC 业务接口
export async function apiCall(path, body, auth) {
  if (!auth?.serviceToken) throw new Error('未登录小米账号');
  if (!(auth.xiaomiUserId || auth.cUserId)) throw new Error('缺少 cUserId，请重新扫码绑定设备');
  const r = await fetch(ICCC_BASE + path, {
    method: 'POST',
    headers: icccHeaders(auth),
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let d = null;
  try { d = JSON.parse(text); } catch { /* 非 JSON 响应在下面统一报错 */ }
  if (!r.ok) {
    // 透传上游错误原因（如 1003 在其他设备登录 / 设备未注册），避免只看到干巴巴的 HTTP 401
    const upstreamMsg = d?.message || d?.desc || '';
    throw new Error(`ICCC ${path} HTTP ${r.status}${upstreamMsg ? '：' + upstreamMsg : ''}`);
  }
  if (!d) throw new Error(`ICCC ${path} 返回非 JSON 数据（HTTP ${r.status}）`);
  if (d?.code === 401) throw new Error('小米登录态失效，请重新扫码');
  return d;
}

// 4b) 注册车云设备会话：必须先于车辆/行程接口调用，否则 getUserCarListV3 会返回 401 code=1003
export async function loginDevice(auth) {
  return apiCall('/clientbusiness/IcccUserDeviceService/loginDevice', {
    infoBoxGroups: ['interact', 'notice', 'car', 'chosen'],
    pushType: '',
    regId: '',
    supportDuration: 1,
    deviceAppVersion: ICCC_DEVICE.appVersion,
    deviceModel: ICCC_DEVICE.model,
    deviceOsType: ICCC_DEVICE.osType,
    deviceOsVersion: ICCC_DEVICE.osVersion,
    deviceVendor: ICCC_DEVICE.vendor,
  }, auth);
}

// 部分 ICCC 接口（停车位、充电桩等）的 JSON body 需要携带与 headers 一致的设备画像
export function icccDeviceBody() {
  return {
    deviceAppVersion: ICCC_DEVICE.appVersion,
    deviceModel: ICCC_DEVICE.model,
    deviceOsType: ICCC_DEVICE.osType,
    deviceOsVersion: ICCC_DEVICE.osVersion,
    deviceVendor: ICCC_DEVICE.vendor,
  };
}

export const api = {
  getCarList: (a) => apiCall('/clientbusiness/IcccUserAuthService/getUserCarListV3', { viewList: CAR_VIEW_LIST }, a),
  getTripMonths: (a, vid) => apiCall('/trip/queryTripMonths', { vid }, a),
  getMonthStats: (a, vid, month) => apiCall('/trip/queryMonthStats', { vid, month }, a),
  getDataPage: (a, vid) => apiCall('/trip/dataPage', { vid }, a),
  getTripList: (a, vid, beginDate, direction = 1) => apiCall('/trip/list', {
    vid, direction, ...(beginDate ? { beginDate } : {}),
  }, a),
  getTripDetail: (a, tripId, vid) => apiCall('/trip/detail', { tripId, vid }, a),
  getTripTrack: (a, tripId, vid) => apiCall('/trip/track', { tripId, vid }, a),
  getChargeMonths: (a, vid) => apiCall('/data-stats/charging/queryMonths', { vid }, a),
  getChargeList: (a, vid, beginMonth, direction = 1) => apiCall('/data-stats/charging/chargeList', {
    vid, direction, ...(beginMonth ? { beginMonth } : {}),
  }, a),
  getParkingSpot: (a, vid) => apiCall('/datasync/widget/parking-spot/query', { vid }, a),
  getRefreshResults: (a, vid) => apiCall('/clientbusiness/IcccCarControlService/refreshResults', {
    vid, iids: REFRESH_IIDS,
  }, a),
  // ---- 充电统计 / 费用 / 家充桩（只读） ----
  getChargeMonthStats: (a, vid, month) => apiCall('/data-stats/charging/queryMonthStats', { vid, month }, a),
  getChargeYearStats: (a, vid, year) => apiCall('/data-stats/charging/queryYearStats', { vid, year }, a),
  getChargePrice: (a, vid) => apiCall('/data-stats/charging/chargePrice', { vid }, a),
  getHomePileList: (a) => apiCall('/charging/pri/info/pile-list', icccDeviceBody(), a),
  getHomePileInfo: (a, equipmentId) => apiCall('/charging/pri/info/pile-info', { ...icccDeviceBody(), equipmentId }, a),
  getHomePileStats: (a, equipmentId, at = Date.now()) => apiCall('/charging/pri/info/charging-statistics', { ...icccDeviceBody(), equipmentId, time: at }, a),
  getHomePileHistory: (a, equipmentId, startTime, endTime) => apiCall('/charging/pri/info/charging-history', {
    ...icccDeviceBody(), equipmentId, startTime, endTime,
  }, a),
  getHomePileCars: (a, equipmentId) => apiCall('/charging/pri/info/car-list', { ...icccDeviceBody(), equipmentId }, a),
  getPublicChargeOrders: (a, pageNum, pageSize) => apiCall('/charging/v2/pub/app/orderList', {
    ...icccDeviceBody(), pageNum, pageSize,
  }, a),
};

// getCarList 的 vid 由 encodeVin Base64 解码得到
export function decodeVid(car) {
  if (car?.vid) return String(car.vid);
  if (car?.encodeVin) {
    try {
      const bytes = Uint8Array.from(atob(car.encodeVin), c => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    } catch { /* ignore */ }
  }
  return '';
}
