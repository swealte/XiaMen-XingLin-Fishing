'use strict';

/* ============================================================
   杏林鱼口 · 固定定位厦门集美杏林
   数据：Open-Meteo 天气 + 海洋（含潮位、海温、浪高），无需 key
   ============================================================ */

const LAT = 24.57;
const LON = 118.10;
const TZ = 'Asia/Shanghai';
const REFRESH_MS = 10 * 60 * 1000;
const CACHE_KEY = 'xinglin-fishing-cache-v1';
const IS_IOS = /iphone|ipad|ipod/i.test(navigator.userAgent);

const TYPES = {
  sea:     { label: '海边',      short: '海边', color: '#3ad6c0' },
  estuary: { label: '河口/内湾', short: '河口', color: '#6bb7ff' },
  river:   { label: '小河',      short: '小河', color: '#8fd46b' },
  pond:    { label: '水库/池塘', short: '水库', color: '#ffb454' },
};

const SPOTS = [
  { id: 'maluan',  name: '马銮湾',        type: 'sea',     exposure: 0.5, fish: ['黑鲷', '黄翅', '海鲈'], methods: ['矶钓', '路亚'], note: '湾内背风，堤岸和礁石边；注意养殖区和禁钓牌。' },
  { id: 'jimei',   name: '集美大桥外侧',  type: 'sea',     exposure: 0.8, fish: ['海鲈', '黑鲷'],       methods: ['路亚', '矶钓'], note: '桥墩结构，涨潮时海鲈靠边；桥面与航道以现场规定为准。' },
  { id: 'xinglin', name: '杏林湾闸口外',  type: 'estuary', exposure: 0.4, fish: ['海鲈', '黑鲷', '黄翅'], methods: ['路亚', '前打'], note: '咸淡水交界，涨潮中后期进鱼；堤内水域禁钓。' },
  { id: 'houxi',   name: '后溪',          type: 'river',   exposure: 1.0, fish: ['马口', '白条', '鲫鱼'], methods: ['轻路亚', '浮漂'], note: '小河，水浅；雨后浑水先别急，早晚口更好。' },
  { id: 'songyu',  name: '海沧嵩屿',      type: 'sea',     exposure: 1.2, fish: ['黑鲷', '黄翅', '真鲷'], methods: ['矶钓', '滩钓'], note: '礁石矶钓，浪大不上礁；看潮水和季节。' },
  { id: 'bantou',  name: '坂头水库下游',  type: 'pond',    exposure: 1.0, fish: ['鲫鱼', '鲤鱼', '罗非'], methods: ['浮漂', '台钓'], note: '主库区禁钓，下游蓄水区去前确认现场规定。' },
];

/* 不同水型的因子权重；每行合计 1.00 */
const WEIGHTS = {
  sea:     { pressure: .16, trend: .12, wind: .14, gust: .05, sky: .09, tide: .22, light: .08, temp: .08, season: .03, moon: .03 },
  estuary: { pressure: .15, trend: .12, wind: .12, gust: .05, sky: .08, tide: .25, light: .08, temp: .08, season: .04, moon: .03 },
  river:   { pressure: .20, trend: .14, wind: .10, gust: .05, sky: .10, tide: 0,   light: .10, temp: .14, season: .09, moon: .08 },
  pond:    { pressure: .20, trend: .14, wind: .08, gust: .04, sky: .10, tide: 0,   light: .10, temp: .16, season: .10, moon: .08 },
};

/* ---------------- DOM ---------------- */
const $ = id => document.getElementById(id);

const state = {
  weather: null,
  marine: null,
  hours: [],
  sunMap: new Map(),
  current: null,
  tide: null,
  scores: {},
  best: null,
  dataAt: 0,
  offline: false,
};

let loading = false;
let toastTimer = 0;
let deferredPrompt = null;

/* ---------------- 启动 ---------------- */

function init() {
  bindUI();
  registerSW();

  const cached = loadCache();
  if (cached) {
    try {
      state.offline = true;
      build(cached);
    } catch (err) {
      console.warn('cache build failed', err);
    }
  }

  refresh({ silent: true });

  setInterval(() => {
    if (!document.hidden) refresh({ silent: true });
  }, REFRESH_MS);
}

function bindUI() {
  $('refreshBtn').addEventListener('click', () => refresh());
  $('installBtn').addEventListener('click', onInstall);

  if (IS_IOS && !navigator.standalone) {
    $('installBtn').hidden = false;
  }
}

window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  deferredPrompt = event;
  const btn = $('installBtn');
  if (btn) btn.hidden = false;
});

async function onInstall() {
  if (!deferredPrompt) {
    toast(IS_IOS ? 'Safari：点分享 → 添加到主屏幕' : '浏览器菜单 → 安装应用 / 添加到主屏幕');
    return;
  }
  deferredPrompt.prompt();
  try {
    await deferredPrompt.userChoice;
  } catch (err) {
    /* 用户取消 */
  }
  deferredPrompt = null;
  $('installBtn').hidden = true;
}

/* ---------------- 取数 ---------------- */

async function refresh(opts) {
  if (loading) return;
  const silent = !!(opts && opts.silent);
  loading = true;
  setLoading(true);

  try {
    const [wr, mr] = await Promise.allSettled([fetchWeather(), fetchMarine()]);
    if (wr.status !== 'fulfilled') throw wr.reason;

    const payload = {
      weather: wr.value,
      marine: mr.status === 'fulfilled' ? mr.value : null,
      at: Date.now(),
    };

    saveCache(payload);
    state.offline = false;
    build(payload);
    if (!silent) toast('已更新');
  } catch (err) {
    console.error(err);
    if (!state.current) {
      showError(err);
    } else {
      state.offline = true;
      renderBanner();
      if (!silent) toast('更新失败，显示上次数据');
    }
  } finally {
    loading = false;
    setLoading(false);
  }
}

async function fetchWeather() {
  const params = new URLSearchParams({
    latitude: LAT,
    longitude: LON,
    current: 'temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m',
    hourly: 'temperature_2m,relative_humidity_2m,precipitation_probability,precipitation,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m,is_day',
    daily: 'sunrise,sunset',
    timezone: TZ,
    past_days: 1,
    forecast_days: 3,
  });
  return getJSON('https://api.open-meteo.com/v1/forecast?' + params.toString());
}

async function fetchMarine() {
  const params = new URLSearchParams({
    latitude: LAT,
    longitude: LON,
    hourly: 'sea_level_height_msl,sea_surface_temperature,wave_height,wave_period,ocean_current_velocity',
    timezone: TZ,
    forecast_days: 3,
  });
  return getJSON('https://marine-api.open-meteo.com/v1/marine?' + params.toString());
}

async function getJSON(url, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout || 15000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 组装 ---------------- */

function build(payload) {
  state.weather = payload.weather;
  state.marine = payload.marine || null;
  state.dataAt = payload.at || Date.now();

  if (!state.weather || !state.weather.hourly || !state.weather.current) {
    throw new Error('weather payload invalid');
  }

  buildSunMap();
  buildHours();
  buildTide();

  state.current = buildCurrent(new Date());
  buildScores();
  render();
}

function buildSunMap() {
  state.sunMap = new Map();
  const d = state.weather && state.weather.daily;
  if (!d || !d.time) return;
  d.time.forEach((day, i) => {
    state.sunMap.set(day, {
      sunrise: parseLocal(d.sunrise && d.sunrise[i]),
      sunset: parseLocal(d.sunset && d.sunset[i]),
    });
  });
}

function buildHours() {
  const w = state.weather;
  const m = state.marine;
  const mIdx = new Map(((m && m.hourly && m.hourly.time) || []).map((t, i) => [t, i]));

  state.hours = (w.hourly.time || []).map((t, i) => {
    const mi = mIdx.get(t);
    const sun = state.sunMap.get(t.slice(0, 10)) || {};
    const h = {
      key: t,
      time: parseLocal(t),
      temp: num(w.hourly.temperature_2m[i]),
      rh: num(w.hourly.relative_humidity_2m[i]),
      prob: num(w.hourly.precipitation_probability[i]),
      precip: num(w.hourly.precipitation[i]),
      code: num(w.hourly.weather_code[i]),
      cloud: num(w.hourly.cloud_cover[i]),
      pressure: num(w.hourly.pressure_msl[i]),
      wind: num(w.hourly.wind_speed_10m[i]),
      gust: num(w.hourly.wind_gusts_10m[i]),
      dir: num(w.hourly.wind_direction_10m[i]),
      isDay: num(w.hourly.is_day[i]),
      sst: mi != null ? num(m.hourly.sea_surface_temperature[mi]) : null,
      wave: mi != null ? num(m.hourly.wave_height[mi]) : null,
      tide: mi != null ? num(m.hourly.sea_level_height_msl[mi]) : null,
      currentV: mi != null ? num(m.hourly.ocean_current_velocity[mi]) : null,
      sunrise: sun.sunrise || null,
      sunset: sun.sunset || null,
      pressureTrend: 0,
    };
    return h;
  });

  for (let i = 0; i < state.hours.length; i++) {
    const j = Math.max(0, i - 3);
    const a = state.hours[i];
    const b = state.hours[j];
    a.pressureTrend = (a.pressure != null && b.pressure != null) ? a.pressure - b.pressure : 0;
  }
}

function buildTide() {
  state.tide = null;
  const tides = state.hours.filter(h => h.tide != null);
  if (tides.length < 8) return;

  const now = new Date();
  const nowTide = interpField(tides, now, 'tide');
  const slope = interpField(tides, new Date(now.getTime() + 30 * 60e3), 'tide')
    - interpField(tides, new Date(now.getTime() - 30 * 60e3), 'tide');

  const ext = [];
  for (let i = 1; i < tides.length - 1; i++) {
    const a = tides[i - 1].tide;
    const b = tides[i].tide;
    const c = tides[i + 1].tide;
    const isHigh = b >= a && b > c;
    const isLow = b <= a && b < c;
    if (!isHigh && !isLow) continue;

    const denom = a - 2 * b + c;
    let off = Math.abs(denom) > 1e-6 ? 0.5 * (a - c) / denom : 0;
    off = clamp(off, -0.75, 0.75);
    const time = new Date(tides[i].time.getTime() + off * 3600e3);
    const height = b - 0.25 * (a - c) * off;
    ext.push({ time, height, type: isHigh ? 'high' : 'low' });
  }

  const todayKey = isoKey(now).slice(0, 10);
  let day = tides.filter(h => h.key.slice(0, 10) === todayKey);
  if (day.length < 12) {
    const from = now.getTime() - 12 * 3600e3;
    const to = now.getTime() + 12 * 3600e3;
    day = tides.filter(h => h.time.getTime() >= from && h.time.getTime() <= to);
  }
  const range = day.length
    ? Math.max.apply(null, day.map(h => h.tide)) - Math.min.apply(null, day.map(h => h.tide))
    : 0;

  const next = ext.find(e => e.time > now) || null;
  const prev = ext.slice().reverse().find(e => e.time <= now) || null;
  const hoursToNext = next ? (next.time - now) / 3600e3 : 99;

  let phase = 'slack';
  if (hoursToNext <= 0.8) phase = 'slack';
  else if (slope > 0.02) phase = 'rising';
  else if (slope < -0.02) phase = 'falling';

  tides.forEach(h => {
    h.tideSlope = interpField(tides, new Date(h.time.getTime() + 30 * 60e3), 'tide')
      - interpField(tides, new Date(h.time.getTime() - 30 * 60e3), 'tide');
    const nx = ext.find(e => e.time > h.time) || null;
    h.tideNext = nx;
    h.tideHoursToNext = nx ? (nx.time - h.time) / 3600e3 : 99;
    h.tidePrev = ext.slice().reverse().find(e => e.time <= h.time) || null;
  });

  state.tide = { nowTide, slope, ext, next, prev, range, phase, hoursToNext };
}

function buildCurrent(now) {
  const c = state.weather.current;
  const cur = {
    time: parseLocal(c.time),
    temp: num(c.temperature_2m),
    rh: num(c.relative_humidity_2m),
    feels: num(c.apparent_temperature),
    isDay: num(c.is_day),
    precip: num(c.precipitation),
    prob: null,
    code: num(c.weather_code),
    cloud: num(c.cloud_cover),
    pressure: num(c.pressure_msl),
    wind: num(c.wind_speed_10m),
    gust: num(c.wind_gusts_10m),
    dir: num(c.wind_direction_10m),
    sst: null,
    wave: null,
    tide: null,
    tideSlope: 0,
    tideNext: null,
    tidePrev: null,
    tideHoursToNext: 99,
    pressureTrend: 0,
  };

  const sun = sunFor(now);
  cur.sunrise = sun ? sun.sunrise : null;
  cur.sunset = sun ? sun.sunset : null;

  const sstHours = state.hours.filter(h => h.sst != null);
  if (sstHours.length) cur.sst = interpField(sstHours, now, 'sst');

  const waveHours = state.hours.filter(h => h.wave != null);
  if (waveHours.length) cur.wave = interpField(waveHours, now, 'wave');

  const tideHours = state.hours.filter(h => h.tide != null);
  if (tideHours.length) {
    cur.tide = interpField(tideHours, now, 'tide');
    cur.tideSlope = interpField(tideHours, new Date(now.getTime() + 30 * 60e3), 'tide')
      - interpField(tideHours, new Date(now.getTime() - 30 * 60e3), 'tide');
  }

  if (state.tide) {
    cur.tideNext = state.tide.ext.find(e => e.time > now) || null;
    cur.tidePrev = state.tide.ext.slice().reverse().find(e => e.time <= now) || null;
    cur.tideHoursToNext = cur.tideNext ? (cur.tideNext.time - now) / 3600e3 : 99;
  }

  const target = now.getTime() - 3 * 3600e3;
  let past = state.hours[0];
  for (const h of state.hours) {
    if (Math.abs(h.time.getTime() - target) < Math.abs(past.time.getTime() - target)) past = h;
  }
  if (past && past.pressure != null && cur.pressure != null) {
    cur.pressureTrend = cur.pressure - past.pressure;
  }

  return cur;
}

function buildScores() {
  const cur = state.current;
  if (!cur) return;

  state.scores = {};
  Object.keys(TYPES).forEach(type => {
    const nowScore = scoreHour(cur, type);
    const hours = state.hours.map(h => {
      const s = scoreHour(h, type);
      return { time: h.time, score: s.score, factors: s.factors };
    });
    state.scores[type] = { now: nowScore.score, factors: nowScore.factors, hours };
  });

  state.best = findBestWindow();
}

function findBestWindow() {
  const now = new Date();
  const horizon = now.getTime() + 12 * 3600e3;
  let best = null;

  Object.keys(TYPES).forEach(type => {
    const arr = state.scores[type].hours;
    for (let i = 0; i < arr.length - 2; i++) {
      if (arr[i].time.getTime() < now.getTime()) continue;
      if (arr[i].time.getTime() > horizon) break;

      const avg = (arr[i].score + arr[i + 1].score + arr[i + 2].score) / 3;
      if (!best || avg > best.avg) {
        best = {
          type,
          avg,
          score: Math.round(avg),
          start: arr[i].time,
          end: new Date(arr[i + 2].time.getTime() + 3600e3),
        };
      }
    }
  });

  if (!best) {
    const type = 'sea';
    const arr = state.scores[type].hours;
    const start = arr.find(h => h.time >= now) || arr[0];
    const idx = arr.indexOf(start);
    const end = arr[Math.min(arr.length - 1, idx + 2)];
    best = { type, avg: start.score, score: start.score, start: start.time, end: new Date(end.time.getTime() + 3600e3) };
  }

  return best;
}

/* ---------------- 评分 ---------------- */

function scoreHour(h, type) {
  const w = WEIGHTS[type];
  const f = {};

  f.pressure = pressureScore(h.pressure);
  f.trend = trendScore(h.pressureTrend || 0);
  f.wind = windScore(h.wind);
  f.gust = gustScore(h.gust, h.wind);
  f.sky = skyScore(h.cloud, h.precip, h.code, h.prob);
  f.tide = (type === 'river' || type === 'pond') ? 50 : tideScore(h);
  f.light = lightScore(h.time, h.sunrise, h.sunset, h.cloud);
  f.temp = tempScore((type === 'sea' || type === 'estuary') ? (h.sst != null ? h.sst : h.temp) : h.temp);
  f.season = seasonScore(xiamenMonth(h.time));
  f.moon = moonScore(moonAge(h.time));

  let total = 0;
  let wsum = 0;
  Object.keys(w).forEach(k => {
    if (f[k] == null) return;
    total += f[k] * w[k];
    wsum += w[k];
  });

  let score = wsum ? total / wsum : 50;

  if (type === 'sea' && ((h.wind || 0) > 25 || (h.wave || 0) > 1.2)) score -= 10;
  if (type === 'estuary' && (h.wind || 0) > 25) score -= 4;
  if (type === 'river' && (h.precip || 0) > 5) score -= 8;
  if (type === 'pond' && (h.wind || 0) > 25) score -= 6;

  return { score: clamp(Math.round(score), 0, 100), factors: f };
}

function pressureScore(p) {
  if (p == null) return 60;
  if (p >= 1018 && p <= 1028) return 92;
  if (p >= 1012 && p < 1018) return 78;
  if (p > 1028 && p <= 1034) return 75;
  if (p >= 1006 && p < 1012) return 55;
  if (p > 1034 && p <= 1040) return 50;
  if (p >= 1000 && p < 1006) return 35;
  return 20;
}

function trendScore(d) {
  const a = Math.abs(d);
  if (a <= 0.8) return 92;
  if (d < 0 && a <= 2.2) return 85;
  if (d > 0 && a <= 2.2) return 72;
  return d < 0 ? 35 : 25;
}

function windScore(v) {
  if (v == null) return 65;
  if (v < 1) return 55;
  if (v < 4) return 72;
  if (v <= 16) return 100;
  if (v <= 22) return 82;
  if (v <= 30) return 55;
  if (v <= 40) return 25;
  return 10;
}

function gustScore(g, v) {
  if (g == null) return 70;
  let s;
  if (g < 18) s = 95;
  else if (g < 26) s = 80;
  else if (g < 34) s = 55;
  else if (g < 42) s = 30;
  else s = 15;
  if (v != null && v > 0 && g > v * 2.4 && g > 20) s -= 10;
  return clamp(s, 0, 100);
}

function skyScore(cloud, precip, code, prob) {
  if (code != null && code >= 95) return 5;
  if (precip != null && precip >= 6) return 10;
  if (precip != null && precip >= 2) return 35;
  if (precip != null && precip > 0.1) return 72;
  if (prob != null && prob >= 70) return 55;
  if (cloud == null) return 65;
  if (cloud >= 35 && cloud <= 90) return 95;
  if (cloud > 90) return 82;
  if (cloud >= 15) return 75;
  return 62;
}

function tideScore(h) {
  if (h.tide == null || !state.tide) return 50;

  const hrs = h.tideHoursToNext == null ? 99 : h.tideHoursToNext;
  const slope = h.tideSlope || 0;
  let s;

  if (hrs <= 1) {
    s = h.tideNext && h.tideNext.type === 'high' ? 95 : 85;
  } else if (hrs <= 3) {
    s = h.tideNext && h.tideNext.type === 'high' ? 85 : 78;
  } else {
    s = h.tideNext && h.tideNext.type === 'high' ? 76 : 72;
  }

  if (slope < -0.02 && hrs > 1) s -= 4;
  if (slope > 0.02 && hrs > 1) s += 2;

  if (h.tidePrev && h.tidePrev.type === 'high' && (h.time - h.tidePrev.time) / 3600e3 < 2) {
    s = Math.max(s, 82);
  }
  if (h.tidePrev && h.tidePrev.type === 'low' && (h.time - h.tidePrev.time) / 3600e3 < 2) {
    s = Math.min(s, 78);
  }

  const bonus = state.tide.range > 0.5
    ? clamp((state.tide.range - 3.2) * 3, -8, 6)
    : 0;

  return clamp(s + bonus, 0, 100);
}

function lightScore(time, sunrise, sunset, cloud) {
  if (!sunrise || !sunset || !time) return 60;
  const t = time.getTime();
  const sr = sunrise.getTime();
  const ss = sunset.getTime();
  const overcast = cloud != null && cloud >= 65;

  if (t >= sr - 45 * 60e3 && t < sr) return 85;
  if (t >= sr && t <= sr + 90 * 60e3) return 100;
  if (t >= ss - 75 * 60e3 && t < ss) return 95;
  if (t >= ss && t <= ss + 45 * 60e3) return 88;

  const hr = xiamenHour(time);
  if (hr >= 10.5 && hr <= 14.5) return overcast ? 72 : 42;
  if (hr >= 22 || hr < 4) return 58;
  return 68;
}

function tempScore(t) {
  if (t == null) return 60;
  if (t >= 17 && t <= 24) return 100;
  if (t >= 14 && t < 17) return 82;
  if (t > 24 && t <= 28) return 76;
  if (t >= 10 && t < 14) return 55;
  if (t > 28 && t <= 32) return 48;
  return 22;
}

function seasonScore(m) {
  if (m === 10 || m === 11) return 100;
  if (m >= 3 && m <= 5) return 88;
  if (m === 12 || m === 1 || m === 2) return 68;
  if (m === 6 || m === 9) return 58;
  return 42;
}

function moonScore(age) {
  const dist = Math.min(Math.abs(age), Math.abs(age - 0.5), Math.abs(age - 1)) * 29.53;
  if (dist <= 1.5) return 95;
  if (dist <= 3.5) return 82;
  if (dist <= 5.5) return 68;
  return 55;
}

/* ---------------- 渲染 ---------------- */

function render() {
  try {
    renderHeader();
    renderBanner();
    renderHero();
    renderTimeline();
    renderTide();
    renderRecommend();
    renderReasons();
    renderSpots();
    renderFactors();
    renderFooter();
  } catch (err) {
    console.error(err);
    showError(err);
  }
}

function renderHeader() {
  $('placeLine').textContent = fmtDateLine(new Date()) + ' · 厦门 · 集美 · 杏林';
}

function renderBanner() {
  const b = $('banner');
  if (state.offline && state.dataAt) {
    b.hidden = false;
    b.textContent = '网络没通，显示 ' + fmtTime(new Date(state.dataAt)) + ' 的缓存。';
  } else if (state.weather && !state.marine) {
    b.hidden = false;
    b.textContent = '潮汐数据暂缺，本次评分未计潮汐；天气数据仍然可用。';
  } else {
    b.hidden = true;
  }
}

function renderHero() {
  if (!state.best || !state.current) return;
  const type = state.best.type;
  const sc = state.scores[type].now;
  const verdict = verdictFor(sc);

  $('scoreValue').textContent = String(sc);
  setRing(sc, verdict.cls);
  $('verdictPill').textContent = verdict.label;
  $('verdictPill').className = 'pill ' + verdict.cls;
  $('verdictTitle').textContent = heroTitle(type, sc, state.best);
  $('verdictSub').textContent = heroSub(type, state.best);

  const c = state.current;
  $('metaTemp').textContent = c.temp != null ? Math.round(c.temp) + '°' : '--';
  $('metaWeather').textContent = weatherText(c.code);
  $('metaWind').textContent = c.wind != null ? windDir(c.dir) + ' ' + windLevel(c.wind) + '级' : '--';
  $('metaPressure').textContent = c.pressure != null
    ? Math.round(c.pressure) + trendArrow(c.pressureTrend)
    : '--';
}

function setRing(score, cls) {
  const C = 2 * Math.PI * 58;
  $('ringFg').style.strokeDashoffset = String(C * (1 - clamp(score, 0, 100) / 100));
  $('scoreWrap').className = 'score-wrap ' + cls;
}

function heroTitle(type, sc, bw) {
  const short = verdictFor(sc).short;
  const mins = (bw.start.getTime() - Date.now()) / 60000;

  if (bw.score >= sc + 6) {
    if (mins <= 75) return '现在' + short + '，' + fmtTime(bw.start) + ' 进入最佳窗口。';
    return '现在' + short + '，' + fmtTime(bw.start) + ' 后更好。';
  }
  if (sc >= 78) return '现在就可以去' + TYPES[type].label + '。';
  if (sc >= 64) return '现在' + TYPES[type].label + '可以一试。';
  return '今天' + TYPES[type].label + '条件一般。';
}

function heroSub(type, bw) {
  return '最佳 ' + fmtWindow(bw.start, bw.end) + '（' + bw.score + ' 分） · '
    + TYPES[type].label + ' · ' + methodFor(type);
}

function renderTimeline() {
  if (!state.best) return;
  const type = state.best.type;
  const arr = state.scores[type].hours;
  const now = new Date();
  let start = arr.findIndex(h => h.time.getTime() + 3600e3 > now.getTime());
  if (start < 0) start = 0;
  const slice = arr.slice(start, start + 12);
  const bw = state.best;

  $('bestWindowTag').textContent = '最佳 ' + fmtWindow(bw.start, bw.end);

  const tl = $('timeline');
  tl.innerHTML = '';

  slice.forEach(h => {
    const src = hourAt(h.time);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'hour' + (h.time >= bw.start && h.time < bw.end ? ' best' : '');
    btn.innerHTML = '<span class="h-time">' + fmtTime(h.time) + '</span>'
      + '<span class="h-icon">' + weatherIcon(src ? src.code : null, src ? src.isDay : 1) + '</span>'
      + '<span class="h-score ' + scoreClass(h.score) + '">' + h.score + '</span>'
      + '<span class="h-temp">' + (src && src.temp != null ? Math.round(src.temp) + '°' : '--') + '</span>';
    btn.addEventListener('click', () => selectHour(h, src, btn));
    tl.appendChild(btn);
  });

  if (!slice.length) {
    tl.innerHTML = '<p class="fineprint">暂无未来数据</p>';
  }
}

function selectHour(h, src, btn) {
  document.querySelectorAll('.hour.active').forEach(el => el.classList.remove('active'));
  btn.classList.add('active');
  if (!src) return;

  $('hourDetail').innerHTML = fmtTime(h.time) + ' · ' + weatherText(src.code)
    + ' ' + (src.temp != null ? Math.round(src.temp) + '°' : '--')
    + ' · ' + windDir(src.dir) + '风 ' + windLevel(src.wind) + ' 级'
    + ' · 气压 ' + (src.pressure != null ? Math.round(src.pressure) : '--') + ' hPa'
    + ' · ' + tidePhaseText(src)
    + ' · <b class="' + scoreClass(h.score) + '">' + h.score + ' 分</b>';
}

function renderTide() {
  if (!state.tide) {
    $('tideState').textContent = '潮汐数据暂缺';
    $('tideChart').innerHTML = '';
    $('tideStats').innerHTML = '<p class="fineprint">海洋接口没返回潮位，本次评分按无潮汐处理。</p>';
    return;
  }

  const t = state.tide;
  const now = new Date();
  const next = t.next;
  const word = t.phase === 'rising' ? '涨潮' : t.phase === 'falling' ? '退潮' : '转流';

  $('tideState').textContent = next
    ? word + ' · 距' + (next.type === 'high' ? '满潮' : '干潮') + ' ' + fmtDur(next.time - now)
    : word;

  $('tideChart').innerHTML = tideChartSVG();
  renderTideStats();
}

function renderTideStats() {
  const t = state.tide;
  if (!t) return;
  const now = new Date();
  const nh = t.ext.find(e => e.type === 'high' && e.time > now);
  const nl = t.ext.find(e => e.type === 'low' && e.time > now);
  const sst = state.current && state.current.sst != null ? state.current.sst.toFixed(1) + '°C' : '--';

  $('tideStats').innerHTML =
    '<div class="tide-stat"><b>' + (nh ? fmtWhen(nh.time) : '--') + '</b><span>下一次满潮</span></div>'
    + '<div class="tide-stat"><b>' + (nl ? fmtWhen(nl.time) : '--') + '</b><span>下一次干潮</span></div>'
    + '<div class="tide-stat"><b>' + (t.range ? t.range.toFixed(1) + ' m' : '--') + '</b><span>今日潮差 · ' + tideSizeLabel(t.range) + '</span></div>'
    + '<div class="tide-stat"><b>' + sst + '</b><span>海温</span></div>'
    + '<p class="fineprint tide-note">潮位为相对平均海面，非当地基准面；看涨退和潮差即可。</p>';
}

function tideChartSVG() {
  const now = new Date();
  const todayKey = isoKey(now).slice(0, 10);
  let pts = state.hours.filter(h => h.tide != null && h.key.slice(0, 10) === todayKey);

  if (pts.length < 12) {
    const from = now.getTime() - 2 * 3600e3;
    const to = now.getTime() + 22 * 3600e3;
    pts = state.hours.filter(h => h.tide != null && h.time.getTime() >= from && h.time.getTime() <= to);
  }
  if (pts.length < 6) return '';

  const W = 340;
  const H = 136;
  const L = 10;
  const R = 10;
  const T = 20;
  const B = 24;
  const iw = W - L - R;
  const ih = H - T - B;

  const min = Math.min.apply(null, pts.map(p => p.tide));
  const max = Math.max.apply(null, pts.map(p => p.tide));
  const span = Math.max(0.2, max - min);

  const x = t => L + (t - pts[0].time.getTime()) / (pts[pts.length - 1].time.getTime() - pts[0].time.getTime()) * iw;
  const y = v => T + (1 - (v - min) / span) * ih;

  const poly = pts.map(p => ({ x: x(p.time.getTime()), y: y(p.tide) }));
  const line = smoothPath(poly);
  const area = line + ' L' + poly[poly.length - 1].x.toFixed(1) + ',' + (H - B)
    + ' L' + poly[0].x.toFixed(1) + ',' + (H - B) + ' Z';

  let grid = '';
  for (let i = 1; i <= 3; i++) {
    const gy = T + ih * i / 4;
    grid += '<line class="grid" x1="' + L + '" y1="' + gy.toFixed(1) + '" x2="' + (W - R) + '" y2="' + gy.toFixed(1) + '"/>';
  }

  let extMarks = '';
  (state.tide ? state.tide.ext : []).forEach(e => {
    const t = e.time.getTime();
    if (t < pts[0].time.getTime() || t > pts[pts.length - 1].time.getTime()) return;
    const ex = x(t);
    const ey = y(e.height);
    const ly = e.type === 'high' ? ey - 7 : ey + 11;
    extMarks += '<circle class="ext-dot" cx="' + ex.toFixed(1) + '" cy="' + ey.toFixed(1) + '" r="2.6"/>'
      + '<text class="ext-label" x="' + clamp(ex, 18, W - 18).toFixed(1) + '" y="' + ly.toFixed(1) + '" text-anchor="middle">'
      + fmtTime(e.time) + '</text>';
  });

  let nowMark = '';
  const nt = now.getTime();
  if (nt >= pts[0].time.getTime() && nt <= pts[pts.length - 1].time.getTime()) {
    const nx = x(nt);
    const nv = interpField(pts, now, 'tide');
    const ny = y(nv);
    nowMark = '<line class="now-line" x1="' + nx.toFixed(1) + '" y1="' + T + '" x2="' + nx.toFixed(1) + '" y2="' + (H - B) + '"/>'
      + '<circle class="now-dot" cx="' + nx.toFixed(1) + '" cy="' + ny.toFixed(1) + '" r="3.4"/>'
      + '<text class="now-label" x="' + clamp(nx, 16, W - 16).toFixed(1) + '" y="' + (T - 7) + '" text-anchor="middle">现在</text>';
  }

  let xLabels = '';
  const day0 = new Date(pts[0].time);
  day0.setHours(0, 0, 0, 0);
  const extTimes = (state.tide ? state.tide.ext : []).map(e => e.time.getTime());
  [0, 8, 16, 23].forEach((hr, i) => {
    const t = new Date(day0);
    t.setHours(hr, 0, 0, 0);
    if (t.getTime() < pts[0].time.getTime() || t.getTime() > pts[pts.length - 1].time.getTime()) return;
    if (extTimes.some(et => Math.abs(et - t.getTime()) < 50 * 60e3)) return;
    const lx = x(t.getTime());
    const anchor = i === 0 ? 'start' : hr === 23 ? 'end' : 'middle';
    xLabels += '<text x="' + lx.toFixed(1) + '" y="' + (H - 4) + '" text-anchor="' + anchor + '">'
      + fmtTime(t) + '</text>';
  });

  return '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="今日潮汐曲线">'
    + '<defs><linearGradient id="tideArea" x1="0" y1="0" x2="0" y2="1">'
    + '<stop offset="0%" stop-color="#3ad6c0" stop-opacity=".28"/>'
    + '<stop offset="100%" stop-color="#3ad6c0" stop-opacity="0"/>'
    + '</linearGradient></defs>'
    + grid
    + '<path class="area" d="' + area + '"/>'
    + '<path class="curve" d="' + line + '"/>'
    + extMarks
    + nowMark
    + xLabels
    + '</svg>';
}

function renderRecommend() {
  if (!state.best) return;
  const type = state.best.type;
  const bw = state.best;
  const nowSc = state.scores[type].now;
  const fish = targetFish(type, bw.start);
  const size = (type === 'sea' || type === 'estuary') ? '大水面' : '小水面';
  const h = hourAt(bw.start) || state.current;
  const gear = gearFor(type, h);

  $('recType').textContent = TYPES[type].label;

  let note = '<strong>' + fmtWindow(bw.start, bw.end) + '</strong> 是未来 12 小时最好的窗口（' + bw.score + ' 分），现在 ' + nowSc + ' 分。';
  note += ' ' + typeNote(type);

  $('recommend').innerHTML =
    '<div class="rec-grid">'
    + '<div class="rec-item"><span>水型</span><b>' + TYPES[type].label + '</b></div>'
    + '<div class="rec-item"><span>水面</span><b>' + size + '</b></div>'
    + '<div class="rec-item"><span>钓法</span><b>' + methodFor(type) + '</b></div>'
    + '<div class="rec-item"><span>目标鱼</span><b>' + fish.join(' · ') + '</b></div>'
    + '</div>'
    + '<div class="rig">'
    + '<div class="rig-row"><span>水层</span><b>' + gear.layer + '</b></div>'
    + '<div class="rig-row"><span>拟饵</span><b>' + gear.lure + '</b></div>'
    + '<div class="rig-row"><span>手法</span><b>' + gear.retrieve + '</b></div>'
    + '<div class="rig-row"><span>饵料</span><b>' + gear.bait + '</b></div>'
    + '<div class="rig-row"><span>线组</span><b>' + gear.rod + '</b></div>'
    + '</div>'
    + '<div class="pack"><span class="pack-title">一根竿 + 这些</span><p>' + gear.pack + '</p></div>'
    + '<p class="rec-note">' + note + '</p>'
    + '<p class="rec-note gear-note">' + gear.guide + '</p>';
}

function renderReasons() {
  if (!state.best || !state.current) return;
  const type = state.best.type;
  const src = state.current;
  const s = scoreHour(src, type);
  const w = WEIGHTS[type];

  const items = Object.keys(s.factors).map(k => ({
    k,
    v: s.factors[k],
    c: (s.factors[k] - 50) * (w[k] || 0),
  }));

  const pos = items.filter(x => x.c > 0).sort((a, b) => b.c - a.c).slice(0, 3);
  const neg = items.filter(x => x.c < 0).sort((a, b) => a.c - b.c).slice(0, 2);
  const html = [];

  if (!pos.length) {
    html.push('<li class="plus"><span class="dot">+</span><span>各项条件均衡，没有特别突出的加分项。</span></li>');
  }
  pos.forEach(x => {
    html.push('<li class="plus"><span class="dot">+</span><span>' + factorText(x.k, src, type) + '</span></li>');
  });
  neg.forEach(x => {
    html.push('<li class="minus"><span class="dot">−</span><span>' + factorText(x.k, src, type) + '</span></li>');
  });
  if (!neg.length) {
    html.push('<li class="minus"><span class="dot">!</span><span>没有明显拖后腿的因子；现场风浪、钓点管理仍需留意。</span></li>');
  }

  $('reasons').innerHTML = html.join('');
}

function renderSpots() {
  if (!state.best) return;
  const src = state.current;
  const list = SPOTS.map(spot => ({ spot, score: scoreSpot(spot, src) }))
    .sort((a, b) => b.score - a.score);

  $('spots').innerHTML = list.map((item, i) => {
    const s = item.spot;
    return '<div class="spot' + (i === 0 ? ' top' : '') + '">'
      + '<div class="spot-head">'
      + '<b>' + s.name + '</b>'
      + '<span class="badge ' + s.type + '">' + TYPES[s.type].short + '</span>'
      + (i === 0 ? '<span class="top-tag">今日首选</span>' : '')
      + '<span class="score ' + scoreClass(item.score) + '">' + item.score + '</span>'
      + '</div>'
      + '<p><b>' + s.fish.join(' · ') + '</b> · ' + s.methods.join(' / ') + '</p>'
      + '<p>' + s.note + '</p>'
      + '</div>';
  }).join('');
}

function renderFactors() {
  if (!state.best) return;
  const type = state.best.type;
  const src = state.current;
  const s = scoreHour(src, type);

  $('factorType').textContent = TYPES[type].short;

  const defs = [
    ['pressure', '气压'],
    ['trend', '变压'],
    ['wind', '风'],
    ['gust', '阵风'],
    ['sky', '天气'],
    ['tide', '潮汐'],
    ['light', '光线'],
    ['temp', (type === 'sea' || type === 'estuary') ? '水温' : '气温'],
    ['season', '季节'],
    ['moon', '月相'],
  ];

  $('factors').innerHTML = defs
    .filter(([k]) => !((type === 'river' || type === 'pond') && k === 'tide'))
    .map(([k, label]) => {
      const v = Math.round(s.factors[k] == null ? 50 : s.factors[k]);
      return '<div class="factor">'
        + '<span class="f-label">' + label + '</span>'
        + '<div class="bar"><i style="width:' + v + '%"></i></div>'
        + '<b class="' + scoreClass(v) + '">' + v + '</b>'
        + '</div>';
    }).join('');

  const c = state.current;
  const sunline = $('sunline');
  if (sunline) {
    sunline.textContent = c && c.sunrise && c.sunset
      ? '日出 ' + fmtTime(c.sunrise) + ' · 日落 ' + fmtTime(c.sunset)
      : '';
  }
}

function renderFooter() {
  const at = state.dataAt ? new Date(state.dataAt) : null;
  $('updatedAt').textContent = at
    ? (state.offline ? '离线缓存 ' : '更新于 ') + fmtTime(at) + ' · 数据 Open-Meteo'
    : '尚未更新';
}

function showError(err) {
  console.error(err);
  $('verdictPill').textContent = '离线';
  $('verdictPill').className = 'pill bad';
  $('verdictTitle').textContent = '数据没拉到';
  $('verdictSub').textContent = '检查网络后点右上角刷新；已缓存的数据仍可看。';
  $('scoreValue').textContent = '--';
  $('updatedAt').textContent = '加载失败 · ' + fmtTime(new Date());
}

/* ---------------- 文案与工具 ---------------- */

function verdictFor(score) {
  if (score >= 78) return { label: '值得去', cls: 'good', short: '不错' };
  if (score >= 64) return { label: '可以一试', cls: 'ok', short: '可以' };
  if (score >= 48) return { label: '一般', cls: 'meh', short: '一般' };
  return { label: '不建议', cls: 'bad', short: '偏差' };
}

function scoreClass(score) {
  if (score >= 78) return 's-good';
  if (score >= 64) return 's-ok';
  if (score >= 48) return 's-meh';
  return 's-bad';
}

function methodFor(type) {
  if (type === 'sea') return '路亚 / 矶钓';
  if (type === 'estuary') return '路亚 / 前打';
  if (type === 'river') return '轻路亚 / 浮漂';
  return '浮漂 / 台钓';
}

function targetFish(type, date) {
  const m = xiamenMonth(date);
  if (type === 'sea' || type === 'estuary') {
    if (m >= 10 || m <= 2) return ['黑鲷', '黄翅', '海鲈'];
    if (m >= 3 && m <= 5) return ['海鲈', '黑鲷'];
    return ['黄翅', '石斑', '海鲈'];
  }
  if (type === 'river') {
    if (m >= 4 && m <= 10) return ['马口', '白条', '罗非'];
    return ['马口', '白条', '鲫鱼'];
  }
  return ['鲫鱼', '鲤鱼', '罗非'];
}

function typeNote(type) {
  if (type === 'sea') return '海边优先找背风、有流、有礁石或桥墩的点；风浪大时不要上礁。';
  if (type === 'estuary') return '河口看涨潮中后期，水色转浑、流起来的时候鱼更靠边。';
  if (type === 'river') return '小河看水色和溶氧，阴天、气压稳的早晚口最好；雨后浑水先别急。';
  return '静水钓背风湾汊，气压稳、有微风的阴天最舒服。';
}

function isDawnDusk(h) {
  if (!h || !h.time || !h.sunrise || !h.sunset) return false;
  const t = h.time.getTime();
  const near = d => d && Math.abs(t - d.getTime()) <= 1.5 * 3600e3;
  return near(h.sunrise) || near(h.sunset);
}

/* 根据水型、潮汐阶段、风、水温，给出“一根竿 + 一套饵 + 水层 + 手法” */
function gearFor(type, h) {
  h = h || state.current || {};
  const sea = type === 'sea' || type === 'estuary';
  const wind = h.wind || 0;
  const temp = sea ? (h.sst != null ? h.sst : h.temp) : h.temp;
  const dawnDusk = isDawnDusk(h);
  const nearExtreme = h.tideHoursToNext != null && h.tideHoursToNext <= 1.5;
  const rising = (h.tideSlope || 0) > 0.02;
  const windy = wind >= 18;
  const cold = temp != null && temp < 17;
  const hot = temp != null && temp > 27;

  if (sea) {
    let layer, lure, retrieve, bait, rod, pack, guide;
    if (dawnDusk && !windy && !cold) {
      layer = '水面 / 中上层';
      lure = '12–18g 水面铅笔 / 浅潜米诺';
      retrieve = '抽 2 下停 1 秒，走之字；炸水不追就换沉水';
      bait = '活虾/沙虾，千又 2 号（想用饵时）';
      rod = 'ML（中软）2.4m 路亚竿 + 2500 纺车，PE 1.0 + 前导 3 号';
      pack = '15g 铅笔 ×2 · 12g 米诺 ×2 · 10g 铅头钩（3/0）×3 · 3 寸软虫 ×5 · 路亚钳 · 别针 · 备用前导 · 抄网 · 救生衣';
      guide = '清晨/傍晚优先水面；太阳升高后换中下层。';
    } else if (nearExtreme) {
      layer = '贴底 / 离底 0.5m';
      lure = '10g 铅头软虫 / 15g 沉水米诺贴底';
      retrieve = '跳底：抬 20cm → 停 2 秒 → 轻抖；转流前慢收';
      bait = '活虾/南极虾，千又 2 号；黑鲷用前打';
      rod = 'ML（中软）2.4m 路亚竿 + 2500 纺车，PE 1.0 + 前导 3 号';
      pack = '10g 铅头钩（3/0）×4 · 3 寸软虫 ×6 · 15g 米诺 ×2 · 路亚钳 · 别针 · 备用前导 · 抄网 · 救生衣';
      guide = '转流前后贴底慢搜，黑鲷/黄翅多在结构边。';
    } else if (windy) {
      layer = '中下层';
      lure = '20–25g 沉水米诺 / 20g 铁板';
      retrieve = '压低竿尖侧抛，慢收 + 长停；别顶风抛';
      bait = '活虾 + 5–10g 铅，千又 2 号';
      rod = 'M 2.7m 路亚竿 + 3000 纺车，PE 1.2 + 前导 4 号';
      pack = '20g 米诺 ×2 · 20g 铁板 ×2 · 10g 铅头钩 ×3 · 软虫 ×5 · 路亚钳 · 别针 · 备用前导 · 抄网 · 救生衣';
      guide = '风大别上礁，找背风湾内；重饵贴底。';
    } else {
      layer = rising ? '中下层 · 离底 1–2m' : '中下层 / 贴底';
      lure = '15–18g 沉水米诺 / 10g 铅头软虫';
      retrieve = '慢收 2 秒 → 抖 1 下 → 停 2 秒（抽停，别一直抽）；软虫跳底后停';
      bait = '活虾/沙虾，千又 2 号（想用饵时）';
      rod = 'ML（中软）2.4m 路亚竿 + 2500 纺车，PE 1.0 + 前导 3 号';
      pack = '15g 米诺 ×2 · 10g 铅头钩（3/0）×3 · 3 寸软虫 ×5 · 20g 铁板 ×1 · 路亚钳 · 别针 · 备用前导 · 抄网 · 救生衣';
      guide = '今天不是炸水窗口，先钓中下层；水面铅笔留到清晨/傍晚。';
    }
    if (cold) {
      layer = '贴底 / 离底 0.3m';
      retrieve = '跳底后停 3 秒，饵小一号';
      guide = '水温偏低，鱼口慢，贴底小饵更稳。';
    }
    if (hot && !dawnDusk) {
      layer = '中下层 / 阴影处';
      guide = '水温偏高，找阴影、流口，避开正午浅滩。';
    }
    return { layer, lure, retrieve, bait, rod, pack, guide };
  }

  if (type === 'river') {
    const layer = cold ? '贴底 / 缓流深一点' : dawnDusk ? '水面 / 浅滩' : '中下层 / 缓流';
    return {
      layer,
      lure: dawnDusk ? '3–5g 亮片 / 小米诺' : '3–5g 亮片 / 2g 铅头小软虫',
      retrieve: dawnDusk ? '匀速慢收，偶尔抖一下；马口追亮片' : '顺流慢收，停一下让饵下沉；别一直快抽',
      bait: '浮漂 0.8–1.5m，袖钩 3–4 号，蚯蚓/红虫',
      rod: 'UL/L 1.8–2.1m + 1000 纺车，PE 0.6 + 前导 1.5 号',
      pack: '3g/5g 亮片各 2 · 1.5g 铅头钩 + 小软虫 · 浮漂 · 袖钩 · 蚯蚓 · 小抄网',
      guide: '小河看水色；雨后浑水先别急，早晚口更好。',
    };
  }

  return {
    layer: cold ? '贴底 / 深一点' : '离底 0.5–1m',
    lure: '今天用浮漂，不折腾路亚',
    retrieve: '调四钓二，轻逗；没口换饵，别死等',
    bait: '蚯蚓 / 腥香商品饵，袖钩 4 号',
    rod: '3.6–4.5m 台钓竿 + 1.0 主线 + 0.6 子线',
    pack: '浮漂 · 袖钩 4/5 号 · 铅皮 · 蚯蚓 · 商品饵 · 抄网',
    guide: '静水钓背风湾汊，气压稳、有微风的阴天最舒服。',
  };
}

function factorText(k, h, type) {
  if (k === 'pressure') {
    const p = h.pressure == null ? null : Math.round(h.pressure);
    return '气压 ' + (p == null ? '--' : p) + ' hPa'
      + (p != null && p >= 1018 && p <= 1028 ? '，在鱼类舒服的高压区' : '，偏离舒适区');
  }
  if (k === 'trend') {
    const d = h.pressureTrend || 0;
    return '3 小时变压 ' + (d > 0 ? '+' : '') + d.toFixed(1) + ' hPa，'
      + (Math.abs(d) <= 0.8 ? '稳定' : d < 0 ? '缓降' : '缓升');
  }
  if (k === 'wind') {
    const v = h.wind == null ? null : Math.round(h.wind);
    return windDir(h.dir) + '风 ' + windLevel(h.wind) + ' 级'
      + (v == null ? '' : '（' + v + ' km/h）')
      + '，' + (v == null ? '' : v < 4 ? '水面太静' : v <= 18 ? '水面有波纹' : '风偏大');
  }
  if (k === 'gust') return '阵风 ' + (h.gust == null ? '--' : Math.round(h.gust)) + ' km/h';
  if (k === 'sky') return weatherText(h.code) + '，云量 ' + (h.cloud == null ? '--' : Math.round(h.cloud)) + '%';
  if (k === 'tide') {
    if (h.tide == null) return '潮汐数据不足';
    const next = h.tideNext;
    const ref = h === state.current ? new Date() : h.time;
    const word = h.tideHoursToNext <= 1
      ? (next && next.type === 'high' ? '接近满潮转流' : '接近干潮转流')
      : (h.tideSlope || 0) > 0.02 ? '涨潮中' : (h.tideSlope || 0) < -0.02 ? '退潮中' : '平潮';
    const extra = next ? '，距' + (next.type === 'high' ? '满潮' : '干潮') + ' ' + fmtDur(next.time - ref) : '';
    return word + extra;
  }
  if (k === 'light') return '日出 ' + fmtTime(h.sunrise) + ' / 日落 ' + fmtTime(h.sunset);
  if (k === 'temp') {
    const v = (type === 'sea' || type === 'estuary') ? (h.sst != null ? h.sst : h.temp) : h.temp;
    return ((type === 'sea' || type === 'estuary') ? '水温 ' : '气温 ') + (v == null ? '--' : Math.round(v)) + '°C';
  }
  if (k === 'season') return xiamenMonth(h.time) + ' 月';
  if (k === 'moon') return moonName(h.time) + '，照明 ' + moonIllum(h.time) + '%';
  return '';
}

function tidePhaseText(h) {
  if (h.tide == null) return '潮汐 --';
  const next = h.tideNext;
  const hrs = h.tideHoursToNext == null ? 99 : h.tideHoursToNext;
  const word = hrs <= 1 ? '转流' : (h.tideSlope || 0) > 0.02 ? '涨潮' : (h.tideSlope || 0) < -0.02 ? '退潮' : '平潮';
  if (next && hrs <= 6) {
    return word + ' · 距' + (next.type === 'high' ? '满潮' : '干潮') + ' ' + fmtDur(next.time - h.time);
  }
  return word;
}

function tideSizeLabel(range) {
  if (!range) return '--';
  if (range >= 4.5) return '偏大';
  if (range >= 3.2) return '适中';
  return '偏小';
}

function weatherText(code) {
  if (code == null) return '--';
  if (code === 0) return '晴';
  if (code <= 2) return '多云';
  if (code === 3) return '阴';
  if (code === 45 || code === 48) return '雾';
  if (code >= 51 && code <= 57) return '毛毛雨';
  if (code >= 61 && code <= 67) return '雨';
  if (code >= 71 && code <= 77) return '雪';
  if (code >= 80 && code <= 82) return '阵雨';
  if (code >= 85 && code <= 86) return '阵雪';
  if (code >= 95) return '雷暴';
  return '阴晴不定';
}

function windDir(deg) {
  if (deg == null) return '--';
  const dirs = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
  return dirs[Math.round(deg / 45) % 8];
}

function windLevel(v) {
  if (v == null) return '--';
  if (v < 1) return 0;
  if (v < 6) return 1;
  if (v < 12) return 2;
  if (v < 20) return 3;
  if (v < 29) return 4;
  if (v < 39) return 5;
  if (v < 50) return 6;
  return 7;
}

function trendArrow(d) {
  if (d == null) return '';
  if (d > 0.8) return '↑';
  if (d < -0.8) return '↓';
  return '→';
}

/* ---------------- 时间与数学 ---------------- */

const timeFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

const keyFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function fmtTime(d) {
  return d ? timeFmt.format(d) : '--';
}

function fmtWindow(start, end) {
  const now = new Date();
  const prefix = isoKey(start).slice(0, 10) === isoKey(now).slice(0, 10) ? '' : '明 ';
  return prefix + fmtTime(start) + '–' + fmtTime(end);
}

function fmtWhen(d) {
  const now = new Date();
  const prefix = isoKey(d).slice(0, 10) === isoKey(now).slice(0, 10) ? '' : '明 ';
  return prefix + fmtTime(d);
}

function fmtDur(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return h > 0 ? h + 'h' + String(mm).padStart(2, '0') + 'm' : mm + 'm';
}

function fmtDateLine(d) {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: TZ, month: 'numeric', day: 'numeric', weekday: 'short',
  }).formatToParts(d);
  const get = t => {
    const p = parts.find(x => x.type === t);
    return p ? p.value : '';
  };
  return get('month') + '月' + get('day') + '日 ' + get('weekday');
}

function isoKey(d) {
  const parts = keyFmt.formatToParts(d);
  const get = t => {
    const p = parts.find(x => x.type === t);
    return p ? p.value : '00';
  };
  return get('year') + '-' + get('month') + '-' + get('day') + 'T' + get('hour') + ':' + get('minute');
}

function xiamenMonth(d) {
  return parseInt(isoKey(d).slice(5, 7), 10);
}

function xiamenHour(d) {
  const k = isoKey(d);
  return parseInt(k.slice(11, 13), 10) + parseInt(k.slice(14, 16), 10) / 60;
}

function parseLocal(s) {
  if (!s) return null;
  if (s.length === 16) return new Date(s + ':00+08:00');
  return new Date(s + '+08:00');
}

function sunFor(d) {
  return state.sunMap.get(isoKey(d).slice(0, 10)) || null;
}

function hourAt(t) {
  if (!t) return null;
  const exact = state.hours.find(h => h.time.getTime() === t.getTime());
  if (exact) return exact;
  return state.hours.find(h => Math.abs(h.time.getTime() - t.getTime()) < 30 * 60e3) || null;
}

function interpField(arr, t, field) {
  if (!arr || !arr.length) return null;
  const tt = t.getTime();
  if (tt <= arr[0].time.getTime()) return arr[0][field];
  if (tt >= arr[arr.length - 1].time.getTime()) return arr[arr.length - 1][field];

  for (let i = 1; i < arr.length; i++) {
    if (arr[i].time.getTime() >= tt) {
      const a = arr[i - 1];
      const b = arr[i];
      const av = a[field];
      const bv = b[field];
      if (av == null || bv == null) return av == null ? bv : av;
      const r = (tt - a.time.getTime()) / (b.time.getTime() - a.time.getTime());
      return av + (bv - av) * r;
    }
  }
  return arr[arr.length - 1][field];
}

function smoothPath(p) {
  if (!p.length) return '';
  let d = 'M' + p[0].x.toFixed(1) + ',' + p[0].y.toFixed(1);
  for (let i = 0; i < p.length - 1; i++) {
    const p0 = p[i - 1] || p[i];
    const p1 = p[i];
    const p2 = p[i + 1];
    const p3 = p[i + 2] || p2;
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    d += ' C' + c1x.toFixed(1) + ',' + c1y.toFixed(1)
      + ' ' + c2x.toFixed(1) + ',' + c2y.toFixed(1)
      + ' ' + p2.x.toFixed(1) + ',' + p2.y.toFixed(1);
  }
  return d;
}

function moonAge(d) {
  const synodic = 29.530588853;
  const epoch = Date.UTC(2000, 0, 6, 18, 14);
  const days = (d.getTime() - epoch) / 86400000;
  const age = ((days % synodic) + synodic) % synodic;
  return age / synodic;
}

function moonIllum(d) {
  return Math.round((1 - Math.cos(2 * Math.PI * moonAge(d))) / 2 * 100);
}

function moonName(d) {
  const age = moonAge(d);
  if (age < 0.03 || age > 0.97) return '新月';
  if (age < 0.22) return '娥眉月';
  if (age < 0.28) return '上弦月';
  if (age < 0.47) return '盈凸月';
  if (age < 0.53) return '满月';
  if (age < 0.72) return '亏凸月';
  if (age < 0.78) return '下弦月';
  return '残月';
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function num(v) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

/* ---------------- 天气图标 ---------------- */

const ICON_SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6"/></svg>';
const ICON_MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5a8.5 8.5 0 1 0 10.7 10.7Z"/></svg>';
const ICON_CLOUD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7.2 18.2h9.3a3.7 3.7 0 0 0 .2-7.4 5.2 5.2 0 0 0-10-1.6 4 4 0 0 0 .5 9Z"/></svg>';
const ICON_SUN_CLOUD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="8.4" cy="8.2" r="2.7"/><path d="M8.4 2.8v1.4M8.4 12.2v1.4M2.8 8.2h1.4M12.6 8.2h1.4M4.5 4.3l1 1M11.3 11.1l1 1"/><path d="M10 19h8.2a3.2 3.2 0 0 0 .2-6.4 4.6 4.6 0 0 0-8.7-1.4A3.5 3.5 0 0 0 10 19Z"/></svg>';
const ICON_MOON_CLOUD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13.8 3.6a6.2 6.2 0 0 1-4.8 9.3 6.2 6.2 0 1 0 7.6-7.6 6.2 6.2 0 0 1-2.8-1.7Z"/><path d="M10 19h8.2a3.2 3.2 0 0 0 .2-6.4 4.6 4.6 0 0 0-8.7-1.4A3.5 3.5 0 0 0 10 19Z"/></svg>';
const ICON_RAIN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7.2 15.2h9.3a3.7 3.7 0 0 0 .2-7.4 5.2 5.2 0 0 0-10-1.6 4 4 0 0 0 .5 9Z"/><path d="M8.5 18.2l-.8 2M12 18.2l-.8 2M15.5 18.2l-.8 2"/></svg>';
const ICON_STORM = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7.2 14.2h9.3a3.7 3.7 0 0 0 .2-7.4 5.2 5.2 0 0 0-10-1.6 4 4 0 0 0 .5 9Z"/><path d="M13 15.5l-2.2 3.6h2.4l-1.2 3"/></svg>';
const ICON_FOG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 9.5h16M3 13h18M5 16.5h14"/></svg>';
const ICON_SNOW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M7.2 14.2h9.3a3.7 3.7 0 0 0 .2-7.4 5.2 5.2 0 0 0-10-1.6 4 4 0 0 0 .5 9Z"/><path d="M8.5 18.2v.1M12 19.2v.1M15.5 18.2v.1"/></svg>';

function weatherIcon(code, isDay) {
  if (code == null) return ICON_CLOUD;
  if (code <= 1) return isDay ? ICON_SUN : ICON_MOON;
  if (code === 2) return isDay ? ICON_SUN_CLOUD : ICON_MOON_CLOUD;
  if (code === 3) return ICON_CLOUD;
  if (code === 45 || code === 48) return ICON_FOG;
  if (code >= 51 && code <= 67) return ICON_RAIN;
  if (code >= 71 && code <= 77) return ICON_SNOW;
  if (code >= 80 && code <= 82) return ICON_RAIN;
  if (code >= 85 && code <= 86) return ICON_SNOW;
  if (code >= 95) return ICON_STORM;
  return ICON_CLOUD;
}

/* ---------------- UI 小工具 ---------------- */

function setLoading(on) {
  const btn = $('refreshBtn');
  if (btn) btn.classList.toggle('spinning', !!on);
}

function toast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1900);
}

function scoreSpot(spot, h) {
  if (!h) return 0;
  const base = scoreHour(h, spot.type);
  let score = base.score + spotBias(spot, h);

  if ((spot.type === 'sea' || spot.type === 'estuary') && (h.wind || 0) > 22) {
    score -= Math.round((h.wind - 22) * (spot.exposure == null ? 1 : spot.exposure) * 0.7);
  }
  if (spot.type === 'river' && (h.precip || 0) > 3) score -= 6;

  return clamp(score, 0, 100);
}

function spotBias(spot, h) {
  const hrs = h.tideHoursToNext == null ? 99 : h.tideHoursToNext;
  const slack = hrs <= 1.5;
  const rising = (h.tideSlope || 0) > 0.02;
  const spring = state.tide && state.tide.range >= 4.2;
  const hr = xiamenHour(h.time);
  const month = xiamenMonth(h.time);
  let b = 0;

  if (spot.id === 'xinglin') {
    if (rising) b += 3;
    if (spring) b += 1;
  } else if (spot.id === 'jimei') {
    if (rising) b += 2;
    if ((h.wind || 0) > 18) b -= 2;
  } else if (spot.id === 'maluan') {
    if ((h.wind || 0) < 12) b += 2;
    if (month >= 10 || month <= 2) b += 1;
  } else if (spot.id === 'songyu') {
    if (slack) b += 2;
    if ((h.wave || 0) > 0.4) b -= 3;
    if ((h.wind || 0) > 18) b -= 3;
  } else if (spot.id === 'houxi') {
    if (hr < 9 || hr >= 16) b += 3;
    if ((h.precip || 0) > 2) b -= 3;
    if ((h.cloud || 0) >= 50) b += 1;
  } else if (spot.id === 'bantou') {
    if ((h.temp || 0) < 18) b += 2;
    if ((h.wind || 0) > 15) b -= 2;
  }

  return b;
}

/* ---------------- 缓存与 SW ---------------- */

function saveCache(payload) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(payload));
  } catch (err) {
    /* 隐私模式或容量满，忽略 */
  }
}

function loadCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || !obj.weather || !obj.weather.hourly) return null;
    if (!obj.at || Date.now() - obj.at > 3 * 24 * 3600e3) return null;
    return obj;
  } catch (err) {
    return null;
  }
}

function registerSW() {
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('./sw.js').catch(err => console.warn('SW', err));
  }
}

/* ---------------- 启动 ---------------- */

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
