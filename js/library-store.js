/**
 * CPLA 트레이너 — 학습자료 회차 저장소 (2E, 작업 6.21의 회차 문서 부분)
 *
 * 분리 대상: 2E 쓰기가 켜진 상태에서 새로 만든 자료(PDF)와 회차. 기존 db.studyMaterials·studyRounds·questions는 옮기지 않는다.
 * 앱 메모리 DB(app.js의 db)에는 기존 자료와 분리 자료를 합친 뷰가 들어 있다(mergeInto). 화면·응시·채점 어댑터는 그 뷰를 그대로 읽는다.
 * 본문서·localStorage·백업 복구 경로에는 분리 자료를 뺀 값만 간다(legacyView). 분리 자료의 변경은 capture가 이 저장소로 보낸다.
 *
 * 저장 순서(2D attempt-store와 같은 원칙):
 *  (1) 이 계정의 기기 저장소(IndexedDB `sessions`, 키 'libround:'+roundKey)에 '미동기화'로 쓴다.
 *  (2) firebase.js가 연결해 준 Firestore로 상세 문서와 색인 문서를 한 트랜잭션에 쓴다(같은 판·같은 해시).
 *  (3) 서버가 확인한 판만 '동기화됨'으로 바꾼다. 실패하면 미동기화로 남고 다음 연결·온라인 복귀·새 저장 때 다시 보낸다.
 * 다른 기기가 먼저 고쳤으면(바탕 판이 바뀜) 덮지도 버리지도 않고 '충돌'로 남긴다. 충돌·용량 초과 회차는 자동으로 다시 보내지 않는다.
 * 삭제는 status:'deleted' 표시(논리적 삭제)뿐이다. 이 모듈은 어떤 행·문서도 지우지 않는다.
 * 없어진 항목을 삭제로 추론하지 않는다(가져오기·클라우드 교체로 메모리 배열이 바뀌어도 분리 자료는 그대로다). 문항 삭제·회차 삭제는 명시적 함수로만 한다.
 * 같은 회차 키가 기존 구조에도 있으면 기존 자료가 우선이고, 분리 자료는 지우지 않고 숨긴다(shadowed).
 * 저장소·Firestore·이벤트는 create(deps)로 주입한다(테스트는 가짜를 넣는다). 브라우저 기본 인스턴스는 window.CPLALibraryStore.
 */
(function (root) {
  "use strict";

  var SPLIT = root.CPLAStorageSplit;
  var AG = root.CPLAAccountGuard; // stableStringify·fallbackHash(내용 비교용)만 쓴다
  var ROUND_PREFIX = "libround:";
  var MAT_PREFIX = "libmat:";
  // shortcut: 동기화 없이 같은 회차를 50번 넘게 고치면 오래된 자기 판 표지를 잊어 충돌로 볼 수 있다(데이터는 보존된다). 그런 사용이 생기면 상한을 올린다.
  var OWN_KEEP = 50;
  // 환경별 플래그. 쓰기 ≠ 읽기: 쓰기를 꺼도 이미 분리 저장한 자료는 계속 읽는다(이 기기 사본은 플래그와 관계없이 보인다).
  // 운영은 Firestore 규칙 확인(요구 5.17)과 PO 승인 전까지 둘 다 끈다. 운영에서는 새 자료가 기존 구조로 저장된다(2E 이전과 같다).
  var FLAGS = Object.freeze({
    qa: Object.freeze({ read: true, write: true }),
    prod: Object.freeze({ read: false, write: false }),
  });
  var OFF = Object.freeze({ read: false, write: false });

  var NOTICES = {
    conflict: "다른 기기에서도 수정되어 클라우드에 올리지 않았습니다. 이 기기의 자료는 지우지 않고 보존했습니다. 자동으로 덮어쓰지 않습니다.",
    too_large: "클라우드 문서 한 개의 안전 한도(900KB)를 넘어 클라우드에 올리지 않았습니다. 이 기기에는 저장했고 원문은 자르지 않았습니다.",
    device_failed: "이 기기 저장소(IndexedDB)에 저장하지 못했습니다. 화면의 자료는 지우지 않았습니다. 저장 공간을 확인한 뒤 다시 저장해 주세요.",
    shadowed: "같은 회차가 기존 저장 구조에도 있어 기존 자료를 표시합니다. 새 저장 구조의 자료는 지우지 않고 보존했습니다.",
    newer_version: "다른 기기에서 새 버전 앱으로 저장한 학습자료가 있어 이 화면에 표시하지 못했습니다. 새로고침하면 볼 수 있습니다. 작성 중인 답안은 이 기기에 자동 저장되며, 응시 중이면 제출한 뒤 새로고침해 주세요.",
    load_failed: "이 기기의 학습자료 저장소(IndexedDB)를 열지 못해 새 저장 구조의 학습자료를 불러오지 못했습니다. 새로 만드는 자료는 기존 방식으로 저장합니다.",
  };
  var STATE_LABELS = {
    synced: "클라우드 동기화 완료",
    pending: "클라우드 동기화 대기",
    failed: "클라우드 동기화 실패(다시 시도합니다)",
    conflict: "클라우드 확인 필요(다른 기기에서도 수정됨)",
    too_large: "이 기기에만 저장(클라우드 문서 한도 900KB 초과)",
    device_failed: "이 기기 저장 실패",
  };

  function flagsFor(env) { return Object.prototype.hasOwnProperty.call(FLAGS, env) ? FLAGS[env] : OFF; }
  function errorCode(e) { return String((e && (e.code || e.message)) || "sync_failed"); }
  function clone(v) { return v == null ? null : JSON.parse(JSON.stringify(v)); }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function stable(v) { return AG.stableStringify(v); }
  function versionKey(rev, hash) { return rev + ":" + hash; }
  function roundKey(r) { return r && typeof r === "object" ? SPLIT.roundKeyOf(r.materialId, r.roundId) : null; }
  function contentOf(e) { return { status: e.status, round: e.round, questions: e.questions, material: e.material }; }
  function stableOf(e) { if (e._stable == null) e._stable = stable(contentOf(e)); return e._stable; }
  function labelOf(e) {
    var r = (e && e.round) || {};
    var t = (e && e.material && e.material.title) || (r && r.title) || "";
    return (t ? t + " · " : "") + "제" + (r.roundNo == null ? "?" : r.roundNo) + "회";
  }
  function stateOf(e) { return e.synced ? "synced" : e.conflict ? "conflict" : e.cloudBlocked ? "too_large" : "pending"; }

  /** 2F-2: 행·문서의 초기화 세대. 없거나 0이면 0(세대 0 계정의 행·문서는 2F-1과 같은 모양이다). */
  function genOf(v) { var g = v && v.gen; return Number.isSafeInteger(g) && g > 0 ? g : 0; }

  function toRow(e) {
    var row = {
      materialId: ROUND_PREFIX + e.key, v: 1, kind: "libround", key: e.key, matId: e.materialId, roundId: e.roundId,
      rev: e.rev, status: e.status, round: e.round, questions: e.questions, material: e.material, hash: e.hash,
      synced: !!e.synced, savedAt: e.savedAt, baseRev: e.baseRev == null ? null : e.baseRev, own: e.own || [],
      conflict: e.conflict || null, cloudBlocked: e.cloudBlocked || null,
    };
    if (genOf(e)) row.gen = e.gen; // 만들어진(또는 받은) 세대. 이 모듈은 이 값을 바꾸지 않는다(2F-2 조건 3).
    if (e.migrated) row.migrated = true; // 2F-2 선택형 이전으로 복사한 회차(원래 위치 정리 전)
    return row;
  }

  /** 저장소 한 줄 → 회차. 형식이 틀리면 null(지우지 않고 무시한다). */
  function readRow(row) {
    if (!row || row.v !== 1 || row.kind !== "libround" || typeof row.materialId !== "string") return null;
    var key = SPLIT.roundKeyOf(row.matId, row.roundId);
    if (!key || key !== row.key || row.materialId !== ROUND_PREFIX + key) return null;
    if (!Number.isSafeInteger(row.rev) || row.rev < 1 || (row.status !== "active" && row.status !== "deleted")) return null;
    if (!row.round || typeof row.round !== "object" || !Array.isArray(row.questions)) return null;
    var synced = row.synced === true;
    var e = {
      key: key, materialId: row.matId, roundId: row.roundId, rev: row.rev, status: row.status,
      round: row.round, questions: row.questions, material: row.material && typeof row.material === "object" ? row.material : null,
      hash: typeof row.hash === "string" ? row.hash : "", synced: synced, savedAt: Number(row.savedAt) || 0,
      baseRev: Number.isSafeInteger(row.baseRev) ? row.baseRev : synced ? row.rev : null,
      own: Array.isArray(row.own) ? row.own.filter(function (k) { return typeof k === "string"; }) : [],
      conflict: row.conflict && typeof row.conflict === "object" ? row.conflict : null,
      cloudBlocked: typeof row.cloudBlocked === "string" ? row.cloudBlocked : null,
      gen: genOf(row),
    };
    if (row.migrated === true) e.migrated = true;
    if (!e.hash) e.hash = AG.fallbackHash(stableOf(e));
    return e;
  }

  function readMatRow(row) {
    if (!row || row.v !== 1 || row.kind !== "libmat" || typeof row.id !== "string" || row.materialId !== MAT_PREFIX + row.id) return null;
    return { material: row.material && typeof row.material === "object" ? row.material : null, deleted: row.deleted === true };
  }

  /** 같은 id의 문항은 메모리 값으로, 메모리에 없는 문항은 저장된 값 그대로 둔다(없어진 것을 삭제로 보지 않는다). */
  function overlay(stored, mem) {
    var byId = {};
    mem.forEach(function (q) { byId[String(q.id)] = q; });
    var seen = {};
    var out = arr(stored).map(function (q) {
      var id = String(q && q.id);
      seen[id] = true;
      return byId[id] ? clone(byId[id]) : q;
    });
    mem.forEach(function (q) {
      var id = String(q.id);
      if (!seen[id]) { seen[id] = true; out.push(clone(q)); }
    });
    return out;
  }

  function create(deps) {
    var d = deps || {};
    var epoch = 0;
    var st = fresh(null);
    function fresh(uid) {
      return {
        uid: uid, loading: Promise.resolve(), loaded: false, loadError: null,
        rounds: new Map(), mats: new Map(), legacyKeys: new Set(), legacyMats: new Set(), claimedKeys: new Set(), claimedMats: new Set(),
        remote: new Map(), status: new Map(), unsaved: new Set(), fetching: new Set(), noticed: new Set(),
        baseOverride: new Map(), remoteSeq: 0,
        primed: false, createdFor: null, created: {}, conn: null, unwatch: null, flushing: null, again: false,
        remoteSeen: false, remoteFresh: false, // 이번 연결에서 색인을 받았는가, 마지막 색인이 서버 응답인가(2F-1 백업 완전성)
        // 2F-2: 본문서의 초기화 세대·쓰기 차단, 서버 상태를 받았는가, 이 기기 초기화 진행 중, 세대로 거르기 전의 색인 문서
        gen: 0, blocked: false, serverKnown: true, frozen: false, remoteDocs: [], remoteMeta: null,
      };
    }
    /** 이전 세대 회차(보류). 다른 기기의 초기화 뒤에도 지우지 않고 보관하며, 화면·전송·복원에서 뺀다. */
    function held(e) { return !!e && e.rev >= 1 && genOf(e) < st.gen; }
    // shortcut: 회차가 하나도 없는 분리 자료 행(libmat)에는 세대가 없어 다른 기기 초기화 뒤에도 보인다. 그런 자료가 실제로 남으면 자료 행에도 세대를 둔다.
    function matHeld(id) {
      var any = false, live = false;
      st.rounds.forEach(function (e, k) { if (e.materialId === id && e.rev >= 1 && !st.legacyKeys.has(k)) { any = true; if (!held(e)) live = true; } });
      return any && !live;
    }
    // 기기 저장소 쓰기는 한 줄로 세운다. 전송 결과 반영이 그 사이 저장된 새 판을 옛 판으로 덮지 않게 한다.
    var chain = Promise.resolve();
    function serial(fn) { var p = chain.then(fn); chain = p.catch(function () {}); return p; }

    var now = function () { return d.now ? d.now() : Date.now(); };
    function emit(type, detail) { try { if (d.emit) d.emit(type, detail); } catch (e) {} }
    function changed(reason) { emit("cpla-library-changed", { uid: st.uid, reason: reason }); }
    function notice(state, key, label) {
      var k = state + ":" + (key || "");
      if (st.noticed.has(k)) return;
      st.noticed.add(k);
      emit("cpla-library-status", { key: key || null, state: state, label: label || null, message: NOTICES[state] || null });
    }
    function setStatus(key, state, error) {
      st.status.set(key, state);
      var e = st.rounds.get(key);
      emit("cpla-library-status", { key: key, state: state, error: error || null, label: e ? labelOf(e) : null, message: NOTICES[state] || null });
    }
    function env() { return d.env ? d.env() : null; }
    function writeEnabled() { return !!st.uid && flagsFor(env()).write; }
    function readEnabled() { return !!st.uid && flagsFor(env()).read; }
    function usable() { return !!st.uid && st.loaded && !st.loadError && !!d.store; }

    function stopWatch() {
      if (st.unwatch) { try { st.unwatch(); } catch (e) {} }
      st.unwatch = null;
    }

    /** 범위를 연다(app.js applyScope가 부른다). 메모리는 즉시 비우므로 이전 계정 자료가 남지 않는다. uid가 없으면(로컬 모드) 닫힌 상태다. */
    function open(uid) {
      stopWatch();
      epoch++;
      st = fresh(SPLIT.safeUid(uid));
      var ep = epoch;
      if (!st.uid) return st.loading;
      if (!d.store) { st.loadError = new Error("no_store"); return st.loading; }
      var u = st.uid;
      st.loading = Promise.resolve()
        .then(function () { return d.store.list(u); })
        .then(function (rows) {
          if (ep !== epoch) return;
          var flagged = [];
          (rows || []).forEach(function (row) {
            var mrow = readMatRow(row);
            if (mrow) { st.mats.set(row.id, mrow); return; }
            var e = readRow(row);
            if (!e) return;
            st.rounds.set(e.key, e);
            st.status.set(e.key, stateOf(e));
            if (e.conflict || e.cloudBlocked) flagged.push(e);
          });
          st.loaded = true;
          changed("load");
          flagged.forEach(function (e) { setStatus(e.key, stateOf(e)); }); // 다시 열 때도 충돌·용량 초과를 알린다
          flush();
        })
        .catch(function (e) {
          if (ep !== epoch) return;
          st.loadError = e;
          notice("load_failed");
        });
      return st.loading;
    }

    // ───────── 분류 ─────────

    function isSplitKey(k) { return !!k && st.rounds.has(k) && !st.legacyKeys.has(k); }
    function splitMatSet() {
      var s = new Set();
      st.mats.forEach(function (m, id) { if (!st.legacyMats.has(id)) s.add(id); });
      st.rounds.forEach(function (e) { if (e.material && !st.legacyMats.has(e.materialId)) s.add(e.materialId); });
      return s;
    }
    function isSplitMaterial(id) { return !!id && splitMatSet().has(id); }

    /**
     * 기존 구조의 값(클라우드 본문서·가져온 파일)에 든 키를 기억한다. 이 키는 분리 자료로 보지 않는다(같은 키가 겹치면 기존 자료 우선).
     * skipClaimed: 메모리 DB를 읽을 때(prime) 이번에 새로 만든 분리 키는 빼고 기억한다.
     */
    function noteLegacy(src, skipClaimed) {
      var s = src || {};
      var skipK = function (k) { return skipClaimed && st.claimedKeys.has(k); };
      arr(s.studyMaterials).forEach(function (m) { if (m && typeof m.materialId === "string" && !(skipClaimed && st.claimedMats.has(m.materialId))) st.legacyMats.add(m.materialId); });
      arr(s.studyRounds).forEach(function (r) { var k = roundKey(r); if (k && !skipK(k)) st.legacyKeys.add(k); });
      arr(s.questions).forEach(function (q) { var k = SPLIT.questionKeyOf(q); if (k && !skipK(k)) st.legacyKeys.add(k); });
    }
    /** 불러온 뒤 처음 만나는 메모리 DB는 아직 기존 구조의 값뿐이다(이번에 새로 만든 분리 자료 제외). 그 값을 기존 키로 기억한다. */
    function prime(dbv) {
      if (st.primed || !st.loaded) return;
      st.primed = true;
      noteLegacy(dbv, true);
    }

    function canClaim() { return usable() && writeEnabled(); }
    function claimMaterial(materialId) {
      if (!canClaim() || !SPLIT.roundKeyOf(materialId, "r") || st.legacyMats.has(materialId)) return false;
      if (!st.mats.has(materialId)) st.mats.set(materialId, { material: null, deleted: false });
      st.claimedMats.add(materialId);
      return true;
    }
    function wouldClaimRound(materialId, roundId) {
      var k = SPLIT.roundKeyOf(materialId, roundId);
      if (!k || !usable() || st.legacyKeys.has(k)) return false;
      return st.rounds.has(k) || isSplitMaterial(materialId) || writeEnabled();
    }
    /** 새 회차를 분리 대상으로 정한다. 분리 자료(PDF)의 회차는 쓰기 플래그와 관계없이 분리한다(기존 구조에 둘 자료 레코드가 없다). */
    function claimRound(materialId, roundId) {
      if (!wouldClaimRound(materialId, roundId)) return false;
      var k = SPLIT.roundKeyOf(materialId, roundId);
      if (!st.rounds.has(k)) {
        st.rounds.set(k, { key: k, materialId: materialId, roundId: roundId, rev: 0, status: "active", round: null, questions: [], material: null, hash: "", synced: false, savedAt: 0, baseRev: null, own: [], conflict: null, cloudBlocked: null });
        st.claimedKeys.add(k);
      }
      return true;
    }

    // ───────── 합친 뷰와 기존 구조 투영 ─────────

    function bestSnapshot(id) {
      var best = null;
      st.rounds.forEach(function (e) {
        if (e.materialId !== id || !e.material || e.material.materialId !== id) return;
        if (!best) { best = e; return; }
        var ua = String(e.material.updatedAt || ""), ub = String(best.material.updatedAt || "");
        if (ua > ub || (ua === ub && e.rev > best.rev)) best = e;
      });
      return best ? best.material : null;
    }

    /**
     * 자료 레코드의 현재 값: 이 기기가 고친 사본(libmat 행)과 회차 문서에 실린 가장 최근 스냅샷 중 updatedAt이 더 늦은 쪽.
     * 다른 기기가 나중에 고친 자료명이 이 기기의 오래된 사본에 가려지지 않게 한다.
     */
    function effMaterial(id) {
      var row = st.mats.get(id);
      var m = row && row.material ? row.material : null;
      var snap = bestSnapshot(id);
      if (!m || (snap && String(snap.updatedAt || "") > String(m.updatedAt || ""))) return snap || m;
      return m;
    }
    /** 이 기기가 아는 회차가 있고 모두 삭제 표시된 자료(다른 기기가 삭제한 자료). 회차가 아직 없는 새 자료는 아니다. */
    function allRoundsDeleted(id) {
      var any = false, active = false;
      st.rounds.forEach(function (e, k) {
        if (e.materialId !== id || e.rev < 1 || st.legacyKeys.has(k) || held(e)) return;
        any = true;
        if (e.status === "active") active = true;
      });
      return any && !active;
    }

    /** 화면에 합쳐 보일 분리 자료(활성 회차, 그 문항, 분리 자료 레코드). 기존 키와 겹치는 회차는 숨긴다. */
    function view() {
      var out = { materials: [], rounds: [], questions: [] };
      var matIds = new Set();
      st.rounds.forEach(function (e, k) {
        if (e.status !== "active" || !e.round || held(e)) return; // 보류 회차는 화면에 보이지 않는다(2F-2 P4)
        if (st.legacyKeys.has(k)) { if (!e.migrated) notice("shadowed", k, labelOf(e)); return; } // 이전(복사) 중인 회차는 정리 전까지 기존 자료가 보인다(안내 없음)
        out.rounds.push(clone(e.round));
        e.questions.forEach(function (q) { out.questions.push(clone(q)); });
        if (e.material) matIds.add(e.materialId);
      });
      st.mats.forEach(function (m, id) { if (m.material) matIds.add(id); });
      matIds.forEach(function (id) {
        if (st.legacyMats.has(id)) return;
        var row = st.mats.get(id);
        if (row && row.deleted) return;
        if (allRoundsDeleted(id) || matHeld(id)) return; // 다른 기기가 모든 회차를 삭제 표시한 자료·보류 회차만 남은 자료: 빈 자료 카드를 남기지 않는다
        var m = effMaterial(id);
        if (m) out.materials.push(clone(m));
      });
      return out;
    }

    /** 메모리 DB의 분리 자료를 저장소 값으로 다시 맞춘다. 기존 자료는 건드리지 않는다. */
    function mergeInto(dbv) {
      if (!dbv || typeof dbv !== "object") return;
      if (st.createdFor !== dbv) { st.createdFor = dbv; st.created = {}; }
      if (!st.loaded) return;
      prime(dbv);
      var sm = splitMatSet();
      if (!st.rounds.size && !sm.size) return;
      var v = view();
      if (!Array.isArray(dbv.studyMaterials) && v.materials.length) { dbv.studyMaterials = []; st.created.studyMaterials = true; }
      if (!Array.isArray(dbv.studyRounds) && v.rounds.length) { dbv.studyRounds = []; st.created.studyRounds = true; }
      if (!Array.isArray(dbv.questions)) dbv.questions = [];
      if (Array.isArray(dbv.studyMaterials)) dbv.studyMaterials = dbv.studyMaterials.filter(function (m) { return !(m && sm.has(m.materialId)); }).concat(v.materials);
      if (Array.isArray(dbv.studyRounds)) dbv.studyRounds = dbv.studyRounds.filter(function (r) { return !isSplitKey(roundKey(r)); }).concat(v.rounds);
      dbv.questions = dbv.questions.filter(function (q) { return !isSplitKey(SPLIT.questionKeyOf(q)); }).concat(v.questions);
    }

    /** 본문서·localStorage에 쓸 값: 분리 자료를 뺀 메모리 DB. 분리 자료가 없으면 같은 객체를 그대로 돌려준다(2E 이전과 같은 값). */
    function legacyView(dbv) {
      if (!dbv || typeof dbv !== "object") return dbv;
      prime(dbv);
      var sm = splitMatSet();
      if (!st.rounds.size && !sm.size) return dbv;
      var out = Object.assign({}, dbv);
      var keep = {
        studyMaterials: function (m) { return !(m && sm.has(m.materialId)); },
        studyRounds: function (r) { return !isSplitKey(roundKey(r)); },
        questions: function (q) { return !isSplitKey(SPLIT.questionKeyOf(q)); },
      };
      Object.keys(keep).forEach(function (k) {
        if (!Array.isArray(dbv[k])) return;
        var f = dbv[k].filter(keep[k]);
        // 합친 뷰를 만들며 새로 만든 배열이 비면 키째 뺀다(기존 구조 값과 같게).
        if (!f.length && k !== "questions" && st.createdFor === dbv && st.created[k]) delete out[k];
        else out[k] = f;
      });
      return out;
    }

    /** 가져오는 값(백업 파일)에서 이 기기에 분리 저장된 자료를 뺀다. 복구가 분리 자료를 바꾸지 않게 한다. */
    function stripSplit(src) {
      if (!src || typeof src !== "object") return src;
      var sm = splitMatSet();
      if (!st.rounds.size && !sm.size) return src;
      var out = Object.assign({}, src);
      if (Array.isArray(src.studyMaterials)) out.studyMaterials = src.studyMaterials.filter(function (m) { return !(m && sm.has(m.materialId)); });
      if (Array.isArray(src.studyRounds)) out.studyRounds = src.studyRounds.filter(function (r) { return !isSplitKey(roundKey(r)); });
      if (Array.isArray(src.questions)) out.questions = src.questions.filter(function (q) { return !isSplitKey(SPLIT.questionKeyOf(q)); });
      return out;
    }

    // ───────── 기기 저장 ─────────

    function putRow(uid, row) { return Promise.resolve().then(function () { return d.store.put(uid, row); }); }

    /**
     * 지금 메모리의 그 회차 판을 기기 저장소에 쓴다. 성공하면 true.
     * 쓸 줄은 부를 때 정한다. 그 사이 계정이 바뀌어도 이 판은 원래 계정의 저장소에 쓰인다(다른 계정 저장소에는 쓰지 않는다).
     */
    function persistNow(key) {
      var uid = st.uid, ep = epoch, mine = st;
      var e = mine.rounds.get(key);
      if (!uid || !e || e.rev < 1) return Promise.resolve(false);
      var rowv = toRow(e);
      return serial(async function () {
        try { await putRow(uid, rowv); } catch (err) {
          if (ep === epoch) { mine.unsaved.add(key); setStatus(key, "device_failed", errorCode(err)); }
          return false;
        }
        var cur = mine.rounds.get(key);
        if (ep === epoch && cur && cur.rev === rowv.rev && mine.unsaved.delete(key)) setStatus(key, stateOf(cur));
        return true;
      });
    }
    function persistMat(id) {
      var uid = st.uid, ep = epoch;
      var m = st.mats.get(id);
      if (!uid || !m) return Promise.resolve(false);
      var rowv = { materialId: MAT_PREFIX + id, v: 1, kind: "libmat", id: id, material: m.material, deleted: !!m.deleted, savedAt: now() };
      return serial(async function () {
        try { await putRow(uid, rowv); return true; } catch (err) {
          if (ep === epoch) notice("device_failed", MAT_PREFIX + id, (m.material && m.material.title) || null);
          return false;
        }
      });
    }

    /**
     * 내용이 바뀐 경우에만 판을 1 올려 메모리·기기 저장소에 쓴다. 반환: 새 판을 만들었으면 true.
     * o.base: 편집 화면을 열 때 받은 기준(baseToken). 그 뒤 다른 기기 판을 받아 사본이 바뀌었으면, 받은 판이 아니라
     *         화면을 연 때의 판을 바탕 판으로 삼는다(다른 기기 수정을 덮지 않고 충돌로 잡는다).
     * o.conflict: 이 판을 처음부터 충돌로 둔다(다른 기기가 삭제 표시한 회차를 이 기기에서 고친 경우).
     */
    function saveEntry(k, e, content, o) {
      var opt = o || {};
      var s = stable(content);
      if (e.rev >= 1 && stableOf(e) === s) return false;
      var h = AG.fallbackHash(s);
      var rev = (e.rev || 0) + 1;
      var t = now();
      var baseRev = e.rev >= 1 ? (e.synced ? e.rev : e.baseRev) : null;
      if (opt.base && opt.base.key === k && (e.remoteSeq || 0) !== opt.base.seq) baseRev = opt.base.base;
      var next = {
        key: k, materialId: e.materialId, roundId: e.roundId, rev: rev, status: content.status,
        round: content.round, questions: content.questions, material: content.material, hash: h,
        synced: false, savedAt: t, baseRev: baseRev,
        own: (e.own || []).concat([versionKey(rev, h)]).slice(-OWN_KEEP),
        conflict: opt.conflict || e.conflict || null, // 서버가 이미 다른 내용으로 바뀐 회차는 고쳐도 여전히 충돌이다
        cloudBlocked: null, remoteSeq: e.remoteSeq || 0, _stable: s,
        gen: e.rev >= 1 ? genOf(e) : st.gen, // 세대는 처음 만든 때의 값을 끝까지 지닌다
      };
      var plan = SPLIT.planRoundWrite({ uid: st.uid, key: k, materialId: e.materialId, roundId: e.roundId, rev: rev, hash: h, savedAt: t, content: content });
      if (!plan.ok) next.cloudBlocked = plan.reason;
      st.rounds.set(k, next);
      setStatus(k, stateOf(next));
      return true;
    }

    /**
     * saveDB가 부른다. 메모리의 분리 자료 중 바뀐 회차만 새 판으로 저장한다. 없어진 항목은 삭제로 보지 않는다.
     * 분리 자료의 자료 레코드가 바뀌면 그 자료의 회차 문서에 함께 싣는다(바뀐 회차가 없으면 가장 최근 회차 하나에).
     */
    // shortcut: 저장할 때마다 분리 회차 전체를 문자열로 비교한다(회차가 수십 개·원문이 길면 저장이 느려질 수 있다). 실측에서 느려지면 바뀐 회차만 표시하는 방식으로 바꾼다.
    function capture(dbv) {
      var bases = st.baseOverride; // useBase로 받은 편집 화면 기준은 이번 저장에만 쓴다
      st.baseOverride = new Map();
      if (!usable() || !dbv) return;
      prime(dbv);
      st.unsaved.forEach(function (k) { persistNow(k); });
      var sm = splitMatSet();
      var matNow = {};
      arr(dbv.studyMaterials).forEach(function (m) {
        if (!m || typeof m.materialId !== "string") return;
        if (sm.has(m.materialId)) matNow[m.materialId] = m;
        else st.legacyMats.add(m.materialId);
      });
      var changedMats = {};
      Object.keys(matNow).forEach(function (id) {
        var row = st.mats.get(id);
        var prev = effMaterial(id); // view()가 화면에 준 값과 같아야 보기만 한 저장이 쓰기가 되지 않는다
        if (prev && stable(prev) === stable(matNow[id])) return;
        changedMats[id] = true;
        st.mats.set(id, { material: clone(matNow[id]), deleted: row ? !!row.deleted : false });
        persistMat(id);
      });
      var touched = {};
      var touch = function (k) { return (touched[k] = touched[k] || { round: null, qs: [] }); };
      arr(dbv.studyRounds).forEach(function (r) {
        var k = roundKey(r);
        if (!k) return;
        if (isSplitKey(k)) touch(k).round = r;
        else if (!st.rounds.has(k)) st.legacyKeys.add(k); // 이번에 기존 구조로 만든 회차
      });
      arr(dbv.questions).forEach(function (q) {
        var k = SPLIT.questionKeyOf(q);
        if (!k) return;
        if (isSplitKey(k)) touch(k).qs.push(q);
        else if (!st.rounds.has(k)) st.legacyKeys.add(k);
      });
      // 회차·문항이 바뀐 회차만 새 판으로 쓴다. 자료 레코드만 바뀌었으면 그 자료의 가장 최근 회차 하나에 싣는다(모든 회차를 다시 쓰지 않는다).
      var dirty = [];
      Object.keys(touched).forEach(function (k) {
        var e = st.rounds.get(k);
        if (!e) return;
        var t = touched[k];
        if (e.status === "deleted") {
          // 삭제 표시된 회차가 메모리에 다시 있다 = 다른 기기의 삭제 표시를 받기 전에 열어 둔 화면에서 고쳤다.
          // 버리지 않고 이 기기 판으로 보존하되 충돌로 둔다(서버의 삭제 표시는 덮지 않는다). 삭제 표시와 같은 내용이면 남은 사본일 뿐이라 무시한다.
          var revived = { status: "active", round: t.round ? clone(t.round) : e.round, questions: overlay(e.questions, t.qs), material: e.material };
          if (t.round && stable(Object.assign({}, revived, { status: "deleted" })) !== stableOf(e)) dirty.push({ e: e, base: revived, conflict: { serverRev: e.rev, deleted: true, at: now() } });
          return;
        }
        var round = t.round ? clone(t.round) : e.round;
        if (!round) return;
        var base = { status: "active", round: round, questions: overlay(e.questions, t.qs), material: e.material };
        if (e.rev < 1 || stable(base) !== stableOf(e)) dirty.push({ e: e, base: base });
      });
      Object.keys(changedMats).forEach(function (id) {
        if (dirty.some(function (x) { return x.e.materialId === id; })) return;
        var pick = null;
        st.rounds.forEach(function (e, k) {
          if (e.materialId === id && e.status === "active" && e.round && e.rev >= 1 && isSplitKey(k) && (!pick || e.savedAt > pick.savedAt)) pick = e;
        });
        if (pick) dirty.push({ e: pick, base: contentOf(pick) });
      });
      dirty.forEach(function (x) {
        var id = x.e.materialId;
        x.base.material = sm.has(id) ? clone(matNow[id] || (st.mats.get(id) || {}).material || x.e.material) : null;
        if (saveEntry(x.e.key, x.e, x.base, { base: bases.get(x.e.key), conflict: x.conflict })) persistNow(x.e.key).then(function () { flush(); });
      });
    }

    /** 문항 하나를 분리 회차에서 뺀다(문제 관리의 삭제). 분리 자료의 문항이 아니면 false(기존 경로가 처리한다). */
    function removeQuestion(id) {
      if (!usable()) return false;
      var hit = null;
      st.rounds.forEach(function (e, k) {
        if (hit || e.status !== "active" || !isSplitKey(k)) return;
        if (e.questions.some(function (q) { return String(q && q.id) === String(id); })) hit = e;
      });
      if (!hit) return false;
      var content = contentOf(hit);
      content.questions = hit.questions.filter(function (q) { return String(q && q.id) !== String(id); });
      if (saveEntry(hit.key, hit, content)) persistNow(hit.key).then(function () { flush(); });
      return true;
    }

    /**
     * 편집 화면(검토·문제 수정)을 열 때 받는 기준. 저장할 때 useBase로 돌려주면, 그 사이 다른 기기 판을 받았는지 보고
     * 받았으면 화면을 연 때의 판을 바탕 판으로 삼는다(2D 원칙: 바탕 판이 바뀌었으면 쓰지 않고 충돌로 보존). 분리 회차가 아니면 null.
     */
    function baseToken(materialId, roundId) {
      var k = SPLIT.roundKeyOf(materialId, roundId);
      var e = isSplitKey(k) ? st.rounds.get(k) : null;
      if (!e || e.rev < 1) return null;
      return { uid: st.uid, epoch: epoch, key: k, seq: e.remoteSeq || 0, base: e.synced ? e.rev : e.baseRev };
    }
    /** 다음 saveDB 한 번에만 쓸 편집 화면 기준을 넘긴다. 다른 계정·이전 범위에서 받은 기준은 쓰지 않는다. */
    function useBase(materialId, roundId, token) {
      var k = SPLIT.roundKeyOf(materialId, roundId);
      if (k && token && token.key === k && token.uid === st.uid && token.epoch === epoch) st.baseOverride.set(k, token);
    }
    /** 이 기기가 아는 삭제 표시 회차인가(같은 회차의 다시 등록을 막는 데 쓴다). */
    function isDeletedRound(materialId, roundId) {
      var k = SPLIT.roundKeyOf(materialId, roundId);
      var e = isSplitKey(k) ? st.rounds.get(k) : null;
      if (e) return e.status === "deleted";
      var s = k && !st.legacyKeys.has(k) ? st.remote.get(k) : null;
      return !!s && s.status === "deleted";
    }
    /**
     * 같은 파일 해시의 분리 자료가 삭제 표시되어 있으면 { materialId, title }. 화면에 보이는(활성) 자료는 보지 않는다.
     * 이 기기 사본(자료 행·회차 사본)과 클라우드 색인(다른 기기에서 삭제한 자료)을 함께 본다.
     */
    function deletedMaterialByHash(hash) {
      var h = String(hash || "").trim().toLowerCase();
      if (!h || !st.uid) return null;
      var same = function (v) { return String(v || "").trim().toLowerCase() === h; };
      var active = {};
      st.rounds.forEach(function (e, k) { if (e.status === "active" && e.rev >= 1 && isSplitKey(k)) active[e.materialId] = true; });
      st.remote.forEach(function (s) { if (s.status === "active" && !st.legacyKeys.has(s.roundKey)) active[s.materialId] = true; });
      st.mats.forEach(function (m, id) { if (!m.deleted && m.material && !allRoundsDeleted(id)) active[id] = true; });
      var hit = null;
      st.mats.forEach(function (m, id) { if (!hit && m.deleted && m.material && same(m.material.fileHash) && !st.legacyMats.has(id)) hit = { materialId: id, title: m.material.title || m.material.fileName || "" }; });
      st.rounds.forEach(function (e) { if (!hit && e.status === "deleted" && e.material && same(e.material.fileHash) && !active[e.materialId] && !st.legacyMats.has(e.materialId)) hit = { materialId: e.materialId, title: e.material.title || e.material.fileName || "" }; });
      st.remote.forEach(function (s) { if (!hit && s.status === "deleted" && s.summary && same(s.summary.fileHash) && !active[s.materialId] && !st.legacyMats.has(s.materialId)) hit = { materialId: s.materialId, title: s.summary.materialTitle || "" }; });
      return hit;
    }

    function keysOfMaterial(materialId) {
      var out = [];
      st.rounds.forEach(function (e, k) { if (e.materialId === materialId && e.status === "active" && e.round && isSplitKey(k)) out.push(k); });
      return out;
    }

    /**
     * 회차들을 삭제 표시한다(논리적 삭제, 내용은 그대로 둔다). 회차마다 기기 저장이 끝난 것만 삭제로 본다.
     * 반환: Promise<{ ok, done:[key], failed:[key] }>. 하나라도 실패하면 ok는 false이고, 실패한 회차는 삭제 전 상태 그대로다.
     */
    function deleteRounds(keys) {
      var ks = arr(keys).filter(function (k) { return isSplitKey(k); });
      var done = [], failed = [];
      if (!usable()) return Promise.resolve({ ok: !ks.length, done: done, failed: ks.slice() });
      return ks.reduce(function (p, k) {
        return p.then(function () {
          var prev = st.rounds.get(k);
          if (!prev || prev.status === "deleted") { done.push(k); return; }
          saveEntry(k, prev, { status: "deleted", round: prev.round, questions: prev.questions, material: prev.material });
          return persistNow(k).then(function (ok) {
            if (ok) { done.push(k); return; }
            st.rounds.set(k, prev);
            st.unsaved.delete(k);
            st.status.set(k, stateOf(prev));
            failed.push(k);
          });
        });
      }, Promise.resolve()).then(function () {
        changed("delete");
        flush();
        return { ok: !failed.length, done: done, failed: failed };
      });
    }

    /** 분리 자료(PDF) 레코드를 삭제 표시한다. 기기 저장이 끝나야 true. */
    function deleteMaterialRecord(materialId) {
      if (!usable() || !isSplitMaterial(materialId)) return Promise.resolve(false);
      var prev = st.mats.get(materialId);
      st.mats.set(materialId, { material: prev && prev.material ? prev.material : bestSnapshot(materialId), deleted: true });
      return persistMat(materialId).then(function (ok) {
        if (!ok) { if (prev) st.mats.set(materialId, prev); else st.mats.delete(materialId); }
        changed("delete");
        return ok;
      });
    }

    // ───────── 클라우드 ─────────

    /** 전송 결과를 지금 메모리 판에 반영한다. 동기화 표시는 보낸 판이 그대로일 때만, 충돌·용량 표시는 새 판에도 이어진다. */
    function mark(uid, ep, e, patch) {
      return serial(async function () {
        var cur = st.rounds.get(e.key);
        if (!cur || ep !== epoch) return;
        if (patch.synced && cur.rev !== e.rev) return; // 그 사이 새 판이 저장됐다. 그 판은 다음 전송이 보낸다.
        var next = Object.assign({}, cur, patch);
        st.rounds.set(e.key, next);
        try { await putRow(uid, toRow(next)); st.unsaved.delete(e.key); } catch (err) { st.unsaved.add(e.key); setStatus(e.key, "device_failed", errorCode(err)); return; }
        if (ep === epoch) setStatus(e.key, stateOf(next));
      });
    }

    async function pushOne(conn, uid, ep, e) {
      var plan = SPLIT.planRoundWrite({ uid: uid, key: e.key, materialId: e.materialId, roundId: e.roundId, rev: e.rev, hash: e.hash, savedAt: e.savedAt, content: contentOf(e) });
      if (!plan.ok) { await mark(uid, ep, e, { cloudBlocked: plan.reason }); return; }
      var res;
      try {
        res = await conn.commit(plan, { baseRev: e.baseRev, own: e.own, gen: genOf(e) });
      } catch (err) {
        if (ep === epoch) setStatus(e.key, "failed", errorCode(err));
        return;
      }
      var v = res && res.v;
      if (v === "stale_gen") { if (ep === epoch) setStatus(e.key, "failed", "stale_gen"); return; } // 서버가 더 새 세대다. 본문서 수신이 이 회차를 보류로 바꾼다
      if (v === "write") await mark(uid, ep, e, { synced: true, baseRev: e.rev, own: [versionKey(e.rev, e.hash)] });
      else if (v === "already") await mark(uid, ep, e, { synced: true, rev: Math.max(e.rev, res.rev || 0), baseRev: Math.max(e.rev, res.rev || 0), own: [] });
      else if (v === "conflict") await mark(uid, ep, e, { conflict: { serverRev: res.rev == null ? null : res.rev, newer: !!res.newer, at: now() } });
      else if (ep === epoch) setStatus(e.key, "failed", "unknown_result");
    }

    /** 보낼 회차를 순서대로 보낸다. 충돌·용량 초과 회차는 다시 보내지 않는다. 연결이 없거나 쓰기가 꺼져 있으면 그대로 둔다. */
    function sendable() { return !!st.conn && writeEnabled() && st.loaded && st.serverKnown && !st.blocked && !st.frozen; }
    function flush() {
      if (!sendable()) return Promise.resolve();
      if (st.flushing) { st.again = true; return st.flushing.then(function () { return st.flushing; }); }
      var conn = st.conn, uid = st.uid, ep = epoch, mine = st;
      // 본문은 다음 틱에 시작한다(attempt-store와 같은 이유: 끝난 Promise가 st.flushing에 남지 않게).
      mine.flushing = Promise.resolve().then(async function () {
        try {
          do {
            mine.again = false;
            var pending = [];
            mine.rounds.forEach(function (e) { if (e.rev >= 1 && !e.synced && !e.conflict && !e.cloudBlocked && !held(e)) pending.push(e); });
            pending.sort(function (a, b) { return a.savedAt - b.savedAt; });
            for (var i = 0; i < pending.length; i++) {
              if (mine.conn !== conn || ep !== epoch || !conn.isCurrent() || !sendable()) return;
              var latest = mine.rounds.get(pending[i].key);
              if (latest && latest.rev >= 1 && !latest.synced && !latest.conflict && !latest.cloudBlocked && !held(latest)) await pushOne(conn, uid, ep, latest);
            }
          } while (mine.again && mine.conn === conn && ep === epoch);
        } finally {
          mine.flushing = null;
          if (mine.again && ep === epoch) { mine.again = false; flush(); }
        }
      });
      return mine.flushing;
    }

    /** 색인의 판이 이 기기 사본보다 새것일 때만 상세 문서 하나를 읽는다(요구 4.18). 이 기기의 미동기화 판(충돌 포함)은 덮지 않는다. */
    function fetchRound(s) {
      var k = s.roundKey, uid = st.uid, ep = epoch, conn = st.conn;
      if (!conn || typeof conn.getRound !== "function" || st.fetching.has(k) || st.frozen) return Promise.resolve();
      st.fetching.add(k);
      var mine = st;
      return Promise.resolve(conn.getRound(k)).then(function (doc) {
        if (ep !== epoch || !doc || doc.rev !== s.rev || doc.hash !== s.hash || genOf(doc) < st.gen) return;
        return serial(async function () {
          var cur = st.rounds.get(k);
          // 보류(이전 세대) 사본은 동기화된 사본일 때만 새 세대 문서로 바꾼다. 보류된 미동기화 판은 덮지 않는다(보존).
          var stale = cur && held(cur) && cur.synced;
          if (ep !== epoch || st.frozen || (cur && !stale && (!cur.synced || cur.rev >= doc.rev || held(cur)))) return;
          var entry = {
            key: k, materialId: doc.materialId, roundId: doc.roundId, rev: doc.rev, status: doc.status,
            round: doc.content.round, questions: doc.content.questions, material: doc.content.material, hash: doc.hash,
            synced: true, savedAt: now(), baseRev: doc.rev, own: [], conflict: null, cloudBlocked: null,
            remoteSeq: ++st.remoteSeq, // 다른 기기 판을 받은 표지(열려 있는 편집 화면의 기준과 비교한다)
            gen: genOf(doc),
          };
          st.rounds.set(k, entry);
          st.status.set(k, "synced");
          try { await putRow(uid, toRow(entry)); } catch (e) { st.unsaved.add(k); } // 사본 저장 실패는 화면 표시를 막지 않는다(다음에 다시 쓴다)
          if (ep === epoch) changed("remote");
        });
      }, function (err) { if (d.warn) d.warn("학습자료 문서 읽기 오류:", errorCode(err)); })
        .finally(function () { mine.fetching.delete(k); });
    }

    function reconcile() {
      if (!st.loaded || st.loadError || st.frozen) return;
      st.remote.forEach(function (s, k) {
        var e = st.rounds.get(k);
        if (!e || e.rev < 1 || (held(e) && e.synced)) { if (s.status === "active") fetchRound(s); return; }
        if (e.synced && !held(e) && e.rev < s.rev) fetchRound(s);
      });
    }

    /** firebase.js가 로그인 계정의 Firestore 연결을 넘긴다. 열린 범위의 uid와 다르면 받지 않는다. */
    /** 받은 색인 문서 중 현재 세대 것만 목록으로 쓴다(이전 세대 문서는 삭제가 끝나기 전에도 없는 것으로 본다). */
    function applyRemote() {
      var meta = st.remoteMeta;
      var r = SPLIT.readLibraryIndexDocs(st.remoteDocs.filter(function (doc) { return genOf(doc) >= st.gen; }));
      var m = new Map();
      r.items.forEach(function (s) { m.set(s.roundKey, s); });
      st.remote = m;
      st.remoteFresh = !(meta && meta.fromCache) && !r.newer; // 읽지 못한 새 형식 문서가 있으면 목록을 다 확인한 것이 아니다
      return r;
    }

    /**
     * firebase.js가 로그인 계정의 Firestore 연결을 넘긴다. 열린 범위의 uid와 다르면 받지 않는다.
     * adapter.awaitServerState가 참이면 본문서의 세대·차단 상태(setServerState)를 받기 전에는 보내지 않는다(2F-2).
     */
    function connect(adapter) {
      if (!adapter || !st.uid || adapter.uid !== st.uid) return false;
      stopWatch();
      st.conn = adapter;
      st.remoteSeen = false; st.remoteFresh = false;
      st.serverKnown = !adapter.awaitServerState;
      var ep = epoch;
      if (readEnabled() && typeof adapter.watchIndex === "function") {
        st.unwatch = adapter.watchIndex(function (docs, meta) {
          if (ep !== epoch || st.conn !== adapter) return;
          st.remoteDocs = Array.isArray(docs) ? docs : [];
          st.remoteMeta = meta || null;
          var r = applyRemote();
          st.remoteSeen = true;
          if (r.newer) notice("newer_version");
          st.loading.then(function () { if (ep === epoch) reconcile(); });
        }, function (err) { if (d.warn) d.warn("학습자료 색인 수신 오류:", errorCode(err)); });
      }
      st.loading.then(function () { if (ep === epoch) flush(); });
      return true;
    }

    /**
     * 2F-2: 본문서 서버 응답에서 읽은 초기화 세대와 쓰기 차단(잠금·삭제 진행). 세대가 오르면 이전 세대 회차는 보류된다(지우지 않고 보내지 않는다).
     * 세대를 이 기기 행에 다시 쓰지 않는다. 차단이 풀리면 현재 세대 회차만 보낸다.
     */
    function setServerState(s) {
      var o = s || {};
      var g = Number.isSafeInteger(o.gen) && o.gen > 0 ? o.gen : 0;
      var genChanged = g !== st.gen;
      st.gen = g; st.blocked = !!o.blocked; st.serverKnown = true;
      if (genChanged) { applyRemote(); changed("generation"); var ep = epoch; st.loading.then(function () { if (ep === epoch) reconcile(); }); }
      flush();
    }
    /** 이 기기가 초기화를 진행하는 동안 보내기와 서버 문서 사본 저장을 멈춘다. */
    function setFrozen(on) { st.frozen = !!on; if (!st.frozen) { reconcile(); flush(); } }
    function heldEntries() { var out = []; st.rounds.forEach(function (e, k) { if (held(e)) out.push({ key: k, gen: genOf(e), unsynced: !e.synced }); }); return out; }

    function disconnect() { stopWatch(); st.conn = null; st.remoteSeen = false; st.remoteFresh = false; }

    // ───────── 2F-1 백업·복구·삭제 자료 복원 ─────────

    /** 클라우드 회차 목록을 이번 연결에서 서버로부터 받았는가. 읽기가 꺼져 있으면 참이다. */
    function cloudChecked() { return !readEnabled() || !!(st.conn && st.remoteSeen && st.remoteFresh); }

    /** 백업 도중 변경 감지용 표지: 클라우드 색인 판·해시 + 이 기기의 미동기화 회차 + 자료 행. 동기화된 사본은 넣지 않는다. */
    function backupStamp() {
      var parts = [];
      st.remote.forEach(function (s, k) { parts.push("r" + k + ":" + s.rev + ":" + s.hash); });
      st.rounds.forEach(function (e, k) { if (e.rev >= 1 && (!e.synced || st.unsaved.has(k))) parts.push("l" + k + ":" + e.rev + ":" + e.hash + ":" + stateOf(e)); });
      st.mats.forEach(function (m, id) { parts.push("m" + id + ":" + (m.deleted ? 1 : 0) + ":" + stable(m.material)); });
      return parts.sort().join(",");
    }

    function backupItem(e, sync) {
      var x = { roundKey: e.key, materialId: e.materialId, roundId: e.roundId, rev: e.rev, hash: e.hash, status: e.status, round: e.round, questions: e.questions, material: e.material, sync: sync || (st.unsaved.has(e.key) ? "device_failed" : stateOf(e)) };
      if (genOf(e)) x.gen = e.gen; // 2F-2: 만들어진 세대(복구 판단은 쓰지 않는 참고 값)
      return x;
    }
    function docItem(doc) {
      return { roundKey: doc.roundKey, materialId: doc.materialId, roundId: doc.roundId, rev: doc.rev, hash: doc.hash, status: doc.status, round: doc.content.round, questions: doc.content.questions, material: doc.content.material, sync: "synced" };
    }
    function pool(items, fn) {
      var i = 0;
      var next = function () { if (i >= items.length) return Promise.resolve(); var it = items[i++]; return Promise.resolve().then(function () { return fn(it); }).then(next); };
      var ws = [];
      for (var n = 0; n < Math.min(4, items.length); n++) ws.push(next());
      return Promise.all(ws);
    }

    /**
     * 백업에 넣을 회차(삭제 표시 포함)와 자료 행. 이 기기 사본 전부와, 클라우드 색인에만 있거나 이 기기 사본이 오래된 회차의 서버 문서.
     * 서버 문서는 색인과 판·해시가 같을 때만 넣고, 받지 못했거나 색인만 있고 문서가 없으면 missing에 적는다.
     * 이 기기 판이 서버와 갈라졌으면 서버 판은 rounds, 이 기기 판은 conflicts에 넣는다. 어떤 회차도 바꾸거나 지우지 않는다.
     * 반환: Promise<{ rounds, materials, conflicts, missing:[{ id, reason }], reasons } | null(그 사이 계정이 바뀜)>
     */
    function collectBackup() {
      var ep = epoch, mine = st, conn = st.conn;
      var out = { rounds: [], materials: [], conflicts: [], missing: [], reasons: [] };
      if (!mine.uid) return Promise.resolve(out);
      return mine.loading.then(async function () {
        if (ep !== epoch) return null;
        if (mine.loadError || !d.store) out.reasons.push("device_unreadable");
        var cloud = readEnabled();
        if (!cloudChecked()) out.reasons.push("cloud_unchecked");
        var keys = {};
        mine.remote.forEach(function (s, k) { keys[k] = true; });
        mine.rounds.forEach(function (e, k) { if (e.rev >= 1) keys[k] = true; });
        var ks = Object.keys(keys).sort();
        var have = function (k) { var e = mine.rounds.get(k); return e && e.rev >= 1 ? e : null; };
        var stale = function (e, s) { return e.synced && !!s && (e.rev < s.rev || (e.rev === s.rev && e.hash !== s.hash)); };
        var diverged = function (e, s) { return !!e.conflict || (!e.synced && !!s && s.rev !== e.baseRev); };
        var need = cloud ? ks.filter(function (k) { var e = have(k), s = mine.remote.get(k); return !e || stale(e, s) || diverged(e, s); }) : [];
        var server = {};
        var miss = function (k, reason) { out.missing.push({ id: k, reason: reason }); };
        await pool(need, async function (k) {
          var s = mine.remote.get(k) || null;
          if (!conn || typeof conn.getRound !== "function") { miss(k, "offline"); return; }
          var doc;
          try { doc = await conn.getRound(k); } catch (err) { miss(k, "fetch_failed"); return; }
          if (ep !== epoch) return;
          if (!doc) { miss(k, s ? "no_detail" : "fetch_failed"); return; } // 색인에는 있는데 상세 문서가 없다
          if ((s && (doc.rev !== s.rev || doc.hash !== s.hash)) || genOf(doc) < mine.gen) { miss(k, "mismatch"); return; }
          server[k] = doc;
        });
        if (ep !== epoch) return null;
        ks.forEach(function (k) {
          var e = have(k), s = mine.remote.get(k), srv = server[k];
          if (!e) { if (srv) out.rounds.push(docItem(srv)); return; }
          if (!cloud) { out.rounds.push(backupItem(e)); return; }
          if (stale(e, s) && srv) { out.rounds.push(docItem(srv)); return; }
          if (diverged(e, s) && !(srv && srv.hash === e.hash)) {
            if (srv) out.rounds.push(docItem(srv));
            out.conflicts.push(backupItem(e));
            return;
          }
          out.rounds.push(backupItem(e)); // 옛 판밖에 없으면 그 판이라도 넣는다(missing에 적혀 있다)
        });
        mine.mats.forEach(function (m, id) { if (m.material) out.materials.push({ materialId: id, material: clone(m.material), deleted: !!m.deleted }); });
        return out;
      });
    }

    /** 복구 판단용 지금 회차. 이 기기 사본이 최신이면 그 값, 클라우드 색인에만 있으면 서버 문서 하나를 읽는다. 반환: Promise<{ exists, verified, content?, hash? }> */
    function lookup(key) {
      var e = st.rounds.get(key), s = st.remote.get(key), ep = epoch, conn = st.conn;
      // 2F-2: 보류(이전 세대) 회차는 현재 클라우드에 없는 것으로 본다. 다시 올릴지는 복구 화면이 따로 묻는다(held 표시).
      if (held(e) && !s) return Promise.resolve({ exists: false, verified: cloudChecked(), held: true, content: contentOf(e), hash: e.hash });
      if (e && e.rev >= 1 && (!s || !e.synced || e.rev > s.rev || (e.rev === s.rev && e.hash === s.hash))) return Promise.resolve({ exists: true, verified: true, content: contentOf(e), hash: e.hash });
      if (!s) return Promise.resolve({ exists: !!(e && e.rev === 0), verified: !(e && e.rev === 0) && cloudChecked() });
      if (!conn || typeof conn.getRound !== "function") return Promise.resolve({ exists: true, verified: false });
      return Promise.resolve(conn.getRound(key)).then(function (doc) {
        if (ep !== epoch || !doc || doc.rev !== s.rev || doc.hash !== s.hash) return { exists: true, verified: false };
        return { exists: true, verified: true, content: doc.content, hash: doc.hash };
      }, function () { return { exists: true, verified: false }; });
    }
    /** 복구 판단용 지금 자료 행. 자료가 회차 문서에만 실려 있으면 value 없이 exists다(따로 둘 행이 없다). */
    function lookupMaterial(id) {
      var m = st.mats.get(id);
      if (m && (m.material || m.deleted)) return { exists: true, verified: true, value: { material: m.material, deleted: !!m.deleted } };
      var inRounds = false;
      st.rounds.forEach(function (e) { if (e.materialId === id && e.rev >= 1) inRounds = true; });
      st.remote.forEach(function (s) { if (s.materialId === id) inRounds = true; });
      if (inRounds || st.legacyMats.has(id)) return { exists: true, verified: true };
      return { exists: false, verified: cloudChecked() };
    }
    /** 이 계정의 기기 사본·클라우드 색인이 아는 분리 회차 키와 분리 자료 id(기존 구조 키 제외). 복구가 본문에서 뺄 대상이다. */
    function knownSplit() {
      var keys = {}, mats = {};
      st.rounds.forEach(function (e, k) { if (e.rev >= 1 && !st.legacyKeys.has(k)) keys[k] = true; });
      st.remote.forEach(function (s, k) {
        if (!st.legacyKeys.has(k)) keys[k] = true;
        if (s.summary && s.summary.fileHash && !st.legacyMats.has(s.materialId)) mats[s.materialId] = true; // fileHash는 분리 자료에만 있다
      });
      splitMatSet().forEach(function (id) { mats[id] = true; });
      return { roundKeys: Object.keys(keys), materialIds: Object.keys(mats) };
    }
    /** 분리 자료의 파일 해시 → 자료 id 목록(삭제 표시 포함). 같은 PDF의 다른 자료를 복구로 하나 더 만들지 않는 데 쓴다. */
    function materialHashes() {
      var out = {};
      var add = function (h, id) { var k = String(h || "").trim().toLowerCase(); if (!k) return; out[k] = out[k] || []; if (out[k].indexOf(id) < 0) out[k].push(id); };
      st.mats.forEach(function (m, id) { if (m.material) add(m.material.fileHash, id); });
      st.rounds.forEach(function (e) { if (e.material) add(e.material.fileHash, e.materialId); });
      st.remote.forEach(function (s) { if (s.summary) add(s.summary.fileHash, s.materialId); });
      return out;
    }

    /**
     * 복구: 이 기기·클라우드 색인·기존 구조에 없는 회차만 '미동기화 새 회차(바탕 판 없음)'로 기기에 넣고 기존 전송 경로로 올린다.
     * 같은 키가 이미 있으면 건드리지 않는다. 올리는 사이 서버에 같은 키가 생겼으면 기존 판단 규칙이 충돌로 보존한다.
     * 반환: Promise<{ added:[key], skipped:[key], failed:[key] }>
     */
    function importRounds(items, opts) {
      var ep = epoch, mine = st;
      var list = arr(items);
      var replaceHeld = !!(opts && opts.replaceHeld); // 2F-2: 사용자가 따로 승인한 "이전 세대 데이터 다시 올리기"
      var migrate = !!(opts && opts.migrate);         // 2F-2 선택형 이전: 기존 구조 회차를 같은 키로 복사한다(원본은 그대로)
      var res = { added: [], skipped: [], failed: [] };
      if (!usable()) { list.forEach(function (x) { res.failed.push(x.roundKey); }); return Promise.resolve(res); }
      return list.reduce(function (p, x) {
        return p.then(function () {
          var k = x.roundKey;
          if (ep !== epoch) { res.failed.push(k); return; }
          var content = { status: x.status, round: clone(x.round), questions: clone(x.questions), material: x.material ? clone(x.material) : null };
          var s = stable(content);
          var cur = mine.rounds.get(k);
          // 보류 회차는 내용이 파일과 같을 때만 현재 세대의 새 회차로 바꾼다. 다르면 보류 회차를 그대로 둔다(덮지 않음).
          var reup = replaceHeld && held(cur) && !mine.remote.has(k) && stableOf(cur) === s;
          if (!reup && (mine.rounds.has(k) || mine.remote.has(k) || (mine.legacyKeys.has(k) && !migrate))) { res.skipped.push(k); return; }
          var t = now();
          var entry = {
            key: k, materialId: x.materialId, roundId: x.roundId, rev: x.rev, status: content.status, round: content.round, questions: content.questions, material: content.material,
            hash: AG.fallbackHash(s), synced: false, savedAt: t, baseRev: null, own: [], conflict: null, cloudBlocked: null, remoteSeq: 0, _stable: s, gen: mine.gen,
          };
          if (migrate && mine.legacyKeys.has(k)) entry.migrated = true;
          var plan = SPLIT.planRoundWrite({ uid: mine.uid, key: k, materialId: x.materialId, roundId: x.roundId, rev: x.rev, hash: entry.hash, savedAt: t, content: content });
          if (!plan.ok) entry.cloudBlocked = plan.reason;
          mine.rounds.set(k, entry);
          return persistNow(k).then(function (ok) {
            if (ok) { mine.status.set(k, stateOf(entry)); res.added.push(k); return; }
            mine.rounds.delete(k); mine.unsaved.delete(k); mine.status.delete(k);
            res.failed.push(k);
          });
        });
      }, Promise.resolve()).then(function () {
        if (res.added.length && ep === epoch) { changed("import"); flush(); }
        return res;
      });
    }
    /** 복구: 회차 없는 분리 자료 레코드. 이 기기·기존 구조에 같은 id가 없을 때만 넣는다. 반환: Promise<{ added, skipped, failed }> */
    function importMaterials(items) {
      var ep = epoch, mine = st;
      var list = arr(items);
      var res = { added: [], skipped: [], failed: [] };
      if (!usable()) { list.forEach(function (x) { res.failed.push(x.materialId); }); return Promise.resolve(res); }
      return list.reduce(function (p, x) {
        return p.then(function () {
          var id = x.materialId;
          if (ep !== epoch) { res.failed.push(id); return; }
          if (mine.mats.has(id) || mine.legacyMats.has(id)) { res.skipped.push(id); return; }
          mine.mats.set(id, { material: clone(x.material), deleted: !!x.deleted });
          return persistMat(id).then(function (ok) {
            if (ok) { res.added.push(id); return; }
            mine.mats.delete(id);
            res.failed.push(id);
          });
        });
      }, Promise.resolve()).then(function () {
        if (res.added.length && ep === epoch) changed("import");
        return res;
      });
    }

    /**
     * 삭제 표시된 회차가 있는 자료 목록(이 기기 사본 + 클라우드 색인). 자료 행만 삭제 표시된 분리 자료도 넣는다.
     * 반환: [{ materialId, title, keys:[roundKey], whole }] whole = 이 자료에 활성 회차가 없다.
     */
    function deletedMaterials() {
      var by = {}, order = [], active = {};
      var add = function (mid, key, title) {
        if (!by[mid]) { by[mid] = { materialId: mid, title: "", keys: [], whole: true }; order.push(mid); }
        if (key && by[mid].keys.indexOf(key) < 0) by[mid].keys.push(key);
        if (title && !by[mid].title) by[mid].title = String(title);
      };
      st.rounds.forEach(function (e, k) {
        if (e.rev < 1 || st.legacyKeys.has(k) || held(e)) return; // 보류 회차는 복원 대상이 아니다
        if (e.status === "active") active[e.materialId] = true;
        else add(e.materialId, k, (e.material && (e.material.title || e.material.fileName)) || "");
      });
      st.remote.forEach(function (s, k) {
        if (st.legacyKeys.has(k)) return;
        var e = st.rounds.get(k);
        var local = e && e.rev >= 1 && !held(e) ? e.status : null;
        if (s.status === "active" && local !== "deleted") active[s.materialId] = true;
        if (s.status === "deleted" && local !== "active") add(s.materialId, k, s.summary && s.summary.materialTitle);
      });
      st.mats.forEach(function (m, id) { if (m.deleted && m.material && !st.legacyMats.has(id)) add(id, null, m.material.title || m.material.fileName); });
      return order.map(function (id) {
        var x = by[id];
        x.whole = !active[id];
        if (!x.title) { var m = effMaterial(id); x.title = (m && (m.title || m.fileName)) || ""; }
        x.keys.sort();
        return x;
      });
    }

    /**
     * 삭제 표시한 자료(또는 그 회차)를 복원한다(결정 D4 A). 내용은 그대로 두고 상태만 'active'인 새 판을 만든다.
     * 자료·문항 id는 바뀌지 않는다. 상세·색인은 기존 전송 경로가 같은 판·해시로 함께 쓴다.
     * 이 기기에 사본이 없는 회차는 서버 문서를 먼저 읽는다(색인과 판·해시가 같을 때만). 읽지 못한 회차는 복원하지 않는다.
     * keys를 주면 그 회차만, 없으면 그 자료의 삭제 표시 회차 전부. 반환: Promise<{ ok, done:[key], failed:[key] }>
     */
    function restoreMaterial(materialId, keys) {
      var ep = epoch, mine = st, conn = st.conn;
      var item = deletedMaterials().filter(function (x) { return x.materialId === materialId; })[0];
      var done = [], failed = [];
      if (!usable() || !item) return Promise.resolve({ ok: false, done: done, failed: failed, reason: usable() ? "not_deleted" : "unavailable" });
      var targets = Array.isArray(keys) ? item.keys.filter(function (k) { return keys.indexOf(k) >= 0; }) : item.keys;
      return targets.reduce(function (p, k) {
        return p.then(async function () {
          if (ep !== epoch) { failed.push(k); return; }
          var e = mine.rounds.get(k), s = mine.remote.get(k);
          if (held(e) && !(e.synced && s)) { failed.push(k); return; } // 보류된 미동기화 회차는 복원하지 않는다(보존, 다시 올리지 않음)
          if (!e || e.rev < 1 || held(e) || (e.synced && s && (e.rev < s.rev || (e.rev === s.rev && e.hash !== s.hash)))) {
            var doc = null;
            try { doc = s && conn && typeof conn.getRound === "function" ? await conn.getRound(k) : null; } catch (err) { doc = null; }
            if (ep !== epoch) { failed.push(k); return; }
            if (!doc || doc.rev !== s.rev || doc.hash !== s.hash) { failed.push(k); return; }
            e = {
              key: k, materialId: doc.materialId, roundId: doc.roundId, rev: doc.rev, status: doc.status, round: doc.content.round, questions: doc.content.questions, material: doc.content.material,
              hash: doc.hash, synced: true, savedAt: now(), baseRev: doc.rev, own: [], conflict: null, cloudBlocked: null, remoteSeq: ++mine.remoteSeq,
            };
            mine.rounds.set(k, e);
          }
          if (e.status !== "deleted") { done.push(k); return; }
          var prev = e;
          saveEntry(k, e, { status: "active", round: e.round, questions: e.questions, material: e.material });
          var ok = await persistNow(k);
          if (ok) { done.push(k); return; }
          mine.rounds.set(k, prev); mine.unsaved.delete(k); mine.status.set(k, stateOf(prev));
          failed.push(k);
        });
      }, Promise.resolve()).then(async function () {
        var m = mine.mats.get(materialId);
        if (ep === epoch && m && m.deleted && (done.length || !item.keys.length)) {
          mine.mats.set(materialId, { material: m.material, deleted: false });
          if (!(await persistMat(materialId))) { mine.mats.set(materialId, m); failed.push("material"); }
        }
        if (ep === epoch) { changed("restore"); flush(); }
        return { ok: !failed.length && (done.length > 0 || !item.keys.length), done: done, failed: failed };
      });
    }

    // ───────── 조회 ─────────

    function pendingCount() {
      var n = 0;
      st.rounds.forEach(function (e, k) { if ((e.rev >= 1 && !e.synced) || st.unsaved.has(k)) n++; });
      return n;
    }
    function activeCount() {
      var n = 0;
      st.rounds.forEach(function (e, k) { if (e.status === "active" && e.round && isSplitKey(k) && !held(e)) n++; });
      return n;
    }
    /**
     * 2F-2 선택형 이전 정리 뒤: 원래 위치(본문서)에서 뺀 회차 키를 기존 구조 키 목록에서 뺀다.
     * 그래야 같은 키로 복사한 새 구조 회차가 화면에 보인다(정리 전에는 기존 자료가 우선이라 숨겨져 있다).
     */
    function releaseLegacy(keys) {
      arr(keys).forEach(function (k) { st.legacyKeys.delete(k); });
      changed("migrate");
    }
    /** 2F-2 선택형 이전 검증용: 이 기기 사본의 동기화 상태. 동기화 확인 전이면 synced:false. */
    function entryState(key) {
      var e = st.rounds.get(key);
      return e && e.rev >= 1 ? { synced: !!e.synced, rev: e.rev, hash: e.hash, conflict: !!e.conflict, blocked: e.cloudBlocked || null } : null;
    }
    /** 화면 표시용. 분리 회차가 아니면 null. */
    function statusOf(materialId, roundId) {
      var k = SPLIT.roundKeyOf(materialId, roundId);
      if (!isSplitKey(k)) return null;
      var e = st.rounds.get(k);
      if (!e || e.rev < 1) return null;
      var state = st.unsaved.has(k) ? "device_failed" : st.status.get(k) || stateOf(e);
      return { state: state, label: STATE_LABELS[state] || STATE_LABELS.pending };
    }
    /** 회차 키들의 상태별 개수와 안내 문구(예: 삭제 표시의 클라우드 반영 결과). */
    function stateCounts(keys) {
      var c = { synced: 0, pending: 0, failed: 0, conflict: 0, too_large: 0, device_failed: 0 };
      arr(keys).forEach(function (k) {
        var e = st.rounds.get(k);
        var s = !e ? "pending" : st.unsaved.has(k) ? "device_failed" : st.status.get(k) || stateOf(e);
        c[s] = (c[s] || 0) + 1;
      });
      c.text = ["pending", "failed", "conflict", "too_large", "device_failed"].filter(function (s) { return c[s]; }).map(function (s) { return STATE_LABELS[s] + " " + c[s] + "개"; }).join(", ");
      return c;
    }
    /** 회차별 상세 문서 예상 크기(실제 PDF 측정용). 원문은 돌려주지 않는다. */
    function sizeReport() {
      var out = [];
      st.rounds.forEach(function (e, k) {
        if (e.rev < 1 || !e.round) return;
        var plan = SPLIT.planRoundWrite({ uid: st.uid, key: k, materialId: e.materialId, roundId: e.roundId, rev: e.rev, hash: e.hash || "x", savedAt: e.savedAt, content: contentOf(e) });
        var bytes = plan.ok ? plan.bytes : plan.bytes || 0;
        out.push({ key: k, label: labelOf(e), status: e.status, questions: e.questions.length, bytes: bytes, safeLimit: SPLIT.SAFE_BYTES, ratio: Math.round((bytes / SPLIT.SAFE_BYTES) * 1000) / 1000, overLimit: bytes > SPLIT.SAFE_BYTES });
      });
      return out;
    }
    /** 등록 전 예상 크기(회차 레코드 + 문항 + 자료 레코드). */
    function estimateRoundBytes(round, questions, material) {
      return root.CPLAStudyCore.estimateDocBytes({ v: 1, round: round, questions: arr(questions), material: material || null });
    }

    return {
      ROUND_PREFIX: ROUND_PREFIX,
      MAT_PREFIX: MAT_PREFIX,
      NOTICES: NOTICES,
      STATE_LABELS: STATE_LABELS,
      flagsFor: flagsFor,
      open: open,
      ready: function () { return st.loading; },
      uid: function () { return st.uid; },
      loaded: function () { return st.loaded; },
      writeEnabled: writeEnabled,
      readEnabled: readEnabled,
      keyOf: SPLIT.roundKeyOf,
      isSplitRound: function (materialId, roundId) { return isSplitKey(SPLIT.roundKeyOf(materialId, roundId)); },
      isSplitMaterial: isSplitMaterial,
      claimMaterial: claimMaterial,
      claimRound: claimRound,
      wouldClaimRound: wouldClaimRound,
      baseToken: baseToken,
      useBase: useBase,
      isDeletedRound: isDeletedRound,
      deletedMaterialByHash: deletedMaterialByHash,
      noteLegacy: noteLegacy,
      mergeInto: mergeInto,
      legacyView: legacyView,
      stripSplit: stripSplit,
      capture: capture,
      removeQuestion: removeQuestion,
      keysOfMaterial: keysOfMaterial,
      deleteRounds: deleteRounds,
      deleteMaterialRecord: deleteMaterialRecord,
      flush: flush,
      connect: connect,
      disconnect: disconnect,
      setServerState: setServerState,
      setFrozen: setFrozen,
      heldEntries: heldEntries,
      generation: function () { return st.gen; },
      releaseLegacy: releaseLegacy,
      entryState: entryState,
      pendingCount: pendingCount,
      activeCount: activeCount,
      statusOf: statusOf,
      stateCounts: stateCounts,
      sizeReport: sizeReport,
      estimateRoundBytes: estimateRoundBytes,
      cloudChecked: cloudChecked,
      backupStamp: backupStamp,
      collectBackup: collectBackup,
      lookup: lookup,
      lookupMaterial: lookupMaterial,
      knownSplit: knownSplit,
      materialHashes: materialHashes,
      importRounds: importRounds,
      importMaterials: importMaterials,
      deletedMaterials: deletedMaterials,
      restoreMaterial: restoreMaterial,
    };
  }

  /**
   * firebase.js가 넘기는 Firestore 기본 함수로 연결을 만든다. 경로는 이 연결의 uid로만 만든다.
   * o: { uid, isCurrent(), runTransaction(fn), ref(path), coll(path), getDoc, onSnapshot }
   * commit(plan, { baseRev, own }): 한 트랜잭션에서 색인 문서(판·해시)만 읽고(읽기 1회)
   *   - 서버 판이 이 판의 바탕 판이거나 이 기기가 보낸 판이면 → 상세 문서 set + 색인 문서 set (원자적, 요구 4.21)
   *   - 서버에 같은 내용(같은 해시)이 이미 있으면 → 'already'(쓰지 않음)
   *   - 그 밖(다른 기기가 고침), 또는 서버가 이 앱보다 새 형식이면 → 'conflict'(쓰지 않음)
   */
  function firestoreAdapter(o) {
    var uid = SPLIT.safeUid(o && o.uid);
    return {
      uid: uid,
      awaitServerState: !!(o && o.awaitServerState),
      isCurrent: function () { return !!uid && o.isCurrent(); },
      commit: function (plan, meta) {
        if (!uid || plan.roundPath !== SPLIT.roundPath(uid, plan.key) || plan.indexPath !== SPLIT.libraryIndexPath(uid, plan.key)) {
          return Promise.reject(new Error("path_mismatch"));
        }
        var m = meta || {};
        var own = Array.isArray(m.own) ? m.own : [];
        // 2F-2: 회차가 만들어진 세대를 상세·색인에 함께 싣는다(0이면 싣지 않는다 = 2F-1과 같은 문서). 규칙이 현재 세대·짝 세대를 검사한다.
        var gen = genOf(m);
        var roundDoc = gen ? Object.assign({}, plan.roundDoc, { gen: gen }) : plan.roundDoc;
        var indexDoc = gen ? Object.assign({}, plan.indexDoc, { gen: gen }) : plan.indexDoc;
        return o.runTransaction(async function (tx) {
          var iref = o.ref(plan.indexPath);
          var rref = o.ref(plan.roundPath);
          var isnap = await tx.get(iref);
          var server = null;
          if (isnap.exists()) {
            var data = isnap.data();
            if (SPLIT.isNewerLibraryDoc(data)) return { v: "conflict", rev: Number(data.rev) || null, newer: true };
            if (genOf(data) > gen) return { v: "stale_gen" }; // 서버가 이 회차보다 새 세대다. 쓰지 않는다
            if (genOf(data) === gen) {
              server = SPLIT.readLibraryIndexDoc(data);
              if (!server) throw new Error("server_unreadable"); // 읽을 수 없는 서버 문서는 덮지 않는다
            } // 이전 세대 문서(초기화 뒤 남은 것)는 없는 것으로 보고 대체한다
          }
          var decision = SPLIT.decideRoundWrite({
            serverRev: server ? server.rev : null,
            serverHash: server ? server.hash : null,
            baseRev: m.baseRev == null ? null : m.baseRev,
            hash: plan.hash,
            serverIsOwn: !!server && own.indexOf(versionKey(server.rev, server.hash)) >= 0,
          });
          if (decision !== "write") return { v: decision, rev: server.rev };
          tx.set(rref, roundDoc);
          tx.set(iref, indexDoc);
          return { v: "write" };
        });
      },
      getRound: function (key) {
        return o.getDoc(o.ref(SPLIT.roundPath(uid, key))).then(function (s) {
          if (!s.exists()) return null;
          var raw = s.data(), doc = SPLIT.readRoundDoc(raw);
          if (doc && genOf(raw)) doc.gen = raw.gen;
          return doc;
        });
      },
      watchIndex: function (next, error) {
        return o.onSnapshot(o.coll(SPLIT.libraryIndexCollectionPath(uid)), function (qs) {
          var docs = [];
          qs.forEach(function (doc) { docs.push(doc.data()); });
          next(docs, { fromCache: !!(qs.metadata && qs.metadata.fromCache) });
        }, error);
      },
    };
  }

  // IndexedDB 연결은 호출할 때 찾는다(study-idb.js가 없으면 그 호출만 실패한다).
  var studyStore = {
    list: function (uid) {
      return root.CPLAStudyStore.listSessions(uid).then(function (rows) {
        return (rows || []).filter(function (r) { return r && typeof r.materialId === "string" && (r.materialId.indexOf(ROUND_PREFIX) === 0 || r.materialId.indexOf(MAT_PREFIX) === 0); });
      });
    },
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
  root.CPLALibraryStore = api;
})(typeof window !== "undefined" ? window : globalThis);
