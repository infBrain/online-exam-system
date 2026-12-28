window.ExamUI = (function () {
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(message, type = 'info') {
    let container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      container.className = 'toast-container';
      document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = `toast ${type !== 'info' ? `toast-${type}` : ''}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transition = 'opacity 180ms ease';
      setTimeout(() => toast.remove(), 200);
    }, 3200);
  }

  async function apiFetch(url, options = {}) {
    const opts = {
      credentials: 'same-origin',
      headers: {},
      ...options
    };
    if (opts.body && !(opts.body instanceof FormData) && typeof opts.body === 'object') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const resp = await fetch(url, opts);
    let data = null;
    const ct = resp.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      data = await resp.json();
    } else {
      data = await resp.text();
    }
    if (!resp.ok) {
      const msg = (data && typeof data === 'object' && data.error) ? data.error : `请求失败 (${resp.status})`;
      const err = new Error(msg);
      err.status = resp.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function formatDateTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatDuration(seconds) {
    const sec = Math.max(0, Math.round(Number(seconds) || 0));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m > 0 ? `${m}分${s}秒` : `${s}秒`;
  }

  function typeLabel(type) {
    if (type === 'multiple') return '多选题';
    if (type === 'judge') return '判断题';
    return '单选题';
  }

  function formatAnswerText(ans, type, options) {
    if (type === 'multiple') {
      const arr = Array.isArray(ans) ? ans : [];
      return arr.length ? arr.join('、') : '未作答';
    }
    if (!ans) return '未作答';
    if (type === 'judge' && Array.isArray(options)) {
      const opt = options.find((o) => o.key === ans);
      return opt ? `${ans} (${opt.text})` : String(ans);
    }
    return String(ans);
  }

  // ---------- RSA-OAEP password transport encryption ----------
  let keyInfoCache = null;

  function resetPublicKeyCache() {
    keyInfoCache = null;
  }

  async function getKeyInfo() {
    if (!keyInfoCache) {
      const info = await apiFetch('/api/auth/public-key');
      keyInfoCache = {
        keyId: info.keyId,
        publicKey: info.publicKey,
        clockOffsetMs: Number(info.serverNow) - Date.now()
      };
    }
    return keyInfoCache;
  }

  function randomNonce() {
    const bytes = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function bytesToBase64(bytes) {
    let bin = '';
    const arr = new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
    return btoa(bin);
  }

  function pemToDer(pem) {
    const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }

  function loadForge() {
    if (window.forge) return Promise.resolve(window.forge);
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/vendor/forge.min.js';
      script.onload = () => resolve(window.forge);
      script.onerror = () => reject(new Error('加密组件加载失败'));
      document.head.appendChild(script);
    });
  }

  async function encryptPassword(password) {
    const info = await getKeyInfo();
    const payload = JSON.stringify({
      p: String(password),
      ts: Date.now() + info.clockOffsetMs,
      n: randomNonce()
    });

    let encryptedPassword;
    if (window.crypto && window.crypto.subtle) {
      const key = await window.crypto.subtle.importKey(
        'spki',
        pemToDer(info.publicKey),
        { name: 'RSA-OAEP', hash: 'SHA-256' },
        false,
        ['encrypt']
      );
      const cipher = await window.crypto.subtle.encrypt(
        { name: 'RSA-OAEP' },
        key,
        new TextEncoder().encode(payload)
      );
      encryptedPassword = bytesToBase64(cipher);
    } else {
      // Plain-HTTP LAN access has no WebCrypto: fall back to node-forge
      const forge = await loadForge();
      const publicKey = forge.pki.publicKeyFromPem(info.publicKey);
      const cipher = publicKey.encrypt(forge.util.encodeUtf8(payload), 'RSA-OAEP', {
        md: forge.md.sha256.create(),
        mgf1: { md: forge.md.sha256.create() }
      });
      encryptedPassword = forge.util.encode64(cipher);
    }
    return { encryptedPassword, keyId: info.keyId };
  }

  // POST with a body builder; if the server key rotated (restart), refresh the key and retry once
  async function authPost(url, buildBody) {
    const send = async () => apiFetch(url, { method: 'POST', body: await buildBody() });
    try {
      return await send();
    } catch (err) {
      const code = err && err.data && err.data.code;
      if (code === 'KEY_EXPIRED' || code === 'REQUEST_EXPIRED') {
        resetPublicKeyCache();
        return send();
      }
      throw err;
    }
  }

  return {
    escapeHtml,
    showToast,
    apiFetch,
    encryptPassword,
    resetPublicKeyCache,
    authPost,
    formatDateTime,
    formatDuration,
    typeLabel,
    formatAnswerText
  };
})();
