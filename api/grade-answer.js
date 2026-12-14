/**
 * POST /api/grade-answer (2단계 · 최종 채점)
 *
 * - 채점 근거: ① 문제·기본 모범답안/배점, ② 강사 채점평(PDF/텍스트), ③ 1단계 사전 검증 결과(트랙 A 기준표 대조 + 트랙 B 법제처 MCP 조문 대조)
 * - 기존 플래시카드(materials) 강제 인용 차단 로직 제거
 * - 입력/출력 다이어트 + 22초 AbortController 타임아웃 + 폴백 모델 자동 전환 + usedModel 반환
 */

import {
  PRIMARY_MODEL,
  FALLBACK_MODEL,
  setCors,
  sendJson,
  safeInt,
  clamp,
  truncateText,
  readJsonBody,
  callGeminiWithFallback,
} from "./_gemini.js";

const MAX_QUESTION = 4000;
const MAX_RUBRIC = 14000;
const MAX_FULL_ANSWER = 8000;
const MAX_REQUEST_BODY_BYTES = 2_000_000;

function normalizeCoreScores(result) {
  const details =
    result && typeof result === "object" ? result.details || {} : {};
  const next3 = result && typeof result === "object" ? result.next3 : [];

  const issue = clamp(safeInt(details.issue, 0), 0, 25);
  const law = clamp(safeInt(details.law, 0), 0, 30);
  const logic = clamp(safeInt(details.logic, 0), 0, 25);
  const conclusion = clamp(safeInt(details.conclusion, 0), 0, 10);
  const format = clamp(safeInt(details.format, 0), 0, 10);
  const computedSum = issue + law + logic + conclusion + format;
  const rawScore = safeInt(result?.score, computedSum);
  const score = clamp(
    Math.abs(rawScore - computedSum) <= 2 ? rawScore : computedSum,
    0,
    100,
  );

  return {
    score,
    maxScore: 100,
    details: { issue, law, logic, conclusion, format },
    feedback: typeof result?.feedback === "string" ? result.feedback.trim() : "",
    good: typeof result?.good === "string" ? result.good.trim() : "",
    missing: typeof result?.missing === "string" ? result.missing.trim() : "",
    advice: typeof result?.advice === "string" ? result.advice.trim() : "",
    next3: Array.isArray(next3)
      ? next3.filter((x) => typeof x === "string").slice(0, 3)
      : [],
  };
}

function formatRubricCheckForPrompt(rubricCheck) {
  if (!rubricCheck || !rubricCheck.checked) {
    return "[사전 기준표 대조 미실시 — 아래 채점 기준표를 직접 참고하여 채점할 것]";
  }
  const lines = [];
  if (rubricCheck.summary) lines.push(`요약: ${rubricCheck.summary}`);
  if (Array.isArray(rubricCheck.items) && rubricCheck.items.length > 0) {
    for (const it of rubricCheck.items.slice(0, 10)) {
      lines.push(
        `- [${it.category}/${it.status}] ${it.title}: ${it.note || ""}`,
      );
    }
  }
  if (
    Array.isArray(rubricCheck.missingIssues) &&
    rubricCheck.missingIssues.length > 0
  ) {
    lines.push(`누락 쟁점: ${rubricCheck.missingIssues.join(", ")}`);
  }
  if (
    Array.isArray(rubricCheck.missingPrecedents) &&
    rubricCheck.missingPrecedents.length > 0
  ) {
    lines.push(`누락 판례: ${rubricCheck.missingPrecedents.join(", ")}`);
  }
  return truncateText(lines.join("\n"), 3000);
}

function formatLawVerificationForPrompt(lawVerification) {
  if (!lawVerification || !lawVerification.checked) {
    if (lawVerification?.skipReason === "no_law_citations_found") {
      return "[학생 답안에 법령 조문 인용이 감지되지 않음 — 필요한 조문 누락 여부를 채점 기준표와 비교하여 법적근거(law) 점수에 반영할 것]";
    }
    return "[법제처 원문 자동 대조 생략됨]";
  }
  const lines = [
    `대조 요약: 일치 ${lawVerification.validCount || 0}건 / 오류·미존재 ${lawVerification.errorCount || 0}건`,
  ];
  if (Array.isArray(lawVerification.items) && lawVerification.items.length > 0) {
    for (const it of lawVerification.items.slice(0, 15)) {
      lines.push(`- [${it.status}] ${it.citation}: ${it.detail}`);
    }
  } else if (lawVerification.rawReport) {
    lines.push(truncateText(lawVerification.rawReport, 2000));
  }
  return truncateText(lines.join("\n"), 2500);
}

function buildSchema() {
  return {
    type: "OBJECT",
    properties: {
      score: { type: "INTEGER" },
      verdict: { type: "STRING" },
      deductions: { type: "ARRAY", items: { type: "STRING" } },
      details: {
        type: "OBJECT",
        properties: {
          issue: { type: "INTEGER" },
          law: { type: "INTEGER" },
          logic: { type: "INTEGER" },
          conclusion: { type: "INTEGER" },
          format: { type: "INTEGER" },
        },
        required: ["issue", "law", "logic", "conclusion", "format"],
      },
      feedback: { type: "STRING" },
      good: { type: "STRING" },
      missing: { type: "STRING" },
      advice: { type: "STRING" },
      next3: { type: "ARRAY", items: { type: "STRING" } },
    },
    required: [
      "score",
      "verdict",
      "deductions",
      "details",
      "feedback",
      "good",
      "missing",
      "advice",
      "next3",
    ],
  };
}

function buildPrompt({
  subject,
  question,
  rubric,
  fullAnswer,
  rubricCheckBlock,
  lawVerificationBlock,
}) {
  return `
역할: 공인노무사 2차 서술형 시험의 최종 채점관이다.

채점 원칙:
1) 채점 근거는 반드시 [채점 기준표(모범답안·배점·강사 채점평)]와 [1단계 사전 검증 결과]를 우선 반영한다.
2) [1단계 트랙 A — 쟁점·판례 대조]에서 누락(missing)·오류(incorrect)로 지적된 쟁점과 판례 법리는 쟁점(issue)과 논리(logic) 점수 및 deductions에 정확히 반영한다.
3) [1단계 트랙 B — 법제처 원문 대조]에서 오류·미존재(error)로 표시된 조문 번호·숫자는 법적근거(law)에서 감점하고 deductions에 틀린 조문을 명시한다.
4) 소문항 배점표, 답안 분량 적정성, 목차 체계(Ⅰ. → 1. → (1))와 사안의 포섭 완성도를 형식(format)과 논리(logic)에 반영한다.
5) 출력은 간결하게 압축한다: feedback·good·missing·advice는 각 2~3문장, deductions는 핵심 3~5개, next3는 실행 과제 3개.

점수 배점 (만점 100, details 합계 = score):
- issue(쟁점 파악): 0~25
- law(법적 근거·조문·판례): 0~30
- logic(논리 전개·사안 포섭): 0~25
- conclusion(결론 명확성): 0~10
- format(형식·목차·분량): 0~10

[과목]
${subject}

[문제]
${question}

[채점 기준표 — 기본 모범답안/배점 및 강사 채점평]
${rubric || "[등록된 기준표 없음]"}

[1단계 트랙 A — 쟁점·판례 사전 대조 결과]
${rubricCheckBlock}

[1단계 트랙 B — 법제처 MCP 조문·숫자 원문 대조 결과]
${lawVerificationBlock}

[학생 답안]
${fullAnswer || "미작성"}

반드시 JSON 객체만 반환하세요. 설명·마크다운·코드블록 금지.
`.trim();
}

export default async function handler(req, res) {
  setCors(res);

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== "POST") {
    return sendJson(res, 405, { message: "Method Not Allowed" });
  }

  try {
    const body = await readJsonBody(req);
    const bodyBytes = Buffer.byteLength(JSON.stringify(body || {}), "utf8");
    if (bodyBytes > MAX_REQUEST_BODY_BYTES) {
      return sendJson(res, 413, {
        message: `요청 본문이 너무 큽니다 (${Math.round(bodyBytes / 1024)}KB). 채점 기준표나 답안 분량을 줄여 주세요.`,
      });
    }

    const subject = String(body?.subject || "").trim();
    const question = truncateText(body?.question, MAX_QUESTION).trim();
    const rubric = truncateText(body?.rubric, MAX_RUBRIC).trim();
    const fullAnswer = truncateText(body?.fullAnswer, MAX_FULL_ANSWER).trim();

    if (!subject || !question) {
      return sendJson(res, 400, {
        message: "Missing required fields: subject, question",
      });
    }

    const rubricCheck =
      body?.rubricCheck && typeof body.rubricCheck === "object"
        ? body.rubricCheck
        : null;
    const lawVerification =
      body?.lawVerification && typeof body.lawVerification === "object"
        ? body.lawVerification
        : null;

    const prompt = buildPrompt({
      subject,
      question,
      rubric,
      fullAnswer,
      rubricCheckBlock: formatRubricCheckForPrompt(rubricCheck),
      lawVerificationBlock: formatLawVerificationForPrompt(lawVerification),
    });

    const { data: raw, usedModel, elapsedMs, fallbackUsed } =
      await callGeminiWithFallback({
        prompt,
        schema: buildSchema(),
        model: PRIMARY_MODEL,
        fallbackModel: FALLBACK_MODEL,
        timeoutMs: 22000,
        maxTotalMs: 48000,
      });

    const core = normalizeCoreScores(raw);
    const deductions = Array.isArray(raw?.deductions)
      ? raw.deductions.filter((x) => typeof x === "string").slice(0, 5)
      : [];

    const hasRubricOrLaw = Boolean(rubric || lawVerification?.checked);

    return sendJson(res, 200, {
      ...core,
      verdict: String(raw?.verdict || "").trim().slice(0, 400),
      deductions,
      citations: [],
      insufficientGrounding: false,
      partialGrounding: !hasRubricOrLaw,
      groundingStrength: hasRubricOrLaw ? "full" : "partial",
      groundingReason: "",
      groundingReasonType: hasRubricOrLaw
        ? "rubric_and_law_mcp"
        : "question_only",
      usedModel,
      fallbackUsed,
      elapsedMs,
      rubricCheck,
      lawVerification,
    });
  } catch (e) {
    console.error("[grade-answer] failed:", e?.stack || e);
    const status =
      typeof e?.statusCode === "number"
        ? e.statusCode
        : String(e?.message || "").includes("429")
          ? 429
          : 500;
    let message = e?.message || "Server error";
    if (status === 429) {
      message = "무료 API 호출 한도를 초과했습니다. 잠시 후 시도해주세요.";
    } else if (status === 504) {
      message =
        "채점 AI 응답이 지연되어 시간 초과되었습니다. 작성하신 답안은 그대로 남아 있으니 잠시 후 다시 제출해 주세요.";
    } else if (status === 502) {
      message =
        "채점 AI 서버가 응답하지 못했습니다. 잠시 후 다시 시도해 주세요.";
    }
    return sendJson(res, status, { message });
  }
}
