/**
 * Phase 2.1 1단계 — 한도 상수 일치(작업 1.3)와 Property 9(작업 1.5)
 *
 * - 서버 소스는 수정하거나 import하지 않고 텍스트로만 읽어 상수 선언을 비교한다.
 * - 브라우저 배포 파일 js/study-core.js 를 vm 으로 그대로 읽는다(별도 사본 없음).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll, int, jsonValue, rng, text } from "./helpers/prop.mjs";

function loadCore() {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL("../js/study-core.js", import.meta.url), "utf8"), sandbox, { filename: "study-core.js" });
  return sandbox.window.CPLAStudyCore;
}

const CORE = loadCore();
const S = CORE.LIMITS.server;

function source(rel) {
  return readFileSync(new URL("../" + rel, import.meta.url), "utf8");
}

/** `const NAME = 8000;`, `2_000_000`, `100 * 1024`, `10 * 60 * 1000` 형태만 허용한다. */
function constValue(rel, name) {
  const re = new RegExp("(?:export\\s+)?const\\s+" + name + "\\s*=\\s*([0-9_\\s*]+);", "g");
  const found = [...source(rel).matchAll(re)];
  assert.equal(found.length, 1, rel + "에서 " + name + " 선언을 정확히 1개 찾아야 합니다");
  return found[0][1]
    .split("*")
    .map((p) => Number(p.replace(/[_\s]/g, "")))
    .reduce((a, b) => a * b, 1);
}

test("한도 상수: 채점(grade-answer)과 서버 소스가 같다", () => {
  assert.equal(S.grade.questionChars, constValue("api/grade-answer.js", "MAX_QUESTION"));
  assert.equal(S.grade.rubricChars, constValue("api/grade-answer.js", "MAX_RUBRIC"));
  assert.equal(S.grade.answerChars, constValue("api/grade-answer.js", "MAX_FULL_ANSWER"));
  assert.equal(S.grade.bodyBytes, constValue("api/grade-answer.js", "MAX_REQUEST_BODY_BYTES"));
  // 기존 어댑터가 쓰는 값도 같은 한도여야 한다.
  assert.equal(CORE.LIMITS.gradingChars, S.grade.rubricChars);
});

test("한도 상수: 사전 검증(precheck)과 서버 소스가 같다", () => {
  assert.equal(S.precheck.questionChars, constValue("api/precheck.js", "MAX_QUESTION"));
  assert.equal(S.precheck.rubricChars, constValue("api/precheck.js", "MAX_RUBRIC"));
  assert.equal(S.precheck.answerChars, constValue("api/precheck.js", "MAX_ANSWER"));
});

test("한도 상수: 빨간펜(annotate-answer·_annotate·redpen 클라이언트)과 소스가 같다", () => {
  assert.equal(S.annotate.questionChars, constValue("api/annotate-answer.js", "MAX_QUESTION"));
  assert.equal(S.annotate.answerChars, constValue("api/annotate-answer.js", "MAX_FULL_ANSWER"));
  assert.equal(S.annotate.rateLimitMax, constValue("api/annotate-answer.js", "RATE_LIMIT_MAX"));
  assert.equal(S.annotate.rateLimitWindowMs, constValue("api/annotate-answer.js", "RATE_LIMIT_WINDOW_MS"));
  assert.equal(S.annotate.bodyBytes, constValue("api/_annotate.js", "ANNOTATE_MAX_BODY_BYTES"));
  // redpen.js 는 요청을 만들 때 문제를 직접 자른다(보호 파일). 그 길이를 텍스트로 읽는다.
  const m = source("js/redpen.js").match(/question:\s*String\(\(record && record\.question\) \|\| ""\)\.slice\(0,\s*(\d+)\)/);
  assert.ok(m, "redpen.js 에서 문제 절단 길이를 찾아야 합니다");
  assert.equal(S.redpenClient.questionChars, Number(m[1]));
});

test("한도 상수: 근거 해설(exam-grounded-explain)과 서버 소스가 같다", () => {
  assert.equal(S.explain.questionChars, constValue("api/exam-grounded-explain.js", "MAX_QUESTION"));
  assert.equal(S.explain.answerChars, constValue("api/exam-grounded-explain.js", "MAX_USER_ANSWER"));
  assert.equal(S.explain.rubricExcerptChars, constValue("api/exam-grounded-explain.js", "MAX_RUBRIC_EXCERPT"));
});

test("한도 상수: 자료 변환(process-ai-convert)과 서버 소스가 같다", () => {
  const f = "api/process-ai-convert.js";
  assert.equal(S.convert.sourceTextChars, constValue(f, "MAX_SOURCE_TEXT"));
  assert.equal(S.convert.pageIndexChars, constValue(f, "MAX_PAGE_INDEX_CHARS"));
  assert.equal(S.convert.roundTextChars, constValue(f, "MAX_ROUND_TEXT_CHARS"));
  assert.equal(S.convert.rubricTextChars, constValue(f, "MAX_RUBRIC_TEXT_CHARS"));
  assert.equal(S.convert.bodyBytes, constValue(f, "MAX_REQUEST_BODY_BYTES"));
});

test("한도 상수: 서버 본문 크기는 JSON.stringify 결과의 UTF-8 바이트로 잰다(계산 방식 확인)", () => {
  for (const f of ["api/grade-answer.js", "api/annotate-answer.js", "api/process-ai-convert.js"]) {
    assert.match(source(f), /Buffer\.byteLength\(JSON\.stringify\(body \|\| \{\}\), "utf-?8"\)/, f);
  }
});

// Feature: study-library-phase2-1, Property 9: 요청 본문 바이트 계산은 서버 계산과 같다
test("Property 9: JSON 기반 바이트 계산과 1.08배 추정이 Buffer.byteLength(JSON.stringify) 와 같다", () => {
  const runs = forAll(
    "Property 9",
    (r) => ({ value: jsonValue(r), raw: text(r, { max: 120 }) }),
    ({ value, raw }) => {
      const json = JSON.stringify(value);
      const bytes = Buffer.byteLength(json, "utf8");
      assert.equal(CORE.utf8Bytes(json), bytes, "JSON 문자열 바이트");
      assert.equal(CORE.estimateDocBytes(value), Math.round(bytes * 1.08), "1.08배 추정");
      // 짝이 맞지 않는 서로게이트도 JSON.stringify 가 이스케이프하므로 같은 값이 나와야 한다.
      const rawJson = JSON.stringify(raw);
      assert.equal(CORE.utf8Bytes(rawJson), Buffer.byteLength(rawJson, "utf8"), "원문 문자열의 JSON 바이트");
    },
  );
  // PROP_RUNS 로 재현할 때만 100회 미만을 허용한다.
  assert.ok(runs >= (process.env.PROP_RUNS ? 1 : 100));
});

test("prop.mjs: 같은 시드면 같은 입력, 실패 시 시드를 메시지에 남긴다(작업 1.4)", () => {
  const a = rng(42), b = rng(42);
  for (let i = 0; i < 50; i++) assert.deepEqual(jsonValue(a), jsonValue(b));
  assert.throws(
    () => forAll("항상 실패", (r) => int(r, 0, 9), () => false, { runs: 3, seed: 7 }),
    /seed=7 /,
  );
});
