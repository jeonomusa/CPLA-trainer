/**
 * CPLA 트레이너 — 빨간펜 첨삭 답안지 뷰어
 *
 * - 결과 화면 상단 탭(`종합 성적표` | `빨간펜 첨삭 답안지`)을 열 때만 /api/annotate-answer 를 1회 호출한다.
 * - 기존 성적표 렌더링은 건드리지 않고, 실패해도 성적표는 그대로 남는다.
 * - 중복 호출 방지(in-flight 잠금) · 세션 캐시 · stale 응답 토큰 대조 · 재시도 버튼.
 * - 인쇄는 @media print 규격(css/app.css)으로 A4 1장 = 답안지 1쪽.
 */
(function () {
  var SL = window.CPLASheetLayout;
  var M = window.CPLARedPenMatcher;
  if (!SL || !M) return;

  var ANNOTATE_PROMPT_VERSION = "redpen-1";
  var GRADE_TITLES = { S: "수석각", A: "합격각", B: "턱걸이각", C: "장수각", D: "과락각" };
  var TYPE_LABEL = { error: "오류·오기", weak: "보완 필요", good: "우수 서술" };
  var MAX_FULL_ANSWER = 16000;
  // 좁은 화면에서만 보이는 안내 — 답안지가 40자 폭이라 화면을 넘으면 좌우로 밀어 볼 수 있다.
  var HINT_HTML = '<p class="rp-sheet-hint"><i class="ri-drag-move-2-line"></i>답안지는 한 줄 40자 규격입니다. 좁은 화면에서는 답안지를 좌우로 밀어서 볼 수 있습니다.</p>';

  var state = {
    record: null,
    pages: null,
    tab: "sheet",
    loading: false,
    error: "",
    result: null,
    matched: null,
    recordKey: "",
    inFlightKey: "",
    token: 0,
    cache: new Map(),
  };

  function esc(value) {
    return M.escapeHtml(value == null ? "" : value);
  }

  function hashString(input) {
    var str = String(input == null ? "" : input);
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return ("0000000" + h.toString(16)).slice(-8);
  }

  function gradingOf(record) {
    var fb = record && record.feedback;
    return fb && typeof fb === "object" ? fb : {};
  }

  function scoreOf(record) {
    var fb = gradingOf(record);
    var raw = record && typeof record.score === "number" ? record.score : fb.score;
    var n = Number(raw);
    return Number.isFinite(n) ? Math.round(n) : null;
  }

  function gradeTitle(score) {
    if (score === null) return "";
    if (score >= 72) return GRADE_TITLES.S;
    if (score >= 62) return GRADE_TITLES.A;
    if (score >= 52) return GRADE_TITLES.B;
    if (score >= 45) return GRADE_TITLES.C;
    return GRADE_TITLES.D;
  }

  /** 화면에 그릴 페이지 구조 — 작성 화면과 같은 22줄 × 40자 규격을 그대로 쓴다. */
  function buildPages(record) {
    var answers = record && (record.answerLines || record.answers);
    var pages = answers ? SL.paginateAnswers(answers) : SL.paginateText(record && record.fullAnswer);
    return SL.trimToWritten(pages);
  }

  function pagesToAnswerText(pages) {
    var out = [];
    (pages || []).forEach(function (page) {
      page.lines.forEach(function (line) {
        out.push(String(line.text || ""));
      });
    });
    return out.join("\n").slice(0, MAX_FULL_ANSWER);
  }

  function cacheKey(record, pages) {
    return hashString(
      pagesToAnswerText(pages) +
        "|" +
        JSON.stringify({
          score: scoreOf(record),
          verdict: String(gradingOf(record).verdict || ""),
          deductions: gradingOf(record).deductions || [],
        }) +
        "|" +
        ANNOTATE_PROMPT_VERSION,
    );
  }

  /** 문제가 첨삭 한도를 넘으면 안내 문구를, 아니면 ""를 돌려준다(요구 30). 한도는 study-core LIMITS와 같은 값. */
  function limitNotice(record) {
    var c = window.CPLAStudyCore;
    var lim = c && c.LIMITS && c.LIMITS.server && c.LIMITS.server.redpenClient;
    var max = (lim && lim.questionChars) || 6000;
    var len = String((record && record.question) || "").length;
    if (len <= max) return "";
    return "문제(공통 지문과 본문을 합친 길이)가 " + len.toLocaleString() + "자로 빨간펜 첨삭 한도(" + max.toLocaleString() + "자)를 넘어 이 답안은 첨삭을 제공하지 않습니다. 채점에는 전체 문제가 사용되었으며 채점과 결과는 정상입니다.";
  }

  function buildPayload(record, pages) {
    var fb = gradingOf(record);
    var rc = fb.rubricCheck && typeof fb.rubricCheck === "object" ? fb.rubricCheck : {};
    var lv = fb.lawVerification && typeof fb.lawVerification === "object" ? fb.lawVerification : {};
    var rubricItems = (Array.isArray(rc.items) ? rc.items : []).slice(0, 12).map(function (it) {
      return {
        title: String((it && it.title) || "").slice(0, 120),
        status: String((it && it.status) || ""),
        note: String((it && it.note) || "").slice(0, 240),
      };
    });
    var lawItems = (Array.isArray(lv.items) ? lv.items : [])
      .filter(function (it) {
        return it && it.noise !== true;
      })
      .slice(0, 12)
      .map(function (it) {
        return {
          citation: String((it && it.citation) || "").slice(0, 120),
          status: String((it && it.status) || ""),
          detail: String((it && it.detail) || "").slice(0, 240),
        };
      });

    return {
      subject: String((record && record.subject) || "").slice(0, 60),
      question: String((record && record.question) || "").slice(0, 6000),
      fullAnswer: pagesToAnswerText(pages),
      grading: {
        score: scoreOf(record),
        verdict: String(fb.verdict || "").slice(0, 300),
        deductions: (Array.isArray(fb.deductions) ? fb.deductions : []).slice(0, 8).map(function (d) {
          return String(d).slice(0, 300);
        }),
        good: String(fb.good || "").slice(0, 600),
        missing: String(fb.missing || "").slice(0, 600),
        rubricCheck: {
          summary: String(rc.summary || "").slice(0, 300),
          items: rubricItems,
          missingIssues: (Array.isArray(rc.missingIssues) ? rc.missingIssues : []).slice(0, 6).map(String),
          missingPrecedents: (Array.isArray(rc.missingPrecedents) ? rc.missingPrecedents : []).slice(0, 4).map(String),
        },
        lawVerification: {
          checked: lv.checked === true,
          errorCount: Number(lv.errorCount) || 0,
          validCount: Number(lv.validCount) || 0,
          items: lawItems,
        },
      },
    };
  }

  // ---------------------------------------------------------------- 렌더링

  function container() {
    return document.getElementById("result-redpen-view");
  }

  function subjectLabel() {
    return String((state.record && state.record.subject) || "답안지");
  }

  function stampHtml() {
    var score = scoreOf(state.record);
    if (score === null) return "";
    return (
      '<div class="rp-stamp" aria-label="점수 ' + score + '점 100점 만점 ' + esc(gradeTitle(score)) + '">' +
      '<span class="rp-stamp-score">' + score + "</span>" +
      '<span class="rp-stamp-max">/ 100</span>' +
      '<span class="rp-stamp-label">' + esc(gradeTitle(score)) + "</span>" +
      "</div>"
    );
  }

  function linesHtml(page) {    var html = "";
    for (var i = 0; i < page.lines.length; i++) {
      var line = page.lines[i];
      var segs = M.segmentsForLine(state.matched, page.page, line.line);
      html +=
        '<div class="rp-line"><span class="rp-lineno">' +
        line.line +
        '</span><span class="rp-text">' +
        M.renderAnnotatedLine(line.text, segs) +
        "</span></div>";
    }
    return html;
  }

  function cardsForPage(page, inline) {
    return (inline || []).filter(function (item) {
      return item.page === page;
    });
  }

  function cardsHtml(page) {
    var inline = state.matched && state.matched.inline ? state.matched.inline : [];
    var list = cardsForPage(page, inline);
    if (!list.length) return "";
    return list
      .map(function (item) {
        var typeLabel = TYPE_LABEL[item.type] || TYPE_LABEL.weak;
        var label = item.label && item.label !== typeLabel ? '<span class="rp-card-label">' + esc(item.label) + "</span>" : "";
        return (
          '<div class="rp-card rp-type-' +
          esc(item.type) +
          '" data-line="' +
          item.line +
          '" data-rp-id="' +
          esc(item.id) +
          '">' +
          '<div class="rp-card-head"><span class="rp-card-badge">' +
          esc(item.badge) +
          "</span>" +
          '<span class="rp-card-type">' +
          esc(typeLabel) +
          "</span>" +
          label +
          "</div>" +
          '<p class="rp-card-comment">' +
          esc(item.comment) +
          "</p></div>"
        );
      })
      .join("");
  }

  function pagesHtml() {
    var pages = state.pages || [];
    var total = pages.length;
    return pages
      .map(function (page, idx) {
        var isLast = idx === total - 1;
        var inline = state.matched && state.matched.inline ? state.matched.inline : [];
        var count = cardsForPage(page.page, inline).length;
        var head =
          '<div class="rp-page-head' +
          (page.page === 1 ? " rp-page-head--with-stamp" : "") +
          '">' +
          '<div><div class="rp-page-head-title"><span class="rp-subject">' +
          esc(subjectLabel()) +
          "</span> · 제 " +
          page.page +
          " 쪽 / 총 " +
          total +
          " 쪽</div>" +
          '<div class="rp-page-head-meta">' +
          (count ? "첨삭 " + count + "개" : "&nbsp;") +
          "</div></div>" +
          (page.page === 1 ? stampHtml() : "") +
          "</div>";
        return (
          '<section class="rp-page' +
          (isLast ? " rp-page-last" : "") +
          '" data-page="' +
          page.page +
          '">' +
          head +
          (page.page === 1 ? HINT_HTML : "") +
          '<div class="rp-body"><div class="rp-sheet"><div class="rp-lines">' +
          linesHtml(page) +
          "</div></div>" +
          '<div class="rp-margin" data-page="' +
          page.page +
          '">' +
          cardsHtml(page.page) +
          "</div></div></section>"
        );
      })
      .join("");
  }

  function notesHtml(list, kind) {
    if (!list || !list.length) return '<p class="rp-empty">해당 항목이 없습니다.</p>';
    return list
      .map(function (item) {
        var section = item.section ? '<span class="rp-note-section">' + esc(item.section) + "</span>" : "";
        return '<div class="rp-note">' + section + "<span>" + esc(item.comment) + "</span></div>";
      })
      .join("");
  }

  function nextActionsHtml(list) {
    if (!list || !list.length) return '<p class="rp-empty">해당 항목이 없습니다.</p>';
    return list
      .map(function (item, idx) {
        return (
          // 근거 sourceId(deductions-0 등)는 서버 검증용 내부 값이라 화면·인쇄에 노출하지 않는다.
          '<div class="rp-next-item"><span class="rp-next-num">' +
          (idx + 1) +
          "</span><div><p class=\"rp-next-title\">" +
          esc(item.title) +
          '</p><p class="rp-next-action">' +
          esc(item.action) +
          "</p></div></div>"
        );
      })
      .join("");
  }

  function deductionsHtml() {
    var fb = gradingOf(state.record);
    var list = Array.isArray(fb.deductions) ? fb.deductions : [];
    if (!list.length) return "";
    return (
      '<div class="rp-summary-group"><h4>채점에서 나온 감점 요약</h4>' +
      list
        .map(function (d) {
          return '<div class="rp-note"><span>' + esc(d) + "</span></div>";
        })
        .join("") +
      "</div>"
    );
  }

  function summaryHtml() {
    var result = state.result;
    var pages = state.pages || [];
    var lastPage = pages[pages.length - 1];
    var filled = lastPage ? SL.filledLineCount(lastPage) : 0;
    // 마지막 쪽이 거의 다 찼으면(18줄 이상) 22줄 규격을 압축하지 않고 총평을 별도 쪽으로 넘긴다.
    var newPageClass = filled >= 18 ? " rp-summary-newpage" : "";

    if (!result) {
      var extra = deductionsHtml();
      if (!extra) return "";
      return '<section class="rp-summary' + newPageClass + '"><h3>첨삭 총평 및 보완 포인트</h3>' + extra + "</section>";
    }

    var groupGeneral =
      result.generalNotes && result.generalNotes.length
        ? '<div class="rp-summary-group rp-group-general"><h4>일반 첨삭 메모</h4>' + notesHtml(result.generalNotes, "general") + "</div>"
        : "";

    return (
      '<section class="rp-summary' +
      newPageClass +
      '"><h3>첨삭 총평 및 보완 포인트</h3>' +
      '<div class="rp-summary-group"><h4>누락 · 분량 보완</h4>' +
      notesHtml(result.missingNotes, "missing") +
      "</div>" +
      groupGeneral +
      '<div class="rp-summary-group rp-group-next"><h4>다음 답안에서 개선할 포인트</h4>' +
      nextActionsHtml(result.nextActions) +
      "</div>" +
      deductionsHtml() +
      "</section>"
    );
  }

  function statusHtml() {
    if (state.loading) {
      return (
        '<div class="rp-status rp-status-loading"><span class="rp-spin"></span>' +
        "<span>빨간펜 선생님이 답안을 읽고 있습니다… (탭을 처음 열 때 한 번만 호출합니다)</span></div>"
      );
    }
    var notice = limitNotice(state.record);
    if (notice) return '<div class="rp-status rp-status-info"><span>' + esc(notice) + "</span></div>";
    if (state.error) {
      return (
        '<div class="rp-status rp-status-error"><span>' +
        esc(state.error) +
        "</span><button type=\"button\" class=\"rp-retry-btn\" onclick=\"CPLARedPen.retry()\">첨삭 다시 시도</button></div>"
      );
    }
    return "";
  }

  function render() {
    var root = container();
    if (!root) return;
    if (!state.record) {
      root.innerHTML = '<div class="rp-status rp-status-info">채점 결과가 있으면 여기에서 빨간펜 첨삭 답안지를 볼 수 있습니다.</div>';
      return;
    }
    root.innerHTML = statusHtml() + pagesHtml() + summaryHtml();
    layoutCards();
    syncPrintButton();
  }

  /** 데스크톱 우측 여백 코멘트 — 카드끼리 겹치지 않게 누적 y-offset으로 쌓는다(최소 8px 간격). */
  function layoutCards() {
    var root = container();
    if (!root) return;
    var pages = root.querySelectorAll(".rp-page");
    Array.prototype.forEach.call(pages, function (pageEl) {
      var lineEl = pageEl.querySelector(".rp-line");
      var margin = pageEl.querySelector(".rp-margin");
      if (!lineEl || !margin) return;
      var lineHeight = lineEl.getBoundingClientRect().height || 27;
      var cards = Array.prototype.slice.call(margin.querySelectorAll(".rp-card"));
      var cursor = 0;
      cards.forEach(function (card) {
        var lineIdx = Math.max(0, Number(card.dataset.line || 1) - 1);
        var top = Math.max(cursor, lineIdx * lineHeight);
        card.style.top = top + "px";
        var h = card.getBoundingClientRect().height || 60;
        cursor = top + h + 8;
      });
      var lines = pageEl.querySelectorAll(".rp-line").length;
      margin.style.minHeight = Math.max(cursor, lines * lineHeight) + "px";
    });
  }

  function syncPrintButton() {
    var btn = document.getElementById("rp-print-btn");
    // 기록이 없거나 첨삭을 아직 불러오는 중이면 인쇄 버튼은 눌리지 않게 둔다.
    if (btn) btn.disabled = !state.record || state.loading === true;
  }

  // ---------------------------------------------------------------- 탭

  function setTab(tab) {
    state.tab = tab === "redpen" ? "redpen" : "sheet";
    var sheetView = document.getElementById("result-container");
    var redpenView = container();
    var sheetBtn = document.getElementById("rtab-sheet");
    var redpenBtn = document.getElementById("rtab-redpen");
    var isRedpen = state.tab === "redpen";
    if (sheetView) sheetView.classList.toggle("is-hidden", isRedpen);
    if (redpenView) redpenView.classList.toggle("is-hidden", !isRedpen);
    if (sheetBtn) {
      sheetBtn.classList.toggle("is-active", !isRedpen);
      sheetBtn.setAttribute("aria-selected", String(!isRedpen));
    }
    if (redpenBtn) {
      redpenBtn.classList.toggle("is-active", isRedpen);
      redpenBtn.setAttribute("aria-selected", String(isRedpen));
    }
    if (isRedpen) openRedPen();
  }

  function openRedPen() {
    if (!state.record) return;
    if (!state.pages) state.pages = buildPages(state.record);
    var key = cacheKey(state.record, state.pages);
    state.recordKey = key;

    if (state.result) {
      render();
      return;
    }
    var cached = state.cache.get(key);
    if (cached) {
      state.result = cached;
      state.error = "";
      state.matched = M.matchAnnotations(state.pages, cached.inlineAnnotations || []);
      render();
      return;
    }
    if (state.inFlightKey === key) return; // 연속 클릭·탭 전환에도 API는 1회만
    fetchAnnotation(key);
  }

  function fetchAnnotation(key) {
    var record = state.record;
    var pages = state.pages;
    if (!record || !pages) return;
    if (limitNotice(record)) { render(); return; } // 요청 직전 단일 지점. 안내는 statusHtml()이 그린다.
    var token = ++state.token;
    state.inFlightKey = key;
    state.loading = true;
    state.error = "";
    render();

    var payload = buildPayload(record, pages);
    fetch("/api/annotate-answer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return null;
          })
          .then(function (data) {
            if (!res.ok || !data) {
              var msg = (data && data.message) || "첨삭을 불러오지 못했습니다. (HTTP " + res.status + ")";
              var err = new Error(msg);
              err.httpStatus = res.status;
              throw err;
            }
            return data;
          });
      })
      .then(function (data) {
        if (token !== state.token || state.recordKey !== key) return; // stale 응답은 화면을 덮지 않는다
        state.result = data;
        state.cache.set(key, data);
        state.matched = M.matchAnnotations(pages, data.inlineAnnotations || []);
      })
      .catch(function (e) {
        if (token !== state.token || state.recordKey !== key) return;
        state.error = e && e.message ? e.message : "첨삭을 불러오지 못했습니다.";
      })
      .then(function () {
        if (state.inFlightKey === key) state.inFlightKey = "";
        if (token !== state.token) return;
        state.loading = false;
        render();
      });
  }

  function retry() {
    if (!state.record) return;
    if (!state.pages) state.pages = buildPages(state.record);
    var key = cacheKey(state.record, state.pages);
    state.error = "";
    state.result = null;
    state.matched = null;
    state.recordKey = key;
    state.cache.delete(key);
    fetchAnnotation(key);
  }

  // ---------------------------------------------------------------- 모바일 하단 시트

  function findAnnotation(id) {
    var inline = state.matched && state.matched.inline ? state.matched.inline : [];
    for (var i = 0; i < inline.length; i++) {
      if (inline[i].id === id) return inline[i];
    }
    return null;
  }

  function openPopover(id) {
    var item = findAnnotation(id);
    if (!item) return;
    var backdrop = document.getElementById("rp-sheet-backdrop");
    var pop = document.getElementById("rp-sheet-pop");
    var badge = document.getElementById("rp-pop-badge");
    var typeEl = document.getElementById("rp-pop-type");
    var labelEl = document.getElementById("rp-pop-label");
    var commentEl = document.getElementById("rp-pop-comment");
    var quoteEl = document.getElementById("rp-pop-quote");
    if (!pop) return;
    if (badge) badge.textContent = item.badge;
    var typeLabel = TYPE_LABEL[item.type] || TYPE_LABEL.weak;
    if (typeEl) {
      typeEl.textContent = typeLabel;
      typeEl.className = "rp-pop-type" + (item.type === "weak" ? " rp-type-weak" : item.type === "good" ? " rp-type-good" : "");
    }
    if (labelEl) {
      var specific = item.label && item.label !== typeLabel ? item.label : "";
      labelEl.textContent = specific;
      labelEl.style.display = specific ? "" : "none";
    }
    if (commentEl) commentEl.textContent = item.comment || "";
    if (quoteEl) quoteEl.textContent = item.quote ? "“" + item.quote + "”" : "";
    if (backdrop) backdrop.classList.add("is-open");
    pop.classList.add("is-open");
  }

  function closePopover() {
    var backdrop = document.getElementById("rp-sheet-backdrop");
    var pop = document.getElementById("rp-sheet-pop");
    if (backdrop) backdrop.classList.remove("is-open");
    if (pop) pop.classList.remove("is-open");
  }

  function bindEvents() {
    var root = container();
    if (root && !root.dataset.bound) {
      root.dataset.bound = "1";
      root.addEventListener("click", function (e) {
        var mark = e.target && e.target.closest ? e.target.closest(".rp-mark") : null;
        if (mark) openPopover(mark.getAttribute("data-rp-id"));
      });
    }
    var cardRoot = container();
    if (cardRoot && !cardRoot.dataset.cardBound) {
      cardRoot.dataset.cardBound = "1";
      cardRoot.addEventListener("click", function (e) {
        var card = e.target && e.target.closest ? e.target.closest(".rp-card") : null;
        if (card) openPopover(card.getAttribute("data-rp-id"));
      });
    }
    window.addEventListener("resize", function () {
      if (state.tab === "redpen") layoutCards();
    });
  }

  /** 결과가 새로 렌더링되면 첨삭 상태도 초기화한다(이전 답안의 첨삭이 남지 않게). */
  function onResultRendered(record) {
    state.record = record || null;
    state.pages = record ? buildPages(record) : null;
    state.result = null;
    state.matched = null;
    state.error = "";
    state.loading = false;
    state.inFlightKey = "";
    state.token += 1; // 이전 답안의 늦은 응답 차단
    state.recordKey = record && state.pages ? cacheKey(record, state.pages) : "";
    closePopover();
    setTab("sheet");
    render();
    syncPrintButton();
  }

  function printSheet() {
    if (!state.record) return;
    setTab("redpen");
    closePopover();
    if (state.loading) {
      // 아직 첨삭이 없으면 빈 답안지가 인쇄되므로 먼저 알린다.
      if (window.showMsg) window.showMsg("첨삭을 불러오는 중입니다. 잠시 후 다시 눌러 주세요.");
      return;
    }
    try {
      window.print();
    } catch (e) {}
  }

  var api = {
    onResultRendered: onResultRendered,
    setTab: setTab,
    retry: retry,
    print: printSheet,
    openPopover: openPopover,
    closePopover: closePopover,
    _state: state,
  };
  window.CPLARedPen = api;

  bindEvents();

  // 앱의 결과 렌더링이 끝난 뒤 첨삭 상태를 초기화한다.
  var origRender = window.renderExamResult;
  if (typeof origRender === "function") {
    window.renderExamResult = function (data) {
      var out = origRender.apply(this, arguments);
      try {
        onResultRendered(data);
      } catch (e) {}
      return out;
    };
  }
})();
