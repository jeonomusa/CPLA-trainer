/**
 * POST /api/verify-law (1단계 · 트랙 B)
 *
 * 학생 답안에 인용된 법령 조문·항/호·숫자(기한·일수·비율 등)를
 * 법제처 공식 OPEN LAW MCP `verify_citations`로 원문 대조한다.
 * - 판례 검색은 수행하지 않음 (판례는 트랙 A 기준표 대조에서 처리)
 * - MCP 장애·지연 시에도 HTTP 200 + skipped:true 로 안전 폴백
 */

import { setCors, sendJson, readJsonBody, truncateText } from "./_gemini.js";
import { verifyLawCitationsViaMcp } from "./_law_mcp.js";

const MAX_ANSWER = 8000;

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
      timeoutMs: 7500,
    });

    return sendJson(res, 200, result);
  } catch (e) {
    console.error("[verify-law] failed:", e?.stack || e);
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
