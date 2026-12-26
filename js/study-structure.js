/**
 * CPLA 트레이너 — 회차·문항·물음 계층 구조 (Phase 2.1 4단계, 작업 4.1·4.3·4.6)
 *
 * 순수 함수 모듈이다. DOM·IndexedDB·Firestore를 모르고, 입력 객체를 바꾸지 않는다.
 *  - 구조는 결정론 규칙이 제안하고 사용자가 확인한다(설계 D2). AI를 부르지 않는다.
 *  - 텍스트는 원래 필드에만 둔다. 구조는 범위 참조(RangeRef)만 저장한다(설계 원칙 2, Property 30).
 *  - 범위는 공백을 무시한 시작 인용과 구간 해시로 다시 찾는다(설계 D1, CPLAPdfExtract.buildNormIndex와 같은 공백 규칙).
 *
 * RangeRef = { s, e, startQuote, endQuote, hash }  // hash = 공백을 뺀 구간의 FNV-1a 8자 + "." + 그 길이
 */
(function (root) {
  "use strict";

  var VERSION = "4.0.0";
  var QUOTE = 16; // 인용 길이(공백 제외 글자 수). 구조 문서 크기를 작게 두고 원문 사본을 만들지 않는다.
  var MAX_HITS = 50;

  function px() {
    return root.CPLAPdfExtract || null;
  }

  function rv() {
    return root.CPLARubricVerify || null;
  }

  function str(v) {
    return String(v == null ? "" : v);
  }

  function isInt(n) {
    return typeof n === "number" && isFinite(n) && Math.floor(n) === n;
  }

  /** 공백을 뺀 문자열의 해시. 해시 함수가 없으면 null(그 범위는 검증할 수 없다) */
  function normHash(norm) {
    var R = rv();
    return R && R.textHash ? R.textHash(norm) + "." + norm.length : null;
  }

  function normOf(text) {
    return str(text).replace(/\s/g, "");
  }

  // ---------------------------------------------------------------- 범위 참조 (작업 4.3, 요구 25)

  /** [s, e) 구간의 범위 참조. 공백뿐인 구간이나 잘못된 위치면 null */
  function makeRangeRef(text, s, e) {
    var t = str(text);
    if (!isInt(s) || !isInt(e) || s < 0 || e > t.length || s >= e) return null;
    var norm = normOf(t.slice(s, e));
    var hash = normHash(norm);
    if (!norm || !hash) return null;
    return { s: s, e: e, startQuote: norm.slice(0, QUOTE), endQuote: norm.slice(-QUOTE), hash: hash };
  }

  /** 범위가 가리키는 원문 부분 문자열(검증하지 않는다) */
  function sliceRef(text, ref) {
    return ref ? str(text).slice(ref.s, ref.e) : "";
  }

  /**
   * 범위를 다시 찾는다(요구 25.2~25.4).
   *  - ok: 같은 위치의 구간 해시가 같다
   *  - moved: 시작 인용 위치 중 해시가 같은 구간이 정확히 하나 있다(새 위치를 돌려준다)
   *  - needs_review: 그 밖(내용이 바뀜, 찾지 못함, 둘 이상)
   */
  function resolveRangeRef(text, ref) {
    var t = str(text);
    if (!ref || typeof ref.hash !== "string" || !ref.startQuote) return { status: "needs_review", reason: "invalid_ref" };
    if (isInt(ref.s) && isInt(ref.e) && ref.s >= 0 && ref.e <= t.length && ref.s < ref.e && normHash(normOf(t.slice(ref.s, ref.e))) === ref.hash)
      return { status: "ok", s: ref.s, e: ref.e };
    var P = px();
    var len = Number(String(ref.hash).split(".")[1]);
    if (!P || !P.buildNormIndex || !isInt(len) || len <= 0) return { status: "needs_review", reason: "cannot_search" };
    var idx = P.buildNormIndex(t);
    var hits = [];
    var at = idx.norm.indexOf(ref.startQuote);
    var guard = 0;
    while (at >= 0 && guard++ < MAX_HITS) {
      var cand = idx.norm.substr(at, len);
      if (cand.length === len && cand.slice(-ref.endQuote.length) === ref.endQuote && normHash(cand) === ref.hash) hits.push(at);
      at = idx.norm.indexOf(ref.startQuote, at + 1);
    }
    if (hits.length !== 1) return { status: "needs_review", reason: hits.length ? "ambiguous" : "not_found" };
    return { status: "moved", s: idx.map[hits[0]], e: idx.map[hits[0] + len - 1] + 1 };
  }

  /**
   * 편집의 위치 이동값으로 범위를 옮긴다(요구 25.7, Property 21). 입력은 바꾸지 않는다.
   * edit = { from, by, removed? }: 원래 [from, from+removed) 구간이 removed+by 글자로 바뀌었다(삽입이면 removed=0).
   * rubric-verify.js insertScoreLine의 shift({from, by})를 그대로 받는다.
   * @returns {{status:'ok'|'moved'|'needs_review', ref}[]}
   */
  function shiftRanges(refs, edit) {
    var from = Number(edit && edit.from);
    var by = Number(edit && edit.by) || 0;
    var removed = Math.max(0, Number(edit && edit.removed) || 0);
    return (refs || []).map(function (ref) {
      if (!ref) return { status: "needs_review", ref: ref };
      if (ref.e <= from) return { status: "ok", ref: Object.assign({}, ref) };
      if (ref.s >= from + removed) return { status: by ? "moved" : "ok", ref: Object.assign({}, ref, { s: ref.s + by, e: ref.e + by }) };
      return { status: "needs_review", ref: Object.assign({}, ref) }; // 편집이 범위 안쪽을 바꿨다
    });
  }

  // ---------------------------------------------------------------- 구조 제안 (작업 4.1, 요구 10)

  var EXPLICIT_RE = /^[(\[【〔<［]?\s*(물음|설문)\s*(\d{1,2})(?!\d)\s*[)\]】〕>］]?/;
  var KOR = "가나다라마바사아자차카타파하";
  var NUMERIC_STYLES = [
    { key: "paren", re: /^\((\d{1,2})\)/, num: function (m) { return Number(m[1]); } },
    { key: "close", re: /^(\d{1,2})\)/, num: function (m) { return Number(m[1]); } },
    { key: "dot", re: /^(\d{1,2})\.(?!\d)/, num: function (m) { return Number(m[1]); } },
    { key: "circle", re: /^([\u2460-\u2473])/, num: function (m) { return m[1].charCodeAt(0) - 0x2460 + 1; } },
    { key: "kor", re: new RegExp("^([" + KOR + "])\\.(?!\\d)"), num: function (m) { return KOR.indexOf(m[1]) + 1; } },
  ];
  var SCORE_RE = /\(\s*(\d+(?:\.\d+)?)\s*점\s*\)/g;
  var ASK_RE = /(?:시오|하라|는가|인가|은가|한가|\?|？)[\s.)」』]*$/m;

  /** 줄마다 { at: 내용 시작 위치, body: 앞 공백을 뺀 줄 } */
  function linesOf(text) {
    var out = [];
    var re = /[^\n]*(\n|$)/g;
    var m;
    while ((m = re.exec(text)) && m[0] !== "") {
      var line = m[0].replace(/\n$/, "");
      var lead = /^\s*/.exec(line)[0].length;
      out.push({ at: m.index + lead, body: line.slice(lead) });
      if (re.lastIndex >= text.length) break;
    }
    return out;
  }

  function trimEnd(text, s, e) {
    while (e > s && /\s/.test(text.charAt(e - 1))) e--;
    return e;
  }

  function consecutive(nums) {
    for (var i = 0; i < nums.length; i++) if (nums[i] !== i + 1) return false;
    return true;
  }

  function blockScore(block) {
    var all = block.match(SCORE_RE) || [];
    if (all.length !== 1) return undefined;
    return Number(/(\d+(?:\.\d+)?)/.exec(all[0])[1]);
  }

  /** 표지 목록으로 물음 후보와 앞 지문(사례) 범위를 만든다 */
  function partsFrom(text, markers) {
    var parts = markers.map(function (mk, i) {
      var end = trimEnd(text, mk.at, i + 1 < markers.length ? markers[i + 1].at : text.length);
      var stem = makeRangeRef(text, mk.at, end);
      var part = { partId: "p" + (i + 1), label: text.slice(mk.at, mk.at + mk.len), stem: stem, dependsOn: null, independent: null };
      var score = blockScore(text.slice(mk.at, end));
      if (score !== undefined) part.maxScore = score;
      return part;
    });
    var pEnd = trimEnd(text, 0, markers[0].at);
    var pStart = /^\s*/.exec(text)[0].length;
    return { parts: parts, passage: pStart < pEnd ? makeRangeRef(text, pStart, pEnd) : null };
  }

  /**
   * 문항 텍스트만으로 물음 후보를 제안한다(요구 10.2·10.3·10.6~10.8, Property 3). 모범답안·배점표는 입력이 아니다.
   *  - 명시적 표지(물음 N, 설문 N, (물음 N), 【물음 N】, [설문 N])가 줄 맨 앞에 있으면 후보
   *  - 숫자 표지(1), (1), 1., ①, 가.)는 줄 맨 앞, 사례 본문 이후, 블록마다 "(N점)" 또는 질문 어미, 1부터 연속, 2개 이상을 모두 만족할 때만 후보
   *  - 판단이 어려우면 후보 없이 needsReview(요구 10.4). 후보도 사용자가 확인하기 전에는 응시 단위가 아니다(요구 10.9)
   * @returns {{passage: RangeRef|null, parts: object[], needsReview: boolean, reasons: {code,message}[], marker: string|null}}
   */
  function proposeStructure(questionText) {
    var text = str(questionText);
    var lines = linesOf(text);
    var reasons = [];
    var explicit = [];
    lines.forEach(function (ln) {
      var m = EXPLICIT_RE.exec(ln.body);
      if (m) explicit.push({ at: ln.at, len: m[0].replace(/\s+$/, "").length, no: Number(m[2]) });
    });
    if (explicit.length) {
      var nums = explicit.map(function (x) { return x.no; });
      if (!consecutive(nums)) reasons.push({ code: "marker_not_consecutive", message: "물음 번호가 1부터 이어지지 않습니다(" + nums.join(", ") + "). 경계를 확인해 주세요." });
      if (explicit.length < 2) reasons.push({ code: "single_marker", message: "물음 표지가 하나뿐입니다. 하나의 문제인지 확인해 주세요." });
      var ex = partsFrom(text, explicit);
      return { passage: ex.passage, parts: ex.parts, needsReview: reasons.length > 0, reasons: reasons, marker: "explicit" };
    }

    var best = null;
    var partial = [];
    NUMERIC_STYLES.forEach(function (style) {
      var marks = [];
      lines.forEach(function (ln) {
        var m = style.re.exec(ln.body);
        if (m) marks.push({ at: ln.at, len: m[0].length, no: style.num(m) });
      });
      if (marks.length < 2) return;
      var why = null;
      if (!text.slice(0, marks[0].at).trim()) why = "사례 본문 앞에서 시작합니다";
      else if (!consecutive(marks.map(function (x) { return x.no; }))) why = "번호가 1부터 이어지지 않습니다";
      else
        marks.some(function (mk, i) {
          var block = text.slice(mk.at, i + 1 < marks.length ? marks[i + 1].at : text.length);
          if (!(block.match(SCORE_RE) || []).length && !ASK_RE.test(block)) {
            why = "배점 표기나 질문 어미가 없는 블록이 있습니다";
            return true;
          }
          return false;
        });
      if (why) partial.push(text.slice(marks[0].at, marks[0].at + marks[0].len) + " 형식: " + why);
      else if (!best || marks[0].at < best.marks[0].at) best = { style: style.key, marks: marks };
    });
    if (best) {
      var nu = partsFrom(text, best.marks);
      return { passage: nu.passage, parts: nu.parts, needsReview: false, reasons: [], marker: best.style };
    }
    if (partial.length)
      reasons.push({ code: "numeric_marker_unclear", message: "줄 앞 번호가 있지만 물음 조건을 모두 만족하지 않아 후보로 만들지 않았습니다(" + partial.join("; ") + "). 물음이 있으면 직접 지정해 주세요." });
    return { passage: null, parts: [], needsReview: reasons.length > 0, reasons: reasons, marker: null };
  }

  // ---------------------------------------------------------------- 확인된 구조의 재검증 (작업 4.12)

  function clone(v) {
    return v == null ? v : JSON.parse(JSON.stringify(v));
  }

  /**
   * 문제 텍스트가 바뀐 뒤 구조의 모든 범위를 다시 찾는다(요구 25.2~25.4, 9.5). 입력은 바꾸지 않는다.
   * moved는 새 위치로 갱신하고, 하나라도 복원하지 못하면 status를 needs_review로 잠근다(사용자가 다시 지정해야 응시 단위로 쓴다).
   * 확인 필요 상태는 자동으로 확인됨이 되지 않는다.
   */
  function revalidateStructure(structure, text) {
    if (!structure || typeof structure !== "object") return structure;
    var out = clone(structure);
    var lost = [];
    function fix(ref, where) {
      if (!ref) return ref;
      var r = resolveRangeRef(text, ref);
      if (r.status === "needs_review") {
        lost.push(where);
        return ref;
      }
      return r.status === "moved" ? Object.assign({}, ref, { s: r.s, e: r.e }) : ref;
    }
    out.passage = fix(out.passage, "passage");
    out.parts = (out.parts || []).map(function (p) {
      return Object.assign({}, p, { stem: fix(p.stem, p.partId), extraFacts: fix(p.extraFacts, p.partId + ":facts") });
    });
    out.parts.forEach(function (p) {
      if (p.extraFacts === undefined) delete p.extraFacts;
    });
    if (out.passage === undefined) delete out.passage;
    if (lost.length) {
      out.status = "needs_review";
      out.lost = lost;
    } else if (out.lost && out.status !== "needs_review") delete out.lost;
    return out;
  }

  /** 응시 단위로 쓸 수 있는 확인된 구조인가(요구 10.9) */
  function isConfirmed(structure) {
    return !!structure && structure.v === 1 && structure.status === "confirmed";
  }

  // ---------------------------------------------------------------- 모의고사 트리 (작업 4.6)

  function roundKeyOf(q) {
    return str(q.sourceMaterialId) + "~" + str(q.sourceRoundId);
  }

  /**
   * 앱 DB로 회차 > 문항 > 물음 트리를 만든다(요구 9.1·9.4·12.1·12.4~12.6, Property 27). 입력은 바꾸지 않는다.
   *  - 학습자료실 문항은 회차 아래에 둔다. 최상위는 회차뿐이다.
   *  - 물음 노드는 확인된 구조(isConfirmed)의 물음만 만든다. 그 밖의 문항은 문항 전체 응시(독립 문제)다.
   *  - 배점은 레코드 값을 그대로 쓰고 없으면 null이다. 주제 필드는 레코드에 없으므로 만들지 않는다.
   *  - 직접 등록 문제(sourceMaterialId 없음)는 legacy에 기존 방식 그대로 둔다.
   */
  function buildExamTree(db) {
    var d = db || {};
    var rounds = Array.isArray(d.studyRounds) ? d.studyRounds : [];
    var byKey = {};
    var order = [];
    var legacy = [];
    (Array.isArray(d.questions) ? d.questions : []).forEach(function (q) {
      if (!q) return;
      if (!q.sourceMaterialId) {
        legacy.push({ id: "q:" + str(q.id), kind: "question", questionId: q.id, subject: q.subject || null, legacy: true, children: [] });
        return;
      }
      var k = roundKeyOf(q);
      if (!byKey[k]) {
        var rec = rounds.filter(function (r) {
          return r && r.roundId === q.sourceRoundId && (!r.materialId || r.materialId === q.sourceMaterialId);
        })[0] || null;
        byKey[k] = {
          id: "round:" + k, kind: "round", materialId: q.sourceMaterialId, roundId: q.sourceRoundId,
          roundNo: rec && rec.roundNo != null ? rec.roundNo : null,
          label: (rec && rec.title) || q.roundLabel || null,
          materialTitle: q.materialTitle || null, subject: q.subject || null, children: [],
        };
        order.push(k);
      }
      var s = q.structure;
      var parts = isConfirmed(s) && !s.single ? s.parts || [] : [];
      byKey[k].children.push({
        id: "q:" + str(q.id), kind: "question", questionId: q.id, questionNo: q.sourceQuestionNo == null ? null : q.sourceQuestionNo,
        maxScore: typeof q.originalMaxScore === "number" ? q.originalMaxScore : null,
        maxScoreConfirmed: q.originalMaxScoreConfirmed === true,
        structureStatus: s ? s.status || null : null,
        children: parts.map(function (p) {
          return {
            id: "p:" + str(q.id) + ":" + str(p.partId), kind: "part", questionId: q.id, partId: p.partId, label: p.label == null ? null : p.label,
            maxScore: typeof p.maxScore === "number" ? p.maxScore : null, dependsOn: p.dependsOn || null,
          };
        }),
      });
    });
    var out = order.map(function (k) {
      var node = byKey[k];
      node.children.sort(function (a, b) { return (Number(a.questionNo) || 0) - (Number(b.questionNo) || 0); });
      node.questionCount = node.children.length;
      return node;
    });
    return { rounds: out, legacy: legacy };
  }

  // ---------------------------------------------------------------- 범위 해석 (작업 5.3, 요구 11.5·11.6·15.1·15.2·25.5·25.6)

  /**
   * 다른 문항 안의 지문 참조(structure.roundPassageRef = { questionNo, ref }, 요구 11.6)를 같은 회차의 원래 문항에서 다시 찾는다.
   * 텍스트 사본은 없다. 원래 문항이 정확히 하나이고 범위를 다시 찾을 때만 ok다. 그 밖에는 needs_review(임의로 연결하지 않는다).
   * @returns {{status:'none'|'ok'|'needs_review', text?:string, questionNo?:number, sourceQuestionId?:*, reason?:string}}
   */
  function resolveRoundPassage(question, questions) {
    var link = question && question.structure && question.structure.roundPassageRef;
    if (!link) return { status: "none" };
    var no = Number(link.questionNo);
    if (!question.sourceMaterialId || !isInt(no) || no <= 0 || Number(question.sourceQuestionNo) === no) return { status: "needs_review", reason: "invalid_link", questionNo: no };
    var src = (Array.isArray(questions) ? questions : []).filter(function (x) {
      return x && x !== question && String(x.id) !== String(question.id) && str(x.sourceMaterialId) === str(question.sourceMaterialId) &&
        str(x.sourceRoundId) === str(question.sourceRoundId) && Number(x.sourceQuestionNo) === no;
    });
    if (src.length !== 1) return { status: "needs_review", reason: src.length ? "ambiguous_source" : "source_missing", questionNo: no };
    var r = resolveRangeRef(src[0].question, link.ref);
    if (r.status === "needs_review") return { status: "needs_review", reason: r.reason || "range_lost", questionNo: no };
    return { status: "ok", text: str(src[0].question).slice(r.s, r.e), questionNo: no, sourceQuestionId: src[0].id };
  }

  /** 겹치거나 맞닿은 구간을 합치고 원문 순서로 정렬한다 */
  function mergeRanges(list) {
    var sorted = list.slice().sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    var out = [];
    sorted.forEach(function (r) {
      var last = out[out.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else out.push([r[0], r[1]]);
    });
    return out;
  }

  var PART_SEPARATOR = "\n\n";

  /**
   * 응시 범위(scope = { questionId, partId? })가 쓰는 범위를 모두 검증하고 원문 조각을 돌려준다(Property 4·5·7). 입력은 바꾸지 않는다.
   *  - 문항 전체: 문제 본문 그대로다. 구조가 없거나 확인 필요여도 기존처럼 문항 전체를 쓴다(요구 9.4, Property 2).
   *  - 물음: 확인된 구조의 물음만 된다. 앞 지문(passage)·추가 사실관계·물음 본문을 원문 순서로 모은다.
   *    범위를 하나라도 다시 찾지 못하면 막고, 문항 전체 텍스트로 대신 채우지 않는다(요구 25.5·25.6).
   *  - 교차 문항 지문(roundPassageRef)은 두 경우 모두 검증한다. 찾지 못하면 막는다.
   *  - 물음별 모범답안 범위(parts[].modelAnswer)는 문항의 모범답안(q.rubric)에서 다시 찾는다. 없으면 unscoped(쓰는 쪽이 뺀다).
   *  - 배점: 문항은 레코드 값과 사용자 확인 여부, 물음은 표지에서 읽은 값(확인 절차가 없어 항상 미확인)이다.
   * @returns {{items: object[], blocked: boolean, blockReason: string|null, message: string, warnings: {code,message}[]}}
   */
  function resolveScope(db, scope) {
    var d = db || {};
    var sc = scope || {};
    var qs = Array.isArray(d.questions) ? d.questions : [];
    var out = { items: [], blocked: false, blockReason: null, message: "", warnings: [] };
    function block(code, message) {
      out.blocked = true;
      out.blockReason = code;
      out.message = message;
      out.items = [];
      return out;
    }
    var q = qs.filter(function (x) { return x && sc.questionId != null && String(x.id) === String(sc.questionId); })[0];
    if (!q) return block("question_missing", "응시할 문항을 찾지 못했습니다.");
    var rp = resolveRoundPassage(q, qs);
    if (rp.status === "needs_review")
      return block("round_passage_unresolved", "제" + (rp.questionNo || "?") + "문에서 참조하도록 지정한 지문을 찾지 못했습니다. 다른 지문을 임의로 연결하지 않고 응시를 막았습니다. 학습자료실의 문항 구조에서 참조 지문을 다시 지정하거나 해제해 주세요.");
    var item = {
      kind: sc.partId ? "part" : "question",
      questionId: q.id,
      questionNo: q.sourceQuestionNo == null ? null : q.sourceQuestionNo,
      partId: null,
      label: null,
      baseText: str(q.question),
      roundPassage: rp.status === "ok" ? rp.text : "",
      roundPassageFrom: rp.status === "ok" ? rp.questionNo : null,
      modelAnswer: { status: "whole", text: str(q.rubric || q.modelAnswer) },
      maxScore: typeof q.originalMaxScore === "number" ? q.originalMaxScore : null,
      maxScoreConfirmed: q.originalMaxScoreConfirmed === true && typeof q.originalMaxScore === "number",
      dependsOn: null,
    };
    if (!sc.partId) {
      out.items.push(item);
      return out;
    }
    var st = q.structure;
    if (!isConfirmed(st) || st.single) return block("part_not_confirmed", "이 문항은 확인된 물음 구조가 없어 물음 단위로 응시할 수 없습니다. 문항 전체로 응시하거나 학습자료실에서 구조를 확인해 주세요.");
    var fresh = revalidateStructure(st, q.question);
    if (!isConfirmed(fresh)) return block("structure_needs_review", "문제가 바뀌어 물음 범위를 다시 찾지 못했습니다. 문항 전체 자료로 대신 채점하지 않습니다. 학습자료실에서 물음 경계를 다시 지정해 주세요.");
    var part = (fresh.parts || []).filter(function (p) { return p && p.partId === sc.partId; })[0];
    if (!part || !part.stem) return block("part_missing", "선택한 물음을 이 문항의 구조에서 찾지 못했습니다.");
    var text = str(q.question);
    var ranges = mergeRanges([fresh.passage, part.extraFacts, part.stem].filter(Boolean).map(function (r) { return [r.s, r.e]; }));
    item.partId = part.partId;
    item.label = part.label == null ? null : part.label;
    item.baseText = ranges.map(function (r) { return text.slice(r[0], r[1]); }).join(PART_SEPARATOR);
    item.maxScore = typeof part.maxScore === "number" ? part.maxScore : null;
    item.maxScoreConfirmed = false;
    if (part.modelAnswer) {
      var ma = resolveRangeRef(str(q.rubric || q.modelAnswer), part.modelAnswer);
      item.modelAnswer = ma.status === "needs_review" ? { status: "needs_review", text: "" } : { status: "ok", text: str(q.rubric || q.modelAnswer).slice(ma.s, ma.e) };
    } else item.modelAnswer = { status: "unscoped", text: "" };
    if (part.dependsOn) {
      var pre = (fresh.parts || []).filter(function (p) { return p.partId === part.dependsOn; })[0];
      item.dependsOn = part.dependsOn;
      out.warnings.push({ code: "depends_on", message: "이 물음은 선행 물음(" + ((pre && pre.label) || part.dependsOn) + ")의 결론을 전제로 합니다. 혼자 풀기 어려울 수 있으니 문항 전체 응시를 권합니다(요구 15.4)." });
    }
    out.items.push(item);
    return out;
  }

  var api = {
    VERSION: VERSION,
    QUOTE: QUOTE,
    PART_SEPARATOR: PART_SEPARATOR,
    makeRangeRef: makeRangeRef,
    sliceRef: sliceRef,
    resolveRangeRef: resolveRangeRef,
    shiftRanges: shiftRanges,
    mergeRanges: mergeRanges,
    proposeStructure: proposeStructure,
    revalidateStructure: revalidateStructure,
    isConfirmed: isConfirmed,
    buildExamTree: buildExamTree,
    resolveRoundPassage: resolveRoundPassage,
    resolveScope: resolveScope,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLAStudyStructure = api;
})(typeof window !== "undefined" ? window : globalThis);
