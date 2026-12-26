/**
 * CPLA 트레이너 — 응시 세션(임시 답안) 순수 모듈 (Phase 2.1, 작업 2.14)
 *
 * DOM·Firestore·localStorage·IndexedDB를 참조하지 않는다. 저장소 읽기·쓰기는 app.js가 맡고,
 * 이 파일은 "무엇을 어떤 모양으로 저장하고, 읽은 것을 언제 받아들일지"만 정한다.
 * (브라우저에서는 window.CPLAExamSession, 테스트에서는 같은 파일을 vm으로 읽어 검증)
 *
 * 세션은 items[] 배열이다. 단일 문제 응시는 항목 1개이고, 회차 전체 응시(6.x)는 같은 스키마를 항목 여러 개로 쓴다.
 * 이후 작업(2.22 pendingResult·내보내기, 6.4·6.6 채점 상태·시간)이 이 모듈을 확장한다.
 */
(function (root) {
  "use strict";

  var SCHEMA_VERSION = 1;
  var KIND = "cpla-exam-session";
  var KEY_PREFIX = "cpla_exam_session_v1:";
  // study-idb.js 의 sessions 저장소(keyPath: materialId)에 쓰는 예약 키. 자료 삭제는 materialId 로만 지우므로 충돌하지 않는다.
  var IDB_KEY = "__exam_session__";

  function uidOrNull(uid) {
    return typeof uid === "string" && uid ? uid : null;
  }

  /** localStorage 키. 계정마다 다르다(uid 없음 = 로그아웃 상태의 'local'). */
  function draftKey(uid) {
    return KEY_PREFIX + (uidOrNull(uid) || "local");
  }

  /** 문자열 목록의 내용 해시(cyrb53). 파트 경계가 섞이지 않게 길이를 함께 넣는다. 보안용이 아니라 버전 비교용이다. */
  function materialHash(parts) {
    var s = (Array.isArray(parts) ? parts : [parts])
      .map(function (p) {
        var t = p == null ? "" : String(p);
        return t.length + ":" + t;
      })
      .join("|");
    var h1 = 0xdeadbeef;
    var h2 = 0x41c6ce57;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
  }

  function str(v) {
    return typeof v === "string" ? v : "";
  }

  function posInt(v, fallback) {
    var n = Math.floor(Number(v));
    return isFinite(n) && n >= 1 ? n : fallback;
  }

  function nullableStr(v) {
    return typeof v === "string" && v ? v : null;
  }

  /** 항목 하나를 저장 모양으로 맞춘다. 문제·채점 자료는 시작 시점의 스냅샷이라 그대로 보존한다. */
  function normalizeItem(it, index) {
    if (!it || typeof it !== "object") return null;
    var answers = {};
    var src = it.answers && typeof it.answers === "object" ? it.answers : {};
    Object.keys(src).forEach(function (k) {
      if (typeof src[k] === "string") answers[k] = src[k];
    });
    var scope = it.scope && typeof it.scope === "object" ? it.scope : {};
    return {
      itemId: str(it.itemId) || "item" + (index + 1),
      subject: str(it.subject),
      question: str(it.question),
      rubric: str(it.rubric),
      time: Number(it.time) || 0,
      scope: {
        sourceMaterialId: nullableStr(scope.sourceMaterialId),
        sourceRoundId: nullableStr(scope.sourceRoundId),
        sourceQuestionId: nullableStr(scope.sourceQuestionId),
      },
      materialHash: nullableStr(it.materialHash),
      answers: answers,
      currPage: posInt(it.currPage, 1),
      totalPage: posInt(it.totalPage, 1),
    };
  }

  /** 응시 범위 식별자. 단일 문제는 출처 ID, 직접 입력 문제는 'direct'. */
  function scopeKeyOf(items) {
    return items
      .map(function (it) {
        var s = it.scope;
        if (!s.sourceMaterialId && !s.sourceRoundId && !s.sourceQuestionId) return "direct";
        return [s.sourceMaterialId || "", s.sourceRoundId || "", s.sourceQuestionId || ""].join("/");
      })
      .join("|");
  }

  /**
   * 새 세션을 만든다. 시험 시작 시점에 한 번 호출한다.
   * opts: { uid, items:[{subject,question,rubric,time,scope,materialHash,answers,currPage,totalPage}],
   *         startedAt(ms), totalSeconds, sessionId? }
   * 시험 시간은 종료 예정 시각(deadlineAt)으로 보존한다. remainingSeconds는 저장 시점의 값(참고용·시계 이상 시 대체).
   */
  function createSession(opts) {
    var o = opts || {};
    var items = (Array.isArray(o.items) ? o.items : []).map(normalizeItem).filter(Boolean);
    if (!items.length) throw new Error("createSession: items가 비어 있습니다.");
    var startedAt = Number(o.startedAt) || Date.now();
    var total = Math.max(0, Math.floor(Number(o.totalSeconds) || 0));
    return {
      kind: KIND,
      v: SCHEMA_VERSION,
      sessionId: str(o.sessionId) || "ses_" + startedAt.toString(36) + Math.random().toString(36).slice(2, 8),
      uid: uidOrNull(o.uid),
      startedAt: startedAt,
      savedAt: startedAt,
      scopeKey: scopeKeyOf(items),
      timer: { totalSeconds: total, deadlineAt: startedAt + total * 1000, remainingSeconds: total },
      items: items,
      activeIndex: 0,
      // 채점은 성공했으나 기록 저장을 확인하지 못한 결과(N1, 2.22). makePendingResult()로 채운다.
      pendingResult: null,
    };
  }

  /** 종료 예정 시각 기준 남은 초. 시계가 거꾸로 가도 총 시간을 넘지 않는다. */
  function secondsLeft(timer, now) {
    if (!timer) return 0;
    var total = Math.max(0, Math.floor(Number(timer.totalSeconds) || 0));
    var left = isFinite(Number(timer.deadlineAt))
      ? Math.ceil((Number(timer.deadlineAt) - (Number(now) || Date.now())) / 1000)
      : Math.floor(Number(timer.remainingSeconds) || 0);
    return Math.min(total, Math.max(0, left));
  }

  /** 세션을 저장용 문자열로 만든다. 모양이 잘못됐으면 던진다(저장 실패를 숨기지 않는다). */
  function serializeSession(session, now) {
    if (!session || session.kind !== KIND) throw new Error("serializeSession: 세션이 아닙니다.");
    var items = (session.items || []).map(normalizeItem);
    if (!items.length || items.indexOf(null) >= 0) throw new Error("serializeSession: items가 올바르지 않습니다.");
    var t = Number(now) || Date.now();
    var timer = session.timer || {};
    // 저장하지 못한 채점 결과가 모양이 틀려 조용히 사라지지 않게, 틀리면 던진다.
    var pending = normalizePendingResult(session.pendingResult);
    if (session.pendingResult != null && !pending) throw new Error("serializeSession: pendingResult가 올바르지 않습니다.");
    var out = {
      kind: KIND,
      v: SCHEMA_VERSION,
      sessionId: session.sessionId,
      uid: uidOrNull(session.uid),
      startedAt: session.startedAt,
      savedAt: t,
      scopeKey: scopeKeyOf(items),
      timer: {
        totalSeconds: timer.totalSeconds,
        deadlineAt: timer.deadlineAt,
        remainingSeconds: secondsLeft(timer, t),
      },
      items: items,
      activeIndex: Math.min(Math.max(0, Math.floor(Number(session.activeIndex) || 0)), items.length - 1),
      pendingResult: pending,
    };
    return JSON.stringify(out);
  }

  /**
   * 저장된 문자열을 복구 후보로 받아들일지 판단한다.
   * ctx: { uid, authChecked, now, scopeKey?, currentHashOf?(item) }
   *  - authChecked 가 참일 때만 읽는다(인증 확인 전에는 uid 를 알 수 없다).
   *  - 계정(uid)이 다르면 거부한다. 'local' 세션(uid=null)은 로그아웃 상태(ctx.uid=null)에서만 통과한다.
   *  - 범위(scopeKey)가 항목에서 다시 계산한 값과 다르거나 ctx.scopeKey 와 다르면 거부한다.
   *  - 자료 해시가 현재 자료와 다르면 거부하지 않고 notices 로 알린다. 복원은 항상 보존된 스냅샷을 쓴다.
   *    currentHashOf(item): 해시 문자열, 원본 문항이 없으면 null, 비교할 수 없으면 undefined.
   * 반환: { ok:true, session, notices:[{code,itemId}], remainingSeconds } | { ok:false, reason }
   *  reason: auth_unchecked | empty | corrupt | unsupported | account_mismatch | scope_mismatch
   */
  function restoreSession(raw, ctx) {
    var c = ctx || {};
    if (!c.authChecked) return { ok: false, reason: "auth_unchecked" };
    if (raw == null || raw === "") return { ok: false, reason: "empty" };
    var body;
    try {
      body = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch (e) {
      return { ok: false, reason: "corrupt" };
    }
    if (!body || typeof body !== "object" || body.kind !== KIND) return { ok: false, reason: "corrupt" };
    if (body.v !== SCHEMA_VERSION) return { ok: false, reason: "unsupported" };
    if (uidOrNull(body.uid) !== uidOrNull(c.uid)) return { ok: false, reason: "account_mismatch" };
    if (!Array.isArray(body.items) || !body.items.length) return { ok: false, reason: "corrupt" };
    var items = body.items.map(normalizeItem);
    if (items.indexOf(null) >= 0 || !body.timer || typeof body.timer !== "object") return { ok: false, reason: "corrupt" };
    var key = scopeKeyOf(items);
    if (body.scopeKey !== key || (c.scopeKey != null && c.scopeKey !== key)) return { ok: false, reason: "scope_mismatch" };

    var notices = [];
    if (typeof c.currentHashOf === "function") {
      items.forEach(function (it) {
        if (!it.scope.sourceQuestionId) return;
        var cur = c.currentHashOf(it);
        if (cur === null) notices.push({ code: "material_missing", itemId: it.itemId });
        else if (typeof cur === "string" && it.materialHash && cur !== it.materialHash) notices.push({ code: "material_changed", itemId: it.itemId });
      });
    }
    var pending = body.pendingResult == null ? null : normalizePendingResult(body.pendingResult);
    // 읽을 수 없는 pendingResult는 답안 복구까지 막지 않고 알린다. 저장소의 원본은 자동으로 지우지 않는다.
    if (body.pendingResult != null && !pending) notices.push({ code: "pending_result_invalid", itemId: null });
    var session = {
      kind: KIND,
      v: SCHEMA_VERSION,
      sessionId: str(body.sessionId),
      uid: uidOrNull(body.uid),
      startedAt: Number(body.startedAt) || 0,
      savedAt: Number(body.savedAt) || 0,
      scopeKey: key,
      timer: {
        totalSeconds: Math.max(0, Math.floor(Number(body.timer.totalSeconds) || 0)),
        deadlineAt: Number(body.timer.deadlineAt),
        remainingSeconds: Math.max(0, Math.floor(Number(body.timer.remainingSeconds) || 0)),
      },
      items: items,
      activeIndex: Math.min(Math.max(0, Math.floor(Number(body.activeIndex) || 0)), items.length - 1),
      pendingResult: pending,
    };
    return { ok: true, session: session, notices: notices, remainingSeconds: secondsLeft(session.timer, c.now) };
  }

  /**
   * 저장 계층 두 곳(localStorage, IndexedDB)에서 읽은 후보 중 받아들일 수 있는 가장 최근 것을 고른다.
   * candidates: [{ layer, raw }]. 반환: { ok, session, notices, remainingSeconds, layer, rejected:[{layer,reason}] }
   * 실패일 때 reason 은 후보가 없으면 'empty', 있으면 계정 불일치를 뺀 첫 거부 사유(없으면 'empty').
   * 다른 계정 세션(account_mismatch)은 사용자에게 보이지 않아야 하므로 reason 으로 올리지 않는다.
   */
  function restoreBest(candidates, ctx) {
    var best = null;
    var rejected = [];
    (candidates || []).forEach(function (cand) {
      if (!cand || cand.raw == null || cand.raw === "") return;
      var r = restoreSession(cand.raw, ctx);
      if (!r.ok) {
        rejected.push({ layer: cand.layer, reason: r.reason });
        return;
      }
      if (!best || r.session.savedAt > best.session.savedAt) {
        best = r;
        best.layer = cand.layer;
      }
    });
    if (best) {
      best.rejected = rejected;
      return best;
    }
    var visible = rejected.filter(function (x) {
      return x.reason !== "account_mismatch";
    });
    return { ok: false, reason: visible.length ? visible[0].reason : "empty", rejected: rejected };
  }

  // ---- N1: 채점 성공 후 기록 저장 실패 복구 (작업 2.22) ----
  // 판단만 한다. 저장소 쓰기·DOM·AI 호출은 app.js가 맡는다. 이 함수들은 채점 요청을 만들거나 보내지 않는다.

  var PENDING_V = 1;
  var EXPORT_KIND = "cpla-pending-result";

  /** 저장하지 못한 채점 결과를 세션에 넣을 모양으로 만든다. 문제·rubric·답안은 record가 시험 시작 시점 값 그대로 담고 있다. */
  function makePendingResult(record, now) {
    if (!record || typeof record !== "object" || record.id == null) throw new Error("makePendingResult: record가 올바르지 않습니다.");
    return { v: PENDING_V, gradedAt: Number(now) || Date.now(), record: record };
  }

  /** 모양이 맞으면 그대로, 아니면 null. */
  function normalizePendingResult(p) {
    if (!p || typeof p !== "object" || p.v !== PENDING_V) return null;
    if (!p.record || typeof p.record !== "object" || p.record.id == null) return null;
    return { v: PENDING_V, gradedAt: Number(p.gradedAt) || 0, record: p.record };
  }

  /** 복원한 세션을 어느 화면으로 열지. pendingResult가 있으면 답안 입력이 아니라 보존된 결과 화면이다. */
  function planRecoveryScreen(session) {
    return session && normalizePendingResult(session.pendingResult) ? "pending_result" : "answer";
  }

  var RESAVE_MESSAGES = {
    auth_unchecked: "로그인 상태를 아직 확인하지 못했습니다. 잠시 후 다시 시도해 주세요. 결과는 지우지 않았습니다.",
    account_mismatch: "이 결과는 다른 계정(또는 로그아웃 상태)에서 채점한 것이라 지금 계정에는 저장하지 않습니다. 결과는 지우지 않았습니다.",
    sync_pending: "클라우드 계정 데이터를 아직 불러오지 못해 저장을 보류했습니다. 이 기기의 데이터가 다른 계정의 것일 수 있어 지금은 저장하지 않습니다. 동기화가 끝난 뒤 다시 시도하거나 결과를 내보내 주세요.",
    account_changed: "이 화면에서 로그인 계정이 바뀌어 이 기기의 데이터가 이전 계정의 것일 수 있습니다. 지금은 저장하지 않습니다. 페이지를 새로고침한 뒤 다시 시도하거나 결과를 내보내 주세요. 결과는 지우지 않았습니다.",
    history_unavailable: "기록 목록을 확인하지 못해 저장하지 않았습니다. 결과는 지우지 않았습니다.",
  };

  /**
   * 보존된 결과를 db.history에 다시 저장해도 되는지 판단한다.
   * ctx: { uid(현재), authChecked, sessionUid(결과를 채점한 세션의 uid), isFirstSyncDone, accountChanged, history, recordId }
   * 반환: { action:'save'|'already_saved'|'blocked', reason?, message? }
   *  - 'already_saved': 같은 record.id가 이미 history에 있다. push 없이 saveDB()로 저장 사실만 확인한다.
   *  - 로그인 계정은 isFirstSyncDone === true 일 때만 'save'다(공용 로컬 DB가 다른 계정의 것일 수 있다).
   *  - accountChanged: 이 페이지에서 로그인 계정이 바뀐 적이 있다. firebase.js가 isFirstSyncDone을 되돌리지 않아
   *    그 값이 이전 계정의 것일 수 있으므로(2C 전까지) 새로고침 전에는 저장하지 않는다.
   */
  function planResave(ctx) {
    var c = ctx || {};
    function blocked(reason) {
      return { action: "blocked", reason: reason, message: RESAVE_MESSAGES[reason] };
    }
    if (!c.authChecked) return blocked("auth_unchecked");
    if (uidOrNull(c.sessionUid) !== uidOrNull(c.uid)) return blocked("account_mismatch");
    if (c.accountChanged) return blocked("account_changed");
    if (uidOrNull(c.uid) && c.isFirstSyncDone !== true) return blocked("sync_pending");
    if (!Array.isArray(c.history)) return blocked("history_unavailable");
    var dup = c.history.some(function (h) {
      return h && String(h.id) === String(c.recordId);
    });
    return { action: dup ? "already_saved" : "save" };
  }

  /**
   * 보존된 결과를 db.history에 다시 저장한다. 채점 요청은 보내지 않는다(이 함수에는 채점 수단을 넘기지 않는다).
   * o: { ctx(planResave의 ctx에서 history·recordId를 뺀 것), history(= db.history 배열 그대로), record, saveDB() → boolean }
   * 반환: { status:'saved'|'already_saved'|'blocked'|'failed', reason?, message? }
   *  - saved/already_saved: saveDB() === true 로 확인됐다(이때만 호출부가 임시 보존을 정리한다).
   *  - failed: saveDB()가 true가 아니다. 이 호출에서 history에 넣은 record는 되돌리고, 보존된 결과는 그대로 둔다.
   *  - blocked: 계정·동기화 조건이 안 맞아 history와 saveDB()를 건드리지 않았다.
   */
  function resavePending(o) {
    var x = o || {};
    if (!x.record || x.record.id == null || !Array.isArray(x.history) || typeof x.saveDB !== "function") {
      return { status: "blocked", reason: "history_unavailable", message: RESAVE_MESSAGES.history_unavailable };
    }
    var ctx = {};
    Object.keys(x.ctx || {}).forEach(function (k) { ctx[k] = x.ctx[k]; });
    ctx.history = x.history;
    ctx.recordId = x.record.id;
    var plan = planResave(ctx);
    if (plan.action === "blocked") return { status: "blocked", reason: plan.reason, message: plan.message };
    var pushed = plan.action === "save";
    if (pushed) x.history.push(x.record);
    var ok = false;
    try { ok = x.saveDB() === true; } catch (e) { ok = false; }
    if (!ok) {
      if (pushed) {
        var i = x.history.lastIndexOf(x.record);
        if (i >= 0) x.history.splice(i, 1);
      }
      return { status: "failed" };
    }
    return { status: pushed ? "saved" : "already_saved" };
  }

  /**
   * 세션 문자열을 두 저장 계층에 쓴다. 1차 localStorage, 실패하면 2차 IndexedDB(sessions 저장소, 예약 키).
   * io: { localStorage, store } (store = CPLAStudyStore). 테스트는 실패하는 io를 넣어 계층별 실패를 만든다.
   * verify가 참이면(채점 결과가 든 쓰기) 쓴 값을 다시 읽어 확인한다. setItem이 던지지 않아도 실패할 수 있다.
   * 반환: Promise<{ ok:true, layer:'localStorage'|'indexedDB', errors? } | { ok:false, errors:[ls, idb] }>
   */
  function writeSessionLayers(io, uid, raw, savedAt, verify) {
    var env = io || {};
    var lsError = null;
    try {
      env.localStorage.setItem(draftKey(uid), raw);
      if (verify && env.localStorage.getItem(draftKey(uid)) !== raw) throw new Error("localStorage 쓰기 확인 실패(읽은 값이 다름)");
    } catch (e) { lsError = e; }
    if (!lsError) return Promise.resolve({ ok: true, layer: "localStorage" });
    var store = env.store;
    if (!store) return Promise.resolve({ ok: false, errors: [lsError, new Error("IndexedDB 모듈을 불러오지 못했습니다.")] });
    var key = uidOrNull(uid) || "local";
    return Promise.resolve()
      .then(function () { return store.saveSession(key, { materialId: IDB_KEY, raw: raw, savedAt: savedAt, uid: uid }); })
      .then(function () {
        if (!verify) return null;
        return Promise.resolve(store.getSession(key, IDB_KEY)).then(function (back) {
          if (!back || back.raw !== raw) throw new Error("IndexedDB 쓰기 확인 실패(읽은 값이 다름)");
        });
      })
      .then(function () { return { ok: true, layer: "indexedDB", errors: [lsError] }; })
      .catch(function (idbError) { return { ok: false, errors: [lsError, idbError] }; });
  }

  /**
   * "이 기기에 저장됨"과 "클라우드 동기화" 표시 문구. 둘은 따로 판단한다.
   * in: { deviceSaved: saveDB() === true, loggedIn, cloudState: 'pending'|'synced'|'failed'|'too_large'|'conflict'|그 외 }
   * 기기 저장 성공 = saveDB() === true, 클라우드 성공 = synced 이벤트(cpla-cloud-status)뿐이다.
   */
  function describeSaveStatus(s) {
    var o = s || {};
    var device = o.deviceSaved === true
      ? { ok: true, text: "이 기기에 저장됨" }
      : { ok: false, text: "이 기기에 저장되지 않음" };
    var cloud;
    if (!o.loggedIn) cloud = { state: "off", text: "클라우드 동기화 안 함(로그인하지 않음)" };
    else if (o.deviceSaved !== true) cloud = { state: "pending", text: "클라우드 동기화 대기(기기 저장 후 진행)" };
    else if (o.cloudState === "synced") cloud = { state: "synced", text: "클라우드 동기화 완료" };
    else if (o.cloudState === "failed") cloud = { state: "failed", text: "클라우드 동기화 실패(기기에는 저장됨)" };
    else if (o.cloudState === "too_large") cloud = { state: "failed", text: "클라우드 동기화 중단: 용량 초과(기기에는 저장됨)" };
    else if (o.cloudState === "conflict") cloud = { state: "conflict", text: "클라우드 동기화 확인 필요(기기에는 저장됨)" };
    else cloud = { state: "pending", text: "클라우드 동기화 대기" };
    return { device: device, cloud: cloud };
  }

  /**
   * 내보내기 파일 본문. 두 저장 계층이 모두 실패했을 때 사용자가 결과를 파일로 보관하는 수단이다(가져오기는 없다).
   * in: { uid, savedAt, record, answers? }. 답안(fullAnswer·answerLines)이 record에 없으면 answers로 채운다.
   */
  function buildExportPayload(o) {
    var x = o || {};
    if (!x.record || typeof x.record !== "object" || x.record.id == null) throw new Error("buildExportPayload: record가 올바르지 않습니다.");
    var record = JSON.parse(JSON.stringify(x.record));
    if (typeof record.fullAnswer !== "string") record.fullAnswer = "";
    if (!record.answerLines || typeof record.answerLines !== "object") {
      record.answerLines = {};
      var a = x.answers && typeof x.answers === "object" ? x.answers : {};
      Object.keys(a).forEach(function (k) {
        if (typeof a[k] === "string") record.answerLines[k] = a[k];
      });
    }
    return { kind: EXPORT_KIND, v: 1, uid: uidOrNull(x.uid), savedAt: Number(x.savedAt) || Date.now(), record: record };
  }

  function exportFileName(payload) {
    var id = payload && payload.record ? String(payload.record.id).replace(/[^0-9A-Za-z_-]/g, "") : "";
    return "cpla-pending-result-" + (id || "unknown") + ".json";
  }

  /**
   * 빨간펜 첨삭 실행 여부(작업 5.12, 요구 30.2~30.5, Property 25). 문제 문자열 전체 길이(String.length)가 한도 이하일 때만 실행한다.
   * 실제 요청 차단은 js/redpen.js(승인 예외 limitNotice)가 같은 한도로 한다. 이 함수는 응시 시작 때 사유를 미리 알리는 데 쓴다.
   * 사용자 동의로 실행하는 경로는 없다.
   */
  function annotateDecision(questionText, limit) {
    var c = root.CPLAStudyCore;
    var max = Number(limit) > 0 ? Number(limit) : (c && c.LIMITS && c.LIMITS.server && c.LIMITS.server.redpenClient && c.LIMITS.server.redpenClient.questionChars) || 6000;
    var len = String(questionText == null ? "" : questionText).length;
    if (len <= max) return { run: true, reason: "", length: len, limit: max };
    return {
      run: false,
      length: len,
      limit: max,
      reason: "문제(공통 지문과 본문을 합친 길이)가 " + len.toLocaleString() + "자로 빨간펜 첨삭 한도(" + max.toLocaleString() + "자)를 넘어 이 응시에는 첨삭을 제공하지 않습니다. 채점에는 전체 문제를 사용하며 응시와 채점은 정상 진행됩니다.",
    };
  }

  var api = {
    VERSION: "1.1.0",
    EXPORT_KIND: EXPORT_KIND,
    annotateDecision: annotateDecision,
    makePendingResult: makePendingResult,
    normalizePendingResult: normalizePendingResult,
    planRecoveryScreen: planRecoveryScreen,
    planResave: planResave,
    resavePending: resavePending,
    writeSessionLayers: writeSessionLayers,
    describeSaveStatus: describeSaveStatus,
    buildExportPayload: buildExportPayload,
    exportFileName: exportFileName,
    SCHEMA_VERSION: SCHEMA_VERSION,
    KIND: KIND,
    KEY_PREFIX: KEY_PREFIX,
    IDB_KEY: IDB_KEY,
    draftKey: draftKey,
    materialHash: materialHash,
    createSession: createSession,
    secondsLeft: secondsLeft,
    serializeSession: serializeSession,
    restoreSession: restoreSession,
    restoreBest: restoreBest,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLAExamSession = api;
})(typeof window !== "undefined" ? window : globalThis);
