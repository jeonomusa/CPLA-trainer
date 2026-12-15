# Implementation Plan: study-library-phase2-1

## Overview

Phase 2.1 구현 계획이다. 1단계부터 8단계까지 순서대로 진행하며, 게이트(G1, G2, G3)마다 Product Owner의 승인을 받는다. 보안 트랙은 단계와 별도로 승인한다.

- **승인 범위:** 현재 승인된 범위는 1단계(작업 1.1~1.7)뿐이다. 1단계를 마치면 G1에서 멈춘다.
- **보호 대상:** 보호 대상 파일 9개와 Steering의 보호 엔진 파일은 어느 작업에서도 변경하지 않는다. 변경이 필요해지면 작업을 멈추고 별도 기술 설계를 제출한다.
- **인프라:** 서버리스 함수 12개를 유지하고, 신규 API를 만들지 않으며, 새 의존성을 설치하지 않는다.
- **캐시 버전:** JS·CSS를 바꾸는 작업은 `index.html`의 `?v=` 값을 함께 올린다.
- **같은 파일 수정:** 같은 파일을 고치는 작업은 서로 다른 웨이브에 둔다. 특히 `js/study-library.js`와 `js/app.js`를 고치는 작업은 아래 의존 그래프의 순서를 지킨다.
- **테스트 표시:** 별표(`*`)가 붙은 작업은 선택 테스트다. 별표가 없는 속성 테스트는 출시 필수 검증 영역(Requirement 23)에 속한다.

## Tasks

- [ ] 1. 1단계: 기준선과 저장 용량 실측 (승인됨)
  - 목적: 변경 전 기준을 고정하고, 저장 구조 결정에 쓸 측정값을 만든다.
  - 선행: 없음
  - 승인: 승인됨(작업 A·B 지시서)
  - 보호 대상 변경 위험: 없음. 한도 상수 추가만 하며 값과 동작은 바꾸지 않는다.

  - [x] 1.1 릴리스 점검 스크립트 작성
    - 파일: `scripts/release-check.mjs`(신규), `package.json`(`check:release` 스크립트)
    - 검사 항목
      - 보호 대상 파일이 `7dd4c9a`와 같은지
      - 서버리스 함수가 12개이고 이름이 같은지
      - 추적 파일에 로컬 전용 문서·PDF·키 패턴이 없는지(Firebase 웹 공개 설정 1건은 허용 목록으로 고정)
      - `.kiro/local/`이 무시 대상인지
      - 추적되지 않은 PDF가 있는지
      - `package.json`에 의존성이 없는지
      - `scripts/*.test.mjs`가 모두 `test` 스크립트에 등록되었는지
    - 완료 기준: 현재 상태에서 모두 통과한다. 검사 대상을 일부러 바꾸면 실패 코드로 끝난다.
    - 기존 기능 영향: 없음(별도 실행)
    - _Requirements: 1.1, 1.2, 3.7, 21.1, 21.4, 21.5, 22.1, 22.2, 22.4, 23.2, 23.17_

  - [x] 1.2 서버 한도 상수 정의
    - 파일: `js/study-core.js`(`LIMITS`에 항목 추가), `index.html`(`study-core.js`의 `?v=`)
    - 내용: 채점, 빨간펜, 해설, 자료 변환의 서버 한도를 상수로 모은다. 기존 항목의 값과 이름은 바꾸지 않는다.
    - 완료 기준: 기존 152개 테스트가 그대로 통과한다.
    - 기존 기능 영향: 없음(새 상수를 읽는 코드는 아직 없음)
    - _Requirements: 17.4_

  - [x] 1.3 한도 상수 일치 테스트
    - 파일: `scripts/phase2-1-limits.test.mjs`(신규), `package.json`(`test`에 등록)
    - 내용: 서버 소스 파일의 상수 선언과 `redpen.js`의 문제 절단 길이를 텍스트로 읽어 `LIMITS`와 비교한다. 서버 파일을 수정하거나 import하지 않는다.
    - 완료 기준: 서버 상수가 바뀌면 테스트가 실패한다.
    - _Requirements: 17.8, 22.5, 23.2_

  - [x] 1.4 속성 테스트 보조 도구
    - 파일: `scripts/helpers/prop.mjs`(신규)
    - 내용
      - 시드 고정 난수 생성기
      - 속성 반복 실행기(기본 200회, 실패하면 시드 출력)
      - 문자열 생성기(한글, 영문, 이모지, 짝이 맞지 않는 서로게이트, 제어 문자)
    - 완료 기준: 같은 시드에서 같은 입력이 나온다.
    - _Requirements: 17.4_

  - [x] 1.5 Property 9 테스트: 요청 본문 바이트 계산은 서버 계산과 같다
    - 파일: `scripts/phase2-1-limits.test.mjs`
    - 내용: `CPLAStudyCore.estimateDocBytes`와 JSON 기반 UTF-8 바이트를 `Buffer.byteLength(JSON.stringify(v), "utf8")`와 비교한다.
    - _Requirements: 17.4, 23.10_

  - [x] 1.6 앱 DB 크기·중복 측정 스크립트
    - 파일: `scripts/measure-db.mjs`(신규), `package.json`(`measure:db` 스크립트)
    - 측정 시나리오
      - 운영 기준선(PO 실측 입력), Phase 2 구조, 1회차, 9회차, 여러 과정
      - 응시 기록 5·10·20·50·100건
      - 원문 중복 제거, 기록 중복 제거, 기록 분리, 기록·자료 분리
    - 보고 항목
      - 원본 JSON 바이트, 1.08배 추정, Firestore 공식 규칙 크기, 안전 한도 사용률
      - 구성 비율, 쓰기·읽기·전송량 추정
    - 실측·합성·계산을 구분해 출력한다. 운영 DB 쓰기와 AI 호출은 하지 않는다.
    - 완료 기준: 표가 출력되고, 같은 입력이면 같은 결과가 나온다.
    - _Requirements: 4.1, 4.14, 21.2, 22.6_

  - [ ] 1.7 체크포인트 G1: 기준선 확인 후 멈춤
    - `npm test`(기존 152개 + 신규)와 `npm run check:release`를 실행한다.
    - 측정표, 저장 아키텍처 비교, G1 결정 사항을 보고한다.
    - 보호 대상 변경이 필요해 보이면 변경하지 않고 설계를 제출한다.
    - 2단계는 자동으로 시작하지 않는다.
    - _Requirements: 1.3, 23.1, 23.17, 24.1, 24.2, 24.4_

- [ ] 2. 2단계: 데이터 안정성과 기존 결함 수정 (G1 승인 후)
  - 목적: 이미 존재하는 데이터 손실·누락 경로를 막는다.
  - 선행: 1.7(G1 승인)
  - 승인: 필요
  - 보호 대상 변경 위험: 없음. `js/firebase.js`는 고치지 않는다(동기화 대기 상태는 보안 트랙).

  - [ ] 2.1 기기 저장 결과 반환과 채점 후 저장 실패 보존
    - 파일: `js/app.js`(`saveDB`가 성공 여부를 반환, `performSubmitExam`)
    - 내용: 저장이 실패하면 임시 답안과 채점 결과를 지우지 않고 다시 저장하게 한다. 기존 호출부는 반환값을 무시해도 동작이 같다.
    - 완료 기준: 저장 실패를 주입하면 답안과 결과가 남는다.
    - _Requirements: 14.9, 27.8, 27.9, 27.10_

  - [ ] 2.2 원문 사본 규칙과 첫 수정 원문 보존
    - 파일: `js/study-core.js`(`originalOf`, `markEdited`), `js/study-library.js`(등록·초안 복원), `js/app.js`(`saveExamEdit`)
    - 내용: 수정하지 않은 레코드는 원문 사본을 저장하지 않는다. 처음 수정할 때 원문을 보존하고 `edited`를 갱신한다. 기존 레코드는 읽기만 한다.
    - _Requirements: 2.3, 4.3, 4.4_

  - [ ] 2.3 Property 12 테스트: 원문 사본은 필요할 때만 생기고 첫 수정 때 보존된다
    - 파일: `scripts/phase2-1-storage.test.mjs`(신규), `package.json`
    - _Requirements: 2.3, 4.3, 4.4, 23.12_

  - [ ] 2.4 문항 전용 강사 배점표 저장과 복구
    - 파일: `js/study-library.js`(`buildRegistrationPayload`, `rebuildDraftsFromStored`)
    - 내용: 문항 레코드에 `gradingRubric`을 저장한다. 이미 등록된 회차는 이 기기의 검토 초안(`review:<roundId>`)이 있으면 복구를 제안한다.
    - 완료 기준: 문항별 배점표가 있는 회차를 등록한 뒤 응시 준비 화면에 "등록됨"으로 보이고 채점 자료에 포함된다.
    - _Requirements: 7.1, 7.2, 7.3_

  - [ ] 2.5 등록 회차 재저장과 내용 기준 중복 판정
    - 파일: `js/study-library.js`(`registerRound`, 승인 회차의 "수정 내용 저장"), `js/study-core.js`(중복 판정 키)
    - 내용
      - 파일 해시 + 회차 번호 + 문항 번호로 기존 문항을 찾는다. 찾으면 그 문항을 갱신하고 `id`를 유지한다.
      - 문제·모범답안 수정은 문항 레코드에 반영한다.
      - 사라진 번호는 자동으로 삭제하지 않고 화면에 보여 준다.
    - _Requirements: 6.1, 6.2, 6.3_

  - [ ] 2.6 Property 10 테스트: 같은 회차를 여러 번 저장해도 문항은 늘지 않는다
    - 파일: `scripts/phase2-1-registration.test.mjs`(신규), `package.json`
    - _Requirements: 6.1, 6.2, 23.11_

  - [ ] 2.7 재추출 결과의 초안 처리와 병합
    - 파일: `js/study-core.js`(`mergeReextraction`), `js/study-library.js`(`runBoundaries`, `persistDrafts`)
    - 내용: 승인된 회차의 재추출 결과는 초안으로만 받는다. 적용할 때 사용자가 수정한 필드는 유지하고, 확인 전에는 등록 자료와 회차 레코드를 바꾸지 않는다.
    - _Requirements: 6.4, 6.5_

  - [ ] 2.8 Property 11 테스트: 재추출 결과를 합쳐도 사용자 수정은 유지된다
    - 파일: `scripts/phase2-1-registration.test.mjs`
    - _Requirements: 6.4, 6.5, 23.12_

  - [ ] 2.9 자료 삭제 시 회차 자료 보존
    - 파일: `js/study-library.js`(`deleteMaterial`)
    - 내용
      - 등록 문항이 참조하는 회차 레코드는 `retainedForQuestions`로 남기고, 원본과 추출 텍스트만 지운다.
      - 삭제 안내 문구를 실제 동작과 맞춘다.
      - 강사 자료를 찾을 수 없는 문항은 시험 시작 전에 알린다.
    - _Requirements: 28.1, 28.2, 28.3_

  - [ ] 2.10 미배정 구간 표시와 지정
    - 파일: `js/study-library.js`(검토 화면, 등록)
    - 내용: `other` 구간을 보여 주고 '문제에 포함', '공통 지문', '제외' 중에서 지정하게 한다. 등록 대상에서 빠지는 텍스트의 비율을 표시한다.
    - _Requirements: 8.6, 8.7_

  - [ ] 2.11 앱 DB 전체 기준 용량 점검과 기록 저장 전 점검
    - 파일: `js/study-core.js`(`checkCapacityFull`), `js/study-library.js`(등록·사용량 표시), `js/app.js`(응시 시작 전, 기록 저장 전)
    - 내용: 일부 키만 넣던 계산을 앱 DB 전체 기준으로 바꾼다. 한도를 넘으면 저장 전에 안내하고 데이터를 바꾸지 않는다.
    - _Requirements: 4.1, 4.2, 5.12_

  - [ ] 2.12 Property 32 테스트: 한도 초과로 저장을 막으면 앱 DB는 그대로다
    - 파일: `scripts/phase2-1-storage.test.mjs`
    - _Requirements: 4.2_

  - [ ] 2.13 동기화 상태 전역 표시
    - 파일: `js/app.js`(`cpla-cloud-status` 이벤트 구독), `index.html`(헤더 표시 영역)
    - 내용: 완료·실패·용량 초과 상태를 모든 화면의 헤더에 보여 준다. '대기' 상태는 보안 트랙(9.4)에서 추가한다.
    - _Requirements: 5.8, 5.12_

  - [ ] 2.14 응시 중 답안 자동 저장(단일 문제 응시)
    - 파일: `js/exam-session.js`(신규: `draftKey`, `serializeSession`, `restoreSession`), `js/app.js`(`syncAnswerRowMeta`, 쪽 이동, `visibilitychange`, `pagehide`, 30초 주기), `index.html`(스크립트, 저장 상태 표시)
    - 내용
      - 계정별 키로 저장한다.
      - 복원할 때 계정·범위·자료 해시를 대조한다.
      - 기록 저장이 확인된 뒤에만 정리한다.
      - 기존 키 `cpla_draft_exam_answer`는 그대로 둔다.
    - 완료 기준: 새로고침과 브라우저 종료 뒤에 복구를 제안한다. 다른 계정에서는 보이지 않는다.
    - _Requirements: 14.2, 27.1, 27.2, 27.3, 27.4, 27.5, 27.6, 27.7, 27.8, 27.10, 27.11_

  - [ ] 2.15 Property 14 테스트: 임시 답안은 같은 계정·범위에서만 그대로 복원된다
    - 파일: `scripts/phase2-1-session.test.mjs`(신규), `package.json`
    - _Requirements: 14.2, 27.6, 27.7, 23.5_

  - [ ] 2.16 여러 문항이 든 배점표의 임시 경고
    - 파일: `js/study-adapter.js`, `js/app.js`(응시 준비 화면)
    - 내용: `questionBlocks`가 '제N문' 블록을 2개 이상 찾으면 경고하고, 해당 문항 블록만 적용하는 선택을 사용자 확인으로 제공한다.
    - _Requirements: 7.4_

  - [ ] 2.17 체크포인트: 2단계 완료
    - 전체 테스트와 릴리스 점검을 실행하고, 결과와 미검증 항목을 보고한다.
    - _Requirements: 23.1, 24.2_

- [ ] 3. 3단계: 배점표와 추출 완전성 검증
  - 목적: 배점표 수정 오류를 고치고, 불일치와 누락을 정상으로 표시하지 않게 한다.
  - 선행: 2.17
  - 승인: 필요(G1 승인 범위에 포함하거나 별도로)
  - 보호 대상 변경 위험: 없음

  - [ ] 3.1 행 단위 배점 삽입 함수
    - 파일: `js/rubric-verify.js`(`insertScoreLine`)
    - 내용: 지정한 문항 블록과 행에 한 줄을 넣고, 원문과 수정 이력, 위치 이동값을 함께 돌려준다.
    - _Requirements: 7.5, 7.7_

  - [ ] 3.2 Property 19 테스트: 배점 삽입은 지정한 문항 블록에만 영향을 준다
    - 파일: `scripts/phase2-1-extract.test.mjs`(신규), `package.json`
    - _Requirements: 7.5, 7.6, 7.7_

  - [ ] 3.3 배점 보충 화면 교체
    - 파일: `js/study-library.js`(`appendGapTo` 대체)
    - 내용: 삽입할 문항과 행을 고르게 하고, 삽입 전후의 문항별 합계를 보여 준다. 가점은 구분해 표시한다.
    - _Requirements: 7.5, 7.6, 7.8_

  - [ ] 3.4 배점 검증 상태 도입
    - 파일: `js/study-library.js`(등록 레코드), `js/study-adapter.js`(적용 여부)
    - 내용: `ok`, `needs_review`, `acknowledged`, `excluded` 상태를 둔다. 경고가 남아 있으면 '검증 완료'로 표시하지 않는다.
    - _Requirements: 7.9, 7.10, 8.2_

  - [ ] 3.5 Property 20 테스트: 배점 불일치는 보정되지 않고 정상으로 표시되지 않는다
    - 파일: `scripts/phase2-1-extract.test.mjs`
    - _Requirements: 7.9, 7.10, 8.2_

  - [ ] 3.6 추출 완전성 검사
    - 파일: `js/study-core.js`(`validateCompleteness`)
    - 내용: 원문 일치, 범위 완전성, 유형 분류, 소속, 지문 포함 여부를 따로 판정한다. 문제·필수 지문이 누락되면 차단하고, 선택 자료가 누락되면 미등록으로 둔다.
    - _Requirements: 8.1, 8.2, 8.3, 8.4_

  - [ ]* 3.7 Property 26 테스트: 수험생 답안 구간은 채점 자료에 들어가지 않는다
    - 파일: `scripts/phase2-1-extract.test.mjs`
    - _Requirements: 2.5_

  - [ ] 3.8 원본 배점 확인
    - 파일: `js/study-core.js`(`detectOriginalScore`: 확정값 또는 확인 필요), `js/study-library.js`(등록 전 확인)
    - 내용: 총점 표기 없이 물음 배점만 있으면 확인 필요로 둔다. 물음 배점의 합이 문항 배점과 다르면 경고만 한다.
    - _Requirements: 29.1, 29.2, 29.4_

  - [ ] 3.9 Property 24 테스트: 총점 표기 없이 물음 배점만 있으면 문항 배점을 확정하지 않는다
    - 파일: `scripts/phase2-1-extract.test.mjs`
    - _Requirements: 29.2_

  - [ ] 3.10 정상 부재와 오류의 구분 표시
    - 파일: `js/study-library.js`, `js/study-core.js`(경고 코드)
    - 내용: "원본에 없음"과 "추출 범위를 확인해 주세요"를 구분하고, AI 해석을 강사 원문과 구분해 표시한다.
    - _Requirements: 2.4, 2.6, 8.5_

  - [ ] 3.11 체크포인트 G2: 안정성 검수
    - 2·3단계 결과를 보고하고 4단계 진행 승인을 받는다.
    - _Requirements: 23.1, 24.2_

- [ ] 4. 4단계: 회차·문항·설문 계층 구조
  - 목적: 계층, 공통 지문, 범위 참조를 저장하고 트리로 만든다.
  - 선행: 3.11(G2 승인)
  - 승인: 필요. 물음 표지 규칙의 세부는 실제 PDF를 확인한 뒤 확정한다.
  - 보호 대상 변경 위험: 없음

  - [ ] 4.1 구조 제안 함수
    - 파일: `js/study-structure.js`(신규, `proposeStructure`)
    - 내용: 명시적 표지가 있거나 숫자 표지가 조건을 모두 만족할 때만 후보를 낸다. 입력은 문항 텍스트뿐이다.
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8_

  - [ ] 4.2 Property 3 테스트: 물음 후보는 표지 규칙을 만족할 때만 생기고 이름은 원문을 따른다
    - 파일: `scripts/phase2-1-structure.test.mjs`(신규), `package.json`
    - _Requirements: 10.2, 10.3, 10.6, 10.7, 10.8_

  - [ ] 4.3 범위 참조와 재탐색
    - 파일: `js/study-structure.js`(`makeRangeRef`, `resolveRangeRef`, `shiftRanges`)
    - 내용: 범위마다 인용과 구간 해시를 저장하고, `CPLAPdfExtract.findQuote`로 위치를 다시 찾는다. 수정 이력의 위치 이동값으로 범위를 옮긴다.
    - _Requirements: 9.1, 9.2, 11.1, 11.3, 25.1, 25.2, 25.3, 25.4, 25.7_

  - [ ] 4.4 Property 6 테스트: 범위 참조는 바깥 변경에는 따라가고 안쪽 변경은 감지한다
    - 파일: `scripts/phase2-1-structure.test.mjs`
    - _Requirements: 25.2, 25.3, 25.4, 23.8_

  - [ ] 4.5 Property 21 테스트: 텍스트를 고치면 그 텍스트를 가리키는 범위도 함께 옮겨진다
    - 파일: `scripts/phase2-1-structure.test.mjs`
    - _Requirements: 25.7, 23.8_

  - [ ] 4.6 모의고사 트리 생성
    - 파일: `js/study-structure.js`(`buildExamTree`)
    - _Requirements: 9.1, 9.4, 12.1, 12.4, 12.5, 12.6_

  - [ ]* 4.7 Property 27 테스트: 모의고사 트리는 실제 자료와 같은 계층이다
    - 파일: `scripts/phase2-1-structure.test.mjs`
    - _Requirements: 9.1, 12.1, 12.4, 12.5_

  - [ ] 4.8 Property 1 테스트: 기존 형식 데이터를 읽어도 바뀌지 않는다
    - 파일: `scripts/phase2-1-structure.test.mjs`
    - _Requirements: 1.5, 9.5, 23.6_

  - [ ]* 4.9 Property 30 테스트: 구조는 텍스트를 복제하지 않는다
    - 파일: `scripts/phase2-1-structure.test.mjs`
    - _Requirements: 4.5, 9.3, 11.1_

  - [ ] 4.10 신규 스크립트 로드 등록
    - 파일: `index.html`(`study-structure.js`를 `study-core` 뒤, `study-adapter` 앞에 로드)
    - _Requirements: 19.10, 23.2_

  - [ ] 4.11 구조 확인 패널과 직접 경계 지정
    - 파일: `js/study-library.js`, `css/app.css`
    - 내용
      - 공통 지문과 물음 후보를 색으로 구분해 보여 준다.
      - 읽기 전용 textarea에서 선택한 영역으로 경계를 지정한다.
      - '물음 없는 하나의 문제', 선행 물음 의존, 공통 지문 적용 범위를 지정한다.
      - 교차 문항 지문은 사용자가 지정할 때만 참조로 연결한다.
    - _Requirements: 10.4, 10.9, 10.10, 11.2, 11.6, 15.4_

  - [ ] 4.12 편집 경로의 범위 재검증 연결
    - 파일: `js/app.js`(`saveExamEdit`), `js/study-library.js`(검토 편집, 재추출 적용)
    - 내용: 텍스트가 바뀌면 범위를 다시 찾는다. 복원하지 못한 범위는 확인 필요로 잠근다.
    - _Requirements: 9.5, 25.2, 25.4_

  - [ ] 4.13 체크포인트: 계층 구조
    - _Requirements: 9.6, 23.1_

- [ ] 5. 5단계: 범위별 채점 자료 구성
  - 목적: 선택한 범위의 자료만 rubric으로 만들고, 보내기 전에 모든 입력을 검사한다.
  - 선행: 4.13
  - 승인: 필요
  - 보호 대상 변경 위험: 없음. 채점은 기존 `gradeAnswerViaServer`를 호출하고, 빨간펜은 공개 API만 사용한다.

  - [ ] 5.1 요청 길이 검사 함수
    - 파일: `js/study-adapter.js`(`checkRequestLimits`, 1.2의 `LIMITS` 사용)
    - _Requirements: 17.1, 17.2, 17.3, 17.4, 17.5, 17.6_

  - [ ] 5.2 Property 8 테스트: 입력 길이 판정은 정확하고 입력을 바꾸지 않는다
    - 파일: `scripts/phase2-1-scope.test.mjs`(신규), `package.json`
    - _Requirements: 17.1, 17.2, 17.3, 17.5, 17.6, 17.7, 23.10_

  - [ ] 5.3 범위 해석과 채점 자료 구성
    - 파일: `js/study-structure.js`(`resolveScope`), `js/study-adapter.js`(`composeForScope`)
    - 내용: 사용하는 범위를 모두 검증하고, 실패하면 막는다. 문항 전체 자료로 대신 채우지 않는다. 구조가 없는 문항은 기존 결과와 같게 만든다.
    - _Requirements: 11.5, 15.1, 15.2, 16.1, 16.2, 16.3, 16.4, 16.5, 16.6, 16.7, 16.8, 16.9, 25.5, 25.6_

  - [ ] 5.4 Property 4 테스트: 선택 범위 밖의 텍스트는 채점 요청에 들어가지 않는다
    - 파일: `scripts/phase2-1-scope.test.mjs`
    - _Requirements: 11.3, 15.5, 16.1, 16.3, 16.4, 23.9_

  - [ ] 5.5 Property 5 테스트: 물음 응시는 필요한 지문을 빠짐없이 포함한다
    - 파일: `scripts/phase2-1-scope.test.mjs`
    - _Requirements: 11.5, 15.2, 16.4, 23.7_

  - [ ] 5.6 Property 7 테스트: 검증에 실패한 범위가 있으면 채점하지 않는다
    - 파일: `scripts/phase2-1-scope.test.mjs`
    - _Requirements: 8.3, 25.5, 25.6, 23.8_

  - [ ] 5.7 Property 2 테스트: 구조가 없는 문항은 기존과 같게 해석된다
    - 파일: `scripts/phase2-1-scope.test.mjs`
    - _Requirements: 1.6, 4.6, 9.4, 11.4, 16.8_

  - [ ]* 5.8 Property 29 테스트: 범위별 강사 자료는 원본의 부분이고 원본은 변하지 않는다
    - 파일: `scripts/phase2-1-scope.test.mjs`
    - _Requirements: 2.2, 16.2, 16.5_

  - [ ]* 5.9 Property 28 테스트: 응시 화면에는 강사 자료가 전달되지 않는다
    - 파일: `scripts/phase2-1-scope.test.mjs`
    - _Requirements: 13.4_

  - [ ] 5.10 강사 자료 적용 범위 지정 화면
    - 파일: `js/study-library.js`, `css/app.css`
    - 내용: 배점표 행과 채점평을 문항, 물음, 일반 주의사항, 미적용 중 하나로 지정한다.
    - _Requirements: 16.2, 16.5, 19.2_

  - [ ] 5.11 제출 전 입력 검사 연결
    - 파일: `js/app.js`(모든 응시 경로)
    - 내용: 한도를 넘으면 요청을 보내지 않고 초과한 항목을 안내한다. 강사 자료가 빠진 문항은 시작 전에 알린다.
    - _Requirements: 17.5, 17.6, 17.7, 26.6, 28.3_

  - [ ] 5.12 빨간펜 연결부 판단
    - 파일: `js/exam-session.js`(`annotateDecision`), `js/app.js`(결과 렌더 뒤 `CPLARedPen.onResultRendered` 호출, 사유 안내)
    - 내용: 문제 전체가 6,000자 이하일 때만 첨삭을 실행한다. 초과하면 실행하지 않고 사유를 안내한다.
    - _Requirements: 30.1, 30.2, 30.3, 30.4, 30.5_

  - [ ] 5.13 Property 25 테스트: 빨간펜 첨삭은 문제 전체가 한도 안일 때만 실행된다
    - 파일: `scripts/phase2-1-session.test.mjs`
    - _Requirements: 30.2, 30.3, 30.4, 30.5, 23.10_

  - [ ] 5.14 체크포인트: 범위별 채점 자료
    - _Requirements: 1.1, 23.1, 23.2_

- [ ] 6. 6단계: 회차 응시와 기록 관리
  - 목적: 정규 응시, 문항별 연습, 집중 연습을 지원하고 기록을 분류·집계한다.
  - 선행: 5.14. 저장 구조는 G1 결정을 따른다.
  - 승인: 필요. 6.3은 G1에서 Firestore 분리 예외가 승인된 경우에만 실행한다.
  - 보호 대상 변경 위험: 없음

  - [ ] 6.1 기록 저장소와 동기화 대기열
    - 파일: `js/attempt-store.js`(신규: 고정 기록 ID, 계정별 대기열, 저장 확인 후 정리)
    - _Requirements: 4.12, 4.13_

  - [ ] 6.2 Property 31 테스트: 같은 기록 식별자로 다시 써도 기록은 하나다
    - 파일: `scripts/phase2-1-records.test.mjs`(신규), `package.json`
    - _Requirements: 4.12, 4.13_

  - [ ] 6.3 (G1 승인 시) Firestore 기록 문서 저장·조회·백업·초기화
    - 파일: `js/firebase.js`, `js/app.js`(`exportDB`, `doImportDB`, `resetDB`, 기록 목록 통합)
    - 내용: 기록 문서를 쓰고 읽으며, 기존 기록과 함께 조회한다. 백업·복원·초기화 범위를 넓힌다.
    - 전제: Firestore 보안 규칙은 PO가 콘솔에서 확인·변경한다.
    - _Requirements: 4.7, 4.8, 4.9, 4.10, 4.11, 22.3_

  - [ ] 6.4 회차 채점 상태 관리
    - 파일: `js/exam-session.js`(`nextGradingPlan`, `applyGradingResult`)
    - _Requirements: 14.3, 14.6, 14.7, 14.8, 14.9, 14.10, 14.11_

  - [ ] 6.5 Property 13 테스트: 회차 채점은 문항마다 한 번만 하고 실패한 문항만 다시 시도한다
    - 파일: `scripts/phase2-1-session.test.mjs`
    - _Requirements: 14.3, 14.6, 14.7, 14.8, 14.9, 14.10, 14.11, 27.9, 23.11, 23.13_

  - [ ] 6.6 시험시간과 권장 분량 함수
    - 파일: `js/exam-session.js`(`remainingSeconds`, `recommendedPages`, 기본 시간 계산)
    - _Requirements: 26.1, 26.2, 26.3, 26.7, 26.8, 26.9, 26.10, 26.11, 26.12_

  - [ ] 6.7 Property 22 테스트: 정규 응시의 남은 시간은 종료 예정 시각으로만 정해진다
    - 파일: `scripts/phase2-1-session.test.mjs`
    - _Requirements: 26.7, 26.8, 26.9, 26.10_

  - [ ]* 6.8 Property 23 테스트: 권장 답안 분량은 배점에만 의존한다
    - 파일: `scripts/phase2-1-session.test.mjs`
    - _Requirements: 26.3_

  - [ ] 6.9 종합 참고 점수 함수
    - 파일: `js/exam-session.js`(`compositeScore`)
    - _Requirements: 14.12, 14.13, 29.3_

  - [ ] 6.10 Property 16 테스트: 종합 참고 점수는 정해진 식과 조건을 따른다
    - 파일: `scripts/phase2-1-session.test.mjs`
    - _Requirements: 14.12, 14.13, 29.3_

  - [ ] 6.11 기록 분류·집계 함수
    - 파일: `js/study-core.js`(`attemptKindOf`, `groupRecords`, `regularStats`)
    - _Requirements: 18.1, 18.2, 18.3, 18.4, 18.5_

  - [ ] 6.12 Property 15 테스트: 회차 묶음은 한 번으로 세고 연습은 정규 통계에 섞이지 않는다
    - 파일: `scripts/phase2-1-records.test.mjs`
    - _Requirements: 18.1, 18.2, 18.3, 18.4, 18.5, 23.14_

  - [ ] 6.13 Property 18 테스트: 자료를 고치거나 지워도 과거 기록은 그대로다
    - 파일: `scripts/phase2-1-records.test.mjs`
    - _Requirements: 18.10, 28.4, 23.6_

  - [ ] 6.14 응시 시작, 문항 탭, 타이머, 최소 선택 진입점 연결
    - 파일: `js/app.js`(`startExam`), `index.html`
    - 내용
      - 쪽수 계산을 시간에서 분리한다.
      - 시험시간을 직접 입력할 수 있게 한다.
      - 정규 응시는 종료 예정 시각으로, 연습은 일시정지·제한 없음으로 동작한다.
      - 회차 문항 탭을 둔다.
      - 회차·문항·물음을 고르는 최소 진입점을 둔다.
    - _Requirements: 13.5, 14.1, 14.2, 15.1, 15.2, 26.4, 26.5, 26.7_

  - [ ] 6.15 회차 순차 채점 연결
    - 파일: `js/app.js`(`performSubmitExam`), `index.html`(진행률 요소)
    - 내용
      - 미작성 문항을 확인하고, 진행률과 문항별 상태를 표시한다.
      - 실패한 문항만 재시도하고, 중단 후에는 이어서 채점한다.
      - 과목별 예상 요청 수를 안내한다.
    - _Requirements: 14.3, 14.4, 14.5, 14.6, 14.8, 14.9, 14.10, 14.16, 20.3_

  - [ ] 6.16 통계 필터 연결
    - 파일: `js/app.js`(`db.history`를 읽는 대시보드 합계, 과목 통계, 추이, 이전 시도 비교, 최근 기록)
    - _Requirements: 18.2, 18.3, 18.4, 18.5, 18.6, 18.12_

  - [ ] 6.17 다시 풀기 두 가지
    - 파일: `js/app.js`(`retryExam`)
    - 내용: 동일 조건 다시 풀기는 응시 스냅샷을 쓴다. 최신 자료로 다시 풀기는 따로 둔다.
    - _Requirements: 18.7, 18.8, 18.9, 18.11_

  - [ ] 6.18 회차 결과 요약
    - 파일: `js/app.js`, `index.html`
    - 내용
      - 문항별 상태, 점수, 원본 배점, 종합 참고 점수(조건 충족 시)를 보여 준다.
      - 각 문항은 기존 결과 화면과 빨간펜으로 연결한다.
    - _Requirements: 14.12, 14.14, 14.15, 16.7_

  - [ ] 6.19 체크포인트 G3: 핵심 로직과 데이터 무결성 검수
    - _Requirements: 1.1, 23.1, 24.2_

- [ ] 7. 7단계: UI/UX 개선
  - 목적: 선택 화면, 응시 화면, 검토 화면, 용어, 모바일 사용성을 다듬는다.
  - 선행: 6.19(G3 승인)
  - 승인: 필요
  - 보호 대상 변경 위험: 없음

  - [ ] 7.1 모의고사 트리 패널 완성
    - 파일: `js/app.js`, `index.html`, `css/app.css`
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 12.7, 12.8, 12.9_

  - [ ] 7.2 선택 요약과 시작 확인
    - 파일: `js/app.js`, `index.html`
    - _Requirements: 13.1, 13.2, 13.3, 13.5, 14.16, 15.4_

  - [ ] 7.3 물음 응시 화면의 지문 표시
    - 파일: `js/app.js`, `index.html`, `css/app.css`
    - _Requirements: 13.4, 15.2, 15.3, 15.6, 15.7_

  - [ ] 7.4 검토 화면 넓게 보기
    - 파일: `css/app.css`, `js/study-library.js`, `index.html`
    - _Requirements: 19.5, 19.6, 19.7_

  - [ ] 7.5 용어, 버튼 우선순위, AI 호출 이력
    - 파일: `js/study-library.js`, `js/study-core.js`, `js/study-idb.js`(기존 `sessions` 저장소 사용)
    - 완료 기준: 용어 대응표의 모든 항목이 화면에 반영된다. 호출 이력은 화면을 다시 열어도 유지된다.
    - _Requirements: 19.1, 19.2, 19.3, 19.4, 20.1, 20.2, 20.3, 20.4_

  - [ ] 7.6 모바일 학습자료 보기
    - 파일: `js/study-library.js`, `css/app.css`
    - 완료 기준: 390px에서 원본·추출 자료 전환, 공통 지문 표시, 터치 영역 확인 목록을 모두 통과한다.
    - _Requirements: 19.8_

  - [ ] 7.7 이스케이프, 캐시 버전, CSS 범위 확인
    - 파일: `index.html`
    - _Requirements: 12.9, 19.9, 19.10_

  - [ ] 7.8 체크포인트: UI/UX
    - _Requirements: 19.9, 23.18_

- [ ] 8. 보안 트랙 (별도 승인)
  - 목적: 계정별 데이터 분리와 동기화 상태를 바로잡는다. Phase 2.1 운영 배포 전 필수 조건이다.
  - 선행: 별도 설계 승인. 의존 그래프에서는 7단계 뒤, 통합 검증 앞에 둔다. 승인되면 앞당길 수 있으나, 같은 파일을 고치는 단계 작업과 같은 웨이브에 두지 않는다.
  - 승인: 필요. 상세 설계와 재현 방법은 로컬 보안 문서에서 관리한다.
  - 보호 대상 변경 위험: 없음

  - [ ] 8.1 계정 전환 판단 함수
    - 파일: `js/account-guard.js`(신규)
    - _Requirements: 5.1, 5.2, 5.3, 5.5, 5.6_

  - [ ] 8.2 Property 17 테스트: 계정 전환 판단은 다른 소유자의 데이터를 올리거나 옮기지 않는다
    - 파일: `scripts/phase2-1-account.test.mjs`(신규), `package.json`
    - _Requirements: 5.1, 5.2, 5.3, 5.5, 23.4_

  - [ ] 8.3 계정별 로컬 데이터, 로그아웃 분리, 가져오기 승인
    - 파일: `js/firebase.js`, `js/app.js`
    - _Requirements: 5.1, 5.4, 5.5, 5.6, 27.6_

  - [ ] 8.4 동기화 대기 상태
    - 파일: `js/firebase.js`
    - _Requirements: 4.13, 5.8, 5.12_

  - [ ] 8.5 혼입 가능 데이터 안내와 백업
    - 파일: `js/app.js`, `index.html`
    - _Requirements: 5.7_

  - [ ] 8.6 기존 화면 HTML 이스케이프
    - 파일: `js/app.js`(문제 관리 목록)
    - _Requirements: 12.9_

  - [ ] 8.7 테스트 계정 실기 검증
    - 내용: 운영 계정과 분리된 테스트 계정 2개로 계정 전환, 원본 PDF 분리, 다른 기기 조회, 해시 재연결을 확인한다.
    - _Requirements: 5.9, 5.10, 5.11, 5.13, 5.14_

  - [ ] 8.8 체크포인트: 보안 트랙
    - _Requirements: 21.3, 24.3_

- [ ] 9. 8단계: 통합 검증과 실제 브라우저 QA
  - 목적: 전체 회귀를 확인하고 실기 결과를 정직하게 보고한다.
  - 선행: 7.8, 8.8
  - 승인: Preview 생성과 원격 푸시는 별도 승인이 필요하다. 실제 PDF와 계정 검증은 자료와 계정 승인이 필요하다.
  - 보호 대상 변경 위험: 없음

  - [ ] 9.1 전체 테스트와 등록 확인
    - _Requirements: 1.4, 23.1, 23.2, 23.3, 23.15_

  - [ ] 9.2 릴리스 점검 실행
    - _Requirements: 1.1, 1.2, 21.1, 21.4, 21.5, 22.1, 22.2, 22.4, 23.17_

  - [ ] 9.3 실제 PDF 검증
    - _Requirements: 2.1, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 23.16, 30.6_

  - [ ] 9.4 Firestore 실기 검증
    - _Requirements: 4.7, 5.10, 5.11, 5.12_

  - [ ] 9.5 반응형 QA
    - _Requirements: 15.7, 19.9, 23.18_

  - [ ] 9.6 최종 완료 보고서
    - _Requirements: 21.6, 23.16, 24.5, 24.6_

  - [ ] 9.7 최종 게이트
    - _Requirements: 24.5, 24.7, 24.8_

## Notes

- **진행 상태:** 이 문서 작성 시점의 진행 상태는 각 체크박스를 따른다. 1단계 외의 작업은 시작하지 않는다.
- **번호 대응:** 최종 보완 지시서의 개발 순서와 이 문서의 작업 번호는 다음과 같다.
  - 1단계 → 작업 1
  - 2단계 → 작업 2
  - 3단계 → 작업 3
  - 4단계 → 작업 4
  - 5단계 → 작업 5
  - 6단계 → 작업 6
  - 7단계 → 작업 7
  - 보안 트랙 → 작업 8
  - 8단계(통합 검증) → 작업 9
- **속성 테스트 대응:** 설계의 Property 1~32는 각각 정확히 한 작업에 대응한다. 1단계에서는 Property 9(작업 1.5)만 구현한다.
- **필수 테스트:** 출시 필수 검증 11개 영역의 대응은 design.md의 Testing Strategy 표를 따른다.
- **같은 파일 작업:** 같은 테스트 파일에 쓰는 작업은 서로 다른 웨이브에 둔다.
- **보안:** 보안 취약점의 상세는 이 문서에 쓰지 않는다.
- **검증 자료:** 검증용 PDF와 테스트 계정이 없으면 해당 항목은 미검증으로 남긴다.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "1.4"] },
    { "id": 1, "tasks": ["1.3"] },
    { "id": 2, "tasks": ["1.5", "1.6"] },
    { "id": 3, "tasks": ["1.7"] },
    { "id": 4, "tasks": ["2.1", "2.4"] },
    { "id": 5, "tasks": ["2.2"] },
    { "id": 6, "tasks": ["2.3", "2.5"] },
    { "id": 7, "tasks": ["2.6", "2.7"] },
    { "id": 8, "tasks": ["2.8", "2.9"] },
    { "id": 9, "tasks": ["2.10", "2.13"] },
    { "id": 10, "tasks": ["2.11"] },
    { "id": 11, "tasks": ["2.12", "2.14"] },
    { "id": 12, "tasks": ["2.15", "2.16"] },
    { "id": 13, "tasks": ["2.17"] },
    { "id": 14, "tasks": ["3.1", "3.6"] },
    { "id": 15, "tasks": ["3.2", "3.3"] },
    { "id": 16, "tasks": ["3.4"] },
    { "id": 17, "tasks": ["3.5", "3.8"] },
    { "id": 18, "tasks": ["3.7", "3.10"] },
    { "id": 19, "tasks": ["3.9"] },
    { "id": 20, "tasks": ["3.11"] },
    { "id": 21, "tasks": ["4.1"] },
    { "id": 22, "tasks": ["4.2", "4.10"] },
    { "id": 23, "tasks": ["4.3"] },
    { "id": 24, "tasks": ["4.4"] },
    { "id": 25, "tasks": ["4.5", "4.6"] },
    { "id": 26, "tasks": ["4.7", "4.11"] },
    { "id": 27, "tasks": ["4.8", "4.12"] },
    { "id": 28, "tasks": ["4.9"] },
    { "id": 29, "tasks": ["4.13"] },
    { "id": 30, "tasks": ["5.1"] },
    { "id": 31, "tasks": ["5.2", "5.12"] },
    { "id": 32, "tasks": ["5.3", "5.13"] },
    { "id": 33, "tasks": ["5.4", "5.10"] },
    { "id": 34, "tasks": ["5.5", "5.11"] },
    { "id": 35, "tasks": ["5.6"] },
    { "id": 36, "tasks": ["5.7"] },
    { "id": 37, "tasks": ["5.8"] },
    { "id": 38, "tasks": ["5.9"] },
    { "id": 39, "tasks": ["5.14"] },
    { "id": 40, "tasks": ["6.1", "6.4", "6.11"] },
    { "id": 41, "tasks": ["6.2", "6.5"] },
    { "id": 42, "tasks": ["6.3", "6.6"] },
    { "id": 43, "tasks": ["6.7", "6.12"] },
    { "id": 44, "tasks": ["6.8", "6.9", "6.13"] },
    { "id": 45, "tasks": ["6.10", "6.14"] },
    { "id": 46, "tasks": ["6.15"] },
    { "id": 47, "tasks": ["6.16"] },
    { "id": 48, "tasks": ["6.17"] },
    { "id": 49, "tasks": ["6.18"] },
    { "id": 50, "tasks": ["6.19"] },
    { "id": 51, "tasks": ["7.1"] },
    { "id": 52, "tasks": ["7.2"] },
    { "id": 53, "tasks": ["7.3", "7.5"] },
    { "id": 54, "tasks": ["7.4"] },
    { "id": 55, "tasks": ["7.6"] },
    { "id": 56, "tasks": ["7.7"] },
    { "id": 57, "tasks": ["7.8"] },
    { "id": 58, "tasks": ["8.1"] },
    { "id": 59, "tasks": ["8.2", "8.4"] },
    { "id": 60, "tasks": ["8.3"] },
    { "id": 61, "tasks": ["8.5"] },
    { "id": 62, "tasks": ["8.6"] },
    { "id": 63, "tasks": ["8.7"] },
    { "id": 64, "tasks": ["8.8"] },
    { "id": 65, "tasks": ["9.1", "9.2"] },
    { "id": 66, "tasks": ["9.3", "9.4", "9.5"] },
    { "id": 67, "tasks": ["9.6"] },
    { "id": 68, "tasks": ["9.7"] }
  ]
}
```
