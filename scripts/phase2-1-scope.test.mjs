/**
 * Phase 2.1 5단계 — 범위별 채점 자료 구성(작업 5.1~5.11).
 * Property 8·4·5·7·2(필수), Property 29·28(선택, 작업 5.8·5.9)과 회귀 테스트.
 *
 * 실제로 실행하는 것: study-adapter.js(checkRequestLimits·composeForScope·composeForQuestion·composeQuestionText·missingMaterials),
 *   study-structure.js(resolveScope·resolveRoundPassage), study-core.js(detectOriginalScore·markEdited),
 *   study-library.js(배점 합계 비교·빈 배점표 안내·등록 화면 자료 선택·구조 패널 갱신·교차 문항 지문·물음별 모범답안·적용 범위 지정·수정 반영, vm),
 *   기준 커밋(f7ed2d2)의 study-adapter.js(git show, 구조가 없는 문항의 결과 비교).
 * 가짜인 것: 화면(DOM 일부), 앱 DB 저장(saveAppDB), IndexedDB(Map), confirm. 합성 데이터만 쓴다.
 * 실제 PDF·실제 AI 호출·브라우저 화면·app.js 실행은 검증하지 않는다(app.js는 연결 지점을 소스 구조로만 본다).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { forAll, int, jsonValue, pick } from "./helpers/prop.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BASE = "f7ed2d2"; // 4단계 커밋. 5단계 변경 전 어댑터
const SRC = (f) => readFileSync(new URL("../js/" + f, import.meta.url), "utf8");
const MODULES = ["pdf-extract.js", "rubric-verify.js", "study-core.js", "study-structure.js"];

function load(files, opts) {
  const o = opts || {};
  const sandbox = { window: {}, console, setTimeout, clearTimeout, document: o.doc || { getElementById: () => null, querySelector: () => null }, ...(o.globals || {}) };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of files) vm.runInContext(typeof f === "string" ? SRC(f) : f.src, sandbox, { filename: typeof f === "string" ? f : f.name });
  return sandbox.window;
}
const W = load([...MODULES, "study-adapter.js", "exam-session.js"]);
const ST = W.CPLAStudyStructure, CORE = W.CPLAStudyCore, ADP = W.CPLAStudyAdapter;
const OLD = load([...MODULES, { name: "study-adapter.base.js", src: execFileSync("git", ["show", BASE + ":js/study-adapter.js"], { cwd: ROOT, encoding: "utf8" }) }]).CPLAStudyAdapter;
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg || "값이 같아야 한다");
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0)); };
const TOK = /⟦[^⟧]+⟧/g;
const toks = (s) => [...new Set(String(s || "").match(TOK) || [])].sort();
const refOf = (text, line) => { const s = text.indexOf(line); assert.ok(s >= 0, "줄을 찾아야 한다: " + line); return ST.makeRangeRef(text, s, s + line.length); };
const shuffle = (r, list) => { const a = list.slice(); for (let i = a.length - 1; i > 0; i--) { const k = int(r, 0, i); [a[i], a[k]] = [a[k], a[i]]; } return a; };
const SEL_ALL = { modelAnswer: true, instructorFeedback: true, gradingRubric: true };

// ───────────────────────── Property 8 (작업 5.2) ─────────────────────────

const G = CORE.LIMITS.server.grade;
const FIELD_LIMIT = { question: G.questionChars, rubric: G.rubricChars, answer: G.answerChars };

// Feature: study-library-phase2-1, Property 8: 입력 길이 판정은 정확하고 입력을 바꾸지 않는다
test("Property 8: 입력 길이 판정은 정확하고 입력을 바꾸지 않는다", () => {
  const runs = forAll("Property 8", (r) => {
    const input = {};
    const lens = {};
    for (const name of Object.keys(FIELD_LIMIT)) {
      if (r() < 0.2) continue;
      const lim = FIELD_LIMIT[name];
      const len = pick(r, [0, 1, lim - 1, lim, lim + 1, int(r, 0, lim + 300)]);
      const pad = pick(r, ["", " ", "\n  ", "\t"]);
      input[name] = pad + pick(r, ["가", "a", "é"]).repeat(len) + pad;
      lens[name] = len;
    }
    if (r() < 0.5) input.body = jsonValue(r);
    return { input, lens };
  }, ({ input, lens }) => {
    const snap = JSON.stringify(input);
    const res = ADP.checkRequestLimits(Object.freeze(input)); // 입력을 고치려 하면 strict 모드에서 예외가 난다
    assert.equal(JSON.stringify(input), snap, "입력은 그대로");
    same(res.fields.map((f) => f.name), Object.keys(lens), "준 필드만 검사한다");
    let anyOver = false;
    for (const f of res.fields) {
      const lim = FIELD_LIMIT[f.name];
      assert.equal(f.length, lens[f.name], "앞뒤 공백을 뺀 String.length(채점 파이프라인이 보내는 값)");
      assert.equal(f.limit, lim, "서버 한도");
      assert.equal(f.over, lens[f.name] > lim, "한도 이하는 통과, 넘으면 초과");
      assert.equal(f.overBy, Math.max(0, lens[f.name] - lim));
      if (f.over) { anyOver = true; assert.ok(res.message.includes(f.label + " " + f.length.toLocaleString() + "자"), "초과 항목과 길이를 안내"); }
    }
    if (input.body !== undefined) assert.equal(res.bodyBytes, Buffer.byteLength(JSON.stringify(input.body || {}), "utf8"), "본문은 서버(grade-answer.js)와 같은 JSON.stringify(body || {})의 UTF-8 바이트");
    else assert.equal(res.bodyBytes, null);
    assert.equal(res.ok, !anyOver && !res.bodyOver);
    if (res.ok) assert.equal(res.message, "");
    else assert.match(res.message, /요청을 보내지 않았습니다\. 자동으로 자르지 않았습니다/);
  });
  assert.ok(runs >= (process.env.PROP_RUNS ? 1 : 100));
});

test("요청 길이 검사: 한도는 서버 상수와 같고(문제 8,000·기준 28,000·답안 16,000자·본문 2,000,000B), 본문 초과도 막는다", () => {
  same([G.questionChars, G.rubricChars, G.answerChars, G.bodyBytes], [8000, 28000, 16000, 2000000]);
  const P = CORE.LIMITS.server.precheck;
  same([P.questionChars, P.rubricChars, P.answerChars], [8000, 28000, 16000], "사전 검증 한도도 같다(둘 중 작은 값을 쓴다)");
  assert.equal(ADP.checkRequestLimits({ question: "가".repeat(8000) }).ok, true);
  const over = ADP.checkRequestLimits({ question: "가".repeat(8001), answer: "a".repeat(16001), rubric: "b" });
  same(over.fields.map((f) => [f.name, f.over, f.overBy]), [["question", true, 1], ["rubric", false, 0], ["answer", true, 1]]);
  assert.match(over.message, /답안을 줄여 주세요\. 작성한 답안은 그대로 보존됩니다/);
  const big = ADP.checkRequestLimits({ body: { fullAnswer: "가".repeat(700000) } });
  assert.equal(big.bodyOver, true);
  assert.equal(big.ok, false);
  assert.match(big.message, /요청 전체/);
  assert.equal(ADP.checkRequestLimits({}).ok, true, "검사할 것이 없으면 통과");
});

// ───────────────────────── 범위별 회차 생성기 ─────────────────────────

/**
 * 문항 2~4개, 문항마다 물음 1~3개. 모든 조각에 고유 표지(⟦…⟧)를 넣어 어느 범위의 텍스트인지 셀 수 있게 한다.
 * 문제: 사례(C) + 추가 사실관계(X, 일부 물음) + 물음 본문(T). 모범답안: 물음별 줄(M). 회차 채점평(FB)·배점표(RB): 일반·미적용·문항 전체·물음별 줄과 적용 범위 지정.
 * 일부 문항은 문항 전용 채점평(FBO)이 있고, 일부는 제1문의 사례를 교차 참조한다.
 */
function genRound(r) {
  const n = int(r, 2, 4);
  const qs = [];
  const fb = [["⟦FBG⟧ 일반 채점 주의사항", { general: true }], ["⟦FBN⟧ 채점에 쓰지 않는 메모", { none: true }]];
  const rb = [["⟦RBG⟧ 공통 감점 (1점)", { general: true }]];
  for (let i = 1; i <= n; i++) {
    const k = int(r, 1, 3);
    const caseLine = `사례 ⟦C${i}⟧ 갑 회사는 근로자 을을 해고하였다.`;
    const facts = {};
    for (let j = 1; j <= k; j++) if (r() < 0.4) facts[j] = `<추가 사실관계 ${j}> ⟦X${i}_${j}⟧ 을은 노동조합 간부였다.`;
    const partLines = Array.from({ length: k }, (_, x) => `물음 ${x + 1}) ⟦T${i}_${x + 1}⟧ 해고의 정당성을 논하시오. (${int(r, 5, 30)}점)`);
    const maLines = Array.from({ length: k }, (_, x) => `⟦M${i}_${x + 1}⟧ 모범답안 서술 ${x + 1}`);
    const maRange = {};
    for (let j = 1; j <= k; j++) maRange[j] = r() < 0.7;
    fb.push([`⟦FBA${i}⟧ 제${i}문 전체 기준`, { questionNo: i }]);
    rb.push([`⟦RBA${i}⟧ 제${i}문 전체 (5점)`, { questionNo: i }]);
    for (let j = 1; j <= k; j++) {
      fb.push([`⟦FBP${i}_${j}⟧ 제${i}문 물음 ${j} 기준`, { questionNo: i, partId: "p" + j }]);
      rb.push([`⟦RBP${i}_${j}⟧ 제${i}문 물음 ${j} (3점)`, { questionNo: i, partId: "p" + j }]);
    }
    qs.push({ i, k, caseLine, facts, partLines, maLines, maRange, ownFb: r() < 0.3, link: i > 1 && r() < 0.4, dep: k > 1 && r() < 0.4, score: r() < 0.5 ? 40 : null, confirmed: r() < 0.5 });
  }
  return { n, qs, fb: shuffle(r, fb), rb: shuffle(r, rb), entryOrder: r() };
}

function buildDb(g) {
  const questions = g.qs.map((x) => {
    const text = [x.caseLine, ...Object.values(x.facts), ...x.partLines].join("\n");
    const ma = x.maLines.join("\n");
    const parts = x.partLines.map((line, idx) => {
      const j = idx + 1;
      const p = { partId: "p" + j, label: "물음 " + j + ")", stem: refOf(text, line), dependsOn: x.dep && j > 1 ? "p" + (j - 1) : null, independent: null, maxScore: 10 };
      if (x.facts[j]) p.extraFacts = refOf(text, x.facts[j]);
      if (x.maRange[j]) p.modelAnswer = refOf(ma, x.maLines[idx]);
      return p;
    });
    return {
      id: "q" + x.i, subject: "노동법", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: x.i,
      question: text, rubric: ma, instructorFeedback: x.ownFb ? `⟦FBO${x.i}⟧ 이 문항 전용 채점평` : "",
      originalMaxScore: x.score, originalMaxScoreConfirmed: x.confirmed,
      structure: { v: 1, status: "confirmed", passage: refOf(text, x.caseLine), parts },
    };
  });
  g.qs.forEach((x, idx) => { if (x.link) questions[idx].structure.roundPassageRef = { questionNo: 1, ref: refOf(questions[0].question, g.qs[0].caseLine) }; });
  const fbText = g.fb.map((x) => x[0]).join("\n");
  const rbText = g.rb.map((x) => x[0]).join("\n");
  const scopeMap = [
    ...g.fb.map(([line, scope]) => ({ kind: "instructorFeedback", scope, ref: refOf(fbText, line) })),
    ...g.rb.map(([line, scope]) => ({ kind: "gradingRubric", scope, ref: refOf(rbText, line) })),
  ];
  if (g.entryOrder < 0.5) scopeMap.reverse();
  const round = { roundId: "r1", materialId: "m1", status: "approved", instructorFeedback: { text: fbText, approved: true }, gradingRubric: { text: rbText, approved: true }, scopeMap };
  return { questions, studyRounds: [round], studyMaterials: [{ materialId: "m1", rounds: [{ roundId: "r1" }] }] };
}

const range = (k, f) => Array.from({ length: k }, (_, x) => f(x + 1));
/** 응시 범위마다 문제·채점 자료에 있어야 하는 표지(정확히 이것만) */
function expected(g, i, j, sel) {
  const x = g.qs[i - 1];
  const q = [`⟦C${i}⟧`];
  if (x.link) q.push("⟦C1⟧");
  const rt = [];
  if (j == null) {
    range(x.k, (p) => { q.push(`⟦T${i}_${p}⟧`); if (x.facts[p]) q.push(`⟦X${i}_${p}⟧`); });
    if (sel.modelAnswer) range(x.k, (p) => rt.push(`⟦M${i}_${p}⟧`));
    if (sel.instructorFeedback) { if (x.ownFb) rt.push(`⟦FBO${i}⟧`); else { rt.push("⟦FBG⟧", `⟦FBA${i}⟧`); range(x.k, (p) => rt.push(`⟦FBP${i}_${p}⟧`)); } }
    if (sel.gradingRubric) { rt.push("⟦RBG⟧", `⟦RBA${i}⟧`); range(x.k, (p) => rt.push(`⟦RBP${i}_${p}⟧`)); }
  } else {
    q.push(`⟦T${i}_${j}⟧`);
    if (x.facts[j]) q.push(`⟦X${i}_${j}⟧`);
    if (sel.modelAnswer && x.maRange[j]) rt.push(`⟦M${i}_${j}⟧`);
    if (sel.instructorFeedback && !x.ownFb) rt.push("⟦FBG⟧", `⟦FBP${i}_${j}⟧`);
    if (sel.gradingRubric) rt.push("⟦RBG⟧", `⟦RBP${i}_${j}⟧`);
  }
  return { q: [...new Set(q)].sort(), r: [...new Set(rt)].sort() };
}

function genScopeCase(r) {
  const g = genRound(r);
  const i = int(r, 1, g.n);
  const j = r() < 0.5 ? null : int(r, 1, g.qs[i - 1].k);
  const sel = r() < 0.3 ? SEL_ALL : { modelAnswer: r() < 0.6, instructorFeedback: r() < 0.6, gradingRubric: r() < 0.6 };
  return { g, i, j, sel };
}
const scopeOf = (i, j) => (j == null ? { questionId: "q" + i } : { questionId: "q" + i, partId: "p" + j });

// ───────────────────────── Property 4 (작업 5.4) ─────────────────────────

// Feature: study-library-phase2-1, Property 4: 선택 범위 밖의 텍스트는 채점 요청에 들어가지 않는다
test("Property 4: 선택 범위 밖의 텍스트는 채점 요청에 들어가지 않는다(문항 전체와 물음 범위를 구분)", () => {
  forAll("Property 4", genScopeCase, ({ g, i, j, sel }) => {
    const db = buildDb(g);
    const res = ADP.composeForScope(db, scopeOf(i, j), sel);
    const want = expected(g, i, j, sel);
    if (!want.r.length) {
      assert.equal(res.blocked, true, "쓸 수 있는 자료가 없으면 다른 범위 자료로 채우지 않고 막는다");
      assert.equal(res.items.length, 0);
      return;
    }
    assert.equal(res.blocked, false, res.messages.join(" "));
    const it = res.items[0];
    same(toks(it.questionText), want.q, "문제: 이 범위의 지문·질문만");
    same(toks(it.rubricText), want.r, "채점 자료: 선택했고 이 범위에 지정된 자료만(다른 문항·물음·미적용 메모 없음)");
  });
});

// ───────────────────────── Property 5 (작업 5.5) ─────────────────────────

// Feature: study-library-phase2-1, Property 5: 물음 응시는 필요한 지문을 빠짐없이 포함한다
test("Property 5: 물음 응시는 필요한 지문(사례·추가 사실관계·참조 지문)을 원문 그대로 빠짐없이 포함한다", () => {
  forAll("Property 5", (r) => Object.assign(genScopeCase(r), { sel: SEL_ALL }), ({ g, i }) => {
    const db = buildDb(g);
    const x = g.qs[i - 1];
    for (let j = 1; j <= x.k; j++) {
      const res = ADP.composeForScope(db, scopeOf(i, j), SEL_ALL);
      if (!expected(g, i, j, SEL_ALL).r.length) continue;
      const qt = res.items[0].questionText;
      assert.ok(qt.includes(x.caseLine), "사례(앞 지문) 원문 그대로");
      assert.ok(qt.includes(x.partLines[j - 1]), "물음 본문 원문 그대로");
      if (x.facts[j]) assert.ok(qt.includes(x.facts[j]), "그 물음의 추가 사실관계");
      if (x.link) assert.ok(qt.startsWith(g.qs[0].caseLine + ADP.COMMON_SEPARATOR), "참조한 다른 문항의 지문이 앞에 붙는다");
      assert.ok(qt.indexOf(x.caseLine) < qt.indexOf(x.partLines[j - 1]), "원문 순서");
      assert.equal(res.warnings.some((w) => w.code === "depends_on"), x.dep && j > 1, "선행 물음 의존은 안내한다(요구 15.4)");
    }
    const whole = ADP.composeForScope(db, scopeOf(i, null), SEL_ALL).items[0].questionText;
    assert.ok(whole.endsWith(db.questions[i - 1].question), "문항 전체 응시는 문제 본문 전체(요구 15.1)");
  }, { runs: 120 });
});

// ───────────────────────── Property 7 (작업 5.6) ─────────────────────────

/** 범위 하나를 깨뜨린다. 표지 글자를 바꿔 구간 해시가 달라지게 한다(위치는 그대로) */
function breakToken(s, token) { assert.ok(s.includes(token)); return s.replace(token, token.slice(0, -1) + "#⟧"); }

// Feature: study-library-phase2-1, Property 7: 검증에 실패한 범위가 있으면 채점하지 않는다
test("Property 7: 검증에 실패한 범위가 있으면 채점하지 않고, 문항 전체 자료로 대신하지 않는다", () => {
  forAll("Property 7", (r) => {
    const c = genScopeCase(r);
    const kind = pick(r, ["stem", "source", "feedback", "modelAnswer", "deleteSource", "none"]);
    return Object.assign(c, { sel: SEL_ALL, kind, at: int(r, 1, c.g.qs[0].k) });
  }, ({ g, i, j, kind, at }) => {
    const db = buildDb(g);
    const x = g.qs[i - 1];
    let block = false;
    if (kind === "stem") {
      // 제i문의 물음 하나를 고친다: 물음 범위를 쓰는 응시만 막힌다(구조 전체가 확인 필요가 된다)
      const p = Math.min(at, x.k);
      db.questions[i - 1].question = breakToken(db.questions[i - 1].question, `⟦T${i}_${p}⟧`);
      block = j != null;
    } else if (kind === "source") {
      db.questions[0].question = breakToken(db.questions[0].question, "⟦C1⟧");
      block = x.link || (i === 1 && j != null); // 참조한 문항은 둘 다, 제1문 자신은 물음 범위(앞 지문)만
    } else if (kind === "feedback") {
      const fb = db.studyRounds[0].instructorFeedback;
      fb.text = breakToken(fb.text, "⟦FBN⟧"); // 다른 문항·미적용 줄이 깨져도 어느 범위인지 알 수 없으므로 채점평을 쓰는 응시는 막는다
      block = !x.ownFb;
    } else if (kind === "modelAnswer") {
      const p = Math.min(at, x.k);
      db.questions[i - 1].rubric = breakToken(db.questions[i - 1].rubric, `⟦M${i}_${p}⟧`);
      block = j === p && x.maRange[p];
    } else if (kind === "deleteSource") {
      if (i === 1) return; // 자기 자신은 지울 수 없다
      db.questions = db.questions.filter((q) => q.id !== "q1");
      block = x.link;
    }
    const before = JSON.stringify(db);
    const res = ADP.composeForScope(db, scopeOf(i, j), SEL_ALL);
    assert.equal(JSON.stringify(db), before, "검증은 데이터를 고치지 않는다");
    if (!block && !expected(g, i, j, SEL_ALL).r.length) return; // 자료가 없어 막히는 경우는 Property 4가 본다
    assert.equal(res.blocked, block, kind + " · " + res.messages.join(" "));
    if (block) {
      assert.equal(res.items.length, 0, "막은 범위의 문자열을 돌려주지 않는다");
      assert.ok(res.messages.length && res.messages[0].length > 10, "사유를 안내한다");
    }
  });
});

test("범위 검증: 교차 참조는 같은 회차의 원래 문항이 정확히 하나일 때만 연결하고, 사본을 만들지 않으며, 본문에 이미 있으면 다시 붙이지 않는다", () => {
  const q1 = { id: "a", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: "사례 ⟦C1⟧ 회사는 해고하였다.\n물음 1) 논하시오." };
  const ref = refOf(q1.question, "사례 ⟦C1⟧ 회사는 해고하였다.");
  const q2 = { id: "b", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 2, question: "제2문 위 사례에서 임금 문제를 논하시오.", structure: { v: 1, status: "confirmed", single: true, parts: [], roundPassageRef: { questionNo: 1, ref } } };
  const ok = ADP.composeQuestionText(q2, null, q2.question, { questions: [q1, q2] });
  same([ok.blocked, ok.passage, ok.text], [false, "applied", "사례 ⟦C1⟧ 회사는 해고하였다." + ADP.COMMON_SEPARATOR + q2.question]);
  assert.ok(!JSON.stringify(q2).includes("회사는 해고하였다"), "구조에는 범위만 있고 지문 사본이 없다");
  const otherRound = Object.assign({}, q1, { id: "c", sourceRoundId: "r9" });
  same(ADP.composeQuestionText(q2, null, q2.question, { questions: [otherRound, q2] }).blocked, true, "다른 회차 문항과는 연결하지 않는다");
  same(ADP.composeQuestionText(q2, null, q2.question, { questions: [q1, Object.assign({}, q1, { id: "d" }), q2] }).blocked, true, "원래 문항이 둘이면 고르지 않는다");
  const moved = Object.assign({}, q1, { question: "안내문\n" + q1.question });
  same(ADP.composeQuestionText(q2, null, q2.question, { questions: [moved, q2] }).passage, "applied", "바깥이 바뀌면 다시 찾아 쓴다");
  const dup = ADP.composeQuestionText(q2, null, "사례 ⟦C1⟧ 회사는 해고하였다.\n" + q2.question, { questions: [q1, q2] });
  same([dup.blocked, dup.passage, dup.attached], [false, "duplicate", false]);
  const lost = ADP.composeQuestionText(q2, null, q2.question, { questions: [Object.assign({}, q1, { question: "사례 ⟦C9⟧ 회사는 해고하였다." }), q2] });
  same([lost.blocked, lost.status], [true, "blocked"]);
  assert.match(lost.message, /임의로 연결하지 않습니다/);
  const long = ADP.composeQuestionText(Object.assign({}, q2, { question: "가".repeat(7990) }), null, "가".repeat(7990), { questions: [q1, q2] });
  assert.equal(long.exceeded, true, "참조 지문을 붙여 8,000자를 넘으면 자르지 않고 막는다");
});

test("배점: 확인한 원본 배점만 confirmedMaxScore가 되고, 물음 배점(표기 판독)은 항상 확인되지 않은 배점이다", () => {
  const g = genRound(() => 0.3);
  const db = buildDb(g);
  db.questions[0].originalMaxScore = 40; db.questions[0].originalMaxScoreConfirmed = true;
  db.questions[1].originalMaxScore = 30; db.questions[1].originalMaxScoreConfirmed = false;
  const a = ADP.composeForScope(db, { questionId: "q1" }, SEL_ALL).items[0];
  const b = ADP.composeForScope(db, { questionId: "q2" }, SEL_ALL).items[0];
  const p = ADP.composeForScope(db, { questionId: "q1", partId: "p1" }, SEL_ALL).items[0];
  same([a.originalMaxScore, a.maxScoreConfirmed, a.confirmedMaxScore], [40, true, 40]);
  same([b.originalMaxScore, b.maxScoreConfirmed, b.confirmedMaxScore], [30, false, null], "확인 전 판독값은 시간·종합 점수에 쓰지 않는다");
  same([p.originalMaxScore, p.maxScoreConfirmed, p.confirmedMaxScore], [10, false, null]);
});

test("자료 선택: 원래 없는 자료는 고를 수 없고(미등록) 켜 두어도 다른 자료의 적용에 영향이 없으며, 끈 자료는 채점 자료에 없다", () => {
  const q = { id: "x", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, rubric: "" };
  const round = { roundId: "r1", materialId: "m1", gradingRubric: { text: "⟦RB⟧ 배점 (5점)", approved: true } };
  const atts = Object.fromEntries(ADP.describeAttachments(q, round, SEL_ALL).map((a) => [a.key, clone(a)]));
  same([atts.modelAnswer.available, atts.modelAnswer.applied, atts.instructorFeedback.available, atts.gradingRubric.applied], [false, false, false, true]);
  const c = ADP.composeForQuestion(q, round, SEL_ALL);
  same([c.blocked, toks(c.text), clone(c.applied)], [false, ["⟦RB⟧"], ["gradingRubric"]], "없는 자료를 켜 두어도 배점표는 그대로 적용");
  const off = ADP.composeForQuestion(Object.assign({}, q, { rubric: "⟦MA⟧ 모범" }), round, { modelAnswer: true, instructorFeedback: true, gradingRubric: false });
  same(toks(off.text), ["⟦MA⟧"], "끈 배점표는 요청에 없다");
});

test("누락 자료: 등록 때 있던 강사 자료를 지금 찾을 수 없을 때만 알리고, 원래 없던 자료는 알리지 않는다(요구 28.3)", () => {
  const q = { id: "x", sourceMaterialId: "m1", sourceRoundId: "r1", hasInstructorFeedback: true, hasGradingRubric: true };
  same(clone(ADP.missingMaterials(q, null)).map((m) => m.key), ["instructorFeedback", "gradingRubric"]);
  same(clone(ADP.missingMaterials(q, { instructorFeedback: { text: "있음" }, gradingRubric: { text: "있음" } })), []);
  same(clone(ADP.missingMaterials(Object.assign({}, q, { hasInstructorFeedback: false, hasGradingRubric: false }), null)), [], "원래 없던 자료는 정상");
  same(clone(ADP.missingMaterials({ id: "legacy", hasGradingRubric: true }, null)), [], "직접 등록 문제는 대상이 아니다");
});

// ───────────────────────── Property 2 (작업 5.7) ─────────────────────────

const blockTable = (nos, r) => nos.map((no) => `제${no}문 (1) 항목\n- 요소 ⟦TB${no}⟧ (${int(r, 1, 20)}점)`).join("\n");
function genLegacy(r) {
  const common = pick(r, ["", "공통 사례 ⟦CM⟧ 회사는 근로자를 해고하였다."]);
  const q = {
    id: "q1", sourceMaterialId: r() < 0.85 ? "m1" : undefined, sourceRoundId: "r1", sourceQuestionNo: pick(r, [1, 2, 3, "2", null]),
    question: "제1문 ⟦Q⟧ 해고의 정당성을 논하시오. (25점)", rubric: pick(r, ["", "모범답안 ⟦MA⟧ 서술"]),
    instructorFeedback: pick(r, ["", "", "문항 채점평 ⟦OF⟧"]), gradingRubric: pick(r, ["", "", blockTable([1], r), blockTable([1, 2], r), blockTable([2, 3], r)]),
    scoreTableVerify: pick(r, [undefined, { verifyState: "ok" }, { verifyState: "needs_review" }, { verifyState: "excluded" }]),
    materialLink: pick(r, [undefined, { modelAnswer: false }, { gradingRubric: false }, { instructorFeedback: false }]),
    structure: pick(r, [undefined, { v: 1, status: "confirmed", single: true, parts: [] }, { v: 1, status: "needs_review", parts: [], lost: ["p1"] }]),
  };
  const round = r() < 0.15 ? null : {
    roundId: "r1", materialId: "m1", commonText: common || undefined,
    commonTextScope: common ? pick(r, [undefined, { questionNos: [1], mark: CORE.gapMark(common) }, { questionNos: [2], mark: CORE.gapMark(common) }, { questionNos: [1], mark: "stale" }]) : undefined,
    instructorFeedback: pick(r, [undefined, { text: "회차 채점평 ⟦RF⟧", approved: true }, { text: "승인 안 됨", approved: false }, "문자열 채점평 ⟦RS⟧"]),
    gradingRubric: pick(r, [undefined, { text: blockTable([1, 2], r), approved: true, verifyState: pick(r, [undefined, "ok", "needs_review", "excluded", "acknowledged"]) }, { text: blockTable([1], r), approved: true }]),
    segments: pick(r, [[], [{ type: "question", questionNo: 1 }], [{ type: "question", questionNo: 1 }, { type: "question", questionNo: 2 }]]),
  };
  const questions = r() < 0.5 ? [q] : [q, { id: "q2", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 2, question: "제2문" }];
  const selection = pick(r, [null, SEL_ALL, { modelAnswer: false, instructorFeedback: true, gradingRubric: true }, { modelAnswer: true, instructorFeedback: false, gradingRubric: false }, { modelAnswer: false, instructorFeedback: false, gradingRubric: false }]);
  return { q, round, questions, selection, confirm: pick(r, [undefined, true, false]), base: pick(r, [q.question, common + "\n" + q.question, "직접 입력"]) };
}
const QC_KEYS = ["text", "base", "status", "attached", "needsConfirm", "length", "exceeded", "redpenLimited", "message", "redpenMessage", "limit", "redpenLimit"];
const RB_KEYS = ["legacy", "text", "length", "limit", "exceeded", "overBy", "sections", "applied", "attachments", "notice", "message", "empty", "blocked", "rubricExcluded", "rubricBlock"];
const pickKeys = (o, keys) => JSON.stringify(keys.map((k) => [k, o[k]]));

// Feature: study-library-phase2-1, Property 2: 구조가 없는 문항은 기존과 같게 해석된다
test("Property 2: 범위 지정·교차 참조가 없는 문항은 5단계 전(f7ed2d2)과 같은 문제·채점 자료를 만든다", () => {
  forAll("Property 2", genLegacy, ({ q, round, questions, selection, confirm, base }) => {
    const opts = { questions, confirmCommon: confirm };
    assert.equal(pickKeys(ADP.composeQuestionText(q, round, base, opts), QC_KEYS), pickKeys(OLD.composeQuestionText(q, round, base, opts), QC_KEYS), "문제 문자열");
    const now = ADP.composeForQuestion(q, round, selection);
    assert.equal(pickKeys(now, RB_KEYS), pickKeys(OLD.composeForQuestion(q, round, selection), RB_KEYS), "채점 자료");
    if (!q.sourceMaterialId || !round) return;
    const db = { questions, studyRounds: [round] };
    const sc = ADP.composeForScope(db, { questionId: "q1" }, selection, { baseText: base, confirmCommon: confirm });
    const qc = ADP.composeQuestionText(q, round, base, opts);
    const limits = ADP.checkRequestLimits({ question: qc.text, rubric: now.text });
    const blocked = qc.needsConfirm || qc.exceeded || now.blocked || now.empty || now.exceeded || !limits.ok;
    assert.equal(sc.blocked, !!blocked);
    if (!blocked) same([sc.items[0].questionText, sc.items[0].rubricText], [qc.text, now.text], "문항 전체 범위는 기존 함수와 같은 문자열");
  });
});

// ───────────────────────── Property 29·28 (작업 5.8·5.9, 선택) ─────────────────────────

// Feature: study-library-phase2-1, Property 29: 범위별 강사 자료는 원본의 부분이고 원본은 변하지 않는다
test("Property 29: 범위별 강사 자료는 원본의 부분이고 원본은 변하지 않는다", () => {
  forAll("Property 29", genScopeCase, ({ g, i, j, sel }) => {
    const db = buildDb(g);
    const before = JSON.stringify(db);
    const res = ADP.composeForScope(db, scopeOf(i, j), sel);
    assert.equal(JSON.stringify(db), before, "원본(문항·회차 레코드)은 그대로");
    if (res.blocked) return;
    const sources = [db.questions[i - 1].rubric, db.questions[i - 1].instructorFeedback, db.studyRounds[0].instructorFeedback.text, db.studyRounds[0].gradingRubric.text];
    res.items[0].rubricText.split("\n").filter((l) => l.trim() && !/^\[[^\]]+\]$/.test(l.trim())).forEach((line) => {
      assert.ok(sources.some((s) => s.includes(line)), "원본에 없는 줄이 생겼다: " + line);
    });
  }, { runs: 120 });
});

// Feature: study-library-phase2-1, Property 28: 응시 화면에는 강사 자료가 전달되지 않는다
test("Property 28: 응시 화면에 쓰는 문제 문자열에는 모범답안·채점평·배점표가 들어가지 않는다", () => {
  forAll("Property 28", genScopeCase, ({ g, i, j, sel }) => {
    const res = ADP.composeForScope(buildDb(g), scopeOf(i, j), sel);
    if (res.blocked) return;
    assert.ok(!toks(res.items[0].questionText).some((t) => /^⟦(M|FB|RB)/.test(t)), "문제에 강사 자료 표지가 없다");
  }, { runs: 120 });
});

// ───────────────────────── 원본 배점 표기 (후속 과제) ─────────────────────────

test("원본 배점: 자동으로 읽지 않는 배점 표기는 '표기 없음'이 아니라 확인 필요이고 값을 두지 않는다. 기존 판독은 그대로다", () => {
  for (const t of ["제1문. 해고의 정당성을 논하시오. [30점]", "제1문 【25점】 논하시오.", "제2문 배점 30 해고를 논하시오.", "제1문 해고를 논하시오 30점"]) {
    const d = CORE.detectOriginalScore(t);
    same([d.status, d.value, d.source], ["needs_review", null, "unsupported"], t);
    assert.ok(d.warnings.some((w) => w.code === "unsupported_mark"), t);
  }
  same([CORE.detectOriginalScore("배점 없음").status, CORE.detectOriginalScore("제1문 (40점) 논하시오.").value, CORE.detectOriginalScore("제1문 (총 25점) [30점]").value], ["none", 40, 25], "지원하는 표기의 판독은 바뀌지 않는다");
  // 확인 상태: '점' 없는 배점 표기가 바뀌어도 확인을 푼다
  const rec = { id: "q", sourceMaterialId: "m1", question: "제1문 배점 30 논하시오.", originalMaxScore: 30, originalMaxScoreConfirmed: true };
  const edited = CORE.markEdited(rec, "question", "sourceOriginalQuestion", "제1문 배점 40 논하시오.");
  same([edited.originalMaxScoreConfirmed, edited.originalMaxScore], [false, null]);
  same(CORE.markEdited(rec, "question", "sourceOriginalQuestion", "제1문 배점 30 논하시오(수정).").originalMaxScoreConfirmed, true, "표기가 그대로면 확인 유지");
});

// ───────────────────────── 학습자료실 연결(vm) ─────────────────────────

/** 검토 화면 환경. els: id → 가짜 요소(textarea 선택 영역 등). confirm 응답과 안내(showMsg)를 기록한다 */
function screen(db, pages, o = {}) {
  const box = { innerHTML: "", classList: { add() {}, remove() {} }, scrollIntoView() {} };
  const els = new Map();
  const toasts = [];
  const asked = [];
  const doc = { getElementById: (id) => (id === "lib-wizard" ? box : els.get(id) || null), querySelector: () => null };
  const w = load([...MODULES, "study-adapter.js", "exam-session.js", "account-guard.js", "study-library.js"], { doc, globals: { confirm: (m) => { asked.push(m); return o.answer !== false; } } });
  w.getAppDB = () => db;
  w.saveAppDB = () => true;
  w.showMsg = (m) => toasts.push(m);
  w.CPLAStudyStore = { saveSession: async () => {}, getSession: async () => undefined, getPdf: async () => null, listPages: async () => clone(pages) };
  w.CPLAStudyLibrary.render();
  const area = (id, value, s, e) => els.set(id, { id, value, selectionStart: s, selectionEnd: e, innerHTML: "" });
  return { lib: w.CPLAStudyLibrary, box, db, w, els, toasts, asked, area };
}
const roundDb = () => ({ questions: [], studyRounds: [], studyMaterials: [{ materialId: "m1", fileHash: "h1", title: "T", subject: "노동법", rounds: [{ roundId: "r1", roundNo: 1, title: "1회", startPage: 1, endPage: 1 }] }] });
const draft = (no, text, extra) => Object.assign({ questionNo: no, question: text, originalQuestion: text, modelAnswer: "", originalModelAnswer: "", instructorFeedback: "", gradingRubric: "", questionPages: [1], modelAnswerPages: [], warnings: [] }, extra);
const CASE1 = "사례 ⟦C1⟧ 회사는 근로자를 해고했다\n물음 1 ⟦T1⟧ 해고의 정당성을 검토하시오. (20점)\n물음 2 ⟦T2⟧ 구제 절차를 설명하시오. (10점)";
const Q2 = "제2문 ⟦Q2⟧ 위 사례에서 임금 체불 책임을 논하시오. (20점)";
const PAGE = CASE1 + "\n" + Q2;
function inject(review, extra1, extra2) {
  const s2 = CASE1.length + 1;
  review.segments = [
    { type: "question", questionNo: 1, start: 0, end: CASE1.length, page: 1, chars: CASE1.length, anchorsVerified: true },
    { type: "question", questionNo: 2, start: s2, end: s2 + Q2.length, page: 1, chars: Q2.length, anchorsVerified: true },
  ];
  review.drafts.questions = [draft(1, CASE1, extra1), draft(2, Q2, extra2)];
}
// 행마다 최고배점 칸(N점)과 세부 항목 합계가 맞는 배점표(합계 55점). 합계 비교 경고(total_mismatch) 말고는 경고가 없다.
const TABLE = "제1문 (1) 정당성\n25점\n- 사유 (10점)\n- 절차 (15점)\n제2문 (1) 임금\n30점\n- 요건 (30점)";
const reviewOf = (scores, table, own) => ({
  roundId: "r1", materialId: "m1", material: { subject: "노동법", title: "T" }, roundMeta: { roundNo: 1, title: "1회", startPage: 1, endPage: 1 },
  drafts: { shared: { instructorFeedback: "", originalInstructorFeedback: "", gradingRubric: table, originalGradingRubric: table },
    questions: scores.map((s, i) => draft(i + 1, "제" + (i + 1) + "문 문제", { originalMaxScore: s, modelAnswer: i === 0 ? "모범" : "", gradingRubric: own && i === 0 ? own : "" })) },
  segments: [], documentText: "", pages: [], spans: [], warnings: [], visuals: [], aiUsage: { boundaries: 0, visual: 0, rubric: 0 },
  selected: { kind: "question", no: 1 }, activeTab: "question", approved: false, checked: true, reviewedGaps: {}, otherAssignments: {},
});
const codes = (v) => ((v && v.warnings) || []).map((w) => w.code);

test("배점 합계: 일부 문항 배점만 알면 합계를 비교하지 않아 과소 합산 경고가 나지 않고, 모두 알면 비교한다(후속 과제)", async () => {
  const s = screen(roundDb(), []);
  s.lib._state.review = reviewOf([25, null], TABLE);
  s.lib.verifyScoresNow();
  await settle();
  const v = s.lib._state.review.scoreVerify;
  assert.ok(!codes(v).includes("total_mismatch"), "25점만 더해 55점 배점표와 비교하지 않는다");
  same([v.statedTotal, v.statedMissing], [null, 1]);
  assert.match(s.toasts.at(-1), /문제 배점과의 비교는 하지 않았습니다/);
  s.lib._state.review = reviewOf([25, 30], TABLE);
  s.lib.verifyScoresNow();
  same([s.lib._state.review.scoreVerify.statedTotal, codes(s.lib._state.review.scoreVerify).includes("total_mismatch")], [55, false]);
  s.lib._state.review = reviewOf([25, 20], TABLE);
  s.lib.verifyScoresNow();
  assert.ok(codes(s.lib._state.review.scoreVerify).includes("total_mismatch"), "배점을 모두 알면 불일치를 그대로 경고한다(규칙 완화 없음)");
  // 문항 전용 배점표는 그 문항 배점만 본다(배점을 모르면 회차 전체 합계로 대신 비교하지 않는다)
  const own = "제1문 (1) 정당성\n25점\n- 사유 (10점)\n- 절차 (15점)";
  s.lib._state.review = reviewOf([null, 30], "", own);
  s.lib.verifyScoresNow();
  assert.match(s.toasts.at(-1), /비교는 하지 않았습니다/);
});

test("빈 배점표: 검증할 배점표가 없으면 '합계가 맞습니다'로 알리지 않는다(후속 과제)", async () => {
  const s = screen(roundDb(), []);
  s.lib._state.review = reviewOf([25, 30], "");
  s.lib.verifyScoresNow();
  await settle();
  assert.match(s.toasts.at(-1), /검증할 강사 배점표가 없습니다/);
  assert.ok(!s.toasts.some((t) => /합계가 맞습니다/.test(t)));
});

test("등록 화면: 원래 없는 자료는 고를 수 없게 표시하고, 문항 전용 배점표만 있어도 '있음'으로 적용 표시가 실제와 같다", async () => {
  const s = screen(roundDb(), []);
  const r = reviewOf([25, 30], "", "제1문 (1) 정당성\n25점\n- 사유 (25점)");
  r.drafts.questions.forEach((q) => { q.modelAnswer = ""; });
  r.step4 = { include: [true, true], selection: SEL_ALL };
  s.lib._state.review = r;
  s.lib._state.wizard = { step: 4 };
  await s.lib.goStep4();
  const html = s.box.innerHTML;
  assert.match(html, /강사 배점표 <span class="text-\[10px\] text-slate-400">\d+자<\/span><\/span><input type="checkbox" checked/, "문항 전용 배점표만 있어도 선택 가능·적용됨");
  assert.match(html, /모범답안 <span class="text-\[10px\] text-rose-500 font-bold">원본에 없음<\/span><\/span><input type="checkbox"  disabled/, "모범답안이 어디에도 없으면 고를 수 없다");
});

test("구조 패널: 검토 화면에서 문제를 고치면 저장을 기다리지 않고 구조 패널이 고친 문제 기준으로 다시 그려진다(후속 과제)", async () => {
  const s = screen(roundDb(), [{ page: 1, text: PAGE }]);
  await s.lib.openRound("m1", "r1");
  inject(s.lib._state.review);
  await s.lib.structConfirm(1);
  const panel = { innerHTML: "이전 내용" };
  s.els.set("lib-struct-panel", panel);
  s.lib.onTextEdit("question", 1, { value: "안내 ⟦NEW⟧\n" + CASE1 });
  assert.ok(panel.innerHTML.includes("⟦NEW⟧"), "고친 문제가 바로 보인다");
  assert.ok(panel.innerHTML.includes("확인됨 · 물음 2개"), "바깥만 바뀌어 구조가 유지된다");
  s.lib.onTextEdit("question", 1, { value: "안내 ⟦NEW⟧\n" + CASE1.replace("구제 절차", "구제 수단") });
  assert.ok(panel.innerHTML.includes("확인 필요"), "안쪽이 바뀌면 바로 확인 필요로 보인다");
});

test("교차 문항 지문·물음별 모범답안: 사용자가 지정한 범위만 저장하고(사본 없음) 등록 뒤 응시 문자열과 채점 자료에 쓰며, 원래 지문이 바뀌면 막는다", async () => {
  const db = roundDb();
  const s = screen(db, [{ page: 1, text: PAGE }]);
  await s.lib.openRound("m1", "r1");
  inject(s.lib._state.review, { modelAnswer: "⟦M1⟧ 물음 1 모범\n⟦M2⟧ 물음 2 모범" }, { modelAnswer: "⟦M3⟧ 제2문 모범" });
  await s.lib.structConfirm(1);
  await s.lib.structSingle(2);
  // 제2문이 제1문의 사례를 참조
  s.lib.rpPick(2, "1");
  const caseLine = "사례 ⟦C1⟧ 회사는 근로자를 해고했다";
  s.area("lib-rp-src", CASE1, 0, caseLine.length + 1); // 끝 줄바꿈은 범위에서 뺀다
  await s.lib.rpSet(2);
  const d2 = s.lib._state.review.drafts.questions[1];
  same([d2.structure.single, d2.structure.roundPassageRef.questionNo, d2.structure.roundPassageRef.ref.e], [true, 1, caseLine.length]);
  assert.ok(!JSON.stringify(d2.structure).includes("회사는 근로자를"), "참조는 범위만 저장한다");
  // 제1문 물음 1의 모범답안 범위
  const ma = "⟦M1⟧ 물음 1 모범\n⟦M2⟧ 물음 2 모범";
  s.area("lib-ma-src", ma, 0, "⟦M1⟧ 물음 1 모범".length);
  s.area("lib-ma-part", "p1");
  s.els.get("lib-ma-part").value = "p1";
  await s.lib.maSet(1);
  assert.ok(s.lib._state.review.drafts.questions[0].structure.parts[0].modelAnswer);
  await s.lib.goStep4();
  await s.lib.registerRound();
  const W2 = s.w;
  const q2 = db.questions.find((q) => q.sourceQuestionNo === 2);
  const qc = W2.CPLAStudyAdapter.composeQuestionText(q2, db.studyRounds[0], q2.question, { questions: db.questions });
  same([qc.blocked, qc.passage, qc.text.startsWith(caseLine + W2.CPLAStudyAdapter.COMMON_SEPARATOR)], [false, "applied", true]);
  const part = W2.CPLAStudyAdapter.composeForScope(db, { questionId: db.questions.find((q) => q.sourceQuestionNo === 1).id, partId: "p1" }, { modelAnswer: true, instructorFeedback: false, gradingRubric: false });
  same([part.blocked, toks(part.items[0].rubricText), toks(part.items[0].questionText)], [false, ["⟦M1⟧"], ["⟦C1⟧", "⟦T1⟧"]], "물음 1 응시: 물음 1 모범답안과 사례·물음 1만");
  // 원래 문항의 사례를 고치면 참조한 문항의 응시를 막는다
  const q1 = db.questions.find((q) => q.sourceQuestionNo === 1);
  q1.question = q1.question.replace("⟦C1⟧", "⟦C1x⟧");
  assert.equal(W2.CPLAStudyAdapter.composeQuestionText(q2, db.studyRounds[0], q2.question, { questions: db.questions }).blocked, true);
});

test("적용 범위 지정: 회차 채점평·배점표의 선택 영역을 문항·물음·일반·미적용으로 지정하면 그 범위만 쓰고, 텍스트를 고치면 범위를 옮기거나 막는다(작업 5.10)", async () => {
  const fb = "⟦FG⟧ 일반 주의\n⟦F1⟧ 제1문 기준\n⟦F2⟧ 제2문 기준";
  const db = roundDb();
  db.studyRounds.push({ roundId: "r1", materialId: "m1", roundNo: 1, status: "approved", segments: [], instructorFeedback: { text: fb, approved: true }, gradingRubric: { text: "", approved: true } });
  db.questions.push({ id: "a", subject: "노동법", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: CASE1, rubric: "모범1" });
  db.questions.push({ id: "b", subject: "노동법", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 2, question: Q2, rubric: "모범2" });
  const s = screen(db, [{ page: 1, text: PAGE }]);
  await s.lib.openRound("m1", "r1");
  s.lib.selectShared("instructorFeedback");
  const assign = async (line, target) => { const at = fb.indexOf(line); s.area("lib-scope-src", fb, at, at + line.length); s.area("lib-scope-target", target); s.els.get("lib-scope-target").value = target; await s.lib.scopeAssign("instructorFeedback"); };
  await assign("⟦FG⟧ 일반 주의", "general");
  await assign("⟦F1⟧ 제1문 기준", "q:1");
  await assign("⟦F2⟧ 제2문 기준", "q:2");
  same(db.studyRounds[0].scopeMap.map((x) => x.scope), [{ general: true }, { questionNo: 1 }, { questionNo: 2 }], "회차 레코드에 바로 저장(범위만)");
  assert.ok(!JSON.stringify(db.studyRounds[0].scopeMap).includes("제1문 기준"), "텍스트 사본이 없다");
  const rubricOf = (id) => ADP.composeForQuestion(db.questions.find((q) => q.id === id), db.studyRounds[0], SEL_ALL).text;
  same([toks(rubricOf("a")), toks(rubricOf("b"))], [["⟦F1⟧", "⟦FG⟧"], ["⟦F2⟧", "⟦FG⟧"]], "다른 문항 기준은 넣지 않는다");
  // 앞에 글을 더하면 범위를 옮긴다
  s.lib.onTextEdit("instructorFeedback", null, { value: "머리말\n" + fb });
  await new Promise((r) => setTimeout(r, 700)); // 입력 저장 지연(600ms)
  same(toks(rubricOf("a")), ["⟦F1⟧", "⟦FG⟧"]);
  // 범위 안쪽을 고치면 채점평을 쓰는 응시를 막는다(문항 전체 채점평으로 대신하지 않는다)
  s.lib.onTextEdit("instructorFeedback", null, { value: "머리말\n" + fb.replace("제1문 기준", "제1문 변경 기준") });
  await new Promise((r) => setTimeout(r, 700));
  const blocked = ADP.composeForQuestion(db.questions[0], db.studyRounds[0], SEL_ALL);
  same([blocked.blocked, blocked.text], [true, ""]);
  assert.match(blocked.message, /다시 찾지 못한 범위/);
  // 깨진 범위를 빼면 다시 쓸 수 있다
  const lostIdx = db.studyRounds[0].scopeMap.findIndex((x) => x.scope.questionNo === 1);
  await s.lib.scopeRemove(lostIdx);
  same(toks(rubricOf("a")), ["⟦FG⟧"], "제1문 지정이 없으면 제1문에는 일반 주의사항만");
});

test("등록 후 수정 반영: [모의고사 문항에 반영]을 눌러야만 같은 문항 레코드에 반영하고, 화면을 연 뒤 따로 바뀐 필드는 덮지 않으며 최초 원문을 보존한다(후속 과제)", async () => {
  const make = () => {
    const db = roundDb();
    db.studyRounds.push({ roundId: "r1", materialId: "m1", roundNo: 1, status: "approved", segments: [], instructorFeedback: { text: "" }, gradingRubric: { text: "" } });
    db.questions.push({ id: "a", subject: "노동법", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: CASE1, rubric: "모범1", originalMaxScore: 30, originalMaxScoreConfirmed: true });
    return db;
  };
  const db = make();
  const s = screen(db, [{ page: 1, text: PAGE }]);
  await s.lib.openRound("m1", "r1");
  const before = clone(db);
  s.lib.onTextEdit("question", 1, { value: CASE1 + "\n(추가 문장)" });
  const right = { innerHTML: "" };
  s.els.set("lib-review-right", right);
  s.lib.setReviewTab("modelAnswer");
  s.lib.onTextEdit("modelAnswer", 1, { value: "모범1 수정" });
  same(db.questions, before.questions, "누르기 전에는 등록 문항이 그대로");
  assert.ok(right.innerHTML.includes("모의고사에 아직 반영하지 않은 수정: 문제"), "반영하지 않은 수정을 화면에 보인다");
  await s.lib.applyEditsToRegistered(1);
  const q = db.questions[0];
  same([q.id, q.question, q.sourceOriginalQuestion, q.rubric, q.sourceOriginalModelAnswer, q.edited], ["a", CASE1 + "\n(추가 문장)", CASE1, "모범1 수정", "모범1", true]);
  same([q.originalMaxScoreConfirmed, db.questions.length], [true, 1], "배점 표기가 그대로면 확인 유지, 새 레코드를 만들지 않는다");
  assert.match(s.asked.at(-1), /최초 원문은 보존/);
  // 화면을 연 뒤 다른 곳(문제 관리)에서 바뀐 필드는 덮지 않는다
  const db2 = make();
  const s2 = screen(db2, [{ page: 1, text: PAGE }]);
  await s2.lib.openRound("m1", "r1");
  db2.questions[0] = CORE.markEdited(db2.questions[0], "question", "sourceOriginalQuestion", "문제 관리에서 고친 문제");
  s2.lib.onTextEdit("question", 1, { value: CASE1 + " 검토 화면 수정" });
  await s2.lib.applyEditsToRegistered(1);
  same(db2.questions[0].question, "문제 관리에서 고친 문제", "따로 바뀐 필드는 덮지 않는다");
  // 확인창에서 취소하면 바뀌지 않는다
  const db3 = make();
  const s3 = screen(db3, [{ page: 1, text: PAGE }], { answer: false });
  await s3.lib.openRound("m1", "r1");
  s3.lib.onTextEdit("question", 1, { value: CASE1 + " 취소" });
  await s3.lib.applyEditsToRegistered(1);
  same(db3.questions[0].question, CASE1);
});

// ───────────────────────── 5단계 QA 결함 2건 ─────────────────────────

test("소문항 배점표: 문항 응시는 그 문항의 소문항 전체를, 물음 응시는 지정한 물음의 범위만 쓴다", () => {
  const text = "사례 회사는 해고하였다\n물음 1 사유를 논하시오. (10점)\n물음 2 절차를 논하시오. (10점)";
  const ma = "⟦M1⟧ 사유 모범\n⟦M2⟧ 절차 모범";
  const table = "제1문 (1)\n- ⟦TB11⟧ 사유 (10점)\n제1문 (2)\n- ⟦TB12⟧ 절차 (10점)\n제2문 (1)\n- ⟦TB21⟧ 임금 (10점)";
  const part = (partId, line, maLine) => ({ partId, label: partId, stem: refOf(text, line), modelAnswer: refOf(ma, maLine), dependsOn: null, independent: null });
  const q = {
    id: "a", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: text, rubric: ma,
    structure: { v: 1, status: "confirmed", passage: refOf(text, "사례 회사는 해고하였다"), parts: [part("p1", "물음 1 사유를 논하시오. (10점)", "⟦M1⟧ 사유 모범"), part("p2", "물음 2 절차를 논하시오. (10점)", "⟦M2⟧ 절차 모범")] },
  };
  const round = { roundId: "r1", materialId: "m1", gradingRubric: { text: table, approved: true } };
  const db = { questions: [q], studyRounds: [round] };
  const tokens = (scope) => toks(ADP.composeForScope(db, scope, SEL_ALL).items[0].rubricText);
  same(tokens({ questionId: "a" }), ["⟦M1⟧", "⟦M2⟧", "⟦TB11⟧", "⟦TB12⟧"]);
  same(tokens({ questionId: "a", partId: "p1" }), ["⟦M1⟧"], "범위 지정이 없으면 물음 응시에 문항 배점표를 넣지 않는다");
  round.scopeMap = [["p1", "- ⟦TB11⟧ 사유 (10점)"], ["p2", "- ⟦TB12⟧ 절차 (10점)"]].map(([partId, line]) => ({ kind: "gradingRubric", scope: { questionNo: 1, partId }, ref: refOf(table, line) }));
  same(tokens({ questionId: "a", partId: "p1" }), ["⟦M1⟧", "⟦TB11⟧"]);
  same(tokens({ questionId: "a", partId: "p2" }), ["⟦M2⟧", "⟦TB12⟧"]);
});

/** app.js의 자료 선택 함수 구간을 그대로 잘라 가짜 화면에서 실행한다 */
function examSetup(db) {
  const app = SRC("app.js");
  const from = app.indexOf("const examMaterialOverrides = {};"), to = app.indexOf("function toggleExamManager()");
  assert.ok(from > 0 && to > from);
  let toggles = [];
  let rowsHtml = "";
  const rows = {
    get innerHTML() { return rowsHtml; },
    set innerHTML(v) {
      rowsHtml = v;
      toggles = [...v.matchAll(/data-key="(\w+)"([^>]*?)onchange/g)].map((m) => ({ dataset: { key: m[1] }, checked: /\bchecked\b/.test(m[2]), disabled: /\bdisabled\b/.test(m[2]) }));
    },
  };
  const select = { value: "", set innerHTML(v) { this.value = ""; }, appendChild() {} }; // 목록을 다시 만들면 선택이 풀린다
  const els = {
    "exam-library-material-rows": rows, "exam-question-select": select, "exam-subject": { value: "노동법" }, "exam-direct-q": { value: "" },
    "exam-library-materials": { classList: { add() {}, remove() {} } }, "exam-library-material-note": { innerHTML: "" },
  };
  const sandbox = {
    window: {}, console, db, escapeHtml: (s) => String(s),
    document: { getElementById: (id) => els[id], querySelectorAll: () => toggles, createElement: () => ({}) },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of [...MODULES, "study-adapter.js"]) vm.runInContext(SRC(f), sandbox, { filename: f });
  vm.runInContext(app.slice(from, to), sandbox, { filename: "app-exam-setup.js" });
  return {
    sandbox, select,
    pick(id) { select.value = id; sandbox.previewQuestion(); },
    boxes: () => Object.fromEntries(toggles.map((t) => [t.dataset.key, t.disabled ? "disabled" : t.checked])),
    toggle(key, on) { toggles.find((t) => t.dataset.key === key).checked = on; sandbox.window.refreshExamMaterialUsage(); },
    // startExam이 채점 자료를 만드는 호출과 같은 식
    request: () => vm.runInContext("(() => { const selQ = db.questions.find(x => x.id === document.getElementById('exam-question-select').value); return window.CPLAStudyAdapter.composeForQuestion(selQ, examRoundForQuestion(selQ), examMaterialSelection(selQ)); })()", sandbox),
  };
}

test("자료 선택 체크박스: 해제·재선택이 화면과 채점 요청에 같게 반영되고, 화면을 다시 그려도 유지되며, 없는 자료는 비활성이다", () => {
  const mk = (id, no) => ({ id, subject: "노동법", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: no, question: "문제 " + no, rubric: "⟦MA" + no + "⟧ 모범" });
  const db = { questions: [mk("a", 1), mk("b", 2)], studyRounds: [{ roundId: "r1", materialId: "m1", gradingRubric: { text: "⟦RB⟧ 배점 (5점)", approved: true } }] };
  const s = examSetup(db);
  const check = (boxes, tokens, msg) => {
    same(s.boxes(), boxes, msg);
    const req = s.request();
    same(toks(req.text), tokens, msg);
    same([...req.applied].sort(), Object.keys(boxes).filter((k) => boxes[k] === true).sort(), "체크된 자료 = 요청에 적용한 자료");
  };
  const ALL = { modelAnswer: true, instructorFeedback: "disabled", gradingRubric: true };
  const NO_RB = { modelAnswer: true, instructorFeedback: "disabled", gradingRubric: false };
  s.pick("a");
  check(ALL, ["⟦MA1⟧", "⟦RB⟧"], "처음");
  s.toggle("gradingRubric", false);
  check(NO_RB, ["⟦MA1⟧"], "해제");
  s.sandbox.renderExamLibraryMaterials("a");
  s.sandbox.previewQuestion();
  check(NO_RB, ["⟦MA1⟧"], "다시 그려도 유지");
  s.pick("b");
  check(ALL, ["⟦MA2⟧", "⟦RB⟧"], "다른 문항에는 옮겨 가지 않는다");
  s.sandbox.updateExamQList(); // 과목 목록을 다시 만들면 문항 선택은 풀린다
  s.pick("a");
  check(NO_RB, ["⟦MA1⟧"], "목록을 다시 만든 뒤 같은 문항");
  s.toggle("gradingRubric", true);
  check(ALL, ["⟦MA1⟧", "⟦RB⟧"], "재선택");
  s.toggle("modelAnswer", false);
  s.toggle("gradingRubric", false);
  same(s.boxes(), { modelAnswer: false, instructorFeedback: "disabled", gradingRubric: false });
  assert.equal(s.request().empty, true, "모두 끄면 채점 자료가 없다");
  s.toggle("modelAnswer", true);
  db.questions[0].instructorFeedback = "⟦FB⟧ 나중에 생긴 채점평";
  s.sandbox.renderExamLibraryMaterials("a");
  check({ modelAnswer: true, instructorFeedback: true, gradingRubric: false }, ["⟦FB⟧", "⟦MA1⟧"], "비활성이던 자료는 해제로 기억하지 않는다");
  assert.ok(SRC("app.js").includes("composeForQuestion(selQ, examRoundForQuestion(selQ), examMaterialSelection(selQ))"), "startExam이 같은 선택을 쓴다");
});

// ───────────────────────── app.js 연결(소스 구조) ─────────────────────────

test("app.js 연결: 시작 전 문제·채점 기준 길이 검사, 참조 지문 차단, 제출 전 답안 길이 검사, 다시 채점 전 검사가 요청보다 앞에 있다(작업 5.11)", () => {
  const app = SRC("app.js");
  const noComment = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const start = noComment(app.slice(app.indexOf("function startExam()"), app.indexOf("function enterExamRoom(")));
  const lim = start.indexOf("checkRequestLimits({ question: finalQuestion, rubric: combinedRubric })");
  assert.ok(lim > 0 && lim < start.indexOf("examState = {") && lim < start.indexOf("beginExamSession("), "시작 전 검사");
  assert.match(start, /if \(startLimits && !startLimits\.ok\) \{ showMsg\(startLimits\.message\); return; \}/);
  assert.match(start, /if \(qc\.blocked\) \{ showMsg\(qc\.message\); return; \}/, "참조 지문을 찾지 못하면 시작하지 않는다");
  assert.match(start, /libraryCompose\.empty \|\| libraryCompose\.exceeded \|\| libraryCompose\.blocked/, "범위 검증 실패로 막힌 자료는 시작하지 않는다");
  assert.ok(start.indexOf("annotateDecision(finalQuestion)") > 0, "빨간펜 한도 사유는 시작할 때 알린다(응시는 막지 않는다)");
  const ps = app.indexOf("async function performSubmitExam()");
  const submit = noComment(app.slice(ps, app.indexOf("\n    function ", ps + 10)));
  const check = submit.indexOf("checkRequestLimits({ answer: submitAnswer");
  assert.ok(check > 0 && check < submit.indexOf("runAiButtonAction(") && check < submit.indexOf("gradeAnswerViaServer("), "제출 전 답안 검사");
  assert.ok(submit.slice(check, submit.indexOf("runAiButtonAction(")).includes("return;"));
  assert.ok(submit.includes("const fullAnswer = examFullAnswerText();") && !/fullAnswer\.slice\(|\.substring\(0,\s*16000/.test(submit), "검사한 답안을 그대로 보낸다(자르지 않음)");
  const rg = app.indexOf("async function retryGroundedRegradeSameAnswer()");
  const regrade = noComment(app.slice(rg, app.indexOf("gradeAnswerViaServer(", rg)));
  assert.ok(regrade.includes("checkRequestLimits({ question: rec.question"), "다시 채점도 같은 검사");
});

test("배포 파일: 5단계 테스트가 등록되어 있고 바꾼 파일의 캐시 버전을 올렸다", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  for (const f of ["study-structure"]) assert.ok(html.includes("js/" + f + ".js?v=20261229a"), f);
  for (const f of ["study-adapter"]) assert.ok(html.includes("js/" + f + ".js?v=20261229b"), f); // 5단계 QA 결함 수정
  // 6단계(회차 응시와 기록 관리)에서 study-core·exam-session·rubric-verify·app을 20261230a로 올렸다.
  for (const f of ["study-core", "rubric-verify"]) assert.ok(html.includes("js/" + f + ".js?v=20261230a"), f);
  // 7단계(UI/UX)에서 study-library·exam-session·app을 20261231a로, 7단계 보완에서 app을 20261231b로 올렸다.
  for (const f of ["study-library", "exam-session"]) assert.ok(html.includes("js/" + f + ".js?v=20261231a"), f);
  assert.ok(html.includes("js/app.js?v=20261231d"), "app");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.scripts.test.includes("scripts/phase2-1-scope.test.mjs"));
  assert.doesNotMatch(SRC("study-structure.js"), /document\.|localStorage|indexedDB|fetch\(/, "구조 모듈은 순수 함수");
  assert.doesNotMatch(SRC("study-adapter.js"), /fetch\(|XMLHttpRequest/, "어댑터는 요청을 보내지 않는다");
});
