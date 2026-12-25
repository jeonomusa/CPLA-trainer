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

    // 작업 2.24(요구 7.11~7.14): 여러 문항 블록이 든 배점표는 현재 문항 블록이 하나로 확정될 때만 그 블록만 쓴다.
    // 확정하지 못하면 사용자 확인과 무관하게 배점표를 제외한다.
    var rubricExcluded = null;
    var rubricBlock = null;
    if (parts.scoreTable) {
      // 작업 3.4(요구 7.10): 사용자가 제외했거나 불일치를 아직 확인하지 않은 배점표는 적용하지 않는다. 상태가 없는 기존 회차는 기존 동작(적용)이다.
      var vstate = scoreTableState(q, round);
      var pickedBlock = vstate === "excluded" || vstate === "needs_review"
        ? { excluded: true, reason: STATE_REASONS[vstate], blockNos: [] }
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
    };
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
   * 배점표 텍스트에서 현재 문항 번호의 블록을 고른다(요구 7.11, 7.12).
   * 블록이 1개 이하이면 원문을 그대로 돌려준다(기존 동작 유지).
   * shortcut: 같은 번호의 블록(예: 제1문 (1), 제1문 (2) 행)은 합치지 않고 '중복'으로 제외한다. 합치는 규칙은 3단계에서 정한다.
   */
  function selectScoreBlock(text, questionNo) {
    var v = verifyApi();
    var blocks = v && v.questionBlocks ? v.questionBlocks(text) : [text];
    var nos = blocks.map(function (b) {
      var m = /^제\s*(\d+)\s*문/.exec(b);
      return m ? parseInt(m[1], 10) : null;
    });
    if (blocks.length < 2) return { excluded: false, text: text, blockNos: nos.filter(function (n) { return n !== null; }), questionNo: null };

    var n = typeof questionNo === "string" && /^\d+$/.test(questionNo.trim()) ? parseInt(questionNo, 10) : questionNo;
    var known = typeof n === "number" && isFinite(n) && n > 0 && Math.floor(n) === n;
    var list = nos
      .map(function (x) {
        return x === null ? "번호 없음" : "제" + x + "문";
      })
      .join(", ");
    var head = "강사 배점표에 문항 블록이 " + blocks.length + "개(" + list + ") 있어 ";
    var hits = known
      ? nos.reduce(function (acc, x, i) {
          if (x === n) acc.push(i);
          return acc;
        }, [])
      : [];
    if (hits.length === 1) return { excluded: false, text: blocks[hits[0]], blockNos: nos, questionNo: n };

    var reason;
    if (!known) reason = head + "이 문항의 번호를 알 수 없어 어느 블록인지 확정하지 못했습니다. 다른 문항의 배점이 섞이지 않도록 배점표를 채점 자료에서 제외했습니다.";
    else if (!hits.length) reason = head + "제" + n + "문에 해당하는 블록이 없습니다. 다른 문항의 배점이 섞이지 않도록 배점표를 채점 자료에서 제외했습니다.";
    else reason = head + "제" + n + "문 블록이 " + hits.length + "개 중복되어 하나로 확정하지 못했습니다. 다른 문항의 배점이 섞이지 않도록 배점표를 채점 자료에서 제외했습니다.";
    return { excluded: true, reason: reason, blockNos: nos };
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
    var out = { text: base, base: base, status: "none", attached: false, needsConfirm: false, length: base.length, exceeded: false, redpenLimited: false, message: "", redpenMessage: "", limit: gradeMax, redpenLimit: redpenMax };
    var common = String((round && round.commonText) || "").trim();
    if (!question || !question.sourceMaterialId || !common) return out;
    if (normalizeWs(base).indexOf(normalizeWs(common)) >= 0) {
      out.status = "duplicate";
      return out;
    }
    var scoped = commonScopeOf(round, common);
    if (scoped) {
      // 4단계(요구 11.2·11.6): 사용자가 적용 문항을 정한 지문은 확인창 없이 그 문항에만 붙인다.
      if (scoped.indexOf(Number(question.sourceQuestionNo)) < 0) {
        out.status = "not_applicable";
        return out;
      }
      out.status = "applied";
    } else if (!commonTextBelongsToQuestion(question, round, o.questions)) {
      if (o.confirmCommon === true) out.status = "applied";
      else if (o.confirmCommon === false) {
        out.status = "declined";
        return out;
      } else {
        out.status = "needs_confirm";
        out.needsConfirm = true;
        return out;
      }
    } else out.status = "applied";

    out.text = common + COMMON_SEPARATOR + base;
    out.attached = true;
    out.length = out.text.length;
    if (out.length > gradeMax) {
      out.exceeded = true;
      out.message = "공통 지문을 붙인 문제가 " + out.length.toLocaleString() + "자로 한도(" + gradeMax.toLocaleString() + "자)를 넘습니다. 자동으로 자르지 않았습니다. 응시를 시작하지 않았으니 문제 본문을 줄이거나 직접 입력해 주세요.";
    } else if (out.length > redpenMax) {
      out.redpenLimited = true;
      out.redpenMessage = "공통 지문을 붙인 문제가 " + out.length.toLocaleString() + "자로 빨간펜 첨삭 한도(" + redpenMax.toLocaleString() + "자)를 넘어 첨삭은 제공하지 않습니다. 채점은 정상 진행됩니다.";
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
