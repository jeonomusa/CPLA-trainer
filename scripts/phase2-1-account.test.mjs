/**
 * Phase 2.1 2C — 계정 분리·동기화 안전성 (작업 8.2). Property 17: 계정 범위 분리와 로컬 데이터 비이전.
 *
 * 대상: js/account-guard.js(순수 판단 함수). 이 모듈은 저장소·Firebase·해시 계산을 모른다.
 * 그래서 아래 "모형"(World/Tab)이 로컬 저장소·클라우드 문서·비동기 응답을 흉내 내고, 판단 결과를 그대로 적용한다.
 * 모형은 firebase.js/app.js의 실제 연결을 검증하지 못한다(연결은 8.7 실기 검증). 모형이 적은 "계약"은 8.3 구현이 지켜야 한다.
 *
 * 8.3이 지켜야 할 계약(이 파일의 [8.3 계약] 테스트가 모형으로 확인):
 *  C1 업로드 직전 서버 문서의 기준값(해시/rev)이 baseHash와 같을 때만 쓴다(runTransaction 등 원자적 비교). account-guard에는 이 판단이 없다.
 *  C2 첫 수신 판단에 넘기는 fromServer = (fromCache === false && hasPendingWrites === false).
 *  C3 저장은 메모리 데이터의 범위(memScope) 키에 쓰고, 범위 전환 중(인증 변경~데이터 교체)에는 현재 uid 키에 쓰지 않는다.
 *  C4 비동기 작업(업로드 응답·수신·예약 저장)은 시작 때 makeToken, 저장 직전·응답 반영 직전에 isCurrent로 확인한다.
 *  C5 충돌 상태(base 불일치 거부 포함)에서는 isFirstSyncDone을 거짓으로 되돌리고 업로드를 멈춘다.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll as forAllRaw, int, jsonValue, pick } from "./helpers/prop.mjs";

// forAll은 err.message만 고쳐서, 테스트 러너가 처음 만든 stack 문구를 출력하면 시드가 안 보인다. 새 Error로 다시 던져 시드·입력이 출력에 남게 한다.
function forAll(name, gen, prop, opts) {
  try {
    return forAllRaw(name, gen, prop, opts);
  } catch (e) {
    const input = JSON.stringify(e.input);
    throw new Error(e.message + (input && input.length < 3000 ? "\n  입력: " + input : ""), { cause: e });
  }
}

function loadFile(name, exportName) {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL("../js/" + name, import.meta.url), "utf8"), sandbox, { filename: name });
  return sandbox.window[exportName];
}
const G = loadFile("account-guard.js", "CPLAAccountGuard");
const S = loadFile("exam-session.js", "CPLAExamSession");

// vm 안에서 만든 값은 다른 realm이라 deepStrictEqual이 프로토타입 차이로 실패한다. JSON으로 맞춰 비교한다(Property 10 이력).
const j = (v) => JSON.parse(JSON.stringify(v));
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);
const SEED = Number(process.env.PROP_SEED) || 0x5eed;
const RUNS = Number(process.env.PROP_RUNS) || 200;
console.log("[phase2-1-account] seed=" + SEED + " runs=" + RUNS);

// ───────────────────────── 1. account-guard 단위 테스트 ─────────────────────────

test("scopeId: 특수문자 제거, 64자 절단, 빈 값은 local (study-idb dbNameFor와 같은 규칙)", () => {
  assert.equal(G.scopeId("abcXYZ_0-9"), "abcXYZ_0-9");
  for (const empty of [undefined, null, "", 0, false]) assert.equal(G.scopeId(empty), "local");
  assert.equal(G.scopeId("a.b@c/d e"), "abcde");
  assert.equal(G.scopeId("../../etc"), "etc");
  assert.equal(G.scopeId("!!!"), "local");
  assert.equal(G.scopeId("가나다"), "local");
  assert.equal(G.scopeId("a".repeat(100)), "a".repeat(64));
  assert.equal(G.scopeId("!" + "a".repeat(70)), "a".repeat(64), "정리한 뒤 자른다");
  assert.equal(G.scopeId(12345), "12345");
  // study-idb.js의 dbNameFor와 같은 정리 규칙을 쓰는지 소스로 확인한다.
  const idbSrc = readFileSync(new URL("../js/study-idb.js", import.meta.url), "utf8");
  assert.ok(idbSrc.includes('String(uid || "local").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "local"'));
});

test("dbKey / syncKey: 접두사 + 범위, 구키와 겹치지 않는다", () => {
  assert.equal(G.dbKey("uidA"), "cpla_db_v5:uidA");
  assert.equal(G.dbKey(null), "cpla_db_v5:local");
  assert.equal(G.dbKey("a/b"), "cpla_db_v5:ab");
  assert.equal(G.syncKey("uidA"), "cpla_sync_v1:uidA");
  assert.equal(G.syncKey(undefined), "cpla_sync_v1:local");
  assert.equal(G.LEGACY_DB_KEY, "nomusa_db_v4");
  forAll("dbKey 형식", (r) => jsonValue(r), (v) => {
    const uid = typeof v === "string" ? v : String(JSON.stringify(v));
    for (const k of [G.dbKey(uid), G.syncKey(uid)]) {
      assert.match(k, /^(cpla_db_v5|cpla_sync_v1):[A-Za-z0-9_-]{1,64}$/);
      assert.notEqual(k, G.LEGACY_DB_KEY);
    }
  }, { seed: SEED, runs: RUNS });
});

test("stableStringify: 키 순서 무관, 중첩, undefined 제외, 배열 순서 유지", () => {
  assert.equal(G.stableStringify({ b: 1, a: 2 }), G.stableStringify({ a: 2, b: 1 }));
  assert.equal(G.stableStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(G.stableStringify({ x: { d: 1, c: [{ z: 1, y: 2 }] }, a: null }), G.stableStringify({ a: null, x: { c: [{ y: 2, z: 1 }], d: 1 } }));
  assert.equal(G.stableStringify({ a: 1, b: undefined }), G.stableStringify({ a: 1 }));
  assert.equal(G.stableStringify({ a: 1, f() {} }), '{"a":1}');
  assert.notEqual(G.stableStringify([1, 2]), G.stableStringify([2, 1]));
  assert.equal(G.stableStringify([1, undefined, { b: 1, a: undefined }]), "[1,null,{\"b\":1}]");
  assert.equal(G.stableStringify(null), "null");
  assert.equal(G.stableStringify(NaN), "null");
  assert.equal(G.stableStringify("한글\"\n"), JSON.stringify("한글\"\n"));
  assert.notEqual(G.stableStringify({ a: 1 }), G.stableStringify({ a: "1" }));
});

function shuffleKeys(r, v) {
  if (Array.isArray(v)) return v.map((x) => shuffleKeys(r, x));
  if (v && typeof v === "object") {
    const keys = Object.keys(v);
    for (let i = keys.length - 1; i > 0; i--) { const k = int(r, 0, i); [keys[i], keys[k]] = [keys[k], keys[i]]; }
    const out = {};
    for (const k of keys) out[k] = shuffleKeys(r, v[k]);
    return out;
  }
  return v;
}
test("stableStringify: 임의 값에서 키 순서를 섞어도 같고, 다시 읽어도 같다", () => {
  forAll("stableStringify", (r) => { const v = jsonValue(r); return { v, w: shuffleKeys(r, v) }; }, ({ v, w }) => {
    const s = G.stableStringify(v);
    assert.equal(G.stableStringify(w), s);
    assert.equal(G.stableStringify(JSON.parse(s)), s);
  }, { seed: SEED, runs: RUNS });
});

const H = [null, "a", "b"];
const FLAGS = [true, false];
const SERVER = [true, false, undefined];

test("decideFirstSync: 설계 §3.4 표의 모든 행(fromServer=true)", () => {
  const rows = [
    ["로컬 없음·클라우드 없음", { localExists: false, cloudExists: false }, "idle"],
    ["로컬 없음·클라우드 있음", { localExists: false, cloudExists: true, cloudHash: "c" }, "adopt_cloud"],
    ["로컬 있음·클라우드 없음", { localExists: true, localHash: "l", baseHash: null, cloudExists: false }, "upload_local"],
    ["같음", { localExists: true, localHash: "x", baseHash: "old", cloudExists: true, cloudHash: "x" }, "in_sync"],
    ["같음, 기준값 없음", { localExists: true, localHash: "x", baseHash: null, cloudExists: true, cloudHash: "x" }, "in_sync"],
    ["이 기기 변경 없음", { localExists: true, localHash: "b", baseHash: "b", cloudExists: true, cloudHash: "c" }, "adopt_cloud"],
    ["클라우드 변경 없음", { localExists: true, localHash: "l", baseHash: "b", cloudExists: true, cloudHash: "b" }, "upload_local"],
    ["양쪽 변경", { localExists: true, localHash: "l", baseHash: "b", cloudExists: true, cloudHash: "c" }, "conflict"],
    ["기준값 없이 서로 다름", { localExists: true, localHash: "l", baseHash: null, cloudExists: true, cloudHash: "c" }, "conflict"],
    ["해시를 모르는 상태끼리는 같다고 보지 않음", { localExists: true, localHash: null, baseHash: null, cloudExists: true, cloudHash: "c" }, "conflict"],
  ];
  for (const [name, input, want] of rows) assert.equal(G.decideFirstSync({ ...input, fromServer: true }), want, name);
});

test("decideFirstSync: fromServer가 true가 아니면 어떤 입력이든 wait_server (캐시·문서 없음 응답 포함)", () => {
  for (const fromServer of [false, undefined, null, "true", 1]) {
    for (const [localExists, cloudExists] of [[false, false], [false, true], [true, false], [true, true]]) {
      assert.equal(G.decideFirstSync({ fromServer, localExists, cloudExists, localHash: "a", baseHash: "a", cloudHash: "a" }), "wait_server");
    }
  }
  assert.equal(G.decideFirstSync(), "wait_server");
  assert.equal(G.decideFirstSync({}), "wait_server");
});

test("decideFirstSync: 입력 전체 조합에서 결과 집합과 안전 관계가 지켜진다", () => {
  let n = 0;
  for (const localExists of FLAGS) for (const cloudExists of FLAGS) for (const fromServer of SERVER)
    for (const localHash of H) for (const baseHash of H) for (const cloudHash of H) {
      const i = { localExists, cloudExists, fromServer, localHash, baseHash, cloudHash };
      const d = G.decideFirstSync(i);
      n++;
      assert.ok(G.FIRST_SYNC_DECISIONS.includes(d), JSON.stringify(i));
      assert.equal(d === "wait_server", fromServer !== true, JSON.stringify(i));
      if (d === "adopt_cloud") assert.ok(i.cloudExists && (!i.localExists || (!G.hasUnsynced(i) && i.localHash === i.baseHash)), "덮어쓰기: " + JSON.stringify(i));
      if (d === "upload_local") assert.ok(i.localExists && (!i.cloudExists || (i.cloudHash != null && i.cloudHash === i.baseHash)), "클라우드 덮어쓰기: " + JSON.stringify(i));
      if (d === "in_sync") assert.ok(i.localExists && i.cloudExists && i.localHash != null && i.localHash === i.cloudHash, JSON.stringify(i));
      if (d === "conflict") assert.ok(i.localExists && i.cloudExists && !(i.localHash != null && i.localHash === i.baseHash) && !(i.cloudHash != null && i.cloudHash === i.baseHash), JSON.stringify(i));
      if (d === "idle") assert.ok(!i.localExists && !i.cloudExists, JSON.stringify(i));
    }
  assert.equal(n, 2 * 2 * 3 * 27);
});

test("decideRemoteChange: pending 쓰기·캐시·변경 없음·같음은 무시, 변경 없으면 adopt, 있으면 conflict", () => {
  const base = { hasPendingWrites: false, fromServer: true, localHash: "b", baseHash: "b", cloudHash: "c" };
  assert.equal(G.decideRemoteChange(base), "adopt_cloud");
  assert.equal(G.decideRemoteChange({ ...base, hasPendingWrites: true }), "ignore", "hasPendingWrites 무시");
  assert.equal(G.decideRemoteChange({ ...base, hasPendingWrites: true, localHash: "l" }), "ignore");
  for (const fromServer of [false, undefined, null]) assert.equal(G.decideRemoteChange({ ...base, fromServer }), "ignore", "fromServer 거짓 무시");
  assert.equal(G.decideRemoteChange({ ...base, cloudHash: "b" }), "ignore", "같음");
  assert.equal(G.decideRemoteChange({ ...base, localHash: "c", baseHash: "b" }), "ignore", "이미 같은 값");
  assert.equal(G.decideRemoteChange({ ...base, cloudHash: null }), "ignore");
  assert.equal(G.decideRemoteChange({ ...base, localHash: "l" }), "conflict", "양쪽 변경");
  assert.equal(G.decideRemoteChange({ ...base, localHash: "l", baseHash: null }), "conflict");
  // 8.2에서 발견·수정: 로컬 데이터가 없는 탭(문서 없음으로 idle이 된 뒤)에 다른 기기의 첫 저장이 오면 충돌이 아니라 채택이다.
  assert.equal(G.decideRemoteChange({ ...base, localHash: null, baseHash: null }), "adopt_cloud");
  assert.equal(G.decideRemoteChange({ ...base, localHash: null, baseHash: "b" }), "adopt_cloud");
  assert.equal(G.decideRemoteChange(), "ignore");
});

test("decideRemoteChange: 입력 전체 조합에서 결과 집합·덮어쓰기 금지·충돌 정당성", () => {
  for (const hasPendingWrites of FLAGS) for (const fromServer of SERVER) for (const localHash of H) for (const baseHash of H) for (const cloudHash of H) {
    const i = { hasPendingWrites, fromServer, localHash, baseHash, cloudHash };
    const d = G.decideRemoteChange(i);
    assert.ok(G.REMOTE_DECISIONS.includes(d), JSON.stringify(i));
    if (hasPendingWrites || fromServer !== true) assert.equal(d, "ignore", JSON.stringify(i));
    if (d === "adopt_cloud") assert.equal(G.hasUnsynced(i), false, "미동기화 변경을 덮어씀: " + JSON.stringify(i));
    // 충돌은 이 기기에 미동기화 변경이 있을 때만 정당하다(없는데 충돌이면 사용자에게 불필요한 선택을 시킨다).
    if (d === "conflict") assert.equal(G.hasUnsynced(i), true, "근거 없는 충돌: " + JSON.stringify(i));
  }
});

test("canUpload: 거부 사유마다 하나씩, 허용 경로, 우선순위", () => {
  const ok = { currentUid: "uidA", syncReadyUid: "uidA", dataScope: "uidA", conflict: false, authGeneration: 3, scopeGeneration: 3 };
  same(G.canUpload(ok), { ok: true, uid: "uidA" });
  const why = (over) => { const r = G.canUpload({ ...ok, ...over }); assert.equal(r.ok, false); assert.equal(r.uid, undefined, "거부일 때 uid를 주지 않는다"); return r.reason; };
  assert.equal(why({ currentUid: null }), "signed_out");
  assert.equal(why({ currentUid: "" }), "signed_out");
  assert.equal(why({ currentUid: undefined }), "signed_out");
  assert.equal(why({ currentUid: "!!!", syncReadyUid: "!!!", dataScope: "local" }), "local_scope", "정리하면 local이 되는 uid");
  assert.equal(why({ dataScope: "local" }), "local_scope");
  assert.equal(why({ dataScope: "uidB" }), "scope_mismatch");
  assert.equal(why({ dataScope: undefined }), "scope_mismatch");
  assert.equal(why({ conflict: true }), "conflict");
  assert.equal(why({ syncReadyUid: null }), "sync_not_ready");
  assert.equal(why({ syncReadyUid: "uidB" }), "sync_not_ready");
  assert.equal(why({ authGeneration: 4 }), "stale_generation");
  assert.equal(why({ scopeGeneration: undefined }), "stale_generation");
  assert.equal(why({ authGeneration: NaN, scopeGeneration: NaN }), "stale_generation");
  assert.equal(G.canUpload().reason, "signed_out");
  // 우선순위: 여러 조건이 겹치면 앞의 사유가 나온다.
  assert.equal(why({ currentUid: null, dataScope: "local", conflict: true }), "signed_out");
  assert.equal(why({ dataScope: "local", conflict: true, syncReadyUid: null }), "local_scope");
  assert.equal(why({ dataScope: "uidB", conflict: true }), "scope_mismatch");
  assert.equal(why({ conflict: true, syncReadyUid: null, authGeneration: 9 }), "conflict");
  assert.equal(why({ syncReadyUid: null, authGeneration: 9 }), "sync_not_ready");
  // 업로드 경로에 쓰는 uid는 정리 전 원래 uid이고, 허용은 범위가 정리값과 같을 때뿐이다.
  same(G.canUpload({ ...ok, currentUid: "a.b", syncReadyUid: "a.b", dataScope: "ab" }), { ok: true, uid: "a.b" });
});

test("canUpload: 입력 전체 조합에서 ok이면 모든 조건이 맞다", () => {
  const uids = [null, "A", "!!!"];
  for (const currentUid of uids) for (const syncReadyUid of uids) for (const dataScope of ["local", "A", "B", undefined])
    for (const conflict of FLAGS) for (const [authGeneration, scopeGeneration] of [[1, 1], [1, 2], [NaN, NaN], [undefined, undefined]]) {
      const i = { currentUid, syncReadyUid, dataScope, conflict, authGeneration, scopeGeneration };
      const r = G.canUpload(i);
      if (!r.ok) continue;
      assert.equal(r.uid, currentUid);
      assert.equal(syncReadyUid, currentUid);
      assert.equal(dataScope, G.scopeId(currentUid));
      assert.notEqual(dataScope, "local");
      assert.equal(conflict, false);
      assert.equal(authGeneration, scopeGeneration);
    }
});

test("hasUnsynced", () => {
  assert.equal(G.hasUnsynced({ localHash: "a", baseHash: "a" }), false);
  assert.equal(G.hasUnsynced({ localHash: "a", baseHash: "b" }), true);
  assert.equal(G.hasUnsynced({ localHash: "a", baseHash: null }), true);
  assert.equal(G.hasUnsynced({ localHash: null, baseHash: "b" }), false, "로컬 데이터가 없으면 거짓");
  assert.equal(G.hasUnsynced({ localHash: null, baseHash: null }), false);
  assert.equal(G.hasUnsynced(), false);
});

test("세대 토큰: 같은 uid 재로그인도 이전 토큰을 무효로 하고, 원본 상태는 바뀌지 않는다", () => {
  const g0 = G.makeGuard();
  same(g0, { uid: null, generation: 0 });
  const g1 = G.nextGeneration(g0, "A");
  const t1 = G.makeToken(g1);
  assert.equal(G.isCurrent(t1, g1), true);
  same(g0, { uid: null, generation: 0 });
  const g2 = G.nextGeneration(g1, "A");
  assert.equal(g2.generation, 2);
  assert.equal(G.isCurrent(t1, g2), false, "같은 uid 재로그인");
  assert.equal(G.isCurrent(t1, G.nextGeneration(g1, "B")), false);
  assert.equal(G.isCurrent(t1, G.nextGeneration(g1, null)), false);
  assert.equal(G.isCurrent(G.makeToken(g2), g2), true);
  assert.equal(G.isCurrent(null, g1), false);
  assert.equal(G.isCurrent(t1, null), false);
  assert.equal(G.isCurrent(G.makeToken(undefined), g1), false);
  assert.equal(G.isCurrent({ uid: "A", generation: 1 }, { uid: "A", generation: 1 }), true);
  assert.equal(G.isCurrent({ uid: "A", generation: 1 }, { uid: "B", generation: 1 }), false, "uid가 다르면 같은 세대여도 무효");
  assert.equal(G.nextGeneration({ uid: "A", generation: "x" }, "B").generation, 1);
  assert.equal(G.nextGeneration(undefined, "B").generation, 1);
});

test("resolveAuthWait: 대기 중, 사용자 확정, 로그아웃 확정, 5000ms 경과 로컬 모드", () => {
  assert.equal(G.AUTH_WAIT_MS, 5000);
  assert.equal(G.resolveAuthWait({ authResult: undefined, elapsedMs: 0 }), "wait");
  assert.equal(G.resolveAuthWait({ authResult: undefined, elapsedMs: 4999 }), "wait");
  assert.equal(G.resolveAuthWait({ authResult: undefined, elapsedMs: 5000 }), "use_local_timeout");
  assert.equal(G.resolveAuthWait({ authResult: undefined, elapsedMs: 60000 }), "use_local_timeout");
  assert.equal(G.resolveAuthWait({ authResult: { uid: "A" }, elapsedMs: 10 }), "use_user");
  assert.equal(G.resolveAuthWait({ authResult: "A", elapsedMs: 9999 }), "use_user");
  assert.equal(G.resolveAuthWait({ authResult: null, elapsedMs: 0 }), "use_user", "로그아웃 확정");
  assert.equal(G.resolveAuthWait({ elapsedMs: undefined }), "wait");
  assert.equal(G.resolveAuthWait({}), "wait");
  assert.equal(G.resolveAuthWait(), "wait");
});

test("decideLateAuth: 로컬 데이터 유무와 무관하게 범위 전환뿐이다(이전 결과 없음)", () => {
  for (const openedAsLocal of [true, false, undefined]) for (const localHasData of [true, false, undefined]) {
    const d = G.decideLateAuth({ openedAsLocal, localHasData });
    assert.ok(G.LATE_AUTH_DECISIONS.includes(d));
    assert.equal(d, openedAsLocal ? "switch_scope" : "none");
  }
  assert.equal(G.decideLateAuth(), "none");
});

test("결과 집합은 고정 목록이고 얼려 있으며, 삭제·이전 동작이 없다", () => {
  same([...G.FIRST_SYNC_DECISIONS], ["idle", "adopt_cloud", "upload_local", "in_sync", "conflict", "wait_server"]);
  same([...G.REMOTE_DECISIONS], ["ignore", "adopt_cloud", "conflict"]);
  same([...G.AUTH_WAIT_DECISIONS], ["wait", "use_user", "use_local_timeout"]);
  same([...G.LATE_AUTH_DECISIONS], ["none", "switch_scope"]);
  for (const k of ["FIRST_SYNC_DECISIONS", "REMOTE_DECISIONS", "AUTH_WAIT_DECISIONS", "LATE_AUTH_DECISIONS"]) {
    assert.ok(Object.isFrozen(G[k]), k);
    for (const d of G[k]) assert.doesNotMatch(d, /delete|remove|migrat|move|transfer|copy|clear|import|reset/i, d);
  }
  for (const k of Object.keys(G)) assert.doesNotMatch(k, /delete|remove|migrat|move|transfer|clear/i, "공개 이름: " + k);
});

test("모듈은 DOM·저장소·Firebase·네트워크를 참조하지 않는다(주석 제외 소스 확인)", () => {
  const src = readFileSync(new URL("../js/account-guard.js", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(src, /\b(localStorage|sessionStorage|indexedDB|document|firebase|fetch|XMLHttpRequest|crypto|Date|Math\.random)\b/);
});

// ───────────────────────── 모형: 로컬 저장소·클라우드·탭 ─────────────────────────

const sha = (s) => createHash("sha256").update(s).digest("hex");
const hashOf = (db) => (db == null ? null : sha(G.stableStringify(db)));
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const LEGACY_RAW = JSON.stringify({ owner: "legacy", items: ["old"] }); // nomusa_db_v4: 소유자 불명 데이터
const OUTCOMES = ["ok", "ok", "ok", "lost", "fail", "too_large"];
const Y = { ok: 0, lost: 0.55, fail: 0.7, too_large: 0.95 }; // OUTCOMES 인덱스로 이어지는 y 값
const BUDGET = { first: new Set(), remote: new Set(), late: new Set(), wait: new Set() };

class World {
  constructor(opts) {
    const o = opts || {};
    this.serverCompare = o.serverCompare !== false; // false: 계약 C1을 지키지 않는 서버(음성 대조용)
    this.ls = new Map(); // 탭이 공유하는 로컬 저장소
    this.cloud = new Map(); // uid -> 앱 DB
    this.cloudPrev = new Map(); // 직전 값(캐시 응답용)
    this.history = new Map(); // uid -> 클라우드에 있었던 적 있는 해시 집합
    this.rev = 0;
    this.uploads = [];
    this.cloudWrites = [];
    this.decisions = [];
    this.stats = {};
    this.keysSeen = new Set([G.LEGACY_DB_KEY]);
    this.ls.set(G.LEGACY_DB_KEY, LEGACY_RAW);
  }
  count(k) { this.stats[k] = (this.stats[k] || 0) + 1; }
  getDb(scope) { const raw = this.ls.get(G.dbKey(scope)); return raw == null ? null : JSON.parse(raw); }
  setDb(scope, db) {
    assert.ok(db && db.owner === G.scopeId(scope), "다른 범위 데이터를 " + G.dbKey(scope) + "에 쓰려 함(owner=" + (db && db.owner) + ")");
    this.ls.set(G.dbKey(scope), JSON.stringify(db));
    this.keysSeen.add(G.dbKey(scope));
  }
  getBase(uid) { const raw = this.ls.get(G.syncKey(uid)); return raw == null ? null : JSON.parse(raw).baseHash; }
  setBase(uid, hash) { this.ls.set(G.syncKey(uid), JSON.stringify({ baseHash: hash })); this.keysSeen.add(G.syncKey(uid)); }
  cloudSet(uid, db, why) {
    this.cloudPrev.set(uid, this.cloud.get(uid) || null);
    this.cloud.set(uid, clone(db));
    if (!this.history.has(uid)) this.history.set(uid, new Set());
    this.history.get(uid).add(hashOf(db));
    this.cloudWrites.push({ uid, owner: db.owner, why });
  }
  cloudHashOf(uid) { return this.cloud.has(uid) ? hashOf(this.cloud.get(uid)) : null; }
  /** 계약 C1: 서버가 문서의 현재 해시와 보낸 쪽의 baseHash를 원자적으로 비교한다(null = 문서가 없어야 한다). */
  serverWrite(uid, expectedBase, payload) {
    if (this.serverCompare && this.cloudHashOf(uid) !== expectedBase) return "base_mismatch";
    this.cloudSet(uid, payload, "upload");
    return "applied";
  }
  /** 다른 기기가 같은 계정 문서를 바꾼다. */
  otherDevice(uid) {
    const old = this.cloud.get(uid);
    this.cloudSet(uid, { owner: G.scopeId(uid), rev: (old ? old.rev : 0) + 1, items: [...(old ? old.items : []), "o" + ++this.rev] }, "other");
  }
}

class Tab {
  constructor(world, name, opts) {
    this.w = world;
    this.name = name;
    this.unsafe = !!(opts && opts.noTokenCheck); // true: 세대 확인을 생략하는 잘못된 구현(음성 대조용)
    this.guard = G.makeGuard();
    this.phase = "waiting"; // waiting → ready | local_timeout → ready
    this.elapsed = 0;
    this.authResult = undefined;
    this.memScope = null;
    this.mem = null;
    this.scopeGen = NaN;
    this.pendingLoad = false;
    this.syncReadyUid = null;
    this.firstSyncDone = false;
    this.conflict = false;
    this.base = null;
    this.seq = 0;
    this.confirmedSeq = 0;
    this.inbox = [];
    this.inflight = [];
    this.timers = [];
    this.y = 0;
  }
  cur(token) { return this.unsafe || G.isCurrent(token, this.guard); }
  unsynced() { return G.hasUnsynced({ localHash: hashOf(this.mem), baseHash: this.base }); }

  tick(ms) {
    this.elapsed += ms;
    if (this.phase !== "waiting") return;
    const d = G.resolveAuthWait({ authResult: this.authResult, elapsedMs: this.elapsed });
    BUDGET.wait.add(d);
    assert.ok(G.AUTH_WAIT_DECISIONS.includes(d));
    if (d === "use_local_timeout") {
      this.phase = "local_timeout";
      this.guard = G.nextGeneration(this.guard, null);
      this.pendingLoad = true;
      this.loadScope();
      this.w.count("localTimeout");
    }
  }
  /** onAuthStateChanged: 세대만 올리고 상태를 되돌린다. 메모리 데이터 교체는 loadScope(별도 시점)에서 한다. */
  authChanged(uid) {
    if (this.phase === "waiting") {
      this.authResult = uid;
      assert.equal(G.resolveAuthWait({ authResult: this.authResult, elapsedMs: this.elapsed }), "use_user");
      this.phase = "ready";
    } else if (this.phase === "local_timeout") {
      const d = G.decideLateAuth({ openedAsLocal: true, localHasData: this.mem != null });
      BUDGET.late.add(d);
      assert.equal(d, "switch_scope");
      this.phase = "ready";
      this.w.count("lateAuth");
    }
    this.guard = G.nextGeneration(this.guard, uid);
    this.firstSyncDone = false;
    this.syncReadyUid = null;
    this.conflict = false;
    this.base = null;
    this.pendingLoad = true;
  }
  /** 기본값 + 새 범위 데이터로 교체. 구키·다른 범위는 읽지 않는다. */
  loadScope() {
    if (!this.pendingLoad) return;
    this.pendingLoad = false;
    this.memScope = G.scopeId(this.guard.uid);
    this.mem = this.w.getDb(this.memScope);
    this.scopeGen = this.guard.generation;
    this.base = this.guard.uid ? this.w.getBase(this.guard.uid) : null;
    this.firstSyncDone = false;
    this.syncReadyUid = null;
    this.conflict = false;
  }
  /** 사용자 저장: 계약 C3 — 메모리 데이터의 범위 키에 쓴다. scheduled=true면 업로드는 예약 타이머가 한다. */
  save(scheduled) {
    if (this.memScope == null) return;
    const n = ++this.w.rev;
    this.mem = this.mem
      ? { ...this.mem, rev: this.mem.rev + 1, items: [...this.mem.items, "s" + n] }
      : { owner: this.memScope, rev: 1, items: ["s" + n] };
    this.w.setDb(this.memScope, this.mem);
    if (scheduled) this.timers.push(G.makeToken(this.guard));
    else this.tryUpload();
  }
  fireTimer(i) {
    const token = this.timers.splice(i, 1)[0];
    if (!this.cur(token)) { this.w.count("timerDropped"); return "dropped"; } // 저장 직전 확인
    return this.tryUpload();
  }
  tryUpload() {
    const r = G.canUpload({
      currentUid: this.guard.uid, syncReadyUid: this.syncReadyUid, dataScope: this.memScope,
      conflict: this.conflict, authGeneration: this.guard.generation, scopeGeneration: this.scopeGen,
    });
    this.w.count("canUpload:" + (r.ok ? "ok" : r.reason));
    if (!r.ok) return r.reason;
    if (!this.mem) return "no_data";
    if (!this.unsynced()) return "in_sync";
    const payload = clone(this.mem);
    const seq = ++this.seq;
    this.w.uploads.push({ tab: this.name, targetUid: r.uid, loginUid: this.guard.uid, dataScope: this.memScope, owner: payload.owner });
    const planned = OUTCOMES[Math.floor(this.y * OUTCOMES.length)];
    let result;
    if (planned === "fail" || planned === "too_large") result = planned; // 서버에 닿지 않음
    else {
      const s = this.w.serverWrite(r.uid, this.base, payload);
      result = s === "applied" ? (planned === "ok" ? "ok" : "lost") : "base_mismatch";
    }
    this.inflight.push({ token: G.makeToken(this.guard), seq, uid: r.uid, hash: hashOf(payload), result });
    return "sent";
  }
  respond(i) {
    const it = this.inflight.splice(i, 1)[0];
    if (!this.cur(it.token)) { this.w.count("responseDropped"); return "dropped"; } // 응답 반영 직전 확인
    if (it.result === "base_mismatch") { this.conflict = true; this.firstSyncDone = false; this.w.count("baseMismatch"); return "conflict"; }
    if (it.result === "ok" && it.seq > this.confirmedSeq) {
      this.confirmedSeq = it.seq;
      this.base = it.hash;
      this.w.setBase(it.uid, it.hash);
    }
    return it.result;
  }
  issueSnapshot(kind) {
    const uid = this.guard.uid;
    if (!uid || this.pendingLoad || this.phase === "waiting") return;
    const doc = kind === "cache" ? this.w.cloudPrev.get(uid) || null : this.w.cloud.get(uid) || null;
    this.inbox.push({ token: G.makeToken(this.guard), uid, doc: clone(doc), fromServer: kind !== "cache", hasPendingWrites: kind === "pending" });
  }
  deliver(i) {
    const msg = this.inbox.splice(i, 1)[0];
    if (!this.cur(msg.token)) { this.w.count("snapshotDropped"); return "dropped"; }
    return this.onSnapshot(msg);
  }
  syncNow(kind) { this.issueSnapshot(kind || "server"); return this.inbox.length ? this.deliver(this.inbox.length - 1) : "no_subscription"; }

  ready() { this.firstSyncDone = true; this.syncReadyUid = this.guard.uid; this.conflict = false; }
  adopt(msg, cloudHash) {
    assert.ok(!this.unsynced(), "미동기화 변경이 있는데 adopt_cloud");
    assert.equal(msg.uid, this.guard.uid);
    // 덮어쓰는 로컬 값은 클라우드에 있던 적이 있어야 한다(= 이 기기에서만 존재하던 데이터가 아니다).
    if (this.mem) assert.ok(this.w.history.get(msg.uid) && this.w.history.get(msg.uid).has(hashOf(this.mem)), "클라우드에 없던 로컬 데이터를 덮어씀");
    this.mem = clone(msg.doc);
    this.w.setDb(this.memScope, this.mem);
    this.base = cloudHash;
    this.w.setBase(this.guard.uid, cloudHash);
  }
  onSnapshot(msg) {
    const localHash = hashOf(this.mem);
    const cloudHash = hashOf(msg.doc);
    const unsynced = this.unsynced();
    if (!this.firstSyncDone) {
      const d = G.decideFirstSync({
        localExists: this.mem != null, localHash, baseHash: this.base, cloudExists: msg.doc != null, cloudHash,
        fromServer: msg.fromServer && !msg.hasPendingWrites, // 계약 C2
      });
      BUDGET.first.add(d);
      this.w.decisions.push({ kind: "first", d, unsynced });
      this.w.count("first:" + d);
      assert.ok(G.FIRST_SYNC_DECISIONS.includes(d));
      if (d === "adopt_cloud") assert.equal(unsynced, false, "adopt_cloud 시점에 미동기화 변경이 있음");
      if (d === "conflict") assert.equal(unsynced, true, "근거 없는 충돌");
      if (d === "wait_server") return d;
      if (d === "conflict") { this.conflict = true; this.firstSyncDone = false; return d; }
      if (d === "adopt_cloud") this.adopt(msg, cloudHash);
      if (d === "in_sync") { this.base = cloudHash; this.w.setBase(this.guard.uid, cloudHash); }
      this.ready();
      if (d === "upload_local") this.tryUpload();
      return d;
    }
    const d = G.decideRemoteChange({ hasPendingWrites: msg.hasPendingWrites, fromServer: msg.fromServer, localHash, baseHash: this.base, cloudHash });
    BUDGET.remote.add(d);
    this.w.decisions.push({ kind: "remote", d, unsynced });
    this.w.count("remote:" + d);
    assert.ok(G.REMOTE_DECISIONS.includes(d));
    if (d === "adopt_cloud") { assert.equal(unsynced, false, "adopt_cloud 시점에 미동기화 변경이 있음"); this.adopt(msg, cloudHash); }
    else if (d === "conflict") { assert.equal(unsynced, true, "근거 없는 충돌"); this.conflict = true; this.firstSyncDone = false; }
    else if (msg.fromServer && !msg.hasPendingWrites && cloudHash != null && cloudHash === localHash) { this.base = cloudHash; this.w.setBase(this.guard.uid, cloudHash); }
    return d;
  }
}

function login(t, uid) { t.authChanged(uid); t.loadScope(); }
const nth = (list, x) => Math.min(list.length - 1, Math.floor(x * list.length));

function checkAll(w, tabs) {
  for (const t of tabs) if (t.mem) assert.equal(t.mem.owner, t.memScope, t.name + " 메모리에 다른 범위 데이터");
  assert.equal(w.ls.get(G.LEGACY_DB_KEY), LEGACY_RAW, "구키 nomusa_db_v4가 바뀜(읽기 전용이어야 함)");
  for (const k of w.keysSeen) assert.ok(w.ls.has(k), "삭제됨: " + k);
  for (const [k, raw] of w.ls) {
    if (k.startsWith(G.DB_KEY_PREFIX)) assert.equal(JSON.parse(raw).owner, k.slice(G.DB_KEY_PREFIX.length), "다른 범위 데이터가 " + k + "에 있음");
  }
  for (const [uid, doc] of w.cloud) assert.equal(doc.owner, G.scopeId(uid), "다른 범위 데이터가 users/" + uid + "에 있음");
  for (const u of w.uploads) {
    assert.equal(u.targetUid, u.loginUid, "업로드 대상 uid ≠ 보낸 시점 로그인 uid");
    assert.equal(G.scopeId(u.targetUid), u.dataScope, "업로드 대상 uid ≠ 데이터 범위");
    assert.equal(u.owner, u.dataScope, "데이터 소유 범위 ≠ 업로드 범위");
    assert.notEqual(u.dataScope, "local", "local 범위 업로드");
  }
  for (const c of w.cloudWrites) {
    assert.notEqual(c.owner, "local", "local 데이터가 클라우드에 기록됨");
    assert.notEqual(c.owner, "legacy", "구키 데이터가 클라우드에 기록됨");
    assert.equal(c.owner, G.scopeId(c.uid));
  }
  for (const x of w.decisions) if (x.d === "adopt_cloud") assert.equal(x.unsynced, false, "adopt_cloud가 미동기화 변경 위에서 나옴");
  // 2B planResave: 동기화 전·계정 불일치·인증 전에는 저장하지 않는다.
  for (const t of tabs) for (const sessionUid of [null, "A", "B"]) {
    const uid = t.guard.uid;
    const plan = S.planResave({ uid, authChecked: t.phase !== "waiting", sessionUid, isFirstSyncDone: t.firstSyncDone, history: [], recordId: 1 });
    if (plan.action === "save") {
      assert.notEqual(t.phase, "waiting");
      assert.equal(sessionUid, uid, "다른 계정 결과를 저장");
      if (uid) assert.ok(t.firstSyncDone && !t.conflict && !t.pendingLoad && t.syncReadyUid === uid, "동기화 전 저장 허용");
    }
  }
}

function step(w, tabs, e) {
  const t = tabs[e.tab];
  t.y = e.y;
  switch (e.t) {
    case "tick": t.tick(e.ms); break;
    case "auth": t.authChanged(e.uid); break;
    case "load": t.loadScope(); break;
    case "login": login(t, e.uid); break;
    case "save": t.save(false); break;
    case "saveLater": t.save(true); break;
    case "timer": if (t.timers.length) t.fireTimer(nth(t.timers, e.x)); break;
    case "snap": t.issueSnapshot(e.kind); break;
    case "syncNow": t.syncNow(e.kind); break;
    case "deliver": if (t.inbox.length) t.deliver(nth(t.inbox, e.x)); break;
    case "respond": if (t.inflight.length) t.respond(nth(t.inflight, e.x)); break;
    case "other": w.otherDevice(e.uid); break;
    case "online": t.tryUpload(); break;
    default: throw new Error("알 수 없는 사건 " + e.t);
  }
}

const label = (e) => e.t + "(" + e.tab + (e.uid !== undefined ? "," + e.uid : "") + (e.kind ? "," + e.kind : "") + (e.ms !== undefined ? "," + e.ms : "") + ")";
function runEvents(events, opts) {
  const w = new World(opts);
  const tabs = [new Tab(w, "T0", opts), new Tab(w, "T1", opts)];
  const trace = [];
  try {
    for (const e of events) { trace.push(label(e)); step(w, tabs, e); checkAll(w, tabs); }
  } catch (err) {
    err.message += "\n  사건열: " + trace.join(" → ");
    throw err;
  }
  return w;
}

const WEIGHTS = [["tick", 3], ["auth", 4], ["load", 5], ["login", 4], ["save", 6], ["saveLater", 3], ["timer", 3], ["snap", 4], ["syncNow", 6], ["deliver", 5], ["respond", 5], ["other", 3], ["online", 2]];
function genEvents(r) {
  const bag = WEIGHTS.flatMap(([t, n]) => Array(n).fill(t));
  const one = (t) => ({
    t, tab: r() < 0.7 ? 0 : 1, x: r(), y: r(), ms: pick(r, [0, 1000, 2500, 5000, 6000]),
    uid: pick(r, ["A", "A", "B", "B", null]), kind: pick(r, ["server", "server", "cache", "pending"]),
  });
  // 다른 기기가 쓰는 문서는 로그인 계정의 것뿐이다(local은 클라우드 문서가 없다).
  const fix = (e) => (e.t === "other" && e.uid == null ? { ...e, uid: "A" } : e);
  const out = [];
  // 인증 대기를 건너뛰는 시작이 많아야 업로드·수신 경로까지 간다. 나머지는 대기·시간 초과 경로를 탄다.
  if (r() < 0.6) out.push({ ...one("login"), tab: 0 });
  for (let n = int(r, 5, 60); n > 0; n--) out.push(fix(one(pick(r, bag))));
  return out;
}

// ───────────────────────── 2. Property 17 ─────────────────────────

// Feature: study-library-phase2-1, Property 17: 계정 범위 분리와 로컬 데이터 비이전
test("Property 17: 로그인 A·B·로그아웃·저장·수신·업로드·인증 지연을 섞어도 범위 분리와 비이전이 지켜진다", () => {
  const total = {};
  const runs = forAll("Property 17", genEvents, (events) => {
    const w = runEvents(events);
    for (const [k, v] of Object.entries(w.stats)) total[k] = (total[k] || 0) + v;
  }, { seed: SEED, runs: RUNS });
  assert.ok(runs >= 100);
  console.log("[phase2-1-account] Property 17 도달 횟수:\n  " + Object.entries(total).sort().map(([k, v]) => k + "=" + v).join("\n  "));
  // 속성이 비어 있지 않은지(각 경로가 실제로 실행됐는지) 확인한다. PROP_RUNS가 작으면 건너뛴다.
  if (RUNS >= 100) {
    for (const k of ["first:idle", "first:adopt_cloud", "first:upload_local", "first:in_sync", "first:conflict", "first:wait_server",
      "remote:ignore", "remote:adopt_cloud", "remote:conflict", "canUpload:ok", "canUpload:signed_out", "canUpload:conflict",
      // stale_generation은 모형에서 도달하지 않는다: 인증 변경이 syncReadyUid를 먼저 비우므로 sync_not_ready가 앞선다(이중 방어). 단위 테스트가 확인한다.
      "canUpload:sync_not_ready", "canUpload:scope_mismatch", "responseDropped", "snapshotDropped",
      "timerDropped", "baseMismatch", "localTimeout", "lateAuth"]) assert.ok(total[k] > 0, "도달하지 못한 경로: " + k + " " + JSON.stringify(total));
  }
  same([...BUDGET.first].sort(), [...G.FIRST_SYNC_DECISIONS].sort());
  same([...BUDGET.remote].sort(), [...G.REMOTE_DECISIONS].sort());
  same([...BUDGET.late], ["switch_scope"]);
  for (const d of BUDGET.wait) assert.ok(G.AUTH_WAIT_DECISIONS.includes(d));
});

// ───────────────────────── 3. 계정 전환 중 비동기 응답 ─────────────────────────

const SWITCHES = [
  ["다른 계정 B", (t) => login(t, "B")],
  ["같은 uid A 재로그인", (t) => login(t, "A")],
  ["로그아웃", (t) => login(t, null)],
  ["전환 중(인증 변경~데이터 교체 사이)", (t) => t.authChanged("B")],
];

test("업로드 응답: 계정이 바뀐 뒤(같은 uid 재로그인 포함) 도착하면 baseHash·상태를 바꾸지 않는다", () => {
  for (const [name, doSwitch] of SWITCHES) {
    const w = new World();
    const t = new Tab(w, "T0");
    login(t, "A");
    t.syncNow();
    t.y = Y.ok;
    assert.equal(t.save(false), undefined);
    assert.equal(t.inflight.length, 1, name);
    doSwitch(t);
    const before = { base: t.base, firstSyncDone: t.firstSyncDone, conflict: t.conflict, confirmed: t.confirmedSeq, mem: JSON.stringify(t.mem), ls: JSON.stringify([...w.ls]) };
    assert.equal(t.respond(0), "dropped", name);
    const after = { base: t.base, firstSyncDone: t.firstSyncDone, conflict: t.conflict, confirmed: t.confirmedSeq, mem: JSON.stringify(t.mem), ls: JSON.stringify([...w.ls]) };
    same(after, before, name + ": 이전 계정 응답이 상태를 바꿈");
    assert.equal(t.base, null, name);
    assert.equal(w.ls.has(G.syncKey("A")), false, name + ": 이전 계정 응답이 기준값을 저장함");
  }
});

test("업로드 응답: 같은 uid 재로그인 뒤 오래된 응답이 최신 baseHash를 되돌리지 않는다", () => {
  const w = new World();
  const t = new Tab(w, "T0");
  login(t, "A"); t.syncNow();
  t.y = Y.ok; t.save(false); t.respond(0); // base = H1
  t.save(false); // 두 번째 업로드(응답 대기): H2
  const staleHash = t.inflight[0].hash;
  login(t, "A");
  t.syncNow(); // 서버에 H2가 있고 로컬도 H2 → in_sync
  assert.equal(t.base, staleHash);
  w.otherDevice("A");
  t.syncNow(); // 이 기기 변경 없음 → 다른 기기 값 채택
  const latest = t.base;
  assert.notEqual(latest, staleHash);
  assert.equal(t.respond(0), "dropped");
  assert.equal(t.base, latest, "오래된 응답이 baseHash를 되돌림");
  assert.equal(JSON.parse(w.ls.get(G.syncKey("A"))).baseHash, latest);
});

test("수신 응답: 계정이 바뀐 뒤 도착하면 메모리·저장소·판단 기록에 반영되지 않는다", () => {
  for (const [name, doSwitch] of SWITCHES) {
    const w = new World();
    const t = new Tab(w, "T0");
    login(t, "A"); t.syncNow();
    w.otherDevice("A");
    t.issueSnapshot("server");
    assert.equal(t.inbox.length, 1);
    doSwitch(t);
    const before = JSON.stringify({ mem: t.mem, base: t.base, ls: [...w.ls], decisions: w.decisions, ready: t.firstSyncDone, conflict: t.conflict });
    assert.equal(t.deliver(0), "dropped", name);
    assert.equal(JSON.stringify({ mem: t.mem, base: t.base, ls: [...w.ls], decisions: w.decisions, ready: t.firstSyncDone, conflict: t.conflict }), before, name);
    assert.notEqual(t.memScope && t.mem && t.mem.owner, "A", name + ": A 데이터가 새 범위 메모리에 나타남");
  }
});

test("예약 저장 타이머: 계정이 바뀐 뒤 발동하면 업로드하지 않는다(저장 직전 확인). 현재 계정이면 업로드한다", () => {
  for (const [name, doSwitch] of SWITCHES) {
    const w = new World();
    const t = new Tab(w, "T0");
    login(t, "A"); t.syncNow();
    t.save(true);
    assert.equal(t.timers.length, 1);
    doSwitch(t);
    if (name.startsWith("전환")) t.loadScope(); // 아래 B 쪽 상황을 만들기 위해 데이터를 교체해 둔다
    // B(또는 같은 A)가 첫 수신까지 끝나고 업로드할 미동기화 변경이 있는 상태
    if (t.guard.uid) { t.syncNow(); t.y = Y.fail; t.save(false); }
    const n = w.uploads.length;
    assert.equal(t.fireTimer(0), "dropped", name);
    assert.equal(w.uploads.length, n, name + ": 이전 타이머가 업로드를 일으킴");
  }
  const w = new World();
  const t = new Tab(w, "T0");
  login(t, "A"); t.syncNow();
  t.save(true);
  assert.equal(t.fireTimer(0), "sent", "현재 계정의 타이머는 업로드한다");
  assert.equal(w.uploads.length, 1);
});

test("세대 확인을 생략하면 같은 시나리오가 실패한다(테스트가 위반을 잡는지 확인)", () => {
  const w = new World();
  const t = new Tab(w, "T0", { noTokenCheck: true });
  login(t, "A"); t.syncNow();
  t.y = Y.ok; t.save(false);
  login(t, "B");
  t.respond(0);
  assert.notEqual(t.base, null, "확인 없이 응답을 반영하면 B 탭의 baseHash가 A의 값으로 오염된다");

  const w2 = new World();
  const t2 = new Tab(w2, "T0", { noTokenCheck: true });
  login(t2, "A"); t2.syncNow(); t2.save(true);
  login(t2, "B"); t2.syncNow(); t2.y = Y.fail; t2.save(false);
  const n = w2.uploads.length;
  t2.fireTimer(0);
  assert.equal(w2.uploads.length, n + 1, "확인 없이 타이머를 처리하면 A의 예약이 B 업로드를 일으킨다");
});

test("범위 전환 중 저장은 메모리 데이터의 범위 키에 쓴다 [8.3 계약 C3]", () => {
  const w = new World();
  const t = new Tab(w, "T0");
  login(t, "A"); t.syncNow();
  t.authChanged(null); // 로그아웃 직후, 아직 메모리는 A 데이터
  t.save(false);
  assert.equal(JSON.parse(w.ls.get(G.dbKey("A"))).owner, "A");
  assert.equal(w.ls.has(G.dbKey(null)), false, "A 데이터가 local 키에 쓰임");
  assert.equal(w.uploads.length, 0, "signed_out 상태 업로드");
  t.loadScope();
  assert.equal(t.mem, null, "local 범위에는 A 데이터가 없다");
});

// ───────────────────────── 4. 인증 지연·실패 ─────────────────────────

test("인증 지연: 5000ms 전에는 데이터를 열지 않고, 5000ms에 로컬 모드로 연다", () => {
  const w = new World();
  const t = new Tab(w, "T0");
  t.tick(4999);
  assert.equal(t.phase, "waiting");
  assert.equal(t.memScope, null);
  assert.equal(t.save(false), undefined);
  assert.equal(w.ls.size, 1, "대기 중 저장 없음(구키만 있음)");
  t.tick(1);
  assert.equal(t.phase, "local_timeout");
  assert.equal(t.memScope, "local");
});

test("인증 모듈 로드 실패(결과가 오지 않음): 5초 뒤 로컬 모드이고 어떤 경우에도 업로드·수신이 없다", () => {
  const w = new World();
  const t = new Tab(w, "T0");
  for (let i = 0; i < 4; i++) t.tick(1250); // 합계 5000ms
  assert.equal(t.phase, "local_timeout");
  t.save(false); t.save(true); t.fireTimer(0); t.tryUpload(); t.issueSnapshot("server");
  assert.equal(t.inbox.length, 0);
  assert.equal(w.uploads.length, 0);
  assert.equal(w.cloud.size, 0);
  assert.equal(JSON.parse(w.ls.get(G.dbKey("local"))).owner, "local");
  assert.equal(w.ls.has(G.syncKey(null)), false);
});

test("인증 결과(로그인·로그아웃)가 5초 안에 오면 로컬 모드를 거치지 않는다", () => {
  for (const uid of ["A", null]) {
    const w = new World();
    const t = new Tab(w, "T0");
    t.tick(4000);
    login(t, uid);
    assert.equal(t.phase, "ready");
    assert.equal(t.memScope, G.scopeId(uid));
    assert.equal(w.stats.lateAuth, undefined);
    t.tick(10000);
    assert.equal(t.phase, "ready", "결과가 온 뒤에는 시간이 지나도 로컬 모드로 바뀌지 않는다");
  }
});

test("늦은 로그인: 로컬 모드에서 만든 데이터는 계정으로 옮겨지거나 올라가지 않는다", () => {
  const w = new World();
  const t = new Tab(w, "T0");
  t.tick(5000);
  t.save(false);
  const localRaw = w.ls.get(G.dbKey("local"));
  assert.ok(localRaw);
  login(t, "A"); // 늦은 인증
  assert.equal(w.stats.lateAuth, 1);
  assert.equal(t.mem, null, "A 범위는 비어 있다(local 데이터가 따라오지 않음)");
  assert.equal(t.syncNow(), "idle", "A 문서 없음 → 아무것도 올리지 않는다");
  assert.equal(w.uploads.length, 0);
  assert.equal(w.cloud.size, 0);
  assert.equal(w.ls.get(G.dbKey("local")), localRaw, "local 데이터는 그대로 남는다");
  assert.equal(w.ls.has(G.dbKey("A")), false);
  // A에서 저장하면 A 데이터만 올라간다.
  t.y = Y.ok; t.save(false);
  assert.equal(w.uploads.length, 1);
  assert.equal(w.cloud.get("A").owner, "A");
  assert.equal(w.ls.get(G.dbKey("local")), localRaw);
  // 로그아웃하면 local 데이터가 다시 보이고, A 데이터는 보이지 않는다.
  login(t, null);
  assert.equal(t.mem.owner, "local");
});

test("늦은 로그인: 클라우드에 문서가 있으면 채택하되 local 데이터는 건드리지 않는다", () => {
  const w = new World();
  const t = new Tab(w, "T0");
  w.otherDevice("A");
  t.tick(6000); t.save(false);
  const localRaw = w.ls.get(G.dbKey("local"));
  login(t, "A");
  assert.equal(t.syncNow(), "adopt_cloud");
  assert.equal(t.mem.owner, "A");
  assert.equal(w.ls.get(G.dbKey("local")), localRaw);
  assert.equal(w.uploads.length, 0);
});

test("늦은 인증이 로그아웃으로 확정돼도 local 모드 데이터가 유지된다", () => {
  const w = new World();
  const t = new Tab(w, "T0");
  t.tick(5000); t.save(false);
  login(t, null);
  assert.equal(t.mem.owner, "local");
  assert.equal(t.mem.items.length, 1);
  assert.equal(w.uploads.length, 0);
});

// ───────────────────────── 5. 충돌·미동기화 데이터 보존 ─────────────────────────

/** A가 클라우드 C0를 채택한 뒤 업로드 실패로 이 기기 변경 L1이 남은 상태 */
function unsyncedA(outcome) {
  const w = new World();
  const t = new Tab(w, "T0");
  w.otherDevice("A");
  login(t, "A");
  assert.equal(t.syncNow(), "adopt_cloud");
  t.y = Y[outcome || "fail"];
  t.save(false);
  return { w, t };
}

test("양쪽 변경: 다른 기기 변경을 수신하면 conflict이고 이 기기 데이터·클라우드 모두 그대로다", () => {
  const { w, t } = unsyncedA("fail");
  assert.equal(t.unsynced(), true);
  const local = JSON.stringify(t.mem);
  w.otherDevice("A");
  const cloud = JSON.stringify(w.cloud.get("A"));
  const uploads = w.uploads.length;
  assert.equal(t.syncNow(), "conflict");
  assert.equal(t.conflict, true);
  assert.equal(t.firstSyncDone, false);
  assert.equal(JSON.stringify(t.mem), local, "이 기기 변경이 덮어써짐");
  assert.equal(w.ls.get(G.dbKey("A")), local);
  assert.equal(JSON.stringify(w.cloud.get("A")), cloud, "클라우드가 덮어써짐");
  // 충돌 중에는 저장해도 업로드하지 않는다.
  t.save(false);
  assert.equal(t.tryUpload(), "conflict");
  assert.equal(w.uploads.length, uploads);
  // 다시 로그인해도(첫 수신 판단) 충돌이다.
  login(t, "A");
  assert.equal(t.syncNow(), "conflict");
  assert.equal(w.uploads.length, uploads);
});

test("업로드 실패·용량 초과: 미동기화 해시가 유지되고 데이터가 보존되며, 재시도 성공 뒤 해소된다", () => {
  for (const outcome of ["fail", "too_large", "lost"]) {
    const { w, t } = unsyncedA(outcome);
    const baseBefore = t.base;
    const local = w.ls.get(G.dbKey("A"));
    assert.equal(t.respond(0), outcome);
    assert.equal(t.base, baseBefore, outcome + ": 실패 응답이 기준값을 바꿈");
    assert.equal(t.unsynced(), true, outcome);
    assert.equal(w.ls.get(G.dbKey("A")), local);
    if (outcome === "lost") {
      // 서버에는 반영됐다. 다음 서버 수신에서 같은 값으로 확인돼 해소된다.
      assert.equal(t.syncNow(), "ignore");
      assert.equal(t.unsynced(), false);
      continue;
    }
    t.y = Y.ok;
    assert.equal(t.tryUpload(), "sent");
    t.respond(0);
    assert.equal(t.unsynced(), false, outcome + ": 재시도 후에도 미동기화");
    assert.equal(hashOf(w.cloud.get("A")), t.base);
  }
});

test("캐시 응답은 최신으로 보지 않는다: 문서가 없다는 캐시 응답으로 업로드하지 않고, 서버 응답에서 충돌을 찾는다", () => {
  const w = new World();
  const t = new Tab(w, "T0");
  login(t, "A");
  t.y = Y.fail; t.save(false); // 로컬에만 있는 A 데이터(기준값 없음)
  w.otherDevice("A");
  w.cloudPrev.set("A", null); // 캐시는 "문서 없음"
  assert.equal(t.syncNow("cache"), "wait_server");
  assert.equal(t.firstSyncDone, false);
  assert.equal(t.tryUpload(), "sync_not_ready");
  assert.equal(w.cloudWrites.filter((c) => c.why === "upload").length, 0);
  assert.equal(t.syncNow("pending"), "wait_server", "pending 쓰기 응답으로 첫 수신 판단을 하지 않는다 [계약 C2]");
  assert.equal(t.syncNow("server"), "conflict");
});

test("다른 기기 변경 수신: 이 기기 변경이 없으면 채택하고, 있으면 덮어쓰지 않는다", () => {
  const w = new World();
  const t = new Tab(w, "T0");
  w.otherDevice("A"); login(t, "A"); t.syncNow();
  w.otherDevice("A");
  assert.equal(t.syncNow(), "adopt_cloud");
  assert.equal(hashOf(t.mem), hashOf(w.cloud.get("A")));
  t.y = Y.fail; t.save(false);
  const mine = JSON.stringify(t.mem);
  w.otherDevice("A");
  assert.equal(t.syncNow(), "conflict");
  assert.equal(JSON.stringify(t.mem), mine);
});

test("[8.3 계약 C1] 업로드 직전 서버 기준값이 baseHash와 다르면 업로드하지 않는다(오래된 기준값으로 최신 클라우드를 덮지 않음)", () => {
  // account-guard에는 이 판단이 없다. canUpload는 서버 값을 입력으로 받지 않으므로 수신이 늦은 순간에는 ok를 낸다.
  const w = new World();
  const t = new Tab(w, "T0");
  w.otherDevice("A"); login(t, "A"); t.syncNow();
  w.otherDevice("A"); // 다른 기기가 먼저 저장. 이 탭은 아직 수신하지 못했다.
  const cloudBefore = JSON.stringify(w.cloud.get("A"));
  t.y = Y.ok;
  assert.equal(t.save(false), undefined);
  assert.equal(w.uploads.length, 1, "canUpload는 ok였다(서버 값을 보지 않음)");
  assert.equal(JSON.stringify(w.cloud.get("A")), cloudBefore, "서버 비교가 최신 클라우드를 덮어쓰지 못하게 해야 한다");
  assert.equal(t.respond(0), "conflict");
  assert.equal(t.conflict, true);
  assert.equal(t.firstSyncDone, false);
  assert.ok(t.mem.items.some((x) => x.startsWith("s")), "이 기기 변경은 보존");
  assert.equal(w.ls.get(G.dbKey("A")), JSON.stringify(t.mem));
  // 음성 대조: 서버가 비교하지 않으면(계약 위반) 무통보 덮어쓰기가 된다.
  const w2 = new World({ serverCompare: false });
  const t2 = new Tab(w2, "T0");
  w2.otherDevice("A"); login(t2, "A"); t2.syncNow();
  w2.otherDevice("A");
  const lost = JSON.stringify(w2.cloud.get("A"));
  t2.y = Y.ok; t2.save(false);
  assert.notEqual(JSON.stringify(w2.cloud.get("A")), lost, "비교가 없으면 다른 기기 변경이 사라진다");
});

test("[8.3 계약 C1] 문서가 없다는 수신으로 upload_local이 나와도, 그 사이 서버에 문서가 생겼으면 업로드는 거부된다", () => {
  const w = new World();
  const t = new Tab(w, "T0");
  login(t, "A");
  t.save(false); // 첫 수신 전이라 올리지 않는다
  assert.equal(w.uploads.length, 0);
  t.issueSnapshot("server"); // 문서 없음
  w.otherDevice("A"); // 수신 처리 전에 다른 기기가 문서를 만듦
  const cloud = JSON.stringify(w.cloud.get("A"));
  assert.equal(t.deliver(0), "upload_local");
  assert.equal(JSON.stringify(w.cloud.get("A")), cloud, "문서 없음 기준으로 기존 문서를 덮음");
  assert.equal(t.respond(0), "conflict");
  assert.equal(t.conflict, true);
});

// ───────────────────────── 6. 같은 계정 다중 탭 ─────────────────────────

function twoTabs() {
  const w = new World();
  const t1 = new Tab(w, "T1");
  const t2 = new Tab(w, "T2");
  w.otherDevice("A");
  login(t1, "A"); login(t2, "A"); // 두 탭이 같은 시점에 열린다(둘 다 로컬 데이터 없음)
  for (const t of [t1, t2]) assert.equal(t.syncNow(), "adopt_cloud");
  return { w, t1, t2 };
}

test("[8.3 계약 C1] 같은 계정 다중 탭: 한 탭이 저장한 뒤 오래된 baseHash의 다른 탭 업로드는 최신 클라우드를 덮지 않는다", () => {
  const { w, t1, t2 } = twoTabs();
  t1.y = Y.ok; t1.save(false); t1.respond(0);
  const cloud = JSON.stringify(w.cloud.get("A"));
  assert.equal(hashOf(w.cloud.get("A")), t1.base);
  const writes = w.cloudWrites.length;
  t2.save(false); // t2의 base는 옛 값
  assert.equal(JSON.stringify(w.cloud.get("A")), cloud, "탭 1의 저장이 무통보로 덮임");
  assert.equal(w.cloudWrites.length, writes);
  assert.equal(t2.respond(0), "conflict");
  assert.equal(t2.conflict, true);
  assert.ok(t2.mem.items.some((x) => x.startsWith("s")), "탭 2의 변경 보존");
});

test("같은 계정 다중 탭: 오래된 탭이 먼저 서버 값을 받으면 충돌 없이 채택하고 이어서 저장·업로드한다 (M7)", () => {
  const { w, t1, t2 } = twoTabs();
  t1.y = Y.ok; t1.save(false); t1.respond(0);
  assert.equal(t2.syncNow(), "adopt_cloud");
  assert.equal(t2.conflict, false);
  assert.equal(t2.unsynced(), false);
  t2.y = Y.ok; t2.save(false);
  assert.equal(t2.respond(0), "ok");
  assert.equal(hashOf(w.cloud.get("A")), t2.base);
  assert.ok(w.cloud.get("A").items.includes(t1.mem.items[t1.mem.items.length - 1]), "탭 1의 변경이 남아 있다");
});

// ───────────────────────── 7. 2B planResave·restoreSession 호환 ─────────────────────────

test("2B 호환: 계정 전환 모형에서 planResave는 다른 계정·동기화 전·인증 확인 전 저장을 막는다", () => {
  const w = new World();
  const t = new Tab(w, "T0");
  const plan = (sessionUid) => S.planResave({
    uid: t.guard.uid, authChecked: t.phase !== "waiting", sessionUid, isFirstSyncDone: t.firstSyncDone, history: [], recordId: 7,
  });
  assert.equal(plan("A").reason, "auth_unchecked", "인증 대기 중");
  login(t, "A");
  assert.equal(plan("A").reason, "sync_pending", "첫 수신 판단 전");
  t.syncNow("cache");
  assert.equal(plan("A").reason, "sync_pending", "캐시 응답만 받음");
  t.syncNow();
  assert.equal(plan("A").action, "save");
  assert.equal(plan("B").reason, "account_mismatch");
  assert.equal(plan(null).reason, "account_mismatch");
  login(t, "B");
  assert.equal(plan("A").reason, "account_mismatch", "다른 계정으로 전환");
  assert.equal(plan("B").reason, "sync_pending", "전환 직후 이전 계정의 isFirstSyncDone이 남지 않는다");
  t.syncNow();
  assert.equal(plan("B").action, "save");
  login(t, "B"); // 같은 uid 재로그인
  assert.equal(plan("B").reason, "sync_pending");
  // 충돌 중에도 저장하지 않는다.
  const { t: tc, w: wc } = unsyncedA("fail");
  wc.otherDevice("A"); tc.syncNow();
  assert.equal(tc.conflict, true);
  assert.equal(S.planResave({ uid: "A", authChecked: true, sessionUid: "A", isFirstSyncDone: tc.firstSyncDone, history: [], recordId: 1 }).reason, "sync_pending");
  // 로그아웃 상태의 local 결과는 동기화 조건 없이 저장된다.
  login(t, null);
  assert.equal(plan(null).action, "save");
});

test("2B 호환: 다른 계정·로그아웃 상태에서는 임시 답안 복구를 제안하지 않는다", () => {
  const q = "문제", rubric = "채점기준";
  const item = { subject: "노동법", question: q, rubric, time: 30, scope: {}, materialHash: S.materialHash([q, rubric]), answers: { "1-1": "답" }, currPage: 1, totalPage: 1 };
  const session = S.createSession({ uid: "A", startedAt: 1_700_000_000_000, totalSeconds: 600, items: [item] });
  const raw = S.serializeSession(session, 1_700_000_001_000);
  const ctx = (over) => ({ uid: "A", authChecked: true, now: 1_700_000_002_000, ...over });
  assert.equal(S.restoreSession(raw, ctx()).ok, true);
  assert.equal(S.restoreSession(raw, ctx({ uid: "B" })).reason, "account_mismatch");
  assert.equal(S.restoreSession(raw, ctx({ uid: null })).reason, "account_mismatch");
  assert.equal(S.restoreSession(raw, ctx({ authChecked: false })).reason, "auth_unchecked");
  assert.notEqual(S.draftKey("A"), S.draftKey("B"));
  assert.notEqual(S.draftKey("A"), S.draftKey(null));
  // 모형의 인증 대기·로컬 모드·늦은 로그인 순서에서도 같은 판단이 나온다.
  const t = new Tab(new World(), "T0");
  const at = () => S.restoreSession(raw, ctx({ uid: t.guard.uid, authChecked: t.phase !== "waiting" })).reason || "ok";
  assert.equal(at(), "auth_unchecked");
  t.tick(5000);
  assert.equal(at(), "account_mismatch", "로컬 모드로 열렸을 때 A의 임시 답안은 제안하지 않는다");
  login(t, "A");
  assert.equal(at(), "ok");
  login(t, "B");
  assert.equal(at(), "account_mismatch");
});

// ───────────────────────── 8. 8.3 구현이 쓰는 순수 함수와 연결부 고정 ─────────────────────────
// firebase.js(ES module, CDN import)와 app.js 전체는 이 테스트에서 실행할 수 없다. 판단은 account-guard 함수로 밀어 넣어 위에서 검증하고,
// 여기서는 그 함수들의 8.3 추가분(업로드 직전 판단, 범위 DB 만들기, 해시)과 연결부의 핵심 형태를 소스로 고정한다. 실제 동작은 8.7 실기 검증이다.
import { webcrypto } from "node:crypto";

function loadGuardWith(extra) {
  const sandbox = { window: {}, console, ...extra };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL("../js/account-guard.js", import.meta.url), "utf8"), sandbox, { filename: "account-guard.js" });
  return sandbox.window.CPLAAccountGuard;
}
const GH = loadGuardWith({ TextEncoder }); // vm에는 TextEncoder가 없어 주입한다(브라우저에는 있다)
const subtle = webcrypto.subtle;

test("decideRemoteChange(8.3 수정): 클라우드가 마지막 확인값(baseHash) 그대로면 이 기기에 미동기화 변경이 있어도 충돌이 아니다(내 업로드가 되돌아온 경우)", () => {
  const i = { hasPendingWrites: false, fromServer: true, localHash: "L2", baseHash: "H1", cloudHash: "H1" };
  assert.equal(G.decideRemoteChange(i), "ignore");
  assert.equal(G.hasUnsynced(i), true, "미동기화 변경은 그대로 남아 다음 업로드 대상이다");
  // 다른 기기가 바꾼 경우(클라우드 ≠ base)는 여전히 충돌/채택이다.
  assert.equal(G.decideRemoteChange({ ...i, cloudHash: "X" }), "conflict");
  assert.equal(G.decideRemoteChange({ ...i, localHash: "H1", cloudHash: "X" }), "adopt_cloud");
});

test("decideUploadWrite: 서버 값이 baseHash와 같을 때만 쓰고, 문서가 없으면 baseHash가 null일 때만 쓴다(계약 C1)", () => {
  const rows = [
    ["서버 = base", { serverHash: "b", baseHash: "b", localHash: "l" }, "write"],
    ["서버 ≠ base (다른 기기가 먼저 저장)", { serverHash: "c", baseHash: "b", localHash: "l" }, "conflict"],
    ["서버 ≠ base, base 없음", { serverHash: "c", baseHash: null, localHash: "l" }, "conflict"],
    ["문서 없음, base 없음", { serverHash: null, baseHash: null, localHash: "l" }, "write"],
    ["문서 없음, base 있음(삭제됨)", { serverHash: null, baseHash: "b", localHash: "l" }, "conflict"],
    ["서버가 이미 이 기기 값", { serverHash: "l", baseHash: "b", localHash: "l" }, "already_synced"],
    ["서버가 이미 이 기기 값, base 없음", { serverHash: "l", baseHash: null, localHash: "l" }, "already_synced"],
  ];
  for (const [name, input, want] of rows) assert.equal(GH.decideUploadWrite(input), want, name);
  assert.equal(GH.decideUploadWrite(), "write", "입력이 없으면 문서 없음·base 없음과 같다(호출부는 항상 값을 넘긴다)");
  let n = 0;
  for (const serverHash of H) for (const baseHash of H) for (const localHash of H) {
    const d = GH.decideUploadWrite({ serverHash, baseHash, localHash });
    n++;
    assert.ok(GH.UPLOAD_DECISIONS.includes(d));
    if (d === "write") assert.ok(serverHash === baseHash || (serverHash == null && baseHash == null), "서버 값을 모르는 채로 덮어씀");
    if (serverHash != null && serverHash !== baseHash && serverHash !== localHash) assert.equal(d, "conflict", "서버의 다른 값을 덮어씀");
  }
  assert.equal(n, 27);
  assert.ok(Object.isFrozen(GH.UPLOAD_DECISIONS));
  same([...GH.UPLOAD_DECISIONS], ["write", "already_synced", "conflict"]);
});

const DEF = () => ({ history: [], questions: [], flashcards: [], outlines: [], lastStudyDate: null, streak: 0, maxStreak: 0, studyLog: {} });

test("buildScopeDb: 기본값 + 저장된 값(최상위 키 단위), 이전 값과 섞이지 않고 입력을 바꾸지 않는다", () => {
  same(G.buildScopeDb(DEF(), null), DEF());
  same(G.buildScopeDb(DEF(), undefined), DEF());
  same(G.buildScopeDb(DEF(), []), DEF(), "배열은 데이터가 아니다");
  same(G.buildScopeDb(DEF(), "x"), DEF());
  const stored = { history: [{ id: 1 }], extra: { k: 1 } };
  const before = JSON.stringify(stored);
  const out = G.buildScopeDb(DEF(), stored);
  same(out.history, [{ id: 1 }]);
  same(out.questions, [], "저장값에 없는 키는 기본값");
  same(out.extra, { k: 1 });
  assert.equal(JSON.stringify(stored), before, "입력을 바꾸지 않는다");
  out.history.push(2);
  assert.equal(JSON.stringify(stored), before, "결과가 입력을 공유하지 않는다");
  const defaults = DEF();
  const out2 = G.buildScopeDb(defaults, null);
  out2.history.push(1);
  same(defaults, DEF(), "결과가 기본값을 공유하지 않는다");
  // 범위 A의 키가 범위 B 결과에 나타나지 않는다(S2: 이전 범위와 병합하지 않는다).
  const a = G.buildScopeDb(DEF(), { onlyInA: 1, history: [1] });
  const b = G.buildScopeDb(DEF(), { history: [2] });
  assert.equal("onlyInA" in b, false);
  same(b.history, [2]);
  assert.equal(a.onlyInA, 1);
});

test("buildScopeDb: 구버전 형식을 정규화하고(studyLog 숫자, maxStreak), 다시 적용해도 같다", () => {
  const old = { streak: 3, studyLog: { "2026-01-01": 2, "2026-01-02": { fc: 1, outline: 0, exam: 4 } } };
  const out = G.buildScopeDb(DEF(), old);
  assert.equal(out.maxStreak, 3);
  same(out.studyLog["2026-01-01"], { fc: 2, outline: 0, exam: 0 });
  same(out.studyLog["2026-01-02"], { fc: 1, outline: 0, exam: 4 });
  same(G.buildScopeDb(DEF(), out), out, "멱등");
  assert.equal(G.buildScopeDb(DEF(), { streak: 2, maxStreak: 7 }).maxStreak, 7, "기존 maxStreak 유지");
  forAll("buildScopeDb 멱등", (r) => jsonValue(r), (v) => {
    const o = typeof v === "object" && v && !Array.isArray(v) ? v : { v };
    const once = G.buildScopeDb(DEF(), o);
    same(G.buildScopeDb(DEF(), once), once);
  }, { seed: SEED, runs: RUNS });
});

test("hashValue: SHA-256, 키 순서·undefined·JSON 왕복에 무관하고 접두어로 알고리즘을 구분한다", async () => {
  const a = await GH.hashValue({ b: 1, a: [1, { y: 2, x: undefined }] }, subtle);
  const b = await GH.hashValue({ a: [1, { y: 2 }], b: 1 }, subtle);
  assert.equal(a, b);
  assert.equal(a, "sha256:" + sha(G.stableStringify({ a: [1, { y: 2 }], b: 1 })));
  assert.notEqual(a, await GH.hashValue({ a: [1, { y: 3 }], b: 1 }, subtle));
  assert.match(await GH.hashValue(null, subtle), /^sha256:[0-9a-f]{64}$/);
  assert.equal(await GH.hashValue(undefined, subtle), await GH.hashValue(null, subtle));
  assert.equal(await GH.hashValue({ d: new Date(0), n: NaN }, subtle), await GH.hashValue({ d: "1970-01-01T00:00:00.000Z", n: null }, subtle), "JSON 왕복 정규화");
  const cases = [];
  forAll("collect", (r) => { const v = jsonValue(r); return { v, w: shuffleKeys(r, v) }; }, (c) => { cases.push(c); }, { seed: SEED, runs: 50 });
  for (const { v, w } of cases) assert.equal(await GH.hashValue(v, subtle), await GH.hashValue(w, subtle));
});

test("hashValue: subtle이 없거나 실패하면 대체 해시(fb53:)이고, SHA-256 값과 같다고 비교되지 않는다", async () => {
  const v = { a: 1, b: [1, 2] };
  const fb = await GH.hashValue(v, null);
  assert.match(fb, /^fb53:[0-9a-f]+:[0-9a-f]+$/);
  assert.equal(fb, await GH.hashValue({ b: [1, 2], a: 1 }, null), "같은 값은 같은 해시");
  assert.notEqual(fb, await GH.hashValue({ a: 1, b: [1, 3] }, null));
  assert.notEqual(fb, await GH.hashValue(v, subtle), "알고리즘이 다르면 값이 다르다(접두어)");
  assert.equal(await GH.hashValue(v, { digest: () => Promise.reject(new Error("no")) }), fb, "digest 실패 시 대체");
  assert.equal(await G.hashValue(v, subtle), fb, "TextEncoder가 없는 환경(vm 기본)도 대체 해시로 간다");
  await assert.rejects(() => GH.hashValue({ get x() { throw new Error("boom"); } }, subtle));
  // 대체 해시는 입력이 길이만 다르거나 한 글자만 달라도 구분한다.
  const seen = new Set();
  for (let i = 0; i < 500; i++) seen.add(GH.fallbackHash("item-" + i));
  assert.equal(seen.size, 500);
});

test("구버전 형식과 신형식 DB는 정규화 뒤 같은 해시다(클라우드 구문서와 메모리 DB의 불필요한 불일치 방지)", async () => {
  const oldFmt = { history: [], questions: [], flashcards: [], outlines: [], lastStudyDate: null, streak: 2, studyLog: { "2026-01-01": 1 } };
  const newFmt = G.buildScopeDb(DEF(), oldFmt);
  const h = (v) => GH.hashValue(G.buildScopeDb(DEF(), v), subtle);
  assert.equal(await h(oldFmt), await h(newFmt));
  assert.equal(await h({}), await h(DEF()));
});

const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");
const SRC = (name) => readFileSync(new URL("../js/" + name, import.meta.url), "utf8");

test("연결부 고정(8.7에서 실기 검증): firebase.js는 구키·setDoc·무조건 업로드를 쓰지 않고 판단 함수·트랜잭션을 거친다", () => {
  const fb = stripComments(SRC("firebase.js"));
  assert.doesNotMatch(fb, /nomusa_db_v4/, "구키를 읽거나 쓰지 않는다");
  assert.doesNotMatch(fb, /\bsetDoc\b/, "서버 기준값 비교 없는 쓰기가 남아 있다");
  assert.doesNotMatch(fb, /\.setAppDB\(/, "범위 교체·수신 반영에 얕은 병합을 쓰지 않는다");
  // 2F-2(승인된 설계): 본문서 쓰기는 db와 함께 초기화 세대(dbGen)·서버 시각 표지(dbAt)를 쓴다. 여전히 그 밖의 최상위 필드는 건드리지 않는다.
  for (const needle of ["runTransaction(", "includeMetadataChanges: true", "mergeFields: ['db', 'dbGen', 'dbAt']", "AG.decideFirstSync(", "AG.decideRemoteChange(", "AG.decideUploadWrite(",
    "AG.canUpload(", "AG.hasUnsynced(", "AG.isCurrent(", "AG.makeToken(", "s.fromCache === false && s.hasPendingWrites === false", "window.switchAppScope(", "window.markAuthUnavailable("]) {
    assert.ok(fb.includes(needle), "firebase.js에 없음: " + needle);
  }
  // 업로드 경로는 canUpload가 준 uid로만 만든다: doc(firestore, 'users', ...)의 세 번째 인자는 user.uid(수신)와 uid(업로드 인자) 두 곳뿐이다.
  assert.equal((fb.match(/doc\(firestore, 'users', [^)]+\)/g) || []).length, 2);
  assert.ok(!/currentUser\.uid\)\s*,\s*\{\s*db/.test(fb), "현재 로그인 uid로 직접 문서를 쓰지 않는다");
  // 첫 수신에서 문서가 없는 경우의 무조건 triggerCloudSave 호출이 없다: triggerCloudSave는 upload_local일 때만 부른다.
  // 8.4: 호출 위치는 upload_local, online 이벤트, CPLASync.retry(배지 클릭), 충돌 해결 직후 뒤따르는 업로드(이 기기 데이터가 더 바뀐 경우) 네 곳이다.
  const calls = fb.match(/triggerCloudSave\(\)/g) || [];
  assert.equal(calls.length, 4, "triggerCloudSave() 호출: upload_local, online, retry, 충돌 해결 뒤 이어 올리기");
  assert.ok(/d === 'upload_local'\) window\.triggerCloudSave\(\)/.test(fb));
});

test("연결부 고정: app.js의 범위 전환 순서(a→f)와 저장 키·구키 비접근", () => {
  const raw = SRC("app.js");
  const app = stripComments(raw);
  assert.doesNotMatch(app, /nomusa_db_v4/, "구키를 읽거나 쓰지 않는다");
  const at = (s) => { const i = app.indexOf(s); assert.ok(i >= 0, "app.js에 없음: " + s); return i; };
  const body = app.slice(at("function applyScope(uid)"), at("function switchAppScope("));
  const order = ["abandonExamForScopeChange()", "window.resetCloudSync()", "AG.nextGeneration(", "db = loadScopeDb(scope)", "resetScreenState()", "appScopeReady = true", "rerenderAppPage(true)", "cpla-scope-changed"];
  let last = -1;
  for (const s of order) { const i = body.indexOf(s); assert.ok(i > last, "전환 순서 위반 또는 누락: " + s); last = i; }
  const save = app.slice(at("function saveDB()"), at("const SHEET_LAYOUT"));
  assert.ok(save.includes("scopeSwitching") && save.includes("!appScopeReady"), "전환 중·열기 전에는 저장하지 않는다(C3)");
  assert.ok(save.includes("localStorage.setItem(AG.dbKey(appScope)"), "저장은 메모리 DB가 속한 범위의 키에만 쓴다");
  assert.doesNotMatch(save, /currentUser/, "saveDB가 현재 로그인 uid를 보지 않는다(C3)");
  assert.ok(app.includes("localStorage.removeItem(AG.dbKey(targetScope))"), "초기화는 현재 범위 키만 지운다");
  for (const name of ["switchAppScope", "getAuthGuard", "getAppScopeInfo", "getAppDbRev", "appScopeHasData", "replaceAppDB", "hashAppDb", "confirmBackupSaved", "markAuthUnavailable"]) {
    assert.ok(app.includes("window." + name + " ="), "window." + name + " 노출");
  }
  // window.onload는 앱 DB를 읽지 않는다.
  const onload = app.slice(at("window.onload = () =>"), at("window.onload = () =>") + 260);
  assert.doesNotMatch(onload, /localStorage\.getItem|loadScopeDb|JSON\.parse/);
  // 시작 때 기본값을 저장해 빈 범위에 로컬 데이터가 생기지 않는다.
  assert.ok(/if \(before !== db\.streak \+ '\|' \+ db\.maxStreak\) saveDB\(\)/.test(app));
});

test("연결부 고정: study-library.js는 cpla-scope-changed에서 화면 상태를 비우고, index.html은 account-guard → app → firebase 순으로 불러온다", () => {
  const lib = stripComments(SRC("study-library.js"));
  assert.ok(lib.includes('addEventListener("cpla-scope-changed", onScopeChanged)'));
  const h = lib.slice(lib.indexOf("function onScopeChanged()"), lib.indexOf("function onScopeChanged()") + 900);
  for (const s of ["epoch += 1", "S.detailId = null", "S.wizard = null", "S.review = null", "pdfCache = {"]) assert.ok(h.includes(s), s);
  assert.ok(lib.includes("root.getAppScopeInfo().uid"), "IndexedDB uid는 앱 범위를 따른다");
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const pos = (re) => { const m = html.match(re); assert.ok(m, String(re)); return m.index; };
  const ag = pos(/js\/account-guard\.js/), ap = pos(/js\/app\.js/), sl = pos(/js\/study-library\.js/), fbp = pos(/js\/firebase\.js/);
  assert.ok(ag < ap && ap < sl && sl < fbp);
});

test("구문 검사: app.js·firebase.js·study-library.js가 컴파일된다(실행하지 않는다)", () => {
  for (const name of ["app.js", "study-library.js"]) assert.doesNotThrow(() => new vm.Script(SRC(name), { filename: name }), name);
  // firebase.js는 ES module(CDN import)이라 import 줄을 빼고 함수 안에 넣어 컴파일만 한다.
  const fbSrc = SRC("firebase.js").replace(/^\s*import .*$/gm, "");
  assert.doesNotThrow(() => new vm.Script("(async function () {\n" + fbSrc + "\n})", { filename: "firebase.js" }));
});

// ───────────────────────── 8. 충돌 해결·상태 표시 (작업 8.4) ─────────────────────────
// 순수 판단(account-guard)은 단위로, 연결부는 firebase.js·app.js 본문을 가짜 Firestore·가짜 화면에 올려 실제 함수를 실행한다.
// 실제 브라우저·Firestore는 아니다(8.7 실기 검증). 여기서 가짜인 것: runTransaction(단일 문서 읽기→쓰기), onSnapshot, 인증 콜백, localStorage, DOM.

test("decideConflictResolution: 선택·백업 확인·세대·충돌 유지·클라우드 값·진행 중·로컬 변경 조건이 모두 맞을 때만 proceed", () => {
  const guardState = { uid: "A", generation: 2 };
  const ok = { choice: "keep_local", backupConfirmed: true, token: { uid: "A", generation: 2 }, guardState, conflictActive: true, ticketCloudHash: "c", currentCloudHash: "c", busy: false, localRev: 5, expectedRev: 5 };
  assert.equal(G.decideConflictResolution(ok), "proceed");
  assert.equal(G.decideConflictResolution({ ...ok, choice: "use_cloud" }), "proceed");
  const r = (over) => G.decideConflictResolution({ ...ok, ...over });
  assert.equal(r({ choice: "later" }), "none");
  assert.equal(r({ choice: undefined }), "none");
  assert.equal(r({ choice: "later", backupConfirmed: false, conflictActive: false }), "none", "나중에는 어떤 입력에서도 아무것도 하지 않는다");
  assert.equal(r({ backupConfirmed: false }), "backup_not_confirmed");
  assert.equal(r({ backupConfirmed: undefined }), "backup_not_confirmed");
  assert.equal(r({ backupConfirmed: "true" }), "backup_not_confirmed", "엄격히 true일 때만");
  assert.equal(r({ token: { uid: "A", generation: 1 } }), "stale");
  assert.equal(r({ token: { uid: "B", generation: 2 } }), "stale");
  assert.equal(r({ token: undefined }), "stale");
  assert.equal(r({ conflictActive: false }), "no_conflict");
  assert.equal(r({ currentCloudHash: "d" }), "cloud_changed");
  assert.equal(r({ currentCloudHash: null }), "cloud_changed", "클라우드 문서가 사라짐");
  assert.equal(r({ busy: true }), "busy");
  assert.equal(r({ choice: "use_cloud", expectedRev: 4 }), "local_changed", "백업 뒤 이 기기 데이터가 바뀜");
  assert.equal(r({ choice: "use_cloud", expectedRev: undefined, localRev: undefined }), "local_changed");
  assert.equal(r({ choice: "keep_local", expectedRev: 4 }), "proceed", "keep_local은 올릴 때 현재 데이터를 쓰므로 백업 시점 rev에 묶이지 않는다");
  // 클라우드 문서가 없는 충돌: 버려질 클라우드 데이터가 없으므로 keep_local은 백업 없이 가능, use_cloud는 쓸 데이터가 없다.
  const none = { ticketCloudHash: null, currentCloudHash: null };
  assert.equal(r({ ...none, backupConfirmed: false }), "proceed");
  assert.equal(r({ ...none, choice: "use_cloud" }), "no_cloud_data");
  assert.equal(r({ ...none, backupConfirmed: false, currentCloudHash: "x" }), "cloud_changed", "문서가 새로 생겼다면 백업 없이 덮지 않는다");
  assert.equal(G.decideConflictResolution(), "none");
  assert.ok(Object.isFrozen(G.CONFLICT_RESOLVE_DECISIONS) && Object.isFrozen(G.CONFLICT_CHOICES));
  same([...G.CONFLICT_CHOICES], ["keep_local", "use_cloud", "later"]);
});

test("decideConflictResolution: 입력 전체 조합에서 proceed는 모든 조건이 맞을 때뿐이고, 결과는 정해진 집합이다", () => {
  const guardState = { uid: "A", generation: 2 };
  const tokens = [{ uid: "A", generation: 2 }, { uid: "A", generation: 1 }, null];
  let proceeds = 0;
  for (const choice of ["keep_local", "use_cloud", "later", undefined]) for (const backupConfirmed of [true, false, undefined]) for (const token of tokens)
    for (const conflictActive of FLAGS) for (const ticketCloudHash of [null, "c"]) for (const currentCloudHash of [null, "c", "d"])
      for (const busy of FLAGS) for (const [localRev, expectedRev] of [[1, 1], [1, 2], [undefined, undefined]]) {
        const i = { choice, backupConfirmed, token, guardState, conflictActive, ticketCloudHash, currentCloudHash, busy, localRev, expectedRev };
        const d = G.decideConflictResolution(i);
        assert.ok(G.CONFLICT_RESOLVE_DECISIONS.includes(d), JSON.stringify(i));
        if (choice !== "keep_local" && choice !== "use_cloud") assert.equal(d, "none", JSON.stringify(i));
        if (d !== "proceed") continue;
        proceeds++;
        const needsBackup = choice === "use_cloud" || ticketCloudHash != null;
        assert.ok(!needsBackup || backupConfirmed === true, "백업 확인 없이 진행: " + JSON.stringify(i));
        assert.ok(token && token.generation === 2 && token.uid === "A", "세대 불일치로 진행: " + JSON.stringify(i));
        assert.ok(conflictActive && !busy, JSON.stringify(i));
        assert.equal(ticketCloudHash, currentCloudHash, "클라우드 값이 바뀌었는데 진행: " + JSON.stringify(i));
        if (choice === "use_cloud") assert.ok(ticketCloudHash != null && localRev === expectedRev && localRev != null, JSON.stringify(i));
      }
  assert.ok(proceeds > 0);
});

test("conflictOutcome: applied일 때만 충돌이 풀리고 기준값이 바뀐다. 나머지(나중에·중단·실패)는 충돌 유지, 기준값 그대로", () => {
  const base = { localHash: "L", cloudHash: "C", baseHash: "B" };
  same(G.conflictOutcome({ ...base, choice: "keep_local", result: "applied" }), { conflict: false, firstSyncDone: true, baseHash: "L", cloudState: "synced" });
  same(G.conflictOutcome({ ...base, choice: "use_cloud", result: "applied" }), { conflict: false, firstSyncDone: true, baseHash: "C", cloudState: "synced" });
  const stay = { conflict: true, firstSyncDone: false, baseHash: "B", cloudState: "conflict" };
  for (const result of ["cloud_changed", "failed", "stale", undefined, null, "ok"]) for (const choice of ["keep_local", "use_cloud"]) same(G.conflictOutcome({ ...base, choice, result }), stay);
  for (const result of ["applied", undefined]) same(G.conflictOutcome({ ...base, choice: "later", result }), stay);
  same(G.conflictOutcome({ choice: "later", result: "applied" }), { conflict: true, firstSyncDone: false, baseHash: null, cloudState: "conflict" });
  same(G.conflictOutcome(), { conflict: true, firstSyncDone: false, baseHash: null, cloudState: "conflict" });
});

// ── firebase.js 실행 harness ──
const FB_SRC = SRC("firebase.js").replace(/^\s*import .*$/gm, "");
const tick = (ms) => new Promise((r) => setTimeout(r, ms || 10));
const settle = async () => { for (let i = 0; i < 5; i++) await tick(10); };

function makeFirebaseHarness(opts = {}) {
  const h = { initCfgs: [], els: opts.els || {}, authUnavailable: 0, alerts: [], cloudDoc: null, txCount: 0, writes: 0, failTx: false, beforeCommit: null, authCb: null, snapCb: null, events: [], confirms: [], signedOut: 0 };
  const store = new Map();
  h.store = store;
  const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const app = { db: null, rev: 1 };
  h.app = app;
  let guard = GH.makeGuard();
  let scope = null;
  const win = {
    CPLAAccountGuard: opts.guard || GH, isFirstSyncDone: false,
    location: { hostname: opts.hostname === undefined ? "localhost" : opts.hostname }, // 환경 분기는 hostname만 본다(연결 대상 테스트는 아래 "환경 분기" 절)
    markAuthUnavailable() { h.authUnavailable++; },
    addEventListener() {}, dispatchEvent(e) { h.events.push(e.detail); return true; },
    getAuthGuard: () => guard,
    getAppScopeInfo: () => ({ scope, generation: guard.generation }),
    getAppDB: () => app.db, getAppDbRev: () => app.rev, appScopeHasData: () => app.db != null,
    hashAppDb: (v) => GH.hashValue(GH.buildScopeDb(DEF(), v), subtle),
    replaceAppDB(c) { app.db = GH.buildScopeDb(DEF(), c); app.rev++; return true; },
    rerenderAppPage() { h.rerenders = (h.rerenders || 0) + 1; },
    switchAppScope(uid) { guard = GH.nextGeneration(guard, uid); win.resetCloudSync(); scope = GH.scopeId(uid); },
    customConfirm(msg, ok, opts) { h.confirms.push({ msg, ok, opts }); },
  };
  h.win = win;
  const sandbox = {
    window: win, localStorage, document: { getElementById: (id) => h.els[id] || null }, alert(m) { h.alerts.push(m); }, console: { error() {}, warn() {}, log() {} },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    initializeApp: (cfg) => { h.initCfgs.push(cfg); return {}; }, getAuth: () => ({}), getFirestore: () => ({}), GoogleAuthProvider: class {},
    signInWithPopup: () => Promise.resolve(), signOut: () => { h.signedOut++; return Promise.resolve(); },
    onAuthStateChanged: (_a, cb) => { h.authCb = cb; },
    doc: (_fs, col, uid) => ({ path: col + "/" + uid }),
    // 2F-2: 본문서 쓰기가 서버 시각 표지(dbAt)를 함께 쓴다. 가짜 Firestore에도 같은 이름의 함수를 둔다(값은 쓰지 않는다).
    serverTimestamp: () => ({ __serverTimestamp: true }),
    onSnapshot: (_ref, _o, next) => { h.snapCb = next; return () => { h.snapCb = null; }; },
    runTransaction: async (_fs, fn) => {
      h.txCount++;
      if (h.failTx) throw Object.assign(new Error("net"), { code: "unavailable" });
      let pending = null;
      const tx = { get: async () => ({ exists: () => h.cloudDoc != null, data: () => h.cloudDoc }), set: (_r, data) => { pending = data; } };
      const out = await fn(tx);
      if (h.beforeCommit) { const f = h.beforeCommit; h.beforeCommit = null; f(); }
      if (pending) { h.cloudDoc = { ...(h.cloudDoc || {}), db: JSON.parse(JSON.stringify(pending.db)) }; h.writes++; }
      return out;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext("(async function () {\n" + (opts.src || FB_SRC) + "\n})()", sandbox, { filename: "firebase.js" });
  if (!opts.expectBlocked) assert.ok(win.CPLASync && typeof win.CPLASync.getConflict === "function", "firebase.js가 초기화되지 않음");
  h.snap = (db) => h.snapCb({ exists: () => db != null, data: () => (db ? { db } : undefined), metadata: { fromCache: false, hasPendingWrites: false } });
  h.state = () => win.CPLACloudStatus.state;
  h.hash = (v) => win.hashAppDb(v);
  h.login = (uid) => h.authCb({ uid, displayName: "t" });
  return h;
}

const DB_BASE = () => ({ ...DEF(), streak: 1 }); // 마지막으로 클라우드와 같다고 확인한 값
const DB_LOCAL = () => ({ ...DEF(), streak: 2 }); // 이 기기에서만 바뀜
const DB_CLOUD = () => ({ ...DEF(), streak: 3 }); // 다른 기기에서 바뀜

/** A로 로그인해 첫 수신에서 충돌에 이른 장면. */
async function conflictScene() {
  const h = makeFirebaseHarness();
  h.store.set(GH.syncKey("A"), JSON.stringify({ baseHash: await h.hash(DB_BASE()) }));
  h.app.db = GH.buildScopeDb(DEF(), DB_LOCAL());
  h.cloudDoc = { db: DB_CLOUD() };
  h.login("A");
  h.snap(DB_CLOUD());
  await settle();
  assert.equal(h.state(), "conflict");
  assert.equal(h.win.isFirstSyncDone, false);
  return h;
}
const world = (h) => JSON.stringify({ app: h.app.db, cloud: h.cloudDoc, store: [...h.store], writes: h.writes, tx: h.txCount, state: h.state() });

test("8.4: 충돌이 되면 상태 conflict, 업로드 중단, 서버에서 확인한 클라우드 값을 해결 화면용으로 노출한다(복사본)", async () => {
  const h = await conflictScene();
  const t = h.win.CPLASync.getConflict();
  assert.equal(t.uid, "A");
  assert.equal(t.cloudHash, await h.hash(DB_CLOUD()));
  same(t.cloudDb, DB_CLOUD());
  assert.equal(h.txCount, 0, "충돌 중에는 어떤 쓰기도 시도하지 않는다");
  t.cloudDb.streak = 99; // 호출자가 바꿔도 내부 값은 그대로
  assert.equal(h.win.CPLASync.getConflict().cloudDb.streak, 3);
  assert.equal(h.win.CPLASync.getConflict().token.generation, t.token.generation);
  assert.deepEqual(Object.keys(h.win.CPLASync).sort(), ["getConflict", "resolveKeepLocal", "resolveUseCloud", "retry"]);
  // 충돌이 아니면 노출하지 않는다.
  const h2 = makeFirebaseHarness();
  assert.equal(h2.win.CPLASync.getConflict(), null);
});

test("8.4(a): 백업 확인 없이는 이 기기 데이터 유지·클라우드 데이터 사용 모두 아무것도 바꾸지 않는다", async () => {
  const h = await conflictScene();
  const sync = h.win.CPLASync;
  const t = sync.getConflict();
  const before = world(h);
  for (const o of [undefined, {}, { backupConfirmed: false }, { backupConfirmed: "yes" }]) {
    assert.equal((await sync.resolveKeepLocal(t, o)).reason, "backup_not_confirmed");
    assert.equal(sync.resolveUseCloud(t, { ...o, localRev: h.app.rev }).reason, "backup_not_confirmed");
  }
  assert.equal(world(h), before);
  assert.ok(sync.getConflict(), "충돌은 그대로 남는다");
  assert.equal(h.win.isFirstSyncDone, false);
});

test("8.4: 클라우드 데이터 사용 — 백업을 확인하면 클라우드 값으로 교체하고 기준값을 클라우드 해시로 두며, 올릴 것은 없다", async () => {
  const h = await conflictScene();
  const sync = h.win.CPLASync;
  const t = sync.getConflict();
  const r = sync.resolveUseCloud(t, { backupConfirmed: true, localRev: h.app.rev });
  assert.equal(r.ok, true);
  same(h.app.db, GH.buildScopeDb(DEF(), DB_CLOUD()));
  const cloudHash = await h.hash(DB_CLOUD());
  assert.equal(JSON.parse(h.store.get(GH.syncKey("A"))).baseHash, cloudHash);
  assert.equal(h.state(), "synced");
  assert.equal(h.win.isFirstSyncDone, true);
  assert.equal(sync.getConflict(), null);
  assert.equal(h.writes, 0, "클라우드는 바꾸지 않는다");
  h.win.triggerCloudSave();
  await settle();
  assert.equal(h.txCount, 0, "교체 직후 올릴 변경이 없다");
  assert.ok(h.rerenders >= 1, "화면을 다시 그린다");
});

test("8.4: 클라우드 데이터 사용 — 백업한 뒤 이 기기 데이터가 바뀌었으면 교체하지 않는다", async () => {
  const h = await conflictScene();
  const sync = h.win.CPLASync;
  const t = sync.getConflict();
  const backedUpRev = h.app.rev;
  h.app.db = { ...h.app.db, streak: 7 }; h.app.rev++; // 백업 뒤 사용자가 이 기기에서 더 저장함
  const before = world(h);
  assert.equal(sync.resolveUseCloud(t, { backupConfirmed: true, localRev: backedUpRev }).reason, "local_changed");
  assert.equal(world(h), before);
  assert.ok(sync.getConflict());
});

test("8.4: 이 기기 데이터 유지 — 백업 확인 뒤 서버 값이 백업한 값 그대로일 때만 올리고, 기준값·isFirstSyncDone을 복구한다", async () => {
  const h = await conflictScene();
  const sync = h.win.CPLASync;
  const t = sync.getConflict();
  const r = await sync.resolveKeepLocal(t, { backupConfirmed: true });
  assert.equal(r.ok, true);
  assert.equal(h.writes, 1);
  same(h.cloudDoc.db, h.app.db);
  const localHash = await h.hash(h.app.db);
  assert.equal(JSON.parse(h.store.get(GH.syncKey("A"))).baseHash, localHash);
  assert.equal(h.state(), "synced");
  assert.equal(h.win.isFirstSyncDone, true);
  assert.equal(sync.getConflict(), null);
  // 이후 저장은 다시 올라간다(업로드 조건 복구).
  h.app.db = { ...h.app.db, streak: 8 }; h.app.rev++;
  h.win.triggerCloudSave();
  await settle();
  assert.equal(h.writes, 2);
  assert.equal(h.state(), "synced");
  // 올린 값이 되돌아온 수신은 충돌이 아니다.
  h.snap(h.cloudDoc.db);
  await settle();
  assert.equal(h.state(), "synced");
});

test("8.4(c): 이 기기 데이터 유지 중 클라우드가 또 바뀌었으면 쓰지 않고 충돌로 되돌리며, 새 클라우드 값을 다시 보여 준다", async () => {
  const h = await conflictScene();
  const sync = h.win.CPLASync;
  const t = sync.getConflict();
  const newer = { ...DEF(), streak: 4 }; // 사용자가 백업한 값(streak 3) 뒤에 다른 기기가 또 저장
  h.cloudDoc = { db: newer };
  const baseBefore = h.store.get(GH.syncKey("A"));
  const r = await sync.resolveKeepLocal(t, { backupConfirmed: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "cloud_changed");
  assert.equal(h.writes, 0, "무통보 덮어쓰기 없음");
  same(h.cloudDoc.db, newer);
  assert.equal(h.state(), "conflict");
  assert.equal(h.win.isFirstSyncDone, false);
  assert.equal(h.store.get(GH.syncKey("A")), baseBefore, "기준값 그대로");
  same(h.app.db, GH.buildScopeDb(DEF(), DB_LOCAL()));
  const t2 = sync.getConflict();
  assert.equal(t2.cloudHash, await h.hash(newer), "새 클라우드 값이 해결 화면에 쓰인다");
  // 이전 티켓(백업한 값이 다름)으로는 계속 진행되지 않고, 새 티켓으로 다시 백업한 뒤에만 진행된다.
  assert.equal((await sync.resolveKeepLocal(t, { backupConfirmed: true })).reason, "cloud_changed");
  assert.equal(h.writes, 0);
  assert.equal((await sync.resolveKeepLocal(t2, { backupConfirmed: true })).ok, true);
  assert.equal(h.writes, 1);
});

test("8.4(c): 클라우드 문서가 사라진 충돌은 백업할 클라우드 데이터가 없으므로 keep_local만 가능하고 use_cloud는 거부한다", async () => {
  const h = makeFirebaseHarness();
  const baseHash = await h.hash(DB_BASE());
  h.store.set(GH.syncKey("A"), JSON.stringify({ baseHash }));
  h.app.db = GH.buildScopeDb(DEF(), DB_BASE());
  h.cloudDoc = { db: DB_BASE() };
  h.login("A");
  h.snap(DB_BASE());
  await settle(); // 이 기기 변경 없음, 클라우드 변경 없음 → 정상
  assert.equal(h.win.isFirstSyncDone, true);
  h.app.db = GH.buildScopeDb(DEF(), DB_LOCAL()); h.app.rev++;
  h.cloudDoc = null; // 다른 곳에서 문서가 지워짐
  h.win.triggerCloudSave();
  await settle();
  assert.equal(h.state(), "conflict");
  const t = h.win.CPLASync.getConflict();
  assert.equal(t.cloudDb, null);
  assert.equal(t.cloudHash, null);
  assert.equal(h.win.CPLASync.resolveUseCloud(t, { backupConfirmed: true, localRev: h.app.rev }).reason, "no_cloud_data");
  assert.equal(h.writes, 0);
  assert.equal((await h.win.CPLASync.resolveKeepLocal(t, {})).ok, true, "버려질 클라우드 데이터가 없어 백업 없이 올릴 수 있다");
  assert.equal(h.writes, 1);
});

test("8.4: 이 기기 데이터 유지 중 업로드가 실패하면(네트워크) 충돌·데이터·기준값이 그대로다", async () => {
  const h = await conflictScene();
  const t = h.win.CPLASync.getConflict();
  h.failTx = true;
  const before = world(h).replace(/"tx":\d+/, "");
  const r = await h.win.CPLASync.resolveKeepLocal(t, { backupConfirmed: true });
  assert.equal(r.reason, "failed");
  assert.equal(world(h).replace(/"tx":\d+/, ""), before);
  assert.ok(h.win.CPLASync.getConflict());
  h.failTx = false;
  assert.equal((await h.win.CPLASync.resolveKeepLocal(t, { backupConfirmed: true })).ok, true, "다시 시도하면 된다");
});

test("8.4(d): 계정이 바뀌면(다른 계정·로그아웃·같은 uid 재로그인) 해결은 아무것도 반영하지 않는다", async () => {
  for (const [name, change] of [["다른 계정", (h) => h.login("B")], ["로그아웃", (h) => h.authCb(null)], ["같은 uid 재로그인", (h) => h.login("A")]]) {
    const h = await conflictScene();
    const t = h.win.CPLASync.getConflict();
    change(h);
    const before = world(h);
    assert.equal((await h.win.CPLASync.resolveKeepLocal(t, { backupConfirmed: true })).reason, "stale", name);
    assert.equal(h.win.CPLASync.resolveUseCloud(t, { backupConfirmed: true, localRev: h.app.rev }).reason, "stale", name);
    assert.equal(world(h), before, name);
    assert.equal(h.writes, 0, name);
  }
});

test("8.4(d): 업로드 응답을 기다리는 사이 계정이 바뀌면 새 계정의 상태·기준값을 바꾸지 않는다", async () => {
  const h = await conflictScene();
  const t = h.win.CPLASync.getConflict();
  const baseA = h.store.get(GH.syncKey("A"));
  h.beforeCommit = () => h.login("B"); // 서버에 쓰는 사이 로그인 계정이 B로 바뀜
  const r = await h.win.CPLASync.resolveKeepLocal(t, { backupConfirmed: true });
  assert.equal(r.reason, "stale");
  assert.equal(h.store.get(GH.syncKey("A")), baseA, "이전 계정의 기준값도 이 응답으로는 바꾸지 않는다");
  assert.equal(h.store.has(GH.syncKey("B")), false);
  assert.equal(h.state(), "unknown", "새 계정의 상태");
  assert.equal(h.win.isFirstSyncDone, false);
  assert.equal(h.win.CPLASync.getConflict(), null);
});

test("8.4(e): 나중에 — 로컬·클라우드·기준값·상태가 모두 그대로이고, 이 기기 저장은 계속되며 업로드만 멈춘다. 배지 재시도로도 올라가지 않는다", async () => {
  const h = await conflictScene();
  const sync = h.win.CPLASync;
  assert.equal(G.decideConflictResolution({ choice: "later", backupConfirmed: true, token: sync.getConflict().token, guardState: h.win.getAuthGuard(), conflictActive: true, ticketCloudHash: "x", currentCloudHash: "x" }), "none");
  const before = world(h);
  // (나중에 = 아무 함수도 부르지 않음) 그 뒤 이 기기 저장이 계속된다.
  h.app.db = { ...h.app.db, streak: 5 }; h.app.rev++;
  h.win.triggerCloudSave();
  sync.retry();
  await settle();
  assert.equal(h.txCount, 0, "충돌 중에는 서버를 읽지도 쓰지도 않는다");
  assert.equal(h.state(), "conflict");
  assert.equal(h.writes, 0);
  same(h.cloudDoc.db, DB_CLOUD());
  assert.notEqual(world(h), before, "(이 기기 데이터는 사용자의 저장으로 바뀔 수 있다)");
  assert.equal(h.app.db.streak, 5);
  // 같은 클라우드 값이 다시 수신돼도 충돌이 유지되고 해결 정보가 최신이다.
  h.snap(DB_CLOUD());
  await settle();
  assert.equal(h.state(), "conflict");
  assert.ok(sync.getConflict());
  // 나중에 다시 눌러 해결하면 그때 저장한 이 기기 데이터가 올라간다.
  assert.equal((await sync.resolveKeepLocal(sync.getConflict(), { backupConfirmed: true })).ok, true);
  assert.equal(h.cloudDoc.db.streak, 5);
});

test("8.4: 해결 도중 이 기기 데이터가 더 바뀌면 올린 값까지만 동기화로 보고, 뒤따르는 업로드가 이어서 처리한다", async () => {
  const h = await conflictScene();
  const t = h.win.CPLASync.getConflict();
  h.beforeCommit = () => { h.app.db = { ...h.app.db, streak: 9 }; h.app.rev++; };
  const r = await h.win.CPLASync.resolveKeepLocal(t, { backupConfirmed: true });
  assert.equal(r.ok, true);
  await settle();
  assert.equal(h.writes, 2, "뒤따르는 업로드");
  assert.equal(h.cloudDoc.db.streak, 9);
  assert.equal(h.state(), "synced");
});

test("8.4 항목 4·5: failed·pending·conflict 모두 로그아웃 확인에 걸리고, 동기화된 상태는 걸리지 않는다. 배지 재시도로 실패한 업로드가 다시 올라간다", async () => {
  // failed: 이 기기 변경 + 클라우드 변경 없음 → 업로드 시도 → 네트워크 실패
  const h = makeFirebaseHarness();
  h.store.set(GH.syncKey("A"), JSON.stringify({ baseHash: await h.hash(DB_BASE()) }));
  h.app.db = GH.buildScopeDb(DEF(), DB_LOCAL());
  h.cloudDoc = { db: DB_BASE() };
  h.failTx = true;
  h.login("A"); h.snap(DB_BASE());
  await settle();
  assert.equal(h.state(), "failed");
  await h.win.logoutGoogle();
  assert.equal(h.confirms.length, 1, "failed는 로그아웃 확인에 걸린다");
  assert.equal(h.signedOut, 0);
  // 재시도 진입점(배지 클릭 = retry)과 online 이벤트가 쓰는 triggerCloudSave
  h.failTx = false;
  h.win.CPLASync.retry();
  await settle();
  assert.equal(h.state(), "synced");
  assert.equal(h.writes, 1);
  await h.win.logoutGoogle();
  await settle();
  assert.equal(h.confirms.length, 1, "동기화된 상태는 확인 없이 로그아웃");
  assert.equal(h.signedOut, 1);
  // conflict
  const c = await conflictScene();
  await c.win.logoutGoogle();
  assert.equal(c.confirms.length, 1, "conflict는 로그아웃 확인에 걸린다");
  assert.equal(c.signedOut, 0);
  // pending(첫 서버 확인 전 저장): 기준값이 바뀌지 않아 미동기화로 판단된다.
  const p = makeFirebaseHarness();
  p.store.set(GH.syncKey("A"), JSON.stringify({ baseHash: await p.hash(DB_BASE()) }));
  p.app.db = GH.buildScopeDb(DEF(), DB_LOCAL());
  p.login("A");
  p.win.triggerCloudSave();
  assert.equal(p.state(), "pending");
  await p.win.logoutGoogle();
  assert.equal(p.confirms.length, 1, "pending은 로그아웃 확인에 걸린다");
  assert.equal(p.signedOut, 0);
});

test("8.4: 첫 서버 확인 전(오프라인 시작) 저장은 '동기화 대기'로 보이고, 확인이 끝나면 올릴 게 없을 때 숨김, 있으면 업로드 뒤 synced", async () => {
  const h = makeFirebaseHarness();
  h.store.set(GH.syncKey("A"), JSON.stringify({ baseHash: await h.hash(DB_BASE()) }));
  h.app.db = GH.buildScopeDb(DEF(), DB_LOCAL());
  h.login("A");
  assert.equal(h.state(), "unknown");
  h.win.triggerCloudSave(); // 아직 첫 서버 응답 전
  assert.equal(h.state(), "pending");
  assert.equal(h.win.CPLACloudStatus.pendingReason, "first_sync");
  assert.equal(h.txCount, 0, "첫 수신 전에는 업로드하지 않는다");
  h.cloudDoc = { db: DB_BASE() };
  h.snap(DB_BASE()); // 서버 확인: 클라우드는 기준값 그대로 → 이 기기 변경 업로드
  await settle();
  assert.equal(h.state(), "synced");
  assert.equal(h.writes, 1);
  // 올릴 게 없는 경우: 로컬이 클라우드와 같다
  const g = makeFirebaseHarness();
  g.app.db = GH.buildScopeDb(DEF(), DB_CLOUD());
  g.login("A");
  g.win.triggerCloudSave();
  assert.equal(g.state(), "pending");
  g.cloudDoc = { db: DB_CLOUD() };
  g.snap(DB_CLOUD());
  await settle();
  assert.equal(g.state(), "unknown", "배지는 다시 숨겨진다(서버 저장 성공을 확인한 것이 아니므로 synced로 올리지 않는다)");
  assert.equal(g.txCount, 0);
  // 로그인하지 않으면 대기도 없다
  const o = makeFirebaseHarness();
  o.authCb(null);
  o.win.triggerCloudSave();
  assert.equal(o.state(), "local_only");
});

// ── app.js 본문 실행 ──
function extractFn(src, name) {
  const start = src.indexOf("function " + name + "(");
  assert.ok(start >= 0, "app.js에 없음: " + name);
  let i = src.indexOf("{", src.indexOf(")", start));
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error("함수 끝을 찾지 못함: " + name);
}
function loadAppFns(names, scope) {
  const app = SRC("app.js");
  const code = names.map((n) => extractFn(app, n)).join("\n") + "\nreturn { " + names.join(", ") + " };";
  return new Function(...Object.keys(scope), code)(...Object.values(scope));
}

test("8.4(b): 백업 파일을 만들지 못하면(시작 실패·예외) 확인창도 교체·업로드도 없다. 사용자가 확인하기 전에는 진행하지 않는다", () => {
  const log = [];
  const scope = { showMsg: (m) => log.push(["msg", m]), customConfirm: (msg, ok, o) => log.push(["confirm", ok, o]), exportDB: () => true };
  const { confirmBackupSaved } = loadAppFns(["confirmBackupSaved"], scope);
  let proceeded = 0;
  assert.equal(confirmBackupSaved(() => false, () => proceeded++), false);
  assert.throws(() => confirmBackupSaved(() => { throw new Error("boom"); }, () => proceeded++));
  assert.equal(log.filter((x) => x[0] === "confirm").length, 0);
  assert.equal(proceeded, 0);
  assert.equal(confirmBackupSaved(() => true, () => proceeded++), true);
  assert.equal(proceeded, 0, "다운로드 시작만으로는 진행하지 않는다");
  const c = log.find((x) => x[0] === "confirm");
  assert.equal(c[2].okLabel, "저장했습니다");
  c[1](); // 사용자가 [저장했습니다]
  assert.equal(proceeded, 1);

  // downloadBackupFile: 파일 생성이 실패하면 false(예외를 밖으로 내지 않음). 성공하면 접두어 파일명이고 계정 식별자가 없다.
  const mk = (createObjectURL) => {
    const made = [];
    const sc = {
      appScopeReady: true, showMsg() {}, getToday: () => "2026-01-02", setTimeout() {}, Blob: class {}, URL: { createObjectURL, revokeObjectURL() {} },
      document: { createElement: () => { const a = { click() {}, remove() {} }; made.push(a); return a; }, body: { appendChild() {} } },
    };
    return { fn: loadAppFns(["downloadBackupFile"], sc).downloadBackupFile, made };
  };
  const bad = mk(() => { throw new Error("blocked"); });
  assert.equal(bad.fn({ a: 1 }, "cpla_cloud_backup"), false);
  const good = mk(() => "blob:x");
  assert.equal(good.fn({ a: 1 }, "cpla_cloud_backup"), true);
  assert.equal(good.made[0].download, "cpla_cloud_backup_2026-01-02.json");
  const notReady = loadAppFns(["downloadBackupFile"], { appScopeReady: false, showMsg() {}, getToday: () => "d", setTimeout() {}, Blob: class {}, URL: {}, document: {} }).downloadBackupFile;
  assert.equal(notReady({ a: 1 }, "p"), false);
});

test("8.4: 해결 선택의 연결 — 어느 쪽 백업을 받는지, 확인 뒤에만 해결을 부르는지, 클라우드 문서가 없을 때만 백업 없이 올리는지", async () => {
  const calls = [], downloads = [], reports = [];
  let cap = null, rev = 4;
  const ticket = { uid: "A", token: {}, cloudHash: "c", cloudDb: { cloud: true } };
  const sync = {
    getConflict: () => ticket,
    resolveKeepLocal: async (t, o) => { calls.push(["keep", t, o]); return { ok: true }; },
    resolveUseCloud: (t, o) => { calls.push(["use", t, o]); return { ok: true }; },
  };
  const scope = {
    closeConflictDialog() {}, showMsg() {}, db: { local: true }, window: { CPLASync: sync, getAppDbRev: () => rev },
    confirmBackupSaved: (dl, ok, msg) => { cap = { dl, ok, msg }; return true; },
    downloadBackupFile: (data, prefix) => { downloads.push([data, prefix]); return true; },
    reportConflictResult: (res) => reports.push(res), CONFLICT_RESULT_MESSAGES: {},
  };
  const { resolveSyncConflict } = loadAppFns(["resolveSyncConflict"], scope);

  resolveSyncConflict("keep_local");
  assert.equal(calls.length, 0, "확인 전에는 올리지 않는다");
  assert.equal(cap.dl(), true);
  same(downloads.pop(), [{ cloud: true }, "cpla_cloud_backup"]); // 클라우드 데이터를 백업한다
  cap.ok();
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "keep");
  assert.equal(calls[0][2].backupConfirmed, true);

  calls.length = 0;
  resolveSyncConflict("use_cloud");
  assert.equal(calls.length, 0, "확인 전에는 교체하지 않는다");
  assert.equal(cap.dl(), true);
  same(downloads.pop(), [{ local: true }, "cpla_local_backup"]); // 이 기기 데이터를 백업한다
  rev = 5; // 백업 뒤 이 기기 데이터가 바뀜
  cap.ok();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "use");
  assert.equal(calls[0][2].backupConfirmed, true);
  assert.equal(calls[0][2].localRev, 4, "백업 시점의 rev를 넘긴다");

  // 클라우드 문서가 없는 충돌: keep_local은 백업할 게 없어 확인창 없이 해결을 부른다(backupConfirmed 아님).
  calls.length = 0; cap = null;
  ticket.cloudDb = null; ticket.cloudHash = null;
  resolveSyncConflict("keep_local");
  await tick();
  assert.equal(cap, null);
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0][2].backupConfirmed, true);

  // 충돌이 이미 풀렸으면 아무것도 부르지 않는다.
  calls.length = 0;
  sync.getConflict = () => null;
  resolveSyncConflict("use_cloud");
  assert.equal(calls.length, 0);
});

test("8.4: 헤더 배지 — pending·conflict가 보이고 이유가 title에 있으며, local_only·unknown은 숨기고, conflict·failed만 버튼이다", () => {
  const app = SRC("app.js");
  const m = app.match(/const SYNC_BADGE_STYLES = \{[\s\S]*?\n    \};/);
  assert.ok(m, "SYNC_BADGE_STYLES");
  const el = {
    cls: new Set(["hidden"]), attrs: {}, textContent: "", title: "", className: "", tabIndex: undefined,
    classList: { add: (c) => el.cls.add(c), remove: (c) => el.cls.delete(c) },
    setAttribute: (k, v) => { el.attrs[k] = v; }, removeAttribute: (k) => { delete el.attrs[k]; if (k === "tabindex") el.tabIndex = undefined; },
  };
  const scope = { document: { getElementById: (id) => (id === "header-sync-status" ? el : null) }, window: { CPLACloudStatus: {} } };
  const code = m[0] + "\n" + extractFn(app, "syncBadgeTitle") + "\n" + extractFn(app, "renderSyncStatusBadge") + "\nreturn { render: renderSyncStatusBadge, styles: SYNC_BADGE_STYLES };";
  const { render, styles } = new Function(...Object.keys(scope), code)(...Object.values(scope));
  assert.deepEqual(Object.keys(styles).sort(), ["conflict", "failed", "pending", "synced", "too_large"]);
  render({ state: "pending", pendingReason: "upload" });
  assert.equal(el.textContent, "동기화 대기");
  assert.match(el.title, /서버 응답을 기다리는 중|올리지 못한 변경/);
  assert.equal(el.attrs.role, "status");
  render({ state: "pending", pendingReason: "first_sync" });
  assert.match(el.title, /클라우드 상태를 확인하는 중/);
  render({ state: "conflict" });
  assert.equal(el.textContent, "동기화 확인 필요");
  assert.match(el.title, /다른 기기의 변경/);
  assert.equal(el.attrs.role, "button");
  assert.equal(el.tabIndex, 0);
  assert.match(el.className, /cursor-pointer/);
  render({ state: "failed", lastError: "unavailable" });
  assert.match(el.title, /unavailable/);
  assert.equal(el.attrs.role, "button");
  render({ state: "synced" });
  assert.equal(el.textContent, "클라우드 동기화 완료");
  assert.equal(el.attrs.role, "status");
  assert.equal(el.tabIndex, undefined);
  for (const state of ["local_only", "unknown", undefined]) {
    render({ state: "pending" });
    render({ state });
    assert.ok(el.cls.has("hidden"), "숨김: " + state);
    assert.equal(el.textContent, "");
  }
});

test("8.4: 2B 결과 화면 저장 표시 — conflict 문구가 있고, 이 기기 저장과 클라우드 상태를 따로 보이며, 기존 문구는 그대로다", () => {
  const d = (o) => j(S.describeSaveStatus(o));
  const c = d({ deviceSaved: true, loggedIn: true, cloudState: "conflict" });
  assert.equal(c.device.ok, true);
  assert.equal(c.device.text, "이 기기에 저장됨");
  assert.equal(c.cloud.state, "conflict");
  assert.match(c.cloud.text, /확인 필요/);
  assert.match(c.cloud.text, /기기에는 저장됨/);
  assert.equal(d({ deviceSaved: true, loggedIn: true, cloudState: "pending" }).cloud.text, "클라우드 동기화 대기");
  assert.equal(d({ deviceSaved: true, loggedIn: true, cloudState: "synced" }).cloud.text, "클라우드 동기화 완료");
  assert.notEqual(d({ deviceSaved: false, loggedIn: true, cloudState: "conflict" }).cloud.state, "conflict", "기기에 저장되지 않았으면 클라우드 상태를 따로 말하지 않는다");
  assert.equal(d({ deviceSaved: true, loggedIn: false, cloudState: "conflict" }).cloud.state, "off");
  const app = stripComments(SRC("app.js"));
  assert.ok(app.includes("state === 'pending' || state === 'conflict'"), "구독 조건에 pending·conflict");
  assert.ok(app.includes("later && examSaveIndicator.cloud !== 'synced'"), "이미 synced로 확인된 결과를 이후 저장의 pending·conflict로 되돌리지 않는다");
  assert.ok(/cloud: conflicted \? 'conflict' : 'pending'/.test(app), "충돌 중 저장은 시작부터 확인 필요");
});

test("연결부 고정(8.4): 충돌 해결은 판단 함수를 먼저 거치고, 서버 쓰기는 한 곳이며, 안내 문구·선택지·구독이 있다", () => {
  const fb = stripComments(SRC("firebase.js"));
  const at = (s) => { const i = fb.indexOf(s); assert.ok(i >= 0, "firebase.js에 없음: " + s); return i; };
  assert.equal((fb.match(/tx\.set\(/g) || []).length, 1, "서버 쓰기 지점은 guardedWrite 한 곳");
  assert.equal((fb.match(/guardedWrite\(/g) || []).length, 2, "호출은 일반 업로드와 이 기기 데이터 유지 두 곳");
  const keep = fb.slice(at("const resolveKeepLocal"), at("const resolveUseCloud"));
  assert.ok(keep.indexOf("AG.decideConflictResolution(") >= 0 && keep.indexOf("AG.decideConflictResolution(") < keep.indexOf("guardedWrite("), "쓰기 전에 판단");
  assert.ok(keep.indexOf("guardedWrite(uid, sanitizedDB, ticket.cloudHash,") > 0, "사용자가 백업한 클라우드 값의 해시로 서버를 다시 확인한다");
  assert.ok(keep.indexOf("cur(token)") < keep.indexOf("applyOutcome("), "반영 직전 세대 확인");
  const use = fb.slice(at("const resolveUseCloud"), at("window.CPLASync ="));
  assert.ok(use.indexOf("AG.decideConflictResolution(") >= 0 && use.indexOf("AG.decideConflictResolution(") < use.indexOf("window.replaceAppDB("), "교체 전에 판단");
  assert.doesNotMatch(use, /\bawait\b/, "확인과 교체 사이에 await가 없다");
  assert.ok(/window\.CPLASync = \{ getConflict, resolveKeepLocal, resolveUseCloud, retry/.test(fb));
  assert.ok(/syncConflict \|\| AG\.hasUnsynced\(/.test(fb), "로그아웃 확인은 conflict와 미동기화 해시를 본다");
  const app = SRC("app.js");
  for (const s of ["이 기기의 미동기화 변경과 다른 기기에서 저장한 변경이 모두 있습니다.", "'이 기기 데이터 유지'", "'클라우드 데이터 사용'", "'나중에'", "'cpla_cloud_backup'", "'cpla_local_backup'"]) assert.ok(app.includes(s), "app.js에 없음: " + s);
  assert.doesNotMatch(app, /cpla_(cloud|local)_backup[^'"]*(uid|email|displayName)/i, "백업 파일명에 계정 식별자를 넣지 않는다");
  const a = stripComments(app);
  const resolveBody = a.slice(a.indexOf("function resolveSyncConflict("), a.indexOf("window.addEventListener('cpla-scope-changed'"));
  assert.equal((resolveBody.match(/backupConfirmed/g) || []).length, 3, "backupConfirmed는 확인 콜백 두 곳과 run 인자 한 곳에서만 쓰인다");
  assert.ok(/run\(true\)/.test(resolveBody) && /backupConfirmed: true/.test(resolveBody));
  assert.ok(/confirmBackupSaved\(\(\) => downloadBackupFile\(c\.cloudDb, 'cpla_cloud_backup'\)/.test(resolveBody));
  assert.ok(/downloadBackupFile\(db, 'cpla_local_backup'\)/.test(resolveBody));
  assert.ok(/addEventListener\('cpla-scope-changed', \(\) => \{ conflictPrompted = false; closeConflictDialog\(\)/.test(a), "범위가 바뀌면 안내를 닫는다");
  assert.ok(/e\.target\.closest\('#header-sync-status'\)/.test(a), "배지 클릭이 재시도 진입점");
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(/id="header-sync-status"/.test(html));
  const hdr = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
  assert.ok(hdr.includes('id="header-sync-status"'), "모든 화면에 공통인 헤더 안에 있다");
});

// ───────────────────────── 8.5 이전 버전 공용 데이터(nomusa_db_v4): 안내·내보내기·가져오기·정리 ─────────────────────────

const LEGACY_OK = JSON.stringify({ history: [{ id: 1 }], flashcards: [] });

test("8.5 parseLegacyDb: 객체이고 history·flashcards가 있어야 하며, 거부 사유가 구분된다", () => {
  const p = (raw) => j(G.parseLegacyDb(raw));
  assert.equal(p(LEGACY_OK).ok, true);
  assert.deepEqual(p(LEGACY_OK).data, { history: [{ id: 1 }], flashcards: [] });
  for (const raw of [null, undefined, ""]) assert.deepEqual(p(raw), { ok: false, reason: "empty" });
  for (const raw of ["{", "not json", "undefined"]) assert.deepEqual(p(raw), { ok: false, reason: "unparsable" });
  for (const raw of ["null", "1", '"s"', "[]", '{"history":[]}', '{"flashcards":[]}', JSON.stringify({ owner: "legacy" })]) assert.deepEqual(p(raw), { ok: false, reason: "not_backup" }, raw);
});

test("8.5 decideLegacyImport: 어긋나는 조건마다 거부되고, 모든 조건이 맞을 때만 proceed다", () => {
  const g = { uid: "A", generation: 3 };
  const base = { token: G.makeToken(g), guardState: g, scopeReady: true, raw: LEGACY_OK, backupRequired: false };
  const d = (o) => G.decideLegacyImport({ ...base, ...o });
  assert.equal(d({}), "proceed");
  assert.equal(d({ guardState: { uid: "A", generation: 4 } }), "stale", "같은 uid 재로그인도 stale");
  assert.equal(d({ guardState: { uid: "B", generation: 3 } }), "stale");
  assert.equal(d({ token: undefined }), "stale");
  assert.equal(d({ scopeReady: false }), "not_ready");
  assert.equal(d({ raw: null }), "no_legacy_data");
  assert.equal(d({ raw: "{" }), "unparsable");
  assert.equal(d({ raw: "[]" }), "not_backup");
  assert.equal(d({ raw: "" }), "empty");
  assert.equal(d({ backupRequired: true }), "backup_not_confirmed");
  assert.equal(d({ backupRequired: true, backupConfirmed: "yes", localRev: 1, expectedRev: 1 }), "backup_not_confirmed", "true만 확인으로 인정");
  assert.equal(d({ backupRequired: true, backupConfirmed: true, localRev: 2, expectedRev: 1 }), "local_changed", "백업한 뒤 데이터가 바뀜");
  assert.equal(d({ backupRequired: true, backupConfirmed: true, localRev: null, expectedRev: null }), "local_changed", "세대 값이 없으면 통과 불가");
  assert.equal(d({ backupRequired: true, backupConfirmed: true, localRev: 1, expectedRev: 1 }), "proceed");
  assert.equal(G.decideLegacyImport(undefined), "stale", "입력이 없으면 아무것도 하지 않는다");
  // 입력 전체 조합: 결과는 고정 목록 안이고, proceed이면 모든 조건이 맞다.
  for (const cur of [true, false]) for (const scopeReady of [true, false]) for (const raw of [null, "", "{", "[]", LEGACY_OK])
    for (const backupRequired of [true, false]) for (const backupConfirmed of [true, false, undefined]) for (const [localRev, expectedRev] of [[1, 1], [2, 1], [null, null], [1, null]]) {
      const i = { token: G.makeToken(g), guardState: cur ? g : { uid: "A", generation: 9 }, scopeReady, raw, backupRequired, backupConfirmed, localRev, expectedRev };
      const r = G.decideLegacyImport(i);
      assert.ok(G.LEGACY_IMPORT_DECISIONS.includes(r), JSON.stringify(i));
      if (r === "proceed") assert.ok(cur && scopeReady && raw === LEGACY_OK && (!backupRequired || (backupConfirmed === true && localRev === expectedRev && localRev != null)), JSON.stringify(i));
    }
});

test("8.5 decideLegacyCleanup: 내보내기 확인 + 같은 저장값 + 확인 두 번일 때만 proceed다", () => {
  const d = (o) => G.decideLegacyCleanup(o);
  assert.equal(d({ exportedRaw: "x", currentRaw: null, confirmCount: 2 }), "no_legacy_data");
  assert.equal(d({ exportedRaw: null, currentRaw: "x", confirmCount: 2 }), "export_not_confirmed");
  assert.equal(d({ exportedRaw: undefined, currentRaw: "x", confirmCount: 2 }), "export_not_confirmed");
  assert.equal(d({ exportedRaw: "x", currentRaw: "y", confirmCount: 2 }), "changed_after_export");
  assert.equal(d({ exportedRaw: "x", currentRaw: "x", confirmCount: 0 }), "need_confirm");
  assert.equal(d({ exportedRaw: "x", currentRaw: "x", confirmCount: 1 }), "need_confirm");
  assert.equal(d({ exportedRaw: "x", currentRaw: "x", confirmCount: 2 }), "proceed");
  assert.equal(d({ exportedRaw: "", currentRaw: "", confirmCount: 2 }), "proceed", "빈 문자열도 내보낸 값이다");
  assert.equal(d(undefined), "no_legacy_data");
  for (const r of [d({ exportedRaw: "x", currentRaw: "x", confirmCount: 1 }), d({ exportedRaw: 1, currentRaw: "x", confirmCount: 9 })]) assert.ok(G.LEGACY_CLEANUP_DECISIONS.includes(r));
});

test("8.5 연결부 고정: 이전 데이터 키는 읽기와 정리(삭제 한 곳)뿐이고, 자동으로 불러오지 않으며, 판단 함수를 먼저 거친다", () => {
  const raw = SRC("app.js");
  const a = stripComments(raw);
  assert.equal((a.match(/AG\.LEGACY_DB_KEY/g) || []).length, 2, "이전 키 사용은 읽기(readLegacyRaw)와 삭제 두 곳");
  assert.equal((a.match(/localStorage\.removeItem\(AG\.LEGACY_DB_KEY\)/g) || []).length, 1, "삭제는 한 곳");
  assert.equal((a.match(/localStorage\.getItem\(AG\.LEGACY_DB_KEY\)/g) || []).length, 1, "읽기는 한 곳");
  assert.doesNotMatch(a, /setItem\(\s*AG\.LEGACY_DB_KEY/, "이전 키에 쓰지 않는다");
  assert.doesNotMatch(a, /nomusa_db_v4/, "app.js는 키 문자열을 직접 쓰지 않는다(account-guard 상수 사용)");
  // 정리: 판단이 proceed일 때만 삭제하고, 삭제 전에 확인창이 두 개다.
  const cleanup = a.slice(a.indexOf("function legacyCleanupStart("), a.indexOf("window.legacyExport ="));
  assert.ok(cleanup.indexOf("if (d2 !== 'proceed')") >= 0 && cleanup.indexOf("if (d2 !== 'proceed')") < cleanup.indexOf("removeItem("), "삭제 전에 proceed 확인");
  assert.equal((cleanup.match(/customConfirm\(/g) || []).length, 2, "확인창 두 번");
  assert.ok(/AG\.decideLegacyCleanup\(\{ exportedRaw: legacyExportedRaw, currentRaw: readLegacyRaw\(\), confirmCount: n \}\)/.test(cleanup));
  // 가져오기: 판단 → 교체 순서이고, 이전 키는 지우지 않으며, 다른 범위로 가지 않는다.
  const apply = a.slice(a.indexOf("function legacyImportApply("), a.indexOf("function legacyImportStart("));
  assert.ok(apply.indexOf("AG.decideLegacyImport(") >= 0 && apply.indexOf("AG.decideLegacyImport(") < apply.indexOf("db = AG.buildScopeDb("), "교체 전에 판단");
  assert.doesNotMatch(apply, /removeItem|localStorage|saveAppDB|window\.CPLASync/, "가져오기는 이전 키·저장소·클라우드를 직접 건드리지 않는다(saveDB 한 경로)");
  assert.equal((a.match(/legacyImportApply\(/g) || []).length, 3, "정의 1 + 호출 2(백업 불필요/백업 확인 후)");
  const start = a.slice(a.indexOf("function legacyImportStart("), a.indexOf("const LEGACY_CLEANUP_MESSAGES"));
  assert.ok(start.indexOf("AG.makeToken(authGuard)") >= 0 && start.indexOf("AG.makeToken(authGuard)") < start.indexOf("customConfirm("), "확인창 전에 토큰");
  assert.ok(/appScopeHasData\(\)/.test(start) && /backupRequired: true, backupConfirmed: true, expectedRev: backedUpRev/.test(start), "현재 범위에 데이터가 있으면 백업 확인 뒤에만");
  assert.ok(/confirmBackupSaved\(\(\) => \{ backedUpRev = dbRev; return downloadBackupFile\(db, 'cpla_local_backup'\)/.test(start));
  // 내보내기: 가공 없이 원문 그대로, 사용자 확인 + 같은 저장값일 때만 완료로 기록.
  const exp = a.slice(a.indexOf("function legacyExport("), a.indexOf("const LEGACY_IMPORT_MESSAGES"));
  assert.ok(/downloadBackupFile\(null, 'cpla_legacy_backup', raw\)/.test(exp));
  assert.ok(/readLegacyRaw\(\) === raw/.test(exp) && exp.indexOf("confirmBackupSaved(") < exp.indexOf("legacyExportedRaw = raw"));
  // 자동 불러오기 없음: 범위 열기 쪽은 안내 함수만 부른다.
  assert.equal((a.match(/maybeShowLegacyNotice\(\)/g) || []).length, 2, "정의 1 + applyScope 호출 1");
  assert.ok(!/maybeShowLegacyNotice\(\)[^;]*legacyImport/.test(a), "안내가 가져오기를 직접 부르지 않는다");
  for (const s of ["이전 버전 데이터가 있습니다", "자동으로 불러오지 않았습니다", "클라우드에 올라가지 못한 변경이 이 데이터에만 남아 있을 수 있습니다", "'백업 파일로 내보내기'", "'지금 범위로 가져오기'", "'나중에'", "이전 버전 데이터는 지우지 않았습니다"]) assert.ok(raw.includes(s), "app.js에 없음: " + s);
  for (const f of ["legacyExport", "legacyImportStart", "legacyCleanupStart"]) assert.ok(a.includes("window." + f + " = " + f), "window에 노출: " + f);
  assert.ok(/renderLegacyDataSection\(\);\s*\n\s*maybeShowLegacyNotice\(\)/.test(a), "범위가 열린 뒤 설정 항목 갱신과 안내");
  assert.ok(/if \(id === 'settings'\) renderLegacyDataSection\(\)/.test(a), "설정 화면을 열 때 갱신");
});

test("8.5 account-guard 모듈은 이전 키를 읽거나 쓰지 않는다(상수와 순수 판단만)", () => {
  const g = stripComments(SRC("account-guard.js"));
  assert.doesNotMatch(g, /localStorage|sessionStorage|indexedDB|document\.|fetch\(/);
  for (const f of ["js/firebase.js", "js/exam-session.js", "js/study-library.js", "js/study-core.js", "js/study-idb.js"]) {
    const s = stripComments(readFileSync(new URL("../" + f, import.meta.url), "utf8"));
    assert.doesNotMatch(s, /nomusa_db_v4|LEGACY_DB_KEY/, f + "가 이전 키를 건드림");
  }
});

test("8.5 index.html: 이전 데이터 항목이 기본 숨김이고, 정리 버튼은 처음에 비활성이며, 스크립트 연결 순서가 맞다", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.equal((html.match(/id="legacy-data-section"/g) || []).length, 1);
  const sec = html.slice(html.indexOf('id="legacy-data-section"'));
  assert.ok(/id="legacy-data-section" class="hidden /.test(html), "기본 숨김");
  const section = sec.slice(0, sec.indexOf("</main>"));
  for (const h of ['onclick="legacyExport()"', 'onclick="legacyImportStart()"', 'id="legacy-cleanup-btn" onclick="legacyCleanupStart()" disabled']) assert.ok(section.includes(h), "없음: " + h);
  assert.ok(html.indexOf('id="legacy-data-section"') > html.indexOf('id="import-file-input"') && html.indexOf('id="legacy-data-section"') < html.indexOf("</main>"), "설정 화면의 데이터 관리 카드 안");
  const at = (s) => { const i = html.indexOf(s); assert.ok(i >= 0, "index.html에 없음: " + s); return i; };
  assert.ok(at("js/exam-session.js") < at("js/account-guard.js") && at("js/account-guard.js") < at("js/app.js"), "exam-session → account-guard → app");
  assert.match(html, /<script type="module" src="js\/firebase\.js\?v=[^"]+"><\/script>/, "firebase.js는 module");
  assert.ok(!html.includes("\uFEFF"), "BOM 없음");
});

// ───────────────────────── 운영·QA Firebase 연결 분리(환경 분기) ─────────────────────────

const PROD_HOST = "cpla-trainer.vercel.app";
const CFG_PROD = { apiKey: "k-prod", authDomain: "nomusa-trainer.firebaseapp.com", projectId: "nomusa-trainer", appId: "a-prod" };
const CFG_QA = { apiKey: "k-qa", authDomain: "cpla-trainer-qa.firebaseapp.com", projectId: "cpla-trainer-qa", appId: "a-qa" };
const CFGS = { prod: CFG_PROD, qa: CFG_QA };
const PREVIEW_OK = "cpla-qa-preview.vercel.app";
// Vercel QA Preview의 실제 승인 hostname(account-guard.js에 등록된 값과 정확히 같아야 한다).
const REAL_PREVIEW = "cpla-trainer-git-feature-study-cc51d6-jeonomusa-5245s-projects.vercel.app";
function guardWithPreview(hosts) {
  const src = SRC("account-guard.js");
  // 목록 내용이 비어 있든 실제 hostname이 들어 있든 선언 한 곳만 테스트용 목록으로 바꾼다.
  const decl = /var FIREBASE_PREVIEW_HOSTS = Object\.freeze\(\[[^\]]*\]\);/g;
  assert.equal((src.match(decl) || []).length, 1, "승인 Preview 목록 선언이 바뀌었다(테스트가 목록을 바꿔 끼우지 못함)");
  const sandbox = { window: {}, console, TextEncoder };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src.replace(decl, () => "var FIREBASE_PREVIEW_HOSTS = Object.freeze(" + JSON.stringify(hosts) + ");"), sandbox, { filename: "account-guard.js" });
  return sandbox.window.CPLAAccountGuard;
}
const GP = guardWithPreview([PREVIEW_OK]);

test("환경 분기: 승인 hostname만 prod·qa로 정해지고, 승인 Preview 목록은 실제 hostname 하나뿐이다", () => {
  assert.equal(G.firebaseEnvForHost(PROD_HOST), "prod");
  assert.equal(G.firebaseEnvForHost("localhost"), "qa");
  assert.equal(G.firebaseEnvForHost("127.0.0.1"), "qa");
  assert.equal(G.FIREBASE_PROD_HOST, PROD_HOST);
  assert.deepEqual(j(G.FIREBASE_PREVIEW_HOSTS), [REAL_PREVIEW], "승인된 Preview hostname은 이 하나뿐이다(추가·와일드카드 없음)");
  assert.equal(G.firebaseEnvForHost(REAL_PREVIEW), "qa");
  for (const list of [G.FIREBASE_LOCAL_HOSTS, G.FIREBASE_PREVIEW_HOSTS, G.FIREBASE_ENV_PROJECTS]) assert.ok(Object.isFrozen(list), "목록은 얼려 있다");
  same(G.FIREBASE_ENV_PROJECTS, { prod: "nomusa-trainer", qa: "cpla-trainer-qa" });
});

test("환경 분기: 미승인 hostname은 모두 null이다(접미·접두·포트·점·대소문자·프로토타입 키·비문자열)", () => {
  const bad = [
    "", " ", null, undefined, 0, 1, true, {}, [], ["localhost"], () => "localhost",
    "evil.com", "example.com", "cpla-trainer-git-main-x.vercel.app", "preview-abc.vercel.app", "vercel.app", "nomusa-trainer.firebaseapp.com", "nomusa-trainer.web.app",
    "0.0.0.0", "[::1]", "::1", "127.0.0.2", "127.0.0.1.nip.io", "localhost.evil.com", "sub.localhost", "evil-localhost",
    "__proto__", "constructor", "toString", "hasOwnProperty",
  ];
  for (const h of bad) assert.equal(G.firebaseEnvForHost(h), null, String(h));
  // 승인 주소에 흔한 변형을 붙이면 모두 거부된다(부분 일치·정규화 없음). 변형 없음("")일 때만 승인된다.
  const MUT = ["", "x", "-", ".", "..", " ", "\t", "\n", ":3000", ":443", "/", "/path", "?env=prod", "#qa", "@evil.com", "%00", ".evil.com"];
  for (const base of [PROD_HOST, "localhost", "127.0.0.1", REAL_PREVIEW]) for (const m of MUT) for (const side of ["pre", "post"]) {
    const h = side === "post" ? base + m : m + base;
    const r = G.firebaseEnvForHost(h);
    if (m === "") assert.notEqual(r, null, h);
    else assert.equal(r, null, JSON.stringify(h));
  }
  for (const h of [PROD_HOST.toUpperCase(), "LOCALHOST", "Localhost"]) assert.equal(G.firebaseEnvForHost(h), null, "브라우저는 hostname을 소문자로 주므로 대소문자 변형은 승인하지 않는다: " + h);
});

test("환경 분기: selectFirebaseConfig — 운영 hostname → 운영 설정, localhost·127.0.0.1 → QA 설정", () => {
  const p = G.selectFirebaseConfig(PROD_HOST, CFGS);
  assert.equal(p.ok, true); assert.equal(p.env, "prod"); assert.equal(p.config.projectId, "nomusa-trainer");
  for (const h of ["localhost", "127.0.0.1"]) {
    const r = G.selectFirebaseConfig(h, CFGS);
    assert.equal(r.ok, true, h); assert.equal(r.env, "qa"); assert.equal(r.config.projectId, "cpla-trainer-qa");
  }
});

test("환경 분기: 미승인 hostname은 설정을 돌려주지 않는다(운영 설정으로도 대신하지 않는다)", () => {
  for (const h of ["evil.com", "preview-abc.vercel.app", "cpla-trainer-git-x.vercel.app", "", null, undefined, "x." + PROD_HOST]) {
    const r = G.selectFirebaseConfig(h, CFGS);
    assert.equal(r.ok, false, String(h)); assert.equal(r.reason, "unapproved_host"); assert.equal(r.env, null);
    assert.equal("config" in r, false, "차단 결과에는 설정이 없다");
  }
});

test("환경 분기: QA 설정이 없거나 잘못되면 차단하고 운영 설정으로 대신하지 않는다", () => {
  const cases = [
    ["없음(undefined)", { prod: CFG_PROD }, "missing_config"],
    ["null", { prod: CFG_PROD, qa: null }, "missing_config"],
    ["문자열", { prod: CFG_PROD, qa: "x" }, "missing_config"],
    ["configs 자체가 없음", undefined, "missing_config"],
    ["프로토타입으로만 존재", Object.assign(Object.create({ qa: CFG_QA }), { prod: CFG_PROD }), "missing_config"],
    ["apiKey 빈 값", { prod: CFG_PROD, qa: { ...CFG_QA, apiKey: "" } }, "invalid_config"],
    ["appId 없음", { prod: CFG_PROD, qa: { ...CFG_QA, appId: undefined } }, "invalid_config"],
    ["projectId 숫자", { prod: CFG_PROD, qa: { ...CFG_QA, projectId: 1 } }, "invalid_config"],
    ["QA 자리에 운영 설정", { prod: CFG_PROD, qa: CFG_PROD }, "project_mismatch"],
    ["projectId만 운영 값", { prod: CFG_PROD, qa: { ...CFG_QA, projectId: "nomusa-trainer" } }, "project_mismatch"],
    ["authDomain이 운영 값", { prod: CFG_PROD, qa: { ...CFG_QA, authDomain: CFG_PROD.authDomain } }, "project_mismatch"],
    ["다른 프로젝트", { prod: CFG_PROD, qa: { ...CFG_QA, projectId: "other", authDomain: "other.firebaseapp.com" } }, "project_mismatch"],
  ];
  for (const host of ["localhost", "127.0.0.1"]) for (const [name, cfgs, reason] of cases) {
    const r = G.selectFirebaseConfig(host, cfgs);
    assert.equal(r.ok, false, host + " / " + name);
    assert.equal(r.reason, reason, host + " / " + name);
    assert.equal(r.env, "qa");
    assert.equal("config" in r, false, name + ": 어떤 설정도 돌려주지 않는다");
  }
  // 반대로 운영 자리에 QA 설정이 들어가도 운영 hostname은 연결하지 않는다.
  const r = G.selectFirebaseConfig(PROD_HOST, { prod: CFG_QA, qa: CFG_QA });
  assert.equal(r.ok, false); assert.equal(r.reason, "project_mismatch");
  assert.equal(G.selectFirebaseConfig(PROD_HOST, { qa: CFG_QA }).reason, "missing_config", "운영 설정이 없으면 QA 설정으로 대신하지 않는다");
});

test("환경 분기: 승인된 Preview hostname은 QA 설정이고, 그 밖의 vercel.app은 계속 차단된다. 운영 hostname은 목록에 넣어도 운영이다", () => {
  const r = GP.selectFirebaseConfig(PREVIEW_OK, CFGS);
  assert.equal(r.ok, true); assert.equal(r.env, "qa"); assert.equal(r.config.projectId, "cpla-trainer-qa");
  for (const h of ["other-preview.vercel.app", "x." + PREVIEW_OK, PREVIEW_OK + ".", "vercel.app", "cpla-qa-preview.vercel.app:443"]) assert.equal(GP.selectFirebaseConfig(h, CFGS).ok, false, h);
  assert.equal(guardWithPreview([PROD_HOST]).firebaseEnvForHost(PROD_HOST), "prod", "운영 hostname을 Preview 목록에 실수로 넣어도 QA가 되지 않는다");
  // 코드의 승인 목록은 정확한 전체 hostname만 허용하는 형식이다(와일드카드·운영 주소 금지).
  for (const h of j(G.FIREBASE_PREVIEW_HOSTS)) {
    assert.match(h, /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.vercel\.app$/, h);
    assert.notEqual(h, PROD_HOST);
  }
});

test("환경 분기: 실제 승인 Preview hostname은 QA 설정에만 연결되고, 유사 hostname은 모두 차단된다", () => {
  const r = G.selectFirebaseConfig(REAL_PREVIEW, CFGS);
  assert.equal(r.ok, true); assert.equal(r.env, "qa"); assert.equal(r.config.projectId, "cpla-trainer-qa"); assert.equal(r.config.authDomain, "cpla-trainer-qa.firebaseapp.com");
  // QA 설정이 없거나 운영 값이면 운영 설정으로 대신하지 않고 거부한다.
  assert.equal(G.selectFirebaseConfig(REAL_PREVIEW, { prod: CFG_PROD }).reason, "missing_config");
  assert.equal(G.selectFirebaseConfig(REAL_PREVIEW, { prod: CFG_PROD, qa: CFG_PROD }).reason, "project_mismatch");
  const similar = [
    "cpla-trainer-git-main-jeonomusa-5245s-projects.vercel.app", // 같은 프로젝트의 다른 브랜치 Preview
    "cpla-trainer-git-feature-study-cc51d6-jeonomusa-5245s-project.vercel.app", // 철자 한 글자 차이
    "cpla-trainer-git-feature-study-cc51d6-jeonomusa-5245s-projects.vercel.app.evil.com",
    "cpla-trainer-git-feature-study-cc51d6-other-5245s-projects.vercel.app",
    "cpla-trainer-git-feature-study-jeonomusa-5245s-projects.vercel.app",
    "cpla-trainer-git-feature-study-cc51d6-jeonomusa-5245s-projects.vercel.com",
    "cpla-trainer-git-feature-study-cc51d6-jeonomusa-5245s-projects",
    "cpla-trainer-git-feature-study-cc51d6-jeonomusa-5245s-projects.vercel.app.",
    "x." + REAL_PREVIEW, REAL_PREVIEW + ":443", REAL_PREVIEW.toUpperCase(), REAL_PREVIEW.replace("vercel.app", "vercel.app.evil.com"),
    "*.vercel.app", "*" + REAL_PREVIEW.slice(REAL_PREVIEW.indexOf("-jeonomusa")),
  ];
  for (const h of similar) {
    assert.equal(G.firebaseEnvForHost(h), null, h);
    const s = G.selectFirebaseConfig(h, CFGS);
    assert.equal(s.ok, false, h); assert.equal(s.reason, "unapproved_host", h); assert.equal("config" in s, false, h);
  }
});

function badgeEl() { const cls = new Set(["hidden"]); return { textContent: "", title: "", classList: { add: (...c) => c.forEach((x) => cls.add(x)), remove: (...c) => c.forEach((x) => cls.delete(x)), has: (c) => cls.has(c) } }; }

test("firebase.js 실행: 환경별 initializeApp 대상 — 운영 hostname → nomusa-trainer, localhost·127.0.0.1·승인 Preview → cpla-trainer-qa", () => {
  const targets = [[PROD_HOST, "prod", "nomusa-trainer"], ["localhost", "qa", "cpla-trainer-qa"], ["127.0.0.1", "qa", "cpla-trainer-qa"], [REAL_PREVIEW, "qa", "cpla-trainer-qa"]];
  for (const [hostname, env, project] of targets) {
    const h = makeFirebaseHarness({ hostname });
    assert.equal(h.initCfgs.length, 1, hostname + ": 초기화는 한 번");
    assert.equal(h.initCfgs[0].projectId, project, hostname);
    assert.equal(h.initCfgs[0].authDomain, project + ".firebaseapp.com");
    assert.equal(h.win.CPLAFirebaseEnv.env, env); assert.equal(h.win.CPLAFirebaseEnv.blocked, false);
    assert.equal(h.authUnavailable, 0);
  }
  const h = makeFirebaseHarness({ hostname: PREVIEW_OK, guard: GP });
  assert.equal(h.initCfgs.length, 1); assert.equal(h.initCfgs[0].projectId, "cpla-trainer-qa");
  assert.equal(makeFirebaseHarness({ hostname: "other-preview.vercel.app", guard: GP, expectBlocked: true }).initCfgs.length, 0, "승인 목록에 없는 Preview는 차단");
});

test("firebase.js 실행: 미승인 hostname은 Firebase를 초기화하지 않고 로컬 모드로 열며, 로그인·업로드·수신이 없다", () => {
  for (const hostname of ["preview-abc.vercel.app", "evil.example.com", "cpla-trainer.vercel.app.evil.com", "", null]) {
    const els = { "env-badge": badgeEl(), "auth-status": { textContent: "연결 확인 중..." } };
    const h = makeFirebaseHarness({ hostname, els, expectBlocked: true });
    const name = JSON.stringify(hostname);
    assert.equal(h.initCfgs.length, 0, name + ": initializeApp 호출 없음(어떤 프로젝트에도 연결하지 않음)");
    assert.equal(h.win.CPLASync, undefined, name);
    assert.equal(h.authCb, null, name + ": 인증 구독 없음");
    assert.equal(h.snapCb, null, name + ": 수신 구독 없음");
    assert.equal(h.authUnavailable, 1, name + ": 인증 대기를 풀고 로컬 모드로 연다");
    assert.equal(h.win.CPLAFirebaseEnv.blocked, true); assert.equal(h.win.CPLAFirebaseEnv.env, null); assert.equal(h.win.CPLAFirebaseEnv.reason, "unapproved_host");
    assert.equal(h.win.CPLAFirebaseEnv.projectId, null);
    assert.equal(els["env-badge"].textContent, "클라우드 차단"); assert.equal(els["env-badge"].classList.has("hidden"), false);
    assert.match(els["auth-status"].textContent, /클라우드 연결 차단/);
    h.win.loginWithGoogle();
    assert.equal(h.alerts.length, 1); assert.match(h.alerts[0], /차단/);
    assert.doesNotThrow(() => { h.win.triggerCloudSave(); h.win.logoutGoogle(); });
    assert.ok(Object.isFrozen(h.win.CPLAFirebaseEnv), "환경 정보는 바꿀 수 없다");
  }
});

test("firebase.js 실행: QA 설정이 잘못돼도 운영으로 연결하지 않고 차단한다(localhost·127.0.0.1)", () => {
  const variants = {
    "QA projectId가 운영 값": FB_SRC.replace('projectId: "cpla-trainer-qa"', 'projectId: "nomusa-trainer"'),
    "QA apiKey 빈 값": FB_SRC.replace(/(const qaFirebaseConfig = \{\s*apiKey: )"[^"]*"/, '$1""'),
    "QA 설정 삭제": FB_SRC.replace(/const qaFirebaseConfig = \{[\s\S]*?\};/, "const qaFirebaseConfig = null;"),
    "QA authDomain이 운영 값": FB_SRC.replace('authDomain: "cpla-trainer-qa.firebaseapp.com"', 'authDomain: "nomusa-trainer.firebaseapp.com"'),
  };
  for (const [name, src] of Object.entries(variants)) {
    assert.notEqual(src, FB_SRC, name + ": 변형이 적용되지 않았다(테스트 무효)");
    for (const hostname of ["localhost", "127.0.0.1"]) {
      const h = makeFirebaseHarness({ hostname, src, expectBlocked: true });
      assert.equal(h.initCfgs.length, 0, name + " / " + hostname + ": 어떤 설정으로도 초기화하지 않는다(운영 포함)");
      assert.equal(h.win.CPLAFirebaseEnv.blocked, true);
      assert.equal(h.win.CPLAFirebaseEnv.env, "qa");
      assert.equal(h.authUnavailable, 1, "로컬 모드로 열린다");
      assert.equal(h.win.CPLASync, undefined);
    }
  }
  // 운영 hostname에서 운영 설정이 잘못돼도 QA로 연결하지 않는다.
  const noProd = FB_SRC.replace('projectId: "nomusa-trainer"', 'projectId: "x"');
  assert.notEqual(noProd, FB_SRC);
  const h = makeFirebaseHarness({ hostname: PROD_HOST, src: noProd, expectBlocked: true });
  assert.equal(h.initCfgs.length, 0);
});

test("firebase.js 실행: QA 환경 표시 배지는 QA에서만 보이고, 운영에서는 숨겨져 있다", () => {
  const qa = badgeEl(); makeFirebaseHarness({ hostname: "localhost", els: { "env-badge": qa } });
  assert.equal(qa.textContent, "QA"); assert.equal(qa.classList.has("hidden"), false); assert.match(qa.title, /QA 환경/); assert.match(qa.title, /cpla-trainer-qa/);
  const prod = badgeEl(); makeFirebaseHarness({ hostname: PROD_HOST, els: { "env-badge": prod } });
  assert.equal(prod.textContent, ""); assert.equal(prod.classList.has("hidden"), true, "운영 화면에는 표시가 없다");
  // 배지 요소가 없어도 초기화는 계속된다.
  assert.equal(makeFirebaseHarness({ hostname: "localhost" }).initCfgs.length, 1);
});

test("연결부 고정(환경 분기): initializeApp은 한 곳이고 선택 결과만 쓰며, 입력은 hostname뿐이다. 설정 값은 보존된다", () => {
  const raw = SRC("firebase.js");
  const fb = stripComments(raw);
  assert.equal((fb.match(/initializeApp\(/g) || []).length, 1, "초기화 지점은 한 곳");
  assert.ok(fb.includes("initializeApp(sel.config)"), "선택된 설정만 쓴다");
  const iSel = fb.indexOf("AG.selectFirebaseConfig("), iThrow = fb.indexOf("if (!sel.ok) throw"), iInit = fb.indexOf("initializeApp(sel.config)");
  assert.ok(iSel > 0 && iSel < iThrow && iThrow < iInit, "선택 → 차단 → 초기화 순서");
  assert.ok(fb.includes("AG.selectFirebaseConfig(window.location && window.location.hostname, { prod: prodFirebaseConfig, qa: qaFirebaseConfig })"), "입력은 hostname과 두 설정뿐");
  assert.doesNotMatch(fb.slice(iSel, iInit), /location\.(search|hash|href)|URLSearchParams|localStorage|sessionStorage|document\./, "URL 파라미터·저장소는 환경 입력이 아니다");
  assert.doesNotMatch(fb, /URLSearchParams|location\.search|location\.hash/, "firebase.js 어디에서도 URL 파라미터로 분기하지 않는다");
  assert.equal((fb.match(/prodFirebaseConfig/g) || []).length, 2, "운영 설정은 정의와 선택 입력 한 곳에서만 쓰인다(fallback 없음)");
  assert.equal((fb.match(/qaFirebaseConfig/g) || []).length, 2);
  assert.doesNotMatch(fb, /(?:\?|\|\||\?\?)\s*prodFirebaseConfig/, "운영 설정으로의 대체 경로 없음");
  assert.doesNotMatch(fb, /\bfirebaseConfig\b/, "예전 단일 설정 이름이 남지 않음");
  // 운영 설정은 값 그대로, QA 설정은 지정한 프로젝트 값이다.
  const prod = fb.slice(fb.indexOf("const prodFirebaseConfig"), fb.indexOf("const qaFirebaseConfig"));
  for (const s of ['authDomain: "nomusa-trainer.firebaseapp.com"', 'projectId: "nomusa-trainer"', 'storageBucket: "nomusa-trainer.firebasestorage.app"', 'messagingSenderId: "361338496072"', 'appId: "1:361338496072:web:798c1a6695cbfab5a7647d"']) assert.ok(prod.includes(s), "운영 설정 변경됨: " + s);
  const qa = fb.slice(fb.indexOf("const qaFirebaseConfig"), fb.indexOf("function showEnvBadge"));
  for (const s of ['authDomain: "cpla-trainer-qa.firebaseapp.com"', 'projectId: "cpla-trainer-qa"', 'storageBucket: "cpla-trainer-qa.firebasestorage.app"', 'messagingSenderId: "1086462513099"', 'appId: "1:1086462513099:web:2823d08a9c36e6355f304e"']) assert.ok(qa.includes(s), "QA 설정 값 불일치: " + s);
  assert.match(qa, /apiKey: "AIza[0-9A-Za-z_-]{35}"/);
  // SDK 버전·가져오기는 그대로, 새 의존성 없음.
  assert.equal((raw.match(/^\s*import .*firebasejs\/11\.6\.1\//gm) || []).length, 3, "Firebase SDK 11.6.1 가져오기 3개");
  assert.equal((raw.match(/^\s*import /gm) || []).length, 3, "다른 가져오기(새 의존성) 없음");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies, undefined); assert.equal(pkg.devDependencies, undefined);
  // 차단 때도 로컬 모드·인증 대기 해제 경로를 쓴다.
  assert.ok(/catch\(e\) \{[\s\S]*?markAuthUnavailable\(\)/.test(fb), "초기화 실패(차단 포함) 시 로컬 모드로 연다");
});

test("index.html(환경 분기): 환경 배지는 기본 숨김이며 헤더 안에 있고, 캐시 버전이 올라갔다", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.equal((html.match(/id="env-badge"/g) || []).length, 1);
  assert.match(html, /id="env-badge" class="[^"]*\bhidden\b[^"]*"><\/div>/);
  const hdr = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
  assert.ok(hdr.includes('id="env-badge"'), "모든 화면에 공통인 헤더 안");
  // 2D(기록 분리)에서 firebase.js를 20261220a, app.js를 20261220b(충돌 보완)로, 2E(학습자료 분리)에서 둘 다 20261221a로 올렸다.
  // 2F-2(초기화 세대·잠금)에서 firebase.js·app.js를 20261225a로 올렸다.
  assert.match(html, /js\/account-guard\.js\?v=20261219b/); assert.match(html, /js\/firebase\.js\?v=20261225a/);
  assert.ok(!/js\/(account-guard|firebase)\.js\?v=20261218/.test(html) && !/js\/firebase\.js\?v=(20261219a|20261220a|20261221a)/.test(html), "이전 캐시 버전이 남지 않음");
  // 2E 보완(동시 수정 보호)에서 app.js를 20261222a로, 2F-1(백업·복구·삭제 자료 복원)에서 20261224a로 올렸다.
  // 5단계 QA 결함 수정(자료 선택 체크박스)에서 app.js를 20261229b로 올렸다.
  // 6단계(회차 응시와 기록 관리)에서 app.js를 20261230a로, 7단계(UI/UX)에서 20261231a로, 7단계 보완에서 20261231b로 올렸다.
  // 7단계 잔여 수정에서 20261231d로 올렸다.
  assert.match(html, /js\/app\.js\?v=20261231d/); assert.ok(!/js\/app\.js\?v=(2026121(8c|9a)|20261220a|20261220b|20261221a|20261222a|20261224a|20261225a|20261229a|20261229b|20261230a|20261231a|20261231b)/.test(html), "app.js 이전 캐시 버전이 남지 않음");
});

// ───────────────────────── 충돌 해결 뒤 화면 갱신(실기 QA M5) ─────────────────────────
// 결함: 클라우드 데이터를 쓰도록 고른 뒤 데이터는 바뀌었지만, 열려 있는 카드 관리 목록(#fc-list)이 다시 그려지지 않아 카드 A가 계속 보였다(F5 후 정상).
// 원인: rerenderAppPage가 카드 화면에서 renderDueFlashcards만 불렀고, 이 함수는 #fc-list를 갱신하지 않는다.

const CARD_A = { id: "A", subject: "민법", front: "카드 A" };
const CARD_B = { id: "B", subject: "민법", front: "카드 B" };
const DBC_BASE = () => ({ ...DEF(), flashcards: [] });
const DBC_LOCAL = () => ({ ...DEF(), flashcards: [CARD_A] }); // 일반 창(오프라인)에서 만든 카드
const DBC_CLOUD = () => ({ ...DEF(), flashcards: [CARD_B] }); // 시크릿 창에서 만들어 클라우드에 저장된 카드
const cardIds = (h) => h.app.db.flashcards.map((c) => c.id);

/** 실제 app.js의 rerenderAppPage·refreshOpenFcList를 firebase.js에 연결한다. 각 렌더 함수는 그 시점의 메모리 DB 카드 id를 화면 값으로 남긴다. */
function cardScreen(h, ui) {
  const view = { due: ["A"], list: ["A"], dashboard: null, navigated: [] };
  const el = (id) => ({ classList: { contains: (c) => (id === "page-" + ui.page && c === "active") || (id === "fc-manager-view" && c === "hidden" && !ui.managerOpen) } });
  const scope = {
    document: { getElementById: el }, window: {},
    renderDashboard: () => { view.dashboard = cardIds(h); }, renderDueFlashcards: () => { view.due = cardIds(h); }, renderFcList: () => { view.list = cardIds(h); },
    updateExamQList() {}, renderOutlineList() {}, navigate: (p) => view.navigated.push(p),
  };
  const { rerenderAppPage } = loadAppFns(["refreshOpenFcList", "rerenderAppPage"], scope);
  h.win.rerenderAppPage = (leave) => { h.rerenders = (h.rerenders || 0) + 1; rerenderAppPage(leave); };
  return view;
}

/** 카드 A(이 기기, 미동기화)와 카드 B(클라우드)가 충돌한 장면. */
async function cardConflictScene(ui) {
  const h = makeFirebaseHarness();
  h.store.set(GH.syncKey("A"), JSON.stringify({ baseHash: await h.hash(DBC_BASE()) }));
  h.app.db = GH.buildScopeDb(DEF(), DBC_LOCAL());
  h.cloudDoc = { db: DBC_CLOUD() };
  h.login("A"); h.snap(DBC_CLOUD()); await settle();
  assert.equal(h.state(), "conflict");
  return { h, view: cardScreen(h, ui) };
}

test("화면 갱신(M5): 클라우드 데이터 사용 — 새로고침 없이 열려 있는 카드 목록과 복습 대상이 카드 B로 바뀐다", async () => {
  const { h, view } = await cardConflictScene({ page: "flashcard", managerOpen: true });
  same(view.list, ["A"]); same(view.due, ["A"]);
  const backup = clone(h.app.db); // 사용자가 [저장했습니다]를 누른 시점의 이 기기 데이터(백업 파일 내용)
  const sync = h.win.CPLASync;
  assert.equal(sync.resolveUseCloud(sync.getConflict(), { backupConfirmed: true, localRev: h.app.rev }).ok, true);
  same(cardIds(h), ["B"]);
  same(view.list, ["B"], "카드 관리 목록(#fc-list)");
  same(view.due, ["B"], "복습 대상");
  assert.equal(h.rerenders, 1, "교체 뒤 한 번 그린다");
  same(backup.flashcards.map((c) => c.id), ["A"], "백업에는 카드 A가 남아 있다");
  assert.equal(h.state(), "synced"); assert.equal(h.writes, 0, "클라우드는 바꾸지 않는다");
  same(h.cloudDoc.db.flashcards.map((c) => c.id), ["B"]);
});

test("화면 갱신(M5): 카드 관리 목록이 닫혀 있으면 목록은 그리지 않고 복습 대상만 갱신한다. 다른 화면도 새 데이터로 그린다", async () => {
  const closed = await cardConflictScene({ page: "flashcard", managerOpen: false });
  const s1 = closed.h.win.CPLASync;
  assert.equal(s1.resolveUseCloud(s1.getConflict(), { backupConfirmed: true, localRev: closed.h.app.rev }).ok, true);
  same(closed.view.due, ["B"]); same(closed.view.list, ["A"], "닫힌 목록은 열 때(toggleFcManager) 그려진다");
  const dash = await cardConflictScene({ page: "dashboard", managerOpen: true });
  const s2 = dash.h.win.CPLASync;
  assert.equal(s2.resolveUseCloud(s2.getConflict(), { backupConfirmed: true, localRev: dash.h.app.rev }).ok, true);
  same(dash.view.dashboard, ["B"]); same(dash.view.due, ["A"], "보이지 않는 카드 화면은 건드리지 않는다(들어올 때 navigate가 그린다)");
});

test("화면 갱신(M5): 이 기기 데이터 유지 — 화면의 카드 A가 그대로이고 클라우드가 A로 바뀐다(어느 렌더도 B를 보이지 않는다)", async () => {
  const { h, view } = await cardConflictScene({ page: "flashcard", managerOpen: true });
  const sync = h.win.CPLASync;
  const r = await sync.resolveKeepLocal(sync.getConflict(), { backupConfirmed: true });
  assert.equal(r.ok, true);
  same(cardIds(h), ["A"]); same(view.list, ["A"]); same(view.due, ["A"]);
  same(h.cloudDoc.db.flashcards.map((c) => c.id), ["A"]);
  assert.equal(h.state(), "synced"); assert.equal(sync.getConflict(), null);
});

test("화면 갱신(M5): 보호 로직은 그대로 — 백업 미확인·백업 뒤 변경·계정 전환이면 데이터도 화면도 바뀌지 않는다", async () => {
  const { h, view } = await cardConflictScene({ page: "flashcard", managerOpen: true });
  const sync = h.win.CPLASync;
  const t = sync.getConflict();
  const before = world(h);
  assert.equal(sync.resolveUseCloud(t, { localRev: h.app.rev }).reason, "backup_not_confirmed");
  assert.equal(sync.resolveUseCloud(t, { backupConfirmed: true, localRev: h.app.rev - 1 }).reason, "local_changed");
  assert.equal(world(h), before);
  same(view.list, ["A"]); same(view.due, ["A"]);
  assert.equal(h.rerenders, undefined, "거부된 해결은 화면도 다시 그리지 않는다");
  assert.ok(sync.getConflict(), "충돌은 그대로 남는다");
});

test("화면 갱신(M5): 계정 전환(rerenderAppPage(true))에서도 열려 있는 카드 목록이 새 범위 데이터로 바뀌고, 시험·결과 화면은 대시보드로 나간다", () => {
  const mk = (page) => { const x = { app: { db: { flashcards: [CARD_B] } }, win: {} }; return { x, view: cardScreen(x, { page, managerOpen: true }) }; };
  const f = mk("flashcard");
  f.x.win.rerenderAppPage(true);
  same(f.view.list, ["B"]); same(f.view.due, ["B"]); same(f.view.navigated, []);
  for (const page of ["exam", "result"]) {
    const e = mk(page);
    e.x.win.rerenderAppPage(true);
    same(e.view.navigated, ["dashboard"], page); same(e.view.list, ["A"], "화면을 떠나므로 목록을 그리지 않는다");
  }
});

test("화면 갱신(M5): 다른 화면에 갔다가 카드 화면으로 돌아올 때도 열려 있는 카드 관리 목록을 다시 그린다", () => {
  let open = true; const log = [];
  const el = (id) => ({ dataset: {}, classList: { add() {}, remove() {}, contains: (c) => id === "fc-manager-view" && c === "hidden" && !open } });
  const scope = {
    exitFullScreen() {}, toggleExamPassage() {}, placePassageForFullscreen() {}, updateConvertInputUi() {}, renderLegacyDataSection() {},
    updateExamQList() {}, renderOutlineList() {}, renderDashboard() {},
    renderDueFlashcards: () => log.push("due"), renderFcList: () => log.push("list"),
    document: { getElementById: el, querySelectorAll: () => [] }, window: {},
  };
  const { navigate } = loadAppFns(["refreshOpenFcList", "navigate"], scope);
  navigate("flashcard"); same(log, ["due", "list"]);
  log.length = 0; open = false; navigate("flashcard"); same(log, ["due"], "닫혀 있으면 목록은 그리지 않는다");
});

test("화면 갱신(M5): 연결부 고정 — 클라우드 데이터 사용은 메모리 DB 교체 → 상태 갱신 → 화면 갱신 순서이고, 모든 화면 갱신 경로가 refreshOpenFcList를 거친다", () => {
  const fb = stripComments(SRC("firebase.js"));
  const use = fb.slice(fb.indexOf("const resolveUseCloud"), fb.indexOf("window.CPLASync ="));
  const iRep = use.indexOf("window.replaceAppDB("), iState = use.indexOf("setCloudState("), iRender = use.indexOf("window.rerenderAppPage(");
  assert.ok(iRep > 0 && iRep < iState && iState < iRender, "교체 → 상태 → 화면");
  const a = stripComments(SRC("app.js"));
  assert.equal((a.match(/refreshOpenFcList\(\)/g) || []).length, 3, "정의 1 + rerenderAppPage 1 + navigate 1");
  assert.ok(/if \(active\('flashcard'\)\) \{ renderDueFlashcards\(\); refreshOpenFcList\(\); \}/.test(a), "rerenderAppPage");
  assert.ok(/if \(id === 'flashcard'\) \{ renderDueFlashcards\(\); refreshOpenFcList\(\); \}/.test(a), "navigate");
});
