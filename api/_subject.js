/**
 * 과목 분류 — 채점 트랙 분기용
 *
 * 공인노무사 2차 선택과목 중 인사노무관리(경영조직·노동경제 포함)는 법학 과목이 아니다.
 * - 법제처 조문 대조(트랙 B) 대상이 아니고
 * - 법적 근거(law) 영역도 조문·판례가 아니라 이론·학자·모형·인사제도·사례 적용으로 채점해야 한다.
 * 프론트엔드(js/app.js, js/grading-pipeline.js)에도 같은 판별식이 있으니 함께 고칠 것.
 */
export const NON_LAW_SUBJECT_PATTERN = /인사노무|경영조직|노동경제/;

/** 인사노무관리 등 경영학 계열 과목인지 */
export function isNonLawSubject(subject) {
  return NON_LAW_SUBJECT_PATTERN.test(String(subject || ""));
}
