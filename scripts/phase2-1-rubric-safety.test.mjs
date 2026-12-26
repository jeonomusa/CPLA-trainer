/**
 * Phase 2.1 작업 2.24 — 다중 블록 배점표 안전 처리 (요구 7.4, 7.11~7.14)
 * composeForQuestion 이 현재 문항 번호와 일치하는 블록 하나만 쓰고, 확정하지 못하면 배점표를 제외하는지 확인한다.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll, int, pick } from "./helpers/prop.mjs";

function loadAdapter() {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["rubric-verify.js", "study-core.js", "study-adapter.js"]) {
    vm.runInContext(readFileSync(new URL("../js/" + f, import.meta.url), "utf8"), sandbox, { filename: f });
  }
  return sandbox.window.CPLAStudyAdapter;
}
const ADAPTER = loadAdapter();

const block = (no, token) => `제${no}문 배점표\n항목 ${token} (5점)\n세부 기준 (5점)\n`;
const tableOf = (nos) => nos.map((n) => block(n, "TOKEN" + n)).join("\n");

function q(overrides) {
  return Object.assign({ id: "q1", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 2, question: "문제", rubric: "", gradingRubric: "" }, overrides);
}
const roundWith = (text) => ({ roundId: "r1", gradingRubric: { text, approved: true } });
// 문항 전용 배점표는 회차의 배점표 항목이 승인돼 있을 때만 '등록됨'으로 보는 기존 규칙(describeAttachments) 때문에 승인된 회차를 함께 준다.
const R = roundWith("회차 배점표(문항 전용 배점표가 우선)");

test("번호가 일치하는 블록 하나만 채점 자료에 포함된다(문항 전용 배점표)", () => {
  const r = ADAPTER.composeForQuestion(q({ rubric: "모범답안", gradingRubric: tableOf([1, 2, 3]) }), R);
  assert.equal(r.rubricExcluded, null);
  assert.equal(r.blocked, false);
  assert.deepEqual({ ...r.rubricBlock }, { questionNo: 2, blockCount: 3 });
  assert.ok(r.text.includes("TOKEN2"));
  assert.ok(!r.text.includes("TOKEN1") && !r.text.includes("TOKEN3"), "다른 문항 블록의 점수 문구가 없어야 한다");
  assert.ok(!/제1문|제3문/.test(r.text));
  assert.ok(r.applied.includes("gradingRubric"));
});

test("번호 불일치·번호 없음·번호 형식 오류·중복이면 배점표를 제외하고 사유를 돌려준다", () => {
  const table = tableOf([1, 2, 3]);
  const dupTable = tableOf([1, 2, 2]);
  const cases = [
    { name: "불일치", q: q({ sourceQuestionNo: 5, gradingRubric: table }), re: /제5문에 해당하는 블록이 없습니다/ },
    { name: "null", q: q({ sourceQuestionNo: null, gradingRubric: table }), re: /번호를 알 수 없어/ },
    { name: "undefined", q: q({ sourceQuestionNo: undefined, gradingRubric: table }), re: /번호를 알 수 없어/ },
    { name: "0", q: q({ sourceQuestionNo: 0, gradingRubric: table }), re: /번호를 알 수 없어/ },
    { name: "중복", q: q({ sourceQuestionNo: 2, gradingRubric: dupTable }), re: /제2문 블록이 2개 중복/ },
  ];
  for (const c of cases) {
    const r = ADAPTER.composeForQuestion({ ...c.q, rubric: "모범답안" }, R);
    assert.ok(r.rubricExcluded, c.name + ": 제외되어야 한다");
    assert.match(r.rubricExcluded.reason, c.re, c.name);
    assert.match(r.rubricExcluded.reason, /3개/, c.name + ": 블록 개수를 알려야 한다");
    assert.match(r.rubricExcluded.reason, /제1문/, c.name + ": 블록 번호를 알려야 한다");
    assert.equal(r.rubricExcluded.blockCount, 3);
    assert.ok(!/TOKEN/.test(r.text) && !r.text.includes("[강사 배점표]"), c.name + ": 배점표가 요청 자료에 없어야 한다");
    assert.ok(!r.applied.includes("gradingRubric"));
    assert.equal(r.attachments.find((a) => a.key === "gradingRubric").applied, false);
    assert.equal(r.blocked, false, c.name + ": 모범답안이 있으면 차단하지 않는다");
  }
});

test("제외로 채점 자료가 비면 응시 시작 차단 신호(blocked·empty)를 돌려준다", () => {
  const r = ADAPTER.composeForQuestion(q({ sourceQuestionNo: 9, gradingRubric: tableOf([1, 2]) }), R);
  assert.equal(r.blocked, true);
  assert.equal(r.empty, true);
  assert.equal(r.text, "");
  assert.match(r.message, /^배점표 제외됨: /);
  assert.match(r.message, /응시를 시작할 수 없습니다/);
  assert.ok(r.rubricExcluded.reason.length > 0);
});

test("모범답안만 남으면 응시를 허용하고 제외 사유를 함께 돌려준다", () => {
  const r = ADAPTER.composeForQuestion(q({ sourceQuestionNo: 9, rubric: "모범답안 본문", gradingRubric: tableOf([1, 2]) }), R);
  assert.equal(r.blocked, false);
  assert.ok(!r.empty);
  assert.equal(r.text, "[기본 모범답안]\n모범답안 본문");
  assert.deepEqual([...r.applied], ["modelAnswer"]);
  assert.ok(r.rubricExcluded.reason);
});

test("채점평만 남아도 응시를 허용한다", () => {
  const r = ADAPTER.composeForQuestion(q({ sourceQuestionNo: 9, instructorFeedback: "채점평 본문", gradingRubric: tableOf([1, 2]) }), R);
  assert.equal(r.blocked, false);
  assert.equal(r.text, "[강사 채점평 및 주의사항]\n채점평 본문");
  assert.ok(r.rubricExcluded);
});

test("블록이 하나이거나 블록 표지가 없는 배점표는 기존 결과와 같다", () => {
  const tables = ["제1문 배점표\n항목 (5점)\n", "항목 A (10점)\n항목 B (15점)", "총칙\n제3문 배점표\n항목 (10점)"];
  for (const table of tables) {
    for (const no of [1, 2, null]) {
      const r = ADAPTER.composeForQuestion(q({ sourceQuestionNo: no, rubric: "MA", gradingRubric: table }), R);
      assert.equal(r.text, "[기본 모범답안]\nMA\n\n[강사 배점표]\n" + table.trim(), "단일 블록은 원문 그대로여야 한다");
      assert.equal(r.rubricExcluded, null);
      assert.equal(r.rubricBlock, null);
      assert.equal(r.blocked, false);
    }
  }
});

test("문항 번호가 없는 레거시 문제(sourceMaterialId 없음)는 기존 경로 그대로", () => {
  const table = tableOf([1, 2, 3]);
  const r = ADAPTER.composeForQuestion({ id: "x", question: "문제", rubric: table }, R);
  assert.equal(r.legacy, true);
  assert.equal(r.text, table);
  assert.equal(r.rubricExcluded, undefined);
});

test("회차 공통 배점표 대체 경로: 일치하면 그 블록만, 확정 못 하면 제외", () => {
  const round = roundWith(tableOf([1, 2, 3]));
  const ok = ADAPTER.composeForQuestion(q({ sourceQuestionNo: 3, rubric: "MA" }), round);
  assert.ok(ok.text.includes("TOKEN3"));
  assert.ok(!ok.text.includes("TOKEN1") && !ok.text.includes("TOKEN2"));
  assert.equal(ok.rubricExcluded, null);

  const bad = ADAPTER.composeForQuestion(q({ sourceQuestionNo: 7, rubric: "MA" }), round);
  assert.equal(bad.rubricExcluded.source, "round");
  assert.ok(!/TOKEN/.test(bad.text));
  assert.equal(bad.blocked, false);

  const none = ADAPTER.composeForQuestion(q({ sourceQuestionNo: null }), round);
  assert.equal(none.blocked, true);
});

test("문항 전용 gradingRubric 경로: 회차 배점표보다 우선하고 같은 규칙이 적용된다", () => {
  const round = roundWith(tableOf([1, 2, 3]).replace(/TOKEN/g, "ROUND"));
  const ok = ADAPTER.composeForQuestion(q({ sourceQuestionNo: 1, rubric: "MA", gradingRubric: tableOf([1, 2]) }), round);
  assert.ok(ok.text.includes("TOKEN1"));
  assert.ok(!/TOKEN2|ROUND/.test(ok.text));

  const bad = ADAPTER.composeForQuestion(q({ sourceQuestionNo: 3, rubric: "MA", gradingRubric: tableOf([1, 2]) }), round);
  assert.equal(bad.rubricExcluded.source, "question");
  assert.ok(!/TOKEN|ROUND/.test(bad.text), "문항 전용 표가 제외돼도 회차 표로 되돌아가지 않는다");
});

test("속성: 확정된 블록의 점수 문구만 요청에 들어가고, 확정 못 하면 어떤 블록 문구도 들어가지 않는다", () => {
  const runs = forAll(
    "배점표 블록 선택",
    (r) => {
      const pool = [1, 2, 3, 4, 5, 6];
      const nos = pool.slice(0, int(r, 2, 6));
      const dup = r() < 0.25;
      const list = dup ? nos.concat([pick(r, nos)]) : nos;
      const questionNo = pick(r, [null, 0, 9].concat(nos));
      return { list, questionNo };
    },
    ({ list, questionNo }) => {
      // 블록마다 고유 토큰을 달아 어떤 블록의 문구가 들어갔는지 추적한다.
      const table = list.map((n, i) => block(n, "TOK" + i + "X")).join("\n");
      const res = ADAPTER.composeForQuestion(q({ sourceQuestionNo: questionNo, rubric: "MA", gradingRubric: table }), R);
      const hits = list.filter((n) => n === questionNo).length;
      const present = list.map((_, i) => res.text.includes("TOK" + i + "X"));
      if (hits === 1) {
        assert.equal(present.filter(Boolean).length, 1);
        assert.ok(present[list.indexOf(questionNo)]);
        assert.equal(res.rubricExcluded, null);
      } else {
        assert.equal(present.filter(Boolean).length, 0);
        assert.ok(res.rubricExcluded && res.rubricExcluded.reason);
      }
      assert.equal(res.blocked, false);
    },
  );
  assert.ok(runs >= 100);
});

// ───────────────────────── 5단계 QA 결함: 소문항 행이 '중복 블록'으로 제외되던 문제 ─────────────────────────

const sub = (no, k, token) => `제${no}문 (${k})\n5점\n- ${token} (5점)`;

test("같은 문항의 서로 다른 소문항은 원문 범위 그대로 함께 적용하고, 다른 문항은 섞지 않는다(가점 분리 유지)", () => {
  const own = [sub(1, 1, "SUB_A") + "\n[가점] 도식화 (1점)", sub(1, 2, "SUB_B")].join("\n");
  const mixed = "강사 배점 기준\n" + own + "\n" + sub(2, 1, "OTHER");
  const r = ADAPTER.composeForQuestion(q({ sourceQuestionNo: 1, rubric: "MA", gradingRubric: mixed }), R);
  assert.equal(r.rubricExcluded, null);
  assert.equal(r.text, "[기본 모범답안]\nMA\n\n[강사 배점표]\n" + own, "이 문항의 소문항 구역만 원문 그대로");
  assert.deepEqual({ ...r.rubricBlock }, { questionNo: 1, blockCount: 2 }, "블록 수는 문항 수로 센다");
  const other = ADAPTER.composeForQuestion(q({ sourceQuestionNo: 2, rubric: "MA", gradingRubric: mixed }), R);
  assert.ok(other.text.includes("OTHER") && !/SUB_/.test(other.text));
  // 표 전체가 이 문항이면 머리말까지 원문 그대로다(회차 공통 배점표 경로도 같다)
  const whole = "강사 배점 기준\n" + own;
  const w = ADAPTER.composeForQuestion(q({ sourceQuestionNo: 1, rubric: "MA" }), roundWith(whole));
  assert.equal(w.text, "[기본 모범답안]\nMA\n\n[강사 배점표]\n" + whole);
  assert.equal(w.rubricBlock, null);
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL("../js/rubric-verify.js", import.meta.url), "utf8"), sandbox);
  const RV = sandbox.window.CPLARubricVerify;
  const v = RV.verifyRubric(own);
  assert.equal(v.totals.rowScoreSum, 10, "가점은 기본 배점에 더하지 않는다");
  assert.equal(v.totals.bonusTotal, 1);

  // 붙여 쓴 표기(제1문(1))도 같게 인식하고, 다른 문항은 넣지 않는다
  const run = (no, table) => ADAPTER.composeForQuestion(q({ sourceQuestionNo: no, rubric: "MA", gradingRubric: table }), R);
  const want = (body) => "[기본 모범답안]\nMA\n\n[강사 배점표]\n" + body.trim();
  const compact = (s) => s.replace(/(제\d+문) \(/g, "$1(");
  assert.equal(run(1, compact(mixed)).text, want(compact(own)));
  const glued = own + "\n" + compact(sub(2, 1, "OTHER"));
  assert.equal(run(1, glued).text, want(own));
  assert.equal(run(2, glued).text, want(compact(sub(2, 1, "OTHER"))));

  // 상위 문항 제목 + 하위 소문항: 범위가 명확하면 제목까지 원문 그대로, 합계 검증도 맞는다
  const one = ["제1문 (20점)", "제1문 (1)", "10점", "- TOK_A (10점)", "제1문(2)", "10점", "- TOK_B (10점)", "[가점] 도식화 (1점)"].join("\n");
  const two = ["제2문(10점)", "제2문(1)", "10점", "- TOK_C (10점)"].join("\n");
  const full = one + "\n" + two;
  assert.equal(run(1, full).text, want(one));
  assert.equal(run(2, full).text, want(two));
  assert.deepEqual({ ...run(1, full).rubricBlock }, { questionNo: 1, blockCount: 2 });
  const total = RV.verifyRubric(full, { statedTotal: 30 });
  assert.deepEqual([...total.warnings], [], "다음 문항 제목의 배점을 앞 소문항에 넣지 않는다");
  assert.deepEqual([total.totals.rowScoreSum, total.totals.bonusTotal], [30, 1]);
  // 배점 삽입은 다음 문항 제목 앞에서 끝난다
  const added = RV.insertScoreLine(full, { questionNo: 1 }, "- TOK_F (1점)").text;
  assert.ok(run(1, added).text.includes("TOK_F") && !run(2, added).text.includes("TOK_F"));

  // 괄호·기호 제목은 문항 경계이고, 문장 속 문항 언급은 경계가 아니다
  const head = "【제1문】\n제1문(1)\n- TOK_D (5점)\n제2문과 비교하면 인정\n- 제1문(1)과 연계";
  assert.equal(run(1, head + "\n■ 제2문\n제2문(1)\n- TOK_E (5점)").text, want(head));
});

test("실제 중복·떨어진 구역·불분명한 제목·숨은 다른 문항이 있으면 소문항 표도 제외한다", () => {
  const dup = /제1문 블록이 \d+개 중복/;
  const stray = /다른 문항의 행 머리/;
  const cases = {
    "같은 소문항 반복": [dup, sub(1, 1, "TOKEN_A"), sub(1, 1, "TOKEN_B"), sub(2, 1, "TOKEN_C")],
    "붙여 쓴 표기로 같은 소문항 반복": [dup, sub(1, 1, "TOKEN_A"), "제1문(1)\n- TOKEN_B (5점)", sub(1, 2, "TOKEN_C")],
    "다른 문항 뒤에 다시 나옴": [dup, sub(1, 1, "TOKEN_A"), sub(2, 1, "TOKEN_B"), sub(1, 2, "TOKEN_C")],
    "붙여 쓴 다른 문항이 사이에 있음": [dup, sub(1, 1, "TOKEN_A"), "제2문(1)\n- TOKEN_B (5점)", sub(1, 2, "TOKEN_C")],
    "상위 제목이 소문항 뒤에 나옴": [dup, sub(1, 1, "TOKEN_A"), "제1문 배점표\n- TOKEN_B (5점)"],
    "상위 제목이 두 번": [dup, "제1문 배점표", "제1문 채점기준\n- TOKEN_A (5점)", sub(1, 1, "TOKEN_B")],
    "글머리 뒤의 다른 문항 행 머리": [stray, sub(1, 1, "TOKEN_A"), "- 제2문(1) TOKEN_B (5점)", sub(1, 2, "TOKEN_C")],
    "머리 줄 하나인 표의 다른 문항 행 머리": [stray, "제1문 배점표\n- TOKEN_A (5점)", "- 제2문(1) TOKEN_B (5점)"],
  };
  for (const [name, [reason, ...parts]] of Object.entries(cases)) {
    const r = ADAPTER.composeForQuestion(q({ sourceQuestionNo: 1, rubric: "MA", gradingRubric: parts.join("\n") }), R);
    assert.ok(r.rubricExcluded, name + ": 제외되어야 한다");
    assert.match(r.rubricExcluded.reason, reason, name);
    assert.equal(r.text, "[기본 모범답안]\nMA", name + ": 배점표 문구가 없어야 한다");
    assert.equal(r.blocked, false, name);
  }
});

test("속성: 이 문항의 블록이 붙어 있고 상위 제목은 맨 앞 하나이며 소문항 번호가 겹치지 않을 때만, 그 블록들만 채점 자료에 들어간다", () => {
  forAll(
    "소문항 블록 선택",
    // k 0 = 소문항 번호 없는 상위 제목, gap = 띄어 쓴 표기와 붙여 쓴 표기
    (r) => ({ list: Array.from({ length: int(r, 2, 6) }, () => ({ no: int(r, 1, 3), k: int(r, 0, 4), gap: pick(r, [" ", ""]) })), n: int(r, 1, 3) }),
    ({ list, n }) => {
      const table = list.map((x, i) => (x.k ? `제${x.no}문${x.gap}(${x.k})\n5점\n- TOK${i}X (5점)` : `제${x.no}문${x.gap}배점표\n- TOK${i}X (5점)`)).join("\n");
      const res = ADAPTER.composeForQuestion(q({ sourceQuestionNo: n, rubric: "MA", gradingRubric: table }), R);
      const hits = list.map((x, i) => (x.no === n ? i : -1)).filter((i) => i >= 0);
      const contiguous = hits.length > 0 && hits[hits.length - 1] - hits[0] === hits.length - 1;
      const subs = hits.map((i) => list[i].k).filter((k) => k);
      const clear = contiguous && new Set(subs).size === subs.length && hits.every((i, j) => list[i].k || j === 0);
      const want = clear ? hits : [];
      assert.deepEqual(list.map((_, i) => i).filter((i) => res.text.includes("TOK" + i + "X")), want);
      assert.equal(!!res.rubricExcluded, !want.length);
    },
  );
});

test("app.js: 확인창이 제거되고 제외 사유가 escapeHtml 을 거쳐 표시된다", () => {
  const src = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
  assert.ok(!src.includes("계속할까요"), "배점표 확인창 문구가 남아 있다");
  assert.ok(!/multiBlock(Warning|Count)/.test(src), "이전 경고 필드를 아직 쓴다");
  assert.ok(!/confirm\([^)]*제N문/.test(src));
  assert.ok(/escapeHtml\(compose\.blocked \? compose\.message : [^\n]*rubricExcluded\.reason\)\}/.test(src), "준비 화면 제외 사유가 escapeHtml 을 거치지 않는다");
  assert.ok(/libraryCompose\.rubricExcluded\) showMsg\('배점표 제외됨/.test(src), "시작 시 제외 사유 안내가 없다");
  assert.ok(/libraryCompose\.empty \|\| libraryCompose\.exceeded/.test(src), "blocked(empty) 응시 시작 차단이 없다");
});
