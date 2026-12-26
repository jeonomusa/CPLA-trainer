---
inclusion: always
---

# 기술 구성 (코드 기준, 커밋 7dd4c9a)

코드에서 확인한 내용만 적는다. 코드가 바뀌면 이 문서도 고친다. API 키 값은 적지 않는다.

## 스택
- 프런트엔드: 번들러 없는 정적 웹앱. `index.html`이 `js/*.js`를 일반 `<script>`로 순서대로 불러오고, 모듈끼리는 `window.CPLA*` 전역 객체로 연결한다. 라이브러리는 CDN(Tailwind, Chart.js, pdf.js 3.11.174, Firebase 11.6.1). `js/firebase.js`만 ES 모듈이다.
- 서버: Vercel 서버리스 `api/*.js`(ES 모듈). Gemini 호출은 `api/_gemini.js`가 맡는다.
- 배포: GitHub와 Vercel 연동. README 기준 `main`에 push하면 운영에 자동 배포된다.

## Gemini와 키
- 코드의 모델 ID 체인: `gemini-4-hydrogen` → `gemini-3.8-flash` → `gemini-3.6-flash`. 환경변수(`GEMINI_MODEL`, `GEMINI_FAST_MODEL`, `ANNOTATE_MODEL`)로 덮어쓸 수 있다.
- **이 모델 ID가 실제로 사용 가능한지 검증하지 않았다.** 운영이 정상 동작하므로 모델 설정을 임의로 바꾸지 않는다.
- 키는 Vercel 환경변수 `GEMINI_API_KEY`에만 있고 코드에는 없다.

## 저장 구조
- 앱 DB: localStorage `nomusa_db_v4`에 객체 하나로 저장. 로그인하면 Firestore `users/{uid}`의 `db` 필드에 전체를 동기화한다.
- IndexedDB `cpla-study-v1-{uid 또는 local}`: 원본 PDF, 페이지 텍스트, 이미지 캐시, 추출 세션.
- 앱 DB에는 가벼운 메타데이터만 둔다. 큰 파일은 IndexedDB에만 둔다.
- 2D·2E(QA 환경만 연결, 운영 플래그 꺼짐): 새 응시 기록과 2E 이후 새로 만든 학습자료 회차는 본문서 `db` 밖의 하위 문서(`attempts`·`attemptIndex`, `rounds`·`libraryIndex`)에 둔다. 기존 데이터는 옮기지 않고 화면에서 합쳐 보인다(`structure.md`).

## 필수 제약
- **서버리스 함수 12개 한도.** `_` 없는 `api/*.js`가 현재 정확히 12개다. 새 파일을 만들면 배포가 실패한다. 기존 라우트의 `mode`/`track`에 합치거나 `_` 접두 공용 모듈로 만든다.
- `vercel.json`: `precheck`, `grade-answer`, `exam-grounded-explain`만 `maxDuration` 180초.
- **Firestore 문서 1MiB 한도.** 크기 추정은 UTF-8 바이트 × 1.08. 앱 DB 안전 한도는 900KiB(`js/study-core.js`의 `LIMITS`). 초과하면 동기화만 중단하고 데이터를 자르지 않는다.
## 입력 길이 초과 처리 (API마다 다르다)
한도 숫자는 각 `api/*.js` 위쪽 상수를 본다. 처리 방식은 세 가지다.
- **서버가 조용히 자르고 계속 진행**: `grade-answer`, `precheck`(문제 8,000자, 채점 기준 28,000자, 답안 16,000자), `annotate-answer`(문제 6,000자, 답안 16,000자). 잘린 뒤 끝에 생략 표식이 붙고 사용자에게는 알리지 않는다. 요청 본문 전체가 한도(채점 2MB, 빨간펜 100KB)를 넘을 때만 413이다.
- **자르지 않고 413 거절**: `process-ai-convert`의 구조 분석 모드(`detect_rounds`, `extract_boundaries`, `extract_rubric_structure`). 본문 3.5MB, 페이지 목록 60,000자, 회차 원문 150,000자, 배점표 40,000자. 안내 문구에 해결 방법이 들어 있다.
- **400 거절**: `exam-grounded-explain`(문제 12,000자, 답안 24,000자, 기준 발췌 16,000자)과 소형 API(`ai-tutor`, `compare-concepts`, `generate-paragraph`, `search-law`, `generate-outline`, `analyze-study-history`, `fc-assist`)는 `Input too long`을 돌려준다.
- 예외: `process-ai-convert`의 `exam`·`flashcard` 모드는 원문을 3,000자에서 조용히 자른다.
- 서버의 조용한 절단에 기대지 않는다. 5단계부터 `js/app.js`가 응시 시작(문제·채점 기준), 제출(답안), 다시 채점 전에 `CPLAStudyAdapter.checkRequestLimits`로 서버와 같은 한도를 재고, 넘으면 요청을 보내지 않는다(직접 입력 문제 포함). 예외: 5단계 전에 시작한 진행 중 세션의 문제·채점 기준은 제출 때 다시 막지 않아 서버가 자를 수 있다.

## 테스트
- `npm test`는 `scripts/*.test.mjs` 4개를 이름으로 지정해 실행한다(Node 내장 러너). 기준: 152개 통과. 외부 의존성이 없어 `npm install`은 필요 없다.

## 알려진 기술 부채 (미해결)
- **보안 과제는 별도 프로젝트로 다루며, 상세는 이 저장소에 쓰지 않는다.** GitHub 저장소가 공개라서 취약점 상세를 커밋하면 그대로 노출된다. 상세는 로컬 전용 `.kiro/local/security-debt.md`(Git 제외)에 있다. 운영 환경의 실제 보호 조치는 확인하지 못했으므로 해결됐다고 가정하지 않는다.

그 밖의 정비 대상:
- README가 실제 구현과 다르다(기본 모델 `gemini-2.5-flash`, 존재하지 않는 `fc-hint.js`·`fc-mnemonic.js`, 누락된 `precheck`·`fc-assist` 등).
- `api/fc-assist.js` 주석은 `vercel.json` 리라이트가 있다고 쓰지만 실제 `vercel.json`에는 없다.
- `.gitignore`가 없어 `.DS_Store`가 Git에 포함되어 있다.
- 새 테스트 파일은 `package.json`의 `test` 스크립트에 직접 추가해야 실행된다.
- `js/app.js`가 213KB 단일 파일이다.
