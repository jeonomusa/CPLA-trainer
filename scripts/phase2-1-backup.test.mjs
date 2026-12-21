/**
 * Phase 2.1 2F-1 — 백업 파일 v2·복구·삭제 자료 복원과 Property 35(작업 2.21).
 *
 * 실제로 실행하는 것: storage-split.js의 buildBackup·parseBackup·prepareImport·planImport,
 *   attempt-store.js·library-store.js의 백업 수집·복구 추가·삭제 자료 복원(가짜 기기 저장소·가짜 Firestore),
 *   app.js의 buildFullBackup·exportFullBackup·importBackupText·applyBackupPlan(함수 본문을 꺼내 가짜 화면에서 실행).
 * 가짜인 것: IndexedDB(Map), Firestore 서버·트랜잭션·onSnapshot(Map), 확인창·다운로드·화면.
 * 실제 브라우저 다운로드·파일 선택, 실제 Firestore 규칙(복원 쓰기 허용 여부)·네트워크는 여기서 검증하지 못한다(QA 실기 대상).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll as forAllRaw, int, pick, text, jsonValue } from "./helpers/prop.mjs";

function forAll(name, gen, prop, opts) {
  try {
    return forAllRaw(name, gen, prop, opts);
  } catch (e) {
    const input = JSON.stringify(e.input);
    throw new Error(e.message + (input && input.length < 3000 ? "\n  입력: " + input : ""), { cause: e });
  }
}

const SRC = (f) => readFileSync(new URL("../js/" + f, import.meta.url), "utf8");
function load() {
  const sandbox = { window: {}, console, setTimeout, document: { getElementById: () => null } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["rubric-verify.js", "study-core.js", "storage-split.js", "account-guard.js", "attempt-store.js", "library-store.js"]) vm.runInContext(SRC(f), sandbox, { filename: f });
  return sandbox.window;
}
const W = load();
const SPLIT = W.CPLAStorageSplit, AG = W.CPLAAccountGuard;
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg || "값이 같아야 한다");
const H = (v) => AG.fallbackHash(AG.stableStringify(v));
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 40; i++) await tick(); };

// ───────────────────────── 데이터 ─────────────────────────

let seq = 0;
const mkRec = (over) => { const id = 1765000000000 + (++seq); return { id, date: "2026-12-2" + (seq % 9), subject: "노동법", question: "문제 " + seq, rubric: "기준", fullAnswer: "답안 " + seq, score: 70, feedback: { good: "g" }, ...over }; };
const mkMat = (id, over) => ({ materialId: id, title: "자료 " + id, fileName: id + ".pdf", fileHash: "h_" + id, pageCount: 4, subject: "노동법", updatedAt: "2026-12-24T00:00:00Z", rounds: [{ roundId: "r1", roundNo: 1 }, { roundId: "r2", roundNo: 2 }], ...over });
const mkRound = (m, r, no) => ({ roundId: r, materialId: m, roundNo: no, title: no + "회", startPage: 1, endPage: 2, status: "approved", instructorFeedback: { text: "채점평 " + m + r } });
const mkQ = (m, r, no) => ({ id: "lib_" + m + "_" + r + "_q" + no, subject: "노동법", question: "문제 " + m + r + no, rubric: "답 " + m + r + no, sourceMaterialId: m, sourceRoundId: r, sourceQuestionNo: no });
const roundItem = (m, r, over) => {
  const it = { roundKey: m + "~" + r, materialId: m, roundId: r, rev: 1, status: "active", round: mkRound(m, r, 1), questions: [mkQ(m, r, 1)], material: mkMat(m), sync: "synced", ...over };
  it.hash = H({ status: it.status, round: it.round, questions: it.questions, material: it.material });
  return it;
};
const attemptItem = (rec, over) => ({ attemptId: "rec_" + rec.id, id: rec.id, rev: 1, record: rec, sync: "synced", ...over });

// ───────────────────────── Property 35 ─────────────────────────

test("Property 35: 백업 내보내기·가져오기 왕복은 내용을 보존한다(v2는 모든 항목이 같은 식별자로, v1은 본문만)", () => {
  forAll("P35", (r) => {
    const main = { history: [], flashcards: [{ id: 1, front: text(r, { max: 20, wellFormed: true }) }], questions: [], outlines: [], studyLog: { x: jsonValue(r) } };
    for (let i = 0; i < int(r, 0, 3); i++) main.history.push(mkRec({ question: text(r, { max: 40, wellFormed: true }) }));
    const attempts = [];
    for (let i = 0; i < int(r, 0, 4); i++) attempts.push(attemptItem(mkRec({ fullAnswer: text(r, { max: 80, wellFormed: true }) }), { rev: int(r, 1, 5), sync: pick(r, ["synced", "pending", "too_large"]) }));
    const rounds = [];
    for (let i = 0; i < int(r, 0, 4); i++) rounds.push(roundItem("m" + i + "x" + int(r, 0, 999), "r" + int(r, 1, 3), { status: pick(r, ["active", "deleted"]), rev: int(r, 1, 4), material: r() < 0.5 ? null : mkMat("m" + i) }));
    rounds.forEach((x) => { x.material = x.material ? { ...x.material, materialId: x.materialId } : null; x.hash = H({ status: x.status, round: x.round, questions: x.questions, material: x.material }); });
    const materials = r() < 0.5 ? [{ materialId: "solo" + int(r, 0, 99), material: null, deleted: false }] : [];
    materials.forEach((m) => { m.material = mkMat(m.materialId); });
    const conflicts = { attempts: attempts.slice(0, 1).map((a) => ({ ...a, record: { ...a.record, score: 1 }, sync: "conflict" })), rounds: rounds.slice(0, 1).map((x) => ({ ...x, sync: "conflict" })), materials: [] };
    const missing = r() < 0.3 ? { attempts: [{ id: "rec_9", reason: "no_detail" }], rounds: [] } : { attempts: [], rounds: [] };
    const owner = r() < 0.5 ? { scope: "account", uid: "uidA_1" } : { scope: "local", uid: null };
    return { main, attempts, rounds, materials, conflicts, missing, owner };
  }, (p) => {
    const before = JSON.stringify(p);
    const file = SPLIT.buildBackup({ exportedAt: "2026-12-24T00:00:00Z", ...p });
    assert.equal(JSON.stringify(p), before, "입력을 바꾸지 않는다");
    assert.equal(file.complete, !p.missing.attempts.length, "누락이 있으면 전체 백업이 아니다");
    assert.equal(file.pdfIncluded, false);
    assert.ok(!("history" in file) && !("flashcards" in file), "최상위에 앱 DB 키가 없다(구버전 복구는 거부)");
    const back = SPLIT.parseBackup(JSON.stringify(file));
    assert.ok(back.ok, JSON.stringify(back));
    assert.equal(back.version, 2);
    const b = back.backup;
    // 내용 비교는 필드 순서와 무관하게 한다(파일을 읽으면 필드가 정해진 순서로 다시 배열된다. 값은 그대로여야 한다).
    const eq = (x, y, msg) => assert.equal(AG.stableStringify(x), AG.stableStringify(y), msg);
    eq(b.main, p.main, "본문");
    const byId = (l, f) => l.slice().sort((x, y) => String(f(x)).localeCompare(String(f(y))));
    eq(byId(b.attempts, (a) => a.attemptId), byId(p.attempts, (a) => a.attemptId), "응시 기록(같은 식별자·판·동기화 상태)");
    eq(byId(b.rounds, (x) => x.roundKey), byId(p.rounds, (x) => x.roundKey), "회차(삭제 표시 포함)");
    eq(b.materials, p.materials, "자료 행");
    eq(byId(b.conflicts.attempts, (a) => a.attemptId), byId(p.conflicts.attempts, (a) => a.attemptId), "충돌 사본");
    eq(b.conflicts.rounds, p.conflicts.rounds);
    eq(b.owner, p.owner);
    for (const x of b.rounds) assert.equal(H({ status: x.status, round: x.round, questions: x.questions, material: x.material }), x.hash, "읽은 회차의 해시가 내용과 맞는다(복구 검사 통과)");
    // 다시 만들어도 같은 파일(결정적)
    same(SPLIT.buildBackup({ exportedAt: "2026-12-24T00:00:00Z", ...p }), file);
    // v1(기존 백업): 본문만, 하위 항목 없음
    const v1 = SPLIT.parseBackup(JSON.stringify(p.main));
    assert.ok(v1.ok && v1.version === 1);
    eq(v1.backup.main, p.main);
    same([v1.backup.attempts, v1.backup.rounds, v1.backup.materials], [[], [], []], "v1은 하위 문서를 만들지 않는다");
  });
});

test("parseBackup: 형식·지원 버전을 먼저 검사하고, 하나라도 틀리면 파일 전체를 거부한다", () => {
  const good = SPLIT.buildBackup({ owner: { uid: "A" }, main: { history: [], flashcards: [] }, attempts: [attemptItem(mkRec())], rounds: [roundItem("mA", "r1")], materials: [], conflicts: {} });
  assert.ok(SPLIT.parseBackup(JSON.stringify(good)).ok);
  const bad = (mut, reason) => { const f = clone(good); mut(f); const r = SPLIT.parseBackup(JSON.stringify(f)); assert.equal(r.ok, false, JSON.stringify(f).slice(0, 80)); if (reason) assert.equal(r.reason, reason); };
  assert.equal(SPLIT.parseBackup("{not json").reason, "bad_json");
  assert.equal(SPLIT.parseBackup("[]").reason, "not_backup");
  assert.equal(SPLIT.parseBackup(JSON.stringify({ history: [] })).reason, "not_backup", "v1인데 flashcards 없음");
  assert.equal(SPLIT.parseBackup(JSON.stringify({ kind: "cpla-pending-result", v: 1 })).reason, "pending_result");
  bad((f) => { f.kind = "other"; }, "not_backup");
  bad((f) => { f.v = 3; }, "newer_version");
  bad((f) => { f.v = 1; }, "bad_format");
  bad((f) => { delete f.main.flashcards; }, "bad_format");
  bad((f) => { f.owner = { scope: "account", uid: "a/../b" }; }, "bad_format");
  bad((f) => { f.owner = { scope: "local", uid: "A" }; }, "bad_format");
  bad((f) => { f.attempts[0].attemptId = "rec_1"; }, "bad_format"); // id와 맞지 않음
  bad((f) => { f.attempts.push(clone(f.attempts[0])); }, "bad_format"); // 같은 ID 두 번
  bad((f) => { f.attempts[0].sync = "weird"; }, "bad_format");
  bad((f) => { f.rounds[0].roundKey = "mA~r2"; }, "bad_format");
  bad((f) => { f.rounds[0].status = "purged"; }, "bad_format");
  bad((f) => { f.rounds[0].questions = {}; }, "bad_format");
  bad((f) => { f.materials = [{ materialId: "m/x", material: null }]; }, "bad_format");
  bad((f) => { delete f.conflicts; }, "bad_format");
  bad((f) => { f.conflicts.rounds = [{ roundKey: "x" }]; }, "bad_format");
  // 구버전 앱의 복구 검사(doImportDB: history·flashcards 확인)는 v2 파일을 받지 않는다.
  assert.ok(!good.history || !good.flashcards, "구버전 앱은 v2 파일을 거부하고 아무것도 바꾸지 않는다");
});

test("prepareImport: 분리 저장 ID와 겹치는 본문 항목은 본문에 다시 넣지 않고 비교 대상으로 돌린다(기존 구조 자료는 그대로)", () => {
  const legacyRec = mkRec(), splitRec = mkRec();
  const main = {
    history: [legacyRec, splitRec], flashcards: [],
    studyMaterials: [mkMat("mOld"), mkMat("mNew")],
    studyRounds: [mkRound("mOld", "r1", 1), mkRound("mOld", "r2", 2), mkRound("mNew", "r1", 1)],
    questions: [mkQ("mOld", "r1", 1), mkQ("mOld", "r2", 1), mkQ("mNew", "r1", 1), { id: "manual_1", question: "수동" }],
  };
  // mOld~r2: 기존 자료(mOld)에 새로 만든 분리 회차. mNew: 분리 자료 전체.
  const known = { attemptIds: [splitRec.id], roundKeys: ["mOld~r2", "mNew~r1"], materialIds: ["mNew"], account: true };
  const before = JSON.stringify(main);
  const p = SPLIT.prepareImport({ main, attempts: [], rounds: [], materials: [], conflicts: { attempts: [], rounds: [], materials: [] } }, known);
  assert.equal(JSON.stringify(main), before, "입력을 바꾸지 않는다");
  same(p.main.history.map((h) => h.id), [legacyRec.id]);
  same(p.main.studyMaterials.map((m) => m.materialId), ["mOld"], "기존 자료 레코드는 남는다");
  same(p.main.studyRounds.map((r) => r.materialId + "~" + r.roundId), ["mOld~r1"]);
  same(p.main.questions.map((q) => q.id), ["lib_mOld_r1_q1", "manual_1"]);
  same(p.fromMain.attempts.map((a) => a.id), [splitRec.id]);
  same(p.fromMain.rounds.map((g) => [g.roundKey, g.questions.length]), [["mOld~r2", 1], ["mNew~r1", 1]]);
  // 로컬 범위: 파일의 분리 항목 ID로는 본문을 거르지 않는다(적용하지 않으므로 지우면 유실)
  const p2 = SPLIT.prepareImport({ main, attempts: [attemptItem(legacyRec)], rounds: [], materials: [], conflicts: { attempts: [], rounds: [], materials: [] } }, { account: false });
  same(p2.main.history.map((h) => h.id), [legacyRec.id, splitRec.id]);
});

test("planImport: 같은 ID·같은 내용은 건너뛰고, 다른 내용·확인 불가는 덮지 않고 사본으로, 없는 ID만 추가한다", () => {
  const recSame = mkRec(), recDiff = mkRec(), recNew = mkRec(), recUnk = mkRec();
  const rSame = roundItem("mS", "r1"), rDiff = roundItem("mD", "r1"), rNew = roundItem("mN", "r1"), rPdf = roundItem("mP", "r1", { material: mkMat("mP", { fileHash: "H_SHARED" }) });
  rPdf.hash = H({ status: rPdf.status, round: rPdf.round, questions: rPdf.questions, material: rPdf.material });
  const backup = {
    main: { history: [], flashcards: [] },
    attempts: [recSame, recDiff, recNew, recUnk].map((r) => attemptItem(r)),
    rounds: [rSame, rDiff, rNew, rPdf], materials: [],
    conflicts: { attempts: [attemptItem(recSame, { sync: "conflict" })], rounds: [], materials: [] },
  };
  const lookup = {
    attempts: { [recSame.id]: { exists: true, verified: true, record: recSame }, [recDiff.id]: { exists: true, verified: true, record: { ...recDiff, score: 1 } }, [recNew.id]: { exists: false, verified: true }, [recUnk.id]: { exists: true, verified: false } },
    rounds: { "mS~r1": { exists: true, verified: true, hash: rSame.hash, content: rSame }, "mD~r1": { exists: true, verified: true, hash: "other", content: { round: {}, questions: [] } }, "mN~r1": { exists: false, verified: true }, "mP~r1": { exists: false, verified: true } },
    materials: {},
  };
  const prep = SPLIT.prepareImport(backup, { account: true });
  const plan = SPLIT.planImport({ prepared: prep, hash: H, lookup, materialsByHash: { h_shared: ["mOther"] }, account: true });
  assert.ok(plan.ok);
  same(plan.add.attempts.map((a) => a.id), [recNew.id]);
  same(plan.add.rounds.map((r) => r.roundKey), ["mN~r1"]);
  same(plan.copies.map((c) => [c.type, c.id, c.reason]).sort(), [["attempt", "rec_" + recDiff.id, "different"], ["attempt", "rec_" + recUnk.id, "unverified"], ["round", "mD~r1", "different"], ["round", "mP~r1", "same_pdf"]].sort());
  assert.equal(plan.same, 3, "같은 기록·같은 회차·지금과 같은 충돌 판");
  for (const c of plan.copies) {
    assert.ok(c.key.startsWith("bkcopy:" + c.type + ":" + c.id + ":"));
    assert.ok(SPLIT.readBackupItem(c.type, c.item), "사본은 다음 백업 파일에 그대로 담을 수 있는 모양");
  }
  // 같은 입력이면 같은 사본 키(반복 복구해도 사본이 늘지 않는다)
  same(SPLIT.planImport({ prepared: SPLIT.prepareImport(backup, { account: true }), hash: H, lookup, materialsByHash: { h_shared: ["mOther"] }, account: true }).copies.map((c) => c.key), plan.copies.map((c) => c.key));
  // 회차 해시가 내용과 다르면(손상·변조) 파일 전체를 거부한다
  const tampered = clone(backup); tampered.rounds[0].questions[0].question = "바뀜";
  assert.equal(SPLIT.planImport({ prepared: SPLIT.prepareImport(tampered, { account: true }), hash: H, lookup, account: true }).ok, false);
  // 로컬 범위: 아무것도 추가·사본하지 않고 개수만
  const local = SPLIT.planImport({ prepared: SPLIT.prepareImport(backup, { account: false }), hash: H, lookup: {}, account: false });
  same([local.add.attempts.length, local.add.rounds.length, local.copies.length, local.notApplied], [0, 0, 0, 9]);
});

// ───────────────────────── 가짜 환경 ─────────────────────────

function makeStore() {
  const dbs = new Map();
  const s = {
    dbs, failPut: null,
    db: (uid) => { if (!dbs.has(uid)) dbs.set(uid, new Map()); return dbs.get(uid); },
    list: async (uid) => [...s.db(uid).values()].map(clone),
    get: async (uid, key) => clone(s.db(uid).get(key)),
    put: async (uid, row) => { if (s.failPut && s.failPut(row)) throw new Error("QuotaExceededError"); s.db(uid).set(row.materialId, clone(row)); },
  };
  return s;
}
function deepMerge(a, b) {
  const isMap = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (!isMap(a) || !isMap(b)) return clone(b);
  const o = clone(a);
  for (const k of Object.keys(b)) o[k] = isMap(o[k]) && isMap(b[k]) ? deepMerge(o[k], b[k]) : clone(b[k]);
  return o;
}
function makeServer() {
  const docs = new Map();
  const listeners = [];
  const srv = {
    docs, offline: false, commits: 0, writes: [], reads: [], fromCache: false,
    notify() { for (const l of listeners) l.next(srv.snap(l.path)); },
    snap(path) {
      const out = [];
      for (const [p, d] of docs) if (p.startsWith(path + "/") && p.split("/").length === path.split("/").length + 1) out.push({ data: () => clone(d) });
      return { forEach: (fn) => out.forEach(fn), metadata: { fromCache: srv.fromCache } };
    },
    runTransaction: async (fn) => {
      if (srv.offline) throw Object.assign(new Error("unavailable"), { code: "unavailable" });
      const writes = [];
      const tx = {
        get: async (ref) => { srv.reads.push(ref.path); const d = docs.get(ref.path); return { exists: () => d !== undefined, data: () => clone(d) }; },
        set: (ref, data, opts) => writes.push({ path: ref.path, data: clone(data), merge: !!(opts && opts.merge) }),
      };
      const out = await fn(tx);
      for (const w of writes) { docs.set(w.path, w.merge ? deepMerge(docs.get(w.path), w.data) : w.data); srv.writes.push(w.path); }
      if (writes.length) { srv.commits++; srv.notify(); }
      return out;
    },
    getDoc: async (ref) => {
      srv.reads.push(ref.path);
      if (srv.offline) throw Object.assign(new Error("unavailable"), { code: "unavailable" });
      const d = docs.get(ref.path);
      return { exists: () => d !== undefined, data: () => clone(d) };
    },
    onSnapshot: (coll, next) => { const l = { path: coll.path, next }; listeners.push(l); next(srv.snap(coll.path)); return () => listeners.splice(listeners.indexOf(l), 1); },
  };
  return srv;
}

/** 한 기기: 같은 기기 저장소를 쓰는 응시 기록·학습자료 저장소와 합친 뷰(app.js의 메모리 DB 흉내). */
function device(srv) {
  const store = makeStore();
  const guard = { uid: null, live: true };
  const now = (() => { let t = 1000; return () => ++t; })();
  const dev = { store, guard, db: null };
  dev.as = W.CPLAAttemptStore.create({ store, env: () => "qa", now });
  dev.ls = W.CPLALibraryStore.create({ store, env: () => "qa", now, emit: (type, detail) => { if (type === "cpla-library-changed" && dev.db && detail.uid === dev.ls.uid()) dev.ls.mergeInto(dev.db); } });
  const adapter = (S, uid) => S.firestoreAdapter({ uid, isCurrent: () => guard.uid === uid && guard.live, runTransaction: srv.runTransaction, ref: (path) => ({ path }), coll: (path) => ({ path }), getDoc: srv.getDoc, onSnapshot: srv.onSnapshot });
  dev.connect = () => { dev.as.connect(adapter(W.CPLAAttemptStore, guard.uid)); dev.ls.connect(adapter(W.CPLALibraryStore, guard.uid)); };
  dev.login = async (uid, legacy, o) => {
    guard.uid = uid;
    dev.db = clone(legacy || { history: [], questions: [], flashcards: [] });
    dev.as.open(uid); dev.ls.open(uid);
    if (!(o && o.offline)) dev.connect();
    await dev.as.ready(); await dev.ls.ready(); await settle();
    dev.ls.mergeInto(dev.db);
  };
  dev.save = () => { dev.ls.capture(dev.db); };
  dev.sync = async () => { await settle(); await dev.as.flush(); await dev.ls.flush(); await settle(); };
  /** 분리 자료(PDF) 하나와 회차들을 등록한다(study-library.js 등록 경로와 같은 순서: claim → 메모리 DB → saveDB). */
  dev.addMaterial = async (mid, roundIds) => {
    assert.ok(dev.ls.claimMaterial(mid));
    dev.db.studyMaterials = (dev.db.studyMaterials || []).concat([mkMat(mid, { rounds: roundIds.map((r, i) => ({ roundId: r, roundNo: i + 1 })) })]);
    for (const r of roundIds) {
      assert.ok(dev.ls.claimRound(mid, r));
      dev.db.studyRounds = (dev.db.studyRounds || []).concat([mkRound(mid, r, Number(r.slice(1)))]);
      dev.db.questions.push(mkQ(mid, r, 1));
    }
    dev.save(); await dev.sync();
  };
  return dev;
}

// ───────────────────────── 저장소 수준 ─────────────────────────

test("백업 수집(저장소): 다른 기기 기록·회차(삭제 표시 포함)는 서버 문서로 넣고, 색인만 있고 상세가 없으면 누락으로 보고한다", async () => {
  const srv = makeServer();
  const a = device(srv);
  await a.login("A");
  await a.addMaterial("mA", ["r1", "r2", "r3"]);
  await a.ls.deleteRounds(["mA~r2"]); await a.sync();
  const rec = mkRec(); await a.as.save(rec); await a.sync();
  assert.ok(srv.docs.get("users/A/rounds/mA~r2").status === "deleted");
  const b = device(srv);
  await b.login("A");
  const la = await b.ls.collectBackup(), aa = await b.as.collectBackup();
  same(la.rounds.map((x) => [x.roundKey, x.status]), [["mA~r1", "active"], ["mA~r2", "deleted"], ["mA~r3", "active"]], "삭제 표시 회차도 서버에서 받는다");
  same([la.missing, la.reasons, aa.missing, aa.reasons], [[], [], [], []]);
  same(aa.attempts.map((x) => [x.id, x.record.fullAnswer]), [[rec.id, rec.fullAnswer]], "다른 기기 기록의 상세");
  assert.ok(b.as.has(rec.id), "받은 기록은 상세 열람과 같이 이 기기 사본으로 둔다");
  // 색인만 있고 상세 문서가 없음 / 색인과 상세의 판이 다름
  srv.docs.delete("users/A/rounds/mA~r3");
  const d1 = clone(srv.docs.get("users/A/rounds/mA~r1")); d1.rev = 9; srv.docs.set("users/A/rounds/mA~r1", d1);
  const c = device(srv);
  await c.login("A");
  const lc = await c.ls.collectBackup();
  same(lc.missing.map((m) => [m.id, m.reason]).sort(), [["mA~r1", "mismatch"], ["mA~r3", "no_detail"]]);
  // 오프라인(서버 읽기 실패)이면 누락
  srv.offline = true;
  const d = device(srv);
  await d.login("A", null, { offline: true });
  const ld = await d.ls.collectBackup(), ad = await d.as.collectBackup();
  assert.ok(ld.reasons.includes("cloud_unchecked") && ad.reasons.includes("cloud_unchecked"), "목록을 확인하지 못했으면 전체 백업이 아니다");
});

test("백업 수집(저장소): 이 기기 판이 서버와 갈라졌으면 서버 판과 이 기기 판(충돌 사본)을 모두 담는다", async () => {
  const srv = makeServer();
  const a = device(srv), b = device(srv);
  await a.login("A"); await a.addMaterial("mC", ["r1"]);
  const rec = mkRec(); await a.as.save(rec); await a.sync();
  await b.login("A"); await b.sync();
  await b.as.fetchFull(rec.id);
  // B 오프라인에서 수정, A가 먼저 수정·전송 → B 연결 시 충돌
  b.as.disconnect(); b.ls.disconnect();
  await b.as.save({ ...rec, score: 11 });
  b.db.studyRounds.find((r) => r.materialId === "mC").title = "B 판"; b.save(); await settle();
  await a.as.save({ ...rec, score: 99 });
  a.db.studyRounds.find((r) => r.materialId === "mC").title = "A 판"; a.save(); await a.sync();
  b.connect(); await b.sync();
  assert.equal(b.as.statusOf(rec.id), "conflict");
  const ab = await b.as.collectBackup(), lb = await b.ls.collectBackup();
  same(ab.attempts.map((x) => x.record.score), [99], "대표 판 = 서버 판");
  same(ab.conflicts.map((x) => [x.record.score, x.sync]), [[11, "conflict"]], "이 기기 판은 충돌 사본으로");
  same(lb.rounds.map((x) => x.round.title), ["A 판"]);
  same(lb.conflicts.map((x) => x.round.title), ["B 판"]);
  assert.equal(srv.docs.get("users/A/attempts/rec_" + rec.id).record.score, 99, "백업은 서버를 바꾸지 않는다");
});

test("backupStamp: 서버 판의 사본을 받는 것은 변경이 아니고, 색인 변경·미동기화 저장은 변경이다", async () => {
  const srv = makeServer();
  const a = device(srv), b = device(srv);
  await a.login("A"); await a.addMaterial("mS", ["r1"]); await a.as.save(mkRec()); await a.sync();
  await b.login("A");
  const s0 = b.as.backupStamp() + b.ls.backupStamp();
  await b.as.collectBackup(); await b.ls.collectBackup();
  assert.equal(b.as.backupStamp() + b.ls.backupStamp(), s0, "백업용으로 받은 사본은 표지를 바꾸지 않는다");
  await a.as.save(mkRec()); await a.sync();
  assert.notEqual(b.as.backupStamp() + b.ls.backupStamp(), s0, "다른 기기의 새 기록");
  const s1 = b.as.backupStamp();
  b.as.disconnect(); await b.as.save(mkRec());
  assert.notEqual(b.as.backupStamp(), s1, "이 기기의 미동기화 저장");
});

test("복구 추가(저장소): 없는 ID만 넣고 기존 전송 경로로 올리며, 이미 있는 ID와 서버의 같은 ID는 덮지 않는다", async () => {
  const srv = makeServer();
  const a = device(srv);
  await a.login("A");
  const keep = mkRec(); await a.as.save(keep); await a.sync();
  const fresh = attemptItem(mkRec(), { rev: 3 });
  const r = await a.as.importRecords([attemptItem({ ...keep, score: 0 }), fresh]);
  same([r.added, r.skipped], [[fresh.id], [keep.id]]);
  await a.sync();
  assert.equal(srv.docs.get("users/A/attempts/rec_" + keep.id).record.score, keep.score, "있는 기록은 그대로");
  same([srv.docs.get("users/A/attempts/" + fresh.attemptId).rev, srv.docs.get("users/A/attempts/" + fresh.attemptId).record], [3, fresh.record], "같은 식별자·판으로 복원");
  // 경합: 계획 뒤 서버에 같은 ID가 다른 내용으로 생김 → 덮지 않고 충돌로 보존
  const race = attemptItem(mkRec());
  const plan = SPLIT.planAttemptWrite({ uid: "A", record: { ...race.record, score: 5 }, rev: 1 });
  a.as.disconnect();
  await a.as.importRecords([race]);
  srv.docs.set(plan.attemptPath, plan.attemptDoc);
  a.connect(); await a.sync();
  assert.equal(srv.docs.get(plan.attemptPath).record.score, 5, "서버 값 유지");
  assert.equal(a.as.statusOf(race.id), "conflict", "이 기기 값은 충돌로 보존, 자동 재전송 없음");
  // 학습자료 회차
  const item = roundItem("mI", "r1", { rev: 2, status: "deleted" });
  const rr = await a.ls.importRounds([item, item]);
  same([rr.added, rr.skipped], [["mI~r1"], ["mI~r1"]]);
  await a.sync();
  const doc = srv.docs.get("users/A/rounds/mI~r1"), idx = srv.docs.get("users/A/libraryIndex/mI~r1");
  same([doc.rev, doc.status, idx.rev, idx.hash, idx.status], [2, "deleted", 2, doc.hash, "deleted"], "삭제 표시도 그대로, 상세·색인 같은 판·해시");
  assert.equal(doc.hash, item.hash);
});

test("삭제 자료 복원(저장소): 내용·자료·문항 id는 그대로, 상태만 active인 새 판이고 상세·색인이 함께 갱신된다", async () => {
  const srv = makeServer();
  const a = device(srv);
  await a.login("A");
  await a.addMaterial("mR", ["r1", "r2"]);
  const before = clone(srv.docs.get("users/A/rounds/mR~r1"));
  await a.ls.deleteRounds(a.ls.keysOfMaterial("mR")); await a.ls.deleteMaterialRecord("mR"); a.ls.mergeInto(a.db); await a.sync();
  assert.ok(!a.db.questions.some((q) => q.sourceMaterialId === "mR"), "삭제 표시로 선택에서 빠짐");
  same(a.ls.deletedMaterials().map((x) => [x.materialId, x.keys, x.whole]), [["mR", ["mR~r1", "mR~r2"], true]]);
  const delRev = srv.docs.get("users/A/rounds/mR~r1").rev;
  const res = await a.ls.restoreMaterial("mR");
  same([res.ok, res.done, res.failed], [true, ["mR~r1", "mR~r2"], []]);
  await a.sync();
  const doc = srv.docs.get("users/A/rounds/mR~r1"), idx = srv.docs.get("users/A/libraryIndex/mR~r1");
  same([doc.status, doc.rev, idx.status, idx.rev, idx.hash], ["active", delRev + 1, "active", delRev + 1, doc.hash]);
  same([doc.round, doc.questions, doc.material], [before.round, before.questions, before.material], "내용 그대로");
  assert.ok(a.db.questions.some((q) => q.id === "lib_mR_r1_q1"), "같은 문항 id로 다시 선택에 나타남");
  assert.ok(a.db.studyMaterials.some((m) => m.materialId === "mR"), "자료 카드도 돌아온다");
  same(a.ls.deletedMaterials(), []);
  // 다른 기기(이 기기에 삭제 회차 사본이 없음): 서버 문서를 읽어 복원한다. 오프라인이면 아무것도 바꾸지 않는다.
  await a.ls.deleteRounds(["mR~r2"]); await a.sync();
  const b = device(srv);
  await b.login("A");
  same(b.ls.deletedMaterials().map((x) => [x.materialId, x.keys, x.whole]), [["mR", ["mR~r2"], false]], "일부 회차 삭제");
  const snapshot = JSON.stringify([...srv.docs.entries()]);
  srv.offline = true;
  const off = await b.ls.restoreMaterial("mR");
  same([off.ok, off.failed], [false, ["mR~r2"]]);
  assert.equal(JSON.stringify([...srv.docs.entries()]), snapshot, "서버 그대로");
  srv.offline = false;
  const on = await b.ls.restoreMaterial("mR");
  assert.ok(on.ok); await b.sync();
  same([srv.docs.get("users/A/rounds/mR~r2").status, srv.docs.get("users/A/libraryIndex/mR~r2").status], ["active", "active"]);
});

// ───────────────────────── app.js 연결(함수 본문을 꺼내 실행) ─────────────────────────

const APP = SRC("app.js");
function extract(name) {
  const at = APP.search(new RegExp("\\n\\s*(async\\s+)?function " + name + "\\("));
  assert.ok(at >= 0, "app.js에 없음: " + name);
  const start = APP.indexOf(APP.slice(at).match(/(async\s+)?function /)[0], at);
  let i = APP.indexOf("{", APP.indexOf(")", start));
  let depth = 0;
  for (; i < APP.length; i++) {
    if (APP[i] === "{") depth++;
    else if (APP[i] === "}" && --depth === 0) return APP.slice(start, i + 1);
  }
  throw new Error("함수 끝을 찾지 못함: " + name);
}
const APP_FNS = ["listBackupCopies", "saveBackupCopies", "buildFullBackup", "backupResultText", "exportFullBackup", "importBackupText", "applyBackupPlan"];
function constOf(name) {
  const at = APP.indexOf("const " + name + " = ");
  assert.ok(at >= 0, name);
  return new Function("AG", "return " + APP.slice(at + ("const " + name + " = ").length, APP.indexOf(";\n", at)))(AG);
}

/** app.js 흉내: 메모리 DB·본문서 투영·저장은 기기 객체를 쓰고, 확인창은 decline이 참이면 [취소]를 누른다. */
function appFor(dev, o) {
  const opts = o || {};
  const out = { msgs: [], confirms: [], files: [] };
  const cancelBtn = { onclick: null };
  const scope = {
    ATTEMPTS: dev.as, LIBRARY: dev.ls, SPLIT, AG,
    authGuard: opts.authGuard || { generation: 1 },
    appScopeReady: true, appScopeUid: dev.guard.uid, dbRev: 0,
    getAppDB: () => dev.ls.legacyView(dev.db),
    setAppDB: (newDB) => { const src = dev.ls.stripSplit(newDB); dev.db = { ...dev.db, ...src }; dev.ls.noteLegacy(src); dev.ls.mergeInto(dev.db); },
    saveDB: () => { dev.save(); return true; },
    renderDashboard() {},
    showMsg: (m) => out.msgs.push(m),
    customConfirm: (m, ok) => {
      out.confirms.push(m);
      cancelBtn.onclick = () => {};
      if (opts.decline && opts.decline(m)) queueMicrotask(() => cancelBtn.onclick());
      else ok();
    },
    confirmBackupSaved: (dl, ok, m) => { out.confirms.push("BACKUP:" + m); if (dl() !== false) ok(); return true; },
    downloadBackupFile: (data, prefix) => { out.files.push({ data: clone(data), prefix }); return true; },
    escapeHtml: (s) => String(s), scopeLabel: () => "계정 " + dev.guard.uid,
    window: { isFirstSyncDone: true, CPLASync: null, CPLAStudyStore: { listSessions: (uid) => dev.store.list(uid), saveSession: (uid, row) => dev.store.put(uid, row) } },
    navigator: { onLine: !opts.offline },
    document: { getElementById: (id) => (id === "confirm-cancel" ? cancelBtn : null) },
    setTimeout: (f) => f(),
    IMPORT_REJECT: constOf("IMPORT_REJECT"), fileHashOf: constOf("fileHashOf"), BACKUP_COPY_PREFIX: "bkcopy:", BACKUP_REASON_LABELS: constOf("BACKUP_REASON_LABELS"),
  };
  const code = "let backupBusy = false;\n" + APP_FNS.map(extract).join("\n") + "\nreturn { " + APP_FNS.join(", ") + " };";
  Object.assign(out, new Function(...Object.keys(scope), code)(...Object.values(scope)));
  // 확인 뒤 비동기 적용(applyBackupPlan)이 끝날 때까지 기다린다
  out.restore = async (fileText) => { await out.importBackupText(fileText); await settle(); await dev.sync(); };
  return out;
}

test("app.js 전체 백업: 다른 기기 기록까지 담은 v2 파일을 형식 검사 뒤 내려받고, 누락·오프라인이면 부분 백업으로 표시한다", async () => {
  const srv = makeServer();
  const a = device(srv);
  await a.login("A", { history: [mkRec()], questions: [], flashcards: [{ id: 1 }] });
  await a.addMaterial("mE", ["r1", "r2"]);
  await a.ls.deleteRounds(["mE~r2"]);
  const rec = mkRec(); await a.as.save(rec); await a.sync();
  const b = device(srv);
  await b.login("A", { history: [], questions: [], flashcards: [] });
  const app = appFor(b);
  assert.equal(await app.exportFullBackup(), true);
  const { data: file, prefix } = app.files.pop();
  assert.equal(prefix, "cpla_backup");
  assert.equal(file.complete, true, JSON.stringify(file.incomplete));
  same([file.counts.attempts, file.counts.rounds, file.counts.deletedRounds], [1, 2, 1]);
  assert.equal(file.attempts[0].record.fullAnswer, rec.fullAnswer, "다른 기기 기록의 상세");
  assert.ok(SPLIT.parseBackup(JSON.stringify(file)).ok);
  assert.match(app.confirms.pop(), /원본 PDF는 백업에 들어 있지 않습니다/);
  // 색인만 있고 상세 문서가 없는 회차 → 부분 백업
  srv.docs.delete("users/A/rounds/mE~r2");
  const c = device(srv);
  await c.login("A");
  const appC = appFor(c);
  await appC.exportFullBackup();
  const part = appC.files.pop();
  assert.equal(part.prefix, "cpla_backup_partial");
  same([part.data.complete, part.data.incomplete.rounds], [false, [{ id: "mE~r2", reason: "no_detail" }]]);
  assert.match(appC.confirms.pop(), /전체 백업이 아닙니다\(부분 백업\)[\s\S]*목록에는 있지만 상세 문서가 없음/);
  // 오프라인
  const appOff = appFor(c, { offline: true });
  await appOff.exportFullBackup();
  assert.ok(appOff.files.pop().data.incomplete.reasons.includes("offline"));
});

test("app.js 복구: 빈 계정에 전체 복구하고, 같은 파일을 다시 복구해도 아무것도 늘지 않으며, 원래 계정 경로에 접근하지 않는다", async () => {
  const srv = makeServer();
  const a = device(srv);
  await a.login("A", { history: [mkRec()], questions: [], flashcards: [{ id: 7 }] });
  await a.addMaterial("mX", ["r1", "r2"]);
  await a.ls.deleteRounds(["mX~r2"]);
  const rec = mkRec(); await a.as.save(rec); await a.sync();
  const appA = appFor(a);
  await appA.exportFullBackup();
  const file = appA.files.pop().data;
  assert.equal(file.complete, true);
  const c = device(srv);
  await c.login("C");
  const appC = appFor(c);
  srv.reads.length = 0; srv.writes.length = 0;
  await appC.restore(JSON.stringify(file));
  assert.ok(appC.confirms.some((m) => /다른 계정<\/b>에서 만든 파일입니다/.test(m)), "다른 계정 백업은 명시 승인");
  assert.ok(appC.confirms.some((m) => m.startsWith("BACKUP:")), "본문을 바꾸기 전에 지금 데이터를 백업");
  assert.equal(appC.files[0].prefix, "cpla_before_restore");
  assert.ok(srv.reads.concat(srv.writes).every((p) => p.startsWith("users/C/")), "원래 계정(A) 경로에 접근하지 않는다: " + srv.reads.concat(srv.writes).filter((p) => !p.startsWith("users/C/")).join(","));
  same([srv.docs.get("users/C/rounds/mX~r1").status, srv.docs.get("users/C/rounds/mX~r2").status], ["active", "deleted"], "삭제 표시 보존");
  same(srv.docs.get("users/C/attempts/rec_" + rec.id).record, rec);
  assert.equal(srv.docs.get("users/C/rounds/mX~r1").hash, srv.docs.get("users/A/rounds/mX~r1").hash, "같은 내용");
  same(c.db.flashcards, [{ id: 7 }], "본문 복구");
  assert.ok(c.db.questions.some((q) => q.id === "lib_mX_r1_q1"), "복구한 회차 문항이 선택에 나타남");
  assert.ok(!(c.ls.legacyView(c.db).questions || []).some((q) => q.sourceMaterialId === "mX"), "분리 자료 원문은 본문서에 쌓이지 않는다");
  // 같은 파일 반복 복구
  const commits = srv.commits, rows = c.store.db("C").size;
  await appC.restore(JSON.stringify(file));
  assert.equal(srv.commits, commits, "다시 올리지 않는다");
  assert.equal(c.store.db("C").size, rows, "사본·행이 늘지 않는다");
  assert.ok(!/추가했습니다|충돌 사본 \d+개를 이 기기에 보관/.test(appC.msgs.pop()));
});

test("app.js 복구: 같은 ID·다른 내용은 덮지 않고 이 기기 충돌 사본으로(업로드 없음), 반복해도 사본은 하나이고 다음 백업에 담긴다", async () => {
  const srv = makeServer();
  const a = device(srv);
  await a.login("A");
  await a.addMaterial("mY", ["r1"]);
  const rec = mkRec(); await a.as.save(rec); await a.sync();
  const app = appFor(a);
  await app.exportFullBackup();
  const file = app.files.pop().data;
  file.attempts[0].record.score = 1; // 파일 쪽 내용이 다르다
  file.rounds[0].round.title = "파일 판";
  file.rounds[0].hash = H({ status: file.rounds[0].status, round: file.rounds[0].round, questions: file.rounds[0].questions, material: file.rounds[0].material });
  const commits = srv.commits;
  await app.restore(JSON.stringify(file));
  assert.equal(srv.commits, commits, "충돌 사본은 클라우드에 올리지 않는다");
  assert.equal(srv.docs.get("users/A/attempts/rec_" + rec.id).record.score, rec.score, "서버 그대로");
  assert.equal(a.db.studyRounds.find((r) => r.materialId === "mY").title, "1회", "화면·기기 사본도 그대로");
  const copies = () => [...a.store.db("A").values()].filter((r) => r.kind === "backup-copy");
  same(copies().map((r) => [r.type, r.reason]).sort(), [["attempt", "different"], ["round", "different"]]);
  assert.match(app.msgs.pop(), /충돌 사본 2개를 이 기기에 보관했습니다/);
  await app.restore(JSON.stringify(file));
  assert.equal(copies().length, 2, "같은 파일을 다시 복구해도 사본이 늘지 않는다");
  assert.match(app.msgs.pop(), /이미 보관한 충돌 사본 2개는 다시 만들지 않았습니다/);
  await app.exportFullBackup();
  const next = app.files.pop().data;
  same([next.conflicts.attempts.map((x) => x.record.score), next.conflicts.rounds.map((x) => x.round.title)], [[1], ["파일 판"]], "다음 백업에 사본이 담긴다");
});

test("app.js 복구: 기존 v1·2E 부분 백업은 그대로 받되, 분리 저장 ID의 원문은 본문서에 다시 쌓지 않는다", async () => {
  const srv = makeServer();
  const a = device(srv);
  const legacyRec = mkRec();
  await a.login("A", { history: [legacyRec], questions: [{ id: "manual_1", question: "수동" }], flashcards: [] });
  await a.addMaterial("mV", ["r1"]);
  const split = mkRec(); await a.as.save(split); await a.sync();
  // 2E의 exportDB 모양: 합친 뷰 db + 이 기기 기록 사본을 history에
  const v1 = { ...clone(a.db), history: [legacyRec, split, { ...mkRec(), id: split.id + 1000 }] };
  v1.history[1] = { ...split, score: 3 }; // 분리 기록의 옛 판
  const app = appFor(a);
  await app.restore(JSON.stringify(v1));
  const body = a.ls.legacyView(a.db);
  same(body.history.map((h) => h.id), [legacyRec.id, split.id + 1000], "분리 기록 id는 본문에 다시 넣지 않는다");
  assert.ok(!(body.questions || []).some((q) => q.sourceMaterialId === "mV") && !(body.studyRounds || []).some((r) => r.materialId === "mV"), "분리 회차 원문도");
  same(body.questions.map((q) => q.id), ["manual_1"]);
  const copies = [...a.store.db("A").values()].filter((r) => r.kind === "backup-copy");
  same(copies.map((r) => [r.type, r.item.record && r.item.record.score]), [["attempt", 3]], "다른 내용의 옛 판은 사본으로 보존");
  assert.ok(app.confirms.some((m) => /이미 새 저장 구조에 있는 ID라 본문에 다시 넣지 않습니다/.test(m)));
});

test("app.js 복구: 잘못된 파일·손상·새 버전·목록 미확인은 아무것도 바꾸지 않고 거부한다", async () => {
  const srv = makeServer();
  const a = device(srv);
  await a.login("A", { history: [mkRec()], questions: [], flashcards: [{ id: 1 }] });
  await a.addMaterial("mZ", ["r1"]);
  const app = appFor(a);
  await app.exportFullBackup();
  const good = app.files.pop().data;
  const snap = () => JSON.stringify([a.db, [...a.store.db("A").entries()], [...srv.docs.entries()]]);
  const before = snap();
  const tampered = clone(good); tampered.rounds[0].questions[0].question = "변조";
  const newer = { ...clone(good), v: 3 };
  for (const [t, re] of [["{oops", /JSON 형식이 아닙니다/], [JSON.stringify({ hello: 1 }), /올바른 백업 파일이 아닙니다/], [JSON.stringify(newer), /새 버전에서 만든 백업/], [JSON.stringify(tampered), /손상되었습니다/]]) {
    app.confirms.length = 0;
    await app.restore(t);
    assert.match(app.msgs.pop(), re);
    assert.equal(app.confirms.length, 0, "확인창을 띄우기 전에 거부");
  }
  assert.equal(snap(), before, "데이터 변경 없음");
  // 확인창에서 취소
  const declined = appFor(a, { decline: (m) => /백업 데이터를 복구하시겠습니까/.test(m) });
  await declined.restore(JSON.stringify(good));
  assert.equal(snap(), before);
  // 클라우드 목록을 확인하지 못한 상태(오프라인 로그인)
  const b = device(srv);
  await b.login("A", null, { offline: true });
  const appB = appFor(b);
  await appB.restore(JSON.stringify(good));
  assert.match(appB.msgs.pop(), /클라우드 목록을 아직 확인하지 못해 복구하지 않았습니다/);
  assert.equal(b.store.db("A").size, 0);
});

test("app.js 복구: 로그인하지 않은 범위에서는 본문만 복구하고 새 저장 구조 항목은 넣지 않는다", async () => {
  const srv = makeServer();
  const a = device(srv);
  await a.login("A"); await a.addMaterial("mL", ["r1"]); await a.as.save(mkRec()); await a.sync();
  const app = appFor(a);
  await app.exportFullBackup();
  const file = app.files.pop().data;
  const l = device(srv);
  await l.login(null, { history: [], questions: [], flashcards: [] });
  const appL = appFor(l);
  await appL.restore(JSON.stringify(file));
  // 응시 기록 1 + 회차 1 + 회차 없는 자료 행 1(분리 자료 레코드)
  assert.ok(appL.confirms.some((m) => /로그인하지 않은 상태라 새 저장 구조 항목 3개는 복구하지 않습니다/.test(m)), appL.confirms.join("\n"));
  assert.ok(!l.db.questions.some((q) => q.sourceMaterialId === "mL"), "본문에도 넣지 않는다");
  assert.equal(l.store.dbs.size, 0, "기기 저장소에 쓰지 않는다");
});

// ───────────────────────── 연결부 고정 ─────────────────────────

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");

test("연결부 고정: 설정 화면은 전체 백업을 쓰고, 2F-1 경로에는 클라우드 삭제·규칙 우회가 없다", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(html.includes('onclick="exportFullBackup()"') && !html.includes('onclick="exportDB()"'));
  const a = strip(APP);
  const imp = a.slice(a.indexOf("function doImportDB("), a.indexOf("function resetDB("));
  assert.ok(imp.indexOf("SPLIT.parseBackup(text)") < imp.indexOf("customConfirm") || imp.indexOf("SPLIT.parseBackup(text)") < imp.indexOf("ask("), "검사가 확인·변경보다 먼저");
  assert.ok(imp.indexOf("confirmBackupSaved(") < imp.indexOf("setAppDB(plan.main)"), "본문 교체 전에 지금 데이터 백업");
  for (const f of ["storage-split.js", "attempt-store.js", "library-store.js"]) assert.doesNotMatch(strip(SRC(f)), /deleteDoc|writeBatch|tx\.delete|deleteField/, f + ": 물리 삭제 경로 없음(2F-2)");
  assert.doesNotMatch(strip(SRC("attempt-store.js")), /\.delete\(|\.remove\(|removeItem|clearSession/, "기록 저장소는 지우는 경로가 없다");
  const lib = strip(SRC("study-library.js"));
  assert.ok(lib.includes("CPLAStudyLibrary.restoreFromWizard()") && lib.includes("CPLAStudyLibrary.restoreDeleted("));
  assert.ok(!lib.includes("복원은 이후 업데이트에서 지원"), "복원 안내로 바뀌었다");
});
