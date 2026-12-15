/**
 * CPLA 트레이너 — 빨간펜 첨삭 원문 매칭 엔진
 *
 * 첨삭 결과를 반드시 세 갈래로 나눈다.
 *  - inline : 답안 원문 안에서 위치가 하나로 확정된 첨삭 (본문 밑줄 + 여백 코멘트)
 *  - missing: 실제로 빠진 쟁점·분량 보완 (하단 요약)
 *  - general: 위치를 특정할 수 없는 첨삭 (매칭 실패·중복 구절 위치 불확실·겹침) → 하단 요약
 *
 * 위치는 공백·줄바꿈을 무시한 정규화 인덱스로 찾고, 다시 페이지·줄·칸으로 되돌린다.
 * 여러 줄·여러 페이지에 걸친 구절은 줄마다 조각으로 나눠 <mark>를 따로 감싼다.
 */
(function (root) {
  var CIRCLED = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩"];
  var TYPE_PRIORITY = { error: 0, weak: 1, good: 2 };
  var MIN_QUOTE_LEN = 4; // 정규화 기준 글자 수 — 너무 짧은 인용은 위치가 우연히 겹치기 쉽다
  var MIN_KEEP_LEN = 4; // 겹침을 잘라낸 뒤 남는 조각의 최소 길이

  function normalizeQuote(value) {
    return String(value == null ? "" : value).replace(/\s+/g, "");
  }

  function isBlankChar(ch) {
    return /\s/.test(ch);
  }

  /** 페이지 구조 → 공백 제거 문자열 + (정규화 인덱스 → 페이지·줄·칸) 매핑 */
  function buildIndex(pages) {
    var chars = [];
    var map = [];
    (Array.isArray(pages) ? pages : []).forEach(function (page) {
      (page && page.lines ? page.lines : []).forEach(function (line) {
        var text = String(line.text == null ? "" : line.text);
        for (var i = 0; i < text.length; i++) {
          var ch = text.charAt(i);
          if (isBlankChar(ch)) continue;
          chars.push(ch);
          map.push({ page: page.page, line: line.line, ch: i });
        }
      });
    });
    return { text: chars.join(""), map: map };
  }

  function findAll(haystack, needle) {
    var hits = [];
    if (!needle) return hits;
    var from = 0;
    while (from <= haystack.length) {
      var at = haystack.indexOf(needle, from);
      if (at < 0) break;
      hits.push(at);
      from = at + 1;
    }
    return hits;
  }

  /**
   * 인용 구절의 위치 후보.
   * @returns {{status: "unique"|"ambiguous"|"not_found"|"too_short", range?: {start:number,end:number}, count:number}}
   */
  function locateQuote(index, quote, contextHint) {
    var q = normalizeQuote(quote);
    if (q.length < MIN_QUOTE_LEN) return { status: "too_short", count: 0 };
    var hits = findAll(index.text, q);
    if (!hits.length) return { status: "not_found", count: 0 };
    var ranges = hits.map(function (start) {
      return { start: start, end: start + q.length };
    });
    if (ranges.length === 1) return { status: "unique", range: ranges[0], count: 1 };

    // 같은 구절이 여러 번: contextHint(앞뒤 문맥)로 하나만 남길 수 있을 때 인라인 표시.
    var hint = normalizeQuote(contextHint);
    if (hint.length >= q.length) {
      var hintHits = findAll(index.text, hint);
      if (hintHits.length) {
        var narrowed = ranges.filter(function (r) {
          return hintHits.some(function (h) {
            return r.start >= h && r.end <= h + hint.length;
          });
        });
        if (narrowed.length === 1) return { status: "unique", range: narrowed[0], count: 1 };
        if (narrowed.length > 1) return { status: "ambiguous", count: narrowed.length };
      }
    }
    return { status: "ambiguous", count: ranges.length };
  }

  /** 정규화 구간 → 페이지·줄별 조각 [{page, line, startCh, endCh}] (endCh 미포함) */
  function toLineSegments(index, start, end) {
    var segs = [];
    var cur = null;
    for (var i = start; i < end && i < index.map.length; i++) {
      var pos = index.map[i];
      // 같은 줄 안이면 사이에 공백이 있어도 한 덩어리로 잇는다(공백은 밑줄 안에 들어간다).
      if (cur && cur.page === pos.page && cur.line === pos.line) {
        cur.endCh = pos.ch + 1;
        continue;
      }
      if (cur) segs.push(cur);
      cur = { page: pos.page, line: pos.line, startCh: pos.ch, endCh: pos.ch + 1 };
    }
    if (cur) segs.push(cur);
    return segs;
  }

  /** 겹치는 구간을 빼고 남는 조각들 */
  function subtractRange(range, taken) {
    var pieces = [{ start: range.start, end: range.end }];
    taken.forEach(function (t) {
      var next = [];
      pieces.forEach(function (p) {
        if (t.end <= p.start || t.start >= p.end) {
          next.push(p);
          return;
        }
        if (t.start > p.start) next.push({ start: p.start, end: t.start });
        if (t.end < p.end) next.push({ start: t.end, end: p.end });
      });
      pieces = next;
    });
    return pieces.filter(function (p) {
      return p.end - p.start >= MIN_KEEP_LEN;
    });
  }

  function typeOf(value) {
    var t = String(value == null ? "" : value).toLowerCase();
    return TYPE_PRIORITY[t] === undefined ? "weak" : t;
  }

  function circular(n) {
    return CIRCLED[n - 1] || "(" + n + ")";
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /**
   * 첨삭 목록을 답안지에 배치한다.
   * @param {Array} pages 레이아웃 페이지 구조
   * @param {Array} annotations 서버가 검증한 inlineAnnotations
   */
  function matchAnnotations(pages, annotations) {
    var index = buildIndex(pages);
    var candidates = [];
    var general = [];

    (Array.isArray(annotations) ? annotations : []).forEach(function (item, i) {
      if (!item || typeof item !== "object") return;
      var found = locateQuote(index, item.quote, item.contextHint);
      if (found.status === "unique") {
        candidates.push({
          id: "a" + i,
          order: i,
          quote: String(item.quote == null ? "" : item.quote),
          contextHint: String(item.contextHint == null ? "" : item.contextHint),
          type: typeOf(item.type),
          label: String(item.label == null ? "" : item.label),
          comment: String(item.comment == null ? "" : item.comment),
          sourceId: String(item.sourceId == null ? "" : item.sourceId),
          range: found.range,
          trimmed: false,
        });
        return;
      }
      general.push({
        type: typeOf(item.type),
        label: String(item.label == null ? "" : item.label),
        comment: String(item.comment == null ? "" : item.comment),
        sourceId: String(item.sourceId == null ? "" : item.sourceId),
        quote: String(item.quote == null ? "" : item.quote),
        reason: found.status,
      });
    });

    // 우선순위(오류 > 보완 > 우수) 높은 항목부터 자리를 잡고, 겹치는 부분은 잘라 낸다.
    candidates.sort(function (a, b) {
      var pa = TYPE_PRIORITY[a.type];
      var pb = TYPE_PRIORITY[b.type];
      if (pa !== pb) return pa - pb;
      if (a.range.start !== b.range.start) return a.range.start - b.range.start;
      return b.range.end - b.range.start - (a.range.end - a.range.start);
    });

    var taken = [];
    var inline = [];
    candidates.forEach(function (c) {
      var pieces = subtractRange(c.range, taken);
      if (!pieces.length) {
        general.push({
          type: c.type,
          label: c.label,
          comment: c.comment,
          sourceId: c.sourceId,
          quote: c.quote,
          reason: "overlap",
        });
        return;
      }
      var pick = pieces.slice().sort(function (a, b) {
        return b.end - b.start - (a.end - a.start);
      })[0];
      if (pick.start !== c.range.start || pick.end !== c.range.end) c.trimmed = true;
      c.range = pick;
      taken.push(pick);
      inline.push(c);
    });

    // 읽는 순서대로 번호를 매긴다.
    inline.sort(function (a, b) {
      if (a.range.start !== b.range.start) return a.range.start - b.range.start;
      return TYPE_PRIORITY[a.type] - TYPE_PRIORITY[b.type];
    });
    inline.forEach(function (item, i) {
      item.number = i + 1;
      item.badge = circular(i + 1);
      item.segments = toLineSegments(index, item.range.start, item.range.end);
      var first = item.segments[0] || { page: 1, line: 1, startCh: 0 };
      item.page = first.page;
      item.line = first.line;
    });

    return { inline: inline, general: general, index: index };
  }

  /** 한 줄에 붙은 첨삭 조각들 → 그 줄에 그릴 구간 목록 */
  function segmentsForLine(matched, page, line) {
    var out = [];
    (matched && matched.inline ? matched.inline : []).forEach(function (item) {
      item.segments.forEach(function (seg, segIdx) {
        if (seg.page !== page || seg.line !== line) return;
        out.push({
          id: item.id,
          number: item.number,
          badge: item.badge,
          type: item.type,
          label: item.label,
          start: seg.startCh,
          end: seg.endCh,
          // 번호 배지는 여러 줄에 걸친 첨삭에서도 첫 줄 조각에만 한 번 붙인다.
          isFirst: segIdx === 0,
        });
      });
    });
    return out.sort(function (a, b) {
      return a.start - b.start;
    });
  }

  /**
   * 답안 한 줄을 첨삭 표시가 들어간 HTML로 만든다. (원문 글자·공백·순서는 그대로)
   * 번호 배지는 절대 위치라서 40자 줄 폭을 밀지 않는다.
   * 여러 줄에 걸친 첨삭은 첫 줄 조각에만 배지를 붙인다(isFirst === false 인 조각은 배지 없음).
   */
  function renderAnnotatedLine(text, segments) {
    var src = String(text == null ? "" : text);
    var segs = (Array.isArray(segments) ? segments : [])
      .filter(function (s) {
        return s && s.end > s.start && s.start >= 0 && s.start < src.length + 1;
      })
      .slice()
      .sort(function (a, b) {
        return a.start - b.start;
      });
    var html = "";
    var pos = 0;
    for (var i = 0; i < segs.length; i++) {
      var seg = segs[i];
      var start = Math.max(seg.start, pos);
      var end = Math.min(seg.end, src.length);
      if (end <= start) continue;
      if (start > pos) html += escapeHtml(src.slice(pos, start));
      var inner = escapeHtml(src.slice(start, end));
      var badge = seg.isFirst === false ? "" : '<span class="rp-badge" aria-hidden="true">' + escapeHtml(seg.badge) + "</span>";
      html +=
        '<mark class="rp-mark rp-type-' +
        escapeHtml(seg.type) +
        '" data-rp-id="' +
        escapeHtml(seg.id) +
        '" data-rp-n="' +
        escapeHtml(String(seg.number)) +
        '">' +
        badge +
        inner +
        "</mark>";
      pos = end;
    }
    if (pos < src.length) html += escapeHtml(src.slice(pos));
    return html;
  }

  var api = {
    CIRCLED: CIRCLED,
    TYPE_PRIORITY: TYPE_PRIORITY,
    normalizeQuote: normalizeQuote,
    buildIndex: buildIndex,
    locateQuote: locateQuote,
    toLineSegments: toLineSegments,
    subtractRange: subtractRange,
    matchAnnotations: matchAnnotations,
    segmentsForLine: segmentsForLine,
    renderAnnotatedLine: renderAnnotatedLine,
    escapeHtml: escapeHtml,
    circular: circular,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.CPLARedPenMatcher = api;
})(typeof window !== "undefined" ? window : globalThis);
