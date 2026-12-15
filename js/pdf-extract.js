/**
 * CPLA 트레이너 — PDF 추출 엔진 (통합 학습자료실 Phase 1)
 *
 * 목적
 *  - pdf.js 텍스트 아이템을 "줄·칸·문단"이 살아 있는 페이지 원문으로 복원한다.
 *    (기존 app.js `items.map(it => it.str).join(' ')` 는 줄·표 구조를 전부 잃는다)
 *  - 페이지마다 텍스트/이미지/벡터도형 신호를 모아 "원본 확인이 필요한 페이지"를 표시한다.
 *    (§6: 텍스트 길이만으로 이미지 페이지를 판별하지 않는다)
 *  - 회차(모의고사) 경계를 로컬 규칙으로 먼저 감지한다. AI 감지 결과와 대조할 기준선이다.
 *  - AI가 돌려준 "원문 인용(anchor)"을 원문에서 찾아 오프셋으로 바꾼다.
 *    AI는 원문을 다시 쓰지 않고, 코드가 원문을 그대로 잘라 쓴다(§5.2).
 *
 * 원칙
 *  - 이 모듈은 어떤 텍스트도 절단(truncate)·수정하지 않는다. 길이 제한은 호출 측이 판단한다.
 *  - 브라우저·Node(vm 테스트) 양쪽에서 동작하도록 순수 함수만 둔다(pdf.js 의존 없음).
 */
(function (root) {
  "use strict";

  var VERSION = "1.0.0";

  // ---------------------------------------------------------------- 유틸

  function isNum(v) {
    return typeof v === "number" && isFinite(v);
  }

  function median(nums) {
    var arr = (nums || []).filter(isNum).slice().sort(function (a, b) {
      return a - b;
    });
    if (!arr.length) return 0;
    var mid = Math.floor(arr.length / 2);
    return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
  }

  function round1(v) {
    return Math.round(v * 10) / 10;
  }

  function countMatches(str, re) {
    var m = String(str || "").match(re);
    return m ? m.length : 0;
  }

  var HANGUL_RE = /[\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F]/g;
  var LETTER_RE = /[A-Za-z\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F\u4E00-\u9FFF]/g;
  var PUNCT_RE = /[!-/:-@\[-`{-~¡-¿×÷]/g;

  /** 한글 비율·기호 비율 — 텍스트 레이어가 깨진(ToUnicode 손상) 페이지 판별용 */
  function textStats(text) {
    var s = String(text || "");
    var compact = s.replace(/\s/g, "");
    var total = compact.length;
    var hangul = countMatches(s, HANGUL_RE);
    var letters = countMatches(s, LETTER_RE);
    var punct = countMatches(s, PUNCT_RE);
    return {
      chars: s.length,
      compactChars: total,
      lines: s ? s.split("\n").length : 0,
      hangul: hangul,
      letters: letters,
      hangulRatio: total ? hangul / total : 0,
      letterRatio: total ? letters / total : 0,
      punctRatio: total ? punct / total : 0,
    };
  }

  // ---------------------------------------------------------------- 1. 페이지 텍스트 복원

  var DEFAULT_LAYOUT = {
    lineToleranceFactor: 0.55, // 같은 줄로 묶을 세로 허용 오차(글자 크기 배수)
    minLineTolerance: 1.8, //    최소 허용 오차(pt)
    spaceGapFactor: 0.16, //     단어 사이 공백으로 볼 가로 간격(글자 크기 배수)
    cellGapFactor: 1.2, //      표 칸 구분자(\t)로 볼 가로 간격
  };

  function itemGeometry(it) {
    var tr = it && it.transform;
    return {
      str: it && typeof it.str === "string" ? it.str : "",
      x: isNum(tr && tr[4]) ? tr[4] : 0,
      y: isNum(tr && tr[5]) ? tr[5] : 0,
      w: isNum(it && it.width) ? it.width : 0,
      h: isNum(it && it.height) && it.height > 0 ? it.height : 10,
      eol: !!(it && it.hasEOL),
    };
  }

  /**
   * pdf.js `page.getTextContent().items` → { text, lines, stats, paragraphBreaks }
   *  - 텍스트 아이템을 baseline(y)으로 줄 묶음 → x 순 정렬 → 간격에 따라 공백/칸 구분자 삽입
   *  - text 는 줄을 '\n' 으로만 잇는다(빈 줄 없음). 문단 후보는 paragraphBreaks 로 따로 준다.
   *  - 어떤 경우에도 문자열을 자르지 않는다.
   */
  function assemblePageText(items, options) {
    var opt = {};
    for (var k in DEFAULT_LAYOUT) opt[k] = DEFAULT_LAYOUT[k];
    if (options) for (var k2 in options) opt[k2] = options[k2];

    var geo = [];
    for (var i = 0; i < (items || []).length; i++) {
      var g = itemGeometry(items[i]);
      if (!g.str) continue;
      geo.push(g);
    }

    var rows = [];
    for (var idx = 0; idx < geo.length; idx++) {
      var it = geo[idx];
      var matched = null;
      for (var r = 0; r < rows.length; r++) {
        var tol = Math.max(opt.minLineTolerance, opt.lineToleranceFactor * Math.min(rows[r].h, it.h));
        if (Math.abs(rows[r].y - it.y) <= tol) {
          matched = rows[r];
          break;
        }
      }
      if (!matched) {
        matched = { y: it.y, h: it.h, parts: [] };
        rows.push(matched);
      } else if (it.h > matched.h) {
        matched.h = it.h;
      }
      matched.parts.push(it);
      if (it.eol) matched.eolBeforeNext = true;
    }

    rows.sort(function (a, b) {
      return b.y - a.y;
    });

    var lines = [];
    for (var ri = 0; ri < rows.length; ri++) {
      var row = rows[ri];
      row.parts.sort(function (a, b) {
        return a.x - b.x;
      });
      var size = row.h || 10;
      var out = "";
      var prev = null;
      var wideGaps = 0;
      for (var pi = 0; pi < row.parts.length; pi++) {
        var p = row.parts[pi];
        var piece = p.str.replace(/[ \t]+/g, " ");
        if (prev) {
          var gap = p.x - (prev.x + prev.w);
          var sep = "";
          if (gap > opt.cellGapFactor * size) {
            sep = "\t";
            wideGaps++;
          } else if (gap > opt.spaceGapFactor * size) {
            sep = " ";
          }
          if (sep === " " && / $/.test(out)) sep = "";
          if (sep && /^ /.test(piece)) piece = piece.replace(/^ /, "");
          out += sep;
        }
        out += piece;
        prev = p;
      }
      var text = out.replace(/[ ]+$/g, "").replace(/^\t+/, "");
      if (!text.replace(/\s/g, "")) continue;
      lines.push({
        text: text,
        y: round1(row.y),
        x0: round1(row.parts[0].x),
        x1: round1(row.parts[row.parts.length - 1].x + row.parts[row.parts.length - 1].w),
        size: round1(size),
        wideGaps: wideGaps,
        cells: text.indexOf("\t") >= 0 ? text.split(/\t+/).filter(function (c) {
          return c.replace(/\s/g, "");
        }).length : 1,
      });
    }

    var gaps = [];
    for (var li = 1; li < lines.length; li++) gaps.push(lines[li - 1].y - lines[li].y);
    var medGap = median(gaps);

    var paragraphBreaks = [];
    if (medGap > 0) {
      for (var gi = 1; gi < lines.length; gi++) {
        var gap2 = lines[gi - 1].y - lines[gi].y;
        if (gap2 > 1.45 * medGap) paragraphBreaks.push(gi);
      }
    }

    var text2 = lines
      .map(function (l) {
        return l.text;
      })
      .join("\n");

    return {
      text: text2,
      lines: lines,
      paragraphBreaks: paragraphBreaks,
      stats: {
        items: geo.length,
        lines: lines.length,
        chars: text2.length,
        tableLines: lines.filter(function (l) {
          return l.wideGaps > 0;
        }).length,
        medianGap: round1(medGap),
      },
    };
  }

  // ---------------------------------------------------------------- 2. 페이지 신호(텍스트/이미지/도형)

  var IMAGE_OPS = ["paintImageXObject", "paintInlineImageXObject", "paintImageMaskXObject", "paintSolidColorImageMask"];
  var VECTOR_OPS = ["constructPath", "stroke", "fill", "eoFill", "closeStroke", "closeFillStroke", "fillStroke"];

  /**
   * pdf.js operator list → 이미지/벡터 연산 개수
   * @param {Array<number>} fnArray page.getOperatorList().fnArray
   * @param {Object} OPS pdfjsLib.OPS (연산자 이름 → 코드)
   */
  function summarizeOperators(fnArray, OPS) {
    var out = { total: (fnArray || []).length, image: 0, vector: 0, byName: {} };
    if (!OPS || !fnArray) return out;
    var codeToName = {};
    for (var name in OPS) codeToName[OPS[name]] = name;
    for (var i = 0; i < fnArray.length; i++) {
      var nm = codeToName[fnArray[i]];
      if (!nm) continue;
      out.byName[nm] = (out.byName[nm] || 0) + 1;
      if (IMAGE_OPS.indexOf(nm) >= 0) out.image++;
      else if (VECTOR_OPS.indexOf(nm) >= 0) out.vector++;
    }
    return out;
  }

  /**
   * 페이지 상태 판정 — §6 표
   *  text        : 일반 텍스트
   *  text+image  : 텍스트·이미지 혼합 → 원본 확인 표시
   *  scan        : 스캔 이미지 중심(텍스트 레이어 없음/깨짐) → OCR·수동 확인 필요
   *  empty       : 텍스트도 이미지도 없음
   * 표·도식 신호는 kind 와 별도 플래그로 준다(절대 기준으로 쓰지 않는다).
   */
  function classifyPage(input) {
    var text = String((input && input.text) || "");
    var stats = textStats(text);
    var ops = (input && input.ops) || { image: 0, vector: 0, total: 0 };
    var layout = (input && input.layout) || null;

    var tableLines = layout && layout.stats ? layout.stats.tableLines : 0;
    var lineCount = layout && layout.stats ? layout.stats.lines : stats.lines;
    var tableScore = lineCount ? Math.min(1, tableLines / lineCount) : 0;

    // 깨진 텍스트 레이어: 한글이 거의 없는데 기호·자모 파편만 있는 경우
    var garbled = stats.compactChars >= 12 && stats.hangulRatio < 0.02 && stats.punctRatio > 0.12;

    var hasImage = ops.image > 0;
    var kind;
    if (garbled && hasImage) kind = "scan";
    else if (stats.compactChars < 12) kind = hasImage ? "scan" : "empty";
    else if (hasImage) kind = "text+image";
    else kind = "text";

    var flags = {
      hasImage: hasImage,
      garbledText: garbled,
      tableLikely: tableScore >= 0.3 || (ops.vector >= 40 && tableScore >= 0.15),
      vectorTableLikely: ops.vector >= 20 && tableScore >= 0.2,
      figureLikely: hasImage,
    };

    var review = "none";
    var reviewReason = "";
    if (kind === "scan") {
      review = "needs_ocr";
      reviewReason = "텍스트 레이어가 없거나 깨져 이미지에서만 읽을 수 있습니다.";
    } else if (kind === "empty") {
      review = "needs_manual";
      reviewReason = "이 페이지에서 글자·이미지를 찾지 못했습니다.";
    } else if (hasImage) {
      review = "check_original";
      reviewReason = "이미지가 포함된 페이지입니다(도식·표·캡처). 원본 페이지와 대조하세요.";
    } else if (flags.tableLikely) {
      review = "check_original";
      reviewReason = "표 형태(여러 칸)로 보이는 줄이 많습니다. 표 구조를 원본과 대조하세요.";
    }

    return {
      kind: kind,
      review: review,
      reviewReason: reviewReason,
      flags: flags,
      textStats: stats,
      tableScore: round1(tableScore * 100) / 100,
      ops: { total: ops.total || 0, image: ops.image || 0, vector: ops.vector || 0 },
    };
  }

  // ---------------------------------------------------------------- 3. 머리말·꼬리말

  function normalizeRepeatedLine(line) {
    return String(line || "")
      .replace(/[0-9]+/g, "#")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * 여러 페이지에 반복되는 머리말/꼬리말 패턴을 찾는다(원문은 지우지 않고 후보만 보고).
   * @param {Array<{page:number,text:string}>} pages
   */
  function detectRepeatedLines(pages, options) {
    var opt = options || {};
    var minCount = opt.minCount || Math.max(3, Math.ceil((pages || []).length * 0.05));
    var bucket = { head: {}, tail: {} };

    (pages || []).forEach(function (p) {
      var lines = String(p.text || "")
        .split("\n")
        .filter(function (l) {
          return l.trim();
        });
      var head = lines.slice(0, opt.headLines || 2);
      var tail = lines.slice(-(opt.tailLines || 2));
      head.forEach(function (l) {
        var key = normalizeRepeatedLine(l);
        if (!key || key.length < 4) return;
        bucket.head[key] = bucket.head[key] || { pattern: key, sample: l.trim(), count: 0, pages: [] };
        bucket.head[key].count++;
        bucket.head[key].pages.push(p.page);
      });
      tail.forEach(function (l, i) {
        var key = normalizeRepeatedLine(l);
        if (!key || key.length < 4 || i >= tail.length) return;
        // 꼬리말의 마지막 줄은 인용문·페이지 번호가 붙는 경우가 많아 느슨하게 본다
        var slot = "tail" + (tail.length - i);
        bucket[slot] = bucket[slot] || {};
        var b = bucket[slot];
        b[key] = b[key] || { pattern: key, sample: l.trim(), count: 0, pages: [] };
        b[key].count++;
        b[key].pages.push(p.page);
      });
    });

    function pick(map) {
      return Object.keys(map || {})
        .map(function (k) {
          return map[k];
        })
        .filter(function (v) {
          return v.count >= minCount;
        })
        .sort(function (a, b) {
          return b.count - a.count;
        })
        .map(function (v) {
          return { pattern: v.pattern, sample: v.sample, count: v.count, firstPages: v.pages.slice(0, 5) };
        });
    }

    return { headers: pick(bucket.head), footers: pick(bucket.tail1 || bucket.tail), minCount: minCount };
  }

  /** 반복 머리말/꼬리말을 뺀 사본 — 원문(text)은 그대로 두고 AI 전달용으로만 쓴다 */
  function stripRepeatedLines(pages, repeated) {
    var patterns = {}
    ;((repeated && repeated.headers) || []).forEach(function (h) {
      patterns[h.pattern] = true;
    })
    ;((repeated && repeated.footers) || []).forEach(function (f) {
      patterns[f.pattern] = true;
    });
    return (pages || []).map(function (p) {
      var lines = String(p.text || "").split("\n");
      var kept = lines.filter(function (l) {
        var key = normalizeRepeatedLine(l);
        if (!key) return true;
        return !patterns[key];
      });
      return { page: p.page, text: kept.join("\n"), removed: lines.length - kept.length };
    });
  }

  // ---------------------------------------------------------------- 4. 회차 감지(로컬 규칙)

  var ROUND_HEAD_RE = /(?:^|\s)\[?\s*제\s*(\d+)\s*회/;
  // 회차 표지 문구: "GS 2기 (주말반) 제1회." 또는 "[제1회 모의고사 채점기준표]"
  var COVER_RE = /주말반\s*\)?\s*제\s*(\d+)\s*회\s*[.)]/;
  var TABLE_COVER_RE = /\[?\s*제\s*(\d+)\s*회\s*모의고사\s*채점기준표/;

  function roundMarkerOf(line) {
    var cover = String(line || "").match(COVER_RE);
    if (cover) return { roundNo: parseInt(cover[1], 10), kind: "cover" };
    var table = String(line || "").match(TABLE_COVER_RE);
    if (table) return { roundNo: parseInt(table[1], 10), kind: "score_table" };
    return null;
  }

  /**
   * 페이지 머리 줄에서 "제N회" 표지를 찾아 회차 경계를 만든다.
   * AI 감지(detect_rounds)의 기준선이며, AI 없이도 동작해야 한다.
   * @param {Array<{page:number,text:string,head?:string}>} pages
   */
  function detectRounds(pages) {
    var markers = [];
    var secondary = [];
    (pages || []).forEach(function (p) {
      var lines = String(p.text || p.head || "")
        .split("\n")
        .filter(function (l) {
          return l.trim();
        });
      var scan = lines.slice(0, 6);
      for (var i = 0; i < scan.length; i++) {
        var mk = roundMarkerOf(scan[i]);
        if (!mk) continue;
        var isTable = mk.kind === "score_table" || /채점기준표/.test(scan.join(" "));
        markers.push({
          page: p.page,
          roundNo: mk.roundNo,
          kind: mk.kind,
          line: scan[i].trim(),
          title: extractRoundTitle(scan[i]),
          hasScoreTable: isTable,
        });
        break;
      }
      // 표지가 아닌 "제N회" 언급(예: "GS 2기 제1회 모의고사 채점평", "제 2 회 (4월 18일 시행)")
      var broad = lines.slice(0, 2).join(" ").match(ROUND_HEAD_RE);
      if (broad) secondary.push({ page: p.page, roundNo: parseInt(broad[1], 10), line: lines[0].trim().slice(0, 120) });
    });

    if (!markers.length) {
      var last = pages && pages.length ? pages[pages.length - 1].page : 0;
      return {
        rounds: last
          ? [{ roundId: "r1", roundNo: 1, title: "", startPage: 1, endPage: last, confidence: 0.2, detectedBy: "none", needsManual: true, markers: [] }]
          : [],
        needsManual: true,
      };
    }

    var lastPage = pages && pages.length ? pages[pages.length - 1].page : markers[markers.length - 1].page;
    // 같은 회차 번호가 연달아 나오면(표지·배점표가 두 번 찍힌 경우) 한 회차로 묷는다.
    var groups = [];
    markers.forEach(function (mk) {
      var g = groups[groups.length - 1];
      if (g && g.roundNo === mk.roundNo) {
        g.markers.push(mk.line);
        g.hasScoreTable = g.hasScoreTable || mk.hasScoreTable;
        return;
      }
      groups.push({ roundNo: mk.roundNo, startPage: mk.page, markers: [mk.line], hasScoreTable: mk.hasScoreTable, title: mk.title });
    });

    var rounds = groups.map(function (g, i) {
      var next = groups[i + 1];
      var endPage = next ? next.startPage - 1 : lastPage;
      // 범위 안에 다른 회차 언급이 섞여 있으면 표시한다(자동 보정하지 않음)
      var embedded = secondary.filter(function (s) {
        return s.page >= g.startPage && s.page <= endPage && s.roundNo !== g.roundNo && markers.every(function (m) {
          return m.page !== s.page;
        });
      });
      return {
        roundId: "r" + (i + 1),
        roundNo: g.roundNo,
        title: g.title,
        startPage: g.startPage,
        endPage: endPage,
        confidence: g.hasScoreTable ? 0.9 : 0.6,
        detectedBy: "local",
        hasScoreTable: !!g.hasScoreTable,
        markers: g.markers,
        embeddedOtherRounds: embedded.map(function (s) {
          return { page: s.page, roundNo: s.roundNo, line: s.line };
        }),
      };
    });

    return { rounds: rounds, secondaryMarkers: secondary, needsManual: false };
  }

  function extractRoundTitle(line) {
    var s = String(line || "")
      .replace(/^\[?/, "")
      .replace(/\]?$/, "")
      .trim();
    var m = s.match(/제\s*\d+\s*회\s*[.:)]?\s*(.*)$/);
    var title = m && m[1] ? m[1] : s;
    return title.replace(/채점기준표/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
  }

  /** 회차 목록 + AI 감지 결과를 합칠 때 AI 쪽에 없거나 범위를 벗어난 항목을 걸러낸다 */
  function sanitizeRounds(rounds, pageCount) {
    var out = [];
    (rounds || []).forEach(function (r, i) {
      var s = parseInt(r && r.startPage, 10);
      var e = parseInt(r && r.endPage, 10);
      if (!isNum(s) || !isNum(e)) return;
      if (s < 1) s = 1;
      if (e > pageCount) e = pageCount;
      if (e < s) return;
      out.push({
        roundId: r.roundId || "r" + (i + 1),
        roundNo: isNum(r.roundNo) ? r.roundNo : i + 1,
        title: String(r.title || "").trim().slice(0, 160),
        startPage: s,
        endPage: e,
        confidence: isNum(r.confidence) ? r.confidence : 0.5,
        detectedBy: r.detectedBy || "local",
        hasScoreTable: !!r.hasScoreTable,
      });
    });
    out.sort(function (a, b) {
      return a.startPage - b.startPage;
    });
    var warnings = [];
    for (var i = 1; i < out.length; i++) {
      if (out[i].startPage <= out[i - 1].endPage) {
        warnings.push({
          code: "round_overlap",
          message:
            "회차 범위가 겹칩니다: 제" + out[i - 1].roundNo + "회 " + out[i - 1].startPage + "~" + out[i - 1].endPage +
            "쪽 / 제" + out[i].roundNo + "회 " + out[i].startPage + "~" + out[i].endPage + "쪽",
        });
      }
    }
    return { rounds: out, warnings: warnings };
  }

  // ---------------------------------------------------------------- 5. 문서 합성 / 페이지 태깅

  /**
   * 페이지 배열 → 문서 텍스트 + 페이지 오프셋 표
   *  - documentText : 페이지 텍스트를 '\n' 으로 이은 원문(잘라내지 않는다)
   *  - markedText   : AI에 보여줄 사본. 각 페이지 앞에 `[p.N]` 표지
   *  - spans        : [{page, start, end}] documentText 오프셋
   */
  function composeDocument(pages) {
    var spans = [];
    var parts = [];
    var offset = 0;
    (pages || []).forEach(function (p) {
      var t = String((p && p.text) || "");
      parts.push(t);
      spans.push({ page: p.page, start: offset, end: offset + t.length });
      offset += t.length + 1; // '\n'
    });
    return {
      documentText: parts.join("\n"),
      spans: spans,
      pageOfOffset: function (pos) {
        var found = null;
        for (var i = 0; i < spans.length; i++) {
          if (pos >= spans[i].start && pos <= spans[i].end) return spans[i].page;
          if (pos < spans[i].start) {
            found = spans[i].page;
            break;
          }
        }
        return found || (spans.length ? spans[spans.length - 1].page : null);
      },
    };
  }

  /**
   * AI 전달용 페이지 표기 텍스트. 표지가 원문과 섞이지 않도록 실제 글자 수/오프셋 계산에는 쓰지 않는다.
   */
  function buildMarkedText(pages, options) {
    var opt = options || {};
    var maxChars = opt.maxChars || 0; // 0 이면 제한 없음
    var used = 0;
    var chunks = [];
    var truncatedPages = [];
    (pages || []).forEach(function (p) {
      var t = String((p && p.text) || "");
      var piece = "[p." + p.page + "]\n" + t;
      if (maxChars && used + piece.length > maxChars) {
        // 자르지 않는다. 남은 페이지는 잘라 넣지 않고 목록만 보고한다.
        truncatedPages.push(p.page);
        return;
      }
      used += piece.length + 1;
      chunks.push(piece);
    });
    return { text: chunks.join("\n"), chars: used, omittedPages: truncatedPages };
  }

  // ---------------------------------------------------------------- 6. 원문 인용(anchor) 검증

  /** 공백만 무시한 비교용 문자열과 원문 인덱스 대응표 */
  function buildNormIndex(text) {
    var s = String(text || "");
    var chars = [];
    var map = [];
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (/\s/.test(ch)) continue;
      chars.push(ch);
      map.push(i);
    }
    return { norm: chars.join(""), map: map, length: s.length };
  }

  function normalizeForMatch(s) {
    return String(s || "").replace(/\s+/g, "");
  }

  /**
   * 인용 문자열을 원문에서 찾는다. 공백 차이는 무시하고, 원문 그대로의 [start,end) 오프셋을 돌려준다.
   * @returns {{found:boolean, count:number, start:number, end:number, reason?:string}}
   */
  function findQuote(text, quote, index) {
    var q = normalizeForMatch(quote);
    if (!q) return { found: false, count: 0, start: -1, end: -1, reason: "empty_quote" };
    var idx = index || buildNormIndex(text);
    if (q.length > idx.norm.length) return { found: false, count: 0, start: -1, end: -1, reason: "quote_longer_than_text" };

    var first = idx.norm.indexOf(q);
    if (first < 0) return { found: false, count: 0, start: -1, end: -1, reason: "not_found" };

    var count = 0;
    var at = first;
    while (at >= 0) {
      count++;
      at = idx.norm.indexOf(q, at + 1);
      if (count > 50) break;
    }

    var start = idx.map[first];
    var normEnd = first + q.length - 1;
    var end = idx.map[normEnd] + 1;
    return { found: true, count: count, start: start, end: end, reason: count > 1 ? "ambiguous" : "ok" };
  }

  /**
   * 시작·끝 인용으로 원문 구간을 잘라낸다. 두 인용 모두 원문에 있어야 하고, 앞뒤 순서가 맞아야 한다.
   * 반환하는 text 는 원문 그대로의 부분 문자열이다(재작성 없음).
   */
  function sliceByAnchors(text, startQuote, endQuote, index) {
    var idx = index || buildNormIndex(text);
    var s = findQuote(text, startQuote, idx);
    if (!s.found) return { ok: false, reason: "start_anchor_not_found", detail: s.reason };
    var end = text.length;
    var endInfo = null;
    if (endQuote) {
      endInfo = findQuote(text, endQuote, idx);
      if (!endInfo.found) return { ok: false, reason: "end_anchor_not_found", detail: endInfo.reason };
      if (endInfo.start < s.start) return { ok: false, reason: "anchors_out_of_order" };
      end = endInfo.end;
    }
    return {
      ok: true,
      start: s.start,
      end: end,
      text: text.slice(s.start, end),
      startCount: s.count,
      endCount: endInfo ? endInfo.count : 0,
      warnings:
        (s.count > 1 ? ["시작 인용이 원문에 " + s.count + "번 나타납니다(첫 위치 사용)."] : []).concat(
          endInfo && endInfo.count > 1 ? ["끝 인용이 원문에 " + endInfo.count + "번 나타납니다(첫 위치 사용)."] : []
        ),
    };
  }

  // ---------------------------------------------------------------- 7. 4종 자료 분리 검증

  var SEGMENT_TYPES = ["question", "model_answer", "instructor_feedback", "score_table", "student_answer", "other"];
  var SEGMENT_LABELS = {
    question: "문제",
    model_answer: "강사 모범답안",
    instructor_feedback: "강사 채점평",
    score_table: "강사 배점표",
    student_answer: "수험생 답안·성적자료",
    other: "기타",
  };

  /**
   * AI가 낸 경계(anchor) 목록을 원문에 대조해 실제 구간으로 바꾼다.
   * - type 이 없거나 이상하면 'other'
   * - 구간이 겹치거나 역순이면 경고(자동 수정하지 않음)
   * - 원문에서 찾지 못한 경계는 버리고 경고로 남긴다
   */
  function resolveSegments(documentText, segments, options) {
    var opt = options || {};
    var index = buildNormIndex(documentText);
    var resolved = [];
    var warnings = [];

    (segments || []).forEach(function (seg, i) {
      var type = SEGMENT_TYPES.indexOf(seg && seg.type) >= 0 ? seg.type : "other";
      var r = sliceByAnchors(documentText, seg && seg.startAnchor, seg && seg.endAnchor, index);
      if (!r.ok) {
        warnings.push({
          code: "segment_anchor_failed",
          type: type,
          message:
            (SEGMENT_LABELS[type] || type) + " 구간의 경계 인용을 원문에서 찾지 못했습니다(" +
            r.reason + "). 해당 구간은 제외했습니다.",
        });
        return;
      }
      if (!normalizeForMatch(r.text)) {
        warnings.push({ code: "segment_empty", type: type, message: (SEGMENT_LABELS[type] || type) + " 구간이 비어 있습니다." });
        return;
      }
      (r.warnings || []).forEach(function (w) {
        warnings.push({ code: "anchor_ambiguous", type: type, message: w });
      });
      resolved.push({
        segId: seg.segId || "s" + (i + 1),
        type: type,
        label: SEGMENT_LABELS[type] || type,
        questionNo: isNum(seg.questionNo) ? seg.questionNo : null,
        start: r.start,
        end: r.end,
        chars: r.text.length,
        compactChars: normalizeForMatch(r.text).length,
        text: r.text,
        startAnchor: seg.startAnchor,
        endAnchor: seg.endAnchor || null,
        confidence: isNum(seg.confidence) ? seg.confidence : 0.5,
      });
    });

    resolved.sort(function (a, b) {
      return a.start - b.start;
    });

    for (var i = 1; i < resolved.length; i++) {
      if (resolved[i].start < resolved[i - 1].end) {
        warnings.push({
          code: "segment_overlap",
          message:
            (SEGMENT_LABELS[resolved[i - 1].type] || "구간") + "(" + resolved[i - 1].start + "~" + resolved[i - 1].end +
            ")와 " + (SEGMENT_LABELS[resolved[i].type] || "구간") + "(" + resolved[i].start + "~" + resolved[i].end +
            ")가 겹칩니다. 원문을 확인해 주세요.",
        });
      }
    }

    return { segments: resolved, warnings: warnings };
  }

  /**
   * 원문 대조 검증 — 잘라낸 구간의 글자가 원문과 완전히 같은지(수정·누락 0건) 확인한다.
   */
  function verifyAgainstSource(documentText, segments) {
    var results = (segments || []).map(function (seg) {
      var original = documentText.slice(seg.start, seg.end);
      var same = original === seg.text;
      var normalizedSame = normalizeForMatch(original) === normalizeForMatch(seg.text);
      return {
        segId: seg.segId,
        type: seg.type,
        chars: seg.text.length,
        identical: same,
        normalizedIdentical: normalizedSame,
        start: seg.start,
        end: seg.end,
      };
    });
    var bad = results.filter(function (r) {
      return !r.identical;
    });
    return {
      ok: bad.length === 0,
      results: results,
      mismatched: bad,
      summary: bad.length
        ? bad.length + "개 구간이 원문과 다릅니다."
        : "모든 구간이 원문과 글자 단위로 일치합니다.",
    };
  }

  /** 구간들이 서로 겹치지 않고 빈틈없이 회차 전체를 덮는지 확인(누락 점검) */
  function coverageReport(roundStart, roundEnd, segments) {
    var sorted = (segments || []).slice().sort(function (a, b) {
      return a.start - b.start;
    });
    var gaps = [];
    var cursor = roundStart;
    sorted.forEach(function (s) {
      if (s.start > cursor) gaps.push({ start: cursor, end: s.start, chars: s.start - cursor });
      cursor = Math.max(cursor, s.end);
    });
    if (cursor < roundEnd) gaps.push({ start: cursor, end: roundEnd, chars: roundEnd - cursor });
    return {
      covered: roundEnd - roundStart - gaps.reduce(function (n, g) {
        return n + g.chars;
      }, 0),
      total: roundEnd - roundStart,
      gaps: gaps,
      complete: gaps.length === 0,
    };
  }

  // ---------------------------------------------------------------- 8. 잘림 방지 점검

  /**
   * 서버·클라이언트 어느 쪽에서도 원문을 조용히 자르지 않았는지 확인하는 가드.
   * 넘치면 자르지 않고 초과 사실을 알려준다(호출 측이 사용자에게 보여줄 것).
   */
  function checkLength(text, limit, label) {
    var len = String(text || "").length;
    var limitNum = isNum(limit) ? limit : 0;
    var exceeded = limitNum > 0 && len > limitNum;
    return {
      label: label || "text",
      length: len,
      limit: limitNum,
      exceeded: exceeded,
      message: exceeded
        ? (label || "자료") + " 길이가 " + len + "자로 한도 " + limitNum + "자를 넘습니다. 자동으로 자르지 않았습니다. 범위를 나누어 주세요."
        : "",
    };
  }

  // ---------------------------------------------------------------- exports

  var api = {
    VERSION: VERSION,
    SEGMENT_TYPES: SEGMENT_TYPES,
    SEGMENT_LABELS: SEGMENT_LABELS,
    assemblePageText: assemblePageText,
    textStats: textStats,
    summarizeOperators: summarizeOperators,
    classifyPage: classifyPage,
    detectRepeatedLines: detectRepeatedLines,
    stripRepeatedLines: stripRepeatedLines,
    detectRounds: detectRounds,
    sanitizeRounds: sanitizeRounds,
    extractRoundTitle: extractRoundTitle,
    composeDocument: composeDocument,
    buildMarkedText: buildMarkedText,
    buildNormIndex: buildNormIndex,
    normalizeForMatch: normalizeForMatch,
    findQuote: findQuote,
    sliceByAnchors: sliceByAnchors,
    resolveSegments: resolveSegments,
    verifyAgainstSource: verifyAgainstSource,
    coverageReport: coverageReport,
    checkLength: checkLength,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLAPdfExtract = api;
})(typeof window !== "undefined" ? window : globalThis);
