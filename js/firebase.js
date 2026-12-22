    import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js";
    import { getAuth, signInWithPopup, GoogleAuthProvider, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js";
    import { getFirestore, doc, onSnapshot, runTransaction, getDoc, collection, getDocFromServer, getDocsFromServer, query, orderBy, limit, startAfter, documentId, writeBatch, serverTimestamp, deleteField } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

    // 운영 Firebase 설정(값은 그대로). 운영 hostname에서만 쓰인다.
    const prodFirebaseConfig = {
      apiKey: "AIzaSyAkAfhZev3uF9qzAcqfhwBrKWorV10qNWE",
      authDomain: "nomusa-trainer.firebaseapp.com",
      projectId: "nomusa-trainer",
      storageBucket: "nomusa-trainer.firebasestorage.app",
      messagingSenderId: "361338496072",
      appId: "1:361338496072:web:798c1a6695cbfab5a7647d"
    };

    // QA Firebase 설정(cpla-trainer-qa). 공개 웹 클라이언트 설정이며 서버 비밀값이 아니다. localhost·127.0.0.1·승인된 Preview hostname에서만 쓰인다.
    const qaFirebaseConfig = {
      apiKey: "AIzaSyDjmaG7DiWjGcFZYr1GWYiCWc3OkM53CEE",
      authDomain: "cpla-trainer-qa.firebaseapp.com",
      projectId: "cpla-trainer-qa",
      storageBucket: "cpla-trainer-qa.firebasestorage.app",
      messagingSenderId: "1086462513099",
      appId: "1:1086462513099:web:2823d08a9c36e6355f304e"
    };

    /** 환경 표시(헤더의 #env-badge). 운영은 표시하지 않는다. QA는 작은 배지, 차단은 안내 배지. textContent만 쓴다. */
    function showEnvBadge(info) {
      try {
        const el = document.getElementById('env-badge');
        if (!el || !info) return;
        if (info.blocked) {
          el.textContent = '클라우드 차단';
          el.title = '이 주소는 승인되지 않아 클라우드(Firebase) 연결을 차단했습니다. 로컬 모드로만 사용할 수 있습니다.';
          el.classList.add('bg-rose-500', 'text-white');
        } else if (info.env === 'qa') {
          el.textContent = 'QA';
          el.title = 'QA 환경입니다. 운영 서비스가 아닙니다(Firebase: ' + info.projectId + ').';
          el.classList.add('bg-amber-400', 'text-slate-900');
        } else return;
        el.classList.remove('hidden');
      } catch (e) {}
    }

    /* 2C(작업 8.3): 계정별 동기화. 판단 규칙은 js/account-guard.js(AG), 메모리 DB·범위 전환은 js/app.js(switchAppScope)에 있다.
       여기서는 Firestore 연결만 맡는다: 첫 수신 판단 → 이후 수신 판단 → 서버 기준값을 원자적으로 비교하는 업로드.
       모든 비동기 응답은 시작 때 잡은 세대 토큰으로 확인하고, 계정이 바뀐 뒤의 응답은 상태·기준값을 바꾸지 않는다. */
    try {
      const AG = window.CPLAAccountGuard;
      if (!AG || typeof window.switchAppScope !== 'function') throw new Error('account-guard.js / app.js를 불러오지 못했습니다.');
      // 연결 대상은 hostname만으로 정한다(URL 파라미터·저장소 값은 쓰지 않는다). 미승인 hostname이거나 선택한 환경의 설정이 잘못됐으면
      // initializeApp 전에 중단하고, 다른 환경(특히 운영)의 설정으로 대신하지 않는다.
      const sel = AG.selectFirebaseConfig(window.location && window.location.hostname, { prod: prodFirebaseConfig, qa: qaFirebaseConfig });
      window.CPLAFirebaseEnv = Object.freeze({ env: sel.env, blocked: !sel.ok, reason: sel.ok ? null : sel.reason, projectId: sel.ok ? sel.config.projectId : null });
      showEnvBadge(window.CPLAFirebaseEnv);
      if (!sel.ok) throw new Error('클라우드 연결 차단: ' + sel.reason);
      const app = initializeApp(sel.config);
      const auth = getAuth(app);
      const firestore = getFirestore(app);
      let unsubSnapshot = null;

      const CLOUD_LIMIT = 1024 * 1024; // Firestore 단일 문서 한도

      // 현재 계정의 동기화 상태(계정이 바뀌면 resetCloudSync가 모두 되돌린다)
      let syncReadyUid = null;   // 첫 수신 판단이 끝난 uid. 업로드 허용 조건의 하나다.
      let baseHash = null;       // 이 탭이 클라우드에 있다고 마지막으로 확인한 DB의 해시
      let syncConflict = false;  // 충돌 중이면 업로드하지 않는다. 판단은 사용자가 한다(8.4).
      let conflictInfo = null;   // 충돌 때 마지막으로 서버에서 확인한 클라우드 값 { cloudDb, cloudHash }. 문서가 없으면 둘 다 null
      let seq = 0;               // 업로드 순번
      let confirmedSeq = 0;      // 서버 반영이 확인된 가장 큰 순번
      let uploading = false;     // 한 번에 하나만 올린다(앞 업로드의 기준값이 확정된 뒤 다음을 올린다).
      let uploadAgain = false;
      let snapQueue = Promise.resolve(); // 수신 처리는 도착 순서대로 하나씩
      const ownHashes = [];      // 이 탭이 이번 세대에서 보낸 해시. 내 업로드가 되돌아온 수신을 다른 기기 변경으로 오판하지 않기 위한 목록
      // 2F-2 초기화 세대: baseGen = 이 기기 본문(db)이 기반한 세대(마지막으로 동기화한 세대). 본문 쓰기에 dbGen으로 싣고, 규칙이 현재 세대와 비교한다.
      // serverMain = 본문서 서버 응답의 gen·lock·purge·reset. resetBlocked = 백업 준비 잠금 또는 삭제 진행 중(이때는 본문·분리 저장 모두 올리지 않는다).
      let baseGen = 0;
      let serverMain = null;
      let resetBlocked = false;
      let lockTimer = null;
      const LOCK_MS = 30 * 60 * 1000; // 규칙과 같은 값(js/data-reset.js LOCK_MS)
      const genOf = (v) => (v && Number.isSafeInteger(v.gen) && v.gen > 0 ? v.gen : 0);
      const lockMillis = (lk) => (lk && lk.at && typeof lk.at.toMillis === 'function' ? lk.at.toMillis() : NaN);
      const lockActiveNow = (lk) => !!lk && Number.isFinite(lockMillis(lk)) && Date.now() < lockMillis(lk) + LOCK_MS; // 기기 시계 기준 근사값(최종 판단은 규칙)

      const cur = (token) => AG.isCurrent(token, window.getAuthGuard());

      /** 문서 크기 추정(UTF-8 바이트 + 보수적 8% 가산) */
      window.estimateDocBytes = (value) => {
        try {
          const json = JSON.stringify(value == null ? {} : value);
          let bytes = 0;
          for (let i = 0; i < json.length; i++) {
            const c = json.charCodeAt(i);
            if (c < 0x80) bytes += 1;
            else if (c < 0x800) bytes += 2;
            else if (c >= 0xd800 && c <= 0xdbff) { bytes += 4; i++; }
            else bytes += 3;
          }
          return Math.round(bytes * 1.08);
        } catch (e) { return 0; }
      };

      // 로컬 저장 완료와 클라우드 동기화 완료를 구분해 화면에 알린다(§9.4).
      // state: local_only | unknown | pending(업로드 응답 대기, 또는 첫 서버 확인 전 미동기화 변경: pendingReason 'upload'|'first_sync') | synced | failed | too_large | conflict
      window.CPLACloudStatus = { state: 'local_only', lastError: null, lastSavedAt: null, bytes: 0, limit: CLOUD_LIMIT };
      const setCloudState = (state, detail) => {
        const status = window.CPLACloudStatus || {};
        window.CPLACloudStatus = Object.assign({}, status, { state }, detail || {});
        try {
          window.dispatchEvent(new CustomEvent('cpla-cloud-status', { detail: window.CPLACloudStatus }));
        } catch (e) {}
      };

      const readBase = (uid) => {
        try {
          const v = JSON.parse(localStorage.getItem(AG.syncKey(uid)));
          return v && typeof v.baseHash === 'string' ? v.baseHash : null;
        } catch (e) { return null; }
      };
      const readBaseGen = (uid) => {
        try { return genOf({ gen: (JSON.parse(localStorage.getItem(AG.syncKey(uid))) || {}).baseGen }); } catch (e) { return 0; }
      };
      /** gen을 주면 그 세대도 기준으로 삼는다(클라우드 값을 채택·확인한 때만). 세대 0이면 저장 모양은 2F-1과 같다. */
      const setBase = (uid, hash, gen) => {
        baseHash = hash;
        if (gen !== undefined) baseGen = gen;
        try {
          if (hash == null) localStorage.removeItem(AG.syncKey(uid));
          else {
            const v = { baseHash: hash, baseAt: new Date().toISOString() };
            if (baseGen > 0) v.baseGen = baseGen;
            localStorage.setItem(AG.syncKey(uid), JSON.stringify(v));
          }
        } catch (e) {}
      };

      /**
       * 2F-2: 본문서 서버 응답의 초기화 상태를 기록하고 저장소에 넘긴다(세대가 오르면 이전 세대 항목은 보류, 잠금·삭제 진행 중이면 보내지 않음).
       * 잠금은 30분 뒤 만료되므로, 만료 시각에 다시 판단한다. 차단이 풀리면 미뤄 둔 본문 업로드를 다시 시도한다.
       */
      const applyServerState = (token, s) => {
        serverMain = { gen: s.gen, lock: s.lock, purge: s.purge, reset: s.reset };
        const wasBlocked = resetBlocked;
        resetBlocked = !!s.purge || lockActiveNow(s.lock);
        const st = { gen: genOf(s), blocked: resetBlocked };
        if (window.CPLAAttemptStore) window.CPLAAttemptStore.setServerState(st);
        if (window.CPLALibraryStore) window.CPLALibraryStore.setServerState(st);
        if (lockTimer) { clearTimeout(lockTimer); lockTimer = null; }
        if (!s.purge && lockActiveNow(s.lock)) {
          lockTimer = setTimeout(() => { if (cur(token) && serverMain) applyServerState(token, Object.assign({}, s, serverMain)); }, Math.max(1000, lockMillis(s.lock) + LOCK_MS - Date.now() + 1000));
        }
        try { window.dispatchEvent(new CustomEvent('cpla-reset-state', { detail: { gen: st.gen, blocked: resetBlocked, locked: !s.purge && lockActiveNow(s.lock), lockId: s.lock ? s.lock.id : null, purgeId: s.purge ? s.purge.id : null, resetId: s.reset ? s.reset.id : null } })); } catch (e) {}
        if (wasBlocked && !resetBlocked && window.CPLASync) window.CPLASync.retry();
      };
      /** data-reset.js가 읽는 최근 본문서 상태(서버 응답). */
      window.CPLAServerMain = () => serverMain;

      /** 계정 전환의 (a)(b)단계: 수신 해제, 첫 수신 완료·충돌 표시 초기화. app.js의 switchAppScope가 가장 먼저 부른다. */
      window.resetCloudSync = () => {
        if (unsubSnapshot) { unsubSnapshot(); unsubSnapshot = null; }
        syncReadyUid = null; baseHash = null; syncConflict = false; conflictInfo = null;
        window.isFirstSyncDone = false;
        seq = 0; confirmedSeq = 0; uploading = false; uploadAgain = false;
        ownHashes.length = 0;
        snapQueue = Promise.resolve();
        baseGen = 0; serverMain = null; resetBlocked = false;
        if (lockTimer) { clearTimeout(lockTimer); lockTimer = null; }
        if (window.CPLAAttemptStore) window.CPLAAttemptStore.disconnect(); // 2D 기록 저장소도 이전 계정 연결을 끊는다
        if (window.CPLALibraryStore) window.CPLALibraryStore.disconnect(); // 2E 학습자료 저장소도 같다
        if (window.CPLAResetRunner) window.CPLAResetRunner.disconnect(); // 2F-2 초기화 연결도 끊는다
      };

      /** 충돌: 이 기기 데이터를 그대로 두고 업로드를 멈춘다(C5). 서버에서 확인한 클라우드 값을 기억해 해결 화면(app.js)이 쓰게 한다. */
      const markConflict = (cloudDb, cloudHash, cloudGen) => {
        conflictInfo = { cloudDb: hasData(cloudDb) ? cloudDb : null, cloudHash: cloudHash == null ? null : cloudHash, cloudGen: cloudGen == null ? baseGen : cloudGen };
        syncConflict = true;
        window.isFirstSyncDone = false;
        setCloudState('conflict', { lastError: null });
      };

      window.loginWithGoogle = () => {
        const provider = new GoogleAuthProvider();
        signInWithPopup(auth, provider).catch(error => {
          console.error("Login Error:", error);
          alert("로그인 중 오류가 발생했습니다: " + error.message);
        });
      };

      /** 로그아웃. 미동기화 변경이 있으면 먼저 알린다. 어느 쪽을 골라도 이 기기의 데이터는 지우지 않는다. */
      window.logoutGoogle = async () => {
        const doSignOut = () => signOut(auth).then(() => { alert("로그아웃 되었습니다."); }).catch((e) => console.error("Logout Error:", e));
        let unsynced = false;
        if (window.currentUser) {
          try {
            const localHash = window.appScopeHasData() ? await window.hashAppDb(window.getAppDB()) : null;
            unsynced = syncConflict || AG.hasUnsynced({ localHash, baseHash }) || !!(window.CPLAAttemptStore && window.CPLAAttemptStore.pendingCount() > 0) ||
              !!(window.CPLALibraryStore && window.CPLALibraryStore.pendingCount() > 0); // 2E 미동기화 학습자료(충돌·용량 초과 포함)
          } catch (e) { unsynced = true; } // 판단하지 못하면 안전한 쪽(알림)으로 간다.
        }
        if (!unsynced) { doSignOut(); return; }
        window.customConfirm('동기화되지 않은 변경이 있습니다.\n로그아웃해도 이 기기에 보존되며, 같은 계정으로 다시 로그인하면 업로드를 다시 시도합니다.', doSignOut, { okLabel: '로그아웃', cancelLabel: '취소' });
      };

      const hasData = (v) => v && typeof v === 'object' && Object.keys(v).length > 0;

      /** 클라우드 값을 채택한다(미동기화 변경이 없을 때만 호출된다). 업로드를 시작하지 않는다. */
      const adoptCloud = (uid, cloudDb, cloudHash, cloudGen) => {
        window.replaceAppDB(cloudDb);
        setBase(uid, cloudHash, cloudGen);
        window.rerenderAppPage(false);
      };

      /** 수신 한 건 처리. 해시 계산이 비동기이므로 계산 중 로컬이 바뀌거나 계정이 바뀌면 버리거나 다시 계산한다. */
      const processSnapshot = async (token, uid, s) => {
        const cloudDb = hasData(s.db) ? s.db : null;
        const fromServer = s.fromCache === false && s.hasPendingWrites === false; // 계약 C2
        const cloudGen = genOf(s);
        if (!cur(token)) return;
        if (fromServer) applyServerState(token, s); // 2F-2: 저장소는 이 서버 상태를 받은 뒤에만 보낸다(awaitServerState)
        for (let attempt = 0; attempt < 20; attempt++) {
          if (!cur(token)) return;
          const rev = window.getAppDbRev();
          const localExists = window.appScopeHasData();
          const localHash = localExists ? await window.hashAppDb(window.getAppDB()) : null;
          const cloudHash = cloudDb ? await window.hashAppDb(cloudDb) : null;
          if (!cur(token)) return;                  // 응답 반영 직전 확인(C4)
          if (rev !== window.getAppDbRev()) continue; // 계산하는 사이 이 기기 데이터가 바뀜 → 다시 계산

          if (!window.isFirstSyncDone) {
            let d = AG.decideFirstSync({ localExists, localHash, baseHash, cloudExists: !!cloudDb, cloudHash, fromServer });
            // 2F-2: 다른 기기가 클라우드를 초기화했다(세대가 이 기기 기준보다 크다). 이 기기 본문 변경은 올리지 않고 충돌로 보존한다.
            if (d === 'upload_local' && cloudDb && cloudGen > baseGen) d = 'conflict';
            if (d === 'wait_server') return;        // 캐시·pending 응답은 서버 최신값이 아니다. 아무것도 바꾸지 않고 서버 확인을 기다린다.
            if (d === 'conflict') { markConflict(cloudDb, cloudHash, cloudGen); return; }
            if (d === 'adopt_cloud') adoptCloud(uid, cloudDb, cloudHash, cloudGen);
            else if (d === 'in_sync') setBase(uid, cloudHash, cloudGen);
            else if (d === 'upload_local' && !cloudDb) setBase(uid, null, cloudGen); // 서버에 문서가 없음을 확인했다
            else if (d === 'idle') baseGen = cloudGen;
            syncReadyUid = uid;
            syncConflict = false; conflictInfo = null;
            window.isFirstSyncDone = true;
            // 충돌이 저절로 풀렸거나, 첫 서버 확인 전에 표시한 대기가 올릴 것 없음으로 끝났으면 배지를 되돌린다.
            const st = window.CPLACloudStatus.state;
            if (st === 'conflict' || (st === 'pending' && d !== 'upload_local')) setCloudState('unknown', { lastError: null });
            if (d === 'upload_local') window.triggerCloudSave();
            return;
          }

          const own = cloudHash != null && cloudHash !== localHash && ownHashes.indexOf(cloudHash) >= 0;
          const d = own ? 'ignore' : AG.decideRemoteChange({ hasPendingWrites: s.hasPendingWrites, fromServer, localHash, baseHash, cloudHash });
          if (fromServer && cloudGen > baseGen && d !== 'adopt_cloud') {
            // 2F-2: 다른 기기의 초기화. 같은 값이면 기준 세대만 올리고, 이 기기에 변경이 없으면 채택, 있으면 충돌(올리지 않고 보존)
            if (cloudHash != null && cloudHash === localHash) setBase(uid, cloudHash, cloudGen);
            else if (localHash == null) adoptCloud(uid, cloudDb, cloudHash, cloudGen);
            else markConflict(cloudDb, cloudHash, cloudGen);
            return;
          }
          if (d === 'adopt_cloud') adoptCloud(uid, cloudDb, cloudHash, cloudGen);
          else if (d === 'conflict') markConflict(cloudDb, cloudHash, cloudGen);
          else if (fromServer && cloudHash != null && cloudHash === localHash && cloudHash !== baseHash) setBase(uid, cloudHash);
          return;
        }
        console.warn('Firestore 수신 처리: 계산 중 데이터가 계속 바뀌어 이번 수신은 건너뜁니다.');
      };

      const startSync = (user) => {
        const token = AG.makeToken(window.getAuthGuard());
        baseHash = readBase(user.uid);
        baseGen = readBaseGen(user.uid);
        const docRef = doc(firestore, 'users', user.uid);
        // includeMetadataChanges: 서버 응답이 데이터 변경 없이 캐시 → 서버로 바뀌는 순간도 받아야 첫 수신 판단을 끝낼 수 있다.
        unsubSnapshot = onSnapshot(docRef, { includeMetadataChanges: true }, (docSnap) => {
          const data = docSnap.exists() ? docSnap.data() : null;
          const s = { db: data ? data.db : null, fromCache: docSnap.metadata.fromCache, hasPendingWrites: docSnap.metadata.hasPendingWrites,
            gen: data ? data.gen : 0, lock: data ? data.lock || null : null, purge: data ? data.purge || null : null, reset: data ? data.reset || null : null };
          snapQueue = snapQueue.then(() => processSnapshot(token, user.uid, s)).catch((e) => console.error('Firestore 수신 처리 오류:', e));
        }, (error) => {
          console.error("Firestore onSnapshot Error:", error);
        });
        // 2D: 응시 기록 문서·월 색인 연결. 경로는 이 계정 uid로만 만들고, 계정이 바뀌면 resetCloudSync가 끊는다(세대 토큰으로도 확인).
        // 2F-2 awaitServerState: 본문서 서버 응답으로 초기화 세대·잠금을 확인하기 전에는 보내지 않는다(applyServerState가 풀어 준다).
        const AS = window.CPLAAttemptStore;
        if (AS) AS.connect(AS.firestoreAdapter({
          uid: user.uid, isCurrent: () => cur(token),
          runTransaction: (fn) => runTransaction(firestore, fn),
          ref: (path) => doc(firestore, path), coll: (path) => collection(firestore, path),
          getDoc, onSnapshot, awaitServerState: true,
        }));
        // 2E: 학습자료 회차 문서·색인 연결. 같은 규칙(이 계정 uid로만 경로를 만들고, 세대 토큰으로 확인)을 따른다.
        const LS = window.CPLALibraryStore;
        if (LS) LS.connect(LS.firestoreAdapter({
          uid: user.uid, isCurrent: () => cur(token),
          runTransaction: (fn) => runTransaction(firestore, fn),
          ref: (path) => doc(firestore, path), coll: (path) => collection(firestore, path),
          getDoc, onSnapshot, awaitServerState: true,
        }));
        // 2F-2: 초기화·선택형 이전 연결. 같은 규칙(이 계정 uid로만 경로를 만들고, 세대 토큰으로 확인)을 따른다. 서버 쓰기는 data-reset.js 안에서만 한다.
        const DR = window.CPLADataReset, RR = window.CPLAResetRunner;
        if (DR && RR) RR.connect(DR.firestoreAdapter({
          uid: user.uid, isCurrent: () => cur(token),
          runTransaction: (fn) => runTransaction(firestore, fn),
          ref: (path) => doc(firestore, path), coll: (path) => collection(firestore, path),
          getDocFromServer, getDocsFromServer, query, orderBy, limit, startAfter, documentId,
          writeBatch: () => writeBatch(firestore), serverTimestamp, deleteField, hashDb: (v) => window.hashAppDb(v),
        }));
      };

      onAuthStateChanged(auth, (user) => {
        window.currentUser = user;
        const statusEl = document.getElementById('auth-status'); 
        const headerStatus = document.getElementById('header-auth-status');
        const loginBtn = document.getElementById('login-btn'); 
        const logoutBtn = document.getElementById('logout-btn');

        if (user) {
          if (statusEl) statusEl.textContent = user.displayName + " (연동됨)"; 
          if (headerStatus) { headerStatus.textContent = "Cloud Sync: ON"; headerStatus.classList.replace('text-slate-400', 'text-blue-400'); }
          setCloudState('unknown', { lastError: null });
          if (loginBtn) loginBtn.classList.add('hidden'); 
          if (logoutBtn) logoutBtn.classList.remove('hidden');
        } else {
          if (statusEl) statusEl.textContent = "로컬 모드 (로그인 안됨)"; 
          if (headerStatus) { headerStatus.textContent = "Mode: Local Storage"; headerStatus.classList.replace('text-blue-400', 'text-slate-400'); }
          setCloudState('local_only', { lastError: null });
          if (loginBtn) loginBtn.classList.remove('hidden'); 
          if (logoutBtn) logoutBtn.classList.add('hidden');
        }
        // 수신 해제·상태 초기화·세대 증가·메모리 DB 교체·화면 갱신은 한 곳(switchAppScope)에서 순서대로 한다.
        window.switchAppScope(user ? user.uid : null);
        if (user) startSync(user);
      });

      const removeUndefined = (obj) => {
        if (Array.isArray(obj)) return obj.map(removeUndefined);
        if (obj !== null && typeof obj === 'object') {
          return Object.keys(obj).reduce((acc, key) => {
            if (obj[key] !== undefined) acc[key] = removeUndefined(obj[key]);
            return acc;
          }, {});
        }
        return obj;
      };

      const uploadGate = () => {
        const info = window.getAppScopeInfo();
        const gate = AG.canUpload({
          currentUid: window.currentUser ? window.currentUser.uid : null,
          syncReadyUid, dataScope: info.scope, conflict: syncConflict,
          authGeneration: window.getAuthGuard().generation, scopeGeneration: info.generation,
        });
        if (gate.ok && resetBlocked) return { ok: false, reason: 'reset_blocked' }; // 2F-2: 백업 준비 잠금·삭제 진행 중에는 올리지 않는다(규칙도 거부)
        return gate;
      };

      /**
       * 앱이 서버 문서를 쓰는 유일한 곳. 서버 문서를 같은 트랜잭션에서 읽고, 서버 값이 expectedServerHash와 같을 때만 쓴다(계약 C1).
       * 일반 업로드는 expectedServerHash에 baseHash를, 충돌 해결(이 기기 데이터 유지)은 사용자가 백업한 클라우드 값의 해시를 넘긴다.
       * 반환: { v: 'write'|'already_synced'|'conflict', serverDb, serverHash } — conflict일 때 서버 값을 함께 돌려준다.
       */
      const guardedWrite = (uid, sanitizedDB, expectedServerHash, localHash) => runTransaction(firestore, async (tx) => {
        const ref = doc(firestore, 'users', uid);
        const snap = await tx.get(ref);
        const data = snap.exists() ? snap.data() : null;
        const sd = data ? data.db : null;
        const serverHash = hasData(sd) ? await window.hashAppDb(sd) : null;
        // 2F-2: 서버 세대가 이 기기 기준 세대와 다르거나 잠금·삭제 진행 중이면 쓰지 않는다(규칙도 같은 조건으로 거부한다).
        if (data && (genOf(data) !== baseGen || data.purge || lockActiveNow(data.lock))) return { v: 'blocked', serverDb: hasData(sd) ? sd : null, serverHash };
        const v = AG.decideUploadWrite({ serverHash, baseHash: expectedServerHash, localHash });
        // db와 함께 이 본문이 기반한 세대(dbGen)와 서버 시각 표지(dbAt)를 쓴다. 다른 최상위 필드(gen·reset·lock·purge)는 건드리지 않는다.
        if (v === 'write') tx.set(ref, { db: sanitizedDB, dbGen: baseGen, dbAt: serverTimestamp() }, { mergeFields: ['db', 'dbGen', 'dbAt'] });
        return { v, serverDb: hasData(sd) ? sd : null, serverHash };
      });

      /**
       * 한 번 올린다. 계속해도 되는 결과(성공·올릴 것 없음)면 true, 실패·충돌·용량 초과·세대 변경이면 false.
       * 서버 문서를 같은 트랜잭션에서 읽어 baseHash와 같을 때만 쓴다(계약 C1). db 필드만 통째로 바꾸고 library·storage 같은 다른 최상위 필드는 건드리지 않는다.
       */
      const uploadOnce = async (token, uid) => {
        const gate = uploadGate();                       // 업로드 직전 확인(C4). 경로는 gate.uid로만 만든다.
        if (!gate.ok || gate.uid !== uid) return false;
        const rev = window.getAppDbRev();
        const currentDB = window.getAppDB();
        if (!currentDB || Object.keys(currentDB).length === 0) return false;
        const sanitizedDB = removeUndefined(currentDB);
        const bytes = window.estimateDocBytes({ db: sanitizedDB });

        // 용량을 넘으면 자르거나 기존 자료를 지우지 않고, 동기화만 중단하고 상태로 알린다.
        if (bytes > CLOUD_LIMIT) {
          setCloudState('too_large', { bytes, lastError: 'document_too_large' });
          console.warn('Cloud sync skipped: estimated document size ' + bytes + ' bytes exceeds the 1MiB limit.');
          return false;
        }
        const localHash = await window.hashAppDb(sanitizedDB);
        if (!cur(token)) return false;
        if (localHash === baseHash) {                     // 올릴 변경이 없다(이미 클라우드와 같다).
          if (window.CPLACloudStatus.state === 'pending') setCloudState('synced', { bytes, lastError: null, lastSavedAt: new Date().toISOString() });
          return true;
        }
        const mySeq = ++seq;
        const sentBase = baseHash;
        ownHashes.push(localHash);
        if (ownHashes.length > 20) ownHashes.shift();
        setCloudState('pending', { bytes, lastError: null, pendingReason: 'upload' });
        try {
          const verdict = await guardedWrite(uid, sanitizedDB, sentBase, localHash);
          if (!cur(token)) return false;                  // 응답 반영 직전 확인(C4): 이전 계정의 응답은 상태·기준값을 바꾸지 않는다.
          if (verdict.v === 'blocked') { setCloudState('pending', { bytes, lastError: null, pendingReason: 'reset' }); return false; } // 초기화 준비·진행 중. 다음 서버 상태에서 다시 판단한다
          if (verdict.v === 'conflict') { markConflict(verdict.serverDb, verdict.serverHash); return false; } // 서버가 이 탭이 아는 값과 다르다. 쓰지 않았다.
          if (mySeq > confirmedSeq) { confirmedSeq = mySeq; setBase(uid, localHash); }
          // 업로드하는 사이 이 기기 데이터가 더 바뀌었으면 아직 동기화 완료가 아니다. 뒤따르는 업로드가 이어서 처리한다.
          if (rev === window.getAppDbRev()) setCloudState('synced', { bytes, lastError: null, lastSavedAt: new Date().toISOString() });
          return true;
        } catch (err) {
          if (!cur(token)) return false;
          // 로컬 저장은 끝났지만 클라우드 동기화는 실패한 상태를 구분해 남긴다. 로컬 데이터와 미동기화 해시는 그대로이고 isFirstSyncDone은 건드리지 않는다.
          if (mySeq === seq) setCloudState('failed', { bytes, lastError: (err && (err.code || err.message)) || 'sync_failed' });
          console.error("Sync Error:", err);
          return false;
        }
      };

      const runUpload = async (uid) => {
        const token = AG.makeToken(window.getAuthGuard());
        uploading = true;
        try {
          do {
            uploadAgain = false;
            if (!(await uploadOnce(token, uid))) break;
          } while (uploadAgain && cur(token));
        } finally {
          if (cur(token)) uploading = false; // 다른 세대의 상태는 건드리지 않는다.
        }
      };

      window.triggerCloudSave = () => {
        if (!window.currentUser || !window.getAppDB) { setCloudState('local_only'); return; }
        const gate = uploadGate();
        if (!gate.ok) {
          // 첫 수신 전·충돌·세대 불일치·로컬 범위. 로컬 저장은 이미 끝났고, 첫 수신 판단이 끝나면 필요한 업로드를 한다.
          // 첫 서버 확인 전(오프라인 시작 포함)의 저장은 클라우드에 없는 변경이므로 "대기"로 보인다. 확인이 끝나면 첫 수신 처리가 되돌린다.
          if (gate.reason === 'sync_not_ready' && window.CPLACloudStatus.state === 'unknown') setCloudState('pending', { lastError: null, pendingReason: 'first_sync' });
          if (gate.reason === 'reset_blocked') setCloudState('pending', { lastError: null, pendingReason: 'reset' }); // 초기화 준비·진행이 끝나면 applyServerState가 다시 올린다
          return;
        }
        if (uploading) { uploadAgain = true; return; }
        runUpload(gate.uid);
      };
      // 오프라인에서 실패한 업로드는 연결이 돌아오면 다시 시도한다.
      window.addEventListener('online', () => { if (window.triggerCloudSave) window.triggerCloudSave(); });

      /** 충돌 해결 화면(app.js)용 진입점. 충돌 때 서버에서 확인한 클라우드 값과 해결 실행만 노출한다. */
      const getConflict = () => {
        if (!syncConflict || !conflictInfo || !window.currentUser) return null;
        return {
          uid: window.currentUser.uid,
          token: AG.makeToken(window.getAuthGuard()),
          cloudHash: conflictInfo.cloudHash,
          cloudDb: conflictInfo.cloudDb ? JSON.parse(JSON.stringify(conflictInfo.cloudDb)) : null, // 호출자가 바꿔도 내부 값은 그대로
        };
      };
      const resolveInput = (choice, ticket, opts) => ({
        choice, token: ticket && ticket.token, guardState: window.getAuthGuard(),
        conflictActive: syncConflict && !!conflictInfo, ticketCloudHash: ticket ? ticket.cloudHash : null,
        currentCloudHash: conflictInfo ? conflictInfo.cloudHash : null, busy: uploading,
        backupConfirmed: opts ? opts.backupConfirmed : undefined, localRev: window.getAppDbRev(), expectedRev: opts ? opts.localRev : undefined,
      });
      const applyOutcome = (uid, o) => {
        syncConflict = o.conflict;
        if (!o.conflict) { conflictInfo = null; syncReadyUid = uid; setBase(uid, o.baseHash); }
        window.isFirstSyncDone = o.firstSyncDone;
      };

      /**
       * 이 기기 데이터 유지: 사용자가 백업한 클라우드 값(ticket.cloudHash)이 서버에 그대로 있을 때만 이 기기 데이터를 올린다.
       * 서버 값이 그 사이 바뀌었으면 쓰지 않고 충돌로 되돌린다. opts.backupConfirmed는 사용자가 "저장했습니다"를 누른 뒤에만 true로 넘어온다.
       */
      const resolveKeepLocal = async (ticket, opts) => {
        const d = AG.decideConflictResolution(resolveInput('keep_local', ticket, opts));
        if (d !== 'proceed') return { ok: false, reason: d };
        // 2F-2: 다른 기기가 초기화한 뒤의 충돌이면 이 기기의 이전 세대 본문을 올리지 않는다(백업 파일 복구로만 다시 올린다).
        if (conflictInfo && conflictInfo.cloudGen > baseGen) return { ok: false, reason: 'reset_generation' };
        const { uid, token } = ticket;
        const currentDB = window.getAppDB();
        if (!currentDB || Object.keys(currentDB).length === 0) return { ok: false, reason: 'no_local_data' };
        const rev = window.getAppDbRev();
        const sanitizedDB = removeUndefined(currentDB);
        if (window.estimateDocBytes({ db: sanitizedDB }) > CLOUD_LIMIT) return { ok: false, reason: 'too_large' }; // 충돌 상태 유지
        uploading = true; // 해결 중에는 다른 업로드를 시작하지 않는다.
        let again = false;
        try {
          const localHash = await window.hashAppDb(sanitizedDB);
          if (!cur(token)) return { ok: false, reason: 'stale' };
          ownHashes.push(localHash);
          if (ownHashes.length > 20) ownHashes.shift();
          const verdict = await guardedWrite(uid, sanitizedDB, ticket.cloudHash, localHash);
          if (!cur(token)) return { ok: false, reason: 'stale' };
          if (verdict.v === 'blocked') return { ok: false, reason: 'reset_generation' }; // 충돌 상태 유지
          if (verdict.v === 'conflict') { markConflict(verdict.serverDb, verdict.serverHash); return { ok: false, reason: 'cloud_changed' }; }
          const o = AG.conflictOutcome({ choice: 'keep_local', result: 'applied', localHash, cloudHash: ticket.cloudHash, baseHash });
          confirmedSeq = ++seq;
          applyOutcome(uid, o);
          again = rev !== window.getAppDbRev(); // 올리는 사이 이 기기 데이터가 더 바뀜: 뒤따르는 업로드가 이어서 처리한다.
          if (again) setCloudState('pending', { lastError: null, pendingReason: 'upload' });
          else setCloudState(o.cloudState, { lastError: null, lastSavedAt: new Date().toISOString() });
          return { ok: true };
        } catch (err) {
          if (!cur(token)) return { ok: false, reason: 'stale' };
          console.error('Conflict resolve (keep local) error:', err);
          return { ok: false, reason: 'failed', error: (err && (err.code || err.message)) || 'sync_failed' }; // 충돌 상태 유지
        } finally {
          if (cur(token)) uploading = false;
          if (again && cur(token)) window.triggerCloudSave();
        }
      };

      /**
       * 클라우드 데이터 사용: 백업한 이 기기 데이터가 그대로이고(opts.localRev) 클라우드 값이 사용자가 본 값과 같을 때만 교체한다.
       * 확인과 교체 사이에 await가 없어 그 사이 이 기기 저장이 끼어들 수 없다.
       */
      const resolveUseCloud = (ticket, opts) => {
        const d = AG.decideConflictResolution(resolveInput('use_cloud', ticket, opts));
        if (d !== 'proceed') return { ok: false, reason: d };
        const before = window.getAppDbRev();
        window.replaceAppDB(conflictInfo.cloudDb);
        if (window.getAppDbRev() === before) return { ok: false, reason: 'failed' }; // 메모리 DB를 바꾸지 못했다. 충돌 상태 유지
        const o = AG.conflictOutcome({ choice: 'use_cloud', result: 'applied', cloudHash: conflictInfo.cloudHash, baseHash });
        baseGen = conflictInfo.cloudGen == null ? baseGen : conflictInfo.cloudGen; // 클라우드 값을 채택했으니 그 세대가 기준이다
        applyOutcome(ticket.uid, o);
        setCloudState(o.cloudState, { lastError: null, lastSavedAt: new Date().toISOString() });
        window.rerenderAppPage(false);
        return { ok: true };
      };

      window.CPLASync = { getConflict, resolveKeepLocal, resolveUseCloud, retry: () => window.triggerCloudSave() };
    } catch(e) {
      console.error("Firebase init failed:", e);
      const envBlocked = !!(window.CPLAFirebaseEnv && window.CPLAFirebaseEnv.blocked);
      window.loginWithGoogle = () => alert(envBlocked ? "이 주소에서는 클라우드 연결이 차단되어 로그인할 수 없습니다. 로컬 모드로만 사용할 수 있습니다." : "로그인 오류: 환경 설정을 확인해주세요.");
      if (envBlocked) { try { const st = document.getElementById('auth-status'); if (st) st.textContent = '클라우드 연결 차단(미승인 주소)'; } catch (err) {} }
      window.logoutGoogle = () => {};
      window.triggerCloudSave = () => {};
      // 인증을 확인할 수 없으므로 기다리지 않고 로컬 모드로 연다(화면에 알림).
      if (typeof window.markAuthUnavailable === 'function') window.markAuthUnavailable();
    }
