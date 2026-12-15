/**
 * CPLA 트레이너 2단계 투트랙 채점 파이프라인 (프론트엔드 오케스트레이터)
 * - 1단계: /api/precheck?track=rubric (트랙 A: 쟁점·판례 대조) + /api/precheck?track=law (트랙 B: 법제처 MCP 조문·숫자 대조) 병렬 실행
 * - 2단계: /api/grade-answer (최종 채점)
 * - 채점 중에는 window.__cplaPipelineStatusActive = true 로 로딩 문구를 파이프라인이 소유
 *   (app.js runAiButtonAction 타이머가 #loading-text를 덮지 않게 함)
 * - 단계별 소요시간을 결과 화면과 console(`[CPLA-TIMING]`)에 출력
 * - 채점 결과 화면에 사전 검증 리포트(쟁점·판례 체크리스트 + 틀린 조문 표시 + 사용 모델/소요시간) 렌더링,
 *   신규 채점(groundingReasonType: rubric_and_law_mcp | question_only)에서는 구 플래시카드 근거 UI를 숨김
 */
(function () {
  // 인사노무관리 등 경영학 계열 과목 판별 — api/_subject.js와 같은 식을 쓴다(프론트는 ESM import 불가).
  const NON_LAW_SUBJECT_RE = /인사노무|경영조직|노동경제/;
  function isNonLawSubject(subject) {
    return NON_LAW_SUBJECT_RE.test(String(subject || ""));
  }

  function setLoadingOverlayText(text) {
    if (!text) return;
    window.__cplaPipelineStatus = String(text);
    const el = document.getElementById("loading-text");
    if (el) el.textContent = String(text);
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

  function secs(ms) {
    return `${(Math.max(0, ms) / 1000).toFixed(1)}초`;
  }

  // 기존 gradeAnswerViaServer를 2단계 투트랙 파이프라인으로 교체
  window.gradeAnswerViaServer = async function gradeAnswerTwoTrack(body) {
    const subject = String(body?.subject || "").trim();
    const question = String(body?.question || "").trim();
    const rubric = String(body?.rubric || "").trim();
    const fullAnswer = String(body?.fullAnswer || "").trim();

    const startedAt = Date.now();
    const nonLawSubject = isNonLawSubject(subject);
    window.__cplaPipelineStatusActive = true;

    setLoadingOverlayText(
      nonLawSubject
        ? "1/2단계: 쟁점·이론·제도 기준표 대조 중..."
        : "1/2단계: 쟁점·판례 기준표 대조 및 법제처 원문 조문 검증 중...",
    );

    try {
      let trackAMs = 0;
      let trackBMs = 0;

      const [rubricCheck, lawVerification] = await Promise.all([
        (async () => {
          const s = Date.now();
          const out = await postJsonSafe(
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
          );
          trackAMs = Date.now() - s;
          return out;
        })(),
        (async () => {
          const s = Date.now();
          // 경영학 계열 과목은 법제처 조문 대조 대상이 아니므로 호출하지 않고 바로 건너뛴다.
          if (nonLawSubject) {
            trackBMs = 0;
            return {
              ok: true,
              checked: false,
              skipped: true,
              skipReason: "non_law_subject",
              items: [],
              errorCount: 0,
              validCount: 0,
              rawReport: "",
            };
          }
          const out = await postJsonSafe(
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
          );
          trackBMs = Date.now() - s;
          return out;
        })(),
      ]);

      const stage1ParallelMs = Date.now() - startedAt;

      const lawNote = lawVerification?.checked
        ? lawVerification.errorCount > 0
          ? `조문 오류 ${lawVerification.errorCount}건 감지`
          : "조문 원문 대조 완료"
        : lawVerification?.skipReason === "non_law_subject"
          ? "법령 대조 생략(경영학 과목)"
          : "조문 대조 생략";

      setLoadingOverlayText(
        `2/2단계: 사전 검증 완료(${lawNote}) · 최종 점수 및 피드백 생성 중...`,
      );

      const stage2Start = Date.now();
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
      const stage2Ms = Date.now() - stage2Start;

      let data = null;
      try {
        data = await res.json();
      } catch {}

      if (!res.ok) {
        const msg =
          (data && data.message) ||
          (res.status === 504
            ? "채점 서버 응답 시간이 초과되었습니다. 작성하신 답안은 그대로 남아 있으니 잠시 후 다시 시도해 주세요."
            : res.status === 503
              ? "AI 서버가 일시적으로 혼잡합니다. 답안은 유지되어 있으니 잠시 후 다시 제출해 주세요."
              : `채점 서버 오류 (HTTP ${res.status})`);
        const err = new Error(msg);
        err.httpStatus = res.status;
        throw err;
      }

      const timing = {
        trackAMs,
        trackBMs,
        stage1ParallelMs,
        stage2Ms,
        totalMs: Date.now() - startedAt,
        usedModel: data?.usedModel || null,
        fallbackUsed: data?.fallbackUsed === true,
        trackAUsedModel: rubricCheck?.usedModel || null,
        stage1Skip: {
          rubric: rubricCheck?.checked === false ? rubricCheck?.skipReason || "skipped" : "",
          law: lawVerification?.checked === false ? lawVerification?.skipReason || "skipped" : "",
        },
        attempts: data?.attempts || null,
      };
      try {
        console.log("[CPLA-TIMING] " + JSON.stringify(timing));
      } catch {}

      return {
        ...data,
        rubricCheck: data?.rubricCheck || rubricCheck,
        lawVerification: data?.lawVerification || lawVerification,
        pipelineTiming: timing,
      };
    } finally {
      window.__cplaPipelineStatusActive = false;
      window.__cplaPipelineStatus = "";
    }
  };

  function statusBadge(status, noise) {
    // 좌측 상태 배지는 고정 최소 폭(44px)으로 두어 우측 텍스트 시작선을 세로로 맞춘다.
    if (noise) {
      return `<span class="inline-flex items-center justify-center min-w-[44px] text-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-500">참고</span>`;
    }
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
    return `<span class="inline-flex items-center justify-center min-w-[44px] text-center px-2 py-0.5 rounded-full text-[11px] font-bold ${cls}">${escapeHtml(label)}</span>`;
  }

  /** 상단 메타 줄 — 캡션 한 줄 + `채점 상세 정보` 토글(모델·단계별 소요시간). */
  function renderMetaLine(fb, tm) {
    const captionEl = document.getElementById("res-meta-caption");
    const detailsEl = document.getElementById("res-meta-details");
    const detailsBody = document.getElementById("res-meta-details-body");

    const totalMs = typeof tm?.totalMs === "number" ? tm.totalMs : null;
    // 헤더 우측 한 줄: `22.7초 · 채점 상세 정보 ▾` — 소요시간만 앞에 붙인다.
    const caption = totalMs !== null ? secs(totalMs) : "";

    if (captionEl) {
      captionEl.textContent = caption;
      captionEl.classList.toggle("hidden", !caption);
    }
    const sepEl = document.getElementById("res-meta-sep");
    if (sepEl) sepEl.classList.toggle("hidden", !caption);

    const rows = [];
    if (fb?.usedModel) {
      const fallback = fb.fallbackUsed
        ? ' <span class="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 font-semibold">폴백 자동 전환</span>'
        : "";
      const server =
        typeof fb.elapsedMs === "number"
          ? `<span class="text-slate-400">(서버 ${secs(fb.elapsedMs)})</span>`
          : "";
      rows.push(
        `<div>채점 모델 <strong class="text-slate-600 font-bold">${escapeHtml(fb.usedModel)}</strong>${fallback} ${server}</div>`,
      );
    }
    if (tm) {
      const parts = [];
      if (typeof tm.trackAMs === "number") parts.push(`기준표 ${secs(tm.trackAMs)}`);
      if (typeof tm.trackBMs === "number" && tm.trackBMs > 0) parts.push(`법령 ${secs(tm.trackBMs)}`);
      if (typeof tm.stage2Ms === "number") parts.push(`최종 채점 ${secs(tm.stage2Ms)}`);
      if (parts.length) rows.push(`<div>${escapeHtml(parts.join(" · "))}</div>`);
      if (typeof tm.stage1ParallelMs === "number") {
        rows.push(`<div class="text-slate-400">1단계 병렬 ${escapeHtml(secs(tm.stage1ParallelMs))}</div>`);
      }
    }

    if (detailsBody) detailsBody.innerHTML = rows.join("");
    if (detailsEl) detailsEl.classList.toggle("hidden", rows.length === 0);
  }

  function renderPrecheckPanel(fb, subject) {
    const panel = document.getElementById("res-precheck-panel");
    if (!panel) return;
    const nonLawSubject = isNonLawSubject(subject);

    const rc = fb?.rubricCheck;
    const lv = fb?.lawVerification;
    const tm = fb?.pipelineTiming;
    renderMetaLine(fb, tm);
    if (!rc && !lv && !fb?.usedModel && !tm) {
      panel.innerHTML = "";
      return;
    }

    const deductions = Array.isArray(fb?.deductions) ? fb.deductions : [];
    const deductionHtml =
      deductions.length > 0
        ? `<div class="w-full rounded-2xl border border-rose-100 bg-rose-50/50 p-5 md:p-6 shadow-sm">
            <div class="text-[15px] font-bold text-rose-800">감점 포인트</div>
            <ul class="mt-3 list-disc pl-5 text-[12px] md:text-[13px] text-slate-700 space-y-2.5 leading-relaxed">${deductions
              .map((d) => `<li>${escapeHtml(String(d))}</li>`)
              .join("")}</ul>
          </div>`
        : "";

    let rubricHtml = "";
    if (rc) {
      const itemsHtml =
        Array.isArray(rc.items) && rc.items.length > 0
          ? `<ul class="mt-3 space-y-2.5 text-[12px] md:text-[13px] text-slate-700 leading-relaxed">
              ${rc.items
                .map(
                  (it) =>
                    `<li class="flex items-start gap-2.5">
                      <span class="shrink-0 mt-0.5">${statusBadge(it.status)}</span>
                      <span class="min-w-0"><strong>${escapeHtml(it.title)}</strong> — ${escapeHtml(it.note)}</span>
                    </li>`,
                )
                .join("")}
            </ul>`
          : `<p class="mt-2 text-[12px] md:text-[13px] text-slate-500 leading-relaxed">${escapeHtml(rc.summary || "기준표 대조 생략")}</p>`;
      rubricHtml = `<div class="w-full rounded-2xl border border-slate-200 bg-white p-5 md:p-6 shadow-sm">
        <div class="text-[15px] font-bold text-slate-800">${
          nonLawSubject ? "쟁점 · 이론 핵심 체크" : "쟁점 · 판례 핵심 체크"
        }</div>
        ${itemsHtml}
      </div>`;
    }

    let lawHtml = "";
    if (lv) {
      const nonLawSkip = lv.skipReason === "non_law_subject";
      let bodyHtml = "";
      if (lv.checked && Array.isArray(lv.items) && lv.items.length > 0) {
        bodyHtml = `<ul class="mt-3 space-y-2.5 text-[12px] md:text-[13px] text-slate-700 leading-relaxed">
          ${lv.items
            .map(
              (it) =>
                `<li class="flex items-start gap-2.5">
                  <span class="shrink-0 mt-0.5">${statusBadge(it.status, it.noise)}</span>
                  <span class="min-w-0"><strong>${escapeHtml(it.citation)}</strong> — ${escapeHtml(it.detail)}</span>
                </li>`,
            )
            .join("")}
        </ul>`;
      } else if (lv.checked && lv.rawReport) {
        bodyHtml = `<pre class="mt-3 text-[12px] md:text-[13px] leading-relaxed text-slate-600 whitespace-pre-wrap font-sans">${escapeHtml(lv.rawReport)}</pre>`;
      } else if (nonLawSkip) {
        bodyHtml = `<p class="mt-2 text-[12px] md:text-[13px] leading-relaxed text-slate-500">인사노무관리 등 경영학 계열 과목은 법령 조문 대조를 하지 않습니다. 이론·학자·모형·인사제도와 사례 적용으로 채점합니다.</p>`;
      } else {
        const msg =
          lv.skipReason === "no_law_citations_found"
            ? "답안에 법령 조문 인용이 감지되지 않아 원문 대조를 생략했습니다."
            : "법제처 원문 자동 대조가 일시 생략되었습니다.";
        bodyHtml = `<p class="mt-2 text-[12px] md:text-[13px] leading-relaxed text-slate-500">${escapeHtml(msg)}</p>`;
      }
      // 인사노무관리 등 경영학 계열은 "법령 대조 생략" 박스 자체를 화면에서 감춘다.
      lawHtml = nonLawSkip
        ? ""
        : `<div class="w-full rounded-2xl border border-indigo-100 bg-indigo-50/40 p-5 md:p-6 shadow-sm">
        <div class="text-[15px] font-bold text-indigo-800">인용 법령 정확도 검증</div>
        ${bodyHtml}
      </div>`;
    }

    panel.innerHTML = `${deductionHtml}${rubricHtml}${lawHtml}`;
  }

  // 신규 채점 결과는 구(舊) 플래시카드 근거 UI를 숨기고 사전 검증 패널만 남긴다.
  const NEW_GROUNDING_TYPES = ["rubric_and_law_mcp", "question_only"];

  function hideLegacyGroundingUi() {
    [
      "res-grounding-banner",
      "res-grounding-actions",
      "res-grounding-action-banner",
      "res-grounding-action-buttons",
      "res-grade-grounding-row",
      "res-grounding-used-wrap",
      "res-grounding-debug",
    ].forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.classList.add("hidden");
      el.innerHTML = "";
    });
  }

  // 기존 renderExamResult 래핑하여 사전 검증 리포트 패널 표시
  const origRenderExamResult = window.renderExamResult;
  if (typeof origRenderExamResult === "function") {
    window.renderExamResult = function wrappedRenderExamResult(data) {
      origRenderExamResult.call(this, data);
      const fb = data?.feedback || {};
      if (NEW_GROUNDING_TYPES.includes(fb.groundingReasonType)) {
        hideLegacyGroundingUi();
      }
      renderPrecheckPanel(fb, data?.subject);
    };
  }
})();
