/**
 * 앱 DB 크기·중복 측정 (Phase 2.1 작업 1.6) — 읽기 전용 계산. 운영 DB 쓰기·네트워크·AI 호출 없음.
 * 실행: npm run measure:db   (난수·시각을 쓰지 않으므로 같은 입력이면 같은 출력)
 *
 * 6절(작업 2.26)은 study-library.js 의 실제 registerRound 를 vm 으로 실행해 레코드를 만든다(입력 텍스트만 합성, Date 고정).
 *
 * 근거 구분
 *   [실측] PO가 운영에서 잰 값(입력 상수)
 *   [합성] 실제 필드 모양(study-library.js buildRegistrationPayload, app.js performSubmitExam)을 따른 가짜 데이터
 *   [계산] 합성 데이터에 앱 추정식(×1.08) 또는 Firestore 공식 크기 규칙을 적용한 값
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const sandbox = { window: {}, console };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(readFileSync(new URL("../js/study-core.js", import.meta.url), "utf8"), sandbox, { filename: "study-core.js" });
const CORE = sandbox.window.CPLAStudyCore;

// ---------- 기준값 ----------
const OPS = { jsonBytes: 180371, questions: 4, history: 2, date: "2026-12-15" }; // [실측] PO 콘솔 측정
const SAFE = 900 * 1024; // 앱 안전 한도
const HARD = 1024 * 1024; // Firestore 문서 한도 / firebase.js CLOUD_LIMIT
const UID = "x".repeat(28); // Firebase uid 길이(28자)

// ---------- 크기 함수 ----------
const u8 = (s) => Buffer.byteLength(s, "utf8");
const jsonBytes = (v) => u8(JSON.stringify(v));
const est = (v) => CORE.estimateDocBytes(v); // 앱 추정식 = round(JSON UTF-8 × 1.08)

/** Firestore 공식 규칙: 문자열 UTF-8+1, 숫자 8, 불리언 1, null 1, 맵 = Σ(필드명+1 + 값), 배열 = Σ값 */
function fsValue(v) {
  if (v === null) return 1;
  if (typeof v === "string") return u8(v) + 1;
  if (typeof v === "number") return 8;
  if (typeof v === "boolean") return 1;
  if (Array.isArray(v)) return v.reduce((a, x) => a + fsValue(x), 0);
  return Object.keys(v).reduce((a, k) => (v[k] === undefined ? a : a + u8(k) + 1 + fsValue(v[k])), 0);
}
/** 문서 = 문서 이름(경로 조각마다 UTF-8+1, +16) + 필드 합 + 32 */
const fsDoc = (path, fields) => path.reduce((a, s) => a + u8(s) + 1, 0) + 16 + fsValue(fields) + 32;
const mainDoc = (db) => fsDoc(["users", UID], { db });

// 자체 점검: Firestore 문서의 공식 예시(users/jeff/tasks/my_task_id, 4개 필드)는 147바이트다.
assert.equal(fsDoc(["users", "jeff", "tasks", "my_task_id"], { type: "Personal", done: false, priority: 1, description: "Learn Cloud Firestore" }), 147);
assert.equal(est({ a: "가" }), Math.round(u8(JSON.stringify({ a: "가" })) * 1.08));

// ---------- 합성 데이터 [합성] ----------
// 길이 가정(자): 문제 600, 모범답안 4,500, 채점평 2,000, 배점표 1,000, 답안 3,000(25점 권장 4쪽 × 22줄)
// MEASURE_SCALE: 민감도 확인용 길이 배율(기본 1). 예) MEASURE_SCALE=0.6
const SCALE = Number(process.env.MEASURE_SCALE) || 1;
const L = Object.fromEntries(Object.entries({ q: 600, ma: 4500, fb: 2000, tb: 1000, ans: 3000 }).map(([k, v]) => [k, Math.round(v * SCALE)]));
const KO = "근로자사용자임금해고징계인사평가보상직무분석역량모형조직공정성";
function txt(n, seed) {
  let s = "";
  for (let i = 0; i < n; i++) {
    const r = (i * 7 + seed * 13) % 20; // 한글 85% + 공백·문장부호 15%
    s += r === 0 ? " " : r === 1 ? "." : r === 2 ? "," : KO[(i + seed) % KO.length];
  }
  return s;
}
const TS = "2026-12-15T06:36:20.000Z";

function material(id, subject, rounds, perRound) {
  return {
    materialId: id, fileName: id + ".pdf", title: id, fileHash: "a".repeat(64), fileSize: 72279580, pageCount: 217,
    subject, course: "2026년 GS 2기", instructor: "", year: "2026",
    rounds: Array.from({ length: rounds }, (_, i) => ({ roundId: id + "_r" + (i + 1), roundNo: i + 1, title: txt(12, i), startPage: i * 24 + 1, endPage: i * 24 + 24, status: "approved", questionCount: perRound })),
    extractionStatus: "registered", extractionTiming: { textMs: 3250, totalMs: 4100 }, createdAt: TS, updatedAt: TS,
  };
}
function round(mid, no, copies) {
  const fb = txt(L.fb, no), tb = txt(L.tb, no + 1);
  const r = {
    roundId: mid + "_r" + no, materialId: mid, roundNo: no, title: txt(12, no), startPage: 1, endPage: 24, status: "approved", approvedAt: TS,
    instructorFeedback: { text: fb, approved: true, edited: false },
    gradingRubric: { text: tb, approved: true, edited: false,
      verify: { ok: true, rows: Array.from({ length: 6 }, (_, i) => ({ label: txt(20, i), max: 7, items: [{ label: txt(30, i), points: 3 }] })), warnings: [] }, warnings: [] },
    figureNotes: [],
    segments: Array.from({ length: 8 }, (_, i) => ({ type: "question", questionNo: 1, start: i * 1000, end: i * 1000 + 900, page: 3, chars: 900, anchorsVerified: true })),
    warnings: Array.from({ length: 4 }, (_, i) => ({ code: "feedback_absent", message: txt(60, i) })),
    aiUsage: { boundaries: 1, visual: 0, rubric: 0 },
  };
  if (copies) { r.instructorFeedback.originalText = fb; r.gradingRubric.originalText = tb; }
  return r;
}
function question(mid, subject, rno, qno, copies) {
  const seed = rno * 10 + qno;
  const q = {
    id: "lib_" + mid + "_r" + rno + "_q" + qno + "_mk3x9a", subject, question: txt(L.q, seed), rubric: txt(L.ma, seed + 5),
    sourceMaterialId: mid, sourceRoundId: mid + "_r" + rno, sourceQuestionId: mid + "_r" + rno + "#q" + qno, sourceQuestionNo: qno,
    originalMaxScore: 25, instructorFeedback: "", materialLink: { modelAnswer: true, instructorFeedback: true, gradingRubric: true },
    scoreTableVerify: { warnings: [], statedTotal: 25 }, hasInstructorFeedback: true, hasGradingRubric: true,
    materialTitle: mid, roundLabel: "제" + rno + "회", sourcePages: [3, 4], sourceModelAnswerPages: [5, 6, 7], edited: false, createdAt: TS,
  };
  if (copies) { q.sourceOriginalQuestion = q.question; q.sourceOriginalModelAnswer = q.rubric; }
  return q;
}
const composedRubric = (seed) => "[기본 모범답안]\n" + txt(L.ma, seed + 5) + "\n\n[강사 채점평 및 주의사항]\n" + txt(L.fb, seed) + "\n\n[강사 배점표]\n" + txt(L.tb, seed + 1);
function feedback() {
  return { score: 64, details: { issue: 18, law: 15, logic: 14, conclusion: 9, format: 8 }, verdict: txt(150, 1), good: txt(400, 2), missing: txt(400, 3),
    deductions: [1, 2, 3, 4, 5].map((i) => txt(120, i)), next3: [1, 2, 3].map((i) => txt(80, i)), groundingReasonType: "rubric_and_law_mcp",
    rubricCheck: { checked: true, summary: txt(300, 4), items: Array.from({ length: 8 }, (_, i) => ({ title: txt(40, i), status: "partial", note: txt(150, i) })), missingIssues: [txt(40, 1), txt(40, 2)], missingPrecedents: [] },
    lawVerification: { ok: true, checked: false, skipped: true, skipReason: "non_law_subject", items: [], errorCount: 0, validCount: 0, rawReport: "" },
    usedModel: "gemini-model", fallbackUsed: false, attempts: [{ model: "gemini-model", attempt: 1, ok: true, ms: 41000 }],
    pipelineTiming: { trackAMs: 30000, trackBMs: 0, stage1ParallelMs: 30000, stage2Ms: 41000, totalMs: 71000, usedModel: "gemini-model", fallbackUsed: false } };
}
/** mode: current(현재 모양) | dedupe(채점 기준은 공유 스냅샷 참조, fullAnswer는 answerLines에서 다시 만듦) */
function history(i, q, mode) {
  const seed = i % 7;
  const answerLines = {};
  const lines = [];
  for (let k = 0; k * 40 < L.ans; k++) { const s = txt(Math.min(40, L.ans - k * 40), seed + k); lines.push(s); answerLines[Math.floor(k / 22) + 1 + "-" + ((k % 22) + 1)] = s; }
  const r = { id: 1765780580000 + i, date: "2026-12-15", subject: q.subject, question: q.question, time: 50, score: 64, feedback: feedback(), answerLines,
    sourceMaterialId: q.sourceMaterialId, sourceRoundId: q.sourceRoundId, sourceQuestionId: q.id };
  if (mode === "current") { r.rubric = composedRubric(q.sourceQuestionNo); r.fullAnswer = lines.join("\n"); }
  else r.rubricRef = "snap_" + q.id;
  return r;
}
const summary = (i, q) => ({ id: 1765780580000 + i, date: "2026-12-15", subject: q.subject, score: 64, attemptId: "att_" + (1765780580000 + i),
  attempt: { v: 1, kind: "round", groupId: "g" + Math.floor(i / 2), scope: { roundId: q.sourceRoundId, questionId: q.id }, originalMaxScore: 25 } });

// 기존 학습 기능 [합성 가정]: 플래시카드 40장, 개요 3개, 학습 기록 30일
function legacy() {
  return {
    flashcards: Array.from({ length: 40 }, (_, i) => ({ id: 1765000000000 + i, subject: "노동법", front: txt(60, i), back: txt(200, i + 1), repetition: 2, interval: 6, efactor: 2.5, nextReview: "2026-12-20" })),
    outlines: Array.from({ length: 3 }, (_, i) => ({ id: 1765100000000 + i, subject: "노동법", title: txt(20, i), content: txt(1500, i), repetition: 1, interval: 1, efactor: 2.5, nextReview: "2026-12-16" })),
    lastStudyDate: "2026-12-15", streak: 5, maxStreak: 12,
    studyLog: Object.fromEntries(Array.from({ length: 30 }, (_, i) => ["2026-11-" + String(i + 1).padStart(2, "0"), { fc: 20, exam: 1 }])),
  };
}

/** specs: [{ id, subject, rounds, perRound }] */
function library(specs, copies) {
  const out = { studyMaterials: [], studyRounds: [], questions: [] };
  for (const s of specs) {
    out.studyMaterials.push(material(s.id, s.subject, s.rounds, s.perRound));
    for (let r = 1; r <= s.rounds; r++) {
      out.studyRounds.push(round(s.id, r, copies));
      for (let q = 1; q <= s.perRound; q++) out.questions.push(question(s.id, s.subject, r, q, copies));
    }
  }
  return out;
}

/**
 * 구조별 앱 DB 생성
 *  cur: 현재 구조 | G: 원문 사본 제거 | H: G + 기록 중복 제거 | I: G + 기록 분리 | J: G + 기록·자료 분리
 * 반환: { db, side: [{path, fields}] } — side는 본문서 밖 하위 문서
 */
function build(kind, specs, nHistory) {
  const lib = library(specs, kind === "cur");
  const db = { history: [], ...legacy(), studyMaterials: lib.studyMaterials, studyRounds: lib.studyRounds, questions: lib.questions };
  const side = [];
  for (let i = 0; i < nHistory; i++) {
    const q = lib.questions[i % lib.questions.length];
    if (kind === "cur" || kind === "G") db.history.push(history(i, q, "current"));
    else if (kind === "H") {
      db.history.push(history(i, q, "dedupe"));
      (db.rubricSnapshots = db.rubricSnapshots || {})["snap_" + q.id] = composedRubric(q.sourceQuestionNo);
    } else {
      db.history.push(summary(i, q));
      side.push({ path: ["users", UID, "attempts", "att_" + (1765780580000 + i)], fields: { attempt: { ...history(i, q, "current"), v: 1 } } });
    }
  }
  if (kind === "J") {
    for (const r of db.studyRounds) {
      side.push({ path: ["users", UID, "rounds", r.roundId], fields: { round: r, questions: db.questions.filter((q) => q.sourceRoundId === r.roundId) } });
    }
    db.studyRounds = [];
    db.questions = db.questions.map((q) => ({ id: q.id, subject: q.subject, sourceRoundId: q.sourceRoundId, sourceQuestionNo: q.sourceQuestionNo, originalMaxScore: q.originalMaxScore }));
  }
  return { db, side };
}

/** 구성 비율(JSON 바이트 기준 근사. 키 이름·괄호는 각 묶음의 메타로 계산) */
function composition(db) {
  const total = jsonBytes(db);
  const s = (v) => (v == null ? 0 : jsonBytes(v));
  const sum = (list, f) => list.reduce((a, x) => a + f(x), 0);
  const H = s(db.history), Q = s(db.questions), R = s(db.studyRounds), M = s(db.studyMaterials), SN = s(db.rubricSnapshots);
  const dupH = sum(db.history, (h) => s(h.rubric) + s(h.fullAnswer));
  const prob = sum(db.questions, (q) => s(q.question));
  const instQ = sum(db.questions, (q) => s(q.rubric));
  const dupQ = sum(db.questions, (q) => s(q.sourceOriginalQuestion) + s(q.sourceOriginalModelAnswer));
  const instR = sum(db.studyRounds, (r) => s(r.instructorFeedback && r.instructorFeedback.text) + s(r.gradingRubric && r.gradingRubric.text));
  const dupR = sum(db.studyRounds, (r) => s(r.instructorFeedback && r.instructorFeedback.originalText) + s(r.gradingRubric && r.gradingRubric.originalText));
  const parts = {
    학습자료: M + (Q - prob - instQ - dupQ) + (R - instR - dupR),
    문제: prob,
    강사자료: instQ + instR + SN,
    응시기록: H - dupH,
    중복: dupQ + dupR + dupH,
  };
  parts.기존학습 = total - Object.values(parts).reduce((a, b) => a + b, 0);
  return { total, parts };
}

// ---------- 출력 도우미 ----------
const KiB = (b) => (b / 1024).toFixed(1);
const pct = (b, lim) => ((b / lim) * 100).toFixed(1) + "%";
const out = [];
const table = (head, rows) => { out.push("| " + head.join(" | ") + " |", "|" + head.map(() => "---").join("|") + "|", ...rows.map((r) => "| " + r.join(" | ") + " |"), ""); };
function sizeRow(label, basis, db) {
  const j = jsonBytes(db), e = est(db), f = mainDoc(db);
  return [label, basis, j.toLocaleString("en-US"), KiB(e), KiB(f), pct(e, SAFE), pct(f, HARD)];
}
const SIZE_HEAD = ["시나리오", "근거", "원본 JSON(B)", "×1.08 추정(KiB)", "Firestore 규칙(KiB)", "안전 한도 사용률(추정 기준)", "1MiB 사용률(규칙 기준)"];

const GS = (id, subject, rounds, perRound) => ({ id, subject, rounds, perRound });
const ONE = [GS("mat_hr", "인사노무관리론", 1, 2)];
const NINE = [GS("mat_hr", "인사노무관리론", 9, 2)];
const MULTI = [GS("mat_lab", "노동법", 9, 3), GS("mat_adm", "행정쟁송법", 9, 3), GS("mat_hr", "인사노무관리론", 9, 2), GS("mat_org", "경영조직론", 9, 2)];

// ---------- 1. 시나리오 A~E ----------
out.push("## 1. 시나리오별 앱 DB 크기 (본문서 `users/{uid}`)", "");
const opsEst = Math.round(OPS.jsonBytes * 1.08);
const bSyn = build("cur", [GS("mat_hr", "인사노무관리론", 2, 2)], 2).db; // 운영 규모 재현: 문항 4, 기록 2
table(SIZE_HEAD, [
  ["A 운영 기준선 (" + OPS.date + ", 문항 " + OPS.questions + "·기록 " + OPS.history + ")", "실측(JSON)·계산(×1.08)", OPS.jsonBytes.toLocaleString("en-US"), KiB(opsEst), "미측정", pct(opsEst, SAFE), "미측정"],
  sizeRow("B 운영 규모 합성 재현 (2회차·문항 4·기록 2, 현재 구조)", "합성·계산", bSyn),
  sizeRow("C PDF 1회차 등록 (문항 2, 기록 0)", "합성·계산", build("cur", ONE, 0).db),
  sizeRow("D 9회차 등록 (문항 18, 기록 0)", "합성·계산", build("cur", NINE, 0).db),
  sizeRow("E 4과목 GS 각 9회차 (문항 90, 기록 0)", "합성·계산", build("cur", MULTI, 0).db),
  sizeRow("E + G 원문 사본 제거", "합성·계산", build("G", MULTI, 0).db),
  sizeRow("E + J 자료 분리(본문서만)", "합성·계산", build("J", MULTI, 0).db),
]);
out.push("- B와 A의 차이: 합성 " + jsonBytes(bSyn).toLocaleString("en-US") + "B / 실측 " + OPS.jsonBytes.toLocaleString("en-US") + "B = " + (jsonBytes(bSyn) / OPS.jsonBytes).toFixed(2) + "배. 운영 데이터의 실제 구성(플래시카드 수, 문항 출처)은 미측정이라 차이의 원인은 확정하지 않는다.", "");

// ---------- 2. 시나리오 F~J: 9회차 + 응시 기록 N건 ----------
out.push("## 2. 9회차 등록 + 응시 기록 N건 — 구조별 본문서 크기 (Firestore 규칙 KiB / 1MiB 사용률)", "");
const KINDS = [["cur", "현재 구조"], ["G", "G 원문 사본 제거"], ["H", "H G+기록 중복 제거"], ["I", "I G+기록 분리"], ["J", "J G+기록·자료 분리"]];
const NS = [0, 5, 10, 20, 50, 100];
table(["기록 수", ...KINDS.map((k) => k[1])], NS.map((n) => [String(n), ...KINDS.map(([k]) => { const f = mainDoc(build(k, NINE, n).db); return KiB(f) + " / " + pct(f, HARD) + (f > HARD ? " **초과**" : ""); })]));

const i100 = build("I", NINE, 100), j100 = build("J", NINE, 100);
const maxSide = (list, seg) => Math.max(...list.filter((d) => d.path[2] === seg).map((d) => fsDoc(d.path, d.fields)));
out.push("- I·J 하위 문서: 기록 문서 1건 " + KiB(maxSide(i100.side, "attempts")) + " KiB, J의 회차 문서(회차+문항 2개) 최대 " + KiB(maxSide(j100.side, "rounds")) + " KiB. 모두 1MiB보다 훨씬 작다.", "");

// ---------- 3. 구성 비율 ----------
out.push("## 3. 구성 비율 (JSON 바이트 기준 근사)", "");
const compCases = [["B 운영 규모 재현", bSyn], ["D 9회차", build("cur", NINE, 0).db], ["F 9회차+기록 20 (현재)", build("cur", NINE, 20).db], ["G 9회차+기록 20", build("G", NINE, 20).db], ["H 9회차+기록 20", build("H", NINE, 20).db], ["I 9회차+기록 20 (본문서)", build("I", NINE, 20).db]];
const PART_KEYS = ["학습자료", "문제", "강사자료", "응시기록", "중복", "기존학습"];
table(["경우", "합계(KiB)", ...PART_KEYS], compCases.map(([label, db]) => { const c = composition(db); return [label, KiB(c.total), ...PART_KEYS.map((k) => pct(c.parts[k], c.total))]; }));
out.push("- 학습자료 = 자료·회차·문항의 메타 필드와 키 이름, 강사자료 = 모범답안·채점평·배점표(H는 공유 스냅샷 포함), 중복 = 원문 사본·기록 안의 채점 기준 복사본·fullAnswer.", "");

// ---------- 4. 회차 응시 반복 시 한도 도달 ----------
out.push("## 4. 9회차 등록 후 회차 응시(2문항 = 기록 2건)를 반복할 때 한도 도달 회차", "");
function reach(kind) {
  // 레코드 크기는 순번과 무관하게 거의 같으므로 증분 합으로 계산하고, 100건 시점은 전체 계산과 맞춰 본다.
  const lib = build(kind, NINE, 0).db;
  let fs = mainDoc(lib), js = jsonBytes(lib);
  const seen = new Set();
  const hit = { warn: null, block: null, reject: null };
  for (let n = 0; n < 20000 && hit.reject == null; n++) {
    const q = lib.questions[n % lib.questions.length];
    let rec;
    if (kind === "cur" || kind === "G") rec = history(n, q, "current");
    else if (kind === "H") rec = history(n, q, "dedupe");
    else rec = summary(n, q);
    fs += fsValue(rec); js += jsonBytes(rec) + (n === 0 ? 0 : 1);
    if (kind === "H" && !seen.has(q.id)) {
      seen.add(q.id);
      const v = composedRubric(q.sourceQuestionNo), k = "snap_" + q.id;
      fs += u8(k) + 1 + fsValue(v) + (seen.size === 1 ? u8("rubricSnapshots") + 1 : 0);
      js += jsonBytes(k) + 1 + jsonBytes(v) + (seen.size === 1 ? jsonBytes("rubricSnapshots") + 4 : 1); // 첫 항목: ,"rubricSnapshots":{ }
    }
    if (n + 1 === 100) {
      const full = build(kind, NINE, 100).db;
      assert.equal(fs, mainDoc(full), kind + " 증분 계산(규칙)");
      assert.equal(js, jsonBytes(full), kind + " 증분 계산(JSON)");
    }
    const e = Math.round(js * 1.08), round = Math.ceil((n + 1) / 2);
    if (hit.warn == null && e > SAFE) hit.warn = round;
    if (hit.block == null && e > HARD) hit.block = round;
    if (hit.reject == null && fs > HARD) hit.reject = round;
  }
  return hit;
}
table(["구조", "앱 경고(추정 900KiB)", "앱 동기화 중단(추정 1MiB)", "Firestore 거절(규칙 1MiB)"], KINDS.map(([k, label]) => {
  const h = reach(k);
  const f = (v) => (v == null ? "10,000회 이내 없음" : v.toLocaleString("en-US") + "회째");
  return [label, f(h.warn), f(h.block), f(h.reject)];
}));

// ---------- 5. 비용·전송량 ----------
out.push("## 5. 하루 사용량 추정 (사용자 1명, 9회차 + 기록 20건 상태)", "");
// [합성 가정] 기기 2대(작성 PC + 다른 기기가 실시간 수신), 앱 열기 기기당 3회, 회차 응시 1회(저장 2회), 플래시카드 평가 30회(저장 30회), 결과 상세 열람 2회
const P = { devices: 2, opens: 3, examSaves: 2, fcSaves: 30, detailViews: 2 };
function daily(kind) {
  const { db, side } = build(kind, NINE, 20);
  const main = mainDoc(db);
  const saves = P.examSaves + P.fcSaves;
  const att = kind === "I" || kind === "J" ? fsDoc(side[0].path, side[0].fields) : 0;
  const writes = saves + (att ? P.examSaves : 0);
  const reads = P.devices * P.opens + saves * (P.devices - 1) + (att ? P.detailViews : 0);
  const egress = (P.devices * P.opens + saves * (P.devices - 1)) * main + (att ? P.detailViews * att : 0);
  return { main, writes, reads, egress };
}
const FREE = { reads: 50000, writes: 20000, egressMonth: 10 * 1024 ** 3 };
table(["구조", "본문서(KiB)", "쓰기/일", "읽기/일", "전송/일(MiB)", "전송/월(MiB)", "무료 한도로 감당 가능한 사용자 수(읽기·쓰기·전송 중 최소)"], KINDS.map(([k, label]) => {
  const d = daily(k);
  const users = Math.floor(Math.min(FREE.reads / d.reads, FREE.writes / d.writes, FREE.egressMonth / (d.egress * 30)));
  return [label, KiB(d.main), String(d.writes), String(d.reads), (d.egress / 1024 ** 2).toFixed(1), ((d.egress * 30) / 1024 ** 2).toFixed(0), users.toLocaleString("en-US") + "명"];
}));
out.push("- 본문서가 1MiB를 넘는 구조는 실제로는 동기화가 중단된다. 그 행은 한도가 없다고 가정한 비교값이다.");
out.push("- 전송량은 문서 크기(규칙 기준)를 그대로 곱한 값이다. 실제 전송은 압축·프로토콜 차이가 있어 미측정이다.", "- 자기 기기의 쓰기 확인이 읽기로 과금되는지는 확인하지 않았다(미검증). 위 표는 다른 기기 수신만 읽기로 셌다.", "");

out.push("가정: 길이 배율 " + SCALE + ", 문자 길이 L=" + JSON.stringify(L) + ", 회차당 2문항(E의 법학 과목은 3문항), 응시 기록은 회차 문항을 순서대로 돌아가며 푼다.", "");

// ---------- 6. 2B 변경 전후 비교 (작업 2.26) ----------
// 레코드는 study-library.js 의 실제 registerRound(→ buildRegistrationPayload·persistDrafts)를 vm 으로 돌려 만든다.
// 입력(문제·모범답안·채점평·배점표·공통 지문 텍스트와 길이)만 합성이다. 컨텍스트의 Date 를 고정해 id·시각이 매번 같다.
const CT_LEN = Math.round(500 * SCALE); // [합성 가정] 공통 지문 500자
const FIXED_NOW = 1765780580000;

function loadLibrary() {
  const sb = { window: {}, console, setTimeout, document: { getElementById: () => null } };
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext("Date = class extends Date { constructor(...a) { super(...(a.length ? a : [" + FIXED_NOW + "])); } static now() { return " + FIXED_NOW + "; } };", sb);
  for (const f of ["rubric-verify.js", "study-core.js", "study-adapter.js", "exam-session.js", "study-library.js"]) {
    vm.runInContext(readFileSync(new URL("../js/" + f, import.meta.url), "utf8"), sb, { filename: f });
  }
  return { win: sb.window, LIB: sb.window.CPLAStudyLibrary };
}
const { win: LIBWIN, LIB } = loadLibrary();

/** 검토 화면(S.review)과 같은 모양의 입력. 승인본 = 원문(수정 없음)이므로 원문 사본은 만들어지지 않아야 한다. */
function reviewInput(mid, no, perRound) {
  const questions = Array.from({ length: perRound }, (_, i) => {
    const qno = i + 1, seed = no * 10 + qno;
    const question = txt(L.q, seed), modelAnswer = txt(L.ma, seed + 5);
    return { questionNo: qno, question, modelAnswer, originalQuestion: question, originalModelAnswer: modelAnswer, instructorFeedback: "", gradingRubric: txt(L.tb, seed + 2),
      originalMaxScore: 25, questionPages: [3, 4], modelAnswerPages: [5, 6, 7] };
  });
  const fb = txt(L.fb, no), tb = txt(L.tb, no + 1), common = txt(CT_LEN, no + 3);
  const segments = [{ type: "other", start: 0, end: common.length, page: 1, chars: common.length }];
  for (let i = 0; i < 8; i++) segments.push({ type: "question", questionNo: (i % perRound) + 1, start: 1000 + i * 1000, end: 1900 + i * 1000, page: 3, chars: 900, anchorsVerified: true });
  return {
    roundId: mid + "_r" + no, materialId: mid, material: { subject: "인사노무관리론", title: mid, fileName: mid + ".pdf" },
    roundMeta: { roundNo: no, title: txt(12, no), startPage: 1, endPage: 24 },
    drafts: { shared: { instructorFeedback: fb, originalInstructorFeedback: fb, gradingRubric: tb, originalGradingRubric: tb }, questions },
    scoreVerify: { ok: true, rows: Array.from({ length: 6 }, (_, i) => ({ label: txt(20, i), max: 7, items: [{ label: txt(30, i), points: 3 }] })), warnings: [] },
    visuals: [], segments, documentText: common, otherAssignments: {},
    warnings: Array.from({ length: 4 }, (_, i) => ({ code: "feedback_absent", message: txt(60, i) })),
    aiUsage: { boundaries: 1, visual: 0, rubric: 0 },
    step4: { include: questions.map(() => true), selection: { modelAnswer: true, instructorFeedback: true, gradingRubric: true } },
    approved: false,
  };
}

/** 문항 전용 배점표·공통 지문을 입력에서 뺀다(검증용: 아래 strip 규칙과 같은 결과여야 한다). */
function reviewWithout(rv, o) {
  if (o.qGR) rv.drafts.questions.forEach((q) => { q.gradingRubric = ""; });
  if (o.common) { rv.segments = rv.segments.filter((s) => s.type !== "other"); rv.documentText = ""; }
  return rv;
}

/** 실제 registerRound 로 rounds 회차(회차당 perRound문항)를 등록한 앱 DB. 기존 학습 기능은 위 합성 legacy() 그대로. */
async function registerAll(rounds, perRound, strip) {
  const db = { history: [], ...legacy(), studyMaterials: [material("mat_hr", "인사노무관리론", rounds, perRound)], studyRounds: [], questions: [] };
  LIBWIN.getAppDB = () => db;
  LIBWIN.saveAppDB = () => {};
  LIBWIN.CPLAStudyStore = { saveSession: async () => {}, getPdf: async () => null };
  for (let no = 1; no <= rounds; no++) {
    LIB.render(); // 내부 모듈 참조를 연결한다(목록 DOM 이 없어 바로 돌아온다)
    LIB._state.review = reviewWithout(reviewInput("mat_hr", no, perRound), strip || {});
    LIB._state.wizard = { step: 4 };
    await LIB.registerRound();
  }
  assert.equal(db.studyRounds.length, rounds, "등록 회차 수(등록이 용량 점검 등으로 막히지 않았는가)");
  assert.equal(db.questions.length, rounds * perRound, "등록 문항 수");
  return db;
}

// 변경 전 구조를 변경 후 레코드에서 규칙대로 만든다(구버전 파일·git 은 쓰지 않는다). 모두 원본을 바꾸지 않고 복사본을 돌려준다.
const clone = (v) => JSON.parse(JSON.stringify(v));
/** 원문 사본 추가: 변경 전에는 승인본이 원문과 같아도 사본을 저장했다(2B §4.3 이전). */
function addCopies(db) {
  const d = clone(db);
  for (const r of d.studyRounds) { r.instructorFeedback.originalText = r.instructorFeedback.text; r.gradingRubric.originalText = r.gradingRubric.text; }
  for (const q of d.questions) { q.sourceOriginalQuestion = q.question; q.sourceOriginalModelAnswer = q.rubric; }
  return d;
}
/** 문항 전용 gradingRubric 제거: 필드와 그 검증 결과(scoreTableVerify)를 뺀다(등록 코드는 배점표가 없으면 null 로 둔다). */
function stripQGR(db) {
  const d = clone(db);
  for (const q of d.questions) { delete q.gradingRubric; q.scoreTableVerify = null; }
  return d;
}
/** 공통 지문 제거: 회차의 commonText 와 미배정(other) 구간 기록을 뺀다. */
function stripCommon(db) {
  const d = clone(db);
  for (const r of d.studyRounds) { delete r.commonText; r.segments = r.segments.filter((s) => s.type !== "other"); }
  return d;
}

const delta = (n) => (n >= 0 ? "+" : "") + n.toLocaleString("en-US");
function deltaRow(label, basis, bef, aft) {
  const jb = jsonBytes(bef), ja = jsonBytes(aft);
  return [label, basis, jb.toLocaleString("en-US"), ja.toLocaleString("en-US"), delta(ja - jb), (ja >= jb ? "+" : "") + (((ja - jb) / jb) * 100).toFixed(1) + "%", delta(mainDoc(aft) - mainDoc(bef))];
}
const DELTA_HEAD = ["규모", "근거", "변경 전 JSON(B)", "변경 후 JSON(B)", "차이(B)", "차이율", "차이 Firestore 규칙(B)"];
const libBytes = (db) => jsonBytes({ m: db.studyMaterials, r: db.studyRounds, q: db.questions });

const after1 = await registerAll(1, 2), after9 = await registerAll(9, 2);

// 자체 점검 (1) 같은 입력이면 같은 레코드가 나온다
assert.equal(JSON.stringify(after1), JSON.stringify(await registerAll(1, 2)), "같은 입력 → 같은 결과");
// (2) 현재 코드는 승인본=원문이면 사본을 만들지 않는다(변경 후 상태 확인)
for (const db of [after1, after9]) {
  assert.ok(db.questions.every((q) => q.sourceOriginalQuestion === undefined && q.sourceOriginalModelAnswer === undefined));
  assert.ok(db.studyRounds.every((r) => r.instructorFeedback.originalText === undefined && r.gradingRubric.originalText === undefined));
  assert.ok(db.questions.every((q) => typeof q.gradingRubric === "string" && q.gradingRubric.length > 0), "문항 전용 배점표가 저장된다");
  assert.ok(db.studyRounds.every((r) => typeof r.commonText === "string" && r.commonText.length > 0), "공통 지문이 저장된다");
}
// (3) 제거 규칙이 실제 등록 코드의 '배점표·공통 지문 없음' 결과와 같다(변경 전 재현 방식이 맞는지 확인)
assert.equal(JSON.stringify(stripQGR(after1)), JSON.stringify(await registerAll(1, 2, { qGR: true })), "stripQGR = 실제 등록(문항 배점표 없음)");
assert.equal(JSON.stringify(stripCommon(after1)), JSON.stringify(await registerAll(1, 2, { common: true })), "stripCommon = 실제 등록(공통 지문 없음)");
assert.equal(JSON.stringify(stripCommon(stripQGR(after9))), JSON.stringify(await registerAll(9, 2, { qGR: true, common: true })), "9회차 둘 다 없음");
// (4) 방향 확인
assert.ok(jsonBytes(addCopies(after1)) > jsonBytes(after1) && jsonBytes(after1) > jsonBytes(stripQGR(after1)) && jsonBytes(after1) > jsonBytes(stripCommon(after1)));

out.push("## 6. 2B 변경 전후 저장 용량 비교 (작업 2.26)", "");
out.push("**합성 데이터 결과이며 실제 PDF 측정값이 아님.** 모든 값은 [합성] 입력 또는 [계산]이다. [실측]은 없다.", "");
out.push("- 레코드 생성: [합성] 텍스트를 넣어 study-library.js 의 실제 `registerRound`(buildRegistrationPayload·persistDrafts)를 vm 으로 실행했다. 문제·모범답안·채점평·배점표·공통 지문의 길이와 내용, 구간·경고·배점표 검증 값, 자료(material)와 기존 학습 기능은 [합성]이다.");
out.push("- 변경 전 구조: 변경 후 레코드에 원문 사본 필드를 더하고(addCopies), 문항 전용 배점표와 공통 지문을 규칙대로 빼서(stripQGR·stripCommon) 만들었다. 그 뺀 결과는 같은 등록 코드에 배점표·공통 지문 없는 입력을 넣은 결과와 일치함을 스크립트 안에서 assert 로 확인한다.");
out.push("- 가정 길이(자): 문제 " + L.q + ", 모범답안 " + L.ma + ", 채점평 " + L.fb + ", 배점표 " + L.tb + "(문항 전용 배점표도 같은 길이로 가정하고 회차 공통 배점표는 그대로 둔다 = 상한), 공통 지문 " + CT_LEN + ". 회차당 2문항. 크기 계산은 [계산].", "");

out.push("### 6-1. 원문 사본 제거 효과 (변경 전: 승인본이 원문과 같아도 사본 저장 → 변경 후: 사본 없음, `CPLAStudyCore.originalCopyFor`)", "");
table(DELTA_HEAD, [
  deltaRow("1회차 (문항 2)", "[합성]·[계산]", addCopies(after1), after1),
  deltaRow("9회차 (문항 18)", "[합성]·[계산]", addCopies(after9), after9),
]);

out.push("### 6-2. 문항 전용 배점표(gradingRubric) 추가 영향 (문항 레코드에 저장하기 전 → 후)", "");
table(DELTA_HEAD, [
  deltaRow("1회차 (문항 2)", "[합성]·[계산]", stripQGR(after1), after1),
  deltaRow("9회차 (문항 18)", "[합성]·[계산]", stripQGR(after9), after9),
]);

out.push("### 6-3. 공통 지문(commonText) 추가 영향 (회차 레코드에 없는 경우 → 있는 경우, 미배정 구간 기록 1건 포함)", "");
table(DELTA_HEAD, [
  deltaRow("1회차 (문항 2)", "[합성]·[계산]", stripCommon(after1), after1),
  deltaRow("9회차 (문항 18)", "[합성]·[계산]", stripCommon(after9), after9),
]);

out.push("### 6-4. 1회차·9회차 등록: 변경 전 vs 후 (사본 있음·배점표 없음·공통 지문 없음 → 사본 없음·배점표 있음·공통 지문 있음)", "");
const before1 = addCopies(stripCommon(stripQGR(after1))), before9 = addCopies(stripCommon(stripQGR(after9)));
const totalRow = (label, db) => {
  const j = jsonBytes(db), e = est(db), f = mainDoc(db);
  return [label, "[합성]·[계산]", libBytes(db).toLocaleString("en-US"), j.toLocaleString("en-US"), KiB(e), KiB(f), pct(e, SAFE), pct(f, HARD)];
};
table(["시나리오", "근거", "등록 자료 합계 JSON(B)", "앱 DB JSON(B)", "×1.08 추정(KiB)", "Firestore 규칙(KiB)", "안전 한도 900KiB 사용률(추정 기준)", "1MiB 사용률(규칙 기준)"], [
  totalRow("1회차 변경 전", before1), totalRow("1회차 변경 후", after1),
  totalRow("9회차 변경 전", before9), totalRow("9회차 변경 후", after9),
]);
table(DELTA_HEAD, [
  deltaRow("1회차 변경 전 → 후", "[합성]·[계산]", before1, after1),
  deltaRow("9회차 변경 전 → 후", "[합성]·[계산]", before9, after9),
]);
out.push("- 앱 DB JSON·추정·규칙 크기에는 기존 학습 기능([합성] 플래시카드 40장 등)과 자료(material) 1건이 포함된다. 등록 자료 합계는 자료·회차·문항만의 JSON 바이트다. 위 시나리오 C·D(현재 구조, 원문 사본 포함 합성)와는 모양이 달라 값이 같지 않다.");
console.log(out.join("\n"));
