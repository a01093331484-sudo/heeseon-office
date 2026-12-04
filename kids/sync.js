/* ============================================================================
   kids/sync.js — 피카츄 아침 모험 · 고질라 레고 미션 공용 실시간 공유 저장소
   ----------------------------------------------------------------------------
   · Supabase(kids_board_state) 한 줄(id 별 JSON 한 덩어리)에 상태를 저장한다.
   · 실시간 구독(postgres_changes) + 5초 폴링 + 탭 복귀 시 새로고침으로 맞춘다.
   · CDN·네트워크·테이블·권한 중 무엇이 없어도 앱은 localStorage 로 그대로 동작한다.
   · 앱 쪽에서 localStorage 에 쓰면 자동으로 push 되도록 hookStorage() 를 제공한다.
   ========================================================================== */
(function () {
  "use strict";

  var SB_URL = "https://dpdccnkscoqxknmqiklp.supabase.co";
  var SB_KEY = "sb_publishable_iqNuhr1MIJlaPyxnB23yzQ_4jB1fQIB";
  var TABLE = "kids_board_state";
  var POLL_MS = 5000;
  var RETRY_MS = 45000;

  function rid(p) {
    return (p || "d") + Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
  }

  var DEV_ID = (function () {
    try {
      var v = localStorage.getItem("kids_dev_id");
      if (!v) { v = rid("d"); localStorage.setItem("kids_dev_id", v); }
      return v;
    } catch (e) { return rid("d"); }
  })();

  function todayKey() {
    var d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function J(v) { try { return JSON.stringify(v); } catch (e) { return ""; } }
  /* 키 순서가 달라도 같은 내용이면 같게 보이도록 정렬해 비교한다
     (jsonb 는 키 순서를 보존하지 않으므로, 이게 없으면 5초마다 쓸데없이 다시 올리게 된다) */
  function canon(v) {
    if (v === null || v === undefined) return "null";
    if (typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) {
      var out = [];
      for (var i = 0; i < v.length; i++) out.push(canon(v[i]));
      return "[" + out.join(",") + "]";
    }
    var keys = Object.keys(v).sort();
    var parts = [];
    for (var k = 0; k < keys.length; k++) {
      if (v[keys[k]] === undefined) continue;
      parts.push(JSON.stringify(keys[k]) + ":" + canon(v[keys[k]]));
    }
    return "{" + parts.join(",") + "}";
  }
  function N(v, d) { var n = Number(v); return isFinite(n) ? n : (d || 0); }

  function api(path, opt) {
    opt = opt || {};
    var headers = { "apikey": SB_KEY, "Authorization": "Bearer " + SB_KEY };
    if (opt.body) headers["Content-Type"] = "application/json";
    if (opt.prefer) headers["Prefer"] = opt.prefer;
    return fetch(SB_URL + "/rest/v1" + path, {
      method: opt.method || "GET",
      headers: headers,
      body: opt.body,
      cache: "no-store",
      credentials: "omit",
      mode: "cors"
    });
  }

  /* --- localStorage 쓰기 감시 (앱 데이터가 바뀌면 자동 push) ------------------ */
  function hookStorage(track, cb) {
    function fire(k) { try { if (track(String(k))) cb(String(k)); } catch (e) {} }
    var patched = false;
    try {
      var LS = window.localStorage;
      var setItem = LS.setItem;
      var removeItem = LS.removeItem;
      LS.setItem = function (k, v) { setItem.call(LS, k, v); fire(k); };
      LS.removeItem = function (k) { removeItem.call(LS, k); fire(k); };
      patched = LS.setItem !== setItem;
    } catch (e) { patched = false; }
    if (patched) return true;
    /* 인스턴스 패치가 막힌 브라우저는 프로토타입에 건다 */
    try {
      var proto = window.Storage && window.Storage.prototype;
      if (!proto) return false;
      var ps = proto.setItem;
      var pr = proto.removeItem;
      proto.setItem = function (k, v) {
        ps.call(this, k, v);
        if (this === window.localStorage) fire(k);
      };
      proto.removeItem = function (k) {
        pr.call(this, k);
        if (this === window.localStorage) fire(k);
      };
      return proto.setItem !== ps;
    } catch (e) { return false; }
  }

  /* --- 동기화 문서 하나 ------------------------------------------------------ */
  function create(opts) {
    var docId = opts.docId;
    var badge = opts.badge ? (typeof opts.badge === "string" ? document.getElementById(opts.badge) : opts.badge) : null;

    var applying = false;
    var connected = false;
    var rtOk = false;
    var mode = "connecting";     // connecting | live | poll | local
    var pullBusy = false;
    var pushBusy = false;
    var pushAgain = false;
    var pushTimer = null;
    var lastPushJson = "";
    var retryTimer = null;
    var pollTimer = null;
    var lastSyncAt = 0;
    var realtimeClient = null;
    var info = { pulls: 0, applies: 0, pushes: 0, errors: 0, rowAt: null, local: "", remote: "" };

    function paint() {
      if (!badge) return;
      var label = "🟡 연결 중";
      if (mode === "live") label = "🟢 실시간 연동";
      else if (mode === "poll") label = "🟢 연동 중";
      else if (mode === "local") label = "⚪ 이 기기 저장";
      if (badge.textContent !== label) badge.textContent = label;
      if (badge.className !== "sync-badge " + mode) badge.className = "sync-badge " + mode;
    }
    function setMode(m) { if (mode !== m) { mode = m; paint(); } }

    function snapshot() { try { return opts.snapshot(); } catch (e) { return null; } }

    function applyDoc(doc, src) {
      applying = true;
      try { opts.apply(doc, src); info.applies++; }
      catch (e) { info.errors++; try { console.warn("[kids-sync] apply 실패", e); } catch (_) {} }
      applying = false;
    }

    /* 원격 문서를 로컬과 합치고, 필요하면 다시 올린다 */
    function consider(remote, src) {
      var local = snapshot();
      if (!local) return;
      var merged;
      try { merged = opts.merge(remote || {}, local) || local; }
      catch (e) { merged = local; }
      var remoteJson = canon(remote);
      info.local = J(local);
      info.remote = remoteJson;
      if (canon(merged) !== canon(local)) applyDoc(merged, src || "remote");
      if (canon(merged) !== remoteJson) queuePush(200);
      lastSyncAt = Date.now();
    }

    function scheduleRetry() {
      if (retryTimer) return;
      retryTimer = setTimeout(function () {
        retryTimer = null;
        pull("retry");
      }, RETRY_MS);
    }
    function clearRetry() {
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    }

    /* --- 읽기 ------------------------------------------------------------- */
    function pull(src) {
      if (pullBusy) return;
      pullBusy = true;
      api("/" + TABLE + "?id=eq." + encodeURIComponent(docId) + "&select=id,data,updated_at")
        .then(function (r) {
          if (r.status === 404) { var e = new Error("missing"); e.fatal = true; throw e; }
          if (r.status === 401 || r.status === 403) { var e2 = new Error("auth"); e2.fatal = true; throw e2; }
          if (!r.ok) throw new Error("http " + r.status);
          return r.json();
        })
        .then(function (rows) {
          connected = true;
          info.pulls++;
          clearRetry();
          setMode(rtOk ? "live" : "poll");
          if (!Array.isArray(rows)) return;
          if (!rows.length) { queuePush(80); return; }        // 아직 행이 없으면 로컬 값을 최초 업로드
          var row = rows[0] || {};
          info.rowAt = row.updated_at || null;
          if (row && row.data) consider(row.data, src || "remote");
        })
        .catch(function (err) {
          if (err && err.fatal) {
            connected = false;
            setMode("local");
            scheduleRetry();
          } else if (!connected) {
            setMode("local");
            scheduleRetry();
          }
        })
        .then(function () { pullBusy = false; });
    }

    /* --- 쓰기 ------------------------------------------------------------- */
    function queuePush(delay) {
      if (pushTimer) return;
      pushTimer = setTimeout(function () { pushTimer = null; doPush(); }, delay || 300);
    }

    function doPush() {
      if (!connected) return;
      if (pushBusy) { pushAgain = true; return; }
      var doc = snapshot();
      if (!doc) return;
      var dataJson = canon(doc);
      if (dataJson === lastPushJson) return;
      pushBusy = true;
      api("/" + TABLE + "?on_conflict=id", {
        method: "POST",
        body: J([{ id: docId, data: doc, updated_at: new Date().toISOString() }]),
        prefer: "resolution=merge-duplicates,return=minimal"
      }).then(function (r) {
        if (r.ok) { lastPushJson = dataJson; lastSyncAt = Date.now(); info.pushes++; return; }
        if (r.status === 401 || r.status === 403 || r.status === 404) {
          connected = false; setMode("local"); scheduleRetry();
        }
      }).catch(function () {
        connected = false; setMode("local"); scheduleRetry();
      }).then(function () {
        pushBusy = false;
        if (pushAgain) { pushAgain = false; queuePush(80); }
      });
    }

    /* --- 실시간 구독 ------------------------------------------------------- */
    var rtTries = 0;
    function initRealtimeWithRetry() {
      // CDN(async)이 아직 안 왔으면 잠깐 기다렸다 다시 시도 (최대 12초)
      if (!(window.supabase && typeof window.supabase.createClient === "function")) {
        if (rtTries++ < 24) setTimeout(initRealtimeWithRetry, 500);
        return;
      }
      initRealtime();
    }

    function initRealtime() {
      var sb = window.supabase;
      if (!sb || typeof sb.createClient !== "function") return;
      try {
        realtimeClient = sb.createClient(SB_URL, SB_KEY, {
          auth: { persistSession: false, autoRefreshToken: false }
        });
        realtimeClient
          .channel("kids_" + docId + "_" + DEV_ID)
          .on("postgres_changes",
            { event: "*", schema: "public", table: TABLE, filter: "id=eq." + docId },
            function (payload) {
              var row = payload && payload.new;
              if (row && row.id === docId && row.data) {
                rtOk = true;
                if (connected) setMode("live");
                consider(row.data, "realtime");
              }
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
        try { console.warn("[kids-sync] realtime 실패", e); } catch (_) {}
      }
    }

    /* --- 시작 ------------------------------------------------------------- */
    function start() {
      paint();
      pull("init");
      setTimeout(initRealtimeWithRetry, 60);
      pollTimer = setInterval(function () {
        if (document.visibilityState && document.visibilityState !== "visible") return;
        pull("poll");
      }, POLL_MS);      document.addEventListener("visibilitychange", function () {
        if (document.visibilityState === "visible") pull("focus");
      });
      window.addEventListener("focus", function () { pull("focus"); });
      window.addEventListener("online", function () { pull("online"); });
    }

    var api_ = {
      start: start,
      touch: function (delay) { queuePush(delay || 300); },
      refresh: function () { pull("manual"); },
      isConnected: function () { return connected; },
      isApplying: function () { return applying; },
      mode: function () { return mode; },
      lastSyncAt: function () { return lastSyncAt; },
      info: function () { return info; },
      docId: docId
    };
    if (opts.autostart !== false) {
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", start);
      } else {
        start();
      }
    }
    return api_;
  }

  window.KidsSync = {
    DEV_ID: DEV_ID,
    today: todayKey,
    create: create,
    hookStorage: hookStorage
  };
})();
