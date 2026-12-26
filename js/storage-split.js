/**
 * CPLA 트레이너 — 저장 분할·조립 순수 모듈 (2D: 응시 기록, 2E: 학습자료 회차. 작업 2.18)
 *
 * 응시 기록 1건 = 기록 문서 users/{uid}/attempts/{attemptId} 1개.
 * 목록용 요약 = 월별 색인 users/{uid}/attemptIndex/{YYYY-MM}의 items 맵(키 = attemptId).
 * 학습자료 회차 1개 = 상세 문서 users/{uid}/rounds/{roundKey} + 색인 문서 users/{uid}/libraryIndex/{roundKey}(2E, 아래 절).
 * 본문서 users/{uid}의 db 필드는 이 모듈의 어떤 쓰기 계획에도 들어가지 않는다(구버전 호환, 요구 4.16·4.23).
 * 백업 파일 v2(2F-1)의 만들기·읽기·복구 계획도 여기 있다(아래 절).
 * DOM·Firestore·저장소를 참조하지 않는다.
 * (브라우저에서는 window.CPLAStorageSplit, 테스트에서는 같은 파일을 vm으로 읽어 검증)
 */
(function (root) {
  "use strict";

  var CORE = root.CPLAStudyCore; // study-core.js 뒤에 불러온다(용량 추정은 기존 estimateDocBytes 하나를 쓴다)
  var DOC_VERSION = 1;
  var SAFE_BYTES = CORE.LIMITS.safeDocBytes;
  // shortcut: 월 색인 하나에 2,000건까지만 받는다(Firestore 문서당 색인 항목 4만 한도의 절반 이하). 한 달 2,000회 응시가 현실이 되면 월 색인을 나눈다.
  var MAX_INDEX_ITEMS = 2000;
  var estimateBytes = CORE.estimateDocBytes;

  /** Firebase uid만 경로에 넣는다(슬래시·점 등으로 다른 경로를 만들 수 없게). */
  function safeUid(uid) {
    return typeof uid === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(uid) ? uid : null;
  }

  function recordIdOf(record) {
    var n = Number(record && record.id);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }

  /** 고정 기록 ID. 같은 기록은 몇 번을 다시 써도 같은 문서다(요구 4.12, Property 31). */
  function attemptIdOf(record) {
    var n = recordIdOf(record);
    return n == null ? null : "rec_" + n;
  }

  /** 기록이 속한 달. record.date('YYYY-MM-DD', 응시한 기기의 날짜)를 쓰고, 없으면 id(응시 시각)로 정한다. */
  function monthOf(record) {
    var d = String((record && record.date) || "");
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d.slice(0, 7);
    var n = recordIdOf(record);
    if (n == null) return null;
    var t = new Date(n);
    return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0");
  }

  function attemptPath(uid, attemptId) { return "users/" + uid + "/attempts/" + attemptId; }
  function indexPath(uid, month) { return "users/" + uid + "/attemptIndex/" + month; }
  function indexCollectionPath(uid) { return "users/" + uid + "/attemptIndex"; }

  /** 색인에 넣는 요약. 문제·채점 기준·답안·채점평 원문은 넣지 않는다. */
  function summarize(record, rev) {
    var a = record && record.attempt && typeof record.attempt === "object" ? record.attempt : {};
    var s = {
      id: recordIdOf(record),
      attemptId: attemptIdOf(record),
      date: String(record.date || ""),
      subject: String(record.subject || ""),
      score: typeof record.score === "number" && isFinite(record.score) ? record.score : null,
      rev: rev,
      kind: typeof a.kind === "string" ? a.kind : null,
      status: typeof a.status === "string" ? a.status : "done",
    };
    if (a.groupId != null) s.groupId = String(a.groupId);
    return s;
  }

  function fail(reason, extra) {
    var out = { ok: false, reason: reason };
    if (extra) Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
    return out;
  }

  /**
   * 기록 1건의 쓰기 계획. 기록 문서 전체 덮어쓰기 + 월 색인의 이 기록 항목만 병합(set merge)한다.
   * o: { uid, record, rev(1부터, 기록을 고칠 때마다 +1), savedAt, monthItemCount(같은 달 색인의 다른 기록 수) }
   * 반환: { ok:true, attemptId, month, rev, attemptPath, indexPath, attemptDoc, indexPatch, summary }
   *     | { ok:false, reason: 'bad_uid'|'bad_record'|'too_large'|'index_full', bytes? }
   * 원문을 자르지 않는다. 한도를 넘으면 계획 전체를 거부한다(요구 4.2·4.19).
   */
  function planAttemptWrite(o) {
    var x = o || {};
    var uid = safeUid(x.uid);
    if (!uid) return fail("bad_uid");
    var aid = attemptIdOf(x.record);
    var month = aid && monthOf(x.record);
    if (!aid || !month || !Number.isSafeInteger(x.rev) || x.rev < 1) return fail("bad_record");
    var record;
    try { record = JSON.parse(JSON.stringify(x.record)); } catch (e) { return fail("bad_record"); } // Firestore는 undefined 값을 받지 않는다
    var attemptDoc = { v: DOC_VERSION, id: recordIdOf(record), attemptId: aid, rev: x.rev, savedAt: Number(x.savedAt) || 0, record: record };
    var summary = summarize(record, x.rev);
    var indexPatch = { v: DOC_VERSION, month: month, items: {} };
    indexPatch.items[aid] = summary;
    var others = Math.max(0, Math.floor(Number(x.monthItemCount) || 0));
    if (others + 1 > MAX_INDEX_ITEMS) return fail("index_full", { count: others });
    var docBytes = estimateBytes(attemptDoc);
    if (docBytes > SAFE_BYTES) return fail("too_large", { bytes: docBytes });
    var indexBytes = estimateBytes(indexPatch) * (others + 1);
    if (indexBytes > SAFE_BYTES) return fail("index_full", { bytes: indexBytes });
    return {
      ok: true, attemptId: aid, month: month, rev: x.rev,
      attemptPath: attemptPath(uid, aid), indexPath: indexPath(uid, month),
      attemptDoc: attemptDoc, indexPatch: indexPatch, summary: summary,
    };
  }

  /**
   * 서버 기록 문서와 이 기기 판을 비교해 쓸지 정한다(같은 기록의 동시 수정 감지). 판 번호 크기로 고르지 않는다.
   * i: { serverRev(서버 문서가 없으면 null), baseRev(이 판이 바탕으로 삼은 서버 판, 새 기록이면 null),
   *      sameContent(서버 내용 = 이 판 내용), serverIsOwn(서버 판이 이 기기가 보낸 판, 응답 유실 뒤 재전송) }
   * 'write': 서버에 문서가 없거나, 바탕 판 그대로이거나, 이 기기가 보낸 판이다.
   * 'already': 서버에 같은 내용이 이미 있다(정상 재전송, 쓰지 않는다).
   * 'conflict': 그 밖. 다른 기기가 고쳤다(같은 판 번호에 내용이 다른 경우 포함). 쓰지 않는다.
   */
  function decideAttemptWrite(i) {
    var o = i || {};
    if (o.serverRev == null) return "write";
    if (o.sameContent === true) return "already";
    if (o.serverIsOwn === true || (o.baseRev != null && Number(o.serverRev) === Number(o.baseRev))) return "write";
    return "conflict";
  }

  /**
   * 트랜잭션에서 읽은 서버 월 색인(다른 기기 항목 포함)에 이 기록 항목을 더한 최종 색인이 한도 안인지.
   * 항목 수(2,000)와 추정 크기(안전 한도 900KiB) 둘 다 본다. 입력을 바꾸지 않는다.
   */
  function projectIndex(serverData, plan) {
    var items = {};
    var src = serverData && serverData.items && typeof serverData.items === "object" ? serverData.items : {};
    Object.keys(src).forEach(function (k) { items[k] = src[k]; });
    Object.keys(plan.indexPatch.items).forEach(function (k) { items[k] = plan.indexPatch.items[k]; });
    var count = Object.keys(items).length;
    var bytes = estimateBytes({ v: DOC_VERSION, month: plan.month, items: items });
    if (count > MAX_INDEX_ITEMS || bytes > SAFE_BYTES) return { ok: false, reason: "index_full", count: count, bytes: bytes };
    return { ok: true, count: count, bytes: bytes };
  }

  /** 기록 문서 읽기. 형식이 맞지 않으면 null(그 값을 쓰지도 덮지도 않는다). */
  function readAttemptDoc(data) {
    if (!data || typeof data !== "object" || data.v !== DOC_VERSION) return null;
    var rec = data.record;
    if (!rec || typeof rec !== "object" || !Number.isSafeInteger(data.rev) || data.rev < 1) return null;
    if (recordIdOf(rec) == null || recordIdOf(rec) !== data.id || attemptIdOf(rec) !== data.attemptId) return null;
    return { id: data.id, attemptId: data.attemptId, rev: data.rev, record: rec };
  }

  function readSummary(s, key) {
    if (!s || typeof s !== "object" || !Number.isSafeInteger(s.id) || s.id <= 0) return null;
    if (s.attemptId !== "rec_" + s.id || (key != null && key !== s.attemptId)) return null;
    if (!Number.isSafeInteger(s.rev) || s.rev < 1) return null;
    return s;
  }

  /** 월 색인 문서들 → 요약 목록(id 순). 형식이 틀린 항목은 버리고, 같은 기록은 판이 큰 쪽만 남긴다. */
  function readIndexDocs(docs) {
    var by = {};
    (Array.isArray(docs) ? docs : []).forEach(function (d) {
      if (!d || d.v !== DOC_VERSION || !d.items || typeof d.items !== "object") return;
      Object.keys(d.items).forEach(function (k) {
        var s = readSummary(d.items[k], k);
        if (s && (!by[k] || by[k].rev < s.rev)) by[k] = s;
      });
    });
    return Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return a.id - b.id; });
  }

  /** 기존 기록 배열 → 기록 문서들 + 월 색인(작업 2.18). 판은 1. 원본을 바꾸지 않는다. */
  function splitRecords(history) {
    var docs = [];
    var index = {};
    (Array.isArray(history) ? history : []).forEach(function (h) {
      var aid = attemptIdOf(h);
      var month = aid && monthOf(h);
      if (!aid || !month) return;
      var record = JSON.parse(JSON.stringify(h));
      docs.push({ attemptId: aid, record: record });
      index[month] = index[month] || { v: DOC_VERSION, month: month, items: {} };
      index[month].items[aid] = summarize(record, 1);
    });
    return { docs: docs, index: index };
  }

  /** 기록 문서들 + 월 색인 → 기록 배열(id 순). 색인에 없는 문서는 넣지 않는다(일괄 쓰기의 반쪽은 없는 기록으로 본다). */
  function joinRecords(docs, index) {
    var listed = {};
    Object.keys(index || {}).forEach(function (m) {
      var items = (index[m] && index[m].items) || {};
      Object.keys(items).forEach(function (k) { listed[k] = true; });
    });
    var seen = {};
    var out = [];
    (Array.isArray(docs) ? docs : []).forEach(function (d) {
      if (!d || !listed[d.attemptId] || attemptIdOf(d.record) !== d.attemptId || seen[d.attemptId]) return;
      seen[d.attemptId] = true;
      out.push(JSON.parse(JSON.stringify(d.record)));
    });
    return out.sort(function (a, b) { return a.id - b.id; });
  }

  /** 다른 기기 기록 중 상세를 아직 받지 않은 것. 목록·통계에 필요한 필드만 있다. */
  function summaryRecord(s) {
    var out = { id: s.id, attemptId: s.attemptId, date: s.date, subject: s.subject, score: s.score, summaryOnly: true };
    // 6단계: 응시 종류·회차 묶음이 있는 기록은 다른 기기에서도 정규·연습 통계를 나눠 셀 수 있게 분류만 남긴다(원문은 넣지 않는다).
    if (s.kind) {
      out.attempt = { kind: s.kind, status: s.status || "done" };
      if (s.groupId != null) out.attempt.groupId = String(s.groupId);
    }
    return out;
  }

  /**
   * 화면에 보이는 기록 목록 = 기존 db.history + 이 기기의 기록 문서 사본 + 다른 기기 기록의 요약.
   * 같은 id는 한 번만 넣는다. 기록 문서 쪽이 기존 db.history보다 우선이고, 이 기기 사본의 판이 색인보다 오래됐으면 요약을 쓴다(상세를 열 때 다시 읽는다).
   * 이 기기의 미동기화 판(충돌 포함)은 색인 판과 관계없이 그대로 보인다(이 기기 결과를 숨기지 않는다).
   * 새 구조의 기록이 하나도 없으면 db.history 배열을 그대로 돌려준다(기존 동작과 같다).
   * local: [{ rev, record, unsynced? }], remote: readIndexDocs 결과
   */
  function mergeHistory(legacy, local, remote) {
    var loc = Array.isArray(local) ? local : [];
    var rem = Array.isArray(remote) ? remote : [];
    var base = Array.isArray(legacy) ? legacy : [];
    if (!loc.length && !rem.length) return base;
    var by = {};
    var order = [];
    var put = function (k, v) { if (!(k in by)) order.push(k); by[k] = v; };
    base.forEach(function (h) { if (h && h.id != null) put(String(h.id), h); });
    var revs = {};
    var pinned = {};
    loc.forEach(function (e) {
      if (!e || !e.record) return;
      var k = String(e.record.id);
      put(k, e.record);
      revs[k] = e.rev;
      if (e.unsynced) pinned[k] = true;
    });
    rem.forEach(function (s) {
      var k = String(s.id);
      if (pinned[k] || (revs[k] != null && revs[k] >= s.rev)) return;
      put(k, summaryRecord(s));
    });
    return order.map(function (k) { return by[k]; }).sort(function (a, b) { return Number(a.id) - Number(b.id); });
  }

  /** 새 기록 id가 이미 있는 기록과 겹치면 1씩 올린다(다른 기기가 같은 밀리초에 만든 기록과 섞이지 않게). */
  function freeRecordId(id, list) {
    var used = {};
    (Array.isArray(list) ? list : []).forEach(function (h) { if (h && h.id != null) used[String(h.id)] = true; });
    var n = Number(id);
    while (used[String(n)]) n++;
    return n;
  }

  // ───────────────────────── 2E: 학습자료(회차) 분리 (작업 2.18의 자료 부분, 2.20) ─────────────────────────
  // 회차 1개 = 상세 문서 users/{uid}/rounds/{roundKey} + 색인 문서 users/{uid}/libraryIndex/{roundKey}. 둘은 같은 판(rev)·같은 해시로 함께 쓴다.
  // roundKey = materialId + "~" + roundId. 회차 id("r1" 등)는 자료마다 겹치므로 자료 id와 묶는다.
  // 색인에는 문제·모범답안·채점평·배점표·공통 지문 같은 긴 텍스트를 넣지 않는다(요구 4.17). 상세 문서의 판·해시만 색인에 둔다.

  var LIB_ID = /^[A-Za-z0-9_-]{1,100}$/;
  var LIB_STATUSES = ["active", "deleted"];
  var INDEX_TEXT_MAX = 120; // 색인에 넣는 짧은 표시값(제목 등)의 글자 수 상한

  function roundKeyOf(materialId, roundId) {
    return typeof materialId === "string" && typeof roundId === "string" && LIB_ID.test(materialId) && LIB_ID.test(roundId) ? materialId + "~" + roundId : null;
  }
  function questionKeyOf(q) { return q && typeof q === "object" ? roundKeyOf(q.sourceMaterialId, q.sourceRoundId) : null; }
  function roundPath(uid, key) { return "users/" + uid + "/rounds/" + key; }
  function libraryIndexPath(uid, key) { return "users/" + uid + "/libraryIndex/" + key; }
  function libraryIndexCollectionPath(uid) { return "users/" + uid + "/libraryIndex"; }
  function shortText(v) { return String(v == null ? "" : v).slice(0, INDEX_TEXT_MAX); }

  /** 색인 요약. 목록·상태 표시에 필요한 짧은 값만 담는다. */
  function summarizeRound(content) {
    var c = content || {};
    var r = c.round || {};
    var m = c.material || {};
    var qs = Array.isArray(c.questions) ? c.questions : [];
    return {
      roundNo: typeof r.roundNo === "number" && isFinite(r.roundNo) ? r.roundNo : null,
      title: shortText(r.title),
      roundStatus: shortText(r.status),
      questionCount: qs.length,
      questionIds: qs.map(function (q) { return shortText(q && q.id); }),
      subject: shortText((qs[0] && qs[0].subject) || m.subject),
      materialTitle: shortText(m.title || (qs[0] && qs[0].materialTitle)),
      fileHash: shortText(m.fileHash), // 삭제 표시한 자료와 같은 PDF를 다른 기기에서 다시 등록하는 것을 알아보는 데 쓴다(분리 자료만)
    };
  }

  /** 상세 문서와 색인 문서를 만든다. content: { status, round, questions, material(분리 자료면 자료 레코드, 기존 자료의 회차면 null) } */
  function buildRoundDocs(key, materialId, roundId, rev, hash, savedAt, content) {
    var head = { v: DOC_VERSION, roundKey: key, materialId: materialId, roundId: roundId, rev: rev, hash: hash, status: content.status, savedAt: Number(savedAt) || 0 };
    var roundDoc = Object.assign({}, head, {
      round: content.round,
      questions: Array.isArray(content.questions) ? content.questions : [],
      material: content.material && typeof content.material === "object" ? content.material : null,
    });
    var bytes = estimateBytes(roundDoc);
    var indexDoc = Object.assign({}, head, { bytes: bytes, summary: summarizeRound(content) });
    return { roundDoc: roundDoc, indexDoc: indexDoc, bytes: bytes };
  }

  /**
   * 회차 1개의 쓰기 계획. o: { uid, key, materialId, roundId, rev(1부터), hash(content 해시, 호출자가 계산), savedAt, content }
   * 반환: { ok:true, key, rev, hash, roundPath, indexPath, roundDoc, indexDoc, bytes } | { ok:false, reason:'bad_uid'|'bad_key'|'bad_record'|'too_large', bytes? }
   * 원문을 자르지 않는다. 상세 문서가 안전 한도를 넘으면 계획 전체를 거부한다(요구 4.19, 기기에는 그대로 남는다).
   */
  function planRoundWrite(o) {
    var x = o || {};
    var uid = safeUid(x.uid);
    if (!uid) return fail("bad_uid");
    var key = roundKeyOf(x.materialId, x.roundId);
    if (!key || key !== x.key) return fail("bad_key");
    if (!Number.isSafeInteger(x.rev) || x.rev < 1 || typeof x.hash !== "string" || !x.hash) return fail("bad_record");
    var content;
    try { content = JSON.parse(JSON.stringify(x.content || {})); } catch (e) { return fail("bad_record"); } // Firestore는 undefined 값을 받지 않는다
    if (LIB_STATUSES.indexOf(content.status) < 0 || !content.round || typeof content.round !== "object") return fail("bad_record");
    var built = buildRoundDocs(key, x.materialId, x.roundId, x.rev, x.hash, x.savedAt, content);
    if (built.bytes > SAFE_BYTES) return fail("too_large", { bytes: built.bytes });
    return {
      ok: true, key: key, rev: x.rev, hash: x.hash,
      roundPath: roundPath(uid, key), indexPath: libraryIndexPath(uid, key),
      roundDoc: built.roundDoc, indexDoc: built.indexDoc, bytes: built.bytes,
    };
  }

  /** 트랜잭션에서 읽은 서버 색인과 이 기기 판을 비교한다. 기록(decideAttemptWrite)과 같은 규칙이고, 내용 비교는 해시로 한다. */
  function decideRoundWrite(i) {
    var o = i || {};
    return decideAttemptWrite({
      serverRev: o.serverRev,
      baseRev: o.baseRev,
      sameContent: o.serverRev != null && typeof o.hash === "string" && o.serverHash === o.hash,
      serverIsOwn: o.serverIsOwn,
    });
  }

  /** 이 앱보다 새 형식으로 쓴 문서(v가 더 큼). 읽지도 덮지도 않는다(새로고침 안내 대상). */
  function isNewerLibraryDoc(data) {
    return !!data && typeof data === "object" && typeof data.v === "number" && data.v > DOC_VERSION;
  }

  function readLibraryHead(d) {
    if (!d || typeof d !== "object" || d.v !== DOC_VERSION) return null;
    if (roundKeyOf(d.materialId, d.roundId) !== d.roundKey) return null;
    if (!Number.isSafeInteger(d.rev) || d.rev < 1 || typeof d.hash !== "string" || !d.hash) return null;
    if (LIB_STATUSES.indexOf(d.status) < 0) return null;
    return { roundKey: d.roundKey, materialId: d.materialId, roundId: d.roundId, rev: d.rev, hash: d.hash, status: d.status, savedAt: Number(d.savedAt) || 0 };
  }

  /** 색인 문서 읽기. 형식이 틀리면 null. */
  function readLibraryIndexDoc(d) {
    var h = readLibraryHead(d);
    if (!h) return null;
    h.summary = d.summary && typeof d.summary === "object" ? d.summary : {};
    h.bytes = Number(d.bytes) || 0;
    return h;
  }

  /** 상세 문서 읽기. 형식이 틀리면 null(그 값을 쓰지도 덮지도 않는다). */
  function readRoundDoc(d) {
    var h = readLibraryHead(d);
    if (!h || !d.round || typeof d.round !== "object" || !Array.isArray(d.questions)) return null;
    if (d.material != null && typeof d.material !== "object") return null;
    h.content = { status: d.status, round: d.round, questions: d.questions, material: d.material || null };
    return h;
  }

  /** 색인 문서들 → { items: 요약 목록, newer: 이 앱보다 새 형식인 문서 수 }. 같은 회차는 판이 큰 쪽만 남긴다. */
  function readLibraryIndexDocs(docs) {
    var by = {};
    var newer = 0;
    (Array.isArray(docs) ? docs : []).forEach(function (d) {
      if (isNewerLibraryDoc(d)) { newer++; return; }
      var s = readLibraryIndexDoc(d);
      if (s && (!by[s.roundKey] || by[s.roundKey].rev < s.rev)) by[s.roundKey] = s;
    });
    return { items: Object.keys(by).sort().map(function (k) { return by[k]; }), newer: newer };
  }

  function newerMaterial(a, b) {
    var ua = String((a.material && a.material.updatedAt) || ""), ub = String((b.material && b.material.updatedAt) || "");
    return ua !== ub ? ua > ub : a.rev > b.rev;
  }

  /**
   * 학습자료 → 회차 상세 문서들 + 색인 문서들(작업 2.18, Property 34). 판은 opts.rev(기본 1), 상태는 'active'. 원본을 바꾸지 않는다.
   * opts.hash(content) → 문자열(필수). 회차가 없는 자료와 회차를 찾을 수 없는 문항은 localOnly로 돌려준다(이 기기에만 남는다).
   */
  function splitLibrary(lib, opts) {
    var o = opts || {};
    var src = lib || {};
    var mats = Array.isArray(src.studyMaterials) ? src.studyMaterials : [];
    var rounds = Array.isArray(src.studyRounds) ? src.studyRounds : [];
    var qs = Array.isArray(src.questions) ? src.questions : [];
    var matById = {};
    mats.forEach(function (m) { if (m && typeof m.materialId === "string") matById[m.materialId] = m; });
    var byKey = {};
    var order = [];
    rounds.forEach(function (r) {
      var k = r && roundKeyOf(r.materialId, r.roundId);
      if (!k || byKey[k]) return;
      byKey[k] = { round: JSON.parse(JSON.stringify(r)), questions: [] };
      order.push(k);
    });
    var looseQuestions = [];
    qs.forEach(function (q) {
      var k = questionKeyOf(q);
      if (k && byKey[k]) byKey[k].questions.push(JSON.parse(JSON.stringify(q)));
      else if (q && q.sourceMaterialId) looseQuestions.push(q.id);
    });
    var withRounds = {};
    var roundDocs = [];
    var indexDocs = [];
    order.forEach(function (k) {
      var e = byKey[k];
      var mid = e.round.materialId;
      withRounds[mid] = true;
      var content = { status: "active", round: e.round, questions: e.questions, material: matById[mid] ? JSON.parse(JSON.stringify(matById[mid])) : null };
      var built = buildRoundDocs(k, mid, e.round.roundId, o.rev || 1, o.hash(content), o.savedAt || 0, content);
      roundDocs.push(built.roundDoc);
      indexDocs.push(built.indexDoc);
    });
    var looseMaterials = mats.filter(function (m) { return m && !withRounds[m.materialId]; }).map(function (m) { return m.materialId; });
    return { roundDocs: roundDocs, indexDocs: indexDocs, localOnly: { materials: looseMaterials, questions: looseQuestions } };
  }

  /**
   * 회차 상세 문서들 + 색인 문서들 → { studyMaterials, studyRounds, questions }(작업 2.18, Property 34).
   * 색인과 판·해시가 같은 활성 상세 문서만 넣는다(한쪽만 쓰인 문서와 삭제 표시한 회차는 없는 것으로 본다).
   * 자료 레코드는 같은 자료의 회차 문서 중 가장 최근에 고친(updatedAt, 판) 사본을 쓴다.
   */
  function joinLibrary(roundDocs, indexDocs) {
    var idx = {};
    (Array.isArray(indexDocs) ? indexDocs : []).forEach(function (d) {
      var s = readLibraryIndexDoc(d);
      if (s && (!idx[s.roundKey] || idx[s.roundKey].rev < s.rev)) idx[s.roundKey] = s;
    });
    var picked = {};
    var order = [];
    (Array.isArray(roundDocs) ? roundDocs : []).forEach(function (d) {
      var r = readRoundDoc(d);
      var s = r && idx[r.roundKey];
      if (!s || s.rev !== r.rev || s.hash !== r.hash || r.status !== "active" || s.status !== "active") return;
      if (!picked[r.roundKey]) order.push(r.roundKey);
      picked[r.roundKey] = r;
    });
    var out = { studyMaterials: [], studyRounds: [], questions: [] };
    var bestMat = {};
    var matOrder = [];
    order.forEach(function (k) {
      var r = picked[k];
      out.studyRounds.push(JSON.parse(JSON.stringify(r.content.round)));
      r.content.questions.forEach(function (q) { out.questions.push(JSON.parse(JSON.stringify(q))); });
      var m = r.content.material;
      if (m && m.materialId === r.materialId) {
        if (!bestMat[r.materialId]) matOrder.push(r.materialId);
        if (!bestMat[r.materialId] || newerMaterial({ material: m, rev: r.rev }, bestMat[r.materialId])) bestMat[r.materialId] = { material: m, rev: r.rev };
      }
    });
    matOrder.forEach(function (id) { out.studyMaterials.push(JSON.parse(JSON.stringify(bestMat[id].material))); });
    return out;
  }

  // ───────────────────────── 2F-1: 백업 파일 v2 (작업 2.21, Property 35) ─────────────────────────
  // 봉투 형식 { kind:'cpla-backup', v:2, … }. 최상위에 history·flashcards가 없어 구버전 앱의 복구는 아무것도 바꾸지 않고 거부한다(결정 D2).
  // main = 본문서 db와 같은 모양(분리 자료 제외). attempts·rounds = 분리 저장 대표 판. conflicts = 충돌로 보존 중인 이 기기 판·복구 충돌 사본.
  // PDF 원본·페이지 텍스트·이미지는 넣지 않는다(결정 D10). 자료 레코드의 파일 해시만 남는다.

  var BACKUP_KIND = "cpla-backup";
  var BACKUP_VERSION = 2;
  var SYNC_STATES = ["synced", "pending", "conflict", "too_large", "failed", "device_failed"];

  function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
  function cloneJson(v) { return v == null ? null : JSON.parse(JSON.stringify(v)); }
  /** 앱 DB 모양. 기존 복구(doImportDB)·이전 데이터 가져오기와 같은 기준: 객체이고 history·flashcards가 있다. */
  function isMainLike(v) { return isObj(v) && !!v.history && !!v.flashcards; }
  function syncOk(s) { return SYNC_STATES.indexOf(s) >= 0; }

  function readBackupAttempt(x) {
    if (!isObj(x) || !syncOk(x.sync)) return null;
    var d = readAttemptDoc({ v: DOC_VERSION, id: x.id, attemptId: x.attemptId, rev: x.rev, record: x.record });
    return d ? { attemptId: d.attemptId, id: d.id, rev: d.rev, record: d.record, sync: x.sync } : null;
  }
  function readBackupRound(x) {
    if (!isObj(x) || !syncOk(x.sync)) return null;
    var r = readRoundDoc({ v: DOC_VERSION, roundKey: x.roundKey, materialId: x.materialId, roundId: x.roundId, rev: x.rev, hash: x.hash, status: x.status, savedAt: 0, round: x.round, questions: x.questions, material: x.material == null ? null : x.material });
    if (!r || (r.content.material != null && !isObj(r.content.material))) return null;
    return { roundKey: r.roundKey, materialId: r.materialId, roundId: r.roundId, rev: r.rev, hash: r.hash, status: r.status, round: r.content.round, questions: r.content.questions, material: r.content.material, sync: x.sync };
  }
  function readBackupMaterial(x) {
    if (!isObj(x) || typeof x.materialId !== "string" || !LIB_ID.test(x.materialId)) return null;
    if (x.material != null && !(isObj(x.material) && x.material.materialId === x.materialId)) return null;
    return { materialId: x.materialId, material: x.material || null, deleted: x.deleted === true };
  }
  function readList(list, reader, keyOf) {
    if (!Array.isArray(list)) return null;
    var out = [];
    var seen = {};
    for (var i = 0; i < list.length; i++) {
      var v = reader(list[i]);
      if (!v) return null;
      if (keyOf) { var k = keyOf(v); if (seen[k]) return null; seen[k] = true; }
      out.push(v);
    }
    return out;
  }
  var byAttempt = function (a) { return a.attemptId; };
  var byRoundKey = function (r) { return r.roundKey; };
  var byMaterial = function (m) { return m.materialId; };

  function sortedCopy(list, keyOf) {
    return (Array.isArray(list) ? list : []).map(cloneJson).sort(function (a, b) { var x = String(keyOf(a)), y = String(keyOf(b)); return x < y ? -1 : x > y ? 1 : 0; });
  }

  /**
   * 백업 파일 v2를 만든다. 입력을 바꾸지 않는다. 같은 입력이면 같은 결과다(목록은 식별자 순).
   * p: { exportedAt, owner:{ scope, uid }, main, mainCloud?, attempts, rounds, materials, conflicts:{ attempts, rounds, materials },
   *      missing:{ attempts:[{ id, reason }], rounds:[{ id, reason }] }, reasons:[문자열] }
   * complete는 빠진 항목과 사유가 하나도 없을 때만 true다(누락·네트워크 실패·도중 변경이면 전체 백업이 아니다).
   */
  function buildBackup(p) {
    var x = p || {};
    var miss = x.missing || {};
    var missA = sortedCopy(miss.attempts, function (m) { return m.id; });
    var missR = sortedCopy(miss.rounds, function (m) { return m.id; });
    var reasons = (Array.isArray(x.reasons) ? x.reasons : []).map(String).filter(function (r, i, a) { return r && a.indexOf(r) === i; }).sort();
    var c = x.conflicts || {};
    var owner = x.owner && x.owner.uid ? { scope: "account", uid: String(x.owner.uid) } : { scope: "local", uid: null };
    var rounds = sortedCopy(x.rounds, byRoundKey);
    var out = {
      kind: BACKUP_KIND, v: BACKUP_VERSION,
      exportedAt: String(x.exportedAt || ""),
      owner: owner,
      complete: !missA.length && !missR.length && !reasons.length,
      incomplete: { reasons: reasons, attempts: missA, rounds: missR },
      pdfIncluded: false,
      main: cloneJson(x.main),
      attempts: sortedCopy(x.attempts, function (a) { return String(a.id).padStart(16, "0"); }),
      rounds: rounds,
      materials: sortedCopy(x.materials, byMaterial),
      conflicts: {
        attempts: sortedCopy(c.attempts, function (a) { return a.attemptId + ":" + a.rev; }),
        rounds: sortedCopy(c.rounds, function (r) { return r.roundKey + ":" + r.rev + ":" + r.hash; }),
        materials: sortedCopy(c.materials, byMaterial),
      },
    };
    if (isObj(x.mainCloud)) out.mainCloud = cloneJson(x.mainCloud);
    out.counts = {
      history: Array.isArray(out.main && out.main.history) ? out.main.history.length : 0,
      attempts: out.attempts.length,
      rounds: rounds.length,
      deletedRounds: rounds.filter(function (r) { return r.status === "deleted"; }).length,
      conflicts: out.conflicts.attempts.length + out.conflicts.rounds.length + out.conflicts.materials.length,
      missing: missA.length + missR.length,
    };
    return out;
  }

  /**
   * 백업 파일을 읽고 형식과 지원 버전을 모두 검사한다. 하나라도 틀리면 거부한다(부분 적용 없음).
   * 반환: { ok:true, version: 1|2, backup } | { ok:false, reason:'bad_json'|'not_backup'|'pending_result'|'newer_version'|'bad_format', at? }
   * v1 = 앱 DB 객체 그대로(기존 백업, 2D·2E 부분 백업 포함). 하위 문서 항목은 없다.
   */
  function parseBackup(input) {
    var o = input;
    if (typeof input === "string") { try { o = JSON.parse(input); } catch (e) { return fail("bad_json"); } }
    if (!isObj(o)) return fail("not_backup");
    if (o.kind === "cpla-pending-result") return fail("pending_result");
    if (o.kind === undefined) {
      if (!isMainLike(o)) return fail("not_backup");
      return { ok: true, version: 1, backup: { version: 1, owner: null, complete: null, main: cloneJson(o), attempts: [], rounds: [], materials: [], conflicts: { attempts: [], rounds: [], materials: [] } } };
    }
    if (o.kind !== BACKUP_KIND) return fail("not_backup");
    if (typeof o.v === "number" && o.v > BACKUP_VERSION) return fail("newer_version");
    if (o.v !== BACKUP_VERSION) return fail("bad_format", { at: "v" });
    if (!isMainLike(o.main)) return fail("bad_format", { at: "main" });
    var ow = o.owner;
    if (!isObj(ow) || !((ow.scope === "account" && safeUid(ow.uid)) || (ow.scope === "local" && ow.uid == null))) return fail("bad_format", { at: "owner" });
    if (o.mainCloud !== undefined && !isObj(o.mainCloud)) return fail("bad_format", { at: "mainCloud" });
    var c = o.conflicts;
    if (!isObj(c)) return fail("bad_format", { at: "conflicts" });
    var attempts = readList(o.attempts, readBackupAttempt, byAttempt);
    if (!attempts) return fail("bad_format", { at: "attempts" });
    var rounds = readList(o.rounds, readBackupRound, byRoundKey);
    if (!rounds) return fail("bad_format", { at: "rounds" });
    var materials = readList(o.materials, readBackupMaterial, byMaterial);
    if (!materials) return fail("bad_format", { at: "materials" });
    var ca = readList(c.attempts, readBackupAttempt), cr = readList(c.rounds, readBackupRound), cm = readList(c.materials, readBackupMaterial);
    if (!ca || !cr || !cm) return fail("bad_format", { at: "conflicts" });
    var b = {
      version: 2, owner: { scope: ow.scope, uid: ow.uid == null ? null : ow.uid }, complete: o.complete === true,
      main: cloneJson(o.main), attempts: cloneJson(attempts), rounds: cloneJson(rounds), materials: cloneJson(materials),
      conflicts: { attempts: cloneJson(ca), rounds: cloneJson(cr), materials: cloneJson(cm) },
    };
    if (o.mainCloud !== undefined) b.mainCloud = cloneJson(o.mainCloud);
    return { ok: true, version: 2, backup: b };
  }

  function idSet(list) { var s = {}; (Array.isArray(list) ? list : []).forEach(function (v) { s[String(v)] = true; }); return s; }

  /**
   * 복구 1단계: 본문(main)에서 분리 저장 식별자와 겹치는 항목을 빼고, 뺀 항목은 비교 대상(후보)으로 돌린다.
   * 분리 기록·자료의 원문을 본문서에 다시 쌓지 않기 위해서다. v1·v2 모두 같은 규칙이다. 입력을 바꾸지 않는다.
   * known: { attemptIds, roundKeys, materialIds } 이 계정의 기기 사본·클라우드 색인이 아는 분리 식별자(기존 구조 키 제외).
   * 반환: { main, attempts, rounds, materials, conflicts, fromMain:{ attempts:[{ attemptId, id, record }], rounds:[{ roundKey, round, questions }] } }
   */
  function prepareImport(backup, known) {
    var b = backup || {};
    var k = known || {};
    var aIds = idSet(k.attemptIds);
    var rKeys = idSet(k.roundKeys);
    var mIds = idSet(k.materialIds);
    if (k.account !== false) { // 로컬 범위는 파일의 분리 항목을 적용하지 않으므로 그 ID로 본문을 거르지 않는다
      (b.attempts || []).forEach(function (a) { aIds[String(a.id)] = true; });
      (b.rounds || []).forEach(function (r) { rKeys[r.roundKey] = true; });
      (b.materials || []).forEach(function (m) { mIds[m.materialId] = true; });
      (b.rounds || []).forEach(function (r) { if (r.material) mIds[r.materialId] = true; });
    }
    var main = cloneJson(b.main) || {};
    var fromMain = { attempts: [], rounds: [] };
    if (Array.isArray(main.history)) {
      main.history = main.history.filter(function (h) {
        var aid = attemptIdOf(h);
        if (!aid || !aIds[String(h.id)]) return true;
        fromMain.attempts.push({ attemptId: aid, id: Number(h.id), record: h });
        return false;
      });
    }
    var groups = {};
    var order = [];
    var group = function (key) { if (!groups[key]) { groups[key] = { roundKey: key, round: null, questions: [] }; order.push(key); } return groups[key]; };
    if (Array.isArray(main.studyRounds)) {
      main.studyRounds = main.studyRounds.filter(function (r) {
        var key = r && roundKeyOf(r.materialId, r.roundId);
        if (!key || !rKeys[key]) return true;
        group(key).round = r;
        return false;
      });
    }
    if (Array.isArray(main.questions)) {
      main.questions = main.questions.filter(function (q) {
        var key = questionKeyOf(q);
        if (!key || !rKeys[key]) return true;
        group(key).questions.push(q);
        return false;
      });
    }
    if (Array.isArray(main.studyMaterials)) main.studyMaterials = main.studyMaterials.filter(function (m) { return !(m && typeof m.materialId === "string" && mIds[m.materialId]); });
    order.forEach(function (key) { fromMain.rounds.push(groups[key]); });
    return {
      main: main,
      attempts: cloneJson(b.attempts || []), rounds: cloneJson(b.rounds || []), materials: cloneJson(b.materials || []),
      conflicts: cloneJson(b.conflicts || { attempts: [], rounds: [], materials: [] }),
      fromMain: fromMain,
    };
  }

  function partOf(c) { return { round: c && c.round != null ? c.round : null, questions: c && Array.isArray(c.questions) ? c.questions : [] }; }

  /**
   * 복구 2단계: 항목마다 추가·같음·충돌 사본을 정한다. 기존 데이터는 어떤 경우에도 바꾸지 않는다(결정 D3).
   * o: { prepared, hash(value)→문자열, lookup:{ attempts:{ id: L }, rounds:{ key: L }, materials:{ id: L } }, materialsByHash:{ fileHash:[materialId] }, account:boolean }
   *   L = { exists, verified, record? | content? (round·questions·material·status), hash?, value? (자료 행) }. 없는 항목은 { exists:false, verified:true }.
   * 규칙: 같은 ID·같은 내용 → 건너뜀. 같은 ID·다른 내용 또는 확인할 수 없음 → 복구 파일 내용을 충돌 사본으로(자동 업로드 없음).
   *       없는 ID → 추가(로그인 계정만). 같은 PDF(파일 해시)의 다른 자료가 이미 있으면 그 회차는 추가하지 않고 사본으로 둔다.
   * 충돌 사본은 (종류, ID, 내용 해시)가 같으면 하나다. 지금 데이터와 내용이 같은 사본은 만들지 않는다.
   * 반환: { ok:true, main, add:{ attempts, rounds, materials }, same:n, copies:[{ key, type, id, reason, hash, item }], notApplied:n }
   *     | { ok:false, reason:'bad_format', at } (회차 해시가 내용과 다르면 파일 전체를 거부한다)
   */
  function planImport(o) {
    var x = o || {};
    var P = x.prepared || {};
    var H = x.hash;
    var LK = x.lookup || {};
    var look = function (kind, id) { var m = LK[kind] || {}; return Object.prototype.hasOwnProperty.call(m, id) ? m[id] : { exists: false, verified: false }; };
    var out = { ok: true, main: P.main, add: { attempts: [], rounds: [], materials: [] }, same: 0, copies: [], notApplied: 0 };
    var copyKeys = {};
    var copy = function (type, id, reason, item) {
      var h = H(item);
      var key = "bkcopy:" + type + ":" + id + ":" + h;
      if (copyKeys[key]) return;
      copyKeys[key] = true;
      out.copies.push({ key: key, type: type, id: String(id), reason: reason, hash: h, item: item });
    };
    var contentHash = function (r) { return H({ status: r.status, round: r.round, questions: r.questions, material: r.material }); };
    var rounds = (P.rounds || []).concat((P.conflicts && P.conflicts.rounds) || []);
    for (var i = 0; i < rounds.length; i++) if (contentHash(rounds[i]) !== rounds[i].hash) return fail("bad_format", { at: "round_hash" });
    var C = P.conflicts || {};
    var F = P.fromMain || {};
    if (!x.account) {
      // 로그인 전(로컬) 범위에는 분리 저장소가 없다. 새 저장 구조 항목은 복구하지 않고 개수만 알린다(본문에 넣지도 않는다).
      [P.attempts, P.rounds, P.materials, C.attempts, C.rounds, C.materials, F.attempts, F.rounds].forEach(function (l) { out.notApplied += (l || []).length; });
      return out;
    }

    // 새 본문에 남는 기존 구조 항목(같은 ID가 있으면 그것도 지금 데이터다)
    var mainHist = {};
    (Array.isArray(P.main && P.main.history) ? P.main.history : []).forEach(function (h) { if (h && h.id != null) mainHist[String(h.id)] = h; });
    var mainRound = {};
    (Array.isArray(P.main && P.main.studyRounds) ? P.main.studyRounds : []).forEach(function (r) { var k = r && roundKeyOf(r.materialId, r.roundId); if (k) mainRound[k] = { round: r, questions: [] }; });
    (Array.isArray(P.main && P.main.questions) ? P.main.questions : []).forEach(function (q) { var k = questionKeyOf(q); if (k) (mainRound[k] = mainRound[k] || { round: null, questions: [] }).questions.push(q); });

    var fileA = {};
    (P.attempts || []).forEach(function (a) { fileA[String(a.id)] = a; });
    var fileR = {};
    (P.rounds || []).forEach(function (r) { fileR[r.roundKey] = r; });

    // ── 응시 기록 ──
    var curAttempt = function (id) {
      if (mainHist[id]) return { exists: true, verified: true, record: mainHist[id] };
      return look("attempts", id);
    };
    (P.attempts || []).forEach(function (a) {
      var id = String(a.id);
      var L = curAttempt(id);
      var item = { attemptId: a.attemptId, id: a.id, rev: a.rev, record: a.record };
      if (!L.exists && L.verified) { if (x.account) out.add.attempts.push(a); else out.notApplied++; return; }
      if (L.exists && L.verified && H(L.record) === H(a.record)) { out.same++; return; }
      copy("attempt", a.attemptId, L.verified ? "different" : "unverified", Object.assign(item, { sync: "conflict" }));
    });
    // 후보(본문에서 뺀 항목·파일의 충돌 판)는 지금 데이터와 같을 때만 건너뛰고, 그 밖에는 모두 사본으로 남긴다(버리지 않는다).
    var attemptCandidate = function (c, reason) {
      var id = String(c.id);
      var L = curAttempt(id);
      if (!L.exists && fileA[id] && !mainHist[id]) L = { exists: true, verified: true, record: fileA[id].record };
      if (L.exists && L.verified && H(L.record) === H(c.record)) { out.same++; return; }
      copy("attempt", c.attemptId, L.verified ? reason : "unverified", { attemptId: c.attemptId, id: c.id, rev: c.rev || 1, record: c.record, sync: "conflict" });
    };
    ((P.fromMain && P.fromMain.attempts) || []).forEach(function (c) { attemptCandidate(c, "different"); });
    ((P.conflicts && P.conflicts.attempts) || []).forEach(function (c) { attemptCandidate(c, "file_conflict"); });

    // ── 학습자료 회차 ──
    var curRound = function (key) {
      if (mainRound[key]) return { exists: true, verified: true, part: mainRound[key], legacy: true };
      var L = look("rounds", key);
      return L.exists && L.verified && L.content ? { exists: true, verified: true, part: partOf(L.content), content: L.content, hash: L.hash } : L;
    };
    var byHash = x.materialsByHash || {};
    (P.rounds || []).forEach(function (r) {
      var L = curRound(r.roundKey);
      if (!L.exists && L.verified) {
        var fh = r.material && String(r.material.fileHash || "").trim().toLowerCase();
        var others = fh ? (byHash[fh] || []).filter(function (id) { return id !== r.materialId; }) : [];
        if (others.length) { copy("round", r.roundKey, "same_pdf", Object.assign({}, r, { sync: "conflict" })); return; }
        if (x.account) out.add.rounds.push(r); else out.notApplied++;
        return;
      }
      if (L.exists && L.verified && !L.legacy && L.hash === r.hash) { out.same++; return; }
      if (L.exists && L.verified && L.legacy && H(L.part) === H(partOf(r))) { out.same++; return; }
      copy("round", r.roundKey, L.verified ? "different" : "unverified", Object.assign({}, r, { sync: "conflict" }));
    });
    /** 사본으로 둘 회차를 백업 파일에 다시 담을 수 있는 모양으로 만든다(본문에서 뺀 회차는 회차·문항만 있어 나머지를 채운다). */
    var roundCopyItem = function (c) {
      if (c.hash != null) return Object.assign({}, c, { sync: "conflict" });
      var ids = c.roundKey.split("~");
      var r = { roundKey: c.roundKey, materialId: ids[0], roundId: ids[1], rev: 1, status: "active", round: c.round || { materialId: ids[0], roundId: ids[1] }, questions: c.questions || [], material: null, sync: "conflict" };
      r.hash = contentHash(r);
      return r;
    };
    var roundCandidate = function (c, reason) {
      var L = curRound(c.roundKey);
      if (!L.exists && fileR[c.roundKey]) L = { exists: true, verified: true, part: partOf(fileR[c.roundKey]), hash: fileR[c.roundKey].hash, content: fileR[c.roundKey] };
      var full = c.hash != null; // 충돌 판(전체 내용)과 본문에서 뺀 회차(회차·문항만)를 구분한다
      if (L.exists && L.verified && (full && L.hash != null ? L.hash === c.hash : H(L.part) === H(partOf(c)))) { out.same++; return; }
      copy("round", c.roundKey, L.verified ? reason : "unverified", roundCopyItem(c));
    };
    ((P.fromMain && P.fromMain.rounds) || []).forEach(function (c) { roundCandidate(c, "different"); });
    ((P.conflicts && P.conflicts.rounds) || []).forEach(function (c) { roundCandidate(c, "file_conflict"); });

    // ── 회차 없는 분리 자료 레코드 ──
    var matVal = function (m) { return { material: m.material, deleted: !!m.deleted }; };
    var matCandidate = function (m, reason, addable) {
      var L = look("materials", m.materialId);
      var item = { materialId: m.materialId, material: m.material, deleted: !!m.deleted };
      if (!L.exists && L.verified && addable) { if (x.account) out.add.materials.push(item); else out.notApplied++; return; }
      if (L.exists && L.verified && L.value && H(L.value) === H(matVal(m))) { out.same++; return; }
      if (L.exists && L.verified && !L.value) { out.same++; return; } // 회차 문서에 실린 자료(따로 둘 행이 없다)
      copy("material", m.materialId, L.verified ? reason : "unverified", item);
    };
    (P.materials || []).forEach(function (m) { matCandidate(m, "different", true); });
    ((P.conflicts && P.conflicts.materials) || []).forEach(function (m) { matCandidate(m, "file_conflict", false); });
    return out;
  }

  /** 백업 항목 하나의 형식 검사(type: 'attempt'|'round'|'material'). 맞으면 정규화한 값, 아니면 null. */
  function readBackupItem(type, item) {
    return type === "attempt" ? readBackupAttempt(item) : type === "round" ? readBackupRound(item) : type === "material" ? readBackupMaterial(item) : null;
  }

  var api = {
    BACKUP_KIND: BACKUP_KIND,
    BACKUP_VERSION: BACKUP_VERSION,
    readBackupItem: readBackupItem,
    buildBackup: buildBackup,
    parseBackup: parseBackup,
    prepareImport: prepareImport,
    planImport: planImport,
    DOC_VERSION: DOC_VERSION,
    SAFE_BYTES: SAFE_BYTES,
    MAX_INDEX_ITEMS: MAX_INDEX_ITEMS,
    roundKeyOf: roundKeyOf,
    questionKeyOf: questionKeyOf,
    roundPath: roundPath,
    libraryIndexPath: libraryIndexPath,
    libraryIndexCollectionPath: libraryIndexCollectionPath,
    summarizeRound: summarizeRound,
    planRoundWrite: planRoundWrite,
    decideRoundWrite: decideRoundWrite,
    isNewerLibraryDoc: isNewerLibraryDoc,
    readLibraryIndexDoc: readLibraryIndexDoc,
    readRoundDoc: readRoundDoc,
    readLibraryIndexDocs: readLibraryIndexDocs,
    splitLibrary: splitLibrary,
    joinLibrary: joinLibrary,
    safeUid: safeUid,
    attemptIdOf: attemptIdOf,
    monthOf: monthOf,
    attemptPath: attemptPath,
    indexPath: indexPath,
    indexCollectionPath: indexCollectionPath,
    summarize: summarize,
    planAttemptWrite: planAttemptWrite,
    decideAttemptWrite: decideAttemptWrite,
    projectIndex: projectIndex,
    readAttemptDoc: readAttemptDoc,
    readIndexDocs: readIndexDocs,
    splitRecords: splitRecords,
    joinRecords: joinRecords,
    mergeHistory: mergeHistory,
    freeRecordId: freeRecordId,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLAStorageSplit = api;
})(typeof window !== "undefined" ? window : globalThis);
