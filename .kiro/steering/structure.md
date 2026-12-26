---
inclusion: auto
name: project-structure
description: CPLA TRAINER의 디렉터리와 파일별 역할, 모듈 연결 방식, 스크립트 로드 순서. 코드 수정·기능 추가·버그 수정·파일 위치 확인 등 소스 코드를 다루는 작업에 사용한다.
---

# 프로젝트 구조 (커밋 7dd4c9a)

여기 없는 파일이나 기능은 있다고 가정하지 않는다. 파일이 추가·삭제되면 이 문서도 고친다.

## 디렉터리
- `index.html`: 화면 전체와 스크립트 로드 순서. 페이지 영역은 `page-dashboard`, `page-library`, `page-flashcard`, `page-blank`, `page-lawdb`, `page-exam`, `page-result`, `page-settings`.
- `css/app.css`: 전체 스타일, 빨간펜 인쇄(`@media print`) 규격.
- `js/`: 브라우저 코드. `api/`: 서버리스 함수(`_` 접두 파일은 공용 모듈). `scripts/`: 테스트와 보조 스크립트.

## 앱 본체·저장
- `js/app.js`: 앱 DB, 화면 이동, 대시보드, 플래시카드, 개요, 모의고사 응시(`startExam`, `submitExam`, 7단계 회차 목록 `renderExamTree`·학습자료실에서 오는 `window.openExamRound`), 결과·등급 표시, 백업, AI 호출 래퍼(`gradeAnswerViaServer`, `processAiConvertViaServer`). `window.getAppDB`·`setAppDB`·`saveAppDB`로 다른 모듈에 DB를 연다.
- `js/firebase.js`: Google 로그인, Firestore 동기화, 용량 추정, `window.CPLACloudStatus`.
- `js/storage-split.js`(2D·2E): 응시 기록 분할·조립 순수 규칙(기록 문서 `users/{uid}/attempts/{attemptId}`, 월 색인 `attemptIndex/{YYYY-MM}`, 통합 조회 `mergeHistory`)과 학습자료 회차 분할·조립(`splitLibrary`·`joinLibrary`·`planRoundWrite`).
- `js/attempt-store.js`(2D): 응시 기록 저장소. 계정별 IndexedDB 사본 → Firestore 트랜잭션. 환경 플래그(QA만 켬). `window.CPLAAttemptStore`.
- `js/library-store.js`(2E): 학습자료 회차 저장소(회차 상세 `users/{uid}/rounds/{roundKey}`, 색인 `libraryIndex/{roundKey}`, `roundKey = materialId~roundId`). 메모리 앱 DB에 분리 자료를 합치고(`mergeInto`), 본문서에는 뺀 값만 준다(`legacyView`, `app.js`의 `getAppDB`). 학습자료실은 합친 뷰(`window.getAppDBLive`)를 쓴다. 환경 플래그(QA만 켬). `window.CPLALibraryStore`.
- `js/data-reset.js`(2F-2): 이 기기 초기화·클라우드 포함 전체 초기화·선택형 기존 데이터 이전. 순수 판단(삭제 계획, 재개 판정, 이전 계획)과 실행 흐름(`create`), Firestore 연결(`firestoreAdapter`). 환경 플래그(QA만 켬). 실행 인스턴스는 `app.js`가 만들어 `window.CPLAResetRunner`로 열고, `firebase.js`가 연결을 넘긴다. 세부 설계·검증 절차는 로컬 문서.
- `js/config.js`: pdf.js 워커 주소.

## 학습자료실
- `js/study-library.js`: 화면과 4단계 등록 마법사. 앱 DB의 `studyMaterials`, `studyRounds`를 읽고 쓴다.
- `js/study-core.js`: 순수 규칙(용량 한도, 해시 중복 방지, 회차 범위, 상태 문구). 6단계: 응시 기록 분류·집계(`attemptKindOf`·`groupRecords`·`regularStats`).
- `js/exam-session.js`: 응시 세션 순수 규칙(임시 저장 모양·복원 판단, 저장 실패 결과 보존, 빨간펜 실행 판단). 6단계: 응시 방식·타이머(`remainingSeconds`·`pauseTimer`), 권장 분량·기본 시간, 회차 채점 상태(`nextGradingPlan`·`applyGradingResult`), 종합 참고 점수(`compositeScore`). 7단계: 점수 표시 문구(`aiScoreText`·`maxScoreText`·`compositeText`), 응시 화면 문제 나누기(`splitExamQuestion`). `window.CPLAExamSession`.
- `js/study-structure.js`(4단계): 회차·문항·물음 계층의 순수 규칙. 물음 후보 제안(`proposeStructure`), 범위 참조(`makeRangeRef`·`resolveRangeRef`·`shiftRanges`), 구조 재검증(`revalidateStructure`), 모의고사 트리(`buildExamTree`), 5단계 범위 해석(`resolveScope`·`resolveRoundPassage`). `window.CPLAStudyStructure`.
- `js/study-idb.js`: IndexedDB 저장소(계정별 DB 이름).
- `js/study-adapter.js`: 학습자료를 채점 요청의 `rubric` 문자열로 조합. 28,000자를 넘으면 자르지 않고 초과로 알린다. 5단계: 응시 범위(문항·물음)별 구성(`composeForScope`), 회차 강사 자료 적용 범위(`scopeMap`), 교차 문항 지문, 요청 길이 사전 검사(`checkRequestLimits`), 누락 자료(`missingMaterials`).
- `js/rubric-verify.js`: 배점표 숫자를 코드로 검증.

## PDF 추출
- `js/pdf-extract.js`(브라우저)와 `api/_anchor.js`(서버)는 같은 동작의 두 구현이다. 테스트가 결과 일치를 검사한다.
- `api/process-ai-convert.js`: `mode`별 처리(`exam`, `flashcard`, `detect_rounds`, `extract_boundaries`, `extract_rubric_structure`, `analyze_visual_page`).

## AI 채점 엔진
- `api/precheck.js`(`?track=rubric|law` 사전 검증), `api/grade-answer.js`(최종 채점), `api/exam-grounded-explain.js`(근거 해설).
- 공용: `_gemini.js`(호출·폴백), `_grounding.js`(근거 인용 검증), `_grounding_log.js`(관측 로그), `_law_mcp.js`(법제처 MCP), `_subject.js`(과목 분류).
- `js/grading-pipeline.js`: 브라우저의 2단계 호출 조율과 사전 검증 리포트 표시. 과목 판별이 `_subject.js`와 중복되어 있다.

## 빨간펜·답안지
- `api/annotate-answer.js`(엔드포인트), `api/_annotate.js`(검증·개수 제한), `js/redpen-matcher.js`(원문 위치 매칭), `js/redpen.js`(뷰어).
- `js/sheet-layout.js`: 22줄 × 40자 규격. 시험 작성 화면과 빨간펜이 함께 쓴다.

## 그 밖의 API
`ai-tutor`, `fc-assist`(`?mode=hint|mnemonic`), `compare-concepts`, `generate-outline`, `generate-paragraph`, `analyze-study-history`, `search-law`.

## 테스트 (`scripts/`)
`grounding.test.mjs`, `redpen.test.mjs`, `study-library.test.mjs`, `study-library-phase2.test.mjs`와 Phase 2.1의 `phase2-1-*.test.mjs`(목록은 `package.json`의 `test`, 5단계는 `phase2-1-scope.test.mjs`, 6단계는 `phase2-1-round.test.mjs`, 7단계는 `phase2-1-ui.test.mjs`). 브라우저 배포 파일을 `vm`으로 그대로 읽어 검증한다. 보조: `aggregate-grounding-log.mjs`.

## 스크립트 로드 순서
`config` → `sheet-layout` → `pdf-extract` → `rubric-verify` → `study-core` → `study-structure` → `storage-split` → `study-idb` → `study-adapter` → `exam-session` → `account-guard` → `attempt-store` → `library-store` → `data-reset` → `app` → `grading-pipeline` → `study-library` → `redpen-matcher` → `redpen` → `firebase`(모듈). 순서를 바꾸면 전역 객체 참조가 깨질 수 있다.
