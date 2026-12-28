/* ============================================================================
   livesync.js — 피클 미니앱·태블릿 웹 공용 저장소 동기화 (Supabase kids_board_state)
   ----------------------------------------------------------------------------
   같은 파일을 두 곳에서 씁니다.
     · 태블릿 웹(GitHub Pages): transport='supabase' — Supabase REST 를 직접 부름
     · 피클 미니앱            : transport='api'      — 미니앱 백엔드 api/sb/* 를 거침
       (피클 앱 안의 미니앱 화면은 바깥 인터넷이 막혀 있어 백엔드가 대신 조회)

   저장 방식은 기존 pikachu/sync.js·avengers-speaking/sync.js 와 같습니다.
     · 행 하나 = localStorage 키 하나.  id = PREFIX + 키
     · data = { v: 값, ts: 수정시각(ms) } — 더 최근에 바뀐 쪽이 이깁니다.
     · 값이 지워지면 v:null 행을 올려 다른 기기에서도 지워지게 합니다.

   설정은 페이지에서 window.LIVESYNC_CFG 로 넘깁니다.
     prefix      행 id 앞머리 (예: 'hanja6:', 'pikachu:', 'avengers_yeha:')
     track(key)  이 localStorage 키를 동기화할지 (true/false)
     transport   'supabase' | 'api'
     cards       [{key:'pika_k0_cards', kid:'0'}] — 키 하나가 여러 행으로 나뉘는 카드
     readOnly    true 면 받기만 함 (엄마 확인 화면)
     seed        true(기본) 면 처음 연결할 때 서버에 없는 이 기기 기록을 올려 살림
                 false 면 이미 있는 이 기기 값을 올리지 않음(미니앱이 낡은 값으로
                 태블릿 기록을 덮어쓰지 않게)
     onApply/onStatus/onTap  화면 다시 그리기 · 연결 상태 표시

   · 기기마다 아는 ts 는 sessionStorage 에만 둡니다. 새로 열면 ts 를 모르므로
     서버 값을 그대로 받아들이고, 이 화면에서 새로 바꾼 것만 위로 올립니다.
     그래서 오래된 이 기기 값이 최신 기록을 덮어쓰는 일이 없습니다.
   ========================================================================== */
(function () {
  "use strict";

  var CFG = window.LIVESYNC_CFG || {};
  var SB_URL = CFG.sbUrl || "https://dpdccnkscoqxknmqiklp.supabase.co";
  var SB_KEY = CFG.sbKey || "sb_publishable_iqNuhr1MIJlaPyxnB23yzQ_4jB1fQIB";
  var TABLE = CFG.table || "kids_board_state";
  var PREFIX = CFG.prefix || "";
  var TRANSPORT = CFG.transport === "api" ? "api" : "supabase";
  var READ_ONLY = !!CFG.readOnly;
  var SEED = CFG.seed !== false;
  var POLL_MS = CFG.pollMs || 3000;
  var PUSH_MS = 150;
  var RETRY_MS = 20000;
  var CHUNK = 120;
  var TS_KEY = CFG.tsKey || ("livesync_ts_" + String(PREFIX).replace(/[^a-zA-Z0-9]+/g, "_"));
  var CARDS = CFG.cards || [];

  function track(k) {
    if (typeof CFG.track === "function") {
      try { return !!CFG.track(k); } catch (e) { return false; }
    }
    return false;
  }

  var tsMap = {};      // 내부키 -> 이 기기가 아는 최신 ts
  var seen = {};       // 내부키 -> 서버에 행이 있음
  var dirty = {};      // 올려야 할 내부키
  var inFlight = {};   // 올리는 중인 내부키
  var cardSnap = {};   // kid -> 마지막으로 본 카드 객체
  var applying = false;
  var hooked = false;
  var started = false; // 첫 pull 이 끝나야 이 기기의 변경을 올리기 시작
  var connected = false;
  var mode = "connecting";
  var pullBusy = false;
  var pushBusy = false;
  var pushAgain = false;
  var pushTimer = null;
  var retryTimer = null;
  var pollTimer = null;
  var seeded = false;
  var onApply = null;
  var onStatus = null;
  var onTap = null;
  var applyChanged = false;
  var renderTimer = null;
  var info = { pulls: 0, applies: 0, pushes: 0, errors: 0, lastSync: 0, mode: "connecting" };

  /* ------------------------------------------------------------------ 도구 */
  function now() { return Date.now(); }
  function iso() { try { return new Date().toISOString(); } catch (e) { return null; } }
  function rawGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function rawSet(k, v) { applying = true; try { localStorage.setItem(k, v); } catch (e) {} finally { applying = false; } }
  function rawRemove(k) { applying = true; try { localStorage.removeItem(k); } catch (e) {} finally { applying = false; } }

  function canon(v) {
    if (v === null || v === undefined) return "null";
    if (typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) {
      var a = [];
      for (var i = 0; i < v.length; i++) a.push(canon(v[i]));
      return "[" + a.join(",") + "]";
    }
    var keys = Object.keys(v).sort(), parts = [];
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
    try { var p = JSON.parse(raw); if (p && typeof p === "object") return p; } catch (e) {}
    return raw;
  }
  function dec(v) { if (v === null || v === undefined) return null; return typeof v === "string" ? v : JSON.stringify(v); }

  function loadTs() {
    try { return JSON.parse(sessionStorage.getItem(TS_KEY) || "{}") || {}; } catch (e) { return {}; }
  }
  function saveTs() { try { sessionStorage.setItem(TS_KEY, JSON.stringify(tsMap)); } catch (e) {} }

  /* ----------------------------------------------------------- 카드(종류별 행) */
  function cardCfg(k) {
    for (var i = 0; i < CARDS.length; i++) if (CARDS[i].key === k) return CARDS[i];
    return null;
  }
  function cardKey(kid) {
    for (var i = 0; i < CARDS.length; i++) if (String(CARDS[i].kid) === String(kid)) return CARDS[i].key;
    return "pika_k" + kid + "_cards";
  }
  function readCards(kid) {
    try { return JSON.parse(rawGet(cardKey(kid)) || "{}") || {}; } catch (e) { return {}; }
  }
  function diffCards(kid) {
    var prev = cardSnap[kid];
    if (!prev) { cardSnap[kid] = readCards(kid); return; }
    var cur = readCards(kid), species = {};
    Object.keys(prev).forEach(function (id) { species[id] = 1; });
    Object.keys(cur).forEach(function (id) { species[id] = 1; });
    Object.keys(species).forEach(function (id) {
      if (Number(prev[id] || 0) !== Number(cur[id] || 0)) markDirty("cards:" + kid + ":" + id);
    });
    cardSnap[kid] = cur;
  }
  function writeCard(kid, species, count) {
    var cur = readCards(kid);
    if (count > 0) cur[species] = count; else delete cur[species];
    cardSnap[kid] = cur;                       // 되쓰기가 다시 올리지 않게 먼저 갱신
    rawSet(cardKey(kid), JSON.stringify(cur));
  }

  /* ------------------------------------------------------- 내부키 <-> 행 id */
  function rowId(ik) { return PREFIX + ik; }
  function fromRowId(id) {
    id = String(id || "");
    if (id.indexOf(PREFIX) !== 0) return null;
    var rest = id.slice(PREFIX.length);
    if (rest.indexOf("cards:") === 0) {
      var p = rest.split(":");
      if (p.length !== 3 || !p[1] || !p[2]) return null;
      return rest;
    }
    return track(rest) ? rest : null;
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

  /* -------------------------------------------------------------- 서버 통신 */
  function pullRows() {
    if (TRANSPORT === "api") {
      return fetch("api/sb/pull?prefix=" + encodeURIComponent(PREFIX), { cache: "no-store" });
    }
    return fetch(SB_URL + "/rest/v1/" + TABLE + "?select=id,data&id=like." + encodeURIComponent(PREFIX) + "*", {
      headers: { "apikey": SB_KEY },
      cache: "no-store", credentials: "omit", mode: "cors"
    });
  }
  function pushRows(rows) {
    if (TRANSPORT === "api") {
      return fetch("api/sb/push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prefix: PREFIX, rows: rows }),
        cache: "no-store"
      });
    }
    return fetch(SB_URL + "/rest/v1/" + TABLE + "?on_conflict=id", {
      method: "POST",
      headers: {
        "apikey": SB_KEY,
        "Content-Type": "application/json",
        "Prefer": "resolution=merge-duplicates,return=minimal"
      },
      body: JSON.stringify(rows),
      cache: "no-store", credentials: "omit", mode: "cors"
    });
  }

  function setMode(m) {
    if (mode === m) return;
    mode = m;
    info.mode = m;
    if (typeof onStatus === "function") { try { onStatus(m, info); } catch (e) {} }
  }
  function ok() {
    connected = true;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    setMode("poll");
  }
  function fail() {
    connected = false;
    setMode("local");
    if (retryTimer) return;
    retryTimer = setTimeout(function () { retryTimer = null; pull("retry"); }, RETRY_MS);
  }

  /* ---------------------------------------------------------------- 올리기 */
  function markDirty(ik) {
    if (READ_ONLY || !started) return;
    var t = now(), prev = tsMap[ik] || 0;
    if (t <= prev) t = prev + 1;
    tsMap[ik] = t;
    dirty[ik] = true;
    saveTs();
    schedulePush(PUSH_MS);
  }
  function schedulePush(delay) {
    if (pushTimer) return;
    pushTimer = setTimeout(function () { pushTimer = null; pushDirty(); }, delay || PUSH_MS);
  }
  function hasDirty() { for (var k in dirty) if (dirty[k]) return true; return false; }

  function pushDirty() {
    if (READ_ONLY) return;
    if (!connected) { if (hasDirty()) schedulePush(1500); return; }
    if (pushBusy) { pushAgain = true; return; }
    var keys = Object.keys(dirty).filter(function (k) { return dirty[k]; });
    if (!keys.length) return;
    var batch = keys.slice(0, CHUNK), rest = keys.slice(CHUNK);
    pushBusy = true;
    var rows = batch.map(function (ik) {
      dirty[ik] = false;
      inFlight[ik] = true;
      return { id: rowId(ik), data: { v: readInternal(ik), ts: tsMap[ik] || now() }, updated_at: iso() };
    });
    pushRows(rows).then(function (r) {
      if (r && r.ok) {
        batch.forEach(function (ik) { inFlight[ik] = false; seen[ik] = true; });
        info.pushes += batch.length;
        info.lastSync = now();
        rest.forEach(function (ik) { dirty[ik] = true; });
        return;
      }
      batch.forEach(function (ik) { inFlight[ik] = false; dirty[ik] = true; });
      info.errors++;
      if (r && (r.status === 401 || r.status === 403 || r.status === 404)) fail();
    }).catch(function () {
      batch.forEach(function (ik) { inFlight[ik] = false; dirty[ik] = true; });
      info.errors++;
      fail();
    }).then(function () {
      pushBusy = false;
      if (pushAgain) pushAgain = false;
      if (hasDirty()) schedulePush(rest.length ? 60 : 400);
    });
  }

  /* ------------------------------------------------------------------ 받기 */
  function applyRow(row) {
    if (!row || !row.id) return;
    var ik = fromRowId(row.id);
    if (!ik) return;
    var d = row.data || {};
    var ts = Number(d.ts) || 0;
    var val = d.v;
    var localTs = tsMap[ik] || 0;
    seen[ik] = true;
    if (inFlight[ik]) return;                 // 내 변경이 올라가는 중
    if (ts <= localTs) {
      if (!READ_ONLY && ts > 1 && ts < localTs && readInternal(ik) !== null) dirty[ik] = true;
      return;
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
      if (typeof onApply !== "function") return;
      try { onApply(); } catch (e) { try { console.warn("[livesync] render", e); } catch (_) {} }
    }, 200);
  }

  function seed() {
    if (READ_ONLY || !SEED) return;
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k) continue;
        if (cardCfg(k)) { diffCards(cardCfg(k).kid); continue; }
        if (!track(k) || seen[k] || rawGet(k) === null) continue;
        markDirty(k);                       // 서버에 없는 이 기기 기록만 올려 살림
      }
    } catch (e) {}
  }

  function pull(src) {
    if (pullBusy) return Promise.resolve(false);
    pullBusy = true;
    return pullRows().then(function (r) {
      if (!r || !r.ok) {
        var e = new Error("http " + (r ? r.status : "?"));
        if (r && (r.status === 401 || r.status === 403 || r.status === 404)) e.fatal = true;
        throw e;
      }
      return r.json();
    }).then(function (rows) {
      ok();
      info.pulls++;
      info.lastSync = now();
      if (!Array.isArray(rows)) rows = [];
      rows.forEach(applyRow);
      if (!started) {
        started = true;
        hookStorage();
        CARDS.forEach(function (c) { cardSnap[c.kid] = readCards(c.kid); });
      }
      if (!seeded) { seeded = true; seed(); }
      scheduleRender();
      if (!READ_ONLY && hasDirty()) schedulePush(150);
      return true;
    }).catch(function (err) {
      info.errors++;
      info.lastError = (err && err.message) || String(err);
      if (!connected) fail();
      return false;
    }).then(function (res) { pullBusy = false; return res; });
  }

  /* ---------------------------------------------------- 이 기기의 변경 감지 */
  function onLocalWrite(k) {
    if (!started || applying) return;
    var c = cardCfg(k);
    if (c) { diffCards(c.kid); return; }
    if (track(k)) markDirty(k);
  }
  function hookStorage() {
    if (hooked || READ_ONLY) return;
    hooked = true;
    try {
      var proto = window.Storage && window.Storage.prototype;
      if (!proto) return;
      var ps = proto.setItem, pr = proto.removeItem;
      proto.setItem = function (k, v) { ps.call(this, k, v); if (this === window.localStorage) onLocalWrite(String(k)); };
      proto.removeItem = function (k) { pr.call(this, k); if (this === window.localStorage) onLocalWrite(String(k)); };
    } catch (e) {}
  }

  /* ------------------------------------------------------------------ 시작 */
  function start(opts) {
    opts = opts || {};
    onApply = opts.onApply || null;
    onStatus = opts.onStatus || null;
    onTap = opts.onTap || null;
    tsMap = loadTs();
    CARDS.forEach(function (c) { cardSnap[c.kid] = readCards(c.kid); });
    if (typeof onStatus === "function") { try { onStatus(mode, info); } catch (e) {} }
    var p = pull("init");
    pollTimer = setInterval(function () {
      try { if (document.visibilityState && document.visibilityState !== "visible") return; } catch (e) {}
      pull("poll");
    }, POLL_MS);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") { pull("focus"); if (!READ_ONLY && hasDirty()) schedulePush(80); }
    });
    window.addEventListener("online", function () { pull("online"); });
    window.addEventListener("pagehide", function () { if (!READ_ONLY && hasDirty()) pushDirty(); });
    return p;
  }

  window.LiveSync = {
    start: start,
    startNow: function () { return start(); },
    refresh: function () { return pull("manual"); },
    mode: function () { return mode; },
    isConnected: function () { return connected; },
    info: info,
    tap: function () { if (typeof onTap === "function") { try { onTap(mode); } catch (e) {} } return mode; }
  };
})();
