/**
 * Phase 2.1 2F-2 — 초기화(이 기기만·클라우드 포함)·초기화 세대·백업 준비 잠금·삭제 진행 상태·선택형 이전.
 *
 * 실제로 실행하는 것: js/data-reset.js의 순수 판단과 실행 흐름(create), firestoreAdapter(목록 순회·세대 올림 쓰기 모양),
 *   js/attempt-store.js·js/library-store.js의 세대 처리(보류·전송 차단·복구 재업로드 승인), Property 36·37.
 * 가짜인 것: Firestore 서버와 보안 규칙(아래 makeCloud가 2f2 규칙 초안의 판단만 흉내 낸다), IndexedDB(Map), 화면·확인창·파일 저장.
 * 실제 규칙 문법·평가 순서·request.time 비교·접근 호출 수는 여기서 검증하지 못한다(QA Playground·REST 검증 대상).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll as forAllRaw, int, pick } from "./helpers/prop.mjs";

function forAll(name, gen, prop, opts) {
  try { return forAllRaw(name, gen, prop, opts); } catch (e) {
    const input = JSON.stringify(e.input);
    throw new Error(e.message + (input && input.length < 3000 ? "\n  입력: " + input : ""), { cause: e });
  }
}
async function forAllAsync(name, gen, prop, runs) {
  const n = runs || Number(process.env.PROP_RUNS) || 60;
  const seed = Number(process.env.PROP_SEED) || 0x2f2;
  const { rng } = await import("./helpers/prop.mjs");
  for (let i = 0; i < n; i++) {
    const s = (seed + i) >>> 0;
    const input = gen(rng(s));
    try { await prop(input); } catch (e) { throw new Error("[" + name + "] 실패 seed=" + s + " (재현: PROP_SEED=" + s + " PROP_RUNS=1): " + e.message, { cause: e }); }
  }
}

const SRC = (f) => readFileSync(new URL("../js/" + f, import.meta.url), "utf8");
function load() {
  const sandbox = { window: {}, console, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["study-core.js", "storage-split.js", "account-guard.js", "attempt-store.js", "library-store.js", "data-reset.js"]) vm.runInContext(SRC(f), sandbox, { filename: f });
  return sandbox.window;
}
const W = load();
const SPLIT = W.CPLAStorageSplit, AG = W.CPLAAccountGuard, AS = W.CPLAAttemptStore, LS = W.CPLALibraryStore, DR = W.CPLADataReset;
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 12; i++) await tick(); };
const DEF = () => ({ history: [], questions: [], flashcards: [], outlines: [], lastStudyDate: null, streak: 0, maxStreak: 0, studyLog: {} });
const hashOf = (c) => AG.fallbackHash(AG.stableStringify(c));
const g = (v) => (v && v.gen > 0 ? v.gen : 0);

let nextId = 1767000000000;
const mkRec = (over) => ({ id: ++nextId, date: "2026-12-26", subject: "노동법", question: "문제", rubric: "기준", score: 50, feedback: { m: "x" }, fullAnswer: "답안", ...over });

// ───────────────────────── 가짜 서버(2f2 규칙 초안의 판단만 흉내) ─────────────────────────

function makeCloud(uid) {
  const S = { time: 1_800_000_000_000, main: { db: { ...DEF(), streak: 5 } }, colls: {}, oldRules: false, failDeleteAfter: null, batches: 0, live: true, onList: null, onFinalize: null };
  DR.COLLS.forEach((c) => { S.colls[c] = new Map(); });
  const lockOn = (m) => !!m.lock && S.time < m.lock.at.__ts + DR.LOCK_MS;
  const deny = (why) => { throw Object.assign(new Error("permission-denied:" + why), { code: "permission-denied" }); };
  const rules = {
    /** 하위 문서 쓰기(writeOk): 세대가 현재 세대와 같고 잠금·삭제 진행 중이 아니어야 한다. */
    write(coll, id, data) { if (lockOn(S.main) || S.main.purge || g(data) !== g(S.main)) deny("write"); S.colls[coll].set(id, clone(data)); },
    /** 구버전 탭의 본문 쓰기({ db } 병합. dbGen·dbAt을 쓰지 못한다) */
    oldMainWrite(db) { if (lockOn(S.main) || S.main.purge || g(S.main) > 0) deny("main"); S.main.db = clone(db); },
    /** 2F-2 앱의 본문 쓰기(dbGen = 기준 세대, dbAt = 서버 시각) */
    newMainWrite(db, dbGen) { if (lockOn(S.main) || S.main.purge || (g(S.main) > 0 && dbGen !== g(S.main))) deny("main"); S.main.db = clone(db); },
  };
  const adapter = {
    uid, isCurrent: () => S.live,
    hashDb: async (db) => hashOf(db == null ? null : db),
    probe: async () => { if (S.oldRules) deny("list"); },
    readMain: async () => clone(S.main),
    lock: async (id) => { if (S.main.purge) throw new Error("purge_active"); if (lockOn(S.main)) throw new Error("locked"); S.main.lock = { id, at: { __ts: S.time } }; },
    unlock: async (id) => { if (S.main.lock && S.main.lock.id === id) delete S.main.lock; },
    finalize: async (p) => {
      if (S.onFinalize) { const f = S.onFinalize; S.onFinalize = null; await f(); }
      const m = S.main;
      if (!m.lock || m.lock.id !== p.resetId || g(m) !== p.fromGen || m.purge) return { ok: false, reason: "changed" };
      if (!lockOn(m)) deny("finalize_expired"); // 규칙: 유효한 잠금 아래에서만 세대를 올린다
      if ((await adapter.hashDb(m.db || null)) !== p.mainHash) return { ok: false, reason: "changed" };
      const ng = p.fromGen + 1;
      S.main = { db: clone(p.defaultDb), gen: ng, dbGen: ng, dbAt: { __ts: S.time }, reset: { id: p.resetId, gen: ng, at: { __ts: S.time } }, purge: { id: p.resetId, gen: ng } };
      return { ok: true, gen: ng };
    },
    clearPurge: async (id) => { if (S.main.purge && S.main.purge.id === id) delete S.main.purge; },
    listAll: async (name) => {
      if (S.onList) await S.onList(name);
      return [...S.colls[name].entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, data]) => ({ id, data: clone(data) }));
    },
    deleteBatch: async (items) => {
      if (S.failDeleteAfter != null && S.batches >= S.failDeleteAfter) throw Object.assign(new Error("unavailable"), { code: "unavailable" });
      // 규칙 staleDoc: 요청 전에 삭제 진행 상태가 있고 그 세대가 현재 세대와 같으며, 잠금이 없고, 이전 세대 문서일 때만
      const purgeOk = !!S.main.purge && S.main.purge.gen === g(S.main);
      for (const x of items) { const cur = S.colls[x.coll].get(x.id); if (!purgeOk || lockOn(S.main) || (cur && g(cur) >= g(S.main))) deny("delete"); }
      for (const x of items) {
        if (x.coll !== "rounds" && x.coll !== "libraryIndex") continue;
        const other = x.coll === "rounds" ? "libraryIndex" : "rounds";
        if (S.colls[other].has(x.id) && !items.some((y) => y.coll === other && y.id === x.id)) deny("pair");
      }
      items.forEach((x) => S.colls[x.coll].delete(x.id));
      S.batches++;
    },
    readSplit: async (kind, id) => {
      const d = kind === "records" ? S.colls.attempts.get("rec_" + id) : S.colls.rounds.get(id);
      if (!d) return null;
      return kind === "records" ? SPLIT.readAttemptDoc(d) : SPLIT.readRoundDoc(d);
    },
  };
  return { S, adapter, rules, lockOn };
}

function seedAttempt(cloud, uid, gen, rec) {
  const r = rec || mkRec();
  const plan = SPLIT.planAttemptWrite({ uid, record: r, rev: 1, savedAt: 1, monthItemCount: 0 });
  const doc = gen ? { ...plan.attemptDoc, gen } : plan.attemptDoc;
  cloud.S.colls.attempts.set(plan.attemptId, clone(doc));
  const idx = cloud.S.colls.attemptIndex.get(plan.month) || (gen ? { v: 1, month: plan.month, items: {}, gen } : { v: 1, month: plan.month, items: {} });
  idx.items[plan.attemptId] = plan.summary;
  cloud.S.colls.attemptIndex.set(plan.month, clone(idx));
  return { rec: r, plan };
}
function roundContent(mid, rid, extra) {
  return { status: "active", round: { roundId: rid, materialId: mid, roundNo: 1, title: "1회", status: "approved", ...(extra || {}) }, questions: [{ id: "q_" + mid + "_" + rid, sourceMaterialId: mid, sourceRoundId: rid, question: "문제" }], material: null };
}
function seedRound(cloud, uid, gen, mid, rid) {
  const content = roundContent(mid, rid);
  const plan = SPLIT.planRoundWrite({ uid, key: mid + "~" + rid, materialId: mid, roundId: rid, rev: 1, hash: hashOf(content), savedAt: 1, content });
  cloud.S.colls.rounds.set(plan.key, clone(gen ? { ...plan.roundDoc, gen } : plan.roundDoc));
  cloud.S.colls.libraryIndex.set(plan.key, clone(gen ? { ...plan.indexDoc, gen } : plan.indexDoc));
  return plan;
}
function seed(cloud, uid, o) {
  const x = { attempts: 3, rounds: 2, gen: 0, ...(o || {}) };
  for (let i = 0; i < x.attempts; i++) seedAttempt(cloud, uid, x.gen);
  for (let i = 0; i < x.rounds; i++) seedRound(cloud, uid, x.gen, "mat_s" + i, "r1");
}
const serverCount = (cloud) => DR.COLLS.reduce((n, c) => n + cloud.S.colls[c].size, 0);

let rid = 0;
function makeRunner(cloud, o) {
  const E = {
    uid: "A", gen: 1, answers: [], saveOk: true, saved: [], asked: [], reloads: 0, lsCleared: 0, cleared: [], idb: new Map([["A", new Map()], [null, new Map()]]),
    main: { ...DEF(), streak: 5 }, state: { scope: "account", online: true }, fullBackup: { complete: true }, stamp: "s0", onSave: null, frozen: [], cleanup: [],
    ...(o || {}),
  };
  const R = DR.create({
    uid: () => E.uid, token: () => ({ g: E.gen }), isCurrent: (t) => !!t && t.g === E.gen, env: () => "qa", now: () => cloud.S.time,
    newId: () => "r" + ++rid, serverMain: () => clone(cloud.S.main), stores: [{ setFrozen: (on) => E.frozen.push(on) }],
    idb: {
      list: async (u) => [...(E.idb.get(u) || new Map()).values()].map(clone),
      remove: async (u, keys) => { const m = E.idb.get(u); keys.forEach((k) => m.delete(k)); },
      clearStores: async (_u, names) => { E.cleared.push(...names); },
      put: async (u, row) => { if (E.failPut) throw new Error("quota"); E.idb.get(u).set(row.materialId, clone(row)); },
    },
    app: {
      freeze: () => {}, localState: async () => clone(E.state), stamp: () => E.stamp, buildFullBackup: async () => clone(E.fullBackup),
      saveFile: async (file, prefix) => { E.saved.push({ file: clone(file), prefix }); if (E.onSave) { const f = E.onSave; E.onSave = null; await f(file, prefix); } return E.saveOk; },
      ask: async (msg) => { E.asked.push(msg); return E.answers.length ? E.answers.shift() : true; },
      getMain: () => clone(E.main), defaultDb: () => DEF(), clearLocalKeys: () => { E.lsCleared++; }, reload: () => { E.reloads++; },
      localResetSummary: () => "L", cloudResetSummary: () => "C", migrateCleanupSummary: () => "M",
    },
    migrate: {
      knownIds: () => E.knownIds || [], knownKeys: () => E.knownKeys || [],
      copy: async (kind, items) => {
        for (const x of items) {
          if (kind === "records") cloud.S.colls.attempts.set(x.attemptId, { v: 1, id: x.id, attemptId: x.attemptId, rev: x.rev, savedAt: 1, record: clone(x.record) });
          else {
            const content = { status: x.status, round: x.round, questions: x.questions, material: null };
            const plan = SPLIT.planRoundWrite({ uid: "A", key: x.roundKey, materialId: x.materialId, roundId: x.roundId, rev: x.rev, hash: hashOf(content), savedAt: 1, content });
            cloud.S.colls.rounds.set(x.roundKey, plan.roundDoc); cloud.S.colls.libraryIndex.set(x.roundKey, plan.indexDoc);
          }
        }
      },
      settle: async () => {},
      applyCleanup: (kind, ids) => { E.cleanup.push({ kind, ids: clone(ids) }); E.main = DR.cleanupMigrated(kind, E.main, ids); },
    },
  });
  R.connect(cloud.adapter);
  return { R, E };
}
const row = (E, uid, r) => E.idb.get(uid).set(r.materialId, clone(r));
const localAttemptRow = (rec, over) => ({ materialId: "attempt:rec_" + rec.id, v: 1, kind: "attempt", id: rec.id, attemptId: "rec_" + rec.id, rev: 1, record: rec, synced: false, savedAt: 1, baseRev: null, own: [], conflict: null, cloudBlocked: null, ...(over || {}) });

// ───────────────────────── 순수 판단 ─────────────────────────

test("planLocalReset: 분리 사본·임시 답안·이전 작업 행만 지우고 PDF 원본·추출 캐시·검토 초안·초기화 작업 행은 기본 보존한다", () => {
  const rows = ["attempt:rec_1", "libround:m~r1", "libmat:m", "bkcopy:attempt:1:h", "migrate:records", "__exam_session__", "review:m~r1", "mat_abc", "purge:r9"].map((k) => ({ materialId: k }));
  const p = DR.planLocalReset({ rows });
  same(p.removeKeys, ["__exam_session__", "attempt:rec_1", "bkcopy:attempt:1:h", "libmat:m", "libround:m~r1", "migrate:records"]);
  same(p.keptKeys, ["mat_abc", "review:m~r1"]);
  same(p.clearStores, [], "기본은 PDF 저장소를 비우지 않는다");
  const all = DR.planLocalReset({ rows, keepPdf: false });
  assert.ok(all.removeKeys.includes("review:m~r1") && all.removeKeys.includes("mat_abc"));
  assert.ok(!all.removeKeys.includes("purge:r9"), "초기화 작업 행은 어떤 경우에도 여기서 지우지 않는다");
  same(all.clearStores, ["materials", "pages", "pdfs", "images"]);
  assert.ok(!all.clearStores.includes("sessions"));
});

test("precheck: 진행 중 시험·보존 결과·진행 중 초기화는 막고, 이 기기에만 있는 데이터가 있으면 완전한 백업을 요구하며 오프라인이면 막는다", () => {
  const P = DR.precheck;
  assert.equal(P({ scope: "account", examActive: true }).reason, "exam_active");
  assert.equal(P({ scope: "account", pendingResult: true }).reason, "pending_result");
  assert.equal(P({ scope: "account", jobs: true }).reason, "job_active");
  same(P({ scope: "account", online: true }), { ok: true, backupRequired: false });
  assert.equal(P({ scope: "local" }).backupRequired, true, "로그아웃 범위는 모든 데이터가 이 기기에만 있다");
  for (const k of ["unsyncedMain", "conflictMain", "attemptsPending", "libraryPending", "copies", "held"]) {
    const r = P({ scope: "account", online: true, [k]: k.endsWith("Main") ? true : 1 });
    assert.equal(r.ok, true); assert.equal(r.backupRequired, true, k);
    assert.equal(P({ scope: "account", online: false, [k]: k.endsWith("Main") ? true : 1 }).reason, "offline_backup", k);
  }
});

test("crossCheck(Q4): 색인만 있고 상세 없음·짝 불일치·읽을 수 없는 문서는 이상이고, 색인 없는 상세 문서(고아)는 백업되므로 이상이 아니다", () => {
  const c = makeCloud("A");
  seed(c, "A", { attempts: 2, rounds: 2 });
  const snap = () => Object.fromEntries(DR.COLLS.map((k) => [k, [...c.S.colls[k].entries()].map(([id, data]) => ({ id, data: clone(data) }))]));
  same(DR.crossCheck(snap()), []);
  const aid = [...c.S.colls.attempts.keys()][0];
  c.S.colls.attempts.delete(aid);
  assert.ok(DR.crossCheck(snap()).some((x) => x.type === "index_without_detail" && x.coll === "attemptIndex"));
  seedAttempt(c, "A", 0); c.S.colls.attempts.set(aid, { v: 1, id: 1, attemptId: aid, rev: 1, savedAt: 1, record: mkRec() }); // 다시 넣되 id가 맞지 않음
  assert.ok(DR.crossCheck(snap()).some((x) => x.type === "unreadable"));
  const c2 = makeCloud("A"); seed(c2, "A", { attempts: 0, rounds: 2 });
  const k = [...c2.S.colls.libraryIndex.keys()][0];
  const s2 = () => Object.fromEntries(DR.COLLS.map((kk) => [kk, [...c2.S.colls[kk].entries()].map(([id, data]) => ({ id, data: clone(data) }))]));
  c2.S.colls.libraryIndex.delete(k);
  same(DR.crossCheck(s2()), [], "고아 상세 문서는 그대로 백업된다");
  seedRound(c2, "A", 0, "mat_x", "r1"); c2.S.colls.libraryIndex.get("mat_x~r1").rev = 2;
  assert.ok(DR.crossCheck(s2()).some((x) => x.type === "pair_mismatch"));
});

test("Property 36: 삭제 계획에는 현재 세대 문서·백업 기준값에 없는 문서·세대나 내용 해시가 바뀐 문서가 없고, 짝은 함께이며, 다시 실행해도 결과가 같다", () => {
  forAll("P36", (r) => {
    const newGen = int(r, 1, 3);
    const listed = {}, baseline = {};
    DR.COLLS.forEach((c) => { listed[c] = []; });
    const n = int(r, 0, 40);
    for (let i = 0; i < n; i++) {
      const c = pick(r, DR.COLLS);
      const id = (c === "rounds" || c === "libraryIndex") ? "m" + int(r, 0, 8) + "~r1" : c + "_" + i;
      if (listed[c].some((x) => x.id === id)) continue;
      const data = { v: 1, n: int(r, 0, 3) };
      const gen = int(r, 0, newGen);
      if (gen) data.gen = gen;
      listed[c].push({ id, data });
      const roll = r();
      if (roll < 0.6) baseline[c + "/" + id] = { gen: g(data), hash: DR.docHash(data) };
      else if (roll < 0.75) baseline[c + "/" + id] = { gen: g(data), hash: "other" };
      else if (roll < 0.85) baseline[c + "/" + id] = { gen: g(data) + 1, hash: DR.docHash(data) };
    }
    return { newGen, listed, baseline };
  }, ({ newGen, listed, baseline }) => {
    const p = DR.planPurge({ listed, baseline, newGen });
    const seen = new Set();
    const at = (c, id) => listed[c].find((x) => x.id === id);
    for (const b of p.batches) {
      const pairs = new Set(b.filter((x) => x.coll === "rounds" || x.coll === "libraryIndex").map((x) => x.id));
      if (pairs.size) assert.ok(pairs.size <= DR.BATCH_PAIRS && b.every((x) => x.coll === "rounds" || x.coll === "libraryIndex"), "짝 일괄 쓰기 크기");
      else assert.ok(b.length <= DR.BATCH_DOCS && new Set(b.map((x) => x.coll)).size === 1, "기록·월 색인 일괄 쓰기 크기");
      for (const x of b) {
        const k = x.coll + "/" + x.id;
        assert.ok(!seen.has(k), "중복 없음"); seen.add(k);
        const d = at(x.coll, x.id);
        assert.ok(d && g(d.data) < newGen, "이전 세대만");
        assert.ok(baseline[k] && baseline[k].gen === g(d.data) && baseline[k].hash === DR.docHash(d.data), "백업 기준값과 세대·내용이 같은 문서만");
        if (x.coll === "rounds" || x.coll === "libraryIndex") {
          const other = x.coll === "rounds" ? "libraryIndex" : "rounds";
          if (at(other, x.id)) assert.ok(b.some((y) => y.coll === other && y.id === x.id), "짝이 있으면 같은 일괄 쓰기에서 함께");
        }
      }
    }
    // 다시 실행(멱등): 계획을 적용한 뒤 다시 계획하면 지울 것이 없고, 남긴 문서는 그대로다.
    const after = {};
    DR.COLLS.forEach((c) => { after[c] = listed[c].filter((x) => !seen.has(c + "/" + x.id)); });
    assert.equal(DR.planPurge({ listed: after, baseline, newGen }).targets, 0);
    const keptBefore = p.keep.map((k) => k.coll + "/" + k.id).sort();
    same(DR.planPurge({ listed: after, baseline, newGen }).keep.map((k) => k.coll + "/" + k.id).sort(), keptBefore);
  }, { runs: 300 });
  // PDF 원본은 이 기기 계획에서 기본으로 빠진다(Property 36의 마지막 문장).
  same(DR.planLocalReset({ rows: [{ materialId: "mat_x" }] }).clearStores, []);
});

test("decidePurgeResume: 세대 올림 전은 취소 가능 상태, 뒤는 이어서 삭제만, 완료 뒤는 이 기기 정리(자동 재개 없음)", () => {
  const D = DR.decidePurgeResume;
  const job = (phase) => ({ resetId: "r1", phase });
  assert.equal(D(job("locked"), { lockId: "r1", lockActive: true }), "prep_locked");
  assert.equal(D(job("backed_up"), { lockId: "r1", lockActive: false }), "prep_dead");
  assert.equal(D(job("locking"), { lockId: "x", lockActive: true }), "prep_dead");
  assert.equal(D(job("backed_up"), { resetId: "r1" }), "deleting", "세대 올림은 됐는데 작업 행 갱신 전 종료");
  assert.equal(D(job("backed_up"), { purgeId: "r1" }), "deleting");
  assert.equal(D(job("finalized"), {}), "deleting");
  assert.equal(D(job("cloud_done"), {}), "local_cleanup");
});

test("buildLockedBackup: 서버 전체 + 이 기기에만 있는 행을 담은 완전한 백업이고, 다시 읽은 파일이 서버 목록과 같으며 기준값은 모든 문서다", () => {
  const c = makeCloud("A");
  seed(c, "A", { attempts: 3, rounds: 2 });
  const snap = Object.fromEntries(DR.COLLS.map((k) => [k, [...c.S.colls[k].entries()].map(([id, data]) => ({ id, data: clone(data) }))]));
  const sv = snap.attempts[0].data;
  const rows = [
    { ...localAttemptRow(mkRec()) }, // 이 기기에만 있는 기록
    { ...localAttemptRow(sv.record, { attemptId: sv.attemptId, id: sv.id, materialId: "attempt:" + sv.attemptId, synced: true, rev: 1 }) }, // 서버 사본
    { ...localAttemptRow({ ...sv.record, score: 99 }, { attemptId: sv.attemptId, id: sv.id, materialId: "attempt:" + sv.attemptId, rev: 2 }) },
  ];
  rows[1].materialId = "attempt:" + sv.attemptId + "_copy"; // 같은 저장소에 두 줄이 있을 수는 없지만 분류만 본다
  const b = DR.buildLockedBackup({ exportedAt: "t", uid: "A", mainLocal: c.S.main.db, mainServer: c.S.main, snap, rows });
  assert.ok(b.ok, b.reason);
  assert.equal(b.file.complete, true);
  assert.equal(b.file.attempts.length, 4, "서버 3 + 이 기기에만 있는 1");
  assert.equal(b.file.conflicts.attempts.length, 1, "서버와 내용이 다른 이 기기 판은 충돌 판으로");
  assert.equal(b.file.rounds.length, 2);
  assert.equal(Object.keys(b.baseline).length, serverCount(c));
  assert.ok(SPLIT.parseBackup(JSON.stringify(b.file)).ok);
});

// ───────────────────────── 실행 흐름(가짜 서버) ─────────────────────────

test("클라우드 전체 초기화: 잠금 → 전체 조회 → 완전한 백업 저장 확인 → 최종 확인 → 세대 올림 → 백업에 든 문서만 삭제 → 검증 → 상태 해제 → 이 기기 정리(PDF 보존)", async () => {
  const c = makeCloud("A");
  seed(c, "A", { attempts: 20, rounds: 6 });
  const { R, E } = makeRunner(c);
  const local = mkRec();
  row(E, "A", localAttemptRow(local));
  row(E, "A", { materialId: "review:mat_s0~r1", v: 1 });
  row(E, "A", { materialId: "mat_pdfsession", v: 1 });
  let lockedSeen = false;
  E.onSave = async () => { lockedSeen = c.lockOn(c.S.main); };
  const r = await R.cloudReset({});
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.state, "done");
  assert.ok(lockedSeen, "백업은 잠금 아래에서 만든다");
  assert.equal(serverCount(c), 0, "하위 문서 0");
  assert.equal(c.S.main.gen, 1); assert.ok(!c.S.main.purge && !c.S.main.lock); same(c.S.main.db, DEF());
  const file = E.saved.find((s) => s.prefix === "cpla_backup_cloud_reset").file;
  assert.equal(file.complete, true);
  assert.equal(file.attempts.length, 21, "서버 20 + 이 기기에만 있던 1");
  assert.ok(file.attempts.some((a) => a.id === local.id));
  assert.equal(file.rounds.length, 6);
  assert.ok(!E.idb.get("A").has("attempt:rec_" + local.id), "이 기기 사본 삭제");
  assert.ok(E.idb.get("A").has("review:mat_s0~r1") && E.idb.get("A").has("mat_pdfsession"), "PDF 작업 행은 기본 보존");
  same(E.cleared, [], "PDF 저장소는 비우지 않는다");
  assert.ok(![...E.idb.get("A").keys()].some((k) => k.startsWith("purge:")), "작업 행은 마지막에 지운다");
  assert.equal(E.reloads, 1); assert.equal(E.lsCleared, 1);
  assert.ok(c.S.batches >= 3, "일괄 삭제는 한도 안으로 나눈다");
});

test("Q4: 자료 이상으로 완전한 백업을 확인할 수 없으면 전체 초기화를 중단하고(확인으로 우회 없음) 잠금을 풀며 아무것도 지우지 않는다", async () => {
  const c = makeCloud("A");
  seed(c, "A", { attempts: 2, rounds: 1 });
  c.S.colls.attempts.delete([...c.S.colls.attempts.keys()][0]); // 색인만 있고 상세 없음
  const before = serverCount(c);
  const { R, E } = makeRunner(c);
  const r = await R.cloudReset({});
  assert.equal(r.reason, "data_issue"); assert.ok(r.issues.length >= 1);
  assert.equal(E.saved.length, 0, "백업 파일도 만들지 않는다"); assert.equal(E.asked.length, 0, "확인창으로 우회하지 않는다");
  assert.equal(serverCount(c), before); assert.ok(!c.S.main.lock); assert.ok(!c.S.main.gen);
  assert.ok(![...E.idb.get("A").keys()].some((k) => k.startsWith("purge:")));
});

test("백업 저장 미확인·최종 확인 취소·규칙 미준비: 삭제 시작 전에는 잠금을 풀고 데이터는 그대로다", async () => {
  for (const scen of ["save", "confirm", "rules"]) {
    const c = makeCloud("A"); seed(c, "A");
    const before = JSON.stringify([...c.S.colls.attempts]);
    const { R, E } = makeRunner(c);
    if (scen === "save") E.saveOk = false;
    if (scen === "confirm") E.answers = [false];
    if (scen === "rules") c.S.oldRules = true;
    const r = await R.cloudReset({});
    assert.equal(r.ok, false, scen);
    assert.equal(r.reason, { save: "backup_not_saved", confirm: "cancelled", rules: "rules_not_ready" }[scen]);
    assert.equal(JSON.stringify([...c.S.colls.attempts]), before, scen);
    assert.ok(!c.S.main.lock && !c.S.main.gen && !c.S.main.purge, scen);
  }
});

test("잠금 만료: 30분이 지나면 세대 올림이 거부되어 아무것도 지우지 않는다(연장 없음, 처음부터 다시)", async () => {
  const c = makeCloud("A"); seed(c, "A");
  const before = serverCount(c);
  const { R, E } = makeRunner(c);
  E.onSave = async () => { c.S.time += DR.LOCK_MS + 60_000; };
  const r = await R.cloudReset({});
  assert.equal(r.reason, "finalize_failed");
  assert.equal(serverCount(c), before); assert.ok(!c.S.main.gen && !c.S.main.purge);
  assert.ok(![...E.idb.get("A").keys()].some((k) => k.startsWith("purge:")), "작업 기록 정리");
});

test("동시 저장·구버전 탭: 잠금 중·삭제 중·완료 뒤 모두 이전 세대 쓰기와 구버전 본문 쓰기가 거부되고, 새 세대를 아는 기기가 쓴 문서는 지워지지 않는다", async () => {
  const c = makeCloud("A"); seed(c, "A", { attempts: 4, rounds: 2 });
  const { R, E } = makeRunner(c);
  const tries = [];
  const attempt = (label, fn) => { try { fn(); tries.push(label + ":ok"); } catch (e) { tries.push(label + ":denied"); } };
  E.onSave = async () => {
    attempt("lock-sub", () => c.rules.write("attempts", "rec_9", { v: 1 }));
    attempt("lock-oldmain", () => c.rules.oldMainWrite({ ...DEF(), streak: 9 }));
    attempt("lock-newmain", () => c.rules.newMainWrite({ ...DEF(), streak: 9 }, 0));
  };
  let firstDeleteList = true;
  c.S.onList = async (name) => {
    if (!c.S.main.purge || name !== "attempts" || !firstDeleteList) return;
    firstDeleteList = false;
    attempt("purge-oldsub", () => c.rules.write("attempts", "rec_10", { v: 1 }));
    attempt("purge-newsub", () => c.rules.write("attempts", "rec_11", { v: 1, gen: 1 }));
    attempt("purge-oldmain", () => c.rules.oldMainWrite(DEF()));
  };
  const r = await R.cloudReset({});
  assert.ok(r.ok, JSON.stringify(r));
  same(tries, ["lock-sub:denied", "lock-oldmain:denied", "lock-newmain:denied", "purge-oldsub:denied", "purge-newsub:denied", "purge-oldmain:denied"]);
  // 완료 뒤: 구버전(세대 모름)은 계속 거부, 새 세대를 아는 기기만 쓴다.
  tries.length = 0;
  attempt("after-oldsub", () => c.rules.write("attempts", "rec_12", { v: 1 }));
  attempt("after-oldmain", () => c.rules.oldMainWrite(DEF()));
  attempt("after-stalemain", () => c.rules.newMainWrite(DEF(), 0));
  attempt("after-newsub", () => c.rules.write("attempts", "rec_13", { v: 1, gen: 1 }));
  same(tries, ["after-oldsub:denied", "after-oldmain:denied", "after-stalemain:denied", "after-newsub:ok"]);
});

test("새 세대 문서 보호: 세대 올림 뒤 다른 기기가 쓴 현재 세대 문서와 백업 기준값과 내용이 다른 문서는 지우지 않는다", async () => {
  const c = makeCloud("A"); seed(c, "A", { attempts: 3, rounds: 1 });
  const { R, E } = makeRunner(c);
  let once = true;
  c.S.onList = async (name) => {
    if (!c.S.main.purge || !once || name !== "attempts") return;
    once = false;
    c.S.colls.attempts.set("rec_7777", { v: 1, id: 7777, attemptId: "rec_7777", rev: 1, savedAt: 1, record: mkRec({ id: 7777 }), gen: 1 }); // 초기화 뒤 새 기록(규칙 통과)
  };
  const r = await R.cloudReset({});
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(c.S.colls.attempts.has("rec_7777"), "현재 세대 문서는 남는다");
  assert.equal(c.S.colls.attempts.size, 1);
  // 내용이 바뀐 이전 세대 문서(콘솔 수정 등): 보충 백업 저장 확인 없이는 지우지 않고, 완료로 표시하지 않는다.
  const c2 = makeCloud("A"); seed(c2, "A", { attempts: 2, rounds: 0 });
  const k2 = [...c2.S.colls.attempts.keys()][0];
  const { R: R2, E: E2 } = makeRunner(c2);
  let once2 = true;
  c2.S.onList = async (name) => {
    if (!c2.S.main.purge || !once2 || name !== "attempts") return;
    once2 = false;
    const d = c2.S.colls.attempts.get(k2); d.savedAt = 999; c2.S.colls.attempts.set(k2, d);
    E2.saveOk = false; // 보충 백업을 저장하지 않는다
  };
  const r2 = await R2.cloudReset({});
  assert.equal(r2.ok, false); assert.equal(r2.state, "deleting");
  assert.ok(c2.S.colls.attempts.has(k2), "내용이 바뀐 문서는 지우지 않는다");
  assert.ok(c2.S.main.purge, "불완전한 삭제는 완료가 아니다(삭제 진행 상태 유지)");
  assert.ok(E2.saved.some((s) => s.prefix === "cpla_backup_reset_extra"), "보충 백업을 먼저 요구한다");
});

test("삭제 중단·재개: 일괄 삭제가 끊기면 '진행 중'으로 남고 자동으로 이어서 하지 않으며, 같은 계정에서 [이어서 삭제]를 눌러야 끝난다", async () => {
  const c = makeCloud("A"); seed(c, "A", { attempts: 30, rounds: 5 });
  const { R, E } = makeRunner(c);
  c.S.failDeleteAfter = 1;
  const r = await R.cloudReset({});
  assert.equal(r.ok, false); assert.equal(r.state, "deleting");
  assert.ok(c.S.main.purge && c.S.main.gen === 1, "세대는 올랐고 삭제 진행 상태가 유지된다");
  const left = serverCount(c);
  assert.ok(left > 0);
  const s = await R.status();
  assert.equal(s.state, "deleting");
  await settle();
  assert.equal(serverCount(c), left, "상태 확인만으로는 삭제하지 않는다(자동 재개 없음)");
  assert.equal(E.reloads, 0);
  c.S.failDeleteAfter = null;
  const r2 = await R.resume();
  assert.ok(r2.ok, JSON.stringify(r2));
  assert.equal(serverCount(c), 0); assert.ok(!c.S.main.purge); assert.equal(E.reloads, 1);
  assert.equal(await R.status(), null);
});

test("세대 올림 전 중단: 준비 중 상태를 보이고 취소하면 잠금 해제·작업 기록 삭제, 데이터는 그대로다. 다른 기기는 두 번 확인 뒤 잠금 해제할 수 있다(Q3)", async () => {
  const c = makeCloud("A"); seed(c, "A");
  const before = serverCount(c);
  const { R, E } = makeRunner(c);
  E.onSave = async () => { E.gen++; }; // 저장 확인 사이 계정 세대가 바뀜(탭 종료·전환과 같이 흐름이 끊김)
  const r = await R.cloudReset({});
  assert.equal(r.reason, "stale");
  assert.ok(!c.S.main.lock, "흐름이 끊기면 잠금을 푼다");
  // 탭이 강제 종료된 경우: 작업 행과 잠금이 남는다.
  const { R: R2, E: E2 } = makeRunner(c);
  await c.adapter.lock("rDead");
  row(E2, "A", { materialId: "purge:rDead", v: 1, kind: "purge", uid: "A", resetId: "rDead", fromGen: 0, toGen: 1, phase: "backed_up", keepPdf: true });
  assert.equal((await R2.status()).state, "prep_locked");
  assert.ok((await R2.cancelPrep()).ok);
  assert.ok(!c.S.main.lock); assert.equal(await R2.status(), null); assert.equal(serverCount(c), before);
  // 다른 기기(작업 행 없음): 잠금이 보이면 other_locked, 해제 가능. 삭제 시작 뒤에는 해제할 잠금이 없다.
  await c.adapter.lock("rOther");
  const { R: R3 } = makeRunner(c);
  assert.equal((await R3.status()).state, "other_locked");
  assert.ok((await R3.unlockOther()).ok);
  assert.ok(!c.S.main.lock);
  c.S.main.purge = { id: "rP", gen: 1 }; c.S.main.gen = 1;
  assert.equal((await R3.status()).state, "other_purging");
  assert.equal((await R3.unlockOther()).ok, true, "잠금이 없으면 할 일이 없다");
});

test("다른 기기에서 시작한 삭제 이어서 끝내기: 남은 이전 세대 문서의 완전한 백업을 저장 확인한 뒤 그 문서만 지운다", async () => {
  const c = makeCloud("A"); seed(c, "A", { attempts: 3, rounds: 1 });
  c.S.main = { db: DEF(), gen: 1, reset: { id: "rX", gen: 1, at: { __ts: c.S.time } }, purge: { id: "rX", gen: 1 } };
  c.S.colls.attempts.set("rec_5555", { v: 1, id: 5555, attemptId: "rec_5555", rev: 1, savedAt: 1, record: mkRec({ id: 5555 }), gen: 1 });
  const { R, E } = makeRunner(c);
  const r = await R.adoptPurge({});
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(E.saved.some((s) => s.prefix === "cpla_backup_reset_rest" && s.file.complete));
  assert.equal(c.S.colls.attempts.size, 1); assert.ok(c.S.colls.attempts.has("rec_5555"));
  assert.ok(!c.S.main.purge);
});

test("삭제 권한(PO 검토 1·4): 삭제 도중 삭제 진행 상태가 앱 밖에서 풀리면 삭제가 거부되고, 앱은 완료로 표시하지 않으며 아무것도 지우지 않는다", async () => {
  const c = makeCloud("A"); seed(c, "A", { attempts: 4, rounds: 2 });
  const before = serverCount(c);
  const { R, E } = makeRunner(c);
  let once = true;
  c.S.onList = async (name) => {
    if (!once || !c.S.main.purge || name !== "attempts") return;
    once = false;
    delete c.S.main.purge; // purge만 지우는 쓰기는 소유자에게 언제나 허용된다(규칙 한계 L8)
  };
  const r = await R.cloudReset({});
  assert.equal(r.ok, false); assert.equal(r.state, "deleting");
  assert.equal(serverCount(c), before, "삭제 진행 상태 없이는 이전 세대 문서도 지우지 않는다");
  assert.equal(c.S.main.gen, 1);
  assert.equal(E.reloads, 0, "이 기기 정리로 넘어가지 않는다");
  assert.equal((await R.status()).state, "deleting", "완료로 표시하지 않는다");
  const r2 = await R.resume();
  assert.equal(r2.ok, false); assert.equal(serverCount(c), before); assert.equal(E.reloads, 0);
});

test("삭제 권한(가짜 서버 = 규칙 초안 staleDoc): 삭제 진행 상태가 없거나 그 세대가 다르면 이전 세대 문서도 거부하고, 같아도 현재 세대 문서와 짝 없는 회차 삭제는 거부한다", async () => {
  const c = makeCloud("A"); seed(c, "A", { attempts: 1, rounds: 1 });
  const aid = [...c.S.colls.attempts.keys()][0];
  const del = (coll, id) => c.adapter.deleteBatch([{ coll, id }]);
  c.S.main = { db: DEF(), gen: 1 };
  await assert.rejects(del("attempts", aid), /permission-denied/, "삭제 진행 상태 없음");
  c.S.main.purge = { id: "p", gen: 2 };
  await assert.rejects(del("attempts", aid), /permission-denied/, "삭제 진행 상태의 세대 불일치");
  c.S.main.purge = { id: "p", gen: 1 };
  c.S.colls.attempts.set("rec_1", { v: 1, gen: 1 });
  await assert.rejects(del("attempts", "rec_1"), /permission-denied/, "현재 세대 문서");
  await assert.rejects(del("rounds", "mat_s0~r1"), /permission-denied/, "짝 없이 상세만");
  await del("attempts", aid);
  assert.ok(!c.S.colls.attempts.has(aid) && c.S.colls.attempts.has("rec_1"));
});

test("삭제 진행 상태 해제(PO 검토 4): 마지막 서버 목록 검증 중 계정이 바뀌면 해제하지 않고, 같은 계정에서 [이어서 삭제]를 눌러야 다시 검증한 뒤 해제한다", async () => {
  const c = makeCloud("A"); seed(c, "A", { attempts: 3, rounds: 1 });
  const { R, E } = makeRunner(c);
  let empties = 0;
  // 삭제 뒤 첫 빈 목록은 반복문 안의 확인, 두 번째가 해제 직전의 완료 검증이다. 그 조회 도중 계정 세대를 바꾼다.
  c.S.onList = async (name) => { if (c.S.main.purge && name === "libraryIndex" && serverCount(c) === 0 && ++empties === 2) E.gen++; };
  const r = await R.cloudReset({});
  assert.equal(r.ok, false); assert.equal(r.reason, "stale"); assert.equal(r.state, "deleting");
  assert.equal(serverCount(c), 0);
  assert.ok(c.S.main.purge, "검증과 다른 실행이면 삭제 진행 상태를 유지한다");
  assert.equal(E.reloads, 0);
  const r2 = await R.resume();
  assert.ok(r2.ok, JSON.stringify(r2));
  assert.ok(!c.S.main.purge); assert.equal(E.reloads, 1);
});

test("이 기기만 초기화: 완전한 백업이 필요하면 저장 확인 뒤에만 지우고, 불완전 백업·백업 뒤 변경·오프라인·진행 중 시험이면 지우지 않는다. 클라우드에는 쓰지 않는다", async () => {
  const c = makeCloud("A"); seed(c, "A");
  const snapshot = () => JSON.stringify([...c.S.colls.attempts]) + JSON.stringify(c.S.main);
  const before = snapshot();
  const mk = (over) => {
    const x = makeRunner(c, over);
    row(x.E, "A", localAttemptRow(mkRec())); row(x.E, "A", { materialId: "libround:m~r1", v: 1, kind: "libround" }); row(x.E, "A", { materialId: "mat_keep", v: 1 });
    return x;
  };
  // 불완전 백업
  let x = mk({ state: { scope: "account", online: true, attemptsPending: 1 }, fullBackup: { complete: false } });
  assert.equal((await x.R.localReset({})).reason, "backup_incomplete"); assert.equal(x.E.idb.get("A").size, 3); assert.equal(x.E.reloads, 0);
  // 백업 뒤 변경(다른 탭이 행을 씀)
  x = mk({ state: { scope: "account", online: true, attemptsPending: 1 } });
  x.E.onSave = async () => { row(x.E, "A", localAttemptRow(mkRec())); };
  assert.equal((await x.R.localReset({})).reason, "changed_after_backup"); assert.equal(x.E.idb.get("A").size, 4);
  // 백업 뒤 변경(이 탭의 저장 표지)
  x = mk({ state: { scope: "account", online: true, attemptsPending: 1 } });
  x.E.onSave = async () => { x.E.stamp = "s1"; };
  assert.equal((await x.R.localReset({})).reason, "changed_after_backup");
  // 오프라인·시험
  x = mk({ state: { scope: "account", online: false, attemptsPending: 1 } });
  assert.equal((await x.R.localReset({})).reason, "offline_backup");
  x = mk({ state: { scope: "account", online: true, examActive: true } });
  assert.equal((await x.R.localReset({})).reason, "exam_active");
  // 정상: 백업 저장 확인 → 지움(PDF 보존) → 새로고침
  x = mk({ state: { scope: "account", online: true, attemptsPending: 1 } });
  const ok = await x.R.localReset({});
  assert.ok(ok.ok, JSON.stringify(ok));
  same([...x.E.idb.get("A").keys()], ["mat_keep"]);
  assert.ok(x.E.saved.some((s) => s.prefix === "cpla_backup_before_reset"));
  assert.equal(x.E.reloads, 1);
  // PDF도 삭제 선택
  x = mk({ state: { scope: "account", online: true } });
  assert.ok((await x.R.localReset({ keepPdf: false })).ok);
  same(x.E.cleared, ["materials", "pages", "pdfs", "images"]); same([...x.E.idb.get("A").keys()], []);
  assert.equal(x.E.saved.length, 0, "모두 동기화된 계정은 백업이 필수가 아니다");
  assert.equal(snapshot(), before, "이 기기 초기화는 클라우드에 쓰지 않는다");
});

test("선택형 이전: 백업 → 복사 → 서버에서 다시 읽어 확인. 정리는 따로 누르고, 정리 직전 다시 비교해 다른 항목은 원래 위치에 남긴다", async () => {
  const c = makeCloud("A");
  const r1 = mkRec(), r2 = mkRec(), r3 = { id: "x", subject: "id 형식이 다른 옛 기록" };
  const { R, E } = makeRunner(c, { main: { ...DEF(), history: [r1, r2, r3] } });
  // r2는 서버에 이미 다른 내용이 있다(복사가 덮지 않는 상황을 흉내: 가짜 복사는 서버에 쓰지만, 그 뒤 다른 기기가 바꾼 것으로 본다)
  const res = await R.migrateCopy("records");
  assert.ok(res.ok, JSON.stringify(res));
  assert.ok(E.saved.some((s) => s.prefix === "cpla_backup_before_migrate"));
  same(res.verified.sort(), [r1.id, r2.id].sort());
  assert.ok(res.skipped.some((s) => s.reason === "no_id"));
  same(E.main.history.map((h) => h.id), [r1.id, r2.id, "x"], "복사 단계는 원래 위치를 바꾸지 않는다");
  // 정리 전에 다른 기기가 r2의 서버 문서를 바꿈 → r2는 정리하지 않는다
  const d2 = c.S.colls.attempts.get("rec_" + r2.id); d2.record = { ...d2.record, score: 1 }; c.S.colls.attempts.set("rec_" + r2.id, d2);
  const cl = await R.migrateCleanup("records");
  assert.ok(cl.ok, JSON.stringify(cl));
  same(cl.cleaned, [r1.id]);
  same(E.main.history.map((h) => h.id), [r2.id, "x"]);
  assert.ok(E.saved.some((s) => s.prefix === "cpla_backup_before_cleanup"), "정리 전에도 완전한 백업");
  // 정리 확인 취소 → 아무것도 빼지 않는다
  const { R: Rb, E: Eb } = makeRunner(c, { main: { ...DEF(), history: [mkRec()] } });
  assert.ok((await Rb.migrateCopy("records")).ok);
  Eb.answers = [false];
  assert.equal((await Rb.migrateCleanup("records")).reason, "cancelled");
  assert.equal(Eb.main.history.length, 1);
  // 학습자료 회차도 같은 순서(자료 레코드는 본문서에 남는다)
  const rd = roundContent("mat_m", "r1").round, q = roundContent("mat_m", "r1").questions[0];
  const { R: Rr, E: Er } = makeRunner(c, { main: { ...DEF(), studyMaterials: [{ materialId: "mat_m" }], studyRounds: [rd, { roundId: "r9", title: "자료 id 없음" }], questions: [q, { id: "manual" }] } });
  const rr = await Rr.migrateCopy("rounds");
  same(rr.verified, ["mat_m~r1"]);
  assert.equal(c.S.colls.rounds.get("mat_m~r1").material, null);
  assert.ok((await Rr.migrateCleanup("rounds")).ok);
  same(Er.main.studyRounds.map((r) => r.roundId), ["r9"]); same(Er.main.questions.map((x) => x.id), ["manual"]); same(Er.main.studyMaterials, [{ materialId: "mat_m" }]);
});

// ───────────────────────── 저장소 세대 처리(Property 37) ─────────────────────────

function makeAttemptEnv() {
  const rows = new Map();
  const store = { list: async () => [...rows.values()].map(clone), get: async (_u, k) => clone(rows.get(k)), put: async (_u, r) => { rows.set(r.materialId, clone(r)); } };
  const srv = { gen: 0, commits: [], known: 0, blocked: false };
  const as = AS.create({ store, env: () => "qa", now: () => 1000, emit: () => {} });
  const adapter = {
    uid: "A", awaitServerState: true, isCurrent: () => true,
    commit: async (plan, meta) => {
      srv.commits.push({ id: plan.attemptId, gen: meta.gen || 0, known: srv.known, blocked: srv.blocked });
      if ((meta.gen || 0) !== srv.gen) throw Object.assign(new Error("permission-denied"), { code: "permission-denied" });
      return { v: "write" };
    },
    getAttempt: async () => null,
    watchIndex: (next) => { next([], { fromCache: false }); return () => {}; },
  };
  return { rows, srv, as, adapter };
}

test("Property 37: 세대가 오른 뒤 어떤 사건 순서에서도 이전 세대 기록은 세대 값이 바뀌지 않고, 올라가지 않으며, 지워지지 않는다(잠금·삭제 중에는 아무것도 보내지 않는다)", async () => {
  await forAllAsync("P37", (r) => {
    const ops = [];
    for (let i = 0, n = int(r, 6, 24); i < n; i++) ops.push(pick(r, ["save", "save", "edit", "gen", "block", "unblock", "reconnect", "flush"]));
    return ops;
  }, async (ops) => {
    const e = makeAttemptEnv();
    e.as.open("A"); await e.as.ready();
    e.as.connect(e.adapter);
    e.as.setServerState({ gen: 0, blocked: false });
    const born = new Map(); // id → 만들어진 세대
    const recs = [];
    for (const op of ops) {
      if (op === "save") { const rec = mkRec(); recs.push(rec); born.set(String(rec.id), e.srv.known); await e.as.save(rec); }
      else if (op === "edit" && recs.length) { const rec = recs[recs.length - 1]; await e.as.save({ ...rec, score: rec.score + 1 }); }
      else if (op === "gen") { e.srv.gen++; e.srv.known = e.srv.gen; e.as.setServerState({ gen: e.srv.gen, blocked: e.srv.blocked }); }
      else if (op === "block") { e.srv.blocked = true; e.as.setServerState({ gen: e.srv.known, blocked: true }); }
      else if (op === "unblock") { e.srv.blocked = false; e.as.setServerState({ gen: e.srv.known, blocked: false }); }
      else if (op === "reconnect") { e.as.disconnect(); e.as.connect(e.adapter); e.as.setServerState({ gen: e.srv.known, blocked: e.srv.blocked }); }
      else if (op === "flush") await e.as.flush();
      await settle();
      for (const [k, rw] of e.rows) {
        const id = String(rw.id);
        assert.equal(rw.gen || 0, born.get(id), "세대 값은 만들어진 때 그대로: " + k);
      }
      assert.equal(e.rows.size, born.size, "기기 사본을 지우지 않는다");
      for (const cm of e.srv.commits) {
        assert.ok(cm.gen >= cm.known, "이전 세대 기록을 올리지 않는다");
        assert.ok(!cm.blocked, "잠금·삭제 진행 중에는 올리지 않는다");
      }
      const visible = new Set(e.as.entries().map((x) => String(x.record.id)));
      for (const [id, gen] of born) assert.equal(visible.has(id), gen >= e.srv.known, "보류 기록은 화면에서 숨긴다");
    }
  });
});

test("서버 상태를 받기 전에는 보내지 않고(awaitServerState), 받은 뒤에는 현재 세대 기록을 세대와 함께 보낸다", async () => {
  const e = makeAttemptEnv();
  e.as.open("A"); await e.as.ready();
  e.as.connect(e.adapter);
  await e.as.save(mkRec()); await settle();
  assert.equal(e.srv.commits.length, 0, "본문서 서버 응답 전");
  e.srv.gen = 2; e.srv.known = 2;
  e.as.setServerState({ gen: 2, blocked: false }); await settle();
  assert.equal(e.srv.commits.length, 0, "세대 0 기록은 세대 2 계정에서 보류");
  assert.equal(e.as.heldEntries().length, 1);
  await e.as.save(mkRec()); await settle();
  assert.equal(e.srv.commits.length, 1); assert.equal(e.srv.commits[0].gen, 2);
});

test("복구의 이전 세대 다시 올리기: 따로 승인한 경우에만, 보관 내용과 같은 항목만 현재 세대 새 항목으로 바꾼다(다르면 보관 그대로)", async () => {
  const e = makeAttemptEnv();
  e.as.open("A"); await e.as.ready(); e.as.connect(e.adapter); e.as.setServerState({ gen: 0, blocked: false });
  e.as.setFrozen(true); // 보내지 않은 채로 둔다
  const a = mkRec(), b = mkRec();
  await e.as.save(a); await e.as.save(b);
  e.srv.gen = 1; e.srv.known = 1; e.as.setServerState({ gen: 1, blocked: false });
  e.as.setFrozen(false); await settle();
  const la = await e.as.lookup(a.id);
  assert.equal(la.held, true); assert.equal(la.exists, false);
  const item = (rec) => ({ attemptId: "rec_" + rec.id, id: rec.id, rev: 1, record: rec });
  same((await e.as.importRecords([item(a)])).skipped, [a.id], "승인 없는 복구는 보류 항목을 건드리지 않는다");
  const res = await e.as.importRecords([item(a), item({ ...b, score: 1 })], { replaceHeld: true });
  same(res.added, [a.id]); same(res.skipped, [b.id]);
  await settle();
  assert.equal(e.rows.get("attempt:rec_" + a.id).gen, 1);
  assert.equal(e.rows.get("attempt:rec_" + b.id).gen || 0, 0, "다른 내용의 보류 기록은 그대로");
  assert.ok(e.srv.commits.some((cm) => cm.id === "rec_" + a.id && cm.gen === 1));
  assert.ok(!e.srv.commits.some((cm) => cm.id === "rec_" + b.id));
});

test("학습자료 저장소: 세대가 오르면 이전 세대 회차는 화면·복원 목록에서 빠지고 보내지 않으며, 지워지지 않는다", async () => {
  const rows = new Map();
  const store = { list: async () => [...rows.values()].map(clone), put: async (_u, r) => { rows.set(r.materialId, clone(r)); } };
  const commits = [];
  const ls = LS.create({ store, env: () => "qa", now: (() => { let t = 1; return () => ++t; })(), emit: () => {} });
  ls.open("A"); await ls.ready();
  const adapter = { uid: "A", awaitServerState: true, isCurrent: () => true, commit: async (plan, meta) => { commits.push(meta.gen || 0); return { v: "write" }; }, getRound: async () => null, watchIndex: (next) => { next([], { fromCache: false }); return () => {}; } };
  ls.connect(adapter); ls.setServerState({ gen: 0, blocked: true });
  const content = roundContent("mat_h", "r1");
  await ls.importRounds([{ roundKey: "mat_h~r1", materialId: "mat_h", roundId: "r1", rev: 1, status: "active", round: content.round, questions: content.questions, material: null }]);
  await settle();
  assert.equal(commits.length, 0, "차단 중에는 보내지 않는다");
  const dbv = { history: [], questions: [], flashcards: [] };
  ls.mergeInto(dbv);
  assert.equal(dbv.studyRounds.length, 1);
  ls.setServerState({ gen: 1, blocked: false }); await settle();
  const dbv2 = { history: [], questions: [], flashcards: [] };
  ls.mergeInto(dbv2);
  assert.ok(!(dbv2.studyRounds || []).length, "보류 회차는 화면에 보이지 않는다");
  assert.equal(commits.length, 0, "보류 회차는 보내지 않는다");
  assert.equal(ls.heldEntries().length, 1); assert.ok(rows.has("libround:mat_h~r1"), "지우지 않는다");
  assert.equal(ls.activeCount(), 0);
});

// ───────────────────────── firestoreAdapter(목록 순회·쓰기 모양) ─────────────────────────

test("firestoreAdapter.listAll: 본인 경로를 문서 ID 순으로 50개씩 서버에서만 읽고, 경계(0·49·50·51·101개)에서 빠짐·중복이 없다", async () => {
  for (const n of [0, 49, 50, 51, 101]) {
    const ids = Array.from({ length: n }, (_, i) => "rec_" + String(i).padStart(4, "0")).sort(() => 0.5 - Math.random());
    const queries = [];
    const o = {
      uid: "A", isCurrent: () => true,
      coll: (p) => ({ path: p }), orderBy: (f) => ({ orderBy: f }), documentId: () => "__id__", limit: (k) => ({ limit: k }), startAfter: (d) => ({ after: d.id }),
      query: (...parts) => ({ parts }),
      getDocsFromServer: async (q) => {
        queries.push(q);
        assert.equal(q.parts[0].path, "users/A/attempts");
        const lim = q.parts.find((p) => p.limit).limit;
        assert.ok(lim <= 50, "페이지당 50개 이하");
        const after = (q.parts.find((p) => p.after) || {}).after;
        const page = ids.slice().sort().filter((id) => after == null || id > after).slice(0, lim).map((id) => ({ id, data: () => ({ v: 1 }) }));
        return { forEach: (fn) => page.forEach(fn) };
      },
    };
    const out = await DR.firestoreAdapter(o).listAll("attempts");
    same(out.map((x) => x.id), ids.slice().sort(), "n=" + n);
    assert.equal(queries.length, Math.floor(n / 50) + 1);
  }
  await assert.rejects(DR.firestoreAdapter({ uid: "A", isCurrent: () => true }).listAll("other"), /bad_collection/);
});

test("firestoreAdapter: 잠금은 잠금 필드만, 세대 올림은 같은 잠금·세대·본문일 때만 정해진 필드만 쓰고, 다른 계정 경로를 만들지 않는다", async () => {
  const sets = [];
  // 가짜 트랜잭션은 문서를 JSON으로 복사한다(함수가 사라진다). 서버 시각은 data-reset.js가 함께 받는 { __ts } 모양으로 둔다.
  let docData = { db: { a: 1 }, lock: { id: "r1", at: { __ts: Date.now() } } };
  const o = {
    uid: "A", isCurrent: () => true, ref: (p) => ({ path: p }), serverTimestamp: () => "TS", deleteField: () => "DEL",
    hashDb: async (db) => hashOf(db), runTransaction: async (fn) => fn({ get: async (ref) => ({ exists: () => true, data: () => clone(docData) }), set: (ref, data, opt) => sets.push({ path: ref.path, data, opt }) }),
  };
  const ad = DR.firestoreAdapter(o);
  const ok = await ad.finalize({ resetId: "r1", fromGen: 0, mainHash: hashOf({ a: 1 }), defaultDb: DEF() });
  assert.ok(ok.ok);
  assert.equal(sets[0].path, "users/A");
  same(sets[0].opt, { mergeFields: ["db", "gen", "dbGen", "dbAt", "reset", "purge", "lock"] });
  same(sets[0].data.purge, { id: "r1", gen: 1 }); assert.equal(sets[0].data.lock, "DEL"); assert.equal(sets[0].data.gen, 1);
  sets.length = 0;
  assert.equal((await ad.finalize({ resetId: "other", fromGen: 0, mainHash: hashOf({ a: 1 }), defaultDb: DEF() })).ok, false);
  assert.equal((await ad.finalize({ resetId: "r1", fromGen: 0, mainHash: "x", defaultDb: DEF() })).ok, false, "본문이 바뀌었으면 쓰지 않는다");
  assert.equal(sets.length, 0);
  docData = { db: {} };
  await ad.lock("r2");
  same(sets[0].opt, { mergeFields: ["lock"] }); same(Object.keys(sets[0].data), ["lock"]);
  docData = { db: {}, lock: { id: "r9", at: { __ts: Date.now() } } };
  await assert.rejects(ad.lock("r3"), /locked/, "다른 잠금이 유효하면 잡지 않는다");
});

// ───────────────────────── 연결부 고정 ─────────────────────────

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");

test("연결부 고정(firebase.js): 본문 쓰기는 세대·서버 시각 표지와 함께 한 곳에서만, 저장소는 서버 상태를 받은 뒤 보내고, 차단 중에는 올리지 않는다", () => {
  const fb = strip(SRC("firebase.js"));
  assert.equal((fb.match(/tx\.set\(/g) || []).length, 1, "본문서 쓰기 지점은 guardedWrite 한 곳");
  assert.ok(fb.includes("tx.set(ref, { db: sanitizedDB, dbGen: baseGen, dbAt: serverTimestamp() }, { mergeFields: ['db', 'dbGen', 'dbAt'] })"));
  assert.ok(/genOf\(data\) !== baseGen \|\| data\.purge \|\| lockActiveNow\(data\.lock\)/.test(fb), "서버 세대·잠금·삭제 진행이면 쓰지 않는다");
  assert.equal((fb.match(/awaitServerState: true/g) || []).length, 2, "기록·학습자료 연결 모두");
  const ps = fb.slice(fb.indexOf("const processSnapshot"), fb.indexOf("const startSync"));
  assert.ok(ps.indexOf("applyServerState(token, s)") > 0 && ps.indexOf("applyServerState(token, s)") < ps.indexOf("AG.decideFirstSync("));
  assert.ok(/if \(gate\.ok && resetBlocked\) return \{ ok: false, reason: 'reset_blocked' \}/.test(fb));
  assert.ok(fb.includes("if (conflictInfo && conflictInfo.cloudGen > baseGen) return { ok: false, reason: 'reset_generation' }"), "초기화 뒤 이 기기 데이터 유지로 덮지 않는다");
  const start = fb.slice(fb.indexOf("const startSync = (user) =>"), fb.indexOf("onAuthStateChanged(auth"));
  assert.ok(/RR\.connect\(DR\.firestoreAdapter\(\{\s*uid: user\.uid, isCurrent: \(\) => cur\(token\),/.test(start));
  assert.ok(fb.includes("window.CPLAResetRunner.disconnect()"));
});

test("연결부 고정(구버전 탭 재업로드 차단 근거, PO 검토 2): 기록 문서·회차 상세·색인은 병합 없이 통째로 쓰고, 월 색인 병합은 기록 문서와 같은 트랜잭션에서만 한다", () => {
  // 규칙은 쓰기 뒤 문서 전체를 본다. 병합 쓰기는 서버의 기존 gen을 남기므로, 세대 검사는 통째로 쓰는 문서(gen 없음 → 0)가 같은 묶음에 있어야 구버전 탭을 막는다.
  const as = strip(SRC("attempt-store.js")), ls = strip(SRC("library-store.js"));
  const asA = as.slice(as.indexOf("function firestoreAdapter("));
  const lsA = ls.slice(ls.indexOf("function firestoreAdapter("));
  assert.equal((asA.match(/tx\.set\(/g) || []).length, 3, "기록 문서 1 + 월 색인(교체·병합) 2");
  assert.ok(/tx\.set\(aref, attemptDoc\);\s*if \(replaceIndex\) tx\.set\(iref, indexPatch\);\s*else tx\.set\(iref, indexPatch, \{ merge: true \}\);/.test(asA), "기록 문서를 통째로 쓰고 같은 트랜잭션에서 월 색인을 쓴다");
  assert.equal((lsA.match(/tx\.set\(/g) || []).length, 2);
  assert.ok(/tx\.set\(rref, roundDoc\);\s*tx\.set\(iref, indexDoc\);/.test(lsA), "회차 상세·색인은 병합 없이 한 트랜잭션");
  assert.doesNotMatch(lsA, /merge/);
  assert.doesNotMatch(asA + lsA, /updateDoc|\.update\(/, "부분 수정(update) 경로 없음");
});

test("연결부 고정(data-reset.js): 삭제는 일괄 삭제 한 곳, 목록은 서버에서 50개씩, 잠금 30분, 운영 꺼짐, 백업·확인 전 삭제 경로 없음", () => {
  const dr = strip(SRC("data-reset.js"));
  assert.equal((dr.match(/\.delete\(o\.ref\(/g) || []).length, 1); assert.doesNotMatch(dr, /deleteDoc/);
  assert.equal(DR.PAGE, 50); assert.equal(DR.LOCK_MS, 30 * 60 * 1000); assert.equal(DR.BATCH_PAIRS, 4); assert.equal(DR.BATCH_DOCS, 15);
  same(DR.flagsFor("prod"), { cloudReset: false, migrate: false }); same(DR.flagsFor(null), { cloudReset: false, migrate: false });
  assert.ok(dr.includes("o.getDocsFromServer(o.query.apply(null, parts))") && dr.includes("o.limit(PAGE)"));
  const prep = dr.slice(dr.indexOf("async function prepare("), dr.indexOf("async function extendBaseline("));
  const order = ["listAll(c)", "crossCheck(snap)", "buildLockedBackup(", "d.app.saveFile(", "d.app.ask(", "c.finalize("];
  let last = -1;
  for (const s of order) { const i = prep.indexOf(s); assert.ok(i > last, "순서: " + s); last = i; }
  assert.doesNotMatch(prep, /deleteBatch/, "세대 올림 전에는 지우지 않는다");
});

test("연결부 고정(app.js·index.html): 설정 화면은 새 초기화를 부르고, 초기화 중 저장을 막으며, 이전 세대 다시 올리기는 따로 승인한다", () => {
  const app = strip(SRC("app.js"));
  const save = app.slice(app.indexOf("function saveDB()"), app.indexOf("const SHEET_LAYOUT"));
  assert.ok(save.indexOf("if (resetFrozen)") > 0 && save.indexOf("if (resetFrozen)") < save.indexOf("localStorage.setItem"));
  assert.ok(app.includes("plan.heldApproved = heldN ? await ask(") && app.includes("{ replaceHeld: true }"));
  assert.ok(app.includes("window.CPLAResetRunner = RESET;"));
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(html.includes('onclick="startLocalReset()"') && html.includes('onclick="startCloudReset()"') && !html.includes('onclick="resetDB()"'));
  assert.ok(/id="reset-delete-pdf"(?![^>]*checked)/.test(html), "원본 PDF 삭제는 기본으로 꺼져 있다");
  const pos = (s) => { const i = html.indexOf(s); assert.ok(i >= 0, s); return i; };
  // 5단계 QA 결함 수정(자료 선택 체크박스)에서 app.js를 20261229b로 올렸다. 순서 조건은 그대로다.
  // 6단계(회차 응시와 기록 관리)에서 app.js를 20261230a로 올렸다. 순서 조건은 그대로다.
  // 7단계(UI/UX)에서 app.js를 20261231a로, 7단계 보완에서 20261231b로 올렸다. 순서 조건은 그대로다.
  assert.ok(pos("js/account-guard.js") < pos("js/data-reset.js?v=20261226a") && pos("js/library-store.js") < pos("js/data-reset.js") && pos("js/data-reset.js") < pos("js/app.js?v=20261231d"));
  assert.ok(!/(attempt-store|library-store|app)\.js\?v=20261224a|study-idb\.js\?v=20261220a|firebase\.js\?v=20261221a/.test(html), "2F-1 캐시 버전이 남지 않음");
  assert.ok(!html.includes("js/data-reset.js?v=20261225a"), "data-reset.js 이전 캐시 버전이 남지 않음");
});
