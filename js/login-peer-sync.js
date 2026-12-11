/**
 * 尺寸面板 iframe（inffits.com）與智慧選物 iframe（ts-iframe-no-media）的登入同步。
 * 兩邊網域不同、各存各的登入；彈窗登入後憑證也不再寫到店家頁，所以由兩個 iframe 直接互傳：
 * 憑證只在對方問的時候、以對方網域為 targetOrigin 回給白名單網域的 iframe，店家頁收不到。
 *
 * 規則：較新的那次為準。一邊登入、另一邊沒登入（或登出得比較早）就跟著登入；
 * 使用者在一邊手動登出，另一邊也登出（token 過期等自動登出不算）。
 * 另外兩件只有面板做得到的事：
 * - 面板把目前商品頁網址給智慧選物當登入回跳網址（智慧選物自己只記得第一次的舊網址）
 * - 智慧選物開始整頁跳轉登入時面板記下 A/B 記號，回來登入完成時交給外層（src/login-ab.js），B 版因此會開試衣間
 *
 * 同一份檔案也放在 ts-iframe-no-media/js/login-peer-sync.js，兩邊要一起改。
 * 必須能當一般 <script> 執行（智慧選物不經打包）。
 */
(function () {
    if (window.__infLoginPeerSync) return;
    try {
        if (window.top === window) return;
    } catch (e) {}
    window.__infLoginPeerSync = true;

    var TAG = 'inf_login_peer';
    var PEER_ORIGINS = [
        /^https:\/\/(www\.)?inffits\.com$/,
        /^https:\/\/ts-iframe-no-media\.vercel\.app$/,
        /^https:\/\/ts-iframe-no-media-[a-z0-9-]+-meis-projects-cf7f7626\.vercel\.app$/
    ];
    var AT_KEY = 'inf_peer_login_at';
    var OUT_KEY = 'inf_peer_logout_at';
    var MARKER_KEY = 'inf_peer_login_ab_marker';
    var MARKER_MAX_AGE = 10 * 60 * 1000;
    var isPanel = /(^|\.)inffits\.com$/.test(location.hostname);
    var pageUrl = null;

    // 面板：infFITS-oauth.js 把 safeStorage 掛在 window。
    // 智慧選物：inf-g-login 整支包在函式裡拿不到 safeStorage，直接讀寫 localStorage 與它掛在 window 的記憶體備援（無痕模式用）
    function storage() {
        return window.__infSafeStorage || null;
    }
    function memory() {
        return window._inf_memory_storage || null;
    }
    function get(key) {
        try {
            var s = storage();
            if (s) return s.getItem(key);
            var m = memory();
            return (m && m[key]) || localStorage.getItem(key);
        } catch (e) {
            return null;
        }
    }
    function set(key, value) {
        var s = storage();
        if (s) {
            try { s.setItem(key, value); } catch (e) {}
            return;
        }
        var m = memory();
        if (m) m[key] = value;
        try { localStorage.setItem(key, value); } catch (e) {}
    }
    function del(key) {
        var s = storage();
        if (s) {
            try { s.removeItem(key); } catch (e) {}
            return;
        }
        var m = memory();
        if (m) delete m[key];
        try { localStorage.removeItem(key); } catch (e) {}
    }
    function parse(raw) {
        if (!raw) return null;
        var text = String(raw);
        if (text.length > 1 && text[0] === "'" && text[text.length - 1] === "'") text = text.slice(1, -1);
        try {
            var obj = JSON.parse(text);
            return obj && typeof obj === 'object' ? obj : null;
        } catch (e) {
            return null;
        }
    }

    /** at：這個帳號在這一邊開始登入的時間（第一次看到時記下，登出後清掉） */
    function readState() {
        var provider = get('inf_current_provider') === 'LINE' ? 'LINE' : 'Google';
        var p = provider === 'LINE' ? 'line' : 'google';
        var token = get('inf_' + p + '_access_token');
        var info = parse(get('inf_' + p + '_user_info'));
        var id = info && (info.sub || info.userId || info.user_id || info.id || info.email);
        if (token && id) {
            var user = provider + ':' + id;
            var rec = parse(get(AT_KEY));
            if (!rec || rec.user !== user || !rec.at) {
                rec = { user: user, at: Date.now() };
                set(AT_KEY, JSON.stringify(rec));
            }
            return { loggedIn: true, provider: provider, token: token, user: user, at: rec.at };
        }
        return { loggedIn: false, outAt: Number(get(OUT_KEY)) || 0 };
    }

    function allowed(origin) {
        for (var i = 0; i < PEER_ORIGINS.length; i++) {
            if (PEER_ORIGINS[i].test(origin)) return true;
        }
        return false;
    }
    function post(win, msg, origin) {
        msg[TAG] = 1;
        try { win.postMessage(msg, origin); } catch (e) {}
    }
    /** 不含憑證的訊息才廣播給店家頁上所有 iframe */
    function broadcast(kind) {
        var frames;
        try { frames = window.top.frames; } catch (e) { return; }
        for (var i = 0; i < frames.length; i++) {
            var w;
            try { w = frames[i]; } catch (e) { continue; }
            if (w && w !== window) post(w, { kind: kind }, '*');
        }
    }
    var helloTimer = null;
    function announce() {
        clearTimeout(helloTimer);
        helloTimer = setTimeout(function () { broadcast('hello'); }, 300);
    }

    // 智慧選物的 inf-g-login 會把登入憑證寫到店家頁（給同頁的舊版面板讀）。
    // 同頁是會互傳的面板時不需要，也不能寫：彈窗登入的設計是憑證不落在店家頁。
    // inf-g-login 是共用的正式版，不改它：把這個 iframe 的 window.parent 換成轉送物件，只擋這一種訊息
    var AUTH_KEY = /^inf_(google|line)_(access_token|user_info)$/;
    var panelPeerSeen = false;
    function guardParentWrites() {
        var real = window.parent;
        if (isPanel || !real || real === window || typeof Proxy !== 'function') return;
        var postMessage = function (msg) {
            if (panelPeerSeen && msg && msg.type === 'sync_localStorage' && msg.action === 'setItem' && AUTH_KEY.test(msg.key)) return;
            return real.postMessage.apply(real, arguments);
        };
        var shim = new Proxy({}, {
            // 跨網域時大多數屬性本來就會丟 SecurityError，照原樣丟
            get: function (target, prop) {
                if (prop === 'postMessage') return postMessage;
                var value = real[prop];
                return typeof value === 'function' ? value.bind(real) : value;
            }
        });
        try {
            Object.defineProperty(window, 'parent', { value: shim, configurable: true, writable: true });
        } catch (e) {}
    }
    guardParentWrites();

    function setReturnUrl(url) {
        try {
            var u = new URL(url);
            var clean = u.origin + u.pathname;
            if (get('oauth_return_url') !== clean) set('oauth_return_url', clean);
        } catch (e) {}
    }

    function adoptLogin(peer) {
        set(AT_KEY, JSON.stringify({ user: peer.user, at: peer.at }));
        del(OUT_KEY);
        // 和使用者自己按登入一樣清掉登出標記
        var s = storage();
        if (s && typeof s.clearLogoutFlag === 'function') {
            s.clearLogoutFlag();
        } else {
            del('inf_user_explicitly_logged_out');
            del('inf_logout_timestamp');
            window._infFITS_userLoggedOut = false;
            window._infFITS_logoutTimestamp = 0;
        }
        set('inf_current_provider', peer.provider);
        window.dispatchEvent(new MessageEvent('message', {
            data: {
                MsgHeader: 'OAuth_Login_Success',
                access_token: peer.token,
                provider: peer.provider,
                userInfo: null,
                timestamp: Date.now()
            }
        }));
    }
    var loggingOutForPeer = false;
    function adoptLogout() {
        var el = document.querySelector('inf-google-login');
        if (!el || typeof el.handleLogout !== 'function') return;
        loggingOutForPeer = true;
        try { el.handleLogout(); } finally { loggingOutForPeer = false; }
    }

    function apply(peer) {
        if (!peer) return;
        var me = readState();
        if (peer.loggedIn) {
            if (!peer.token || !peer.user) return;
            if (me.loggedIn && (me.user === peer.user || me.at >= peer.at)) return;
            if (!me.loggedIn && me.outAt > peer.at) return;
            adoptLogin(peer);
        } else if (me.loggedIn && peer.outAt > me.at) {
            adoptLogout();
        }
    }

    // ---- A/B 記號（只有面板）----
    function rememberMarker() {
        var v = window.__inffitsLoginAbVariant;
        if (!isPanel || (v !== 'A' && v !== 'B')) return;
        try {
            sessionStorage.setItem(MARKER_KEY, JSON.stringify({ marker: v + '.' + Date.now().toString(36) + '.0', t: Date.now() }));
        } catch (e) {}
    }
    function sendMarkerIfLoggedIn() {
        if (!isPanel) return;
        var rec;
        try { rec = parse(sessionStorage.getItem(MARKER_KEY)); } catch (e) { return; }
        if (!rec) return;
        if (!rec.marker || Date.now() - rec.t > MARKER_MAX_AGE) {
            try { sessionStorage.removeItem(MARKER_KEY); } catch (e) {}
            return;
        }
        if (!readState().loggedIn) return;
        try { sessionStorage.removeItem(MARKER_KEY); } catch (e) {}
        try {
            window.parent.postMessage({ source: 'inffits-login-ab-panel', type: 'login-return', marker: rec.marker }, '*');
        } catch (e) {}
    }

    window.addEventListener('message', function (event) {
        var d = event.data;
        // 外層送來商品頁網址（infFITS-oauth 也收這個訊息設 oauth_return_url）：這頁的網址到了，通知智慧選物來拿
        if (isPanel && event.source === window.parent && d && typeof d.url === 'string' && !d[TAG]) {
            // 登入回來時這個網址還帶著 token：只留網域與路徑
            try {
                var u = new URL(d.url);
                pageUrl = u.origin + u.pathname;
                announce();
            } catch (e) {}
            return;
        }
        if (!d || d[TAG] !== 1 || !event.source || event.source === window || !allowed(event.origin)) return;
        if (d.kind === 'hello') {
            post(event.source, { kind: 'ask' }, event.origin);
        } else if (d.kind === 'ask') {
            post(event.source, { kind: 'state', state: readState(), pageUrl: isPanel ? pageUrl : null }, event.origin);
        } else if (d.kind === 'state') {
            if (!isPanel && /(^|\.)inffits\.com$/.test(new URL(event.origin).hostname)) panelPeerSeen = true;
            if (!isPanel && typeof d.pageUrl === 'string') setReturnUrl(d.pageUrl);
            apply(d.state);
        } else if (d.kind === 'login-start' && isPanel) {
            rememberMarker();
        }
    });

    document.addEventListener('infFITS:loginSuccess', function () {
        sendMarkerIfLoggedIn();
        announce();
    });
    document.addEventListener('infFITS:logout', function () {
        del(AT_KEY);
        announce();
    });

    function hookComponent() {
        var C = window.customElements && customElements.get('inf-google-login');
        if (!C) {
            if (window.customElements) customElements.whenDefined('inf-google-login').then(hookComponent);
            return;
        }
        var proto = C.prototype;
        if (proto.__infLoginPeerHooked) return;
        proto.__infLoginPeerHooked = true;
        var login = proto.handleLogin;
        if (typeof login === 'function') {
            proto.handleLogin = function () {
                // 面板自己的彈窗登入會帶自己的記號，智慧選物留下的作廢
                if (isPanel) {
                    try { sessionStorage.removeItem(MARKER_KEY); } catch (e) {}
                }
                broadcast('login-start');
                return login.apply(this, arguments);
            };
        }
        var logout = proto.handleLogout;
        if (typeof logout === 'function') {
            proto.handleLogout = function () {
                // 只有使用者按的登出才讓另一邊跟著登出；token 失效的自動登出不算
                var ua = navigator.userActivation;
                if (!loggingOutForPeer && (!ua || ua.isActive)) set(OUT_KEY, String(Date.now()));
                return logout.apply(this, arguments);
            };
        }
    }
    hookComponent();

    // 開機：問對方的狀態，也請對方來問我
    broadcast('hello');
    broadcast('ask');
    sendMarkerIfLoggedIn();
})();
