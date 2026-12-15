/**
 * CPLA 트레이너 — 답안지 레이아웃 공통 모듈
 *
 * 실전 모의고사 작성 화면과 빨간펜 첨삭 답안지가 **같은 22줄 × 40자 규격**을 쓰도록
 * 페이지 분할·줄바꿈·줄 번호 계산을 이 파일 한 곳에만 둔다.
 * (브라우저에서는 window.CPLASheetLayout, 테스트에서는 같은 파일을 그대로 읽어 검증)
 */
(function (root) {
  var LINES_PER_PAGE = 22;
  var MAX_CHARS_PER_LINE = 40;

  /** "2-7" → { page: 2, line: 7, raw: "2-7" } */
  function parseLineKey(key) {
    var m = String(key == null ? "" : key).match(/^(\d+)-(\d+)$/);
    if (!m) return null;
    var page = parseInt(m[1], 10);
    var line = parseInt(m[2], 10);
    if (!page || !line) return null;
    return { page: page, line: line, raw: String(key) };
  }

  function compareLineKey(a, b) {
    if (a.page !== b.page) return a.page - b.page;
    return a.line - b.line;
  }

  /**
   * 작성 화면의 답안 맵(`{"1-1": "…", "1-2": "…"}`) → 줄 배열(페이지·줄 번호 유지).
   * 40자를 넘는 값은 40자 단위로 잘라 다음 줄로 넘긴다(작성 화면의 입력 제한과 같은 규격).
   */
  function answersToLines(answers) {
    if (!answers || typeof answers !== "object") return [];
    var keys = Object.keys(answers).map(parseLineKey).filter(Boolean).sort(compareLineKey);
    var out = [];
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var text = String(answers[k.raw] == null ? "" : answers[k.raw]).replace(/\r/g, "");
      if (text.length <= MAX_CHARS_PER_LINE) {
        out.push({ page: k.page, line: k.line, text: text });
        continue;
      }
      for (var c = 0; c < text.length; c += MAX_CHARS_PER_LINE) {
        out.push({ page: k.page, line: k.line, text: text.slice(c, c + MAX_CHARS_PER_LINE), overflow: c > 0 });
      }
    }
    return out;
  }

  /**
   * 채점 서버로 보내는 답안 전문 — 작성 화면이 늘 쓰던 규격(줄바꿈으로 잇고 빈 줄 제외) 그대로.
   */
  function answersToFullAnswer(answers) {
    return answersToLines(answers)
      .map(function (l) {
        return l.text;
      })
      .filter(function (t) {
        return String(t).trim();
      })
      .join("\n");
  }

  /** 줄 배열 → 22줄 단위 페이지 구조 */
  function linesToPages(lines) {
    var pages = [];
    var list = Array.isArray(lines) ? lines : [];
    var total = Math.max(1, Math.ceil(list.length / LINES_PER_PAGE));
    for (var p = 1; p <= total; p++) {
      var pageLines = [];
      for (var i = 0; i < LINES_PER_PAGE; i++) {
        var idx = (p - 1) * LINES_PER_PAGE + i;
        var item = list[idx];
        pageLines.push({ line: i + 1, text: item ? String(item.text == null ? "" : item.text) : "" });
      }
      pages.push({ page: p, lines: pageLines });
    }
    return pages;
  }

  /**
   * 저장된 답안 맵 → 페이지 구조.
   * 작성 화면에서 비워 둔 줄도 빈 줄로 남겨 페이지 구성과 줄 번호를 그대로 되살린다.
   */
  function paginateAnswers(answers) {
    var lines = answersToLines(answers);
    if (!lines.length) return [{ page: 1, lines: emptyLines(1) }];
    var maxRow = 0;
    for (var i = 0; i < lines.length; i++) {
      var row = (lines[i].page - 1) * LINES_PER_PAGE + (lines[i].line - 1);
      if (row > maxRow) maxRow = row;
    }
    var pages = linesToPages(new Array(maxRow + 1).fill("").map(function () {
      return { text: "" };
    }));
    for (var j = 0; j < lines.length; j++) {
      var item = lines[j];
      var page = pages[item.page - 1];
      if (!page) continue;
      var target = page.lines[item.line - 1];
      if (!target) continue;
      // 같은 줄에 40자를 넘긴 값이 있으면 다음 줄로 이어 붙인다.
      target.text = item.overflow ? target.text + item.text : item.text;
    }
    return pages;
  }

  function emptyLines(page) {
    var out = [];
    for (var i = 0; i < LINES_PER_PAGE; i++) out.push({ line: i + 1, text: "" });
    return out;
  }

  /**
   * 답안 전문(줄바꿈 포함 문자열) → 페이지 구조.
   * 저장된 줄 정보가 없는 예전 기록을 그릴 때 쓴다.
   */
  function paginateText(text) {
    var raw = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    var flat = [];
    var rows = raw.split("\n");
    for (var i = 0; i < rows.length; i++) {
      var s = rows[i];
      if (s.length <= MAX_CHARS_PER_LINE) {
        flat.push({ text: s });
        continue;
      }
      for (var c = 0; c < s.length; c += MAX_CHARS_PER_LINE) {
        flat.push({ text: s.slice(c, c + MAX_CHARS_PER_LINE) });
      }
    }
    if (!flat.length) flat.push({ text: "" });
    return linesToPages(flat);
  }

  /** 한 페이지에서 실제로 쓴 마지막 줄 번호 (빈 페이지면 0) */
  function filledLineCount(page) {
    if (!page || !Array.isArray(page.lines)) return 0;
    var last = 0;
    for (var i = 0; i < page.lines.length; i++) {
      if (String(page.lines[i].text || "").trim()) last = page.lines[i].line;
    }
    return last;
  }

  /** 작성한 페이지까지만 남긴다 — 1장짜리 답안지에 빈 2~8쪽을 만들지 않는다. */
  function trimToWritten(pages) {
    var list = Array.isArray(pages) ? pages : [];
    var last = 0;
    for (var i = 0; i < list.length; i++) {
      if (filledLineCount(list[i]) > 0) last = list[i].page;
    }
    if (!last) return list.slice(0, 1);
    return list.slice(0, last);
  }

  /** 페이지 구조 → 답안 전문 */
  function pagesToText(pages) {
    var out = [];
    (Array.isArray(pages) ? pages : []).forEach(function (p) {
      p.lines.forEach(function (l) {
        out.push(String(l.text || ""));
      });
    });
    return out.join("\n");
  }

  var api = {
    LINES_PER_PAGE: LINES_PER_PAGE,
    MAX_CHARS_PER_LINE: MAX_CHARS_PER_LINE,
    parseLineKey: parseLineKey,
    compareLineKey: compareLineKey,
    answersToLines: answersToLines,
    answersToFullAnswer: answersToFullAnswer,
    linesToPages: linesToPages,
    paginateAnswers: paginateAnswers,
    paginateText: paginateText,
    filledLineCount: filledLineCount,
    trimToWritten: trimToWritten,
    pagesToText: pagesToText,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.CPLASheetLayout = api;
})(typeof window !== "undefined" ? window : globalThis);
