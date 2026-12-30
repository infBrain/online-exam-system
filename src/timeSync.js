const { TIME_SYNC_URL, TIME_SYNC_TIMEOUT_MS } = require('./config');

const state = {
  offsetMs: 0,
  synced: false,
  source: 'local',
  lastSyncedAt: null,
  lastRttMs: null,
  lastError: null
};

function parseSuningTimeMs(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  try {
    const data = JSON.parse(text);
    // Suning API format: { "sysTime2": "2026-12-30 10:22:35", "sysTime1": "20261230102235" } (UTC+8)
    if (typeof data.sysTime2 === 'string') {
      const m = data.sysTime2.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
      if (m) {
        const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`);
        if (Number.isFinite(ms)) return { ms, resolutionHalfMs: 500 };
      }
    }
    if (typeof data.sysTime1 === 'string') {
      const m = data.sysTime1.trim().match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
      if (m) {
        const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`);
        if (Number.isFinite(ms)) return { ms, resolutionHalfMs: 500 };
      }
    }
    if (Number.isFinite(Number(data.timestamp))) {
      const val = Number(data.timestamp);
      return { ms: val < 1e12 ? val * 1000 : val, resolutionHalfMs: val < 1e12 ? 500 : 0 };
    }
  } catch {
    // Non-JSON body; caller may fall back to HTTP Date header
  }
  return null;
}

function getNowMs() {
  return Date.now() + state.offsetMs;
}

function getNowDate() {
  return new Date(getNowMs());
}

function getNowIso() {
  return new Date(getNowMs()).toISOString();
}

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

function formatBeijingDateTime(isoOrMs) {
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === '') return '-';
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return String(isoOrMs);
  const bj = new Date(d.getTime() + BEIJING_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, '0');
  return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}:${pad(bj.getUTCSeconds())}`;
}

function formatBeijingDate(isoOrMs) {
  const full = formatBeijingDateTime(isoOrMs);
  return full === '-' ? '' : full.slice(0, 10);
}

function getTimeSyncStatus() {
  const nowMs = getNowMs();
  return {
    synced: state.synced,
    source: state.source,
    offsetMs: state.offsetMs,
    lastSyncedAt: state.lastSyncedAt,
    lastRttMs: state.lastRttMs,
    lastError: state.lastError,
    serverNowMs: nowMs,
    serverNowIso: new Date(nowMs).toISOString()
  };
}

async function syncTimeNow({ url = TIME_SYNC_URL, timeoutMs = TIME_SYNC_TIMEOUT_MS } = {}) {
  const targetUrl = String(url || '').trim();
  if (!targetUrl || targetUrl.toLowerCase() === 'off' || targetUrl.toLowerCase() === 'false') {
    state.offsetMs = 0;
    state.synced = false;
    state.source = 'local';
    state.lastError = null;
    state.lastRttMs = null;
    return getTimeSyncStatus();
  }

  const t0 = Date.now();
  try {
    const resp = await fetch(targetUrl, {
      method: 'GET',
      headers: { Accept: 'application/json, text/plain, */*' },
      signal: AbortSignal.timeout(Math.max(500, Number(timeoutMs) || 3000))
    });
    const t1 = Date.now();
    const rttMs = Math.max(0, t1 - t0);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }

    const bodyText = await resp.text();
    let parsed = parseSuningTimeMs(bodyText);
    if (!parsed) {
      const dateHeader = resp.headers.get('date');
      if (dateHeader) {
        const headerMs = Date.parse(dateHeader);
        if (Number.isFinite(headerMs)) {
          parsed = { ms: headerMs, resolutionHalfMs: 500 };
        }
      }
    }
    if (!parsed) {
      throw new Error('无法解析在线时间接口返回内容');
    }

    const estimatedNowMs = parsed.ms + parsed.resolutionHalfMs + Math.round(rttMs / 2);
    state.offsetMs = Math.round(estimatedNowMs - t1);
    state.synced = true;
    state.source = targetUrl;
    state.lastRttMs = rttMs;
    state.lastError = null;
    state.lastSyncedAt = new Date(t1 + state.offsetMs).toISOString();
    return getTimeSyncStatus();
  } catch (err) {
    state.lastError = err && err.message ? err.message : '在线校时请求失败';
    if (!state.synced) {
      state.source = 'local';
    }
    return getTimeSyncStatus();
  }
}

function resetTimeSync() {
  state.offsetMs = 0;
  state.synced = false;
  state.source = 'local';
  state.lastSyncedAt = null;
  state.lastRttMs = null;
  state.lastError = null;
}

module.exports = {
  parseSuningTimeMs,
  getNowMs,
  getNowDate,
  getNowIso,
  formatBeijingDateTime,
  formatBeijingDate,
  getTimeSyncStatus,
  syncTimeNow,
  resetTimeSync
};
