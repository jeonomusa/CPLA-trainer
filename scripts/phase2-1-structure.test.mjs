/**
 * Phase 2.1 4단계 — 회차·문항·물음 계층 구조(작업 4.1~4.12).
 * Property 3·6·21·1(필수), Property 27·30(선택, 작업 4.7·4.9)과 회귀 테스트.
 *
 * 실제로 실행하는 것: study-structure.js(proposeStructure·makeRangeRef·resolveRangeRef·shiftRanges·revalidateStructure·buildExamTree),
 *   study-core.js(markEdited·mergeReextraction·mergeRegisteredQuestionsDetailed·validateCompleteness), study-adapter.js(composeQuestionText),
 *   study-library.js(구조 확인·직접 지정·공통 지문 적용 문항·등록·재진입, vm), library-store.js(회차 판).
 * 가짜인 것: 화면(DOM), 앱 DB 저장(saveAppDB), IndexedDB(Map). 합성 데이터만 쓴다. 실제 PDF·실제 AI 호출·Firestore 규칙·브라우저 화면은 검증하지 않는다.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { forAll, int, pick } from "./helpers/prop.mjs";

const SRC = (f) => readFileSync(new URL("../js/" + f, import.meta.url), "utf8");
function load(files, doc, globals) {
  const sandbox = { window: {}, console, setTimeout, clearTimeout, document: doc || { getElementById: () => null, querySelector: () => null }, ...globals };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of files) vm.runInContext(SRC(f), sandbox, { filename: f });
  return sandbox.window;
}
const W = load(["pdf-extract.js", "rubric-verify.js", "study-core.js", "study-structure.js", "study-adapter.js"]);
const ST = W.CPLAStudyStructure, CORE = W.CPLAStudyCore, RV = W.CPLARubricVerify, ADP = W.CPLAStudyAdapter;
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg || "값이 같아야 한다");
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };
const norm = (s) => String(s).replace(/\s/g, "");
const count = (hay, needle) => { let n = 0, at = hay.indexOf(needle); while (at >= 0) { n++; at = hay.indexOf(needle, at + 1); } return n; };

// ───────────────────────── 합성 문항 생성기 ─────────────────────────

const WORDS = ["사용자는", "근로자를", "해고", "정당성", "판단", "사안에서", "회사는", "취업규칙", "징계", "임금", "노동조합", "단체협약"];
/** 표지·배점·질문 어미가 없는 문장 */
const sentence = (r) => Array.from({ length: int(r, 2, 6) }, () => pick(r, WORDS)).join(" ") + " 있다";
const MARK = {
  e1: (n) => "물음 " + n, e2: (n) => "【물음 " + n + "】", e3: (n) => "[설문 " + n + "]", e4: (n) => "(물음 " + n + ")",
  paren: (n) => "(" + n + ")", close: (n) => n + ")", dot: (n) => n + ".", circle: (n) => String.fromCharCode(0x2460 + n - 1), kor: (n) => "가나다라마바사"[n - 1] + ".",
};
const EXPLICIT = ["e1", "e2", "e3", "e4"];
/** 사례 본문 + 물음 블록. variant가 ok가 아니면 숫자 표지 조건 하나를 깬다 */
function genQuestion(r) {
  const style = pick(r, Object.keys(MARK));
  const variant = pick(r, ["ok", "ok", "start2", "gap", "noAsk", "noBody", "single"]);
  const k = variant === "single" ? 1 : int(r, 2, 5);
  let nums = Array.from({ length: k }, (_, i) => i + 1);
  if (variant === "start2") nums = nums.map((n) => n + 1);
  if (variant === "gap") nums = nums.map((n, i) => (i === k - 1 ? n + 1 : n));
  const bad = int(r, 0, k - 1);
  const scores = [];
  const blocks = nums.map((n, i) => {
    const b = MARK[style](n) + " " + sentence(r);
    if (variant === "noAsk" && i === bad) { scores.push(undefined); return b; }
    if (r() < 0.5) { const sc = int(r, 5, 30); scores.push(sc); return b + " (" + sc + "점)"; }
    scores.push(undefined);
    return b + " 검토하시오.";
  });
  const body = variant === "noBody" ? [] : Array.from({ length: int(r, 1, 3) }, () => sentence(r));
  return { text: body.concat(blocks).join("\n"), body, blocks, style, explicit: EXPLICIT.includes(style), variant, k, nums, scores, labels: nums.map((n) => MARK[style](n)) };
}
const consecutive = (nums) => nums.every((n, i) => n === i + 1);

// ───────────────────────── Property 3 (작업 4.2) ─────────────────────────

test("Property 3: 물음 후보는 표지 규칙을 만족할 때만 생기고 이름은 원문을 따른다", () => {
  assert.equal(ST.proposeStructure.length, 1, "입력은 문항 텍스트 하나뿐이다(모범답안·배점표를 받지 않는다)");
  forAll("Property 3", genQuestion, (g) => {
    const p = ST.proposeStructure(g.text);
    same(ST.proposeStructure(g.text), p, "같은 텍스트면 같은 결과");
    if (g.explicit) {
      assert.equal(p.parts.length, g.k, "명시적 표지는 후보");
      assert.equal(p.needsReview, !consecutive(g.nums) || g.k < 2);
    } else if (g.variant === "ok") {
      assert.equal(p.parts.length, g.k, "숫자 표지 조건을 모두 만족하면 후보");
      assert.equal(p.needsReview, false);
    } else {
      assert.equal(p.parts.length, 0, "숫자 표지 조건을 하나라도 어기면 후보가 없다: " + g.variant);
      assert.equal(p.needsReview, g.variant !== "single", "판단이 어려우면 검토 대상(요구 10.4)");
    }
    p.parts.forEach((part, i) => {
      assert.equal(part.label, g.labels[i], "이름은 원문 표지 그대로");
      assert.equal(g.text.substr(part.stem.s, part.label.length), part.label, "이름은 원문의 부분 문자열");
      assert.equal(g.text.slice(part.stem.s, part.stem.e), g.blocks[i], "물음 범위는 그 블록");
      assert.equal(part.maxScore, g.scores[i], "블록의 배점 표기가 하나일 때만 배점");
    });
    if (p.parts.length) assert.equal(p.passage ? g.text.slice(p.passage.s, p.passage.e) : "", g.body.join("\n"), "앞 지문(사례) 범위");
  });
});

test("물음 판별: 사례 속 사실 나열과 줄 중간의 물음 언급은 물음 후보가 아니다(요구 10.1·10.8)", () => {
  const facts = "다음 사실관계를 보고 물음에 답하시오\n1. 회사는 근로자를 고용했다\n2. 회사는 근로자를 해고했다\n사용자의 해고는 정당한가? (50점)";
  const a = ST.proposeStructure(facts);
  same([a.parts.length, a.needsReview], [0, true], "질문 어미가 없는 사실 블록");
  const inline = "사례 본문 회사는 근로자를 해고했다. 물음 1에서 본 바와 같이 물음 2를 검토하시오. (30점)";
  same(ST.proposeStructure(inline).parts, [], "줄 맨 앞이 아닌 물음 언급");
  same(ST.proposeStructure(""), { passage: null, parts: [], needsReview: false, reasons: [], marker: null });
});

// ───────────────────────── Property 6 (작업 4.4) ─────────────────────────

const SYL = [..."가각간갈감갑강개객거건걸검게겨격견결경계고곡곤골공과관광교구국군궁권귀규균극근글금급기긴길"];
function hangulText(r, min, max) {
  let s = "";
  const n = int(r, min, max);
  for (let i = 0; i < n; i++) { const k = r(); s += k < 0.12 ? " " : k < 0.16 ? "\n" : pick(r, SYL); }
  return s;
}
const asciiText = (r) => Array.from({ length: int(r, 1, 12) }, () => pick(r, [..."abcXYZ0129 \n"])).join("");

test("Property 6: 범위 참조는 바깥 변경에는 따라가고 안쪽 변경은 감지한다", () => {
  let checked = 0, runs = 0;
  forAll("Property 6", (r) => {
    const t = hangulText(r, 40, 220);
    const s = int(r, 0, t.length - 12);
    const e = int(r, s + 8, Math.min(t.length, s + 60));
    const outside = r() < 0.5 ? "insert" : "delete";
    const before = r() < 0.5;
    const ins = asciiText(r);
    const a = before ? int(r, 0, s) : int(r, e, t.length), b = before ? int(r, a, s) : int(r, a, t.length);
    const p = before ? int(r, 0, s) : int(r, e, t.length);
    return { t, s, e, outside, ins, a, b, p, inner: int(r, s, e - 1) };
  }, (x) => {
    runs++;
    const ref = ST.makeRangeRef(x.t, x.s, x.e);
    const content = norm(x.t.slice(x.s, x.e));
    if (!ref || content.length < 6 || count(norm(x.t), content) !== 1) return true; // 같은 내용이 둘 이상이면 위치를 하나로 특정할 수 없다(전제 밖)
    const moved = x.outside === "insert" ? x.t.slice(0, x.p) + x.ins + x.t.slice(x.p) : x.t.slice(0, x.a) + x.t.slice(x.b);
    if (count(norm(moved), content) !== 1) return true;
    checked++;
    const res = ST.resolveRangeRef(moved, ref);
    assert.ok(res.status === "ok" || res.status === "moved", "바깥 변경은 따라간다: " + res.status);
    assert.equal(norm(moved.slice(res.s, res.e)), content, "같은 내용의 구간");
    if (x.outside === "insert" && x.p >= x.e) assert.equal(res.status, "ok", "범위 뒤 변경은 위치도 그대로");
    let i = x.inner;
    while (i < x.e && /\s/.test(x.t[i])) i++;
    if (i >= x.e) return true;
    const changed = x.t.slice(0, i) + "Z" + x.t.slice(i + 1);
    assert.equal(ST.resolveRangeRef(changed, ref).status, "needs_review", "안쪽 내용 변경은 감지한다");
  });
  assert.ok(checked > runs / 2, "검사한 경우가 절반 이상: " + checked + "/" + runs);
});

test("범위 참조: 같은 내용이 둘이 되면 위치를 정하지 않고, 잘못된 참조는 확인 필요다", () => {
  const t = "가나다라마바사아자차 카타파하";
  const ref = ST.makeRangeRef(t, 0, 10);
  same(ST.resolveRangeRef(t, ref), { status: "ok", s: 0, e: 10 });
  assert.equal(ST.resolveRangeRef("앞 " + t + " 뒤 " + t, ref).status, "needs_review", "둘 이상");
  assert.equal(ST.resolveRangeRef(t, null).status, "needs_review");
  assert.equal(ST.makeRangeRef(t, 3, 3), null);
  assert.equal(ST.makeRangeRef("   \n ", 0, 4), null, "공백뿐인 구간");
  assert.ok(ref.startQuote.length <= ST.QUOTE && ref.endQuote.length <= ST.QUOTE);
});

// ───────────────────────── Property 21 (작업 4.5) ─────────────────────────

test("Property 21: 텍스트를 고치면 그 텍스트를 가리키는 범위도 함께 옮겨지고, 안쪽을 바꾼 범위는 확인 필요가 된다", () => {
  forAll("Property 21", (r) => {
    const t = hangulText(r, 30, 160);
    const refs = [];
    for (let i = 0; i < int(r, 1, 4); i++) {
      const s = int(r, 0, t.length - 2);
      refs.push(ST.makeRangeRef(t, s, int(r, s + 1, Math.min(t.length, s + 40))));
    }
    const from = int(r, 0, t.length);
    const removed = r() < 0.5 ? 0 : int(r, 0, Math.min(10, t.length - from));
    return { t, refs: refs.filter(Boolean), from, removed, ins: asciiText(r) };
  }, (x) => {
    const keep = clone(x.refs);
    const next = x.t.slice(0, x.from) + x.ins + x.t.slice(x.from + x.removed);
    const out = ST.shiftRanges(x.refs, { from: x.from, removed: x.removed, by: x.ins.length - x.removed });
    assert.equal(out.length, x.refs.length);
    x.refs.forEach((ref, i) => {
      // 범위 뒤쪽 끝이 편집 시작 이하이거나 범위 시작이 바뀐 구간 끝 이상이면 바깥 변경이다
      const inside = !(ref.e <= x.from) && !(ref.s >= x.from + x.removed);
      if (inside) assert.equal(out[i].status, "needs_review", "편집이 범위 안쪽을 바꿨다");
      else assert.equal(next.slice(out[i].ref.s, out[i].ref.e), x.t.slice(ref.s, ref.e), "범위가 가리키는 텍스트는 편집 전과 같다");
    });
    same(x.refs, keep, "입력은 바꾸지 않는다");
  });
  // 배점표 행 삽입(insertScoreLine)의 위치 이동값을 그대로 받는다
  const table = "제1문 (1)\t- 의의 (5점)\n- 요건 (5점)\n10점\n제2문 (1)\t- 쟁점 (10점)\n10점";
  const lines = table.split("\n");
  let at = 0;
  const refs = lines.map((l) => { const ref = ST.makeRangeRef(table, at, at + l.length); at += l.length + 1; return ref; });
  const res = RV.insertScoreLine(table, { questionNo: 1 }, "- 판례 (2점)");
  assert.ok(res.ok, res.message);
  ST.shiftRanges(refs, res.shift).forEach((x, i) => {
    assert.notEqual(x.status, "needs_review");
    assert.equal(res.text.slice(x.ref.s, x.ref.e), lines[i], "삽입 뒤에도 같은 행");
  });
});

// ───────────────────────── 재검증·편집 경로 (작업 4.12) ─────────────────────────

const CASE = "제1문 사례 회사는 근로자를 해고했다\n물음 1 해고의 정당성을 검토하시오. (20점)\n물음 2 구제 절차를 설명하시오. (10점)";
const confirmedOf = (text) => { const p = ST.proposeStructure(text); return { v: 1, status: "confirmed", passage: p.passage, parts: p.parts }; };
const stemTexts = (text, st) => st.parts.map((p) => text.slice(p.stem.s, p.stem.e));

test("구조 재검증: 바깥이 바뀌면 범위를 옮기고, 안쪽이 바뀌면 확인 필요로 잠그며, 되돌려도 자동으로 확인됨이 되지 않는다", () => {
  const st = confirmedOf(CASE);
  const keep = clone(st);
  const moved = "앞에 덧붙인 안내문\n" + CASE + "\n뒤에 덧붙인 안내문";
  const a = ST.revalidateStructure(st, moved);
  assert.equal(a.status, "confirmed");
  same(stemTexts(moved, a), stemTexts(CASE, st));
  assert.equal(moved.slice(a.passage.s, a.passage.e), CASE.slice(st.passage.s, st.passage.e));
  const inner = CASE.replace("구제 절차", "구제 수단");
  const b = ST.revalidateStructure(st, inner);
  same([b.status, b.lost], ["needs_review", ["p2"]]);
  assert.equal(ST.revalidateStructure(b, CASE).status, "needs_review", "사용자가 다시 확인해야 한다");
  same(st, keep, "입력 구조는 바뀌지 않는다");
  assert.equal(ST.isConfirmed(b), false);
});

test("편집 경로: 문제 관리 수정(markEdited)·재추출 병합·재등록 병합이 구조를 새 텍스트로 다시 검증한다", () => {
  const st = confirmedOf(CASE);
  const moved = "안내\n" + CASE;
  const inner = CASE.replace("해고의 정당성", "해고의 효력");
  // 문제 관리 수정(app.js saveExamEdit → CORE.markEdited)
  const q = { id: "q1", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: CASE, rubric: "", structure: st };
  const e1 = CORE.markEdited(q, "question", "sourceOriginalQuestion", moved);
  same([e1.structure.status, e1.sourceOriginalQuestion, stemTexts(moved, e1.structure)], ["confirmed", CASE, stemTexts(CASE, st)]);
  assert.equal(CORE.markEdited(q, "question", "sourceOriginalQuestion", inner).structure.status, "needs_review");
  assert.equal(q.structure, st, "원래 레코드는 그대로");
  assert.ok(!("structure" in CORE.markEdited({ question: "가" }, "question", "sourceOriginalQuestion", "나")), "구조가 없는 기존 문항에는 필드를 만들지 않는다");
  // 재추출 병합: 새 초안에는 구조가 없어도 이전 결정을 이어 쓰고 범위를 다시 찾는다
  const merged = CORE.mergeReextraction([{ questionNo: 1, question: CASE, structure: st, editedFields: [] }], [{ questionNo: 1, question: moved }]);
  same([merged[0].structure.status, stemTexts(moved, merged[0].structure)], ["confirmed", stemTexts(CASE, st)]);
  assert.equal(CORE.mergeReextraction([{ questionNo: 1, question: CASE, structure: st }], [{ questionNo: 1, question: inner }])[0].structure.status, "needs_review");
  assert.ok(!("structure" in CORE.mergeReextraction([{ questionNo: 1, question: CASE }], [{ questionNo: 1, question: CASE }])[0]));
  // 재등록 병합: 기존 문항 id·구조 유지, 최종 문제 텍스트로 재검증
  const res = CORE.mergeRegisteredQuestionsDetailed([q], [{ id: "new", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: moved }],
    [{ materialId: "m1", fileHash: "h1" }], [{ roundId: "r1", materialId: "m1", roundNo: 1 }], 1, "h1");
  const r0 = res.questions[0];
  same([res.questions.length, r0.id, r0.structure.status, stemTexts(moved, r0.structure)], [1, "q1", "confirmed", stemTexts(CASE, st)]);
});

// ───────────────────────── 공통 지문 적용 문항 ─────────────────────────

test("공통 지문 적용 문항: 지정한 문항에만 확인창 없이 붙이고, 지정에서 뺀 문항에는 붙이지 않으며, 지문이 바뀌면 기존 확인 경로로 돌아간다", () => {
  const COMMON = "공통 사실관계 회사는 상시 근로자 50명을 사용한다";
  const round = { roundId: "r1", materialId: "m1", commonText: COMMON, segments: [{ type: "question", questionNo: 1 }, { type: "question", questionNo: 2 }] };
  const q1 = { id: "a", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: "문제 1" };
  const q2 = { id: "b", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 2, question: "문제 2" };
  const qs = [q1, q2];
  const before = clone(round);
  assert.equal(ADP.composeQuestionText(q1, round, q1.question, { questions: qs }).status, "needs_confirm", "지정 전은 기존과 같다");
  const scoped = Object.assign({}, round, { commonTextScope: { questionNos: [1], mark: CORE.gapMark(COMMON) } });
  const a = ADP.composeQuestionText(q1, scoped, q1.question, { questions: qs });
  same([a.status, a.needsConfirm, a.attached, a.text], ["applied", false, true, COMMON + ADP.COMMON_SEPARATOR + "문제 1"]);
  const b = ADP.composeQuestionText(q2, scoped, q2.question, { questions: qs });
  same([b.status, b.needsConfirm, b.attached, b.text], ["not_applicable", false, false, "문제 2"]);
  const stale = Object.assign({}, scoped, { commonText: COMMON + " 추가" });
  assert.equal(ADP.composeQuestionText(q2, stale, q2.question, { questions: qs }).status, "needs_confirm", "지문이 바뀌면 이전 지정은 쓰지 않는다");
  assert.equal(ADP.composeQuestionText(q1, scoped, COMMON + "\n문제 1", { questions: qs }).status, "duplicate", "본문에 이미 있으면 다시 붙이지 않는다");
  same(round, before);
});

test("완전성: 공통 지문 적용 문항을 정하면 지정에서 뺀 문항의 앞 지문 참조만 경고한다", () => {
  const COMMON = "공통 사례 회사는 근로자를 고용했다";
  const Q1 = "제1문 위 사례에서 해고는 정당한가 (25점)", Q2 = "제2문 위 사례에서 임금 책임을 논하시오 (25점)";
  const doc = COMMON + "\n" + Q1 + "\n" + Q2;
  const s1 = COMMON.length + 1, s2 = s1 + Q1.length + 1;
  const input = (nos) => ({
    documentText: doc,
    segments: [
      { type: "other", questionNo: null, start: 0, end: COMMON.length, page: 1, anchorsVerified: true },
      { type: "question", questionNo: 1, start: s1, end: s1 + Q1.length, page: 1, anchorsVerified: true },
      { type: "question", questionNo: 2, start: s2, end: s2 + Q2.length, page: 1, anchorsVerified: true },
    ],
    questions: [Q1, Q2].map((t, i) => ({ questionNo: i + 1, question: t, originalQuestion: t, modelAnswer: "", originalModelAnswer: "" })),
    shared: {}, otherAssignments: {}, round: { startPage: 1, endPage: 1 }, commonQuestionNos: nos,
  });
  const refs = (nos) => CORE.validateCompleteness(input(nos)).issues.filter((x) => x.code === "passage_reference_unresolved").map((x) => x.questionNo);
  same(refs(undefined), [], "지정 전(기존과 같음)");
  same(refs([1]), [2]);
  same(refs([1, 2]), []);
});

// ───────────────────────── Property 27 (작업 4.7)·Property 1 (작업 4.8) ─────────────────────────

const REF = { s: 0, e: 1, startQuote: "가", endQuote: "가", hash: "00000000.1" };
function genDb(r, withStructure) {
  const db = { questions: [], studyRounds: [], studyMaterials: [], history: [] };
  let id = 0;
  const nRounds = int(r, 0, 3), nLegacy = int(r, 0, 3);
  for (let i = 0; i < nRounds; i++) {
    const mat = "m" + int(r, 1, 2), rid = "r" + i;
    if (r() < 0.8) db.studyRounds.push({ roundId: rid, materialId: mat, roundNo: i + 1, title: r() < 0.5 ? i + 1 + "회" : "" });
    const nq = int(r, 1, 3);
    for (let k = 1; k <= nq; k++) {
      const q = { id: "q" + id++, subject: "노동법", question: "제" + k + "문 " + sentence(r), rubric: "", sourceMaterialId: mat, sourceRoundId: rid, sourceQuestionNo: k, roundLabel: i + 1 + "회" };
      if (r() < 0.5) q.originalMaxScore = int(r, 10, 50);
      const kind = r();
      if (withStructure && kind < 0.3) q.structure = { v: 1, status: "confirmed", parts: Array.from({ length: int(r, 1, 4) }, (_, j) => ({ partId: "p" + (j + 1), label: "물음 " + (j + 1), stem: REF })) };
      else if (withStructure && kind < 0.45) q.structure = { v: 1, status: "needs_review", parts: [{ partId: "p1", label: "물음 1", stem: REF }] };
      else if (withStructure && kind < 0.55) q.structure = { v: 1, status: "confirmed", single: true, parts: [] };
      db.questions.push(q);
    }
  }
  for (let i = 0; i < nLegacy; i++) db.questions.push({ id: "legacy" + i, subject: "노동법", question: sentence(r), rubric: "모범" });
  for (let i = db.questions.length - 1; i > 0; i--) { const j = int(r, 0, i); [db.questions[i], db.questions[j]] = [db.questions[j], db.questions[i]]; }
  return db;
}

test("Property 27: 모의고사 트리는 실제 자료와 같은 계층이다", () => {
  forAll("Property 27", (r) => genDb(r, true), (db) => {
    const tree = ST.buildExamTree(db);
    assert.ok(tree.rounds.every((n) => n.kind === "round"), "최상위는 회차뿐");
    const ids = [];
    const walk = (n) => { ids.push(n.id); (n.children || []).forEach(walk); };
    tree.rounds.forEach(walk); tree.legacy.forEach(walk);
    assert.equal(new Set(ids).size, ids.length, "노드 식별자는 모두 다르다");
    const lib = db.questions.filter((q) => q.sourceMaterialId);
    const qNodes = tree.rounds.flatMap((n) => n.children);
    assert.equal(qNodes.length, lib.length);
    assert.equal(tree.legacy.length, db.questions.length - lib.length, "직접 등록 문제는 기존 방식(독립 문제)");
    const expectParts = lib.reduce((a, q) => a + (q.structure && q.structure.status === "confirmed" && !q.structure.single ? q.structure.parts.length : 0), 0);
    assert.equal(qNodes.reduce((a, n) => a + n.children.length, 0), expectParts, "물음 노드 수 = 확인된 구조의 물음 수");
    qNodes.forEach((n) => {
      const q = db.questions.find((x) => x.id === n.questionId);
      assert.equal(n.maxScore, typeof q.originalMaxScore === "number" ? q.originalMaxScore : null, "배점은 레코드 값, 없으면 비어 있다");
    });
    tree.rounds.forEach((n) => assert.equal(n.questionCount, lib.filter((q) => q.sourceMaterialId + "~" + q.sourceRoundId === n.materialId + "~" + n.roundId).length));
  });
});

test("Property 1: 기존 형식 데이터를 읽어도 바뀌지 않는다", () => {
  forAll("Property 1", (r) => genDb(r, false), (db) => {
    const before = clone(db);
    ST.buildExamTree(db);
    db.questions.forEach((q) => {
      ST.proposeStructure(q.question);
      ST.revalidateStructure(q.structure, q.question);
      const round = db.studyRounds.find((x) => x.roundId === q.sourceRoundId) || null;
      ADP.composeQuestionText(q, round, q.question, { questions: db.questions, confirmCommon: false });
      ADP.composeForQuestion(q, round, ADP.defaultSelection(q));
    });
    same(db, before, "입력 객체는 호출 전과 같다");
    assert.ok(db.questions.every((q) => !("structure" in q)), "구조를 자동으로 만들지 않는다(요구 9.5)");
  });
});

// ───────────────────────── Property 30 (작업 4.9) ─────────────────────────

test("Property 30: 구조는 텍스트를 복제하지 않는다", () => {
  forAll("Property 30", genQuestion, (g) => {
    const p = ST.proposeStructure(g.text);
    if (!p.parts.length) return true;
    const st = { v: 1, status: "confirmed", passage: p.passage, parts: p.parts };
    const q = { id: "q1", question: g.text };
    const grow = JSON.stringify(Object.assign({}, q, { structure: st })).length - JSON.stringify(q).length;
    const refs = p.parts.length + (p.passage ? 1 : 0);
    assert.ok(grow <= 100 + refs * 200, "범위 참조 메타데이터 상한 이내: " + grow);
    const json = norm(JSON.stringify(st));
    [p.passage].concat(p.parts.map((x) => x.stem)).filter(Boolean).forEach((ref) => {
      const body = norm(g.text.slice(ref.s, ref.e));
      if (body.length > 2 * ST.QUOTE) assert.ok(!json.includes(body), "공통 지문·물음 텍스트의 사본이 없다");
    });
  });
});

// ───────────────────────── 학습자료실 연결(vm) ─────────────────────────

/** 검토 화면을 실제로 여는 환경(phase2-1-extract.test.mjs와 같은 방식 + 구조 모듈). pages = 이 기기의 추출 텍스트 */
function screen(db, pages, sessions = new Map()) {
  const box = { innerHTML: "", classList: { add() {}, remove() {} }, scrollIntoView() {} };
  const w = load(["pdf-extract.js", "rubric-verify.js", "study-core.js", "study-structure.js", "study-adapter.js", "exam-session.js", "account-guard.js", "study-library.js"],
    { getElementById: (id) => (id === "lib-wizard" ? box : null), querySelector: () => null });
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
const draft = (no, text) => ({ questionNo: no, question: text, originalQuestion: text, modelAnswer: "", originalModelAnswer: "", instructorFeedback: "", gradingRubric: "", questionPages: [1], modelAnswerPages: [], warnings: [] });

const COMMON = "공통 사실관계 회사는 상시 근로자 50명을 사용한다";
const Q2 = "제2문 위 사례에서 임금 체불 책임을 논하시오. (20점)";
const PAGE = COMMON + "\n" + CASE + "\n" + Q2;
/** AI 분리 대신 합성 구간(공통 지문 + 문항 2개)과 초안을 넣는다 */
function inject(review) {
  const s1 = COMMON.length + 1, s2 = s1 + CASE.length + 1;
  review.segments = [
    { type: "other", questionNo: null, start: 0, end: COMMON.length, page: 1, chars: COMMON.length, anchorsVerified: true },
    { type: "question", questionNo: 1, start: s1, end: s1 + CASE.length, page: 1, chars: CASE.length, anchorsVerified: true },
    { type: "question", questionNo: 2, start: s2, end: s2 + Q2.length, page: 1, chars: Q2.length, anchorsVerified: true },
  ];
  review.drafts.questions = [draft(1, CASE), draft(2, Q2)];
}

test("학습자료실: 물음 구조 확인과 공통 지문 적용 문항이 등록·새로고침·재진입 뒤에도 유지되고, 문제 본문·원문은 바뀌지 않는다", async () => {
  const pages = [{ page: 1, text: PAGE }];
  const db = roundDb();
  const s = screen(db, pages);
  await s.lib.openRound("m1", "r1");
  inject(s.lib._state.review);
  await s.lib.structConfirm(1);
  const d1 = s.lib._state.review.drafts.questions[0];
  same([d1.structure.status, d1.structure.parts.map((p) => p.label)], ["confirmed", ["물음 1", "물음 2"]]);
  await s.lib.setCommonScope(2, true);
  same(db.studyRounds[0].commonTextScope, { questionNos: [2], mark: CORE.gapMark(COMMON) }, "지정은 바로 회차에 저장된다");
  assert.ok(s.box.innerHTML.includes("공통 지문 적용 문항") && s.box.innerHTML.includes("지정함"));
  await s.lib.goStep4();
  await s.lib.registerRound();

  const q1 = db.questions.find((q) => q.sourceQuestionNo === 1), q2 = db.questions.find((q) => q.sourceQuestionNo === 2);
  same([q1.question, q1.structure.status, stemTexts(q1.question, q1.structure)], [CASE, "confirmed", stemTexts(CASE, d1.structure)], "본문은 그대로, 구조는 범위만");
  assert.equal(q2.structure, undefined, "지정하지 않은 문항은 구조 필드가 없다");
  const round = db.studyRounds[0];
  same([round.commonText, round.commonTextScope.questionNos], [COMMON, [2]]);
  const SADP = s.w.CPLAStudyAdapter;
  same([SADP.composeQuestionText(q1, round, q1.question, { questions: db.questions }).status, SADP.composeQuestionText(q2, round, q2.question, { questions: db.questions }).status], ["not_applicable", "applied"]);
  const tree = s.w.CPLAStudyStructure.buildExamTree(db);
  same(tree.rounds.map((n) => n.children.map((c) => c.children.length)), [[2, 0]], "회차 > 문항 > 확인된 물음");

  // 새로고침(JSON 왕복) 뒤 재진입: 결정이 그대로이고 등록 문항 기준으로 보여 준다
  const again = screen(clone(db), pages);
  await again.lib.openRound("m1", "r1");
  same(again.lib._state.review.commonScope.questionNos, [2]);
  assert.ok(again.box.innerHTML.includes("확인됨 · 물음 2개"), "구조 확인 패널");
  assert.ok(again.box.innerHTML.includes("등록된 문항의 본문 기준"));
});

test("학습자료실: 검토 화면에서 문제를 고치면 바깥 변경은 범위를 옮기고 안쪽 변경은 확인 필요로 잠근다(작업 4.12)", async () => {
  const s = screen(roundDb(), [{ page: 1, text: PAGE }]);
  await s.lib.openRound("m1", "r1");
  inject(s.lib._state.review);
  await s.lib.structConfirm(1);
  const d = () => s.lib._state.review.drafts.questions[0];
  const want = stemTexts(CASE, d().structure);
  s.lib.onTextEdit("question", 1, { value: "안내문\n" + CASE });
  same([d().structure.status, stemTexts(d().question, d().structure)], ["confirmed", want]);
  s.lib.onTextEdit("question", 1, { value: "안내문\n" + CASE.replace("구제 절차", "구제 수단") });
  same([d().structure.status, d().structure.lost], ["needs_review", ["p2"]]);
  await s.lib.structClear(1);
  assert.equal(d().structure, undefined);
});

test("학습자료실: 기존 등록 회차는 열기만 해서는 바뀌지 않고, 구조 지정·취소는 문항 레코드에 바로 저장되며 본문·다른 필드를 바꾸지 않는다", async () => {
  const db = roundDb();
  db.studyRounds.push({ roundId: "r1", materialId: "m1", roundNo: 1, status: "approved", segments: [], instructorFeedback: { text: "" }, gradingRubric: { text: "" } });
  db.questions.push({ id: "q1", subject: "노동법", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: CASE, rubric: "모범답안", roundLabel: "1회" });
  const s = screen(db, [{ page: 1, text: CASE }]);
  const before = clone(db);
  await s.lib.openRound("m1", "r1");
  same(db, before, "열기만 하면 데이터가 그대로다(요구 9.5)");
  await s.lib.structSingle(1);
  same(db.questions[0].structure, { v: 1, status: "confirmed", single: true, parts: [] });
  same(Object.assign({}, db.questions[0], { structure: undefined }), Object.assign({}, before.questions[0], { structure: undefined }), "본문·다른 필드는 그대로");
  await s.lib.structConfirm(1);
  assert.equal(db.questions[0].structure.parts.length, 2);
  await s.lib.structClear(1);
  same(db.questions, before.questions, "취소하면 원래 레코드와 같다");
});

test("회차 판: 문항 구조와 공통 지문 적용 문항이 바뀌면 분리 회차의 새 판이 되고, 늘어나는 크기는 작다", async () => {
  const w = load(["pdf-extract.js", "rubric-verify.js", "study-core.js", "study-structure.js", "storage-split.js", "account-guard.js", "study-adapter.js", "library-store.js"]);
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
  const round = { roundId: "r1", materialId: "mX", roundNo: 1, status: "approved", commonText: COMMON, gradingRubric: { text: "", approved: true }, instructorFeedback: { text: "", approved: true } };
  db.studyRounds.push(round);
  db.questions.push({ id: "q1", sourceMaterialId: "mX", sourceRoundId: "r1", sourceQuestionNo: 1, question: CASE, rubric: "모범" });
  ls.capture(db); await settle();
  const k = "libround:mX~r1";
  const rev1 = rows.get(k).rev;
  const bytes1 = ls.estimateRoundBytes(round, db.questions, db.studyMaterials[0]);
  const p = w.CPLAStudyStructure.proposeStructure(CASE);
  db.questions[0].structure = { v: 1, status: "confirmed", passage: p.passage, parts: p.parts };
  ls.capture(db); await settle();
  assert.equal(rows.get(k).rev, rev1 + 1, "구조를 지정하면 새 판");
  assert.ok(JSON.stringify(rows.get(k)).includes('"structure"'));
  round.commonTextScope = { questionNos: [1], mark: w.CPLAStudyCore.gapMark(COMMON) };
  ls.capture(db); await settle();
  assert.equal(rows.get(k).rev, rev1 + 2, "적용 문항을 정하면 새 판");
  ls.capture(db); await settle();
  assert.equal(rows.get(k).rev, rev1 + 2, "바뀐 것이 없으면 판을 올리지 않는다");
  const bytes2 = ls.estimateRoundBytes(round, db.questions, db.studyMaterials[0]);
  assert.ok(bytes2 - bytes1 < 1024, "추가 필드는 1KiB 미만: " + (bytes2 - bytes1));
});

test("배포 파일: 구조 모듈은 study-core 뒤·study-adapter 앞에 로드되고 package.json test에 등록되어 있다(작업 4.10)", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const pos = (s) => { const i = html.indexOf(s); assert.ok(i >= 0, s); return i; };
  assert.ok(pos("js/study-core.js?v=") < pos("js/study-structure.js?v=") && pos("js/study-structure.js?v=") < pos("js/study-adapter.js?v="));
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.scripts.test.includes("scripts/phase2-1-structure.test.mjs"));
  assert.doesNotMatch(SRC("study-structure.js"), /document\.|localStorage|indexedDB|fetch\(/, "순수 모듈");
});
