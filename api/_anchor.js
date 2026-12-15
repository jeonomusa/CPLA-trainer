/**
 * 원문 인용(anchor) 검증 헬퍼 — 서버 전용
 *
 * AI는 원문을 다시 쓰지 않고 "시작 인용 / 끝 인용"만 돌려준다.
 * 이 모듈이 그 인용을 실제 원문에서 찾에 오프셋으로 바꾸고, 원문 그대로의 구간을 확정한다.
 *
 * 브라우저 쪽 같은 기능은 js/pdf-extract.js 에 있다(번들 없이 각자 배포되므로 구현이 둘이다).
 * scripts/study-library.test.mjs 가 두 구현에 같은 입력을 넣어 결과가 같은지 검사한다.
 */

/** 공백만 무시한 비교용 문자열과 원문 인덱스 대응표 */
export function buildNormIndex(text) {
  const s = String(text || "");
  const chars = [];
  const map = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (/\s/.test(ch)) continue;
    chars.push(ch);
    map.push(i);
  }
  return { norm: chars.join(""), map, length: s.length };
}

export function normalizeForMatch(s) {
  return String(s || "").replace(/\s+/g, "");
}

/** 인용 문자열을 원문에서 찾는다 — 공백 차이는 무시하고 원문 그대로의 [start,end) 오프셋을 준다 */
export function findQuote(text, quote, index) {
  const q = normalizeForMatch(quote);
  if (!q) return { found: false, count: 0, start: -1, end: -1, reason: "empty_quote" };
  const idx = index || buildNormIndex(text);
  if (q.length > idx.norm.length) {
    return { found: false, count: 0, start: -1, end: -1, reason: "quote_longer_than_text" };
  }
  const first = idx.norm.indexOf(q);
  if (first < 0) return { found: false, count: 0, start: -1, end: -1, reason: "not_found" };

  let count = 0;
  let at = first;
  while (at >= 0) {
    count++;
    at = idx.norm.indexOf(q, at + 1);
    if (count > 50) break;
  }

  const start = idx.map[first];
  const normEnd = first + q.length - 1;
  const end = idx.map[normEnd] + 1;
  return { found: true, count, start, end, reason: count > 1 ? "ambiguous" : "ok" };
}

/** 시작·끝 인용으로 원문 구간을 자른다. 두 인용 중 하나라도 원문에 없으면 실패한다 */
export function sliceByAnchors(text, startQuote, endQuote, index) {
  const idx = index || buildNormIndex(text);
  const s = findQuote(text, startQuote, idx);
  if (!s.found) return { ok: false, reason: "start_anchor_not_found", detail: s.reason };
  let end = text.length;
  let endInfo = null;
  if (endQuote) {
    endInfo = findQuote(text, endQuote, idx);
    if (!endInfo.found) return { ok: false, reason: "end_anchor_not_found", detail: endInfo.reason };
    if (endInfo.start < s.start) return { ok: false, reason: "anchors_out_of_order" };
    end = endInfo.end;
  }
  return {
    ok: true,
    start: s.start,
    end,
    text: text.slice(s.start, end),
    startCount: s.count,
    endCount: endInfo ? endInfo.count : 0,
  };
}

export const SEGMENT_TYPES = ["question", "model_answer", "instructor_feedback", "score_table", "student_answer", "other"];

export const SEGMENT_LABELS = {
  question: "문제",
  model_answer: "강사 모범답안",
  instructor_feedback: "강사 채점평",
  score_table: "강사 배점표",
  student_answer: "수험생 답안·성적자료",
  other: "기타",
};

export function previewOf(text, n) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  const limit = n || 80;
  return s.length > limit ? s.slice(0, limit) + "…" : s;
}
