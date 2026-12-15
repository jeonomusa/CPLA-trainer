---
inclusion: always
---

# 개발 규칙

## 작업 방식
- 실제 코드를 읽고 분석한 뒤 구현한다. 신규 기능은 별도 브랜치에서 작업한다.
- 작업 범위와 관련 없는 리팩터링을 하지 않는다.
- 구현 전에 `npm test`로 기준선(152개 통과)을 확인하고, 구현 후 다시 실행해 회귀를 확인한다.
- 새 테스트 파일은 `package.json`의 `test` 스크립트에 추가해야 실행된다. 추가하지 않으면 통과한 것으로 착각한다.
- 기존 테스트를 삭제하거나 통과 기준(기대값, 허용 오차)을 완화하지 않는다. 동작이 바뀌어 기대값을 바꿔야 하면 이유를 설명하고 승인을 받는다.
- 검증하지 않은 작업을 완료했다고 보고하지 않는다.

## A. 절대 보호 대상 (사용자 승인 없이 변경 금지)
- **AI 채점 알고리즘·프롬프트·평가 체계**: `api/grade-answer.js`(`buildPrompt` 포함), `api/precheck.js`(`buildRubricCheckPrompt` 포함), `api/exam-grounded-explain.js`
- **점수 정규화·등급 산정**: `api/grade-answer.js`의 `normalizeCoreScores`, `js/app.js`의 `gradeLetterFromScore`·`parseExamGradeLetter`
- **판례·법령 검증 핵심**: `api/_law_mcp.js`, `api/_grounding.js`, `api/_subject.js`, `precheck`의 `track=law`·`track=rubric` 대조 로직
- **빨간펜 첨삭 핵심 알고리즘**: `api/_annotate.js`, `api/annotate-answer.js`의 검증·제한 로직, `js/redpen-matcher.js`
- 모델 설정(`api/_gemini.js`의 모델 체인, 환경변수 모델 ID)은 정상 동작 중이므로 임의로 바꾸지 않는다.

## B. 주의 수정 대상 (작업지시서 범위 내 수정 허용)
- `js/app.js`의 시험 응시·채점 요청 연결부(`startExam`, `submitExam`, `gradeAnswerViaServer`)
- `js/firebase.js`, 학습자료실 데이터 구조(`studyMaterials`, `studyRounds`), IndexedDB 저장 구조(`js/study-idb.js`, `js/study-core.js`)
- `js/grading-pipeline.js`, `js/redpen.js`, `js/sheet-layout.js`, `js/pdf-extract.js`와 `api/_anchor.js`(한 쌍이므로 함께 맞춘다)
- 기존 테스트 파일(`scripts/*.test.mjs`), `package.json`, `vercel.json`

B를 수정할 때는 변경 전에 이유와 영향 범위를 설명하고, 변경 후 회귀 테스트를 실행한다. 데이터 구조를 바꾸면 옛 데이터를 그대로 읽을 수 있어야 한다.

## 보호가 막지 않는 것
채점 엔진을 보호한다는 이유로 필요한 UI와 어댑터 개선(예: `js/study-adapter.js`, 학습자료실 화면, 결과 화면 표시)까지 제한하지 않는다. 엔진을 바꾸지 않고 요청 입력과 화면에서 해결할 수 있으면 그 방법을 우선한다.

## 인프라·데이터
- 서버리스 함수 12개 한도를 지킨다. 새 서버 기능은 기존 라우트에 합치거나 `_` 접두 공용 모듈로 만든다(`tech.md` 참고).
- 대용량 PDF와 이미지를 앱 DB(localStorage, Firestore)에 저장하지 않는다. IndexedDB에만 둔다.
- 앱 DB 구조를 바꿀 때는 Firestore 1MiB 한도와 900KiB 안전 한도를 계산한다.
- 기존 사용자 데이터를 보호한다. 저장 실패와 용량 초과는 사용자에게 알리고, 데이터를 자동으로 자르거나 지우지 않는다.
- 사용자 승인 없이 신규 유료 인프라(새 Firebase·Vercel 프로젝트, 유료 플랜, 유료 API)를 활성화하지 않는다.
- 인증 구조, Firebase 설정, 운영 데이터는 작업지시서가 명시하지 않으면 수정하지 않는다.

## 보안·Git
- API 키, 인증 정보, 개인정보를 코드, 로그, 문서, Git에 넣지 않는다.
- GitHub 저장소가 공개다. 미해결 보안 취약점의 상세를 커밋, 커밋 메시지, PR, 이슈, steering에 쓰지 않는다. 상세는 로컬 전용 `.kiro/local/`에만 둔다.
- 사용자 승인 없이 `main`에 병합하거나 운영 배포하지 않는다.
- 강제 푸시와 기존 작업의 무단 삭제를 하지 않는다. 커밋과 푸시는 사용자가 요청할 때만 한다.
- `js/*.js`나 `css/app.css`를 고치면 `index.html`의 `?v=` 값도 함께 올린다.
