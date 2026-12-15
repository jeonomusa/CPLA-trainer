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
      row("gradingRubric", "강사 배점표", scoreTable, isApproved(round, "gradingRubric")),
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
    };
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
    scoreTableWarnings: scoreTableWarnings,
    needsNotice: needsNotice,
    buildFallback: buildFallback,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLAStudyAdapter = api;
})(typeof window !== "undefined" ? window : globalThis);
