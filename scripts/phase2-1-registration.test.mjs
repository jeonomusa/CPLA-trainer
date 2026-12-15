/**
 * Phase 2.1 2B — 중복 등록 방지(작업 2.5·2.6, Property 10)와 재추출 병합(작업 2.7·2.8, Property 11)
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll, int, rng, text } from "./helpers/prop.mjs";

function loadCore() {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL("../js/study-core.js", import.meta.url), "utf8"), sandbox, { filename: "study-core.js" });
  return sandbox.window.CPLAStudyCore;
}
const CORE = loadCore();

// idOverride: 결정적 회귀 테스트가 fixture id를 직접 지정할 때만 쓴다(기본은 기존과 같은 Math.random id).
function question(no, hash, text1, text2, idOverride) {
  return {
    id: idOverride != null ? idOverride : "lib_r1_q" + no + "_" + Math.random().toString(36).slice(2),
    sourceMaterialId: "mat_" + hash,
    sourceRoundId: "r1",
    sourceQuestionNo: no,
    question: text1,
    rubric: text2,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}
const MATERIALS = [{ materialId: "mat_h1", fileHash: "h1" }];
const ROUNDS = [{ roundId: "r1", roundNo: 1 }];

// 배열 한 개의 진단 값: realm/프로토타입·추가 속성·요소 타입·코드 포인트(deepStrictEqual이 보는 속성들)
function arrayDiag(a) {
  return {
    protoIsTestArrayPrototype: Object.getPrototypeOf(a) === Array.prototype,
    isArray: Array.isArray(a),
    elementTypes: a.map((x) => typeof x),
    ownPropertyNames: Object.getOwnPropertyNames(a),
    codePoints: a.map((x) => (typeof x === "string" ? Array.from(x, (c) => c.codePointAt(0)) : null)),
  };
}

// 두 id 배열을 deepEqual로 비교하고, 실패하면 진단을 메시지(=스택 헤더)에 넣어 다시 던진다.
function assertSameIds(ids, firstIds, message) {
  try {
    // study-core.js는 vm 컨텍스트(별도 realm)에서 돌아 slice/map이 vm realm 배열을 돌려줄 수 있다.
    // deepStrictEqual은 프로토타입까지 비교하므로, 내용 비교는 테스트 realm 배열로 복사해서 한다.
    assert.deepEqual(Array.from(ids), Array.from(firstIds), message);
  } catch (e) {
    const diag = {
      ids: arrayDiag(ids),
      firstIds: arrayDiag(firstIds),
      sameObject: ids === firstIds,
      firstElementStrictEqual: ids[0] === firstIds[0],
      jsonEqual: JSON.stringify(ids) === JSON.stringify(firstIds),
    };
    throw new assert.AssertionError({
      message: String(e.message) + " | 배열진단 " + JSON.stringify(diag),
      actual: e.actual,
      expected: e.expected,
      operator: e.operator,
    });
  }
}

// 같은 회차(문항 번호들)를 passes번 등록한다. freshIdsByPass[pass][i]가 그 pass의 i번째 문항 fixture id다.
function registerPasses(questionNos, freshIdsByPass, texts) {
  let questions = [];
  const idsByPass = [];
  freshIdsByPass.forEach((freshIds, pass) => {
    const fresh = questionNos.map((no, i) => question(no, "h1", texts[pass % texts.length], texts[(pass + 1) % texts.length], freshIds[i]));
    questions = CORE.mergeRegisteredQuestions(questions, fresh, MATERIALS, ROUNDS, 1, "h1");
    idsByPass.push(questions.map((q) => q.id).sort());
  });
  return { questions, idsByPass };
}

// Feature: study-library-phase2-1, Property 10: 같은 회차를 여러 번 저장해도 문항은 늘지 않는다
test("Property 10: 같은 회차를 여러 번 저장해도 문항은 늘지 않는다", () => {
  const runs = forAll(
    "Property 10",
    (r) => ({
      questionNos: Array.from({ length: int(r, 1, 4) }, (_, i) => i + 1),
      repeats: int(r, 1, 5),
      texts: Array.from({ length: int(r, 1, 5) }, () => text(r, { max: 50 })),
    }),
    ({ questionNos, repeats, texts }) => {
      let questions = [];
      let firstIds = null;
      const freshIdsByPass = []; // 실패 재현용: fixture id의 random 부분은 시드로 고정되지 않으므로 값을 남긴다
      for (let pass = 0; pass < repeats; pass++) {
        const fresh = questionNos.map((no) => question(no, "h1", texts[pass % texts.length], texts[(pass + 1) % texts.length]));
        freshIdsByPass.push(fresh.map((q) => q.id));
        questions = CORE.mergeRegisteredQuestions(questions, fresh, MATERIALS, ROUNDS, 1, "h1");
        const ids = questions.map((q) => q.id).sort();
        const diag = () => " | 재현정보 " + JSON.stringify({ pass, questionNos, repeats, firstIds, ids, freshIdsByPass });
        if (firstIds == null) firstIds = ids;
        else assertSameIds(ids, firstIds, "문항 id가 재저장 후에도 같아야 한다" + diag());
        assert.equal(questions.length, questionNos.length, "문항 수는 늘지 않아야 한다" + diag());
      }
    },
  );
  assert.ok(runs >= 100);
});

// 회귀: Math.random 대신 시드 rng로 id 모양(길이 1~14자, 0-9a-z)을 바꿔 가며 id 유지·문항 수 불변을 결정적으로 확인한다.
test("Property 10 회귀: id 모양(길이·문자)이 달라도 재등록 후 id와 문항 수가 같다(결정적, 2000건)", () => {
  const r = rng(0x10c0de);
  const CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";
  const randId = (no) => {
    let s = "";
    for (let n = int(r, 1, 14); n > 0; n--) s += CHARS[int(r, 0, 35)];
    return r() < 0.5 ? "lib_r1_q" + no + "_" + s : s;
  };
  for (let c = 0; c < 2000; c++) {
    const questionNos = Array.from({ length: int(r, 1, 3) }, (_, i) => i + 1);
    const passes = int(r, 2, 5);
    const freshIdsByPass = Array.from({ length: passes }, () => questionNos.map(randId));
    const { idsByPass } = registerPasses(questionNos, freshIdsByPass, ["가", "b", "!a_?Z(:"]);
    const ctx = " | case " + c + " " + JSON.stringify({ questionNos, freshIdsByPass });
    idsByPass.forEach((ids, pass) => {
      assert.equal(ids.length, questionNos.length, "문항 수 불변" + ctx);
      assertSameIds(ids, idsByPass[0], "id 불변 pass " + pass + ctx);
    });
  }
});

// 회귀: 2.32 전체 실행에서 실패한 입력({questionNos:[1], repeats:2, texts:['!a_?Z(:']}, id 쌍 lwzamrvlt6/sn5bthn0lvq)를 그대로 재생한다.
test("Property 10 회귀: 실패 재현정보의 고정 입력을 그대로 재생해도 id가 유지된다", () => {
  const { questions, idsByPass } = registerPasses(
    [1],
    [["lib_r1_q1_lwzamrvlt6"], ["lib_r1_q1_sn5bthn0lvq"]],
    ["!a_?Z(:"],
  );
  assert.equal(questions.length, 1);
  assertSameIds(idsByPass[1], idsByPass[0], "고정 입력 재생");
  assert.deepEqual(Array.from(idsByPass[1]), ["lib_r1_q1_lwzamrvlt6"]);
});

test("findDuplicateQuestion: 파일 해시가 다르면 같은 회차·문항 번호여도 중복이 아니다", () => {
  const a = question(1, "h1", "q", "a");
  const found = CORE.findDuplicateQuestion([a], MATERIALS, ROUNDS, { fileHash: "h2", roundNo: 1, questionNo: 1 });
  assert.equal(found, null);
});

// Feature: study-library-phase2-1, Property 11: 재추출 결과를 합쳐도 사용자 수정은 유지된다
test("Property 11: 재추출 결과를 합쳐도 사용자 수정은 유지된다", () => {
  const FIELDS = ["question", "modelAnswer", "instructorFeedback", "gradingRubric"];
  const runs = forAll(
    "Property 11",
    (r) => {
      const no = int(r, 1, 3);
      const base = { questionNo: no, question: text(r, { max: 40 }), modelAnswer: text(r, { max: 40 }), instructorFeedback: text(r, { max: 40 }), gradingRubric: text(r, { max: 40 }) };
      const editedFields = FIELDS.filter(() => r() < 0.5);
      const prior = { ...base };
      editedFields.forEach((f) => { prior[f] = text(r, { max: 40 }); });
      prior.editedFields = editedFields;
      prior.edited = editedFields.length > 0;
      const fresh = { questionNo: no, question: text(r, { max: 40 }), modelAnswer: text(r, { max: 40 }), instructorFeedback: text(r, { max: 40 }), gradingRubric: text(r, { max: 40 }) };
      return { prior, fresh, editedFields };
    },
    ({ prior, fresh, editedFields }) => {
      const priorSnapshot = JSON.parse(JSON.stringify(prior));
      const freshSnapshot = JSON.parse(JSON.stringify(fresh));
      const merged = CORE.mergeReextraction([prior], [fresh])[0];
      FIELDS.forEach((f) => {
        if (editedFields.includes(f)) assert.equal(merged[f], prior[f], "고친 필드는 고친 값을 유지해야 한다: " + f);
        else assert.equal(merged[f], fresh[f], "고치지 않은 필드는 새 값을 받아야 한다: " + f);
      });
      // 병합 전의 입력은 바뀌지 않는다.
      assert.deepEqual(prior, priorSnapshot);
      assert.deepEqual(fresh, freshSnapshot);
    },
  );
  assert.ok(runs >= 100);
});

test("mergeReextraction: 이전 초안에 없던 새 문항은 그대로 추가된다", () => {
  const merged = CORE.mergeReextraction([], [{ questionNo: 1, question: "q", modelAnswer: "m" }]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].question, "q");
});
