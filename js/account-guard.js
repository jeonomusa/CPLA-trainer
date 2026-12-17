/**
 * CPLA 트레이너 — 계정 전환·동기화 판단 순수 모듈 (2C, 작업 8.1)
 *
 * DOM·Firebase·localStorage를 참조하지 않는다. 저장소 읽기·쓰기는 app.js·firebase.js가 맡고, 해시는 hashValue가 호출자가 넘긴 subtle(SHA-256)로 계산한다.
 * 이 파일은 "어느 범위의 어떤 키를 쓰는지, 지금 올려도 되는지, 받은 값을 받아들일지"만 정한다.
 * 어느 함수도 삭제·이전(migrate) 동작을 결과로 돌려주지 않는다(결과값 집합이 상수로 노출된다).
 * (브라우저에서는 window.CPLAAccountGuard, 테스트에서는 같은 파일을 vm으로 읽어 검증)
 */
(function (root) {
  "use strict";

  var AUTH_WAIT_MS = 5000;
  var DB_KEY_PREFIX = "cpla_db_v5:";
  var SYNC_KEY_PREFIX = "cpla_sync_v1:";
  // 이전 버전 공용 키. 소유자를 알 수 없으므로 이 모듈은 어떤 범위의 데이터로도 해석하지 않는다.
  var LEGACY_DB_KEY = "nomusa_db_v4";

  var FIRST_SYNC_DECISIONS = Object.freeze(["idle", "adopt_cloud", "upload_local", "in_sync", "conflict", "wait_server"]);
  var REMOTE_DECISIONS = Object.freeze(["ignore", "adopt_cloud", "conflict"]);
  var AUTH_WAIT_DECISIONS = Object.freeze(["wait", "use_user", "use_local_timeout"]);
  var LATE_AUTH_DECISIONS = Object.freeze(["none", "switch_scope"]);

  /** 값이 있고 서로 같을 때만 참. 해시를 모르는 상태(null)끼리는 같다고 보지 않는다. */
  function same(a, b) {
    return a != null && a === b;
  }

  /** study-idb.js dbNameFor 와 같은 규칙. uid 없음·정리 후 빈 값 = 'local'. */
  function scopeId(uid) {
    return String(uid || "local").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "local";
  }

  function dbKey(scope) {
    return DB_KEY_PREFIX + scopeId(scope);
  }

  function syncKey(uid) {
    return SYNC_KEY_PREFIX + scopeId(uid);
  }

  /** 객체 키를 정렬한 JSON. undefined 값은 키째 제외(removeUndefined와 같은 결과), 배열 순서는 유지. 해시 입력용이다. */
  function stableStringify(v) {
    if (v && typeof v.toJSON === "function") v = v.toJSON();
    if (v === null || v === undefined) return "null";
    if (Array.isArray(v)) {
      return "[" + v.map(stableStringify).join(",") + "]";
    }
    if (typeof v === "object") {
      return "{" + Object.keys(v).sort().filter(function (k) {
        return v[k] !== undefined && typeof v[k] !== "function" && typeof v[k] !== "symbol";
      }).map(function (k) {
        return JSON.stringify(k) + ":" + stableStringify(v[k]);
      }).join(",") + "}";
    }
    var s = JSON.stringify(v);
    return s === undefined ? "null" : s;
  }

  /**
   * 첫 수신 판단. 입력: { localExists, localHash, baseHash, cloudExists, cloudHash, fromServer }
   * fromServer(= metadata.fromCache === false)가 거짓이면 캐시 응답이라 클라우드 값을 최신으로 보지 않는다 → 'wait_server'.
   */
  function decideFirstSync(i) {
    var o = i || {};
    if (o.fromServer !== true) return "wait_server";
    if (!o.localExists) return o.cloudExists ? "adopt_cloud" : "idle";
    if (!o.cloudExists) return "upload_local";
    if (same(o.localHash, o.cloudHash)) return "in_sync";
    if (same(o.localHash, o.baseHash)) return "adopt_cloud";
    if (same(o.cloudHash, o.baseHash)) return "upload_local";
    return "conflict";
  }

  /** 이후 수신 판단. 입력: { hasPendingWrites, fromServer, localHash, baseHash, cloudHash } */
  function decideRemoteChange(i) {
    var o = i || {};
    if (o.hasPendingWrites) return "ignore";
    if (o.fromServer !== true) return "ignore";
    if (o.cloudHash == null || same(o.cloudHash, o.localHash)) return "ignore";
    // 로컬 데이터가 없으면(hasUnsynced와 같은 뜻) 잃을 변경이 없으므로 충돌이 아니다.
    if (o.localHash == null) return "adopt_cloud";
    // 8.3에서 발견·수정: 클라우드가 마지막으로 확인한 값(baseHash) 그대로면 다른 기기의 변경이 아니다.
    // 이 탭이 방금 올린 값이 되돌아온 경우가 여기에 해당한다. 이 기기의 미동기화 변경은 업로드 대상으로 남는다.
    if (same(o.cloudHash, o.baseHash)) return "ignore";
    return same(o.localHash, o.baseHash) ? "adopt_cloud" : "conflict";
  }

  var UPLOAD_DECISIONS = Object.freeze(["write", "already_synced", "conflict"]);

  /**
   * 업로드 직전, 서버 문서를 읽은 같은 트랜잭션 안에서 부르는 판단(계약 C1).
   * 입력: { serverHash(문서·db가 없으면 null), baseHash, localHash }
   *  - 서버 값이 이미 이 기기 값이면 쓰지 않고 성공으로 본다('already_synced').
   *  - 서버에 문서가 없으면 baseHash가 null일 때만 쓴다. 서버 값이 baseHash와 같을 때만 쓴다. 그 밖에는 'conflict'(쓰지 않는다).
   */
  function decideUploadWrite(i) {
    var o = i || {};
    if (o.serverHash != null && o.serverHash === o.localHash) return "already_synced";
    if (o.serverHash == null) return o.baseHash == null ? "write" : "conflict";
    return o.serverHash === o.baseHash ? "write" : "conflict";
  }

  /**
   * 범위 데이터로 메모리 앱 DB를 만든다: 기본값 + 저장된 값(최상위 키 단위). 이전 범위와는 병합하지 않는다.
   * 구버전 형식(studyLog 숫자, maxStreak 없음)을 정규화한다. 결과는 해시 입력으로도 쓰이므로 같은 입력에 같은 결과여야 한다(멱등).
   */
  function buildScopeDb(defaults, stored) {
    var out = {};
    var base = defaults && typeof defaults === "object" ? JSON.parse(JSON.stringify(defaults)) : {};
    Object.keys(base).forEach(function (k) { out[k] = base[k]; });
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      var copy = JSON.parse(JSON.stringify(stored));
      Object.keys(copy).forEach(function (k) { out[k] = copy[k]; });
    }
    if (!out.maxStreak) out.maxStreak = out.streak || 0;
    var log = out.studyLog;
    if (log && typeof log === "object") {
      Object.keys(log).forEach(function (d) {
        if (typeof log[d] === "number") log[d] = { fc: log[d], outline: 0, exam: 0 };
      });
    }
    return out;
  }

  /** 암호학적이지 않은 대체 해시(cyrb53 + 길이). crypto.subtle이 없는 환경용이며, 접두어로 SHA-256 값과 구분한다. */
  function fallbackHash(text) {
    var s = String(text);
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (var n = 0; n < s.length; n++) {
      var ch = s.charCodeAt(n);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    var v = 4294967296 * (2097151 & h2) + (h1 >>> 0);
    return "fb53:" + v.toString(16) + ":" + s.length.toString(16);
  }

  /**
   * 값의 해시. JSON 왕복으로 정규화한 뒤 stableStringify 위에서 계산한다. subtle: crypto.subtle 또는 없음(대체 해시).
   * 결과는 "sha256:..." 또는 "fb53:..." 이며 접두어가 달라 서로 다른 알고리즘의 값이 같다고 비교되지 않는다.
   */
  function hashValue(value, subtle) {
    var text;
    try {
      text = stableStringify(JSON.parse(JSON.stringify(value === undefined ? null : value)));
    } catch (e) {
      return Promise.reject(e);
    }
    if (subtle && typeof subtle.digest === "function" && typeof TextEncoder !== "undefined") {
      return Promise.resolve()
        .then(function () { return subtle.digest("SHA-256", new TextEncoder().encode(text)); })
        .then(function (buf) {
          var bytes = new Uint8Array(buf);
          var hex = "";
          for (var k = 0; k < bytes.length; k++) hex += (bytes[k] < 16 ? "0" : "") + bytes[k].toString(16);
          return "sha256:" + hex;
        })
        .catch(function () { return fallbackHash(text); });
    }
    return Promise.resolve(fallbackHash(text));
  }

  var CONFLICT_CHOICES = Object.freeze(["keep_local", "use_cloud", "later"]);
  var CONFLICT_RESOLVE_DECISIONS = Object.freeze(["proceed", "none", "backup_not_confirmed", "stale", "no_conflict", "cloud_changed", "no_cloud_data", "busy", "local_changed"]);

  /**
   * 충돌 해결(8.4)을 지금 실행해도 되는지. 어느 하나라도 어긋나면 'proceed'가 아니고, 이때 호출자는 로컬·클라우드 어느 쪽도 바꾸지 않는다.
   * 입력: { choice, backupConfirmed, token, guardState, conflictActive, ticketCloudHash, currentCloudHash, busy, localRev, expectedRev }
   *  - 'later' 또는 모르는 선택 → 'none'(아무것도 바꾸지 않는다)
   *  - 버리는 쪽 백업을 사용자가 확인하지 않았으면 'backup_not_confirmed'. 클라우드 문서가 없는 keep_local은 버릴 클라우드 데이터가 없어 백업이 필요 없다.
   *  - ticketCloudHash: 사용자가 보고 백업한 클라우드 값의 해시. 지금의 충돌 클라우드 값(currentCloudHash)과 다르면 'cloud_changed'.
   *  - use_cloud는 백업한 이 기기 데이터가 그대로일 때만(localRev === expectedRev) 교체한다.
   */
  function decideConflictResolution(i) {
    var o = i || {};
    if (o.choice !== "keep_local" && o.choice !== "use_cloud") return "none";
    var ticketHash = o.ticketCloudHash == null ? null : o.ticketCloudHash;
    if (o.choice === "use_cloud" && ticketHash == null) return "no_cloud_data";
    if ((o.choice === "use_cloud" || ticketHash != null) && o.backupConfirmed !== true) return "backup_not_confirmed";
    if (!isCurrent(o.token, o.guardState)) return "stale";
    if (!o.conflictActive) return "no_conflict";
    if (ticketHash !== (o.currentCloudHash == null ? null : o.currentCloudHash)) return "cloud_changed";
    if (o.busy) return "busy";
    if (o.choice === "use_cloud" && (o.localRev == null || o.localRev !== o.expectedRev)) return "local_changed";
    return "proceed";
  }

  /**
   * 충돌 해결 시도 뒤의 상태. result: 'applied'(서버·로컬 반영 확인) 외에는 모두 충돌 유지.
   * 입력: { choice, result, localHash, cloudHash, baseHash } → { conflict, firstSyncDone, baseHash, cloudState }
   */
  function conflictOutcome(i) {
    var o = i || {};
    var applied = o.result === "applied" && (o.choice === "keep_local" || o.choice === "use_cloud");
    if (!applied) return { conflict: true, firstSyncDone: false, baseHash: o.baseHash == null ? null : o.baseHash, cloudState: "conflict" };
    return { conflict: false, firstSyncDone: true, baseHash: o.choice === "keep_local" ? o.localHash : o.cloudHash, cloudState: "synced" };
  }

  /**
   * 이전 버전 공용 데이터(LEGACY_DB_KEY)의 저장값 해석(8.5). 가져오기 원본이 되는 경우에만 쓴다.
   * 기존 백업 복구(doImportDB)와 같은 기준: 객체이고 history와 flashcards가 있어야 한다. 저장값은 바꾸지 않는다.
   * 반환: { ok:true, data } | { ok:false, reason: 'empty' | 'unparsable' | 'not_backup' }
   */
  function parseLegacyDb(raw) {
    if (raw == null || raw === "") return { ok: false, reason: "empty" };
    var data;
    try { data = JSON.parse(raw); } catch (e) { return { ok: false, reason: "unparsable" }; }
    if (!data || typeof data !== "object" || Array.isArray(data) || !data.history || !data.flashcards) return { ok: false, reason: "not_backup" };
    return { ok: true, data: data };
  }

  var LEGACY_IMPORT_DECISIONS = Object.freeze(["proceed", "stale", "not_ready", "no_legacy_data", "backup_not_confirmed", "local_changed", "empty", "unparsable", "not_backup"]);

  /**
   * 이전 데이터를 지금 범위로 가져와도 되는지. 하나라도 어긋나면 'proceed'가 아니고, 이때 호출자는 아무것도 바꾸지 않는다.
   * 입력: { token, guardState, scopeReady, raw, backupRequired, backupConfirmed, localRev, expectedRev }
   *  backupRequired: 현재 범위에 데이터가 있어 덮어쓰기 전에 백업이 필요한가. 필요하면 사용자 확인(backupConfirmed)과, 백업한 뒤 데이터가 그대로일 것(localRev === expectedRev)이 모두 필요하다.
   */
  function decideLegacyImport(i) {
    var o = i || {};
    if (!isCurrent(o.token, o.guardState)) return "stale";
    if (!o.scopeReady) return "not_ready";
    if (o.raw == null) return "no_legacy_data";
    if (o.backupRequired) {
      if (o.backupConfirmed !== true) return "backup_not_confirmed";
      if (o.localRev == null || o.localRev !== o.expectedRev) return "local_changed";
    }
    var p = parseLegacyDb(o.raw);
    return p.ok ? "proceed" : p.reason;
  }

  var LEGACY_CLEANUP_DECISIONS = Object.freeze(["need_confirm", "proceed", "no_legacy_data", "export_not_confirmed", "changed_after_export"]);

  /**
   * 이전 데이터 정리 가능 여부. 입력: { exportedRaw, currentRaw, confirmCount }
   *  exportedRaw: 이번 실행에서 사용자가 저장 확인까지 마친 내보내기의 원문(없으면 null). currentRaw: 지금 저장값 원문.
   *  내보낸 원문과 지금 저장값이 같을 때만 계속하고, 확인을 두 번 받은 뒤에만 'proceed'다. 그 전에는 'need_confirm'.
   */
  function decideLegacyCleanup(i) {
    var o = i || {};
    if (o.currentRaw == null) return "no_legacy_data";
    if (o.exportedRaw == null) return "export_not_confirmed";
    if (o.exportedRaw !== o.currentRaw) return "changed_after_export";
    return o.confirmCount >= 2 ? "proceed" : "need_confirm";
  }

  /** 이 기기에 클라우드로 확인되지 않은 변경이 있는가. 로컬 데이터가 없으면(해시 없음) 거짓. */
  function hasUnsynced(i) {
    var o = i || {};
    return o.localHash != null && o.localHash !== o.baseHash;
  }

  /**
   * 인증 세대. state = { uid, generation }. 계정이 바뀔 때마다(같은 uid 재로그인 포함) nextGeneration 으로 올린다.
   * 비동기 작업은 시작 때 makeToken 으로 잡고, 저장 직전·응답 반영 직전에 isCurrent 로 확인한다. 아니면 결과를 버린다.
   */
  function makeGuard() {
    return { uid: null, generation: 0 };
  }

  function nextGeneration(state, uidOrNull) {
    var g = state && Number.isFinite(state.generation) ? state.generation : 0;
    return { uid: uidOrNull || null, generation: g + 1 };
  }

  function makeToken(state) {
    return { uid: state ? state.uid || null : null, generation: state ? state.generation : NaN };
  }

  function isCurrent(token, state) {
    return !!token && !!state && Number.isFinite(token.generation) &&
      token.generation === state.generation && (token.uid || null) === (state.uid || null);
  }

  /**
   * 업로드 가능 여부. 입력: { currentUid, syncReadyUid, dataScope, conflict, authGeneration, scopeGeneration }
   *  authGeneration: 지금의 인증 세대, scopeGeneration: 현재 메모리 데이터 범위를 불러온 때의 세대. 같아야 한다.
   * 반환: { ok:true, uid } | { ok:false, reason }. 업로드 경로는 ok일 때의 uid로만 만든다.
   */
  function canUpload(i) {
    var o = i || {};
    if (!o.currentUid) return { ok: false, reason: "signed_out" };
    var scope = scopeId(o.currentUid);
    if (scope === "local" || o.dataScope === "local") return { ok: false, reason: "local_scope" };
    if (o.dataScope !== scope) return { ok: false, reason: "scope_mismatch" };
    if (o.conflict) return { ok: false, reason: "conflict" };
    if (o.syncReadyUid !== o.currentUid) return { ok: false, reason: "sync_not_ready" };
    if (!Number.isFinite(o.authGeneration) || o.authGeneration !== o.scopeGeneration) return { ok: false, reason: "stale_generation" };
    return { ok: true, uid: o.currentUid };
  }

  /**
   * 로컬 모드로 연 뒤 인증이 늦게 끝났을 때. local 범위 데이터는 어떤 경우에도 계정으로 옮기지 않는다.
   * 가능한 결과는 일반 범위 전환('switch_scope')뿐이다. localHasData 는 결과에 영향을 주지 않는다.
   */
  function decideLateAuth(i) {
    return i && i.openedAsLocal ? "switch_scope" : "none";
  }

  /** 인증 대기. authResult: 아직 없으면 undefined, 도착했으면 uid/사용자 또는 null(로그아웃). */
  function resolveAuthWait(i) {
    var o = i || {};
    if (o.authResult !== undefined) return "use_user";
    return Number(o.elapsedMs) >= AUTH_WAIT_MS ? "use_local_timeout" : "wait";
  }

  /* ===== Firebase 연결 환경 선택(운영·QA 분리) =====
     hostname 하나만 보고 정한다. URL 파라미터·localStorage·전역 변수는 입력이 아니다. 승인 목록에 없으면 어떤 설정도 돌려주지 않는다(운영으로 대체하지 않음). */
  var FIREBASE_PROD_HOST = "cpla-trainer.vercel.app";
  var FIREBASE_LOCAL_HOSTS = Object.freeze(["localhost", "127.0.0.1"]);
  // 승인된 Vercel Preview hostname을 정확한 전체 주소로 여기에 추가한다(와일드카드·부분 일치 없음). 예: "cpla-trainer-git-xxx-team.vercel.app"
  var FIREBASE_PREVIEW_HOSTS = Object.freeze(["cpla-trainer-git-feature-study-cc51d6-jeonomusa-5245s-projects.vercel.app"]);
  var FIREBASE_ENV_PROJECTS = Object.freeze({ prod: "nomusa-trainer", qa: "cpla-trainer-qa" });
  var FIREBASE_REQUIRED_FIELDS = Object.freeze(["apiKey", "authDomain", "projectId", "appId"]);

  /** 'prod' | 'qa' | null(미승인). 정확히 일치할 때만 승인하고, 운영 hostname은 목록 순서와 무관하게 항상 prod다. */
  function firebaseEnvForHost(hostname) {
    if (typeof hostname !== "string") return null;
    if (hostname === FIREBASE_PROD_HOST) return "prod";
    if (FIREBASE_LOCAL_HOSTS.indexOf(hostname) >= 0 || FIREBASE_PREVIEW_HOSTS.indexOf(hostname) >= 0) return "qa";
    return null;
  }

  /**
   * hostname에 맞는 Firebase 설정을 고른다. configs: { prod, qa }.
   * 반환: { ok:true, env, config } | { ok:false, env, reason: 'unapproved_host' | 'missing_config' | 'invalid_config' | 'project_mismatch' }
   * 고른 환경의 설정이 없거나 형식·프로젝트가 어긋나면 다른 환경의 설정으로 대신하지 않고 거부한다.
   */
  function selectFirebaseConfig(hostname, configs) {
    var env = firebaseEnvForHost(hostname);
    if (!env) return { ok: false, env: null, reason: "unapproved_host" };
    var cfg = configs && Object.prototype.hasOwnProperty.call(configs, env) ? configs[env] : null;
    if (!cfg || typeof cfg !== "object") return { ok: false, env: env, reason: "missing_config" };
    for (var i = 0; i < FIREBASE_REQUIRED_FIELDS.length; i++) {
      var v = cfg[FIREBASE_REQUIRED_FIELDS[i]];
      if (typeof v !== "string" || v === "") return { ok: false, env: env, reason: "invalid_config" };
    }
    if (cfg.projectId !== FIREBASE_ENV_PROJECTS[env] || cfg.authDomain.indexOf(cfg.projectId + ".") !== 0) return { ok: false, env: env, reason: "project_mismatch" };
    return { ok: true, env: env, config: cfg };
  }

  var api = {
    FIREBASE_PROD_HOST: FIREBASE_PROD_HOST,
    FIREBASE_LOCAL_HOSTS: FIREBASE_LOCAL_HOSTS,
    FIREBASE_PREVIEW_HOSTS: FIREBASE_PREVIEW_HOSTS,
    FIREBASE_ENV_PROJECTS: FIREBASE_ENV_PROJECTS,
    firebaseEnvForHost: firebaseEnvForHost,
    selectFirebaseConfig: selectFirebaseConfig,
    AUTH_WAIT_MS: AUTH_WAIT_MS,
    DB_KEY_PREFIX: DB_KEY_PREFIX,
    SYNC_KEY_PREFIX: SYNC_KEY_PREFIX,
    LEGACY_DB_KEY: LEGACY_DB_KEY,
    FIRST_SYNC_DECISIONS: FIRST_SYNC_DECISIONS,
    REMOTE_DECISIONS: REMOTE_DECISIONS,
    AUTH_WAIT_DECISIONS: AUTH_WAIT_DECISIONS,
    LATE_AUTH_DECISIONS: LATE_AUTH_DECISIONS,
    UPLOAD_DECISIONS: UPLOAD_DECISIONS,
    decideUploadWrite: decideUploadWrite,
    CONFLICT_CHOICES: CONFLICT_CHOICES,
    CONFLICT_RESOLVE_DECISIONS: CONFLICT_RESOLVE_DECISIONS,
    decideConflictResolution: decideConflictResolution,
    conflictOutcome: conflictOutcome,
    parseLegacyDb: parseLegacyDb,
    LEGACY_IMPORT_DECISIONS: LEGACY_IMPORT_DECISIONS,
    decideLegacyImport: decideLegacyImport,
    LEGACY_CLEANUP_DECISIONS: LEGACY_CLEANUP_DECISIONS,
    decideLegacyCleanup: decideLegacyCleanup,
    buildScopeDb: buildScopeDb,
    fallbackHash: fallbackHash,
    hashValue: hashValue,
    scopeId: scopeId,
    dbKey: dbKey,
    syncKey: syncKey,
    stableStringify: stableStringify,
    decideFirstSync: decideFirstSync,
    decideRemoteChange: decideRemoteChange,
    hasUnsynced: hasUnsynced,
    makeGuard: makeGuard,
    nextGeneration: nextGeneration,
    makeToken: makeToken,
    isCurrent: isCurrent,
    canUpload: canUpload,
    decideLateAuth: decideLateAuth,
    resolveAuthWait: resolveAuthWait,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLAAccountGuard = api;
})(typeof window !== "undefined" ? window : globalThis);
