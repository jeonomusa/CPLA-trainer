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
    if (S.wizard && S.wizard.step > 1 && !confirm("등록을 닫을까요? 추출한 텍스트는 이 기기에 남아 있어 [검토·등록]에서 이어갈 수 있습니다.")) return;
    S.wizard = null;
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

  function wizardShell(title, bodyHtml, footerHtml) {
    var box = el("lib-wizard");
    if (!box) return;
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
        aiUsage: { boundaries: 0, visual: 0, rubric: 0 },
      };
      if (stored && Array.isArray(stored.segments) && stored.segments.length) {
        review.segments = stored.segments;
        review.drafts = rebuildDraftsFromStored(stored, composed.documentText);
        review.warnings = stored.warnings || [];
        review.scoreVerify = stored.gradingRubric && stored.gradingRubric.verify ? stored.gradingRubric.verify : null;
        review.visuals = stored.figureNotes || [];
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
          originalMaxScore: q.originalMaxScore == null ? null : q.originalMaxScore,
          questionPages: q.sourcePages || [],
          modelAnswerPages: q.sourceModelAnswerPages || [],
          warnings: recovered ? [{ code: "grading_rubric_recovered", message: "이 문항의 배점표를 이 기기에 남은 검토 구간에서 복구했습니다. 확인 후 저장해 주세요." }] : [],
          edited: !!q.edited,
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
      r.segments = segs;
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
      // 재추출 병합(§6.4·6.5, Property 11): 이전 초안에서 사용자가 고친 필드는 그대로 유지한다.
      var priorQuestions = (r.drafts && r.drafts.questions) || [];
      built.drafts.questions = CORE.mergeReextraction(priorQuestions, built.drafts.questions);
      r.drafts = built.drafts;
      r.warnings = keptWarnings.concat(built.warnings);
      if (anchorMismatch) r.warnings.push({ code: "anchor_offset_mismatch", message: "경계 인용을 원문에서 다시 찾는 과정에서 위치가 어긋난 구간이 " + anchorMismatch + "개 있습니다. 경계를 확인해 주세요." });
      r.scoreVerify = verifyScoreTable(r);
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
  function verifyText(tableText, statedTotal) {
    if (!RV || !String(tableText || "").trim()) return null;
    var stated = (statedTotal || [])
      .filter(function (n) { return typeof n === "number" && n > 0; });
    var total = stated.length ? stated.reduce(function (a, b) { return a + b; }, 0) : 0;
    var res = RV.verifyRubric(String(tableText), { statedTotal: total || undefined });
    res.statedTotal = total || null;
    return res;
  }

  function verifyScoreTable(r) {
    var tableText = (r.drafts && r.drafts.shared && r.drafts.shared.gradingRubric) || "";
    if (!tableText.trim()) return null;
    var stated = (r.drafts.questions || []).map(function (q) { return q.originalMaxScore; });
    return verifyText(tableText, stated);
  }

  /** 화면에 보이는 배점표(문항 전용이면 그 표, 아니면 회차 공통)의 검증 결과 */
  function verifyForQuestion(r, q, kind) {
    if (kind !== "gradingRubric") return null;
    var text = (q && q.gradingRubric) || (r.drafts.shared.gradingRubric || "");
    if (!String(text || "").trim()) return null;
    var stated = q && q.originalMaxScore ? [q.originalMaxScore] : (r.drafts.questions || []).map(function (x) { return x.originalMaxScore; });
    return verifyText(text, stated);
  }

  function verifyScoresNow() {
    var r = S.review;
    if (!r) return;
    r.scoreVerify = verifyScoreTable(r);
    var warn = r.scoreVerify ? (r.scoreVerify.warnings || []) : [];
    persistDrafts(r);
    renderStep3();
    toast(warn.length ? "배점표에서 " + warn.length + "건의 확인 필요 항목을 찾았습니다." : "배점표 합계가 맞습니다.");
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
      }
      if (kind === "gradingRubric") r.scoreVerify = null;
      return;
    }
    if (q) {
      q[kind] = value;
      markFieldEdited(q, kind);
    }
  }

  /** 수정한 필드를 기록한다(§6.4·6.5 재추출 병합이 필드별로 보존할 수 있게). */
  function markFieldEdited(q, field) {
    q.edited = true;
    q.editedFields = q.editedFields || [];
    if (q.editedFields.indexOf(field) < 0) q.editedFields.push(field);
  }

  function onTextEdit(kind, no, textarea) {
    setSegmentText(kind, no, textarea.value);
    var counter = el("lib-tab-count");
    if (counter) counter.textContent = textarea.value.length + "자";
    clearTimeout(onTextEdit._t);
    onTextEdit._t = setTimeout(function () {
      if (S.review) persistDrafts(S.review);
    }, 600);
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
    var body =
      '<div class="flex flex-wrap items-center gap-2">' +
      badge((r.material.subject || "") + (r.material.course ? " · " + r.material.course : ""), "info") +
      badge("회차 " + round.startPage + "~" + round.endPage + "쪽", "idle") +
      badge("구간 " + segCount + "개 · 문항 " + qCount + "개", segCount ? "done" : "warn") +
      badge(r.visualsStatus === "checked" ? "도식·표 확인됨" : "도식·표 미검증", r.visualsStatus === "checked" ? "done" : "idle") +
      (r.approved ? badge("등록됨", "done") : "") +
      "</div>" +
      '<div class="flex flex-wrap gap-2">' +
      '<button onclick="CPLAStudyLibrary.runBoundaries()" class="px-3 py-2 rounded-xl bg-indigo-600 text-white text-[11px] font-bold hover:bg-indigo-700">' + (segCount ? "AI로 자료 분리 다시 실행" : "AI로 자료 분리") + "</button>" +
      '<button onclick="CPLAStudyLibrary.analyzeVisuals()" class="px-3 py-2 rounded-xl bg-white border border-slate-200 text-slate-700 text-[11px] font-bold hover:bg-slate-50">도식·표 확인(이 회차만)</button>' +
      '<button onclick="CPLAStudyLibrary.verifyScoresNow()" class="px-3 py-2 rounded-xl bg-white border border-slate-200 text-slate-700 text-[11px] font-bold hover:bg-slate-50">배점표 검증</button>' +
      '<button onclick="CPLAStudyLibrary.runAiRubricCompare()" class="px-3 py-2 rounded-xl bg-white border border-slate-200 text-slate-600 text-[11px] font-bold hover:bg-slate-50">AI 배점 구조 대조(보조)</button>' +
      "</div>" +
      (r.sourceWarnings && r.sourceWarnings.length
        ? '<div class="p-3 rounded-xl bg-amber-50 border border-amber-100 text-[11px] text-amber-900 space-y-1">' + r.sourceWarnings.slice(0, 6).map(function (w) { return "<p>· " + esc(w.message) + "</p>"; }).join("") + "</div>"
        : "") +
      otherSegmentsHtml(r) +
      '<div class="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">' +
      '<div class="rank-1">' + leftPaneHtml() + viewerHtml() + "</div>" +
      '<div id="lib-review-right" class="min-w-0">' + rightPaneHtml() + "</div>" +
      "</div>" +
      errorBannerHtml() +
      '<div id="lib-ai-usage" class="text-[10px] text-slate-400">AI 호출 — 회차 감지 ' + S.aiCalls.detectRounds + " · 자료 분리 " + r.aiUsage.boundaries + " · 도식 해석 " + r.aiUsage.visual + " · 배점 구조 " + r.aiUsage.rubric + "</div>";
    var footer =
      '<button onclick="CPLAStudyLibrary.closeWizard()" class="px-4 py-2.5 rounded-xl bg-slate-100 text-slate-600 text-[12px] font-bold hover:bg-slate-200">닫기</button>' +
      (r.approved
        ? '<button onclick="CPLAStudyLibrary.goExam()" class="px-5 py-2.5 rounded-xl bg-slate-900 text-white text-[12px] font-extrabold">모의고사로 이동</button>'
        : '<button onclick="CPLAStudyLibrary.goStep4()" class="px-5 py-2.5 rounded-xl bg-emerald-500 text-white text-[12px] font-extrabold hover:bg-emerald-600 shadow-sm" ' + (qCount ? "" : "disabled style=\"opacity:.5;pointer-events:none\"") + ">다음: 모의고사 등록</button>");
    wizardShell(
      {
        stepLabel: "STEP 3 / 4 · 추출 결과 검토",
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
          '<span class="text-[10px] text-slate-400">' + (q.question || "").replace(/\s/g, "").length + "자" + (q.originalMaxScore ? " · " + q.originalMaxScore + "점" : "") + "</span>" +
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

  function viewerHtml() {
    var r = S.review;
    var scale = S.viewer.zoom || 1;
    return (
      '<div class="neo-card p-3 md:p-4">' +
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
    var tabs = SEG_TABS.map(function (t) {
      var active = r.activeTab === t.key;
      var own = sel.kind === "question" && q ? q[t.key] || "" : "";
      var shared = t.key === "instructorFeedback" ? r.drafts.shared.instructorFeedback : t.key === "gradingRubric" ? r.drafts.shared.gradingRubric : "";
      var has = !!(String(own || "").trim() || String(shared || "").trim());
      return (
        '<button onclick="CPLAStudyLibrary.setReviewTab(\'' + t.key + '\')" class="px-2.5 py-1.5 rounded-lg text-[11px] font-bold ' +
        (active ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200") + '">' +
        esc(t.label) + (has ? "" : ' <span class="text-[9px] opacity-70">미등록</span>') + "</button>"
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

    var tailWarnings = (r.warnings || []).filter(function (w) { return w.code === "segment_tail_suspect"; });
    var tableVerify = kind === "gradingRubric" ? verifyForQuestion(r, q, kind) : null;
    var scoreWarn = (tableVerify && tableVerify.warnings) || [];
    var scoreHtml =
      kind === "gradingRubric" && tableVerify
        ? '<div class="mt-3 p-3 rounded-xl ' + (scoreWarn.length ? "bg-rose-50 border border-rose-100" : "bg-emerald-50 border border-emerald-100") + '">' +
          '<p class="text-[11px] font-extrabold ' + (scoreWarn.length ? "text-rose-800" : "text-emerald-800") + '">배점표 검증(결정론)' +
          (scoreWarn.length ? " · 확인 필요 " + scoreWarn.length + "건" : " · 합계 일치") + "</p>" +
          (tableVerify.statedTotal ? '<p class="text-[10px] text-slate-500 mt-0.5">문제에 적힌 배점 합계 ' + tableVerify.statedTotal + "점</p>" : "") +
          (scoreWarn.length ? '<ul class="text-[11px] text-slate-700 mt-1 space-y-1">' + scoreWarn.slice(0, 8).map(function (w) { return "<li>· " + esc(w.message || w) + "</li>"; }).join("") + "</ul>" : "") +
          '<p class="text-[10px] text-slate-400 mt-1">숫자는 자동 보정하지 않습니다. 강사 원문을 확인해 주세요.</p>' +
          (tableVerify.rows ? '<div class="mt-2 overflow-x-auto"><table class="w-full text-[10px]"><thead><tr class="text-slate-400"><th class="text-left">행</th><th>최고배점</th><th>세부 합계</th></tr></thead><tbody>' + tableVerify.rows.slice(0, 12).map(function (row) {
            return "<tr class=\"border-t border-slate-100\"><td class=\"text-left py-0.5\">" + esc(row.label || "") + "</td><td class=\"text-center\">" + (row.max == null ? "-" : row.max) + "</td><td class=\"text-center\">" + (row.itemsSum == null ? "-" : row.itemsSum) + "</td></tr>";
          }).join("") + "</tbody></table></div>" : "") +
          "</div>"
        : "";

    var tailHtml =
      kind === "gradingRubric" && tailWarnings.length
        ? '<div class="mt-3 p-3 rounded-xl bg-amber-50 border border-amber-100">' +
          '<p class="text-[11px] font-extrabold text-amber-800">구간 밖에 배점 표기가 남아 있습니다(경계 확인)</p>' +
          tailWarnings.slice(0, 3).map(function (w, i) {
            var gapText = w.gap ? r.documentText.slice(w.gap.start, w.gap.end) : "";
            return '<p class="text-[11px] text-slate-700 mt-1">· ' + esc((w.message || "").slice(0, 180)) + "</p>" +
              (gapText ? '<p class="text-[10px] text-slate-500 mt-1 max-h-24 overflow-y-auto bg-white p-2 rounded border border-amber-100 whitespace-pre-wrap">' + esc(gapText.slice(0, 800)) + "</p>" : "") +
              (gapText ? '<div class="flex flex-wrap gap-1 mt-1"><button onclick="CPLAStudyLibrary.appendGapTo(' + (w.gap.start) + "," + (w.gap.end) + ',\'gradingRubric\')" class="px-2 py-1 rounded bg-amber-600 text-white text-[10px] font-bold">배점표 끝에 추가</button><button onclick="CPLAStudyLibrary.appendGapTo(' + w.gap.start + "," + w.gap.end + ',\'instructorFeedback\')" class="px-2 py-1 rounded bg-white border border-amber-300 text-amber-800 text-[10px] font-bold">채점평에 추가</button></div>' : "");
          }).join("") +
          "</div>"
        : "";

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
      '<div class="min-w-0"><h3 class="text-[12px] font-extrabold text-slate-800">' + (sel.kind === "question" ? "제" + sel.no + "문 자료" : sel.kind === "gradingRubric" ? "회차 공통 배점표" : "회차 공통 채점평") + "</h3>" +
      '<p class="text-[10px] text-slate-400">' + (sourcePages.length ? "출처 p." + sourcePages.join(", ") : "출처 페이지 미확인") + warnHtml + "</p></div>" +
      '<div class="flex gap-1"><button onclick="CPLAStudyLibrary.selectShared(\'instructorFeedback\')" class="px-2 py-1 rounded-lg border border-slate-200 text-[10px] font-bold bg-white">채점평</button><button onclick="CPLAStudyLibrary.selectShared(\'gradingRubric\')" class="px-2 py-1 rounded-lg border border-slate-200 text-[10px] font-bold bg-white">배점표</button></div>' +
      "</div>" +
      '<div class="flex flex-wrap gap-1 mb-2">' + tabs + "</div>" +
      '<textarea id="lib-tab-text" oninput="CPLAStudyLibrary.onTextEdit(\'' + kind + '\',' + (sel.kind === "question" ? sel.no : "null") + ',this)" class="w-full h-56 md:h-72 p-3 rounded-xl border border-slate-200 bg-white text-[12px] leading-relaxed outline-none focus:ring-1 focus:ring-emerald-400 resize-y" placeholder="이 자료가 비어 있습니다. 직접 입력할 수 있습니다.">' + esc(text) + "</textarea>" +
      '<div class="flex items-center justify-between mt-1"><span class="text-[10px] text-slate-400">원문 ' + (text || "").length + '자 · 고친 내용은 승인본으로 저장, 원문은 보존</span><span id="lib-tab-count" class="text-[10px] text-slate-400">' + (text || "").length + "자</span></div>" +
      scoreHtml +
      tailHtml +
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

  async function appendGapTo(start, end, target) {
    var r = S.review;
    if (!r || !r.drafts) return;
    var gap = r.documentText.slice(start, end).trim();
    if (!gap) return;
    if (target === "gradingRubric") {
      r.drafts.shared.gradingRubric = (r.drafts.shared.gradingRubric + "\n" + gap).trim();
      r.scoreVerify = verifyScoreTable(r);
    } else {
      r.drafts.shared.instructorFeedback = (r.drafts.shared.instructorFeedback + "\n" + gap).trim();
    }
    r.warnings = (r.warnings || []).map(function (w) {
      if (w.code === "segment_tail_suspect" && w.gap && w.gap.start === start) return { code: "segment_tail_handled", message: "구간 밖 배점 표기를 " + (target === "gradingRubric" ? "배점표" : "채점평") + " 끝에 직접 추가했습니다." };
      return w;
    });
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
        q.question = (q.question + "\n" + gap).trim();
        markFieldEdited(q, "question");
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
      rec.gradingRubric = {
        text: tbText,
        originalText: CORE.originalCopyFor(tbText, tbOrig),
        edited: tbText !== tbOrig,
        approved: true,
        chars: tbText.length,
        verify: r.scoreVerify || null,
        warnings: (r.scoreVerify && r.scoreVerify.warnings) || [],
      };
      rec.figureNotes = (r.visuals || []).filter(function (v) { return v.accepted; });
      rec.warnings = (r.warnings || []).slice(0, 20);
      rec.commonText = keptOtherText(r) || undefined; // 공통 지문으로 유지한 미배정 구간(H7, §8.6)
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
      await STORE.saveSession(uid(), { materialId: draftKey(r.materialId, r.roundId), roundId: r.roundId, sourceMaterialId: r.materialId, drafts: r.drafts, updatedAt: nowIso(), status: "review" }).catch(function () {});
    } catch (e) {}
  }

  // ---------------------------------------------------------------- STEP 4 · 등록

  async function goStep4() {
    var r = S.review;
    if (!r || !r.drafts) return;
    if (!(r.drafts.questions || []).length) return showError("등록할 문항이 없습니다.");
    r.step4 = {
      include: (r.drafts.questions || []).map(function () { return true; }),
      selection: { modelAnswer: true, instructorFeedback: true, gradingRubric: true },
    };
    await persistDrafts(r);
    S.wizard.step = 4;
    renderStep4();
  }

  function toggleInclude(i) {
    var r = S.review;
    if (!r || !r.step4) return;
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
      gradingRubric: { text: String(shared.gradingRubric || "").trim(), originalText: CORE.originalCopyFor(String(shared.gradingRubric || "").trim(), String(shared.originalGradingRubric || "").trim()), approved: true, edited: String(shared.gradingRubric || "").trim() !== String(shared.originalGradingRubric || "").trim(), verify: r.scoreVerify || null, warnings: (r.scoreVerify && r.scoreVerify.warnings) || [] },
      figureNotes: (r.visuals || []).filter(function (v) { return v.accepted; }),
      segments: (r.segments || []).map(function (s) { return { type: s.type, questionNo: s.questionNo, start: s.start, end: s.end, page: s.page, chars: s.chars, anchorsVerified: s.anchorsVerified !== false }; }),
      warnings: (r.warnings || []).slice(0, 20),
      aiUsage: r.aiUsage,
      commonText: keptOtherText(r) || undefined, // 공통 지문으로 유지한 미배정 구간(H7, §8.6)
    };
    var questions = (r.drafts.questions || [])
      .map(function (q, i) {
        if (r.step4 && r.step4.include[i] === false) return null;
        var qFeedback = String(q.instructorFeedback || "").trim();
        var qScore = String(q.gradingRubric || "").trim();
        var qVerify = qScore ? verifyForQuestion(r, q, "gradingRubric") : null;
        return {
          id: "lib_" + r.roundId + "_q" + q.questionNo + "_" + Date.now().toString(36),
          subject: m.subject,
          question: q.question,
          rubric: q.modelAnswer,
          sourceMaterialId: r.materialId,
          sourceRoundId: r.roundId,
          sourceQuestionId: r.roundId + "#q" + q.questionNo,
          sourceQuestionNo: q.questionNo,
          originalMaxScore: q.originalMaxScore == null ? null : q.originalMaxScore,
          instructorFeedback: qFeedback,
          gradingRubric: qScore || undefined, // 문항 전용 강사 배점표(H1) — 비어 있으면 저장하지 않는다
          materialLink: {
            modelAnswer: !!(r.step4 && r.step4.selection.modelAnswer) && !!q.modelAnswer,
            instructorFeedback: !!(r.step4 && r.step4.selection.instructorFeedback) && (hasSharedFeedback || !!qFeedback),
            gradingRubric: !!(r.step4 && r.step4.selection.gradingRubric) && (hasScoreTable || !!qScore),
          },
          scoreTableVerify: qVerify ? { warnings: (qVerify.warnings || []).map(function (w) { return w.message || String(w); }), statedTotal: qVerify.statedTotal } : null,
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
    var rows = (r.drafts.questions || [])
      .map(function (q, i) {
        var on = r.step4.include[i] !== false;
        return (
          '<li class="p-3 rounded-xl border ' + (on ? "border-emerald-200 bg-emerald-50/40" : "border-slate-200 bg-white") + '">' +
          '<label class="flex items-start gap-2 cursor-pointer">' +
          '<input type="checkbox" ' + (on ? "checked" : "") + ' onchange="CPLAStudyLibrary.toggleInclude(' + i + ')" class="mt-1">' +
          "<div class=\"min-w-0\">" +
          '<p class="text-[12px] font-extrabold text-slate-800">제' + q.questionNo + "문" + (q.originalMaxScore ? " · 원문 배점 " + q.originalMaxScore + "점" : "") + "</p>" +
          '<p class="text-[11px] text-slate-500 truncate">' + esc((q.question || "").slice(0, 120)) + "</p>" +
          '<p class="text-[10px] text-slate-400 mt-0.5">문제 ' + (q.question || "").length + "자 · 모범답안 " + (q.modelAnswer || "").length + "자" + (q.edited ? " · 직접 수정함" : "") + "</p>" +
          "</div></label></li>"
        );
      })
      .join("");
    var notices = [];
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
      selectionRow("modelAnswer", "모범답안", !!String(r.drafts.shared.originalInstructorFeedback || "").length || true, (r.drafts.questions[0] || {}).modelAnswer, sel.modelAnswer) +
      selectionRow("instructorFeedback", "강사 채점평", !!String(r.drafts.shared.instructorFeedback || "").trim(), r.drafts.shared.instructorFeedback, sel.instructorFeedback) +
      selectionRow("gradingRubric", "강사 배점표", !!String(r.drafts.shared.gradingRubric || "").trim(), r.drafts.shared.gradingRubric, sel.gradingRubric) +
      "</div>" +
      '<p class="text-[10px] text-slate-400 mt-2">' + esc(CORE.MATERIAL_NOTICE) + "</p>" +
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

  function selectionRow(key, label, available, text, applied) {
    return (
      '<label class="flex items-center justify-between gap-2 p-2 rounded-lg border border-slate-200 ' + (available ? "bg-white" : "bg-slate-50") + '">' +
      '<span class="text-[11px] font-bold text-slate-700">' + esc(label) + " " + (available ? '<span class="text-[10px] text-slate-400">' + String(text || "").length + "자</span>" : '<span class="text-[10px] text-rose-500 font-bold">미등록</span>') + "</span>" +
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
    var payload = buildRegistrationPayload();
    if (!payload.questions.length) return showError("등록할 문항을 하나 이상 선택해 주세요.");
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
      }
    } catch (e) {
      showError("등록 중 오류: " + (e.message || e));
    } finally {
      setBusy(null);
    }
  }

  function goExam() {
    var r = S.review;
    var subject = r && r.material ? r.material.subject : "";
    closeWizardSilently();
    if (typeof root.navigate === "function") root.navigate("exam");
    if (subject && el("exam-subject")) {
      el("exam-subject").value = subject;
      if (typeof root.updateExamQList === "function") root.updateExamQList();
    }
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
  if (typeof root.addEventListener === "function") root.addEventListener("cpla-scope-changed", onScopeChanged);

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
    assignOtherSegment: assignOtherSegment,
    viewerStep: viewerStep,
    viewerZoom: viewerZoom,
    jumpToPage: jumpToPage,
    goStep4: goStep4,
    backStep3: backStep3,
    toggleInclude: toggleInclude,
    toggleStep4Selection: toggleStep4Selection,
    registerRound: registerRound,
    goExam: goExam,
    hideError: clearError,
    _state: S,
  };

  root.CPLAStudyLibrary = L;
})(typeof window !== "undefined" ? window : globalThis);
