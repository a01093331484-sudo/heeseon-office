/* ============================================================================
   avengers-speaking/sync.js — 통합 어벤져스 스피킹 저장소 동기화 (웹 · Supabase)
   ----------------------------------------------------------------------------
   kids_board_state 테이블에 행 id 앞머리로 두 아이를 나눠 저장합니다.
     avengers_yeha:av_allowance · av_done_3 · av_scores_3 · av_rec_3 · av_quote_3 …
     doom_yuha:doom_allowance · doom_done_3 · doom_scores_3 · doom_rec_3 …
   (합치기 전에 쓰던 접두사·키 이름 그대로 — 기존 코인·기록은 1행도 건드리지 않습니다.)
   새로 생긴 키: av_chat_done_YYYY-MM-DD · doom_chat_done_YYYY-MM-DD (자유 대화 5번 +100코인 하루 1회)

   · 아이 패드(쓰기): localStorage 값이 바뀌면 그 키만 서버에 올리고,
     다른 기기의 변경도 2.5초마다(실시간 구독이 되면 즉시) 받아옵니다.
   · 엄마 확인(?mom=1, 읽기 전용): 받아오기만 하고 절대 올리지 않습니다.
   · 처음 연결할 때 이 기기에만 있던 동기화 대상 기록은 서버로 올려 보존합니다.
   ========================================================================== */
(function () {
  "use strict";

  var SB_URL = "https://dpdccnkscoqxknmqiklp.supabase.co";
  var SB_KEY = "sb_publishable_iqNuhr1MIJlaPyxnB23yzQ_4jB1fQIB";
  var TABLE = "kids_board_state";

  var CHANNELS = [
    {
      prefix: "avengers_yeha:", tsKey: "av_sync_ts",
      track: /^av_(allowance|settle_pending|done_\d+|quote_\d+|scores_\d+|rec_\d+|followup_done_\d+|chat_done_\d{4}-\d{2}-\d{2}|relic_shards|relic_eq|relic_last_date)$/
    },
    {
      prefix: "doom_yuha:", tsKey: "doom_sync_ts",
      track: /^doom_(allowance|done_\d+|scores_\d+|rec_\d+|chat_done_\d{4}-\d{2}-\d{2}|relic_shards|relic_eq|relic_last_date)$/
    }
  ];
  CHANNELS.forEach(function (ch) {
    ch.tsMap = {}; ch.seen = {}; ch.dirty = {}; ch.inFlight = {}; ch.seeded = false; ch.pulled = false;
  });

  var POLL_MS = 2500, PUSH_MS = 180, RETRY_MS = 20000;
  var applying = false, connected = false, mode = "connecting", readOnly = false;
  var pullBusy = false, pushBusy = false, pushAgain = false, pushTimer = null, retryTimer = null, pollTimer = null;
  var onApply = null, onStatus = null, applyChanged = false, renderTimer = null, rtOk = false;
  var info = { pulls: 0, applies: 0, pushes: 0, errors: 0, lastSync: 0 };

  function now() { return Date.now(); }
  function iso() { try { return new Date().toISOString(); } catch (e) { return null; } }
  function rawGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function rawSet(k, v) { applying = true; try { localStorage.setItem(k, v); } catch (e) { } finally { applying = false; } }
  function rawRemove(k) { applying = true; try { localStorage.removeItem(k); } catch (e) { } finally { applying = false; } }

  function canon(v) {
    if (v === null || v === undefined) return "null";
    if (typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
    return "{" + Object.keys(v).sort().filter(function (k) { return v[k] !== undefined; }).map(function (k) { return JSON.stringify(k) + ":" + canon(v[k]); }).join(",") + "}";
  }
  function sameValue(stored, val) {
    if (stored === null || stored === undefined) return false;
    if (typeof val === "string") return stored === val;
    try { return canon(JSON.parse(stored)) === canon(val); } catch (e) { return false; }
  }
  function enc(raw) { if (raw === null || raw === undefined) return null; try { var p = JSON.parse(raw); if (p && typeof p === "object") return p; } catch (e) { } return raw; }
  function dec(v) { if (v === null || v === undefined) return null; return typeof v === "string" ? v : JSON.stringify(v); }
  function loadJson(key) { try { return JSON.parse(localStorage.getItem(key) || "{}") || {}; } catch (e) { return {}; } }

  function channelFromRowId(id) {
    if (!id) return null;
    for (var i = 0; i < CHANNELS.length; i++) {
      var ch = CHANNELS[i];
      if (String(id).indexOf(ch.prefix) === 0) {
        var rest = String(id).slice(ch.prefix.length);
        if (ch.track.test(rest)) return { ch: ch, ik: rest };
      }
    }
    return null;
  }

  function api(path, opt) {
    opt = opt || {};
    var headers = { "apikey": SB_KEY, "Accept": "application/json" };
    if (opt.body) headers["Content-Type"] = "application/json";
    if (opt.prefer) headers["Prefer"] = opt.prefer;
    return fetch(SB_URL + "/rest/v1/" + TABLE + path, {
      method: opt.method || "GET", headers: headers, body: opt.body,
      cache: "no-store", credentials: "omit", mode: "cors"
    });
  }

  function setMode(m) { if (mode === m) return; mode = m; if (typeof onStatus === "function") { try { onStatus(m, info); } catch (e) { } } }
  function ok() { connected = true; if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } setMode(rtOk ? "live" : "poll"); }
  function fail() { connected = false; setMode("local"); if (retryTimer) return; retryTimer = setTimeout(function () { retryTimer = null; pull("retry"); }, RETRY_MS); }

  function saveTs(ch) { try { localStorage.setItem(ch.tsKey, JSON.stringify(ch.tsMap)); } catch (e) { } }
  function markDirty(ch, ik) {
    if (readOnly) return;
    var t = now(), prev = ch.tsMap[ik] || 0;
    if (t <= prev) t = prev + 1;
    ch.tsMap[ik] = t; ch.dirty[ik] = true; saveTs(ch);
    schedulePush(PUSH_MS);
  }
  function schedulePush(delay) { if (pushTimer) return; pushTimer = setTimeout(function () { pushTimer = null; pushDirty(); }, delay || PUSH_MS); }
  function hasDirty() { for (var i = 0; i < CHANNELS.length; i++) { for (var k in CHANNELS[i].dirty) if (CHANNELS[i].dirty[k]) return true; } return false; }
  function readInternal(ik) { return enc(rawGet(ik)); }
  function writeInternal(ik, val) { var s = dec(val); if (s === null) rawRemove(ik); else rawSet(ik, s); }

  function pushDirty() {
    if (readOnly) return;
    if (!connected) { if (hasDirty()) schedulePush(1500); return; }
    if (pushBusy) { pushAgain = true; return; }
    var rows = [], items = [];
    CHANNELS.forEach(function (ch) {
      Object.keys(ch.dirty).forEach(function (ik) {
        if (!ch.dirty[ik]) return;
        ch.dirty[ik] = false; ch.inFlight[ik] = true;
        items.push({ ch: ch, ik: ik });
        rows.push({ id: ch.prefix + ik, data: { v: readInternal(ik), ts: ch.tsMap[ik] || now() }, updated_at: iso() });
      });
    });
    if (!rows.length) return;
    pushBusy = true;
    api("?on_conflict=id", { method: "POST", body: JSON.stringify(rows), prefer: "resolution=merge-duplicates,return=minimal" })
      .then(function (r) {
        if (r.ok) { items.forEach(function (it) { it.ch.inFlight[it.ik] = false; it.ch.seen[it.ik] = true; }); info.pushes += rows.length; info.lastSync = now(); return; }
        items.forEach(function (it) { it.ch.inFlight[it.ik] = false; it.ch.dirty[it.ik] = true; });
        info.errors++;
        if (r.status === 401 || r.status === 403 || r.status === 404) fail();
      }).catch(function () {
        items.forEach(function (it) { it.ch.inFlight[it.ik] = false; it.ch.dirty[it.ik] = true; });
        info.errors++; fail();
      }).then(function () { pushBusy = false; if (pushAgain) pushAgain = false; if (hasDirty()) schedulePush(500); });
  }

  function applyRow(ch, ik, data) {
    data = data || {};
    var ts = Number(data.ts) || 0, val = data.v, localTs = ch.tsMap[ik] || 0;
    ch.seen[ik] = true;
    if (ch.inFlight[ik]) return;
    if (ts <= localTs) {
      if (!readOnly && ts > 1 && ts < localTs && readInternal(ik) !== null) { ch.dirty[ik] = true; schedulePush(200); }
      return;
    }
    if (!localTs && !readOnly) {
      var mine = readInternal(ik);
      if (mine !== null && mine !== undefined) {
        if (/^(av|doom)_allowance$/.test(ik) && Number(mine) > Number(val || 0)) { markDirty(ch, ik); return; }
        if (/_done_|_quote_\d+$/.test(ik) && String(mine) === "1" && String(val) !== "1") { markDirty(ch, ik); return; }
        if (/(av|doom)_(scores|rec)_\d+$/.test(ik) && !sameValue(rawGet(ik), val)) { markDirty(ch, ik); return; }
      }
    }
    if (val === null || val === undefined) {
      if (readInternal(ik) !== null) { writeInternal(ik, null); applyChanged = true; info.applies++; }
    } else if (!sameValue(rawGet(ik), val)) { writeInternal(ik, val); applyChanged = true; info.applies++; }
    ch.tsMap[ik] = ts; saveTs(ch);
  }

  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(function () {
      renderTimer = null;
      if (!applyChanged) return;
      applyChanged = false;
      if (typeof onApply !== "function") return;
      try { onApply(); } catch (e) { }
    }, 200);
  }

  function seed(ch) {
    if (readOnly) return;
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || k.indexOf(ch.prefix) === 0) continue;
        if (!ch.track.test(k) || ch.seen[k] || rawGet(k) === null) continue;
        markDirty(ch, k);
      }
    } catch (e) { }
  }

  function pull(src) {
    if (pullBusy) return Promise.resolve(false);
    pullBusy = true;
    var jobs = CHANNELS.map(function (ch) {
      return api("?select=id,data&id=like." + ch.prefix + "*", {}).then(function (r) {
        if (!r.ok) { var e = new Error("http " + r.status); e.fatal = (r.status === 401 || r.status === 403 || r.status === 404); throw e; }
        return r.json().then(function (rows) { return { ch: ch, rows: rows }; });
      });
    });
    return Promise.all(jobs.map(function (p) { return p.catch(function (e) { return { error: e }; }); })).then(function (results) {
      var anyOk = false;
      results.forEach(function (res) {
        if (res.error) { info.errors++; return; }
        anyOk = true; info.pulls++;
        var ch = res.ch, rows = Array.isArray(res.rows) ? res.rows : [];
        rows.forEach(function (row) {
          if (!row || !row.id || String(row.id).indexOf(ch.prefix) !== 0) return;
          var ik = String(row.id).slice(ch.prefix.length);
          if (!ch.track.test(ik)) return;
          applyRow(ch, ik, row.data || {});
        });
        ch.pulled = true;
        if (!ch.seeded) { ch.seeded = true; seed(ch); }
      });
      if (anyOk) { info.lastSync = now(); ok(); } else { fail(); }
      scheduleRender();
      if (!readOnly && hasDirty()) schedulePush(150);
      return anyOk;
    }).then(function (res) { pullBusy = false; return res; });
  }

  var rtTries = 0;
  function initRealtimeWithRetry() {
    if (!(window.supabase && typeof window.supabase.createClient === "function")) {
      if (rtTries++ < 8) setTimeout(initRealtimeWithRetry, 800);
      return;
    }
    try {
      var sb = window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
      sb.channel("avengers_sync_" + Math.random().toString(36).slice(2, 8))
        .on("postgres_changes", { event: "*", schema: "public", table: TABLE }, function (payload) {
          var row = payload && payload.new;
          if (!row || !row.id) return;
          var hit = channelFromRowId(row.id);
          if (!hit) return;
          rtOk = true; if (connected) setMode("live");
          applyRow(hit.ch, hit.ik, (row.data || {}));
          scheduleRender();
          if (!readOnly && hasDirty()) schedulePush(120);
        })
        .subscribe(function (status) {
          if (status === "SUBSCRIBED") { rtOk = true; if (connected) setMode("live"); }
          else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") { rtOk = false; if (connected) setMode("poll"); }
        });
    } catch (e) { rtOk = false; }
  }

  function hookStorage() {
    try {
      var proto = window.Storage && window.Storage.prototype;
      if (!proto) return;
      var ps = proto.setItem, pr = proto.removeItem;
      proto.setItem = function (k, v) { ps.call(this, k, v); if (this === window.localStorage && !applying) onLocalWrite(String(k)); };
      proto.removeItem = function (k) { pr.call(this, k); if (this === window.localStorage && !applying) onLocalWrite(String(k)); };
    } catch (e) { }
  }
  function onLocalWrite(k) {
    for (var i = 0; i < CHANNELS.length; i++) {
      var ch = CHANNELS[i];
      if (ch.track.test(k)) { markDirty(ch, k); return; }
    }
  }

  function start(opts) {
    opts = opts || {};
    readOnly = !!opts.readOnly; onApply = opts.onApply || null; onStatus = opts.onStatus || null;
    CHANNELS.forEach(function (ch) { ch.tsMap = loadJson(ch.tsKey); });
    if (!readOnly) hookStorage();
    if (typeof onStatus === "function") { try { onStatus(mode, info); } catch (e) { } }
    var p = pull("init");
    setTimeout(initRealtimeWithRetry, 100);
    pollTimer = setInterval(function () {
      try { if (document.visibilityState && document.visibilityState !== "visible") return; } catch (e) { }
      pull("poll");
    }, POLL_MS);
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") { pull("focus"); if (!readOnly && hasDirty()) schedulePush(80); } });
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
