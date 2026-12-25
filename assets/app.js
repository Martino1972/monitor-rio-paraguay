(function () {
  'use strict';

  // ==================== ESTADO GLOBAL ====================
  const state = {
    db: null,
    dataSourceLabel: '',
    unit: 'm',            // 'm' | 'msnm' | 'dual'
    datum: 'tradicional', // 'tradicional' (54.04) | 'ajustado' (54.11)
    scope: 'all',         // 'py' | 'all'
    axis: 'equi',         // 'equi' | 'km'
    stationId: 'asuncion',
    period: '30d',        // '15d' | '30d' | '90d' | '1y' | '5y' | '10y' | 'all' | 'custom'
    resolution: 'auto',   // 'auto' | 'daily' | 'weekly' | 'monthly' | 'yearly'
    yScale: 'auto',       // 'auto' | 'zero' | 'cotas'
    showCotas: true,
    showFloods: true,
    showMax: true,
    showMin: false,
    startMs: null,
    endMs: null,
    fullMinMs: null,
    fullMaxMs: null,
    tableFilter: 'all',
    tableSearch: '',
    sortCol: 'km',
    sortDir: 'desc',      // Norte -> Sur por defecto (km mayor a menor)
    layoutPref: 'auto',   // 'auto' | 'mobile' | 'desktop'
    layout: 'desktop',    // efectivo: 'mobile' | 'desktop'
    theme: 'light',       // 'light' | 'dark'
    hasCenteredProfile: false,
    forecastDb: null,
    fcStationId: 'asuncion',
    fcHorizon: 7,         // 5 | 7 | 10 (por defecto 7 días)
    fcShowLinear: false   // referencia lineal desactivada por defecto
  };

  const DAY_MS = 86400000;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  // ==================== DETECTOR DE DISPOSITIVO Y TEMA ====================
  function detectDeviceInfo() {
    const ua = navigator.userAgent || '';
    const uaDataMobile = Boolean(navigator.userAgentData && navigator.userAgentData.mobile);
    const uaRegexMobile = /Android|iPhone|iPod|Mobile|Windows Phone|BlackBerry/i.test(ua);
    const isIpad = /iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isCoarse = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    const width = window.innerWidth || document.documentElement.clientWidth || 1024;

    const uaMobile = uaDataMobile || uaRegexMobile;
    const isMobileAuto = uaMobile || width <= 768 || ((isCoarse || isIpad) && width <= 920);

    let reason = 'Escritorio';
    if (uaMobile) reason = 'User-Agent móvil';
    else if (width <= 768) reason = `Pantalla angosta (${width}px)`;
    else if (isCoarse && width <= 920) reason = `Táctil (${width}px)`;

    return {
      isMobileAuto,
      uaMobile,
      isCoarse,
      width,
      reason
    };
  }

  function applyLayout(shouldRerender = true) {
    const info = detectDeviceInfo();
    const nextLayout = state.layoutPref === 'auto'
      ? (info.isMobileAuto ? 'mobile' : 'desktop')
      : state.layoutPref;

    const changed = nextLayout !== state.layout;
    state.layout = nextLayout;
    document.documentElement.dataset.layout = nextLayout;

    setActiveSegment('layoutToggle', 'data-layout-pref', state.layoutPref);
    const badge = document.getElementById('deviceInfoBadge');
    if (badge) {
      const modeLabel = nextLayout === 'mobile' ? 'Móvil' : 'Escritorio';
      badge.textContent = state.layoutPref === 'auto'
        ? `${modeLabel} (${info.reason})`
        : `${modeLabel} (manual)`;
    }

    const tableSub = document.getElementById('tableSubtitle');
    if (tableSub) {
      tableSub.textContent = nextLayout === 'mobile'
        ? 'Tocá "Histórico" en cualquier estación para ver su evolución arriba.'
        : 'Ordená por cualquier columna haciendo clic en el encabezado. La columna resaltada sigue la unidad activa.';
    }

    if (changed && shouldRerender && state.db) {
      state.hasCenteredProfile = false;
      renderAll();
    }
  }

  function applyTheme(theme, persist = false) {
    state.theme = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = state.theme;
    if (persist) {
      try { localStorage.setItem('monitor_theme', state.theme); } catch (_) {}
    }
    const btn = document.getElementById('btnThemeToggle');
    if (btn) {
      btn.textContent = state.theme === 'dark' ? '☀ Claro' : '☾ Oscuro';
      btn.setAttribute('aria-pressed', String(state.theme === 'dark'));
    }
    if (state.db) {
      renderProfileChart();
      renderHistSection();
      renderForecastSection();
    }
  }

  function initPreferences() {
    try {
      const savedLayout = localStorage.getItem('monitor_layout');
      if (savedLayout === 'mobile' || savedLayout === 'desktop' || savedLayout === 'auto') {
        state.layoutPref = savedLayout;
      }
      const savedTheme = localStorage.getItem('monitor_theme');
      const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      state.theme = savedTheme || (prefersDark ? 'dark' : 'light');
    } catch (_) {
      state.theme = 'light';
    }
    applyTheme(state.theme, false);
    applyLayout(false);

    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const onThemeChange = e => {
        try {
          if (!localStorage.getItem('monitor_theme')) {
            applyTheme(e.matches ? 'dark' : 'light', false);
          }
        } catch (_) {}
      };
      if (mq.addEventListener) mq.addEventListener('change', onThemeChange);
    }
  }

  function getChartPalette() {
    const cs = getComputedStyle(document.documentElement);
    const get = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
    return {
      ink: get('--ink', '#0f172a'),
      inkMuted: get('--ink-muted', '#475569'),
      river: get('--river', '#0369a1'),
      riverDark: get('--river-dark', '#0c4a6e'),
      riverArea: get('--river-area', 'rgba(3, 105, 161, 0.13)'),
      msnm: get('--msnm', '#0f766e'),
      msnmArea: get('--msnm-area', 'rgba(15, 118, 110, 0.13)'),
      danger: get('--danger', '#dc2626'),
      ok: get('--ok', '#15803d'),
      fcBand: get('--fc-band', 'rgba(21, 128, 61, 0.16)'),
      fcZone: get('--fc-zone', 'rgba(21, 128, 61, 0.05)'),
      fcLinear: get('--fc-linear', '#7c3aed'),
      grid: get('--grid-line', '#e2e8f0'),
      axis: get('--axis-line', '#94a3b8'),
      surface: get('--surface', '#ffffff'),
      labelBg: get('--label-bg', 'rgba(255, 255, 255, 0.9)')
    };
  }

  function adaptColorForTheme(hex) {
    if (state.theme !== 'dark' || !hex) return hex;
    const map = {
      '#991b1b': '#f87171',
      '#dc2626': '#f87171',
      '#b45309': '#fbbf24',
      '#d97706': '#fbbf24',
      '#1d4ed8': '#60a5fa',
      '#7c3aed': '#c084fc',
      '#0f766e': '#2dd4bf',
      '#475569': '#cbd5e1',
      '#0369a1': '#38bdf8'
    };
    return map[String(hex).toLowerCase()] || hex;
  }

  // ==================== UTILIDADES ====================
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtNum(v, dec = 2) {
    if (v === null || v === undefined || Number.isNaN(v)) return '—';
    return Number(v).toLocaleString('es-PY', {
      minimumFractionDigits: dec,
      maximumFractionDigits: dec
    });
  }

  function fmtSigned(v, dec = 2, suffix = '') {
    if (v === null || v === undefined || Number.isNaN(v)) return '—';
    const sign = v > 0 ? '+' : '';
    return sign + fmtNum(v, dec) + suffix;
  }

  function parseIso(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  }

  function msToIso(ms) {
    const dt = new Date(ms);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function fmtDateDMY(iso) {
    if (!iso || iso.length < 10) return iso || '—';
    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
  }

  function fmtDateShort(ms, spanDays) {
    const dt = new Date(ms);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    if (spanDays > 1500) return String(y);
    if (spanDays > 180) return `${m}/${String(y).slice(-2)}`;
    return `${d}/${m}`;
  }

  function getAsuncionZero() {
    const datums = state.db && state.db.datums_asuncion;
    if (datums && datums[state.datum]) return Number(datums[state.datum].cero_msnm);
    return state.datum === 'ajustado' ? 54.11 : 54.04;
  }

  function getStationZero(est) {
    if (est.id === 'asuncion') return getAsuncionZero();
    return Number(est.cero_msnm);
  }

  function toMsnm(est, nivelM) {
    return Number(nivelM) + getStationZero(est);
  }

  function getStationById(id) {
    return state.db.estaciones.find(e => e.id === id) || state.db.estaciones[0];
  }

  function svgEl(tag, attrs = {}, text = null) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
    if (text !== null) el.textContent = text;
    return el;
  }

  function niceTicks(minV, maxV, count = 6) {
    if (!Number.isFinite(minV) || !Number.isFinite(maxV)) return [0, 1];
    if (Math.abs(maxV - minV) < 1e-6) {
      minV -= 1;
      maxV += 1;
    }
    const rawStep = (maxV - minV) / Math.max(2, count - 1);
    const pow = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const frac = rawStep / pow;
    let step;
    if (frac <= 1.2) step = 1 * pow;
    else if (frac <= 2.2) step = 2 * pow;
    else if (frac <= 5.2) step = 5 * pow;
    else step = 10 * pow;
    const start = Math.floor(minV / step) * step;
    const end = Math.ceil(maxV / step) * step;
    const ticks = [];
    for (let v = start; v <= end + step * 0.25; v += step) {
      ticks.push(Number(v.toFixed(6)));
    }
    return ticks;
  }

  function setActiveSegment(containerId, attrName, value) {
    const box = document.getElementById(containerId);
    if (!box) return;
    box.querySelectorAll('button').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute(attrName) === value);
    });
  }

  function setStatus(html, kind = 'ok') {
    const bar = document.getElementById('statusBar');
    const msg = document.getElementById('statusMessage');
    bar.className = 'status-bar' + (kind === 'warn' ? ' status-warn' : kind === 'error' ? ' status-error' : '');
    msg.innerHTML = html;
  }

  // ==================== CARGA DE BASE DE DATOS ====================
  async function loadDatabase() {
    const params = new URLSearchParams(window.location.search);
    const customUrl = params.get('data');
    const targetUrl = customUrl || './data/datos_rio_paraguay.json';

    try {
      const sep = targetUrl.includes('?') ? '&' : '?';
      const resp = await fetch(`${targetUrl}${sep}t=${Date.now()}`, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      validateDb(json);
      applyDatabase(json, customUrl ? `Remoto` : 'DMH · JSON');
      setStatus(
        `<span class="pill pill-ok">Base conectada</span> <span>Corte DMH: <strong>${escapeHtml(fmtDateDMY(json.metadata.fecha_corte))}</strong></span>`,
        'ok'
      );
      loadForecasts();
      return;
    } catch (err) {
      setStatus(
        `<span class="pill pill-danger">Sin base cargada</span> No se pudo leer <code>data/datos_rio_paraguay.json</code> (${escapeHtml(err.message)}). Usá <strong>Cargar JSON</strong> para abrir un archivo manual.`,
        'error'
      );
    }
  }

  async function loadForecasts() {
    try {
      const resp = await fetch(`./data/proyecciones_cuenca.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      if (!json || !json.estaciones) throw new Error('Estructura de proyecciones inválida.');
      state.forecastDb = json;
      populateForecastSelect();
      renderForecastSection();
    } catch (_) {
      state.forecastDb = null;
      renderForecastSection();
    }
  }

  function populateForecastSelect() {
    const sel = document.getElementById('fcStationSelect');
    if (!sel || !state.forecastDb || !state.forecastDb.estaciones) return;
    const order = (state.forecastDb.metadata && state.forecastDb.metadata.orden_estaciones)
      || Object.keys(state.forecastDb.estaciones);
    sel.innerHTML = '';
    order.forEach(sid => {
      const st = state.forecastDb.estaciones[sid];
      if (!st) return;
      const lastVal = st.series && st.series.length ? st.series[st.series.length - 1][1] : null;
      const opt = document.createElement('option');
      opt.value = sid;
      opt.textContent = lastVal !== null
        ? `${st.nombre} · ${fmtNum(lastVal)} m`
        : st.nombre;
      sel.appendChild(opt);
    });
    if (!state.forecastDb.estaciones[state.fcStationId]) {
      state.fcStationId = state.forecastDb.estaciones.asuncion ? 'asuncion' : order[0];
    }
    sel.value = state.fcStationId;
  }

  function validateDb(obj) {
    if (!obj || !Array.isArray(obj.estaciones) || obj.estaciones.length === 0) {
      throw new Error('Estructura JSON inválida (falta arreglo "estaciones").');
    }
  }

  const historyCache = new Map();   // stationId -> parsed sorted series[]
  const historyPending = new Map(); // stationId -> Promise

  function parseSeriesRows(raw, est) {
    const map = new Map();
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) {
        const pt = raw[i];
        if (Array.isArray(pt) && pt.length >= 2) {
          map.set(pt[0], {
            iso: pt[0],
            ms: parseIso(pt[0]),
            nivel_m: Number(pt[1]),
            origen: pt[2] || 'dmh'
          });
        }
      }
    }
    if (est && est.fecha && !map.has(est.fecha)) {
      map.set(est.fecha, {
        iso: est.fecha,
        ms: parseIso(est.fecha),
        nivel_m: Number(est.nivel_m),
        origen: 'dmh'
      });
    }
    return Array.from(map.values()).sort((a, b) => a.ms - b.ms);
  }

  function minMaxVals(arr) {
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    return [lo, hi];
  }

  function downsampleMinMax(points, maxBuckets) {
    if (points.length <= maxBuckets * 2) return points;
    const out = [points[0]];
    const step = (points.length - 2) / maxBuckets;
    for (let b = 0; b < maxBuckets; b++) {
      const s = Math.floor(1 + b * step);
      const e = Math.min(points.length - 1, Math.floor(1 + (b + 1) * step));
      if (s >= e) continue;
      let minPt = points[s];
      let maxPt = points[s];
      for (let i = s + 1; i < e; i++) {
        const p = points[i];
        if (p.nivel_m < minPt.nivel_m) minPt = p;
        if (p.nivel_m > maxPt.nivel_m) maxPt = p;
      }
      if (minPt === maxPt) {
        out.push(minPt);
      } else if (minPt.ms < maxPt.ms) {
        out.push(minPt, maxPt);
      } else {
        out.push(maxPt, minPt);
      }
    }
    out.push(points[points.length - 1]);
    return out;
  }

  function ensureStationHistory(stationId) {
    if (!state.db || !stationId) return Promise.resolve();
    if (historyCache.has(stationId)) return Promise.resolve();
    if (historyPending.has(stationId)) return historyPending.get(stationId);

    // Solo buscar archivo separado si no es un JSON cargado manualmente sin ruta remota
    const est = getStationById(stationId);
    const url = `./data/historico/${encodeURIComponent(stationId)}.json?t=${Date.now()}`;
    const prom = fetch(url, { cache: 'default' })
      .then(resp => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.json();
      })
      .then(payload => {
        const rows = Array.isArray(payload) ? payload : payload.series;
        if (Array.isArray(rows) && rows.length > 0) {
          historyCache.set(stationId, parseSeriesRows(rows, est));
        }
      })
      .catch(() => {
        // Si no existe archivo separado (ej. JSON local cargado a mano), usar series embebidas
      })
      .finally(() => {
        historyPending.delete(stationId);
        if (state.db && state.stationId === stationId) {
          syncStationBoundsAndPeriod(false);
          renderHistSection();
        }
      });

    historyPending.set(stationId, prom);
    return prom;
  }

  function applyDatabase(json, sourceLabel) {
    historyCache.clear();
    historyPending.clear();
    state.db = json;
    state.dataSourceLabel = sourceLabel;
    state.hasCenteredProfile = false;
    populateStationSelect();
    syncStationBoundsAndPeriod(true);
    renderAll();
    ensureStationHistory(state.stationId);
  }

  function populateStationSelect() {
    const sel = document.getElementById('stationSelect');
    const current = state.stationId;
    sel.innerHTML = '';
    state.db.estaciones.forEach(est => {
      const opt = document.createElement('option');
      opt.value = est.id;
      opt.textContent = `${est.nombre} (${est.pais}) — ${fmtNum(est.nivel_m)} m`;
      sel.appendChild(opt);
    });
    if (state.db.estaciones.some(e => e.id === current)) {
      sel.value = current;
    } else {
      state.stationId = 'asuncion';
      sel.value = state.stationId;
    }
  }

  // ==================== SERIES HISTÓRICAS ====================
  function getRawSeries(stationId) {
    if (historyCache.has(stationId)) return historyCache.get(stationId);
    const raw = (state.db.series_historicas && state.db.series_historicas[stationId]) || [];
    const est = getStationById(stationId);
    return parseSeriesRows(raw, est);
  }

  function aggregateSeries(points, resolution, spanDays) {
    let mode = resolution;
    if (mode === 'auto') {
      if (points.length <= 120 || spanDays <= 120) mode = 'daily';
      else if (spanDays <= 1100) mode = 'weekly';
      else mode = 'monthly';
    }
    if (mode === 'daily' || points.length <= 2) {
      return points.length > 1800 ? downsampleMinMax(points, 750) : points;
    }

    const buckets = new Map();
    for (let i = 0; i < points.length; i++) {
      const pt = points[i];
      const dt = new Date(pt.ms);
      const y = dt.getUTCFullYear();
      const m = dt.getUTCMonth();
      let key;
      if (mode === 'yearly') key = `${y}`;
      else if (mode === 'monthly') key = `${y}-${String(m + 1).padStart(2, '0')}`;
      else {
        const day = (dt.getUTCDay() + 6) % 7;
        const mon = pt.ms - day * DAY_MS;
        key = msToIso(mon);
      }
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(pt);
    }

    const agg = [];
    buckets.forEach(arr => {
      const hasHito = arr.find(p => p.origen === 'hito');
      if (hasHito) {
        agg.push(hasHito);
      } else {
        let sum = 0;
        for (let i = 0; i < arr.length; i++) sum += arr[i].nivel_m;
        const avg = sum / arr.length;
        const last = arr[arr.length - 1];
        agg.push({
          iso: last.iso,
          ms: last.ms,
          nivel_m: Number(avg.toFixed(2)),
          origen: last.origen
        });
      }
    });
    const sorted = agg.sort((a, b) => a.ms - b.ms);
    return sorted.length > 1800 ? downsampleMinMax(sorted, 750) : sorted;
  }

  function syncStationBoundsAndPeriod(resetPeriod = false) {
    const series = getRawSeries(state.stationId);
    if (series.length === 0) return;
    state.fullMinMs = series[0].ms;
    state.fullMaxMs = series[series.length - 1].ms;

    if (resetPeriod) {
      const has30d = series.filter(p => p.ms >= state.fullMaxMs - 30 * DAY_MS).length >= 2;
      if (!has30d) state.period = 'all';
    }
    if (state.period !== 'custom') {
      applyPeriodPreset(state.period);
    } else {
      state.startMs = Math.max(state.fullMinMs, Math.min(state.fullMaxMs, state.startMs || state.fullMinMs));
      state.endMs = Math.max(state.startMs, Math.min(state.fullMaxMs, state.endMs || state.fullMaxMs));
    }
  }

  function applyPeriodPreset(period) {
    state.period = period;
    setActiveSegment('periodToggle', 'data-period', period);
    const maxMs = state.fullMaxMs;
    const minMs = state.fullMinMs;
    const daysMap = {
      '15d': 15,
      '30d': 30,
      '90d': 90,
      '1y': 365,
      '5y': 365 * 5,
      '10y': 365 * 10
    };
    if (period === 'all' || !daysMap[period]) {
      state.startMs = minMs;
      state.endMs = maxMs;
    } else {
      state.endMs = maxMs;
      state.startMs = Math.max(minMs, maxMs - daysMap[period] * DAY_MS);
    }
    if (state.startMs >= state.endMs) state.startMs = minMs;
  }

  // ==================== RENDER GENERAL ====================
  function renderAll() {
    if (!state.db) return;
    renderHeader();
    renderKpis();
    renderProfileChart();
    renderHistSection();
    renderForecastSection();
    renderTable();
  }

  function renderHeader() {
    const meta = state.db.metadata;
    document.getElementById('hdrCorte').textContent =
      `Corte DMH: ${fmtDateDMY(meta.fecha_corte)} · ${state.db.estaciones.length} est. · 0 Asu: ${fmtNum(getAsuncionZero())} msnm`;
    document.getElementById('hdrFuenteBadge').textContent = state.dataSourceLabel;
    document.getElementById('footerSource').textContent = `Fuente: ${meta.fuente}.`;

    setActiveSegment('unitToggle', 'data-unit', state.unit);
    setActiveSegment('datumToggle', 'data-datum', state.datum);
    setActiveSegment('scopeToggle', 'data-scope', state.scope);
    setActiveSegment('axisToggle', 'data-axis', state.axis);
    setActiveSegment('tableFilterToggle', 'data-filter', state.tableFilter);
  }

  function renderKpis() {
    const asu = getStationById('asuncion');
    const zero = getAsuncionZero();
    const asuMsnm = asu.nivel_m + zero;
    const diff62 = asuMsnm - 62.0;
    const diff83 = asu.nivel_m - 9.01;
    const recs = state.db.estaciones.filter(e => e.record_hoy);

    // KPI 1: Asunción nivel
    const k1 = document.getElementById('kpiAsuNivel');
    const val1 = state.unit === 'msnm'
      ? `${fmtNum(asuMsnm)} msnm`
      : state.unit === 'dual'
        ? `${fmtNum(asu.nivel_m)} m · ${fmtNum(asuMsnm)}`
        : `${fmtNum(asu.nivel_m)} m`;
    const varTxt = `${asu.variacion_cm > 0 ? '+' : ''}${asu.variacion_cm} cm en 24 h`;
    const altTxt = state.unit === 'msnm'
      ? `Escala: ${fmtNum(asu.nivel_m)} m · ${varTxt}`
      : `Cota: ${fmtNum(asuMsnm)} msnm · ${varTxt}`;
    k1.querySelector('.kpi-value').textContent = val1;
    k1.querySelector('.kpi-sub').textContent = `${altTxt} (${fmtDateDMY(asu.fecha)})`;

    // KPI 2: vs Cota 62
    const k2 = document.getElementById('kpiAsuCota62');
    k2.classList.toggle('kpi-alert', diff62 >= 0);
    k2.querySelector('.kpi-value').textContent = `${fmtSigned(diff62, 2, ' m')}`;
    k2.querySelector('.kpi-sub').textContent = diff62 >= 0
      ? `Encima de Cota 62 msnm (datum ${fmtNum(zero)})`
      : `Faltan ${fmtNum(Math.abs(diff62))} m para Cota 62 msnm`;

    // KPI 3: vs Récord 1983
    const k3 = document.getElementById('kpiAsu1983');
    const rec83Msnm = 9.01 + zero;
    k3.classList.toggle('kpi-alert', Math.abs(diff83) <= 0.25 || diff83 >= 0);
    k3.querySelector('.kpi-value').textContent = diff83 >= 0
      ? `RÉCORD (${fmtSigned(diff83, 2, ' m')})`
      : `a ${fmtNum(Math.abs(diff83))} m`;
    k3.querySelector('.kpi-sub').textContent =
      `29/05/1983: 9,01 m (${fmtNum(rec83Msnm)} msnm)`;

    // KPI 4: Estaciones en récord
    const k4 = document.getElementById('kpiRecordsHoy');
    k4.classList.toggle('kpi-alert', recs.length > 0);
    k4.querySelector('.kpi-value').textContent = `${recs.length} de ${state.db.estaciones.length}`;
    k4.querySelector('.kpi-sub').textContent = recs.length
      ? recs.map(r => r.nombre).join(', ')
      : 'Ninguna supera hoy su máximo histórico';
  }

  function updateProfileReadout(est) {
    const box = document.getElementById('profileTouchReadout');
    if (!box) return;
    if (state.layout !== 'mobile' || !est) {
      box.classList.remove('active');
      return;
    }
    const cota = toMsnm(est, est.nivel_m);
    const varStr = `${est.variacion_cm > 0 ? '+' : ''}${est.variacion_cm} cm`;
    box.innerHTML = `
      <strong>${escapeHtml(est.nombre)} (${escapeHtml(est.pais)})</strong> · km ${escapeHtml(est.km)}
      ${est.record_hoy ? ' <span class="pill pill-danger">RÉCORD</span>' : ''}<br/>
      <span class="mono"><strong>${fmtNum(est.nivel_m)} m</strong> (${escapeHtml(varStr)}) · ${fmtNum(cota)} msnm</span>
      · Máx: <span class="mono">${fmtNum(est.max_hist_m)} m</span>
    `;
    box.classList.add('active');
  }

  // ==================== GRÁFICO 1: PERFIL LONGITUDINAL (SVG 1:1) ====================
  function renderProfileChart() {
    const svg = document.getElementById('profileSvg');
    const scrollBox = document.getElementById('profileChartScroll');
    const tooltip = document.getElementById('profileTooltip');
    const legend = document.getElementById('profileLegend');
    const unitNote = document.getElementById('profileUnitNote');
    const scrollHint = document.getElementById('profileScrollHint');
    svg.innerHTML = '';

    const stations = state.db.estaciones.filter(e => state.scope === 'all' || e.pais === 'PY');
    if (!stations.length) return;

    const pal = getChartPalette();
    const isMobile = state.layout === 'mobile';
    const containerW = Math.max(300, Math.round(scrollBox.clientWidth || 340));
    const W = isMobile
      ? Math.max(containerW, stations.length * 64 + 86)
      : containerW;
    const H = isMobile ? 315 : 350;

    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.style.width = `${W}px`;
    svg.style.height = `${H}px`;

    const needsScroll = W > containerW + 8;
    if (scrollHint) scrollHint.classList.toggle('visible', needsScroll);

    const pad = {
      top: 28,
      right: state.unit === 'dual' ? (isMobile ? 54 : 74) : 24,
      bottom: isMobile ? 92 : 88,
      left: isMobile ? 50 : 68
    };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const maxKm = Math.max(...stations.map(s => s.km));
    const minKm = Math.min(...stations.map(s => s.km));
    const xOf = (est, idx) => {
      if (state.axis === 'km' && maxKm > minKm) {
        return pad.left + ((maxKm - est.km) / (maxKm - minKm)) * plotW;
      }
      return stations.length === 1
        ? pad.left + plotW / 2
        : pad.left + (idx / (stations.length - 1)) * plotW;
    };

    const mVals = stations.map(s => s.nivel_m);
    const msnmVals = stations.map(s => toMsnm(s, s.nivel_m));

    let yLeftTicks, yLeftMin, yLeftMax, yLeftLabel, yLeftColor;
    let yRightTicks = null, yRightMin = 0, yRightMax = 1;

    if (state.unit === 'msnm') {
      yLeftTicks = niceTicks(Math.min(...msnmVals) - 4, Math.max(...msnmVals) + 4, 5);
      yLeftMin = yLeftTicks[0];
      yLeftMax = yLeftTicks[yLeftTicks.length - 1];
      yLeftLabel = 'Cota (msnm)';
      yLeftColor = pal.msnm;
    } else {
      yLeftTicks = niceTicks(Math.min(0, Math.min(...mVals) - 0.5), Math.max(...mVals) + 1.0, 5);
      yLeftMin = yLeftTicks[0];
      yLeftMax = yLeftTicks[yLeftTicks.length - 1];
      yLeftLabel = 'Nivel sobre cero (m)';
      yLeftColor = pal.river;
    }

    if (state.unit === 'dual') {
      yRightTicks = niceTicks(Math.min(...msnmVals) - 4, Math.max(...msnmVals) + 4, 5);
      yRightMin = yRightTicks[0];
      yRightMax = yRightTicks[yRightTicks.length - 1];
    }

    if (unitNote) {
      unitNote.textContent = state.unit === 'dual'
        ? 'Eje izq.: Nivel s/cero (m) · Eje der.: Cota (msnm)'
        : `Eje Y: ${yLeftLabel}`;
    }

    const yLeft = v => pad.top + plotH - ((v - yLeftMin) / (yLeftMax - yLeftMin)) * plotH;
    const yRight = v => pad.top + plotH - ((v - yRightMin) / (yRightMax - yRightMin)) * plotH;

    const tickFont = isMobile ? 12 : 12;
    const valFont = isMobile ? 12 : 11.5;
    const xFont = isMobile ? 12 : 12;

    // Grid horizontal + Eje Y izquierdo
    yLeftTicks.forEach(t => {
      const y = yLeft(t);
      svg.appendChild(svgEl('line', {
        x1: pad.left, x2: W - pad.right, y1: y, y2: y,
        stroke: pal.grid, 'stroke-width': 1
      }));
      svg.appendChild(svgEl('text', {
        x: pad.left - 8, y: y + 4,
        'text-anchor': 'end', fill: yLeftColor,
        'font-size': tickFont, 'font-family': 'JetBrains Mono, monospace'
      }, fmtNum(t, state.unit === 'msnm' ? 0 : 1)));
    });

    if (!isMobile) {
      svg.appendChild(svgEl('text', {
        x: 16, y: pad.top + plotH / 2,
        transform: `rotate(-90 16 ${pad.top + plotH / 2})`,
        'text-anchor': 'middle', fill: yLeftColor,
        'font-size': 12, 'font-weight': 700
      }, yLeftLabel));
    }

    // Eje Y derecho (modo Dual)
    if (state.unit === 'dual' && yRightTicks) {
      yRightTicks.forEach(t => {
        const y = yRight(t);
        svg.appendChild(svgEl('text', {
          x: W - pad.right + 8, y: y + 4,
          'text-anchor': 'start', fill: pal.msnm,
          'font-size': tickFont, 'font-family': 'JetBrains Mono, monospace'
        }, fmtNum(t, 0)));
      });
      if (!isMobile) {
        svg.appendChild(svgEl('text', {
          x: W - 14, y: pad.top + plotH / 2,
          transform: `rotate(90 ${W - 14} ${pad.top + plotH / 2})`,
          'text-anchor': 'middle', fill: pal.msnm,
          'font-size': 12, 'font-weight': 700
        }, 'Cota (msnm)'));
      }
    }

    // Eje base
    svg.appendChild(svgEl('line', {
      x1: pad.left, x2: W - pad.right, y1: pad.top + plotH, y2: pad.top + plotH,
      stroke: pal.axis, 'stroke-width': 1.2
    }));

    // Serie secundaria Cota msnm
    if (state.unit === 'msnm' || state.unit === 'dual') {
      const yFn = state.unit === 'dual' ? yRight : yLeft;
      const pts = stations.map((s, i) => [xOf(s, i), yFn(toMsnm(s, s.nivel_m))]);
      const dLine = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
      if (state.unit === 'msnm') {
        const dArea = `${dLine} L${pts[pts.length - 1][0].toFixed(1)},${(pad.top + plotH).toFixed(1)} L${pts[0][0].toFixed(1)},${(pad.top + plotH).toFixed(1)} Z`;
        svg.appendChild(svgEl('path', { d: dArea, fill: pal.msnmArea }));
      }
      svg.appendChild(svgEl('path', {
        d: dLine, fill: 'none', stroke: pal.msnm,
        'stroke-width': state.unit === 'dual' ? 2.4 : 3,
        'stroke-dasharray': state.unit === 'dual' ? '6,4' : null
      }));
    }

    // Serie principal Metros s/cero
    if (state.unit === 'm' || state.unit === 'dual') {
      const pts = stations.map((s, i) => [xOf(s, i), yLeft(s.nivel_m)]);
      const dLine = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
      const dArea = `${dLine} L${pts[pts.length - 1][0].toFixed(1)},${(pad.top + plotH).toFixed(1)} L${pts[0][0].toFixed(1)},${(pad.top + plotH).toFixed(1)} Z`;
      svg.appendChild(svgEl('path', { d: dArea, fill: pal.riverArea }));
      svg.appendChild(svgEl('path', {
        d: dLine, fill: 'none', stroke: pal.river, 'stroke-width': 3
      }));
    }

    const primaryY = est => state.unit === 'msnm' ? yLeft(toMsnm(est, est.nivel_m)) : yLeft(est.nivel_m);
    let selectedX = null;

    stations.forEach((est, i) => {
      const cx = xOf(est, i);
      const cy = primaryY(est);
      const isSel = est.id === state.stationId;
      const isRec = est.record_hoy;
      if (isSel) selectedX = cx;

      if (isSel) {
        svg.appendChild(svgEl('line', {
          x1: cx, x2: cx, y1: pad.top, y2: pad.top + plotH,
          stroke: pal.river, 'stroke-width': 1.4, 'stroke-dasharray': '3,3', opacity: 0.65
        }));
      }

      if (state.unit === 'dual') {
        svg.appendChild(svgEl('circle', {
          cx, cy: yRight(toMsnm(est, est.nivel_m)),
          r: 4.2, fill: pal.surface, stroke: pal.msnm, 'stroke-width': 2
        }));
      }

      const labelVal = state.unit === 'msnm' ? fmtNum(toMsnm(est, est.nivel_m), 1) : fmtNum(est.nivel_m, 2);
      svg.appendChild(svgEl('text', {
        x: cx, y: cy - (isSel ? 14 : 11),
        'text-anchor': 'middle',
        fill: isRec ? pal.danger : (state.unit === 'msnm' ? pal.msnm : pal.ink),
        'font-size': valFont, 'font-weight': 700,
        'font-family': 'JetBrains Mono, monospace'
      }, labelVal));

      const xText = svgEl('text', {
        x: cx, y: pad.top + plotH + 16,
        transform: `rotate(-38 ${cx} ${pad.top + plotH + 16})`,
        'text-anchor': 'end',
        fill: isSel ? pal.river : pal.inkMuted,
        'font-size': xFont,
        'font-weight': isSel ? 700 : 400
      }, `${est.nombre}${state.axis === 'km' ? ` (${est.km})` : ''}`);
      svg.appendChild(xText);

      const fillCol = isRec ? pal.danger : (isSel ? pal.riverDark : (state.unit === 'msnm' ? pal.msnm : pal.river));
      svg.appendChild(svgEl('circle', {
        cx, cy,
        r: isSel ? 7.5 : 5.5,
        fill: fillCol,
        stroke: pal.surface,
        'stroke-width': 2.2
      }));

      const hit = svgEl('circle', {
        cx, cy, r: isMobile ? 22 : 16, fill: 'transparent', style: 'cursor:pointer'
      });
      hit.addEventListener('click', () => selectStation(est.id));
      if (!isMobile) {
        hit.addEventListener('mouseenter', (ev) => showProfileTooltip(ev, est, cx, cy));
        hit.addEventListener('mousemove', (ev) => showProfileTooltip(ev, est, cx, cy));
        hit.addEventListener('mouseleave', () => tooltip.classList.remove('visible'));
      }
      svg.appendChild(hit);
    });

    // En móvil mostrar siempre la lectura de la estación activa arriba del gráfico
    updateProfileReadout(getStationById(state.stationId));

    // Mantener el eje Y visible al cargar por primera vez
    if (needsScroll && !state.hasCenteredProfile) {
      scrollBox.scrollLeft = 0;
      state.hasCenteredProfile = true;
    }

    const items = [];
    if (state.unit === 'm' || state.unit === 'dual') {
      items.push(`<span class="leg-item"><span class="leg-line" style="background:var(--river)"></span>Nivel sobre cero (m)</span>`);
    }
    if (state.unit === 'msnm' || state.unit === 'dual') {
      items.push(`<span class="leg-item"><span class="leg-line" style="background:var(--msnm)"></span>Cota (msnm)</span>`);
    }
    items.push(`<span class="leg-item"><span class="leg-swatch" style="background:var(--danger);border-radius:50%"></span>Récord histórico hoy</span>`);
    items.push(`<span class="leg-item"><span class="leg-swatch" style="background:var(--river-dark);border-radius:50%"></span>Seleccionada (${escapeHtml(getStationById(state.stationId).nombre)})</span>`);
    legend.innerHTML = items.join('');
  }

  function showProfileTooltip(ev, est, cx, cy) {
    const wrap = document.getElementById('profileChartWrap');
    const scrollBox = document.getElementById('profileChartScroll');
    const tip = document.getElementById('profileTooltip');
    const rect = wrap.getBoundingClientRect();
    const px = cx - scrollBox.scrollLeft;
    const py = cy;
    const cota = toMsnm(est, est.nivel_m);
    const zero = getStationZero(est);
    const varStr = `${est.variacion_cm > 0 ? '+' : ''}${est.variacion_cm} cm`;

    tip.innerHTML = `
      <div class="tt-head">
        <span>${escapeHtml(est.nombre)} (${escapeHtml(est.pais)})</span>
        <span class="mono">km ${escapeHtml(est.km)}</span>
      </div>
      <div class="tt-row"><span class="tt-k">Fecha DMH</span><span class="tt-v">${fmtDateDMY(est.fecha)}</span></div>
      <div class="tt-row"><span class="tt-k">Nivel s/cero</span><span class="tt-v">${fmtNum(est.nivel_m)} m (${escapeHtml(varStr)})</span></div>
      <div class="tt-row"><span class="tt-k">Cota msnm</span><span class="tt-v">${fmtNum(cota)} msnm (0=${fmtNum(zero)})</span></div>
      <div class="tt-row"><span class="tt-k">Máx. histórico</span><span class="tt-v">${fmtNum(est.max_hist_m)} m (${fmtDateDMY(est.max_hist_fecha)})</span></div>
      <div class="tt-row"><span class="tt-k">Mín. histórico</span><span class="tt-v">${fmtNum(est.min_hist_m)} m (${fmtDateDMY(est.min_hist_fecha)})</span></div>
      ${est.record_hoy ? `<div style="margin-top:5px;color:#fca5a5;font-weight:700;">★ En récord histórico hoy</div>` : ''}
    `;
    tip.classList.add('visible');
    const tw = tip.offsetWidth || 220;
    const th = tip.offsetHeight || 130;
    let left = px + 14;
    if (left + tw > rect.width - 8) left = px - tw - 14;
    let top = py - th / 2;
    if (top < 6) top = 6;
    if (top + th > rect.height - 6) top = rect.height - th - 6;
    tip.style.left = `${Math.max(6, left)}px`;
    tip.style.top = `${top}px`;
  }

  // ==================== GRÁFICO 2: HISTÓRICO + BRUSH ====================
  function renderHistSection() {
    const est = getStationById(state.stationId);
    const raw = getRawSeries(est.id);
    const zero = getStationZero(est);

    const loadingFull = historyPending.has(est.id);
    const hasFull = historyCache.has(est.id);
    const spanInfo = hasFull && raw.length > 1
      ? ` · Histórico: ${fmtDateDMY(raw[0].iso)}–${fmtDateDMY(raw[raw.length - 1].iso)} (${raw.length.toLocaleString('es-PY')} días)`
      : loadingFull
        ? ' · Cargando histórico completo...'
        : (est.historico_inicio && est.historico_total
          ? ` · Histórico: ${fmtDateDMY(est.historico_inicio)}–${fmtDateDMY(est.historico_fin || est.fecha)} (${Number(est.historico_total).toLocaleString('es-PY')} días)`
          : '');

    document.getElementById('stationSelect').value = est.id;
    document.getElementById('histTitle').textContent = `Evolución Histórica — ${est.nombre} (${est.pais})`;
    document.getElementById('histSubtitle').textContent =
      `Cero: ${fmtNum(zero)} msnm · Última lectura: ${fmtNum(est.nivel_m)} m (${fmtNum(toMsnm(est, est.nivel_m))} msnm) el ${fmtDateDMY(est.fecha)}${spanInfo}`;

    const isAsu = est.id === 'asuncion';
    document.getElementById('chkCotas').disabled = !isAsu;
    document.getElementById('chkFloods').disabled = !isAsu;

    let filtered = raw.filter(p => p.ms >= state.startMs && p.ms <= state.endMs);
    if (filtered.length < 2 && raw.length >= 2) {
      filtered = raw.slice(-2);
    }
    const spanDays = Math.max(1, (state.endMs - state.startMs) / DAY_MS);
    const series = aggregateSeries(filtered, state.resolution, spanDays);

    renderHistChart(est, series, spanDays);
    renderBrush(raw);
    renderSidePanel(est);
  }

  function updateHistReadout(est, pt) {
    const box = document.getElementById('histTouchReadout');
    if (!box) return;
    if (state.layout !== 'mobile' || !pt) {
      box.classList.remove('active');
      return;
    }
    const zero = getStationZero(est);
    const cota = pt.nivel_m + zero;
    const isAsu = est.id === 'asuncion';
    box.innerHTML = `
      <strong>${escapeHtml(est.nombre)}</strong> · <span class="mono">${fmtDateDMY(pt.iso)}</span><br/>
      <span class="mono"><strong>${fmtNum(pt.nivel_m)} m</strong> · ${fmtNum(cota)} msnm</span>
      ${isAsu ? ` · vs Cota 62: <span class="mono">${fmtSigned(cota - 62, 2, ' m')}</span>` : ''}
    `;
    box.classList.add('active');
  }

  function renderHistChart(est, series, spanDays) {
    const svg = document.getElementById('histSvg');
    const wrap = document.getElementById('histChartWrap');
    const tooltip = document.getElementById('histTooltip');
    const unitNote = document.getElementById('histUnitNote');
    const touchHint = document.getElementById('histTouchHint');
    svg.innerHTML = '';

    if (!series.length) return;

    const pal = getChartPalette();
    const isMobile = state.layout === 'mobile';
    const W = Math.max(300, Math.round(wrap.clientWidth || (isMobile ? 340 : 820)));
    const H = isMobile ? 310 : 365;

    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.style.width = `${W}px`;
    svg.style.height = `${H}px`;

    if (touchHint) touchHint.classList.toggle('visible', isMobile);

    const pad = {
      top: 22,
      right: state.unit === 'dual' ? (isMobile ? 52 : 76) : (isMobile ? 14 : 24),
      bottom: isMobile ? 38 : 48,
      left: isMobile ? 48 : 68
    };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const zero = getStationZero(est);
    const isAsu = est.id === 'asuncion';
    const valMain = p => state.unit === 'msnm' ? (p.nivel_m + zero) : p.nivel_m;
    const toMainVal = nivelM => state.unit === 'msnm' ? (nivelM + zero) : nivelM;
    const unitSuffix = state.unit === 'msnm' ? 'msnm' : 'm';

    const refLines = [];
    const seenLevels = new Set();

    if (isAsu && state.showCotas) {
      state.db.cotas_asuncion.forEach(c => {
        const nivelM = c.msnm - zero;
        const v = state.unit === 'msnm' ? c.msnm : nivelM;
        refLines.push({
          value: v,
          label: `${c.nombre} (${fmtNum(v, 2)} ${unitSuffix})`,
          color: adaptColorForTheme(c.color),
          dash: c.dash
        });
      });
    }

    if (state.showMax && est.max_hist_m !== null) {
      const v = toMainVal(est.max_hist_m);
      seenLevels.add(Number(est.max_hist_m).toFixed(2));
      refLines.push({
        value: v,
        label: isMobile
          ? `Máx. ${fmtNum(v, 2)} ${unitSuffix}`
          : `Máx. hist. ${fmtNum(v, 2)} ${unitSuffix} (${fmtDateDMY(est.max_hist_fecha)})`,
        color: pal.danger,
        dash: '8,3'
      });
    }

    if (isAsu && state.showFloods) {
      ['1983', '1905', '1992'].forEach(yr => {
        const f = state.db.crecidas_asuncion.find(c => c.anio === yr);
        if (!f) return;
        if (seenLevels.has(Number(f.nivel_m).toFixed(2))) return;
        const v = toMainVal(f.nivel_m);
        refLines.push({
          value: v,
          label: `Crecida ${f.anio} (${fmtNum(v, 2)} ${unitSuffix})`,
          color: adaptColorForTheme(f.color),
          dash: '3,3'
        });
      });
    }

    if (state.showMin && est.min_hist_m !== null) {
      const v = toMainVal(est.min_hist_m);
      refLines.push({
        value: v,
        label: `Mín. ${fmtNum(v, 2)} ${unitSuffix}`,
        color: pal.river,
        dash: '4,4'
      });
    }

    const vals = series.map(valMain);
    let [minV, maxV] = minMaxVals(vals);

    if (state.yScale === 'zero') {
      minV = Math.min(minV, state.unit === 'msnm' ? zero : 0);
    } else if (state.yScale === 'cotas' && isAsu) {
      minV = Math.min(minV, state.unit === 'msnm' ? 55.5 : (55.5 - zero));
      maxV = Math.max(maxV, state.unit === 'msnm' ? (9.2 + zero) : 9.2);
    } else {
      refLines.forEach(rl => {
        if (rl.value >= minV - 3 && rl.value <= maxV + 3) {
          minV = Math.min(minV, rl.value);
          maxV = Math.max(maxV, rl.value);
        }
      });
    }

    const marginY = Math.max(0.35, (maxV - minV) * 0.14);
    const yTicks = niceTicks(minV - marginY, maxV + marginY, isMobile ? 5 : 6);
    const yMin = yTicks[0];
    const yMax = yTicks[yTicks.length - 1];

    const minX = series[0].ms;
    const maxX = series[series.length - 1].ms;
    const xOf = ms => maxX > minX
      ? pad.left + ((ms - minX) / (maxX - minX)) * plotW
      : pad.left + plotW / 2;
    const yOf = v => pad.top + plotH - ((v - yMin) / (yMax - yMin)) * plotH;

    const leftColor = state.unit === 'msnm' ? pal.msnm : pal.river;
    const leftUnit = state.unit === 'msnm' ? 'Cota (msnm)' : 'Nivel sobre cero (m)';

    if (unitNote) {
      unitNote.textContent = state.unit === 'dual'
        ? 'Eje izq.: Nivel s/cero (m) · Eje der.: Cota (msnm)'
        : `Eje Y: ${leftUnit}`;
    }

    const tickFont = isMobile ? 11.5 : 12;

    // Grid horizontal + eje Y
    yTicks.forEach(t => {
      const y = yOf(t);
      svg.appendChild(svgEl('line', {
        x1: pad.left, x2: W - pad.right, y1: y, y2: y,
        stroke: pal.grid, 'stroke-width': 1
      }));
      svg.appendChild(svgEl('text', {
        x: pad.left - 7, y: y + 4,
        'text-anchor': 'end', fill: leftColor,
        'font-size': tickFont, 'font-family': 'JetBrains Mono, monospace'
      }, fmtNum(t, 1)));

      if (state.unit === 'dual') {
        svg.appendChild(svgEl('text', {
          x: W - pad.right + 7, y: y + 4,
          'text-anchor': 'start', fill: pal.msnm,
          'font-size': tickFont, 'font-family': 'JetBrains Mono, monospace'
        }, fmtNum(t + zero, 1)));
      }
    });

    if (!isMobile) {
      svg.appendChild(svgEl('text', {
        x: 16, y: pad.top + plotH / 2,
        transform: `rotate(-90 16 ${pad.top + plotH / 2})`,
        'text-anchor': 'middle', fill: leftColor,
        'font-size': 12, 'font-weight': 700
      }, leftUnit));

      if (state.unit === 'dual') {
        svg.appendChild(svgEl('text', {
          x: W - 14, y: pad.top + plotH / 2,
          transform: `rotate(90 ${W - 14} ${pad.top + plotH / 2})`,
          'text-anchor': 'middle', fill: pal.msnm,
          'font-size': 12, 'font-weight': 700
        }, 'Cota (msnm)'));
      }
    }

    // Eje X ticks
    const xCount = Math.min(isMobile ? 4 : 7, Math.max(2, series.length));
    for (let i = 0; i < xCount; i++) {
      const frac = xCount === 1 ? 0.5 : i / (xCount - 1);
      const ms = minX + frac * (maxX - minX);
      const x = xOf(ms);
      const anchor = i === 0 ? 'start' : i === xCount - 1 ? 'end' : 'middle';
      svg.appendChild(svgEl('line', {
        x1: x, x2: x, y1: pad.top + plotH, y2: pad.top + plotH + 5,
        stroke: pal.axis, 'stroke-width': 1
      }));
      svg.appendChild(svgEl('text', {
        x, y: pad.top + plotH + 21,
        'text-anchor': anchor, fill: pal.inkMuted,
        'font-size': tickFont, 'font-family': 'JetBrains Mono, monospace'
      }, fmtDateShort(ms, spanDays)));
    }

    svg.appendChild(svgEl('line', {
      x1: pad.left, x2: W - pad.right, y1: pad.top + plotH, y2: pad.top + plotH,
      stroke: pal.axis, 'stroke-width': 1.2
    }));

    // Líneas horizontales de referencia: pasada 1 = solo líneas punteadas
    const visibleRefs = refLines
      .filter(r => r.value >= yMin && r.value <= yMax)
      .sort((a, b) => b.value - a.value);

    visibleRefs.forEach(rl => {
      const y = yOf(rl.value);
      svg.appendChild(svgEl('line', {
        x1: pad.left, x2: W - pad.right, y1: y, y2: y,
        stroke: rl.color, 'stroke-width': 1.4, 'stroke-dasharray': rl.dash, opacity: 0.85
      }));
    });

    // Curva principal + área
    const pts = series.map(p => [xOf(p.ms), yOf(valMain(p)), p]);
    const dLine = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    const dArea = `${dLine} L${pts[pts.length - 1][0].toFixed(1)},${(pad.top + plotH).toFixed(1)} L${pts[0][0].toFixed(1)},${(pad.top + plotH).toFixed(1)} Z`;

    svg.appendChild(svgEl('path', {
      d: dArea,
      fill: state.unit === 'msnm' ? pal.msnmArea : pal.riverArea
    }));
    svg.appendChild(svgEl('path', {
      d: dLine, fill: 'none', stroke: leftColor, 'stroke-width': 2.8
    }));

    if (pts.length <= 45) {
      pts.forEach(([cx, cy, pt]) => {
        svg.appendChild(svgEl('circle', {
          cx, cy,
          r: pt.origen === 'hito' ? 4.8 : 3.6,
          fill: pt.origen === 'hito' ? pal.danger : leftColor,
          stroke: pal.surface,
          'stroke-width': 1.6
        }));
      });
    }

    // Pasada 2 = etiquetas de referencia encima de líneas y curva (sin tachado)
    const minLabelGap = isMobile ? 19 : 18;
    let lastLabelY = -999;
    visibleRefs.forEach(rl => {
      const y = yOf(rl.value);
      let ly = y - 5;
      if (Math.abs(ly - lastLabelY) < minLabelGap) ly = lastLabelY + minLabelGap;
      if (ly >= pad.top + 12 && ly <= pad.top + plotH - 4) {
        const fontSize = 11;
        const estTextW = Math.min(plotW - 12, rl.label.length * (fontSize * 0.6) + 12);
        svg.appendChild(svgEl('rect', {
          x: pad.left + 4, y: ly - fontSize - 1,
          width: estTextW, height: fontSize + 5,
          rx: 4, fill: pal.labelBg
        }));
        svg.appendChild(svgEl('text', {
          x: pad.left + 9, y: ly,
          fill: rl.color, 'font-size': fontSize, 'font-weight': 700
        }, rl.label));
        lastLabelY = ly;
      }
    });

    // Mostrar último punto en la barra móvil por defecto
    updateHistReadout(est, series[series.length - 1]);

    // Crosshair interactivo
    const crossLine = svgEl('line', {
      x1: pad.left, x2: pad.left, y1: pad.top, y2: pad.top + plotH,
      stroke: pal.inkMuted, 'stroke-width': 1.2, 'stroke-dasharray': '3,3',
      style: 'display:none'
    });
    const focusDot = svgEl('circle', {
      cx: 0, cy: 0, r: 6.5, fill: leftColor, stroke: pal.surface, 'stroke-width': 2.2,
      style: 'display:none'
    });
    svg.appendChild(crossLine);
    svg.appendChild(focusDot);

    const overlay = svgEl('rect', {
      x: pad.left, y: pad.top, width: plotW, height: plotH,
      fill: 'transparent', style: 'cursor:crosshair; touch-action:pan-y'
    });

    const onMove = (clientX) => {
      const rect = wrap.getBoundingClientRect();
      const svgX = ((clientX - rect.left) / rect.width) * W;
      let best = pts[0], bestDist = Infinity;
      for (const item of pts) {
        const d = Math.abs(item[0] - svgX);
        if (d < bestDist) { bestDist = d; best = item; }
      }
      const [bx, by, pt] = best;
      crossLine.setAttribute('x1', bx);
      crossLine.setAttribute('x2', bx);
      crossLine.style.display = '';
      focusDot.setAttribute('cx', bx);
      focusDot.setAttribute('cy', by);
      focusDot.style.display = '';

      if (isMobile) {
        updateHistReadout(est, pt);
        return;
      }

      const cota = pt.nivel_m + zero;
      const badge = pt.origen === 'dmh' ? 'Dato oficial DMH' : pt.origen === 'hito' ? 'Hito histórico' : 'Referencia estacional';
      tooltip.innerHTML = `
        <div class="tt-head"><span>${escapeHtml(est.nombre)}</span><span class="mono">${fmtDateDMY(pt.iso)}</span></div>
        <div class="tt-row"><span class="tt-k">Nivel s/cero</span><span class="tt-v">${fmtNum(pt.nivel_m)} m</span></div>
        <div class="tt-row"><span class="tt-k">Cota msnm</span><span class="tt-v">${fmtNum(cota)} msnm</span></div>
        ${isAsu ? `<div class="tt-row"><span class="tt-k">vs. Cota 62</span><span class="tt-v">${fmtSigned(cota - 62, 2, ' m')}</span></div>` : ''}
        <div style="margin-top:4px;color:var(--tooltip-muted);font-size:0.74rem;">${badge}</div>
      `;
      tooltip.classList.add('visible');

      const px = (bx / W) * rect.width;
      const py = (by / H) * rect.height;
      const tw = tooltip.offsetWidth || 200;
      const th = tooltip.offsetHeight || 100;
      let left = px + 14;
      if (left + tw > rect.width - 8) left = px - tw - 14;
      let top = py - th / 2;
      if (top < 6) top = 6;
      if (top + th > rect.height - 6) top = rect.height - th - 6;
      tooltip.style.left = `${Math.max(6, left)}px`;
      tooltip.style.top = `${top}px`;
    };

    overlay.addEventListener('mousemove', e => onMove(e.clientX));
    overlay.addEventListener('touchstart', e => {
      if (e.touches && e.touches[0]) onMove(e.touches[0].clientX);
    }, { passive: true });
    overlay.addEventListener('touchmove', e => {
      if (e.touches && e.touches[0]) onMove(e.touches[0].clientX);
    }, { passive: true });
    overlay.addEventListener('mouseleave', () => {
      crossLine.style.display = 'none';
      focusDot.style.display = 'none';
      tooltip.classList.remove('visible');
    });
    svg.appendChild(overlay);
  }

  // ==================== DESLIZADOR DE FECHAS (BRUSH) ====================
  function renderBrush(raw) {
    const startInput = document.getElementById('dateStartInput');
    const endInput = document.getElementById('dateEndInput');
    startInput.min = msToIso(state.fullMinMs);
    startInput.max = msToIso(state.fullMaxMs);
    endInput.min = msToIso(state.fullMinMs);
    endInput.max = msToIso(state.fullMaxMs);
    startInput.value = msToIso(state.startMs);
    endInput.value = msToIso(state.endMs);

    const span = Math.max(DAY_MS, state.fullMaxMs - state.fullMinMs);
    const pL = Math.max(0, Math.min(100, ((state.startMs - state.fullMinMs) / span) * 100));
    const pR = Math.max(pL + 0.5, Math.min(100, ((state.endMs - state.fullMinMs) / span) * 100));

    document.getElementById('brushMaskLeft').style.width = `${pL}%`;
    document.getElementById('brushMaskRight').style.width = `${100 - pR}%`;
    const win = document.getElementById('brushWindow');
    win.style.left = `${pL}%`;
    win.style.width = `${pR - pL}%`;
    document.getElementById('brushHandleLeft').style.left = `${pL}%`;
    document.getElementById('brushHandleRight').style.left = `${pR}%`;

    const pal = getChartPalette();
    const spark = document.getElementById('brushSparkSvg');
    spark.innerHTML = '';
    if (raw.length < 2) return;
    spark.setAttribute('viewBox', '0 0 1000 54');
    const sparkPts = downsampleMinMax(raw, 400);
    const vals = sparkPts.map(p => p.nivel_m);
    const [lo, hi] = minMaxVals(vals);
    const rng = Math.max(0.5, hi - lo);
    const pts = sparkPts.map(p => {
      const x = ((p.ms - state.fullMinMs) / span) * 1000;
      const y = 48 - ((p.nivel_m - lo) / rng) * 40;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const dLine = 'M' + pts.join(' L');
    const dArea = `${dLine} L1000,54 L0,54 Z`;
    spark.appendChild(svgEl('path', { d: dArea, fill: pal.riverArea }));
    spark.appendChild(svgEl('path', { d: dLine, fill: 'none', stroke: pal.river, 'stroke-width': 1.6 }));
  }

  function initBrushEvents() {
    const track = document.getElementById('brushTrack');
    const hLeft = document.getElementById('brushHandleLeft');
    const hRight = document.getElementById('brushHandleRight');
    const win = document.getElementById('brushWindow');

    let dragMode = null;
    let originX = 0;
    let originStart = 0;
    let originEnd = 0;

    const startDrag = (mode, e) => {
      if (!state.db) return;
      dragMode = mode;
      originX = e.clientX;
      originStart = state.startMs;
      originEnd = state.endMs;
      if (e.target.setPointerCapture) e.target.setPointerCapture(e.pointerId);
      e.preventDefault();
    };

    const onMove = (e) => {
      if (!dragMode) return;
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) return;
      const fullSpan = Math.max(DAY_MS, state.fullMaxMs - state.fullMinMs);
      const dxFrac = (e.clientX - originX) / rect.width;
      const dMs = dxFrac * fullSpan;
      const minGap = Math.min(fullSpan * 0.02, 2 * DAY_MS);

      if (dragMode === 'left') {
        state.startMs = Math.max(state.fullMinMs, Math.min(originEnd - minGap, originStart + dMs));
      } else if (dragMode === 'right') {
        state.endMs = Math.min(state.fullMaxMs, Math.max(originStart + minGap, originEnd + dMs));
      } else if (dragMode === 'pan') {
        const width = originEnd - originStart;
        let ns = originStart + dMs;
        let ne = originEnd + dMs;
        if (ns < state.fullMinMs) { ns = state.fullMinMs; ne = ns + width; }
        if (ne > state.fullMaxMs) { ne = state.fullMaxMs; ns = ne - width; }
        state.startMs = ns;
        state.endMs = ne;
      }
      state.period = 'custom';
      setActiveSegment('periodToggle', 'data-period', '');
      renderHistSection();
    };

    const endDrag = () => { dragMode = null; };

    hLeft.addEventListener('pointerdown', e => startDrag('left', e));
    hRight.addEventListener('pointerdown', e => startDrag('right', e));
    win.addEventListener('pointerdown', e => startDrag('pan', e));
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', endDrag);
  }

  // ==================== PANEL LATERAL DE REFERENCIAS ====================
  function renderSidePanel(est) {
    const title = document.getElementById('sideTitle');
    const box = document.getElementById('sideContent');
    const zero = getStationZero(est);
    const curMsnm = est.nivel_m + zero;

    if (est.id === 'asuncion') {
      title.textContent = `Cotas y Crecidas — Asunción (0 = ${fmtNum(zero)})`;
      const blocks = [];

      state.db.cotas_asuncion.forEach(c => {
        const diff = curMsnm - c.msnm;
        const eqM = c.msnm - zero;
        const cls = diff >= 0 ? 'delta-over' : 'delta-under';
        blocks.push(`
          <div class="ref-item" style="border-left-color:${escapeHtml(adaptColorForTheme(c.color))}">
            <div class="ref-item-top">
              <span>${escapeHtml(c.nombre)}</span>
              <span class="mono ${cls}">${fmtSigned(diff, 2, ' m')}</span>
            </div>
            <div class="ref-item-sub">
              <span>${escapeHtml(c.norma)}</span>
              <span class="mono">Eq. ${fmtNum(eqM)} m</span>
            </div>
          </div>
        `);
      });

      blocks.push(`<div class="ref-divider">Comparativa con grandes crecidas</div>`);
      state.db.crecidas_asuncion.slice(0, 4).forEach(f => {
        const diff = est.nivel_m - f.nivel_m;
        const fMsnm = f.nivel_m + zero;
        const cls = diff >= 0 ? 'delta-over' : 'delta-under';
        blocks.push(`
          <div class="ref-item" style="border-left-color:${escapeHtml(adaptColorForTheme(f.color))}">
            <div class="ref-item-top">
              <span>Crecida ${escapeHtml(f.anio)} (${fmtNum(f.nivel_m)} m)</span>
              <span class="mono ${cls}">${fmtSigned(diff, 2, ' m')}</span>
            </div>
            <div class="ref-item-sub">
              <span>${escapeHtml(f.nota)}</span>
              <span class="mono">${fmtNum(fMsnm)} msnm</span>
            </div>
          </div>
        `);
      });

      box.innerHTML = blocks.join('');
    } else {
      title.textContent = `Ficha Técnica — ${est.nombre}`;
      const diffMax = est.nivel_m - est.max_hist_m;
      const diffMin = est.nivel_m - est.min_hist_m;
      box.innerHTML = `
        <div class="ref-item" style="border-left-color:var(--river)">
          <div class="ref-item-top"><span>Nivel actual</span><span class="mono">${fmtNum(est.nivel_m)} m</span></div>
          <div class="ref-item-sub"><span>Cota equivalente</span><span class="mono">${fmtNum(curMsnm)} msnm</span></div>
        </div>
        <div class="ref-item" style="border-left-color:var(--danger)">
          <div class="ref-item-top"><span>Máximo histórico</span><span class="mono">${fmtNum(est.max_hist_m)} m</span></div>
          <div class="ref-item-sub"><span>${fmtDateDMY(est.max_hist_fecha)}</span><span class="mono ${diffMax >= 0 ? 'delta-over' : 'delta-under'}">${fmtSigned(diffMax, 2, ' m')}</span></div>
        </div>
        <div class="ref-item" style="border-left-color:var(--river)">
          <div class="ref-item-top"><span>Mínimo histórico</span><span class="mono">${fmtNum(est.min_hist_m)} m</span></div>
          <div class="ref-item-sub"><span>${fmtDateDMY(est.min_hist_fecha)}</span><span class="mono">${fmtSigned(diffMin, 2, ' m')}</span></div>
        </div>
        <div class="ref-item" style="border-left-color:var(--ink-soft)">
          <div class="ref-item-top"><span>Ubicación fluvial</span><span class="mono">km ${escapeHtml(est.km)}</span></div>
          <div class="ref-item-sub"><span>Cero hidrométrico</span><span class="mono">${fmtNum(zero)} msnm</span></div>
        </div>
      `;
    }
  }

  // ==================== GRÁFICO 3: PROYECCIÓN DE TENDENCIA (CASCADA) ====================
  function updateForecastReadout(st, est, pt) {
    const box = document.getElementById('fcTouchReadout');
    if (!box) return;
    if (state.layout !== 'mobile' || !pt) {
      box.classList.remove('active');
      return;
    }
    const zero = est ? getStationZero(est) : 0;
    const hasZero = Boolean(est && Number.isFinite(zero));
    const cotaTxt = hasZero ? ` · ${fmtNum(pt.val_m + zero)} msnm` : '';
    if (pt.kind === 'obs') {
      box.innerHTML = `
        <strong>${escapeHtml(st.nombre)}</strong> · <span class="mono">${fmtDateDMY(pt.iso)}</span>
        <span class="pill">Observado DMH</span><br/>
        <span class="mono"><strong>${fmtNum(pt.val_m)} m</strong>${escapeHtml(cotaTxt)}</span>
      `;
    } else {
      const rangeStr = `${fmtNum(pt.p10_m)}–${fmtNum(pt.p90_m)} m`;
      const linStr = (state.fcShowLinear && pt.lin_m !== null)
        ? ` · Lineal: <span class="mono">${fmtNum(pt.lin_m)} m</span>`
        : '';
      box.innerHTML = `
        <strong>${escapeHtml(st.nombre)}</strong> · <span class="mono">${fmtDateDMY(pt.iso)} (+${pt.step}d)</span>
        <span class="pill pill-ok">Cascada</span><br/>
        <span class="mono"><strong>${fmtNum(pt.val_m)} m</strong>${escapeHtml(cotaTxt)}</span>
        · Banda 80 %: <span class="mono">${rangeStr}</span>${linStr}
      `;
    }
    box.classList.add('active');
  }

  function renderForecastSection() {
    const section = document.getElementById('forecastSection');
    const svg = document.getElementById('fcSvg');
    const wrap = document.getElementById('fcChartWrap');
    const tooltip = document.getElementById('fcTooltip');
    const upInfo = document.getElementById('fcUpstreamInfo');
    const unitNote = document.getElementById('fcUnitNote');
    const touchHint = document.getElementById('fcTouchHint');
    const statsGrid = document.getElementById('fcStatsGrid');
    const legend = document.getElementById('fcLegend');
    const footNote = document.getElementById('fcFootNote');
    const titleEl = document.getElementById('fcTitle');
    const chkLin = document.getElementById('chkFcLinear');
    if (!section || !svg) return;

    setActiveSegment('fcHorizonToggle', 'data-h', String(state.fcHorizon));
    if (chkLin) chkLin.checked = Boolean(state.fcShowLinear);

    if (!state.forecastDb || !state.forecastDb.estaciones) {
      svg.innerHTML = '';
      svg.style.height = '0px';
      if (upInfo) {
        upInfo.innerHTML = `<div class="fc-empty">No se encontró <code>data/proyecciones_cuenca.json</code>. Ejecutá el actualizador automático para generar las proyecciones.</div>`;
      }
      if (statsGrid) statsGrid.innerHTML = '';
      if (legend) legend.innerHTML = '';
      if (footNote) footNote.textContent = '';
      return;
    }

    const st = state.forecastDb.estaciones[state.fcStationId]
      || state.forecastDb.estaciones.asuncion
      || Object.values(state.forecastDb.estaciones)[0];
    if (!st) return;

    const sel = document.getElementById('fcStationSelect');
    if (sel && sel.value !== st.id) sel.value = st.id;

    const est = state.db ? state.db.estaciones.find(e => e.id === st.id) : null;
    const isMsnm = state.unit === 'msnm' && Boolean(est);
    const offset = isMsnm ? getStationZero(est) : 0;
    const unitSuffix = isMsnm ? ' msnm' : ' m';
    const valDisp = v => v + offset;

    const horizon = state.fcHorizon;
    const fc = (st.cuenca || []).slice(0, horizon);
    const lin = (st.lineal || []).slice(0, horizon);
    const obs = st.series || [];
    if (!obs.length || !fc.length) return;

    if (titleEl) titleEl.textContent = `Proyección de Tendencia — ${st.nombre}`;
    const sigLabel = st.id === 'bahia_negra' ? 'Calibración' : 'Cascada desde';
    if (upInfo) {
      upInfo.innerHTML = `<strong>km ${escapeHtml(st.km)} · ${sigLabel}:</strong> ${escapeHtml((st.up_names || []).join(' · '))}`;
    }

    const isMobile = state.layout === 'mobile';
    if (touchHint) touchHint.classList.toggle('visible', isMobile);
    if (unitNote) {
      unitNote.textContent = isMsnm
        ? `Eje Y: Cota (msnm) · Cero: ${fmtNum(offset)} msnm`
        : state.unit === 'dual'
          ? `Eje Y: Nivel sobre cero (m) · Cota equivalente en detalle`
          : `Eje Y: Nivel sobre cero (m)`;
    }

    svg.innerHTML = '';
    const pal = getChartPalette();
    const W = Math.max(300, Math.round(wrap.clientWidth || 340));
    const H = isMobile ? 255 : 295;
    const pad = {
      top: 24,
      right: isMobile ? 16 : 24,
      bottom: 34,
      left: isMobile ? 52 : 66
    };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.style.width = `${W}px`;
    svg.style.height = `${H}px`;

    // Calcular rango Y (sin spread sobre arrays)
    const yVals = [];
    for (let i = 0; i < obs.length; i++) yVals.push(valDisp(obs[i][1]));
    for (let i = 0; i < fc.length; i++) {
      yVals.push(valDisp(fc[i][2]), valDisp(fc[i][3]));
    }
    if (state.fcShowLinear) {
      for (let i = 0; i < lin.length; i++) yVals.push(valDisp(lin[i][1]));
    }
    const [rawMin, rawMax] = minMaxVals(yVals);
    const maxHistDisp = st.max_hist_m !== null && st.max_hist_m !== undefined ? valDisp(st.max_hist_m) : null;
    if (maxHistDisp !== null && maxHistDisp >= rawMin - 0.8 && maxHistDisp <= rawMax + 1.0) {
      yVals.push(maxHistDisp);
    }
    const [loY, hiY] = minMaxVals(yVals);
    const padY = Math.max(0.25, (hiY - loY) * 0.14);
    const yTicks = niceTicks(loY - padY, hiY + padY, 5);
    const minY = yTicks[0];
    const maxY = yTicks[yTicks.length - 1];

    const todayIdx = obs.length - 1;
    const totalSteps = todayIdx + fc.length;
    const xOf = idx => pad.left + (idx / totalSteps) * plotW;
    const yOf = v => pad.top + plotH - ((v - minY) / (maxY - minY)) * plotH;
    const todayX = xOf(todayIdx);
    const lastDisp = valDisp(obs[todayIdx][1]);
    const obsColor = isMsnm ? pal.msnm : pal.river;

    // Zona sombreada de pronóstico
    svg.appendChild(svgEl('rect', {
      x: todayX, y: pad.top, width: W - pad.right - todayX, height: plotH,
      fill: pal.fcZone
    }));

    // Grilla Y + etiquetas
    yTicks.forEach(val => {
      const y = yOf(val);
      svg.appendChild(svgEl('line', {
        x1: pad.left, x2: W - pad.right, y1: y, y2: y,
        stroke: pal.grid, 'stroke-width': 1
      }));
      svg.appendChild(svgEl('text', {
        x: pad.left - 8, y: y + 4,
        'text-anchor': 'end', fill: obsColor,
        'font-size': 12, 'font-family': 'JetBrains Mono, monospace'
      }, fmtNum(val, isMsnm ? 1 : 1)));
    });

    if (!isMobile) {
      svg.appendChild(svgEl('text', {
        x: 16, y: pad.top + plotH / 2,
        transform: `rotate(-90 16 ${pad.top + plotH / 2})`,
        'text-anchor': 'middle', fill: obsColor,
        'font-size': 12, 'font-weight': 700
      }, isMsnm ? 'Cota (msnm)' : 'Nivel sobre cero (m)'));
    }

    // Eje base
    svg.appendChild(svgEl('line', {
      x1: pad.left, x2: W - pad.right, y1: pad.top + plotH, y2: pad.top + plotH,
      stroke: pal.axis, 'stroke-width': 1.2
    }));

    // Línea vertical "Hoy"
    svg.appendChild(svgEl('line', {
      x1: todayX, x2: todayX, y1: pad.top, y2: pad.top + plotH,
      stroke: pal.inkMuted, 'stroke-width': 1.3, 'stroke-dasharray': '3,3', opacity: 0.85
    }));
    svg.appendChild(svgEl('text', {
      x: todayX, y: pad.top - 7,
      'text-anchor': 'middle', fill: pal.inkMuted,
      'font-size': 12, 'font-weight': 700
    }, `Hoy (${obs[todayIdx][0].slice(8, 10)}/${obs[todayIdx][0].slice(5, 7)})`));

    // Récord histórico — pasada 1: línea punteada
    let showRecLabel = false;
    let recY = 0;
    if (maxHistDisp !== null && maxHistDisp >= minY && maxHistDisp <= maxY) {
      recY = yOf(maxHistDisp);
      showRecLabel = true;
      svg.appendChild(svgEl('line', {
        x1: pad.left, x2: W - pad.right, y1: recY, y2: recY,
        stroke: pal.danger, 'stroke-width': 1.4, 'stroke-dasharray': '6,4', opacity: 0.85
      }));
    }

    // Banda empírica 80 % (P10–P90)
    const upper = [[todayX, yOf(lastDisp)], ...fc.map((p, i) => [xOf(todayIdx + i + 1), yOf(valDisp(p[3]))])];
    const lower = [[todayX, yOf(lastDisp)], ...fc.map((p, i) => [xOf(todayIdx + i + 1), yOf(valDisp(p[2]))])].reverse();
    const dCone = 'M' + upper.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' L')
      + ' L' + lower.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' L') + ' Z';
    svg.appendChild(svgEl('path', { d: dCone, fill: pal.fcBand }));

    // Serie observada (15d)
    const obsPts = obs.map((p, i) => [xOf(i), yOf(valDisp(p[1]))]);
    svg.appendChild(svgEl('path', {
      d: 'M' + obsPts.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' L'),
      fill: 'none', stroke: obsColor, 'stroke-width': 2.8
    }));
    obsPts.forEach(([cx, cy], idx) => {
      svg.appendChild(svgEl('circle', {
        cx, cy, r: idx === todayIdx ? 5 : 2.8,
        fill: obsColor, stroke: pal.surface, 'stroke-width': 1.5
      }));
    });

    // Proyección lineal 5d (opcional, desactivada por defecto)
    if (state.fcShowLinear && lin.length) {
      const linPts = [[todayX, yOf(lastDisp)], ...lin.map((p, i) => [xOf(todayIdx + i + 1), yOf(valDisp(p[1]))])];
      svg.appendChild(svgEl('path', {
        d: 'M' + linPts.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' L'),
        fill: 'none', stroke: pal.fcLinear, 'stroke-width': 2, 'stroke-dasharray': '5,4', opacity: 0.9
      }));
      const endL = linPts[linPts.length - 1];
      svg.appendChild(svgEl('circle', {
        cx: endL[0], cy: endL[1], r: 3.6, fill: pal.fcLinear, stroke: pal.surface, 'stroke-width': 1.2
      }));
    }

    // Proyección Cascada N -> S
    const casPts = [[todayX, yOf(lastDisp)], ...fc.map((p, i) => [xOf(todayIdx + i + 1), yOf(valDisp(p[1]))])];
    svg.appendChild(svgEl('path', {
      d: 'M' + casPts.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' L'),
      fill: 'none', stroke: pal.ok, 'stroke-width': 2.8, 'stroke-dasharray': '6,3'
    }));
    casPts.slice(1).forEach(([cx, cy], idx) => {
      svg.appendChild(svgEl('circle', {
        cx, cy, r: idx === fc.length - 1 ? 5 : 3,
        fill: pal.ok, stroke: pal.surface, 'stroke-width': 1.4
      }));
    });

    // Récord histórico — pasada 2: etiqueta con fondo para evitar tachado
    if (showRecLabel) {
      const yr = st.max_hist_fecha ? st.max_hist_fecha.slice(0, 4) : '';
      const recTxt = `Récord ${fmtNum(maxHistDisp)}${unitSuffix}${yr ? ` (${yr})` : ''}`;
      const ly = recY - pad.top < 22 ? recY + 15 : recY - 6;
      const boxW = Math.min(plotW * 0.62, recTxt.length * 6.9 + 12);
      svg.appendChild(svgEl('rect', {
        x: pad.left + 4, y: ly - 12, width: boxW, height: 16, rx: 4,
        fill: pal.labelBg
      }));
      svg.appendChild(svgEl('text', {
        x: pad.left + 9, y: ly,
        fill: pal.danger, 'font-size': 12, 'font-weight': 700
      }, recTxt));
    }

    // Eje X
    const fmtDDMM = iso => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
    const midPast = Math.floor(todayIdx / 2);
    const xTicks = [
      [0, fmtDDMM(obs[0][0]), 'start'],
      [midPast, fmtDDMM(obs[midPast][0]), 'middle'],
      [todayIdx, fmtDDMM(obs[todayIdx][0]), 'middle'],
      [totalSteps, fmtDDMM(fc[fc.length - 1][0]), 'end']
    ];
    if (horizon === 10 && !isMobile) {
      xTicks.splice(3, 0, [todayIdx + 5, fmtDDMM(fc[4][0]), 'middle']);
    }
    xTicks.forEach(([idx, lbl, anchor]) => {
      svg.appendChild(svgEl('text', {
        x: xOf(idx), y: pad.top + plotH + 21,
        'text-anchor': anchor, fill: pal.inkMuted,
        'font-size': 12, 'font-family': 'JetBrains Mono, monospace'
      }, lbl));
    });

    // Puntos unificados para interacción (observados + proyectados)
    const allPts = [];
    obs.forEach((p, i) => {
      allPts.push({
        x: obsPts[i][0],
        y: obsPts[i][1],
        kind: 'obs',
        step: 0,
        iso: p[0],
        val_m: p[1],
        p10_m: null,
        p90_m: null,
        lin_m: null
      });
    });
    fc.forEach((p, i) => {
      allPts.push({
        x: casPts[i + 1][0],
        y: casPts[i + 1][1],
        kind: 'fc',
        step: i + 1,
        iso: p[0],
        val_m: p[1],
        p10_m: p[2],
        p90_m: p[3],
        lin_m: lin[i] ? lin[i][1] : null
      });
    });

    // Mostrar el horizonte final por defecto en la barra táctil móvil
    updateForecastReadout(st, est, allPts[allPts.length - 1]);

    // Crosshair interactivo
    const crossLine = svgEl('line', {
      x1: pad.left, x2: pad.left, y1: pad.top, y2: pad.top + plotH,
      stroke: pal.inkMuted, 'stroke-width': 1.2, 'stroke-dasharray': '3,3',
      style: 'display:none'
    });
    const focusDot = svgEl('circle', {
      cx: 0, cy: 0, r: 6.5, fill: pal.ok, stroke: pal.surface, 'stroke-width': 2.2,
      style: 'display:none'
    });
    svg.appendChild(crossLine);
    svg.appendChild(focusDot);

    const overlay = svgEl('rect', {
      x: pad.left, y: pad.top, width: plotW, height: plotH,
      fill: 'transparent', style: 'cursor:crosshair; touch-action:pan-y'
    });

    const onMove = (clientX) => {
      const rect = wrap.getBoundingClientRect();
      const svgX = ((clientX - rect.left) / rect.width) * W;
      let best = allPts[0];
      let bestDist = Infinity;
      for (let i = 0; i < allPts.length; i++) {
        const d = Math.abs(allPts[i].x - svgX);
        if (d < bestDist) { bestDist = d; best = allPts[i]; }
      }
      crossLine.setAttribute('x1', best.x);
      crossLine.setAttribute('x2', best.x);
      crossLine.style.display = '';
      focusDot.setAttribute('cx', best.x);
      focusDot.setAttribute('cy', best.y);
      focusDot.setAttribute('fill', best.kind === 'obs' ? obsColor : pal.ok);
      focusDot.style.display = '';

      if (isMobile) {
        updateForecastReadout(st, est, best);
        return;
      }

      const zero = est ? getStationZero(est) : null;
      const cotaRow = zero !== null
        ? `<div class="tt-row"><span class="tt-k">Cota msnm</span><span class="tt-v">${fmtNum(best.val_m + zero)} msnm</span></div>`
        : '';
      if (best.kind === 'obs') {
        tooltip.innerHTML = `
          <div class="tt-head"><span>${escapeHtml(st.nombre)}</span><span class="mono">${fmtDateDMY(best.iso)}</span></div>
          <div class="tt-row"><span class="tt-k">Nivel s/cero</span><span class="tt-v">${fmtNum(best.val_m)} m</span></div>
          ${cotaRow}
          <div style="margin-top:4px;color:var(--tooltip-muted);font-size:0.74rem;">Dato oficial DMH</div>
        `;
      } else {
        const rangeTxt = isMsnm && zero !== null
          ? `${fmtNum(best.p10_m + zero)}–${fmtNum(best.p90_m + zero)} msnm`
          : `${fmtNum(best.p10_m)}–${fmtNum(best.p90_m)} m`;
        const linRow = (state.fcShowLinear && best.lin_m !== null)
          ? `<div class="tt-row"><span class="tt-k">Lineal (5d)</span><span class="tt-v">${fmtNum(valDisp(best.lin_m))}${unitSuffix}</span></div>`
          : '';
        tooltip.innerHTML = `
          <div class="tt-head"><span>${escapeHtml(st.nombre)} (+${best.step}d)</span><span class="mono">${fmtDateDMY(best.iso)}</span></div>
          <div class="tt-row"><span class="tt-k">Cascada</span><span class="tt-v">${fmtNum(best.val_m)} m</span></div>
          ${cotaRow}
          <div class="tt-row"><span class="tt-k">Banda 80 %</span><span class="tt-v">${rangeTxt}</span></div>
          ${linRow}
          <div style="margin-top:4px;color:var(--tooltip-muted);font-size:0.74rem;">Proyección estadística · Sin lluvias futuras</div>
        `;
      }
      tooltip.classList.add('visible');

      const px = (best.x / W) * rect.width;
      const py = (best.y / H) * rect.height;
      const tw = tooltip.offsetWidth || 210;
      const th = tooltip.offsetHeight || 110;
      let left = px + 14;
      if (left + tw > rect.width - 8) left = px - tw - 14;
      let top = py - th / 2;
      if (top < 6) top = 6;
      if (top + th > rect.height - 6) top = rect.height - th - 6;
      tooltip.style.left = `${Math.max(6, left)}px`;
      tooltip.style.top = `${top}px`;
    };

    overlay.addEventListener('mousemove', e => onMove(e.clientX));
    overlay.addEventListener('touchstart', e => {
      if (e.touches && e.touches[0]) onMove(e.touches[0].clientX);
    }, { passive: true });
    overlay.addEventListener('touchmove', e => {
      if (e.touches && e.touches[0]) onMove(e.touches[0].clientX);
    }, { passive: true });
    overlay.addEventListener('mouseleave', () => {
      crossLine.style.display = 'none';
      focusDot.style.display = 'none';
      tooltip.classList.remove('visible');
    });
    svg.appendChild(overlay);

    // Resumen numérico (3 tarjetas)
    const endC = fc[fc.length - 1];
    const midH = horizon === 5 ? 3 : 5;
    const midPt = fc[midH - 1];
    const hk = String(horizon);
    const maeC = st.mae_cas ? st.mae_cas[hk] : null;
    const maeL = st.mae_lin ? st.mae_lin[hk] : null;
    const maeHi = st.mae_cas_hi ? st.mae_cas_hi[hk] : null;
    const imp = (maeC !== null && maeL) ? Math.round((1 - maeC / maeL) * 100) : null;

    if (statsGrid) {
      statsGrid.innerHTML = `
        <div class="fc-stat-box">
          <div class="fc-stat-label">Proyección +${midH} días (${fmtDDMM(midPt[0])})</div>
          <div class="fc-stat-val fc-ok mono">${fmtNum(valDisp(midPt[1]))}${unitSuffix}</div>
          <div class="fc-stat-sub mono">Banda 80 %: ${fmtNum(valDisp(midPt[2]))}–${fmtNum(valDisp(midPt[3]))}${unitSuffix}</div>
        </div>
        <div class="fc-stat-box">
          <div class="fc-stat-label">Proyección +${horizon} días (${fmtDDMM(endC[0])})</div>
          <div class="fc-stat-val fc-ok mono">${fmtNum(valDisp(endC[1]))}${unitSuffix}</div>
          <div class="fc-stat-sub mono">Banda 80 %: ${fmtNum(valDisp(endC[2]))}–${fmtNum(valDisp(endC[3]))}${unitSuffix}</div>
        </div>
        <div class="fc-stat-box">
          <div class="fc-stat-label">Error real +${horizon}d (${escapeHtml(st.span)})</div>
          <div class="fc-stat-val mono">${maeC !== null ? `${fmtNum(maeC, 1)} cm` : '—'}${imp !== null ? ` <span style="font-size:0.82rem;font-weight:600;color:var(--ink-muted)">(−${imp} %)</span>` : ''}</div>
          <div class="fc-stat-sub">${maeHi !== null ? `En crecidas: <strong class="mono">${fmtNum(maeHi, 1)} cm</strong>` : ''}</div>
        </div>
      `;
    }

    // Leyenda + pie
    if (legend) {
      const legItems = [
        `<span class="leg-item"><span class="leg-line" style="background:${isMsnm ? 'var(--msnm)' : 'var(--river)'}"></span>Observado (15d)</span>`,
        `<span class="leg-item"><span class="leg-line" style="background:var(--ok)"></span>Cascada + banda 80 %</span>`
      ];
      if (state.fcShowLinear) {
        legItems.push(`<span class="leg-item"><span class="leg-line" style="background:var(--fc-linear)"></span>Referencia lineal (5d)</span>`);
      }
      if (showRecLabel) {
        legItems.push(`<span class="leg-item"><span class="leg-line" style="background:var(--danger)"></span>Récord histórico</span>`);
      }
      legend.innerHTML = legItems.join('');
    }

    if (footNote) {
      const nStr = st.n_samples ? Number(st.n_samples).toLocaleString('es-PY') : '';
      footNote.textContent = `Banda P10–P90 calibrada sobre ${st.span}${nStr ? ` (${nStr} días)` : ''} · No incluye lluvias futuras.`;
    }
  }

  // ==================== TABLA (ESCRITORIO) + TARJETAS (MÓVIL) ====================
  function renderTable() {
    const tbody = document.getElementById('stationsTbody');
    const cardsBox = document.getElementById('stationsCards');
    const thM = document.getElementById('thNivelM');
    const thMsnm = document.getElementById('thCotaMsnm');
    thM.classList.toggle('col-hl', state.unit === 'm' || state.unit === 'dual');
    thMsnm.classList.toggle('col-hl-msnm', state.unit === 'msnm' || state.unit === 'dual');

    const q = state.tableSearch.trim().toLowerCase();
    let rows = state.db.estaciones.map(e => ({
      ...e,
      cero_efectivo: getStationZero(e),
      cota_msnm: toMsnm(e, e.nivel_m)
    }));

    rows = rows.filter(r => {
      if (state.tableFilter === 'py' && r.pais !== 'PY') return false;
      if (state.tableFilter === 'br' && r.pais !== 'BR') return false;
      if (state.tableFilter === 'record' && !r.record_hoy) return false;
      if (q && !r.nombre.toLowerCase().includes(q) && !r.pais.toLowerCase().includes(q)) return false;
      return true;
    });

    const col = state.sortCol;
    const dir = state.sortDir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      const va = col === 'cero_msnm' ? a.cero_efectivo : a[col];
      const vb = col === 'cero_msnm' ? b.cero_efectivo : b[col];
      if (typeof va === 'string') return va.localeCompare(vb, 'es') * dir;
      return (Number(va) - Number(vb)) * dir;
    });

    tbody.innerHTML = rows.map(r => {
      const isSel = r.id === state.stationId;
      const varCls = r.variacion_cm > 0 ? 'var-up' : r.variacion_cm < 0 ? 'var-down' : 'var-flat';
      const varTxt = `${r.variacion_cm > 0 ? '+' : ''}${r.variacion_cm} cm`;
      const recBadge = r.record_hoy ? ` <span class="pill pill-danger">RÉCORD</span>` : '';
      return `
        <tr class="${isSel ? 'row-selected' : ''} ${r.record_hoy ? 'row-record' : ''}">
          <td class="mono">${escapeHtml(r.km)}</td>
          <td><strong>${escapeHtml(r.nombre)}</strong>${recBadge}</td>
          <td><span class="pill ${r.pais === 'PY' ? '' : 'pill-msnm'}">${escapeHtml(r.pais)}</span></td>
          <td class="mono">${fmtDateDMY(r.fecha)}</td>
          <td class="num"><strong>${fmtNum(r.nivel_m)}</strong></td>
          <td class="num ${varCls}">${varTxt}</td>
          <td class="num">${fmtNum(r.cero_efectivo)}</td>
          <td class="num"><strong>${fmtNum(r.cota_msnm)}</strong></td>
          <td class="num">${fmtNum(r.max_hist_m)} <small style="color:var(--ink-soft)">(${fmtDateDMY(r.max_hist_fecha)})</small></td>
          <td class="num">${fmtNum(r.min_hist_m)} <small style="color:var(--ink-soft)">(${fmtDateDMY(r.min_hist_fecha)})</small></td>
          <td><button type="button" class="btn btn-compact btn-ver-hist" data-station="${escapeHtml(r.id)}">Histórico</button></td>
        </tr>
      `;
    }).join('');

    cardsBox.innerHTML = rows.map(r => {
      const isSel = r.id === state.stationId;
      const varCls = r.variacion_cm > 0 ? 'var-up' : r.variacion_cm < 0 ? 'var-down' : 'var-flat';
      const varTxt = `${r.variacion_cm > 0 ? '+' : ''}${r.variacion_cm} cm`;
      const recBadge = r.record_hoy ? `<span class="pill pill-danger">RÉCORD</span>` : '';
      return `
        <article class="station-card ${isSel ? 'row-selected' : ''} ${r.record_hoy ? 'row-record' : ''}">
          <div class="sc-head">
            <div>
              <div class="sc-name">
                <span>${escapeHtml(r.nombre)}</span>
                <span class="pill ${r.pais === 'PY' ? '' : 'pill-msnm'}">${escapeHtml(r.pais)}</span>
                ${recBadge}
              </div>
              <div class="sc-meta mono">km ${escapeHtml(r.km)} · ${fmtDateDMY(r.fecha)}</div>
            </div>
            <button type="button" class="btn btn-compact btn-ver-hist" data-station="${escapeHtml(r.id)}">Histórico</button>
          </div>
          <div class="sc-metrics">
            <div>
              <div class="sc-metric-label">Nivel</div>
              <div class="sc-metric-val mono">${fmtNum(r.nivel_m)} m</div>
            </div>
            <div>
              <div class="sc-metric-label">Var. 24h</div>
              <div class="sc-metric-val mono ${varCls}">${varTxt}</div>
            </div>
            <div>
              <div class="sc-metric-label">Cota</div>
              <div class="sc-metric-val mono">${fmtNum(r.cota_msnm)}</div>
            </div>
          </div>
          <div class="sc-foot">
            <span>Máx: <strong class="mono">${fmtNum(r.max_hist_m)} m</strong> (${fmtDateDMY(r.max_hist_fecha)})</span>
            <span>Mín: <strong class="mono">${fmtNum(r.min_hist_m)} m</strong></span>
          </div>
        </article>
      `;
    }).join('');

    document.querySelectorAll('.btn-ver-hist').forEach(btn => {
      btn.addEventListener('click', () => {
        selectStation(btn.getAttribute('data-station'));
        document.getElementById('histTitle').scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  function selectStation(stationId) {
    state.stationId = stationId;
    if (state.forecastDb && state.forecastDb.estaciones && state.forecastDb.estaciones[stationId]) {
      state.fcStationId = stationId;
    }
    syncStationBoundsAndPeriod(true);
    renderAll();
    ensureStationHistory(stationId);
  }

  // ==================== EXPORTACIÓN CSV ====================
  function downloadCsv(filename, lines) {
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function exportTableCsv() {
    const header = ['Progresiva_km', 'Estacion', 'Pais', 'Fecha', 'Nivel_m', 'Variacion_cm', 'Cero_msnm', 'Cota_msnm', 'Max_Hist_m', 'Max_Hist_Fecha', 'Min_Hist_m', 'Min_Hist_Fecha', 'Record_Hoy'];
    const lines = [header.join(',')];
    state.db.estaciones.forEach(e => {
      const z = getStationZero(e);
      lines.push([
        e.km, `"${e.nombre}"`, e.pais, e.fecha, e.nivel_m, e.variacion_cm,
        z.toFixed(2), (e.nivel_m + z).toFixed(2), e.max_hist_m, e.max_hist_fecha,
        e.min_hist_m, e.min_hist_fecha, e.record_hoy ? 'SI' : 'NO'
      ].join(','));
    });
    downloadCsv(`rio_paraguay_estaciones_${state.db.metadata.fecha_corte}.csv`, lines);
  }

  function exportHistCsv() {
    const est = getStationById(state.stationId);
    const zero = getStationZero(est);
    const raw = getRawSeries(est.id).filter(p => p.ms >= state.startMs && p.ms <= state.endMs);
    const lines = ['Fecha,Estacion,Nivel_m,Cota_msnm,Origen'];
    raw.forEach(p => {
      lines.push([p.iso, `"${est.nombre}"`, p.nivel_m.toFixed(2), (p.nivel_m + zero).toFixed(2), p.origen].join(','));
    });
    downloadCsv(`historico_${est.id}_${msToIso(state.startMs)}_${msToIso(state.endMs)}.csv`, lines);
  }

  // ==================== EVENTOS Y RESIZE ====================
  function bindEvents() {
    document.getElementById('btnThemeToggle').addEventListener('click', () => {
      applyTheme(state.theme === 'dark' ? 'light' : 'dark', true);
    });

    document.getElementById('layoutToggle').addEventListener('click', e => {
      const btn = e.target.closest('button[data-layout-pref]');
      if (!btn) return;
      state.layoutPref = btn.getAttribute('data-layout-pref');
      try { localStorage.setItem('monitor_layout', state.layoutPref); } catch (_) {}
      applyLayout(true);
    });

    document.getElementById('unitToggle').addEventListener('click', e => {
      const btn = e.target.closest('button[data-unit]');
      if (!btn) return;
      state.unit = btn.getAttribute('data-unit');
      renderAll();
    });

    document.getElementById('datumToggle').addEventListener('click', e => {
      const btn = e.target.closest('button[data-datum]');
      if (!btn) return;
      state.datum = btn.getAttribute('data-datum');
      renderAll();
    });

    document.getElementById('scopeToggle').addEventListener('click', e => {
      const btn = e.target.closest('button[data-scope]');
      if (!btn) return;
      state.scope = btn.getAttribute('data-scope');
      state.hasCenteredProfile = false;
      renderAll();
    });

    document.getElementById('axisToggle').addEventListener('click', e => {
      const btn = e.target.closest('button[data-axis]');
      if (!btn) return;
      state.axis = btn.getAttribute('data-axis');
      renderAll();
    });

    document.getElementById('stationSelect').addEventListener('change', e => {
      selectStation(e.target.value);
    });

    document.getElementById('periodToggle').addEventListener('click', e => {
      const btn = e.target.closest('button[data-period]');
      if (!btn) return;
      applyPeriodPreset(btn.getAttribute('data-period'));
      renderHistSection();
    });

    document.getElementById('resSelect').addEventListener('change', e => {
      state.resolution = e.target.value;
      renderHistSection();
    });

    document.getElementById('yScaleSelect').addEventListener('change', e => {
      state.yScale = e.target.value;
      renderHistSection();
    });

    document.getElementById('chkCotas').addEventListener('change', e => { state.showCotas = e.target.checked; renderHistSection(); });
    document.getElementById('chkFloods').addEventListener('change', e => { state.showFloods = e.target.checked; renderHistSection(); });
    document.getElementById('chkMax').addEventListener('change', e => { state.showMax = e.target.checked; renderHistSection(); });
    document.getElementById('chkMin').addEventListener('change', e => { state.showMin = e.target.checked; renderHistSection(); });

    const fcSel = document.getElementById('fcStationSelect');
    if (fcSel) {
      fcSel.addEventListener('change', e => {
        state.fcStationId = e.target.value;
        renderForecastSection();
      });
    }
    const fcHor = document.getElementById('fcHorizonToggle');
    if (fcHor) {
      fcHor.addEventListener('click', e => {
        const btn = e.target.closest('button[data-h]');
        if (!btn) return;
        state.fcHorizon = Number(btn.getAttribute('data-h')) || 7;
        renderForecastSection();
      });
    }
    const chkFcLin = document.getElementById('chkFcLinear');
    if (chkFcLin) {
      chkFcLin.addEventListener('change', e => {
        state.fcShowLinear = e.target.checked;
        renderForecastSection();
      });
    }

    document.getElementById('dateStartInput').addEventListener('change', e => {
      if (!e.target.value) return;
      const ms = parseIso(e.target.value);
      if (ms < state.endMs) {
        state.startMs = Math.max(state.fullMinMs, ms);
        state.period = 'custom';
        setActiveSegment('periodToggle', 'data-period', '');
        renderHistSection();
      }
    });
    document.getElementById('dateEndInput').addEventListener('change', e => {
      if (!e.target.value) return;
      const ms = parseIso(e.target.value);
      if (ms > state.startMs) {
        state.endMs = Math.min(state.fullMaxMs, ms);
        state.period = 'custom';
        setActiveSegment('periodToggle', 'data-period', '');
        renderHistSection();
      }
    });

    document.getElementById('tableSearch').addEventListener('input', e => {
      state.tableSearch = e.target.value;
      renderTable();
    });
    document.getElementById('tableFilterToggle').addEventListener('click', e => {
      const btn = e.target.closest('button[data-filter]');
      if (!btn) return;
      state.tableFilter = btn.getAttribute('data-filter');
      setActiveSegment('tableFilterToggle', 'data-filter', state.tableFilter);
      renderTable();
    });

    document.getElementById('mobileSortSelect').addEventListener('change', e => {
      const [col, dir] = e.target.value.split(':');
      state.sortCol = col;
      state.sortDir = dir;
      renderTable();
    });

    document.querySelectorAll('#stationsTable thead th[data-sort]').forEach(th => {
      th.addEventListener('click', () => {
        const col = th.getAttribute('data-sort');
        if (state.sortCol === col) {
          state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          state.sortCol = col;
          state.sortDir = col === 'nombre' || col === 'pais' ? 'asc' : 'desc';
        }
        renderTable();
      });
    });

    document.getElementById('btnExportTableCsv').addEventListener('click', exportTableCsv);
    document.getElementById('btnExportHistCsv').addEventListener('click', exportHistCsv);

    document.getElementById('btnReloadJson').addEventListener('click', loadDatabase);
    document.getElementById('btnLoadJson').addEventListener('click', () => {
      document.getElementById('jsonFileInput').click();
    });
    document.getElementById('jsonFileInput').addEventListener('change', e => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result));
          validateDb(parsed);
          applyDatabase(parsed, `Local (${file.name})`);
          setStatus(
            `<span class="pill pill-ok">JSON cargado</span> <strong>${escapeHtml(file.name)}</strong> — Corte DMH: <strong>${fmtDateDMY(parsed.metadata.fecha_corte)}</strong>.`,
            'ok'
          );
        } catch (err) {
          setStatus(`<span class="pill pill-danger">Error al leer JSON</span> ${escapeHtml(err.message)}`, 'error');
        }
      };
      reader.readAsText(file, 'utf-8');
      e.target.value = '';
    });

    initBrushEvents();

    // Redibujar gráficos al cambiar tamaño u orientación de pantalla
    let resizeRaf = null;
    const handleResize = () => {
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        applyLayout(false);
        if (state.db) {
          renderProfileChart();
          renderHistSection();
          renderForecastSection();
        }
      });
    };
    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleResize);
  }

  document.addEventListener('DOMContentLoaded', () => {
    initPreferences();
    bindEvents();
    loadDatabase();
  });
})();
