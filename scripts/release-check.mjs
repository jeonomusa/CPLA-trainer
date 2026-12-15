/**
 * 릴리스 점검 (Phase 2.1 작업 1.1) — 읽기 전용. 파일을 바꾸지 않고 git 과 파일 목록만 확인한다.
 * 실행: npm run check:release  (하나라도 실패하면 종료 코드 1)
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BASE = "7dd4c9a";

const PROTECTED = [
  "api/grade-answer.js",
  "api/precheck.js",
  "api/_law_mcp.js",
  "api/_subject.js",
  "api/annotate-answer.js",
  "api/_annotate.js",
  "js/redpen.js",
  "js/redpen-matcher.js",
  "js/sheet-layout.js",
  // Steering 보호 엔진
  "api/_gemini.js",
  "api/_grounding.js",
  "api/_grounding_log.js",
  "api/exam-grounded-explain.js",
  "js/grading-pipeline.js",
];

// 작업 2.32: js/redpen.js 한 파일만 승인된 diff와 정확히 같을 때 통과한다. sha256은 `git diff -U0 7dd4c9a -- js/redpen.js`의 첫 @@ 이후 본문(\r 제거)이다.
const REDPEN_EXCEPTION = { file: "js/redpen.js", sha256: "a1789f354265d97c3e3319feecd5a5d4a18da0017126ff4d56856d998bd9ed3b" };

const FUNCTIONS = [
  "ai-tutor", "analyze-study-history", "annotate-answer", "compare-concepts",
  "exam-grounded-explain", "fc-assist", "generate-outline", "generate-paragraph",
  "grade-answer", "precheck", "process-ai-convert", "search-law",
];

const SECRET_PATTERNS = [
  "AIza[0-9A-Za-z_-]{35}",
  "sk-[A-Za-z0-9_-]{20,}",
  "BEGIN [A-Z ]*PRIVATE KEY",
  "private_key\"[[:space:]]*:",
  "gh[pousr]_[A-Za-z0-9]{20,}",
  "github_pat_[A-Za-z0-9_]{20,}",
  "xox[abprs]-[A-Za-z0-9-]{10,}",
  "AKIA[0-9A-Z]{16}",
];
// Firebase 웹 설정의 apiKey 는 공개 값이다. 이 파일에서 정확히 1건만 허용한다.
const SECRET_ALLOW = { "js/firebase.js": 1 };

function git(args, okCodes = [0]) {
  try {
    return { code: 0, out: execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e) {
    if (okCodes.includes(e.status)) return { code: e.status, out: String(e.stdout || "") };
    throw new Error("git " + args.join(" ") + " 실패: " + String(e.stderr || e.message).trim());
  }
}
const lines = (s) => s.split(/\r?\n/).filter(Boolean);

const results = [];
function check(name, fn) {
  try {
    const problems = fn() || [];
    results.push({ name, ok: problems.length === 0, problems });
  } catch (e) {
    results.push({ name, ok: false, problems: [e.message] });
  }
}

check("보호 대상 파일 " + PROTECTED.length + "개가 " + BASE + "와 같다(" + REDPEN_EXCEPTION.file + "은 승인된 변경만 허용)", () => {
  const r = git(["diff", "--name-only", BASE, "--", ...PROTECTED.filter((f) => f !== REDPEN_EXCEPTION.file)]);
  const changed = lines(r.out).map((f) => "변경됨: " + f);
  const tracked = new Set(lines(git(["ls-files", "--", ...PROTECTED]).out));
  const missing = PROTECTED.filter((f) => !tracked.has(f)).map((f) => "추적되지 않음: " + f);
  // js/redpen.js: 기준 커밋 대비 diff 본문(첫 @@ 이후)이 승인된 것과 정확히 같을 때만 통과한다. 변경이 없어도 실패한다.
  const d = git(["diff", "-U0", "--no-color", "--no-ext-diff", BASE, "--", REDPEN_EXCEPTION.file]).out.replace(/\r/g, "");
  const body = d.slice(Math.max(0, d.indexOf("\n@@") + 1));
  const got = createHash("sha256").update(body, "utf8").digest("hex");
  const redpen = got === REDPEN_EXCEPTION.sha256 ? [] : ["승인되지 않은 " + REDPEN_EXCEPTION.file + " 변경(해시 " + got.slice(0, 12) + ")"];
  return [...changed, ...missing, ...redpen];
});

check("서버리스 함수가 " + FUNCTIONS.length + "개이고 이름이 같다", () => {
  // Vercel 규칙: api/ 아래에서 '_'로 시작하지 않는 파일과 폴더가 함수가 된다.
  const found = [];
  const walk = (dir) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.name.startsWith("_") || d.name.startsWith(".")) continue;
      const p = join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else if (/\.(c|m)?(j|t)s$/.test(d.name)) found.push(relative(join(ROOT, "api"), p).split(sep).join("/").replace(/\.(c|m)?(j|t)s$/, ""));
    }
  };
  walk(join(ROOT, "api"));
  const extra = found.filter((f) => !FUNCTIONS.includes(f)).map((f) => "추가됨: api/" + f);
  const missing = FUNCTIONS.filter((f) => !found.includes(f)).map((f) => "없음: api/" + f);
  return [...extra, ...missing, ...(found.length !== FUNCTIONS.length ? ["개수: " + found.length] : [])];
});

check("추적 파일에 로컬 전용 문서·PDF·.env 가 없다", () => {
  return lines(git(["ls-files"]).out)
    .filter((f) => f.startsWith(".kiro/local/") || /\.pdf$/i.test(f) || /(^|\/)\.env(\.|$)/.test(f))
    .map((f) => "추적됨: " + f);
});

check("추적·추적 대기 파일에 키 패턴이 없다(Firebase 웹 설정 1건 허용)", () => {
  // --untracked: 아직 추가하지 않았지만 무시되지 않은 파일도 커밋 후보이므로 함께 본다.
  const args = ["grep", "--untracked", "-I", "-n", "-E"];
  for (const p of SECRET_PATTERNS) args.push("-e", p);
  const hits = lines(git(args, [1]).out);
  const perFile = {};
  for (const h of hits) {
    const f = h.slice(0, h.indexOf(":"));
    (perFile[f] = perFile[f] || []).push(h);
  }
  const problems = [];
  for (const [f, list] of Object.entries(perFile)) {
    if (SECRET_ALLOW[f] === list.length) continue;
    // 값 자체는 출력하지 않는다.
    problems.push(f + ": " + list.length + "건 (허용 " + (SECRET_ALLOW[f] || 0) + "건)");
  }
  for (const [f, n] of Object.entries(SECRET_ALLOW)) {
    if (!perFile[f]) problems.push(f + ": 허용 항목 " + n + "건을 찾지 못함(허용 목록 갱신 필요)");
  }
  return problems;
});

check(".kiro/local/ 이 Git 무시 대상이다", () => {
  const r = git(["check-ignore", "-q", ".kiro/local/"], [1]);
  return r.code === 0 ? [] : [".kiro/local/ 이 무시되지 않음"];
});

check("추적되지 않은(무시되지 않은) PDF가 없다", () => {
  return lines(git(["ls-files", "--others", "--exclude-standard"]).out)
    .filter((f) => /\.pdf$/i.test(f))
    .map((f) => "추적 대기 PDF: " + f);
});

check("package.json 에 의존성이 없다", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
    .filter((k) => pkg[k] && Object.keys(pkg[k]).length)
    .map((k) => k + ": " + Object.keys(pkg[k]).join(", "));
});

check("scripts/*.test.mjs 가 모두 test 스크립트에 등록되어 있다", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const cmd = String((pkg.scripts && pkg.scripts.test) || "");
  const listed = new Set(cmd.split(/\s+/).filter((t) => t.endsWith(".test.mjs")));
  const files = readdirSync(join(ROOT, "scripts")).filter((f) => f.endsWith(".test.mjs")).map((f) => "scripts/" + f);
  return [
    ...files.filter((f) => !listed.has(f)).map((f) => "미등록: " + f),
    ...[...listed].filter((f) => !files.includes(f)).map((f) => "파일 없음: " + f),
  ];
});

for (const r of results) {
  console.log((r.ok ? "PASS " : "FAIL ") + r.name);
  for (const p of r.problems) console.log("     - " + p);
}
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? "\n실패 " + failed + "건 / 전체 " + results.length + "건" : "\n전체 " + results.length + "건 통과");
process.exitCode = failed ? 1 : 0;
