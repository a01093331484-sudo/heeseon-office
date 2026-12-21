/* ============================================================================
   avengers-speaking/sync.js — 어벤져스 스피킹 · 엄마 폰 확인용 저장소 (Supabase)
   ----------------------------------------------------------------------------
   피카츄 보드와 같은 Supabase(kids_board_state) 테이블을 쓰되, 행 id 앞에
   avengers_yeha: 를 붙여 피카츄·고질라 기록과 섞이지 않게 합니다.

     avengers_yeha:av_allowance   → 예하가 모은 코인
     avengers_yeha:av_settle_pending → 엄마에게 보낸 용돈 정산 요청 { id, amount, remain, requestedAt }
     avengers_yeha:av_done_3      → 3일차 완료 여부
   avengers_yeha:av_followup_done_3 → 3일차 꼬리 질문 보너스(+100코인) 받았는지
     avengers_yeha:av_quote_3     → 3일차 명대사 카드
     avengers_yeha:av_scores_3    → { ko, en } 점수
     avengers_yeha:av_rec_3       → { koText, enText, koScore, enScore, completedAt }

   · 예하 패드(쓰기): 앱이 localStorage(av_*)에 저장하면 이 파일이 그 변경을
     서버에 올리고, 다른 기기의 변경도 2.5초마다(실시간 구독이 되면 즉시) 받아옵니다.
   · 엄마 폰(?mom=1, 읽기 전용): 서버 값을 받아오기만 하고 절대 올리지 않습니다.
     그래서 엄마 폰이 예하 기록을 덮어쓸 일이 없습니다.
   · 처음 연결할 때 이미 이 기기에만 있던 코인·완료 기록은 서버로 올려 보존합니다.
   · 네트워크·CDN·권한 중 무엇이 없어도 앱은 이 기기 저장으로 그대로 동작합니다.
   ========================================================================== */
(function () {
  "use strict";

  var SB_URL = "https://dpdccnkscoqxknmqiklp.supabase.co";
  var SB_KEY = "sb_publishable_iqNuhr1MIJlaPyxnB23yzQ_4jB1fQIB";
  var TABLE = "kids_board_state";
  var PREFIX = "avengers_yeha:";
  var TS_KEY = "av_sync_ts";          // 키별 마지막 수정 시각 (기기 안에만 보관)

  var POLL_MS = 2500;   // 실시간 구독이 없어도 2.5초 안에 맞춰집니다
  var PUSH_MS = 200;
  var RETRY_MS = 20000;

  /* 서버와 공유하는 localStorage 키 (av_last_mission 은 기기마다 다른 값이라 제외) */
  var SHARED_RE = /^av_(allowance|settle_pending|done_\d+|quote_\d+|scores_\d+|rec_\d+|followup_done_\d+)$/;
  function shardKey(k) { return SHARED_RE.test(k); }
  function isFlag(k) { return /^av_(done|quote|followup_done)_\d+$/.test(k); }
  function isRecord(k) { return /^av_(scores|rec)_\d+$/.test(k); }

  var tsMap = {};       // 내부키 -> 이 기기가 아는 최신 ts
  var seen = {};        // 내부키 -> 서버에 행이 있음
  var dirty = {};       // 올려야 할 내부키
  var inFlight = {};    // 올리는 중인 내부키
  var applying = false;
  var connected = false;
  var rtOk = false;
  var mode = "connecting";
  var readOnly = false;
  var pullBusy = false;
  var pushBusy = false;
  var pushAgain = false;
  var pushTimer = null;
  var retryTimer = null;
  var pollTimer = null;
  var seeded = false;
  var onApply = null;
  var onStatus = null;
  var applyChanged = false;
  var renderTimer = null;
  var info = { pulls: 0, applies: 0, pushes: 0, errors: 0, lastSync: 0 };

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

  /* 내부키 <-> 행 id */
  function rowId(ik) { return PREFIX + ik; }
  function fromRowId(id) {
    if (!id || String(id).indexOf(PREFIX) !== 0) return null;
    var rest = String(id).slice(PREFIX.length);
    return shardKey(rest) ? rest : null;
  }

  /* ------------------------------------------------------------------ 서버 */
  function api(path, opt) {
    opt = opt || {};
    var headers = { "apikey": SB_KEY };
    if (opt.body) headers["Content-Type"] = "application/json";
    if (opt.prefer) headers["Prefer"] = opt.prefer;
    var url = SB_URL + "/rest/v1/" + TABLE + path;
    return fetch(url, {
      method: opt.method || "GET",
      headers: headers,
      body: opt.body,
      cache: "no-store",
      credentials: "omit",
      mode: "cors"
    });
  }

  function setMode(m) {
    if (mode === m) return;
    mode = m;
    if (typeof onStatus === "function") { try { onStatus(m, info); } catch (e) {} }
  }
  function ok() {
    connected = true;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    setMode(rtOk ? "live" : "poll");
  }
  function fail() {
    connected = false;
    setMode("local");
    if (retryTimer) return;
    retryTimer = setTimeout(function () { retryTimer = null; pull("retry"); }, RETRY_MS);
  }

  /* ------------------------------------------------------------------ 올리기 */
  function markDirty(ik) {
    if (readOnly) return;             // 엄마 폰은 올리지 않아요
    var t = now();
    var prev = tsMap[ik] || 0;
    if (t <= prev) t = prev + 1;      // 시계가 같거나 거꾸로여도 항상 더 최신이 되게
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
  function readInternal(ik) { return enc(rawGet(ik)); }
  function writeInternal(ik, val) {
    var s = dec(val);
    if (s === null) rawRemove(ik);
    else rawSet(ik, s);
  }

  function pushDirty() {
    if (readOnly) return;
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
        keys.forEach(function (ik) { inFlight[ik] = false; seen[ik] = true; });
        info.pushes += keys.length;
        info.lastSync = now();
        return;
      }
      keys.forEach(function (ik) { inFlight[ik] = false; dirty[ik] = true; });
      info.errors++;
      if (r.status === 401 || r.status === 403 || r.status === 404) fail();
    }).catch(function () {
      keys.forEach(function (ik) { inFlight[ik] = false; dirty[ik] = true; });
      info.errors++;
      fail();
    }).then(function () {
      pushBusy = false;
      if (pushAgain) { pushAgain = false; }
      if (hasDirty()) schedulePush(500);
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
    if (inFlight[ik]) return;                     // 내 최신 변경이 올라가는 중
    if (ts <= localTs) {
      /* 서버 값이 내 것보다 오래됐다 → 내 값을 다시 올려 맞춘다 */
      if (!readOnly && ts > 1 && ts < localTs && readInternal(ik) !== null) dirty[ik] = true;
      return;
    }

    /* 처음 연결: 이 기기에만 있던 기록이 더 앞서 있으면 그쪽을 살린다 */
    if (!localTs && !readOnly) {
      var mine = readInternal(ik);
      if (mine !== null && mine !== undefined) {
        if (ik === "av_allowance" && Number(mine) > Number(val || 0)) { markDirty(ik); return; }
        if (isFlag(ik) && String(mine) === "1" && String(val) !== "1") { markDirty(ik); return; }
        if (isRecord(ik) && !sameValue(rawGet(ik), val)) { markDirty(ik); return; }
      }
    }

    if (val === null || val === undefined) {
      if (readInternal(ik) !== null) {
        writeInternal(ik, null);
        applyChanged = true;
        info.applies++;
      }
    } else if (!sameValue(rawGet(ik), val)) {
      writeInternal(ik, val);
      applyChanged = true;
      info.applies++;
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
      try { onApply(); } catch (e) { try { console.warn("[av-sync] render", e); } catch (_) {} }
    }, 200);
  }

  function pull(src) {
    if (pullBusy) { return Promise.resolve(false); }
    pullBusy = true;
    return api("?select=id,data&id=like." + PREFIX + "*", {})
      .then(function (r) {
        if (!r.ok) {
          var e = new Error("http " + r.status);
          if (r.status === 401 || r.status === 403 || r.status === 404) e.fatal = true;
          throw e;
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
          if (!readOnly) seed();
        }
        scheduleRender();
        if (!readOnly && hasDirty()) schedulePush(150);
        return true;
      })
      .catch(function (err) {
        info.errors++;
        info.lastError = (err && err.message) || String(err);
        if (!connected) fail();
        return false;
      })
      .then(function (res) { pullBusy = false; return res; });
  }

  /* 이 기기에만 있는 기록을 서버로 올려 보존 (서버에 행이 없는 키만, 처음 한 번) */
  function seed() {
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k) continue;
        if (!shardKey(k)) continue;
        if (seen[k]) continue;
        if (rawGet(k) === null) continue;
        markDirty(k);
      }
    } catch (e) {}
  }

  /* ------------------------------------------------------------ 실시간 구독 */
  var rtTries = 0;
  function initRealtimeWithRetry() {
    if (!(window.supabase && typeof window.supabase.createClient === "function")) {
      if (rtTries++ < 12) setTimeout(initRealtimeWithRetry, 700);
      return;
    }
    try {
      var sb = window.supabase.createClient(SB_URL, SB_KEY, {
        auth: { persistSession: false, autoRefreshToken: false }
      });
      sb.channel("avengers_sync_" + Math.random().toString(36).slice(2, 8))
        .on("postgres_changes", { event: "*", schema: "public", table: TABLE }, function (payload) {
          var row = payload && payload.new;
          if (!row || !row.id || String(row.id).indexOf(PREFIX) !== 0) return;
          rtOk = true;
          if (connected) setMode("live");
          applyRow(row);
          scheduleRender();
          if (!readOnly && hasDirty()) schedulePush(120);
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
    if (shardKey(k)) markDirty(k);
  }

  function start(opts) {
    opts = opts || {};
    readOnly = !!opts.readOnly;
    onApply = opts.onApply || null;
    onStatus = opts.onStatus || null;
    tsMap = loadJson(TS_KEY);
    if (!readOnly) hookStorage();
    if (typeof onStatus === "function") { try { onStatus(mode, info); } catch (e) {} }
    var p = pull("init");
    setTimeout(initRealtimeWithRetry, 100);
    pollTimer = setInterval(function () {
      try {
        if (document.visibilityState && document.visibilityState !== "visible") return;
      } catch (e) {}
      pull("poll");
    }, POLL_MS);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") { pull("focus"); if (!readOnly && hasDirty()) schedulePush(80); }
    });
    window.addEventListener("focus", function () { pull("focus"); });
    window.addEventListener("online", function () { pull("online"); if (!readOnly && hasDirty()) schedulePush(80); });
    window.addEventListener("pagehide", function () { if (!readOnly && hasDirty()) pushDirty(); });
    return p;
  }

  window.AvSync = {
    start: start,
    refresh: function () { return pull("manual"); },
    mode: function () { return mode; },
    isConnected: function () { return connected; },
    Info: info,
    readOnly: function () { return readOnly; }
  };
})();
