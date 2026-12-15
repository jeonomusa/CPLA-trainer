/**
 * Phase 2.1 2B 보완 — 응시 세션 순수 모듈(js/exam-session.js)의 최소 단위 검증(작업 2.14).
 * Property 14 속성 테스트는 작업 2.15(scripts/phase2-1-session.test.mjs)가 맡는다.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function load(file) {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL("../js/" + file, import.meta.url), "utf8"), sandbox, { filename: file });
  return sandbox.window;
}
const S = load("exam-session.js").CPLAExamSession;

// vm 안에서 만든 객체는 다른 realm이라 strict deepEqual이 프로토타입 차이로 실패한다. JSON으로 맞춰 비교한다.
const j = (v) => JSON.parse(JSON.stringify(v));
const NOW = 1_700_000_000_000;
function make(uid = "u1", extra = {}) {
  return S.createSession({
    uid,
    startedAt: NOW,
    totalSeconds: 6000,
    items: [{
      subject: "노동법", question: "문제 본문", rubric: "[기본 모범답안 및 배점]\n배점표", time: 100,
      scope: { sourceMaterialId: "m1", sourceRoundId: "r1", sourceQuestionId: "q1" },
      materialHash: S.materialHash(["문제 본문", "배점표"]), answers: { "1-1": "답안 첫 줄" }, currPage: 2, totalPage: 20,
      ...extra,
    }],
  });
}
const ctx = (over = {}) => ({ uid: "u1", authChecked: true, now: NOW + 60_000, ...over });

test("직렬화·복원 왕복: 스냅샷·답안·쪽·pendingResult 자리가 그대로다", () => {
  const s = make();
  const r = S.restoreSession(S.serializeSession(s, NOW + 5000), ctx());
  assert.equal(r.ok, true);
  assert.deepEqual(j(r.session.items), j(s.items));
  assert.equal(r.session.pendingResult, null);
  assert.equal(r.session.savedAt, NOW + 5000);
  assert.equal(r.session.items.length, 1);
});

test("인증 확인 전에는 복원하지 않는다", () => {
  const raw = S.serializeSession(make(), NOW);
  assert.deepEqual(j(S.restoreSession(raw, ctx({ authChecked: false }))), { ok: false, reason: "auth_unchecked" });
});

test("다른 계정·local 세션은 로그인 상태에서 거부되고, local 세션은 로그아웃에서만 복구된다", () => {
  const acct = S.serializeSession(make("u1"), NOW);
  assert.equal(S.restoreSession(acct, ctx({ uid: "u2" })).reason, "account_mismatch");
  assert.equal(S.restoreSession(acct, ctx({ uid: null })).reason, "account_mismatch");
  const local = S.serializeSession(make(null), NOW);
  assert.equal(S.restoreSession(local, ctx({ uid: "u1" })).reason, "account_mismatch");
  assert.equal(S.restoreSession(local, ctx({ uid: null })).ok, true);
  assert.notEqual(S.draftKey("u1"), S.draftKey(null));
});

test("자료가 바뀌었거나 사라졌으면 거부하지 않고 알리며, 복원 내용은 보존된 스냅샷이다", () => {
  const raw = S.serializeSession(make(), NOW);
  const changed = S.restoreSession(raw, ctx({ currentHashOf: () => "다른해시" }));
  assert.equal(changed.ok, true);
  assert.deepEqual(j(changed.notices.map((n) => n.code)), ["material_changed"]);
  assert.equal(changed.session.items[0].question, "문제 본문");
  assert.deepEqual(j(S.restoreSession(raw, ctx({ currentHashOf: () => null })).notices.map((n) => n.code)), ["material_missing"]);
  assert.deepEqual(j(S.restoreSession(raw, ctx({ currentHashOf: (it) => it.materialHash })).notices), []);
});

test("응시 범위가 항목과 다르면 거부한다", () => {
  const body = JSON.parse(S.serializeSession(make(), NOW));
  body.scopeKey = "x/y/z";
  assert.equal(S.restoreSession(JSON.stringify(body), ctx()).reason, "scope_mismatch");
  assert.equal(S.restoreSession(S.serializeSession(make(), NOW), ctx({ scopeKey: "다른범위" })).reason, "scope_mismatch");
});

test("남은 시간은 종료 예정 시각 기준이며 0 아래·총 시간 위로 가지 않는다", () => {
  const t = make().timer;
  assert.equal(S.secondsLeft(t, NOW + 60_000), 5940);
  assert.equal(S.secondsLeft(t, NOW + 9_999_999), 0);
  assert.equal(S.secondsLeft(t, NOW - 9_999_999), 6000);
});

test("깨진 문자열·알 수 없는 형식은 거부 사유를 돌려준다", () => {
  assert.equal(S.restoreSession("{깨짐", ctx()).reason, "corrupt");
  assert.equal(S.restoreSession(JSON.stringify({ kind: "x" }), ctx()).reason, "corrupt");
  assert.equal(S.restoreSession("", ctx()).reason, "empty");
  const body = JSON.parse(S.serializeSession(make(), NOW));
  body.v = 99;
  assert.equal(S.restoreSession(JSON.stringify(body), ctx()).reason, "unsupported");
});

test("두 저장 계층 중 더 최근 것을 고르고, 다른 계정 세션은 사유로 드러내지 않는다", () => {
  const older = S.serializeSession(make(), NOW + 1000);
  const newer = S.serializeSession(make(), NOW + 9000);
  const best = S.restoreBest([{ layer: "localStorage", raw: older }, { layer: "indexedDB", raw: newer }], ctx());
  assert.equal(best.layer, "indexedDB");
  const other = S.serializeSession(make("u9"), NOW);
  assert.deepEqual(S.restoreBest([{ layer: "localStorage", raw: other }], ctx()).reason, "empty");
  assert.equal(S.restoreBest([{ layer: "localStorage", raw: "{깨짐" }], ctx()).reason, "corrupt");
});

test("항목이 없으면 세션을 만들지 않고, 잘못된 세션은 직렬화에서 던진다", () => {
  assert.throws(() => S.createSession({ uid: "u1", items: [] }));
  assert.throws(() => S.serializeSession({ kind: "x" }));
});

test("app.js와 exam-session.js가 문법 오류 없이 컴파일된다", () => {
  for (const f of ["app.js", "exam-session.js"]) {
    assert.doesNotThrow(() => new vm.Script(readFileSync(new URL("../js/" + f, import.meta.url), "utf8"), { filename: f }));
  }
});

// ---- 작업 2.22: 채점 성공 후 저장 실패 복구(N1) 순수 함수 ----
const record = (over = {}) => ({
  id: 1700000000123, subject: "노동법", question: "문제 본문", rubric: "배점표", score: 70,
  fullAnswer: "답안 전체", answerLines: { "1-1": "답안 첫 줄" }, feedback: { score: 70 }, ...over,
});

test("pendingResult는 세션 왕복 뒤에도 record(시험 시작 시점 문제·rubric·답안)가 그대로다", () => {
  const s = make();
  s.pendingResult = S.makePendingResult(record(), NOW + 9000);
  const r = S.restoreSession(S.serializeSession(s, NOW + 10_000), ctx());
  assert.equal(r.ok, true);
  assert.deepEqual(j(r.session.pendingResult.record), j(record()));
  assert.equal(S.planRecoveryScreen(r.session), "pending_result");
  assert.equal(S.planRecoveryScreen(make()), "answer");
});

test("모양이 틀린 pendingResult는 직렬화에서 던지고, 저장돼 있던 것은 복원이 답안 복구를 막지 않고 알린다", () => {
  const s = make();
  s.pendingResult = { v: 1, record: { noId: true } };
  assert.throws(() => S.serializeSession(s, NOW));
  const body = JSON.parse(S.serializeSession(make(), NOW));
  body.pendingResult = { v: 1, record: {} };
  const r = S.restoreSession(JSON.stringify(body), ctx());
  assert.equal(r.ok, true);
  assert.equal(r.session.pendingResult, null);
  assert.deepEqual(j(r.notices.map((n) => n.code)), ["pending_result_invalid"]);
});

test("planResave: 인증 확인 전·계정 불일치·동기화 전·계정 전환 뒤에는 저장하지 않는다", () => {
  const base = { uid: "u1", authChecked: true, sessionUid: "u1", isFirstSyncDone: true, history: [], recordId: 1 };
  assert.equal(S.planResave(base).action, "save");
  assert.equal(S.planResave({ ...base, authChecked: false }).reason, "auth_unchecked");
  assert.equal(S.planResave({ ...base, sessionUid: "u2" }).reason, "account_mismatch");
  assert.equal(S.planResave({ ...base, sessionUid: null }).reason, "account_mismatch");
  assert.equal(S.planResave({ ...base, uid: null }).reason, "account_mismatch");
  assert.equal(S.planResave({ ...base, isFirstSyncDone: false }).reason, "sync_pending");
  assert.equal(S.planResave({ ...base, isFirstSyncDone: undefined }).reason, "sync_pending");
  assert.equal(S.planResave({ ...base, accountChanged: true }).reason, "account_changed");
  assert.equal(S.planResave({ ...base, history: null }).reason, "history_unavailable");
  // 로그아웃 상태의 local 결과는 동기화 조건이 없다.
  assert.equal(S.planResave({ ...base, uid: null, sessionUid: null, isFirstSyncDone: false }).action, "save");
  assert.equal(S.planResave({ ...base, history: [{ id: 1 }] }).action, "already_saved");
});

test("resavePending: 같은 record.id는 다시 넣지 않고, 저장 실패는 되돌리며, 막히면 저장 시도조차 없다", () => {
  const rec = record();
  const okCtx = { uid: "u1", authChecked: true, sessionUid: "u1", isFirstSyncDone: true };
  let saves = 0;
  const history = [{ id: 5 }];
  const first = S.resavePending({ ctx: okCtx, history, record: rec, saveDB: () => (saves++, true) });
  assert.equal(first.status, "saved");
  assert.equal(history.length, 2);
  // 두 번째 호출(재시도·중복 클릭)은 history를 늘리지 않는다.
  const again = S.resavePending({ ctx: okCtx, history, record: rec, saveDB: () => (saves++, true) });
  assert.equal(again.status, "already_saved");
  assert.equal(history.length, 2);
  assert.equal(saves, 2);

  const h2 = [];
  assert.equal(S.resavePending({ ctx: okCtx, history: h2, record: rec, saveDB: () => false }).status, "failed");
  assert.equal(h2.length, 0);
  assert.equal(S.resavePending({ ctx: okCtx, history: h2, record: rec, saveDB: () => { throw new Error("quota"); } }).status, "failed");
  assert.equal(h2.length, 0);
  assert.equal(S.resavePending({ ctx: okCtx, history: h2, record: rec, saveDB: () => undefined }).status, "failed", "true가 아니면 성공으로 보지 않는다");

  let called = 0;
  const blocked = S.resavePending({ ctx: { ...okCtx, isFirstSyncDone: false }, history: h2, record: rec, saveDB: () => (called++, true) });
  assert.equal(blocked.status, "blocked");
  assert.equal(called, 0);
  assert.equal(h2.length, 0);
});

test("writeSessionLayers: localStorage 실패 → IndexedDB, 둘 다 실패하면 ok:false, 쓰기 확인이 다르면 실패", async () => {
  const goodLs = () => { const m = new Map(); return { setItem: (k, v) => m.set(k, v), getItem: (k) => (m.has(k) ? m.get(k) : null) }; };
  const badLs = { setItem() { throw new Error("QuotaExceededError"); }, getItem: () => null };
  const idb = () => { const m = new Map(); return { m, saveSession: async (u, rec) => { m.set(u, rec); }, getSession: async (u) => m.get(u) }; };
  const failIdb = { saveSession: async () => { throw new Error("idb full"); }, getSession: async () => null };

  assert.equal((await S.writeSessionLayers({ localStorage: goodLs(), store: idb() }, "u1", "RAW", 1, true)).layer, "localStorage");
  const store = idb();
  const viaIdb = await S.writeSessionLayers({ localStorage: badLs, store }, "u1", "RAW", 7, true);
  assert.equal(viaIdb.ok, true);
  assert.equal(viaIdb.layer, "indexedDB");
  assert.equal(store.m.get("u1").raw, "RAW");
  assert.equal(store.m.get("u1").materialId, S.IDB_KEY);
  const none = await S.writeSessionLayers({ localStorage: badLs, store: failIdb }, "u1", "RAW", 1, true);
  assert.equal(none.ok, false);
  assert.equal(none.errors.length, 2);
  assert.equal((await S.writeSessionLayers({ localStorage: badLs, store: null }, null, "RAW", 1, true)).ok, false);
  // setItem은 던지지 않지만 읽은 값이 다르면(조용한 실패) 실패로 본다.
  const silent = { setItem() {}, getItem: () => null };
  assert.equal((await S.writeSessionLayers({ localStorage: silent, store: failIdb }, "u1", "RAW", 1, true)).ok, false);
  assert.equal((await S.writeSessionLayers({ localStorage: silent, store: failIdb }, "u1", "RAW", 1, false)).ok, true, "verify가 꺼져 있으면 확인하지 않는다");
  // IndexedDB 쓰기 확인: 저장은 됐는데 읽은 값이 다르면 실패.
  const liar = { saveSession: async () => {}, getSession: async () => ({ raw: "OTHER" }) };
  assert.equal((await S.writeSessionLayers({ localStorage: badLs, store: liar }, "u1", "RAW", 1, true)).ok, false);
});

test("내보내기 payload: 형식·uid·record 사본, 답안이 record에 없으면 answers로 채운다. 메모리 값만 있으면 만들 수 있다", () => {
  const rec = record();
  const p = S.buildExportPayload({ uid: "u1", savedAt: NOW, record: rec });
  assert.deepEqual(Object.keys(j(p)), ["kind", "v", "uid", "savedAt", "record"]);
  assert.equal(p.kind, "cpla-pending-result");
  assert.equal(p.v, 1);
  assert.equal(p.uid, "u1");
  assert.deepEqual(j(p.record), j(rec));
  assert.notEqual(p.record, rec, "원본 객체를 공유하지 않는다");
  const noAns = S.buildExportPayload({ uid: null, savedAt: NOW, record: record({ fullAnswer: undefined, answerLines: undefined }), answers: { "1-1": "화면 답안" } });
  assert.equal(noAns.uid, null);
  assert.deepEqual(j(noAns.record.answerLines), { "1-1": "화면 답안" });
  assert.throws(() => S.buildExportPayload({ record: {} }));
  assert.equal(S.exportFileName(p), "cpla-pending-result-1700000000123.json");
});

test("describeSaveStatus: 기기 저장과 클라우드 상태를 따로 판단한다", () => {
  const d = (o) => j(S.describeSaveStatus(o));
  assert.equal(d({ deviceSaved: true, loggedIn: true, cloudState: "synced" }).device.ok, true);
  assert.equal(d({ deviceSaved: true, loggedIn: true, cloudState: "synced" }).cloud.state, "synced");
  assert.equal(d({ deviceSaved: true, loggedIn: true, cloudState: "failed" }).cloud.state, "failed");
  assert.equal(d({ deviceSaved: true, loggedIn: true, cloudState: "too_large" }).cloud.state, "failed");
  assert.equal(d({ deviceSaved: true, loggedIn: true, cloudState: "unknown" }).cloud.state, "pending");
  assert.equal(d({ deviceSaved: true, loggedIn: false }).cloud.state, "off");
  const notSaved = d({ deviceSaved: false, loggedIn: true, cloudState: "synced" });
  assert.equal(notSaved.device.ok, false);
  assert.equal(notSaved.cloud.state, "pending", "기기에 저장되지 않았으면 클라우드 완료로 표시하지 않는다");
});

test("재시도 경로(retryExamSubmitSave)는 채점 요청 함수를 부르지 않는다", () => {
  const src = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
  const start = src.indexOf("function retryExamSubmitSave()");
  const body = src.slice(start, src.indexOf("window.retryExamSubmitSave", start));
  assert.ok(start > 0 && body.includes("EXAM_SESSION.resavePending"));
  assert.ok(!body.replace(/\/\/.*$/gm, "").includes("gradeAnswerViaServer"), "주석을 뺀 본문에 채점 호출이 없다");
  // 보존 결과가 없을 때만 새 제출로 넘어가고, 있으면 performSubmitExam은 채점 전에 돌려보낸다.
  const submit = src.slice(src.indexOf("async function performSubmitExam()"));
  assert.ok(submit.indexOf("if (pendingExamSave)") < submit.indexOf("gradeAnswerViaServer("));
});
