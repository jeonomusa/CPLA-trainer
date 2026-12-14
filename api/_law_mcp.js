/**
 * 법제처 공식 OPEN LAW MCP (https://www.law.go.kr/lawmcp) 클라이언트
 * - 인증키 없이 Streamable HTTP (JSON-RPC 2.0)로 `verify_citations` 도구 직접 호출
 * - 공개 서버 지연/장애 시 채점 전체를 막지 않도록 짧은 타임아웃 + 안전 폴백 제공
 */

export const DEFAULT_LAW_MCP_URL =
  process.env.LAW_MCP_URL || "https://www.law.go.kr/lawmcp";

let cachedVerifyToolParam = null;

/**
 * 답안에 법령·조문 인용 후보가 있는지 빠르게 사전 판별
 * (조문 언급이 전혀 없으면 MCP 네트워크 호출을 건너뜀)
 */
export function hasLawCitationCandidate(text) {
  const s = String(text || "");
  if (!s.trim()) return false;
  const patterns = [
    /제\s*\d+\s*조/,
    /(근로기준법|근기법|노동조합|노조법|산업재해|산재법|기간제법|파견법|최저임금법|남녀고용평등법|퇴직급여|행정소송법|행소법|행정심판법|행심법|행정절차법|민법|민사소송법|상법|헌법|노동위원회법|근로자참여법|고용보험법|채용절차법|중대재해)/,
    /(시행령|시행규칙)\s*제?\s*\d+/,
  ];
  return patterns.some((re) => re.test(s));
}

function parseMcpResponseBody(rawText, contentType = "") {
  const txt = String(rawText || "").trim();
  if (!txt) return null;

  if (contentType.includes("text/event-stream") || txt.startsWith("event:") || txt.startsWith("data:")) {
    const lines = txt.split(/\r?\n/);
    let lastJson = null;
    for (const line of lines) {
      const m = line.match(/^data:\s*(.+)$/);
      if (!m) continue;
      const payload = m[1].trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        lastJson = JSON.parse(payload);
      } catch {
        /* ignore non-JSON SSE chunks */
      }
    }
    return lastJson;
  }

  try {
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

async function postMcpRpc({ url, method, params, id, sessionId, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;

    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: params || {},
      }),
      signal: controller.signal,
    });

    const nextSessionId = res.headers.get("mcp-session-id") || sessionId || null;
    const raw = await res.text().catch(() => "");
    if (!res.ok) {
      const err = new Error(`LAW MCP HTTP ${res.status}: ${raw.slice(0, 200)}`);
      err.statusCode = res.status;
      throw err;
    }
    const parsed = parseMcpResponseBody(raw, res.headers.get("content-type") || "");
    if (parsed?.error) {
      throw new Error(parsed.error.message || "LAW MCP JSON-RPC error");
    }
    return { result: parsed?.result ?? null, sessionId: nextSessionId };
  } finally {
    clearTimeout(timer);
  }
}

function extractTextFromMcpToolResult(toolResult) {
  if (!toolResult) return "";
  if (typeof toolResult === "string") return toolResult;
  if (Array.isArray(toolResult.content)) {
    return toolResult.content
      .map((c) => (typeof c?.text === "string" ? c.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return JSON.stringify(toolResult);
}

/**
 * verify_citations 원문 텍스트에서 개별 검증 항목(일치/오류/미존재) 파싱
 */
export function parseVerifyCitationsOutput(rawReport) {
  const text = String(rawReport || "").trim();
  if (!text) return [];

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];

  for (const line of lines) {
    if (items.length >= 20) break;
    const isError =
      /^[✗✘❌×]|\[NOT_FOUND\]|\[MISMATCH\]|\[DELETED\]|삭제|없음|불일치|오류|틀림|미존재/.test(
        line,
      );
    const isWarning = /^[⚠△]|주의|확인\s*필요|개정/.test(line);
    const isValid = /^[✓✔✅○]|실존|일치|확인됨/.test(line);

    if (!isError && !isWarning && !isValid) continue;

    const status = isError ? "error" : isWarning ? "warning" : "valid";
    const clean = line.replace(/^[✓✔✅○✗✘❌×⚠△\-\*\s]+/, "").trim();
    const citeMatch = clean.match(
      /^([가-힣A-Za-z0-9\s·]+?(?:법|시행령|시행규칙)\s*제?\s*\d+조(?:의\d+)?(?:\s*제?\d+항)?(?:\s*제?\d+호)?)/,
    );
    items.push({
      citation: citeMatch ? citeMatch[1].trim() : clean.slice(0, 60),
      status,
      detail: clean.slice(0, 240),
    });
  }

  return items;
}

/**
 * 답안 텍스트를 법제처 OPEN LAW MCP `verify_citations`로 검증
 */
export async function verifyLawCitationsViaMcp(answerText, options = {}) {
  const started = Date.now();
  const url = options.url || DEFAULT_LAW_MCP_URL;
  const timeoutMs = options.timeoutMs ?? 7500;
  const text = String(answerText || "").trim();

  if (!hasLawCitationCandidate(text)) {
    return {
      ok: true,
      checked: false,
      skipped: true,
      skipReason: "no_law_citations_found",
      items: [],
      errorCount: 0,
      validCount: 0,
      rawReport: "",
      elapsedMs: Date.now() - started,
    };
  }

  try {
    // 1) MCP Initialize
    const initRes = await postMcpRpc({
      url,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "cpla-trainer", version: "2.0.0" },
      },
      id: 1,
      timeoutMs: Math.min(3500, timeoutMs),
    });
    const sessionId = initRes.sessionId;

    // 2) 도구 파라미터명 자동 감지 (최초 1회 캐싱)
    if (!cachedVerifyToolParam) {
      try {
        const listRes = await postMcpRpc({
          url,
          method: "tools/list",
          params: {},
          id: 2,
          sessionId,
          timeoutMs: 2500,
        });
        const tools = Array.isArray(listRes?.result?.tools) ? listRes.result.tools : [];
        const verifyTool = tools.find((t) => t?.name === "verify_citations");
        const props = verifyTool?.inputSchema?.properties || {};
        const required = Array.isArray(verifyTool?.inputSchema?.required)
          ? verifyTool.inputSchema.required
          : [];
        cachedVerifyToolParam =
          required[0] ||
          Object.keys(props).find((k) => /text|content|answer|input|citation/i.test(k)) ||
          Object.keys(props)[0] ||
          "text";
      } catch {
        cachedVerifyToolParam = "text";
      }
    }

    // 3) verify_citations 호출
    const elapsedSoFar = Date.now() - started;
    const remainingMs = Math.max(2500, timeoutMs - elapsedSoFar);
    const callRes = await postMcpRpc({
      url,
      method: "tools/call",
      params: {
        name: "verify_citations",
        arguments: { [cachedVerifyToolParam]: text.slice(0, 8000) },
      },
      id: 3,
      sessionId,
      timeoutMs: remainingMs,
    });

    const rawReport = extractTextFromMcpToolResult(callRes.result).slice(0, 3000);
    const items = parseVerifyCitationsOutput(rawReport);
    const errorCount = items.filter((x) => x.status === "error").length;
    const validCount = items.filter((x) => x.status === "valid").length;

    return {
      ok: true,
      checked: true,
      skipped: false,
      skipReason: "",
      items,
      errorCount,
      validCount,
      rawReport,
      elapsedMs: Date.now() - started,
    };
  } catch (e) {
    return {
      ok: false,
      checked: false,
      skipped: true,
      skipReason:
        e?.name === "AbortError"
          ? "law_mcp_timeout"
          : `law_mcp_error: ${String(e?.message || "unknown").slice(0, 120)}`,
      items: [],
      errorCount: 0,
      validCount: 0,
      rawReport: "",
      elapsedMs: Date.now() - started,
    };
  }
}
