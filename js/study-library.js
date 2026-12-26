/**
 * CPLA 트레이너 — 통합 학습자료실 화면 (Phase 2)
 *
 * PDF 등록 → 회차 선택 → 추출 결과 검토 → 모의고사 등록 4단계.
 *
 * 설계 원칙
 *  - 초기에는 getTextContent() 만으로 217쪽 텍스트·회차 후보를 빠르게 띄운다.
 *    getOperatorList()(도식·표 신호)는 **사용자가 고른 회차 페이지에만** 지연 실행한다.
 *  - AI 는 경계·구조만 판별하고, 원문은 코드가 그대로 슬라이싱한다(js/pdf-extract.js).
 *  - 배점표 숫자 검증은 결정론(js/rubric-verify.js)이 기본, AI 구조 추출은 보조 버튼.
 *  - 공통 채점평·회차 배점표는 회차 1곳에만 저장하고 문항은 참조로 연결한다.
 *  - 원본 PDF·페이지 텍스트는 IndexedDB(계정 스코프)에만 둔다. 앱 DB 에는 경량 메타데이터만.
 */
(function (root) {
  "use strict";

  var PX = null;
  var CORE = null;
  var STORE = null;
  var RV = null;

  function api() {
    PX = root.CPLAPdfExtract || PX;
    CORE = root.CPLAStudyCore || CORE;
    STORE = root.CPLAStudyStore || STORE;
    RV = root.CPLARubricVerify || RV;
  }

  var SUBJECTS = ["노동법", "인사노무관리", "행정쟁송법", "민사소송법"];
  var SEG_TABS = [
    { key: "question", label: "문제" },
    { key: "modelAnswer", label: "모범답안" },
    { key: "instructorFeedback", label: "강사 채점평" },
    { key: "gradingRubric", label: "강사 배점표" },
  ];

  var S = {
    tab: "materials",
    materials: [],
    originalIds: {},
    detailId: null,
    wizard: null,
    review: null,
    viewer: { page: 1, zoom: 1, materialId: null },
    aiCalls: { detectRounds: 0, boundaries: 0, visual: 0, rubric: 0 },
    busy: false,
  };

  // ---------------------------------------------------------------- 기본 유틸

  /** 지금 열려 있는 앱 DB의 범위 uid. 로그인 상태가 먼저 바뀌어도 메모리 DB와 같은 계정의 IndexedDB를 쓰도록 앱 범위를 따른다(2C). */
  function uid() {
    if (typeof root.getAppScopeInfo === "function") return root.getAppScopeInfo().uid || "local";
    return (root.currentUser && root.currentUser.uid) || "local";
  }

  /**
   * 계정 전환(cpla-scope-changed)마다 올라가는 세대. wizard·review 등 진행 중인 작업 객체는 만들 때의 값을 epoch로 들고 있고,
   * 비동기 단계를 지난 뒤 stale(x)이면 새 범위의 앱 DB·IndexedDB에 쓰지 않고 멈춘다.
   */
  var epoch = 0;
  function stale(x) {
    return !x || (x.epoch !== undefined && x.epoch !== epoch);
  }

  function el(id) {
    return document.getElementById(id);
  }

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function toast(msg) {
    if (typeof root.showMsg === "function") root.showMsg(msg);
  }

  /** 화면이 읽고 고치는 앱 DB. 2E 이후에는 기존 자료 + 분리 자료를 합친 뷰(getAppDBLive)다. */
  function db() {
    var get = typeof root.getAppDBLive === "function" ? root.getAppDBLive : root.getAppDB;
    return (typeof get === "function" && get()) || { questions: [] };
  }

  /** 본문서에 실제로 저장되는 값(분리 자료 제외). 본문서 용량 점검에 쓴다. */
  function legacyDb() {
    return (typeof root.getAppDB === "function" && root.getAppDB()) || db();
  }

  /** 2E 학습자료 회차 저장소(js/library-store.js). 없으면 모든 자료가 기존 구조로 저장된다. */
  function libStore() {
    return root.CPLALibraryStore || null;
  }

  /** 검토 초안 사본(IndexedDB sessions)의 키. 회차 id는 PDF마다 겹치므로 자료 id와 함께 쓴다. */
  function draftKey(materialId, roundId) {
    return "review:" + materialId + "~" + roundId;
  }

  /**
   * 검토 화면에서 저장한다. 화면을 연 때의 회차 판(review.libBase)을 넘겨, 그 사이 다른 기기 판을 받았으면 덮지 않고 충돌로 보존하게 한다(2E).
   * 저장한 뒤에는 이번 판을 새 기준으로 삼는다(같은 화면의 다음 저장이 자기 저장을 충돌로 보지 않게).
   */
  function saveDbFor(r) {
    var LS = libStore();
    if (LS && r && r.libBase) LS.useBase(r.materialId, r.roundId, r.libBase);
    saveDb();
    if (LS && r) r.libBase = LS.baseToken(r.materialId, r.roundId) || r.libBase;
  }

  /** 회차 id("r1" 등)는 자료마다 겹친다. 자료 id와 함께 같아야 같은 회차다. */
  function sameRound(x, materialId, roundId) {
    return !!x && x.roundId === roundId && (!x.materialId || !materialId || x.materialId === materialId);
  }

  function saveDb() {
    if (typeof root.saveAppDB === "function") root.saveAppDB();
  }

  function studyMaterials() {
    var d = db();
    if (!Array.isArray(d.studyMaterials)) d.studyMaterials = [];
    return d.studyMaterials;
  }

  function studyRounds() {
    var d = db();
    if (!Array.isArray(d.studyRounds)) d.studyRounds = [];
    return d.studyRounds;
  }

  function findMaterial(materialId) {
    return studyMaterials().filter(function (m) {
      return m.materialId === materialId;
    })[0] || null;
  }

  function findRound(roundId, materialId) {
    return studyRounds().filter(function (r) {
      return sameRound(r, materialId, roundId);
    })[0] || null;
  }

  function cloudState() {
    var c = root.CPLACloudStatus || null;
    return c || { state: root.currentUser ? "unknown" : "local_only" };
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function nextTick() {
    return new Promise(function (r) {
      setTimeout(r, 0);
    });
  }

  function setBusy(label) {
    S.busy = !!label;
    var box = el("lib-busy");
    if (!box) return;
    if (label) {
      box.classList.remove("hidden");
      var t = el("lib-busy-text");
      if (t) t.textContent = label;
    } else {
      box.classList.add("hidden");
    }
  }

  function showError(msg) {
    var box = el("lib-error");
    if (!box) {
      toast(msg);
      return;
    }
    box.classList.remove("hidden");
    box.innerHTML =
      '<div class="flex items-start gap-2"><i class="ri-error-warning-line text-rose-500 mt-0.5"></i><div class="flex-1"><p class="text-[12px] font-bold text-rose-800 whitespace-pre-wrap">' +
      esc(msg) +
      '</p></div><button onclick="CPLAStudyLibrary.hideError()" class="text-rose-400 hover:text-rose-600 px-1">✕</button></div>';
  }

  function clearError() {
    var box = el("lib-error");
    if (box) box.classList.add("hidden");
  }

  async function postConvert(payload) {
    var res = await fetch("/api/process-ai-convert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    var data = null;
    try {
      data = await res.json();
    } catch (e) {}
    if (!res.ok) {
      var msg = (data && data.message) || "AI 요청에 실패했습니다(HTTP " + res.status + ").";
      var err = new Error(msg);
      err.status = res.status;
      err.payload = data;
      throw err;
    }
    return data || {};
  }

  // ---------------------------------------------------------------- 메인 목록

  function views() {
    var qs = db().questions || [];
    return studyMaterials().map(function (m) {
      return CORE.describeMaterial(m, { questions: qs, originalInDevice: !!S.originalIds[m.materialId], cloud: cloudState() });
    });
  }

  async function refreshOriginals() {
    var ep = epoch;
    var out = {};
    var list = studyMaterials();
    for (var i = 0; i < list.length; i++) {
      try {
        var rec = await STORE.getPdf(uid(), list[i].materialId);
        if (rec && rec.blob) out[list[i].materialId] = true;
      } catch (e) {}
    }
    if (ep !== epoch) return; // 계정이 바뀌었으면 이전 계정의 확인 결과를 새 화면에 넣지 않는다.
    S.originalIds = out;
  }

  function renderFilters() {
    var sel = el("lib-filter-subject");
    if (sel && sel.options.length <= 1) {
      sel.innerHTML =
        '<option value="all">전체 과목</option>' +
        SUBJECTS.map(function (s) {
          return '<option value="' + esc(s) + '">' + esc(s) + "</option>";
        }).join("");
    }
    var courseSel = el("lib-filter-course");
    if (courseSel) {
      var keep = courseSel.value || "all";
      var courses = CORE.collectCourses(views());
      courseSel.innerHTML =
        '<option value="all">전체 GS 기수</option>' +
        courses
          .map(function (c) {
            return '<option value="' + esc(c) + '">' + esc(c) + "</option>";
          })
          .join("");
      courseSel.value = courses.indexOf(keep) >= 0 ? keep : "all";
    }
  }

  function badge(text, tone) {
    var cls =
      tone === "done"
        ? "bg-emerald-50 text-emerald-700 border-emerald-100"
        : tone === "warn"
          ? "bg-rose-50 text-rose-600 border-rose-100"
          : tone === "review"
            ? "bg-amber-50 text-amber-700 border-amber-100"
            : tone === "info"
              ? "bg-blue-50 text-blue-600 border-blue-100"
              : "bg-slate-50 text-slate-500 border-slate-200";
    return '<span class="inline-flex items-center px-2 py-0.5 rounded-md border text-[10px] font-bold ' + cls + '">' + esc(text) + "</span>";
  }

  function render() {
    api();
    var listEl = el("lib-list");
    if (!listEl) return;
    renderFilters();
    var filter = {
      query: (el("lib-search") && el("lib-search").value) || "",
      subject: (el("lib-filter-subject") && el("lib-filter-subject").value) || "all",
      course: (el("lib-filter-course") && el("lib-filter-course").value) || "all",
    };
    var all = views();
    var shown = CORE.filterMaterials(all, filter);
    var empty = el("lib-empty");
    if (empty) empty.classList.toggle("hidden", shown.length > 0);

    var storage = el("lib-storage-notice");
    if (storage) {
      // 본문서 사용량은 실제로 본문서에 저장되는 값(2E 분리 자료 제외)으로 잰다.
      var base = legacyDb();
      var cap = CORE.checkCapacity({ questions: base.questions || [], history: base.history || [], studyMaterials: base.studyMaterials || [], studyRounds: base.studyRounds || [] }, []);
      var LSn = libStore() ? libStore().activeCount() : 0;
      storage.innerHTML =
        '<i class="ri-hard-drive-2-line mr-1"></i>원본 PDF는 이 기기에 보관됩니다. 등록된 학습 자료는 기존 동기화 기능을 통해 다른 기기에서도 사용할 수 있으며, 원본 확인이 필요한 경우 PDF를 다시 첨부해야 합니다. ' +
        '<span class="text-slate-400">· 앱 DB 사용량 ' +
        CORE.formatBytes(cap.baseBytes) +
        " / 안전 한도 " +
        CORE.formatBytes(cap.safeLimit) +
        (LSn ? " · 새 저장 구조 학습자료 " + LSn + "개 회차(회차별 문서로 저장, 위 사용량에 포함되지 않음)" : "") +
        "</span>";
    }

    var deletedHtml = deletedSection();
    if (!shown.length) {
      listEl.innerHTML = deletedHtml;
      return;
    }
    listEl.innerHTML = deletedHtml + shown
      .map(function (v) {
        var roundChips = v.rounds.length
          ? v.rounds
              .map(function (r) {
                return (
                  '<button onclick="CPLAStudyLibrary.openRound(\'' +
                  esc(v.materialId) +
                  "','" +
                  esc(r.roundId) +
                  '\')" class="inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-bold ' +
                  (r.status === "approved"
                    ? "bg-emerald-50 text-emerald-700 border-emerald-100"
                    : r.status === "extracted"
                      ? "bg-amber-50 text-amber-700 border-amber-100"
                      : "bg-white text-slate-600 border-slate-200 hover:border-emerald-300") +
                  '">' +
                  esc(r.label) +
                  ' <span class="text-slate-400">' + r.pages + "p</span>" +
                  (r.questionCount ? ' <span class="text-emerald-600">·' + r.questionCount + "문항</span>" : "") +
                  "</button>"
                );
              })
              .join("")
          : '<span class="text-[11px] text-slate-400">회차 후보 없음 — 검토를 열어 페이지 범위를 직접 지정하세요.</span>';

        return (
          '<div class="neo-card p-4 md:p-5">' +
          '<div class="flex flex-col md:flex-row md:items-start md:justify-between gap-3">' +
          "<div class=\"min-w-0\">" +
          '<div class="flex flex-wrap items-center gap-1.5 mb-1">' +
          badge(v.subject || "과목 미지정", "info") +
          (v.course ? badge(v.course, "idle") : "") +
          (v.instructor ? badge(v.instructor, "idle") : "") +
          badge(v.status.label, v.status.tone) +
          badge(v.storage.original, v.storage.originalInDevice ? "done" : "warn") +
          splitBadge(v) +
          "</div>" +
          '<h3 class="font-extrabold text-slate-800 text-[15px] md:text-base truncate">' +
          esc(v.title) +
          "</h3>" +
          '<p class="text-[11px] text-slate-500 mt-1">' +
          v.pageCount +
          "쪽 · " +
          v.fileSizeLabel +
          " · 회차 " +
          v.roundCount +
          "개 · 등록 모의고사 " +
          v.questionCount +
          "문항 · 해시 " +
          esc(v.fileHashShort) +
          "</p>" +
          '<p class="text-[11px] text-slate-400 mt-0.5">' +
          esc(v.storage.sync) +
          (v.extractionTiming && v.extractionTiming.totalMs ? " · 초기 추출 " + esc(CORE.formatDuration(v.extractionTiming.textMs || v.extractionTiming.totalMs)) : "") +
          "</p>" +
          "</div>" +
          '<div class="flex flex-wrap gap-2 shrink-0">' +
          '<button onclick="CPLAStudyLibrary.openMaterial(\'' +
          esc(v.materialId) +
          '\')" class="px-3 py-2 rounded-xl bg-slate-900 text-white text-[11px] font-bold hover:bg-slate-800">회차 보기</button>' +
          '<button onclick="CPLAStudyLibrary.openReviewForMaterial(\'' +
          esc(v.materialId) +
          '\')" class="px-3 py-2 rounded-xl bg-white border border-slate-200 text-slate-700 text-[11px] font-bold hover:bg-slate-50">검토·등록</button>' +
          "</div>" +
          "</div>" +
          '<div class="mt-3 flex flex-wrap gap-1.5">' +
          roundChips +
          "</div>" +
          "</div>"
        );
      })
      .join("");
  }

  /** 2F-1 삭제한 자료 목록(복원 버튼). 삭제 표시한 회차가 있는 자료만 보인다. 없으면 빈 문자열. */
  function deletedSection() {
    var LS = libStore();
    var list = LS && typeof LS.deletedMaterials === "function" ? LS.deletedMaterials() : [];
    if (!list.length) return "";
    return (
      '<div class="neo-card p-4 md:p-5 border border-rose-100">' +
      '<p class="font-extrabold text-slate-700 text-[13px] mb-1"><i class="ri-delete-bin-6-line"></i> 삭제한 자료</p>' +
      '<p class="text-[11px] text-slate-500 mb-2 leading-relaxed">삭제 표시한 자료는 학습·모의고사 선택에서 빠져 있습니다. [복원]을 누르면 삭제 전 내용과 같은 식별자로 되살립니다. 원본 PDF는 다시 첨부해야 합니다.</p>' +
      list.map(function (x) {
        return '<div class="flex items-center justify-between gap-2 py-1.5 border-t border-slate-100">' +
          '<span class="text-[12px] text-slate-700 min-w-0 truncate">' + esc(x.title || "이름 없는 자료") +
          ' <span class="text-slate-400">· ' + (x.keys.length ? "삭제 표시 회차 " + x.keys.length + "개" : "자료") + (x.whole ? "" : " (일부 회차)") + "</span></span>" +
          '<button onclick="CPLAStudyLibrary.restoreDeleted(\'' + esc(x.materialId) + '\')" class="shrink-0 px-3 py-1.5 rounded-lg bg-white border border-rose-200 text-rose-700 text-[11px] font-bold hover:bg-rose-50">복원</button>' +
          "</div>";
      }).join("") +
      "</div>"
    );
  }

  /** 2E 분리 회차의 저장 상태(카드 배지). 분리 회차가 없으면 빈 문자열. 확인이 필요한 상태를 먼저 보여 준다. */
  function splitBadge(v) {
    var LS = libStore();
    if (!LS) return "";
    var states = v.rounds.map(function (r) { return LS.statusOf(v.materialId, r.roundId); }).filter(Boolean);
    if (!states.length) return "";
    var bad = states.filter(function (s) { return s.state !== "synced" && s.state !== "pending"; })[0];
    var pend = states.filter(function (s) { return s.state === "pending"; })[0];
    var s = bad || pend || states[0];
    return badge("새 저장 구조 · " + s.label, bad ? "warn" : pend ? "review" : "done");
  }

  function roundSplitLine(materialId, roundId) {
    var LS = libStore();
    var s = LS && LS.statusOf(materialId, roundId);
    return s ? '<p class="text-[10px] ' + (s.state === "synced" ? "text-emerald-600" : s.state === "pending" ? "text-amber-600" : "text-rose-600 font-bold") + '">새 저장 구조 · ' + esc(s.label) + "</p>" : "";
  }

  // ---------------------------------------------------------------- 자료 상세

  function openMaterial(materialId) {
    S.detailId = materialId;
    var v = views().filter(function (x) {
      return x.materialId === materialId;
    })[0];
    if (!v) return;
    var box = el("lib-detail");
    if (!box) return;
    box.classList.remove("hidden");
    box.innerHTML =
      '<div class="flex items-start justify-between gap-3 mb-3">' +
      '<div><h3 class="font-extrabold text-slate-800">' +
      esc(v.title) +
      '</h3><p class="text-[11px] text-slate-500 mt-1">' +
      esc(v.subject) +
      " · " +
      esc(v.course || "GS 기수 미지정") +
      " · " +
      v.pageCount +
      "쪽 · " +
      esc(v.storage.original) +
      "</p></div>" +
      '<button onclick="CPLAStudyLibrary.closeMaterial()" class="text-slate-400 hover:text-slate-700">✕</button>' +
      "</div>" +
      (v.rounds.length
        ? '<ul class="space-y-2">' +
          v.rounds
            .map(function (r) {
              return (
                '<li class="flex flex-col md:flex-row md:items-center md:justify-between gap-2 p-3 rounded-xl border border-slate-200 bg-white">' +
                '<div class="min-w-0"><p class="text-[12px] font-bold text-slate-800">' +
                esc(r.label) +
                "</p>" +
                '<p class="text-[11px] text-slate-500">' +
                r.startPage +
                "~" +
                r.endPage +
                "쪽 · " +
                r.statusLabel +
                " · 등록 문항 " +
                r.questionCount +
                "개</p>" +
                roundSplitLine(v.materialId, r.roundId) +
                "</div>" +
                '<div class="flex gap-2 shrink-0">' +
                '<button onclick="CPLAStudyLibrary.openRound(\'' +
                esc(v.materialId) +
                "','" +
                esc(r.roundId) +
                '\')" class="px-3 py-1.5 rounded-lg bg-white border border-slate-200 text-[11px] font-bold text-slate-700 hover:bg-slate-50">' +
                (r.status === "approved" ? "자료 보기" : "검토") +
                "</button>" +
                // 7단계(요구 19.3): 등록한 회차는 그 회차를 펼친 모의고사 준비 화면으로 바로 간다(고르거나 시작하지는 않음).
                (r.status === "approved" && r.questionCount
                  ? '<button onclick="CPLAStudyLibrary.goExamRound(\'' + esc(v.materialId) + "','" + esc(r.roundId) + '\')" class="px-3 py-1.5 rounded-lg bg-slate-900 text-white text-[11px] font-bold hover:bg-slate-800">모의고사 준비</button>'
                  : "") +
                "</div></li>"
              );
            })
            .join("") +
          "</ul>"
        : '<p class="text-[12px] text-slate-500">아직 회차가 없습니다. [검토·등록]에서 회차 페이지 범위를 지정하세요.</p>') +
      '<div class="flex flex-wrap gap-2 mt-4 pt-3 border-t border-slate-100">' +
      (v.storage.originalInDevice
        ? ""
        : '<label class="px-3 py-1.5 rounded-lg bg-white border border-emerald-200 text-emerald-700 text-[11px] font-bold hover:bg-emerald-50 cursor-pointer">원본 PDF 다시 첨부<input type="file" accept="application/pdf,.pdf" class="hidden" onchange="CPLAStudyLibrary.reattachOriginal(\'' +
          esc(v.materialId) +
          '\', this)"></label>') +
      '<button onclick="CPLAStudyLibrary.deleteOriginal(\'' +
      esc(v.materialId) +
      '\')" class="px-3 py-1.5 rounded-lg bg-white border border-amber-200 text-amber-700 text-[11px] font-bold hover:bg-amber-50">원본 PDF만 기기에서 삭제</button>' +
      '<button onclick="CPLAStudyLibrary.deleteMaterial(\'' +
      esc(v.materialId) +
      '\')" class="px-3 py-1.5 rounded-lg bg-white border border-rose-200 text-rose-600 text-[11px] font-bold hover:bg-rose-50">자료 전체 삭제</button>' +
      "</div>" +
      '<p class="text-[10px] text-slate-400 mt-2">원본 삭제와 등록된 모의고사 삭제는 별개입니다. 원본을 지워도 모의고사는 그대로 남습니다.</p>';
    box.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function closeMaterial() {
    S.detailId = null;
    var box = el("lib-detail");
    if (box) box.classList.add("hidden");
  }

  function deleteOriginal(materialId) {
    if (!confirm("이 기기에서 원본 PDF만 삭제할까요?\n추출된 텍스트와 등록된 모의고사는 그대로 남습니다. 원본 페이지 보기는 다시 첨부해야 합니다.")) return;
    var ep = epoch;
    STORE.deleteOriginalOnly(uid(), materialId)
      .then(function () {
        toast("원본 PDF를 이 기기에서 삭제했습니다. 등록 자료는 그대로입니다.");
        return refreshOriginals();
      })
      .then(function () {
        if (ep === epoch) render();
      });
  }

  /**
   * 2E 분리 회차를 먼저 삭제 표시한다(논리적 삭제). 회차 하나라도 이 기기에 표시하지 못하면 성공으로 보지 않고,
   * 원본·추출 텍스트 삭제와 기존 구조 정리를 하지 않는다. 반환: Promise<{ ok, keys, failed }>.
   */
  function deleteSplitParts(materialId) {
    var LS = libStore();
    var keys = LS ? LS.keysOfMaterial(materialId) : [];
    var splitMat = !!LS && LS.isSplitMaterial(materialId);
    if (!keys.length && !splitMat) return Promise.resolve({ ok: true, keys: keys, failed: [] });
    return LS.deleteRounds(keys).then(function (res) {
      if (!res.ok || !splitMat) return { ok: res.ok, keys: keys, failed: res.failed };
      return LS.deleteMaterialRecord(materialId).then(function (ok) { return { ok: ok, keys: keys, failed: ok ? [] : ["material"] }; });
    });
  }

  /** 삭제 표시를 클라우드에 보낸 결과를 알린다. 일부라도 반영되지 않았으면 완료로 말하지 않는다. */
  function reportSplitDelete(keys) {
    var LS = libStore();
    if (!LS || !keys.length) return;
    LS.flush().then(function () {
      var c = LS.stateCounts(keys);
      if (c.synced === keys.length) toast("삭제 표시한 회차 " + keys.length + "개를 클라우드에도 반영했습니다.");
      else toast("회차 " + keys.length + "개 중 클라우드 반영 " + c.synced + "개. 나머지 " + (keys.length - c.synced) + "개는 아직 반영되지 않았습니다(" + c.text + "). 이 기기에는 삭제 표시되어 있습니다.");
    });
  }

  /** PDF 페이지 텍스트를 이 기기에서 다시 읽어 저장한다(AI 호출 없음). cancelled()가 참이면 멈춘다. */
  async function extractPagesTo(u, materialId, buffer, cancelled) {
    var pdfLib = root.pdfjsLib;
    if (!pdfLib) throw new Error("PDF 라이브러리를 불러오지 못했습니다. 페이지를 새로고침해 주세요.");
    var doc = await pdfLib.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, disableAutoFetch: true }).promise;
    var batch = [];
    for (var i = 1; i <= doc.numPages; i++) {
      if (cancelled()) return;
      var page = await doc.getPage(i);
      var content = await page.getTextContent();
      var layout = PX.assemblePageText(content.items);
      batch.push({ page: i, text: layout.text, chars: layout.text.length, lines: layout.stats.lines, tableLines: layout.stats.tableLines, byteSize: CORE.utf8Bytes(layout.text) });
      page.cleanup();
      if (batch.length >= 25) {
        await STORE.savePages(u, materialId, batch);
        batch = [];
      }
    }
    if (batch.length && !cancelled()) await STORE.savePages(u, materialId, batch);
  }

  /**
   * 원본 PDF 다시 첨부(요구 5.11). 파일 해시(SHA-256)가 이 자료의 해시와 같을 때만 이 계정의 기기 저장소에 연결한다.
   * 해시가 다르면 아무것도 저장하지 않는다. 원본은 클라우드에 올리지 않는다. 추출 텍스트가 모자라면 이 기기에서 다시 읽는다.
   */
  async function attachOriginalFile(materialId, file) {
    api();
    var m = findMaterial(materialId);
    if (!m || !file) return false;
    var ep = epoch;
    var u = uid(); // 처리 중 계정이 바뀌어도 시작한 계정의 저장소에만 쓴다
    var check = CORE.validatePdfFile(file);
    if (!check.ok) {
      toast(check.warnings.join(" "));
      return false;
    }
    try {
      var buf = await file.arrayBuffer();
      var hash = await STORE.hashBuffer(buf);
      if (ep !== epoch) return false;
      if (!m.fileHash || CORE.normalizeHash(hash) !== CORE.normalizeHash(m.fileHash)) {
        toast("선택한 PDF가 이 자료의 원본과 다릅니다(파일 해시 불일치). 연결하지 않았습니다.");
        return false;
      }
      await STORE.savePdf(u, materialId, file, { fileName: file.name });
      if (ep !== epoch) return false;
      var pages = await STORE.listPages(u, materialId);
      if (pages.length < (Number(m.pageCount) || 1)) await extractPagesTo(u, materialId, buf, function () { return ep !== epoch; });
      if (ep !== epoch) return false;
      toast("원본 PDF를 이 기기에 다시 연결했습니다(파일 해시 일치).");
      await refreshOriginals();
      if (ep === epoch) {
        render();
        if (S.detailId === materialId) openMaterial(materialId);
      }
      return true;
    } catch (e) {
      if (ep === epoch) toast("원본 PDF를 연결하지 못했습니다: " + (e && e.message ? e.message : String(e)));
      return false;
    }
  }

  /**
   * 삭제 표시한 자료(또는 그 자료의 삭제 표시 회차)를 복원한다(2F-1, 결정 D4 A). 내용과 자료·문항 id는 그대로이고 상태만 되돌린다.
   * 원본 PDF와 추출 텍스트는 삭제 때 지웠으므로 다시 첨부해야 한다(해시가 같을 때만 연결). 반환: Promise<결과 | null(취소)>
   */
  function restoreDeleted(materialId, opts) {
    var LS = libStore();
    var item = LS ? LS.deletedMaterials().filter(function (x) { return x.materialId === materialId; })[0] : null;
    if (!item) { toast("복원할 삭제 자료를 찾지 못했습니다."); return Promise.resolve(null); }
    if (!(opts && opts.confirmed) && !confirm("삭제한 자료 「" + (item.title || "이름 없는 자료") + "」를 복원할까요?\n" + (item.keys.length ? "삭제 표시한 회차 " + item.keys.length + "개와 그 문항이 삭제 전 내용 그대로 학습·모의고사 선택에 다시 나타납니다." : "자료가 목록에 다시 나타납니다.") + " 자료·문항은 같은 식별자를 쓰므로 응시 기록과 그대로 연결됩니다.\n원본 PDF는 삭제할 때 지웠으므로 필요하면 다시 첨부해 주세요.")) return Promise.resolve(null);
    var ep = epoch;
    return LS.restoreMaterial(materialId).then(function (res) {
      if (ep !== epoch) return res;
      if (res.done.length) LS.mergeInto(db());
      if (!res.ok) toast("복원을 끝내지 못했습니다(" + res.done.length + "개 복원, " + res.failed.length + "개 실패). 실패한 회차는 삭제 표시 그대로입니다. " + (LS.cloudChecked() ? "저장 공간을 확인한 뒤 다시 시도해 주세요." : "이 기기에 없는 회차는 온라인에서 다시 시도해 주세요."));
      else if (res.done.length) {
        toast("자료를 복원했습니다(회차 " + res.done.length + "개). 클라우드 반영을 확인하는 중입니다.");
        LS.flush().then(function () {
          var c = LS.stateCounts(res.done);
          if (c.synced !== res.done.length) toast("복원한 회차 " + res.done.length + "개 중 클라우드 반영 " + c.synced + "개. 나머지는 아직 반영되지 않았습니다(" + c.text + "). 이 기기에는 복원되어 있습니다.");
        });
      } else toast("자료를 복원했습니다.");
      render();
      return res;
    });
  }

  /** 등록 마법사에서 삭제한 자료와 같은 PDF를 고른 경우: 새로 만들지 않고 그 자료를 복원한 뒤 이 파일을 원본으로 연결한다(요구 6.2). */
  function restoreFromWizard() {
    var w = S.wizard;
    var dd = w && w.deletedDuplicate;
    if (!dd) return Promise.resolve(null);
    var file = w.file;
    return restoreDeleted(dd.materialId).then(function (res) {
      if (!res || (!res.ok && !res.done.length)) return res;
      closeWizardSilently();
      return (file ? attachOriginalFile(dd.materialId, file) : Promise.resolve(false)).then(function () { render(); return res; });
    });
  }

  function reattachOriginal(materialId, input) {
    var f = input && input.files && input.files[0];
    if (input) input.value = "";
    if (f) return attachOriginalFile(materialId, f);
    return Promise.resolve(false);
  }

  function deleteMaterial(materialId) {
    var LS = libStore();
    var splitKeys = LS ? LS.keysOfMaterial(materialId) : [];
    var hasSplit = splitKeys.length > 0 || (!!LS && LS.isSplitMaterial(materialId));
    // 요구 28.2: 선택에서 빠지는 문항을 삭제 전에 보여 주고 확인을 받는다.
    var affected = hasSplit ? (db().questions || []).filter(function (q) { return q.sourceMaterialId === materialId && LS.isSplitRound(materialId, q.sourceRoundId); }) : [];
    var affectedList = affected.slice(0, 10).map(function (q) { return "· " + (q.roundLabel || "회차") + " 제" + (q.sourceQuestionNo || 1) + "문"; }).join("\n") + (affected.length > 10 ? "\n· 외 " + (affected.length - 10) + "개" : "");
    var msg = hasSplit
      ? "자료를 통째로 삭제할까요?\n원본과 추출 텍스트가 지워지고, 목록에서 사라집니다. 새 저장 구조로 저장한 회차 " + splitKeys.length + "개는 삭제 표시되어 학습·모의고사 선택에서 빠집니다. 이미 응시한 기록과 채점 결과는 그대로 남습니다." +
        (affected.length ? "\n\n선택에서 빠지는 문항 " + affected.length + "개:\n" + affectedList : "")
      : "자료를 통째로 삭제할까요?\n원본과 추출 텍스트가 지워지고, 목록에서 사라집니다. 등록된 모의고사 문항과 채점 자료(강사 채점평·배점표)는 그대로 남습니다.";
    if (!confirm(msg)) return;
    var ep = epoch;
    var u = uid();
    var splitRes = null;
    deleteSplitParts(materialId).then(function (res) {
      splitRes = res;
      if (ep !== epoch) return null;
      // 삭제 표시한 회차를 화면 DB에서 바로 뺀다(남은 사본을 아래 기존 구조 정리가 고쳐 저장하면 '다시 고친 회차'로 오인될 수 있다).
      if (libStore() && res.keys.length) libStore().mergeInto(db());
      if (!res.ok) {
        toast("회차 " + res.keys.length + "개 중 " + res.failed.length + "개를 이 기기에 삭제 표시하지 못해 삭제를 끝내지 않았습니다. 원본과 추출 텍스트는 지우지 않았습니다. 저장 공간을 확인한 뒤 다시 시도해 주세요.");
        return null;
      }
      return STORE.deleteMaterial(u, materialId).then(function () { return true; });
    }).then(function (proceed) {
      if (!proceed) return;
      if (ep !== epoch) return; // 삭제 중 계정이 바뀌었으면 새 범위의 앱 DB를 건드리지 않는다.
      var d = db();
      d.studyMaterials = studyMaterials().filter(function (m) {
        return m.materialId !== materialId;
      });
      // 등록 문항이 참조하는 회차는 지우지 않고 보존한다(H4, §28.1·28.2). 참조가 없는 회차만 정리한다.
      var referencedRoundIds = {};
      (d.questions || []).forEach(function (q) {
        if (q.sourceMaterialId === materialId && q.sourceRoundId) referencedRoundIds[q.sourceRoundId] = true;
      });
      d.studyRounds = studyRounds()
        .map(function (r) {
          if (r.materialId !== materialId) return r;
          if (referencedRoundIds[r.roundId]) return Object.assign({}, r, { retainedForQuestions: true, figureNotes: [] });
          return null; // 등록되지 않은 회차는 원본과 함께 정리한다
        })
        .filter(Boolean);
      (d.questions || []).forEach(function (q) {
        if (q.sourceMaterialId === materialId) q.sourceMaterialMissing = true;
      });
      saveDb();
      var splitN = splitRes && splitRes.keys.length;
      toast(splitN
        ? "자료를 삭제했습니다. 새 저장 구조 회차 " + splitN + "개는 삭제 표시되어 모의고사 선택에서 빠졌고, 응시 기록과 채점 결과는 그대로입니다. 클라우드 반영을 확인하는 중입니다."
        : "자료를 삭제했습니다. 등록된 모의고사 문항과 채점 자료는 그대로 남아 있습니다.");
      if (splitN) reportSplitDelete(splitRes.keys);
      closeMaterial();
      return refreshOriginals();
    }).then(function () {
      if (ep === epoch) render();
    });
  }

  // ---------------------------------------------------------------- 탭

  function setTab(tab) {
    S.tab = tab === "convert" ? "convert" : "materials";
    ["materials", "convert"].forEach(function (k) {
      var pane = el("lib-pane-" + k);
      if (pane) pane.classList.toggle("hidden", S.tab !== k);
      var btn = el("lib-tab-btn-" + k);
      if (btn) btn.classList.toggle("is-active", S.tab === k);
    });
    var addBtn = el("library-add-btn");
    if (addBtn) addBtn.classList.toggle("hidden", S.tab !== "materials");
    if (S.tab === "materials") render();
    if (S.tab === "convert" && typeof root.updateConvertInputUi === "function") root.updateConvertInputUi();
  }

  /** navigate('library') 진입점 */
  function enter() {
    api();
    setTab(S.wizard ? S.tab : S.tab || "materials");
    refreshOriginals().then(render);
  }

  // ---------------------------------------------------------------- STEP 1

  function openRegister() {
    api();
    if (S.wizard && S.wizard.step > 1 && !confirm("작성 중인 등록을 취소하고 새로 시작할까요?")) return;
    S.wizard = {
      epoch: epoch,
      step: 1,
      file: null,
      hash: "",
      materialId: null,
      meta: { subject: SUBJECTS[0], title: "", course: "", instructor: "", year: "" },
      pages: [],
      rounds: [],
      aiRounds: null,
      timing: {},
      duplicate: null,
      resumeSession: null,
    };
    S.aiCalls = { detectRounds: 0, boundaries: 0, visual: 0, rubric: 0 };
    renderWizard();
  }

  function closeWizard() {
    var warn = S.wizard ? leaveWarning(S.review) : "";
    if (warn) {
      if (!confirm(warn)) return;
      discardConfirmed(S.review);
    } else if (S.wizard && S.wizard.step > 1 && !confirm("등록을 닫을까요? 추출한 텍스트는 이 기기에 남아 있어 [검토·등록]에서 이어갈 수 있습니다.")) return;
    S.wizard = null;
    setWide(false);
    var box = el("lib-wizard");
    if (box) box.classList.add("hidden");
    ["lib-pane-materials", "lib-pane-convert", "library-tabs"].forEach(function (id) {
      var n = el(id);
      if (n) n.classList.remove("hidden");
    });
    var head = el("library-head-actions");
    if (head) head.classList.remove("hidden");
    refreshOriginals().then(render);
  }

  /** 7단계(요구 19.5·19.6): 원문 검토 화면에서만 본문 최대 너비를 넓힌다(css body.lib-wide). 다른 화면은 그대로다. */
  function setWide(on) {
    if (typeof document !== "undefined" && document.body && document.body.classList) document.body.classList.toggle("lib-wide", !!on);
  }

  function wizardShell(title, bodyHtml, footerHtml) {
    var box = el("lib-wizard");
    if (!box) return;
    setWide(!!title.wide);
    box.classList.remove("hidden");
    ["lib-pane-materials", "lib-pane-convert", "library-tabs"].forEach(function (id) {
      var n = el(id);
      if (n) n.classList.add("hidden");
    });
    var head = el("library-head-actions");
    if (head) head.classList.add("hidden");
    box.innerHTML =
      '<div class="flex items-start justify-between gap-3 mb-4">' +
      "<div>" +
      '<p class="text-[11px] font-bold text-emerald-600 tracking-wide">' +
      esc(title.stepLabel) +
      "</p>" +
      '<h2 class="text-xl md:text-2xl font-extrabold text-slate-800 mt-0.5">' +
      esc(title.title) +
      "</h2>" +
      (title.desc ? '<p class="text-[12px] text-slate-500 mt-1 leading-relaxed">' + title.desc + "</p>" : "") +
      "</div>" +
      '<button onclick="CPLAStudyLibrary.closeWizard()" class="text-slate-400 hover:text-slate-700 shrink-0 px-2">✕</button>' +
      "</div>" +
      '<div id="lib-busy" class="hidden mb-3 flex items-center gap-2 p-3 rounded-xl bg-slate-900/95 text-white text-[12px] font-bold"><span class="w-3 h-3 rounded-full border-2 border-white/40 border-l-white animate-spin"></span><span id="lib-busy-text">처리 중...</span></div>' +
      '<div id="lib-error" class="hidden mb-3 p-3 rounded-xl bg-rose-50 border border-rose-100"></div>' +
      '<div class="space-y-4">' +
      bodyHtml +
      "</div>" +
      '<div class="mt-5 pt-4 border-t border-slate-100 flex flex-wrap gap-2 justify-end">' +
      footerHtml +
      "</div>";
    box.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function renderWizard() {
    var w = S.wizard;
    if (!w) return;
    if (w.step === 1) renderStep1();
    else if (w.step === 2) renderStep2();
    else if (w.step === 3) renderStep3();
    else if (w.step === 4) renderStep4();
  }

  function renderStep1() {
    var w = S.wizard;
    var m = w.meta;
    var body =
      '<div class="neo-card p-4 md:p-6">' +
      '<label id="lib-drop" class="block border-2 border-dashed border-slate-200 rounded-2xl p-6 md:p-10 text-center cursor-pointer hover:border-emerald-400 hover:bg-emerald-50/40 transition-colors" ondragover="event.preventDefault();this.classList.add(\'border-emerald-400\')" ondragleave="this.classList.remove(\'border-emerald-400\')" ondrop="CPLAStudyLibrary.onDrop(event)">' +
      '<input type="file" id="lib-file" accept="application/pdf,.pdf" class="hidden" onchange="CPLAStudyLibrary.onFile(this)">' +
      '<i class="ri-file-pdf-2-line text-4xl text-slate-300"></i>' +
      '<p class="font-extrabold text-slate-700 mt-2" id="lib-file-name">' + (w.file ? esc(w.file.name) : "PDF 선택 또는 여기로 끌어다 놓기") + "</p>" +
      '<p class="text-[11px] text-slate-500 mt-1">' + (w.file ? CORE.formatBytes(w.file.size) + " · SHA-256 " + esc(String(w.hash || "").slice(0, 16)) + "…" : "파일은 서버로 올리지 않습니다. 브라우저에서 직접 읽습니다.") + "</p>" +
      "</label>" +
      (w.duplicate
        ? '<div class="mt-3 p-3 rounded-xl bg-amber-50 border border-amber-200 text-[12px] text-amber-900 leading-relaxed">' +
          '<p class="font-bold mb-1"><i class="ri-alert-line"></i> 같은 파일을 이미 등록했습니다.</p>' +
          "<p>「" + esc(w.duplicate.title || w.duplicate.fileName) + "」 (" + esc(w.duplicate.subject || "과목 미지정") + ", " + (w.duplicate.pageCount || 0) + "쪽)</p>" +
          '<div class="flex flex-wrap gap-2 mt-2">' +
          '<button onclick="CPLAStudyLibrary.continueExisting()" class="px-3 py-1.5 rounded-lg bg-amber-600 text-white text-[11px] font-bold">기존 자료 이어서 작업</button>' +
          '<button onclick="CPLAStudyLibrary.ignoreDuplicate()" class="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-800 text-[11px] font-bold">그래도 새로 등록</button>' +
          "</div></div>"
        : "") +
      (w.deletedDuplicate
        ? '<div class="mt-3 p-3 rounded-xl bg-rose-50 border border-rose-200 text-[12px] text-rose-900 leading-relaxed">' +
          '<p class="font-bold mb-1"><i class="ri-alert-line"></i> 삭제한 자료와 같은 PDF입니다.</p>' +
          "<p>「" + esc(w.deletedDuplicate.title || "이름 없는 자료") + "」를 삭제 표시해 두었습니다. 같은 자료가 겹쳐 생기지 않도록 새로 등록하지 않습니다. [삭제한 자료 복원]을 누르면 기존 자료와 문항을 삭제 전 내용 그대로 되살리고 이 PDF를 원본으로 연결합니다(파일 해시 확인). 기존 응시 기록은 그대로 남아 있습니다.</p>" +
          '<div class="flex flex-wrap gap-2 mt-2"><button onclick="CPLAStudyLibrary.restoreFromWizard()" class="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-[11px] font-bold">삭제한 자료 복원</button></div>' +
          "</div>"
        : "") +
      (w.resumeSession
        ? '<div class="mt-3 p-3 rounded-xl bg-blue-50 border border-blue-200 text-[12px] text-blue-900">' +
          '<p class="font-bold mb-1"><i class="ri-restart-line"></i> 중단된 추출이 있습니다 (' + (w.resumeSession.lastPage || 0) + "/" + (w.resumeSession.pageCount || 0) + '쪽)</p>' +
          '<button onclick="CPLAStudyLibrary.resumeExtraction()" class="mt-1 px-3 py-1.5 rounded-lg bg-blue-600 text-white text-[11px] font-bold">이어서 추출</button>' +
          "</div>"
        : "") +
      "</div>" +
      '<div class="neo-card p-4 md:p-6">' +
      '<div class="grid grid-cols-1 md:grid-cols-2 gap-3">' +
      field("과목", '<select id="lib-subject" class="lib-input">' + SUBJECTS.map(function (s) {
        return '<option value="' + esc(s) + '"' + (m.subject === s ? " selected" : "") + ">" + esc(s) + "</option>";
      }).join("") + "</select>") +
      field("자료명 (파일명에서 자동 입력, 수정 가능)", '<input id="lib-title" class="lib-input" value="' + esc(m.title) + '" placeholder="예: 2026 GS2기 인사노무관리론 최중락">') +
      field("GS 기수", '<input id="lib-course" class="lib-input" value="' + esc(m.course) + '" placeholder="예: GS 2기 (주말반)">') +
      field("강사명 (선택)", '<input id="lib-instructor" class="lib-input" value="' + esc(m.instructor) + '" placeholder="예: 최중락">') +
      "</div>" +
      '<p class="text-[11px] text-slate-500 mt-3 leading-relaxed"><i class="ri-information-line"></i> 등록만으로 AI 호출은 시작하지 않습니다. 텍스트 추출은 브라우저에서 하고, AI는 회차를 고른 뒤 경계 판별에만 씁니다.</p>' +
      "</div>";
    var footer =
      '<button onclick="CPLAStudyLibrary.closeWizard()" class="px-4 py-2.5 rounded-xl bg-slate-100 text-slate-600 text-[12px] font-bold hover:bg-slate-200">취소</button>' +
      '<button id="lib-step1-next" onclick="CPLAStudyLibrary.startExtraction()" class="px-5 py-2.5 rounded-xl bg-emerald-500 text-white text-[12px] font-extrabold hover:bg-emerald-600 shadow-sm">텍스트 추출 시작</button>';
    wizardShell(
      { stepLabel: "STEP 1 / 4 · 자료 등록", title: "강의 PDF 등록", desc: "PDF는 이 기기에서만 읽습니다. 과목·자료명·GS 기수를 확인해 주세요." },
      body,
      footer
    );
  }

  function field(label, inputHtml) {
    return '<label class="block"><span class="text-[11px] font-bold text-slate-500 block mb-1">' + esc(label) + "</span>" + inputHtml + "</label>";
  }

  function syncMetaFromForm() {
    var w = S.wizard;
    if (!w) return;
    if (el("lib-subject")) w.meta.subject = el("lib-subject").value;
    if (el("lib-title")) w.meta.title = el("lib-title").value.trim();
    if (el("lib-course")) w.meta.course = el("lib-course").value.trim();
    if (el("lib-instructor")) w.meta.instructor = el("lib-instructor").value.trim();
  }

  async function onFile(input) {
    var f = input.files && input.files[0];
    if (f) await acceptFile(f);
  }

  async function onDrop(ev) {
    ev.preventDefault();
    var drop = el("lib-drop");
    if (drop) drop.classList.remove("border-emerald-400");
    var f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (f) await acceptFile(f);
  }

  async function acceptFile(file) {
    api();
    var w = S.wizard;
    if (!w) return;
    clearError();
    var check = CORE.validatePdfFile(file);
    if (check.warnings.length) showError(check.warnings.join("\n"));
    if (!check.ok) return;
    syncMetaFromForm();
    w.file = file;
    if (!w.meta.title) w.meta.title = String(file.name || "").replace(/\.pdf$/i, "");
    w.hash = "";
    w.duplicate = null;
    w.deletedDuplicate = null;
    w.resumeSession = null;
    renderStep1();
    setBusy("파일 해시(SHA-256) 계산 중...");
    try {
      var buf = await file.arrayBuffer();
      w.hash = await STORE.hashBuffer(buf);
      if (stale(w)) return;
      w.duplicate = CORE.findDuplicateMaterial(studyMaterials(), w.hash, w.materialId);
      // 2E: 같은 PDF의 분리 자료를 삭제 표시해 두었으면 새로 만들지 않는다(복원은 2F, 그전에는 중복 생성을 막고 안내한다).
      w.deletedDuplicate = !w.duplicate && libStore() ? libStore().deletedMaterialByHash(w.hash) : null;
      var session = await STORE.getSession(uid(), "pending:" + w.hash);
      if (stale(w)) return;
      if (session && session.status === "paused") w.resumeSession = session;
    } catch (e) {
      if (!stale(w)) showError(e.message || String(e));
    } finally {
      setBusy(null);
      if (!stale(w)) renderStep1();
    }
  }

  function ignoreDuplicate() {
    S.wizard.duplicate = null;
    renderStep1();
  }

  function continueExisting() {
    var dup = S.wizard && S.wizard.duplicate;
    if (!dup) return;
    var file = S.wizard.file;
    closeWizardSilently();
    var go = function () { openReviewForMaterial(dup.materialId); };
    // 다른 기기에서 등록해 이 기기에 원본이 없으면, 해시가 같은 이 파일을 먼저 연결한다(요구 5.11, 해시는 연결 전에 다시 확인한다).
    if (file && !S.originalIds[dup.materialId]) attachOriginalFile(dup.materialId, file).then(go);
    else go();
  }

  function closeWizardSilently() {
    S.wizard = null;
    setWide(false);
    var box = el("lib-wizard");
    if (box) box.classList.add("hidden");
    ["lib-pane-materials", "lib-pane-convert", "library-tabs"].forEach(function (id) {
      var n = el(id);
      if (n) n.classList.remove("hidden");
    });
    var head = el("library-head-actions");
    if (head) head.classList.remove("hidden");
  }

  // ---------------------------------------------------------------- STEP 2 · 텍스트 추출

  async function startExtraction() {
    api();
    var w = S.wizard;
    if (!w) return;
    syncMetaFromForm();
    if (!w.file) return showError("PDF 파일을 먼저 선택해 주세요.");
    if (w.deletedDuplicate) return showError("삭제한 자료와 같은 PDF라 새로 등록하지 않습니다. 위의 [삭제한 자료 복원]으로 기존 자료를 되살릴 수 있습니다.");
    if (!w.meta.subject) return showError("과목을 선택해 주세요.");
    if (!w.meta.title) return showError("자료명을 입력해 주세요.");
    if (!w.hash) {
      try {
        var b = await w.file.arrayBuffer();
        w.hash = await STORE.hashBuffer(b);
        if (stale(w)) return;
      } catch (e) {
        return showError(e.message || String(e));
      }
      if (!CORE.findDuplicateMaterial(studyMaterials(), w.hash, w.materialId) && libStore() && libStore().deletedMaterialByHash(w.hash)) {
        w.deletedDuplicate = libStore().deletedMaterialByHash(w.hash);
        renderStep1();
        return showError("삭제한 자료와 같은 PDF라 새로 등록하지 않습니다. 위의 [삭제한 자료 복원]으로 기존 자료를 되살릴 수 있습니다.");
      }
    }
    w.materialId = w.materialId || STORE.makeMaterialId(w.hash);
    clearError();
    w.step = 2;
    w.extract = { done: 0, total: 0, elapsedMs: 0, cancelled: false };
    renderStep2();
    await runExtraction(0);
  }

  function renderStep2() {
    var w = S.wizard;
    if (!w) return;
    var rounds = w.rounds || [];
    var ex = w.extract || { done: 0, total: 0 };
    var pct = ex.total ? Math.round((ex.done / ex.total) * 100) : 0;
    var body =
      '<div class="neo-card p-4 md:p-6">' +
      '<div class="flex items-center justify-between gap-3 mb-2">' +
      '<p class="text-[12px] font-bold text-slate-700" id="lib-progress-label">' + (ex.total ? ex.done + " / " + ex.total + "쪽 · " + Math.round(ex.elapsedMs / 1000) + "초" : "PDF 여는 중...") + "</p>" +
      '<p class="text-[11px] text-slate-400">' + (ex.done >= ex.total && ex.total ? "텍스트 추출 완료" : "텍스트만 먼저 읽습니다(도식·표 검사는 회차 선택 후)") + "</p>" +
      "</div>" +
      '<div class="h-2 rounded-full bg-slate-100 overflow-hidden"><div id="lib-progress-bar" class="h-full bg-emerald-500 transition-all" style="width:' + pct + '%"></div></div>' +
      '<div class="flex flex-wrap gap-2 mt-3">' +
      (ex.done < ex.total
        ? '<button onclick="CPLAStudyLibrary.pauseExtraction()" class="px-3 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-600 text-[11px] font-bold">추출 중단</button>'
        : "") +
      (w.timing && w.timing.textMs
        ? '<span class="text-[11px] text-slate-500">텍스트 ' + esc(CORE.formatDuration(w.timing.textMs)) + " · 페이지당 " + Math.round(w.timing.textMs / Math.max(1, w.pages.length)) + "ms · " + CORE.formatBytes(w.timing.bytes || 0) + "</span>"
        : "") +
      "</div>" +
      "</div>" +
      '<div class="neo-card p-4 md:p-6">' +
      '<div class="flex items-center justify-between gap-2 mb-3">' +
      "<div><h3 class=\"font-bold text-slate-800 text-[13px] md:text-sm\">감지된 회차</h3>" +
      '<p class="text-[11px] text-slate-500 mt-0.5">표지 문구 기준 후보입니다. 페이지 범위를 직접 고칠 수 있고, AI 회차 감지로 최답안 삽입 구간까지 반영할 수 있습니다.</p></div>' +
      '<button onclick="CPLAStudyLibrary.runAiRounds()" class="px-3 py-2 rounded-lg bg-indigo-50 border border-indigo-100 text-indigo-700 text-[11px] font-bold hover:bg-indigo-100 shrink-0">AI 회차 감지</button>' +
      "</div>" +
      (rounds.length
        ? '<ul class="space-y-2">' +
          rounds
            .map(function (r, i) {
              return (
                '<li class="p-3 rounded-xl border border-slate-200 bg-white">' +
                '<div class="flex flex-wrap items-center gap-2 justify-between">' +
                '<div class="min-w-0"><p class="text-[12px] font-extrabold text-slate-800">' + esc(CORE.roundLabel(r)) + "</p>" +
                '<p class="text-[11px] text-slate-500">' + esc(r.detectedBy === "ai" ? "AI 감지" + (r.evidenceVerified ? " · 근거 확인" : " · 근거 미확인") : "표지 문구 기준") + "</p></div>" +
                '<div class="flex items-center gap-1 text-[11px] font-bold text-slate-600">' +
                '<input type="number" min="1" max="' + (w.pages.length || 9999) + '" value="' + r.startPage + '" onchange="CPLAStudyLibrary.editRoundRange(' + i + ',\'startPage\',this.value)" class="w-16 p-1.5 rounded-lg border border-slate-200 text-center">' +
                "<span>~</span>" +
                '<input type="number" min="1" max="' + (w.pages.length || 9999) + '" value="' + r.endPage + '" onchange="CPLAStudyLibrary.editRoundRange(' + i + ',\'endPage\',this.value)" class="w-16 p-1.5 rounded-lg border border-slate-200 text-center">' +
                '<span class="text-slate-400">쪽</span></div></div>' +
                (r.warnings && r.warnings.length ? '<p class="text-[11px] text-amber-700 mt-1">' + esc(r.warnings[0]) + "</p>" : "") +
                '<div class="mt-2 flex gap-2">' +
                '<button onclick="CPLAStudyLibrary.openRoundFromWizard(' + i + ')" class="px-3 py-1.5 rounded-lg bg-slate-900 text-white text-[11px] font-bold">이 회차 검토</button>' +
                "</div></li>"
              );
            })
            .join("") +
          "</ul>"
        : '<p class="text-[12px] text-slate-500">회차 표지를 찾지 못했습니다. 아래 [회차 직접 추가]로 페이지 범위를 지정하세요.</p>') +
      '<div class="mt-3 flex flex-wrap gap-2">' +
      '<button onclick="CPLAStudyLibrary.addManualRound()" class="px-3 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700 text-[11px] font-bold hover:bg-slate-50">+ 회차 직접 추가</button>' +
      "</div>" +
      (w.roundWarnings && w.roundWarnings.length
        ? '<div class="mt-3 p-3 rounded-xl bg-amber-50 border border-amber-100 text-[11px] text-amber-900 space-y-1">' + w.roundWarnings.map(function (x) { return "<p>· " + esc(x.message) + "</p>"; }).join("") + "</div>"
        : "") +
      "</div>" +
      (w.aiRounds
        ? '<div class="neo-card p-4 md:p-6">' +
          '<div class="flex items-center justify-between gap-2 mb-2"><h3 class="font-bold text-slate-800 text-[13px]">AI 회차 감지 결과</h3>' +
          '<button onclick="CPLAStudyLibrary.applyAiRounds()" class="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-[11px] font-bold">AI 결과 적용</button></div>' +
          '<ul class="text-[12px] text-slate-700 space-y-1">' +
          (w.aiRounds.rounds || []).map(function (r) {
            return "<li>제" + r.roundNo + "회 · " + r.startPage + "~" + r.endPage + "쪽 · " + esc(r.title || "") + (r.evidenceVerified ? ' <span class="text-emerald-600 text-[10px] font-bold">근거 확인</span>' : "") + "</li>";
          }).join("") +
          "</ul></div>"
        : "");
    var footer =
      '<button onclick="CPLAStudyLibrary.closeWizard()" class="px-4 py-2.5 rounded-xl bg-slate-100 text-slate-600 text-[12px] font-bold hover:bg-slate-200">닫기</button>' +
      '<button onclick="CPLAStudyLibrary.resumeExtraction()" class="px-4 py-2.5 rounded-xl bg-white border border-slate-200 text-slate-700 text-[12px] font-bold hover:bg-slate-50" ' + (w.extract && w.extract.done < w.extract.total ? "" : 'style="display:none"') + ">이어서 추출</button>";
    wizardShell(
      {
        stepLabel: "STEP 2 / 4 · 회차 선택",
        title: w.meta.title || "텍스트 추출",
        desc: ex.total + "쪽 중 " + ex.done + "쪽 처리 · " + esc(w.meta.subject) + (w.meta.course ? " · " + esc(w.meta.course) : ""),
      },
      body,
      footer
    );
  }

  async function runExtraction(startPage) {
    api();
    var w = S.wizard;
    if (!w) return;
    var pdfLib = root.pdfjsLib;
    if (!pdfLib) return showError("PDF 라이브러리를 불러오지 못했습니다. 페이지를 새로고침해 주세요.");
    var t0 = performance.now();
    var pages = w.pages && w.pages.length ? w.pages.slice(0, startPage || 0) : [];
    w.extract = { done: startPage || 0, total: w.extract ? w.extract.total : 0, elapsedMs: 0, cancelled: false };
    try {
      var buffer = w.file ? await w.file.arrayBuffer() : null;
      if (!buffer) {
        var rec = await STORE.getPdf(uid(), w.materialId);
        buffer = rec && rec.blob ? await rec.blob.arrayBuffer() : null;
      }
      if (!buffer) return showError("PDF 원본을 찾지 못했습니다. 파일을 다시 선택해 주세요.");
      if (stale(w)) return;
      if (w.file) await STORE.savePdf(uid(), w.materialId, w.file, { fileName: w.file.name });
      if (stale(w)) return;
      var openStart = performance.now();
      var doc = await pdfLib.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, disableAutoFetch: true }).promise;
      var openMs = performance.now() - openStart;
      var total = doc.numPages;
      var textStart = performance.now();
      var from = startPage || 0;
      var batch = [];
      var bytes = pages.reduce(function (n, p) { return n + (p.byteSize || 0); }, 0);
      for (var i = from + 1; i <= total; i++) {
        if (stale(w)) return;
        if (w.extract.cancelled) break;
        var page = await doc.getPage(i);
        var content = await page.getTextContent();
        var layout = PX.assemblePageText(content.items);
        var row = {
          page: i,
          text: layout.text,
          chars: layout.text.length,
          lines: layout.stats.lines,
          tableLines: layout.stats.tableLines,
          byteSize: CORE.utf8Bytes(layout.text),
        };
        pages.push(row);
        batch.push(row);
        bytes += row.byteSize;
        page.cleanup();
        w.extract.done = i;
        w.extract.total = total;
        w.extract.elapsedMs = performance.now() - textStart;
        if (i % 8 === 0 || i === total) {
          updateProgressUi();
          await nextTick();
        }
        if (batch.length >= 25) {
          if (stale(w)) return;
          await STORE.savePages(uid(), w.materialId, batch);
          batch = [];
        }
        if (w.extract.cancelled) break;
      }
      if (stale(w)) return;
      if (batch.length) await STORE.savePages(uid(), w.materialId, batch);
      if (stale(w)) return;
      var textMs = performance.now() - textStart;
      w.pages = pages.slice().sort(function (a, b) { return a.page - b.page; });
      w.timing = { openMs: openMs, textMs: textMs, totalMs: performance.now() - t0, bytes: bytes };
      if (w.extract.cancelled) {
        await STORE.saveSession(uid(), {
          materialId: "pending:" + w.hash,
          realMaterialId: w.materialId,
          fileName: w.file ? w.file.name : w.meta.title,
          pageCount: total,
          lastPage: pages.length ? pages[pages.length - 1].page : 0,
          status: "paused",
          updatedAt: nowIso(),
        });
        if (stale(w)) return;
        await persistMaterial("paused", w);
        if (stale(w)) return;
        showError("추출을 중단했습니다. 이 화면에서 [이어서 추출]을 누르면 이어서 진행합니다.");
        w.extract.cancelled = false;
        renderStep2();
        return;
      }
      // 회차 후보(로컬 규칙) + 반복 머리말/꼬리말
      var local = PX.detectRounds(w.pages.map(function (p) { return { page: p.page, text: p.text }; }));
      w.repeated = PX.detectRepeatedLines(w.pages.map(function (p) { return { page: p.page, text: p.text }; }));
      var norm = CORE.normalizeRoundList(local.rounds || [], total);
      w.rounds = norm.rounds.map(function (r) {
        return r;
      });
      w.roundWarnings = norm.warnings.slice(0, 6);
      w.extract.total = total;
      w.extract.done = total;
      await STORE.clearSession(uid(), "pending:" + w.hash);
      if (stale(w)) return;
      await persistMaterial("text_ready", w);
      if (stale(w)) return;
      renderStep2();
    } catch (e) {
      if (stale(w)) return;
      showError("PDF 처리 중 오류: " + (e && e.message ? e.message : String(e)));
      renderStep2();
    }
  }

  function updateProgressUi() {
    var w = S.wizard;
    if (!w || !w.extract) return;
    var bar = el("lib-progress-bar");
    var label = el("lib-progress-label");
    var pct = w.extract.total ? Math.round((w.extract.done / w.extract.total) * 100) : 0;
    if (bar) bar.style.width = pct + "%";
    if (label) label.textContent = w.extract.done + " / " + w.extract.total + "쪽 · " + (w.extract.elapsedMs / 1000).toFixed(1) + "초";
  }

  function pauseExtraction() {
    if (S.wizard && S.wizard.extract) S.wizard.extract.cancelled = true;
  }

  async function resumeExtraction() {
    var w = S.wizard;
    if (!w) return;
    if (!w.pages.length && w.resumeSession && w.resumeSession.realMaterialId) {
      w.materialId = w.resumeSession.realMaterialId;
      try {
        w.pages = await STORE.listPages(uid(), w.materialId);
      } catch (e) {
        w.pages = [];
      }
      if (stale(w)) return;
      if (w.file) await STORE.savePdf(uid(), w.materialId, w.file, { fileName: w.file.name });
      if (stale(w)) return;
    }
    var last = w.pages.length ? w.pages[w.pages.length - 1].page : 0;
    w.step = 2;
    w.extract = { done: last, total: (w.resumeSession && w.resumeSession.pageCount) || (w.pages[0] && w.pages[0].pageCount) || 0, elapsedMs: 0, cancelled: false };
    renderStep2();
    await runExtraction(last);
  }

  async function persistMaterial(status, owner) {
    var w = owner || S.wizard;
    if (stale(w)) return; // 계정이 바뀐 뒤의 이전 작업은 새 범위의 앱 DB에 쓰지 않는다.
    var d = db();
    var list = studyMaterials();
    var existing = list.filter(function (m) {
      return m.materialId === w.materialId;
    })[0];
    // 2E: 새 자료(PDF)는 쓰기가 켜져 있으면 분리 저장 대상으로 정한다. 기존 자료는 그대로 기존 구조에 둔다.
    if (!existing && libStore()) libStore().claimMaterial(w.materialId);
    var record = existing || { materialId: w.materialId, createdAt: nowIso() };
    record.fileName = w.file ? w.file.name : record.fileName;
    record.title = w.meta.title || record.title || record.fileName;
    record.fileHash = w.hash || record.fileHash;
    record.fileSize = w.file ? w.file.size : record.fileSize;
    record.pageCount = w.pages.length || record.pageCount;
    record.subject = w.meta.subject;
    record.course = w.meta.course || "";
    record.instructor = w.meta.instructor || "";
    record.year = w.year || record.year || "";
    record.rounds = (w.rounds || []).map(function (r) {
      var prev = (record.rounds || []).filter(function (x) { return x.roundId === r.roundId; })[0] || {};
      return {
        roundId: r.roundId,
        roundNo: r.roundNo,
        title: r.title,
        startPage: r.startPage,
        endPage: r.endPage,
        status: prev.status || r.status || "pending",
        questionCount: prev.questionCount || 0,
      };
    });
    record.extractionStatus = status;
    record.extractionTiming = w.timing || record.extractionTiming;
    record.updatedAt = nowIso();
    if (existing) {
      list[list.indexOf(existing)] = record;
    } else {
      list.push(record);
    }
    d.studyMaterials = list;
    saveDb();
    try {
      await STORE.saveMaterial(uid(), record);
    } catch (e) {}
  }

  async function editRoundRange(index, fieldName, value) {
    var w = S.wizard;
    if (!w || !w.rounds[index]) return;
    w.rounds[index][fieldName] = parseInt(value, 10);
    var norm = CORE.normalizeRoundList(w.rounds, w.pages.length);
    w.rounds = norm.rounds;
    w.roundWarnings = norm.warnings.slice(0, 6);
    await persistMaterial("text_ready", w);
    renderStep2();
  }

  async function addManualRound() {
    var w = S.wizard;
    if (!w) return;
    var last = w.rounds[w.rounds.length - 1];
    var start = last ? last.endPage + 1 : 1;
    var end = Math.min(w.pages.length || start, start + 20);
    w.rounds.push({
      roundId: "r" + (w.rounds.length + 1) + "_m" + Date.now().toString(36),
      roundNo: (last ? last.roundNo : 0) + 1,
      title: "",
      startPage: start,
      endPage: end,
      detectedBy: "manual",
      status: "pending",
      warnings: [],
    });
    await persistMaterial("text_ready", w);
    renderStep2();
  }

  async function runAiRounds() {
    var w = S.wizard;
    if (!w) return;
    clearError();
    setBusy("AI가 페이지 머리글을 보고 회차 경계를 제안하는 중...");
    try {
      var pageIndex = w.pages.map(function (p) {
        var head = String(p.text || "").split("\n").slice(0, 3).join(" ").replace(/\s+/g, " ").trim();
        return { page: p.page, text: head.slice(0, 220) };
      });
      var data = await postConvert({
        mode: "detect_rounds",
        subject: w.meta.subject,
        pageCount: w.pages.length,
        pageIndex: pageIndex,
      });
      S.aiCalls.detectRounds += 1;
      w.aiRounds = { rounds: data.rounds || [], exam: data.exam || {}, warnings: data.warnings || [], usedModel: data.usedModel };
    } catch (e) {
      showError("AI 회차 감지 실패: " + (e.message || e));
    } finally {
      setBusy(null);
      renderStep2();
    }
  }

  async function applyAiRounds() {
    var w = S.wizard;
    if (!w || !w.aiRounds) return;
    var rounds = (w.aiRounds.rounds || []).map(function (r) {
      return {
        roundId: "r" + r.roundNo + "_ai",
        roundNo: r.roundNo,
        title: r.title,
        startPage: r.startPage,
        endPage: r.endPage,
        detectedBy: "ai",
        confidence: r.confidence,
        evidenceVerified: r.evidenceVerified,
        status: "pending",
        warnings: [],
      };
    });
    var norm = CORE.normalizeRoundList(rounds, w.pages.length);
    w.rounds = norm.rounds;
    w.roundWarnings = norm.warnings.slice(0, 6);
    if (w.aiRounds.exam) {
      if (w.aiRounds.exam.instructor && !w.meta.instructor) w.meta.instructor = w.aiRounds.exam.instructor;
      if (w.aiRounds.exam.course && !w.meta.course) w.meta.course = w.aiRounds.exam.course;
      if (w.aiRounds.exam.year) w.year = w.aiRounds.exam.year;
    }
    await persistMaterial("text_ready", w);
    renderStep2();
    toast("AI 회차 감지 결과를 적용했습니다. 페이지 범위를 확인해 주세요.");
  }

  // ---------------------------------------------------------------- STEP 3 · 검토

  async function openRoundFromWizard(index) {
    var w = S.wizard;
    if (!w) return;
    var round = w.rounds[index];
    if (!round) return;
    await persistMaterial("reviewing", w);
    await openReview(w.materialId, round.roundId);
  }

  async function openReviewForMaterial(materialId) {
    api();
    var m = findMaterial(materialId);
    if (!m) return;
    var pending = (m.rounds || []).filter(function (r) {
      return r.status !== "approved";
    });
    if (!pending.length && (m.rounds || []).length) {
      openMaterial(materialId);
      return;
    }
    if (!pending.length) {
      toast("이 자료에는 회차가 없습니다. 회차 범위를 먼저 지정해 주세요.");
      return;
    }
    await openReview(materialId, pending[0].roundId);
  }

  async function openRound(materialId, roundId) {
    await openReview(materialId, roundId);
  }

  async function openReview(materialId, roundId) {
    api();
    clearError();
    var ep = epoch;
    setBusy("회차 자료를 불러오는 중...");
    try {
      var m = findMaterial(materialId);
      if (!m) throw new Error("자료를 찾지 못했습니다.");
      var roundMeta = (m.rounds || []).filter(function (r) { return r.roundId === roundId; })[0];
      if (!roundMeta) throw new Error("회차를 찾지 못했습니다.");
      // 삭제 표시한 회차를 새로 검토·등록하면 같은 회차가 겹쳐 생긴다. 막고, 목록 아래 '삭제한 자료'의 복원(2F-1)으로 안내한다.
      if (libStore() && libStore().isDeletedRound(materialId, roundId)) throw new Error("이 회차는 삭제 표시되어 있습니다. 같은 회차를 다시 만들면 중복되므로 새로 검토·등록하지 않습니다. 학습자료 목록 아래 '삭제한 자료'에서 [복원]을 누르면 삭제 전 내용 그대로 되살립니다. 기존 응시 기록은 그대로 남아 있습니다.");
      var allPages = await STORE.listPages(uid(), materialId);
      if (ep !== epoch) return;
      if (!allPages.length) throw new Error("이 기기에 추출 텍스트가 없습니다. PDF를 다시 첨부해 이어서 진행해 주세요.");
      var roundPages = CORE.pagesInRound(allPages, roundMeta);
      var composed = PX.composeDocument(roundPages);
      var stored = findRound(roundId, materialId);
      var review = {
        epoch: ep,
        materialId: materialId,
        roundId: roundId,
        roundMeta: roundMeta,
        material: m,
        pages: roundPages,
        documentText: composed.documentText,
        spans: composed.spans,
        segments: [],
        drafts: null,
        warnings: [],
        scoreVerify: null,
        aiRubric: null,
        visuals: [],
        visualsStatus: "unchecked",
        activeTab: "question",
        selected: { kind: "question", no: 1 },
        approved: !!(stored && stored.status === "approved"),
        // 2E: 화면을 연 때의 회차 판. 저장할 때 넘겨 다른 기기의 수정을 덮지 않게 한다(분리 회차가 아니면 null).
        libBase: libStore() ? libStore().baseToken(materialId, roundId) : null,
        // 7단계(요구 20.2): 저장된 회차의 완료한 AI 요청 수를 이어 센다. 다시 열 때 0으로 덮지 않는다.
        aiUsage: restoreAiUsage(stored && stored.aiUsage),
        checked: true, // 3단계 검증 상태(verifyState·completeness)를 기록할지. 기존 회차는 아래에서 끈다
        reviewedGaps: {},
      };
      // 저장된 회차의 검증 기록은 구간이 없어도 복원한다. 확인 기록은 원문 지문이 같을 때만 효력이 있다(gapMark).
      // 3단계 이전에 저장한 회차는 검증 상태를 자동으로 만들지 않는다(미검증 유지). 사용자가 검증·결정·삽입·등록할 때부터 기록한다.
      // 저장된 회차는 구간(segments)이 없어도 저장 자료에서 되살린다. 빈 초안으로 열면 다음 저장이 직접 입력한 자료를 빈 값으로 덮는다.
      if (stored) {
        review.checked = !!stored.completeness;
        review.reviewedGaps = Object.assign({}, stored.completeness && stored.completeness.reviewedGaps);
        review.segments = Array.isArray(stored.segments) ? stored.segments : [];
        review.drafts = rebuildDraftsFromStored(stored, composed.documentText);
        review.warnings = stored.warnings || [];
        review.scoreVerify = stored.gradingRubric && stored.gradingRubric.verify ? stored.gradingRubric.verify : null;
        review.visuals = stored.figureNotes || [];
        review.otherAssignments = restoreExclusions(stored.excludedSegments, review.segments, composed.documentText);
        review.commonScope = stored.commonTextScope; // 4단계: 공통 지문 적용 문항 결정(지문값이 같을 때만 효력)
        review.scopeMap = Array.isArray(stored.scopeMap) ? JSON.parse(JSON.stringify(stored.scopeMap)) : undefined; // 5단계: 강사 자료 적용 범위
        if (review.approved) review.recordBase = recordSnapshots(review); // 5단계: 반영할 때 따로 바뀐 필드를 덮지 않기 위한 기준
        // 미등록 회차는 임시저장 초안(문제·모범답안 수정 포함)을 되살린다. 저장 상태가 그때와 같을 때만 쓴다.
        if (!review.approved) {
          var saved = null;
          try { saved = await STORE.getSession(uid(), draftKey(materialId, roundId)); } catch (e) {}
          if (ep !== epoch) return;
          if (saved && saved.drafts && saved.base === draftBase(stored, composed.documentText)) review.drafts = saved.drafts;
        }
      } else {
        var fresh = buildDraftsFromSegments(review, [], {});
        review.drafts = fresh.drafts;
        review.warnings = fresh.warnings;
      }
      S.review = review;
      if (S.wizard && S.wizard.materialId === materialId) {
        S.wizard.step = 3;
        S.wizard.review = review;
      }
      renderStep3();
      if (!review.segments.length && !review.approved) {
        // 자동 AI 호출은 하지 않는다 — 사용자가 버튼을 눌러야 시작한다(§14).
        toast("회차 자료 분리를 시작하려면 [AI로 자료 분리]를 눌러 주세요.");
      }
    } catch (e) {
      if (ep !== epoch) return;
      showError(e.message || String(e));
      if (!S.wizard) closeWizardSilently();
    } finally {
      setBusy(null);
    }
  }

  /** 저장된 회차 레코드로부터 편집 모델을 되살린다 */
  function rebuildDraftsFromStored(stored, documentText) {
    var qs = (db().questions || []).filter(function (q) {
      return q.sourceRoundId === stored.roundId && (!q.sourceMaterialId || !stored.materialId || q.sourceMaterialId === stored.materialId);
    });
    // 복구(§7.3, H1): 과거 버전이 문항 전용 배점표를 저장하지 않았으면, 이 기기에 남은 구간(segments)에서 다시 계산해 복구를 제안한다.
    var recoveredByNo = {};
    if (Array.isArray(stored.segments) && stored.segments.length && CORE.buildQuestionDrafts) {
      (CORE.buildQuestionDrafts(stored.segments, {}).questions || []).forEach(function (rq) {
        if (rq.gradingRubric) recoveredByNo[rq.questionNo] = rq.gradingRubric;
      });
    }
    var questions = qs
      .map(function (q) {
        var recovered = !q.gradingRubric && recoveredByNo[q.sourceQuestionNo];
        return {
          questionNo: q.sourceQuestionNo,
          question: q.question,
          originalQuestion: q.sourceOriginalQuestion || q.question,
          modelAnswer: q.rubric || "",
          originalModelAnswer: q.sourceOriginalModelAnswer || q.rubric || "",
          instructorFeedback: q.instructorFeedback || "",
          gradingRubric: q.gradingRubric || recovered || "",
          recoveredGradingRubric: !!recovered,
          gradingRubricDecision: decisionFromStored(q.scoreTableVerify),
          gradingRubricEdits: Array.isArray(q.gradingRubricEdits) ? q.gradingRubricEdits.slice() : [],
          originalMaxScore: q.originalMaxScore == null ? null : q.originalMaxScore,
          scoreConfirmed: q.originalMaxScoreConfirmed === true,
          questionPages: q.sourcePages || [],
          modelAnswerPages: q.sourceModelAnswerPages || [],
          warnings: recovered ? [{ code: "grading_rubric_recovered", message: "이 문항의 배점표를 이 기기에 남은 검토 구간에서 복구했습니다. 확인 후 저장해 주세요." }] : [],
          edited: !!q.edited,
          structure: q.structure || undefined, // 4단계 구조(물음·공통 지문 범위)
        };
      })
      .sort(function (a, b) {
        return a.questionNo - b.questionNo;
      });
    return {
      questions: questions,
      shared: {
        instructorFeedback: (stored.instructorFeedback && stored.instructorFeedback.text) || "",
        // 원문 사본이 없으면(=최초이거나 승인본=원문) 현재 값이 원문이다(§4.4, originalOf).
        originalInstructorFeedback: CORE.originalOf((stored.instructorFeedback && stored.instructorFeedback.text) || "", stored.instructorFeedback && stored.instructorFeedback.originalText),
        gradingRubric: (stored.gradingRubric && stored.gradingRubric.text) || "",
        originalGradingRubric: CORE.originalOf((stored.gradingRubric && stored.gradingRubric.text) || "", stored.gradingRubric && stored.gradingRubric.originalText),
        gradingRubricDecision: decisionFromStored(stored.gradingRubric),
        gradingRubricEdits: stored.gradingRubric && Array.isArray(stored.gradingRubric.edits) ? stored.gradingRubric.edits.slice() : [],
      },
      studentAnswer: stored.studentAnswer || [],
      warnings: stored.warnings || [],
    };
  }

  function pagesForRange(spans, start, end) {
    var out = [];
    (spans || []).forEach(function (s) {
      if (s.end > start && s.start < end) out.push(s.page);
    });
    return out.filter(function (p, i, a) {
      return a.indexOf(p) === i;
    });
  }

  function buildDraftsFromSegments(review, segments, extra) {
    var drafts = CORE.buildQuestionDrafts(segments, {});
    var spans = review.spans || [];
    function unionPages(type, no) {
      var list = segments.filter(function (s) {
        return s.type === type && (s.questionNo || 0) === (no || 0);
      });
      if (!list.length) return [];
      var from = Math.min.apply(null, list.map(function (s) { return s.start; }));
      var to = Math.max.apply(null, list.map(function (s) { return s.end; }));
      return pagesForRange(spans, from, to);
    }
    drafts.questions.forEach(function (q) {
      q.questionPages = unionPages("question", q.questionNo);
      q.modelAnswerPages = unionPages("model_answer", q.questionNo);
      q.originalQuestion = q.question;
      q.originalModelAnswer = q.modelAnswer;
    });
    drafts.shared.originalInstructorFeedback = drafts.shared.instructorFeedback;
    drafts.shared.originalGradingRubric = drafts.shared.gradingRubric;
    return { drafts: drafts, warnings: drafts.warnings };
  }

  /**
   * 재추출이 회차 공통 자료를 덮지 않게 한다(요구 6.5).
   * 직접 입력·수정했거나 명시적으로 비운 값은 유지하고, 새 추출에 그 자료가 없으면 저장된 값을 비우지 않는다.
   */
  function keepSharedMaterial(prior, next) {
    if (!prior) return;
    [["instructorFeedback", "originalInstructorFeedback"], ["gradingRubric", "originalGradingRubric"]].forEach(function (pair) {
      var key = pair[0], origKey = pair[1];
      var current = String(prior[key] || "");
      var extracted = String(next[key] || "").trim();
      if (current.trim() === String(prior[origKey] || "").trim() && extracted) return; // 손대지 않은 값은 새 추출로 바꾼다
      next[key] = current;
      if (!extracted) next[origKey] = prior[origKey] || "";
      if (key === "gradingRubric") {
        next.gradingRubricDecision = prior.gradingRubricDecision;
        next.gradingRubricEdits = prior.gradingRubricEdits;
      }
    });
  }

  // ---------------------------------------------------------------- AI 자료 분리

  async function runBoundaries() {
    var r = S.review;
    if (!r) return;
    // 등록된 회차의 재추출은 사용자 확인 전에는 등록 자료를 바꾸지 않는다(§6.4).
    if (r.approved && !confirm("이미 등록된 회차입니다. AI로 다시 자료를 분리하면 등록 자료가 바뀔 수 있습니다(직접 수정한 내용은 최대한 유지합니다). 계속할까요?")) return;
    clearError();
    setBusy("AI가 회차 안에서 문제·모범답안·채점평·배점표 경계를 찾는 중...");
    try {
      var roundPages = r.pages.map(function (p) {
        return { page: p.page, text: p.text, kind: p.kind || "" };
      });
      var data = await postConvert({
        mode: "extract_boundaries",
        subject: (r.material && r.material.subject) || "",
        roundLabel: CORE.roundLabel(r.roundMeta),
        startPage: r.roundMeta.startPage,
        endPage: r.roundMeta.endPage,
        pages: roundPages,
        pageKinds: r.pages.map(function (p) { return p.kind || "text"; }),
      });
      if (stale(r)) return;
      S.aiCalls.boundaries += 1;
      r.aiUsage.boundaries += 1;
      // 서버가 계산한 오프셋을 그대로 믿지 않고, 우리 원문에서 경계 인용을 다시 찾아 확인한다.
      var anchorMismatch = 0;
      var segs = (data.segments || []).map(function (s) {
        var local = s.startAnchor ? PX.sliceByAnchors(r.documentText, s.startAnchor, s.endAnchor || "") : { ok: false };
        var start = s.start;
        var end = s.end;
        if (local.ok) {
          if (Math.abs(local.start - s.start) > 2) anchorMismatch += 1;
          start = local.start;
          end = local.end;
        } else {
          anchorMismatch += 1;
        }
        return {
          segId: "s" + start,
          type: s.type,
          questionNo: s.questionNo == null ? null : s.questionNo,
          start: start,
          end: end,
          text: r.documentText.slice(start, end),
          originalText: r.documentText.slice(start, end),
          page: s.page,
          chars: Math.max(0, end - start),
          anchorsVerified: !!local.ok,
          repaired: !!s.repaired,
          confidence: s.confidence,
        };
      });
      // 원문 대조: 서버가 계산한 오프셋이 우리 원문과 같은지 확인
      var mismatched = segs.filter(function (s) {
        return String(s.text || "").replace(/\s/g, "").length < 4;
      });
      // 제외 결정은 구간과 원문이 그대로인 것만 새 구간에 이어 쓴다.
      var assignments = restoreExclusions(excludedMarks(r), segs, r.documentText);
      Object.keys(r.otherAssignments || {}).forEach(function (k) {
        if (r.otherAssignments[k] !== "exclude") assignments[k] = r.otherAssignments[k];
      });
      r.otherAssignments = assignments;
      r.segments = segs;
      r.checked = true;
      r.reviewedGaps = {}; // 구간이 바뀌면 '구간 밖 원문' 위치도 바뀐다
      // 1차 시도에서 놓쳤지만 보정 요청으로 복구된 구간의 경고는 숨기고, 복구 사실만 알린다.
      var repairedTypes = {};
      segs.forEach(function (s) {
        if (s.repaired) repairedTypes[s.type] = true;
      });
      var keptWarnings = (data.warnings || []).filter(function (w) {
        if (w.code === "segment_anchor_failed" && repairedTypes[w.type] && (w.attempt === 0 || w.attempt == null)) return false;
        return true;
      });
      if (Object.keys(repairedTypes).length) {
        keptWarnings.unshift({
          code: "anchor_repaired",
          message: "경계 인용을 원문에서 찾지 못해 한 번 다시 요청했고, " + Object.keys(repairedTypes).length + "종 구간을 복구했습니다(자동 보정이 아니라 같은 원문에서 다시 찾은 결과입니다).",
        });
      }
      r.sourceWarnings = keptWarnings;
      r.coverage = data.coverage || null;
      r.usedModel = data.usedModel;
      var built = buildDraftsFromSegments(r, segs, {});
      keepSharedMaterial(r.drafts && r.drafts.shared, built.drafts.shared);
      // 재추출 병합(§6.4·6.5, Property 11): 이전 초안에서 사용자가 고친 필드는 그대로 유지한다.
      var priorQuestions = (r.drafts && r.drafts.questions) || [];
      built.drafts.questions = CORE.mergeReextraction(priorQuestions, built.drafts.questions);
      r.drafts = built.drafts;
      r.warnings = keptWarnings.concat(built.warnings);
      if (anchorMismatch) r.warnings.push({ code: "anchor_offset_mismatch", message: "경계 인용을 원문에서 다시 찾는 과정에서 위치가 어긋난 구간이 " + anchorMismatch + "개 있습니다. 경계를 확인해 주세요." });
      r.scoreVerify = verifyScoreTable(r);
      if (r.approved) r.unregisteredEdits = true; // 승인된 회차의 새 문항 초안은 저장되지 않는다
      if (mismatched.length) r.warnings.push({ code: "segment_short", message: "구간 " + mismatched.length + "개가 너무 짧습니다. 경계를 확인해 주세요." });
      await persistDrafts(r);
      renderStep3();
      toast("AI 자료 분리 완료 · 구간 " + segs.length + "개" + (data.repairAttempted ? " (경계 보정 1회)" : ""));
    } catch (e) {
      showError("AI 자료 분리 실패: " + (e.message || e));
    } finally {
      setBusy(null);
    }
  }

  /** 배점표 결정론 검증(기본 경로) — AI 호출 없음 */
  /**
   * 배점표와 비교할 문제 배점 합계(5단계 후속 과제). 배점을 아는 문항만 더하면 합계가 실제보다 작아져 맞는 배점표에도 불일치 경고가 난다.
   * 그래서 대상 문항의 배점을 모두 알 때만 합계를 쓰고, 하나라도 모르면 합계 비교를 하지 않는다(missing에 그 수를 남긴다).
   * ownQ: 문항 전용 배점표의 문항(그 문항 배점만 본다). 없으면 회차 공통 배점표(모든 문항).
   */
  function statedTotalOf(r, ownQ) {
    var list = ownQ ? [ownQ.originalMaxScore] : ((r.drafts && r.drafts.questions) || []).map(function (x) { return x.originalMaxScore; });
    var known = list.filter(function (n) { return typeof n === "number" && n > 0; });
    var missing = list.length - known.length;
    var total = !missing && known.length ? known.reduce(function (a, b) { return a + b; }, 0) : 0;
    return { total: total || undefined, missing: missing };
  }

  function verifyText(tableText, stated) {
    if (!RV || !String(tableText || "").trim()) return null;
    var res = RV.verifyRubric(String(tableText), { statedTotal: stated.total });
    res.statedTotal = stated.total || null;
    res.statedMissing = stated.missing; // 배점을 모르는 문항 수(합계 비교를 하지 않은 이유)
    return res;
  }

  function verifyScoreTable(r) {
    var tableText = (r.drafts && r.drafts.shared && r.drafts.shared.gradingRubric) || "";
    if (!tableText.trim()) return null;
    return verifyText(tableText, statedTotalOf(r, null));
  }

  /** 화면에 보이는 배점표(문항 전용이면 그 표, 아니면 회차 공통)의 검증 결과 */
  function verifyForQuestion(r, q, kind) {
    if (kind !== "gradingRubric") return null;
    var own = !!(q && String(q.gradingRubric || "").trim());
    var text = own ? q.gradingRubric : r.drafts.shared.gradingRubric || "";
    if (!String(text || "").trim()) return null;
    return verifyText(text, statedTotalOf(r, own ? q : null));
  }

  function verifyScoresNow() {
    var r = S.review;
    if (!r) return;
    r.scoreVerify = verifyScoreTable(r);
    r.checked = true; // 사용자가 검증을 실행했으므로 이때부터 검증 상태를 기록한다(기존 회차 포함)
    persistDrafts(r);
    renderStep3();
    toast(verifyToast(r));
  }

  /** [배점표 검증] 결과 안내. 검증할 배점표가 없으면 성공으로 알리지 않는다(5단계 후속 과제) */
  function verifyToast(r) {
    var tables = rubricTables(r);
    if (!tables.length) return "검증할 강사 배점표가 없습니다. 배점표가 원본에 있으면 자료 분리 범위를 확인하거나 직접 입력해 주세요.";
    var warn = tables.reduce(function (n, t) {
      var v = t.q ? verifyForQuestion(r, t.q, "gradingRubric") : r.scoreVerify;
      return n + ((v && v.warnings) || []).length;
    }, 0);
    if (warn) return "배점표에서 " + warn + "건의 확인 필요 항목을 찾았습니다.";
    var skipped = tables.some(function (t) {
      var v = t.q ? verifyForQuestion(r, t.q, "gradingRubric") : r.scoreVerify;
      return v && v.statedMissing;
    });
    return skipped ? "배점표 안의 합계는 맞습니다. 원본 배점을 모르는 문항이 있어 문제 배점과의 비교는 하지 않았습니다." : "배점표 합계가 맞습니다.";
  }

  // ---------------------------------------------------------------- 3단계: 배점표 검증 상태·행 단위 삽입·추출 완전성·원본 배점 확인

  /** 검토 중인 배점표 목록. key: "shared"(회차 공통) | "q<번호>"(문항 전용). holder는 결정·삽입 이력을 들고 있는 초안 객체 */
  function rubricTables(r) {
    var out = [];
    if (!r || !r.drafts) return out;
    var sh = r.drafts.shared || {};
    if (String(sh.gradingRubric || "").trim()) out.push({ key: "shared", label: "강사 배점표", text: sh.gradingRubric, holder: sh, q: null });
    (r.drafts.questions || []).forEach(function (q) {
      if (String(q.gradingRubric || "").trim()) out.push({ key: "q" + q.questionNo, label: "제" + q.questionNo + "문 전용 배점표", text: q.gradingRubric, holder: q, q: q });
    });
    return out;
  }

  function tableByKey(r, key) {
    return rubricTables(r).filter(function (t) { return t.key === key; })[0] || null;
  }

  /** 배점표 검증에 쓰는 문제 배점 합계(verifyScoreTable·verifyForQuestion과 같은 규칙, statedTotalOf) */
  function statedOpts(r, q) {
    return { statedTotal: statedTotalOf(r, q || null).total };
  }

  function tableState(r, t) {
    return t && RV && RV.rubricState ? RV.rubricState(t.text, statedOpts(r, t.q), t.holder.gradingRubricDecision || null) : null;
  }

  /** 저장된 상태에서 사용자의 결정(인지 승인·제외)을 되살린다. 결정한 문자열의 해시가 함께 있어야 한다 */
  function decisionFromStored(g) {
    if (!g || !g.verifiedHash || (g.verifyState !== "acknowledged" && g.verifyState !== "excluded")) return null;
    return { choice: g.verifyState === "excluded" ? "exclude" : "acknowledge", hash: g.verifiedHash };
  }

  function completenessOf(r) {
    if (!r || !r.drafts || !CORE.validateCompleteness) return null;
    return CORE.validateCompleteness({
      documentText: r.documentText || "", segments: r.segments || [], questions: r.drafts.questions || [], shared: r.drafts.shared || {},
      otherAssignments: r.otherAssignments || {}, round: r.roundMeta || {}, reviewedGaps: r.reviewedGaps || {},
      commonQuestionNos: validCommonScope(r) || undefined,
    });
  }

  function completenessRecord(r) {
    var s = CORE.completenessSummary ? CORE.completenessSummary(completenessOf(r)) : undefined;
    if (s && r.reviewedGaps && Object.keys(r.reviewedGaps).length) s.reviewedGaps = Object.assign({}, r.reviewedGaps);
    return s;
  }

  function isBlockedQuestion(comp, no) {
    return !!comp && (comp.allBlocked || comp.blockedQuestions.indexOf(no) >= 0);
  }

  function rerenderReview() {
    if (S.wizard && S.wizard.step === 4) renderStep4();
    else renderStep3();
  }

  /** 사용자의 결정: 'acknowledge'(불일치를 인지하고 적용) | 'exclude'(채점 적용 제외) | null(결정 취소). 숫자는 고치지 않는다 */
  async function decideRubric(key, choice) {
    var r = S.review;
    var t = tableByKey(r, key);
    if (!t || !RV) return;
    t.holder.gradingRubricDecision = choice === "acknowledge" || choice === "exclude" ? { choice: choice, hash: RV.textHash(String(t.text).trim()) } : null;
    if (t.q && r.approved) r.unregisteredEdits = true; // 문항 전용 배점표의 결정은 재등록 없이는 반영되지 않는다
    r.checked = true;
    await persistDrafts(r);
    rerenderReview();
  }

  /** 행 단위 배점 삽입(요구 7.5~7.7). 원문 사본(original*)은 그대로 두고 승인본과 삽입 이력만 바꾼다 */
  async function insertRubricLine(key, questionNo, afterLine, line) {
    var r = S.review;
    var t = tableByKey(r, key);
    if (!t || !RV) return { ok: false, reason: "no_table" };
    var res = RV.insertScoreLine(t.text, { questionNo: questionNo, afterLine: afterLine }, line, statedOpts(r, t.q));
    if (!res.ok) {
      showError(res.message);
      return res;
    }
    if (t.q) {
      t.q.gradingRubric = res.text;
      markFieldEdited(t.q, "gradingRubric");
    } else {
      r.drafts.shared.gradingRubric = res.text;
      carryScopeMap(r, "gradingRubric"); // 5단계: 삽입 위치 바깥의 적용 범위는 옮기고, 안쪽이면 확인 필요로 남는다
    }
    t.holder.gradingRubricEdits = (t.holder.gradingRubricEdits || []).concat([res.edit]);
    r.lastInsert = { key: key, questionNo: res.edit.questionNo, before: res.before, after: res.after };
    r.insertForm = { key: key, questionNo: questionNo, afterLine: "", line: "" };
    r.scoreVerify = verifyScoreTable(r);
    r.checked = true;
    await persistDrafts(r);
    renderStep3();
    toast((res.edit.questionNo ? "제" + res.edit.questionNo + "문 블록" : "배점표") + "에 한 줄을 넣고 배점 검증을 다시 실행했습니다.");
    return res;
  }

  function insertRubricLineFromForm(key) {
    var r = S.review;
    var f = (r && r.insertForm) || {};
    var line = el("lib-ins-line") ? el("lib-ins-line").value : f.line;
    return insertRubricLine(key, f.key === key ? f.questionNo : undefined, f.key === key ? f.afterLine : "", line);
  }

  /** 삽입 양식 값을 보관하고, 문항을 바꾸면 위치 목록을 다시 그린다. 그 밖에는 미리보기만 고친다(입력 포커스 유지) */
  function onInsertFormChange(key, field, value) {
    var r = S.review;
    if (!r) return;
    var f = r.insertForm && r.insertForm.key === key ? r.insertForm : (r.insertForm = { key: key, questionNo: defaultInsertNo(r, tableByKey(r, key)), afterLine: "", line: "" });
    f[field] = value;
    if (field === "questionNo") {
      f.afterLine = "";
      return renderReviewPanes();
    }
    var box = el("lib-ins-preview");
    if (box) box.innerHTML = insertPreviewHtml(r, tableByKey(r, key));
  }

  /** '구간 밖 배점 표기'의 한 줄을 삽입 양식에 채운다(자동으로 넣지 않는다) */
  function prefillInsert(key, text) {
    var r = S.review;
    if (!r) return;
    var t = tableByKey(r, key);
    r.insertForm = { key: key, questionNo: defaultInsertNo(r, t), afterLine: "", line: String(text || "").trim() };
    r.activeTab = "gradingRubric";
    renderReviewPanes();
  }

  /** 구간 밖 원문을 사용자가 확인·처리했다고 표시한다(완전성 경고에서 뺀다) */
  async function reviewGap(start) {
    var r = S.review;
    if (!r) return;
    var comp = completenessOf(r);
    var hit = comp && comp.issues.filter(function (x) { return x.range && x.range[0] === start; })[0];
    if (!hit) return;
    markGap(r, hit.range[0], hit.range[1]);
    r.checked = true;
    await persistDrafts(r);
    renderStep3();
  }

  /** 확인한 구간 밖 원문을 그 원문의 지문과 함께 기록한다 */
  function markGap(r, start, end) {
    r.reviewedGaps = r.reviewedGaps || {};
    r.reviewedGaps[start] = CORE.gapMark(r.documentText.slice(start, end));
  }

  function defaultInsertNo(r, t) {
    if (!t || !RV) return "";
    var blocks = RV.scoreBlocks(t.text).blocks;
    if (!blocks.length) return "";
    var want = t.q ? t.q.questionNo : r.selected && r.selected.kind === "question" ? r.selected.no : null;
    var hit = blocks.filter(function (b) { return b.questionNo === want; })[0];
    return String((hit || blocks[0]).questionNo);
  }

  /** 원본 배점 판독(작업 3.8). 사용자가 확인한 값이 있으면 그 값 */
  function scoreCheckOf(q) {
    return CORE.detectOriginalScore ? CORE.detectOriginalScore(q.question || "") : { status: "none", value: null, parts: [], warnings: [] };
  }

  /** 등록할 원본 배점: 확인한 값, 아니면 판독이 확정된 값(확인 전), 아니면 null. 첫 물음 배점을 문항 배점으로 쓰지 않는다(N9) */
  function scoreForPayload(q) {
    if (q.scoreConfirmed && typeof q.originalMaxScore === "number") return q.originalMaxScore;
    var d = scoreCheckOf(q);
    return d.status === "determined" ? d.value : null;
  }

  function confirmScore(i, value) {
    var r = S.review;
    var q = r && r.drafts && (r.drafts.questions || [])[i];
    if (!q) return;
    var raw = value != null ? value : el("lib-score-" + i) ? el("lib-score-" + i).value : "";
    var n = Number(String(raw == null ? "" : raw).trim());
    if (!(isFinite(n) && n > 0 && n <= 1000)) return showError("원본 배점은 0보다 큰 숫자로 입력해 주세요.");
    q.originalMaxScore = n;
    q.scoreConfirmed = true;
    persistDrafts(r);
    rerenderReview();
  }

  function unconfirmScore(i) {
    var r = S.review;
    var q = r && r.drafts && (r.drafts.questions || [])[i];
    if (!q) return;
    q.scoreConfirmed = false;
    persistDrafts(r);
    rerenderReview();
  }

  var STATE_TONE = { ok: "bg-emerald-50 border-emerald-100 text-emerald-800", needs_review: "bg-rose-50 border-rose-100 text-rose-800", acknowledged: "bg-amber-50 border-amber-100 text-amber-800", excluded: "bg-slate-50 border-slate-200 text-slate-700" };

  /** 배점표 하나의 검증 상태와 결정 버튼. '검증 완료'는 경고가 없을 때만 나온다 */
  function rubricStateHtml(r, t) {
    var st = tableState(r, t);
    if (!st) return "";
    var label = r.checked ? RV.verifyStateLabel(st.state) : "미검증(이전 등록) · 검증·결정하면 상태를 기록합니다";
    var btn = function (choice, text, primary) {
      return '<button onclick="CPLAStudyLibrary.decideRubric(\'' + t.key + "'," + (choice ? "'" + choice + "'" : "null") + ')" class="px-2 py-1 rounded-lg text-[10px] font-bold ' + (primary ? "bg-amber-600 text-white" : "bg-white border border-slate-200 text-slate-700") + '">' + text + "</button>";
    };
    return (
      '<div class="p-2.5 rounded-xl border ' + (STATE_TONE[st.state] || STATE_TONE.excluded) + '">' +
      '<p class="text-[11px] font-extrabold">' + esc(t.label) + " · " + esc(label) + (st.warnings ? " · 확인 필요 " + st.warnings + "건" : "") + "</p>" +
      (st.state === "needs_review" ? '<p class="text-[10px] mt-0.5">불일치를 인지하고 적용하거나 채점에서 제외하기 전에는 이 배점표를 채점에 적용하지 않습니다. 숫자는 자동으로 고치지 않습니다.</p>' : "") +
      '<div class="flex flex-wrap gap-1 mt-1">' +
      (st.warnings && st.state !== "acknowledged" ? btn("acknowledge", "불일치 인지 후 적용", true) : "") +
      (st.state !== "excluded" ? btn("exclude", "채점에서 제외") : "") +
      // 지금 효력이 있는 결정만 취소할 수 있다(수정으로 무효가 된 결정에는 버튼을 두지 않는다)
      (st.state === "acknowledged" || st.state === "excluded" ? btn(null, "결정 취소") : "") +
      "</div></div>"
    );
  }

  function totalsTableHtml(before, after) {
    var nos = [];
    (before || []).concat(after || []).forEach(function (x) { if (nos.indexOf(x.questionNo) < 0) nos.push(x.questionNo); });
    if (!nos.length) return '<p class="text-[10px] text-slate-400">문항 블록(제N문 행)을 읽지 못해 문항별 합계를 보여 줄 수 없습니다.</p>';
    var find = function (list, no) { return (list || []).filter(function (x) { return x.questionNo === no; })[0]; };
    var cell = function (x) { return x ? x.score + "점 (세부 " + x.itemsSum + (x.bonus ? " · 가점 " + x.bonus : "") + ")" : "-"; };
    return (
      '<table class="w-full text-[10px] mt-1"><thead><tr class="text-slate-400"><th class="text-left">문항</th>' + (after ? "<th>삽입 전</th><th>삽입 후</th>" : "<th>배점(세부·가점)</th>") + "</tr></thead><tbody>" +
      nos.map(function (no) {
        var b = find(before, no), a = find(after, no);
        var changed = after && JSON.stringify(b || null) !== JSON.stringify(a || null);
        return '<tr class="border-t border-slate-100' + (changed ? " font-bold text-amber-800" : "") + '"><td class="text-left py-0.5">제' + no + "문</td><td class=\"text-center\">" + cell(b) + "</td>" + (after ? '<td class="text-center">' + cell(a) + "</td>" : "") + "</tr>";
      }).join("") +
      "</tbody></table>" +
      '<p class="text-[10px] text-slate-400 mt-0.5">가점은 기본 배점 합계에 더하지 않고 따로 표시합니다.</p>'
    );
  }

  function insertPreviewHtml(r, t) {
    var f = r.insertForm || {};
    if (!t || !String(f.line || "").trim()) return '<p class="text-[10px] text-slate-400">넣을 줄을 입력하면 삽입 전후의 문항별 합계를 미리 보여 줍니다.</p>';
    var res = RV.insertScoreLine(t.text, { questionNo: f.questionNo, afterLine: f.afterLine }, f.line, statedOpts(r, t.q));
    if (!res.ok) return '<p class="text-[10px] text-rose-700 font-bold">' + esc(res.message) + "</p>";
    return totalsTableHtml(res.before, res.after);
  }

  /** 배점 보충 양식(작업 3.3): 문항 블록과 행을 고르고 한 줄을 넣는다. 표 끝 덧붙이기는 하지 않는다 */
  function insertFormHtml(r, t) {
    if (!t || !RV) return "";
    var sb = RV.scoreBlocks(t.text);
    var f = r.insertForm && r.insertForm.key === t.key ? r.insertForm : (r.insertForm = { key: t.key, questionNo: defaultInsertNo(r, t), afterLine: "", line: "" });
    var block = sb.blocks.filter(function (b) { return String(b.questionNo) === String(f.questionNo); })[0];
    var lines = block ? sb.lines.slice(block.startLine, block.endLine + 1) : sb.blocks.length ? [] : sb.lines;
    var qOpts = sb.blocks.length
      ? sb.blocks.map(function (b) { return '<option value="' + b.questionNo + '"' + (String(b.questionNo) === String(f.questionNo) ? " selected" : "") + ">제" + b.questionNo + "문 블록</option>"; }).join("")
      : '<option value="">표 전체(문항 블록 표기 없음)</option>';
    var pOpts = '<option value="">블록 마지막 줄 뒤(기본)</option>' + lines.map(function (ln, k) {
      return '<option value="' + k + '"' + (String(f.afterLine) === String(k) ? " selected" : "") + ">" + (k + 1) + "번째 줄 뒤: " + esc(ln.trim().slice(0, 30) || "(빈 줄)") + "</option>";
    }).join("");
    var k = "'" + t.key + "'";
    return (
      '<div class="mt-3 p-3 rounded-xl bg-white border border-slate-200 space-y-1.5">' +
      '<p class="text-[11px] font-extrabold text-slate-700">누락된 배점 표기 넣기 · ' + esc(t.label) + "</p>" +
      '<p class="text-[10px] text-slate-500">넣을 문항과 행을 고르면 그 위치에 한 줄만 넣습니다. 원본 배점표는 그대로 보관되고 넣은 내용은 수정 이력으로 따로 남습니다.</p>' +
      '<div class="flex flex-wrap gap-1.5">' +
      '<select onchange="CPLAStudyLibrary.onInsertFormChange(' + k + ',\'questionNo\',this.value)" class="px-2 py-1 rounded-lg border border-slate-200 text-[11px]">' + qOpts + "</select>" +
      '<select onchange="CPLAStudyLibrary.onInsertFormChange(' + k + ',\'afterLine\',this.value)" class="px-2 py-1 rounded-lg border border-slate-200 text-[11px] max-w-[16rem]">' + pOpts + "</select>" +
      "</div>" +
      '<input id="lib-ins-line" value="' + esc(f.line || "") + '" oninput="CPLAStudyLibrary.onInsertFormChange(' + k + ',\'line\',this.value)" placeholder="예: - 4가지 기법의 비교 (8점)" class="w-full px-2 py-1.5 rounded-lg border border-slate-200 text-[11px]">' +
      '<div id="lib-ins-preview">' + insertPreviewHtml(r, t) + "</div>" +
      '<button onclick="CPLAStudyLibrary.insertRubricLineFromForm(' + k + ')" class="px-3 py-1.5 rounded-lg bg-amber-600 text-white text-[11px] font-bold">이 위치에 넣기</button>' +
      "</div>"
    );
  }

  var COMP_BADGE = { ok: ["추출 검사 통과", "done"], needs_review: ["추출 확인 필요", "review"], blocked: ["등록 차단 항목 있음", "warn"], unchecked: ["추출 검사 전", "idle"] };

  /** 추출 완전성 검사 결과(검사별로 나눠 표시). 구간 밖 원문은 확인함으로 표시할 수 있다 */
  function completenessHtml(r, comp) {
    if (!comp || comp.status === "ok" || comp.status === "unchecked") return "";
    var rows = comp.issues.filter(function (x) { return x.level !== "info"; }).slice(0, 12).map(function (x) {
      var gapBtn = x.range && (x.code === "uncovered_score" || x.code === "uncovered_question")
        ? ' <button onclick="CPLAStudyLibrary.reviewGap(' + x.range[0] + ')" class="px-1.5 py-0.5 rounded border border-slate-300 bg-white text-[10px] font-bold">확인함</button>'
        : "";
      return '<li class="' + (x.level === "block" ? "text-rose-800 font-bold" : "text-slate-700") + '">· [' + esc(CORE.CHECK_LABELS[x.check] || x.check) + "] " + esc(x.message) + gapBtn + "</li>";
    }).join("");
    return (
      '<div class="p-3 rounded-xl ' + (comp.status === "blocked" ? "bg-rose-50 border border-rose-100" : "bg-amber-50 border border-amber-100") + ' text-[11px] space-y-1">' +
      '<p class="font-extrabold">' + (comp.status === "blocked" ? "등록·응시를 막는 항목이 있습니다" : "추출 결과를 확인해 주세요(검증 완료 아님)") + "</p>" +
      '<ul class="space-y-0.5">' + rows + "</ul>" +
      '<p class="text-[10px] text-slate-500">AI가 원문이나 배점을 고치지 않습니다. 원문과 대조해 경계를 다시 잡거나 직접 고쳐 주세요.</p>' +
      "</div>"
    );
  }

  /** 자료가 비어 있을 때의 표시: 원본에 없음(정상) / 추출 범위를 확인해 주세요 / 미등록 */
  function absentLabel(comp, key, questionNo) {
    var m = comp && comp.materials;
    var st = !m ? "unknown" : key === "modelAnswer" ? (m.modelAnswer || {})[questionNo] || "unknown" : m[key] || "unknown";
    return (CORE.MATERIAL_STATE_LABELS && CORE.MATERIAL_STATE_LABELS[st]) || "미등록";
  }

  /** AI 구조 대조(보조 버튼) — 계산은 하지 않는다 */
  async function runAiRubricCompare() {
    var r = S.review;
    if (!r) return;
    var text = (r.drafts && r.drafts.shared && r.drafts.shared.gradingRubric) || "";
    if (!text.trim()) return showError("강사 배점표 텍스트가 없습니다.");
    setBusy("AI가 배점표 구조를 읽는 중(계산은 하지 않습니다)...");
    try {
      var data = await postConvert({ mode: "extract_rubric_structure", subject: r.material.subject, roundLabel: CORE.roundLabel(r.roundMeta), rubricText: text });
      if (stale(r)) return;
      S.aiCalls.rubric += 1;
      r.aiUsage.rubric += 1;
      r.aiRubric = { structure: data.structure || {}, warnings: data.warnings || [], usedModel: data.usedModel };
      renderStep3();
    } catch (e) {
      showError("AI 배점 구조 추출 실패: " + (e.message || e));
    } finally {
      setBusy(null);
    }
  }

  // ---------------------------------------------------------------- 도식·표 지연 분석

  async function analyzeVisuals() {
    var r = S.review;
    if (!r) return;
    var plan = CORE.planLazyAnalysis(
      r.pages.map(function (p) {
        return { page: p.page, chars: p.chars, visualStatus: p.visualStatus };
      }),
      r.roundMeta
    );
    if (!plan.count) {
      toast("이 회차 페이지는 이미 검사했습니다.");
      return;
    }
    var pdfLib = root.pdfjsLib;
    if (!pdfLib) return showError("PDF 라이브러리를 불러오지 못했습니다.");
    setBusy("선택한 회차 " + plan.count + "쪽만 도식·표 신호를 확인하는 중...");
    var visualStart = performance.now();
    try {
      var rec = await STORE.getPdf(uid(), r.materialId);
      if (!rec || !rec.blob) throw new Error("원본 PDF가 이 기기에 없습니다. 도식 원본 확인은 PDF를 다시 첨부해야 합니다.");
      var buf = await rec.blob.arrayBuffer();
      var doc = await pdfLib.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise;
      var analyzed = [];
      for (var i = 0; i < plan.pages.length; i++) {
        if (stale(r)) return;
        var pageNo = plan.pages[i];
        var page = await doc.getPage(pageNo);
        var ops = await page.getOperatorList().catch(function () { return { fnArray: [] }; });
        var textRec = r.pages.filter(function (p) { return p.page === pageNo; })[0] || {};
        var lines = String(textRec.text || "").split("\n").length;
        var tableLines = String(textRec.text || "").split("\n").filter(function (l) { return l.indexOf("\t") >= 0; }).length;
        var info = PX.classifyPage({
          text: textRec.text || "",
          ops: PX.summarizeOperators(ops.fnArray, pdfLib.OPS),
          layout: { stats: { lines: lines, tableLines: tableLines } },
        });
        await STORE.updatePageMeta(uid(), r.materialId, pageNo, {
          kind: info.kind,
          visualStatus: "checked",
          flags: info.flags,
          review: info.review,
          reviewReason: info.reviewReason,
          tableScore: info.tableScore,
        });
        textRec.kind = info.kind;
        textRec.visualStatus = "checked";
        textRec.flags = info.flags;
        textRec.review = info.review;
        textRec.reviewReason = info.reviewReason;
        analyzed.push({ page: pageNo, kind: info.kind, flags: info.flags, review: info.review, reviewReason: info.reviewReason });
        page.cleanup();
        setBusy("도식·표 확인 " + (i + 1) + "/" + plan.pages.length + "쪽...");
        await nextTick();
      }
      if (stale(r)) return;
      r.visualsStatus = "checked";
      r.visualCandidates = CORE.pickVisualCandidates(analyzed, CORE.LIMITS.maxVisualPagesPerRound);
      r.visuals = r.visuals.filter(function (v) { return v && v.page; });
      r.visualTiming = { pages: analyzed.length, ms: Math.round(performance.now() - visualStart) };
      renderStep3();
      var imgCount = analyzed.filter(function (a) { return a.flags && a.flags.hasImage; }).length;
      toast(
        "이 회차 " + analyzed.length + "쪽 도식·표 확인 " + CORE.formatDuration(r.visualTiming.ms) +
          (imgCount ? " · 이미지 페이지 " + imgCount + "쪽을 찾았습니다. AI 도식 해석을 실행할 수 있습니다." : " · 도식·표 신호가 뚜렷한 페이지가 없습니다.")
      );
    } catch (e) {
      showError("도식·표 확인 실패: " + (e.message || e));
    } finally {
      setBusy(null);
    }
  }

  async function runVisualAi(pageNo) {
    var r = S.review;
    if (!r) return;
    setBusy(pageNo + "쪽 도식·표를 AI가 해석하는 중...");
    try {
      var img = await renderPageDataUrl(r.materialId, pageNo, 1.3, 0.82);
      if (!img) throw new Error("원본 PDF가 이 기기에 없어 페이지 이미지를 만들 수 없습니다.");
      if (stale(r)) return;
      await STORE.saveImage(uid(), r.materialId, pageNo, img);
      var data = await postConvert({ mode: "analyze_visual_page", subject: r.material.subject, page: pageNo, pageKind: (r.pages.filter(function (p) { return p.page === pageNo; })[0] || {}).kind || "text+image", images: [img] });
      if (stale(r)) return;
      S.aiCalls.visual += 1;
      r.aiUsage.visual += 1;
      var existing = r.visuals.filter(function (v) { return v.page === pageNo; })[0];
      var note = {
        page: pageNo,
        hasFigure: !!data.hasFigure,
        hasTable: !!data.hasTable,
        kinds: data.kinds || [],
        description: data.description || "",
        labels: data.labels || [],
        interpretationSource: "ai",
        accepted: existing ? !!existing.accepted : true,
        usedModel: data.usedModel || "",
      };
      r.visuals = r.visuals.filter(function (v) { return v.page !== pageNo; }).concat([note]).sort(function (a, b) { return a.page - b.page; });
      renderStep3();
    } catch (e) {
      showError("AI 도식 해석 실패: " + (e.message || e));
    } finally {
      setBusy(null);
    }
  }

  function toggleVisualAccept(pageNo) {
    var r = S.review;
    if (!r) return;
    r.visuals = r.visuals.map(function (v) {
      if (v.page === pageNo) v.accepted = !v.accepted;
      return v;
    });
    renderStep3();
  }

  // ---------------------------------------------------------------- PDF 페이지 렌더

  var pdfCache = { materialId: null, doc: null };

  async function getPdfDoc(materialId) {
    if (cacheValid(materialId)) return pdfCache.doc;
    var rec = await STORE.getPdf(uid(), materialId);
    if (!rec || !rec.blob) return null;
    var buf = await rec.blob.arrayBuffer();
    var doc = await root.pdfjsLib.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise;
    pdfCache = { materialId: materialId, doc: doc };
    return doc;
  }

  function cacheValid(materialId) {
    return pdfCache.doc && pdfCache.materialId === materialId;
  }

  async function renderPageToCanvas(materialId, pageNo, canvas, maxWidth, zoom) {
    var doc = await getPdfDoc(materialId);
    if (!doc || !canvas) return null;
    var page = await doc.getPage(pageNo);
    var base = page.getViewport({ scale: 1 });
    var fit = maxWidth ? Math.min(2, Math.max(0.5, maxWidth / base.width)) : 1;
    var scale = Math.max(0.4, fit * (zoom || 1));
    var vp = page.getViewport({ scale: scale });
    canvas.width = Math.round(vp.width);
    canvas.height = Math.round(vp.height);
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    page.cleanup();
    return { width: canvas.width, height: canvas.height, pageCount: doc.numPages };
  }

  async function renderPageDataUrl(materialId, pageNo, scale, quality) {
    var doc = await getPdfDoc(materialId);
    if (!doc) return null;
    var page = await doc.getPage(pageNo);
    var vp = page.getViewport({ scale: scale || 1.3 });
    var canvas = document.createElement("canvas");
    canvas.width = Math.round(vp.width);
    canvas.height = Math.round(vp.height);
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    page.cleanup();
    var data = canvas.toDataURL("image/jpeg", quality || 0.82);
    return String(data).split(",")[1] || "";
  }

  async function showViewerPage(pageNo) {
    var r = S.review;
    if (!r) return;
    S.viewer.page = Math.max(1, Math.min(pageNo, r.pages.length ? r.pages[r.pages.length - 1].page : pageNo));
    var canvas = el("lib-viewer-canvas");
    var label = el("lib-viewer-label");
    if (label) label.textContent = "p." + S.viewer.page;
    if (!canvas) return;
    var wrap = el("lib-viewer-wrap");
    var width = wrap ? Math.max(240, wrap.clientWidth - 8) : 520;
    try {
      var info = await renderPageToCanvas(r.materialId, S.viewer.page, canvas, width, S.viewer.zoom);
      if (info && el("lib-viewer-total")) el("lib-viewer-total").textContent = info.pageCount;
    } catch (e) {
      showError("원본 페이지를 그리지 못했습니다: " + (e.message || e) + "\n(원본 PDF가 이 기기에 없으면 다시 첨부해야 합니다.)");
    }
  }

  function viewerStep(delta) {
    showViewerPage((S.viewer.page || 1) + delta);
  }

  function viewerZoom(delta) {
    S.viewer.zoom = Math.max(0.6, Math.min(3, (S.viewer.zoom || 1) + delta));
    showViewerPage(S.viewer.page || 1);
  }

  function jumpToPage(pageNo) {
    if (!S.review) return;
    showViewerPage(pageNo);
  }

  // ---------------------------------------------------------------- STEP 3 렌더

  function draftFor(no) {
    var r = S.review;
    if (!r || !r.drafts) return null;
    return (r.drafts.questions || []).filter(function (q) { return q.questionNo === no; })[0] || null;
  }

  function segmentText(r, kind, no) {
    if (!r.drafts) return "";
    if (kind === "question" || kind === "modelAnswer") {
      var q = draftFor(no);
      return q ? q[kind] || "" : "";
    }
    if (kind === "instructorFeedback") return (draftFor(no) && draftFor(no).instructorFeedback) || r.drafts.shared.instructorFeedback || "";
    if (kind === "gradingRubric") return (draftFor(no) && draftFor(no).gradingRubric) || r.drafts.shared.gradingRubric || "";
    return "";
  }

  function setSegmentText(kind, no, value) {
    var r = S.review;
    if (!r || !r.drafts) return;
    var q = draftFor(no);
    if (kind === "instructorFeedback" || kind === "gradingRubric") {
      var isQuestionSpecific = q && (q[kind] || "").trim();
      if (isQuestionSpecific) {
        q[kind] = value;
        markFieldEdited(q, kind);
      } else {
        r.drafts.shared[kind] = value;
        carryScopeMap(r, kind); // 5단계: 적용 범위를 같은 작업 안에서 다시 찾는다(요구 25.7)
      }
      if (kind === "gradingRubric") {
        r.scoreVerify = null;
        r.checked = true; // 배점표를 고치면 검증을 다시 하고 이전 결정(인지 승인·제외)은 문자열이 달라져 무효가 된다
      }
      return;
    }
    if (q) {
      var prev = q[kind];
      q[kind] = value;
      markFieldEdited(q, kind);
      if (kind === "question") afterQuestionEdit(q, prev);
    }
  }

  /** 문제 초안이 바뀐 뒤: 배점 표기가 바뀌었으면 배점 확인을 풀고(3.8), 구조 범위를 다시 찾는다(작업 4.12) */
  function afterQuestionEdit(q, prev) {
    CORE.dropScoreConfirm(q, prev, "scoreConfirmed");
    if (q.structure) q.structure = CORE.carryStructure(q.structure, q.question);
  }

  /** 수정한 필드를 기록한다(§6.4·6.5 재추출 병합이 필드별로 보존할 수 있게). */
  function markFieldEdited(q, field) {
    if (S.review && S.review.approved) S.review.unregisteredEdits = true;
    q.edited = true;
    q.editedFields = q.editedFields || [];
    if (q.editedFields.indexOf(field) < 0) q.editedFields.push(field);
  }

  function onTextEdit(kind, no, textarea) {
    setSegmentText(kind, no, textarea.value);
    var counter = el("lib-tab-count");
    if (counter) counter.textContent = textarea.value.length + "자";
    refreshLivePanels(kind, no);
    clearTimeout(onTextEdit._t);
    onTextEdit._t = setTimeout(function () {
      if (S.review) persistDrafts(S.review);
    }, 600);
  }

  /**
   * 입력 중인 본문 칸(포커스)은 그대로 두고, 그 텍스트에 기대는 패널만 다시 그린다(5단계 후속 과제: 문제 수정 즉시 구조 패널 갱신).
   * 문항 구조 패널은 고친 문제 기준으로 범위·제안·직접 지정 원문을 다시 보이고, 등록 회차의 반영 안내는 차이를 다시 계산한다.
   */
  function refreshLivePanels(kind, no) {
    var r = S.review;
    if (!r) return;
    var scope = kind === "instructorFeedback" || kind === "gradingRubric" ? el("lib-scope-box") : null;
    if (scope) scope.innerHTML = scopeMapHtml(r, kind);
    if (no == null) return;
    var box = kind === "question" ? el("lib-struct-panel") : null;
    if (box) box.innerHTML = structureHtml(r, no);
    var apply = el("lib-apply-box");
    if (apply) apply.innerHTML = applyEditsHtml(r, no);
  }

  function selectQuestion(no) {
    var r = S.review;
    if (!r) return;
    r.selected = { kind: "question", no: no };
    r.activeTab = "question";
    renderReviewPanes();
  }

  function selectShared(kind) {
    var r = S.review;
    if (!r) return;
    r.selected = { kind: kind, no: null };
    r.activeTab = kind;
    renderReviewPanes();
  }

  function setReviewTab(kind) {
    var r = S.review;
    if (!r) return;
    r.activeTab = kind;
    renderReviewPanes();
  }

  function warningsFor(code) {
    var r = S.review;
    if (!r) return [];
    return (r.warnings || []).filter(function (w) { return !code || w.code === code; });
  }

  function renderStep3() {
    var r = S.review;
    if (!r) return;
    if (!S.wizard) {
      // 목록에서 연 경우에도 같은 화면을 쓴다
      S.wizard = { step: 3, materialId: r.materialId, meta: { subject: r.material.subject, title: r.material.title, course: r.material.course, instructor: r.material.instructor }, pages: [], rounds: [], review: r, timing: r.material.extractionTiming || {} };
    }
    S.wizard.step = 3;
    var round = r.roundMeta;
    var qCount = (r.drafts.questions || []).length;
    var segCount = (r.segments || []).length;
    var comp = completenessOf(r);
    var compBadge = comp ? COMP_BADGE[comp.status] : null;
    var compWarn = comp ? comp.issues.filter(function (x) { return x.level !== "info"; }).length : 0;
    var body =
      '<div class="flex flex-wrap items-center gap-2">' +
      badge((r.material.subject || "") + (r.material.course ? " · " + r.material.course : ""), "info") +
      badge("회차 " + round.startPage + "~" + round.endPage + "쪽", "idle") +
      badge("구간 " + segCount + "개 · 문항 " + qCount + "개", segCount ? "done" : "warn") +
      badge(r.visualsStatus === "checked" ? "도식·표 확인됨" : "도식·표 미검증", r.visualsStatus === "checked" ? "done" : "idle") +
      (compBadge ? badge(compBadge[0] + (compWarn ? " " + compWarn + "건" : ""), compBadge[1]) : "") +
      (r.approved ? badge("등록됨", "done") : "") +
      "</div>" +
      '<div class="flex flex-wrap gap-2">' +
      // 7단계(요구 19.3): 처음 분리할 때만 주요 버튼이고, 다시 실행은 보조 버튼이다(주요 행동은 아래 [다음: 모의고사 등록]).
      '<button onclick="CPLAStudyLibrary.runBoundaries()" class="' + (segCount ? "px-3 py-2 rounded-xl bg-white border border-slate-200 text-slate-700 text-[11px] font-bold hover:bg-slate-50" : "px-3 py-2 rounded-xl bg-indigo-600 text-white text-[11px] font-bold hover:bg-indigo-700") + '">' + (segCount ? "AI로 자료 분리 다시 실행" : "AI로 자료 분리") + "</button>" +
      '<button onclick="CPLAStudyLibrary.analyzeVisuals()" class="px-3 py-2 rounded-xl bg-white border border-slate-200 text-slate-700 text-[11px] font-bold hover:bg-slate-50">도식·표 확인(이 회차만)</button>' +
      '<button onclick="CPLAStudyLibrary.verifyScoresNow()" class="px-3 py-2 rounded-xl bg-white border border-slate-200 text-slate-700 text-[11px] font-bold hover:bg-slate-50">배점표 검증</button>' +
      '<button onclick="CPLAStudyLibrary.runAiRubricCompare()" class="px-3 py-2 rounded-xl bg-white border border-slate-200 text-slate-600 text-[11px] font-bold hover:bg-slate-50">AI 배점 구조 대조(보조)</button>' +
      "</div>" +
      (r.sourceWarnings && r.sourceWarnings.length
        ? '<div class="p-3 rounded-xl bg-amber-50 border border-amber-100 text-[11px] text-amber-900 space-y-1">' + r.sourceWarnings.slice(0, 6).map(function (w) { return "<p>· " + esc(w.message) + "</p>"; }).join("") + "</div>"
        : "") +
      completenessHtml(r, comp) +
      otherSegmentsHtml(r) +
      commonScopeHtml(r) +
      // 7단계(요구 19.8): 모바일에서는 원본 PDF와 추출 자료를 전환해 본다. md 이상에서는 버튼이 숨고 나란히 보인다.
      '<div class="md:hidden flex gap-1 bg-slate-100 rounded-xl p-1" role="group" aria-label="보기 전환">' +
      '<button type="button" id="lib-pane-btn-text" aria-pressed="' + (S.viewer.pane === "pdf" ? "false" : "true") + '" onclick="CPLAStudyLibrary.setPane(\'text\')" class="lib-pane-btn">추출 자료</button>' +
      '<button type="button" id="lib-pane-btn-pdf" aria-pressed="' + (S.viewer.pane === "pdf" ? "true" : "false") + '" onclick="CPLAStudyLibrary.setPane(\'pdf\')" class="lib-pane-btn">원본 PDF</button>' +
      "</div>" +
      '<div id="lib-review-grid" data-pane="' + (S.viewer.pane === "pdf" ? "pdf" : "text") + '" class="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">' +
      '<div class="rank-1">' + leftPaneHtml() + viewerHtml() + "</div>" +
      '<div id="lib-review-right" class="min-w-0">' + rightPaneHtml() + "</div>" +
      "</div>" +
      errorBannerHtml() +
      // 요구 20.1·20.3: 이 화면이 보낸 요청 중 응답을 받은 횟수다. 모델 호출 수는 응답에 없어 추정하거나 0으로 표시하지 않는다.
      '<div id="lib-ai-usage" class="text-[10px] text-slate-400">완료한 AI 요청(이 회차 누적) — 자료 분리 ' + r.aiUsage.boundaries + " · 도식 해석 " + r.aiUsage.visual + " · 배점 구조 " + r.aiUsage.rubric +
      (S.aiCalls.detectRounds ? " · 회차 감지 " + S.aiCalls.detectRounds + "(이번 등록 화면)" : "") +
      ". 모델 호출 횟수는 응답에서 확인할 수 없어 표시하지 않습니다.</div>";
    var footer =
      '<button onclick="CPLAStudyLibrary.closeWizard()" class="px-4 py-2.5 rounded-xl bg-slate-100 text-slate-600 text-[12px] font-bold hover:bg-slate-200">닫기</button>' +
      (r.approved
        ? '<button onclick="CPLAStudyLibrary.goExam()" class="px-5 py-2.5 rounded-xl bg-slate-900 text-white text-[12px] font-extrabold">모의고사로 이동</button>'
        : '<button onclick="CPLAStudyLibrary.goStep4()" class="px-5 py-2.5 rounded-xl bg-emerald-500 text-white text-[12px] font-extrabold hover:bg-emerald-600 shadow-sm" ' + (qCount ? "" : "disabled style=\"opacity:.5;pointer-events:none\"") + ">다음: 모의고사 등록</button>");
    wizardShell(
      {
        stepLabel: "STEP 3 / 4 · 추출 결과 검토",
        wide: true,
        title: (r.material.title || "회차 검토") + " · " + CORE.roundLabel(round),
        desc: "왼쪽은 원문 페이지, 오른쪽은 추출 자료입니다. 원문과 다르면 텍스트를 직접 고치세요. 고친 내용은 승인본으로 저장되고 원문은 그대로 남습니다.",
      },
      body,
      footer
    );
    // 원본 뷰어 첫 페이지 = 선택한 문항의 출처 페이지 (원본이 이 기기에 있을 때만 그린다)
    var first = (r.drafts.questions[0] && r.drafts.questions[0].questionPages && r.drafts.questions[0].questionPages[0]) || round.startPage;
    if (S.originalIds[r.materialId]) showViewerPage(first);
  }

  function errorBannerHtml() {
    return "";
  }

  function leftPaneHtml() {
    var r = S.review;
    var qs = (r.drafts && r.drafts.questions) || [];
    var qList = qs
      .map(function (q) {
        var sel = r.selected.kind === "question" && r.selected.no === q.questionNo;
        var warn = (q.warnings || []).length;
        return (
          '<button onclick="CPLAStudyLibrary.selectQuestion(' + q.questionNo + ')" class="w-full text-left p-2.5 rounded-xl border ' +
          (sel ? "border-emerald-300 bg-emerald-50" : "border-slate-200 bg-white hover:border-slate-300") + '">' +
          '<div class="flex items-center justify-between gap-2">' +
          '<span class="text-[12px] font-extrabold text-slate-800">제' + q.questionNo + "문</span>" +
          '<span class="text-[10px] text-slate-400">' + (q.question || "").replace(/\s/g, "").length + "자" + scoreTag(q) + "</span>" +
          "</div>" +
          '<p class="text-[10px] text-slate-500 mt-0.5 truncate">' + esc((q.question || "").slice(0, 80)) + "</p>" +
          (warn ? '<p class="text-[10px] text-amber-700 mt-0.5">확인 필요 ' + warn + "건</p>" : "") +
          "</button>"
        );
      })
      .join("");
    return (
      '<div class="neo-card p-3 md:p-4 mb-3">' +
      '<div class="flex items-center justify-between mb-2"><h3 class="text-[12px] font-extrabold text-slate-800">문항 목록</h3><span class="text-[10px] text-slate-400">' + qs.length + "문항</span></div>" +
      '<div class="space-y-1.5 max-h-56 overflow-y-auto pr-1">' + (qList || '<p class="text-[11px] text-slate-500">아직 문항이 없습니다. [AI로 자료 분리]를 실행하세요.</p>') + "</div>" +
      "</div>"
    );
  }

  /** 문항 목록의 배점 표시: 확인한 값 / 자동 판독(확인 전) / 확인 필요 */
  function scoreTag(q) {
    if (q.scoreConfirmed && typeof q.originalMaxScore === "number") return " · " + q.originalMaxScore + "점(확인함)";
    var d = scoreCheckOf(q);
    if (d.status === "determined") return " · " + d.value + "점(확인 전)";
    return d.status === "needs_review" ? " · 배점 확인 필요" : "";
  }

  function viewerHtml() {
    var r = S.review;
    var scale = S.viewer.zoom || 1;
    return (
      '<div class="neo-card p-3 md:p-4 lib-viewer-card">' +
      '<div class="flex items-center justify-between gap-2 mb-2">' +
      '<h3 class="text-[12px] font-extrabold text-slate-800">PDF 원본 페이지</h3>' +
      '<div class="flex items-center gap-1">' +
      '<button onclick="CPLAStudyLibrary.viewerStep(-1)" class="px-2 py-1 rounded-lg border border-slate-200 text-[11px] font-bold bg-white">◀</button>' +
      '<span class="text-[11px] font-bold text-slate-600"><span id="lib-viewer-label">p.' + (S.viewer.page || 1) + '</span> / <span id="lib-viewer-total">' + ((r.pages[r.pages.length - 1] || {}).page || 1) + "</span></span>" +
      '<button onclick="CPLAStudyLibrary.viewerStep(1)" class="px-2 py-1 rounded-lg border border-slate-200 text-[11px] font-bold bg-white">▶</button>' +
      '<button onclick="CPLAStudyLibrary.viewerZoom(-0.2)" class="px-2 py-1 rounded-lg border border-slate-200 text-[11px] font-bold bg-white">－</button>' +
      '<span class="text-[10px] text-slate-400">' + Math.round(scale * 100) + '%</span>' +
      '<button onclick="CPLAStudyLibrary.viewerZoom(0.2)" class="px-2 py-1 rounded-lg border border-slate-200 text-[11px] font-bold bg-white">＋</button>' +
      "</div></div>" +
      '<div id="lib-viewer-wrap" class="overflow-auto max-h-[520px] rounded-xl bg-slate-100 border border-slate-200"><canvas id="lib-viewer-canvas" class="block mx-auto"></canvas></div>' +
      '<p class="text-[10px] text-slate-400 mt-1">원본은 이 기기에만 있습니다. 다른 기기에서는 PDF를 다시 첨부해야 보입니다.</p>' +
      "</div>"
    );
  }

  function rightPaneHtml() {
    var r = S.review;
    if (!r.drafts) return '<div class="neo-card p-4 text-[12px] text-slate-500">자료 분리를 먼저 실행해 주세요.</div>';
    var sel = r.selected;
    var q = sel.kind === "question" ? draftFor(sel.no) : null;
    var comp = completenessOf(r);
    var tabs = SEG_TABS.map(function (t) {
      var active = r.activeTab === t.key;
      var own = sel.kind === "question" && q ? q[t.key] || "" : "";
      var shared = t.key === "instructorFeedback" ? r.drafts.shared.instructorFeedback : t.key === "gradingRubric" ? r.drafts.shared.gradingRubric : "";
      var has = !!(String(own || "").trim() || String(shared || "").trim());
      var absent = t.key === "question" ? "미등록" : absentLabel(comp, t.key, q ? q.questionNo : null);
      return (
        '<button onclick="CPLAStudyLibrary.setReviewTab(\'' + t.key + '\')" class="px-2.5 py-1.5 rounded-lg text-[11px] font-bold ' +
        (active ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200") + '">' +
        esc(t.label) + (has ? "" : ' <span class="text-[9px] opacity-70">' + esc(absent) + "</span>") + "</button>"
      );
    }).join("");

    var kind = r.activeTab;
    var text = "";
    var sourcePages = [];
    var warnHtml = "";
    if (sel.kind !== "question" && (kind === "question" || kind === "modelAnswer")) kind = "instructorFeedback";
    if (kind === "question" || kind === "modelAnswer") {
      text = q ? q[kind] || "" : "";
      sourcePages = (q && (kind === "question" ? q.questionPages : q.modelAnswerPages)) || [];
    } else if (kind === "instructorFeedback") {
      text = (q && q.instructorFeedback) || r.drafts.shared.instructorFeedback || "";
      var fseg = r.segments.filter(function (s) { return s.type === "instructor_feedback" && !s.questionNo; })[0];
      sourcePages = fseg ? pagesForRange(r.spans, fseg.start, fseg.end) : [];
      if (q && q.instructorFeedback) warnHtml = '<span class="text-[10px] font-bold text-amber-700">이 문항 전용 채점평</span>';
    } else if (kind === "gradingRubric") {
      text = (q && q.gradingRubric) || r.drafts.shared.gradingRubric || "";
      var tseg = r.segments.filter(function (s) { return s.type === "score_table" && !s.questionNo; })[0];
      sourcePages = tseg ? pagesForRange(r.spans, tseg.start, tseg.end) : [];
      if (q && q.gradingRubric) warnHtml = '<span class="text-[10px] font-bold text-amber-700">이 문항 전용 배점표</span>';
    }

    var tableVerify = kind === "gradingRubric" ? verifyForQuestion(r, q, kind) : null;
    var scoreWarn = (tableVerify && tableVerify.warnings) || [];
    // 화면에 보이는 배점표(문항 전용이 있으면 그것, 없으면 회차 공통)
    var shownTable = kind === "gradingRubric" ? (q && String(q.gradingRubric || "").trim() ? tableByKey(r, "q" + q.questionNo) : tableByKey(r, "shared")) : null;
    var shownState = shownTable ? tableState(r, shownTable) : null;
    var last = r.lastInsert && shownTable && r.lastInsert.key === shownTable.key ? r.lastInsert : null;
    var scoreHtml =
      kind === "gradingRubric" && tableVerify
        ? '<div class="mt-3 p-3 rounded-xl ' + (scoreWarn.length ? "bg-rose-50 border border-rose-100" : "bg-emerald-50 border border-emerald-100") + '">' +
          '<p class="text-[11px] font-extrabold ' + (scoreWarn.length ? "text-rose-800" : "text-emerald-800") + '">배점표 검증' +
          (scoreWarn.length ? " · 확인 필요 " + scoreWarn.length + "건" : " · 합계 일치") + "</p>" +
          (tableVerify.statedTotal ? '<p class="text-[10px] text-slate-500 mt-0.5">문제에 적힌 배점 합계 ' + tableVerify.statedTotal + "점</p>" : "") +
          (tableVerify.statedMissing ? '<p class="text-[10px] text-amber-800 mt-0.5">원본 배점을 모르는 문항 ' + tableVerify.statedMissing + "개가 있어 문제 배점과의 합계 비교는 하지 않았습니다(일부 배점만 더해 잘못 경고하지 않도록).</p>" : "") +
          (tableVerify.totals && tableVerify.totals.bonusTotal ? '<p class="text-[10px] text-slate-500 mt-0.5">기본 배점 합계 ' + tableVerify.totals.rowScoreSum + "점 · 가점(별도) " + tableVerify.totals.bonusTotal + "점</p>" : "") +
          (scoreWarn.length ? '<ul class="text-[11px] text-slate-700 mt-1 space-y-1">' + scoreWarn.slice(0, 8).map(function (w) { return "<li>· " + esc(w.message || w) + "</li>"; }).join("") + "</ul>" : "") +
          '<p class="text-[10px] text-slate-400 mt-1">숫자는 자동 보정하지 않습니다. 강사 원문을 확인해 주세요.</p>' +
          '<div class="mt-2 overflow-x-auto">' + (last ? '<p class="text-[10px] font-bold text-amber-800">직전 삽입 전후 문항별 합계</p>' + totalsTableHtml(last.before, last.after) : totalsTableHtml(RV.questionTotals(tableVerify))) + "</div>" +
          "</div>"
        : "";
    var stateHtml = shownState ? '<div class="mt-2">' + rubricStateHtml(r, shownTable) + "</div>" : "";

    // 구간 밖에 남은 배점 표기(완전성 검사). 표 끝에 덧붙이지 않고, 한 줄씩 골라 삽입 양식에 채운다.
    var gapIssues = kind === "gradingRubric" && comp ? comp.issues.filter(function (x) { return x.code === "uncovered_score" && x.range; }) : [];
    var tailHtml = gapIssues.length
      ? '<div class="mt-3 p-3 rounded-xl bg-amber-50 border border-amber-100">' +
        '<p class="text-[11px] font-extrabold text-amber-800">구간 밖에 배점 표기가 남아 있습니다(경계 확인)</p>' +
        gapIssues.slice(0, 3).map(function (x) {
          var gapText = r.documentText.slice(x.range[0], x.range[1]);
          var scoreLines = gapText.split("\n").map(function (s) { return s.trim(); }).filter(function (s) { return /\d+(?:\.\d+)?\s*점/.test(s); }).slice(0, 5);
          return '<p class="text-[10px] text-slate-500 mt-1 max-h-24 overflow-y-auto bg-white p-2 rounded border border-amber-100 whitespace-pre-wrap">' + esc(gapText.slice(0, 800)) + "</p>" +
            '<div class="flex flex-wrap gap-1 mt-1">' +
            (shownTable ? scoreLines.map(function (s) {
              return '<button onclick="CPLAStudyLibrary.prefillInsert(\'' + shownTable.key + "'," + esc(JSON.stringify(s)) + ')" class="px-2 py-1 rounded bg-amber-600 text-white text-[10px] font-bold">이 줄을 넣을 위치 고르기: ' + esc(s.slice(0, 24)) + "</button>";
            }).join("") : "") +
            '<button onclick="CPLAStudyLibrary.appendGapTo(' + x.range[0] + "," + x.range[1] + ',\'instructorFeedback\')" class="px-2 py-1 rounded bg-white border border-amber-300 text-amber-800 text-[10px] font-bold">채점평에 추가</button>' +
            '<button onclick="CPLAStudyLibrary.reviewGap(' + x.range[0] + ')" class="px-2 py-1 rounded bg-white border border-slate-300 text-slate-700 text-[10px] font-bold">처리했음(확인함)</button>' +
            "</div>";
        }).join("") +
        "</div>"
      : "";
    var insertHtml = shownTable ? insertFormHtml(r, shownTable) : "";

    var visualHtml =
      kind === "modelAnswer" || kind === "gradingRubric"
        ? '<div class="mt-3">' +
          '<div class="flex items-center justify-between"><p class="text-[11px] font-extrabold text-slate-700">도식·표 원본 확인</p><span class="text-[10px] text-slate-400">' + (r.visualsStatus === "checked" ? "검사 완료" : "검사 전") + "</span></div>" +
          ((r.visuals || []).length
            ? '<div class="mt-1 space-y-2">' + r.visuals.map(function (v) {
                return '<div class="p-2.5 rounded-xl border border-slate-200 bg-white">' +
                  '<div class="flex items-center justify-between gap-2"><span class="text-[11px] font-bold text-slate-700">p.' + v.page + "</span>" +
                  '<div class="flex items-center gap-1">' + badge("AI 해석", "info") +
                  '<label class="text-[10px] font-bold text-slate-500 flex items-center gap-1"><input type="checkbox" ' + (v.accepted ? "checked" : "") + ' onchange="CPLAStudyLibrary.toggleVisualAccept(' + v.page + ')"> 채택</label>' +
                  '<button onclick="CPLAStudyLibrary.jumpToPage(' + v.page + ')" class="px-2 py-0.5 rounded border border-slate-200 text-[10px] font-bold">원본</button></div></div>' +
                  '<p class="text-[11px] text-slate-600 mt-1 leading-relaxed">' + esc(v.description || "") + "</p>" +
                  ((v.labels || []).length ? '<p class="text-[10px] text-slate-400 mt-1">라벨: ' + esc(v.labels.join(", ")) + "</p>" : "") +
                  "</div>";
              }).join("") + "</div>"
            : '<p class="text-[11px] text-slate-500 mt-1">[도식·표 확인]을 누르면 이 회차 페이지에서만 도식·표 신호를 봅니다. AI 해석은 강사 원문과 구분해 표시합니다.</p>') +
          ((r.visualCandidates || []).length && r.visualsStatus === "checked"
            ? '<div class="mt-2 flex flex-wrap gap-1">' + r.visualCandidates.map(function (c) {
                var done = (r.visuals || []).some(function (v) { return v.page === c.page; });
                return '<button onclick="CPLAStudyLibrary.runVisualAi(' + c.page + ')" class="px-2 py-1 rounded-lg border text-[10px] font-bold ' + (done ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-indigo-200 bg-indigo-50 text-indigo-700") + '">p.' + c.page + (done ? " 다시 해석" : " AI 도식 해석") + "</button>";
              }).join("") + "</div>"
            : "") +
          "</div>"
        : "";

    var aiRubricHtml =
      kind === "gradingRubric" && r.aiRubric
        ? '<div class="mt-3 p-3 rounded-xl bg-slate-50 border border-slate-200"><p class="text-[11px] font-extrabold text-slate-700">AI 배점 구조(보조 · 계산하지 않음)</p>' +
          '<p class="text-[10px] text-slate-500 mt-1">결정론 검증과 다르면 결정론 값을 기준으로 원문을 확인하세요.</p>' +
          '<pre class="text-[10px] text-slate-600 mt-1 max-h-32 overflow-auto whitespace-pre-wrap">' + esc(JSON.stringify(r.aiRubric.structure || {}, null, 1).slice(0, 1600)) + "</pre></div>"
        : "";

    return (
      '<div class="neo-card p-3 md:p-4">' +
      '<div class="flex items-center justify-between gap-2 mb-2">' +
      '<div class="min-w-0"><h3 class="text-[12px] font-extrabold text-slate-800">' + (sel.kind === "question" ? "제" + sel.no + "문 자료" : sel.kind === "gradingRubric" ? "강사 배점표" : "강사 채점평") + "</h3>" +
      '<p class="text-[10px] text-slate-400">' + (sourcePages.length ? "출처 p." + sourcePages.join(", ") : "출처 페이지 미확인") + warnHtml + "</p></div>" +
      '<div class="flex gap-1"><button onclick="CPLAStudyLibrary.selectShared(\'instructorFeedback\')" class="px-2 py-1 rounded-lg border border-slate-200 text-[10px] font-bold bg-white">채점평</button><button onclick="CPLAStudyLibrary.selectShared(\'gradingRubric\')" class="px-2 py-1 rounded-lg border border-slate-200 text-[10px] font-bold bg-white">배점표</button></div>' +
      "</div>" +
      '<div class="flex flex-wrap gap-1 mb-2">' + tabs + "</div>" +
      '<textarea id="lib-tab-text" oninput="CPLAStudyLibrary.onTextEdit(\'' + kind + '\',' + (sel.kind === "question" ? sel.no : "null") + ',this)" class="w-full h-56 md:h-72 p-3 rounded-xl border border-slate-200 bg-white text-[12px] leading-relaxed outline-none focus:ring-1 focus:ring-emerald-400 resize-y" placeholder="이 자료가 비어 있습니다. 직접 입력할 수 있습니다.">' + esc(text) + "</textarea>" +
      '<div class="flex items-center justify-between mt-1"><span class="text-[10px] text-slate-400">원문 ' + (text || "").length + '자 · 고친 내용은 승인본으로 저장, 원문은 보존</span><span id="lib-tab-count" class="text-[10px] text-slate-400">' + (text || "").length + "자</span></div>" +
      (q && r.approved ? '<div id="lib-apply-box">' + applyEditsHtml(r, q.questionNo) + "</div>" : "") +
      (kind === "question" && q ? '<div id="lib-struct-panel">' + structureHtml(r, q.questionNo) + "</div>" : "") +
      (kind === "instructorFeedback" || kind === "gradingRubric" ? '<div id="lib-scope-box">' + scopeMapHtml(r, kind) + "</div>" : "") +
      scoreHtml +
      stateHtml +
      tailHtml +
      insertHtml +
      visualHtml +
      aiRubricHtml +
      "</div>"
    );
  }

  function renderReviewPanes() {
    var right = el("lib-review-right");
    if (right) right.innerHTML = rightPaneHtml();
    var left = document.querySelector("#lib-wizard .rank-1");
    if (left) left.innerHTML = leftPaneHtml() + viewerHtml();
    showViewerPage(S.viewer.page || 1);
  }

  /** 구간 밖 원문을 채점평 끝에 붙인다. 배점표는 표 끝에 덧붙이지 않고 insertRubricLine(문항·행 지정)으로만 넣는다(작업 3.3) */
  async function appendGapTo(start, end, target) {
    var r = S.review;
    if (!r || !r.drafts || target !== "instructorFeedback") return;
    var gap = r.documentText.slice(start, end).trim();
    if (!gap) return;
    r.drafts.shared.instructorFeedback = (r.drafts.shared.instructorFeedback + "\n" + gap).trim();
    markGap(r, start, end);
    r.checked = true;
    await persistDrafts(r);
    renderStep3();
  }

  // ---------------------------------------------------------------- 미배정(other) 구간 지정 (§8.6·8.7, H7)

  /** 어느 자료 유형에도 배정되지 않은 원문 구간 목록 */
  function otherSegmentsOf(r) {
    return (r && r.segments || []).filter(function (s) { return s && s.type === "other"; });
  }

  /** 제외로 지정하지 않은 other 구간의 텍스트(기본값 = 공통 지문으로 유지, §8.6) */
  function keptOtherText(r) {
    var assign = (r && r.otherAssignments) || {};
    return otherSegmentsOf(r)
      .filter(function (s) { var a = assign[s.start]; return a !== "exclude" && !/^question:/.test(a || ""); })
      .map(function (s) { return r.documentText.slice(s.start, s.end).trim(); })
      .filter(Boolean)
      .join("\n\n");
  }

  /** 회차 원문 중 등록 대상에서 빠지는 텍스트 비율(수험생 답안 구간 + 사용자가 제외로 지정한 구간), §8.7 */
  function unregisteredRatio(r) {
    var total = (r && r.documentText && r.documentText.length) || 0;
    if (!total) return 0;
    var assign = (r.otherAssignments) || {};
    var dropped = 0;
    (r.segments || []).forEach(function (s) {
      if (!s) return;
      if (s.type === "student_answer") dropped += Math.max(0, s.end - s.start);
      else if (s.type === "other" && assign[s.start] === "exclude") dropped += Math.max(0, s.end - s.start);
    });
    return dropped / total;
  }

  /** 저장할 제외 결정: { 구간 시작 위치: 그 원문의 지문 }. 없으면 undefined */
  function excludedMarks(r) {
    var out = {};
    var count = 0;
    otherSegmentsOf(r).forEach(function (s) {
      if ((r.otherAssignments || {})[s.start] !== "exclude") return;
      out[s.start] = CORE.gapMark(r.documentText.slice(s.start, s.end));
      count += 1;
    });
    return count ? out : undefined;
  }

  /** 저장한 제외 결정 가운데 구간과 원문이 그대로인 것만 되살린다 */
  function restoreExclusions(saved, segments, documentText) {
    var out = {};
    (segments || []).forEach(function (s) {
      if (s && s.type === "other" && saved && saved[s.start] === CORE.gapMark(documentText.slice(s.start, s.end))) out[s.start] = "exclude";
    });
    return out;
  }

  /** 임시저장 초안이 어느 저장 상태에서 만들어졌는지의 지문. 저장 자료·등록 문항·원문이 달라지면 값이 달라진다 */
  function draftBase(stored, documentText) {
    var now = rebuildDraftsFromStored(stored, documentText);
    var stable = (root.CPLAAccountGuard && root.CPLAAccountGuard.stableStringify) || JSON.stringify;
    return CORE.gapMark(stable([documentText, stored.segments || [], now.questions, now.shared]));
  }

  /** 화면을 벗어나면 사라지는 초안이 있을 때의 경고 문구. 없으면 "" */
  function leaveWarning(r) {
    if (!r) return "";
    if (r.draftSaveFailed) return "이 기기에 임시저장하지 못했습니다. 닫으면 등록하지 않은 초안이 사라질 수 있습니다. 닫을까요?";
    if (r.approved && r.unregisteredEdits)
      return "이미 등록한 회차에서 고친 문항 자료 중 [모의고사 문항에 반영]을 누르지 않은 내용은 모의고사에 반영되지 않으며 닫으면 사라집니다. 닫을까요?";
    return "";
  }

  function discardConfirmed(r) {
    r.draftSaveFailed = false;
    r.unregisteredEdits = false;
  }

  function assignOtherSegment(start, end, target) {
    var r = S.review;
    if (!r) return;
    r.otherAssignments = r.otherAssignments || {};
    r.otherAssignments[start] = target;
    if (/^question:/.test(target)) {
      var no = Number(target.split(":")[1]);
      var gap = r.documentText.slice(start, end).trim();
      var q = (r.drafts.questions || []).filter(function (x) { return x.questionNo === no; })[0];
      if (q && gap) {
        var prev = q.question;
        q.question = (q.question + "\n" + gap).trim();
        markFieldEdited(q, "question");
        afterQuestionEdit(q, prev);
      }
    }
    persistDrafts(r);
    renderStep3();
  }

  function otherSegmentsHtml(r) {
    var segs = otherSegmentsOf(r);
    var ratio = unregisteredRatio(r);
    var ratioLine = '<p class="text-[10px] text-slate-400">등록 대상에서 빠지는 텍스트 비율: ' + (ratio * 100).toFixed(1) + "%</p>";
    if (!segs.length) return ratioLine ? '<div class="px-1">' + ratioLine + "</div>" : "";
    var questions = r.drafts.questions || [];
    var rows = segs
      .map(function (s) {
        var assign = (r.otherAssignments && r.otherAssignments[s.start]) || "";
        var preview = esc(r.documentText.slice(s.start, s.end).trim().slice(0, 140));
        var qButtons = questions
          .map(function (q) {
            return '<button onclick="CPLAStudyLibrary.assignOtherSegment(' + s.start + "," + s.end + ",'question:" + q.questionNo + "')\" class=\"px-2 py-1 rounded-lg text-[10px] font-bold border " + (assign === "question:" + q.questionNo ? "bg-emerald-600 text-white border-emerald-600" : "bg-white border-slate-200 text-slate-600 hover:bg-slate-50") + '">제' + q.questionNo + "문에 포함</button>";
          })
          .join("");
        return (
          '<li class="p-3 rounded-xl border border-slate-200 bg-white space-y-1.5">' +
          '<p class="text-[10px] text-slate-400">' + s.page + "쪽 · " + (s.end - s.start) + "자 · 현재: " + (assign === "exclude" ? "제외" : /^question:/.test(assign) ? "문항에 포함" : "공통 지문 유지(기본)") + "</p>" +
          '<p class="text-[11px] text-slate-600 whitespace-pre-wrap">' + preview + (s.end - s.start > 140 ? "…" : "") + "</p>" +
          '<div class="flex flex-wrap gap-1.5">' +
          '<button onclick="CPLAStudyLibrary.assignOtherSegment(' + s.start + "," + s.end + ",'passage')\" class=\"px-2 py-1 rounded-lg text-[10px] font-bold border " + (!assign || assign === "passage" ? "bg-emerald-600 text-white border-emerald-600" : "bg-white border-slate-200 text-slate-600 hover:bg-slate-50") + '">공통 지문으로 유지</button>' +
          qButtons +
          '<button onclick="CPLAStudyLibrary.assignOtherSegment(' + s.start + "," + s.end + ",'exclude')\" class=\"px-2 py-1 rounded-lg text-[10px] font-bold border " + (assign === "exclude" ? "bg-rose-600 text-white border-rose-600" : "bg-white border-slate-200 text-slate-600 hover:bg-slate-50") + '">제외</button>' +
          "</div></li>"
        );
      })
      .join("");
    return (
      '<div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2">' +
      '<p class="text-[12px] font-extrabold text-slate-800">어느 자료에도 배정되지 않은 구간 ' + segs.length + "개</p>" +
      '<p class="text-[11px] text-slate-500">기본값은 "공통 지문으로 유지"입니다. 등록 시 함께 저장됩니다. 필요하면 특정 문항에 포함하거나 제외할 수 있습니다.</p>' +
      '<ul class="space-y-2">' + rows + "</ul>" +
      ratioLine +
      "</div>"
    );
  }

  async function persistDrafts(r) {
    if (stale(r)) return; // 계정이 바뀐 뒤의 이전 작업은 새 범위의 앱 DB에 쓰지 않는다.
    try {
      var d = db();
      var list = studyRounds();
      var existing = list.filter(function (x) { return sameRound(x, r.materialId, r.roundId); })[0];
      if (!existing && libStore()) libStore().claimRound(r.materialId, r.roundId); // 2E: 새 회차는 분리 저장 대상
      var rec = existing || {
        roundId: r.roundId,
        materialId: r.materialId,
        roundNo: r.roundMeta.roundNo,
        title: r.roundMeta.title,
        startPage: r.roundMeta.startPage,
        endPage: r.roundMeta.endPage,
        status: "extracted",
        createdAt: nowIso(),
      };
      rec.status = r.approved ? "approved" : "extracted";
      var fbText = (r.drafts.shared.instructorFeedback || "").trim();
      var fbOrig = (r.drafts.shared.originalInstructorFeedback || "").trim();
      var tbText = (r.drafts.shared.gradingRubric || "").trim();
      var tbOrig = (r.drafts.shared.originalGradingRubric || "").trim();
      // 원문 사본 규칙(§4.3): 승인본이 원문과 같으면 사본을 저장하지 않는다.
      rec.instructorFeedback = {
        text: fbText,
        originalText: CORE.originalCopyFor(fbText, fbOrig),
        edited: fbText !== fbOrig,
        approved: true,
        chars: fbText.length,
      };
      // 3단계 검증 상태: 기존 회차(r.checked=false)는 저장된 값을 그대로 둔다(자동으로 만들거나 검증 완료로 올리지 않는다).
      var prevG = (existing && existing.gradingRubric) || {};
      var sst = r.checked ? tableState(r, tableByKey(r, "shared")) : null;
      var sEdits = r.drafts.shared.gradingRubricEdits || [];
      rec.gradingRubric = {
        text: tbText,
        originalText: CORE.originalCopyFor(tbText, tbOrig),
        edited: tbText !== tbOrig,
        approved: true,
        chars: tbText.length,
        verify: r.scoreVerify || null,
        warnings: (r.scoreVerify && r.scoreVerify.warnings) || [],
        verifyState: r.checked ? (sst ? sst.state : undefined) : prevG.verifyState,
        verifiedHash: r.checked ? (sst ? sst.hash : undefined) : prevG.verifiedHash,
        edits: sEdits.length ? sEdits.slice() : prevG.edits,
      };
      if (r.checked) rec.completeness = completenessRecord(r);
      rec.figureNotes = (r.visuals || []).filter(function (v) { return v.accepted; });
      rec.warnings = (r.warnings || []).slice(0, 20);
      // 공통 지문으로 유지한 미배정 구간(H7, §8.6). 구간이 없으면 저장된 지문을 지우지 않는다.
      if ((r.segments || []).length) {
        rec.commonText = keptOtherText(r) || undefined;
        rec.excludedSegments = excludedMarks(r);
      }
      rec.commonTextScope = r.commonScope || undefined;
      rec.scopeMap = Array.isArray(r.scopeMap) && r.scopeMap.length ? r.scopeMap.slice() : undefined; // 5단계: 강사 자료 적용 범위(범위 참조만, 텍스트 사본 없음)
      rec.segments = (r.segments || []).map(function (s) {
        return { type: s.type, questionNo: s.questionNo, start: s.start, end: s.end, page: s.page, chars: s.chars, anchorsVerified: s.anchorsVerified !== false, repaired: !!s.repaired };
      });
      rec.aiUsage = r.aiUsage;
      rec.updatedAt = nowIso();
      if (existing) list[list.indexOf(existing)] = rec;
      else list.push(rec);
      d.studyRounds = list;
      saveDbFor(r);
      // 검토 초안 사본: 회차 id는 PDF마다 겹치므로 자료 id와 함께 키를 만든다(계정별 IndexedDB). 예전 키(review:{roundId})는 읽지도 지우지도 않는다.
      await STORE.saveSession(uid(), { materialId: draftKey(r.materialId, r.roundId), roundId: r.roundId, sourceMaterialId: r.materialId, drafts: r.drafts, base: draftBase(rec, r.documentText || ""), updatedAt: nowIso(), status: "review" });
      r.draftSaveFailed = false;
    } catch (e) {
      r.draftSaveFailed = true; // 화면을 벗어나기 전에 알린다(leaveWarning)
    }
  }

  // ---------------------------------------------------------------- 4단계: 문항 구조·공통 지문 적용 범위 (작업 4.11, 요구 9·10·11)

  function structApi() {
    return root.CPLAStudyStructure || null;
  }

  /**
   * 구조를 붙일 문항과 기준 텍스트. 미등록 회차는 검토 초안(등록 때 함께 저장), 등록한 회차는 등록 문항 레코드다.
   * 등록 문항의 구조는 바로 저장하고 문제 본문은 바꾸지 않는다(검토 초안에서 고친 문제는 등록 문항에 반영되지 않으므로 레코드 본문을 기준으로 한다).
   */
  function structTarget(r, no) {
    var d = r && draftFor(no);
    if (!d) return null;
    if (!r.approved) return { holder: d, text: String(d.question || ""), record: false };
    var rec = (db().questions || []).filter(function (q) {
      return q && q.sourceRoundId === r.roundId && (!q.sourceMaterialId || q.sourceMaterialId === r.materialId) && q.sourceQuestionNo === no;
    })[0];
    return rec ? { holder: rec, text: String(rec.question || ""), record: true } : null;
  }

  async function saveStructure(r, t, structure) {
    if (structure) t.holder.structure = structure;
    else delete t.holder.structure;
    if (t.record) saveDbFor(r); // 2E 분리 회차는 화면을 연 때의 판을 넘겨 다른 기기의 수정을 덮지 않는다
    else await persistDrafts(r);
    renderReviewPanes();
  }

  function structOf(t) {
    var st = t.holder.structure;
    return withPassageLink(st, st && st.status === "confirmed" && !st.single ? JSON.parse(JSON.stringify(st)) : { v: 1, status: "confirmed", passage: null, parts: [] });
  }

  /** 새로 만드는 구조에도 사용자가 지정한 교차 문항 지문 참조(5단계)를 이어 둔다. 해제는 rpClear·구조 지정 취소로만 한다 */
  function withPassageLink(prev, next) {
    if (prev && prev.roundPassageRef && !next.roundPassageRef) next.roundPassageRef = JSON.parse(JSON.stringify(prev.roundPassageRef));
    return next;
  }

  function nextPartId(st) {
    var n = 1;
    var ids = (st.parts || []).map(function (p) { return p.partId; });
    while (ids.indexOf("p" + n) >= 0) n++;
    return "p" + n;
  }

  /** [제안대로 확인] 결정론 제안을 사용자가 확인한다(요구 10.9). 확인 전에는 응시 단위가 아니다 */
  async function structConfirm(no) {
    var r = S.review, SA = structApi(), t = structTarget(r, no);
    if (!SA || !t) return;
    var p = SA.proposeStructure(t.text);
    if (!p.parts.length) return toast("확인할 물음 후보가 없습니다. 물음이 있으면 직접 지정해 주세요.");
    await saveStructure(r, t, withPassageLink(t.holder.structure, { v: 1, status: "confirmed", passage: p.passage, parts: p.parts }));
  }

  /** [물음 없는 하나의 문제] 문항 전체만 응시 단위로 쓴다(요구 10.3) */
  async function structSingle(no) {
    var r = S.review, t = structTarget(r, no);
    if (t) await saveStructure(r, t, withPassageLink(t.holder.structure, { v: 1, status: "confirmed", single: true, parts: [] }));
  }

  async function structClear(no) {
    var r = S.review, t = structTarget(r, no);
    if (t) await saveStructure(r, t, null);
  }

  /** 읽기 전용 원문에서 고른 영역(앞뒤 공백 제외). 화면 값이 기준 텍스트와 다르면(줄바꿈 형식 등) 위치를 믿을 수 없어 쓰지 않는다 */
  function structSelection(t) {
    var ta = el("lib-struct-src");
    if (!ta || ta.value !== t.text) return null;
    var s = ta.selectionStart, e = ta.selectionEnd;
    if (typeof s !== "number" || typeof e !== "number") return null;
    while (s < e && /\s/.test(t.text.charAt(s))) s++;
    while (e > s && /\s/.test(t.text.charAt(e - 1))) e--;
    return e > s ? { s: s, e: e } : null;
  }

  /** 직접 경계 지정(요구 10.10): kind = passage(공통 지문·사례) | part(물음 추가) | facts(선택한 물음의 추가 사실관계) */
  async function structFromSelection(no, kind) {
    var r = S.review, SA = structApi(), t = structTarget(r, no);
    if (!SA || !t) return;
    var sel = structSelection(t);
    if (!sel) return toast("아래 원문에서 지정할 영역을 먼저 드래그해 선택해 주세요.");
    var ref = SA.makeRangeRef(t.text, sel.s, sel.e);
    if (!ref) return toast("선택한 영역을 범위로 만들 수 없습니다.");
    var st = structOf(t);
    if (kind === "passage") st.passage = ref;
    else if (kind === "part") {
      var overlap = st.parts.some(function (p) { return p.stem && p.stem.s < ref.e && ref.s < p.stem.e; });
      if (overlap) return toast("이미 지정한 물음과 겹칩니다. 겹치는 물음을 빼고 다시 지정해 주세요.");
      // 물음 이름은 원문 그대로 쓴다(요구 10.6): 선택 영역 첫 줄의 앞부분
      var label = t.text.slice(sel.s, sel.e).split("\n")[0].trim().slice(0, 20);
      st.parts.push({ partId: nextPartId(st), label: label, stem: ref, dependsOn: null, independent: null });
      st.parts.sort(function (a, b) { return (a.stem ? a.stem.s : 0) - (b.stem ? b.stem.s : 0); });
    } else if (kind === "facts") {
      var pid = (el("lib-struct-part") || {}).value;
      var part = st.parts.filter(function (p) { return p.partId === pid; })[0];
      if (!part) return toast("추가 사실관계를 연결할 물음을 먼저 고르세요.");
      part.extraFacts = ref;
    } else return;
    await saveStructure(r, t, st);
  }

  /** 선행 물음 의존(요구 10 설계 dependsOn): 값이 없으면 독립 물음이다 */
  async function structSetDepends(no, partId, value) {
    var r = S.review, t = structTarget(r, no);
    if (!t || !t.holder.structure) return;
    var st = structOf(t);
    st.parts.forEach(function (p) {
      if (p.partId !== partId) return;
      p.dependsOn = value && value !== partId ? value : null;
      p.independent = !p.dependsOn;
    });
    await saveStructure(r, t, st);
  }

  async function structRemovePart(no, partId) {
    var r = S.review, t = structTarget(r, no);
    if (!t || !t.holder.structure) return;
    var st = structOf(t);
    st.parts = st.parts.filter(function (p) { return p.partId !== partId; });
    st.parts.forEach(function (p) {
      if (p.dependsOn === partId) { p.dependsOn = null; p.independent = null; }
    });
    await saveStructure(r, t, st.parts.length || st.passage || st.roundPassageRef ? st : null);
  }

  /** 원문 위에 공통 지문·물음·추가 사실관계를 색으로 구분해 보인다. 겹치는 표시는 앞의 것만 칠한다 */
  function structPreviewHtml(text, st) {
    var marks = [];
    if (st.passage) marks.push({ r: st.passage, cls: "bg-amber-100", tag: "공통 지문" });
    (st.parts || []).forEach(function (p) {
      if (p.stem) marks.push({ r: p.stem, cls: "bg-indigo-100", tag: p.label || p.partId });
      if (p.extraFacts) marks.push({ r: p.extraFacts, cls: "bg-emerald-100", tag: "추가 사실관계" });
    });
    marks.sort(function (a, b) { return a.r.s - b.r.s; });
    var out = "", at = 0;
    marks.forEach(function (m) {
      if (m.r.s < at || m.r.e > text.length) return;
      out += esc(text.slice(at, m.r.s)) + '<mark class="' + m.cls + ' rounded px-0.5" title="' + esc(m.tag) + '">' + esc(text.slice(m.r.s, m.r.e)) + "</mark>";
      at = m.r.e;
    });
    return out + esc(text.slice(at));
  }

  function structureHtml(r, no) {
    var SA = structApi();
    var t = SA && structTarget(r, no);
    if (!t || !t.text.trim()) return "";
    var st = t.holder.structure || null;
    var confirmed = SA.isConfirmed(st);
    var prop = SA.proposeStructure(t.text);
    var shown = confirmed ? st : prop;
    var head = !st
      ? "미지정 · 문항 전체를 하나의 문제로 응시합니다"
      : confirmed
        ? st.single ? "확인됨 · 물음 없는 하나의 문제" : "확인됨 · 물음 " + (st.parts || []).length + "개"
        : "확인 필요 · 문제가 바뀌어 지정한 범위를 다시 찾지 못했습니다. 다시 지정해 주세요(그 전에는 물음 단위로 쓰지 않습니다)";
    var btn = function (on, label, cls) {
      return '<button onclick="' + on + '" class="px-2 py-1 rounded-lg text-[10px] font-bold ' + (cls || "bg-white border border-slate-200 text-slate-700 hover:bg-slate-50") + '">' + esc(label) + "</button>";
    };
    var parts = confirmed && !st.single ? st.parts || [] : [];
    var partRows = parts.map(function (p) {
      var opts = '<option value="">선행 물음 없음</option>' + parts.filter(function (x) { return x.partId !== p.partId; }).map(function (x) {
        return '<option value="' + esc(x.partId) + '"' + (p.dependsOn === x.partId ? " selected" : "") + ">" + esc(x.label || x.partId) + " 이후</option>";
      }).join("");
      return '<li class="flex flex-wrap items-center gap-1.5 text-[11px]">' +
        '<span class="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 font-bold">' + esc(p.label || p.partId) + "</span>" +
        '<span class="text-slate-500">' + (p.stem ? p.stem.e - p.stem.s : 0) + "자" + (typeof p.maxScore === "number" ? " · " + p.maxScore + "점(표기 판독, 미확인)" : "") + (p.extraFacts ? " · 추가 사실관계 있음" : "") + " · " + esc(maStatusLabel(t, p)) + "</span>" +
        '<select onchange="CPLAStudyLibrary.structSetDepends(' + no + ",'" + esc(p.partId) + "',this.value)\" class=\"px-1 py-0.5 rounded border border-slate-200 text-[10px]\">" + opts + "</select>" +
        btn("CPLAStudyLibrary.structRemovePart(" + no + ",'" + esc(p.partId) + "')", "빼기") +
        "</li>";
    }).join("");
    return (
      '<div class="mt-3 p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2">' +
      '<div class="flex flex-wrap items-center justify-between gap-2"><p class="text-[11px] font-extrabold text-slate-800">문항 구조(물음·공통 지문)</p>' +
      '<span class="text-[10px] ' + (confirmed ? "text-emerald-700" : st ? "text-rose-700" : "text-slate-500") + ' font-bold">' + esc(head) + "</span></div>" +
      (t.record ? '<p class="text-[10px] text-slate-500">등록된 문항의 본문 기준입니다. 지정하면 바로 저장되고 문제 본문은 바뀌지 않습니다.</p>' : "") +
      (!confirmed && prop.parts.length ? '<p class="text-[10px] text-slate-600">자동 제안(원문 표지 기준, 확인 전): 물음 ' + prop.parts.length + "개" + (prop.passage ? " · 공통 지문 " + (prop.passage.e - prop.passage.s) + "자" : "") + "</p>" : "") +
      (confirmed ? "" : prop.reasons.map(function (x) { return '<p class="text-[10px] text-amber-800">· ' + esc(x.message) + "</p>"; }).join("")) +
      '<div class="max-h-40 overflow-y-auto p-2 rounded-lg bg-white border border-slate-200 text-[11px] leading-relaxed whitespace-pre-wrap">' + structPreviewHtml(t.text, shown) + "</div>" +
      '<p class="text-[10px] text-slate-400"><span class="px-1 rounded bg-amber-100">공통 지문</span> <span class="px-1 rounded bg-indigo-100">물음</span> <span class="px-1 rounded bg-emerald-100">추가 사실관계</span></p>' +
      '<div class="flex flex-wrap gap-1.5">' +
      (!confirmed && prop.parts.length ? btn("CPLAStudyLibrary.structConfirm(" + no + ")", "제안대로 확인", "bg-emerald-600 text-white border border-emerald-600") : "") +
      btn("CPLAStudyLibrary.structSingle(" + no + ")", "물음 없는 하나의 문제로 확인") +
      (st ? btn("CPLAStudyLibrary.structClear(" + no + ")", "구조 지정 취소") : "") +
      "</div>" +
      (partRows ? '<ul class="space-y-1">' + partRows + "</ul>" : "") +
      '<details class="text-[11px]"><summary class="cursor-pointer font-bold text-slate-700">직접 경계 지정</summary>' +
      '<p class="text-[10px] text-slate-500 mt-1">아래 원문에서 영역을 드래그한 뒤 버튼을 누르세요. 원문은 바뀌지 않고 위치만 저장됩니다.</p>' +
      '<textarea id="lib-struct-src" readonly class="w-full h-32 mt-1 p-2 rounded-lg border border-slate-200 bg-white text-[11px] leading-relaxed">' + esc(t.text) + "</textarea>" +
      '<div class="flex flex-wrap items-center gap-1.5 mt-1">' +
      btn("CPLAStudyLibrary.structFromSelection(" + no + ",'passage')", "선택 영역 → 공통 지문") +
      btn("CPLAStudyLibrary.structFromSelection(" + no + ",'part')", "선택 영역 → 물음 추가") +
      (parts.length
        ? '<select id="lib-struct-part" class="px-1 py-0.5 rounded border border-slate-200 text-[10px]">' + parts.map(function (p) { return '<option value="' + esc(p.partId) + '">' + esc(p.label || p.partId) + "</option>"; }).join("") + "</select>" +
          btn("CPLAStudyLibrary.structFromSelection(" + no + ",'facts')", "선택 영역 → 이 물음의 추가 사실관계")
        : "") +
      "</div></details>" +
      (confirmed ? passageLinkHtml(r, no, t, st) + (parts.length ? partAnswerHtml(no, t, parts) : "") : "") +
      "</div>"
    );
  }

  // ---------------------------------------------------------------- 5단계: 교차 문항 지문 참조·물음별 모범답안 범위 (작업 5.3, 요구 11.6·16.4)

  /** 같은 회차의 다른 문항 번호의 문제 텍스트(등록 회차는 등록 문항, 미등록 회차는 검토 초안). 하나로 정하지 못하면 null */
  function questionTextOf(r, no) {
    if (r.approved) {
      var rec = registeredRecord(r, no);
      return rec ? String(rec.question || "") : null;
    }
    var d = draftFor(no);
    return d ? String(d.question || "") : null;
  }

  function passageLinkHtml(r, no, t, st) {
    var SA = structApi();
    var others = (r.drafts.questions || []).filter(function (q) { return q.questionNo !== no; });
    if (!others.length && !st.roundPassageRef) return "";
    var link = st.roundPassageRef;
    var status = "";
    if (link) {
      var src = questionTextOf(r, link.questionNo);
      var res = src == null ? { status: "needs_review" } : SA.resolveRangeRef(src, link.ref);
      status = res.status === "needs_review"
        ? '<p class="text-[10px] text-rose-700 font-bold">제' + esc(link.questionNo) + "문의 참조 지문을 찾지 못했습니다. 응시를 막습니다. 다시 지정하거나 해제해 주세요.</p>"
        : '<p class="text-[10px] text-emerald-700 font-bold">제' + esc(link.questionNo) + "문 지문 " + (res.e - res.s) + "자를 참조합니다(사본 없음). 응시할 때 이 문제 앞에 붙습니다.</p>";
    }
    var pick = r.rpSource && r.rpSource.no === no ? r.rpSource.src : null;
    var srcText = pick != null ? questionTextOf(r, pick) : null;
    var opts = '<option value="">참조할 문항 고르기</option>' + others.map(function (q) {
      return '<option value="' + q.questionNo + '"' + (String(pick) === String(q.questionNo) ? " selected" : "") + ">제" + q.questionNo + "문</option>";
    }).join("");
    return (
      '<details class="text-[11px]"' + (link || pick != null ? " open" : "") + '><summary class="cursor-pointer font-bold text-slate-700">다른 문항의 지문 참조</summary>' +
      '<p class="text-[10px] text-slate-500 mt-1">이 문항이 다른 문항의 사례를 전제로 하면, 그 문항 원문에서 지문 범위를 골라 연결합니다. 직접 지정한 경우에만 연결하고, 원래 문항에서 찾지 못하면 응시를 막습니다.</p>' +
      status +
      '<div class="flex flex-wrap items-center gap-1.5 mt-1"><select onchange="CPLAStudyLibrary.rpPick(' + no + ',this.value)" class="px-1 py-0.5 rounded border border-slate-200 text-[10px]">' + opts + "</select>" +
      (link ? '<button onclick="CPLAStudyLibrary.rpClear(' + no + ')" class="px-2 py-1 rounded-lg text-[10px] font-bold bg-white border border-slate-200 text-slate-700">참조 해제</button>' : "") + "</div>" +
      (srcText != null
        ? '<textarea id="lib-rp-src" readonly class="w-full h-28 mt-1 p-2 rounded-lg border border-slate-200 bg-white text-[11px] leading-relaxed">' + esc(srcText) + "</textarea>" +
          '<button onclick="CPLAStudyLibrary.rpSet(' + no + ')" class="mt-1 px-2 py-1 rounded-lg text-[10px] font-bold bg-white border border-slate-200 text-slate-700">선택 영역 → 이 문항의 참조 지문</button>'
        : "") +
      "</details>"
    );
  }

  function rpPick(no, value) {
    var r = S.review;
    if (!r) return;
    r.rpSource = value ? { no: no, src: Number(value) } : null;
    renderReviewPanes();
  }

  async function rpSet(no) {
    var r = S.review, SA = structApi(), t = structTarget(r, no);
    if (!SA || !t || !SA.isConfirmed(t.holder.structure)) return toast("먼저 이 문항의 구조를 확인해 주세요.");
    var src = r.rpSource && r.rpSource.no === no ? r.rpSource.src : null;
    var text = src != null ? questionTextOf(r, src) : null;
    var ta = el("lib-rp-src");
    if (text == null || !ta || ta.value !== text) return toast("참조할 문항을 고른 뒤 그 원문에서 영역을 드래그해 주세요.");
    var s = ta.selectionStart, e = ta.selectionEnd;
    while (s < e && /\s/.test(text.charAt(s))) s++;
    while (e > s && /\s/.test(text.charAt(e - 1))) e--;
    var ref = e > s ? SA.makeRangeRef(text, s, e) : null;
    if (!ref) return toast("참조 원문에서 지문 영역을 먼저 드래그해 선택해 주세요.");
    var st = JSON.parse(JSON.stringify(t.holder.structure));
    st.roundPassageRef = { questionNo: src, ref: ref };
    r.rpSource = null;
    await saveStructure(r, t, st);
  }

  async function rpClear(no) {
    var r = S.review, t = structTarget(r, no);
    if (!t || !t.holder.structure || !t.holder.structure.roundPassageRef) return;
    var st = JSON.parse(JSON.stringify(t.holder.structure));
    delete st.roundPassageRef;
    await saveStructure(r, t, st);
  }

  /** 물음별 모범답안 범위가 가리키는 모범답안 텍스트(등록 회차는 등록 문항 rubric, 미등록은 검토 초안) */
  function maText(t) {
    return String((t.record ? t.holder.rubric : t.holder.modelAnswer) || "");
  }

  function maStatusLabel(t, p) {
    if (!p.modelAnswer) return "모범답안 범위 미지정";
    var SA = structApi();
    return SA && SA.resolveRangeRef(maText(t), p.modelAnswer).status !== "needs_review" ? "모범답안 범위 지정됨" : "모범답안 범위 확인 필요";
  }

  function partAnswerHtml(no, t, parts) {
    var text = maText(t);
    if (!text.trim()) return "";
    var withRange = parts.filter(function (p) { return p.modelAnswer; });
    return (
      '<details class="text-[11px]"><summary class="cursor-pointer font-bold text-slate-700">물음별 모범답안 범위</summary>' +
      '<p class="text-[10px] text-slate-500 mt-1">물음 하나만 응시할 때는 여기서 지정한 모범답안 부분만 채점에 씁니다. 지정하지 않으면 그 물음 응시에서는 모범답안을 빼고, 문항 전체 모범답안으로 대신하지 않습니다.</p>' +
      '<textarea id="lib-ma-src" readonly class="w-full h-28 mt-1 p-2 rounded-lg border border-slate-200 bg-white text-[11px] leading-relaxed">' + esc(text) + "</textarea>" +
      '<div class="flex flex-wrap items-center gap-1.5 mt-1"><select id="lib-ma-part" class="px-1 py-0.5 rounded border border-slate-200 text-[10px]">' +
      parts.map(function (p) { return '<option value="' + esc(p.partId) + '">' + esc(p.label || p.partId) + "</option>"; }).join("") + "</select>" +
      '<button onclick="CPLAStudyLibrary.maSet(' + no + ')" class="px-2 py-1 rounded-lg text-[10px] font-bold bg-white border border-slate-200 text-slate-700">선택 영역 → 이 물음의 모범답안</button>' +
      withRange.map(function (p) {
        return '<button onclick="CPLAStudyLibrary.maClear(' + no + ",'" + esc(p.partId) + "')\" class=\"px-2 py-1 rounded-lg text-[10px] font-bold bg-white border border-slate-200 text-slate-700\">" + esc(p.label || p.partId) + " 범위 빼기</button>";
      }).join("") +
      "</div></details>"
    );
  }

  async function maSet(no) {
    var r = S.review, SA = structApi(), t = structTarget(r, no);
    if (!SA || !t || !SA.isConfirmed(t.holder.structure)) return;
    var text = maText(t);
    var ta = el("lib-ma-src");
    if (!ta || ta.value !== text) return toast("모범답안 원문에서 영역을 드래그해 주세요.");
    var s = ta.selectionStart, e = ta.selectionEnd;
    while (s < e && /\s/.test(text.charAt(s))) s++;
    while (e > s && /\s/.test(text.charAt(e - 1))) e--;
    var ref = e > s ? SA.makeRangeRef(text, s, e) : null;
    if (!ref) return toast("모범답안 원문에서 영역을 먼저 드래그해 선택해 주세요.");
    var pid = (el("lib-ma-part") || {}).value;
    var st = structOf(t);
    var part = st.parts.filter(function (p) { return p.partId === pid; })[0];
    if (!part) return toast("모범답안을 연결할 물음을 고르세요.");
    part.modelAnswer = ref;
    await saveStructure(r, t, st);
  }

  async function maClear(no, partId) {
    var r = S.review, t = structTarget(r, no);
    if (!t || !t.holder.structure) return;
    var st = structOf(t);
    st.parts.forEach(function (p) { if (p.partId === partId) delete p.modelAnswer; });
    await saveStructure(r, t, st);
  }

  /** 지금 회차의 공통 지문(등록 때 저장할 값과 같다) */
  function currentCommon(r) {
    if ((r.segments || []).length) return keptOtherText(r);
    return String((findRound(r.roundId, r.materialId) || {}).commonText || "").trim();
  }

  /** 효력이 있는 공통 지문 적용 문항 번호 목록. 지정할 때와 공통 지문이 다르면 null */
  function validCommonScope(r) {
    var sc = r && r.commonScope;
    var common = sc ? currentCommon(r) : "";
    return sc && Array.isArray(sc.questionNos) && common && sc.mark === CORE.gapMark(common) ? sc.questionNos.slice() : null;
  }

  /** 공통 지문을 붙일 문항을 정한다(요구 11.2·11.6). 문항 텍스트에 사본을 만들지 않고, 결정은 공통 지문의 지문값에 묶는다 */
  async function setCommonScope(no, on) {
    var r = S.review;
    var common = r && currentCommon(r);
    if (!common) return;
    var nos = validCommonScope(r) || [];
    if (no === "all") nos = (r.drafts.questions || []).map(function (q) { return q.questionNo; });
    else {
      nos = nos.filter(function (n) { return n !== no; });
      if (on) nos.push(no);
    }
    r.commonScope = { questionNos: nos.sort(function (a, b) { return a - b; }), mark: CORE.gapMark(common) };
    await persistDrafts(r);
    renderStep3();
  }

  async function clearCommonScope() {
    var r = S.review;
    if (!r) return;
    r.commonScope = undefined;
    await persistDrafts(r);
    renderStep3();
  }

  function commonScopeHtml(r) {
    var common = currentCommon(r);
    if (!common || !r.drafts) return "";
    var nos = validCommonScope(r);
    var status = nos
      ? "지정함 · 체크한 문항에만 붙이고, 시험을 시작할 때 다시 묻지 않습니다."
      : r.commonScope
        ? "공통 지문이 바뀌어 이전 지정은 쓰지 않습니다. 다시 지정해 주세요."
        : "미지정 · 이 회차의 문항이 둘 이상이면 시험을 시작할 때마다 포함 여부를 묻습니다.";
    var boxes = (r.drafts.questions || []).map(function (q) {
      var on = !!nos && nos.indexOf(q.questionNo) >= 0;
      return '<label class="flex items-center gap-1 text-[11px] font-bold text-slate-700"><input type="checkbox" ' + (on ? "checked" : "") + ' onchange="CPLAStudyLibrary.setCommonScope(' + q.questionNo + ',this.checked)"> 제' + q.questionNo + "문</label>";
    }).join("");
    return (
      '<div class="p-3 rounded-xl bg-amber-50 border border-amber-100 space-y-1.5">' +
      '<p class="text-[12px] font-extrabold text-slate-800">공통 지문 적용 문항 <span class="text-[10px] font-bold text-slate-500">' + common.length.toLocaleString() + "자</span></p>" +
      '<p class="text-[10px] ' + (nos ? "text-emerald-700" : "text-amber-800") + '">' + esc(status) + "</p>" +
      '<p class="text-[10px] text-slate-500 max-h-16 overflow-y-auto whitespace-pre-wrap">' + esc(common.slice(0, 200)) + (common.length > 200 ? "…" : "") + "</p>" +
      '<div class="flex flex-wrap items-center gap-3">' + boxes +
      '<button onclick="CPLAStudyLibrary.setCommonScope(\'all\',true)" class="px-2 py-1 rounded-lg bg-white border border-slate-200 text-[10px] font-bold">모든 문항</button>' +
      (r.commonScope ? '<button onclick="CPLAStudyLibrary.clearCommonScope()" class="px-2 py-1 rounded-lg bg-white border border-slate-200 text-[10px] font-bold">지정 취소</button>' : "") +
      "</div></div>"
    );
  }

  // ---------------------------------------------------------------- 5단계: 강사 자료 적용 범위 지정 (작업 5.10, 요구 16.2·16.5)

  var SCOPE_KIND_LABEL = { instructorFeedback: "강사 채점평", gradingRubric: "강사 배점표" };

  /** 범위 지정의 기준 텍스트: 회차 공통 자료(저장하는 값과 같게 앞뒤 공백 제외). 채점 어댑터도 같은 값으로 범위를 찾는다 */
  function scopeBaseText(r, kind) {
    return String((r.drafts && r.drafts.shared && r.drafts.shared[kind]) || "").trim();
  }

  function scopeTargets(r) {
    var out = [{ value: "general", label: "일반 주의사항(모든 문항·물음)" }];
    (r.drafts.questions || []).forEach(function (q) {
      out.push({ value: "q:" + q.questionNo, label: "제" + q.questionNo + "문 전체" });
      var t = structTarget(r, q.questionNo);
      var st = t && t.holder.structure;
      if (st && st.status === "confirmed" && !st.single)
        (st.parts || []).forEach(function (p) { out.push({ value: "q:" + q.questionNo + ":" + p.partId, label: "제" + q.questionNo + "문 · " + (p.label || p.partId) }); });
    });
    out.push({ value: "none", label: "미적용(채점에 쓰지 않음)" });
    return out;
  }

  function scopeLabel(r, sc) {
    if (sc.general) return "일반 주의사항";
    if (sc.none) return "미적용";
    if (!sc.partId) return "제" + sc.questionNo + "문 전체";
    var t = structTarget(r, Number(sc.questionNo));
    var p = t && t.holder.structure && (t.holder.structure.parts || []).filter(function (x) { return x.partId === sc.partId; })[0];
    return "제" + sc.questionNo + "문 · " + (p ? p.label || p.partId : sc.partId + "(구조에 없음)");
  }

  /** 회차 공통 자료 텍스트가 바뀐 뒤 범위를 다시 찾아 옮긴다(요구 25.2·25.3·25.7). 못 찾은 범위는 그대로 두고 화면·응시가 확인 필요로 다룬다 */
  function carryScopeMap(r, kind) {
    var SA = structApi();
    if (!SA || !Array.isArray(r.scopeMap)) return;
    var text = scopeBaseText(r, kind);
    r.scopeMap = r.scopeMap.map(function (x) {
      if (!x || x.kind !== kind) return x;
      var res = SA.resolveRangeRef(text, x.ref);
      return res.status === "moved" ? Object.assign({}, x, { ref: Object.assign({}, x.ref, { s: res.s, e: res.e }) }) : x;
    });
  }

  function scopeMapHtml(r, kind) {
    var SA = structApi();
    var sel = r.selected || {};
    var own = sel.kind === "question" && draftFor(sel.no) && String(draftFor(sel.no)[kind] || "").trim();
    if (own) return '<p class="mt-2 text-[10px] text-slate-500">이 문항 전용 ' + esc(SCOPE_KIND_LABEL[kind]) + "은(는) 이 문항에만 적용됩니다. 물음 응시에는 쓰지 않습니다(물음별 범위 지정은 회차 공통 자료에서 합니다).</p>";
    var text = scopeBaseText(r, kind);
    if (!SA || !text) return "";
    var all = Array.isArray(r.scopeMap) ? r.scopeMap : [];
    var rows = [];
    var covered = [];
    var lost = 0;
    all.forEach(function (x, i) {
      if (!x || x.kind !== kind) return;
      var res = SA.resolveRangeRef(text, x.ref);
      if (res.status === "needs_review") lost++;
      else covered.push([res.s, res.e]);
      rows.push('<li class="flex flex-wrap items-center gap-1.5 text-[11px]"><span class="px-1.5 py-0.5 rounded bg-sky-100 text-sky-800 font-bold">' + esc(scopeLabel(r, x.scope)) + "</span>" +
        '<span class="' + (res.status === "needs_review" ? "text-rose-700 font-bold" : "text-slate-500") + '">' + (res.status === "needs_review" ? "원문에서 다시 찾지 못함(응시 차단)" : esc(text.slice(res.s, Math.min(res.e, res.s + 40)).replace(/\s+/g, " ")) + (res.e - res.s > 40 ? "…" : "")) + "</span>" +
        '<button onclick="CPLAStudyLibrary.scopeRemove(' + i + ')" class="px-2 py-0.5 rounded border border-slate-200 bg-white text-[10px] font-bold">빼기</button></li>');
    });
    var rest = 0;
    if (rows.length) {
      var merged = SA.mergeRanges(covered);
      var inCover = 0;
      merged.forEach(function (m) { inCover += text.slice(m[0], m[1]).replace(/\s/g, "").length; });
      rest = text.replace(/\s/g, "").length - inCover;
    }
    var opts = scopeTargets(r).map(function (o) { return '<option value="' + esc(o.value) + '">' + esc(o.label) + "</option>"; }).join("");
    return (
      '<div class="mt-3 p-3 rounded-xl bg-sky-50 border border-sky-100 space-y-1.5">' +
      '<p class="text-[11px] font-extrabold text-slate-800">' + esc(SCOPE_KIND_LABEL[kind]) + " 적용 범위</p>" +
      '<p class="text-[10px] text-slate-600">' + (rows.length
        ? "지정한 부분만 해당 문항·물음의 채점에 씁니다. 다른 문항 기준은 넣지 않습니다." + (rest > 0 ? " 지정하지 않은 " + rest + "자는 채점에 쓰지 않습니다." : "")
        : "지정 전 · 문항 응시는 기존처럼 이 자료 전체(배점표는 해당 문항 블록만)를 쓰고, 물음 응시에는 쓰지 않습니다.") + "</p>" +
      (lost ? '<p class="text-[10px] text-rose-700 font-bold">다시 찾지 못한 범위 ' + lost + "개가 있어 이 자료를 쓰는 응시를 막습니다. 빼고 다시 지정해 주세요.</p>" : "") +
      (rows.length ? '<ul class="space-y-1">' + rows.join("") + "</ul>" : "") +
      '<details class="text-[11px]"><summary class="cursor-pointer font-bold text-slate-700">범위 지정하기</summary>' +
      '<textarea id="lib-scope-src" readonly class="w-full h-28 mt-1 p-2 rounded-lg border border-slate-200 bg-white text-[11px] leading-relaxed">' + esc(text) + "</textarea>" +
      '<div class="flex flex-wrap items-center gap-1.5 mt-1"><select id="lib-scope-target" class="px-1 py-0.5 rounded border border-slate-200 text-[10px] max-w-[16rem]">' + opts + "</select>" +
      '<button onclick="CPLAStudyLibrary.scopeAssign(\'' + kind + '\')" class="px-2 py-1 rounded-lg text-[10px] font-bold bg-white border border-slate-200 text-slate-700">선택 영역 지정</button></div>' +
      "</details></div>"
    );
  }

  /** 선택한 원문 영역을 고른 대상(문항·물음·일반 주의사항·미적용)에 지정한다. 원문은 바뀌지 않고 위치만 저장한다 */
  async function scopeAssign(kind) {
    var r = S.review, SA = structApi();
    if (!r || !SA || !SCOPE_KIND_LABEL[kind]) return;
    var text = scopeBaseText(r, kind);
    var ta = el("lib-scope-src");
    if (!text || !ta || ta.value !== text) return toast("범위를 지정할 원문을 다시 열어 주세요.");
    var s = ta.selectionStart, e = ta.selectionEnd;
    while (s < e && /\s/.test(text.charAt(s))) s++;
    while (e > s && /\s/.test(text.charAt(e - 1))) e--;
    var ref = e > s ? SA.makeRangeRef(text, s, e) : null;
    if (!ref) return toast("원문에서 지정할 영역을 먼저 드래그해 선택해 주세요.");
    var v = String((el("lib-scope-target") || {}).value || "");
    var scope = v === "general" ? { general: true } : v === "none" ? { none: true } : null;
    var m = /^q:(\d+)(?::(.+))?$/.exec(v);
    if (m) scope = m[2] ? { questionNo: Number(m[1]), partId: m[2] } : { questionNo: Number(m[1]) };
    if (!scope) return toast("적용할 대상을 고르세요.");
    var list = Array.isArray(r.scopeMap) ? r.scopeMap.slice() : [];
    var dup = list.some(function (x) { return x && x.kind === kind && x.ref && x.ref.s === ref.s && x.ref.e === ref.e && JSON.stringify(x.scope) === JSON.stringify(scope); });
    if (dup) return toast("이미 같은 범위를 같은 대상에 지정했습니다.");
    list.push({ kind: kind, scope: scope, ref: ref });
    r.scopeMap = list; // 검증 상태 기록(r.checked)은 켜지 않는다: 범위 지정만으로 기존 회차의 배점표 적용이 바뀌지 않게 한다
    await persistDrafts(r);
    renderReviewPanes();
  }

  async function scopeRemove(index) {
    var r = S.review;
    if (!r || !Array.isArray(r.scopeMap) || !r.scopeMap[index]) return;
    r.scopeMap = r.scopeMap.filter(function (x, i) { return i !== index; });
    await persistDrafts(r);
    renderReviewPanes();
  }

  // ---------------------------------------------------------------- 5단계: 등록한 회차에서 고친 문항 자료의 명시적 반영 (요구 6.3·6.4, 후속 과제)

  var APPLY_FIELDS = [
    { draft: "question", rec: "question", orig: "sourceOriginalQuestion", label: "문제" },
    { draft: "modelAnswer", rec: "rubric", orig: "sourceOriginalModelAnswer", label: "모범답안" },
    { draft: "instructorFeedback", rec: "instructorFeedback", orig: null, label: "문항 전용 채점평", trim: true },
    { draft: "gradingRubric", rec: "gradingRubric", orig: null, label: "문항 전용 배점표", trim: true },
  ];

  /** 같은 회차·번호의 등록 문항. 둘 이상이면 어느 것인지 정할 수 없어 null */
  function registeredRecord(r, no) {
    var list = (db().questions || []).filter(function (q) {
      return q && q.sourceRoundId === r.roundId && (!q.sourceMaterialId || q.sourceMaterialId === r.materialId) && q.sourceQuestionNo === no;
    });
    return list.length === 1 ? list[0] : null;
  }

  function fieldValue(f, holder, key) {
    var v = String((holder && holder[key]) == null ? "" : holder[key]);
    return f.trim ? v.trim() : v;
  }

  /** 화면을 연 때의 등록 문항 값. 반영할 때 그 사이 다른 곳(문제 관리·다른 기기)에서 바뀐 필드를 덮지 않으려고 둔다 */
  function recordSnapshots(r) {
    var out = {};
    (r.drafts.questions || []).forEach(function (d) {
      var rec = registeredRecord(r, d.questionNo);
      if (!rec) return;
      out[d.questionNo] = {};
      APPLY_FIELDS.forEach(function (f) { out[d.questionNo][f.rec] = fieldValue(f, rec, f.rec); });
    });
    return out;
  }

  /** 검토 초안과 등록 문항의 차이. apply: 반영할 필드, conflicts: 화면을 연 뒤 등록 문항이 따로 바뀐 필드(덮지 않는다) */
  function editPlan(r, no) {
    var d = draftFor(no), rec = registeredRecord(r, no);
    var out = { draft: d, record: rec, apply: [], conflicts: [] };
    if (!d || !rec) return out;
    var base = (r.recordBase && r.recordBase[no]) || null;
    APPLY_FIELDS.forEach(function (f) {
      var dv = fieldValue(f, d, f.draft), rv = fieldValue(f, rec, f.rec);
      if (dv === rv) return;
      if (!base || base[f.rec] !== rv) out.conflicts.push(f);
      else out.apply.push(f);
    });
    return out;
  }

  function applyEditsHtml(r, no) {
    if (!r || !r.approved) return "";
    var plan = editPlan(r, no);
    if (!plan.record) return plan.draft ? '<p class="mt-2 text-[10px] text-amber-800">등록된 제' + no + "문 레코드를 하나로 찾지 못해 이 화면의 수정은 모의고사에 반영할 수 없습니다.</p>" : "";
    if (!plan.apply.length && !plan.conflicts.length) return "";
    return (
      '<div class="mt-2 p-2.5 rounded-xl bg-amber-50 border border-amber-100 space-y-1">' +
      (plan.apply.length ? '<p class="text-[11px] font-extrabold text-amber-800">모의고사에 아직 반영하지 않은 수정: ' + esc(plan.apply.map(function (f) { return f.label; }).join(", ")) + "</p>" : "") +
      (plan.conflicts.length ? '<p class="text-[10px] text-rose-700 font-bold">화면을 연 뒤 등록 문항이 따로 바뀐 항목(' + esc(plan.conflicts.map(function (f) { return f.label; }).join(", ")) + ")은 덮지 않습니다. 화면을 다시 열어 확인해 주세요.</p>" : "") +
      '<p class="text-[10px] text-slate-600">반영하면 모의고사 문항이 바뀌고 최초 원문은 보존됩니다. 이미 본 시험 기록은 바뀌지 않습니다.</p>' +
      (plan.apply.length ? '<button onclick="CPLAStudyLibrary.applyEditsToRegistered(' + no + ')" class="px-3 py-1.5 rounded-lg bg-amber-600 text-white text-[11px] font-bold">모의고사 문항에 반영</button>' : "") +
      "</div>"
    );
  }

  /**
   * 등록한 회차의 검토 화면에서 고친 문제·모범답안·문항 전용 채점평·배점표를 같은 문항 레코드(id 유지)에 반영한다(요구 6.1·6.3).
   * 사용자가 누를 때만 반영하고, 화면을 연 뒤 등록 문항이 따로 바뀐 필드는 덮지 않는다. 문제·모범답안은 처음 고칠 때 원문을 보존한다(markEdited).
   */
  async function applyEditsToRegistered(no) {
    var r = S.review;
    if (!r || !r.approved) return;
    var plan = editPlan(r, no);
    if (!plan.record) return showError("등록된 제" + no + "문 레코드를 하나로 찾지 못해 반영하지 않았습니다.");
    if (!plan.apply.length) return toast(plan.conflicts.length ? "등록 문항이 화면을 연 뒤 따로 바뀌어 반영하지 않았습니다. 화면을 다시 열어 주세요." : "반영할 수정 내용이 없습니다.");
    var d = plan.draft;
    if (plan.apply.some(function (f) { return f.rec === "question"; }) && !String(d.question || "").trim()) return showError("문제를 비운 채로는 반영할 수 없습니다.");
    var labels = plan.apply.map(function (f) { return f.label; }).join(", ");
    if (!confirm("제" + no + "문의 " + labels + " 수정 내용을 모의고사 문항에 반영할까요?\n최초 원문은 보존되고, 이미 본 시험 기록은 바뀌지 않습니다." + (plan.conflicts.length ? "\n\n따로 바뀐 항목(" + plan.conflicts.map(function (f) { return f.label; }).join(", ") + ")은 반영하지 않습니다." : ""))) return;
    var list = db().questions;
    var idx = list.indexOf(plan.record);
    var next = plan.record;
    var shared = r.drafts.shared || {};
    plan.apply.forEach(function (f) {
      var v = fieldValue(f, d, f.draft);
      if (f.orig) {
        next = CORE.markEdited(next, f.rec, f.orig, v); // 원문 보존·배점 확인 해제·구조 재검증(작업 4.12)
        return;
      }
      next = Object.assign({}, next, { edited: true });
      var had = !!String(plan.record[f.rec] || "").trim() || !!String(shared[f.rec] || "").trim();
      if (f.rec === "gradingRubric") {
        if (v) next.gradingRubric = v;
        else delete next.gradingRubric;
        var edits = d.gradingRubricEdits || [];
        next.gradingRubricEdits = v && edits.length ? edits.slice() : undefined;
        var qv = v ? verifyForQuestion(r, d, "gradingRubric") : null;
        var qs = v ? tableState(r, tableByKey(r, "q" + no)) : null;
        next.scoreTableVerify = qv ? { warnings: (qv.warnings || []).map(function (w) { return w.message || String(w); }), statedTotal: qv.statedTotal, verifyState: qs ? qs.state : undefined, verifiedHash: qs ? qs.hash : undefined } : null;
        next.hasGradingRubric = !!v || !!String(shared.gradingRubric || "").trim();
      } else {
        next.instructorFeedback = v;
        next.hasInstructorFeedback = !!v || !!String(shared.instructorFeedback || "").trim();
      }
      // 원래 없던 자료를 새로 넣었으면 그 자료를 적용 대상으로 켠다(있던 자료의 사용자 선택은 바꾸지 않는다)
      if (v && !had) next.materialLink = Object.assign({}, next.materialLink, f.rec === "gradingRubric" ? { gradingRubric: true } : { instructorFeedback: true });
    });
    if (plan.apply.some(function (f) { return f.rec === "rubric"; }) && String(next.rubric || "").trim() && !String(plan.record.rubric || "").trim())
      next.materialLink = Object.assign({}, next.materialLink, { modelAnswer: true });
    if (idx >= 0) list[idx] = next;
    // 반영한 값을 새 기준으로 삼고, 문제 텍스트 기준인 배점 확인 상태를 초안에 맞춘다
    r.recordBase = r.recordBase || {};
    r.recordBase[no] = {};
    APPLY_FIELDS.forEach(function (f) { r.recordBase[no][f.rec] = fieldValue(f, next, f.rec); });
    d.scoreConfirmed = next.originalMaxScoreConfirmed === true;
    d.originalMaxScore = next.originalMaxScore == null ? null : next.originalMaxScore;
    r.unregisteredEdits = (r.drafts.questions || []).some(function (q) { return editPlan(r, q.questionNo).apply.length > 0; });
    saveDbFor(r);
    await persistDrafts(r);
    renderReviewPanes();
    toast("제" + no + "문의 " + labels + " 수정 내용을 모의고사 문항에 반영했습니다.");
  }

  // ---------------------------------------------------------------- STEP 4 · 등록

  async function goStep4() {
    var r = S.review;
    if (!r || !r.drafts) return;
    if (!(r.drafts.questions || []).length) return showError("등록할 문항이 없습니다.");
    r.checked = true; // 등록 화면에서 검증 상태를 보여 주고 확인받으므로 이때부터 기록한다
    var comp = completenessOf(r);
    r.step4 = {
      include: (r.drafts.questions || []).map(function (q) { return !isBlockedQuestion(comp, q.questionNo); }),
      selection: { modelAnswer: true, instructorFeedback: true, gradingRubric: true },
    };
    await persistDrafts(r);
    S.wizard.step = 4;
    renderStep4();
  }

  function toggleInclude(i) {
    var r = S.review;
    if (!r || !r.step4) return;
    var q = (r.drafts.questions || [])[i];
    if (q && isBlockedQuestion(completenessOf(r), q.questionNo)) return; // 차단된 문항은 등록 대상에 넣을 수 없다
    r.step4.include[i] = !r.step4.include[i];
    renderStep4();
  }

  function toggleStep4Selection(key) {
    var r = S.review;
    if (!r || !r.step4) return;
    r.step4.selection[key] = !r.step4.selection[key];
    renderStep4();
  }

  function buildRegistrationPayload() {
    var r = S.review;
    var m = r.material;
    var shared = r.drafts.shared;
    var hasSharedFeedback = !!String(shared.instructorFeedback || "").trim();
    var hasScoreTable = !!String(shared.gradingRubric || "").trim();
    var comp = completenessOf(r);
    var sst = tableState(r, tableByKey(r, "shared"));
    var sEdits = shared.gradingRubricEdits || [];
    var roundRecord = {
      roundId: r.roundId,
      materialId: r.materialId,
      roundNo: r.roundMeta.roundNo,
      title: r.roundMeta.title || "",
      startPage: r.roundMeta.startPage,
      endPage: r.roundMeta.endPage,
      status: "approved",
      approvedAt: nowIso(),
      // 원문 사본 규칙(§4.3): 승인본이 원문과 같으면 사본을 저장하지 않는다.
      instructorFeedback: { text: String(shared.instructorFeedback || "").trim(), originalText: CORE.originalCopyFor(String(shared.instructorFeedback || "").trim(), String(shared.originalInstructorFeedback || "").trim()), approved: true, edited: String(shared.instructorFeedback || "").trim() !== String(shared.originalInstructorFeedback || "").trim() },
      gradingRubric: { text: String(shared.gradingRubric || "").trim(), originalText: CORE.originalCopyFor(String(shared.gradingRubric || "").trim(), String(shared.originalGradingRubric || "").trim()), approved: true, edited: String(shared.gradingRubric || "").trim() !== String(shared.originalGradingRubric || "").trim(), verify: r.scoreVerify || null, warnings: (r.scoreVerify && r.scoreVerify.warnings) || [],
        verifyState: sst ? sst.state : undefined, verifiedHash: sst ? sst.hash : undefined, edits: sEdits.length ? sEdits.slice() : undefined },
      completeness: completenessRecord(r),
      figureNotes: (r.visuals || []).filter(function (v) { return v.accepted; }),
      segments: (r.segments || []).map(function (s) { return { type: s.type, questionNo: s.questionNo, start: s.start, end: s.end, page: s.page, chars: s.chars, anchorsVerified: s.anchorsVerified !== false }; }),
      warnings: (r.warnings || []).slice(0, 20),
      aiUsage: r.aiUsage,
      // 공통 지문으로 유지한 미배정 구간(H7, §8.6). 구간이 없으면 저장된 지문을 지우지 않는다.
      commonText: (r.segments || []).length ? keptOtherText(r) || undefined : (findRound(r.roundId, r.materialId) || {}).commonText,
      excludedSegments: (r.segments || []).length ? excludedMarks(r) : (findRound(r.roundId, r.materialId) || {}).excludedSegments,
      commonTextScope: r.commonScope || undefined, // 4단계: 공통 지문 적용 문항
      scopeMap: Array.isArray(r.scopeMap) && r.scopeMap.length ? r.scopeMap.slice() : undefined, // 5단계: 강사 자료 적용 범위
    };
    var questions = (r.drafts.questions || [])
      .map(function (q, i) {
        if (r.step4 && r.step4.include[i] === false) return null;
        if (isBlockedQuestion(comp, q.questionNo)) return null; // 요구 8.3: 문제·필수 지문이 없는 문항은 등록하지 않는다
        var qFeedback = String(q.instructorFeedback || "").trim();
        var qScore = String(q.gradingRubric || "").trim();
        var qVerify = qScore ? verifyForQuestion(r, q, "gradingRubric") : null;
        var qState = qScore ? tableState(r, tableByKey(r, "q" + q.questionNo)) : null;
        var qEdits = q.gradingRubricEdits || [];
        return {
          id: "lib_" + r.roundId + "_q" + q.questionNo + "_" + Date.now().toString(36),
          subject: m.subject,
          question: q.question,
          rubric: q.modelAnswer,
          sourceMaterialId: r.materialId,
          sourceRoundId: r.roundId,
          sourceQuestionId: r.roundId + "#q" + q.questionNo,
          sourceQuestionNo: q.questionNo,
          originalMaxScore: scoreForPayload(q),
          originalMaxScoreConfirmed: !!q.scoreConfirmed, // 요구 29.1: 자동 판독값은 사용자가 확인하기 전까지 확인되지 않은 배점이다
          instructorFeedback: qFeedback,
          gradingRubric: qScore || undefined, // 문항 전용 강사 배점표(H1) — 비어 있으면 저장하지 않는다
          gradingRubricEdits: qScore && qEdits.length ? qEdits.slice() : undefined,
          materialLink: {
            modelAnswer: !!(r.step4 && r.step4.selection.modelAnswer) && !!q.modelAnswer,
            instructorFeedback: !!(r.step4 && r.step4.selection.instructorFeedback) && (hasSharedFeedback || !!qFeedback),
            gradingRubric: !!(r.step4 && r.step4.selection.gradingRubric) && (hasScoreTable || !!qScore),
          },
          scoreTableVerify: qVerify ? { warnings: (qVerify.warnings || []).map(function (w) { return w.message || String(w); }), statedTotal: qVerify.statedTotal, verifyState: qState ? qState.state : undefined, verifiedHash: qState ? qState.hash : undefined } : null,
          hasInstructorFeedback: hasSharedFeedback || !!qFeedback,
          hasGradingRubric: hasScoreTable || !!qScore,
          materialTitle: m.title || m.fileName,
          roundLabel: CORE.roundLabel(r.roundMeta),
          sourcePages: q.questionPages || [],
          sourceModelAnswerPages: q.modelAnswerPages || [],
          // 원문 사본 규칙(§4.3): 승인본이 원문과 같으면 사본을 저장하지 않는다.
          sourceOriginalQuestion: CORE.originalCopyFor(q.question, q.originalQuestion),
          sourceOriginalModelAnswer: CORE.originalCopyFor(q.modelAnswer, q.originalModelAnswer),
          edited: !!q.edited,
          structure: q.structure || undefined, // 4단계: 사용자가 확인·지정한 물음 구조(범위 참조만, 텍스트 사본 없음)
          createdAt: nowIso(),
        };
      })
      .filter(Boolean);
    return { roundRecord: roundRecord, questions: questions };
  }

  /**
   * 등록 전 용량 점검. 기존 구조 회차는 본문서(앱 DB 전체, 분리 자료 제외) 기준이다(H8). 등록 중인 회차는 새 버전(pending)으로 대신하므로 뺀다.
   * 2E 분리 회차는 본문서가 커지지 않으므로 막지 않고 회차 문서 크기만 본다. 안전 한도를 넘으면 이 기기에만 저장된다고 알린다(원문은 자르지 않는다).
   */
  function capacityFor(r, payload) {
    var LS = libStore();
    var split = !!LS && (findRound(r.roundId, r.materialId) ? LS.isSplitRound(r.materialId, r.roundId) : LS.wouldClaimRound(r.materialId, r.roundId));
    if (split) {
      var bytes = LS.estimateRoundBytes(payload.roundRecord, payload.questions, LS.isSplitMaterial(r.materialId) ? findMaterial(r.materialId) : null);
      var safe = CORE.LIMITS.safeDocBytes;
      var over = bytes > safe;
      return {
        ok: true, split: true, level: over ? "warn" : "ok", baseBytes: 0, pendingBytes: bytes, projectedBytes: bytes, safeLimit: safe,
        message: over ? "이 회차 자료(" + CORE.formatBytes(bytes) + ")가 클라우드 문서 한 개의 안전 한도(" + CORE.formatBytes(safe) + ")를 넘습니다. 등록은 되지만 이 기기에만 저장되고 클라우드에는 올리지 않습니다. 원문은 자르지 않습니다." : "",
      };
    }
    var base = legacyDb();
    return CORE.checkCapacityFull(Object.assign({}, base, { studyRounds: (base.studyRounds || []).filter(function (x) { return !sameRound(x, r.materialId, r.roundId); }) }), [payload.roundRecord].concat(payload.questions));
  }

  function renderStep4() {
    var r = S.review;
    var payload = buildRegistrationPayload();
    var cap = capacityFor(r, payload);
    var sel = r.step4.selection;
    var comp = completenessOf(r);
    var rows = (r.drafts.questions || [])
      .map(function (q, i) {
        var blocked = isBlockedQuestion(comp, q.questionNo);
        var on = !blocked && r.step4.include[i] !== false;
        var reasons = blocked ? comp.issues.filter(function (x) { return x.level === "block" && (x.questionNo == null || x.questionNo === q.questionNo); }) : [];
        return (
          '<li class="p-3 rounded-xl border ' + (blocked ? "border-rose-200 bg-rose-50/40" : on ? "border-emerald-200 bg-emerald-50/40" : "border-slate-200 bg-white") + '">' +
          '<label class="flex items-start gap-2 ' + (blocked ? "" : "cursor-pointer") + '">' +
          '<input type="checkbox" ' + (on ? "checked" : "") + (blocked ? " disabled" : "") + ' onchange="CPLAStudyLibrary.toggleInclude(' + i + ')" class="mt-1">' +
          "<div class=\"min-w-0\">" +
          '<p class="text-[12px] font-extrabold text-slate-800">제' + q.questionNo + "문" + (blocked ? " · 등록 불가" : "") + "</p>" +
          '<p class="text-[11px] text-slate-500 truncate">' + esc((q.question || "").slice(0, 120)) + "</p>" +
          '<p class="text-[10px] text-slate-400 mt-0.5">문제 ' + (q.question || "").length + "자 · 모범답안 " + (q.modelAnswer || "").length + "자" + (q.edited ? " · 직접 수정함" : "") + "</p>" +
          reasons.map(function (x) { return '<p class="text-[10px] text-rose-700 font-bold mt-0.5">' + esc(x.message) + "</p>"; }).join("") +
          "</div></label>" +
          (blocked ? "" : scoreConfirmHtml(q, i)) +
          "</li>"
        );
      })
      .join("");
    var tables = rubricTables(r);
    var tableStates = tables.map(function (t) { return { t: t, st: tableState(r, t) }; });
    var pendingTables = tableStates.filter(function (x) { return x.st && x.st.state === "needs_review"; });
    // 등록 대상 문항의 원본 배점을 모두 확인해야 '검증 완료'다. 미확인이어도 등록은 막지 않는다.
    var unconfirmed = payload.questions.filter(function (q) { return !q.originalMaxScoreConfirmed; }).length;
    var allOk = comp && comp.verified && payload.questions.length > 0 && !unconfirmed && tableStates.every(function (x) { return x.st && x.st.state === "ok"; });
    var notices = [];
    if (pendingTables.length && sel.gradingRubric)
      notices.push("배점표 확인 필요 " + pendingTables.length + "개(" + pendingTables.map(function (x) { return x.t.label; }).join(", ") + ") — [불일치 인지 후 적용] 또는 [채점에서 제외]를 고르기 전에는 채점에 적용하지 않습니다.");
    if (payload.roundRecord.gradingRubric.warnings && payload.roundRecord.gradingRubric.warnings.length)
      notices.push("배점표 확인 필요 " + payload.roundRecord.gradingRubric.warnings.length + "건 — 숫자는 자동 보정하지 않았습니다. 필요하면 해당 기준의 적용을 끌 수 있습니다.");
    if (payload.roundRecord.figureNotes.length) notices.push("도식·표 AI 해석 " + payload.roundRecord.figureNotes.length + "건을 'AI 해석'으로 표시해 함께 저장합니다.");
    // 사라진 번호는 자동으로 삭제하지 않고 화면에 보여 준다(§6.3 완료 기준).
    var priorNos = (db().questions || []).filter(function (q) { return q.sourceRoundId === r.roundId && (!q.sourceMaterialId || q.sourceMaterialId === r.materialId); }).map(function (q) { return q.sourceQuestionNo; });
    var newNos = payload.questions.map(function (q) { return q.sourceQuestionNo; });
    var missingNos = priorNos.filter(function (n) { return newNos.indexOf(n) < 0; });
    if (missingNos.length)
      notices.push("이전에 등록했던 제" + missingNos.join(", 제") + "문이 이번 등록에 빠집니다. 기존 문항 레코드는 자동으로 삭제하지 않고 그대로 둡니다.");
    var body =
      '<div class="neo-card p-4 md:p-6">' +
      '<h3 class="text-[13px] font-extrabold text-slate-800 mb-2">등록할 문항</h3>' +
      '<ul class="space-y-2">' + rows + "</ul>" +
      "</div>" +
      '<div class="neo-card p-4 md:p-6">' +
      '<h3 class="text-[13px] font-extrabold text-slate-800 mb-1">회차 공통 자료 적용</h3>' +
      '<p class="text-[11px] text-slate-500 mb-2">채점평·배점표는 문항마다 복사하지 않고 회차 1곳에 저장한 뒤 문항이 참조합니다.</p>' +
      '<div class="space-y-1.5">' +
      // 원래 없는 자료는 고를 수 없게 하고, 문항 전용 자료만 있어도 '있음'으로 본다(5단계: 표시와 실제 적용이 같게)
      selectionRow("modelAnswer", "모범답안", materialPresent(r, "modelAnswer"), materialSample(r, "modelAnswer"), sel.modelAnswer, "원본에 없음") +
      selectionRow("instructorFeedback", "강사 채점평", materialPresent(r, "instructorFeedback"), materialSample(r, "instructorFeedback"), sel.instructorFeedback, absentLabel(comp, "instructorFeedback")) +
      selectionRow("gradingRubric", "강사 배점표", materialPresent(r, "gradingRubric"), materialSample(r, "gradingRubric"), sel.gradingRubric, absentLabel(comp, "gradingRubric")) +
      "</div>" +
      '<p class="text-[10px] text-slate-400 mt-2">' + esc(CORE.MATERIAL_NOTICE) + "</p>" +
      "</div>" +
      '<div class="neo-card p-4 md:p-6 space-y-2">' +
      '<h3 class="text-[13px] font-extrabold text-slate-800">검증 상태</h3>' +
      '<p class="text-[11px] ' + (allOk ? "text-emerald-700 font-bold" : "text-amber-800") + '">' +
      (allOk ? "추출·배점 검증 완료" : "검증 완료 아님 · 추출 " + esc((COMP_BADGE[comp ? comp.status : "unchecked"] || COMP_BADGE.unchecked)[0]) + (tables.length ? " · 배점표 " + tableStates.map(function (x) { return x.st ? RV.verifyStateLabel(x.st.state) : "-"; }).join(", ") : " · 배점표 없음") + (unconfirmed ? " · 원본 배점 미확인 " + unconfirmed + "문항" : "")) +
      "</p>" +
      tables.map(function (t) { return rubricStateHtml(r, t); }).join("") +
      "</div>" +
      '<div class="neo-card p-4 md:p-6">' +
      '<h3 class="text-[13px] font-extrabold text-slate-800 mb-2">저장 용량 점검</h3>' +
      '<p class="text-[11px] ' + (cap.level === "blocked" ? "text-rose-700 font-bold" : cap.level === "warn" ? "text-amber-700" : "text-slate-600") + '">' +
      (cap.split
        ? "새 저장 구조(회차 문서)로 저장합니다. 회차 문서 예상 " + CORE.formatBytes(cap.projectedBytes) + " (문서 안전 한도 " + CORE.formatBytes(cap.safeLimit) + ")"
        : "현재 " + CORE.formatBytes(cap.baseBytes) + " + 등록 " + CORE.formatBytes(cap.pendingBytes) + " = " + CORE.formatBytes(cap.projectedBytes) + " (안전 한도 " + CORE.formatBytes(cap.safeLimit) + ")") +
      "</p>" +
      (cap.message ? '<p class="text-[11px] mt-1 leading-relaxed ' + (cap.level === "blocked" ? "text-rose-700" : "text-amber-700") + '">' + esc(cap.message) + "</p>" : "") +
      (notices.length ? '<ul class="text-[11px] text-amber-800 mt-2 space-y-1">' + notices.map(function (n) { return "<li>· " + esc(n) + "</li>"; }).join("") + "</ul>" : "") +
      "</div>";
    var footer =
      '<button onclick="CPLAStudyLibrary.backStep3()" class="px-4 py-2.5 rounded-xl bg-slate-100 text-slate-600 text-[12px] font-bold hover:bg-slate-200">← 검토로</button>' +
      '<button onclick="CPLAStudyLibrary.registerRound()" class="px-5 py-2.5 rounded-xl bg-emerald-500 text-white text-[12px] font-extrabold hover:bg-emerald-600 shadow-sm" ' + (cap.ok ? "" : 'disabled style="opacity:.5;pointer-events:none"') + ">모의고사 등록</button>";
    wizardShell(
      { stepLabel: "STEP 4 / 4 · 모의고사 등록", title: "등록 확인", desc: "사용자 승인 후에만 모의고사가 생성됩니다. 등록 후에도 원본과 최초 추출 텍스트는 바뀌지 않습니다." },
      body,
      footer
    );
  }

  /** 등록 전 원본 배점 확인(요구 29.1·29.2·29.4). 자동 판독값도 사용자가 [확인]해야 확인된 배점이 된다 */
  function scoreConfirmHtml(q, i) {
    var d = scoreCheckOf(q);
    if (q.scoreConfirmed && typeof q.originalMaxScore === "number")
      return '<div class="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]"><span class="font-bold text-emerald-700">원본 배점 ' + q.originalMaxScore + "점 · 확인함</span>" +
        '<button onclick="CPLAStudyLibrary.unconfirmScore(' + i + ')" class="px-2 py-0.5 rounded border border-slate-200 bg-white text-[10px] font-bold">다시 확인</button></div>';
    var msg = d.status === "determined"
      ? "원본 배점 " + d.value + "점(자동 판독) · 등록 전에 원문과 같은지 확인해 주세요."
      : d.status === "needs_review"
        ? "원본 배점 확인 필요 · " + ((d.warnings[0] && d.warnings[0].message) || "")
        : "원본 배점 표기를 찾지 못했습니다. 원문에 배점이 있으면 입력해 주세요.";
    return (
      '<div class="mt-2 space-y-1">' +
      '<p class="text-[11px] ' + (d.status === "determined" ? "text-slate-700" : "text-amber-800") + '">' + esc(msg) + "</p>" +
      (d.status === "determined" ? d.warnings.map(function (w) { return '<p class="text-[10px] text-amber-800">' + esc(w.message) + "</p>"; }).join("") : "") +
      '<div class="flex items-center gap-1.5"><input id="lib-score-' + i + '" type="number" min="0" step="0.5" value="' + (d.status === "determined" ? d.value : "") + '" class="w-20 px-2 py-1 rounded-lg border border-slate-200 text-[11px]"><span class="text-[11px]">점</span>' +
      '<button onclick="CPLAStudyLibrary.confirmScore(' + i + ')" class="px-2 py-1 rounded-lg bg-slate-900 text-white text-[10px] font-bold">확인</button>' +
      '<span class="text-[10px] text-slate-400">확인하지 않으면 확인되지 않은 배점으로 저장됩니다.</span></div>' +
      "</div>"
    );
  }

  /** 등록 화면의 자료 적용 선택: 회차 공통 자료 또는 등록 대상 문항 중 하나라도 그 자료가 있는가 */
  function materialPresent(r, key) {
    if (key !== "modelAnswer" && String(r.drafts.shared[key] || "").trim()) return true;
    return (r.drafts.questions || []).some(function (q, i) {
      return !(r.step4 && r.step4.include[i] === false) && !!String(q[key] || "").trim();
    });
  }

  /** 글자 수 표시에 쓸 자료(회차 공통이 있으면 그것, 없으면 처음 나오는 문항 자료) */
  function materialSample(r, key) {
    if (key !== "modelAnswer" && String(r.drafts.shared[key] || "").trim()) return r.drafts.shared[key];
    var q = (r.drafts.questions || []).filter(function (x) { return String(x[key] || "").trim(); })[0];
    return q ? q[key] : "";
  }

  function selectionRow(key, label, available, text, applied, absent) {
    return (
      '<label class="flex items-center justify-between gap-2 p-2 rounded-lg border border-slate-200 ' + (available ? "bg-white" : "bg-slate-50") + '">' +
      '<span class="text-[11px] font-bold text-slate-700">' + esc(label) + " " + (available ? '<span class="text-[10px] text-slate-400">' + String(text || "").length + "자</span>" : '<span class="text-[10px] text-rose-500 font-bold">' + esc(absent || "미등록") + "</span>") + "</span>" +
      '<input type="checkbox" ' + (applied && available ? "checked" : "") + ' ' + (available ? "" : "disabled") + ' onchange="CPLAStudyLibrary.toggleStep4Selection(\'' + key + '\')">' +
      "</label>"
    );
  }

  function backStep3() {
    S.wizard.step = 3;
    renderStep3();
  }

  async function registerRound() {
    var r = S.review;
    if (!r) return;
    clearError();
    r.checked = true; // 등록은 사용자 승인이다. 이때의 검증 상태를 회차·문항에 남긴다
    var payload = buildRegistrationPayload();
    if (!payload.questions.length) return showError("등록할 문항을 하나 이상 선택해 주세요." + (isBlockedQuestion(completenessOf(r), (r.drafts.questions[0] || {}).questionNo) ? " 문제 지문이 없는 문항은 등록할 수 없습니다." : ""));
    var cap = capacityFor(r, payload);
    if (!cap.ok) {
      showError(cap.message);
      return;
    }
    setBusy("모의고사 등록 자료를 저장하는 중...");
    try {
      var d = db();
      var rounds = studyRounds();
      var existing = rounds.filter(function (x) { return sameRound(x, r.materialId, r.roundId); })[0];
      if (!existing && libStore()) libStore().claimRound(r.materialId, r.roundId); // 2E: 새 회차는 분리 저장 대상
      if (existing) rounds[rounds.indexOf(existing)] = payload.roundRecord;
      else rounds.push(payload.roundRecord);
      d.studyRounds = rounds;
      var m = findMaterial(r.materialId);
      // 중복 판정(§6.1·6.2): 파일 해시+회차 번호+문항 번호가 같은 기존 문항은 id를 유지해 갱신하고, 없으면 새로 만든다.
      // 사용자가 직접 고친 문제·모범답안은 유지하고, 새 추출본과 다른 건수(conflicts)만 알린다(2.27).
      var merged = CORE.mergeRegisteredQuestionsDetailed(d.questions || [], payload.questions, studyMaterials(), rounds, payload.roundRecord.roundNo, m && m.fileHash);
      d.questions = merged.questions;
      if (m) {
        m.rounds = (m.rounds || []).map(function (x) {
          if (x.roundId !== r.roundId) return x;
          return Object.assign({}, x, { status: "approved", questionCount: payload.questions.length, approvedAt: nowIso() });
        });
        m.extractionStatus = "registered";
        m.updatedAt = nowIso();
      }
      saveDbFor(r);
      r.approved = true;
      await persistDrafts(r);
      if (stale(r)) return;
      closeWizardSilently();
      await refreshOriginals();
      render();
      toast(
        "모의고사 " + payload.questions.length + "문항을 등록했습니다. 모의고사 메뉴에서 응시할 수 있습니다." +
          (merged.conflicts.length ? " 직접 수정한 내용 " + merged.conflicts.length + "건은 유지했고 새 추출본과 다릅니다." : "")
      );
      var box = el("lib-detail");
      if (box) openMaterial(r.materialId);
      if (cap.level === "warn") {
        setTimeout(function () {
          showError(cap.message);
        }, 400);
      } else if (typeof root.openExamRound === "function") {
        // 7단계(제안 A): 등록 직후 그 회차를 펼친 모의고사 준비 화면으로 간다. 자동으로 응시하지 않는다.
        // 용량 경고가 있으면 경고를 먼저 보이도록 이동하지 않는다(자료 카드의 [모의고사 준비]로 이동).
        root.openExamRound(r.materialId, r.roundId);
      }
    } catch (e) {
      showError("등록 중 오류: " + (e.message || e));
    } finally {
      setBusy(null);
    }
  }

  function goExam() {
    var r = S.review;
    var warn = leaveWarning(r);
    if (warn) {
      if (!confirm(warn)) return;
      discardConfirmed(r);
    }
    var subject = r && r.material ? r.material.subject : "";
    closeWizardSilently();
    if (r && typeof root.openExamRound === "function") {
      root.openExamRound(r.materialId, r.roundId);
      return;
    }
    if (typeof root.navigate === "function") root.navigate("exam");
    if (subject && el("exam-subject")) {
      el("exam-subject").value = subject;
      if (typeof root.updateExamQList === "function") root.updateExamQList();
    }
  }

  /** 자료 카드의 [모의고사 준비]: 그 회차를 펼친 모의고사 준비 화면으로 간다. */
  function goExamRound(materialId, roundId) {
    if (typeof root.openExamRound === "function") root.openExamRound(materialId, roundId);
  }

  /** 저장된 회차의 AI 요청 수(완료한 요청만 센다). 숫자가 아니면 0부터 센다. */
  function restoreAiUsage(u) {
    var x = u || {};
    var n = function (v) {
      return typeof v === "number" && isFinite(v) && v >= 0 ? Math.floor(v) : 0;
    };
    return { boundaries: n(x.boundaries), visual: n(x.visual), rubric: n(x.rubric) };
  }

  /** 7단계(요구 19.8): 모바일 검토 화면에서 원본 PDF와 추출 자료를 전환한다(md 이상은 나란히 보이고 이 값은 쓰지 않는다). */
  function setPane(pane) {
    S.viewer.pane = pane === "pdf" ? "pdf" : "text";
    var grid = el("lib-review-grid");
    if (grid && grid.dataset) grid.dataset.pane = S.viewer.pane;
    ["text", "pdf"].forEach(function (p) {
      var b = el("lib-pane-btn-" + p);
      if (b && b.setAttribute) b.setAttribute("aria-pressed", S.viewer.pane === p ? "true" : "false");
    });
    if (S.viewer.pane === "pdf" && S.review) showViewerPage(S.viewer.page || 1); // 숨겨 있던 캔버스를 지금 너비로 다시 그린다
  }

  // ---------------------------------------------------------------- 계정 전환 (2C)

  /** 앱이 다른 범위(로컬/계정)로 바뀌었다. 이전 범위의 화면 상태를 모두 비우고 다시 그린다. */
  function onScopeChanged() {
    epoch += 1; // 진행 중이던 등록·검토·AI 작업은 이후 stale()로 멈춘다
    clearTimeout(onTextEdit._t);
    S.materials = [];
    S.originalIds = {};
    S.detailId = null;
    S.wizard = null;
    S.review = null;
    S.viewer = { page: 1, zoom: 1, materialId: null };
    S.aiCalls = { detectRounds: 0, boundaries: 0, visual: 0, rubric: 0 };
    pdfCache = { materialId: null, doc: null };
    try {
      setBusy(null);
      clearError();
      closeWizardSilently();
      closeMaterial();
      var listEl = el("lib-list");
      if (listEl) listEl.innerHTML = "";
      var page = el("page-library");
      if (page && page.classList.contains("active")) enter();
    } catch (e) {}
  }
  if (typeof root.addEventListener === "function") {
    root.addEventListener("cpla-scope-changed", onScopeChanged);
    root.addEventListener("beforeunload", function (e) {
      if (!leaveWarning(S.review)) return;
      e.preventDefault();
      e.returnValue = "";
    });
  }

  // ---------------------------------------------------------------- exports

  var L = {
    enter: enter,
    render: render,
    setTab: setTab,
    openRegister: openRegister,
    closeWizard: closeWizard,
    onFile: onFile,
    onDrop: onDrop,
    acceptFile: acceptFile,
    ignoreDuplicate: ignoreDuplicate,
    continueExisting: continueExisting,
    startExtraction: startExtraction,
    pauseExtraction: pauseExtraction,
    resumeExtraction: resumeExtraction,
    editRoundRange: editRoundRange,
    addManualRound: addManualRound,
    runAiRounds: runAiRounds,
    applyAiRounds: applyAiRounds,
    openRoundFromWizard: openRoundFromWizard,
    openRound: openRound,
    openReviewForMaterial: openReviewForMaterial,
    openMaterial: openMaterial,
    closeMaterial: closeMaterial,
    deleteOriginal: deleteOriginal,
    deleteMaterial: deleteMaterial,
    restoreDeleted: restoreDeleted,
    restoreFromWizard: restoreFromWizard,
    reattachOriginal: reattachOriginal,
    refresh: function () {
      return refreshOriginals().then(render);
    },
    runBoundaries: runBoundaries,
    verifyScoresNow: verifyScoresNow,
    runAiRubricCompare: runAiRubricCompare,
    analyzeVisuals: analyzeVisuals,
    runVisualAi: runVisualAi,
    toggleVisualAccept: toggleVisualAccept,
    selectQuestion: selectQuestion,
    selectShared: selectShared,
    setReviewTab: setReviewTab,
    onTextEdit: onTextEdit,
    appendGapTo: appendGapTo,
    decideRubric: decideRubric,
    insertRubricLine: insertRubricLine,
    insertRubricLineFromForm: insertRubricLineFromForm,
    onInsertFormChange: onInsertFormChange,
    prefillInsert: prefillInsert,
    reviewGap: reviewGap,
    confirmScore: confirmScore,
    unconfirmScore: unconfirmScore,
    assignOtherSegment: assignOtherSegment,
    structConfirm: structConfirm,
    structSingle: structSingle,
    structClear: structClear,
    structFromSelection: structFromSelection,
    structSetDepends: structSetDepends,
    structRemovePart: structRemovePart,
    setCommonScope: setCommonScope,
    clearCommonScope: clearCommonScope,
    rpPick: rpPick,
    rpSet: rpSet,
    rpClear: rpClear,
    maSet: maSet,
    maClear: maClear,
    scopeAssign: scopeAssign,
    scopeRemove: scopeRemove,
    applyEditsToRegistered: applyEditsToRegistered,
    viewerStep: viewerStep,
    viewerZoom: viewerZoom,
    jumpToPage: jumpToPage,
    goStep4: goStep4,
    backStep3: backStep3,
    toggleInclude: toggleInclude,
    toggleStep4Selection: toggleStep4Selection,
    registerRound: registerRound,
    goExam: goExam,
    goExamRound: goExamRound,
    setPane: setPane,
    hideError: clearError,
    _state: S,
  };

  root.CPLAStudyLibrary = L;
})(typeof window !== "undefined" ? window : globalThis);
