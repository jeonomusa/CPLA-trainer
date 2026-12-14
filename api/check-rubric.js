/**
 * POST /api/check-rubric (1단계 · 트랙 A)
 *
 * 문제 + 기본 모범답안/배점 + 강사 채점평(rubric)에서
 * 핵심 쟁점·필수 판례 법리(및 판례 내 숫자·요건)·소문항 배점을 추출해
 * 학생 답안과 1:1 대조한다.
 */

import {
  FAST_MODEL,
  FALLBACK_MODEL,
  setCors,
  sendJson,
  readJsonBody,
  truncateText,
  callGeminiWithFallback,
} from "./_gemini.js";

const MAX_QUESTION = 4000;
const MAX_RUBRIC = 14000;
const MAX_ANSWER = 8000;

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

    const { data, usedModel, elapsedMs, fallbackUsed } =
      await callGeminiWithFallback({
        prompt,
        schema,
        model: FAST_MODEL,
        fallbackModel: FALLBACK_MODEL,
        timeoutMs: 18000,
        maxTotalMs: 36000,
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
      elapsedMs,
    });
  } catch (e) {
    console.error("[check-rubric] failed:", e?.stack || e);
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
