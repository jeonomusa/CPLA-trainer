/**
 * POST /api/annotate-answer — 빨간펜 첨삭 답안지 (독립 엔드포인트)
 *
 * - 기존 채점(precheck·grade-answer)은 1줄도 건드리지 않는다. 사용자가 `빨간펜 첨삭 답안지` 탭을
 *   열 때 한 번만 호출되고, 이미 나온 채점 결과에만 근거해 첨삭을 만든다.
 * - 모델은 process.env.ANNOTATE_MODEL(기본: 기존 1단계 트랙 A에서 검증된 Flash 모델)로 지정하고,
 *   실패하면 _gemini.js의 폴백 체인을 그대로 쓴다.
 * - 요청 본문 100KB 제한 · IP별 호출 횟수 제한 · 답안 원문/채점 결과는 로그에 남기지 않는다.
 * - 서버 후처리에서 존재하지 않는 sourceId를 즉시 버리고 개수 상한을 적용한다.
 */

import {
  FAST_MODEL,
  MODEL_CHAIN,
  setCors,
  sendJson,
  truncateText,
  readJsonBody,
  callGeminiWithFallback,
} from "./_gemini.js";
import {
  ANNOTATE_MAX_BODY_BYTES,
  ANNOTATE_PROMPT_VERSION,
  ANNOTATE_SCHEMA,
  buildAnnotatePrompt,
  buildAnnotateSources,
  validateAnnotateResult,
} from "./_annotate.js";

const ANNOTATE_MODEL = process.env.ANNOTATE_MODEL || FAST_MODEL;
const ANNOTATE_CALL_TIMEOUT_MS = 40000;
const ANNOTATE_TOTAL_BUDGET_MS = 100000;

const MAX_QUESTION = 6000;
const MAX_FULL_ANSWER = 16000;

// 기본 호출 횟수 제한 — 인스턴스 단위의 가벼운 보호 장치.
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 8;
const rateBuckets = new Map();

function clientKey(req) {
  const forwarded = req.headers?.["x-forwarded-for"];
  const ip = Array.isArray(forwarded) ? forwarded[0] : String(forwarded || "").split(",")[0].trim();
  return ip || req.socket?.remoteAddress || "unknown";
}

function allowRequest(key, now) {
  const bucket = (rateBuckets.get(key) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (bucket.length >= RATE_LIMIT_MAX) {
    rateBuckets.set(key, bucket);
    return false;
  }
  bucket.push(now);
  rateBuckets.set(key, bucket);
  if (rateBuckets.size > 500) {
    for (const [k, v] of rateBuckets) {
      if (!v.some((t) => now - t < RATE_LIMIT_WINDOW_MS)) rateBuckets.delete(k);
    }
  }
  return true;
}

function emptyPayload(extra) {
  return Object.assign(
    {
      inlineAnnotations: [],
      missingNotes: [],
      generalNotes: [],
      nextActions: [],
      promptVersion: ANNOTATE_PROMPT_VERSION,
    },
    extra || {},
  );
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

  const startedAt = Date.now();

  try {
    const body = await readJsonBody(req);
    const bodyBytes = Buffer.byteLength(JSON.stringify(body || {}), "utf8");
    if (bodyBytes > ANNOTATE_MAX_BODY_BYTES) {
      return sendJson(res, 413, {
        message: `요청이 너무 큽니다 (${Math.round(bodyBytes / 1024)}KB). 답안 분량을 줄여 주세요.`,
      });
    }

    const subject = String(body?.subject || "").trim().slice(0, 60);
    const question = truncateText(body?.question, MAX_QUESTION).trim();
    const fullAnswer = truncateText(body?.fullAnswer, MAX_FULL_ANSWER).trim();

    if (!subject) return sendJson(res, 400, { message: "Missing required fields: subject" });
    if (!fullAnswer) {
      return sendJson(res, 200, emptyPayload({ skipped: "empty_answer" }));
    }

    const grading = body?.grading && typeof body.grading === "object" ? body.grading : {};
    const sources = buildAnnotateSources(grading);
    if (!sources.length) {
      // 채점 근거가 없으면 억지로 첨삭을 만들지 않는다(점수·감점 없는 채점 결과).
      return sendJson(res, 200, emptyPayload({ skipped: "no_grounding", sourceCount: 0 }));
    }

    if (!allowRequest(clientKey(req), Date.now())) {
      return sendJson(res, 429, {
        message: "첨삭 요청이 너무 잦습니다. 잠시 후 다시 시도해 주세요.",
      });
    }

    const prompt = buildAnnotatePrompt({
      subject,
      question,
      fullAnswer,
      sources,
      score: grading?.score,
      verdict: grading?.verdict,
    });

    const { data, usedModel, elapsedMs, fallbackUsed, attempts } = await callGeminiWithFallback({
      prompt,
      schema: ANNOTATE_SCHEMA,
      model: ANNOTATE_MODEL,
      chain: MODEL_CHAIN,
      timeoutMs: ANNOTATE_CALL_TIMEOUT_MS,
      maxTotalMs: ANNOTATE_TOTAL_BUDGET_MS,
      thinkingBudget: 0,
    });

    const validated = validateAnnotateResult(data, { sources, fullAnswer });

    // 답안 원문·채점 결과는 남기지 않는다. 개수와 소요 시간만 남긴다.
    console.log(
      "[annotate-answer] ok",
      JSON.stringify({
        inline: validated.inlineAnnotations.length,
        missing: validated.missingNotes.length,
        general: validated.generalNotes.length,
        next: validated.nextActions.length,
        dropped: validated.stats,
        sources: sources.length,
        model: usedModel,
        fallbackUsed: fallbackUsed === true,
        ms: elapsedMs,
        totalMs: Date.now() - startedAt,
      }),
    );

    return sendJson(res, 200, {
      ...validated,
      promptVersion: ANNOTATE_PROMPT_VERSION,
      sourceCount: sources.length,
      usedModel,
      fallbackUsed: fallbackUsed === true,
      elapsedMs,
      attempts,
    });
  } catch (e) {
    console.error(
      "[annotate-answer] failed:",
      String(e?.message || e).slice(0, 200),
      "status=",
      e?.statusCode,
    );
    const status = typeof e?.statusCode === "number" ? e.statusCode : 500;
    let message = e?.message || "Server error";
    if (status === 429) message = "무료 API 호출 한도를 초과했습니다. 잠시 후 다시 시도해 주세요.";
    else if (status === 503) message = "AI 서버가 일시적으로 혼잡합니다. 잠시 후 다시 시도해 주세요.";
    else if (status === 504) message = "첨삭 AI 응답이 지연되었습니다. 잠시 후 다시 시도해 주세요.";
    else if (status === 502) message = "첨삭 AI 서버가 응답하지 못했습니다. 잠시 후 다시 시도해 주세요.";
    return sendJson(res, status, { message });
  }
}
