/**
 * Phase 2.1 2D — 응시 기록 저장소(js/attempt-store.js, 작업 6.1·6.3)와 Property 31(작업 6.2).
 *
 * 실제로 실행하는 것: attempt-store.js의 저장·대기·전송·계정 전환 로직, firestoreAdapter의 트랜잭션 본문,
 *   app.js의 examHistory·withExamRecord·exportDB·retryExamSaveSplit·trackExamCloudStart(함수 본문을 꺼내 가짜 환경에서 실행).
 * 가짜인 것: IndexedDB(Map), Firestore 서버·트랜잭션·onSnapshot(Map + 원자적 적용), 화면.
 * 실제 Firestore의 트랜잭션 재시도·오프라인 동작·보안 규칙은 여기서 검증하지 못한다(QA 실기 검증 대상).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll as forAllRaw, int, pick } from "./helpers/prop.mjs";

function forAll(name, gen, prop, opts) {
  try {
    return forAllRaw(name, gen, prop, opts);
  } catch (e) {
    const input = JSON.stringify(e.input);
    throw new Error(e.message + (input && input.length < 3000 ? "\n  입력: " + input : ""), { cause: e });
  }
}
async function forAllAsync(name, gen, prop, runs) {
  const n = runs || Number(process.env.PROP_RUNS) || 120;
  const seed = Number(process.env.PROP_SEED) || 0x5eed;
  const { rng } = await import("./helpers/prop.mjs");
  for (let i = 0; i < n; i++) {
    const s = (seed + i) >>> 0;
    const input = gen(rng(s));
    try { await prop(input); } catch (e) {
      throw new Error("[" + name + "] 실패 seed=" + s + " (재현: PROP_SEED=" + s + " PROP_RUNS=1): " + e.message, { cause: e });
    }
  }
}

const SRC = (f) => readFileSync(new URL("../js/" + f, import.meta.url), "utf8");
function load() {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["study-core.js", "storage-split.js", "exam-session.js", "account-guard.js", "attempt-store.js"]) vm.runInContext(SRC(f), sandbox, { filename: f });
  return { SPLIT: sandbox.window.CPLAStorageSplit, AS: sandbox.window.CPLAAttemptStore, S: sandbox.window.CPLAExamSession };
}
const { SPLIT, AS, S } = load();
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 8; i++) await tick(); };

// ───────────────────────── 가짜 환경 ─────────────────────────

/** 계정별 IndexedDB(sessions 저장소)를 흉내 낸다. put/get은 구조화 복제처럼 복사본을 주고받는다. */
function makeStore() {
  const dbs = new Map();
  const s = {
    dbs, failPut: false, failList: false, holdPut: null,
    db: (uid) => { if (!dbs.has(uid)) dbs.set(uid, new Map()); return dbs.get(uid); },
    list: async (uid) => { if (s.failList) throw new Error("idb list"); return [...s.db(uid).values()].map(clone).filter((r) => String(r.materialId).startsWith("attempt:")); },
    get: async (uid, key) => clone(s.db(uid).get(key)),
    put: async (uid, row) => {
      if (s.holdPut) await s.holdPut;
      if (s.failPut) throw Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" });
      s.db(uid).set(row.materialId, clone(row));
    },
  };
  return s;
}

/** Firestore 서버: 경로 → 문서. 트랜잭션은 본문이 끝난 뒤 쓰기를 한꺼번에 적용한다(원자적). */
function makeServer() {
  const docs = new Map();
  const listeners = [];
  const srv = {
    docs, failCommit: null, ackLost: false, commits: 0, reads: 0, txs: 0, beforeApply: null,
    notify() { for (const l of listeners) l.next(srv.indexSnap(l.path)); },
    indexSnap(path) {
      const out = [];
      for (const [p, d] of docs) if (p.startsWith(path + "/") && p.split("/").length === path.split("/").length + 1) out.push({ data: () => clone(d) });
      return { forEach: (fn) => out.forEach(fn) };
    },
    runTransaction: async (fn) => {
      srv.txs++;
      const writes = [];
      const tx = {
        get: async (ref) => { srv.reads++; const d = docs.get(ref.path); return { exists: () => d !== undefined, data: () => clone(d) }; },
        set: (ref, data, opts) => writes.push({ path: ref.path, data: clone(data), merge: !!(opts && opts.merge) }),
      };
      const out = await fn(tx);
      if (srv.failCommit) { const e = srv.failCommit; throw typeof e === "string" ? Object.assign(new Error(e), { code: e }) : e; }
      if (srv.beforeApply) { const f = srv.beforeApply; srv.beforeApply = null; await f(); }
      for (const w of writes) {
        if (w.merge) {
          const cur = docs.get(w.path) || {};
          docs.set(w.path, { ...cur, ...w.data, items: { ...(cur.items || {}), ...(w.data.items || {}) } });
        } else docs.set(w.path, w.data);
      }
      if (writes.length) { srv.commits++; srv.notify(); }
      if (srv.ackLost) throw Object.assign(new Error("deadline-exceeded"), { code: "deadline-exceeded" }); // 서버에는 반영됐지만 응답을 못 받음
      return out;
    },
    getDoc: async (ref) => { srv.reads++; const d = docs.get(ref.path); return { exists: () => d !== undefined, data: () => clone(d) }; },
    onSnapshot: (coll, next, error) => { const l = { path: coll.path, next, error }; listeners.push(l); next(srv.indexSnap(coll.path)); return () => listeners.splice(listeners.indexOf(l), 1); },
    listeners,
  };
  return srv;
}

function adapterFor(srv, uid, guard) {
  return AS.firestoreAdapter({
    uid, isCurrent: () => guard.uid === uid && guard.live,
    runTransaction: srv.runTransaction, ref: (path) => ({ path }), coll: (path) => ({ path }),
    getDoc: srv.getDoc, onSnapshot: srv.onSnapshot,
  });
}

function makeEnv(envName) {
  const store = makeStore();
  const srv = makeServer();
  const events = [];
  const env = { name: envName === undefined ? "qa" : envName };
  const as = AS.create({ store, env: () => env.name, now: () => 1000, emit: (type, detail) => events.push({ type, detail: clone(detail) }) });
  const guard = { uid: null, live: true };
  const login = async (uid, opts) => {
    guard.uid = uid; guard.live = true;
    as.open(uid);
    if (!(opts && opts.offline)) as.connect(adapterFor(srv, uid, guard));
    await as.ready(); await settle();
  };
  return { store, srv, events, env, as, guard, login };
}

let nextId = 1766000000000;
const mkRec = (over) => ({ id: ++nextId, date: "2026-12-20", subject: "노동법", question: "문제", rubric: "기준", score: 50, feedback: { m: "x" }, fullAnswer: "답안", answerLines: { "1-1": "답안" }, ...over });
const docAt = (e, uid, rec) => e.srv.docs.get("users/" + uid + "/attempts/rec_" + rec.id);
const indexAt = (e, uid, month) => e.srv.docs.get("users/" + uid + "/attemptIndex/" + month);
const rowAt = (e, uid, rec) => e.store.db(uid).get("attempt:rec_" + rec.id);

// ───────────────────────── Property 31 ─────────────────────────

test("Property 31: 같은 기록 식별자로 재시도·중복·순서 변경·응답 유실이 섞여도, 끝나면 서버 기록은 하나이고 마지막 내용과 같다", async () => {
  await forAllAsync("P31", (r) => ({
    nRecs: int(r, 1, 3),
    ops: Array.from({ length: int(r, 3, 14) }, () => ({ k: pick(r, ["save", "save", "flush", "flush", "fail", "ack", "offline", "online"]), which: int(r, 0, 2), score: int(r, 0, 100) })),
  }), async ({ nRecs, ops }) => {
    const e = makeEnv();
    await e.login("A");
    const recs = Array.from({ length: nRecs }, () => mkRec());
    const saved = new Map(); // id → 마지막으로 저장(ok)한 내용
    for (const op of ops) {
      const rec = recs[op.which % nRecs];
      e.srv.failCommit = null; e.srv.ackLost = false;
      if (op.k === "save") {
        rec.score = op.score;
        const res = await e.as.save(rec);
        assert.equal(res.ok, true, res.reason);
        saved.set(rec.id, clone(rec));
      } else if (op.k === "fail") { e.srv.failCommit = "unavailable"; await e.as.flush(); }
      else if (op.k === "ack") { e.srv.ackLost = true; await e.as.flush(); }
      else if (op.k === "offline") e.as.disconnect();
      else if (op.k === "online") e.as.connect(adapterFor(e.srv, "A", e.guard));
      else await e.as.flush();
      await settle();
    }
    // 마지막에 정상 연결로 모두 보낸다.
    e.srv.failCommit = null; e.srv.ackLost = false;
    e.as.connect(adapterFor(e.srv, "A", e.guard));
    await e.as.flush(); await settle();
    assert.equal(e.as.pendingCount(), 0, "서버 확인 뒤 대기 없음");
    const attemptPaths = [...e.srv.docs.keys()].filter((p) => p.includes("/attempts/"));
    assert.equal(attemptPaths.length, saved.size, "기록 식별자마다 서버 문서 하나");
    for (const [id, last] of saved) {
      const d = e.srv.docs.get("users/A/attempts/rec_" + id);
      same(d.record, last, "서버 기록 = 마지막으로 저장한 내용");
      const idx = indexAt(e, "A", "2026-12");
      assert.equal(idx.items["rec_" + id].rev, d.rev, "색인 항목의 판 = 기록 문서의 판");
      assert.equal(idx.items["rec_" + id].score, last.score);
      const row = rowAt(e, "A", { id });
      assert.equal(row.synced, true); assert.equal(row.rev, d.rev);
    }
    assert.equal(Object.keys((indexAt(e, "A", "2026-12") || { items: {} }).items).length, saved.size, "색인 항목도 기록마다 하나");
    assert.ok([...e.srv.docs.keys()].every((p) => p.startsWith("users/A/")), "다른 경로에 쓰지 않았다");
  });
});

// ───────────────────────── 저장 실패와 재시도 ─────────────────────────

test("기기 저장 실패: ok가 아니고(사유 안내), 서버·메모리·대기열 어디에도 기록이 생기지 않는다", async () => {
  const e = makeEnv();
  await e.login("A");
  e.store.failPut = true;
  const rec = mkRec();
  const res = await e.as.save(rec);
  assert.equal(res.ok, false); assert.equal(res.reason, "device_failed"); assert.match(res.message, /결과는 지우지 않았습니다/);
  assert.equal(e.as.has(rec.id), false); assert.equal(e.as.pendingCount(), 0);
  assert.equal(e.srv.txs, 0, "기기에 저장하지 못한 기록은 서버로 보내지 않는다");
  // 저장소를 읽지 못한 범위에서는 중복 확인을 할 수 없으므로 저장하지 않는다.
  const e2 = makeEnv();
  e2.store.failList = true;
  await e2.login("A");
  assert.equal((await e2.as.save(mkRec())).reason, "device_failed");
});

test("서버 실패: 기기에는 '미동기화'로 남고 상태가 실패로 보인다. 다시 연결·온라인 복귀 때 같은 문서로 한 번 쓰인다", async () => {
  const e = makeEnv();
  await e.login("A");
  e.srv.failCommit = "permission-denied";
  const rec = mkRec();
  assert.equal((await e.as.save(rec)).ok, true, "기기 저장은 성공");
  await settle();
  assert.equal(e.as.pendingCount(), 1);
  assert.equal(rowAt(e, "A", rec).synced, false, "서버 확인 전에는 기기 저장소에 미동기화로 남는다(새로고침 뒤에도)");
  assert.equal(e.as.statusOf(rec.id), "failed");
  assert.ok(e.events.some((x) => x.type === "cpla-attempt-status" && x.detail.state === "failed" && x.detail.error === "permission-denied"));
  assert.equal(docAt(e, "A", rec), undefined);
  // 새로고침: 같은 계정으로 다시 열면 기기 저장소에서 대기 중인 기록을 읽어 다시 보낸다.
  e.srv.failCommit = null;
  await e.login("A");
  assert.equal(e.as.pendingCount(), 0);
  assert.equal(docAt(e, "A", rec).rev, 1);
  assert.equal(e.as.statusOf(rec.id), "synced");
  assert.equal(e.srv.commits, 1);
});

test("응답 유실(서버엔 반영, 기기는 실패로 앎): 다시 보내도 같은 문서를 같은 판으로 덮을 뿐 기록·색인 항목이 늘지 않는다", async () => {
  const e = makeEnv();
  await e.login("A");
  e.srv.ackLost = true;
  const rec = mkRec();
  await e.as.save(rec); await settle();
  assert.equal(e.as.pendingCount(), 1, "확인을 못 받았으니 대기열에 남는다");
  assert.equal(docAt(e, "A", rec).rev, 1);
  e.srv.ackLost = false;
  await e.as.flush(); await settle();
  assert.equal(e.as.pendingCount(), 0);
  assert.equal([...e.srv.docs.keys()].filter((p) => p.includes("/attempts/")).length, 1);
  assert.equal(Object.keys(indexAt(e, "A", "2026-12").items).length, 1);
});

/** 같은 계정의 두 기기(저장소는 따로, 서버는 하나). */
function twoDevices() {
  const X = makeEnv();
  const Y = makeEnv();
  Y.srv = X.srv; // 같은 서버
  const login = (dev) => async (uid, opts) => {
    dev.guard.uid = uid; dev.guard.live = true;
    dev.as.open(uid);
    if (!(opts && opts.offline)) dev.as.connect(adapterFor(X.srv, uid, dev.guard));
    await dev.as.ready(); await settle();
  };
  X.login = login(X); Y.login = login(Y);
  return { X, Y, srv: X.srv };
}

test("동시 수정 충돌: 두 기기가 같은 기록을 같은 판 번호로 다르게 고치면, 늦게 보낸 쪽은 덮지도 버리지도 않고 충돌로 보존한다", async () => {
  const { X, Y, srv } = twoDevices();
  await X.login("A");
  const rec = mkRec({ score: 10 });
  await X.as.save(rec); await settle(); // 서버 rev 1
  await Y.login("A");
  await Y.as.fetchFull(rec.id); // Y도 rev 1 사본을 가진다
  assert.equal(Y.as.entries().length, 1);
  // Y는 오프라인에서 재채점(rev 2, 바탕 rev 1), X는 온라인에서 재채점해 먼저 올림(rev 2, 바탕 rev 1).
  Y.as.disconnect();
  const yRec = { ...clone(rec), score: 70, feedback: { m: "Y의 재채점" } };
  assert.equal((await Y.as.save(yRec)).ok, true);
  rec.score = 40; rec.feedback = { m: "X의 재채점" };
  await X.as.save(rec); await settle();
  assert.equal(docAt(X, "A", rec).rev, 2); assert.equal(docAt(X, "A", rec).record.score, 40);
  // Y가 온라인 복귀: 같은 rev 2지만 내용이 다르다 → 충돌.
  const txBefore = srv.txs;
  Y.as.connect(adapterFor(srv, "A", Y.guard)); await Y.as.flush(); await settle();
  assert.equal(docAt(X, "A", rec).record.score, 40, "서버의 X 결과를 덮지 않았다");
  const row = rowAt(Y, "A", rec);
  assert.equal(row.record.score, 70, "Y의 결과는 IndexedDB에 그대로 보존");
  assert.equal(row.record.feedback.m, "Y의 재채점");
  assert.equal(row.synced, false); assert.equal(row.conflict.serverRev, 2);
  assert.equal(Y.as.statusOf(rec.id), "conflict");
  assert.ok(Y.events.some((x) => x.type === "cpla-attempt-status" && x.detail.state === "conflict"));
  assert.equal(Y.as.pendingCount(), 1, "로그아웃 확인에서 미동기화로 센다");
  same(SPLIT.mergeHistory([], Y.as.entries(), Y.as.summaries()).map((h) => h.score), [70], "Y 화면에는 Y 결과가 보인다");
  // 무한 재시도 없음: 다시 보내기·온라인 복귀·새로고침에도 자동으로 보내지 않는다.
  const txAfter = srv.txs;
  assert.equal(txAfter, txBefore + 1);
  await Y.as.flush(); await settle();
  await Y.login("A");
  assert.equal(srv.txs, txAfter, "충돌 기록은 자동으로 다시 보내지 않는다");
  assert.equal(rowAt(Y, "A", rec).record.score, 70);
  assert.ok(Y.events.filter((x) => x.type === "cpla-attempt-status" && x.detail.state === "conflict").length >= 2, "다시 열 때도 충돌을 알린다");
  // 충돌 기록을 더 고쳐도 충돌 상태가 이어지고 서버를 덮지 않는다.
  await Y.as.save({ ...yRec, score: 71 }); await settle();
  assert.equal(srv.txs, txAfter); assert.equal(rowAt(Y, "A", rec).conflict.serverRev, 2); assert.equal(rowAt(Y, "A", rec).record.score, 71);
  assert.equal(docAt(X, "A", rec).record.score, 40);
});

test("동시 수정 충돌: 서버 판 번호가 더 커도(다른 기기가 여러 번 고침) 이 기기 결과를 버리지 않는다. 새 기록의 id가 겹쳐도 덮지 않는다", async () => {
  const e = makeEnv();
  await e.login("A", { offline: true });
  const rec = mkRec({ score: 10 });
  await e.as.save(rec); // rev 1, 새 기록(바탕 없음)
  rec.score = 20; await e.as.save(rec); // rev 2
  const other = SPLIT.planAttemptWrite({ uid: "A", record: { ...clone(rec), score: 99 }, rev: 3, savedAt: 5 });
  e.srv.docs.set(other.attemptPath, clone(other.attemptDoc));
  e.as.connect(adapterFor(e.srv, "A", e.guard)); await e.as.flush(); await settle();
  assert.equal(docAt(e, "A", rec).record.score, 99, "서버 문서를 덮지 않았다");
  assert.equal(rowAt(e, "A", rec).record.score, 20, "이 기기 결과를 서버 값으로 바꾸지 않았다");
  assert.equal(rowAt(e, "A", rec).rev, 2);
  assert.equal(e.as.statusOf(rec.id), "conflict");
  assert.equal((await e.as.fetchFull(rec.id)).score, 20, "상세를 열어도 이 기기 결과");
});

test("동시 수정 아님: 응답을 못 받은 판 위에 이 기기가 더 고쳐도 충돌로 보지 않는다(자기 판을 알아본다)", async () => {
  const e = makeEnv();
  await e.login("A");
  const rec = mkRec({ score: 1 });
  await e.as.save(rec); await settle(); // 서버 rev 1
  e.srv.ackLost = true;
  rec.score = 2; await e.as.save(rec); await settle(); // 서버에는 rev 2가 들어갔지만 응답을 못 받음
  e.srv.ackLost = false;
  e.as.disconnect();
  rec.score = 3; await e.as.save(rec); // rev 3, 바탕은 여전히 rev 1
  e.as.connect(adapterFor(e.srv, "A", e.guard)); await e.as.flush(); await settle();
  assert.equal(docAt(e, "A", rec).rev, 3); assert.equal(docAt(e, "A", rec).record.score, 3);
  assert.equal(e.as.statusOf(rec.id), "synced"); assert.equal(e.as.pendingCount(), 0);
});

test("읽을 수 없는 서버 문서는 덮지 않고 실패로 남긴다", async () => {
  const e = makeEnv();
  await e.login("A");
  // 읽을 수 없는 서버 문서는 덮지 않고 실패로 남긴다.
  const rec2 = mkRec();
  e.srv.docs.set("users/A/attempts/rec_" + rec2.id, { v: 9, junk: true });
  await e.as.save(rec2); await settle();
  same(docAt(e, "A", rec2), { v: 9, junk: true });
  assert.equal(e.as.statusOf(rec2.id), "failed");
  assert.equal(e.as.pendingCount(), 1);
});

test("올리는 사이 같은 기록이 다시 저장되면(새 판) 이전 판의 서버 확인이 새 판을 '동기화됨'으로 만들지 않는다", async () => {
  const e = makeEnv();
  await e.login("A");
  const rec = mkRec({ score: 1 });
  e.srv.beforeApply = async () => { rec.score = 2; await e.as.save(rec); }; // 첫 전송이 서버에 닿기 직전에 고침
  await e.as.save(rec);
  await settle(); await e.as.flush(); await settle();
  assert.equal(docAt(e, "A", rec).rev, 2, "새 판이 결국 올라간다");
  assert.equal(docAt(e, "A", rec).record.score, 2);
  assert.equal(e.as.pendingCount(), 0);
});

// ───────────────────────── 계정 분리 ─────────────────────────

test("계정 분리: 다른 계정으로 바꾸면 이전 계정 기록이 목록에 없고, 그 계정의 연결은 이전 계정 기록을 보내지 않는다", async () => {
  const e = makeEnv();
  await e.login("A", { offline: true });
  const recA = mkRec();
  await e.as.save(recA);
  assert.equal(e.as.pendingCount(), 1);
  await e.login("B");
  same(e.as.entries(), [], "B 화면에 A 기록이 없다");
  assert.equal(e.as.pendingCount(), 0);
  await e.as.flush(); await settle();
  assert.equal([...e.srv.docs.keys()].length, 0, "B의 연결로 A 기록을 보내지 않는다");
  assert.ok(rowAt(e, "A", recA), "A 기록은 A 저장소에 그대로");
  assert.equal(e.store.db("B").size, 0, "B 저장소로 옮기지 않는다");
  // 로그아웃(로컬 범위): 기록 저장소가 닫힌다.
  e.as.open(null);
  same(e.as.entries(), []); assert.equal(e.as.writeEnabled(), false);
  assert.equal((await e.as.save(mkRec())).reason, "no_account");
  // A로 다시 로그인하면 A 경로로만 올라간다.
  await e.login("A");
  assert.equal(docAt(e, "A", recA).rev, 1);
  assert.ok([...e.srv.docs.keys()].every((p) => p.startsWith("users/A/")));
});

test("계정 분리: 열린 범위와 다른 uid의 연결은 받지 않고, 연결은 자기 uid 밖의 경로를 쓰지 않는다", async () => {
  const e = makeEnv();
  await e.login("A");
  assert.equal(e.as.connect(adapterFor(e.srv, "B", { uid: "B", live: true })), false);
  const planA = SPLIT.planAttemptWrite({ uid: "A", record: mkRec(), rev: 1 });
  await assert.rejects(adapterFor(e.srv, "B", { uid: "B", live: true }).commit(planA), /path_mismatch/);
  assert.equal(e.srv.txs, 0);
  assert.equal(AS.firestoreAdapter({ uid: "a/b", isCurrent: () => true }).uid, null);
});

test("계정 전환 중 저장: 기기 쓰기가 끝나기 전에 계정이 바뀌어도 기록은 채점한 계정 저장소에만 생기고 새 계정 화면에 보이지 않는다", async () => {
  const e = makeEnv();
  await e.login("A");
  let release;
  e.store.holdPut = new Promise((r) => { release = r; });
  const rec = mkRec();
  const p = e.as.save(rec);
  await tick();
  e.guard.uid = "B"; e.as.open("B"); e.as.connect(adapterFor(e.srv, "B", e.guard));
  e.store.holdPut = null; release();
  const res = await p; await settle();
  assert.equal(res.ok, true, "A 저장소에는 저장됐다");
  assert.ok(rowAt(e, "A", rec)); assert.equal(e.store.db("B").size, 0);
  same(e.as.entries(), [], "B 목록에 없다");
  assert.equal(e.srv.txs, 0, "B 연결로 보내지 않았다");
  // 범위가 이미 바뀐 뒤 시작한 저장은 쓰지 않는다.
  const e2 = makeEnv();
  await e2.login("A");
  let rel2; e2.store.holdPut = null;
  const loading = new Promise((r) => { rel2 = r; });
  e2.store.list = async () => { await loading; return []; };
  e2.as.open("A");
  const p2 = e2.as.save(mkRec());
  e2.as.open("B");
  rel2();
  assert.equal((await p2).reason, "stale");
  assert.equal(e2.store.db("A").size + e2.store.db("B").size, 0);
});

test("계정 전환 중 전송: 응답이 오기 전에 계정이 바뀌면 A 저장소의 그 판만 '동기화됨'이 되고 B 화면·경로는 건드리지 않는다", async () => {
  const e = makeEnv();
  await e.login("A", { offline: true });
  const rec = mkRec();
  await e.as.save(rec);
  e.srv.beforeApply = async () => { e.guard.uid = "B"; e.as.open("B"); };
  e.as.connect(adapterFor(e.srv, "A", e.guard));
  await e.as.flush(); await settle();
  assert.equal(docAt(e, "A", rec).rev, 1);
  assert.equal(rowAt(e, "A", rec).synced, true, "서버가 확인한 A 기록은 A 저장소에서 동기화됨");
  same(e.as.entries(), []);
  assert.ok([...e.srv.docs.keys()].every((p) => p.startsWith("users/A/")));
});

// ───────────────────────── 쓰기·읽기 플래그 ─────────────────────────

test("플래그: QA만 쓰기·읽기를 켠다. 운영·미승인 환경은 꺼져 있고, 꺼져 있으면 보내지도 색인을 구독하지도 않는다", async () => {
  same(AS.flagsFor("qa"), { read: true, write: true });
  same(AS.flagsFor("prod"), { read: false, write: false });
  for (const env of [null, undefined, "", "dev", "__proto__", "constructor"]) same(AS.flagsFor(env), { read: false, write: false }, String(env));
  assert.ok(Object.isFrozen(AS.FLAGS) && Object.isFrozen(AS.FLAGS.qa) && Object.isFrozen(AS.FLAGS.prod));
  const e = makeEnv("prod");
  await e.login("A");
  assert.equal(e.as.writeEnabled(), false); assert.equal(e.as.readEnabled(), false);
  assert.equal(e.srv.listeners.length, 0, "운영에서는 새 경로를 읽지 않는다");
});

test("롤백: 쓰기를 꺼도 이미 이 기기에 있는 기록은 계속 보이고 지워지지 않는다. 미동기화 기록은 보내지 않고 남겨 둔다", async () => {
  const e = makeEnv("qa");
  await e.login("A", { offline: true });
  const rec = mkRec();
  await e.as.save(rec);
  e.env.name = "prod"; // 쓰기 플래그 끔
  await e.login("A");
  assert.equal(e.as.entries().length, 1, "이미 쓴 기록은 계속 읽힌다");
  assert.equal(e.as.pendingCount(), 1);
  assert.equal(e.srv.txs, 0, "쓰기가 꺼진 동안 보내지 않는다");
  assert.ok(rowAt(e, "A", rec));
});

// ───────────────────────── 읽기·캐시 ─────────────────────────

test("다른 기기 기록: 색인으로 목록을 보이고, 상세는 처음 열 때 한 번만 읽어 사본으로 둔다(판이 같으면 다시 읽지 않는다)", async () => {
  const e = makeEnv();
  const rec = mkRec({ question: "다른 기기 문제" });
  const plan = SPLIT.planAttemptWrite({ uid: "A", record: rec, rev: 1, savedAt: 1 });
  e.srv.docs.set(plan.attemptPath, clone(plan.attemptDoc));
  e.srv.docs.set(plan.indexPath, clone(plan.indexPatch));
  await e.login("A");
  const merged = SPLIT.mergeHistory([], e.as.entries(), e.as.summaries());
  same(merged.map((h) => [h.id, !!h.summaryOnly]), [[rec.id, true]]);
  const reads0 = e.srv.reads;
  const full = await e.as.fetchFull(rec.id);
  assert.equal(full.question, "다른 기기 문제");
  assert.equal(e.srv.reads, reads0 + 1, "문서 하나만 읽는다");
  await e.as.fetchFull(rec.id);
  assert.equal(e.srv.reads, reads0 + 1, "사본 판 = 색인 판이면 읽지 않는다");
  assert.equal(rowAt(e, "A", rec).synced, true);
  same(SPLIT.mergeHistory([], e.as.entries(), e.as.summaries()).map((h) => !!h.summaryOnly), [false]);
  // 이 기기에 미동기화 판이 있으면 서버 값으로 덮지 않는다.
  const e2 = makeEnv();
  await e2.login("A", { offline: true });
  const mine = mkRec({ score: 1 });
  await e2.as.save(mine);
  const newer = SPLIT.planAttemptWrite({ uid: "A", record: { ...clone(mine), score: 7 }, rev: 5 });
  e2.srv.docs.set(newer.attemptPath, clone(newer.attemptDoc)); e2.srv.docs.set(newer.indexPath, clone(newer.indexPatch));
  e2.srv.failCommit = "unavailable";
  e2.as.connect(adapterFor(e2.srv, "A", e2.guard)); await settle();
  assert.equal((await e2.as.fetchFull(mine.id)).score, 1);
});

test("용량: 문서가 안전 한도를 넘는 기록·색인이 가득 찬 달의 기록은 기기에는 저장하고 클라우드 저장만 멈추며 사유를 알린다(자르지 않음)", async () => {
  const e = makeEnv();
  await e.login("A");
  const big = mkRec({ fullAnswer: "가".repeat(310 * 1024) });
  const r1 = await e.as.save(big); await settle();
  assert.equal(r1.ok, true); assert.equal(r1.cloudBlocked, "too_large"); assert.match(r1.message, /이 기기에는 저장했고 내용은 자르지 않았습니다/);
  assert.equal(rowAt(e, "A", big).record.fullAnswer.length, 310 * 1024, "기기에는 원문 그대로");
  assert.equal(e.srv.txs, 0, "클라우드로 보내지 않는다");
  assert.equal(e.as.statusOf(big.id), "too_large");
  // 같은 달 색인에 이미 2,000건(다른 기기 포함)이 있으면 새 기록은 기기에만 둔다.
  const items = {};
  for (let i = 1; i <= 2000; i++) items["rec_" + i] = { id: i, attemptId: "rec_" + i, date: "2026-12-01", subject: "s", score: 1, rev: 1, kind: null, status: "done" };
  e.srv.docs.set("users/A/attemptIndex/2026-12", { v: 1, month: "2026-12", items });
  e.srv.notify(); await settle();
  const r2 = await e.as.save(mkRec()); await settle();
  assert.equal(r2.ok, true); assert.equal(r2.cloudBlocked, "index_full");
  assert.equal(e.srv.txs, 0);
  assert.equal(Object.keys(e.srv.docs.get("users/A/attemptIndex/2026-12").items).length, 2000, "기존 색인 항목을 지우지 않았다");
  assert.equal((await e.as.save(mkRec({ date: "2027-01-02" }))).cloudBlocked, null, "다른 달은 올라간다");
  await settle();
  assert.equal(e.srv.txs, 1);
  // 다시 연결·새로고침해도 용량 초과 기록은 자동으로 다시 보내지 않는다.
  await e.login("A");
  assert.equal(e.srv.txs, 1);
  assert.equal(e.as.pendingCount(), 2, "기기에만 있는 기록으로 센다");
});

test("용량(트랜잭션): 이 기기가 모르는 다른 기기 색인 항목까지 더한 최종 월 색인이 안전 한도를 넘으면 쓰지 않고, 기록은 기기에 남는다", async () => {
  const e = makeEnv();
  await e.login("A", { offline: true }); // 색인을 받지 못한 상태(이 기기는 다른 기기 항목을 모른다)
  const rec = mkRec();
  const r = await e.as.save(rec);
  assert.equal(r.ok, true); assert.equal(r.cloudBlocked, null);
  // 서버에는 다른 기기가 올린 큰 항목 1,000건(항목 수는 한도 안, 크기는 한도 밖)이 있다.
  const items = {};
  for (let i = 1; i <= 1000; i++) items["rec_" + i] = { id: i, attemptId: "rec_" + i, date: "2026-12-01", subject: "가".repeat(300), score: 1, rev: 1, kind: null, status: "done" };
  e.srv.docs.set("users/A/attemptIndex/2026-12", { v: 1, month: "2026-12", items });
  const before = JSON.stringify(e.srv.docs.get("users/A/attemptIndex/2026-12"));
  e.as.connect(adapterFor(e.srv, "A", e.guard)); await e.as.flush(); await settle();
  assert.equal(docAt(e, "A", rec), undefined, "기록 문서도 쓰지 않았다(반쪽 쓰기 없음)");
  assert.equal(JSON.stringify(e.srv.docs.get("users/A/attemptIndex/2026-12")), before, "기존 색인을 바꾸거나 자르지 않았다");
  assert.equal(rowAt(e, "A", rec).cloudBlocked, "index_full");
  assert.equal(rowAt(e, "A", rec).record.fullAnswer, rec.fullAnswer, "기기에는 기록이 그대로");
  assert.equal(e.as.statusOf(rec.id), "too_large");
  const tx = e.srv.txs;
  await e.as.flush(); await settle();
  assert.equal(e.srv.txs, tx, "다시 보내지 않는다");
});

test("기기 저장소 읽기: 형식이 틀린 줄은 목록에서 빼되 지우지 않는다", async () => {
  const e = makeEnv();
  e.store.db("A").set("attempt:rec_1", { materialId: "attempt:rec_1", v: 1, kind: "attempt", id: 1, attemptId: "rec_1", rev: 1, record: { id: 2 } });
  e.store.db("A").set("attempt:junk", { materialId: "attempt:junk", v: 1 });
  e.store.db("A").set("__exam_session__", { materialId: "__exam_session__", raw: "{}" });
  await e.login("A", { offline: true });
  same(e.as.entries(), []);
  assert.equal(e.store.db("A").size, 3, "아무것도 지우지 않았다");
});

test("로그아웃 확인용 미동기화 수: 기기에만 있는 기록 수를 센다", async () => {
  const e = makeEnv();
  await e.login("A", { offline: true });
  await e.as.save(mkRec()); await e.as.save(mkRec());
  assert.equal(e.as.pendingCount(), 2);
  e.as.connect(adapterFor(e.srv, "A", e.guard)); await e.as.flush(); await settle();
  assert.equal(e.as.pendingCount(), 0);
});

test("attempt-store.js는 기록을 지우는 경로가 없다(delete·remove·clear 호출 없음)", () => {
  const src = SRC("attempt-store.js").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(src, /\.delete\(|deleteDoc|deleteField|removeItem|clearSession|\.remove\(/);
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
function loadApp(names, scope) {
  const code = "let examSaveIndicator = null;\n" + names.map(extract).join("\n") + "\nreturn { " + names.join(", ") + ", indicator: () => examSaveIndicator };";
  return new Function(...Object.keys(scope), code)(...Object.values(scope));
}

test("app.js examHistory·exportDB: 새 구조 기록이 없으면 db 그대로 내보내고, 있으면 이 기기 사본까지 history에 넣으며 상세가 없는 기록 수를 알린다", async () => {
  const e = makeEnv();
  await e.login("A");
  const files = [], msgs = [];
  const legacy = [{ id: 1, subject: "기존" }];
  const db = { history: legacy, flashcards: [] };
  // LIBRARY: 2E 학습자료 저장소(이 테스트는 2D만 본다. 분리 자료가 없는 경우의 기존 동작 그대로)
  const scope = { ATTEMPTS: e.as, SPLIT, LIBRARY: null, db, downloadBackupFile: (data, prefix) => { files.push([clone(data), prefix]); return true; }, showMsg: (m) => msgs.push(m), setTimeout: (f) => f() };
  const app = loadApp(["examHistory", "exportDB"], scope);
  assert.equal(app.examHistory(), legacy, "새 구조 기록이 없으면 db.history 그대로");
  app.exportDB();
  same(files.pop(), [db, "nomusa_backup"]);
  const mine = mkRec();
  await e.as.save(mine);
  const other = SPLIT.planAttemptWrite({ uid: "A", record: mkRec(), rev: 1 });
  e.srv.docs.set(other.indexPath, { ...(e.srv.docs.get(other.indexPath) || { v: 1, month: other.month, items: {} }), items: { ...(e.srv.docs.get(other.indexPath) || { items: {} }).items, ...clone(other.indexPatch.items) } });
  e.srv.notify(); await settle();
  assert.equal(app.examHistory().length, 3);
  app.exportDB();
  const [file] = files.pop();
  same(file.history.map((h) => h.id), [1, mine.id], "기존 기록 + 이 기기 사본(상세가 있는 것만)");
  same(file.flashcards, []);
  assert.equal(db.history, legacy, "본문서 db.history는 바뀌지 않는다");
  const note = msgs.pop();
  assert.match(note, /부분 백업입니다\(2건\)/, "완전한 백업으로 오인하지 않게 범위를 알린다");
  assert.match(note, /기록 1건은 들어 있지 않습니다\(클라우드에 그대로 있습니다\)/);
  assert.match(note, /전체 백업은 아직 없습니다/);
  // 다른 기기 기록이 없어도(전부 이 기기에 있어도) 부분 백업이라고 알린다.
  e.srv.docs.delete(other.indexPath); e.srv.notify(); await settle();
  app.exportDB();
  assert.match(msgs.pop(), /부분 백업입니다/);
});

test("app.js 복구·초기화 확인창: 새 구조 기록이 있으면 그 기록은 바뀌거나 지워지지 않는다고 알린다(조용한 유실 방지)", () => {
  const a = APP.replace(/\/\*[\s\S]*?\*\//g, "");
  const imp = a.slice(a.indexOf("function doImportDB("), a.indexOf("function resetDB("));
  assert.ok(/ATTEMPTS && ATTEMPTS\.entries\(\)\.length \? `<br>새 저장 구조로 저장한 응시 기록 \$\{ATTEMPTS\.entries\(\)\.length\}건은 이 복구로 바뀌거나 지워지지 않습니다\.`/.test(imp));
  assert.doesNotMatch(imp, /ATTEMPTS\.(save|open|disconnect)/, "복구는 기록 저장소를 건드리지 않는다");
  const reset = a.slice(a.indexOf("function resetDB("), a.indexOf("function resetDB(") + 2000);
  assert.ok(reset.includes("건은 이 초기화로 지우지 않습니다(이 기기와 클라우드에 그대로 남습니다)"));
  assert.doesNotMatch(reset.slice(0, reset.indexOf("location.reload()")), /ATTEMPTS\.(save|open)|clearSession|listSessions/, "초기화는 기록 저장소를 지우지 않는다");
});

test("app.js 충돌·용량 안내: 기록마다 한 번 알리고, 다시 채점하거나 다시 보내지 않는다", () => {
  const a = APP.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const at = a.indexOf("const ATTEMPT_NOTICES");
  const block = a.slice(at, a.indexOf("window.addEventListener('cpla-attempt-status'", at) + 400);
  assert.ok(block.includes("attemptNoticeShown.has(d.state + ':' + d.id)"));
  for (const s of ["다른 기기에서도 수정되어 클라우드에 올리지 않았습니다", "이 기기의 결과는 지우지 않고 보존했습니다", "자동으로 덮어쓰거나 다시 채점하지 않습니다", "내용은 자르지 않았습니다"]) assert.ok(block.includes(s), s);
  assert.doesNotMatch(block, /gradeAnswerViaServer|ATTEMPTS\.(save|flush)/);
});

test("app.js withExamRecord: 요약만 있는 기록은 기록 문서를 읽은 뒤에만 열고, 그 사이 계정이 바뀌면 열지 않는다", async () => {
  const e = makeEnv();
  const rec = mkRec();
  const plan = SPLIT.planAttemptWrite({ uid: "A", record: rec, rev: 1 });
  e.srv.docs.set(plan.attemptPath, clone(plan.attemptDoc)); e.srv.docs.set(plan.indexPath, clone(plan.indexPatch));
  await e.login("A");
  const opened = [];
  const authGuard = { generation: 1 };
  const scope = { ATTEMPTS: e.as, SPLIT, db: { history: [] }, showMsg() {}, authGuard };
  const app = loadApp(["examHistory", "findExamRecord", "withExamRecord"], scope);
  assert.equal(app.findExamRecord(rec.id).summaryOnly, true);
  app.withExamRecord(rec.id, (r) => opened.push(r));
  assert.equal(opened.length, 0, "상세를 받기 전에는 열지 않는다");
  await settle();
  assert.equal(opened.length, 1); assert.equal(opened[0].question, "문제"); assert.equal(!!opened[0].summaryOnly, false);
  // 계정이 바뀌는 경우
  const e2 = makeEnv();
  e2.srv.docs.set(plan.attemptPath, clone(plan.attemptDoc)); e2.srv.docs.set(plan.indexPath, clone(plan.indexPatch));
  await e2.login("A");
  const g2 = { generation: 1 };
  const app2 = loadApp(["examHistory", "findExamRecord", "withExamRecord"], { ATTEMPTS: e2.as, SPLIT, db: { history: [] }, showMsg() {}, authGuard: g2 });
  const opened2 = [];
  app2.withExamRecord(rec.id, (r) => opened2.push(r));
  g2.generation = 2;
  await settle();
  assert.equal(opened2.length, 0);
});

test("app.js retryExamSaveSplit: 채점을 다시 부르지 않고, 기기 저장이 실패하면 보존 결과를 지우지 않으며, 성공한 뒤 다시 눌러도 기록은 하나다", async () => {
  const e = makeEnv();
  await e.login("A");
  const finished = [], msgs = [];
  const authGuard = { generation: 1 };
  const db = { history: [] };
  const scope = {
    ATTEMPTS: e.as, SPLIT, db, EXAM_SESSION: S, authGuard,
    examResaveCtx: () => ({ uid: "A", authChecked: true, sessionUid: "A", isFirstSyncDone: true, accountChanged: false }),
    finishExamResave: (r) => finished.push(r.id), showMsg: (m) => msgs.push(m), refreshExamPendingUi() {},
    window: { CPLACloudStatus: { state: "conflict" } },
    gradeAnswerViaServer: () => { throw new Error("채점을 부르면 안 된다"); },
  };
  const app = loadApp(["examHistory", "trackExamCloudStart", "retryExamSaveSplit"], scope);
  const rec = mkRec();
  e.store.failPut = true;
  await app.retryExamSaveSplit(rec);
  same(finished, [], "실패하면 정리하지 않는다");
  assert.match(msgs.pop(), /보존된 결과는 그대로/);
  assert.equal(app.indicator(), null);
  e.store.failPut = false;
  await app.retryExamSaveSplit(rec); await settle();
  same(finished, [rec.id]);
  same(app.indicator(), { recordId: rec.id, cloud: "pending", split: true }, "2D 기록은 본문서 충돌과 무관하게 '대기'에서 시작");
  await app.retryExamSaveSplit(rec); await settle();
  same(finished, [rec.id, rec.id], "이미 있으면(already_saved) 저장 없이 정리만");
  assert.equal(e.store.db("A").size, 1); assert.equal(rowAt(e, "A", rec).rev, 1, "두 번째 누름은 판을 올리지 않는다");
  assert.equal([...e.srv.docs.keys()].filter((p) => p.includes("/attempts/")).length, 1);
  // 다른 계정의 보존 결과는 저장하지 않는다.
  const blocked = loadApp(["examHistory", "trackExamCloudStart", "retryExamSaveSplit"], { ...scope, examResaveCtx: () => ({ uid: "A", authChecked: true, sessionUid: "B", isFirstSyncDone: true, accountChanged: false }) });
  const before = e.store.db("A").size;
  await blocked.retryExamSaveSplit(mkRec());
  assert.equal(e.store.db("A").size, before);
  assert.match(msgs.pop(), /다른 계정/);
});

test("연결부 고정(app.js): 제출 분기·범위 전환·화면 읽기가 2D 저장소를 거친다", () => {
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const a = strip(APP);
  const at = (s, from) => { const i = a.indexOf(s, from || 0); assert.ok(i >= 0, "app.js에 없음: " + s); return i; };
  // 범위 전환: 메모리 DB 교체 뒤, 화면 그리기 전에 기록 저장소를 새 범위로 연다.
  const scope = a.slice(at("function applyScope(uid)"), at("function switchAppScope("));
  assert.ok(scope.indexOf("db = loadScopeDb(scope)") < scope.indexOf("ATTEMPTS.open(uid)") && scope.indexOf("ATTEMPTS.open(uid)") < scope.indexOf("rerenderAppPage(true)"));
  // 제출: 2D 분기는 db.history에 넣지 않고, 기기 저장 결과를 기다린 뒤 계정 세대를 다시 확인한다. 실패하면 기존과 같은 보존 경로다.
  const submit = a.slice(at("async function performSubmitExam()"));
  const split = submit.slice(submit.indexOf("if (examRecordSplitOn())"), submit.indexOf("} else {", submit.indexOf("if (examRecordSplitOn())")));
  assert.ok(split.length > 0);
  assert.doesNotMatch(split, /db\.history/);
  assert.ok(split.indexOf("SPLIT.freeRecordId(record.id, examHistory())") < split.indexOf("await ATTEMPTS.save(record)"));
  assert.ok(split.indexOf("await ATTEMPTS.save(record)") < split.indexOf("submitGeneration !== authGuard.generation"));
  assert.ok(/if \(!saved\.ok\) \{ holdUnsaved\(saved\.message\); return; \}/.test(split));
  assert.ok(/db\.history\.push\(record\);[\s\S]{0,200}if \(!saveDB\(\)\) \{\s*db\.history\.pop\(\);\s*holdUnsaved\(\);/.test(submit), "기존 경로는 그대로");
  assert.ok(a.includes("await onSuccess(data);"), "저장이 끝날 때까지 제출 중 표시를 유지한다");
  // 재시도 분기
  const retry = a.slice(at("function retryExamSubmitSave()"), at("window.retryExamSubmitSave"));
  const iSplit = retry.indexOf("if (examRecordSplitOn()) { retryExamSaveSplit(record); return; }"), iLegacy = retry.indexOf("EXAM_SESSION.resavePending(");
  assert.ok(iSplit > 0 && iSplit < iLegacy, "보존 결과 확인 → 2D 분기 → 기존 다시 저장");
  // 화면 읽기는 합친 목록을 쓴다.
  for (const fn of ["renderHistoryTable", "drawDashboardCharts", "analyzeStudyHistory"]) {
    const body = a.slice(at("function " + fn + "("), at("function " + fn + "(") + 8000);
    assert.ok(body.slice(0, body.indexOf("\n    }\n") + 1 || undefined).includes("examHistory()"), fn);
  }
  assert.ok(/function viewHistory\(id\) \{ withExamRecord\(id,/.test(a));
  assert.ok(/if \(record\.summaryOnly\) \{ withExamRecord\(id, \(r\) => retryExam\(r\.id\)\); return; \}/.test(a));
  assert.ok(/if \(ATTEMPTS && ATTEMPTS\.has\(rec\.id\)\) \{[\s\S]{0,200}await ATTEMPTS\.save\(rec\)/.test(a), "재채점한 2D 기록은 판을 올려 저장");
  assert.ok(/if \(!examSaveIndicator \|\| examSaveIndicator\.split\) return;/.test(a), "2D 기록 표시는 본문서 상태 이벤트를 따르지 않는다");
  assert.ok(a.includes("window.addEventListener('cpla-attempt-status'"));
});

test("연결부 고정(firebase.js·index.html): 로그인 계정 uid와 세대 토큰으로만 연결하고, 계정 전환·로그아웃에서 끊고 미동기화 기록을 알린다", () => {
  const fb = SRC("firebase.js").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const start = fb.slice(fb.indexOf("const startSync = (user) =>"), fb.indexOf("onAuthStateChanged(auth"));
  assert.ok(/AS\.connect\(AS\.firestoreAdapter\(\{\s*uid: user\.uid, isCurrent: \(\) => cur\(token\),/.test(start));
  const reset = fb.slice(fb.indexOf("window.resetCloudSync = () =>"), fb.indexOf("const markConflict"));
  assert.ok(reset.includes("window.CPLAAttemptStore.disconnect()"));
  assert.ok(/syncConflict \|\| AG\.hasUnsynced\(\{ localHash, baseHash \}\) \|\| !!\(window\.CPLAAttemptStore && window\.CPLAAttemptStore\.pendingCount\(\) > 0\)/.test(fb));
  assert.equal((fb.match(/doc\(firestore, 'users', [^)]+\)/g) || []).length, 2, "본문서 경로는 그대로 두 곳");
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const pos = (s) => { const i = html.indexOf(s); assert.ok(i >= 0, s); return i; };
  // 2E에서 storage-split.js·app.js·firebase.js를 20261221a로 올렸다(학습자료 분리). 순서 조건은 그대로다.
  // 2E 보완에서 storage-split.js·app.js를 20261222a로, 2F-1에서 storage-split.js·attempt-store.js·app.js를 20261224a로 올렸다.
  // 2F-2(초기화 세대)에서 study-idb.js·attempt-store.js·app.js·firebase.js를 20261225a로 올렸다. 순서 조건은 그대로다.
  // 6단계(회차 응시와 기록 관리)에서 storage-split.js·app.js를 20261230a로 올렸다. 순서 조건은 그대로다.
  assert.ok(pos("js/study-core.js") < pos("js/storage-split.js?v=20261230a") && pos("js/storage-split.js") < pos("js/study-idb.js?v=20261225a"));
  // attempt-store는 account-guard의 stableStringify·fallbackHash를 쓰므로 그 뒤에 불러온다.
  // 5단계 QA 결함 수정(자료 선택 체크박스)에서 app.js를 20261229b로 올렸다. 순서 조건은 그대로다.
  // 7단계(UI/UX)에서 app.js를 20261231a로, 7단계 보완에서 20261231b로 올렸다. 순서 조건은 그대로다.
  assert.ok(pos("js/account-guard.js") < pos("js/attempt-store.js?v=20261225a") && pos("js/attempt-store.js") < pos("js/app.js?v=20261231d") && pos("js/app.js") < pos("js/firebase.js?v=20261225a"));
  assert.ok(!/attempt-store\.js\?v=20261220c|storage-split\.js\?v=20261222a/.test(html), "2E 캐시 버전이 남지 않음");
  assert.ok(!/storage-split\.js\?v=20261220b|app\.js\?v=20261220b|firebase\.js\?v=20261220a/.test(html), "2D 캐시 버전이 남지 않음");
  assert.ok(!/study-idb\.js\?v=20261215p2/.test(html), "study-idb.js 캐시 버전을 올렸다");
  assert.ok(SRC("study-idb.js").includes("listSessions: listSessions"));
});
