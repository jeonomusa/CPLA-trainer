/**
 * CPLA 트레이너 — 학습자료실 IndexedDB 저장소 (Phase 2)
 *
 * §9.2 2계층 저장 구조의 아래층.
 *  - 원본 PDF Blob, 페이지별 추출 텍스트, 페이지 이미지 캐시, 추출 임시 결과(중단·재개)
 *  - 로그인 계정(uid)별로 **데이터베이스 이름 자체를 나눈다** → 계정 전환 시 자료가 섞이지 않는다.
 *  - base64 를 앱 DB에 넣지 않는다. 여기에는 Blob/문자열만 두고, 앱 DB에는 경량 메타데이터만 보낸다.
 *
 * 브라우저 전용 모듈이지만, 순수 계산 부분(buildStoreNames·makeMaterialId·sumPages)은
 * Node 테스트에서 vm 으로 읽어 검증한다.
 */
(function (root) {
  "use strict";

  var VERSION = "2.0.0";
  var DB_PREFIX = "cpla-study-v1";
  var STORES = ["materials", "pages", "pdfs", "images", "sessions"];

  function buildStoreNames() {
    return {
      materials: { keyPath: "materialId" },
      pages: { keyPath: ["materialId", "page"] },
      pdfs: { keyPath: "materialId" },
      images: { keyPath: ["materialId", "page"] },
      sessions: { keyPath: "materialId" },
    };
  }

  /** 계정별 DB 이름 — uid 가 없으면 'local'(로그인 전 로컬 모드) */
  function dbNameFor(uid) {
    var id = String(uid || "local").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "local";
    return DB_PREFIX + "-" + id;
  }

  function makeMaterialId(seed) {
    var s = String(seed || "").replace(/[^A-Za-z0-9]/g, "");
    var rand = Math.random().toString(36).slice(2, 8);
    return "mat_" + (s ? s.slice(0, 12) + "_" : "") + Date.now().toString(36) + rand;
  }

  /** 저장된 페이지 묶음의 글자·바이트 합계(저장 용량 표시용) */
  function sumPages(pages) {
    var chars = 0;
    var bytes = 0;
    (Array.isArray(pages) ? pages : []).forEach(function (p) {
      chars += String((p && p.text) || "").length;
      bytes += Number((p && p.byteSize) || 0);
    });
    return { pages: (pages || []).length, chars: chars, bytes: bytes };
  }

  // ---------------------------------------------------------------- SHA-256

  function toHex(buf) {
    var bytes = new Uint8Array(buf);
    var out = "";
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    return out;
  }

  /**
   * 파일 내용의 SHA-256. 같은 PDF 중복 등록을 막는 근거다(§8.1).
   * crypto.subtle 은 https(또는 localhost)에서만 제공된다.
   */
  function hashBuffer(buffer) {
    if (root.crypto && root.crypto.subtle && root.crypto.subtle.digest) {
      return root.crypto.subtle.digest("SHA-256", buffer).then(toHex);
    }
    return Promise.reject(new Error("이 브라우저에서는 파일 해시를 계산할 수 없습니다. https 주소로 열어 주세요."));
  }

  // ---------------------------------------------------------------- 연결

  var conns = {};

  function openDB(uid) {
    var name = dbNameFor(uid);
    if (conns[name]) return Promise.resolve(conns[name]);
    return new Promise(function (resolve, reject) {
      if (!root.indexedDB) {
        reject(new Error("이 브라우저에서는 IndexedDB를 쓸 수 없습니다. 원본 보관 없이 자료를 등록합니다."));
        return;
      }
      var req = root.indexedDB.open(name, 1);
      req.onupgradeneeded = function (ev) {
        var db = ev.target.result;
        var defs = buildStoreNames();
        STORES.forEach(function (store) {
          if (db.objectStoreNames.contains(store)) return;
          var def = defs[store];
          db.createObjectStore(store, { keyPath: def.keyPath });
        });
      };
      req.onsuccess = function () {
        conns[name] = req.result;
        resolve(req.result);
      };
      req.onerror = function () {
        reject(req.error || new Error("IndexedDB를 열지 못했습니다."));
      };
    });
  }

  function tx(db, storeName, mode) {
    return db.transaction(storeName, mode || "readonly").objectStore(storeName);
  }

  function wrap(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () {
        resolve(request.result);
      };
      request.onerror = function () {
        reject(request.error);
      };
    });
  }

  function put(uid, storeName, value) {
    return openDB(uid).then(function (db) {
      return wrap(tx(db, storeName, "readwrite").put(value));
    });
  }

  function putMany(uid, storeName, values, onProgress) {
    return openDB(uid).then(function (db) {
      return new Promise(function (resolve, reject) {
        // 트랜잭션의 complete 를 들어야 한다. (ObjectStore 의 complete 이벤트는 Chrome에서 오지 않는다)
        var transaction = db.transaction(storeName, "readwrite");
        var store = transaction.objectStore(storeName);
        var done = 0;
        var list = values || [];
        transaction.oncomplete = function () {
          resolve({ count: done });
        };
        transaction.onerror = function (ev) {
          reject((ev && ev.target && ev.target.error) || transaction.error || new Error("저장 중 오류"));
        };
        transaction.onabort = function () {
          reject(transaction.error || new Error("저장이 중단되었습니다."));
        };
        for (var i = 0; i < list.length; i++) {
          var req = store.put(list[i]);
          req.onsuccess = function () {
            done += 1;
            if (onProgress && done % 20 === 0) onProgress(done, list.length);
          };
        }
      });
    });
  }

  function get(uid, storeName, key) {
    return openDB(uid).then(function (db) {
      return wrap(tx(db, storeName).get(key));
    });
  }

  function remove(uid, storeName, key) {
    return openDB(uid).then(function (db) {
      return wrap(tx(db, storeName, "readwrite").delete(key));
    });
  }

  function getAll(uid, storeName) {
    return openDB(uid).then(function (db) {
      return wrap(tx(db, storeName).getAll());
    });
  }

  function getAllByMaterial(uid, storeName, materialId) {
    return openDB(uid).then(function (db) {
      return new Promise(function (resolve, reject) {
        var out = [];
        var store = tx(db, storeName);
        var range = root.IDBKeyRange ? root.IDBKeyRange.bound([materialId, 0], [materialId, Number.MAX_SAFE_INTEGER]) : null;
        var req = range ? store.openCursor(range) : store.openCursor();
        req.onsuccess = function () {
          var cur = req.result;
          if (!cur) {
            resolve(out);
            return;
          }
          var val = cur.value;
          if (!val || val.materialId === materialId) out.push(val);
          cur.continue();
        };
        req.onerror = function () {
          reject(req.error);
        };
      });
    });
  }

  // ---------------------------------------------------------------- 자료 단위 조작

  function saveMaterial(uid, material) {
    return put(uid, "materials", material);
  }

  function getMaterial(uid, materialId) {
    return get(uid, "materials", materialId);
  }

  function listMaterials(uid) {
    return getAll(uid, "materials");
  }

  function savePdf(uid, materialId, blob, meta) {
    return put(uid, "pdfs", {
      materialId: materialId,
      blob: blob,
      size: blob ? blob.size : 0,
      savedAt: new Date().toISOString(),
      meta: meta || null,
    });
  }

  function getPdf(uid, materialId) {
    return get(uid, "pdfs", materialId);
  }

  function savePages(uid, materialId, pages, onProgress) {
    var rows = (pages || []).map(function (p) {
      return {
        materialId: materialId,
        page: p.page,
        text: String(p.text || ""),
        chars: String(p.text || "").length,
        byteSize: p.byteSize || 0,
        lines: p.lines || 0,
        tableLines: p.tableLines || 0,
        kind: p.kind || null,
        visualStatus: p.visualStatus || "unchecked",
        chars0: p.chars == null ? String(p.text || "").length : p.chars,
      };
    });
    return putMany(uid, "pages", rows, onProgress);
  }

  function listPages(uid, materialId) {
    return getAllByMaterial(uid, "pages", materialId).then(function (rows) {
      return rows
        .map(function (r) {
          return {
            page: r.page,
            text: r.text,
            chars: r.chars,
            lines: r.lines,
            tableLines: r.tableLines,
            kind: r.kind,
            visualStatus: r.visualStatus || "unchecked",
            flags: r.flags || null,
            review: r.review || null,
            reviewReason: r.reviewReason || "",
            tableScore: r.tableScore || 0,
          };
        })
        .sort(function (a, b) {
          return a.page - b.page;
        });
    });
  }

  /** 페이지 1장의 분석 결과만 갱신(선택 회차 지연 분석) */
  function updatePageMeta(uid, materialId, page, patch) {
    return get(uid, "pages", [materialId, page]).then(function (row) {
      if (!row) return null;
      var next = row;
      Object.keys(patch || {}).forEach(function (k) {
        next[k] = patch[k];
      });
      return put(uid, "pages", next);
    });
  }

  function saveImage(uid, materialId, page, dataUrl, meta) {
    return put(uid, "images", {
      materialId: materialId,
      page: page,
      dataUrl: dataUrl,
      savedAt: new Date().toISOString(),
      meta: meta || null,
    });
  }

  function getImage(uid, materialId, page) {
    return get(uid, "images", [materialId, page]);
  }

  /** 추출 세션(중단·재개) */
  function saveSession(uid, session) {
    return put(uid, "sessions", session);
  }

  function getSession(uid, materialId) {
    return get(uid, "sessions", materialId);
  }

  function clearSession(uid, materialId) {
    return remove(uid, "sessions", materialId);
  }

  /** sessions 저장소 전체(2D 응시 기록 사본 목록용. 호출자가 키 접두어로 거른다) */
  function listSessions(uid) {
    return getAll(uid, "sessions");
  }

  /** 자료 하나를 완전히 지운다(사용자가 명시적으로 원본 삭제를 고를 때만) */
  function deleteMaterial(uid, materialId) {
    var targets = [
      ["materials", materialId],
      ["pdfs", materialId],
      ["sessions", materialId],
    ];
    return Promise.all(
      targets.map(function (t) {
        return remove(uid, t[0], t[1]);
      })
    )
      .then(function () {
        return Promise.all([getAllByMaterial(uid, "pages", materialId), getAllByMaterial(uid, "images", materialId)]);
      })
      .then(function (both) {
        var jobs = [];
        (both[0] || []).forEach(function (r) {
          jobs.push(remove(uid, "pages", [materialId, r.page]));
        });
        (both[1] || []).forEach(function (r) {
          jobs.push(remove(uid, "images", [materialId, r.page]));
        });
        return Promise.all(jobs);
      });
  }

  /** 원본 PDF만 지우고 추출 텍스트·등록 자료는 남긴다(원본 삭제와 등록 삭제는 별개) */
  function deleteOriginalOnly(uid, materialId) {
    return remove(uid, "pdfs", materialId);
  }

  /** 2F-2 이 기기 초기화: sessions 저장소의 지정한 행만 한 트랜잭션에서 지운다(전부 되거나 전부 안 된다). */
  function removeSessions(uid, keys) {
    var list = Array.isArray(keys) ? keys : [];
    if (!list.length) return Promise.resolve(0);
    return openDB(uid).then(function (db) {
      return new Promise(function (resolve, reject) {
        var transaction = db.transaction("sessions", "readwrite");
        var store = transaction.objectStore("sessions");
        list.forEach(function (k) { store.delete(k); });
        transaction.oncomplete = function () { resolve(list.length); };
        transaction.onerror = function () { reject(transaction.error || new Error("IndexedDB 삭제 실패")); };
        transaction.onabort = function () { reject(transaction.error || new Error("IndexedDB 삭제 중단")); };
      });
    });
  }

  /** 2F-2 이 기기 초기화의 "원본 PDF도 삭제": 지정한 저장소를 한 트랜잭션에서 비운다. sessions는 받지 않는다(작업 행 보존). */
  function clearStores(uid, names) {
    var list = (Array.isArray(names) ? names : []).filter(function (n) { return n !== "sessions" && STORES.indexOf(n) >= 0; });
    if (!list.length) return Promise.resolve(0);
    return openDB(uid).then(function (db) {
      return new Promise(function (resolve, reject) {
        var transaction = db.transaction(list, "readwrite");
        list.forEach(function (n) { transaction.objectStore(n).clear(); });
        transaction.oncomplete = function () { resolve(list.length); };
        transaction.onerror = function () { reject(transaction.error || new Error("IndexedDB 비우기 실패")); };
        transaction.onabort = function () { reject(transaction.error || new Error("IndexedDB 비우기 중단")); };
      });
    });
  }

  /** 브라우저 저장 공간 상태(가능하면) */
  function storageEstimate() {
    if (!root.navigator || !root.navigator.storage || !root.navigator.storage.estimate) {
      return Promise.resolve({ supported: false, usage: 0, quota: 0 });
    }
    return root.navigator.storage
      .estimate()
      .then(function (e) {
        return { supported: true, usage: e.usage || 0, quota: e.quota || 0 };
      })
      .catch(function () {
        return { supported: false, usage: 0, quota: 0 };
      });
  }

  var api = {
    VERSION: VERSION,
    DB_PREFIX: DB_PREFIX,
    STORES: STORES,
    buildStoreNames: buildStoreNames,
    dbNameFor: dbNameFor,
    makeMaterialId: makeMaterialId,
    sumPages: sumPages,
    toHex: toHex,
    hashBuffer: hashBuffer,
    openDB: openDB,
    saveMaterial: saveMaterial,
    getMaterial: getMaterial,
    listMaterials: listMaterials,
    savePdf: savePdf,
    getPdf: getPdf,
    savePages: savePages,
    listPages: listPages,
    updatePageMeta: updatePageMeta,
    saveImage: saveImage,
    getImage: getImage,
    saveSession: saveSession,
    getSession: getSession,
    clearSession: clearSession,
    listSessions: listSessions,
    deleteMaterial: deleteMaterial,
    deleteOriginalOnly: deleteOriginalOnly,
    removeSessions: removeSessions,
    clearStores: clearStores,
    storageEstimate: storageEstimate,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CPLAStudyStore = api;
})(typeof window !== "undefined" ? window : globalThis);
