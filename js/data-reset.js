/**
 * CPLA 트레이너 — 초기화와 선택형 기존 데이터 이전 (2F-2)
 *
 * 이 기기만 초기화 / 클라우드 포함 전체 초기화 / 기존 데이터 이전(복사 → 서버에서 다시 읽어 확인 → 따로 확인한 정리).
 * 클라우드 초기화 순서: 이 기기 사전 점검 → 작업 행 → 서버 잠금(백업 준비, 30분) → 서버 전체 목록(페이지당 50개) → 누락·이상 검사
 *   → 완전한 백업 내려받기·저장 확인 → 최종 확인 → 세대 올림(= 삭제 시작, 지속적 초기화 상태 purge) → 백업에 든 이전 세대 문서만 삭제
 *   → 서버 목록으로 완료 검증 → 초기화 상태 해제 → 이 기기 정리(PDF 원본 기본 보존).
 * 세대 올림 전에는 언제든 취소(잠금 해제)할 수 있다. 세대 올림 뒤 중단되면 같은 계정에서 사용자가 눌러야 이어서 한다(자동 재개 없음).
 * 판단 규칙은 아래 순수 함수(테스트는 vm으로 그대로 읽는다), 저장소·Firestore·화면은 create(deps)로 주입한다.
 * 안전하게 진행할 수 없으면 멈추고 데이터를 그대로 둔다. 백업에 없는 문서·내용이 바뀐 문서·현재 세대 문서는 지우지 않는다.
 * (브라우저: window.CPLADataReset, 연결: firebase.js가 firestoreAdapter로 만든 연결을 connect로 넘긴다)
 */
(function (root) {
  "use strict";

  var SPLIT = root.CPLAStorageSplit;
  var AG = root.CPLAAccountGuard;

  var LOCK_MS = 30 * 60 * 1000;          // 백업 준비 잠금 유효 시간(PO 결정 Q1). 규칙과 같은 값. 연장 없음(Q2)
  var PAGE = 50;                          // 전체 목록 조회 한 페이지(규칙: limit <= 50)
  var BATCH_PAIRS = 4;                    // 회차 상세·색인 짝 삭제 일괄 쓰기당(규칙 접근 4 × 4 = 16 ≤ 20)
  var BATCH_DOCS = 15;                    // 기록·월 색인 삭제 일괄 쓰기당(접근 15 ≤ 20)
  var COLLS = ["attempts", "attemptIndex", "rounds", "libraryIndex"];
  var SPLIT_PREFIXES = ["attempt:", "libround:", "libmat:", "bkcopy:", "migrate:"]; // 이 기기 초기화가 지우는 행(이전 작업 행 포함)
  var KEEP_PREFIXES = ["purge:"];                 // 초기화 작업 행. 이 기기 정리에서도 마지막에 따로 지운다
  var JOB_PREFIXES = ["purge:", "migrate:"];
  var EXAM_IDB_KEY = "__exam_session__";
  var PDF_STORES = ["materials", "pages", "pdfs", "images"];
  var SYNC_OK = ["synced", "pending", "conflict", "too_large", "device_failed"];
  // 환경별 플래그. 운영은 끈다(요구 5.17). QA도 규칙이 준비되지 않으면(probe 실패) 클라우드 초기화를 시작하지 않는다.
  var FLAGS = Object.freeze({
    qa: Object.freeze({ cloudReset: true, migrate: true }),
    prod: Object.freeze({ cloudReset: false, migrate: false }),
  });
  var OFF = Object.freeze({ cloudReset: false, migrate: false });
  function flagsFor(env) { return Object.prototype.hasOwnProperty.call(FLAGS, env) ? FLAGS[env] : OFF; }

  function clone(v) { return v == null ? null : JSON.parse(JSON.stringify(v)); }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function genOf(v) { var g = v && v.gen; return Number.isSafeInteger(g) && g > 0 ? g : 0; }
  /** 문서·행 내용 해시(삭제 대상 확인용, 보안용 아님). 서버 시각 값은 toMillis로 정규화한다. */
  function docHash(v) { return AG.fallbackHash(AG.stableStringify(normalize(v))); }
  function normalize(v) {
    if (v && typeof v === "object" && typeof v.toMillis === "function") return { __ts: v.toMillis() };
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === "object") { var o = {}; Object.keys(v).forEach(function (k) { o[k] = normalize(v[k]); }); return o; }
    return v;
  }
  function millis(t) {
    if (!t) return NaN;
    if (typeof t.toMillis === "function") return t.toMillis();
    if (typeof t === "number") return t;
    if (t.__ts != null) return Number(t.__ts);
    return NaN;
  }
  /** 잠금이 아직 유효한가(기기 시계 기준의 근사값. 최종 판단은 규칙이 서버 시각으로 한다). */
  function lockActive(main, now) {
    var lk = main && main.lock;
    var at = lk ? millis(lk.at) : NaN;
    return !!lk && Number.isFinite(at) && now < at + LOCK_MS;
  }
  function hasPrefix(k, list) { return typeof k === "string" && list.some(function (p) { return k.indexOf(p) === 0; }); }

  // ───────────────────────── 순수 판단 ─────────────────────────

  /**
   * 이 기기 초기화로 지울 것. rows: 이 범위 IndexedDB sessions 행. keepPdf(기본 true): 원본 PDF·추출 캐시·검토 초안을 남긴다.
   * 초기화 작업 행(purge:)은 어떤 경우에도 여기서 지우지 않는다(호출자가 마지막에 따로 지운다).
   * 반환: { removeKeys, clearStores, keptKeys }
   */
  function planLocalReset(o) {
    var x = o || {};
    var keepPdf = x.keepPdf !== false;
    var remove = [], kept = [];
    arr(x.rows).forEach(function (r) {
      var k = r && r.materialId;
      if (typeof k !== "string" || hasPrefix(k, KEEP_PREFIXES)) return;
      if (hasPrefix(k, SPLIT_PREFIXES) || k === EXAM_IDB_KEY || !keepPdf) remove.push(k);
      else kept.push(k);
    });
    return { removeKeys: remove.sort(), clearStores: keepPdf ? [] : PDF_STORES.slice(), keptKeys: kept.sort() };
  }

  /** 지울 행들의 지문(키 → 내용 해시). 백업 시점과 지우기 직전을 비교해 그 사이 바뀐 행을 찾는다. */
  function fingerprint(rows, keys) {
    var want = {};
    arr(keys).forEach(function (k) { want[k] = true; });
    var out = {};
    arr(rows).forEach(function (r) { if (r && want[r.materialId]) out[r.materialId] = docHash(r); });
    return out;
  }
  /** 두 지문이 같은가. 새로 생긴 행(after에만 있음)도 다름으로 본다. */
  function samePrint(a, b) {
    var ka = Object.keys(a || {}).sort(), kb = Object.keys(b || {}).sort();
    if (ka.join("|") !== kb.join("|")) return false;
    return ka.every(function (k) { return a[k] === b[k]; });
  }

  /**
   * 초기화 사전 점검(이 기기만·클라우드 포함 공통).
   * s: { scope:'local'|'account', online, examActive, pendingResult, pendingResultExported, jobs,
   *      unsyncedMain, conflictMain, attemptsPending, libraryPending, copies, held }
   * 반환: { ok, reason?, backupRequired }. backupRequired면 완전한 백업(complete:true) 저장 확인 없이는 진행하지 않는다(PO P1).
   */
  function precheck(s) {
    var o = s || {};
    var backupRequired = o.scope !== "account" || !!o.unsyncedMain || !!o.conflictMain ||
      (o.attemptsPending || 0) > 0 || (o.libraryPending || 0) > 0 || (o.copies || 0) > 0 || (o.held || 0) > 0;
    if (o.examActive) return { ok: false, reason: "exam_active", backupRequired: backupRequired };
    if (o.jobs) return { ok: false, reason: "job_active", backupRequired: backupRequired };
    if (o.pendingResult && !o.pendingResultExported) return { ok: false, reason: "pending_result", backupRequired: backupRequired };
    if (backupRequired && o.scope === "account" && o.online === false) return { ok: false, reason: "offline_backup", backupRequired: true };
    return { ok: true, backupRequired: backupRequired };
  }

  /**
   * 서버 전체 목록의 이상 검사(Q4: 완전한 백업을 확인할 수 없는 이상이 하나라도 있으면 전체 초기화를 중단한다).
   * snap: { attempts, attemptIndex, rounds, libraryIndex: [{ id, data }] }. 반환: [{ type, coll, id }]
   */
  function crossCheck(snap) {
    var s = snap || {};
    var issues = [];
    var att = {}, rnd = {}, idx = {};
    arr(s.attempts).forEach(function (x) {
      var d = SPLIT.readAttemptDoc(x.data);
      if (!d || d.attemptId !== x.id) { issues.push({ type: "unreadable", coll: "attempts", id: x.id }); return; }
      att[x.id] = x.data;
    });
    arr(s.attemptIndex).forEach(function (x) {
      var data = x.data || {};
      if (data.v !== 1 || !data.items || typeof data.items !== "object") { issues.push({ type: "unreadable", coll: "attemptIndex", id: x.id }); return; }
      Object.keys(data.items).forEach(function (aid) {
        var item = data.items[aid], doc = att[aid];
        if (!doc) issues.push({ type: "index_without_detail", coll: "attemptIndex", id: x.id + "/" + aid });
        else if (!item || item.rev !== doc.rev || genOf(doc) !== genOf(data)) issues.push({ type: "index_mismatch", coll: "attemptIndex", id: x.id + "/" + aid });
      });
    });
    arr(s.rounds).forEach(function (x) {
      var d = SPLIT.readRoundDoc(x.data);
      if (!d || d.roundKey !== x.id) { issues.push({ type: "unreadable", coll: "rounds", id: x.id }); return; }
      rnd[x.id] = x.data;
    });
    arr(s.libraryIndex).forEach(function (x) {
      var d = SPLIT.readLibraryIndexDoc(x.data);
      if (!d || d.roundKey !== x.id) { issues.push({ type: "unreadable", coll: "libraryIndex", id: x.id }); return; }
      idx[x.id] = true;
      var r = rnd[x.id];
      if (!r) issues.push({ type: "index_without_detail", coll: "libraryIndex", id: x.id });
      else if (r.rev !== x.data.rev || r.hash !== x.data.hash || r.status !== x.data.status || genOf(r) !== genOf(x.data)) issues.push({ type: "pair_mismatch", coll: "libraryIndex", id: x.id });
    });
    // 색인이 없는 상세 문서(고아)는 문서 자체가 백업에 그대로 들어가므로 이상으로 보지 않는다(삭제도 규칙상 단독으로 된다).
    return issues;
  }

  function attemptItem(data, sync) {
    var x = { attemptId: data.attemptId, id: data.id, rev: data.rev, record: data.record, sync: sync };
    if (genOf(data)) x.gen = data.gen;
    return x;
  }
  function roundItem(data, sync) {
    var x = { roundKey: data.roundKey, materialId: data.materialId, roundId: data.roundId, rev: data.rev, hash: data.hash, status: data.status, round: data.round, questions: data.questions, material: data.material == null ? null : data.material, sync: sync };
    if (genOf(data)) x.gen = data.gen;
    return x;
  }
  function rowSync(r) { return r.conflict ? "conflict" : r.cloudBlocked ? "too_large" : "pending"; }

  /**
   * 잠금 중 조회한 서버 전체와 이 기기 행으로 완전한 백업 파일(v2)과 삭제 기준값을 만든다.
   * o: { exportedAt, uid, mainLocal, mainServer, snap, rows }
   * 반환: { file, baseline:{ 'coll/id': { gen, hash } }, counts, ok, reason? }. 파일을 다시 읽은 결과가 기준과 다르면 ok:false.
   */
  function buildLockedBackup(o) {
    var x = o || {};
    var snap = x.snap || {};
    var server = { attempts: {}, rounds: {} };
    var attempts = [], rounds = [], materials = [], conflicts = { attempts: [], rounds: [], materials: [] };
    arr(snap.attempts).forEach(function (d) { server.attempts[d.id] = d.data; attempts.push(attemptItem(d.data, "synced")); });
    arr(snap.rounds).forEach(function (d) { server.rounds[d.id] = d.data; rounds.push(roundItem(d.data, "synced")); });
    var stable = AG.stableStringify;
    var localOnly = 0;
    arr(x.rows).forEach(function (r) {
      if (!r || typeof r.materialId !== "string") return;
      if (r.kind === "attempt" && r.attemptId) {
        var sv = server.attempts[r.attemptId];
        if (sv && sv.rev === r.rev && stable(sv.record) === stable(r.record) && genOf(sv) === genOf(r)) return; // 서버 문서의 사본
        var item = attemptItem({ attemptId: r.attemptId, id: r.id, rev: r.rev, record: r.record, gen: r.gen }, rowSync(r));
        localOnly++;
        if (sv || attempts.some(function (a) { return a.attemptId === r.attemptId; })) conflicts.attempts.push(item); else attempts.push(item);
      } else if (r.kind === "libround" && r.key) {
        var rv = server.rounds[r.key];
        if (rv && rv.rev === r.rev && rv.hash === r.hash && genOf(rv) === genOf(r)) return;
        var ri = roundItem({ roundKey: r.key, materialId: r.matId, roundId: r.roundId, rev: r.rev, hash: r.hash, status: r.status, round: r.round, questions: r.questions, material: r.material, gen: r.gen }, rowSync(r));
        localOnly++;
        if (rv || rounds.some(function (a) { return a.roundKey === r.key; })) conflicts.rounds.push(ri); else rounds.push(ri);
      } else if (r.kind === "libmat" && r.id && r.material) {
        materials.push({ materialId: r.id, material: r.material, deleted: r.deleted === true });
      } else if (r.kind === "backup-copy" && SPLIT.readBackupItem(r.type, r.item)) {
        var list = r.type === "attempt" ? conflicts.attempts : r.type === "round" ? conflicts.rounds : conflicts.materials;
        list.push(r.item);
      }
    });
    var mainLocal = x.mainLocal || {};
    var mainServer = x.mainServer && x.mainServer.db ? x.mainServer.db : null;
    var file = SPLIT.buildBackup({
      exportedAt: x.exportedAt, owner: { scope: "account", uid: x.uid }, main: mainLocal,
      mainCloud: mainServer && docHash(mainServer) !== docHash(mainLocal) ? mainServer : null,
      attempts: attempts, rounds: rounds, materials: materials, conflicts: conflicts,
      missing: { attempts: [], rounds: [] }, reasons: [],
    });
    var baseline = {};
    COLLS.forEach(function (c) { arr(snap[c]).forEach(function (d) { baseline[c + "/" + d.id] = { gen: genOf(d.data), hash: docHash(d.data) }; }); });
    var counts = { main: 1, attempts: arr(snap.attempts).length, attemptIndex: arr(snap.attemptIndex).length, rounds: arr(snap.rounds).length, libraryIndex: arr(snap.libraryIndex).length, localOnly: localOnly };
    var check = SPLIT.parseBackup(JSON.stringify(file));
    if (!check.ok) return { ok: false, reason: "backup_unreadable", file: file, baseline: baseline, counts: counts };
    var b = check.backup;
    var ids = function (list, f) { return list.map(f).map(String).sort().join("|"); };
    var serverAttempts = ids(arr(snap.attempts), function (d) { return d.id; });
    var fileAttempts = ids(b.attempts.filter(function (a) { return server.attempts[a.attemptId] && server.attempts[a.attemptId].rev === a.rev; }), function (a) { return a.attemptId; });
    var serverRounds = ids(arr(snap.rounds), function (d) { return d.id; });
    var fileRounds = ids(b.rounds.filter(function (r) { var s = server.rounds[r.roundKey]; return s && s.rev === r.rev && s.hash === r.hash; }), function (r) { return r.roundKey; });
    if (!b.complete || serverAttempts !== fileAttempts || serverRounds !== fileRounds) return { ok: false, reason: "backup_mismatch", file: file, baseline: baseline, counts: counts };
    return { ok: true, file: file, baseline: baseline, counts: counts };
  }

  /**
   * 삭제 계획(Property 36). listed: 지금 서버 목록 { coll: [{ id, data }] }. baseline: 검증된 백업의 기준값. newGen: 올린 세대.
   * 지우는 것: 이전 세대(gen < newGen)이고, 기준값과 세대·내용 해시가 모두 같은 문서. 회차는 상세·색인 짝이 모두 대상일 때만(한쪽만 있으면 그쪽만).
   * 반환: { batches:[[{ coll, id }]], keep:[{ coll, id, reason:'current'|'not_in_backup'|'changed'|'pair_kept' }], targets }
   */
  function planPurge(o) {
    var x = o || {};
    var listed = x.listed || {};
    var base = x.baseline || {};
    var newGen = Number(x.newGen) || 0;
    var keep = [], ok = {};
    COLLS.forEach(function (c) {
      ok[c] = [];
      arr(listed[c]).forEach(function (d) {
        var b = base[c + "/" + d.id];
        if (genOf(d.data) >= newGen) keep.push({ coll: c, id: d.id, reason: "current" });
        else if (!b) keep.push({ coll: c, id: d.id, reason: "not_in_backup" });
        else if (b.gen !== genOf(d.data) || b.hash !== docHash(d.data)) keep.push({ coll: c, id: d.id, reason: "changed" });
        else ok[c].push(d.id);
      });
    });
    // 회차 짝: 한쪽이라도 남기면 다른 쪽도 남긴다(규칙이 짝 삭제만 받는다).
    var keptKeys = {};
    keep.forEach(function (k) { if (k.coll === "rounds" || k.coll === "libraryIndex") keptKeys[k.id] = true; });
    var pairs = {};
    ["rounds", "libraryIndex"].forEach(function (c) {
      ok[c] = ok[c].filter(function (id) {
        if (keptKeys[id]) { keep.push({ coll: c, id: id, reason: "pair_kept" }); return false; }
        (pairs[id] = pairs[id] || []).push({ coll: c, id: id });
        return true;
      });
    });
    var batches = [];
    var pairKeys = Object.keys(pairs).sort();
    for (var i = 0; i < pairKeys.length; i += BATCH_PAIRS) {
      var b1 = [];
      pairKeys.slice(i, i + BATCH_PAIRS).forEach(function (k) { pairs[k].forEach(function (p) { b1.push(p); }); });
      batches.push(b1);
    }
    ["attempts", "attemptIndex"].forEach(function (c) {
      var ids = ok[c].slice().sort();
      for (var j = 0; j < ids.length; j += BATCH_DOCS) batches.push(ids.slice(j, j + BATCH_DOCS).map(function (id) { return { coll: c, id: id }; }));
    });
    var targets = batches.reduce(function (n, b) { return n + b.length; }, 0);
    return { batches: batches, keep: keep, targets: targets };
  }

  /** 이전 세대 문서 중 남은 것(완료 검증). 반환: { remaining(기준값에 든 삭제 대상), leftovers(기준값 밖·내용 바뀜) } */
  function remainingAfter(listed, baseline, newGen) {
    var p = planPurge({ listed: listed, baseline: baseline, newGen: newGen });
    var leftovers = p.keep.filter(function (k) { return k.reason !== "current"; });
    return { remaining: p.targets, leftovers: leftovers };
  }

  /**
   * 중단된 초기화의 상태(자동 재개 없음, P6). job: purge 작업 행. server: { gen, lockId, lockActive, purgeId, resetId }
   * 반환: 'prep_locked'(준비 중, 잠금 유효: 취소·처음부터 다시) | 'prep_dead'(준비 중단, 잠금 없음·만료: 닫기·처음부터 다시)
   *     | 'deleting'(세대 올림 뒤: 이어서 삭제만, 취소 없음) | 'local_cleanup'(클라우드 완료, 이 기기 정리 남음)
   */
  function decidePurgeResume(job, server) {
    var j = job || {}, s = server || {};
    if (j.phase === "cloud_done") return "local_cleanup";
    if (j.phase === "finalized" || (j.resetId && (s.purgeId === j.resetId || s.resetId === j.resetId))) return "deleting";
    if (j.resetId && s.lockId === j.resetId && s.lockActive) return "prep_locked";
    return "prep_dead";
  }

  // ── 선택형 이전(요구 4.24, D9=A) ──

  /** 옮길 응시 기록: db.history 중 기록 ID가 있고 새 구조(이 기기·클라우드)에 없는 것. 반환: { items, skipped:[{ id, reason }] } */
  function planRecordMigration(history, knownIds) {
    var known = {};
    arr(knownIds).forEach(function (id) { known[String(id)] = true; });
    var items = [], skipped = [];
    arr(history).forEach(function (h) {
      var aid = SPLIT.attemptIdOf(h);
      if (!aid || !SPLIT.monthOf(h)) { skipped.push({ id: h && h.id, reason: "no_id" }); return; }
      if (known[String(h.id)]) { skipped.push({ id: h.id, reason: "already" }); return; }
      items.push({ attemptId: aid, id: Number(h.id), rev: 1, record: clone(h), sync: "pending" });
    });
    return { items: items, skipped: skipped };
  }
  /** 옮길 학습자료 회차: 자료 id가 있는 기존 회차와 그 문항. 회차 문서의 자료 레코드는 null(본문서에 남는다). */
  function planRoundMigration(dbv, knownKeys) {
    var known = {};
    arr(knownKeys).forEach(function (k) { known[k] = true; });
    var v = dbv || {};
    var items = [], skipped = [];
    arr(v.studyRounds).forEach(function (r) {
      var k = r && SPLIT.roundKeyOf(r.materialId, r.roundId);
      if (!k) { skipped.push({ id: r && r.roundId, reason: "no_material" }); return; }
      if (known[k]) { skipped.push({ id: k, reason: "already" }); return; }
      var qs = arr(v.questions).filter(function (q) { return SPLIT.questionKeyOf(q) === k; });
      items.push({ roundKey: k, materialId: r.materialId, roundId: r.roundId, rev: 1, status: "active", round: clone(r), questions: clone(qs), material: null, sync: "pending" });
    });
    return { items: items, skipped: skipped };
  }
  /** 서버에서 다시 읽은 문서가 원래 항목과 같은가(이전 결과 검증). */
  function sameMigrated(kind, source, serverDoc) {
    if (!serverDoc) return false;
    if (kind === "records") return AG.stableStringify(serverDoc.record) === AG.stableStringify(source.record);
    var c = serverDoc.content || {};
    return c.status === "active" && AG.stableStringify(c.round) === AG.stableStringify(source.round) &&
      AG.stableStringify(c.questions) === AG.stableStringify(source.questions) && c.material == null;
  }
  /** 정리: 확인된 항목만 원래 위치(본문서 db)에서 뺀 새 값. 입력은 바꾸지 않는다. */
  function cleanupMigrated(kind, dbv, verifiedIds) {
    var ok = {};
    arr(verifiedIds).forEach(function (id) { ok[String(id)] = true; });
    var out = clone(dbv) || {};
    if (kind === "records") out.history = arr(out.history).filter(function (h) { return !ok[String(h && h.id)]; });
    else {
      out.studyRounds = arr(out.studyRounds).filter(function (r) { return !ok[SPLIT.roundKeyOf(r && r.materialId, r && r.roundId)]; });
      out.questions = arr(out.questions).filter(function (q) { return !ok[SPLIT.questionKeyOf(q)]; });
    }
    return out;
  }

  // ───────────────────────── 실행 ─────────────────────────

  var MESSAGES = {
    signed_out: "로그인한 계정에서만 클라우드 초기화를 할 수 있습니다.",
    disabled: "이 환경에서는 클라우드 초기화를 사용할 수 없습니다.",
    offline: "클라우드에 연결되어 있지 않아 진행하지 않았습니다. 데이터는 바뀌지 않았습니다.",
    rules_not_ready: "클라우드 보안 규칙이 초기화를 지원하지 않아 진행하지 않았습니다. 데이터는 바뀌지 않았습니다.",
    exam_active: "진행 중인 시험이 있습니다. 시험을 제출하거나 종료한 뒤 초기화하세요.",
    pending_result: "저장되지 않은 채점 결과가 있습니다. 먼저 [결과 내보내기]로 파일을 받아 주세요.",
    job_active: "진행 중인 초기화·이전 작업이 있습니다. 설정 화면에서 그 작업을 먼저 끝내거나 취소해 주세요.",
    offline_backup: "이 기기에만 있는 데이터가 있어 완전한 백업이 필요하지만, 오프라인이라 완전한 백업을 만들 수 없습니다. 온라인에서 다시 시도하세요.",
    backup_incomplete: "완전한 백업을 만들지 못해 진행하지 않았습니다(부분 백업으로는 삭제하지 않습니다). 데이터는 바뀌지 않았습니다.",
    backup_not_saved: "백업 파일 저장을 확인하지 못해 진행하지 않았습니다. 데이터는 바뀌지 않았습니다.",
    changed_after_backup: "백업 뒤 이 기기 데이터가 바뀌었습니다(다른 탭 등). 다시 백업한 뒤 시도해 주세요. 데이터는 바뀌지 않았습니다.",
    locked_elsewhere: "다른 기기에서 초기화를 준비하고 있습니다. 잠시 뒤 다시 시도하거나, 설정 화면에서 그 준비를 취소할 수 있습니다.",
    purge_active: "클라우드 초기화 삭제가 진행 중입니다. 설정 화면에서 이어서 하기를 눌러 주세요.",
    lock_failed: "백업 준비 잠금을 걸지 못해 진행하지 않았습니다. 데이터는 바뀌지 않았습니다.",
    lock_lost: "백업 준비 잠금이 풀렸거나 30분이 지나 진행하지 않았습니다. 데이터는 바뀌지 않았습니다. 처음부터 다시 시작해 주세요.",
    data_issue: "클라우드 자료에 이상이 있어 완전한 백업을 확인할 수 없습니다. 전체 초기화를 중단했습니다. 데이터는 바뀌지 않았습니다.",
    job_write_failed: "이 기기에 작업 기록을 남기지 못해 진행하지 않았습니다. 저장 공간을 확인해 주세요. 데이터는 바뀌지 않았습니다.",
    cancelled: "초기화를 취소했습니다. 데이터는 바뀌지 않았습니다.",
    finalize_failed: "삭제를 시작하지 못했습니다(잠금 시간이 지났거나 그 사이 데이터가 바뀜). 데이터는 바뀌지 않았습니다. 처음부터 다시 시작해 주세요.",
    stale: "계정이 바뀌어 멈췄습니다. 같은 계정으로 다시 로그인한 뒤 설정 화면에서 이어서 하세요.",
    delete_incomplete: "클라우드 삭제를 모두 마치지 못했습니다. 이어서 하기를 다시 눌러 주세요. 지운 항목과 남은 항목은 설정 화면에 표시됩니다.",
    local_failed: "이 기기 데이터를 지우지 못했습니다. 남은 데이터는 그대로이며, 다시 시도하면 이어서 지웁니다.",
  };

  function create(deps) {
    var d = deps || {};
    var conn = null;
    var busy = false;
    var now = function () { return d.now ? d.now() : Date.now(); };
    var fail = function (reason, extra) { return Object.assign({ ok: false, reason: reason, message: MESSAGES[reason] || reason }, extra || {}); };
    function env() { return d.env ? d.env() : null; }
    function flags() { return flagsFor(env()); }
    function uidOf() { return d.uid ? d.uid() : null; }

    function connect(adapter) { if (!adapter || !adapter.uid || adapter.uid !== uidOf()) return false; conn = adapter; return true; }
    function disconnect() { conn = null; }
    function cloud(uid) { return conn && conn.uid === uid && conn.isCurrent() ? conn : null; }

    async function rows(uid) { return arr(await d.idb.list(uid)); }
    async function jobRows(uid) { return (await rows(uid)).filter(function (r) { return r && hasPrefix(r.materialId, JOB_PREFIXES); }); }
    async function putJob(uid, job) { job.updatedAt = now(); await d.idb.put(uid, clone(job)); }
    async function removeJob(uid, job) { await d.idb.remove(uid, [job.materialId]); }

    function freeze(on) {
      if (d.app && d.app.freeze) d.app.freeze(on);
      arr(d.stores).forEach(function (s) { if (s && typeof s.setFrozen === "function") s.setFrozen(on); });
    }

    /** 이 범위의 사전 점검 입력을 모은다(app.js가 지금 상태를 준다). */
    async function check(uid) {
      var st = await d.app.localState();
      st.jobs = uid ? (await jobRows(uid)).some(function (r) { return r.kind === "purge"; }) : false; // 이전 작업 행은 막지 않는다(진행 기록일 뿐)
      return precheck(st);
    }

    /** 이 기기 정리 실행(지문 재확인 → 행 삭제 → 저장소 비우기 → localStorage). 반환 { ok, removed } */
    async function wipeLocal(uid, keepPdf, print0) {
      var list = await rows(uid);
      var plan = planLocalReset({ rows: list, keepPdf: keepPdf });
      if (print0 && !samePrint(print0, fingerprint(list, plan.removeKeys))) return fail("changed_after_backup");
      try {
        await d.idb.remove(uid, plan.removeKeys);
        if (plan.clearStores.length) await d.idb.clearStores(uid, plan.clearStores);
        d.app.clearLocalKeys(uid);
      } catch (e) { return fail("local_failed"); }
      return { ok: true, removed: plan.removeKeys.length, cleared: plan.clearStores };
    }

    /**
     * 이 기기만 초기화. o: { keepPdf(기본 true) }. 완전한 백업이 필요하면(P1) 2F-1 전체 백업을 받고 저장 확인을 받는다.
     * 클라우드에는 아무것도 쓰지 않는다. 반환 { ok, reason?, message? }
     */
    async function localReset(o) {
      if (busy) return fail("job_active");
      var uid = uidOf(), tok = d.token();
      var keepPdf = !(o && o.keepPdf === false);
      var pc = await check(uid);
      if (!pc.ok) return fail(pc.reason);
      busy = true;
      try {
        var list0 = await rows(uid);
        var plan0 = planLocalReset({ rows: list0, keepPdf: keepPdf });
        var print0 = fingerprint(list0, plan0.removeKeys);
        var stamp0 = d.app.stamp();
        if (pc.backupRequired) {
          var file = await d.app.buildFullBackup();
          if (!d.isCurrent(tok)) return fail("stale");
          if (!file || !file.complete) return fail("backup_incomplete");
          var saved = await d.app.saveFile(file, "cpla_backup_before_reset", "이 기기 데이터를 지우기 전에 완전한 백업 파일을 저장합니다.");
          if (!saved) return fail("backup_not_saved");
        }
        var ok = await d.app.ask(d.app.localResetSummary({ removeRows: plan0.removeKeys.length, keepPdf: keepPdf, backup: pc.backupRequired }), { okLabel: "이 기기 데이터 지우기", cancelLabel: "취소" });
        if (!ok) return fail("cancelled");
        if (!d.isCurrent(tok)) return fail("stale");
        freeze(true);
        if (d.app.stamp() !== stamp0) { freeze(false); return fail("changed_after_backup"); }
        var r = await wipeLocal(uid, keepPdf, print0);
        if (!r.ok) { freeze(false); return r; }
        d.app.reload();
        return { ok: true, removed: r.removed };
      } finally { busy = false; }
    }

    /** 서버 전체 목록(4개 컬렉션, 페이지당 50개, 문서 ID 순 끝까지). */
    async function listAll(c) {
      var out = {};
      for (var i = 0; i < COLLS.length; i++) out[COLLS[i]] = await c.listAll(COLLS[i]);
      return out;
    }

    function serverView(main) {
      return {
        gen: genOf(main), lockId: main && main.lock ? main.lock.id : null, lockActive: lockActive(main, now()),
        purgeId: main && main.purge ? main.purge.id : null, resetId: main && main.reset ? main.reset.id : null,
      };
    }

    /** 세대 올림 전의 작업 정리(잠금 해제 + 작업 행 삭제). 데이터는 바꾸지 않는다. */
    async function abandon(uid, job, c) {
      try { if (c) await c.unlock(job.resetId); } catch (e) { /* 해제 실패: 30분 뒤 만료된다 */ }
      try { await removeJob(uid, job); } catch (e) {}
      freeze(false);
    }

    /**
     * 클라우드 포함 전체 초기화(처음부터). o: { keepPdf(기본 true) }.
     * 반환 { ok, reason?, message?, state? } — state 'done' | 'deleting'(중단, 이어서 하기 필요)
     */
    async function cloudReset(o) {
      if (busy) return fail("job_active");
      var uid = uidOf(), tok = d.token();
      if (!uid) return fail("signed_out");
      if (!flags().cloudReset) return fail("disabled");
      var c = cloud(uid);
      if (!c) return fail("offline");
      var pc = await check(uid);
      if (!pc.ok) return fail(pc.reason);
      busy = true;
      var job = null;
      try {
        try { await c.probe(); } catch (e) { return fail("rules_not_ready"); }
        var main0 = await c.readMain();
        if (main0.purge) return fail("purge_active");
        if (lockActive(main0, now())) return fail("locked_elsewhere");
        var resetId = d.newId();
        job = { materialId: "purge:" + resetId, v: 1, kind: "purge", uid: uid, resetId: resetId, fromGen: genOf(main0), toGen: genOf(main0) + 1, phase: "locking", keepPdf: !(o && o.keepPdf === false), startedAt: now() };
        freeze(true);
        try { await putJob(uid, job); } catch (e) { freeze(false); return fail("job_write_failed"); }
        try { await c.lock(resetId); } catch (e) { await abandon(uid, job, null); return fail(e && e.message === "locked" ? "locked_elsewhere" : "lock_failed"); }
        job.phase = "locked";
        await putJob(uid, job).catch(function () {});
        var r = await prepare(uid, job, c, tok);
        if (!r.ok) return r;
        var res = await deletePhase(uid, job, tok);
        if (!res.ok) freeze(false); // 삭제 중단: 클라우드 쓰기는 서버가 막는다. 이 기기 저장은 다시 허용(정리 직전 재확인이 새 행을 지키게 한다)
        return res;
      } finally { busy = false; }
    }

    /** 잠금 아래에서: 서버 전체 조회 → 이상 검사 → 완전한 백업·저장 확인 → 최종 확인 → 세대 올림. 실패·취소는 잠금 해제. */
    async function prepare(uid, job, c, tok) {
      var stop = async function (reason, extra) { await abandon(uid, job, cloud(uid)); return fail(reason, extra); };
      var snap, main;
      try { snap = await listAll(c); main = await c.readMain(); } catch (e) { return stop("offline"); }
      if (!d.isCurrent(tok)) return stop("stale");
      if (!main.lock || main.lock.id !== job.resetId || !lockActive(main, now())) return stop("lock_lost");
      var issues = crossCheck(snap);
      if (issues.length) return stop("data_issue", { issues: issues }); // Q4: 이상이 있으면 중단(확인으로 우회하지 않는다)
      var list = await rows(uid);
      var built = buildLockedBackup({ exportedAt: new Date(now()).toISOString(), uid: uid, mainLocal: d.app.getMain(), mainServer: main, snap: snap, rows: list });
      if (!built.ok) return stop("backup_incomplete");
      var removeKeys = planLocalReset({ rows: list, keepPdf: job.keepPdf }).removeKeys;
      job.localPrint = fingerprint(list, removeKeys);
      job.mainHash = await c.hashDb(main.db || null);
      job.counts = built.counts;
      job.baseline = built.baseline;
      var saved = await d.app.saveFile(built.file, "cpla_backup_cloud_reset", "클라우드 전체 초기화 전에 서버의 모든 데이터와 이 기기에만 있는 데이터를 담은 완전한 백업 파일을 저장합니다.");
      if (!saved) return stop("backup_not_saved");
      job.phase = "backed_up";
      try { await putJob(uid, job); } catch (e) { return stop("job_write_failed"); }
      var ok = await d.app.ask(d.app.cloudResetSummary({ counts: built.counts, keepPdf: job.keepPdf, lockUntil: millis(main.lock.at) + LOCK_MS }), { okLabel: "클라우드 삭제 시작", cancelLabel: "취소" });
      if (!ok) return stop("cancelled");
      if (!d.isCurrent(tok)) return stop("stale");
      var fin;
      try { fin = await c.finalize({ resetId: job.resetId, fromGen: job.fromGen, mainHash: job.mainHash, defaultDb: d.app.defaultDb() }); } catch (e) { fin = { ok: false, reason: "failed" }; }
      if (!fin || !fin.ok) return stop("finalize_failed");
      job.phase = "finalized";
      await putJob(uid, job).catch(function () {}); // 실패해도 서버 reset.id로 단계를 알 수 있다
      return { ok: true };
    }

    /** 세대 올림 뒤: 백업에 든 이전 세대 문서만 지우고 서버 목록으로 검증 → 초기화 상태 해제 → 이 기기 정리. */
    /** 기준값 밖 이전 세대 문서의 보충 백업. 이상이 있거나 저장 확인을 받지 못하면 false(지우지 않는다). */
    async function extendBaseline(uid, job, c, listed) {
      var extra = {};
      COLLS.forEach(function (k) { extra[k] = arr(listed[k]).filter(function (x) { return genOf(x.data) < job.toGen && !(job.baseline[k + "/" + x.id] && job.baseline[k + "/" + x.id].hash === docHash(x.data)); }); });
      if (crossCheck(extra).length) return false;
      var main = await c.readMain();
      var built = buildLockedBackup({ exportedAt: new Date(now()).toISOString(), uid: uid, mainLocal: d.app.getMain(), mainServer: main, snap: extra, rows: [] });
      if (!built.ok) return false;
      if (!(await d.app.saveFile(built.file, "cpla_backup_reset_extra", "백업에 없던 이전 세대 클라우드 항목이 있습니다. 지우기 전에 그 항목을 담은 보충 백업 파일을 저장합니다."))) return false;
      Object.keys(built.baseline).forEach(function (k) { job.baseline[k] = built.baseline[k]; });
      await putJob(uid, job).catch(function () {});
      return true;
    }

    async function deletePhase(uid, job, tok, extended) {
      var c = cloud(uid);
      if (!c) return fail("delete_incomplete", { state: "deleting" });
      for (var round = 0; round < 3; round++) {
        var listed;
        try { listed = await listAll(c); } catch (e) { return fail("delete_incomplete", { state: "deleting" }); }
        if (!d.isCurrent(tok)) return fail("stale", { state: "deleting" });
        var plan = planPurge({ listed: listed, baseline: job.baseline, newGen: job.toGen });
        if (!plan.targets) break;
        var failed = false;
        for (var i = 0; i < plan.batches.length; i++) {
          if (!d.isCurrent(tok)) return fail("stale", { state: "deleting" });
          try { await c.deleteBatch(plan.batches[i]); } catch (e) { failed = true; break; } // 다시 목록을 보고 다시 묶는다
          job.deleted = (job.deleted || 0) + plan.batches[i].length;
          await putJob(uid, job).catch(function () {});
        }
        if (!failed) continue;
      }
      var after;
      try { after = await listAll(c); } catch (e) { return fail("delete_incomplete", { state: "deleting" }); }
      var rest = remainingAfter(after, job.baseline, job.toGen);
      job.remaining = rest.remaining; job.leftovers = rest.leftovers.length;
      await putJob(uid, job).catch(function () {});
      if (!rest.remaining && rest.leftovers.length && !extended) {
        // 백업 기준값 밖의 이전 세대 문서(콘솔 수정 등): 지우지 않고, 그 문서만 담은 보충 백업을 저장 확인받은 뒤에만 기준값에 더한다.
        extended = true;
        if (await extendBaseline(uid, job, c, after)) return deletePhase(uid, job, tok, true);
      }
      if (rest.remaining || rest.leftovers.length) return fail("delete_incomplete", { state: "deleting", remaining: rest.remaining, leftovers: rest.leftovers.length });
      if (!d.isCurrent(tok)) return fail("stale", { state: "deleting" }); // 검증한 목록과 같은 계정·같은 실행일 때만 해제한다
      try { await c.clearPurge(job.resetId); } catch (e) { return fail("delete_incomplete", { state: "deleting" }); }
      job.phase = "cloud_done";
      await putJob(uid, job).catch(function () {});
      return await localCleanup(uid, job, tok);
    }

    async function localCleanup(uid, job, tok) {
      if (!d.isCurrent(tok)) return fail("stale", { state: "local_cleanup" });
      freeze(true);
      var r = await wipeLocal(uid, job.keepPdf, job.localPrint || null);
      if (!r.ok) { freeze(false); return Object.assign(r, { state: "local_cleanup" }); }
      try { await removeJob(uid, job); } catch (e) {}
      d.app.reload();
      return { ok: true, state: "done" };
    }

    /**
     * 중단된 초기화의 현재 상태(화면 표시용). 반환 null | { state, job:{ resetId, phase, counts, deleted, remaining, leftovers, keepPdf }, server }
     * 다른 기기가 준비 중(잠금)이거나 삭제 중(purge)이고 이 기기에 작업 행이 없으면 state 'other_locked' | 'other_purging'.
     */
    async function status() {
      var uid = uidOf();
      if (!uid) return null;
      var jobs = (await jobRows(uid)).filter(function (r) { return r.kind === "purge"; });
      var main = d.serverMain ? d.serverMain() : null;
      var sv = serverView(main || {});
      if (jobs.length) {
        var job = jobs[0];
        return { state: decidePurgeResume(job, sv), job: { resetId: job.resetId, phase: job.phase, counts: job.counts || null, deleted: job.deleted || 0, remaining: job.remaining, leftovers: job.leftovers, keepPdf: job.keepPdf }, server: sv };
      }
      if (sv.purgeId) return { state: "other_purging", job: null, server: sv };
      if (sv.lockId && sv.lockActive) return { state: "other_locked", job: null, server: sv };
      return null;
    }

    /** 사용자가 [이어서 하기]를 눌렀을 때(P6). 같은 계정·같은 작업 행으로만. */
    async function resume() {
      if (busy) return fail("job_active");
      var uid = uidOf(), tok = d.token();
      var s = await status();
      if (!s || !s.job) return fail("job_active");
      var job = (await jobRows(uid)).filter(function (r) { return r.kind === "purge" && r.resetId === s.job.resetId; })[0];
      if (!job) return fail("job_active");
      busy = true;
      try {
        if (s.state === "deleting") {
          if (job.phase !== "finalized") { job.phase = "finalized"; await putJob(uid, job).catch(function () {}); }
          freeze(true);
          var r = await deletePhase(uid, job, tok);
          if (!r.ok) freeze(false);
          return r;
        }
        if (s.state === "local_cleanup") return await localCleanup(uid, job, tok);
        return fail("job_active", { state: s.state });
      } finally { busy = false; }
    }

    /** 세대 올림 전의 중단된 준비를 취소한다(잠금 해제, 작업 행 삭제). 데이터는 바뀌지 않는다. */
    async function cancelPrep() {
      var uid = uidOf();
      var s = await status();
      if (!s || !s.job || (s.state !== "prep_locked" && s.state !== "prep_dead")) return fail("job_active");
      var job = (await jobRows(uid)).filter(function (r) { return r.kind === "purge" && r.resetId === s.job.resetId; })[0];
      await abandon(uid, job, s.state === "prep_locked" ? cloud(uid) : null);
      return { ok: true };
    }

    /** Q3: 다른 기기가 잡은 백업 준비 잠금을 해제한다(삭제 시작 전에만 존재한다. 호출자가 두 번 확인한다). */
    async function unlockOther() {
      var uid = uidOf();
      var c = uid ? cloud(uid) : null;
      if (!c) return fail("offline");
      var main = await c.readMain();
      if (!main.lock) return { ok: true };
      if (main.purge) return fail("purge_active");
      try { await c.unlock(main.lock.id); } catch (e) { return fail("lock_failed"); }
      return { ok: true };
    }

    /**
     * 다른 기기에서 시작해 이 기기에 작업 행이 없는 삭제 진행 상태를 이어서 끝낸다.
     * 남은 이전 세대 문서를 서버에서 전부 받아 완전한 백업으로 저장 확인한 뒤, 그 문서만 지운다(같은 규칙: 백업에 든 문서만).
     */
    async function adoptPurge(o) {
      if (busy) return fail("job_active");
      var uid = uidOf(), tok = d.token();
      var c = uid ? cloud(uid) : null;
      if (!c) return fail("offline");
      var pc = await check(uid);
      if (!pc.ok) return fail(pc.reason);
      busy = true;
      try {
        var main = await c.readMain();
        if (!main.purge) return { ok: true, state: "done" };
        var newGen = genOf(main);
        var listed = await listAll(c);
        var old = {};
        COLLS.forEach(function (k) { old[k] = arr(listed[k]).filter(function (x) { return genOf(x.data) < newGen; }); });
        if (crossCheck(old).length) return fail("data_issue");
        var list = await rows(uid);
        var built = buildLockedBackup({ exportedAt: new Date(now()).toISOString(), uid: uid, mainLocal: d.app.getMain(), mainServer: main, snap: old, rows: list });
        if (!built.ok) return fail("backup_incomplete");
        if (!(await d.app.saveFile(built.file, "cpla_backup_reset_rest", "남은 이전 세대 클라우드 데이터를 지우기 전에 완전한 백업 파일을 저장합니다."))) return fail("backup_not_saved");
        var job = { materialId: "purge:" + main.purge.id, v: 1, kind: "purge", uid: uid, resetId: main.purge.id, fromGen: newGen - 1, toGen: newGen, phase: "finalized", keepPdf: !(o && o.keepPdf === false), startedAt: now(), baseline: built.baseline, counts: built.counts, adopted: true, localPrint: fingerprint(list, planLocalReset({ rows: list, keepPdf: !(o && o.keepPdf === false) }).removeKeys) };
        try { await putJob(uid, job); } catch (e) { return fail("job_write_failed"); }
        if (!(await d.app.ask(d.app.cloudResetSummary({ counts: built.counts, keepPdf: job.keepPdf, adopted: true }), { okLabel: "남은 항목 삭제", cancelLabel: "취소" }))) { await removeJob(uid, job).catch(function () {}); return fail("cancelled"); }
        freeze(true);
        var r = await deletePhase(uid, job, tok);
        if (!r.ok) freeze(false);
        return r;
      } finally { busy = false; }
    }

    // ── 선택형 이전 ──

    /**
     * ①백업 ②복사 ③서버에서 다시 읽어 확인 ④결과 표시. 원래 위치는 바꾸지 않는다. kind: 'records' | 'rounds'
     * 반환 { ok, verified:[id], mismatched:[id], unread:[id], skipped }
     */
    async function migrateCopy(kind) {
      if (busy) return fail("job_active");
      var uid = uidOf(), tok = d.token();
      if (!uid) return fail("signed_out");
      if (!flags().migrate) return fail("disabled");
      var c = cloud(uid);
      if (!c) return fail("offline");
      var main = d.serverMain ? d.serverMain() : null;
      if (main && (main.purge || lockActive(main, now()))) return fail(main.purge ? "purge_active" : "locked_elsewhere");
      busy = true;
      try {
        var file = await d.app.buildFullBackup();
        if (!d.isCurrent(tok)) return fail("stale");
        if (!file || !file.complete) return fail("backup_incomplete");
        if (!(await d.app.saveFile(file, "cpla_backup_before_migrate", "기존 데이터를 새 저장 구조로 옮기기 전에 완전한 백업 파일을 저장합니다."))) return fail("backup_not_saved");
        var plan = kind === "records" ? planRecordMigration(d.app.getMain().history, d.migrate.knownIds()) : planRoundMigration(d.app.getMain(), d.migrate.knownKeys());
        var prev = (await jobRows(uid)).filter(function (r) { return r.kind === "migrate" && r.what === kind; })[0];
        var job = prev || { materialId: "migrate:" + kind, v: 1, kind: "migrate", what: kind, uid: uid, ids: [], state: {}, startedAt: now() };
        plan.items.forEach(function (x) { var id = kind === "records" ? x.id : x.roundKey; if (job.ids.indexOf(id) < 0) job.ids.push(id); });
        try { await putJob(uid, job); } catch (e) { return fail("job_write_failed"); }
        if (plan.items.length) await d.migrate.copy(kind, plan.items);
        await d.migrate.settle(kind);
        var res = await verify(kind, plan.items, c);
        res.skipped = plan.skipped;
        Object.keys(res.state).forEach(function (id) { job.state[id] = res.state[id]; }); // 이전 실행에서 확인한 항목의 기록은 남긴다
        await putJob(uid, job).catch(function () {});
        return res;
      } finally { busy = false; }
    }

    async function verify(kind, items, c) {
      var out = { ok: true, verified: [], mismatched: [], unread: [], state: {} };
      for (var i = 0; i < items.length; i++) {
        var x = items[i], id = kind === "records" ? x.id : x.roundKey;
        var doc = null;
        try { doc = await c.readSplit(kind, id); } catch (e) { doc = undefined; }
        if (doc == null) { out.unread.push(id); out.state[id] = "unread"; continue; } // 읽지 못함·아직 올라가지 않음: 원래 위치 그대로
        if (sameMigrated(kind, x, doc)) { out.verified.push(id); out.state[id] = "verified"; } else { out.mismatched.push(id); out.state[id] = "mismatch"; }
      }
      return out;
    }

    /**
     * ⑤정리(따로 누름): 이번 실행의 백업 확인 → 확인됐던 항목을 서버에서 다시 읽어 원래 항목과 비교 → 같은 것만 본문서에서 뺀다.
     * 반환 { ok, cleaned:[id], kept:[id] }
     */
    async function migrateCleanup(kind) {
      if (busy) return fail("job_active");
      var uid = uidOf(), tok = d.token();
      var c = uid ? cloud(uid) : null;
      if (!c) return fail("offline");
      var job = (await jobRows(uid)).filter(function (r) { return r.kind === "migrate" && r.what === kind; })[0];
      if (!job) return { ok: true, cleaned: [], kept: [] };
      busy = true;
      try {
        var file = await d.app.buildFullBackup();
        if (!d.isCurrent(tok)) return fail("stale");
        if (!file || !file.complete) return fail("backup_incomplete");
        if (!(await d.app.saveFile(file, "cpla_backup_before_cleanup", "원래 위치를 정리하기 전에 완전한 백업 파일을 저장합니다."))) return fail("backup_not_saved");
        var plan = kind === "records" ? planRecordMigration(d.app.getMain().history, []) : planRoundMigration(d.app.getMain(), []);
        var want = {};
        Object.keys(job.state || {}).forEach(function (id) { if (job.state[id] === "verified") want[id] = true; });
        var items = plan.items.filter(function (x) { return want[String(kind === "records" ? x.id : x.roundKey)]; });
        var res = await verify(kind, items, c);
        if (!res.verified.length) return { ok: true, cleaned: [], kept: Object.keys(want) };
        if (!(await d.app.ask(d.app.migrateCleanupSummary({ kind: kind, count: res.verified.length, kept: Object.keys(want).length - res.verified.length }), { okLabel: "원래 위치에서 정리", cancelLabel: "취소" }))) return fail("cancelled");
        if (!d.isCurrent(tok)) return fail("stale");
        d.migrate.applyCleanup(kind, res.verified);
        res.verified.forEach(function (id) { job.state[id] = "cleaned"; });
        var left = Object.keys(job.state).filter(function (id) { return job.state[id] !== "cleaned"; });
        if (!left.length) await removeJob(uid, job).catch(function () {}); else await putJob(uid, job).catch(function () {});
        return { ok: true, cleaned: res.verified, kept: Object.keys(want).filter(function (id) { return res.verified.indexOf(id) < 0 && res.verified.indexOf(Number(id)) < 0; }) };
      } finally { busy = false; }
    }

    return {
      connect: connect, disconnect: disconnect, flags: flags,
      localReset: localReset, cloudReset: cloudReset, status: status, resume: resume, cancelPrep: cancelPrep,
      unlockOther: unlockOther, adoptPurge: adoptPurge, migrateCopy: migrateCopy, migrateCleanup: migrateCleanup,
      busy: function () { return busy; },
    };
  }

  /**
   * firebase.js가 넘기는 Firestore 기본 함수로 연결을 만든다. 경로는 이 연결의 uid로만 만든다.
   * o: { uid, isCurrent, runTransaction, ref, coll, getDocFromServer, getDocsFromServer, query, orderBy, limit, startAfter, documentId,
   *      writeBatch, serverTimestamp, deleteField, hashDb }
   */
  function firestoreAdapter(o) {
    var uid = SPLIT.safeUid(o && o.uid);
    var mainPath = "users/" + uid;
    var dataOf = function (s) { return s && s.exists() ? s.data() : {}; };
    var guard = function () { if (!uid || !o.isCurrent()) throw new Error("stale"); };
    return {
      uid: uid,
      isCurrent: function () { return !!uid && o.isCurrent(); },
      hashDb: function (db) { return o.hashDb(db); },
      /** 규칙이 2F-2 판인지 본다(기존 규칙은 기록 목록 조회를 거부한다). 거부되면 예외. */
      probe: function () { guard(); return o.getDocsFromServer(o.query(o.coll(mainPath + "/attempts"), o.limit(1))); },
      readMain: function () { guard(); return o.getDocFromServer(o.ref(mainPath)).then(dataOf); },
      lock: function (id) {
        guard();
        return o.runTransaction(async function (tx) {
          var data = dataOf(await tx.get(o.ref(mainPath)));
          if (data.purge) throw new Error("purge_active");
          if (lockActive(data, Date.now())) throw new Error("locked");
          tx.set(o.ref(mainPath), { lock: { id: id, at: o.serverTimestamp() } }, { mergeFields: ["lock"] });
        });
      },
      unlock: function (id) {
        guard();
        return o.runTransaction(async function (tx) {
          var data = dataOf(await tx.get(o.ref(mainPath)));
          if (!data.lock || data.lock.id !== id) return;
          tx.set(o.ref(mainPath), { lock: o.deleteField() }, { mergeFields: ["lock"] });
        });
      },
      /** 세대 올림 = 삭제 시작. 같은 잠금 ID·같은 세대·같은 본문일 때만 본문 기본값 + 세대 + 초기화 표지 + 삭제 진행 상태를 쓰고 잠금을 지운다. */
      finalize: function (p) {
        guard();
        return o.runTransaction(async function (tx) {
          var data = dataOf(await tx.get(o.ref(mainPath)));
          if (!data.lock || data.lock.id !== p.resetId || genOf(data) !== p.fromGen || data.purge) return { ok: false, reason: "changed" };
          if ((await o.hashDb(data.db || null)) !== p.mainHash) return { ok: false, reason: "changed" };
          var g = p.fromGen + 1;
          tx.set(o.ref(mainPath), {
            db: p.defaultDb, gen: g, dbGen: g, dbAt: o.serverTimestamp(),
            reset: { id: p.resetId, gen: g, at: o.serverTimestamp() }, purge: { id: p.resetId, gen: g }, lock: o.deleteField(),
          }, { mergeFields: ["db", "gen", "dbGen", "dbAt", "reset", "purge", "lock"] });
          return { ok: true, gen: g };
        });
      },
      clearPurge: function (id) {
        guard();
        return o.runTransaction(async function (tx) {
          var data = dataOf(await tx.get(o.ref(mainPath)));
          if (!data.purge || data.purge.id !== id) return;
          tx.set(o.ref(mainPath), { purge: o.deleteField() }, { mergeFields: ["purge"] });
        });
      },
      /** 컬렉션 전체를 문서 ID 순으로 50개씩 서버에서 읽는다(캐시 사용 안 함). 페이지가 50개 미만이면 끝. */
      listAll: async function (name) {
        if (COLLS.indexOf(name) < 0) throw new Error("bad_collection");
        var out = [], last = null;
        for (;;) {
          guard();
          var parts = [o.coll(mainPath + "/" + name), o.orderBy(o.documentId()), o.limit(PAGE)];
          if (last) parts.push(o.startAfter(last));
          var qs = await o.getDocsFromServer(o.query.apply(null, parts));
          var n = 0;
          qs.forEach(function (doc) { out.push({ id: doc.id, data: doc.data() }); last = doc; n++; });
          if (n < PAGE) return out;
        }
      },
      deleteBatch: function (items) {
        guard();
        var b = o.writeBatch();
        arr(items).forEach(function (x) {
          if (COLLS.indexOf(x.coll) < 0) throw new Error("bad_collection");
          b.delete(o.ref(mainPath + "/" + x.coll + "/" + x.id));
        });
        return b.commit();
      },
      /** 이전 검증용 서버 읽기(캐시 사용 안 함). 없으면 null. records → readAttemptDoc 모양, rounds → readRoundDoc 모양. */
      readSplit: function (kind, id) {
        guard();
        var path = kind === "records" ? SPLIT.attemptPath(uid, "rec_" + id) : SPLIT.roundPath(uid, id);
        return o.getDocFromServer(o.ref(path)).then(function (s) {
          if (!s.exists()) return null;
          return kind === "records" ? SPLIT.readAttemptDoc(s.data()) : SPLIT.readRoundDoc(s.data());
        });
      },
    };
  }

  var api = {
    LOCK_MS: LOCK_MS, PAGE: PAGE, BATCH_PAIRS: BATCH_PAIRS, BATCH_DOCS: BATCH_DOCS, COLLS: COLLS, FLAGS: FLAGS, MESSAGES: MESSAGES,
    flagsFor: flagsFor, docHash: docHash, lockActive: lockActive,
    planLocalReset: planLocalReset, fingerprint: fingerprint, samePrint: samePrint, precheck: precheck, crossCheck: crossCheck,
    buildLockedBackup: buildLockedBackup, planPurge: planPurge, remainingAfter: remainingAfter, decidePurgeResume: decidePurgeResume,
    planRecordMigration: planRecordMigration, planRoundMigration: planRoundMigration, sameMigrated: sameMigrated, cleanupMigrated: cleanupMigrated,
    create: create, firestoreAdapter: firestoreAdapter,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLADataReset = api;
})(typeof window !== "undefined" ? window : globalThis);
