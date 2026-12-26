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
    return withItemExtras({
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
    }, it);
  }

  /** 6단계 선택 필드(문항 이름·응시 스냅샷 메타)는 있을 때만 둔다. 기존 세션의 모양은 그대로다. */
  function withItemExtras(out, it) {
    if (typeof it.label === "string" && it.label) out.label = it.label;
    if (it.attempt && typeof it.attempt === "object") out.attempt = JSON.parse(JSON.stringify(it.attempt));
    return out;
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
    var mode = modeOf(o);
    var out = {
      kind: KIND,
      v: SCHEMA_VERSION,
      sessionId: str(o.sessionId) || "ses_" + startedAt.toString(36) + Math.random().toString(36).slice(2, 8),
      uid: uidOrNull(o.uid),
      startedAt: startedAt,
      savedAt: startedAt,
      scopeKey: scopeKeyOf(items),
      // 시간 제한 없는 연습은 종료 시각이 없고 경과 시간만 센다(요구 26.11).
      timer: mode === "untimed"
        ? { totalSeconds: 0, deadlineAt: null, remainingSeconds: 0, elapsedSec: 0, runningSince: startedAt }
        : { totalSeconds: total, deadlineAt: startedAt + total * 1000, remainingSeconds: total },
      items: items,
      activeIndex: 0,
      // 채점은 성공했으나 기록 저장을 확인하지 못한 결과(N1, 2.22). makePendingResult()로 채운다.
      pendingResult: null,
      mode: mode,
    };
    return withSessionExtras(out, o);
  }

  // ---- 6단계: 응시 방식·시험시간·답안 분량 (작업 6.6, 요구 26, Property 22·23) ----

  // 답안지 1장 = 22줄 × 40자. 채점 답안 한도 16,000자(줄바꿈 포함)를 채울 수 있는 장 수다. 권장 분량을 넘어 써도 된다(요구 26.5·26.6).
  var SHEET_MAX_PAGES = 18;
  var SESSION_KINDS = { regular: 1, question: 1, part: 1 };

  /** 'regular'(정규 응시: 종료 예정 시각, 일시정지 없음) | 'practice'(연습: 일시정지) | 'untimed'(시간 제한 없음). 값이 없는 기존 세션은 regular다. */
  function modeOf(s) {
    var m = s && s.mode;
    return m === "practice" || m === "untimed" ? m : "regular";
  }

  /** 응시 종류(kind)·묶음 id는 있을 때만 둔다(직접 입력 문제는 없음). */
  function withSessionExtras(out, src) {
    if (SESSION_KINDS[src.attemptKind]) out.attemptKind = src.attemptKind;
    if (typeof src.groupId === "string" && src.groupId) out.groupId = src.groupId;
    return out;
  }

  /** 권장 답안 분량(쪽): 확인된 배점만 받는다. 50점당 8쪽, 최소 1쪽. 배점을 모르면 null. 시험시간과 무관하다(요구 26.3). */
  function recommendedPages(points) {
    var p = Number(points);
    if (points == null || points === "" || !isFinite(p) || p <= 0) return null;
    return Math.max(1, Math.ceil((p * 8) / 50));
  }

  /** 기본 시험시간(분): 원본 시험시간 → 확인된 배점 × 1분 → 없음(null, 사용자가 입력). 미확인 배점은 받지 않는다(요구 26.1·26.2·29.3). */
  function defaultMinutes(o) {
    var x = o || {};
    var d = Number(x.durationMin);
    if (x.durationMin != null && isFinite(d) && d > 0) return Math.round(d);
    var p = Number(x.confirmedPoints);
    if (x.confirmedPoints != null && isFinite(p) && p > 0) return Math.ceil(p);
    return null;
  }

  /** 남은 초. 정규 응시는 종료 예정 시각으로만 정한다. 연습이 일시정지 중이면 멈춘 값이다. 시간 제한 없음은 null. */
  function remainingSeconds(session, now) {
    if (!session || !session.timer) return 0;
    var mode = modeOf(session);
    if (mode === "untimed") return null;
    var t = session.timer;
    if (mode === "practice" && t.paused === true) {
      var total = Math.max(0, Math.floor(Number(t.totalSeconds) || 0));
      return Math.min(total, Math.max(0, Math.floor(Number(t.remainingSeconds) || 0)));
    }
    return secondsLeft(t, now);
  }

  /** 시간 제한 없는 연습의 경과 초(멈춘 동안은 세지 않는다). */
  function elapsedSeconds(session, now) {
    var t = (session && session.timer) || {};
    var base = Math.max(0, Math.floor(Number(t.elapsedSec) || 0));
    if (t.paused === true || t.runningSince == null || !isFinite(Number(t.runningSince))) return base;
    return base + Math.max(0, Math.floor(((Number(now) || Date.now()) - Number(t.runningSince)) / 1000));
  }

  function copyTimer(t) {
    var out = {};
    Object.keys(t || {}).forEach(function (k) { out[k] = t[k]; });
    return out;
  }

  /** 연습 응시를 멈춘 새 timer. 정규 응시는 멈추지 않는다(요구 26.7·26.10). 입력은 바꾸지 않는다. */
  function pauseTimer(session, now) {
    var t = copyTimer(session && session.timer);
    var mode = modeOf(session);
    if (mode === "regular" || t.paused === true) return t;
    var n = Number(now) || Date.now();
    if (mode === "practice") {
      t.remainingSeconds = secondsLeft(session.timer, n);
      t.deadlineAt = null;
    } else {
      t.elapsedSec = elapsedSeconds(session, n);
      t.runningSince = null;
    }
    t.paused = true;
    return t;
  }

  /** 멈춘 연습 응시를 다시 시작한 새 timer. 남은 시간(또는 경과 시간)은 멈춘 값에서 이어진다. */
  function resumeTimer(session, now) {
    var t = copyTimer(session && session.timer);
    var mode = modeOf(session);
    if (mode === "regular" || t.paused !== true) return t;
    var n = Number(now) || Date.now();
    if (mode === "practice") t.deadlineAt = n + Math.max(0, Math.floor(Number(t.remainingSeconds) || 0)) * 1000;
    else t.runningSince = n;
    delete t.paused;
    return t;
  }

  /** 저장용 timer. 정규 응시는 기존과 같은 세 필드이고, 일시정지·경과 시간 필드는 있을 때만 둔다. */
  function timerForSave(session, now) {
    var t = session.timer || {};
    var rem = remainingSeconds(session, now);
    var out = { totalSeconds: t.totalSeconds, deadlineAt: t.deadlineAt, remainingSeconds: rem == null ? 0 : rem };
    if (t.paused === true) out.paused = true;
    if (t.elapsedSec != null) out.elapsedSec = Math.max(0, Math.floor(Number(t.elapsedSec) || 0));
    if (t.runningSince != null && isFinite(Number(t.runningSince))) out.runningSince = Number(t.runningSince);
    return out;
  }

  function timerFromSaved(t) {
    var out = {
      totalSeconds: Math.max(0, Math.floor(Number(t.totalSeconds) || 0)),
      deadlineAt: t.deadlineAt == null ? null : Number(t.deadlineAt),
      remainingSeconds: Math.max(0, Math.floor(Number(t.remainingSeconds) || 0)),
    };
    if (t.paused === true) out.paused = true;
    if (t.elapsedSec != null) out.elapsedSec = Math.max(0, Math.floor(Number(t.elapsedSec) || 0));
    if (t.runningSince != null && isFinite(Number(t.runningSince))) out.runningSince = Number(t.runningSince);
    return out;
  }

  /** 종료 예정 시각 기준 남은 초. 시계가 거꾸로 가도 총 시간을 넘지 않는다. */
  function secondsLeft(timer, now) {
    if (!timer) return 0;
    var total = Math.max(0, Math.floor(Number(timer.totalSeconds) || 0));
    var left = timer.deadlineAt != null && isFinite(Number(timer.deadlineAt))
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
    // 회차 채점 상태도 같다. 틀린 모양으로 저장하면 완료 문항을 다시 채점할 수 있어 저장하지 않고 던진다.
    var grading = session.grading == null ? null : normalizeGroup(session.grading);
    if (session.grading != null && !grading) throw new Error("serializeSession: grading이 올바르지 않습니다.");
    var out = {
      kind: KIND,
      v: SCHEMA_VERSION,
      sessionId: session.sessionId,
      uid: uidOrNull(session.uid),
      startedAt: session.startedAt,
      savedAt: t,
      scopeKey: scopeKeyOf(items),
      timer: timerForSave({ mode: session.mode, timer: timer }, t),
      items: items,
      activeIndex: Math.min(Math.max(0, Math.floor(Number(session.activeIndex) || 0)), items.length - 1),
      pendingResult: pending,
      mode: modeOf(session),
    };
    withSessionExtras(out, session);
    if (grading) out.grading = grading;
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
    // 회차 채점 상태를 읽지 못하면 어느 문항이 끝났는지 몰라 중복 채점할 수 있다. 복원하지 않는다(저장소 원본은 지우지 않는다).
    var grading = body.grading == null ? null : normalizeGroup(body.grading);
    if (body.grading != null && !grading) return { ok: false, reason: "corrupt" };
    var session = {
      kind: KIND,
      v: SCHEMA_VERSION,
      sessionId: str(body.sessionId),
      uid: uidOrNull(body.uid),
      startedAt: Number(body.startedAt) || 0,
      savedAt: Number(body.savedAt) || 0,
      scopeKey: key,
      timer: timerFromSaved(body.timer),
      items: items,
      activeIndex: Math.min(Math.max(0, Math.floor(Number(body.activeIndex) || 0)), items.length - 1),
      pendingResult: pending,
      mode: modeOf(body),
    };
    withSessionExtras(session, body);
    if (grading) session.grading = grading;
    return { ok: true, session: session, notices: notices, remainingSeconds: remainingSeconds(session, c.now) };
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
    if (session && normalizePendingResult(session.pendingResult)) return "pending_result";
    // 6단계: 제출한 회차 응시는 답안 입력이 아니라 채점 상태 화면(이어서 채점·저장 재시도)으로 연다.
    return session && session.grading && normalizeGroup(session.grading) ? "round_grading" : "answer";
  }

  // ---- 6단계: 회차 채점 상태 (작업 6.4, 요구 14.3·14.6~14.11·27.9, Property 13) ----
  // 판단만 한다. 채점 요청·기록 저장·화면은 app.js가 맡는다. 입력 묶음은 바꾸지 않고 새 묶음을 돌려준다.
  // 상태: pending(대기) → grading(요청 중) → done(기록 저장 확인, recordId) | pendingSave(결과는 받았고 저장 대기, record 보존) | failed
  //       pending(답안 없음) → empty(사용자가 미작성 확인). failed는 empty가 되지 않는다. done은 다시 바뀌지 않는다.
  var ITEM_STATES = { pending: 1, grading: 1, done: 1, failed: 1, empty: 1, pendingSave: 1 };

  function createGradingGroup(groupId, items) {
    var seen = {};
    var list = (Array.isArray(items) ? items : []).map(function (it) {
      var id = str(it && it.itemId);
      if (!id || seen[id]) throw new Error("createGradingGroup: itemId가 없거나 겹칩니다.");
      seen[id] = true;
      return { itemId: id, status: "pending", hasAnswer: !!(it && it.hasAnswer === true), recordId: null, record: null, error: "" };
    });
    if (!list.length) throw new Error("createGradingGroup: 문항이 없습니다.");
    return { v: 1, groupId: str(groupId), items: list };
  }

  /** 저장·복원용 모양 검사. 틀리면 null. 완료인데 기록 id가 없거나, 저장 대기인데 결과가 없으면 틀린 것이다(조용히 다른 상태로 바꾸지 않는다). */
  function normalizeGroup(g) {
    if (!g || typeof g !== "object" || g.v !== 1 || !Array.isArray(g.items) || !g.items.length) return null;
    var seen = {};
    var items = [];
    for (var i = 0; i < g.items.length; i++) {
      var it = g.items[i];
      var id = str(it && it.itemId);
      if (!id || seen[id] || !ITEM_STATES[it.status]) return null;
      seen[id] = true;
      var record = it.record && typeof it.record === "object" && it.record.id != null ? it.record : null;
      if (it.status === "done" && it.recordId == null) return null;
      if (it.status === "pendingSave" && !record) return null;
      items.push({
        itemId: id, status: it.status, hasAnswer: it.hasAnswer === true,
        recordId: it.recordId == null ? null : it.recordId,
        record: it.status === "pendingSave" ? record : null,
        error: str(it.error),
      });
    }
    return { v: 1, groupId: str(g.groupId), items: items };
  }

  /**
   * 문항 하나의 상태를 바꾼 새 묶음. 맞지 않는 전이는 무시한다(같은 상태 그대로).
   * outcome.type: start | empty | success{recordId, saved, record?} | saved | existing{recordId} | fail{error}
   */
  function applyGradingResult(group, itemId, outcome) {
    var g = normalizeGroup(group);
    if (!g) throw new Error("applyGradingResult: 묶음이 올바르지 않습니다.");
    var o = outcome || {};
    var it = g.items.filter(function (x) { return x.itemId === String(itemId); })[0];
    if (!it || it.status === "done") return g; // 완료 문항은 다시 채점하거나 기록을 바꾸지 않는다(요구 14.7)
    var s = it.status;
    if (o.type === "start") {
      if ((s === "pending" || s === "failed") && it.hasAnswer) { it.status = "grading"; it.error = ""; }
    } else if (o.type === "empty") {
      if (s === "pending" && !it.hasAnswer) it.status = "empty"; // 실패한 문항은 미작성이 되지 않는다(요구 14.11)
    } else if (o.type === "success") {
      if (s !== "grading" || o.recordId == null) return g;
      if (o.saved !== true && !(o.record && typeof o.record === "object" && o.record.id != null)) throw new Error("applyGradingResult: 저장하지 못한 결과에는 record가 있어야 합니다.");
      it.recordId = o.recordId;
      if (o.saved === true) { it.status = "done"; it.record = null; } else { it.status = "pendingSave"; it.record = o.record; }
    } else if (o.type === "saved") {
      if (s === "pendingSave") { it.status = "done"; it.record = null; }
    } else if (o.type === "existing") {
      if (o.recordId != null && s !== "empty") { it.status = "done"; it.recordId = o.recordId; it.record = null; it.error = ""; }
    } else if (o.type === "fail") {
      if (s === "grading") { it.status = "failed"; it.error = str(o.error); }
    }
    return g;
  }

  /** 다시 연 묶음: 요청 중에 끊긴 문항은 실패로 본다(사용자가 다시 채점한다). */
  function resumeGroup(group) {
    var g = normalizeGroup(group);
    if (!g) return null;
    g.items.forEach(function (it) {
      if (it.status === "grading") { it.status = "failed"; it.error = "채점 도중 중단되었습니다."; }
    });
    return g;
  }

  /**
   * 다음에 할 일. toGrade: 채점 요청을 보낼 문항(답안 있는 대기·실패). unanswered: 미작성 확인이 필요한 문항(요청 없음).
   * toSave: 결과를 다시 저장만 할 문항(요청 없음). done·skipEmpty·grading은 그대로 둔다.
   */
  function nextGradingPlan(group) {
    var g = normalizeGroup(group);
    var out = { toGrade: [], unanswered: [], toSave: [], done: [], skipEmpty: [], failed: [], grading: [] };
    if (!g) return out;
    g.items.forEach(function (it) {
      if (it.status === "done") out.done.push(it.itemId);
      else if (it.status === "empty") out.skipEmpty.push(it.itemId);
      else if (it.status === "pendingSave") out.toSave.push(it.itemId);
      else if (it.status === "grading") out.grading.push(it.itemId);
      else {
        if (it.status === "failed") out.failed.push(it.itemId);
        if (it.hasAnswer) out.toGrade.push(it.itemId);
        else if (it.status === "pending") out.unanswered.push(it.itemId);
      }
    });
    return out;
  }

  /** 묶음 상태: grading(남은 문항 있음) | partial(일부 실패·저장 대기) | done(모두 완료·미작성) */
  function groupStatus(group) {
    var g = normalizeGroup(group);
    if (!g) return "partial";
    var st = g.items.map(function (it) { return it.status; });
    if (st.some(function (s) { return s === "pending" || s === "grading"; })) return "grading";
    if (st.some(function (s) { return s === "failed" || s === "pendingSave"; })) return "partial";
    return "done";
  }

  // ---- 6단계: 종합 참고 점수 (작업 6.9, 요구 14.12·14.13·16.7·29.3, Property 16) ----

  var COMPOSITE_REASONS = {
    no_items: "문항이 없어 종합 참고 점수를 계산하지 않았습니다.",
    failed_item: "채점에 실패한 문항이 있어 종합 참고 점수를 계산하지 않았습니다.",
    incomplete: "아직 채점이 끝나지 않았거나 저장되지 않은 문항이 있어 종합 참고 점수를 계산하지 않았습니다.",
    unconfirmed_max: "원본 배점이 확인되지 않은 문항이 있어 종합 참고 점수를 계산하지 않았습니다(확인하지 않은 배점은 쓰지 않습니다).",
    score_missing: "점수가 확정되지 않은 문항(근거 부족 등)이 있어 종합 참고 점수를 계산하지 않았습니다.",
  };

  /**
   * 종합 참고 점수 = Σ(문항 점수 × 원본 배점) ÷ Σ(원본 배점). 문항 점수는 CPLA 100점 평가 점수 그대로이고(원본 배점으로 환산하지 않는다),
   * 결과도 100점 기준의 가중 평균이다. 미작성 문항만 0점으로 넣는다(요구 14.12).
   * 실패·미완료 문항, 확인하지 않은 배점, 0~100 밖이거나 숫자가 아닌 점수가 하나라도 있으면 계산하지 않는다(value null).
   * items: [{ status, score, maxScore, maxScoreConfirmed }]
   */
  function compositeScore(items) {
    var list = Array.isArray(items) ? items : [];
    function none(reason) { return { value: null, reason: reason, message: COMPOSITE_REASONS[reason] }; }
    if (!list.length) return none("no_items");
    var sumW = 0;
    var sumS = 0;
    var st = list.map(function (it) { return (it || {}).status; });
    if (st.indexOf("failed") >= 0) return none("failed_item");
    if (st.some(function (s) { return s !== "done" && s !== "empty"; })) return none("incomplete");
    for (var k = 0; k < list.length; k++) {
      var x = list[k];
      var w = x.maxScore;
      if (x.maxScoreConfirmed !== true || typeof w !== "number" || !isFinite(w) || w <= 0) return none("unconfirmed_max");
      var sc = 0;
      if (x.status === "done") {
        if (typeof x.score !== "number" || !isFinite(x.score) || x.score < 0 || x.score > 100) return none("score_missing");
        sc = x.score;
      }
      sumW += w;
      sumS += sc * w;
    }
    return { value: sumS / sumW, reason: "", message: "", totalMax: sumW };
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

  // ===== 7단계: 점수 표시 규칙(요구 14.14·29.3) =====
  // AI 채점 점수(CPLA 100점 기준), 사용자가 확인한 원본 배점, 종합 참고 점수를 서로 다른 문구로 보인다.

  function finiteNum(v) {
    return typeof v === "number" && isFinite(v);
  }

  /** AI 채점 점수. 숫자가 아니면(근거 부족 등) 0점이 아니라 미확정이다. */
  function aiScoreText(score) {
    return finiteNum(score) ? String(score) + " / 100" : "미확정";
  }

  /** 원본 배점. 사용자가 확인한 값만 숫자로 보인다. 미확인 판독값은 숫자를 보이지 않아 확정 배점과 섞이지 않게 한다. */
  function maxScoreText(maxScore, confirmed) {
    return confirmed === true && finiteNum(maxScore) && maxScore > 0 ? maxScore + "점" : "미확인";
  }

  /** 종합 참고 점수(100점 기준 가중 평균). 값이 없으면 빈 문자열이고, 사유는 compositeScore의 message를 쓴다. */
  function compositeText(value) {
    return finiteNum(value) ? (Math.round(value * 10) / 10).toFixed(1) + " / 100" : "";
  }

  /**
   * 응시 화면 표시용으로 문제 문자열을 지문과 질문으로 나눈다(요구 15.3). 채점에 보내는 문자열은 바꾸지 않는다.
   * - separator: 공통 지문·참조 지문을 이은 구분 문자열(study-adapter COMMON_SEPARATOR). 앞 조각은 지문, 마지막 조각은 질문이다.
   * - partPieces: 집중 연습이면 { passage, extraFacts } 원문 조각. 질문 조각이 정확히 그 글로 시작할 때만 떼어 낸다.
   * 결과 조각의 text + after를 이으면 원래 문자열과 같다(무손실). 나눌 수 없으면 조각 하나를 돌려준다.
   */
  function splitExamQuestion(text, opts) {
    var o = opts || {};
    var s = String(text == null ? "" : text);
    var sep = typeof o.separator === "string" && o.separator ? o.separator : "";
    var partSep = typeof o.partSeparator === "string" ? o.partSeparator : "\n\n";
    var chunks = sep ? s.split(sep) : [s];
    var out = [];
    for (var i = 0; i < chunks.length - 1; i++) out.push({ kind: "passage", label: "지문", text: chunks[i], after: sep });
    var rest = chunks[chunks.length - 1];
    var pp = o.partPieces || null;
    function take(piece, kind, label) {
      if (!piece || rest.length <= piece.length || rest.indexOf(piece) !== 0) return;
      var tail = rest.slice(piece.length);
      var after = partSep && tail.indexOf(partSep) === 0 ? partSep : "";
      out.push({ kind: kind, label: label, text: piece, after: after });
      rest = tail.slice(after.length);
    }
    if (pp) {
      take(pp.passage, "passage", "공통 지문");
      take(pp.extraFacts, "facts", "추가 사실관계");
    }
    out.push({ kind: "question", label: o.questionLabel || "문제", text: rest, after: "" });
    return out;
  }

  var api = {
    VERSION: "1.2.0",
    EXPORT_KIND: EXPORT_KIND,
    SHEET_MAX_PAGES: SHEET_MAX_PAGES,
    modeOf: modeOf,
    recommendedPages: recommendedPages,
    defaultMinutes: defaultMinutes,
    remainingSeconds: remainingSeconds,
    elapsedSeconds: elapsedSeconds,
    pauseTimer: pauseTimer,
    resumeTimer: resumeTimer,
    createGradingGroup: createGradingGroup,
    normalizeGroup: normalizeGroup,
    applyGradingResult: applyGradingResult,
    resumeGroup: resumeGroup,
    nextGradingPlan: nextGradingPlan,
    groupStatus: groupStatus,
    compositeScore: compositeScore,
    COMPOSITE_REASONS: COMPOSITE_REASONS,
    aiScoreText: aiScoreText,
    maxScoreText: maxScoreText,
    compositeText: compositeText,
    splitExamQuestion: splitExamQuestion,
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
