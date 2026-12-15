/**
 * 통합 학습자료실 Phase 1 — PDF 추출·경계 검증·배점표 검증 단위 테스트
 *
 * 브라우저에 그대로 배포되는 js/pdf-extract.js · js/rubric-verify.js 를 같은 파일 그대로 vm 으로 읽어
 * 검증한다(별도 사본을 테스트하지 않는다). 서버 쪽 api/_anchor.js 와 결과가 같은지도 함께 본다.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { buildNormIndex as serverBuildNormIndex, findQuote as serverFindQuote, sliceByAnchors as serverSlice } from "../api/_anchor.js";

function loadClassicScript(relativePath, globalName) {
  const code = readFileSync(new URL(relativePath, import.meta.url), "utf8");
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const api = sandbox.window[globalName];
  if (!api) throw new Error(`${globalName} not exposed by ${relativePath}`);
  return api;
}

const PX = loadClassicScript("../js/pdf-extract.js", "CPLAPdfExtract");
const RV = loadClassicScript("../js/rubric-verify.js", "CPLARubricVerify");

/** vm 안에서 만들어진 배열/객체를 이쪽 realm 의 순수 값으로 바꿔 비교한다 */
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

/** pdf.js text item 흉내 — x, y, 폭, 높이, 글자 */
function item(str, x, y, w = str.length * 10, h = 10) {
  return { str, transform: [h, 0, 0, h, x, y], width: w, height: h };
}

/** 한 줄을 글자 단위로 쪼갠 아이템 목록(실제 PDF와 비슷하게) */
function splitLine(text, x, y, size = 10) {
  return text.split("").map((ch, i) => item(ch, x + i * size * 0.9, y, size * 0.9, size));
}

// ------------------------------------------------------------------ 1. 레이아웃 복원

test("레이아웃: baseline 이 같은 아이템을 한 줄로 묶고 x 순서를 지킨다", () => {
  const items = [item("둘째", 75, 700), item("첫째", 50, 700), item("아랫줄", 50, 680)];
  const out = PX.assemblePageText(items);
  assert.equal(out.lines.length, 2);
  assert.match(out.lines[0].text, /^첫째\s+둘째$/);
  assert.equal(out.lines[1].text, "아랫줄");
  assert.equal(out.text, "첫째 둘째\n아랫줄");
});

test("레이아웃: 글자 단위로 쪼개진 한글 문장도 띄어쓰기 없이 붙는다", () => {
  const items = splitLine("자원기반관점의의의", 50, 700);
  const out = PX.assemblePageText(items);
  assert.equal(out.lines[0].text, "자원기반관점의의의");
});

test("레이아웃: 표 칸 사이의 큰 간격은 탭으로 남는다", () => {
  const items = [item("제1문", 50, 700, 40), item("7점", 200, 700, 20), item("- 의의 서술", 300, 700, 60)];
  const out = PX.assemblePageText(items);
  assert.equal(out.lines[0].text, "제1문\t7점\t- 의의 서술");
  assert.equal(out.lines[0].cells, 3);
});

test("레이아웃: 페이지 번호 태깅용 줄 정보(y·x0·x1)를 남긴다", () => {
  const out = PX.assemblePageText([item("가", 50, 700, 10), item("나", 60, 700, 10)]);
  assert.equal(typeof out.lines[0].y, "number");
  assert.equal(out.lines[0].x0, 50);
  assert.equal(out.lines[0].x1, 70);
});

test("레이아웃: 긴 원문을 절단하지 않는다(3,000자·15,000자 제한 없음)", () => {
  const long = "가".repeat(40000);
  const items = splitLine(long, 50, 700, 5).slice(0, 40000);
  const out = PX.assemblePageText(items);
  assert.equal(out.text.length, 40000);
  assert.equal(out.stats.chars, 40000);
});

test("레이아웃: 세로 간격이 큰 곳을 문단 후보로 표시한다", () => {
  const items = [
    ...splitLine("첫 문단 첫 줄", 50, 700),
    ...splitLine("첫 문단 둘째 줄", 50, 688),
    ...splitLine("둘째 문단", 50, 640),
  ];
  const out = PX.assemblePageText(items);
  assert.equal(out.lines.length, 3);
  assert.deepEqual(plain(out.paragraphBreaks), [2]);
});

// ------------------------------------------------------------------ 2. 페이지 신호

test("신호: 이미지가 없고 표 줄이 많으면 표 페이지로 본다", () => {
  const text = Array.from({ length: 10 }, (_, i) => `제${i}문\t7점\t내용`).join("\n");
  const layout = PX.assemblePageText([item("x", 0, 0)]);
  const cls = PX.classifyPage({
    text,
    layout: { ...layout, stats: { lines: 10, tableLines: 8 } },
    ops: { image: 0, vector: 120, total: 0 },
  });
  assert.equal(cls.kind, "text");
  assert.equal(cls.flags.tableLikely, true);
  assert.equal(cls.review, "check_original");
});

test("신호: 텍스트가 깨지고 이미지가 있으면 스캔 페이지(OCR 필요)로 본다", () => {
  const garbled = '" #$ %& \'( #)\n* .+,- *\n4302/1\n5 6 7 8 9;< 77= >?@ 5';
  const cls = PX.classifyPage({ text: garbled, ops: { image: 2, vector: 14, total: 0 } });
  assert.equal(cls.kind, "scan");
  assert.equal(cls.review, "needs_ocr");
  assert.equal(cls.flags.garbledText, true);
});

test("신호: 텍스트+이미지 혼합 페이지는 원본 확인 표시를 단다", () => {
  const text = "설문 2)의 해결\nI. 기존 전략이론과 자원기반관점의 차이점\n".repeat(10);
  const cls = PX.classifyPage({ text, ops: { image: 1, vector: 44, total: 0 } });
  assert.equal(cls.kind, "text+image");
  assert.equal(cls.review, "check_original");
  assert.equal(cls.flags.figureLikely, true);
});

test("신호: 빈 페이지는 수동 확인으로 표시한다", () => {
  const cls = PX.classifyPage({ text: "", ops: { image: 0, vector: 0, total: 0 } });
  assert.equal(cls.kind, "empty");
  assert.equal(cls.review, "needs_manual");
});

test("신호: operator list 를 이름으로 집계한다", () => {
  const OPS = { paintImageXObject: 85, constructPath: 91, fill: 20, stroke: 21, setFillRGBColor: 7 };
  const ops = PX.summarizeOperators([85, 85, 91, 21, 7, 91, 20], OPS);
  assert.equal(ops.image, 2);
  assert.equal(ops.vector, 4);
  assert.equal(ops.byName.constructPath, 2);
});

// ------------------------------------------------------------------ 3. 회차 감지

function pagesOf(spec) {
  return spec.map(([page, text]) => ({ page, text }));
}

test("회차: '제N회' 표지 페이지에서 경계를 만든다", () => {
  const pages = pagesOf([
    [1, "[제1회 모의고사 채점기준표]\n문항 최고배점"],
    [2, "제1문. 기업 내부 환경을 이해하기 위한"],
    [21, "수험생 답안"],
    [22, "GS 2기 (주말반) 제2회. 직무설계, 인력계획, 모집\n[제2회 모의고사 채점기준표]"],
    [40, "마지막 페이지"],
  ]);
  const { rounds } = PX.detectRounds(pages);
  assert.equal(rounds.length, 2);
  assert.deepEqual([rounds[0].startPage, rounds[0].endPage], [1, 21]);
  assert.deepEqual([rounds[1].startPage, rounds[1].endPage], [22, 40]);
  assert.equal(rounds[0].confidence, 0.9);
  assert.match(rounds[0].title, /인사관리|모의고사|채점/);
});

test("회차: '채점평' 표지는 새 회차로 보지 않는다", () => {
  const pages = pagesOf([
    [1, "GS 2기 (주말반)\t제1회. 인사관리의 의의\n[제1회 모의고사 채점기준표]"],
    [2, "제1문. 문제"],
    [8, "GS 2기 제1회 모의고사 채점평\n경영학박사 최중락"],
    [10, "수험생 답안"],
    [22, "GS 2기 (주말반)\t제2회. 직무설계"],
  ]);
  const { rounds } = PX.detectRounds(pages);
  assert.equal(rounds.length, 2);
  assert.deepEqual([rounds[0].startPage, rounds[0].endPage], [1, 21]);
  assert.equal(rounds[0].embeddedOtherRounds.some((m) => m.page === 8), false);
});

test("회차: 범위 안에 섞인 다른 회차 자료를 표시한다", () => {
  const pages = pagesOf([
    [1, "GS 2기 (주말반)\t제1회. 인사관리의 의의"],
    [5, "- 제 2 회 (4월 18일 시행) -"],
    [9, "GS 2기 (주말반)\t제2회. 직무설계"],
  ]);
  const { rounds } = PX.detectRounds(pages);
  assert.equal(rounds[0].embeddedOtherRounds.length, 1);
  assert.equal(rounds[0].embeddedOtherRounds[0].page, 5);
});

test("회차: 표지가 없으면 전체를 한 회차로 두고 수동 확인을 요청한다", () => {
  const pages = pagesOf([
    [1, "표지"],
    [2, "본문"],
  ]);
  const res = PX.detectRounds(pages);
  assert.equal(res.needsManual, true);
  assert.equal(res.rounds.length, 1);
  assert.equal(res.rounds[0].confidence, 0.2);
});

test("회차: 범위를 벗어난 값은 페이지 수 안으로 자르고 겹침은 경고한다", () => {
  const res = PX.sanitizeRounds(
    [
      { roundNo: 1, startPage: 1, endPage: 30 },
      { roundNo: 2, startPage: 25, endPage: 99 },
    ],
    40
  );
  assert.equal(res.rounds[1].endPage, 40);
  assert.equal(res.warnings[0].code, "round_overlap");
});

// ------------------------------------------------------------------ 4. 머리말·꼬리말

test("머리말/꼬리말: 페이지마다 반복되는 줄을 찾아낸다", () => {
  const body = ["가", "나", "다", "라", "마"];
  const pages = [1, 2, 3, 4, 5].map((p) => ({
    page: p,
    text: `2026 인사노무관리론 담당: 최중락 박사\n본문 ${body[p - 1]} 문단\n2025 대비 인사노무관리론 GS 2기(최중락 박사)_${p}\nMaster the horse, and you’ll master the ride.`,
  }));
  const rep = PX.detectRepeatedLines(pages, { minCount: 3 });
  assert.ok(rep.headers.length >= 1);
  const stripped = PX.stripRepeatedLines(pages, rep);
  assert.equal(stripped[0].removed >= 1, true);
  assert.ok(stripped[0].text.includes("본문 가 문단"));
});

// ------------------------------------------------------------------ 5. 원문 인용 검증

const DOC = [
  "[제1회 모의고사 채점기준표]",
  "문항 최고배점 채점요소 점수처리",
  "제1문 – 1) 7점 - RBV의 의의(대목차 I)",
  "제1문. 기업 내부 환경을 이해하기 위한 대표적인 관점으로 자원기반관점이 있다. (총 25점)",
  "설문 1)의 해결",
  "I. 자원기반관점의 의의",
  "자원기반관점(resource-based view)은 기업이 경쟁사가 가지지 못한 자원을 보유함으로써 경쟁우위를 확보할 수 있다는 이론적 관점이다.",
  "GS 2기 제1회 모의고사 채점평",
  "제1문은 자원기반관점의 기본 가정과 VRIO 모형을 평가하는 문제였다.",
  "수험생 우수답안",
  "본 답안은 자원기반관점을 …",
].join("\n");

test("인용: 공백이 달라도 원문 위치를 찾는다", () => {
  const q = PX.findQuote(DOC, "자원기반관점(resource-based view)은  기업이 경쟁사가");
  assert.equal(q.found, true);
  assert.equal(DOC.slice(q.start, q.end).startsWith("자원기반관점(resource-based"), true);
});

test("인용: 없는 문장은 found=false 로 돌려준다(추측 금지)", () => {
  const q = PX.findQuote(DOC, "강사가 존재하지 않는 문장을 지어냈다");
  assert.equal(q.found, false);
  assert.equal(q.reason, "not_found");
});

test("경계: 시작·끝 인용으로 원문 구간을 그대로 잘라낸다", () => {
  const r = PX.sliceByAnchors(DOC, "제1문. 기업 내부 환경을", "(총 25점)");
  assert.equal(r.ok, true);
  assert.equal(r.text.startsWith("제1문. 기업 내부 환경을"), true);
  assert.equal(r.text.endsWith("(총 25점)"), true);
});

test("경계: 끝 인용이 시작보다 앞이면 실패로 처리한다", () => {
  const r = PX.sliceByAnchors(DOC, "GS 2기 제1회 모의고사 채점평", "제1문. 기업 내부 환경을");
  assert.equal(r.ok, false);
  assert.equal(r.reason, "anchors_out_of_order");
});

test("분리: 4종 경계를 원문 오프셋으로 확정하고 겹침·실패를 경고한다", () => {
  const res = PX.resolveSegments(DOC, [
    { type: "score_table", startAnchor: "[제1회 모의고사 채점기준표]", endAnchor: "제1문 – 1) 7점 - RBV의 의의(대목차 I)" },
    { type: "question", startAnchor: "제1문. 기업 내부 환경을", endAnchor: "(총 25점)" },
    { type: "model_answer", startAnchor: "설문 1)의 해결", endAnchor: "이론적 관점이다." },
    { type: "instructor_feedback", startAnchor: "GS 2기 제1회 모의고사 채점평", endAnchor: "평가하는 문제였다." },
    { type: "student_answer", startAnchor: "수험생 우수답안", endAnchor: "자원기반관점을 …" },
    { type: "model_answer", startAnchor: "이 문장은 원문에 없다", endAnchor: "" },
  ]);
  assert.equal(res.segments.length, 5);
  assert.equal(plain(res.segments.map((s) => s.type)).join(","), "score_table,question,model_answer,instructor_feedback,student_answer");
  assert.equal(res.segments.find((s) => s.type === "student_answer").chars > 0, true);
  assert.equal(res.warnings.some((w) => w.code === "segment_anchor_failed"), true);
});

test("검증: 잘라낸 구간이 원문과 글자 단위로 같은지 확인한다", () => {
  const segs = PX.resolveSegments(DOC, [
    { type: "question", startAnchor: "제1문. 기업 내부 환경을", endAnchor: "(총 25점)" },
  ]).segments;
  const v = PX.verifyAgainstSource(DOC, segs);
  assert.equal(v.ok, true);
  assert.equal(v.results[0].identical, true);

  const tampered = [{ ...segs[0], text: segs[0].text.replace("기업 내부 환경", "기업 외부 환경") }];
  const v2 = PX.verifyAgainstSource(DOC, tampered);
  assert.equal(v2.ok, false);
  assert.equal(v2.mismatched.length, 1);
});

test("검증: 구간이 회차 전체를 덮는지 빈틈을 계산한다", () => {
  const segs = PX.resolveSegments(DOC, [
    { type: "question", startAnchor: "제1문. 기업 내부 환경을", endAnchor: "(총 25점)" },
  ]).segments;
  const cov = PX.coverageReport(0, DOC.length, segs);
  assert.equal(cov.complete, false);
  assert.equal(cov.gaps.length, 2);
  assert.equal(cov.covered + cov.gaps.reduce((n, g) => n + g.chars, 0), DOC.length);
});

test("검증: 브라우저·서버 두 구현의 인용 결과가 같다", () => {
  const cases = [
    ["자원기반관점(resource-based view)은 기업이", "이론적 관점이다."],
    ["[제1회 모의고사 채점기준표]", "제1문 – 1) 7점"],
    ["없는 인용", "정말로 없는 인용"],
  ];
  for (const [a, b] of cases) {
    const c = PX.sliceByAnchors(DOC, a, b);
    const s = serverSlice(DOC, a, b);
    assert.equal(c.ok, s.ok);
    if (c.ok) {
      assert.equal(c.start, s.start);
      assert.equal(c.end, s.end);
      assert.equal(c.text, s.text);
    }
  }
  const cn = PX.buildNormIndex(DOC);
  const sn = serverBuildNormIndex(DOC);
  assert.equal(cn.norm, sn.norm);
  assert.deepEqual(Array.from(cn.map), Array.from(sn.map));
  assert.equal(PX.findQuote(DOC, "수험생 우수답안").start, serverFindQuote(DOC, "수험생 우수답안").start);
});

// ------------------------------------------------------------------ 6. 배점표 검증

/**
 * 검증 자료(GS2기 제1회)의 배점 구조를 같은 숫자로 축약한 표본.
 * 문항 7+18+3+12+8 = 48 (시험 명시 50), VRIO 소계 16 vs 세부 14, 도식화 가산 1.
 */
const SCORE_TABLE = [
  "[제1회 모의고사 채점기준표]",
  "문항\t최고배점\t채점요소\t점수처리",
  "제1문 – 1)\t- RBV의 의의(대목차 I) : 이론의\t- 각 항목별 배점대로",
  "자원의 이질성과\t의의(1점), 학자(펜로즈와 바니)(1점),\t점수부여할 것",
  "비이동성\t종래의 관점(=종업원은 비용)에서 바뀌었음(1점)",
  "7점\t- 자원의 이질성: 자원은 두 기업에 동시에 존재하기가 어렵고 그 속성도 다름 (2점)",
  "- 자원의 비이동성: 타 조직의 자원을 흡수하거나 활용하는 것이 어려움 (2점)",
  "제1문 – 2)\t- 기존의 전략이론: 포터의 5-forces (2점)",
  "VRIO 모형\t- 기존이론에 대비하여 내부자원 중심의 이론이 어떻게 다른지 언급 (2점)",
  "- VRIO: 총 16점",
  "18점",
  "1) Value : Rent개념 등을 포함하여 설명 (3점)",
  "2) Rare: 의미 서술 (3점)",
  "3) Inimitable : 의미 서술 (3점), 모방불가의 3대 요인(박스 안 가점포인트) 설명 (2점)",
  "4) 대체불가능성: 의미 서술 (3점)",
  "제2문 (1)\t- 직무평가의 의의를 제대로 서술 (2점)",
  "직무평가의 개념 \t3점\t- 직무평가의 중요성이나 관련기법을 개략적으로 소개 (1점)",
  "제2문 (2)\t- 4가지 직무평가 기법의 도식화 (1점)",
  "직무평가 4가지\t- 서열법의 개념, 기법, 장단점 (3점)",
  "기법의 소개\t- 분류법의 개념, 특징, 장단점 (3점)\t- 도식화까지 하면 1점",
  "- 점수법의 개념, 절차, 장단점 (3점)\t가점이 되어 총 13점을",
  "- 요소비교법의 개념, 절차, 장단점 (3점)\t부여",
  "12점",
  "제2문 (3)\t예시답안 마지막 페이지 하단의 표를 참고하여 답안을 서술할 것\t- 비교항목 1개당 2점,",
  "4가지 기법의 비교\t- 채점기준에서 제시한 4개 항목을 모두 쓰면 8점 부여",
  "8점",
  "2025 대비 인사노무관리론 GS 2기(최중락 박사)_1",
].join("\n");

test("배점표: 행별 최고배점·세부 항목 합계를 읽는다", () => {
  const parsed = RV.parseScoreTable(SCORE_TABLE);
  assert.equal(parsed.rows.length, 5);
  assert.deepEqual(
    plain(parsed.rows.map((r) => [r.maxScore, r.itemsSum])),
    [
      [7, 7],
      [18, 18],
      [3, 3],
      [12, 13],
      [8, 0],
    ]
  );
});

test("배점표: VRIO 소계 16점 vs 세부 14점 불일치를 경고한다(자동 보정 없음)", () => {
  const res = RV.verifyRubric(SCORE_TABLE, { statedTotal: 50 });
  const sub = res.warnings.find((w) => w.code === "subtotal_mismatch");
  assert.ok(sub, "subtotal_mismatch 경고가 있어야 한다");
  assert.equal(sub.stated, 16);
  assert.equal(sub.actual, 14);
  assert.match(sub.message, /소계는 16점이나 실제 세부 항목 합계는 14점/);
});

test("배점표: 12점 행의 세부 13점(도식화 가산)과 시험 총점 50 vs 48 을 함께 경고한다", () => {
  const res = RV.verifyRubric(SCORE_TABLE, { statedTotal: 50 });
  const row = res.warnings.find((w) => w.code === "row_max_mismatch" && w.stated === 12);
  assert.ok(row);
  assert.equal(row.actual, 13);
  const total = res.warnings.find((w) => w.code === "total_mismatch");
  assert.ok(total);
  assert.equal(total.stated, 50);
  assert.equal(total.actual, 48);
  assert.equal(total.withBonus, 49);
  assert.equal(res.totals.bonusTotal, 1);
});

test("배점표: 문제 원문의 (총 25점)을 읽어 시험 배점을 스스로 계산한다", () => {
  const questionText = "제1문. 기업 내부 환경을 … (총 25점)\n제2문. 직무평가의 네 기법을 … (총 25점)";
  const totals = RV.parseQuestionTotals(questionText);
  assert.deepEqual(plain(totals.map((t) => t.points)), [25, 25]);
  const res = RV.verifyRubric(SCORE_TABLE, { questionText });
  assert.equal(res.totals.statedTotal, 50);
  assert.equal(res.totals.rowScoreSum, 48);
});


test("배점표: 제2문처럼 '(25점)'으로 끝나는 문항 배점도 시험 총점에 포함한다", () => {
  const questionText = [
    "제1문. 기업 내부 환경을 이해하기 위한 대표적인 관점으로 자원기반관점이 있다. (총 25점) [2024년 5급공채 변형] 1) 자원기반관점의 의의를 설명하시오. (7점) 2) VRIO 모형을 설명하시오. (18점)",
    "제2문. 직무평가의 네 기법을 비교유형, 요소의 유무, 표준척도의 유무와 내용, 타 기법과의 유사성 등의 측면에서 비교하시오. (25점)",
  ].join("\n\n");
  const totals = RV.parseQuestionTotals(questionText);
  assert.deepEqual(plain(totals.map((t) => t.points)), [25, 25]);
  const res = RV.verifyRubric(SCORE_TABLE, { questionText });
  assert.equal(res.totals.statedTotal, 50);
});

test("배점표: 맞는 표에는 경고를 내지 않는다", () => {
  const okTable = ["제1문 – 1)\t- 의의 서술 (2점)", "7점", "- 개념 설명 (3점), 예시 (2점)", "제2문 (1)\t- 정의 (3점)", "3점"].join("\n");
  const res = RV.verifyRubric(okTable, { statedTotal: 10 });
  assert.equal(res.warnings.length, 0);
  assert.equal(res.totals.rowScoreSum, 10);
});

test("배점표: 범위·선택 배점은 합산하지 않고 불명확 표기로 남긴다", () => {
  const table = ["제1문 – 1)\t- 논점 서술 (3~5점)", "5점"].join("\n");
  const res = RV.verifyRubric(table, { statedTotal: 5 });
  assert.equal(res.warnings.some((w) => w.code === "ambiguous_score"), true);
});

// ------------------------------------------------------------------ 7. 채점 자료 길이

test("채점 조합: 28,000자를 넘기면 자르지 않고 초과를 알린다", () => {
  const parts = {
    modelAnswer: "가".repeat(20000),
    feedback: "나".repeat(5000),
    scoreTable: "다".repeat(5000),
  };
  const built = RV.buildGradingRubric(parts, 28000);
  assert.equal(built.exceeded, true);
  assert.equal(built.text.length, built.length);
  assert.ok(built.length > 28000);
  assert.ok(built.text.includes("다".repeat(5000)));
  assert.ok(built.message.includes("자동으로 자르지 않았습니다"));
});

test("채점 조합: 구분자와 제목까지 합산한다", () => {
  const built = RV.buildGradingRubric({ modelAnswer: "본문", scoreTable: "표" }, 28000);
  assert.ok(built.text.includes("[기본 모범답안]"));
  assert.ok(built.text.includes("[강사 배점표]"));
  assert.equal(built.exceeded, false);
});

test("길이 가드: 한도를 넘으면 자르지 않고 초과 사실만 돌려준다", () => {
  const res = PX.checkLength("가".repeat(20000), 15000, "회차 원문");
  assert.equal(res.exceeded, true);
  assert.equal(res.length, 20000);
  assert.match(res.message, /자동으로 자르지 않았습니다/);
});

// ------------------------------------------------------------------ 8. 문서 합성

test("문서 합성: 페이지 오프셋으로 원문 위치를 되돌릴 수 있다", () => {
  const pages = [
    { page: 1, text: "첫 페이지" },
    { page: 2, text: "둘째 페이지" },
  ];
  const doc = PX.composeDocument(pages);
  assert.equal(doc.documentText, "첫 페이지\n둘째 페이지");
  assert.equal(doc.pageOfOffset(0), 1);
  assert.equal(doc.pageOfOffset(doc.documentText.indexOf("둘째")), 2);
});

test("문서 합성: AI 전달용 표지는 원문 오프셋 계산에 섞지 않는다", () => {
  const marked = PX.buildMarkedText([
    { page: 1, text: "가" },
    { page: 2, text: "나" },
  ]);
  assert.equal(marked.text, "[p.1]\n가\n[p.2]\n나");
  assert.deepEqual(plain(marked.omittedPages), []);
});

// ------------------------------------------------------------------ 9. API mode (가짜 Gemini 응답)

process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "test-key";
const { default: apiHandler } = await import("../api/process-ai-convert.js");

/** Gemini 호출을 가로채 지정한 JSON 을 돌려주는 fetch 스텁 */
function stubGemini(responder) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const payload = JSON.parse(init.body);
    calls.push({ url, payload });
    const answer = responder(payload, calls.length);
    return {
      ok: true,
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] }),
    };
  };
  return calls;
}

function callApi(body) {
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(payload) {
      this.raw = payload;
    },
  };
  return apiHandler({ method: "POST", body }, res).then(() => ({
    status: res.statusCode,
    json: res.raw ? JSON.parse(res.raw) : null,
  }));
}

test("API: 기존 exam mode 응답 형태를 그대로 유지한다", async () => {
  const calls = stubGemini(() => ({ results: [{ question: "문제 1", rubric: "모범답안 1" }] }));
  const out = await callApi({ subject: "인사노무관리", mode: "exam", sourceText: "내용" });
  assert.equal(out.status, 200);
  assert.deepEqual(plain(out.json), { results: [{ subject: "인사노무관리", question: "문제 1", rubric: "모범답안 1" }] });
  assert.ok(calls[0].payload.contents[0].parts[0].text.includes("모범답안"));
});

test("API: 알 수 없는 mode 는 기존과 같은 400 을 준다", async () => {
  const out = await callApi({ subject: "인사노무관리", mode: "nope", sourceText: "내용" });
  assert.equal(out.status, 400);
  assert.match(out.json.message, /Invalid mode/);
});

test("API: detect_rounds — 근거 문구를 원문에서 검증하고 못 찾으면 경고한다", async () => {
  stubGemini(() => ({
    exam: { year: "2026", course: "GS 2기", instructor: "최중락" },
    rounds: [
      { roundNo: 1, title: "인사관리의 의의", startPage: 1, endPage: 21, confidence: 0.9, evidence: "제1회 모의고사 채점기준표" },
      { roundNo: 2, title: "직무설계", startPage: 22, endPage: 40, confidence: 0.8, evidence: "원문에 없는 문구" },
    ],
  }));
  const out = await callApi({
    subject: "인사노무관리",
    mode: "detect_rounds",
    pageCount: 40,
    pageIndex: [
      { page: 1, text: "[제1회 모의고사 채점기준표] 문항 최고배점" },
      { page: 22, text: "GS 2기 (주말반) 제2회. 직무설계, 인력계획" },
    ],
  });
  assert.equal(out.status, 200);
  assert.equal(out.json.rounds[0].evidenceVerified, true);
  assert.equal(out.json.rounds[1].evidenceVerified, false);
  assert.equal(out.json.warnings[0].code, "round_evidence_unverified");
  assert.equal(out.json.exam.instructor, "최중락");
});

test("API: extract_boundaries — AI 인용을 원문 오프셋으로 확정한다", async () => {
  const pages = [
    { page: 1, text: "[제1회 모의고사 채점기준표]\n제1문 – 1) 7점" },
    { page: 2, text: "제1문. 기업 내부 환경을 이해하기 위한 문제다. (총 25점)\n설문 1)의 해결\nI. 자원기반관점의 의의" },
    { page: 3, text: "GS 2기 제1회 모의고사 채점평\n제1문은 자원기반관점을 평가하는 문제였다." },
  ];
  stubGemini(() => ({
    segments: [
      { type: "score_table", startAnchor: "[제1회 모의고사 채점기준표]", endAnchor: "제1문 – 1) 7점", confidence: 0.9 },
      { type: "question", startAnchor: "제1문. 기업 내부 환경을", endAnchor: "(총 25점)", confidence: 0.9 },
      { type: "instructor_feedback", startAnchor: "GS 2기 제1회 모의고사 채점평", endAnchor: "평가하는 문제였다.", confidence: 0.8 },
      { type: "model_answer", startAnchor: "이 구간은 원문에 없다", confidence: 0.5 },
    ],
  }));
  const out = await callApi({
    subject: "인사노무관리",
    mode: "extract_boundaries",
    roundLabel: "제1회 모의고사",
    startPage: 1,
    endPage: 3,
    pages,
    pageKinds: ["1쪽 scan 아님"],
  });
  const doc = pages.map((p) => p.text).join("\n");
  assert.equal(out.status, 200);
  assert.equal(out.json.textLength, doc.length);
  assert.equal(out.json.segments.length, 3);
  const question = out.json.segments.find((s) => s.type === "question");
  assert.equal(doc.slice(question.start, question.end), "제1문. 기업 내부 환경을 이해하기 위한 문제다. (총 25점)");
  assert.equal(question.anchorsVerified, true);
  assert.equal(question.page, 2);
  assert.equal(out.json.warnings.some((w) => w.code === "segment_anchor_failed"), true);
});

test("API: extract_boundaries — 경계 인용을 못 찾으면 한 번만 다시 요청해 복구한다", async () => {
  const pages = [
    { page: 1, text: "[제1회 모의고사 채점기준표]\n제1문 – 1) 7점\n2025 대비 인사노무관리론 GS 2기(최중락 박사)_1" },
    { page: 2, text: "제1문. 문제 본문" },
  ];
  const calls = stubGemini((payload, n) =>
    n === 1
      ? {
          segments: [
            { type: "score_table", startAnchor: "[제1회 모의고사 채점기준표]", endAnchor: "원문에 없는 끝 인용" },
            { type: "question", startAnchor: "제1문. 문제 본문" },
          ],
        }
      : { segments: [{ type: "score_table", startAnchor: "[제1회 모의고사 채점기준표]", endAnchor: "2025 대비 인사노무관리론 GS 2기(최중락 박사)_1" }] }
  );
  const out = await callApi({
    subject: "인사노무관리",
    mode: "extract_boundaries",
    roundLabel: "제1회 모의고사",
    pages,
  });
  assert.equal(calls.length, 2);
  assert.equal(out.json.repairAttempted, true);
  const table = out.json.segments.find((s) => s.type === "score_table");
  assert.ok(table, "보정 후 배점표 구간이 잡혀야 한다");
  assert.equal(table.repaired, true);
  assert.equal(table.end - table.start, pages[0].text.length);
  assert.equal(out.json.warnings.filter((w) => w.code === "segment_anchor_failed").length, 1);
});

test("API: extract_boundaries — 한도를 넘으면 자르지 않고 413 으로 알린다", async () => {
  stubGemini(() => ({ segments: [] }));
  const out = await callApi({
    subject: "인사노무관리",
    mode: "extract_boundaries",
    pages: [{ page: 1, text: "가".repeat(160000) }],
  });
  assert.equal(out.status, 413);
  assert.match(out.json.message, /자동으로 자르지 않았습니다/);
});

test("API: extract_boundaries — 구간 밖에 남은 배점 표기를 잘린 경계 후보로 경고한다", async () => {
  const pages = [
    { page: 1, text: "[제1회 모의고사 채점기준표]\n제1문 – 1) 7점" },
    { page: 2, text: "제2문 (3)\t- 비교 서술\n8점\n2025 대비 인사노무관리론 GS 2기(최중락 박사)_2" },
  ];
  stubGemini(() => ({ segments: [{ type: "score_table", startAnchor: "[제1회 모의고사 채점기준표]", endAnchor: "제1문 – 1) 7점" }] }));
  const out = await callApi({ subject: "인사노무관리", mode: "extract_boundaries", pages, repair: false });
  const suspect = out.json.warnings.find((w) => w.code === "segment_tail_suspect");
  assert.ok(suspect, "잘린 경계 후보 경고가 있어야 한다");
  assert.match(suspect.message, /8점/);
});

test("API: extract_rubric_structure — 항목 인용을 원문 줄로 되돌린다", async () => {
  const rubricText = ["[제1회 모의고사 채점기준표]", "제1문 – 2)\t- VRIO: 총 16점", "1) Value : Rent개념 등을 포함하여 설명 (3점)"].join("\n");
  stubGemini(() => ({
    rows: [
      {
        label: "제1문 – 2) VRIO 모형",
        labelAnchor: "제1문 – 2)",
        maxScoreAsWritten: "18점",
        items: [{ labelAnchor: "1) Value", lineAnchor: "1) Value : Rent개념", pointsAsWritten: "(3점)" }],
      },
    ],
    totals: [{ label: "VRIO", pointsAsWritten: "16점", lineAnchor: "- VRIO: 총 16점" }],
  }));
  const out = await callApi({ subject: "인사노무관리", mode: "extract_rubric_structure", rubricText });
  assert.equal(out.status, 200);
  assert.equal(out.json.structure.rows[0].items[0].line, "1) Value : Rent개념 등을 포함하여 설명 (3점)");
  assert.equal(out.json.structure.totals[0].line, "제1문 – 2)\t- VRIO: 총 16점");
});

test("API: analyze_visual_page — AI 해석임을 표시해 돌려준다", async () => {
  const calls = stubGemini(() => ({ hasFigure: true, hasTable: false, kinds: ["도식"], description: "자원 이질성과 VRIO 관계 도식", labels: ["Firm Resource Heterogeneity"] }));
  const out = await callApi({
    subject: "인사노무관리",
    mode: "analyze_visual_page",
    page: 3,
    pageKind: "text+image",
    images: ["aGVsbG8="],
  });
  assert.equal(out.status, 200);
  assert.equal(out.json.interpretationSource, "ai");
  assert.equal(out.json.hasFigure, true);
  assert.ok(calls[0].payload.contents[0].parts.length >= 2);
});
