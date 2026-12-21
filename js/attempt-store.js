/**
 * CPLA 트레이너 — 응시 기록 저장소 (2D, 작업 6.1·6.3)
 *
 * 저장 순서: (1) 이 계정의 기기 저장소(IndexedDB `sessions`, 키 'attempt:'+attemptId)에 '미동기화'로 쓴다 → 여기까지가 "기기 저장 성공".
 *            (2) firebase.js가 연결해 준 Firestore로 기록 문서와 월 색인 항목을 한 트랜잭션에 쓴다.
 *            (3) 서버가 확인한 판(rev)만 '동기화됨'으로 바꾼다. 실패하면 미동기화로 남고 다음 연결·온라인 복귀·새 저장 때 다시 보낸다.
 * 같은 기록을 다른 기기도 고쳤으면(이 판이 바탕으로 삼은 서버 판이 바뀌었으면) 덮지도 버리지도 않고 '충돌'로 남긴다. 충돌·용량 초과 기록은 자동으로 다시 보내지 않는다.
 * 이 모듈은 어떤 기록도 지우지 않는다. 다른 계정의 연결·저장소를 쓰지 않는다(열린 uid와 연결 uid가 같을 때만 보낸다).
 * 저장소·Firestore·이벤트는 create(deps)로 주입한다(테스트는 가짜를 넣는다). 브라우저 기본 인스턴스는 window.CPLAAttemptStore.
 */
(function (root) {
  "use strict";

  var SPLIT = root.CPLAStorageSplit;
  var AG = root.CPLAAccountGuard; // stableStringify·fallbackHash(내용 비교용)만 쓴다
  var KEY_PREFIX = "attempt:";
  // 마지막 동기화 이후 이 기기가 만든 판 표지(응답 유실 뒤 서버의 그 판을 자기 판으로 알아본다). 동기화되면 비운다.
  // shortcut: 동기화 없이 같은 기록을 50번 넘게 고치면 오래된 표지를 잊어 충돌로 볼 수 있다(데이터는 보존된다). 그런 사용이 생기면 상한을 올린다.
  var OWN_KEEP = 50;
  // 환경별 플래그. 쓰기 ≠ 읽기(design "단계적 전환과 롤백"): 쓰기를 꺼도 이미 쓴 기록은 계속 읽는다.
  // 운영은 Firestore 규칙 확인(요구 5.17)과 PO 승인 전까지 둘 다 끈다.
  var FLAGS = Object.freeze({
    qa: Object.freeze({ read: true, write: true }),
    prod: Object.freeze({ read: false, write: false }),
  });
  var OFF = Object.freeze({ read: false, write: false });

  function flagsFor(env) { return Object.prototype.hasOwnProperty.call(FLAGS, env) ? FLAGS[env] : OFF; }

  function errorCode(e) { return String((e && (e.code || e.message)) || "sync_failed"); }

  /** 판 표지 = 판 번호 + 내용 해시. 같은 판 번호에 내용이 다르면 다른 표지다. */
  function versionKey(rev, record) { return rev + ":" + AG.fallbackHash(AG.stableStringify(record)); }
  function sameContent(a, b) { return AG.stableStringify(a) === AG.stableStringify(b); }

  function toRow(e) {
    return {
      materialId: KEY_PREFIX + e.attemptId, v: 1, kind: "attempt", id: e.id, attemptId: e.attemptId, rev: e.rev, record: e.record,
      synced: !!e.synced, savedAt: e.savedAt, baseRev: e.baseRev == null ? null : e.baseRev, own: e.own || [],
      conflict: e.conflict || null, cloudBlocked: e.cloudBlocked || null,
    };
  }

  /** 저장소 한 줄 → 기록. 형식이 틀리면 null(지우지 않고 무시한다). */
  function readRow(row) {
    if (!row || row.v !== 1 || row.kind !== "attempt" || typeof row.materialId !== "string") return null;
    var d = SPLIT.readAttemptDoc({ v: 1, id: row.id, attemptId: row.attemptId, rev: row.rev, record: row.record });
    if (!d || row.materialId !== KEY_PREFIX + d.attemptId) return null;
    var synced = row.synced === true;
    return {
      id: d.id, attemptId: d.attemptId, rev: d.rev, record: d.record, synced: synced, savedAt: Number(row.savedAt) || 0,
      // 바탕 판을 모르는 미동기화 기록은 "새 기록"으로 본다(서버에 다른 내용이 있으면 충돌이 된다).
      baseRev: Number.isSafeInteger(row.baseRev) ? row.baseRev : synced ? d.rev : null,
      own: Array.isArray(row.own) ? row.own.filter(function (k) { return typeof k === "string"; }) : [],
      conflict: row.conflict && typeof row.conflict === "object" ? row.conflict : null,
      cloudBlocked: typeof row.cloudBlocked === "string" ? row.cloudBlocked : null,
    };
  }

  /** 화면 상태. 'failed'(일시적 전송 실패)는 이벤트로만 알린다. */
  function stateOf(e) { return e.synced ? "synced" : e.conflict ? "conflict" : e.cloudBlocked ? "too_large" : "pending"; }

  var SAVE_MESSAGES = {
    no_account: "로그인 계정의 기록 저장소가 열려 있지 않아 저장하지 않았습니다. 결과는 지우지 않았습니다.",
    stale: "저장하는 사이 계정이 바뀌어 저장하지 않았습니다. 결과는 지우지 않았습니다.",
    device_failed: "이 기기의 기록 저장소(IndexedDB)에 저장하지 못했습니다. 결과는 지우지 않았습니다. 저장 공간을 확인한 뒤 다시 저장하거나 결과를 내보내 주세요.",
    bad_uid: "계정 정보를 확인하지 못해 저장하지 않았습니다. 결과는 지우지 않았습니다.",
    bad_record: "기록 형식을 확인하지 못해 저장하지 않았습니다. 결과는 지우지 않았습니다.",
    // 아래 둘은 기기에는 저장하고 클라우드 저장만 멈출 때의 안내다.
    too_large: "이 기록이 클라우드 문서 한 개의 안전 한도(900KB)를 넘어 클라우드에 올리지 않았습니다. 이 기기에는 저장했고 내용은 자르지 않았습니다.",
    index_full: "이번 달 클라우드 기록 목록이 한도(2,000건 또는 900KB)에 닿아 클라우드에 올리지 않았습니다. 이 기기에는 저장했고 기존 기록은 지우지 않았습니다.",
  };

  function create(deps) {
    var d = deps || {};
    // remoteSeen·remoteFresh: 이번 연결에서 색인을 받았는가, 마지막 색인이 서버 응답인가(캐시 응답이 아닌가). 백업 완전성 판단에 쓴다(2F-1).
    var st = { uid: null, epoch: 0, loading: Promise.resolve(), loadError: null, local: new Map(), remote: new Map(), status: new Map(), conn: null, unwatch: null, flushing: null, again: false, remoteSeen: false, remoteFresh: false };
    // 기기 저장소 쓰기는 한 줄로 세운다. 전송 결과 반영이 그 사이 저장된 새 판을 옛 판으로 덮지 않게 한다.
    var chain = Promise.resolve();
    function serial(fn) { var p = chain.then(fn); chain = p.catch(function () {}); return p; }

    var now = function () { return d.now ? d.now() : Date.now(); };
    function emit(type, detail) { try { if (d.emit) d.emit(type, detail); } catch (e) {} }
    function changed() { emit("cpla-attempts-changed", { uid: st.uid }); }
    function setStatus(id, state, error) {
      st.status.set(String(id), state);
      emit("cpla-attempt-status", { id: id, state: state, error: error || null });
    }
    function env() { return d.env ? d.env() : null; }
    function writeEnabled() { return !!st.uid && flagsFor(env()).write; }
    function readEnabled() { return !!st.uid && flagsFor(env()).read; }

    function stopWatch() {
      if (st.unwatch) { try { st.unwatch(); } catch (e) {} }
      st.unwatch = null;
    }

    /** 범위를 연다(app.js applyScope가 부른다). 메모리는 즉시 비우므로 이전 계정 기록이 화면에 남지 않는다. uid가 없으면(로컬 모드) 닫힌 상태다. */
    function open(uid) {
      stopWatch();
      st.epoch++;
      st.uid = SPLIT.safeUid(uid);
      st.local = new Map(); st.remote = new Map(); st.status = new Map();
      st.conn = null; st.loadError = null; st.remoteSeen = false; st.remoteFresh = false;
      var epoch = st.epoch;
      if (!st.uid) { st.loading = Promise.resolve(); return st.loading; }
      if (!d.store) { st.loadError = new Error("no_store"); st.loading = Promise.resolve(); return st.loading; }
      var uidAtOpen = st.uid;
      st.loading = Promise.resolve()
        .then(function () { return d.store.list(uidAtOpen); })
        .then(function (rows) {
          if (epoch !== st.epoch) return;
          var flagged = [];
          (rows || []).forEach(function (row) {
            var e = readRow(row);
            if (!e) return;
            st.local.set(String(e.id), e);
            st.status.set(String(e.id), stateOf(e));
            if (e.conflict || e.cloudBlocked) flagged.push(e);
          });
          changed();
          flagged.forEach(function (e) { setStatus(e.id, stateOf(e)); }); // 다시 열 때도 충돌·용량 초과를 알린다
          flush();
        })
        .catch(function (e) { if (epoch === st.epoch) st.loadError = e; });
      return st.loading;
    }

    function countMonth(month, attemptId) {
      var ids = {};
      st.local.forEach(function (e) { if (SPLIT.monthOf(e.record) === month) ids[e.attemptId] = true; });
      st.remote.forEach(function (s) { if (String(s.date).slice(0, 7) === month) ids[s.attemptId] = true; });
      delete ids[attemptId];
      return Object.keys(ids).length;
    }

    /**
     * 새 기록 또는 고친 기록을 저장한다. 고칠 때는 판이 1 오른다. 기기 저장소 쓰기가 끝난 뒤에만 ok다.
     * 클라우드 용량 한도를 넘는 기록은 기기에만 저장하고 클라우드 저장을 멈춘다(cloudBlocked, 내용은 자르지 않는다).
     * 반환: Promise<{ ok:true, attemptId, rev, cloudBlocked, message } | { ok:false, reason, message }>
     */
    function save(record) {
      var uid = st.uid;
      var epoch = st.epoch;
      var failWith = function (reason, err) { return { ok: false, reason: reason, message: SAVE_MESSAGES[reason] || SAVE_MESSAGES.device_failed, error: err ? errorCode(err) : null }; };
      if (!uid) return Promise.resolve(failWith("no_account"));
      return st.loading.then(function () {
        return serial(function () {
          if (epoch !== st.epoch) return failWith("stale");
          if (st.loadError || !d.store) return failWith("device_failed", st.loadError);
          var prev = st.local.get(String(record && record.id));
          var rev = prev ? prev.rev + 1 : 1;
          var month = SPLIT.monthOf(record);
          var aid = SPLIT.attemptIdOf(record);
          var plan = SPLIT.planAttemptWrite({ uid: uid, record: record, rev: rev, savedAt: now(), monthItemCount: month ? countMonth(month, aid) : 0 });
          if (!plan.ok && plan.reason !== "too_large" && plan.reason !== "index_full") return failWith(plan.reason);
          var rec = plan.ok ? plan.attemptDoc.record : JSON.parse(JSON.stringify(record));
          var entry = {
            id: Number(record.id), attemptId: aid, rev: rev, record: rec, synced: false, savedAt: now(),
            baseRev: prev ? (prev.synced ? prev.rev : prev.baseRev) : null,
            own: (prev ? prev.own : []).concat([versionKey(rev, rec)]).slice(-OWN_KEEP),
            conflict: prev ? prev.conflict : null, // 서버가 이미 다른 내용으로 바뀐 기록은 고쳐도 여전히 충돌이다
            cloudBlocked: plan.ok ? null : plan.reason,
          };
          return Promise.resolve()
            .then(function () { return d.store.put(uid, toRow(entry)); })
            .then(function () {
              if (epoch === st.epoch) {
                st.local.set(String(entry.id), entry);
                setStatus(entry.id, stateOf(entry));
                changed();
                flush();
              }
              return { ok: true, attemptId: aid, rev: rev, cloudBlocked: entry.cloudBlocked, message: entry.cloudBlocked ? SAVE_MESSAGES[entry.cloudBlocked] : null };
            }, function (e) { return failWith("device_failed", e); });
        });
      });
    }

    /** 전송 결과를 이 계정 저장소의 지금 줄에 반영한다. 동기화 표시는 보낸 판이 그대로일 때만, 충돌·용량 표시는 새 판에도 이어진다. */
    function mark(uid, epoch, e, patch) {
      return serial(async function () {
        var cur = null;
        try { cur = readRow(await d.store.get(uid, KEY_PREFIX + e.attemptId)); } catch (err) { cur = null; }
        if (!cur) return;
        if (patch.synced && cur.rev !== e.rev) return; // 그 사이 새 판이 저장됐다. 그 판은 다음 전송이 보낸다.
        var next = Object.assign({}, cur, patch);
        try { await d.store.put(uid, toRow(next)); } catch (err) { if (epoch === st.epoch) setStatus(e.id, "failed", errorCode(err)); return; }
        if (epoch !== st.epoch) return;
        st.local.set(String(e.id), next);
        setStatus(e.id, stateOf(next));
      });
    }

    /** 미동기화 기록 하나를 보낸다. */
    async function pushOne(conn, uid, epoch, e) {
      var plan = SPLIT.planAttemptWrite({ uid: uid, record: e.record, rev: e.rev, savedAt: e.savedAt, monthItemCount: 0 });
      if (!plan.ok) { await mark(uid, epoch, e, { cloudBlocked: plan.reason }); return; }
      var res;
      try {
        res = await conn.commit(plan, { baseRev: e.baseRev, own: e.own });
      } catch (err) {
        if (epoch === st.epoch) setStatus(e.id, "failed", errorCode(err));
        return;
      }
      var v = res && res.v;
      if (v === "write") await mark(uid, epoch, e, { synced: true, baseRev: e.rev, own: [versionKey(e.rev, e.record)] });
      else if (v === "already") await mark(uid, epoch, e, { synced: true, rev: res.rev, baseRev: res.rev, own: [] });
      else if (v === "conflict") await mark(uid, epoch, e, { conflict: { serverRev: res.rev, at: now() } });
      else if (v === "index_full") await mark(uid, epoch, e, { cloudBlocked: "index_full" });
      else if (epoch === st.epoch) setStatus(e.id, "failed", "unknown_result");
    }

    /** 보낼 기록을 순서대로 보낸다. 충돌·용량 초과 기록은 다시 보내지 않는다(무한 재시도 방지). 연결이 없거나 쓰기가 꺼져 있으면 그대로 둔다. */
    function flush() {
      if (!st.conn || !writeEnabled()) return Promise.resolve();
      if (st.flushing) { st.again = true; return st.flushing.then(function () { return st.flushing; }); }
      var conn = st.conn, uid = st.uid, epoch = st.epoch;
      // 본문은 다음 틱에 시작한다. 바로 실행하면 보낼 것이 없을 때 finally의 `st.flushing = null`이
      // 아래 대입보다 먼저 끝나, 끝난 Promise가 st.flushing에 남고 이후 전송이 모두 막힌다.
      st.flushing = Promise.resolve().then(async function () {
        try {
          do {
            st.again = false;
            var pending = [];
            st.local.forEach(function (e) { if (!e.synced && !e.conflict && !e.cloudBlocked) pending.push(e); });
            pending.sort(function (a, b) { return a.id - b.id; });
            for (var i = 0; i < pending.length; i++) {
              if (st.conn !== conn || epoch !== st.epoch || !conn.isCurrent()) return;
              await pushOne(conn, uid, epoch, pending[i]);
            }
          } while (st.again && st.conn === conn && epoch === st.epoch);
        } finally {
          st.flushing = null;
          // 도는 사이 연결이 바뀌어 멈췄고 그동안 요청이 있었으면 지금 연결로 다시 돈다.
          if (st.again) { st.again = false; flush(); }
        }
      });
      return st.flushing;
    }

    /** firebase.js가 로그인 계정의 Firestore 연결을 넘긴다. 열린 범위의 uid와 다르면 받지 않는다. */
    function connect(adapter) {
      if (!adapter || !st.uid || adapter.uid !== st.uid) return false;
      stopWatch();
      st.conn = adapter;
      st.remoteSeen = false; st.remoteFresh = false;
      var epoch = st.epoch;
      if (readEnabled() && typeof adapter.watchIndex === "function") {
        st.unwatch = adapter.watchIndex(function (docs, meta) {
          if (epoch !== st.epoch || st.conn !== adapter) return;
          var m = new Map();
          SPLIT.readIndexDocs(docs).forEach(function (s) { m.set(String(s.id), s); });
          st.remote = m;
          st.remoteSeen = true;
          st.remoteFresh = !(meta && meta.fromCache);
          changed();
        }, function (err) { if (d.warn) d.warn("기록 색인 수신 오류:", errorCode(err)); });
      }
      flush();
      return true;
    }

    function disconnect() { stopWatch(); st.conn = null; st.remoteSeen = false; st.remoteFresh = false; }

    // ───────── 2F-1 백업·복구 ─────────

    /** 클라우드 기록 목록을 이번 연결에서 서버로부터 받았는가. 읽기가 꺼져 있으면(클라우드 기록을 쓰지 않음) 참이다. */
    function cloudChecked() { return !readEnabled() || !!(st.conn && st.remoteSeen && st.remoteFresh); }

    /** 백업 도중 변경 감지용 표지: 클라우드 색인 판 + 이 기기의 미동기화 기록 판·상태. 동기화된 사본(서버 판의 복사)은 넣지 않는다. */
    function backupStamp() {
      var parts = [];
      st.remote.forEach(function (s, k) { parts.push("r" + k + ":" + s.rev); });
      st.local.forEach(function (e, k) { if (!e.synced) parts.push("l" + k + ":" + e.rev + ":" + stateOf(e)); });
      return parts.sort().join(",");
    }

    function backupItem(e, sync) { return { attemptId: e.attemptId, id: e.id, rev: e.rev, record: e.record, sync: sync || stateOf(e) }; }

    /** 동시에 n개까지 비동기 작업을 돌린다. */
    function pool(items, fn) {
      var i = 0;
      var next = function () { if (i >= items.length) return Promise.resolve(); var it = items[i++]; return Promise.resolve().then(function () { return fn(it); }).then(next); };
      var ws = [];
      for (var n = 0; n < Math.min(4, items.length); n++) ws.push(next());
      return Promise.all(ws);
    }

    /**
     * 백업에 넣을 기록. 이 기기 사본 전부와, 클라우드 색인에만 있거나 이 기기 사본이 오래된 기록의 서버 문서.
     * 서버 문서는 색인과 판이 같을 때만 넣는다. 받지 못했거나 색인만 있고 문서가 없으면 missing에 사유와 함께 적는다.
     * 이 기기 판이 서버와 갈라졌으면(충돌, 또는 미동기화인데 서버 판이 바뀜) 서버 판은 attempts, 이 기기 판은 conflicts에 넣는다.
     * 받은 서버 문서는 상세 열람(fetchFull)과 같은 방식으로 이 기기 사본으로 둔다. 미동기화 판은 덮지 않는다.
     * 반환: Promise<{ attempts, conflicts, missing:[{ id, reason }], reasons } | null(그 사이 계정이 바뀜)>
     */
    function collectBackup() {
      var uid = st.uid, epoch = st.epoch, conn = st.conn;
      var out = { attempts: [], conflicts: [], missing: [], reasons: [] };
      if (!uid) return Promise.resolve(out);
      return st.loading.then(async function () {
        if (epoch !== st.epoch) return null;
        if (st.loadError || !d.store) out.reasons.push("device_unreadable");
        var cloud = readEnabled();
        if (!cloudChecked()) out.reasons.push("cloud_unchecked");
        var keys = {};
        st.remote.forEach(function (s, k) { keys[k] = true; });
        st.local.forEach(function (e, k) { keys[k] = true; });
        var ids = Object.keys(keys).sort(function (a, b) { return Number(a) - Number(b); });
        var stale = function (e, s) { return e.synced && s && e.rev < s.rev; };
        var diverged = function (e, s) { return !!e.conflict || (!e.synced && !!s && s.rev !== e.baseRev); };
        var need = cloud ? ids.filter(function (k) { var e = st.local.get(k), s = st.remote.get(k); return !e || stale(e, s) || diverged(e, s); }) : [];
        var server = {};
        var miss = function (k, reason) { var e = st.local.get(k), s = st.remote.get(k); out.missing.push({ id: (e || s).attemptId, reason: reason }); };
        await pool(need, async function (k) {
          var e = st.local.get(k), s = st.remote.get(k) || null;
          if (!conn || typeof conn.getAttempt !== "function") { miss(k, "offline"); return; }
          var doc;
          try { doc = await conn.getAttempt((e || s).attemptId); } catch (err) { miss(k, "fetch_failed"); return; }
          if (epoch !== st.epoch) return;
          if (!doc) { miss(k, s ? "no_detail" : "fetch_failed"); return; } // 색인에는 있는데 상세 문서가 없다
          if (s && doc.rev !== s.rev) { miss(k, "mismatch"); return; }
          server[k] = doc;
          await serial(async function () {
            var cur = st.local.get(k);
            if (epoch !== st.epoch || (cur && (!cur.synced || cur.rev >= doc.rev))) return;
            var entry = { id: doc.id, attemptId: doc.attemptId, rev: doc.rev, record: doc.record, synced: true, savedAt: now(), baseRev: doc.rev, own: [], conflict: null, cloudBlocked: null };
            try { await d.store.put(uid, toRow(entry)); } catch (err) { return; } // 사본 저장 실패는 백업을 막지 않는다
            if (epoch !== st.epoch) return;
            st.local.set(k, entry);
            st.status.set(k, "synced");
          });
        });
        if (epoch !== st.epoch) return null;
        ids.forEach(function (k) {
          var e = st.local.get(k), s = st.remote.get(k), srv = server[k];
          var srvItem = srv ? { attemptId: srv.attemptId, id: srv.id, rev: srv.rev, record: srv.record, sync: "synced" } : null;
          if (!e) { if (srvItem) out.attempts.push(srvItem); return; }
          if (!cloud) { out.attempts.push(backupItem(e)); return; }
          if (stale(e, s) && srvItem) { out.attempts.push(srvItem); return; }
          if (diverged(e, s) && !(srv && sameContent(srv.record, e.record))) {
            if (srvItem) out.attempts.push(srvItem);
            out.conflicts.push(backupItem(e));
            return;
          }
          out.attempts.push(backupItem(e)); // 옛 판밖에 없으면 그 판이라도 넣는다(missing에 적혀 있어 전체 백업으로 표시되지 않는다)
        });
        if (Object.keys(server).length) changed();
        return out;
      });
    }

    /**
     * 복구 판단용 지금 데이터. 이 기기 사본이 최신이면 그 값, 클라우드 색인에만 있으면 서버 문서 하나를 읽는다.
     * 반환: Promise<{ exists, verified, record? }>. verified=false면 같은지 확인하지 못한 것이다(복구는 덮지 않고 사본으로 둔다).
     */
    function lookup(id) {
      var k = String(id), epoch = st.epoch, conn = st.conn;
      var e = st.local.get(k), s = st.remote.get(k);
      if (e && (!s || !e.synced || e.rev >= s.rev)) return Promise.resolve({ exists: true, verified: true, record: e.record });
      if (!s) return Promise.resolve({ exists: false, verified: cloudChecked() });
      if (!conn || typeof conn.getAttempt !== "function") return Promise.resolve({ exists: true, verified: false });
      return Promise.resolve(conn.getAttempt(s.attemptId)).then(function (doc) {
        if (epoch !== st.epoch || !doc || doc.rev !== s.rev) return { exists: true, verified: false };
        return { exists: true, verified: true, record: doc.record };
      }, function () { return { exists: true, verified: false }; });
    }

    /**
     * 복구: 이 기기·클라우드 색인에 없는 기록만 '미동기화 새 기록(바탕 판 없음)'으로 기기에 넣고 기존 전송 경로로 올린다.
     * 이미 있는 기록은 건드리지 않는다(호출자가 거른 뒤에도 여기서 다시 확인한다).
     * 올리는 사이 서버에 같은 ID가 생겼으면 기존 판단 규칙이 덮지 않고 충돌로 보존한다.
     * 반환: Promise<{ added:[id], skipped:[id], failed:[id] }>
     */
    function importRecords(items) {
      var uid = st.uid, epoch = st.epoch;
      var list = Array.isArray(items) ? items : [];
      var res = { added: [], skipped: [], failed: [] };
      if (!uid || !d.store) { list.forEach(function (x) { res.failed.push(x.id); }); return Promise.resolve(res); }
      return st.loading.then(function () {
        return serial(async function () {
          for (var i = 0; i < list.length; i++) {
            var x = list[i], k = String(x.id);
            if (epoch !== st.epoch || st.loadError) { res.failed.push(x.id); continue; }
            if (st.local.has(k) || st.remote.has(k)) { res.skipped.push(x.id); continue; }
            var entry = { id: x.id, attemptId: x.attemptId, rev: x.rev, record: x.record, synced: false, savedAt: now(), baseRev: null, own: [], conflict: null, cloudBlocked: null };
            try { await d.store.put(uid, toRow(entry)); } catch (err) { res.failed.push(x.id); continue; }
            if (epoch !== st.epoch) { res.failed.push(x.id); continue; }
            st.local.set(k, entry);
            st.status.set(k, "pending");
            res.added.push(x.id);
          }
        });
      }).then(function () {
        if (res.added.length && epoch === st.epoch) { changed(); flush(); }
        return res;
      });
    }

    function entries() {
      var out = [];
      st.local.forEach(function (e) { out.push({ rev: e.rev, record: e.record, unsynced: !e.synced }); });
      return out;
    }
    function summaries() { return Array.from(st.remote.values()); }
    function has(id) { return st.local.has(String(id)); }
    /** 이 기기에만 있는 기록 수(충돌·용량 초과 포함). 로그아웃 확인에 쓴다. */
    function pendingCount() { var n = 0; st.local.forEach(function (e) { if (!e.synced) n++; }); return n; }
    function statusOf(id) { return st.status.get(String(id)) || null; }

    /**
     * 기록 상세. 이 기기 사본이 색인 판보다 오래되지 않았으면 읽지 않는다(요구 4.18). 아니면 기록 문서 하나만 읽어 사본으로 둔다.
     * 이 기기의 미동기화 판(충돌 포함)은 서버 값으로 덮지 않는다.
     */
    function fetchFull(id) {
      var k = String(id), uid = st.uid, epoch = st.epoch, conn = st.conn;
      var loc = st.local.get(k), sum = st.remote.get(k);
      if (loc && (!loc.synced || !sum || loc.rev >= sum.rev)) return Promise.resolve(loc.record);
      if (!sum || !conn || typeof conn.getAttempt !== "function") return Promise.resolve(loc ? loc.record : null);
      return Promise.resolve(conn.getAttempt(sum.attemptId)).then(function (doc) {
        if (epoch !== st.epoch) return null;
        if (!doc || String(doc.id) !== k) return loc ? loc.record : null;
        return serial(async function () {
          var cur = st.local.get(k);
          if (cur && (!cur.synced || cur.rev >= doc.rev)) return cur.record;
          var entry = { id: doc.id, attemptId: doc.attemptId, rev: doc.rev, record: doc.record, synced: true, savedAt: now(), baseRev: doc.rev, own: [], conflict: null, cloudBlocked: null };
          try { await d.store.put(uid, toRow(entry)); } catch (e) {} // 사본 저장 실패는 화면 표시를 막지 않는다(다음에 다시 읽는다)
          if (epoch !== st.epoch) return null;
          st.local.set(k, entry);
          st.status.set(k, "synced");
          changed();
          return doc.record;
        });
      }, function () { return loc ? loc.record : null; });
    }

    return {
      KEY_PREFIX: KEY_PREFIX,
      SAVE_MESSAGES: SAVE_MESSAGES,
      flagsFor: flagsFor,
      open: open,
      ready: function () { return st.loading; },
      uid: function () { return st.uid; },
      writeEnabled: writeEnabled,
      readEnabled: readEnabled,
      save: save,
      flush: flush,
      connect: connect,
      disconnect: disconnect,
      entries: entries,
      summaries: summaries,
      has: has,
      pendingCount: pendingCount,
      statusOf: statusOf,
      fetchFull: fetchFull,
      cloudChecked: cloudChecked,
      backupStamp: backupStamp,
      collectBackup: collectBackup,
      lookup: lookup,
      importRecords: importRecords,
    };
  }

  /**
   * firebase.js가 넘기는 Firestore 기본 함수로 연결을 만든다. 경로는 이 연결의 uid로만 만든다.
   * o: { uid, isCurrent(), runTransaction(fn), ref(path), coll(path), getDoc, onSnapshot }
   * commit(plan, { baseRev, own }): 한 트랜잭션에서 기록 문서와 월 색인을 읽고
   *   - 서버 판이 이 판의 바탕 판이거나 이 기기가 보낸 판이면 → 기록 문서 set + 월 색인 set(merge) (원자적, 요구 4.21)
   *   - 서버에 같은 내용이 이미 있으면 → 'already'(정상 재전송, 쓰지 않음)
   *   - 그 밖(다른 기기가 고침, 같은 판 번호에 다른 내용 포함) → 'conflict'(쓰지 않음)
   *   - 서버의 기존 월 색인(다른 기기 항목 포함)에 이 항목을 더한 최종 색인이 한도를 넘으면 → 'index_full'(쓰지 않음)
   */
  function firestoreAdapter(o) {
    var uid = SPLIT.safeUid(o && o.uid);
    return {
      uid: uid,
      isCurrent: function () { return !!uid && o.isCurrent(); },
      commit: function (plan, meta) {
        if (!uid || plan.attemptPath !== SPLIT.attemptPath(uid, plan.attemptId) || plan.indexPath !== SPLIT.indexPath(uid, plan.month)) {
          return Promise.reject(new Error("path_mismatch"));
        }
        var m = meta || {};
        var own = Array.isArray(m.own) ? m.own : [];
        return o.runTransaction(async function (tx) {
          var aref = o.ref(plan.attemptPath);
          var iref = o.ref(plan.indexPath);
          var snap = await tx.get(aref);
          var isnap = await tx.get(iref);
          var server = null;
          if (snap.exists()) {
            server = SPLIT.readAttemptDoc(snap.data());
            if (!server) throw new Error("server_unreadable"); // 읽을 수 없는 서버 문서는 덮지 않는다
          }
          var decision = SPLIT.decideAttemptWrite({
            serverRev: server ? server.rev : null,
            baseRev: m.baseRev == null ? null : m.baseRev,
            sameContent: !!server && sameContent(server.record, plan.attemptDoc.record),
            serverIsOwn: !!server && own.indexOf(versionKey(server.rev, server.record)) >= 0,
          });
          if (decision === "already" || decision === "conflict") return { v: decision, rev: server.rev };
          var cap = SPLIT.projectIndex(isnap.exists() ? isnap.data() : null, plan);
          if (!cap.ok) return { v: "index_full", bytes: cap.bytes, count: cap.count };
          tx.set(aref, plan.attemptDoc);
          tx.set(iref, plan.indexPatch, { merge: true });
          return { v: "write" };
        });
      },
      getAttempt: function (attemptId) {
        return o.getDoc(o.ref(SPLIT.attemptPath(uid, attemptId))).then(function (s) { return s.exists() ? SPLIT.readAttemptDoc(s.data()) : null; });
      },
      watchIndex: function (next, error) {
        return o.onSnapshot(o.coll(SPLIT.indexCollectionPath(uid)), function (qs) {
          var docs = [];
          qs.forEach(function (doc) { docs.push(doc.data()); });
          next(docs, { fromCache: !!(qs.metadata && qs.metadata.fromCache) });
        }, error);
      },
    };
  }

  var studyStore = {
    list: function (uid) {
      return root.CPLAStudyStore.listSessions(uid).then(function (rows) {
        return (rows || []).filter(function (r) { return r && typeof r.materialId === "string" && r.materialId.indexOf(KEY_PREFIX) === 0; });
      });
    },
    get: function (uid, key) { return root.CPLAStudyStore.getSession(uid, key); },
    put: function (uid, row) { return root.CPLAStudyStore.saveSession(uid, row); },
  };

  var api = create({
    store: root.CPLAStudyStore ? studyStore : null,
    env: function () { var e = root.CPLAFirebaseEnv; return e && !e.blocked ? e.env : null; },
    emit: function (type, detail) { if (typeof root.dispatchEvent === "function" && typeof root.CustomEvent === "function") root.dispatchEvent(new root.CustomEvent(type, { detail: detail })); },
    warn: function () { if (root.console) root.console.warn.apply(root.console, arguments); },
  });
  api.create = create;
  api.firestoreAdapter = firestoreAdapter;
  api.FLAGS = FLAGS;
  api.versionKey = versionKey;
  if (typeof root.addEventListener === "function") root.addEventListener("online", function () { api.flush(); });

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLAAttemptStore = api;
})(typeof window !== "undefined" ? window : globalThis);
