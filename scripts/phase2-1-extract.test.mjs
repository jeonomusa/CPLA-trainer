/**
 * Phase 2.1 3단계 — 배점표와 추출 완전성 검증(작업 3.1~3.10).
 * Property 19·20·24(필수), Property 26(선택, 작업 3.7)과 회귀 테스트.
 *
 * 실제로 실행하는 것: rubric-verify.js(insertScoreLine·rubricState), study-core.js(validateCompleteness·detectOriginalScore·buildQuestionDrafts),
 *   study-adapter.js(composeForQuestion), study-library.js(registerRound·decideRubric·insertRubricLine·confirmScore, vm), library-store.js(판 번호).
 * 가짜인 것: 화면(DOM), 앱 DB 저장(saveAppDB), IndexedDB(Map). 합성 데이터만 쓴다. 실제 PDF·실제 AI 호출·Firestore 규칙은 검증하지 않는다.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll, int, pick, text } from "./helpers/prop.mjs";

const SRC = (f) => readFileSync(new URL("../js/" + f, import.meta.url), "utf8");
function load(files, doc, globals) {
  const sandbox = { window: {}, console, setTimeout, clearTimeout, document: doc || { getElementById: () => null, querySelector: () => null }, ...globals };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of files) vm.runInContext(SRC(f), sandbox, { filename: f });
  return sandbox.window;
}
const W = load(["rubric-verify.js", "study-core.js", "study-adapter.js"]);
const RV = W.CPLARubricVerify, CORE = W.CPLAStudyCore, ADP = W.CPLAStudyAdapter;
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg || "값이 같아야 한다");
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };

// ───────────────────────── 합성 배점표 생성기 ─────────────────────────

/** 한 줄 채움 글자(제·점·총 같은 배점 표지가 없는 문자만, 줄바꿈 없음) */
const filler = (r, max) => text(r, { max: max || 20, wellFormed: true }).replace(/[\r\n\u2028\u2029]/g, " ");

/** 문항 블록(서로 다른 번호) 1~4개, 블록마다 행 1~2개. 일부 행은 최고배점과 세부 합계가 다르다(불일치). */
function genTable(r) {
  const nos = [];
  while (nos.length < int(r, 1, 4)) { const n = int(r, 1, 9); if (!nos.includes(n)) nos.push(n); }
  nos.sort((a, b) => a - b);
  const lines = [];
  if (r() < 0.5) lines.push("[제1회 채점기준표] " + filler(r));
  for (const no of nos) {
    const rows = int(r, 1, 2);
    for (let k = 1; k <= rows; k++) {
      const items = Array.from({ length: int(r, 0, 3) }, () => int(r, 1, 6));
      lines.push(`제${no}문 (${k})\t- 요소 ${filler(r, 8)} (${items[0] || 1}점)`);
      for (let j = 1; j < items.length; j++) lines.push(`- 세부 ${filler(r, 8)} (${items[j]}점)`);
      const sum = (items.length ? items : [1]).reduce((a, b) => a + b, 0);
      lines.push((r() < 0.7 ? sum : sum + int(r, 1, 3)) + "점");
      if (r() < 0.3) lines.push(filler(r));
      if (r() < 0.2) lines.push("");
    }
  }
  return { text: lines.join("\n"), nos };
}

const linesOf = (t) => t.split("\n");
const blockLines = (sb, b) => sb.lines.slice(b.startLine, b.endLine + 1);
const totalsBy = (t) => Object.fromEntries(RV.questionTotals(RV.verifyRubric(t, {})).map((x) => [x.questionNo, x]));

// ───────────────────────── Property 19 ─────────────────────────

test("Property 19: 배점 삽입은 지정한 문항 블록에만 영향을 준다(원본 불변, 다른 블록 텍스트·합계 그대로, 검증은 새 텍스트 직접 검증과 같다)", () => {
  // Feature: study-library-phase2-1, Property 19: 배점 삽입은 지정한 문항 블록에만 영향을 준다
  forAll("P19", (r) => {
    const t = genTable(r);
    const no = pick(r, t.nos);
    const sb = RV.scoreBlocks(t.text);
    const b = sb.blocks.find((x) => x.questionNo === no);
    const afterLine = r() < 0.4 ? undefined : int(r, 0, b.endLine - b.startLine);
    const line = pick(r, [`- 추가 요소 (${int(r, 1, 9)}점)`, `${int(r, 1, 30)}점`, "가점 1점", filler(r, 15).trim() || "메모", `제${no}문 (${int(r, 5, 9)})\t- 추가 행 (2점)`]);
    const statedTotal = r() < 0.5 ? int(r, 1, 60) : undefined;
    return { table: t.text, no, afterLine, line, statedTotal };
  }, (c) => {
    const before = c.table.slice();
    const res = RV.insertScoreLine(c.table, { questionNo: c.no, afterLine: c.afterLine }, c.line, { statedTotal: c.statedTotal });
    assert.equal(c.table, before, "원본 문자열은 바뀌지 않는다");
    assert.ok(res.ok, res.message);
    assert.equal(res.original, c.table);
    // 새 텍스트 = 원래 줄 목록에 지정한 위치에 한 줄만 더한 것
    const oldL = linesOf(c.table), newL = linesOf(res.text);
    same(newL, oldL.slice(0, res.block.line).concat([c.line], oldL.slice(res.block.line)));
    assert.ok(res.block.line > res.block.startLine && res.block.line <= res.block.endLine, "삽입 위치는 지정 블록 안(머리 줄 뒤)");
    // 블록 구조: 번호·순서가 같고, 삽입한 줄은 새 텍스트의 같은 문항 블록 안에 있다
    const sbOld = RV.scoreBlocks(c.table), sbNew = RV.scoreBlocks(res.text);
    same(sbNew.blocks.map((x) => x.questionNo), sbOld.blocks.map((x) => x.questionNo));
    const target = sbNew.blocks.find((x) => x.questionNo === c.no);
    assert.ok(res.block.line >= target.startLine && res.block.line <= target.endLine, "삽입한 줄이 지정 블록에 속한다");
    for (const ob of sbOld.blocks) {
      if (ob.questionNo === c.no) continue;
      same(blockLines(sbNew, sbNew.blocks.find((x) => x.questionNo === ob.questionNo)), blockLines(sbOld, ob), "다른 블록 텍스트 제" + ob.questionNo + "문");
    }
    // 다른 블록의 합계는 그대로
    const tOld = totalsBy(c.table), tNew = totalsBy(res.text);
    for (const k of Object.keys(tOld)) if (Number(k) !== c.no) same(tNew[k], tOld[k], "다른 블록 합계 제" + k + "문");
    // 삽입 후 검증 결과 = 새 텍스트를 직접 검증한 결과
    same(res.verify, RV.verifyRubric(res.text, { statedTotal: c.statedTotal }));
    same(res.after, RV.questionTotals(RV.verifyRubric(res.text, { statedTotal: c.statedTotal })));
    same(res.before, RV.questionTotals(RV.verifyRubric(c.table, { statedTotal: c.statedTotal })));
    same(res.edit, { op: "insert", questionNo: c.no, afterRow: res.block.line - 1 - res.block.startLine, line: c.line });
    assert.equal(res.shift.by, c.line.length + 1);
    assert.equal(res.text.slice(res.at, res.at + c.line.length), c.line, "at은 새 텍스트에서 삽입한 줄의 시작");
    assert.equal(res.text.slice(0, res.shift.from), c.table.slice(0, res.shift.from), "from 앞은 그대로");
    assert.equal(res.text.slice(res.shift.from + res.shift.by), c.table.slice(res.shift.from), "from 뒤는 by만큼 밀린다");
  });
});

test("insertScoreLine: 블록을 하나로 정할 수 없거나 다른 문항 머리 줄·여러 줄이면 거부하고 원문을 돌려준다", () => {
  const t = "제1문 (1)\t- 의의 (2점)\n7점\n제2문 (1)\t- 정의 (3점)\n3점";
  const cases = [
    [{ questionNo: 3 }, "- x (1점)", "block_not_found"],
    [{}, "- x (1점)", "question_required"],
    [{ questionNo: 1 }, "제2문 (2)\t- 섞임 (1점)", "foreign_block"],
    [{ questionNo: 1 }, "제2문. 다른 문항", "foreign_block"],
    [{ questionNo: 1 }, "- a (1점)\n- b (1점)", "multi_line"],
    [{ questionNo: 1 }, "   ", "empty_line"],
    [{ questionNo: 1, afterLine: 5 }, "- x (1점)", "bad_position"],
    [{ questionNo: 1, afterLine: -1 }, "- x (1점)", "bad_position"],
  ];
  for (const [target, line, reason] of cases) {
    const res = RV.insertScoreLine(t, target, line);
    assert.equal(res.ok, false, reason);
    assert.equal(res.reason, reason);
    assert.equal(res.text, t, "거부하면 원문 그대로");
    assert.ok(res.message);
  }
  const split = "제1문 (1)\t- a (1점)\n1점\n제2문 (1)\t- b (1점)\n1점\n제1문 (2)\t- c (1점)\n1점";
  assert.equal(RV.insertScoreLine(split, { questionNo: 1 }, "- d (1점)").reason, "block_ambiguous", "떨어진 같은 번호 블록은 위치를 정하지 않는다");
  // 문항 표기가 없는 표: 문항 번호 없이 표 전체가 한 블록
  const plain = "배점표\n- 개념 (3점)\n- 사례 (2점)";
  const ok = RV.insertScoreLine(plain, {}, "- 결론 (1점)");
  assert.ok(ok.ok); assert.equal(ok.text, plain + "\n- 결론 (1점)");
  assert.equal(RV.insertScoreLine(plain, { questionNo: 1 }, "- 결론 (1점)").reason, "block_not_found");
  assert.equal(RV.insertScoreLine(plain, {}, "제1문 (1) - 새 행").reason, "foreign_block", "블록이 없는 표에 머리 줄을 넣어 구조를 바꾸지 않는다");
  assert.equal(RV.insertScoreLine("", {}, "- a (1점)").reason, "empty_table");
});

test("insertScoreLine: 기본 위치는 블록의 마지막 내용 줄 뒤이고 삽입 전후 문항별 합계와 가점을 따로 돌려준다", () => {
  const t = "[채점기준표]\n제1문 (1)\t- 의의 (2점)\n- 개념 (3점)\n7점\n\n제2문 (1)\t- 정의 (3점)\n3점\n- 도식화하면 1점 가점";
  const res = RV.insertScoreLine(t, { questionNo: 1 }, "- 예시 (2점)");
  assert.ok(res.ok);
  same(linesOf(res.text).slice(1, 6), ["제1문 (1)\t- 의의 (2점)", "- 개념 (3점)", "7점", "- 예시 (2점)", ""], "빈 줄 앞(마지막 내용 줄 뒤)");
  const b1 = res.before.find((x) => x.questionNo === 1), a1 = res.after.find((x) => x.questionNo === 1);
  same([b1.score, b1.itemsSum, a1.score, a1.itemsSum], [7, 5, 7, 7]);
  const b2 = res.before.find((x) => x.questionNo === 2);
  assert.equal(b2.bonus, 1, "가점은 기본 배점과 따로");
  assert.equal(b2.score, 3);
  same(res.after.find((x) => x.questionNo === 2), b2, "다른 문항 합계 그대로");
  assert.equal(res.verify.warnings.some((w) => w.code === "row_max_mismatch" && w.stated === 7), false, "삽입 뒤 다시 검증한 결과");
  assert.ok(RV.verifyRubric(t).warnings.some((w) => w.code === "row_max_mismatch" && w.stated === 7), "삽입 전에는 불일치");
});

// ───────────────────────── Property 20 ─────────────────────────

test("Property 20: 배점 불일치는 보정되지 않고, 인지 승인이나 제외 없이 정상(검증 완료)으로 표시되지 않는다", () => {
  // Feature: study-library-phase2-1, Property 20: 배점 불일치는 보정되지 않고 정상으로 표시되지 않는다
  forAll("P20", (r) => {
    const t = genTable(r).text;
    const statedTotal = r() < 0.5 ? int(r, 1, 60) : undefined;
    const kind = pick(r, ["none", "ack", "ack_stale", "exclude", "exclude_stale", "garbage"]);
    return { t, statedTotal, kind };
  }, (c) => {
    const before = c.t.slice();
    const h = RV.textHash(c.t.trim());
    const decision = { none: null, ack: { choice: "acknowledge", hash: h }, ack_stale: { choice: "acknowledge", hash: h + "x" }, exclude: { choice: "exclude", hash: h }, exclude_stale: { choice: "exclude", hash: "00000000" }, garbage: { choice: "ok", hash: h } }[c.kind];
    const plain = RV.verifyRubric(c.t.trim(), { statedTotal: c.statedTotal }); // 저장하는 배점표는 앞뒤 공백을 뺀 값이다
    const st = RV.rubricState(c.t, { statedTotal: c.statedTotal }, decision);
    assert.equal(c.t, before, "검증은 입력을 바꾸지 않는다");
    same(st.verify, plain, "결정은 검증 결과(숫자·경고)를 바꾸지 않는다(자동 보정 없음)");
    const n = plain.warnings.length;
    const valid = (c.kind === "ack" || c.kind === "exclude");
    const expected = c.kind === "exclude" ? "excluded" : n === 0 ? "ok" : c.kind === "ack" ? "acknowledged" : "needs_review";
    assert.equal(st.state, expected);
    if (n > 0 && !valid) { assert.notEqual(st.state, "ok"); assert.equal(st.state, "needs_review"); }
    assert.equal(RV.verifyStateLabel(st.state) === "검증 완료", st.state === "ok", "'검증 완료'는 ok일 때만");
    // 행 최고배점·세부 합계는 원문 숫자 그대로(보정 없음): 다시 파싱해도 같다
    same(plain.parsed.rows.map((x) => [x.maxScore, x.itemsSum]), RV.parseScoreTable(c.t.trim()).rows.map((x) => [x.maxScore, x.itemsSum]));
  });
});

test("배점 검증 상태: 기존 회차(상태 없음)는 '미검증'이고 채점 적용은 기존과 같으며, 확인 필요·제외는 채점 자료에서 뺀다", () => {
  const TABLE = "제1문 배점표 TOKEN_T\n- 쟁점 (20점)";
  const q = (over) => ({ id: "q1", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: "문제", rubric: "모범답안", ...over });
  const round = (g) => ({ roundId: "r1", gradingRubric: { text: TABLE, approved: true, ...g } });
  assert.equal(RV.verifyStateLabel(undefined), "미검증");
  for (const [state, applied] of [[undefined, true], ["ok", true], ["acknowledged", true], ["needs_review", false], ["excluded", false]]) {
    const c = ADP.composeForQuestion(q(), round(state ? { verifyState: state } : {}), null);
    assert.equal(c.text.includes("TOKEN_T"), applied, "회차 배점표 상태 " + state);
    assert.equal(!!c.rubricExcluded, !applied);
    if (!applied) { assert.equal(c.rubricExcluded.verifyState, state); assert.ok(c.text.includes("모범답안"), "모범답안은 그대로 적용"); }
    // 문항 전용 배점표는 문항의 상태를 본다(회차 상태와 무관)
    const own = ADP.composeForQuestion(q({ gradingRubric: TABLE, scoreTableVerify: state ? { warnings: [], verifyState: state } : null }), round({ verifyState: "excluded" }), null);
    assert.equal(own.text.includes("TOKEN_T"), applied, "문항 전용 배점표 상태 " + state);
  }
  // 제외로 배점표가 빠지고 다른 자료도 없으면 기존 규칙대로 응시를 막는다
  const empty = ADP.composeForQuestion(q({ rubric: "" }), round({ verifyState: "excluded" }), null);
  assert.equal(empty.blocked, true);
  // 도식·표 AI 해석(figureNotes)은 채점 자료에 들어가지 않는다(강사 원문과 구분, 요구 2.4)
  const fig = ADP.composeForQuestion(q(), Object.assign(round({}), { figureNotes: [{ page: 3, description: "AI_FIGURE_TOKEN", accepted: true }] }), null);
  assert.ok(!fig.text.includes("AI_FIGURE_TOKEN"));
});

// ───────────────────────── 추출 완전성 검사 (3.6·3.10) ─────────────────────────

const Q1 = "제1문. 자원기반관점의 의의를 설명하시오. (총 25점)";
const MA1 = "I. 자원기반관점의 의의 … 모범답안 본문";
const FB = "채점평: 배점표에 없는 답안은 감점";
const TB = "제1문 (1)\t- 의의 (5점)\n5점";
/** 원문과 구간을 함께 만든다. parts = [[type, text, questionNo, extra]] */
function docOf(parts, sep) {
  let doc = "";
  const segments = [];
  for (const [type, t, no, extra] of parts) {
    if (doc) doc += sep == null ? "\n" : sep;
    if (type === "gap") { doc += t; continue; }
    const start = doc.length;
    doc += t;
    segments.push({ type, questionNo: no == null ? null : no, start, end: doc.length, text: t, page: 1, anchorsVerified: true, ...(extra || {}) });
  }
  return { doc, segments };
}
const draftsOf = (segments) => CORE.buildQuestionDrafts(clone(segments));
const check = (doc, segments, over) => {
  const d = draftsOf(segments);
  return CORE.validateCompleteness({ documentText: doc, segments, questions: d.questions, shared: d.shared, otherAssignments: {}, round: { startPage: 1, endPage: 5 }, ...(over || {}) });
};

test("완전성: 문제·모범답안·채점평·배점표가 원문 그대로이면 검사별로 통과하고 검증 완료다", () => {
  const { doc, segments } = docOf([["question", Q1, 1], ["model_answer", MA1, 1], ["instructor_feedback", FB], ["score_table", TB]]);
  const input = { documentText: doc, segments, questions: draftsOf(segments).questions, shared: draftsOf(segments).shared, round: { startPage: 1, endPage: 5 } };
  const before = JSON.stringify(input);
  const c = CORE.validateCompleteness(input);
  assert.equal(JSON.stringify(input), before, "입력을 바꾸지 않는다");
  assert.equal(c.status, "ok"); assert.equal(c.verified, true);
  same(Object.keys(c.checks), ["textMatch", "coverage", "classification", "membership", "passage"], "원문 일치·범위·유형·소속·지문을 서로 다른 검사로 나눈다(요구 8.1)");
  assert.ok(Object.values(c.checks).every((x) => x.ok));
  same(c.materials, { modelAnswer: { 1: "present" }, instructorFeedback: "present", gradingRubric: "present" });
});

test("완전성: 원래 없는 선택 자료(채점평·배점표·모범답안)는 추출 실패가 아니라 '원본에 없음'이다", () => {
  const { doc, segments } = docOf([["question", Q1, 1]]);
  const c = check(doc, segments);
  assert.equal(c.status, "ok", "선택 자료가 없어도 경고·차단이 아니다(요구 8.4)");
  same(c.materials, { modelAnswer: { 1: "absent_in_source" }, instructorFeedback: "absent_in_source", gradingRubric: "absent_in_source" });
  assert.equal(CORE.MATERIAL_STATE_LABELS.absent_in_source, "원본에 없음");
  assert.equal(CORE.MATERIAL_STATE_LABELS.check_range, "추출 범위를 확인해 주세요");
});

test("완전성: 구간 밖에 배점 표기가 남으면 배점표는 '추출 범위를 확인해 주세요'이고 검증 완료가 아니며, 사용자가 확인하면 경고에서 빠진다", () => {
  const { doc, segments } = docOf([["question", Q1, 1], ["model_answer", MA1, 1], ["gap", "- 의의 서술 5점 · 개념 3점"]]);
  const c = check(doc, segments);
  assert.equal(c.status, "needs_review");
  const issue = c.issues.find((x) => x.code === "uncovered_score");
  assert.ok(issue && issue.range, "구간 밖 원문 위치를 알려 준다");
  assert.equal(c.materials.gradingRubric, "check_range");
  const ok = check(doc, segments, { reviewedGaps: { [issue.range[0]]: CORE.gapMark(doc.slice(issue.range[0], issue.range[1])) } });
  assert.equal(ok.status, "ok");
  assert.equal(check(doc, segments, { reviewedGaps: { [issue.range[0]]: "checked" } }).status, "needs_review", "원문 지문이 없는 확인은 재사용하지 않는다");
  assert.ok(ok.uncoveredChars > 0, "빠지는 글자 수는 계속 센다");
});

test("완전성: 문제 지문이 없는 문항은 그 문항만 차단하고(요구 8.3), 지정한 공통 지문이 원문에서 비면 해당 범위를 차단한다", () => {
  const { doc, segments } = docOf([["question", Q1, 1], ["model_answer", MA1, 1], ["model_answer", "제2문 모범답안", 2]]);
  const c = check(doc, segments);
  assert.equal(c.status, "blocked");
  same(c.blockedQuestions, [2]); assert.equal(c.allBlocked, false);
  assert.ok(c.issues.some((x) => x.code === "question_missing" && x.level === "block" && x.check === "membership"));
  // 공통 지문으로 지정한 구간의 원문이 비어 있다(원문 범위 밖)
  const other = { type: "other", start: doc.length + 5, end: doc.length + 20, page: 1 };
  const p1 = check(doc, segments.slice(0, 2).concat([other]), { otherAssignments: { [other.start]: "question:1" } });
  assert.ok(p1.issues.some((x) => x.code === "passage_missing" && x.level === "block"));
  same(p1.blockedQuestions, [1]);
  const pAll = check(doc, segments.slice(0, 2).concat([other]), { otherAssignments: { [other.start]: "passage" } });
  assert.equal(pAll.allBlocked, true);
  // 원문이 없으면(다른 기기 등) 원문 비교는 하지 않고 검사 전으로 두되, 문제 누락 차단은 그대로
  const none = CORE.validateCompleteness({ documentText: "", segments: [], questions: [{ questionNo: 1, question: "" }], shared: {} });
  assert.equal(none.status, "blocked");
  const unchecked = CORE.validateCompleteness({ documentText: "", segments: [], questions: [{ questionNo: 1, question: "문제" }], shared: {} });
  assert.equal(unchecked.status, "unchecked"); assert.equal(unchecked.verified, false);
  assert.equal(unchecked.materials.gradingRubric, "unknown");
});

test("완전성: 원문 누락·절단·경계 미확인·구간 중첩·회차 밖 페이지·미배정 구간은 검증 완료로 처리하지 않는다(경고만, 차단 아님)", () => {
  const base = docOf([["question", Q1, 1], ["model_answer", MA1, 1], ["score_table", TB]]);
  const d = draftsOf(base.segments);
  const run = (over, qs) => CORE.validateCompleteness({ documentText: base.doc, segments: base.segments, questions: qs || d.questions, shared: d.shared, round: { startPage: 1, endPage: 5 }, ...over });
  const codes = (c) => c.issues.map((x) => x.code);
  // 절단: 고치지 않은 초안이 원문 구간보다 짧다
  const cut = clone(d.questions); cut[0].question = Q1.slice(0, 10);
  let c = run({}, cut);
  assert.equal(c.status, "needs_review"); assert.ok(codes(c).includes("draft_truncated"));
  // 사용자가 고친 승인본은 원문과 달라도 정상(원문은 따로 보존)
  const edited = clone(cut); edited[0].editedFields = ["question"]; edited[0].edited = true;
  assert.equal(run({}, edited).status, "ok");
  // 원문과 다른 구간 텍스트
  const bad = clone(base.segments); bad[1].text = "다른 글자";
  assert.ok(codes(run({ segments: bad })).includes("segment_text_mismatch"));
  // 경계 인용 미확인
  const anc = clone(base.segments); anc[2].anchorsVerified = false;
  c = run({ segments: anc });
  assert.ok(codes(c).includes("anchor_unverified")); assert.equal(c.verified, false);
  // 모범답안 구간 중첩(요구 8.2)
  const ov = clone(base.segments).concat([{ type: "model_answer", questionNo: 1, start: base.segments[1].start + 2, end: base.segments[1].end, page: 1 }]);
  assert.ok(codes(run({ segments: ov })).includes("model_answer_overlap"));
  // 회차 범위 밖 페이지(회차 소속 오류)
  const pg = clone(base.segments); pg[1].page = 9;
  assert.ok(codes(run({ segments: pg })).includes("segment_outside_round"));
  // 미배정 구간: 지정 전에는 확인 필요, 지정하면 통과
  const withOther = docOf([["question", Q1, 1], ["other", "공통 사실관계 문단"]]);
  const dq = draftsOf(withOther.segments);
  const oStart = withOther.segments[1].start;
  const o1 = CORE.validateCompleteness({ documentText: withOther.doc, segments: withOther.segments, questions: dq.questions, shared: dq.shared });
  assert.ok(o1.issues.some((x) => x.code === "other_unassigned"));
  assert.equal(CORE.validateCompleteness({ documentText: withOther.doc, segments: withOther.segments, questions: dq.questions, shared: dq.shared, otherAssignments: { [oStart]: "passage" } }).status, "ok");
  // 어느 것도 차단(block)은 아니다
  for (const x of [run({}, cut), run({ segments: anc }), run({ segments: ov }), o1]) assert.ok(x.issues.every((i) => i.level !== "block"));
  // 요약은 문구 없이 코드만(문서 용량)
  const sum = CORE.completenessSummary(run({ segments: anc }));
  assert.ok(JSON.stringify(sum).length < 400); assert.ok(!JSON.stringify(sum).includes("원문"));
});

test("완전성: 앞 지문을 가리키는 문항에 함께 등록할 공통 지문이 없으면 경고한다(차단하지 않음)", () => {
  const q = "위 사례에서 갑의 해고는 정당한가? (총 25점)";
  const a = docOf([["question", q, 1]]);
  const c = check(a.doc, a.segments);
  assert.ok(c.issues.some((x) => x.code === "passage_reference_unresolved" && x.level === "warn"));
  const b = docOf([["other", "【공통 사례】 갑 회사는 을을 해고하였다."], ["question", q, 1]]);
  const withPassage = check(b.doc, b.segments, { otherAssignments: { [b.segments[0].start]: "passage" } });
  assert.ok(!withPassage.issues.some((x) => x.code === "passage_reference_unresolved"));
});

// ───────────────────────── Property 26 (선택, 작업 3.7) ─────────────────────────

test("Property 26: 수험생 답안 구간은 문항 초안·공통 자료·채점 요청 어디에도 들어가지 않는다", () => {
  // Feature: study-library-phase2-1, Property 26: 수험생 답안 구간은 채점 자료에 들어가지 않는다
  forAll("P26", (r) => {
    const parts = [];
    const nQ = int(r, 1, 3);
    for (let no = 1; no <= nQ; no++) {
      parts.push(["question", `제${no}문. ${filler(r)} (총 ${int(r, 10, 50)}점)`, r() < 0.7 ? no : null]);
      if (r() < 0.8) parts.push(["model_answer", "모범 " + filler(r), r() < 0.5 ? no : null]);
      if (r() < 0.6) parts.push(["student_answer", "STUDENT_TOKEN_" + no + " 수험생 우수답안 " + filler(r, 30), r() < 0.5 ? no : null]);
    }
    if (r() < 0.5) parts.push(["instructor_feedback", "채점평 " + filler(r)]);
    if (r() < 0.5) parts.push(["score_table", `제1문 (1)\t- 의의 (${int(r, 1, 9)}점)`]);
    if (r() < 0.5) parts.splice(int(r, 0, parts.length), 0, ["student_answer", "STUDENT_TOKEN_X " + filler(r, 30), null]);
    return docOf(parts);
  }, ({ doc, segments }) => {
    const d = draftsOf(segments);
    assert.ok(!JSON.stringify([d.questions, d.shared]).includes("STUDENT_TOKEN"), "초안·공통 자료에 없음");
    const round = { roundId: "r1", instructorFeedback: { text: d.shared.instructorFeedback, approved: true }, gradingRubric: { text: d.shared.gradingRubric, approved: true }, commonText: d.shared.other || undefined };
    for (const q of d.questions) {
      const rec = { id: "q" + q.questionNo, sourceMaterialId: "m", sourceRoundId: "r1", sourceQuestionNo: q.questionNo, question: q.question, rubric: q.modelAnswer, instructorFeedback: q.instructorFeedback, gradingRubric: q.gradingRubric || undefined };
      const c = ADP.composeForQuestion(rec, round, null);
      const qt = ADP.composeQuestionText(rec, round, rec.question, { questions: [rec], confirmCommon: true });
      assert.ok(!c.text.includes("STUDENT_TOKEN") && !qt.text.includes("STUDENT_TOKEN"), "채점 요청(기준·문제)에 없음");
    }
    const comp = CORE.validateCompleteness({ documentText: doc, segments, questions: d.questions, shared: d.shared });
    assert.ok(!comp.issues.some((x) => x.code === "student_answer_mixed"));
  });
});

test("완전성: 수험생 답안 텍스트가 등록 자료에 섞이면 확인 필요로 알린다", () => {
  const sa = "수험생 우수답안 전문 STUDENT 이 답안은 강사 자료가 아니다";
  const a = docOf([["question", Q1, 1], ["model_answer", MA1, 1], ["student_answer", sa]]);
  const d = draftsOf(a.segments);
  d.questions[0].modelAnswer += "\n" + sa;
  d.questions[0].editedFields = ["modelAnswer"];
  const c = CORE.validateCompleteness({ documentText: a.doc, segments: a.segments, questions: d.questions, shared: d.shared });
  assert.ok(c.issues.some((x) => x.code === "student_answer_mixed"));
});

// ───────────────────────── 원본 배점 확인 (3.8) ─────────────────────────

test("원본 배점 판독: 총점 표기·문항 머리·문항 끝 배점은 확정값, 물음 배점만 있거나 위치가 애매하면 확인 필요(N9)", () => {
  const cases = [
    ["제1문. 자원기반관점을 설명하시오. (총 25점) [2024년 5급공채 변형]", "determined", 25, "total"],
    ["제1문 (40점) 징계해고의 정당성을 논하시오.", "determined", 40, "question_head"],
    ["제2문. 직무평가의 네 기법을 비교하시오. (25점)", "determined", 25, "question_end"],
    ["제1문. 다음 물음에 답하시오. 1) 의의를 설명하시오. (10점) 2) 비교하시오. (15점)", "needs_review", null, "parts"],
    ["물음 1) 의의를 설명하시오 (10점) 물음 2) 한계를 논하시오", "needs_review", null, "parts"],
    ["제1문 (총 25점) 제2문 (총 30점)", "needs_review", null, "total"],
    ["배점 없음", "none", null, null],
    ["（총 ２５점）", "determined", 25, "total"],
  ];
  for (const [t, status, value, source] of cases) {
    const d = CORE.detectOriginalScore(t);
    same([d.status, d.value, d.source], [status, value, source], t);
  }
  const mismatch = CORE.detectOriginalScore("제1문. (총 25점) 1) 설명 (10점) 2) 논하시오 (10점)");
  assert.equal(mismatch.value, 25, "총점은 그대로(보정 없음)");
  assert.ok(mismatch.warnings.some((w) => w.code === "part_sum_mismatch"), "물음 배점 합이 다르면 경고만");
  assert.equal(CORE.detectOriginalScore("제1문. (총 25점) 1) 설명 (10점) 2) 논하시오 (15점)").warnings.length, 0);
  // 기존 함수(parseStatedScore)의 동작은 바꾸지 않았다. 등록 초안은 새 판독을 쓴다.
  assert.equal(CORE.parseStatedScore("1) 의의 (10점) 2) 비교 (15점)"), 10);
  const d = CORE.buildQuestionDrafts([{ type: "question", text: "제1문. 1) 의의 (10점) 2) 비교 (15점)", start: 0, end: 30, questionNo: 1 }]);
  assert.equal(d.questions[0].originalMaxScore, null, "첫 물음 배점을 문항 배점으로 쓰지 않는다");
});

// ───────────────────────── Property 24 ─────────────────────────

test("Property 24: 총점 표기 없이 물음 배점만 있으면 문항 배점을 확정하지 않는다", () => {
  // Feature: study-library-phase2-1, Property 24: 총점 표기 없이 물음 배점만 있으면 문항 배점을 확정하지 않는다
  forAll("P24", (r) => {
    const k = int(r, 2, 5);
    const label = pick(r, ["물음 ", "설문 ", "", "("]);
    const head = r() < 0.5 ? `제${int(r, 1, 9)}문. ` : "";
    const body = Array.from({ length: k }, (_, i) => `${label}${i + 1}) ${filler(r)} (${int(r, 1, 40)}${r() < 0.2 ? ".5" : ""}점)`).join(pick(r, [" ", "\n", "\n\n"]));
    return head + filler(r) + " " + body + (r() < 0.3 ? " [변형]" : "");
  }, (t) => {
    const d = CORE.detectOriginalScore(t);
    assert.notEqual(d.status, "determined");
    assert.equal(d.value, null);
    assert.ok(d.parts.length >= 2);
    const drafts = CORE.buildQuestionDrafts([{ type: "question", text: t, start: 0, end: t.length, questionNo: 1 }]);
    assert.equal(drafts.questions[0].originalMaxScore, null);
  });
});

// ───────────────────────── study-library 연결(vm) ─────────────────────────

const LW = load(["rubric-verify.js", "study-core.js", "study-adapter.js", "exam-session.js", "study-library.js"]);
const LIB = LW.CPLAStudyLibrary, LADP = LW.CPLAStudyAdapter;

function makeReview(o) {
  const questions = o.questions;
  const parts = [];
  questions.forEach((q) => { if (q.question) parts.push(["question", q.question, q.questionNo]); parts.push(["model_answer", q.modelAnswer, q.questionNo]); });
  if (o.sharedTable) parts.push(["score_table", o.sharedTable]);
  const { doc, segments } = docOf(parts);
  questions.forEach((q) => { q.originalQuestion = q.question; q.originalModelAnswer = q.modelAnswer; });
  return {
    roundId: "r1", materialId: "m1", material: { subject: "노동법", title: "T", fileName: "t.pdf" }, roundMeta: { roundNo: 1, title: "1회", startPage: 1, endPage: 5 },
    drafts: { shared: { instructorFeedback: "", originalInstructorFeedback: "", gradingRubric: o.sharedTable || "", originalGradingRubric: o.sharedTable || "" }, questions },
    scoreVerify: null, visuals: [], segments, documentText: doc, pages: [], spans: [], otherAssignments: {}, warnings: [], aiUsage: { detectRounds: 0, boundaries: 0, visual: 0, rubric: 0 },
    selected: { kind: "question", no: 1 }, activeTab: "question",
    step4: { include: questions.map(() => true), selection: { modelAnswer: true, instructorFeedback: true, gradingRubric: true } }, approved: false, checked: o.checked !== false, reviewedGaps: {},
  };
}
const freshDb = () => ({ questions: [], studyRounds: [], studyMaterials: [{ materialId: "m1", fileHash: "h1", title: "T", rounds: [{ roundId: "r1" }] }] });
async function register(review, db) {
  LW.getAppDB = () => db;
  LW.saveAppDB = () => true;
  LW.CPLAStudyStore = { saveSession: async () => {}, getPdf: async () => null };
  LIB.render();
  LIB._state.review = review;
  LIB._state.wizard = { step: 4 };
  await LIB.registerRound();
  return db;
}
const composeOf = (db, i) => LADP.composeForQuestion(db.questions[i || 0], db.studyRounds[0], LADP.defaultSelection(db.questions[i || 0]));
const MISMATCH = "제1문 (1)\t- 의의 TOKEN_TB (2점)\n- 개념 (3점)\n7점";

test("등록 연결: 불일치 배점표는 '확인 필요'로 저장되어 채점에 적용되지 않고, 인지 승인하면 적용되며, 고치면 승인이 풀린다", async () => {
  const review = makeReview({ questions: [{ questionNo: 1, question: "제1문. 자원기반관점 (총 7점)", modelAnswer: "모범 본문" }], sharedTable: MISMATCH });
  const db = await register(review, freshDb());
  const g = db.studyRounds[0].gradingRubric;
  assert.equal(g.verifyState, "needs_review"); assert.equal(g.text, MISMATCH, "원문 숫자를 고치지 않는다");
  assert.ok(g.verifiedHash);
  let c = composeOf(db);
  assert.ok(c.rubricExcluded && !c.text.includes("TOKEN_TB"), "결정 전에는 채점 자료에서 뺀다");
  assert.ok(c.text.includes("모범 본문"));
  await LIB.decideRubric("shared", "acknowledge");
  assert.equal(db.studyRounds[0].gradingRubric.verifyState, "acknowledged");
  c = composeOf(db);
  assert.ok(c.text.includes("TOKEN_TB") && !c.rubricExcluded, "인지 승인 후 적용");
  await LIB.decideRubric("shared", "exclude");
  assert.equal(db.studyRounds[0].gradingRubric.verifyState, "excluded");
  assert.ok(!composeOf(db).text.includes("TOKEN_TB"));
  await LIB.decideRubric("shared", "acknowledge");
  // 줄을 넣어 문자열이 바뀌면 이전 결정은 무효다. 이 삽입으로 합계가 맞으면 검증 완료가 된다.
  const res = await LIB.insertRubricLine("shared", 1, undefined, "- 예시 (2점)");
  assert.ok(res.ok);
  const g2 = db.studyRounds[0].gradingRubric;
  assert.equal(g2.verifyState, "ok");
  assert.equal(RV.verifyStateLabel(g2.verifyState), "검증 완료");
  assert.equal(g2.text, MISMATCH + "\n- 예시 (2점)");
  assert.equal(g2.originalText, MISMATCH, "원본 배점표는 사용자 수정본과 따로 보관된다(요구 7.7)");
  same(g2.edits, [{ op: "insert", questionNo: 1, afterRow: 2, line: "- 예시 (2점)" }]);
  assert.notEqual(g2.verifiedHash, g.verifiedHash);
  // 같은 문자열이 다시 어긋나게 바뀌면(삽입) 인지 승인이 남아 있지 않다
  await LIB.insertRubricLine("shared", 1, undefined, "- 추가 (1점)");
  assert.equal(db.studyRounds[0].gradingRubric.verifyState, "needs_review");
});

test("등록 연결: 문제 지문이 없는 문항은 등록하지 않고, 회차에 완전성 요약(차단 문항)을 남긴다", async () => {
  const review = makeReview({ questions: [{ questionNo: 1, question: "제1문. 해고의 정당성 (총 25점)", modelAnswer: "모범1" }, { questionNo: 2, question: "", modelAnswer: "모범2" }] });
  const db = await register(review, freshDb());
  same(db.questions.map((q) => q.sourceQuestionNo), [1]);
  const comp = db.studyRounds[0].completeness;
  assert.equal(comp.status, "blocked"); same(comp.blockedQuestions, [2]);
  assert.ok(comp.codes.includes("question_missing"));
});

test("등록 연결: 자동 판독 배점은 확인 전에는 확인되지 않은 배점으로 저장되고, 물음 배점만 있으면 값을 두지 않는다(요구 29.1·29.2)", async () => {
  const review = makeReview({ questions: [{ questionNo: 1, question: "제1문. 해고 (총 25점)", modelAnswer: "모범1" }, { questionNo: 2, question: "제2문. 1) 의의 (10점) 2) 비교 (15점)", modelAnswer: "모범2", originalMaxScore: 10 }] });
  let db = await register(review, freshDb());
  same(db.questions.map((q) => [q.originalMaxScore, q.originalMaxScoreConfirmed]), [[25, false], [null, false]], "첫 물음 배점(10)을 쓰지 않는다");
  LIB.confirmScore(0, 25);
  LIB.confirmScore(1, "25");
  LIB.confirmScore(1, "-3"); // 잘못된 값은 받지 않는다(이전 확인값 유지)
  db = await register(LIB._state.review, freshDb());
  same(db.questions.map((q) => [q.originalMaxScore, q.originalMaxScoreConfirmed]), [[25, true], [25, true]]);
  LIB.unconfirmScore(1);
  db = await register(LIB._state.review, freshDb());
  same(db.questions.map((q) => [q.originalMaxScore, q.originalMaxScoreConfirmed]), [[25, true], [null, false]]);
});

test("기존 회차 호환: 3단계 이전 회차는 열어서 다른 자료를 고쳐도 검증 상태를 자동으로 만들지 않고, 사용자가 검증하면 그때 기록한다", async () => {
  const db = freshDb();
  db.studyRounds.push({ roundId: "r1", materialId: "m1", status: "approved", gradingRubric: { text: MISMATCH, approved: true }, instructorFeedback: { text: "", approved: true }, segments: [] });
  const review = makeReview({ questions: [{ questionNo: 1, question: "제1문. 해고 (총 7점)", modelAnswer: "모범" }], sharedTable: MISMATCH, checked: false });
  review.approved = true;
  review.segments.push({ type: "other", start: review.documentText.length, end: review.documentText.length, page: 1 });
  LW.getAppDB = () => db; LW.saveAppDB = () => true;
  LW.CPLAStudyStore = { saveSession: async () => {}, getPdf: async () => null };
  LIB.render();
  LIB._state.review = review; LIB._state.wizard = null;
  LIB.assignOtherSegment(review.documentText.length, review.documentText.length, "exclude"); // persistDrafts를 부르는 다른 편집
  await settle();
  const g = db.studyRounds[0].gradingRubric;
  assert.equal(g.verifyState, undefined, "자동으로 상태를 만들지 않는다(미검증 유지)");
  assert.equal(db.studyRounds[0].completeness, undefined);
  assert.equal(RV.verifyStateLabel(g.verifyState), "미검증");
  assert.ok(LADP.composeForQuestion({ id: "x", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, rubric: "모범" }, db.studyRounds[0], null).text.includes("TOKEN_TB"), "기존 학습 기능(채점 적용)은 그대로");
  LIB.verifyScoresNow();
  await settle();
  assert.equal(db.studyRounds[0].gradingRubric.verifyState, "needs_review", "사용자가 검증을 실행하면 기록한다(검증 완료로 올리지 않음)");
  assert.ok(db.studyRounds[0].completeness);
});

test("등록 화면: 원본 배점을 확인하기 전에는 '추출·배점 검증 완료'를 표시하지 않고, 확인한 뒤에만 표시한다(등록은 막지 않는다)", async () => {
  // 4단계 화면을 그리는 마법사 상자만 있는 가짜 화면
  const box = { innerHTML: "", classList: { add() {}, remove() {} }, scrollIntoView() {} };
  const w = load(["rubric-verify.js", "study-core.js", "study-adapter.js", "exam-session.js", "study-library.js"],
    { getElementById: (id) => (id === "lib-wizard" ? box : null), querySelector: () => null });
  const lib = w.CPLAStudyLibrary;
  const db = freshDb();
  w.getAppDB = () => db;
  w.saveAppDB = () => true;
  w.CPLAStudyStore = { saveSession: async () => {}, getPdf: async () => null };
  lib.render();
  // 채점평·배점표는 원래 없다(선택 자료 부재는 검증 완료를 막지 않아야 한다)
  lib._state.review = makeReview({ questions: [
    { questionNo: 1, question: "제1문. 해고의 정당성 (총 25점)", modelAnswer: "모범1" },
    { questionNo: 2, question: "제2문. 구제절차 (총 30점)", modelAnswer: "모범2" },
  ] });
  lib._state.wizard = { step: 3 };
  const DONE = "추출·배점 검증 완료";
  const footerEnabled = () => box.innerHTML.includes("CPLAStudyLibrary.registerRound()") && !box.innerHTML.includes('disabled style="opacity:.5;pointer-events:none">모의고사 등록');

  await lib.goStep4();
  assert.ok(!box.innerHTML.includes(DONE), "확인 전(자동 판독값만 있음)");
  assert.ok(box.innerHTML.includes("원본 배점 미확인 2문항"));
  assert.ok(footerEnabled(), "미확인이어도 등록 버튼은 사용 가능");

  lib.confirmScore(0, 25);
  assert.ok(!box.innerHTML.includes(DONE), "한 문항만 확인");
  assert.ok(box.innerHTML.includes("원본 배점 미확인 1문항"));

  lib.confirmScore(1, 30);
  assert.ok(box.innerHTML.includes(DONE), "모두 확인하면 표시(없는 채점평·배점표는 오류가 아니다)");
  assert.ok(!box.innerHTML.includes("원본 배점 미확인"));

  lib.unconfirmScore(1);
  assert.ok(!box.innerHTML.includes(DONE), "확인을 풀면 다시 사라진다");

  lib.toggleInclude(1);
  assert.ok(box.innerHTML.includes(DONE), "등록에서 뺀 문항의 미확인은 세지 않는다");
  lib.toggleInclude(1);
  assert.ok(!box.innerHTML.includes(DONE));

  // 배점에 영향이 없는 수정과 화면 이동은 확인을 유지한다
  lib.confirmScore(1, 30);
  const edit = (no, value) => lib.onTextEdit("question", no, { value });
  edit(1, "제1문. 징계해고의 정당성 (총 25점)");
  edit(2, "제2문. 부당해고 구제절차 (총  30점)"); // 공백만 달라진 배점 표기
  lib.selectQuestion(2);
  lib.setReviewTab("modelAnswer");
  lib.backStep3();
  await lib.goStep4();
  assert.ok(box.innerHTML.includes(DONE), "확인 상태 유지");

  // 배점 표기가 바뀐 문항만 확인이 풀리고, 값은 새 지문의 판독값이 된다
  edit(2, "제2문. 부당해고 구제절차 (총 35점)");
  await lib.goStep4();
  assert.ok(!box.innerHTML.includes(DONE));
  assert.ok(box.innerHTML.includes("원본 배점 미확인 1문항"));
  assert.ok(box.innerHTML.includes("원본 배점 35점(자동 판독)"));

  // 미배정 구간을 문항에 포함해 배점 표기가 늘어도 풀린다
  const review = lib._state.review;
  const from = review.documentText.length + 1;
  review.documentText += "\n추가 물음 (5점)";
  lib.assignOtherSegment(from, review.documentText.length, "question:1");
  await lib.goStep4();
  assert.ok(box.innerHTML.includes("원본 배점 미확인 2문항"));

  lib.confirmScore(0, 25);
  await lib.registerRound();
  same(db.questions.map((q) => q.originalMaxScoreConfirmed), [true, false], "미확인 문항이 있어도 등록된다");

  // 등록 뒤 문제 관리에서 고치는 경로(app.js saveExamEdit → markEdited)
  const CORE2 = w.CPLAStudyCore;
  const saved = db.questions[0];
  const typo = CORE2.markEdited(saved, "question", "sourceOriginalQuestion", saved.question.replace("징계해고", "징계 해고"));
  same([typo.originalMaxScoreConfirmed, typo.originalMaxScore], [true, 25]);
  const changed = CORE2.markEdited(saved, "question", "sourceOriginalQuestion", saved.question.replace("총 25점", "총 40점"));
  same([changed.originalMaxScoreConfirmed, changed.originalMaxScore], [false, 40]);
  assert.equal(saved.originalMaxScoreConfirmed, true, "원래 레코드는 바꾸지 않는다");

  // 재등록 병합: 사용자 수정본을 유지하는데 그 배점 표기가 확인한 지문과 다르면 확인을 풀어 저장한다
  const merged = CORE2.mergeRegisteredQuestionsDetailed([changed], [{ ...saved, id: "new" }], db.studyMaterials, db.studyRounds, 1, "h1").questions;
  assert.equal(merged.length, 1);
  same([merged[0].question, merged[0].originalMaxScoreConfirmed, merged[0].originalMaxScore], [changed.question, false, 40]);
});

// ───────────────────────── QA 결함 회귀 ─────────────────────────

test("가점 행: 줄 머리가 가점 표기인 행은 일반 세부 배점과 분리하고, 설명 속 '가점'은 일반 항목이다(삽입 미리보기 포함)", () => {
  const base = ["제1문 (1)\t- 의의 (20점)", "- 요건 (15점)", "- 사례 (10점)", "45점"];
  const BONUS = "가점: 판례 정확한 원문 인용 시 (2점)";
  const table = base.concat(BONUS).join("\n");
  const summary = (t) => {
    const res = RV.verifyRubric(t, { statedTotal: 45 });
    return [res.parsed.rows[0].itemsSum, res.totals.bonusTotal, res.totals.rowScoreSum, res.warnings.map((w) => w.code)];
  };
  same(summary(table), [45, 2, 45, []]);
  for (const line of [BONUS, "- 가점 : 원문 인용 (2점)", "[가점] 원문 인용 (2점)", "(가산점) 2점", "※ 가산점 2점", "가점 (2점)", "① 가점 항목: 도식화 (2점)"])
    same(summary(base.concat(line).join("\n")), [45, 2, 45, []], line);
  for (const line of ["- 가점 포인트까지 서술 (2점)", "- 가점제도의 의의 (2점)", "가산임금의 지급 (2점)", "- 판례의 가점 요소를 설명 (2점)"])
    assert.equal(RV.verifyRubric(base.concat(line).join("\n"), {}).parsed.rows[0].itemsSum, 47, line);
  // 삽입 전후 미리보기(문항별 합계)에도 같게 반영한다
  const short = [base[0], base[1], base[3], BONUS].join("\n");
  const res = RV.insertScoreLine(short, { questionNo: 1 }, "- 사례 (10점)", { statedTotal: 45 });
  same([res.before[0].itemsSum, res.before[0].bonus, res.after[0].itemsSum, res.after[0].bonus], [35, 2, 45, 2]);
  const more = RV.insertScoreLine(table, { questionNo: 1 }, "[가점] 도식화 (1점)", { statedTotal: 45 });
  same([more.after[0].itemsSum, more.after[0].score, more.after[0].bonus], [45, 45, 3]);
});

/** 검토 화면을 실제로 여는 환경. pages = 이 기기의 추출 텍스트 */
function screen(db, pages, globals, sessions = new Map()) {
  const box = { innerHTML: "", classList: { add() {}, remove() {} }, scrollIntoView() {} };
  const w = load(["pdf-extract.js", "rubric-verify.js", "study-core.js", "study-adapter.js", "exam-session.js", "account-guard.js", "study-library.js"],
    { getElementById: (id) => (id === "lib-wizard" ? box : null), querySelector: () => null }, globals);
  w.getAppDB = () => db;
  w.saveAppDB = () => true;
  w.CPLAStudyStore = {
    saveSession: async (uid, row) => { sessions.set(uid + "|" + row.materialId, clone(row)); },
    getSession: async (uid, key) => clone(sessions.get(uid + "|" + key)),
    getPdf: async () => null, listPages: async () => clone(pages),
  };
  w.CPLAStudyLibrary.render();
  return { lib: w.CPLAStudyLibrary, box, db, w, sessions };
}
const roundDb = () => ({ questions: [], studyRounds: [], studyMaterials: [{ materialId: "m1", fileHash: "h1", title: "T", subject: "노동법", rounds: [{ roundId: "r1", roundNo: 1, title: "1회", startPage: 1, endPage: 1 }] }] });
/** 저장 → 새로고침(JSON 왕복·새 화면) → 재진입. sessions = 새로고침 뒤에도 남는 임시저장 */
async function reopen(db, pages, sessions) {
  const s = screen(clone(db), pages, undefined, sessions);
  await s.lib.openRound("m1", "r1");
  assert.ok(s.box.innerHTML.includes("추출 결과 검토"), "검토 화면이 열린다");
  return s;
}
const GAP_WARN = "에 배점 표기가 있습니다";

test("확인한 구간 밖 원문: 구간이 없는 회차도 새로고침·재진입 뒤 유지되고, 원문이 바뀌면 다시 경고한다", async () => {
  const pages = [{ page: 1, text: "- 의의 서술 5점 · 개념 3점" }];
  const db = roundDb();
  const s = screen(db, pages);
  await s.lib.openRound("m1", "r1");
  assert.ok(s.box.innerHTML.includes(GAP_WARN));
  await s.lib.reviewGap(0);
  assert.ok(!s.box.innerHTML.includes(GAP_WARN));
  assert.equal(db.studyRounds[0].segments.length, 0);
  assert.ok(!(await reopen(db, pages)).box.innerHTML.includes(GAP_WARN), "재진입 뒤에도 유지");
  assert.ok((await reopen(db, [{ page: 1, text: "- 의의 서술 7점 · 개념 3점" }])).box.innerHTML.includes(GAP_WARN), "원문이 바뀌면 다시 경고");
});

test("확인한 구간 밖 원문: 구간이 있는 회차도 등록·재진입 뒤 유지되고, 그 구간의 원문이 바뀌면 다시 경고한다", async () => {
  const HEAD = "제1문. 해고의 정당성 (총 25점)";
  const pages = [{ page: 1, text: HEAD + "\n- 누락된 배점 5점" }];
  const db = roundDb();
  const s = screen(db, pages);
  await s.lib.openRound("m1", "r1");
  // AI 분리 없이 합성 구간·문항을 넣는다(QA 콘솔에서 쓰는 방법과 같은 모양)
  const r = s.lib._state.review;
  r.segments = [{ type: "question", questionNo: 1, start: 0, end: HEAD.length, page: 1, chars: HEAD.length, anchorsVerified: true }];
  r.drafts.questions = [{ questionNo: 1, question: HEAD, originalQuestion: HEAD, modelAnswer: "", originalModelAnswer: "", instructorFeedback: "", gradingRubric: "", questionPages: [1], modelAnswerPages: [], warnings: [] }];
  await s.lib.reviewGap(HEAD.length);
  await s.lib.goStep4();
  await s.lib.registerRound();
  assert.equal(db.questions.length, 1);
  assert.ok(!(await reopen(db, pages)).box.innerHTML.includes(GAP_WARN));
  assert.ok((await reopen(db, [{ page: 1, text: HEAD + "\n- 누락된 배점 7점" }])).box.innerHTML.includes(GAP_WARN));
});

test("가점 구역: [가점] 아래 항목은 일반 배점에 넣지 않고, 다음 구역에서 일반으로 돌아오며, 불명확하면 어느 합계에도 넣지 않고 검토 필요다", () => {
  const head = ["제1문 (1)\t- 의의 (20점)", "- 요건 (15점)", "- 사례 (10점)", "45점"];
  const run = (...tail) => {
    const res = RV.verifyRubric(head.concat(tail).join("\n"), {});
    return { rows: res.parsed.rows.map((r) => [r.itemsSum, r.bonusPoints || 0]), codes: res.warnings.map((w) => w.code) };
  };
  const A = "- 판례 원문 인용 (2점)", B = "- 도식화 (1점)";
  for (const header of ["[가점]", "[가점] 다음 사항을 쓴 경우", "가점 항목:", "<가점>", "(가점)", "■ 가산점"])
    same(run(header, A, B), { rows: [[45, 3]], codes: [] }, header);
  same(run("[가점]", "", A, B), { rows: [[45, 3]], codes: [] }, "제목 바로 뒤 빈 줄");
  // 다음 문항 행·일반 배점 구역·감점 구역에서 일반 분류로 돌아온다
  same(run("[가점]", A, "제1문 (2)\t- 효과 (5점)", "- 한계 (3점)", "8점"), { rows: [[45, 2], [8, 0]], codes: [] });
  for (const next of ["[일반 배점]", "기본 배점:", "감점:"]) same(run("[가점]", A, next, "- 결론 (5점)").rows, [[50, 2]], next);
  // 구분이 불명확하면 합산하지 않고 검토 대상으로 남긴다
  for (const tail of [
    ["[가점]", A, "", "- 결론 (5점)"],
    ["[가점]", A, "기타 서술", "- 결론 (5점)"],
    ["[가점]", A, "결론 (5점)"],
    ["가점: 도식화하면 부여", "- 결론 (5점)"],
  ]) {
    const out = run(...tail);
    assert.equal(out.rows[0][0], 45, tail.join(" / "));
    same(out.codes, ["bonus_unclear"], tail.join(" / "));
  }
  same(run("가점: 각 1점, 최대 3점").codes, ["bonus_unclear"]);
  same(run("[가점] (최대 3점)", A), { rows: [[45, 0]], codes: ["bonus_unclear"] }, "한도가 적힌 제목 아래 항목");
  same(run("【가점】 원문 인용 (2점)"), { rows: [[45, 2]], codes: [] });
  same(run("[가점] 총 3점", A, B), { rows: [[45, 3]], codes: [] }, "총점이 적힌 제목");
  const unclear = head.concat("[가점]", A, "", "- 결론 (5점)").join("\n");
  assert.equal(RV.rubricState(unclear, {}, null).state, "needs_review", "기존 검토 필요 정책");
  // 삽입 미리보기도 같은 분류를 쓴다
  const res = RV.insertScoreLine(head.concat("[가점]", A).join("\n"), { questionNo: 1 }, B);
  same([res.after[0].itemsSum, res.after[0].bonus], [45, 3]);
});

test("직접 입력 자료: AI 자료 분리를 하지 않은 회차도 재진입 때 복원하고, 저장 동작이 지우지 않으며, 명시적 삭제는 유지한다", async () => {
  const pages = [{ page: 1, text: "- 의의 서술 5점" }];
  const FB_IN = "직접 입력한 채점평", TB_IN = "직접 입력 배점표\n- 쟁점 (5점)";
  const first = screen(roundDb(), pages);
  await first.lib.openRound("m1", "r1");
  first.lib.selectShared("instructorFeedback");
  first.lib.onTextEdit("instructorFeedback", null, { value: FB_IN });
  first.lib.selectShared("gradingRubric");
  first.lib.onTextEdit("gradingRubric", null, { value: TB_IN });
  first.lib.verifyScoresNow();
  await settle();
  first.db.studyRounds[0].commonText = "저장된 공통 지문";
  const stored = (s) => [s.db.studyRounds[0].instructorFeedback.text, s.db.studyRounds[0].gradingRubric.text, s.db.studyRounds[0].commonText];

  const second = await reopen(first.db, pages);
  same([second.lib._state.review.drafts.shared.instructorFeedback, second.lib._state.review.drafts.shared.gradingRubric], [FB_IN, TB_IN], "재진입 복원");
  await second.lib.reviewGap(0); // [확인함]
  second.lib.verifyScoresNow(); // [배점표 검증]
  await settle();
  same(stored(second), [FB_IN, TB_IN, "저장된 공통 지문"]);
  assert.equal(second.db.studyRounds[0].gradingRubric.edited, true, "편집 상태 유지");

  // 사용자가 비운 것은 비운 채로 남는다
  second.lib.selectShared("gradingRubric");
  second.lib.onTextEdit("gradingRubric", null, { value: "" });
  second.lib.verifyScoresNow();
  await settle();
  const third = await reopen(second.db, pages);
  third.lib.verifyScoresNow();
  await settle();
  same(stored(third), [FB_IN, "", "저장된 공통 지문"]);
});

test("직접 입력 자료: AI 자료 분리(가짜 응답)를 실행해도 직접 입력한 공통 자료를 덮거나 비우지 않는다", async () => {
  const pages = [{ page: 1, text: "추출된 배점표 (3점)" }];
  // 실제 AI를 부르지 않는다. 응답만 바꿔 가며 화면의 분리 경로를 실행한다.
  let segments = [];
  const fetch = async () => ({ ok: true, json: async () => ({ segments, warnings: [] }) });
  const db = roundDb();
  db.studyRounds.push({ roundId: "r1", materialId: "m1", roundNo: 1, status: "extracted", instructorFeedback: { text: "직접 입력한 채점평", originalText: "" }, gradingRubric: { text: "직접 입력 배점표", originalText: "" } });
  const s = screen(db, pages, { fetch });
  await s.lib.openRound("m1", "r1");
  const rec = () => [s.db.studyRounds[0].instructorFeedback.text, s.db.studyRounds[0].gradingRubric.text];
  await s.lib.runBoundaries(); // 아무 구간도 못 찾음
  same(rec(), ["직접 입력한 채점평", "직접 입력 배점표"]);
  segments = [{ type: "score_table", start: 0, end: pages[0].text.length, page: 1 }];
  await s.lib.runBoundaries(); // 배점표를 찾음
  same(rec(), ["직접 입력한 채점평", "직접 입력 배점표"], "직접 입력이 우선");
  assert.equal(s.db.studyRounds[0].gradingRubric.originalText, pages[0].text, "추출본은 원문으로 보관");
});

const HEAD = "제1문. 해고의 정당성 (총 25점)";
/** AI 분리 결과 대신 합성 문제 구간 + 미배정 구간과 문항 초안을 넣는다 */
function inject(review) {
  review.segments = [
    { type: "question", questionNo: 1, start: 0, end: HEAD.length, page: 1, chars: HEAD.length, anchorsVerified: true },
    { type: "other", questionNo: null, start: HEAD.length, end: review.documentText.length, page: 1, chars: review.documentText.length - HEAD.length, anchorsVerified: true },
  ];
  review.drafts.questions = [{ questionNo: 1, question: HEAD, originalQuestion: HEAD, modelAnswer: "", originalModelAnswer: "", instructorFeedback: "", gradingRubric: "", questionPages: [1], modelAnswerPages: [], warnings: [] }];
}

test("미배정 구간 제외: 재진입·새로고침·재저장·등록 뒤에도 유지되고 공통 지문과 채점 자료에 들어가지 않으며, 원문이 바뀌면 재사용하지 않는다", async () => {
  const pages = [{ page: 1, text: HEAD + "\n삭제할 안내문 5점 EXCLUDE_ME" }];
  const db = roundDb();
  const first = screen(db, pages);
  await first.lib.openRound("m1", "r1");
  inject(first.lib._state.review);
  const end = first.lib._state.review.documentText.length;
  first.lib.assignOtherSegment(HEAD.length, end, "exclude");
  await settle();
  assert.equal(db.studyRounds[0].commonText, undefined);
  same(Object.keys(db.studyRounds[0].excludedSegments), [String(HEAD.length)]);

  const second = await reopen(db, pages, first.sessions);
  assert.equal(second.lib._state.review.otherAssignments[HEAD.length], "exclude");
  second.lib.verifyScoresNow(); // 다시 저장
  await settle();
  assert.equal(second.db.studyRounds[0].commonText, undefined);
  await second.lib.goStep4();
  await second.lib.registerRound();

  const third = await reopen(second.db, pages, first.sessions);
  third.lib.verifyScoresNow();
  await settle();
  const round = third.db.studyRounds[0], q = third.db.questions[0];
  assert.equal(third.lib._state.review.otherAssignments[HEAD.length], "exclude");
  assert.equal(round.commonText, undefined);
  const qt = ADP.composeQuestionText(q, round, q.question, { questions: third.db.questions, confirmCommon: true });
  assert.ok(!qt.text.includes("EXCLUDE_ME") && !ADP.composeForQuestion(q, round, null).text.includes("EXCLUDE_ME"));

  const changed = await reopen(third.db, [{ page: 1, text: HEAD + "\n삭제할 안내문 7점 EXCLUDE_ME" }], first.sessions);
  same(changed.lib._state.review.otherAssignments, {}, "같은 위치라도 원문이 다르면 다시 고르게 한다");
});

test("미등록 초안: 임시저장에서 문제·모범답안 수정을 복원하고, 그 뒤 저장 자료가 달라졌으면 덮어 쓰지 않는다", async () => {
  const pages = [{ page: 1, text: HEAD + "\n공통 사실관계" }];
  const db = roundDb();
  const first = screen(db, pages);
  await first.lib.openRound("m1", "r1");
  inject(first.lib._state.review);
  first.lib.selectQuestion(1);
  first.lib.onTextEdit("question", 1, { value: HEAD + " 수정본" });
  first.lib.onTextEdit("modelAnswer", 1, { value: "직접 고친 모범답안" });
  first.lib.confirmScore(0, 25);
  await settle();
  assert.equal(db.questions.length, 0, "아직 등록 전");

  const second = await reopen(db, pages, first.sessions);
  const d = second.lib._state.review.drafts.questions[0];
  same([d.question, d.modelAnswer, d.scoreConfirmed], [HEAD + " 수정본", "직접 고친 모범답안", true]);

  const other = clone(db);
  other.studyRounds[0].instructorFeedback.text = "다른 기기에서 저장한 채점평";
  const third = await reopen(other, pages, first.sessions);
  assert.equal(third.lib._state.review.drafts.shared.instructorFeedback, "다른 기기에서 저장한 채점평");
  assert.equal(third.lib._state.review.drafts.questions.length, 0, "오래된 임시저장은 쓰지 않는다");
});

test("이탈 경고: 등록한 회차의 문항 수정과 임시저장 실패는 닫기·새로고침 전에 알리고, 복원되는 미등록 초안에는 경고하지 않는다", async () => {
  const handlers = {}, asked = [];
  let answer = false;
  const globals = () => ({ window: { addEventListener: (n, f) => { handlers[n] = f; } }, confirm: (m) => { asked.push(m); return answer; } });
  const unload = () => { let stopped = false; handlers.beforeunload({ preventDefault: () => { stopped = true; } }); return stopped; };
  const pages = [{ page: 1, text: HEAD }];
  const db = roundDb();
  db.studyRounds.push({ roundId: "r1", materialId: "m1", roundNo: 1, status: "approved", segments: [] });
  db.questions.push({ id: "q1", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: HEAD, rubric: "" });
  const s = screen(db, pages, globals());
  await s.lib.openRound("m1", "r1");
  assert.equal(unload(), false, "고치기 전");
  s.lib.onTextEdit("question", 1, { value: HEAD + " 수정" });
  assert.equal(unload(), true);
  s.lib.closeWizard();
  assert.ok(s.lib._state.wizard, "취소하면 화면이 남는다");
  assert.match(asked.at(-1), /반영되지 않으며/);
  answer = true;
  s.lib.closeWizard();
  assert.equal(s.lib._state.wizard, null);
  assert.equal(unload(), false);

  const draft = screen(roundDb(), pages, globals());
  await draft.lib.openRound("m1", "r1");
  inject(draft.lib._state.review);
  draft.lib.onTextEdit("question", 1, { value: HEAD + " 수정" });
  draft.lib.verifyScoresNow();
  await settle();
  assert.equal(unload(), false, "임시저장에서 복원되므로 경고하지 않는다");
  draft.w.CPLAStudyStore.saveSession = async () => { throw new Error("QuotaExceededError"); };
  draft.lib.verifyScoresNow();
  await settle();
  assert.equal(unload(), true, "임시저장 실패");
});

test("결정 취소 버튼은 효력이 있는 결정(인지 승인·제외)에만 보인다", async () => {
  const s = screen(freshDb(), []);
  s.lib._state.review = makeReview({ questions: [{ questionNo: 1, question: "제1문. 자원기반관점 (총 7점)", modelAnswer: "모범" }], sharedTable: MISMATCH });
  s.lib._state.wizard = { step: 3 };
  const shown = () => s.box.innerHTML.includes("결정 취소");
  await s.lib.goStep4();
  assert.ok(!shown(), "결정 전");
  await s.lib.decideRubric("shared", "acknowledge");
  assert.ok(shown());
  s.lib.onTextEdit("gradingRubric", 1, { value: MISMATCH + "\n- 추가 (1점)" });
  await s.lib.goStep4();
  assert.ok(s.box.innerHTML.includes("확인 필요"), "수정하면 검토 필요로 돌아온다");
  assert.ok(!shown(), "무효가 된 결정에는 버튼이 없다");
});

// ───────────────────────── 회차 판(rev)·문서 용량 ─────────────────────────

test("회차 판: 검증 상태·삽입 이력·완전성 요약이 바뀌면 분리 회차의 새 판이 되고, 늘어나는 크기는 작다", async () => {
  const w = load(["rubric-verify.js", "study-core.js", "storage-split.js", "account-guard.js", "study-adapter.js", "library-store.js"]);
  const rows = new Map();
  const store = { list: async () => [...rows.values()].map(clone), put: async (uid, row) => { rows.set(row.materialId, clone(row)); } };
  const ls = w.CPLALibraryStore.create({ store, env: () => "qa", emit: () => {} });
  ls.open("A"); await ls.ready();
  const db = { history: [], flashcards: [], questions: [], studyMaterials: [], studyRounds: [] };
  ls.mergeInto(db);
  assert.ok(ls.claimMaterial("mX"));
  db.studyMaterials.push({ materialId: "mX", title: "X", fileHash: "hX", rounds: [{ roundId: "r1", roundNo: 1 }] });
  ls.capture(db);
  assert.ok(ls.claimRound("mX", "r1"));
  const round = { roundId: "r1", materialId: "mX", roundNo: 1, status: "approved", gradingRubric: { text: MISMATCH, approved: true }, instructorFeedback: { text: "", approved: true } };
  db.studyRounds.push(round);
  db.questions.push({ id: "q1", sourceMaterialId: "mX", sourceRoundId: "r1", sourceQuestionNo: 1, question: "문제", rubric: "모범" });
  ls.capture(db); await settle();
  const k = "libround:mX~r1";
  const rev1 = rows.get(k).rev;
  const bytes1 = ls.estimateRoundBytes(round, db.questions, db.studyMaterials[0]);
  round.gradingRubric.verifyState = "needs_review";
  round.gradingRubric.verifiedHash = RV.textHash(MISMATCH);
  round.gradingRubric.edits = [{ op: "insert", questionNo: 1, afterRow: 2, line: "- 예시 (2점)" }];
  round.completeness = { v: 1, status: "needs_review", codes: ["anchor_unverified", "uncovered_score"], blockedQuestions: [], materials: { modelAnswer: { 1: "present" }, instructorFeedback: "absent_in_source", gradingRubric: "present" } };
  ls.capture(db); await settle();
  assert.equal(rows.get(k).rev, rev1 + 1, "같은 판의 내용 변경이 아니라 새 판");
  assert.equal(rows.get(k).round.gradingRubric.verifyState, "needs_review");
  round.gradingRubric.verifyState = "acknowledged";
  ls.capture(db); await settle();
  assert.equal(rows.get(k).rev, rev1 + 2);
  const bytes2 = ls.estimateRoundBytes(round, db.questions, db.studyMaterials[0]);
  assert.ok(bytes2 - bytes1 < 1024, "추가 필드는 1KiB 미만: " + (bytes2 - bytes1));
});
