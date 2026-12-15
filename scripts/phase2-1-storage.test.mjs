/**
 * Phase 2.1 2B — 원문 사본 규칙(작업 2.2·2.3, Property 12)과 문서 단위 용량 점검(작업 2.11·2.12, Property 32)
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { forAll, int, jsonValue, text } from "./helpers/prop.mjs";

function loadCore() {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL("../js/study-core.js", import.meta.url), "utf8"), sandbox, { filename: "study-core.js" });
  return sandbox.window.CPLAStudyCore;
}
const CORE = loadCore();

// Feature: study-library-phase2-1, Property 12: 원문 사본은 필요할 때만 생기고 첫 수정 때 보존된다
test("Property 12: 원문 사본은 필요할 때만 생기고 첫 수정 때 보존된다", () => {
  const runs = forAll(
    "Property 12",
    (r) => {
      const field = "value";
      const originalField = "original";
      const initial = text(r, { max: 60 });
      const edits = Array.from({ length: int(r, 0, 5) }, () => text(r, { max: 60 }));
      return { initial, edits };
    },
    ({ initial, edits }) => {
      let record = { value: initial };
      // 수정한 적이 없으면 원문 사본 필드가 없고 originalOf는 현재 텍스트와 같다.
      assert.equal(record.original, undefined);
      assert.equal(CORE.originalOf(record.value, record.original), initial);

      let firstEditValue = null;
      for (const next of edits) {
        const before = record.value;
        record = CORE.markEdited(record, "value", "original", next);
        if (next === before) {
          // 값이 그대로면 아무것도 바뀌지 않는다.
          assert.equal(record.value, before);
          continue;
        }
        if (firstEditValue == null) firstEditValue = before; // 처음 수정 직전 값이 원문이 된다
        assert.equal(record.value, next);
        assert.equal(CORE.originalOf(record.value, record.original), firstEditValue);
        record.edited = true;
      }
      if (firstEditValue == null) {
        // 끝까지 값이 바뀌지 않았으면 사본 필드가 없어야 한다(§4.3).
        assert.equal(record.original, undefined);
      } else {
        assert.equal(record.original, firstEditValue);
      }
    },
  );
  assert.ok(runs >= 100);
});

test("originalCopyFor: 승인본이 원문과 같으면 사본을 만들지 않는다(§4.3)", () => {
  const runs = forAll(
    "originalCopyFor",
    (r) => ({ current: text(r, { max: 80 }), original: r() < 0.5 ? undefined : text(r, { max: 80 }) }),
    ({ current, original }) => {
      const copy = CORE.originalCopyFor(current, original);
      const effectiveOriginal = original == null ? current : original;
      if (effectiveOriginal === current) assert.equal(copy, undefined);
      else assert.equal(copy, effectiveOriginal);
    },
  );
  assert.ok(runs >= 100);
});

// Feature: study-library-phase2-1, Property 32: 한도 초과로 저장을 막으면 상태는 그대로다
test("Property 32: 한도 초과로 저장을 막으면 상태는 그대로다(문서 단위, checkDocsCapacity)", () => {
  const runs = forAll(
    "Property 32",
    (r) => {
      const n = int(r, 1, 4);
      const docs = Array.from({ length: n }, (_, i) => ({ name: "doc" + i, value: jsonValue(r, 1) }));
      const extra = jsonValue(r, 1);
      return { docs, extra, pick: int(r, 0, n - 1) };
    },
    ({ docs, extra, pick: idx }) => {
      const before = CORE.checkDocsCapacity(docs, { mainDocName: docs[0].name });
      // 문서에 데이터를 더해도(배열을 합쳐 더 큰 값으로) 그 문서의 추정 크기는 줄지 않는다.
      const grown = docs.map((d, i) => (i === idx ? { name: d.name, value: [d.value, extra] } : d));
      const after = CORE.checkDocsCapacity(grown, { mainDocName: docs[0].name });
      assert.ok(after.docs[idx].bytes >= before.docs[idx].bytes);

      // 안전 한도를 하나라도 넘기면 저장 계획 전체가 막히고, 막힌 문서 목록에 포함된다.
      const tinyLimit = { safeDocBytes: 1, hardDocBytes: 1, mainDocName: docs[0].name };
      const blockedCheck = CORE.checkDocsCapacity(docs, tinyLimit);
      assert.equal(blockedCheck.ok, false);
      assert.ok(blockedCheck.blocked.length >= 1);
      // 데이터 자체는 어디서도 지우거나 자르지 않는다 — 입력 docs 배열은 그대로다.
      assert.deepEqual(blockedCheck.docs.map((d) => d.name), docs.map((d) => d.name));

      // 한도가 충분히 크면 막히지 않는다.
      const roomyCheck = CORE.checkDocsCapacity(docs, { safeDocBytes: 10 * 1024 * 1024, hardDocBytes: 20 * 1024 * 1024, mainDocName: docs[0].name });
      assert.equal(roomyCheck.ok, true);
      assert.equal(roomyCheck.blocked.length, 0);
    },
  );
  assert.ok(runs >= 100);
});

test("Property 32: 사전 경고 한도 판정은 본문서 크기에 대해 단조다", () => {
  const runs = forAll(
    "Property 32 단조성",
    (r) => ({ small: text(r, { min: 1, max: 30 }), extra: text(r, { min: 200, max: 2000 }) }),
    ({ small, extra }) => {
      const smallDoc = [{ name: "main", value: small }];
      const bigDoc = [{ name: "main", value: small + extra }];
      const a = CORE.checkDocsCapacity(smallDoc, { mainDocName: "main", warnDocBytes: 100 });
      const b = CORE.checkDocsCapacity(bigDoc, { mainDocName: "main", warnDocBytes: 100 });
      // 작은 문서가 경고 상태면(이미 100바이트를 넘었다면) 더 커진 문서도 경고여야 한다(단조 증가).
      if (a.warn) assert.equal(b.warn, true);
    },
  );
  assert.ok(runs >= 100);
});

test("checkCapacityFull은 checkCapacity의 별칭이다(§2.11, H8)", () => {
  assert.equal(CORE.checkCapacityFull, CORE.checkCapacity);
});
