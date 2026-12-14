/**
 * 법제처 공식 OPEN LAW MCP (https://www.law.go.kr/lawmcp) 클라이언트
 * - 인증키 없이 Streamable HTTP (JSON-RPC 2.0)로 `verify_citations` 도구 직접 호출
 * - 공개 서버 지연/장애 시 채점 전체를 막지 않도록 짧은 타임아웃 + 안전 폴백 제공
 */

export const DEFAULT_LAW_MCP_URL =
  process.env.LAW_MCP_URL || "https://www.law.go.kr/lawmcp";

const MAX_ITEMS = 20;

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

/* ───────────────────── JSON(신규) 응답 우선 파서 ───────────────────── */

function asText(v) {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

/** 문자열 리터럴을 인식하면서 여는 괄호에 대응하는 닫는 괄호 위치를 찾는다 */
function findBracketEnd(text, start) {
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      continue;
    }
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 요약 문장·코드블록에 섞여 있는 JSON 객체/배열 블록을 모두 찾아 파싱한다 */
function extractJsonBlocks(text) {
  const blocks = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = findBracketEnd(text, i);
    if (end < 0) continue;
    try {
      blocks.push(JSON.parse(text.slice(i, end + 1)));
      i = end;
    } catch {
      /* 파싱 실패 시 다음 문자부터 계속 탐색 */
    }
  }
  return blocks;
}

function pickVerificationEntries(parsed) {
  if (Array.isArray(parsed)) {
    return parsed.filter((x) => x && typeof x === "object");
  }
  if (!parsed || typeof parsed !== "object") return null;
  for (const key of ["검증", "검증결과", "items", "results", "citations"]) {
    if (Array.isArray(parsed[key])) {
      return parsed[key].filter((x) => x && typeof x === "object");
    }
  }
  if ("인용" in parsed || "실존" in parsed || "존재" in parsed) return [parsed];
  return null;
}

const SKIP_NOTE_KEYS = new Set([
  "인용",
  "실존",
  "존재",
  "삭제",
  "삭제됨",
  "법령명_확인",
  "법령명_정정",
  "조문제목",
  "시행일자",
  "출처",
  "원문",
]);

function collectNotes(entry) {
  const notes = [];
  for (const [key, value] of Object.entries(entry)) {
    if (SKIP_NOTE_KEYS.has(key)) continue;
    const text = asText(value);
    if (!text) continue;
    notes.push({ key, text });
  }
  return notes;
}

const MISMATCH_RE =
  /(불일치|원문에\s*없|원문과\s*(다르|맞지)|숫자[^\n]{0,20}(틀|다르|없|맞지)|(기간|금액|형량|일수|비율)[^\n]{0,20}(틀|다르|없|맞지)|오인용|잘못\s*(인용|적용))/;

const WARNING_RE = /(개정\s*예정|개정\s*예고|시행\s*예정|곧\s*(개정|시행)|확인\s*필요|유예|폐지\s*예정)/;

function isMismatchNote(note) {
  if (/(불일치|오류|틀림|미존재|다름)/.test(note.key)) return true;
  return MISMATCH_RE.test(note.text);
}

function isWarningNote(note) {
  return WARNING_RE.test(note.text);
}

/** 원문에서 제목 줄과 조문 머리말을 걷어내고 핵심 한 문장만 남긴다 */
function excerptOriginal(raw, maxLen = 70) {
  const s = asText(raw).replace(/\s+/g, " ").trim();
  if (!s) return "";
  const stripped =
    s.replace(/^.{0,40}?제\s*\d+조(?:의\s*\d+)?\s*(?:\([^)]*\))?\s*/, "").trim() || s;
  return stripped.length > maxLen ? `${stripped.slice(0, maxLen)}…` : stripped;
}

function cleanDetail(text, maxLen = 200) {
  const s = asText(text)
    .replace(/["{}[\]]/g, " ")
    .replace(/\b(실존|존재|삭제)\s*[:=]\s*(true|false)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function toVerificationItem(entry) {
  const citation = cleanDetail(asText(entry.인용) || asText(entry.citation) || "", 80);
  const title = asText(entry.조문제목);
  const notes = collectNotes(entry);

  const explicitMissing =
    entry.실존 === false ||
    entry.존재 === false ||
    entry.삭제 === true ||
    entry.삭제됨 === true;

  const mismatchNote = notes.find(isMismatchNote);
  const warningNote = notes.find(isWarningNote);

  let status = "valid";
  let detail = "";

  if (explicitMissing) {
    status = "error";
    const reason =
      notes.find((n) => /사유|경고|이유/.test(n.key)) || mismatchNote || notes[0];
    detail = cleanDetail(
      (reason && reason.text) ||
        (title ? `${title} 조문을 원문에서 찾지 못했습니다.` : "원문에서 확인되지 않았습니다."),
    );
  } else if (mismatchNote) {
    status = "error";
    detail = cleanDetail(mismatchNote.text);
  } else if (warningNote) {
    status = "warning";
    detail = cleanDetail(warningNote.text);
  } else {
    status = "valid";
    const excerpt = excerptOriginal(entry.원문);
    const corrected = asText(entry.법령명_정정);
    if (title && excerpt) detail = `${title} — ${excerpt}`;
    else if (excerpt) detail = excerpt;
    else if (title) detail = `${title} 조문 원문 확인`;
    else if (corrected) detail = "정식 법령명으로 원문 확인";
    else detail = "원문에서 확인되었습니다.";
  }

  const fallbackCitation = title || asText(entry.법령명_확인) || "조문 인용";

  return {
    citation: citation || fallbackCitation,
    status,
    detail: detail || "원문 대조 결과를 정리하지 못했습니다.",
  };
}

function parseJsonVerifications(text) {
  const blocks = extractJsonBlocks(text);
  for (const block of blocks) {
    const entries = pickVerificationEntries(block);
    if (!entries || entries.length === 0) continue;
    const items = entries
      .slice(0, MAX_ITEMS)
      .map(toVerificationItem)
      .filter((it) => it && it.citation);
    if (items.length > 0) return items;
  }
  return null;
}

/* ───────────────────── 구(舊) ✓/✗ 텍스트 파서 (폴백) ───────────────────── */

function parseLegacyStatusLines(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];

  for (const line of lines) {
    if (items.length >= MAX_ITEMS) break;
    const isError =
      /^[✗✘❌×]|\[NOT_FOUND\]|\[MISMATCH\]|\[DELETED\]|삭제|없음|불일치|오류|틀림|미존재/.test(
        line,
      );
    const isWarning = /^[⚠△]|주의|확인\s*필요|개정/.test(line);
    const isValid = /^[✓✔✅○]|일치|확인됨/.test(line);

    if (!isError && !isWarning && !isValid) continue;

    const status = isError ? "error" : isWarning ? "warning" : "valid";
    const clean = line.replace(/^[✓✔✅○✗✘❌×⚠△\-*\s]+/, "").trim();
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
 * verify_citations 원문에서 개별 검증 항목(일치/확인/틀림·미존재)을 뽑는다.
 * 1) JSON 응답(`{"검증":[{"인용":..., "실존":true/false, ...}]}`)을 최우선으로 파싱하고,
 * 2) JSON이 전혀 없을 때만 구 `✓/✗` 줄 파서로 폴백한다.
 */
export function parseVerifyCitationsOutput(rawReport) {
  const text = String(rawReport || "").trim();
  if (!text) return [];

  const jsonItems = parseJsonVerifications(text);
  if (jsonItems && jsonItems.length > 0) return jsonItems;

  return parseLegacyStatusLines(text);
}

/** 원문이 JSON 응답이면 UI에 그대로 노출하지 않도록 걸러낸다 */
function looksLikeJsonReport(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  return (
    (s.startsWith("{") || s.startsWith("[") || /```json/.test(s)) &&
    /(실존|검증|인용)/.test(s)
  );
}

/**
 * 답안 텍스트를 법제처 OPEN LAW MCP `verify_citations`로 검증
 */
export async function verifyLawCitationsViaMcp(answerText, options = {}) {
  const started = Date.now();
  const url = options.url || DEFAULT_LAW_MCP_URL;
  const timeoutMs = options.timeoutMs ?? 15000;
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
      timeoutMs: Math.min(4000, timeoutMs),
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
          timeoutMs: 3000,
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
    const remainingMs = Math.max(3000, timeoutMs - elapsedSoFar);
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

    // 자르기 전 원문 전체에서 파싱해야 JSON이 중간에 끊기지 않는다.
    const fullText = extractTextFromMcpToolResult(callRes.result);
    const items = parseVerifyCitationsOutput(fullText);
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
      // JSON 원문 조각은 화면·프롬프트에 그대로 노출하지 않는다.
      rawReport: looksLikeJsonReport(fullText) ? "" : fullText.slice(0, 3000),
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
