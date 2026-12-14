/**
 * POST /api/precheck (1단계 · 투트랙 사전 검증 통합 라우트)
 *
 * Vercel Hobby 플랜은 배포당 서버리스 함수 12개까지만 허용한다.
 * 기존 라우트 11개 + 신규 2개(check-rubric, verify-law)는 13개가 되어 빌드가 실패하므로,
 * 두 사전 검증 라우트를 하나의 파일로 합치고 `?track=rubric|law`(또는 body.track)로 분기한다.
 *
 * - track=rubric (트랙 A): 문제 + 기본 모범답안/배점 + 강사 채점평(rubric)에서
 *   핵심 쟁점·필수 판례 법리(및 판례 내 숫자·요건)·소문항 배점을 추출해 학생 답안과 1:1 대조한다.
 * - track=law (트랙 B): 학생 답안에 인용된 법령 조문·항/호·숫자(기한·일수·비율 등)를
 *   법제처 공식 OPEN LAW MCP `verify_citations`로 원문 대조한다.
 *
 * 두 트랙은 프론트에서 병렬로 각각 호출하므로 동작·응답 형태는 기존 라우트와 동일하다.
 */

import {
  FAST_MODEL,
  setCors,
  sendJson,
  readJsonBody,
  truncateText,
  callGeminiWithFallback,
} from "./_gemini.js";
import { verifyLawCitationsViaMcp } from "./_law_mcp.js";

// 고품질 180초 모드 — 입력 허용 분량 확대(vercel.json maxDuration 180)
const MAX_QUESTION = 8000;
const MAX_RUBRIC = 28000;
const MAX_ANSWER = 16000;

// 호출당 타임아웃 / 단계 총 예산
const RUBRIC_CALL_TIMEOUT_MS = 45000;
const RUBRIC_TOTAL_BUDGET_MS = 110000;
const LAW_MCP_TIMEOUT_MS = 15000;

// 트랙 A thinkingBudget (환경변수로 조절 가능)
const RUBRIC_THINKING_BUDGET =
  Number(process.env.GEMINI_THINKING_BUDGET_TRACK_A) || 1024;

/* ───────────────────────── 트랙 A: 기준표 쟁점·판례 대조 ───────────────────────── */

function buildRubricCheckSchema() {
  return {
    type: "OBJECT",
    properties: {
      summary: { type: "STRING" },
      items: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            category: {
              type: "STRING",
              enum: ["issue", "precedent", "structure"],
            },
            title: { type: "STRING" },
            status: {
              type: "STRING",
              enum: ["matched", "partial", "missing", "incorrect"],
            },
            note: { type: "STRING" },
          },
          required: ["category", "title", "status", "note"],
        },
      },
      missingIssues: { type: "ARRAY", items: { type: "STRING" } },
      missingPrecedents: { type: "ARRAY", items: { type: "STRING" } },
    },
    required: ["summary", "items", "missingIssues", "missingPrecedents"],
  };
}

function buildRubricCheckPrompt({ subject, question, rubric, fullAnswer }) {
  return `
역할: 공인노무사 2차 서술형 시험의 [1단계 사전 검증관]이다.
목표: 아래 [채점 기준표(모범답안·배점·강사 채점평)]에서 핵심 쟁점, 필수 판례 법리(판례 속 핵심 키워드·숫자·요건 포함), 소문항 배점/구성 요구사항을 최대 10개 항목으로 뽑아 [학생 답안]과 1:1 대조한다.

규칙:
1) 반드시 [채점 기준표]에 실제로 명시된 쟁점·판례·요건만 체크리스트로 만든다.
2) 판례는 사건번호가 없더라도 핵심 법리·판단기준·숫자·요건이 맞게 서술됐는지 판단한다. 숫자나 요건이 틀렸으면 status를 "incorrect"로 표기한다.
3) status 기준:
   - matched: 핵심 내용이 정확히 서술됨
   - partial: 언급은 있으나 요건·논거·포섭이 부족함
   - missing: 답안에 아예 누락됨
   - incorrect: 법리·요건·숫자를 틀리게 서술함
4) note는 각 항목당 1문장(60자 이내)으로 간결하게 적는다.
5) summary는 1~2문장으로 핵심 누락과 충족 현황만 요약한다.

[과목]
${subject}

[문제]
${question}

[채점 기준표 — 모범답안·배점 및 강사 채점평]
${rubric}

[학생 답안]
${fullAnswer || "미작성"}

반드시 JSON 객체만 반환하세요.
`.trim();
}

async function handleRubricTrack(res, body) {
  const subject = String(body?.subject || "").trim();
  const question = truncateText(body?.question, MAX_QUESTION).trim();
  const rubric = truncateText(body?.rubric, MAX_RUBRIC).trim();
  const fullAnswer = truncateText(body?.fullAnswer, MAX_ANSWER).trim();

  if (!subject || !question) {
    return sendJson(res, 400, {
      message: "Missing required fields: subject, question",
    });
  }

  if (!rubric) {
    return sendJson(res, 200, {
      checked: false,
      skipped: true,
      skipReason: "no_rubric",
      summary: "등록된 모범답안·강사 채점평이 없어 기준표 대조를 생략했습니다.",
      items: [],
      missingIssues: [],
      missingPrecedents: [],
      usedModel: null,
      elapsedMs: 0,
    });
  }

  const prompt = buildRubricCheckPrompt({
    subject,
    question,
    rubric,
    fullAnswer,
  });
  const schema = buildRubricCheckSchema();

  const { data, usedModel, elapsedMs, fallbackUsed, attempts } =
    await callGeminiWithFallback({
      prompt,
      schema,
      model: FAST_MODEL,
      timeoutMs: RUBRIC_CALL_TIMEOUT_MS,
      maxTotalMs: RUBRIC_TOTAL_BUDGET_MS,
      thinkingBudget: RUBRIC_THINKING_BUDGET,
    });

  const items = Array.isArray(data?.items) ? data.items.slice(0, 10) : [];
  const missingIssues = Array.isArray(data?.missingIssues)
    ? data.missingIssues.filter((x) => typeof x === "string").slice(0, 6)
    : [];
  const missingPrecedents = Array.isArray(data?.missingPrecedents)
    ? data.missingPrecedents.filter((x) => typeof x === "string").slice(0, 6)
    : [];

  return sendJson(res, 200, {
    checked: true,
    skipped: false,
    skipReason: "",
    summary: String(data?.summary || "").trim().slice(0, 400),
    items,
    missingIssues,
    missingPrecedents,
    usedModel,
    fallbackUsed,
    attempts,
    elapsedMs,
  });
}

/* ───────────────────────── 트랙 B: 법제처 조문 원문 대조 ───────────────────────── */

async function handleLawTrack(res, body) {
  const fullAnswer = truncateText(body?.fullAnswer, MAX_ANSWER).trim();

  if (!fullAnswer) {
    return sendJson(res, 200, {
      ok: true,
      checked: false,
      skipped: true,
      skipReason: "empty_answer",
      items: [],
      errorCount: 0,
      validCount: 0,
      rawReport: "",
      elapsedMs: 0,
    });
  }

  const result = await verifyLawCitationsViaMcp(fullAnswer, {
    timeoutMs: LAW_MCP_TIMEOUT_MS,
  });

  return sendJson(res, 200, result);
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

  const track = String(
    req.query?.track || req.query?.mode || "",
  )
    .toLowerCase()
    .trim();

  let body = {};
  try {
    body = (await readJsonBody(req)) || {};
  } catch (e) {
    return sendJson(res, 400, {
      message: String(e?.message || "Invalid JSON body"),
    });
  }

  const effectiveTrack =
    track || String(body?.track || "rubric").toLowerCase().trim();

  if (effectiveTrack === "law" || effectiveTrack === "verify-law") {
    try {
      return await handleLawTrack(res, body);
    } catch (e) {
      console.error("[precheck:law] failed:", e?.stack || e);
      return sendJson(res, 200, {
        ok: false,
        checked: false,
        skipped: true,
        skipReason: String(e?.message || "verify_law_error").slice(0, 140),
        items: [],
        errorCount: 0,
        validCount: 0,
        rawReport: "",
        elapsedMs: 0,
      });
    }
  }

  try {
    return await handleRubricTrack(res, body);
  } catch (e) {
    console.error(
      "[precheck:rubric] failed:",
      String(e?.message || e).slice(0, 300),
      "status=",
      e?.statusCode,
      "attempts=",
      JSON.stringify(e?.attempts || []),
    );
    return sendJson(res, 200, {
      checked: false,
      skipped: true,
      skipReason: String(e?.message || "check_rubric_error").slice(0, 160),
      summary: "사전 기준표 대조가 지연되어 최종 채점 단계에서 직접 비교합니다.",
      items: [],
      missingIssues: [],
      missingPrecedents: [],
      usedModel: null,
      elapsedMs: 0,
    });
  }
}
