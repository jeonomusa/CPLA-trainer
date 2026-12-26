/**
 * Phase 2.1 6단계 — 회차 응시와 기록 관리(작업 6.4~6.13)와 선행 보완(questionBlocks 붙여 쓴 소문항 표기).
 *
 * 실제로 실행하는 것: exam-session.js(응시 방식·시간·분량·회차 채점 상태·종합 참고 점수·세션 왕복), study-core.js(기록 분류·집계),
 *   rubric-verify.js(questionBlocks·parseQuestionTotals·verifyRubric), storage-split.js(다른 기기 기록 요약).
 * 모의 객체: 채점 함수(호출 수만 센다)와 기록 저장(성공·실패 패턴). 실제 AI 호출·브라우저 화면·app.js 실행은 하지 않는다.
 * app.js는 연결 지점만 소스 구조로 본다.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll as forAllRaw, int, pick, rng } from "./helpers/prop.mjs";

const SRC = (f) => readFileSync(new URL("../js/" + f, import.meta.url), "utf8");

function load() {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["rubric-verify.js", "study-core.js", "storage-split.js", "exam-session.js"]) vm.runInContext(SRC(f), sandbox, { filename: f });
  return { RV: sandbox.window.CPLARubricVerify, CORE: sandbox.window.CPLAStudyCore, SPLIT: sandbox.window.CPLAStorageSplit, S: sandbox.window.CPLAExamSession };
}
const { RV, CORE, SPLIT, S } = load();
const j = (v) => JSON.parse(JSON.stringify(v));
// 메시지가 없으면 실제값·기대값을 메시지로 쓴다(일부 Node 버전은 message 자리에 undefined를 넘기면 비교 실패를 TypeError로 가린다).
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg || "실제 " + JSON.stringify(a) + " / 기대 " + JSON.stringify(b));
const SEED = Number(process.env.PROP_SEED) || 0x5eed;
const RUNS = Number(process.env.PROP_RUNS) || 200;
console.log("[phase2-1-round] seed=" + SEED + " runs=" + RUNS);

function forAll(name, gen, prop, opts) {
  try {
    return forAllRaw(name, gen, prop, Object.assign({ seed: SEED, runs: RUNS }, opts || {}));
  } catch (e) {
    const input = JSON.stringify(e.input);
    throw new Error(e.message + (input && input.length < 3000 ? "\n  입력: " + input : ""), { cause: e });
  }
}

// ───────────────────────── 선행 보완: questionBlocks의 붙여 쓴 소문항 표기 ─────────────────────────

test("questionBlocks: '제1문(1)'과 '제1문 (1)'을 같은 문항의 소문항으로 읽고 원문을 자르거나 고치지 않는다", () => {
  const glued = "제1문(1) 해고의 정당성을 논하시오. (10점)\n제1문(2) 구제 절차를 논하시오. (15점)";
  const spaced = "제1문 (1) 해고의 정당성을 논하시오. (10점)\n제1문 (2) 구제 절차를 논하시오. (15점)";
  for (const t of [glued, spaced]) {
    const blocks = RV.questionBlocks(t);
    assert.equal(blocks.length, 1, "소문항 표지는 새 문항 블록을 열지 않는다: " + t);
    assert.equal(blocks.join(""), t, "블록을 이으면 원문 그대로다");
  }
  // 문항이 바뀌면 새 블록이다(띄어쓰기와 무관).
  const two = "제1문 사례를 읽고 논하시오. (25점)\n제2문(1) 임금을 설명하시오. (10점)\n제2문(2) 퇴직금을 설명하시오. (15점)";
  const b2 = RV.questionBlocks(two);
  assert.equal(b2.length, 2);
  assert.ok(b2[0].startsWith("제1문") && b2[1].startsWith("제2문(1)") && b2[1].includes("제2문(2)"));
  assert.equal(b2.join(""), two);
  // '(25점)' 같은 배점 괄호는 소문항 표지가 아니다.
  same(RV.questionBlocks("제1문 (25점) 논하시오.\n제2문 (25점) 설명하시오.").length, 2);
  // 표지가 없으면 전체가 한 블록(기존과 같음)
  same(RV.questionBlocks("사례 본문만 있다 (10점)"), ["사례 본문만 있다 (10점)"]);
});

test("parseQuestionTotals: 소문항 표지가 있는 블록의 끝 배점을 문항 총점으로 확정하지 않고, 총점 표기와 겹쳐 더하지 않는다", () => {
  const glued = "제1문(1) 해고의 정당성을 논하시오. (10점)\n제1문(2) 구제 절차를 논하시오. (15점)";
  const spaced = glued.replace(/제1문\(/g, "제1문 (");
  // 예전: 붙여 쓴 표기는 마지막 소문항 15점, 띄어 쓴 표기는 10+15점을 문항 총점으로 읽었다.
  same(RV.parseQuestionTotals(glued).map((t) => t.points), [], "붙여 쓴 표기");
  same(RV.parseQuestionTotals(spaced).map((t) => t.points), [], "띄어 쓴 표기");
  // 총점 표기가 있으면 그 값만이다(예전 띄어 쓴 표기는 25+10+15=50).
  for (const sep of ["", " "]) {
    const t = `제1문 (총 25점) 사례\n제1문${sep}(1) 논하시오. (10점)\n제1문${sep}(2) 논하시오. (15점)`;
    same(RV.parseQuestionTotals(t).map((x) => x.points), [25], "총점 표기와 소문항: '" + sep + "'");
  }
  // 소문항 없는 문항의 끝 배점은 기존처럼 문항 배점이다.
  same(RV.parseQuestionTotals("제1문. 논하시오. (25점)\n제2문. 설명하시오. (25점)").map((x) => x.points), [25, 25]);
  same(RV.parseQuestionTotals("제1문 논하시오. (25점)\n제2문(1) 설명 (10점)\n제2문(2) 설명 (15점)").map((x) => x.points), [25], "제2문은 확정하지 않는다");
  // 전각 괄호도 같다(정규화 뒤 판정).
  same(RV.parseQuestionTotals("제1문（1） 논하시오. （10점）\n제1문（2） 논하시오. （15점）").map((x) => x.points), []);
});

test("verifyRubric: 소문항 문제의 배점 합계를 잘못 확정하지 않고, 배점표 분류(행 머리·소문항)와 원문은 그대로다", () => {
  const table = "제1문(1)\t- 해고 사유 (5점)\n5점\n제1문(2)\t- 절차 (5점)\n5점";
  const tableSpaced = table.replace(/제1문\(/g, "제1문 (");
  const q = "제1문(1) 사유를 논하시오. (5점)\n제1문(2) 절차를 논하시오. (5점)";
  const before = table;
  const res = RV.verifyRubric(table, { questionText: q });
  assert.equal(res.totals.statedTotal, 0, "문제 배점 합계를 확정하지 않는다");
  assert.ok(!res.warnings.some((w) => w.code === "total_mismatch"), "확정하지 않은 합계로 불일치 경고를 내지 않는다");
  assert.equal(table, before);
  // 배점표 분류는 붙여 쓴·띄어 쓴 표기에서 같다(기존 규칙 유지).
  const a = RV.verifyRubric(table, {});
  const b = RV.verifyRubric(tableSpaced, {});
  same(a.summaryLines, b.summaryLines);
  same(RV.tableHeads(table).map((h) => [h.questionNo, h.sub]), [[1, 1], [1, 2]]);
  same(RV.tableHeads(tableSpaced).map((h) => [h.questionNo, h.sub]), [[1, 1], [1, 2]]);
  // 총점 표기가 있으면 그 값과 비교한다.
  const withTotal = RV.verifyRubric(table, { questionText: "제1문 (총 12점)\n" + q });
  assert.equal(withTotal.totals.statedTotal, 12);
  assert.ok(withTotal.warnings.some((w) => w.code === "total_mismatch"), "총점 12점과 배점표 10점은 다르다");
});

// ───────────────────────── 6.4·6.5 회차 채점 상태 (Property 13) ─────────────────────────

/** app.js runRoundGrading과 같은 순서로 exam-session.js 공개 함수를 부르는 모사. grade·save는 모의 함수다. */
async function runRound(sess, env) {
  let g = sess.grading;
  for (const id of S.nextGradingPlan(g).toSave) {
    const gi = g.items.find((x) => x.itemId === id);
    if (env.save(gi.record)) g = S.applyGradingResult(g, id, { type: "saved" });
  }
  for (const id of S.nextGradingPlan(g).toGrade) {
    const existing = env.records.find((r) => r.attempt.groupId === g.groupId && r.attempt.itemId === id);
    if (existing) { g = S.applyGradingResult(g, id, { type: "existing", recordId: existing.id }); continue; }
    g = S.applyGradingResult(g, id, { type: "start" });
    if (env.crashBeforeResult && env.crashBeforeResult(id)) { sess.grading = g; return "crashed"; }
    env.calls.push(id);
    if (!env.gradeOk(id)) { g = S.applyGradingResult(g, id, { type: "fail", error: "모의 실패" }); continue; }
    const record = { id: ++env.nextId, score: 70, attempt: { groupId: g.groupId, itemId: id } };
    const saved = env.save(record);
    g = S.applyGradingResult(g, id, saved ? { type: "success", recordId: record.id, saved: true } : { type: "success", recordId: record.id, saved: false, record });
  }
  sess.grading = g;
  return "finished";
}

function genRound(r) {
  const n = int(r, 1, 6);
  const items = Array.from({ length: n }, (_, i) => ({ itemId: "q:" + (i + 1), hasAnswer: r() < 0.75 }));
  return {
    items,
    // 문항별 시도마다 채점 성공 여부와 저장 성공 여부(앞에서부터 쓴다)
    gradePattern: items.map(() => Array.from({ length: 6 }, () => r() < 0.6)),
    savePattern: Array.from({ length: 40 }, () => r() < 0.7),
    crashAt: r() < 0.3 ? int(r, 0, n - 1) : -1,
    rounds: int(r, 1, 5),
  };
}

// Feature: study-library-phase2-1, Property 13: 회차 채점은 문항마다 한 번만 하고 실패한 문항만 다시 시도한다
test("Property 13: 완료·미작성 문항에는 다시 요청하지 않고, 기록은 문항마다 하나를 넘지 않으며, 실패는 미작성이 되지 않고 저장 실패 결과는 보존된다", async () => {
  const runs = forAll("Property 13 생성", genRound, () => true); // 생성기 자체 점검(시드 출력)
  assert.ok(runs >= 100 || process.env.PROP_RUNS);
  for (let k = 0; k < Math.min(RUNS, 150); k++) {
    const seed = (SEED + k) >>> 0;
    const c = genRound(rng(seed));
    const where = " seed=" + seed;
    const attempts = {};
    let saveIdx = 0;
    const env = {
      calls: [], records: [], nextId: 1000,
      gradeOk: (id) => { attempts[id] = (attempts[id] || 0) + 1; return c.gradePattern[c.items.findIndex((x) => x.itemId === id)][Math.min(5, attempts[id] - 1)]; },
      save: (rec) => { const ok = c.savePattern[saveIdx++ % c.savePattern.length]; if (ok && !env.records.some((x) => x.id === rec.id)) env.records.push(rec); return ok; },
      crashBeforeResult: (id) => c.crashAt >= 0 && id === c.items[c.crashAt].itemId && !env.crashed && (env.crashed = true),
    };
    let g = S.createGradingGroup("g1", c.items);
    S.nextGradingPlan(g).unanswered.forEach((id) => { g = S.applyGradingResult(g, id, { type: "empty" }); });
    const sess = { grading: g };
    for (let round = 0; round < c.rounds + 1; round++) {
      const before = S.nextGradingPlan(sess.grading);
      // 세션 왕복(새로고침): 같은 계획이 나온다. 요청 중이던 문항은 다시 열 때 실패로 본다.
      const back = S.normalizeGroup(j(sess.grading));
      same(S.nextGradingPlan(back), before, "왕복 뒤 같은 계획" + where);
      sess.grading = S.resumeGroup(back);
      const doneBefore = S.nextGradingPlan(sess.grading).done.slice();
      const callsBefore = env.calls.length;
      await runRound(sess, env);
      const newCalls = env.calls.slice(callsBefore);
      for (const id of doneBefore) assert.ok(!newCalls.includes(id), "완료 문항을 다시 채점했다: " + id + where);
    }
    const final = sess.grading;
    c.items.forEach((it) => {
      const gi = final.items.find((x) => x.itemId === it.itemId);
      if (!it.hasAnswer) {
        assert.equal(gi.status, "empty", "미작성 문항" + where);
        assert.ok(!env.calls.includes(it.itemId), "미작성 문항에 요청을 보냈다" + where);
      } else {
        assert.notEqual(gi.status, "empty", "답안이 있는 문항(실패 포함)은 미작성이 되지 않는다" + where);
      }
      const recs = env.records.filter((r) => r.attempt.itemId === it.itemId);
      assert.ok(recs.length <= 1, "같은 묶음·문항의 기록이 둘 이상" + where);
      if (gi.status === "done") { assert.equal(recs.length, 1); assert.equal(gi.recordId, recs[0].id); }
      if (gi.status === "pendingSave") { assert.ok(gi.record && gi.record.id != null, "저장 대기 결과가 보존된다" + where); assert.equal(recs.length, 0); }
    });
    // 요청은 성공할 때까지만: 문항별 요청 수 = 성공 전 실패 수 + (성공했으면 1)
    for (const id of Object.keys(attempts)) {
      const pat = c.gradePattern[c.items.findIndex((x) => x.itemId === id)];
      const firstOk = pat.indexOf(true);
      if (firstOk >= 0) assert.ok(attempts[id] <= firstOk + 1, "성공한 뒤에도 다시 요청했다: " + id + where);
    }
  }
});

test("회차 채점 상태: 맞지 않는 전이는 무시하고, 저장 대기에는 결과가 있어야 하며, 틀린 모양은 저장·복원하지 않는다", () => {
  let g = S.createGradingGroup("g", [{ itemId: "a", hasAnswer: true }, { itemId: "b", hasAnswer: false }]);
  assert.throws(() => S.createGradingGroup("g", [{ itemId: "a" }, { itemId: "a" }]), /겹칩니다/);
  assert.throws(() => S.createGradingGroup("g", []));
  const g0 = j(g);
  g = S.applyGradingResult(g, "a", { type: "empty" });
  same(g.items[0].status, "pending", "답안이 있는 문항은 미작성이 되지 않는다");
  g = S.applyGradingResult(g, "b", { type: "start" });
  same(g.items[1].status, "pending", "답안이 없는 문항은 요청하지 않는다");
  g = S.applyGradingResult(g, "a", { type: "start" });
  assert.throws(() => S.applyGradingResult(g, "a", { type: "success", recordId: 1, saved: false }), /record/);
  g = S.applyGradingResult(g, "a", { type: "fail", error: "x" });
  same(g.items[0].status, "failed");
  g = S.applyGradingResult(g, "a", { type: "empty" });
  same(g.items[0].status, "failed", "실패는 미작성이 되지 않는다(요구 14.11)");
  g = S.applyGradingResult(g, "a", { type: "start" });
  g = S.applyGradingResult(g, "a", { type: "success", recordId: 7, saved: true });
  same([g.items[0].status, g.items[0].recordId], ["done", 7]);
  const done = S.applyGradingResult(g, "a", { type: "start" });
  same(done.items[0].status, "done", "완료는 다시 바뀌지 않는다");
  same(S.applyGradingResult(done, "a", { type: "existing", recordId: 9 }).items[0].recordId, 7);
  same(j(S.createGradingGroup("g", [{ itemId: "a", hasAnswer: true }, { itemId: "b", hasAnswer: false }])), g0, "입력 묶음을 바꾸지 않는다");
  // 모양 검사
  assert.equal(S.normalizeGroup({ v: 1, groupId: "g", items: [{ itemId: "a", status: "done" }] }), null, "완료인데 기록 id 없음");
  assert.equal(S.normalizeGroup({ v: 1, groupId: "g", items: [{ itemId: "a", status: "pendingSave" }] }), null, "저장 대기인데 결과 없음");
  assert.equal(S.normalizeGroup({ v: 1, groupId: "g", items: [{ itemId: "a", status: "weird" }] }), null);
  // 답안 없는 b는 사용자가 미작성으로 확인하기 전까지 대기다. 그동안 묶음은 완료가 아니다(요구 14.10).
  same(S.nextGradingPlan(g).unanswered, ["b"]);
  same(S.groupStatus(g), "grading", "미작성 확인 전에는 완료가 아니다");
  g = S.applyGradingResult(g, "b", { type: "empty" });
  same(S.groupStatus(g), "done");
  // 저장 대기: 결과(record)를 보존하고, 왕복해도 그대로이며, 저장 확인 뒤에만 완료가 된다(요구 14.9·27.9).
  let p = S.applyGradingResult(S.createGradingGroup("g", [{ itemId: "a", hasAnswer: true }]), "a", { type: "start" });
  p = S.applyGradingResult(p, "a", { type: "success", recordId: 11, saved: false, record: { id: 11, score: 70 } });
  same([p.items[0].status, p.items[0].recordId, p.items[0].record], ["pendingSave", 11, { id: 11, score: 70 }]);
  same(S.nextGradingPlan(p).toSave, ["a"]);
  same(S.nextGradingPlan(p).toGrade, [], "저장 대기 문항은 다시 채점하지 않는다");
  same(S.groupStatus(p), "partial");
  same(j(S.normalizeGroup(j(p))), j(p), "저장·복원 왕복");
  same(S.applyGradingResult(p, "a", { type: "fail" }).items[0].status, "pendingSave", "보존한 결과를 실패로 바꾸지 않는다");
  p = S.applyGradingResult(p, "a", { type: "saved" });
  same([p.items[0].status, p.items[0].record], ["done", null]);
  const partial = S.applyGradingResult(S.applyGradingResult(S.createGradingGroup("g", [{ itemId: "a", hasAnswer: true }]), "a", { type: "start" }), "a", { type: "fail" });
  same(S.groupStatus(partial), "partial");
  same(S.groupStatus(S.createGradingGroup("g", [{ itemId: "a", hasAnswer: true }])), "grading");
});

// ───────────────────────── 6.6·6.7·6.8 시험시간·권장 분량 (Property 22·23) ─────────────────────────

// Feature: study-library-phase2-1, Property 22: 정규 응시의 남은 시간은 종료 예정 시각으로만 정해진다
test("Property 22: 정규 응시는 max(0, 종료 예정 시각 - 현재)이고 시간이 흐르면 줄거나 같으며 0이면 끝이다. 연습은 멈춘 동안 그대로다", () => {
  forAll("Property 22", (r) => ({
    startedAt: int(r, 1_600_000_000_000, 1_800_000_000_000), total: int(r, 60, 7200),
    steps: Array.from({ length: int(r, 1, 8) }, () => int(r, 0, 3000)), pauseAt: int(r, 0, 4000), pauseFor: int(r, 1, 90000),
  }), (c) => {
    const items = [{ question: "문제", rubric: "기준" }];
    const reg = S.createSession({ uid: "u", startedAt: c.startedAt, totalSeconds: c.total, items, mode: "regular" });
    let now = c.startedAt;
    let prev = Infinity;
    for (const d of c.steps) {
      now += d * 1000;
      const left = S.remainingSeconds(reg, now);
      assert.equal(left, Math.max(0, Math.min(c.total, Math.ceil((reg.timer.deadlineAt - now) / 1000))));
      assert.ok(left <= prev, "시간이 흐르면 늘지 않는다");
      prev = left;
    }
    // 정규 응시는 멈추지 않는다
    same(j(S.pauseTimer(reg, now)), j(reg.timer));
    // 연습: 멈춘 동안 남은 시간이 그대로이고, 다시 시작하면 멈춘 값에서 이어진다
    const pr = S.createSession({ uid: "u", startedAt: c.startedAt, totalSeconds: c.total, items, mode: "practice" });
    const tPause = c.startedAt + c.pauseAt * 1000;
    const atPause = S.remainingSeconds(pr, tPause);
    pr.timer = S.pauseTimer(pr, tPause);
    assert.equal(S.remainingSeconds(pr, tPause + c.pauseFor * 1000), atPause, "멈춘 동안 변하지 않는다");
    // 저장·복원해도 멈춘 값이 그대로다(요구 26.12)
    const back = S.restoreSession(S.serializeSession(pr, tPause + 5000), { uid: "u", authChecked: true, now: tPause + c.pauseFor * 1000 });
    assert.equal(back.ok, true);
    assert.equal(back.remainingSeconds, atPause);
    const tResume = tPause + c.pauseFor * 1000;
    pr.timer = S.resumeTimer(pr, tResume);
    assert.equal(S.remainingSeconds(pr, tResume), atPause);
    assert.equal(S.remainingSeconds(pr, tResume + 1000), Math.max(0, atPause - 1));
    // 시간 제한 없음: 남은 시간이 없고 경과 시간만 센다
    const un = S.createSession({ uid: "u", startedAt: c.startedAt, totalSeconds: c.total, items, mode: "untimed" });
    assert.equal(S.remainingSeconds(un, now), null);
    assert.equal(S.elapsedSeconds(un, c.startedAt + 61_000), 61);
  });
});

test("기존 세션(응시 방식 없음)은 정규 응시처럼 종료 예정 시각으로 복원되고, 6단계 필드는 있을 때만 저장·복원된다", () => {
  const old = { kind: S.KIND, v: 1, sessionId: "s", uid: "u", startedAt: 1_700_000_000_000, savedAt: 1_700_000_000_000, scopeKey: "direct",
    timer: { totalSeconds: 600, deadlineAt: 1_700_000_600_000, remainingSeconds: 600 },
    items: [{ itemId: "item1", subject: "노동법", question: "Q", rubric: "R", time: 10, scope: {}, materialHash: null, answers: { "1-1": "답" }, currPage: 1, totalPage: 20 }],
    activeIndex: 0, pendingResult: null };
  const r = S.restoreSession(JSON.stringify(old), { uid: "u", authChecked: true, now: 1_700_000_100_000 });
  assert.equal(r.ok, true);
  assert.equal(r.remainingSeconds, 500);
  assert.equal(S.modeOf(r.session), "regular");
  same(Object.keys(j(r.session.items[0])), Object.keys(old.items[0]), "기존 항목 모양에 새 필드를 더하지 않는다");
  assert.equal(r.session.attemptKind, undefined);
  assert.equal(S.planRecoveryScreen(r.session), "answer");
  // 새 필드 왕복
  const s = S.createSession({ uid: "u", startedAt: 1, totalSeconds: 3600, mode: "regular", attemptKind: "regular", groupId: "g1",
    items: [{ itemId: "q:a", label: "제1문", question: "Q1", attempt: { kind: "regular", originalMaxScore: 25, maxScoreConfirmed: true } }, { itemId: "q:b", label: "제2문", question: "Q2" }] });
  s.grading = S.createGradingGroup("g1", [{ itemId: "q:a", hasAnswer: true }, { itemId: "q:b", hasAnswer: false }]);
  const back = S.restoreSession(S.serializeSession(s, 2), { uid: "u", authChecked: true, now: 3 });
  assert.equal(back.ok, true);
  same([back.session.attemptKind, back.session.groupId, back.session.items[0].label, back.session.items[0].attempt.originalMaxScore], ["regular", "g1", "제1문", 25]);
  same(j(back.session.grading), j(s.grading));
  assert.equal(S.planRecoveryScreen(back.session), "round_grading");
  // 회차 채점 상태가 틀리면 저장하지 않고(던진다), 저장소에서 읽은 틀린 상태는 복원하지 않는다(중복 채점 방지)
  s.grading = { v: 1, items: [{ itemId: "q:a", status: "done" }] };
  assert.throws(() => S.serializeSession(s, 2), /grading/);
  const body = JSON.parse(S.serializeSession(Object.assign({}, s, { grading: null }), 2));
  body.grading = { v: 1, items: [{ itemId: "q:a", status: "done" }] };
  assert.equal(S.restoreSession(JSON.stringify(body), { uid: "u", authChecked: true, now: 3 }).reason, "corrupt");
});

// Feature: study-library-phase2-1, Property 23: 권장 답안 분량은 배점에만 의존한다
test("Property 23: 권장 쪽수는 max(1, ceil(배점 × 8 / 50))이고 배점에 대해 줄지 않으며 시험시간과 무관하다. 기본 시간은 원본 시간 → 확인된 배점 × 1분", () => {
  forAll("Property 23", (r) => ({ a: int(r, 1, 200), b: int(r, 1, 200), minutes: int(r, 1, 600) }), ({ a, b }) => {
    assert.equal(S.recommendedPages(a), Math.max(1, Math.ceil((a * 8) / 50)));
    if (a <= b) assert.ok(S.recommendedPages(a) <= S.recommendedPages(b));
  });
  assert.equal(S.recommendedPages.length, 1, "시험시간을 입력으로 받지 않는다");
  same([S.recommendedPages(25), S.recommendedPages(50), S.recommendedPages(100), S.recommendedPages(1)], [4, 8, 16, 1]);
  for (const v of [null, undefined, "", 0, -5, NaN, "abc"]) assert.equal(S.recommendedPages(v), null, "모르는 배점: " + String(v));
  assert.equal(S.defaultMinutes({ durationMin: 120, confirmedPoints: 100 }), 120);
  assert.equal(S.defaultMinutes({ durationMin: null, confirmedPoints: 75 }), 75);
  assert.equal(S.defaultMinutes({ durationMin: null, confirmedPoints: null }), null, "미확인 배점으로 시간을 정하지 않는다");
  assert.ok(S.SHEET_MAX_PAGES >= 1);
});

// ───────────────────────── 6.9·6.10 종합 참고 점수 (Property 16) ─────────────────────────

// Feature: study-library-phase2-1, Property 16: 종합 참고 점수는 정해진 식과 조건을 따른다
test("Property 16: 모두 완료·미작성이고 배점이 모두 확인되면 Σ(점수×배점)÷Σ배점(미작성 0점), 실패·미확인 배점·미확정 점수가 있으면 계산하지 않는다", () => {
  forAll("Property 16", (r) => Array.from({ length: int(r, 1, 6) }, () => ({
    status: pick(r, ["done", "done", "done", "empty", "failed", "pending", "pendingSave"]),
    score: pick(r, [int(r, 0, 100), int(r, 0, 100), null, 150, -1]),
    maxScore: pick(r, [int(r, 1, 50), int(r, 1, 50), null, 0]),
    maxScoreConfirmed: r() < 0.8,
  })), (items) => {
    const res = S.compositeScore(items);
    const failed = items.some((x) => x.status === "failed");
    const incomplete = items.some((x) => x.status !== "done" && x.status !== "empty");
    const unconfirmed = items.some((x) => !x.maxScoreConfirmed || !(typeof x.maxScore === "number" && x.maxScore > 0));
    const badScore = items.some((x) => x.status === "done" && !(typeof x.score === "number" && x.score >= 0 && x.score <= 100));
    if (failed || incomplete || unconfirmed || badScore) {
      assert.equal(res.value, null);
      assert.ok(res.message, "계산하지 않은 사유를 준다");
      if (failed) assert.equal(res.reason, "failed_item");
      return;
    }
    const w = items.reduce((n, x) => n + x.maxScore, 0);
    const s = items.reduce((n, x) => n + (x.status === "empty" ? 0 : x.score) * x.maxScore, 0);
    assert.equal(res.value, s / w);
    assert.ok(res.value >= 0 && res.value <= 100, "100점 기준 가중 평균이다(원본 배점으로 환산하지 않는다)");
  });
  assert.equal(S.compositeScore([]).value, null);
  assert.equal(S.compositeScore([{ status: "done", score: 80, maxScore: 25, maxScoreConfirmed: true }, { status: "empty", score: null, maxScore: 25, maxScoreConfirmed: true }]).value, 40);
  assert.equal(S.compositeScore([{ status: "done", score: 80, maxScore: 25, maxScoreConfirmed: false }]).reason, "unconfirmed_max");
});

// ───────────────────────── 6.11·6.12·6.13 기록 분류·집계 (Property 15·18) ─────────────────────────

function genHistory(r) {
  const groups = Array.from({ length: int(r, 0, 4) }, (_, gi) => {
    const size = int(r, 1, 4);
    const layout = Array.from({ length: size }, (_, k) => ({ itemId: "q:" + gi + ":" + k, label: "제" + (k + 1) + "문", maxScore: 25, maxScoreConfirmed: r() < 0.7, empty: r() < 0.2 }));
    return { gid: "g" + gi, layout, saved: layout.filter((x) => !x.empty && r() < 0.8) };
  });
  const list = [];
  let id = 1;
  for (let i = int(r, 0, 4); i > 0; i--) list.push({ id: id++, date: "2026-01-0" + int(r, 1, 9), subject: pick(r, ["노동법", "민사소송법"]), score: int(r, 0, 100) }); // 기존 기록
  for (const g of groups) for (const it of g.saved) list.push({ id: id++, date: "2026-02-01", subject: "노동법", score: int(r, 0, 100), attempt: { v: 1, kind: "regular", groupId: g.gid, itemId: it.itemId, status: "done", groupItems: g.layout } });
  for (let i = int(r, 0, 4); i > 0; i--) list.push({ id: id++, date: "2026-03-01", subject: "노동법", score: int(r, 0, 100), attempt: { v: 1, kind: pick(r, ["question", "part"]), scope: { questionId: "x" } } });
  // 섞는다(기록 순서와 무관해야 한다)
  for (let i = list.length - 1; i > 0; i--) { const k = int(r, 0, i); [list[i], list[k]] = [list[k], list[i]]; }
  return { list, groups };
}

// Feature: study-library-phase2-1, Property 15: 회차 묶음은 한 번으로 세고 연습은 정규 통계에 섞이지 않는다
test("Property 15: 정규 응시 수 = 서로 다른 묶음 수 + 분류 없는 기존 기록 수, 연습 기록은 정규 통계에 없고, 기록이 빠진 묶음은 '일부 실패'다", () => {
  forAll("Property 15", genHistory, ({ list, groups }) => {
    const st = CORE.regularStats(list);
    const legacy = list.filter((h) => !h.attempt).length;
    const gids = new Set(list.filter((h) => h.attempt && h.attempt.kind === "regular").map((h) => h.attempt.groupId));
    assert.equal(st.count, gids.size + legacy);
    assert.equal(st.practice, list.filter((h) => h.attempt && h.attempt.kind !== "regular").length);
    assert.ok(st.entries.every((e) => e.type === "legacy" || e.type === "group"), "연습 기록은 정규 통계 입력에 없다");
    const gr = CORE.groupRecords(list);
    for (const g of groups) {
      if (!g.saved.length) continue;
      const found = gr.groups.find((x) => x.groupId === g.gid);
      const missing = g.layout.some((x) => !x.empty && !g.saved.includes(x));
      assert.equal(found.status, missing ? "partial" : "done");
      assert.equal(found.items.length, g.layout.length);
    }
    assert.equal(st.partial, gr.groups.filter((g) => g.status === "partial").length);
  });
  // 분류 없는 기존 기록·직접 입력 기록은 기존대로 1건씩, 묶음 id 없는 정규 기록도 기존 기록처럼 센다
  same(["legacy", "legacy", "question", "part", "regular"].map((k, i) => CORE.attemptKindOf([{}, { attempt: { kind: "regular" } }, { attempt: { kind: "question" } }, { attempt: { kind: "part" } }, { attempt: { kind: "regular", groupId: "g" } }][i])), ["legacy", "legacy", "question", "part", "regular"]);
});

// Feature: study-library-phase2-1, Property 18: 자료를 고치거나 지워도 과거 기록은 그대로다
test("Property 18: 집계는 기록을 바꾸지 않고, 이후 자료(문항) 수정·삭제가 저장된 기록의 문제·채점 기준·답안·결과를 바꾸지 않는다", () => {
  forAll("Property 18", (r) => ({ h: genHistory(r), edits: Array.from({ length: int(r, 1, 5) }, () => pick(r, ["edit", "delete", "rubric"])) }), ({ h, edits }) => {
    const db = { questions: [{ id: "x", question: "원래 문제", rubric: "원래 기준" }], history: h.list.map((x) => Object.assign({ question: "기록 문제", rubric: "기록 기준", fullAnswer: "답안", feedback: { score: x.score } }, x)) };
    const snap = j(db.history);
    CORE.regularStats(db.history); CORE.groupRecords(db.history); db.history.forEach((x) => CORE.attemptKindOf(x));
    for (const e of edits) {
      if (e === "edit") db.questions[0] && (db.questions[0].question += " 수정");
      if (e === "rubric") db.questions[0] && (db.questions[0].rubric = "새 기준");
      if (e === "delete") db.questions = [];
    }
    same(db.history, snap);
  });
});

test("다른 기기 기록 요약: 응시 종류가 있으면 분류만 남겨 정규·연습을 나눠 세고, 없으면 기존 요약 모양 그대로다", () => {
  const plain = SPLIT.mergeHistory([], [], [{ id: 5, attemptId: "rec_5", date: "2026-01-01", subject: "s", score: 1, rev: 1, kind: null, status: "done" }]);
  same(Object.keys(plain[0]), ["id", "attemptId", "date", "subject", "score", "summaryOnly"]);
  const tagged = SPLIT.mergeHistory([], [], [
    { id: 6, attemptId: "rec_6", date: "2026-01-01", subject: "s", score: 70, rev: 1, kind: "regular", status: "done", groupId: "g9" },
    { id: 7, attemptId: "rec_7", date: "2026-01-01", subject: "s", score: 60, rev: 1, kind: "regular", status: "done", groupId: "g9" },
    { id: 8, attemptId: "rec_8", date: "2026-01-01", subject: "s", score: 50, rev: 1, kind: "question", status: "done" },
  ]);
  same(tagged[0].attempt, { kind: "regular", status: "done", groupId: "g9" });
  const st = CORE.regularStats(tagged);
  same([st.count, st.practice], [1, 1], "다른 기기의 회차 묶음도 1회, 연습은 따로");
  same(CORE.groupRecords(tagged).groups[0].status, "unknown", "묶음 구성을 모르면 완료·일부 실패를 단정하지 않는다");
  assert.equal(st.entries[0].score, null, "구성을 모르면 종합 참고 점수를 계산하지 않는다");
});

// ───────────────────────── app.js 연결(소스 구조) ─────────────────────────

const noComment = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const APP = SRC("app.js");
const body = (name) => {
  const a = APP.indexOf(name);
  assert.ok(a >= 0, "app.js에 없음: " + name);
  const b = APP.indexOf("\n    function ", a + 10);
  const c = APP.indexOf("\n    async function ", a + 10);
  const end = [b, c].filter((x) => x > 0).reduce((m, x) => Math.min(m, x), APP.length);
  return noComment(APP.slice(a, end));
};

test("app.js 연결: 회차 전체 응시는 문항마다 순서대로 채점하고, 요청 전에 '채점 중'을 저장하며, 이미 있는 기록·완료 문항은 다시 채점하지 않는다", () => {
  const submit = body("async function performSubmitExam()");
  assert.ok(submit.indexOf("submitRoundExam()") >= 0 && submit.indexOf("submitRoundExam()") < submit.indexOf("if (pendingExamSave)"), "여러 문항 세션은 한 문항 제출 경로로 가지 않는다");
  const run = body("async function runRoundGrading(");
  const iExisting = run.indexOf("findRoundRecord(s.groupId, id)");
  const iStart = run.indexOf("{ type: 'start' }");
  const iSaveBefore = run.indexOf("await saveExamSessionNow()", iStart);
  const iGrade = run.indexOf("gradeRoundItem(it)");
  assert.ok(iExisting > 0 && iExisting < iStart && iStart < iSaveBefore && iSaveBefore < iGrade, "기록 확인 → 채점 중 저장 → 요청 순서");
  assert.ok(run.indexOf(".toSave") > 0 && run.indexOf(".toSave") < iGrade, "저장 대기 결과를 먼저 요청 없이 저장한다");
  assert.ok(/if \(!s \|\| !s\.grading \|\| roundGradingBusy\) return;/.test(run), "중복 실행 방지");
  assert.ok(run.includes("gen === authGuard.generation"), "계정이 바뀌면 멈춘다");
  const persist = body("async function persistRoundRecord(");
  assert.ok(persist.includes("EXAM_SESSION.planResave(") && persist.includes("EXAM_SESSION.resavePending("), "계정·동기화·중복 판단은 기존 다시 저장과 같다");
  assert.ok(!persist.includes("gradeAnswerViaServer"), "저장 경로는 채점하지 않는다");
  const finish = body("function finishRoundGrading(");
  assert.ok(/groupStatus\(s\.grading\) === 'done'[\s\S]*clearExamSessionAfterRecorded\(\)/.test(finish), "모두 저장 확인된 뒤에만 임시 세션을 정리한다");
  const sub = body("async function submitRoundExam(");
  assert.ok(sub.includes("checkRequestLimits({ answer: ans") && sub.indexOf("checkRequestLimits") < sub.indexOf("createGradingGroup"), "답안 길이를 묶음 만들기 전에 잰다");
  assert.ok(sub.includes("unanswered.forEach") && sub.includes("customConfirm('미작성 문항: '"), "미작성 문항은 확인 뒤에만 미작성으로 둔다");
});

test("app.js 연결: 종합 참고 점수는 강사 점수와 구분되는 이름이고 등급을 붙이지 않으며, 계산하지 않으면 사유를 보인다", () => {
  const panel = body("function renderRoundPanel(");
  assert.ok(panel.includes("EXAM_SESSION.compositeScore(view.items)"));
  assert.ok(panel.includes("종합 참고 점수") && panel.includes("강사 채점 점수가 아니며 등급을 붙이지 않습니다"));
  assert.ok(!/gradeLetterFromScore|parseExamGradeLetter/.test(panel), "새 등급을 붙이지 않는다");
  assert.ok(panel.includes("comp.message"), "계산하지 않은 사유");
  assert.ok(panel.includes("viewHistory(${Number(it.recordId)})"), "문항 결과는 기존 결과 화면(빨간펜 포함)으로 연다");
});

test("app.js 연결: 범위·방식·시간 — 회차·물음 응시는 범위 구성 함수로 만들고, 쪽수는 시간과 따로이며, 정규 응시는 종료 예정 시각으로 센다", () => {
  const scoped = body("function startScopedExam(");
  assert.ok(scoped.includes("ADP.composeForScope(db, t.scope, examMaterialSelection(t.q)"), "범위별 채점 자료(5단계)를 그대로 쓴다");
  assert.ok(/if \(blocked\.length\) \{[^\n]*return; \}/.test(scoped), "하나라도 막히면 시작하지 않는다");
  assert.ok(scoped.indexOf("window.confirm(") < scoped.indexOf("openExamSession("), "공통 지문 확인은 세션 생성 전");
  assert.ok(!/Math\.floor\(time \/ 5\)/.test(APP), "답안지 쪽수를 시험시간에서 계산하지 않는다");
  const tick = body("function examTimerTick(");
  assert.ok(tick.includes("EXAM_SESSION.remainingSeconds(s, Date.now())") && !tick.includes("examState.seconds--"), "남은 시간은 세션의 종료 예정 시각으로");
  assert.ok(/s\.items\.length > 1\) \{\s*examState\.locked = true;/.test(tick), "정규 응시는 시간이 끝나면 편집을 잠근다(자동 제출 안 함)");
  const start = noComment(APP.slice(APP.indexOf("function startExam()"), APP.indexOf("function enterExamRoom(")));
  assert.ok(start.indexOf("startScopedExam(") < start.indexOf("window.confirm("), "범위 응시는 기존 한 문항 경로를 지나지 않는다");
  assert.ok(start.includes("examAttemptMeta('question', selQ, null, libraryCompose)"), "학습자료실 문항은 문항별 연습으로 분류한다");
  const perf = body("async function performSubmitExam()");
  assert.ok(perf.includes("if (examState.attempt) record.attempt ="), "직접 입력 문제 기록은 기존 모양 그대로(분류 없음)");
});

test("배포 파일: 6단계 화면 요소·캐시 버전·테스트 등록", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  for (const id of ["exam-scope-select", "exam-mode", "exam-pause-btn", "exam-item-tabs", "exam-round-panel", "loading-progress", "total-exams-sub"]) assert.ok(html.includes('id="' + id + '"'), id);
  assert.ok(/<input type="number" id="exam-time"/.test(html), "시험시간을 직접 입력한다");
  for (const f of ["rubric-verify", "study-core", "storage-split"]) assert.ok(html.includes("js/" + f + ".js?v=20261230a"), f);
  // 7단계(UI/UX)에서 exam-session·app을 20261231a로, 7단계 보완에서 app을 20261231b로 올렸다.
  assert.ok(html.includes("js/exam-session.js?v=20261231a"), "exam-session");
  assert.ok(html.includes("js/app.js?v=20261231d"), "app");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.scripts.test.includes("scripts/phase2-1-round.test.mjs"));
  assert.doesNotMatch(SRC("exam-session.js"), /document\.|fetch\(|XMLHttpRequest/, "세션 모듈은 화면·요청을 모른다(저장소 io는 주입)");
});
