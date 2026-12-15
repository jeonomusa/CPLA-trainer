# 빨간펜 6,000자 제한 보호 예외 최소 변경안 (작업 2.29)

- 상태: 설계안 제출. **PO 승인 전에는 `js/redpen.js`와 `scripts/release-check.mjs`를 수정하지 않는다.**
- 선택안: 대안 (가). `js/redpen.js`에 보호 예외를 두되, 요청 직전 길이 검사 한 곳만 추가한다.
- 관련 요구: 1.3, 8.12, 30.2, 30.3, 30.4, 30.5
- 이 문서를 쓰는 동안 코드·테스트·스크립트는 읽기만 했고 수정하지 않았다.
- 행 번호는 현재 작업 트리 기준이다. 확인하지 못한 것: `git diff --stat 7dd4c9a`가 보호 파일에서 변경을 보고하지 않았지만, 이 환경에서 터미널 출력이 에코와 섞여 확정하지 못했다. 구현 작업에서 `npm run check:release`로 다시 확인한다.

## 1. 조사 결과

### 1.1 문제를 6,000자로 자르는 지점과 요청 생성 지점

| 항목 | 위치 | 내용 |
|---|---|---|
| 절단 | `js/redpen.js:127` (`buildPayload`) | `question: String((record && record.question) \|\| "").slice(0, 6000)` |
| 요청 생성 | `js/redpen.js:464` (`fetchAnnotation`) | `fetch("/api/annotate-answer", …)`. 저장소의 `js/*.js` 전체에서 이 URL을 쓰는 곳은 이 한 줄뿐이다. |
| 한도 상수(참고) | `js/study-core.js:44` | `LIMITS.server.redpenClient.questionChars = 6000` |

**요청을 만드는 단일 지점이 있다.** `fetchAnnotation`(453~502행)이다. 모든 호출 경로가 여기로 모이므로 검사는 이 함수 한 곳에만 둔다.

### 1.2 첨삭 호출 경로

| # | 경로 | 진입 | 요청을 만드는 함수 | 요청 발생 |
|---|---|---|---|---|
| P1 | 빨간펜 탭 열기 | `index.html:679` `onclick="CPLARedPen.setTab('redpen')"` → `setTab`(411, 428행) → `openRedPen`(431, 450행) | `fetchAnnotation`(453) | 캐시와 진행 중 요청이 없을 때 1회 |
| P2 | 인쇄 버튼 | `index.html:686` `CPLARedPen.print()` → `printSheet`(599) → `setTab("redpen")`(601) → P1과 같은 경로 | `fetchAnnotation` | P1과 같다. 요청이 진행 중이면 `window.print()`를 부르지 않고 안내만 한다(604행) |
| P3 | 재시도 | 오류 영역의 `첨삭 다시 시도` 버튼(`redpen.js:361`) 또는 `CPLARedPen.retry()`(503) | `fetchAnnotation`(512행) | 캐시를 지우고 1회 |
| P4 | 결과 렌더 후 자동 호출 | `window.renderExamResult` 래퍼(629행) → `onResultRendered`(583) → `setTab("sheet")`(594) | 없음 | 없음. 성적표 탭만 열고 요청하지 않는다. |
| P5 | 세션 캐시 적중 | `openRedPen` 443행 | 없음 | 없음 |
| P6 | 진행 중 중복 | `openRedPen` 450행 `inFlightKey === key` | 없음 | 없음 |

- 요청을 만드는 코드는 1곳, 요청이 가능한 진입 경로는 3개(P1·P2·P3), 요청이 없는 경로는 3개(P4·P5·P6)이다. 총 6개 경로다.
- "다시 만들기"는 별도 기능이 없다. P3(재시도)가 그 역할이다.
- `app.js`는 `CPLARedPen`을 직접 부르지 않는다(`grep` 결과 0건). `redpen.js`가 `window.renderExamResult`를 감싸서 결과 렌더 뒤에 `onResultRendered`를 호출한다(`index.html:917`에서 `app.js`·`grading-pipeline.js`보다 뒤에 로드).
- 과거 기록 조회는 `viewHistory`(`app.js:1330`) → `renderExamResult` → 래퍼 → P4이다. 근거 재채점(`app.js:4085`)도 같은 P4를 지난다.

### 1.3 서버의 문제 길이 처리 (읽기 전용)

- `api/annotate-answer.js:93`: `truncateText(body?.question, MAX_QUESTION)`. `MAX_QUESTION = 6000`(34행).
- `api/_gemini.js:47~51`: 한도를 넘으면 앞 6,000자 뒤에 `"\n…[길이 제한으로 이후 생략]"`을 붙여 돌려준다.
- 즉 **서버는 6,000자 초과를 거부하지 않고 조용히 자른다.** 클라이언트가 이미 6,000자로 자르므로 서버의 이 분기는 지금 실행되지 않는다. 서버는 수정하지 않는다.

### 1.4 사유를 안내할 기존 UI

- 영역: `#result-redpen-view`(`index.html:848`). `render()`(367행)가 `statusHtml() + pagesHtml() + summaryHtml()`로 채운다.
- `statusHtml()`(350~366행)이 이미 로딩과 오류 박스(`.rp-status`)를 그린다. 스타일은 `css/app.css:129~132`에 있고 안내용 `.rp-status-info`가 이미 정의되어 있다(현재는 기록이 없을 때 `render()` 369~373행에서 쓴다).
- escape: 문구는 `esc()`(`M.escapeHtml`, `redpen-matcher.js:135`)를 거쳐 문자열 연결로 `innerHTML`에 들어간다. 새 안내도 같은 `esc()`를 거친다.
- 인쇄 시 `#result-redpen-view .rp-status`는 숨겨진다(`css/app.css:249`).

### 1.5 보호 파일 검사와 영향받는 테스트

- `scripts/release-check.mjs`
  - 13~29행 `PROTECTED` 14개. `js/redpen.js`는 20행.
  - 70~77행 검사: `git diff --name-only 7dd4c9a -- <14개>`가 비어 있어야 하고, `git ls-files`로 14개가 모두 추적되는지도 본다. 허용 목록 구조는 **없다**(전부 0줄 검사).
  - 141~ 행: `scripts/*.test.mjs`가 모두 `package.json`의 `test`에 등록되어야 한다.
- `redpen.js`를 읽는 기존 테스트
  - `scripts/phase2-1-limits.test.mjs:61~66`: 정규식 `question:\s*String\(\(record && record\.question\) \|\| ""\)\.slice\(0,\s*(\d+)\)`로 127행의 절단 길이를 읽어 `LIMITS`와 비교한다. **127행을 지우거나 바꾸면 이 테스트가 실패한다.**
  - `scripts/redpen.test.mjs:247~289, 291~`: `redpen.js`를 vm으로 읽어 화면 HTML을 검사한다. 이 테스트의 기록에는 `question`이 없어 `""`로 처리되므로 새 검사에 걸리지 않는다. 영향 없음.
  - `phase2-1-linkage.test.mjs`는 `composeQuestionText`의 `redpenLimited`만 검증하고 `redpen.js`를 읽지 않는다.

### 1.6 `study-adapter.js`의 `redpenLimited`·`LIMITS` 재사용 가능성

- `composeQuestionText`(`study-adapter.js:328~`)는 합성 문제 길이가 6,000자를 넘고 8,000자 이하이면 `redpenLimited = true`와 `redpenMessage`를 돌려준다. 한도는 `CPLAStudyCore.LIMITS.server.redpenClient.questionChars`에서 읽고 없으면 6000이다.
- **그 결과(`redpenLimited`)는 `redpen.js`까지 전달되지 않는다.** 결과는 `startExam` 지역 변수 `qc`에만 있고(`app.js:2739~2749`), `examState`와 기록에는 `qc.text`(합성 문제)만 저장된다.
- `redpen.js`는 `record.question`의 길이만 알면 되므로 `redpenLimited` 플래그는 쓰지 않는다. 대신 같은 한도 상수를 읽는다.
  - `window.CPLAStudyCore`는 `study-core.js`가 설정한다(`study-core.js:920`). `index.html`에서 `study-core.js`(909행)는 `redpen.js`(917행)보다 먼저 로드된다. 접근 가능하다.
  - 단위 테스트의 vm에는 `CPLAStudyCore`가 없으므로 6000을 기본값으로 쓴다.
- 안내 문구는 `study-adapter.js`의 `redpenMessage`와 같은 취지(첨삭 한도 초과, 채점은 정상)로 맞춘다. 요구 30.4는 "채점에는 전체 문제가 쓰였다"는 사실도 안내하라고 하므로 그 문장을 넣는다.

### 1.7 문제 길이의 기준

- 기준은 합성 문제이다. `startExam`이 공통 지문과 본문을 합쳐 `examState.question`에 넣고(`app.js:2735~2751`), 채점 요청(`app.js:3677`)과 저장 기록(`app.js:3704`, `question: examState.question`)이 같은 값을 쓴다.
- `redpen.js`가 읽는 `record.question`은 그 저장된 합성 문제이다. 따라서 검사는 `record.question.length`로 하면 응시 화면·채점 요청과 같은 기준이 된다.
- 길이는 JS 문자열 `.length`(UTF-16 코드 단위)이다. 서버 `truncateText`와 `composeQuestionText`도 같은 방식이다.

## 2. 변경 예정 함수와 예상 diff

### 2.1 `js/redpen.js` (삭제 0줄, 추가 약 14줄)

| 함수 | 변경 | 현재 행 범위(변경 전 기준) |
|---|---|---|
| `limitNotice` (신규) | 문제 길이가 한도를 넘으면 안내 문구, 아니면 `""`를 돌려준다 | 100행 뒤(101행 `buildPayload` 앞)에 삽입, +11줄 |
| `statusHtml` | 로딩 분기 뒤, 오류 분기 앞에 안내 박스 반환 2줄 추가 | 356행 뒤(357행 앞)에 삽입, +2줄 |
| `fetchAnnotation` | 요청 직전 한 곳에서 검사하고 차단 | 456행 `if (!record \|\| !pages) return;` 뒤에 삽입, +1줄 |
| `buildPayload` | **변경 없음** (127행 절단 유지) | - |

### 2.2 예상 diff

```diff
@@ -100,0 +101,11 @@
+  /** 문제가 첨삭 한도를 넘으면 안내 문구를, 아니면 ""를 돌려준다(요구 30). 한도는 study-core LIMITS와 같은 값. */
+  function limitNotice(record) {
+    var c = window.CPLAStudyCore;
+    var lim = c && c.LIMITS && c.LIMITS.server && c.LIMITS.server.redpenClient;
+    var max = (lim && lim.questionChars) || 6000;
+    var len = String((record && record.question) || "").length;
+    if (len <= max) return "";
+    return "문제가 " + len.toLocaleString() + "자로 빨간펜 첨삭 한도(" + max.toLocaleString() + "자)를 넘어 첨삭을 제공하지 않습니다. 채점에는 전체 문제가 사용되었으며 채점 결과는 정상입니다.";
+  }
+
@@ -356,0 +368,2 @@
+    var notice = limitNotice(state.record);
+    if (notice) return '<div class="rp-status rp-status-info"><span>' + esc(notice) + "</span></div>";
@@ -456,0 +470,1 @@
+    if (limitNotice(record)) { render(); return; } // 요청 직전 단일 지점. 안내는 statusHtml()이 그린다.
```

- 합계: 추가 14줄(빈 줄 1줄 포함), 삭제 0줄, 3개 hunk.
- `index.html:917`의 `redpen.js?v=20261215g`도 새 값으로 올린다(요구 19.10). 이 파일은 보호 대상이 아니다.

### 2.3 절단 코드(`.slice(0, 6000)`, 127행) 처리 방침: **남긴다**

- 변경 후 `fetchAnnotation`은 문제가 6,000자 이하일 때만 `buildPayload`에 도달하므로 이 `.slice`는 실행돼도 아무것도 자르지 않는 코드가 된다(동작 영향 0).
- 남기는 이유
  1. `phase2-1-limits.test.mjs:62`가 이 줄의 정확한 모양을 정규식으로 읽는다. 지우면 테스트가 실패하고, 테스트를 고쳐야 한다(승인 범위 확대).
  2. 삭제 0줄이면 "기존 줄은 하나도 바뀌지 않았다"를 diff 한 줄 요약(`git diff --numstat`의 삭제 0)으로 검증할 수 있다. 첨삭 알고리즘·프롬프트·매칭·점수 산정을 건드리지 않았다는 근거가 된다.
  3. 새 검사가 어떤 이유로 우회되더라도 서버로 6,000자를 넘는 문제가 나가지 않는 안전망으로 남는다.
- 지울 때의 영향: 위 1~3이 모두 사라진다. 이득은 코드 1줄 감소뿐이므로 지우지 않는다.

## 3. 경로별 차단·안내 동작

| # | 경로 | 6,000자 이하 | 6,001자 이상 |
|---|---|---|---|
| P1 | 탭 열기 | 기존과 같이 `fetchAnnotation` → 요청 1회 | `fetchAnnotation` 입구에서 `render()` 후 반환. 요청 없음. 탭에는 `rp-status-info` 박스로 사유를 보이고 답안지 본문은 첨삭 없이 그린다. `state.loading`은 `false`로 유지된다 |
| P2 | 인쇄 | 기존과 같다 | `setTab("redpen")`이 P1과 같이 차단된다. `loading`이 아니므로 `window.print()`는 호출된다(§7.1) |
| P3 | 재시도 | 기존과 같다 | `retry()`가 `fetchAnnotation`을 호출하고 같은 입구에서 차단된다. 오류 상태가 아니므로 `첨삭 다시 시도` 버튼은 화면에 나오지 않는다 |
| P4 | 결과 렌더 후 | 요청 없음 | 요청 없음. 성적표 탭 표시는 기존과 같다 |
| P5 | 캐시 적중 | 요청 없음 | 요청 없음. 단 캐시 적중 시에는 검사에 도달하지 않는다(§7.2) |
| P6 | 진행 중 중복 | 요청 없음 | 요청 없음 |

- 검사는 `fetchAnnotation`에만 둔다. 안내 문구는 `statusHtml()`이 `state.record`에서 매번 계산하므로 `state`에 필드를 추가하지 않고, `onResultRendered`의 초기화 코드도 바꾸지 않는다.
- 응시(`startExam`), AI 채점(`gradeAnswerViaServer`), 결과 조회(`renderExamResult`, `viewHistory`)는 `redpen.js`를 호출하지 않으며 이 변경으로 코드가 바뀌지 않는다. 래퍼가 `onResultRendered`를 부르는 흐름도 그대로다.

## 4. 6,000자 이하에서 변경 전과 완전히 같다는 근거

1. 새 분기의 조건은 `record.question`의 길이 하나뿐이다. `len <= max`이면 `limitNotice`가 `""`를 돌려주고 두 호출처(`statusHtml`, `fetchAnnotation`)는 그 값이 거짓이므로 이전과 같은 코드로 진행한다.
2. 기존 코드 줄은 하나도 지우거나 바꾸지 않는다(삭제 0줄). `buildPayload`·`openRedPen`·`retry`·`render`·`pagesHtml`·`summaryHtml` 및 `fetch` 호출 인자는 그대로다. 따라서 payload는 바이트 단위로 같다.
3. `limitNotice`는 읽기만 하고 `state`를 바꾸지 않으며 예외를 던질 경로가 없다. `window.CPLAStudyCore`가 없거나 `LIMITS` 구조가 달라도 `&&` 연쇄와 `|| 6000`으로 6000을 쓴다.
4. 회귀 테스트가 기준 커밋 `7dd4c9a`의 `redpen.js`와 변경 후 파일을 같은 입력으로 실행해 요청 본문 문자열이 같은지 비교한다(§5).
5. 첨삭 알고리즘(`redpen-matcher.js`), 서버(`annotate-answer.js`, `_annotate.js`), 프롬프트는 수정하지 않는다.

## 5. 회귀 테스트 계획

- 새 파일: `scripts/phase2-1-redpen-guard.test.mjs`
- 등록: `package.json`의 `scripts.test` 끝에 ` scripts/phase2-1-redpen-guard.test.mjs`를 붙인다(`release-check`의 미등록 검사가 요구한다).
- 방식: `redpen.test.mjs:247~289`와 같이 `js/sheet-layout.js`, `js/redpen-matcher.js`, `js/redpen.js`를 vm에서 읽고 최소 DOM 스텁을 쓴다. sandbox에 **테스트 안에서만** 모의 `fetch`를 주입해 호출 횟수와 본문을 기록한다. 앱 코드는 `fetch`를 가로채거나 감싸지 않는다. 기준 비교용 파일은 `git show 7dd4c9a:js/redpen.js`로 읽는다(`release-check`와 같은 git 전제).
- 난수 입력은 `scripts/helpers/prop.mjs`의 `forAll`, `int`를 쓴다.

| 테스트 | 내용 |
|---|---|
| T1 6,000자 이하 | 길이 0, 1, 5,999와 `forAll`로 만든 임의 길이(한글·이모지·따옴표 포함)에서 `fetch` 1회. 본문(JSON 문자열)이 기준 커밋 버전의 본문과 완전히 같다 |
| T2 정확히 6,000자 | `fetch` 1회. 본문의 `question` 길이가 6,000 |
| T3 6,001자 이상 | 6,001, 7,999, 8,000자에서 `fetch` 0회. `root.innerHTML`에 길이 숫자(쉼표 유무 무관), 한도 숫자, "채점에는 전체 문제"가 있고, `rp-retry-btn`이 없고, `api._state.loading === false`이며, 인쇄 버튼이 비활성이 아니다 |
| T4 우회 경로 | 6,001자에서 `api.print()`, `api.retry()`, `api.setTab("redpen")`를 각각 호출해도 `fetch` 0회, 예외 없음. `print()`는 모의 `window.print`가 1회 불린다 |
| T5 escape | 문제에 `<script>`가 포함된 6,001자 기록에서 `root.innerHTML`에 `<script`가 없다 |
| T6 응시·채점·조회 무영향 | sandbox에 모의 원본 `window.renderExamResult`를 두고 로드한다. 래퍼가 원본을 같은 인자로 1회 호출하고 반환값을 그대로 돌려주며, 6,001자 기록에서도 예외 없이 성적표 탭 상태(요청 0회)가 된다 |
| T7 변경 범위 | `git diff --numstat 7dd4c9a -- js/redpen.js`의 삭제가 0이고 추가가 30 이하이다. `fetch("/api/annotate-answer"`는 파일에서 1곳뿐이다. 127행 절단 줄이 남아 있다 |
| T8 한도 출처 | `CPLAStudyCore`가 없으면 6000을 쓰고, `LIMITS.server.redpenClient.questionChars`가 있으면 그 값을 쓴다(6,000과 같은 값만 주입) |

- 기존 테스트 영향: `phase2-1-limits.test.mjs`(127행 유지로 통과), `redpen.test.mjs`(기록에 `question`이 없어 통과), 나머지는 `redpen.js`를 읽지 않는다.
- 위 테스트는 구현 작업에서 작성한다. 이 작업(2.29)에서는 작성하지 않았다.

## 6. 릴리스 점검의 제한적 예외 처리

### 6.1 후보 비교

| 후보 | 방식 | 장점 | 단점 |
|---|---|---|---|
| A (추천) | `js/redpen.js` 한 파일에 대해 `git diff -U0 7dd4c9a`의 `@@` 이후 본문의 sha256을 승인 값과 비교. 나머지 13개는 기존과 같이 0줄 검사 | 승인된 diff와 한 글자라도 다르면 실패. hunk 헤더(위치)까지 해시에 포함되어 같은 줄을 다른 위치로 옮겨도 실패. 새 파일 없음 | 승인 diff를 바꾸면 해시도 바꿔야 한다(해시를 같이 바꾸면 통과하므로 `release-check.mjs` 변경은 PO 검토 대상) |
| B | 승인 패치를 `scripts/approved/…patch`로 저장해 `git diff` 출력과 줄 단위로 비교 | 승인 내용을 눈으로 확인 가능 | 새 파일 추가. 비교 코드가 더 길다. 패치와 diff 모두 줄 번호에 의존 |
| C | 변경 후 `js/redpen.js` 전체 파일 해시를 승인 값과 비교 | 가장 간단 | 기준 커밋 대비 어떤 diff인지 모른다. 줄바꿈 설정(`autocrlf`)에 따라 해시가 달라질 수 있다 |
| 제외 | 허용 hunk의 행 범위만 허용 | - | 범위 안의 임의 수정이 통과하므로 **채택하지 않는다** |

- `PROTECTED`에서 `js/redpen.js`를 빼는 방식은 금지 사항이므로 후보에 넣지 않았다. A에서도 14개 목록은 유지하고(추적 확인 포함) 해시 검사만 `redpen.js`에 대해 달리 적용한다.

### 6.2 추천: A. `scripts/release-check.mjs` 변경 예정(변경 전 행 기준, 추가 약 12줄, 교체 2줄)

| 위치 | 변경 |
|---|---|
| 5행 앞 | `import { createHash } from "node:crypto";` 추가(+1) |
| 29행(`PROTECTED` 닫는 `];`) 뒤 | `REDPEN_EXCEPTION` 상수와 한 줄 주석 추가(+2) |
| 70행 | 검사 이름의 개수를 `PROTECTED.length - 1`로 교체(±1) |
| 71행 | `git diff --name-only` 대상에서 `REDPEN_EXCEPTION.file`을 제외해 13개만 0줄 검사(±1) |
| 77행 뒤 | `js/redpen.js` 승인 diff 검사 신규(+7) |

```diff
@@ -4,0 +5,1 @@
+import { createHash } from "node:crypto";
@@ -29,0 +31,2 @@
+// 작업 2.29: js/redpen.js 한 파일만, 승인된 diff와 정확히 같을 때 통과한다. sha256은 `git diff -U0 7dd4c9a -- js/redpen.js`의 첫 @@ 이후 본문이다.
+const REDPEN_EXCEPTION = { file: "js/redpen.js", sha256: "<구현 시 계산한 값>" };
@@ -70,2 +73,2 @@
-check("보호 대상 파일 " + PROTECTED.length + "개가 " + BASE + "와 같다", () => {
-  const r = git(["diff", "--name-only", BASE, "--", ...PROTECTED]);
+check("보호 대상 파일 " + (PROTECTED.length - 1) + "개가 " + BASE + "와 같다", () => {
+  const r = git(["diff", "--name-only", BASE, "--", ...PROTECTED.filter((f) => f !== REDPEN_EXCEPTION.file)]);
@@ -77,0 +81,7 @@
+check("js/redpen.js 변경이 승인된 diff(작업 2.29)와 같다", () => {
+  const d = git(["diff", "-U0", "--no-color", "--no-ext-diff", BASE, "--", REDPEN_EXCEPTION.file]).out.replace(/\r/g, "");
+  const body = d.slice(Math.max(0, d.indexOf("\n@@") + 1));
+  const got = createHash("sha256").update(body).digest("hex");
+  return got === REDPEN_EXCEPTION.sha256 ? [] : ["승인되지 않은 js/redpen.js 변경(해시 " + got.slice(0, 12) + ")"];
+});
```

- 해시 계산: 구현 작업에서 승인된 패치를 `redpen.js`에 적용한 뒤, 위 검사와 같은 식(`git diff -U0 --no-color --no-ext-diff 7dd4c9a -- js/redpen.js`에서 첫 `@@` 이후 본문, `\r` 제거, sha256)으로 한 번 계산해 상수에 넣는다. 계산 결과는 PO 보고에 첨부한다.
- 변경이 없으면(승인 패치를 되돌리면) 본문이 빈 문자열이라 해시가 달라서 실패한다. 의도한 동작이다. 요구 30이 구현되지 않은 상태를 릴리스로 내보내지 않는다.
- 같은 파일의 `fetch`·절단 검사 등 기존 검사(`FUNCTIONS`, 비밀 키 검사 등)는 바꾸지 않는다.

### 6.3 예외가 승인된 변경만 통과시키는지 검증

작업 트리를 건드리지 않도록 저장소 폴더를 임시 위치로 복사해 거기서 실행한다(`ROOT`가 스크립트 위치에서 정해지므로 복사본을 검사한다).

| # | 복사본에서 한 일 | 기대 결과 |
|---|---|---|
| N0 | 변경 없음 | 전체 통과 |
| N1 | `redpen.js`의 승인 줄과 무관한 다른 줄 1글자 수정 | `js/redpen.js 변경이 승인된 diff…` 실패 |
| N2 | 승인된 추가 줄(예: `limitNotice`의 `|| 6000`) 1글자 수정 | 같은 검사 실패 |
| N3 | 승인된 추가 줄을 다른 위치로 이동 | 같은 검사 실패(hunk 위치가 해시에 포함) |
| N4 | `fetchAnnotation`의 검사 줄 삭제(승인 패치 일부 제거) | 같은 검사 실패 |
| N5 | `redpen-matcher.js`(다른 보호 파일) 1글자 수정 | `보호 대상 파일 13개…` 실패 |
| N6 | 같은 `release-check.mjs`의 `sha256`을 바꿔 통과시키려는 시도 | 통과하지만 `release-check.mjs` 변경은 PO가 diff로 검토한다(§8 승인 항목, 한계) |

- N1~N5는 구현 작업에서 실행하고 결과를 보고서에 붙인다.

## 7. 위험과 한계

1. **인쇄**: `인쇄` 버튼은 `state.loading`이 `false`이면 항상 활성이다. 6,001자 이상 기록에서 인쇄하면 첨삭 없는 답안지(채점 감점 요약 포함)가 출력된다. 사유 박스는 `@media print`에서 숨겨진다(`app.css:249`). 첨삭이 실패했을 때와 같은 현재 동작이다. 대안으로 `syncPrintButton`(403~408행)에서 초과 기록의 버튼을 비활성화할 수 있지만(+1줄, 승인 diff가 커짐) 이번 안에는 넣지 않았다. PO 결정 항목이다.
2. **캐시**: `state.cache`는 메모리(탭 새로고침 시 사라짐)이고 키(`cacheKey`, 87행~)에 문제가 포함되지 않는다. 같은 세션에서 답안·점수·평가요약이 완전히 같고 문제만 6,000자를 넘는 기록이 있으면 `openRedPen`의 캐시 적중(443행)이 검사보다 먼저 일어나 첨삭이 보일 수 있다. 검사를 `fetchAnnotation` 한 곳에 두는 원칙을 지키기 위해 두 번째 검사는 넣지 않는다. 같은 답안·같은 평가가 다른 문제에 붙을 가능성은 현실적으로 거의 없고, "동일 조건 다시 풀기"는 같은 문제를 쓴다. 기존 동작이다.
3. **이미 저장된 기록**: 성적표 조회(`viewHistory` → `renderExamResult`)는 `redpen.js` 요청과 무관하므로 영향이 없다. 현재 `redpen.js`는 첨삭 결과를 기록에 저장하지 않는다(메모리 캐시뿐). 단 6,001~8,000자 문제로 채점된 과거 기록은 이전에는 앞 6,000자로 자른 첨삭이 만들어졌고, 변경 후에는 안내만 나온다. 이것이 요구 30이 의도한 변화이다.
4. **"다시 첨삭"**: 6,001자 이상 기록에서는 재시도해도 같은 안내가 나온다. 저장된 문제는 고칠 수 없으므로 사용자가 풀 방법이 없다. 한도 상향이나 입력 한도 개선(설계서의 R2)은 이 안의 범위가 아니다.
5. **한도 값 위치**: 6,000이 `redpen.js`에 두 번(127행 절단, `limitNotice`의 기본값), `study-core.js`와 `annotate-answer.js`에 한 번씩 있다. `phase2-1-limits.test.mjs`가 127행과 `LIMITS`와 서버 상수를 맞춘다. 기본값 6000은 `CPLAStudyCore`가 로드되지 않을 때만 쓰이며 T8이 값 일치를 확인한다.
6. **서버 직접 호출**: 서버는 6,000자 초과를 거부하지 않고 자른다. 이 안은 화면 경로만 막는다. 서버는 수정하지 않는다.
7. **스펙 문구 충돌**: 요구 30.1("보호 대상 파일을 바꾸지 않고…")과 설계서 139행·579행("redpen.js 무변경")은 이 안과 맞지 않는다. 승인 시 문구를 "승인된 최소 변경 1건을 제외하고 바꾸지 않는다"로 고치는 별도 작업이 필요하다. 이 작업에서는 고치지 않았다.
8. **후속 작업과의 관계**: 작업 5.12(`annotateDecision`)가 `app.js` 쪽에서도 첨삭 실행 여부를 판단한다. 그 경우에도 `redpen.js`의 이 검사는 마지막 안전망으로 남는다. 5.12 구현 시 두 곳의 안내 문구가 갈라지지 않게 같은 문구를 쓴다.
9. **숫자 표기**: `toLocaleString()`은 실행 환경 로케일에 따라 쉼표가 달라질 수 있다. `study-adapter.js`도 같은 방식을 쓴다. 테스트는 쉼표 유무와 무관하게 비교한다.

## 8. PO 승인 요청 항목

승인하면 아래를 **별도 작업**으로 구현한다(번호는 PO 지정).

1. `js/redpen.js`에 §2.2의 diff(추가 14줄, 삭제 0줄, 3개 hunk)를 적용한다. `.slice(0, 6000)`은 남긴다.
2. `index.html`의 `redpen.js?v=` 값을 올린다.
3. `scripts/release-check.mjs`에 후보 A(승인 diff 해시)를 적용한다(§6.2). 나머지 13개 보호 파일은 기존과 같이 0줄 검사한다. 해시 값은 구현 후 PO에게 보고한다.
4. `scripts/phase2-1-redpen-guard.test.mjs`를 추가하고 `package.json`에 등록한다(§5).
5. §6.3의 N0~N5 검증을 복사본에서 실행하고 결과를 보고한다.
6. 요구 30.1, 설계서 139·579행의 "무변경" 문구를 "승인된 최소 변경 1건 제외"로 고친다.
7. PO 결정 사항
   - (a) 초과 기록에서 인쇄 버튼을 그대로 둘지(추천: 그대로 둠, 이번 안에 포함) 비활성화할지(+1줄, 추가 승인).
   - (b) 후보 A 외에 B를 원하는지(추천: A).
   - (c) 안내 문구(§2.2의 `limitNotice`)를 그대로 쓸지.

**승인 전에는 `js/redpen.js`와 `scripts/release-check.mjs`를 수정하지 않는다.**

## 9. 구현 결과 (작업 2.32)

- `js/redpen.js`: `git diff -U0 7dd4c9a -- js/redpen.js` 기준 추가 13줄, 삭제 0줄, hunk 3개. `.slice(0, 6000)`(127행)은 그대로다.
- 제안서 §2.2와 다른 점: `limitNotice` 문구에 "공통 지문과 본문을 합친 길이"와 "이 답안은"을 넣었고, 마지막 문장을 "채점과 결과는 정상입니다"로 했다. 코드 구조와 위치는 같다.
- `scripts/release-check.mjs`: 후보 A. 새 검사를 늘리지 않고 기존 첫 검사("보호 대상 파일 14개")에서 `js/redpen.js`를 제외한 13개는 0줄 검사, `js/redpen.js`는 diff 본문(첫 `@@` 이후, `\r` 제거) sha256 비교로 처리한다. 검사 수는 8건 그대로다.
- 승인 해시: `a1789f354265d97c3e3319feecd5a5d4a18da0017126ff4d56856d998bd9ed3b`
- 실제 diff 본문(해시 대상):

```diff
@@ -100,0 +101,10 @@
+  /** 문제가 첨삭 한도를 넘으면 안내 문구를, 아니면 ""를 돌려준다(요구 30). 한도는 study-core LIMITS와 같은 값. */
+  function limitNotice(record) {
+    var c = window.CPLAStudyCore;
+    var lim = c && c.LIMITS && c.LIMITS.server && c.LIMITS.server.redpenClient;
+    var max = (lim && lim.questionChars) || 6000;
+    var len = String((record && record.question) || "").length;
+    if (len <= max) return "";
+    return "문제(공통 지문과 본문을 합친 길이)가 " + len.toLocaleString() + "자로 빨간펜 첨삭 한도(" + max.toLocaleString() + "자)를 넘어 이 답안은 첨삭을 제공하지 않습니다. 채점에는 전체 문제가 사용되었으며 채점과 결과는 정상입니다.";
+  }
+
@@ -356,0 +367,2 @@
+    var notice = limitNotice(state.record);
+    if (notice) return '<div class="rp-status rp-status-info"><span>' + esc(notice) + "</span></div>";
@@ -456,0 +469 @@
+    if (limitNotice(record)) { render(); return; } // 요청 직전 단일 지점. 안내는 statusHtml()이 그린다.
```

- 알려진 한계: 해시는 hunk 위치를 포함하므로 `git diff`의 hunk 분할 방식(`diff.algorithm` 등 설정)이 바뀌면 같은 내용도 실패할 수 있다. 이 경우 `redpen.js`를 바꾸지 말고 설정을 확인한다.
- 알려진 한계: `retry()`는 기존 코드대로 `fetchAnnotation` 호출 전에 캐시를 지운다. 6,001자 이상 기록에서는 오류 상태가 없어 재시도 버튼이 나오지 않으므로 화면에서는 닿지 않는 경로다.
