/**
 * 빨간펜 첨삭(api/annotate-answer.js) 공용 로직
 *
 * 채점 엔진은 건드리지 않는다. 이미 나온 채점 결과(감점·행별 체크·조문 대조·총평)에
 * 서버가 직접 `sourceId`를 붙여 모델에 넘기고, 돌아온 첨삭을 같은 목록과 대조해
 * 근거 없는 항목은 즉시 버린다.
 */

export const ANNOTATE_PROMPT_VERSION = "redpen-1";

/** 요청 본문 상한(100KB) — 답안 원문과 채점 요약만 오간다. */
export const ANNOTATE_MAX_BODY_BYTES = 100 * 1024;

/** 첨삭 개수 상한 (중요도 우선순위로 잘라 낸다) */
export const ANNOTATE_LIMITS = {
  inlineAnnotations: 10,
  missingNotes: 5,
  nextActions: 3,
  generalNotes: 6,
  sourcesListed: 30,
};

const FIELD_LIMITS = {
  quote: 120,
  contextHint: 240,
  label: 24,
  comment: 320,
  section: 40,
  title: 40,
  action: 200,
  sourceId: 40,
};

function asString(value, max) {
  const s = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  return max ? s.slice(0, max) : s;
}

/** 공백을 모두 지운 비교용 문자열 — 원문 인용이 실제로 답안에 있는지 확인한다. */
export function normalizeForMatch(value) {
  return String(value == null ? "" : value).replace(/\s+/g, "");
}

/**
 * 채점 결과에서 근거 항목을 뽑아 `sourceId`를 부여한다.
 * 모델이 참조할 수 있는 유일한 근거 목록이며, 이 목록에 없는 `sourceId`는 후처리에서 버린다.
 */
export function buildAnnotateSources(grading) {
  const g = grading && typeof grading === "object" ? grading : {};
  const sources = [];
  const seen = new Set();
  const push = (sourceId, kind, text, extra) => {
    const body = asString(text, 300);
    if (!body || seen.has(sourceId) || sources.length >= ANNOTATE_LIMITS.sourcesListed) return;
    seen.add(sourceId);
    sources.push(Object.assign({ sourceId, kind, text: body }, extra || {}));
  };

  const deductions = Array.isArray(g.deductions) ? g.deductions : [];
  deductions.slice(0, 8).forEach((d, i) => push(`deductions-${i}`, "감점 사유", d));

  const rubricCheck = g.rubricCheck && typeof g.rubricCheck === "object" ? g.rubricCheck : {};
  const rubricItems = Array.isArray(rubricCheck.items) ? rubricCheck.items : [];
  rubricItems.slice(0, 12).forEach((item, i) => {
    const title = asString(item && item.title, 80);
    const note = asString(item && item.note, 200);
    push(`trackA-${i}`, "기준표 대조", `${title}${note ? " — " + note : ""}`, {
      status: asString(item && item.status, 20),
    });
  });
  const missingIssues = Array.isArray(rubricCheck.missingIssues) ? rubricCheck.missingIssues : [];
  missingIssues.slice(0, 6).forEach((issue, i) => {
    push(`trackA-missing-${i}`, "기준표 누락 쟁점", `누락 쟁점: ${asString(issue, 120)}`, { status: "missing" });
  });
  const missingPrecedents = Array.isArray(rubricCheck.missingPrecedents) ? rubricCheck.missingPrecedents : [];
  missingPrecedents.slice(0, 4).forEach((item, i) => {
    push(`trackA-missingPrecedent-${i}`, "기준표 누락 판례", `누락 판례: ${asString(item, 120)}`, { status: "missing" });
  });

  const lawVerification = g.lawVerification && typeof g.lawVerification === "object" ? g.lawVerification : {};
  const lawItems = Array.isArray(lawVerification.items) ? lawVerification.items : [];
  lawItems
    .filter((item) => item && item.noise !== true)
    .slice(0, 12)
    .forEach((item, i) => {
      const citation = asString(item && item.citation, 120);
      const detail = asString(item && item.detail, 200);
      push(`trackB-${i}`, "조문 원문 대조", `${citation}${detail ? " — " + detail : ""}`, {
        status: asString(item && item.status, 20),
      });
    });

  if (g.good) push("strengths-0", "잘한 점", g.good);
  if (g.missing) push("summary-missing-0", "부족한 점", g.missing);

  return sources;
}

export function buildAnnotatePrompt({ subject, question, fullAnswer, sources, score, verdict }) {
  const list = (Array.isArray(sources) ? sources : [])
    .map((s) => `- ${s.sourceId} [${s.kind}] ${s.text}`)
    .join("\n");

  return `역할: 공인노무사 2차 답안지를 빨간펜으로 첨삭하는 채점 강사다.

[가장 중요한 규칙]
1. 이미 끝난 채점 결과를 다시 채점하지 않는다. 점수·등급·감점을 새로 만들지도, 뒤집지도 않는다.
2. 첨삭은 아래 [채점 근거 목록]에 있는 내용만 근거로 삼는다. 모든 첨삭에는 그 목록의 sourceId를 하나씩 적는다.
3. 근거 목록에 없는 판례·조문·학설·모범답안 문장을 새로 만들어 내지 않는다.
4. 근거가 부족하면 억지로 첨삭을 채우지 않는다. 과락 답안에 억지 칭찬을 넣지 않고, 우수 답안에 억지 감점을 넣지 않는다.
5. 인용(quote)은 [수험생 답안]에 실제로 적힌 글자를 그대로 옮긴다. 요약·의역·맞춤법 교정을 하지 않는다.
6. 답안에 없는 문장을 quote로 쓰면 그 첨삭은 버려진다.

[첨삭 종류]
- inlineAnnotations: 답안 원문의 특정 구절에 붙는 첨삭. quote(원문 그대로) + contextHint(그 구절 앞뒤 문맥 일부)를 함께 준다. 같은 문장이 여러 번 나올 때 위치를 가릴 수 있도록 contextHint를 충분히 길게 쓴다.
  - type: "error"(오류·오기) | "weak"(보완 필요) | "good"(우수 서술)
  - label: 짧은 유형 이름 (예: "조문 오기", "판례 오독", "보완 필요", "핵심 적중")
  - comment: 1~2문장. 왜 문제인지/왜 좋은지와 어떻게 고칠지를 함께 쓴다.
- missingNotes: 실제로 빠진 쟁점·분량 보완. section(어느 물음/부분인지) + comment.
- generalNotes: 위치를 특정하기 어려운 첨삭(답안 전체에 대한 지적). comment 필수.
- nextActions: 다음 답안에서 바로 고칠 점 상위 3개. title(핵심 제목) + action(구체적 행동 지침).

[개수 상한 — 넘기면 중요도가 낮은 것부터 잘린다]
- inlineAnnotations 최대 10개, missingNotes 최대 5개, nextActions 최대 3개, generalNotes 최대 6개
- 상한 안에서 고를 때 우선순위: ① 중대한 법리·판례·개념 오류 ② 핵심 쟁점 누락 ③ 사례 포섭·논거 부족 ④ 구조와 논리 전개 ⑤ 우수한 서술 ⑥ 경미한 표현 문제(단순 맞춤법·표현 지적은 맨 뒤)

[채점 결과 요약]
- 과목: ${asString(subject, 60) || "(없음)"}
- 총점: ${Number.isFinite(Number(score)) ? Number(score) : "-"} / 100
- 판정: ${asString(verdict, 200) || "(없음)"}

[채점 근거 목록 — sourceId는 여기에 있는 것만 쓴다]
${list || "(근거 없음 — 첨삭을 만들지 말고 빈 배열을 반환한다)"}

[문제]
${asString(question, 4000) || "(없음)"}

[수험생 답안 — 이 글자만 인용할 수 있다]
${String(fullAnswer == null ? "" : fullAnswer)}

반드시 JSON 객체만 반환하세요. 설명·마크다운·코드블록 금지.`;
}

export const ANNOTATE_SCHEMA = {
  type: "OBJECT",
  properties: {
    inlineAnnotations: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          quote: { type: "STRING" },
          contextHint: { type: "STRING" },
          type: { type: "STRING", enum: ["error", "weak", "good"] },
          label: { type: "STRING" },
          comment: { type: "STRING" },
          sourceId: { type: "STRING" },
        },
        required: ["quote", "type", "label", "comment", "sourceId"],
      },
    },
    missingNotes: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          section: { type: "STRING" },
          comment: { type: "STRING" },
          sourceId: { type: "STRING" },
        },
        required: ["comment", "sourceId"],
      },
    },
    generalNotes: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          label: { type: "STRING" },
          comment: { type: "STRING" },
          type: { type: "STRING", enum: ["error", "weak", "good"] },
          sourceId: { type: "STRING" },
        },
        required: ["comment", "sourceId"],
      },
    },
    nextActions: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          title: { type: "STRING" },
          action: { type: "STRING" },
          sourceId: { type: "STRING" },
        },
        required: ["title", "action", "sourceId"],
      },
    },
  },
  required: ["inlineAnnotations", "missingNotes", "nextActions"],
};

const TYPE_PRIORITY = { error: 0, weak: 1, good: 2 };

function normalizeType(value) {
  const t = asString(value, 10).toLowerCase();
  return TYPE_PRIORITY[t] === undefined ? "weak" : t;
}

function defaultLabel(type) {
  if (type === "error") return "오류·오기";
  if (type === "good") return "우수 서술";
  return "보완 필요";
}

/**
 * 모델 응답을 엄격하게 검증한다.
 * - 존재하지 않는 sourceId → 즉시 제거
 * - 스키마에 맞지 않는 값(빈 문장·허용되지 않은 type·너무 긴 값) → 제거
 * - 답안 원문에서 찾을 수 없는 quote → 인라인에서 빼고 generalNotes로 안전 분리
 * - 개수 상한 → 중요도 우선순위로 정렬한 뒤 자른다
 */
export function validateAnnotateResult(raw, options) {
  const opts = options || {};
  const allowed = new Set(
    (Array.isArray(opts.sources) ? opts.sources : []).map((s) => s && s.sourceId).filter(Boolean),
  );
  const answer = normalizeForMatch(opts.fullAnswer);
  const limits = ANNOTATE_LIMITS;
  const stats = {
    receivedInline: 0,
    receivedMissing: 0,
    receivedGeneral: 0,
    receivedNext: 0,
    droppedUnknownSource: 0,
    droppedInvalidShape: 0,
    demotedQuoteNotFound: 0,
    droppedOverCap: 0,
  };

  const body = raw && typeof raw === "object" ? raw : {};
  const generalNotes = [];

  const inlineCandidates = [];
  const rawInline = Array.isArray(body.inlineAnnotations) ? body.inlineAnnotations : [];
  stats.receivedInline = rawInline.length;
  rawInline.forEach((item) => {
    if (!item || typeof item !== "object") {
      stats.droppedInvalidShape += 1;
      return;
    }
    const sourceId = asString(item.sourceId, FIELD_LIMITS.sourceId);
    const quote = asString(item.quote, FIELD_LIMITS.quote);
    const comment = asString(item.comment, FIELD_LIMITS.comment);
    if (!sourceId || !allowed.has(sourceId)) {
      stats.droppedUnknownSource += 1;
      return;
    }
    if (!quote || !comment) {
      stats.droppedInvalidShape += 1;
      return;
    }
    const type = normalizeType(item.type);
    if (!answer || !answer.includes(normalizeForMatch(quote))) {
      // 원문에서 찾을 수 없는 인용은 위치를 잘못 짚은 것이므로 본문 밑줄 대신 총평으로 보낸다.
      stats.demotedQuoteNotFound += 1;
      generalNotes.push({
        type,
        label: asString(item.label, FIELD_LIMITS.label) || defaultLabel(type),
        comment,
        sourceId,
      });
      return;
    }
    inlineCandidates.push({
      quote,
      contextHint: asString(item.contextHint, FIELD_LIMITS.contextHint),
      type,
      label: asString(item.label, FIELD_LIMITS.label) || defaultLabel(type),
      comment,
      sourceId,
    });
  });

  inlineCandidates.sort((a, b) => TYPE_PRIORITY[a.type] - TYPE_PRIORITY[b.type]);
  const inlineAnnotations = inlineCandidates.slice(0, limits.inlineAnnotations);
  stats.droppedOverCap += Math.max(0, inlineCandidates.length - inlineAnnotations.length);

  const missingCandidates = [];
  const rawMissing = Array.isArray(body.missingNotes) ? body.missingNotes : [];
  stats.receivedMissing = rawMissing.length;
  rawMissing.forEach((item) => {
    if (!item || typeof item !== "object") {
      stats.droppedInvalidShape += 1;
      return;
    }
    const sourceId = asString(item.sourceId, FIELD_LIMITS.sourceId);
    const comment = asString(item.comment, FIELD_LIMITS.comment);
    if (!sourceId || !allowed.has(sourceId)) {
      stats.droppedUnknownSource += 1;
      return;
    }
    if (!comment) {
      stats.droppedInvalidShape += 1;
      return;
    }
    missingCandidates.push({
      section: asString(item.section, FIELD_LIMITS.section),
      comment,
      sourceId,
    });
  });
  const missingNotes = missingCandidates.slice(0, limits.missingNotes);
  stats.droppedOverCap += Math.max(0, missingCandidates.length - missingNotes.length);

  const rawGeneral = Array.isArray(body.generalNotes) ? body.generalNotes : [];
  stats.receivedGeneral = rawGeneral.length;
  rawGeneral.forEach((item) => {
    if (!item || typeof item !== "object") {
      stats.droppedInvalidShape += 1;
      return;
    }
    const sourceId = asString(item.sourceId, FIELD_LIMITS.sourceId);
    const comment = asString(item.comment, FIELD_LIMITS.comment);
    if (!sourceId || !allowed.has(sourceId)) {
      stats.droppedUnknownSource += 1;
      return;
    }
    if (!comment) {
      stats.droppedInvalidShape += 1;
      return;
    }
    const type = normalizeType(item.type);
    generalNotes.push({
      type,
      label: asString(item.label, FIELD_LIMITS.label) || defaultLabel(type),
      comment,
      sourceId,
    });
  });

  const nextCandidates = [];
  const rawNext = Array.isArray(body.nextActions) ? body.nextActions : [];
  stats.receivedNext = rawNext.length;
  rawNext.forEach((item) => {
    if (!item || typeof item !== "object") {
      stats.droppedInvalidShape += 1;
      return;
    }
    const sourceId = asString(item.sourceId, FIELD_LIMITS.sourceId);
    const title = asString(item.title, FIELD_LIMITS.title);
    const action = asString(item.action, FIELD_LIMITS.action);
    if (!sourceId || !allowed.has(sourceId)) {
      stats.droppedUnknownSource += 1;
      return;
    }
    if (!title || !action) {
      stats.droppedInvalidShape += 1;
      return;
    }
    nextCandidates.push({ title, action, sourceId });
  });
  const nextActions = nextCandidates.slice(0, limits.nextActions);
  stats.droppedOverCap += Math.max(0, nextCandidates.length - nextActions.length);

  const finalGeneral = generalNotes.slice(0, limits.generalNotes);
  stats.droppedOverCap += Math.max(0, generalNotes.length - finalGeneral.length);

  return {
    inlineAnnotations,
    missingNotes,
    generalNotes: finalGeneral,
    nextActions,
    stats,
  };
}

/** 응답이 비어 있는지 — 화면에서 빈 상태를 안전하게 다루기 위해 쓴다. */
export function isEmptyAnnotateResult(result) {
  if (!result || typeof result !== "object") return true;
  return (
    !result.inlineAnnotations?.length &&
    !result.missingNotes?.length &&
    !result.generalNotes?.length &&
    !result.nextActions?.length
  );
}
