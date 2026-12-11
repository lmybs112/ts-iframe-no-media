/**
 * 尺寸面板 iframe（inffits.com）與智慧選物 iframe（ts-iframe-no-media）的登入同步。
 * 兩邊網域不同、各存各的登入；彈窗登入後憑證也不再寫到店家頁，所以由兩個 iframe 直接互傳：
 * 憑證只在對方問的時候、以對方網域為 targetOrigin 回給白名單網域的 iframe，店家頁收不到。
 *
 * 規則：較新的那次為準。一邊登入、另一邊沒登入（或登出得比較早）就跟著登入；
 * 使用者在一邊手動登出，另一邊也登出（token 過期等自動登出不算）。
 * 另外兩件只有面板做得到的事：
 * - 面板把目前商品頁網址給智慧選物當登入回跳網址（智慧選物自己只記得第一次的舊網址）
 * - 智慧選物開始登入時面板記下 A/B 記號，登入完成時交給外層（src/login-ab.js），B 版因此會開試衣間
 * 同頁有新版面板時，智慧選物的登入改成和面板一樣開彈窗（token 不經過店家頁網址）；沒有時照原本整頁跳轉。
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
    /** 智慧選物：同頁面板（新版）的視窗與網域，以及它給的商品頁網址 */
    var panelPeer = null;
    var peerPageUrl = null;
    var peerVariant = null;
    // 和面板 infFITS-oauth.js 的彈窗登入用同一個回呼頁、同一把一次性金鑰的存放位置
    var POPUP_CALLBACK = 'https://ts-llm-chat-modal-git-feat-login-f834aa-meis-projects-cf7f7626.vercel.app/oauth-popup-done.html';
    var POPUP_RETURN_KEY = 'inf_popup_login_return_key';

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
        loginGaPending = null;
        set(AT_KEY, JSON.stringify({ user: peer.user, at: peer.at }));
        del(OUT_KEY);
        // 和使用者自己按登入一樣清掉登出標記
        clearLogoutFlag();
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
    /**
     * 跟著另一邊登出時不送會員 GA（member_logout 由使用者按登出的那一邊送過了）。
     * handleLogout 送 GA 前沒有 await，所以只在呼叫期間把 window.parent 換成會略過會員 GA 的轉送物件，呼叫完就還原
     */
    function withoutMemberGa(fn) {
        var desc = Object.getOwnPropertyDescriptor(window, 'parent');
        var real = window.parent;
        var quiet = new Proxy({}, {
            get: function (target, prop) {
                if (prop === 'postMessage') {
                    return function (msg) {
                        if (msg && msg.header === 'GA4Event' && msg.event_category === 'infFITS-member') return;
                        return real.postMessage.apply(real, arguments);
                    };
                }
                var value = real[prop];
                return typeof value === 'function' ? value.bind(real) : value;
            }
        });
        try {
            Object.defineProperty(window, 'parent', { value: quiet, configurable: true, writable: true });
        } catch (e) {
            return fn();
        }
        try {
            return fn();
        } finally {
            try {
                if (desc) Object.defineProperty(window, 'parent', desc);
            } catch (e) {}
        }
    }
    function adoptLogout() {
        var el = document.querySelector('inf-google-login');
        if (!el || typeof el.handleLogout !== 'function') return;
        loggingOutForPeer = true;
        try { withoutMemberGa(function () { el.handleLogout(); }); } finally { loggingOutForPeer = false; }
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
    // 存 localStorage：iPhone 用 LINE 登入會從 LINE App 回到新分頁，sessionStorage 帶不過去
    function rememberMarker() {
        var v = window.__inffitsLoginAbVariant;
        if (!isPanel || (v !== 'A' && v !== 'B')) return;
        try {
            localStorage.setItem(MARKER_KEY, JSON.stringify({ marker: v + '.' + Date.now().toString(36) + '.0', t: Date.now() }));
        } catch (e) {}
    }
    function dropMarker() {
        try { localStorage.removeItem(MARKER_KEY); } catch (e) {}
    }
    function sendMarkerIfLoggedIn() {
        if (!isPanel) return;
        var rec;
        try { rec = parse(localStorage.getItem(MARKER_KEY)); } catch (e) { return; }
        if (!rec) return;
        if (!rec.marker || Date.now() - rec.t > MARKER_MAX_AGE) {
            dropMarker();
            return;
        }
        if (!readState().loggedIn) return;
        dropMarker();
        try {
            window.parent.postMessage({ source: 'inffits-login-ab-panel', type: 'login-return', marker: rec.marker }, '*');
        } catch (e) {}
    }

    // ---- 智慧選物的彈窗登入 ----
    function b64url(bytes) {
        var bin = '';
        for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
    // 與 inf-g-login／面板相同的登入設定；state 是回呼頁，後端登入完會帶 token 轉到那裡
    function buildAuthUrl(provider, state) {
        if (provider === 'LINE') {
            // LINE 授權網址不能先編碼 redirect_uri 與 state（照 inf-g-login 的寫法）
            return 'https://access.line.me/oauth2/v2.1/authorize?response_type=code' +
                '&client_id=2008576354' +
                '&redirect_uri=https://api.inffits.com/inffits_account_register_and_retrieve_data/model' +
                '&state=' + state +
                '&scope=profile%20openid%20email&bot_prompt=normal';
        }
        var u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        u.searchParams.set('client_id', '265821704236-fkdt4rrvpmuhf442c7r2dfg16i71c6qg.apps.googleusercontent.com');
        u.searchParams.set('redirect_uri', 'https://api.inffits.com/inffits_account_register_and_retrieve_data/model');
        u.searchParams.set('response_type', 'code');
        u.searchParams.set('scope', 'openid profile email');
        u.searchParams.set('state', state);
        u.searchParams.set('access_type', 'offline');
        u.searchParams.set('prompt', 'consent');
        return u.toString();
    }
    // 和 inf-g-login／infFITS-oauth 的 sendMemberGA4Event 同格式，由店家頁的 GTM 腳本轉送 gtag
    function sendMemberGa(action, label) {
        try {
            window.parent.postMessage({
                header: 'GA4Event',
                measurement_id: String(window.__INFFITS_GA_MEASUREMENT_ID || ''),
                event_action: action,
                event_category: 'infFITS-member',
                event_label: label || 'Track/Member',
                value: 1
            }, '*');
        } catch (e) {}
    }
    // member_login_success 原本只在整頁跳轉回來的流程裡送，彈窗登入走 OAuth_Login_Success 不會送：
    // 由使用者按登入的那一邊在登入完成時補送；跟著同步登入的那一邊不送，免得一次登入記兩次
    var LOGIN_GA_MAX_AGE = 10 * 60 * 1000;
    var loginGaPending = null;
    function sendLoginSuccessGa() {
        var pending = loginGaPending;
        loginGaPending = null;
        if (!pending || Date.now() - pending.at > LOGIN_GA_MAX_AGE || window.__infFITS_memberLoginGaSent) return;
        window.__infFITS_memberLoginGaSent = true;
        sendMemberGa('member_login_success', pending.provider);
    }
    function clearLogoutFlag() {
        var s = storage();
        if (s && typeof s.clearLogoutFlag === 'function') {
            s.clearLogoutFlag();
            return;
        }
        del('inf_user_explicitly_logged_out');
        del('inf_logout_timestamp');
        window._infFITS_userLoggedOut = false;
        window._infFITS_logoutTimestamp = 0;
    }
    /**
     * 開彈窗登入，開成功回傳 true。和面板一樣先開回呼頁（?go=）再轉去登入頁；
     * 回呼頁網址帶一次性金鑰與商品頁（?x=）：iPhone 切到 LINE App 後回不到這個視窗時，回呼頁把 token 加密帶回商品頁，
     * 店家頁轉交給面板，所以金鑰交給面板保管
     */
    function pickerPopupLogin(provider) {
        if (isPanel || !panelPeer || !peerPageUrl || !window.crypto || !crypto.subtle || !crypto.getRandomValues) return false;
        var key = b64url(crypto.getRandomValues(new Uint8Array(32)));
        // 回跳網址一定要有 ?：Guten 的載入程式遇到「商品網址#…」不會載入面板，密文就沒人接。
        // 和面板一樣帶 inf_ab（外層 src/login-ab.js 讀取後移除），無痕模式從新分頁回來也知道是哪一版
        var returnUrl = peerPageUrl + (peerVariant
            ? '?inf_ab=' + peerVariant + '.' + Date.now().toString(36) + '.0'
            : '?inf_login=popup');
        var state = POPUP_CALLBACK + '?x=' + key + '.' + b64url(new TextEncoder().encode(returnUrl));
        var start = POPUP_CALLBACK + '?go=' + encodeURIComponent(buildAuthUrl(provider, state)) + '&m=' + key.slice(0, 16);
        var w = 480, h = 640;
        var left = Math.max(0, (screen.width - w) / 2);
        var top = Math.max(0, (screen.height - h) / 2);
        var popup = window.open(start, 'inffits_login', 'width=' + w + ',height=' + h + ',left=' + left + ',top=' + top);
        if (!popup) return false;
        post(panelPeer.win, { kind: 'popup-key', key: key }, panelPeer.origin);
        sendMemberGa(provider === 'LINE' ? 'member_login_click_line' : 'member_login_click_google', provider);
        clearLogoutFlag();
        set('inf_current_provider', provider);
        return true;
    }
    var popupLoginOwner = null;
    // 選 Google／LINE 的選單在原地登入後還開著（整頁跳轉時會被重新載入洗掉）：照面板的做法收起，不呼叫 closeModal（會多送一筆關閉選單的分析事件）
    function closeLoginMenu() {
        var owner = popupLoginOwner;
        popupLoginOwner = null;
        try {
            if (owner && owner.config && owner.config.modalContainerId) {
                if (typeof owner.hideModalInContainer === 'function') owner.hideModalInContainer();
            } else if (owner && owner.modalElement && owner.modalElement.classList.contains('modal--visible')) {
                owner.modalElement.classList.remove('modal--visible');
            }
        } catch (e) {}
    }
    var popupTokenHandled = null;
    window.addEventListener('message', function (event) {
        var d = event.data;
        if (isPanel || !d || d.type !== 'inf_popup_login' || typeof d.access_token !== 'string' || !d.access_token) return;
        if (event.origin !== new URL(POPUP_CALLBACK).origin || popupTokenHandled === d.access_token) return;
        popupTokenHandled = d.access_token;
        var provider = d.provider === 'LINE' ? 'LINE' : 'Google';
        closeLoginMenu();
        set('inf_current_provider', provider);
        window.dispatchEvent(new MessageEvent('message', {
            data: { MsgHeader: 'OAuth_Login_Success', access_token: d.access_token, provider: provider, userInfo: null, timestamp: Date.now() }
        }));
    });

    window.addEventListener('message', function (event) {
        var d = event.data;
        // 外層送來商品頁網址（infFITS-oauth 也收這個訊息設 oauth_return_url）：這頁的網址到了，通知智慧選物來拿
        // 加密備援帶回來的商品頁網址已有 inf_ab 記號，外層會自己處理：面板存的記號作廢，免得記兩次登入成功
        if (isPanel && event.source === window.parent && d && d.MsgHeader === 'Inf_Popup_Login_Return') {
            dropMarker();
            return;
        }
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
            post(event.source, {
                kind: 'state',
                state: readState(),
                pageUrl: isPanel ? pageUrl : null,
                variant: isPanel ? (window.__inffitsLoginAbVariant || null) : null
            }, event.origin);
        } else if (d.kind === 'state') {
            if (!isPanel && /(^|\.)inffits\.com$/.test(new URL(event.origin).hostname)) {
                panelPeerSeen = true;
                panelPeer = { win: event.source, origin: event.origin };
                if (typeof d.pageUrl === 'string') {
                    peerPageUrl = d.pageUrl;
                    setReturnUrl(d.pageUrl);
                }
                peerVariant = d.variant === 'A' || d.variant === 'B' ? d.variant : null;
            }
            apply(d.state);
        } else if (d.kind === 'login-start' && isPanel) {
            rememberMarker();
        } else if (d.kind === 'popup-key' && isPanel && /^[A-Za-z0-9_-]{43}$/.test(d.key || '')) {
            // 面板的 Inf_Popup_Login_Return 用這把金鑰解開店家頁轉交的密文（infFITS-oauth.js readPopupReturnKey）
            try { localStorage.setItem(POPUP_RETURN_KEY, JSON.stringify({ k: d.key, at: Date.now() })); } catch (e) {}
        }
    });

    document.addEventListener('infFITS:loginSuccess', function () {
        if (readState().loggedIn) sendLoginSuccessGa();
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
            proto.handleLogin = function (provider) {
                loginGaPending = { provider: provider === 'LINE' ? 'LINE' : 'Google', at: Date.now() };
                // 面板自己的彈窗登入會帶自己的記號，智慧選物留下的作廢
                if (isPanel) dropMarker();
                broadcast('login-start');
                if (!isPanel && pickerPopupLogin(provider === 'LINE' ? 'LINE' : 'Google')) {
                    popupLoginOwner = this;
                    return Promise.resolve();
                }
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
