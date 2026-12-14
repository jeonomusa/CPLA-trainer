/**
 * 공통 Gemini 호출 유틸리티
 * - AbortController 타임아웃
 * - 모델 폴백 체인: gemini-4-hydrogen → gemini-3.8-flash → gemini-3.6-flash (gemini-2.5-flash 제외)
 * - 503(high demand)·502·네트워크 오류: 같은 모델에서 1.2~2.5초 지터 대기 후 1회 재시도(모델당 최대 2회) → 실패 시 다음 모델
 * - 429(일일 한도 소진): 재시도 없이 즉시 다음 모델
 * - 최종 채점 thinkingBudget 지원(응답 예산·시간 예산과 함께 동작)
 */

export const MODEL_CHAIN = [
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
];

// 서술형 법률 채점 정확도가 떨어지는 구형 모델은 자동 폴백 대상에서 제외한다.
export const EXCLUDED_FALLBACK_MODELS = ["gemini-2.5-flash"];

export const PRIMARY_MODEL =
  process.env.GEMINI_MODEL || MODEL_CHAIN[0];
// 트랙 A(기준표 대조)는 구조화 추출 작업이라 빠른 Flash 계열을 기본으로 쓰고,
// 주 모델(hydrogen)의 무료 일일 한도는 최종 채점에 남겨 둔다.
export const FAST_MODEL =
  process.env.GEMINI_FAST_MODEL || MODEL_CHAIN[1] || MODEL_CHAIN[0];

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 503/502 재시도용 지터 (1.2~2.5초) */
function jitterDelayMs() {
  return 1200 + Math.floor(Math.random() * 1300);
}

function buildPayload({ prompt, schema, thinkingBudget }) {
  const generationConfig = {
    responseMimeType: "application/json",
    responseSchema: schema,
  };
  if (Number(thinkingBudget) > 0) {
    generationConfig.thinkingConfig = { thinkingBudget: Number(thinkingBudget) };
  }
  return {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig,
  };
}

async function requestOnce({ apiKey, model, payload, timeoutMs }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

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
      err.httpStatus = r.status;
      err.statusCode = r.status === 429 ? 429 : r.status === 503 ? 503 : 502;
      err.model = model;
      throw err;
    }

    const data = await r.json();
    const parts = data?.candidates?.[0]?.content?.parts;
    const rawText = Array.isArray(parts)
      ? parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("")
      : "";
    const clean = String(rawText)
      .replace(/```json/g, "")
      .replace(/```/g, "")
      .trim();
    const match = clean.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (!match) {
      const err = new Error("AI 응답 해석 실패 (JSON not found)");
      err.statusCode = 502;
      err.model = model;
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
      err.model = model;
      throw err;
    }
    if (!e?.statusCode) e.statusCode = 502; // 네트워크 오류(fetch throw)
    if (!e?.model) e.model = model;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 한 모델에 대한 1회 호출.
 * thinkingConfig를 지원하지 않는 모델이 400을 돌려주면 같은 모델을 thinking 없이 1회 더 시도한다.
 */
async function callGeminiOnce({ apiKey, model, prompt, schema, timeoutMs, thinkingBudget = 0 }) {
  try {
    return await requestOnce({
      apiKey,
      model,
      payload: buildPayload({ prompt, schema, thinkingBudget }),
      timeoutMs,
    });
  } catch (e) {
    const thinkingRejected =
      Number(thinkingBudget) > 0 &&
      e?.httpStatus === 400 &&
      /thinking/i.test(String(e?.message || ""));
    if (!thinkingRejected) throw e;
    return requestOnce({
      apiKey,
      model,
      payload: buildPayload({ prompt, schema, thinkingBudget: 0 }),
      timeoutMs,
    });
  }
}

/**
 * 주 모델 → 체인 순서로 시도할 모델 목록을 만든다.
 * 주 모델이 체인에 있으면 그 다음 모델부터 이어진다. gemini-2.5-flash는 제외.
 */
export function buildModelChain(primary, chain = MODEL_CHAIN) {
  const p = String(primary || "").trim();
  const usable = (Array.isArray(chain) ? chain : MODEL_CHAIN).filter(
    (m) => m && !EXCLUDED_FALLBACK_MODELS.includes(m),
  );
  const list = [];
  if (p && !EXCLUDED_FALLBACK_MODELS.includes(p)) list.push(p);
  const idx = p ? usable.indexOf(p) : -1;
  const rest = idx >= 0 ? usable.slice(idx + 1) : usable;
  for (const m of rest) {
    if (!list.includes(m)) list.push(m);
  }
  return list;
}

/**
 * 주 모델 호출 → 503/502/네트워크는 지터 재시도 후 폴백, 429는 즉시 폴백.
 */
export async function callGeminiWithFallback({
  prompt,
  schema,
  model = PRIMARY_MODEL,
  fallbackModel = null,
  chain = MODEL_CHAIN,
  timeoutMs = 45000,
  maxTotalMs = 110000,
  thinkingBudget = 0,
}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error("Server misconfigured: GEMINI_API_KEY is missing.");
    err.statusCode = 500;
    throw err;
  }

  const chainWithFallback = fallbackModel
    ? [model, fallbackModel, ...(Array.isArray(chain) ? chain : MODEL_CHAIN)]
    : chain;
  const candidates = buildModelChain(model, chainWithFallback);

  const startedAt = Date.now();
  const attempts = [];
  let lastErr = null;
  let firstErr = null;
  let all503 = true;
  let tried = 0;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    for (let attempt = 1; attempt <= 2; attempt++) {
      const budgetLeft = maxTotalMs - (Date.now() - startedAt);
      if (budgetLeft < 3000) break;
      tried += 1;
      try {
        const r = await callGeminiOnce({
          apiKey,
          model: candidate,
          prompt,
          schema,
          thinkingBudget,
          timeoutMs: Math.min(timeoutMs, budgetLeft),
        });
        attempts.push({ model: candidate, attempt, ok: true, ms: r.elapsedMs });
        return {
          ...r,
          fallbackUsed: i > 0,
          usedModel: r.usedModel,
          attempts,
          modelChain: candidates,
          primaryError: i > 0 ? String(firstErr?.message || "").slice(0, 200) : "",
        };
      } catch (e) {
        lastErr = e;
        if (!firstErr) firstErr = e;
        const sc = e?.statusCode;
        if (sc !== 503) all503 = false;
        attempts.push({
          model: candidate,
          attempt,
          ok: false,
          status: sc || 0,
          message: String(e?.message || "").slice(0, 160),
        });
        if (sc === 429) break; // 한도 소진: 재시도 없이 다음 모델
        if (sc === 503 || sc === 502) {
          if (attempt === 1) {
            const waitMs = Math.min(
              jitterDelayMs(),
              Math.max(0, maxTotalMs - (Date.now() - startedAt) - 3000),
            );
            if (waitMs > 0) await sleep(waitMs);
            continue; // 같은 모델 1회 재시도
          }
          break;
        }
        break; // 504(타임아웃) 등은 바로 다음 모델
      }
    }
  }

  if (tried === 0) {
    const err = new Error("요청 시간 예산이 부족해 AI 호출을 시작하지 못했습니다.");
    err.statusCode = 504;
    err.attempts = attempts;
    throw err;
  }

  const err = new Error(
    all503
      ? "모든 모델이 503(서버 혼잡)으로 실패했습니다."
      : String(lastErr?.message || "채점 AI 서버 오류"),
  );
  err.statusCode = all503 ? 503 : lastErr?.statusCode || 502;
  err.code = all503 ? "ALL_MODELS_503" : "ALL_MODELS_FAILED";
  err.attempts = attempts;
  err.modelChain = candidates;
  throw err;
}
