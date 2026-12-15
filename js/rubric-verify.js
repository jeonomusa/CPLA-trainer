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
      if (!trimmed) continue;

      var rowMatch = trimmed.match(ROW_RE);
      if (rowMatch && !/\(\s*\d+\s*점\s*\)/.test(trimmed.slice(0, rowMatch[0].length + 2))) {
        current = startRow(rowMatch, trimmed, i);
      }

      if (!current) continue;
      current.lines.push(trimmed);

      // 최고배점 칸: 줄을 탭(칸)으로 나눠 앞쪽 칸 중 "N점" 하나짜리 칸을 찾는다.
      // 표 칸이 줄에 병합되어 내려오는 경우(칸 순서: 문항 → 최고배점 → 채점요소 → 점수처리)를 함께 처리한다.
      if (current.maxScore === null) {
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
      // 이미 "총 N점"이 있는 문항은 괄호 배점을 총점으로 보지 않는다(소문항 배점일 수 있음)
      var hasTotal = /총\s*\d+(?:\.\d+)?\s*점/.test(block);
      var tail = hasTotal ? null : trimmed.match(/\((\d+(?:\.\d+)?)\s*점\)$/);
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

  /** 문제 텍스트를 문항("제N문") 단위 블록으로 나눈다. 문항 표지가 없으면 전체를 한 블록으로 본다 */
  function questionBlocks(text) {
    var src = String(text || "");
    var starts = [];
    var re = /^제\s*\d+\s*문[.\s]/gm;
    var m;
    while ((m = re.exec(src)) !== null) starts.push(m.index);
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
      r.bonusNotes.forEach(function (b) {
        var cell = normalizeScoreText(b.cell || b.line);
        // "1점 가점" 처럼 가산 금액을 직접 밝힌 경우
        var m = cell.match(/(\d+(?:\.\d+)?)\s*점\s*(?:이|을|의)?\s*가점/);
        if (m) explicit += toNum(m[1]);
        // "가점이 되어 총 13점" 처럼 가산 포함 총점만 밝힌 경우
        var t = cell.match(/총\s*(\d+(?:\.\d+)?)\s*점/);
        if (t) includedTotal = Math.max(includedTotal, toNum(t[1]));
      });
      if (!explicit && includedTotal && r.maxScore !== null) explicit = Math.max(0, round2(includedTotal - r.maxScore));
      r.bonusPoints = round2(explicit);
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

    var errorCodes = ["subtotal_mismatch", "row_max_mismatch", "total_mismatch", "subtotal_unparsed", "row_max_missing", "duplicate_item", "ambiguous_score"];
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

  var api = {
    VERSION: VERSION,
    normalizeScoreText: normalizeScoreText,
    parseScoreTable: parseScoreTable,
    parseQuestionTotals: parseQuestionTotals,
    questionBlocks: questionBlocks,
    verifyScores: verifyScores,
    verifyRubric: verifyRubric,
    buildGradingRubric: buildGradingRubric,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLARubricVerify = api;
})(typeof window !== "undefined" ? window : globalThis);
