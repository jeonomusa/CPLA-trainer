/**
 * Phase 2.1 7단계 — UI/UX(작업 7.1~7.7, 제안 A·B·C).
 *
 * 실제로 실행하는 것: exam-session.js(점수 표시 문구, 응시 화면 문제 나누기), study-adapter.js(공통 지문 구분 문자열),
 *   app.js의 모의고사 준비 구간(const examMaterialOverrides ~ function toggleExamManager)을 가짜 화면에서 실행(회차 목록·고르기).
 * 가짜인 것: 화면(DOM 일부), 시작 함수(호출 수만 센다). 합성 데이터만 쓴다.
 * 실제 브라우저 화면·반응형 배치(1440·1024·768·390px)·확대 사용·실제 AI 호출은 검증하지 않는다. 그 밖의 연결은 소스 구조로만 본다.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll as forAllRaw, int, pick, text } from "./helpers/prop.mjs";

const SRC = (f) => readFileSync(new URL("../js/" + f, import.meta.url), "utf8");
const HTML = () => readFileSync(new URL("../index.html", import.meta.url), "utf8");
const MODULES = ["pdf-extract.js", "rubric-verify.js", "study-core.js", "study-structure.js", "study-adapter.js", "exam-session.js"];
const SEED = Number(process.env.PROP_SEED) || 0x5eed;
const RUNS = Number(process.env.PROP_RUNS) || 200;
const forAll = (name, gen, prop) => forAllRaw(name, gen, prop, { seed: SEED, runs: RUNS });
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg || "실제 " + JSON.stringify(a) + " / 기대 " + JSON.stringify(b));

function load() {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of MODULES) vm.runInContext(SRC(f), sandbox, { filename: f });
  return { ES: sandbox.window.CPLAExamSession, ADP: sandbox.window.CPLAStudyAdapter, ST: sandbox.window.CPLAStudyStructure };
}
const { ES, ADP, ST } = load();

const noComment = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const APP = SRC("app.js");
const appBody = (name) => {
  const a = APP.indexOf(name);
  assert.ok(a >= 0, "app.js에 없음: " + name);
  const ends = ["\n    function ", "\n    async function ", "\n    const ", "\n    window."].map((m) => APP.indexOf(m, a + 10)).filter((x) => x > 0);
  return noComment(APP.slice(a, Math.min(...ends)));
};

// ───────────────────────── 점수 표시 규칙(제안 C) ─────────────────────────

test("점수 표시: AI 채점 점수·확인된 원본 배점·종합 참고 점수를 다른 문구로 보이고, 미확인 배점은 숫자를 보이지 않는다", () => {
  same(ES.aiScoreText(72), "72 / 100");
  same(ES.aiScoreText(0), "0 / 100", "0점은 0점이다");
  for (const v of [null, undefined, "72", NaN, Infinity]) same(ES.aiScoreText(v), "미확정", "숫자가 아니면 0점이 아니라 미확정: " + String(v));
  same(ES.compositeText(68.44), "68.4 / 100");
  same(ES.compositeText(null), "", "계산하지 않은 종합 점수는 비운다(사유는 compositeScore.message)");
  forAll("maxScoreText", (r) => ({
    v: pick(r, [int(r, -5, 120), int(r, 1, 100) + 0.5, null, undefined, "50", NaN]),
    ok: pick(r, [true, false, undefined, "true", 1]),
  }), ({ v, ok }) => {
    const out = ES.maxScoreText(v, ok);
    if (ok === true && typeof v === "number" && isFinite(v) && v > 0) assert.equal(out, v + "점");
    else {
      assert.equal(out, "미확인");
      assert.ok(!/\d/.test(out), "미확인 판독값의 숫자를 보이지 않는다(확정 배점과 섞이지 않게)");
    }
  });
});

// ───────────────────────── 응시 화면 문제 패널(작업 7.3, 요구 15.3) ─────────────────────────

const join = (pieces) => pieces.map((p) => p.text + p.after).join("");

test("문제 패널 나누기: 조각을 이으면 채점 문자열과 같고(무손실), 공통 지문 구분자 앞은 지문·마지막은 질문이다", () => {
  const SEP = ADP.COMMON_SEPARATOR;
  assert.ok(typeof SEP === "string" && SEP.length > 4, "어댑터의 구분 문자열을 쓴다");
  forAll("split", (r) => ({ n: int(r, 0, 2), parts: [text(r, { max: 80 }), text(r, { max: 80 }), text(r, { max: 80 })] }), ({ n, parts }) => {
    const s = parts.slice(0, n).concat(parts[2]).join(SEP);
    const pieces = ES.splitExamQuestion(s, { separator: SEP });
    assert.equal(join(pieces), s, "무손실");
    assert.equal(pieces.length, n + 1);
    pieces.forEach((p, i) => assert.equal(p.kind, i < n ? "passage" : "question"));
  });
  same(ES.splitExamQuestion("문제만 있음", { separator: SEP }).length, 1, "지문이 없으면 나누지 않는다(기존 표시)");
  same(ES.splitExamQuestion("문제만 있음").length, 1, "구분자를 모르면 나누지 않는다");
});

test("문제 패널 나누기(집중 연습): 질문 조각이 앞 지문·추가 사실관계로 정확히 시작할 때만 떼어 내고, 아니면 질문 하나로 둔다", () => {
  forAll("part", (r) => ({ passage: text(r, { min: 1, max: 60 }), facts: pick(r, ["", text(r, { min: 1, max: 40 })]), stem: text(r, { min: 1, max: 60 }), sep: pick(r, ["\n\n", ""]) }), ({ passage, facts, stem, sep }) => {
    const body = [passage, facts, stem].filter(Boolean).join(sep);
    const pieces = ES.splitExamQuestion(body, { partPieces: { passage, extraFacts: facts }, partSeparator: "\n\n", questionLabel: "응시 물음" });
    assert.equal(join(pieces), body, "무손실");
    assert.equal(pieces[0].kind, "passage");
    assert.equal(pieces[0].text, passage);
    assert.equal(pieces[pieces.length - 1].kind, "question");
    assert.equal(pieces[pieces.length - 1].label, "응시 물음");
  });
  const off = ES.splitExamQuestion("다른 글\n\n물음", { partPieces: { passage: "사례", extraFacts: "" } });
  same(off.map((p) => p.kind), ["question"], "원문이 바뀌어 맞지 않으면 나누지 않는다");
  same(ES.splitExamQuestion("사례", { partPieces: { passage: "사례" } }).map((p) => p.kind), ["question"], "질문 없이 지문만 남으면 나누지 않는다");
});

// ───────────────────────── 모의고사 준비: 회차 목록(작업 7.1·7.2) ─────────────────────────

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** app.js의 모의고사 준비 구간을 가짜 화면에서 실행한다(5단계 자료 선택 테스트와 같은 구간) */
function examSetup(db, opts) {
  const o = opts || {};
  const from = APP.indexOf("const examMaterialOverrides = {};"), to = APP.indexOf("function toggleExamManager()");
  assert.ok(from > 0 && to > from);
  const appended = [];
  const select = { value: "", set innerHTML(v) { this.value = ""; appended.length = 0; }, appendChild(x) { appended.push(x); } };
  const tree = { innerHTML: "", hidden: true, classList: { add() { tree.hidden = true; }, remove() { tree.hidden = false; } } };
  const els = { "exam-question-select": select, "exam-subject": { value: "노동법" }, "exam-direct-q": { value: "" } };
  if (o.tree !== false) els["exam-tree"] = tree;
  let started = 0;
  const sandbox = {
    window: {}, console, db, escapeHtml: esc,
    startExam: () => { started += 1; }, startScopedExam: () => { started += 1; },
    document: { getElementById: (id) => els[id], querySelectorAll: () => [], createElement: () => ({}) },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of MODULES) vm.runInContext(SRC(f), sandbox, { filename: f });
  vm.runInContext(APP.slice(from, to), sandbox, { filename: "app-exam-setup.js" });
  return { sandbox, select, tree, appended, started: () => started };
}

function treeDb() {
  const st = { v: 1, status: "confirmed", parts: [{ partId: "p1", label: "물음 1" }] };
  return {
    questions: [
      { id: "a", subject: "노동법", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: "문제 1", originalMaxScore: 50, originalMaxScoreConfirmed: true, structure: st },
      { id: "b", subject: "노동법", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 2, question: "문제 2", originalMaxScore: 30, originalMaxScoreConfirmed: false },
      { id: "c", subject: "노동법", question: "직접 등록 문제" },
      { id: "d", subject: "인사노무관리", sourceMaterialId: "m2", sourceRoundId: "r1", sourceQuestionNo: 1, question: "다른 과목" },
    ],
    studyRounds: [{ roundId: "r1", materialId: "m1", title: "<b>제1회</b>" }, { roundId: "r1", materialId: "m2", title: "인사 제1회" }],
  };
}

test("회차 목록: 회차는 접힌 채 시작하고, 확인된 배점만 숫자로 보이며, 원문은 이스케이프되고, 다른 과목은 보이지 않는다", () => {
  const s = examSetup(treeDb());
  s.sandbox.updateExamQList();
  const html = s.tree.innerHTML;
  assert.equal(s.tree.hidden, false);
  assert.ok(!/<details[^>]*\sopen/.test(html), "처음에는 접혀 있다(요구 12.2)");
  assert.ok(html.includes("&lt;b&gt;제1회&lt;/b&gt;") && !html.includes("<b>제1회"), "회차 이름은 HTML로 해석되지 않는다(요구 12.9)");
  assert.ok(html.includes('data-scope="round"'), "문항이 2개 이상이면 회차 전체 응시");
  assert.ok(html.includes("배점 50점") && html.includes("배점 미확인"), "확인된 배점만 숫자로 보인다");
  assert.ok(html.includes("배점 미확인 포함") && !html.includes("배점 합계"), "미확인 배점이 있으면 합계를 보이지 않는다(합산 안 함)");
  assert.ok(html.includes('data-scope="part:p1"'), "확인된 구조의 물음만 집중 연습으로");
  assert.ok(!html.includes('data-qid="d"') && !html.includes('data-qid="c"'), "다른 과목과 직접 등록 문제는 회차 목록에 없다");
  const hidden = s.appended.filter((x) => x.hidden).map((x) => x.value).sort();
  same(hidden, ["a", "b"], "학습자료실 문항은 선택 칸의 펼친 목록에서 숨긴다(직접 등록 문제는 그대로)");
  assert.ok(s.appended.find((x) => x.value === "c" && !x.hidden && !x.disabled), "직접 등록 문제는 기존처럼 고른다");
});

test("회차 목록: 항목을 누르면 선택 칸만 바뀌고 회차가 펼쳐지며 시험은 시작하지 않는다(요구 12.3·13.2)", () => {
  const s = examSetup(treeDb());
  s.sandbox.updateExamQList();
  s.sandbox.pickExamTree({ dataset: { qid: "a", scope: "question", node: "round:m1~r1" } });
  assert.equal(s.select.value, "a");
  assert.equal(s.started(), 0, "시작하지 않는다");
  assert.ok(/<details[^>]*\sopen/.test(s.tree.innerHTML), "고른 회차는 펼친다");
  assert.ok(/class="exam-tree-item is-on" aria-pressed="true"[^>]*data-qid="a" data-scope="question"/.test(s.tree.innerHTML), "고른 항목을 표시한다");
  s.sandbox.pickExamTree({ dataset: { qid: "zz", scope: "question", node: "" } });
  assert.equal(s.started(), 0);
});

test("회차 목록이 없는 화면(기존 테스트·이전 배포)에서는 선택 칸이 기존과 같다", () => {
  const s = examSetup(treeDb(), { tree: false });
  s.sandbox.updateExamQList();
  assert.ok(s.appended.every((x) => !x.hidden && !x.disabled), "회차 목록이 없으면 학습자료실 문항도 기존처럼 선택 칸에 보인다");
});

// ───────────────────────── 연결(소스 구조) ─────────────────────────

test("app.js 연결: 문제 패널은 채점 문자열을 바꾸지 않고, 회차 목록·등록 후 이동은 시험을 시작하지 않으며, 결과 요약은 표시 규칙을 쓴다", () => {
  const enter = appBody("function enterExamRoom(");
  assert.ok(enter.indexOf("room-q-full').textContent = examState.question") < enter.indexOf("renderExamPassage()"), "기존 문자열을 먼저 넣고 나눠 보인다");
  const passage = appBody("function renderExamPassage(");
  assert.ok(!/examState\.question\s*=[^=]/.test(passage), "표시만 바꾸고 채점 문자열은 그대로");
  assert.ok(passage.includes("escapeHtml(p.label)") && passage.includes("escapeHtml(String(p.text)"), "원문은 이스케이프한다");
  for (const name of ["function pickExamTree(", "function openExamRound(", "function renderExamTree("]) {
    const b = appBody(name);
    assert.ok(!/startExam\(|startScopedExam\(|submitExam\(/.test(b), name + "는 시험을 시작하지 않는다");
  }
  const tree = appBody("function renderExamTree(");
  assert.ok(tree.includes("buildExamTree(") && tree.includes("escapeHtml("), "4단계 트리를 쓰고 원문을 이스케이프한다");
  const change = appBody("function onExamScopeChange(");
  assert.ok(change.includes("examScopeSummaryHtml(q, choice, facts)") && change.includes("rubricBox.classList.toggle('hidden', scoped)"), "요약을 보이고 범위 응시에서는 쓰지 않는 직접 입력 칸을 숨긴다");
  const summary = appBody("function examScopeSummaryHtml(");
  assert.ok(summary.includes("ES.maxScoreText(q.originalMaxScore, q.originalMaxScoreConfirmed === true)") && summary.includes("facts.confirmedPoints != null"), "원본 배점은 확인된 값만 숫자로");
  assert.ok(!/parseQuestionTotals|parseStatedScore|detectOriginalScore/.test(summary + tree), "판독값(미확인)을 확정 배점으로 쓰지 않는다");
  const panel = appBody("function renderRoundPanel(");
  assert.ok(panel.includes("EXAM_SESSION.aiScoreText(") && panel.includes("EXAM_SESSION.maxScoreText(") && panel.includes("EXAM_SESSION.compositeText("), "결과 요약은 표시 규칙을 쓴다");
  assert.ok(panel.includes("100점 기준") && panel.includes("강사 채점 점수가 아니며 등급을 붙이지 않습니다"));
  assert.ok(!/<table/.test(panel), "좁은 화면에서 읽히도록 표 대신 목록");
});

test("study-library.js 연결: 등록 직후·[모의고사 준비]는 그 회차를 펼친 준비 화면으로 가고(자동 응시 없음), 검토 화면만 넓히며, AI 요청 수를 이어 센다", () => {
  const lib = noComment(SRC("study-library.js"));
  const reg = lib.slice(lib.indexOf("async function registerRound("), lib.indexOf("function goExam("));
  assert.ok(/if \(cap\.level === "warn"\) \{[\s\S]*?\} else if \(typeof root\.openExamRound === "function"\) \{\s*root\.openExamRound\(r\.materialId, r\.roundId\);/.test(reg), "용량 경고가 없을 때만 바로 이동한다");
  const goExam = lib.slice(lib.indexOf("function goExam("), lib.indexOf("function goExamRound("));
  assert.ok(goExam.includes("root.openExamRound(r.materialId, r.roundId)"));
  assert.ok(!/startExam|submitExam/.test(reg + goExam), "시험을 시작하지 않는다");
  assert.ok(lib.includes("aiUsage: restoreAiUsage(stored && stored.aiUsage)"), "다시 열어도 저장된 요청 수를 0으로 덮지 않는다(요구 20.2)");
  assert.ok(lib.includes("모델 호출 횟수는 응답에서 확인할 수 없어 표시하지 않습니다"), "확인할 수 없는 모델 호출 수를 추정하거나 0으로 표시하지 않는다(요구 20.3)");
  assert.ok(lib.includes("setWide(!!title.wide)") && lib.includes("wide: true,"), "검토 화면에서만 넓힌다");
  assert.ok(!lib.includes('"회차 공통 배점표"'), "기본 명칭은 강사 배점표(요구 19.2)");
  assert.ok(lib.includes("goExamRound: goExamRound") && lib.includes("setPane: setPane"));
});

test("배포 파일: viewport 확대 허용, 화면 요소, 캐시 버전, 테스트 등록, 보호 파일 캐시 버전 유지", () => {
  const html = HTML();
  assert.ok(/<meta name="viewport" content="width=device-width, initial-scale=1.0">/.test(html), "user-scalable=no·maximum-scale을 쓰지 않는다");
  assert.ok(!/user-scalable\s*=\s*no|maximum-scale/.test(html));
  assert.ok(/id="exam-tree" class="hidden"/.test(html) && html.includes('class="exam-setup-grid"') && html.includes('id="exam-rubric-box"'));
  assert.ok(!html.includes('id="room-curr-page-bottom"'), "쪽 번호는 상단 한 곳에만");
  for (const f of ["study-library", "exam-session"]) assert.ok(html.includes("js/" + f + ".js?v=20261231a"), f);
  // 7단계 잔여 수정에서 app.js·app.css를 20261231d로 올렸다.
  assert.ok(html.includes("js/app.js?v=20261231d") && !/js\/app\.js\?v=20261231[abc]/.test(html), "app");
  assert.ok(html.includes("css/app.css?v=20261231d") && !/css\/app\.css\?v=20261231[abc]/.test(html), "CSS 캐시 버전");
  assert.ok(html.includes("js/sheet-layout.js?v=20261215f") && html.includes("js/redpen.js?v=20261217a"), "답안지·빨간펜(보호 파일)은 바꾸지 않았다");
  const css = readFileSync(new URL("../css/app.css", import.meta.url), "utf8");
  assert.ok(css.includes("@media print") && css.includes("prefers-reduced-motion"), "인쇄 규격 유지, 움직임 줄이기 존중");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.scripts.test.includes("scripts/phase2-1-ui.test.mjs"));
});

// ───────────────────────── 7단계 보완(QA 부분 통과 4건 대응) ─────────────────────────

test("7단계 잔여: 고정 막대가 초점 칸을 가릴 때만 실제 막대 위치만큼 스크롤하고, 고정이 아니면 그대로 둔다", () => {
  const from = APP.indexOf("function keepFocusClearOfBars("), to = APP.indexOf("function getExamRoomEl(", from);
  assert.ok(from > 0 && to > from);
  const moved = [];
  let position = "sticky";
  const bars = { "#exam-topbar": { top: 70, bottom: 200 }, "#exam-setup .exam-start-bar": { top: 600, bottom: 668 } };
  const sandbox = {
    document: { addEventListener() {}, querySelector: (s) => ({ contains: () => false, getBoundingClientRect: () => bars[s] }) },
    window: { getComputedStyle: () => ({ position }), scrollBy: (x, y) => moved.push(y) },
    isExamRoomFullscreen: () => false,
  };
  vm.createContext(sandbox);
  vm.runInContext(APP.slice(from, to), sandbox, { filename: "app-focus.js" });
  const at = (where, top, bottom) => ({ closest: (s) => (s.includes(where) ? {} : null), getBoundingClientRect: () => ({ top, bottom }) });
  const run = (el) => { moved.length = 0; sandbox.keepFocusClearOfBars(el); return moved.slice(); };
  same(run(at("#answer-sheet", 150, 194)), [-58], "상단 막대 아래로 8px 띄운다");
  same(run(at("#answer-sheet", 300, 344)), [], "가리지 않으면 그대로");
  same(run(at("#exam-setup", 590, 640)), [48], "시작 막대 위로 8px 띄운다");
  same(run(at("#exam-setup", 500, 540)), []);
  same(run(at("#passage-drawer", 10, 40)), [], "고정 지문 패널 안의 초점은 옮기지 않는다");
  position = "static";
  same(run(at("#answer-sheet", 150, 194)), [], "고정을 해제한 화면에서는 스크롤하지 않는다");
});

test("7단계 보완: 긴 안내는 자르지 않고 길이만큼 오래 보이며(3~12초), 새 안내가 앞 안내의 숨김 예약을 지운다", () => {
  const from = APP.indexOf("let msgHideTimer = null;"), to = APP.indexOf("function escapeHtml(", from);
  assert.ok(from > 0 && to > from);
  const box = { textContent: "", style: { display: "none" } };
  const delays = [];
  let cleared = 0;
  const sandbox = {
    document: { getElementById: (id) => (id === "message-box" ? box : null) },
    setTimeout: (fn, ms) => { delays.push(ms); return delays.length; },
    clearTimeout: () => { cleared += 1; },
  };
  vm.createContext(sandbox);
  vm.runInContext(APP.slice(from, to), sandbox, { filename: "app-showmsg.js" });
  sandbox.showMsg("짧은 안내");
  sandbox.showMsg("가".repeat(100));
  sandbox.showMsg("가".repeat(500));
  same(delays, [3000, 8000, 12000]);
  assert.equal(cleared, 3);
  assert.equal(box.textContent, "가".repeat(500), "안내 문구를 자르지 않는다");
  assert.equal(box.style.display, "block");
});

test("7단계 보완: 좁은 화면 지문 패널은 답안지 위(시험 화면 안)에 있고, 시작 버튼은 하나이며, 결과 화면 순서·글자 대비·안내 줄바꿈·종합 점수 우선 표시가 있다", () => {
  const html = HTML();
  const room = html.indexOf('id="exam-room"'), tabs = html.indexOf('id="exam-item-tabs"'), drawer = html.indexOf('id="passage-drawer"'), sheet = html.indexOf('id="answer-sheet"');
  assert.ok(room > 0 && tabs > room && drawer > tabs && drawer < sheet, "지문 패널은 문항 탭 뒤, 답안지 앞");
  assert.equal((html.match(/onclick="startExam\(\)"/g) || []).length, 1, "시작 버튼은 하나");
  assert.ok(/<div class="exam-start-bar">\s*<button onclick="startExam\(\)"/.test(html), "시작 버튼은 화면 아래에 붙는 막대 안");
  const order = ['id="res-hero-card"', 'id="res-precheck-panel"', 'id="res-next"', 'id="res-legacy-wrap"', "retryFromLastExamResult()", 'id="res-grounded-explain-card"', 'id="res-my-answer"'].map((k) => html.indexOf(k));
  assert.ok(order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1])), "문서 순서(=키보드 순서)가 점수·총평·피드백 다음에 학습 도구: " + order.join(","));
  for (const fn of ["retryFromLastExamResult()", "saveLastExamWeaknessFlashcards()", "explainLastExamDeductionWithAI()", "runGroundedExamExplain()"]) assert.ok(html.includes(fn), "기존 기능 유지: " + fn);
  const css = readFileSync(new URL("../css/app.css", import.meta.url), "utf8");
  assert.ok(css.includes("#exam-room #passage-drawer { position: relative !important;") && css.includes('#exam-room #passage-drawer:not([data-open="1"]) { display: none; }'), "1023px 이하는 문서 흐름 안에서 펼치고 접는다");
  assert.ok(css.includes("#message-box { white-space: normal;"), "긴 안내 줄바꿈");
  assert.ok(css.includes("main .text-slate-300, main .text-slate-400 { color: #64748b; }"), "연한 글자 대비 보완");
  assert.ok(!/#result-container[^{]*\{[^}]*\border\s*:/.test(css), "결과 화면은 CSS로 순서를 바꾸지 않는다");
  assert.ok(css.includes(".desktop-nav-btn { padding: 8px 9px;"));
  const panel = appBody("function renderRoundPanel(");
  assert.ok(panel.indexOf("compLine +") > 0 && panel.indexOf("compLine +") < panel.indexOf('<ul class="mt-2">'), "종합 참고 점수를 문항 목록보다 먼저");
  assert.ok(panel.includes("exam-round-slot"), "결과 버튼이 없는 문항도 같은 칸");
});
