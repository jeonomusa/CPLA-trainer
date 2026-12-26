/**
 * Phase 2.1 2E — 학습자료 회차 분리(js/storage-split.js 자료 부분, js/library-store.js)와 Property 34(작업 2.20).
 *
 * 실제로 실행하는 것: storage-split.js의 분할·조립·쓰기 계획, library-store.js의 합친 뷰·기존 구조 투영·기기 저장·전송·충돌·삭제 표시·계정 전환,
 *   firestoreAdapter의 트랜잭션 본문, study-library.js의 registerRound·deleteMaterial(vm, 가짜 환경).
 * 가짜인 것: IndexedDB(Map), Firestore 서버·트랜잭션·onSnapshot(Map + 원자적 적용), 화면, app.js(saveDB·병합 호출을 같은 순서로 흉내 낸다).
 * 실제 Firestore 트랜잭션 재시도·오프라인 캐시·보안 규칙과 실제 PDF 크기는 여기서 검증하지 못한다(QA 실기 계획 대상).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll as forAllRaw, int, pick, text } from "./helpers/prop.mjs";

function forAll(name, gen, prop, opts) {
  try {
    return forAllRaw(name, gen, prop, opts);
  } catch (e) {
    const input = JSON.stringify(e.input);
    throw new Error(e.message + (input && input.length < 3000 ? "\n  입력: " + input : ""), { cause: e });
  }
}

const SRC = (f) => readFileSync(new URL("../js/" + f, import.meta.url), "utf8");
function load(extra) {
  const sandbox = { window: {}, console, setTimeout, document: { getElementById: () => null } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["rubric-verify.js", "study-core.js", "storage-split.js", "account-guard.js", "study-adapter.js", "library-store.js"].concat(extra || [])) vm.runInContext(SRC(f), sandbox, { filename: f });
  return sandbox;
}
const W = load().window;
const SPLIT = W.CPLAStorageSplit, AG = W.CPLAAccountGuard, LIBS = W.CPLALibraryStore, CORE = W.CPLAStudyCore;
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg || "값이 같아야 한다");
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 40; i++) await tick(); };
const hashOf = (c) => AG.fallbackHash(AG.stableStringify(c));

// ───────────────────────── 데이터 생성 ─────────────────────────

let seq = 0;
const LONG = (tag) => "【" + tag + "】" + "근로자 을은 갑 회사의 징계해고가 부당하다고 주장한다. ".repeat(3) + "#" + (++seq);
const mkMat = (id, over) => ({ materialId: id, title: "자료 " + id, fileName: id + ".pdf", fileHash: "h_" + id, pageCount: 40, subject: "노동법", course: "GS1", updatedAt: "2026-12-21T00:00:0" + (seq % 10) + "Z", rounds: [{ roundId: "r1", roundNo: 1, status: "approved" }], ...over });
const mkRound = (matId, roundId, no, over) => ({
  roundId, materialId: matId, roundNo: no, title: no + "회", startPage: 1, endPage: 9, status: "approved",
  instructorFeedback: { text: LONG("채점평"), approved: true }, gradingRubric: { text: LONG("배점표"), approved: true }, commonText: LONG("공통지문"), segments: [{ type: "question", start: 0, end: 10 }], ...over,
});
const mkQ = (matId, roundId, no, over) => ({
  id: "lib_" + matId + "_" + roundId + "_q" + no + "_" + (++seq), subject: "노동법", question: LONG("문제" + no), rubric: LONG("모범답안" + no),
  sourceMaterialId: matId, sourceRoundId: roundId, sourceQuestionNo: no, gradingRubric: LONG("문항배점표" + no), materialTitle: "자료 " + matId, ...over,
});

// ───────────────────────── Property 34 ─────────────────────────

test("Property 34: 자료를 회차 문서로 나눠도 합치면 같고 색인에는 원문이 없다", () => {
  forAll("P34", (r) => {
    const nMat = int(r, 1, 4);
    const lib = { studyMaterials: [], studyRounds: [], questions: [] };
    for (let m = 0; m < nMat; m++) {
      const mid = "mat_" + m + "_x" + int(r, 0, 9999);
      lib.studyMaterials.push(mkMat(mid, { title: text(r, { max: 30, wellFormed: true }) }));
      const nR = int(r, 0, 3);
      for (let k = 1; k <= nR; k++) {
        // 회차 id는 자료마다 겹친다("r1"). 자료 id와 묶여야 서로 덮지 않는다.
        lib.studyRounds.push(mkRound(mid, "r" + k, k, { title: text(r, { max: 20, wellFormed: true }) }));
        const nQ = int(r, 0, 3);
        for (let q = 1; q <= nQ; q++) lib.questions.push(mkQ(mid, "r" + k, q, { question: LONG("문제") + text(r, { max: 80, wellFormed: true }) }));
      }
    }
    for (let i = 0; i < int(r, 0, 2); i++) lib.questions.push({ id: "manual_" + i, subject: "노동법", question: LONG("수동"), rubric: "x" }); // 수동 등록 문제(분할 대상 아님)
    if (r() < 0.3) lib.questions.push(mkQ("mat_none", "r1", 1)); // 회차를 찾을 수 없는 문항
    return lib;
  }, (lib) => {
    const before = JSON.stringify(lib);
    const parts = SPLIT.splitLibrary(lib, { hash: hashOf });
    assert.equal(JSON.stringify(lib), before, "분할은 원본을 바꾸지 않는다");
    const joined = SPLIT.joinLibrary(clone(parts.roundDocs).reverse(), clone(parts.indexDocs)); // 문서 순서와 무관
    const byId = (list, f) => list.slice().sort((a, b) => String(f(a)).localeCompare(String(f(b))));
    const rk = (x) => x.materialId + "~" + x.roundId;
    same(byId(joined.studyRounds, rk), byId(lib.studyRounds, rk), "회차");
    const roundKeys = new Set(lib.studyRounds.map(rk));
    const libQs = lib.questions.filter((q) => q.sourceMaterialId && roundKeys.has(q.sourceMaterialId + "~" + q.sourceRoundId));
    same(byId(joined.questions, (q) => q.id), byId(libQs, (q) => q.id), "회차에 속한 문항");
    const withRounds = new Set(lib.studyRounds.map((x) => x.materialId));
    same(byId(joined.studyMaterials, (m) => m.materialId), byId(lib.studyMaterials.filter((m) => withRounds.has(m.materialId)), (m) => m.materialId), "회차가 있는 자료");
    same(parts.localOnly.materials.sort(), lib.studyMaterials.filter((m) => !withRounds.has(m.materialId)).map((m) => m.materialId).sort(), "회차가 없는 자료는 이 기기에만 남는다고 알린다");
    // 색인에는 긴 텍스트가 없다.
    const idx = JSON.stringify(parts.indexDocs);
    const longTexts = [];
    lib.studyRounds.forEach((x) => longTexts.push(x.instructorFeedback.text, x.gradingRubric.text, x.commonText));
    libQs.forEach((q) => longTexts.push(q.question, q.rubric, q.gradingRubric));
    for (const t of longTexts) assert.ok(!idx.includes(t.slice(0, 40)), "색인에 원문이 들어감: " + t.slice(0, 20));
    for (const d of parts.indexDocs) assert.ok(SPLIT.readLibraryIndexDoc(d), "색인 형식");
    // 같은 입력이면 같은 결과(결정적)
    same(SPLIT.splitLibrary(lib, { hash: hashOf }), parts);
  });
});

test("joinLibrary: 색인과 판·해시가 다른 상세 문서(반쪽 쓰기)와 삭제 표시한 회차는 없는 것으로 본다", () => {
  const lib = { studyMaterials: [mkMat("mA")], studyRounds: [mkRound("mA", "r1", 1), mkRound("mA", "r2", 2)], questions: [mkQ("mA", "r1", 1), mkQ("mA", "r2", 1)] };
  const parts = SPLIT.splitLibrary(lib, { hash: hashOf });
  const idx = clone(parts.indexDocs);
  idx[0].rev = 2; // 색인만 새 판(상세 문서는 옛 판)
  idx[1].status = "deleted";
  const j = SPLIT.joinLibrary(parts.roundDocs, idx);
  same(j, { studyMaterials: [], studyRounds: [], questions: [] });
});

test("planRoundWrite: 회차 문서가 안전 한도를 넘으면 자르지 않고 거부하고, 경로는 uid·자료 id·회차 id로만 만든다", () => {
  const round = mkRound("mA", "r1", 1);
  const content = { status: "active", round, questions: [mkQ("mA", "r1", 1)], material: mkMat("mA") };
  const ok = SPLIT.planRoundWrite({ uid: "A", key: "mA~r1", materialId: "mA", roundId: "r1", rev: 1, hash: hashOf(content), savedAt: 5, content });
  assert.ok(ok.ok);
  assert.equal(ok.roundPath, "users/A/rounds/mA~r1"); assert.equal(ok.indexPath, "users/A/libraryIndex/mA~r1");
  same(Object.keys(ok.roundDoc).sort(), ["hash", "material", "materialId", "questions", "rev", "round", "roundId", "roundKey", "savedAt", "status", "v"]);
  same(Object.keys(ok.indexDoc).sort(), ["bytes", "hash", "materialId", "rev", "roundId", "roundKey", "savedAt", "status", "summary", "v"]);
  assert.equal(ok.indexDoc.rev, ok.roundDoc.rev); assert.equal(ok.indexDoc.hash, ok.roundDoc.hash);
  assert.ok(!JSON.stringify(ok.indexDoc).includes(round.commonText.slice(0, 30)));
  const huge = { ...content, questions: [mkQ("mA", "r1", 1, { rubric: "가".repeat(400000) })] };
  const big = SPLIT.planRoundWrite({ uid: "A", key: "mA~r1", materialId: "mA", roundId: "r1", rev: 1, hash: "h", content: huge });
  assert.equal(big.ok, false); assert.equal(big.reason, "too_large"); assert.ok(big.bytes > SPLIT.SAFE_BYTES);
  assert.equal(huge.questions[0].rubric.length, 400000, "원문은 그대로");
  for (const bad of [{ uid: "A/../B" }, { key: "mA~r2" }, { materialId: "m/A", key: "m/A~r1" }, { rev: 0 }, { hash: "" }]) {
    assert.equal(SPLIT.planRoundWrite({ uid: "A", key: "mA~r1", materialId: "mA", roundId: "r1", rev: 1, hash: "h", content, ...bad }).ok, false, JSON.stringify(bad));
  }
  assert.equal(SPLIT.roundKeyOf("mat_a_1", "r1"), "mat_a_1~r1");
  assert.equal(SPLIT.roundKeyOf("mat/a", "r1"), null);
});

test("decideRoundWrite: 판 번호 크기가 아니라 바탕 판·자기 판·해시로 정한다", () => {
  const D = (o) => SPLIT.decideRoundWrite(o);
  assert.equal(D({ serverRev: null, hash: "h" }), "write");
  assert.equal(D({ serverRev: 3, serverHash: "h", hash: "h", baseRev: 1 }), "already");
  assert.equal(D({ serverRev: 3, serverHash: "x", hash: "h", baseRev: 3 }), "write");
  assert.equal(D({ serverRev: 4, serverHash: "x", hash: "h", baseRev: 3 }), "conflict", "다른 기기가 먼저 고침");
  assert.equal(D({ serverRev: 4, serverHash: "x", hash: "h", baseRev: 3, serverIsOwn: true }), "write", "응답 유실 뒤 자기 판");
  assert.equal(D({ serverRev: 3, serverHash: "x", hash: "h", baseRev: null }), "conflict", "새 회차인데 서버에 다른 내용");
});

// ───────────────────────── 가짜 환경 ─────────────────────────

function makeStore() {
  const dbs = new Map();
  const s = {
    dbs, failPut: null, holdPut: null, puts: 0,
    db: (uid) => { if (!dbs.has(uid)) dbs.set(uid, new Map()); return dbs.get(uid); },
    list: async (uid) => [...s.db(uid).values()].map(clone),
    put: async (uid, row) => {
      if (s.holdPut) await s.holdPut;
      if (s.failPut && s.failPut(row)) throw Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" });
      s.puts++;
      s.db(uid).set(row.materialId, clone(row));
    },
  };
  return s;
}

function makeServer() {
  const docs = new Map();
  const listeners = [];
  const srv = {
    docs, failCommit: null, ackLost: false, commits: 0, txReads: 0, getReads: 0, beforeApply: null, listeners,
    notify() { for (const l of listeners) l.next(srv.snap(l.path)); },
    snap(path) {
      const out = [];
      for (const [p, d] of docs) if (p.startsWith(path + "/") && p.split("/").length === path.split("/").length + 1) out.push({ data: () => clone(d) });
      return { forEach: (fn) => out.forEach(fn) };
    },
    runTransaction: async (fn) => {
      const writes = [];
      const tx = {
        get: async (ref) => { srv.txReads++; const d = docs.get(ref.path); return { exists: () => d !== undefined, data: () => clone(d) }; },
        set: (ref, data, opts) => { assert.ok(!opts, "회차 문서·색인은 병합 없이 통째로 쓴다"); writes.push({ path: ref.path, data: clone(data) }); },
      };
      const out = await fn(tx);
      if (srv.failCommit) throw Object.assign(new Error(srv.failCommit), { code: srv.failCommit });
      if (srv.beforeApply) { const f = srv.beforeApply; srv.beforeApply = null; await f(); }
      for (const w of writes) docs.set(w.path, w.data);
      if (writes.length) { srv.commits++; srv.notify(); }
      if (srv.ackLost) throw Object.assign(new Error("deadline-exceeded"), { code: "deadline-exceeded" });
      return out;
    },
    getDoc: async (ref) => { srv.getReads++; const d = docs.get(ref.path); return { exists: () => d !== undefined, data: () => clone(d) }; },
    onSnapshot: (coll, next, error) => { const l = { path: coll.path, next, error }; listeners.push(l); next(srv.snap(coll.path)); return () => listeners.splice(listeners.indexOf(l), 1); },
  };
  return srv;
}

const adapterFor = (srv, uid, guard) => LIBS.firestoreAdapter({
  uid, isCurrent: () => guard.uid === uid && guard.live,
  runTransaction: srv.runTransaction, ref: (path) => ({ path }), coll: (path) => ({ path }), getDoc: srv.getDoc, onSnapshot: srv.onSnapshot,
});

/** app.js의 저장·병합 순서를 흉내 낸다: saveDB = capture → 기존 구조(legacyView)를 localStorage에, cpla-library-changed → 병합. */
function makeEnv(o) {
  const opts = o || {};
  const store = opts.store || makeStore();
  const srv = opts.srv || makeServer();
  const events = [];
  const env = { name: opts.env === undefined ? "qa" : opts.env };
  const app = { db: null, local: null };
  const ls = LIBS.create({
    store, env: () => env.name, now: (() => { let t = 1000; return () => ++t; })(),
    emit: (type, detail) => { events.push({ type, detail: clone(detail) }); if (type === "cpla-library-changed" && app.db && detail.uid === ls.uid()) ls.mergeInto(app.db); },
  });
  const guard = { uid: null, live: true };
  app.save = () => { ls.capture(app.db); app.local = JSON.stringify(ls.legacyView(app.db)); return true; };
  app.legacy = () => JSON.parse(JSON.stringify(ls.legacyView(app.db)));
  const login = async (uid, legacy, lo) => {
    guard.uid = uid; guard.live = true;
    app.db = clone(legacy || { history: [], questions: [], flashcards: [] });
    ls.open(uid);
    if (!(lo && lo.offline)) ls.connect(adapterFor(srv, uid, guard));
    await ls.ready(); await settle();
  };
  return { store, srv, events, env, ls, guard, app, login };
}

/** study-library의 등록 순서를 흉내 낸다: 새 자료 claimMaterial → 기록 → 저장, 새 회차 claimRound → 회차·문항 → 저장. */
function addSplitMaterial(e, matId, nRounds, nQ) {
  const { app, ls } = e;
  assert.ok(ls.claimMaterial(matId), "claimMaterial");
  if (!Array.isArray(app.db.studyMaterials)) app.db.studyMaterials = [];
  app.db.studyMaterials.push(mkMat(matId));
  app.save();
  if (!Array.isArray(app.db.studyRounds)) app.db.studyRounds = [];
  for (let k = 1; k <= nRounds; k++) {
    assert.ok(ls.claimRound(matId, "r" + k), "claimRound");
    app.db.studyRounds.push(mkRound(matId, "r" + k, k));
    for (let q = 1; q <= (nQ || 1); q++) app.db.questions.push(mkQ(matId, "r" + k, q));
    app.save();
  }
}
const roundDoc = (e, uid, key) => e.srv.docs.get("users/" + uid + "/rounds/" + key);
const indexDoc = (e, uid, key) => e.srv.docs.get("users/" + uid + "/libraryIndex/" + key);
const row = (e, uid, key) => e.store.db(uid).get("libround:" + key);
const LEGACY = () => ({
  history: [{ id: 1, subject: "노동법", sourceRoundId: "r1", sourceMaterialId: "mOld", score: 70, question: "옛 문제" }], flashcards: [],
  questions: [{ id: "manual1", subject: "노동법", question: "수동 문제", rubric: "수동 기준" }, mkQ("mOld", "r1", 1, { id: "oldq1" })],
  studyMaterials: [mkMat("mOld")], studyRounds: [mkRound("mOld", "r1", 1)],
});

// ───────────────────────── 기존 데이터 호환 ─────────────────────────

test("신규 회차만 분리 저장: 기존 자료·문항은 옮기지 않고, 본문서(기존 구조) 값은 그대로이며, 화면에는 함께 보인다", async () => {
  const e = makeEnv();
  await e.login("A", LEGACY());
  const before = JSON.stringify(e.app.db);
  assert.equal(e.ls.legacyView(e.app.db), e.app.db, "분리 자료가 없으면 같은 객체(2E 이전과 같은 값)");
  addSplitMaterial(e, "mat_new_1", 2, 2);
  await settle();
  assert.equal(JSON.stringify(e.app.legacy()), before, "본문서·localStorage 값에 신규 회차가 들어가지 않는다(중복 저장 없음)");
  assert.equal(e.app.local, before);
  // 화면(메모리 db)에는 함께 보인다
  assert.equal(e.app.db.questions.length, 2 + 4);
  assert.ok(e.app.db.studyRounds.some((r) => r.materialId === "mat_new_1" && r.roundId === "r1") && e.app.db.studyRounds.some((r) => r.materialId === "mOld" && r.roundId === "r1"), "회차 id가 같아도 자료별로 따로");
  // 기기 저장소와 클라우드에 회차마다 상세 문서 + 색인
  for (const k of ["mat_new_1~r1", "mat_new_1~r2"]) {
    assert.ok(row(e, "A", k) && row(e, "A", k).synced, "기기 사본(동기화됨) " + k);
    const rd = roundDoc(e, "A", k), ix = indexDoc(e, "A", k);
    assert.ok(rd && ix, "회차 문서·색인 " + k);
    assert.equal(rd.rev, ix.rev); assert.equal(rd.hash, ix.hash);
    assert.equal(rd.questions.length, 2); assert.equal(rd.material.materialId, "mat_new_1");
    assert.ok(!JSON.stringify(ix).includes(rd.questions[0].question.slice(0, 30)), "색인에 원문 없음");
  }
  assert.ok(![...e.srv.docs.keys()].some((p) => p === "users/A" || p.includes("mOld")), "본문서와 기존 자료는 이 경로로 쓰지 않는다");
});

test("기존 구조에 배열이 없던 사용자: 본문서에는 빈 배열만 생기고 신규 자료는 들어가지 않는다", async () => {
  const e = makeEnv();
  await e.login("A", { history: [], questions: [{ id: "m1", question: "수동", rubric: "" }], flashcards: [] });
  addSplitMaterial(e, "mat_new_2", 1, 1);
  const lv = e.app.legacy();
  same(lv.questions, [{ id: "m1", question: "수동", rubric: "" }]);
  same([lv.studyMaterials, lv.studyRounds], [[], []], "학습자료실이 만든 빈 배열만 남는다(분리 자료 없음)");
  // 다시 열면(새로고침) 합친 뷰를 만들며 생긴 배열은 키째 빠진다
  const e2 = makeEnv({ store: e.store, srv: e.srv });
  await e2.login("A", { history: [], questions: [{ id: "m1", question: "수동", rubric: "" }], flashcards: [] });
  assert.equal(e2.app.db.studyMaterials.length, 1);
  same(Object.keys(e2.app.legacy()).sort(), ["flashcards", "history", "questions"]);
});

test("신규 자료 수정은 기존 저장 경로로 가지 않는다: 문항 수정·자료 수정·회차 수정이 회차 문서의 새 판이 된다", async () => {
  const e = makeEnv();
  await e.login("A", LEGACY());
  addSplitMaterial(e, "mat_e", 1, 2);
  await settle();
  const legacyBefore = JSON.stringify(e.app.legacy());
  const k = "mat_e~r1";
  assert.equal(row(e, "A", k).rev, 1);
  // app.js saveExamEdit처럼 문항을 새 객체로 바꾼다(markEdited)
  const i = e.app.db.questions.findIndex((q) => q.sourceMaterialId === "mat_e");
  e.app.db.questions[i] = CORE.markEdited(e.app.db.questions[i], "question", "sourceOriginalQuestion", "고친 문제");
  e.app.save(); await settle();
  assert.equal(row(e, "A", k).rev, 2);
  assert.equal(roundDoc(e, "A", k).questions.find((q) => q.id === e.app.db.questions[i].id).question, "고친 문제");
  // 자리에서 고치는 경우(persistDrafts처럼)
  e.app.db.studyRounds.find((r) => r.materialId === "mat_e").title = "고친 제목";
  e.app.save(); await settle();
  assert.equal(roundDoc(e, "A", k).round.title, "고친 제목"); assert.equal(indexDoc(e, "A", k).summary.title, "고친 제목");
  // 자료 레코드만 고치면 그 자료의 회차 하나에 싣는다
  e.app.db.studyMaterials.find((m) => m.materialId === "mat_e").title = "새 자료명";
  e.app.save(); await settle();
  assert.equal(roundDoc(e, "A", k).material.title, "새 자료명");
  // 바뀌지 않은 저장은 판을 올리지 않는다
  const rev = row(e, "A", k).rev, commits = e.srv.commits;
  e.app.save(); e.app.save(); await settle();
  assert.equal(row(e, "A", k).rev, rev); assert.equal(e.srv.commits, commits);
  assert.equal(JSON.stringify(e.app.legacy()), legacyBefore, "기존 구조 값은 한 번도 바뀌지 않았다");
});

test("없어진 항목을 삭제로 보지 않는다: 백업 가져오기·클라우드 값 교체로 배열이 바뀌어도 신규 자료는 그대로 다시 합쳐진다", async () => {
  const e = makeEnv();
  await e.login("A", LEGACY());
  addSplitMaterial(e, "mat_k", 2, 1);
  await settle();
  const revs = ["mat_k~r1", "mat_k~r2"].map((k) => row(e, "A", k).rev), commits = e.srv.commits;
  // replaceAppDB: 다른 기기가 올린 본문서 값(분리 자료 없음)으로 교체
  const cloud = LEGACY(); cloud.questions.push({ id: "fromB", question: "다른 기기 수동 문제" });
  e.app.db = clone(cloud); e.ls.noteLegacy(cloud); e.ls.mergeInto(e.app.db);
  e.app.save(); await settle();
  assert.ok(e.app.db.questions.some((q) => q.id === "fromB") && e.app.db.questions.filter((q) => q.sourceMaterialId === "mat_k").length === 2);
  // setAppDB(가져오기): 이 기기 분리 자료가 든 백업(내용을 바꿔 둠) + 옛 형식
  const backup = clone(e.app.db);
  backup.questions.forEach((q) => { if (q.sourceMaterialId === "mat_k") q.question = "백업의 옛 내용"; });
  backup.studyRounds = backup.studyRounds.filter((r) => r.materialId !== "mat_k" || r.roundId === "r1");
  const src = e.ls.stripSplit(backup);
  assert.ok(!JSON.stringify(src).includes("mat_k"), "가져오는 값에서 분리 자료를 뺀다");
  e.app.db = { ...e.app.db, ...src }; e.ls.noteLegacy(src); e.ls.mergeInto(e.app.db);
  e.app.save(); await settle();
  same(["mat_k~r1", "mat_k~r2"].map((k) => row(e, "A", k).rev), revs, "판이 오르지 않는다");
  assert.equal(e.srv.commits, commits, "클라우드에 아무것도 쓰지 않는다");
  assert.ok(!e.app.db.questions.some((q) => q.question === "백업의 옛 내용"), "복구가 신규 자료를 바꾸지 않는다");
  assert.equal(e.app.db.studyRounds.filter((r) => r.materialId === "mat_k").length, 2, "복구가 신규 자료를 지우지 않는다");
});

test("같은 회차 키가 기존 구조에도 있으면 기존 자료가 우선이고 신규 자료는 숨기되 지우지 않는다(본문서 유실 방지)", async () => {
  const e = makeEnv();
  await e.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(e, "mat_s", 1, 1);
  await settle();
  // 다른 기기(쓰기 꺼짐)가 같은 자료 id·회차 id로 기존 구조에 저장한 값이 클라우드 본문서로 들어온다
  const legacyRound = mkRound("mat_s", "r1", 1, { title: "기존 구조 판" });
  const legacyQ = mkQ("mat_s", "r1", 1, { id: "legacy_q" });
  const cloud = { history: [], questions: [legacyQ], flashcards: [], studyRounds: [legacyRound] };
  e.app.db = clone(cloud); e.ls.noteLegacy(cloud); e.ls.mergeInto(e.app.db);
  e.app.save(); await settle();
  const lv = e.app.legacy();
  same(lv.studyRounds, [legacyRound], "기존 구조 회차가 본문서에 남는다");
  same(lv.questions, [legacyQ]);
  assert.ok(row(e, "A", "mat_s~r1").status === "active" && row(e, "A", "mat_s~r1").questions.length === 1, "신규 자료는 지우지 않는다");
  assert.ok(e.events.some((x) => x.type === "cpla-library-status" && x.detail.state === "shadowed"), "숨겼다고 알린다");
});

// ───────────────────────── 삭제 표시 ─────────────────────────

test("자료 삭제: 회차를 status:deleted로 표시하고(내용 보존) 색인을 같은 판으로 바꾸며, 응시 선택에서 빠지고 응시 기록은 그대로다", async () => {
  const e = makeEnv();
  await e.login("A", LEGACY());
  addSplitMaterial(e, "mat_d", 2, 1);
  await settle();
  const keys = e.ls.keysOfMaterial("mat_d");
  same(keys.sort(), ["mat_d~r1", "mat_d~r2"]);
  const historyBefore = JSON.stringify(e.app.db.history);
  const res = await e.ls.deleteRounds(keys);
  assert.ok(res.ok); same(res.failed, []);
  assert.ok(await e.ls.deleteMaterialRecord("mat_d"));
  await e.ls.flush(); await settle();
  for (const k of keys) {
    assert.equal(row(e, "A", k).status, "deleted");
    assert.equal(roundDoc(e, "A", k).status, "deleted"); assert.equal(indexDoc(e, "A", k).status, "deleted");
    assert.equal(roundDoc(e, "A", k).rev, indexDoc(e, "A", k).rev);
    assert.equal(roundDoc(e, "A", k).questions.length, 1, "물리적으로 지우지 않는다(내용 보존)");
  }
  assert.ok(!e.app.db.questions.some((q) => q.sourceMaterialId === "mat_d"), "응시 선택(문항 목록)에서 빠진다");
  assert.ok(!e.app.db.studyMaterials.some((m) => m.materialId === "mat_d") && !e.app.db.studyRounds.some((r) => r.materialId === "mat_d"));
  assert.equal(JSON.stringify(e.app.db.history), historyBefore, "응시 기록·채점 결과는 그대로");
  same(e.ls.stateCounts(keys).synced, 2);
  // 다른 기기에서 열어도 삭제된 회차는 보이지 않는다
  const b = makeEnv({ srv: e.srv });
  await b.login("A", LEGACY());
  assert.ok(!b.app.db.questions.some((q) => q.sourceMaterialId === "mat_d"));
});

test("여러 회차 삭제 중 일부가 기기 저장에 실패하면 성공으로 보지 않고, 실패한 회차는 그대로 남는다", async () => {
  const e = makeEnv();
  await e.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(e, "mat_p", 3, 1);
  await settle();
  e.store.failPut = (r) => r.key === "mat_p~r2" && r.status === "deleted";
  const res = await e.ls.deleteRounds(e.ls.keysOfMaterial("mat_p"));
  assert.equal(res.ok, false);
  same(res.failed, ["mat_p~r2"]);
  assert.equal(row(e, "A", "mat_p~r2").status, "active", "실패한 회차는 기기에서도 삭제 전 상태");
  assert.ok(e.app.db.studyRounds.some((r) => r.roundId === "r2" && r.materialId === "mat_p"), "화면에도 남는다");
  e.store.failPut = null;
  await e.ls.flush(); await settle();
  assert.equal(indexDoc(e, "A", "mat_p~r2").status, "active", "클라우드도 그대로");
  // 클라우드 반영이 일부만 되면 완료로 세지 않는다
  e.srv.failCommit = "unavailable";
  const r2 = await e.ls.deleteRounds(["mat_p~r2"]);
  assert.ok(r2.ok);
  await e.ls.flush(); await settle();
  const c = e.ls.stateCounts(["mat_p~r1", "mat_p~r2"]);
  assert.equal(c.synced, 1); assert.match(c.text, /실패|대기/);
});

test("문제 관리 삭제: 신규 회차 문항은 회차 문서에서 빠지고, 기존 구조 문항은 이 저장소가 건드리지 않는다", async () => {
  const e = makeEnv();
  await e.login("A", LEGACY());
  addSplitMaterial(e, "mat_q", 1, 2);
  await settle();
  const q = e.app.db.questions.find((x) => x.sourceMaterialId === "mat_q");
  assert.equal(e.ls.removeQuestion("oldq1"), false);
  assert.equal(e.ls.removeQuestion(q.id), true);
  e.app.db.questions = e.app.db.questions.filter((x) => x.id !== q.id); e.app.save(); await settle();
  assert.equal(roundDoc(e, "A", "mat_q~r1").questions.length, 1);
  assert.ok(!roundDoc(e, "A", "mat_q~r1").questions.some((x) => x.id === q.id));
});

// ───────────────────────── 데이터 안전성 ─────────────────────────

test("같은 기기에서 저장 완료 전 수정: 전송 중에 고친 내용도 유실되지 않고, 보낸 판만 동기화됨으로 바뀐다", async () => {
  const e = makeEnv();
  await e.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(e, "mat_f", 1, 1);
  await settle();
  const k = "mat_f~r1";
  let release;
  e.srv.beforeApply = async () => {
    // 서버가 rev 2를 반영하기 직전에 이 기기에서 다시 고친다(rev 3)
    e.app.db.studyRounds.find((r) => r.materialId === "mat_f").title = "세 번째";
    e.app.save();
    await new Promise((r) => { release = r; setTimeout(r, 0); });
  };
  e.app.db.studyRounds.find((r) => r.materialId === "mat_f").title = "두 번째";
  e.app.save();
  await settle(); await e.ls.flush(); await settle();
  assert.equal(row(e, "A", k).rev, 3);
  assert.equal(row(e, "A", k).round.title, "세 번째", "기기 사본은 마지막 수정");
  assert.equal(roundDoc(e, "A", k).round.title, "세 번째", "결국 마지막 수정이 올라간다");
  assert.equal(row(e, "A", k).synced, true);
  assert.ok(release);
});

test("오프라인 저장 → 재연결: 기기에 먼저 저장하고 연결되면 올린다. 응답 유실·재시도에도 문서는 회차마다 하나다", async () => {
  const e = makeEnv();
  await e.login("A", { history: [], questions: [], flashcards: [] }, { offline: true });
  addSplitMaterial(e, "mat_o", 1, 1);
  await settle();
  const k = "mat_o~r1";
  assert.ok(row(e, "A", k) && !row(e, "A", k).synced, "오프라인: 기기에 미동기화로 저장");
  assert.equal(e.srv.docs.size, 0);
  assert.ok(e.ls.pendingCount() > 0, "로그아웃 경고 대상");
  e.srv.ackLost = true;
  e.ls.connect(adapterFor(e.srv, "A", e.guard)); await settle(); await e.ls.flush(); await settle();
  assert.ok(roundDoc(e, "A", k), "서버에는 반영됨");
  assert.equal(row(e, "A", k).synced, false, "응답을 못 받았으니 아직 동기화됨이 아니다");
  e.srv.ackLost = false;
  const commits = e.srv.commits;
  await e.ls.flush(); await settle();
  assert.equal(row(e, "A", k).synced, true);
  assert.equal(e.srv.commits, commits, "같은 내용은 다시 쓰지 않는다(already)");
  assert.equal([...e.srv.docs.keys()].filter((p) => p.includes("/rounds/")).length, 1);
  assert.equal(e.ls.pendingCount(), 0);
});

test("충돌: 다른 기기가 먼저 고친 회차는 덮어쓰지 않고 이 기기 자료를 보존하며 자동으로 다시 보내지 않는다", async () => {
  const srv = makeServer();
  const a = makeEnv({ srv });
  await a.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(a, "mat_c", 1, 1);
  await settle();
  const k = "mat_c~r1";
  const b = makeEnv({ srv });
  await b.login("A", { history: [], questions: [], flashcards: [] });
  assert.equal(b.app.db.studyRounds.find((r) => r.materialId === "mat_c").title, "1회", "다른 기기에서 조회");
  b.ls.disconnect(); // B 오프라인
  a.app.db.studyRounds.find((r) => r.materialId === "mat_c").title = "A가 고침"; a.app.save(); await settle(); await a.ls.flush(); await settle();
  b.app.db.studyRounds.find((r) => r.materialId === "mat_c").title = "B가 고침"; b.app.save(); await settle();
  b.ls.connect(adapterFor(srv, "A", b.guard)); await settle(); await b.ls.flush(); await settle();
  assert.equal(roundDoc(b, "A", k).round.title, "A가 고침", "서버는 덮이지 않는다");
  assert.equal(row(b, "A", k).round.title, "B가 고침", "B 기기 자료는 보존");
  assert.ok(row(b, "A", k).conflict);
  assert.equal(b.app.db.studyRounds.find((r) => r.materialId === "mat_c").title, "B가 고침", "원격 값으로 자동 교체하지 않는다");
  const commits = srv.commits;
  await b.ls.flush(); b.app.save(); await settle();
  assert.equal(srv.commits, commits, "충돌 회차는 다시 보내지 않는다");
  assert.ok(b.events.some((x) => x.type === "cpla-library-status" && x.detail.state === "conflict" && /덮어쓰지 않습니다/.test(x.detail.message)));
  assert.ok(b.ls.pendingCount() > 0);
});

test("읽기 최소화: 다른 기기는 색인 판이 새것일 때만 상세 문서를 읽고, 다시 열 때는 기기 사본을 쓴다", async () => {
  const srv = makeServer();
  const a = makeEnv({ srv });
  await a.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(a, "mat_r", 3, 1);
  await settle();
  const bStore = makeStore();
  const b = makeEnv({ srv, store: bStore });
  srv.getReads = 0;
  await b.login("A", { history: [], questions: [], flashcards: [] });
  assert.equal(srv.getReads, 3, "처음에는 회차마다 1번");
  assert.equal(b.app.db.questions.length, 3, "다른 기기에서 문항 조회");
  srv.notify(); await settle();
  assert.equal(srv.getReads, 3, "판이 그대로면 다시 읽지 않는다");
  a.app.db.studyRounds.find((r) => r.materialId === "mat_r" && r.roundId === "r2").title = "변경"; a.app.save(); await settle(); await a.ls.flush(); await settle();
  assert.equal(srv.getReads, 4, "바뀐 회차 하나만 읽는다");
  assert.equal(b.app.db.studyRounds.find((r) => r.roundId === "r2").title, "변경");
  const b2 = makeEnv({ srv, store: bStore });
  srv.getReads = 0;
  await b2.login("A", { history: [], questions: [], flashcards: [] });
  assert.equal(srv.getReads, 0, "다시 열면 기기 사본을 쓴다(색인 구독만)");
  assert.equal(b2.app.db.questions.length, 3);
});

test("900KiB 초과: 원문을 자르지 않고 기기에 보존하며 클라우드에 올리지 않고 사유를 알린다", async () => {
  const e = makeEnv();
  await e.login("A", { history: [], questions: [], flashcards: [] });
  assert.ok(e.ls.claimMaterial("mat_big"));
  e.app.db.studyMaterials = [mkMat("mat_big")];
  assert.ok(e.ls.claimRound("mat_big", "r1"));
  e.app.db.studyRounds = [mkRound("mat_big", "r1", 1)];
  const big = "판".repeat(350000);
  e.app.db.questions.push(mkQ("mat_big", "r1", 1, { rubric: big }));
  e.app.save(); await settle(); await e.ls.flush(); await settle();
  const r = row(e, "A", "mat_big~r1");
  assert.ok(r, "기기에 저장");
  assert.equal(r.questions[0].rubric.length, big.length, "자르지 않는다");
  assert.equal(r.cloudBlocked, "too_large");
  assert.equal(roundDoc(e, "A", "mat_big~r1"), undefined, "클라우드에 올리지 않는다");
  assert.equal(e.ls.statusOf("mat_big", "r1").state, "too_large");
  assert.match(e.ls.statusOf("mat_big", "r1").label, /이 기기에만 저장/);
  assert.ok(e.events.some((x) => x.type === "cpla-library-status" && x.detail.state === "too_large" && /900KB/.test(x.detail.message)));
  const rep = e.ls.sizeReport();
  assert.equal(rep[0].overLimit, true); assert.ok(!JSON.stringify(rep).includes("판판판"), "크기 보고에 원문 없음");
});

test("새 버전 앱이 쓴 문서: 읽거나 덮지 않고 새로고침을 안내한다(자동 새로고침 없음)", async () => {
  const srv = makeServer();
  srv.docs.set("users/A/libraryIndex/mat_v~r1", { v: 2, roundKey: "mat_v~r1", rev: 9 });
  const e = makeEnv({ srv });
  await e.login("A", { history: [], questions: [], flashcards: [] });
  const n = e.events.filter((x) => x.type === "cpla-library-status" && x.detail.state === "newer_version");
  assert.equal(n.length, 1);
  assert.match(n[0].detail.message, /새로고침하면 볼 수 있습니다/);
  assert.match(n[0].detail.message, /작성 중인 답안은 이 기기에 자동 저장/);
  const plan = SPLIT.planRoundWrite({ uid: "A", key: "mat_v~r1", materialId: "mat_v", roundId: "r1", rev: 1, hash: "h", content: { status: "active", round: { roundId: "r1" }, questions: [], material: null } });
  const res = await adapterFor(srv, "A", e.guard).commit(plan, {});
  assert.equal(res.v, "conflict"); assert.equal(srv.docs.get("users/A/libraryIndex/mat_v~r1").v, 2, "새 형식 문서를 덮지 않는다");
});

// ───────────────────────── 계정 분리 ─────────────────────────

test("계정 전환: 이전 계정 자료가 화면·저장소·클라우드 경로에 남거나 섞이지 않는다", async () => {
  const srv = makeServer();
  const store = makeStore();
  const e = makeEnv({ srv, store });
  await e.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(e, "mat_a", 1, 1);
  // 전송이 끝나기 전에 B로 바꾼다
  e.guard.live = false;
  await e.login("B", { history: [], questions: [], flashcards: [] });
  await settle();
  assert.ok(!JSON.stringify(e.app.db).includes("mat_a"), "B 화면에 A 자료 없음");
  assert.equal(e.ls.pendingCount(), 0);
  assert.ok(![...srv.docs.keys()].some((p) => p.startsWith("users/B/")), "A 자료를 B 경로에 쓰지 않는다");
  assert.ok(![...store.db("B").values()].length, "B 기기 저장소에 A 자료 없음");
  assert.equal(e.ls.connect(adapterFor(srv, "A", e.guard)), false, "다른 계정의 연결은 받지 않는다");
  assert.equal(e.ls.claimRound("mat_a", "r1"), true, "B에서 새 회차는 B의 것");
  // A로 돌아오면 A 자료가 다시 보이고 올라간다
  await e.login("A", { history: [], questions: [], flashcards: [] });
  await e.ls.flush(); await settle();
  assert.ok(e.app.db.questions.some((q) => q.sourceMaterialId === "mat_a"));
  assert.ok(roundDoc(e, "A", "mat_a~r1"));
  const ad = adapterFor(srv, "A", e.guard);
  const plan = SPLIT.planRoundWrite({ uid: "B", key: "mat_a~r1", materialId: "mat_a", roundId: "r1", rev: 5, hash: "h", content: { status: "active", round: {}, questions: [], material: null } });
  await assert.rejects(ad.commit(plan, {}), /path_mismatch/, "다른 계정 경로의 계획은 거부");
});

test("로그아웃(로컬 모드)과 쓰기 플래그: 로컬 모드·운영·미승인 환경에서는 새 자료를 분리하지 않고 기존 구조로 저장한다", async () => {
  for (const envName of ["prod", null, "unknown"]) {
    const e = makeEnv({ env: envName });
    await e.login("A", { history: [], questions: [], flashcards: [] });
    assert.equal(e.ls.claimMaterial("mat_x"), false, String(envName));
    assert.equal(e.ls.claimRound("mat_x", "r1"), false);
    e.app.db.studyMaterials = [mkMat("mat_x")]; e.app.db.studyRounds = [mkRound("mat_x", "r1", 1)]; e.app.db.questions.push(mkQ("mat_x", "r1", 1));
    e.app.save(); await settle();
    assert.equal(e.app.legacy().studyRounds.length, 1, "기존 구조로 저장(2E 이전과 같다)");
    assert.equal(e.store.db("A").size, 0); assert.equal(e.srv.docs.size, 0); assert.equal(e.srv.listeners.length, 0, "읽기도 끔");
  }
  const local = makeEnv();
  await local.login(null, { history: [], questions: [], flashcards: [] }, { offline: true });
  assert.equal(local.ls.claimMaterial("mat_y"), false, "로그아웃 상태");
  // 쓰기를 꺼도(운영) 이 기기에 이미 분리 저장된 자료는 계속 보이고, 고쳐도 기존 구조로 가지 않는다
  const store = makeStore();
  const q = makeEnv({ store });
  await q.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(q, "mat_z", 1, 1);
  await settle();
  const p = makeEnv({ store, env: "prod" });
  await p.login("A", { history: [], questions: [], flashcards: [] });
  assert.ok(p.app.db.questions.some((x) => x.sourceMaterialId === "mat_z"), "쓰기 플래그를 꺼도 기존 분리 자료 조회");
  p.app.db.questions.find((x) => x.sourceMaterialId === "mat_z").question = "운영에서 고침"; p.app.save(); await settle();
  assert.ok(!JSON.stringify(p.app.legacy()).includes("mat_z"), "기존 구조로 새지 않는다");
  assert.equal(store.db("A").get("libround:mat_z~r1").questions[0].question, "운영에서 고침");
  assert.equal(p.srv.commits, 0, "쓰기 꺼짐: 올리지 않는다");
  assert.ok(p.ls.claimRound("mat_z", "r2"), "분리 자료(PDF)의 새 회차는 쓰기 플래그와 관계없이 분리(기존 구조에 자료 레코드가 없다)");
});

test("기기 저장 실패: 화면의 자료는 지우지 않고 알리며, 다음 저장 때 다시 쓴다", async () => {
  const e = makeEnv();
  await e.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(e, "mat_w", 1, 1);
  await settle();
  e.store.failPut = (r) => r.kind === "libround";
  e.app.db.studyRounds[0].title = "저장 실패 중 수정"; e.app.save(); await settle();
  assert.equal(e.ls.statusOf("mat_w", "r1").state, "device_failed");
  assert.ok(e.events.some((x) => x.type === "cpla-library-status" && x.detail.state === "device_failed" && /IndexedDB/.test(x.detail.message)));
  assert.equal(e.app.db.studyRounds[0].title, "저장 실패 중 수정", "화면 값은 그대로");
  assert.ok(e.ls.pendingCount() > 0, "로그아웃 경고 대상");
  e.store.failPut = null;
  e.app.save(); await settle();
  assert.equal(row(e, "A", "mat_w~r1").round.title, "저장 실패 중 수정");
  assert.notEqual(e.ls.statusOf("mat_w", "r1").state, "device_failed");
});

// ───────────────────────── 2E 보완: 동시 수정 충돌 보호 ─────────────────────────

const roundIn = (e, mid, rid) => e.app.db.studyRounds.find((r) => r.materialId === mid && r.roundId === rid);
/** 편집 화면 저장: 화면을 연 때의 기준을 넘기고 저장한 뒤 새 기준을 받는다(study-library saveDbFor와 같은 순서). */
const saveWith = (e, mid, rid, tok) => { e.ls.useBase(mid, rid, tok); e.app.save(); return e.ls.baseToken(mid, rid) || tok; };

test("동시 수정: 두 기기가 같은 초기 회차를 열고 순차 저장하면, 뒤 기기가 앞 기기 판을 받은 뒤라도 덮지 않고 충돌로 보존한다", async () => {
  const srv = makeServer();
  const a = makeEnv({ srv });
  await a.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(a, "mat_cc", 1, 1);
  await settle();
  const b = makeEnv({ srv });
  await b.login("A", { history: [], questions: [], flashcards: [] });
  const k = "mat_cc~r1";
  // 두 기기가 같은 판(rev 1)에서 검토 화면을 연다
  let tokA = a.ls.baseToken("mat_cc", "r1");
  const tokB = b.ls.baseToken("mat_cc", "r1");
  same([tokA.base, tokB.base], [1, 1]);
  // A가 먼저 저장 → 서버 rev 2
  roundIn(a, "mat_cc", "r1").title = "A 수정";
  tokA = saveWith(a, "mat_cc", "r1", tokA); await settle(); await a.ls.flush(); await settle();
  assert.equal(roundDoc(a, "A", k).round.title, "A 수정");
  // B는 A의 판을 받았다(화면 DB도 A 판으로 바뀜). 그러나 B의 검토 화면은 rev 1에서 연 것이다.
  assert.equal(row(b, "A", k).rev, 2); assert.equal(roundIn(b, "mat_cc", "r1").title, "A 수정");
  const commits = srv.commits;
  roundIn(b, "mat_cc", "r1").title = "B 수정";
  saveWith(b, "mat_cc", "r1", tokB); await settle(); await b.ls.flush(); await settle();
  assert.equal(roundDoc(b, "A", k).round.title, "A 수정", "서버의 A 수정을 덮지 않는다");
  assert.equal(srv.commits, commits, "B는 쓰지 않았다");
  assert.equal(row(b, "A", k).round.title, "B 수정", "B 기기의 미동기화 자료 보존");
  assert.ok(row(b, "A", k).conflict, "충돌로 남는다");
  assert.equal(row(b, "A", k).baseRev, 1, "바탕 판은 B가 화면을 연 rev 1");
  assert.ok(b.events.some((x) => x.type === "cpla-library-status" && x.detail.state === "conflict"));
  await b.ls.flush(); b.app.save(); await settle();
  assert.equal(srv.commits, commits, "자동으로 다시 보내지 않는다");
  // A는 같은 화면에서 이어 저장해도 자기 저장을 충돌로 보지 않는다(저장한 판이 새 기준)
  roundIn(a, "mat_cc", "r1").title = "A 두 번째";
  tokA = saveWith(a, "mat_cc", "r1", tokA); await settle(); await a.ls.flush(); await settle();
  assert.equal(roundDoc(a, "A", k).round.title, "A 두 번째"); assert.ok(!row(a, "A", k).conflict);
});

test("동시 수정: 같은 내용이면 충돌이 아니고, 다른 기기 판을 받지 않았으면 기존 판단(바탕 판 비교)과 같다", async () => {
  const srv = makeServer();
  const a = makeEnv({ srv });
  await a.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(a, "mat_sm", 1, 1);
  await settle();
  const b = makeEnv({ srv });
  await b.login("A", { history: [], questions: [], flashcards: [] });
  const tokA = a.ls.baseToken("mat_sm", "r1"), tokB = b.ls.baseToken("mat_sm", "r1");
  roundIn(a, "mat_sm", "r1").title = "같은 수정";
  saveWith(a, "mat_sm", "r1", tokA); await settle(); await a.ls.flush(); await settle();
  roundIn(b, "mat_sm", "r1").title = "같은 수정"; // B가 받은 판과 내용이 같다
  saveWith(b, "mat_sm", "r1", tokB); await settle(); await b.ls.flush(); await settle();
  assert.equal(row(b, "A", "mat_sm~r1").rev, 2, "내용이 같으면 새 판을 만들지 않는다");
  assert.ok(!row(b, "A", "mat_sm~r1").conflict && row(b, "A", "mat_sm~r1").synced);
  // B 오프라인(판을 받지 못함): 서버가 바뀌어 있으면 기존 규칙대로 충돌
  b.ls.disconnect();
  const tokB2 = b.ls.baseToken("mat_sm", "r1");
  roundIn(a, "mat_sm", "r1").title = "A 다시";
  saveWith(a, "mat_sm", "r1", a.ls.baseToken("mat_sm", "r1")); await settle(); await a.ls.flush(); await settle();
  roundIn(b, "mat_sm", "r1").title = "B 오프라인 수정";
  saveWith(b, "mat_sm", "r1", tokB2); await settle();
  b.ls.connect(adapterFor(srv, "A", b.guard)); await settle(); await b.ls.flush(); await settle();
  assert.equal(roundDoc(b, "A", "mat_sm~r1").round.title, "A 다시");
  assert.ok(row(b, "A", "mat_sm~r1").conflict);
});

test("동시 수정: 응답 유실 뒤 재전송은 정상 처리된다(편집 화면 기준을 써도 자기 판을 충돌로 보지 않는다)", async () => {
  const e = makeEnv();
  await e.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(e, "mat_al", 1, 1);
  await settle();
  const k = "mat_al~r1";
  let tok = e.ls.baseToken("mat_al", "r1");
  e.srv.ackLost = true;
  roundIn(e, "mat_al", "r1").title = "응답 유실";
  tok = saveWith(e, "mat_al", "r1", tok); await settle(); await e.ls.flush(); await settle();
  assert.equal(roundDoc(e, "A", k).round.title, "응답 유실", "서버 반영");
  assert.equal(row(e, "A", k).synced, false);
  e.srv.ackLost = false;
  roundIn(e, "mat_al", "r1").title = "이어서 수정"; // 응답을 못 받은 판 위에 또 고친다
  tok = saveWith(e, "mat_al", "r1", tok); await settle(); await e.ls.flush(); await settle();
  assert.equal(roundDoc(e, "A", k).round.title, "이어서 수정", "서버의 판이 자기 판이면 쓴다");
  assert.ok(row(e, "A", k).synced && !row(e, "A", k).conflict);
  assert.equal([...e.srv.docs.keys()].filter((p) => p.includes("/rounds/")).length, 1);
});

test("동시 수정: 다른 기기가 삭제 표시한 회차를 열어 둔 화면에서 고쳐 저장하면 버리지 않고 충돌로 보존하며 삭제 표시를 덮지 않는다", async () => {
  const srv = makeServer();
  const a = makeEnv({ srv });
  await a.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(a, "mat_dc", 1, 1);
  await settle();
  const b = makeEnv({ srv });
  await b.login("A", { history: [], questions: [], flashcards: [] });
  const tokB = b.ls.baseToken("mat_dc", "r1");
  const opened = clone(roundIn(b, "mat_dc", "r1")); // B의 검토 화면이 들고 있는 회차
  await a.ls.deleteRounds(["mat_dc~r1"]); await a.ls.flush(); await settle();
  assert.ok(!roundIn(b, "mat_dc", "r1"), "B 화면 DB에서는 빠졌다");
  opened.title = "B가 삭제 전 화면에서 고침";
  b.app.db.studyRounds.push(opened); // persistDrafts가 하는 일
  saveWith(b, "mat_dc", "r1", tokB); await settle(); await b.ls.flush(); await settle();
  assert.equal(indexDoc(b, "A", "mat_dc~r1").status, "deleted", "서버의 삭제 표시를 덮지 않는다");
  const r = row(b, "A", "mat_dc~r1");
  assert.equal(r.status, "active"); assert.equal(r.round.title, "B가 삭제 전 화면에서 고침", "B의 수정 보존");
  assert.ok(r.conflict && r.conflict.deleted);
  assert.ok(roundIn(b, "mat_dc", "r1"), "B 화면에 남는다(사라지지 않는다)");
});

test("계정 분리: 다른 계정에서 받은 편집 화면 기준은 쓰지 않는다", async () => {
  const srv = makeServer();
  const store = makeStore();
  const e = makeEnv({ srv, store });
  await e.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(e, "mat_ac", 1, 1);
  await settle();
  const tokA = e.ls.baseToken("mat_ac", "r1");
  await e.login("B", { history: [], questions: [], flashcards: [] });
  assert.equal(e.ls.baseToken("mat_ac", "r1"), null, "B에는 A 회차가 없다");
  addSplitMaterial(e, "mat_ac", 1, 1); // 우연히 같은 키의 B 자료
  await settle();
  roundIn(e, "mat_ac", "r1").title = "B 수정";
  saveWith(e, "mat_ac", "r1", tokA); await settle(); await e.ls.flush(); await settle();
  assert.ok(!row(e, "B", "mat_ac~r1").conflict && row(e, "B", "mat_ac~r1").synced, "A의 기준이 B 저장에 쓰이지 않는다");
  assert.equal(roundDoc(e, "B", "mat_ac~r1").round.title, "B 수정");
  assert.equal(roundDoc(e, "A", "mat_ac~r1").round.title, "1회", "A 문서는 그대로");
});

// ───────────────────────── 2E 점검: 기준 판 없이 저장하는 경로(자료 레코드·삭제·무관한 저장) ─────────────────────────
// 회차 범위 편집(persistMaterial)처럼 검토 화면 기준 없이 saveDB로 가는 저장이 다른 기기의 수정·삭제를 덮지 않는지 본다.

const matIn = (e, mid) => e.app.db.studyMaterials.find((m) => m.materialId === mid);
const serverRounds = (srv, uid) => [...srv.docs].filter(([p]) => p.startsWith("users/" + uid + "/rounds/")).map(([, d]) => d);
/** 한 자료 + 두 기기(둘 다 연결). */
async function twoDevices(mid, nRounds) {
  const srv = makeServer();
  const a = makeEnv({ srv });
  await a.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(a, mid, nRounds, 1);
  await settle(); await a.ls.flush(); await settle();
  const b = makeEnv({ srv });
  await b.login("A", { history: [], questions: [], flashcards: [] });
  return { srv, a, b };
}

test("기준 판 없는 저장: 다른 기기의 회차 수정을 받기 전에 이 기기가 자료(회차 범위)를 고치면 서버를 덮지 않고 충돌로 보존한다", async () => {
  const { srv, a, b } = await twoDevices("mat_n1", 1);
  b.ls.disconnect(); // B는 A의 수정을 아직 받지 못했다
  roundIn(a, "mat_n1", "r1").title = "A 수정"; a.app.save(); await settle(); await a.ls.flush(); await settle();
  const commits = srv.commits;
  matIn(b, "mat_n1").title = "B가 범위 편집"; matIn(b, "mat_n1").updatedAt = "2027-01-01T00:00:00Z"; // persistMaterial이 하는 일
  b.app.save(); await settle();
  b.ls.connect(adapterFor(srv, "A", b.guard)); await settle(); await b.ls.flush(); await settle();
  assert.equal(srv.commits, commits, "서버에 쓰지 않았다");
  assert.equal(serverRounds(srv, "A")[0].round.title, "A 수정");
  assert.ok(row(b, "A", "mat_n1~r1").conflict, "충돌로 보존"); assert.equal(row(b, "A", "mat_n1~r1").material.title, "B가 범위 편집");
});

test("기준 판 없는 저장: 다른 기기의 수정을 이미 받았으면 그 수정을 그대로 두고 자료만 바뀐다(충돌 아님)", async () => {
  const { srv, a, b } = await twoDevices("mat_n2", 2);
  roundIn(a, "mat_n2", "r1").title = "A 수정"; a.app.save(); await settle(); await a.ls.flush(); await settle();
  assert.equal(roundIn(b, "mat_n2", "r1").title, "A 수정", "B가 받았다");
  matIn(b, "mat_n2").title = "B가 범위 편집"; matIn(b, "mat_n2").updatedAt = "2027-01-01T00:00:00Z";
  b.app.save(); await settle(); await b.ls.flush(); await settle();
  const docs = serverRounds(srv, "A");
  assert.equal(docs.find((d) => d.roundId === "r1").round.title, "A 수정", "A의 회차 수정 유지");
  assert.ok(docs.some((d) => d.material && d.material.title === "B가 범위 편집"), "자료 변경은 반영");
  assert.ok(!row(b, "A", "mat_n2~r1").conflict && !row(b, "A", "mat_n2~r2").conflict);
});

test("기준 판 없는 저장: 다른 기기의 삭제 표시를 받기 전 자료 편집·삭제 저장은 삭제 표시도, 수정본도 덮지 않는다", async () => {
  const { srv, a, b } = await twoDevices("mat_n3", 1);
  b.ls.disconnect();
  await a.ls.deleteRounds(["mat_n3~r1"]); await a.ls.deleteMaterialRecord("mat_n3"); await a.ls.flush(); await settle();
  const commits = srv.commits;
  matIn(b, "mat_n3").title = "B 편집"; matIn(b, "mat_n3").updatedAt = "2027-01-01T00:00:00Z"; b.app.save(); await settle();
  b.ls.connect(adapterFor(srv, "A", b.guard)); await settle(); await b.ls.flush(); await settle();
  assert.equal(srv.commits, commits, "쓰지 않았다");
  assert.equal(indexDoc(b, "A", "mat_n3~r1").status, "deleted", "삭제 표시 유지");
  assert.ok(row(b, "A", "mat_n3~r1").conflict && row(b, "A", "mat_n3~r1").material.title === "B 편집", "B 편집본 보존");
  // 반대 방향: B가 삭제하는 사이 A가 고친 회차(B가 못 받음)는 서버에 그대로 남는다
  const t = await twoDevices("mat_n3b", 1);
  t.b.ls.disconnect();
  roundIn(t.a, "mat_n3b", "r1").title = "A가 고침"; t.a.app.save(); await settle(); await t.a.ls.flush(); await settle();
  await t.b.ls.deleteRounds(["mat_n3b~r1"]);
  t.b.ls.connect(adapterFor(t.srv, "A", t.b.guard)); await settle(); await t.b.ls.flush(); await settle();
  assert.equal(indexDoc(t.b, "A", "mat_n3b~r1").status, "active", "A의 수정이 서버에 남는다");
  assert.equal(roundDoc(t.b, "A", "mat_n3b~r1").round.title, "A가 고침");
  assert.ok(row(t.b, "A", "mat_n3b~r1").conflict, "B의 삭제 표시는 이 기기에 보존되고 충돌로 남는다");
});

test("기준 판 없는 저장: 다른 기기 변경을 받은 뒤의 무관한 저장(플래시카드 등)은 클라우드에 아무것도 쓰지 않는다", async () => {
  const { srv, a, b } = await twoDevices("mat_n4", 2);
  roundIn(a, "mat_n4", "r2").title = "A 수정"; a.app.save(); await settle(); await a.ls.flush(); await settle();
  const commits = srv.commits, revs = ["mat_n4~r1", "mat_n4~r2"].map((k) => row(b, "A", k).rev);
  b.app.db.flashcards.push({ id: "fc1" }); b.app.save(); b.app.save(); await settle(); await b.ls.flush(); await settle();
  assert.equal(srv.commits, commits); same(["mat_n4~r1", "mat_n4~r2"].map((k) => row(b, "A", k).rev), revs);
});

test("자료 레코드: 다른 기기가 고친 최신 자료명이 이 기기의 오래된 사본보다 우선하고, 보기만 해서는 쓰지 않는다", async () => {
  const { srv, a, b } = await twoDevices("mat_n5", 2);
  matIn(b, "mat_n5").title = "B 첫 편집"; matIn(b, "mat_n5").updatedAt = "2027-01-01T00:00:00Z"; // B에 이 기기 자료 사본이 생긴다
  b.app.save(); await settle(); await b.ls.flush(); await settle();
  matIn(a, "mat_n5").title = "A 나중 편집"; matIn(a, "mat_n5").updatedAt = "2027-02-01T00:00:00Z";
  a.app.save(); await settle(); await a.ls.flush(); await settle();
  assert.equal(matIn(b, "mat_n5").title, "A 나중 편집", "B 화면은 더 최신인 A의 자료명");
  const commits = srv.commits;
  b.app.save(); await settle(); await b.ls.flush(); await settle();
  assert.equal(srv.commits, commits, "보기만 한 저장은 쓰지 않는다(오래된 사본으로 A를 되돌리지 않는다)");
  assert.ok(serverRounds(srv, "A").some((d) => d.material && d.material.title === "A 나중 편집"));
});

test("자료 레코드: 다른 기기가 자료의 모든 회차를 삭제 표시하면, 이 기기에 자료 사본이 있어도 빈 자료 카드가 남지 않는다", async () => {
  const { a, b } = await twoDevices("mat_n6", 2);
  matIn(b, "mat_n6").title = "B 편집"; matIn(b, "mat_n6").updatedAt = "2027-01-01T00:00:00Z"; // B에 이 기기 자료 사본이 생긴다
  b.app.save(); await settle(); await b.ls.flush(); await settle();
  await a.ls.deleteRounds(a.ls.keysOfMaterial("mat_n6")); await a.ls.deleteMaterialRecord("mat_n6"); await a.ls.flush(); await settle();
  assert.ok(!b.app.db.questions.some((q) => q.sourceMaterialId === "mat_n6"), "문항은 빠진다");
  assert.ok(!b.app.db.studyRounds.some((r) => r.materialId === "mat_n6"));
  assert.ok(!matIn(b, "mat_n6"), "자료 카드도 빠진다");
  // 같은 PDF 재등록 차단에도 쓰인다
  assert.ok(b.ls.deletedMaterialByHash("h_mat_n6"), "삭제된 자료로 알아본다");
});

// ───────────────────────── 2E 보완: 삭제 자료 재등록·통합 조회 ─────────────────────────

test("삭제 표시 자료 재등록: 같은 PDF 해시를 알아보고(이 기기·다른 기기), 같은 회차는 삭제 표시로 알아본다", async () => {
  const srv = makeServer();
  const a = makeEnv({ srv });
  await a.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(a, "mat_rr", 2, 1);
  addSplitMaterial(a, "mat_keep", 1, 1);
  await settle();
  assert.equal(a.ls.deletedMaterialByHash("h_mat_rr"), null, "활성 자료는 삭제 자료가 아니다");
  await a.ls.deleteRounds(["mat_rr~r2"]);
  assert.ok(a.ls.isDeletedRound("mat_rr", "r2") && !a.ls.isDeletedRound("mat_rr", "r1"));
  assert.equal(a.ls.deletedMaterialByHash("h_mat_rr"), null, "일부 회차만 지웠으면 자료는 활성");
  await a.ls.deleteRounds(["mat_rr~r1"]); await a.ls.deleteMaterialRecord("mat_rr"); await a.ls.flush(); await settle();
  same(a.ls.deletedMaterialByHash("H_MAT_RR "), { materialId: "mat_rr", title: "자료 mat_rr" }, "대소문자·공백 무관");
  assert.equal(a.ls.deletedMaterialByHash("h_mat_keep"), null);
  // 다른 기기(사본 없음): 클라우드 색인으로 알아본다
  const b = makeEnv({ srv });
  await b.login("A", { history: [], questions: [], flashcards: [] });
  assert.equal(b.ls.deletedMaterialByHash("h_mat_rr").materialId, "mat_rr");
  assert.ok(b.ls.isDeletedRound("mat_rr", "r1"));
  assert.ok(!b.app.db.studyMaterials.some((m) => m.materialId === "mat_rr"));
});

test("통합 조회: 서로 다른 PDF의 같은 회차 id는 둘 다 보이고 숨기지 않으며, 같은 자료·회차 키만 실제 중복으로 본다", async () => {
  const legacy = { history: [], flashcards: [], questions: [mkQ("mLeg", "r1", 1, { id: "leg_q" })], studyMaterials: [mkMat("mLeg")], studyRounds: [mkRound("mLeg", "r1", 1, { title: "기존 PDF 1회" })] };
  const e = makeEnv();
  await e.login("A", legacy);
  addSplitMaterial(e, "mNew2", 1, 1);
  await settle();
  e.app.db = clone(legacy); e.ls.noteLegacy(legacy); e.ls.mergeInto(e.app.db); // 본문서 다시 받기
  assert.equal(e.app.db.studyRounds.filter((r) => r.roundId === "r1").length, 2, "두 PDF의 r1이 함께 보인다");
  assert.ok(!e.events.some((x) => x.type === "cpla-library-status" && x.detail.state === "shadowed"), "서로 다른 자료는 숨기지 않는다");
  const nq = e.app.db.questions.find((q) => q.sourceMaterialId === "mNew2");
  const pickRound = (q) => e.app.db.studyRounds.find((r) => r.roundId === q.sourceRoundId && (!q.sourceMaterialId || !r.materialId || r.materialId === q.sourceMaterialId));
  assert.equal(pickRound(nq).materialId, "mNew2"); assert.equal(pickRound(legacy.questions[0]).materialId, "mLeg", "각자 자기 회차를 고른다");
  same(e.app.legacy().studyRounds, legacy.studyRounds);
  // 같은 자료 id·회차 id가 기존 구조에도 생기면(실제 중복) 그때만 기존 쪽을 보이고 알린다
  const dup = clone(legacy); dup.studyRounds.push(mkRound("mNew2", "r1", 1, { title: "기존 구조로도 저장된 같은 회차" }));
  e.app.db = clone(dup); e.ls.noteLegacy(dup); e.ls.mergeInto(e.app.db);
  assert.equal(e.app.db.studyRounds.filter((r) => r.materialId === "mNew2").length, 1);
  assert.ok(e.events.some((x) => x.type === "cpla-library-status" && x.detail.state === "shadowed"));
});

test("findDuplicateQuestion: 서로 다른 PDF의 같은 회차 id가 회차 번호를 섞지 않는다", () => {
  const materials = [mkMat("mA", { fileHash: "hA" }), mkMat("mB", { fileHash: "hB" })];
  const rounds = [mkRound("mA", "r1", 1), mkRound("mB", "r1", 3)];
  const qa = mkQ("mA", "r1", 1, { id: "qa" });
  const qs = [qa, mkQ("mB", "r1", 1, { id: "qb" })];
  assert.equal(CORE.findDuplicateQuestion(qs, materials, rounds, { fileHash: "hA", roundNo: 1, questionNo: 1 }), qa, "예전에는 mB의 r1(3회)이 회차 번호를 덮어 찾지 못했다");
  assert.equal(CORE.findDuplicateQuestion(qs, materials, rounds, { fileHash: "hA", roundNo: 3, questionNo: 1 }), null, "다른 PDF의 회차 번호로 연결하지 않는다");
  // 자료 id가 없는 옛 회차 레코드는 예전처럼 회차 id로 찾는다
  const oldRounds = [{ roundId: "r1", roundNo: 1 }];
  assert.equal(CORE.findDuplicateQuestion([qa], materials, oldRounds, { fileHash: "hA", roundNo: 1, questionNo: 1 }), qa);
  // 재등록 병합은 같은 PDF의 문항 id를 유지한다
  const merged = CORE.mergeRegisteredQuestionsDetailed(qs, [mkQ("mA", "r1", 1, { id: "new" })], materials, rounds, 1, "hA");
  assert.equal(merged.questions.length, 2); assert.ok(merged.questions.some((q) => q.id === "qa")); assert.ok(merged.questions.some((q) => q.id === "qb" && q.sourceMaterialId === "mB"), "다른 PDF 문항은 그대로");
});

// ───────────────────────── study-library.js 연결(vm) ─────────────────────────

test("study-library registerRound: 새 회차는 분리 저장되고, 다른 자료의 같은 회차 id(r1)를 덮지 않는다", async () => {
  const w = load(["exam-session.js", "study-library.js"]).window;
  const store = makeStore();
  const srv = makeServer();
  const ls = w.CPLALibraryStore.create({ store, env: () => "qa", emit: () => {} });
  w.CPLALibraryStore = ls;
  const guard = { uid: "A", live: true };
  ls.open("A"); ls.connect(adapterFor(srv, "A", guard)); await ls.ready();
  const legacy = { history: [], flashcards: [], questions: [mkQ("mOld", "r1", 1, { id: "oldq" })], studyMaterials: [mkMat("mOld")], studyRounds: [mkRound("mOld", "r1", 1, { title: "기존 회차" })] };
  const db = clone(legacy);
  ls.mergeInto(db);
  w.getAppDBLive = () => db; w.getAppDB = () => ls.legacyView(db);
  w.saveAppDB = () => { ls.capture(db); return true; };
  w.CPLAStudyStore = { saveSession: async () => {}, getPdf: async () => null, saveMaterial: async () => {} };
  const LIB = w.CPLAStudyLibrary;
  LIB.render();
  // 새 자료는 persistMaterial에서 claimMaterial로 분리 대상이 된다(여기서는 같은 호출을 직접 한다)
  assert.ok(ls.claimMaterial("mNew"));
  db.studyMaterials.push(mkMat("mNew", { rounds: [{ roundId: "r1", roundNo: 1 }] }));
  w.saveAppDB();
  LIB._state.review = {
    roundId: "r1", materialId: "mNew", material: { subject: "노동법", title: "새 자료" }, roundMeta: { roundNo: 1, title: "1회", startPage: 1, endPage: 5 },
    drafts: { shared: { instructorFeedback: "채점평", originalInstructorFeedback: "채점평", gradingRubric: "", originalGradingRubric: "" }, questions: [{ questionNo: 1, question: "새 문제", modelAnswer: "새 답", originalQuestion: "새 문제", originalModelAnswer: "새 답" }] },
    scoreVerify: null, visuals: [], segments: [], documentText: "", otherAssignments: {}, warnings: [], aiUsage: {},
    step4: { include: [true], selection: { modelAnswer: true, instructorFeedback: true, gradingRubric: true } }, approved: false,
  };
  LIB._state.wizard = { step: 4 };
  await LIB.registerRound();
  await settle(); await ls.flush(); await settle();
  same(ls.legacyView(db).studyRounds, legacy.studyRounds, "기존 자료의 r1은 그대로(덮지 않음), 새 회차는 본문서에 없음");
  same(ls.legacyView(db).questions, legacy.questions);
  assert.equal(db.studyRounds.filter((r) => r.roundId === "r1").length, 2, "화면에는 두 자료의 r1이 함께");
  const rd = srv.docs.get("users/A/rounds/mNew~r1");
  assert.ok(rd && rd.round.status === "approved" && rd.questions.length === 1 && rd.questions[0].question === "새 문제");
  assert.equal(rd.material.materialId, "mNew");
  // 응시 시작이 쓰는 회차 조회(app.js examRoundForQuestion과 같은 규칙)는 자료 id까지 맞춘다
  const nq = db.questions.find((q) => q.sourceMaterialId === "mNew");
  const round = db.studyRounds.find((r) => r.roundId === nq.sourceRoundId && (!nq.sourceMaterialId || !r.materialId || r.materialId === nq.sourceMaterialId));
  assert.equal(round.materialId, "mNew");
  const compose = w.CPLAStudyAdapter.composeForQuestion(nq, round, w.CPLAStudyAdapter.defaultSelection(nq));
  assert.ok(compose.text.includes("채점평") && !compose.text.includes(legacy.studyRounds[0].gradingRubric.text.slice(0, 20)), "다른 자료의 배점표가 채점 자료에 섞이지 않는다");
});

test("study-library deleteMaterial: 신규 회차 삭제 표시가 하나라도 실패하면 원본·추출 텍스트를 지우지 않고 성공으로 알리지 않는다", async () => {
  const sb = load(["exam-session.js", "study-library.js"]);
  const w = sb.window;
  const store = makeStore();
  const db = { history: [], flashcards: [], questions: [] };
  // app.js처럼 삭제 표시 알림(cpla-library-changed)을 받으면 메모리 db를 다시 합친다.
  const ls = w.CPLALibraryStore.create({ store, env: () => "qa", emit: (type) => { if (type === "cpla-library-changed") ls.mergeInto(db); } });
  w.CPLALibraryStore = ls;
  ls.open("A"); await ls.ready();
  ls.mergeInto(db);
  w.getAppDBLive = () => db; w.getAppDB = () => ls.legacyView(db); w.saveAppDB = () => { ls.capture(db); return true; };
  const msgs = [];
  let idbDeleted = 0;
  w.showMsg = (m) => msgs.push(m);
  sb.confirm = () => true; // study-library는 전역 confirm을 쓴다
  w.CPLAStudyStore = { deleteMaterial: async () => { idbDeleted++; }, getPdf: async () => null };
  assert.ok(ls.claimMaterial("mDel"));
  db.studyMaterials = [mkMat("mDel")];
  assert.ok(ls.claimRound("mDel", "r1")); assert.ok(ls.claimRound("mDel", "r2"));
  db.studyRounds = [mkRound("mDel", "r1", 1), mkRound("mDel", "r2", 2)];
  db.questions.push(mkQ("mDel", "r1", 1), mkQ("mDel", "r2", 1));
  w.saveAppDB(); await settle();
  w.CPLAStudyLibrary.render();
  store.failPut = (r) => r.key === "mDel~r2" && r.status === "deleted";
  w.CPLAStudyLibrary.deleteMaterial("mDel");
  await settle();
  assert.equal(idbDeleted, 0, "원본·추출 텍스트를 지우지 않는다");
  assert.match(msgs.join("\n"), /삭제 표시하지 못해 삭제를 끝내지 않았습니다/);
  assert.ok(!msgs.some((m) => /자료를 삭제했습니다/.test(m)));
  store.failPut = null;
  w.CPLAStudyLibrary.deleteMaterial("mDel");
  await settle();
  assert.equal(idbDeleted, 1);
  assert.ok(msgs.some((m) => /새 저장 구조 회차 1개는 삭제 표시되어/.test(m)), "남은 회차를 삭제 표시");
  assert.ok(!db.questions.some((q) => q.sourceMaterialId === "mDel"));
});

// ───────────────────────── 연결부 고정 ─────────────────────────

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");

test("연결부 고정(app.js): 저장·교체·가져오기·범위 전환이 2E 저장소를 거치고, 본문서에는 분리 자료를 뺀 값만 쓴다", () => {
  const a = strip(SRC("app.js"));
  const at = (s, from) => { const i = a.indexOf(s, from || 0); assert.ok(i >= 0, "app.js에 없음: " + s); return i; };
  const save = a.slice(at("function saveDB()"), at("const SHEET_LAYOUT"));
  assert.ok(save.indexOf("LIBRARY.capture(db)") > 0 && save.indexOf("LIBRARY.capture(db)") < save.indexOf("localStorage.setItem(AG.dbKey(appScope), JSON.stringify(getAppDB()))"), "분리 자료를 먼저 기기 저장소로, 본문서 값은 getAppDB()");
  assert.ok(/function getAppDB\(\) \{ return LIBRARY \? LIBRARY\.legacyView\(db\) : db; \}/.test(a), "firebase.js가 읽는 getAppDB는 분리 자료 제외");
  assert.ok(a.includes("window.getAppDBLive = () => db;"));
  const rep = a.slice(at("function replaceAppDB(cloudDb)"), at("function scopeLabel()"));
  assert.ok(rep.indexOf("mergeLibrary(db)") < rep.indexOf("JSON.stringify(getAppDB())"));
  const set = a.slice(at("function setAppDB(newDB)"), at("window.getAppDBLive"));
  assert.ok(set.indexOf("LIBRARY.stripSplit(newDB)") < set.indexOf("db = { ...db, ...src }"), "가져오기는 분리 자료를 바꾸지 않는다");
  const scope = a.slice(at("function applyScope(uid)"), at("function switchAppScope("));
  assert.ok(scope.indexOf("ATTEMPTS.open(uid)") < scope.indexOf("LIBRARY.open(uid)") && scope.indexOf("LIBRARY.open(uid)") < scope.indexOf("rerenderAppPage(true)"));
  const legacy = a.slice(at("function legacyImportApply("), at("function legacyImportStart("));
  assert.ok(legacy.indexOf("db = AG.buildScopeDb(") < legacy.indexOf("mergeLibrary(legacyData)") && legacy.indexOf("mergeLibrary(legacyData)") < legacy.indexOf("saveDB()"));
  assert.ok(/if \(LIBRARY\) LIBRARY\.removeQuestion\(id\);\s*db\.questions = db\.questions\.filter/.test(a), "문제 관리 삭제");
  assert.ok(a.includes("r.roundId === q.sourceRoundId && (!q.sourceMaterialId || !r.materialId || r.materialId === q.sourceMaterialId)"), "응시 시작의 회차 조회는 자료 id까지");
  const imp = a.slice(at("function doImportDB("), at("function resetDB("));
  assert.ok(imp.includes("새 저장 구조로 저장한 학습자료 ${LIBRARY.activeCount()}개 회차는 이 복구로 바뀌거나 지워지지 않습니다."));
  const reset = a.slice(at("function resetDB("), at("function resetDB(") + 2500);
  assert.ok(reset.includes("개 회차는 이 초기화로 지우지 않습니다(이 기기와 클라우드에 그대로 남습니다)"));
  assert.doesNotMatch(reset.slice(0, reset.indexOf("location.reload()")), /LIBRARY\.(capture|deleteRounds|open)/, "초기화는 학습자료 저장소를 지우지 않는다");
  const exp = a.slice(at("function exportDB()"), at("function downloadBackupFile("));
  assert.ok(exp.includes("이 파일로 복구해도 새 저장 구조의 학습자료는 바뀌지 않습니다"));
  assert.ok(a.includes("window.addEventListener('cpla-library-changed'") && a.includes("window.addEventListener('cpla-library-status'"));
});

test("연결부 고정(firebase.js·index.html·study-library.js): 계정 uid로만 연결하고, 전환·로그아웃에서 끊고 미동기화 학습자료를 알린다", () => {
  const fb = strip(SRC("firebase.js"));
  const start = fb.slice(fb.indexOf("const startSync = (user) =>"), fb.indexOf("onAuthStateChanged(auth"));
  assert.ok(/LS\.connect\(LS\.firestoreAdapter\(\{\s*uid: user\.uid, isCurrent: \(\) => cur\(token\),/.test(start));
  const reset = fb.slice(fb.indexOf("window.resetCloudSync = () =>"), fb.indexOf("const markConflict"));
  assert.ok(reset.includes("window.CPLALibraryStore.disconnect()"));
  assert.ok(fb.includes("!!(window.CPLALibraryStore && window.CPLALibraryStore.pendingCount() > 0)"), "로그아웃 경고에 미동기화 학습자료 포함");
  assert.equal((fb.match(/doc\(firestore, 'users', [^)]+\)/g) || []).length, 2, "본문서 경로는 그대로");
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const pos = (s) => { const i = html.indexOf(s); assert.ok(i >= 0, s); return i; };
  // 2F-1(백업·복구·삭제 자료 복원)에서 storage-split.js·library-store.js·app.js·study-library.js를 20261224a로 올렸다. 순서 조건은 그대로다.
  // 2F-2(초기화 세대)에서 library-store.js·app.js·firebase.js를 20261225a로 올렸다. 순서 조건은 그대로다.
  // 3단계(배점표·추출 완전성)에서 study-core.js를 20261227c, study-library.js를 20261227f(QA 결함 수정·직접 입력·제외 결정·초안 보호)로 올렸다. 순서 조건은 그대로다.
  // 6단계(회차 응시와 기록 관리)에서 rubric-verify·study-core·storage-split·exam-session·app을 20261230a로 올렸다. 순서 조건은 그대로다.
  assert.ok(pos("js/storage-split.js?v=20261230a") < pos("js/account-guard.js") && pos("js/account-guard.js") < pos("js/library-store.js?v=20261225a"));
  // 4단계(계층 구조)에서 study-core.js·study-adapter.js·study-library.js를 20261228a로 올리고 study-structure.js를 study-core 뒤·study-adapter 앞에 더했다. 순서 조건은 그대로다.
  // 5단계(범위별 채점 자료)에서 study-core·study-structure·study-adapter·exam-session·app·study-library를 20261229a로 올렸다. 순서 조건은 그대로다.
  // 5단계 QA 결함 수정에서 rubric-verify·study-adapter·app을 20261229b로 올렸다.
  // 7단계(UI/UX)에서 app.js·study-library.js를 20261231a로, 7단계 보완에서 app.js를 20261231b로 올렸다. 순서 조건은 그대로다.
  assert.ok(pos("js/library-store.js") < pos("js/app.js?v=20261231d") && pos("js/app.js") < pos("js/study-library.js?v=20261231a") && pos("js/study-library.js") < pos("js/firebase.js?v=20261225a"));
  assert.ok(!/study-library\.js\?v=(20261227[a-f]|20261229a)/.test(html), "study-library.js 이전 캐시 버전이 남지 않음");
  assert.ok(html.includes("js/rubric-verify.js?v=20261230a") && !/rubric-verify\.js\?v=20261229b/.test(html), "고친 rubric-verify.js의 캐시 버전을 올렸다");
  assert.ok(!/(storage-split|app|study-library)\.js\?v=20261222a|library-store\.js\?v=20261223a/.test(html), "2E 캐시 버전이 남지 않음");
  assert.ok(html.includes("js/study-core.js?v=20261230a") && !/study-core\.js\?v=(20261222a|20261227[abc]|20261228a|20261229a)/.test(html), "고친 study-core.js의 캐시 버전을 올렸다");
  assert.ok(pos("js/study-core.js") < pos("js/study-structure.js?v=20261229a") && pos("js/study-structure.js") < pos("js/study-adapter.js?v=20261229b"), "구조 모듈은 study-core 뒤, study-adapter 앞(작업 4.10)");
  const lib = strip(SRC("study-library.js"));
  const pm = lib.slice(lib.indexOf("async function persistMaterial("), lib.indexOf("async function editRoundRange("));
  assert.ok(pm.indexOf("libStore().claimMaterial(w.materialId)") < pm.indexOf("list.push(record)"));
  const pd = lib.slice(lib.indexOf("async function persistDrafts("), lib.indexOf("async function goStep4("));
  assert.ok(pd.indexOf("sameRound(x, r.materialId, r.roundId)") >= 0 && pd.indexOf("libStore().claimRound(r.materialId, r.roundId)") < pd.indexOf("list.push(rec)"));
  const rr = lib.slice(lib.indexOf("async function registerRound("), lib.indexOf("function goExam("));
  assert.ok(rr.indexOf("libStore().claimRound(r.materialId, r.roundId)") < rr.indexOf("rounds.push(payload.roundRecord)"));
  const dm = lib.slice(lib.indexOf("function deleteMaterial(materialId)"), lib.indexOf("function setTab("));
  assert.ok(dm.indexOf("deleteSplitParts(materialId)") < dm.indexOf("STORE.deleteMaterial(u, materialId)"), "논리 삭제가 끝난 뒤에만 원본·추출 텍스트를 지운다");
  const att = lib.slice(lib.indexOf("async function attachOriginalFile("), lib.indexOf("function reattachOriginal("));
  assert.ok(att.indexOf("CORE.normalizeHash(hash) !== CORE.normalizeHash(m.fileHash)") < att.indexOf("STORE.savePdf("), "해시가 같을 때만 원본을 연결한다");
  // 2E 저장소는 어떤 문서·행도 지우지 않는다
  const ls = strip(SRC("library-store.js"));
  assert.doesNotMatch(ls, /deleteDoc|deleteField|\.remove\(|removeItem|clearSession|tx\.delete|writeBatch/);
  assert.doesNotMatch(ls, /localStorage|document\./, "본문서·화면을 직접 건드리지 않는다");
});

test("study-library 원본 다시 첨부: 해시가 다르면 아무것도 저장하지 않고, 같으면 이 계정 저장소에 연결한다", async () => {
  const w = load(["exam-session.js", "study-library.js"]).window;
  const saved = [];
  const msgs = [];
  w.showMsg = (m) => msgs.push(m);
  const db = { history: [], questions: [], flashcards: [], studyMaterials: [mkMat("mR", { fileHash: "abc", pageCount: 1 })] };
  w.getAppDB = () => db;
  w.getAppScopeInfo = () => ({ uid: "A" });
  w.CPLAStudyStore = {
    hashBuffer: async (buf) => new TextDecoder().decode(buf),
    savePdf: async (uid, id) => saved.push(["pdf", uid, id]), listPages: async () => [{ page: 1 }], getPdf: async () => null,
    savePages: async () => saved.push(["pages"]),
  };
  w.CPLAStudyLibrary.render();
  const file = (s) => ({ name: "x.pdf", size: 10, type: "application/pdf", arrayBuffer: async () => new TextEncoder().encode(s).buffer });
  assert.equal(await w.CPLAStudyLibrary.reattachOriginal("mR", { files: [file("other")], value: "x" }), false);
  same(saved, [], "불일치 파일은 연결하지 않는다");
  assert.match(msgs.pop(), /해시 불일치/);
  assert.equal(await w.CPLAStudyLibrary.reattachOriginal("mR", { files: [file("abc")], value: "x" }), true);
  same(saved, [["pdf", "A", "mR"]], "같은 해시면 이 계정 저장소에 원본만 연결(추출 텍스트가 있으면 다시 읽지 않는다)");
});

// ───────────────────────── 2E 보완: study-library.js(vm) ─────────────────────────

/** study-library를 2E 저장소·가짜 IndexedDB와 함께 띄운다. emit은 app.js처럼 메모리 db를 다시 합친다. */
async function libEnv(o) {
  const opts = o || {};
  const sb = load(["exam-session.js", "study-library.js"]);
  const w = sb.window;
  const store = makeStore();
  const sessions = new Map(opts.sessions || []);
  const db = opts.db || { history: [], flashcards: [], questions: [] };
  const ls = w.CPLALibraryStore.create({ store, env: () => "qa", emit: (type) => { if (type === "cpla-library-changed") ls.mergeInto(db); } });
  w.CPLALibraryStore = ls;
  ls.open("A"); await ls.ready();
  ls.mergeInto(db);
  const msgs = [];
  w.showMsg = (m) => msgs.push(m);
  sb.confirm = () => true;
  w.getAppDBLive = () => db; w.getAppDB = () => ls.legacyView(db); w.saveAppDB = () => { ls.capture(db); return true; };
  w.getAppScopeInfo = () => ({ uid: "A" });
  const calls = [];
  w.CPLAStudyStore = {
    saveSession: async (uid, row) => { calls.push(["saveSession", uid, row.materialId]); sessions.set(uid + "|" + row.materialId, clone(row)); },
    getSession: async () => null, getPdf: async () => null, saveMaterial: async () => {}, deleteMaterial: async () => {},
    hashBuffer: async (buf) => new TextDecoder().decode(buf), savePdf: async () => calls.push(["savePdf"]),
    listPages: async () => { calls.push(["listPages"]); return []; },
  };
  w.CPLAStudyLibrary.render();
  return { sb, w, ls, store, db, msgs, calls, sessions, LIB: w.CPLAStudyLibrary };
}
const reviewFor = (materialId, roundId, title, libBase) => ({
  roundId, materialId, material: { subject: "노동법", title: "자료 " + materialId }, roundMeta: { roundNo: 1, title: title || "1회", startPage: 1, endPage: 5 },
  drafts: { shared: { instructorFeedback: "채점평 " + materialId, originalInstructorFeedback: "채점평 " + materialId, gradingRubric: "", originalGradingRubric: "" }, questions: [{ questionNo: 1, question: "문제 " + materialId, modelAnswer: "답 " + materialId, originalQuestion: "문제 " + materialId, originalModelAnswer: "답 " + materialId }] },
  scoreVerify: null, visuals: [], segments: [], documentText: "", otherAssignments: {}, warnings: [], aiUsage: {},
  step4: { include: [true], selection: { modelAnswer: true, instructorFeedback: true, gradingRubric: true } }, approved: false, libBase: libBase || null,
});

test("검토 초안 혼입 방지: 서로 다른 PDF의 같은 회차 id는 초안 키·회차·문항이 섞이지 않고, 예전 키 초안은 읽지도 지우지도 않는다", async () => {
  const oldDraft = ["A|review:r1", { materialId: "review:r1", roundId: "r1", drafts: { old: true } }];
  const L = await libEnv({ sessions: [oldDraft], db: { history: [], flashcards: [], questions: [], studyMaterials: [mkMat("mP"), mkMat("mQ")], studyRounds: [] } });
  for (const mid of ["mP", "mQ"]) {
    L.LIB._state.review = reviewFor(mid, "r1");
    L.LIB._state.wizard = { step: 4 };
    await L.LIB.registerRound();
    await settle();
  }
  const keys = L.calls.filter((c) => c[0] === "saveSession").map((c) => c[2]);
  assert.ok(keys.includes("review:mP~r1") && keys.includes("review:mQ~r1"), "자료 id + 회차 id 키: " + keys.join(","));
  assert.ok(!keys.includes("review:r1"), "예전 키에 쓰지 않는다");
  same(L.sessions.get("A|review:r1"), oldDraft[1], "예전 초안은 그대로");
  assert.equal(L.sessions.get("A|review:mP~r1").sourceMaterialId, "mP");
  assert.ok(L.calls.every((c) => c[1] === "A"), "이 계정 저장소에만 쓴다");
  // 두 PDF의 r1이 각각 저장되고 문항이 섞이지 않는다
  assert.equal(L.db.studyRounds.filter((r) => r.roundId === "r1").length, 2);
  for (const mid of ["mP", "mQ"]) {
    const qs = L.db.questions.filter((q) => q.sourceMaterialId === mid);
    assert.equal(qs.length, 1); assert.equal(qs[0].question, "문제 " + mid, "다른 PDF 문항이 덮이거나 합쳐지지 않는다");
    assert.equal(L.store.db("A").get("libround:" + mid + "~r1").questions[0].question, "문제 " + mid);
    assert.equal(L.db.studyRounds.find((r) => r.materialId === mid).instructorFeedback.text, "채점평 " + mid);
  }
});

test("검토 화면 저장: 화면을 연 때의 판을 넘겨, 그 사이 다른 기기 판을 받았으면 등록이 서버를 덮지 않고 충돌로 보존된다", async () => {
  const srv = makeServer();
  const a = makeEnv({ srv });
  await a.login("A", { history: [], questions: [], flashcards: [] });
  addSplitMaterial(a, "mRv", 1, 1);
  await settle();
  // B = study-library가 띄워진 기기
  const L = await libEnv();
  const guard = { uid: "A", live: true };
  L.ls.connect(adapterFor(srv, "A", guard)); await settle();
  assert.ok(L.db.studyRounds.some((r) => r.materialId === "mRv"), "B가 회차를 받았다");
  const openedBase = L.ls.baseToken("mRv", "r1"); // openReview가 review.libBase에 넣는 값
  roundIn(a, "mRv", "r1").title = "A가 먼저 고침";
  a.app.save(); await settle(); await a.ls.flush(); await settle();
  assert.equal(L.db.studyRounds.find((r) => r.materialId === "mRv").title, "A가 먼저 고침", "B가 A 판을 받았다");
  const commits = srv.commits;
  L.LIB._state.review = reviewFor("mRv", "r1", "B의 검토", openedBase);
  L.LIB._state.wizard = { step: 4 };
  await L.LIB.registerRound();
  await settle(); await L.ls.flush(); await settle();
  assert.equal(srv.commits, commits, "B 등록은 서버를 덮지 않는다");
  assert.equal(srv.docs.get("users/A/rounds/mRv~r1").round.title, "A가 먼저 고침");
  const r = L.store.db("A").get("libround:mRv~r1");
  assert.ok(r.conflict, "충돌로 보존"); assert.equal(r.round.title, "B의 검토");
  assert.equal(r.baseRev, 1, "바탕 판은 B가 화면을 연 판");
  // openReview가 기준을 잡는지(소스 고정)
  const lib = strip(SRC("study-library.js"));
  const orv = lib.slice(lib.indexOf("async function openReview("), lib.indexOf("function rebuildDraftsFromStored("));
  assert.ok(orv.includes("libBase: libStore() ? libStore().baseToken(materialId, roundId) : null"));
  const pd = lib.slice(lib.indexOf("async function persistDrafts("), lib.indexOf("async function goStep4("));
  assert.ok(pd.includes("saveDbFor(r)") && !/\bsaveDb\(\)/.test(pd), "검토 저장은 기준을 넘기는 경로만 쓴다");
  const rr = lib.slice(lib.indexOf("async function registerRound("), lib.indexOf("function goExam("));
  assert.ok(rr.includes("saveDbFor(r)") && !/\bsaveDb\(\)/.test(rr));
  const app = strip(SRC("app.js"));
  const ed = app.slice(app.indexOf("function saveExamEdit()"), app.indexOf("function cancelExamEdit()"));
  assert.ok(ed.indexOf("LIBRARY.useBase(q.sourceMaterialId, q.sourceRoundId, editingExamBase)") >= 0 && ed.indexOf("LIBRARY.useBase(") < ed.indexOf("saveDB()"), "문제 수정 화면도 연 때의 판을 넘긴다");
  assert.ok(app.includes("editingExamBase = LIBRARY && q.sourceMaterialId ? LIBRARY.baseToken(q.sourceMaterialId, q.sourceRoundId) : null;"));
});

test("삭제 자료 재등록: 같은 PDF는 새 자료로 만들지 않고 안내하며, 삭제 표시한 회차는 검토를 열지 않는다(식별자·응시 기록 보존)", async () => {
  const L = await libEnv();
  const db = L.db;
  // 회차 2개짜리 분리 자료와, 회차 1개를 지운 자료
  assert.ok(L.ls.claimMaterial("mGone"));
  db.studyMaterials = [mkMat("mGone", { fileHash: "hash-gone" }), mkMat("mPart", { fileHash: "hash-part", rounds: [{ roundId: "r1", roundNo: 1 }, { roundId: "r2", roundNo: 2 }] })];
  assert.ok(L.ls.claimMaterial("mPart"));
  for (const [m, r] of [["mGone", "r1"], ["mPart", "r1"], ["mPart", "r2"]]) { assert.ok(L.ls.claimRound(m, r)); db.studyRounds = (db.studyRounds || []).concat([mkRound(m, r, Number(r.slice(1)))]); db.questions.push(mkQ(m, r, 1)); }
  db.history.push({ id: 1, sourceMaterialId: "mGone", sourceRoundId: "r1", score: 60 });
  L.w.saveAppDB(); await settle();
  const qIds = db.questions.filter((q) => q.sourceMaterialId === "mGone").map((q) => q.id);
  await L.ls.deleteRounds(L.ls.keysOfMaterial("mGone")); await L.ls.deleteMaterialRecord("mGone");
  await L.ls.deleteRounds(["mPart~r2"]);
  const rowsBefore = JSON.stringify([...L.store.db("A").keys()].sort());
  // (1) 같은 PDF를 다시 첨부 → 새로 만들지 않는다
  L.LIB.openRegister();
  await L.LIB.acceptFile({ name: "gone.pdf", size: 9, type: "application/pdf", arrayBuffer: async () => new TextEncoder().encode("hash-gone").buffer });
  assert.equal(L.LIB._state.wizard.deletedDuplicate.materialId, "mGone");
  await L.LIB.startExtraction();
  assert.match(L.msgs.join("\n"), /삭제한 자료와 같은 PDF라 새로 등록하지 않습니다/);
  assert.equal(L.LIB._state.wizard.step, 1, "추출을 시작하지 않는다");
  assert.ok(!L.calls.some((c) => c[0] === "savePdf"));
  // (2) 삭제 표시한 회차의 검토 → 열지 않는다
  await L.LIB.openRound("mPart", "r2");
  assert.match(L.msgs.join("\n"), /이 회차는 삭제 표시되어 있습니다/);
  assert.ok(!L.calls.some((c) => c[0] === "listPages"), "검토 화면을 열지 않는다");
  // 다른 PDF는 그대로 새로 등록할 수 있다
  L.LIB.openRegister();
  await L.LIB.acceptFile({ name: "other.pdf", size: 9, type: "application/pdf", arrayBuffer: async () => new TextEncoder().encode("hash-other").buffer });
  assert.equal(L.LIB._state.wizard.deletedDuplicate, null);
  // 식별자·기록 보존: 새 행이 생기지 않고, 삭제 표시 회차의 문항 id와 응시 기록이 그대로
  assert.equal(JSON.stringify([...L.store.db("A").keys()].sort()), rowsBefore, "중복 자료·회차가 생기지 않는다");
  same(L.store.db("A").get("libround:mGone~r1").questions.map((q) => q.id), qIds);
  assert.equal(db.history.length, 1);
});

test("2F-1 삭제 자료 복원(화면): 같은 PDF를 다시 고르면 [삭제한 자료 복원]으로 자료·문항 id를 그대로 되살리고 원본은 해시 확인 뒤 연결한다", async () => {
  const L = await libEnv();
  const db = L.db;
  assert.ok(L.ls.claimMaterial("mBack"));
  db.studyMaterials = [mkMat("mBack", { fileHash: "hash-back" })];
  assert.ok(L.ls.claimRound("mBack", "r1"));
  db.studyRounds = [mkRound("mBack", "r1", 1)];
  db.questions.push(mkQ("mBack", "r1", 1));
  db.history.push({ id: 1, sourceMaterialId: "mBack", sourceRoundId: "r1", score: 60 });
  L.w.saveAppDB(); await settle();
  const qIds = db.questions.filter((q) => q.sourceMaterialId === "mBack").map((q) => q.id);
  const roundBefore = clone(L.store.db("A").get("libround:mBack~r1"));
  await L.ls.deleteRounds(L.ls.keysOfMaterial("mBack")); await L.ls.deleteMaterialRecord("mBack");
  L.ls.mergeInto(db); await settle();
  assert.ok(!db.questions.some((q) => q.sourceMaterialId === "mBack"), "삭제 표시로 선택에서 빠졌다");
  same(L.ls.deletedMaterials().map((x) => x.materialId), ["mBack"]);
  L.LIB.openRegister();
  await L.LIB.acceptFile({ name: "back.pdf", size: 9, type: "application/pdf", arrayBuffer: async () => new TextEncoder().encode("hash-back").buffer });
  assert.equal(L.LIB._state.wizard.deletedDuplicate.materialId, "mBack");
  await L.LIB.restoreFromWizard(); await settle();
  const row = L.store.db("A").get("libround:mBack~r1");
  same([row.status, row.rev], ["active", roundBefore.rev + 2], "삭제 표시 판 다음의 새 판, 상태만 active");
  same([row.round, row.questions], [roundBefore.round, roundBefore.questions], "내용 그대로");
  same(db.questions.filter((q) => q.sourceMaterialId === "mBack").map((q) => q.id), qIds, "같은 문항 id로 선택에 돌아온다");
  assert.ok(db.studyMaterials.some((m) => m.materialId === "mBack"), "자료 카드도 돌아온다");
  assert.ok(L.calls.some((c) => c[0] === "savePdf"), "해시가 같은 파일을 원본으로 연결");
  assert.equal(L.LIB._state.wizard, null, "새 자료 등록을 진행하지 않는다");
  assert.equal(db.history.length, 1, "응시 기록 그대로");
  same(L.ls.deletedMaterials(), []);
  assert.ok(!L.store.db("A").has("libmat:" + "mBack") || L.store.db("A").get("libmat:mBack").deleted === false, "자료 행의 삭제 표시 해제");
});
