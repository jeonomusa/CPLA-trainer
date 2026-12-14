/**
 * CPLA 트레이너 2단계 투트랙 채점 파이프라인 (프론트엔드 오케스트레이터)
 * - 1단계: /api/check-rubric (트랙 A: 쟁점·판례 대조) + /api/verify-law (트랙 B: 법제처 MCP 조문·숫자 대조) 병렬 실행
 * - 2단계: /api/grade-answer (최종 채점, 120초 중복 레거시 재시도 제거)
 * - 채점 결과 화면에 사전 검증 리포트(쟁점·판례 체크리스트 + 틀린 조문 표시 + 사용 모델 배지) 렌더링
 */
(function () {
  // app.js의 runAiButtonAction이 채점 중 0.5초마다 자체 문구로 #loading-text를 덮어쓴다.
  // 단계 문구(1/2단계 → 2/2단계)가 화면에 보이도록, 채점이 끝날 때까지 문구를 되살린다.
  let gradeStageText = "";
  let gradeStageKeeper = null;

  function setLoadingOverlayText(text) {
    if (!text) return;
    gradeStageText = String(text);
    const el = document.getElementById("loading-text");
    if (el) el.textContent = gradeStageText;
    if (gradeStageKeeper) return;
    gradeStageKeeper = setInterval(() => {
      const t = document.getElementById("loading-text");
      if (t && gradeStageText && t.textContent !== gradeStageText) {
        t.textContent = gradeStageText;
      }
    }, 200);
  }

  function clearLoadingStageKeeper() {
    gradeStageText = "";
    if (gradeStageKeeper) {
      clearInterval(gradeStageKeeper);
      gradeStageKeeper = null;
    }
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  async function postJsonSafe(url, payload, fallbackObj) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) return fallbackObj;
      return data;
    } catch {
      return fallbackObj;
    }
  }

  // 기존 gradeAnswerViaServer를 2단계 투트랙 파이프라인으로 교체
  window.gradeAnswerViaServer = async function gradeAnswerTwoTrack(body) {
    const subject = String(body?.subject || "").trim();
    const question = String(body?.question || "").trim();
    const rubric = String(body?.rubric || "").trim();
    const fullAnswer = String(body?.fullAnswer || "").trim();

    setLoadingOverlayText(
      "1/2단계: 쟁점·판례 기준표 대조 및 법제처 원문 조문 검증 중...",
    );

    const [rubricCheck, lawVerification] = await Promise.all([
      postJsonSafe(
        "/api/precheck?track=rubric",
        { subject, question, rubric, fullAnswer },
        {
          checked: false,
          skipped: true,
          skipReason: "client_fetch_error",
          summary: "사전 기준표 대조를 건너뛰고 최종 채점으로 진행합니다.",
          items: [],
          missingIssues: [],
          missingPrecedents: [],
        },
      ),
      postJsonSafe(
        "/api/precheck?track=law",
        { subject, question, fullAnswer },
        {
          ok: false,
          checked: false,
          skipped: true,
          skipReason: "client_fetch_error",
          items: [],
          errorCount: 0,
          validCount: 0,
          rawReport: "",
        },
      ),
    ]);

    const lawNote = lawVerification?.checked
      ? lawVerification.errorCount > 0
        ? `조문 오류 ${lawVerification.errorCount}건 감지`
        : "조문 원문 대조 완료"
      : "조문 대조 생략";

    setLoadingOverlayText(
      `2/2단계: 사전 검증 완료(${lawNote}) · 최종 점수 및 피드백 생성 중...`,
    );

    try {
      const res = await fetch("/api/grade-answer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject,
          question,
          rubric,
          fullAnswer,
          rubricCheck,
          lawVerification,
        }),
      });

      let data = null;
      try {
        data = await res.json();
      } catch {}

      if (!res.ok) {
        const msg =
          (data && data.message) ||
          (res.status === 504
            ? "채점 서버 응답 시간이 초과되었습니다. 작성하신 답안은 그대로 남아 있으니 잠시 후 다시 시도해 주세요."
            : `채점 서버 오류 (HTTP ${res.status})`);
        const err = new Error(msg);
        err.httpStatus = res.status;
        throw err;
      }

      return {
        ...data,
        rubricCheck: data?.rubricCheck || rubricCheck,
        lawVerification: data?.lawVerification || lawVerification,
      };
    } finally {
      clearLoadingStageKeeper();
    }
  }; 

  function statusBadge(status) {
    const map = {
      matched: ["충족", "bg-emerald-100 text-emerald-700"],
      partial: ["부분", "bg-amber-100 text-amber-700"],
      missing: ["누락", "bg-rose-100 text-rose-700"],
      incorrect: ["오류", "bg-rose-100 text-rose-700"],
      valid: ["일치", "bg-emerald-100 text-emerald-700"],
      warning: ["확인", "bg-amber-100 text-amber-700"],
      error: ["틀림/미존재", "bg-rose-100 text-rose-700"],
    };
    const [label, cls] = map[status] || [status || "-", "bg-gray-100 text-gray-600"];
    return `<span class="inline-block px-2 py-0.5 rounded-full text-[11px] font-bold ${cls}">${escapeHtml(label)}</span>`;
  }

  function renderPrecheckPanel(fb) {
    const feedbackEl = document.getElementById("res-feedback");
    if (!feedbackEl || !feedbackEl.parentNode) return;

    let panel = document.getElementById("res-precheck-panel");
    if (!panel) {
      panel = document.createElement("div");
      panel.id = "res-precheck-panel";
      panel.className = "mt-4 space-y-3 text-left";
      feedbackEl.parentNode.insertBefore(panel, feedbackEl.nextSibling);
    }

    const rc = fb?.rubricCheck;
    const lv = fb?.lawVerification;
    if (!rc && !lv && !fb?.usedModel) {
      panel.innerHTML = "";
      return;
    }

    const modelHtml = fb?.usedModel
      ? `<div class="text-[11px] text-slate-400 flex flex-wrap items-center gap-2">
          <span>채점 모델: <strong class="text-slate-600">${escapeHtml(fb.usedModel)}</strong></span>
          ${fb.fallbackUsed ? '<span class="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 font-semibold">폴백 자동 전환</span>' : ""}
          ${typeof fb.elapsedMs === "number" ? `<span>(${(fb.elapsedMs / 1000).toFixed(1)}초)</span>` : ""}
        </div>`
      : "";

    let rubricHtml = "";
    if (rc) {
      const itemsHtml =
        Array.isArray(rc.items) && rc.items.length > 0
          ? `<ul class="mt-2 space-y-1.5 text-xs text-slate-700">
              ${rc.items
                .map(
                  (it) =>
                    `<li class="flex items-start gap-2">
                      <span class="shrink-0 mt-0.5">${statusBadge(it.status)}</span>
                      <span><strong>${escapeHtml(it.title)}</strong> — ${escapeHtml(it.note)}</span>
                    </li>`,
                )
                .join("")}
            </ul>`
          : `<p class="mt-1 text-xs text-slate-500">${escapeHtml(rc.summary || "기준표 대조 생략")}</p>`;
      rubricHtml = `<div class="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
        <div class="text-xs font-extrabold text-slate-700">1단계 · 트랙 A: 쟁점 및 판례 법리 대조</div>
        ${itemsHtml}
      </div>`;
    }

    let lawHtml = "";
    if (lv) {
      let bodyHtml = "";
      if (lv.checked && Array.isArray(lv.items) && lv.items.length > 0) {
        bodyHtml = `<ul class="mt-2 space-y-1.5 text-xs text-slate-700">
          ${lv.items
            .map(
              (it) =>
                `<li class="flex items-start gap-2">
                  <span class="shrink-0 mt-0.5">${statusBadge(it.status)}</span>
                  <span><strong>${escapeHtml(it.citation)}</strong> — ${escapeHtml(it.detail)}</span>
                </li>`,
            )
            .join("")}
        </ul>`;
      } else if (lv.checked && lv.rawReport) {
        bodyHtml = `<pre class="mt-2 text-xs text-slate-600 whitespace-pre-wrap font-sans">${escapeHtml(lv.rawReport)}</pre>`;
      } else {
        const msg =
          lv.skipReason === "no_law_citations_found"
            ? "답안에 법령 조문 인용이 감지되지 않아 원문 대조를 생략했습니다."
            : "법제처 원문 자동 대조가 일시 생략되었습니다.";
        bodyHtml = `<p class="mt-1 text-xs text-slate-500">${escapeHtml(msg)}</p>`;
      }
      lawHtml = `<div class="p-3.5 rounded-xl bg-indigo-50/60 border border-indigo-100">
        <div class="text-xs font-extrabold text-indigo-800">1단계 · 트랙 B: 법제처 MCP 조문·숫자 원문 대조</div>
        ${bodyHtml}
      </div>`;
    }

    panel.innerHTML = `${modelHtml}${rubricHtml}${lawHtml}`;
  }

  // 기존 renderExamResult 래핑하여 사전 검증 리포트 패널 표시
  const origRenderExamResult = window.renderExamResult;
  if (typeof origRenderExamResult === "function") {
    window.renderExamResult = function wrappedRenderExamResult(data) {
      origRenderExamResult.call(this, data);
      renderPrecheckPanel(data?.feedback || {});
    };
  }
})();
