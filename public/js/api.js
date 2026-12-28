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

  return {
    escapeHtml,
    showToast,
    apiFetch,
    formatDateTime,
    formatDuration,
    typeLabel,
    formatAnswerText
  };
})();
