/**
 * CPLA 트레이너 — 강사 배점표 결정론적 검증 (통합 학습자료실 Phase 1)
 *
 * 원칙
 *  - 배점 숫자의 계산은 이 파일(순수 JS)이 한다. AI는 배점 구조/경계만 알려주고 계산하지 않는다.
 *  - 소계·총합이 원문과 맞지 않아도 자동 보정하지 않는다. 차이를 그대로 경고로 남긴다.
 *  - 가산점·감점·선택 배점은 일반 합산과 분리해 표시한다.
 *  - 원문 문자열은 절대 고치지 않는다(파싱 결과만 만든다).
 */
(function (root) {
  "use strict";

  var VERSION = "1.0.0";

  // ---------------------------------------------------------------- 정규화

  var FULLWIDTH_DIGITS = "０１２３４５６７８９";

  function normalizeScoreText(text) {
    var s = String(text || "");
    s = s.replace(/[０-９]/g, function (ch) {
      return String(FULLWIDTH_DIGITS.indexOf(ch));
    });
    s = s.replace(/（/g, "(").replace(/）/g, ")").replace(/：/g, ":");
    s = s.replace(/[∼〜]/g, "~").replace(/[–—]/g, "-");
    return s;
  }

  var ITEM_RE = /\(\s*(\d+(?:\.\d+)?)\s*점\s*\)/g;
  var RANGE_RE = /(\d+(?:\.\d+)?)\s*(?:~|-)\s*(\d+(?:\.\d+)?)\s*점/g;
  var EITHER_RE = /(\d+(?:\.\d+)?)\s*점\s*(?:또는|혹은|이나)\s*(\d+(?:\.\d+)?)\s*점/g;
  var TOTAL_RE = /총\s*(\d+(?:\.\d+)?)\s*점/;
  var ROW_RE = /^제\s*(\d+)\s*문\s*(?:[-–—]\s*)?\(?\s*(\d+)\s*\)?\s*(?=[-–—\s:.]|$)/;
  var BONUS_RE = /가점|가산|감점/;
  // 줄 머리가 가점 표기인 행만 가점 행이다("가점:", "[가점]", "가점 (2점)"). 설명 중간이나 낱말의 일부('가점제도', '가산임금')는 해당하지 않는다.
  var BULLET = "(?:[-•·*▪■□◆◇▶○●◎※☆★+]|\\d+[).]|[①-⑳]|[가나다라마바사아자차카타파하][).])";
  var BONUS_LABEL = "(?:가산점|가점|가산)\\s*(?:항목|사항|요소|배점)?";
  var BULLET_RE = new RegExp("^" + BULLET);
  var BONUS_ROW_RE = new RegExp("^(?:" + BULLET + "\\s*)*(?:[\\[【<〈]\\s*" + BONUS_LABEL + "\\s*[\\]】>〉]|\\(\\s*" + BONUS_LABEL + "\\s*\\)|" + BONUS_LABEL + "\\s*(?=:|-\\s|\\(\\s*\\d|\\+?\\d+(?:\\.\\d+)?\\s*점))");
  var BONUS_BRACKET_RE = new RegExp("^(?:" + BULLET + "\\s*)*[\\[【<〈]\\s*" + BONUS_LABEL + "\\s*[\\]】>〉]");
  // 가점 구역의 제목 줄: 표기만 있는 줄, 또는 [가점] 뒤에 점수 없는 설명이 붙은 줄
  var BONUS_HEADER_RE = new RegExp("^(?:" + BULLET + "\\s*)*(?:[\\[【<〈]\\s*" + BONUS_LABEL + "\\s*[\\]】>〉](?!.*\\d\\s*점)|\\(\\s*" + BONUS_LABEL + "\\s*\\)\\s*:?\\s*$|" + BONUS_LABEL + "\\s*:?\\s*$)");
  // 가점 구역이 끝나는 일반 배점·감점 구역의 제목
  var SECTION_END_RE = new RegExp("^(?:[\\[【<〈]|(?:" + BULLET + "\\s*)?(?:기본|일반|세부|본|감점)\\s*(?:배점|항목|점수|채점)?\\s*(?:항목|기준|요소)?\\s*(?::|$))");
  var SYMBOL_HEAD_RE = /^[■□◆◇▶]/;
  var BONUS_CAP_RE = /최대|한도|이내|각\s*\d/;
  var SCORED_RE = /\d+(?:\.\d+)?\s*점/;
  var BARE_SCORE_RE = /^\d+(?:\.\d+)?\s*점$/;

  /** "(박스 안 가점포인트)" 같은 안내 문구는 가산 표기로 보지 않는다 */
  function isBonusCell(text) {
    var t = String(text || "").replace(/가점\s*포인트/g, "");
    return BONUS_RE.test(t);
  }

  function toNum(v) {
    var n = Number(v);
    return isFinite(n) ? n : 0;
  }

  function sum(arr) {
    return arr.reduce(function (a, b) {
      return a + toNum(b);
    }, 0);
  }

  function round2(v) {
    return Math.round(v * 100) / 100;
  }

  function cleanLabel(s) {
    return String(s || "")
      .replace(/^[\s,·•\-–—:]+/, "")
      .replace(/[\s,]+$/, "")
      .replace(/\s+/g, " ")
      .slice(0, 80);
  }

  /** 가점 행의 점수: 괄호 배점의 합, 괄호가 없으면 "N점"이 하나뿐일 때 그 값. 범위·선택 표기처럼 정할 수 없으면 0 */
  function bonusRowPoints(line) {
    var body = line.replace(/총\s*\d+(?:\.\d+)?\s*점/g, "");
    if (body.match(RANGE_RE) || body.match(EITHER_RE)) return 0;
    var paren = body.match(ITEM_RE);
    var hits = paren || body.match(/\d+(?:\.\d+)?\s*점/g) || [];
    if (!paren && hits.length !== 1) return 0;
    return round2(sum(hits.map(function (h) { return h.replace(/[^\d.]/g, ""); })));
  }

  // ---------------------------------------------------------------- 1. 배점표 파싱

  /**
   * 배점표 원문 → 행/항목/소계 구조
   * @param {string} text 배점표 구간 원문(원문 그대로)
   * @returns {{rows:Array, statedTotals:Array, warnings:Array}}
   */
  function parseScoreTable(text) {
    var src = normalizeScoreText(text);
    var lines = src.split("\n");
    var rows = [];
    var statedTotals = [];
    var current = null;
    var group = null;
    var section = null; // 가점 구역: { bulleted: null|boolean(첫 항목의 글머리 유무), unclear: boolean }
    var hasSubRows = {}; // 소문항 행이 있는 문항 번호
    tableHeads(src).forEach(function (h) { if (!h.stray && h.sub !== null) hasSubRows[h.questionNo] = true; });

    /** 이 줄의 점수가 어디에 속하는지 가린다: "bonus" | "unclear"(어느 합계에도 넣지 않음) | "normal" */
    function bonusKind(line) {
      var scored = SCORED_RE.test(line);
      var bulleted = BULLET_RE.test(line);
      if (BONUS_HEADER_RE.test(line)) {
        section = { bulleted: null, unclear: false };
        return "bonus";
      }
      if (BONUS_ROW_RE.test(line)) {
        if (!scored) {
          section = { bulleted: null, unclear: true }; // 점수 없는 가점 설명 뒤의 항목은 소속이 불명확하다
          return "bonus";
        }
        if (!SCORED_RE.test(line.replace(/총\s*\d+(?:\.\d+)?\s*점/g, ""))) {
          if (BONUS_BRACKET_RE.test(line)) section = { bulleted: null, unclear: false }; // "[가점] 총 3점"도 구역 제목이다
          return "normal"; // '가점 … 총 13점'은 가산 포함 총점 규칙을 따른다
        }
        if (BONUS_CAP_RE.test(line)) {
          section = { bulleted: null, unclear: true }; // "[가점] (최대 3점)": 한도 표기는 가점 점수로 더하지 않는다
          return "unclear";
        }
        return bonusRowPoints(line) ? "bonus" : "unclear";
      }
      if (!section) return "normal";
      if (/^제\s*\d+\s*문/.test(line) || TOTAL_RE.test(line) || SECTION_END_RE.test(line) || (!scored && SYMBOL_HEAD_RE.test(line))) {
        section = null;
        return "normal";
      }
      if (BARE_SCORE_RE.test(line)) {
        section.unclear = true;
        return "normal";
      }
      if (!scored) {
        if (section.bulleted && !bulleted) section.unclear = true;
        return "normal";
      }
      if (section.bulleted !== null && section.bulleted !== bulleted) section.unclear = true;
      if (section.unclear) return "unclear";
      section.bulleted = bulleted;
      return bonusRowPoints(line) ? "bonus" : "unclear";
    }

    function startRow(match, line, idx) {
      var row = {
        rowId: "row" + (rows.length + 1),
        questionNo: parseInt(match[1], 10),
        subNo: parseInt(match[2], 10),
        label: cleanLabel(line).slice(0, 60),
        lineIndex: idx,
        maxScore: null,
        maxScoreSource: "missing",
        maxScoreLine: "",
        items: [],
        groups: [],
        lines: [],
        statedSubtotals: [],
        bonusNotes: [],
        unclear: [],
        notes: [],
      };
      rows.push(row);
      group = { label: "", items: [] };
      row.groups.push(group);
      return row;
    }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var trimmed = line.trim();
      if (!trimmed) {
        if (section && section.bulleted !== null) section.unclear = true; // 빈 줄 뒤의 항목은 가점 구역인지 불명확하다
        continue;
      }

      var rowMatch = trimmed.match(ROW_RE);
      if (rowMatch && !/\(\s*\d+\s*점\s*\)/.test(trimmed.slice(0, rowMatch[0].length + 2))) {
        current = startRow(rowMatch, trimmed, i);
        section = null;
      }

      if (!current) continue;
      // 소문항이 있는 다음 문항의 상위 제목("제2문 (10점)"): 그 배점을 앞 소문항에 넣지 않는다.
      var head = headAt(trimmed);
      if (head && head.sub === null && head.questionNo !== current.questionNo && hasSubRows[head.questionNo]) {
        section = null;
        continue;
      }
      current.lines.push(trimmed);

      // 최고배점 칸: 줄을 탭(칸)으로 나눠 앞쪽 칸 중 "N점" 하나짜리 칸을 찾는다.
      // 표 칸이 줄에 병합되어 내려오는 경우(칸 순서: 문항 → 최고배점 → 채점요소 → 점수처리)를 함께 처리한다.
      var kind = bonusKind(trimmed);
      if (current.maxScore === null && kind === "normal") {
        var cells = trimmed.split("\t");
        for (var ci = 0; ci < Math.min(3, cells.length); ci++) {
          var cm = cells[ci].trim().match(/^(\d+(?:\.\d+)?)\s*점$/);
          if (cm) {
            current.maxScore = toNum(cm[1]);
            current.maxScoreSource = cells.length > 1 ? "cell" : "line";
            current.maxScoreLine = trimmed;
            break;
          }
        }
      }

      // 소계(총 N점) — ':' 앞의 이름을 그룹명으로 쓴다. 예: "VRIO: 총 16점"
      var totalMatch = trimmed.match(TOTAL_RE);
      if (totalMatch) {
        var before = trimmed.slice(0, totalMatch.index).trim();
        var colon = before.lastIndexOf(":");
        var subLabel = colon >= 0 ? cleanLabel(before.slice(0, colon)) : "";
        var isBonus = BONUS_RE.test(trimmed);
        var entry = {
          label: subLabel || (isBonus ? "가산 포함 총점" : "소계"),
          points: toNum(totalMatch[1]),
          lineIndex: i,
          line: trimmed,
          isBonus: isBonus,
          groupIndex: subLabel ? current.groups.length : 0,
        };
        current.statedSubtotals.push(entry);
        statedTotals.push({ rowId: current.rowId, questionNo: current.questionNo, subNo: current.subNo, label: entry.label, points: entry.points, isBonus: isBonus });
        if (subLabel && !isBonus) group = { label: subLabel, items: [] }, current.groups.push(group);
      }

      // 가점 행의 배점은 일반 세부 항목·소계에 넣지 않고 따로 센다. 불명확한 줄은 어느 쪽에도 넣지 않고 검토 대상으로 남긴다.
      if (kind === "bonus") {
        current.bonusNotes.push({ lineIndex: i, cell: trimmed, line: trimmed, points: bonusRowPoints(trimmed) });
        continue;
      }
      if (kind === "unclear") {
        current.unclear.push(trimmed);
        continue;
      }

      if (isBonusCell(trimmed)) {
        var bcells = trimmed.split("\t");
        for (var bi = 0; bi < bcells.length; bi++) {
          if (!isBonusCell(bcells[bi])) continue;
          current.bonusNotes.push({ lineIndex: i, cell: bcells[bi].trim(), line: trimmed });
        }
      }

      // 항목별 배점 "(N점)"
      ITEM_RE.lastIndex = 0;
      var m;
      var lastEnd = 0;
      while ((m = ITEM_RE.exec(trimmed)) !== null) {
        var label = cleanLabel(trimmed.slice(lastEnd, m.index));
        var item = {
          label: label,
          points: toNum(m[1]),
          lineIndex: i,
          line: trimmed,
          group: group ? group.label : "",
        };
        current.items.push(item);
        if (group) group.items.push(item);
        lastEnd = m.index + m[0].length;
      }
    }

    rows.forEach(function (row) {
      row.itemsSum = round2(sum(row.items.map(function (it) { return it.points; })));
    });

    return {
      rows: rows,
      statedTotals: statedTotals,
      warnings: [],
      lineCount: lines.length,
    };
  }

  /**
   * 문제 원문에서 문항 배점을 뽑는다.
   *  - "(총 25점)", "총 25점"은 항상 읽는다.
   *  - 문항 블록이 "... (25점)"처럼 괄호 배점으로 끝나는 경우도 읽는다(문항 끝의 총점 표기).
   *    (문항 중간의 소문항 배점은 읽지 않는다 — 합계가 부풀려지기 때문)
   */
  function parseQuestionTotals(text) {
    var src = normalizeScoreText(text);
    var out = [];
    var re = /\(\s*총\s*(\d+(?:\.\d+)?)\s*점\s*\)|총\s*(\d+(?:\.\d+)?)\s*점/g;
    var m;
    while ((m = re.exec(src)) !== null) {
      out.push({ points: toNum(m[1] || m[2]), index: m.index, line: m[0], source: "total" });
    }

    var cursor = 0;
    var blocks = questionBlocks(src);
    blocks.forEach(function (block) {
      var trimmed = block.replace(/\s+$/, "");
      // 이미 "총 N점"이 있는 문항은 괄호 배점을 총점으로 보지 않는다(소문항 배점일 수 있음).
      // 소문항 표지(제1문(1)·제1문 (1))가 있는 블록의 끝 배점은 마지막 소문항의 배점이라 문항 총점으로 쓰지 않는다.
      var hasTotal = /총\s*\d+(?:\.\d+)?\s*점/.test(block);
      var tail = hasTotal || hasSubHead(block) ? null : trimmed.match(/\((\d+(?:\.\d+)?)\s*점\)$/);
      var at = src.indexOf(block, cursor);
      if (at < 0) at = cursor;
      if (tail) {
        var tailAt = at + trimmed.length - tail[0].length;
        var dup = out.some(function (o) {
          return Math.abs(o.index - tailAt) < 3;
        });
        if (!dup) out.push({ points: toNum(tail[1]), index: tailAt, line: tail[0], source: "question_end" });
      }
      cursor = at + block.length;
    });

    return out.sort(function (a, b) {
      return a.index - b.index;
    });
  }

  // 줄 머리의 소문항 표지: "제1문(1)", "제1문 (1)", "제1문 - 1)", "제1문 (1-1)". "(25점)" 같은 배점 괄호는 소문항이 아니다.
  var SUB_HEAD_RE = /^제\s*\d+\s*문\s*(?:[-–—]\s*)?\(?\s*\d+(?:\s*-\s*\d+)?\s*\)(?!\s*점)/;

  function hasSubHead(block) {
    return String(block || "").split("\n").some(function (line) { return SUB_HEAD_RE.test(line.trim()); });
  }

  /**
   * 문제 텍스트를 문항("제N문") 단위 블록으로 나눈다. 문항 표지가 없으면 전체를 한 블록으로 본다.
   * 소문항 표지(붙여 쓴 "제1문(1)"과 띄어 쓴 "제1문 (1)"을 같게 본다)는 같은 번호의 블록이 열려 있으면 그 블록 안에 둔다. 원문은 자르거나 고치지 않는다.
   */
  function questionBlocks(text) {
    var src = String(text || "");
    var starts = [];
    var re = /^제\s*(\d+)\s*문(?=[.\s(]|$)/gm;
    var m;
    var openNo = null;
    while ((m = re.exec(src)) !== null) {
      var no = parseInt(m[1], 10);
      var lineEnd = src.indexOf("\n", m.index);
      var sub = SUB_HEAD_RE.test(src.slice(m.index, lineEnd < 0 ? src.length : lineEnd));
      if (sub && openNo === no) continue;
      starts.push(m.index);
      openNo = no;
    }
    if (!starts.length) return [src];
    return starts.map(function (start, i) {
      return src.slice(start, i + 1 < starts.length ? starts[i + 1] : src.length);
    });
  }

  // ---------------------------------------------------------------- 2. 검증

  /**
   * @param {object} parsed parseScoreTable 결과
   * @param {object} opts {statedTotal?:number, questionText?:string}
   */
  function verifyScores(parsed, opts) {
    var options = opts || {};
    var warnings = [];
    var rows = (parsed && parsed.rows) || [];

    rows.forEach(function (row) {
      var label = "제" + row.questionNo + "문 (" + row.subNo + ")";
      if (row.maxScore !== null && row.items.length > 0) {
        var diff = round2(row.itemsSum - row.maxScore);
        if (diff !== 0) {
          warnings.push({
            code: "row_max_mismatch",
            rowId: row.rowId,
            label: label,
            stated: row.maxScore,
            actual: row.itemsSum,
            diff: diff,
            message:
              label + "의 최고배점은 " + row.maxScore + "점인데 세부 항목 합계는 " + row.itemsSum + "점입니다(차이 " +
              Math.abs(diff) + "점). 강사 원문을 확인해 주세요.",
            hint: row.bonusNotes.length ? "이 행에는 가산/감점 표기가 있습니다(가산 포함 총점 확인 필요)." : "",
          });
        }
      } else if (row.maxScore !== null && row.items.length === 0) {
        row.notes.push("세부 배점 항목이 없고 '점수처리' 규칙만 있습니다(자동 합산 대상 아님).");
      } else if (row.maxScore === null && row.items.length > 0) {
        warnings.push({
          code: "row_max_missing",
          rowId: row.rowId,
          label: label,
          actual: row.itemsSum,
          message: label + "의 최고배점 칸을 읽지 못했습니다. 세부 항목 합계는 " + row.itemsSum + "점입니다. 원문을 확인해 주세요.",
        });
      }

      // 소계 검증 — 소계 뒤에 오는 항목들(그룹)의 합과 비교
      row.statedSubtotals.forEach(function (sub) {
        if (sub.isBonus) return;
        var gi = row.groups.findIndex(function (g) {
          return g.label === sub.label;
        });
        var groupItems = gi >= 0 ? row.groups[gi].items : [];
        if (!groupItems.length) {
          warnings.push({
            code: "subtotal_unparsed",
            rowId: row.rowId,
            label: label,
            message:
              label + "의 " + (sub.label || "소계") + " 소계(" + sub.points + "점)에 해당하는 세부 항목을 찾지 못했습니다. 원문을 확인해 주세요.",
          });
          return;
        }
        var gsum = round2(sum(groupItems.map(function (it) { return it.points; })));
        if (gsum !== sub.points) {
          warnings.push({
            code: "subtotal_mismatch",
            rowId: row.rowId,
            label: (sub.label || "소계"),
            stated: sub.points,
            actual: gsum,
            diff: round2(gsum - sub.points),
            message:
              (sub.label || "소계") + "에 표시된 소계는 " + sub.points + "점이나 실제 세부 항목 합계는 " + gsum + "점입니다. 강사 원문을 확인해 주세요.",
          });
        }
      });

      if (row.unclear && row.unclear.length) {
        warnings.push({
          code: "bonus_unclear",
          rowId: row.rowId,
          label: label,
          message:
            label + "에 가점인지 일반 배점인지 구분할 수 없는 표기가 " + row.unclear.length + "줄 있어 어느 합계에도 넣지 않았습니다: '" +
            row.unclear[0].slice(0, 40) + "'. 강사 원문을 확인해 주세요.",
        });
      }

      // 중복 항목
      var seen = {};
      row.items.forEach(function (it) {
        var key = it.label.replace(/\s/g, "");
        if (!key) return;
        if (seen[key]) {
          warnings.push({
            code: "duplicate_item",
            rowId: row.rowId,
            label: label,
            message: label + "에 같은 항목이 두 번 나옵니다: '" + it.label + "'. 중복 배점인지 확인해 주세요.",
          });
        }
        seen[key] = true;
      });

      // 해석이 불명확한 점수(범위·선택) — 항목으로 잡히지 않은 범위 표기도 함께 본다
      (row.lines || []).forEach(function (line) {
        var normalized = normalizeScoreText(line);
        var r = normalized.match(RANGE_RE);
        var e = normalized.match(EITHER_RE);
        if (r || e) {
          warnings.push({
            code: "ambiguous_score",
            rowId: row.rowId,
            label: label,
            message:
              label + "에 범위·선택 배점으로 보이는 표기가 있습니다: '" + (r ? r[0] : e[0]) + "'. 합산에서 제외했습니다. 원문을 확인해 주세요.",
          });
        }
      });
    });

    // 전체 합계
    var rowScoreSum = round2(
      sum(
        rows.map(function (r) {
          return r.maxScore !== null ? r.maxScore : r.itemsSum;
        })
      )
    );
    var bonusTotal = 0;
    rows.forEach(function (r) {
      if (!r.bonusNotes.length) return;
      var explicit = 0;
      var includedTotal = 0;
      var rowPoints = 0; // 명시적인 가점 행의 합
      r.bonusNotes.forEach(function (b) {
        if (b.points != null) {
          rowPoints += b.points;
          return;
        }
        var cell = normalizeScoreText(b.cell || b.line);
        // "1점 가점" 처럼 가산 금액을 직접 밝힌 경우
        var m = cell.match(/(\d+(?:\.\d+)?)\s*점\s*(?:이|을|의)?\s*가점/);
        if (m) explicit += toNum(m[1]);
        // "가점이 되어 총 13점" 처럼 가산 포함 총점만 밝힌 경우
        var t = cell.match(/총\s*(\d+(?:\.\d+)?)\s*점/);
        if (t) includedTotal = Math.max(includedTotal, toNum(t[1]));
      });
      if (!explicit && !rowPoints && includedTotal && r.maxScore !== null) explicit = Math.max(0, round2(includedTotal - r.maxScore));
      r.bonusPoints = round2(explicit + rowPoints);
      bonusTotal += r.bonusPoints;
    });

    var statedTotal = toNum(options.statedTotal) || 0;
    if (!statedTotal && options.questionText) {
      var qt = parseQuestionTotals(options.questionText);
      statedTotal = round2(sum(qt.map(function (q) { return q.points; })));
    }

    if (statedTotal > 0 && rowScoreSum !== statedTotal) {
      var withBonus = round2(rowScoreSum + bonusTotal);
      warnings.push({
        code: "total_mismatch",
        stated: statedTotal,
        actual: rowScoreSum,
        diff: round2(rowScoreSum - statedTotal),
        withBonus: withBonus,
        message:
          "시험에 명시된 배점은 " + statedTotal + "점인데 배점표 세부 합계는 " + rowScoreSum + "점입니다(차이 " +
          Math.abs(round2(rowScoreSum - statedTotal)) + "점)." +
          (bonusTotal ? " 별도 가산점 " + bonusTotal + "점을 포함하면 " + withBonus + "점입니다." : "") +
          " 강사 원문을 확인해 주세요.",
      });
    }

    var errorCodes = ["subtotal_mismatch", "row_max_mismatch", "total_mismatch", "subtotal_unparsed", "row_max_missing", "duplicate_item", "ambiguous_score", "bonus_unclear"];
    var byCode = {};
    warnings.forEach(function (w) {
      byCode[w.code] = (byCode[w.code] || 0) + 1;
    });

    return {
      ok: warnings.length === 0,
      warnings: warnings,
      byCode: byCode,
      checkedCodes: errorCodes,
      totals: {
        rows: rows.length,
        rowScoreSum: rowScoreSum,
        statedTotal: statedTotal,
        bonusTotal: bonusTotal,
        withBonus: round2(rowScoreSum + bonusTotal),
        totalItems: sum(rows.map(function (r) { return r.items.length; })),
      },
      summaryLines: rows.map(function (r) {
        return {
          label: "제" + r.questionNo + "문 (" + r.subNo + ")",
          maxScore: r.maxScore,
          itemsSum: r.itemsSum,
          itemCount: r.items.length,
          maxScoreSource: r.maxScoreSource,
          statedSubtotals: r.statedSubtotals.map(function (s) {
            return { label: s.label, points: s.points, isBonus: s.isBonus };
          }),
        };
      }),
    };
  }

  /** 배점표 원문 한 번에 검사하는 편의 함수 */
  function verifyRubric(text, opts) {
    var parsed = parseScoreTable(text);
    var result = verifyScores(parsed, opts || {});
    result.parsed = parsed;
    return result;
  }

  // ---------------------------------------------------------------- 3. 채점용 조합 길이

  /**
   * 채점 요청 직전 rubric 조합 길이 검사(§12.1). 제목·구분자까지 포함하고, 넘치면 자르지 않는다.
   * @param {{modelAnswer?:string, feedback?:string, scoreTable?:string}} parts
   * @param {number} limit grade-answer 의 MAX_RUBRIC (28000)
   */
  function buildGradingRubric(parts, limit) {
    var p = parts || {};
    var pieces = [];
    [
      ["[기본 모범답안]", p.modelAnswer],
      ["[강사 채점평 및 주의사항]", p.feedback],
      ["[강사 배점표]", p.scoreTable],
    ].forEach(function (pair) {
      var body = String(pair[1] || "").trim();
      if (!body) return;
      pieces.push(pair[0] + "\n" + body);
    });
    var text = pieces.join("\n\n");
    var max = toNum(limit) || 28000;
    return {
      text: text,
      length: text.length,
      limit: max,
      exceeded: text.length > max,
      overBy: Math.max(0, text.length - max),
      sections: pieces.map(function (piece) {
        return { header: piece.split("\n")[0], chars: piece.length };
      }),
      message: text.length > max
        ? "채점 자료 길이가 " + text.length + "자로 한도 " + max + "자를 " + (text.length - max) + "자 넘습니다. 자동으로 자르지 않았습니다. 적용할 자료를 조정해 주세요."
        : "",
    };
  }

  // ---------------------------------------------------------------- 4. 행 단위 배점 삽입 (작업 3.1, 요구 7.5·7.7)

  var BLOCK_HEAD_RE = /^제\s*(\d+)\s*문/;

  /** 줄(앞뒤 공백 제거, 정규화)이 배점표 행 머리(제N문 (k))이면 문항 번호, 아니면 null. parseScoreTable과 같은 판정이다 */
  function rowHeadNo(trimmed) {
    var m = trimmed.match(ROW_RE);
    if (!m || /\(\s*\d+\s*점\s*\)/.test(trimmed.slice(0, m[0].length + 2))) return null;
    return parseInt(m[1], 10);
  }

  // '제N문' 머리 줄. 대괄호·네모 기호는 제목 표시로 본다. 조사나 '문제'로 이어지는 문장("제2문과 비교")은 머리 줄이 아니다.
  var HEAD_LINE_RE = /^(?:[\[【<〈■□◆◇▶]\s*)*(제\s*(\d+)\s*문(?![과와의에은는을를이가도로만제]).*)$/;
  var BULLETED_RE = /^[-·•*●○※▷(]+\s*(?=제)/;

  /** 머리 줄이면 {questionNo, sub}(sub null = 소문항 번호 없는 제목), 아니면 null. trimmed는 정규화한 줄 */
  function headAt(trimmed) {
    var m = HEAD_LINE_RE.exec(trimmed);
    if (!m) return null;
    var rest = m[1].replace(/[\]】>〉]/g, " ");
    return { questionNo: parseInt(m[2], 10), sub: rowHeadNo(rest) === null ? null : parseInt(rest.match(ROW_RE)[2], 10) };
  }

  /** 배점표의 머리 줄 목록(start = 원문 위치). stray = 글머리 뒤의 행 머리처럼 경계로 삼기에는 불분명한 줄 */
  function tableHeads(text) {
    var out = [];
    var at = 0;
    normalizeScoreText(text).split("\n").forEach(function (line) { // 글자 단위 1:1 치환이라 위치가 원문과 같다
      var t = line.trim();
      var head = headAt(t);
      var stray = false;
      if (!head && BULLETED_RE.test(t)) {
        head = headAt(t.replace(BULLETED_RE, ""));
        stray = true;
        if (head && head.sub === null) head = null;
      }
      if (head) out.push({ questionNo: head.questionNo, sub: head.sub, start: at, stray: stray });
      at += line.length + 1;
    });
    return out;
  }

  /**
   * 배점표를 문항 블록으로 나눈다. 블록 = 같은 문항 번호의 행 머리가 이어지는 줄 범위(다음 문항 행 머리 앞까지).
   * 첫 행 머리 앞의 줄(표 제목 등)은 어느 블록에도 속하지 않는다. 행 머리가 없으면 blocks는 빈 배열이다(표 전체가 한 문항).
   */
  function scoreBlocks(text) {
    var lines = String(text == null ? "" : text).split("\n");
    var norm = normalizeScoreText(text).split("\n"); // 글자 단위 1:1 치환이라 줄 수와 위치가 같다
    var blocks = [];
    var cur = null;
    for (var i = 0; i < lines.length; i++) {
      var no = rowHeadNo(norm[i].trim());
      if (no === null) {
        // 다른 문항의 제목 줄에서 블록을 끝낸다. 그 아래에 넣은 줄이 다른 문항 범위가 되지 않게 한다.
        var head = cur && headAt(norm[i].trim());
        if (head && head.questionNo !== cur.questionNo) {
          cur.endLine = i - 1;
          cur = null;
        }
        continue;
      }
      if (cur && cur.questionNo === no) continue;
      if (cur) cur.endLine = i - 1;
      cur = { questionNo: no, startLine: i, endLine: lines.length - 1 };
      blocks.push(cur);
    }
    return { lines: lines, blocks: blocks };
  }

  /** 검증 결과(verifyRubric)의 행을 문항별로 묶은 합계. score = 행 최고배점(없으면 세부 합계)의 합, bonus = 가점 */
  function questionTotals(res) {
    var by = {};
    var order = [];
    ((res && res.parsed && res.parsed.rows) || []).forEach(function (r) {
      var k = r.questionNo;
      if (!by[k]) {
        by[k] = { questionNo: k, score: 0, itemsSum: 0, bonus: 0, rows: 0 };
        order.push(k);
      }
      by[k].score = round2(by[k].score + (r.maxScore !== null ? r.maxScore : r.itemsSum));
      by[k].itemsSum = round2(by[k].itemsSum + r.itemsSum);
      by[k].bonus = round2(by[k].bonus + toNum(r.bonusPoints));
      by[k].rows += 1;
    });
    return order.map(function (k) { return by[k]; });
  }

  /**
   * 지정한 문항 블록의 지정한 줄 뒤에 배점 표기 한 줄을 넣는다. 입력 문자열은 바꾸지 않고 새 문자열을 돌려준다.
   * @param {string} text 배점표(현재 승인본)
   * @param {{questionNo?:number|null, afterLine?:number}} target afterLine = 블록 안 줄 번호(0 = 블록 첫 줄 뒤). 없으면 블록의 마지막 내용 줄 뒤
   * @param {string} line 넣을 한 줄
   * @param {object} verifyOpts verifyRubric 옵션(삽입 전후 검증에 같은 값을 쓴다)
   * @returns {{ok, text, original, edit?, at?, shift?, block?, before?, after?, verify?, reason?, message?}}
   *   shift: 원래 문자열에서 위치 from 이상인 오프셋은 by 만큼 뒤로 옮겨진다.
   */
  function insertScoreLine(text, target, line, verifyOpts) {
    var src = String(text == null ? "" : text);
    var t = target || {};
    var add = String(line == null ? "" : line);
    function fail(reason, message) {
      return { ok: false, reason: reason, message: message, text: src, original: src };
    }
    if (!src.trim()) return fail("empty_table", "배점표가 비어 있어 줄을 넣을 위치가 없습니다.");
    if (!add.trim()) return fail("empty_line", "넣을 배점 표기를 입력해 주세요.");
    if (/[\r\n]/.test(add)) return fail("multi_line", "한 번에 한 줄만 넣을 수 있습니다.");
    var sb = scoreBlocks(src);
    var no = t.questionNo == null || t.questionNo === "" ? null : Number(t.questionNo);
    var lo, hi;
    if (!sb.blocks.length) {
      if (no !== null) return fail("block_not_found", "배점표에 문항 블록(제N문) 표기가 없어 제" + no + "문 블록을 찾지 못했습니다.");
      lo = 0;
      hi = sb.lines.length - 1;
    } else {
      if (no === null) return fail("question_required", "배점표에 문항 블록이 여러 개 있어 넣을 문항을 골라야 합니다.");
      var hits = sb.blocks.filter(function (b) { return b.questionNo === no; });
      if (!hits.length) return fail("block_not_found", "배점표에서 제" + no + "문 블록을 찾지 못했습니다.");
      if (hits.length > 1) return fail("block_ambiguous", "배점표에 제" + no + "문 블록이 떨어진 곳에 " + hits.length + "개 있어 넣을 위치를 하나로 정할 수 없습니다.");
      lo = hits[0].startLine;
      hi = hits[0].endLine;
    }
    // 다른 문항의 머리 줄을 넣으면 블록 경계가 바뀌어 다른 문항에 영향을 준다.
    var addNorm = normalizeScoreText(add).trim();
    var headNo = rowHeadNo(addNorm);
    var headMatch = addNorm.match(BLOCK_HEAD_RE);
    if ((headNo !== null && headNo !== no) || (headMatch && Number(headMatch[1]) !== no))
      return fail("foreign_block", "다른 문항의 머리 줄(제N문)은 이 블록에 넣을 수 없습니다.");
    var after;
    if (t.afterLine == null || t.afterLine === "") {
      after = hi;
      while (after > lo && !sb.lines[after].trim()) after--;
    } else {
      var k = Number(t.afterLine);
      if (!(Math.floor(k) === k && k >= 0 && k <= hi - lo)) return fail("bad_position", "넣을 위치가 이 블록 범위를 벗어났습니다.");
      after = lo + k;
    }
    var p = 0;
    for (var i = 0; i <= after; i++) p += sb.lines[i].length + (i < after ? 1 : 0);
    var out = src.slice(0, p) + "\n" + add + src.slice(p);
    var before = verifyRubric(src, verifyOpts || {});
    var verify = verifyRubric(out, verifyOpts || {});
    return {
      ok: true,
      text: out,
      original: src,
      edit: { op: "insert", questionNo: no, afterRow: after - lo, line: add },
      at: p + 1,
      shift: { from: p, by: add.length + 1 },
      block: { questionNo: no, startLine: lo, endLine: hi + 1, line: after + 1 },
      before: questionTotals(before),
      after: questionTotals(verify),
      verify: verify,
    };
  }

  // ---------------------------------------------------------------- 5. 배점 검증 상태 (작업 3.4, 요구 7.9·7.10)

  /** 내용 비교용 32비트 FNV-1a 해시(보안 용도 아님). 인지 승인·제외가 어느 배점표 문자열에 대한 결정인지 묶는다 */
  function textHash(s) {
    var str = String(s == null ? "" : s);
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ("0000000" + h.toString(16)).slice(-8);
  }

  var VERIFY_STATE_LABELS = {
    ok: "검증 완료",
    needs_review: "확인 필요",
    acknowledged: "불일치 인지 후 적용",
    excluded: "채점 적용 제외",
  };

  /** 저장된 상태 → 화면 문구. 상태가 없는 기존 회차는 '미검증'이다(자동으로 검증 완료로 올리지 않는다) */
  function verifyStateLabel(state) {
    return VERIFY_STATE_LABELS[state] || "미검증";
  }

  /**
   * 배점표 하나의 검증 상태. 검증을 직접 다시 실행하므로 오래된 결과로 'ok'가 되지 않는다. 배점표 문자열은 바꾸지 않는다.
   * @param {string} text 배점표
   * @param {object} opts verifyRubric 옵션
   * @param {{choice:'acknowledge'|'exclude', hash:string}|null} decision 사용자의 결정. hash가 지금 문자열과 다르면(결정 뒤 수정) 무시한다
   * @returns {null|{state, hash, verify, warnings}} 배점표가 비어 있으면 null
   */
  function rubricState(text, opts, decision) {
    var body = String(text == null ? "" : text).trim();
    if (!body) return null;
    var hash = textHash(body);
    var verify = verifyRubric(body, opts || {});
    var choice = decision && decision.hash === hash ? decision.choice : null;
    var n = verify.warnings.length;
    var state = choice === "exclude" ? "excluded" : n === 0 ? "ok" : choice === "acknowledge" ? "acknowledged" : "needs_review";
    return { state: state, hash: hash, verify: verify, warnings: n };
  }

  var api = {
    VERSION: VERSION,
    normalizeScoreText: normalizeScoreText,
    parseScoreTable: parseScoreTable,
    parseQuestionTotals: parseQuestionTotals,
    questionBlocks: questionBlocks,
    verifyScores: verifyScores,
    verifyRubric: verifyRubric,
    buildGradingRubric: buildGradingRubric,
    scoreBlocks: scoreBlocks,
    tableHeads: tableHeads,
    questionTotals: questionTotals,
    insertScoreLine: insertScoreLine,
    textHash: textHash,
    VERIFY_STATE_LABELS: VERIFY_STATE_LABELS,
    verifyStateLabel: verifyStateLabel,
    rubricState: rubricState,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLARubricVerify = api;
})(typeof window !== "undefined" ? window : globalThis);
