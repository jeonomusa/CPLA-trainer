/**
 * Phase 2.1 2B — Property 14: 임시 답안은 같은 계정·범위에서만 그대로 복원된다 (작업 2.15).
 * 자료 해시 기준: 2.14 구현은 tasks.md의 "거부"와 달리 복원을 거부하지 않고 notices(material_changed/material_missing)로 알리며, 복원 내용은 시작 시점 스냅샷이다.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll, int, pick, rng, text } from "./helpers/prop.mjs";

function loadSession() {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL("../js/exam-session.js", import.meta.url), "utf8"), sandbox, { filename: "exam-session.js" });
  return sandbox.window.CPLAExamSession;
}
const S = loadSession();

// vm 안에서 만든 객체는 다른 realm이라 strict deepEqual이 프로토타입 차이로 실패한다. JSON으로 맞춰 비교한다.
const j = (v) => JSON.parse(JSON.stringify(v));
const SEED = Number(process.env.PROP_SEED) || 0x5eed;
const RUNS = Number(process.env.PROP_RUNS) || 200;
console.log("[phase2-1-session] seed=" + SEED + " runs=" + RUNS);

const ID_CHARS = [..."abcxyz0189_-"];
const id = (r) => Array.from({ length: int(r, 1, 6) }, () => pick(r, ID_CHARS)).join("");
const uidOf = (r) => text(r, { min: 1, max: 20, wellFormed: true }) || "u";
const other = (uid) => uid + "x";

function genItem(r) {
  const direct = r() < 0.3;
  const answers = {};
  for (let i = int(r, 0, 4); i > 0; i--) answers[int(r, 1, 3) + "-" + int(r, 1, 5)] = text(r, { max: 120 }); // 짝 없는 서로게이트·제어 문자 포함
  const question = text(r, { max: 80 });
  const rubric = text(r, { max: 80 });
  return {
    subject: text(r, { max: 10 }),
    question,
    rubric,
    time: int(r, 0, 120),
    scope: direct ? {} : { sourceMaterialId: id(r), sourceRoundId: id(r), sourceQuestionId: id(r) },
    materialHash: S.materialHash([question, rubric]),
    answers,
    currPage: int(r, 1, 5),
    totalPage: int(r, 1, 30),
  };
}

function genSession(r) {
  const uid = r() < 0.2 ? null : uidOf(r);
  const startedAt = int(r, 1_600_000_000_000, 1_800_000_000_000);
  const totalSeconds = int(r, 60, 7200);
  const session = S.createSession({ uid, startedAt, totalSeconds, items: Array.from({ length: int(r, 1, 3) }, () => genItem(r)) });
  session.activeIndex = int(r, 0, session.items.length - 1);
  const savedAt = startedAt + int(r, 0, 600) * 1000;
  return { uid, session, savedAt, raw: S.serializeSession(session, savedAt) };
}
const ctxOf = (g, over) => Object.assign({ uid: g.uid, authChecked: true, now: g.savedAt + 1000 }, over);

// Feature: study-library-phase2-1, Property 14: 임시 답안은 같은 계정·범위에서만 그대로 복원된다
test("Property 14: 같은 계정·같은 범위·인증 확인 후에는 items/answers/timer가 그대로 복원된다", () => {
  const runs = forAll("Property 14 왕복", genSession, (g) => {
    const r = S.restoreSession(g.raw, ctxOf(g, { scopeKey: g.session.scopeKey }));
    assert.equal(r.ok, true);
    assert.deepEqual(j(r.session.items), j(g.session.items));
    g.session.items.forEach((it, i) => Object.keys(it.answers).forEach((k) => assert.equal(r.session.items[i].answers[k], it.answers[k])));
    assert.equal(r.session.timer.deadlineAt, g.session.timer.deadlineAt);
    assert.equal(r.session.timer.totalSeconds, g.session.timer.totalSeconds);
    assert.equal(r.session.scopeKey, g.session.scopeKey);
    assert.equal(r.session.uid, g.uid);
    assert.equal(r.session.activeIndex, g.session.activeIndex);
    // 복원한 것을 다시 저장·복원해도 같다
    const again = S.restoreSession(S.serializeSession(r.session, g.savedAt + 2000), ctxOf(g));
    assert.equal(again.ok, true);
    assert.deepEqual(j(again.session.items), j(g.session.items));
    assert.equal(again.session.timer.deadlineAt, g.session.timer.deadlineAt);
  }, { seed: SEED, runs: RUNS });
  assert.ok(runs >= 100);
});

test("Property 14: 다른 uid·다른 scopeKey·인증 확인 전에는 복원되지 않는다", () => {
  forAll("Property 14 거부", genSession, (g) => {
    const reasonOf = (c) => {
      const r = S.restoreSession(g.raw, c);
      assert.equal(r.ok, false);
      assert.equal(r.session, undefined);
      return r.reason;
    };
    assert.equal(reasonOf(ctxOf(g, { authChecked: false })), "auth_unchecked");
    assert.equal(reasonOf(ctxOf(g, { authChecked: undefined })), "auth_unchecked");
    assert.equal(reasonOf(ctxOf(g, { uid: g.uid == null ? "u" : other(g.uid) })), "account_mismatch");
    assert.equal(reasonOf(ctxOf(g, { scopeKey: g.session.scopeKey + "x" })), "scope_mismatch");
    const body = JSON.parse(g.raw);
    body.scopeKey = body.scopeKey + "x";
    assert.equal(S.restoreSession(JSON.stringify(body), ctxOf(g)).reason, "scope_mismatch");
    assert.notEqual(S.draftKey(g.uid), S.draftKey(g.uid == null ? "u" : other(g.uid)));
  }, { seed: SEED, runs: RUNS });
});

test("Property 14: uid 없는 local 세션과 로그인 계정 세션은 서로의 상태에서 복원되지 않는다", () => {
  forAll("Property 14 local", (r) => ({ g: genSession(r), uid: uidOf(r) }), ({ g, uid }) => {
    const local = S.createSession({ uid: null, startedAt: g.session.startedAt, totalSeconds: 600, items: g.session.items });
    const localRaw = S.serializeSession(local, g.savedAt);
    assert.equal(S.restoreSession(localRaw, { uid, authChecked: true, now: g.savedAt }).reason, "account_mismatch");
    assert.equal(S.restoreSession(localRaw, { uid: null, authChecked: true, now: g.savedAt }).ok, true);
    assert.equal(S.restoreSession(localRaw, { uid: "", authChecked: true, now: g.savedAt }).ok, true); // 빈 uid는 로그아웃과 같다
    const acct = S.createSession({ uid, startedAt: g.session.startedAt, totalSeconds: 600, items: g.session.items });
    const acctRaw = S.serializeSession(acct, g.savedAt);
    assert.equal(S.restoreSession(acctRaw, { uid: null, authChecked: true, now: g.savedAt }).reason, "account_mismatch");
    assert.equal(S.restoreSession(acctRaw, { uid, authChecked: true, now: g.savedAt }).ok, true);
  }, { seed: SEED, runs: RUNS });
});

test("Property 14: 자료 해시가 달라져도 거부하지 않고 notices로 알리며, 복원 내용은 시작 시점 스냅샷이다", () => {
  forAll("Property 14 자료", (r) => {
    const g = genSession(r);
    const modes = g.session.items.map(() => pick(r, ["same", "changed", "missing", "unknown"]));
    return { g, modes };
  }, ({ g, modes }) => {
    const mode = (it) => modes[g.session.items.findIndex((x) => x.itemId === it.itemId)];
    const currentHashOf = (it) => {
      const m = mode(it);
      return m === "same" ? it.materialHash : m === "changed" ? it.materialHash + "-new" : m === "missing" ? null : undefined;
    };
    const r = S.restoreSession(g.raw, ctxOf(g, { currentHashOf }));
    assert.equal(r.ok, true);
    const expected = [];
    g.session.items.forEach((it, i) => {
      if (!it.scope.sourceQuestionId) return; // 직접 입력 문제는 비교할 원본이 없다
      if (modes[i] === "missing") expected.push({ code: "material_missing", itemId: it.itemId });
      if (modes[i] === "changed") expected.push({ code: "material_changed", itemId: it.itemId });
    });
    assert.deepEqual(j(r.notices), expected);
    // 현재 자료가 아니라 시작 시점의 문제·rubric이 그대로 복원된다
    g.session.items.forEach((it, i) => {
      assert.equal(r.session.items[i].question, it.question);
      assert.equal(r.session.items[i].rubric, it.rubric);
      assert.equal(r.session.items[i].materialHash, it.materialHash);
    });
    assert.deepEqual(j(r.session.items), j(g.session.items));
  }, { seed: SEED, runs: RUNS });
});

test("Property 14: 남은 시간은 종료 예정 시각 기준이며 닫아 둔 시간도 흐르고, 만료돼도 답안은 보존된다", () => {
  forAll("Property 14 시간", (r) => ({ g: genSession(r), elapsed: int(r, 0, 9000), back: int(r, 1, 600) }), ({ g, elapsed, back }) => {
    const total = g.session.timer.totalSeconds;
    const now = g.session.startedAt + elapsed * 1000;
    const res = S.restoreSession(g.raw, ctxOf(g, { now }));
    assert.equal(res.ok, true);
    assert.equal(res.remainingSeconds, Math.max(0, total - elapsed));
    assert.equal(S.secondsLeft(g.session.timer, now), res.remainingSeconds);
    if (elapsed >= total) {
      assert.equal(res.remainingSeconds, 0);
      assert.deepEqual(j(res.session.items), j(g.session.items)); // 만료돼도 답안은 버리지 않는다
    }
    // 저장 이후 시계가 거꾸로 가도 총 시간을 넘지 않는다
    assert.equal(S.restoreSession(g.raw, ctxOf(g, { now: g.session.startedAt - back * 1000 })).remainingSeconds, total);
  }, { seed: SEED, runs: RUNS });
});

test("Property 14: restoreBest는 더 최근 savedAt을 고르고, 다른 계정 세션은 reason 없이 empty로 처리한다", () => {
  forAll("Property 14 restoreBest", (r) => {
    const g = genSession(r);
    const t1 = g.savedAt + int(r, 1, 1000);
    const t2 = t1 + int(r, 1, 1000);
    const swap = r() < 0.5;
    return { g, t1, t2, swap };
  }, ({ g, t1, t2, swap }) => {
    const older = { layer: "localStorage", raw: S.serializeSession(g.session, t1) };
    const newer = { layer: "indexedDB", raw: S.serializeSession(g.session, t2) };
    const best = S.restoreBest(swap ? [newer, older] : [older, newer], ctxOf(g));
    assert.equal(best.ok, true);
    assert.equal(best.layer, "indexedDB");
    assert.equal(best.session.savedAt, t2);

    const foreignUid = g.uid == null ? "u" : other(g.uid);
    const foreign = S.createSession({ uid: foreignUid, startedAt: g.session.startedAt, totalSeconds: 600, items: g.session.items });
    const foreignNewest = { layer: "indexedDB", raw: S.serializeSession(foreign, t2 + 5000) };
    // 다른 계정의 더 최근 세션은 건너뛰고 내 세션을 고른다
    const mine = S.restoreBest(swap ? [foreignNewest, older] : [older, foreignNewest], ctxOf(g));
    assert.equal(mine.ok, true);
    assert.equal(mine.layer, "localStorage");
    // 다른 계정 세션뿐이면 사유를 드러내지 않고 empty
    const none = S.restoreBest([{ layer: "localStorage", raw: foreignNewest.raw }, { layer: "indexedDB", raw: foreignNewest.raw }], ctxOf(g));
    assert.equal(none.ok, false);
    assert.equal(none.reason, "empty");
  }, { seed: SEED, runs: RUNS });
});

test("Property 14: 손상된 JSON·알 수 없는 v는 예외 없이 거부된다", () => {
  forAll("Property 14 손상", (r) => {
    const g = genSession(r);
    const cut = int(r, 1, g.raw.length - 1);
    const badV = pick(r, [0, 2, 99, -1, 1.5, "1", null, true, [1], {}]);
    return { g, cut, badV, noise: text(r, { max: 60 }) };
  }, ({ g, cut, badV, noise }) => {
    const c = ctxOf(g);
    const reasonOf = (raw) => {
      let res;
      assert.doesNotThrow(() => { res = S.restoreSession(raw, c); });
      assert.equal(res.ok, false);
      return res.reason;
    };
    assert.equal(reasonOf(g.raw.slice(0, cut)), "corrupt"); // 잘린 JSON
    assert.equal(reasonOf(noise.length ? "{" + noise : "{"), "corrupt");
    assert.equal(reasonOf(JSON.stringify(noise)), "corrupt"); // JSON이지만 객체가 아님
    assert.equal(reasonOf("null"), "corrupt");
    const body = JSON.parse(g.raw);
    body.v = badV;
    assert.equal(reasonOf(JSON.stringify(body)), "unsupported");
    delete body.v;
    assert.equal(reasonOf(JSON.stringify(body)), "unsupported");
    const body2 = JSON.parse(g.raw);
    body2.items = [];
    assert.equal(reasonOf(JSON.stringify(body2)), "corrupt");
    // restoreBest도 던지지 않는다
    assert.doesNotThrow(() => S.restoreBest([{ layer: "localStorage", raw: g.raw.slice(0, cut) }, { layer: "indexedDB", raw: g.raw }], c));
    assert.equal(S.restoreBest([{ layer: "localStorage", raw: g.raw.slice(0, cut) }, { layer: "indexedDB", raw: g.raw }], c).ok, true);
  }, { seed: SEED, runs: RUNS });
});

test("exam-session.js가 노출하는 식별자가 2.14 계약과 같다", () => {
  assert.equal(typeof S.IDB_KEY, "string");
  assert.equal(S.KIND, "cpla-exam-session");
  assert.equal(S.SCHEMA_VERSION, 1);
});

// ======================================================================================
// 작업 2.23 — N1 저장 실패 복구 시나리오 (채점 성공 → 기기 저장 실패 → 보존 → 복구 → 재시도)
// app.js를 구동하는 하네스는 없다. 아래 흐름은 performSubmitExam/retryExamSubmitSave와 같은 순서로 exam-session.js의
// 공개 함수를 호출하는 모사이고, app.js가 그 순서를 지키는지는 마지막 텍스트 검사가 확인한다.
// ======================================================================================

async function forAllAsync(name, gen, prop, runs = Math.min(RUNS, 60)) {
  for (let i = 0; i < runs; i++) {
    const s = (SEED + i) >>> 0;
    try {
      await prop(gen(rng(s)));
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      err.message = "[" + name + "] 실패 seed=" + s + " (재현: PROP_SEED=" + s + " PROP_RUNS=1): " + err.message;
      throw err;
    }
  }
}

const makeLs = () => {
  const m = new Map();
  const ls = { m, fail: false, setItem(k, v) { if (ls.fail) throw new Error("QuotaExceededError"); m.set(k, String(v)); }, getItem: (k) => (m.has(k) ? m.get(k) : null) };
  return ls;
};
const makeStore = () => {
  const m = new Map();
  const st = { m, fail: false, async saveSession(u, rec) { if (st.fail) throw new Error("idb blocked"); m.set(u, rec); }, async getSession(u) { return m.get(u); } };
  return st;
};

/** 응시 시작 직후 상태. 한 항목의 시작 시점 question/rubric/answers가 세션에 있다. */
function startFlow(r, over = {}) {
  const g = genSession(r);
  const item = g.session.items[g.session.activeIndex];
  const uid = g.uid;
  return Object.assign({
    g, uid, session: g.session, item,
    history: Array.from({ length: int(r, 0, 3) }, (_, i) => ({ id: i + 1, subject: "old" + i })),
    ls: makeLs(), store: makeStore(), now: g.savedAt + 5000,
    gradeCalls: 0, recordId: int(r, 1_700_000_000_000, 1_800_000_000_000),
  }, over);
}
const ioOf = (e) => ({ localStorage: e.ls, store: e.store });

/** 채점 요청 모의 객체. 호출 수만 센다. */
function gradeOnce(e) {
  e.gradeCalls++;
  const answers = e.item.answers;
  const fullAnswer = Object.keys(answers).sort().map((k) => answers[k]).join("\n");
  return {
    id: e.recordId, subject: e.item.subject, question: e.item.question, rubric: e.item.rubric, time: e.item.time,
    score: 71, feedback: { score: 71, details: { issue: 1, law: 2, logic: 3, conclusion: 4, format: 5 }, next3: [] },
    fullAnswer, answerLines: { ...answers },
    sourceMaterialId: e.item.scope.sourceMaterialId, sourceRoundId: e.item.scope.sourceRoundId, sourceQuestionId: e.item.scope.sourceQuestionId,
  };
}

/** performSubmitExam 모사: 채점 1회 → history.push → saveDB 실패 시 pop 후 pendingResult를 두 계층에 쓴다. */
async function submitWithSaveFailure(e) {
  const record = gradeOnce(e);
  e.history.push(record);
  const saved = false; // saveDB() 실패
  if (saved) throw new Error("이 시나리오는 저장 실패만 다룬다");
  e.history.pop();
  e.session.pendingResult = S.makePendingResult(record, e.now);
  e.persist = await S.writeSessionLayers(ioOf(e), e.uid, S.serializeSession(e.session, e.now), e.now, true);
  return record;
}

/** 새로고침 모사: 두 계층에서 읽어 인증 확인 뒤에 복원한다. */
async function reload(e, over = {}) {
  const key = e.uid || "local";
  const ctxR = Object.assign({ uid: e.uid, authChecked: true, now: e.now + 60_000 }, over);
  const idb = await e.store.getSession(key, S.IDB_KEY);
  return S.restoreBest([{ layer: "localStorage", raw: e.ls.getItem(S.draftKey(e.uid)) }, { layer: "indexedDB", raw: idb && idb.raw }], ctxR);
}
const okCtx = (e, over) => Object.assign({ uid: e.uid, authChecked: true, sessionUid: e.uid, isFirstSyncDone: true, accountChanged: false }, over);

// Feature: study-library-phase2-1, N1 시나리오 1: 채점 성공 → 기기 저장 실패 → 답안·결과 보존
test("N1-1: 채점 성공 뒤 기기 저장이 실패하면 답안·채점 결과가 pendingResult로 보존되고 history는 늘지 않는다", async () => {
  await forAllAsync("N1-1", startFlow, async (e) => {
    const before = j(e.history);
    const record = await submitWithSaveFailure(e);
    assert.equal(e.gradeCalls, 1);
    assert.deepEqual(j(e.history), before, "저장 실패 시 history는 원래대로다");
    assert.equal(e.persist.ok, true);
    assert.equal(e.persist.layer, "localStorage");
    const saved = JSON.parse(e.ls.getItem(S.draftKey(e.uid)));
    assert.deepEqual(j(saved.pendingResult.record), j(record));
    assert.deepEqual(j(saved.pendingResult.record.answerLines), j(e.item.answers));
    assert.equal(saved.pendingResult.record.score, 71);
    assert.deepEqual(j(saved.pendingResult.record.feedback), j(record.feedback));
    assert.deepEqual(j(saved.items[0].answers), j(e.session.items[0].answers), "시험 중 답안도 같은 세션에 남아 있다");
  });
});

// N1 시나리오 2
test("N1-2: 새로고침 뒤 인증 확인이 끝나면 기존 채점 결과가 복구되고 결과 보존 화면을 연다. 인증 확인 전에는 복원되지 않는다", async () => {
  await forAllAsync("N1-2", startFlow, async (e) => {
    const record = await submitWithSaveFailure(e);
    assert.equal(S.planRecoveryScreen(e.session), "pending_result");
    const early = await reload(e, { authChecked: false });
    assert.equal(early.ok, false);
    assert.equal(early.session, undefined, "인증 확인 전에는 세션 내용을 돌려주지 않는다");
    const back = await reload(e);
    assert.equal(back.ok, true);
    assert.deepEqual(j(back.session.pendingResult.record), j(record));
    assert.equal(S.planRecoveryScreen(back.session), "pending_result", "답안 입력 화면이 아니라 결과 보존 화면");
    assert.deepEqual(j(back.session.items), j(e.session.items));
    // 다른 계정으로 로그인한 새로고침에서는 복구를 제안하지 않는다.
    const foreign = await reload(e, { uid: e.uid == null ? "someone" : e.uid + "x" });
    assert.equal(foreign.ok, false);
    assert.equal(foreign.session, undefined);
  });
});

test("N1-2: 보존된 결과가 없는 세션은 입력 화면으로 복구된다", () => {
  forAll("N1-2 answer", genSession, (g) => {
    const r = S.restoreSession(g.raw, ctxOf(g));
    assert.equal(S.planRecoveryScreen(r.session), "answer");
    assert.equal(S.planRecoveryScreen(null), "answer");
  }, { seed: SEED, runs: 50 });
});

// N1 시나리오 3
test("N1-3: 제출→저장 실패→복구→재시도(여러 번 실패 뒤 성공)를 거쳐도 채점 요청은 1회이고 기록은 1건이다", async () => {
  await forAllAsync("N1-3", (r) => ({ e: startFlow(r), outcomes: Array.from({ length: int(r, 0, 4) }, () => r() < 0.5) }), async ({ e, outcomes }) => {
    const base = e.history.length;
    const record = await submitWithSaveFailure(e);
    const back = await reload(e);
    assert.equal(back.ok, true);
    const rec = back.session.pendingResult.record;
    const tries = outcomes.map((x) => x === true);
    tries.push(true); // 마지막 재시도는 성공
    let saves = 0;
    let lastStatus;
    let recorded = false; // 한 번 저장에 성공한 뒤의 재시도는 already_saved 경로라 이미 들어간 record를 되돌리지 않는다.
    for (const ok of tries) {
      lastStatus = S.resavePending({ ctx: okCtx(e), history: e.history, record: rec, saveDB: () => (saves++, ok) }).status;
      if (lastStatus === "failed") assert.equal(e.history.length, recorded ? base + 1 : base, "실패한 재시도는 history를 바꾸지 않는다");
      if (lastStatus === "saved") recorded = true;
    }
    assert.equal(recorded, true, "성공하는 마지막 재시도까지 오면 한 번은 저장된다");
    assert.ok(lastStatus === "saved" || lastStatus === "already_saved", "마지막 재시도는 성공이다(앞서 저장됐다면 already_saved)");
    assert.equal(e.gradeCalls, 1, "채점 요청은 제출 1회뿐이다");
    assert.equal(saves, tries.length);
    assert.equal(e.history.length, base + 1);
    assert.equal(e.history.filter((h) => String(h.id) === String(record.id)).length, 1);
    // 저장 성공 뒤 중복 클릭은 history를 늘리지 않는다.
    assert.equal(S.resavePending({ ctx: okCtx(e), history: e.history, record: rec, saveDB: () => true }).status, "already_saved");
    assert.equal(e.history.length, base + 1);
    assert.equal(e.gradeCalls, 1);
  });
});

test("N1-3: resavePending·planResave는 채점 수단을 받지도 부르지도 않는다(구조 확인)", () => {
  // 읽는 입력은 ctx/history/record/saveDB 뿐이다. Proxy로 접근한 키를 기록한다.
  const touched = new Set();
  const o = { ctx: { uid: null, authChecked: true, sessionUid: null }, history: [], record: { id: 1 }, saveDB: () => true };
  const spy = new Proxy(o, { get(t, k) { touched.add(String(k)); return t[k]; }, has(t, k) { touched.add(String(k)); return k in t; } });
  assert.equal(S.resavePending(spy).status, "saved");
  assert.deepEqual([...touched].sort(), ["ctx", "history", "record", "saveDB"]);
  // 함수 본문에 채점 관련 이름이 없다.
  for (const fn of [S.resavePending, S.planResave]) assert.ok(!/grad|fetch|XMLHttp|api\//i.test(fn.toString()), fn.name);
  assert.equal(S.resavePending.length, 1);
  assert.equal(S.planResave.length, 1);
  // 채점 호출처럼 보이는 함수를 ctx에 넣어도 불리지 않는다.
  let called = 0;
  const bait = () => { called++; return {}; };
  S.resavePending({ ctx: { uid: null, authChecked: true, sessionUid: null, gradeAnswerViaServer: bait }, history: [], record: { id: 2 }, saveDB: () => true, gradeAnswerViaServer: bait });
  assert.equal(called, 0);
});

test("N1-3: app.js 본문이 재시도에서 채점을 부르지 않고 제출은 보존 결과 확인 뒤에만 채점한다(텍스트 검사)", () => {
  const src = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
  const noComment = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const rs = src.indexOf("function retryExamSubmitSave()");
  assert.ok(rs > 0);
  const retryBody = noComment(src.slice(rs, src.indexOf("window.retryExamSubmitSave", rs)));
  assert.ok(!retryBody.includes("gradeAnswerViaServer"));
  assert.ok(retryBody.includes("EXAM_SESSION.resavePending("));
  // 보존 결과가 없을 때만 새 제출로 넘어간다.
  assert.ok(retryBody.indexOf("if (!pendingExamSave)") >= 0 && retryBody.indexOf("performSubmitExam()") < retryBody.indexOf("resavePending"));
  const ps = src.indexOf("async function performSubmitExam()");
  assert.ok(ps > 0);
  const nextFn = src.indexOf("\n    function ", ps + 10);
  const submit = noComment(src.slice(ps, nextFn > 0 ? nextFn : undefined));
  const guard = submit.indexOf("if (pendingExamSave)");
  assert.ok(guard >= 0);
  assert.ok(guard < submit.indexOf("runAiButtonAction("), "보존 결과 확인이 채점 실행보다 앞선다");
  assert.ok(guard < submit.indexOf("gradeAnswerViaServer("));
  assert.ok(submit.slice(guard, submit.indexOf("runAiButtonAction(")).includes("return;"), "보존 결과가 있으면 채점 전에 돌아간다");
  assert.equal(submit.split("gradeAnswerViaServer(").length - 1, 1, "제출 경로의 채점 호출은 한 곳이다");
});

// N1 시나리오 4
test("N1-4: localStorage 쓰기 실패는 IndexedDB로, 둘 다 실패하면 내보내기 payload가 record·답안·uid를 담는다", async () => {
  await forAllAsync("N1-4", (r) => ({ e: startFlow(r), lsFail: r() < 0.5, idbFail: r() < 0.5 }), async ({ e, lsFail, idbFail }) => {
    e.ls.fail = lsFail;
    e.store.fail = idbFail;
    const record = await submitWithSaveFailure(e);
    if (!lsFail) {
      assert.equal(e.persist.ok, true);
      assert.equal(e.persist.layer, "localStorage");
    } else if (!idbFail) {
      assert.equal(e.persist.ok, true);
      assert.equal(e.persist.layer, "indexedDB");
      assert.equal(e.ls.getItem(S.draftKey(e.uid)), null);
      const back = await reload(e);
      assert.equal(back.ok, true, "localStorage가 실패해도 IndexedDB에서 복구된다");
      assert.equal(back.layer, "indexedDB");
      assert.deepEqual(j(back.session.pendingResult.record), j(record));
    } else {
      assert.equal(e.persist.ok, false);
      assert.equal(e.persist.errors.length, 2);
      assert.equal((await reload(e)).ok, false, "저장소에는 아무것도 남지 않았다");
      // 메모리에 남은 결과로 내보내기 payload를 만든다.
      const payload = S.buildExportPayload({ uid: e.uid, savedAt: e.now, record, answers: e.item.answers });
      assert.deepEqual(Object.keys(j(payload)), ["kind", "v", "uid", "savedAt", "record"]);
      assert.equal(payload.kind, "cpla-pending-result");
      assert.equal(payload.v, 1);
      assert.equal(payload.uid, e.uid);
      assert.equal(payload.savedAt, e.now);
      assert.deepEqual(j(payload.record), j(record));
      assert.deepEqual(j(payload.record.answerLines), j(e.item.answers));
      assert.equal(payload.record.score, 71);
      assert.deepEqual(JSON.parse(JSON.stringify(payload)).record.answerLines, JSON.parse(JSON.stringify(e.item.answers)), "파일로 써도 답안이 그대로다");
      assert.match(S.exportFileName(payload), /^cpla-pending-result-\d+\.json$/);
    }
  });
});

// N1 시나리오 5
test("N1-5: 계정 불일치·동기화 전·계정 전환 뒤·세션 uid 불일치에서는 db.history에 저장하지 않는다", async () => {
  await forAllAsync("N1-5", (r) => ({ e: startFlow(r, { uid: "u" + int(r, 1, 999) }), which: pick(r, ["authUnchecked", "uidChanged", "loggedOut", "sync", "syncUndef", "accountChanged", "sessionUid"]) }), async ({ e, which }) => {
    e.session.uid = e.uid;
    const record = gradeOnce(e);
    const ctx = okCtx(e);
    if (which === "authUnchecked") ctx.authChecked = false;
    if (which === "uidChanged") ctx.uid = e.uid + "x";
    if (which === "loggedOut") ctx.uid = null;
    if (which === "sync") ctx.isFirstSyncDone = false;
    if (which === "syncUndef") ctx.isFirstSyncDone = undefined;
    if (which === "accountChanged") ctx.accountChanged = true;
    if (which === "sessionUid") ctx.sessionUid = e.uid + "x";
    const before = j(e.history);
    let saveCalls = 0;
    const res = S.resavePending({ ctx, history: e.history, record, saveDB: () => (saveCalls++, true) });
    assert.equal(res.status, "blocked");
    assert.ok(res.reason && res.message, "사유와 안내 문구가 있다");
    assert.equal(saveCalls, 0, "저장 시도 자체가 없다");
    assert.deepEqual(j(e.history), before);
    assert.equal(S.planResave({ ...ctx, history: e.history, recordId: record.id }).action, "blocked");
    assert.equal(e.gradeCalls, 1);
  });
});

test("N1-5: 로그아웃 상태에서 채점한 local 결과는 동기화 조건 없이 저장된다", () => {
  const history = [];
  const ctx = { uid: null, authChecked: true, sessionUid: null, isFirstSyncDone: false, accountChanged: false };
  assert.equal(S.resavePending({ ctx, history, record: { id: 7 }, saveDB: () => true }).status, "saved");
  assert.equal(history.length, 1);
});

// N1 시나리오 6
test("N1-6: 같은 record.id가 이미 있으면 중복 push하지 않고, 재시도 중 저장이 다시 실패하면 history와 pendingResult가 유지된다", async () => {
  await forAllAsync("N1-6", startFlow, async (e) => {
    const record = await submitWithSaveFailure(e);
    const histBefore = e.history.slice(); // 같은 객체·순서
    const failures = [() => false, () => undefined, () => { throw new Error("quota"); }];
    for (const saveDB of failures) {
      const res = S.resavePending({ ctx: okCtx(e), history: e.history, record, saveDB });
      assert.equal(res.status, "failed");
      assert.equal(e.history.length, histBefore.length);
      e.history.forEach((h, i) => assert.equal(h, histBefore[i]), "원래 객체와 순서 그대로");
    }
    // 실패 뒤에도 세션의 pendingResult는 그대로 직렬화·복원된다.
    const back = await reload(e);
    assert.equal(back.ok, true);
    assert.deepEqual(j(back.session.pendingResult.record), j(record));
    assert.equal(S.planRecoveryScreen(back.session), "pending_result");
    // 이미 같은 id가 있으면 push 없이 저장 사실만 확인한다.
    const withDup = e.history.concat([{ ...j(record) }]);
    const len = withDup.length;
    assert.equal(S.resavePending({ ctx: okCtx(e), history: withDup, record, saveDB: () => true }).status, "already_saved");
    assert.equal(withDup.length, len);
    // 중복이 있어도 저장 확인이 실패하면 '저장됨'으로 취급하지 않는다. 기존 항목은 지우지 않는다.
    assert.equal(S.resavePending({ ctx: okCtx(e), history: withDup, record, saveDB: () => false }).status, "failed");
    assert.equal(withDup.length, len);
    // 숫자와 문자열 id는 같은 기록으로 본다(localStorage 왕복으로 형이 바뀔 수 있다).
    assert.equal(S.planResave({ ...okCtx(e), history: [{ id: String(record.id) }], recordId: record.id }).action, "already_saved");
  });
});

// N1 시나리오 7
test("N1-7: describeSaveStatus는 기기 저장·클라우드 상태 조합마다 서로 다른 표시를 낸다", () => {
  const d = (o) => j(S.describeSaveStatus(o));
  const combos = {
    pending: d({ deviceSaved: true, loggedIn: true, cloudState: "pending" }),
    failed: d({ deviceSaved: true, loggedIn: true, cloudState: "failed" }),
    synced: d({ deviceSaved: true, loggedIn: true, cloudState: "synced" }),
    tooLarge: d({ deviceSaved: true, loggedIn: true, cloudState: "too_large" }),
    loggedOut: d({ deviceSaved: true, loggedIn: false }),
    notSaved: d({ deviceSaved: false, loggedIn: true, cloudState: "synced" }),
  };
  const labels = Object.values(combos).map((c) => c.device.text + " / " + c.cloud.text);
  assert.equal(new Set(labels).size, labels.length, "조합마다 표시가 다르다");
  assert.equal(combos.pending.device.ok, true);
  assert.equal(combos.pending.cloud.state, "pending");
  assert.equal(combos.failed.cloud.state, "failed");
  assert.equal(combos.synced.cloud.state, "synced");
  assert.equal(combos.notSaved.device.ok, false);
  assert.notEqual(combos.notSaved.device.text, combos.synced.device.text);
  assert.notEqual(combos.notSaved.cloud.state, "synced", "기기에 저장되지 않았으면 클라우드 완료로 표시하지 않는다");
  assert.match(combos.failed.cloud.text, /기기에는 저장됨/, "클라우드 실패는 기기 저장 사실과 함께 보인다");
  // 속성: deviceSaved가 true가 아니면 어떤 입력에서도 기기 저장됨·클라우드 완료가 나오지 않는다.
  forAll("N1-7 device", (r) => ({ deviceSaved: pick(r, [false, undefined, null, 0, "true", 1]), loggedIn: r() < 0.7, cloudState: pick(r, ["pending", "synced", "failed", "too_large", "x", undefined]) }), (o) => {
    const s = S.describeSaveStatus(o);
    assert.equal(s.device.ok, false);
    assert.notEqual(s.cloud.state, "synced");
    assert.notEqual(s.device.text, S.describeSaveStatus({ deviceSaved: true, loggedIn: true }).device.text);
  }, { seed: SEED, runs: 50 });
});

// N1 시나리오 8
test("N1-8: 복구한 record는 시험 시작 시점의 question/rubric을 유지하고 현재 자료가 바뀌어도 변하지 않는다", async () => {
  await forAllAsync("N1-8", (r) => startFlow(r, { newText: text(r, { min: 1, max: 40 }) }), async (e) => {
    // 학습자료실의 현재 문항(시험 뒤에 수정됨)
    const lib = { questions: [{ id: e.item.scope.sourceQuestionId, question: e.item.question + e.newText, rubric: e.item.rubric + e.newText }] };
    const startQuestion = e.item.question;
    const startRubric = e.item.rubric;
    const record = await submitWithSaveFailure(e);
    lib.questions[0].question = "수정됨:" + lib.questions[0].question;
    lib.questions[0].rubric = "수정됨:" + lib.questions[0].rubric;
    const back = await reload(e, { currentHashOf: (it) => (it.scope.sourceQuestionId ? S.materialHash([lib.questions[0].question, lib.questions[0].rubric]) : undefined) });
    assert.equal(back.ok, true);
    const rec = back.session.pendingResult.record;
    assert.equal(rec.question, startQuestion);
    assert.equal(rec.rubric, startRubric);
    const idx = e.session.items.indexOf(e.item); // 시나리오의 항목은 activeIndex 위치이며 0번이 아닐 수 있다.
    assert.equal(back.session.items[idx].question, startQuestion);
    assert.equal(back.session.items[idx].rubric, startRubric);
    assert.deepEqual(j(rec), j(record));
    assert.notEqual(rec.question, lib.questions[0].question);
    // 다시 저장해도 history에는 시작 시점 값이 들어간다.
    const res = S.resavePending({ ctx: okCtx(e), history: e.history, record: rec, saveDB: () => true });
    assert.equal(res.status, "saved");
    assert.equal(e.history[e.history.length - 1].question, startQuestion);
    assert.equal(e.history[e.history.length - 1].rubric, startRubric);
    // 자료가 바뀐 사실은 거부가 아니라 알림으로만 나온다.
    if (e.item.scope.sourceQuestionId) assert.ok(back.notices.some((n) => n.code === "material_changed"));
  });
});

// ======================================================================================
// 작업 5.12·5.13 — 빨간펜 연결부 판단. 판단 함수는 exam-session.js annotateDecision이고 app.js가 응시 시작 때 사유를 알린다.
// 실제 첨삭 요청 차단은 js/redpen.js 승인 예외(limitNotice)가 같은 경계로 하며, phase2-1-redpen-guard.test.mjs가 요청 횟수로 확인한다.
// ======================================================================================

// Feature: study-library-phase2-1, Property 25: 빨간펜 첨삭은 문제 전체가 한도 안일 때만 실행된다
test("Property 25: 빨간펜 첨삭은 문제 문자열 전체 길이가 한도 이하일 때만 실행하고, 넘으면 사유를 주며 동의로 바꿀 수 없다", () => {
  const runs = forAll("Property 25", (r) => {
    const len = pick(r, [0, 1, 5999, 6000, 6001, int(r, 0, 12000)]);
    const unit = pick(r, ["가", "a", "😀"]);
    return { q: unit.repeat(Math.ceil(len / unit.length) + 1).slice(0, len), limit: r() < 0.3 ? int(r, 100, 9000) : undefined };
  }, ({ q, limit }) => {
    const max = limit || 6000;
    const d = S.annotateDecision(q, limit);
    assert.equal(d.run, q.length <= max, "전체 길이(String.length)가 한도 이하일 때만 실행");
    assert.equal(d.length, q.length);
    assert.equal(d.limit, max);
    if (d.run) assert.equal(d.reason, "");
    else {
      assert.match(d.reason, /첨삭을 제공하지 않습니다/);
      assert.match(d.reason, /채점에는 전체 문제를 사용/);
    }
  });
  assert.ok(runs >= (process.env.PROP_RUNS ? 1 : 100));
  assert.equal(S.annotateDecision.length, 2, "동의 같은 다른 입력을 받지 않는다(요구 30.5)");
  assert.equal(S.annotateDecision("가".repeat(6000)).run, true);
  assert.equal(S.annotateDecision("가".repeat(6001)).run, false);
  // 기본 한도는 study-core LIMITS.server.redpenClient(= redpen.js 요청 한도, phase2-1-limits.test.mjs가 대조)를 따른다
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["study-core.js", "exam-session.js"]) vm.runInContext(readFileSync(new URL("../js/" + f, import.meta.url), "utf8"), sandbox, { filename: f });
  assert.equal(sandbox.window.CPLAExamSession.annotateDecision("").limit, sandbox.window.CPLAStudyCore.LIMITS.server.redpenClient.questionChars);
});
