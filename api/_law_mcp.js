/**
 * 법제처 공식 OPEN LAW MCP (https://www.law.go.kr/lawmcp) 클라이언트
 * - 인증키 없이 Streamable HTTP (JSON-RPC 2.0)로 `verify_citations` 도구 직접 호출
 * - 공개 서버 지연/장애 시 채점 전체를 막지 않도록 짧은 타임아웃 + 안전 폴백 제공
 */

export const DEFAULT_LAW_MCP_URL =
  process.env.LAW_MCP_URL || "https://www.law.go.kr/lawmcp";

const MAX_ITEMS = 20;

let cachedVerifyToolParam = null;

/* ───────────────────── 법령 약칭 → 정식 법령명 정규화 ───────────────────── */

/**
 * 수험 답안에서 흔히 쓰는 법령 약칭과 정식 법령명.
 *
 * 법제처 OPEN LAW MCP `verify_citations`는 "민소법 제25조"처럼 줄인 이름을 법령명으로
 * 인식하지 못하고 `'민소법' 과 이름이 일치하는 법령이 없다`(실존 false)로 돌려준다.
 * 그러면 정상 인용이 `틀림/미존재`로 표시되어 법적근거 점수가 깎인다.
 * 그래서 MCP로 보내는 사본에서만 정식 이름으로 바꾼다(학생 답안·저장 기록은 그대로 둔다).
 * 긴 약칭이 짧은 약칭에 먹히지 않도록 긴 것부터 나열한다.
 */
export const LAW_ABBREVIATIONS = [
  ["남녀고용평등법", "남녀고용평등과 일·가정 양립 지원에 관한 법률"],
  ["기간제법", "기간제 및 단시간근로자 보호 등에 관한 법률"],
  ["파견법", "파견근로자 보호 등에 관한 법률"],
  ["노조법", "노동조합 및 노동관계조정법"],
  ["민집법", "민사집행법"],
  ["민소법", "민사소송법"],
  ["행소법", "행정소송법"],
  ["행심법", "행정심판법"],
  ["행절법", "행정절차법"],
  ["산재법", "산업재해보상보험법"],
  ["근퇴법", "근로자퇴직급여 보장법"],
  ["근기법", "근로기준법"],
  ["산안법", "산업안전보건법"],
  ["중처법", "중대재해 처벌 등에 관한 법률"],
  ["근참법", "근로자참여 및 협력증진에 관한 법률"],
];

/** 답안 사본의 법령 약칭을 정식 법령명으로 바꾼다(MCP 조회용). */
export function normalizeLawAbbreviations(text) {
  let out = String(text || "");
  if (!out) return "";
  for (const [abbr, full] of LAW_ABBREVIATIONS) {
    if (!out.includes(abbr)) continue;
    out = out.split(abbr).join(full);
  }
  return out;
}

/* ───────────────────── 법령명 앞 경계 보정 ───────────────────── */

/**
 * 답안을 40자 줄로 붙여 쓰면 `…여부` + `민사소송법 제203조`가 한 덩어리로 인식되어
 * MCP가 '여부민사소송법'이라는 없는 법령명으로 되돌려주고, 정상 인용이 미존재(감점)로 잡힌다.
 * MCP로 보내는 사본에서만 법령명 바로 앞에 한글이 공백 없이 붙어 있으면 공백 1칸을 넣는다.
 *
 * - 긴 정식 법령명부터 우선 매칭하고, 이미 더 긴 법령명의 일부로 매칭된 위치는 쪼개지 않는다.
 *   (예: '산업안전보건법' 속 '보건법', '근로자참여 및 협력증진에 관한 법률' 속 '근로자참여')
 * - 두 글자 법령명(민법·형법·상법·헌법)은 '보상법'·'불법' 같은 일반 명사에 잘못 걸리므로 넣지 않는다.
 */
export const CANONICAL_STATUTE_NAMES = Array.from(
  new Set([
    ...LAW_ABBREVIATIONS.map(([, full]) => full),
    "국제사법",
    "최저임금법",
    "고용보험법",
    "근로복지기본법",
    "노동위원회법",
    "채용절차의 공정화에 관한 법률",
    "산업안전보건법",
    "근로자참여 및 협력증진에 관한 법률",
  ]),
)
  .filter((name) => name.length >= 4)
  .sort((a, b) => b.length - a.length);

const HANGUL_RE = /[가-힣]/;

/** text 안에서 (긴 법령명 우선) 매칭된 구간 목록 */
function findStatuteNameRanges(text, names) {
  const ranges = [];
  let i = 0;
  while (i < text.length) {
    const hit = names.find((name) => text.startsWith(name, i));
    if (hit) {
      ranges.push([i, i + hit.length]);
      i += hit.length;
    } else {
      i += 1;
    }
  }
  return ranges;
}

/** 법령명 앞에 공백 없이 붙은 한글을 분리한다(MCP 조회용 사본 전용). */
export function separateStatuteNameBoundaries(
  text,
  names = CANONICAL_STATUTE_NAMES,
) {
  const src = String(text || "");
  if (!src) return "";
  const sorted = [...names].sort((a, b) => b.length - a.length);
  const ranges = findStatuteNameRanges(src, sorted);

  const insertAt = [];
  for (const [start] of ranges) {
    if (start <= 0) continue;
    if (!HANGUL_RE.test(src[start - 1])) continue;
    insertAt.push(start);
  }
  if (insertAt.length === 0) return src;

  let out = src;
  for (const pos of insertAt.sort((a, b) => b - a)) {
    out = `${out.slice(0, pos)} ${out.slice(pos)}`;
  }
  return out;
}

/* ───────────────────── 법령 인용이 아닌 잡음 제거 ───────────────────── */

/** 두 글자여도 실제 법령명인 것만 통과시킨다. */
const SHORT_STATUTE_NAMES = new Set(["민법", "형법", "상법", "헌법", "세법"]);

/**
 * 법령명이 여러 단어로 끊기는 경우 마지막 단어가 '법률'로 떨어진다.
 * ("기간제 및 단시간근로자 보호 등에 관한 법률 제4조")
 */
const STATUTE_MARKER_TOKENS = new Set(["법률"]);

/** '법'으로 끝나지만 법령명이 아닌 일반 명사 — MCP가 앞 단어를 법령명으로 잘못 잡는 경우를 걷어낸다. */
const NON_STATUTE_TOKENS = new Set([
  "개정법",
  "현행법",
  "구법",
  "신법",
  "위법",
  "적법",
  "불법",
  "합법",
  "방법",
  "수법",
  "요법",
  "어법",
  "문법",
  "화법",
  "용법",
  "기법",
  "모법",
  "본법",
  "동법",
  "당해법",
  "관련법",
  "특별법",
  "일반법",
  "실정법",
  "성문법",
  "관습법",
  "판례법",
  "준용법",
]);

/**
 * 인용 문자열 안에 실제 법령명이 있는지 판단한다.
 * ("1990년 개정법 제25조", "이로써 제65조" 같은 비법령 인용을 걸러내기 위한 검사)
 */
export function isStatuteCitation(citation) {
  const tokens = String(citation || "")
    .replace(/[「」『』\[\]{}()<>“”"'`·,;:]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  return tokens.some((raw) => {
    const tok = raw.replace(/[^가-힣A-Za-z0-9]/g, "");
    if (!tok) return false;
    if (SHORT_STATUTE_NAMES.has(tok)) return true;
    if (STATUTE_MARKER_TOKENS.has(tok)) return true;
    if (NON_STATUTE_TOKENS.has(tok)) return false;
    if (tok.length < 3) return false;
    return /(법|법률|령|규칙|규정|조약|예규|고시)$/.test(tok);
  });
}

/**
 * 답안에 법령·조문 인용 후보가 있는지 빠르게 사전 판별
 * (조문 언급이 전혀 없으면 MCP 네트워크 호출을 건너뜀)
 */
export function hasLawCitationCandidate(text) {
  const s = String(text || "");
  if (!s.trim()) return false;
  const patterns = [
    /제\s*\d+\s*조/,
    /(근로기준법|근기법|노동조합|노조법|산업재해|산재법|기간제법|파견법|최저임금법|남녀고용평등법|퇴직급여|근퇴법|행정소송법|행소법|행정심판법|행심법|행정절차법|행절법|민법|민사소송법|민소법|민사집행법|민집법|상법|헌법|노동위원회법|근로자참여법|근참법|고용보험법|채용절차법|중대재해|중처법|산업안전보건법|산안법)/,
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

/**
 * 숫자 잡음 판별 — 조문 자체는 실존하는데, 목차·항·호 번호나 본문 속 무관한 한 자리 숫자만
 * "원문에 없다"로 잡힌 경우(예: 제151조에서 "숫자 2가 원문에 없다").
 * 이런 건을 오류로 올리면 법적근거 감점 사유에 잡음이 섞인다.
 * 기간·금액·형량·일수·비율처럼 뜻이 있는 숫자 불일치는 그대로 오류로 둔다.
 */
const NUMERIC_TOPIC_RE = /(숫자|번호|목차)/;
/** 숫자에 뜻이 붙은 단위(기간·금액·기간·일수)가 바로 붙어 있으면 진짜 오류로 본다. */
const NUMERIC_ATTACHED_UNIT_RE =
  /\d[\s'"'"']*(?:개월|년|월|일|시간|주|원|만원|퍼센트|%|배|점|명)/;
const NUMERIC_MISMATCH_RE =
  /(원문에\s*(없|나오지|나타나지|존재하지)|원문과\s*(다르|맞지|불일치)|불일치)/;

export function isNumericOnlyNoise(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  if (!NUMERIC_TOPIC_RE.test(s)) return false;
  if (!NUMERIC_MISMATCH_RE.test(s)) return false;
  // 조문·항·호 번호는 잡음 판정 대상에서 뺀다.
  const stripped = s
    .replace(/제\s*\d+\s*조(?:\s*의\s*\d+)?/g, " ")
    .replace(/제\s*\d+\s*[항호]/g, " ");
  // 뜻이 붙은 단위가 바로 따라붙은 숫자('3개월', '2년')는 무관한 숫자가 아니다.
  if (NUMERIC_ATTACHED_UNIT_RE.test(stripped)) return false;
  const digits = stripped.match(/\d+/g) || [];
  if (digits.length === 0) return false;
  // 여러 자리 숫자('60')는 실제 숫자 불일치 가능성이 높으므로 오류로 둔다.
  return digits.every((d) => d.length === 1);
}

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
  let noise = false;

  if (explicitMissing) {
    status = "error";
    const reason =
      notes.find((n) => /사유|경고|이유/.test(n.key)) || mismatchNote || notes[0];
    detail = cleanDetail(
      (reason && reason.text) ||
        (title ? `${title} 조문을 원문에서 찾지 못했습니다.` : "원문에서 확인되지 않았습니다."),
    );
  } else if (mismatchNote) {
    if (isNumericOnlyNoise(mismatchNote.text)) {
      // 조문은 실존하고, 무관한 한 자리 숫자만 어긋난 경우 — 감점 사유가 아니라 참고로 내린다.
      status = "warning";
      noise = true;
      detail = cleanDetail(`참고(감점 제외): ${mismatchNote.text}`);
    } else {
      status = "error";
      detail = cleanDetail(mismatchNote.text);
    }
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

  const item = {
    citation: citation || fallbackCitation,
    status,
    detail: detail || "원문 대조 결과를 정리하지 못했습니다.",
  };
  if (noise) item.noise = true;
  return item;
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
function parseVerifyCitationsInternal(rawReport) {
  const text = String(rawReport || "").trim();
  if (!text) return { items: [], dropped: 0 };

  const jsonItems = parseJsonVerifications(text);
  const source =
    jsonItems && jsonItems.length > 0 ? jsonItems : parseLegacyStatusLines(text);

  // 법령명이 없는 인용("1990년 개정법 제25조", "이로써 제65조" 등)은 대조 결과에서 뺀다.
  const items = source.filter((it) => it && isStatuteCitation(it.citation));
  return { items, dropped: source.length - items.length };
}

export function parseVerifyCitationsOutput(rawReport) {
  return parseVerifyCitationsInternal(rawReport).items;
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
  // 법령 약칭은 MCP가 법령명으로 인식하지 못하므로 조회용 사본만 정식 이름으로 바꾸고,
  // 40자 줄로 붙여 쓴 답안에서 법령명 앞에 딸려 붙은 한글은 공백으로 떼어 낸다.
  const queryText = separateStatuteNameBoundaries(
    normalizeLawAbbreviations(text),
  );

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
        arguments: { [cachedVerifyToolParam]: queryText.slice(0, 8000) },
      },
      id: 3,
      sessionId,
      timeoutMs: remainingMs,
    });

    // 자르기 전 원문 전체에서 파싱해야 JSON이 중간에 끊기지 않는다.
    const fullText = extractTextFromMcpToolResult(callRes.result);
    const { items, dropped } = parseVerifyCitationsInternal(fullText);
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
      // 법령명이 없어 대조에서 뺀 인용 수(로그·디버그용)
      droppedNonStatute: dropped,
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
