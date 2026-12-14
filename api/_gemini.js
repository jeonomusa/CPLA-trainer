/**
 * 공통 Gemini 호출 유틸리티 (AbortController 타임아웃 + 자동 폴백 모델 전환)
 */

export const PRIMARY_MODEL = process.env.GEMINI_MODEL || "gemini-3.6-flash";
export const FAST_MODEL = process.env.GEMINI_FAST_MODEL || "gemini-3.6-flash";
export const FALLBACK_MODEL =
  process.env.GEMINI_FALLBACK_MODEL ||
  (PRIMARY_MODEL === "gemini-3.6-flash" ? "gemini-2.5-flash" : "gemini-3.6-flash");

export function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

export function sendJson(res, statusCode, obj) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

export function safeInt(n, fallback = 0) {
  const x = Number(n);
  return Number.isFinite(x) ? Math.trunc(x) : fallback;
}

export function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

export function truncateText(value, maxLen) {
  const s = typeof value === "string" ? value : String(value ?? "");
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen) + "\n…[길이 제한으로 이후 생략]";
}

export async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf-8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("Invalid JSON body");
    err.statusCode = 400;
    throw err;
  }
}

export function parseGeminiErrorText(text) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  try {
    const j = JSON.parse(raw);
    const msg = j?.error?.message || j?.message;
    if (typeof msg === "string" && msg.trim()) return msg.trim().slice(0, 600);
  } catch {
    /* not JSON */
  }
  return raw.slice(0, 600);
}

async function callGeminiOnce({ apiKey, model, prompt, schema, timeoutMs }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const payload = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: schema,
      thinkingConfig: { thinkingBudget: 0 },
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();

  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!r.ok) {
      const text = await r.text().catch(() => "");
      const detail = parseGeminiErrorText(text);
      const err = new Error(detail || `Gemini HTTP ${r.status}`);
      err.statusCode = r.status === 429 ? 429 : 502;
      throw err;
    }

    const data = await r.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    const clean = String(rawText)
      .replace(/```json/g, "")
      .replace(/```/g, "")
      .trim();
    const match = clean.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (!match) {
      const err = new Error("AI 응답 해석 실패 (JSON not found)");
      err.statusCode = 502;
      throw err;
    }
    return {
      data: JSON.parse(match[0]),
      usedModel: model,
      elapsedMs: Date.now() - started,
    };
  } catch (e) {
    if (e?.name === "AbortError") {
      const err = new Error(`모델(${model}) 응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`);
      err.statusCode = 504;
      err.isTimeout = true;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 주 모델 호출 후 타임아웃/서버 오류 시 폴백 모델로 즉시 전환
 */
export async function callGeminiWithFallback({
  prompt,
  schema,
  model = PRIMARY_MODEL,
  fallbackModel = FALLBACK_MODEL,
  timeoutMs = 22000,
  maxTotalMs = 48000,
}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error("Server misconfigured: GEMINI_API_KEY is missing.");
    err.statusCode = 500;
    throw err;
  }

  const startedAt = Date.now();
  try {
    const first = await callGeminiOnce({
      apiKey,
      model,
      prompt,
      schema,
      timeoutMs,
    });
    return { ...first, fallbackUsed: false };
  } catch (firstErr) {
    // 429(쿼터 초과)도 폴백 대상이다. 무료 티어 일일 한도는 모델별로 따로 잡히므로
    // 주 모델이 막혀도 폴백 모델로 채점을 끝낼 수 있다. (예: gemini-4-hydrogen 20 RPD 소진)
    const elapsed = Date.now() - startedAt;
    const remaining = maxTotalMs - elapsed;
    const nextModel = fallbackModel && fallbackModel !== model ? fallbackModel : null;
    if (!nextModel || remaining < 8000) {
      throw firstErr;
    }
    const second = await callGeminiOnce({
      apiKey,
      model: nextModel,
      prompt,
      schema,
      timeoutMs: Math.min(timeoutMs, remaining),
    });
    return {
      ...second,
      fallbackUsed: true,
      primaryError: String(firstErr?.message || "").slice(0, 200),
    };
  }
}
