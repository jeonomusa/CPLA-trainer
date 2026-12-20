/**
 * CPLA 트레이너 — 통합 학습자료실 핵심 로직 (Phase 2)
 *
 * 이 파일은 **DOM·IndexedDB·pdf.js 를 모르는 순수 함수**만 둔다.
 * 화면(js/study-library.js)과 저장소(js/study-idb.js)가 같은 규칙을 쓰도록 한 곳에 모았고,
 * Node 테스트(scripts/study-library-phase2.test.mjs)가 브라우저 배포 파일을 그대로 읽어 검증한다.
 *
 * 다루는 규칙
 *  - 저장 용량 보호 (§9.4): UTF-8 바이트 추정, 보수적 안전 한도, 절단 금지
 *  - 원본 해시 중복 등록 방지 (§8.1)
 *  - 회차 페이지 범위 수정·검증 (§7.1)
 *  - 회차 구간 → 문항 초안 (공통 채점평·배점표는 회차 1곳에만, 문항별 중복 저장 금지)
 *  - 도식·표는 선택한 회차만 지연 분석 (§5.5, §6)
 *  - 자료 상태·원본 보관 상태·동기화 상태 표기 (§9.3, §10.1)
 */
(function (root) {
  "use strict";

  var VERSION = "2.0.0";

  var LIMITS = {
    /** Firestore 문서 한도 1MiB — 직렬화 오버헤드를 고려한 보수적 안전 한도 */
    safeDocBytes: 900 * 1024,
    hardDocBytes: 1024 * 1024,
    /** 사전 경고 한도(§4.20) — 넘으면 저장은 계속하되 경고만 한다 */
    warnDocBytes: 750 * 1024,
    /** api/grade-answer.js MAX_RUBRIC — 원문 길이(공백 포함) 기준 */
    gradingChars: 28000,
    /** 회차 1개에서 자동으로 AI 도식 해석을 돌릴 최대 페이지 수 */
    maxVisualPagesPerRound: 4,
    /** 이 기기에만 보관하는 원본 PDF 권장 상한(넘으면 PC 사용 안내) */
    maxPdfBytes: 150 * 1024 * 1024,
    /** IndexedDB 이미지 캐시 최대 페이지 수(자료당) */
    imageCachePages: 40,
    /**
     * 서버(api/*.js)와 빨간펜 클라이언트가 실제로 쓰는 입력 한도.
     * 문자 수는 String.length, 본문은 JSON.stringify 결과의 UTF-8 바이트.
     * 값은 scripts/phase2-1-limits.test.mjs 가 서버 소스와 대조한다(서버를 바꾸면 테스트가 실패).
     */
    server: {
      grade: { questionChars: 8000, rubricChars: 28000, answerChars: 16000, bodyBytes: 2000000 },
      precheck: { questionChars: 8000, rubricChars: 28000, answerChars: 16000 },
      annotate: { questionChars: 6000, answerChars: 16000, bodyBytes: 100 * 1024, rateLimitMax: 8, rateLimitWindowMs: 10 * 60 * 1000 },
      redpenClient: { questionChars: 6000 },
      explain: { questionChars: 12000, answerChars: 24000, rubricExcerptChars: 16000 },
      convert: { sourceTextChars: 3000, pageIndexChars: 60000, roundTextChars: 150000, rubricTextChars: 40000, bodyBytes: 3500000 },
    },
  };

  var STATUS_LABELS = {
    extracting: "텍스트 추출 중",
    paused: "추출 중단 · 재개 가능",
    text_ready: "텍스트 추출 완료",
    reviewing: "회차 검토 중",
    reviewed: "검토 완료 · 등록 전",
    registered: "모의고사 등록됨",
  };

  var ROUND_STATUS_LABELS = {
    pending: "미검토",
    extracted: "검토 중",
    approved: "승인됨",
  };

  // ---------------------------------------------------------------- 공통 유틸

  function toNum(v) {
    var n = typeof v === "number" ? v : parseFloat(v);
    return isFinite(n) ? n : 0;
  }

  function clamp(v, min, max) {
    var n = toNum(v);
    if (n < min) return min;
    if (n > max) return max;
    return n;
  }

  /** UTF-8 바이트 수(한글 3바이트). TextEncoder 없이도 동작해야 테스트가 쉽다. */
  function utf8Bytes(str) {
    var s = String(str == null ? "" : str);
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff) {
        n += 4;
        i++;
      } else n += 3;
    }
    return n;
  }

  function formatBytes(bytes) {
    var b = toNum(bytes);
    if (b < 1024) return b + "B";
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + "KB";
    return (b / (1024 * 1024)).toFixed(2) + "MB";
  }

  function formatDuration(ms) {
    var v = toNum(ms);
    if (v < 1000) return Math.round(v) + "ms";
    if (v < 60000) return (v / 1000).toFixed(2) + "초";
    var m = Math.floor(v / 60000);
    var s = Math.round((v % 60000) / 1000);
    return m + "분 " + s + "초";
  }

  // ---------------------------------------------------------------- 1. 저장 용량 보호

  /**
   * 앱 DB(Firestore 단일 문서)에 저장할 크기를 추정한다.
   * JSON 문자열의 UTF-8 바이트 + Firestore 필드/문서 오버헤드(보수적으로 8% 가산).
   */
  function estimateDocBytes(value) {
    var json = "";
    try {
      json = JSON.stringify(value == null ? null : value);
    } catch (e) {
      json = "";
    }
    return Math.round(utf8Bytes(json) * 1.08);
  }

  /**
   * 등록 전 누적 용량 검사.
   * @param {object} db 현재 앱 DB
   * @param {object|object[]} pending 새로 저장할 레코드(들)
   * @param {object} [opts] {safeDocBytes, hardDocBytes}
   * @returns {{ok:boolean, baseBytes:number, pendingBytes:number, projectedBytes:number,
   *            safeLimit:number, hardLimit:number, ratio:number, level:string, message:string}}
   */
  function checkCapacity(db, pending, opts) {
    var o = opts || {};
    var safe = toNum(o.safeDocBytes) || LIMITS.safeDocBytes;
    var hard = toNum(o.hardDocBytes) || LIMITS.hardDocBytes;
    var list = Array.isArray(pending) ? pending : pending == null ? [] : [pending];
    var baseBytes = estimateDocBytes(db || {});
    var pendingBytes = 0;
    for (var i = 0; i < list.length; i++) pendingBytes += estimateDocBytes(list[i]);
    var projected = baseBytes + pendingBytes;
    var level = projected > hard ? "blocked" : projected > safe ? "warn" : "ok";
    var msg = "";
    if (level === "blocked") {
      msg =
        "저장 공간이 부족해 등록을 중단했습니다. 지금 저장된 데이터 " +
        formatBytes(baseBytes) +
        " + 새 자료 " +
        formatBytes(pendingBytes) +
        " = " +
        formatBytes(projected) +
        " 로 한도(" +
        formatBytes(hard) +
        ")를 넘습니다. 자료를 정리하거나 백업으로 내보낸 뒤 다시 시도해 주세요. 저장된 내용은 자동으로 자르거나 지우지 않았습니다.";
    } else if (level === "warn") {
      msg =
        "저장 공간이 얼마 남지 않았습니다(예상 " +
        formatBytes(projected) +
        " / 안전 한도 " +
        formatBytes(safe) +
        "). 등록은 가능하지만, 오래된 모의고사 기록을 정리하거나 백업을 받아 두세요.";
    }
    return {
      ok: level !== "blocked",
      baseBytes: baseBytes,
      pendingBytes: pendingBytes,
      projectedBytes: projected,
      safeLimit: safe,
      hardLimit: hard,
      ratio: hard ? projected / hard : 0,
      level: level,
      message: msg,
    };
  }

  /** checkCapacity의 별칭(§2.11, H8). 호출부가 일부 키만 넣은 부분 집합이 아니라 앱 DB 전체를 넘기도록 이름으로 알린다. */
  var checkCapacityFull = checkCapacity;

  /**
   * 여러 문서를 함께 저장하기 전의 용량 점검(§4.19, §4.20, C3 저장 구조 준비).
   * 문서마다 독립적으로 추정하고, 하나라도 안전 한도를 넘으면 저장 계획 전체를 막는다.
   * 지정한 본문서(mainDocName)가 경고 한도를 넘으면 막지는 않고 경고만 한다.
   * @param {{name:string, value:*}[]} docs 이번에 쓸 문서 목록
   * @param {object} [opts] {safeDocBytes, hardDocBytes, warnDocBytes, mainDocName}
   */
  function checkDocsCapacity(docs, opts) {
    var o = opts || {};
    var safe = toNum(o.safeDocBytes) || LIMITS.safeDocBytes;
    var hard = toNum(o.hardDocBytes) || LIMITS.hardDocBytes;
    var warnBytes = toNum(o.warnDocBytes) || LIMITS.warnDocBytes;
    var list = Array.isArray(docs) ? docs : [];
    var results = list.map(function (d) {
      var bytes = estimateDocBytes(d && d.value);
      return { name: d && d.name, bytes: bytes, level: bytes > hard ? "blocked" : bytes > safe ? "warn" : "ok" };
    });
    var blocked = results.filter(function (r) { return r.level === "blocked"; }).map(function (r) { return r.name; });
    var main = o.mainDocName ? results.filter(function (r) { return r.name === o.mainDocName; })[0] : null;
    var warn = !!(main && main.bytes >= warnBytes);
    var msg = "";
    if (blocked.length) {
      msg = "저장 공간이 부족해 저장을 중단했습니다(" + blocked.join(", ") + "). 데이터는 자르거나 지우지 않았습니다. 자료를 정리하거나 백업으로 내보낸 뒤 다시 시도해 주세요.";
    } else if (warn) {
      msg = "저장 공간이 얼마 남지 않았습니다(" + o.mainDocName + " " + formatBytes(main.bytes) + "). 오래된 자료를 정리하거나 백업을 받아 두세요.";
    }
    return { ok: !blocked.length, blocked: blocked, docs: results, warn: warn, message: msg };
  }

  /** localStorage 저장 실패(QuotaExceededError 등)를 사용자에게 보여줄 문구로 바꾼다 */
  function describeLocalSaveError(err) {
    var name = (err && (err.name || err.code)) || "";
    if (String(name).indexOf("Quota") >= 0 || String(name) === "22" || String(name) === "1014") {
      return "브라우저 저장 공간이 가득 찼습니다. 기존 데이터는 그대로 두었습니다. 백업으로 내보낸 뒤 오래된 기록을 정리해 주세요.";
    }
    return "이 기기에 저장하지 못했습니다(" + (err && err.message ? err.message : name || "알 수 없는 오류") + "). 기존 데이터는 그대로 두었습니다.";
  }

  // ---------------------------------------------------------------- 1B. 원문 사본 규칙 (2B §2.2, Requirements 4.3·4.4)

  /**
   * 원문 사본으로 저장할 값을 정한다. 승인본이 원문과 같으면 사본을 만들지 않는다(§4.3).
   * @returns {string|undefined} originalValue 가 currentValue 와 다르면 그 값, 같으면 undefined(저장 안 함)
   */
  function originalCopyFor(currentValue, originalValue) {
    var cur = currentValue == null ? "" : currentValue;
    var orig = originalValue == null ? cur : originalValue;
    return orig !== cur ? orig : undefined;
  }

  /** 저장된 "원문" 값을 읽는다. 사본이 없으면(최초이거나 승인본=원문) 현재 값이 원문이다. */
  function originalOf(value, originalValue) {
    return originalValue != null ? originalValue : value;
  }

  /**
   * 레코드의 한 필드를 수정한다. 사본이 아직 없으면 수정 전 값을 원문 필드에 먼저 보존한다(§4.4).
   * 값이 바뀌지 않으면 아무것도 하지 않는다. 원본 객체는 바꾸지 않고 사본을 돌려준다.
   */
  function markEdited(record, field, originalField, nextValue) {
    var r = Object.assign({}, record);
    if (nextValue === r[field]) return r;
    if (r[originalField] == null) r[originalField] = r[field];
    r[field] = nextValue;
    r.edited = true;
    return r;
  }

  // ---------------------------------------------------------------- 2. 원본 해시 중복

  function normalizeHash(h) {
    return String(h || "")
      .trim()
      .toLowerCase();
  }

  /**
   * 같은 PDF(같은 SHA-256)를 이미 등록했는지 찾는다.
   * @returns {object|null} 중복 자료(있으면)
   */
  /**
   * 파일 해시 + 회차 번호 + 문항 번호가 같은 기존 문항을 찾는다(§6.1·6.2).
   * 같은 PDF를 삭제 후 다시 등록하거나 같은 회차를 다시 저장할 때 새 레코드를 만들지 않게 돕는다.
   * @param {object[]} questions 현재 문항 목록
   * @param {object[]} materials 현재 자료 목록(fileHash 조회용)
   * @param {object[]} rounds 현재 회차 목록(roundNo 조회용)
   * @param {{fileHash:string, roundNo:number|string, questionNo:number|string}} key
   */
  function findDuplicateQuestion(questions, materials, rounds, key) {
    var hash = normalizeHash(key && key.fileHash);
    if (!hash) return null;
    var roundNo = key.roundNo;
    var questionNo = key.questionNo;
    var matByHash = {};
    (materials || []).forEach(function (m) {
      if (m && normalizeHash(m.fileHash) === hash) matByHash[m.materialId] = true;
    });
    // 회차 id("r1" 등)는 PDF마다 겹친다. 회차 번호는 자료 id + 회차 id로 찾는다(다른 PDF의 같은 id 회차와 섞이지 않게).
    // 자료 id가 없는 옛 회차 레코드만 회차 id로 찾는다.
    var roundNoByKey = {};
    var roundNoById = {};
    (rounds || []).forEach(function (rd) {
      if (!rd) return;
      if (rd.materialId) roundNoByKey[rd.materialId + "~" + rd.roundId] = rd.roundNo;
      else roundNoById[rd.roundId] = rd.roundNo;
    });
    var list = Array.isArray(questions) ? questions : [];
    for (var i = 0; i < list.length; i++) {
      var q = list[i];
      if (!q || q.sourceQuestionNo !== questionNo) continue;
      if (!matByHash[q.sourceMaterialId]) continue;
      var k = q.sourceMaterialId + "~" + q.sourceRoundId;
      var no = Object.prototype.hasOwnProperty.call(roundNoByKey, k) ? roundNoByKey[k] : roundNoById[q.sourceRoundId];
      if (no !== roundNo) continue;
      return q;
    }
    return null;
  }

  /**
   * 새로 등록하는 문항들을 기존 문항 배열에 병합한다(§6.1·6.2, Property 10).
   * 같은 파일 해시·회차 번호·문항 번호의 기존 문항을 찾으면 그 식별자(id)를 유지한 채 내용만 갱신하고,
   * 없으면 새로 추가한다. 이번 등록에 없는 번호의 기존 문항은 지우지 않는다.
   */
  function mergeRegisteredQuestions(existingQuestions, newQuestions, materials, rounds, roundNo, fileHash) {
    return mergeRegisteredQuestionsDetailed(existingQuestions, newQuestions, materials, rounds, roundNo, fileHash).questions;
  }

  // 사용자가 직접 고친 필드의 판별 근거: 원문 사본(markEdited·검토 단계 수정이 남김)이 있으면 그 필드는 고친 것이다(§4.3·4.4).
  var USER_EDIT_FIELDS = [
    ["question", "sourceOriginalQuestion"],
    ["rubric", "sourceOriginalModelAnswer"],
  ];

  /**
   * mergeRegisteredQuestions 와 같되, 사용자 수정 보존 결과(conflicts)도 함께 돌려준다(작업 2.27).
   * 기존 문항에서 고친 필드(문제·모범답안)는 수정본과 최초 원문 사본을 유지하고, 고치지 않은 필드는 새 추출본을 받는다.
   * 새 추출본이 수정본과 다르면 덮어쓰지 않고 conflicts 에 {id, questionNo, field} 로 알린다.
   * @returns {{questions: object[], conflicts: {id:string, questionNo:number|string, field:string}[]}}
   */
  function mergeRegisteredQuestionsDetailed(existingQuestions, newQuestions, materials, rounds, roundNo, fileHash) {
    var next = (existingQuestions || []).slice();
    var conflicts = [];
    (newQuestions || []).forEach(function (nq) {
      var dup = fileHash ? findDuplicateQuestion(next, materials, rounds, { fileHash: fileHash, roundNo: roundNo, questionNo: nq.sourceQuestionNo }) : null;
      if (dup) {
        var idx = next.indexOf(dup);
        var merged = Object.assign({}, nq, { id: dup.id, createdAt: dup.createdAt });
        USER_EDIT_FIELDS.forEach(function (pair) {
          var f = pair[0];
          var orig = pair[1];
          if (dup[orig] == null) return;
          merged[f] = dup[f];
          merged[orig] = dup[orig];
          merged.edited = true;
          if (nq[f] !== dup[f]) conflicts.push({ id: dup.id, questionNo: dup.sourceQuestionNo, field: f });
        });
        next[idx] = merged;
      } else {
        next.push(nq);
      }
    });
    return { questions: next, conflicts: conflicts };
  }

  /**
   * 재추출 결과를 사용자가 고친 초안에 합친다(§6.4·6.5, Property 11).
   * 고친 필드(prior.editedFields)는 고친 값을 유지하고, 고치지 않은 필드만 새 추출값을 받는다.
   * 병합 전 입력(priorQuestions, freshQuestions)은 바꾸지 않는다.
   */
  function mergeReextraction(priorQuestions, freshQuestions) {
    var byNo = {};
    (priorQuestions || []).forEach(function (q) {
      if (q) byNo[q.questionNo] = q;
    });
    var fields = ["question", "modelAnswer", "instructorFeedback", "gradingRubric"];
    return (freshQuestions || []).map(function (fq) {
      var prior = byNo[fq.questionNo];
      if (!prior) return fq;
      var out = Object.assign({}, fq);
      var editedFields = prior.editedFields || [];
      fields.forEach(function (f) {
        if (editedFields.indexOf(f) >= 0) out[f] = prior[f];
      });
      out.edited = !!(prior.edited || editedFields.length);
      out.editedFields = editedFields.slice();
      return out;
    });
  }

  function findDuplicateMaterial(materials, hash, excludeMaterialId) {
    var h = normalizeHash(hash);
    if (!h) return null;
    var list = Array.isArray(materials) ? materials : [];
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (!m) continue;
      if (excludeMaterialId && m.materialId === excludeMaterialId) continue;
      if (normalizeHash(m.fileHash) === h) return m;
    }
    return null;
  }

  /** 등록 전 파일 점검(크기·형식) */
  function validatePdfFile(file, opts) {
    var o = opts || {};
    var maxBytes = toNum(o.maxPdfBytes) || LIMITS.maxPdfBytes;
    var size = toNum(file && file.size);
    var name = String((file && file.name) || "");
    var warnings = [];
    if (!/\.pdf$/i.test(name)) warnings.push("확장자가 .pdf 가 아닙니다. PDF 파일인지 확인해 주세요.");
    if (size <= 0) warnings.push("파일이 비어 있습니다.");
    if (size > maxBytes)
      warnings.push(
        "파일이 " +
          formatBytes(size) +
          " 로 큽니다. 휴대폰에서는 메모리가 부족할 수 있으니 PC·태블릿에서 등록해 주세요."
      );
    return { ok: size > 0, sizeLabel: formatBytes(size), warnings: warnings };
  }

  // ---------------------------------------------------------------- 3. 회차 페이지 범위

  /**
   * 회차 범위 하나를 점검한다. 자동 보정 없이 문제만 알려준다.
   */
  function validateRoundEdit(round, pageCount) {
    var pc = toNum(pageCount) || 0;
    var s = Math.round(toNum(round && round.startPage));
    var e = Math.round(toNum(round && round.endPage));
    var problems = [];
    if (!s || !e) problems.push("시작·끝 페이지를 모두 입력해 주세요.");
    if (s < 1) problems.push("시작 페이지는 1쪽 이상이어야 합니다.");
    if (e > pc) problems.push("끝 페이지가 전체 " + pc + "쪽을 넘습니다.");
    if (e < s) problems.push("끝 페이지가 시작 페이지보다 앞입니다.");
    return {
      ok: problems.length === 0,
      startPage: s,
      endPage: e,
      pageCount: pc,
      pages: problems.length ? 0 : e - s + 1,
      problems: problems,
    };
  }

  /**
   * 사용자가 수정한 회차 목록을 정리한다(범위 밖은 잘라내지 않고 문제로 보고).
   * 겹치는 회차는 그대로 두고 경고만 만든다 — 임의 보정 금지.
   */
  function normalizeRoundList(rounds, pageCount) {
    var pc = toNum(pageCount) || 0;
    var out = [];
    var warnings = [];
    var list = Array.isArray(rounds) ? rounds : [];
    for (var i = 0; i < list.length; i++) {
      var r = list[i] || {};
      var v = validateRoundEdit(r, pc);
      if (!v.ok) {
        warnings.push({
          code: "round_range_invalid",
          roundNo: r.roundNo,
          message: "제" + (r.roundNo == null ? "?" : r.roundNo) + "회 페이지 범위: " + v.problems.join(" "),
        });
        continue;
      }
      out.push({
        roundId: r.roundId || "r" + (out.length + 1),
        roundNo: toNum(r.roundNo) || out.length + 1,
        title: String(r.title || "").trim().slice(0, 160),
        startPage: v.startPage,
        endPage: v.endPage,
        detectedBy: r.detectedBy || "local",
        confidence: toNum(r.confidence),
        evidenceVerified: r.evidenceVerified !== false,
        hasScoreTable: !!r.hasScoreTable,
        status: r.status || "pending",
        warnings: Array.isArray(r.warnings) ? r.warnings.slice(0, 10) : [],
      });
    }
    out.sort(function (a, b) {
      return a.startPage - b.startPage || a.roundNo - b.roundNo;
    });
    for (var j = 1; j < out.length; j++) {
      if (out[j].startPage <= out[j - 1].endPage) {
        warnings.push({
          code: "round_overlap",
          message:
            "제" + out[j - 1].roundNo + "회(" + out[j - 1].startPage + "~" + out[j - 1].endPage + "쪽)와 제" +
            out[j].roundNo + "회(" + out[j].startPage + "~" + out[j].endPage + "쪽) 범위가 겹칩니다. 페이지 범위를 확인해 주세요.",
        });
      }
    }
    if (!out.length) warnings.push({ code: "round_empty", message: "회차를 하나 이상 지정해 주세요." });
    return { rounds: out, warnings: warnings };
  }

  /** 회차 범위 안의 페이지들만 뽑는다 */
  function pagesInRound(pages, round) {
    var s = toNum(round && round.startPage);
    var e = toNum(round && round.endPage);
    return (Array.isArray(pages) ? pages : []).filter(function (p) {
      return p && p.page >= s && p.page <= e;
    });
  }

  // ---------------------------------------------------------------- 4. 회차 구간 → 문항 초안

  /** 구간 목록에서 문항 번호를 정한다(번호가 비어 있으면 등장 순서로) */
  function assignQuestionNumbers(segments) {
    var list = (Array.isArray(segments) ? segments : []).slice().sort(function (a, b) {
      return toNum(a.start) - toNum(b.start);
    });
    var seq = 0;
    var lastQuestionNo = null;
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var seg = list[i];
      var qno = toNum(seg.questionNo);
      if (seg.type === "question" && !qno) {
        seq += 1;
        qno = seq;
        if (lastQuestionNo != null && qno < lastQuestionNo) qno = lastQuestionNo + 1;
      }
      // 모범답안만 앞 문제 번호를 따른다. 채점평·배점표는 번호가 없으면 회차 공통 자료다.
      if (seg.type === "model_answer" && !qno) qno = lastQuestionNo || 0;
      if (qno) lastQuestionNo = qno;
      out.push({
        type: seg.type,
        questionNo: qno || null,
        start: toNum(seg.start),
        end: toNum(seg.end),
        text: String(seg.text || ""),
        page: seg.page == null ? null : toNum(seg.page),
        anchorsVerified: seg.anchorsVerified !== false,
        repaired: !!seg.repaired,
        confidence: toNum(seg.confidence),
      });
    }
    return out;
  }

  function joinTexts(arr) {
    return (arr || [])
      .filter(function (t) {
        return String(t || "").trim();
      })
      .join("\n\n");
  }

  /** 문제 지문에 명시된 배점(예: "총 25점")을 찾는다 */
  function parseStatedScore(text) {
    var s = String(text || "");
    var m = s.match(/총\s*(\d{1,3})\s*점/);
    if (m) return toNum(m[1]);
    m = s.match(/\((\d{1,3})\s*점/);
    if (m) return toNum(m[1]);
    m = s.match(/(\d{1,3})\s*점\s*배점/);
    return m ? toNum(m[1]) : null;
  }

  /**
   * 회차 구간(문제·모범답안·채점평·배점표·수험생 답안) → 등록용 문항 초안.
   *
   * 핵심 규칙(§10.2 STEP4, δ): 강사 채점평과 회차 전체 배점표는 **문항별로 복사하지 않는다.**
   * 구간에 문항 번호가 붙어 있으면 그 문항의 자료로만 두고, 아니면 회차 공통 자료로 한 번만 둔다.
   */
  function buildQuestionDrafts(segments, opts) {
    var o = opts || {};
    var raw = Array.isArray(segments) ? segments : [];
    // 배점표·채점평이 회차에 하나뿐이면 그 자료는 회차 전체의 것이다.
    // (AI가 실수로 한 문항 번호를 붙여도 문항별로 복사하지 않고 회차 공통으로 둔다)
    var tableCount = raw.filter(function (s) {
      return s && s.type === "score_table";
    }).length;
    var feedbackCount = raw.filter(function (s) {
      return s && s.type === "instructor_feedback";
    }).length;
    var segs = assignQuestionNumbers(
      raw.map(function (s) {
        if (!s) return s;
        if (s.type === "score_table" && tableCount === 1) return Object.assign({}, s, { questionNo: null });
        if (s.type === "instructor_feedback" && feedbackCount === 1) return Object.assign({}, s, { questionNo: null });
        return s;
      })
    );
    var warnings = [];
    var byNo = {};
    var order = [];
    var roundShared = { instructorFeedback: [], gradingRubric: [], other: [] };
    var studentAnswer = [];

    segs.forEach(function (seg) {
      if (seg.type === "student_answer") {
        studentAnswer.push({ start: seg.start, end: seg.end, chars: seg.text.length, page: seg.page });
        return;
      }
      if (seg.type === "question" || seg.type === "model_answer") {
        var no = seg.questionNo || 0;
        if (!byNo[no]) {
          byNo[no] = { questionNo: no, question: [], modelAnswer: [], feedback: [], scoreTable: [] };
          order.push(no);
        }
        if (seg.type === "question") byNo[no].question.push(seg.text);
        else byNo[no].modelAnswer.push(seg.text);
        return;
      }
      if (seg.type === "instructor_feedback") {
        if (seg.questionNo) {
          if (!byNo[seg.questionNo]) {
            byNo[seg.questionNo] = { questionNo: seg.questionNo, question: [], modelAnswer: [], feedback: [], scoreTable: [] };
            order.push(seg.questionNo);
          }
          byNo[seg.questionNo].feedback.push(seg.text);
        } else roundShared.instructorFeedback.push(seg.text);
        return;
      }
      if (seg.type === "score_table") {
        if (seg.questionNo) {
          if (!byNo[seg.questionNo]) {
            byNo[seg.questionNo] = { questionNo: seg.questionNo, question: [], modelAnswer: [], feedback: [], scoreTable: [] };
            order.push(seg.questionNo);
          }
          byNo[seg.questionNo].scoreTable.push(seg.text);
        } else roundShared.gradingRubric.push(seg.text);
        return;
      }
      roundShared.other.push(seg.text);
    });

    order.sort(function (a, b) {
      return a - b;
    });

    var questions = order
      .map(function (no) {
        var g = byNo[no];
        var question = joinTexts(g.question);
        var modelAnswer = joinTexts(g.modelAnswer);
        var feedback = joinTexts(g.feedback);
        var scoreTable = joinTexts(g.scoreTable);
        var ownWarnings = [];
        if (!question.trim()) ownWarnings.push({ code: "question_missing", message: "이 문항의 문제 지문 구간이 비어 있습니다." });
        if (!modelAnswer.trim()) ownWarnings.push({ code: "model_answer_missing", message: "이 문항의 강사 모범답안을 찾지 못했습니다. 직접 입력하거나 비워 두세요." });
        return {
          questionNo: no || 1,
          question: question,
          modelAnswer: modelAnswer,
          instructorFeedback: feedback,
          gradingRubric: scoreTable,
          originalMaxScore: parseStatedScore(question),
          questionChars: question.length,
          modelAnswerChars: modelAnswer.length,
          warnings: ownWarnings,
        };
      })
      .filter(function (q) {
        return q.question.trim() || q.modelAnswer.trim();
      });

    var shared = {
      instructorFeedback: joinTexts(roundShared.instructorFeedback),
      gradingRubric: joinTexts(roundShared.gradingRubric),
      other: joinTexts(roundShared.other),
    };

    if (!questions.length) warnings.push({ code: "no_questions", message: "문제 구간을 찾지 못했습니다. 경계를 직접 조정하거나 문제를 직접 입력해 주세요." });
    if (!shared.instructorFeedback && !questions.some(function (q) { return q.instructorFeedback; }))
      warnings.push({ code: "feedback_absent", message: "강사 채점평이 없는 회차입니다. 채점평 없이도 모의고사 등록이 가능합니다." });
    if (!shared.gradingRubric && !questions.some(function (q) { return q.gradingRubric; }))
      warnings.push({ code: "score_table_absent", message: "강사 배점표가 없는 회차입니다. 배점표 없이도 등록이 가능합니다." });
    if (studentAnswer.length)
      warnings.push({
        code: "student_answer_excluded",
        message: "수험생 답안·성적자료 " + studentAnswer.length + "개 구간은 강사 모범답안과 섞지 않고 등록 대상에서 제외했습니다.",
      });

    return {
      questions: questions,
      shared: shared,
      studentAnswer: studentAnswer,
      warnings: warnings,
      segmentCount: segs.length,
    };
  }

  // ---------------------------------------------------------------- 5. 채점 자료 적용 여부

  var MATERIAL_NOTICE =
    "강사 배점표는 AI 채점의 참고 기준으로 활용됩니다. 평가 결과는 CPLA 트레이너의 기존 100점 만점 평가 체계로 제공되며, 강사의 실제 채점 점수와 다를 수 있습니다.";

  /** 등록된 회차 자료의 유무(모범답안·채점평·배점표) */
  function materialAvailability(question, round) {
    var q = question || {};
    var r = round || {};
    var model = String(q.rubric || q.modelAnswer || "").trim();
    var feedback = String((q.instructorFeedback || r.instructorFeedback || {}).text != null ? q.instructorFeedback : (r.instructorFeedback && r.instructorFeedback.text) || "").trim();
    var table = String((r.gradingRubric && r.gradingRubric.text) || "").trim();
    return {
      modelAnswer: { available: !!model, chars: model.length },
      instructorFeedback: { available: !!feedback, chars: feedback.length },
      gradingRubric: { available: !!table, chars: table.length },
    };
  }

  // ---------------------------------------------------------------- 6. 도식·표 지연 분석

  /**
   * 무거운 getOperatorList() 분석 대상은 **사용자가 고른 회차 페이지뿐**이다(§5.5).
   * 이미 분석한 페이지(unchecked=false)는 건너뛴다.
   */
  function planLazyAnalysis(pageMetas, round, opts) {
    var o = opts || {};
    var pages = pagesInRound(pageMetas, round).filter(function (p) {
      return p && p.visual !== false && (p.visualStatus || "unchecked") === "unchecked";
    });
    var max = toNum(o.maxVisualPages) || LIMITS.maxVisualPagesPerRound;
    var textPages = pages.filter(function (p) {
      return toNum(p.chars) >= 12;
    });
    var emptyPages = pages.filter(function (p) {
      return toNum(p.chars) < 12;
    });
    return {
      pages: pages.map(function (p) {
        return p.page;
      }),
      count: pages.length,
      visualCandidateLimit: max,
      textPageCount: textPages.length,
      emptyPageCount: emptyPages.length,
      visibleStatus: pages.length ? "unchecked" : "done",
    };
  }

  /** 도식 해석을 AI에 맡길 페이지를 고른다(이미 4장을 넘으면 사용자가 직접 고른다) */
  function pickVisualCandidates(analyzedPages, max) {
    var list = (Array.isArray(analyzedPages) ? analyzedPages : []).filter(function (p) {
      return p && (p.kind === "text+image" || p.kind === "scan" || (p.flags && p.flags.hasImage));
    });
    return list.slice(0, toNum(max) || LIMITS.maxVisualPagesPerRound);
  }

  // ---------------------------------------------------------------- 7. 상태 표기

  function materialStatus(material, questions) {
    var m = material || {};
    var qs = Array.isArray(questions) ? questions : [];
    if (m.extractionStatus === "extracting") return { code: "extracting", label: STATUS_LABELS.extracting, tone: "info" };
    if (m.extractionStatus === "paused") return { code: "paused", label: STATUS_LABELS.paused, tone: "warn" };
    if (qs.length > 0) return { code: "registered", label: STATUS_LABELS.registered, tone: "done" };
    var approved = (m.rounds || []).some(function (r) {
      return r.status === "approved";
    });
    if (approved) return { code: "reviewed", label: STATUS_LABELS.reviewed, tone: "review" };
    if ((m.rounds || []).some(function (r) { return r.status === "extracted"; }))
      return { code: "reviewing", label: STATUS_LABELS.reviewing, tone: "review" };
    return { code: "text_ready", label: STATUS_LABELS.text_ready, tone: "idle" };
  }

  /**
   * 원본 보관 상태(§9.3) — 기기 보관/클라우드 동기화를 뭉뚱그리지 않는다.
   * @param {boolean} originalInDevice IndexedDB에 원본 Blob이 있는지
   * @param {{state:string}} cloud {state:'synced'|'local_only'|'failed'|'too_large'|'unknown'}
   */
  function storageStatus(originalInDevice, cloud) {
    var c = cloud || { state: "unknown" };
    var syncLabel =
      c.state === "synced"
        ? "클라우드 동기화 완료"
        : c.state === "failed"
          ? "클라우드 동기화 실패(이 기기에만 저장됨)"
          : c.state === "too_large"
            ? "용량 초과로 클라우드 동기화 안 함"
            : "클라우드 미동기화";
    return {
      original: originalInDevice ? "원본 이 기기 보관" : "원본 없음(다시 첨부 필요)",
      originalInDevice: !!originalInDevice,
      sync: syncLabel,
      syncState: c.state || "unknown",
      tone: !originalInDevice ? "warn" : c.state === "synced" ? "done" : c.state === "failed" || c.state === "too_large" ? "warn" : "idle",
    };
  }

  // ---------------------------------------------------------------- 8. 목록 뷰 모델

  function roundLabel(round) {
    var r = round || {};
    var no = r.roundNo == null ? "?" : r.roundNo;
    var title = String(r.title || "").trim();
    return "제" + no + "회" + (title ? " · " + title : "");
  }

  /**
   * 자료 하나를 목록 카드로 표현한다(회차 수·등록 모의고사 수·상태·원본 보관 상태).
   */
  function describeMaterial(material, opts) {
    var o = opts || {};
    var m = material || {};
    var questions = Array.isArray(o.questions) ? o.questions : [];
    var mine = questions.filter(function (q) {
      return q && m.materialId && q.sourceMaterialId === m.materialId;
    });
    var rounds = (Array.isArray(m.rounds) ? m.rounds : []).map(function (r) {
      var rq = mine.filter(function (q) {
        return q.sourceRoundId === r.roundId;
      });
      return {
        roundId: r.roundId,
        roundNo: r.roundNo,
        title: r.title || "",
        label: roundLabel(r),
        startPage: r.startPage,
        endPage: r.endPage,
        pages: toNum(r.endPage) - toNum(r.startPage) + 1,
        status: r.status || "pending",
        statusLabel: ROUND_STATUS_LABELS[r.status || "pending"] || "미검토",
        questionCount: rq.length,
        warnings: Array.isArray(r.warnings) ? r.warnings : [],
      };
    });
    var status = materialStatus(m, mine);
    var storage = storageStatus(o.originalInDevice, o.cloud);
    return {
      materialId: m.materialId,
      fileName: m.fileName || "",
      title: m.title || m.fileName || "이름 없는 자료",
      subject: m.subject || "",
      course: m.course || "",
      year: m.year || "",
      instructor: m.instructor || "",
      pageCount: toNum(m.pageCount),
      fileSizeLabel: formatBytes(m.fileSize),
      fileHashShort: normalizeHash(m.fileHash).slice(0, 12),
      createdAt: m.createdAt || "",
      roundCount: rounds.length,
      approvedRoundCount: rounds.filter(function (r) {
        return r.status === "approved";
      }).length,
      questionCount: mine.length,
      rounds: rounds,
      status: status,
      storage: storage,
      extractionTiming: m.extractionTiming || null,
      searchBlob: [m.title, m.fileName, m.subject, m.course, m.instructor].join(" ").toLowerCase(),
    };
  }

  /** 검색·필터 적용 */
  function filterMaterials(views, filter) {
    var f = filter || {};
    var q = String(f.query || "").trim().toLowerCase();
    var subject = String(f.subject || "all");
    var course = String(f.course || "all");
    return (Array.isArray(views) ? views : []).filter(function (v) {
      if (subject !== "all" && v.subject !== subject) return false;
      if (course !== "all" && v.course !== course) return false;
      if (q && String(v.searchBlob || "").indexOf(q) < 0) return false;
      return true;
    });
  }

  /** 필터에 쓸 GS 기수 후보 */
  function collectCourses(views) {
    var seen = {};
    var out = [];
    (Array.isArray(views) ? views : []).forEach(function (v) {
      var c = String(v.course || "").trim();
      if (!c || seen[c]) return;
      seen[c] = true;
      out.push(c);
    });
    return out.sort();
  }

  // ---------------------------------------------------------------- 9. 추출 통계

  /** 추출 결과 요약(초기 로딩 성능 실측 표시용) */
  function summarizeExtraction(pageMetas, timing) {
    var list = Array.isArray(pageMetas) ? pageMetas : [];
    var total = list.length;
    var chars = 0;
    var empty = 0;
    var tableLike = 0;
    list.forEach(function (p) {
      chars += toNum(p && p.chars);
      if (toNum(p && p.chars) < 12) empty += 1;
      if (p && p.tableLikely) tableLike += 1;
    });
    var t = timing || {};
    return {
      pages: total,
      chars: chars,
      emptyPages: empty,
      tableLikePages: tableLike,
      avgMsPerPage: total ? Math.round(toNum(t.textMs) / total) : 0,
      textMs: toNum(t.textMs),
      totalMs: toNum(t.totalMs),
      textLabel: formatDuration(t.textMs),
      totalLabel: formatDuration(t.totalMs),
      visualStatus: "unchecked",
    };
  }

  var api = {
    VERSION: VERSION,
    LIMITS: LIMITS,
    STATUS_LABELS: STATUS_LABELS,
    ROUND_STATUS_LABELS: ROUND_STATUS_LABELS,
    MATERIAL_NOTICE: MATERIAL_NOTICE,
    utf8Bytes: utf8Bytes,
    formatBytes: formatBytes,
    formatDuration: formatDuration,
    estimateDocBytes: estimateDocBytes,
    checkCapacity: checkCapacity,
    checkCapacityFull: checkCapacityFull,
    checkDocsCapacity: checkDocsCapacity,
    describeLocalSaveError: describeLocalSaveError,
    originalCopyFor: originalCopyFor,
    originalOf: originalOf,
    markEdited: markEdited,
    normalizeHash: normalizeHash,
    findDuplicateMaterial: findDuplicateMaterial,
    findDuplicateQuestion: findDuplicateQuestion,
    mergeRegisteredQuestions: mergeRegisteredQuestions,
    mergeRegisteredQuestionsDetailed: mergeRegisteredQuestionsDetailed,
    mergeReextraction: mergeReextraction,
    validatePdfFile: validatePdfFile,
    validateRoundEdit: validateRoundEdit,
    normalizeRoundList: normalizeRoundList,
    pagesInRound: pagesInRound,
    assignQuestionNumbers: assignQuestionNumbers,
    parseStatedScore: parseStatedScore,
    buildQuestionDrafts: buildQuestionDrafts,
    materialAvailability: materialAvailability,
    planLazyAnalysis: planLazyAnalysis,
    pickVisualCandidates: pickVisualCandidates,
    materialStatus: materialStatus,
    storageStatus: storageStatus,
    roundLabel: roundLabel,
    describeMaterial: describeMaterial,
    filterMaterials: filterMaterials,
    collectCourses: collectCourses,
    summarizeExtraction: summarizeExtraction,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLAStudyCore = api;
})(typeof window !== "undefined" ? window : globalThis);
