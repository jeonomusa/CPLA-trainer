/**
 * Phase 2.1 작업 2.32 — 빨간펜 6,000자 초과 시 첨삭 요청 차단(보호 예외, 제한적 승인)
 *
 * - 배포 파일 js/redpen.js 를 vm 으로 그대로 읽는다. 모의 fetch 는 이 테스트의 sandbox 에만 있고 앱 코드는 fetch 를 가로채지 않는다.
 * - 기준 비교는 `git show 7dd4c9a:js/redpen.js`(변경 전 파일)와 한다.
 * - 릴리스 점검 예외는 저장소 복사본(임시 폴더)에서만 일부러 깨뜨려 확인한다. 실제 작업 트리는 건드리지 않는다.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { int, rng, text } from "./helpers/prop.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BASE = "7dd4c9a";

function git(args, cwd = ROOT) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function loadClassic(rel, name) {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL(rel, import.meta.url), "utf8"), sandbox);
  assert.ok(sandbox.window[name], name + " 가 노출되어야 합니다");
  return sandbox.window[name];
}

const SL = loadClassic("../js/sheet-layout.js", "CPLASheetLayout");
const M = loadClassic("../js/redpen-matcher.js", "CPLARedPenMatcher");
const CORE = loadClassic("../js/study-core.js", "CPLAStudyCore");
const CURRENT_SRC = readFileSync(new URL("../js/redpen.js", import.meta.url), "utf8");
const BASE_SRC = git(["show", BASE + ":js/redpen.js"]);

const flush = () => new Promise((resolve) => setImmediate(resolve));
const okResult = () => ({ inlineAnnotations: [], missingNotes: [], generalNotes: [], nextActions: [] });

/** redpen.js 를 최소 DOM 스텁과 모의 fetch(요청 기록) 와 함께 읽는다. */
function makeView(src, opts = {}) {
  const els = new Map();
  const makeEl = (id) => ({
    id, innerHTML: "", textContent: "", dataset: {}, style: {}, disabled: false,
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {}, getAttribute() { return null; }, addEventListener() {},
    querySelectorAll() { return []; }, querySelector() { return null; }, closest() { return null; },
    getBoundingClientRect() { return { height: 0, width: 0, top: 0, right: 0 }; },
  });
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id));
    return els.get(id);
  };
  const calls = [];
  let prints = 0;
  const win = { CPLASheetLayout: SL, CPLARedPenMatcher: M, addEventListener() {}, print() { prints++; }, innerWidth: 390 };
  if (opts.core) win.CPLAStudyCore = opts.core;
  if (opts.origRender) win.renderExamResult = opts.origRender;
  const sandbox = {
    window: win,
    document: { getElementById: getEl, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} },
    console,
    fetch(url, init) {
      calls.push({ url, body: init && init.body });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(okResult()) });
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: "redpen.js" });
  return { api: win.CPLARedPen, win, root: getEl("result-redpen-view"), printBtn: getEl("rp-print-btn"), calls, get prints() { return prints; } };
}

function recordOf(question) {
  return {
    subject: "노동법",
    score: 60,
    question,
    fullAnswer: "근로기준법 제23조에 따라 사용자는 정당한 이유 없이 해고하지 못한다.\n한편 징계는 절차가 정당해야 한다.",
    feedback: { verdict: "보통", deductions: ["절차 서술 부족"] },
  };
}

/** 정확히 len 자(UTF-16 코드 단위)인 문제. 한글·이모지·따옴표·제어 문자가 섞인다. */
function questionOf(len, seed) {
  if (!len) return "";
  const s = text(rng(seed), { min: 50, max: 300 });
  return s.repeat(Math.ceil(len / s.length)).slice(0, len);
}

async function openTab(src, question, opts) {
  const v = makeView(src, opts);
  v.api.onResultRendered(recordOf(question));
  v.api.setTab("redpen");
  await flush();
  return v;
}

const NOTICE_RE = /첨삭을 제공하지 않습니다/;
const digits = (html) => html.replace(/,/g, "");

// ---------------------------------------------------------------- 6,000자 이하: 기존 동작

test("6,000자 이하: 요청 1회, 요청 본문이 변경 전(7dd4c9a) 파일과 같다", async () => {
  const lengths = [0, 1, 5999, 6000];
  for (let i = 0; i < 20; i++) lengths.push(int(rng(0x5eed + i), 1, 6000));
  for (const [i, len] of lengths.entries()) {
    const q = questionOf(len, 0x5eed + i);
    const cur = await openTab(CURRENT_SRC, q);
    const old = await openTab(BASE_SRC, q);
    const label = "길이 " + len + " seed=" + (0x5eed + i);
    assert.equal(cur.calls.length, 1, label + " 요청 횟수");
    assert.equal(old.calls.length, 1, label + " 기준 요청 횟수");
    assert.equal(cur.calls[0].url, "/api/annotate-answer", label);
    assert.equal(cur.calls[0].body, old.calls[0].body, label + " 요청 본문");
    assert.equal(JSON.parse(cur.calls[0].body).question.length, len, label + " 본문 문제 길이");
    assert.ok(!NOTICE_RE.test(cur.root.innerHTML), label + " 안내가 보이면 안 된다");
  }
});

test("정확히 6,000자: 요청이 발생하고 본문의 문제 길이가 6,000이다", async () => {
  const v = await openTab(CURRENT_SRC, questionOf(6000, 1));
  assert.equal(v.calls.length, 1);
  assert.equal(JSON.parse(v.calls[0].body).question.length, 6000);
});

// ---------------------------------------------------------------- 6,001자 이상: 차단과 안내

test("6,001·7,999·8,000자: 요청 0회, 사유 안내, 재시도 버튼 없음, 인쇄 버튼 활성", async () => {
  for (const len of [6001, 7999, 8000]) {
    const v = await openTab(CURRENT_SRC, questionOf(len, len));
    const html = v.root.innerHTML;
    assert.equal(v.calls.length, 0, len + "자 요청 횟수");
    assert.ok(NOTICE_RE.test(html), len + "자 안내");
    assert.ok(digits(html).includes(String(len)), len + "자 실제 길이 표시");
    assert.ok(digits(html).includes("6000"), "한도 표시");
    assert.ok(html.includes("공통 지문"), "합성 문제 설명");
    assert.ok(html.includes("채점에는 전체 문제가 사용되었으며 채점과 결과는 정상입니다"), "채점 정상 안내");
    assert.ok(html.includes("rp-status-info"), "안내 박스");
    assert.ok(!html.includes("rp-retry-btn"), "재시도 버튼 없음");
    assert.equal(v.api._state.loading, false);
    assert.equal(v.api._state.error, "");
    assert.equal(v.printBtn.disabled, false);
    assert.ok(html.includes("rp-page"), "답안지 본문은 첨삭 없이 그려진다");
  }
});

test("6,001자: 탭 재진입·인쇄·재시도 경로 모두 요청 0회, 예외 없음, 인쇄는 호출됨", async () => {
  const v = await openTab(CURRENT_SRC, questionOf(6001, 2));
  v.api.setTab("sheet");
  v.api.setTab("redpen"); // 탭 경로(재진입)
  v.api.print(); // 인쇄 경로
  v.api.retry(); // 재시도 경로
  v.api.retry();
  await flush();
  assert.equal(v.calls.length, 0);
  assert.equal(v.prints, 1, "window.print 1회");
  assert.ok(NOTICE_RE.test(v.root.innerHTML));
});

test("6,000자: 탭·인쇄·재시도 경로는 기존처럼 요청이 나간다", async () => {
  // 탭 → 1회, 같은 기록 재진입은 캐시(요청 없음), 재시도는 캐시를 지우고 1회 더
  const a = await openTab(CURRENT_SRC, questionOf(6000, 3));
  a.api.setTab("sheet");
  a.api.setTab("redpen");
  await flush();
  assert.equal(a.calls.length, 1, "탭 재진입은 캐시");
  a.api.retry();
  await flush();
  assert.equal(a.calls.length, 2, "재시도");
  // 인쇄 → setTab("redpen") 으로 요청 1회, 로딩 중이라 window.print 는 아직 호출되지 않는다
  const b = makeView(CURRENT_SRC);
  b.api.onResultRendered(recordOf(questionOf(6000, 4)));
  b.api.print();
  await flush();
  assert.equal(b.calls.length, 1, "인쇄 경로");
  assert.equal(b.prints, 0);
  b.api.print();
  assert.equal(b.prints, 1, "첨삭 완료 후 인쇄");
  assert.equal(b.calls.length, 1);
});

test("요청 경로 점검: fetch 는 redpen.js 에 1곳이고 fetchAnnotation 안에서만 부른다", () => {
  assert.equal((CURRENT_SRC.match(/fetch\("\/api\/annotate-answer"/g) || []).length, 1);
  const body = CURRENT_SRC.slice(CURRENT_SRC.indexOf("function fetchAnnotation"));
  const guard = body.indexOf("limitNotice(record)");
  const call = body.indexOf('fetch("/api/annotate-answer"');
  assert.ok(guard > 0 && call > guard, "검사가 요청보다 먼저여야 한다");
  const fnStart = CURRENT_SRC.indexOf("function fetchAnnotation");
  const outside = CURRENT_SRC.slice(0, fnStart);
  assert.ok(!/fetch\(/.test(outside), "fetchAnnotation 앞쪽 코드에 fetch 호출이 없어야 한다");
  // fetchAnnotation 호출처: openRedPen, retry 두 곳뿐이다.
  assert.equal((CURRENT_SRC.match(/^\s+fetchAnnotation\(key\);/gm) || []).length, 2);
  assert.ok(!/(window\.)?fetch\s*=[^=]/.test(CURRENT_SRC), "fetch 를 가로채거나 바꾸지 않는다");
});

// ---------------------------------------------------------------- 캐시·기록 유지, 무영향

test("캐시된 첨삭 결과는 6,001자 기록에서도 지워지지 않고 요청도 없다", async () => {
  const v = makeView(CURRENT_SRC);
  const rec = recordOf(questionOf(6001, 5));
  const snapshot = JSON.stringify(rec);
  v.api.onResultRendered(rec);
  const cached = okResult();
  v.api._state.cache.set(v.api._state.recordKey, cached);
  v.api.setTab("redpen"); // 캐시 적중
  await flush();
  assert.equal(v.api._state.result, cached, "캐시 결과 사용");
  assert.equal(v.api._state.cache.size, 1, "캐시 유지");
  assert.equal(v.calls.length, 0);
  v.api.setTab("sheet");
  v.api.setTab("redpen");
  assert.equal(v.api._state.result, cached, "탭 재진입 후에도 유지");
  assert.equal(v.api._state.cache.size, 1);
  assert.equal(JSON.stringify(rec), snapshot, "저장된 기록 객체는 바뀌지 않는다");
});

test("결과 렌더 래퍼: 원본 renderExamResult 를 같은 인자로 1회 부르고 반환값을 돌려주며, 6,001자에서도 요청이 없다", async () => {
  let seen = null;
  const orig = function (data) { seen = (seen || []).concat([data]); return "원본 반환값"; };
  const v = makeView(CURRENT_SRC, { origRender: orig });
  const rec = recordOf(questionOf(7000, 6));
  const out = v.win.renderExamResult(rec);
  await flush();
  assert.equal(out, "원본 반환값");
  assert.equal(seen.length, 1);
  assert.equal(seen[0], rec);
  assert.equal(v.api._state.tab, "sheet");
  assert.equal(v.calls.length, 0);
});

test("안내 문구는 esc() 를 거치고 문제 본문은 화면에 넣지 않는다", async () => {
  assert.ok(CURRENT_SRC.includes("esc(notice)"));
  const v = await openTab(CURRENT_SRC, "<script>alert(1)</script>".repeat(300));
  assert.ok(NOTICE_RE.test(v.root.innerHTML));
  assert.ok(!v.root.innerHTML.includes("<script"));
});

// ---------------------------------------------------------------- 한도 출처

test("한도: CPLAStudyCore 가 없으면 6000, 있으면 LIMITS.server.redpenClient.questionChars(=6000)", async () => {
  assert.equal(CORE.LIMITS.server.redpenClient.questionChars, 6000);
  for (const opts of [{}, { core: CORE }, { core: { LIMITS: {} } }]) {
    const ok = await openTab(CURRENT_SRC, questionOf(6000, 7), opts);
    const over = await openTab(CURRENT_SRC, questionOf(6001, 7), opts);
    assert.equal(ok.calls.length, 1);
    assert.equal(over.calls.length, 0);
  }
});

test("변경 범위: 기준 커밋 대비 redpen.js 삭제 0줄, 문제 절단 줄(.slice(0, 6000))이 남아 있다", () => {
  const [add, del] = git(["diff", "--numstat", BASE, "--", "js/redpen.js"]).trim().split(/\s+/);
  assert.equal(del, "0", "삭제 줄 수");
  assert.ok(Number(add) > 0 && Number(add) <= 20, "추가 줄 수 " + add);
  // phase2-1-limits.test.mjs 가 읽는 정규식과 같다
  const m = CURRENT_SRC.match(/question:\s*String\(\(record && record\.question\) \|\| ""\)\.slice\(0,\s*(\d+)\)/);
  assert.ok(m);
  assert.equal(Number(m[1]), CORE.LIMITS.server.redpenClient.questionChars);
});

// ---------------------------------------------------------------- 릴리스 점검 예외(저장소 복사본에서만)

test("릴리스 점검: 승인된 redpen.js 만 통과하고 그 밖의 변경은 실패한다(임시 복사본)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "redpen-guard-"));
  const repo = join(tmp, "repo");
  try {
    git(["clone", "--quiet", "--no-hardlinks", ROOT, repo]);
    // 줄바꿈 변환 설정을 원본 저장소와 같게 맞춘다(복사본의 로컬 설정이라 원본에는 영향이 없다).
    let autocrlf = "";
    try { autocrlf = git(["config", "--get", "core.autocrlf"]).trim(); } catch { /* 설정 없음 */ }
    if (autocrlf) git(["config", "core.autocrlf", autocrlf], repo);
    // 작업 트리의 현재 파일을 복사본에 덮어쓴다(커밋되지 않은 변경 포함).
    for (const f of ["scripts/release-check.mjs", "js/redpen.js", "package.json"]) copyFileSync(join(ROOT, f), join(repo, f));
    const target = join(repo, "js", "redpen.js");
    const eol = CURRENT_SRC.includes("\r\n") ? "\r\n" : "\n";
    const guardLine = CURRENT_SRC.split(eol).find((l) => l.includes("if (limitNotice(record)) { render(); return; }"));
    assert.ok(guardLine, "검사 줄을 찾아야 한다");

    const check = (src, label) => {
      writeFileSync(target, src);
      const r = spawnSync(process.execPath, [join(repo, "scripts", "release-check.mjs")], { cwd: repo, encoding: "utf8" });
      const m = r.stdout.match(/^(PASS|FAIL) 보호 대상 파일 14개.*$/m);
      assert.ok(m, label + ": 보호 대상 검사 줄을 찾지 못함\n" + r.stdout + r.stderr);
      const after = r.stdout.slice(m.index + m[0].length);
      const detail = after.slice(0, after.search(/^(PASS|FAIL) /m) < 0 ? undefined : after.search(/^(PASS|FAIL) /m));
      return { ok: m[1] === "PASS", detail };
    };
    const mutate = (from, to) => {
      const out = CURRENT_SRC.replace(from, to);
      assert.notEqual(out, CURRENT_SRC, "변형이 적용되어야 한다: " + from);
      return out;
    };

    assert.equal(check(CURRENT_SRC, "N0 승인된 변경 그대로").ok, true, "N0: 승인된 변경은 통과");
    const cases = {
      "N1 다른 줄 1글자": mutate("var MAX_FULL_ANSWER = 16000;", "var MAX_FULL_ANSWER = 16001;"),
      "N2 승인된 줄 1글자": mutate("|| 6000;", "|| 6001;"),
      "N3 승인된 줄 이동": mutate(guardLine + eol, "").replace("    var token = ++state.token;" + eol, "    var token = ++state.token;" + eol + guardLine + eol),
      "N4 승인된 줄 삭제": mutate(guardLine + eol, ""),
      "N7 기준 커밋 그대로(변경 없음)": BASE_SRC,
    };
    for (const [label, src] of Object.entries(cases)) {
      const r = check(src, label);
      assert.equal(r.ok, false, label + ": 실패해야 한다");
      assert.match(r.detail, /승인되지 않은 js\/redpen\.js 변경/, label);
    }

    // N5: 다른 보호 파일 1글자 → 0줄 검사가 실패한다(redpen.js 는 승인된 상태 유지)
    const matcher = join(repo, "js", "redpen-matcher.js");
    writeFileSync(matcher, readFileSync(matcher, "utf8") + "// x" + eol);
    const n5 = check(CURRENT_SRC, "N5 다른 보호 파일");
    assert.equal(n5.ok, false);
    assert.match(n5.detail, /변경됨: js\/redpen-matcher\.js/);
    assert.ok(!/승인되지 않은/.test(n5.detail), "N5 는 redpen.js 승인 검사와 무관하다");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
