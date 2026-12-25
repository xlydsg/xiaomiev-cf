// xiaomiev 本地自托管启动器（Node + 内置 SQLite，零第三方 npm 依赖）
// - 直接复用 src/index.js 的 Worker fetch / scheduled 逻辑
// - D1 用 node:sqlite 替代，数据落在本地 SQLite 文件（默认 data/xiaomiev.db，WAL 模式）
// - 默认监听 0.0.0.0，方便局域网与 EasyTier 虚拟网卡直接访问
// - 定时同步与手动 /api/sync 通过 env.runExclusiveSync 串行执行，避免并发写坏游标
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import worker from './src/index.js';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  console.error('当前 Node 不支持内置 node:sqlite，请使用 Node.js 22.13+（推荐 Node 24 LTS）后重试。');
  process.exit(1);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const SCHEMA_FILE = path.join(__dirname, 'schema', '001_init.sql');

const PLACEHOLDER_SECRETS = new Set(['', 'change_me', 'generate_with_openssl_rand_hex_32']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

export function parseEnvText(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const body = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = body.indexOf('=');
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = body.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function upsertEnvText(text, updates) {
  let lines = String(text || '').split(/\r?\n/);
  if (lines.length === 1 && lines[0] === '') lines = [];
  const remaining = { ...updates };
  lines = lines.map(line => {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && Object.prototype.hasOwnProperty.call(remaining, m[1])) {
      const key = m[1];
      const val = remaining[key];
      delete remaining[key];
      return `${key}=${val}`;
    }
    return line;
  });
  for (const [key, val] of Object.entries(remaining)) lines.push(`${key}=${val}`);
  return lines.join('\n').replace(/\n*$/, '') + '\n';
}

export function resolveLocalConfig({
  envFilePath = path.join(__dirname, '.env.local'),
  credentials = {},
  processEnv = process.env,
} = {}) {
  const fileVars = envFilePath && fs.existsSync(envFilePath)
    ? parseEnvText(fs.readFileSync(envFilePath, 'utf8'))
    : {};
  const cfg = { ...fileVars, ...processEnv, ...credentials };

  const toPersist = {};
  if (PLACEHOLDER_SECRETS.has(String(cfg.AUTH_SECRET || '').trim())) {
    cfg.AUTH_SECRET = crypto.randomBytes(32).toString('hex');
    toPersist.AUTH_SECRET = cfg.AUTH_SECRET;
  }
  let generatedPassword = false;
  if (PLACEHOLDER_SECRETS.has(String(cfg.ADMIN_PASSWORD || '').trim())) {
    cfg.ADMIN_PASSWORD = crypto.randomBytes(12).toString('base64url');
    toPersist.ADMIN_PASSWORD = cfg.ADMIN_PASSWORD;
    generatedPassword = true;
  }
  cfg.ADMIN_USERNAME = String(cfg.ADMIN_USERNAME || 'admin').trim() || 'admin';

  // 将自动生成的密钥持久化到本地 .env.local（重启保持一致），文件本身已被 .gitignore 忽略
  if (envFilePath && Object.keys(toPersist).length) {
    const header = '# 本地自托管配置（含密钥，已被 .gitignore 忽略，请勿提交或外发）\n';
    const prev = fs.existsSync(envFilePath) ? fs.readFileSync(envFilePath, 'utf8') : header;
    fs.writeFileSync(envFilePath, upsertEnvText(prev, toPersist), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(envFilePath, 0o600); } catch { /* Windows 下忽略 chmod 差异 */ }
  }

  return { cfg, generatedPassword, envFilePath };
}

function createD1(sqlite) {
  const stmtCache = new Map();
  const prep = (sql) => {
    let st = stmtCache.get(sql);
    if (!st) { st = sqlite.prepare(sql); stmtCache.set(sql, st); }
    return st;
  };

  class D1Statement {
    constructor(sql, params = []) { this.sql = sql; this.params = params; }
    bind(...params) { return new D1Statement(this.sql, params); }
    async first() { return prep(this.sql).get(...this.params) ?? null; }
    async all() {
      const rows = prep(this.sql).all(...this.params);
      return { success: true, results: rows, meta: { duration: 0, rows_read: rows.length, rows_written: 0 } };
    }
    async run() {
      const info = prep(this.sql).run(...this.params);
      const changes = Number(info.changes || 0);
      return {
        success: true,
        results: [],
        meta: { duration: 0, changes, last_row_id: Number(info.lastInsertRowid || 0), rows_read: 0, rows_written: changes },
      };
    }
  }

  return {
    prepare(sql) { return new D1Statement(sql); },
    async batch(statements) {
      if (!Array.isArray(statements) || !statements.length) return [];
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const out = [];
        for (const st of statements) {
          const info = sqlite.prepare(st.sql).run(...st.params);
          const changes = Number(info.changes || 0);
          out.push({ success: true, results: [], meta: { changes, last_row_id: Number(info.lastInsertRowid || 0) } });
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        try { sqlite.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
    },
    async exec(sql) { sqlite.exec(sql); return { success: true }; },
  };
}

function createStaticAssets() {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      let rel;
      try { rel = decodeURIComponent(url.pathname); } catch { rel = url.pathname; }
      if (rel.includes('\0')) return new Response('Not Found', { status: 404 });
      rel = rel.replace(/\\/g, '/');
      if (!rel || rel === '/' || rel.endsWith('/')) rel = (rel || '/') + 'index.html';
      const file = path.resolve(PUBLIC_DIR, '.' + rel);
      if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
        return new Response('Not Found', { status: 404 });
      }
      try {
        const stat = await fsp.stat(file);
        if (!stat.isFile()) return new Response('Not Found', { status: 404 });
        const data = await fsp.readFile(file);
        const ext = path.extname(file).toLowerCase();
        return new Response(data, {
          status: 200,
          headers: {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      } catch {
        return new Response('Not Found', { status: 404 });
      }
    },
  };
}

async function readRequestBody(req, limitBytes) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) {
      const err = new Error('Payload Too Large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

export async function startLocalServer(options = {}) {
  const port = options.port ?? Number(process.env.PORT || 8787);
  const host = options.host || process.env.HOST || '0.0.0.0';
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`非法端口：${port}`);

  const dbPath = options.dbPath || process.env.XIAOMIEV_DB || path.join(__dirname, 'data', 'xiaomiev.db');
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });

  const { cfg, generatedPassword, envFilePath } = resolveLocalConfig({
    envFilePath: options.envFilePath === undefined ? path.join(__dirname, '.env.local') : options.envFilePath,
    credentials: options.credentials || {},
  });

  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec('PRAGMA journal_mode = WAL');
  sqlite.exec('PRAGMA busy_timeout = 5000');
  sqlite.exec(fs.readFileSync(SCHEMA_FILE, 'utf8'));

  // 单航班串行队列：任何时刻最多一个同步任务在执行，定时与手动共用
  let syncTail = Promise.resolve();
  let activeSyncs = 0;
  let maxConcurrentSyncs = 0;
  let scheduledRuns = 0;
  const runExclusiveSync = (fn) => {
    const runNext = async () => {
      activeSyncs++;
      maxConcurrentSyncs = Math.max(maxConcurrentSyncs, activeSyncs);
      try { return await fn(); } finally { activeSyncs--; }
    };
    const p = syncTail.then(runNext, runNext);
    syncTail = p.catch(() => {});
    return p;
  };

  const env = {
    DB: createD1(sqlite),
    ASSETS: createStaticAssets(),
    LOCAL_HTTP: '1', // 本地 HTTP（含 EasyTier IP）必须省略 Secure，否则浏览器拒存会话 Cookie
    ADMIN_USERNAME: cfg.ADMIN_USERNAME,
    ADMIN_PASSWORD: cfg.ADMIN_PASSWORD,
    AUTH_SECRET: cfg.AUTH_SECRET,
    AMAP_KEY: cfg.AMAP_KEY || '',
    AMAP_SECURITY_CODE: cfg.AMAP_SECURITY_CODE || '',
    runExclusiveSync,
  };

  const baseCtx = {
    waitUntil(promise) {
      Promise.resolve(promise).catch(e => console.error('[waitUntil]', e?.message || e));
    },
    passThroughOnException() {},
  };

  // 后台定时同步：跟踪 worker.scheduled 内部 ctx.waitUntil 的所有任务并真正等它们结束
  let timerBusy = false;
  async function runScheduledOnce(reason = 'timer') {
    if (timerBusy) return { skipped: true };
    timerBusy = true;
    scheduledRuns++;
    const started = Date.now();
    const pending = [];
    const ctx = {
      waitUntil(promise) {
        pending.push(Promise.resolve(promise).catch(e => {
          console.error(`[scheduled:${reason}]`, e?.message || e);
        }));
      },
    };
    try {
      await worker.scheduled({ cron: '0 * * * *' }, env, ctx);
      await Promise.all(pending);
      if (options.log !== false) {
        const row = await env.DB.prepare("SELECT value FROM sync_state WHERE key = 'sync_cursor'").first();
        let cur = {};
        try { cur = row?.value ? JSON.parse(row.value) : {}; } catch { /* ignore */ }
        const secs = ((Date.now() - started) / 1000).toFixed(1);
        console.log(`[同步] 后台同步批次结束（${secs}s，阶段=${cur.phase || '-'}，累计入库=${cur.records ?? 0}${cur.lastError ? '，最近异常=' + cur.lastError : ''}）`);
      }
      return { skipped: false };
    } finally {
      timerBusy = false;
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host || `127.0.0.1:${port}`;
      const url = new URL(req.url || '/', `http://${hostHeader}`);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) v.forEach(x => headers.append(k, x));
        else headers.set(k, v);
      }
      const body = await readRequestBody(req, 5 * 1024 * 1024);
      const request = new Request(url, { method: req.method || 'GET', headers, body });
      const response = await worker.fetch(request, env, baseCtx);

      res.statusCode = response.status;
      response.headers.forEach((v, k) => {
        if (k.toLowerCase() === 'set-cookie') return;
        res.setHeader(k, v);
      });
      const setCookies = typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [];
      if (setCookies.length) res.setHeader('Set-Cookie', setCookies);
      else if (response.headers.get('set-cookie')) res.setHeader('Set-Cookie', response.headers.get('set-cookie'));

      if (!res.hasHeader('X-Content-Type-Options')) res.setHeader('X-Content-Type-Options', 'nosniff');
      if (!res.hasHeader('Referrer-Policy')) res.setHeader('Referrer-Policy', 'same-origin');
      if (!res.hasHeader('Cache-Control') && url.pathname.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');

      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (e) {
      const status = e?.statusCode === 413 ? 413 : 500;
      if (!res.headersSent) res.statusCode = status;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(status === 413 ? 'Payload Too Large' : 'Internal Error', () => {
        if (status === 413) req.socket.destroy();
      });
      if (status === 500 && options.log !== false) console.error('[server]', e?.message || e);
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      reject(new Error(`端口 ${host}:${port} 启动失败：${err.code === 'EADDRINUSE' ? '端口已被占用，请更换 PORT 或关闭占用进程' : err.message}`));
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  const actualPort = server.address().port;
  const rawIntervalMs = options.intervalMs ?? Number(process.env.SYNC_INTERVAL_MINUTES ?? 60) * 60 * 1000;
  const intervalMs = Number.isFinite(rawIntervalMs) && rawIntervalMs > 0 ? rawIntervalMs : 60 * 60 * 1000;
  const rawCheckMs = options.autoSyncCheckMs ?? Number(process.env.AUTO_SYNC_CHECK_SECONDS ?? 30) * 1000;
  const autoSyncCheckMs = Number.isFinite(rawCheckMs) && rawCheckMs > 0 ? rawCheckMs : 30 * 1000;
  let autoSyncTicker = null;
  let autoSyncLastAttempt = 0;
  let closed = false;

  // 可选自动同步：数据库 settings.auto_sync_enabled 默认为不存在（=关闭）。
  // 关闭时这里只读本地 SQLite 设置，不会访问任何小米接口；手动 /api/sync 完全不受影响。
  async function runAutoSyncCheck() {
    if (closed || options.autoSync === false) return false;
    let enabled = false;
    try {
      const row = await env.DB.prepare("SELECT value FROM settings WHERE key='auto_sync_enabled'").first();
      enabled = row?.value === '1';
    } catch { enabled = false; }
    if (!enabled) { autoSyncLastAttempt = 0; return false; }
    const now = Date.now();
    if (autoSyncLastAttempt && now - autoSyncLastAttempt < intervalMs) return false;
    autoSyncLastAttempt = now;
    await runScheduledOnce('auto');
    return true;
  }

  const startTimers = () => {
    if (options.autoSync === false || closed) return;
    autoSyncTicker = setInterval(() => { runAutoSyncCheck().catch(() => {}); }, autoSyncCheckMs);
  };
  startTimers();

  const close = async () => {
    if (closed) return;
    closed = true;
    if (autoSyncTicker) clearInterval(autoSyncTicker);
    await new Promise(resolve => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    try { sqlite.close(); } catch { /* ignore */ }
  };

  return {
    server,
    host,
    port: actualPort,
    dbPath,
    envFilePath,
    username: cfg.ADMIN_USERNAME,
    // 供启动横幅/测试查看；若密码来自已有配置，则从 cfg 原样返回
    password: cfg.ADMIN_PASSWORD,
    generatedPassword,
    env,
    sqlite,
    close,
    runScheduledOnce,
    runAutoSyncCheck,
    getStats() { return { activeSyncs, maxConcurrentSyncs, scheduledRuns }; },
  };
}

export function listLanAddresses() {
  const list = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      const isEasyTier = /easytier|^et_/i.test(name) || a.address.startsWith('10.144.');
      list.push({ name, address: a.address, kind: isEasyTier ? 'EasyTier 虚拟网卡' : '局域网网卡' });
    }
  }
  return list;
}

async function main() {
  try {
    const s = await startLocalServer();
    const line = '─'.repeat(58);
    console.log(`\n${line}`);
    console.log('  小米汽车数据台账 · 本地自托管已启动（Node + SQLite）');
    console.log(line);
    console.log(`  本机访问：     http://127.0.0.1:${s.port}`);
    for (const item of listLanAddresses()) {
      console.log(`  ${item.kind.padEnd(10, '　')} http://${item.address}:${s.port}  （${item.name}）`);
    }
    console.log(line);
    console.log(`  数据库文件：   ${s.dbPath}`);
    console.log(`  管理账号：     ${s.username}`);
    if (s.generatedPassword) {
      console.log(`  初始密码：     ${s.password}   ← 已自动生成并保存到 ${s.envFilePath}`);
      console.log('  （登录后可在「设置 → 修改管理账号」里改成自己的密码）');
    } else {
      console.log('  管理密码：     取自环境变量或 .env.local（若曾在网页改密，则以网页设置的密码为准）');
    }
    console.log('  自动同步：     默认关闭，仅在手动点击「立即同步」时请求小米；可在网页「设置」自行开启定时自动同步');
    console.log(line);
    console.log('  提示：其他设备通过 EasyTier 访问不通时，检查 Windows 防火墙是否放行该端口的入站 TCP。');
    console.log('  停止服务：     Ctrl+C\n');

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log('\n正在停止本地服务…');
      await s.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (e) {
    console.error('启动失败：' + (e?.message || e));
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
