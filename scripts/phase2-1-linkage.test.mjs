/**
 * Phase 2.1 작업 2.25 — 공통 지문·문항 전용 배점표·수정 자료의 응시·채점 연결 (요구 8.8~8.13, 7.1, 7.2, 4.3, 4.4)
 * 등록(study-library.js registerRound → buildRegistrationPayload) → 저장(db.questions/studyRounds) → 응시 시작(어댑터) → 채점 요청 본문을
 * 실제 코드 경로로 확인한다. js/app.js 는 DOM 에 묶여 있어 vm 으로 구동하지 않고, 연결 지점만 소스 구조로 확인한다.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll, int } from "./helpers/prop.mjs";

const read = (f) => readFileSync(new URL("../js/" + f, import.meta.url), "utf8");

function loadAll() {
  const sandbox = { window: {}, console, setTimeout, document: { getElementById: () => null } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["rubric-verify.js", "study-core.js", "study-adapter.js", "exam-session.js", "study-library.js"]) {
    vm.runInContext(read(f), sandbox, { filename: f });
  }
  const w = sandbox.window;
  return { w, CORE: w.CPLAStudyCore, ADAPTER: w.CPLAStudyAdapter, LIB: w.CPLAStudyLibrary, SESSION: w.CPLAExamSession };
}
const { w: WIN, CORE, ADAPTER, LIB, SESSION } = loadAll();
assert.ok(SESSION && SESSION.createSession, "exam-session.js 를 불러오지 못했습니다");

const COMMON = "【공통 사례】 갑 회사는 근로자 을을 징계해고하였다. 을은 부당해고라고 주장한다.";
const Q1 = "제1문 (40점) 징계해고의 정당성을 논하시오.";
const Q2 = "제2문 (30점) 부당해고 구제절차를 논하시오.";

/** 검토 화면(S.review)과 같은 모양의 입력. 문항 목록과 공통 지문 구간을 받는다. */
function makeReview(o) {
  const questions = o.questions || [{ questionNo: 1, question: Q1, modelAnswer: "모범답안 1", originalQuestion: Q1, originalModelAnswer: "모범답안 1" }];
  const doc = o.commonText ? o.commonText + "\n\n" + questions.map((q) => q.question).join("\n\n") : questions.map((q) => q.question).join("\n\n");
  const segments = [];
  if (o.commonText) segments.push({ type: "other", start: 0, end: o.commonText.length, page: 1, chars: o.commonText.length });
  (o.segmentQuestionNos || questions.map((q) => q.questionNo)).forEach((no, i) => segments.push({ type: "question", questionNo: no, start: 1000 + i, end: 1001 + i, page: 1, chars: 1 }));
  return {
    roundId: "r1",
    materialId: "m1",
    material: { subject: "노동법", title: "T", fileName: "t.pdf" },
    roundMeta: { roundNo: 1, title: "1회", startPage: 1, endPage: 5 },
    drafts: {
      shared: { instructorFeedback: o.feedback || "", originalInstructorFeedback: o.feedback || "", gradingRubric: o.sharedTable || "", originalGradingRubric: o.sharedTable || "" },
      questions,
    },
    scoreVerify: null,
    visuals: [],
    segments,
    documentText: doc,
    otherAssignments: {},
    warnings: [],
    aiUsage: { detectRounds: 0, boundaries: 0, visual: 0, rubric: 0 },
    step4: { include: questions.map(() => true), selection: { modelAnswer: true, instructorFeedback: true, gradingRubric: true } },
    approved: false,
  };
}

function freshDb() {
  return { questions: [], studyRounds: [], studyMaterials: [{ materialId: "m1", fileHash: "h1", title: "T", rounds: [{ roundId: "r1" }] }] };
}

/** 실제 registerRound 를 돌려 db 에 저장한다. */
async function register(review, db) {
  WIN.getAppDB = () => db;
  WIN.saveAppDB = () => {};
  WIN.CPLAStudyStore = { saveSession: async () => {}, getPdf: async () => null };
  LIB.render(); // 내부 모듈 참조(CORE 등)를 연결한다. 목록 DOM 이 없어 바로 돌아온다.
  LIB._state.review = review;
  LIB._state.wizard = { step: 4 };
  await LIB.registerRound();
  return db;
}

const roundOf = (db) => db.studyRounds[0];

/** 응시 시작이 하는 일(app.js startExam)과 같은 호출: 어댑터가 문제 문자열과 채점 자료를 만든다. */
function startExamLike(db, qIndex, opts) {
  const q = db.questions[qIndex];
  const round = roundOf(db);
  const qc = ADAPTER.composeQuestionText(q, round, q.question, { questions: db.questions, ...(opts || {}) });
  const rubric = ADAPTER.composeForQuestion(q, round, ADAPTER.defaultSelection(q));
  const examState = { question: qc.text, rubric: rubric.text };
  return { q, round, qc, rubric, examState, request: { question: examState.question, rubric: examState.rubric } };
}

// ------------------------------------------------------------------ (1) 공통 지문

test("(1) 적용 문항이 확정되면(회차에 문항 1개) 공통 지문이 응시 화면과 채점 요청 question 에 같은 문자열로 붙는다", async () => {
  const db = await register(makeReview({ commonText: COMMON }), freshDb());
  assert.equal(roundOf(db).commonText, COMMON, "등록이 회차 레코드에 commonText 를 저장해야 한다");
  const s = startExamLike(db, 0);
  assert.equal(s.qc.status, "applied");
  assert.equal(s.qc.text, COMMON + ADAPTER.COMMON_SEPARATOR + Q1);
  assert.equal(s.examState.question, s.request.question, "응시 화면과 채점 요청이 같은 문자열이어야 한다");
  assert.ok(s.request.question.startsWith(COMMON));
  // 저장된 시험 세션의 시작 스냅샷에도 합성본이 들어간다(2.14·2.22).
  const session = SESSION.createSession({ uid: null, startedAt: 1, totalSeconds: 60, items: [{ subject: "노동법", question: s.examState.question, rubric: s.examState.rubric, time: 1 }] });
  assert.equal(session.items[0].question, s.qc.text);
});

test("(1) 적용 문항이 불명확하면(회차에 문항 2개) 확인 없이는 붙지 않고, 확인하면 붙으며, 거절하면 붙지 않는다", async () => {
  const two = [
    { questionNo: 1, question: Q1, modelAnswer: "a1", originalQuestion: Q1, originalModelAnswer: "a1" },
    { questionNo: 2, question: Q2, modelAnswer: "a2", originalQuestion: Q2, originalModelAnswer: "a2" },
  ];
  const db = await register(makeReview({ commonText: COMMON, questions: two }), freshDb());
  assert.equal(db.questions.length, 2);

  const unconfirmed = startExamLike(db, 0);
  assert.equal(unconfirmed.qc.status, "needs_confirm");
  assert.equal(unconfirmed.qc.needsConfirm, true);
  assert.equal(unconfirmed.qc.text, Q1, "확인 없이는 공통 지문을 붙이지 않는다");

  const yes = startExamLike(db, 0, { confirmCommon: true });
  assert.equal(yes.qc.text, COMMON + ADAPTER.COMMON_SEPARATOR + Q1);
  assert.equal(yes.examState.question, yes.request.question);

  const no = startExamLike(db, 0, { confirmCommon: false });
  assert.equal(no.qc.status, "declined");
  assert.equal(no.qc.text, Q1);

  // 확인 결과는 회차 레코드에 저장하지 않는다.
  assert.equal(roundOf(db).commonText, COMMON);
  assert.ok(!("commonConfirmed" in roundOf(db)) && !JSON.stringify(roundOf(db)).includes("confirm"));
});

test("(1) 등록한 문항이 1개여도 원문 구간에 문제가 둘 이상이면 소속을 확정하지 않는다", async () => {
  const one = [{ questionNo: 1, question: Q1, modelAnswer: "a1", originalQuestion: Q1, originalModelAnswer: "a1" }];
  const db = await register(makeReview({ commonText: COMMON, questions: one, segmentQuestionNos: [1, 2] }), freshDb());
  assert.equal(db.questions.length, 1);
  assert.equal(startExamLike(db, 0).qc.status, "needs_confirm");
});

test("(1) 문제 본문에 같은 지문이 이미 있으면(공백 정규화 후) 다시 붙이지 않는다", async () => {
  const withCommon = "【공통   사례】 갑 회사는 근로자 을을\n징계해고하였다.   을은 부당해고라고 주장한다.\n" + Q1;
  const review = makeReview({ commonText: COMMON, questions: [{ questionNo: 1, question: withCommon, modelAnswer: "a", originalQuestion: withCommon, originalModelAnswer: "a" }] });
  const db = await register(review, freshDb());
  const s = startExamLike(db, 0);
  assert.equal(s.qc.status, "duplicate");
  assert.equal(s.qc.text, withCommon);
  assert.equal(s.qc.attached, false);
  // 확인 요청도 하지 않는다(붙일 일이 없으므로).
  const two = startExamLike(db, 0, { confirmCommon: true });
  assert.equal(two.qc.text, withCommon);
});

test("(1) 공통 지문이 없는 문항·직접 입력 문제는 기존과 같다(문자열이 그대로)", async () => {
  const db = await register(makeReview({}), freshDb());
  assert.equal(roundOf(db).commonText, undefined);
  const s = startExamLike(db, 0);
  assert.equal(s.qc.status, "none");
  assert.equal(s.qc.text, Q1);
  // 학습자료실과 연결되지 않은 문제
  const legacy = ADAPTER.composeQuestionText({ id: "x", question: "직접 입력" }, { commonText: COMMON }, "직접 입력", { questions: [] });
  assert.equal(legacy.text, "직접 입력");
  assert.equal(legacy.status, "none");
  forAll(
    "공통 지문 없음",
    (r) => ({ base: "가나 다\n" + "x".repeat(int(r, 0, 9000)), roundText: r() < 0.5 ? undefined : "   " }),
    ({ base, roundText }) => {
      const out = ADAPTER.composeQuestionText({ id: "q", sourceMaterialId: "m1", sourceRoundId: "r1" }, { commonText: roundText }, base, { questions: [] });
      assert.equal(out.text, base);
      assert.equal(out.exceeded, false, "공통 지문이 없으면 기존 한도 처리(서버)에 맡기고 어댑터는 막지 않는다");
      assert.equal(out.redpenLimited, false);
    },
    { runs: 50 },
  );
});

test("(1) 합성 문제가 8,000자를 넘으면 자르지 않고 막는다. 정확히 8,000자는 허용한다", () => {
  const q = { id: "q", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1 };
  const sep = ADAPTER.COMMON_SEPARATOR.length;
  const common = "가".repeat(3000);
  const mk = (total) => ADAPTER.composeQuestionText(q, { commonText: common }, "나".repeat(total - common.length - sep), { questions: [q] });
  const over = mk(8001);
  assert.equal(over.exceeded, true);
  assert.equal(over.text.length, 8001, "지문과 본문을 자르지 않는다");
  assert.ok(over.text.startsWith(common) && over.text.endsWith("나"));
  assert.match(over.message, /8,000자/);
  const edge = mk(8000);
  assert.equal(edge.exceeded, false);
  assert.equal(edge.text.length, 8000);
});

test("(1) 합성 문제가 6,000자 초과 8,000자 이하이면 채점은 진행하고 빨간펜 첨삭만 제한하며 사유를 준다", () => {
  const q = { id: "q", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1 };
  const sep = ADAPTER.COMMON_SEPARATOR.length;
  const common = "가".repeat(2500);
  const mk = (total) => ADAPTER.composeQuestionText(q, { commonText: common }, "나".repeat(total - common.length - sep), { questions: [q] });
  for (const total of [6001, 7000, 8000]) {
    const r = mk(total);
    assert.equal(r.exceeded, false, total + "자: 응시·채점은 막지 않는다");
    assert.equal(r.attached, true);
    assert.equal(r.redpenLimited, true, total + "자: 첨삭만 제한한다");
    assert.match(r.redpenMessage, /6,000자/);
    assert.equal(r.text.length, total);
  }
  const edge = mk(6000);
  assert.equal(edge.redpenLimited, false);
  assert.equal(edge.redpenMessage, "");
});

test("(1) app.js 연결: 문제 문자열은 startExam 한 곳에서만 합성하고, 응시 화면·세션·채점 요청이 같은 examState.question 을 쓴다", () => {
  const app = read("app.js");
  const startAt = app.indexOf("function startExam()");
  const endAt = app.indexOf("function enterExamRoom(");
  assert.ok(startAt > 0 && endAt > startAt);
  const startBody = app.slice(startAt, endAt);
  const total = (app.match(/composeQuestionText\(/g) || []).length;
  const inStart = (startBody.match(/composeQuestionText\(/g) || []).length;
  assert.ok(inStart >= 1 && inStart === total, "합성은 startExam 안에서만 호출한다");
  assert.match(startBody, /examState = \{ subject: sub, question: finalQuestion,/);
  assert.match(startBody, /if \(qc\.exceeded\) \{ showMsg\(qc\.message\); return; \}/, "8,000자 초과는 응시 시작 전에 막는다");
  // 응시 화면과 세션 스냅샷
  assert.match(app, /room-q-full'\)\.textContent = examState\.question/);
  assert.match(app, /items: \[\{\s*subject: examState\.subject,\s*question: examState\.question,/);
  // 채점 요청
  const submitAt = app.indexOf("async function performSubmitExam()");
  const grade = app.slice(app.indexOf("gradeAnswerViaServer({", submitAt));
  assert.match(grade.slice(0, 300), /question: examState\.question,/);
  assert.match(grade.slice(0, 300), /rubric: examState\.rubric,/);
});

// ------------------------------------------------------------------ 작업 2.28 확인 취소 = 시작 중단

test("2.28 확인창 문구: 포함해 시작 / 시작하지 않음이 분명하고, 지문 전체는 넣지 않고 글자 수만 알린다", () => {
  const long = "가".repeat(1234);
  const msg = ADAPTER.commonConfirmMessage({ commonText: " " + long + " " });
  assert.match(msg, /공통 지문\(1,234자\)을 이 문제에 포함해 시작할까요\?/);
  assert.match(msg, /\[확인\] 공통 지문을 포함해 시험을 시작/);
  assert.match(msg, /\[취소\] 시험을 시작하지 않습니다/);
  assert.ok(!msg.includes("가가가"), "지문 본문을 확인창에 넣지 않는다");
  assert.doesNotMatch(msg, /붙이지 않고 시작/);
});

test("2.28 소속 불명확하면 확인 필요, 확정되면(문항 1개뿐) 확인 없이 붙인다. 확인 결과는 회차 레코드를 바꾸지 않는다", async () => {
  const two = await register(makeReview({ commonText: COMMON, questions: [
    { questionNo: 1, question: Q1, modelAnswer: "a", originalQuestion: Q1, originalModelAnswer: "a" },
    { questionNo: 2, question: Q2, modelAnswer: "b", originalQuestion: Q2, originalModelAnswer: "b" }] }), freshDb());
  const before = JSON.stringify(two.studyRounds) + JSON.stringify(two.questions);
  assert.equal(startExamLike(two, 0).qc.needsConfirm, true);
  assert.equal(startExamLike(two, 0, { confirmCommon: true }).qc.attached, true);
  assert.equal(JSON.stringify(two.studyRounds) + JSON.stringify(two.questions), before);

  const one = await register(makeReview({ commonText: COMMON }), freshDb());
  const s = startExamLike(one, 0);
  assert.equal(s.qc.needsConfirm, false);
  assert.equal(s.qc.attached, true);
});

test("2.28 app.js: 확인 [취소]는 return 으로 시작을 중단하고, 확인은 examState·세션·타이머 생성보다 앞에 있다", () => {
  const app = read("app.js");
  const startAt = app.indexOf("function startExam()");
  const body = app.slice(startAt, app.indexOf("function enterExamRoom("));
  const confirmAt = body.indexOf("window.confirm(");
  assert.ok(confirmAt > 0);
  assert.equal((body.match(/window\.confirm\(/g) || []).length, 1);
  assert.match(body, /if \(!window\.confirm\(window\.CPLAStudyAdapter\.commonConfirmMessage\(qRound\)\)\) \{[^}]*return; \}/);
  assert.doesNotMatch(body, /confirmCommon: false|confirmCommon: attach/, "취소 시 붙이지 않고 시작하는 경로가 없어야 한다");
  for (const later of ["examState = {", "clearInterval(examState.timer)", "beginExamSession(", "enterExamRoom(", "saveExamSession"]) {
    const at = body.indexOf(later);
    if (at >= 0) assert.ok(confirmAt < at, `확인(${confirmAt})은 ${later}(${at})보다 앞이어야 한다`);
  }
  // 확인 이후에만 기존 상태 생성이 있다.
  assert.ok(body.indexOf("beginExamSession(") > confirmAt && body.indexOf("enterExamRoom(") > confirmAt);
});

// ------------------------------------------------------------------ (2) 문항 전용 배점표

test("(2) 회차 배점표가 없어도 문항 전용 gradingRubric 은 '등록됨'이고 채점 자료에 들어간다", async () => {
  const tableOnlyOnQuestion = "제1문 배점표\n쟁점 A TOKEN_OWN (20점)\n쟁점 B (20점)";
  const review = makeReview({ questions: [{ questionNo: 1, question: Q1, modelAnswer: "모범", originalQuestion: Q1, originalModelAnswer: "모범", gradingRubric: tableOnlyOnQuestion }] });
  const db = await register(review, freshDb());
  assert.equal(db.questions[0].gradingRubric, tableOnlyOnQuestion);
  assert.equal(roundOf(db).gradingRubric.text, "", "승인된 회차 배점표는 없다");
  const q = db.questions[0];
  const att = ADAPTER.describeAttachments(q, roundOf(db)).find((a) => a.key === "gradingRubric");
  assert.equal(att.available, true);
  assert.equal(att.label2, "등록됨");
  assert.equal(att.applied, true);
  const c = ADAPTER.composeForQuestion(q, roundOf(db), ADAPTER.defaultSelection(q));
  assert.ok(c.applied.includes("gradingRubric"));
  assert.ok(c.text.includes("TOKEN_OWN"));
  assert.ok(c.text.includes("[강사 배점표]"));
});

test("(2) 문항 전용 배점표에도 다중 블록 안전 규칙(번호 일치 블록만, 확정 못 하면 제외)이 유지된다", async () => {
  const table = "제1문 배점표\n항목 TOKEN1 (5점)\n제2문 배점표\n항목 TOKEN2 (5점)\n제3문 배점표\n항목 TOKEN3 (5점)";
  const mk = (no) => ({ questionNo: no, question: Q2, modelAnswer: "모범", originalQuestion: Q2, originalModelAnswer: "모범", gradingRubric: table });
  const hit = await register(makeReview({ questions: [mk(2)] }), freshDb());
  const c1 = ADAPTER.composeForQuestion(hit.questions[0], roundOf(hit), ADAPTER.defaultSelection(hit.questions[0]));
  assert.ok(c1.text.includes("TOKEN2") && !c1.text.includes("TOKEN1") && !c1.text.includes("TOKEN3"));
  const miss = await register(makeReview({ questions: [mk(7)] }), freshDb());
  const c2 = ADAPTER.composeForQuestion(miss.questions[0], roundOf(miss), ADAPTER.defaultSelection(miss.questions[0]));
  assert.ok(c2.rubricExcluded, "번호가 맞지 않으면 제외된다");
  assert.ok(!c2.text.includes("TOKEN"));
});

// ------------------------------------------------------------------ (3)(4) 수정한 문제·모범답안, 원문 보존

/** app.js saveExamEdit 의 학습자료실 문항 분기와 같은 호출 */
function editLikeApp(db, idx, nextQuestion, nextRubric) {
  let q = db.questions[idx];
  q = CORE.markEdited(q, "question", "sourceOriginalQuestion", nextQuestion);
  q = CORE.markEdited(q, "rubric", "sourceOriginalModelAnswer", nextRubric);
  db.questions[idx] = q;
}

test("(3)(4) 등록 후 수정한 문제·모범답안이 응시와 채점에 쓰이고, 최초 원문은 두 번째 수정에서도 덮이지 않는다", async () => {
  const db = await register(makeReview({}), freshDb());
  assert.equal(db.questions[0].sourceOriginalQuestion, undefined, "수정 전에는 원문 사본이 없다(4.3)");

  editLikeApp(db, 0, "수정 1: 문제", "수정 1: 모범답안 NEWMODEL1");
  let s = startExamLike(db, 0);
  assert.equal(s.qc.text, "수정 1: 문제");
  assert.ok(s.request.rubric.includes("NEWMODEL1"));
  assert.ok(!s.request.rubric.includes("모범답안 1"), "이전 버전이 채점 자료에 남으면 안 된다");
  assert.equal(db.questions[0].sourceOriginalQuestion, Q1);
  assert.equal(db.questions[0].sourceOriginalModelAnswer, "모범답안 1");

  editLikeApp(db, 0, "수정 2: 문제", "수정 2: 모범답안 NEWMODEL2");
  s = startExamLike(db, 0);
  assert.equal(s.qc.text, "수정 2: 문제");
  assert.ok(s.request.rubric.includes("NEWMODEL2") && !s.request.rubric.includes("NEWMODEL1"));
  assert.equal(db.questions[0].sourceOriginalQuestion, Q1, "두 번째 수정이 최초 원문을 덮으면 안 된다");
  assert.equal(db.questions[0].sourceOriginalModelAnswer, "모범답안 1");
  assert.equal(db.questions[0].edited, true);
});

// ------------------------------------------------------------------ (5) 재추출·재등록 뒤 사용자 수정

test("(5) 재추출 병합: 검토 단계에서 고친 필드는 새 추출값에 덮이지 않고, 고치지 않은 필드만 새 값을 받는다", () => {
  const prior = [{ questionNo: 1, question: "사용자 수정 문제", modelAnswer: "추출 모범", editedFields: ["question"], edited: true }];
  const fresh = [{ questionNo: 1, question: "새 추출 문제", modelAnswer: "새 추출 모범" }];
  const merged = CORE.mergeReextraction(prior, fresh)[0];
  assert.equal(merged.question, "사용자 수정 문제");
  assert.equal(merged.modelAnswer, "새 추출 모범");
  assert.equal(merged.edited, true);
});

test("(5) 같은 회차를 다시 등록해도 문항 id·사용자 수정·최초 원문 사본이 유지된다", async () => {
  const edited = { questionNo: 1, question: "사용자가 고친 문제", modelAnswer: "사용자가 고친 모범", originalQuestion: Q1, originalModelAnswer: "모범답안 1", edited: true, editedFields: ["question", "modelAnswer"] };
  const db = await register(makeReview({ questions: [edited] }), freshDb());
  const firstId = db.questions[0].id;
  assert.equal(db.questions[0].sourceOriginalQuestion, Q1);
  await register(makeReview({ questions: [{ ...edited }] }), db);
  assert.equal(db.questions.length, 1, "문항이 늘지 않는다");
  assert.equal(db.questions[0].id, firstId);
  assert.equal(db.questions[0].question, "사용자가 고친 문제");
  assert.equal(db.questions[0].rubric, "사용자가 고친 모범");
  assert.equal(db.questions[0].sourceOriginalQuestion, Q1);
  assert.equal(db.questions[0].sourceOriginalModelAnswer, "모범답안 1");
});

// ------------------------------------------------------------------ 2.27 재등록 시 사용자 수정 보존

const plain = (v) => JSON.parse(JSON.stringify(v));
const DRAFT = { questionNo: 1, question: Q1, modelAnswer: "모범답안 1", originalQuestion: Q1, originalModelAnswer: "모범답안 1" };
/** 재추출로 새 추출본이 달라진 초안 */
const NEW_DRAFT = { questionNo: 1, question: "새 추출 문제", modelAnswer: "새 추출 모범", originalQuestion: "새 추출 문제", originalModelAnswer: "새 추출 모범" };

async function registerThenEdit(q, rubric) {
  const db = await register(makeReview({ questions: [{ ...DRAFT }] }), freshDb());
  editLikeApp(db, 0, q, rubric);
  return db;
}

test("(5) 등록 후 고친 문항을 같은 초안으로 재등록해도 수정본·최초 원문·id 가 유지된다", async () => {
  const db = await registerThenEdit("등록 후 고친 문제", "등록 후 고친 모범");
  const id = db.questions[0].id;
  await register(makeReview({ questions: [{ ...DRAFT }] }), db);
  assert.equal(db.questions.length, 1);
  assert.equal(db.questions[0].id, id);
  assert.equal(db.questions[0].question, "등록 후 고친 문제");
  assert.equal(db.questions[0].rubric, "등록 후 고친 모범");
  assert.equal(db.questions[0].sourceOriginalQuestion, Q1);
  assert.equal(db.questions[0].sourceOriginalModelAnswer, "모범답안 1");
  assert.equal(db.questions[0].edited, true);
});

test("(5) 문제만 고쳤으면 문제는 유지하고 모범답안은 새 추출본으로 갱신한다", async () => {
  const db = await registerThenEdit("고친 문제", "모범답안 1"); // 모범답안은 같은 값이라 수정으로 치지 않는다
  await register(makeReview({ questions: [{ ...NEW_DRAFT }] }), db);
  assert.equal(db.questions[0].question, "고친 문제");
  assert.equal(db.questions[0].sourceOriginalQuestion, Q1);
  assert.equal(db.questions[0].rubric, "새 추출 모범");
  assert.equal(db.questions[0].sourceOriginalModelAnswer, undefined, "고치지 않은 필드에 원문 사본을 새로 만들지 않는다");
});

test("(5) 모범답안만 고쳤으면 모범답안은 유지하고 문제는 새 추출본으로 갱신한다", async () => {
  const db = await registerThenEdit(Q1, "고친 모범");
  await register(makeReview({ questions: [{ ...NEW_DRAFT }] }), db);
  assert.equal(db.questions[0].rubric, "고친 모범");
  assert.equal(db.questions[0].sourceOriginalModelAnswer, "모범답안 1");
  assert.equal(db.questions[0].question, "새 추출 문제");
  assert.equal(db.questions[0].sourceOriginalQuestion, undefined);
});

test("(5) 둘 다 고쳤으면 둘 다 유지하고, 둘 다 안 고쳤으면 새 추출본이 반영된다", async () => {
  const both = await registerThenEdit("고친 문제", "고친 모범");
  await register(makeReview({ questions: [{ ...NEW_DRAFT }] }), both);
  assert.equal(both.questions[0].question, "고친 문제");
  assert.equal(both.questions[0].rubric, "고친 모범");

  const none = await register(makeReview({ questions: [{ ...DRAFT }] }), freshDb());
  const id = none.questions[0].id;
  await register(makeReview({ questions: [{ ...NEW_DRAFT }] }), none);
  assert.equal(none.questions[0].id, id);
  assert.equal(none.questions[0].question, "새 추출 문제");
  assert.equal(none.questions[0].rubric, "새 추출 모범");
  assert.equal(none.questions[0].sourceOriginalQuestion, undefined);
  assert.equal(none.questions[0].edited, false);
});

test("(5) 두 번 연속 재등록해도 수정본과 최초 원문이 유지된다", async () => {
  const db = await registerThenEdit("고친 문제", "고친 모범");
  await register(makeReview({ questions: [{ ...NEW_DRAFT }] }), db);
  await register(makeReview({ questions: [{ ...DRAFT }] }), db);
  assert.equal(db.questions.length, 1);
  assert.equal(db.questions[0].question, "고친 문제");
  assert.equal(db.questions[0].rubric, "고친 모범");
  assert.equal(db.questions[0].sourceOriginalQuestion, Q1);
  assert.equal(db.questions[0].sourceOriginalModelAnswer, "모범답안 1");
});

test("(5) 새 추출본이 수정본과 다르면 충돌 목록으로 알리고, 같으면 알리지 않는다. 등록 화면 메시지에 건수가 나온다", async () => {
  const db = await registerThenEdit("고친 문제", "고친 모범");
  const id = db.questions[0].id;
  const msgs = [];
  WIN.showMsg = (m) => msgs.push(m);
  await register(makeReview({ questions: [{ ...NEW_DRAFT }] }), db);
  assert.ok(msgs.some((m) => m.includes("직접 수정한 내용 2건은 유지했고 새 추출본과 다릅니다")), msgs.join(" | "));

  const r = CORE.mergeRegisteredQuestionsDetailed(db.questions, [{ ...db.questions[0], question: "다른 문제" }], db.studyMaterials, db.studyRounds, 1, "h1");
  // vm 컨텍스트에서 만든 객체는 프로토타입이 달라 JSON 으로 옮겨 비교한다.
  assert.deepEqual(plain(r.conflicts), [{ id, questionNo: 1, field: "question" }], "모범답안은 같아서 충돌이 아니다");
  assert.equal(r.questions[0].question, "고친 문제");

  msgs.length = 0;
  await register(makeReview({ questions: [{ ...DRAFT, question: "고친 문제", modelAnswer: "고친 모범" }] }), db);
  assert.ok(!msgs.some((m) => m.includes("새 추출본과 다릅니다")), "충돌이 없으면 알림을 붙이지 않는다");
  delete WIN.showMsg;
});

test("(5) 사용자 수정이 없는 기존 레코드의 병합은 기존과 같다(새 추출본 + 기존 id·createdAt)", () => {
  const mats = [{ materialId: "m1", fileHash: "h1" }];
  const rounds = [{ roundId: "r1", roundNo: 1 }];
  const old = { id: "a", createdAt: "t0", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: "옛", rubric: "옛모범", legacyField: 1 };
  const nq = { id: "b", createdAt: "t1", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: "새", rubric: "새모범", edited: false };
  const r = CORE.mergeRegisteredQuestionsDetailed([old], [nq], mats, rounds, 1, "h1");
  assert.deepEqual(plain(r.questions), [{ ...nq, id: "a", createdAt: "t0" }]);
  assert.deepEqual(plain(r.conflicts), []);
  assert.deepEqual(plain(CORE.mergeRegisteredQuestions([old], [nq], mats, rounds, 1, "h1")), plain(r.questions));
});

test("(5) 속성: 임의 수정·재등록 순서에서도 수정본·원문·id 가 유지되고 고치지 않은 필드는 마지막 추출본이다(시드 고정)", () => {
  const mats = [{ materialId: "m1", fileHash: "h1" }];
  const rounds = [{ roundId: "r1", roundNo: 1 }];
  const mk = (q, a) => ({ id: "n" + q.length, createdAt: "t", sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionNo: 1, question: q, rubric: a });
  forAll(
    "2.27 수정 보존",
    (r) => ({ editQ: r() < 0.5, editA: r() < 0.5, passes: Array.from({ length: int(r, 1, 4) }, () => [("Q" + int(r, 0, 9)), ("A" + int(r, 0, 9))]) }),
    ({ editQ, editA, passes }) => {
      let qs = [mk("Q原", "A原")];
      const id = qs[0].id;
      qs[0] = { ...qs[0], ...(editQ ? { question: "Q고침", sourceOriginalQuestion: "Q原", edited: true } : {}), ...(editA ? { rubric: "A고침", sourceOriginalModelAnswer: "A原", edited: true } : {}) };
      for (const [q, a] of passes) {
        const res = CORE.mergeRegisteredQuestionsDetailed(qs, [mk(q, a)], mats, rounds, 1, "h1");
        qs = res.questions;
        assert.equal(qs.length, 1);
        assert.equal(qs[0].id, id);
        assert.equal(qs[0].question, editQ ? "Q고침" : q);
        assert.equal(qs[0].rubric, editA ? "A고침" : a);
        assert.equal(qs[0].sourceOriginalQuestion, editQ ? "Q原" : undefined);
        assert.equal(qs[0].sourceOriginalModelAnswer, editA ? "A原" : undefined);
        assert.equal(res.conflicts.length, (editQ ? 1 : 0) + (editA ? 1 : 0), "고친 필드는 새 추출본과 달라 충돌로 알린다");
      }
    },
  );
});
