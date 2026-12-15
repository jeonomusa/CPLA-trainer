/**
 * 빨간펜 첨삭 답안지 — 단위 테스트
 *
 * 브라우저에 그대로 배포되는 js/sheet-layout.js · js/redpen-matcher.js 를 같은 파일 그대로
 * vm으로 읽어 검증한다(별도 사본을 테스트하지 않는다).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import {
  ANNOTATE_LIMITS,
  ANNOTATE_PROMPT_VERSION,
  buildAnnotateSources,
  buildAnnotatePrompt,
  isEmptyAnnotateResult,
  validateAnnotateResult,
} from "../api/_annotate.js";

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

const SL = loadClassicScript("../js/sheet-layout.js", "CPLASheetLayout");
const M = loadClassicScript("../js/redpen-matcher.js", "CPLARedPenMatcher");

/** 테스트용 답안지 만들기 — 줄 배열을 22줄 × 40자 규격 페이지로 */
function pagesOf(lines) {
  return SL.linesToPages(lines.map((text) => ({ text })));
}

// ---------------------------------------------------------------- 레이아웃

test("레이아웃 — 22줄 × 40자 규격이 한 곳에서 관리된다", () => {
  assert.equal(SL.LINES_PER_PAGE, 22);
  assert.equal(SL.MAX_CHARS_PER_LINE, 40);
});

test("레이아웃 — 23줄은 2쪽, 2쪽은 1줄만 쓴다", () => {
  const lines = Array.from({ length: 23 }, (_, i) => `줄${i + 1}`);
  const pages = SL.linesToPages(lines.map((text) => ({ text })));
  assert.equal(pages.length, 2);
  assert.equal(SL.filledLineCount(pages[0]), 22);
  assert.equal(SL.filledLineCount(pages[1]), 1);
  assert.equal(pages[1].lines[0].text, "줄23");
  assert.equal(pages[1].lines[21].line, 22);
});

test("레이아웃 — 작성한 페이지까지만 남긴다(과락답안 1장에 빈 쪽을 만들지 않는다)", () => {
  const pages = SL.linesToPages(
    Array.from({ length: 44 }, (_, i) => ({ text: i < 5 ? `내용${i + 1}` : "" })),
  );
  assert.equal(pages.length, 2);
  assert.equal(SL.trimToWritten(pages).length, 1);
});

test("레이아웃 — 저장된 답안 맵의 페이지·줄 번호를 그대로 되살린다", () => {
  const answers = { "1-1": "첫 줄", "1-3": "셋째 줄 비움", "2-2": "둘째 쪽 둘째 줄" };
  const pages = SL.paginateAnswers(answers);
  assert.equal(pages.length, 2);
  assert.equal(pages[0].lines[0].text, "첫 줄");
  assert.equal(pages[0].lines[1].text, "");
  assert.equal(pages[0].lines[2].text, "셋째 줄 비움");
  assert.equal(pages[1].lines[1].text, "둘째 쪽 둘째 줄");
});

test("레이아웃 — 채점 전송용 답안 전문은 기존 규격(줄바꿈 연결·빈 줄 제외) 그대로", () => {
  const answers = { "1-2": "둘째", "1-1": "첫째", "1-3": "" };
  assert.equal(SL.answersToFullAnswer(answers), "첫째\n둘째");
});

test("레이아웃 — 40자를 넘는 줄은 40자 단위로 잘라 다음 줄로 넘긴다", () => {
  const pages = SL.paginateText("가".repeat(85));
  assert.equal(pages[0].lines[0].text.length, 40);
  assert.equal(pages[0].lines[1].text.length, 40);
  assert.equal(pages[0].lines[2].text.length, 5);
});

// ---------------------------------------------------------------- 원문 매칭

test("매칭 — 공백·줄바꿈을 무시하고 위치를 찾는다", () => {
  const pages = pagesOf(["민사소송법 제152조에 따라", "이의권을 행사한다"]);
  const { inline } = M.matchAnnotations(pages, [
    { quote: "제152조에 따라 이의권을", type: "error", label: "조문 오기", comment: "제151조입니다.", sourceId: "deductions-0" },
  ]);
  assert.equal(inline.length, 1);
  assert.equal(inline[0].segments.length, 2); // 두 줄에 걸쳐 있으니 줄마다 <mark> 분할
  assert.equal(inline[0].page, 1);
});

test("매칭 — 같은 구절이 여러 번 나오면 contextHint로 하나만 남긴다", () => {
  const pages = pagesOf(["청구의 이익이 없다", "한편 청구의 이익이 없다고 볼 수 없다"]);
  const withHint = M.matchAnnotations(pages, [
    {
      quote: "청구의 이익이 없다",
      contextHint: "한편 청구의 이익이 없다고 볼 수 없다",
      type: "weak",
      label: "보완 필요",
      comment: "포섭이 부족합니다.",
      sourceId: "trackA-0",
    },
  ]);
  assert.equal(withHint.inline.length, 1);
  assert.equal(withHint.inline[0].line, 2);
  assert.equal(withHint.general.length, 0);
});

test("매칭 — contextHint로도 가릴 수 없으면 generalNotes로 안전 분리(인라인 표시 없음)", () => {
  const pages = pagesOf(["청구의 이익이 없다", "청구의 이익이 없다"]);
  const out = M.matchAnnotations(pages, [
    { quote: "청구의 이익이 없다", type: "weak", label: "보완 필요", comment: "두 번 나옵니다.", sourceId: "trackA-0" },
  ]);
  assert.equal(out.inline.length, 0);
  assert.equal(out.general.length, 1);
  assert.equal(out.general[0].reason, "ambiguous");
});

test("매칭 — 답안에 없는 인용은 위치를 지어내지 않고 generalNotes로 간다", () => {
  const pages = pagesOf(["이의권은 제151조에 따른다"]);
  const out = M.matchAnnotations(pages, [
    { quote: "제152조에 따라", type: "error", label: "조문 오기", comment: "제151조입니다.", sourceId: "deductions-0" },
  ]);
  assert.equal(out.inline.length, 0);
  assert.equal(out.general[0].reason, "not_found");
});

test("매칭 — 두 쪽에 걸친 구절도 쪽마다 조각으로 나뉜다", () => {
  const lineSets = Array.from({ length: 22 }, (_, i) => ({ text: `1쪽 ${i + 1}번째 줄` }));
  const page2 = [{ text: "2쪽 첫 줄" }];
  const pages = SL.linesToPages([...lineSets, ...page2]);
  assert.equal(pages.length, 2);
  const out = M.matchAnnotations(pages, [
    { quote: "1쪽 22번째 줄2쪽 첫 줄", type: "good", label: "핵심 적중", comment: "좋습니다.", sourceId: "strengths-0" },
  ]);
  assert.equal(out.inline.length, 1);
  assert.equal(out.inline[0].segments.length, 2);
  assert.equal(out.inline[0].segments[0].page, 1);
  assert.equal(out.inline[0].segments[1].page, 2);
});

test("매칭 — 겹치는 구절은 우선순위가 높은 첨삭이 차지하고 태그가 깨지지 않는다", () => {
  const pages = pagesOf(["민사소송법 제152조에 따라 이의권을 행사한다"]);
  const out = M.matchAnnotations(pages, [
    { quote: "제152조에 따라 이의권을", type: "error", label: "조문 오기", comment: "제151조입니다.", sourceId: "deductions-0" },
    { quote: "제152조에 따라 이의권을 행사한다", type: "weak", label: "보완 필요", comment: "문장이 깁니다.", sourceId: "trackA-0" },
  ]);
  assert.equal(out.inline.length, 2);
  assert.equal(out.inline[0].type, "error"); // 번호 ①은 오류
  const segs = M.segmentsForLine(out, 1, 1);
  // 같은 글자를 두 첨삭이 동시에 감싸지 않는다(구간이 서로 겹치지 않음).
  for (let i = 1; i < segs.length; i++) {
    assert.ok(segs[i].start >= segs[i - 1].end, "mark 구간이 겹쳤다");
  }
  const html = M.renderAnnotatedLine(pages[0].lines[0].text, segs);
  const opened = (html.match(/<mark /g) || []).length;
  const closed = (html.match(/<\/mark>/g) || []).length;
  assert.equal(opened, closed);
});

test("매칭 — 첨삭이 0개면 빈 결과를 조용히 돌려준다", () => {
  const pages = pagesOf(["아무 내용"]);
  const out = M.matchAnnotations(pages, []);
  assert.equal(out.inline.length, 0);
  assert.equal(out.general.length, 0);
  assert.equal(M.renderAnnotatedLine("아무 내용", []), "아무 내용");
});

test("렌더 — HTML 특수문자·태그는 이스케이프되어 그대로 글자로 보인다", () => {
  const text = "<script>alert(1)</script> & <b>민소법</b> 제151조";
  const pages = pagesOf([text]);
  const out = M.matchAnnotations(pages, [
    { quote: "제151조", type: "good", label: "핵심 적중", comment: "좋습니다.", sourceId: "strengths-0" },
  ]);
  const html = M.renderAnnotatedLine(text, M.segmentsForLine(out, 1, 1));
  assert.ok(!html.includes("<script>"), "script 태그가 살아 있으면 안 된다");
  assert.ok(!html.includes("<b>"), "b 태그가 살아 있으면 안 된다");
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("&amp;"));
  assert.ok(html.includes("<mark"));
});

test("렌더 — 첨삭 번호 배지는 줄 폭을 밀지 않도록 mark 안에만 들어간다", () => {
  const pages = pagesOf(["가".repeat(10) + "제151조" + "나".repeat(10)]);
  const out = M.matchAnnotations(pages, [
    { quote: "제151조", type: "error", label: "조문 오기", comment: "확인 필요", sourceId: "deductions-0" },
  ]);
  const segs = M.segmentsForLine(out, 1, 1);
  const html = M.renderAnnotatedLine(pages[0].lines[0].text, segs);
  const withoutBadge = html.replace(/<span class="rp-badge"[^>]*>[^<]*<\/span>/g, "");
  const plain = withoutBadge.replace(/<[^>]+>/g, "");
  assert.equal(plain, pages[0].lines[0].text); // 글자·순서·공백이 그대로(배지 제외)
  assert.ok(html.includes("①"));
});

test("렌더 — 여러 줄에 걸친 첨삭의 번호 배지는 첫 줄 조각에만 한 번 붙는다", () => {
  const pages = pagesOf(["민사소송법 제151조에 따라", "이의권을 행사한다", "한편 그 상대방은"]);
  const out = M.matchAnnotations(pages, [
    { quote: "제151조에 따라 이의권을", type: "error", label: "조문 오기", comment: "제152조입니다.", sourceId: "deductions-0" },
  ]);
  assert.equal(out.inline.length, 1);
  const first = M.segmentsForLine(out, 1, 1);
  const second = M.segmentsForLine(out, 1, 2);
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.equal(first[0].isFirst, true);
  assert.equal(second[0].isFirst, false);

  const htmlFirst = M.renderAnnotatedLine(pages[0].lines[0].text, first);
  const htmlSecond = M.renderAnnotatedLine(pages[0].lines[1].text, second);
  assert.equal((htmlFirst.match(/class="rp-badge"/g) || []).length, 1);
  assert.equal((htmlSecond.match(/class="rp-badge"/g) || []).length, 0);
  assert.ok(htmlFirst.includes("①"));
  assert.ok(!htmlSecond.includes("①"));
  // 두 번째 줄 조각도 밑줄 표시 자체는 남아 있어야 한다.
  assert.ok(htmlSecond.includes("<mark"));
  // 배지를 빼도 원문 글자는 그대로다.
  const plainSecond = htmlSecond.replace(/<[^>]+>/g, "");
  assert.equal(plainSecond, pages[0].lines[1].text);
});

test("렌더 — 페이지를 넘어간 첨삭도 새 쪽 첫 조각에는 배지를 다시 붙이지 않는다", () => {
  const page1 = Array.from({ length: 22 }, (_, i) => ({ text: `1쪽 ${i + 1}번째 줄` }));
  const page2 = [{ text: "2쪽 첫 줄" }];
  const pages = SL.linesToPages([...page1, ...page2]);
  const out = M.matchAnnotations(pages, [
    { quote: "1쪽 22번째 줄2쪽 첫 줄", type: "good", label: "핵심 적중", comment: "좋습니다.", sourceId: "strengths-0" },
  ]);
  const onPage1 = M.segmentsForLine(out, 1, 22);
  const onPage2 = M.segmentsForLine(out, 2, 1);
  assert.equal((onPage1[0] || {}).isFirst, true);
  assert.equal((onPage2[0] || {}).isFirst, false);
  const html2 = M.renderAnnotatedLine("2쪽 첫 줄", onPage2);
  assert.equal((html2.match(/class="rp-badge"/g) || []).length, 0);
});

// ---------------------------------------------------------------- 결과 화면 렌더(가짜 DOM)

/** js/redpen.js 를 최소 DOM 스텁과 함께 vm에서 읽어, 실제 화면 HTML을 검사할 수 있게 한다. */
function loadRedPenView() {
  const elements = new Map();
  function makeEl(id) {
    return {
      id,
      innerHTML: "",
      textContent: "",
      dataset: {},
      style: {},
      disabled: false,
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {},
      getAttribute() { return null; },
      addEventListener() {},
      querySelectorAll() { return []; },
      querySelector() { return null; },
      closest() { return null; },
      getBoundingClientRect() { return { height: 0, width: 0, top: 0, right: 0 }; },
    };
  }
  function getEl(id) {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  }
  const document = {
    getElementById: (id) => getEl(id),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener() {},
  };
  const sandbox = {
    window: { CPLASheetLayout: SL, CPLARedPenMatcher: M, addEventListener() {}, print() {}, innerWidth: 390 },
    document,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL("../js/redpen.js", import.meta.url), "utf8"), sandbox);
  const api = sandbox.window.CPLARedPen;
  if (!api) throw new Error("CPLARedPen not exposed by js/redpen.js");
  return { api, root: getEl("result-redpen-view"), printBtn: getEl("rp-print-btn") };
}

test("화면 — 다음 답안 개선 포인트에 내부 sourceId(근거 deductions-…)를 표시하지 않는다", () => {
  const { api, root } = loadRedPenView();
  const record = {
    subject: "민사소송법",
    score: 75,
    fullAnswer: ["민사소송법 제151조에 따라 이의권을 행사한다.", "한편 상대방은 그 하자를 주장할 수 있다."].join("\n"),
    feedback: {},
  };
  api.onResultRendered(record);
  const pages = api._state.pages;
  api._state.result = {
    inlineAnnotations: [],
    missingNotes: [],
    generalNotes: [],
    nextActions: [
      { title: "서술 순서 정리", action: "쟁점을 첫 문단에 배치한다.", sourceId: "deductions-0" },
      { title: "조문 번호 확인", action: "제151조를 근거로 단다.", sourceId: "trackA-0" },
    ],
  };
  api._state.matched = M.matchAnnotations(pages, []);
  api.setTab("redpen");

  const html = root.innerHTML;
  assert.ok(html.includes("다음 답안에서 개선할 포인트"), "개선 포인트 섹션이 있어야 한다");
  assert.ok(html.includes("서술 순서 정리"), "개선 포인트 내용은 남아 있어야 한다");
  assert.ok(!html.includes("deductions-0"), "내부 sourceId가 화면 HTML에 나오면 안 된다");
  assert.ok(!html.includes("trackA-0"), "내부 sourceId가 화면 HTML에 나오면 안 된다");
  assert.ok(!html.includes("rp-source-chip"), "근거 칩 마크업이 남으면 안 된다");
  assert.ok(!/근거\s*deductions/.test(html));
});

// ---------------------------------------------------------------- 서버 검증

const SAMPLE_GRADING = {
  score: 35,
  verdict: "재학습 필요(D) — 쟁점 누락이 많습니다",
  deductions: ["제152조를 이의권 근거로 적었다", "RBV 4대 요건 누락"],
  good: "결론을 문단 첫 줄에 썼다",
  missing: "사례 포섭이 부족하다",
  rubricCheck: {
    summary: "쟁점 3개 중 1개 누락",
    items: [{ title: "이의권 근거", status: "incorrect", note: "제151조" }],
    missingIssues: ["RBV 4대 요건"],
    missingPrecedents: ["대법원 2019다12345"],
  },
  lawVerification: {
    checked: true,
    items: [
      { citation: "민사소송법 제152조", status: "error", detail: "조문 번호 불일치" },
      { citation: "제151조", status: "valid", detail: "일치", noise: true },
    ],
  },
};

test("서버 검증 — 근거마다 sourceId를 붙이고 숫자 잡음은 근거에서 뺀다", () => {
  const sources = buildAnnotateSources(SAMPLE_GRADING);
  const ids = sources.map((s) => s.sourceId);
  assert.deepEqual(ids.slice(0, 2), ["deductions-0", "deductions-1"]);
  assert.ok(ids.includes("trackA-0"));
  assert.ok(ids.includes("trackA-missing-0"));
  assert.ok(ids.includes("trackB-0"));
  assert.ok(ids.includes("strengths-0"));
  assert.ok(!ids.includes("trackB-1")); // noise: true 는 넘기지 않는다
});

test("서버 검증 — 존재하지 않는 sourceId 첨삭은 즉시 버린다", () => {
  const sources = buildAnnotateSources(SAMPLE_GRADING);
  const out = validateAnnotateResult(
    {
      inlineAnnotations: [
        { quote: "결론을 문단", type: "good", label: "핵심 적중", comment: "좋습니다.", sourceId: "deductions-0" },
        { quote: "결론을 문단", type: "good", label: "핵심 적중", comment: "지어낸 근거", sourceId: "made-up-9" },
      ],
      missingNotes: [{ section: "제1문", comment: "RBV 누락", sourceId: "nope-1" }],
      nextActions: [{ title: "목차", action: "쟁점을 먼저 배치", sourceId: "trackA-missing-0" }],
    },
    { sources, fullAnswer: "결론을 문단 첫 줄에 썼다" },
  );
  assert.equal(out.inlineAnnotations.length, 1);
  assert.equal(out.missingNotes.length, 0);
  assert.equal(out.nextActions.length, 1);
  assert.equal(out.stats.droppedUnknownSource, 2);
});

test("서버 검증 — 답안에 없는 인용은 인라인에서 빼고 generalNotes로 넘긴다", () => {
  const sources = buildAnnotateSources(SAMPLE_GRADING);
  const out = validateAnnotateResult(
    {
      inlineAnnotations: [
        { quote: "답안에 없는 문장", type: "error", label: "조문 오기", comment: "확인", sourceId: "deductions-0" },
      ],
      missingNotes: [],
      nextActions: [],
    },
    { sources, fullAnswer: "결론을 문단 첫 줄에 썼다" },
  );
  assert.equal(out.inlineAnnotations.length, 0);
  assert.equal(out.generalNotes.length, 1);
  assert.equal(out.stats.demotedQuoteNotFound, 1);
});

test("서버 검증 — 개수 상한(인라인 10 · 누락 5 · 다음 3)을 넘기면 잘라 낸다", () => {
  const sources = buildAnnotateSources(SAMPLE_GRADING);
  const answer = Array.from({ length: 30 }, (_, i) => `문장${i + 1}번입니다`).join("\n");
  const inlineAnnotations = Array.from({ length: 18 }, (_, i) => ({
    quote: `문장${i + 1}번입니다`,
    type: i === 0 ? "error" : "weak",
    label: "보완 필요",
    comment: `지적 ${i + 1}`,
    sourceId: "deductions-0",
  }));
  const out = validateAnnotateResult(
    {
      inlineAnnotations,
      missingNotes: Array.from({ length: 9 }, (_, i) => ({ section: "제1문", comment: `누락 ${i}`, sourceId: "deductions-0" })),
      nextActions: Array.from({ length: 7 }, (_, i) => ({ title: `과제${i}`, action: "행동", sourceId: "deductions-0" })),
    },
    { sources, fullAnswer: answer },
  );
  assert.equal(out.inlineAnnotations.length, ANNOTATE_LIMITS.inlineAnnotations);
  assert.equal(out.missingNotes.length, ANNOTATE_LIMITS.missingNotes);
  assert.equal(out.nextActions.length, ANNOTATE_LIMITS.nextActions);
  assert.equal(out.inlineAnnotations[0].type, "error"); // 우선순위 높은 항목이 살아남는다
});

test("서버 검증 — 잘못된 모양(빈 문장·허용되지 않은 type·배열 아님)은 버리고 type은 보완 필요로 보정", () => {
  const sources = buildAnnotateSources(SAMPLE_GRADING);
  const out = validateAnnotateResult(
    {
      inlineAnnotations: [
        { quote: "", type: "error", label: "x", comment: "빈 인용", sourceId: "deductions-0" },
        { quote: "결론을 문단", type: "weird", label: "x", comment: "이상한 type", sourceId: "deductions-0" },
        "문자열",
      ],
      missingNotes: "배열 아님",
      nextActions: [{ title: "", action: "", sourceId: "deductions-0" }],
    },
    { sources, fullAnswer: "결론을 문단 첫 줄에 썼다" },
  );
  assert.equal(out.inlineAnnotations.length, 1);
  assert.equal(out.inlineAnnotations[0].type, "weak");
  assert.equal(out.missingNotes.length, 0);
  assert.equal(out.nextActions.length, 0);
  assert.ok(out.stats.droppedInvalidShape >= 3);
});

test("서버 검증 — 결과가 비면 빈 상태로 판정한다", () => {
  assert.equal(isEmptyAnnotateResult(null), true);
  assert.equal(
    isEmptyAnnotateResult({ inlineAnnotations: [], missingNotes: [], generalNotes: [], nextActions: [] }),
    true,
  );
  assert.equal(isEmptyAnnotateResult({ nextActions: [{ title: "a", action: "b", sourceId: "c" }] }), false);
});

test("프롬프트 — 재채점 금지·근거 sourceId·원문 인용 규칙이 들어 있고 답안 원문이 실린다", () => {
  const sources = buildAnnotateSources(SAMPLE_GRADING);
  const prompt = buildAnnotatePrompt({
    subject: "민사소송법",
    question: "이의권의 근거를 논하라",
    fullAnswer: "민사소송법 제152조에 따라 이의권을 행사한다",
    sources,
    score: 35,
    verdict: "재학습 필요(D)",
  });
  assert.ok(prompt.includes("다시 채점하지 않는다"));
  assert.ok(prompt.includes("sourceId"));
  assert.ok(prompt.includes("deductions-0"));
  assert.ok(prompt.includes("민사소송법 제152조에 따라 이의권을 행사한다"));
  assert.equal(ANNOTATE_PROMPT_VERSION.length > 0, true);
});
