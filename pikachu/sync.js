/* ============================================================================
   pikachu/sync.js — 피카츄 아침 모험 · 기기 간 실시간 공유 저장소 (Supabase)
   ----------------------------------------------------------------------------
   · 앱은 지금처럼 localStorage(pika_*)에 저장하고, 이 파일이 그 변경을
     Supabase kids_board_state 테이블에 "필드 하나 = 행 하나"로 나눠 올립니다.
       - 별·미션·설정 등 : id = pikachu:pika_k0_stars, pikachu:pika_k0_m0 ...
       - 카드            : id = pikachu:cards:0:pika (포켓몬 한 종 = 한 행)
     그래서 예하 패드가 예하 데이터를 쓸 때 유하 패드의 카드가 덮어써지지 않고,
     같은 아이의 카드도 종류별로 따로 저장돼 서로 사라지지 않습니다.
   · 처음 연결할 때 이 기기에만 있던 별·카드도 서버로 올려 보존합니다.
     (서버에 이미 있는 종류는 더 많은 쪽을 남깁니다 — 오늘 뽑은 카드 보존)
   · 받는 쪽: @supabase/supabase-js 실시간 구독(있으면 즉시) + 2.5초 폴링 +
     탭 복귀/포커스/온라인 시 즉시 확인.
   · 값마다 ts(수정 시각)를 함께 저장해, 더 최근에 바뀐 쪽이 이깁니다.
   · CDN·네트워크·테이블·권한 중 무엇이 없어도 앱은 이 기기 저장으로 그대로
     동작합니다(모든 호출 try/catch).
   ========================================================================== */
(function () {
  "use strict";

  var SB_URL = "https://dpdccnkscoqxknmqiklp.supabase.co";
  var SB_KEY = "sb_publishable_iqNuhr1MIJlaPyxnB23yzQ_4jB1fQIB";
  var TABLE = "kids_board_state";
  var PREFIX = "pikachu:";
  var TS_KEY = "pika_sync_ts";        // 키별 마지막 수정 시각 (기기 안에만 보관)

  var POLL_MS = 2500;   // 실시간 구독이 없어도 2.5초 안에 맞춰집니다
  var PUSH_MS = 150;    // 연속 변경은 묶어서 한 번에 올리기
  var RETRY_MS = 20000; // 서버가 안 될 때 다시 시도 간격

  /* 공유하는 localStorage 키 (기기별 설정인 pika_active_kid·pika_bgm_on 제외) */
  var KEY_RE = /^(pika_k[01]_(stars|settings|date|awarded|awarded_bonus|m[0-6])|pika_(battle_daily|battle_wins|news_heard_date))$/;
  var CARDS_RE = /^pika_k([01])_cards$/;
  function tracked(k) { return KEY_RE.test(k) || CARDS_RE.test(k); }

  var tsMap = {};        // 내부키 -> 이 기기가 아는 최신 ts
  var seen = {};         // 내부키 -> 서버에 행이 있음
  var dirty = {};        // 올려야 할 내부키
  var inFlight = {};     // 올리는 중인 내부키
  var cardSnap = {};     // 아이 -> 마지막으로 본 카드 객체 (변경 종류만 골라내기)
  var applying = false;
  var connected = false;
  var rtOk = false;
  var mode = "connecting";
  var pullBusy = false;
  var pushBusy = false;
  var pushAgain = false;
  var pushTimer = null;
  var retryTimer = null;
  var pollTimer = null;
  var seeded = false;
  var badge = null;
  var onApply = null;
  var renderTimer = null;
  var info = { pulls: 0, applies: 0, pushes: 0, errors: 0, mode: "connecting", lastSync: 0 };

  /* ------------------------------------------------------------------ 도구 */
  function now() { return Date.now(); }
  function iso() { try { return new Date().toISOString(); } catch (e) { return null; } }

  function rawGet(k) {
    try { return localStorage.getItem(k); } catch (e) { return null; }
  }
  function rawSet(k, v) {
    applying = true;
    try { localStorage.setItem(k, v); } finally { applying = false; }
  }
  function rawRemove(k) {
    applying = true;
    try { localStorage.removeItem(k); } finally { applying = false; }
  }

  function canon(v) {
    if (v === null || v === undefined) return "null";
    if (typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) {
      var a = [];
      for (var i = 0; i < v.length; i++) a.push(canon(v[i]));
      return "[" + a.join(",") + "]";
    }
    var keys = Object.keys(v).sort();
    var parts = [];
    for (var j = 0; j < keys.length; j++) {
      if (v[keys[j]] === undefined) continue;
      parts.push(JSON.stringify(keys[j]) + ":" + canon(v[keys[j]]));
    }
    return "{" + parts.join(",") + "}";
  }
  function sameValue(stored, val) {
    if (stored === null || stored === undefined) return false;
    if (typeof val === "string") return stored === val;
    try { return canon(JSON.parse(stored)) === canon(val); } catch (e) { return false; }
  }
  function enc(raw) {
    if (raw === null || raw === undefined) return null;
    try {
      var p = JSON.parse(raw);
      if (p && typeof p === "object") return p;
    } catch (e) {}
    return raw;
  }
  function dec(v) {
    if (v === null || v === undefined) return null;
    return typeof v === "string" ? v : JSON.stringify(v);
  }
  function loadJson(key) {
    try { return JSON.parse(localStorage.getItem(key) || "{}") || {}; } catch (e) { return {}; }
  }
  function saveTs() {
    try { localStorage.setItem(TS_KEY, JSON.stringify(tsMap)); } catch (e) {}
  }

  /* --------------------------------------------------------------- 카드 맵 */
  function readCards(kid) {
    try { return JSON.parse(rawGet("pika_k" + kid + "_cards") || "{}") || {}; } catch (e) { return {}; }
  }
  function snapCards(kid) {
    cardSnap[kid] = readCards(kid);
    return cardSnap[kid];
  }
  /* 카드 객체가 바뀌면 종류별로 무엇이 달라졌는지 찾아 그 종류만 올린다 */
  function diffCards(kid) {
    var prev = cardSnap[kid];
    if (!prev) { snapCards(kid); return; }
    var cur = readCards(kid);
    var species = {};
    Object.keys(prev).forEach(function (id) { species[id] = 1; });
    Object.keys(cur).forEach(function (id) { species[id] = 1; });
    Object.keys(species).forEach(function (id) {
      var a = Number(prev[id] || 0);
      var b = Number(cur[id] || 0);
      if (a !== b) markDirty("cards:" + kid + ":" + id);
    });
    cardSnap[kid] = cur;
  }
  function writeCard(kid, species, count) {
    var cur = readCards(kid);
    if (count > 0) cur[species] = count; else delete cur[species];
    cardSnap[kid] = cur;               // 되쓰기 때문에 hook이 다시 올리지 않도록 먼저 갱신
    rawSet("pika_k" + kid + "_cards", JSON.stringify(cur));
  }

  /* 내부키 <-> 행 id, 값 읽기/쓰기 */
  function rowId(ik) {
    if (ik.indexOf("cards:") === 0) {
      var p = ik.split(":");            // cards:0:pika
      return PREFIX + "cards:" + p[1] + ":" + p[2];
    }
    return PREFIX + ik;
  }
  function fromRowId(id) {
    var rest = String(id).slice(PREFIX.length);
    if (rest.indexOf("cards:") === 0) return rest;
    if (tracked(rest)) return rest;
    return null;
  }
  function readInternal(ik) {
    if (ik.indexOf("cards:") === 0) {
      var p = ik.split(":");
      var c = readCards(p[1]);
      return (Number(c[p[2]] || 0) > 0) ? Number(c[p[2]]) : null;
    }
    return enc(rawGet(ik));
  }
  function writeInternal(ik, val) {
    if (ik.indexOf("cards:") === 0) {
      var p = ik.split(":");
      writeCard(p[1], p[2], Number(val) || 0);
      return;
    }
    var s = dec(val);
    if (s === null) rawRemove(ik);
    else rawSet(ik, s);
  }

  /* ------------------------------------------------------------------ 서버 */
  function api(path, opt) {
    opt = opt || {};
    /* 키는 쿼리로 보냅니다 — 브라우저에서 apikey 헤더가 빠져 401이 나는 환경이 있습니다 */
    var url = SB_URL + "/rest/v1/" + TABLE + path + (path.indexOf("?") === -1 ? "?" : "&") + "apikey=" + encodeURIComponent(SB_KEY);
    info.lastUrl = url.replace(encodeURIComponent(SB_KEY), "KEY").replace(SB_KEY, "KEY");
    var headers = {};
    if (opt.body) headers["Content-Type"] = "application/json";
    if (opt.prefer) headers["Prefer"] = opt.prefer;
    return fetch(url, {
      method: opt.method || "GET",
      headers: headers,
      body: opt.body,
      cache: "no-store",
      credentials: "omit",
      mode: "cors"
    });
  }

  function paint() {
    info.mode = mode;
    if (!badge) return;
    var label = "🟡 연결 중";
    if (mode === "live") label = "🟢 실시간 공유";
    else if (mode === "poll") label = "🟢 공유 중";
    else if (mode === "local") label = "⚪ 이 기기 저장";
    if (badge.textContent !== label) badge.textContent = label;
    var cls = "pill-btn sync-pill " + mode;
    if (badge.className !== cls) badge.className = cls;
    badge.title = mode === "live"
      ? "다른 기기와 실시간으로 맞추고 있어요"
      : mode === "poll"
        ? "2.5초마다 다른 기기 기록을 확인해요"
        : mode === "local"
          ? "지금은 인터넷 연결이 안 되어 이 기기에만 저장돼요"
          : "다른 기기와 맞추는 중이에요";
  }
  function setMode(m) { if (mode !== m) { mode = m; paint(); } }

  function markDirty(ik) {
    var t = now();
    var prev = tsMap[ik] || 0;
    if (t <= prev) t = prev + 1;   // 시계가 같거나 거꾸로여도 항상 더 최신이 되게
    tsMap[ik] = t;
    dirty[ik] = true;
    saveTs();
    schedulePush(PUSH_MS);
  }

  function schedulePush(delay) {
    if (pushTimer) return;
    pushTimer = setTimeout(function () { pushTimer = null; pushDirty(); }, delay || PUSH_MS);
  }
  function hasDirty() {
    for (var k in dirty) { if (dirty[k]) return true; }
    return false;
  }

  function pushDirty() {
    if (!connected) { if (hasDirty()) schedulePush(1500); return; }
    if (pushBusy) { pushAgain = true; return; }
    var keys = Object.keys(dirty).filter(function (k) { return dirty[k]; });
    if (!keys.length) return;
    var rows = [];
    keys.forEach(function (ik) {
      dirty[ik] = false;
      inFlight[ik] = true;
      rows.push({ id: rowId(ik), data: { v: readInternal(ik), ts: tsMap[ik] || now() }, updated_at: iso() });
    });
    pushBusy = true;
    api("?on_conflict=id", {
      method: "POST",
      body: JSON.stringify(rows),
      prefer: "resolution=merge-duplicates,return=minimal"
    }).then(function (r) {
      if (r.ok) {
        keys.forEach(function (ik) { inFlight[ik] = false; });
        info.pushes += keys.length;
        info.lastSync = now();
        return;
      }
      keys.forEach(function (ik) { inFlight[ik] = false; dirty[ik] = true; });
      info.errors++;
      if (r.status === 401 || r.status === 403 || r.status === 404) fail();
    }).catch(function (err) {
      keys.forEach(function (ik) { inFlight[ik] = false; dirty[ik] = true; });
      info.errors++;
      info.lastError = "push " + ((err && err.message) || String(err));
      fail();
    }).then(function () {
      pushBusy = false;
      if (pushAgain) { pushAgain = false; }
      if (hasDirty()) schedulePush(500);
    });
  }

  function fail() {
    connected = false;
    setMode("local");
    if (retryTimer) return;
    retryTimer = setTimeout(function () { retryTimer = null; pull("retry"); }, RETRY_MS);
  }
  function ok() {
    connected = true;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    setMode(rtOk ? "live" : "poll");
  }

  var applyChanged = false;
  function applyRow(row) {
    if (!row || !row.id) return;
    var ik = fromRowId(row.id);
    if (!ik) return;
    var d = row.data || {};
    var ts = Number(d.ts) || 0;
    var localTs = tsMap[ik] || 0;
    seen[ik] = true;
    if (inFlight[ik]) return;                 // 내 최신 변경이 올라가는 중
    if (ts <= localTs) {
      /* 서버 값이 내 것보다 오래됐다 → 내 값을 다시 올려 맞춘다 */
      if (ts > 1 && ts < localTs && readInternal(ik) !== null) dirty[ik] = true;
      return;
    }
    var val = d.v;
    /* 처음 연결: 이 기기에만 있던 별/카드가 더 많으면 그쪽을 살린다 */
    if (!localTs) {
      var mine = readInternal(ik);
      if (ik === "pika_k0_stars" || ik === "pika_k1_stars") {
        if ((Number(mine) || 0) > (Number(val) || 0)) { markDirty(ik); return; }
      } else if (ik.indexOf("cards:") === 0) {
        if ((Number(mine) || 0) > (Number(val) || 0)) { markDirty(ik); return; }
      }
    }
    if (val === null || val === undefined) {
      if (readInternal(ik) !== null) {
        writeInternal(ik, null);
        applyChanged = true;
        info.applies++;
      }
    } else if (!sameValue(rawGet(ik), val) || ik.indexOf("cards:") === 0) {
      var before = ik.indexOf("cards:") === 0 ? readInternal(ik) : null;
      writeInternal(ik, val);
      var after = ik.indexOf("cards:") === 0 ? readInternal(ik) : null;
      if (ik.indexOf("cards:") !== 0 || Number(before || 0) !== Number(after || 0)) {
        applyChanged = true;
        info.applies++;
      }
    }
    tsMap[ik] = ts;
    saveTs();
  }

  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(function () {
      renderTimer = null;
      if (!applyChanged) return;
      applyChanged = false;
      if (!onApply) return;
      try { onApply(); } catch (e) { try { console.warn("[pika-sync] render", e); } catch (_) {} }
    }, 250);
  }

  function pull(src) {
    if (pullBusy) return;
    pullBusy = true;
    api("?select=id,data&id=like." + PREFIX + "*", {})
      .then(function (r) {
        info.http = r.status;
        info.lastRespUrl = r.url;
        info.redirected = r.redirected;
        info.type = r.type;
        if (r.status === 401 || r.status === 403 || r.status === 404) {
          return r.text().then(function (t) {
            info.lastBody = String(t).slice(0, 200);
            var e = new Error("http " + r.status);
            e.fatal = true;
            throw e;
          });
        }
        if (!r.ok) {
          return r.text().then(function (t) {
            info.lastBody = String(t).slice(0, 200);
            throw new Error("http " + r.status);
          });
        }
        return r.json();
      })
      .then(function (rows) {
        ok();
        info.pulls++;
        info.lastSync = now();
        if (!Array.isArray(rows)) rows = [];
        rows.forEach(applyRow);
        if (!seeded) {
          seeded = true;
          seed();
        }
        scheduleRender();
        if (hasDirty()) schedulePush(200);
      })
      .catch(function (err) {
        info.errors++;
        info.lastError = (err && (err.name || "Error")) + ": " + ((err && err.message) || String(err)) + " @" + (err && err.status);
        if (!connected) fail();
      })
      .then(function () { pullBusy = false; });
  }

  /* 이 기기에만 있는 기록을 서버로 올려 보존 (서버에 없는 키만) */
  function seed() {
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k) continue;
        if (CARDS_RE.test(k)) {
          var kid = k.match(CARDS_RE)[1];
          var cards = readCards(kid);
          snapCards(kid);
          Object.keys(cards).forEach(function (id) {
            var ik = "cards:" + kid + ":" + id;
            if (seen[ik] || tsMap[ik]) return;
            if (Number(cards[id] || 0) > 0) markDirty(ik);
          });
          continue;
        }
        if (!KEY_RE.test(k)) continue;
        if (seen[k] || tsMap[k]) continue;
        markDirty(k);
      }
    } catch (e) {}
  }

  /* ------------------------------------------------------------ 실시간 구독 */
  var rtTries = 0;
  function initRealtimeWithRetry() {
    if (!(window.supabase && typeof window.supabase.createClient === "function")) {
      if (rtTries++ < 20) setTimeout(initRealtimeWithRetry, 600);
      return;
    }
    try {
      var sb = window.supabase.createClient(SB_URL, SB_KEY, {
        auth: { persistSession: false, autoRefreshToken: false }
      });
      sb.channel("pikachu_sync_" + Math.random().toString(36).slice(2, 8))
        .on("postgres_changes", { event: "*", schema: "public", table: TABLE }, function (payload) {
          var row = payload && payload.new;
          if (!row || !row.id || String(row.id).indexOf(PREFIX) !== 0) return;
          rtOk = true;
          if (connected) setMode("live");
          applyRow(row);
          scheduleRender();
          if (hasDirty()) schedulePush(120);
        })
        .subscribe(function (status) {
          if (status === "SUBSCRIBED") {
            rtOk = true;
            if (connected) setMode("live");
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            rtOk = false;
            if (connected) setMode("poll");
          }
        });
    } catch (e) {
      rtOk = false;
      try { console.warn("[pika-sync] realtime", e); } catch (_) {}
    }
  }

  /* ------------------------------------------------------------------ 시작 */
  function hookStorage() {
    try {
      var LS = window.localStorage;
      var set = LS.setItem;
      var rem = LS.removeItem;
      LS.setItem = function (k, v) {
        set.call(LS, k, v);
        if (!applying) onLocalWrite(String(k));
      };
      LS.removeItem = function (k) {
        rem.call(LS, k);
        if (!applying) onLocalWrite(String(k));
      };
      if (LS.setItem !== set) return true;
    } catch (e) {}
    try {
      var proto = window.Storage && window.Storage.prototype;
      if (!proto) return false;
      var ps = proto.setItem;
      var pr = proto.removeItem;
      proto.setItem = function (k, v) {
        ps.call(this, k, v);
        if (this === window.localStorage && !applying) onLocalWrite(String(k));
      };
      proto.removeItem = function (k) {
        pr.call(this, k);
        if (this === window.localStorage && !applying) onLocalWrite(String(k));
      };
      return proto.setItem !== ps;
    } catch (e) { return false; }
  }
  function onLocalWrite(k) {
    if (CARDS_RE.test(k)) {
      var kid = k.match(CARDS_RE)[1];
      diffCards(kid);
      return;
    }
    if (KEY_RE.test(k)) markDirty(k);
  }

  function start(opts) {
    opts = opts || {};
    onApply = opts.onApply || null;
    badge = opts.badge ? (typeof opts.badge === "string" ? document.getElementById(opts.badge) : opts.badge) : null;
    tsMap = loadJson(TS_KEY);
    snapCards(0);
    snapCards(1);
    paint();
    if (badge) {
      badge.addEventListener("click", function () {
        pull("tap");
        if (typeof opts.onTap === "function") { try { opts.onTap(mode); } catch (e) {} }
      });
    }
    hookStorage();
    pull("init");
    setTimeout(initRealtimeWithRetry, 80);
    pollTimer = setInterval(function () {
      try {
        if (document.visibilityState && document.visibilityState !== "visible") return;
      } catch (e) {}
      pull("poll");
    }, POLL_MS);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") { pull("focus"); if (hasDirty()) schedulePush(80); }
    });
    window.addEventListener("focus", function () { pull("focus"); });
    window.addEventListener("online", function () { pull("online"); if (hasDirty()) schedulePush(80); });
    window.addEventListener("pagehide", function () { if (hasDirty()) pushDirty(); });
  }

  window.PikaSync = {
    start: start,
    refresh: function () { pull("manual"); },
    mode: function () { return mode; },
    isConnected: function () { return connected; },
    info: function () { return info; },
    /* 전체 초기화 뒤에는 이 기기의 수정시각 기록도 지웁니다 */
    resetLocalMeta: function () {
      tsMap = {};
      seen = {};
      for (var k in dirty) delete dirty[k];
      saveTs();
      snapCards(0);
      snapCards(1);
    }
  };
})();
