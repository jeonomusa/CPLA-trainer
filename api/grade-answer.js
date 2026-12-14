/**
 * POST /api/grade-answer (2단계 · 최종 채점)
 *
 * - 채점 근거: ① 문제·기본 모범답안/배점, ② 강사 채점평(PDF/텍스트), ③ 1단계 사전 검증 결과(트랙 A 기준표 대조 + 트랙 B 법제처 MCP 조문 대조)
 * - 기존 플래시카드(materials) 강제 인용 차단 로직 제거
 * - 입력/출력 다이어트 + 22초 AbortController 타임아웃 + 폴백 모델 자동 전환 + usedModel 반환
 */

import {
  PRIMARY_MODEL,
  setCors,
  sendJson,
  safeInt,
  clamp,
  truncateText,
  readJsonBody,
  callGeminiWithFallback,
} from "./_gemini.js";
import { isNonLawSubject } from "./_subject.js";

// 고품질 180초 모드 — 입력 허용 분량 확대(vercel.json maxDuration 180)
const MAX_QUESTION = 8000;
const MAX_RUBRIC = 28000;
const MAX_FULL_ANSWER = 16000;
const MAX_REQUEST_BODY_BYTES = 2_000_000;

// 최종 채점 호출당 타임아웃 / 단계 총 예산
const GRADE_CALL_TIMEOUT_MS = 60000;
const GRADE_TOTAL_BUDGET_MS = 150000;

// 최종 채점 thinkingBudget (환경변수 GEMINI_THINKING_BUDGET로 조절 가능)
const GRADE_THINKING_BUDGET = Number(process.env.GEMINI_THINKING_BUDGET) || 2048;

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
    if (lawVerification?.skipReason === "non_law_subject") {
      return "[법제처 원문 대조 생략 — 인사노무관리 등 경영학 계열 과목이다. 조문·판례 대조는 하지 않았고, 조문을 쓰지 않았다는 사실은 감점 사유가 아니다]";
    }
    if (lawVerification?.skipReason === "no_law_citations_found") {
      return "[학생 답안에 법령 조문 인용이 감지되지 않음 — 필요한 조문 누락 여부를 채점 기준표와 비교하여 법적근거(law) 점수에 반영할 것]";
    }
    return "[법제처 원문 자동 대조 생략됨]";
  }
  const allItems = Array.isArray(lawVerification.items) ? lawVerification.items : [];
  // 숫자 잡음(목차·항·호 번호나 무관한 한 자리 숫자)은 감점 사유에서 뺀다.
  const noiseItems = allItems.filter((it) => it && it.noise === true);
  const items = allItems.filter((it) => !it || it.noise !== true);
  const lines = [
    `대조 요약: 일치 ${lawVerification.validCount || 0}건 / 오류·미존재 ${lawVerification.errorCount || 0}건`,
  ];
  if (items.length > 0) {
    for (const it of items.slice(0, 15)) {
      lines.push(`- [${it.status}] ${it.citation}: ${it.detail}`);
    }
  } else if (lawVerification.rawReport) {
    lines.push(truncateText(lawVerification.rawReport, 2000));
  } else {
    lines.push(
      "[법령명이 붙은 조문 인용을 찾지 못했습니다. 답안의 약칭 인용은 정식 법령명 인용과 동일하게 보고, 기준표 대조로만 판단할 것]",
    );
  }
  if (noiseItems.length > 0) {
    lines.push(
      `[참고 — 감점 제외] 숫자 잡음 ${noiseItems.length}건은 목차·항·호 번호나 무관한 한 자리 숫자 대조로 생긴 것으로, 오인용이 아니다. 감점·deductions에 넣지 마라.`,
    );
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
  // 인사노무관리 등 경영학 계열 과목은 법령·판례가 아니라 이론·학자·모형·제도·사례 적용으로 채점한다.
  const nonLaw = isNonLawSubject(subject);
  const trackAStep = nonLaw
    ? "2) [1단계 트랙 A — 쟁점·이론·제도 대조]에서 누락(missing)·오류(incorrect)로 지적된 이론·학자·모형·인사제도는 쟁점(issue)과 이론·제도 근거(law) 점수 및 deductions에 정확히 반영한다."
    : "2) [1단계 트랙 A — 쟁점·판례 대조]에서 누락(missing)·오류(incorrect)로 지적된 쟁점과 판례 법리는 쟁점(issue)과 논리(logic) 점수 및 deductions에 정확히 반영한다.";
  const trackBStep = nonLaw
    ? "3) 이 과목은 인사노무관리 등 경영학 계열 과목이므로 트랙 B(법제처 조문 대조)는 생략되었다. 법령 조문·판례를 쓰지 않았다는 사실 자체는 감점 사유가 아니다."
    : "3) [1단계 트랙 B — 법제처 원문 대조]에서 오류·미존재(error)로 표시된 조문 번호·숫자는 법적근거(law)에서 감점하고 deductions에 틀린 조문을 명시한다. '참고(감점 제외)'로 표시된 숫자 잡음은 감점 사유가 아니다.";
  const nonLawRule = nonLaw
    ? "\n- 인사노무관리 등 경영학 과목에서 법령 조문이나 판례를 쓰지 않았다는 이유로 감점하지 말 것."
    : "";
  const lawMaxLine = nonLaw
    ? "- law(이론·제도 근거: 이론적 근거·핵심 학자·모형·인사제도): 0~30"
    : "- law(법적 근거·조문·판례): 0~30";
  const deductionBlock = nonLaw
    ? `[차감 기준 — 모범답안 대비]
- 채점 기준표의 모범답안·강사 채점평과 비교해 ① 핵심 이론·학자·모형 명칭 및 그 내용(구성요소) 누락 ② 제도별 장단점·한계 비교 부족 ③ 제시된 기업/사례 상황과의 연결(사례 적용) 구체성 부족이 있으면 해당 영역에서 2~4점씩 엄격히 차감하고, 빠진 내용을 deductions에 적는다.
- 법령 조문·판례를 쓰지 않았다는 사실, 조문 대조가 생략되었다는 사실은 감점 사유로 삼지 않는다.
- 위 눈금에 맞춰 점수를 낮추되, 트랙 A '충족'으로 확인된 이론·제도 항목을 오답으로 뒤집어 감점하는 것은 금지한다.`
    : `[차감 기준 — 모범답안 대비]
- 채점 기준표의 모범답안·강사 채점평과 비교해 ① 학설 대립(각 설의 근거와 취사선택 이유) ② 판례의 핵심 판시 문구(필요하면 종전 태도·전원합의체 변경) ③ 개정법/종전 판례·구법 대비 ④ 사안 포섭의 구체성(사안 사실을 조문·법리에 하나씩 대응)이 빠지거나 부실하면 해당 영역에서 2~4점씩 엄격히 차감하고, 빠진 내용을 deductions에 적는다.
- 위 눈금에 맞춰 점수를 낮추되, 트랙 A '충족'·트랙 B '일치'로 확인된 항목을 오답으로 뒤집어 감점하는 것은 기존대로 금지한다.`;

  return `
역할: 공인노무사 2차 서술형 시험의 최종 채점관이다.

채점 원칙:
1) 채점 근거는 반드시 [채점 기준표(모범답안·배점·강사 채점평)]와 [1단계 사전 검증 결과]를 우선 반영한다.
${trackAStep}
${trackBStep}
4) 소문항 배점표, 답안 분량 적정성, 목차 체계(Ⅰ. → 1. → (1))와 사안의 포섭 완성도를 형식(format)과 논리(logic)에 반영한다.
5) 점수와 등급은 아래 [실전 채점 눈금]·[차감 기준]·[verdict 등급 기준]을 그대로 따른다. '오류 없음'은 만점 이유가 아니며, 모범답안 대비 부족분을 반영한 뒤의 점수여야 한다.
6) 출력은 간결하게 압축한다: feedback·good·missing·advice는 각 2~3문장, deductions는 핵심 3~5개, next3는 실행 과제 3개.

[절대 규칙 — 사전 검증 결과 뒤집기 금지]
- 트랙 A에서 'matched(충족)'로 확인된 쟁점·판례·조문과 트랙 B에서 'valid(일치)'로 확인된 조문을 임의로 '오인용'이라며 뒤집어 감점하지 마라.
- 채점 기준표에 명시된 법령명·조문 번호(예: 노조법 제82조)를 다른 법률(예: 근로기준법 제28조)로 혼동해 감점하지 마라. 조문 번호는 기준표에 적힌 그대로를 기준으로 판단한다.
- 감점은 트랙 A/B가 'missing(누락)'·'partial(부분)'·'incorrect(오류)'·'error(틀림/미존재)'로 표시한 항목과, 기준표에 있는데 답안에 없는 내용에만 적용한다.
- 트랙 B 결과가 생략되었더라도 답안에 적힌 조문을 임의로 다른 조문으로 바꿔 읽지 마라.
- 수험 표준 법령 약칭(민소법 = 민사소송법, 민집법 = 민사집행법, 노조법 = 노동조합 및 노동관계조정법, 근기법 = 근로기준법, 행소법 = 행정소송법, 행심법 = 행정심판법, 행절법 = 행정절차법, 산재법 = 산업재해보상보험법, 근퇴법 = 근로자퇴직급여 보장법, 기간제법·파견법·남녀고용평등법 등)의 사용 자체는 절대 감점 사유로 삼지 마라. 약칭은 정식 법령명과 동일한 인용으로 보고, 조문 번호와 내용이 맞으면 법적근거(law)·형식(format) 점수를 깎지 말며 deductions·missing·advice에도 이를 문제로 적지 마라. 조문 번호가 틀렸거나 원문과 내용이 다른 경우에만 감점한다.${nonLawRule}

점수 배점 (만점 100, details 합계 = score):
- issue(쟁점 파악): 0~25
${lawMaxLine}
- logic(논리 전개·사안 포섭): 0~25
- conclusion(결론 명확성): 0~10
- format(형식·목차·분량): 0~10

[실전 채점 눈금 — 공인노무사 2차(GS-3기) 실제 척도]
- 이 시험은 '틀린 내용이 없으면 만점 근처'를 주는 시험이 아니다. 오류가 없더라도 모범답안과 비교해 빠진 논거·판시 문구·포섭이 있으면 그만큼 깎인다. 따라서 "틀린 내용이 없다"는 이유만으로 각 영역에 만점 근접 점수를 주거나 총점 90점대를 주지 마라.
- 90점 이상: 모범답안과 사실상 동일한 경우에만 가능(사실상 금지).
- 80점 이상: 극히 예외적이다. 모범답안 수준의 학설 대립·판례 핵심 문구·조문 항/호·사안 포섭이 모두 빈틈없이 들어간 경우에만 부여한다.
- 72~78점(실전 최고답안 수준): 핵심 쟁점·조문·판례를 대부분 정확히 썼으나 모범답안 대비 일부 학설 논거, 종전 판례/구법 대비, 사안 포섭의 밀도가 다소 부족한 최상위 답안. 영역별 참고: issue 18~20, law 22~24, logic 17~20, conclusion 7~8, format 7~8.
- 62~68점(합격권 우수 답안): 주요 쟁점은 맞췄으나 세부 쟁점·판례 문구의 정확도·포섭이 평이한 경우.
- 50~59점(평균권): 기본 쟁점은 언급했으나 쟁점 누락·일반론 부실·포섭 미흡.
- 45점 이하(미달·과락권): 핵심 쟁점 다수 누락, 조문 오기, 분량 현저 부족.
- 구간 사이의 점수(69~71, 79~81 등)는 인접 상위 구간의 내용 요건을 실제로 충족할 때만 주고, 판단이 갈리면 낮은 구간의 상한으로 둔다.
- details 5개 영역의 합이 score와 정확히 같도록 맞춘다.

${deductionBlock}

[verdict 등급 기준 — verdict는 아래 등급명으로 시작하고 한 줄 사유를 덧붙인다]
- 72점 이상: 최상위(S)
- 62~71점: 합격권(A)
- 52~61점: 보통(B)
- 45~51점: 보완 필요(C)
- 45점 미만: 재학습 필요(D)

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

    const { data: raw, usedModel, elapsedMs, fallbackUsed, attempts } =
      await callGeminiWithFallback({
        prompt,
        schema: buildSchema(),
        model: PRIMARY_MODEL,
        timeoutMs: GRADE_CALL_TIMEOUT_MS,
        maxTotalMs: GRADE_TOTAL_BUDGET_MS,
        thinkingBudget: GRADE_THINKING_BUDGET,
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
      attempts,
      elapsedMs,
      rubricCheck,
      lawVerification,
    });
  } catch (e) {
    console.error(
      "[grade-answer] failed:",
      String(e?.message || e).slice(0, 300),
      "status=",
      e?.statusCode,
      "attempts=",
      JSON.stringify(e?.attempts || []),
    );
    const status =
      typeof e?.statusCode === "number"
        ? e.statusCode
        : String(e?.message || "").includes("429")
          ? 429
          : 500;
    let message = e?.message || "Server error";
    if (status === 429) {
      message = "무료 API 호출 한도를 초과했습니다. 잠시 후 시도해주세요.";
    } else if (status === 503) {
      message =
        "AI 서버가 일시적으로 혼잡합니다. 답안은 유지되어 있으니 잠시 후 다시 제출해 주세요.";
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
