/**
 * 통합 학습자료실 Phase 2 — 저장소·어댑터·회차/문항 구조 단위 테스트
 *
 * 브라우저에 그대로 배포되는 js/study-core.js · js/study-idb.js · js/study-adapter.js 를
 * 같은 파일 그대로 vm 으로 읽어 검증한다(테스트용 사본을 따로 두지 않는다).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function loadBrowserModules(files) {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  window_assign(sandbox);
  vm.createContext(sandbox);
  for (const rel of files) {
    const code = readFileSync(new URL(rel, import.meta.url), "utf8");
    vm.runInContext(code, sandbox);
  }
  return sandbox;
  function window_assign(s) {
    s.window = s;
  }
}

const ENV = loadBrowserModules([
  "../js/pdf-extract.js",
  "../js/rubric-verify.js",
  "../js/study-core.js",
  "../js/study-idb.js",
  "../js/study-adapter.js",
]);

const CORE = ENV.CPLAStudyCore;
const STORE = ENV.CPLAStudyStore;
const ADP = ENV.CPLAStudyAdapter;
const RV = ENV.CPLARubricVerify;

function plain(v) {
  return JSON.parse(JSON.stringify(v));
}

// ------------------------------------------------------------------ 1. 저장 용량 보호

test("저장 용량: UTF-8 바이트를 세고(한글 3바이트) 직렬화 추정에 오버헤드를 더한다", () => {
  assert.equal(CORE.utf8Bytes("abc"), 3);
  assert.equal(CORE.utf8Bytes("가"), 3);
  assert.equal(CORE.utf8Bytes("가ab"), 5);
  const bytes = CORE.estimateDocBytes({ text: "가".repeat(1000) });
  assert.ok(bytes >= 3000, "한글 1000자는 최소 3000바이트");
});

test("저장 용량: 안전 한도 이하면 통과, 넘으면 경고, 1MiB를 넘으면 중단한다", () => {
  const db = { questions: [] };
  const small = CORE.checkCapacity(db, { a: "짧은 자료" });
  assert.equal(small.ok, true);
  assert.equal(small.level, "ok");

  const nearSafe = CORE.checkCapacity({ pad: "가".repeat(300000) }, { x: 1 });
  assert.equal(nearSafe.level, "warn");
  assert.equal(nearSafe.ok, true);

  const blocked = CORE.checkCapacity({ pad: "가".repeat(340000) }, [{ q: "나".repeat(10000) }]);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.level, "blocked");
  assert.match(blocked.message, /자동으로 자르거나 지우지 않았습니다/);
});

test("저장 용량: 초과해도 저장할 내용을 줄이거나 자르지 않는다", () => {
  const pending = { question: "문".repeat(5000), rubric: "답".repeat(5000) };
  const before = JSON.stringify(pending);
  CORE.checkCapacity({ pad: "가".repeat(400000) }, pending);
  assert.equal(JSON.stringify(pending), before);
});

test("저장 용량: localStorage 실패 문구를 사용자가 이해할 수 있게 바꾼다", () => {
  assert.match(CORE.describeLocalSaveError({ name: "QuotaExceededError" }), /저장 공간이 가득/);
  assert.match(CORE.describeLocalSaveError({ name: "SecurityError", message: "blocked" }), /기존 데이터는 그대로/);
});

// ------------------------------------------------------------------ 2. 해시 중복

test("중복 등록: 같은 SHA-256은 대소문자와 무관하게 찾아낸다", () => {
  const materials = [
    { materialId: "m1", fileHash: "ABCDEF0123", title: "자료1" },
    { materialId: "m2", fileHash: "ffff", title: "자료2" },
  ];
  const dup = CORE.findDuplicateMaterial(materials, "abcdef0123");
  assert.equal(dup.materialId, "m1");
  assert.equal(CORE.findDuplicateMaterial(materials, "abcdef0123", "m1"), null);
  assert.equal(CORE.findDuplicateMaterial(materials, "zzz"), null);
  assert.equal(CORE.normalizeHash("  AA bb "), "aa bb");
});

test("PDF 점검: 확장자·크기 문제를 경고하되 등록 자체는 막지 않는다", () => {
  const big = CORE.validatePdfFile({ name: "big.pdf", size: 200 * 1024 * 1024 });
  assert.equal(big.ok, true);
  assert.match(big.warnings.join(" "), /PC·태블릿/);
  const wrong = CORE.validatePdfFile({ name: "a.hwp", size: 10 });
  assert.match(wrong.warnings.join(" "), /\.pdf/);
  assert.equal(CORE.validatePdfFile({ name: "a.pdf", size: 0 }).ok, false);
});

// ------------------------------------------------------------------ 3. 회차 페이지 범위

test("회차 범위: 끝 페이지가 시작보다 앞이면 문제로 보고한다", () => {
  const v = CORE.validateRoundEdit({ startPage: 20, endPage: 10 }, 217);
  assert.equal(v.ok, false);
  assert.match(v.problems.join(" "), /앞/);
});

test("회차 범위: 전체 쪽수를 넘는 끝 페이지를 자동 보정하지 않고 문제로 알린다", () => {
  const v = CORE.validateRoundEdit({ startPage: 1, endPage: 300 }, 217);
  assert.equal(v.ok, false);
  assert.match(v.problems.join(" "), /217/);
});

test("회차 목록: 겹치는 회차는 남겨 두고 경고만 만든다", () => {
  const out = CORE.normalizeRoundList(
    plain([
      { roundNo: 1, startPage: 1, endPage: 21 },
      { roundNo: 2, startPage: 20, endPage: 58 },
    ]),
    217
  );
  assert.equal(out.rounds.length, 2);
  assert.ok(out.warnings.some((w) => w.code === "round_overlap"));
});

test("회차 목록: 범위가 잘못된 회차는 등록 대상에서 빼고 경고로 남긴다", () => {
  const out = CORE.normalizeRoundList(
    plain([
      { roundNo: 1, startPage: 1, endPage: 21 },
      { roundNo: 2, startPage: 40, endPage: 30 },
    ]),
    217
  );
  assert.equal(out.rounds.length, 1);
  assert.ok(out.warnings.some((w) => w.code === "round_range_invalid"));
});

test("회차 페이지: 범위 안의 페이지만 뽑는다", () => {
  const pages = [1, 2, 3, 4, 5].map((p) => ({ page: p, text: String(p) }));
  assert.deepEqual(
    plain(CORE.pagesInRound(pages, { startPage: 2, endPage: 4 }).map((p) => p.page)),
    [2, 3, 4]
  );
});

// ------------------------------------------------------------------ 4. 회차 구간 → 문항 초안

function seg(type, text, start, end, questionNo = null, page = 1) {
  return { type, text, start, end, questionNo, page, anchorsVerified: true };
}

const SEGMENTS = [
  seg("score_table", "제1문(1) 7점\n제1문(2) 18점\n제2문(1) 3점\n제2문(2) 12점", 0, 40, null, 1),
  seg("question", "제1문. 자원기반관점의 의의를 설명하라. (총 25점)", 100, 140, 1, 2),
  seg("model_answer", "I. 자원기반관점의 의의 …", 140, 400, 1, 2),
  seg("question", "제2문. 직무평가 기법을 비교하라. (총 25점)", 400, 440, 2, 5),
  seg("model_answer", "I. 직무평가의 개념 …", 440, 700, 2, 5),
  seg("instructor_feedback", "GS 2기 제1회 채점평 · 배점표에 없는 답안은 감점", 700, 900, null, 8),
  seg("student_answer", "수험생 최고답안 스캔", 900, 1000, null, 10),
];

test("문항 초안: 문제·모범답안은 문항별로, 채점평·배점표는 회차 공통으로 1번만 둔다", () => {
  const d = CORE.buildQuestionDrafts(plain(SEGMENTS));
  assert.equal(d.questions.length, 2);
  assert.equal(d.questions[0].questionNo, 1);
  assert.match(d.questions[0].question, /자원기반관점/);
  assert.equal(d.questions[0].originalMaxScore, 25);
  assert.match(d.shared.instructorFeedback, /채점평/);
  assert.match(d.shared.gradingRubric, /18점/);
  // 문항 레코드에 공통 채점평·배점표를 복사하지 않는다
  assert.equal(d.questions[0].instructorFeedback, "");
  assert.equal(d.questions[0].gradingRubric, "");
});

test("문항 초안: 수험생 답안은 등록 대상에서 제외하고 이유를 알린다", () => {
  const d = CORE.buildQuestionDrafts(plain(SEGMENTS));
  assert.equal(d.studentAnswer.length, 1);
  assert.ok(d.warnings.some((w) => w.code === "student_answer_excluded"));
});

test("문항 초안: 문항 번호가 붙은 채점평은 그 문항 자료로만 둔다", () => {
  const segs = plain(SEGMENTS).concat([seg("instructor_feedback", "제2문만 해당 감점", 1000, 1100, 2, 9)]);
  const d = CORE.buildQuestionDrafts(segs);
  assert.match(d.questions[1].instructorFeedback, /제2문만/);
  assert.equal(d.shared.instructorFeedback.includes("제2문만"), false);
});

test("문항 번호: 번호가 비어 있으면 등장 순서로 부여하고 모범답안은 앞 문제 번호를 따른다", () => {
  const segs = [
    seg("question", "첫 문제", 0, 10),
    seg("model_answer", "첫 답", 10, 20),
    seg("question", "둘째 문제", 20, 30),
    seg("model_answer", "둘째 답", 30, 40),
  ];
  const out = CORE.assignQuestionNumbers(segs);
  assert.equal(out[0].questionNo, 1);
  assert.equal(out[1].questionNo, 1);
  assert.equal(out[2].questionNo, 2);
  assert.equal(out[3].questionNo, 2);
});

test("문항 초안: 모범답안이 없는 문항은 경고를 남기고 등록은 막지 않는다", () => {
  const d = CORE.buildQuestionDrafts([
    seg("question", "문제만 있음 (총 25점)", 0, 20, 1),
    seg("score_table", "배점표", 20, 40, null),
  ]);
  assert.equal(d.questions.length, 1);
  assert.ok(d.questions[0].warnings.some((w) => w.code === "model_answer_missing"));
});

test("문항 초안: 배점표·채점평이 없어도 등록 가능한 형태로 돌려준다", () => {
  const d = CORE.buildQuestionDrafts([
    seg("question", "문제 (총 25점)", 0, 20, 1),
    seg("model_answer", "답안", 20, 60, 1),
  ]);
  assert.equal(d.questions.length, 1);
  assert.equal(d.shared.instructorFeedback, "");
  assert.equal(d.shared.gradingRubric, "");
  assert.ok(d.warnings.some((w) => w.code === "feedback_absent"));
});

test("배점 파싱: 문제 원문의 (총 25점)·(25점) 표기를 읽는다", () => {
  assert.equal(CORE.parseStatedScore("… (총 25점) [2024년 5급공채 변형]"), 25);
  assert.equal(CORE.parseStatedScore("제1문 (25점)"), 25);
  assert.equal(CORE.parseStatedScore("배점 없음"), null);
});

test("문항 초안: 회차에 배점표·채점평이 하나뿐이면 AI가 문항 번호를 붙여도 회차 공통으로 둔다", () => {
  const segs = plain(SEGMENTS).map((s) =>
    s.type === "score_table"
      ? Object.assign({}, s, { questionNo: 1 })
      : s.type === "instructor_feedback"
        ? Object.assign({}, s, { questionNo: 1 })
        : s
  );
  const d = CORE.buildQuestionDrafts(segs);
  assert.equal(d.questions[0].gradingRubric, "");
  assert.equal(d.questions[0].instructorFeedback, "");
  assert.match(d.shared.gradingRubric, /18점/);
  assert.match(d.shared.instructorFeedback, /채점평/);
});

test("문항 초안: 문항별 배점표가 따로 있으면 그 문항에만 붙인다", () => {
  const segs = [
    seg("score_table", "제1문 배점표", 0, 10, 1, 1),
    seg("score_table", "제2문 배점표", 10, 20, 2, 2),
    seg("question", "제1문 문제 (총 25점)", 20, 30, 1),
    seg("question", "제2문 문제 (총 25점)", 30, 40, 2),
  ];
  const d = CORE.buildQuestionDrafts(segs);
  assert.equal(d.questions[0].gradingRubric, "제1문 배점표");
  assert.equal(d.questions[1].gradingRubric, "제2문 배점표");
  assert.equal(d.shared.gradingRubric, "");
});

// ------------------------------------------------------------------ 5. 선택 회차만 지연 분석

test("지연 분석: 무거운 getOperatorList 대상은 선택한 회차 페이지만 고른다", () => {
  const pages = Array.from({ length: 30 }, (_, i) => ({ page: i + 1, chars: 100, visualStatus: "unchecked" }));
  const plan = CORE.planLazyAnalysis(pages, { startPage: 5, endPage: 9 });
  assert.deepEqual(plan.pages, [5, 6, 7, 8, 9]);
  assert.equal(plan.count, 5);
});

test("지연 분석: 이미 검사한 페이지는 다시 대상으로 잡지 않는다", () => {
  const pages = [
    { page: 1, chars: 100, visualStatus: "checked" },
    { page: 2, chars: 100, visualStatus: "unchecked" },
  ];
  assert.deepEqual(CORE.planLazyAnalysis(pages, { startPage: 1, endPage: 2 }).pages, [2]);
});

test("도식 후보: 회차당 자동 해석 상한(4장)을 넘지 않는다", () => {
  const analyzed = Array.from({ length: 7 }, (_, i) => ({ page: i + 1, kind: "text+image", flags: { hasImage: true } }));
  assert.equal(CORE.pickVisualCandidates(analyzed, 4).length, 4);
  assert.equal(CORE.pickVisualCandidates(analyzed).length, CORE.LIMITS.maxVisualPagesPerRound);
});

// ------------------------------------------------------------------ 6. 채점 요청 어댑터

function libraryQuestion(extra = {}) {
  return Object.assign(
    {
      id: "q1",
      subject: "인사노무관리",
      question: "제1문. 자원기반관점",
      rubric: "I. 자원기반관점의 의의 …",
      sourceMaterialId: "m1",
      sourceRoundId: "r1",
      materialLink: { modelAnswer: true, instructorFeedback: true, gradingRubric: true },
    },
    extra
  );
}

function roundRecord(extra = {}) {
  return Object.assign(
    {
      roundId: "r1",
      instructorFeedback: { text: "채점평 본문", approved: true },
      gradingRubric: { text: "배점표 본문 16/14", approved: true },
    },
    extra
  );
}

test("어댑터: 학습자료실 연결이 없는 기존 문제는 rubric을 그대로 쓴다", () => {
  const q = { id: "old", rubric: "기존 채점 기준" };
  const out = ADP.composeForQuestion(q, null, null);
  assert.equal(out.legacy, true);
  assert.equal(out.text, "기존 채점 기준");
  assert.equal(out.exceeded, false);
});

test("어댑터: 모범답안 → 강사 채점평 → 강사 배점표 순서로 제목과 함께 조합한다", () => {
  const out = ADP.composeForQuestion(libraryQuestion(), roundRecord(), null);
  assert.ok(out.text.startsWith("[기본 모범답안]\n"));
  assert.match(out.text, /\[강사 채점평 및 주의사항\]\n채점평 본문/);
  assert.match(out.text, /\[강사 배점표\]\n배점표 본문/);
  assert.ok(out.text.indexOf("[기본 모범답안]") < out.text.indexOf("[강사 채점평 및 주의사항]"));
  assert.ok(out.text.indexOf("[강사 채점평 및 주의사항]") < out.text.indexOf("[강사 배점표]"));
});

test("어댑터: 사용자가 끈 자료는 조합에서 빠진다", () => {
  const out = ADP.composeForQuestion(libraryQuestion(), roundRecord(), {
    modelAnswer: true,
    instructorFeedback: false,
    gradingRubric: false,
  });
  assert.match(out.text, /자원기반관점/);
  assert.equal(out.text.includes("채점평 본문"), false);
  assert.equal(out.text.includes("배점표 본문"), false);
  assert.deepEqual(plain(out.applied), ["modelAnswer"]);
});

test("어댑터: 28,000자를 넘으면 자르지 않고 초과 상태·조정 안내를 돌려준다", () => {
  const long = "가".repeat(20000);
  const out = ADP.composeForQuestion(libraryQuestion({ rubric: long }), roundRecord({ instructorFeedback: { text: long, approved: true } }), null);
  assert.equal(out.exceeded, true);
  assert.ok(out.length > 28000);
  assert.ok(out.text.length > 28000, "원문 길이 그대로 — 절단 금지");
  assert.match(out.message, /자동으로 자르지 않았습니다/);
  assert.match(out.message, /축약본/);
});

test("어댑터: 공백 포함 원문 길이를 기준으로 한도를 센다", () => {
  const spaced = "가 나 다 ".repeat(3500); // 21,000자(공백 제외 10,500자)
  const out = ADP.composeForQuestion(libraryQuestion({ rubric: spaced }), null, null);
  assert.equal(out.length, out.text.length);
  assert.ok(out.length > spaced.replace(/\s/g, "").length);
});

test("어댑터: 문항 전용 채점평이 있으면 회차 공통보다 우선한다", () => {
  const out = ADP.composeForQuestion(libraryQuestion({ instructorFeedback: "이 문항만의 채점평" }), roundRecord(), null);
  assert.match(out.text, /이 문항만의 채점평/);
  assert.equal(out.text.includes("채점평 본문"), false);
});

test("어댑터: 문항 전용 배점표가 있으면 회차 공통 배점표 대신 쓴다", () => {
  const out = ADP.composeForQuestion(libraryQuestion({ gradingRubric: "제2문 전용 배점표" }), roundRecord(), null);
  assert.match(out.text, /제2문 전용 배점표/);
  assert.equal(out.text.includes("배점표 본문 16/14"), false);
});

test("어댑터: 자료가 전부 꺼지면 시작하지 않고 안내를 돌려준다", () => {
  const out = ADP.composeForQuestion(libraryQuestion(), roundRecord(), {
    modelAnswer: false,
    instructorFeedback: false,
    gradingRubric: false,
  });
  assert.equal(out.empty, true);
  assert.match(out.message, /최소 한 가지/);
});

test("어댑터: 없는 자료는 '미등록'으로 표시하고 적용 대상에서 뺀다", () => {
  const atts = plain(ADP.describeAttachments(libraryQuestion(), { roundId: "r1" }));
  const map = Object.fromEntries(atts.map((a) => [a.key, a]));
  assert.equal(map.modelAnswer.available, true);
  assert.equal(map.instructorFeedback.available, false);
  assert.equal(map.instructorFeedback.label2, "미등록");
  assert.equal(map.gradingRubric.applied, false);
});

test("어댑터: 배점표 참고 안내문을 함께 돌려준다", () => {
  const out = ADP.composeForQuestion(libraryQuestion(), roundRecord(), null);
  assert.match(out.notice, /강사 배점표는 AI 채점의 참고 기준/);
  assert.match(ADP.noticeText(), /100점 만점 평가 체계/);
});

test("어댑터: 승인되지 않은 회차 자료는 조합하지 않는다", () => {
  const out = ADP.composeForQuestion(libraryQuestion(), roundRecord({ gradingRubric: { text: "배점표", approved: false } }), null);
  assert.equal(out.text.includes("[강사 배점표]"), false);
});

test("어댑터: 회차 레코드가 없어도 모범답안만으로 채점 요청을 만들 수 있다", () => {
  const out = ADP.composeForQuestion(libraryQuestion(), null, null);
  assert.match(out.text, /^\[기본 모범답안\]/);
  assert.equal(out.exceeded, false);
});

test("어댑터: 기존 rubric 조합 함수와 같은 형식을 쓴다", () => {
  const out = ADP.composeForQuestion(libraryQuestion(), roundRecord(), null);
  const ref = RV.buildGradingRubric({ modelAnswer: "I. 자원기반관점의 의의 …", feedback: "채점평 본문", scoreTable: "배점표 본문 16/14" }, 28000);
  assert.equal(out.text, ref.text);
});

// ------------------------------------------------------------------ 7. IndexedDB 키 규칙

test("IndexedDB: 계정(uid)마다 데이터베이스 이름이 다르고, 로그인 전에는 local로 떨어진다", () => {
  assert.equal(STORE.dbNameFor("uidA"), "cpla-study-v1-uidA");
  assert.notEqual(STORE.dbNameFor("uidA"), STORE.dbNameFor("uidB"));
  assert.equal(STORE.dbNameFor(""), "cpla-study-v1-local");
  assert.equal(STORE.dbNameFor(undefined), "cpla-study-v1-local");
  assert.equal(STORE.dbNameFor("../../etc/passwd"), "cpla-study-v1-etcpasswd");
});

test("IndexedDB: 자료 ID는 접두사와 고유성을 갖는다", () => {
  const a = STORE.makeMaterialId("ab12cd34ef");
  const b = STORE.makeMaterialId("ab12cd34ef");
  assert.match(a, /^mat_/);
  assert.notEqual(a, b);
});

test("IndexedDB: 저장된 페이지의 글자·바이트 합계를 센다", () => {
  const out = STORE.sumPages([
    { text: "가나다", byteSize: 9 },
    { text: "라", byteSize: 3 },
  ]);
  assert.deepEqual(plain(out), { pages: 2, chars: 4, bytes: 12 });
});

test("IndexedDB: 해시 16진수 변환", () => {
  const buf = new Uint8Array([0, 15, 16, 255]).buffer;
  assert.equal(STORE.toHex(buf), "000f10ff");
});

// ------------------------------------------------------------------ 8. 목록 뷰 모델

const MATERIAL = {
  materialId: "m1",
  fileName: "인_26-2.pdf",
  title: "2026 GS2기 인사노무관리론",
  subject: "인사노무관리",
  course: "GS 2기 (주말반)",
  instructor: "최중락",
  pageCount: 217,
  fileSize: 72279580,
  fileHash: "abcdef0123456789",
  extractionStatus: "registered",
  rounds: [
    { roundId: "r1", roundNo: 1, title: "인사관리의 의의", startPage: 1, endPage: 21, status: "approved" },
    { roundId: "r2", roundNo: 2, title: "직무설계", startPage: 22, endPage: 58, status: "pending" },
  ],
};

test("목록: 회차 수·등록 문항 수·상태·원본 보관 상태를 한 카드로 만든다", () => {
  const views = plain(
    CORE.describeMaterial(MATERIAL, {
      questions: [{ sourceMaterialId: "m1", sourceRoundId: "r1" }, { sourceMaterialId: "m1", sourceRoundId: "r1" }],
      originalInDevice: true,
      cloud: { state: "synced" },
    })
  );
  assert.equal(views.roundCount, 2);
  assert.equal(views.questionCount, 2);
  assert.equal(views.rounds[0].questionCount, 2);
  assert.equal(views.rounds[1].questionCount, 0);
  assert.equal(views.status.label, "모의고사 등록됨");
  assert.equal(views.storage.original, "원본 이 기기 보관");
  assert.equal(views.storage.sync, "클라우드 동기화 완료");
});

test("목록: 원본이 없고 동기화가 실패하면 그대로 표시한다(등록 자료가 다른 기기에서 된다고 표시하지 않음)", () => {
  const v = plain(CORE.describeMaterial(MATERIAL, { questions: [], originalInDevice: false, cloud: { state: "failed" } }));
  assert.equal(v.storage.originalInDevice, false);
  assert.match(v.storage.sync, /동기화 실패/);
});

test("목록: 검색어·과목·GS 기수로 거른다", () => {
  const views = plain(
    CORE.describeMaterial(MATERIAL, { questions: [], originalInDevice: true, cloud: { state: "local_only" } })
  );
  assert.equal(CORE.filterMaterials([views], { query: "최중락" }).length, 1);
  assert.equal(CORE.filterMaterials([views], { query: "노동법" }).length, 0);
  assert.equal(CORE.filterMaterials([views], { subject: "노동법" }).length, 0);
  assert.equal(CORE.filterMaterials([views], { course: "GS 2기 (주말반)" }).length, 1);
  assert.deepEqual(plain(CORE.collectCourses([views])), ["GS 2기 (주말반)"]);
});

test("목록: 추출 상태별 표기", () => {
  assert.equal(CORE.materialStatus({ extractionStatus: "paused" }).label, "추출 중단 · 재개 가능");
  assert.equal(CORE.materialStatus({ extractionStatus: "text_ready", rounds: [] }).label, "텍스트 추출 완료");
  assert.equal(
    CORE.materialStatus({ extractionStatus: "text_ready", rounds: [{ status: "extracted" }] }).label,
    "회차 검토 중"
  );
});

test("추출 통계: 페이지 수·글자 수·평균 처리시간을 함께 돌려준다", () => {
  const s = plain(
    CORE.summarizeExtraction(
      [
        { chars: 1000, tableLikely: false },
        { chars: 0 },
        { chars: 500, tableLikely: true },
      ],
      { textMs: 3000 }
    )
  );
  assert.equal(s.pages, 3);
  assert.equal(s.chars, 1500);
  assert.equal(s.emptyPages, 1);
  assert.equal(s.avgMsPerPage, 1000);
  assert.equal(s.visualStatus, "unchecked");
});
