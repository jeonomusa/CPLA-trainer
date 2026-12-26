    const AG = window.CPLAAccountGuard;
    // 2D 응시 기록 저장소(기록 문서·월 색인)와 분할 규칙. 없으면 기존 db.history만 쓴다.
    const ATTEMPTS = window.CPLAAttemptStore || null;
    const SPLIT = window.CPLAStorageSplit || null;
    // 2E 학습자료 회차 저장소. 메모리 db에는 기존 자료 + 분리 자료를 합친 뷰가 있고, 본문서·localStorage에는 getAppDB()(분리 자료 제외)만 쓴다.
    const LIBRARY = window.CPLALibraryStore || null;
    const libraryNoticeShown = new Set(); // 학습자료 충돌·용량·저장 실패 안내는 회차·상태마다 한 번만(범위가 바뀌면 다시)
    const DEFAULT_DB = () => ({ history: [], questions: [], flashcards: [], outlines: [], lastStudyDate: null, streak: 0, maxStreak: 0, studyLog: {} });
    let db = DEFAULT_DB();

    // 동기화 대기·완료·실패·용량 초과·확인 필요 상태를 모든 화면의 헤더에 표시한다(§5.8, H8). 로그인하지 않았거나(local_only) 상태를 모르면(unknown) 숨긴다.
    // conflict(누르면 해결 선택)와 failed(누르면 다시 시도)는 배지가 버튼이다.
    const SYNC_BADGE_STYLES = {
      pending: ['bg-amber-50 text-amber-700 border border-amber-200', '동기화 대기'],
      synced: ['bg-emerald-50 text-emerald-700 border border-emerald-200', '클라우드 동기화 완료'],
      failed: ['bg-rose-50 text-rose-700 border border-rose-200', '클라우드 동기화 실패'],
      too_large: ['bg-rose-50 text-rose-700 border border-rose-200', '저장 용량 초과 · 동기화 중단'],
      conflict: ['bg-orange-50 text-orange-700 border border-orange-300', '동기화 확인 필요'],
    };
    function syncBadgeTitle(d) {
      const err = d.lastError ? ' (' + String(d.lastError) + ')' : '';
      switch (d.state) {
        case 'pending': return d.pendingReason === 'first_sync'
          ? '클라우드 상태를 확인하는 중입니다. 이 기기에 저장한 변경은 확인이 끝나면 올립니다.'
          : '서버 응답을 기다리는 중이거나 아직 올리지 못한 변경이 있습니다. 이 기기에는 저장되어 있습니다.';
        case 'synced': return '서버에 저장된 것을 확인했습니다.';
        case 'failed': return '클라우드에 올리지 못했습니다' + err + '. 이 기기에는 저장되어 있습니다. 누르면 다시 시도합니다.';
        case 'too_large': return '데이터가 클라우드 저장 한도를 넘어 동기화를 멈췄습니다. 이 기기에는 저장되어 있습니다.';
        case 'conflict': return '이 기기의 변경과 다른 기기의 변경이 모두 있어 업로드를 멈췄습니다. 누르면 어느 쪽을 쓸지 선택합니다.';
        default: return '';
      }
    }
    function renderSyncStatusBadge(detail) {
      const el = document.getElementById('header-sync-status');
      if (!el) return;
      const d = detail || (window.CPLACloudStatus || {});
      const entry = SYNC_BADGE_STYLES[d.state];
      if (!entry) { el.classList.add('hidden'); el.textContent = ''; el.removeAttribute('role'); el.removeAttribute('tabindex'); return; }
      const actionable = d.state === 'conflict' || d.state === 'failed';
      el.className = 'shrink-0 text-[10px] font-bold px-3 py-1.5 rounded-full transition-colors ' + entry[0] + (actionable ? ' cursor-pointer' : '');
      el.textContent = entry[1];
      el.title = syncBadgeTitle(d);
      el.setAttribute('role', actionable ? 'button' : 'status');
      if (actionable) el.tabIndex = 0; else el.removeAttribute('tabindex');
    }
    window.addEventListener('cpla-cloud-status', (e) => renderSyncStatusBadge(e && e.detail));
    function onSyncBadgeActivate() {
      const st = (window.CPLACloudStatus || {}).state;
      if (st === 'conflict') openConflictDialog();
      else if (st === 'failed' && window.CPLASync) window.CPLASync.retry();
    }
    document.addEventListener('click', (e) => { if (e.target && e.target.closest && e.target.closest('#header-sync-status')) onSyncBadgeActivate(); });
    document.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.id === 'header-sync-status') { e.preventDefault(); onSyncBadgeActivate(); }
    });
    let editingFcId = null; let editingOutlineId = null; let editingExamId = null; let chartInstances = {};
    let editingExamBase = null; // 2E: 문제 수정 화면을 연 때의 회차 판(LIBRARY.baseToken)

    /* ===== 계정 범위(2C, 작업 8.3) =====
       메모리 앱 DB는 한 범위(local 또는 로그인 계정)의 데이터만 담는다. 저장 키는 cpla_db_v5:{scope}이고, 이전 버전의 공용 키(nomusa_db_v4)는 어느 범위로도 자동으로 불러오지 않는다(사용자 동작으로만 내보내기·가져오기·정리, 아래 "이전 버전 공용 데이터").
       인증 결과(또는 5초 시간 초과)가 나오기 전에는 어떤 범위도 열지 않는다. 범위 전환 순서는 applyScope 한 곳에 있다.
       판단 규칙(키·세대·해시 비교)은 js/account-guard.js, 클라우드 연결은 js/firebase.js가 맡는다. */
    let appPhase = 'waiting';          // 'waiting' → 'ready' | 'local_timeout' → 'ready'
    let appScope = null;               // 메모리 DB가 속한 범위('local' | 정리된 uid). 열기 전에는 null
    let appScopeUid = null;            // 원래 uid(로그인) 또는 null
    let appScopeReady = false;
    let scopeSwitching = false;        // 인증 변경~데이터 교체 사이(계약 C3). 이 동안 saveDB는 쓰지 않는다.
    let authGuard = AG.makeGuard();    // 인증 세대. 계정이 바뀔 때마다(같은 uid 재로그인 포함) 증가한다.
    let scopeGeneration = NaN;         // 메모리 DB를 불러온 때의 인증 세대
    let dbRev = 0;                     // 메모리 DB가 바뀔 때마다 증가(해시 계산 중 변경 감지용)
    let resetFrozen = false;           // 2F-2 초기화 진행 중: saveDB가 쓰지 않는다(지운 키를 다시 만들지 않게, 백업 뒤 변경이 끼어들지 않게)
    const authWaitStartedAt = Date.now();

    /** 인증 확인 중 화면. 이 동안은 클릭이 막혀 저장·수정이 일어나지 않는다. */
    function setScopeLoading(on) {
      let el = document.getElementById('scope-loading');
      if (!on) { if (el) el.remove(); return; }
      if (el || !document.body) return;
      el = document.createElement('div');
      el.id = 'scope-loading';
      el.setAttribute('role', 'status');
      el.style.cssText = 'position:fixed;inset:0;z-index:9000;display:flex;align-items:center;justify-content:center;background:rgba(248,250,252,.94);font-weight:800;color:#475569;font-size:14px';
      el.textContent = '불러오는 중…';
      document.body.appendChild(el);
    }

    function showScopeNotice(text) {
      hideScopeNotice();
      if (!document.body) return;
      const el = document.createElement('div');
      el.id = 'scope-notice';
      el.setAttribute('role', 'alert');
      el.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9500;display:flex;gap:12px;align-items:center;justify-content:center;padding:10px 16px;background:#fef3c7;color:#92400e;font-size:12px;font-weight:800';
      const msg = document.createElement('span');
      msg.textContent = text;
      const close = document.createElement('button');
      close.type = 'button';
      close.textContent = '닫기';
      close.style.cssText = 'font-weight:800;text-decoration:underline';
      close.onclick = hideScopeNotice;
      el.append(msg, close);
      document.body.appendChild(el);
    }
    function hideScopeNotice() { const el = document.getElementById('scope-notice'); if (el) el.remove(); }

    /** 이 범위의 저장 키에 데이터가 있는지. 첫 수신 판단의 localExists 입력이다. */
    function appScopeHasData() {
      if (!appScopeReady || appScope == null) return false;
      try { return localStorage.getItem(AG.dbKey(appScope)) != null; } catch (e) { return false; }
    }

    /** 기본값 + 이 범위의 저장 데이터. 읽을 수 없는 값은 지우지 않고 별도 키에 보존한다. */
    function loadScopeDb(scope) {
      let stored = null;
      try {
        const raw = localStorage.getItem(AG.dbKey(scope));
        if (raw) {
          try { stored = JSON.parse(raw); } catch (e) { try { localStorage.setItem(AG.dbKey(scope) + ':corrupt', raw); } catch (e2) {} }
        }
      } catch (e) {}
      return AG.buildScopeDb(DEFAULT_DB(), stored);
    }

    function appHashSubtle() { return (window.crypto && window.crypto.subtle) || null; }
    /** 앱 DB 값의 해시. 구버전 형식을 같은 모양으로 정규화한 뒤 계산하므로 메모리 DB와 클라우드 값이 같은 기준으로 비교된다. */
    function hashAppDb(value) { return AG.hashValue(AG.buildScopeDb(DEFAULT_DB(), value), appHashSubtle()); }

    /** 클라우드에서 받은 값으로 메모리 DB와 이 범위의 저장 키를 바꾼다(첫 수신 adopt_cloud, 이후 수신 adopt_cloud 전용). 업로드를 시작하지 않는다. */
    function replaceAppDB(cloudDb) {
      if (!appScopeReady || appScope == null) return false;
      db = AG.buildScopeDb(DEFAULT_DB(), cloudDb);
      mergeLibrary(db); // 본문서에는 분리 자료가 없다. 이 기기의 분리 자료를 다시 합친다(지우지 않는다).
      dbRev++;
      try { localStorage.setItem(AG.dbKey(appScope), JSON.stringify(getAppDB())); return true; } catch (e) {
        showMsg('클라우드에서 받은 데이터를 이 기기에 저장하지 못했습니다. 화면에는 반영되어 있습니다.');
        return false;
      }
    }

    function scopeLabel() {
      if (!appScopeUid) return '로컬 모드(로그인 없음)';
      const u = window.currentUser;
      return '로그인 계정' + (u && u.uid === appScopeUid && (u.displayName || u.email) ? ' (' + (u.displayName || u.email) + ')' : '');
    }

    /** 카드 관리 목록(#fc-list)이 열려 있으면 다시 그린다. renderDueFlashcards는 이 목록을 갱신하지 않는다. */
    function refreshOpenFcList() {
      const v = document.getElementById('fc-manager-view');
      if (v && !v.classList.contains('hidden')) renderFcList();
    }

    /** 현재 보이는 화면을 다시 그린다. 시험·결과 화면은 이전 범위의 상태이므로 대시보드로 나간다. */
    function rerenderAppPage(leaveExam) {
      const active = (id) => { const p = document.getElementById('page-' + id); return !!(p && p.classList.contains('active')); };
      if (leaveExam && (active('exam') || active('result'))) { navigate('dashboard'); return; }
      if (active('dashboard')) renderDashboard();
      if (active('flashcard')) { renderDueFlashcards(); refreshOpenFcList(); }
      if (active('exam')) updateExamQList();
      if (active('blank')) renderOutlineList();
      if (active('library') && window.CPLAStudyLibrary) window.CPLAStudyLibrary.render();
    }

    /** 이전 범위의 화면·진행 상태를 비운다(메모리 DB 교체와 같은 시점). */
    function resetScreenState() {
      dueCards = []; dueOutlines = []; currentCard = null;
      editingFcId = null; editingOutlineId = null; editingExamId = null; editingExamBase = null;
      blankState = { outline: null, lines: [], answers: [], activeInput: null };
      fcClozeState = { answers: [], activeInput: null };
      tempConvertResults = []; tempConvertType = ''; tempConvertSubject = '';
      lastExamResultRecord = null; __examResultContextRecord = null; lastExamGroundingPack = null;
      examSaveIndicator = null;
    }

    /**
     * 범위 전환. 순서(설계 §3.3 + 8.3 조건):
     *  (a) 이전 계정 수신 해제 (b) 첫 수신 완료·충돌 표시 초기화 — firebase.js의 resetCloudSync
     *  (c) 인증 세대 증가 (d) 진행 중인 응시 저장·예약 저장·비동기 응답 무효화 (e) 메모리 DB를 기본값 + 새 범위 데이터로 교체 (f) 화면 다시 그리기와 이벤트
     * 한 번의 동기 실행이다. 그 사이에는 saveDB가 쓰지 않는다.
     */
    function applyScope(uid) {
      const scope = AG.scopeId(uid);
      scopeSwitching = true;
      try {
        abandonExamForScopeChange();                    // (d) 응시 중 답안은 이전 uid 키에 마지막으로 저장한 뒤 비운다
        if (typeof window.resetCloudSync === 'function') window.resetCloudSync(); // (a)(b)
        authGuard = AG.nextGeneration(authGuard, uid);  // (c) 이후 이전 세대의 토큰은 모두 무효다
        appScopeReady = false;
        appScope = scope; appScopeUid = uid;
        db = loadScopeDb(scope);                        // (e) 이전 범위와 병합하지 않는다
        dbRev++;
        if (ATTEMPTS) ATTEMPTS.open(uid);               // 2D 기록 저장소도 새 범위로(메모리는 즉시 비우고 기기 사본은 비동기로 읽는다)
        if (LIBRARY) LIBRARY.open(uid);                 // 2E 학습자료 저장소도 같다. 다 읽으면 cpla-library-changed로 합친다.
        libraryNoticeShown.clear();
        resetScreenState();
        scopeGeneration = authGuard.generation;
        appScopeReady = true;
      } finally { scopeSwitching = false; }
      setScopeLoading(false);
      updateStreak();
      updateConvertInputUi();
      rerenderAppPage(true);                            // (f)
      try {
        window.dispatchEvent(new CustomEvent('cpla-scope-changed', { detail: { scope, uid, generation: authGuard.generation } }));
      } catch (e) {}
      examRecoveryChecked = false;
      startExamSessionRecoveryWatch();
      renderLegacyDataSection();
      maybeShowLegacyNotice();                          // 이전 버전 공용 데이터: 안내만 한다(8.5). 어느 범위에도 불러오지 않는다.
    }

    /** firebase.js의 onAuthStateChanged가 부른다. uidOrNull: 로그인 uid 또는 null(로그아웃). */
    function switchAppScope(uidOrNull) {
      const uid = uidOrNull || null;
      if (appPhase === 'local_timeout') {
        // 늦게 끝난 인증도 일반 범위 전환이다. 로컬 데이터는 계정으로 옮기거나 올리지 않는다.
        if (AG.decideLateAuth({ openedAsLocal: true, localHasData: appScopeHasData() }) !== 'switch_scope') return;
        appPhase = 'ready';
        hideScopeNotice();
        if (uid === null) return; // 로컬 → 로컬: 이미 열려 있다. 다시 읽으면 저장되지 않은 메모리 변경을 잃을 수 있다.
      } else if (appPhase === 'waiting') {
        appPhase = 'ready';
      }
      applyScope(uid);
    }

    /** 5초 안에 인증 결과가 없으면(또는 firebase 초기화가 실패하면) 로컬 모드로 연다. */
    function openAsLocalTimeout() {
      if (appPhase !== 'waiting') return;
      appPhase = 'local_timeout';
      applyScope(null);
      showScopeNotice('로그인 상태를 확인하지 못해 로컬 모드로 열었습니다.');
    }
    function checkAuthWait() {
      if (appPhase !== 'waiting') return;
      const d = AG.resolveAuthWait({ authResult: undefined, elapsedMs: Date.now() - authWaitStartedAt });
      if (d === 'use_local_timeout') openAsLocalTimeout(); else setTimeout(checkAuthWait, 50);
    }
    setTimeout(checkAuthWait, AG.AUTH_WAIT_MS);
    setScopeLoading(true);

    window.onload = () => {
      try { localStorage.removeItem('gemini_api_key'); } catch(e) {}
      if (appPhase === 'waiting') setScopeLoading(true);
    };

    /** 저장 성공 여부를 반환한다(2B §2.1). 기존 호출부는 반환값을 무시해도 동작이 같다. 항상 메모리 DB가 속한 범위의 키에 쓴다(계약 C3). */
    function saveDB() {
      if (!appScopeReady || scopeSwitching || appScope == null) { console.warn('saveDB: 범위가 열리지 않았거나 전환 중이라 저장하지 않았습니다.'); return false; }
      if (resetFrozen) { showMsg('초기화를 진행하는 동안에는 저장하지 않습니다. 초기화를 마치거나 취소한 뒤 다시 시도해 주세요.'); return false; } // 2F-2
      if (LIBRARY) LIBRARY.capture(db); // 2E: 분리 자료의 변경은 이 계정의 기기 저장소 → 회차 문서로 간다(본문서로 가지 않는다). localStorage 실패와 무관하다.
      try { localStorage.setItem(AG.dbKey(appScope), JSON.stringify(getAppDB())); } catch(e) {
        // 저장 실패(용량 초과 등)를 조용히 넘기면 사용자가 데이터를 잃은 줄 모른다.
        const msg = (window.CPLAStudyCore && window.CPLAStudyCore.describeLocalSaveError)
          ? window.CPLAStudyCore.describeLocalSaveError(e)
          : '이 기기에 저장하지 못했습니다. 기존 데이터는 그대로 두었습니다.';
        showMsg(msg);
        return false;
      }
      dbRev++;
      if (window.triggerCloudSave) window.triggerCloudSave();
      return true;
    }

    /* 답안지 규격은 js/sheet-layout.js 한 곳에서만 관리한다(작성 화면 · 빨간펜 첨삭 답안지 공용). */
    const SHEET_LAYOUT = window.CPLASheetLayout || null;
    const LINES_PER_PAGE = (SHEET_LAYOUT && SHEET_LAYOUT.LINES_PER_PAGE) || 22;
    const MAX_CHARS_PER_LINE = (SHEET_LAYOUT && SHEET_LAYOUT.MAX_CHARS_PER_LINE) || 40;
    let examState = { subject: '', question: '', rubric: '', time: 0, seconds: 0, totalPage: 5, currPage: 1, timer: null, answers: {}, uploadedRubricText: '' };
    let blankState = { outline: null, lines: [], answers: [], activeInput: null };
    let fcClozeState = { answers: [], activeInput: null };
    let dueCards = []; let dueOutlines = []; let currentCard = null;
    let fcHintLoading = false;
    let fcMnemonicLoading = false;
    let fcTutorLoading = false;
    let outlineAiLoading = false;
    let paragraphAiExpandLoading = false;
    let tempConvertResults = [];
    let tempConvertType = '';
    let tempConvertSubject = '';
    let convertAiLoading = false;
    let compareConceptLoading = false;
    let searchLawLoading = false;
    let analyzeHistoryLoading = false;
    let examResultAiExplainLoading = false;
    let lastExamResultRecord = null;
    let examGroundedExplainLoading = false;
    let retryGroundedRegradeLoading = false;
    /** @type {{ materials: object[], counts: object, totalChars: number, itemMetaById?: object, stats?: object } | null} */
    let lastExamGroundingPack = null;

    /** 채점 배점표 (api/grade-answer.js와 동일 기준) */
    const EXAM_RUBRIC_DIMS = [
      { key: 'issue', label: '쟁점 파악', max: 25, tip: '발문에서 핵심 쟁점을 빠짐없이 골라, 쟁점마다 판단 틀을 먼저 세운 뒤 서술했는지 점검하세요.' },
      { key: 'law', label: '법적 근거', max: 30, tip: '관련 조문·요건·효과를 답안에 구체적으로 쓰는 연습을 하세요. 단순 형식 나열은 실제 채점에서 감점되기 쉽습니다.' },
      { key: 'logic', label: '논리 전개', max: 25, tip: '사실관계→쟁점→근거→적용 순으로 한 단락이 한 흐름을 타도록 고치세요.' },
      { key: 'conclusion', label: '결론 명확성', max: 10, tip: '각 쟁점 끝에 판단/결론을 한 줄로 명시했는지, 모호한 표현은 없는지 다시 보세요.' },
      { key: 'format', label: '형식·구성', max: 10, tip: '머리말·소제목·번호 매기기 등 읽기 쉬운 구성으로 정리하면 가산되는 인상을 줍니다.' },
    ];
    const EXAM_WEAK_RATIO = 0.7;

    /** 인사노무관리 등 경영학 계열 과목 판별 (api/_subject.js와 같은 식을 쓴다) */
    const NON_LAW_SUBJECT_RE = /인사노무|경영조직|노동경제/;
    function isNonLawSubject(subject) {
      return NON_LAW_SUBJECT_RE.test(String(subject || ''));
    }

    /** 과목에 따라 세부 점수 카드의 law(30점) 라벨·복습 팁을 바꾼다. 법학='법적 근거', 경영학='이론·제도 근거' */
    function examRubricDims(subject) {
      if (!isNonLawSubject(subject)) return EXAM_RUBRIC_DIMS;
      return EXAM_RUBRIC_DIMS.map((row) =>
        row.key === 'law'
          ? {
              ...row,
              label: '이론·제도 근거',
              tip: '핵심 이론·학자·모형의 명칭과 내용, 인사제도의 장단점·한계, 제시된 사례에의 적용을 구체적으로 쓰는 연습을 하세요.',
            }
          : row,
      );
    }

    /** 7단계 보완: 고정 막대(시험 상단 막대·시험 시작 막대)가 초점 칸을 가리면 지금 막대 위치만큼 스크롤한다. 막대가 고정이 아니면 아무것도 하지 않는다. */
    function keepFocusClearOfBars(el) {
      if (!el || !el.closest) return;
      const inRoom = !!el.closest('#answer-sheet, #exam-item-tabs') && !el.closest('#symbol-menu');
      if (!inRoom && !el.closest('#exam-setup')) return;
      const bar = document.querySelector(inRoom ? '#exam-topbar' : '#exam-setup .exam-start-bar');
      if (!bar || bar.contains(el) || window.getComputedStyle(bar).position !== 'sticky') return;
      const r = el.getBoundingClientRect(), b = bar.getBoundingClientRect(), gap = 8;
      let dy = 0;
      if (inRoom) { if (r.top < b.bottom + gap) dy = r.top - b.bottom - gap; }
      else if (r.bottom > b.top - gap && r.top < b.bottom) dy = r.bottom - b.top + gap;
      if (dy) (inRoom && isExamRoomFullscreen() ? getExamRoomEl() : window).scrollBy(0, dy);
    }
    // 마우스로 누른 버튼·체크칸은 옮기지 않는다(누르는 중에 화면이 움직이면 클릭이 빗나간다). 키보드 초점과 글자 입력칸만 :focus-visible이다.
    document.addEventListener('focusin', (e) => {
      const el = e.target;
      let visible = false;
      try { visible = !!(el && el.matches && el.matches(':focus-visible')); } catch (err) {}
      if (visible) requestAnimationFrame(() => keepFocusClearOfBars(el)); // 브라우저의 기본 초점 스크롤이 끝난 뒤에 잰다
    });

    function getExamRoomEl() {
      return document.getElementById('exam-room');
    }

    function isExamRoomFullscreen() {
      const room = getExamRoomEl();
      return !!(room && document.fullscreenElement === room);
    }

    function syncExamFullscreenButton() {
      const btn = document.getElementById('exam-fullscreen-btn');
      if (!btn) return;
      const on = isExamRoomFullscreen();
      btn.textContent = on ? '전체화면 해제' : '전체화면';
      btn.title = on ? '전체화면 종료 (또는 ESC)' : '시험 화면만 전체화면(ESC로 종료)';
    }

    function exitFullScreen() {
      const doc = window.document;
      const exitFn =
        doc.exitFullscreen ||
        doc.mozCancelFullScreen ||
        doc.webkitExitFullscreen ||
        doc.msExitFullscreen;
      if (!exitFn || !doc.fullscreenElement) return Promise.resolve();
      return Promise.resolve(exitFn.call(doc)).catch(() => {});
    }

    // 전체화면에서는 전체화면 요소 밖의 요소는 그려지지 않으므로, 지문 패널을 안으로 옮겼다 되돌린다.
    let passageHomeParent = null;
    function placePassageForFullscreen(inside) {
      const drawer = document.getElementById('passage-drawer');
      const room = getExamRoomEl();
      if (!drawer || !room) return;
      if (inside) {
        if (drawer.parentElement === room) return;
        passageHomeParent = drawer.parentElement;
        room.appendChild(drawer);
      } else {
        if (drawer.parentElement === room && passageHomeParent) passageHomeParent.appendChild(drawer);
      }
    }

    async function toggleExamFullscreen() {
      const el = getExamRoomEl();
      if (!el) return;
      try {
        if (document.fullscreenElement === el) {
          await exitFullScreen();
          placePassageForFullscreen(false);
        } else {
          const req =
            el.requestFullscreen ||
            el.webkitRequestFullscreen ||
            el.mozRequestFullScreen ||
            el.msRequestFullscreen;
          if (!req) {
            showMsg('이 브라우저에서는 전체화면을 지원하지 않습니다.');
            return;
          }
          const ret = req.call(el);
          if (ret && typeof ret.then === 'function') await ret;
          placePassageForFullscreen(true);
        }
      } catch (e) {
        console.error('전체화면 전환 실패:', e);
        showMsg('전체화면 전환에 실패했습니다.');
      } finally {
        syncExamFullscreenButton();
      }
    }

    let examFullscreenControlsWired = false;
    function wireExamFullscreenControls() {
      if (examFullscreenControlsWired) return;
      examFullscreenControlsWired = true;
      document.getElementById('exam-fullscreen-btn')?.addEventListener('click', toggleExamFullscreen);
      const sync = () => { syncExamFullscreenButton(); placePassageForFullscreen(isExamRoomFullscreen()); };
      document.addEventListener('fullscreenchange', sync);
      document.addEventListener('webkitfullscreenchange', sync);
      document.addEventListener('mozfullscreenchange', sync);
      document.addEventListener('MSFullscreenChange', sync);
    }

    /** opts(선택): { okLabel, cancelLabel } 이 확인창에서만 버튼 문구를 바꾼다. msg는 HTML로 넣으므로 사용자 입력은 escapeHtml 한 뒤 넘긴다. */
    let confirmHideTimer = null; // 확인 콜백 안에서 다음 확인창을 열 때(2단계 확인), 앞 창의 지연 숨김이 새 창을 닫지 않게 한다.
    function customConfirm(msg, onConfirm, opts) {
      clearTimeout(confirmHideTimer);
      const modal = document.getElementById('confirm-modal');
      const content = document.getElementById('confirm-modal-content');
      document.getElementById('confirm-msg').innerHTML = msg.replace(/\n/g, '<br>');
      const okBtn = document.getElementById('confirm-ok');
      const cancelBtn = document.getElementById('confirm-cancel');
      if (!okBtn.dataset.label) { okBtn.dataset.label = okBtn.textContent; cancelBtn.dataset.label = cancelBtn.textContent; }
      okBtn.textContent = (opts && opts.okLabel) || okBtn.dataset.label;
      cancelBtn.textContent = (opts && opts.cancelLabel) || cancelBtn.dataset.label;
      
      modal.classList.remove('hidden');
      setTimeout(() => content.classList.replace('scale-95', 'scale-100'), 10);

      const close = () => {
        content.classList.replace('scale-100', 'scale-95');
        confirmHideTimer = setTimeout(() => modal.classList.add('hidden'), 150);
        document.getElementById('confirm-ok').onclick = null;
        document.getElementById('confirm-cancel').onclick = null;
      };

      document.getElementById('confirm-cancel').onclick = close;
      document.getElementById('confirm-ok').onclick = () => { close(); onConfirm(); };
    }

    function navigate(id) {
      exitFullScreen();
      // 지문 패널은 화면 전체에 떠 있는 고정 패널이라, 모의고사 화면을 떠날 때는 닫아야 한다.
      if (id !== 'exam') {
        const pDrawer = document.getElementById('passage-drawer');
        if (pDrawer && pDrawer.dataset.open === '1') toggleExamPassage(false);
        try { placePassageForFullscreen(false); } catch (e) {}
      }
      // '자료 변환'은 학습자료실 안의 '간편 변환' 탭으로 통합됐다(최상위 메뉴 중복 금지).
      const requested = id;
      if (id === 'convert') id = 'library';
      
      document.querySelectorAll('.page-content').forEach(p => p.classList.remove('active'));
      const target = document.getElementById('page-' + id); if(target) target.classList.add('active');
      document.querySelectorAll('.nav-btn, .desktop-nav-btn').forEach(a => a.classList.remove('active'));
      const dBtn = document.getElementById('d-nav-' + id); const mBtn = document.getElementById('m-nav-' + id);
      if(dBtn) dBtn.classList.add('active'); if(mBtn) mBtn.classList.add('active');

      if (id === 'dashboard') renderDashboard();
      if (id === 'flashcard') { renderDueFlashcards(); refreshOpenFcList(); }
      if (id === 'exam') updateExamQList();
      if (id === 'library') {
        updateConvertInputUi();
        if (window.CPLAStudyLibrary) {
          if (requested === 'convert') window.CPLAStudyLibrary.setTab('convert');
          window.CPLAStudyLibrary.enter();
        }
      }
      if (id === 'settings') renderLegacyDataSection();
      if (id === 'blank') { document.getElementById('blank-list-view').classList.remove('hidden'); document.getElementById('blank-quiz-view').classList.add('hidden'); renderOutlineList(); }
    }

    function showLoading(msg) { document.getElementById('loading-text').textContent = msg; document.getElementById('loading-overlay').style.display = 'flex'; }
    function hideLoading() { document.getElementById('loading-overlay').style.display = 'none'; }
    // 7단계 보완: 긴 안내(배점표 제외 사유 등)는 줄바꿈하고 길이만큼 오래 보인다(3~12초). 새 안내가 오면 앞 안내의 숨김 예약을 지운다.
    let msgHideTimer = null;
    function showMsg(text) { const box = document.getElementById('message-box'); if (box) { box.textContent = text; box.style.display = 'block'; clearTimeout(msgHideTimer); msgHideTimer = setTimeout(() => box.style.display = 'none', Math.min(12000, Math.max(3000, String(text).length * 80))); } }
    
    function escapeHtml(s) {
      return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    /**
     * AI 버튼/요청 공통: 연타 방지 · 로딩 표시 · 사용자용 에러 · 빈 응답 옵션
     * overlayLoading: true면 전역 로딩 오버레이(#loading-text)만 갱신하고 버튼은 비활성만 유지
     */
    async function runAiButtonAction({
      button = null,
      statusEl = null,
      overlayLoading = false,
      getBusy,
      setBusy,
      loadingLabel,
      execute,
      onSuccess,
      onError,
      emptyFallback = '',
      isEmptyResult = null,
    }) {
      if (getBusy()) return;

      setBusy(true);

      if (button) {
        button.disabled = true;
        if (!button.dataset.originalText) button.dataset.originalText = button.textContent;
      }

      const renderLoading = (text) => {
        const t = text == null ? '' : String(text);
        if (overlayLoading) {
          // 2단계 투트랙 파이프라인(grading-pipeline.js)이 "1/2단계 → 2/2단계" 문구를 소유하는 동안에는 덮지 않음
          if (typeof window !== 'undefined' && window.__cplaPipelineStatusActive) return;
          const lt = document.getElementById('loading-text');
          if (lt) lt.textContent = t;
        } else if (statusEl) {
          statusEl.textContent = t;
        } else if (button) {
          button.textContent = t;
        }
      };

      let t0 = Date.now();
      let tick = null;

      if (overlayLoading) {
        showLoading(typeof loadingLabel === 'function' ? loadingLabel(0) : (loadingLabel || '처리 중입니다...'));
      }

      if (typeof loadingLabel === 'function') {
        if (!overlayLoading) renderLoading(loadingLabel(0));
        tick = setInterval(() => {
          renderLoading(loadingLabel((Date.now() - t0) / 1000));
        }, 500);
      } else if (loadingLabel && !overlayLoading) {
        renderLoading(loadingLabel);
      }

      try {
        const data = await execute();

        let empty =
          typeof isEmptyResult === 'function'
            ? !!isEmptyResult(data)
            : typeof data?.text === 'string' && !data.text.trim();

        if (emptyFallback && empty) {
          onError(emptyFallback);
          return;
        }

        await onSuccess(data); // 저장까지 끝난 뒤에 진행 중 표시를 푼다(2D 기록 저장은 비동기)
      } catch (e) {
        const raw = String(e?.message || '');

        const userMsg =
          /network|fetch|failed\s+to\s+fetch|load\s+failed|Load failed/i.test(raw)
            ? '네트워크 상태를 확인한 뒤 다시 시도해주세요.'
            : /^HTTP\s5\d\d/i.test(raw) || /서버 처리|서버가 잠시|Server error/i.test(raw)
              ? '서버가 잠시 응답하지 않습니다. 잠시 후 다시 시도해주세요.'
              : raw || '요청 처리에 실패했습니다. 잠시 후 다시 시도해주세요.';

        onError(userMsg);
      } finally {
        if (tick) clearInterval(tick);

        setBusy(false);

        if (overlayLoading) {
          hideLoading();
        } else if (statusEl) {
          statusEl.textContent = '';
        }

        if (button) {
          button.disabled = false;
          if (button.dataset.originalText != null) {
            button.textContent = button.dataset.originalText;
          }
        }
      }
    }

    function getLocalYYYYMMDD(d) {
        const year = d.getFullYear(); const month = String(d.getMonth() + 1).padStart(2, '0'); const day = String(d.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }
    function getToday() { return getLocalYYYYMMDD(new Date()); }
    function getYesterday() { const d = new Date(); d.setDate(d.getDate() - 1); return getLocalYYYYMMDD(d); }
    function getLocalNow() { const now = new Date(); const tzOffset = now.getTimezoneOffset() * 60000; return (new Date(now.getTime() - tzOffset)).toISOString().slice(0, 19); }
    
    function isDue(item) {
      let rev = item.nextReview || "";
      if (rev.length === 10) rev += "T00:00:00";
      if (!rev) return true;
      return rev <= getLocalNow();
    }

    function collectExamMaterialsFromDb(subject) {
      const sub = String(subject || '').trim();
      return (db.flashcards || []).filter(fc => fc && String(fc.subject || '').trim() === sub).slice(0, 16).map(fc => ({
        id: String(fc.id),
        type: 'flashcard',
        label: String(fc.front || '').slice(0, 120),
        text: `${String(fc.front || '')}\n${String(fc.back || '')}`,
      })).filter(m => m.text.trim().length > 2);
    }

    async function gradeAnswerViaServer(body, opts) {
      const options = opts || {};
      const postOnce = async (payload) => {
        const res = await fetch('/api/grade-answer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        let data = null;
        try { data = await res.json(); } catch (e) {}
        if (!res.ok) {
          const msg = (data && data.message)
            ? data.message
            : res.status === 502
              ? '채점 서버가 응답하지 못했습니다(시간 초과·AI 오류 가능). 잠시 후 다시 시도하거나 루브릭·답안 길이를 줄여 보세요.'
              : `HTTP ${res.status}`;
          const err = new Error(msg);
          err.httpStatus = res.status;
          throw err;
        }
        return data;
      };

      try {
        return await postOnce(body);
      } catch (e) {
        const canLegacyFallback =
          options.allowLegacyFallback !== false &&
          body &&
          Object.prototype.hasOwnProperty.call(body, 'materials') &&
          (e.httpStatus === 502 || e.httpStatus === 503 || e.httpStatus === 504);
        if (!canLegacyFallback) throw e;
        const { materials, ...legacyBody } = body;
        void materials;
        showMsg('자료 기반 채점 서버 오류 — 모범답안 기준(무자료)으로 한 번 더 시도합니다…');
        return await postOnce(legacyBody);
      }
    }

    async function examGroundedExplainViaServer(body) {
      const res = await fetch('/api/exam-grounded-explain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (!res.ok) {
        const msg = (data && data.message) ? data.message : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return data;
    }

    /** 모의고사 자료 매칭 — 불용어·가중키·발문·답안 동시 활용 */
    const GROUND_STOP_KO = new Set(
      `
은 는 이 가 을 를 의 에 에서 에게 로 과 와 도 만 못 및 그 또는 그리고 그러나 따라서 때문에 위하여 위한 하라 하시오 설명 논술 간략하게 간략히 다음 각각 보기 포함하여 무엇인 무엇을 해당하는 관련하여 자료 근거 있다 없다 하는
`.trim()
        .split(/\s+/)
        .filter(Boolean),
    );
    const GROUND_STOP_EN = new Set(
      ('the and or for but with from into any all not are was were been being this that these those has have had shall will may might can must about into per via').split(/\s+/),
    );

    /** 짧은 허용 2글 토큰(노무/일반 학습 명사) 일부 예외 — 추후 과목별 확장 가능 */
    const GROUND_KO_TWO_OK = new Set(['차이', '해고', '퇴직', '임금', '소송', '휴직', '정년', '수습', '기간']);

    function extractWeightedKeywords(text) {
      const map = new Map();
      const s = String(text || '').replace(/\s+/g, ' ').trim();
      if (!s) return map;

      function add(tok, weight) {
        if (!tok || tok.length < 2) return;
        const tk = /[\uac00-\ud7a3]/.test(tok) ? tok : String(tok).toLowerCase();
        if (GROUND_STOP_KO.has(tk) || GROUND_STOP_EN.has(tk)) return;
        map.set(tk, (map.get(tk) || 0) + weight);
      }

      const kor3 = [...s.matchAll(/[\uac00-\ud7a3]{3,}/g)].map((m) => m[0]);
      for (const tok of kor3) add(tok, 5);

      const kor2 = [...s.matchAll(/[\uac00-\ud7a3]{2}/g)].map((m) => m[0]);
      for (const tok of kor2) {
        if (GROUND_KO_TWO_OK.has(tok)) add(tok, 4);
      }

      let m;
      const reEnTerm = /\b[A-Z]{2,}(?:_\d)?\d*\b|[a-z][a-z0-9_-]{3,}\b/gi;
      while ((m = reEnTerm.exec(s))) add(m[0], m[0].length <= 6 && /^[a-z]/i.test(m[0]) ? 4 : 6);

      const nums = [...s.matchAll(/\b\d{2,}(?:~\d{2,})?\b/g)];
      nums.forEach((x) => add(x[0], 5));

      return map;
    }

    function groundingQuestionFlavor(question) {
      const q = String(question || '');
      if (/차이|비교|대비|구별|versus|vs\.?\s+/i.test(q)) return 'compare';
      if (/무엇|정의|의\s*미|개념|의(?:\s*의미)?|하여라/i.test(q)) return 'concept';
      if (/과정|원인|이유|절차/i.test(q)) return 'procedure';
      return 'general';
    }

    function groundingMaterialTypeBias(type, flavor) {
      const fc = type === 'flashcard' ? 8 : type === 'outline' ? 6 : type === 'saved_question' ? 7 : 5;
      if (flavor === 'concept' && type === 'flashcard') return fc + 6;
      if (flavor === 'compare') {
        if (type === 'outline' || type === 'saved_question') return fc + 7;
      }
      if (flavor === 'procedure' && type === 'outline') return fc + 6;
      return fc;
    }

    function groundingRecencyBonus(record) {
      let pts = 0;
      const rep = Number(record?.repetition ?? record?.reviews ?? 0);
      if (rep >= 9) pts += 3;
      else if (rep >= 5) pts += 2;
      else if (rep >= 2) pts += 1;
      let nr = record?.nextReview;
      if (typeof nr === 'string') {
        if (nr.length === 10) nr += 'T12:00:00';
        const t = Date.parse(nr);
        if (Number.isFinite(t)) {
          const daysAhead = (t - Date.now()) / 86400000;
          if (daysAhead <= 14 && daysAhead >= -3) pts += 2;
        }
      }
      return Math.min(pts, 8);
    }

    /** 가중키 맵 + 텍스트: 가중 매칭 점수 및 일치 목록 요약 개수용 */
    function groundingWeightedOverlap(keyMap, labelLo, corpusLo) {
      let sum = 0;
      let nLabel = 0;
      let nBody = 0;
      keyMap.forEach((w, tok) => {
        const tk = /[\uac00-\ud7a3]/.test(tok) ? tok : String(tok).toLowerCase();
        if (corpusLo.includes(tk)) {
          sum += w * (labelLo.includes(tk) ? 1.85 : 1);
          if (labelLo.includes(tk)) nLabel++;
          else nBody++;
        }
      });
      return { sum, nLabel, nBody };
    }

    /** 상위 유사 키를 자료 안에서 동시에 몇 번 맞았는지(간이) */
    function groundingCoPresenceBonus(topTokens, corpusLo) {
      if (!topTokens.length) return 0;
      let hit = 0;
      for (const tk of topTokens) {
        if (corpusLo.includes(tk)) hit++;
      }
      if (hit >= 4) return 18;
      if (hit >= 3) return 12;
      if (hit >= 2) return 7;
      return hit === 1 ? 2 : 0;
    }

    /** 제목 라벨 기본 스니펫 */
    function groundingSnipFc(frontRaw) {
      const fr = String(frontRaw || '').replace(/\s+/g, ' ').trim();
      return (fr.slice(0, 52) + (fr.length > 52 ? '…' : '')) || '(무제 카드)';
    }

    function groundingSimilarBodies(a, b) {
      const x = String(a || '')
        .slice(0, 160)
        .replace(/\s+/g, '')
        .toLowerCase();
      const y = String(b || '')
        .slice(0, 160)
        .replace(/\s+/g, '')
        .toLowerCase();
      if (!x || !y) return false;
      if (x === y) return true;
      if (Math.min(x.length, y.length) < 48) return x === y;
      let hits = 0;
      const step = 10;
      for (let i = 0; i + 18 <= Math.min(x.length, y.length); i += step) {
        const sub = x.slice(i, i + 18);
        if (sub.length >= 14 && y.includes(sub)) hits++;
      }
      return hits >= 2;
    }

    /**
     * @returns {{ materials, counts, totalChars, itemMetaById, stats }}
     */
    function gatherExamGroundingMaterials(examSubject, examQuestion, opts) {
      const o = opts || {};
      const maxItemsFinal = o.maxItems != null ? o.maxItems : 14;
      const maxTextPerItem = o.maxTextPerItem != null ? o.maxTextPerItem : 1400;
      const maxTotal = o.maxTotalChars != null ? o.maxTotalChars : 36000;
      const MIN_SCORE = o.minGroundScore != null ? o.minGroundScore : 16;
      const userAnswerRaw = typeof o.userAnswer === 'string' ? o.userAnswer : '';
      const debugLog = !!o.debugGroundingLog;

      const perTypeLimit = {
        flashcard: o.perTypeFc != null ? o.perTypeFc : 6,
        outline: o.perTypeOl != null ? o.perTypeOl : 4,
        saved_question: o.perTypeSq != null ? o.perTypeSq : 4,
      };

      const qMap = extractWeightedKeywords(examQuestion);
      const aMap = extractWeightedKeywords(userAnswerRaw);
      const flavor = groundingQuestionFlavor(examQuestion);

      const topQs = [...qMap.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map((x) => (/[\uac00-\ud7a3]/.test(x[0]) ? x[0] : String(x[0]).toLowerCase()));

      const subjNorm = String(examSubject || '').trim();
      function trimBody(str) {
        return String(str || '').replace(/\s+/g, ' ').trim();
      }
      function sameSubject(matSubj) {
        return !!(subjNorm && String(matSubj || '').trim() === subjNorm);
      }
      function otherSubject(matSubj) {
        const t = String(matSubj || '').trim();
        return !!(subjNorm && t && t !== subjNorm);
      }

      const candidates = [];

      function pushCand(entry) {
        const labelLo = String(entry.mat.label || '').toLowerCase().replace(/\s+/g, ' ');
        const textLo = String(entry.mat.text || '').toLowerCase().replace(/\s+/g, ' ');
        let score = groundingMaterialTypeBias(entry.mat.type, flavor);
        const reasons = [];

        if (sameSubject(entry.sourceSubject)) {
          score += 20;
          reasons.push('동일 과목');
        } else if (otherSubject(entry.sourceSubject)) {
          score -= 10;
        }

        score += groundingRecencyBonus(entry.raw || {});

        const qOv = groundingWeightedOverlap(qMap, labelLo, textLo);
        score += qOv.sum * 0.72;
        if (qOv.nLabel >= 3) reasons.push(`발문·제목 근접(${qOv.nLabel})`);
        else if (qOv.nLabel >= 1) reasons.push(`발문 키(${qOv.nLabel + qOv.nBody}곳)`);

        const aOv = groundingWeightedOverlap(aMap, labelLo, textLo);
        if (aOv.sum > 0) {
          score += aOv.sum * 0.45;
          reasons.push(`답안 키워드 교차`);
        }

        score += groundingCoPresenceBonus(topQs, textLo);
        const coCount = topQs.filter((t) => textLo.includes(t)).length;
        if (coCount >= 2) reasons.push(`핵심어 동시 ${coCount}개`);

        if (entry.mat.type === 'saved_question') score += 4;

        if (score >= MIN_SCORE && reasons.length > 6) reasons.length = 6;
        entry.matchScore = Math.round(score * 100) / 100;

        entry.reasons = reasons.length ? [...new Set(reasons)].slice(0, 6) : [];
        if (
          entry.matchScore >= MIN_SCORE &&
          entry.reasons.length === 0 &&
          sameSubject(entry.sourceSubject)
        ) {
          entry.reasons.push(flavor !== 'general' ? `문항 패턴 우대 (${flavor})` : '과목 우선 포함');
        }
        entry.reasons = entry.reasons.slice(0, 4);

        candidates.push(entry);
      }

      (db.flashcards || []).forEach((c) => {
        const text = `${String(c.front || '')}\n${String(c.back || '')}`;
        const mat = {
          id: `fc:${c.id}`,
          type: 'flashcard',
          label: groundingSnipFc(c.front),
          text,
        };
        pushCand({ mat, raw: c, sourceSubject: c.subject });
      });

      (db.outlines || []).forEach((ol) => {
        const text = `${String(ol.title || '')}\n${String(ol.content || '')}`;
        const mat = {
          id: `ol:${ol.id}`,
          type: 'outline',
          label: String(ol.title || '').slice(0, 92) || '(무제 목차)',
          text,
        };
        pushCand({ mat, raw: ol, sourceSubject: ol.subject });
      });

      (db.questions || []).forEach((q) => {
        const text = `${String(q.question || '')}\n[Rubric]\n${String(q.rubric || '')}`;
        const mq = trimBody(q.question || '');
        const mat = {
          id: `sq:${q.id}`,
          type: 'saved_question',
          label: `[저장 문제] ${mq.slice(0, 40)}${mq.length > 40 ? '…' : ''}`,
          text,
        };
        pushCand({ mat, raw: q, sourceSubject: q.subject });
      });

      const stats = {
        candidateCount: candidates.length,
        minScoreUsed: MIN_SCORE,
        flavor,
        topQuestionTokens: topQs.slice(0, 6),
      };

      const survived = candidates.filter((c) => c.matchScore >= MIN_SCORE);
      stats.survivedMinScore = survived.length;

      survived.sort((a, b) => b.matchScore - a.matchScore);

      let pool = survived;
      if (pool.length === 0 && candidates.length) {
        const floor = Math.max(4, MIN_SCORE - 10);
        pool = candidates
          .filter((c) => c.matchScore >= floor)
          .sort((a, b) => b.matchScore - a.matchScore);
        stats.usedSoftFloor = true;
        stats.softFloor = floor;
      }

      function selectFromSortedRows(rows) {
        const sel = [];
        const typeCnt = { flashcard: 0, outline: 0, saved_question: 0 };
        let tc = 0;
        outer: for (const row of rows) {
          const t = row.mat.type;
          if (typeCnt[t] >= (perTypeLimit[t] ?? 99)) continue;

          let body = trimBody(row.mat.text);
          if (!body) continue;
          const slice = body.slice(0, maxTextPerItem);
          if (tc + slice.length > maxTotal) {
            if (sel.length >= 6) break;
            continue;
          }

          const dupNear =
            sel.find((p) => p.label === row.mat.label && p.type === row.mat.type) ||
            sel.find((p) => groundingSimilarBodies(p.textSlice, slice));
          if (dupNear) continue;

          sel.push({
            mat: row.mat,
            matchScore: row.matchScore,
            reasons: row.reasons,
            textSlice: slice,
            type: t,
            label: row.mat.label,
          });
          typeCnt[t]++;
          tc += slice.length;
          if (sel.length >= maxItemsFinal) break outer;
        }
        return { sel, typeCnt, totalCharsLocal: tc };
      }

      const firstPick = selectFromSortedRows(pool);
      let pickedRows = firstPick.sel;
      let totalChars = firstPick.totalCharsLocal;

      if (!pickedRows.length && candidates.length) {
        const laxPool = [...candidates].sort((a, b) => b.matchScore - a.matchScore).slice(0, 48);
        const r2 = selectFromSortedRows(laxPool);
        if (r2.sel.length) {
          pickedRows = r2.sel;
          totalChars = r2.totalCharsLocal;
          stats.fallbackRelaxedDedup = true;
        }
      }

      const picked = pickedRows;

      const materials = [];
      const itemMetaById = {};
      picked.forEach((p) => {
        materials.push({
          id: p.mat.id,
          type: p.mat.type,
          label: p.mat.label,
          text: p.textSlice,
        });
        itemMetaById[p.mat.id] = { score: p.matchScore, reasons: p.reasons };
      });

      stats.finalCount = materials.length;
      stats.avgTopScore =
        picked.length > 0
          ? Math.round((picked.reduce((s, x) => s + x.matchScore, 0) / picked.length) * 10) / 10
          : 0;

      if (debugLog && typeof console !== 'undefined' && console.groupCollapsed) {
        console.groupCollapsed('[grounding] pack');
        console.log('stats', stats);
        console.table(
          materials.map((m) => ({
            id: m.id,
            score: itemMetaById[m.id]?.score,
            reasons: (itemMetaById[m.id]?.reasons || []).join(' · '),
          })),
        );
        console.groupEnd();
      }

      const counts = { flashcard: 0, outline: 0, saved_question: 0 };
      materials.forEach((m) => {
        if (counts[m.type] !== undefined) counts[m.type]++;
      });

      return { materials, counts, totalChars, itemMetaById, stats };
    }

    function materialTypeLabelKo(type) {
      if (type === 'flashcard') return '플래시카드';
      if (type === 'outline') return '개요';
      if (type === 'saved_question') return '저장 문제';
      return type;
    }

    function updateExamGroundingPanelFromPack() {
      const pack = lastExamGroundingPack;
      const summaryEl = document.getElementById('res-grounding-summary-line');
      const listEl = document.getElementById('res-grounding-id-list');
      if (!summaryEl || !listEl || !pack) return;
      const n = pack.materials.length;
      const c = pack.counts;
      if (n === 0) {
        summaryEl.innerHTML =
          '<span class="text-rose-600 font-bold">연결 가능한 학습 자료가 없습니다.</span> 같은 <strong>과목</strong>의 플래시카드·개요 또는 발문과 단어가 겹치는 자료를 쌓아 주세요.';
        listEl.innerHTML = '';
        return;
      }
      const st = pack.stats || {};
      const avgTxt =
        typeof st.avgTopScore === 'number' && st.avgTopScore > 0
          ? ` · 선별 문서 평균 점수 <strong>${st.avgTopScore}</strong>`
          : '';
      const candTxt =
        typeof st.candidateCount === 'number'
          ? ` <span class="text-slate-400 font-normal">(후보 ${st.candidateCount}→통과 ${st.survivedMinScore ?? '-'})</span>`
          : '';
      summaryEl.innerHTML =
        `선택 근거 자료 <strong>${n}</strong>건 (플래시카드 <strong>${c.flashcard}</strong> · 개요 <strong>${c.outline}</strong> · 저장문제 <strong>${c.saved_question}</strong>), 발췌 약 <strong>${pack.totalChars}</strong>자${avgTxt}${candTxt}`;
      const ib = pack.itemMetaById || {};
      listEl.innerHTML = pack.materials
        .map((m) => {
          const t = escapeHtml(materialTypeLabelKo(m.type));
          const lbl = escapeHtml(m.label || m.id);
          const meta = ib[m.id];
          const sr = meta && meta.score != null ? ` <span class="text-slate-400">[${meta.score}]</span>` : '';
          const rs =
            meta && meta.reasons && meta.reasons.length
              ? ` <span class="text-slate-500">${escapeHtml(meta.reasons.slice(0, 2).join(' · '))}</span>`
              : '';
          return `<li class="leading-snug"><span class="text-teal-700 font-bold">${t}</span>${sr} — ${lbl}${rs}</li>`;
        })
        .join('');
    }

    async function runGroundedExamExplain() {
      if (!lastExamResultRecord || !lastExamGroundingPack) {
        showMsg('결과를 먼저 불러오거나 제출해 주세요.');
        return;
      }
      if (!lastExamGroundingPack.materials.length) {
        showMsg('분석할 저장 자료가 없습니다. 과목별 플래시카드·개요나 저장 문제를 추가한 뒤 다시 시도해 주세요.');
        return;
      }
      const r = lastExamResultRecord;
      const btn = document.getElementById('res-grounded-explain-btn');
      const panel = document.getElementById('res-grounded-explain-panel');
      panel.classList.add('hidden');
      panel.innerHTML = '';

      await runAiButtonAction({
        button: btn,
        getBusy: () => examGroundedExplainLoading,
        setBusy: (v) => {
          examGroundedExplainLoading = v;
        },
        loadingLabel: (sec) =>
          sec < 8 ? '저장 자료만 바탕으로 해설 작성 중…' : sec < 18 ? '인용 검증 포함, 조금 더 걸립니다…' : '응답 대기 중…',
        execute: async () =>
          examGroundedExplainViaServer({
            subject: String(r.subject || ''),
            question: String(r.question || ''),
            userAnswer: String(r.fullAnswer || ''),
            rubricExcerpt: String(r.rubric || '').slice(0, 12000),
            materials: lastExamGroundingPack.materials,
          }),
        isEmptyResult: () => false,
        emptyFallback: '응답을 해석하지 못했습니다. 잠시 후 다시 시도해 주세요.',
        onSuccess: (data) => {
          const pack = lastExamGroundingPack;
          const insufficient = !!(data && data.insufficientData);
          const citations = Array.isArray(data.citations) ? data.citations : [];
          let html = '';

          html += insufficient
            ? '<span class="inline-block px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-800 mb-3">근거 검증 결과: 자료 부족 또는 인용 불가</span>'
            : '<span class="inline-block px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-teal-100 text-teal-800 mb-3">근거 검증 결과: 제공 자료에서 인용 확보</span>';

          if (data.insufficientReason) {
            html += `<div class="p-3 mb-3 rounded-lg bg-amber-50 border border-amber-100 text-[11px] text-amber-900 whitespace-pre-wrap">${escapeHtml(data.insufficientReason)}</div>`;
          }
          if (data.verdict) {
            html += `<p class="font-bold text-slate-900 mb-1">판정 (자료 기준)</p><div class="mb-3 whitespace-pre-wrap">${escapeHtml(data.verdict).replace(/\n/g, '<br>')}</div>`;
          }
          if (data.explanation) {
            html += `<p class="font-bold text-slate-900 mb-1">해설 본문</p><div class="mb-3 whitespace-pre-wrap">${escapeHtml(data.explanation).replace(/\n/g, '<br>')}</div>`;
          }

          html += `<p class="font-bold text-slate-900 mb-2 mt-4 border-t border-slate-100 pt-3"><i class="ri-double-quotes-l"></i> 근거 인용 (복붙 검증 통과 분만 표시)</p>`;
          if (citations.length === 0) {
            html += `<p class="text-slate-500 text-[11px] mb-2">표시 가능한 인용이 없습니다. 자료 안에 해당 문구가 문자 그대로 있어야 합니다.</p>`;
          } else {
            html += '<ul class="space-y-3">';
            citations.forEach((cit) => {
              const meta = pack.materials.find((x) => x.id === cit.materialId);
              const typeKo = escapeHtml(materialTypeLabelKo(meta ? meta.type : ''));
              const lbl = escapeHtml((meta && meta.label) || cit.materialId);
              html +=
                `<li class="border border-slate-200 rounded-xl p-3 bg-slate-50/80">` +
                `<div class="text-[10px] font-extrabold text-teal-700 mb-1">${typeKo}<span class="text-slate-400 font-normal"> · </span>${lbl}</div>` +
                `<blockquote class="text-[11px] border-l-4 border-teal-400 pl-2 my-2 text-slate-800 italic">${escapeHtml(cit.quote || '')}</blockquote>` +
                `<p class="text-[11px] text-slate-600"><span class="font-bold text-slate-700">연결:</span> ${escapeHtml(cit.relevance || '')}</p>` +
                `</li>`;
            });
            html += '</ul>';
          }

          panel.classList.remove('hidden');
          panel.innerHTML = html;
        },
        onError: (msg) => {
          panel.classList.remove('hidden');
          panel.innerHTML = `<p class="text-rose-600 font-bold">${escapeHtml(msg)}</p>`;
        },
      });
    }

    async function getFcHintViaServer({ subject, front, back }) {
      const res = await fetch('/api/fc-assist?mode=hint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject, front, back }),
      });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (!res.ok) {
        const msg = (data && data.message) ? data.message : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return data;
    }

    async function getFcMnemonicViaServer({ subject, front, back }) {
      const res = await fetch('/api/fc-assist?mode=mnemonic', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject, front, back }),
      });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (!res.ok) {
        const msg = (data && data.message) ? data.message : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return data;
    }

    async function askAiTutorViaServer({ subject, front, back, question }) {
      const res = await fetch('/api/ai-tutor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject, front, back, question }),
      });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (!res.ok) {
        const msg = (data && data.message) ? data.message : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return data;
    }

    async function compareConceptsViaServer({ conceptA, conceptB }) {
      const res = await fetch('/api/compare-concepts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conceptA, conceptB }),
      });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (!res.ok) {
        const msg = (data && data.message) ? data.message : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return data;
    }

    async function searchLawViaServer({ query }) {
      const res = await fetch('/api/search-law', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query }),
      });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (!res.ok) {
        const msg = (data && data.message) ? data.message : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return data;
    }

    async function analyzeStudyHistoryViaServer({ historyText }) {
      const res = await fetch('/api/analyze-study-history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ historyText }),
      });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (!res.ok) {
        const msg = (data && data.message) ? data.message : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return data;
    }

    async function generateOutlineViaServer({ subject, title }) {
      const res = await fetch('/api/generate-outline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject, title }),
      });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (!res.ok) {
        const msg = (data && data.message) ? data.message : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return data;
    }

    async function generateParagraphViaServer({ subject, title, outline }) {
      const res = await fetch('/api/generate-paragraph', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject, title, outline }),
      });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (!res.ok) {
        const msg = (data && data.message) ? data.message : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return data;
    }

    async function processAiConvertViaServer({ subject, mode, sourceText, images }) {
      const res = await fetch('/api/process-ai-convert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject, mode, sourceText, images }),
      });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (!res.ok) {
        const msg = (data && data.message) ? data.message : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return data;
    }

    function updateStreak() {
      const today = getToday();
      const yesterday = getYesterday();
      const before = db.streak + '|' + db.maxStreak;
      if (db.lastStudyDate === today || db.lastStudyDate === yesterday) { /* 유지 */ } 
      else if (db.lastStudyDate !== null) db.streak = 0;
      
      if (db.streak > (db.maxStreak || 0)) db.maxStreak = db.streak;
      // 바뀐 것이 없으면 저장하지 않는다: 시작할 때마다 기본값을 저장하면 빈 범위에 "로컬 데이터"가 생겨 첫 수신 판단이 어긋난다.
      if (before !== db.streak + '|' + db.maxStreak) saveDB();
    }

    function markStudiedToday(type = 'fc') {
      const today = getToday();
      if (db.lastStudyDate !== today) {
        const yesterday = getYesterday();
        if (db.lastStudyDate === yesterday) db.streak++; else db.streak = 1;
        db.lastStudyDate = today; 
      }
      
      if (db.streak > (db.maxStreak || 0)) db.maxStreak = db.streak;

      db.studyLog = db.studyLog || {};
      if(typeof db.studyLog[today] === 'number') { db.studyLog[today] = { fc: db.studyLog[today], outline: 0, exam: 0 }; }
      if(!db.studyLog[today]) { db.studyLog[today] = { fc: 0, outline: 0, exam: 0 }; }
      db.studyLog[today][type] = (db.studyLog[today][type] || 0) + 1;
      saveDB();
      if(document.getElementById('page-dashboard').classList.contains('active')) renderDashboard();
    }

    function getExamDate() {
      if (!db.examDate) return null;
      const d = new Date(db.examDate + 'T00:00:00');
      return isNaN(d.getTime()) ? null : d;
    }

    function editExamDate() {
      const cur = db.examDate || '';
      const input = window.prompt('시험일을 YYYY-MM-DD 형식으로 입력하세요.\n비워 두면 \'미정\'으로 표시됩니다.', cur);
      if (input === null) return;
      const trimmed = input.trim();
      if (!trimmed) { delete db.examDate; saveDB(); renderDashboard(); return; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed) || isNaN(new Date(trimmed + 'T00:00:00').getTime())) {
        alert('날짜 형식이 올바르지 않습니다. 예: 2027-08-28');
        return;
      }
      db.examDate = trimmed;
      saveDB();
      renderDashboard();
    }

    /* ===== 응시 기록 목록(2D) =====
       화면은 기존 db.history와 2D 기록(이 기기 사본 + 다른 기기 기록의 요약)을 합친 목록을 본다. 같은 id는 한 번만 보인다.
       새 구조의 기록이 하나도 없으면 db.history 배열 그대로다(기존 동작과 같다). */
    function examHistory() {
      return ATTEMPTS && SPLIT ? SPLIT.mergeHistory(db.history, ATTEMPTS.entries(), ATTEMPTS.summaries()) : db.history;
    }
    function findExamRecord(id) { return examHistory().find(h => String(h.id) === String(id)) || null; }
    /** 기록 상세가 필요한 동작(결과 보기·다시 풀기). 다른 기기 기록(요약만 있음)이면 기록 문서 하나를 읽은 뒤 fn을 부른다. */
    function withExamRecord(id, fn) {
      const r = findExamRecord(id);
      if (!r) return;
      if (!r.summaryOnly) { fn(r); return; }
      showMsg('기록 상세를 불러오는 중입니다…');
      const gen = authGuard.generation;
      ATTEMPTS.fetchFull(id).then(() => {
        if (gen !== authGuard.generation) return; // 그 사이 계정이 바뀌었으면 이전 계정 기록을 열지 않는다
        const full = findExamRecord(id);
        if (full && !full.summaryOnly) fn(full);
        else showMsg('기록 상세를 불러오지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요.');
      });
    }
    /** 새 응시 기록을 2D 구조(기기 저장소 → 기록 문서·월 색인)로 저장하는가. 로그인 범위이고 이 환경의 쓰기 플래그가 켜졌을 때만. 아니면 기존처럼 db.history에 넣는다. */
    function examRecordSplitOn() {
      return !!(ATTEMPTS && SPLIT && appScopeUid && ATTEMPTS.uid() === SPLIT.safeUid(appScopeUid) && ATTEMPTS.writeEnabled());
    }
    window.addEventListener('cpla-attempts-changed', () => {
      const p = document.getElementById('page-dashboard');
      if (appScopeReady && p && p.classList.contains('active')) renderDashboard();
    });

    function renderDashboard() {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const target = getExamDate();
      const dDayEl = document.getElementById('d-day-val');
      if (!target) {
        dDayEl.textContent = '미정';
        dDayEl.classList.remove('text-emerald-500', 'text-slate-400');
        dDayEl.classList.add('text-slate-400');
      } else {
        const diff = Math.round((target - today) / 86400000);
        dDayEl.textContent = diff >= 0 ? `D-${diff}` : `D+${-diff}`;
        dDayEl.classList.remove('text-emerald-500', 'text-slate-400');
        dDayEl.classList.add(diff >= 0 ? 'text-emerald-500' : 'text-slate-400');
      }
      
      document.getElementById('streak-val').textContent = db.streak || 0;
      document.getElementById('max-streak-val').textContent = db.maxStreak || db.streak || 0;
      
      dueCards = db.flashcards.filter(isDue);
      dueOutlines = db.outlines.filter(isDue);
      document.getElementById('due-fc-val').textContent = dueCards.length;
      document.getElementById('due-outline-val').textContent = dueOutlines.length;
      // 6단계(요구 18.3·18.4): 정규 응시 수 = 회차 묶음(문항 수와 무관하게 1회) + 분류 정보 없는 기존 기록. 연습은 따로 보인다.
      const examStats = window.CPLAStudyCore && window.CPLAStudyCore.regularStats ? window.CPLAStudyCore.regularStats(examHistory()) : null;
      document.getElementById('total-exams-val').textContent = examStats ? examStats.count : examHistory().length;
      const examSubEl = document.getElementById('total-exams-sub');
      if (examSubEl) examSubEl.textContent = examStats ? [examStats.practice ? '연습 ' + examStats.practice + '회 별도' : '', examStats.partial ? '일부 실패 ' + examStats.partial + '회' : ''].filter(Boolean).join(' · ') : '';
      
      renderHistoryTable();

      if (typeof Chart !== 'undefined') drawDashboardCharts();
    }

    function renderHistoryTable() {
      const tbody = document.getElementById('history-tbody');
      const filterEl = document.getElementById('history-filter-subject');
      const filter = filterEl ? filterEl.value : 'all';

      let filteredHistory = examHistory() || [];
      if (filter !== 'all') {
          filteredHistory = filteredHistory.filter(h => h.subject === filter);
      }

      if (filteredHistory.length === 0) {
          tbody.innerHTML = '<tr><td colspan="4" class="py-10 text-center text-gray-400">기록이 없습니다.</td></tr>';
      } else {
          // 6단계(요구 18.5·18.6·18.9): 모든 기록을 그대로 보이고 응시 종류를 붙인다. 정규 응시는 회차 요약, 학습자료실 문항은 최신 자료로 다시 풀기를 둔다.
          const CORE = window.CPLAStudyCore;
          tbody.innerHTML = filteredHistory.slice(-5).reverse().map(h => {
            const kind = CORE && CORE.attemptKindOf ? CORE.attemptKindOf(h) : 'legacy';
            const a = h.attempt || {};
            const kindLabel = kind === 'legacy' ? '' : [CORE.ATTEMPT_KIND_LABELS[kind], a.scopeLabel].filter(Boolean).join(' · ');
            const gid = kind === 'regular' ? String(a.groupId).replace(/[^A-Za-z0-9_-]/g, '') : '';
            const latest = kind !== 'legacy' && a.scope && a.scope.questionId != null && db.questions.some(q => String(q.id) === String(a.scope.questionId));
            return `
              <tr class="border-b border-gray-50 hover:bg-gray-50 group">
                  <td class="py-3 px-2 text-[12px] text-gray-500 text-center">${escapeHtml(h.date || '')}</td>
                  <td class="py-3 px-2 font-bold text-slate-700 text-[13px] text-center">${escapeHtml(h.subject || '')}${kindLabel ? `<br><span class="text-[9px] font-bold text-indigo-500">${escapeHtml(kindLabel)}</span>` : ''}</td>
                  <td class="py-3 px-2 text-emerald-600 font-extrabold text-center">${h.score !== null && h.score !== undefined && h.score !== '' ? `${escapeHtml(String(h.score))}점` : '미확정'}</td>
                  <td class="py-3 px-2 text-center whitespace-nowrap">
                      <button onclick="viewHistory(${h.id})" class="px-3 py-1 bg-emerald-50 text-emerald-600 text-[10px] font-bold rounded hover:bg-emerald-500 hover:text-white transition-all shadow-sm">결과</button>
                      <button onclick="retryExam(${h.id})" class="px-3 py-1 bg-blue-50 text-blue-600 text-[10px] font-bold rounded hover:bg-blue-500 hover:text-white transition-all shadow-sm ml-1"><i class="ri-refresh-line"></i> 재도전</button>
                      ${gid ? `<button onclick="openRoundFromHistory('${gid}')" class="px-3 py-1 bg-indigo-50 text-indigo-600 text-[10px] font-bold rounded hover:bg-indigo-500 hover:text-white transition-all shadow-sm ml-1">회차</button>` : ''}
                      ${latest ? `<button onclick="retryExamLatest(${h.id})" title="지금 학습자료실 자료로 다시 풉니다(동일 조건 재도전과 다름)" class="px-3 py-1 bg-slate-50 text-slate-600 text-[10px] font-bold rounded hover:bg-slate-500 hover:text-white transition-all shadow-sm ml-1">최신 자료</button>` : ''}
                  </td>
              </tr>`;
          }).join('');
      }
    }

    // 과목 select에 없는 과목(예전 기록·직접 입력 과목)이면 옵션을 만들어 준다.
    function ensureExamSubjectOption(subject) {
      const el = document.getElementById('exam-subject');
      if (!el || !subject) return;
      const exists = Array.from(el.options).some(o => o.value === subject || o.textContent.trim() === subject);
      if (!exists) { const opt = document.createElement('option'); opt.value = subject; opt.textContent = subject; el.appendChild(opt); }
      el.value = subject;
    }

    function setExamTimeOption(minutes) {
      const timeEl = document.getElementById('exam-time');
      if (!timeEl || !minutes) return;
      timeEl.value = String(minutes); // 6단계: 시험시간은 직접 입력하고, 답안 분량은 시간과 따로 정한다(요구 26.3·26.4)
      refreshExamPagesHint();
    }

    // ===== 6단계: 응시 범위·방식·시험시간·권장 분량 (작업 6.14, 요구 13·14.16·26) =====

    /** 지금 고른 응시 범위: 'question' | 'round' | 'part:<partId>'. 범위 선택이 없으면(직접 입력 문제 등) 'question'. */
    function examScopeChoice() {
      const box = document.getElementById('exam-scope-box');
      const sel = document.getElementById('exam-scope-select');
      return box && sel && !box.classList.contains('hidden') && sel.value ? sel.value : 'question';
    }

    function examSelectedQuestion() {
      const el = document.getElementById('exam-question-select');
      const id = el ? el.value : '';
      return id ? db.questions.find(x => String(x.id) === String(id)) || null : null;
    }

    /** 범위의 사실: 확인된 배점 합계(모두 확인됐을 때만), 원본 시험시간, 예상 서버 요청 수(법학 문항당 3건·비법학 2건, 요구 14.16) */
    function examScopeFacts(q, choice) {
      const none = { confirmedPoints: null, durationMin: null, requests: null, items: 0, unconfirmed: 0 };
      if (!q || !q.sourceMaterialId) return none;
      const perItem = (x) => (isNonLawSubject(x.subject) ? 2 : 3);
      const confirmed = (x) => (x.originalMaxScoreConfirmed === true && typeof x.originalMaxScore === 'number' && x.originalMaxScore > 0 ? x.originalMaxScore : null);
      if (choice === 'round') {
        const list = examRoundQuestions(q);
        const pts = list.map(confirmed);
        const round = examRoundForQuestion(q);
        return {
          confirmedPoints: pts.length && pts.every(p => p != null) ? pts.reduce((a, b) => a + b, 0) : null,
          durationMin: round && Number(round.durationMin) > 0 ? Number(round.durationMin) : null,
          requests: list.reduce((n, x) => n + perItem(x), 0), items: list.length, unconfirmed: pts.filter(p => p == null).length,
        };
      }
      if (choice.indexOf('part:') === 0) {
        const part = ((q.structure && q.structure.parts) || []).find(p => p && 'part:' + p.partId === choice);
        // 물음 배점은 확인 절차가 없어 항상 미확인이다(5단계 resolveScope). 시간·분량·종합 점수에 쓰지 않는다.
        return { confirmedPoints: null, durationMin: null, requests: perItem(q), items: 1, unconfirmed: 1, dependsOn: part && part.dependsOn ? part.dependsOn : null };
      }
      const c = confirmed(q);
      return { confirmedPoints: c, durationMin: null, requests: perItem(q), items: 1, unconfirmed: c == null ? 1 : 0 };
    }

    const EXAM_MODE_LABELS = {
      regular: '정규 응시: 회차 공통 타이머(닫아 둔 동안에도 시간이 흐르고 일시정지 없음)',
      practice: '연습: 시간 제한 + 일시정지 가능',
      untimed: '연습: 시간 제한 없음(경과 시간만 기록, 자동 제출 없음)',
    };

    /** 범위를 바꾸면 응시 방식 선택지, 기본 시험시간(원본 시간 → 확인된 배점 × 1분), 안내 문구를 다시 맞춘다. */
    function onExamScopeChange() {
      const ES = window.CPLAExamSession;
      const q = examSelectedQuestion();
      const choice = examScopeChoice();
      const facts = examScopeFacts(q, choice);
      const modeEl = document.getElementById('exam-mode');
      if (modeEl) {
        const want = choice === 'round' ? ['regular'] : ['practice', 'untimed'];
        if (modeEl.dataset.modes !== want.join(',')) {
          const prev = modeEl.value;
          modeEl.innerHTML = want.map(m => `<option value="${m}">${escapeHtml(EXAM_MODE_LABELS[m])}</option>`).join('');
          modeEl.value = want.includes(prev) ? prev : want[0];
          modeEl.dataset.modes = want.join(',');
        }
      }
      const minutes = ES && ES.defaultMinutes ? ES.defaultMinutes(facts) : null;
      const timeEl = document.getElementById('exam-time');
      if (minutes && timeEl) timeEl.value = String(minutes);
      const note = document.getElementById('exam-scope-note');
      if (note) note.innerHTML = q && q.sourceMaterialId ? examScopeSummaryHtml(q, choice, facts) : '';
      // 회차·물음 응시는 준비 화면의 직접 입력 문제·채점 기준을 쓰지 않으므로(startScopedExam) 그 칸을 숨긴다. 문항 전체 응시와 직접 입력은 그대로다.
      const scoped = choice !== 'question';
      const rubricBox = document.getElementById('exam-rubric-box');
      if (rubricBox) rubricBox.classList.toggle('hidden', scoped);
      const directQ = document.getElementById('exam-direct-q');
      if (directQ) directQ.classList.toggle('hidden', scoped);
      refreshExamPagesHint();
      renderExamTree();
    }

    /** 7단계(작업 7.2, 요구 13.1·13.3·14.16·15.4): 고른 범위, 응시 종류, 원본 배점(확인된 값만 숫자), 예상 서버 요청 수, 공통 지문 유무. */
    function examScopeSummaryHtml(q, choice, facts) {
      const ES = window.CPLAExamSession;
      const round = examRoundForQuestion(q);
      const part = choice.indexOf('part:') === 0 ? ((q.structure && q.structure.parts) || []).find(p => p && 'part:' + p.partId === choice) : null;
      const no = '제' + (q.sourceQuestionNo || 1) + '문';
      // 7단계 보완: 응시 방식 칸과 겹치던 긴 설명 대신 종류 옆에 짧게 적는다(요구 13.3).
      const kind = choice === 'round' ? '정규 응시(공통 타이머, 일시정지 없음)' : (part ? '집중 연습' : '문항별 연습') + '(일시정지 가능, 정규 통계와 별도)';
      const range = choice === 'round' ? (q.roundLabel || '회차') + ' 전체 ' + facts.items + '문항' : part ? no + ' · ' + (part.label || part.partId) : no + ' 전체';
      const score = choice === 'round'
        ? (facts.confirmedPoints != null ? '합계 ' + facts.confirmedPoints + '점' : '미확인 ' + facts.unconfirmed + '문항')
        : part ? '미확인(물음 배점은 확인 절차가 없습니다)' : (ES && ES.maxScoreText ? ES.maxScoreText(q.originalMaxScore, q.originalMaxScoreConfirmed === true) : '미확인');
      const rows = [['범위', range + ' · ' + kind], ['원본 배점', score], ['예상 서버 요청', '약 ' + facts.requests + '건(법학 문항당 3건, 비법학 2건' + (choice === 'round' ? ', 미작성 문항은 요청 안 함' : '') + ')']];
      if (round && String(round.commonText || '').trim()) rows.push(['공통 지문', '있음(적용 문항이면 문제 앞에 붙여 보이고 채점합니다)']);
      const warns = [];
      if (facts.dependsOn) warns.push('이 물음은 선행 물음의 결론을 전제로 합니다. 혼자 풀기 어려우면 문항 전체로 응시해 주세요.');
      if (facts.unconfirmed) warns.push('배점이 확인되지 않아 기본 시험시간·권장 분량·종합 참고 점수에 쓰지 않습니다.');
      return `<dl class="exam-summary">${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')}</dl>` +
        warns.map(w => `<p class="mt-1 text-amber-700 font-bold">⚠ ${escapeHtml(w)}</p>`).join('');
    }
    window.onExamScopeChange = onExamScopeChange;

    /** 권장 답안 분량은 확인된 배점으로만 정하고 시험시간과 무관하다(요구 26.3). 답안지는 최대 장 수까지 쓸 수 있다(요구 26.5). */
    function refreshExamPagesHint() {
      const ES = window.CPLAExamSession;
      const el = document.getElementById('exam-pages');
      const choice = examScopeChoice();
      if (el && ES && ES.recommendedPages) {
        const pages = ES.recommendedPages(examScopeFacts(examSelectedQuestion(), choice).confirmedPoints);
        el.textContent = (pages ? `권장 ${pages}쪽${choice === 'round' ? '(회차 합계)' : ''}` : '권장 분량 미정(배점 미확인)') + ` · 문항당 최대 ${ES.SHEET_MAX_PAGES}쪽, 채점 답안 16,000자까지`;
      }
      const modeEl = document.getElementById('exam-mode');
      const timeEl = document.getElementById('exam-time');
      if (modeEl && timeEl) timeEl.disabled = modeEl.value === 'untimed';
    }
    window.refreshExamPagesHint = refreshExamPagesHint;

    // 동일 조건 다시 풀기로 불러온 기록의 응시 분류. 문제가 그대로일 때만 새 기록에 잇는다(요구 18.8·18.11).
    let examRetryAttempt = null;
    function examRetryAttemptFor(qText) {
      const r = examRetryAttempt;
      if (!r || !r.attempt || !r.attempt.kind || String(qText || '').trim() !== r.question) return null;
      const out = JSON.parse(JSON.stringify(r.attempt));
      ['groupId', 'itemId', 'groupItems', 'status'].forEach(k => { delete out[k]; });
      out.kind = r.attempt.kind === 'part' ? 'part' : 'question'; // 회차 묶음의 한 문항만 다시 풀면 문항별 연습이다
      out.retryOf = r.recordId;
      return out;
    }

    /** 최신 자료로 다시 풀기(요구 18.9): 기록의 응시 스냅샷이 아니라 지금 학습자료실 자료로 같은 범위를 준비한다. 동일 조건 다시 풀기(retryExam)와 다른 동작이다. */
    function retryExamLatest(id) {
      const record = findExamRecord(id);
      const a = record && record.attempt;
      const q = a && a.scope ? db.questions.find(x => String(x.id) === String(a.scope.questionId)) : null;
      if (!q) { showMsg('원본 문항을 찾지 못해 최신 자료로 다시 풀 수 없습니다. [재도전](동일 조건 다시 풀기)을 이용해 주세요.'); return; }
      if (examSession) { showMsg('진행 중인 시험이 있어 새로 준비하지 않았습니다. 시험 화면에서 이어서 풀어 주세요.'); return; }
      examRetryAttempt = null;
      navigate('exam');
      ensureExamSubjectOption(String(q.subject || '').trim());
      updateExamQList();
      document.getElementById('exam-question-select').value = String(q.id);
      previewQuestion();
      const want = a.kind === 'regular' ? 'round' : a.kind === 'part' && a.scope.partId ? 'part:' + a.scope.partId : 'question';
      const scopeSel = document.getElementById('exam-scope-select');
      const found = !!(scopeSel && Array.from(scopeSel.options).some(o => o.value === want));
      if (found) { scopeSel.value = want; onExamScopeChange(); }
      document.getElementById('exam-room').style.display = 'none';
      document.getElementById('exam-setup').style.display = 'block';
      showMsg(found || want === 'question'
        ? '지금 학습자료실 자료로 준비했습니다. 범위·시간을 확인하고 시작하세요.'
        : '그때의 응시 범위(회차 전체 또는 물음)를 지금 자료에서 찾지 못해 문항 전체로 준비했습니다.');
    }
    window.retryExamLatest = retryExamLatest;

    function retryExam(id) {
      const record = findExamRecord(id);
      if(!record) return;
      // 동일 조건 다시 풀기는 기록에 남은 응시 당시의 문제·채점 기준·시간을 쓴다. 다른 기기 기록이면 그 기록 문서를 먼저 읽는다.
      if (record.summaryOnly) { withExamRecord(id, (r) => retryExam(r.id)); return; }
      examRetryAttempt = record.attempt && typeof record.attempt === 'object' ? { recordId: record.id, question: String(record.question || '').trim(), attempt: record.attempt } : null;

      // ① 과목 복원 (목록에 없는 과목이면 옵션을 추가)
      ensureExamSubjectOption(String(record.subject || '').trim());

      // ② 채점 기준표는 기록에 저장된 원문 그대로 복원한다.
      //    예전 코드는 [기본 모범답안 및 배점]·[강사 채점평…] 헤더 줄을 정규식으로 지워
      //    배점표 구조가 사라지고 배점 내용이 '강사 채점평'으로 잘못 묶렸다.
      const rubricText = String(record.rubric || '').trim();
      document.querySelector('input[name="rubric-mode"][value="text"]').click();
      toggleRubricMode();
      document.getElementById('exam-rubric-text').value = rubricText;
      examState.uploadedRubricText = '';
      const fileEl = document.getElementById('exam-rubric-file'); if (fileEl) fileEl.value = '';
      const rubricNameEl = document.getElementById('exam-rubric-name');
      if (rubricNameEl) rubricNameEl.innerHTML = '<i class="ri-upload-cloud-2-line mr-1"></i>여기를 눌러 PDF 첨부';
      const rubricPreviewEl = document.getElementById('exam-rubric-preview'); if (rubricPreviewEl) rubricPreviewEl.value = '';
      const previewArea = document.getElementById('rubric-preview-area'); if (previewArea) previewArea.classList.add('hidden');

      // ③ 화면 전환 — navigate('exam')이 문제 목록을 다시 그리면서 지문 입력란을 비우므로,
      //    지문은 화면을 띄운 뒤 마지막에 채운다.
      navigate('exam');
      const qSelect = document.getElementById('exam-question-select'); if (qSelect) qSelect.value = '';
      document.getElementById('exam-direct-q').value = String(record.question || '').trim() || '문제 내용을 불러올 수 없습니다.';

      // ④ 시험 시간도 기록이 있으면 함께 복원
      if (record.time) setExamTimeOption(record.time);

      document.getElementById('exam-room').style.display = 'none';
      document.getElementById('exam-setup').style.display = 'block';
      const examPage = document.getElementById('page-exam'); if (examPage) examPage.classList.add('exam-running');
      showMsg("과거 모의고사 세팅이 완료되었습니다. 타이머를 확인하고 시작하세요!");
    }

    function drawDashboardCharts() {
      const ctxWeekly = document.getElementById('chart-weekly');
      if(ctxWeekly) {
        const last7Days = Array.from({length: 7}, (_, i) => {
            const d = new Date(); d.setDate(d.getDate() - (6 - i));
            return getLocalYYYYMMDD(d);
        });
        const weeklyDataFc = last7Days.map(date => {
            if(!db.studyLog || !db.studyLog[date]) return 0;
            if(typeof db.studyLog[date] === 'number') return db.studyLog[date];
            return db.studyLog[date].fc || 0;
        });
        const weeklyDataOutline = last7Days.map(date => {
            if(!db.studyLog || !db.studyLog[date]) return 0;
            if(typeof db.studyLog[date] === 'number') return 0;
            return db.studyLog[date].outline || 0;
        });
        const labels = last7Days.map(date => date.slice(5).replace('-','/'));
        const maxOutline = Math.max(...weeklyDataOutline, 0);
        const outlineAxisMax = Math.max(5, Math.ceil(maxOutline * 1.2 / 5) * 5);

        if(chartInstances['weekly']) chartInstances['weekly'].destroy();
        chartInstances['weekly'] = new Chart(ctxWeekly, {
            data: {
                labels: labels,
                datasets: [
                    { type: 'line', label: '목차 (회)', data: weeklyDataOutline, yAxisID: 'y1', borderColor: '#f59e0b', backgroundColor: '#f59e0b', borderWidth: 2, tension: 0.3, fill: false, pointBackgroundColor: '#f59e0b', order: 1 },
                    { type: 'bar', label: '카드 (장)', data: weeklyDataFc, yAxisID: 'y', backgroundColor: 'rgba(16, 185, 129, 0.8)', borderRadius: 4, order: 2 }
                ]
            },
            options: {
              responsive: true,
              maintainAspectRatio: false,
              plugins: {
                legend: {
                  display: true,
                  position: 'top',
                  labels: { boxWidth: 10, font: { size: 10, family: 'Pretendard' } },
                },
              },
              scales: {
                y: {
                  position: 'left',
                  beginAtZero: true,
                  ticks: { precision: 0 },
                  suggestedMax: 120,
                },
                y1: {
                  position: 'right',
                  beginAtZero: true,
                  max: outlineAxisMax,
                  ticks: { precision: 0, stepSize: Math.max(1, Math.ceil(outlineAxisMax / 5)) },
                  grid: { drawOnChartArea: false },
                },
              },
            },
        });
      }

      const ctxSub = document.getElementById('chart-subjects');
      if(ctxSub) {
        const subCounts = {};
        // 6단계(요구 18.3·18.4): 정규 통계만 센다(회차 묶음 1회, 연습 제외, 분류 없는 기존 기록은 1건씩).
        const regularEntries = window.CPLAStudyCore && window.CPLAStudyCore.regularStats ? window.CPLAStudyCore.regularStats(examHistory()).entries : null;
        (regularEntries || examHistory()).forEach(h => { subCounts[h.subject] = (subCounts[h.subject] || 0) + 1; });
        const subLabels = Object.keys(subCounts);
        const subData = Object.values(subCounts);
        
        if(chartInstances['subjects']) chartInstances['subjects'].destroy();
        chartInstances['subjects'] = new Chart(ctxSub, {
            type: 'doughnut',
            data: { labels: subLabels.length ? subLabels : ['기록 없음'], datasets: [{ data: subData.length ? subData : [1], backgroundColor: subData.length ? ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b'] : ['#e2e8f0'], borderWidth: 0 }] },
            options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'right', labels: { boxWidth: 10, font: { size: 10, family: 'Pretendard' } } } }, cutout: '70%' }
        });
      }

      const ctxScore = document.getElementById('chart-scores');
      if(ctxScore) {
        const scoreEntries = window.CPLAStudyCore && window.CPLAStudyCore.regularStats ? window.CPLAStudyCore.regularStats(examHistory()).entries : [...examHistory()].sort((a,b) => a.id - b.id);
        const scoreLabels = scoreEntries.map((h, i) => `${i+1}회차`);
        const scoreData = scoreEntries.map(h => {
          // 점수가 없거나 종합 참고 점수를 계산하지 않은 회차는 0점으로 그리지 않고 비운다.
          if (h.score == null || h.score === '') return null;
          const n = Number(h.score);
          return Number.isFinite(n) ? n : null;
        });

        if(chartInstances['scores']) chartInstances['scores'].destroy();
        chartInstances['scores'] = new Chart(ctxScore, {
            type: 'line',
            data: { labels: scoreLabels.length ? scoreLabels : ['-'], datasets: [{ label: '모의고사 점수', data: scoreData.length ? scoreData : [null], spanGaps: true, borderColor: '#f43f5e', backgroundColor: 'rgba(244, 63, 94, 0.1)', borderWidth: 2, pointBackgroundColor: '#f43f5e', fill: true, tension: 0.3 }] },
            options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { y: { min: 0, max: 100 } } }
        });
      }
    }

    function viewHistory(id) { withExamRecord(id, (record) => { renderExamResult(record); navigate('result'); }); }

    async function analyzeStudyHistory() {
      if (analyzeHistoryLoading) return;
      const allHistory = examHistory();
      if (allHistory.length === 0) { showMsg("기록이 없습니다."); return; }

      // 다른 기기 기록 중 상세를 받지 않은 것(요약)은 채점평이 없어 점수만 들어간다.
      const lines = allHistory.slice(-5).map(h => {
        const missing = (h.feedback && typeof h.feedback.missing === 'string') ? h.feedback.missing : '';
        const sc = (h.score !== null && h.score !== undefined && h.score !== '') ? `${h.score}점` : '미확정';
        return `[${h.subject}] ${sc} - ${missing}`;
      });
      const historyText = lines.join('\n').trim();
      if (!historyText) { showMsg("분석할 기록 정보가 부족합니다."); return; }
      if (historyText.length > 5000) { showMsg("기록 요약 길이가 너무 깁니다."); return; }

      analyzeHistoryLoading = true;
      showLoading("취약점 스캔 중...");
      try {
        const data = await analyzeStudyHistoryViaServer({ historyText });
        const box = document.getElementById('ai-analysis-box');
        const content = document.getElementById('ai-analysis-content');
        if (box && content) {
          box.classList.remove('hidden');
          content.textContent = data.analysis ?? '';
        }
      } catch (e) { showMsg(e.message); } finally { hideLoading(); analyzeHistoryLoading = false; }
    }

    async function searchLawDB() {
      if (searchLawLoading) return;
      const query = document.getElementById('law-search-input').value.trim();
      if (!query) { showMsg('검색어를 입력해주세요.'); return; }
      if (query.length > 300) { showMsg('검색어는 300자 이내로 입력해주세요.'); return; }

      searchLawLoading = true;
      const resEl = document.getElementById('law-search-result');
      resEl.classList.remove('hidden');
      resEl.style.display = '';
      resEl.textContent = '🔍 검색 중...';

      try {
        const data = await searchLawViaServer({ query });
        resEl.textContent = data.answer ?? '';
      } catch (e) {
        resEl.textContent = e.message || '검색 중 오류가 발생했습니다.';
      } finally {
        searchLawLoading = false;
      }
    }

    async function compareConceptsWithAI() {
      if (compareConceptLoading) return;
      const a = document.getElementById('compare-a').value.trim();
      const b = document.getElementById('compare-b').value.trim();
      if (!a || !b) { showMsg("비교할 두 개념을 모두 입력해주세요."); return; }
      if (a.length > 200 || b.length > 200) { showMsg("입력 길이가 너무 깁니다. (각 200자 이내)"); return; }

      compareConceptLoading = true;
      const resEl = document.getElementById('compare-result');
      resEl.classList.remove('hidden');
      resEl.innerHTML = '<div class="text-center text-indigo-400 font-bold animate-pulse text-xs py-4">✨ AI가 두 개념을 치밀하게 분석하고 있습니다...</div>';

      try {
        const res = await compareConceptsViaServer({ conceptA: a, conceptB: b });
        const body = escapeHtml(res.comparison).replace(/\n/g, '<br>');
        resEl.innerHTML = `<div class="text-sm text-slate-700 leading-relaxed break-keep">${body}</div>`;
      } catch(e) {
        resEl.innerHTML = `<span class="text-red-500">오류 발생: ${escapeHtml(e.message)}</span>`;
      } finally {
        compareConceptLoading = false;
      }
    }

    function getConvertInputMode() {
      return document.querySelector('input[name="input-mode"]:checked')?.value || 'pdf';
    }

    function updateConvertInputUi() {
      const mode = getConvertInputMode();
      const btn = document.getElementById('convert-start-btn');
      const hint = document.getElementById('convert-mode-hint');
      if (mode === 'pdf') {
        if (btn) btn.innerHTML = '<i class="ri-magic-line"></i> PDF AI 추출 시작';
        if (hint) hint.textContent = 'PDF에서 문제·모범답안을 AI가 추출합니다. 스캔 PDF는 텍스트 추출이 어려울 수 있습니다.';
      } else {
        if (btn) btn.innerHTML = '<i class="ri-text-wrap"></i> 텍스트 바로 변환';
        if (hint) hint.textContent = '붙여넣은 텍스트를 AI 없이 바로 정리합니다. 미리보기에서 수정한 뒤 저장하세요.';
      }
    }

    function toggleInputMode() {
      const mode = getConvertInputMode();
      if (mode === 'pdf') {
        document.getElementById('pdf-upload-area').classList.remove('hidden');
        document.getElementById('text-input-area').classList.add('hidden');
      } else {
        document.getElementById('pdf-upload-area').classList.add('hidden');
        document.getElementById('text-input-area').classList.remove('hidden');
      }
      updateConvertInputUi();
    }

    function parseExamTextFromPaste(rawText, subject) {
      const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
      if (!text) return [];

      const rubricHeader =
        /^\s*[\[【]?(?:모범답안(?:\s*및\s*배점)?|채점\s*기준(?:\s*및\s*모범답안)?|기본\s*모범답안|강사\s*채점평(?:\s*및\s*주의사항)?|rubric)[\]】]?\s*[:：]?\s*$/im;
      const rubricSplit = text.split(rubricHeader);
      if (rubricSplit.length >= 2) {
        const question = rubricSplit[0]
          .replace(/^\s*[\[【]?문제[\]】]?\s*[:：]?\s*\n?/i, '')
          .trim();
        const rubric = rubricSplit.slice(1).join('\n\n').trim();
        if (question) {
          return [{
            subject,
            question: question.slice(0, 8000),
            rubric: rubric.slice(0, 15000),
          }];
        }
      }

      const inline = text.match(
        /^\s*문제\s*[:：]?\s*\n([\s\S]*?)\n\s*모범답(?:안)?(?:\s*및\s*배점)?\s*[:：]?\s*\n([\s\S]*)$/im,
      );
      if (inline) {
        return [{
          subject,
          question: inline[1].trim().slice(0, 8000),
          rubric: inline[2].trim().slice(0, 15000),
        }];
      }

      const blocks = text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
      if (blocks.length >= 2) {
        return [{
          subject,
          question: blocks[0].slice(0, 8000),
          rubric: blocks.slice(1).join('\n\n').slice(0, 15000),
        }];
      }

      return [{ subject, question: text.slice(0, 8000), rubric: '' }];
    }

    function parseFlashcardTextFromPaste(rawText) {
      const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
      if (!text) return [];

      const cards = [];
      const chunks = text.split(/\n-{3,}\n|\n(?:={3,}|#{3,})\n/).map((s) => s.trim()).filter(Boolean);

      for (const chunk of chunks) {
        const labeled = chunk.match(
          /^(?:앞|front|질문|Q)\s*[:：]\s*([\s\S]*?)\n(?:뒤|back|답|A)\s*[:：]\s*([\s\S]*)$/im,
        );
        if (labeled) {
          cards.push({ front: labeled[1].trim(), back: labeled[2].trim() });
          continue;
        }
        if (!chunk.includes('\n') && /[\t|]/.test(chunk)) {
          const sep = chunk.includes('\t') ? '\t' : '|';
          const parts = chunk.split(sep).map((p) => p.trim()).filter(Boolean);
          if (parts.length >= 2) {
            cards.push({ front: parts[0], back: parts.slice(1).join(sep) });
            continue;
          }
        }
        const lines = chunk.split('\n').map((l) => l.trim()).filter(Boolean);
        if (lines.length >= 2) {
          cards.push({ front: lines[0], back: lines.slice(1).join('\n') });
        }
      }

      if (cards.length) {
        return cards
          .filter((c) => c.front && c.back)
          .slice(0, 20)
          .map((c) => ({
            front: c.front.slice(0, 600),
            back: c.back.slice(0, 3500),
          }));
      }

      const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
      for (let i = 0; i + 1 < lines.length; i += 2) {
        if (/^(?:앞|front|질문|Q)\s*[:：]/i.test(lines[i])) continue;
        cards.push({ front: lines[i], back: lines[i + 1] });
      }
      if (cards.length) {
        return cards
          .filter((c) => c.front && c.back)
          .slice(0, 20)
          .map((c) => ({
            front: c.front.slice(0, 600),
            back: c.back.slice(0, 3500),
          }));
      }

      if (lines.length >= 1) {
        return [{
          front: lines[0].slice(0, 600),
          back: (lines.slice(1).join('\n') || lines[0]).slice(0, 3500),
        }];
      }
      return [];
    }

    function parsePastedTextForConvert(rawText, mode, subject) {
      return mode === 'exam'
        ? parseExamTextFromPaste(rawText, subject)
        : parseFlashcardTextFromPaste(rawText);
    }

    function processTextDirectConvert() {
      if (convertAiLoading) return;

      const textQ = document.getElementById('text-q').value.trim();
      if (!textQ) {
        showMsg('변환할 텍스트를 입력해주세요.');
        return;
      }

      tempConvertType = document.getElementById('convert-type').value;
      tempConvertSubject = document.getElementById('convert-subject').value;
      const subject = String(tempConvertSubject || '').trim();
      if (!subject) {
        showMsg('과목을 선택해주세요.');
        return;
      }

      convertAiLoading = true;
      try {
        tempConvertResults = parsePastedTextForConvert(textQ, tempConvertType, subject);
        if (!tempConvertResults.length) {
          showMsg('텍스트에서 변환할 항목을 찾지 못했습니다. 형식 안내를 참고해 주세요.');
          return;
        }
        renderConvertPreview();
        showMsg(`✅ ${tempConvertResults.length}개 항목을 정리했습니다. 미리보기를 확인해 주세요.`);
      } finally {
        convertAiLoading = false;
      }
    }

    async function processPdfAiConvert() {
      if (convertAiLoading) return;

      const fileQ = document.getElementById('file-q').files[0];
      if (!fileQ) {
        showMsg('문제 또는 모범답안 PDF를 업로드해주세요.');
        return;
      }

      convertAiLoading = true;
      let textQ = '';
      const images = [];

      try {
        showLoading('AI가 PDF 정밀 분석 중입니다...');
        try {
          const bufQ = await fileQ.arrayBuffer();
          const pdfQ = await pdfjsLib.getDocument(bufQ).promise;
          for (let i = 1; i <= pdfQ.numPages; i++) {
            const page = await pdfQ.getPage(i);
            const content = await page.getTextContent();
            const pText = content.items.map((it) => it.str).join(' ');
            textQ += pText + '\n';
            if (pText.trim().length < 50 && images.length < 3) {
              const vp = page.getViewport({ scale: 1.5 });
              const canvas = document.createElement('canvas');
              const ctx = canvas.getContext('2d');
              canvas.height = vp.height;
              canvas.width = vp.width;
              await page.render({ canvasContext: ctx, viewport: vp }).promise;
              images.push(canvas.toDataURL('image/jpeg').split(',')[1]);
            }
          }
        } catch (e) {
          showMsg('PDF 읽기 오류. 정상적인 파일인지 확인해주세요.');
          return;
        }

        tempConvertType = document.getElementById('convert-type').value;
        tempConvertSubject = document.getElementById('convert-subject').value;
        const subject = String(tempConvertSubject || '').trim();
        if (!subject || subject.length > 100) {
          showMsg(!subject ? '과목을 선택해주세요.' : '입력 길이가 너무 깁니다.');
          return;
        }

        const sourceText = textQ.trim().substring(0, 3000);
        if (!sourceText && images.length === 0) {
          showMsg('분석할 텍스트가 없습니다. PDF인 경우 텍스트 추출이 거의 되지 않았을 수 있습니다.');
          return;
        }

        const data = await processAiConvertViaServer({
          subject,
          mode: tempConvertType,
          sourceText,
          images: images.length ? images.slice(0, 3) : undefined,
        });
        tempConvertResults = data.results || [];
        renderConvertPreview();
        showMsg('✨ PDF 추출 완료! 내용을 검토해주세요.');
      } catch (e) {
        showMsg(e.message || String(e));
      } finally {
        hideLoading();
        convertAiLoading = false;
      }
    }

    async function processAIConvert() {
      if (getConvertInputMode() === 'text') {
        processTextDirectConvert();
        return;
      }
      await processPdfAiConvert();
    }

    function handleFileDisplay(type) {
      const file = document.getElementById('file-'+type).files[0];
      if(file) document.getElementById('file-'+type+'-name').innerHTML = `<span class="text-emerald-500 font-bold">✅ ${file.name}</span>`;
    }

    function renderConvertPreview() {
        const area = document.getElementById('convert-preview-area');
        const list = document.getElementById('convert-preview-list');
        list.innerHTML = '';
        area.classList.remove('hidden');

        if (tempConvertResults.length === 0) {
            list.innerHTML = '<p class="text-sm text-gray-500">추출된 결과가 없습니다.</p>';
            return;
        }

        tempConvertResults.forEach((item, index) => {
            if (tempConvertType === 'exam') {
                const eq = escapeHtml(item.question ?? '');
                const er = escapeHtml(item.rubric ?? '');
                list.innerHTML += `
                    <div class="p-4 border border-emerald-200 bg-emerald-50/30 rounded-xl preview-item relative" data-index="${index}">
                        <button onclick="removePreviewItem(${index})" class="absolute top-3 right-3 text-red-400 hover:text-red-600"><i class="ri-delete-bin-line"></i></button>
                        <div class="mb-3 pr-6"><label class="text-[10px] font-bold text-emerald-600 uppercase tracking-wider mb-1 block">문제 (Question)</label><textarea class="w-full p-3 text-[13px] border border-emerald-100 rounded-lg outline-none resize-y min-h-[80px] edit-q bg-white focus:ring-1 focus:ring-emerald-300 leading-relaxed">${eq}</textarea></div>
                        <div><label class="text-[10px] font-bold text-emerald-600 uppercase tracking-wider mb-1 block">채점 기준 및 모범답안 (Rubric)</label><textarea class="w-full p-3 text-[13px] border border-emerald-100 rounded-lg outline-none resize-y min-h-[120px] edit-r bg-white focus:ring-1 focus:ring-emerald-300 leading-relaxed">${er}</textarea></div>
                    </div>
                `;
            } else {
                const ef = escapeHtml(item.front ?? '');
                const eb = escapeHtml(item.back ?? '');
                list.innerHTML += `
                    <div class="p-4 border border-blue-200 bg-blue-50/30 rounded-xl preview-item relative" data-index="${index}">
                        <button onclick="removePreviewItem(${index})" class="absolute top-3 right-3 text-red-400 hover:text-red-600"><i class="ri-delete-bin-line"></i></button>
                        <div class="mb-3 pr-6"><label class="text-[10px] font-bold text-blue-600 uppercase tracking-wider mb-1 block">앞면 (질문/키워드)</label><input type="text" class="w-full p-2 text-[13px] font-bold border border-blue-100 rounded-lg outline-none edit-f bg-white focus:ring-1 focus:ring-blue-300" value="${ef}"></div>
                        <div><label class="text-[10px] font-bold text-blue-600 uppercase tracking-wider mb-1 block">뒷면 (정답 - 빈칸은 [대괄호] 처리)</label><textarea class="w-full p-3 text-[13px] border border-blue-100 rounded-lg outline-none resize-y min-h-[80px] edit-b bg-white focus:ring-1 focus:ring-blue-300 leading-relaxed">${eb}</textarea></div>
                    </div>
                `;
            }
        });
        
        area.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function removePreviewItem(index) {
        tempConvertResults.splice(index, 1);
        renderConvertPreview();
        if (tempConvertResults.length === 0) cancelConvert();
    }

    function cancelConvert() {
        convertAiLoading = false;
        tempConvertResults = [];
        document.getElementById('convert-preview-area').classList.add('hidden');
        document.getElementById('file-q').value = '';
        document.getElementById('file-q-name').innerText = 'PDF 업로드';
        document.getElementById('text-q').value = '';
    }

    function saveConvertedData() {
        const items = document.querySelectorAll('.preview-item');
        let savedCount = 0;

        items.forEach(el => {
            if (tempConvertType === 'exam') {
                const q = el.querySelector('.edit-q').value.trim();
                const r = el.querySelector('.edit-r').value.trim();
                if (q) {
                    db.questions.push({ id: Date.now().toString() + '-' + Math.floor(Math.random() * 1000000), subject: tempConvertSubject, question: q, rubric: r });
                    savedCount++;
                }
            } else {
                const f = el.querySelector('.edit-f').value.trim();
                const b = el.querySelector('.edit-b').value.trim();
                if (f && b) {
                    db.flashcards.push({ id: Date.now().toString() + '-' + Math.floor(Math.random() * 1000000), subject: tempConvertSubject, front: f, back: b, repetition: 0, interval: 0, efactor: 2.5, nextReview: getLocalNow() });
                    savedCount++;
                }
            }
        });

        if (savedCount > 0) {
            saveDB();
            if (tempConvertType === 'exam') updateExamQList();
            if (tempConvertType === 'flashcard') renderDueFlashcards();
            showMsg(`✅ ${savedCount}개 항목이 성공적으로 저장되었습니다!`);
        } else {
            showMsg(`저장할 항목이 없습니다.`);
        }
        cancelConvert();
    }

    function parseCSV(text) {
      let result = []; let row = []; let inQuotes = false; let value = "";
      for (let i = 0; i < text.length; i++) {
        let char = text[i]; let nextChar = text[i + 1];
        if (char === '"' && inQuotes && nextChar === '"') { value += '"'; i++; } 
        else if (char === '"') { inQuotes = !inQuotes; } 
        else if (char === ',' && !inQuotes) { row.push(value.trim()); value = ""; } 
        else if ((char === '\n' || char === '\r') && !inQuotes) {
          if (char === '\r' && nextChar === '\n') i++;
          row.push(value.trim()); value = "";
          if (row.length > 0 && row.some(v => v !== "")) result.push(row);
          row = [];
        } else { value += char; }
      }
      if (value || row.length > 0) { row.push(value.trim()); result.push(row); }
      return result;
    }

    function toggleCsvUploadForm() { document.getElementById('fc-manager-view').classList.add('hidden'); document.getElementById('manual-card-form').classList.add('hidden'); document.getElementById('csv-upload-form').classList.toggle('hidden'); }
    function cancelCsvUpload() { document.getElementById('csv-upload-form').classList.add('hidden'); }

    function processCsvUpload() {
      const file = document.getElementById('csv-file-input').files[0];
      if (!file) { showMsg("CSV 파일을 선택해주세요."); return; }
      const reader = new FileReader();
      reader.onload = function(e) {
        let text = e.target.result;
        if (text.includes('')) {
          const readerEuc = new FileReader();
          readerEuc.onload = function(e2) { executeCsvParsing(e2.target.result); };
          readerEuc.readAsText(file, "EUC-KR");
        } else { executeCsvParsing(text); }
      };
      reader.readAsText(file, "UTF-8");
    }

    function executeCsvParsing(text) {
      const rows = parseCSV(text); let addedCount = 0; let startIndex = 0;
      if (rows.length > 0 && rows[0][0] && (rows[0][0].includes("과목") || rows[0][1]?.includes("앞면"))) startIndex = 1; 
      for (let i = startIndex; i < rows.length; i++) {
        if (rows[i].length >= 3) {
          let subject = rows[i][0].trim(); let front = rows[i][1].trim(); let back = rows[i][2].trim();
          if(subject.includes('노동')) subject = '노동법'; else if(subject.includes('인사') || subject.includes('노무')) subject = '인사노무관리'; else if(subject.includes('행정') || subject.includes('쟁송')) subject = '행정쟁송법'; else if(subject.includes('민사') || subject.includes('민소')) subject = '민사소송법';
          if (front && back) {
            db.flashcards.push({ id: Date.now().toString() + '-' + Math.floor(Math.random() * 1000000), subject: subject, front: front, back: back, repetition: 0, interval: 0, efactor: 2.5, nextReview: getLocalNow() });
            addedCount++;
          }
        }
      }
      if (addedCount > 0) {
        saveDB(); renderDueFlashcards();
        if (!document.getElementById('fc-manager-view').classList.contains('hidden')) renderFcList();
        showMsg(`✅ ${addedCount}개의 플래시카드가 등록되었습니다!`); cancelCsvUpload(); document.getElementById('csv-file-input').value = "";
      } else showMsg("유효한 데이터가 없습니다.");
    }

    async function getFcHint() {
      if (!currentCard) return;
      const btn = document.getElementById('fc-hint-btn');
      const resEl = document.getElementById('fc-ai-result');

      await runAiButtonAction({
        button: btn,
        getBusy: () => fcHintLoading,
        setBusy: (v) => { fcHintLoading = v; },
        loadingLabel: (sec) =>
          sec < 5 ? '힌트 생성 중…' :
          sec < 10 ? '조금 더 걸리고 있어요…' :
                     '응답 대기 중…',
        execute: async () =>
          getFcHintViaServer({
            subject: currentCard.subject,
            front: currentCard.front,
            back: currentCard.back,
          }),
        isEmptyResult: (r) => !String(r?.hint || '').trim(),
        emptyFallback: '힌트를 만들지 못했습니다. 잠시 후 다시 시도해주세요.',
        onSuccess: (res) => {
          resEl.classList.remove('hidden');
          resEl.innerHTML = `<strong class="text-purple-600 block mb-1"><i class="ri-lightbulb-flash-line"></i> AI 힌트:</strong> ${escapeHtml(res.hint)}`;
        },
        onError: (msg) => {
          resEl.classList.remove('hidden');
          resEl.innerHTML = `<span class="text-red-500">${escapeHtml(msg)}</span>`;
        },
      });
    }

    async function getFcMnemonic() {
      if (!currentCard) return;
      const btn = document.getElementById('fc-mnemonic-btn');
      const resEl = document.getElementById('fc-ai-result');

      await runAiButtonAction({
        button: btn,
        getBusy: () => fcMnemonicLoading,
        setBusy: (v) => { fcMnemonicLoading = v; },
        loadingLabel: (sec) =>
          sec < 5 ? '암기비법 생성 중…' :
          sec < 10 ? '조금 더 걸리고 있어요…' :
                     '응답 대기 중…',
        execute: async () =>
          getFcMnemonicViaServer({
            subject: currentCard.subject,
            front: currentCard.front,
            back: currentCard.back,
          }),
        isEmptyResult: (r) => !String(r?.mnemonic || '').trim(),
        emptyFallback: '암기비법을 만들지 못했습니다. 잠시 후 다시 시도해주세요.',
        onSuccess: (res) => {
          resEl.classList.remove('hidden');
          resEl.innerHTML = `<strong class="text-blue-600 block mb-1"><i class="ri-magic-line"></i> AI 암기비법:</strong> ${escapeHtml(res.mnemonic)}`;
        },
        onError: (msg) => {
          resEl.classList.remove('hidden');
          resEl.innerHTML = `<span class="text-red-500">${escapeHtml(msg)}</span>`;
        },
      });
    }

    async function askAITutor() {
      if (!currentCard || fcTutorLoading) return;
      const question = document.getElementById('fc-ask-input').value.trim();
      if (!question) { showMsg("질문을 입력해주세요."); return; }

      const subject = String(currentCard.subject || '').trim();
      const front = String(currentCard.front || '').trim();
      const back = String(currentCard.back || '').trim();
      if (!subject || !front || !back) {
        showMsg('카드 정보가 불완전합니다.');
        return;
      }
      if (subject.length > 100 || front.length > 500 || back.length > 1000 || question.length > 600) {
        showMsg('입력 길이가 너무 깁니다.');
        return;
      }

      fcTutorLoading = true;
      const resEl = document.getElementById('fc-ask-result');
      resEl.classList.remove('hidden');
      resEl.innerHTML = '<div class="text-center text-slate-400 font-bold animate-pulse py-1">✨ AI 튜터가 답변을 작성 중입니다...</div>';

      try {
        const res = await askAiTutorViaServer({ subject, front, back, question });
        resEl.innerHTML = `<strong class="text-slate-800 block mb-1">A.</strong> ${escapeHtml(res.answer).replace(/\n/g, '<br>')}`;
      } catch(e) {
        resEl.innerHTML = `<span class="text-red-500">오류 발생: ${escapeHtml(e.message)}</span>`;
      } finally {
        fcTutorLoading = false;
      }
    }

    function toggleFcManager() { const view = document.getElementById('fc-manager-view'); view.classList.toggle('hidden'); if (!view.classList.contains('hidden')) { renderFcList(); document.getElementById('manual-card-form').classList.add('hidden'); document.getElementById('csv-upload-form').classList.add('hidden'); } }

    function renderFcList() {
      const container = document.getElementById('fc-list'); const filter = document.getElementById('fc-filter-subject').value;
      const selectAllCb = document.getElementById('fc-select-all'); if(selectAllCb) selectAllCb.checked = false;
      let filteredCards = filter === 'all' ? db.flashcards : db.flashcards.filter(c => c.subject === filter);
      if(filteredCards.length === 0) { container.innerHTML = '<p class="text-sm text-gray-400 py-4 text-center">등록된 카드가 없습니다.</p>'; return; }
      container.innerHTML = filteredCards.map((c, index) => `
        <div class="flex justify-between items-center p-2.5 md:p-3 bg-gray-50 border border-gray-100 rounded-lg hover:border-emerald-300 transition-colors">
           <div class="flex items-center gap-2 md:gap-3 flex-1 min-w-0 pr-2">
             <input type="checkbox" class="fc-item-checkbox rounded text-emerald-500 focus:ring-emerald-500 border-gray-300 w-4 h-4 cursor-pointer" value="${c.id}" onchange="updateSelectAllFcState()">
             <span class="text-[10px] md:text-xs font-bold text-gray-400 w-4 md:w-5 text-center shrink-0">${index + 1}</span>
             <div class="min-w-0">
               <span class="text-[9px] md:text-[10px] font-bold text-emerald-500 bg-emerald-50 px-1.5 py-0.5 rounded">${c.subject}</span>
               <p class="font-bold text-xs md:text-sm text-slate-800 mt-1 truncate">${c.front}</p>
             </div>
           </div>
           <div class="flex gap-1 md:gap-2 shrink-0">
              <button onclick="editFc('${c.id}')" class="px-2 py-1 md:px-3 md:py-1.5 bg-white border border-gray-200 text-slate-600 rounded text-[10px] md:text-xs font-bold hover:bg-gray-100">수정</button>
              <button onclick="deleteFc('${c.id}')" class="px-2 py-1 md:px-3 md:py-1.5 border border-red-100 text-red-500 rounded text-[10px] md:text-xs font-bold hover:bg-red-50">삭제</button>
           </div>
        </div>
      `).join('');
    }

    function toggleSelectAllFc(source) { document.querySelectorAll('.fc-item-checkbox').forEach(cb => cb.checked = source.checked); }
    function updateSelectAllFcState() { const cbs = document.querySelectorAll('.fc-item-checkbox'); const allCb = document.getElementById('fc-select-all'); if (allCb && cbs.length > 0) allCb.checked = Array.from(cbs).every(cb => cb.checked); }

    function removeBracketsFromSelected() {
      const selectedIds = Array.from(document.querySelectorAll('.fc-item-checkbox:checked')).map(cb => cb.value);
      if (selectedIds.length === 0) { showMsg("선택된 카드가 없습니다."); return; }
      customConfirm(`선택한 ${selectedIds.length}개 카드의 대괄호를 지우시겠습니까?`, () => {
        let count = 0;
        db.flashcards.forEach(c => { if (selectedIds.includes(String(c.id))) { if (c.back.includes('[') || c.back.includes(']')) { c.back = c.back.replace(/\[/g, '').replace(/\]/g, count++); } } });
        if(count > 0) { saveDB(); renderFcList(); renderDueFlashcards(); showMsg(`✅ ${count}개의 카드가 변환되었습니다!`); }
      });
    }

    function deleteSelectedFc() {
      const selectedIds = Array.from(document.querySelectorAll('.fc-item-checkbox:checked')).map(cb => cb.value);
      if (selectedIds.length === 0) { showMsg("선택된 카드가 없습니다."); return; }
      customConfirm(`선택한 ${selectedIds.length}개의 카드를 삭제하시겠습니까?`, () => {
        db.flashcards = db.flashcards.filter(c => !selectedIds.includes(String(c.id)));
        saveDB(); renderFcList(); renderDueFlashcards(); showMsg(`${selectedIds.length}개의 카드가 일괄 삭제되었습니다.`);
      });
    }

    function deleteFc(id) { 
      customConfirm('해당 카드를 삭제하시겠습니까?', () => {
        db.flashcards = db.flashcards.filter(c => String(c.id) !== String(id)); saveDB(); renderFcList(); renderDueFlashcards(); showMsg("카드가 삭제되었습니다."); 
      });
    }

    function editFc(id) {
      const c = db.flashcards.find(x => String(x.id) === String(id)); if(!c) return; editingFcId = c.id;
      document.getElementById('manual-fc-title').innerHTML = '<i class="ri-edit-2-line text-emerald-500"></i> 플래시카드 수정하기';
      document.getElementById('manual-fc-subject').value = c.subject; document.getElementById('manual-fc-front').value = c.front; document.getElementById('manual-fc-back').value = c.back;
      document.getElementById('manual-fc-save-btn').textContent = '수정 완료';
      document.getElementById('manual-card-form').classList.remove('hidden'); document.getElementById('fc-manager-view').classList.add('hidden'); document.getElementById('csv-upload-form').classList.add('hidden');
    }

    function toggleManualCardForm() {
      editingFcId = null; document.getElementById('manual-fc-title').innerHTML = '<i class="ri-edit-circle-line text-emerald-500"></i> 새 플래시카드 입력';
      document.getElementById('manual-fc-front').value = ''; document.getElementById('manual-fc-back').value = ''; document.getElementById('manual-fc-save-btn').textContent = '추가하기';
      document.getElementById('fc-manager-view').classList.add('hidden'); document.getElementById('csv-upload-form').classList.add('hidden'); document.getElementById('manual-card-form').classList.toggle('hidden');
    }

    function cancelManualFlashcard() { editingFcId = null; document.getElementById('manual-card-form').classList.add('hidden'); }

    function addManualFlashcard() {
      try {
        const subject = document.getElementById('manual-fc-subject').value; const front = document.getElementById('manual-fc-front').value.trim(); const back = document.getElementById('manual-fc-back').value.trim();
        if (!front || !back) { showMsg('⚠️ 앞면과 뒷면을 모두 입력해주세요.'); return; }
        if (editingFcId) {
          const idx = db.flashcards.findIndex(x => String(x.id) === String(editingFcId));
          if(idx > -1) { db.flashcards[idx].subject = subject; db.flashcards[idx].front = front; db.flashcards[idx].back = back; }
          editingFcId = null; showMsg('✅ 카드가 수정되었습니다!');
        } else {
          db.flashcards.push({ id: Date.now().toString() + '-' + Math.floor(Math.random() * 1000000), subject, front, back, repetition: 0, interval: 0, efactor: 2.5, nextReview: getLocalNow() });
          showMsg('✅ 카드가 추가되었습니다!');
        }
        saveDB(); document.getElementById('manual-card-form').classList.add('hidden'); renderDueFlashcards();
      } catch(e) { showMsg("카드 저장 오류: " + e.message); }
    }

    function renderDueFlashcards() {
      dueCards = db.flashcards.filter(isDue);
      document.getElementById('fc-due-display').textContent = dueCards.length;
      if (dueCards.length > 0) { 
        document.getElementById('fc-workspace').classList.remove('hidden'); 
        document.getElementById('fc-empty').classList.add('hidden'); 
        loadNextCard(); 
      } else { 
        document.getElementById('fc-workspace').classList.add('hidden'); 
        document.getElementById('fc-empty').classList.remove('hidden'); 
      }
    }

    function loadNextCard() {
      // 💡 카운트 즉각 반영
      document.getElementById('fc-due-display').textContent = dueCards.length;

      if (dueCards.length === 0) { renderDueFlashcards(); return; }
      currentCard = dueCards[0];
      fcTutorLoading = false;

      document.getElementById('fc-buttons').classList.add('hidden');
      document.querySelectorAll('#fc-buttons .sm2-btn').forEach(btn => btn.classList.remove('ring-4', 'ring-offset-2', 'ring-rose-400', 'ring-orange-400', 'ring-blue-400', 'ring-emerald-400', 'animate-pulse'));
      
      const aiResult = document.getElementById('fc-ai-result');
      if(aiResult) { aiResult.classList.add('hidden'); aiResult.innerHTML = ''; }
      
      if(document.getElementById('fc-ask-input')) document.getElementById('fc-ask-input').value = '';
      if(document.getElementById('fc-ask-result')) document.getElementById('fc-ask-result').classList.add('hidden');

      let e = currentCard.efactor || 2.5; let r = currentCard.repetition || 0; let iv = currentCard.interval || 0;
      let nextGood = r === 0 ? 1 : (r === 1 ? 6 : Math.round(iv * e));
      let nextEasy = r === 0 ? 4 : Math.round(nextGood * 1.3);

      document.getElementById('fc-time-good').textContent = `${nextGood}일 후`;
      document.getElementById('fc-time-easy').textContent = `${nextEasy}일 후`;

      let reviewCount = currentCard.reviews !== undefined ? currentCard.reviews : (currentCard.repetition || 0);
      let statusHtml = reviewCount === 0 ? '🆕 처음' : `🔁 ${reviewCount}회독`;
      let statusClassFlip = reviewCount === 0 ? 'text-indigo-600 bg-indigo-50' : 'text-slate-500 bg-slate-100';
      let statusClassCloze = reviewCount === 0 ? 'text-indigo-600 bg-indigo-50' : 'text-slate-500 bg-slate-100';

      document.getElementById('fc-front-status').textContent = statusHtml;
      document.getElementById('fc-front-status').className = `text-[10px] md:text-xs font-bold px-2 md:px-3 py-1 rounded-full shrink-0 ${statusClassFlip}`;
      document.getElementById('fc-cloze-status').textContent = statusHtml;
      document.getElementById('fc-cloze-status').className = `text-[10px] md:text-xs font-bold px-2 py-1 rounded-full inline-block ${statusClassCloze}`;

      const hasCloze = /\[(.*?)\]/.test(currentCard.back);
      if (hasCloze) {
        document.getElementById('fc-flip-container').classList.add('hidden'); document.getElementById('fc-cloze-container').classList.remove('hidden');
        renderFcClozeCard(currentCard);
      } else {
        document.getElementById('fc-cloze-container').classList.add('hidden'); document.getElementById('fc-flip-container').classList.remove('hidden');
        document.getElementById('fc-card').classList.remove('flipped');
        document.getElementById('fc-front-sub').textContent = currentCard.subject || ''; document.getElementById('fc-front-text').textContent = currentCard.front || ''; document.getElementById('fc-back-text').textContent = currentCard.back || '';
      }
    }

    function normalizeFcClozeBackText(back) {
      const s = String(back || '').replace(/\r\n/g, '\n');
      if (!s.includes('\n') && /\d+\.\s/.test(s)) {
        return s.replace(/\s+(?=\d+\.\s)/g, '\n');
      }
      return s;
    }

    function renderFcClozeCard(card) {
      document.getElementById('fc-cloze-sub').textContent = card.subject || ''; document.getElementById('fc-cloze-front').textContent = card.front || '';
      document.getElementById('fc-cloze-check-btn').classList.remove('hidden');
      
      const container = document.getElementById('fc-cloze-back');
      const backText = normalizeFcClozeBackText(card.back);
      const regex = /\[(.*?)\]/g; let html = ''; let match; let lastIdx = 0; fcClozeState.answers = [];

      let matches = []; let tempMatch; const tempRegex = /\[(.*?)\]/g;
      while ((tempMatch = tempRegex.exec(backText)) !== null) { matches.push(tempMatch[1]); }
      const maxCharLen = matches.length > 0 ? Math.max(...matches.map(x => x.length)) : 10;
      const uniformWidth = `clamp(60px, ${maxCharLen + 2}ch, 100%)`;

      while ((match = regex.exec(backText)) !== null) {
        html += escapeHtml(backText.substring(lastIdx, match.index));
        const ans = match[1].trim(); fcClozeState.answers.push(ans);
        html += `<input type="text" class="fc-blank-input blank-input" data-answer="${escapeHtml(ans)}" style="width: ${uniformWidth};" onclick="setFcActiveInput(this)" placeholder="">`;
        lastIdx = regex.lastIndex;
      }
      html += escapeHtml(backText.substring(lastIdx)); container.innerHTML = html;

      const bank = document.getElementById('fc-cloze-word-bank'); bank.innerHTML = '';
      const shuffled = [...fcClozeState.answers].sort(() => Math.random() - 0.5);
      shuffled.forEach(ans => { const safeAns = ans.replace(/'/g, "\\'"); bank.innerHTML += `<div class="word-chip" onclick="fillFcWordChip('${safeAns}')">${ans}</div>`; });

      const inputs = container.querySelectorAll('.fc-blank-input');
      inputs.forEach(input => { input.addEventListener('focus', (e) => { setFcActiveInput(e.target); }); input.addEventListener('input', (e) => { e.target.classList.remove('correct', 'wrong'); }); });
      fcClozeState.activeInput = null; if(inputs.length > 0) inputs[0].focus();
    }

    function setFcActiveInput(el) { fcClozeState.activeInput = el; el.classList.remove('correct', 'wrong'); }
    function fillFcWordChip(word) {
      if (fcClozeState.activeInput) {
        fcClozeState.activeInput.value = word; fcClozeState.activeInput.classList.remove('correct', 'wrong');
        const inputs = Array.from(document.querySelectorAll('#fc-cloze-back .fc-blank-input'));
        const nextEmpty = inputs.slice(inputs.indexOf(fcClozeState.activeInput) + 1).find(i => !i.value) || inputs.find(i => !i.value);
        if (nextEmpty) nextEmpty.focus();
      } else { showMsg("먼저 채워넣을 빈칸을 클릭해주세요."); }
    }

    function checkFcClozeAnswers() {
      const inputs = document.querySelectorAll('#fc-cloze-back .fc-blank-input'); let correctCount = 0;
      inputs.forEach(input => {
        const actual = input.dataset.answer.replace(/\s+/g, ''); const user = input.value.replace(/\s+/g, '');
        if (actual === user) { input.classList.add('correct'); input.classList.remove('wrong'); input.placeholder = ''; correctCount++; } 
        else { input.classList.add('wrong'); input.classList.remove('correct'); if (!input.value) input.placeholder = "?"; }
      });

      document.getElementById('fc-cloze-check-btn').classList.add('hidden'); 
      const btnContainer = document.getElementById('fc-buttons');
      btnContainer.classList.remove('hidden');
      btnContainer.classList.add('grid');
      
      const accuracy = inputs.length > 0 ? (correctCount / inputs.length) : 0;
      document.querySelectorAll('#fc-buttons .sm2-btn').forEach(btn => btn.classList.remove('ring-4', 'ring-offset-2', 'ring-rose-400', 'ring-orange-400', 'ring-blue-400', 'ring-emerald-400', 'animate-pulse'));

      if (accuracy === 1) { document.getElementById('fc-btn-easy').classList.add('ring-4', 'ring-offset-2', 'ring-emerald-400', 'animate-pulse'); showMsg("🎉 100% 완벽! '쉬움'을 추천합니다."); } 
      else if (accuracy >= 0.75) { document.getElementById('fc-btn-good').classList.add('ring-4', 'ring-offset-2', 'ring-blue-400', 'animate-pulse'); showMsg("👍 75% 이상 정답! '보통'을 추천합니다."); } 
      else if (accuracy >= 0.25) { document.getElementById('fc-btn-hard').classList.add('ring-4', 'ring-offset-2', 'ring-orange-400', 'animate-pulse'); showMsg("🔥 25%~75% 정답. '어려움'을 추천합니다."); } 
      else { document.getElementById('fc-btn-again').classList.add('ring-4', 'ring-offset-2', 'ring-rose-400', 'animate-pulse'); showMsg("💪 25% 미만 정답. 다시 한 번 확실히 외워봅시다!"); }
    }

    function flipCard() { 
      document.getElementById('fc-card').classList.add('flipped'); 
      const btnContainer = document.getElementById('fc-buttons');
      btnContainer.classList.remove('hidden');
      btnContainer.classList.add('grid');
    }

    function rateCard(rating) {
      let q = rating === 1 ? 0 : rating === 2 ? 3 : rating === 3 ? 4 : 5;
      let r = currentCard.repetition || 0; let iv = currentCard.interval || 0; let e = currentCard.efactor || 2.5;

      let nextGood = r === 0 ? 1 : (r === 1 ? 6 : Math.round(iv * e));
      let nextEasy = r === 0 ? 4 : Math.round(nextGood * 1.3);

      if (rating === 3) iv = nextGood;
      else if (rating === 4) iv = nextEasy;
      else if (rating === 2) iv = 0.5; 
      else iv = 0; 

      if (rating >= 3) r++; else r = 0;

      e = e + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)); if (e < 1.3) e = 1.3;
      currentCard.repetition = r; currentCard.interval = iv; currentCard.efactor = e;
      
      let currentReviewCount = currentCard.reviews !== undefined ? currentCard.reviews : (r === 0 ? 0 : r);
      currentCard.reviews = currentReviewCount + 1;

      let nextDate = new Date();
      if (iv === 0) {
        nextDate.setMinutes(nextDate.getMinutes() + 1);
        if(dueCards.length > 1) showMsg("카드 대기열 맨 뒤로 이동됨 (1분 후)");
      }
      else if (iv === 0.5) nextDate.setHours(nextDate.getHours() + 12);
      else {
        nextDate.setDate(nextDate.getDate() + iv);
        nextDate.setHours(0, 0, 0, 0); 
      }

      const tzOffset = nextDate.getTimezoneOffset() * 60000;
      currentCard.nextReview = (new Date(nextDate.getTime() - tzOffset)).toISOString().slice(0, 19);

      const idx = db.flashcards.findIndex(c => c.id === currentCard.id);
      if (idx > -1) db.flashcards[idx] = currentCard;
      
      saveDB(); 
      markStudiedToday('fc');
      dueCards.shift(); 
      if (rating === 1) dueCards.push(currentCard); 
      
      // 💡 즉각적인 화면 반영 (플래시카드 상단 배지 및 대시보드 잔여 수치)
      document.getElementById('fc-due-display').textContent = dueCards.length;
      const dueFcValEl = document.getElementById('due-fc-val');
      if (dueFcValEl) dueFcValEl.textContent = db.flashcards.filter(isDue).length;
      
      loadNextCard();
    }

    async function generateOutlineWithAI() {
      if (outlineAiLoading) return;
      const subject = document.getElementById('outline-subject').value.trim();
      const title = document.getElementById('outline-title').value.trim();
      if (!title) { showMsg("주제(제목)를 먼저 입력해주세요!"); return; }
      if (!subject) { showMsg("과목을 선택해주세요."); return; }
      if (subject.length > 100 || title.length > 200) { showMsg("입력 길이가 너무 깁니다."); return; }

      outlineAiLoading = true;
      showLoading("AI가 표준 목차 구조를 작성 중입니다...");
      try {
        const res = await generateOutlineViaServer({ subject, title });
        document.getElementById('outline-content').value = res.outline;
        showMsg("✨ AI 목차 자동 생성 완료!");
      } catch(e) { showMsg("목차 생성 실패: " + e.message); } finally { hideLoading(); outlineAiLoading = false; }
    }

    function toggleOutlineAdder() { 
      editingOutlineId = null; document.getElementById('outline-adder-title').innerHTML = '<i class="ri-file-list-line text-emerald-500"></i> 새 목차 구조 등록';
      document.getElementById('outline-save-btn').textContent = '등록하기'; document.getElementById('outline-title').value = ''; document.getElementById('outline-content').value = '';
      document.getElementById('outline-adder').classList.toggle('hidden'); 
    }
    function cancelOutlineEdit() { editingOutlineId = null; document.getElementById('outline-adder').classList.add('hidden'); }
    
    function editOutline(id) {
      const o = db.outlines.find(x => String(x.id) === String(id)); if(!o) return; editingOutlineId = o.id;
      document.getElementById('outline-adder-title').innerHTML = '<i class="ri-edit-line text-emerald-500"></i> 목차 내용 수정';
      document.getElementById('outline-subject').value = o.subject; document.getElementById('outline-title').value = o.title; document.getElementById('outline-content').value = o.content;
      document.getElementById('outline-save-btn').textContent = "수정 완료"; 
      const adder = document.getElementById('outline-adder');
      adder.classList.remove('hidden');
      adder.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    
    function saveOutline() {
      const subject = document.getElementById('outline-subject').value; const title = document.getElementById('outline-title').value.trim(); const content = document.getElementById('outline-content').value.trim();
      if (!title || !content) { showMsg("제목과 내용을 모두 입력해주세요."); return; }
      if (editingOutlineId) {
         const idx = db.outlines.findIndex(x => String(x.id) === String(editingOutlineId));
         if(idx > -1) { db.outlines[idx].subject = subject; db.outlines[idx].title = title; db.outlines[idx].content = content; }
         editingOutlineId = null; showMsg("목차가 수정되었습니다.");
      } else { db.outlines.push({ id: Date.now().toString() + '-' + Math.floor(Math.random() * 1000000), subject, title, content, repetition: 0, interval: 0, efactor: 2.5, nextReview: getLocalNow() }); showMsg("새 목차가 등록되었습니다."); }
      saveDB(); document.getElementById('outline-title').value = ''; document.getElementById('outline-content').value = ''; document.getElementById('outline-adder').classList.add('hidden'); renderOutlineList(); 
    }
    
    function renderOutlineList() {
      const container = document.getElementById('outline-list');
      const filterEl = document.getElementById('outline-filter-subject');
      const filter = filterEl ? filterEl.value : 'all';
      
      let filteredOutlines = db.outlines || [];
      if (filter !== 'all') { filteredOutlines = filteredOutlines.filter(o => o.subject === filter); }

      if (filteredOutlines.length === 0) { container.innerHTML = '<p class="col-span-2 text-center text-gray-400 py-10">등록된 목차가 없습니다.</p>'; return; }
      container.innerHTML = filteredOutlines.map(o => {
        const isToday = isDue(o);
        return `
        <div class="p-4 md:p-6 bg-white border ${isToday ? 'border-amber-400 bg-amber-50/10' : 'border-gray-200'} rounded-xl shadow-sm flex flex-col justify-between hover:shadow-md transition-all group">
          <div>
            <div class="flex justify-between items-start">
              <span class="text-[9px] md:text-[10px] font-bold text-amber-500 bg-amber-50 px-2 py-1 rounded-full">${o.subject}</span>
              ${isToday ? '<span class="text-[9px] md:text-[10px] font-bold text-white bg-amber-500 px-2 py-1 rounded-full animate-pulse">오늘 복습</span>' : ''}
            </div>
            <h4 class="font-extrabold text-slate-800 text-base md:text-lg mt-3 mb-2">${o.title}</h4>
          </div>
          <div class="flex justify-end gap-1 md:gap-2 mt-4">
            <button onclick="editOutline('${o.id}')" class="px-2 py-1.5 md:px-3 md:py-1.5 border border-gray-200 text-slate-600 rounded-lg text-xs font-bold hover:bg-gray-100">수정</button>
            <button onclick="deleteOutline('${o.id}')" class="px-2 py-1.5 md:px-3 md:py-1.5 border border-red-100 text-red-500 rounded-lg text-xs font-bold hover:bg-red-50">삭제</button>
            <button onclick="startBlankQuiz('${o.id}')" class="px-3 py-1.5 md:px-4 md:py-1.5 bg-amber-500 text-white rounded-lg text-xs font-bold hover:bg-amber-600 shadow-sm">퀴즈 시작</button>
          </div>
        </div>
      `}).join('');
    }

    function deleteOutline(id) { 
      customConfirm("해당 목차를 삭제하시겠습니까?", () => {
        db.outlines = db.outlines.filter(o => String(o.id) !== String(id)); saveDB(); renderOutlineList(); showMsg("삭제되었습니다."); 
      });
    }
    
    function startBlankQuiz(id) {
      blankState.outline = db.outlines.find(o => String(o.id) === String(id)); if(!blankState.outline) return;
      document.getElementById('blank-list-view').classList.add('hidden'); document.getElementById('blank-quiz-view').classList.remove('hidden');
      document.getElementById('quiz-subject').textContent = blankState.outline.subject; document.getElementById('quiz-title').textContent = blankState.outline.title;
      generateBlankQuiz();
    }
    function closeBlankQuiz() { 
      paragraphAiExpandLoading = false;
      document.getElementById('blank-quiz-view').classList.add('hidden'); 
      document.getElementById('blank-list-view').classList.remove('hidden'); 
      document.getElementById('quiz-ai-expand-btn').classList.add('hidden');
      document.getElementById('quiz-ai-expand-result').classList.add('hidden');
      renderOutlineList(); 
      renderDashboard(); 
    }
    
    function generateBlankQuiz() {
      const level = document.getElementById('quiz-level').value; 
      const lines = blankState.outline.content.split('\n'); 
      const regex = /^([\s]*[IVX]+\.|[\s]*[Ⅰ-Ⅻ]+\.?|[\s]*\d+[\.\)]|[\s]*\(\d+\)|[\s]*[①-⑳]|[\s]*[가-힣]+[\.\)]|[\s]*\([가-힣]+\)|[\s]*[㈎-㈛])(.*)$/;
      
      let parsedLines = lines.map((line, idx) => {
        let prefix = ''; let content = line; const match = line.match(regex);
        if (match) { prefix = match[1]; content = match[2].trim(); } else { const spaceMatch = line.match(/^(\s*)(.*)$/); if (spaceMatch) { prefix = spaceMatch[1]; content = spaceMatch[2]; } }
        return { id: idx, original: line, prefix, content, isBlank: false };
      });
      let candidates = parsedLines.filter(l => l.content.length > 0);
      if (level === 'all') candidates.forEach(l => l.isBlank = true);
      else if (level === '50') { candidates.sort(() => Math.random() - 0.5); candidates.slice(0, Math.ceil(candidates.length / 2)).forEach(l => l.isBlank = true); }
      else if (level === '30') { candidates.sort(() => Math.random() - 0.5); candidates.slice(0, Math.ceil(candidates.length * 0.3)).forEach(l => l.isBlank = true); }
      else if (level === 'main') candidates.forEach(l => { 
        if (l.prefix.match(/[IVX]+\.|[Ⅰ-Ⅻ]+\.?|\d+\.|[가-힣]+\./)) l.isBlank = true; 
      });

      parsedLines.sort((a,b) => a.id - b.id); blankState.lines = parsedLines; blankState.answers = parsedLines.filter(l => l.isBlank).map(l => l.content); blankState.answers.sort(() => Math.random() - 0.5); 
      
      let o = blankState.outline;
      let e = o.efactor || 2.5; let r = o.repetition || 0; let iv = o.interval || 0;
      let nextGood = r === 0 ? 1 : (r === 1 ? 6 : Math.round(iv * e));
      let nextEasy = r === 0 ? 4 : Math.round(nextGood * 1.3);
      document.getElementById('quiz-time-good').textContent = `${nextGood}일 후`;
      document.getElementById('quiz-time-easy').textContent = `${nextEasy}일 후`;

      let reviewCount = o.reviews !== undefined ? o.reviews : (r === 0 ? 0 : r);
      let statusHtml = reviewCount === 0 ? '🆕 처음' : `🔁 ${reviewCount}회독`;
      let statusClass = reviewCount === 0 ? 'text-indigo-600 bg-indigo-50' : 'text-slate-500 bg-slate-100';

      const statusEl = document.getElementById('quiz-status');
      if (statusEl) {
          statusEl.textContent = statusHtml;
          statusEl.className = `text-[10px] md:text-xs font-bold px-2 py-1 rounded-full inline-block shrink-0 ${statusClass}`;
      }
      
      document.getElementById('quiz-ai-expand-btn').classList.add('hidden');
      document.getElementById('quiz-ai-expand-result').classList.add('hidden');
      renderBlankQuizRoom();
    }
    
    function renderBlankQuizRoom() {
      const container = document.getElementById('quiz-lines'); container.innerHTML = '';
      const blankLines = blankState.lines.filter(l => l.isBlank); const maxCharLen = blankLines.length > 0 ? Math.max(...blankLines.map(l => l.content.length)) : 10; 
      const uniformWidth = `clamp(80px, ${maxCharLen + 2}ch, 100%)`;

      blankState.lines.forEach(line => {
        let indentClass = '';
        let textClass = 'text-[13px] md:text-[15px] font-medium text-slate-700';
        let prefixClass = 'font-bold text-slate-500';
        let inputClass = '';
        
        const p = line.prefix.trim();
        // 💡 계층별 들여쓰기 자동 적용 (Ⅰ - 1 - (1) - 1) - ① - ㈎)
        if (/^[IVX]+\.|^[Ⅰ-Ⅻ]+\.?/.test(p)) {
            indentClass = 'ml-0 mt-6 mb-3';
            textClass = 'text-base md:text-lg font-extrabold text-slate-800';
            prefixClass = 'text-emerald-600';
            inputClass = 'font-extrabold text-emerald-700';
        } else if (/^\d+\./.test(p)) {
            indentClass = 'ml-4 md:ml-6 mt-3 mb-2';
            textClass = 'text-[14px] md:text-[16px] font-bold text-slate-700';
        } else if (/^\(\d+\)/.test(p)) {
            indentClass = 'ml-8 md:ml-12 mb-2';
        } else if (/^\d+\)/.test(p)) {
            indentClass = 'ml-12 md:ml-16 mb-1.5';
            textClass = 'text-[12px] md:text-[14px] font-medium text-slate-600';
        } else if (/^[①-⑳]/.test(p)) {
            indentClass = 'ml-16 md:ml-20 mb-1';
            textClass = 'text-[12px] md:text-[14px] font-medium text-slate-600';
        } else if (/^[가-힣]+\.|^\([가-힣]+\)|^[㈎-㈛]/.test(p)) {
            indentClass = 'ml-20 md:ml-24 mb-1';
            textClass = 'text-[12px] md:text-[14px] font-medium text-slate-600';
        } else {
            indentClass = 'ml-4 md:ml-6 mb-1'; // 기본 여백
        }

        const row = document.createElement('div'); 
        row.className = `flex items-center flex-wrap ${indentClass} ${textClass}`; 
        
        const prefixSpan = document.createElement('span'); 
        prefixSpan.textContent = line.prefix; 
        prefixSpan.className = `mr-2 shrink-0 ${prefixClass}`; 
        row.appendChild(prefixSpan);
        
        if (line.isBlank) {
          const input = document.createElement('input'); input.type = "text"; 
          input.className = `blank-input ${inputClass}`; 
          input.dataset.answer = line.content; input.style.width = uniformWidth;
          if (/^[IVX]+\.|^[Ⅰ-Ⅻ]+\.?/.test(p)) input.style.fontSize = 'inherit';
          
          input.addEventListener('focus', (e) => { blankState.activeInput = e.target; e.target.classList.remove('correct', 'wrong'); });
          input.addEventListener('input', (e) => { e.target.classList.remove('correct', 'wrong'); }); row.appendChild(input);
        } else { 
          const contentSpan = document.createElement('span'); contentSpan.textContent = line.content; row.appendChild(contentSpan); 
        }
        container.appendChild(row);
      });
      
      const bankContainer = document.getElementById('quiz-word-bank'); bankContainer.innerHTML = '';
      blankState.answers.forEach(ans => {
        const chip = document.createElement('div'); chip.className = "word-chip"; chip.textContent = ans; chip.onclick = () => fillWordChipOutline(ans); bankContainer.appendChild(chip);
      });
      blankState.activeInput = null; const firstInput = document.querySelector('.blank-input'); if(firstInput) firstInput.focus();
      document.getElementById('quiz-check-btn').classList.remove('hidden');
      document.getElementById('quiz-sm2-buttons').classList.add('hidden');
      document.getElementById('quiz-sm2-buttons').classList.remove('grid');
    }
    
    function fillWordChipOutline(word) {
      if (blankState.activeInput) {
        blankState.activeInput.value = word; blankState.activeInput.classList.remove('correct', 'wrong');
        const inputs = Array.from(document.querySelectorAll('#quiz-lines .blank-input'));
        const nextEmpty = inputs.slice(inputs.indexOf(blankState.activeInput) + 1).find(i => !i.value) || inputs.find(i => !i.value);
        if (nextEmpty) nextEmpty.focus();
      } else { showMsg("먼저 채워넣을 빈칸을 터치(클릭)해주세요."); }
    }
    
    function checkBlankAnswers() {
      const inputs = document.querySelectorAll('#quiz-lines .blank-input'); let correctCount = 0;
      inputs.forEach(input => {
        const actual = input.dataset.answer.replace(/\s+/g, ''); const user = input.value.replace(/\s+/g, '');
        if (actual === user) { input.classList.add('correct'); input.classList.remove('wrong'); input.placeholder = ''; correctCount++; } 
        else { input.classList.add('wrong'); input.classList.remove('correct'); if (!input.value) input.placeholder = "?"; }
      });
      
      const accuracy = inputs.length > 0 ? (correctCount / inputs.length) : 0;
      document.querySelectorAll('#quiz-sm2-buttons .sm2-btn').forEach(btn => btn.classList.remove('ring-4', 'ring-offset-2', 'ring-rose-400', 'ring-orange-400', 'ring-blue-400', 'ring-emerald-400', 'animate-pulse'));

      if (accuracy === 1) { document.getElementById('quiz-btn-easy').classList.add('ring-4', 'ring-offset-2', 'ring-emerald-400', 'animate-pulse'); showMsg("🎉 100% 완벽! '쉬움'을 추천합니다."); } 
      else if (accuracy >= 0.75) { document.getElementById('quiz-btn-good').classList.add('ring-4', 'ring-offset-2', 'ring-blue-400', 'animate-pulse'); showMsg("👍 75% 이상 정답! '보통'을 추천합니다."); } 
      else if (accuracy >= 0.25) { document.getElementById('quiz-btn-hard').classList.add('ring-4', 'ring-offset-2', 'ring-orange-400', 'animate-pulse'); showMsg("🔥 25%~75% 정답. '어려움'을 추천합니다."); } 
      else { document.getElementById('quiz-btn-again').classList.add('ring-4', 'ring-offset-2', 'ring-rose-400', 'animate-pulse'); showMsg("💪 25% 미만 정답. 다시 한 번 확실히 외워봅시다!"); }
      
      document.getElementById('quiz-check-btn').classList.add('hidden');
      const btnContainer = document.getElementById('quiz-sm2-buttons');
      btnContainer.classList.remove('hidden');
      btnContainer.classList.add('grid');
      
      document.getElementById('quiz-ai-expand-btn').classList.remove('hidden');
    }

    async function generateParagraphFromOutline() {
      if (!blankState.outline) return;
      if (paragraphAiExpandLoading) return;
      const subject = String(blankState.outline.subject || '').trim();
      const title = String(blankState.outline.title || '').trim();
      const outline = String(blankState.outline.content || '').trim();
      if (!subject || !title || !outline) {
        showMsg('과목·제목·목차 정보가 필요합니다.');
        return;
      }
      if (subject.length > 100 || title.length > 200 || outline.length > 8000) {
        showMsg('입력 길이가 너무 깁니다.');
        return;
      }

      paragraphAiExpandLoading = true;
      const resEl = document.getElementById('quiz-ai-expand-result');
      resEl.classList.remove('hidden');
      resEl.innerHTML = '<div class="text-center text-purple-400 font-bold animate-pulse text-xs py-2">✨ AI가 목차를 바탕으로 답안을 전개 중입니다...</div>';

      try {
        const res = await generateParagraphViaServer({ subject, title, outline });
        resEl.innerHTML = `<strong class="text-purple-600 block mb-2"><i class="ri-quill-pen-fill"></i> AI 예시 답안:</strong> ${escapeHtml(res.paragraph).replace(/\n/g, '<br>')}`;
      } catch (e) {
        resEl.innerHTML = `<span class="text-red-500">오류 발생: ${escapeHtml(e.message)}</span>`;
      } finally {
        paragraphAiExpandLoading = false;
      }
    }

    function rateOutline(rating) {
      let outline = blankState.outline;
      let q = rating === 1 ? 0 : rating === 2 ? 3 : rating === 3 ? 4 : 5;
      let r = outline.repetition || 0; let iv = outline.interval || 0; let e = outline.efactor || 2.5;

      if (rating >= 3) {
        if (r === 0) iv = 1; else if (r === 1) iv = 6; else iv = Math.round(iv * e);
        r++;
      } else { iv = 0; r = 0; }

      e = e + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)); if (e < 1.3) e = 1.3;
      
      let currentReviewCount = outline.reviews !== undefined ? outline.reviews : (r === 0 ? 0 : r);
      outline.reviews = currentReviewCount + 1;

      let nextDate = new Date();
      if (iv === 0) nextDate.setMinutes(nextDate.getMinutes() + 1);
      else if (iv === 0.5) nextDate.setHours(nextDate.getHours() + 12);
      else nextDate.setDate(nextDate.getDate() + iv);

      outline.repetition = r; outline.interval = iv; outline.efactor = e;
      outline.nextReview = new Date(nextDate - nextDate.getTimezoneOffset()*60000).toISOString().slice(0,19);

      const idx = db.outlines.findIndex(o => o.id === outline.id);
      if (idx > -1) db.outlines[idx] = outline;
      saveDB(); 
      markStudiedToday('outline'); 
      
      // 💡 즉각적인 화면 반영 (대시보드 목차 잔여 수치)
      const dueOutlineValEl = document.getElementById('due-outline-val');
      if (dueOutlineValEl) dueOutlineValEl.textContent = db.outlines.filter(isDue).length;
      
      closeBlankQuiz();
    }

    function toggleRubricMode() {
      const mode = document.querySelector('input[name="rubric-mode"]:checked').value;
      if (mode === 'pdf') {
        document.getElementById('rubric-pdf-area').style.display = 'block';
        document.getElementById('rubric-text-area').style.display = 'none';
      } else {
        document.getElementById('rubric-pdf-area').style.display = 'none';
        document.getElementById('rubric-text-area').style.display = 'block';
      }
    }

    const examMaterialOverrides = {}; // 문항 id → 사용자가 고른 자료 적용 선택. 화면을 다시 그려도 유지한다.

    function examRoundForQuestion(q) {
      if (!q || !q.sourceRoundId || !Array.isArray(db.studyRounds)) return null;
      // 회차 id("r1" 등)는 자료마다 겹친다. 자료 id까지 같아야 같은 회차다(다른 자료의 배점표가 채점 자료에 섞이지 않게).
      return db.studyRounds.find(r => r.roundId === q.sourceRoundId && (!q.sourceMaterialId || !r.materialId || r.materialId === q.sourceMaterialId)) || null;
    }

    /** 학습자료실에서 등록한 문항의 강사 자료 적용 상태(사용자가 체크한 값을 우선) */
    function examMaterialSelection(q) {
      const adapter = window.CPLAStudyAdapter;
      if (!adapter) return { modelAnswer: true, instructorFeedback: true, gradingRubric: true };
      return examMaterialOverrides[String(q.id)] || adapter.defaultSelection(q);
    }

    /** 선택한 문항이 학습자료실 자료와 연결됐으면 적용 토글을 보여준다 */
    function renderExamLibraryMaterials(questionId) {
      const panel = document.getElementById('exam-library-materials');
      const rowsEl = document.getElementById('exam-library-material-rows');
      const noteEl = document.getElementById('exam-library-material-note');
      if (!panel || !rowsEl) return;
      const adapter = window.CPLAStudyAdapter;
      const q = questionId ? db.questions.find(x => String(x.id) === String(questionId)) : null;
      if (!q || !q.sourceMaterialId || !adapter) { panel.classList.add('hidden'); rowsEl.innerHTML = ''; return; }
      const round = examRoundForQuestion(q);
      const selection = examMaterialSelection(q); // 체크박스 표시와 채점 자료 구성이 같은 선택을 쓴다
      const atts = adapter.describeAttachments(q, round, selection);
      rowsEl.innerHTML = atts.map(a => `
        <label class="flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg bg-white border border-indigo-100 ${a.available ? '' : 'opacity-70'}">
          <span class="text-[11px] font-bold text-slate-700">${escapeHtml(a.label)} <span class="text-[10px] ${a.available ? 'text-slate-400' : 'text-rose-500'} font-bold">${a.available ? a.chars + '자' : '미등록'}</span></span>
          <input type="checkbox" class="exam-mat-toggle" data-key="${a.key}" ${a.applied ? 'checked' : ''} ${a.available ? '' : 'disabled'} onchange="refreshExamMaterialUsage()">
        </label>`).join('');
      const compose = adapter.composeForQuestion(q, round, selection);
      if (noteEl) {
        // 작업 2.24: 여러 문항 블록이 든 배점표를 현재 문항으로 확정하지 못하면 제외되고, 그 사유를 준비 화면에 보여 준다.
        const multiWarn = compose.rubricExcluded
          ? `<br><span class="text-rose-600 font-bold">⚠ ${escapeHtml(compose.blocked ? compose.message : '배점표 제외됨: ' + compose.rubricExcluded.reason)}</span>`
          : (compose.rubricBlock ? `<br><span class="text-slate-500 font-bold">강사 배점표 ${compose.rubricBlock.blockCount}개 문항 블록 중 제${escapeHtml(String(compose.rubricBlock.questionNo))}문 블록만 적용됩니다.</span>` : '');
        // 5단계: 적용 범위 때문에 빠지거나 막힌 자료, 등록 때 있었지만 지금 찾을 수 없는 자료(요구 16.5·25.5·28.3)
        const scopeWarn = (compose.blocked && !compose.rubricExcluded ? [compose.message] : (compose.scopeNotes || []).filter(n => n.key !== 'gradingRubric').map(n => n.reason))
          .concat((adapter.missingMaterials ? adapter.missingMaterials(q, round) : []).map(m => '등록 때 있던 ' + m.label + '을(를) 찾을 수 없습니다. 이 자료 없이 채점됩니다.'))
          .map(t => `<br><span class="text-rose-600 font-bold">⚠ ${escapeHtml(t)}</span>`).join('');
        noteEl.innerHTML = `${escapeHtml(adapter.noticeText())}<br><span class="${compose.exceeded ? 'text-rose-600 font-bold' : 'text-slate-400 font-bold'}">채점 자료 ${compose.length.toLocaleString()}자 / 한도 ${compose.limit.toLocaleString()}자${compose.exceeded ? ' — 초과: 자료를 끄거나 직접 줄여 주세요(자동 절단 안 함)' : ''}</span>${multiWarn}${scopeWarn}`;
      }
      panel.classList.remove('hidden');
    }

    window.refreshExamMaterialUsage = () => {
      const qid = document.getElementById('exam-question-select').value;
      const q = qid ? db.questions.find(x => String(x.id) === String(qid)) : null;
      if (q) {
        // 원래 없는 자료(비활성)는 해제로 기록하지 않는다. 기록하면 나중에 자료가 생겨도 적용되지 않는다.
        const sel = { ...examMaterialSelection(q) };
        document.querySelectorAll('#exam-library-material-rows .exam-mat-toggle').forEach(t => { if (!t.disabled) sel[t.dataset.key] = !!t.checked; });
        examMaterialOverrides[String(q.id)] = sel;
      }
      renderExamLibraryMaterials(qid);
    };

    function updateExamQList() {
      const sub = document.getElementById('exam-subject').value; const sel = document.getElementById('exam-question-select'); sel.innerHTML = '<option value="">직접 입력하기</option>';
      // 7단계(요구 12.1): 학습자료실 문항은 회차 목록(#exam-tree)에서 고른다. 이 칸이 선택 상태를 담으므로 옵션은 두되 펼친 목록에서는 숨긴다.
      const treeOn = !!(document.getElementById('exam-tree') && window.CPLAStudyStructure && window.CPLAStudyStructure.buildExamTree);
      db.questions.filter(q => q.subject === sub).forEach(q => {
        const opt = document.createElement('option'); opt.value = String(q.id);
        opt.textContent = q.sourceMaterialId
          ? `[자료실] ${q.roundLabel || '회차'} · 제${q.sourceQuestionNo || 1}문 · ${String(q.question || '').substring(0, 24)}`
          : `[추출] ${q.question.substring(0, 30)}...`;
        if (treeOn && q.sourceMaterialId) { opt.hidden = true; opt.disabled = true; }
        sel.appendChild(opt);
      });
      previewQuestion();
    }

    function previewQuestion() {
      const id = document.getElementById('exam-question-select').value;
      if (id) { const q = db.questions.find(x => String(x.id) === String(id)); if (q) document.getElementById('exam-direct-q').value = q.question; } 
      else { document.getElementById('exam-direct-q').value = ''; }
      renderExamLibraryMaterials(id);
      renderExamScopeOptions(id);
      renderExamTree();
    }

    /** 같은 자료·회차의 등록 문항(문항 번호 순). 회차 id는 자료마다 겹치므로 자료 id까지 같아야 한다. */
    function examRoundQuestions(q) {
      if (!q || !q.sourceMaterialId) return [];
      return db.questions.filter(x => x && x.sourceMaterialId === q.sourceMaterialId && x.sourceRoundId === q.sourceRoundId)
        .sort((a, b) => (Number(a.sourceQuestionNo) || 0) - (Number(b.sourceQuestionNo) || 0));
    }

    /** 6단계(작업 6.14, 요구 13.5): 학습자료실 문항이면 응시 범위(문항 전체·회차 전체·실제 물음 하나)를 고른다. 직접 입력 문제는 기존과 같다. */
    function renderExamScopeOptions(questionId) {
      const box = document.getElementById('exam-scope-box');
      const sel = document.getElementById('exam-scope-select');
      if (!box || !sel) return;
      const q = questionId ? db.questions.find(x => String(x.id) === String(questionId)) : null;
      const S = window.CPLAStudyStructure;
      if (!q || !q.sourceMaterialId) { sel.innerHTML = ''; box.classList.add('hidden'); onExamScopeChange(); return; }
      const opts = [{ value: 'question', label: `제${q.sourceQuestionNo || 1}문 전체 — 문항별 연습` }];
      const siblings = examRoundQuestions(q);
      if (siblings.length >= 2) opts.push({ value: 'round', label: `회차 전체 ${siblings.length}문항 — 정규 응시` });
      const st = q.structure;
      if (S && S.isConfirmed && S.isConfirmed(st) && !st.single) {
        (st.parts || []).forEach(p => { if (p && p.partId) opts.push({ value: 'part:' + p.partId, label: `${p.label || p.partId} — 집중 연습` }); });
      }
      const prev = sel.dataset.forQuestion === String(q.id) ? sel.value : 'question';
      sel.innerHTML = opts.map(o => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`).join('');
      sel.value = opts.some(o => o.value === prev) ? prev : 'question';
      sel.dataset.forQuestion = String(q.id);
      // 7단계(작업 7.2): 이 칸은 선택 요약이기도 하다. 학습자료실 문항이면 늘 보이고, 고를 범위가 하나뿐이면 범위 칸만 숨긴다.
      box.classList.remove('hidden');
      sel.classList.toggle('hidden', opts.length < 2);
      onExamScopeChange();
    }

    const examTreeOpen = new Set(); // 펼쳐 둔 회차(트리 노드 id). 목록을 다시 그려도 유지한다.

    /** 7단계(작업 7.1, 요구 12): 회차 중심 모의고사 목록. 회차는 접힌 채 시작하고, 항목을 누르면 고르기만 한다(시험은 시작 버튼으로만). */
    function renderExamTree() {
      const box = document.getElementById('exam-tree');
      if (!box) return;
      const S = window.CPLAStudyStructure;
      const ES = window.CPLAExamSession;
      const sub = (document.getElementById('exam-subject') || {}).value;
      const rounds = S && S.buildExamTree ? S.buildExamTree({ questions: db.questions, studyRounds: db.studyRounds }).rounds.filter(r => r.subject === sub) : [];
      if (!rounds.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
      const ms = (v, ok) => (ES && ES.maxScoreText ? ES.maxScoreText(v, ok) : '미확인');
      const selId = (document.getElementById('exam-question-select') || {}).value || '';
      const scopeEl = document.getElementById('exam-scope-select');
      const scope = scopeEl && scopeEl.value ? scopeEl.value : 'question';
      const item = (node, qid, sc, title, meta, on, cls) =>
        `<button type="button" class="exam-tree-item${cls ? ' ' + cls : ''}${on ? ' is-on' : ''}" aria-pressed="${on ? 'true' : 'false'}" data-node="${escapeHtml(node)}" data-qid="${escapeHtml(String(qid))}" data-scope="${escapeHtml(sc)}" onclick="pickExamTree(this)">` +
        `<span class="exam-tree-title">${escapeHtml(title)}</span>${meta ? `<span class="exam-tree-meta">${escapeHtml(meta)}</span>` : ''}</button>`;
      box.innerHTML = `<p class="exam-tree-head">학습자료실 회차</p>` + rounds.map(r => {
        const kids = r.children || [];
        const inRound = kids.some(c => String(c.questionId) === selId);
        // 확인된 배점만 더한다. 하나라도 미확인이면 합계를 보이지 않는다(요구 29.3).
        const allOk = kids.length > 0 && kids.every(c => c.maxScoreConfirmed === true && typeof c.maxScore === 'number' && c.maxScore > 0);
        const sum = allOk ? kids.reduce((a, c) => a + c.maxScore, 0) : null;
        const meta = [r.questionCount + '문항', sum != null ? '배점 합계 ' + sum + '점' : '배점 미확인 포함', r.materialTitle || ''].filter(Boolean).join(' · ');
        const rows = [];
        if (kids.length >= 2) rows.push(item(r.id, kids[0].questionId, 'round', '회차 전체 응시', '정규 응시 · ' + kids.length + '문항', inRound && scope === 'round', ''));
        kids.forEach(c => {
          const on = String(c.questionId) === selId;
          rows.push(item(r.id, c.questionId, 'question', c.questionNo != null ? '제' + c.questionNo + '문' : '문항', '문항별 연습 · 배점 ' + ms(c.maxScore, c.maxScoreConfirmed), on && scope === 'question', ''));
          (c.children || []).forEach(p => rows.push(item(r.id, c.questionId, 'part:' + p.partId, String(p.label || p.partId), '집중 연습', on && scope === 'part:' + p.partId, 'exam-tree-part')));
        });
        return `<details class="exam-tree-round" data-node="${escapeHtml(r.id)}"${examTreeOpen.has(r.id) || inRound ? ' open' : ''} ontoggle="examTreeToggle(this)">` +
          `<summary><span class="exam-tree-title">${escapeHtml(r.label || '회차')}</span><span class="exam-tree-meta">${escapeHtml(meta)}</span></summary>` +
          `<div class="exam-tree-body">${rows.join('')}</div></details>`;
      }).join('');
      box.classList.remove('hidden');
    }

    /** 트리에서 고른 항목을 기존 선택 칸(문제·응시 범위)에 넣는다. 시험은 시작하지 않는다(요구 12.3·13.2). */
    function pickExamTree(btn) {
      const sel = document.getElementById('exam-question-select');
      if (!btn || !btn.dataset || !sel) return;
      const { qid, scope, node } = btn.dataset;
      if (node) examTreeOpen.add(node);
      sel.value = qid;
      if (sel.value !== qid) return; // 지금 과목 목록에 없는 문항
      previewQuestion();
      const scopeEl = document.getElementById('exam-scope-select');
      if (scopeEl && scopeEl.value !== scope && Array.from(scopeEl.options).some(o => o.value === scope)) { scopeEl.value = scope; onExamScopeChange(); }
      // 목록을 다시 그렸으니 키보드 초점을 같은 항목으로 돌려 둔다.
      const again = Array.from(document.querySelectorAll('#exam-tree .exam-tree-item')).find(b => b.dataset.qid === qid && b.dataset.scope === scope);
      if (again) again.focus();
    }
    window.pickExamTree = pickExamTree;
    window.examTreeToggle = (el) => { if (!el || !el.dataset) return; if (el.open) examTreeOpen.add(el.dataset.node); else examTreeOpen.delete(el.dataset.node); };

    /** 7단계(요구 19.3): 학습자료실에서 그 회차를 펼친 모의고사 준비 화면으로 온다. 고르거나 시험을 시작하지는 않는다. */
    function openExamRound(materialId, roundId) {
      const qs = db.questions.filter(q => q && q.sourceMaterialId === materialId && q.sourceRoundId === roundId);
      navigate('exam');
      if (!qs.length || examSession) return; // 진행 중인 응시가 있으면 그 화면을 그대로 둔다
      const node = 'round:' + String(materialId) + '~' + String(roundId);
      examTreeOpen.add(node);
      ensureExamSubjectOption(qs[0].subject);
      updateExamQList();
      const d = Array.from(document.querySelectorAll('#exam-tree details')).find(x => x.dataset.node === node);
      if (d && d.scrollIntoView) d.scrollIntoView({ block: 'nearest' });
    }
    window.openExamRound = openExamRound;

    function toggleExamManager() {
      const view = document.getElementById('exam-manager-view'); view.classList.toggle('hidden');
      if(!view.classList.contains('hidden')) { document.getElementById('exam-edit-form').classList.add('hidden'); renderExamList(); }
    }

    function renderExamList() {
      const container = document.getElementById('exam-list'); const currentSubject = document.getElementById('exam-subject').value;
      const filtered = db.questions.filter(q => q.subject === currentSubject);
      if(filtered.length === 0) { container.innerHTML = '<p class="text-sm text-gray-400 py-4 text-center">이 과목에 추출된 문제가 없습니다.</p>'; return; }
      container.innerHTML = filtered.map(q => `
        <div class="p-3 bg-gray-50 border border-gray-200 rounded-lg hover:border-blue-300 transition-colors">
           <div class="flex justify-between items-start mb-2"><div class="flex items-center gap-1"><span class="text-[10px] text-blue-500 font-bold bg-blue-50 px-2 py-0.5 rounded">${q.subject}</span>${q.sourceMaterialId ? `<span class="text-[10px] text-indigo-600 font-bold bg-indigo-50 px-2 py-0.5 rounded">자료실 ${escapeHtml(q.roundLabel || '')}</span>` : ''}</div>
              <div class="flex gap-2"><button onclick="editExamQ('${q.id}')" class="px-2 py-1 bg-white border border-gray-200 text-xs font-bold text-slate-600 rounded hover:bg-gray-100">수정</button><button onclick="deleteExamQ('${q.id}')" class="px-2 py-1 border border-red-100 text-xs font-bold text-red-500 rounded hover:bg-red-50">삭제</button></div>
           </div>
           <p class="font-bold text-sm text-slate-800 mb-1 truncate">${q.question}</p>
           <p class="text-[11px] text-gray-500 truncate border-t border-gray-200 pt-1 mt-1">모범답안: ${q.rubric || '없음'}</p>
        </div>
      `).join('');
    }

    function deleteExamQ(id) { 
      customConfirm('문제를 삭제하시겠습니까?', () => {
        if (LIBRARY) LIBRARY.removeQuestion(id); // 2E 분리 회차의 문항이면 회차 문서에서 뺀다(기존 구조 문항이면 아무것도 하지 않는다)
        db.questions = db.questions.filter(q => String(q.id) !== String(id)); saveDB(); renderExamList(); updateExamQList(); showMsg("삭제되었습니다."); 
      });
    }

    function editExamQ(id) {
      const q = db.questions.find(x => String(x.id) === String(id)); if(!q) return; editingExamId = q.id;
      // 2E: 수정 화면을 연 때의 회차 판. 저장할 때 넘겨 그 사이 다른 기기가 고친 내용을 덮지 않게 한다(분리 회차가 아니면 null).
      editingExamBase = LIBRARY && q.sourceMaterialId ? LIBRARY.baseToken(q.sourceMaterialId, q.sourceRoundId) : null;
      document.getElementById('edit-exam-subject').value = q.subject; document.getElementById('edit-exam-q').value = q.question; document.getElementById('edit-exam-rubric').value = q.rubric || '';
      document.getElementById('exam-edit-form').classList.remove('hidden');
    }

    function saveExamEdit() {
      if(!editingExamId) return;
      const idx = db.questions.findIndex(x => String(x.id) === String(editingExamId));
      if(idx > -1) {
        let q = db.questions[idx];
        q.subject = document.getElementById('edit-exam-subject').value;
        const nextQuestion = document.getElementById('edit-exam-q').value.trim();
        const nextRubric = document.getElementById('edit-exam-rubric').value.trim();
        const CORE = window.CPLAStudyCore;
        if (q.sourceMaterialId && CORE && CORE.markEdited) {
          // 학습자료실에서 등록한 문항: 수정 내용을 문항에 반영하고(H5) 처음 수정할 때만 원문을 보존한다(§4.4).
          q = CORE.markEdited(q, 'question', 'sourceOriginalQuestion', nextQuestion);
          q = CORE.markEdited(q, 'rubric', 'sourceOriginalModelAnswer', nextRubric);
          db.questions[idx] = q;
        } else {
          q.question = nextQuestion;
          q.rubric = nextRubric;
        }
        if (LIBRARY && editingExamBase) LIBRARY.useBase(q.sourceMaterialId, q.sourceRoundId, editingExamBase);
        saveDB();
      }
      editingExamId = null; document.getElementById('exam-edit-form').classList.add('hidden'); renderExamList(); updateExamQList(); showMsg('문제가 성공적으로 수정되었습니다.');
    }

    function cancelExamEdit() { editingExamId = null; document.getElementById('exam-edit-form').classList.add('hidden'); }

    // PDF 텍스트 아이템을 y좌표로 줄을 묶어 표 구조를 최대한 살린다.
    function pdfItemsToText(items) {
      const lines = [];
      (items || []).forEach((it) => {
        const str = it && it.str ? it.str : '';
        if (!str.trim()) return;
        const y = it.transform ? it.transform[5] : 0;
        const x = it.transform ? it.transform[4] : 0;
        let line = null;
        for (let i = 0; i < lines.length; i++) { if (Math.abs(lines[i].y - y) <= 3) { line = lines[i]; break; } }
        if (!line) { line = { y: y, parts: [] }; lines.push(line); }
        line.parts.push({ x: x, str: str });
      });
      lines.sort((a, b) => b.y - a.y);
      return lines.map((l) => l.parts.sort((a, b) => a.x - b.x).map((p) => p.str).join(' ').replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n');
    }

    function rubricCharCount(text) { return (text || '').replace(/\s/g, '').length; }

    function renderRubricPreview(text) {
      const area = document.getElementById('rubric-preview-area');
      const box = document.getElementById('exam-rubric-preview');
      const cnt = document.getElementById('rubric-preview-count');
      if (area) area.classList.remove('hidden');
      if (box) box.value = text || '';
      if (cnt) cnt.textContent = rubricCharCount(text) + '자';
    }

    function syncRubricPreview() {
      const box = document.getElementById('exam-rubric-preview');
      const cnt = document.getElementById('rubric-preview-count');
      if (!box) return;
      examState.uploadedRubricText = box.value;
      if (cnt) cnt.textContent = rubricCharCount(box.value) + '자';
    }

    async function handleExamRubricUpload(e) {
      const file = e.target.files[0]; if(!file) return;
      const nameEl = document.getElementById('exam-rubric-name');
      if (nameEl) nameEl.innerHTML = `<i class="ri-loader-4-line mr-1"></i>${file.name} 읽는 중...`;
      try {
        const buf = await file.arrayBuffer();
        const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
        const pages = [];
        for (let i = 1; i <= pdf.numPages; i++) {
          const page = await pdf.getPage(i);
          const content = await page.getTextContent();
          pages.push(pdfItemsToText(content.items));
        }
        const text = pages.filter(Boolean).join('\n\n').trim();
        examState.uploadedRubricText = text;
        renderRubricPreview(text);
        if (nameEl) nameEl.innerHTML = `<i class="ri-check-line mr-1"></i>${file.name} 첨부완료`;
        if (rubricCharCount(text) < 50) {
          showMsg('PDF에서 글자가 거의 안 나왔어요. 스캔본이면 텍스트 입력으로 붙여넣어 주세요.');
        }
      } catch(err) {
        examState.uploadedRubricText = '';
        renderRubricPreview('');
        if (nameEl) nameEl.innerHTML = '<i class="ri-error-warning-line mr-1"></i>PDF 읽기 실패 · 텍스트로 붙여넣어 주세요';
        showMsg('PDF 읽기 실패. 스캔본이면 텍스트 입력으로 붙여넣어 주세요.');
      }
    }

    /**
     * 기록에 남길 응시 스냅샷 메타(요구 18.1·18.7·18.11): 응시 종류, 범위 식별자, 적용 자료, 자료 지문, 원본 배점(확인 여부와 함께).
     * 문제·채점 기준 원문은 기록 본문(question·rubric)에 이미 시작 시점 값으로 있다. scopeItem: composeForScope의 항목(없으면 문항 전체).
     */
    function examAttemptMeta(kind, q, scopeItem, compose) {
      const partId = scopeItem && scopeItem.partId ? scopeItem.partId : null;
      const max = scopeItem ? scopeItem.originalMaxScore : q.originalMaxScore;
      const confirmed = scopeItem ? scopeItem.maxScoreConfirmed === true : q.originalMaxScoreConfirmed === true;
      return {
        v: 1, kind,
        scope: { materialId: q.sourceMaterialId || null, roundId: q.sourceRoundId || null, questionId: q.id, partId },
        roundLabel: q.roundLabel || '',
        scopeLabel: `제${q.sourceQuestionNo || 1}문` + (partId ? ' ' + ((scopeItem && scopeItem.label) || partId) : ''),
        originalMaxScore: typeof max === 'number' ? max : null,
        maxScoreConfirmed: confirmed && typeof max === 'number',
        materialRev: examSourceFingerprint(q),
        applied: compose && Array.isArray(compose.applied) ? compose.applied.slice() : [],
      };
    }

    /**
     * 6단계(작업 6.14, 요구 13·14.1·15.1·15.2): 회차 전체(정규 응시) 또는 물음 하나(집중 연습)를 시작한다.
     * 문제·채점 자료는 어댑터의 범위 구성(composeForScope)이 만들고, 시작 시점 값을 세션 항목에 보존한다. 하나라도 막히면 시작하지 않는다.
     */
    function startScopedExam(selQ, choice, mode, time) {
      const ADP = window.CPLAStudyAdapter;
      if (!ADP || !ADP.composeForScope || !window.CPLAStudyStructure) { showMsg('응시 범위 모듈을 불러오지 못해 시작하지 않았습니다. 새로고침한 뒤 다시 시도해 주세요.'); return; }
      const isRound = choice === 'round';
      const targets = isRound
        ? examRoundQuestions(selQ).map(q => ({ q, scope: { questionId: q.id } }))
        : [{ q: selQ, scope: { questionId: selQ.id, partId: choice.slice(5) } }];
      const notes = [];
      const rMode = document.querySelector('input[name="rubric-mode"]:checked');
      const extra = (rMode && rMode.value === 'text' ? document.getElementById('exam-rubric-text').value : examState.uploadedRubricText || '').trim();
      if (extra) notes.push('회차·물음 응시에는 직접 붙인 채점평·채점 기준을 쓰지 않습니다(다른 문항 기준이 섞이지 않게). 학습자료실 자료만 적용합니다.');
      const build = (confirmCommon) => targets.map(t => ({ t, r: ADP.composeForScope(db, t.scope, examMaterialSelection(t.q), confirmCommon ? { confirmCommon: true } : {}) }));
      let built = build(false);
      if (built.some(b => b.r.needsConfirm)) {
        // [취소]는 시험을 시작하지 않는다. 세션·타이머를 만들기 전이라 아무 상태도 바뀌지 않는다.
        const msg = ADP.commonConfirmMessage(examRoundForQuestion(selQ)) + (isRound ? '\n\n회차 전체 응시에서는 소속을 정하지 않은 공통 지문을 이 회차의 해당 문항에 함께 붙입니다.' : '');
        if (!window.confirm(msg)) { showMsg('공통 지문 확인이 취소되어 시험을 시작하지 않았습니다.'); return; }
        built = build(true);
      }
      const noOf = (q) => '제' + (q.sourceQuestionNo || '?') + '문';
      const blocked = built.filter(b => b.r.blocked || !b.r.items.length);
      if (blocked.length) { showMsg(blocked.map(b => noOf(b.t.q) + ': ' + (b.r.messages.join(' ') || '응시 범위를 확인하지 못했습니다.')).join(' ')); return; }
      const ES = EXAM_SESSION;
      const items = built.map(b => {
        const it = b.r.items[0];
        const q = b.t.q;
        b.r.messages.forEach(m => notes.push(noOf(q) + ': ' + m));
        (b.r.warnings || []).forEach(w => notes.push(noOf(q) + ': ' + w.message));
        const missing = ADP.missingMaterials ? ADP.missingMaterials(q, examRoundForQuestion(q)) : [];
        if (missing.length) notes.push(noOf(q) + ': 등록 때 있던 ' + missing.map(m => m.label).join('·') + '을(를) 찾을 수 없어 빼고 채점합니다.');
        const rp = ES.annotateDecision(it.questionText);
        if (!rp.run) notes.push(noOf(q) + ': ' + rp.reason);
        return {
          itemId: it.kind === 'part' ? 'p:' + q.id + ':' + it.partId : 'q:' + q.id,
          label: noOf(q) + (it.kind === 'part' ? ' ' + (it.label || it.partId) : ''),
          subject: q.subject, question: it.questionText, rubric: it.rubricText, time: mode === 'untimed' ? 0 : time,
          scope: { sourceMaterialId: String(q.sourceMaterialId || '') || null, sourceRoundId: String(q.sourceRoundId || '') || null, sourceQuestionId: String(q.id) },
          materialHash: examSourceFingerprint(q), answers: {}, currPage: 1, totalPage: ES.SHEET_MAX_PAGES,
          attempt: examAttemptMeta(isRound ? 'regular' : 'part', q, it, it.meta && it.meta.rubric),
        };
      });
      const first = items[0];
      if (examState.timer) clearInterval(examState.timer);
      examState = {
        subject: first.subject, question: first.question, rubric: first.rubric, time: first.time, seconds: mode === 'untimed' ? 0 : time * 60,
        totalPage: first.totalPage, currPage: 1, answers: {}, timer: null, uploadedRubricText: examState.uploadedRubricText, isSubmitting: false,
        sourceMaterialId: first.scope.sourceMaterialId, sourceRoundId: first.scope.sourceRoundId, sourceQuestionId: first.scope.sourceQuestionId,
        mode, attempt: first.attempt,
      };
      examRoundView = null;
      openExamSession({
        totalSeconds: examState.seconds, mode, attemptKind: isRound ? 'regular' : 'part',
        groupId: isRound ? 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7) : undefined,
        items,
      });
      renderRoundPanel();
      enterExamRoom(false);
      if (notes.length) showMsg(notes.join(' '));
    }

    function startExam() {
      // 보존된 임시 답안을 새 시험이 덮어쓰지 않게 한다(27.10). 복구 확인이 끝나고 처리(이어 풀기·삭제)된 뒤에만 시작한다.
      if (!examRecoveryChecked) { showMsg('임시 답안을 확인하는 중입니다. 잠시 후 다시 시작해 주세요.'); return; }
      if (examRecovery) { showMsg('이어서 풀 수 있는 임시 답안이 있습니다. 이어 풀거나 삭제한 뒤 새로 시작해 주세요.'); return; }
      // 새로고침 뒤 복구한 저장 못한 결과가 남아 있으면 새 시험이 그 세션을 덮지 않게 한다(27.10).
      if (pendingExamSave && pendingExamSave.recovered) { showMsg('저장하지 못한 채점 결과가 있습니다. 먼저 다시 저장하거나 내보내 주세요.'); renderExamPendingPanel(); return; }
      if (examSession) {
        // 제출한 회차 응시는 답안 화면이 아니라 채점 상태로 돌아간다(완료 문항을 다시 채점하지 않게).
        if (examSession.grading) { showMsg('채점이 끝나지 않은 회차 응시가 있습니다. 아래 회차 결과에서 이어서 채점하거나 마쳐 주세요.'); renderRoundPanel(); return; }
        showMsg('작성 중인 시험이 있어 시험 화면으로 돌아갑니다.');
        document.getElementById('exam-setup').style.display = 'none'; document.getElementById('exam-room').style.display = 'block';
        return;
      }
      const sub = document.getElementById('exam-subject').value;
      const qText = document.getElementById('exam-direct-q').value.trim();
      const time = parseInt(document.getElementById('exam-time').value);
      const id = document.getElementById('exam-question-select').value;
      
      let baseRubric = '';
      const selQ = id ? db.questions.find(x => String(x.id) === String(id)) : null;
      if (selQ && !selQ.sourceMaterialId) baseRubric = selQ.rubric;

      // 6단계(작업 6.14, 요구 13.5·26.4·26.7·26.10·26.11): 응시 범위와 방식. 정규 응시는 회차 전체만이고, 그 밖은 연습(일시정지)·시간 제한 없음이다.
      const scopeChoice = selQ && selQ.sourceMaterialId ? examScopeChoice() : 'question';
      const modeEl = document.getElementById('exam-mode');
      const mode = scopeChoice === 'round' ? 'regular' : (modeEl && modeEl.value === 'untimed' ? 'untimed' : 'practice');
      if (mode !== 'untimed' && !(Number.isInteger(time) && time >= 1 && time <= 600)) { showMsg('시험 시간을 1~600분 사이의 정수(분)로 입력해 주세요.'); return; }
      if (scopeChoice !== 'question') { startScopedExam(selQ, scopeChoice, mode, time); return; }

      let finalRubricInput = '';
      const rMode = document.querySelector('input[name="rubric-mode"]:checked').value;
      if (rMode === 'text') {
        finalRubricInput = document.getElementById('exam-rubric-text').value.trim();
      } else {
        finalRubricInput = examState.uploadedRubricText || '';
      }

      // 학습자료실 연결 문항은 채점 직전에 승인·활성 자료만 조합한다(채점 엔진은 그대로).
      let libraryCompose = null;
      const startNotes = []; // 시작할 때 함께 알릴 안내(한 번에 보여 준다)
      if (selQ && selQ.sourceMaterialId && window.CPLAStudyAdapter) {
        libraryCompose = window.CPLAStudyAdapter.composeForQuestion(selQ, examRoundForQuestion(selQ), examMaterialSelection(selQ));
        if (libraryCompose.empty || libraryCompose.exceeded || libraryCompose.blocked) {
          showMsg(libraryCompose.message);
          return;
        }
        // 요구 28.3: 등록 때 있던 강사 자료를 지금 찾을 수 없으면 조용히 채점하지 않고 알린다.
        const missing = window.CPLAStudyAdapter.missingMaterials ? window.CPLAStudyAdapter.missingMaterials(selQ, examRoundForQuestion(selQ)) : [];
        if (missing.length) startNotes.push('등록 때 있던 ' + missing.map(m => m.label).join('·') + '을(를) 찾을 수 없어 빼고 채점합니다. 학습자료실에서 자료를 확인해 주세요.');
        (libraryCompose.scopeNotes || []).filter(n => n.key !== 'gradingRubric').forEach(n => startNotes.push(n.reason));
      }

      // '동일 조건 다시 풀기'로 복원한 기준표는 이미 [기본 모범답안 및 배점]·[강사 채점평…] 헤더를 갖고 있다.
      // 그대로 넣어 헤더가 중복되거나 배점표가 채점평으로 잘못 묶이지 않게 한다.
      const hasBaseHeader = /\[기본 모범답안/.test(finalRubricInput);
      const hasNoteHeader = /\[강사 채점평 및 주의사항/.test(finalRubricInput);

      let combinedRubric = '';
      if (libraryCompose) {
        combinedRubric = libraryCompose.text;
        if (finalRubricInput) combinedRubric += (combinedRubric ? '\n\n' : '') + finalRubricInput;
        // 28,000자는 원문 길이(공백 포함) 기준이다. 넘치면 자르지 않고 시작을 막는다.
        if (combinedRubric.length > 28000) {
          showMsg('채점 자료가 ' + combinedRubric.length.toLocaleString() + '자로 한도(28,000자)를 넘습니다. 자동으로 자르지 않았습니다. 적용할 자료를 줄이거나 직접 편집해 주세요.');
          return;
        }
      } else {
        if (baseRubric && !hasBaseHeader) combinedRubric += `[기본 모범답안 및 배점]\n${baseRubric}\n\n`;
        if (finalRubricInput) {
          if (hasBaseHeader || hasNoteHeader) combinedRubric += finalRubricInput;
          else combinedRubric += `[강사 채점평 및 주의사항 (가장 중요하게 반영할 것)]\n${finalRubricInput}`;
        }
      }

      if (!qText) { showMsg("문제를 입력해주세요."); return; }

      // 회차 공통 지문(작업 2.25): 응시 화면과 채점 요청이 같은 문자열을 쓰도록 여기서 한 번만 합성한다.
      // 적용 문항을 확정할 수 없으면 확인을 받고, 확인 결과는 이번 응시에만 쓴다(회차 레코드에 저장하지 않음).
      let finalQuestion = qText;
      if (selQ && selQ.sourceMaterialId && window.CPLAStudyAdapter && window.CPLAStudyAdapter.composeQuestionText) {
        const qRound = examRoundForQuestion(selQ);
        let qc = window.CPLAStudyAdapter.composeQuestionText(selQ, qRound, qText, { questions: db.questions });
        // 5단계(요구 11.6): 지정한 참조 지문을 찾지 못하면 임의로 연결하지 않고 시작하지 않는다.
        if (qc.blocked) { showMsg(qc.message); return; }
        if (qc.needsConfirm) {
          // [취소]는 시험을 시작하지 않는다. 아래 examState·세션·타이머 생성 전에 끝내므로 아무 상태도 바뀌지 않는다.
          if (!window.confirm(window.CPLAStudyAdapter.commonConfirmMessage(qRound))) { showMsg('공통 지문 확인이 취소되어 시험을 시작하지 않았습니다.'); return; }
          qc = window.CPLAStudyAdapter.composeQuestionText(selQ, qRound, qText, { questions: db.questions, confirmCommon: true });
        }
        if (qc.exceeded) { showMsg(qc.message); return; }
        finalQuestion = qc.text;
      }

      // 요구 17.1·17.2·17.5·17.7: 모든 문제(직접 입력 포함)의 최종 문제·채점 기준 길이를 서버와 같은 한도로 먼저 잰다. 넘으면 자르지 않고 시작하지 않는다.
      const startLimits = window.CPLAStudyAdapter && window.CPLAStudyAdapter.checkRequestLimits
        ? window.CPLAStudyAdapter.checkRequestLimits({ question: finalQuestion, rubric: combinedRubric }) : null;
      if (startLimits && !startLimits.ok) { showMsg(startLimits.message); return; }
      // 요구 8.12·30.4: 빨간펜 한도만 넘으면 응시·채점은 진행하고 첨삭 제한 사유를 미리 알린다.
      const redpenPlan = window.CPLAExamSession && window.CPLAExamSession.annotateDecision ? window.CPLAExamSession.annotateDecision(finalQuestion) : null;
      if (redpenPlan && !redpenPlan.run) startNotes.push(redpenPlan.reason);

      if (examState.timer) clearInterval(examState.timer);
      // 답안지 장 수는 시험시간과 따로 정한다(요구 26.3·26.5). 학습자료실 문항은 문항별 연습으로 분류하고, 직접 입력 문제는 기존 기록처럼 분류하지 않는다(요구 18.1·18.2).
      examState = { subject: sub, question: finalQuestion, rubric: combinedRubric, time: mode === 'untimed' ? 0 : time, seconds: mode === 'untimed' ? 0 : time * 60, totalPage: EXAM_SESSION.SHEET_MAX_PAGES, currPage: 1, answers: {}, timer: null, uploadedRubricText: examState.uploadedRubricText, isSubmitting: false, sourceMaterialId: selQ && selQ.sourceMaterialId ? selQ.sourceMaterialId : null, sourceRoundId: selQ && selQ.sourceRoundId ? selQ.sourceRoundId : null, sourceQuestionId: id || null, mode, attempt: selQ && selQ.sourceMaterialId ? examAttemptMeta('question', selQ, null, libraryCompose) : examRetryAttemptFor(qText) };

      beginExamSession(selQ);
      enterExamRoom(false);
      // 배점표가 제외된 채 시작하면(모범답안·채점평만 사용) 시작 화면에서도 사유를 알린다.
      if (libraryCompose && libraryCompose.rubricExcluded) showMsg('배점표 제외됨: ' + libraryCompose.rubricExcluded.reason + (startNotes.length ? ' ' + startNotes.join(' ') : ''));
      else if (startNotes.length) showMsg(startNotes.join(' '));
    }

    /** 시험 화면을 열고 타이머를 돌린다. 새 시작과 임시 답안 복구가 함께 쓴다(expired: 복구 시 남은 시간이 0이면 자동 제출하지 않는다). */
    function enterExamRoom(expired) {
      document.getElementById('room-subject').textContent = examState.subject;
      document.getElementById('room-q-full').textContent = examState.question; document.getElementById('room-total-page').textContent = examState.totalPage;
      renderExamPassage();
      document.getElementById('char-count').textContent = '0';
      document.getElementById('exam-setup').style.display = 'none'; document.getElementById('exam-room').style.display = 'block';
      document.getElementById('page-exam').classList.add('exam-running');

      renderExamItemTabs();
      renderAnswerSheet();
      // 시험 시작 시 지문 패널은 기본으로 펼친 상태에서 시작한다.
      try { toggleExamPassage(true); } catch (e) {}
      updateTimerDisplay();
      syncExamFullscreenButton();
      syncExamPauseButton();
      if (expired) {
        // 정규 응시(회차 전체)는 시간이 끝나면 편집을 잠그고 답안을 보존한다(요구 26.9). 한 문항 응시는 기존처럼 확인 뒤 직접 제출한다.
        if (examSession && examSession.items.length > 1) examState.locked = true;
        applyExamLock();
        showMsg('시험 시간이 이미 지났습니다. 작성한 답안은 그대로이며, 확인한 뒤 직접 제출해 주세요.');
        return;
      }
      examState.timer = setInterval(examTimerTick, 1000);
    }

    /** 1초마다 남은 시간을 세션의 종료 예정 시각(연습은 멈춘 값)으로 다시 계산한다(요구 26.7·26.8, Property 22). 시간 제한 없음은 경과 시간을 보인다. */
    function examTimerTick() {
      const s = examSession;
      const mode = s ? EXAM_SESSION.modeOf(s) : 'regular';
      if (s && mode === 'untimed') { examState.seconds = EXAM_SESSION.elapsedSeconds(s, Date.now()); updateTimerDisplay(); return; }
      examState.seconds = s ? EXAM_SESSION.remainingSeconds(s, Date.now()) : examState.seconds - 1;
      updateTimerDisplay();
      if ((s && s.timer && s.timer.paused) || examState.seconds > 0) return;
      clearInterval(examState.timer);
      if (s && s.items.length > 1) {
        examState.locked = true;
        applyExamLock();
        saveExamSessionNow();
        showMsg('⏰ 시간이 종료되었습니다. 작성한 답안은 그대로 보존했고 더 고칠 수 없습니다. 확인한 뒤 제출해 주세요.');
        return;
      }
      showMsg("⏰ 시간이 종료되었습니다! 자동 제출합니다."); performSubmitExam();
    }

    function updateTimerDisplay() {
      const sec = Math.max(0, Math.floor(Number(examState.seconds) || 0));
      const m = Math.floor(sec / 60).toString().padStart(2, '0'); const s = (sec % 60).toString().padStart(2, '0');
      const el = document.getElementById('timer'); el.textContent = `${m}:${s}`;
      if (sec < 300 && examState.mode !== 'untimed') el.classList.add('text-rose-500'); else el.classList.remove('text-rose-500');
    }

    /** 답안을 고칠 수 없는 상태: 정규 응시 시간 종료, 연습 일시정지, 회차 채점 시작 뒤(요구 26.9) */
    function examEditingLocked() {
      return !!(examState.locked || (examSession && (examSession.grading || (examSession.timer && examSession.timer.paused))));
    }

    function applyExamLock() {
      const locked = examEditingLocked();
      document.querySelectorAll('#answer-lines .row-input').forEach(el => { el.readOnly = locked; });
      const sheet = document.getElementById('answer-sheet');
      if (sheet) sheet.classList.toggle('opacity-60', locked);
    }

    function syncExamPauseButton() {
      const btn = document.getElementById('exam-pause-btn');
      if (!btn) return;
      const pausable = !!examSession && EXAM_SESSION.modeOf(examSession) !== 'regular' && !examSession.grading;
      btn.classList.toggle('hidden', !pausable);
      btn.textContent = examSession && examSession.timer && examSession.timer.paused ? '▶ 재개' : '⏸ 일시정지';
    }

    /** 회차 전체 응시의 문항 탭(요구 14.1·14.2). 문항마다 답안을 따로 둔다. 한 문항 응시에서는 숨긴다. */
    function renderExamItemTabs() {
      const box = document.getElementById('exam-item-tabs');
      if (!box) return;
      const s = examSession;
      if (!s || s.items.length < 2) { box.classList.add('hidden'); box.innerHTML = ''; return; }
      box.innerHTML = s.items.map((it, i) => {
        const on = i === s.activeIndex;
        const chars = Object.values(on ? examState.answers : it.answers).join('').length;
        return `<button type="button" role="tab" aria-selected="${on}" onclick="switchExamItem(${i})" class="px-3 py-1.5 rounded-lg border text-[11px] md:text-xs font-extrabold ${on ? 'bg-slate-900 text-white border-slate-900' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}">${escapeHtml(it.label || '문항 ' + (i + 1))} <span class="font-bold ${on ? 'text-slate-300' : 'text-slate-400'}">${chars.toLocaleString()}자</span></button>`;
      }).join('');
      box.classList.remove('hidden');
    }

    /** 다른 문항으로 옮긴다. 지금 답안을 먼저 세션에 넣고 바로 저장한다(요구 27.2). 타이머는 회차 공통 하나다(요구 26.7). */
    function switchExamItem(i) {
      const s = examSession;
      if (!s || !s.items[i] || i === s.activeIndex) return;
      flushExamActiveItem();
      s.activeIndex = i;
      const it = s.items[i];
      Object.assign(examState, {
        subject: it.subject, question: it.question, rubric: it.rubric, time: it.time,
        totalPage: it.totalPage, currPage: Math.min(it.currPage, it.totalPage), answers: { ...it.answers },
        sourceMaterialId: it.scope.sourceMaterialId, sourceRoundId: it.scope.sourceRoundId, sourceQuestionId: it.scope.sourceQuestionId,
        attempt: it.attempt || null,
      });
      document.getElementById('room-subject').textContent = examState.subject;
      document.getElementById('room-q-full').textContent = examState.question;
      renderExamPassage();
      document.getElementById('room-total-page').textContent = examState.totalPage;
      renderExamItemTabs();
      renderAnswerSheet();
      saveExamSessionNow();
    }
    window.switchExamItem = switchExamItem;

    const ANSWER_FONT_PX = 15;
    function measureAnswerCharWidth(fontPx) {
      fontPx = fontPx || ANSWER_FONT_PX;
      const probe = document.createElement('span');
      probe.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;letter-spacing:0;font-size:" + fontPx + "px;font-family:'Nanum Gothic Coding','D2Coding','Courier New',monospace";
      probe.textContent = '가'.repeat(MAX_CHARS_PER_LINE);
      document.body.appendChild(probe);
      const w = probe.getBoundingClientRect().width / MAX_CHARS_PER_LINE;
      probe.remove();
      return w;
    }

    function fitAnswerRowFonts(container) {
      const wrap = (container || document).querySelector('.row-input-wrapper');
      const input = (container || document).querySelector('.row-input');
      if (!wrap || !input) return;
      const avail = wrap.clientWidth - 20;
      if (avail <= 0) return;
      let fontPx = Math.min(26, Math.floor((avail / MAX_CHARS_PER_LINE / 0.93) * 2) / 2);
      fontPx = Math.max(11, fontPx);
      let guard = 0;
      while (fontPx > 10 && Math.ceil(measureAnswerCharWidth(fontPx) * MAX_CHARS_PER_LINE) > avail && guard++ < 40) fontPx -= 0.5;
      (container || document).querySelectorAll('.row-input').forEach(el => { el.style.fontSize = fontPx + 'px'; });
    }

    function syncAnswerRowMeta(input) {
      const val = input.value;
      examState.answers[input.dataset.key] = val;
      scheduleExamSessionSave();
      const ind = input.closest('.answer-row')?.querySelector('.char-indicator');
      if (ind) {
        ind.textContent = `${val.length}/${MAX_CHARS_PER_LINE}`;
        ind.classList.toggle('full', val.length >= MAX_CHARS_PER_LINE);
      }
    }

    function refreshAnswerTotal() {
      const el = document.getElementById('char-count');
      if (el) el.textContent = Object.values(examState.answers).join('').length;
    }

    // 줄마다 입력창을 그대로 두고, 40자를 넘기지 않게 막은 뒤 다음 줄로 자동 이동한다.
    function syncRowIndicator(input) {
      syncAnswerRowMeta(input);
    }

    function advanceIfFull(input, idx) {
      const inputs = Array.from(document.querySelectorAll('#answer-lines .row-input'));
      if (document.activeElement !== input) return;
      if (input.value.length >= MAX_CHARS_PER_LINE && idx < inputs.length - 1) {
        const next = inputs[idx + 1];
        next.focus();
        try { next.setSelectionRange(0, 0); } catch (e) {}
      }
    }

    function distributePaste(input, idx, text) {
      if (examEditingLocked()) return; // 잠긴 답안지(시간 종료·일시정지·채점 중)에는 붙여넣기·기호 삽입도 하지 않는다
      const inputs = Array.from(document.querySelectorAll('#answer-lines .row-input'));
      const startPos = input.selectionStart;
      const head = input.value.slice(0, startPos) + text + input.value.slice(input.selectionEnd);
      input.value = head;
      let rest = '';
      if (input.value.length > MAX_CHARS_PER_LINE) {
        rest = input.value.slice(MAX_CHARS_PER_LINE);
        input.value = input.value.slice(0, MAX_CHARS_PER_LINE);
      }
      syncRowIndicator(input);
      let target = input;
      for (let i = idx + 1; i < inputs.length && rest; i++) {
        const room = MAX_CHARS_PER_LINE - inputs[i].value.length;
        if (room <= 0) continue;
        const take = rest.slice(0, room);
        inputs[i].value += take;
        rest = rest.slice(take.length);
        syncRowIndicator(inputs[i]);
        target = inputs[i];
      }
      refreshAnswerTotal();
      target.focus();
      try { target.setSelectionRange(target.value.length, target.value.length); } catch (e) {}
    }

    let lastAnswerInput = null;
    const SYMBOL_GROUPS = {
      roman: { label: '로마자', items: ['Ⅰ','Ⅱ','Ⅲ','Ⅳ','Ⅴ','Ⅵ','Ⅶ','Ⅷ','Ⅸ','Ⅹ'] },
      circle: { label: '동그라미 숫자', items: ['①','②','③','④','⑤','⑥','⑦','⑧','⑨','⑩'] },
      paren: { label: '괄호 숫자', items: ['⑴','⑵','⑶','⑷','⑸','⑹','⑺','⑻','⑼','⑽'] },
      custom: { label: '기타', items: [] }
    };

    const CUSTOM_SYMBOLS_KEY = 'cpla_custom_symbols';

    function getCustomSymbols() {
      try {
        const raw = localStorage.getItem(CUSTOM_SYMBOLS_KEY);
        const arr = raw ? JSON.parse(raw) : [];
        return Array.isArray(arr) ? arr.slice(0, 30) : [];
      } catch (e) { return []; }
    }

    function saveCustomSymbols(arr) {
      try { localStorage.setItem(CUSTOM_SYMBOLS_KEY, JSON.stringify(arr.slice(0, 30))); } catch (e) {}
    }

    function addCustomSymbol(ch) {
      const v = String(ch || '').trim().slice(0, 6);
      if (!v) return;
      const arr = getCustomSymbols();
      if (arr.includes(v)) return;
      arr.push(v);
      saveCustomSymbols(arr);
    }

    function closeSymbolMenu() {
      const menu = document.getElementById('symbol-menu');
      if (menu) { menu.classList.add('hidden'); menu.innerHTML = ''; }
      document.querySelectorAll('#symbol-palette .sym-btn').forEach(b => b.classList.remove('is-active'));
    }

    function openSymbolMenu(kind, btn) {
      const menu = document.getElementById('symbol-menu');
      const group = SYMBOL_GROUPS[kind];
      if (!menu || !group) return;
      if (menu.dataset.kind === kind && !menu.classList.contains('hidden')) { closeSymbolMenu(); return; }
      menu.innerHTML = '';
      const items = kind === 'custom' ? getCustomSymbols() : group.items;
      if (kind === 'custom') {
        menu.style.gridTemplateColumns = 'repeat(5, minmax(0, 1fr))';
        menu.style.width = '228px';
      } else {
        menu.style.gridTemplateColumns = '';
        menu.style.width = '';
      }
      items.forEach(ch => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'sym-btn'; b.dataset.sym = ch; b.textContent = ch;
        b.addEventListener('click', () => { insertExamSymbol(ch); closeSymbolMenu(); });
        menu.appendChild(b);
      });
      if (kind === 'custom') {
        const row = document.createElement('div');
        row.className = 'col-span-5 flex items-center gap-1 mt-1';
        const input = document.createElement('input');
        input.type = 'text'; input.id = 'sym-input'; input.placeholder = '기호 입력 (예: ㉮)';
        input.className = 'flex-1 min-w-0 px-2 py-1 border border-slate-200 rounded-md text-[11px] outline-none focus:border-emerald-400';
        const add = document.createElement('button');
        add.type = 'button'; add.id = 'sym-add'; add.className = 'sym-btn'; add.textContent = '추가';
        add.addEventListener('click', () => {
          addCustomSymbol(input.value);
          input.value = '';
          openSymbolMenu('custom', btn);
        });
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add.click(); } });
        row.appendChild(input); row.appendChild(add);
        menu.appendChild(row);
      }
      document.querySelectorAll('#symbol-palette .sym-btn').forEach(b => b.classList.remove('is-active'));
      if (btn) btn.classList.add('is-active');
      menu.dataset.kind = kind;
      menu.classList.remove('hidden');
      const r = btn ? btn.getBoundingClientRect() : { left: 20, bottom: 80 };
      const w = menu.offsetWidth || 210;
      menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
      menu.style.top = Math.round(r.bottom + 6) + 'px';
    }

    document.addEventListener('click', (e) => {
      if (!e.target.closest('#symbol-menu') && !e.target.closest('#symbol-palette')) closeSymbolMenu();
    });
    window.addEventListener('scroll', () => closeSymbolMenu(), true);



    function insertExamSymbol(sym) {
      const inputs = Array.from(document.querySelectorAll('#answer-lines .row-input'));
      if (!inputs.length) return;
      let input = lastAnswerInput && document.contains(lastAnswerInput) ? lastAnswerInput : document.activeElement;
      if (!input || !input.classList || !input.classList.contains('row-input')) {
        input = inputs.find(i => !i.value) || inputs[0];
      }
      const idx = inputs.indexOf(input);
      if (idx < 0) return;
      input.focus();
      try { distributePaste(input, idx, sym); } catch (e) { /* 무시 */ }
      lastAnswerInput = input;
    }

    function renderAnswerSheet() {
      const container = document.getElementById('answer-lines');
      container.innerHTML = '';
      for (let i = 1; i <= LINES_PER_PAGE; i++) {
        const key = `${examState.currPage}-${i}`;
        const savedVal = (examState.answers[key] || '').slice(0, MAX_CHARS_PER_LINE);
        const row = document.createElement('div'); row.className = 'answer-row';
        const numDiv = document.createElement('div'); numDiv.className = 'row-num'; numDiv.textContent = i;
        const wrapDiv = document.createElement('div'); wrapDiv.className = 'row-input-wrapper';
        const input = document.createElement('input');
        input.type = 'text'; input.className = 'row-input'; input.dataset.key = key; input.value = savedVal;
        input.autocomplete = 'off'; input.spellcheck = false; input.maxLength = MAX_CHARS_PER_LINE; input.readOnly = examEditingLocked();
        const indicator = document.createElement('span'); indicator.className = 'char-indicator';
        indicator.textContent = `${savedVal.length}/${MAX_CHARS_PER_LINE}`;
        if (savedVal.length >= MAX_CHARS_PER_LINE) indicator.classList.add('full');
        wrapDiv.appendChild(input); row.appendChild(numDiv); row.appendChild(wrapDiv); row.appendChild(indicator);
        container.appendChild(row);
      }
      const currEl = document.getElementById('room-curr-page'); if (currEl) currEl.textContent = examState.currPage;
      const currBottom = document.getElementById('room-curr-page-bottom'); if (currBottom) currBottom.textContent = examState.currPage;
      const totalBottom = document.getElementById('room-total-page-bottom'); if (totalBottom) totalBottom.textContent = examState.totalPage;
      refreshAnswerTotal();
      fitAnswerRowFonts(container);
      applyExamLock();

      const inputs = container.querySelectorAll('.row-input');
      inputs.forEach((input, idx) => {
        input.addEventListener('focus', () => { lastAnswerInput = input; });
        input.addEventListener('compositionstart', () => { input.dataset.composing = '1'; });
        input.addEventListener('compositionend', () => {
          delete input.dataset.composing;
          syncRowIndicator(input); refreshAnswerTotal();
          setTimeout(() => advanceIfFull(input, idx), 0);
        });
        input.addEventListener('input', () => {
          syncRowIndicator(input); refreshAnswerTotal();
          if (input.dataset.composing === '1') return;
          advanceIfFull(input, idx);
        });
        input.addEventListener('paste', (e) => {
          const text = (e.clipboardData || window.clipboardData).getData('text');
          if (!text) return;
          e.preventDefault();
          distributePaste(input, idx, text.replace(/\r?\n/g, ''));
        });
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); if (idx < inputs.length - 1) { inputs[idx + 1].focus(); inputs[idx + 1].setSelectionRange(0, 0); } else changePage(1); }
          else if (e.key === 'Backspace' && e.target.selectionStart === 0 && e.target.selectionEnd === 0 && idx > 0) { e.preventDefault(); const prev = inputs[idx - 1]; prev.focus(); prev.setSelectionRange(prev.value.length, prev.value.length); }
          else if (e.key === 'ArrowLeft' && e.target.selectionStart === 0 && idx > 0) { e.preventDefault(); const prev = inputs[idx - 1]; prev.focus(); prev.setSelectionRange(prev.value.length, prev.value.length); }
          else if (e.key === 'ArrowRight' && e.target.selectionStart === e.target.value.length && idx < inputs.length - 1) { e.preventDefault(); inputs[idx + 1].focus(); inputs[idx + 1].setSelectionRange(0, 0); }
          else if (e.key === 'ArrowUp' && idx > 0) { e.preventDefault(); inputs[idx - 1].focus(); }
          else if (e.key === 'ArrowDown' && idx < inputs.length - 1) { e.preventDefault(); inputs[idx + 1].focus(); }
        });
      });
      if (inputs.length > 0) {
        const firstEmpty = Array.from(inputs).find(i => !i.value) || inputs[inputs.length - 1];
        firstEmpty.focus();
        try { firstEmpty.setSelectionRange(firstEmpty.value.length, firstEmpty.value.length); } catch (e) {}
      }
    }

    /** 집중 연습이면 그 물음의 앞 지문·추가 사실관계 원문(표시용). 구조를 다시 찾지 못하면 null(나누지 않음). */
    function examPartPieces() {
      const a = examState && examState.attempt;
      const sc = a && a.scope;
      const S = window.CPLAStudyStructure;
      if (!a || a.kind !== 'part' || !sc || !sc.partId || !S || !S.revalidateStructure || !S.isConfirmed) return null;
      const q = db.questions.find(x => String(x.id) === String(sc.questionId));
      if (!q || !q.structure) return null;
      const st = S.revalidateStructure(q.structure, q.question);
      if (!S.isConfirmed(st)) return null;
      const part = (st.parts || []).find(p => p && p.partId === sc.partId);
      const cut = (r) => (r && typeof r.s === 'number' && typeof r.e === 'number' ? String(q.question || '').slice(r.s, r.e) : '');
      return { passage: cut(st.passage), extraFacts: part ? cut(part.extraFacts) : '' };
    }

    /** 7단계(작업 7.3, 요구 15.3): 문제 패널에서 지문과 질문을 나눠 보인다. 채점에 쓰는 examState.question은 바꾸지 않는다. */
    function renderExamPassage() {
      const box = document.getElementById('room-q-full');
      const ES = window.CPLAExamSession;
      if (!box || !ES || !ES.splitExamQuestion) return;
      const ADP = window.CPLAStudyAdapter;
      const a = examState.attempt;
      const pieces = ES.splitExamQuestion(examState.question, {
        separator: ADP && ADP.COMMON_SEPARATOR,
        partSeparator: window.CPLAStudyStructure && window.CPLAStudyStructure.PART_SEPARATOR,
        partPieces: examPartPieces(),
        questionLabel: a && a.kind === 'part' ? '응시 물음' : '문제',
      });
      if (pieces.length < 2) return; // 나눌 지문이 없으면 기존 표시(textContent) 그대로
      box.innerHTML = pieces.map(p => `<section class="exam-q-piece exam-q-${p.kind}"><p class="exam-q-label">${escapeHtml(p.label)}</p><div>${escapeHtml(String(p.text).replace(/^\n+|\n+$/g, ''))}</div></section>`).join('');
    }

    function toggleExamPassage(force) {
      const drawer = document.getElementById('passage-drawer');
      if (!drawer) return;
      const isOpen = drawer.dataset.open === '1';
      const next = typeof force === 'boolean' ? force : !isOpen;
      drawer.dataset.open = next ? '1' : '0';
      drawer.classList.toggle('-translate-x-full', !next);
      document.body.classList.toggle('passage-open', next);
      const roomEl = getExamRoomEl();
      if (roomEl) roomEl.classList.toggle('passage-open', next);
      const btn = document.getElementById('exam-passage-btn');
      if (btn) btn.classList.toggle('is-active', next);
      try { localStorage.setItem('cpla_passage_open', next ? '1' : '0'); } catch (e) {}
      // 7단계 보완: 1023px 이하에서는 패널이 답안지 위(문서 흐름 안)에 펼쳐지므로, 아래쪽에서 열면 패널이 보이게 옮긴다.
      if (next && window.matchMedia && window.matchMedia('(max-width: 1023.98px)').matches && drawer.scrollIntoView) drawer.scrollIntoView({ block: 'nearest' });
      const relayout = () => {
        const c = document.getElementById('answer-lines');
        if (c) fitAnswerRowFonts(c);
      };
      relayout();
      setTimeout(relayout, 240);
    }
    window.toggleExamPassage = toggleExamPassage;

    function changePage(dir) {
      const next = examState.currPage + dir;
      if (next >= 1 && next <= examState.totalPage) { examState.currPage = next; renderAnswerSheet(); saveExamSessionNow(); } else if (dir > 0) showMsg("마지막 페이지입니다."); else showMsg("첫 번째 페이지입니다.");
    }

    function submitExam(auto = false) {
      if (!auto) {
        customConfirm("제출하고 AI 채점을 진행하시겠습니까?", () => performSubmitExam());
      } else {
        performSubmitExam();
      }
    }

    /* ===== 응시 중 답안 자동 저장 (2B 보완, 작업 2.14) =====
       규칙(세션 모양·복원 판단)은 js/exam-session.js 한 곳에 있고, 여기서는 저장소와 화면만 다룬다.
       저장 키는 cpla_exam_session_v1:{uid|local} 하나이고, 공용 키 nomusa_db_v4와 cpla_draft_exam_answer는 건드리지 않는다.
       저장은 localStorage(1차) → IndexedDB sessions 저장소의 예약 키(2차)이며, 둘 다 실패하면 '저장 실패'를 표시한다. */
    const EXAM_SESSION = window.CPLAExamSession;
    const EXAM_AUTOSAVE_DELAY_MS = 1000;
    const EXAM_AUTOSAVE_PERIOD_MS = 30000;
    let examSession = null;             // 진행 중인 세션(exam-session.js 형식). 기록 저장이 확인되면 null이 된다.
    let examSessionUidPending = false;  // 시작 때 인증 확인 전이었으면 첫 저장 전에 uid를 확정한다.
    let examSessionIdbMayExist = false; // IndexedDB에 이 세션의 사본이 있을 수 있는지(정리 대상 판단)
    let examSaveTimer = null;
    let examSavePeriodic = null;
    let examSaveSeq = 0;                // 늦게 끝난 오래된 저장이 최신 표시를 덮지 않게 한다.
    let examSaveState = 'idle';
    let examRecovery = null;            // 이어 풀기·삭제를 기다리는 보존 세션 { session, notices, hashChecked, idbMayExist } 또는 { error }
    let examRecoveryChecked = false;    // 복구 확인이 끝나기 전에는 새 시험을 시작하지 않는다.

    const examAuthChecked = () => window.currentUser !== undefined; // onAuthStateChanged 첫 결과가 나오면 null 또는 사용자
    const examCurrentUid = () => (window.currentUser && window.currentUser.uid) || null;

    /** 시작 시점 자료의 지문. 응시 때 쓰는 문제·모범답안·강사 자료가 바뀌었는지 비교하는 용도다. */
    function examSourceFingerprint(q) {
      if (!q) return null;
      const round = examRoundForQuestion(q);
      const rt = (v) => (v && typeof v === 'object' ? String(v.text || '') : String(v || ''));
      return EXAM_SESSION.materialHash([
        q.question, q.rubric, q.modelAnswer, q.instructorFeedback, q.gradingRubric,
        round ? rt(round.instructorFeedback) : '', round ? rt(round.gradingRubric) : '', round ? round.commonText : '',
      ]);
    }

    function setExamSaveStatus(state, detail) {
      const el = document.getElementById('exam-save-status');
      const labels = { saving: '임시 저장 중…', saved: '임시 저장됨', failed: '⚠ 임시 저장 실패' };
      if (el) {
        el.textContent = state === 'idle' ? '' : labels[state];
        el.title = detail || '';
        el.className = 'text-[10px] font-bold mt-0.5 ' + (state === 'failed' ? 'text-rose-600' : state === 'saving' ? 'text-slate-400' : 'text-emerald-600');
      }
      if (state === 'failed' && examSaveState !== 'failed') {
        showMsg('답안을 임시 저장하지 못했습니다. 작성 내용은 화면에 그대로 있습니다. 저장 공간을 확인해 주세요.');
      }
      examSaveState = state;
    }

    /** 1차 localStorage, 실패하면 2차 IndexedDB. 실패 사유는 반환값에 담아 호출부가 표시한다. */
    function writeExamSessionLayers(uid, raw, savedAt, verify) {
      // 쓰기·확인 규칙은 exam-session.js(writeSessionLayers)에 있다. verify: 채점 결과(pendingResult)를 쓸 때는 쓴 값을 다시 읽어 확인한다.
      return EXAM_SESSION.writeSessionLayers({ localStorage, store: window.CPLAStudyStore }, uid, raw, savedAt, verify);
    }

    /** 시작 때 인증 확인 전이었던 세션의 uid를 확정한다. 아직 확인 전이면 false. */
    function resolveExamSessionUid() {
      if (!examSession) return false;
      if (!examSessionUidPending) return true;
      if (!examAuthChecked()) return false;
      examSession.uid = examCurrentUid();
      examSessionUidPending = false;
      return true;
    }

    async function saveExamSessionNow() {
      clearTimeout(examSaveTimer); examSaveTimer = null;
      if (!examSession) return;
      if (!resolveExamSessionUid()) {
        // 로그인 확인 전에는 어느 계정의 키에 쓸지 알 수 없다. 확인되면 쓰고, 오래 걸리면 실패로 표시한다.
        if (Date.now() - examSession.startedAt > 10000) {
          setExamSaveStatus('failed', '로그인 상태를 확인하지 못해 임시 저장하지 않았습니다.');
          notePendingPersist({ ok: false, errors: [new Error('로그인 상태를 확인하지 못했습니다.')] });
        } else setExamSaveStatus('saving', '로그인 상태 확인 중');
        examSaveTimer = setTimeout(saveExamSessionNow, 500);
        return;
      }
      const seq = ++examSaveSeq;
      flushExamActiveItem();
      if (examSession.items.length > 1) renderExamItemTabs();
      const uid = examSession.uid;
      const savedAt = Date.now();
      let raw;
      try { raw = EXAM_SESSION.serializeSession(examSession, savedAt); } catch (e) {
        setExamSaveStatus('failed', String(e && e.message || e));
        notePendingPersist({ ok: false, errors: [e] });
        noteRoundPersist({ ok: false });
        return;
      }
      setExamSaveStatus('saving');
      // 채점 결과가 든 쓰기(보존 결과·회차 채점 상태)는 쓴 값을 다시 읽어 확인한다.
      const res = await writeExamSessionLayers(uid, raw, savedAt, !!(examSession.pendingResult || examSession.grading));
      if (seq !== examSaveSeq || !examSession) return;
      notePendingPersist(res);
      noteRoundPersist(res);
      if (res.ok) {
        if (res.layer === 'indexedDB') examSessionIdbMayExist = true;
        const t = new Date(savedAt);
        setExamSaveStatus('saved', (res.layer === 'indexedDB' ? '보조 저장소(IndexedDB)에 저장 · ' : '') + t.toLocaleTimeString('ko-KR'));
      } else {
        setExamSaveStatus('failed', res.errors.filter(Boolean).map(e => (e && (e.name ? e.name + ': ' : '') + (e.message || ''))).join(' / '));
      }
    }

    function scheduleExamSessionSave() {
      if (!examSession) return;
      clearTimeout(examSaveTimer);
      examSaveTimer = setTimeout(saveExamSessionNow, EXAM_AUTOSAVE_DELAY_MS);
    }

    function startExamSessionAutosave() {
      clearInterval(examSavePeriodic);
      examSavePeriodic = setInterval(() => { if (examSession) saveExamSessionNow(); }, EXAM_AUTOSAVE_PERIOD_MS);
    }

    function stopExamSessionAutosave() {
      clearTimeout(examSaveTimer); examSaveTimer = null;
      clearInterval(examSavePeriodic); examSavePeriodic = null;
    }

    // 화면이 숨겨지거나 페이지를 떠날 때: localStorage 쓰기는 동기라 이 시점에도 끝난다.
    // 연습 응시는 화면을 떠날 때 일시정지 상태로 저장하고(요구 26.12), 같은 화면으로 돌아오면 다시 흐른다. 정규 응시는 멈추지 않는다(요구 26.7).
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') { pauseExamForLeave(); saveExamSessionNow(); } else resumeExamAfterLeave();
    });
    window.addEventListener('pagehide', () => { pauseExamForLeave(); saveExamSessionNow(); });

    let examAutoPaused = false; // 화면을 떠나 자동으로 멈췄는지(사용자가 누른 일시정지는 돌아와도 그대로 둔다)

    /** 지금 보이는 문항의 답안·쪽을 세션 항목에 넣는다. 채점 결과가 있거나 회차 채점을 시작한 뒤에는 답안이 확정돼 있어 덮지 않는다. */
    function flushExamActiveItem() {
      const s = examSession;
      if (!s || s.pendingResult || s.grading) return;
      const item = s.items[s.activeIndex] || s.items[0];
      if (!item) return;
      item.answers = { ...examState.answers };
      item.currPage = examState.currPage;
    }

    function pauseExamForLeave() {
      const s = examSession;
      if (!s || s.grading || s.pendingResult || EXAM_SESSION.modeOf(s) === 'regular' || (s.timer && s.timer.paused)) return;
      flushExamActiveItem();
      s.timer = EXAM_SESSION.pauseTimer(s, Date.now());
      examAutoPaused = true;
      applyExamLock();
      syncExamPauseButton();
    }

    function resumeExamAfterLeave() {
      if (!examAutoPaused) return;
      examAutoPaused = false;
      const s = examSession;
      if (!s || s.grading || !s.timer || !s.timer.paused) return;
      s.timer = EXAM_SESSION.resumeTimer(s, Date.now());
      applyExamLock();
      syncExamPauseButton();
      saveExamSessionNow();
    }

    /** 연습 응시의 일시정지·재개(요구 26.10). 멈춘 동안은 답안을 고칠 수 없다(시간 밖 작성 방지). */
    function toggleExamPause() {
      const s = examSession;
      if (!s || s.grading || s.pendingResult || EXAM_SESSION.modeOf(s) === 'regular') return;
      flushExamActiveItem();
      examAutoPaused = false;
      const now = Date.now();
      s.timer = s.timer && s.timer.paused ? EXAM_SESSION.resumeTimer(s, now) : EXAM_SESSION.pauseTimer(s, now);
      examState.seconds = EXAM_SESSION.modeOf(s) === 'untimed' ? EXAM_SESSION.elapsedSeconds(s, now) : EXAM_SESSION.remainingSeconds(s, now);
      updateTimerDisplay();
      applyExamLock();
      syncExamPauseButton();
      saveExamSessionNow();
    }
    window.toggleExamPause = toggleExamPause;

    /** 시험 시작 시점의 문제·채점 자료·자료 지문·시험 시간을 세션으로 보존하고 자동 저장을 시작한다. */
    function beginExamSession(selQ) {
      openExamSession({
        totalSeconds: examState.seconds,
        mode: examState.mode,
        attemptKind: examState.attempt ? examState.attempt.kind : undefined,
        items: [{
          subject: examState.subject,
          question: examState.question,
          rubric: examState.rubric,
          time: examState.time,
          scope: { sourceMaterialId: examState.sourceMaterialId, sourceRoundId: examState.sourceRoundId, sourceQuestionId: examState.sourceQuestionId },
          materialHash: selQ ? examSourceFingerprint(selQ) : null,
          answers: {},
          currPage: 1,
          totalPage: examState.totalPage,
          attempt: examState.attempt || undefined,
        }],
      });
    }

    /** 세션을 만들고 자동 저장을 시작한다(한 문항·회차 전체·물음 응시 공통). 인증 확인 전이면 첫 저장 전에 uid를 확정한다. */
    function openExamSession(opts) {
      stopExamSessionAutosave();
      const authKnown = examAuthChecked();
      examSession = EXAM_SESSION.createSession(Object.assign({ uid: authKnown ? examCurrentUid() : null, startedAt: Date.now() }, opts));
      examSessionUidPending = !authKnown;
      examSessionIdbMayExist = false;
      examAutoPaused = false;
      startExamSessionAutosave();
      saveExamSessionNow();
    }

    async function removeExamSessionLayers(uid, tryIdb) {
      const errors = [];
      try { localStorage.removeItem(EXAM_SESSION.draftKey(uid)); } catch (e) { errors.push(e); }
      if (tryIdb && window.CPLAStudyStore) {
        try { await window.CPLAStudyStore.clearSession(uid || 'local', EXAM_SESSION.IDB_KEY); } catch (e) { errors.push(e); }
      }
      return errors;
    }

    /** 기록 저장이 saveDB() === true 로 확인된 뒤에만 호출한다(27.8). 정리하지 못하면 알린다. */
    async function clearExamSessionAfterRecorded() {
      if (!examSession) return;
      const uid = examSession.uid;
      const wrote = !examSessionUidPending;
      const tryIdb = examSessionIdbMayExist;
      stopExamSessionAutosave();
      examSession = null; examSessionUidPending = false; examSessionIdbMayExist = false; examSaveSeq++;
      setExamSaveStatus('idle');
      if (!wrote) return; // 인증 확인 전이라 한 번도 쓰지 못했다.
      const errors = await removeExamSessionLayers(uid, tryIdb);
      if (errors.length) showMsg('결과는 저장됐지만 임시 답안을 정리하지 못했습니다. 다음에 열면 이어 풀기 안내가 나올 수 있습니다.');
    }

    // ---- 복구 ----

    /** 인증 첫 결과(와 로그인 계정이면 첫 동기화)를 기다린 뒤 보존 세션을 확인한다. 그 전에는 어떤 키도 읽지 않는다. */
    let examRecoveryWatch = null;
    function startExamSessionRecoveryWatch() {
      clearInterval(examRecoveryWatch); // 계정이 바뀔 때마다 새 계정 기준으로 다시 확인한다.
      const t0 = Date.now();
      const gen = authGuard.generation;
      const iv = examRecoveryWatch = setInterval(() => {
        if (gen !== authGuard.generation) { clearInterval(iv); return; }
        const authed = examAuthChecked();
        const synced = authed && (!window.currentUser || window.isFirstSyncDone === true);
        const waited = Date.now() - t0;
        if (synced || (authed && waited > 6000) || waited > 10000) {
          clearInterval(iv);
          offerExamSessionRecovery(authed, synced);
        }
      }, 250);
    }

    /** 계정 전환 때(applyScope 안에서 동기로 호출): 응시 중 답안을 이전 계정 키에 마지막으로 저장하고, 메모리 세션과 응시 화면을 비운다. */
    function abandonExamForScopeChange() {
      if (examSession) {
        const s = examSession;
        stopExamSessionAutosave();
        try {
          flushExamActiveItem();
          const savedAt = Date.now();
          const raw = EXAM_SESSION.serializeSession(s, savedAt);
          // localStorage 쓰기는 이 호출 안에서 끝난다. 실패하면 IndexedDB(이전 uid의 DB)로 이어진다.
          writeExamSessionLayers(s.uid, raw, savedAt, !!(s.pendingResult || s.grading)).then((res) => {
            if (!res.ok) showMsg('계정이 바뀌어 응시 중이던 답안을 임시 저장하지 못했습니다.');
          }).catch(() => {});
        } catch (e) { showMsg('계정이 바뀌어 응시 중이던 답안을 임시 저장하지 못했습니다.'); }
      }
      examSession = null; examSessionUidPending = false; examSessionIdbMayExist = false; examSaveSeq++;
      examRecovery = null; pendingExamSave = null; examRoundView = null; examRetryAttempt = null;
      renderRoundPanel();
      if (examState.timer) clearInterval(examState.timer);
      examState = { subject: '', question: '', rubric: '', time: 0, seconds: 0, totalPage: 5, currPage: 1, timer: null, answers: {}, uploadedRubricText: '' };
      setExamSaveStatus('idle');
      renderExamSessionBanner();
      renderExamPendingPanel();
      removeExamSubmitError();
      const room = document.getElementById('exam-room'); const setup = document.getElementById('exam-setup');
      if (room) room.style.display = 'none';
      if (setup) setup.style.display = 'block';
      exitFullScreen();
    }

    async function readExamSessionCandidates(uid) {
      const candidates = [];
      try { candidates.push({ layer: 'localStorage', raw: localStorage.getItem(EXAM_SESSION.draftKey(uid)) }); } catch (e) { console.warn('임시 답안(localStorage)을 읽지 못했습니다:', e); }
      if (window.CPLAStudyStore) {
        try {
          const rec = await window.CPLAStudyStore.getSession(uid || 'local', EXAM_SESSION.IDB_KEY);
          if (rec && rec.raw) candidates.push({ layer: 'indexedDB', raw: rec.raw });
        } catch (e) { console.warn('임시 답안(IndexedDB)을 읽지 못했습니다:', e); }
      }
      return candidates;
    }

    async function offerExamSessionRecovery(authed, synced) {
      try {
        if (!authed) {
          showMsg('로그인 상태를 확인하지 못해 임시 답안 복구를 보류했습니다. 이 상태에서는 새 답안도 임시 저장되지 않을 수 있습니다.');
          return;
        }
        if (examSession) return;
        const uid = examCurrentUid();
        const candidates = await readExamSessionCandidates(uid);
        // 로그인 계정이 첫 동기화 전이면 db.questions가 다른 계정의 것일 수 있어 자료 비교를 하지 않는다(알림에 표시).
        const hashCheckable = !window.currentUser || synced;
        const res = EXAM_SESSION.restoreBest(candidates, {
          uid,
          authChecked: true,
          now: Date.now(),
          currentHashOf: hashCheckable
            ? (item) => examSourceFingerprint((db.questions || []).find(x => String(x.id) === String(item.scope.sourceQuestionId)))
            : undefined,
        });
        const idbMayExist = candidates.some(c => c.layer === 'indexedDB');
        if (res.ok) {
          examRecovery = { session: res.session, notices: res.notices, hashChecked: hashCheckable, idbMayExist, remainingSeconds: res.remainingSeconds, layer: res.layer };
        } else if (res.reason !== 'empty' && res.reason !== 'auth_unchecked') {
          // 읽을 수 없는 세션도 자동으로 지우지 않는다. 사용자가 삭제하기 전까지 새 시험 시작을 막는다.
          examRecovery = { error: res.reason, uid, idbMayExist };
        }
        if (examRecovery) {
          renderExamSessionBanner();
          if (examRecovery.session) {
            const screen = EXAM_SESSION.planRecoveryScreen(examRecovery.session);
            const ask = screen === 'pending_result' ? '\n\n보존된 채점 결과를 열까요? (나중에 모의고사 화면에서도 열 수 있습니다.)'
              : screen === 'round_grading' ? '\n\n회차 채점 상태를 열까요? (나중에 모의고사 화면에서도 열 수 있습니다.)'
              : '\n\n이어서 풀까요? (나중에 모의고사 화면에서도 이어 풀 수 있습니다.)';
            customConfirm(examSessionRecoveryMessage(examRecovery) + ask, () => { navigate('exam'); resumeExamSession(); });
          }
        }
      } catch (e) {
        console.error('임시 답안 복구 확인 실패:', e);
        showMsg('임시 답안을 확인하지 못했습니다. 저장된 답안은 지우지 않았습니다.');
      } finally {
        examRecoveryChecked = true;
      }
    }

    function examSessionRecoveryMessage(rec) {
      if (rec.error) {
        return '이 기기에 저장된 임시 답안을 읽을 수 없습니다(' + escapeHtml(rec.error) + '). 자동으로 지우지 않았습니다. 삭제하면 새 시험을 시작할 수 있습니다.';
      }
      if (EXAM_SESSION.planRecoveryScreen(rec.session) === 'pending_result') {
        const r = rec.session.pendingResult.record;
        return [
          '채점은 끝났지만 기록에 저장하지 못한 결과가 있습니다.',
          `${escapeHtml(r.subject || '')} · ${typeof r.score === 'number' ? r.score + '점' : '점수 미확정'} · 보존 ${new Date(rec.session.savedAt).toLocaleString('ko-KR')}`,
          'AI 채점은 다시 하지 않고, 보존된 결과(시험 시작 당시의 문제·채점 자료 포함)를 그대로 저장할 수 있습니다.',
        ].join('\n');
      }
      if (EXAM_SESSION.planRecoveryScreen(rec.session) === 'round_grading') {
        const plan = EXAM_SESSION.nextGradingPlan(rec.session.grading);
        return [
          '제출한 회차 응시의 채점이 끝나지 않았습니다.',
          `${escapeHtml(rec.session.items[0].subject)} · ${rec.session.items.length}문항 · 완료 ${plan.done.length} · 미작성 ${plan.skipEmpty.length} · 남은 문항 ${plan.toGrade.length + plan.grading.length} · 저장 대기 ${plan.toSave.length}`,
          '완료한 문항은 다시 채점하지 않고, 남은 문항만 이어서 채점하거나 저장할 수 있습니다.',
        ].join('\n');
      }
      const items = rec.session.items;
      const it = items[rec.session.activeIndex] || items[0];
      const chars = items.reduce((n, x) => n + Object.values(x.answers).join('').length, 0);
      const left = rec.remainingSeconds;
      const mode = EXAM_SESSION.modeOf(rec.session);
      const lines = [
        '작성 중이던 답안이 있습니다.',
        `${escapeHtml(it.subject)}${items.length > 1 ? ' · ' + items.length + '문항(회차 전체)' : ''} · ${chars.toLocaleString()}자 · 저장 ${new Date(rec.session.savedAt).toLocaleString('ko-KR')}`,
        mode === 'untimed' ? '시간 제한 없는 연습입니다.'
          : left > 0 ? `남은 시험 시간 ${Math.floor(left / 60)}분 ${left % 60}초${mode === 'practice' ? '(연습: 멈춘 시간에서 이어집니다)' : ''}` : '시험 시간이 이미 지났습니다.',
        '문제와 채점 자료는 시험을 시작할 때 저장해 둔 내용을 씁니다.',
      ];
      if (rec.notices.some(n => n.code === 'material_changed')) lines.push('⚠ 시작 이후 학습자료실의 이 문항 자료가 바뀌었습니다. 이어 풀어도 시작 당시 자료로 채점합니다.');
      if (rec.notices.some(n => n.code === 'material_missing')) lines.push('⚠ 원본 문항이 삭제되었습니다. 보존된 문제와 채점 자료로 이어 풀 수 있습니다.');
      if (rec.notices.some(n => n.code === 'pending_result_invalid')) lines.push('⚠ 보존된 채점 결과를 읽을 수 없습니다. 자동으로 지우지 않았습니다. 답안은 이어 풀 수 있지만, 이어 풀면 이 보존본이 새 임시 저장으로 바뀝니다.');
      if (!rec.hashChecked && items.some(x => x.scope.sourceQuestionId)) lines.push('자료 버전은 클라우드 동기화 전이라 비교하지 못했습니다.');
      return lines.join('\n');
    }

    function renderExamSessionBanner() {
      const box = document.getElementById('exam-session-recover');
      const textEl = document.getElementById('exam-session-recover-text');
      const resumeBtn = document.getElementById('exam-session-resume-btn');
      if (!box || !textEl) return;
      if (!examRecovery) { box.classList.add('hidden'); textEl.textContent = ''; return; }
      textEl.innerHTML = examSessionRecoveryMessage(examRecovery).replace(/\n/g, '<br>');
      if (resumeBtn) {
        resumeBtn.classList.toggle('hidden', !examRecovery.session);
        const screen = examRecovery.session ? EXAM_SESSION.planRecoveryScreen(examRecovery.session) : 'answer';
        resumeBtn.textContent = screen === 'pending_result' ? '저장 못한 결과 열기' : screen === 'round_grading' ? '회차 채점 상태 열기' : '이어서 풀기';
      }
      box.classList.remove('hidden');
    }

    /** 보존된 스냅샷(문제·채점 자료·시험 시간)으로 시험을 다시 연다. 현재 db.questions의 다른 버전은 쓰지 않는다. */
    function resumeExamSession() {
      const rec = examRecovery;
      if (!rec || !rec.session) return;
      const s = rec.session;
      const screen = EXAM_SESSION.planRecoveryScreen(s);
      if (screen === 'pending_result') { showExamPendingResult(rec); return; }
      if (screen === 'round_grading') { openRecoveredRoundGrading(rec); return; }
      const it = s.items[s.activeIndex] || s.items[0];
      // 연습은 닫을 때 멈춰 둔 시간에서 이어진다(요구 26.12). 정규 응시는 닫아 둔 동안에도 시간이 흘렀다(종료 예정 시각, 요구 26.8).
      if (s.timer && s.timer.paused) s.timer = EXAM_SESSION.resumeTimer(s, Date.now());
      const mode = EXAM_SESSION.modeOf(s);
      const seconds = mode === 'untimed' ? EXAM_SESSION.elapsedSeconds(s, Date.now()) : EXAM_SESSION.remainingSeconds(s, Date.now());
      if (examState.timer) clearInterval(examState.timer);
      examState = {
        subject: it.subject, question: it.question, rubric: it.rubric, time: it.time, seconds,
        totalPage: it.totalPage, currPage: Math.min(it.currPage, it.totalPage), answers: { ...it.answers }, timer: null,
        uploadedRubricText: '', isSubmitting: false,
        sourceMaterialId: it.scope.sourceMaterialId, sourceRoundId: it.scope.sourceRoundId, sourceQuestionId: it.scope.sourceQuestionId,
        mode, attempt: it.attempt || null,
      };
      examSession = s;
      examSessionUidPending = false;
      examSessionIdbMayExist = rec.idbMayExist;
      examRecovery = null;
      examAutoPaused = false;
      renderExamSessionBanner();
      startExamSessionAutosave();
      enterExamRoom(mode !== 'untimed' && seconds <= 0);
      setExamSaveStatus('saved', '이어 풀기로 복구됨');
    }
    window.resumeExamSession = resumeExamSession;

    /** 새로고침 뒤 제출한 회차 응시를 연다. 요청 중에 끊긴 문항은 실패로 보고, 완료 문항은 그대로 둔다(요구 14.8). 자동으로 채점하지 않는다. */
    function openRecoveredRoundGrading(rec) {
      const s = rec.session;
      s.grading = EXAM_SESSION.resumeGroup(s.grading);
      if (examState.timer) clearInterval(examState.timer);
      examSession = s;
      examSessionUidPending = false;
      examSessionIdbMayExist = rec.idbMayExist;
      examRecovery = null;
      examRoundView = null;
      renderExamSessionBanner();
      document.getElementById('exam-room').style.display = 'none';
      document.getElementById('exam-setup').style.display = 'block';
      saveExamSessionNow();
      renderRoundPanel();
      showMsg('회차 채점 상태를 열었습니다. 끝난 문항은 다시 채점하지 않고, 남은 문항만 이어서 채점할 수 있습니다.');
    }

    /** 채점은 끝났지만 기록에 저장되지 않은 결과를 연다. 답안 입력 화면이 아니라 보존된 결과와 '다시 저장'을 보여 준다. */
    function showExamPendingResult(rec) {
      const s = rec.session;
      const record = s.pendingResult.record;
      pendingExamSave = { record, fullAnswer: String(record.fullAnswer || ''), persist: { state: 'ok', layer: rec.layer }, recovered: true };
      examSession = s; // 저장이 확인되면 clearExamSessionAfterRecorded가 이 세션을 정리한다. 자동 저장은 켜지 않는다.
      examSessionUidPending = false;
      examSessionIdbMayExist = rec.idbMayExist;
      examRecovery = null;
      renderExamSessionBanner();
      document.getElementById('exam-room').style.display = 'none';
      document.getElementById('exam-setup').style.display = 'block';
      renderExamPendingPanel();
    }

    function discardExamSession() {
      const rec = examRecovery;
      if (!rec) return;
      const screen = rec.session ? EXAM_SESSION.planRecoveryScreen(rec.session) : 'answer';
      customConfirm(screen === 'pending_result'
        ? '채점은 끝났지만 기록에 저장되지 않은 결과를 삭제합니다. 되돌릴 수 없고 AI 채점을 다시 받아야 합니다. 먼저 「저장 못한 결과 열기」에서 내보내기를 권장합니다. 삭제할까요?'
        : screen === 'round_grading'
          ? '회차 응시 진행 상태를 삭제합니다. 이미 기록에 저장된 문항 결과는 그대로 남습니다. 저장하지 못한 결과와 채점하지 않은 답안은 지워지며 되돌릴 수 없습니다. 먼저 「회차 채점 상태 열기」에서 저장·내보내기를 권장합니다. 삭제할까요?'
          : '저장된 임시 답안을 삭제합니다. 되돌릴 수 없습니다. 삭제할까요?', async () => {
        const errors = await removeExamSessionLayers(rec.session ? rec.session.uid : rec.uid, rec.idbMayExist);
        if (errors.length) { showMsg('임시 답안을 삭제하지 못했습니다. 저장 공간 접근을 확인해 주세요.'); return; }
        examRecovery = null;
        renderExamSessionBanner();
        showMsg('임시 답안을 삭제했습니다.');
      });
    }
    window.discardExamSession = discardExamSession;

    const EXAM_DRAFT_KEY = 'cpla_draft_exam_answer';
    // 채점은 성공했으나 기기 저장이 실패해 다시 저장을 기다리는 결과(14.9, 27.9). 해소 전에는 재제출을 막는다.
    // { record, fullAnswer, persist:{state:'writing'|'ok'|'failed', layer?, errors?}, recovered? }. record는 시험 시작 시점의 문제·rubric을 그대로 담는다.
    // 같은 내용이 세션(pendingResult)에도 쓰이며, 새로고침 뒤에는 세션에서 이 변수가 다시 채워진다(recovered: true).
    let pendingExamSave = null;
    // 방금 저장한 결과의 클라우드 동기화 표시용. cloud는 saveDB() 직전에 'pending'으로 시작해 cpla-cloud-status 이벤트로만 바뀐다.
    let examSaveIndicator = null; // { recordId, cloud }

    // 충돌 중에는 업로드가 멈춰 있어 상태 이벤트가 더 오지 않으므로, 시작부터 "확인 필요"로 보인다.
    // split: 2D 기록 문서로 저장하는 기록. 본문서 충돌과 무관하게 '대기'에서 시작한다.
    function trackExamCloudStart(record, split) {
      const conflicted = window.CPLACloudStatus && window.CPLACloudStatus.state === 'conflict';
      examSaveIndicator = split ? { recordId: record.id, cloud: 'pending', split: true } : { recordId: record.id, cloud: conflicted ? 'conflict' : 'pending' };
    }

    /** 결과 화면의 "이 기기에 저장됨"과 "클라우드 동기화" 표시. 방금 저장한 그 기록을 보고 있을 때만 보인다. */
    function renderExamResultSaveStatus() {
      const el = document.getElementById('res-save-status');
      if (!el) return;
      const show = examSaveIndicator && lastExamResultRecord && String(lastExamResultRecord.id) === String(examSaveIndicator.recordId);
      if (!show) { el.classList.add('hidden'); el.innerHTML = ''; return; }
      const st = EXAM_SESSION.describeSaveStatus({ deviceSaved: true, loggedIn: !!window.currentUser, cloudState: examSaveIndicator.cloud });
      const tone = (s) => s === 'synced' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : s === 'failed' ? 'bg-rose-50 text-rose-700 border-rose-200' : s === 'conflict' ? 'bg-orange-50 text-orange-700 border-orange-300' : 'bg-slate-50 text-slate-600 border-slate-200';
      el.innerHTML =
        `<span class="inline-flex items-center px-2.5 py-1 rounded-full border text-[11px] font-bold bg-emerald-50 text-emerald-700 border-emerald-200">${escapeHtml(st.device.text)}</span>` +
        `<span class="inline-flex items-center px-2.5 py-1 rounded-full border text-[11px] font-bold ${tone(st.cloud.state)}">${escapeHtml(st.cloud.text)}</span>`;
      el.classList.remove('hidden');
    }
    // 2D: 다른 기기와의 동시 수정(충돌)·클라우드 용량 초과는 자동으로 다시 보내지 않으므로, 기록마다 한 번 알린다.
    const attemptNoticeShown = new Set();
    const ATTEMPT_NOTICES = {
      conflict: '응시 기록이 다른 기기에서도 수정되어 클라우드에 올리지 않았습니다. 이 기기의 결과는 지우지 않고 보존했습니다(자동으로 덮어쓰거나 다시 채점하지 않습니다). 설정 → 백업 내보내기로 파일에 보관할 수 있습니다.',
      too_large: '응시 기록이 클라우드 용량 한도를 넘어 클라우드에 올리지 않았습니다. 이 기기에는 저장했고 내용은 자르지 않았습니다. 설정 → 백업 내보내기로 파일에 보관할 수 있습니다.',
    };
    window.addEventListener('cpla-attempt-status', (e) => {
      const d = e && e.detail;
      if (!d || !ATTEMPT_NOTICES[d.state] || attemptNoticeShown.has(d.state + ':' + d.id)) return;
      attemptNoticeShown.add(d.state + ':' + d.id);
      showMsg(ATTEMPT_NOTICES[d.state]);
    });
    // 2D 기록은 본문서와 따로 올라가므로 그 기록 문서의 상태(cpla-attempt-status)만 따른다.
    window.addEventListener('cpla-attempt-status', (e) => {
      const d = e && e.detail;
      if (!examSaveIndicator || !examSaveIndicator.split || !d || String(d.id) !== String(examSaveIndicator.recordId)) return;
      examSaveIndicator.cloud = d.state;
      renderExamResultSaveStatus();
    });
    window.addEventListener('cpla-cloud-status', (e) => {
      const state = e && e.detail && e.detail.state;
      if (!examSaveIndicator || examSaveIndicator.split) return;
      // pending·conflict는 이후 저장이 만든 상태일 수 있으므로, 이 결과가 이미 서버 저장을 확인받았으면 되돌리지 않는다.
      const later = state === 'pending' || state === 'conflict';
      if (state === 'synced' || state === 'failed' || state === 'too_large' || (later && examSaveIndicator.cloud !== 'synced')) {
        examSaveIndicator.cloud = state;
        renderExamResultSaveStatus();
      }
    });

    // firebase.js는 계정이 바뀌어도 isFirstSyncDone을 되돌리지 않는다(2C 전). 이 페이지에서 계정이 바뀐 적이 있으면
    // 그 값을 믿을 수 없으므로 새로고침 전에는 보존 결과를 db.history에 저장하지 않는다.
    let examLastSeenUid; // undefined: 인증 첫 결과 전
    let examAccountChanged = false;
    function noteExamAccount() {
      if (!examAuthChecked()) return;
      const uid = examCurrentUid();
      if (examLastSeenUid !== undefined && uid !== examLastSeenUid) examAccountChanged = true;
      examLastSeenUid = uid;
    }
    window.addEventListener('cpla-cloud-status', noteExamAccount);

    /** 보존된 결과를 지금 db.history에 저장해도 되는지(계정·동기화·중복) 판단하는 입력. 판단 규칙은 exam-session.js 한 곳에 있다. */
    function examResaveCtx() {
      resolveExamSessionUid();
      noteExamAccount();
      return {
        uid: examCurrentUid(),
        authChecked: examAuthChecked() && !examSessionUidPending,
        sessionUid: examSession ? examSession.uid : undefined,
        isFirstSyncDone: window.isFirstSyncDone === true,
        accountChanged: examAccountChanged,
      };
    }
    function examResavePlan() {
      return EXAM_SESSION.planResave({ ...examResaveCtx(), history: examHistory(), recordId: pendingExamSave ? pendingExamSave.record.id : null });
    }

    function examPersistText() {
      const p = pendingExamSave && pendingExamSave.persist;
      if (!p || p.state === 'writing') return '채점 결과를 임시 보존하는 중입니다…';
      if (p.state === 'ok') return '채점 결과를 ' + (p.layer === 'indexedDB' ? '보조 저장소(IndexedDB)' : '임시 저장소(localStorage)') + '에 보존했습니다. 새로고침해도 다시 열 수 있습니다.';
      return '⚠ 임시 보존에 실패했습니다(저장 공간 부족 등). 이 화면을 닫으면 결과를 잃을 수 있으니 먼저 「결과 내보내기」로 파일에 보관하세요.';
    }

    const EXAM_EXPORT_BTN_BASE = 'inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-[11px] font-extrabold active:scale-95 ';
    const examExportBtnClass = () => EXAM_EXPORT_BTN_BASE + (pendingExamSave && pendingExamSave.persist && pendingExamSave.persist.state === 'failed'
      ? 'bg-slate-900 hover:bg-slate-800 text-white'
      : 'bg-white border border-slate-300 text-slate-700');

    /** 저장하지 못한 결과 화면의 "이 기기에 저장되지 않음 · 클라우드 동기화 …" 한 줄(기기 저장과 클라우드를 따로 보여 준다). */
    function examSaveStatusLine() {
      const st = EXAM_SESSION.describeSaveStatus({ deviceSaved: false, loggedIn: !!window.currentUser });
      return st.device.text + ' · ' + st.cloud.text;
    }

    /** 임시 보존 상태가 바뀌면 화면의 문구·내보내기 버튼 강조를 갱신한다. */
    function refreshExamPendingUi() {
      const txt = examPersistText();
      document.querySelectorAll('[data-exam-persist]').forEach((el) => { el.textContent = txt; });
      document.querySelectorAll('[data-exam-export]').forEach((el) => { el.className = examExportBtnClass(); });
      renderExamPendingPanel();
    }

    /** 두 저장 계층 쓰기 결과를 pendingExamSave에 반영한다(saveExamSessionNow가 호출). pendingResult가 든 쓰기만 해당한다. */
    function notePendingPersist(res) {
      if (!pendingExamSave || !examSession || !examSession.pendingResult) return;
      pendingExamSave.persist = res.ok ? { state: 'ok', layer: res.layer } : { state: 'failed', errors: res.errors };
      refreshExamPendingUi();
    }

    /** 채점 결과를 세션의 pendingResult로 넣어 localStorage → IndexedDB 순으로 쓴다. 결과는 notePendingPersist로 반영된다. */
    function persistExamPendingResult() {
      const pe = pendingExamSave;
      if (!pe) return;
      if (!examSession) { pe.persist = { state: 'failed', errors: [new Error('응시 세션이 없습니다.')] }; refreshExamPendingUi(); return; }
      try {
        // 채점한 시점의 답안으로 맞춘다(인증 확인 대기로 마지막 자동 저장이 늦어졌어도 세션의 답안이 오래된 값이 되지 않게).
        if (pe.record.answerLines && examSession.items[0]) examSession.items[0].answers = { ...pe.record.answerLines };
        examSession.pendingResult = EXAM_SESSION.makePendingResult(pe.record, Date.now());
      } catch (e) { pe.persist = { state: 'failed', errors: [e] }; refreshExamPendingUi(); return; }
      return saveExamSessionNow();
    }

    /** 내보내기: 메모리의 결과를 JSON 파일로 내려받는다. 저장소 쓰기 성공 여부와 무관하게 항상 동작한다. */
    function exportExamPendingResult() {
      if (!pendingExamSave) { showMsg('내보낼 결과가 없습니다.'); return; }
      try {
        const payload = EXAM_SESSION.buildExportPayload({
          uid: examSession ? examSession.uid : examCurrentUid(), savedAt: Date.now(), record: pendingExamSave.record, answers: examState.answers,
        });
        const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = url; a.download = EXAM_SESSION.exportFileName(payload);
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showMsg('결과를 파일로 내보냈습니다. 파일을 안전한 곳에 보관해 주세요.');
      } catch (e) { showMsg('내보내기에 실패했습니다: ' + String((e && e.message) || e)); }
    }
    window.exportExamPendingResult = exportExamPendingResult;

    /** 새로고침 뒤 복구한 보존 결과 화면(시험 설정 화면 안). 저장 조건이 안 맞으면 이유와 내보내기만 보여 준다. */
    function renderExamPendingPanel() {
      const box = document.getElementById('exam-pending-panel');
      if (!box) return;
      if (!pendingExamSave || !pendingExamSave.recovered) { box.classList.add('hidden'); box.innerHTML = ''; return; }
      const r = pendingExamSave.record;
      const plan = examResavePlan();
      const score = typeof r.score === 'number' ? r.score + '점' : '점수 미확정';
      const q = String(r.question || '').replace(/\s+/g, ' ').slice(0, 60);
      const note = plan.action === 'blocked' ? plan.message
        : plan.action === 'already_saved' ? '이 결과는 이미 기록에 있습니다. 「다시 저장」을 누르면 기기 저장을 확인하고 임시 보존을 정리합니다.'
        : 'AI 채점은 다시 하지 않고, 보존된 결과만 기록에 저장합니다.';
      box.innerHTML =
        `<p class="text-[12px] md:text-[13px] font-extrabold text-rose-800">채점은 끝났지만 기록에 저장되지 않은 결과가 있습니다.</p>` +
        `<p class="text-[11px] md:text-xs text-slate-700 mt-1">${escapeHtml(r.subject || '')} · ${escapeHtml(score)} · ${escapeHtml(q)}</p>` +
        `<p class="text-[11px] text-slate-600 mt-1">${escapeHtml(examSaveStatusLine())}</p>` +
        `<p class="text-[11px] ${plan.action === 'blocked' ? 'text-rose-700 font-bold' : 'text-slate-600'} mt-1">${escapeHtml(note)}</p>` +
        `<p data-exam-persist class="text-[11px] text-slate-600 mt-1">${escapeHtml(examPersistText())}</p>` +
        `<div class="mt-2 flex flex-wrap gap-2">` +
        // 저장 조건이 안 맞으면 누를 때 이유를 다시 알리고, 조건(동기화 완료 등)이 충족되면 저장한다.
        `<button type="button" onclick="retryExamSubmitSave()" class="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-extrabold active:scale-95"><i class="ri-refresh-line"></i>다시 저장</button>` +
        `<button type="button" data-exam-export onclick="exportExamPendingResult()" class="${examExportBtnClass()}"><i class="ri-download-2-line"></i>결과 내보내기(JSON)</button>` +
        `</div>`;
      box.classList.remove('hidden');
    }

    /** 제출 직전 답안·문제·루브릭을 localStorage에 임시 저장(채점 성공 시 삭제). pendingResult는 저장 실패 시 함께 보존한다. */
    function saveExamDraft(fullAnswer, pendingResult) {
      try {
        localStorage.setItem(EXAM_DRAFT_KEY, JSON.stringify({
          savedAt: Date.now(),
          subject: examState.subject,
          question: examState.question,
          rubric: examState.rubric,
          answers: examState.answers || {},
          fullAnswer: String(fullAnswer || ''),
          pendingResult: pendingResult || null,
        }));
      } catch (e) {}
    }

    function clearExamDraft() {
      try { localStorage.removeItem(EXAM_DRAFT_KEY); } catch (e) {}
    }

    /** 다시 저장이 확인된 뒤: 임시 보존을 정리하고 결과 화면으로 간다. */
    function finishExamResave(record) {
      pendingExamSave = null;
      clearExamDraft();
      clearExamSessionAfterRecorded(); // 호출부가 기록 저장을 확인했다.
      removeExamSubmitError();
      renderExamPendingPanel();
      document.getElementById('exam-room').style.display = 'none';
      document.getElementById('exam-setup').style.display = 'block';
      renderExamResult(record);
    }

    /**
     * 2D: 보존된 결과를 기록 저장소에 다시 저장한다. 채점 요청은 보내지 않는다.
     * 계정·동기화·중복 판단은 기존과 같은 planResave이고, 같은 기록 id(고정 attemptId)라 여러 번 눌러도 기록은 하나다.
     */
    async function retryExamSaveSplit(record) {
      const plan = EXAM_SESSION.planResave({ ...examResaveCtx(), history: examHistory(), recordId: record.id });
      if (plan.action === 'blocked') { showMsg(plan.message); refreshExamPendingUi(); return; }
      if (plan.action === 'save') {
        const gen = authGuard.generation;
        trackExamCloudStart(record, true);
        const res = await ATTEMPTS.save(record);
        if (gen !== authGuard.generation) return; // 계정이 바뀌었다. 보존 결과는 그 계정의 임시 저장에 남아 있다.
        if (!res.ok) {
          examSaveIndicator = null;
          showMsg('여전히 저장하지 못했습니다. 기존 데이터와 보존된 결과는 그대로입니다. ' + res.message);
          return;
        }
      }
      finishExamResave(record);
    }

    /** 저장 실패로 보존된 채점 결과를 다시 저장한다. 성공하면 결과 화면으로, 실패하면 그대로 둔다(27.9, 27.10). */
    function retryExamSubmitSave() {
      if (!pendingExamSave) { performSubmitExam(); return; }
      // 이 경로는 gradeAnswerViaServer를 부르지 않는다. 보존된 record를 history에 넣고 saveDB()만 한다.
      const { record } = pendingExamSave;
      if (examRecordSplitOn()) { retryExamSaveSplit(record); return; }
      // 계정·동기화·중복 판단과 push·롤백은 EXAM_SESSION.resavePending 한 곳에 있다. already_saved: 같은 id가 있으면 다시 넣지 않는다.
      const res = EXAM_SESSION.resavePending({
        ctx: examResaveCtx(),
        history: db.history,
        record,
        saveDB: () => { trackExamCloudStart(record); return saveDB(); }, // saveDB()가 클라우드 저장을 시작하기 전에 '대기'로 맞춘다.
      });
      if (res.status === 'blocked') { showMsg(res.message); refreshExamPendingUi(); return; }
      if (res.status === 'failed') {
        examSaveIndicator = null;
        showMsg('여전히 저장하지 못했습니다. 기존 데이터와 보존된 결과는 그대로입니다.');
        return;
      }
      finishExamResave(record); // 위에서 saveDB() === true 를 확인했다.
    }
    window.retryExamSubmitSave = retryExamSubmitSave;

    function removeExamSubmitError() {
      const el = document.getElementById('exam-submit-error');
      if (el) el.remove();
    }

    /** 채점·저장 실패 시 시험 화면 안에 남는 안내(사라지지 않고 바로 재시도 가능). retryLabel이 있으면 저장만 재시도한다. */
    function showExamSubmitError(msg, retryLabel) {
      const room = document.getElementById('exam-room');
      if (!room) return;
      removeExamSubmitError();
      const box = document.createElement('div');
      box.id = 'exam-submit-error';
      box.className = 'mx-3 md:mx-auto mt-3 max-w-3xl rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-left';
      box.innerHTML = `<p class="text-[12px] md:text-[13px] font-bold text-rose-800 whitespace-pre-wrap">${escapeHtml(msg)}</p>` +
        `<p class="text-[11px] text-rose-700 mt-1">작성하신 답안${retryLabel ? '과 채점 결과는' : '은'} 그대로 남아 있습니다. 위 메시지를 확인한 뒤 바로 다시 ${retryLabel ? '저장' : '제출'}할 수 있습니다.</p>` +
        (retryLabel ? `<p class="text-[11px] text-slate-600 mt-1">${escapeHtml(examSaveStatusLine())}</p>` : '') +
        (retryLabel ? `<p data-exam-persist class="text-[11px] text-slate-700 mt-1">${escapeHtml(examPersistText())}</p>` : '') +
        `<div class="mt-2 flex flex-wrap gap-2">` +
        `<button type="button" onclick="retryExamSubmitSave()" class="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-extrabold active:scale-95"><i class="ri-refresh-line"></i>${retryLabel || '다시 제출'}</button>` +
        // 두 저장 계층이 실패해도 메모리에 결과가 있는 동안은 항상 내보낼 수 있다.
        (retryLabel ? `<button type="button" data-exam-export onclick="exportExamPendingResult()" class="${examExportBtnClass()}"><i class="ri-download-2-line"></i>결과 내보내기(JSON)</button>` : '') +
        `</div>`;
      room.insertBefore(box, room.firstChild);
    }

    /** 답안지 줄을 채점 요청의 답안 문자열로 잇는다. 제출 전 길이 검사와 채점 요청이 같은 값을 쓴다. */
    function examFullAnswerText() {
      return examAnswersText(examState.answers);
    }

    /** 답안지 줄(answers)을 답안 문자열로. 회차 전체 응시의 각 문항도 같은 식을 쓴다. */
    function examAnswersText(answers) {
      // 줄과 줄 사이는 줄바꿈으로 잇는다. 40자 줄 끝 단어와 다음 줄 첫 단어가 공백 없이
      // 붙으면('여부' + '민사소송법') 트랙 B가 없는 법령명으로 오탐하므로 구분자를 유지한다.
      const a = answers || {};
      return (window.CPLASheetLayout && window.CPLASheetLayout.answersToFullAnswer)
        ? window.CPLASheetLayout.answersToFullAnswer(a)
        : Object.keys(a).sort((x, y) => {
            const [ap, al] = x.split('-').map(Number); const [bp, bl] = y.split('-').map(Number); return ap !== bp ? ap - bp : al - bl;
          }).map(k => String(a[k] || '').replace(/\r/g, '')).filter(v => v.trim()).join('\n');
    }

    async function performSubmitExam() {
      // 6단계: 회차 전체 응시(문항 여러 개)는 문항마다 하나씩 순서대로 채점한다(요구 14.3, submitRoundExam).
      if (examSession && examSession.items.length > 1) { await submitRoundExam(); return; }
      // 저장하지 못한 채점 결과가 남아 있으면 먼저 그것부터 해소한다(새 채점이 이전 결과를 덮지 않게).
      if (pendingExamSave) {
        showMsg('저장하지 못한 채점 결과가 있습니다. 먼저 다시 저장해 주세요.');
        if (pendingExamSave.recovered) { renderExamPendingPanel(); return; } // 새로고침 뒤 복구한 결과는 설정 화면의 복구 영역에 있다.
        document.getElementById('exam-setup').style.display = 'none';
        document.getElementById('exam-room').style.display = 'block';
        showExamSubmitError('채점은 완료됐지만 이 기기에 결과를 저장하지 못했습니다.', '다시 저장');
        return;
      }
      // 요구 17.3·17.5·26.6: 답안이 채점 한도를 넘으면 요청을 보내지 않는다. 자르지 않고, 답안은 화면과 임시 저장에 그대로 둔다.
      // 문제·채점 기준은 시작할 때 검사했다(시작 전에 만든 진행 중 세션은 기존처럼 서버 한도 처리를 따른다).
      const submitAnswer = examFullAnswerText();
      const submitLimits = window.CPLAStudyAdapter && window.CPLAStudyAdapter.checkRequestLimits
        ? window.CPLAStudyAdapter.checkRequestLimits({ answer: submitAnswer, body: { subject: examState.subject, question: examState.question, rubric: examState.rubric, fullAnswer: submitAnswer } }) : null;
      if (submitLimits && !submitLimits.ok) {
        saveExamSessionNow();
        showMsg(submitLimits.message);
        return;
      }
      // 저장 전 용량 점검(§4.2, §5.12): 이미 한도를 넘었으면 채점 요청 전에 막는다(비용 낭비 방지).
      // 응시 시작 화면까지 막지는 않는다 — 정답을 이미 작성한 상태에서 결과를 막으면 작성 내용을 잃을 위험이 더 크다.
      const capCheck = window.CPLAStudyCore && window.CPLAStudyCore.checkCapacityFull ? window.CPLAStudyCore.checkCapacityFull(db, []) : null;
      if (capCheck && !capCheck.ok) {
        showMsg(capCheck.message);
        return;
      }
      const submitBtn = document.getElementById('exam-submit-btn');
      const submitGeneration = authGuard.generation; // 채점 응답이 계정 전환 뒤에 오면 새 범위의 기록에 넣지 않는다.

      await runAiButtonAction({
        button: submitBtn,
        overlayLoading: true,
        getBusy: () => examState.isSubmitting,
        setBusy: (v) => { examState.isSubmitting = v; },
        loadingLabel: (sec) =>
          sec < 8 ? 'AI 채점관이 답안을 분석 중입니다...' :
          sec < 16 ? '조금 더 걸리고 있습니다...' :
                     '응답을 기다리는 중입니다. 잠시만 기다려주세요.',
        execute: async () => {
          exitFullScreen();
          clearInterval(examState.timer);
          removeExamSubmitError();
          const fullAnswer = examFullAnswerText();
          saveExamDraft(fullAnswer);
          saveExamSessionNow(); // 채점 중에 페이지를 닫아도 마지막 답안이 남게 한다.
          const submitGroundingPack = gatherExamGroundingMaterials(examState.subject, examState.question, {
            userAnswer: fullAnswer,
            maxItems: 14,
            maxTextPerItem: 1400,
            maxTotalChars: 36000,
            debugGroundingLog: !!(typeof window !== 'undefined' && window.localStorage && window.localStorage.getItem('debug_grounding') === '1'),
          });
          const result = await gradeAnswerViaServer({
            subject: examState.subject,
            question: examState.question,
            rubric: examState.rubric,
            fullAnswer,
            materials: submitGroundingPack.materials,
          });
          return { result, fullAnswer };
        },
        isEmptyResult: (payload) => {
          const r = payload?.result;
          if (!r || typeof r !== 'object') return true;
          if (r.insufficientGrounding === true) return false;
          return typeof r.score !== 'number';
        },
        emptyFallback: '채점 결과를 받지 못했습니다. 잠시 후 다시 시도해주세요.',
        onSuccess: async ({ result, fullAnswer }) => {
          if (submitGeneration !== authGuard.generation) {
            showMsg('채점 중에 계정이 바뀌어 결과를 기록에 저장하지 않았습니다. 이전 계정으로 다시 로그인하면 임시 저장된 답안으로 이어서 채점할 수 있습니다.');
            return;
          }
          result.details = result.details || {};
          result.details.issue = result.details.issue || 0;
          result.details.law = result.details.law || 0;
          result.details.logic = result.details.logic || 0;
          result.details.conclusion = result.details.conclusion || 0;
          result.details.format = result.details.format || 0;
          result.next3 = result.next3 || [];

          const record = {
            id: Date.now(),
            date: getToday(),
            subject: examState.subject,
            question: examState.question,
            rubric: examState.rubric,
            // '동일 조건 다시 풀기'에서 시간까지 같은 조건으로 복원하려고 함께 저장한다.
            time: examState.time,
            score: result.score,
            feedback: result,
            fullAnswer,
            // 빨간펜 첨삭 답안지가 작성 화면과 같은 페이지·줄 배치로 되살릴 수 있게 원본 줄을 함께 저장한다.
            answerLines: { ...(examState.answers || {}) },
            // 학습자료실에서 등록한 문항이면 어느 자료·회차로 채점했는지 남긴다.
            sourceMaterialId: examState.sourceMaterialId || null,
            sourceRoundId: examState.sourceRoundId || null,
            sourceQuestionId: examState.sourceQuestionId || null,
          };
          // 6단계(요구 18.1·18.7): 학습자료실 문항이면 응시 종류·범위·적용 자료를 남긴다. 직접 입력 문제는 기존 기록 모양 그대로다(요구 18.2).
          if (examState.attempt) record.attempt = Object.assign({}, examState.attempt, { status: 'done' });
          // 채점 성공, 저장 실패: 기록을 보존하고 다시 저장하게 한다(14.9, 27.9, 27.10). 데이터를 지우지 않는다.
          const holdUnsaved = (detail) => {
            examSaveIndicator = null;
            pendingExamSave = { record, fullAnswer, persist: { state: 'writing' } };
            saveExamDraft(fullAnswer, record);
            document.getElementById('exam-setup').style.display = 'none';
            document.getElementById('exam-room').style.display = 'block';
            showMsg('채점은 완료됐지만 이 기기에 결과를 저장하지 못했습니다. 답안과 채점 결과는 그대로 보존됩니다.');
            showExamSubmitError('채점은 완료됐지만 이 기기에 결과를 저장하지 못했습니다.' + (detail ? '\n' + detail : ''), '다시 저장');
            // 세션(pendingResult)에 채점 결과·답안을 넣어 localStorage → IndexedDB 순으로 쓰고 쓰기 결과를 확인한다(N1).
            persistExamPendingResult();
          };
          if (examRecordSplitOn()) {
            // 2D: 기록은 본문서 db.history가 아니라 이 계정의 기록 저장소(기기 사본 → 기록 문서·월 색인)에 둔다.
            record.id = SPLIT.freeRecordId(record.id, examHistory());
            markStudiedToday('exam'); // 본문서에는 학습 기록(studyLog)만 남는다.
            trackExamCloudStart(record, true);
            const saved = await ATTEMPTS.save(record);
            if (submitGeneration !== authGuard.generation) {
              showMsg(saved.ok ? '채점 중에 계정이 바뀌었습니다. 결과는 채점한 계정의 기록으로 저장했습니다.' : '채점 중에 계정이 바뀌어 결과를 기록에 저장하지 않았습니다. 이전 계정으로 다시 로그인하면 임시 저장된 답안으로 이어서 채점할 수 있습니다.');
              return;
            }
            if (!saved.ok) { holdUnsaved(saved.message); return; }
          } else {
            db.history.push(record);
            markStudiedToday('exam');
            trackExamCloudStart(record); // saveDB()가 클라우드 저장을 시작하기 전에 '대기'로 맞춘다.
            if (!saveDB()) {
              db.history.pop();
              holdUnsaved();
              return;
            }
          }

          examState.uploadedRubricText = '';
          document.getElementById('exam-rubric-file').value = '';
          document.getElementById('exam-rubric-name').innerHTML = `<i class="ri-upload-cloud-2-line mr-1"></i>여기를 눌러 PDF 첨부`;
          document.getElementById('exam-rubric-text').value = '';

          document.getElementById('exam-room').style.display = 'none';
          document.getElementById('exam-setup').style.display = 'block';
          clearExamDraft();
          clearExamSessionAfterRecorded(); // 위에서 saveDB() === true 를 확인한 경로에서만 정리한다.
          removeExamSubmitError();
          renderExamResult(record);
          if (capCheck && capCheck.level === 'warn') {
            setTimeout(() => showMsg(capCheck.message), 400);
          }
        },
        onError: (msg) => {
          if (submitGeneration !== authGuard.generation) return;
          // 채점이 실패해도 시험 화면과 작성 답안을 유지한다(바로 재제출 가능).
          document.getElementById('exam-setup').style.display = 'none';
          document.getElementById('exam-room').style.display = 'block';
          showMsg(msg);
          showExamSubmitError(msg);
        },
      });
    }

    /* ===== 6단계: 회차 전체 응시 순차 채점·결과 요약 (작업 6.15·6.18, 요구 14) =====
       문항마다 기존 채점 요청을 하나씩 순서대로 보낸다(문항 안의 사전 검증 병렬 처리는 기존 파이프라인 그대로).
       상태 규칙은 exam-session.js(createGradingGroup·applyGradingResult·nextGradingPlan)에 있고, 묶음 상태는 세션(examSession.grading)에 둔다.
       요청 전에 '채점 중'을 저장해 새로고침되면 실패로 보고 다시 묻는다. 완료(기록 저장 확인)·미작성 문항에는 다시 요청하지 않는다. */
    let roundGradingBusy = false;   // 중복 제출·중복 채점 방지
    let roundPersistFailed = false; // 회차 채점 상태를 기기에 임시 저장하지 못함(화면에 알리고 내보내기를 권한다)
    let examRoundView = null;       // 끝난 회차 결과 요약(세션 정리 뒤에도 닫을 때까지) 또는 기록에서 연 요약

    const ROUND_STATUS_TEXT = { pending: '대기', grading: '채점 중', done: '완료', failed: '실패', empty: '미작성', pendingSave: '저장 대기', missing: '기록 없음(실패·미저장)' };

    function noteRoundPersist(res) {
      if (!examSession || !examSession.grading) return;
      roundPersistFailed = !(res && res.ok);
      renderRoundPanel();
    }

    /** 제출: 문항별 답안 길이 검사(요구 17.3) → 미작성 문항 확인(요구 14.10) → 묶음 만들기 → 순차 채점 */
    async function submitRoundExam() {
      const s = examSession;
      if (!s || roundGradingBusy) return;
      if (s.grading) { runRoundGrading(); return; }
      flushExamActiveItem();
      const answered = s.items.map(it => !!examAnswersText(it.answers).trim());
      if (!answered.some(Boolean)) { showMsg('작성한 답안이 없어 채점하지 않았습니다.'); return; }
      const ADP = window.CPLAStudyAdapter;
      for (let i = 0; i < s.items.length; i++) {
        if (!answered[i] || !ADP || !ADP.checkRequestLimits) continue;
        const it = s.items[i];
        const ans = examAnswersText(it.answers);
        const lim = ADP.checkRequestLimits({ answer: ans, body: { subject: it.subject, question: it.question, rubric: it.rubric, fullAnswer: ans } });
        if (!lim.ok) { saveExamSessionNow(); showMsg((it.label || '') + ': ' + lim.message); return; }
      }
      const capCheck = window.CPLAStudyCore && window.CPLAStudyCore.checkCapacityFull ? window.CPLAStudyCore.checkCapacityFull(db, []) : null;
      if (capCheck && !capCheck.ok) { showMsg(capCheck.message); return; }
      const empty = s.items.filter((it, i) => !answered[i]);
      const begin = async () => {
        if (examSession !== s || s.grading || roundGradingBusy) return;
        flushExamActiveItem();
        let g = EXAM_SESSION.createGradingGroup(s.groupId, s.items.map(it => ({ itemId: it.itemId, hasAnswer: !!examAnswersText(it.answers).trim() })));
        // 사용자가 확인한 미작성 문항에만 요청을 보내지 않는다. 실패한 문항은 미작성이 되지 않는다(요구 14.11).
        EXAM_SESSION.nextGradingPlan(g).unanswered.forEach(id => { g = EXAM_SESSION.applyGradingResult(g, id, { type: 'empty' }); });
        s.grading = g;
        if (examState.timer) clearInterval(examState.timer);
        exitFullScreen();
        applyExamLock();
        syncExamPauseButton();
        await saveExamSessionNow();
        runRoundGrading();
      };
      if (empty.length) {
        customConfirm('미작성 문항: ' + empty.map(it => escapeHtml(it.label || it.itemId)).join(', ') + '\n\n이 문항은 미작성으로 처리하고 AI 채점 요청을 보내지 않습니다(종합 참고 점수에는 0점으로 들어갑니다). 제출할까요?', begin);
      } else begin();
    }

    /** 문항 하나를 기존 채점 요청으로 채점한다. 결과 모양 검사는 한 문항 제출과 같다. */
    async function gradeRoundItem(it) {
      const fullAnswer = examAnswersText(it.answers);
      const pack = gatherExamGroundingMaterials(it.subject, it.question, {
        userAnswer: fullAnswer, maxItems: 14, maxTextPerItem: 1400, maxTotalChars: 36000,
        debugGroundingLog: !!(window.localStorage && window.localStorage.getItem('debug_grounding') === '1'),
      });
      const result = await gradeAnswerViaServer({ subject: it.subject, question: it.question, rubric: it.rubric, fullAnswer, materials: pack.materials });
      if (!result || typeof result !== 'object' || (result.insufficientGrounding !== true && typeof result.score !== 'number')) {
        throw new Error('채점 결과를 받지 못했습니다. 잠시 후 다시 시도해 주세요.');
      }
      return { result, fullAnswer };
    }

    function roundErrorText(e) {
      const raw = String((e && e.message) || '');
      if (/network|fetch|failed\s+to\s+fetch|load\s+failed/i.test(raw)) return '네트워크 상태를 확인한 뒤 다시 시도해 주세요.';
      if (/^HTTP\s5\d\d/i.test(raw) || /서버 처리|서버가 잠시|Server error/i.test(raw)) return '서버가 잠시 응답하지 않습니다. 잠시 후 다시 시도해 주세요.';
      return raw || '채점 요청에 실패했습니다.';
    }

    /** 묶음 구성(문항·원본 배점·확인 여부·미작성). 각 기록에 같이 넣어 기록만으로도 묶음 상태와 종합 참고 점수를 다시 셀 수 있게 한다. */
    function roundGroupItems(s) {
      return s.items.map(it => {
        const gi = s.grading.items.find(x => x.itemId === it.itemId);
        const a = it.attempt || {};
        return { itemId: it.itemId, label: it.label || '', maxScore: typeof a.originalMaxScore === 'number' ? a.originalMaxScore : null, maxScoreConfirmed: a.maxScoreConfirmed === true, empty: !!(gi && gi.status === 'empty') };
      });
    }

    function buildRoundRecord(s, it, graded) {
      const result = graded.result;
      result.details = result.details || {};
      ['issue', 'law', 'logic', 'conclusion', 'format'].forEach(k => { result.details[k] = result.details[k] || 0; });
      result.next3 = result.next3 || [];
      const id = SPLIT && SPLIT.freeRecordId ? SPLIT.freeRecordId(Date.now(), examHistory()) : Date.now();
      return {
        id, date: getToday(), subject: it.subject, question: it.question, rubric: it.rubric, time: it.time,
        score: result.score, feedback: result, fullAnswer: graded.fullAnswer, answerLines: { ...it.answers },
        sourceMaterialId: it.scope.sourceMaterialId || null, sourceRoundId: it.scope.sourceRoundId || null, sourceQuestionId: it.scope.sourceQuestionId || null,
        attempt: Object.assign({}, it.attempt || {}, { v: 1, kind: 'regular', groupId: s.groupId, itemId: it.itemId, status: 'done', groupItems: roundGroupItems(s) }),
      };
    }

    /** 같은 묶음·문항의 기록이 이미 있는가(저장 직후 중단 등). 있으면 다시 채점하지 않는다(요구 14.7). */
    function findRoundRecord(groupId, itemId) {
      return examHistory().find(h => h && !h.summaryOnly && h.attempt && String(h.attempt.groupId) === String(groupId) && h.attempt.itemId === itemId) || null;
    }

    /**
     * 기록 하나를 저장한다. 계정·동기화·중복 판단은 한 문항 다시 저장과 같은 planResave·resavePending이다(채점 요청 없음).
     * 반환 { ok, message? }. ok는 기기 저장(또는 2D 기록 저장소 저장)이 확인됐을 때만 참이다.
     */
    async function persistRoundRecord(record) {
      try {
        if (examRecordSplitOn()) {
          const plan = EXAM_SESSION.planResave({ ...examResaveCtx(), history: examHistory(), recordId: record.id });
          if (plan.action === 'blocked') return { ok: false, message: plan.message };
          if (plan.action === 'save') {
            const res = await ATTEMPTS.save(record);
            if (!res.ok) return { ok: false, message: '채점 결과를 기록에 저장하지 못했습니다. 결과는 보존했습니다. ' + (res.message || '') };
            markStudiedToday('exam');
          }
          return { ok: true };
        }
        const res = EXAM_SESSION.resavePending({ ctx: examResaveCtx(), history: db.history, record, saveDB: () => saveDB() });
        if (res.status === 'saved') markStudiedToday('exam');
        if (res.status === 'saved' || res.status === 'already_saved') return { ok: true };
        return { ok: false, message: res.message || '채점 결과를 이 기기에 저장하지 못했습니다. 결과는 보존했습니다. 저장 공간을 확인한 뒤 [저장 다시 시도]를 눌러 주세요.' };
      } catch (e) {
        return { ok: false, message: '채점 결과를 저장하지 못했습니다. 결과는 보존했습니다. ' + String((e && e.message) || e) };
      }
    }

    function setRoundProgress(s) {
      const el = document.getElementById('loading-progress');
      if (!el) return;
      if (!s || !s.grading) { el.textContent = ''; return; }
      const finished = s.grading.items.filter(x => x.status === 'done' || x.status === 'empty').length;
      el.textContent = `회차 채점 ${finished}/${s.grading.items.length}문항 · ` + s.items.map(it => {
        const gi = s.grading.items.find(x => x.itemId === it.itemId);
        return (it.label || '') + ' ' + (ROUND_STATUS_TEXT[gi ? gi.status : 'pending'] || '');
      }).join(' · ');
    }

    /**
     * 순차 채점. 먼저 저장 대기 결과를 채점 요청 없이 다시 저장하고(요구 14.9), saveOnly가 아니면 남은 문항(대기·실패)을 하나씩 채점한다.
     * 계정이 바뀌거나 세션이 바뀌면 멈춘다(그 결과는 새 범위에 넣지 않는다).
     */
    async function runRoundGrading(opts) {
      const s = examSession;
      if (!s || !s.grading || roundGradingBusy) return;
      const saveOnly = !!(opts && opts.saveOnly);
      roundGradingBusy = true;
      const gen = authGuard.generation;
      const live = () => examSession === s && gen === authGuard.generation;
      showLoading(saveOnly ? '보존한 채점 결과를 저장하고 있습니다…' : '회차 채점을 시작합니다…');
      setRoundProgress(s);
      try {
        for (const id of EXAM_SESSION.nextGradingPlan(s.grading).toSave) {
          const gi = s.grading.items.find(x => x.itemId === id);
          const res = await persistRoundRecord(gi.record);
          if (!live()) return;
          if (res.ok) s.grading = EXAM_SESSION.applyGradingResult(s.grading, id, { type: 'saved' });
          else if (res.message) showMsg(res.message);
        }
        await saveExamSessionNow();
        if (!saveOnly) {
          for (const id of EXAM_SESSION.nextGradingPlan(s.grading).toGrade) {
            if (!live()) return;
            const it = s.items.find(x => x.itemId === id);
            const existing = findRoundRecord(s.groupId, id);
            if (existing) {
              s.grading = EXAM_SESSION.applyGradingResult(s.grading, id, { type: 'existing', recordId: existing.id });
              await saveExamSessionNow();
              continue;
            }
            s.grading = EXAM_SESSION.applyGradingResult(s.grading, id, { type: 'start' });
            await saveExamSessionNow(); // 요청 전에 '채점 중'을 남긴다. 끊기면 다시 열 때 실패로 보고 다시 묻는다.
            setRoundProgress(s);
            renderRoundPanel();
            let outcome;
            try {
              const graded = await gradeRoundItem(it);
              if (!live()) return;
              const record = buildRoundRecord(s, it, graded);
              const saved = await persistRoundRecord(record);
              if (!live()) return;
              if (!saved.ok && saved.message) showMsg(saved.message);
              outcome = saved.ok ? { type: 'success', recordId: record.id, saved: true } : { type: 'success', recordId: record.id, saved: false, record };
            } catch (e) {
              if (!live()) return;
              outcome = { type: 'fail', error: roundErrorText(e) };
            }
            s.grading = EXAM_SESSION.applyGradingResult(s.grading, id, outcome);
            await saveExamSessionNow();
            setRoundProgress(s);
            renderRoundPanel();
          }
        }
      } finally {
        roundGradingBusy = false;
        const pEl = document.getElementById('loading-progress');
        if (pEl) pEl.textContent = '';
        hideLoading();
      }
      if (live()) finishRoundGrading(s);
    }
    window.runRoundGrading = runRoundGrading;
    window.retryRoundSaves = () => runRoundGrading({ saveOnly: true });

    /** 채점을 마친 뒤: 모두 완료(기록 저장 확인)·미작성이면 임시 세션을 정리하고 요약만 남긴다. 일부 실패·저장 대기면 세션을 그대로 둔다. */
    function finishRoundGrading(s) {
      document.getElementById('exam-room').style.display = 'none';
      document.getElementById('exam-setup').style.display = 'block';
      if (EXAM_SESSION.groupStatus(s.grading) === 'done') {
        examRoundView = Object.assign(roundViewFromSession(s), { live: false });
        clearExamSessionAfterRecorded(); // 모든 문항이 저장 확인(done) 또는 미작성(empty)이다(요구 27.8)
        showMsg('회차 채점이 끝났습니다. 문항별 결과와 빨간펜 첨삭은 [결과·첨삭]에서 볼 수 있습니다.');
      } else {
        showMsg('일부 문항의 채점이나 저장이 끝나지 않았습니다. 성공한 결과는 보존했고, 남은 문항만 다시 채점할 수 있습니다.');
      }
      renderRoundPanel();
    }

    /** 진행 중인 회차 세션의 화면 모델. 점수는 저장한 기록(또는 저장 대기 결과)에서 읽는다. */
    function roundViewFromSession(s) {
      const first = s.items[0] || {};
      const a0 = first.attempt || {};
      return {
        live: true,
        title: [first.subject, a0.roundLabel].filter(Boolean).join(' · ') || '회차 응시',
        status: EXAM_SESSION.groupStatus(s.grading),
        items: s.items.map(it => {
          const gi = s.grading.items.find(x => x.itemId === it.itemId) || { status: 'pending' };
          const rec = gi.status === 'pendingSave' ? gi.record : gi.recordId != null ? findExamRecord(gi.recordId) : null;
          const a = it.attempt || {};
          return {
            itemId: it.itemId, label: it.label || it.itemId, status: gi.status, error: gi.error || '',
            recordId: gi.status === 'done' ? gi.recordId : null,
            score: rec && typeof rec.score === 'number' ? rec.score : null,
            maxScore: typeof a.originalMaxScore === 'number' ? a.originalMaxScore : null, maxScoreConfirmed: a.maxScoreConfirmed === true,
          };
        }),
      };
    }

    /** 기록에서 연 회차 요약(요구 18.3·18.5). 묶음 구성을 모르는 다른 기기 요약만 있으면 기록 목록만 보인다. */
    function roundViewFromHistory(groupId) {
      const CORE = window.CPLAStudyCore;
      const g = CORE && CORE.groupRecords ? CORE.groupRecords(examHistory()).groups.find(x => x.groupId === String(groupId)) : null;
      if (!g) return null;
      const a0 = (g.records[0] && g.records[0].attempt) || {};
      const items = g.items || g.records.map(r => ({ itemId: String((r.attempt && r.attempt.itemId) || r.id), label: (r.attempt && r.attempt.scopeLabel) || '', status: 'done', recordId: r.id, score: typeof r.score === 'number' ? r.score : null, maxScore: null, maxScoreConfirmed: false }));
      return { live: false, title: [g.subject, a0.roundLabel, g.date].filter(Boolean).join(' · ') || '회차 응시', status: g.status, items };
    }

    function openRoundFromHistory(groupId) {
      const view = roundViewFromHistory(groupId);
      if (!view) { showMsg('이 회차 응시 기록을 찾지 못했습니다.'); return; }
      examRoundView = view;
      navigate('exam');
      if (!examSession) { document.getElementById('exam-room').style.display = 'none'; document.getElementById('exam-setup').style.display = 'block'; }
      renderRoundPanel();
    }
    window.openRoundFromHistory = openRoundFromHistory;

    function closeRoundPanel() { examRoundView = null; renderRoundPanel(); }
    window.closeRoundPanel = closeRoundPanel;

    /** 저장하지 못한 회차 결과를 파일로 내려받는다(기록 하나에 파일 하나, 가져오기 기능은 없다). */
    function exportRoundPending() {
      const s = examSession;
      const list = s && s.grading ? s.grading.items.filter(x => x.status === 'pendingSave' && x.record) : [];
      if (!list.length) { showMsg('내보낼 결과가 없습니다.'); return; }
      list.forEach((x, i) => setTimeout(() => {
        try {
          const payload = EXAM_SESSION.buildExportPayload({ uid: s.uid, savedAt: Date.now(), record: x.record });
          const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
          const el = document.createElement('a');
          el.href = url; el.download = EXAM_SESSION.exportFileName(payload);
          document.body.appendChild(el); el.click(); el.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (e) { showMsg('내보내기에 실패했습니다: ' + String((e && e.message) || e)); }
      }, i * 400));
      showMsg('저장하지 못한 결과 ' + list.length + '건을 파일로 내보냅니다. 파일을 안전한 곳에 보관해 주세요.');
    }
    window.exportRoundPending = exportRoundPending;

    /** 회차 응시를 여기서 마친다(사용자 확인 뒤에만). 저장한 기록은 남고, 저장 대기 결과·채점하지 않은 답안은 지운다. */
    function abandonRoundGrading() {
      const s = examSession;
      if (!s || !s.grading || roundGradingBusy) return;
      const plan = EXAM_SESSION.nextGradingPlan(s.grading);
      customConfirm('회차 응시를 여기서 마칩니다. 이미 기록에 저장된 문항 결과는 그대로 남습니다.' +
        (plan.toSave.length ? `\n⚠ 저장하지 못한 결과 ${plan.toSave.length}건은 지워집니다. 먼저 [저장 못한 결과 내보내기]를 권합니다.` : '') +
        (plan.toGrade.length ? `\n채점하지 않은 문항 ${plan.toGrade.length}개의 답안도 지워집니다.` : '') + '\n\n마칠까요?', async () => {
        if (examSession !== s || roundGradingBusy) return;
        examRoundView = Object.assign(roundViewFromSession(s), { live: false });
        const uid = s.uid;
        const wrote = !examSessionUidPending;
        const idb = examSessionIdbMayExist;
        stopExamSessionAutosave();
        examSession = null; examSessionUidPending = false; examSessionIdbMayExist = false; examSaveSeq++;
        roundPersistFailed = false;
        setExamSaveStatus('idle');
        renderRoundPanel();
        const errors = wrote ? await removeExamSessionLayers(uid, idb) : [];
        if (errors.length) showMsg('임시 저장을 정리하지 못했습니다. 다음에 열면 복구 안내가 나올 수 있습니다.');
      });
    }
    window.abandonRoundGrading = abandonRoundGrading;

    /** 회차 결과 요약(요구 14.5·14.12~14.15): 문항별 상태·점수·원본 배점, 조건을 맞출 때만 종합 참고 점수. 각 문항은 기존 결과 화면·빨간펜으로 연다. */
    function renderRoundPanel() {
      const box = document.getElementById('exam-round-panel');
      if (!box) return;
      const live = !!(examSession && examSession.grading);
      const view = live ? roundViewFromSession(examSession) : examRoundView;
      if (!view) { box.classList.add('hidden'); box.innerHTML = ''; return; }
      const comp = EXAM_SESSION.compositeScore(view.items);
      const plan = live ? EXAM_SESSION.nextGradingPlan(examSession.grading) : null;
      const statusText = { done: '완료', partial: '일부 실패', grading: '채점 진행 중', unknown: '구성 확인 불가(다른 기기 요약)' }[view.status] || '';
      const btn = 'inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-[11px] font-extrabold active:scale-95 ';
      // 7단계(작업 7.5·제안 B·C): 좁은 화면에서도 읽히는 문항 목록. AI 채점 점수·확인된 원본 배점·종합 참고 점수를 다른 이름으로 보인다.
      const rows = view.items.map(it => `<li class="exam-round-item">` +
        `<div class="min-w-0"><p class="text-[13px] font-extrabold text-slate-800">${escapeHtml(it.label)}</p>` +
        `<p class="text-[11px] font-bold ${it.status === 'failed' || it.status === 'missing' ? 'text-rose-600' : 'text-slate-500'}">${escapeHtml(ROUND_STATUS_TEXT[it.status] || it.status)}${it.error ? ` · <span class="font-normal">${escapeHtml(it.error)}</span>` : ''}</p></div>` +
        `<dl class="exam-round-nums"><div><dt>AI 채점</dt><dd class="text-emerald-700">${typeof it.score === 'number' ? escapeHtml(EXAM_SESSION.aiScoreText(it.score)) : '-'}</dd></div>` +
        `<div><dt>원본 배점</dt><dd>${escapeHtml(EXAM_SESSION.maxScoreText(it.maxScore, it.maxScoreConfirmed))}</dd></div></dl>` +
        // 결과 버튼이 없는 문항도 같은 칸을 비워 두어 점수·배점·버튼 위치를 문항마다 맞춘다.
        (it.status === 'done' && it.recordId != null ? `<button type="button" onclick="viewHistory(${Number(it.recordId)})" class="${btn}bg-white border border-indigo-200 text-indigo-700">결과·첨삭</button>` : '<span class="exam-round-slot" aria-hidden="true"></span>') +
        `</li>`).join('');
      const compLine = comp.value != null
        ? `<p class="text-[13px] font-extrabold text-indigo-900 mt-2">종합 참고 점수 ${escapeHtml(EXAM_SESSION.compositeText(comp.value))} <span class="text-[10px] font-bold text-slate-500">(100점 기준 참고값)</span></p>` +
          `<p class="text-[10px] text-slate-500">각 문항의 AI 채점 점수(100점 기준)를 확인된 원본 배점(합계 ${escapeHtml(String(comp.totalMax))}점)으로 가중 평균했습니다. 미작성 문항은 0점으로 넣었습니다. 강사 채점 점수가 아니며 등급을 붙이지 않습니다.</p>`
        : `<p class="text-[11px] text-slate-500 mt-2">종합 참고 점수: 계산하지 않음 — ${escapeHtml(comp.message || '')}</p>`;
      const buttons = [];
      if (live && !roundGradingBusy) {
        if (plan.toGrade.length) buttons.push(`<button type="button" onclick="runRoundGrading()" class="${btn}bg-indigo-600 hover:bg-indigo-700 text-white"><i class="ri-refresh-line"></i>${plan.failed.length ? '실패한 문항만 다시 채점' : '남은 문항 이어서 채점'} (${plan.toGrade.length})</button>`);
        if (plan.toSave.length) {
          buttons.push(`<button type="button" onclick="retryRoundSaves()" class="${btn}bg-rose-600 hover:bg-rose-700 text-white"><i class="ri-save-line"></i>저장 다시 시도 (${plan.toSave.length})</button>`);
          buttons.push(`<button type="button" onclick="exportRoundPending()" class="${btn}bg-white border border-slate-300 text-slate-700"><i class="ri-download-2-line"></i>저장 못한 결과 내보내기(JSON)</button>`);
        }
        buttons.push(`<button type="button" onclick="abandonRoundGrading()" class="${btn}bg-white border border-slate-300 text-slate-600">회차 응시 마치기</button>`);
      }
      if (!live) buttons.push(`<button type="button" onclick="closeRoundPanel()" class="${btn}bg-white border border-slate-300 text-slate-600">닫기</button>`);
      box.innerHTML =
        `<p class="text-[12px] md:text-[13px] font-extrabold text-indigo-900">회차 응시 결과 · ${escapeHtml(view.title)}${statusText ? ' · ' + escapeHtml(statusText) : ''}</p>` +
        // 7단계 보완: 종합 참고 점수(또는 계산하지 않은 사유)를 문항 목록보다 먼저 보인다.
        compLine +
        `<ul class="mt-2">${rows}</ul>` +
        (live && roundPersistFailed ? `<p class="text-[11px] font-bold text-rose-700 mt-1">⚠ 채점 진행 상태를 이 기기에 임시 저장하지 못했습니다. 이 화면을 닫으면 저장 대기 결과를 잃을 수 있으니 먼저 내보내 주세요.</p>` : '') +
        `<div class="mt-2 flex flex-wrap gap-2">${buttons.join('')}</div>`;
      box.classList.remove('hidden');
    }

    function buildExamDimensionRows(fb, subject) {
      const d = fb && fb.details ? fb.details : {};
      return examRubricDims(subject).map((row) => {
        const val = Math.min(Math.max(Number(d[row.key]) || 0, 0), row.max);
        const ratio = row.max ? val / row.max : 1;
        return { ...row, val, ratio, weak: ratio < EXAM_WEAK_RATIO };
      });
    }

    function renderExamOutcomeSummary(data) {
      const fb = data.feedback || {};
      const dims = buildExamDimensionRows(fb, data.subject);
      const weakDims = dims.filter((x) => x.weak);
      const strongCount = dims.length - weakDims.length;

      const sumScoreEl = document.getElementById('res-sum-score');
      if (sumScoreEl) {
        sumScoreEl.textContent = typeof data.score === 'number' ? String(data.score) : '—';
        // 하단 총점 숫자도 상단 히어로 카드와 같은 등급 포인트 컬러로 맞춘다.
        const spec = lastExamGradeLetter ? EXAM_GRADE_SPECS[lastExamGradeLetter] : null;
        sumScoreEl.style.color = spec ? spec.point : '';
      }

      const dimTotalEl = document.getElementById('res-sum-dim-total');
      if (dimTotalEl) dimTotalEl.textContent = String(dims.length);

      const strongEl = document.getElementById('res-sum-strong-count');
      if (strongEl) strongEl.textContent = String(strongCount);
      const weakEl = document.getElementById('res-sum-weak-count');
      if (weakEl) weakEl.textContent = String(weakDims.length);

      const capEl = document.getElementById('res-sum-caption');
      if (capEl) {
        if (weakDims.length === 0) {
          capEl.textContent = '배점 항목만 보면 큰 허점은 적어 보입니다. 피드백·모범답안과 대조하여 결론·형식까지 다듬어 보세요.';
        } else {
          const labels = weakDims.map((x) => `「${x.label}」`).join(', ');
          capEl.textContent = `상대적으로 ${labels} 에서 추가 감점·보완 여지가 있습니다. 아래 가이드와 모범답안 영역을 함께 보세요.`;
        }
      }

      const rowsEl = document.getElementById('res-dimension-rows');
      if (rowsEl) {
        rowsEl.innerHTML = dims
          .map((row) => {
            const pct = Math.round(row.ratio * 100);
            const cls = row.weak ? 'border-rose-200 bg-rose-50/45' : 'border-emerald-100 bg-emerald-50/30';
            const badge = row.weak
              ? '<span class="text-[10px] font-extrabold text-rose-600 bg-white/90 px-1.5 py-0.5 rounded">보완</span>'
              : '<span class="text-[10px] font-extrabold text-emerald-600 bg-white/90 px-1.5 py-0.5 rounded">양호</span>';
            const barClr = row.weak ? 'bg-rose-400' : 'bg-emerald-400';
            return `<div class="flex flex-col sm:flex-row sm:items-center gap-2 p-2 md:p-2.5 rounded-xl border ${cls}">
              <div class="flex justify-between items-center gap-2 sm:w-52 shrink-0">
                <span class="text-[11px] md:text-xs font-bold text-slate-700">${escapeHtml(row.label)}</span>
                ${badge}
              </div>
              <div class="flex flex-1 items-center gap-2 min-w-0">
                <div class="flex-1 h-2 bg-white/80 rounded-full overflow-hidden border border-slate-100/80">
                  <div class="h-full ${barClr}" style="width:${pct}%"></div>
                </div>
                <span class="text-[11px] font-mono font-bold text-slate-600 w-[52px] text-right">${row.val}/${row.max}</span>
              </div>
            </div>`;
          })
          .join('');
      }

      const tipsWrap = document.getElementById('res-weak-tips');
      const tipsList = document.getElementById('res-weak-tips-list');
      if (tipsWrap && tipsList) {
        if (weakDims.length === 0) {
          tipsWrap.classList.add('hidden');
          tipsList.innerHTML = '';
        } else {
          tipsWrap.classList.remove('hidden');
          tipsList.innerHTML = weakDims.map((w) => `<li><span class="font-bold text-slate-800">${escapeHtml(w.label)}:</span> ${escapeHtml(w.tip)}</li>`).join('');
        }
      }
    }

    function scrollToExamSection(domId) {
      const el = document.getElementById(domId);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    function retryFromLastExamResult() {
      if (!lastExamResultRecord) {
        showMsg('결과 정보가 없습니다. 대시보드의 최근 기록에서 「재도전」을 이용해 주세요.');
        return;
      }
      retryExam(lastExamResultRecord.id);
    }

    function saveLastExamWeaknessFlashcards() {
      if (!lastExamResultRecord) {
        showMsg('먼저 모의고사를 제출하여 결과를 확인해 주세요.');
        return;
      }
      const r = lastExamResultRecord;
      const fb = r.feedback || {};
      const dims = buildExamDimensionRows(fb);
      const weakLine = dims.filter((x) => x.weak).map((x) => `${x.label} ${x.val}/${x.max}`).join(', ') || '(배점 항목 균형)';

      const qPreview = String(r.question || '모의고사').trim().replace(/\s+/g, ' ');
      const front =
        `[모의고사 복습] ${String(r.subject || '').trim()}\n` +
        `${qPreview.slice(0, 220)}${qPreview.length > 220 ? '…' : ''}`;

      const parts = [`점수 ${typeof r.score === 'number' ? r.score : '미확정'}/100`, `보완 권장 배점: ${weakLine}`, ''];
      if ((fb.missing || '').trim()) parts.push('[부족한 점]\n' + fb.missing.trim());
      if (Array.isArray(fb.next3) && fb.next3.length) parts.push('[다음에 할 일]\n• ' + fb.next3.slice(0, 5).join('\n• '));

      let back = parts.join('\n').trim().slice(0, 3800);
      if (back.length < 24) back = `[요약 복습]\n${weakLine}`;

      db.flashcards.push({
        id: `${Date.now()}-${Math.floor(Math.random() * 1000000)}`,
        subject: String(r.subject || '모의고사').trim(),
        front,
        back,
        repetition: 0,
        interval: 0,
        efactor: 2.5,
        nextReview: getLocalNow(),
      });
      saveDB();
      showMsg('복습 플래시카드를 추가했습니다. 플래시카드 탭에서 확인할 수 있습니다.');
    }

    async function explainLastExamDeductionWithAI() {
      if (!lastExamResultRecord) {
        showMsg('결과 정보를 찾을 수 없습니다.');
        return;
      }
      const btn = document.getElementById('res-ai-explain-btn');
      const out = document.getElementById('res-ai-explain-out');

      await runAiButtonAction({
        button: btn,
        getBusy: () => examResultAiExplainLoading,
        setBusy: (v) => {
          examResultAiExplainLoading = v;
        },
        loadingLabel: (sec) =>
          sec < 6
            ? 'AI가 채점 결과를 바탕으로 설명 중입니다…'
            : sec < 14
              ? '조금만 더 기다려 주세요…'
              : '응답 대기 중…',
        execute: async () => {
          const r = lastExamResultRecord;
          const fb = r.feedback || {};
          const d = fb.details || {};
          const qShort = String(r.question || '').trim().slice(0, 380);
          const backBits = [
            `총점 ${typeof r.score === 'number' ? r.score + '/100' : '미확정'}`,
            `세부: 쟁점 ${d.issue}/25, 법규 ${d.law}/30, 논리 ${d.logic}/25, 결론 ${d.conclusion}/10, 형식 ${d.format}/10`,
          ];
          if ((fb.good || '').trim()) backBits.push(`잘한 점: ${fb.good.trim().slice(0, 220)}`);
          if ((fb.missing || '').trim()) backBits.push(`부족한 점: ${fb.missing.trim().slice(0, 450)}`);
          if (Array.isArray(fb.next3) && fb.next3.length) backBits.push(`다음 조언: ${fb.next3.join(' / ')}`);
          if ((fb.advice || '').trim()) backBits.push(`조언: ${String(fb.advice).trim().slice(0, 200)}`);
          const res = await askAiTutorViaServer({
            subject: String(r.subject || '노무사').trim().slice(0, 100) || '노무사',
            front: (`모의고사 문제(발문 요지):\n${qShort}`).slice(0, 500),
            back: backBits.join('\n').slice(0, 998),
            question:
              '위는 내 모의고사 AI 채점 요약이다. 수험생 입장에서 감점이 예상되는 지점과, 우선 무엇을 어떻게 보완하면 좋은지 5~8문장으로 구체적으로 설명해 줘.',
          });
          return res;
        },
        isEmptyResult: (res) => !String(res?.answer || '').trim(),
        emptyFallback: '설명을 받지 못했습니다. 잠시 후 다시 시도해주세요.',
        onSuccess: (res) => {
          out.classList.remove('hidden');
          out.innerHTML = `<strong class="text-indigo-700 block mb-2"><i class="ri-sparkling-2-line"></i> AI 복습 가이드</strong><div>${escapeHtml(res.answer).replace(/\n/g, '<br>')}</div>`;
        },
        onError: (msg) => {
          out.classList.remove('hidden');
          out.innerHTML = `<span class="text-rose-600">${escapeHtml(msg)}</span>`;
        },
      });
    }

    function renderExamGradeGroundingRow(data) {
      const wrap = document.getElementById('res-grade-grounding-row');
      if (!wrap) return;
      const fb = data.feedback || {};
      const cites = Array.isArray(fb.citations) ? fb.citations : [];
      const hasNew =
        fb.insufficientGrounding === true ||
        typeof fb.groundingStrength === 'string' ||
        cites.length > 0;
      if (!hasNew) {
        wrap.classList.add('hidden');
        wrap.innerHTML = '';
        return;
      }

      wrap.classList.remove('hidden');

      let statusChip = '';
      if (fb.insufficientGrounding === true) {
        statusChip =
          '<span class="inline-block px-2 py-1 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-900">채점 근거 · 자료 부족</span>';
      } else if (fb.groundingStrength === 'partial') {
        statusChip =
          '<span class="inline-block px-2 py-1 rounded-full text-[10px] font-extrabold bg-amber-50 text-amber-800 border border-amber-200">채점 근거 · 부분 (인용 1건)</span>';
      } else {
        statusChip = `<span class="inline-block px-2 py-1 rounded-full text-[10px] font-extrabold bg-teal-100 text-teal-900">채점 근거 · 충분 (${cites.length}건 검증)</span>`;
      }

      let html = `<div class="flex flex-wrap gap-2 justify-center md:justify-start items-center">${statusChip}<span class="text-[10px] text-slate-500">저장 학습 자료 인용 문자열 검증 통과 분만 표시합니다.</span></div>`;

      if (fb.groundingReason && String(fb.groundingReason).trim()) {
        html += `<p class="text-[11px] text-amber-950 bg-amber-50 border border-amber-100 rounded-lg p-3 whitespace-pre-wrap leading-relaxed">${escapeHtml(fb.groundingReason)}</p>`;
      }
      if (fb.verdict && String(fb.verdict).trim()) {
        html += `<div><p class="text-[10px] font-bold text-slate-500 mb-1">판정 (자료+루브릭 반영 요약)</p><p class="text-[12px] text-slate-800 whitespace-pre-wrap leading-relaxed">${escapeHtml(String(fb.verdict)).replace(/\n/g, '<br>')}</p></div>`;
      }
      if (Array.isArray(fb.deductions) && fb.deductions.length) {
        html += `<div><p class="text-[10px] font-bold text-slate-500 mb-1">감점 포인트 후보</p><ul class="list-disc pl-4 text-[11px] text-slate-700 space-y-1">${fb.deductions.map((d) => `<li>${escapeHtml(String(d))}</li>`).join('')}</ul></div>`;
      }
      if (cites.length) {
        html += `<div><p class="text-[10px] font-bold text-slate-500 mb-2">채점 인용</p><ul class="space-y-2">`;
        cites.forEach((c) => {
          const title = escapeHtml(String(c.label || c.materialId || ''));
          const q = escapeHtml(String(c.quote || ''));
          html += `<li class="border border-slate-200 rounded-lg p-2.5 bg-white text-left shadow-sm"><div class="text-[10px] font-extrabold text-teal-700">${title}</div><blockquote class="text-[11px] border-l-4 border-teal-400 pl-2 my-1 text-slate-800 italic">${q}</blockquote></li>`;
        });
        html += '</ul></div>';
      }

      wrap.innerHTML = html;
    }

    function getExamGroundingFollowUpMode(data) {
      const fb = data.feedback || {};
      if (fb.insufficientGrounding === true) return 'insufficient';
      if (fb.groundingStrength === 'partial') return 'partial';
      if (fb.groundingStrength === 'full') return 'full';
      return 'legacy';
    }

    function openGroundingMaterialsDetailsUsed() {
      const det = document.getElementById('res-grounding-materials-details');
      if (det) {
        try {
          det.open = true;
        } catch (e) {
          det.setAttribute('open', 'open');
        }
        det.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } else showMsg('자료 목록 영역을 찾지 못했습니다.');
    }

    function focusGroundedExplainButton() {
      const card = document.getElementById('res-grounded-explain-card');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      const btn = document.getElementById('res-grounded-explain-btn');
      if (btn) setTimeout(() => btn.focus(), 400);
    }

    async function groundedExplainOnlyFromActions() {
      focusGroundedExplainButton();
      await runGroundedExamExplain();
    }

    function navigateGroundingRelatedAdd() {
      showMsg('카드 작성 화면으로 이동합니다. 과목만 맞춰도 검색 매칭이 좋아집니다.');
      navigate('flashcard');
      setTimeout(() => toggleManualCardForm(), 260);
    }

    function openGroundingRelatedMaterialsHub() {
      openGroundingMaterialsDetailsUsed();
      showMsg(
        '위 목록이 이번에 선별된 자료입니다. 부족하면 플래시카드·개요 탭으로 이동해 같은 과목의 노트를 더 쌓은 뒤 재채점해 보세요.',
      );
    }

    async function retryGroundedRegradeSameAnswer() {
      if (retryGroundedRegradeLoading) return;
      const rec = lastExamResultRecord;
      if (!rec || !rec.question) {
        showMsg('결과 또는 발문 정보가 없습니다.');
        return;
      }
      // 요구 17.5: 다시 채점도 같은 한도로 먼저 잰다. 넘으면 요청을 보내지 않고 기록은 그대로 둔다.
      const regradeLimits = window.CPLAStudyAdapter && window.CPLAStudyAdapter.checkRequestLimits
        ? window.CPLAStudyAdapter.checkRequestLimits({ question: rec.question, rubric: rec.rubric || '', answer: rec.fullAnswer || '' }) : null;
      if (regradeLimits && !regradeLimits.ok) { showMsg(regradeLimits.message); return; }
      retryGroundedRegradeLoading = true;
      showLoading('근거 자료를 다시 선별하고 채점합니다…');
      try {
        const fa = String(rec.fullAnswer || '');
        const pack = gatherExamGroundingMaterials(rec.subject, rec.question, {
          userAnswer: fa,
          maxItems: 14,
          maxTextPerItem: 1400,
          maxTotalChars: 36000,
          debugGroundingLog:
            typeof localStorage !== 'undefined' && localStorage.getItem('debug_grounding') === '1',
        });
        lastExamGroundingPack = pack;
        updateExamGroundingPanelFromPack();

        const result = await gradeAnswerViaServer({
          subject: rec.subject,
          question: rec.question,
          rubric: rec.rubric,
          fullAnswer: fa,
          materials: pack.materials,
        });

        result.details = result.details || {};
        result.details.issue = result.details.issue || 0;
        result.details.law = result.details.law || 0;
        result.details.logic = result.details.logic || 0;
        result.details.conclusion = result.details.conclusion || 0;
        result.details.format = result.details.format || 0;
        result.next3 = result.next3 || [];

        rec.score = result.score;
        rec.feedback = result;
        if (ATTEMPTS && ATTEMPTS.has(rec.id)) {
          // 2D 기록: 판을 올려 기록 저장소에 다시 쓴다(서버에는 이전 판을 덮는 쓰기만 보낸다). 본문서 db.history는 건드리지 않는다.
          const saved = await ATTEMPTS.save(rec);
          if (!saved.ok) showMsg(saved.message);
        } else {
          const idx = db.history.findIndex((h) => String(h.id) === String(rec.id));
          if (idx > -1) db.history[idx] = rec;
          saveDB();
        }
        renderExamResult(rec);
        if (result.insufficientGrounding === true || typeof result.score !== 'number') {
          showMsg('아직 근거가 부족하거나 인용 검증에 실패했습니다. 카드·개요를 더 쌓고 다시 시도해 보세요.');
        } else showMsg('자료 선별 로직으로 다시 채점했습니다.');
      } catch (e) {
        showMsg(String(e?.message || '재채점 요청에 실패했습니다.'));
      } finally {
        retryGroundedRegradeLoading = false;
        hideLoading();
      }
    }

    function renderExamGroundingFollowUpActions(data) {
      const bannerEl = document.getElementById('res-grounding-action-banner');
      const btnWrap = document.getElementById('res-grounding-action-buttons');
      if (!bannerEl || !btnWrap) return;

      const mode = getExamGroundingFollowUpMode(data);
      const fb = data.feedback || {};
      const pack = lastExamGroundingPack;
      const nMat = pack && Array.isArray(pack.materials) ? pack.materials.length : 0;

      function actBtn(surface, onc, htmlInner) {
        return `<button type="button" onclick="${onc}" class="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-xl text-[11px] font-extrabold shadow-sm transition-all active:scale-[0.98] ${surface}">${htmlInner}</button>`;
      }

      if (mode === 'legacy') {
        bannerEl.classList.add('hidden');
        bannerEl.innerHTML = '';
        btnWrap.classList.remove('hidden');
        btnWrap.innerHTML = [
          actBtn(
            'bg-slate-800 hover:bg-slate-900 text-white',
            'retryGroundedRegradeSameAnswer()',
            '<i class="ri-refresh-line"></i> 자료 재선별·재채점',
          ),
          actBtn(
            'bg-white border border-teal-200 text-teal-800 hover:bg-teal-50',
            'openGroundingMaterialsDetailsUsed()',
            '<i class="ri-folder-open-line"></i> 선별 자료 보기',
          ),
          actBtn(
            'bg-teal-600 hover:bg-teal-700 text-white',
            'focusGroundedExplainButton()',
            '<i class="ri-shield-check-line"></i> 자료 해설 받기',
          ),
          actBtn(
            'bg-emerald-600 hover:bg-emerald-700 text-white',
            'saveLastExamWeaknessFlashcards()',
            '<i class="ri-stack-line"></i> 복습 카드 만들기',
          ),
        ].join('');
        return;
      }

      let bannerInner = '';
      let buttonsHtml = '';

      if (mode === 'insufficient') {
        const subTip = !nMat
          ? '원인 분류 · 선택된 학습 근거 조각이 없거나 너무 적었을 수 있습니다.'
          : '원인 분류 · 조각은 있었으나 채택 인용이 자료 원문과 정확히 일치하지 않았을 수 있습니다.';
        bannerInner = `
          <div class="border-l-4 border-amber-500 pl-3">
            <p class="text-sm font-extrabold text-amber-950 mb-1">점수 미확정</p>
            <p class="text-[11px] text-amber-950/95 leading-relaxed">${escapeHtml(
              fb.groundingReason ||
                '저장된 학습 자료에서 채점에 필요한 유효 인용을 확인하지 못했습니다.',
            )}</p>
            <p class="text-[10px] font-bold text-amber-800/90 mt-2">${escapeHtml(subTip)}</p>
          </div>`;
        buttonsHtml = [
          actBtn(
            'bg-amber-700 hover:bg-amber-800 text-white',
            'navigateGroundingRelatedAdd()',
            '<i class="ri-add-circle-line"></i> 관련 학습 자료 추가',
          ),
          actBtn(
            'bg-white border border-amber-300 text-amber-900 hover:bg-amber-50',
            'retryGroundedRegradeSameAnswer()',
            '<i class="ri-refresh-line"></i> 자료 다시 모아 재채점',
          ),
          actBtn(
            'bg-teal-600 hover:bg-teal-700 text-white',
            'groundedExplainOnlyFromActions()',
            '<i class="ri-chat-check-line"></i> 점수 없이 해설만',
          ),
        ].join('');
      } else if (mode === 'partial') {
        bannerInner = `
          <div class="border-l-4 border-amber-400 pl-3">
            <p class="text-sm font-extrabold text-amber-950 mb-1">부분 근거 채점</p>
            <p class="text-[11px] text-amber-950/95 leading-relaxed">
              확인된 학습 자료 근거가 1건에 머물러 참고 채점에 가깝습니다. 카드·목차 등을 더 쌓으면 안정적인 인용 검증 후 재채점이 가능합니다.
            </p>
          </div>`;
        buttonsHtml = [
          actBtn(
            'bg-slate-800 hover:bg-slate-900 text-white',
            'retryGroundedRegradeSameAnswer()',
            '<i class="ri-refresh-line"></i> 근거 보강 후 재채점',
          ),
          actBtn(
            'bg-white border border-slate-200 text-slate-800 hover:bg-slate-50',
            'openGroundingMaterialsDetailsUsed()',
            '<i class="ri-file-list-line"></i> 사용된 자료 펼치기',
          ),
          actBtn(
            'bg-teal-50 border border-teal-300 text-teal-900 hover:bg-teal-100',
            'openGroundingRelatedMaterialsHub()',
            '<i class="ri-links-line"></i> 관련 자료·안내',
          ),
        ].join('');
      } else {
        bannerInner = `
          <div class="border-l-4 border-teal-500 pl-3">
            <p class="text-sm font-extrabold text-teal-950 mb-1">자료 근거가 충분히 확보됨</p>
            <p class="text-[11px] text-teal-950/95 leading-relaxed">
              저장 학습 조각 인용 검증을 통과한 근거로 채점·피드백을 구성했습니다. 아래에서 인용 근거를 다시 확인하거나 해설·복습으로 이어갈 수 있습니다.
            </p>
          </div>`;
        buttonsHtml = [
          actBtn(
            'bg-white border border-teal-200 text-teal-900 hover:bg-teal-50',
            'openGroundingMaterialsDetailsUsed()',
            '<i class="ri-folder-open-line"></i> 사용된 자료 보기',
          ),
          actBtn(
            'bg-teal-600 hover:bg-teal-700 text-white',
            'focusGroundedExplainButton()',
            '<i class="ri-shield-check-line"></i> 자료 기반 해설',
          ),
          actBtn(
            'bg-emerald-600 hover:bg-emerald-700 text-white',
            'saveLastExamWeaknessFlashcards()',
            '<i class="ri-stack-line"></i> 복습 카드 만들기',
          ),
        ].join('');
      }

      bannerEl.classList.remove('hidden');
      bannerEl.innerHTML = bannerInner;
      btnWrap.classList.remove('hidden');
      btnWrap.innerHTML = buttonsHtml;
    }

    function coerceExamScore(s) {
      if (s === null || s === undefined || s === '') return NaN;
      const n = Number(s);
      return Number.isFinite(n) ? n : NaN;
    }

    function normalizeExamFeedback(fbRaw, dataScore) {
      const fb =
        fbRaw && typeof fbRaw === 'object' && !Array.isArray(fbRaw) ? { ...fbRaw } : {};
      const finite = coerceExamScore(dataScore);
      if (typeof fb.groundingReasonType !== 'string') {
        if (Number.isFinite(finite)) fb.groundingReasonType = 'legacy_ungrounded';
        else if (fb.insufficientGrounding === true) fb.groundingReasonType = 'no_materials_provided';
        else fb.groundingReasonType = 'quote_validation_failed';
      }
      return fb;
    }

    /** 결과 카드 CTA 순서는 groundingReasonType 기준 (explain API와 같은 enum 이름) */
    const EXAM_GROUNDING_CTA_ORDER = {
      no_materials_provided: ['add-materials', 'materials-hub', 'explain-only'],
      no_relevant_materials_selected: ['materials-hub', 'regrade', 'explain-only'],
      model_returned_no_citations: ['regrade', 'explain-only', 'materials-hub'],
      quote_validation_failed: ['used-materials', 'regrade', 'explain-only'],
      only_one_valid_citation: ['regrade', 'used-materials', 'materials-hub'],
      limited_material_coverage: ['regrade', 'used-materials', 'materials-hub'],
      sufficient_valid_citations: ['used-materials', 'explain-only', 'add-materials'],
      legacy_ungrounded: ['materials-hub', 'explain-only', 'regrade'],
    };

    const EXAM_GROUNDING_CTA_LABELS = {
      'add-materials': '관련 학습 카드 만들기',
      'materials-hub': '카드 목록으로',
      'regrade': '같은 설정으로 다시 채점',
      'used-materials': '사용된 근거 인용 보기',
      'explain-only': '자료 기반 해설',
    };

    let __examResultContextRecord = null;

    function getExamGroundingBannerContent(fb, dataScore) {
      const type = fb && fb.groundingReasonType;
      if (!type || type === 'legacy_ungrounded') return null;
      const finiteSc = coerceExamScore(dataScore);
      const insufficient =
        fb.insufficientGrounding === true || fb.score === null || !Number.isFinite(finiteSc);
      if (insufficient && type !== 'legacy_ungrounded') {
        const map = {
          no_materials_provided: { title: '점수 미확정', subtitle: '제출된 학습 자료가 없거나 비었습니다. 같은 과목의 플래시카드를 쌓은 뒤 다시 채점해 보세요.' },
          no_relevant_materials_selected: { title: '점수 미확정', subtitle: '보낸 자료 중 본문이 있는 카드를 찾지 못했습니다. 카드 앞면·뒷면 내용을 확인해 주세요.' },
          model_returned_no_citations: { title: '점수 미확정', subtitle: '모델이 자료 인용을 내지 않았습니다. 잠시 후 다시 채점하거나 자료를 보강해 보세요.' },
          quote_validation_failed: { title: '점수 미확정', subtitle: '인용문이 자료 본문과 맞지 않아 근거로 쓸 수 없었습니다.' },
        };
        const spec = map[type];
        const fallback = fb.groundingReason && String(fb.groundingReason).trim();
        return { variant: 'warning', title: spec ? spec.title : '점수 미확정', subtitle: spec ? spec.subtitle : (fallback || '저장된 자료만으로 점수를 확정하지 못했습니다.') };
      }
      if (type === 'sufficient_valid_citations') {
        return { variant: 'ok', title: '자료 기반 채점', subtitle: '선택된 학습 자료에서 근거가 충분히 확인되어 점수를 확정했습니다.' };
      }
      if (type === 'only_one_valid_citation' || type === 'limited_material_coverage') {
        return {
          variant: 'partial',
          title: '부분 근거 채점',
          subtitle: type === 'limited_material_coverage'
            ? '보낸 학습 출처가 적어 근거가 제한적입니다. 카드를 더 쌓으면 재채점 품질이 좋아집니다.'
            : '유효한 자료 인용이 한 건뿐이라 보수적으로 채점했습니다.',
        };
      }
      return { variant: 'partial', title: '자료 연계 채점', subtitle: (fb.groundingReason && String(fb.groundingReason).trim()) || '학습 자료와 연계해 채점했습니다.' };
    }

    function applyExamGroundingBanner(fb, dataScore) {
      const el = document.getElementById('res-grounding-banner');
      if (!el) return;
      const row = getExamGroundingBannerContent(fb, dataScore);
      if (!row && !(fb && fb.groundingReasonType === 'legacy_ungrounded')) {
        el.classList.add('hidden');
        el.textContent = '';
        return;
      }
      if (!row && fb && fb.groundingReasonType === 'legacy_ungrounded') {
        el.classList.remove('hidden');
        el.className = 'max-w-xl mx-auto mb-4 rounded-xl border border-slate-200 bg-white px-4 py-3 text-left leading-relaxed text-[12px] md:text-[13px] text-slate-700';
        el.innerHTML = '<div class="font-extrabold tracking-tight text-slate-800">모범답안 중심 채점</div><p class="mt-1 opacity-90">학습 카드 근거는 사용하지 않았습니다. 카드와 함께 보내면 자료 기반 채점·해설을 쓸 수 있습니다.</p>';
        return;
      }
      el.classList.remove('hidden');
      const styles =
        row.variant === 'warning'
          ? 'border-amber-200 bg-amber-50/90 text-amber-950'
          : row.variant === 'partial'
            ? 'border-amber-300 bg-white text-slate-800'
            : 'border-emerald-200 bg-emerald-50/50 text-emerald-950';
      el.className =
        `max-w-xl mx-auto mb-4 rounded-xl border px-4 py-3 text-left leading-relaxed text-[12px] md:text-[13px] ${styles}`.trim();
      el.innerHTML = `<div class="font-extrabold tracking-tight">${row.title}</div><p class="mt-1 opacity-95">${row.subtitle}</p>`;
    }

    function updateExamGroundingDebugStrip(fb) {
      const el = document.getElementById('res-grounding-debug');
      if (!el) return;
      if (typeof localStorage !== 'undefined' && localStorage.getItem('debug_grounding') === '1') {
        const cite = fb && Array.isArray(fb.citations) ? fb.citations.length : 0;
        const mat = fb && fb.groundingMetrics && typeof fb.groundingMetrics.materialsSent === 'number' ? fb.groundingMetrics.materialsSent : '?';
        el.classList.remove('hidden');
        el.textContent =
          `[grounding] type=${fb && fb.groundingReasonType}` +
          ` strength=${fb && fb.groundingStrength}` +
          ` insufficient=${fb && fb.insufficientGrounding}` +
          ` citations=${cite}` +
          ` materials±${mat}`;
      } else {
        el.classList.add('hidden');
        el.textContent = '';
      }
    }

    function renderExamGroundingCtas(fb) {
      const wrap = document.getElementById('res-grounding-actions');
      if (!wrap) return;
      const gt = fb && fb.groundingReasonType;
      if (!gt || !EXAM_GROUNDING_CTA_ORDER[gt]) {
        wrap.classList.add('hidden');
        wrap.innerHTML = '';
        return;
      }
      const order = EXAM_GROUNDING_CTA_ORDER[gt];
      const citeLen = fb && Array.isArray(fb.citations) ? fb.citations.length : 0;
      const parts = [];
      order.forEach((key, idx) => {
        if (key === 'used-materials' && citeLen === 0 && gt !== 'quote_validation_failed') return;
        const label = EXAM_GROUNDING_CTA_LABELS[key] || key;
        const primary = idx === 0 ? ' bg-emerald-600 hover:bg-emerald-700 text-white border-emerald-600' : ' bg-white hover:bg-slate-50 text-slate-700 border-slate-200';
        parts.push(
          `<button type="button" onclick="examGroundingCta('${key}')" class="px-3 py-2 rounded-lg text-[11px] md:text-xs font-bold border shadow-sm transition-all active:scale-95${primary}">${escapeHtml(label)}</button>`,
        );
      });
      if (parts.length === 0) {
        wrap.classList.add('hidden');
        wrap.innerHTML = '';
        return;
      }
      wrap.classList.remove('hidden');
      wrap.innerHTML = parts.join('');
    }

    function renderExamGroundingUsedBlock(fb) {
      const wrap = document.getElementById('res-grounding-used-wrap');
      const body = document.getElementById('res-grounding-used-body');
      if (!wrap || !body) return;
      const cites = fb && Array.isArray(fb.citations) ? fb.citations : [];
      if (cites.length === 0) {
        wrap.classList.add('hidden');
        body.textContent = '';
        return;
      }
      wrap.classList.remove('hidden');
      body.innerHTML = cites
        .map(
          (c, i) =>
            `<div class="p-2 rounded-lg bg-white border border-slate-100 text-left"><span class="text-[10px] font-bold text-slate-400">#${i + 1} ${escapeHtml(c.label || c.materialId || '')}</span><blockquote class="mt-1 pl-2 border-l-2 border-emerald-300 whitespace-pre-wrap">${escapeHtml(c.quote || '')}</blockquote></div>`,
        )
        .join('');
    }

    function scrollToExamUsedMaterials() {
      const wrap = document.getElementById('res-grounding-used-wrap');
      const det = document.getElementById('res-grounding-used-details');
      if (det) det.open = true;
      if (wrap) wrap.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    async function examGroundingCta(key) {
      const rec = __examResultContextRecord;
      if (!rec) return;
      if (key === 'materials-hub') {
        navigate('flashcard');
        return;
      }
      if (key === 'add-materials') {
        navigate('flashcard');
        document.getElementById('fc-manager-view')?.classList.add('hidden');
        document.getElementById('csv-upload-form')?.classList.add('hidden');
        document.getElementById('manual-card-form')?.classList.remove('hidden');
        return;
      }
      if (key === 'regrade') {
        retryExam(rec.id);
        return;
      }
      if (key === 'used-materials') {
        const cites = __examResultContextRecord && __examResultContextRecord.feedback && __examResultContextRecord.feedback.citations;
        if (Array.isArray(cites) && cites.length > 0) scrollToExamUsedMaterials();
        else document.getElementById('res-rubric')?.closest('.neo-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        return;
      }
      if (key === 'explain-only') {
        const materials = collectExamMaterialsFromDb(rec.subject);
        if (materials.length === 0) {
          showMsg('과목에 저장된 카드가 없어 자료 기반 해설을 요청할 수 없습니다.');
          return;
        }
        showLoading('자료 기반 해설 작성 중…');
        try {
          const rubricExcerpt = String(rec.rubric || '').slice(0, 16000);
          const ex = await examGroundedExplainViaServer({
            subject: rec.subject,
            question: rec.question,
            userAnswer: rec.fullAnswer || '',
            rubricExcerpt,
            materials,
          });
          customConfirm(
            `<div class="text-left text-sm space-y-2"><div class="font-bold text-emerald-700">${ex.groundingReasonType || ''} · ${escapeHtml(ex.groundingStrength || '')}</div><div>${escapeHtml(ex.verdict || ex.insufficientReason || '')}</div><div class="text-slate-600 whitespace-pre-wrap">${escapeHtml(ex.explanation || '')}</div></div>`,
            () => {},
          );
        } catch (e) {
          showMsg(e.message);
        } finally {
          hideLoading();
        }
      }
    }

    /* ── S·A·B·C·D 등급 배지 ── */
    // 점수 구간과 표시 문구는 api/grade-answer.js의 [verdict 등급 기준]과 같다.
    // card = 히어로 카드 틴트 배경, box = 68×68 배지 박스 배경, point = 타이틀·점수·테두리,
    // shield = 방패 앰블럼 선 색(디자인 지시서의 등급별 스펙).
    const EXAM_GRADE_SPECS = {
      S: {
        min: 72,
        card: '#FDFBF5',
        box: '#F7F1E3',
        deep: '#EFE2C3',
        point: '#B78A28',
        shield: '#B78A28',
        title: '수석각',
        subtitle: '명함 파셔도 됩니다',
      },
      A: {
        min: 62,
        card: '#FAF7FE',
        box: '#F3ECF9',
        deep: '#E3D3F5',
        point: '#7C3AED',
        shield: '#9266CC',
        title: '합격각',
        subtitle: '면접 정장 다려두세요',
      },
      B: {
        min: 52,
        card: '#F5F9FF',
        box: '#ECF3FC',
        deep: '#D6E6F9',
        point: '#2563EB',
        shield: '#458CE2',
        title: '턱걸이각',
        subtitle: '합격자 발표 날까지 기도메타',
      },
      C: {
        min: 45,
        card: '#F8FAFC',
        box: '#F1F3F5',
        deep: '#E1E5E9',
        point: '#64748B',
        shield: '#7E8E9F',
        title: '장수각',
        subtitle: '독서실 사장님이 좋아합니다',
      },
      D: {
        min: 0,
        card: '#FEF7F7',
        box: '#FBEEEE',
        deep: '#F3D9D9',
        point: '#DC2626',
        shield: '#C95A58',
        title: '과락각',
        subtitle: '혹시 우리 초면인가요?',
      },
    };

    // 이번 결과의 등급 문자 — 하단 `결과 한눈에 보기` 총점 색을 상단과 맞출 때 쓴다.
    let lastExamGradeLetter = null;

    const EXAM_GRADE_WORDS = {
      '최상위': 'S',
      '합격권': 'A',
      '보통': 'B',
      '보완 필요': 'C',
      '보완필요': 'C',
      '재학습 필요': 'D',
      '재학습필요': 'D',
    };

    function gradeLetterFromScore(score) {
      if (typeof score !== 'number' || !Number.isFinite(score)) return null;
      if (score >= 72) return 'S';
      if (score >= 62) return 'A';
      if (score >= 52) return 'B';
      if (score >= 45) return 'C';
      return 'D';
    }

    /** API verdict("최상위(S) — 사유")에서 등급을 뽑고, 없으면 점수 구간으로 메긴다. */
    function parseExamGradeLetter(score, verdict) {
      const v = String(verdict || '').trim();
      if (v) {
        const bracket = v.match(/[\[\\(]\s*([SABCD])\s*[\]\\)]/);
        if (bracket) return bracket[1];
        const named = v.match(/([SABCD])\s*(?:등급|급)/);
        if (named) return named[1];
        for (const [word, letter] of Object.entries(EXAM_GRADE_WORDS)) {
          if (v.startsWith(word)) return letter;
        }
        const loose = v.match(/^([SABCD])(?:\s|—|-|:|$)/);
        if (loose) return loose[1];
      }
      return gradeLetterFromScore(score);
    }

    /** verdict 앞머리의 등급 표기를 걷어내고 한 줄 판정 사유만 남긴다. */
    function gradeReasonFromVerdict(verdict) {
      let v = String(verdict || '').trim();
      if (!v) return '';
      v = v.replace(
        /^(?:최상위|합격권|보통|보완\s*필요|재학습\s*필요)\s*[\(\[]?\s*[SABCD]?\s*[\)\]]?\s*(?:등급|급)?\s*[—–\-:·,]?\s*/,
        '',
      );
      v = v.replace(/^[\(\[]?\s*[SABCD]\s*[\)\]]?\s*(?:등급|급)?\s*[—–\-:·,]?\s*/, '');
      return v.trim().slice(0, 160);
    }

    /** 그라데이션 채움 + 두꺼운 이중 테두리 + 상단 광택이 있는 방패 앰블럼 */
    function gradeEmblemSvg(letter, spec, sizePx) {
      const uid = `cpla-grade-${letter}`;
      const size = sizePx || 64;
      const stroke = spec.shield || spec.point;
      const shieldPath =
        'M32 5.5 L54 13.5 V31 C54 45.5 44.5 54.5 32 59.5 C19.5 54.5 10 45.5 10 31 V13.5 Z';
      // S등급만 방패 상단에 은은한 별·광채 포인트
      const sparkle =
        letter === 'S'
          ? `<path d="M45.4 12.6 L46.3 15 L48.7 15.9 L46.3 16.8 L45.4 19.2 L44.5 16.8 L42.1 15.9 L44.5 15 Z" fill="${spec.point}" opacity="0.85"/>
        <path d="M18.6 14.2 L19.2 15.7 L20.7 16.3 L19.2 16.9 L18.6 18.4 L18 16.9 L16.5 16.3 L18 15.7 Z" fill="${spec.point}" opacity="0.55"/>
        <circle cx="23.4" cy="13.4" r="0.85" fill="${spec.point}" opacity="0.4"/>`
          : '';
      return `<svg viewBox="0 0 64 64" width="${size}" height="${size}" aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id="${uid}-fill" x1="0.2" y1="0" x2="0.8" y2="1">
            <stop offset="0%" stop-color="#FFFFFF"/>
            <stop offset="38%" stop-color="${spec.box}"/>
            <stop offset="100%" stop-color="${spec.deep}"/>
          </linearGradient>
          <radialGradient id="${uid}-sheen" cx="0.5" cy="0.22" r="0.68">
            <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.9"/>
            <stop offset="55%" stop-color="#FFFFFF" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
          </radialGradient>
          <clipPath id="${uid}-clip"><path d="${shieldPath}"/></clipPath>
        </defs>
        <path d="${shieldPath}" fill="url(#${uid}-fill)" stroke="${stroke}" stroke-width="2.8" stroke-linejoin="round" style="filter:drop-shadow(0 1px 1.4px rgba(15,23,42,0.12))"/>
        <g clip-path="url(#${uid}-clip)">
          <rect x="6" y="3" width="52" height="40" fill="url(#${uid}-sheen)"/>
        </g>
        <path d="M32 11.6 L48.8 17.9 V30.6 C48.8 41.9 41.5 49.2 32 53 C22.5 49.2 15.2 41.9 15.2 30.6 V17.9 Z" fill="none" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round" opacity="0.6"/>
        <text x="32" y="38.6" text-anchor="middle" font-family="'Pretendard','Inter',system-ui,-apple-system,sans-serif" font-size="21" font-weight="900" letter-spacing="0.5" fill="${stroke}">${letter}</text>
        <path d="M27.5 45.8 H36.5" stroke="${stroke}" stroke-width="1.6" stroke-linecap="round" opacity="0.35"/>
        ${sparkle}
      </svg>`;
    }

    function renderExamGradeBadge(data, fb) {
      const wrap = document.getElementById('res-grade-badge');
      if (!wrap) return;
      const heroCard = document.getElementById('res-hero-card');
      const feedbackWrap = document.getElementById('res-hero-feedback-wrap');
      const scoreEl = document.getElementById('res-score');
      const scoreNum = coerceExamScore(data?.score);
      const resetHero = () => {
        wrap.classList.add('hidden');
        wrap.classList.remove('flex');
        wrap.innerHTML = '';
        lastExamGradeLetter = null;
        if (heroCard) {
          heroCard.style.backgroundColor = '';
          heroCard.style.borderColor = '';
        }
        if (feedbackWrap) feedbackWrap.style.borderColor = '#e2e8f0';
        if (scoreEl) scoreEl.style.color = '';
      };
      if (fb?.insufficientGrounding === true || !Number.isFinite(scoreNum)) {
        resetHero();
        return;
      }
      const verdict = String(fb?.verdict || data?.feedback?.verdict || '');
      const letter = parseExamGradeLetter(scoreNum, verdict);
      const spec = EXAM_GRADE_SPECS[letter] || EXAM_GRADE_SPECS.D;
      lastExamGradeLetter = letter;
      // 히어로 카드 좌측 — 68×68 파스텔 배지 박스 + 등급 타이틀 + 재치 서브 문구
      // (verdict 사유는 아래 총평과 겹치므로 넣지 않는다)
      wrap.innerHTML = `<div class="w-[68px] h-[68px] rounded-2xl flex items-center justify-center shrink-0" style="background-color:${spec.box}">
          ${gradeEmblemSvg(letter, spec, 48)}
        </div>
        <div class="text-left min-w-0">
          <p class="text-[24px] sm:text-[26px] font-extrabold leading-none tracking-tight" style="color:${spec.point}">${spec.title}</p>
          <p class="text-[14px] sm:text-[15px] font-medium text-slate-700 mt-1.5 leading-snug">${escapeHtml(spec.subtitle)}</p>
        </div>`;
      wrap.classList.remove('hidden');
      wrap.classList.add('flex');
      // 카드 틴트·1px 등급 테두리·구분선 톤을 등급에 맞춘다.
      if (heroCard) {
        heroCard.style.backgroundColor = spec.card;
        heroCard.style.borderColor = spec.point;
      }
      if (feedbackWrap) feedbackWrap.style.borderColor = `${spec.point}33`;
      if (scoreEl) scoreEl.style.color = spec.point;
    }

    function renderExamResult(data) {
      __examResultContextRecord = data;
      lastExamResultRecord = data;
      renderExamResultSaveStatus();

      const explainOut = document.getElementById('res-ai-explain-out');
      if (explainOut) {
        explainOut.classList.add('hidden');
        explainOut.innerHTML = '';
      }

      lastExamGroundingPack = gatherExamGroundingMaterials(data.subject, data.question, {
        userAnswer: data.fullAnswer || '',
        maxItems: 14,
        maxTextPerItem: 1400,
        maxTotalChars: 36000,
        debugGroundingLog: !!(typeof window !== 'undefined' && window.localStorage && window.localStorage.getItem('debug_grounding') === '1'),
      });
      updateExamGroundingPanelFromPack();
      const groundedPanel = document.getElementById('res-grounded-explain-panel');
      if (groundedPanel) {
        groundedPanel.classList.add('hidden');
        groundedPanel.innerHTML = '';
      }

      const fb = normalizeExamFeedback(data.feedback, data.score);
      data.feedback = fb;
      fb.groundingMetrics = { materialsSent: collectExamMaterialsFromDb(data.subject).length };

      if (typeof localStorage !== 'undefined' && localStorage.getItem('debug_grounding') === '1')
        console.log('[exam grounding]', fb.groundingReasonType, fb.groundingStrength, 'score=', data.score);

      let trendHtml = '';
      if (data.question && typeof data.score === 'number') {
         const attempts = examHistory().filter(h => h.question === data.question).sort((a,b) => a.id - b.id);
         const currIdx = attempts.findIndex(h => h.id === data.id);
         if (currIdx > 0) {
            const prevScore = attempts[currIdx - 1].score;
            const currNum = coerceExamScore(data.score);
            const prevNum = coerceExamScore(prevScore);
            if (Number.isFinite(currNum) && Number.isFinite(prevNum)) {
              const diff = currNum - prevNum;
              if (diff > 0) trendHtml = `<span class="inline-flex items-center px-2.5 py-1 rounded-full text-[10px] md:text-[11px] font-extrabold tracking-wide bg-emerald-50 text-emerald-600 border border-emerald-100">▲ 이전 대비 ${diff}점</span>`;
              else if (diff < 0) trendHtml = `<span class="inline-flex items-center px-2.5 py-1 rounded-full text-[10px] md:text-[11px] font-extrabold tracking-wide bg-rose-50 text-rose-600 border border-rose-100">▼ 이전 대비 ${Math.abs(diff)}점</span>`;
              else trendHtml = `<span class="inline-flex items-center px-2.5 py-1 rounded-full text-[10px] md:text-[11px] font-extrabold tracking-wide bg-slate-50 text-slate-500 border border-slate-200">이전과 동일</span>`;
            }
         }
      }

      const scoreEl = document.getElementById('res-score');
      const scoreNum = coerceExamScore(data.score);
      if (fb.insufficientGrounding === true || !Number.isFinite(scoreNum)) {
        scoreEl.className =
          'text-3xl md:text-4xl font-black text-amber-600 flex flex-col sm:flex-row items-start sm:items-baseline gap-1 leading-none';
        scoreEl.style.color = '';
        scoreEl.innerHTML = '<span>미확정</span><span class="text-xs md:text-sm font-bold text-slate-500">근거 확인 필요</span>';
      } else {
        scoreEl.className = 'text-[48px] sm:text-[52px] font-black leading-none tabular-nums flex items-baseline';
        scoreEl.innerHTML = `${Math.round(scoreNum)}<span class="text-base sm:text-lg text-slate-400 ml-1.5 font-bold">/ 100</span>`;
      }

      applyExamGroundingBanner(fb, data.score);
      updateExamGroundingDebugStrip(fb);
      renderExamGroundingUsedBlock(fb);
      renderExamGroundingCtas(fb);
      renderExamGradeBadge(data, fb);

      const lawDimLabelEl = document.getElementById('label-law');
      if (lawDimLabelEl) {
        lawDimLabelEl.textContent = isNonLawSubject(data.subject) ? '이론·제도 근거' : '법적 근거';
      }

      const trendSlot = document.getElementById('res-score-trend-slot');
      if (trendSlot) trendSlot.innerHTML = trendHtml;

      const feedbackWrap = document.getElementById('res-hero-feedback-wrap');
      const feedbackText = fb.insufficientGrounding === true
        ? (fb.groundingReason || '저장된 학습 자료에서 채점에 필요한 유효 인용을 확보하지 못했습니다.')
        : (fb.feedback || fb.groundingReason || '');
      document.getElementById('res-feedback').textContent = feedbackText;
      if (feedbackWrap) feedbackWrap.classList.toggle('hidden', !String(feedbackText).trim());
      renderExamGradeGroundingRow(data);
      renderExamGroundingFollowUpActions(data);

      const det = fb.details || {};
      const setBar = (id, val, max) => { const safeVal = Math.min(Math.max(val || 0, 0), max); document.getElementById(`score-${id}`).textContent = safeVal; document.getElementById(`bar-${id}`).style.width = `${(safeVal / max) * 100}%`; };
      setBar('issue', det.issue, 25); setBar('law', det.law, 30); setBar('logic', det.logic, 25); setBar('conc', det.conclusion, 10); setBar('form', det.format, 10);

      document.getElementById('res-good').textContent = fb.good || ''; document.getElementById('res-miss').textContent = fb.missing || ''; document.getElementById('res-next').innerHTML = (fb.next3 || []).map(t => `<li>${t}</li>`).join('');
      renderExamOutcomeSummary(data);
      
      const myAnswerEl = document.getElementById('res-my-answer');
      if (myAnswerEl) myAnswerEl.textContent = data.fullAnswer || '저장된 답안이 없습니다.';
      
      const rubricEl = document.getElementById('res-rubric');
      if (rubricEl) {
         let rawRubric = data.rubric || '저장된 모범답안이 없습니다.';
         rawRubric = rawRubric.replace(/\[기본 모범답안 및 배점\]/g, '').replace(/\[강사 채점평 및 주의사항.*?\]/g, '\n[강사 채점평/주의사항]');
         rubricEl.textContent = rawRubric.trim();
      }

      navigate('result');
    }

    /**
     * 현재 범위의 데이터만 기존 형식(v1)으로 내려받는다(파일명에 계정 식별자를 넣지 않는다). 다운로드를 시작했는지만 반환한다.
     * 2F-1부터 설정 화면의 [백업 다운로드]는 exportFullBackup(v2 전체 백업)을 쓴다. 이 함수는 confirmBackupSaved의 기본값으로만 남아 있다.
     */
    function exportDB() {
      const all = examHistory();
      // 2E: 메모리 db에는 이 기기에 있는 분리 학습자료가 합쳐져 있어 파일에 들어간다. 빠지는 것과 복구 때의 동작을 알린다(전체 백업은 2F).
      const libN = LIBRARY ? LIBRARY.activeCount() : 0;
      const libNote = libN ? ` 새 저장 구조의 학습자료는 이 기기에 있는 ${libN}개 회차만 들어 있습니다(삭제 표시한 회차와 이 기기에서 아직 받지 않은 자료는 빠집니다). 이 파일로 복구해도 새 저장 구조의 학습자료는 바뀌지 않습니다.` : '';
      if (all === db.history) {
        const ok = downloadBackupFile(db, 'nomusa_backup');
        if (ok && libNote) setTimeout(() => showMsg('이 백업은 부분 백업입니다.' + libNote), 400);
        return ok;
      }
      // 2D: 이 기기에 있는 새 구조 기록도 같은 파일의 history에 넣는다(기존 형식 그대로라 기존 가져오기로 읽힌다).
      // 다른 기기 기록 중 상세를 받지 않은 것은 클라우드에만 있어 넣지 못한다(백업 형식 재설계는 2F).
      const full = all.filter(h => !h.summaryOnly);
      const started = downloadBackupFile({ ...db, history: full }, 'nomusa_backup');
      const missing = all.length - full.length;
      // 완전한 백업으로 오인하지 않게, 새 구조 기록이 있으면 항상 범위를 알린다.
      if (started) setTimeout(() => showMsg('이 백업은 이 기기에 있는 응시 기록만 담은 부분 백업입니다(' + full.length + '건).' +
        (missing ? ` 다른 기기에서 저장해 이 기기에서 열어 보지 않은 기록 ${missing}건은 들어 있지 않습니다(클라우드에 그대로 있습니다).` : '') +
        ' 클라우드 기록까지 담는 전체 백업은 아직 없습니다.' + libNote), 400);
      return started;
    }

    /** data를 JSON 파일로 내려받게 한다. prefix로 어느 데이터인지 구분한다(계정 식별자·이메일은 넣지 않는다). rawText가 문자열이면 data 대신 그 원문을 그대로 쓴다(이전 데이터 내보내기). */
    function downloadBackupFile(data, prefix, rawText) {
      if (!appScopeReady) { showMsg('데이터를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.'); return false; }
      try {
        const url = URL.createObjectURL(new Blob([typeof rawText === 'string' ? rawText : JSON.stringify(data, null, 2)], { type: 'application/json' }));
        const a = document.createElement('a'); a.href = url; a.download = `${prefix}_${getToday()}.json`;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showMsg('백업 파일 다운로드를 시작했습니다. 저장된 파일을 확인해 주세요.');
        return true;
      } catch (e) { showMsg('백업 파일을 만들지 못했습니다: ' + String((e && e.message) || e)); return false; }
    }

    /* ===== 2F-1 전체 백업(v2 봉투 형식, js/storage-split.js buildBackup) =====
       본문(getAppDB) + 응시 기록·학습자료 회차(삭제 표시·미동기화 포함) + 충돌로 보존 중인 이 기기 판 + 복구 충돌 사본.
       다른 기기의 서버 기록은 색인과 판이 같은 문서만 넣는다. 누락·네트워크 실패·도중 변경이 있으면 전체 백업으로 표시하지 않는다.
       PDF 원본은 넣지 않는다(파일 해시만). 설정 화면의 [백업 다운로드]가 exportFullBackup을 부른다. */
    const BACKUP_COPY_PREFIX = 'bkcopy:';
    const BACKUP_REASON_LABELS = {
      offline: '오프라인이라 클라우드 기록을 받지 못함', main_unchecked: '클라우드 본문을 아직 확인하지 못함', cloud_unchecked: '클라우드 목록을 서버에서 확인하지 못함',
      changed: '백업하는 동안 데이터가 바뀜', device_unreadable: '이 기기 저장소를 읽지 못함', copies_unreadable: '복구 충돌 사본을 읽지 못함',
      fetch_failed: '내려받지 못함', no_detail: '목록에는 있지만 상세 문서가 없음', mismatch: '목록과 상세 문서의 판이 다름',
    };
    let backupBusy = false;

    /** 이 계정 기기 저장소의 복구 충돌 사본(이전 복구에서 덮어쓰지 않고 보관한 파일 내용). */
    async function listBackupCopies(uid) {
      const out = { attempts: [], rounds: [], materials: [], keys: new Set(), failed: false };
      const S = window.CPLAStudyStore;
      if (!uid || !S || typeof S.listSessions !== 'function') return out;
      try {
        (await S.listSessions(uid) || []).forEach((r) => {
          if (!r || r.kind !== 'backup-copy' || typeof r.materialId !== 'string' || r.materialId.indexOf(BACKUP_COPY_PREFIX) !== 0) return;
          out.keys.add(r.materialId);
          const list = r.type === 'attempt' ? out.attempts : r.type === 'round' ? out.rounds : r.type === 'material' ? out.materials : null;
          if (list && SPLIT.readBackupItem(r.type, r.item)) list.push(r.item); // 형식이 틀린 줄은 백업 파일에 넣지 않는다(지우지도 않는다)
        });
      } catch (e) { out.failed = true; }
      return out;
    }

    /** 복구 충돌 사본을 이 계정 기기 저장소에 둔다. 같은 키(종류·ID·내용 해시)가 이미 있으면 다시 쓰지 않는다. 자동 업로드 경로가 없다. */
    async function saveBackupCopies(uid, copies) {
      const res = { saved: 0, existed: 0, failed: 0 };
      if (!copies.length) return res;
      const S = window.CPLAStudyStore;
      const have = await listBackupCopies(uid);
      if (!S || have.failed) { res.failed = copies.length; return res; }
      for (const c of copies) {
        if (have.keys.has(c.key)) { res.existed++; continue; }
        try { await S.saveSession(uid, { materialId: c.key, v: 1, kind: 'backup-copy', type: c.type, id: c.id, reason: c.reason, hash: c.hash, item: c.item, savedAt: Date.now() }); res.saved++; } catch (e) { res.failed++; }
      }
      return res;
    }

    /** 전체 백업 파일 객체를 만든다(내려받지 않는다). 만드는 사이 계정이 바뀌면 null. */
    async function buildFullBackup() {
      const gen = authGuard.generation, rev0 = dbRev, uid = appScopeUid || null;
      const stamp = () => (ATTEMPTS ? ATTEMPTS.backupStamp() : '') + '|' + (LIBRARY ? LIBRARY.backupStamp() : '');
      const s0 = stamp();
      const reasons = [];
      if (uid && window.isFirstSyncDone !== true) reasons.push('main_unchecked');
      if (uid && typeof navigator !== 'undefined' && navigator.onLine === false) reasons.push('offline');
      const [a, l, copies] = await Promise.all([
        ATTEMPTS ? ATTEMPTS.collectBackup() : null,
        LIBRARY ? LIBRARY.collectBackup() : null,
        listBackupCopies(uid),
      ]);
      if (gen !== authGuard.generation || (ATTEMPTS && !a) || (LIBRARY && !l)) return null;
      if (dbRev !== rev0 || stamp() !== s0) reasons.push('changed');
      if (copies.failed) reasons.push('copies_unreadable');
      const conflict = uid && window.CPLASync && typeof window.CPLASync.getConflict === 'function' ? window.CPLASync.getConflict() : null;
      return SPLIT.buildBackup({
        exportedAt: new Date().toISOString(),
        owner: { scope: uid ? 'account' : 'local', uid },
        main: getAppDB(),
        mainCloud: conflict && conflict.cloudDb ? conflict.cloudDb : null,
        attempts: a ? a.attempts : [], rounds: l ? l.rounds : [], materials: l ? l.materials : [],
        conflicts: { attempts: (a ? a.conflicts : []).concat(copies.attempts), rounds: (l ? l.conflicts : []).concat(copies.rounds), materials: copies.materials },
        missing: { attempts: a ? a.missing : [], rounds: l ? l.missing : [] },
        reasons: reasons.concat(a ? a.reasons : [], l ? l.reasons : []),
      });
    }

    function backupResultText(file) {
      const c = file.counts;
      const head = file.complete
        ? `전체 백업 파일을 만들었습니다.`
        : `이 파일은 전체 백업이 아닙니다(부분 백업). 빠진 항목 ${c.missing}개`;
      const why = file.complete ? '' : ' · 사유: ' + [...new Set(file.incomplete.reasons.concat(file.incomplete.attempts.map((m) => m.reason), file.incomplete.rounds.map((m) => m.reason)))].map((r) => BACKUP_REASON_LABELS[r] || r).join(', ') + '. 온라인 상태에서 다시 백업하면 전체 백업을 만들 수 있습니다.';
      return head + why +
        `\n담긴 것: 기존 응시 기록 ${c.history}건, 새 저장 구조 응시 기록 ${c.attempts}건, 학습자료 회차 ${c.rounds}개(삭제 표시 ${c.deletedRounds}개 포함), 충돌·보관 사본 ${c.conflicts}개.` +
        '\n원본 PDF는 백업에 들어 있지 않습니다(파일 해시만 기록). 복구한 기기에서는 같은 PDF를 다시 첨부해야 원본을 볼 수 있습니다.' +
        '\n백업 파일에는 답안과 채점 결과가 들어 있습니다. 다른 사람과 공유하지 마세요.';
    }

    /** 설정 화면의 백업 다운로드. 만든 파일을 다시 읽어 형식을 검사한 뒤에만 내려받는다. 다운로드를 시작했는지만 반환한다. */
    async function exportFullBackup() {
      if (!appScopeReady) { showMsg('데이터를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.'); return false; }
      if (backupBusy) { showMsg('백업 파일을 만드는 중입니다. 잠시 기다려 주세요.'); return false; }
      backupBusy = true;
      try {
        showMsg('백업 파일을 만드는 중입니다. 다른 기기의 기록을 받는 동안 잠시 기다려 주세요.');
        const file = await buildFullBackup();
        if (!file) { showMsg('백업하는 사이 계정이 바뀌어 중단했습니다. 다시 시도해 주세요.'); return false; }
        if (!SPLIT.parseBackup(JSON.stringify(file)).ok) { showMsg('백업 파일을 만들었지만 형식 검사를 통과하지 못해 내려받지 않았습니다. 데이터는 그대로입니다.'); return false; }
        const ok = downloadBackupFile(file, file.complete ? 'cpla_backup' : 'cpla_backup_partial');
        if (ok) setTimeout(() => customConfirm(escapeHtml(backupResultText(file)), () => {}, { okLabel: '확인', cancelLabel: '닫기' }), 400);
        return ok;
      } catch (e) {
        showMsg('백업 파일을 만들지 못했습니다: ' + String((e && e.message) || e) + ' 데이터는 그대로입니다.');
        return false;
      } finally { backupBusy = false; }
    }

    /**
     * 교체·삭제 전에 백업 파일을 먼저 받게 하는 공용 흐름(8.4 충돌 해결, 8.5 이전 데이터 가져오기·정리가 쓴다).
     * downloadFn: 다운로드를 시작하고 시작했으면 true를 돌려주는 함수(기본: 현재 범위 exportDB). 다운로드 시작은 저장 성공이 아니므로,
     * 사용자가 "저장했습니다"를 누른 뒤에만 onConfirmed를 부른다. 시작에 실패하면 onConfirmed를 부르지 않는다.
     */
    function confirmBackupSaved(downloadFn, onConfirmed, message) {
      const started = (typeof downloadFn === 'function' ? downloadFn : exportDB)();
      if (started === false) { showMsg('백업 파일을 만들지 못해 진행하지 않았습니다. 데이터는 그대로입니다.'); return false; }
      customConfirm((message ? message + '\n\n' : '') + '백업 파일 다운로드를 시작했습니다.\n다운로드 폴더에 파일이 실제로 저장되었는지 확인한 뒤 [저장했습니다]를 눌러 주세요.\n저장을 확인하지 못했다면 [취소]를 누르세요. 데이터는 바뀌지 않습니다.', onConfirmed, { okLabel: '저장했습니다', cancelLabel: '취소' });
      return true;
    }

    /* ===== 동기화 충돌 해결(2C 8.4, 설계 §3.4·D4) =====
       자동 병합은 없다. 사용자가 고른 뒤, 버려지는 쪽을 백업 파일로 내려받고 [저장했습니다]를 누른 경우에만 교체·업로드한다.
       판단(세대·클라우드 값 변경·백업 확인)은 account-guard의 decideConflictResolution, 실행은 firebase.js의 window.CPLASync가 한다. */
    let conflictPrompted = false; // 이번 충돌에서 안내를 이미 띄웠는가. 충돌이 풀리거나 범위가 바뀌면 다시 false
    function closeConflictDialog() { const el = document.getElementById('sync-conflict-dialog'); if (el) el.remove(); }

    function openConflictDialog() {
      const c = window.CPLASync && window.CPLASync.getConflict();
      if (!c || document.getElementById('sync-conflict-dialog')) return;
      const wrap = document.createElement('div');
      wrap.id = 'sync-conflict-dialog';
      wrap.setAttribute('role', 'dialog'); wrap.setAttribute('aria-modal', 'true'); wrap.setAttribute('aria-labelledby', 'sync-conflict-title');
      wrap.className = 'fixed inset-0 z-[9800] flex items-center justify-center bg-black/50 backdrop-blur-sm';
      const box = document.createElement('div');
      box.className = 'bg-white rounded-2xl p-6 max-w-sm w-[90%] shadow-2xl';
      const title = document.createElement('div');
      title.id = 'sync-conflict-title'; title.className = 'font-black text-slate-800 mb-2'; title.textContent = '동기화 확인 필요';
      const body = document.createElement('p');
      body.className = 'text-sm text-slate-600 mb-1 leading-relaxed';
      body.textContent = '이 기기의 미동기화 변경과 다른 기기에서 저장한 변경이 모두 있습니다.';
      const note = document.createElement('p');
      note.className = 'text-xs text-slate-500 mb-4 leading-relaxed';
      note.textContent = c.cloudDb
        ? '어느 쪽을 쓸지 고르세요. 쓰지 않는 쪽은 먼저 백업 파일로 저장합니다. 자동으로 합치지 않습니다.'
        : '클라우드에 데이터가 없습니다. 이 기기 데이터를 올릴 수 있습니다.';
      const mk = (label, cls, fn, disabled) => {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = label; b.disabled = !!disabled;
        b.className = 'w-full py-2.5 mb-2 font-bold rounded-xl active:scale-95 transition-transform disabled:opacity-40 ' + cls;
        b.onclick = fn; return b;
      };
      box.append(title, body, note,
        mk('이 기기 데이터 유지', 'bg-emerald-500 text-white hover:bg-emerald-600', () => resolveSyncConflict('keep_local')),
        mk('클라우드 데이터 사용', 'bg-blue-500 text-white hover:bg-blue-600', () => resolveSyncConflict('use_cloud'), !c.cloudDb),
        mk('나중에', 'bg-slate-100 text-slate-600 hover:bg-slate-200', closeConflictDialog));
      wrap.appendChild(box);
      document.body.appendChild(wrap);
    }

    const CONFLICT_RESULT_MESSAGES = {
      stale: '계정이 바뀌어 중단했습니다. 아무것도 바꾸지 않았습니다.',
      no_conflict: '충돌 상태가 이미 바뀌었습니다. 아무것도 바꾸지 않았습니다.',
      cloud_changed: '그 사이 클라우드 데이터가 다시 바뀌어 중단했습니다. 아무것도 덮어쓰지 않았습니다. 상단의 [동기화 확인 필요]를 눌러 다시 확인해 주세요.',
      local_changed: '백업한 뒤 이 기기 데이터가 바뀌어 중단했습니다. 아무것도 바꾸지 않았습니다. 다시 선택해 주세요.',
      busy: '다른 동기화 작업이 진행 중입니다. 잠시 후 다시 시도해 주세요.',
      too_large: '이 기기 데이터가 클라우드 저장 한도를 넘어 올리지 못했습니다. 아무것도 바꾸지 않았습니다.',
      no_cloud_data: '클라우드에 사용할 데이터가 없습니다. 아무것도 바꾸지 않았습니다.',
      backup_not_confirmed: '백업 저장을 확인하지 않아 진행하지 않았습니다. 아무것도 바꾸지 않았습니다.',
      failed: '처리하지 못했습니다. 아무것도 바꾸지 않았습니다. 잠시 후 다시 시도해 주세요.',
    };
    function reportConflictResult(res, okText) {
      if (res && res.ok) { showMsg(okText); return; }
      showMsg(CONFLICT_RESULT_MESSAGES[res && res.reason] || CONFLICT_RESULT_MESSAGES.failed);
    }

    function resolveSyncConflict(choice) {
      closeConflictDialog();
      const sync = window.CPLASync;
      const c = sync && sync.getConflict();
      if (!c) { showMsg(CONFLICT_RESULT_MESSAGES.no_conflict); return; }
      if (choice === 'keep_local') {
        const run = (backupConfirmed) => {
          showMsg('이 기기 데이터를 올리는 중입니다…');
          sync.resolveKeepLocal(c, { backupConfirmed }).then((res) => reportConflictResult(res, '이 기기 데이터를 클라우드에 저장했습니다.'));
        };
        if (!c.cloudDb) { run(false); return; } // 클라우드에 문서가 없다: 버려지는 클라우드 데이터가 없어 백업이 필요 없다.
        confirmBackupSaved(() => downloadBackupFile(c.cloudDb, 'cpla_cloud_backup'), () => run(true),
          '이 기기 데이터를 올리면 클라우드의 현재 데이터가 바뀝니다.\n먼저 클라우드 데이터를 백업 파일로 저장합니다.');
      } else if (choice === 'use_cloud') {
        let backedUpRev = null;
        confirmBackupSaved(() => { backedUpRev = window.getAppDbRev(); return downloadBackupFile(db, 'cpla_local_backup'); },
          () => reportConflictResult(sync.resolveUseCloud(c, { backupConfirmed: true, localRev: backedUpRev }), '클라우드 데이터로 바꿨습니다.'),
          '클라우드 데이터를 쓰면 이 기기의 미동기화 변경이 사라집니다.\n먼저 이 기기 데이터를 백업 파일로 저장합니다.');
      }
    }
    window.addEventListener('cpla-scope-changed', () => { conflictPrompted = false; closeConflictDialog(); });
    window.addEventListener('cpla-cloud-status', (e) => {
      const state = e && e.detail && e.detail.state;
      if (state === 'conflict') { if (!conflictPrompted) { conflictPrompted = true; openConflictDialog(); } }
      else { conflictPrompted = false; closeConflictDialog(); }
    });

    function importDB() { document.getElementById('import-file-input').click(); }
    
    /** 본문서·localStorage·동기화 해시에 쓰는 값(2E 분리 자료 제외). 분리 자료가 없으면 메모리 db 그대로다. 화면은 메모리 db(합친 뷰)를 읽는다. */
    function getAppDB() { return LIBRARY ? LIBRARY.legacyView(db) : db; }
    /** 2E: 기존 구조 값(legacySrc)을 기억한 뒤, 메모리 db에 이 기기의 분리 자료를 합친다. 기존 자료는 지우지 않는다. */
    function mergeLibrary(legacySrc) {
      if (!LIBRARY) return;
      if (legacySrc) LIBRARY.noteLegacy(legacySrc);
      LIBRARY.mergeInto(db);
    }
    // 얕은 병합: 백업 복구(doImportDB)처럼 최상위 항목을 덮어쓰는 호출 전용이다. 범위 전환과 클라우드 수신에는 쓰지 않는다(replaceAppDB, applyScope).
    // 2E: 가져오는 값에서 이 기기에 분리 저장된 자료는 뺀다. 복구는 분리 자료를 바꾸거나 지우지 않는다.
    function setAppDB(newDB) {
      const src = LIBRARY ? LIBRARY.stripSplit(newDB) : newDB;
      db = { ...db, ...src };
      mergeLibrary(src);
    }
    window.getAppDBLive = () => db; // 학습자료실(study-library.js)이 읽고 고치는 합친 뷰
    window.addEventListener('cpla-library-changed', (e) => {
      const d = e && e.detail;
      if (!LIBRARY || !d || !appScopeReady || !d.uid || d.uid !== LIBRARY.uid()) return;
      mergeLibrary();
      // 응시 화면의 입력을 건드리지 않게, 학습자료실과 대시보드만 다시 그린다(응시 목록은 화면을 열 때 갱신된다).
      const active = (id) => { const p = document.getElementById('page-' + id); return !!(p && p.classList.contains('active')); };
      if (active('library') && window.CPLAStudyLibrary && window.CPLAStudyLibrary.refresh) window.CPLAStudyLibrary.refresh();
      if (active('dashboard')) renderDashboard();
    });
    window.addEventListener('cpla-library-status', (e) => {
      const d = e && e.detail;
      if (!d || !d.message) return;
      const k = d.state + ':' + (d.key || '');
      if (libraryNoticeShown.has(k)) return;
      libraryNoticeShown.add(k);
      showMsg((d.label ? '학습자료 「' + d.label + '」: ' : '학습자료: ') + d.message);
    });
    window.saveAppDB = saveDB;
    // 2C 연결부(js/firebase.js가 사용). 판단 규칙은 js/account-guard.js에 있다.
    window.switchAppScope = switchAppScope;
    window.markAuthUnavailable = openAsLocalTimeout;
    window.getAuthGuard = () => authGuard;
    window.getAppScopeInfo = () => ({ scope: appScope, uid: appScopeUid, generation: scopeGeneration, ready: appScopeReady, phase: appPhase });
    window.getAppDbRev = () => dbRev;
    window.appScopeHasData = appScopeHasData;
    window.replaceAppDB = replaceAppDB;
    window.hashAppDb = hashAppDb;
    window.rerenderAppPage = rerenderAppPage;
    window.confirmBackupSaved = confirmBackupSaved;
    window.appScopeLabel = scopeLabel;

    function doImportDB(event) {
      const file = event.target.files[0]; if (!file) return; const reader = new FileReader();
      reader.onload = (e) => { importBackupText(e.target.result).catch((err) => showMsg('복구하지 못했습니다: ' + String((err && err.message) || err))); };
      reader.readAsText(file); event.target.value = '';
    }

    const IMPORT_REJECT = {
      bad_json: '❌ 파일 파싱 오류: JSON 형식이 아닙니다. 데이터는 바뀌지 않았습니다.',
      not_backup: '❌ 올바른 백업 파일이 아닙니다. 데이터는 바뀌지 않았습니다.',
      pending_result: '❌ 보존된 채점 결과 파일은 백업 복구로 가져올 수 없습니다. 데이터는 바뀌지 않았습니다.',
      newer_version: '❌ 이 앱보다 새 버전에서 만든 백업입니다. 페이지를 새로고침한 뒤 다시 시도해 주세요. 데이터는 바뀌지 않았습니다.',
      bad_format: '❌ 백업 파일의 내용이 형식에 맞지 않거나 손상되었습니다. 아무것도 복구하지 않았습니다.',
    };
    const fileHashOf = (v) => AG.fallbackHash(AG.stableStringify(v));

    /**
     * 백업 복구(2F-1). 순서: 파일 전체 검사 → (다른 계정 파일이면 명시 승인) → 지금 데이터와 비교한 계획 → 확인 → 지금 데이터 백업 → 적용.
     * 검사·비교 단계에서는 아무것도 바꾸지 않는다. 본문은 기존처럼 이 범위의 최상위 항목을 교체한다.
     * 새 저장 구조 항목은 없는 ID만 추가하고, 같은 ID·다른 내용은 덮지 않고 이 기기에 충돌 사본으로 둔다(자동 업로드 없음).
     * 분리 저장 식별자와 겹치는 본문 항목은 본문에 다시 넣지 않는다(prepareImport). 쓰기는 현재 계정 경로·저장소에만 한다.
     */
    async function importBackupText(text) {
      if (!appScopeReady) { showMsg('데이터를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.'); return; }
      const parsed = SPLIT.parseBackup(text);
      if (!parsed.ok) { showMsg(IMPORT_REJECT[parsed.reason] || IMPORT_REJECT.bad_format); return; }
      const b = parsed.backup;
      // 복구는 지금 열려 있는 범위에만 적용된다. 확인창에 대상을 보여 준다(계정 이름은 HTML로 넣으므로 이스케이프한다).
      const targetUid = appScopeUid || null; const targetGeneration = authGuard.generation;
      const stale = () => targetGeneration !== authGuard.generation;
      if (ATTEMPTS) await ATTEMPTS.ready();
      if (LIBRARY) await LIBRARY.ready();
      if (stale()) { showMsg('계정이 바뀌어 복구하지 않았습니다. 다시 시도해 주세요.'); return; }
      // 새 저장 구조를 쓰는 계정은 클라우드 목록을 확인해야 이미 있는 ID를 알 수 있다(모르면 덮지는 않지만 본문에 원문이 다시 쌓일 수 있다).
      const splitRead = !!targetUid && ((ATTEMPTS && ATTEMPTS.readEnabled()) || (LIBRARY && LIBRARY.readEnabled()));
      if (splitRead && !((!ATTEMPTS || ATTEMPTS.cloudChecked()) && (!LIBRARY || LIBRARY.cloudChecked()))) {
        showMsg('새 저장 구조의 클라우드 목록을 아직 확인하지 못해 복구하지 않았습니다. 온라인 상태에서 잠시 후 다시 시도해 주세요. 데이터는 바뀌지 않았습니다.');
        return;
      }
      const ask = (msg, opts) => new Promise((resolve) => {
        let done = false;
        customConfirm(msg, () => { done = true; resolve(true); }, opts);
        const cancel = document.getElementById('confirm-cancel');
        if (cancel) { const prev = cancel.onclick; cancel.onclick = () => { if (prev) prev(); if (!done) resolve(false); }; }
      });
      // 다른 계정(또는 로그인 전)에서 만든 백업: 명시 승인 뒤 현재 계정에만 복구한다(요구 5.5, 결정 D11). 원래 계정 경로에는 접근하지 않는다.
      if (b.version === 2 && (b.owner.uid || null) !== targetUid) {
        const ok = await ask(`이 백업은 <b>${b.owner.uid ? '다른 계정' : '로그인하지 않은 상태'}</b>에서 만든 파일입니다.<br>현재 대상 <b>${escapeHtml(scopeLabel())}</b>에 복구할까요?<br>원래 계정의 데이터는 읽거나 바꾸지 않습니다.`, { okLabel: '현재 대상에 복구', cancelLabel: '취소' });
        if (!ok || stale()) { showMsg('복구하지 않았습니다. 데이터는 바뀌지 않았습니다.'); return; }
      }
      const known = { attemptIds: [], roundKeys: [], materialIds: [], account: !!targetUid };
      if (targetUid && ATTEMPTS) known.attemptIds = ATTEMPTS.entries().map((x) => x.record.id).concat(ATTEMPTS.summaries().map((s) => s.id));
      if (targetUid && LIBRARY) Object.assign(known, LIBRARY.knownSplit());
      const prep = SPLIT.prepareImport(b, known);
      const lookup = { attempts: {}, rounds: {}, materials: {} };
      if (targetUid) {
        const ids = (list) => [...new Set(list.map((x) => String(x)))];
        for (const id of ids(prep.attempts.concat(prep.fromMain.attempts, prep.conflicts.attempts).map((x) => x.id))) lookup.attempts[id] = ATTEMPTS ? await ATTEMPTS.lookup(id) : { exists: false, verified: true };
        for (const k of ids(prep.rounds.concat(prep.fromMain.rounds, prep.conflicts.rounds).map((x) => x.roundKey))) lookup.rounds[k] = LIBRARY ? await LIBRARY.lookup(k) : { exists: false, verified: true };
        for (const id of ids(prep.materials.concat(prep.conflicts.materials).map((x) => x.materialId))) lookup.materials[id] = LIBRARY ? LIBRARY.lookupMaterial(id) : { exists: false, verified: true };
      }
      if (stale()) { showMsg('계정이 바뀌어 복구하지 않았습니다. 다시 시도해 주세요.'); return; }
      const byHash = targetUid && LIBRARY ? LIBRARY.materialHashes() : {};
      (Array.isArray(prep.main.studyMaterials) ? prep.main.studyMaterials : []).forEach((m) => {
        const h = String((m && m.fileHash) || '').trim().toLowerCase();
        if (h) (byHash[h] = byHash[h] || []).push(m.materialId);
      });
      const plan = SPLIT.planImport({ prepared: prep, hash: fileHashOf, lookup, materialsByHash: byHash, account: !!targetUid });
      if (!plan.ok) { showMsg(IMPORT_REJECT.bad_format); return; }
      // 2F-2: 다른 기기의 초기화로 보류된(이전 세대) 항목은 자동으로 다시 올리지 않는다. 따로 승인한 경우에만 현재 세대의 새 항목으로 올린다.
      const isHeld = (m, k) => !!(m[String(k)] && m[String(k)].held);
      plan.heldAdd = { attempts: plan.add.attempts.filter((x) => isHeld(lookup.attempts, x.id)), rounds: plan.add.rounds.filter((x) => isHeld(lookup.rounds, x.roundKey)) };
      plan.add.attempts = plan.add.attempts.filter((x) => !isHeld(lookup.attempts, x.id));
      plan.add.rounds = plan.add.rounds.filter((x) => !isHeld(lookup.rounds, x.roundKey));
      const heldN = plan.heldAdd.attempts.length + plan.heldAdd.rounds.length;
      plan.heldApproved = heldN ? await ask(`이 파일에는 다른 기기에서 클라우드를 초기화하기 전의(이전 세대) 데이터 ${heldN}개가 있습니다. 이 기기에는 보관만 되어 있고 클라우드에는 없습니다.<br>지금 클라우드에 <b>새로 올릴까요?</b><br>올리지 않으면 그 항목은 지금처럼 이 기기에 보관만 됩니다(나머지 복구는 그대로 진행할 수 있습니다).`, { okLabel: '새로 올리기', cancelLabel: '올리지 않음' }) : false;
      if (stale()) { showMsg('계정이 바뀌어 복구하지 않았습니다. 다시 시도해 주세요.'); return; }
      const addN = plan.add.attempts.length + plan.add.rounds.length + plan.add.materials.length;
      const moved = prep.fromMain.attempts.length + prep.fromMain.rounds.length;
      const ok = await ask(`백업 데이터를 복구하시겠습니까?<br>대상: <b>${escapeHtml(scopeLabel())}</b><br>(이 대상의 현재 데이터는 덮어씌워집니다)` + (targetUid ? '<br>복구한 데이터는 동기화 규칙에 따라 이 계정의 클라우드에도 올라갑니다.' : '') +
        // 이미 있는 2D 기록·2E 학습자료는 이 복구로 바뀌지 않는다. 파일에만 있는 ID만 추가한다.
        (ATTEMPTS && ATTEMPTS.entries().length ? `<br>새 저장 구조로 저장한 응시 기록 ${ATTEMPTS.entries().length}건은 이 복구로 바뀌거나 지워지지 않습니다.` : '') +
        (LIBRARY && LIBRARY.activeCount() ? `<br>새 저장 구조로 저장한 학습자료 ${LIBRARY.activeCount()}개 회차는 이 복구로 바뀌거나 지워지지 않습니다.` : '') +
        (b.version === 2 ? `<br><br>${b.complete ? '전체 백업' : '<b>부분 백업</b>(빠진 항목은 복구되지 않습니다)'} 파일입니다. 새 저장 구조 항목 추가 ${addN}개, 이미 같은 내용 ${plan.same}개.` : '') +
        (moved ? `<br>파일의 응시 기록·회차 ${moved}개는 이미 새 저장 구조에 있는 ID라 본문에 다시 넣지 않습니다.` : '') +
        (plan.copies.length ? `<br>이미 있는 항목과 내용이 다르거나 확인하지 못한 ${plan.copies.length}개는 덮어쓰지 않고 이 기기에 충돌 사본으로 보관합니다(클라우드에 올리지 않습니다).` : '') +
        (plan.notApplied ? `<br>로그인하지 않은 상태라 새 저장 구조 항목 ${plan.notApplied}개는 복구하지 않습니다. 로그인한 계정에서 다시 복구해 주세요.` : '') +
        (b.mainCloud ? '<br>파일에 함께 들어 있는 클라우드 본문 사본은 복구하지 않고 파일에만 남깁니다.' : '') +
        (b.version === 2 ? '<br>원본 PDF는 백업에 들어 있지 않습니다. 필요하면 복구 후 같은 PDF를 다시 첨부해 주세요.' : ''));
      if (!ok) return;
      if (stale()) { showMsg('계정이 바뀌어 복구하지 않았습니다. 다시 시도해 주세요.'); return; }
      // 본문을 교체하기 전에 지금 데이터를 백업 파일로 받게 한다([저장했습니다]를 눌러야 진행).
      const before = await buildFullBackup();
      if (!before || stale()) { showMsg('계정이 바뀌어 복구하지 않았습니다. 다시 시도해 주세요.'); return; }
      confirmBackupSaved(() => downloadBackupFile(before, 'cpla_before_restore'), () => { applyBackupPlan(plan, targetUid, targetGeneration); },
        '복구하면 이 대상의 본문 데이터가 바뀝니다.\n먼저 지금 데이터를 백업 파일로 저장합니다.');
    }

    async function applyBackupPlan(plan, targetUid, targetGeneration) {
      // 확인창이 떠 있는 동안 계정이 바뀌었으면 다른 범위에 쓰지 않는다.
      if (targetGeneration !== authGuard.generation) { showMsg('계정이 바뀌어 복구하지 않았습니다. 다시 시도해 주세요.'); return; }
      setAppDB(plan.main); saveDB();
      const r = { added: 0, skipped: 0, failed: 0, copies: { saved: 0, existed: 0, failed: 0 } };
      const tally = (x) => { if (x) { r.added += x.added.length; r.skipped += x.skipped.length; r.failed += x.failed.length; } };
      if (targetUid) {
        if (LIBRARY && plan.add.materials.length) tally(await LIBRARY.importMaterials(plan.add.materials));
        if (LIBRARY && plan.add.rounds.length) tally(await LIBRARY.importRounds(plan.add.rounds));
        if (ATTEMPTS && plan.add.attempts.length) tally(await ATTEMPTS.importRecords(plan.add.attempts));
        if (plan.heldApproved && plan.heldAdd) { // 2F-2: 따로 승인한 이전 세대 항목만. 보관 중인 내용과 다르면 바꾸지 않는다(건너뜀으로 센다)
          if (LIBRARY && plan.heldAdd.rounds.length) tally(await LIBRARY.importRounds(plan.heldAdd.rounds, { replaceHeld: true }));
          if (ATTEMPTS && plan.heldAdd.attempts.length) tally(await ATTEMPTS.importRecords(plan.heldAdd.attempts, { replaceHeld: true }));
        }
        if (plan.copies.length) r.copies = await saveBackupCopies(targetUid, plan.copies);
      }
      if (targetGeneration === authGuard.generation) renderDashboard();
      const failed = r.failed + r.copies.failed;
      showMsg((failed ? '⚠️ 복구를 일부만 마쳤습니다.' : '✅ 데이터가 복구되었습니다!') +
        (r.added ? ` 새 저장 구조 항목 ${r.added}개를 추가했습니다.` : '') +
        (r.skipped ? ` 그 사이 같은 ID가 생긴 ${r.skipped}개는 바꾸지 않았습니다.` : '') +
        (r.copies.saved ? ` 충돌 사본 ${r.copies.saved}개를 이 기기에 보관했습니다.` : '') +
        (r.copies.existed ? ` 이미 보관한 충돌 사본 ${r.copies.existed}개는 다시 만들지 않았습니다.` : '') +
        (failed ? ` ${failed}개는 이 기기 저장소에 쓰지 못했습니다. 저장 공간을 확인한 뒤 같은 파일로 다시 복구해 주세요(이미 들어간 항목은 다시 추가되지 않습니다).` : ''));
    }
    
    function resetDB() { 
      if (!appScopeReady) { showMsg('데이터를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.'); return; }
      const targetScope = appScope; const targetGeneration = authGuard.generation;
      customConfirm(`정말로 이 기기의 학습 기록을 삭제하시겠습니까?<br>대상: <b>${escapeHtml(scopeLabel())}</b><br>이 작업은 되돌릴 수 없습니다!` +
        (appScopeUid ? '<br><br>클라우드에 저장된 데이터는 지워지지 않습니다. 로그인 상태에서는 다시 불러올 때 클라우드의 데이터가 이 기기로 돌아옵니다.' : '') +
        '<br>이전 버전에서 저장한 데이터와 다른 계정의 데이터는 지워지지 않습니다.' +
        // 2D 기록(기록 문서와 이 기기 사본)은 이 초기화 범위가 아니다. 기기·클라우드 범위를 나눈 초기화는 2F에서 한다.
        (ATTEMPTS && ATTEMPTS.entries().length ? `<br>새 저장 구조로 저장한 응시 기록 ${ATTEMPTS.entries().length}건은 이 초기화로 지우지 않습니다(이 기기와 클라우드에 그대로 남습니다).` : '') +
        (LIBRARY && LIBRARY.activeCount() ? `<br>새 저장 구조로 저장한 학습자료 ${LIBRARY.activeCount()}개 회차는 이 초기화로 지우지 않습니다(이 기기와 클라우드에 그대로 남습니다).` : ''), () => {
        if (targetGeneration !== authGuard.generation) { showMsg('계정이 바뀌어 초기화하지 않았습니다. 다시 시도해 주세요.'); return; }
        appScopeReady = false; // 새로고침 전에 저장이 끼어들어 지운 키를 다시 만들지 않게 한다.
        try { localStorage.removeItem(AG.dbKey(targetScope)); } catch (e) {}
        location.reload();
      });
    }
    
    /* ===== 2F-2 초기화·선택형 이전(js/data-reset.js) =====
       설정 화면의 [이 기기 데이터 초기화]·[클라우드 포함 전체 초기화]·[기존 데이터 옮기기]가 여기로 온다. 위의 resetDB는 2F-1까지의 동작으로 남아 있고 화면에서 부르지 않는다.
       판단·순서·서버 쓰기는 data-reset.js, 여기서는 지금 상태 제공·확인창·파일 저장 확인·화면 표시만 한다. */
    const DR = window.CPLADataReset || null;
    const askConfirm = (msg, opts) => new Promise((resolve) => {
      let done = false;
      customConfirm(msg, () => { done = true; resolve(true); }, opts);
      const cancel = document.getElementById('confirm-cancel');
      if (cancel) { const prev = cancel.onclick; cancel.onclick = () => { if (prev) prev(); if (!done) resolve(false); }; }
    });
    /** 파일을 내려받게 하고 [저장했습니다]를 눌렀을 때만 true. 다운로드를 시작하지 못했거나 [취소]면 false. */
    const saveFileConfirmed = (file, prefix, message) => new Promise((resolve) => {
      let done = false;
      const started = confirmBackupSaved(() => downloadBackupFile(file, prefix), () => { done = true; resolve(true); }, message);
      if (!started) { resolve(false); return; }
      const cancel = document.getElementById('confirm-cancel');
      if (cancel) { const prev = cancel.onclick; cancel.onclick = () => { if (prev) prev(); if (!done) resolve(false); }; }
    });
    async function resetLocalState() {
      const st = window.CPLACloudStatus ? window.CPLACloudStatus.state : 'local_only';
      let session = null;
      try { session = examSession || JSON.parse(localStorage.getItem(EXAM_SESSION.draftKey(appScopeUid || null)) || 'null'); } catch (e) { session = null; }
      const copies = appScopeUid ? await listBackupCopies(appScopeUid) : { attempts: [], rounds: [], materials: [] };
      return {
        scope: appScopeUid ? 'account' : 'local', online: typeof navigator === 'undefined' || navigator.onLine !== false,
        examActive: !!session && !session.pendingResult, pendingResult: !!pendingExamSave || !!(session && session.pendingResult), pendingResultExported: false,
        unsyncedMain: st === 'pending' || st === 'failed' || st === 'too_large', conflictMain: st === 'conflict',
        attemptsPending: ATTEMPTS ? ATTEMPTS.pendingCount() : 0, libraryPending: LIBRARY ? LIBRARY.pendingCount() : 0,
        copies: copies.attempts.length + copies.rounds.length + copies.materials.length,
        held: (ATTEMPTS ? ATTEMPTS.heldEntries().length : 0) + (LIBRARY ? LIBRARY.heldEntries().length : 0),
      };
    }
    function resetCountsText(c) {
      return `본문 1, 응시 기록 ${c.attempts}건, 월별 기록 목록 ${c.attemptIndex}개, 학습자료 회차 ${c.rounds}개(색인 ${c.libraryIndex}개)` + (c.localOnly ? `, 이 기기에만 있던 항목 ${c.localOnly}개(백업 파일에 담김)` : '');
    }
    const RESET = DR ? DR.create({
      uid: () => appScopeUid || null,
      token: () => AG.makeToken(authGuard),
      isCurrent: (t) => AG.isCurrent(t, authGuard),
      env: () => { const e = window.CPLAFirebaseEnv; return e && !e.blocked ? e.env : null; },
      newId: () => 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      serverMain: () => (typeof window.CPLAServerMain === 'function' ? window.CPLAServerMain() : null),
      stores: [ATTEMPTS, LIBRARY].filter(Boolean),
      idb: {
        list: (uid) => window.CPLAStudyStore.listSessions(uid),
        remove: (uid, keys) => window.CPLAStudyStore.removeSessions(uid, keys),
        clearStores: (uid, names) => window.CPLAStudyStore.clearStores(uid, names),
        put: (uid, row) => window.CPLAStudyStore.saveSession(uid, row),
      },
      app: {
        freeze: (on) => { resetFrozen = !!on; },
        localState: resetLocalState,
        stamp: () => dbRev + '|' + (ATTEMPTS ? ATTEMPTS.backupStamp() : '') + '|' + (LIBRARY ? LIBRARY.backupStamp() : ''),
        buildFullBackup: () => buildFullBackup(),
        saveFile: saveFileConfirmed,
        ask: askConfirm,
        getMain: () => getAppDB(),
        defaultDb: () => DEFAULT_DB(),
        clearLocalKeys: (uid) => {
          appScopeReady = false; // 새로고침 전에 저장이 끼어들어 지운 키를 다시 만들지 않게 한다
          const keys = [AG.dbKey(appScope), EXAM_SESSION.draftKey(uid || null)];
          if (uid) keys.push(AG.syncKey(uid));
          keys.forEach((k) => { localStorage.removeItem(k); });
        },
        reload: () => location.reload(),
        localResetSummary: (s) => `이 기기의 학습 데이터를 지웁니다.<br>대상: <b>${escapeHtml(scopeLabel())}</b><br>지우는 저장 항목 ${s.removeRows}개와 이 범위의 앱 데이터·임시 답안.` +
          (s.keepPdf ? '<br>원본 PDF·추출 텍스트·이미지·검토 초안은 남깁니다.' : '<br><b>원본 PDF·추출 텍스트·이미지·검토 초안도 지웁니다.</b> 백업에 들어 있지 않으므로 같은 PDF를 다시 첨부해야 합니다.') +
          (appScopeUid ? '<br>클라우드 데이터는 지우지 않습니다. 다시 불러올 때 클라우드의 데이터가 이 기기로 돌아옵니다.' : '') +
          '<br>이전 버전에서 저장한 데이터와 다른 계정의 데이터는 지우지 않습니다.<br><b>이 작업은 되돌릴 수 없습니다.</b>',
        cloudResetSummary: (s) => (s.adopted ? '다른 기기에서 시작한 클라우드 초기화의 남은 항목을 지웁니다. 끝나면 이 기기의 데이터도 정리합니다(방금 저장한 백업 파일에 담겨 있습니다).' : '<b>클라우드 데이터를 포함해 이 계정의 학습 데이터를 모두 지웁니다.</b>') +
          `<br>대상: <b>${escapeHtml(scopeLabel())}</b><br>지울 클라우드 항목: ${resetCountsText(s.counts)}.` +
          (s.lockUntil ? `<br>백업 준비 잠금은 ${new Date(s.lockUntil).toLocaleTimeString()}까지 유효합니다(기기 시계 기준).` : '') +
          (s.keepPdf ? '<br>이 기기의 원본 PDF·추출 텍스트는 남깁니다.' : '<br><b>이 기기의 원본 PDF·추출 텍스트도 지웁니다.</b>') +
          '<br>다른 기기에서 아직 올라오지 않은 변경은 이 백업에 들어 있지 않습니다. 그 데이터는 그 기기에 보존됩니다.' +
          '<br><br><b>[클라우드 삭제 시작]을 누르면 취소할 수 없습니다.</b> 되돌리려면 방금 저장한 백업 파일로 복구해야 합니다.',
        migrateCleanupSummary: (s) => `옮긴 ${s.kind === 'records' ? '응시 기록' : '학습자료 회차'} ${s.count}개를 원래 위치(기존 저장 구조)에서 뺍니다.` +
          '<br>새 저장 구조에서 서버 내용과 다시 비교해 같은 것만 뺍니다.' + (s.kept ? `<br>확인되지 않은 ${s.kept}개는 원래 위치에 그대로 둡니다.` : '') +
          `<br>정리 뒤에는 이전 버전 앱(${s.kind === 'records' ? '2D 이전' : '2E 이전'})에서 이 항목이 보이지 않습니다.`,
      },
      migrate: {
        knownIds: () => (ATTEMPTS ? ATTEMPTS.entries().map((x) => x.record.id).concat(ATTEMPTS.summaries().map((s) => s.id)) : []),
        knownKeys: () => (LIBRARY ? LIBRARY.knownSplit().roundKeys : []),
        copy: (kind, items) => (kind === 'records' ? ATTEMPTS.importRecords(items) : LIBRARY.importRounds(items, { migrate: true })),
        settle: async (kind) => { const s = kind === 'records' ? ATTEMPTS : LIBRARY; if (s) await s.flush(); },
        applyCleanup: (kind, ids) => {
          if (kind === 'rounds' && LIBRARY) LIBRARY.releaseLegacy(ids);
          const next = DR.cleanupMigrated(kind, db, ids);
          db.history = next.history; db.studyRounds = next.studyRounds; db.questions = next.questions;
          if (kind === 'rounds') mergeLibrary(null);
          saveDB();
        },
      },
    }) : null;
    window.CPLAResetRunner = RESET;

    const RESET_FAIL_EXTRA = { pending_result: ' 시험 화면의 [결과 내보내기]를 쓰세요.' };
    function showResetResult(r) {
      if (!r || r.ok) { renderResetStatus(); return; }
      let msg = (r.message || '진행하지 않았습니다.') + (RESET_FAIL_EXTRA[r.reason] || '');
      if (r.reason === 'data_issue' && Array.isArray(r.issues)) msg += ' 이상 ' + r.issues.length + '건: ' + r.issues.slice(0, 5).map((x) => x.coll + '/' + x.id + '(' + x.type + ')').join(', ') + (r.issues.length > 5 ? ' 외' : '');
      if (r.state === 'deleting') msg += (r.remaining != null ? ` 남은 삭제 대상 ${r.remaining}개` : '') + (r.leftovers ? `, 백업에 없는 이전 세대 항목 ${r.leftovers}개(지우지 않음)` : '') + '.';
      showMsg(msg);
      renderResetStatus();
    }
    const resetPdfChoice = () => { const el = document.getElementById('reset-delete-pdf'); return !(el && el.checked); };

    async function startLocalReset() {
      if (!appScopeReady || !RESET) { showMsg('데이터를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.'); return; }
      showResetResult(await RESET.localReset({ keepPdf: resetPdfChoice() }));
    }
    async function startCloudReset() {
      if (!appScopeReady || !RESET) { showMsg('데이터를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.'); return; }
      const ok = await askConfirm('<b>클라우드 포함 전체 초기화</b>를 준비합니다.<br>먼저 이 계정의 클라우드 쓰기를 최대 30분 잠그고(모든 기기), 서버의 모든 데이터를 받아 완전한 백업 파일을 만듭니다.<br>잠금 동안 다른 기기의 변경은 그 기기에만 저장됩니다.<br>백업 저장과 최종 확인 전에는 아무것도 지우지 않으며, 그 전에는 언제든 취소할 수 있습니다.<br>이 계정으로 열린 다른 탭은 닫아 주세요.', { okLabel: '준비 시작', cancelLabel: '취소' });
      if (!ok) return;
      showResetResult(await RESET.cloudReset({ keepPdf: resetPdfChoice() }));
    }
    async function resumeReset() { if (RESET) showResetResult(await RESET.resume()); }
    async function cancelResetPrep() { if (RESET) showResetResult(await RESET.cancelPrep()); }
    async function restartCloudReset() {
      if (!RESET) return;
      const c = await RESET.cancelPrep();
      if (!c.ok) { showResetResult(c); return; }
      await startCloudReset();
    }
    async function unlockOtherReset() {
      if (!RESET) return;
      if (!(await askConfirm('다른 기기에서 준비 중인 클라우드 초기화를 취소하고 잠금을 풉니다. 삭제는 시작되지 않았고 데이터는 바뀌지 않습니다.', { okLabel: '잠금 해제', cancelLabel: '취소' }))) return;
      if (!(await askConfirm('정말 잠금을 풀까요? 그 기기의 초기화 준비는 처음부터 다시 해야 합니다.', { okLabel: '잠금 해제', cancelLabel: '취소' }))) return;
      showResetResult(await RESET.unlockOther());
    }
    async function adoptOtherPurge() { if (RESET) showResetResult(await RESET.adoptPurge({ keepPdf: resetPdfChoice() })); }

    async function startMigration(kind) {
      if (!appScopeReady || !RESET) { showMsg('데이터를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.'); return; }
      const label = kind === 'records' ? '기존 응시 기록' : '기존 학습자료 회차';
      if (!(await askConfirm(`${label}을(를) 새 저장 구조로 복사합니다.<br>먼저 완전한 백업 파일을 저장하고, 복사한 뒤 서버에서 다시 읽어 내용이 같은지 확인합니다.<br>원래 위치의 데이터는 이 단계에서 바뀌지 않습니다. 정리는 따로 확인을 받습니다.`, { okLabel: '복사 시작', cancelLabel: '취소' }))) return;
      const r = await RESET.migrateCopy(kind);
      if (!r.ok) { showResetResult(r); return; }
      showMsg(`복사 결과: 확인됨 ${r.verified.length}개, 내용 다름 ${r.mismatched.length}개, 아직 확인하지 못함 ${r.unread.length}개` + (r.skipped.length ? `, 옮기지 않음 ${r.skipped.length}개` : '') +
        '. 원래 위치의 데이터는 그대로입니다.' + (r.verified.length ? ' 원래 위치에서 정리하려면 [옮긴 항목 정리]를 따로 누르세요.' : '') + (r.unread.length ? ' 확인하지 못한 항목은 온라인에서 다시 [옮기기]를 누르면 다시 확인합니다.' : ''));
    }
    async function startMigrationCleanup(kind) {
      if (!appScopeReady || !RESET) return;
      const r = await RESET.migrateCleanup(kind);
      if (!r.ok) { showResetResult(r); return; }
      showMsg(r.cleaned.length ? `원래 위치에서 ${r.cleaned.length}개를 정리했습니다.` + (r.kept.length ? ` ${r.kept.length}개는 서버 내용과 달라 그대로 두었습니다.` : '') : '정리할 확인된 항목이 없습니다. 원래 위치의 데이터는 그대로입니다.');
    }

    /** 설정 화면의 초기화 상태 줄. 중단된 작업은 자동으로 이어서 하지 않고, 여기서 사용자가 고른다(P6). */
    async function renderResetStatus() {
      const el = document.getElementById('reset-status-section');
      if (!el || !RESET) return;
      const cloudBtn = document.getElementById('cloud-reset-btn');
      if (cloudBtn) cloudBtn.classList.toggle('hidden', !appScopeUid || !RESET.flags().cloudReset);
      const migWrap = document.getElementById('migrate-section');
      if (migWrap) migWrap.classList.toggle('hidden', !appScopeUid || !RESET.flags().migrate);
      let s = null;
      try { s = await RESET.status(); } catch (e) { s = null; }
      const btn = (fn, label) => `<button type="button" onclick="${fn}()" class="mt-2 mr-2 px-3 py-2 bg-white border border-gray-200 rounded-lg text-xs font-bold text-slate-700 hover:bg-slate-50">${label}</button>`;
      const text = {
        prep_locked: '클라우드 초기화 준비가 중단되었습니다. 클라우드 데이터는 바뀌지 않았습니다. 이 계정의 클라우드 쓰기는 준비 잠금이 풀릴 때까지(최대 30분) 막혀 있습니다.',
        prep_dead: '클라우드 초기화 준비가 중단되었습니다. 데이터는 바뀌지 않았습니다.',
        deleting: '클라우드 초기화 진행 중: 본문은 초기화됐고 남은 클라우드 항목을 지워야 합니다. 이 단계는 취소할 수 없습니다(저장한 백업 파일로 복구할 수 있습니다). 끝날 때까지 이 계정의 클라우드 저장은 멈춰 있습니다.',
        local_cleanup: '클라우드 초기화가 끝났습니다. 이 기기 정리가 남았습니다.',
        other_locked: '다른 기기에서 클라우드 초기화를 준비하고 있습니다. 그동안 이 기기의 변경은 이 기기에만 저장됩니다.',
        other_purging: '다른 기기에서 시작한 클라우드 초기화의 삭제가 끝나지 않았습니다. 그동안 이 계정의 클라우드 저장은 멈춰 있습니다.',
      };
      if (!s) { el.classList.add('hidden'); el.innerHTML = ''; return; }
      const j = s.job;
      const detail = j ? (j.counts ? ' 대상: ' + resetCountsText(j.counts) + '.' : '') + (j.deleted ? ` 지운 항목 ${j.deleted}개.` : '') + (j.remaining != null ? ` 남은 삭제 대상 ${j.remaining}개.` : '') + (j.leftovers ? ` 백업에 없는 이전 세대 항목 ${j.leftovers}개(지우지 않음).` : '') : '';
      const buttons = {
        prep_locked: btn('cancelResetPrep', '초기화 취소(잠금 해제)') + btn('restartCloudReset', '처음부터 다시'),
        prep_dead: btn('cancelResetPrep', '닫기(작업 기록 삭제)') + btn('restartCloudReset', '처음부터 다시'),
        deleting: btn('resumeReset', '이어서 삭제'),
        local_cleanup: btn('resumeReset', '이 기기 정리 이어서 하기'),
        other_locked: btn('unlockOtherReset', '그 초기화 취소(잠금 해제)'),
        other_purging: btn('adoptOtherPurge', '이 기기에서 이어서 끝내기'),
      };
      el.innerHTML = `<p class="text-[11px] md:text-xs text-rose-700 font-bold leading-relaxed">${escapeHtml((text[s.state] || '') + detail)}</p>` + (buttons[s.state] || '');
      el.classList.remove('hidden');
    }
    let resetSeenGen = null;
    window.addEventListener('cpla-reset-state', (e) => {
      const d = (e && e.detail) || {};
      renderResetStatus();
      if (resetSeenGen != null && d.gen > resetSeenGen) {
        const held = (ATTEMPTS ? ATTEMPTS.heldEntries().length : 0) + (LIBRARY ? LIBRARY.heldEntries().length : 0);
        showScopeNotice('다른 기기에서 클라우드 데이터를 초기화했습니다.' + (held ? ` 이 기기에 이전 데이터 ${held}개가 보관되어 있습니다(클라우드에 올리지 않고 화면에서 숨김). 설정 화면에서 백업한 뒤 이 기기를 정리할 수 있습니다.` : ''));
      } else if (d.locked && !(RESET && RESET.busy())) {
        showScopeNotice('다른 기기에서 클라우드 초기화를 준비하고 있습니다. 그동안 이 기기의 변경은 이 기기에만 저장됩니다.');
      }
      resetSeenGen = d.gen;
    });
    window.addEventListener('cpla-scope-changed', () => { resetSeenGen = null; renderResetStatus(); });
    Object.assign(window, { startLocalReset, startCloudReset, resumeReset, cancelResetPrep, restartCloudReset, unlockOtherReset, adoptOtherPurge, startMigration, startMigrationCleanup, renderResetStatus });

    /* ===== 이전 버전 공용 데이터(2C 8.5, 설계 §3.5·D1~D3) =====
       소유자를 알 수 없는 데이터라 어느 범위에도 자동으로 불러오거나 올리지 않는다. 이 키에 대해 이 파일이 하는 일은
       존재 확인·원문 읽기(내보내기, 가져오기 원본)와, 사용자가 두 번 확인한 정리(removeItem 한 곳)뿐이다. 쓰기(setItem)는 없다.
       판단(가져오기 가능 여부, 정리 가능 여부)은 account-guard의 decideLegacyImport·decideLegacyCleanup이 한다. */
    const LEGACY_NOTICE_TEXT = '이 기기에 이전 버전에서 저장한 학습 데이터가 있습니다. 누구의 데이터인지 앱이 확인할 수 없어 자동으로 불러오지 않았습니다.';
    const LEGACY_SYNC_NOTE = '클라우드에 올라가지 못한 변경이 이 데이터에만 남아 있을 수 있습니다.';
    let legacyExportedRaw = null;  // 이번 실행에서 사용자가 [저장했습니다]까지 확인한 내보내기의 원문. null이면 내보내기 미확인(정리 불가).
    let legacyNoticeShown = false; // 이번 실행에서 안내를 이미 띄웠는가("나중에" 포함). 다음 실행에는 다시 안내한다.

    function readLegacyRaw() { try { return localStorage.getItem(AG.LEGACY_DB_KEY); } catch (e) { return null; } }

    /** 설정 화면의 이전 데이터 항목. 키가 남아 있는 동안만 보이고, 정리 버튼은 이번 실행에서 내보내기를 확인한 뒤에만 켜진다. */
    function renderLegacyDataSection() {
      const sec = document.getElementById('legacy-data-section');
      if (!sec) return;
      const exists = readLegacyRaw() !== null;
      sec.classList.toggle('hidden', !exists);
      const btn = document.getElementById('legacy-cleanup-btn');
      if (btn) btn.disabled = !exists || legacyExportedRaw === null;
    }

    function closeLegacyDialog() { const el = document.getElementById('legacy-data-dialog'); if (el) el.remove(); }

    function openLegacyDialog() {
      if (readLegacyRaw() === null || document.getElementById('legacy-data-dialog') || !document.body) return;
      const wrap = document.createElement('div');
      wrap.id = 'legacy-data-dialog';
      wrap.setAttribute('role', 'dialog'); wrap.setAttribute('aria-modal', 'true'); wrap.setAttribute('aria-labelledby', 'legacy-data-title');
      wrap.className = 'fixed inset-0 z-[9800] flex items-center justify-center bg-black/50 backdrop-blur-sm';
      const box = document.createElement('div');
      box.className = 'bg-white rounded-2xl p-6 max-w-sm w-[90%] shadow-2xl';
      const title = document.createElement('div');
      title.id = 'legacy-data-title'; title.className = 'font-black text-slate-800 mb-2'; title.textContent = '이전 버전 데이터가 있습니다';
      const body = document.createElement('p');
      body.className = 'text-sm text-slate-600 mb-1 leading-relaxed'; body.textContent = LEGACY_NOTICE_TEXT;
      const note = document.createElement('p');
      note.className = 'text-xs text-slate-500 mb-4 leading-relaxed'; note.textContent = LEGACY_SYNC_NOTE;
      const mk = (label, cls, fn) => {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = label;
        b.className = 'w-full py-2.5 mb-2 font-bold rounded-xl active:scale-95 transition-transform ' + cls;
        b.onclick = () => { closeLegacyDialog(); fn(); }; return b;
      };
      box.append(title, body, note,
        mk('백업 파일로 내보내기', 'bg-blue-500 text-white hover:bg-blue-600', legacyExport),
        mk('지금 범위로 가져오기', 'bg-emerald-500 text-white hover:bg-emerald-600', legacyImportStart),
        mk('나중에', 'bg-slate-100 text-slate-600 hover:bg-slate-200', () => {}));
      wrap.appendChild(box);
      document.body.appendChild(wrap);
    }

    /** 범위가 정해진 뒤(applyScope 끝) 한 번만 안내한다. */
    function maybeShowLegacyNotice() {
      if (legacyNoticeShown || readLegacyRaw() === null) return;
      legacyNoticeShown = true;
      openLegacyDialog();
    }

    /** 저장값을 파싱·가공하지 않고 그대로 내려받는다. 다운로드 시작은 백업 성공이 아니므로, 사용자가 확인하고 저장값이 그대로일 때만 내보내기 완료로 기록한다. */
    function legacyExport() {
      const raw = readLegacyRaw();
      if (raw === null) { showMsg('이전 버전 데이터가 이미 없습니다.'); renderLegacyDataSection(); return; }
      confirmBackupSaved(() => downloadBackupFile(null, 'cpla_legacy_backup', raw), () => {
        if (readLegacyRaw() === raw) { legacyExportedRaw = raw; showMsg('이전 버전 데이터 내보내기를 확인했습니다. 원하면 이 기기에서 정리할 수 있습니다.'); }
        else showMsg('내보낸 뒤 이전 버전 데이터가 바뀌었습니다. 다시 내보내 주세요.');
        renderLegacyDataSection();
      }, '이전 버전에서 저장한 데이터를 가공하지 않고 그대로 백업 파일로 저장합니다.');
    }

    const LEGACY_IMPORT_MESSAGES = {
      stale: '계정이 바뀌어 가져오지 않았습니다. 아무것도 바꾸지 않았습니다. 다시 시도해 주세요.',
      not_ready: '데이터를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.',
      no_legacy_data: '이전 버전 데이터가 이미 없어 가져오지 않았습니다.',
      backup_not_confirmed: '현재 데이터의 백업 저장을 확인하지 않아 가져오지 않았습니다. 아무것도 바꾸지 않았습니다.',
      local_changed: '백업한 뒤 이 기기 데이터가 바뀌어 가져오지 않았습니다. 아무것도 바꾸지 않았습니다. 다시 시도해 주세요.',
      empty: '이전 버전 데이터가 비어 있어 가져오지 않았습니다. 아무것도 바꾸지 않았습니다.',
      unparsable: '이전 버전 데이터를 읽을 수 없어 가져오지 않았습니다. 아무것도 바꾸지 않았습니다. 백업 파일로 내보내 보관할 수 있습니다.',
      not_backup: '이전 버전 데이터가 올바른 학습 데이터 형식이 아니어서(기록·카드 항목 없음) 가져오지 않았습니다. 아무것도 바꾸지 않았습니다.',
    };

    /** 확인창 두 개(대상 확인 → 현재 범위 백업 확인)를 모두 거친 뒤 호출된다. 판단은 여기서 다시 한다(그 사이 계정·데이터가 바뀔 수 있다). */
    function legacyImportApply(o) {
      const raw = readLegacyRaw();
      const d = AG.decideLegacyImport({ token: o.token, guardState: authGuard, scopeReady: appScopeReady, raw,
        backupRequired: o.backupRequired, backupConfirmed: o.backupConfirmed, localRev: dbRev, expectedRev: o.expectedRev });
      if (d !== 'proceed') { showMsg(LEGACY_IMPORT_MESSAGES[d] || LEGACY_IMPORT_MESSAGES.not_backup); return false; }
      // 기존 백업 복구와 같이 최상위 항목을 교체한다. 구버전 형식은 범위 열기와 같은 정규화를 거친다. 이전 데이터 키는 지우지 않는다.
      const legacyData = AG.parseLegacyDb(raw).data;
      db = AG.buildScopeDb(DEFAULT_DB(), { ...db, ...legacyData });
      mergeLibrary(legacyData); // 2E 분리 자료는 이 가져오기로 바뀌지 않는다
      const saved = saveDB(); // 로그인 범위면 일반 업로드 규칙(첫 수신 판단 후, 충돌 없을 때만)을 따른다.
      rerenderAppPage(false);
      showMsg(saved ? '✅ 이전 버전 데이터를 가져왔습니다. 이전 버전 데이터는 지우지 않았습니다.' : '이전 버전 데이터를 화면에 반영했지만 이 기기에 저장하지 못했습니다.');
      return saved;
    }

    function legacyImportStart() {
      if (!appScopeReady) { showMsg(LEGACY_IMPORT_MESSAGES.not_ready); return; }
      if (readLegacyRaw() === null) { showMsg(LEGACY_IMPORT_MESSAGES.no_legacy_data); renderLegacyDataSection(); return; }
      const token = AG.makeToken(authGuard); // 확인창이 열려 있는 동안 계정·범위가 바뀌면 중단한다.
      customConfirm(`이전 버전 데이터를 지금 범위로 가져오시겠습니까?<br>대상: <b>${escapeHtml(scopeLabel())}</b><br>(이 대상의 현재 데이터는 덮어씌워집니다)` +
        (appScopeUid ? '<br>가져온 데이터는 동기화 규칙에 따라 이 계정의 클라우드에도 올라갈 수 있습니다.' : '') +
        '<br>이전 버전 데이터는 지워지지 않습니다.', () => {
        if (!AG.isCurrent(token, authGuard)) { showMsg(LEGACY_IMPORT_MESSAGES.stale); return; }
        if (!appScopeHasData()) { legacyImportApply({ token, backupRequired: false }); return; } // 덮어쓸 데이터가 없으면 백업 단계 생략
        let backedUpRev = null;
        confirmBackupSaved(() => { backedUpRev = dbRev; return downloadBackupFile(db, 'cpla_local_backup'); },
          () => legacyImportApply({ token, backupRequired: true, backupConfirmed: true, expectedRev: backedUpRev }),
          '이전 버전 데이터를 가져오면 이 대상의 현재 데이터가 바뀝니다.\n먼저 현재 데이터를 백업 파일로 저장합니다.');
      });
    }

    const LEGACY_CLEANUP_MESSAGES = {
      no_legacy_data: '이전 버전 데이터가 이미 없습니다.',
      export_not_confirmed: '이번 실행에서 내보내기를 확인하지 않아 정리하지 않았습니다. 먼저 [백업 파일로 내보내기]를 해 주세요.',
      changed_after_export: '내보낸 뒤 이전 버전 데이터가 바뀌어 정리하지 않았습니다. 다시 내보내 주세요.',
    };

    /** 정리(삭제). 내보내기 확인 + 같은 저장값 + 확인 두 번을 모두 만족할 때만 이전 데이터 키 하나를 지운다. 다른 키(현재 범위·클라우드)는 건드리지 않는다. */
    function legacyCleanupStart() {
      const check = (n) => AG.decideLegacyCleanup({ exportedRaw: legacyExportedRaw, currentRaw: readLegacyRaw(), confirmCount: n });
      const stop = (d) => { showMsg(LEGACY_CLEANUP_MESSAGES[d] || LEGACY_CLEANUP_MESSAGES.export_not_confirmed); renderLegacyDataSection(); };
      const d0 = check(0);
      if (d0 !== 'need_confirm') { stop(d0); return; }
      customConfirm('내보낸 이전 버전 데이터를 이 기기에서 정리(삭제)하시겠습니까?<br>방금 저장한 백업 파일이 있는지 확인해 주세요.', () => {
        const d1 = check(1);
        if (d1 !== 'need_confirm') { stop(d1); return; }
        customConfirm('<b>되돌릴 수 없습니다.</b><br>백업 파일이 없으면 이전 버전 데이터를 다시 볼 수 없습니다. 정말 정리할까요?', () => {
          const d2 = check(2);
          if (d2 !== 'proceed') { stop(d2); return; }
          try { localStorage.removeItem(AG.LEGACY_DB_KEY); } catch (e) {}
          if (readLegacyRaw() === null) { legacyExportedRaw = null; closeLegacyDialog(); showMsg('이전 버전 데이터를 정리했습니다.'); }
          else showMsg('이전 버전 데이터를 정리하지 못했습니다.');
          renderLegacyDataSection();
        });
      });
    }

    window.legacyExport = legacyExport;
    window.legacyImportStart = legacyImportStart;
    window.legacyCleanupStart = legacyCleanupStart;

    window.customConfirm = customConfirm;
    window.navigate = navigate;
    window.toggleExamPassage = toggleExamPassage;
    window.addEventListener('resize', () => {
      const c = document.getElementById('answer-lines');
      if (c && c.children.length) fitAnswerRowFonts(c);
    });
    window.examGroundingCta = examGroundingCta;
    window.toggleCsvUploadForm = toggleCsvUploadForm;
    window.cancelCsvUpload = cancelCsvUpload;
    window.processCsvUpload = processCsvUpload;
    window.toggleFcManager = toggleFcManager;
    window.toggleManualCardForm = toggleManualCardForm;
    window.cancelManualFlashcard = cancelManualFlashcard;
    window.addManualFlashcard = addManualFlashcard;
    window.renderFcList = renderFcList;
    window.toggleSelectAllFc = toggleSelectAllFc;
    window.updateSelectAllFcState = updateSelectAllFcState;
    window.removeBracketsFromSelected = removeBracketsFromSelected;
    window.deleteSelectedFc = deleteSelectedFc;
    window.editFc = editFc;
    window.deleteFc = deleteFc;
    window.flipCard = flipCard;
    window.checkFcClozeAnswers = checkFcClozeAnswers;
    window.rateCard = rateCard;
    window.getFcHint = getFcHint;
    window.getFcMnemonic = getFcMnemonic;
    window.setFcActiveInput = setFcActiveInput;
    window.fillFcWordChip = fillFcWordChip;
    window.askAITutor = askAITutor;
    
    window.renderOutlineList = renderOutlineList;
    window.toggleOutlineAdder = toggleOutlineAdder;
    window.cancelOutlineEdit = cancelOutlineEdit;
    window.saveOutline = saveOutline;
    window.editOutline = editOutline;
    window.deleteOutline = deleteOutline;
    window.startBlankQuiz = startBlankQuiz;
    window.closeBlankQuiz = closeBlankQuiz;
    window.generateBlankQuiz = generateBlankQuiz;
    window.checkBlankAnswers = checkBlankAnswers;
    window.rateOutline = rateOutline;
    window.generateOutlineWithAI = generateOutlineWithAI;
    window.fillWordChipOutline = fillWordChipOutline;
    window.generateParagraphFromOutline = generateParagraphFromOutline;

    window.updateExamQList = updateExamQList;
    window.previewQuestion = previewQuestion;
    window.toggleExamManager = toggleExamManager;
    window.editExamQ = editExamQ;
    window.deleteExamQ = deleteExamQ;
    window.saveExamEdit = saveExamEdit;
    window.cancelExamEdit = cancelExamEdit;
    window.handleExamRubricUpload = handleExamRubricUpload;
    window.syncRubricPreview = syncRubricPreview;
    window.startExam = startExam;
    wireExamFullscreenControls();
    window.submitExam = submitExam;
    window.performSubmitExam = performSubmitExam;
    window.changePage = changePage;
    window.retryExam = retryExam;
    window.scrollToExamSection = scrollToExamSection;
    window.retryFromLastExamResult = retryFromLastExamResult;
    window.saveLastExamWeaknessFlashcards = saveLastExamWeaknessFlashcards;
    window.explainLastExamDeductionWithAI = explainLastExamDeductionWithAI;
    window.runGroundedExamExplain = runGroundedExamExplain;
    window.retryGroundedRegradeSameAnswer = retryGroundedRegradeSameAnswer;
    window.navigateGroundingRelatedAdd = navigateGroundingRelatedAdd;
    window.openGroundingMaterialsDetailsUsed = openGroundingMaterialsDetailsUsed;
    window.openGroundingRelatedMaterialsHub = openGroundingRelatedMaterialsHub;
    window.focusGroundedExplainButton = focusGroundedExplainButton;
    window.groundedExplainOnlyFromActions = groundedExplainOnlyFromActions;
    window.toggleRubricMode = toggleRubricMode;
    window.renderHistoryTable = renderHistoryTable;

    window.searchLawDB = searchLawDB;
    window.compareConceptsWithAI = compareConceptsWithAI;
    window.processAIConvert = processAIConvert;
    window.handleFileDisplay = handleFileDisplay;
    window.toggleInputMode = toggleInputMode;
    window.cancelConvert = cancelConvert;
    window.saveConvertedData = saveConvertedData;
    window.removePreviewItem = removePreviewItem;
    
    window.exportDB = exportDB;
    window.exportFullBackup = exportFullBackup;
    window.importDB = importDB;
    window.doImportDB = doImportDB;
    window.resetDB = resetDB;
    
    window.getAppDB = getAppDB;
    window.setAppDB = setAppDB;

    window.viewHistory = viewHistory;
    window.analyzeStudyHistory = analyzeStudyHistory;
    window.renderDashboard = renderDashboard;
    window.renderDueFlashcards = renderDueFlashcards;

