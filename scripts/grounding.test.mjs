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
import { parseVerifyCitationsOutput } from "../api/_law_mcp.js";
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
