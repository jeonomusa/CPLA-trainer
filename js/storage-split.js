/**
 * CPLA 트레이너 — 저장 분할·조립 순수 모듈 (2D: 응시 기록, 작업 2.18의 기록 부분)
 *
 * 응시 기록 1건 = 기록 문서 users/{uid}/attempts/{attemptId} 1개.
 * 목록용 요약 = 월별 색인 users/{uid}/attemptIndex/{YYYY-MM}의 items 맵(키 = attemptId).
 * 본문서 users/{uid}의 db 필드는 이 모듈의 어떤 쓰기 계획에도 들어가지 않는다(구버전 호환, 요구 4.16·4.23).
 * DOM·Firestore·저장소를 참조하지 않는다. 학습자료 분할(2E)과 백업 형식(2F)은 아직 없다.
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
    return { id: s.id, attemptId: s.attemptId, date: s.date, subject: s.subject, score: s.score, summaryOnly: true };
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

  var api = {
    DOC_VERSION: DOC_VERSION,
    SAFE_BYTES: SAFE_BYTES,
    MAX_INDEX_ITEMS: MAX_INDEX_ITEMS,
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
