/**
 * 속성 기반 테스트 보조 도구 (Phase 2.1 작업 1.4) — 의존성 없음.
 *
 * - rng(seed): 시드 고정 난수(mulberry32). 같은 시드면 같은 입력이 나온다.
 * - forAll(name, gen, prop): 반복마다 시드를 바꿔 실행하고, 실패하면 메시지에 시드를 붙인다.
 *   재현: PROP_SEED=<시드> PROP_RUNS=1 npm test
 * - text / jsonValue: 한글·영문·이모지·짝이 맞지 않는 서로게이트·제어 문자를 섞은 생성기.
 */

export function rng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function int(r, min, max) {
  return min + Math.floor(r() * (max - min + 1));
}

export function pick(r, list) {
  return list[int(r, 0, list.length - 1)];
}

const KOREAN = [..."가나다라마바사아자차카타파하근로자사용자임금해고징계정당성판례甲乙丙"];
const ASCII = [..."abcXYZ0129 .,:;!?-_/()"];
const SPACE = [" ", "\n", "\t", "\r"];
const CONTROL = ["\u0000", "\u0001", "\u001f", "\u007f", "\u2028", "\u2029"];
const EMOJI = ["😀", "📝", "⚖️", "👍🏽"];
const QUOTE = ['"', "\\", "'", "<", ">", "&"];
const LONE_HIGH = "\ud83d";
const LONE_LOW = "\ude00";

/** 섞인 문자열. wellFormed=true 이면 짝이 맞지 않는 서로게이트를 넣지 않는다. */
export function text(r, opts) {
  const o = opts || {};
  const min = o.min == null ? 0 : o.min;
  const max = o.max == null ? 200 : o.max;
  const n = int(r, min, max);
  let s = "";
  for (let i = 0; i < n; i++) {
    const k = r();
    if (k < 0.4) s += pick(r, KOREAN);
    else if (k < 0.62) s += pick(r, ASCII);
    else if (k < 0.72) s += pick(r, SPACE);
    else if (k < 0.8) s += pick(r, EMOJI);
    else if (k < 0.86) s += pick(r, QUOTE);
    else if (k < 0.91) s += pick(r, CONTROL);
    else if (!o.wellFormed && k < 0.95) s += LONE_HIGH;
    else if (!o.wellFormed && k < 0.98) s += LONE_LOW;
    else s += pick(r, KOREAN);
  }
  return s;
}

/** JSON으로 직렬화할 수 있는 임의 값(문자열·정수·실수·불리언·null·배열·객체) */
export function jsonValue(r, depth) {
  const d = depth || 0;
  const k = r();
  if (d >= 3 || k < 0.45) {
    const t = r();
    if (t < 0.55) return text(r, { max: 60 });
    if (t < 0.75) return int(r, -1000000, 1000000);
    if (t < 0.82) return Math.round(r() * 1e6) / 1e3;
    if (t < 0.92) return r() < 0.5;
    return null;
  }
  if (k < 0.7) return Array.from({ length: int(r, 0, 5) }, () => jsonValue(r, d + 1));
  const out = {};
  const n = int(r, 0, 5);
  for (let i = 0; i < n; i++) out[text(r, { min: 1, max: 8 })] = jsonValue(r, d + 1);
  return out;
}

export function forAll(name, gen, prop, opts) {
  const o = opts || {};
  const runs = o.runs || Number(process.env.PROP_RUNS) || 200;
  const seed = o.seed != null ? o.seed : Number(process.env.PROP_SEED) || 0x5eed;
  for (let i = 0; i < runs; i++) {
    const s = (seed + i) >>> 0;
    const input = gen(rng(s));
    try {
      if (prop(input) === false) throw new Error("속성이 false를 반환했습니다");
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      err.message = "[" + name + "] 실패 seed=" + s + " (재현: PROP_SEED=" + s + " PROP_RUNS=1): " + err.message;
      err.input = input;
      throw err;
    }
  }
  return runs;
}
