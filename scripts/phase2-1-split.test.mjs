/**
 * Phase 2.1 2D — 응시 기록 분할·조립 순수 모듈(js/storage-split.js, 작업 2.18의 기록 부분)과 Property 33(작업 2.19).
 *
 * 대상은 순수 함수다. Firestore·IndexedDB·화면은 쓰지 않는다(저장소 연결은 phase2-1-records.test.mjs).
 * Property 33: 기록을 기록 문서와 월 색인으로 나눈 뒤 합치면 원래 목록과 같고, 쓰기 계획은 본문서(db 필드)를 건드리지 않는다.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll as forAllRaw, int, jsonValue, pick, text } from "./helpers/prop.mjs";

function forAll(name, gen, prop, opts) {
  try {
    return forAllRaw(name, gen, prop, opts);
  } catch (e) {
    const input = JSON.stringify(e.input);
    throw new Error(e.message + (input && input.length < 3000 ? "\n  입력: " + input : ""), { cause: e });
  }
}

function load() {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["study-core.js", "storage-split.js"]) vm.runInContext(readFileSync(new URL("../js/" + f, import.meta.url), "utf8"), sandbox, { filename: f });
  return { CORE: sandbox.window.CPLAStudyCore, SPLIT: sandbox.window.CPLAStorageSplit };
}
const { CORE, SPLIT } = load();
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);
const clone = (v) => JSON.parse(JSON.stringify(v));
console.log("[phase2-1-split] seed=" + (Number(process.env.PROP_SEED) || 0x5eed) + " runs=" + (Number(process.env.PROP_RUNS) || 200));

const UID = "uidA_123";
const MONTHS = ["2026-01", "2026-02", "2026-12", "2027-03"];

/** 앱이 만드는 모양의 기록. 원문 필드에는 표지(Q§, R§, A§, F§)를 붙여 색인에 원문이 섞였는지 찾는다. */
function genRecord(r, id) {
  const month = pick(r, MONTHS);
  const rec = {
    id,
    date: month + "-" + String(int(r, 1, 28)).padStart(2, "0"),
    subject: pick(r, ["노동법", "민법", "행정쟁송법", "경영조직론"]),
    question: "Q§" + text(r, { max: 120, wellFormed: true }),
    rubric: "R§" + text(r, { max: 120, wellFormed: true }),
    time: pick(r, [30, 50, 75]),
    score: pick(r, [int(r, 0, 100), null, ""]),
    feedback: { missing: "F§" + text(r, { max: 40, wellFormed: true }), extra: jsonValue(r) },
    fullAnswer: "A§" + text(r, { max: 200, wellFormed: true }),
    answerLines: { "1-1": text(r, { max: 40, wellFormed: true }) },
    sourceMaterialId: r() < 0.5 ? null : "mat_" + int(r, 1, 99),
    sourceRoundId: null,
    sourceQuestionId: null,
  };
  if (r() < 0.3) rec.attempt = { v: 1, kind: pick(r, ["regular", "question", "part"]), groupId: "g" + int(r, 1, 5), status: "done" };
  return rec;
}
function genHistory(r) {
  const n = int(r, 0, 30);
  let id = 1700000000000 + int(r, 0, 1e6);
  const out = [];
  for (let i = 0; i < n; i++) { id += int(r, 1, 100000); out.push(genRecord(r, id)); }
  return out;
}

// ───────────────────────── Property 33 ─────────────────────────

test("Property 33: 기록을 기록 문서와 월 색인으로 나눈 뒤 합치면 원래 목록과 같다(원본은 바뀌지 않는다)", () => {
  forAll("P33-roundtrip", genHistory, (h) => {
    const before = JSON.stringify(h);
    const { docs, index } = SPLIT.splitRecords(h);
    assert.equal(JSON.stringify(h), before, "원본을 바꾸지 않는다");
    assert.equal(docs.length, h.length, "기록 1건 = 기록 문서 1개");
    same(SPLIT.joinRecords(docs, index), h);
    const items = Object.values(index).flatMap((m) => Object.keys(m.items));
    assert.equal(items.length, h.length, "색인 항목도 기록마다 하나");
    for (const m of Object.keys(index)) assert.ok(MONTHS.includes(m), "달 = record.date의 YYYY-MM: " + m);
  });
});

test("Property 33: 색인에는 문제·채점 기준·답안·채점평 원문이 없고 요약 필드만 있다", () => {
  forAll("P33-index-no-text", genHistory, (h) => {
    const { index } = SPLIT.splitRecords(h);
    const json = JSON.stringify(index);
    for (const mark of ["Q§", "R§", "A§", "F§"]) assert.ok(!json.includes(mark), "색인에 원문이 들어감: " + mark);
    for (const m of Object.values(index)) for (const s of Object.values(m.items)) {
      for (const k of Object.keys(s)) assert.ok(["id", "attemptId", "date", "subject", "score", "rev", "kind", "status", "groupId"].includes(k), "요약에 없는 필드: " + k);
    }
  });
});

test("Property 33: 쓰기 계획은 기록 문서·월 색인 경로만 쓰고 본문서(db 필드)는 기록 수와 무관하게 그대로다", () => {
  forAll("P33-main-doc", genHistory, (h) => {
    // 가짜 서버: 경로 → 문서. 본문서에는 기존 db가 있다.
    const mainDoc = { db: { history: [], flashcards: [{ id: 1 }], studyLog: {} } };
    const server = new Map([["users/" + UID, clone(mainDoc)]]);
    for (const rec of h) {
      const p = SPLIT.planAttemptWrite({ uid: UID, record: rec, rev: 1, savedAt: 1, monthItemCount: 0 });
      assert.equal(p.ok, true, p.reason);
      assert.ok(p.attemptPath.startsWith("users/" + UID + "/attempts/rec_"), p.attemptPath);
      assert.ok(p.indexPath.startsWith("users/" + UID + "/attemptIndex/"), p.indexPath);
      assert.ok(!("db" in p.attemptDoc) && !("db" in p.indexPatch), "쓰기 계획에 db 필드가 없다");
      server.set(p.attemptPath, clone(p.attemptDoc));
      const cur = server.get(p.indexPath) || { v: 1, month: p.month, items: {} };
      server.set(p.indexPath, { ...cur, items: { ...cur.items, ...clone(p.indexPatch.items) } });
    }
    same(server.get("users/" + UID), mainDoc, "본문서는 기록 N건 저장 뒤에도 같다(크기도 같다)");
    assert.equal(server.size, 1 + h.length + new Set(h.map((x) => x.date.slice(0, 7))).size);
  });
});

// ───────────────────────── 쓰기 계획(용량·형식) ─────────────────────────

const REC = () => ({ id: 1766000000000, date: "2026-12-20", subject: "노동법", question: "문제", rubric: "기준", score: 70, feedback: { a: 1 }, fullAnswer: "답", answerLines: {} });

test("planAttemptWrite: 고정 ID, 판 번호, 경로. 다른 경로를 만들 수 있는 uid와 형식이 틀린 기록은 거부한다", () => {
  const p = SPLIT.planAttemptWrite({ uid: UID, record: REC(), rev: 1, savedAt: 5, monthItemCount: 0 });
  assert.equal(p.ok, true);
  assert.equal(p.attemptId, "rec_1766000000000");
  assert.equal(p.attemptPath, "users/" + UID + "/attempts/rec_1766000000000");
  assert.equal(p.indexPath, "users/" + UID + "/attemptIndex/2026-12");
  same(Object.keys(p.attemptDoc), ["v", "id", "attemptId", "rev", "savedAt", "record"]);
  same(p.indexPatch, { v: 1, month: "2026-12", items: { rec_1766000000000: { id: 1766000000000, attemptId: "rec_1766000000000", date: "2026-12-20", subject: "노동법", score: 70, rev: 1, kind: null, status: "done" } } });
  assert.equal(SPLIT.planAttemptWrite({ uid: UID, record: REC(), rev: 7, savedAt: 9, monthItemCount: 3 }).attemptId, p.attemptId, "몇 번을 써도 같은 문서");
  for (const uid of ["", null, undefined, "a/b", "../x", "a.b", "a b", "가", "x".repeat(129), 5]) assert.equal(SPLIT.planAttemptWrite({ uid, record: REC(), rev: 1 }).reason, "bad_uid", String(uid));
  for (const id of [undefined, null, 0, -1, 1.5, "abc", "", NaN, Infinity, 2 ** 60]) assert.equal(SPLIT.planAttemptWrite({ uid: UID, record: { ...REC(), id }, rev: 1 }).reason, "bad_record", String(id));
  for (const rev of [0, -1, 1.5, "1", null, undefined]) assert.equal(SPLIT.planAttemptWrite({ uid: UID, record: REC(), rev }).reason, "bad_record", String(rev));
  assert.equal(SPLIT.planAttemptWrite(undefined).reason, "bad_uid");
});

test("planAttemptWrite: undefined 값은 문서에서 빠지고(Firestore 거부 방지) 원본 기록은 바뀌지 않는다", () => {
  const rec = { ...REC(), extra: undefined, nested: { a: undefined, b: 1 } };
  const p = SPLIT.planAttemptWrite({ uid: UID, record: rec, rev: 1 });
  assert.equal(p.ok, true);
  assert.ok(!("extra" in p.attemptDoc.record));
  same(p.attemptDoc.record.nested, { b: 1 });
  assert.ok("extra" in rec, "원본은 그대로");
  p.attemptDoc.record.subject = "바꿈";
  assert.equal(rec.subject, "노동법", "계획은 복사본이다");
});

test("planAttemptWrite: 문서가 안전 한도(900KiB)를 넘으면 계획 전체를 거부하고 원문을 자르지 않는다", () => {
  const big = { ...REC(), fullAnswer: "가".repeat(310 * 1024) }; // 한글 3바이트 × 310K ≈ 930KB
  const before = JSON.stringify(big);
  const p = SPLIT.planAttemptWrite({ uid: UID, record: big, rev: 1 });
  assert.equal(p.ok, false);
  assert.equal(p.reason, "too_large");
  assert.ok(p.bytes > SPLIT.SAFE_BYTES);
  assert.equal(SPLIT.SAFE_BYTES, CORE.LIMITS.safeDocBytes);
  assert.equal(JSON.stringify(big), before, "원문을 자르지 않았다");
  assert.ok(!("attemptDoc" in p), "거부 결과에는 쓸 문서가 없다");
  // 한도 바로 아래는 통과한다.
  assert.equal(SPLIT.planAttemptWrite({ uid: UID, record: { ...REC(), fullAnswer: "가".repeat(250 * 1024) }, rev: 1 }).ok, true);
});

test("planAttemptWrite: 월 색인이 2,000건에 닿으면 새 기록을 받지 않는다(색인이 끝없이 커지지 않게). 같은 달의 기존 기록 수정은 셈에서 뺀다", () => {
  assert.equal(SPLIT.MAX_INDEX_ITEMS, 2000);
  assert.equal(SPLIT.planAttemptWrite({ uid: UID, record: REC(), rev: 1, monthItemCount: 1999 }).ok, true);
  const full = SPLIT.planAttemptWrite({ uid: UID, record: REC(), rev: 1, monthItemCount: 2000 });
  assert.equal(full.ok, false);
  assert.equal(full.reason, "index_full");
  // 요약 2,000건의 색인 문서도 안전 한도 안이다(항목 수 한도가 먼저 닿는다).
  const s = SPLIT.summarize({ ...REC(), subject: "가".repeat(20) }, 999);
  assert.ok(CORE.estimateDocBytes({ v: 1, month: "2026-12", items: { x: s } }) * 2000 < SPLIT.SAFE_BYTES);
});

test("decideAttemptWrite: 판 번호 크기로 고르지 않는다. 바탕 판 그대로·자기 판이면 쓰고, 같은 내용이면 재전송, 그 밖은 충돌(같은 판 번호·다른 내용 포함)", () => {
  const d = (o) => SPLIT.decideAttemptWrite(o);
  assert.equal(d({ serverRev: null, baseRev: null }), "write", "서버에 없음");
  assert.equal(d({ serverRev: undefined, baseRev: 3 }), "write", "서버에 없음(바탕 판이 있어도 덮을 것이 없다)");
  assert.equal(d({ serverRev: 1, baseRev: 1, sameContent: false }), "write", "서버가 바탕 판 그대로");
  assert.equal(d({ serverRev: 2, baseRev: 1, sameContent: false, serverIsOwn: true }), "write", "응답을 못 받은 이 기기 판");
  assert.equal(d({ serverRev: 2, baseRev: 1, sameContent: true }), "already", "같은 내용 재전송");
  assert.equal(d({ serverRev: 9, baseRev: null, sameContent: true }), "already");
  assert.equal(d({ serverRev: 2, baseRev: 1, sameContent: false }), "conflict", "다른 기기가 고침");
  assert.equal(d({ serverRev: 2, baseRev: 2, sameContent: false, serverIsOwn: false }), "write");
  assert.equal(d({ serverRev: 1, baseRev: null, sameContent: false }), "conflict", "새 기록인데 서버에 다른 내용(같은 id)");
  assert.equal(d({ serverRev: 3, baseRev: 1, sameContent: false }), "conflict", "서버 판이 더 커도 내용을 버리지 않는다");
  assert.equal(d({ serverRev: 1, baseRev: 2, sameContent: false }), "conflict", "서버 판이 더 작아도 덮지 않는다");
  assert.equal(d({ serverRev: 1, baseRev: 1, sameContent: true }), "already");
  assert.equal(d(), "write");
  // 결과 집합과 "write"의 조건을 입력 조합 전체에서 확인한다.
  for (const serverRev of [null, 1, 2]) for (const baseRev of [null, 1, 2]) for (const sameContent of [true, false]) for (const serverIsOwn of [true, false]) {
    const r = d({ serverRev, baseRev, sameContent, serverIsOwn });
    assert.ok(["write", "already", "conflict"].includes(r));
    if (r === "write" && serverRev != null) assert.ok(serverIsOwn || serverRev === baseRev, JSON.stringify({ serverRev, baseRev, sameContent, serverIsOwn }));
    if (serverRev != null && sameContent) assert.equal(r, "already");
  }
});

test("projectIndex: 서버 월 색인(다른 기기 항목 포함)에 이 항목을 더한 최종 색인으로 항목 수와 추정 크기를 본다. 입력은 바꾸지 않는다", () => {
  const p = SPLIT.planAttemptWrite({ uid: UID, record: REC(), rev: 1, savedAt: 1 });
  same(SPLIT.projectIndex(null, p), { ok: true, count: 1, bytes: CORE.estimateDocBytes({ v: 1, month: "2026-12", items: p.indexPatch.items }) });
  const s = (i, subject) => ({ id: i, attemptId: "rec_" + i, date: "2026-12-01", subject, score: 1, rev: 1, kind: null, status: "done" });
  // 항목 수는 한도 안(1,000건)이지만 다른 기기 항목이 커서 최종 크기가 안전 한도를 넘는다.
  const big = { v: 1, month: "2026-12", items: {} };
  for (let i = 1; i <= 1000; i++) big.items["rec_" + i] = s(i, "가".repeat(300));
  const before = JSON.stringify(big);
  const r = SPLIT.projectIndex(big, p);
  assert.equal(r.ok, false); assert.equal(r.reason, "index_full"); assert.equal(r.count, 1001); assert.ok(r.bytes > SPLIT.SAFE_BYTES);
  assert.equal(JSON.stringify(big), before, "서버 색인을 바꾸지 않는다");
  // 이 기기가 아는 항목 수만으로는 통과하는 경우다(최종 색인 검사가 필요한 이유).
  assert.equal(SPLIT.planAttemptWrite({ uid: UID, record: REC(), rev: 1, monthItemCount: 1000 }).ok, true);
  // 항목 수 한도: 이미 2,000건이면 새 항목은 거부, 같은 항목 갱신은 셈이 늘지 않는다.
  const full = { v: 1, month: "2026-12", items: {} };
  for (let i = 1; i <= 2000; i++) full.items["rec_" + i] = s(i, "s");
  assert.equal(SPLIT.projectIndex(full, p).reason, "index_full");
  full.items[p.attemptId] = full.items.rec_1; delete full.items.rec_1;
  assert.equal(SPLIT.projectIndex(full, p).ok, true, "이미 있는 항목을 고치는 경우");
});

test("readAttemptDoc·readIndexDocs: 형식이 틀린 문서·항목은 버리고, 같은 기록은 판이 큰 쪽을 쓴다", () => {
  const p = SPLIT.planAttemptWrite({ uid: UID, record: REC(), rev: 2, savedAt: 1 });
  same(SPLIT.readAttemptDoc(clone(p.attemptDoc)), { id: p.attemptDoc.id, attemptId: p.attemptId, rev: 2, record: p.attemptDoc.record });
  for (const bad of [null, {}, { ...p.attemptDoc, v: 2 }, { ...p.attemptDoc, rev: 0 }, { ...p.attemptDoc, id: 5 }, { ...p.attemptDoc, attemptId: "rec_5" },
    { ...p.attemptDoc, record: { ...p.attemptDoc.record, id: 5 } }, { ...p.attemptDoc, record: null }]) assert.equal(SPLIT.readAttemptDoc(bad), null, JSON.stringify(bad).slice(0, 80));
  const s = (id, rev) => ({ id, attemptId: "rec_" + id, date: "2026-12-01", subject: "s", score: 1, rev, kind: null, status: "done" });
  const docs = [
    { v: 1, month: "2026-12", items: { rec_1: s(1, 1), rec_2: s(2, 3), rec_3: { ...s(3, 1), attemptId: "rec_9" }, bad: s(4, 1), rec_5: { ...s(5, 0) } } },
    { v: 1, month: "2027-01", items: { rec_2: s(2, 2), rec_6: s(6, 1) } },
    { v: 2, month: "2027-02", items: { rec_7: s(7, 1) } }, null, { v: 1 },
  ];
  same(SPLIT.readIndexDocs(docs).map((x) => [x.id, x.rev]), [[1, 1], [2, 3], [6, 1]]);
});

// ───────────────────────── 통합 조회 ─────────────────────────

test("mergeHistory: 새 구조 기록이 없으면 db.history 배열을 그대로 돌려준다(기존 동작과 같다)", () => {
  const legacy = [{ id: 3 }, { id: 1 }];
  assert.equal(SPLIT.mergeHistory(legacy, [], []), legacy);
  assert.equal(SPLIT.mergeHistory(legacy, undefined, undefined), legacy);
  same(SPLIT.mergeHistory(undefined, [], []), []);
});

test("mergeHistory: 기존 기록과 새 기록을 함께 보이고 같은 id는 한 번만, 새 구조 쪽을 쓴다. 이 기기 사본이 색인보다 오래됐으면 요약을 쓴다", () => {
  const legacy = [{ id: 1, subject: "old" }, { id: 2, subject: "legacy2" }];
  const local = [{ rev: 1, record: { id: 2, subject: "split2" } }, { rev: 1, record: { id: 4, subject: "local4" } }, { rev: 3, record: { id: 5, subject: "local5" } }];
  const remote = [
    { id: 4, attemptId: "rec_4", date: "d", subject: "remote4", score: 9, rev: 2 }, // 다른 기기가 고쳤다 → 요약(다시 읽어야 함)
    { id: 5, attemptId: "rec_5", date: "d", subject: "remote5", score: 9, rev: 3 }, // 같은 판 → 이 기기 사본
    { id: 6, attemptId: "rec_6", date: "d", subject: "remote6", score: 9, rev: 1 }, // 다른 기기에만 있음 → 요약
  ];
  const m = SPLIT.mergeHistory(legacy, local, remote);
  same(m.map((h) => [h.id, h.subject, !!h.summaryOnly]), [[1, "old", false], [2, "split2", false], [4, "remote4", true], [5, "local5", false], [6, "remote6", true]]);
  same(Object.keys(m[4]), ["id", "attemptId", "date", "subject", "score", "summaryOnly"], "요약에는 목록·통계 필드만");
});

test("mergeHistory: 이 기기의 미동기화 판(충돌 포함)은 색인 판이 더 커도 숨기지 않는다", () => {
  const m = SPLIT.mergeHistory([], [{ rev: 2, record: { id: 7, subject: "이 기기 결과" }, unsynced: true }], [{ id: 7, attemptId: "rec_7", date: "d", subject: "다른 기기", score: 1, rev: 5 }]);
  same(m.map((h) => [h.subject, !!h.summaryOnly]), [["이 기기 결과", false]]);
});

test("mergeHistory: 결과의 id는 입력 id의 합집합이고 중복이 없으며 id 순이다", () => {
  forAll("merge-union", (r) => {
    const ids = () => Array.from({ length: int(r, 0, 12) }, () => int(r, 1, 30));
    return {
      legacy: ids().map((id) => ({ id })),
      local: ids().map((id) => ({ rev: int(r, 1, 3), record: { id } })),
      remote: ids().map((id) => ({ id, attemptId: "rec_" + id, rev: int(r, 1, 3) })),
    };
  }, ({ legacy, local, remote }) => {
    const m = SPLIT.mergeHistory(legacy, local, remote);
    const want = [...new Set([...legacy, ...local.map((e) => e.record), ...remote].map((x) => x.id))];
    if (!local.length && !remote.length) { assert.equal(m, legacy); return; }
    same(m.map((x) => x.id), want.sort((a, b) => a - b));
  });
});

test("freeRecordId·monthOf: 겹치는 id는 1씩 올리고, 날짜가 없으면 응시 시각으로 달을 정한다", () => {
  assert.equal(SPLIT.freeRecordId(10, [{ id: 10 }, { id: "11" }, { id: 13 }]), 12);
  assert.equal(SPLIT.freeRecordId(10, []), 10);
  assert.equal(SPLIT.monthOf({ id: 1, date: "2026-02-03" }), "2026-02");
  const t = new Date(2026, 4, 9, 12).getTime();
  assert.equal(SPLIT.monthOf({ id: t, date: "" }), "2026-05");
  assert.equal(SPLIT.monthOf({ id: t, date: "2026/05/09" }), "2026-05", "형식이 다르면 응시 시각");
  assert.equal(SPLIT.monthOf({ id: "x" }), null);
});

test("storage-split.js는 DOM·Firestore·저장소를 참조하지 않는다", () => {
  const src = readFileSync(new URL("../js/storage-split.js", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(src, /document\.|localStorage|indexedDB|firestore|fetch\(|runTransaction|onSnapshot/i);
});
