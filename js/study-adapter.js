/**
 * CPLA 트레이너 — 학습자료실 → 채점 요청 어댑터 (Phase 2)
 *
 * §11.3 / §12.1
 *  - 채점 엔진(api/grade-answer.js)은 그대로 둔다. 바뀌는 것은 **요청 직전에 rubric 문자열을 만드는 일**뿐이다.
 *  - 승인·활성화된 자료만 조합한다. 검토하지 않은 자료를 자동으로 켜지 않는다.
 *  - 28,000자(원문 길이·공백 포함)를 넘으면 **자르지 않고** 초과 상태와 조정 방법을 돌려준다.
 *  - 학습자료실 연결 정보가 없는 기존 문제는 기존 `rubric` 을 그대로 쓴다(호환).
 */
(function (root) {
  "use strict";

  var VERSION = "2.0.0";

  function core() {
    return root.CPLAStudyCore || null;
  }

  function verifyApi() {
    return root.CPLARubricVerify || null;
  }

  function structureApi() {
    return root.CPLAStudyStructure || null;
  }

  function limitDefault() {
    var c = core();
    return (c && c.LIMITS && c.LIMITS.gradingChars) || 28000;
  }

  function noticeText() {
    var c = core();
    return (
      (c && c.MATERIAL_NOTICE) ||
      "강사 배점표는 AI 채점의 참고 기준으로 활용됩니다. 평가 결과는 CPLA 트레이너의 기존 100점 만점 평가 체계로 제공되며, 강사의 실제 채점 점수와 다를 수 있습니다."
    );
  }

  function roundText(round, key) {
    var v = round && round[key];
    if (v == null) return "";
    if (typeof v === "string") return v.trim();
    if (typeof v === "object" && typeof v.text === "string") return v.text.trim();
    return "";
  }

  function isApproved(round, key) {
    var v = round && round[key];
    if (v == null) return false;
    if (typeof v === "object" && v.approved === false) return false;
    return !!roundText(round, key);
  }

  /** 문항/회차에 실제로 있는 자료와 사용자가 켠 상태 */
  function describeAttachments(question, round, selection) {
    var q = question || {};
    var modelAnswer = String(q.rubric || q.modelAnswer || "").trim();
    var feedback = String(q.instructorFeedback || "").trim() || roundText(round, "instructorFeedback");
    var scoreTable = String(q.gradingRubric || "").trim() || roundText(round, "gradingRubric");
    var sel = selection || defaultSelection(q);
    // 문항 전용 배점표는 등록 때 사용자가 승인한 값이므로 회차 배점표가 없어도 '등록됨'이다(작업 2.25, 채점평과 같은 규칙).
    var ownScoreTable = !!String(q.gradingRubric || "").trim();
    function row(key, label, text, approved) {
      var available = !!text && approved !== false;
      return {
        key: key,
        label: label,
        available: available,
        label2: available ? "등록됨" : "미등록",
        chars: text.length,
        applied: !!sel[key] && available,
      };
    }
    return [
      row("modelAnswer", "모범답안", modelAnswer, true),
      row("instructorFeedback", "강사 채점평", feedback, isApproved(round, "instructorFeedback") || !!String(q.instructorFeedback || "").trim()),
      row("gradingRubric", "강사 배점표", scoreTable, isApproved(round, "gradingRubric") || ownScoreTable),
    ];
  }

  function defaultSelection(question) {
    var link = (question && question.materialLink) || {};
    return {
      modelAnswer: link.modelAnswer !== false,
      instructorFeedback: link.instructorFeedback !== false,
      gradingRubric: link.gradingRubric !== false,
    };
  }

  /**
   * 채점 rubric 문자열을 만든다.
   * @param {object} question db.questions 레코드
   * @param {object|null} round db.studyRounds 레코드
   * @param {object} selection {modelAnswer, instructorFeedback, gradingRubric}
   * @param {object} opts {limit}
   */
  function composeForQuestion(question, round, selection, opts) {
    var q = question || {};
    var o = opts || {};
    var limit = Number(o.limit) || limitDefault();
    var v = verifyApi();

    if (!q.sourceMaterialId) {
      var legacy = String(q.rubric || "");
      return {
        legacy: true,
        text: legacy,
        length: legacy.length,
        limit: limit,
        exceeded: legacy.length > limit,
        overBy: Math.max(0, legacy.length - limit),
        sections: [],
        applied: [],
        notice: "",
        message:
          legacy.length > limit
            ? "이 문제의 채점 기준이 " + legacy.length + "자로 한도(" + limit + "자)를 넘습니다. 자동으로 자르지 않았습니다. 채점 기준을 나누거나 줄여 주세요."
            : "",
      };
    }

    var attachments = describeAttachments(q, round, selection);
    var appliedKeys = attachments.filter(function (a) {
      return a.applied;
    });
    if (!appliedKeys.length) {
      return {
        legacy: false,
        text: "",
        length: 0,
        limit: limit,
        exceeded: false,
        overBy: 0,
        sections: [],
        applied: [],
        attachments: attachments,
        notice: noticeText(),
        message: "적용할 강사 자료가 선택되지 않았습니다. 최소 한 가지 자료를 켜거나 직접 채점 기준을 입력해 주세요.",
        empty: true,
      };
    }

    var parts = {
      modelAnswer: appliedKeys.some(function (a) {
        return a.key === "modelAnswer";
      })
        ? String(q.rubric || q.modelAnswer || "").trim()
        : "",
      feedback: appliedKeys.some(function (a) {
        return a.key === "instructorFeedback";
      })
        ? String(q.instructorFeedback || "").trim() || roundText(round, "instructorFeedback")
        : "",
      scoreTable: appliedKeys.some(function (a) {
        return a.key === "gradingRubric";
      })
        ? String(q.gradingRubric || "").trim() || roundText(round, "gradingRubric")
        : "",
    };

    // 5단계(요구 16.1~16.5): 물음 응시이거나 회차 강사 자료에 적용 범위 지정(scopeMap)이 있으면 그 범위의 부분만 쓴다.
    // 둘 다 없으면 아무것도 바꾸지 않는다(기존 결과와 같음, Property 2).
    var vstate = scoreTableState(q, round);
    var scoped = applyScope(q, round, parts, o.part || null, !(vstate === "excluded" || vstate === "needs_review"));
    if (scoped.blocked) {
      return {
        legacy: false, text: "", length: 0, limit: limit, exceeded: false, overBy: 0, sections: [], applied: [], attachments: attachments,
        notice: noticeText(), message: scoped.message, empty: true, blocked: true, scopeBlocked: true, scopeNotes: scoped.notes,
      };
    }
    var scopeNotes = scoped.notes;
    scopeNotes.forEach(function (n) {
      if (n.key === "gradingRubric") return; // 배점표는 아래 rubricExcluded 경로로 알린다
      appliedKeys = appliedKeys.filter(function (a) { return a.key !== n.key; });
      attachments = attachments.map(function (a) { return a.key === n.key ? Object.assign({}, a, { applied: false, excluded: true }) : a; });
    });

    // 작업 2.24(요구 7.11~7.14): 여러 문항 블록이 든 배점표는 현재 문항 블록이 하나로 확정될 때만 그 블록만 쓴다.
    // 확정하지 못하면 사용자 확인과 무관하게 배점표를 제외한다.
    var rubricExcluded = null;
    var rubricBlock = null;
    var tableNote = scopeNotes.filter(function (n) { return n.key === "gradingRubric"; })[0];
    if (!parts.scoreTable && tableNote) {
      rubricExcluded = { reason: tableNote.reason, source: String(q.gradingRubric || "").trim() ? "question" : "round", blockCount: 0, blockNos: [], verifyState: vstate || null, scope: true };
      appliedKeys = appliedKeys.filter(function (a) { return a.key !== "gradingRubric"; });
      attachments = attachments.map(function (a) { return a.key === "gradingRubric" ? Object.assign({}, a, { applied: false, excluded: true }) : a; });
    }
    if (parts.scoreTable) {
      // 작업 3.4(요구 7.10): 사용자가 제외했거나 불일치를 아직 확인하지 않은 배점표는 적용하지 않는다. 상태가 없는 기존 회차는 기존 동작(적용)이다.
      var pickedBlock = vstate === "excluded" || vstate === "needs_review"
        ? { excluded: true, reason: STATE_REASONS[vstate], blockNos: [] }
        : scoped.tableScoped
          ? { excluded: false, text: parts.scoreTable, blockNos: [], questionNo: null } // 사용자가 지정한 범위만 쓴다(블록 자동 선택보다 우선)
          : selectScoreBlock(parts.scoreTable, q.sourceQuestionNo);
      if (pickedBlock.excluded) {
        rubricExcluded = {
          reason: pickedBlock.reason,
          source: String(q.gradingRubric || "").trim() ? "question" : "round",
          blockCount: pickedBlock.blockNos.length,
          blockNos: pickedBlock.blockNos,
          verifyState: vstate || null,
        };
        parts.scoreTable = "";
        appliedKeys = appliedKeys.filter(function (a) {
          return a.key !== "gradingRubric";
        });
        attachments = attachments.map(function (a) {
          return a.key === "gradingRubric" ? Object.assign({}, a, { applied: false, excluded: true }) : a;
        });
        if (!parts.modelAnswer && !parts.feedback) {
          return {
            legacy: false,
            text: "",
            length: 0,
            limit: limit,
            exceeded: false,
            overBy: 0,
            sections: [],
            applied: [],
            attachments: attachments,
            notice: noticeText(),
            message: "배점표 제외됨: " + pickedBlock.reason + " 모범답안과 강사 채점평도 없어 채점 자료가 비어 있으므로 응시를 시작할 수 없습니다.",
            empty: true,
            blocked: true,
            rubricExcluded: rubricExcluded,
          };
        }
      } else {
        parts.scoreTable = pickedBlock.text;
        if (pickedBlock.blockNos.length > 1) rubricBlock = { questionNo: pickedBlock.questionNo, blockCount: pickedBlock.blockNos.length };
      }
    }
    if (!parts.modelAnswer && !parts.feedback && !parts.scoreTable) {
      // 범위 때문에 모든 자료가 빠졌다. 다른 범위의 자료로 채우지 않고 응시를 막는다(요구 7.13·25.6).
      return {
        legacy: false, text: "", length: 0, limit: limit, exceeded: false, overBy: 0, sections: [], applied: [], attachments: attachments, notice: noticeText(),
        message: "이 응시 범위에 쓸 수 있는 채점 자료가 없어 응시를 시작할 수 없습니다. " + scopeNotes.map(function (n) { return n.reason; }).join(" "),
        empty: true, blocked: true, rubricExcluded: rubricExcluded, scopeNotes: scopeNotes,
      };
    }

    var built = v && v.buildGradingRubric ? v.buildGradingRubric(parts, limit) : buildFallback(parts, limit);
    var message = built.exceeded
      ? "채점 자료가 " +
        built.length +
        "자로 한도(" +
        limit +
        "자)를 " +
        built.overBy +
        "자 넘습니다. 자동으로 자르지 않았습니다. 적용할 자료를 끄거나, 자료를 직접 편집하거나, 원문과 구분된 축약본을 만들어 주세요."
      : "";
    return {
      legacy: false,
      text: built.text,
      length: built.length,
      limit: limit,
      exceeded: built.exceeded,
      overBy: built.overBy,
      sections: built.sections || [],
      applied: appliedKeys.map(function (a) {
        return a.key;
      }),
      attachments: attachments,
      notice: noticeText(),
      message: message,
      blocked: false,
      rubricExcluded: rubricExcluded,
      rubricBlock: rubricBlock,
      scopeNotes: scopeNotes,
    };
  }

  // ---------------------------------------------------------------- 5단계: 범위별 채점 자료 (작업 5.3·5.10)

  /** 회차 강사 자료(채점평·배점표)의 적용 범위 지정. scope: {questionNo, partId?} | {general:true} | {none:true}, ref는 회차 원문(앞뒤 공백 제거) 기준 */
  function scopeEntries(round, kind) {
    var list = round && Array.isArray(round.scopeMap) ? round.scopeMap : [];
    return list.filter(function (x) { return x && x.kind === kind && x.ref && x.scope && typeof x.scope === "object"; });
  }

  /** 지정 항목이 이 응시 범위에 해당하는가. 문항 응시는 그 문항의 모든 물음, 물음 응시는 그 물음 항목만(문항 전체용 항목은 다른 물음 기준이 섞일 수 있어 뺀다) */
  function scopeHit(sc, questionNo, partId) {
    if (sc.general === true) return true;
    if (sc.none === true || sc.questionNo == null || Number(sc.questionNo) !== Number(questionNo)) return false;
    return partId ? sc.partId === partId : true;
  }

  /**
   * 지정 항목 중 이 응시 범위의 원문 조각만 원문 순서로 모은다(Property 29: 결과는 원문의 부분이고 원문은 그대로).
   * 항목 하나라도 원문에서 다시 찾지 못하면 blocked(요구 25.5). 지정이 없으면 null(기존 동작).
   */
  function pickScoped(text, entries, questionNo, partId) {
    if (!entries.length) return null;
    var S = structureApi();
    if (!S || !S.resolveRangeRef || !S.mergeRanges) return { blocked: true };
    var ranges = [];
    for (var i = 0; i < entries.length; i++) {
      var r = S.resolveRangeRef(text, entries[i].ref);
      if (r.status === "needs_review") return { blocked: true };
      if (scopeHit(entries[i].scope, questionNo, partId)) ranges.push([r.s, r.e]);
    }
    var pieces = S.mergeRanges(ranges).map(function (x) { return text.slice(x[0], x[1]); });
    return { blocked: false, text: pieces.join("\n").trim(), count: pieces.length };
  }

  var SCOPE_KINDS = [
    { part: "feedback", key: "instructorFeedback", label: "강사 채점평", josa: "은" },
    { part: "scoreTable", key: "gradingRubric", label: "강사 배점표", josa: "는" },
  ];

  /**
   * 응시 범위에 맞게 자료(parts)를 줄인다. parts를 직접 고치고 빠진 자료의 사유(notes)를 돌려준다.
   * part = { partId, modelAnswer: {status, text} } (study-structure.resolveScope의 물음 항목) 또는 null(문항 전체)
   * tableUsable: 배점표가 검증 상태 때문에 어차피 빠지면 false(그 범위 검증으로 막지 않는다)
   */
  function applyScope(q, round, parts, part, tableUsable) {
    var out = { blocked: false, message: "", notes: [], tableScoped: false };
    var partId = part ? part.partId : null;
    if (part && parts.modelAnswer) {
      var ma = part.modelAnswer || {};
      if (ma.status === "needs_review") {
        out.blocked = true;
        out.message = "이 물음의 모범답안 범위를 원문에서 다시 찾지 못해 응시를 시작할 수 없습니다. 문항 전체 모범답안으로 대신 채점하지 않습니다. 학습자료실에서 범위를 다시 지정해 주세요.";
        return out;
      }
      if (ma.status === "ok" && String(ma.text || "").trim()) parts.modelAnswer = String(ma.text).trim();
      else {
        parts.modelAnswer = "";
        out.notes.push({ key: "modelAnswer", reason: "이 물음의 모범답안 범위가 지정되지 않아 모범답안을 채점 자료에서 뺐습니다(문항 전체 모범답안으로 대신하지 않음)." });
      }
    }
    for (var i = 0; i < SCOPE_KINDS.length; i++) {
      var k = SCOPE_KINDS[i];
      if (!parts[k.part] || (k.key === "gradingRubric" && !tableUsable)) continue;
      if (String(q[k.key] || "").trim()) {
        // 문항 전용 자료는 그 문항의 것이다. 물음 단위 범위는 정할 수 없어 물음 응시에서는 뺀다.
        if (part) {
          parts[k.part] = "";
          out.notes.push({ key: k.key, reason: "문항 전용 " + k.label + k.josa + " 물음별 적용 범위를 정할 수 없어 이 물음 응시에서 뺐습니다." });
        }
        continue;
      }
      var picked = pickScoped(roundText(round, k.key), scopeEntries(round, k.key), q.sourceQuestionNo, partId);
      if (!picked) {
        if (part) {
          parts[k.part] = "";
          out.notes.push({ key: k.key, reason: "회차 " + k.label + "의 물음별 적용 범위가 지정되지 않아 이 물음 응시에서 뺐습니다. 학습자료실에서 범위를 지정할 수 있습니다." });
        }
        continue;
      }
      if (picked.blocked) {
        out.blocked = true;
        out.message = "회차 " + k.label + "의 적용 범위 가운데 원문에서 다시 찾지 못한 범위가 있어 응시를 시작할 수 없습니다. 다른 문항의 기준이 섞이지 않도록 막았습니다. 학습자료실에서 적용 범위를 다시 지정해 주세요.";
        return out;
      }
      parts[k.part] = picked.text;
      if (k.key === "gradingRubric") out.tableScoped = !!picked.text;
      if (!picked.text) out.notes.push({ key: k.key, reason: "회차 " + k.label + "에서 이 " + (part ? "물음" : "문항") + "에 지정한 부분이 없어 뺐습니다." });
    }
    return out;
  }

  /**
   * 응시 범위(문항 전체 또는 물음 하나)의 문제 문자열과 채점 자료를 만든다(작업 5.3, 요구 16, Property 4·5·7·2).
   * 구조·범위 지정이 없는 문항은 composeQuestionText·composeForQuestion과 같은 결과다.
   * @param {object} db 앱 DB(questions, studyRounds)
   * @param {{questionId, partId?}} scope
   * @param {object|null} selection 자료 적용 선택(없으면 문항 기본값)
   * @param {{baseText?, confirmCommon?, limit?}} opts baseText: 문항 전체 응시에서 화면의 문제 입력값
   * @returns {{blocked, needsConfirm, reason, messages: string[], warnings: object[], items: object[]}}
   */
  function composeForScope(db, scope, selection, opts) {
    var o = opts || {};
    var d = db || {};
    var out = { blocked: false, needsConfirm: false, reason: null, messages: [], warnings: [], items: [] };
    function stop(reason, msg) {
      out.blocked = true;
      out.reason = reason;
      out.items = []; // 막은 범위의 문자열은 돌려주지 않는다(채점 요청에 쓰지 못하게)
      if (msg) out.messages.push(msg);
      return out;
    }
    var S = structureApi();
    if (!S || !S.resolveScope) return stop("no_structure_module", "구조 모듈을 불러오지 못해 응시 범위를 확인할 수 없습니다.");
    var rs = S.resolveScope(d, scope);
    out.warnings = rs.warnings.slice();
    if (rs.blocked) return stop(rs.blockReason, rs.message);
    var it = rs.items[0];
    var q = (d.questions || []).filter(function (x) { return x && String(x.id) === String(it.questionId); })[0];
    var round = q && q.sourceRoundId && Array.isArray(d.studyRounds)
      ? d.studyRounds.filter(function (r) { return r && r.roundId === q.sourceRoundId && (!q.sourceMaterialId || !r.materialId || r.materialId === q.sourceMaterialId); })[0] || null
      : null;
    var base = it.kind === "question" && o.baseText != null ? String(o.baseText) : it.baseText;
    var qc = composeQuestionText(q, round, base, { questions: d.questions, confirmCommon: o.confirmCommon });
    var rubric = composeForQuestion(q, round, selection || defaultSelection(q), { limit: o.limit, part: it.kind === "part" ? { partId: it.partId, modelAnswer: it.modelAnswer } : null });
    var limits = checkRequestLimits({ question: qc.text, rubric: rubric.text });
    out.items.push({
      kind: it.kind, questionId: it.questionId, questionNo: it.questionNo, partId: it.partId, label: it.label,
      questionText: qc.text, rubricText: rubric.text,
      // 원본 배점: 값과 확인 여부를 함께 둔다. 시간·종합 점수에는 confirmedMaxScore(확인된 값)만 쓴다(요구 29.3, 설계 D12).
      originalMaxScore: it.maxScore, maxScoreConfirmed: it.maxScoreConfirmed, confirmedMaxScore: it.maxScoreConfirmed ? it.maxScore : null,
      meta: { question: qc, rubric: rubric, limits: limits },
    });
    if (qc.blocked) return stop("question_blocked", qc.message);
    if (qc.needsConfirm) {
      out.needsConfirm = true;
      return stop("needs_confirm", "공통 지문을 이 문항에 포함할지 확인이 필요합니다.");
    }
    if (qc.exceeded) return stop("question_exceeded", qc.message);
    if (rubric.blocked || rubric.empty) return stop("rubric_blocked", rubric.message);
    if (rubric.exceeded) return stop("rubric_exceeded", rubric.message);
    if (!limits.ok) return stop("limit_exceeded", limits.message);
    (rubric.scopeNotes || []).forEach(function (n) { out.messages.push(n.reason); });
    if (rubric.rubricExcluded && !rubric.rubricExcluded.scope) out.messages.push("배점표 제외됨: " + rubric.rubricExcluded.reason);
    return out;
  }

  // ---------------------------------------------------------------- 5단계: 요청 길이 사전 검사 (작업 5.1, 요구 17)

  var LIMIT_FIELDS = [
    { name: "question", label: "문제", serverKey: "questionChars", how: "공통 지문 적용 문항을 확인하거나 문제를 물음 단위로 나눠 주세요" },
    { name: "rubric", label: "채점 기준", serverKey: "rubricChars", how: "적용할 강사 자료를 끄거나 직접 줄여 주세요" },
    { name: "answer", label: "답안", serverKey: "answerChars", how: "답안을 줄여 주세요. 작성한 답안은 그대로 보존됩니다" },
  ];

  /**
   * 채점 요청을 보내기 전에 서버 한도를 같은 방식으로 잰다(요구 17.1~17.6, Property 8). 입력을 바꾸지 않는다.
   *  - 문자 수: String.length. 채점 파이프라인(grading-pipeline.js)이 앞뒤 공백을 지운 뒤 보내므로 같은 값으로 잰다.
   *  - 한도: 최종 채점(grade)과 사전 검증(precheck) 중 작은 값. 지금은 둘이 같다(문제 8,000·기준 28,000·답안 16,000자).
   *  - 본문: body를 주면 JSON.stringify 결과의 UTF-8 바이트(서버 MAX_REQUEST_BODY_BYTES와 같은 계산).
   * 주지 않은 필드는 검사하지 않는다.
   * @returns {{ok, fields: {name,label,length,limit,over,overBy}[], bodyBytes: number|null, bodyLimit, bodyOver, message}}
   */
  function checkRequestLimits(input) {
    var inp = input || {};
    var c = core();
    var lim = (c && c.LIMITS && c.LIMITS.server) || {};
    var grade = lim.grade || { questionChars: 8000, rubricChars: 28000, answerChars: 16000, bodyBytes: 2000000 };
    var pre = lim.precheck || grade;
    var fields = [];
    LIMIT_FIELDS.forEach(function (f) {
      if (inp[f.name] == null) return;
      var length = String(inp[f.name]).trim().length;
      var limit = Math.min(grade[f.serverKey], pre[f.serverKey] || grade[f.serverKey]);
      fields.push({ name: f.name, label: f.label, length: length, limit: limit, over: length > limit, overBy: Math.max(0, length - limit), how: f.how });
    });
    var bodyBytes = null;
    var bodyLimit = grade.bodyBytes;
    if (inp.body !== undefined) {
      var json = JSON.stringify(inp.body || {}); // api/grade-answer.js와 같은 식
      bodyBytes = c && c.utf8Bytes ? c.utf8Bytes(json) : json.length;
    }
    var bodyOver = bodyBytes != null && bodyBytes > bodyLimit;
    var over = fields.filter(function (f) { return f.over; });
    var lines = over.map(function (f) {
      return f.label + " " + f.length.toLocaleString() + "자(한도 " + f.limit.toLocaleString() + "자, " + f.overBy.toLocaleString() + "자 초과): " + f.how + ".";
    });
    if (bodyOver) lines.push("요청 전체 " + bodyBytes.toLocaleString() + "바이트(한도 " + bodyLimit.toLocaleString() + "바이트): 채점 자료나 답안을 줄여 주세요.");
    return {
      ok: !over.length && !bodyOver,
      fields: fields,
      bodyBytes: bodyBytes,
      bodyLimit: bodyLimit,
      bodyOver: bodyOver,
      message: lines.length ? "입력이 채점 한도를 넘어 요청을 보내지 않았습니다. 자동으로 자르지 않았습니다. " + lines.join(" ") : "",
    };
  }

  /**
   * 등록할 때 있던 강사 자료를 지금 찾을 수 없는가(요구 28.3). 문항 레코드의 hasInstructorFeedback·hasGradingRubric는 등록 때의 기록이다.
   * 원래 없던 자료는 목록에 넣지 않는다(정상 부재).
   */
  function missingMaterials(question, round) {
    var q = question || {};
    if (!q.sourceMaterialId) return [];
    var out = [];
    if (q.hasInstructorFeedback === true && !String(q.instructorFeedback || "").trim() && !roundText(round, "instructorFeedback")) out.push({ key: "instructorFeedback", label: "강사 채점평" });
    if (q.hasGradingRubric === true && !String(q.gradingRubric || "").trim() && !roundText(round, "gradingRubric")) out.push({ key: "gradingRubric", label: "강사 배점표" });
    return out;
  }

  var STATE_REASONS = {
    excluded: "사용자가 이 배점표를 채점 적용에서 제외했습니다.",
    needs_review: "배점표 검증에서 확인 필요 항목이 남아 있고 아직 [불일치 인지 후 적용] 또는 [채점에서 제외]를 고르지 않았습니다. 학습자료실 검토 화면에서 골라 주세요.",
  };

  /** 이 문항이 쓰는 배점표(문항 전용이 있으면 그것, 없으면 회차 공통)의 검증 상태. 기록이 없으면 undefined(기존 회차) */
  function scoreTableState(question, round) {
    var q = question || {};
    if (String(q.gradingRubric || "").trim()) return q.scoreTableVerify ? q.scoreTableVerify.verifyState : undefined;
    var g = round && round.gradingRubric;
    return g && typeof g === "object" ? g.verifyState : undefined;
  }

  /**
   * 배점표에서 현재 문항의 범위를 원문 그대로 고른다(요구 7.11, 7.12). '제N문' 머리 줄(rubric-verify tableHeads)로 나눈다.
   * 머리 줄이 1개 이하이면 원문 전체다(기존 동작). 2개 이상이면 이 문항의 머리 줄이 붙어 있고, 번호 없는 상위 제목은 많아야 하나가 맨 앞에 있으며,
   * 소문항 번호가 겹치지 않아야 한다. 글머리 뒤에 다른 문항의 행 머리가 있는 범위도 확정하지 않는다.
   * blockNos는 성공이면 문항 번호(중복 없음), 제외면 머리 줄별 번호다.
   */
  function selectScoreBlock(text, questionNo) {
    var v = verifyApi();
    var all = v && v.tableHeads ? v.tableHeads(text) : [];
    var heads = all.filter(function (h) { return !h.stray; });
    var nos = heads.map(function (h) { return h.questionNo; });
    var n = typeof questionNo === "string" && /^\d+$/.test(questionNo.trim()) ? parseInt(questionNo, 10) : questionNo;
    var known = typeof n === "number" && isFinite(n) && n > 0 && Math.floor(n) === n;
    var several = heads.length >= 2;
    var from = 0;
    var to = text.length;
    var own = several || !heads.length ? n : nos[0]; // 범위의 문항 번호
    var tail = " 다른 문항의 배점이 섞이지 않도록 배점표를 채점 자료에서 제외했습니다.";

    if (several) {
      var hits = known
        ? nos.reduce(function (acc, x, i) {
            if (x === n) acc.push(i);
            return acc;
          }, [])
        : [];
      if (!hits.length || !isOneQuestionRun(heads, hits)) {
        var list = nos.map(function (x) { return "제" + x + "문"; }).join(", ");
        var head = "강사 배점표에 문항 블록이 " + heads.length + "개(" + list + ") 있어 ";
        var reason;
        if (!known) reason = head + "이 문항의 번호를 알 수 없어 어느 블록인지 확정하지 못했습니다.";
        else if (!hits.length) reason = head + "제" + n + "문에 해당하는 블록이 없습니다.";
        else reason = head + "제" + n + "문 블록이 " + hits.length + "개 중복되어 하나로 확정하지 못했습니다.";
        return { excluded: true, reason: reason + tail, blockNos: nos };
      }
      // 표 전체가 이 문항이면 머리말까지 그대로 둔다.
      if (hits.length < heads.length) {
        from = heads[hits[0]].start;
        var next = heads[hits[hits.length - 1] + 1];
        to = next ? next.start : text.length;
      }
    }
    if (all.some(function (h) { return h.stray && h.start >= from && h.start < to && h.questionNo !== own; }))
      return { excluded: true, reason: "강사 배점표에 다른 문항의 행 머리로 보이는 줄이 있어 이 문항의 범위를 확정하지 못했습니다." + tail, blockNos: nos };
    if (!several) return { excluded: false, text: text, blockNos: nos, questionNo: null };
    var questionNos = nos.filter(function (x, i) { return nos.indexOf(x) === i; });
    return { excluded: false, text: text.slice(from, to), blockNos: questionNos, questionNo: n };
  }

  /** 이 문항의 머리 줄들이 붙어 있고, 상위 제목(sub null)은 맨 앞에만 있으며, 소문항 번호가 겹치지 않는가 */
  function isOneQuestionRun(heads, hits) {
    var seen = {};
    return hits[hits.length - 1] - hits[0] === hits.length - 1 && hits.every(function (i, k) {
      var sub = heads[i].sub;
      if (sub === null) return k === 0;
      if (seen[sub]) return false;
      seen[sub] = true;
      return true;
    });
  }

  /** CPLARubricVerify 없이도 같은 형식을 만들 수 있게 하는 최소 구현(테스트·장애 대비) */
  function buildFallback(parts, limit) {
    var pieces = [];
    [
      ["[기본 모범답안]", parts.modelAnswer],
      ["[강사 채점평 및 주의사항]", parts.feedback],
      ["[강사 배점표]", parts.scoreTable],
    ].forEach(function (pair) {
      var body = String(pair[1] || "").trim();
      if (!body) return;
      pieces.push(pair[0] + "\n" + body);
    });
    var text = pieces.join("\n\n");
    return {
      text: text,
      length: text.length,
      limit: limit,
      exceeded: text.length > limit,
      overBy: Math.max(0, text.length - limit),
      sections: pieces.map(function (p) {
        return { header: p.split("\n")[0], chars: p.length };
      }),
    };
  }

  var COMMON_SEPARATOR = "\n\n────────────────\n\n";

  function normalizeWs(s) {
    return String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  }

  /**
   * 회차 공통 지문(round.commonText)이 이 문항의 것인지 하나로 확정할 수 있는가(요구 8.10).
   * 근거는 '회차에 등록된 문항이 이 문항 하나뿐이고 원문 구간에도 문제가 둘 이상 없을 때'뿐이다.
   * commonText 에는 소속 문항 표시가 없으므로 그 밖의 경우는 확정하지 않는다.
   */
  function commonTextBelongsToQuestion(question, round, questions) {
    if (!Array.isArray(questions)) return false;
    var same = questions.filter(function (x) {
      return x && x.sourceRoundId === question.sourceRoundId;
    });
    if (same.length !== 1 || !(same[0] === question || (question.id != null && same[0].id === question.id))) return false;
    var nos = {};
    ((round && round.segments) || []).forEach(function (s) {
      if (s && s.type === "question") nos[String(s.questionNo)] = true;
    });
    return Object.keys(nos).length <= 1;
  }

  /**
   * 사용자가 정한 공통 지문 적용 문항 번호 목록(round.commonTextScope, 4단계). 결정은 지정할 때 공통 지문의 지문값(mark)에 묶여,
   * 공통 지문이 바뀌었거나 결정이 없으면 null이다(기존 확인 경로로 돌아간다).
   */
  function commonScopeOf(round, common) {
    var sc = round && round.commonTextScope;
    var c = core();
    if (!sc || !Array.isArray(sc.questionNos) || !sc.mark || !c || !c.gapMark) return null;
    return c.gapMark(String(common == null ? "" : common).trim()) === sc.mark ? sc.questionNos.map(Number) : null;
  }

  /**
   * 응시 화면(examState.question)과 채점 요청(question)이 함께 쓰는 문제 문자열을 한 곳에서 만든다(작업 2.25, 요구 8.8~8.13).
   * 공통 지문 + 구분선 + 문제 본문. 공통 지문이 없거나 붙이지 않으면 baseText 를 그대로 돌려준다(기존과 같음).
   * @param {object} question db.questions 레코드
   * @param {object|null} round db.studyRounds 레코드
   * @param {string} baseText 문제 본문(응시 준비 화면의 문제 입력값)
   * @param {object} opts {questions: db.questions, confirmCommon: true|false|undefined(미확인)}
   * @returns {{text,base,status,attached,needsConfirm,length,exceeded,redpenLimited,message,redpenMessage}}
   *   status: none | duplicate | needs_confirm | declined | applied | not_applicable(사용자가 적용 문항에서 뺐음)
   */
  function composeQuestionText(question, round, baseText, opts) {
    var o = opts || {};
    var base = String(baseText == null ? "" : baseText);
    var c = core();
    var lim = (c && c.LIMITS && c.LIMITS.server) || {};
    var gradeMax = (lim.grade && lim.grade.questionChars) || 8000;
    var redpenMax = (lim.redpenClient && lim.redpenClient.questionChars) || 6000;
    var out = { text: base, base: base, status: "none", attached: false, needsConfirm: false, length: base.length, exceeded: false, redpenLimited: false, message: "", redpenMessage: "", limit: gradeMax, redpenLimit: redpenMax, blocked: false, passage: "none" };
    if (!question || !question.sourceMaterialId) return out;
    // 5단계(요구 11.6): 사용자가 지정한 다른 문항 안의 지문(roundPassageRef). 원래 문항에서 다시 찾지 못하면 임의로 연결하지 않고 막는다.
    var passageText = "";
    if (question.structure && question.structure.roundPassageRef) {
      var S = structureApi();
      var rp = S && S.resolveRoundPassage ? S.resolveRoundPassage(question, o.questions) : { status: "needs_review" };
      if (rp.status !== "ok") {
        out.status = "blocked";
        out.blocked = true;
        out.passage = "needs_review";
        out.message = "제" + (rp.questionNo || "?") + "문에서 참조하도록 지정한 지문을 찾지 못해 시험을 시작하지 않았습니다. 다른 지문을 임의로 연결하지 않습니다. 학습자료실의 문항 구조에서 참조 지문을 다시 지정하거나 해제해 주세요.";
        return out;
      }
      if (normalizeWs(base).indexOf(normalizeWs(rp.text)) >= 0) out.passage = "duplicate";
      else {
        passageText = rp.text;
        out.passage = "applied";
        out.passageFrom = rp.questionNo;
      }
    }
    var body = passageText ? passageText + COMMON_SEPARATOR + base : base;
    var common = String((round && round.commonText) || "").trim();
    var attach = false;
    if (common && normalizeWs(body).indexOf(normalizeWs(common)) >= 0) out.status = "duplicate";
    else if (common) {
      var scoped = commonScopeOf(round, common);
      if (scoped) {
        // 4단계(요구 11.2·11.6): 사용자가 적용 문항을 정한 지문은 확인창 없이 그 문항에만 붙인다.
        if (scoped.indexOf(Number(question.sourceQuestionNo)) < 0) out.status = "not_applicable";
        else out.status = "applied";
      } else if (!commonTextBelongsToQuestion(question, round, o.questions)) {
        if (o.confirmCommon === true) out.status = "applied";
        else if (o.confirmCommon === false) out.status = "declined";
        else {
          out.status = "needs_confirm";
          out.needsConfirm = true;
          return out;
        }
      } else out.status = "applied";
      attach = out.status === "applied";
    }
    if (!attach && !passageText) return out; // 붙일 것이 없으면 기존과 같다(문제 문자열 그대로, 한도 판단은 요청 전 검사가 한다)

    out.text = (attach ? common + COMMON_SEPARATOR : "") + body;
    out.attached = attach;
    out.length = out.text.length;
    var what = attach && passageText ? "공통 지문과 참조 지문을" : attach ? "공통 지문을" : "참조 지문을";
    if (out.length > gradeMax) {
      out.exceeded = true;
      out.message = what + " 붙인 문제가 " + out.length.toLocaleString() + "자로 한도(" + gradeMax.toLocaleString() + "자)를 넘습니다. 자동으로 자르지 않았습니다. 응시를 시작하지 않았으니 문제 본문을 줄이거나 직접 입력해 주세요.";
    } else if (out.length > redpenMax) {
      out.redpenLimited = true;
      out.redpenMessage = what + " 붙인 문제가 " + out.length.toLocaleString() + "자로 빨간펜 첨삭 한도(" + redpenMax.toLocaleString() + "자)를 넘어 첨삭은 제공하지 않습니다. 채점은 정상 진행됩니다.";
    }
    return out;
  }

  /** 공통 지문 소속 확인창 문구(작업 2.28). 지문 전체는 넣지 않고 글자 수만 알린다. [취소]는 시험을 시작하지 않는다. */
  function commonConfirmMessage(round) {
    var n = String((round && round.commonText) || "").trim().length;
    return "이 회차의 공통 지문(" + n.toLocaleString() + "자)을 이 문제에 포함해 시작할까요?\n\n" +
      "[확인] 공통 지문을 포함해 시험을 시작합니다.\n" +
      "[취소] 시험을 시작하지 않습니다. 설정 화면에 그대로 머뭅니다.";
  }

  /** 회차 배점표 검증 경고가 등록 시점에 남았는지 */
  function scoreTableWarnings(round) {
    var g = round && round.gradingRubric;
    if (!g) return [];
    return Array.isArray(g.warnings) ? g.warnings : [];
  }

  /** 결과 화면·설정에 띄울 안내문이 필요한지 */
  function needsNotice(question) {
    return !!(question && question.sourceMaterialId);
  }

  var api = {
    VERSION: VERSION,
    noticeText: noticeText,
    defaultSelection: defaultSelection,
    describeAttachments: describeAttachments,
    composeForQuestion: composeForQuestion,
    composeQuestionText: composeQuestionText,
    composeForScope: composeForScope,
    checkRequestLimits: checkRequestLimits,
    missingMaterials: missingMaterials,
    scopeEntries: scopeEntries,
    pickScoped: pickScoped,
    commonScopeOf: commonScopeOf,
    commonConfirmMessage: commonConfirmMessage,
    COMMON_SEPARATOR: COMMON_SEPARATOR,
    selectScoreBlock: selectScoreBlock,
    scoreTableState: scoreTableState,
    scoreTableWarnings: scoreTableWarnings,
    needsNotice: needsNotice,
    buildFallback: buildFallback,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLAStudyAdapter = api;
})(typeof window !== "undefined" ? window : globalThis);
