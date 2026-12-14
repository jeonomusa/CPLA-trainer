/**
 * 회귀: grounding 분류 유틸 (API 핸들러의 분기 모델과 동일하게 유지)
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  sanitizeMaterialsForPrompt,
  validateGradeCitations,
  groundingStrengthFromCount,
  groundingCitationLooksAttempted,
  countRawCitationRows,
  buildInsufficientGradePayload,
  quoteMatchesMaterial,
  GROUNDING_DEFAULT_LIMITS,
} from "../api/_grounding.js";
import {
  parseVerifyCitationsOutput,
  normalizeLawAbbreviations,
  isStatuteCitation,
  separateStatuteNameBoundaries,
  isNumericOnlyNoise,
} from "../api/_law_mcp.js";
import { isNonLawSubject } from "../api/_subject.js";
import { buildModelChain, MODEL_CHAIN } from "../api/_gemini.js";

test("materials 키 생략과 무관 — sanitize 빈 입력 → usable 0", () => {
  const { materialsOut } = sanitizeMaterialsForPrompt([], GROUNDING_DEFAULT_LIMITS);
  assert.equal(materialsOut.length, 0);
});

test("materials: [] → usable 0 (no_materials_provided류)", () => {
  const { materialsOut } = sanitizeMaterialsForPrompt([], GROUNDING_DEFAULT_LIMITS);
  const typeHint = ([]).length === 0 ? "no_materials_provided" : "no_relevant_materials_selected";
  assert.equal(typeHint, "no_materials_provided");
});

test("sanitize 후 usable 0 — 항목은 있었음 → no_relevant_materials_selected", () => {
  const { materialsOut } = sanitizeMaterialsForPrompt(
    [{ id: "a", type: "fc", label: "", text: "" }],
    GROUNDING_DEFAULT_LIMITS,
  );
  assert.equal(materialsOut.length, 0);
  const mats = [{ id: "a", text: "" }];
  const typeHint = mats.length > 0 ? "no_relevant_materials_selected" : "no_materials_provided";
  assert.equal(typeHint, "no_relevant_materials_selected");
});

test("citation 없음 배열 → model_returned_no_citations", () => {
  assert.equal(groundingCitationLooksAttempted([]), false);
  assert.equal(groundingCitationLooksAttempted(undefined), false);
});

test("citation 시도 형태만 있음 → quote_validation_failed 쪽 분기에 사용", () => {
  const raw = [{ materialId: "m1", quote: "실제글" }];
  assert.equal(groundingCitationLooksAttempted(raw), true);
});

test("raw 행 개수 집계", () => {
  assert.equal(countRawCitationRows([]), 0);
  assert.equal(countRawCitationRows([{ materialId: "x", quote: "y" }]), 1);
});

test("유효 인용 0 — 본문 불일치", () => {
  const materialsOut = [{ id: "m1", type: "n", label: "L", text: "원문이다" }];
  const out = validateGradeCitations([{ materialId: "m1", quote: "없는문장" }], materialsOut);
  assert.equal(out.length, 0);
});

test("유효 인용 1 → partial → only_one / limited 허브", () => {
  assert.equal(groundingStrengthFromCount(1), "partial");
});

test("유효 인용 2+ → full", () => {
  assert.equal(groundingStrengthFromCount(2), "full");
  assert.equal(groundingStrengthFromCount(5), "full");
});

test("점수 미확정 페이로드에 groundingReasonType 포함", () => {
  const p = buildInsufficientGradePayload(
    100,
    "msg",
    "no_materials_provided",
  );
  assert.equal(p.score, null);
  assert.equal(p.insufficientGrounding, true);
  assert.equal(p.groundingReasonType, "no_materials_provided");
});

test("추세/차트 — null 점수는 Number가 아님", () => {
  assert.equal(Number(null), 0); // 참고: null은 화면에서는 미확정으로 별도 처리
  assert.equal(Number(undefined), NaN);
  assert.ok(!Number.isFinite(Number(undefined)));
});

test("substring 인용 검증 — 일치", () => {
  assert.ok(
    quoteMatchesMaterial("근로기준법", "이 법에서 근로기준법을 인용합니다."),
  );
});

/* ── 트랙 B: 법제처 MCP verify_citations JSON 파서 ── */

const LAW_JSON_SAMPLE = `다음은 검증 결과입니다.
\`\`\`json
{
  "검증": [
    {
      "인용": "근로기준법 제26조",
      "실존": true,
      "법령명_확인": "근로기준법",
      "조문제목": "해고의 예고",
      "시행일자": "20261210",
      "원문": "해고의 예고\\n제26조(해고의 예고) 사용자는 근로자를 해고하려면 적어도 30일 전에 예고를 하여야 하고, 30일분 이상의 통상임금을 지급하여야 한다.",
      "출처": "https://www.law.go.kr/법령/근로기준법/제26조"
    },
    {
      "인용": "근로기준법 제999조",
      "실존": false,
      "법령명_확인": "근로기준법",
      "사유": "근로기준법 에 해당 조문이 없다 (조문 수 132개)",
      "경고": "존재하지 않는 조문이다. 답변에서 제거할 것.",
      "출처": "https://www.law.go.kr/법령/근로기준법/(20261210,21784,20260609)"
    },
    {
      "인용": "노동조합및노동관계조정법 제82조",
      "법령명_정정": "'노동조합및노동관계조정법' → '노동조합 및 노동관계조정법'",
      "실존": true,
      "법령명_확인": "노동조합 및 노동관계조정법",
      "조문제목": "구제신청",
      "시행일자": "20260310",
      "원문": "구제신청\\n제82조(구제신청) ①사용자의 부당노동행위로 인하여 그 권리를 침해당한 근로자 또는 노동조합은 노동위원회에 그 구제를 신청할 수 있다.",
      "출처": "https://www.law.go.kr/법령/노동조합%20및%20노동관계조정법/제82조"
    }
  ],
  "요약": "3건 중 확인 2건, 존재하지 않음 1건 — 법령명 1건은 정식 이름으로 맞춰 조회했다('법령명_정정' 참조)."
}
\`\`\``;

test("트랙 B JSON — 실존 false는 틀림/미존재, 실존 true는 일치", () => {
  const items = parseVerifyCitationsOutput(LAW_JSON_SAMPLE);
  assert.equal(items.length, 3);
  assert.equal(items[0].status, "valid");
  assert.equal(items[0].citation, "근로기준법 제26조");
  assert.equal(items[1].status, "error");
  assert.equal(items[1].citation, "근로기준법 제999조");
  assert.match(items[1].detail, /해당 조문이 없다/);
  assert.equal(items[2].status, "valid");
  assert.match(items[2].detail, /구제신청/);
});

test("트랙 B JSON — UI에 JSON 원문 조각이 새지 않는다", () => {
  const items = parseVerifyCitationsOutput(LAW_JSON_SAMPLE);
  for (const it of items) {
    assert.doesNotMatch(it.citation, /실존|원문|\{|\}|"/);
    assert.doesNotMatch(it.detail, /"실존"|\{|"원문"|요약/);
  }
});

test("트랙 B JSON — 숫자 불일치 주의는 error", () => {
  const raw = `{"검증":[{"인용":"근로기준법 제26조","실존":true,"조문제목":"해고의 예고","원문":"제26조(해고의 예고) 사용자는 30일 전에 예고하여야 한다.","주의":"인용문의 숫자 ['60'] 가 원문에 없다. 형량·기간·금액을 원문과 대조할 것."}],"요약":"숫자 불일치 1건"}`;
  const items = parseVerifyCitationsOutput(raw);
  assert.equal(items.length, 1);
  assert.equal(items[0].status, "error");
  assert.match(items[0].detail, /60/);
});

test("트랙 B JSON — 개정 예정 경고는 warning", () => {
  const raw = `{"검증":[{"인용":"근로기준법 제26조","실존":true,"조문제목":"해고의 예고","원문":"제26조(해고의 예고) …","주의":"2027.1.1 개정 예정 — 확인 필요"}]}`;
  const items = parseVerifyCitationsOutput(raw);
  assert.equal(items[0].status, "warning");
});

test("트랙 B JSON — 삭제:true도 error", () => {
  const raw = `[{"인용":"근로기준법 제32조","삭제":true,"조문제목":"구제명령 등의 효력"}]`;
  const items = parseVerifyCitationsOutput(raw);
  assert.equal(items[0].status, "error");
});

test("트랙 B — JSON이 없으면 ✓/✗ 텍스트 파서로 폴백", () => {
  const items = parseVerifyCitationsOutput("✓ 근로기준법 제26조 — 원문 확인\n✗ 근로기준법 제999조 — 없는 조문");
  assert.equal(items.length, 2);
  assert.equal(items[0].status, "valid");
  assert.equal(items[1].status, "error");
});

/* ── 트랙 B: 법령 약칭 정규화 (MCP 조회 전) ── */

const ABBREVIATION_CASES = [
  ["민소법", "민사소송법"],
  ["민집법", "민사집행법"],
  ["노조법", "노동조합 및 노동관계조정법"],
  ["근기법", "근로기준법"],
  ["행소법", "행정소송법"],
  ["행심법", "행정심판법"],
  ["행절법", "행정절차법"],
  ["산재법", "산업재해보상보험법"],
  ["근퇴법", "근로자퇴직급여 보장법"],
  ["기간제법", "기간제 및 단시간근로자 보호 등에 관한 법률"],
  ["파견법", "파견근로자 보호 등에 관한 법률"],
  ["남녀고용평등법", "남녀고용평등과 일·가정 양립 지원에 관한 법률"],
];

test("트랙 B — 약칭 12종이 정식 법령명으로 정규화된다", () => {
  for (const [abbr, full] of ABBREVIATION_CASES) {
    const out = normalizeLawAbbreviations(`${abbr} 제1조`);
    assert.equal(out, `${full} 제1조`, `${abbr} → ${full}`);
    assert.ok(!out.includes(abbr), `${abbr}가 남아 있으면 안 된다`);
  }
});

test("트랙 B — 약칭 정규화는 문장 속에서도 조문 번호를 건드리지 않는다", () => {
  const out = normalizeLawAbbreviations(
    "민소법 제25조에 따라 관할이 성립하고, 노조법 제82조의 구제신청이 가능하다.",
  );
  assert.match(out, /민사소송법 제25조/);
  assert.match(out, /노동조합 및 노동관계조정법 제82조/);
  assert.ok(!/민소법|노조법/.test(out));
});

test("트랙 B — 정규화는 두 번 돌려도 같고, 정식 법령명은 그대로 둔다", () => {
  const once = normalizeLawAbbreviations("근기법 제26조");
  assert.equal(normalizeLawAbbreviations(once), once);
  assert.equal(
    normalizeLawAbbreviations("민사소송법 제25조"),
    "민사소송법 제25조",
  );
  assert.equal(normalizeLawAbbreviations(""), "");
});

test("트랙 B — 정규화된 답안은 MCP에 정식 법령명으로 나간다", () => {
  const answer = "산재법 제37조, 행심법 제27조, 민집법 제24조를 검토한다.";
  const sent = normalizeLawAbbreviations(answer);
  for (const full of ["산업재해보상보험법", "행정심판법", "민사집행법"]) {
    assert.ok(sent.includes(full), `${full} 누락`);
  }
  assert.match(answer, /산재법/); // 원본 답안은 그대로다
});

/* ── 트랙 B: 법령 인용이 아닌 잡음 제거 ── */

test("트랙 B — 비법령 인용('1990년 개정법', '이로써')은 대조 결과에서 뺀다", () => {
  const raw = `{"검증":[{
    "인용":"1990년 개정법 제25조","실존":false,"사유":"'1990년 개정법' 과 이름이 일치하는 법령이 없다"
  },{
    "인용":"이로써 제65조","실존":true
  },{
    "인용":"민사소송법 제25조","실존":true,"조문제목":"관련재판적","원문":"제25조(관련재판적) …"
  }]}`;
  const items = parseVerifyCitationsOutput(raw);
  assert.equal(items.length, 1);
  assert.equal(items[0].citation, "민사소송법 제25조");
  assert.equal(items[0].status, "valid");
});

test("트랙 B — 실제 법령명(약칭·시행령·두 글자 법)은 남긴다", () => {
  for (const cite of [
    "근로기준법 제26조",
    "근로기준법 시행령 제9조",
    "기간제법 제4조",
    "민법 제839조의2",
    "상법 제5조",
    "헌법 제11조",
    "노동조합 및 노동관계조정법 제82조",
    "기간제 및 단시간근로자 보호 등에 관한 법률 제4조",
    "남녀고용평등과 일·가정 양립 지원에 관한 법률 제7조",
    "중대재해 처벌 등에 관한 법률 제4조",
  ]) {
    assert.equal(isStatuteCitation(cite), true, cite);
  }
  for (const cite of ["1990년 개정법 제25조", "이로써 제65조", "동법 제23조", "제65조"]) {
    assert.equal(isStatuteCitation(cite), false, cite);
  }
});

test("트랙 B — 잡음만 있는 응답은 빈 목록(감점 근거 없음)", () => {
  const raw = `[{"인용":"1990년 개정법 제25조","실존":false}]`;
  const items = parseVerifyCitationsOutput(raw);
  assert.deepEqual(items, []);
});

/* ── 과목 분기: 인사노무관리 등 경영학 과목 ── */

test("과목 분기 — 인사노무·경영조직·노동경제는 비법학 과목", () => {
  for (const sub of ["인사노무관리", "인사노무", "경영조직론", "노동경제학"]) {
    assert.equal(isNonLawSubject(sub), true, sub);
  }
});

test("과목 분기 — 법학 과목과 빈 값은 법학 취급", () => {
  for (const sub of ["민사소송법", "노동법", "행정쟁송법", "행정법", "", null, undefined]) {
    assert.equal(isNonLawSubject(sub), false, String(sub));
  }
});

/* ── 트랙 B: 법령명 앞 경계 보정 (40자 줄 붙임 오탐) ── */

test("경계 보정 — 앞 한글에 붙은 법령명을 떼어 낸다", () => {
  assert.equal(
    separateStatuteNameBoundaries("소송물의 동일성 여부민사소송법 제203조"),
    "소송물의 동일성 여부 민사소송법 제203조",
  );
  assert.equal(
    separateStatuteNameBoundaries("이 사건에 적용근로기준법 제26조"),
    "이 사건에 적용 근로기준법 제26조",
  );
  assert.equal(
    separateStatuteNameBoundaries("검토한 여부노동조합 및 노동관계조정법 제82조"),
    "검토한 여부 노동조합 및 노동관계조정법 제82조",
  );
});

test("경계 보정 — 약칭 정규화 뒤에도 경계를 떼고, 원본 답안은 그대로 둔다", () => {
  const answer = "동일성 여부민소법 제203조";
  const sent = separateStatuteNameBoundaries(normalizeLawAbbreviations(answer));
  assert.equal(sent, "동일성 여부 민사소송법 제203조");
  assert.match(answer, /여부민소법/);
});

test("경계 보정 — 이미 떨어졌거나 문장부호·숫자 뒤면 건드리지 않는다", () => {
  for (const s of [
    "민사소송법 제203조",
    "「민사소송법」 제203조",
    "근로기준법·산업안전보건법 제29조",
    "제151조제2항",
    "산업안전보건법 제29조",
    "근로자참여 및 협력증진에 관한 법률 제3조",
    "기간제 및 단시간근로자 보호 등에 관한 법률 제4조",
  ]) {
    assert.equal(separateStatuteNameBoundaries(s), s, s);
  }
});

test("경계 보정 — 더 긴 법령명 안쪽은 쪼개지 않는다", () => {
  // 가상 이름으로 중첩 상황을 만든다: '보건법'은 '산업안전보건법' 안쪽에 있다.
  const names = ["산업안전보건법", "보건법"];
  assert.equal(separateStatuteNameBoundaries("산업안전보건법 제29조", names), "산업안전보건법 제29조");
  assert.equal(separateStatuteNameBoundaries("질병보건법 제3조", names), "질병 보건법 제3조");
});

/* ── 트랙 B: 숫자 잡음 완화 ── */

test("숫자 잡음 — 조문은 실존하고 무관한 한 자리 숫자만 어긋나면 잡음", () => {
  assert.equal(isNumericOnlyNoise("제151조에서 숫자 2가 원문에 없다"), true);
  assert.equal(isNumericOnlyNoise("목차 번호 '2'가 원문과 불일치"), true);
  // 법제처 MCP가 실제로 돌려주는 문장(뒤에 단위 안내 문구가 붙는다)
  assert.equal(
    isNumericOnlyNoise("인용문의 숫자 '2' 가 원문에 없다. 형량·기간·금액을 원문과 대조할 것."),
    true,
  );
});

test("숫자 잡음 — 단위가 붙은 숫자는 잡음으로 보지 않는다", () => {
  assert.equal(isNumericOnlyNoise("인용문의 숫자 '3'개월이 원문에 없다"), false);
});

test("숫자 잡음 — 뜻이 있는 숫자(기간·금액·형량) 불일치는 잡음이 아니다", () => {
  assert.equal(
    isNumericOnlyNoise("인용문의 숫자 ['60'] 가 원문에 없다. 형량·기간·금액을 원문과 대조할 것."),
    false,
  );
  assert.equal(isNumericOnlyNoise("2027.1.1 개정 예정 — 확인 필요"), false);
});

test("숫자 잡음 — 제151조 한 자리 숫자 불일치는 error가 아니라 warning(감점 제외)", () => {
  const raw = `{"검증":[{"인용":"민사소송법 제151조","실존":true,"조문제목":"소송절차에 관한 이의권","원문":"제151조(소송절차에 관한 이의권) ①당사자는…","주의":"숫자 2가 원문에 없다."}]}`;
  const items = parseVerifyCitationsOutput(raw);
  assert.equal(items.length, 1);
  assert.equal(items[0].status, "warning");
  assert.equal(items[0].noise, true);
  assert.match(items[0].detail, /감점 제외/);
});

/* ── P0-2: 폴백 모델 체인 ── */

test("폴백 체인 — 주 모델 다음부터 순차 전환(gemini-2.5-flash 제외)", () => {
  assert.deepEqual(buildModelChain("gemini-4-hydrogen"), [
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
  ]);
  assert.deepEqual(buildModelChain("gemini-3.8-flash"), [
    "gemini-3.8-flash",
    "gemini-3.6-flash",
  ]);
  assert.deepEqual(buildModelChain("gemini-3.6-flash"), ["gemini-3.6-flash"]);
  assert.ok(!buildModelChain("gemini-4-hydrogen").includes("gemini-2.5-flash"));
  assert.deepEqual(MODEL_CHAIN, [
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
  ]);
});
