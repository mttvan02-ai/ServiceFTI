/* =========================================================================
 *  app.js — controller. Wires the API client to the UI layer.
 *  No HTTP details, no DOM helpers — just orchestration.
 * ========================================================================= */
(function () {
  'use strict';

  // Default to same-origin so this works whether the SPA is served by the
  // Spring Boot backend (production) or a separate dev server (set
  // window.AUTODATA_API_BASE in that case).
  const API_BASE = (window.AUTODATA_API_BASE != null)
      ? window.AUTODATA_API_BASE
      : window.location.origin;
  const api = new window.AutoDataApi.ApiClient({ baseUrl: API_BASE });
  const UI  = window.AutoDataUI;

  // Mounted in index.html footer for visibility.
  const apiBaseLabel = document.getElementById('api-base');
  if (apiBaseLabel) apiBaseLabel.textContent = API_BASE || '(same origin)';

  const MASTER_TYPE = 'full-flow';
  const API_GEN_TYPE = 'opportunity.api';

  /* ---------- state ---------- */
  const state = {
    masterMeta: null,
    apiMeta: null,
    servicesConfig: null,
    generators: null,
  };

  const handlers = {
    /** Card "Generate" click. */
    async onGenerate(meta, values, card) {
      card._setBusy(true);
      try {
        const resp = await api.generate(meta.type, values);
        card._setResult(resp.result, null);
        const suffix = values.stopAfter ? ` (stopped after ${values.stopAfter})` : '';
        UI.toast('success', `${meta.displayName} ✓${suffix}`);

        // opportunity.api: optionally chain Đánh giá (always, if ticked) and
        // Phê duyệt (only if ticked AND revenue >= 300tr, per BR03) right
        // after a successful creation — see mountAutoFlowCheckboxes().
        if (meta.type === API_GEN_TYPE) {
          const code = resp.result && resp.result.data && resp.result.data.opportunityCode;
          if (code) await runPostCreateFlow(card, values, code);
        }
      } catch (err) {
        card._setResult(null, err);
        UI.toast('error', `${meta.displayName} failed: ${err.message || err}`);
      } finally {
        card._setBusy(false);
      }
    },
  };

  const DEFAULT_OTP_PASSWORD = 'ISC22QC';

  /* ---------- random test-data helpers (user request 2026-09-03: pre-fill
     the Ivoice card's contact/IP/date fields so there's nothing left to
     type by hand) ---------- */
  const RAND_GIVEN_NAMES = ['An', 'Binh', 'Chi', 'Dung', 'Giang', 'Hoa', 'Khang', 'Linh', 'Minh', 'Nam', 'Phuc', 'Quyen', 'Thao', 'Tuan', 'Yen'];
  const RAND_SURNAMES = ['Nguyen', 'Tran', 'Le', 'Pham', 'Hoang', 'Vu', 'Dang', 'Bui', 'Do', 'Ngo'];
  function randVnName() {
    // No digits — same person-name validation pattern documented for the
    // BMS/CM contact fields (digits get 400'd), so keep it letters-only.
    const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
    return `${pick(RAND_SURNAMES)} Van ${pick(RAND_GIVEN_NAMES)}`;
  }
  function randVnPhone() {
    return '09' + String(Math.floor(10000000 + Math.random() * 89999999));
  }
  function randEmail(nameHint) {
    const slug = (nameHint || 'qa').toLowerCase().replace(/[^a-z0-9]+/g, '') + Math.floor(Math.random() * 9999);
    return `${slug}@example-test.vn`;
  }
  function randHouseNumber() {
    return String(1 + Math.floor(Math.random() * 300));
  }
  function randIp() {
    const octet = () => Math.floor(Math.random() * 254) + 1;
    return `10.${octet()}.${octet()}.${octet()}`;
  }
  function todayMMDDYYYY() {
    const d = new Date();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${mm}/${dd}/${d.getFullYear()}`;
  }

  /** Decodes a JWT's payload (no signature check — this is a client-side UX convenience, not a security boundary). Returns null on any parse failure. */
  function decodeJwt(token) {
    try {
      const payload = token.split('.')[1];
      const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
      const json = decodeURIComponent(
        atob(base64).split('').map((c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join('')
      );
      return JSON.parse(json);
    } catch {
      return null;
    }
  }

  /** JWT claims here use full schema-URI keys (e.g. ".../identity/claims/role") — match by suffix instead of exact key. */
  function jwtClaim(payload, shortName) {
    if (!payload) return null;
    if (payload[shortName] !== undefined) return payload[shortName];
    const lower = shortName.toLowerCase();
    for (const k of Object.keys(payload)) {
      if (k.toLowerCase().endsWith(lower)) return payload[k];
    }
    return null;
  }

  // Cả ivoice.create-registration-detail (InsertRegistrationIframe) và
  // bms.insert-registration (InsertRegistration) trả HTTP 200 ngay cả khi
  // THẤT BẠI ở tầng nghiệp vụ — lỗi thật nằm trong body JSON, không phải
  // status code. User report 2026-09-07: UI từng hiện nhầm ✓ cho case này.
  // 2 hình dạng lỗi đã quan sát được sống:
  //   IVOICE: {"code": 400, "data": "Tạo PĐK không thành công"}
  //   BMS:    {"data": null, "status": "NotOk", "code": 401, "message": "..."}
  function looksLikeFailureResponse(response) {
    if (!response || typeof response !== 'object') return false;
    if (response.status === 'NotOk') return true;
    if (typeof response.code === 'number' && response.code >= 400) return true;
    return false;
  }
  function responseFailureMessage(response) {
    if (!response) return '';
    return response.message || response.data || '';
  }

  /** Same short-username -> login-email normalization as amEmail() in mountOpportunityPickers. */
  function toLoginEmail(username) {
    const v = (username || '').trim();
    if (!v) return null;
    return v.includes('@') ? v : v + '@fpt.com';
  }

  // Per-tab token cache, keyed by login email — decoded a real token live
  // 2026-08-25 and confirmed the BMS-issued JWT is valid ~63 minutes from
  // login; TTL here is kept well under that (50 min) as a safety margin
  // (clock drift, network latency) so a fresh Selenium login (~10-15s) only
  // happens once per account per ~50 min instead of on every single
  // create→evaluate/approve run. Cleared on page reload (in-memory only —
  // not worth persisting across reloads given the short TTL).
  const TOKEN_CACHE_TTL_MS = 30 * 60 * 1000; // 30 phút — JWT BMS có TTL ~60 phút, giữ 30 để có margin
  const tokenCache = new Map(); // email -> { token, fetchedAt }
  // user 2026-12-11: token BMS / SM / new-CM giữ 1 TIẾNG và lưu localStorage (tải lại trang không phải đăng nhập lại
  // → tránh SSO khoá vì đăng nhập dồn dập). Token tự hết hạn sớm hơn (claim exp của JWT) thì bỏ trước 2 phút.
  const PERSIST_TOKEN_TTL_MS = 60 * 60 * 1000;
  const TOKEN_LS_KEY = 'autodata.tokens.v1';
  function jwtExpMs(t) {
    try { const p = JSON.parse(atob(String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); return p.exp ? p.exp * 1000 : null; }
    catch { return null; }
  }
  function tokenStillValid(c) {
    if (!c || !c.token || Date.now() - c.fetchedAt >= PERSIST_TOKEN_TTL_MS) return false;
    const exp = jwtExpMs(c.token);
    return !exp || Date.now() < exp - 2 * 60 * 1000;
  }
  function lsTokens() { try { return JSON.parse(localStorage.getItem(TOKEN_LS_KEY) || '{}'); } catch { return {}; } }
  function persistedTokenGet(map, kind, email) {
    const key = String(email || '').toLowerCase();
    let c = map.get(key);
    if (!c) { c = lsTokens()[kind + '|' + key] || null; if (c) map.set(key, c); }
    return tokenStillValid(c) ? c : null;
  }
  function persistedTokenSet(map, kind, email, token) {
    const key = String(email || '').toLowerCase();
    const v = { token, fetchedAt: Date.now() };
    map.set(key, v);
    try {
      const all = lsTokens();
      all[kind + '|' + key] = v;
      Object.keys(all).forEach((k) => { if (!tokenStillValid(all[k])) delete all[k]; });
      localStorage.setItem(TOKEN_LS_KEY, JSON.stringify(all));
    } catch { /* localStorage đầy/bị chặn → chỉ giữ trong bộ nhớ */ }
  }

  async function getCachedOrFreshToken(email, { forceRefresh = false } = {}) {
    const cached = forceRefresh ? null : persistedTokenGet(tokenCache, 'bms', email);
    if (cached) return { token: cached.token, cached: true };
    tokenCache.delete(String(email || '').toLowerCase()); // invalidate trước khi lấy mới
    if (forceRefresh) { try { const all = lsTokens(); delete all['bms|' + String(email || '').toLowerCase()]; localStorage.setItem(TOKEN_LS_KEY, JSON.stringify(all)); } catch { /* bỏ qua */ } }
    // gộp các yêu cầu đồng thời cùng tài khoản (đăng nhập Selenium ~10–16s, không chạy trùng)
    if (!forceRefresh && tokenInflight.has(email)) return tokenInflight.get(email);
    const p = (async () => {
      const resp = await api.generate('auth.get-token-api', { username: email, password: DEFAULT_OTP_PASSWORD });
      const token = resp.result.data.accessToken;
      persistedTokenSet(tokenCache, 'bms', email, token);
      return { token, cached: false };
    })().finally(() => tokenInflight.delete(email));
    tokenInflight.set(email, p);
    return p;
  }
  const tokenInflight = new Map();

  // Separate cache — the CM app issues a completely different JWT (extra
  // TICKET/DVC/DPC claims) via auth.get-cm-token, not interchangeable with
  // the bms-service one above. See GetCmTokenGenerator.java / memory/api-contracts.md.
  const cmTokenCache = new Map(); // email -> { token, fetchedAt }

  async function getCachedOrFreshCmToken(email) {
    const cached = cmTokenCache.get(email);
    if (cached && (Date.now() - cached.fetchedAt) < TOKEN_CACHE_TTL_MS) {
      return { token: cached.token, cached: true };
    }
    const resp = await api.generate('auth.get-cm-token-api', { username: email, password: DEFAULT_OTP_PASSWORD });
    const token = resp.result.data.cmToken;
    cmTokenCache.set(email, { token, fetchedAt: Date.now() });
    return { token, cached: false };
  }

  /**
   * Runs after a successful opportunity.api creation. Reads the two
   * autoflow checkboxes (see mountAutoFlowCheckboxes) and, if ticked, calls
   * the evaluation.evaluate / evaluation.approve generators (added
   * 2026-08-25, see memory/api-contracts.md "Evaluate"/"Approve Opportunity").
   *
   * Each step logs in as its OWN role — reusing the creator's (Sale/AM)
   * token for evaluate/approve would let one account silently perform every
   * step, which doesn't match real BMS role separation (Sale tạo → TPP đánh
   * giá → BGĐ phê duyệt) and defeats the point of testing role-gated
   * actions. So: TPP đánh giá logs in as the FIRST person picked in the
   * "TPP đánh giá" chip list (tppCanApproval), BGĐ phê duyệt logs in as the
   * first person picked in "BGĐ phê duyệt" (usersCanApproval) — both via a
   * fresh auth.get-token call, same OTP-bypass password as the "Lấy Token"
   * button. Approve is skipped (not an error) when revenue is below the
   * 300tr BR03 threshold, or when evaluate was requested but failed.
   */
  async function runPostCreateFlow(card, values, opportunityCode) {
    const evalCb = card.querySelector('[data-autoflow="evaluate"]');
    const apprCb = card.querySelector('[data-autoflow="approve"]');
    const noteCb = card.querySelector('[data-autoflow="stage-note"]');
    const quoteCb = card.querySelector('[data-autoflow="quotation"]');
    const wantEvaluate = !!(evalCb && evalCb.checked);
    const wantApprove = !!(apprCb && apprCb.checked);
    const wantNote = !!(noteCb && noteCb.checked);
    const wantQuote = !!(quoteCb && quoteCb.checked);
    if (!wantEvaluate && !wantApprove && !wantNote && !wantQuote) return;

    const panel = card.querySelector('.gen-result');
    if (!panel) return;
    const status = UI.h('div', { class: 'autoflow-status' });
    panel.appendChild(status);

    const addLine = () => {
      const line = UI.h('div', { class: 'autoflow-line' }, '');
      status.appendChild(line);
      return line;
    };

    const revenue = Number(String(values.expectedRevenue || '0').replace(/[^\d]/g, '')) || 0;

    /** Logs in as `username` (role-specific account) and returns its bearer token (cached, see getCachedOrFreshToken), or null + a line update on failure. */
    async function loginAs(username, roleLabel, line) {
      const email = toLoginEmail(username);
      if (!email) {
        line.textContent = `✗ Chưa chọn ${roleLabel} — không có tài khoản để đăng nhập`;
        line.classList.add('is-error');
        return null;
      }
      line.textContent = `⏳ Đăng nhập ${roleLabel} (${email})…`;
      try {
        const { token, cached } = await getCachedOrFreshToken(email);
        if (cached) line.textContent = `✓ Dùng lại token ${roleLabel} (${email}, còn hạn)`;
        return token;
      } catch (err) {
        line.textContent = `✗ Đăng nhập ${roleLabel} lỗi: ` + (err.message || err);
        line.classList.add('is-error');
        return null;
      }
    }

    // BMS workflow mới (2026-10): BGĐ phải duyệt tạo cơ hội TRƯỚC khi TPP đánh giá.
    // Thiếu bước này → GET /evaluation-opportunities/criteria trả 403.
    const bgdUsername = (values.usersCanApproval || '').split(',')[0];
    let bgdToken = null;
    if (wantEvaluate || wantApprove) {
      const bgdLoginLine = addLine();
      bgdToken = await loginAs(bgdUsername, 'BGĐ', bgdLoginLine);
      if (bgdToken) {
        bgdLoginLine.textContent = '✓ Token BGĐ (' + toLoginEmail(bgdUsername) + ')';
        const approveLine = addLine();
        approveLine.textContent = '⏳ BGĐ duyệt tạo cơ hội…';
        try {
          await api.generate('opportunity.approve-new', { bearerToken: bgdToken, opportunityId: opportunityCode });
          approveLine.textContent = '✓ BGĐ duyệt tạo cơ hội xong';
        } catch (err) {
          approveLine.textContent = '⚠ Duyệt tạo cơ hội lỗi (có thể đã duyệt): ' + (err.message || err);
        }
      }
    }

    let evaluated = false;
    if (wantEvaluate) {
      const line = addLine();
      const tppUsername = (values.tppCanApproval || '').split(',')[0];
      const tppToken = await loginAs(tppUsername, 'TPP', line);
      if (tppToken) {
        line.textContent = '⏳ Đang đánh giá (TPP)…';
        try {
          await api.generate('evaluation.evaluate', { bearerToken: tppToken, opportunityId: opportunityCode });
          line.textContent = '✓ Đánh giá thành công (TPP: ' + toLoginEmail(tppUsername) + ')';
          evaluated = true;
        } catch (err) {
          line.textContent = '✗ Đánh giá lỗi: ' + (err.message || err);
          line.classList.add('is-error');
        }
      }
    }

    if (wantApprove) {
      const line = addLine();
      if (wantEvaluate && !evaluated) {
        line.textContent = '— Bỏ qua Phê duyệt đánh giá (đánh giá thất bại)';
        line.classList.add('is-error');
      } else if (bgdToken) {
        line.textContent = '⏳ BGĐ duyệt đánh giá…';
        try {
          await api.generate('evaluation.approve', { bearerToken: bgdToken, opportunityId: opportunityCode });
          line.textContent = '✓ Duyệt đánh giá thành công (BGĐ: ' + toLoginEmail(bgdUsername) + ')';
        } catch (err) {
          line.textContent = '✗ Duyệt đánh giá lỗi: ' + (err.message || err);
          line.classList.add('is-error');
        }
      }
    }

    if (wantNote) {
      const line = addLine();
      const noteText = card.querySelector('[data-autoflow="stage-note-text"]');
      const note = (noteText && noteText.value.trim()) || 'Chuyển giai đoạn tự động qua tool';
      line.textContent = '⏳ Đang chuyển giai đoạn Vòng đời cơ hội…';
      try {
        // opportunity.stage-advance actually transitions the opportunity through its
        // remaining stages (real "Chuyển giai đoạn" calls, progress -> 100%) — switched
        // from the note-only opportunity.stage-note after the user pointed out entering
        // a note alone didn't actually move the stage forward (2026-08-25).
        const resp = await api.generate('opportunity.stage-advance', {
          bearerToken: values.bearerToken, opportunityId: opportunityCode, note,
        });
        line.textContent = `✓ Đã chuyển ${resp.result.data.stagesAdvanced} giai đoạn`;
      } catch (err) {
        line.textContent = '✗ Chuyển giai đoạn lỗi: ' + (err.message || err);
        line.classList.add('is-error');
      }
    }

    if (wantQuote) {
      const line = addLine();
      const priceInput = card.querySelector('[data-autoflow="quotation-price"]');
      const pricePerService = (priceInput && priceInput.value.trim()) || '1';
      line.textContent = '⏳ Đang tạo báo giá…';
      try {
        const resp = await api.generate('opportunity.quotation', {
          bearerToken: values.bearerToken, opportunityId: opportunityCode, pricePerService,
        });
        line.textContent = `✓ Đã tạo báo giá ${resp.result.data.servicesCount} dịch vụ (tổng ${resp.result.data.totalValue} VND)`;
      } catch (err) {
        line.textContent = '✗ Tạo báo giá lỗi: ' + (err.message || err);
        line.classList.add('is-error');
      }
    }
  }

  /* ---------- rendering ---------- */
  function renderMaster() {
       const host = document.getElementById('catalog');
       host.innerHTML = '';

       // Master Flow (old Selenium multi-step pipeline card) hidden per user
       // request 2026-08-26 — the direct-API opportunity.api card + its
       // auto-flow checkboxes below fully replace it, faster and less flaky.
       // state.masterMeta is still fetched/kept (harmless) in case it's ever
       // needed again; just not rendered.

       // Direct-API generator (no Selenium) — paste a bearer token, one HTTP
       // call, done. Rendered generically from its ParamSpec catalog (same
       // renderer the old multi-card catalog used) so the token field is
       // just a normal PASSWORD param, nothing hardcoded here.
       if (state.apiMeta) {
         const apiWrapper = document.createElement('div');
         apiWrapper.className = 'master-grid';
         apiWrapper.style.marginTop = '2rem';
         const apiCard = UI.renderCard(state.apiMeta, handlers);
         apiWrapper.appendChild(apiCard);
         host.appendChild(apiWrapper);
         mountOpportunityPickers(apiCard);
       }

       // Standalone card — NOT tied to opportunity.api's create flow, since
       // it operates on a registration that already exists (see the create
       // card below for the step that makes one); this card only covers the
       // two APPROVE steps on whatever regCode the user already has sitting
       // in "chờ duyệt HĐ/PL".
       const hdplWrapper = document.createElement('div');
       hdplWrapper.className = 'master-grid';
       hdplWrapper.style.marginTop = '1.5rem';
       hdplWrapper.appendChild(mountHdPlApprovalCard());
       host.appendChild(hdplWrapper);
     }

  // "Ivoice" — the create-detail step for "Đấu số thoại" services, on its
  // own page (user request 2026-09-03: a nav-bar link, not another card
  // stacked on the home page). Reverse-engineered 2026-09-03 from a real
  // captured InsertRegistrationIframe request. 4 sub-loại per the same
  // request: Điện thoại cố định / 1800 / 1900 / CSKH — only Điện thoại cố
  // định has a captured payload so far, the other 3 render as "chưa hỗ
  // trợ" until their own InsertRegistrationIframe body is captured the
  // same way. Mounted once (not on every renderMaster() call).
  function renderIvoicePage() {
    const ivoiceHost = document.getElementById('ivoice-page-host');
    if (!ivoiceHost || ivoiceHost.childElementCount > 0) return; // already mounted
    const wrapper = document.createElement('div');
    wrapper.className = 'master-grid';
    // 1 card, 1 form duy nhất (user request 2026-09-07: "bên dưới điền
    // luôn trong 1 form luôn chứ vậy chi cho lằng nhằng" — trước đó tách
    // riêng 1 card "Xác định yêu cầu" + 1 card "Thêm chi tiết", không còn
    // cần thiết từ khi phần hành động chỉ còn 1 nút).
    wrapper.appendChild(mountIvoiceCard());
    ivoiceHost.appendChild(wrapper);
  }

  // Trang SM (#sm-page-host): tái dùng card ivoice nhưng lọc chỉ hiện dịch vụ SM
  // (OnCallCX... nhóm Tổng đài). Cùng infra lookup cơ hội + SM token.
  function renderSmPage() {
    const smHost = document.getElementById('sm-page-host');
    if (!smHost || smHost.childElementCount > 0) return; // already mounted
    const wrapper = document.createElement('div');
    wrapper.className = 'master-grid';
    wrapper.appendChild(mountIvoiceCard({ pageKind: 'sm' }));
    smHost.appendChild(wrapper);
  }

  // Trang LL (#ll-page-host): render generic (UI.renderCard từ ParamSpec) mọi
  // generator category "LL" (impl/service/ll/). Chưa có card tay riêng vì LL
  // chưa capture payload tạo YCHD — xem memory/api-contracts.md §LL.
  function renderLlPage() {
    const llHost = document.getElementById('ll-page-host');
    if (!llHost || llHost.childElementCount > 0 || !state.generators) return;
    const wrapper = document.createElement('div');
    wrapper.className = 'master-grid';
    wrapper.appendChild(mountIvoiceCard({ pageKind: 'll' }));
    llHost.appendChild(wrapper);
    // Công cụ dò API LL (ll.api-probe...) — render generic bên dưới card chính.
    // User chốt 2026-12-04: tạm ẩn cho người dùng đỡ rối; dev mở lại bằng /ll?tools=1.
    const showLlTools = new URLSearchParams(location.search).get('tools') === '1';
    const llGens = showLlTools ? state.generators.filter((g) => g.category === 'LL') : [];
    if (llGens.length) {
      const tools = document.createElement('div');
      tools.className = 'master-grid';
      tools.style.marginTop = '1.5rem';
      llGens.forEach((g) => tools.appendChild(UI.renderCard(g, handlers)));
      llHost.appendChild(tools);
    }
  }

  // ───────────────────────────────────────────────────────────────────────────────────────────────
  // Trang IDC (#idc-page-host) — nhóm "Trung tâm dữ liệu" (serviceGroup 8000). Làm trước Colocation (8002).
  //   Chỉ có bước tạo YCHD/PL (cơ hội tạo/duyệt/chuyển giai đoạn làm trước): "Thêm chi tiết" (form tool IDC V3/BMS/Add Type=TK, lấy Location/Data Center qua API IDC)
  //           → gửi YC tạo HĐ/PL (BMS) → BGĐ duyệt → CM tạo HĐ/PL (giống Bước 4 của LL).
  // Luồng + API đã chạy thật 2026-12-09 (CH00087015 → HNDC01149 / HNDC01149-001), xem memory/api-contracts.md §IDC.
  // ───────────────────────────────────────────────────────────────────────────────────────────────
  const IDC_GROUP = '8000';
  const IDC_COLOCATION = '8002';
  const IDC_SERVICE_OPTIONS = [['8002', 'Colocation'], ['8001', 'Dedicated'], ['8003', 'Rack'], ['8004', 'X-Connect'], ['8005', 'CDN']];
  const IDC_DEDICATED = '8001';
  const IDC_SUPPORTED = new Set([IDC_COLOCATION, IDC_DEDICATED]);
  const idcTokenCache = new Map(); // email -> { token, fetchedAt }
  // Backend giữ 1 TGT duy nhất → các lần đăng nhập IDC chồng nhau làm mất ticket ("Không lấy được CAS ticket cho IDC").
  // Nên: gộp các yêu cầu cùng tài khoản đang chạy (in-flight) và xếp hàng lần lượt giữa các tài khoản.
  const idcTokenInflight = new Map(); // email -> Promise<token>
  let idcTokenQueue = Promise.resolve();
  function getCachedOrFreshIdcToken(email) {
    const cached = idcTokenCache.get(email);
    if (cached && (Date.now() - cached.fetchedAt) < TOKEN_CACHE_TTL_MS) return Promise.resolve(cached.token);
    if (idcTokenInflight.has(email)) return idcTokenInflight.get(email);
    const job = idcTokenQueue.catch(() => {}).then(async () => {
      // IDC SSO dùng TGT của phiên BMS → seed TGT trước, rồi lấy token IDC; thử lại khi CAS chưa sẵn sàng.
      try { await getCachedOrFreshToken(email, { forceRefresh: true }); } catch { /* thử tiếp bên dưới */ }
      let resp;
      for (let attempt = 1; ; attempt++) {
        try { resp = await api.generate('auth.get-idc-token-api', { username: email, password: DEFAULT_OTP_PASSWORD }); break; }
        catch (e) {
          if (attempt >= 4) throw e;
          await new Promise((r) => setTimeout(r, 2000));
          try { await getCachedOrFreshToken(email, { forceRefresh: true }); } catch { /* thử tiếp */ }
        }
      }
      const token = resp.result.data.accessToken;
      idcTokenCache.set(email, { token, fetchedAt: Date.now() });
      return token;
    }).finally(() => { idcTokenInflight.delete(email); });
    idcTokenQueue = job;
    idcTokenInflight.set(email, job);
    return job;
  }

  function renderIdcPage() {
    const host = document.getElementById('idc-page-host');
    if (!host || host.childElementCount > 0) return;
    const field = (labelText, input, hint) => UI.h('label', { class: 'd-block' },
      UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, labelText), hint ? UI.h('span', { class: 'hint' }, hint) : null),
      input);
    const opt = (v, label) => UI.h('option', { value: String(v) }, label);
    const inp = (value, extra) => UI.h('input', { class: 'app-input', type: 'text', value: value == null ? '' : String(value), ...(extra || {}) });
    const num = (value, extra) => UI.h('input', { class: 'app-input', type: 'number', value: String(value), ...(extra || {}) });
    const sel = (opts, value) => { const s = UI.h('select', { class: 'app-select' }, ...opts.map(([v, l]) => opt(v, l))); if (value != null) s.value = String(value); return s; };
    const fmtVnd = (n) => Number(n || 0).toLocaleString('vi-VN');
    const lineOf = (box) => (msg, isErr) => box.appendChild(UI.h('div', { class: 'autoflow-line' + (isErr ? ' is-error' : '') }, msg));
    const today = new Date();
    const iso = (d) => d.toISOString().slice(0, 10);
    const plusDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d; };

    const s1 = { sale: { value: 'thitlh' } }; // sale mặc định khi chưa tra cứu cơ hội (tạo cơ hội làm tay trên BMS)

    // ═════════════ BƯỚC 2 — TẠO YCHD/PL ═════════════
    // Bảng dòng RAM / HDD của Dedicated: mỗi dòng name*, storgageCapacity*, unit* (B/KB/MB/GB/TB), quantity* — type 1 = RAM, 2 = HDD.
    const SPEC_UNITS = [['1', 'B'], ['2', 'KB'], ['3', 'MB'], ['4', 'GB'], ['5', 'TB']];
    const specRows = (type, label) => {
      const box = UI.h('div', null);
      const rows = [];
      const api_ = {
        el: box, type,
        add(r0) {
          const r = r0 || {};
          const unitIdx = SPEC_UNITS.find(([, l]) => l === r.unit);
          const row = {
            id: r.id ?? 0,
            name: inp(r.name ?? ''), cap: num(r.storgageCapacity ?? 1, { min: 1 }),
            unit: sel(SPEC_UNITS, unitIdx ? unitIdx[0] : '4'), qty: num(r.quantity ?? 1, { min: 1, max: 99999 }),
          };
          const del = UI.h('button', { class: 'btn-generate', type: 'button', style: 'padding:4px 10px', onclick: () => { rows.splice(rows.indexOf(row), 1); row.el.remove(); } }, '✕');
          row.el = UI.h('div', { class: 'field-grid', style: 'grid-template-columns:2fr 1fr 1fr 1fr auto;align-items:end;margin-bottom:6px' },
            field(label + ' *', row.name), field('Dung lượng *', row.cap), field('Đơn vị *', row.unit), field('Số lượng *', row.qty), del);
          rows.push(row); box.appendChild(row.el);
        },
        clear() { rows.splice(0).forEach((x) => x.el.remove()); },
        get() {
          return rows.map((x) => ({ id: x.id, name: x.name.value.trim(), storgageCapacity: Number(x.cap.value), unit: SPEC_UNITS.find(([v]) => v === x.unit.value)[1], quantity: Number(x.qty.value), type }));
        },
        valid() { return rows.every((x) => x.name.value.trim() && Number(x.cap.value) >= 1 && Number(x.qty.value) >= 1); },
      };
      return api_;
    };
    const s2 = {
      opp: inp('', { placeholder: 'CH00087015' }),
      service: UI.h('select', { class: 'app-select' }, opt('', '— nhập Mã cơ hội để tải dịch vụ —')),
      // "Thêm chi tiết" — form tool IDC (bms-deployment-colocation)
      location: UI.h('select', { class: 'app-select' }, opt('', '⏳ Đang tải…')),
      dataCenter: UI.h('select', { class: 'app-select' }, opt('', '— chọn Location —')),
      contactName: inp('QC Test'), contactPhone: inp('0912345678'), contactEmail: inp('qctest@fpt.com'),
      deviceSize: num(2, { min: 1, max: 47 }), ipNumber: num(1, { min: 0, max: 99999 }),
      bandwidthLocal: inp('100Mbps'), bandwidthInter: inp('10Mbps'), netWorkSocket: inp('1'), internetCable: inp('1'),
      firewallAdd: sel([['1', 'Không'], ['2', 'Có']], '1'), cpanelAdd: sel([['1', 'Không'], ['2', 'Có']], '1'),
      ipNotFree: inp('10.0.0.0'), ipFree: inp('10.0.1.0'), osAdd: inp('Ubuntu 22.04'),
      firstPositionU: num(1, { min: 1, max: 47 }),
      fromDate: inp(iso(today), { type: 'date' }), toDate: inp(iso(plusDays(365)), { type: 'date' }),
      brandName: inp('Dell'), cpu: inp('Intel Xeon Silver 4210'),
      ipAddress: inp('10.0.0.1'), description: inp('QC test colocation'), qty: num(1, { min: 1, max: 1000 }),
      // Điều khoản HĐ/PL — mặc định như Bước 4 của LL
      typeContract: sel([['1', 'Hợp đồng dịch vụ'], ['3', 'Hợp đồng hợp tác']], '1'),
      payMethod: sel([['2', 'Trả sau'], ['1', 'Trả trước']], '2'),
      legal: sel([['4', 'Chi nhánh Công ty TNHH MTV Viễn thông quốc tế FPT'], ['8', 'Công ty TNHH MTV Viễn thông quốc tế FPT']], '4'),
      months: num(1, { min: 1 }), acceptance: num(30, { min: 1 }),
      initial: num(1000000, { min: 0 }), monthly: num(2000000, { min: 0 }),
      auto: UI.h('input', { type: 'checkbox', checked: true }),
      bgd: inp('DuyVM4', { style: 'max-width:180px;display:inline-block' }),
      cm: inp('DuyVM4', { style: 'max-width:180px;display:inline-block' }),
    };
    const s2Status = UI.h('div', { class: 'autoflow-status' });
    const s2Line = lineOf(s2Status);
    const s2Info = UI.h('div', { class: 'hint', style: 'display:block;font-size:12px;color:var(--ink-300);margin-top:4px' }, '');
    const s2Total = UI.h('div', { class: 'hint', style: 'display:block;font-size:12px;color:var(--ink-300);margin-top:4px' }, '');
    const s2Services = new Map(); // value → { serviceType, name, registrationId }
    let s2Sale = null; // email sale tạo cơ hội
    let s2Locs = []; // danh sách Location (có description) để dựng địa chỉ thu cước mặc định

    // --- cụm liên hệ thu cước / kỹ thuật (thêm nhiều cụm — giống Bước 4 của LL) ---
    let s2ContactTouched = false; // user đã sửa tay → ngừng tự điền theo "Người liên hệ"
    function s2ClusterGroup(fields) {
      const el = UI.h('div', null);
      const items = [];
      function add(vals) {
        const inputs = {};
        const grid = UI.h('div', { class: 'field-grid' });
        fields.forEach(([key, label]) => {
          inputs[key] = UI.h('input', { class: 'app-input', type: 'text', value: (vals && vals[key]) || '', placeholder: label });
          inputs[key].addEventListener('input', () => { s2ContactTouched = true; });
          grid.appendChild(field(label, inputs[key]));
        });
        const box = UI.h('div', { class: 'll-panel' });
        const rm = UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => {
          if (items.length <= 1) return;
          items.splice(items.findIndex((x) => x.box === box), 1); box.remove(); s2ContactTouched = true;
        } }, '− Xoá cụm');
        box.appendChild(grid); box.appendChild(UI.h('div', { class: 'll-panel-head' }, UI.h('span', null, ''), rm));
        items.push({ box, inputs }); el.appendChild(box);
      }
      return {
        el, add,
        reset(list) { items.length = 0; el.innerHTML = ''; (list && list.length ? list : [{}]).forEach(add); },
        values() { return items.map((x) => Object.fromEntries(Object.entries(x.inputs).map(([k, v]) => [k, v.value.trim()]))); },
      };
    }
    const s2BillingGrp = s2ClusterGroup([['contactName', 'Tên'], ['contactPhone', 'SĐT'], ['contactEmail', 'Email'], ['address', 'Địa chỉ']]);
    const s2TechGrp = s2ClusterGroup([['name', 'Tên'], ['phone', 'SĐT'], ['email', 'Email']]);
    // Mặc định như LL: liên hệ thu cước + kỹ thuật = người liên hệ triển khai; địa chỉ thu cước = 1 địa chỉ thường.
    function s2SyncContacts(force) {
      if (s2ContactTouched && !force) return;
      const addr = '123 Nguyễn Văn Linh, Quận 7, TP Hồ Chí Minh'; // địa chỉ thu cước thường, không liên quan Data Center
      const c = { name: s2.contactName.value.trim(), phone: s2.contactPhone.value.trim(), email: s2.contactEmail.value.trim() };
      s2BillingGrp.reset([{ contactName: c.name, contactPhone: c.phone, contactEmail: c.email, address: addr }]);
      s2TechGrp.reset([c]);
      s2ContactTouched = false;
    }
    [s2.contactName, s2.contactPhone, s2.contactEmail].forEach((e) => e.addEventListener('input', () => s2SyncContacts()));

    // --- Location / Data Center (API IDC: api/master-data/noc/locations, data-centers?locationId=) ---
    const idcGet = async (path) => {
      const token = await getCachedOrFreshIdcToken(s2Sale || toLoginEmail(s1.sale.value.trim()));
      return (await api.generate('idc.api-get', { idcToken: token, path })).result.data.data || [];
    };
    async function s2LoadLocations() {
      try {
        const list = await idcGet('api/master-data/noc/locations');
        s2.location.innerHTML = '';
        s2Locs = list;
        list.forEach((l) => s2.location.appendChild(opt(l.id, l.name)));
        if (list.length) { s2.location.value = String(list[0].id); await s2LoadDataCenters(); }
      } catch (e) { s2.location.innerHTML = ''; s2.location.appendChild(opt('', '✗ Tải Location lỗi: ' + (e.message || e))); }
    }
    async function s2LoadDataCenters() {
      s2.dataCenter.innerHTML = ''; s2.dataCenter.appendChild(opt('', '⏳ Đang tải…'));
      try {
        const list = await idcGet('api/master-data/noc/data-centers?locationId=' + encodeURIComponent(s2.location.value));
        s2.dataCenter.innerHTML = '';
        list.forEach((d) => s2.dataCenter.appendChild(opt(d.id, d.name)));
        if (!list.length) s2.dataCenter.appendChild(opt('', '— Location này không có Data Center —'));
      } catch (e) { s2.dataCenter.innerHTML = ''; s2.dataCenter.appendChild(opt('', '✗ Tải Data Center lỗi')); }
    }
    s2.location.addEventListener('change', s2LoadDataCenters);
    let s2LocLoaded = false;
    s2SyncContacts(true);

    // --- tra cứu cơ hội → dịch vụ Trung tâm dữ liệu chưa tạo HĐ/PL ---
    const s2OppStatus = UI.h('span', { class: 'hint' }, 'tự động lấy khi rời khỏi ô Mã cơ hội');
    async function s2LookupOpp() {
      const code = s2.opp.value.trim().toUpperCase();
      s2Services.clear(); s2.service.innerHTML = '';
      if (!code) { s2.service.appendChild(opt('', '— nhập Mã cơ hội để tải dịch vụ —')); return; }
      s2.service.appendChild(opt('', '⏳ Đang tải…'));
      if (d3.opp.value.trim().toUpperCase() !== code) { d3.opp.value = code; d3LoadList(); } // Bước 2 tải mã yêu cầu song song, không chờ tra cứu Bước 1
      try {
        const { token } = await getCachedOrFreshToken(toLoginEmail('chuyennt5'));
        // ivoice.lookup-opportunity KHÔNG trả trạng thái HĐ/PL → đọc thẳng GET opportunities/{code} (song song, cùng token tra cứu — không chờ đăng nhập Sale):
        // dịch vụ đã tạo YCHD/PL (BMS gắn bgdApprovalStatus / cmApprovalStatus / regCode / contractNo, kể cả "Chờ BGĐ duyệt") thì không load lại.
        const [lk, opp] = await Promise.all([
          api.generate('ivoice.lookup-opportunity', { bearerToken: token, opportunityCode: code, requireRegistration: false }),
          api.proxy(`opportunities/${encodeURIComponent(code)}`, token),
        ]);
        const r = lk.result.data;
        s2Sale = toLoginEmail(String(r.saleEmail || r.saleName || s1.sale.value).split('@')[0].toLowerCase());
        const created = new Set();
        getCachedOrFreshToken(s2Sale).catch(() => {}); // làm nóng token Sale ở nền cho bước Gửi
        ((opp?.data || opp)?.services || []).forEach((x) => {
          if (x.bgdApprovalStatus != null || x.cmApprovalStatus != null || x.regCode || x.contractNo) created.add(String(x.serviceType));
        });
        const list = (r.services || []).filter((x) => String(x.serviceGroup) === IDC_GROUP && x.registrationId);
        s2.service.innerHTML = '';
        list.forEach((x) => {
          if (created.has(String(x.serviceType))) return; // đã tạo YCHD/PL → không load lại
          const v = 's-' + x.serviceType;
          s2Services.set(v, { serviceType: x.serviceType, name: x.serviceTypeName || ('Dịch vụ ' + x.serviceType), registrationId: x.registrationId });
          s2.service.appendChild(opt(v, `${x.serviceTypeName || x.serviceType}` + (IDC_SUPPORTED.has(String(x.serviceType)) ? '' : ' — chưa hỗ trợ')));
        });
        if (!s2Services.size) s2.service.appendChild(opt('', '— cơ hội không có dịch vụ Trung tâm dữ liệu nào chưa tạo HĐ/PL —'));
        s2.service.dispatchEvent(new Event('change'));
        s2OppStatus.textContent = `✓ KH ${r.customerId} · Sale ${s2Sale} · ${s2Services.size} dịch vụ Trung tâm dữ liệu chưa tạo HĐ/PL`;
        s2Info.textContent = '';
        if (!s2LocLoaded) { s2LocLoaded = true; s2LoadLocations(); }
      } catch (e) { s2.service.innerHTML = ''; s2.service.appendChild(opt('', '✗ Tra cứu lỗi')); s2OppStatus.textContent = '✗ ' + (e.message || e); }
    }
    s2.opp.addEventListener('change', s2LookupOpp);
    getCachedOrFreshToken(toLoginEmail('chuyennt5')).catch(() => {}); // làm nóng token tra cứu ngay khi mở trang
    const s2UpdateTotal = () => { s2Total.textContent = `Giá trị HĐ/PL (contractValue) = ${fmtVnd(Number(s2.initial.value || 0) + Number(s2.monthly.value || 0))} VND`; };
    [s2.initial, s2.monthly].forEach((e) => e.addEventListener('input', s2UpdateTotal)); s2UpdateTotal();
    const s2PayLabels = { monthly: UI.h('span', { class: 'lbl' }, 'Cước tháng (tổng)'), months: UI.h('span', { class: 'lbl' }, 'Số tháng sử dụng') };
    s2.payMethod.addEventListener('change', () => {
      const pre = s2.payMethod.value === '1';
      s2PayLabels.monthly.textContent = pre ? 'Cước trả trước (tổng)' : 'Cước tháng (tổng)';
      s2PayLabels.months.textContent = pre ? 'Số tháng trả trước' : 'Số tháng sử dụng';
    });

    const s2Submit = UI.h('button', { class: 'btn-generate', type: 'button', onclick: async () => {
      s2Status.innerHTML = '';
      const code = s2.opp.value.trim().toUpperCase();
      const svc = s2Services.get(s2.service.value);
      if (!svc) { s2Line('✗ Nhập Mã cơ hội và chọn dịch vụ.', true); return; }
      if (!IDC_SUPPORTED.has(String(svc.serviceType))) { s2Line('✗ Dịch vụ này chưa hỗ trợ — hiện chỉ làm Colocation và Dedicated.', true); return; }
      const isDed = String(svc.serviceType) === IDC_DEDICATED;
      if (isDed && (!s2Ram.valid() || !s2Hdd.valid())) { s2Line('✗ Dòng RAM/HDD cần đủ Tên, Dung lượng, Số lượng.', true); return; }
      if (!s2.location.value || !s2.dataCenter.value) { s2Line('✗ Chọn Location và Data Center.', true); return; }
      if (!s2.contactName.value.trim() || !s2.contactPhone.value.trim() || !s2.contactEmail.value.trim() || !s2.osAdd.value.trim() || !s2.ipAddress.value.trim()) { s2Line('✗ Nhập đủ các trường có dấu * (liên hệ, Thông tin cài đặt ban đầu, IP Address).', true); return; }
      const fee = Number(s2.initial.value || 0), monthly = Number(s2.monthly.value || 0);
      if (fee + monthly <= 0) { s2Line('✗ Nhập Cước 1 lần và/hoặc Cước tháng (tổng > 0).', true); return; }
      if (!(Number(s2.acceptance.value) > 0) || !(Number(s2.months.value) > 0)) { s2Line('✗ Nhập "Thời hạn KH nghiệm thu" và "Số tháng" lớn hơn 0.', true); return; }
      s2Submit.disabled = true;
      let step = '';
      try {
        const sale = s2Sale || toLoginEmail(s1.sale.value.trim());
        const { token: bmsToken } = await getCachedOrFreshToken(sale);
        const idcToken = await getCachedOrFreshIdcToken(sale);
        // [1/3] Thêm chi tiết (IDC) — bỏ qua nếu registration đã có chi tiết triển khai
        step = 'detail';
        const l1 = s2Line('⏳ [1/3] Thêm chi tiết triển khai (IDC)…');
        const regNow = (await api.proxy(`registration/${svc.registrationId}`, bmsToken));
        const hasDetail = ((regNow?.data || regNow)?.listDeployAddress || []).length > 0;
        if (hasDetail) l1.textContent = '✓ [1/3] Registration đã có chi tiết triển khai — bỏ qua';
        else {
          const d = (await api.generate('idc.create-deploy', {
            bmsToken, idcToken, opportunityId: code, registrationId: svc.registrationId, serviceType: svc.serviceType,
            locationId: Number(s2.location.value), dataCenterId: Number(s2.dataCenter.value),
            contactName: s2.contactName.value.trim(), contactPhone: s2.contactPhone.value.trim(), contactEmail: s2.contactEmail.value.trim(),
            deviceSize: Number(s2.deviceSize.value), ipNumber: Number(s2.ipNumber.value), bandwidthLocal: s2.bandwidthLocal.value, bandwidthInter: s2.bandwidthInter.value,
            netWorkSocket: s2.netWorkSocket.value, internetCable: s2.internetCable.value, firewallAdd: Number(s2.firewallAdd.value), cpanelAdd: Number(s2.cpanelAdd.value),
            ipNotFree: s2.ipNotFree.value, ipFree: s2.ipFree.value, osAdd: s2.osAdd.value.trim(), firstPositionU: Number(s2.firstPositionU.value),
            fromDateDevice: s2.fromDate.value, toDateDevice: s2.toDate.value, ipAddress: s2.ipAddress.value.trim(), description: s2.description.value, qty: Number(s2.qty.value),
            ...(isDed ? { brandName: s2.brandName.value.trim(), cpu: s2.cpu.value.trim(), registeredDevicesJson: JSON.stringify([...s2Ram.get(), ...s2Hdd.get()]) } : {}),
          })).result.data;
          l1.textContent = `✓ [1/3] Đã thêm chi tiết triển khai — ${d.location} · ${d.dataCenter} (phiếu IDC #${d.deployId})`;
        }
        // [2/3] Gửi YC tạo HĐ/PL
        step = 'submit';
        const l2 = s2Line('⏳ [2/3] Gửi Yêu cầu tạo HĐ/PL lên BMS…');
        const params = {
          bmsToken, opportunityId: code, registrationId: svc.registrationId, feeContract: fee, monthlyFeeContract: monthly,
          typeContract: Number(s2.typeContract.value), paymentMethod: Number(s2.payMethod.value), locationId: Number(s2.legal.value),
          dateContractMonth: Number(s2.months.value), acceptanceDate: Number(s2.acceptance.value), isUpdateTemp: false,
          billingContactsJson: JSON.stringify(s2BillingGrp.values().filter((c) => Object.values(c).some(Boolean))),
          techContactsJson: JSON.stringify(s2TechGrp.values().filter((c) => Object.values(c).some(Boolean))),
        };
        let r;
        try { r = (await api.generate('ll.insert-bms-registration', params)).result.data; }
        catch (e) {
          if (!String(e.message || e).includes('STAGE_NOTES')) throw e;
          l2.textContent = '⏳ [2/3] BMS đòi ghi chú các giai đoạn Vòng đời cơ hội → chuyển giai đoạn rồi gửi lại…';
          await api.generate('opportunity.stage-advance', { bearerToken: bmsToken, opportunityId: code, note: 'Chuyển giai đoạn tự động qua tool' });
          r = (await api.generate('ll.insert-bms-registration', params)).result.data;
        }
        l2.textContent = `✓ [2/3] Đã tạo Yêu cầu HĐ/PL trên BMS — ${r.refCode} · contractValue ${fmtVnd(r.contractValue)} · ${r.status}`;
        // [3/3] BGĐ + CM
        if (s2.auto.checked) { step = 'approve'; await s2RunApprove(code); }
        else s2Line('■ Chưa tick "Tự động duyệt BGĐ + CM" — dừng sau Gửi YC.');
        d3.opp.value = code; d3LoadList(); // → Bước 2: tự load mã yêu cầu triển khai của cơ hội
        s2LookupOpp();
      } catch (err) { s2Line(`✗ Tạo YCHĐ/PL lỗi (${step}): ` + (err.message || err), true); }
      finally { s2Submit.disabled = false; }
    } }, 'Tạo yêu cầu HĐ/PL (BMS)');

    async function s2RunApprove(opportunityId) {
      const bgdEmail = toLoginEmail(s2.bgd.value.trim()), cmEmail = toLoginEmail(s2.cm.value.trim());
      if (!bgdEmail || !cmEmail) { s2Line('✗ Cần tài khoản BGĐ duyệt và CM duyệt.', true); return; }
      const bl = s2Line(`⏳ [3/3] BGĐ (${bgdEmail}) duyệt YCHĐ/PL…`);
      const bgdToken = (await getCachedOrFreshToken(bgdEmail)).token;
      const resp = await api.generate('registration.approve-bms', { bearerToken: bgdToken, opportunityId });
      const regCodes = resp.result.data.regCodes || [];
      bl.textContent = `✓ [3/3] BGĐ duyệt xong — CMR: ${regCodes.join(', ') || '(không có)'}`;
      if (!regCodes.length) { s2Line('⚠ Không tìm được Mã YC (CMR) nào — dừng ở đây', true); return; }
      const cl = s2Line(`⏳ Lấy new-CM token (${cmEmail})…`);
      const cmToken = (await getCachedOrFreshNewCmToken(cmEmail)).token;
      cl.textContent = `✓ new-CM token OK (${cmEmail})`;
      for (const regCode of regCodes) {
        const line = s2Line(`⏳ new-CM thực hiện YCHĐ ${regCode} (tạo HĐ/PL — có thể mất >20s)…`);
        try {
          const d = (await api.generate('ll.cm-execute', { cmToken, regCode })).result.data;
          line.textContent = `✓ ${regCode} new-CM xong — HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'}`;
        } catch (e) { line.textContent = `✗ new-CM chưa finalize ${regCode}: ` + (e.message || e); line.classList.add('is-error'); s2Line('→ Duyệt DEM tay trên new-CM rồi chạy lại.'); continue; }
      }
    }

    // Gom cụm: bấm tiêu đề để xổ xuống / gom lại (giá trị các trường trong cụm vẫn được dùng khi tạo HĐ/PL dù đang gom)
    const collapsible = (title, kids, open) => {
      const body = UI.h('div', { style: open ? '' : 'display:none' }, ...kids);
      const arrow = UI.h('span', {}, open ? '▾' : '▸');
      const head = UI.h('div', { class: 'll-panel-title', style: 'cursor:pointer;user-select:none;display:flex;align-items:center;gap:8px;margin-top:12px' }, arrow, title);
      head.addEventListener('click', () => { const o = body.style.display === 'none'; body.style.display = o ? '' : 'none'; arrow.textContent = o ? '▾' : '▸'; });
      return { head, body };
    };
    const s2Ram = specRows(1, 'RAM'), s2Hdd = specRows(2, 'HDD');
    s2Ram.add({ name: 'RAM DDR4 ECC', storgageCapacity: 16, unit: 'GB', quantity: 2 });
    s2Hdd.add({ name: 'HDD SAS 10K', storgageCapacity: 600, unit: 'GB', quantity: 2 });
    const s2Ded = UI.h('div', { style: 'display:none' },
      UI.h('div', { class: 'll-panel-title', style: 'margin-top:12px' }, 'DEDICATED · CẤU HÌNH MÁY CHỦ'),
      UI.h('div', { class: 'field-grid' }, field('Brand Name (HP/Dell/Cisco)', s2.brandName), field('CPU', s2.cpu)),
      UI.h('div', { class: 'field-label' }, 'RAM chi tiết'), s2Ram.el,
      UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => s2Ram.add() }, '+ Thêm RAM'),
      UI.h('div', { class: 'field-label', style: 'margin-top:8px' }, 'HDD chi tiết'), s2Hdd.el,
      UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => s2Hdd.add() }, '+ Thêm HDD'));
    const s2More = collapsible('THÔNG TIN KHÁC (liên hệ, thông số thiết bị, IP…)', [
        UI.h('div', { class: 'field-grid' }, field('Người liên hệ *', s2.contactName), field('SĐT *', s2.contactPhone)),
        field('Email *', s2.contactEmail),
        UI.h('div', { class: 'll-panel-title', style: 'margin-top:12px' }, 'THÔNG SỐ'),
        UI.h('div', { class: 'field-grid' }, field('Kích thước thiết bị (số U) *', s2.deviceSize, '1–47'), field('Số lượng IP *', s2.ipNumber)),
        UI.h('div', { class: 'field-grid' }, field('Băng thông Internet trong nước', s2.bandwidthLocal), field('Băng thông Internet quốc tế', s2.bandwidthInter)),
        UI.h('div', { class: 'field-grid' }, field('Ổ cắm mạng', s2.netWorkSocket), field('Dây mạng', s2.internetCable)),
        UI.h('div', { class: 'field-grid' }, field('Firewall *', s2.firewallAdd), field('Cpanel/Direct Admin/Plesk *', s2.cpanelAdd)),
        UI.h('div', { class: 'field-grid' }, field('IP tính phí', s2.ipNotFree), field('IP không tính phí', s2.ipFree)),
        UI.h('div', { class: 'field-grid' }, field('Thông tin cài đặt ban đầu *', s2.osAdd), field('Vị trí U *', s2.firstPositionU, '1–47')),
        field('IP Address *', s2.ipAddress),
        field('Ghi chú', s2.description),
        s2Ded
    ], false);
    s2.service.addEventListener('change', () => {
      const v = s2Services.get(s2.service.value), ded = !!v && String(v.serviceType) === IDC_DEDICATED;
      s2Ded.style.display = ded ? '' : 'none';
      if (['QC test colocation', 'QC test dedicated'].includes(s2.description.value)) s2.description.value = ded ? 'QC test dedicated' : 'QC test colocation';
    });
    const s2Terms = collapsible('BMS · ĐIỀU KHOẢN HĐ/PL', [
        UI.h('div', { class: 'field-grid' }, field('Phân loại hợp đồng', s2.typeContract), field('Hình thức thanh toán', s2.payMethod)),
        UI.h('div', { class: 'field-grid' },
          field('Pháp nhân ký HĐ *', s2.legal),
          UI.h('label', { class: 'd-block' }, UI.h('div', { class: 'field-label' }, s2PayLabels.months), s2.months)),
        field('Thời hạn KH nghiệm thu (ngày) *', s2.acceptance, 'new-CM bắt buộc khi tạo hợp đồng'),
        UI.h('div', { class: 'field-grid' },
          field('Cước trả một lần (tổng)', s2.initial, 'Bao gồm cước cài đặt hoặc các chi phí trả một lần khác'),
          UI.h('label', { class: 'd-block' }, UI.h('div', { class: 'field-label' }, s2PayLabels.monthly), s2.monthly)),
        s2Total,
        UI.h('div', { class: 'll-panel-title', style: 'margin-top:12px' }, 'LIÊN HỆ THU CƯỚC'),
        s2BillingGrp.el,
        UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => { s2BillingGrp.add(); s2ContactTouched = true; } }, '+ Thêm cụm liên hệ thu cước'),
        UI.h('div', { class: 'll-panel-title', style: 'margin-top:12px' }, 'LIÊN HỆ KỸ THUẬT'),
        s2TechGrp.el,
        UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => { s2TechGrp.add(); s2ContactTouched = true; } }, '+ Thêm cụm liên hệ kỹ thuật'),
        UI.h('div', { class: 'd-flex align-items-center gap-2', style: 'padding:10px 0 4px;border-top:1px solid var(--ink-700);margin-top:10px;flex-wrap:wrap' },
          UI.h('label', { class: 'd-flex align-items-center gap-2' }, s2.auto, UI.h('span', null, 'Tự động duyệt BGĐ + CM')),
          UI.h('span', null, 'BGĐ:'), s2.bgd, UI.h('span', null, 'CM:'), s2.cm,
          UI.h('span', { class: 'hint' }, '— duyệt thật trên staging'))
    ], false);

    const step2 = UI.h('div', { class: 'gen-body ll-step2' },
      UI.h('div', { class: 'll-step2-head' },
        UI.h('div', { class: 'll-step-eyebrow' }, 'Bước 1'),
        UI.h('h3', { class: 'll-step2-title' }, 'TẠO YÊU CẦU HỢP ĐỒNG / PHỤ LỤC')),
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Mã cơ hội')),
        s2.opp, UI.h('div', { style: 'margin-top:4px' }, s2OppStatus)),
      field('Loại dịch vụ * (chỉ dịch vụ chưa tạo HĐ/PL)', s2.service),
      s2Info,
      UI.h('section', { class: 'll-panel' },
        UI.h('div', { class: 'll-panel-title' }, 'THÊM CHI TIẾT — THÔNG TIN ĐỊA CHỈ TRIỂN KHAI (TOOL IDC)'),
        UI.h('div', { class: 'field-grid' }, field('Location *', s2.location), field('Data Center *', s2.dataCenter)),
        UI.h('div', { class: 'field-grid' }, field('Thời hạn thiết bị — từ ngày *', s2.fromDate), field('Thời hạn thiết bị — tới ngày *', s2.toDate)),
        field('Số lượng *', s2.qty, '1–1000'),
        s2More.head, s2More.body),
      UI.h('section', { class: 'll-panel' },
        s2Terms.head, s2Terms.body),
      s2Submit, s2Status);

    // ═════════════ BƯỚC 2 — TRIỂN KHAI TẠI IDC (ftms-stag.fpt.net/idc/V3/Deployment/List) ═════════════
    // Tài khoản kỹ thuật (mặc định truongnv64 — linhntm50 bị IDC chặn quyền màn Triển khai) đăng nhập IDC → danh sách phiếu triển khai theo
    // cơ hội/hợp đồng (api/bms/deploy) → chi tiết thiết bị (api/devices/bms/{id}) → điền thông tin + vị trí đặt → PUT api/devices + sento-ftelidc.
    const d3 = {
      account: inp('truongnv64', { style: 'max-width:200px' }),
      opp: inp('', { placeholder: 'CH00087015 (tự điền từ Bước 1)' }),
      contract: inp('', { placeholder: 'HNDC01149 (không bắt buộc)' }),
      status: sel([['NEW|REDEPLOY', 'Yêu cầu mới'], ['NOC', 'Đang triển khai'], ['OK', 'Thực hiện thành công'], ['NOTOK|REMOVE|REJECT', 'Thực hiện thất bại']], 'NEW|REDEPLOY'),
      ticket: UI.h('select', { class: 'app-select' }, opt('', '— nhập Mã cơ hội hoặc Hợp đồng để tải mã yêu cầu —')),
    };
    const d3Status = UI.h('div', { class: 'autoflow-status' });
    const d3Line = lineOf(d3Status);
    const d3Info = UI.h('div', { class: 'hint', style: 'display:block;font-size:12px;color:var(--ink-300);margin-top:4px' }, '');
    const d3Devices = UI.h('div', null);
    const d3Tickets = new Map();
    const d3Cache = { types: null, locations: null, templates: new Map() };
    // Thiết bị bị FTEL IDC từ chối ở Bước 3 (phản hồi NOT-OK trên RACA) → Bước 2 tự đổi trạng thái "FTEL IDC từ chối" (nhớ qua F5 bằng localStorage)
    const d3Rejected = new Set((() => { try { return JSON.parse(localStorage.getItem('idc.rejectedDevices') || '[]'); } catch (e) { return []; } })());
    const d3PanelHooks = new Map(); // mã thiết bị → hàm cập nhật nhãn trạng thái của khối thiết bị đang hiển thị
    const d3Approved = new Set((() => { try { return JSON.parse(localStorage.getItem('idc.approvedDevices') || '[]'); } catch (e) { return []; } })()); // đã duyệt OK ở Bước 3 → "Đang hoạt động"
    const d3Save = () => { localStorage.setItem('idc.rejectedDevices', JSON.stringify([...d3Rejected])); localStorage.setItem('idc.approvedDevices', JSON.stringify([...d3Approved])); };
    const d3Unreject = (name) => { const k = String(name || '').toUpperCase(); const a = d3Rejected.delete(k), b = d3Approved.delete(k); if (a || b) d3Save(); };
    const d3MarkRejected = (name) => {
      const k = String(name || '').toUpperCase(); if (!k) return;
      d3Rejected.add(k); d3Approved.delete(k); d3Save();
      const hook = d3PanelHooks.get(k); if (hook) hook('REJECT');
    };
    const d3MarkApproved = (name) => {
      const k = String(name || '').toUpperCase(); if (!k) return;
      d3Approved.add(k); d3Rejected.delete(k); d3Save();
      const hook = d3PanelHooks.get(k); if (hook) hook('ACTIVE');
    };
    // U đã được thiết bị khác (trong cùng phiếu) giữ chỗ khi chọn gợi ý: key `rackId|face` → Map(deviceId → Set U chiếm)
    const d3Reserved = new Map(); const d3ResListeners = new Set();
    const d3Excl = (rackId, face, exceptDev) => { const out = new Set(); const m = d3Reserved.get(rackId + '|' + face); if (m) m.forEach((set, id) => { if (id !== exceptDev) set.forEach((u) => out.add(u)); }); return out; };
    const d3Email = () => toLoginEmail(d3.account.value.trim());
    const d3Get = async (path) => {
      const email = d3Email();
      if (!email) throw new Error('Nhập tài khoản kỹ thuật.');
      const token = await getCachedOrFreshIdcToken(email);
      return (await api.generate('idc.api-get', { idcToken: token, path })).result.data.data;
    };
    const dateOnly = (v) => (v ? String(v).slice(0, 10) : '');

    async function d3LoadList() {
      const opp = d3.opp.value.trim().toUpperCase(), contract = d3.contract.value.trim().toUpperCase();
      d3Tickets.clear(); d3.ticket.innerHTML = ''; d3Devices.innerHTML = ''; d3Info.textContent = '';
      if (!opp && !contract) { d3.ticket.appendChild(opt('', '— nhập Mã cơ hội hoặc Hợp đồng để tải mã yêu cầu —')); return; }
      d3.ticket.appendChild(opt('', '⏳ Đang tải…'));
      try {
        const q = `api/bms/deploy?pageNumber=1&pageSize=50&status=${encodeURIComponent(d3.status.value)}`
          + (opp ? `&opportunityId=${encodeURIComponent(opp)}` : '') + (contract ? `&contractNumber=${encodeURIComponent(contract)}` : '');
        const data = await d3Get(q);
        const items = (data && data.items) || [];
        d3.ticket.innerHTML = '';
        items.forEach((t) => {
          d3Tickets.set(String(t.id), t);
          d3.ticket.appendChild(opt(t.id, `YC${t.id} · HĐ ${t.contractNumber || '—'}${t.subcontractNumber ? ' · PL ' + t.subcontractNumber : ''} · ${t.serviceTypeName || ''} · ${t.locationName || ''} · ${t.cusName || ''}`));
        });
        if (!items.length) d3.ticket.appendChild(opt('', '— chưa có mã yêu cầu nào ở trạng thái này —'));
        else { d3.ticket.value = String(items[0].id); d3LoadDevices(); }
        d3Info.textContent = `✓ ${items.length} mã yêu cầu (${d3.status.selectedOptions[0].textContent}) · tài khoản ${d3Email()}`;
      } catch (e) { d3.ticket.innerHTML = ''; d3.ticket.appendChild(opt('', '✗ Tải lỗi')); d3Info.textContent = '✗ ' + (e.message || e); }
    }

    // ── U trống thật: position-u (emptyFront/emptyRear) trừ các U đã bookrack (booking-racks/booking-rack-by-rackid) ──
    // position-u KHÔNG loại vị trí đã có phiếu bookrack (verify live: rack 167 bookrack U1–42 nhưng emptyFront vẫn đủ 42 U).
    // IDC thỉnh thoảng trả dữ liệu rỗng mặc định (uNumber 0, rackId 0) khi bị gọi dồn → coi là lỗi, thử lại; cache ngắn theo rack
    const d3RackCache = new Map();
    const d3RackInflight = new Map();
    function d3RackData(rackId) {
      const hit = d3RackCache.get(rackId);
      if (hit && Date.now() - hit.t < 60000) return Promise.resolve(hit.v);
      if (!d3RackInflight.has(rackId)) d3RackInflight.set(rackId, d3RackFetch(rackId).finally(() => d3RackInflight.delete(rackId)));
      return d3RackInflight.get(rackId);
    }
    async function d3RackFetch(rackId) {
      let pos = null;
      for (let i = 0; i < 5; i++) {
        pos = await d3Get('api/master-data/noc/position-u?rackId=' + rackId);
        if (pos && Number(pos.uNumber) > 0) break;
        await new Promise((r) => setTimeout(r, 300 * (i + 1)));
      }
      if (!pos || !(Number(pos.uNumber) > 0)) throw new Error('IDC không trả dữ liệu vị trí U cho rack ' + rackId + ' (thử lại sau)');
      const books = await d3Get('api/booking-racks/booking-rack-by-rackid/' + rackId);
      const v = [pos, books];
      d3RackCache.set(rackId, { t: Date.now(), v });
      return v;
    }
    async function d3FreeU(rackId, position, size, extra) {
      const [pos, books] = await d3RackData(rackId);
      const empty = (position === 'Front' ? pos.emptyFront : pos.emptyRear) || [];
      const blocked = new Set();
      (extra || []).forEach((u) => blocked.add(u));
      (books || []).forEach((b) => { const lo = Math.min(b.fromU, b.toU), hi = Math.max(b.fromU, b.toU); for (let u = lo; u <= hi; u++) blocked.add(u); });
      const bookedU = new Set(blocked); // chỉ phần phiếu bookrack/giữ chỗ (để thống kê)
      // chừa 1U rỗng phía dưới mỗi U đang có thiết bị (U không nằm trong danh sách trống = có thiết bị)
      const emptySet = new Set(empty); const uMax = Number(pos.uNumber) || 0;
      for (let u = 2; u <= uMax; u++) if (!emptySet.has(u)) blocked.add(u - 1);
      const avail = new Set(empty.filter((u) => !blocked.has(u)));
      const n = Math.max(1, Number(size) || 1);
      // U khai báo là U cao nhất của thiết bị, thiết bị chiếm ngược xuống: [u-n+1 .. u] (đã kiểm chứng với rack 170/173)
      const free = [...avail].sort((a, b) => a - b).filter((u) => { for (let k = 0; k < n; k++) if (!avail.has(u - k)) return false; return true; });
      return { free, empty: empty.length, booked: empty.filter((u) => bookedU.has(u)).length, bookings: books || [] };
    }

    async function d3LoadDevices() {
      d3Devices.innerHTML = ''; d3Reserved.clear(); d3ResListeners.clear(); d3RackCache.clear(); d3PanelHooks.clear();
      const t = d3Tickets.get(d3.ticket.value);
      if (!t) return;
      d3Devices.appendChild(UI.h('div', { class: 'hint' }, '⏳ Đang tải thiết bị…'));
      try {
        const [devs, types, locs] = await Promise.all([
          d3Get('api/devices/bms/' + t.id),
          d3Cache.types || d3Get('api/master-data/noc/device-types'),
          d3Cache.locations || d3Get('api/master-data/noc/locations'),
        ]);
        d3Cache.types = types; d3Cache.locations = locs;
        d3Devices.innerHTML = '';
        if (!devs || !devs.length) { d3Devices.appendChild(UI.h('div', { class: 'hint' }, 'Phiếu chưa có thiết bị.')); return; }
        for (const dev of devs) d3Devices.appendChild(await d3BuildDevice(dev, t));
      } catch (e) { d3Devices.innerHTML = ''; d3Devices.appendChild(UI.h('div', { class: 'autoflow-line is-error' }, '✗ Tải thiết bị lỗi: ' + (e.message || e))); }
    }

    async function d3BuildDevice(dev, ticket) {
      const editable = String(dev.deviceStatus || '').toUpperCase() === 'NEW';
      const f = {
        type: sel(d3Cache.types.map((x) => [x.id, x.name]), 23),
        template: UI.h('select', { class: 'app-select' }),
        power: inp('', { disabled: true }), size: inp('', { disabled: true }),
        numPower: num(dev.numPowerSources || 1, { min: 1, max: 12 }),
        ipNumber: num(dev.ipNumber ?? 1, { min: 0, max: 99999 }),
        bwLocal: inp(dev.bandwidthLocal || ''), bwInter: inp(dev.bandwidthInter || ''),
        socket: inp(dev.netWorkSocket || ''), cable: inp(dev.internetCable || ''),
        firewall: sel([['1', 'Không'], ['2', 'Có']], dev.firewallAdd || 1), cpanel: sel([['1', 'Không'], ['2', 'Có']], dev.cpanelAdd || 1),
        ipNotFree: inp(dev.ipNotFree || ''), ipFree: inp(dev.ipFree || ''), os: inp(dev.osadd || ''),
        from: inp(dateOnly(dev.fromDateDevice), { type: 'date' }), to: inp(dateOnly(dev.toDateDevice), { type: 'date' }),
        ip: inp(dev.ipAddress || ''), note: inp(dev.descriptionTech || 'Triển khai tự động qua tool'),
        location: sel(d3Cache.locations.map((x) => [x.id, x.name])), dc: UI.h('select', { class: 'app-select' }), room: UI.h('select', { class: 'app-select' }),
        zone: UI.h('select', { class: 'app-select' }), rack: UI.h('select', { class: 'app-select' }),
        position: sel([['Front', 'Front (mặt trước)'], ['Rear', 'Rear (mặt sau)']], 'Front'), u: UI.h('select', { class: 'app-select' }),
        suggest: UI.h('select', { class: 'app-select' }),
      };
      const isDed = String(dev.serviceTypeId ?? ticket?.serviceTypeId ?? '') === IDC_DEDICATED;
      const ram = specRows(1, 'RAM'), hdd = specRows(2, 'HDD');
      if (isDed) {
        Object.assign(f, { brand: inp(dev.brandName || ''), cpu: inp(dev.cpu || ''), delivery: inp(dateOnly(dev.deliveryDate) || iso(new Date()), { type: 'date' }) });
        const regs = dev.registeredDevices || [];
        regs.filter((x) => x.type === 1).forEach((x) => ram.add({ ...x, unit: ({ 1: 'B', 2: 'KB', 3: 'MB', 4: 'GB', 5: 'TB' })[x.unit] || x.unit }));
        regs.filter((x) => x.type === 2).forEach((x) => hdd.add({ ...x, unit: ({ 1: 'B', 2: 'KB', 3: 'MB', 4: 'GB', 5: 'TB' })[x.unit] || x.unit }));
      }
      const uInfo = UI.h('div', { class: 'hint', style: 'display:block;font-size:12px;color:var(--ink-300);margin-top:4px' }, '');
      const status = UI.h('div', { class: 'autoflow-status' });
      const line = lineOf(status);
      let templates = [];
      const fill = (el, list, mapper, keep) => { const cur = keep ? el.value : ''; el.innerHTML = ''; list.forEach((x) => el.appendChild(opt(...mapper(x)))); if (cur && [...el.options].some((o) => o.value === cur)) el.value = cur; };
      const curTemplate = () => templates.find((x) => String(x.id) === f.template.value);
      const syncTemplate = () => { const tp = curTemplate(); f.power.value = tp ? tp.maxPower : ''; f.size.value = tp ? tp.deviceSize : ''; };
      async function loadTemplates() {
        const typeId = f.type.value;
        if (!d3Cache.templates.has(typeId)) d3Cache.templates.set(typeId, await d3Get('api/master-data/noc/device-templates?deviceTypeId=' + typeId));
        templates = d3Cache.templates.get(typeId) || [];
        fill(f.template, templates, (x) => [x.id, x.nameWithHeight || x.name]);
        const size = Number(dev.deviceSize || 0);
        const pick = templates.find((x) => x.deviceSize === size) || templates[0]; // validate của tool: nhãn "(nU)" phải khớp kích thước
        if (pick) f.template.value = String(pick.id);
        syncTemplate();
      }
      async function loadU() {
        f.u.innerHTML = ''; uInfo.textContent = '';
        if (!f.rack.value) return;
        const r = await d3FreeU(f.rack.value, f.position.value, f.size.value || dev.deviceSize || 1, d3Excl(f.rack.value, f.position.value, dev.id));
        const sz = Math.max(1, Number(f.size.value || dev.deviceSize || 1));
        [...r.free].reverse().forEach((u) => f.u.appendChild(opt(u, sz > 1 ? `U${u} (chiếm U${u - sz + 1}–U${u})` : `U${u}`)));
        if (!r.free.length) f.u.appendChild(opt('', '— không còn vị trí trống —'));
        uInfo.textContent = `${r.free.length} vị trí trống (đã loại ${r.booked} U có phiếu bookrack${r.bookings.length ? ': ' + r.bookings.map((b) => `${b.code} U${Math.min(b.fromU, b.toU)}–${Math.max(b.fromU, b.toU)}`).join(', ') : ''}; thiết bị ${f.size.value || '?'}U cần ${f.size.value || '?'} U liền nhau, tính từ U chọn xuống dưới; chừa 1U rỗng phía dưới mỗi thiết bị).`;
        if (r.free.length) f.u.value = String(r.free[r.free.length - 1]); // mặc định lấy từ trên xuống: U cao nhất còn chỗ
        reserve();
        return r;
      }
      let chainSeq = 0;
      async function loadChain(from, preset) {
        const my = ++chainSeq; // bỏ kết quả của lần load cũ nếu người dùng đã đổi tiếp (tránh ghi đè danh sách rack của zone khác)
        // from: 'dc' | 'room' | 'zone' | 'rack'; preset = giá trị muốn chọn sẵn ở tầng đầu tiên
        if (from === 'dc') { { const d = await d3Get('api/master-data/noc/data-centers?locationId=' + f.location.value); if (my !== chainSeq) return; fill(f.dc, d, (x) => [x.id, x.name]); } if (preset && [...f.dc.options].some((o) => o.value === String(preset))) f.dc.value = String(preset); from = 'room'; }
        if (from === 'room') { { const d = await d3Get('api/master-data/noc/rooms?dataCenterId=' + f.dc.value); if (my !== chainSeq) return; fill(f.room, d, (x) => [x.id, x.name]); } from = 'zone'; }
        if (from === 'zone') { { const d = await d3Get('api/master-data/noc/zones?roomId=' + f.room.value); if (my !== chainSeq) return; fill(f.zone, d, (x) => [x.id, x.name]); } from = 'rack'; }
        if (from === 'rack') { { const d = await d3Get('api/master-data/noc/racks?zoneId=' + f.zone.value); if (my !== chainSeq) return; fill(f.rack, d, (x) => [x.id, x.name]); } }
        await loadU();
      }
      // Gợi ý vị trí trống: quét các rack trong zone, mỗi (rack, mặt) còn chỗ đủ cho kích thước (U) của template
      let suggestSeq = 0; let picked = false; let resKey = null;
      const resetBtn = UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => { release(); showSuggest(); refreshSuggest(); d3ResListeners.forEach((fn) => fn()); } }, '↺ Chọn lại từ gợi ý');
      const release = () => { if (resKey) { const m = d3Reserved.get(resKey); if (m) m.delete(dev.id); resKey = null; } };
      const reserve = () => {
        release();
        if (!picked || !f.rack.value || !f.u.value) return;
        const sz = Math.max(1, Number(f.size.value || dev.deviceSize || 1)); const top = Number(f.u.value);
        const set = new Set(); for (let k = 0; k <= sz; k++) if (top - k >= 1) set.add(top - k); // chiếm sz U + chừa thêm 1 U bên dưới
        resKey = f.rack.value + '|' + f.position.value;
        if (!d3Reserved.has(resKey)) d3Reserved.set(resKey, new Map());
        d3Reserved.get(resKey).set(dev.id, set);
        d3ResListeners.forEach((fn) => fn());
      };
      // Cập nhật lại danh sách gợi ý (số vị trí, dải U) sau khi thiết bị khác chiếm chỗ
      const uRuns = (list) => { // list tăng dần → các đoạn U liên tiếp, ghi từ trên xuống: U35–U25, U20–U17
        const runs = []; for (const u of [...list].sort((a, b) => b - a)) { const r = runs[runs.length - 1]; if (r && r[1] - 1 === u) r[1] = u; else runs.push([u, u]); }
        const t = runs.slice(0, 4).map(([a, b]) => (a === b ? `U${a}` : `U${a}–U${b}`)).join(', ');
        return runs.length > 4 ? t + '…' : t;
      };
      const sugLabel = (x) => `${x.rack.name} · ${x.face === 'Front' ? 'Front (trước)' : 'Rear (sau)'} · ${x.cur.length} vị trí phù hợp (${uRuns(x.cur)})`;
      const refreshSuggest = () => {
        const data = f.suggest._data; if (!data) return;
        const sz = Math.max(1, Number(f.size.value || dev.deviceSize || 1));
        const keep = [];
        data.forEach((x) => { const ex = d3Excl(x.rack.id, x.face, dev.id); x.cur = x.free.filter((u) => { for (let k = 0; k < sz; k++) if (ex.has(u - k)) return false; return true; }); if (x.cur.length) keep.push(x); });
        f.suggest._shown = keep; f.suggest.innerHTML = '';
        f.suggest.appendChild(opt('', keep.length ? `— Chọn gợi ý (${keep.length} vị trí, thiết bị ${sz}U) —` : `— không còn chỗ cho thiết bị ${sz}U —`));
        keep.forEach((x, i) => f.suggest.appendChild(opt(String(i), sugLabel(x))));
      };
      d3ResListeners.add(() => { if (!picked) refreshSuggest(); });
      const sugWrap = UI.h('div', {}, field('Gợi ý vị trí trống * (theo Rack · vị trí đặt, phù hợp kích thước U của Device Type/Template)', f.suggest));
      const chosenWrap = UI.h('div', { style: 'display:none' });
      const showSuggest = () => { picked = false; sugWrap.style.display = ''; chosenWrap.style.display = 'none'; };
      async function loadSuggestions() {
        const seq = ++suggestSeq; release(); showSuggest();
        const sz = Math.max(1, Number(f.size.value || dev.deviceSize || 1));
        f.suggest.innerHTML = ''; f.suggest.appendChild(opt('', '⏳ Đang tìm vị trí trống…'));
        const racks = [...f.rack.options].slice(0, 25).map((o) => ({ id: o.value, name: o.textContent }));
        const out = []; let next = 0, done = 0;
        f.suggest._data = out;
        const worker = async () => { // quét song song (6 rack một lúc), hiện dần kết quả
          while (next < racks.length) {
            const r = racks[next++];
            for (const face of ['Front', 'Rear']) {
              if (seq !== suggestSeq) return;
              let x; try { x = await d3FreeU(r.id, face, sz, d3Excl(r.id, face, dev.id)); } catch (e) { continue; } // rack lỗi tạm thời → bỏ qua
              if (x.free.length && seq === suggestSeq) { out.push({ rack: r, face, free: x.free }); out.sort((a, b) => racks.indexOf(a.rack) - racks.indexOf(b.rack) || (a.face < b.face ? -1 : 1)); if (!picked) refreshSuggest(); }
            }
            done++;
            if (seq === suggestSeq && !picked && done < racks.length) uInfo.textContent = `⏳ Đang quét rack ${done}/${racks.length}… (đã có ${out.length} gợi ý)`;
          }
        };
        await Promise.all(Array.from({ length: Math.min(6, racks.length) }, worker));
        if (seq !== suggestSeq) return;
        if (!picked) uInfo.textContent = '';
        f.suggest._data = out; refreshSuggest();
        if (!out.length) { f.suggest.innerHTML = ''; f.suggest.appendChild(opt('', `— không rack nào trong zone còn chỗ cho thiết bị ${sz}U —`)); }
        return out;
      }
      f.suggest.addEventListener('change', async () => {
        const x = (f.suggest._shown || [])[Number(f.suggest.value)];
        if (!x || f.suggest.value === '') return;
        if (![...f.rack.options].some((o) => o.value === x.rack.id)) f.rack.appendChild(opt(x.rack.id, x.rack.name)); f.rack.value = x.rack.id; f.position.value = x.face; picked = true; sugWrap.style.display = 'none'; chosenWrap.style.display = '';
        await loadU().catch((e) => { uInfo.textContent = '✗ ' + (e.message || e); });
      });
      // Mặc định: chọn gợi ý đầu tiên (rack đầu tiên còn chỗ phù hợp)
      async function pickFirstFreeRack() {
        uInfo.textContent = '⏳ Đang tìm rack còn vị trí trống…';
        const out = await loadSuggestions();
        uInfo.textContent = out && out.length ? '' : 'Không tìm thấy rack trống trong 25 rack đầu của zone này — chọn zone/rack khác.';
      }
      f.location.addEventListener('change', async () => { try { await loadChain('dc'); await loadSuggestions(); } catch (e) { uInfo.textContent = '✗ ' + (e.message || e); } });
      f.dc.addEventListener('change', async () => { try { await loadChain('room'); await loadSuggestions(); } catch (e) { uInfo.textContent = '✗ ' + (e.message || e); } });
      f.room.addEventListener('change', async () => { try { await loadChain('zone'); await loadSuggestions(); } catch (e) { uInfo.textContent = '✗ ' + (e.message || e); } });
      f.zone.addEventListener('change', async () => { try { await loadChain('rack'); await loadSuggestions(); } catch (e) { uInfo.textContent = '✗ ' + (e.message || e); } });
      f.u.addEventListener('change', reserve);
      f.rack.addEventListener('change', () => loadU().catch((e) => { uInfo.textContent = '✗ ' + (e.message || e); }));
      f.position.addEventListener('change', () => loadU().catch((e) => { uInfo.textContent = '✗ ' + (e.message || e); }));
      f.type.addEventListener('change', async () => { await loadTemplates(); loadU().catch(() => {}); loadSuggestions().catch(() => {}); });
      f.template.addEventListener('change', () => { syncTemplate(); loadU().catch(() => {}); loadSuggestions().catch(() => {}); });

      const run = async (send) => {
        status.innerHTML = '';
        const tp = curTemplate();
        const miss = [];
        if (!f.type.value) miss.push('Device Type'); if (!tp) miss.push('Device Template');
        if (!(Number(f.numPower.value) >= 1 && Number(f.numPower.value) <= 12)) miss.push('Số nguồn (1–12)');
        if (!f.from.value || !f.to.value) miss.push('Thời hạn thiết bị');
        if (isDed) { if (!f.brand.value.trim()) miss.push('Brand Name'); if (!f.delivery.value) miss.push('Ngày hàng vào kho'); if (!ram.valid() || !hdd.valid()) miss.push('Dòng RAM/HDD (Tên, Dung lượng, Số lượng)'); }
        if (!picked) miss.push('Vị trí trống (chọn ở ô Gợi ý)'); else { if (!f.rack.value) miss.push('Rack'); if (!f.u.value) miss.push('Position U'); }
        if (miss.length) { line('✗ Thiếu/sai: ' + miss.join(', '), true); return; }
        const sizeLbl = (tp.nameWithHeight || '').match(/\((\d+)\s*U\)/i);
        if (sizeLbl && Number(sizeLbl[1]) !== Number(tp.deviceSize)) { line(`✗ Kích thước template ${sizeLbl[1]}U không khớp thiết bị ${tp.deviceSize}U.`, true); return; }
        const txt = (el) => el.selectedOptions[0]?.textContent || '';
        const body = {
          idcToken: await getCachedOrFreshIdcToken(d3Email()), deviceId: dev.id,
          deviceInfoJson: JSON.stringify({
            ipNumber: Number(f.ipNumber.value), bandwidthLocal: f.bwLocal.value || null, bandwidthInter: f.bwInter.value || null, netWorkSocket: f.socket.value || null,
            internetCable: f.cable.value || null, firewallAdd: Number(f.firewall.value), cpanelAdd: Number(f.cpanel.value), ipNotFree: f.ipNotFree.value || null, ipFree: f.ipFree.value || null,
            osAdd: f.os.value || null, deviceType: Number(f.type.value), deviceTemplate: Number(tp.id), deviceSize: Number(tp.deviceSize), numPowerSources: Number(f.numPower.value),
            descriptionTech: f.note.value || null, ipAddress: f.ip.value || null, fromDateDevice: f.from.value, toDateDevice: f.to.value,
            ...(isDed ? { brandName: f.brand.value.trim(), cpu: f.cpu.value.trim() || null, deliveryDate: f.delivery.value } : {}),
          }),
          nocStartInfoJson: JSON.stringify({
            nocLocationId: Number(f.location.value), nocLocationName: txt(f.location), nocDataCenterId: Number(f.dc.value), nocDataCenterName: txt(f.dc),
            nocRoomId: Number(f.room.value), nocRoomName: txt(f.room), nocZoneId: Number(f.zone.value), nocZoneName: txt(f.zone),
            nocRackId: Number(f.rack.value), nocRackName: txt(f.rack), positionU: Number(f.u.value), position: f.position.value,
          }),
          registeredDevicesJson: JSON.stringify([...(isDed ? [...ram.get(), ...hdd.get()] : []), { id: (dev.registeredDevices || []).find((x) => x.type === 4)?.id ?? 0, name: 'Công suất 1 nguồn (W)', storgageCapacity: tp.maxPower, unit: 'W', type: 4 }]),
          nocDeviceTypeId: Number(f.type.value), nocDeviceTypeName: txt(f.type), nocDeviceTemplateId: Number(tp.id), nocDeviceTemplateName: tp.nameWithHeight || tp.name, sendToFtel: send,
        };
        btns.forEach((b) => { b.disabled = true; });
        const l = line(send ? '⏳ Cập nhật thiết bị + gửi qua FTEL-IDC…' : '⏳ Cập nhật thiết bị…');
        try {
          await api.generate('idc.deploy-device', body);
          l.textContent = `✓ ${dev.deviceName}: đã cập nhật và gửi qua FTEL-IDC (U${f.u.value} ${f.position.value} · ${txt(f.rack)})`;
          d3Unreject(devKey); lock(); // giữ nguyên dữ liệu, khóa toàn bộ trường, ẩn nút gửi
        } catch (e) { l.textContent = '✗ ' + (e.message || e); l.classList.add('is-error'); btns.forEach((b) => { b.disabled = false; }); }
      };
      const bSend = UI.h('button', { class: 'btn-generate', type: 'button', onclick: () => run(true) }, 'Cập nhật & gửi qua FTEL-IDC');
      const btns = [bSend];

      // Thông tin còn lại gom cụm (bấm tiêu đề để xổ xuống / gom lại)
      const devMore = collapsible('THÔNG TIN KHÁC (công suất, số nguồn, IP, băng thông…)', [
        UI.h('div', { class: 'field-grid' }, field('Công suất 1 nguồn (W)', f.power, 'theo template'), field('Số nguồn *', f.numPower, '1–12')),
        UI.h('div', { class: 'field-grid' }, field('Số lượng IP', f.ipNumber), field('IP Address', f.ip)),
        UI.h('div', { class: 'field-grid' }, field('Băng thông Internet trong nước', f.bwLocal), field('Băng thông Internet quốc tế', f.bwInter)),
        UI.h('div', { class: 'field-grid' }, field('Ổ cắm mạng', f.socket), field('Dây mạng', f.cable)),
        UI.h('div', { class: 'field-grid' }, field('Firewall *', f.firewall), field('Cpanel/Direct Admin/Plesk *', f.cpanel)),
        UI.h('div', { class: 'field-grid' }, field('IP tính phí', f.ipNotFree), field('IP không tính phí', f.ipFree)),
        field('Thông tin cài đặt ban đầu', f.os),
        field('Ghi chú kỹ thuật', f.note),
        ...(isDed ? [
          UI.h('div', { class: 'll-panel-title', style: 'margin-top:12px' }, 'DEDICATED · CẤU HÌNH MÁY CHỦ'),
          UI.h('div', { class: 'field-grid' }, field('Brand Name (HP/Dell/Cisco) *', f.brand), field('CPU', f.cpu)),
          field('Ngày hàng vào kho *', f.delivery),
          UI.h('div', { class: 'field-label' }, 'RAM chi tiết'), ram.el,
          UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => ram.add() }, '+ Thêm RAM'),
          UI.h('div', { class: 'field-label', style: 'margin-top:8px' }, 'HDD chi tiết'), hdd.el,
          UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => hdd.add() }, '+ Thêm HDD'),
        ] : []),
      ], false);
      const body = UI.h('div', {},
        UI.h('div', { class: 'field-grid' }, field('Device Type *', f.type), field('Device Template *', f.template)),
        field('Kích thước (U)', f.size, 'tự load theo Device Type/Template, không chỉnh sửa'),
        UI.h('div', { class: 'field-grid' }, field('Thời hạn thiết bị — từ ngày *', f.from), field('Thời hạn thiết bị — tới ngày *', f.to)),
        devMore.head, devMore.body,
        UI.h('div', { class: 'll-panel-title', style: 'margin-top:12px' }, 'THÔNG TIN ĐỊA CHỈ TRIỂN KHAI'),
        UI.h('div', { class: 'field-grid' }, field('Location *', f.location), field('Data Center *', f.dc)),
        UI.h('div', { class: 'field-grid' }, field('Room *', f.room), field('Zone *', f.zone)),
        sugWrap, chosenWrap, uInfo,
        UI.h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-top:10px' }, bSend),
        status);
      chosenWrap.append(
        UI.h('div', { class: 'field-grid' }, field('Rack *', f.rack), field('Vị trí đặt *', f.position)),
        field('Gợi ý vị trí trống *', f.u),
        resetBtn);
      // Mỗi thiết bị là một khối riêng: bấm tiêu đề để xổ xuống / đóng lại
      // Trạng thái thiết bị: đã gửi → NOC; RACA duyệt xong → IDC chuyển PENDING/ACTIVE/OK/DONE → hiển thị "Đang hoạt động"; bị từ chối → "FTEL IDC từ chối"
      const STATUS_LABEL = { NEW: 'Mới', NOC: 'Đã gửi sang FTEL IDC', PENDING: 'Đang hoạt động', ACTIVE: 'Đang hoạt động', OK: 'Đang hoạt động', DONE: 'Đang hoạt động',
        NOTOK: 'FTEL IDC từ chối', REJECT: 'FTEL IDC từ chối', REMOVE: 'FTEL IDC từ chối', REDEPLOY: 'FTEL IDC từ chối' };
      const statusLbl = UI.h('span', { class: 'hint', style: 'margin-left:auto;font-weight:600' }, '');
      const arrow = UI.h('span', {}, '▾');
      const setStatus = (code) => { statusLbl.textContent = 'Trạng thái: ' + (STATUS_LABEL[String(code || '').toUpperCase()] || code || '?'); };
      const head = UI.h('div', { class: 'll-panel-title', style: 'cursor:pointer;display:flex;align-items:center;gap:8px;user-select:none' }, arrow, `THIẾT BỊ ${dev.deviceName || dev.id}`, statusLbl);
      const setOpen = (o) => { body.style.display = o ? '' : 'none'; arrow.textContent = o ? '▾' : '▸'; };
      head.addEventListener('click', () => setOpen(body.style.display === 'none'));
      const panel = UI.h('section', { class: 'll-panel' }, head, body);
      const devKey = String(dev.deviceName || '').toUpperCase();
      if (editable) d3Unreject(devKey); // thiết bị gửi lại (trạng thái Mới) thì bỏ dấu "từ chối" cũ
      const effStatus = (code) => (d3Rejected.has(devKey) ? 'REJECT' : d3Approved.has(devKey) ? 'ACTIVE' : code);
      setStatus(effStatus(dev.deviceStatus));
      d3PanelHooks.set(devKey, (code) => setStatus(code));
      function lock(code) {
        body.querySelectorAll('input,select,button').forEach((e) => { e.disabled = true; });
        bSend.style.display = 'none'; resetBtn.style.display = 'none';
        picked = true; sugWrap.style.display = 'none'; chosenWrap.style.display = '';
        setStatus(effStatus(code || 'NOC'));
      }
      async function initLocked() { // thiết bị đã gửi: hiển thị đúng dữ liệu đã lưu
        if (dev.deviceType && [...f.type.options].some((o) => o.value === String(dev.deviceType))) f.type.value = String(dev.deviceType);
        await loadTemplates();
        if (dev.deviceTemplate && [...f.template.options].some((o) => o.value === String(dev.deviceTemplate))) { f.template.value = String(dev.deviceTemplate); syncTemplate(); }
        if (dev.nocLocationId) f.location.value = String(dev.nocLocationId);
        const chain = [[f.dc, 'api/master-data/noc/data-centers?locationId=' + f.location.value, dev.nocDataCenterId], [f.room, null, dev.nocRoomId], [f.zone, null, dev.nocZoneId], [f.rack, null, dev.nocRackId]];
        const urls = ['api/master-data/noc/data-centers?locationId=', 'api/master-data/noc/rooms?dataCenterId=', 'api/master-data/noc/zones?roomId=', 'api/master-data/noc/racks?zoneId='];
        let prev = f.location.value;
        for (let i = 0; i < chain.length; i++) {
          const [el, , id] = chain[i];
          fill(el, await d3Get(urls[i] + prev), (x) => [x.id, x.name]);
          if (id && ![...el.options].some((o) => o.value === String(id))) el.appendChild(opt(id, String(id)));
          if (id) el.value = String(id);
          prev = el.value;
        }
        f.position.value = dev.position === 'Rear' ? 'Rear' : 'Front';
        f.u.innerHTML = ''; f.u.appendChild(opt(dev.positionU ?? '', dev.positionU != null ? `U${dev.positionU}${dev.deviceSize > 1 ? ` (chiếm U${dev.positionU - dev.deviceSize + 1}–U${dev.positionU})` : ''}` : '—'));
        uInfo.textContent = '';
        lock(dev.deviceStatus);
      }
      setOpen(false); // mặc định đóng, bấm tiêu đề để mở
      // khởi tạo mặc định (async) — chỉ chạy khi mở khối lần đầu: phiếu nhiều thiết bị không phải quét rack cho tất cả cùng lúc
      let inited = false;
      const initOnce = () => { if (inited) return; inited = true; init(); };
      head.addEventListener('click', initOnce);
      const init = () => (async () => {
        try {
          if (!editable) { await initLocked(); return; }
          await loadTemplates();
          if (dev.nocLocationId && [...f.location.options].some((o) => o.value === String(dev.nocLocationId))) f.location.value = String(dev.nocLocationId);
          await loadChain('dc', dev.nocDataCenterId);
          await pickFirstFreeRack();
        } catch (e) { uInfo.textContent = '✗ ' + (e.message || e); }
      })();
      return panel;
    }
    d3.ticket.addEventListener('change', d3LoadDevices);
    // làm nóng token IDC + danh mục dùng chung ngay khi mở trang → lần tải mã yêu cầu/thiết bị đầu tiên không phải chờ đăng nhập
    (async () => { try { const [ty, lo] = await Promise.all([d3Get('api/master-data/noc/device-types'), d3Get('api/master-data/noc/locations')]); d3Cache.types = d3Cache.types || ty; d3Cache.locations = d3Cache.locations || lo; } catch (e) { /* bỏ qua, tải lại khi cần */ } })();
    d3.status.addEventListener('change', d3LoadList);
    [d3.opp, d3.contract].forEach((e) => e.addEventListener('change', d3LoadList));
    d3.account.addEventListener('change', () => { d3Cache.types = null; d3Cache.locations = null; d3Cache.templates.clear(); d3LoadList(); });

    const step3 = UI.h('div', { class: 'gen-body ll-step2' },
      UI.h('div', { class: 'll-step2-head' },
        UI.h('div', { class: 'll-step-eyebrow' }, 'Bước 2'),
        UI.h('h3', { class: 'll-step2-title' }, 'TRIỂN KHAI TẠI IDC')),
      UI.h('section', { class: 'll-panel' },
        UI.h('div', { class: 'll-panel-title' }, 'TÀI KHOẢN KỸ THUẬT & MÃ YÊU CẦU'),
        field('Tài khoản kỹ thuật IDC', d3.account, 'nhập tên tài khoản, tự thêm @fpt.com (cần có quyền màn Triển khai)'),
        field('Mã cơ hội', d3.opp, 'tự điền khi tạo HĐ/PL thành công'),
        UI.h('div', { class: 'field-grid' }, field('Trạng thái', d3.status), field('Mã yêu cầu (YC) *', d3.ticket)),
        d3Info),
      d3Devices, d3Status);


    // ======================= Bước 3 — Duyệt phiếu tại RACA (http://172.27.131.227:5000) =======================
    // Đăng nhập OTP (send-otp → verify-otp), phiên lưu localStorage theo email để F5 không phải đăng nhập lại (chỉ nhập lại khi hết phiên).
    // Luồng duyệt: deployment-new (chờ phản hồi FTI) → accept-feedback (OK - Thiết bị up đúng quy định) → deployment-new/pending → accept-device {deviceId, deploymentId}.
    // Phiên RACA DÙNG CHUNG do server giữ (RacaSessionStore): 1 người đăng nhập OTP thì mọi người dùng tool dùng luôn, không lưu token ở trình duyệt.
    const r3 = {
      account: inp('VanMTT3'), otp: inp('', { placeholder: 'Mã OTP (≥ 8 ký tự)', autocomplete: 'off' }),
      location: UI.h('select', { class: 'app-select' }),
      reason: UI.h('select', { class: 'app-select' }), power: num(1, { min: 1, max: 12 }), note: inp('Triển khai tự động qua tool'),
    };
    const r3Email = () => toLoginEmail(r3.account.value.trim());
    const r3Status = UI.h('div', { class: 'autoflow-status' });
    const r3Info = UI.h('div', { class: 'hint', style: 'display:block;margin:6px 0;font-size:11px;line-height:1.3' }, '');
    const r3List = UI.h('div', {});
    let r3Items = []; // { key, stage: 'feedback'|'pending', deploymentId, deviceISC, ... }
    const r3Sel = new Set();

    async function racaCall(method, path, body, withSession = true) {
      const email = r3Email();
      try {
        const res = await api.generate('raca.call', { method, path, email: (withSession || path === '/verify-otp') ? (email || '') : '', bodyJson: body ? JSON.stringify(body) : '' });
        return res.result.data.data;
      } catch (e) {
        if (withSession && /Hết phiên đăng nhập RACA|Chưa đăng nhập RACA/.test(String(e.message || e))) { r3Logged = false; r3Apply(); }
        throw e;
      }
    }
    let r3Logged = false;
    const r3LoginBox = UI.h('div', {});
    const r3SendBtn = UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button' }, 'Gửi OTP');
    const r3LoginBtn = UI.h('button', { class: 'btn-generate', type: 'button' }, 'Đăng nhập');
    const r3Msg = (txt, err) => { r3Info.textContent = txt; r3Info.style.color = err ? 'var(--danger, #ff6b6b)' : ''; };
    function r3Apply() {
      const email = r3Email();
      r3LoginBox.style.display = r3Logged ? 'none' : '';
      r3SendBtn.style.display = r3Logged ? 'none' : '';
      r3Panel2.style.display = r3Logged ? '' : 'none';
      if (r3Logged) r3Msg(`✓ Đã đăng nhập RACA: ${email} (phiên dùng chung — mọi người dùng tool đều dùng được, không cần đăng nhập lại)`, false);
      else r3Msg(email ? `Chưa đăng nhập ${email}. Bấm "Gửi OTP" rồi nhập mã.` : 'Nhập tài khoản.', false);
    }
    // Hỏi server phiên dùng chung: lần đầu (initial) lấy luôn tài khoản đang đăng nhập để mọi người cùng dùng
    async function r3Refresh(initial) {
      try {
        const st = (await api.generate('raca.call', { method: 'GET', path: '/__status', email: initial ? '' : (r3Email() || '') })).result.data.data;
        if (initial && st.loggedIn && st.email) r3.account.value = String(st.email).replace(/@fpt\.com$/i, '');
        r3Logged = !!st.loggedIn;
      } catch (e) { r3Logged = false; }
      r3Apply();
      if (r3Logged) r3LoadLocations();
    }
    r3SendBtn.addEventListener('click', async () => {
      const email = r3Email(); if (!email) { r3Msg('Nhập tài khoản.', true); return; }
      r3SendBtn.disabled = true;
      try { const r = await racaCall('POST', '/send-otp', { email }, false); r3Msg(`✓ ${r.msg || 'Đã gửi OTP'} tới ${email} (${r.sendMethod || 'chat/mail'}) — nhập mã OTP rồi bấm Đăng nhập.`, false); }
      catch (e) { r3Msg('✗ ' + (e.message || e), true); }
      r3SendBtn.disabled = false;
    });
    r3LoginBtn.addEventListener('click', async () => {
      const email = r3Email(); const otp = r3.otp.value.trim();
      if (!email) { r3Msg('Nhập tài khoản.', true); return; }
      if (otp.length < 8) { r3Msg('Mã OTP phải có ít nhất 8 ký tự.', true); return; }
      r3LoginBtn.disabled = true;
      try {
        const r = await racaCall('POST', '/verify-otp', { email, otp }, false);
        if (!r || !r.loggedIn) throw new Error('Sai mã OTP.');
        r3.otp.value = ''; r3LocLoaded = null; r3Refresh(false);
      } catch (e) { r3Msg('✗ ' + (e.message || e), true); }
      r3LoginBtn.disabled = false;
    });
    r3.account.addEventListener('change', () => { r3LocLoaded = null; r3Refresh(false); });

    const r3Reasons = new Map();
    let r3LocLoaded = null;
    async function r3LoadLocations() {
      if (r3LocLoaded === r3Email()) return;
      try {
        const locs = await racaCall('GET', '/locations?pageSize=-1');
        const prev = r3.location.value;
        r3.location.innerHTML = ''; r3.location.appendChild(opt('', '— Chọn Location —'));
        (Array.isArray(locs) ? locs : locs.data || []).forEach((l) => r3.location.appendChild(opt(l.locationId, String(l.locationName).replace(/\s+/g, ' '))));
        if (prev) r3.location.value = prev;
        r3LocLoaded = r3Email();
        // Chọn nguyên nhân phản hồi cho FTI (reasons loại "Up-new thiết bị" như màn Triển khai mới của RACA)
        const rs = asArr(await racaCall('GET', '/reasons?pageSize=-1')).filter((x) => x.typeId === 3 && x.status === 1);
        const prevR = r3.reason.value;
        r3.reason.innerHTML = ''; r3Reasons.clear();
        rs.sort((x, y) => (x.key === y.key ? 0 : x.key === 'OK' ? -1 : 1)).forEach((x) => { r3Reasons.set(String(x.reasonId), x); r3.reason.appendChild(opt(x.reasonId, `${x.key} - ${String(x.info).replace(/\s+/g, ' ')}`)); });
        r3.reason.value = prevR && r3Reasons.has(prevR) ? prevR : (r3Reasons.has('1') ? '1' : (r3.reason.options[0] ? r3.reason.options[0].value : ''));
      } catch (e) { r3Msg('✗ Tải Location lỗi: ' + (e.message || e), true); }
    }

    const fmtLocal = (d) => { const z = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`; };
    const asArr = (r) => (Array.isArray(r) ? r : (r && r.data) || []);
    // Phạm vi: CHỈ thiết bị của cơ hội/hợp đồng đang làm ở Bước 1–2 (mã TB lấy từ các mã yêu cầu IDC của cơ hội/hợp đồng đó)
    async function r3Scope() {
      const opp = d3.opp.value.trim().toUpperCase(), contract = d3.contract.value.trim().toUpperCase();
      if (!opp && !contract) return null;
      const q = 'api/bms/deploy?pageNumber=1&pageSize=100' + (opp ? `&opportunityId=${encodeURIComponent(opp)}` : '') + (contract ? `&contractNumber=${encodeURIComponent(contract)}` : '');
      const data = await d3Get(q);
      const tickets = (data && data.items) || [];
      const names = new Set();
      for (const t of tickets) { const devs = await d3Get('api/devices/bms/' + t.id); (devs || []).forEach((d) => { if (d.deviceName) names.add(String(d.deviceName).toUpperCase()); }); }
      return { opp, contract, tickets: tickets.length, names };
    }
    let r3Seq = 0;
    async function r3LoadDevices() {
      const seq = ++r3Seq;
      r3List.innerHTML = ''; r3Items = []; r3Sel.clear();
      const loc = r3.location.value; if (!loc) return;
      r3List.appendChild(UI.h('div', { class: 'hint' }, '⏳ Đang tải thiết bị đã gửi sang FTEL IDC…'));
      try {
        const scope = await r3Scope();
        if (seq !== r3Seq) return;
        if (!scope) { r3List.innerHTML = ''; r3List.appendChild(UI.h('div', { class: 'hint' }, 'Chưa có cơ hội/hợp đồng — hoàn tất Bước 1–2 (hoặc nhập Mã cơ hội / Số hợp đồng ở Bước 2) để tải thiết bị cần duyệt.')); return; }
        const [a, b] = await Promise.all([
          racaCall('GET', `/deployment-new?locationId=${loc}&logFeedbackStatus=0&pageSize=-1`),
          racaCall('GET', `/deployment-new/pending?locationId=${loc}&pageSize=-1`),
        ]);
        if (seq !== r3Seq) return;
        const pend = asArr(b);
        const pendIds = new Set(pend.map((x) => x.deploymentId));
        const parse = (x) => { try { return JSON.parse(x.dataBody || '{}'); } catch (e) { return {}; } };
        const items = [];
        pend.forEach((x) => { const d = parse(x); items.push({ stage: 'pending', deploymentId: x.deploymentId, deviceId: x.deviceId, deviceISC: x.deviceISC, service: x.serviceTypeName || d.serviceTypeName, serviceTypeId: x.serviceTypeId, contract: x.contractId || d.contractNumber, place: `${x.codeRoom || ''}.${x.rackName || ''}.${x.position || ''}-U${x.positionU}(${x.height || ''})`, received: x.receivedDate, tpl: x.deviceTemplateName }); });
        asArr(a).forEach((x) => { if (pendIds.has(x.deploymentId)) return; const d = parse(x); items.push({ stage: 'feedback', deploymentId: x.deploymentId, deviceISC: x.deviceISC, service: d.serviceTypeName, serviceTypeId: x.serviceTypeId, contract: x.contractId || d.contractNumber, place: `${d.nocRoomName || ''}.${d.nocRackName || ''}.${d.nocPosition || ''}-U${d.positionU}(${d.deviceSize || ''})`, received: x.receivedDate, tpl: d.nocDeviceTemplateName }); });
        r3Items = items.filter((x) => scope.names.has(String(x.deviceISC).toUpperCase()));
        r3Items.forEach((x) => r3Sel.add(x.deploymentId)); // mặc định tích hết mã thiết bị của cơ hội/hợp đồng, bỏ tích mã không muốn duyệt
        r3Scope.last = `${scope.opp ? 'cơ hội ' + scope.opp : ''}${scope.opp && scope.contract ? ' · ' : ''}${scope.contract ? 'HĐ ' + scope.contract : ''} (${scope.tickets} mã yêu cầu, ${scope.names.size} thiết bị)`;
        r3Render();
      } catch (e) { if (seq !== r3Seq) return; r3List.innerHTML = ''; r3List.appendChild(UI.h('div', { class: 'autoflow-line is-error' }, '✗ ' + (e.message || e))); }
    }
    function r3Render() {
      r3List.innerHTML = '';
      const shown = r3Items;
      r3List.appendChild(UI.h('div', { class: 'hint' }, `Mã thiết bị cần duyệt — phạm vi: ${r3Scope.last || ''}. Tích/bỏ tích để chọn mã duyệt; mã duyệt xong sẽ không còn hiện.`));
      if (!shown.length) { r3List.appendChild(UI.h('div', { class: 'hint' }, r3Items.length ? 'Không có thiết bị khớp bộ lọc.' : 'Location này chưa có thiết bị nào của cơ hội/hợp đồng đã gửi sang FTEL IDC (chọn Location khác hoặc gửi thiết bị ở Bước 2).')); return; }
      const all = UI.h('input', { type: 'checkbox' });
      all.checked = shown.every((x) => r3Sel.has(x.deploymentId));
      all.addEventListener('change', () => { shown.forEach((x) => (all.checked ? r3Sel.add(x.deploymentId) : r3Sel.delete(x.deploymentId))); r3Render(); });
      const rows = shown.map((x) => {
        const cb = UI.h('input', { type: 'checkbox' }); cb.checked = r3Sel.has(x.deploymentId);
        cb.addEventListener('change', () => { cb.checked ? r3Sel.add(x.deploymentId) : r3Sel.delete(x.deploymentId); r3Count.textContent = `Đã chọn ${r3Sel.size} thiết bị`; });
        return UI.h('tr', {}, UI.h('td', {}, cb), UI.h('td', {}, x.deviceISC), UI.h('td', {}, x.service || ''), UI.h('td', {}, x.contract || ''), UI.h('td', {}, x.place), UI.h('td', {}, x.tpl || ''),
          UI.h('td', {}, x.stage === 'pending' ? 'Chờ Admin-IDC duyệt' : 'Chờ phản hồi FTI'));
      });
      const r3Count = UI.h('div', { class: 'hint' }, `Đã chọn ${r3Sel.size} thiết bị (${shown.length}/${r3Items.length} thiết bị)`);
      r3List.appendChild(UI.h('div', { style: 'overflow:auto;max-height:360px' }, UI.h('table', { class: 'll-table', style: 'width:100%;font-size:12px' },
        UI.h('thead', {}, UI.h('tr', {}, UI.h('th', {}, all), ...['Mã thiết bị', 'Dịch vụ', 'Mã HĐ', 'Vị trí', 'Device Template', 'Trạng thái RACA'].map((t) => UI.h('th', {}, t)))),
        UI.h('tbody', {}, ...rows))), r3Count);
    }
    r3.location.addEventListener('change', r3LoadDevices);
    [d3.opp, d3.contract].forEach((e) => e.addEventListener('change', () => { if (r3.location.value) r3LoadDevices(); }));

    const r3ApproveBtn = UI.h('button', { class: 'btn-generate', type: 'button' }, 'Duyệt phiếu');
    r3ApproveBtn.addEventListener('click', async () => {
      r3Status.innerHTML = ''; const line = lineOf(r3Status);
      const chosen = r3Items.filter((x) => r3Sel.has(x.deploymentId));
      if (!chosen.length) { line('✗ Chọn ít nhất 1 thiết bị để duyệt.', true); return; }
      r3ApproveBtn.disabled = true;
      const loc = r3.location.value;
      try {
        for (const x of chosen) {
          const l = UI.h('div', { class: 'autoflow-line' }, `⏳ ${x.deviceISC}: đang duyệt…`); r3Status.appendChild(l);
          try {
            let devId = x.deviceId;
            const rs = r3Reasons.get(r3.reason.value);
            if (!rs) throw new Error('chưa chọn nguyên nhân phản hồi cho FTI');
            if (rs.key !== 'OK') {
              // NOT-OK: chỉ phản hồi FTI (reject-feedback), KHÔNG duyệt tiếp ở Bảng thiết bị chờ duyệt cho Admin-IDC
              if (x.stage !== 'feedback') throw new Error('phiếu đã phản hồi OK và đang chờ Admin-IDC — không phản hồi NOT-OK ở bước này');
              await racaCall('POST', '/deployment-new/reject-feedback', { deploymentId: x.deploymentId, deviceISC: x.deviceISC, descriptionAction: r3.note.value || null, statusFeedBack: 'NOTOK', serviceTypeId: x.serviceTypeId, rackRentId: null, reasonId: Number(rs.reasonId) });
              d3MarkRejected(x.deviceISC); // Bước 2 → "FTEL IDC từ chối"
              l.textContent = `✓ ${x.deviceISC}: đã phản hồi NOT-OK (${rs.info}) — không duyệt tiếp; Bước 2 đã đổi trạng thái thành "FTEL IDC từ chối"`;
              continue;
            }
            if (x.stage === 'feedback') {
              // Bước "Phản hồi FTI": OK - Thiết bị up đúng quy định (reasonId 1); thời gian triển khai phải sau thời gian nhận phiếu
              const recv = new Date(x.received); const start = new Date(recv.getTime() + 60000);
              const end = new Date(Math.max(start.getTime() + 60000, Math.min(Date.now(), start.getTime() + 30 * 60000)));
              await racaCall('POST', '/deployment-new/accept-feedback', {
                deploymentId: x.deploymentId, descriptionAction: r3.note.value || null, numberPower: Number(r3.power.value) || 1,
                startTime: fmtLocal(start), endTime: fmtLocal(end), colleague: null, deviceISC: x.deviceISC, statusFeedBack: 'OK', rackRentId: null,
                serviceTypeId: x.serviceTypeId, reasonId: Number(rs.reasonId),
              });
              const pend = asArr(await racaCall('GET', `/deployment-new/pending?locationId=${loc}&pageSize=-1`));
              const row = pend.find((p) => p.deploymentId === x.deploymentId);
              if (!row) throw new Error('đã phản hồi FTI nhưng chưa thấy phiếu trong Bảng thiết bị chờ duyệt cho Admin-IDC');
              devId = row.deviceId;
            }
            // Bảng chờ duyệt Admin-IDC → icon check ("Đồng ý")
            await racaCall('POST', '/deployment-new/accept-device', { deviceId: devId, deploymentId: x.deploymentId });
            d3MarkApproved(x.deviceISC); // Bước 2 → "Đang hoạt động"
            l.textContent = `✓ ${x.deviceISC}: đã duyệt hoàn tất phiếu (${x.deploymentId}) — Bước 2 đã đổi trạng thái thành "Đang hoạt động"`;
          } catch (e) { l.textContent = `✗ ${x.deviceISC}: ${e.message || e}`; l.classList.add('is-error'); }
        }
      } finally { r3ApproveBtn.disabled = false; r3LoadDevices(); }
    });

    const r3Panel2 = UI.h('div', {},
      field('Location', r3.location, 'load theo Location của IDC; chọn xong sẽ tải mã thiết bị của cơ hội/hợp đồng ở Bước 2 đã gửi sang FTEL IDC'),
      field('Chọn nguyên nhân phản hồi cho FTI *', r3.reason, 'OK → duyệt tiếp ở Bảng thiết bị chờ duyệt cho Admin-IDC; NOT-OK → chỉ phản hồi, không duyệt tiếp'),
      UI.h('div', { class: 'field-grid' }, field('Số nguồn thiết bị', r3.power, 'dùng khi phản hồi FTI (OK)'), field('Ghi chú cho FTI', r3.note)),
      r3List,
      UI.h('div', { style: 'margin-top:10px;display:flex;gap:8px' }, r3ApproveBtn, UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => r3LoadDevices() }, '↻ Tải lại')),
      r3Status);
    const step4 = UI.h('div', { class: 'gen-body ll-step2' },
      UI.h('div', { class: 'll-step2-head' },
        UI.h('div', { class: 'll-step-eyebrow' }, 'Bước 3'),
        UI.h('h3', { class: 'll-step2-title' }, 'DUYỆT PHIẾU TẠI RACA')),
      UI.h('section', { class: 'll-panel' },
        UI.h('div', { class: 'll-panel-title' }, 'ĐĂNG NHẬP RACA'),
        UI.h('div', { style: 'display:flex;gap:8px;align-items:flex-end' },
          UI.h('div', { style: 'flex:1;min-width:0' }, field('Account thực hiện', r3.account, 'nhập tên tài khoản, tự thêm @fpt.com')),
          UI.h('div', { style: 'margin-bottom:2px' }, r3SendBtn)),
        r3LoginBox, r3Info),
      UI.h('section', { class: 'll-panel' }, UI.h('div', { class: 'll-panel-title' }, 'CHỌN THIẾT BỊ CẦN DUYỆT'), r3Panel2));
    r3LoginBox.append(field('Mã OTP', r3.otp, 'bấm "Gửi OTP" để nhận mã qua chat/mail'), UI.h('div', { style: 'display:flex;gap:8px;margin:6px 0' }, r3LoginBtn));
    r3Refresh(true);

    host.appendChild(UI.h('div', { class: 'master-grid' },
      UI.h('article', { class: 'gen-card' },
        UI.h('header', { class: 'gen-header' },
          UI.h('div', { class: 'gen-eyebrow' }, UI.h('span', { class: 'dot' }), 'Opportunity'),
          UI.h('h3', { class: 'gen-title' }, 'IDC — Trung tâm dữ liệu'),
          UI.h('p', { class: 'gen-signature' }, 'Bước 1: nhập Mã cơ hội (nhóm Trung tâm dữ liệu) → "Thêm chi tiết" (Location/Data Center… từ tool IDC) + điều khoản HĐ/PL → BGĐ + CM duyệt. Bước 2: tài khoản kỹ thuật triển khai tại IDC. Hiện hỗ trợ Colocation và Dedicated.')),
        step2, step3, step4)));
  }

  /**
   * Simple 2-page router (Home "/" / Ivoice "/ivoice") — real address-bar
   * URL via the History API (user request 2026-09-03), not just a JS
   * show/hide with no URL change. A direct hit or reload of "/ivoice"
   * itself is handled server-side (see WebConfig#addViewControllers, which
   * forwards it to the same index.html shell) — this just also has to
   * show the right page ON LOAD when landing on that path, and keep
   * back/forward browser buttons working via popstate.
   */
  // Danh sách các service pages (ngoài home)
  const SERVICE_PAGES = ['ivoice', 'sm', 'mes', 'idc', 'll'];

  function showPageFor(pathname) {
    const active = SERVICE_PAGES.find(s => pathname === '/' + s) || null;
    if (active === 'ivoice') renderIvoicePage();
    if (active === 'sm') renderSmPage();
    if (active === 'll') renderLlPage();
    if (active === 'idc') renderIdcPage();

    // Hiện/ẩn home
    const isHome = !active;
    document.getElementById('home-hero').hidden = !isHome;
    document.getElementById('catalog').hidden = !isHome;
    document.getElementById('home-activity-log').hidden = !isHome;

    // Hiện/ẩn từng service page
    SERVICE_PAGES.forEach(s => {
      const el = document.getElementById(s + '-page');
      if (el) el.hidden = (active !== s);
    });

    // Active state cho nav links
    SERVICE_PAGES.forEach(s => {
      const link = document.getElementById('nav-' + s);
      if (link) link.classList.toggle('is-active', active === s);
    });
  }

  function navigateTo(pathname) {
    if (location.pathname !== pathname) history.pushState({}, '', pathname);
    showPageFor(pathname);
    window.scrollTo(0, 0);
  }

  function goToHomePage() { navigateTo('/'); }

  // Nav links
  SERVICE_PAGES.forEach(s => {
    const link = document.getElementById('nav-' + s);
    if (link) link.addEventListener('click', (e) => { e.preventDefault(); navigateTo('/' + s); });
  });
  document.getElementById('nav-home').addEventListener('click', (e) => { e.preventDefault(); goToHomePage(); });

  // Back links từ mỗi service page
  document.querySelectorAll('.service-back').forEach(el => {
    el.addEventListener('click', (e) => { e.preventDefault(); goToHomePage(); });
  });
  // legacy ivoice-back (vẫn giữ để không break)
  const ivoiceBack = document.getElementById('ivoice-back');
  if (ivoiceBack) ivoiceBack.addEventListener('click', (e) => { e.preventDefault(); goToHomePage(); });

  window.addEventListener('popstate', () => showPageFor(location.pathname));
  showPageFor(location.pathname);

  // Fixed lookup identity for registration.lookup — any authenticated BMS
  // account can run that search regardless of assignment (confirmed live
  // 2026-08-25), so reuse the same convention account already used for the
  // CM step instead of asking the user to supply yet another login.
  const HDPL_LOOKUP_EMAIL = 'truongnv64@fpt.com';

  /**
   * Card "Duyệt HĐ/PL (BMS + CM)" — user request 2026-08-27: identify by
   * "Mã YC" (regCode) instead of opportunity code, auto-discover who the
   * assigned BGĐ is (no more manual BGĐ input), auto-login as that BGĐ, and
   * run straight through. Chain: registration.lookup (find opportunityId +
   * registrationId + BGĐ username from regCode) → login as that BGĐ →
   * registration.approve-bms → login as the CM account → registration.approve-cm.
   * Hand-built (not the generic ParamSpec renderer) because it needs its own
   * multi-role login orchestration, same spirit as runPostCreateFlow's
   * per-step loginAs().
   */
  function mountHdPlApprovalCard() {
    const regCodeInput = UI.h('input', { class: 'app-input', type: 'text', placeholder: 'vd: CMR2614586' });
    const cmInput = UI.h('input', { class: 'app-input', type: 'text', value: 'truongnv64' });
    const status = UI.h('div', { class: 'autoflow-status' });

    const addLine = () => {
      const line = UI.h('div', { class: 'autoflow-line' }, '');
      status.appendChild(line);
      return line;
    };

    const field = (labelText, input, hint) => UI.h('label', { class: 'd-block' },
      UI.h('div', { class: 'field-label' },
        UI.h('span', { class: 'lbl' }, labelText),
        hint ? UI.h('span', { class: 'hint' }, hint) : null),
      input);

    const button = UI.h('button', {
      class: 'btn-generate',
      type: 'button',
      onclick: async () => {
        status.innerHTML = '';
        const regCode = regCodeInput.value.trim();
        const cmEmail = toLoginEmail(cmInput.value.trim());
        if (!regCode || !cmEmail) {
          const line = addLine();
          line.textContent = '✗ Điền đủ Mã YC và tài khoản CM';
          line.classList.add('is-error');
          return;
        }

        button.disabled = true;
        try {
          const lookupLine = addLine();
          lookupLine.textContent = `⏳ Đang tra Mã YC ${regCode}…`;
          let opportunityId, bgdUsername;
          try {
            const { token } = await getCachedOrFreshToken(HDPL_LOOKUP_EMAIL);
            const resp = await api.generate('registration.lookup', { bearerToken: token, regCode });
            const d = resp.result.data;
            opportunityId = d.opportunityId;
            bgdUsername = d.bgdUsername;
            lookupLine.textContent = `✓ Tìm thấy ${opportunityId} — BGĐ phụ trách: ${bgdUsername}` + (d.alreadyApproved ? ' (đã duyệt BMS từ trước)' : '');
          } catch (err) {
            lookupLine.textContent = '✗ Tra Mã YC lỗi: ' + (err.message || err);
            lookupLine.classList.add('is-error');
            return;
          }

          const bgdEmail = toLoginEmail(bgdUsername);
          const bmsLine = addLine();
          bmsLine.textContent = `⏳ Đăng nhập BGĐ (${bgdEmail})…`;
          let bgdToken;
          try {
            const { token, cached } = await getCachedOrFreshToken(bgdEmail);
            bgdToken = token;
            bmsLine.textContent = cached ? `✓ Dùng lại token BGĐ (${bgdEmail}, còn hạn)` : `✓ Đăng nhập BGĐ thành công (${bgdEmail})`;
          } catch (err) {
            bmsLine.textContent = '✗ Đăng nhập BGĐ lỗi: ' + (err.message || err);
            bmsLine.classList.add('is-error');
            return;
          }

          const approveLine = addLine();
          approveLine.textContent = '⏳ Đang duyệt HĐ/PL bên BMS…';
          try {
            const resp = await api.generate('registration.approve-bms', { bearerToken: bgdToken, opportunityId });
            approveLine.textContent = `✓ BMS duyệt xong (${resp.result.data.registrations.length} registration)`;
          } catch (err) {
            approveLine.textContent = '✗ Duyệt BMS lỗi: ' + (err.message || err);
            approveLine.classList.add('is-error');
            return;
          }

          const cmLoginLine = addLine();
          cmLoginLine.textContent = `⏳ Đăng nhập CM (${cmEmail})…`;
          let cmToken;
          try {
            const { token, cached } = await getCachedOrFreshCmToken(cmEmail);
            cmToken = token;
            cmLoginLine.textContent = cached ? `✓ Dùng lại token CM (${cmEmail}, còn hạn)` : `✓ Đăng nhập CM thành công (${cmEmail})`;
          } catch (err) {
            cmLoginLine.textContent = '✗ Đăng nhập CM lỗi: ' + (err.message || err);
            cmLoginLine.classList.add('is-error');
            return;
          }

          const line = addLine();
          line.textContent = `⏳ Đang duyệt CM cho ${regCode}…`;
          try {
            const resp = await api.generate('registration.approve-cm', { cmToken, regCode });
            const d = resp.result.data;
            line.textContent = d.skipped
              ? `✓ ${regCode} đã hoàn thành từ trước (hợp đồng ${d.contractNo || '?'})`
              : `✓ ${regCode} duyệt CM xong — hợp đồng ${d.contractNo || '?'} / PL ${d.subContractNo || '?'}`;
          } catch (err) {
            line.textContent = `✗ Duyệt CM lỗi cho ${regCode}: ` + (err.message || err);
            line.classList.add('is-error');
          }
        } finally {
          button.disabled = false;
        }
      },
    }, 'Duyệt HĐ/PL');

    return UI.h('article', { class: 'gen-card' },
      UI.h('header', { class: 'gen-header' },
        UI.h('div', { class: 'd-flex justify-content-between align-items-start gap-2' },
          UI.h('div', null,
            UI.h('div', { class: 'gen-eyebrow' }, UI.h('span', { class: 'dot' }), 'Opportunity'),
            UI.h('h3', { class: 'gen-title' }, 'Duyệt HĐ/PL (BMS + CM)')),
          UI.h('span', { class: 'gen-class' }, 'registration.lookup + approve-bms + -cm')),
        UI.h('p', { class: 'gen-signature' }, 'Tra Mã YC → tự tìm BGĐ phụ trách → duyệt BMS → duyệt CM'),
        UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin-top: 4px;' },
          'Chạy SAU KHI đã tạo yêu cầu đăng ký triển khai (HĐ/PL) bằng tay — tool này chỉ DUYỆT, không tạo.')),
      UI.h('div', { class: 'gen-body' },
        field('Mã YC', regCodeInput, 'mã đăng ký CM, vd CMR2614586'),
        field('Tài khoản CM (duyệt CM)', cmInput, 'mặc định truongnv64'),
        status),
      UI.h('div', { class: 'gen-footer' }, button));
  }

  // Selenium logins are cookie-jar based here (not a single bearer token),
  // so the cache stores the joined "name=value; ..." header string instead
  // of a JWT. Same TTL reasoning as tokenCache/cmTokenCache above.
  const ivoiceSessionCache = new Map(); // email -> { cookieHeader, fetchedAt }

  async function getCachedOrFreshIvoiceSession(email) {
    const cached = ivoiceSessionCache.get(email);
    if (cached && (Date.now() - cached.fetchedAt) < TOKEN_CACHE_TTL_MS) {
      return { cookieHeader: cached.cookieHeader, cached: true };
    }
    const resp = await api.generate('auth.get-ivoice-session-api', { username: email, password: DEFAULT_OTP_PASSWORD });
    const cookieHeader = resp.result.data.cookieHeader;
    ivoiceSessionCache.set(email, { cookieHeader, fetchedAt: Date.now() });
    return { cookieHeader, cached: false };
  }

  // Legacy bms/RegistrationMagt_v12/* area — a SEPARATE cookie jar from
  // ivoiceSessionCache above, confirmed live 2026-09-07: reusing the IVOICE
  // jar against InsertRegistration got a real HTTP 401, and the 2 areas
  // actively wipe each other's cookies within one browser session (user
  // confirmed this matches real browser behavior, not a Selenium artifact —
  // clicking BMS → IVOICE really does cross into a separate auth area). See
  // GetBmsLegacySessionGenerator.java / memory/api-contracts.md.
  // Cache key theo "email|refCode" (KHÔNG chỉ email) — user report 2026-09-07:
  // 2 refCode khác nhau (CH00085443_96442, CH00085444_...) đều fail y hệt
  // "không có quyền thao tác" dù RegistrationId thứ 2 hoàn toàn mới/sạch,
  // và cả 2 lần log đều ghi "Dùng lại session... còn hạn" — tức cookie mint
  // cho refCode ĐẦU TIÊN đang bị TÁI SỬ DỤNG cho refCode SAU, vì cache cũ
  // chỉ khoá theo email. Nếu server gắn phiên FTIBMS-Auth với refCode cụ
  // thể lúc mint (session server-side "đang sửa registration X"), dùng nó
  // cho registration Y khác sẽ bị từ chối đúng như quan sát được — khớp
  // hoàn hảo. Sửa: khoá cache theo cả refCode, luôn re-mint đúng session
  // khi refCode đổi (chấp nhận chậm hơn ~12s mỗi refCode mới, nhưng đúng).
  const bmsLegacySessionCache = new Map(); // "email|refCode" -> { cookieHeader, fetchedAt }

  async function getCachedOrFreshBmsLegacySession(email, refCode) {
    const cacheKey = email + '|' + refCode;
    const cached = bmsLegacySessionCache.get(cacheKey);
    if (cached && (Date.now() - cached.fetchedAt) < TOKEN_CACHE_TTL_MS) {
      return { cookieHeader: cached.cookieHeader, cached: true };
    }
    // Dùng pure API (auth.get-bms-legacy-session-api) — visit CreateRegist 2 lần:
    // lần 1 để lấy FTIBMS-Auth, lần 2 để server set FTIBMS + jwt_token_id.
    // InsertRegistration cần đủ cả 3 cookies — Selenium chỉ poll đến FTIBMS-Auth nên thiếu 2 còn lại → 401.
    const resp = await api.generate('auth.get-bms-legacy-session-api', { username: email, password: DEFAULT_OTP_PASSWORD, refCode });
    const cookieHeader = resp.result.data.cookieHeader;
    bmsLegacySessionCache.set(cacheKey, { cookieHeader, fetchedAt: Date.now() });
    return { cookieHeader, cached: false };
  }

  const smTokenCache = new Map(); // email -> { token, fetchedAt }
  async function getCachedOrFreshSmToken(email) {
    const cached = persistedTokenGet(smTokenCache, 'sm', email);
    if (cached) return { token: cached.token, cached: true };
    // Backend giữ 1 phiên TGT duy nhất: lần đăng nhập SM đầu tiên sau khi khởi động (hoặc khi có đăng nhập chồng nhau)
    // hay trả "Không lấy được CAS ticket" → tự seed lại TGT (đăng nhập BMS) rồi thử lại, không bắt người dùng bấm lần 2.
    let resp;
    for (let attempt = 1; ; attempt++) {
      try { resp = await api.generate('auth.get-sm-token-api', { username: email, password: DEFAULT_OTP_PASSWORD }); break; }
      catch (e) {
        if (attempt >= 4) throw e;
        await new Promise((r) => setTimeout(r, 3000));
        try { await getCachedOrFreshToken(email, { forceRefresh: true }); } catch { /* thử tiếp vòng sau */ }
      }
    }
    const token = resp.result.data.accessToken;
    persistedTokenSet(smTokenCache, 'sm', email, token);
    return { token, cached: false };
  }

  const newCmTokenCache = new Map(); // email -> { token, fetchedAt }
  async function getCachedOrFreshNewCmToken(email) {
    const cached = persistedTokenGet(newCmTokenCache, 'newcm', email);
    if (cached) return { token: cached.token, cached: true };
    const resp = await api.generate('auth.get-new-cm-token', { username: email, password: DEFAULT_OTP_PASSWORD });
    const token = resp.result.data.cmToken;
    persistedTokenSet(newCmTokenCache, 'newcm', email, token);
    return { token, cached: false };
  }

  /**
   * "Ivoice — Tạo yêu cầu HĐ/PL" — MỘT form duy nhất (user request
   * 2026-09-07: "bên dưới điền luôn trong 1 form luôn chứ vậy chi cho
   * lằng nhằng" — trước đó tách 2 card riêng: "Xác định yêu cầu" (Tài
   * khoản Sale/Mã cơ hội/Loại dịch vụ) + "Thêm chi tiết" (mọi thứ còn
   * lại), giao tiếp qua 1 object `identity` với cơ chế `onChange`
   * subscribe. Từ khi 2 card hành động cũ gộp thành 1 nút "Thêm chi tiết"
   * duy nhất, việc tách riêng card định danh không còn cần thiết (không
   * còn 2 card độc lập nào cần "dùng chung" nữa) — gộp thẳng vào đây,
   * dùng biến cục bộ thay vì object/getter/subscribe.
   *
   * 1 nút "Thêm chi tiết" chạy tuần tự CẢ HAI lệnh gọi thật, theo ĐÚNG thứ
   * tự đã xác nhận sống 2026-09-07 (xem walkthrough Chrome đầy đủ trong
   * memory/api-contracts.md):
   *   1. ivoice.create-registration-detail (POST InsertRegistrationIframe
   *      — lưu chi tiết số điện thoại vào IVOICE, tương ứng nút "Thêm chi
   *      tiết" trong Bước 2 "Thông tin dịch vụ")
   *   2. bms.insert-registration (POST InsertRegistration — nút "Tạo" ở
   *      Bước 3 "Xác Nhận Thông Tin" của legacy BMS, đẩy registration sang
   *      "Chờ BGĐ duyệt")
   * (Thứ tự BAN ĐẦU khi mới gộp 2 card hành động là ngược lại — đã sửa
   * sau khi live test cho thấy bmsv2 chặn không cho qua Bước 3 nếu chưa có
   * "Thông tin triển khai", tức bước IVOICE phải chạy trước.)
   *
   * Log hiển thị RAW RESPONSE của cả 2 bước — response thật của cả 2 API
   * này lần đầu quan sát được là qua bài test sống 2026-09-07 (trước đó
   * chỉ có request, vì "Copy as cURL" không chụp response).
   *
   * ListBillingContact/TechRegistrations là form thật (thêm/xoá dòng),
   * không phải JSON thô — khớp đúng modal "Thêm liên hệ thu cước"/"Thêm
   * liên hệ kỹ thuật" đã thao tác trên legacy BMS thật. ListDeployment
   * KHÔNG có input riêng — tự build từ đúng field "chi tiết triển khai
   * IVOICE" đã điền ở trên (không bắt nhập 2 lần). ListMember vẫn để JSON
   * thô vì `RefibbmembersId` chưa rõ nguồn lấy tự động.
   *
   * Requires an EXISTING RegistrationId (the initial "Xác nhận tạo yêu cầu
   * hợp đồng" click that mints one is still unreverse-engineered — see
   * memory/api-contracts.md — mọi thứ ở đây chỉ TIẾP TỤC 1 registration đã
   * tồn tại sẵn, chưa tự tạo mới từ đầu được).
   */


  function mountIvoiceCard(opts) {
    opts = opts || {};
    // pageKind: 'ivoice' (phone/1800/1900/cskh) hoặc 'sm' (OnCallCX... — nhóm Tổng đài).
    // Cùng 1 card dùng chung infra (lookup cơ hội, SM token) nhưng lọc dropdown
    // dịch vụ theo trang, để trang SM (#sm-page-host) không lẫn dịch vụ ivoice.
    // pageKind 'll' = trang LL: dropdown = toàn bộ loại dịch vụ nhóm "Kênh truyền".
    const pageKind = opts.pageKind || 'ivoice';
    // Dropdown SM = đúng danh mục "Loại dịch vụ" của SM deploy (11 loại,
    // confirmed live 2026-12-01 /sm/v2/sd/deploys) + OnCallCX + Tổng đài OnCall.
    const SM_SERVICE_VALUES = ['oncallcx', 'tongdai-oncall',
      'sm-autocall', 'sm-azure', 'sm-higiocloud', 'sm-hosting-email', 'sm-office365',
      'sm-sdwan', 'sm-window365'];
    const LL_SERVICE_GROUP = '11000';
    const LL_LOOKUP_USER = 'chuyennt5';
    const LL_APPROVER_USER = 'linhntm50'; // mặc định "Tài khoản duyệt" Bước 3 — tách riêng khỏi LL_LOOKUP_USER (tra cứu cơ hội)
    const field = (labelText, input, hint) => UI.h('label', { class: 'd-block' },
      UI.h('div', { class: 'field-label' },
        UI.h('span', { class: 'lbl' }, labelText),
        hint ? UI.h('span', { class: 'hint' }, hint) : null),
      input);
    // Collapsible section — ẩn mặc định, click header để mở (giống IDC/SM)
    const foldable = (title, content, openByDefault = false) => {
      const body = UI.h('div', { style: `display:${openByDefault ? '' : 'none'}; padding-top: 8px;` }, content);
      const arrow = UI.h('span', {}, openByDefault ? '▾' : '▸');
      const head = UI.h('div', {
        style: 'cursor:pointer;user-select:none;display:flex;align-items:center;gap:8px;padding:8px 0 4px;font-size:11px;color:var(--ink-400,#888);letter-spacing:.05em;font-weight:600;text-transform:uppercase;border-top:1px solid var(--ink-700);margin-top:8px;',
      }, arrow, title);
      head.addEventListener('click', () => { const o = body.style.display === 'none'; body.style.display = o ? '' : 'none'; arrow.textContent = o ? '▾' : '▸'; });
      return UI.h('div', null, head, body);
    };

    // serviceGroup/serviceType/typeDocContract + their display labels are
    // the real values captured in the InsertRegistration payload for
    // Điện thoại cố định (see memory/api-contracts.md) — confirmed live by
    // the user 2026-09-07: chọn "Điện thoại cố định" thì Nhóm dịch vụ =
    // "Đấu số thoại", Loại dịch vụ = "Điện thoại cố định", Loại văn bản =
    // "Hợp đồng". The other 3 sub-loại have no captured payload yet, so
    // stay unsupported.
    const SERVICE_TYPES = [
      {
        value: 'phone', label: 'Điện thoại cố định', supported: true,
        serviceGroup: '1', serviceGroupLabel: 'Đấu số thoại',
        serviceType: '1',
        typeDocContract: '1', typeDocContractLabel: 'Hợp đồng',
      },
      {
        value: '1800', label: '1800', supported: true,
        serviceGroup: '1', serviceGroupLabel: 'Đầu số thoại',
        serviceType: '2',
        typeDocContract: '1', typeDocContractLabel: 'Hợp đồng',
      },
      { value: '1900', label: '1900', supported: true,
        serviceGroup: '1', serviceGroupLabel: 'Đầu số thoại',
        serviceType: '3',
        typeDocContract: 1, typeDocContractLabel: 'Hợp đồng' },
      // CSKH (serviceGroup=1, serviceType=8) — reverse-engineer live 2026-11-26
      // (xem memory/api-contracts.md §CSKH). Form riêng (formCskhBody): chọn số
      // theo Nền tảng(platform 81=VOIP/82=Brandname)+Đối tác(partnerId) thay cho
      // Tỉnh+MST, thêm priceJson/packageProfile. Chain: cskh.insert-registration
      // → approve-registration → cm-execute.
      { value: 'cskh', label: 'CSKH', supported: true,
        serviceGroup: '1', serviceGroupLabel: 'Đầu số thoại',
        serviceType: '8',
        platform: '81', platformLabel: 'VOIP',
        typeDocContract: 1, typeDocContractLabel: 'Hợp đồng' },
      // OnCallCX (SM, Tổng đài) — serviceGroup=13000 / serviceType=13007. Reverse-
      // engineer live 2026-11-27 (xem memory/api-contracts.md §SM). Đi cùng luồng
      // bms-service như CSKH. GET-side đã wire; POST tạo YCHD chờ capture payload.
      { value: 'oncallcx', label: 'OnCallCX (SM)', supported: true,
        serviceGroup: '13000', serviceGroupLabel: 'Tổng đài',
        serviceType: '13007',
        typeDocContract: 1, typeDocContractLabel: 'Hợp đồng' },
      // Tổng đài OnCall (13002) — cùng họ oncall với OnCallCX, tái dùng form +
      // luồng OnCallCX; submit route sang sm.tongdai.insert-registration
      // (serviceType=13002). Capture/validate live 2026-11-30.
      { value: 'tongdai-oncall', label: 'Tổng đài OnCall (SM)', supported: true,
        serviceGroup: '13000', serviceGroupLabel: 'Tổng đài',
        serviceType: '13002',
        typeDocContract: 1, typeDocContractLabel: 'Hợp đồng' },
      // ── Dịch vụ SM deploy nhóm sd (ngoài họ oncall) — serviceGroup/serviceType
      // + shape serviceInfor.dataValue (field sdDataFields) lấy live 2026-12-01 từ
      // init-data.serviceParams (CH00086772). Tất cả route chung generator
      // sm.sd.insert-registration (sdGeneric:true). dataValue rỗng = không có
      // serviceInfor (Xinh Xinh/SDwan). OnMeeting chưa có mẫu → supported:false.
      // AutoCall/HI GIO/Hosting: field có validate (Tenant/enum) — điền đúng value thật.
      { value: 'sm-azure', label: 'Azure', supported: true, sdGeneric: true,
        serviceGroup: '2000', serviceGroupLabel: 'Cloud partner', serviceType: '2002',
        typeDocContract: 1, typeDocContractLabel: 'Hợp đồng',
        sdDataFields: [
          { key: 'accessLink', label: 'Access link', value: 'portal.office.com' },
          { key: 'userName', label: 'User name', value: '' },
          { key: 'domain', label: 'Domain', value: 'qc-stag' },
          { key: 'password', label: 'Password', value: '' },
          { key: 'customerID', label: 'Customer ID', value: '' } ] },
      { value: 'sm-office365', label: 'Office 365', supported: true, sdGeneric: true,
        serviceGroup: '2000', serviceGroupLabel: 'Cloud partner', serviceType: '2001',
        typeDocContract: 1, typeDocContractLabel: 'Hợp đồng',
        sdDataFields: [
          { key: 'userName', label: 'User name', value: '' },
          { key: 'accessLink', label: 'Access link', value: 'portal.office.com' },
          { key: 'domain', label: 'Domain', value: 'qc-stag' },
          { key: 'password', label: 'Password', value: '' },
          { key: 'customerID', label: 'Customer ID', value: '' } ] },
      { value: 'sm-window365', label: 'Windows 365', supported: true, sdGeneric: true,
        serviceGroup: '2000', serviceGroupLabel: 'Cloud partner', serviceType: '2003',
        typeDocContract: 1, typeDocContractLabel: 'Hợp đồng',
        sdDataFields: [ { key: 'customerID', label: 'Customer ID', value: 'QC001' } ] },
      { value: 'sm-sdwan', label: 'SDwan', supported: true, sdGeneric: true,
        serviceGroup: '9000', serviceGroupLabel: 'Thiết bị', serviceType: '9005',
        typeDocContract: 1, typeDocContractLabel: 'Hợp đồng',
        sdDataFields: [] },
      { value: 'sm-autocall', label: 'AutoCall', supported: true, sdGeneric: true,
        serviceGroup: '13000', serviceGroupLabel: 'Tổng đài', serviceType: '13009',
        typeDocContract: 1, typeDocContractLabel: 'Hợp đồng',
        sdDataFields: [
          { key: 'portal', label: 'Portal', value: 'https://autocall.oncallcx.vn/' },
          { key: 'doNotCall', label: 'Do not call', value: '2' },
          { key: 'broadcastLimit', label: 'Broadcast limit (số đường thoại)', value: '500000' } ] },
      { value: 'sm-higiocloud', label: 'FPT HI GIO CLOUD', supported: true, sdGeneric: true,
        serviceGroup: '6000', serviceGroupLabel: 'Điện toán đám mây', serviceType: '6007',
        typeDocContract: 1, typeDocContractLabel: 'Hợp đồng',
        sdDataFields: [
          { key: 'initType', label: 'Loại khởi tạo *', value: '1',
            hint: '1=Tạo mới | 2=Mua thêm từ tenant có sẵn | 4=Chuyển từ Trial sang Chính thức' },
          { key: 'userName', label: 'User Name *', value: 'qcuser' },
          { key: 'accountName', label: 'Account name', value: '',
            hint: 'Để trống khi Tạo mới; nhập org ID khi Mua thêm/Chuyển Trial' } ] },
      { value: 'sm-hosting-email', label: 'Hosting/Email', supported: true, sdGeneric: true,
        serviceGroup: '6000', serviceGroupLabel: 'Điện toán đám mây', serviceType: '6002',
        typeDocContract: 1, typeDocContractLabel: 'Hợp đồng',
        sdDataFields: [
          { key: 'domain', label: 'Tên miền *', value: 'qc-stag' },
          { key: 'serverType', label: 'Loại server * (1=Windows, 2=Linux)', value: '2' },
          { key: 'programLanguage', label: 'Ngôn ngữ lập trình', value: '' },
          { key: 'dataBaseName', label: 'Cơ sở dữ liệu', value: '' } ] },
      // LL — nhóm "Kênh truyền" (serviceGroup=11000). Danh sách id/tên lấy LIVE
      // 2026-11-30 từ bms-service GET master-data/service-types/groups (đủ 24 loại,
      // isActive=1). supported=false: chưa capture payload tạo YCHD LL (xem
      // memory/api-contracts.md §LL) → body hiện "chưa hỗ trợ".
      ...[
        [11019, 'SD WAN_ILL'], [11017, 'Cloud connect'], [11018, 'SDwan + FTTH'],
        [11001, 'Truyền số liệu - MPLS Layer 3'], [11002, 'Truyền số liệu - P2P'],
        [11003, 'Truyền số liệu - Carier Ethernet'], [11004, 'Truyền số liệu - MPLS'],
        [11005, 'Truyền số liệu - MPLS Layer 2'], [11006, 'Truyen dan - IPLC'],
        [11007, 'Truyen dan - IEPL'], [11008, 'Truyen dan - SDH'], [11009, 'Truyen dan - WDM'],
        [11010, 'Internet - NIX Only'], [11011, 'Internet - IP Transit'],
        [11012, 'Internet - GIA NIX'], [11013, 'Internet - GIA Only'], [11014, 'Internet - Peering'],
        [11015, 'Internet - 3G'], [11016, 'Internet - FTTH'], [11020, 'SDWAN40'],
        [11021, 'SDWAN70'], [11022, 'SDWAN120'], [11023, 'SDWAN200'],
        [11024, 'Internet Vệ Tinh – FPT Starlink'],
      ].map(([id, label]) => ({
        value: 'll-' + id, label, supported: false,
        serviceGroup: LL_SERVICE_GROUP, serviceGroupLabel: 'Kênh truyền',
        serviceType: String(id),
        typeDocContract: 1, typeDocContractLabel: 'Hợp đồng',
      })),
    ];

    const saleInput = UI.h('input', { class: 'app-input', type: 'text', value: 'thitlh', placeholder: 'vd: thitlh' });
    const opportunityCodeInput = UI.h('input', { class: 'app-input', type: 'text', placeholder: 'CH00085410' });
    const isLlType = (t) => t.serviceGroup === LL_SERVICE_GROUP;
    const VISIBLE_SERVICE_TYPES = SERVICE_TYPES.filter((t) =>
      pageKind === 'll' ? isLlType(t)
        : pageKind === 'sm' ? SM_SERVICE_VALUES.includes(t.value)
        : !SM_SERVICE_VALUES.includes(t.value) && !isLlType(t));
    const typeSelect = UI.h('select', { class: 'app-select' },
      ...VISIBLE_SERVICE_TYPES.map((t) => UI.h('option', { value: t.value }, t.label)));
    if (pageKind === 'll') { // LL: dịch vụ lấy theo cơ hội → chờ nhập Mã cơ hội
      typeSelect.innerHTML = '';
      typeSelect.appendChild(UI.h('option', { value: '', disabled: true }, '— nhập Mã cơ hội để tải dịch vụ —'));
      typeSelect.value = '';
    } else if (pageKind === 'sm' || pageKind === 'ivoice') {
      typeSelect.innerHTML = '';
      typeSelect.appendChild(UI.h('option', { value: '', disabled: true }, '— nhập Mã cơ hội để tải dịch vụ —'));
      typeSelect.value = '';
    } else if (VISIBLE_SERVICE_TYPES.length) typeSelect.value = VISIBLE_SERVICE_TYPES[0].value;
    // Disabled (user request 2026-09-07): purely auto-derived from Mã cơ
    // hội via ivoice.lookup-opportunity — nothing to type by hand. Still
    // settable programmatically (disabled only blocks USER edits, not JS
    // assignment) so the auto-lookup handler below keeps working.
    const customerIdInput = UI.h('input', { class: 'app-input', type: 'text', placeholder: 'FTI260739', disabled: true });
    const refCodeInput = UI.h('input', { class: 'app-input', type: 'text', placeholder: 'CH00085410_96362', disabled: true });
    const taxIdInput = UI.h('input', { class: 'app-input', type: 'text', placeholder: 'P37590260', disabled: true });
    // RegistrationId never rendered (user request 2026-09-07: "cái này ko
    // cần hiện") — kept as a detached input purely as an internal value
    // holder, still readable/settable exactly like a normal field.
    const registrationIdInput = UI.h('input', { type: 'hidden' });
    const oppLookupStatus = UI.h('span', { class: 'hint opp-lookup-status' }, pageKind === 'll'
      ? 'tự động lấy khi rời khỏi ô Mã cơ hội — tự điền Tài khoản Sale + lọc Loại dịch vụ theo cơ hội'
      : (pageKind === 'sm' || pageKind === 'ivoice')
        ? 'tự động lấy khi rời khỏi ô Mã cơ hội — chỉ hiện dịch vụ chưa có YCHD/PL'
        : 'tự động lấy khi rời khỏi ô Mã cơ hội (cần điền Tài khoản Sale trước)');

    // ── LL: dịch vụ thực có của cơ hội (từ lookup.services[]) ──────────────
    // SM/Ivoice: map serviceType → {registrationId, serviceGroup} từ lookup.services[]
    // Dùng để update registrationId/refCode khi user đổi dịch vụ trong dropdown.
    const SM_GROUPS = new Set(['2000', '6000', '9000', '10000', '13000']);
    const IVOICE_GROUP = '1'; // Đầu số thoại: Điện thoại cố định(1), 1800(2), 1900(3), CSKH(8)
    const smSvcMap = new Map(); // serviceType(string) → {registrationId, serviceGroup} — dùng cho cả SM + ivoice

    // value dropdown → registrationId của dịch vụ đó (mỗi dịch vụ 1 RefCode).
    const llOppRegIds = new Map();
    let llRegByType = new Map(); // serviceTypeId → registrationId (từ lookup.services[])
    let llOppCode = '';
    let llOppServices = []; // lookup.services[] của cơ hội hiện tại ({serviceType, registrationId, ...})
    // Rebuild dropdown chỉ còn các dịch vụ Kênh truyền của cơ hội. Trả về
    // danh sách dịch vụ KHÁC nhóm (để báo cho user biết cơ hội còn có gì).
    // ── LL: Yêu cầu khảo sát (BMS Work type 4) ─────────────────────────────
    // User chốt 2026-11-30: chọn dịch vụ ở dropdown → sổ form "Yêu cầu khảo sát"
    // tương ứng để nhập → tạo (opportunity.create-survey-work) → link form khảo
    // sát của tool dịch vụ (bước 2). Dropdown = GET works/opportunity-service
    // (data.surveys[], displayName "Nhóm - Loại") — đúng list BMS cho tạo khảo sát.
    const llSurveys = new Map(); // option value → survey row
    let llMembers = [];          // người thực hiện (members position 1|2)
    function applyLlSurveyServices(opportunityCode, surveys, oppServices) {
      llOppRegIds.clear();
      llSurveys.clear();
      llOppCode = opportunityCode;
      llOppServices = oppServices || [];
      if (s3.oppCode) s3.oppCode.value = opportunityCode; // Bước 3 panel MÃ KHẢO SÁT hiện luôn cơ hội đang xét
      // user 2026-12-11: CH đã có phiếu KS tạo sẵn (chưa duyệt) → tra CH xong B3 tự tải luôn (Loại KS mặc định Tất cả),
      // không bắt chạy lại B1/B2 hay chọn tay Loại khảo sát.
      if (s3.oppCode && typeof llLoadS3Codes === 'function') llLoadS3Codes({ refetch: true }).catch(() => {});
      const regByServiceId = new Map((oppServices || []).map((x) => [String(x.id ?? ''), x.registrationId]));
      // lookup.services[] trả {serviceType, registrationId} (không có id) → ghép theo serviceTypeId của dòng khảo sát.
      const regByServiceType = new Map((oppServices || []).map((x) => [String(x.serviceType ?? ''), x.registrationId]));
      llRegByType = regByServiceType;
      typeSelect.innerHTML = '';
      (surveys || []).forEach((sv) => {
        const value = 'sv-' + sv.serviceId;
        llSurveys.set(value, sv);
        llOppRegIds.set(value, regByServiceType.get(String(sv.serviceTypeId)) || regByServiceId.get(String(sv.serviceId)) || null);
        typeSelect.appendChild(UI.h('option', { value },
          sv.displayName || `${sv.groupName} - ${sv.serviceName}`));
      });
      if (!llSurveys.size) {
        typeSelect.appendChild(UI.h('option', { value: '', disabled: true }, '— cơ hội không có dịch vụ cần khảo sát —'));
        typeSelect.value = '';
      }
      return llSurveys.size;
    }
    // User chốt 2026-11-30: dịch vụ ĐÃ có Công việc khảo sát (work type 4) nhưng CHƯA tạo phiếu
    // (codeIntegrate rỗng, isActive != false — đúng điều kiện hiện "Chưa tạo phiếu khảo sát" ở
    // bmsv2/work/:id) → thêm vào dropdown; chọn là nhảy thẳng Bước 2 với workId đó.
    // API: GET works/by-opportunity?OpportunityId=&PageIndex=&PageSize= + GET works/{id}.
    async function loadLlPendingWorks(opportunityCode, token) {
      const enc = encodeURIComponent(opportunityCode);
      const listResp = await api.proxy(`works/by-opportunity?OpportunityId=${enc}&PageIndex=1&PageSize=100`, token);
      const d = listResp?.data;
      const items = Array.isArray(d) ? d : (d?.items || d?.data || d?.list || []);
      const surveyWorks = items.filter((w) => Number(w.type) === 4 && w.isActive !== false);
      const details = await Promise.all(surveyWorks.map((w) =>
        api.proxy(`works/${w.id ?? w.workId}`, token).then((r) => ({ ...w, ...(r?.data || {}) })).catch(() => w)));
      const pending = details.filter((w) => !String(w.codeIntegrate || '').trim() && w.isActive !== false);
      if (!pending.length) return 0;
      const surveyRows = [...llSurveys.values()];
      const group = UI.h('optgroup', { label: 'Đã có Công việc khảo sát — chưa tạo phiếu (→ Bước 2)' });
      pending.forEach((w) => {
        const id = w.id ?? w.workId;
        const match = surveyRows.find((sv) => (w.serviceTypeId && Number(sv.serviceTypeId) === Number(w.serviceTypeId))
          || (w.displayName && sv.displayName === w.displayName));
        const value = 'wk-' + id;
        llOppRegIds.set(value, llRegByType.get(String(w.serviceTypeId ?? match?.serviceTypeId)) || null);
        llSurveys.set(value, {
          ...(match || {}), pending: true, workId: id,
          serviceTypeId: w.serviceTypeId ?? match?.serviceTypeId,
          displayName: w.displayName || match?.displayName || w.name,
          serviceName: w.displayName || match?.serviceName || w.name,
        });
        group.appendChild(UI.h('option', { value }, `${w.displayName || match?.displayName || w.name} · Work ${id}`));
      });
      if (typeSelect.options.length === 1 && typeSelect.options[0].disabled) typeSelect.innerHTML = '';
      typeSelect.appendChild(group);
      return pending.length;
    }
    function currentLlSurvey() { return llSurveys.get(typeSelect.value) || null; }
    function plusDaysIso(n) {
      const dt = new Date(Date.now() + n * 86400000);
      return dt.toISOString().slice(0, 10);
    }
    const llWorkNameInput = UI.h('input', { class: 'app-input', type: 'text', maxlength: 200 });
    const llDeadlineInput = UI.h('input', { class: 'app-input', type: 'date', value: plusDaysIso(7) });
    const llPrioritySelect = UI.h('select', { class: 'app-select' },
      UI.h('option', { value: '1' }, 'Cao'), UI.h('option', { value: '2' }, 'Trung bình'), UI.h('option', { value: '3' }, 'Thấp'));
    llPrioritySelect.value = '2';
    const llExecutiveSelect = UI.h('select', { class: 'app-select' });
    const llDescInput = UI.h('textarea', { class: 'app-input', rows: 3, maxlength: 200 });
    const llSurveyStatus = UI.h('div', { class: 'autoflow-status' });
    // ── Thanh tiến trình theo bước: chip = giai đoạn; bấm chip để chọn "làm tới đâu" (giai đoạn cuối sẽ chạy).
    // mark(key, 'run'|'ok'|'err'|'skip') tô trạng thái khi chạy. selectEl (nếu có) giữ value để code cũ đọc như trước.
    function llStageBar(stages, { selectEl = null, selectable = true, initial } = {}) {
      const el = UI.h('div', { class: 'll-stagebar' + (selectable ? ' is-selectable' : '') });
      const hint = UI.h('div', { class: 'll-stagebar-hint' });
      const chips = new Map();
      let stop = initial ?? (selectEl ? selectEl.value : stages[stages.length - 1].key);
      const idx = (k) => stages.findIndex((x) => x.key === k);
      function paint() {
        const si = idx(stop);
        stages.forEach((st, i) => {
          const c = chips.get(st.key);
          c.classList.toggle('is-off', selectable && !st.alt && i > si && !(stages[si] && stages[si].alt && i < si));
          c.classList.toggle('is-stop', selectable && st.key === stop);
        });
        if (selectable) {
          const st = stages[si];
          const lastMain = stages.map((x) => !x.alt).lastIndexOf(true);
          hint.textContent = st ? (st.alt ? `Chạy tới: ${st.label}` : `Chạy tới: ${st.label}${si < lastMain ? ' — dừng ở đây' : ' — chạy hết'}`) : '';
        }
      }
      stages.forEach((st, i) => {
        const c = UI.h('button', { type: 'button', class: 'll-stage' + (st.alt ? ' is-alt' : ''), title: st.title || st.label },
          UI.h('span', { class: 'll-stage-dot' }, String(i + 1)), UI.h('span', { class: 'll-stage-lbl' }, st.label));
        if (selectable) c.onclick = () => { stop = st.key; if (selectEl) selectEl.value = st.key; paint(); };
        else c.disabled = true;
        chips.set(st.key, c); el.appendChild(c);
        if (i < stages.length - 1 && !stages[i + 1].alt) el.appendChild(UI.h('span', { class: 'll-stage-sep' }));
      });
      if (selectEl) selectEl.addEventListener('change', () => { stop = selectEl.value; paint(); });
      paint();
      const api_ = {
        el: UI.h('div', { class: 'll-stagewrap' }, el, hint),
        stop: () => stop,
        upTo: () => { const st = stages[idx(stop)]; return st && st.alt ? stages.filter((x) => !x.alt).map((x) => x.key) : stages.slice(0, idx(stop) + 1).map((x) => x.key); },
        reset: () => chips.forEach((c) => c.classList.remove('is-run', 'is-ok', 'is-err', 'is-skip')),
        mark: (k, state) => { const c = chips.get(k); if (!c) return; c.classList.remove('is-run', 'is-ok', 'is-err', 'is-skip'); if (state) c.classList.add('is-' + state); },
        markMany: (keys, state) => keys.forEach((k) => api_.mark(k, state)),
      };
      return api_;
    }
    // Thanh tổng các bước của luồng LL (đầu trang): trạng thái từng Bước trong phiên này, bấm để cuộn tới bước.
    const llPipe = (() => {
      const steps = [['b1', 'B1 · Yêu cầu KS'], ['b2', 'B2 · Phiếu KS'], ['b3', 'B3 · Duyệt KS'], ['b4', 'B4 · HĐ/PL'], ['b5', 'B5 · Triển khai']];
      const targets = {};
      const bar = llStageBar(steps.map(([key, label]) => ({ key, label })), { selectable: false });
      bar.el.classList.add('ll-pipe');
      steps.forEach(([k]) => {
        const chip = bar.el.querySelectorAll('.ll-stage')[steps.findIndex((x) => x[0] === k)];
        chip.disabled = false;
        chip.onclick = () => {
          if (!targets[k]) return;
          setCurrent(k); lockUntil = Date.now() + 1600;
          targets[k].scrollIntoView({ behavior: 'smooth', block: 'start' });
        };
      });
      // user 2026-12-08: thanh tiến trình chuyển thành cột DỌC bên trái (cố định khi cuộn), bỏ khỏi đầu card.
      // Gắn vào <body> vì .gen-card có transform + overflow:hidden (position:fixed bên trong sẽ bị cắt).
      const rail = UI.h('nav', { class: 'll-pipe-rail', 'aria-label': 'Tiến trình luồng Kênh truyền' },
        UI.h('div', { class: 'll-pipe-rail-title' }, 'TIẾN TRÌNH'), bar.el);
      let watch = null;
      // Tô viền "is-current" cho bước đang xem. Theo vị trí cuộn: bước cuối cùng có đầu đã qua 40% màn hình;
      // sát đầu trang → B1, sát cuối trang → B5 (B1/B5 không bao giờ cuộn tới giữa màn hình được).
      const setCurrent = (k) => rail.querySelectorAll('.ll-stage').forEach((c, i) => c.classList.toggle('is-current', steps[i][0] === k));
      let lockUntil = 0; // vừa bấm chip → giữ bước đã bấm trong lúc cuộn mượt
      function onScroll() {
        if (Date.now() < lockUntil || rail.hidden) return;
        const keys = steps.map(([k]) => k).filter((k) => targets[k] && targets[k].isConnected && targets[k].offsetParent);
        if (!keys.length) return;
        const doc = document.documentElement;
        if (doc.scrollTop + innerHeight >= doc.scrollHeight - 4) return setCurrent(keys[keys.length - 1]);
        let cur = keys[0];
        keys.forEach((k) => { if (targets[k].getBoundingClientRect().top <= innerHeight * 0.4) cur = k; });
        setCurrent(cur);
      }
      addEventListener('scroll', onScroll, { passive: true });
      addEventListener('resize', onScroll);
      function mount(anchor) {
        document.querySelectorAll('.ll-pipe-rail').forEach((x) => { if (x !== rail) x.remove(); });
        if (!rail.isConnected) document.body.appendChild(rail);
        clearInterval(watch);
        // Chỉ hiện khi đang ở /ll và card LL đang hiển thị (chuyển tab khác thì trang LL chỉ bị ẩn, không bị gỡ).
        const sync = () => {
          rail.hidden = !(location.pathname === '/ll' && anchor.isConnected && anchor.offsetParent !== null);
        };
        sync(); onScroll();
        watch = setInterval(sync, 400);
      }
      return { mount, mark: bar.mark, reset: bar.reset, target: (k, node) => { targets[k] = node; } };
    })();
    const LL_UNIT_NAMES = { 611: 'Hạ tầng FTI', 602: 'TIN', 603: 'PNC', 604: 'ISP Khác', 511: 'Hạ tầng FTI', 502: 'TIN', 503: 'PNC', 504: 'ISP Khác', 509: 'TIN/PNC' };
    const LL_CH_NAMES = { 6100: 'ONNET', 6101: 'OFFNET qua FPT', 6102: 'OFFNET không qua FPT' };
    const llUnitLabel = (x) => (x.channelType || x.unit) ? `[${LL_CH_NAMES[x.channelType] || x.channelType || ''}${x.unit ? ' · ' + (LL_UNIT_NAMES[x.unit] || x.unit) : ''}] ` : '';
    // Loại dịch vụ / kênh mà Bước 5 (triển khai) CHƯA hỗ trợ — khảo sát + HĐ/PL vẫn chạy bình thường.
    const LL_DEPLOY_UNSUPPORTED_TYPES = { 11016: 'FTTH (chỉ OFFNET/ISP Khác — cần BMO)', 11018: 'SDwan + FTTH (chỉ OFFNET/ISP Khác — cần BMO)',
      11020: 'SDWAN40 gói (đối tác optimal-assign)', 11021: 'SDWAN70 gói (đối tác optimal-assign)', 11022: 'SDWAN120 gói (đối tác optimal-assign)', 11023: 'SDWAN200 gói (đối tác optimal-assign)' };

    const llS1Bar = llStageBar([{ key: 'login', label: 'Đăng nhập Sale (BMS)' }, { key: 'work', label: 'Tạo công việc "Yêu cầu khảo sát"' }, { key: 'next', label: 'Điền sẵn workId sang Bước 2' }], { selectable: false });
    const llSurveyBody = UI.h('div', { class: 'gen-body' },
      UI.h('div', { class: 'll-step-eyebrow' }, 'Bước 1'),
      UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Yêu cầu khảo sát (BMS)'),
        UI.h('span', { class: 'hint' }, 'Công việc loại "Yêu cầu khảo sát" trên cơ hội')),
      // user 2026-12-07: chỉ hiện Tên công việc + Người thực hiện; phần còn lại gập trong "Thông tin khác" (mặc định đóng).
      UI.h('div', { class: 'field-grid' },
        field('Tên công việc', llWorkNameInput),
        field('Người thực hiện', llExecutiveSelect)),
      UI.h('details', { class: 'll-more' },
        UI.h('summary', null, 'Thông tin khác (Thời hạn · Độ ưu tiên · Mô tả)'),
        UI.h('div', { class: 'field-grid' },
          field('Thời hạn', llDeadlineInput),
          field('Độ ưu tiên', llPrioritySelect)),
        field('Mô tả', llDescInput)), // llS1Bar.el bỏ — user 2026-12-07: không cần thanh tiến trình ở các bước
      llSurveyStatus);
    function renderLlExecutives() {
      llExecutiveSelect.innerHTML = '';
      const list = llMembers.length ? llMembers : (saleInput.value.trim() ? [{ name: saleInput.value.trim(), fullName: '' }] : []);
      list.forEach((m) => llExecutiveSelect.appendChild(UI.h('option', { value: m.name },
        m.fullName ? `${m.name} — ${m.fullName}${m.positionName ? ' (' + m.positionName + ')' : ''}` : m.name)));
    }
    // Đổi dịch vụ → điền mặc định Tên/Mô tả theo dịch vụ đó.
    function prefillLlSurveyForm() {
      const sv = currentLlSurvey();
      if (!sv) return;
      const label = sv.displayName || sv.serviceName;
      llWorkNameInput.value = `Khảo sát ${label} - ${llOppCode}`;
      llDescInput.value = `Yêu cầu khảo sát dịch vụ ${label} cho cơ hội ${llOppCode} (auto test data)`;
      llSurveyStatus.innerHTML = '';
    }
    const submitLlSurveyButton = UI.h('button', {
      class: 'btn-generate', type: 'button',
      onclick: async () => {
        const sv = currentLlSurvey();
        const line = UI.h('div', { class: 'autoflow-line' });
        llSurveyStatus.innerHTML = '';
        llSurveyStatus.appendChild(line);
        const saleEmail = currentSaleEmail();
        if (!sv || !saleEmail || !llWorkNameInput.value.trim() || !llExecutiveSelect.value || !llDescInput.value.trim()) {
          line.textContent = '✗ Cần: Mã cơ hội, dịch vụ, Tên công việc, Người thực hiện, Mô tả';
          line.classList.add('is-error');
          return;
        }
        // Chặn gọi trùng: dịch vụ đã tạo công việc KS trong phiên này → không gọi BMS lần 2 (BMS báo "đã được tạo công việc").
        if (sv.b1WorkId) {
          line.textContent = `✓ Dịch vụ này đã tạo công việc khảo sát (workId=${sv.b1WorkId}) — không tạo lại, làm tiếp Bước 2.`;
          llS2WorkIdInput.value = sv.b1WorkId; prepareLlStep2();
          return;
        }
        submitLlSurveyButton.disabled = true;
        llS1Bar.reset(); llS1Bar.mark('login', 'run'); llPipe.mark('b1', 'run');
        line.textContent = `⏳ Đăng nhập ${saleEmail} & tạo yêu cầu khảo sát…`;
        const params = (token) => ({
          bearerToken: token, opportunityId: llOppCode,
          serviceId: sv.serviceId, serviceTypeId: sv.serviceTypeId, serviceGroupId: sv.serviceGroupId,
          servicePackId: sv.servicePackId || 0, idOfServiceTypeInPack: sv.idOfServiceTypeInPack || 0,
          name: llWorkNameInput.value.trim(), deadline: llDeadlineInput.value,
          priority: llPrioritySelect.value, executiveName: llExecutiveSelect.value,
          description: llDescInput.value.trim(),
        });
        try {
          let resp;
          try {
            const { token } = await getCachedOrFreshToken(saleEmail);
            resp = await api.generate('opportunity.create-survey-work', params(token));
          } catch (err) {
            if (!(err.message && (err.message.includes('401') || err.message.includes('Unauthorized')))) throw err;
            const { token } = await getCachedOrFreshToken(saleEmail, { forceRefresh: true });
            resp = await api.generate('opportunity.create-survey-work', params(token));
          }
          const d = resp.result.data;
          line.textContent = `✓ Đã tạo yêu cầu khảo sát — workId=${d.workId ?? '?'} → điền tiếp Bước 2 bên dưới`;
          llS1Bar.markMany(['login', 'work'], 'ok');
          if (d.workId) { llS2WorkIdInput.value = d.workId; llS1Bar.mark('next', 'ok'); sv.b1WorkId = d.workId; }
          llPipe.mark('b1', 'ok');
          prepareLlStep2();
          if (d.redirectUrl) {
            llSurveyStatus.appendChild(UI.h('div', { class: 'autoflow-line' },
              'Bước 2 — nhập thông tin khảo sát trên tool dịch vụ: ',
              UI.h('a', { href: d.redirectUrl, target: '_blank', rel: 'noopener noreferrer' }, d.redirectUrl)));
          }
        } catch (err) {
          line.textContent = '✗ Tạo yêu cầu khảo sát lỗi: ' + (err.message || err);
          line.classList.add('is-error');
          llS1Bar.mark('work', 'err'); llPipe.mark('b1', 'err');
        } finally {
          submitLlSurveyButton.disabled = false;
        }
      },
    }, 'Tạo yêu cầu khảo sát');

    // ── LL bước 2: phiếu "Tạo yêu cầu khảo sát" (màn sm/v2/ll/surveys/create/:workId) ──
    // User chốt 2026-11-30: cụm dưới bước 1, hiển thị đúng theo màn tạo của LL.
    // API: ll.api-get (lookups) + ll.create-survey-request (POST registration-addresses/bulk).
    // Rule theo loại dịch vụ lấy từ bundle sm/v2 (serviceType chunk).
    const LL_CH = { ONNET: '6100', OFFNET_FPT: '6101', OFFNET_ISP2: '6102' };
    const LL_SDWAN_LOCKED = { 11020: 40, 11021: 70, 11022: 120, 11023: 200 };
    function llBandwidthMode(st) {
      st = Number(st);
      if (LL_SDWAN_LOCKED[st]) return 'locked';
      if ([11012, 11019].includes(st)) return 'gia-nix';
      if ([11016, 11018].includes(st)) return 'nix-gia-optional';
      if ([11013].includes(st)) return 'gia';
      if ([11010, 11014].includes(st)) return 'nix';
      return 'generic';
    }
    function llChannelConstraint(st) {
      st = Number(st);
      if (LL_SDWAN_LOCKED[st]) return 'locked-onnet';
      if ([11016, 11018].includes(st)) return 'offnet-only';
      return 'free';
    }
    const llLookups = { regions: [], channels: [], hires: [], provinces: [], branches: {}, communes: {},
      ports: [], idcLocations: [], idcPositions: [], idcDeviceTypes: [], idc: {},
      cspDirections: [], cspRegions: [], cspTypes: [] };
    let llLookupsLoaded = false;
    const llRows = [];
    // Gộp các lời gọi song song (lookups gọi 8 API cùng lúc) vào 1 lần login SM —
    // trước đây mỗi API tự login → SSO chồng chéo, lỗi "không parse được ticket".
    let llSmTokenInflight = null;
    let llSmTokenFor = '';
    function llSmToken() {
      const email = currentSaleEmail();
      if (llSmTokenInflight && llSmTokenFor === email) return llSmTokenInflight;
      llSmTokenFor = email;
      llSmTokenInflight = (async () => {
        try {
          return (await getCachedOrFreshSmToken(email)).token;
        } catch (err) {
          // SM SSO cần TGT đã cache → login BMS (cache TGT) rồi thử lại 1 lần.
          await getCachedOrFreshToken(email, { forceRefresh: true });
          return (await getCachedOrFreshSmToken(email)).token;
        }
      })();
      // Lỗi thì cho lần sau thử lại; thành công thì giữ 10 phút (token cache phía dưới vẫn quản lý hết hạn).
      llSmTokenInflight.then(() => setTimeout(() => { llSmTokenInflight = null; }, 600000),
        () => { llSmTokenInflight = null; });
      return llSmTokenInflight;
    }
    // Backend (LlSmApiSupport.dataAsJava) đã tự bóc 1 lớp "data" khỏi envelope BMS rồi — nhưng một
    // số endpoint (lookups/regions, survey-channel-types...) trả thêm 1 lớp "data" lồng nữa, một số
    // khác (lookups/idc/*) thì KHÔNG — nếu cứ ép đọc .data.data sẽ ra undefined→[] im lặng, không
    // lỗi gì, cho endpoint không lồng thêm. Tự nhận diện cả 2 dạng thay vì giả định cứng 1 kiểu.
    async function llGet(path) {
      const resp = await api.generate('ll.api-get', { smToken: await llSmToken(), path });
      const d = resp.result.data;
      if (Array.isArray(d)) return d;
      if (d && typeof d === 'object' && Array.isArray(d.data)) return d.data;
      return [];
    }
    // Như llGet nhưng trả nguyên data (object), cho endpoint không trả mảng (vd idc/position-us).
    async function llGetRaw(path) {
      const resp = await api.generate('ll.api-get', { smToken: await llSmToken(), path });
      const d = resp.result.data;
      if (d && typeof d === 'object' && d.data && typeof d.data === 'object') return d.data;
      return d || {};
    }
    const opt = (v, label) => UI.h('option', { value: String(v) }, label);
    function fillSelect(sel, items, toOpt, placeholder) {
      const cur = sel.value;
      sel.innerHTML = '';
      if (placeholder) sel.appendChild(UI.h('option', { value: '' }, placeholder));
      items.forEach((x) => sel.appendChild(toOpt(x)));
      if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
    }
    // Chọn option thật đầu tiên (bỏ qua placeholder value='') — auto test data: field dropdown nào
    // có placeholder sẽ tự để trống sau fillSelect, cần set tay nếu muốn có sẵn giá trị hợp lệ.
    function firstRealOption(sel) {
      return [...sel.options].find((o) => o.value)?.value || '';
    }

    // Header (giống màn: tiêu đề + tag dịch vụ + tag ưu tiên)
    const llS2ServiceTag = UI.h('span', { class: 'll-tag ll-tag-green' }, '');
    const llS2PriorityTag = UI.h('span', { class: 'll-tag ll-tag-orange' }, '');
    const llS2WorkIdInput = UI.h('input', { class: 'app-input', type: 'number', placeholder: 'tự điền sau bước 1 (hoặc nhập workId có sẵn)' });
    // THÔNG TIN CHUNG
    const llS2RegionSelect = UI.h('select', { class: 'app-select' });
    const llS2EmailsInput = UI.h('input', { class: 'app-input', type: 'text', maxlength: 400, placeholder: 'name1@example.com;name2@example.com;...' });
    // DANH SÁCH KHẢO SÁT
    const llS2CountEl = UI.h('span', null, '(0)');
    const llS2TableBody = UI.h('tbody');
    const llS2Status = UI.h('div', { class: 'autoflow-status' });
    const llS2ModalStatus = UI.h('div', { class: 'autoflow-status' }); // lỗi khi popup Thêm mới đang mở

    // Form "Thêm mới" địa chỉ khảo sát (popup của màn LL → khối inline)
    const a = {
      surveyPlanDate: UI.h('input', { class: 'app-input', type: 'date' }),
      deployPlanDate: UI.h('input', { class: 'app-input', type: 'date' }),
      surveyMode: UI.h('select', { class: 'app-select' }),
      // user 2026-12-11: nghi 5 phiếu chung 1 địa chỉ là lý do SM chỉ ra 2 phiếu triển khai → mặc định
      // mỗi phiếu sinh ra 1 địa chỉ riêng (thêm "- Điểm N" sau Đường/Phố, hoặc sau địa chỉ quốc tế).
      distinctAddr: UI.h('input', { type: 'checkbox', checked: true }), // MANUAL / ON3 / OFF2 / ALL5 (user chốt 2026-12-11)
      channelTypeCode: UI.h('select', { class: 'app-select' }), // loại phiếu khi Tự nhập (6100/6101/6102)
      bandwidth: UI.h('input', { class: 'app-input', type: 'number', min: 0, value: '100' }),
      internationalBandwidth: UI.h('input', { class: 'app-input', type: 'number', min: 0, value: '100' }),
      hirePartnerCode: UI.h('select', { class: 'app-select' }),
      regionCode: UI.h('select', { class: 'app-select' }),
      branchCode: UI.h('select', { class: 'app-select' }),
      provinceId: UI.h('select', { class: 'app-select' }),
      wardId: UI.h('select', { class: 'app-select' }),
      street: UI.h('input', { class: 'app-input', type: 'text', maxlength: 150 }),
      building: UI.h('input', { class: 'app-input', type: 'text', maxlength: 100 }),
      contactName: UI.h('input', { class: 'app-input', type: 'text', maxlength: 150 }),
      contactPhone: UI.h('input', { class: 'app-input', type: 'text', maxlength: 15 }),
      contactEmail: UI.h('input', { class: 'app-input', type: 'text', maxlength: 80 }),
      isNeedSolution: UI.h('select', { class: 'app-select' }, opt('false', 'Không'), opt('true', 'Có')),
      // Quốc tế + Trong DC (SPA BMS: tab trong popup "Thêm mới địa chỉ khảo sát")
      portInterfaceCode: UI.h('select', { class: 'app-select' }),
      internationalAddress: UI.h('input', { class: 'app-input', type: 'text', maxlength: 450, placeholder: 'Nhập địa chỉ quốc tế' }),
      idcLocationId: UI.h('select', { class: 'app-select' }),
      idcDataCenterId: UI.h('select', { class: 'app-select' }),
      idcRoomId: UI.h('select', { class: 'app-select' }),
      idcZoneId: UI.h('select', { class: 'app-select' }),
      idcRackId: UI.h('select', { class: 'app-select' }),
      idcPositionCode: UI.h('select', { class: 'app-select' }),
      idcPositionU: UI.h('select', { class: 'app-select' }),
      idcSizeU: UI.h('input', { class: 'app-input', type: 'text', disabled: true }),
      idcDeviceTypeId: UI.h('select', { class: 'app-select' }),
      idcDeviceTemplateId: UI.h('select', { class: 'app-select' }),
      idcDevicePort: UI.h('input', { class: 'app-input', type: 'text', maxlength: 50 }),
    };
    // Loại địa chỉ: domestic=5901 · international=5902 · dc=5903 (BMS gửi 3 mảng riêng).
    // 'all' (user chốt): gộp cả 3 loại địa chỉ — tạo đủ loại khảo sát cho Trong nước + Quốc tế +
    // Trong DC cùng lúc (số loại mỗi phần theo đúng BR01-06, xem llAllowForKind).
    // User chốt 2026-12-04: TẠM BỎ QUA DC (ẩn tab 'Trong DC'; 'Tất cả' cũng không sinh địa chỉ DC). Bật lại: thêm ['dc', 'Trong DC'] + 'dc' trong llKindsToProcess.
    const LL_ADDR_TYPES = [['domestic', 'Trong nước'], ['international', 'Quốc tế'], ['all', 'Tất cả']];
    let llAddrType = 'domestic';
    const llAddrTabs = UI.h('div', { class: 'll-addr-tabs' }, ...LL_ADDR_TYPES.map(([k, label]) =>
      UI.h('button', { type: 'button', class: 'll-addr-tab', 'data-k': k, onclick: () => llSetAddrType(k) }, label)));
    const portField = field('Port Interface *', a.portInterfaceCode);
    // Cloud connect (11017): khối CSP — SPA hiện trong popup ở mọi tab nhưng lưu 1 bộ ở header phiếu
    // (isConnectHA/directionConnectionCSPCode/regionConnectionCSPCode/portConnection/connectionCSPTypeCode/note,
    // đều optional). Giữ giá trị khi mở lại popup — giống SPA.
    const csp = {
      isConnectHA: UI.h('input', { type: 'checkbox' }),
      directionConnectionCSPCode: UI.h('select', { class: 'app-select' }),
      portConnection: UI.h('input', { class: 'app-input', type: 'text', maxlength: 100, placeholder: 'Port Connection' }),
      regionConnectionCSPCode: UI.h('select', { class: 'app-select' }),
      note: UI.h('input', { class: 'app-input', type: 'text', maxlength: 200, placeholder: 'Ghi chú' }),
      connectionCSPTypeCode: UI.h('select', { class: 'app-select' }),
    };
    const llCspBlock = UI.h('div', { class: 'll-csp', hidden: true },
      UI.h('div', { class: 'll-subtitle' }, 'Cloud connect'),
      UI.h('label', { class: 'll-check' }, csp.isConnectHA, UI.h('span', null, 'Kết nối HA — Primary')),
      UI.h('div', { class: 'field-grid' },
        field('Hướng kết nối CSP', csp.directionConnectionCSPCode),
        field('Port Connection', csp.portConnection),
        field('Vùng kết nối CSP', csp.regionConnectionCSPCode),
        field('Ghi chú', csp.note),
        field('Phân loại kết nối', csp.connectionCSPTypeCode)));
    const LL_CLOUD_CONNECT = 11017;
    function llCloudConnectPayload() {
      if (Number(llCurrentServiceType()) !== LL_CLOUD_CONNECT) return null;
      return {
        isConnectHA: csp.isConnectHA.checked,
        directionConnectionCSPCode: csp.directionConnectionCSPCode.value || null,
        regionConnectionCSPCode: csp.regionConnectionCSPCode.value || null,
        portConnection: csp.portConnection.value.trim() || null,
        connectionCSPTypeCode: csp.connectionCSPTypeCode.value || null,
        note: csp.note.value.trim() || null,
      };
    }
    // SPA BMS: "Hình thức thuê đối tác" chỉ render khi Loại khảo sát là OFFNET (6101 qua hạ tầng FPT / 6102 ISP khác);
    // ONNET → ẩn + gửi hirePartnerCode null.
    const hireField = field('Hình thức thuê đối tác *', a.hirePartnerCode);
    const modeField = field('Loại khảo sát *', a.surveyMode);
    const channelField = field('Loại phiếu *', a.channelTypeCode);
    // Thông báo khi dịch vụ / loại địa chỉ chỉ cho 1 nhóm (chỉ ONNET hoặc chỉ OFFNET) — user 2026-12-11.
    const llChannelNotice = UI.h('div', { class: 'll-channel-notice', hidden: true });
    const llIsManual = () => a.surveyMode.value === 'MANUAL';
    const llIsOffnet = () => llIsManual() && (a.channelTypeCode.value === LL_CH.OFFNET_FPT || a.channelTypeCode.value === LL_CH.OFFNET_ISP2);
    const llDomesticBlock = UI.h('div', null,
      UI.h('div', { class: 'll-subtitle' }, 'Địa chỉ khảo sát (Trong nước)'),
      UI.h('div', { class: 'field-grid' },
        field('Vùng kinh doanh *', a.regionCode),
        field('Chi nhánh *', a.branchCode),
        field('Tỉnh/Thành phố *', a.provinceId),
        field('Phường/Xã *', a.wardId),
        field('Đường/Phố *', a.street),
        field('Tòa nhà', a.building)));
    const llIntlBlock = UI.h('div', { hidden: true },
      UI.h('div', { class: 'll-subtitle' }, 'Địa chỉ khảo sát (Quốc tế)'),
      field('Địa chỉ quốc tế *', a.internationalAddress));
    const llDcBlock = UI.h('div', { hidden: true },
      UI.h('div', { class: 'll-subtitle' }, 'Địa chỉ khảo sát (Trong DC)'),
      UI.h('div', { class: 'field-grid' },
        field('Location *', a.idcLocationId),
        field('Data Center *', a.idcDataCenterId),
        field('Room *', a.idcRoomId),
        field('Zone *', a.idcZoneId),
        field('Rack *', a.idcRackId),
        field('Vị trí đặt *', a.idcPositionCode),
        field('Position U *', a.idcPositionU),
        field('Kích thước số U', a.idcSizeU),
        field('Device Type', a.idcDeviceTypeId),
        field('Device Template', a.idcDeviceTemplateId),
        field('Port trong thiết bị', a.idcDevicePort)));
    function llSetAddrType(k) {
      // SPA BMS: dịch vụ "locked-domestic-onnet" (SD-WAN 40/70/120/200) chỉ có tab Trong nước.
      const domesticOnly = llChannelConstraint(llCurrentServiceType()) === 'locked-onnet';
      llAddrTabs.querySelectorAll('.ll-addr-tab').forEach((b) => { b.disabled = domesticOnly && b.dataset.k !== 'domestic'; });
      if (domesticOnly) k = 'domestic';
      llAddrType = k;
      llAddrTabs.querySelectorAll('.ll-addr-tab').forEach((b) => b.classList.toggle('is-active', b.dataset.k === k));
      // 'all': hiện cả 3 khối cùng lúc — user nhập đủ cả 3 loại địa chỉ, submit ra đủ loại KS mỗi phần.
      llDomesticBlock.hidden = !(k === 'domestic' || k === 'all');
      llIntlBlock.hidden = !(k === 'international' || k === 'all');
      llDcBlock.hidden = k !== 'dc'; // 'all' không còn gồm DC
      portField.hidden = k === 'domestic'; // Quốc tế/Trong DC (kể cả trong 'all') đều cần Port Interface
      delete a.surveyMode.dataset.touched;
      llApplyServiceRules(); // Loại khảo sát + thuê đối tác đổi theo tab
      if (k === 'dc' && !a.idcLocationId.value) llIdcCascade('location').catch(llShowError);
    }
    const bwLabel = UI.h('span', { class: 'lbl' }, 'Băng thông (MB) *');
    const bwField = UI.h('label', { class: 'd-block' }, UI.h('div', { class: 'field-label' }, bwLabel), a.bandwidth);
    const giaLabel = UI.h('span', { class: 'lbl' }, 'Băng thông GIA (MB) *');
    const giaField = UI.h('label', { class: 'd-block' }, UI.h('div', { class: 'field-label' }, giaLabel), a.internationalBandwidth);
    const llS2AddForm = UI.h('div', { class: 'll-add-form', hidden: true },
      UI.h('div', { class: 'll-addr-head' }, UI.h('div', { class: 'll-subtitle' }, 'Thông tin yêu cầu'), llAddrTabs),
      UI.h('div', { class: 'field-grid' },
        field('Ngày dự kiến khảo sát *', a.surveyPlanDate),
        field('Ngày dự kiến triển khai *', a.deployPlanDate, 'phải sau ngày khảo sát'),
        modeField,
        channelField,
        hireField,
        bwField, giaField, portField),
      llChannelNotice,
      UI.h('label', { class: 'll-distinct-addr' }, a.distinctAddr,
        ' Mỗi phiếu 1 địa chỉ khác nhau (tự thêm "- Điểm N" sau Đường/Phố)'),
      llDomesticBlock, llIntlBlock, llDcBlock, llCspBlock,
      UI.h('div', { class: 'll-subtitle' }, 'Thông tin liên hệ khách hàng'),
      UI.h('div', { class: 'field-grid-3' },
        field('Người liên hệ *', a.contactName),
        field('Số điện thoại *', a.contactPhone),
        field('Email', a.contactEmail)),
      UI.h('div', { class: 'field-grid' }, field('Cần giải pháp', a.isNeedSolution)),
      UI.h('div', { class: 'd-flex gap-2', style: 'margin-top: 10px;' },
        UI.h('button', { class: 'btn-generate', type: 'button', onclick: () => llAddRow() }, 'Lưu vào danh sách'),
        UI.h('button', { class: 'btn-generate btn-secondary-ll', type: 'button',
          onclick: () => llShowAddModal(false) }, 'Hủy')));
    // user 2026-12-07: form "Thêm mới" địa chỉ khảo sát hiện dạng POPUP (overlay) thay vì xổ inline trong
    // DANH SÁCH KHẢO SÁT → dễ xem, bấm Lưu không bị nhảy trang. Gắn vào <body> để không bị cha cắt/cuộn.
    const llS2Modal = UI.h('div', { class: 'll-modal-backdrop ll-s2-modal', hidden: true },
      UI.h('div', { class: 'll-modal', role: 'dialog', 'aria-modal': 'true' },
        UI.h('div', { class: 'll-modal-head' },
          UI.h('div', { class: 'll-panel-title' }, 'THÊM MỚI ĐỊA CHỈ KHẢO SÁT'),
          UI.h('button', { class: 'll-modal-x', type: 'button', title: 'Đóng (Esc)', onclick: () => llShowAddModal(false) }, '✕')),
        llS2AddForm, llS2ModalStatus));
    function llShowAddModal(show) {
      llS2ModalStatus.innerHTML = '';
      llS2AddForm.hidden = !show;
      llS2Modal.hidden = !show;
      document.body.classList.toggle('ll-modal-open', show);
    }
    document.querySelectorAll('.ll-s2-modal').forEach((x) => x.remove()); // render lại trang /ll → bỏ popup cũ
    document.body.appendChild(llS2Modal);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !llS2Modal.hidden) llShowAddModal(false); });

    // Loại khảo sát được phép cho 1 loại địa chỉ cụ thể (BR01-06) — tách khỏi llAddrType hiện tại
    // để tab "Tất cả" tính được cho cả 3 loại cùng lúc, không chỉ loại đang active.
    function llAllowForKind(kind, cons) {
      const OFF2 = [LL_CH.OFFNET_FPT, LL_CH.OFFNET_ISP2];
      if (cons === 'locked-onnet') return [LL_CH.ONNET];
      // BR01-06 ("các trường hợp đặc biệt, xác định loại khảo sát dựa theo Loại dịch vụ") là rule
      // ĐẶC BIỆT override base-list theo loại địa chỉ (field-spec FR01 §8.1.4), KHÔNG phải bị base-list
      // đó giới hạn ngược lại — FTTH/SDwan+FTTH "chọn 1 trong 2 loại khảo sát" OFFNET ở CẢ 3 loại địa
      // chỉ, kể cả Trong DC (dù base-list DC thường không có OFFNET-không-qua-FPT, áp dụng cho các
      // dịch vụ còn lại — không áp dụng cho 2 dịch vụ đặc biệt này).
      if (cons === 'offnet-only') return OFF2;
      if (kind === 'international') return OFF2;
      if (kind === 'dc') return [LL_CH.ONNET, LL_CH.OFFNET_FPT];
      return [LL_CH.ONNET, ...OFF2];
    }
    function llChannelName(code) {
      const c = llLookups.channels.find((x) => String(x.code) === String(code));
      return c ? c.name : String(code);
    }
    // Hình thức thuê đối tác mặc định cho option "Tất cả" — mỗi loại OFFNET có list riêng
    // (BR01-07), tự lấy giá trị đầu tiên hợp lệ thay vì bắt chọn tay (auto test data).
    function llDefaultHireFor(code) {
      const allow = String(code) === LL_CH.OFFNET_FPT ? [3504, 3508, 3509]
        : String(code) === LL_CH.OFFNET_ISP2 ? [3501, 3502, 3503, 3505, 3506, 3507] : null;
      if (!allow) return null;
      const h = llLookups.hires.find((x) => allow.includes(Number(x.code)));
      return h ? String(h.code) : null;
    }
    // "Tất cả": 1 dòng cho MỖI loại khảo sát đang được phép ở dropdown (list đã tự áp rule
    // BR01-06 qua llApplyServiceRules — không cần lặp lại ràng buộc theo dịch vụ ở đây).
    function llChannelVariants() {
      const v = a.surveyMode.value;
      if (v === 'MANUAL') {
        return [{ code: Number(a.channelTypeCode.value), hire: llIsOffnet() ? a.hirePartnerCode.value : null }];
      }
      const base = [...a.channelTypeCode.options]
        .filter((o) => /^\d+$/.test(o.value) && !o.disabled)
        .map((o) => ({ code: Number(o.value), hire: llDefaultHireFor(o.value) }));
      const on = base.filter((x) => String(x.code) === LL_CH.ONNET);
      const off = base.filter((x) => String(x.code) !== LL_CH.ONNET);
      const on3 = [...on, ...on.map((x) => ({ ...x })), ...on.map((x) => ({ ...x }))];
      return v === 'ON3' ? on3 : v === 'OFF2' ? off : [...on3, ...off];
    }
    // Tab "Tất cả": luôn sinh đủ loại khảo sát cho 1 kind cụ thể (không phụ thuộc lựa chọn dropdown,
    // dropdown bị ẩn ở mode này) — dùng llAllowForKind để tôn trọng BR01-06.
    function llVariantsForKind(kind, cons) {
      return llAllowForKind(kind, cons).map((code) => ({ code: Number(code), hire: llDefaultHireFor(code) }));
    }
    function llCurrentServiceType() { return currentLlSurvey()?.serviceTypeId ?? null; }
    function llApplyServiceRules() {
      const st = llCurrentServiceType();
      const mode = llBandwidthMode(st);
      bwField.hidden = !(mode === 'generic' || mode === 'nix' || mode === 'gia-nix' || mode === 'nix-gia-optional' || mode === 'locked');
      a.bandwidth.disabled = mode === 'locked';
      if (mode === 'locked') a.bandwidth.value = String(LL_SDWAN_LOCKED[Number(st)]);
      bwLabel.textContent = mode === 'generic' || mode === 'locked' ? 'Băng thông (MB) *' : 'Băng thông NIX (MB) *';
      giaField.hidden = !(mode === 'gia' || mode === 'gia-nix' || mode === 'nix-gia-optional');
      giaLabel.textContent = 'Băng thông GIA (MB)' + (mode === 'nix-gia-optional' ? '' : ' *');
      // Loại khảo sát theo tab — đã đối chiếu form BMS thật (CH00086745, work 36516–36524, 2026-11-30)
      // + FR01 §8.1.4 field-spec (base-list theo loại địa chỉ) + BR01-06 (override đặc biệt theo dịch
      // vụ — áp dụng TRÊN base-list, không bị base-list giới hạn ngược lại):
      //   Trong nước: cả 3 (SD-WAN gói: khoá ONNET)
      //   Quốc tế:    base chỉ 2 OFFNET — không có ONNET (cũng khớp BR04-03, mọi dịch vụ)
      //   Trong DC:   base ONNET + OFFNET qua FPT — KHÔNG có OFFNET-không-qua-FPT trong base-list
      //   FTTH/SDwan+FTTH (BR01-06): override — LUÔN 2 OFFNET ở CẢ 3 loại địa chỉ (kể cả Trong DC),
      //               bất kể base-list của loại địa chỉ đó vốn không có OFFNET-không-qua-FPT.
      //   Tất cả:     gộp cả 3 ở trên — field Loại khảo sát/Hình thức thuê ẩn vì tự sinh hết (llAddRow).
      const cons = llChannelConstraint(st);
      if (llAddrType === 'all') {
        channelField.hidden = true;
        hireField.hidden = true;
        modeField.hidden = true;
        llChannelNotice.hidden = true;
      } else {
        modeField.hidden = false;
        const allow = llAllowForKind(llAddrType, cons);
        const ch = llLookups.channels.filter((c) => allow.includes(c.code));
        // Ô "Loại khảo sát" (user chốt 2026-12-11) — luôn 4 lựa chọn gọn; lựa chọn không hợp lệ với
        // dịch vụ / loại địa chỉ hiện tại vẫn HIỆN nhưng DISABLE (mờ) + có câu thông báo bên dưới:
        //   Tự nhập từng phiếu → hiện thêm ô "Loại phiếu" (ONNET / OFFNET qua FPT / OFFNET ngoài FPT; loại
        //     không được phép cũng disable) · ONNET (3 phiếu: FTI · TIN · PNC) · OFFNET (N phiếu) · Tất cả (3+N)
        //   `ch` đã lọc theo tab + dịch vụ (BR01-06): SD-WAN gói chỉ ONNET; FTTH chỉ OFFNET; Quốc tế không ONNET.
        const isOn = (c) => String(c.code) === LL_CH.ONNET;
        const chName = (c) => String(c.code) === LL_CH.OFFNET_FPT ? 'OFFNET qua hạ tầng FPT'
          : String(c.code) === LL_CH.OFFNET_ISP2 ? 'OFFNET không qua hạ tầng FPT' : (isOn(c) ? 'ONNET' : c.name);
        const hasOn = ch.some(isOn);
        const offs = ch.filter((c) => !isOn(c));
        const optIf = (v, label, ok) => { const o = opt(v, ok ? label : label + ' — không áp dụng'); o.disabled = !ok; return o; };
        const prevCh = a.channelTypeCode.value;
        a.channelTypeCode.innerHTML = '';
        [...llLookups.channels].sort((x, y) => Number(x.code) - Number(y.code))
          .forEach((c) => a.channelTypeCode.appendChild(optIf(c.code, chName(c), allow.includes(c.code))));
        const chOk = (v) => !!a.channelTypeCode.querySelector(`option[value="${v}"]:not([disabled])`);
        a.channelTypeCode.value = chOk(prevCh) ? prevCh : (ch[0] ? String(ch[0].code) : '');
        const prevMode = a.surveyMode.value;
        a.surveyMode.innerHTML = '';
        a.surveyMode.appendChild(opt('MANUAL', 'Tự nhập từng phiếu'));
        a.surveyMode.appendChild(optIf('ON3', 'ONNET (3 phiếu: FTI · TIN · PNC)', hasOn));
        a.surveyMode.appendChild(optIf('OFF2', `OFFNET (${offs.length || 2} phiếu)`, offs.length > 0));
        a.surveyMode.appendChild(optIf('ALL5', `Tất cả (${3 + (offs.length || 2)} phiếu)`, hasOn && offs.length > 0));
        const has = (v) => !!a.surveyMode.querySelector(`option[value="${v}"]:not([disabled])`);
        a.surveyMode.value = a.surveyMode.dataset.touched && has(prevMode) ? prevMode
          : ['ALL5', 'OFF2', 'ON3'].find(has) || 'MANUAL';
        // Thông báo khi chỉ có 1 nhóm / bị bớt loại
        const svName = currentLlSurvey()?.serviceName || currentLlSurvey()?.displayName || 'Dịch vụ này';
        let note = '';
        if (cons === 'locked-onnet') note = `${svName} (gói SD-WAN) chỉ khảo sát ONNET — không có OFFNET.`;
        else if (cons === 'offnet-only') note = `${svName} chỉ khảo sát OFFNET (qua hạ tầng FPT / không qua hạ tầng FPT) — không có ONNET.`;
        else if (llAddrType === 'international') note = 'Địa chỉ Quốc tế chỉ khảo sát OFFNET — không có ONNET.';
        else if (llAddrType === 'dc') note = 'Địa chỉ Trong DC chỉ có ONNET và OFFNET qua hạ tầng FPT — không có OFFNET không qua hạ tầng FPT.';
        llChannelNotice.textContent = note ? 'ℹ ' + note : '';
        llChannelNotice.hidden = !note;
        llSyncModeFields();
      }
      llCspBlock.hidden = Number(st) !== LL_CLOUD_CONNECT;
      llS2ServiceTag.dataset.serviceType = st ?? "";
      const sv = currentLlSurvey();
      llS2ServiceTag.textContent = sv ? (sv.serviceName || sv.displayName) : '';
      llS2ServiceTag.hidden = !sv;
    }
    function llSyncModeFields() {
      channelField.hidden = !llIsManual();
      llFilterHires();
    }
    function llFilterHires() {
      const c = a.channelTypeCode.value;
      hireField.hidden = !llIsOffnet();
      const allow = c === LL_CH.OFFNET_FPT ? [3504, 3508, 3509]
        : c === LL_CH.OFFNET_ISP2 ? [3501, 3502, 3503, 3505, 3506, 3507] : null;
      fillSelect(a.hirePartnerCode, llLookups.hires.filter((h) => !allow || allow.includes(Number(h.code))),
        (h) => opt(h.code, h.name));
    }
    a.channelTypeCode.addEventListener('change', () => llFilterHires());
    a.surveyMode.addEventListener('change', () => { a.surveyMode.dataset.touched = '1'; llSyncModeFields(); });

    // Chi nhánh (63 tỉnh cũ, theo Vùng) ↔ Tỉnh/TP (34 tỉnh mới sau sáp nhập 2025) — API không cho quan hệ,
    // user 2026-12-07: chọn Miền Nam mà Chi nhánh/Tỉnh không khớp nhau → map tay mã chi nhánh → mã tỉnh mới.
    const LL_BRANCH_PROV = {
      BGG: 'BN', BKN: 'TN', BNH: 'BN', CBG: 'CB', DBN: 'DB', HAG: 'TQ', HBH: 'PT', HDG: 'HP', HNI: 'HN', HNM: 'NB',
      HPG: 'HP', HTH: 'HT', HYN: 'HY', LCI: 'LC', LCU: 'LU', LSN: 'LS', NAN: 'NA', NBH: 'NB', NDH: 'NB', PTO: 'PT',
      QNH: 'QN', SLA: 'SL', TBH: 'HY', THA: 'TH', TNN: 'TN', TQG: 'TQ', VPC: 'PT', YBI: 'LC',
      AGG: 'AG', BDG: 'SG', BDH: 'GL', BLU: 'CM', BPC: 'DN', BTE: 'VL', BTN: 'LD', CMU: 'CM', CTO: 'CT', DKG: 'LD',
      DLK: 'DL', DNG: 'DA', DNI: 'DN', DTP: 'DT', GLI: 'GL', HCM: 'SG', HGG: 'CT', HUE: 'HU', KGG: 'AG', KHA: 'NT',
      KTM: 'QI', LAN: 'TI', LDG: 'LD', NTN: 'NT', PYN: 'DL', QBH: 'QT', QNI: 'QI', QNM: 'DA', QTI: 'QT', STG: 'CT',
      TGG: 'DT', TNH: 'TI', TVH: 'VL', VLG: 'VL', VTU: 'SG',
    };
    // Tỉnh mới → chi nhánh "chính" (khi user đổi Tỉnh thì Chi nhánh nhảy theo).
    const LL_PROV_BRANCH = {
      HN: 'HNI', SG: 'HCM', LC: 'LCI', SL: 'SLA', LS: 'LSN', CB: 'CBG', TQ: 'TQG', NB: 'NBH', HP: 'HPG', QN: 'QNH',
      TH: 'THA', NA: 'NAN', HT: 'HTH', QT: 'QTI', HU: 'HUE', QI: 'QNI', NT: 'KHA', GL: 'GLI', DN: 'DNI', LD: 'LDG',
      TI: 'TNH', DT: 'DTP', VL: 'VLG', CT: 'CTO', AG: 'AGG', PT: 'PTO', DB: 'DBN', LU: 'LCU', BN: 'BNH', TN: 'TNN',
      HY: 'HYN', DL: 'DLK', DA: 'DNG', CM: 'CMU',
    };
    const LL_REGION_MAIN_BRANCH = { HN: 'HNI', HCM: 'HCM' };
    const llProvOf = (id) => llLookups.provinces.find((pv) => String(pv.id) === String(id));
    async function llSyncProvinceFromBranch() {
      const code = LL_BRANCH_PROV[a.branchCode.value];
      const prov = code && llLookups.provinces.find((pv) => pv.code === code);
      if (prov) a.provinceId.value = String(prov.id);
      await llLoadCommunes(a.provinceId.value);
    }
    async function llLoadBranches(regionCode) {
      const region = llLookups.regions.find((r) => r.code === regionCode);
      if (!region) { fillSelect(a.branchCode, [], () => null); return; }
      if (!llLookups.branches[region.id]) llLookups.branches[region.id] = await llGet(`lookups/branches?regionId=${region.id}`);
      const branches = llLookups.branches[region.id];
      fillSelect(a.branchCode, branches, (b) => opt(b.code, b.name));
      // Tỉnh/TP chỉ còn các tỉnh thuộc Vùng đang chọn.
      const provCodes = new Set(branches.map((b) => LL_BRANCH_PROV[b.code]).filter(Boolean));
      const provs = llLookups.provinces.filter((pv) => provCodes.has(pv.code));
      fillSelect(a.provinceId, provs.length ? provs : llLookups.provinces, (pv) => opt(pv.id, pv.nameVN || pv.name));
      // Chi nhánh mặc định = chi nhánh chính của vùng (HNI / HCM) nếu chi nhánh hiện tại không thuộc vùng.
      if (!branches.some((b) => b.code === a.branchCode.dataset.kept)) {
        const main = LL_REGION_MAIN_BRANCH[regionCode];
        if (main && branches.some((b) => b.code === main)) a.branchCode.value = main;
      }
      a.branchCode.dataset.kept = a.branchCode.value;
      await llSyncProvinceFromBranch();
    }
    async function llLoadCommunes(provinceId) {
      if (!provinceId) { fillSelect(a.wardId, [], () => null); return; }
      if (!llLookups.communes[provinceId]) llLookups.communes[provinceId] = await llGet(`lookups/communes?provinceId=${provinceId}`);
      fillSelect(a.wardId, llLookups.communes[provinceId], (w) => opt(w.id, w.nameVN || w.name));
    }
    a.regionCode.addEventListener('change', () => llLoadBranches(a.regionCode.value).catch(llShowError));
    a.branchCode.addEventListener('change', () => { a.branchCode.dataset.kept = a.branchCode.value; llSyncProvinceFromBranch().catch(llShowError); });
    a.provinceId.addEventListener('change', () => {
      // Đổi Tỉnh → Chi nhánh nhảy theo (nếu chi nhánh đang chọn không thuộc tỉnh này).
      const pv = llProvOf(a.provinceId.value);
      if (pv && LL_BRANCH_PROV[a.branchCode.value] !== pv.code) {
        const br = LL_PROV_BRANCH[pv.code];
        if (br && [...a.branchCode.options].some((o) => o.value === br)) { a.branchCode.value = br; a.branchCode.dataset.kept = br; }
      }
      llLoadCommunes(a.provinceId.value).catch(llShowError);
    });
    // Chuỗi IDC: Location → Data Center → Room → Zone → Rack → Position U (giống popup BMS tab "Trong DC").
    async function llIdcGet(key, path) {
      if (!llLookups.idc[key]) llLookups.idc[key] = await llGet(path);
      return llLookups.idc[key];
    }
    const nameOf = (sel) => (sel.value ? sel.selectedOptions[0]?.text || null : null);
    async function llIdcCascade(from) {
      const steps = ['location', 'dc', 'room', 'zone', 'rack', 'pos'];
      const at = steps.indexOf(from);
      const clear = (sel) => fillSelect(sel, [], () => null, '— chọn —');
      if (at <= 0) fillSelect(a.idcLocationId, llLookups.idcLocations, (x) => opt(x.id, x.name), '— chọn Location —');
      if (at <= 1) { clear(a.idcDataCenterId); if (a.idcLocationId.value) fillSelect(a.idcDataCenterId,
        await llIdcGet('dc' + a.idcLocationId.value, `lookups/idc/data-centers?locationId=${a.idcLocationId.value}`), (x) => opt(x.id, x.name), '— chọn Data Center —'); }
      if (at <= 2) { clear(a.idcRoomId); if (a.idcDataCenterId.value) fillSelect(a.idcRoomId,
        await llIdcGet('room' + a.idcDataCenterId.value, `lookups/idc/rooms?dataCenterId=${a.idcDataCenterId.value}`), (x) => opt(x.id, x.name), '— chọn Room —'); }
      if (at <= 3) { clear(a.idcZoneId); if (a.idcRoomId.value) fillSelect(a.idcZoneId,
        await llIdcGet('zone' + a.idcRoomId.value, `lookups/idc/zones?roomId=${a.idcRoomId.value}`), (x) => opt(x.id, x.name), '— chọn Zone —'); }
      if (at <= 4) { clear(a.idcRackId); if (a.idcZoneId.value) fillSelect(a.idcRackId,
        await llIdcGet('rack' + a.idcZoneId.value, `lookups/idc/racks?zoneId=${a.idcZoneId.value}`), (x) => opt(x.id, x.name), '— chọn Rack —'); }
      clear(a.idcPositionU);
      if (a.idcRackId.value && a.idcPositionCode.value) {
        const pu = await llGetRaw(`lookups/idc/position-us?rackId=${a.idcRackId.value}`);
        const rear = a.idcPositionCode.value.toLowerCase() === 'rear';
        fillSelect(a.idcPositionU, (rear ? pu.emptyRear : pu.emptyFront) || [], (u) => opt(u, String(u)), '— chọn Position U —');
      }
    }
    // Auto-fill chuỗi IDC (Location→Data Center→Room→Zone→Rack→Vị trí đặt→Position U) — khác các
    // field khác, chuỗi này phải set giá trị TỪNG BƯỚC rồi mới cascade bước kế (mỗi bước chỉ fetch
    // list con khi bước cha đã CÓ giá trị thật, không chỉ có list để chọn).
    // Bộ địa chỉ mẫu user cung cấp (2026-12-01) cho khảo sát Trong DC — ưu tiên khớp đúng tên này,
    // fallback chọn option đầu tiên nếu danh mục thật đổi tên/không còn (không chặn form).
    const LL_IDC_DEFAULT = {
      location: 'FORNIX-HCM02', dataCenter: 'HCM02-DC-L03-2', room: 'FORNIX-HCM02-L03-2',
      zone: 'HCM02-L03-2-FTI', rack: 'Y1', position: 'Front', positionU: '15',
    };
    // Bỏ hết khoảng trắng (kể cả nhiều dấu cách liền nhau quanh dấu gạch ngang) trước khi so khớp —
    // tên thật trên BMS đôi khi có khoảng trắng thừa không đều (vd "FORNIX -  HCM02" thay vì
    // "FORNIX-HCM02"), so khớp exact theo text gốc sẽ fail dù về bản chất là cùng 1 tên.
    const squash = (s) => s.replace(/\s+/g, '');
    function pickByLabelOrFirst(sel, label) {
      const target = (label || '').trim().toLowerCase();
      if (!target) return firstRealOption(sel);
      const squashedTarget = squash(target);
      const opts = [...sel.options].filter((o) => o.value);
      const exact = opts.find((o) => o.textContent.trim().toLowerCase() === target);
      if (exact) return exact.value;
      const squashExact = opts.find((o) => squash(o.textContent.trim().toLowerCase()) === squashedTarget);
      if (squashExact) return squashExact.value;
      // Vẫn khác (hậu tố/tiền tố lạ) — thử so khớp "chứa" 2 chiều trước khi fallback hẳn về option đầu tiên.
      const partial = opts.find((o) => {
        const t = squash(o.textContent.trim().toLowerCase());
        return t.includes(squashedTarget) || squashedTarget.includes(t);
      });
      return partial ? partial.value : firstRealOption(sel);
    }
    async function llPrefillIdcChain() {
      // llSetAddrType gọi llIdcCascade('location') kiểu "fire-and-forget" (không await) khi đổi
      // tab — nếu user bấm "+ Thêm mới" ngay sau đó, list Location có thể CHƯA load xong, khiến
      // pickByLabelOrFirst không tìm thấy option nào (kể cả fallback) → cả chuỗi bị bỏ trống. Await
      // lại ở đây (idempotent, vô hại nếu đã load) để đảm bảo chắc chắn có list trước khi chọn.
      await llIdcCascade('location');
      if (!a.idcLocationId.value) a.idcLocationId.value = pickByLabelOrFirst(a.idcLocationId, LL_IDC_DEFAULT.location);
      if (a.idcLocationId.value) {
        await llIdcCascade('dc');
        if (!a.idcDataCenterId.value) a.idcDataCenterId.value = pickByLabelOrFirst(a.idcDataCenterId, LL_IDC_DEFAULT.dataCenter);
      }
      if (a.idcDataCenterId.value) {
        await llIdcCascade('room');
        if (!a.idcRoomId.value) a.idcRoomId.value = pickByLabelOrFirst(a.idcRoomId, LL_IDC_DEFAULT.room);
      }
      if (a.idcRoomId.value) {
        await llIdcCascade('zone');
        if (!a.idcZoneId.value) a.idcZoneId.value = pickByLabelOrFirst(a.idcZoneId, LL_IDC_DEFAULT.zone);
      }
      if (a.idcZoneId.value) {
        await llIdcCascade('rack');
        if (!a.idcRackId.value) a.idcRackId.value = pickByLabelOrFirst(a.idcRackId, LL_IDC_DEFAULT.rack);
      }
      if (!a.idcPositionCode.value) a.idcPositionCode.value = pickByLabelOrFirst(a.idcPositionCode, LL_IDC_DEFAULT.position);
      if (a.idcRackId.value && a.idcPositionCode.value) {
        await llIdcCascade('pos');
        // Position U là số thuần (vd "15") — không dùng pickByLabelOrFirst (fuzzy "chứa chuỗi" dễ
        // sai logic với số: "1" luôn là substring của "15"). Chỉ so khớp CHÍNH XÁC giá trị mẫu, nếu
        // U đó đang bị chiếm (không còn trong danh sách trống) thì lấy luôn vị trí trống đầu tiên.
        if (!a.idcPositionU.value) {
          const wanted = [...a.idcPositionU.options].find((o) => o.value === String(LL_IDC_DEFAULT.positionU));
          a.idcPositionU.value = wanted ? wanted.value : firstRealOption(a.idcPositionU);
        }
      }
    }
    a.idcLocationId.addEventListener('change', () => llIdcCascade('dc').catch(llShowError));
    a.idcDataCenterId.addEventListener('change', () => llIdcCascade('room').catch(llShowError));
    a.idcRoomId.addEventListener('change', () => llIdcCascade('zone').catch(llShowError));
    a.idcZoneId.addEventListener('change', () => llIdcCascade('rack').catch(llShowError));
    a.idcRackId.addEventListener('change', () => llIdcCascade('pos').catch(llShowError));
    a.idcPositionCode.addEventListener('change', () => llIdcCascade('pos').catch(llShowError));
    a.idcDeviceTypeId.addEventListener('change', async () => {
      a.idcSizeU.value = '';
      const id = a.idcDeviceTypeId.value;
      const list = id ? await llIdcGet('tpl' + id, `lookups/idc/device-templates?deviceTypeId=${id}`).catch((e) => { llShowError(e); return []; }) : [];
      fillSelect(a.idcDeviceTemplateId, list, (x) => opt(x.id, x.name), '— không chọn —');
    });
    a.idcDeviceTemplateId.addEventListener('change', () => {
      const t = (llLookups.idc['tpl' + a.idcDeviceTypeId.value] || []).find((x) => String(x.id) === a.idcDeviceTemplateId.value);
      a.idcSizeU.value = t?.deviceSize ?? '';
    });

    function llShowError(err) {
      const box = llS2Modal.hidden ? llS2Status : llS2ModalStatus; // popup đang mở → báo lỗi ngay trong popup
      box.innerHTML = '';
      box.appendChild(UI.h('div', { class: 'autoflow-line is-error' }, '✗ ' + (err.message || err)));
    }

    async function llEnsureLookups() {
      if (llLookupsLoaded) return;
      const [regions, channels, hires, provinces, ports, idcLocations, idcPositions, idcDeviceTypes,
        cspDirections, cspRegions, cspTypes] = await Promise.all([
        llGet('lookups/regions'), llGet('lookups/survey-channel-types'),
        llGet('lookups/partner-hire-types'), llGet('lookups/provinces'),
        llGet('lookups/port-interfaces'), llGet('lookups/idc/locations'),
        llGet('lookups/idc/positions'), llGet('lookups/idc/device-types'),
        llGet('lookups/direction-connection-csps'), llGet('lookups/region-connection-csps'),
        llGet('lookups/connection-csp-types'),
      ]);
      fillSelect(csp.directionConnectionCSPCode, cspDirections, (x) => opt(x.code, x.name), '— Hướng kết nối CSP —');
      fillSelect(csp.regionConnectionCSPCode, cspRegions, (x) => opt(x.code, x.name), '— Vùng kết nối CSP —');
      fillSelect(csp.connectionCSPTypeCode, cspTypes, (x) => opt(x.code, x.name), '— Phân loại kết nối —');
      Object.assign(llLookups, { regions, channels: [...channels].sort((x, y) => x.code.localeCompare(y.code)), hires, provinces,
        ports, idcLocations, idcPositions, idcDeviceTypes });
      fillSelect(a.portInterfaceCode, ports, (x) => opt(x.code, x.name), '— chọn Port Interface —');
      fillSelect(a.idcPositionCode, idcPositions, (x) => opt(x.value, x.label), '— chọn vị trí —');
      fillSelect(a.idcDeviceTypeId, idcDeviceTypes, (x) => opt(x.id, x.name), '— không chọn —');
      fillSelect(llS2RegionSelect, regions, (r) => opt(r.code, r.name), 'Chọn vùng');
      fillSelect(a.regionCode, regions, (r) => opt(r.code, r.name));
      fillSelect(a.provinceId, provinces, (pv) => opt(pv.id, pv.nameVN || pv.name));
      llLookupsLoaded = true;
    }
    // Mở form "Thêm mới": điền mặc định (ngày, data liên hệ ngẫu nhiên, vùng theo header).
    async function llOpenAddForm() {
      try {
        await llEnsureLookups();
        await currentLlSurvey()?.stPromise; // Work có sẵn: chờ biết loại dịch vụ rồi mới dựng form theo luật
        // Vùng ở "THÔNG TIN CHUNG" (header Bước 2, field bắt buộc) — trước đây luôn để trống
        // "Chọn vùng", phải tự chọn tay. Auto-fill như mọi field khác, chỉ khi đang trống.
        if (!llS2RegionSelect.value) llS2RegionSelect.value = firstRealOption(llS2RegionSelect);
        a.surveyPlanDate.value = plusDaysIso(0);
        a.deployPlanDate.value = plusDaysIso(90);
        a.bandwidth.value = '100';
        a.internationalBandwidth.value = '100';
        a.regionCode.value = llS2RegionSelect.value || 'HCM';
        await llLoadBranches(a.regionCode.value); // tự chọn Chi nhánh chính của vùng + Tỉnh/Phường khớp theo
        const name = randVnName();
        a.street.value = `${randHouseNumber()} Đường Test`;
        a.building.value = 'B1';
        a.contactName.value = name;
        a.contactPhone.value = randVnPhone();
        a.contactEmail.value = randEmail(name);
        a.isNeedSolution.value = 'false';
        a.internationalAddress.value = `${randHouseNumber()} Test Street, Singapore`;
        a.idcDevicePort.value = '';
        // Port Interface (bắt buộc ở Quốc tế/Trong DC) — trước đây để trống "— chọn Port Interface —".
        if (!a.portInterfaceCode.value) a.portInterfaceCode.value = firstRealOption(a.portInterfaceCode);
        // Cloud Connect (11017, BR01-06): auto-fill khối CSP như các field khác — chỉ khi đang
        // trống (giữ nguyên giá trị cũ khi mở lại popup, không ghi đè lựa chọn user đã chỉnh).
        if (Number(llCurrentServiceType()) === LL_CLOUD_CONNECT) {
          if (!csp.directionConnectionCSPCode.value) csp.directionConnectionCSPCode.value = firstRealOption(csp.directionConnectionCSPCode);
          if (!csp.regionConnectionCSPCode.value) csp.regionConnectionCSPCode.value = firstRealOption(csp.regionConnectionCSPCode);
          if (!csp.connectionCSPTypeCode.value) csp.connectionCSPTypeCode.value = firstRealOption(csp.connectionCSPTypeCode);
          if (!csp.portConnection.value.trim()) csp.portConnection.value = 'Port1';
          if (!csp.note.value.trim()) csp.note.value = 'Auto test data';
        }
        // Trong DC (hoặc tab "Tất cả" gộp cả 3): auto-fill cả chuỗi Location→...→Position U —
        // trước đây để trống hết, phải tự bấm qua từng cấp một cách thủ công.
        // DEBUG tạm: in ngay lên UI (không cần mở DevTools) để chẩn đoán — xem xong báo lại cho
        // Claude rồi gỡ bỏ đoạn này.
        const llDebugLine = (msg) => {
          llS2Status.appendChild(UI.h('div', { class: 'autoflow-line' }, msg));
        };
        llS2Status.innerHTML = '';
        llDebugLine('[LL-DEBUG] llAddrType=' + llAddrType + ' kinds=' + JSON.stringify(llKindsToProcess())
          + ' idcLocations.length=' + llLookups.idcLocations.length);
        if (llKindsToProcess().includes('dc')) {
          await llPrefillIdcChain().catch((e) => { llDebugLine('[LL-DEBUG] llPrefillIdcChain threw: ' + (e.message || e)); throw e; });
          llDebugLine('[LL-DEBUG] after prefill: location=' + a.idcLocationId.value + ' options=' + a.idcLocationId.options.length
            + ' dc=' + a.idcDataCenterId.value + ' room=' + a.idcRoomId.value + ' zone=' + a.idcZoneId.value
            + ' rack=' + a.idcRackId.value + ' pos=' + a.idcPositionCode.value + ' posU=' + a.idcPositionU.value);
        }
        llApplyServiceRules();
        llSetAddrType(llAddrType);
        llShowAddModal(true);
      } catch (err) { llShowError(err); }
    }
    // Tab hiện tại → danh sách loại địa chỉ cần xử lý: 1 loại bình thường, cả 3 loại khi 'all'.
    function llKindsToProcess() {
      return llAddrType === 'all' ? ['domestic', 'international'] : [llAddrType]; // DC tạm bỏ qua (2026-12-04)
    }
    // DEBUG tạm (gỡ sau khi xong): expose để gọi trực tiếp từ Console, không qua click, nhằm
    // xác định đúng chỗ gãy trên MÁY THẬT của user thay vì đoán qua môi trường test khác.
    if (opts.pageKind === 'll') {
      window.__llDebug = {
        a, llLookups, llAddrType: () => llAddrType, llKindsToProcess, llPrefillIdcChain,
        llCurrentServiceType, llChannelConstraint, currentLlSurvey,
      };
    }
    function llAddRow() {
      const mode = llBandwidthMode(llCurrentServiceType());
      const t = llAddrType;
      const kinds = llKindsToProcess();
      const need = [['Ngày dự kiến khảo sát', a.surveyPlanDate], ['Ngày dự kiến triển khai', a.deployPlanDate],
        ['Người liên hệ', a.contactName], ['Số điện thoại', a.contactPhone]];
      if (t !== 'all') {
        need.push(['Loại khảo sát', a.surveyMode]);
        if (llIsManual()) need.push(['Loại phiếu', a.channelTypeCode]);
        if (llIsOffnet()) need.push(['Hình thức thuê đối tác', a.hirePartnerCode]);
      }
      // 'all' cần đủ field của CẢ 3 loại địa chỉ cùng lúc (sinh đủ khảo sát cho cả 3).
      if (kinds.includes('domestic')) need.push(['Vùng kinh doanh', a.regionCode], ['Chi nhánh', a.branchCode],
        ['Tỉnh/Thành phố', a.provinceId], ['Phường/Xã', a.wardId], ['Đường/Phố', a.street]);
      if (kinds.includes('international') || kinds.includes('dc')) need.push(['Port Interface', a.portInterfaceCode]);
      if (kinds.includes('international')) need.push(['Địa chỉ quốc tế', a.internationalAddress]);
      if (kinds.includes('dc')) need.push(['Location', a.idcLocationId], ['Data Center', a.idcDataCenterId], ['Room', a.idcRoomId],
        ['Zone', a.idcZoneId], ['Rack', a.idcRackId], ['Vị trí đặt', a.idcPositionCode], ['Position U', a.idcPositionU]);
      if (!bwField.hidden && mode !== 'locked') need.push(['Băng thông', a.bandwidth]);
      if (!giaField.hidden && mode !== 'nix-gia-optional') need.push(['Băng thông GIA', a.internationalBandwidth]);
      const miss = need.filter(([, el]) => !String(el.value || '').trim()).map(([n]) => n);
      if (miss.length) { llShowError(new Error('Thiếu: ' + miss.join(', '))); return; }
      if (a.deployPlanDate.value <= a.surveyPlanDate.value) {
        llShowError(new Error('Ngày dự kiến triển khai phải sau ngày dự kiến khảo sát.')); return;
      }
      const ward = (llLookups.communes[a.provinceId.value] || []).find((w) => String(w.id) === a.wardId.value);
      const prov = llLookups.provinces.find((pv) => String(pv.id) === a.provinceId.value);
      const num = (el) => (el.value === '' ? null : Number(el.value));
      const headerRegion = llS2RegionSelect.selectedOptions[0]?.text || llS2RegionSelect.value || '';
      const cons = llChannelConstraint(llCurrentServiceType());
      // Field dùng chung cho mọi dòng được sinh ra — chỉ channelTypeCode/hirePartnerCode đổi theo variant,
      // và building/portInterfaceCode đổi theo kind (domestic vs quốc tế/DC), giống rule cũ trước khi có 'all'.
      function buildCommon(kind, code, hire) {
        const isDomestic = kind === 'domestic';
        return {
          building: isDomestic ? (a.building.value.trim() || null) : null,
          contactName: a.contactName.value.trim(), contactPhone: a.contactPhone.value.trim(),
          contactEmail: a.contactEmail.value.trim() || null,
          isMainAddress: false, mainAddressNote: null,
          isNeedSolution: a.isNeedSolution.value === 'true',
          surveyPlanDate: a.surveyPlanDate.value, deployPlanDate: a.deployPlanDate.value,
          hirePartnerCode: hire,
          portInterfaceCode: isDomestic ? null : a.portInterfaceCode.value,
          connectorStandardCode: null, cableRequestCode: null, cableTypeRefId: null,
          channelTypeCode: code,
          bandwidth: bwField.hidden ? null : num(a.bandwidth),
          internationalBandwidth: giaField.hidden ? null : num(a.internationalBandwidth),
        };
      }
      const llPointSuffix = () => (a.distinctAddr.checked ? ` - Điểm ${llRows.length + 1}` : '');
      function pushRow(kind, code, hire) {
        const sfx = llPointSuffix();
        if (kind === 'domestic') {
          const street = a.street.value.trim() + sfx;
          const data = {
            regionCode: a.regionCode.value, branchCode: a.branchCode.value,
            wardId: Number(a.wardId.value), provinceId: Number(a.provinceId.value),
            street,
            address: [street, ward?.nameVN || ward?.name, prov?.nameVN || prov?.name].filter(Boolean).join(', ') || null,
            ...buildCommon(kind, code, hire),
          };
          llRows.push({
            type: 'domestic', data,
            view: {
              channel: llChannelName(code),
              region: a.regionCode.selectedOptions[0]?.text || '',
              branch: a.branchCode.selectedOptions[0]?.text || '',
            },
          });
          return;
        }
        const common = buildCommon(kind, code, hire);
        const idcName = [nameOf(a.idcLocationId), nameOf(a.idcDataCenterId), nameOf(a.idcRoomId), nameOf(a.idcZoneId),
          nameOf(a.idcRackId) && 'Rack ' + nameOf(a.idcRackId), a.idcPositionU.value && `${a.idcPositionCode.value} U${a.idcPositionU.value}`]
          .filter(Boolean).join(' / ');
        const data = kind === 'international'
          ? { internationalAddress: a.internationalAddress.value.trim() + sfx, ...common }
          : {
            idcLocationId: Number(a.idcLocationId.value), idcLocationName: nameOf(a.idcLocationId),
            idcDataCenterId: Number(a.idcDataCenterId.value), idcDataCenterName: nameOf(a.idcDataCenterId),
            idcRoomId: Number(a.idcRoomId.value), idcRoomName: nameOf(a.idcRoomId),
            idcZoneId: Number(a.idcZoneId.value), idcZoneName: nameOf(a.idcZoneId),
            idcRackId: Number(a.idcRackId.value), idcRackName: nameOf(a.idcRackId),
            idcPositionCode: a.idcPositionCode.value, idcPositionU: Number(a.idcPositionU.value),
            idcSizeU: a.idcSizeU.value === '' ? null : Number(a.idcSizeU.value),
            idcDevicePort: a.idcDevicePort.value.trim() || null,
            idcDeviceTypeId: a.idcDeviceTypeId.value ? Number(a.idcDeviceTypeId.value) : null,
            idcDeviceTypeName: nameOf(a.idcDeviceTypeId),
            idcDeviceTemplateId: a.idcDeviceTemplateId.value ? Number(a.idcDeviceTemplateId.value) : null,
            idcDeviceTemplateName: nameOf(a.idcDeviceTemplateId),
            ...common, dcPoints: [],
          };
        llRows.push({
          type: kind, data,
          view: {
            channel: llChannelName(code),
            region: headerRegion,
            branch: kind === 'international' ? 'Quốc tế' : 'Trong DC',
            address: kind === 'international' ? data.internationalAddress : idcName,
          },
        });
      }
      // Bình thường: variant theo dropdown (1 hoặc N nếu chọn "Tất cả" trong CÙNG 1 loại địa chỉ).
      // Tab 'all': luôn sinh đủ loại cho MỖI loại địa chỉ (dropdown ẩn, không phụ thuộc lựa chọn).
      kinds.forEach((kind) => {
        const variants = t === 'all' ? llVariantsForKind(kind, cons) : llChannelVariants();
        variants.forEach(({ code, hire }) => pushRow(kind, code, hire));
      });
      llShowAddModal(false);
      llS2Status.innerHTML = '';
      llRenderRows();
    }
    function llRenderRows() {
      llS2CountEl.textContent = `(${llRows.length})`;
      llS2TableBody.innerHTML = '';
      if (!llRows.length) {
        llS2TableBody.appendChild(UI.h('tr', null, UI.h('td', { colspan: 9, class: 'll-empty' }, 'Không có dữ liệu!')));
        return;
      }
      llRows.forEach((r, i) => llS2TableBody.appendChild(UI.h('tr', null,
        UI.h('td', null, String(i + 1)),
        UI.h('td', null, '—'),
        UI.h('td', null, r.view.channel),
        UI.h('td', null, r.view.region),
        UI.h('td', null, r.view.branch),
        UI.h('td', null, r.view.address || r.data.address || ''),
        UI.h('td', null, `${r.data.contactName} · ${r.data.contactPhone}`),
        UI.h('td', null, 'Mới'),
        UI.h('td', null, UI.h('button', { class: 'll-link-btn', type: 'button',
          onclick: () => { llRows.splice(i, 1); llRenderRows(); } }, 'Xóa')))));
    }
    llRenderRows();

    const llS2Bar = llStageBar([{ key: 'check', label: 'Kiểm tra thông tin + địa chỉ' }, { key: 'create', label: 'Tạo phiếu yêu cầu khảo sát (SM)' }, { key: 'next', label: 'Điền sẵn Mã phiếu sang Bước 3' }], { selectable: false });
    const llS2Used = new Map(); // workId → mã phiếu đã tạo (chặn tạo trùng trong phiên)
    const llS2SubmitButton = UI.h('button', {
      class: 'btn-generate', type: 'button',
      onclick: async () => {
        llS2Status.innerHTML = '';
        const line = UI.h('div', { class: 'autoflow-line' });
        llS2Status.appendChild(line);
        const workId = llS2WorkIdInput.value.trim();
        const miss = [];
        if (!workId) miss.push('workId (chạy bước 1 trước)');
        if (!llS2RegionSelect.value) miss.push('Vùng');
        if (!llS2EmailsInput.value.trim()) miss.push('Email nắm thông tin');
        if (!llRows.length) miss.push('ít nhất 1 địa chỉ khảo sát');
        if (miss.length) { line.textContent = '✗ Thiếu: ' + miss.join(', '); line.classList.add('is-error'); llS2Bar.reset(); llS2Bar.mark('check', 'err'); return; }
        if (llS2Used.has(String(workId))) {
          line.textContent = `✗ workId ${workId} đã tạo phiếu khảo sát ${llS2Used.get(String(workId))} — không tạo trùng. Chọn dịch vụ khác / chạy Bước 1 trước.`;
          line.classList.add('is-error'); return;
        }
        llS2SubmitButton.disabled = true;
        llS2Bar.reset(); llS2Bar.mark('check', 'ok'); llS2Bar.mark('create', 'run'); llPipe.mark('b2', 'run');
        line.textContent = `⏳ Tạo phiếu yêu cầu khảo sát cho workId ${workId}…`;
        try {
          const resp = await api.generate('ll.create-survey-request', {
            smToken: await llSmToken(), workId: Number(workId),
            regionCode: llS2RegionSelect.value, emails: llS2EmailsInput.value.trim(),
            domesticAddresses: JSON.stringify(llRows.filter((r) => r.type === 'domestic').map((r) => r.data)),
            internationalAddresses: JSON.stringify(llRows.filter((r) => r.type === 'international').map((r) => r.data)),
            dcAddresses: JSON.stringify(llRows.filter((r) => r.type === 'dc').map((r) => r.data)),
            cloudConnect: JSON.stringify(llCloudConnectPayload() || {}),
          });
          const d = resp.result.data;
          line.textContent = `✓ Tạo phiếu khảo sát ${d.registrationCode || ''} thành công (workId ${workId}).`;
          llS2Used.set(String(workId), d.registrationCode || '?');
          llS2Bar.mark('create', 'ok'); if (d.registrationCode) llS2Bar.mark('next', 'ok'); llPipe.mark('b2', 'ok');
          if (d.registrationCode) { s3.code.value = d.registrationCode; llEnsureStep3Lookups().catch(() => {}); }
          // user 2026-12-11: B3 đã tải danh sách lúc tra Mã CH (trước khi có phiếu mới) → tải lại để phiếu vừa tạo hiện ở B3.
          // SM sinh các dòng HNDK…-000N bất đồng bộ → thử lại vài lần tới khi thấy mã vừa tạo.
          (async () => {
            const base = String(d.registrationCode || '');
            for (let i = 0; i < 4; i++) {
              await new Promise((r) => setTimeout(r, 2000 + i * 2000));
              try { await llLoadS3Codes({ refetch: true }); } catch { /* thử lại */ }
              if (!base || s3Items.some((it) => String(it.registrationCode).startsWith(base))) break;
            }
          })();
          // Phiếu đã tạo → dọn danh sách địa chỉ để phiếu sau không gửi kèm dòng cũ.
          llRows.length = 0; llRenderRows();
        } catch (err) {
          line.textContent = '✗ Tạo phiếu khảo sát thất bại: ' + (err.message || err);
          line.classList.add('is-error');
          llS2Bar.mark('create', 'err'); llPipe.mark('b2', 'err');
        } finally {
          llS2SubmitButton.disabled = false;
        }
      },
    }, '✓ Tạo yêu cầu');

    // ── LL Bước 4 (= BMS Bước 2): chọn dịch vụ đã KS Thành công → điều khoản + cước + liên hệ + địa chỉ triển khai ──
    // Yêu cầu user 2026-12-03:
    //  • Dropdown "Loại dịch vụ" CHỈ gồm dịch vụ của cơ hội có ≥1 địa chỉ với phiếu KS cuối cùng = Thành công (204).
    //  • Chọn dịch vụ → load các địa chỉ đó (bms-charge-details.rows ∩ phiếu 204), tự tick hết, bỏ/thêm được.
    //  • Cước 1 lần / cước tháng mặc định = (mặc định/địa chỉ) × số địa chỉ đang tick (vd 2 địa chỉ → 200.000 / 2.000.000), sửa được.
    //  • "Thêm chi tiết": CHỈ điền chi tiết triển khai (chia đều cước cho từng địa chỉ tick) — như bấm Thêm chi tiết ở BMS Bước 2.
    //  • Liên hệ thu cước / kỹ thuật: thêm nhiều cụm. "Tạo": lưu nháp (đặt contractValue) → lưu cước chi tiết → gửi chính thức.
    const LL_DEFAULT_PER_ADDR = { initial: 100000, monthly: 1000000 };
    const LL_SURVEY_SUCCESS = '204';
    const fmtVnd = (n) => Number(n || 0).toLocaleString('vi-VN');
    const llS4 = {
      // user 2026-12-11: vào ngang Bước 4 — nhập Mã CH ngay đây (Enter) = tra cứu cơ hội như ô trên cùng,
      // rồi chỉ liệt kê dịch vụ đủ điều kiện lên HĐ/PL để làm luôn.
      oppCode: UI.h('input', { class: 'app-input', type: 'text', placeholder: 'CH000… — tự điền theo Mã cơ hội ở trên, hoặc nhập rồi Enter' }),
      service: UI.h('select', { class: 'app-select' }, opt('', '— tra cứu Mã cơ hội để tải dịch vụ —')),
      // Giá trị lấy từ màn BMS thật (create-registration, 2026-12-03): TypeContract 1/3 (2 "tích hợp" bị ẩn ở màn này),
      // PaymentMethod 1=Trả trước · 2=Trả sau, Location(Pháp nhân ký HĐ) id 8/4 từ master-data/locations-for-regist.
      typeContract: UI.h('select', { class: 'app-select' }, opt('1', 'Hợp đồng dịch vụ'), opt('3', 'Hợp đồng hợp tác')),
      payMethod: UI.h('select', { class: 'app-select' }, opt('2', 'Trả sau'), opt('1', 'Trả trước')),
      location: UI.h('select', { class: 'app-select' }, opt('4', 'Chi nhánh Công ty TNHH MTV Viễn thông quốc tế FPT'), opt('8', 'Công ty TNHH MTV Viễn thông quốc tế FPT')),
      months: UI.h('input', { class: 'app-input', type: 'number', min: 1, step: 1, value: '1' }),
      acceptance: UI.h('input', { class: 'app-input', type: 'number', min: 1, step: 1, value: '30' }),
      initial: UI.h('input', { class: 'app-input', type: 'number', min: 0, step: 1, value: '0' }),
      monthly: UI.h('input', { class: 'app-input', type: 'number', min: 0, step: 1, value: '0' }),
    };
    const llS4Touched = { initial: false, monthly: false };
    const llS4MonthlyLbl = UI.h('span', { class: 'lbl' }, 'Cước tháng (tổng)');
    const llS4MonthsLbl = UI.h('span', { class: 'lbl' }, 'Số tháng sử dụng');
    const llS4FeeHint = UI.h('span', { class: 'hint', style: 'display:block;font-size:12px;color:var(--ink-300);margin-top:4px' }, 'Bao gồm cước cài đặt hoặc các chi phí trả một lần khác');
    const llS4MonthlyHint = UI.h('span', { class: 'hint', style: 'display:block;font-size:12px;color:var(--ink-300);margin-top:4px' }, 'Vui lòng nhập giá trị cước của 1 tháng (trước VAT)');
    const llS4MonthsHint = UI.h('span', { class: 'hint', style: 'display:block;font-size:12px;color:var(--ink-300);margin-top:4px' }, 'Vui lòng điền số tháng tương ứng với thời hạn hợp đồng đã ký');
    const llS4ThMonthly = UI.h('th', null, 'Cước tháng');
    // Đúng màn BMS thật: Trả sau → "Cước tháng" + "Số tháng sử dụng"; Trả trước → "Cước trả trước" + "Số tháng trả trước".
    function llS4SyncPayLabels() {
      const pre = llS4.payMethod.value === '1';
      llS4MonthlyLbl.textContent = pre ? 'Cước trả trước (tổng)' : 'Cước tháng (tổng)';
      llS4MonthlyHint.textContent = pre ? 'Vui lòng nhập giá trị cước trả trước (trước VAT)' : 'Vui lòng nhập giá trị cước của 1 tháng (trước VAT)';
      llS4MonthsLbl.textContent = pre ? 'Số tháng trả trước' : 'Số tháng sử dụng';
      llS4ThMonthly.textContent = pre ? 'Cước trả trước' : 'Cước tháng';
    }
    const llS4Status = UI.h('div', { class: 'autoflow-status' });
    const llS4Line = (msg, isErr) => llS4Status.appendChild(UI.h('div', { class: 'autoflow-line' + (isErr ? ' is-error' : '') }, msg));
    const llS4Info = UI.h('div', { class: 'hint', style: 'display:block;font-size:12px;color:var(--ink-300);margin-top:4px' }, '');
    const llS4Total = UI.h('div', { class: 'hint', style: 'display:block;font-size:12px;color:var(--ink-300);margin-top:4px' }, '');
    const llS4Services = new Map(); // option value → { serviceType, name, registrationId, rows, okRows }
    let llS4Reg = null;      // GET registration/{id} của dịch vụ đang chọn
    const llS4Rows = [];     // { row, cb, initialEl, monthlyEl, tr }

    // --- cụm liên hệ (thêm nhiều) ---
    function llClusterGroup(fields) {
      const el = UI.h('div', null);
      const items = [];
      function add(vals) {
        const inputs = {};
        const grid = UI.h('div', { class: 'field-grid' });
        fields.forEach(([key, label]) => {
          inputs[key] = UI.h('input', { class: 'app-input', type: 'text', value: (vals && vals[key]) || '', placeholder: label });
          grid.appendChild(field(label, inputs[key]));
        });
        const box = UI.h('div', { class: 'll-panel' });
        const rm = UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => {
          if (items.length <= 1) return;
          items.splice(items.findIndex((x) => x.box === box), 1); box.remove();
        } }, '− Xoá cụm');
        box.appendChild(grid); box.appendChild(UI.h('div', { class: 'll-panel-head' }, UI.h('span', null, ''), rm));
        items.push({ box, inputs }); el.appendChild(box);
      }
      return {
        el, add,
        reset(list) { items.length = 0; el.innerHTML = ''; (list && list.length ? list : [{}]).forEach(add); },
        values() { return items.map((x) => Object.fromEntries(Object.entries(x.inputs).map(([k, v]) => [k, v.value.trim()]))); },
      };
    }
    const llBillingGrp = llClusterGroup([['contactName', 'Tên'], ['contactPhone', 'SĐT'], ['contactEmail', 'Email'], ['address', 'Địa chỉ']]);
    const llTechGrp = llClusterGroup([['name', 'Tên'], ['phone', 'SĐT'], ['email', 'Email']]);
    llBillingGrp.reset(); llTechGrp.reset();

    // --- cụm thông tin triển khai ---
    const llS4Body = UI.h('tbody', null);
    const llS4CheckAll = UI.h('input', { type: 'checkbox', checked: true, title: 'Tick / bỏ tick tất cả' });
    const llS4Ticked = () => llS4Rows.filter((r) => r.cb.checked);
    // user 2026-12-08: Cước 1 lần / Cước tháng từng địa chỉ TỰ ĐIỀN theo tổng ở trên (chia đều cho địa chỉ đang tick),
    // không cần bấm "Thêm chi tiết" nữa — đổi tổng / tick / bỏ tick là tính lại ngay.
    let llS4Filled = true;
    function llS4Split(total, n) { const base = Math.floor(total / n); return Array.from({ length: n }, (_, i) => (i === n - 1 ? total - base * (n - 1) : base)); }
    // Chia đều tổng đã nhập cho các địa chỉ đang tick (dư dồn dòng cuối); địa chỉ bỏ tick = 0 → Σ cụm luôn = tổng ở trên.
    function llS4Distribute() {
      const ticked = llS4Ticked();
      llS4Rows.filter((r) => !r.cb.checked).forEach((r) => { r.initialEl.value = '0'; r.monthlyEl.value = '0'; });
      if (!ticked.length) return null;
      const a = llS4Split(Number(llS4.initial.value || 0), ticked.length), b = llS4Split(Number(llS4.monthly.value || 0), ticked.length);
      ticked.forEach((r, i) => { r.initialEl.value = String(a[i]); r.monthlyEl.value = String(b[i]); });
      return { a, b, n: ticked.length };
    }
    function llS4SyncTotals() {
      const n = llS4Ticked().length;
      if (!llS4Touched.initial) llS4.initial.value = String(LL_DEFAULT_PER_ADDR.initial * n);
      if (!llS4Touched.monthly) llS4.monthly.value = String(LL_DEFAULT_PER_ADDR.monthly * n);
      if (llS4Filled) llS4Distribute();
      llS4Total.textContent = `${n} địa chỉ được chọn · Giá trị HĐ/PL (contractValue) = cước 1 lần + ${llS4MonthlyLbl.textContent.replace(' (tổng)', '').toLowerCase()} = ${fmtVnd(Number(llS4.initial.value || 0) + Number(llS4.monthly.value || 0))} (chưa bao gồm VAT)`;
    }
    llS4.payMethod.addEventListener('change', () => { llS4SyncPayLabels(); llS4SyncTotals(); });
    llS4.initial.addEventListener('input', () => { llS4Touched.initial = true; llS4SyncTotals(); });
    llS4.monthly.addEventListener('input', () => { llS4Touched.monthly = true; llS4SyncTotals(); });
    llS4CheckAll.addEventListener('change', () => { llS4Rows.forEach((r) => { if (!r.cb.disabled) r.cb.checked = llS4CheckAll.checked; }); llS4SyncTotals(); });
    function llS4AddRow(row, ticked) {
      const cb = UI.h('input', { type: 'checkbox', checked: !!ticked });
      const initialEl = UI.h('input', { class: 'app-input', type: 'number', min: 0, value: '0' });
      const monthlyEl = UI.h('input', { class: 'app-input', type: 'number', min: 0, value: '0' });
      const dep = (llS4Reg?.listDeployAddress || []).find((d) => d.refCodeIntegrated && d.refCodeIntegrated === row.refKey) || {};
      // Fix 2026-12-08 (HĐ HNLC01944: bảng 5 dòng, HĐ chỉ có 2): dòng không có trong listDeployAddress của BMS
      // trước đây vẫn tick + tính cước nhưng bị BỎ ÂM THẦM khi gửi YC → khoá dòng + báo rõ.
      const notInBms = !!llS4Reg && !dep.refCodeIntegrated;
      if (notInBms) { cb.checked = false; cb.disabled = true; }
      const tr = UI.h('tr', notInBms ? { style: 'opacity:.6' } : null, UI.h('td', null, cb), UI.h('td', null, row.registrationCode || ''), UI.h('td', null, row.address || ''),
        UI.h('td', notInBms ? { style: 'color:var(--coral-400)' } : null, notInBms ? '⚠ BMS chưa có địa chỉ này trong YC HĐ/PL (chưa đồng bộ từ khảo sát) — không gửi được'
          : [dep.contactName, dep.contactPhone].filter(Boolean).join(' · ')), UI.h('td', null, initialEl), UI.h('td', null, monthlyEl));
      cb.addEventListener('change', llS4SyncTotals);
      llS4Rows.push({ row, cb, initialEl, monthlyEl, tr, dep });
      llS4Body.appendChild(tr);
    }
    function llS4RenderDeploy(svc) {
      llS4Body.innerHTML = ''; llS4Rows.length = 0; llS4CheckAll.checked = true; llS4Filled = true;
      if (!svc) { llS4SyncTotals(); return; }
      svc.okRows.forEach((r) => llS4AddRow(r, true));
      llS4SyncTotals();
    }
    async function llS4SelectService() {
      llS4Status.innerHTML = ''; llS4Reg = null;
      const svc = llS4Services.get(llS4.service.value);
      if (!svc) { llS4RenderDeploy(null); llS4Info.textContent = ''; return; }
      llS4Info.textContent = `⏳ Đang tải registration ${svc.registrationId}…`;
      try {
        const { token } = await getCachedOrFreshToken(llSaleEmail());
        llS4Reg = (await api.proxy(`registration/${svc.registrationId}`, token))?.data || {};
      } catch (err) { llS4Info.textContent = '⚠ Không đọc được registration: ' + (err.message || err); }
      llS4RenderDeploy(svc);
      const dep = (llS4Reg?.listDeployAddress || []);
      const f = dep.find((d) => svc.okRows.some((r) => r.refKey === d.refCodeIntegrated)) || dep[0] || {};
      const bc = llS4Reg?.listBillingContact || [], tc = llS4Reg?.listTechContact || [];
      llBillingGrp.reset(bc.length ? bc.map((c) => ({ contactName: c.contactName, contactPhone: c.contactPhone, contactEmail: c.contactEmail, address: c.address }))
        : [{ contactName: f.contactName, contactPhone: f.contactPhone, contactEmail: f.contactEmail, address: f.address }]);
      llTechGrp.reset(tc.length ? tc.map((c) => ({ name: c.name, phone: c.phone, email: c.email }))
        : [{ name: f.contactName, phone: f.contactPhone, email: f.contactEmail }]);
      if (llS4Reg?.typeContract) llS4.typeContract.value = String(llS4Reg.typeContract);
      const blocked = llS4Rows.filter((r) => r.cb.disabled).length;
      llS4Info.textContent = `✓ ${svc.name} · registration ${svc.registrationId} · ${svc.okRows.length} địa chỉ KS Thành công`
        + (blocked ? ` — ⚠ ${blocked} địa chỉ BMS chưa có trong YC (đã khoá, không gửi được; kiểm tra lại khảo sát ở Bước 3 rồi tải lại).` : ' (tự tick hết).');
      if (blocked) llS4Info.style.color = 'var(--coral-400)'; else llS4Info.style.color = '';
    }
    llS4.service.addEventListener('change', () => llS4SelectService());
    const llS4Lookup = () => {
      const c = llS4.oppCode.value.trim().toUpperCase();
      if (!c || c === llOppCode) { llS4LoadServices().catch(() => {}); return; }
      opportunityCodeInput.value = c; // tra cứu như ô trên cùng → tự nạp lại Bước 3 + Bước 4
      llS4.service.innerHTML = ''; llS4.service.appendChild(opt('', `⏳ Đang tra cứu ${c}…`));
      runOpportunityLookup();
    };
    llS4.oppCode.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); llS4Lookup(); } });
    llS4.oppCode.addEventListener('change', llS4Lookup);
    // Nạp dropdown: chỉ dịch vụ có địa chỉ với phiếu KS cuối cùng Thành công.
    async function llS4LoadServices() {
      llS4Services.clear(); llS4.service.innerHTML = '';
      llS4.oppCode.value = llOppCode || llS4.oppCode.value;
      if (!llOppCode) { llS4.service.appendChild(opt('', '— nhập Mã cơ hội (ở trên hoặc ô Mã cơ hội Bước 4) —')); return; }
      llS4.service.appendChild(opt('', '⏳ Đang tải dịch vụ đã KS Thành công…'));
      try {
        // Backend giữ 1 phiên TGT; các lần đăng nhập chồng nhau (tra cứu cơ hội, Bước 3...) có thể làm mất ticket → thử lại.
        let sv;
        for (let attempt = 1; ; attempt++) {
          try { sv = await llGetRaw(`surveys?search=${encodeURIComponent(llOppCode)}&pageNumber=1&pageSize=500`); break; } // "searchText" không lọc
          catch (e) { if (attempt >= 4) throw e; await new Promise((r) => setTimeout(r, 5000)); }
        }
        const okCodes = new Set((sv.items || []).filter((x) => x.bms_Opportunity === llOppCode && x.finalStatusCode === LL_SURVEY_SUCCESS).map((x) => x.registrationCode));
        // Loại dịch vụ ĐÃ tạo yêu cầu HĐ/PL (BMS gắn bgdApprovalStatus / regCode / contractNo / cmApprovalStatus trên services[]
        // của GET opportunities/{code}) → không load lại ở Bước 4.
        const created = new Set();
        try {
          const { token } = await getCachedOrFreshToken(llSaleEmail());
          const opp = await api.proxy(`opportunities/${encodeURIComponent(llOppCode)}`, token);
          ((opp?.data || opp)?.services || []).forEach((x) => {
            if (x.bgdApprovalStatus != null || x.cmApprovalStatus != null || x.regCode || x.contractNo) created.add(String(x.registrationId ?? ('t' + x.serviceType))); // theo registrationId: cơ hội có thể có 2 dịch vụ cùng loại
          });
        } catch (e) { console.warn('Không đọc được trạng thái HĐ/PL của cơ hội', e); }
        const llAll = (llOppServices || []).filter((s) => String(s.serviceGroup) === LL_SERVICE_GROUP && s.registrationId);
        const notEligible = []; // [tên, lý do] — hiện mờ để người vào ngang biết vì sao chưa làm được
        llAll.filter((s) => created.has(String(s.registrationId))).forEach((s) => notEligible.push([s, 'đã tạo YC HĐ/PL']));
        const list = llAll.filter((s) => !created.has(String(s.registrationId)));
        await Promise.all(list.map(async (s) => {
          try {
            const d = await llGetRaw(`bms-charge-details?refCode=${encodeURIComponent(llOppCode)}_${s.registrationId}&serviceGroupId=${LL_SERVICE_GROUP}&serviceTypeId=${s.serviceType}`);
            const rows = d.rows || [];
            const okRows = rows.filter((r) => okCodes.has(r.registrationCode));
            if (okRows.length) llS4Services.set('r-' + s.registrationId, { serviceType: s.serviceType, name: s.serviceTypeName || `Dịch vụ ${s.serviceType}`, registrationId: s.registrationId, rows, okRows });
            else notEligible.push([s, 'chưa có địa chỉ KS Thành công']);
          } catch (e) { notEligible.push([s, 'chưa có địa chỉ KS Thành công']); }
        }));
        llS4.service.innerHTML = '';
        const addNotEligible = () => {
          if (!notEligible.length) return;
          const g = UI.h('optgroup', { label: 'Chưa đủ điều kiện lên HĐ/PL' });
          notEligible.forEach(([s, why]) => { const o = opt('', `${s.serviceTypeName || 'Dịch vụ ' + s.serviceType} · reg ${s.registrationId} — ${why}`); o.disabled = true; g.appendChild(o); });
          llS4.service.appendChild(g);
        };
        if (!llS4Services.size) { llS4.service.appendChild(opt('', '— không còn dịch vụ KS Thành công nào chưa tạo HĐ/PL —')); addNotEligible(); llS4RenderDeploy(null); llS4Info.textContent = ''; return; }
        llS4.service.appendChild(opt('', '— chọn loại dịch vụ —'));
        [...llS4Services].forEach(([v, s]) => llS4.service.appendChild(opt(v, `${s.name} · reg ${s.registrationId} (${s.okRows.length} địa chỉ KS Thành công)`
          + (LL_DEPLOY_UNSUPPORTED_TYPES[s.serviceType] ? ' — ⛔ Bước 5 triển khai chưa hỗ trợ' : ''))));
        addNotEligible();
        if (llS4Services.size === 1) { llS4.service.value = [...llS4Services.keys()][0]; llS4SelectService(); }
        llS4Info.textContent = `${llS4Services.size} dịch vụ đã có phiếu KS cuối cùng Thành công.`;
      } catch (err) { llS4.service.innerHTML = ''; llS4.service.appendChild(opt('', '✗ Tải dịch vụ lỗi')); llS4Info.textContent = '✗ ' + (err.message || err); }
    }
    // "Thêm chi tiết": CHỈ điền chi tiết triển khai — chia đều cước cho từng địa chỉ đang tick (dư dồn dòng cuối).
    function llS4AddDetails() {
      llS4Status.innerHTML = '';
      if (!llS4Ticked().length) { llS4Line('✗ Chưa tick địa chỉ nào.', true); return false; }
      llS4Filled = true;
      const r = llS4Distribute();
      const pre = llS4.payMethod.value === '1' ? 'trả trước' : 'tháng';
      llS4Line(`✓ Đã điền chi tiết triển khai cho ${r.n} địa chỉ: cước 1 lần ${fmtVnd(r.a[0])}${r.a[0] !== r.a[r.a.length - 1] ? ' (dòng cuối ' + fmtVnd(r.a[r.a.length - 1]) + ')' : ''} · cước ${pre} ${fmtVnd(r.b[0])}${r.b[0] !== r.b[r.b.length - 1] ? ' (dòng cuối ' + fmtVnd(r.b[r.b.length - 1]) + ')' : ''}. Bỏ/tick địa chỉ sẽ tự tính lại cho khớp tổng.`);
      return true;
    }

    // --- Tự động duyệt BGĐ + CM (giống iVoice/SM) ---
    // BMS tạo bằng tài khoản sale TẠO cơ hội (lookup trả saleEmail/saleName → saleInput), không phải tài khoản tra cứu
    function llSaleEmail() { return currentSaleEmail() || toLoginEmail(LL_LOOKUP_USER); }
    const llAuto = {
      check: UI.h('input', { type: 'checkbox' }),
      bgd: UI.h('input', { class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width: 180px; display: inline-block;' }),
      // user 2026-12-07: CM duyệt mặc định = DuyVM4 (cùng tk BGĐ → dùng chung phiên SSO, đỡ login 2 tài khoản).
      cm: UI.h('input', { class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width: 180px; display: inline-block;' }),
    };
    // user 2026-12-08: đi TỪNG HĐ — registrationId = chỉ YC HĐ/PL vừa tạo; không truyền (nút Tiếp tục) = chỉ YC đang chờ BGĐ.
    // resume = nút "↻ Tiếp tục" (user 2026-12-11): dò TẤT CẢ dịch vụ của cơ hội — báo dịch vụ đang ở bước nào, chạy tiếp bước còn
    // thiếu (BGĐ chờ duyệt → duyệt; BGĐ xong mà CM chưa → new-CM; CM xong → nạp HĐ sang Bước 5 xem phiếu triển khai).
    async function llRunAutoApprove(opportunityId, { stopAfterBgd = false, registrationId = null, resume = false } = {}) {
      const bgdEmail = toLoginEmail(llAuto.bgd.value.trim());
      const cmEmail = toLoginEmail(llAuto.cm.value.trim());
      if (!bgdEmail || !cmEmail) { llS4Line('✗ Cần tài khoản BGĐ duyệt và CM duyệt.', true); llS4Bar.mark('bgd', 'err'); return false; }
      llS4Bar.mark('bgd', 'run');
      const bgdLine = llS4Line(`⏳ Đăng nhập BGĐ (${bgdEmail})…`);
      let bgdToken;
      try {
        const r = await getCachedOrFreshToken(bgdEmail); bgdToken = r.token;
        bgdLine.textContent = r.cached ? `✓ Dùng token BGĐ đã đăng nhập sẵn (${bgdEmail})` : `✓ Đăng nhập BGĐ thành công (${bgdEmail})`;
      }
      catch (err) { bgdLine.textContent = '✗ Đăng nhập BGĐ lỗi: ' + (err.message || err); bgdLine.classList.add('is-error'); llS4Bar.mark('bgd', 'err'); return false; }
      let regCodes = [];
      const apLine = llS4Line('⏳ Đang duyệt HĐ/PL bên BMS…');
      try {
        const resp = await api.generate('registration.approve-bms', {
          bearerToken: bgdToken, opportunityId,
          ...(registrationId ? { registrationIds: String(registrationId) } : resume ? {} : { onlyPending: 'true' }),
        });
        const rd = resp.result.data;
        regCodes = rd.regCodes || [];
        apLine.textContent = `✓ BMS duyệt xong — CMR: ${regCodes.join(', ') || '(không có)'}`;
        if (resume) {
          apLine.textContent = `✓ Dò trạng thái ${(rd.registrations || []).length + (rd.notSent || []).length} dịch vụ của ${opportunityId}:`;
          (rd.registrations || []).forEach((x) => llS4Line(`  • ${x.serviceTypeName || x.registrationId} (${x.regCode || x.registrationId}): `
            + (x.status === 'approved' ? 'BGĐ chờ duyệt → ✓ vừa duyệt' : 'BGĐ đã duyệt từ trước') + ' → kiểm tra CM bên dưới'));
          (rd.notSent || []).forEach((x) => llS4Line(`  • ${x.serviceTypeName || x.registrationId} (${x.registrationId}): ⚠ CHƯA gửi YC HĐ/PL`
            + ' — chọn dịch vụ này ở Bước 4 rồi bấm Tạo YC HĐ/PL (cần nhập cước, tool không tự làm)', true));
        }
      } catch (err) { apLine.textContent = '✗ Duyệt BMS lỗi: ' + (err.message || err); apLine.classList.add('is-error'); llS4Bar.mark('bgd', 'err'); return false; }
      s5.codes.value = ''; // Bước 5 chỉ nhận HĐ của lượt này (không cộng dồn HĐ cũ của cơ hội)
      if (!regCodes.length) { llS4Line('⚠ Không tìm được Mã YC (CMR code) nào — dừng ở đây', true); llS4Bar.mark('bgd', 'err'); return false; }
      llS4Bar.mark('bgd', 'ok');
      if (stopAfterBgd) { llS4Line('■ Dừng sau BGĐ duyệt (theo thanh "Chạy tới").'); return true; }
      llS4Bar.mark('cm', 'run');
      let cmOk = true;
      const cmLine = llS4Line(`⏳ Lấy new-CM token (${cmEmail})…`);
      let cmToken;
      try {
        const r = await getCachedOrFreshNewCmToken(cmEmail); cmToken = r.token;
        cmLine.textContent = r.cached ? `✓ Dùng token new-CM đã đăng nhập sẵn (${cmEmail})` : `✓ Đăng nhập new-CM thành công (${cmEmail})`;
      }
      catch (err) { cmLine.textContent = '✗ Lấy new-CM token lỗi: ' + (err.message || err); cmLine.classList.add('is-error'); llS4Bar.mark('cm', 'err'); return false; }
      // user 2026-12-08: chỉ làm trên new-CM — bỏ bước lấy old-CM token + "Sync BMS v2" (registration.approve-cm).
      const oldCmToken = null;
      for (const regCode of regCodes) {
        const line = llS4Line(`⏳ new-CM thực hiện YCHD LL ${regCode} (tạo HĐ/PL — có thể mất >20s)…`);
        let newCmDone = false;
        try {
          const d = (await api.generate('ll.cm-execute', { cmToken, regCode })).result.data;
          line.textContent = d.skipped
            ? `✓ ${regCode} new-CM đã xong từ trước (HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'})`
            : `✓ ${regCode} new-CM xong — HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'}`;
          newCmDone = true;
          // SM lưu appendixContractNo riêng (vd HNLL38265) ≠ số PL bên CM (HNLC01907-001) → điền số HĐ (contractNo khớp SM).
          llS5AddCode(d.contractNo || d.subContractNo);
        } catch (err) {
          line.textContent = `✗ new-CM chưa finalize ${regCode}: ` + (err.message || err); line.classList.add('is-error'); cmOk = false;
          llS4Line('→ Record CHƯA bị khóa. Duyệt DEM tay trên new-CM rồi chạy lại.', false);
        }
        if (newCmDone && oldCmToken) {
          const syncLine = llS4Line(`⏳ Sync BMS v2 (old-CM) cho ${regCode}…`);
          try {
            const d = (await api.generate('registration.approve-cm', { cmToken: oldCmToken, regCode })).result.data;
            syncLine.textContent = d.skipped
              ? `✓ BMS v2 đã sync từ trước (HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'})`
              : `✓ BMS v2 sync xong — HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'}`;
          } catch (err) { syncLine.textContent = `✗ Sync BMS v2 lỗi ${regCode}: ` + (err.message || err); syncLine.classList.add('is-error'); }
        }
      }
      llS4Bar.mark('cm', cmOk ? 'ok' : 'err');
      if (resume && cmOk) llS4Line('→ Đã nạp các HĐ sang Bước 5 — danh sách ở đó hiện trạng thái từng phiếu triển khai; phiếu chưa Thành công thì tick rồi Duyệt triển khai.');
      return cmOk;
    }

    // Làm tiếp cho YC đã gửi trước đó (vd lần trước dừng ở "Gửi YC"): BGĐ duyệt (+ CM nếu thanh chọn tới CM).
    const llS4Resume = UI.h('button', {
      class: 'btn-generate ll-add-btn', type: 'button', style: 'margin-top:8px',
      onclick: async () => {
        if (!llOppCode) { llS4Line('✗ Tra cứu Mã cơ hội trước.', true); return; }
        llS4Resume.disabled = true; llS4Submit.disabled = true;
        llS4Status.innerHTML = ''; llS4Bar.reset(); llS4Bar.markMany(['draft', 'charge', 'submit'], 'ok'); llPipe.mark('b4', 'run');
        try {
          const ok = await llRunAutoApprove(llOppCode, { stopAfterBgd: llS4Bar.stop() === 'bgd', resume: true });
          llPipe.mark('b4', ok ? 'ok' : 'err');
        } finally { llS4Resume.disabled = false; llS4Submit.disabled = false; }
      },
    }, '↻ Tiếp tục: dò từng dịch vụ của cơ hội đang thiếu bước nào (BGĐ / CM / triển khai) và làm tiếp');
    // --- Tạo YCHD/PL: lưu nháp (đặt contractValue) → lưu cước chi tiết → gửi chính thức ---
    const llS4Submit = UI.h('button', {
      class: 'btn-generate', type: 'button',
      onclick: async () => {
        llS4Status.innerHTML = '';
        const svc = llS4Services.get(llS4.service.value);
        if (!svc) { llS4Line('✗ Chọn loại dịch vụ (đã KS Thành công).', true); return; }
        const ticked = llS4Ticked();
        if (!ticked.length) { llS4Line('✗ Chưa tick địa chỉ nào.', true); return; }
        const noKey = ticked.filter((r) => !r.row.refKey).map((r) => r.row.registrationCode);
        if (noKey.length) { llS4Line(`✗ ${noKey.join(', ')}: chưa có mã liên kết BMS (refKey) — gửi sẽ bị thiếu địa chỉ. Bỏ tick hoặc tải lại Bước 4.`, true); return; }
        // Chưa bấm "Thêm chi tiết" (mọi dòng = 0) → tự điền như BMS.
        // Σ từng dòng lệch tổng ở trên (vd chưa tính lại) → chia lại; khớp rồi thì giữ nguyên (tôn trọng chỉnh tay từng dòng).
        const sumA = ticked.reduce((t, r) => t + Number(r.initialEl.value || 0), 0), sumB = ticked.reduce((t, r) => t + Number(r.monthlyEl.value || 0), 0);
        if (sumA !== Number(llS4.initial.value || 0) || sumB !== Number(llS4.monthly.value || 0)) llS4Distribute();
        const fee = ticked.reduce((s, r) => s + Number(r.initialEl.value || 0), 0);
        const monthly = ticked.reduce((s, r) => s + Number(r.monthlyEl.value || 0), 0);
        if (fee + monthly <= 0) { llS4Line('✗ Nhập Cước 1 lần và/hoặc Cước tháng (tổng > 0).', true); return; }
        if (!(Number(llS4.acceptance.value) > 0)) { llS4Line('✗ Nhập "Thời hạn KH nghiệm thu (ngày)" lớn hơn 0 — new-CM bắt buộc, thiếu thì CM không tạo được HĐ/PL.', true); return; }
        if (!(Number(llS4.months.value) > 0)) { llS4Line(`✗ Nhập "${llS4MonthsLbl.textContent}" lớn hơn 0 (BMS bắt buộc).`, true); return; }
        const refCode = `${llOppCode}_${svc.registrationId}`;
        llS4Submit.disabled = true;
        const stop4 = llS4Bar.stop();
        llS4Bar.reset(); llPipe.mark('b4', 'run');
        let cur4 = 'draft';
        try {
          const { token } = await getCachedOrFreshToken(llSaleEmail());
          const common = {
            bmsToken: token, opportunityId: llOppCode, registrationId: svc.registrationId,
            feeContract: fee, monthlyFeeContract: monthly,
            typeContract: Number(llS4.typeContract.value), paymentMethod: Number(llS4.payMethod.value),
            locationId: Number(llS4.location.value), dateContractMonth: Number(llS4.months.value || 1), acceptanceDate: Number(llS4.acceptance.value),
            selectedRefKeys: ticked.map((r) => r.row.refKey).filter(Boolean).join(','),
            billingContactsJson: JSON.stringify(llBillingGrp.values().filter((c) => Object.values(c).some(Boolean))),
            techContactsJson: JSON.stringify(llTechGrp.values().filter((c) => Object.values(c).some(Boolean))),
          };
          const l1 = llS4Line('⏳ [1/3] Lưu nháp yêu cầu (đặt giá trị HĐ/PL)…');
          llS4Bar.mark('draft', 'run');
          await api.generate('ll.insert-bms-registration', { ...common, isUpdateTemp: true });
          l1.textContent = `✓ [1/3] Đã lưu nháp — contractValue ${fmtVnd(fee + monthly)}`;
          llS4Bar.mark('draft', 'ok');
          if (stop4 === 'draft') { llS4Line('■ Dừng sau Lưu nháp (theo thanh "Chạy tới").'); llPipe.mark('b4', 'ok'); return; }
          cur4 = 'charge'; llS4Bar.mark('charge', 'run');
          const l2 = llS4Line(`⏳ [2/3] Lưu cước chi tiết ${ticked.length} địa chỉ…`);
          const details = ticked.map((r) => ({
            registrationCode: r.row.registrationCode, initialFee: Number(r.initialEl.value || 0), totalAmt: Number(r.monthlyEl.value || 0),
            totalMonth: llS4.payMethod.value === '1' ? Number(llS4.months.value || 0) : 0, // Trả trước: totalMonth = số tháng trả trước
            bandwidth: r.row.bandwidth ?? undefined, internationalBandwidth: r.row.internationalBandwidth ?? undefined,
          }));
          await api.generate('ll.save-charge-details', {
            smToken: await llSmToken(), refCode, serviceGroupId: LL_SERVICE_GROUP, serviceTypeId: String(svc.serviceType),
            isIntegratedService: false, paymentTypeCode: llS4.payMethod.value === '1' ? '3901' : '3902', chargeCurrentDetailsJson: JSON.stringify(details),
          });
          l2.textContent = `✓ [2/3] Đã lưu cước chi tiết (${ticked.length} địa chỉ)`;
          llS4Bar.mark('charge', 'ok');
          if (stop4 === 'charge') { llS4Line('■ Dừng sau Lưu cước chi tiết (theo thanh "Chạy tới").'); llPipe.mark('b4', 'ok'); return; }
          cur4 = 'submit'; llS4Bar.mark('submit', 'run');
          const l3 = llS4Line('⏳ [3/3] Gửi Yêu cầu tạo HĐ/PL lên BMS…');
          const d = (await api.generate('ll.insert-bms-registration', { ...common, isUpdateTemp: false })).result.data;
          l3.textContent = `✓ [3/3] Đã tạo Yêu cầu HĐ/PL trên BMS — ${d.refCode} · contractValue ${fmtVnd(d.contractValue)} · ${d.status}`;
          llS4Bar.mark('submit', 'ok');
          let ok4 = true;
          if (stop4 === 'bgd' || stop4 === 'cm') {
            cur4 = 'bgd';
            // BMS xử lý YCHD bất đồng bộ — chờ 4s để bgdApprovalStatus chuyển sang PENDING trước khi duyệt.
            await new Promise((r) => setTimeout(r, 4000));
            ok4 = await llRunAutoApprove(llOppCode, { stopAfterBgd: stop4 === 'bgd', registrationId: svc.registrationId });
          }
          else llS4Line('■ Dừng sau Gửi YC tạo HĐ/PL (theo thanh "Chạy tới") — chưa duyệt BGĐ/CM.');
          llPipe.mark('b4', ok4 ? 'ok' : 'err');
          if (ok4 && stop4 === 'cm') llPipe.mark('b5', null);
          llS4LoadServices().catch(() => {}); // dịch vụ vừa tạo xong biến khỏi dropdown
        } catch (err) { llS4Line('✗ Tạo YCHĐ/PL lỗi: ' + (err.message || err), true); llS4Bar.mark(cur4, 'err'); llPipe.mark('b4', 'err'); }
        finally { llS4Submit.disabled = false; }
      },
    }, 'Tạo yêu cầu HĐ/PL (BMS)');

    // Thanh "làm tới đâu" Bước 4: 3 giai đoạn tạo YC HĐ/PL + duyệt BGĐ + CM tạo HĐ/PL (thay checkbox Tự động duyệt).
    const llS4Bar = llStageBar([
      { key: 'draft', label: 'Lưu nháp YC (giá trị HĐ/PL)' },
      { key: 'charge', label: 'Lưu cước chi tiết' },
      { key: 'submit', label: 'Gửi YC tạo HĐ/PL (BMS)' },
      { key: 'bgd', label: 'BGĐ duyệt' },
      { key: 'cm', label: 'new-CM tạo HĐ/PL' },
    ], { initial: 'cm' });
    const llFeePanel = UI.h('section', { class: 'll-panel' },
      UI.h('div', { class: 'll-panel-title' }, 'BMS · BƯỚC 2 — TẠO YÊU CẦU HĐ/PL'),
      UI.h('div', { class: 'field-grid' },
        field('Mã cơ hội', llS4.oppCode, 'vào thẳng Bước 4: nhập Mã cơ hội rồi Enter'),
        field('Loại dịch vụ * (dịch vụ đủ điều kiện lên HĐ/PL)', llS4.service)),
      llS4Info,
      // user 2026-12-07: cụm điều khoản/cước/liên hệ đã có mặc định → gập lại, cần sửa thì bấm mở.
      UI.h('details', { class: 'll-fold' },
      UI.h('summary', { class: 'll-panel-title' }, 'THÔNG TIN HĐ/PL · CƯỚC · LIÊN HỆ'),
      UI.h('div', { class: 'field-grid' },
        field('Phân loại hợp đồng', llS4.typeContract),
        field('Hình thức thanh toán', llS4.payMethod)),
      UI.h('div', { class: 'field-grid' },
        field('Pháp nhân ký HĐ *', llS4.location),
        UI.h('label', { class: 'd-block' }, UI.h('div', { class: 'field-label' }, llS4MonthsLbl), llS4.months, llS4MonthsHint)),
      UI.h('div', { class: 'field-grid' },
        field('Thời hạn KH nghiệm thu (ngày) *', llS4.acceptance, 'new-CM bắt buộc khi tạo hợp đồng')),
      UI.h('div', { class: 'field-grid' },
        UI.h('label', { class: 'd-block' }, UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Cước trả một lần (tổng)')), llS4.initial, llS4FeeHint),
        UI.h('label', { class: 'd-block' }, UI.h('div', { class: 'field-label' }, llS4MonthlyLbl), llS4.monthly, llS4MonthlyHint)),
      llS4Total,
      UI.h('div', { class: 'll-panel-title', style: 'margin-top:12px' }, 'LIÊN HỆ THU CƯỚC'),
      llBillingGrp.el,
      UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => llBillingGrp.add() }, '+ Thêm cụm liên hệ thu cước'),
      UI.h('div', { class: 'll-panel-title', style: 'margin-top:12px' }, 'LIÊN HỆ KỸ THUẬT'),
      llTechGrp.el,
      UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => llTechGrp.add() }, '+ Thêm cụm liên hệ kỹ thuật')),
      UI.h('div', { class: 'll-panel-head', style: 'margin-top:12px' },
        UI.h('div', { class: 'll-panel-title' }, 'THÔNG TIN TRIỂN KHAI (ĐỊA CHỈ KS THÀNH CÔNG)')), // nút "Thêm chi tiết" bỏ — cước tự điền
      UI.h('div', { class: 'll-table-wrap' },
        UI.h('table', { class: 'll-table' },
          UI.h('thead', null, UI.h('tr', null, UI.h('th', null, llS4CheckAll),
            ...['Mã PĐK', 'Địa chỉ', 'Liên hệ triển khai', 'Cước 1 lần'].map((x) => UI.h('th', null, x)), llS4ThMonthly)),
          llS4Body)),
      UI.h('div', { class: 'd-flex align-items-center gap-2', style: 'padding: 10px 0 4px; border-top: 1px solid var(--ink-700); margin-top: 6px; flex-wrap: wrap;' },
        UI.h('span', null, 'Tài khoản BGĐ duyệt:'), llAuto.bgd,
        UI.h('span', null, '  CM duyệt:'), llAuto.cm,
        UI.h('span', { class: 'hint' }, '— phê duyệt thật')),
      // llS4Bar.el, — user 2026-12-07: bỏ thanh tiến trình từ Bước 2 trở đi (mặc định chạy hết)
      llS4Submit, // nút ở DƯỚI CÙNG như Bước 1
      llS4Resume,
      llS4Status);

    const llStep2Body = UI.h('div', { class: 'gen-body ll-step2' },
      UI.h('div', { class: 'll-step2-head' },
        UI.h('div', { class: 'll-step-eyebrow' }, 'Bước 2'),
        UI.h('h3', { class: 'll-step2-title' }, 'TẠO YÊU CẦU KHẢO SÁT')),
      UI.h('div', { class: 'll-tags' }, llS2ServiceTag, llS2PriorityTag),
      field('workId (Công việc khảo sát ở bước 1)', llS2WorkIdInput),
      UI.h('section', { class: 'll-panel' },
        UI.h('div', { class: 'll-panel-title' }, 'THÔNG TIN CHUNG'),
        UI.h('div', { class: 'field-grid' },
          field('Vùng *', llS2RegionSelect),
          field('Email nắm thông tin *', llS2EmailsInput))),
      UI.h('section', { class: 'll-panel' },
        UI.h('div', { class: 'll-panel-head' },
          UI.h('div', { class: 'll-panel-title' }, 'DANH SÁCH KHẢO SÁT ', llS2CountEl),
          UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => llOpenAddForm() }, '+ Thêm mới')),
        // llS2AddForm → nằm trong popup llS2Modal (gắn vào body)
        UI.h('div', { class: 'll-table-wrap' },
          UI.h('table', { class: 'll-table' },
            UI.h('thead', null, UI.h('tr', null,
              ...['STT', 'Mã PĐK', 'Loại khảo sát', 'Vùng kinh doanh', 'Chi nhánh', 'Địa chỉ khảo sát', 'Người liên hệ', 'Trạng thái', 'Thao tác']
                .map((t) => UI.h('th', null, t)))),
            llS2TableBody))),
      // llS2Bar.el, — user 2026-12-07: bỏ thanh tiến trình từ Bước 2 trở đi (mặc định chạy hết)
      llS2SubmitButton, // nút ở DƯỚI CÙNG như Bước 1
      llS2Status);

    // ── LL bước 3: Duyệt phiếu khảo sát → Thành công (màn sm/v2/ll/surveys/:id) ─────────
    // User chỉ quy trình 2026-11-30: Thông tin dịch vụ → Giám sát (Thuê bao "Hạ tầng FTI" →
    // Access "FTI" + phương án + Thành công → Core + phương án + Thành công) → Kết quả cuối cùng
    // = Thành công. Backend: ll.approve-survey (body bắt từ request thật, xem generator).
    const S3_PORTS = ['1710', '1711', '1712', '1713', '1714', '1715']; // 100M..400G — đúng list popup BMS
    const S3_CHANNELS = [['6100', 'ONNET'], ['6101', 'OFFNET qua hạ tầng FPT'], ['6102', 'OFFNET không qua hạ tầng FPT']];
    const s3 = {
      code: UI.h('input', { class: 'app-input', type: 'text', placeholder: 'HNDK002149 (tự điền sau bước 2, hoặc chọn ở danh sách Mã khảo sát dưới)' }),
      channelType: UI.h('select', { class: 'app-select' },
        opt('', '— chọn loại khảo sát —'), ...S3_CHANNELS.map(([v, l]) => opt(v, l)),
        opt('ALL5', 'Tất cả')),
      approver: UI.h('input', { class: 'app-input', type: 'text', value: LL_APPROVER_USER }),
      port: UI.h('select', { class: 'app-select' }),
      cableReq: UI.h('select', { class: 'app-select' }),
      connector: UI.h('select', { class: 'app-select' }),
      cableType: UI.h('select', { class: 'app-select' }),
      subUnit: UI.h('select', { class: 'app-select' }),
      accUnit: UI.h('select', { class: 'app-select' }),
      technicalName: UI.h('input', { class: 'app-input', type: 'text', value: 'Nguyen Van Ky Thuat' }),
      technicalPhoneNumber: UI.h('input', { class: 'app-input', type: 'text', value: '0900000000' }),
      groupPoint: UI.h('input', { class: 'app-input', type: 'text', value: 'TD-AUTO-TEST' }),
      ring: UI.h('select', { class: 'app-select' }, ...['Cacti', 'OPSview', 'Cacti-OPS', 'Other'].map((x) => opt(x, x))),
      olt: UI.h('select', { class: 'app-select' }, ...['1', '2', '3', '4', '5'].map((x) => opt(x, x))),
      portInfo: UI.h('select', { class: 'app-select' }, ...['100', '1000', '10000'].map((x) => opt(x, x))),
    };
    s3.portInfo.value = '1000';
    s3.stopAfter = UI.h('select', { class: 'app-select' },
      opt('', 'Hết — chốt Thành công'), opt('service-info', 'Chỉ Thông tin dịch vụ'),
      opt('supervision', 'Tới Giám sát (chưa chốt kết quả)'), opt('fail', 'Chốt Không thành công'));
    // Thanh "làm tới đâu" Bước 3 — thay cho dropdown Chạy tới (dropdown giữ ẩn để giữ value).
    const s3Bar = llStageBar([
      { key: 'service-info', label: 'Thông tin dịch vụ' },
      { key: 'supervision', label: 'Giám sát (Thuê bao · Access · Đối tác/PTS)' },
      { key: '', label: 'Kết quả KS cuối = Thành công' },
      { key: 'fail', label: 'hoặc: Chốt Không thành công', alt: true },
    ], { selectEl: s3.stopAfter });
    const s3CableTypeField = field('Loại cáp *', s3.cableType);
    const s3Status = UI.h('div', { class: 'autoflow-status' });
    const s3AccUnitField = field('Access — Đơn vị *', s3.accUnit);
    const s3ConstructionPlanBlock = UI.h('div', null,
      UI.h('div', { class: 'll-subtitle' }, 'Phương án thi công Access (kèm ảnh dummy.png) · Core: chỉ ảnh'),
      UI.h('div', { class: 'field-grid-3' },
        field('Ring *', s3.ring), field('Switch/OLT *', s3.olt), field('Port *', s3.portInfo)));
    const s3TechContactBlock = UI.h('div', { class: 'field-grid' },
      field('Tên kỹ thuật *', s3.technicalName), field('Số điện thoại kỹ thuật *', s3.technicalPhoneNumber),
      field('Tập điểm', s3.groupPoint, 'chỉ áp dụng khi Hình thức đối tác của địa chỉ là 3504/3508 — phiếu khác tool tự bỏ qua trường này'));
    s3TechContactBlock.hidden = true;
    const s3PartnerStatus = UI.h('div', { class: 'hint' }, '');
    // Chọn NHIỀU đối tác (OFFNET qua / không qua hạ tầng FPT) — dropdown nhiều lựa chọn (tick trong danh sách xổ xuống),
    // mặc định tick đối tác đầu tiên.
    const s3PartnerBox = UI.h('div', { style: 'display:flex;flex-direction:column;gap:6px;max-height:240px;overflow:auto;padding:8px 10px;margin-top:6px;border:1px solid var(--line, #333);border-radius:8px;background:var(--panel, #1a1a1a)' });
    const s3PartnerSummary = UI.h('summary', { class: 'app-select', style: 'cursor:pointer;list-style:none;user-select:none' }, '— chọn đối tác —');
    const s3PartnerDrop = UI.h('details', null, s3PartnerSummary, s3PartnerBox);
    const s3PartnerIds = () => [...s3PartnerBox.querySelectorAll('input[type=checkbox]:checked')].map((c) => c.value);
    function s3PartnerRefresh() {
      const names = [...s3PartnerBox.querySelectorAll('input[type=checkbox]:checked')].map((c) => c.dataset.name);
      s3PartnerSummary.textContent = names.length ? (names.length <= 2 ? names.join(', ') : `${names.length} đối tác đã chọn: ${names.slice(0, 2).join(', ')}…`) : '— chọn đối tác —';
    }
    document.addEventListener('click', (e) => { if (s3PartnerDrop.open && !s3PartnerDrop.contains(e.target)) s3PartnerDrop.open = false; });
    const s3PartnerField = UI.h('div', null,
      UI.h('div', { class: 'field-label' }, 'Thông tin đối tác * (chọn được nhiều)'), s3PartnerDrop, s3PartnerStatus);
    s3PartnerField.hidden = true;
    let s3PartnersLoaded = false;
    async function loadS3Partners() {
      if (s3PartnersLoaded) return;
      s3PartnerStatus.textContent = '⏳ Đang tải danh sách đối tác…';
      try {
        const list = await llGet('lookups/survey-partners?search=&pageSize=50');
        s3PartnerBox.innerHTML = '';
        list.forEach((x, i) => s3PartnerBox.appendChild(UI.h('label', { class: 'll-check' },
          UI.h('input', { type: 'checkbox', value: String(x.id), 'data-name': x.name || `Đối tác #${x.id}`, onchange: s3PartnerRefresh, ...(i === 0 ? { checked: true } : {}) }),
          UI.h('span', null, x.name || `Đối tác #${x.id}`))));
        if (list.length) s3PartnersLoaded = true;
        s3PartnerRefresh();
        s3PartnerStatus.textContent = list.length ? `${list.length} đối tác — mặc định tick "${list[0].name}"; tick thêm để gắn nhiều đối tác.` : 'Không có đối tác nào.';
      } catch (e) { s3PartnerStatus.textContent = '✗ Tải đối tác lỗi: ' + (e.message || e); }
    }
    // OFFNET (6101/6102) → xác nhận live 2026-12-03 từ phiếu thật: thuê bao luôn là ISP Khác (604),
    // BMS KHÔNG tạo Access/Core cho loại này (accessId/coreId luôn 0/null) → ẩn hẳn 2 cụm trên,
    // khoá Thuê bao — Đơn vị = ISP Khác. BMS đòi Tên/SĐT kỹ thuật cho ISP Khác (TECHNICAL_CONTACT_
    // REQUIRED nếu thiếu) → hiện 2 ô này thay cho Access/Core, cùng dropdown "Thông tin đối tác"
    // (walkthrough thật 2026-12-03: chuyennt5 tạo Thuê bao + thêm Đối tác, NV duyệt mới chốt kết
    // quả cuối cùng — xem LlApproveSurveyGenerator). ONNET → trả lại Hạ tầng FTI mặc định.
    function updateS3ChannelFields() {
      const isOffnet = s3.channelType.value === '6101' || s3.channelType.value === '6102';
      const isAll5 = s3.channelType.value === 'ALL5';
      if (!s3.subUnit.querySelector('option[value="ROTATE"]')) s3.subUnit.appendChild(opt('ROTATE', 'Theo từng phiếu (chọn ở danh sách Mã khảo sát)'));
      const rot = s3.subUnit.querySelector('option[value="ROTATE"]');
      rot.hidden = !isAll5; rot.disabled = !isAll5;
      if (isAll5) {
        s3AccUnitField.hidden = false; s3ConstructionPlanBlock.hidden = false; s3TechContactBlock.hidden = false; s3PartnerField.hidden = true;
        s3.subUnit.value = 'ROTATE'; s3.subUnit.disabled = true;
        [...s3.subUnit.options].forEach((o) => { if (o.value === '604') { o.hidden = true; o.disabled = true; } });
        return;
      }
      if (s3.subUnit.value === 'ROTATE') s3.subUnit.value = '611';
      s3AccUnitField.hidden = isOffnet;
      s3ConstructionPlanBlock.hidden = isOffnet;
      s3TechContactBlock.hidden = !isOffnet;
      s3PartnerField.hidden = !isOffnet;
      if (isOffnet) { s3.subUnit.value = '604'; s3.subUnit.disabled = true; loadS3Partners().catch(() => {}); }
      else { s3.subUnit.disabled = false; if (s3.subUnit.value === '604') s3.subUnit.value = '611'; }
      // ONNET: không có giá trị "ISP Khác" ở Thuê bao — Đơn vị (chỉ OFFNET mới dùng, và OFFNET bị khoá = ISP Khác).
      [...s3.subUnit.options].forEach((o) => { if (o.value === '604') { o.hidden = !isOffnet; o.disabled = !isOffnet; } });
    }
    s3.channelType.addEventListener('change', updateS3ChannelFields);
    let s3Loaded = false;
    async function llEnsureStep3Lookups() {
      if (s3Loaded) return;
      const [ports, reqs, conns, types, units] = await Promise.all([
        llGet('lookups/port-interfaces'), llGet('lookups/cable-request-types'), llGet('lookups/connector-standards'),
        llGet('lookups/cable-types'), llGet('lookups/survey-partner-types'),
      ]);
      fillSelect(s3.port, ports.filter((x) => S3_PORTS.includes(x.code)), (x) => opt(x.code, x.name));
      s3.port.value = '1711';
      fillSelect(s3.cableReq, reqs, (x) => opt(x.code, x.name));
      s3.cableReq.value = '6001';
      fillSelect(s3.connector, conns, (x) => opt(x.code, x.name));
      s3.connector.value = '6101';
      fillSelect(s3.cableType, types, (x) => opt(x.id, x.description || x.name));
      s3.cableType.value = '62';
      // Đơn vị: Thuê bao = TIN/PNC/Hạ tầng FTI/ISP Khác · Access = INF/FTI (đúng 2 dropdown trong popup Giám sát).
      fillSelect(s3.subUnit, units.filter((x) => ['602', '603', '604', '611'].includes(x.code)), (x) => opt(x.code, x.name));
      s3.subUnit.value = '611';
      fillSelect(s3.accUnit, units.filter((x) => ['605', '607'].includes(x.code)), (x) => opt(x.code, x.name));
      s3.accUnit.value = '607';
      s3Loaded = true;
      updateS3ChannelFields(); // áp lại khoá ISP Khác / ẩn Access-Core nếu Loại khảo sát đã chọn sẵn OFFNET.
    }
    s3.cableReq.addEventListener('change', () => { s3CableTypeField.hidden = s3.cableReq.value !== '6001'; });
    // Danh sách Mã khảo sát (user chốt 2026-12-11):
    //   • Đi từ trên xuống: Mã cơ hội + dịch vụ đang chọn ở Bước 1/2 tự điền xuống (luồng cũ).
    //   • Vào ngang Bước 3: nhập Mã cơ hội ngay tại đây (Enter) → tải phiếu; cơ hội có nhiều dịch vụ thì
    //     chọn "Loại dịch vụ" (hoặc Tất cả) — danh sách nhóm theo phiếu ĐK, mỗi nhóm ghi tên dịch vụ.
    // API: GET surveys?search=<CH> (param đúng của màn SM — "searchText" KHÔNG lọc, trả cả chục nghìn phiếu),
    // tên dịch vụ: GET surveys/{id} → registration.serviceTypeId (1 lần / phiếu ĐK).
    s3.oppCode = UI.h('input', { class: 'app-input', type: 'text', placeholder: 'CH000… — tự điền theo Mã cơ hội ở trên, hoặc nhập rồi Enter' });
    s3.service = UI.h('select', { class: 'app-select' });
    const s3ServiceField = field('Loại dịch vụ', s3.service, 'cơ hội có nhiều dịch vụ → chọn 1 dịch vụ hoặc Tất cả');
    s3ServiceField.hidden = true;
    const LL_SVC_NAMES = Object.fromEntries(SERVICE_TYPES.filter((t) => t.serviceGroup === LL_SERVICE_GROUP)
      .map((t) => [String(t.serviceType), t.label]));
    const s3CodesBody = UI.h('div', { class: 'll-codes-list' });
    const s3CodesStatus = UI.h('div', { class: 'hint' }, '');
    let s3Items = [];              // phiếu "Chưa khảo sát" của cơ hội (mọi loại khảo sát)
    let s3BaseSvc = new Map();     // HNDKxxxxxx → serviceTypeId
    let s3LoadedFor = '';
    const s3Opp = () => (s3.oppCode.value.trim() || llOppCode || '').toUpperCase();
    async function llLoadS3Codes({ refetch = false } = {}) {
      s3CodesBody.innerHTML = '';
      const opp = s3Opp();
      if (!s3.channelType.value && opp) s3.channelType.value = 'ALL5';
      const ch = s3.channelType.value;
      if (!ch || !opp) { s3CodesStatus.textContent = 'Nhập Mã cơ hội (ở trên hoặc ngay ô này) và chọn Loại khảo sát.'; return; }
      if (refetch || s3LoadedFor !== opp) {
        s3CodesStatus.textContent = `⏳ Đang tải mã khảo sát ${opp}…`;
        try {
          const r = await llGetRaw(`surveys?search=${encodeURIComponent(opp)}&pageNumber=1&pageSize=500`);
          // Chỉ load phiếu "Chưa khảo sát" (finalStatusCode 202) — tránh duyệt lại nhầm phiếu đã xử lý.
          s3Items = (r.items || []).filter((it) => it.bms_Opportunity === opp && it.finalStatusCode === '202')
            .sort((x, y) => String(x.registrationCode).localeCompare(String(y.registrationCode)));
          s3BaseSvc = new Map();
          const firstOfBase = new Map();
          s3Items.forEach((it) => { const b = String(it.registrationCode).replace(/-\d{4}$/, ''); if (!firstOfBase.has(b)) firstOfBase.set(b, it.id); });
          await Promise.all([...firstOfBase].map(async ([b, id]) => {
            try { const d = await llGetRaw(`surveys/${id}`); s3BaseSvc.set(b, d?.registration?.serviceTypeId ?? null); }
            catch { s3BaseSvc.set(b, null); }
          }));
          s3LoadedFor = opp;
        } catch (err) { s3CodesStatus.textContent = '✗ Tải mã khảo sát lỗi: ' + (err.message || err); return; }
        // dropdown Loại dịch vụ theo các dịch vụ có phiếu chờ duyệt
        const bySvc = new Map();
        s3Items.forEach((it) => { const st = String(s3BaseSvc.get(String(it.registrationCode).replace(/-\d{4}$/, '')) ?? '?'); bySvc.set(st, (bySvc.get(st) || 0) + 1); });
        const prev = s3.service.value;
        s3.service.innerHTML = '';
        s3.service.appendChild(opt('', `Tất cả dịch vụ (${s3Items.length} phiếu)`));
        bySvc.forEach((n, st) => s3.service.appendChild(opt(st, `${LL_SVC_NAMES[st] || ('Dịch vụ ' + st)} (${n} phiếu)`)));
        const cur = String(opp === llOppCode ? (llCurrentServiceType() ?? '') : '');
        s3.service.value = bySvc.has(prev) ? prev : (bySvc.has(cur) ? cur : '');
        s3ServiceField.hidden = bySvc.size <= 1;
      }
      const svcSel = s3.service.value;
      const svcOf = (it) => String(s3BaseSvc.get(String(it.registrationCode).replace(/-\d{4}$/, '')) ?? '?');
      const items = s3Items.filter((it) => (ch === 'ALL5' || it.channelTypeCode === ch) && (!svcSel || svcOf(it) === svcSel));
      if (!items.length) { s3CodesStatus.textContent = `Không có mã khảo sát "Chưa khảo sát" loại ${ch === 'ALL5' ? 'nào' : (S3_CHANNELS.find((x) => x[0] === ch)?.[1] || ch)}${svcSel ? ' của dịch vụ ' + (LL_SVC_NAMES[svcSel] || svcSel) : ''} cho ${opp}.`; return; }
      s3CodesStatus.textContent = `${items.length} phiếu khảo sát — mặc định tick hết; bỏ tick phiếu không muốn duyệt.`;
      {
        const all = UI.h('input', { type: 'checkbox', checked: true });
        const rowCbs = [];
        const syncAll = () => { const n = rowCbs.filter((c) => c.checked).length; all.checked = n === rowCbs.length; all.indeterminate = n > 0 && n < rowCbs.length; allLbl.textContent = `Tất cả (${n}/${rowCbs.length} phiếu)`; };
        const allLbl = UI.h('span', { class: 'lbl' }, '');
        all.addEventListener('change', () => { rowCbs.forEach((c) => { c.checked = all.checked; }); syncAll(); });
        s3CodesBody.appendChild(UI.h('label', { class: 'll-check', style: 'font-weight:600;border-bottom:1px solid var(--ink-700);padding-bottom:6px;margin-bottom:4px' }, all, allLbl));
        const onnetSeq = {};
        const ROT = ['611', '602', '603'];
        let lastBase = '';
        items.forEach((it) => {
          const code = String(it.registrationCode);
          const base = code.replace(/-\d{4}$/, '');
          if (base !== lastBase) {
            lastBase = base;
            const st = svcOf(it);
            s3CodesBody.appendChild(UI.h('div', { class: 'll-codes-group' }, `${LL_SVC_NAMES[st] || ('Dịch vụ ' + st)} · ${base}`));
          }
          const isOff = it.channelTypeCode === '6101' || it.channelTypeCode === '6102';
          const cb = UI.h('input', { type: 'checkbox', checked: true, dataset: { code } });
          cb.addEventListener('change', syncAll);
          rowCbs.push(cb);
          let unitEl = null;
          if (ch === 'ALL5') {
            unitEl = UI.h('select', { class: 'app-select', style: 'max-width:170px;padding:2px 6px;height:auto', dataset: { unitFor: code } },
              ...(isOff ? [opt('604', 'ISP Khác')] : [opt('611', 'Hạ tầng FTI'), opt('602', 'TIN'), opt('603', 'PNC')]));
            if (isOff) unitEl.disabled = true;
            else { const i = onnetSeq[base] = (onnetSeq[base] ?? -1) + 1; unitEl.value = ROT[i % 3]; }
          }
          const chName = LL_CH_NAMES[it.channelTypeCode] || it.channelTypeCode || '';
          s3CodesBody.appendChild(UI.h('label', { class: 'll-check', style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' }, cb,
            UI.h('span', null, `${code} — ${chName}${ch === 'ALL5' ? '' : ' — ' + (it.finalStatusName || '')} — ${it.serviceTypeName || it.bms_ServiceTypeName || it.address || ''}`),
            unitEl ? UI.h('span', { class: 'hint', style: 'margin-left:auto' }, 'Đơn vị:') : null, unitEl));
        });
        syncAll();
      }
    }
    const s3Reload = (o) => llLoadS3Codes(o).catch((e) => { s3CodesStatus.textContent = '✗ ' + (e.message || e); });
    s3.channelType.addEventListener('change', () => s3Reload());
    s3.service.addEventListener('change', () => s3Reload());
    s3.oppCode.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); s3Reload({ refetch: true }); } });
    s3.oppCode.addEventListener('change', () => s3Reload({ refetch: true }));
    const s3Button = UI.h('button', {
      class: 'btn-generate', type: 'button',
      onclick: async () => {
        s3Status.innerHTML = '';
        // Danh sách tick chọn (nếu đã load) ưu tiên hơn ô nhập tay — mỗi mã duyệt 1 lần gọi riêng.
        const checked = [...s3CodesBody.querySelectorAll('input[type="checkbox"]:checked')].map((cb) => cb.dataset.code).filter(Boolean);
        const unitOf = (code) => s3CodesBody.querySelector(`select[data-unit-for="${code}"]`)?.value || s3.subUnit.value;
        const manualCode = s3.code.value.trim();
        const codes = [...new Set(checked.length ? checked : (manualCode ? [manualCode] : []))]; // mỗi mã 1 lần, chạy LẦN LƯỢT
        const targets = codes.map((c) => ({ label: c, key: c }));
        const approver = s3.approver.value.trim();
        if (!codes.length || !approver) {
          s3Status.appendChild(UI.h('div', { class: 'autoflow-line is-error' },
            '✗ Cần ít nhất 1 Mã khảo sát (tick chọn ở danh sách, hoặc nhập tay Mã phiếu ĐK) và Tài khoản duyệt'));
          return;
        }
        if (!s3PartnerField.hidden && !s3PartnerIds().length) {
          s3Status.appendChild(UI.h('div', { class: 'autoflow-line is-error' }, '✗ Chọn ít nhất 1 Thông tin đối tác (OFFNET).'));
          return;
        }
        s3Button.disabled = true;
        const s3Keys = s3Bar.upTo();
        s3Bar.reset(); s3Bar.markMany(s3Keys, 'run'); llPipe.mark('b3', 'run');
        let s3AllOk = true;
        try {
          await llEnsureStep3Lookups();
          const email = toLoginEmail(approver);
          let tok;
          try { tok = (await getCachedOrFreshSmToken(email)).token; }
          catch (e) { await getCachedOrFreshToken(email, { forceRefresh: true }); tok = (await getCachedOrFreshSmToken(email)).token; }
          for (const { label: code, key: surveyKey } of targets) {
            const line = UI.h('div', { class: 'autoflow-line' }, `⏳ Duyệt ${code}…`);
            s3Status.appendChild(line);
            try {
              const approveParams = (smToken) => ({
                smToken, surveyCode: surveyKey,
                ftiTechFollow: approver.charAt(0).toUpperCase() + approver.slice(1),
                portInterfaceCode: s3.port.value, cableRequestCode: s3.cableReq.value,
                connectorStandardCode: s3.connector.value,
                cableTypeRefId: s3.cableReq.value === '6001' ? s3.cableType.value : '',
                subscriptionCode: unitOf(code), accessCode: s3.accUnit.value,
                ring: s3.ring.value, switchOlt: s3.olt.value, portInfo: s3.portInfo.value,
                technicalName: s3.technicalName.value.trim() || 'Nguyen Van Ky Thuat',
                technicalPhoneNumber: s3.technicalPhoneNumber.value.trim() || '0900000000',
                partnerId: s3PartnerIds().join(','),
                groupPoint: s3.groupPoint.value.trim() || 'TD-AUTO-TEST',
                stopAfter: s3.stopAfter.value,
              });
              // Lỗi thoáng qua (token hết hạn / CAS ticket) → tự lấy token mới và gọi lại 1 lần, không bắt bấm Duyệt lần 2.
              let resp;
              try { resp = await api.generate('ll.approve-survey', approveParams(tok)); }
              catch (e1) {
                line.textContent = `⏳ ${code}: lỗi lần 1 (${e1.message || e1}) — đang thử lại…`;
                await getCachedOrFreshToken(email, { forceRefresh: true });
                tok = (await getCachedOrFreshSmToken(email)).token;
                resp = await api.generate('ll.approve-survey', approveParams(tok));
              }
              const list = resp.result.data.surveys || [];
              // Phiếu có ⚠ (generator kiểm lại thấy THIẾU dữ liệu thật) không được tính là xong — fix 2026-12-08.
              const ok = list.filter((x) => !(x.missing && x.missing.length) && /Thành công|Không thành công|Dừng sau|Đã xử lý hoàn tất/.test(x.status)).length;
              line.textContent = `${ok === list.length ? '✓' : '⚠'} ${code}: ${ok}/${list.length} khảo sát Thành công`;
              if (ok !== list.length) { line.classList.add('is-error'); s3AllOk = false; }
              list.forEach((x) => s3Status.appendChild(UI.h('div', { class: 'autoflow-line' + (/LỖI|⚠/.test(x.status) ? ' is-error' : '') },
                `• ${x.registrationCode || ''} ${llUnitLabel(x)}(khảo sát `,
                UI.h('a', { href: `https://ftms-stag.fpt.net/sm/v2/ll/surveys/${x.surveyId}`, target: '_blank', rel: 'noopener noreferrer' }, String(x.surveyId)),
                `): ${x.status}`)));
            } catch (err) {
              line.textContent = '✗ ' + code + ' duyệt lỗi: ' + (err.message || err);
              line.classList.add('is-error'); s3AllOk = false;
            }
          }
        } catch (e) { s3AllOk = false; throw e; } finally {
          s3Bar.markMany(s3Keys, s3AllOk ? 'ok' : 'err'); llPipe.mark('b3', s3AllOk ? 'ok' : 'err');
          s3Button.disabled = false;
          // Bước 4 chỉ liệt kê dịch vụ có KS cuối cùng Thành công → nạp lại ngay, khỏi phải F5 + tra lại Mã cơ hội.
          llS4LoadServices().catch(() => {});
        }
      },
    }, '✓ Duyệt → Thành công');
    const llStep3Body = UI.h('div', { class: 'gen-body ll-step2' },
      UI.h('div', { class: 'll-step2-head' },
        UI.h('div', { class: 'll-step-eyebrow' }, 'Bước 3'),
        UI.h('h3', { class: 'll-step2-title' }, 'DUYỆT PHIẾU KHẢO SÁT')),
      UI.h('div', { class: 'field-grid' },
        field('Loại khảo sát', s3.channelType, 'chọn để tải Mã khảo sát của cơ hội bên dưới'),
        field('Tài khoản duyệt *', s3.approver, 'cũng là NV kỹ thuật FTI follow')),
      // s3Bar.el, — user 2026-12-07: bỏ thanh tiến trình từ Bước 2 trở đi (mặc định chạy hết)
      UI.h('section', { class: 'll-panel' },
        UI.h('div', { class: 'll-panel-title' }, 'MÃ KHẢO SÁT'),
        UI.h('div', { class: 'field-grid' },
          field('Mã cơ hội', s3.oppCode, 'vào thẳng Bước 3: nhập Mã cơ hội rồi Enter'),
          s3ServiceField),
        s3CodesStatus, s3CodesBody),
      // user 2026-12-07: 2 cụm dưới đã điền sẵn mặc định → gập lại, cần sửa thì bấm mở.
      UI.h('details', { class: 'll-panel ll-fold' },
        UI.h('summary', { class: 'll-panel-title' }, 'THÔNG TIN DỊCH VỤ KHẢO SÁT'),
        UI.h('div', { class: 'field-grid' },
          field('Port Interface *', s3.port), field('Yêu cầu cáp *', s3.cableReq),
          field('Chuẩn đấu nối *', s3.connector), s3CableTypeField)),
      UI.h('details', { class: 'll-panel ll-fold' },
        UI.h('summary', { class: 'll-panel-title' }, 'GIÁM SÁT KHẢO SÁT'),
        UI.h('div', { class: 'field-grid' },
          field('Thuê bao — Đơn vị *', s3.subUnit, 'TIN/PNC: tự động duyệt bằng tài khoản PTS mặc định (HuyenNHK/vanmtt3), không chỉnh sửa được'),
          s3AccUnitField),
        s3ConstructionPlanBlock,
        s3TechContactBlock,
        s3PartnerField,
        UI.h('div', { class: 'hint opp-lookup-status' }, 'Kết quả Thuê bao / Access / Core và Kết quả khảo sát cuối cùng đều = Thành công.')),
      s3Button, // nút ở DƯỚI CÙNG như Bước 1
      s3Status);

    // ── LL bước 4: Tạo hợp đồng / phụ lục (UI placeholder — generic như iVoice/SM
    // "new-CM thực hiện YCHD", NHƯNG backend thật cho LL CHƯA reverse-engineer được,
    // xem memory/api-contracts.md §LL "Luồng tạo YCHD LL... CHƯA biết". Dựng sẵn layout
    // + input để nối thẳng generator ll.create-contract khi bắt được payload thật.
    const llStep4Body = UI.h('div', { class: 'gen-body ll-step2' },
      UI.h('div', { class: 'll-step2-head' },
        UI.h('div', { class: 'll-step-eyebrow' }, 'Bước 4'),
        UI.h('h3', { class: 'll-step2-title' }, 'TẠO HỢP ĐỒNG / PHỤ LỤC')),
      llFeePanel); // BMS Bước 2 (cước + điều khoản + Tạo YCHD/PL + tự động duyệt BGĐ/CM) — đặt ở Bước 4

    // ── LL Bước 5: Duyệt triển khai (SM /ll/deploys) — sau CM duyệt HĐ/PL, BMS tự sinh phiếu triển khai.
    // Backend: ll.approve-deploy (chuỗi API bắt từ UI thật 2026-12-04: Thuê bao → Access → Cấu hình → FTI → Vật tư → Kết quả cuối).
    const s5 = {
      codes: UI.h('input', { class: 'app-input', type: 'text', placeholder: 'Mã cơ hội (CH…), số HĐ (HNLC…), số PL, mã phiếu ĐK (HNDK…) hoặc mã TK (HNTK…) — nhiều mã cách nhau dấu phẩy' }),
      // user 2026-12-11: nhập Mã CH mà có >1 dịch vụ đã có phiếu triển khai → chọn loại dịch vụ (lọc theo HĐ).
      service: UI.h('select', { class: 'app-select' }),
      tech: UI.h('input', { class: 'app-input', type: 'text', value: 'linhntm50' }), // chuyennt5 bị DEPLOY_FTI_CONFIG_FORBIDDEN ở tab Thông số FTI
      // user 2026-12-11: phiếu OFFNET → duyệt phiếu BMO (SM v2 › Đối tác Offnet) bằng acct SCS (DuyVM4) ngay trong Bước 5.
      bmo: UI.h('input', { class: 'app-input', type: 'text', value: 'duyvm4' }),
      stopAfter: UI.h('select', { class: 'app-select' },
        opt('', 'Hết — chốt Thành công'), opt('subscription', 'Chỉ Triển khai thuê bao'), opt('access', 'Tới Triển khai Access'),
        opt('core', 'Tới Thông số cấu hình'), opt('fti', 'Tới Thông số FTI'), opt('materials', 'Tới Vật tư FTI (chưa chốt kết quả)')),
    };
    const s5Bar = llStageBar([
      { key: 'subscription', label: 'Thuê bao (Hạ tầng FTI / TIN·PNC qua PTS)' },
      { key: 'access', label: 'Access (Tổ FTI)' },
      { key: 'core', label: 'Thông số cấu hình' },
      { key: 'fti', label: 'Thông số FTI' },
      { key: 'materials', label: 'Vật tư FTI' },
      { key: '', label: 'Kết quả cuối = Thành công' },
    ], { selectEl: s5.stopAfter });
    const s5Status = UI.h('div', { class: 'autoflow-status' });
    // Danh sách TỪNG phiếu triển khai của các HĐ/PL/mã ở ô trên (tick chọn) + ô "Tất cả".
    const s5ListStatus = UI.h('div', { class: 'hint' }, '');
    const s5ListBody = UI.h('div', { class: 'll-codes-list' });
    const LL_DEP_UNIT = { 511: 'Hạ tầng FTI', 502: 'TIN', 503: 'PNC', 504: 'ISP Khác', 509: 'TIN/PNC' };
    // Gói dịch vụ (Thông tin dịch vụ triển khai) — bắt buộc với các loại dưới (bundle SM llLookup.enum, 2026-12-08).
    // Loại chỉ có 1 gói → tự chọn; nhiều gói → dropdown cho chọn (mặc định gói isDefault). Chỉ sửa được khi phiếu CHƯA phân công.
    const LL_NEED_PACKAGE = new Set([11001, 11004, 11005, 11010, 11011, 11012, 11013, 11014, 11017, 11019]);
    const llPkgCache = {};
    const s5PkgSelects = new Map(); // deployCode → <select> gói dịch vụ
    async function llS5AttachPackage(it, slot) {
      try {
        const d = await llGetRaw(`deploys/${encodeURIComponent(it.registrationAddressCode)}/${encodeURIComponent(it.deployCode)}`);
        const st = Number(d?.registration?.serviceTypeId);
        if (!LL_NEED_PACKAGE.has(st)) return;
        if (!llPkgCache[st]) llPkgCache[st] = await llGet(`lookups/sub-service-configs?parentCode=${st}`);
        const pk = llPkgCache[st] || [];
        const cur = d?.serviceConfigAddress?.subServiceConfigCode;
        const nameOfPk = (c) => (pk.find((x) => String(x.code) === String(c)) || {}).name || c;
        if (cur != null && cur !== '') { slot.textContent = `Gói: ${nameOfPk(cur)}`; return; }
        if (String(d?.deploy?.finalStatusCode) !== '0' && d?.deploy?.finalStatusCode != null) { slot.textContent = '⚠ Gói dịch vụ trống (phiếu đã phân công — SM không cho sửa)'; slot.style.color = 'var(--coral-400)'; return; }
        // SM có loại đánh dấu 2 gói isDefault (vd 11012: GIA NIX + NIX Only) → ưu tiên gói trùng mã loại dịch vụ.
        // Danh sách giữ đủ gói theo SM, nhưng chỉ gói tool chọn mới ghi "(mặc định)" (user 2026-12-11).
        const def = pk.find((x) => String(x.code) === String(st)) || pk.find((x) => x.isDefault) || pk[0];
        const sel = UI.h('select', { class: 'app-select', style: 'width:auto;min-width:180px;padding:2px 6px' },
          ...pk.map((x) => opt(x.code, x.name + (x === def ? ' (mặc định)' : ''))));
        if (def) sel.value = String(def.code);
        if (pk.length <= 1) sel.disabled = true; // chỉ 1 gói → tự chọn
        s5PkgSelects.set(it.deployCode, sel);
        slot.innerHTML = ''; slot.append('Gói dịch vụ *: ', sel);
      } catch (e) { slot.textContent = '⚠ Không tải được Gói dịch vụ: ' + (e.message || e); }
    }
    async function llS5LoadList() {
      s5ListBody.innerHTML = ''; s5PkgSelects.clear();
      s5LastLoad = null; s5.service.innerHTML = ''; s5ServiceField.style.setProperty('display', 'none', 'important');
      const codes = s5.codes.value.split(/[,\s]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
      if (!codes.length) { s5ListStatus.textContent = 'Nhập HĐ/PL/mã phiếu ĐK rồi bấm "Tải danh sách phiếu".'; return; }
      s5ListStatus.textContent = '⏳ Đang tải phiếu triển khai…';
      try {
        const rows = new Map();
        const hdInfo = new Map(); // số HĐ → tên dịch vụ (khi nhập Mã cơ hội)
        // user 2026-12-11: nhập Mã cơ hội → lấy số HĐ của từng dịch vụ (BMS GET opportunities/{CH}.services[].contractNo)
        // vì phiếu triển khai SM không chứa mã cơ hội. SM "search" lọc đúng theo số HĐ / mã địa chỉ (không theo HNTK,
        // không theo số PL có đuôi -NNN); "searchText" KHÔNG lọc (trả mọi phiếu mới nhất) → chỉ còn dùng cho mã HNTK.
        const searchCodes = [];
        for (const c of codes) {
          if (/^CH\d+$/.test(c)) {
            const { token } = await getCachedOrFreshToken(toLoginEmail(LL_LOOKUP_USER));
            const o = await api.proxy(`opportunities/${encodeURIComponent(c)}`, token);
            ((o?.data || o)?.services || []).filter((x) => x.contractNo).forEach((x) => {
              hdInfo.set(x.contractNo, x.serviceTypeName || hdInfo.get(x.contractNo) || '');
              if (!searchCodes.includes(x.contractNo)) searchCodes.push(x.contractNo);
            });
            if (!hdInfo.size) { s5ListStatus.textContent = `${c}: chưa có dịch vụ nào có số HĐ (chưa qua CM ở Bước 4).`; return; }
          } else searchCodes.push(c);
        }
        for (const c of searchCodes) {
          const hd = c.replace(/-\d{3}$/, '');
          const r = /TK\d+$/.test(c)
            ? await llGetRaw(`deploys?searchText=${encodeURIComponent(c)}&pageNumber=1&pageSize=200`)
            : await llGetRaw(`deploys?search=${encodeURIComponent(hd)}&pageNumber=1&pageSize=200`);
          (r.items || []).filter((it) => [it.contractNo, it.appendixContractNo, it.deployCode, it.registrationAddressCode].includes(c)
            || it.contractNo === hd || String(it.registrationCode || '').startsWith(c) || String(it.registrationAddressCode || '').startsWith(c))
            .forEach((it) => rows.set(it.deployCode, it));
        }
        const list = [...rows.values()].sort((a, b) => String(a.contractNo).localeCompare(String(b.contractNo))
          || String(a.registrationAddressCode).localeCompare(String(b.registrationAddressCode)));
        const emptyHd = [...hdInfo.keys()].filter((hd) => !list.some((it) => it.contractNo === hd));
        const emptyNote = emptyHd.length ? ' · Chưa có phiếu: ' + emptyHd.map((hd) => `${hd} (${hdInfo.get(hd)})`).join(', ') : '';
        if (!list.length) { s5ListStatus.textContent = 'Chưa thấy phiếu triển khai nào (SM sinh phiếu ~1 phút sau khi CM duyệt — chờ rồi tải lại).' + emptyNote; return; }
        // Dropdown dịch vụ: chỉ hiện khi nhập Mã CH và có >1 HĐ (dịch vụ) đã có phiếu.
        const hdWith = [...new Set(list.map((it) => it.contractNo))].filter((hd) => hdInfo.has(hd));
        s5.service.innerHTML = '';
        if (hdInfo.size && hdWith.length > 1) {
          s5.service.appendChild(opt('', `Tất cả dịch vụ (${list.length} phiếu)`));
          hdWith.forEach((hd) => s5.service.appendChild(opt(hd, `${hdInfo.get(hd) || 'HĐ'} · ${hd} (${list.filter((it) => it.contractNo === hd).length} phiếu)`)));
          const cur = llOppServices && (llOppServices.find((x) => String(x.serviceType) === String(llCurrentServiceType?.())) || {}).contractNo;
          if (cur && hdWith.includes(cur)) s5.service.value = cur;
        }
        s5ServiceField.style.setProperty('display', s5.service.options.length ? 'block' : 'none', 'important');
        s5LastLoad = { list, hdInfo, emptyNote };
        llS5Render();
      } catch (err) { s5ListStatus.textContent = '✗ Tải phiếu lỗi: ' + (err.message || err); }
    }
    let s5LastLoad = null;
    function llS5Render() {
      if (!s5LastLoad) return;
      s5ListBody.innerHTML = ''; s5PkgSelects.clear();
      const { hdInfo, emptyNote } = s5LastLoad;
      const pick = s5.service.options.length ? s5.service.value : '';
      const list = s5LastLoad.list.filter((it) => !pick || it.contractNo === pick);
      {
        const all = UI.h('input', { type: 'checkbox', checked: true });
        const allLbl = UI.h('span', { class: 'lbl' }, '');
        const cbs = [];
        const sync = () => { const live = cbs.filter((c) => !c.disabled); const n = live.filter((c) => c.checked).length; all.checked = n === live.length; all.indeterminate = n > 0 && n < live.length; allLbl.textContent = `Tất cả (${n}/${live.length} phiếu)`; };
        all.addEventListener('change', () => { cbs.forEach((c) => { if (!c.disabled) c.checked = all.checked; }); sync(); });
        s5ListBody.appendChild(UI.h('label', { class: 'll-check', style: 'font-weight:600;border-bottom:1px solid var(--ink-700);padding-bottom:6px;margin-bottom:4px' }, all, allLbl));
        let lastHd = '';
        list.forEach((it) => {
          if (hdInfo.size && it.contractNo !== lastHd) {
            lastHd = it.contractNo;
            s5ListBody.appendChild(UI.h('div', { class: 'll-codes-group' }, `${hdInfo.get(it.contractNo) || 'HĐ'} · ${it.contractNo}`));
          }
          const off = it.channelTypeCode === '6101' || it.channelTypeCode === '6102' || it.subscriptionCode === '504';
          const done = it.finalStatusCode === '1';
          const unsupported = null; // user 2026-12-11: OFFNET/ISP Khác → tool duyệt BMO trước rồi mới triển khai
          const bmoNote = off && !done ? (it.channelTypeCode === '6102' ? ' — 🅑 duyệt BMO (nghiệm thu BMO → tự Thành công)' : ' — 🅑 duyệt BMO rồi triển khai thuê bao ISP Khác') : '';
          const cb = UI.h('input', { type: 'checkbox', checked: !done && !unsupported, dataset: { deploy: it.deployCode } });
          if (done || unsupported) cb.disabled = true;
          cb.addEventListener('change', sync); cbs.push(cb);
          const pkgSlot = UI.h('span', { class: 'hint', style: 'font-size:12px' });
          s5ListBody.appendChild(UI.h('label', { class: 'll-check' + (unsupported ? ' is-muted' : ''), style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' + (unsupported ? ';opacity:.6' : '') }, cb,
            UI.h('span', null, `${it.deployCode} — ${it.registrationAddressCode} — ${LL_CH_NAMES[it.channelTypeCode] || it.channelTypeName || ''} · ${LL_DEP_UNIT[it.subscriptionCode] || it.subscriptionCode || '?'} — ${it.finalStatusName || ''}`
              + (done ? ' ✓' : '') + bmoNote + (unsupported ? ` — ⛔ chưa hỗ trợ (${unsupported})` : '')), pkgSlot));
          if (!done && !unsupported) llS5AttachPackage(it, pkgSlot);
        });
        sync();
        s5ListStatus.textContent = `${list.length} phiếu triển khai. Phiếu 🅑 (OFFNET) tool duyệt phiếu BMO của HĐ trước; phiếu đã Thành công bỏ qua.` + emptyNote;
      }
    }
    s5.service.addEventListener('change', () => llS5Render());
    const s5ServiceField = field('Loại dịch vụ (cơ hội có nhiều dịch vụ đã có phiếu triển khai)', s5.service);
    s5ServiceField.style.setProperty('display', 'none', 'important');
    const s5LoadBtn = UI.h('button', { class: 'btn-generate ll-add-btn', type: 'button', onclick: () => llS5LoadList() }, 'Tải danh sách phiếu');
    const s5Button = UI.h('button', {
      class: 'btn-generate', type: 'button',
      onclick: async () => {
        s5Status.innerHTML = '';
        const ticked = [...s5ListBody.querySelectorAll('input[data-deploy]:checked')].map((c) => c.dataset.deploy);
        const listLoaded = !!s5ListBody.querySelector('input[data-deploy]');
        const codes = [...new Set(listLoaded ? ticked : s5.codes.value.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean))]; // mỗi mã 1 lần, chạy LẦN LƯỢT
        const tech = s5.tech.value.trim();
        if (listLoaded && !ticked.length) { s5Status.appendChild(UI.h('div', { class: 'autoflow-line is-error' }, '✗ Chưa tick phiếu triển khai nào.')); return; }
        if (!codes.length || !tech) {
          s5Status.appendChild(UI.h('div', { class: 'autoflow-line is-error' }, '✗ Cần Mã triển khai/HĐ/PL và Tài khoản kỹ thuật'));
          return;
        }
        s5Button.disabled = true;
        const s5Keys = s5Bar.upTo();
        s5Bar.reset(); s5Bar.markMany(s5Keys, 'run'); llPipe.mark('b5', 'run');
        let s5Ok = 0, s5Err = 0, s5Skip = 0;
        try {
          const email = toLoginEmail(tech);
          let tok;
          try { tok = (await getCachedOrFreshSmToken(email)).token; }
          catch (e) { await getCachedOrFreshToken(email, { forceRefresh: true }); tok = (await getCachedOrFreshSmToken(email)).token; }
          // OFFNET: duyệt phiếu BMO (1 lần / HĐ) trước khi triển khai — user 2026-12-11.
          const offHd = [...new Set((s5LastLoad?.list || []).filter((it) => codes.includes(it.deployCode) && it.finalStatusCode !== '1'
            && (it.channelTypeCode === '6101' || it.channelTypeCode === '6102' || it.subscriptionCode === '504')).map((it) => it.contractNo))];
          if (offHd.length) {
            // Gói dịch vụ phải điền khi phiếu còn "Chưa phân công": nghiệm thu BMO làm phiếu 6102 tự Thành công → điền gói TRƯỚC
            // (ll.approve-deploy điền gói rồi dừng ở "Chờ BMO" với phiếu OFFNET).
            const offCodes = (s5LastLoad?.list || []).filter((it) => codes.includes(it.deployCode) && offHd.includes(it.contractNo)
              && (it.channelTypeCode === '6101' || it.channelTypeCode === '6102' || it.subscriptionCode === '504')).map((it) => it.deployCode);
            // LUÔN chạy (kể cả khi dropdown gói chưa kịp hiện — list B5 đang tự reload): trống = backend chọn gói mặc định.
            // Bản cũ bỏ qua khi chưa có <select> → HNTK009541 (6102) tự Thành công thiếu gói (user báo 2026-12-11).
            const pkgFailHd = new Set();
            for (const c of offCodes) {
              const hd = (s5LastLoad.list.find((it) => it.deployCode === c) || {}).contractNo;
              const pl = UI.h('div', { class: 'autoflow-line' }, `⏳ Điền Gói dịch vụ trước BMO ${c}…`);
              s5Status.appendChild(pl);
              try {
                const r = (await api.generate('ll.approve-deploy', { smToken: tok, deployCode: c, subServiceConfigCode: s5PkgSelects.get(c)?.value || '' })).result.data;
                const d = (r.deploys || [])[0] || {};
                if (/^LỖI/.test(d.status || '')) throw new Error(d.status);
                pl.textContent = `✓ ${c}: Gói dịch vụ = ${d.servicePackage || '(loại dịch vụ không cần gói)'}`;
              } catch (e) {
                pkgFailHd.add(hd);
                pl.textContent = `✗ ${c}: điền Gói dịch vụ lỗi — KHÔNG duyệt BMO HĐ ${hd} (nghiệm thu sẽ khoá phiếu thiếu gói): ` + (e.message || e);
                pl.classList.add('is-error');
              }
            }
            for (const hd of pkgFailHd) offHd.splice(offHd.indexOf(hd), 1);
            const bmoEmail = toLoginEmail(s5.bmo.value.trim() || 'duyvm4');
            let btok;
            try { btok = (await getCachedOrFreshSmToken(bmoEmail)).token; }
            catch (e) { await getCachedOrFreshToken(bmoEmail, { forceRefresh: true }); btok = (await getCachedOrFreshSmToken(bmoEmail)).token; }
            for (const hd of offHd) {
              const line = UI.h('div', { class: 'autoflow-line' }, `⏳ Duyệt BMO (Offnet) HĐ ${hd} bằng ${bmoEmail}…`);
              s5Status.appendChild(line);
              try {
                const r = (await api.generate('ll.bmo-approve', { smToken: btok, contractNo: hd })).result.data;
                (r.registrations || []).forEach((x) => s5Status.appendChild(UI.h('div', { class: 'autoflow-line' + (/^Hoàn tất/.test(x.status) ? '' : ' is-error') }, '• ',
                  UI.h('a', { href: `https://ftms-stag.fpt.net/sm/v2/bmo/requests/${x.id}`, target: '_blank', rel: 'noopener noreferrer' }, x.registrationNumber),
                  ` (${x.type} · ${(x.details || []).join(', ')}): ${x.status}`)));
                const allDone = (r.registrations || []).every((x) => /^Hoàn tất/.test(x.status));
                line.textContent = `${allDone ? '✓' : '⚠'} BMO HĐ ${hd}: ${r.done}/${r.total} phiếu Hoàn tất`;
                if (!allDone) line.classList.add('is-error');
              } catch (err) { line.textContent = `✗ BMO HĐ ${hd}: ` + (err.message || err); line.classList.add('is-error'); }
            }
            await new Promise((res) => setTimeout(res, 2000)); // SM cập nhật phiếu 6102 sau nghiệm thu BMO
          }
          for (const code of codes) {
            const line = UI.h('div', { class: 'autoflow-line' }, `⏳ Duyệt triển khai ${code}…`);
            s5Status.appendChild(line);
            try {
              const params = (smToken) => ({ smToken, deployCode: code, stopAfter: s5.stopAfter.value,
                subServiceConfigCode: s5PkgSelects.get(code)?.value || '' });
              let resp;
              try { resp = await api.generate('ll.approve-deploy', params(tok)); }
              catch (e1) {
                if (/Không tìm thấy phiếu triển khai/.test(e1.message || '')) throw e1;
                line.textContent = `⏳ ${code}: lỗi lần 1 (${e1.message || e1}) — đang thử lại…`;
                await getCachedOrFreshToken(email, { forceRefresh: true });
                tok = (await getCachedOrFreshSmToken(email)).token;
                resp = await api.generate('ll.approve-deploy', params(tok));
              }
              const list = resp.result.data.deploys || [];
              const unsup = list.filter((x) => /^Chưa hỗ trợ/.test(x.status)).length;
              const ok = list.filter((x) => /^Thành công|^Dừng sau/.test(x.status)).length; // "Dừng: …" (chờ PTS…) = chưa xong
              s5Ok += ok; s5Skip += unsup; s5Err += list.length - ok - unsup;
              line.textContent = `${ok + unsup === list.length ? '✓' : '⚠'} ${code}: ${ok}/${list.length - unsup} phiếu triển khai xong`
                + (unsup ? ` · ${unsup} phiếu ⛔ loại dịch vụ chưa hỗ trợ` : '');
              if (ok + unsup !== list.length) line.classList.add('is-error');
              list.forEach((x) => s5Status.appendChild(UI.h('div', { class: 'autoflow-line' + (/LỖI/.test(x.status) ? ' is-error' : '') + (/^Chưa hỗ trợ/.test(x.status) ? ' is-muted' : '') },
                /^Chưa hỗ trợ/.test(x.status) ? '⛔ ' : '• ',
                UI.h('a', { href: `https://ftms-stag.fpt.net/sm/v2/ll/deploys/${x.registrationAddressCode}/${x.deployCode}`, target: '_blank', rel: 'noopener noreferrer' }, x.deployCode),
                ` (${x.registrationAddressCode} · ${x.channelType || ''} · DV ${x.serviceTypeId || '?'}${x.unit ? ' · ' + (LL_UNIT_NAMES[x.unit] || x.unit) : ''}): ${x.status}`)));
            } catch (err) {
              line.textContent = '✗ ' + code + ': ' + (err.message || err);
              line.classList.add('is-error'); s5Err++;
            }
          }
        } finally {
          const st5 = s5Err ? 'err' : (s5Ok ? 'ok' : 'skip');
          llS5LoadList().catch(() => {});
          s5Bar.markMany(s5Keys, st5); llPipe.mark('b5', st5);
          s5Button.disabled = false;
        }
      },
    }, '✓ Duyệt triển khai → Thành công');
    const llStep5Body = UI.h('div', { class: 'gen-body ll-step2' },
      UI.h('div', { class: 'll-step2-head' },
        UI.h('div', { class: 'll-step-eyebrow' }, 'Bước 5'),
        UI.h('h3', { class: 'll-step2-title' }, 'DUYỆT TRIỂN KHAI')),
      UI.h('div', { class: 'field-grid' },
        field('Mã triển khai / HĐ / PL *', s5.codes, 'tự điền số PL sau khi CM duyệt ở Bước 4'),
        field('Tài khoản kỹ thuật *', s5.tech),
        field('Tài khoản duyệt BMO (OFFNET)', s5.bmo, 'SCS duyệt phiếu Đối tác Offnet — chỉ dùng khi có phiếu OFFNET')),
      s5ServiceField,
      UI.h('section', { class: 'll-panel' },
        UI.h('div', { class: 'll-panel-head' }, UI.h('div', { class: 'll-panel-title' }, 'PHIẾU TRIỂN KHAI'), s5LoadBtn),
        s5ListStatus, s5ListBody),
      // s5Bar.el, — user 2026-12-07: bỏ thanh tiến trình từ Bước 2 trở đi (mặc định chạy hết)
      UI.h('div', { class: 'hint opp-lookup-status' },
        '🅑 OFFNET / ISP Khác: tool duyệt phiếu BMO của HĐ (SCS cập nhật → TP/PP duyệt → nghiệm thu → đóng phiếu) rồi mới triển khai. ⛔ Chưa hỗ trợ: SD-WAN gói 40/70/120/200.'),
      s5Button, // nút ở DƯỚI CÙNG như Bước 1
      s5Status);
    llPipe.target('b1', llSurveyBody); llPipe.target('b2', llStep2Body); llPipe.target('b3', llStep3Body);
    llPipe.target('b4', llStep4Body); llPipe.target('b5', llStep5Body);
    function llS5AddCode(c) {
      if (!c) return;
      const cur = s5.codes.value.split(/[,\s]+/).filter(Boolean);
      if (!cur.includes(c)) s5.codes.value = [...cur, c].join(', ');
      // BMS sinh phiếu triển khai sau khi CM duyệt, LẦN LƯỢT ~1 giây/phiếu (HNLC01968: 5 phiếu trong 3 giây) → tải lại
      // tới khi số phiếu không tăng 2 lần liên tiếp (tránh chụp danh sách giữa chừng — user 2026-12-11 thấy 4/5).
      clearTimeout(llS5AddCode.t);
      let prev = -1, stable = 0, tries = 0;
      const tick = async () => {
        tries++;
        await llS5LoadList().catch(() => {});
        const n = s5LastLoad?.list?.length || 0;
        stable = n > 0 && n === prev ? stable + 1 : 0; prev = n;
        if (stable < 2 && tries < 12) llS5AddCode.t = setTimeout(tick, 5000);
      };
      llS5AddCode.t = setTimeout(tick, 4000);
    }

    // Gọi khi đổi dịch vụ / sau bước 1: cập nhật tag + rule + email mặc định, nạp lookup.
    function prepareLlStep2() {
      const sv = currentLlSurvey();
      llS2PriorityTag.textContent = 'Ưu tiên: ' + (llPrioritySelect.selectedOptions[0]?.text || '');
      if (!llS2EmailsInput.value.trim() && saleInput.value.trim()) llS2EmailsInput.value = currentSaleEmail();
      llApplyServiceRules();
      if (sv) llEnsureLookups().then(llApplyServiceRules).catch(llShowError);
    }
    llPrioritySelect.addEventListener('change', prepareLlStep2);
    // Đổi loại dịch vụ → RefCode/RegistrationId theo đúng dịch vụ đó.
    function syncLlRegistration() {
      if (pageKind !== 'll' || !llOppCode) return;
      const rid = llOppRegIds.get(typeSelect.value) || null;
      registrationIdInput.value = rid || '';
      refCodeInput.value = rid ? `${llOppCode}_${rid}` : '';
      refCodeInput.placeholder = rid ? '' : 'chưa có — cơ hội chưa qua bước Yêu cầu tạo HĐ';
    }

    function currentSaleEmail() { return toLoginEmail(saleInput.value.trim()); }
    function currentServiceMeta() { return SERVICE_TYPES.find((t) => t.value === typeSelect.value); }
    // Dịch vụ SM nhóm Tổng đài đã tách bộ 4 file generator riêng → prefix type().
    // null = dùng bộ generic OnCallCX (sm.service-packs / sm.oncall-*).
    const SM_DEDICATED_PREFIX = {}; // tất cả dùng chung sm.oncall.* sau consolidation
    function smDedicatedPrefix() { return SM_DEDICATED_PREFIX[currentServiceMeta()?.value] || null; }
    // Thay cho cơ chế identity.onChange(fn) trước đây (khi còn 2 card
    // riêng, cần subscribe qua lại) — giờ mọi thứ cùng 1 scope nên gọi
    // thẳng các hàm phụ thuộc (renderDerivedSummary/loadWards/searchPhones/
    // renderBodyForType, khai báo bằng `function` nên đã hoisted, gọi được
    // dù đứng trước phần định nghĩa của chúng trong file).
    function onIdentityChange() {
      syncLlRegistration();
      renderDerivedSummary();
      if (pageKind !== 'll') { // LL không dùng Phường/Xã + đầu số ivoice
        loadWards();
        searchPhones();
      }
      renderBodyForType();
      refreshListMemberDefault();
    }

    // Auto-derive RefCode + Mã số thuế KH + Mã KH + RegistrationId from Mã
    // cơ hội (user request 2026-09-03: "bạn phải tự lấy được chứ" — don't
    // make them type either by hand). Fires on blur (real input event
    // 'change') rather than every keystroke. See
    // LookupOpportunityForIvoiceGenerator.java for the 2-call chain this
    // wraps.
    // Tra cứu cơ hội → tự điền RegistrationId/RefCode/MST/KH theo ĐÚNG dịch vụ
    // đang chọn. Tách thành hàm riêng để chạy lại được cả khi đổi Mã cơ hội LẪN
    // khi đổi dropdown dịch vụ (cơ hội nhiều dịch vụ: mỗi dịch vụ 1 registration
    // khác nhau → đổi dịch vụ phải lookup lại, nếu không sẽ giữ reg của dịch vụ cũ
    // và tạo YCHD nhầm chỗ).
    async function runOpportunityLookup() {
      // LL/iVoice/SM (chốt 2026-12-09): luôn tra cứu bằng account cố định chuyennt5
      // (= autodata.defaults.reviewer-username) — sale thật + dịch vụ lấy từ cơ hội.
      // Tránh CAS 401 rate-limit khi dùng Sale account cá nhân (vd thitlh@fpt.com).
      const saleEmail = (pageKind === 'll' || pageKind === 'ivoice' || pageKind === 'sm')
        ? toLoginEmail(LL_LOOKUP_USER) : currentSaleEmail();
      const opportunityCode = opportunityCodeInput.value.trim();
      if (!opportunityCode) return;
      if (!saleEmail) {
        oppLookupStatus.textContent = '✗ Điền Tài khoản Sale trước để tự động lấy';
        oppLookupStatus.classList.add('is-error');
        return;
      }
      oppLookupStatus.classList.remove('is-error');
      oppLookupStatus.textContent = `⏳ Đang tra cứu ${opportunityCode}…`;
      const doLookup = async (forceRefresh = false) => {
        const { token } = await getCachedOrFreshToken(saleEmail, { forceRefresh });
        // Truyền serviceType của dịch vụ ĐANG chọn để lookup lấy đúng registration
        // trên cơ hội NHIỀU dịch vụ (vd CH có cả 13002 + 13007). Thiếu param này,
        // generator mặc định lọc serviceType=1 → fallback lấy reg đầu tiên → YCHD
        // tạo nhầm sang dịch vụ khác. Không khớp vẫn fallback như cũ. LL: cơ hội
        // chưa chắc có registration cho từng dịch vụ khảo sát nên bỏ qua yêu cầu này.
        const svcType = currentServiceMeta()?.serviceType;
        return api.generate('ivoice.lookup-opportunity',
          (pageKind === 'll' || pageKind === 'sm' || pageKind === 'ivoice')
            ? { bearerToken: token, opportunityCode, requireRegistration: false }
            : { bearerToken: token, opportunityCode, ...(svcType ? { serviceType: svcType } : {}) });
      };
      try {
        let resp;
        try {
          resp = await doLookup(false);
        } catch (err) {
          // 401 → token hết hạn — clear cache và retry với token mới
          if (err.message && (err.message.includes('401') || err.message.includes('Unauthorized'))) {
            oppLookupStatus.textContent = `⏳ Token hết hạn, đang lấy lại…`;
            resp = await doLookup(true); // forceRefresh = true
          } else {
            throw err;
          }
        }
        const d = resp.result.data;
        customerIdInput.value = d.customerId;
        registrationIdInput.value = d.registrationId || '';
        refCodeInput.value = d.refCode || '';
        taxIdInput.value = d.taxId;
        if (d.customerName) { smBookCustomerName = d.customerName; smCustomerNameInput.value = d.customerName; }

        if (pageKind === 'sm') {
          // Lấy full opportunity để biết dịch vụ nào đã có YCHD (giống IDC)
          const { token: smLookupToken } = await getCachedOrFreshToken(saleEmail);
          const enc = encodeURIComponent(opportunityCode);
          const oppFull = await api.proxy(`opportunities/${enc}`, smLookupToken).catch(() => null);
          const created = new Set();
          ((oppFull?.data || oppFull)?.services || []).forEach((x) => {
            if (x.bgdApprovalStatus != null || x.cmApprovalStatus != null || x.regCode || x.contractNo) {
              created.add(String(x.serviceType));
            }
          });

          // Populate dropdown: chỉ dịch vụ SM chưa có YCHD
          smSvcMap.clear();
          const allSmSvcs = (d.services || []).filter((x) => SM_GROUPS.has(String(x.serviceGroup)));
          const smSvcs = allSmSvcs.filter((x) => !created.has(String(x.serviceType)));
          typeSelect.innerHTML = '';
          if (smSvcs.length === 0) {
            typeSelect.appendChild(UI.h('option', { value: '', disabled: true },
              allSmSvcs.length > 0 ? '— tất cả dịch vụ SM đã có YCHD/PL —' : '— cơ hội không có dịch vụ SM nào —'));
          } else {
            smSvcs.forEach((x) => {
              smSvcMap.set(String(x.serviceType), { registrationId: x.registrationId, serviceGroup: x.serviceGroup });
              const matched = SERVICE_TYPES.find((t) => String(t.serviceType) === String(x.serviceType));
              const v = matched ? matched.value : 's-' + x.serviceType;
              const lbl = (matched ? matched.label : (x.serviceTypeName || 'Dịch vụ ' + x.serviceType))
                + (matched ? '' : ' — chưa hỗ trợ') + (x.registrationId ? '' : ' (chưa có RegistrationId)');
              typeSelect.appendChild(UI.h('option', { value: v, disabled: !matched || !x.registrationId }, lbl));
            });
            // Giữ lại dịch vụ đang chọn nếu còn trong danh sách mới (tránh reset khi đổi dịch vụ).
            // Chỉ reset về firstEnabled khi chưa chọn gì (lần đầu load cơ hội).
            const prevSel = typeSelect.value;
            const stillExists = prevSel && [...typeSelect.options].find((o) => o.value === prevSel && !o.disabled);
            if (stillExists) {
              typeSelect.value = prevSel;
              renderBodyForType();
            } else {
              const firstEnabled = [...typeSelect.options].find((o) => !o.disabled);
              if (firstEnabled) { typeSelect.value = firstEnabled.value; renderBodyForType(); }
            }
          }
          // Update registrationId/refCode theo dịch vụ đang chọn
          const selMeta = currentServiceMeta();
          if (selMeta) {
            const svcReg = smSvcMap.get(String(selMeta.serviceType));
            if (svcReg?.registrationId) {
              registrationIdInput.value = svcReg.registrationId;
              refCodeInput.value = opportunityCode + '_' + svcReg.registrationId;
            }
          }
          const saleId = d.saleEmail || d.saleName;
          if (saleId) saleInput.value = String(saleId).split('@')[0].toLowerCase();
          const createdCount = allSmSvcs.length - smSvcs.length;
          oppLookupStatus.textContent = `✓ KH=${d.customerId} · MST=${d.taxId} · Sale=${saleInput.value}`
            + ` · ${smSvcs.length} dịch vụ SM chưa có YCHD`
            + (createdCount > 0 ? ` (${createdCount} đã có YCHD/PL)` : '');
          oppLookupStatus.classList.toggle('is-error', smSvcs.length === 0);
        }

        if (pageKind === 'ivoice') {
          // Populate dropdown dịch vụ Ivoice (serviceGroup=1) từ services[] của cơ hội
          const { token: ivLookupToken } = await getCachedOrFreshToken(saleEmail);
          const enc = encodeURIComponent(opportunityCode);
          const oppFull = await api.proxy(`opportunities/${enc}`, ivLookupToken).catch(() => null);
          const created = new Set();
          ((oppFull?.data || oppFull)?.services || []).forEach((x) => {
            if (x.bgdApprovalStatus != null || x.cmApprovalStatus != null || x.regCode || x.contractNo) {
              created.add(String(x.serviceType));
            }
          });
          smSvcMap.clear();
          const allIvSvcs = (d.services || []).filter((x) => String(x.serviceGroup) === IVOICE_GROUP);
          const ivSvcs = allIvSvcs.filter((x) => !created.has(String(x.serviceType)));
          typeSelect.innerHTML = '';
          if (ivSvcs.length === 0) {
            typeSelect.appendChild(UI.h('option', { value: '', disabled: true },
              allIvSvcs.length > 0 ? '— tất cả dịch vụ đã có YCHD/PL —' : '— cơ hội không có dịch vụ Đầu số thoại —'));
          } else {
            ivSvcs.forEach((x) => {
              smSvcMap.set(String(x.serviceType), { registrationId: x.registrationId, serviceGroup: x.serviceGroup });
              const matched = SERVICE_TYPES.find((t) => String(t.serviceType) === String(x.serviceType));
              const v = matched ? matched.value : 's-' + x.serviceType;
              const lbl = matched ? matched.label : (x.serviceTypeName || 'Dịch vụ ' + x.serviceType);
              typeSelect.appendChild(UI.h('option', { value: v, disabled: !matched || !x.registrationId }, lbl));
            });
            const firstEnabled = [...typeSelect.options].find((o) => !o.disabled);
            if (firstEnabled) { typeSelect.value = firstEnabled.value; renderBodyForType(); }
          }
          const selMeta = currentServiceMeta();
          if (selMeta) {
            const svcReg = smSvcMap.get(String(selMeta.serviceType));
            if (svcReg?.registrationId) {
              registrationIdInput.value = svcReg.registrationId;
              refCodeInput.value = opportunityCode + '_' + svcReg.registrationId;
            }
          }
          const saleId = d.saleEmail || d.saleName;
          if (saleId) saleInput.value = String(saleId).split('@')[0].toLowerCase();
          const createdCount = allIvSvcs.length - ivSvcs.length;
          oppLookupStatus.textContent = `✓ KH=${d.customerId} · MST=${d.taxId} · Sale=${saleInput.value}`
            + ` · ${ivSvcs.length} dịch vụ chưa có YCHD`
            + (createdCount > 0 ? ` (${createdCount} đã có YCHD/PL)` : '');
          oppLookupStatus.classList.toggle('is-error', ivSvcs.length === 0);
        }

        const svcLabel = (currentServiceMeta()?.label || '').replace(' (SM)', '');
        if (pageKind !== 'sm' && pageKind !== 'll' && pageKind !== 'ivoice')
          oppLookupStatus.textContent = `✓ ${svcLabel ? svcLabel + ' · ' : ''}RefCode=${d.refCode}, KH=${d.customerId}, Mã số thuế=${d.taxId}`;
        if (pageKind === 'll') {
          const saleId = d.saleEmail || d.saleName;
          if (saleId) saleInput.value = String(saleId).split('@')[0].toLowerCase();
          const { token } = await getCachedOrFreshToken(saleEmail);
          const enc = encodeURIComponent(opportunityCode);
          const [svResp, memResp] = await Promise.all([
            api.proxy(`works/opportunity-service?oppId=${enc}`, token),
            api.proxy(`opportunities/${enc}/members`, token).catch(() => ({ data: [] })),
          ]);
          llMembers = ((memResp && memResp.data) || []).filter((m) => m.position === 1 || m.position === 2);
          const total = applyLlSurveyServices(opportunityCode, svResp?.data?.surveys, d.services);
          const pendingCount = await loadLlPendingWorks(opportunityCode, token).catch((e) => {
            console.warn('works/by-opportunity lỗi', e); return 0;
          });
          if (!typeSelect.value && typeSelect.options.length) typeSelect.selectedIndex = [...typeSelect.options].findIndex((o) => !o.disabled);
          syncLlRegistration(); // RefCode/RegistrationId theo dịch vụ đang chọn (sau khi đã nạp cả work chờ phiếu)
          llS4LoadServices().catch((e) => console.warn('Bước 4 tải dịch vụ lỗi', e));
          llWarmSale(); // đăng nhập sẵn tài khoản sale của cơ hội (BMS + SM) cho B1/B2/B4
          renderLlExecutives();
          prefillLlSurveyForm();
          oppLookupStatus.textContent = `✓ Sale=${saleInput.value}${d.saleFullName ? ' (' + d.saleFullName + ')' : ''}` +
            ` · KH=${d.customerId} · MST=${d.taxId} · ${total} dịch vụ cần khảo sát` +
            (pendingCount ? ` · ${pendingCount} công việc chờ tạo phiếu` : '');
          oppLookupStatus.classList.toggle('is-error', total + pendingCount === 0);
        }
        onIdentityChange();
        // Auto-fetch serviceId cho 1800 + 1900 + CSKH + họ OnCallCX (không chặn flow nếu lỗi)
        const svcVal = currentServiceMeta()?.value;
        if ((svcVal === '1800' || svcVal === '1900') && d.registrationId) {
          fetchServiceId1800(saleEmail, d.registrationId).catch(() => {});
        } else if (svcVal === 'cskh' && d.registrationId) {
          fetchServiceIdCskh(saleEmail, d.registrationId).catch(() => {});
        } else if (svcVal === 'oncallcx' || svcVal === 'tongdai-oncall') {
          prepareOncallcxOnLookup(saleEmail, d).catch(() => {});
        }
      } catch (err) {
        oppLookupStatus.textContent = '✗ Tra cứu lỗi: ' + (err.message || err);
        oppLookupStatus.classList.add('is-error');
      }
    }
    opportunityCodeInput.addEventListener('change', runOpportunityLookup);

    // ── LL: đăng nhập sẵn các tài khoản khi mở trang (user chốt 2026-12-11) ─────────────────────
    // Chạy LẦN LƯỢT (backend giữ 1 phiên SSO — đăng nhập chồng nhau dễ lỗi ticket), chạy ngầm, lỗi không chặn gì
    // (tới lúc bấm bước đó vẫn tự đăng nhập lại như cũ). Token còn hạn trong localStorage (1 tiếng) thì dùng lại luôn.
    // Sửa ô tài khoản (B3 duyệt / B4 BGĐ, CM / B5 kỹ thuật) → đăng nhập tài khoản mới khi rời ô.
    const llWarmEl = UI.h('div', { class: 'hint ll-warm' });
    const llPrevEl = UI.h('div', { class: 'hint ll-warm' }); // "Lượt trước" — dịch vụ đã làm trong phiên (reset khi đổi dịch vụ)
    const llWarmState = new Map(); // key → { label, status, err }
    let llWarmChain = Promise.resolve();
    function llWarmRender() {
      llWarmEl.innerHTML = '';
      llWarmEl.append('Đăng nhập sẵn: ');
      [...llWarmState.values()].forEach((x, i) => {
        if (i) llWarmEl.append(' · ');
        const icon = x.status === 'ok' ? '✓' : x.status === 'err' ? '✗' : '⏳';
        llWarmEl.appendChild(UI.h('span', { class: 'll-warm-' + x.status, title: x.err || '' }, `${icon} ${x.label}`));
      });
    }
    function llWarm(key, label, user, kind) {
      const email = toLoginEmail(String(user || '').trim());
      if (!email) { llWarmState.delete(key); llWarmRender(); return; }
      llWarmState.set(key, { label, status: 'run' }); llWarmRender();
      llWarmChain = llWarmChain.then(async () => {
        const cur = llWarmState.get(key);
        if (!cur || cur.label !== label) return; // ô tài khoản đã đổi tiếp → bỏ lượt cũ
        try {
          if (kind === 'sm') await getCachedOrFreshSmToken(email);
          else if (kind === 'newcm') await getCachedOrFreshNewCmToken(email);
          else await getCachedOrFreshToken(email);
          llWarmState.set(key, { label, status: 'ok' });
        } catch (e) { llWarmState.set(key, { label, status: 'err', err: e.message || String(e) }); }
        llWarmRender();
      });
    }
    // ── Reset khi đổi dịch vụ (user 2026-12-11) ──
    var llPrevType = typeSelect.value; // var: listener change đăng ký ở cuối scope vẫn đọc được giá trị đầu
    const llPrevRuns = [];             // { opp, svc, hd, n, workId }
    function llBusy() {
      if ([submitLlSurveyButton, llS2SubmitButton, s3Button, s5Button].some((b) => b && b.disabled)) return true;
      return [llSurveyStatus, llS2Status, s3Status, llS4Status, s5Status].some((el) => [...el.querySelectorAll('.autoflow-line')].some((l) => l.textContent.trim().startsWith('⏳')));
    }
    function llPrevNote(msg, isErr) {
      llPrevRender();
      llPrevEl.appendChild(UI.h('div', { style: 'color:' + (isErr ? 'var(--coral-400)' : 'inherit') }, msg));
    }
    function llPrevRender() {
      llPrevEl.innerHTML = '';
      if (!llPrevRuns.length) return;
      llPrevEl.append('Lượt trước: ');
      llPrevRuns.forEach((r, i) => {
        if (i) llPrevEl.append(' · ');
        const txt = `${r.opp || '?'} · ${r.svc}${r.workId ? ' · work ' + r.workId : ''}${r.hd ? ' · HĐ ' + r.hd : ''}${r.n ? ' · ' + r.n + ' phiếu TK' : ''}`;
        if (r.hd) {
          llPrevEl.appendChild(UI.h('a', { href: '#', title: 'Mở lại ở Bước 5', onclick: (e) => {
            e.preventDefault(); s5.codes.value = r.hd; llS5LoadList().catch(() => {});
            llStep5Body.scrollIntoView({ behavior: 'smooth', block: 'start' });
          } }, '✓ ' + txt));
        } else llPrevEl.append('✓ ' + txt);
      });
    }
    function llResetForService(prevType) {
      // 1. Ghi lượt trước (chỉ khi lượt đó đã làm gì đó)
      const prevOpt = [...typeSelect.options].find((o) => o.value === prevType);
      const hd = s5.codes.value.split(/[,\s]+/).filter((x) => x && !/^CH\d+$/i.test(x)).join(', ');
      const run = { opp: llOppCode, svc: prevOpt ? prevOpt.textContent.replace(/^Kênh truyền - /, '') : (prevType || '?'),
        hd, n: s5LastLoad?.list?.length || 0, workId: llS2WorkIdInput.value.trim() };
      const did = run.hd || run.workId || [llSurveyStatus, llS2Status, s3Status, llS4Status, s5Status].some((el) => el.textContent.trim());
      if (did && prevType) { llPrevRuns.unshift(run); llPrevRuns.length = Math.min(llPrevRuns.length, 5); }
      // 2. B1 + B2
      llSurveyStatus.innerHTML = ''; llS1Bar.reset();
      llS2Status.innerHTML = ''; llS2ModalStatus.innerHTML = '';
      const sv = currentLlSurvey();
      llS2WorkIdInput.value = sv?.b1WorkId || ''; // dịch vụ mới đã tạo công việc KS trong phiên → giữ workId của nó
      // 3. B3 — lọc theo dịch vụ mới
      s3.code.value = ''; s3Status.innerHTML = '';
      if (s3LoadedFor) llLoadS3Codes().catch(() => {});
      // 4. B4 — tải lại dịch vụ đủ điều kiện, tự chọn đúng dịch vụ mới nếu có
      llS4Status.innerHTML = '';
      if (llOppCode) llS4LoadServices().then(() => {
        const st = String(llCurrentServiceType() ?? '');
        const hit = [...llS4Services].filter(([, x]) => String(x.serviceType) === st);
        if (hit.length === 1 && llS4.service.value !== hit[0][0]) { llS4.service.value = hit[0][0]; llS4SelectService(); }
      }).catch(() => {});
      // 5. B5
      clearTimeout(llS5AddCode.t);
      s5.codes.value = ''; s5Status.innerHTML = ''; s5ListBody.innerHTML = ''; s5PkgSelects.clear();
      s5ListStatus.textContent = ''; s5LastLoad = null; s5.service.innerHTML = ''; s5ServiceField.style.setProperty('display', 'none', 'important');
      // 6. Thanh tiến trình
      llPipe.reset();
      llPrevRender();
    }
    function llWarmSale() {
      const sale = saleInput.value.trim();
      if (!sale) return;
      llWarm('sale-bms', `${sale} (sale · BMS)`, sale, 'bms');
      llWarm('sale-sm', `${sale} (sale · SM)`, sale, 'sm');
    }
    if (pageKind === 'll') {
      const warmS3 = () => llWarm('s3', `${s3.approver.value.trim()} (B3 duyệt · SM)`, s3.approver.value, 'sm');
      const warmS5 = () => (s5.tech.value.trim().toLowerCase() === s3.approver.value.trim().toLowerCase()
        ? (llWarmState.delete('s5'), llWarmRender())
        : llWarm('s5', `${s5.tech.value.trim()} (B5 kỹ thuật · SM)`, s5.tech.value, 'sm'));
      const warmBgd = () => llWarm('bgd', `${llAuto.bgd.value.trim()} (B4 BGĐ · BMS)`, llAuto.bgd.value, 'bms');
      const warmCm = () => llWarm('cm', `${llAuto.cm.value.trim()} (B4 CM · new-CM)`, llAuto.cm.value, 'newcm');
      llWarm('lookup', `${LL_LOOKUP_USER} (tra cứu · BMS)`, LL_LOOKUP_USER, 'bms');
      const warmBmo = () => llWarm('bmo', `${s5.bmo.value.trim()} (B5 duyệt BMO · SM)`, s5.bmo.value, 'sm');
      warmS3(); warmS5(); warmBgd(); warmCm(); warmBmo();
      s5.bmo.addEventListener('change', warmBmo);
      s3.approver.addEventListener('change', () => { warmS3(); warmS5(); });
      s5.tech.addEventListener('change', warmS5);
      llAuto.bgd.addEventListener('change', warmBgd);
      llAuto.cm.addEventListener('change', warmCm);
    }
    saleInput.addEventListener('change', onIdentityChange);
    // Ivoice/SM: direct listener để renderBodyForType luôn chạy với đúng
    // value user đã chọn — phải đăng ký TRƯỚC onIdentityChange để ưu tiên.
    if (pageKind === 'sm' || pageKind === 'ivoice') {
      typeSelect.addEventListener('change', () => {
        renderBodyForType();
        refreshListMemberDefault();
        // Cập nhật registrationId/refCode từ smSvcMap cho dịch vụ đang chọn
        const meta = currentServiceMeta();
        if (!meta || !smSvcMap.size) return;
        const svcReg = smSvcMap.get(String(meta.serviceType));
        if (svcReg?.registrationId) {
          registrationIdInput.value = svcReg.registrationId;
          refCodeInput.value = (opportunityCodeInput.value.trim()) + '_' + svcReg.registrationId;
        }
      });
    }
    typeSelect.addEventListener('change', onIdentityChange);
    if (pageKind === 'll') {
      // LL: các dịch vụ khảo sát đã được nạp hết 1 lần từ runOpportunityLookup;
      // đổi dropdown chỉ chuyển biểu mẫu + xoá danh sách địa chỉ khảo sát của
      // dịch vụ cũ (rule băng thông khác) — không cần lookup lại opportunity.
      // user 2026-12-11: đổi dịch vụ ở Bước 1 → reset B1–B5 theo dịch vụ mới (giữ CH, tài khoản, token, cấu hình chung)
      // + ghi 1 dòng "Lượt trước". Đang có bước chạy dở → chặn đổi (capture: chạy TRƯỚC các listener change khác).
      // Giá trị trước khi đổi: tra cứu cơ hội set typeSelect bằng code (không phát change) → chụp lại lúc user bắt đầu chọn.
      ['focus', 'pointerdown', 'keydown'].forEach((ev) => typeSelect.addEventListener(ev, () => { llPrevType = typeSelect.value; }, true));
      typeSelect.addEventListener('change', (e) => {
        if (typeSelect.value === llPrevType) return;
        if (llBusy()) {
          e.stopImmediatePropagation();
          typeSelect.value = llPrevType;
          llPrevNote('⛔ Đang có bước chạy dở — chờ chạy xong rồi mới đổi dịch vụ.', true);
          return;
        }
        llResetForService(llPrevType);
        llPrevType = typeSelect.value;
      }, true);
      typeSelect.addEventListener('change', prefillLlSurveyForm);
      typeSelect.addEventListener('change', () => { llRows.length = 0; llRenderRows(); });
    } else if (pageKind !== 'sm' && pageKind !== 'ivoice') {
      // Ivoice và SM đều dùng smSvcMap (nạp 1 lần từ lookup) để lấy registrationId
      // → KHÔNG lookup lại khi đổi dịch vụ (sẽ reset dropdown về firstEnabled).
      typeSelect.addEventListener('change', runOpportunityLookup);
    }

    const derivedSummary = UI.h('div', { class: 'hint', style: 'margin-top: 6px;' }, '');
    const genClassEl = UI.h('span', { class: 'gen-class' }, '');
    function updateGenClass() {
      const meta = currentServiceMeta();
      if (!meta || !meta.supported) { genClassEl.textContent = '—'; return; }
      genClassEl.textContent = (meta.value === '1800' || meta.value === '1900')
        ? 'voice1800.insert-registration → approve-registration → cm-execute'
        : meta.value === 'cskh'
        ? 'cskh.insert-registration → approve-registration → cm-execute'
        : 'ivoice.lookup-opportunity → ivoice.create-registration-detail → ivoice.insert-registration';
    }
    function renderDerivedSummary() {
      const meta = currentServiceMeta();
      if (!meta) { derivedSummary.textContent = ''; return; }
      if (!meta.supported) {
        derivedSummary.classList.add('is-error');
        derivedSummary.textContent = (pageKind === 'll' || isLlType(meta))
          ? `Nhóm dịch vụ: ${meta.serviceGroupLabel} (${meta.serviceGroup}) · Loại dịch vụ: ${meta.label} (${meta.serviceType}) · ⚠️ chưa hỗ trợ tạo YCHD — chưa capture payload.`
          : `⚠️ "${meta.label}" chưa hỗ trợ — chưa capture được payload cho loại dịch vụ này.`;
      } else {
        derivedSummary.classList.remove('is-error');
        derivedSummary.textContent = `Nhóm dịch vụ: ${meta.serviceGroupLabel} · Loại dịch vụ: ${meta.label} · Loại văn bản: ${meta.typeDocContractLabel}`;
      }
      updateGenClass();
    }
    renderDerivedSummary();

    // ----- Bước 2/3 (BMS) — điều khoản hợp đồng -----
    const typeContractCategoryInput = UI.h('input', { class: 'app-input', type: 'text', value: '1' });
    // Dùng CHUNG 1 locationSelect cho cả Registration.Location (bước 2/3)
    // lẫn locationId (IVOICE) — cùng 1 khái niệm Vùng miền/Tỉnh thành,
    // cùng 1 id space (8=HCM, 4=HN) ở cả 2 hệ thống.
    const locationSelect = UI.h('select', { class: 'app-select' },
      UI.h('option', { value: '8' }, 'Thành phố Hồ Chí Minh'),
      UI.h('option', { value: '4' }, 'Thành phố Hà Nội'));
    const locationNameHidden = { get value() { return locationSelect.selectedOptions[0].textContent; } };
    const paymentMethodInput = UI.h('input', { class: 'app-input', type: 'text', value: '2' });
    const limitCreditDayInput = UI.h('input', { class: 'app-input', type: 'text', value: '30' });
    const feeContractInput = UI.h('input', { class: 'app-input', type: 'text', value: '0' });
    const monthlyFeeContractInput = UI.h('input', { class: 'app-input', type: 'text', value: '10' });
    const dateContractMonthInput = UI.h('input', { class: 'app-input', type: 'text', value: '1' });
    const contractValueInput = UI.h('input', { class: 'app-input', type: 'text', value: '0' });
    const notesInput = UI.h('textarea', { class: 'app-input', rows: 3, value: '' });
    const descriptionInput = UI.h('textarea', { class: 'app-input', rows: 3, value: '' });

    // ----- Phường/Xã (IVOICE) — real dropdown, populated by ivoice.get-ward -----
    const wardSelect = UI.h('select', { class: 'app-select' },
      UI.h('option', { value: '' }, 'Điền Tài khoản Sale để tự tải danh sách'));
    const wardIdHidden = { get value() { return wardSelect.value; } };
    const wardNameHidden = { get value() { return wardSelect.selectedOptions[0] ? wardSelect.selectedOptions[0].textContent : ''; } };
    const wardStatus = UI.h('span', { class: 'hint' }, '');
    // Cached alongside wardSelect's own options so the Liên hệ thu cước rows
    // below (mỗi dòng có Phường/Xã riêng) can reuse the SAME already-fetched
    // list instead of calling ivoice.get-ward again per row — confirmed live
    // 2026-09-07 that this ward-id space is the same one legacy BMS's
    // ListBillingContact/ListDeployment `District` field expects (see
    // memory/api-contracts.md quirk note).
    let currentWards = [];
    function buildWardOptions() {
      if (currentWards.length === 0) {
        return [UI.h('option', { value: '' }, 'Chưa có — tải Phường/Xã ở trên trước')];
      }
      return currentWards.map((w) => UI.h('option', { value: String(w.id) }, w.name));
    }
    async function loadWards() {
      const saleEmail = currentSaleEmail();
      if (!saleEmail) return;
      wardStatus.textContent = 'Đang tải Phường/Xã…';
      wardStatus.classList.remove('is-error');
      try {
        const { cookieHeader } = await getCachedOrFreshIvoiceSession(saleEmail);
        const resp = await api.generate('ivoice.get-ward', { cookieHeader, locationId: locationSelect.value });
        const wards = resp.result.data.wards || [];
        currentWards = wards;
        wardSelect.innerHTML = '';
        wards.forEach((w) => wardSelect.appendChild(UI.h('option', { value: String(w.id) }, w.name)));
        if (wards.length > 0) wardSelect.value = String(wards[0].id);
        wardStatus.textContent = `✓ ${wards.length} Phường/Xã (mặc định: ${wards[0] ? wards[0].name : '(không có)'})`;
      } catch (err) {
        wardStatus.textContent = '✗ Tải Phường/Xã lỗi: ' + (err.message || err);
        wardStatus.classList.add('is-error');
      }
    }
    const loadWardsButton = UI.h('button', {
      type: 'button', class: 'btn-generate',
      style: 'margin-top: 6px; padding: 6px 14px; font-size: 12px; width: auto;',
      onclick: async () => {
        if (!currentSaleEmail()) { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
        loadWardsButton.disabled = true;
        try { await loadWards(); } finally { loadWardsButton.disabled = false; }
      },
    }, 'Tải lại Phường/Xã');
    locationSelect.addEventListener('change', () => {
      wardSelect.innerHTML = '';
      wardSelect.appendChild(UI.h('option', { value: '' }, 'Điền Tài khoản Sale để tự tải danh sách'));
      loadWards();
    });

    // ----- chi tiết triển khai IVOICE — random-filled -----
    const locationNumberInput = UI.h('input', { class: 'app-input', type: 'text', value: randHouseNumber() });
    const randContactName = randVnName();
    const contactNameInput = UI.h('input', { class: 'app-input', type: 'text', value: randContactName });
    const contactPhoneInput = UI.h('input', { class: 'app-input', type: 'text', value: randVnPhone() });
    const contactEmailInput = UI.h('input', { class: 'app-input', type: 'email', value: randEmail(randContactName) });
    const deployDateInput = UI.h('input', { class: 'app-input', type: 'text', value: todayMMDDYYYY() });
    const autoCallSelect = UI.h('select', { class: 'app-select' },
      UI.h('option', { value: '0' }, 'Không'),
      UI.h('option', { value: '1' }, 'Có'));
    const ipMainInput = UI.h('input', { class: 'app-input', type: 'text', value: randIp() });
    const platformSelect = UI.h('select', { class: 'app-select' },
      UI.h('option', { value: '1' }, 'Thường'),
      UI.h('option', { value: '2' }, 'Voice Brandname'));

    let availablePhones = [];
    const selectedPhoneIds = new Set();
    const phoneListBody = UI.h('div', { class: 'phone-list-body' },
      UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' }, 'Điền Tài khoản Sale + Mã số thuế KH để tự tìm số.'));
    const phoneStatus = UI.h('span', { class: 'hint' }, '');

    // ── SM v2 phone booking state ────────────────────────────────────────────
    let smBookCustomerName = '';
    let smAvailablePhones = [];
    let smBookPage = 1;
    let smBookTotalPages = 1;
    let smBookTotal = 0;
    let smBookPageSize = 25;
    const SM_PAGE_SIZE_OPTIONS = [10, 25, 50, 100];
    const smSelectedPhones = new Map(); // phoneNumber → {phoneNumbers, price, typeNumber, isVoiceBrandName}
    let smPendingAutoSelect = new Set(); // phone numbers cần auto-tick sau khi searchPhones reload

    // ── Approved phones (after booking approved) ────────────────────────────
    let smApprovedPhones = []; // approved phone strings from booking
    const smApprovedPhoneListBody = UI.h('div', { style: 'display:none' });
    const smApprovedStatus = UI.h('div', { class: 'autoflow-status' });

    const smBookStatus = UI.h('div', { class: 'autoflow-status' });
    const smBookPhoneListBody = UI.h('div', {});
    let smBookPrefixDebounce = null;
    const smBookPrefixInput = UI.h('input', { class: 'app-input', type: 'text', placeholder: 'Nhập số hoặc đầu số (028...)',
      style: 'max-width:160px;display:inline-block;' });
    smBookPrefixInput.addEventListener('input', () => {
      clearTimeout(smBookPrefixDebounce);
      smBookPrefixDebounce = setTimeout(() => { smBookPage = 1; loadSmPhones(); }, 500);
    });
    smBookPrefixInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { clearTimeout(smBookPrefixDebounce); smBookPage = 1; loadSmPhones(); }
    });
    // Pagination bar — render lại mỗi khi tải trang
    const smBookPaginationBar = UI.h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:6px;font-size:12px;' });
    function renderSmPagination() {
      smBookPaginationBar.innerHTML = '';
      if (smBookTotalPages <= 0) return;
      const btnStyle = (active) => `cursor:pointer;padding:2px 8px;border-radius:4px;border:1px solid ${active?'var(--accent-green,#4ade80)':'#4b5563'};background:${active?'transparent':'#374151'};color:${active?'var(--accent-green,#4ade80)':'#e5e7eb'};font-weight:${active?'700':'400'};font-size:12px;`;
      const btn = (label, page, active=false, disabled=false) => {
        const el = UI.h('button', { type:'button', style: btnStyle(active), disabled }, label);
        if (!disabled) el.addEventListener('click', () => { smBookPage = page; loadSmPhones(); });
        return el;
      };
      // Range text
      const from = (smBookPage - 1) * smBookPageSize + 1;
      const to   = Math.min(smBookPage * smBookPageSize, smBookTotal);
      smBookPaginationBar.appendChild(UI.h('span', { class:'hint', style:'white-space:nowrap;' },
        `${from.toLocaleString('vi-VN')}–${to.toLocaleString('vi-VN')} trong ${smBookTotal.toLocaleString('vi-VN')}`));
      // Prev
      smBookPaginationBar.appendChild(btn('‹', smBookPage - 1, false, smBookPage <= 1));
      // Page numbers with ellipsis
      const pages = [];
      pages.push(1);
      if (smBookPage > 3) pages.push('...');
      for (let p = Math.max(2, smBookPage - 1); p <= Math.min(smBookTotalPages - 1, smBookPage + 1); p++) pages.push(p);
      if (smBookPage < smBookTotalPages - 2) pages.push('...');
      if (smBookTotalPages > 1) pages.push(smBookTotalPages);
      pages.forEach(p => {
        if (p === '...') smBookPaginationBar.appendChild(UI.h('span', { class:'hint' }, '···'));
        else smBookPaginationBar.appendChild(btn(String(p), p, p === smBookPage));
      });
      // Next
      smBookPaginationBar.appendChild(btn('›', smBookPage + 1, false, smBookPage >= smBookTotalPages));
      // Page size selector
      const szSel = UI.h('select', { style:'background:#374151;color:#e5e7eb;border:1px solid #4b5563;border-radius:4px;padding:2px 6px;font-size:12px;cursor:pointer;' },
        ...SM_PAGE_SIZE_OPTIONS.map(s => { const o = UI.h('option', { value: String(s) }, `${s} / trang`); if (s === smBookPageSize) o.selected = true; return o; }));
      szSel.addEventListener('change', () => { smBookPageSize = Number(szSel.value); smBookPage = 1; loadSmPhones(); });
      smBookPaginationBar.appendChild(szSel);
    }

    const smSaleIdInput = UI.h('input', { class: 'app-input', type: 'number', value: '1000772803',
      style: 'max-width: 140px; display: inline-block;' });
    const smDeptIdInput = UI.h('input', { class: 'app-input', type: 'number', value: '6596',
      style: 'max-width: 100px; display: inline-block;' });
    const smDivCodeInput = UI.h('input', { class: 'app-input', type: 'text', value: 'FTIDCSMN',
      style: 'max-width: 120px; display: inline-block;' });
    const smCustomerNameInput = UI.h('input', { class: 'app-input', type: 'text',
      placeholder: 'Tự điền từ Mã cơ hội — hoặc nhập tay', style: 'flex:1;display:inline-block;' });

    function renderSmBookPhoneList() {
      smBookPhoneListBody.innerHTML = '';
      if (smAvailablePhones.length === 0) {
        smBookPhoneListBody.appendChild(UI.h('p', { class: 'autoflow-line', style: 'color:var(--ink-300);margin:4px 0;' },
          'Chưa có số — bấm "Tải số" để lấy danh sách.'));
        return;
      }
      const BN_COL = 'width:100px;flex-shrink:0;text-align:center;';
      const allChecked = smAvailablePhones.every(r => smSelectedPhones.has(r.phoneNumber || r.phoneNumbers?.[0]));
      const allCb = UI.h('input', { type: 'checkbox', checked: allChecked,
        onchange: (e) => {
          smAvailablePhones.forEach((row) => {
            const pn = row.phoneNumber || row.phoneNumbers?.[0] || '(?)';
            if (e.target.checked) smSelectedPhones.set(pn, toBookItem(row));
            else smSelectedPhones.delete(pn);
          });
          renderSmBookPhoneList();
          updateSmBnPanel();
        }
      });
      smBookPhoneListBody.appendChild(UI.h('div', { style: 'display:flex;align-items:center;gap:4px;padding:3px 0;border-bottom:1px solid var(--ink-700);margin-bottom:4px;' },
        allCb,
        UI.h('span', { style: `${BN_COL}font-size:11px;color:var(--ink-400);font-weight:600;` }, 'Voice BrandName'),
        UI.h('span', { class: 'hint', style: 'font-size:11px;' }, `Chọn tất cả (${smAvailablePhones.length} số)`)));
      smAvailablePhones.forEach((row) => {
        const pn = row.phoneNumber || row.phoneNumbers?.[0] || '(?)';
        const bnCb = UI.h('input', { type: 'checkbox', checked: !!row._vbn,
          title: 'Voice BrandName — tick để book kèm BrandName' });
        const cb = UI.h('input', { type: 'checkbox', checked: smSelectedPhones.has(pn),
          onchange: (e) => {
            if (e.target.checked) {
              smSelectedPhones.set(pn, toBookItem(row));
            } else {
              smSelectedPhones.delete(pn);
              // Auto untick VBN checkbox khi bỏ chọn số
              bnCb.checked = false;
              row._vbn = false;
            }
            updateSmBnPanel();
          }
        });
        bnCb.addEventListener('change', (e) => {
          row._vbn = e.target.checked;
          const item = smSelectedPhones.get(pn);
          if (item) { item.isVoiceBrandName = e.target.checked; smSelectedPhones.set(pn, item); }
          updateSmBnPanel();
        });
        const price = row.price ? `${Number(row.price).toLocaleString('vi-VN')}đ` : 'Miễn phí';
        const typeName = row.phoneNumberType || row.typeNumberName || '';
        smBookPhoneListBody.appendChild(UI.h('div', { style: 'display:flex;align-items:center;gap:6px;padding:2px 0;' },
          cb,
          UI.h('div', { style: `${BN_COL}display:flex;justify-content:center;` }, bnCb),
          UI.h('span', { style: 'font-family:monospace;font-size:12px;min-width:110px;cursor:pointer;',
            onclick: () => cb.click() }, pn),
          UI.h('span', { class: 'hint', style: 'font-size:11px;min-width:70px;' }, price),
          typeName && typeName !== 'Bình thường'
            ? UI.h('span', { class: 'hint', style: 'font-size:11px;color:var(--accent-warn,#e8a95c);' }, typeName)
            : null
        ));
      });
    }

    function toBookItem(row) {
      return {
        phoneNumbers: [row.phoneNumber || row.phoneNumbers?.[0] || ''],
        price: row.price || 0,
        proposedPrice: row.suggestedPrice ?? row.price ?? 0,
        typeNumber: row.typeDetail ?? row.typeNumber ?? 99,
        isVoiceBrandName: row._vbn ?? row.isVoiceBrandName ?? false,
      };
    }

    function renderApprovedPhoneList(phones) {
      smApprovedPhoneListBody.innerHTML = '';
      smApprovedPhoneListBody.style.display = '';
      if (!phones || phones.length === 0) {
        smApprovedPhoneListBody.appendChild(UI.h('p', { class: 'autoflow-line' }, 'Không tìm thấy số đã đăng ký.'));
        return;
      }
      smApprovedPhoneListBody.appendChild(UI.h('div', { class: 'll-panel-title', style: 'margin-top:10px;' }, 'ĐẦU SỐ ĐÃ ĐĂNG KÝ — chọn để tạo YCHD'));
      phones.forEach((pn) => {
        const isSelected = smApprovedPhones.includes(pn);
        const cb = UI.h('input', { type: 'checkbox', checked: isSelected,
          onchange: (e) => {
            if (e.target.checked) { if (!smApprovedPhones.includes(pn)) smApprovedPhones.push(pn); }
            else smApprovedPhones = smApprovedPhones.filter(x => x !== pn);
          }
        });
        smApprovedPhoneListBody.appendChild(UI.h('label', { style: 'display:flex;align-items:center;gap:8px;padding:4px 0;cursor:pointer;' },
          cb,
          UI.h('span', { style: 'font-family:monospace;font-size:13px;font-weight:600;' }, pn),
          UI.h('span', { class: 'hint', style: 'font-size:11px;' }, '— đã duyệt, sẵn sàng tạo YCHD')));
      });
      smApprovedPhones = [...phones]; // default select all
    }

    async function loadSmPhones() {
      const saleEmail = currentSaleEmail();
      if (!saleEmail) { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
      // Clear selections + reset _vbn + clear direction checkboxes khi tải lại
      smSelectedPhones.clear();
      smAvailablePhones.forEach(r => { r._vbn = false; });
      Object.values(smBnDirChecks).forEach(cb => { cb.checked = false; });
      updateSmBnPanel();
      smBookStatus.innerHTML = '';
      smBookPaginationBar.innerHTML = '';
      const line = UI.h('div', { class: 'autoflow-line' }, `⏳ Tải trang ${smBookPage}…`);
      smBookStatus.appendChild(line);
      try {
        const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
        const prefix = smBookPrefixInput.value.trim();
        const resp = await api.generate('ivoice.sm-search-phone', {
          smToken, location: locationSelect.value,
          prefix,
          page: smBookPage,
          pageSize: smBookPageSize,
        });
        let phones = resp.result.data.phones || [];
        const total = resp.result.data.total || phones.length;
        // Khi nhập đủ số điện thoại (10-11 chữ số) → filter client-side chính xác
        const isFullPhone = /^\d{10,11}$/.test(prefix);
        if (isFullPhone && prefix) {
          phones = phones.filter(r => (r.phoneNumber || '').includes(prefix));
        }
        smAvailablePhones = phones;
        smBookTotal = total;
        smBookTotalPages = Math.max(1, Math.ceil(total / smBookPageSize));
        renderSmBookPhoneList();
        if (!isFullPhone) renderSmPagination();
        else { smBookPaginationBar.innerHTML = ''; }
        const matchNote = isFullPhone ? ` (lọc khớp "${prefix}")` : ` · tổng ${total.toLocaleString('vi-VN')}`;
        line.textContent = `✓ ${phones.length} số${matchNote}`;
      } catch (err) {
        line.textContent = '✗ ' + (err.message || err);
        line.classList.add('is-error');
      }
    }

    // Pre-warm SM token ngay khi section mount → click "Tải số" lần đầu không phải chờ login
    setTimeout(() => {
      const email = currentSaleEmail();
      if (email) getCachedOrFreshSmToken(email).catch(() => {});
    }, 500);
    // Khi sale thay đổi → warm token mới luôn
    saleInput.addEventListener('change', () => {
      const email = currentSaleEmail();
      if (email) getCachedOrFreshSmToken(email).catch(() => {});
    });

    const loadSmPhonesButton = UI.h('button', { type: 'button', class: 'btn-secondary',
      style: 'padding:5px 14px;font-size:12px;width:auto;background:#1d4ed8;color:#fff;border:none;border-radius:5px;font-weight:600;',
      onclick: () => { smBookPage = 1; loadSmPhones(); }
    }, 'Tải số');

    const bookSmPhoneButton = UI.h('button', {
      type: 'button', class: 'btn-generate',
      style: 'padding:7px 20px;font-size:13px;font-weight:700;width:auto;background:#16a34a;color:#fff;border:none;border-radius:6px;',
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        const taxCode = taxIdInput.value.trim();
        const wardId = wardSelect.value;
        if (!saleEmail) { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
        if (!taxCode)   { UI.toast('error', 'Cần Mã số thuế — điền Mã cơ hội để tự tra'); return; }
        if (smSelectedPhones.size === 0) { UI.toast('error', 'Chọn ít nhất 1 số điện thoại'); return; }
        if (!wardId) { UI.toast('error', 'Chọn Phường/Xã trước'); return; }
        const customerNameVal = smCustomerNameInput.value.trim() || smBookCustomerName;
        if (!customerNameVal) { UI.toast('error', 'Điền Tên khách hàng để đăng ký'); return; }

        bookSmPhoneButton.disabled = true;
        smBookStatus.innerHTML = '';
        smApprovedPhoneListBody.style.display = 'none';
        smApprovedStatus.innerHTML = '';
        const addL = (txt, isErr = false) => {
          const l = UI.h('div', { class: 'autoflow-line' + (isErr ? ' is-error' : '') }, txt);
          smBookStatus.appendChild(l); return l;
        };

        // Inject VBN fields cho các số đã tick Voice BrandName
        const bnId = Number(smBnSelect.value) || 0;
        const checkedDirs = getCheckedCallDirs();
        if ([...smSelectedPhones.values()].some(i => i.isVoiceBrandName)) {
          if (bnId === 0) {
            UI.toast('error', 'Chưa chọn BrandName — bấm "Tải BrandName" rồi chọn trước khi đăng ký');
            bookSmPhoneButton.disabled = false;
            return;
          }
          if (checkedDirs.length === 0) {
            UI.toast('error', 'Chọn ít nhất 1 Hướng gọi trước khi đăng ký');
            bookSmPhoneButton.disabled = false;
            return;
          }
        }
        const items = [...smSelectedPhones.values()].map(item => {
          if (!item.isVoiceBrandName) return item;
          return { ...item, brandNameId: bnId, callDirections: checkedDirs };
        });
        const numbers = items.flatMap(i => i.phoneNumbers).join(', ');
        const step1 = addL(`⏳ [1/3] Đăng ký ${numbers}…`);
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          const wardName = wardSelect.selectedOptions[0] ? wardSelect.selectedOptions[0].textContent : '';

          // ── Bước 1: Book + Submit ──────────────────────────────────────
          const bookResp = await api.generate('ivoice.sm-book-phone', {
            smToken, items: JSON.stringify(items), taxCode,
            customerName: customerNameVal, cityId: Number(locationSelect.value) || 8,
            wardId: String(wardId), wardName,
            street: locationNumberInput.value.trim() || '1 Nguyễn Trãi',
            saleEmail,
            saleId: Number(smSaleIdInput.value) || 1000772803,
            departmentId: Number(smDeptIdInput.value) || 6596,
            divisionCode: smDivCodeInput.value.trim() || 'FTIDCSMN',
          });
          const bd = bookResp.result.data;
          const requestId = bd.requestId || 0;
          const requestCode = bd.requestCode || '';
          // Dùng phoneNumbers từ backend (chứa TẤT CẢ số đã submit) làm nguồn gốc
          const allSubmittedPhones = Array.isArray(bd.phoneNumbers) && bd.phoneNumbers.length > 0
            ? bd.phoneNumbers
            : items.flatMap(i => i.phoneNumbers);
          const allIds = Array.isArray(bd.requestIds) && bd.requestIds.length > 0
            ? bd.requestIds.join(', ') : String(requestId || '?');
          step1.textContent = `✓ [1/3] Đã đăng ký YCBS: id=${allIds}${requestCode ? ' (' + requestCode + ')' : ''}`;

          // ── Bước 2: Poll duyệt (typeNumber=99 tự duyệt ngay) ──────────
          const step2 = addL(`⏳ [2/3] Chờ hệ thống duyệt YCBS id=${requestId}…`);
          let approved = false, bookedPhones = [];
          const MAX_POLL = 20;
          for (let attempt = 1; attempt <= MAX_POLL; attempt++) {
            await new Promise(r => setTimeout(r, attempt === 1 ? 2000 : 3000));
            try {
              const sr = await api.generate('ivoice.sm-booking-status', { smToken, requestId, requestCode });
              const sd = sr.result.data;
              const codeLabel = sd.requestCode || requestCode || `id=${requestId}`;
              if (sd.approved) {
                approved = true;
                // Ưu tiên allSubmittedPhones (tất cả số đã chọn), fallback sd.phoneNumbers
                bookedPhones = allSubmittedPhones.length > 0 ? allSubmittedPhones
                  : (sd.phoneNumbers || '').split(',').map(x => x.trim()).filter(Boolean);
                step2.textContent = `✓ [2/3] YCBS ${codeLabel} đã duyệt — ${sd.statusLabel}`;
                break;
              }
              step2.textContent = `⏳ [2/3] Lần ${attempt}/${MAX_POLL} — ${sd.statusLabel || 'Đang chờ'}… (~${((MAX_POLL - attempt) * 3)}s còn lại)`;
            } catch (_) { /* retry */ }
          }
          if (!approved) {
            step2.textContent = `⚠ [2/3] YCBS ${requestCode} chưa tự duyệt sau ${MAX_POLL} lần (~${MAX_POLL*3}s) — tự duyệt sẽ hoàn tất trên SM portal`;
            step2.classList.add('is-error');
            bookedPhones = allSubmittedPhones;
          }

          // ── Bước 3: Reload danh sách SĐT + auto-select số vừa book ──────
          addL(`✓ [3/3] Đầu số đã đăng ký: ${bookedPhones.join(', ')}`);
          smApprovedPhones = bookedPhones;
          renderApprovedPhoneList(bookedPhones);
          // Đánh dấu các số vừa book để auto-select sau khi searchPhones reload
          bookedPhones.forEach(pn => smPendingAutoSelect.add(pn));
          // Nếu book VBN → switch platform sang Voice Brandname rồi reload
          // để hiện toàn bộ số VBN đã book của KH (không chỉ số vừa book)
          const hasVbn = items.some(i => i.isVoiceBrandName);
          if (hasVbn) {
            platformSelect.value = '2'; // silent — không trigger change event
          }
          // Reload phone list từ API (lấy đúng platform) + tự tick số vừa book
          await searchPhones();
          phoneStatus.textContent = `✓ Số vừa đăng ký: ${bookedPhones.join(', ')} (đã tự chọn)`;

        } catch (err) {
          step1.textContent = '✗ Đăng ký thất bại: ' + (err.message || err);
          step1.classList.add('is-error');
        } finally {
          bookSmPhoneButton.disabled = false;
        }
      },
    }, 'Đăng ký số đã chọn');

    const autoBookPhoneButton = UI.h('button', {
      type: 'button', class: 'btn-secondary',
      style: 'padding:5px 14px;font-size:12px;width:auto;background:#7c3aed;color:#fff;border:none;border-radius:5px;font-weight:600;',
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        const taxCode = taxIdInput.value.trim();
        const wardId = wardSelect.value;
        if (!saleEmail || !taxCode || !wardId) { UI.toast('error', 'Cần Sale, MST, Phường/Xã'); return; }
        const customerNameVal = smCustomerNameInput.value.trim() || smBookCustomerName;
        if (!customerNameVal) { UI.toast('error', 'Điền Tên khách hàng'); return; }
        autoBookPhoneButton.disabled = true;
        smBookStatus.innerHTML = '';
        const addL = (txt, isErr = false) => { const l = UI.h('div', { class: 'autoflow-line' + (isErr ? ' is-error' : '') }, txt); smBookStatus.appendChild(l); return l; };
        const step = addL('⏳ Auto-search + book số Bình thường…');
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          const wardName = wardSelect.selectedOptions[0] ? wardSelect.selectedOptions[0].textContent : '';
          const resp = await api.generate('ivoice.sm-auto-book-phone', {
            smToken, taxCode, customerName: customerNameVal,
            cityId: Number(locationSelect.value) || 8, wardId: String(wardId), wardName,
            street: locationNumberInput.value.trim() || '1 Nguyễn Trãi', saleEmail,
            saleId: Number(smSaleIdInput.value) || 1000772803,
            departmentId: Number(smDeptIdInput.value) || 6596,
            divisionCode: smDivCodeInput.value.trim() || 'FTIDCSMN',
          });
          const d = resp.result.data;
          if (d.success === false) { step.textContent = '✗ ' + (d.error || 'Không book được số'); step.classList.add('is-error'); }
          else {
            const phones = d.phoneNumbers || [];
            step.textContent = `✓ YCBS: ${d.requestCode} · Số: ${phones.join(', ')}`;
            smApprovedPhones = phones; renderApprovedPhoneList(phones);
          }
        } catch (err) { step.textContent = '✗ ' + (err.message || err); step.classList.add('is-error'); }
        finally { autoBookPhoneButton.disabled = false; }
      },
    }, 'Auto-book');

    // ── Voice BrandName panel cho Điện thoại cố định ─────────────────────────
    // callDirectionId captured live từ 2 curl booking-requests thực 2026-12-15:
    //   1=VinaPhone, 2=Viettel, 7=Vietnamobile, 10=I-Telecom,
    //   18=Wintel, 19=GTEL, 21=MobiFone
    // Booking VBN có thể gửi NHIỀU callDirections cùng lúc (array).
    const PHONE_VBN_DIRS = [
      { id: 1, name: 'VinaPhone' }, { id: 2, name: 'Viettel' },
      { id: 7, name: 'Vietnamobile' }, { id: 10, name: 'I-Telecom' },
      { id: 18, name: 'Wintel' }, { id: 19, name: 'GTEL' },
      { id: 21, name: 'MobiFone' },
    ];

    // Checkbox group để chọn nhiều hướng gọi
    const smBnDirBox = UI.h('div', {
      style: 'display:flex;flex-wrap:wrap;gap:6px 12px;padding:6px 0;',
    });
    const smBnDirChecks = {}; // id → checkbox element
    PHONE_VBN_DIRS.forEach(d => {
      const cb = UI.h('input', { type: 'checkbox', value: String(d.id) });
      smBnDirChecks[d.id] = cb;
      smBnDirBox.appendChild(UI.h('label', { style: 'display:flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;' }, cb, d.name));
    });
    // Mặc định tick Viettel
    smBnDirChecks[2].checked = true;

    function getCheckedCallDirs() {
      return PHONE_VBN_DIRS
        .filter(d => smBnDirChecks[d.id]?.checked)
        .map(d => ({ callDirectionId: d.id, callDirectionName: d.name }));
    }

    // BrandName dropdown — load từ API ivoice.sm-get-brand-names
    const smBnSelect = UI.h('select', { class: 'app-select', style: 'min-width:200px;' },
      UI.h('option', { value: '' }, '— Chọn BrandName (bấm Tải) —'));
    const smBnLoadBtn = UI.h('button', {
      type: 'button', class: 'btn-secondary',
      style: 'padding:4px 10px;font-size:12px;width:auto;background:#374151;color:#e5e7eb;border:none;border-radius:4px;cursor:pointer;white-space:nowrap;',
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        if (!saleEmail) { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
        smBnLoadBtn.disabled = true;
        smBnLoadBtn.textContent = '⏳ Đang tải…';
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          const resp = await api.generate('ivoice.sm-get-brand-names', { smToken });
          const allBrands = resp.result.data.brandNames || [];
          // Chỉ giữ brand còn hạn sử dụng: toDate >= hôm nay hoặc không có toDate
          const now = Date.now();
          const brands = allBrands.filter(b => {
            if (!b.toDate) return true;
            return new Date(b.toDate).getTime() >= now;
          });
          smBnSelect.innerHTML = '';
          if (brands.length === 0) {
            smBnSelect.appendChild(UI.h('option', { value: '' }, '— Không có BrandName còn hạn —'));
          } else {
            smBnSelect.appendChild(UI.h('option', { value: '' }, `— Chọn BrandName (${brands.length}/${allBrands.length} còn hạn) —`));
            brands.forEach(b => {
              const id = b.id ?? b.brandNameId ?? b.brandId ?? '';
              const name = b.name ?? b.brandName ?? b.brandNameCode ?? String(id);
              const opt = UI.h('option', { value: String(id) }, name + ' (id=' + id + ')');
              smBnSelect.appendChild(opt);
              // Parse networkProvider → callDirs để auto-tick khi chọn brand
              let callDirs = Array.isArray(b.callDirections) ? b.callDirections : null;
              if (!callDirs && b.networkProvider) {
                try {
                  const providers = JSON.parse(b.networkProvider);
                  if (Array.isArray(providers) && providers.length > 0) {
                    callDirs = providers.map(p => ({ callDirectionId: p.Id, callDirectionName: p.Name }));
                  }
                } catch (_) {}
              }
              opt._callDirs = callDirs;
            });
          }
          smBnLoadBtn.textContent = `✓ Đã tải (${brands.length}/${allBrands.length})`;
        } catch (e) {
          smBnLoadBtn.textContent = '✗ Lỗi';
          UI.toast('error', 'Tải BrandName thất bại: ' + (e.message || e));
        } finally {
          smBnLoadBtn.disabled = false;
        }
      },
    }, 'Tải BrandName');

    // Khi chọn BrandName → auto-tick checkbox theo networkProvider của brand
    smBnSelect.addEventListener('change', () => {
      const opt = smBnSelect.selectedOptions[0];
      if (opt?._callDirs?.length) {
        const supportedIds = new Set(opt._callDirs.map(cd => cd.callDirectionId ?? cd.id));
        Object.entries(smBnDirChecks).forEach(([id, cb]) => {
          cb.checked = supportedIds.has(Number(id));
        });
      }
    });

    const smBnPanel = UI.h('div', {
      style: 'display:none;margin:6px 0;padding:8px 10px;border:1px solid #d97706;border-radius:6px;background:rgba(217,119,6,0.08);',
    },
      UI.h('div', { class: 'field-label', style: 'margin-bottom:6px;' },
        UI.h('span', { class: 'lbl', style: 'color:#f59e0b;' }, 'Cấu hình Voice BrandName'),
        UI.h('span', { class: 'hint', style: 'font-size:11px;' }, 'áp dụng cho tất cả số đã tick VBN')),
      UI.h('div', { style: 'display:grid;grid-template-columns:1fr auto 1fr;gap:8px;align-items:start;' },
        field('Hướng gọi (chọn nhiều)', smBnDirBox, '1=VinaPhone,2=Viettel,7=VMob,10=I-Tel,18=Wintel,19=GTEL,21=Mobi'),
        smBnLoadBtn,
        field('BrandName', smBnSelect, 'Bấm "Tải BrandName" để load từ SM API')));

    function updateSmBnPanel() {
      const anyBn = [...smSelectedPhones.values()].some(i => i.isVoiceBrandName);
      smBnPanel.style.display = anyBn ? 'block' : 'none';
    }

    async function searchPhones() {
      const saleEmail = currentSaleEmail();
      const taxId = taxIdInput.value.trim();
      if (!saleEmail || !taxId) return;
      phoneStatus.textContent = 'Đang tìm số điện thoại…';
      phoneStatus.classList.remove('is-error');
      try {
        const { cookieHeader } = await getCachedOrFreshIvoiceSession(saleEmail);
        const resp = await api.generate('ivoice.get-phone-booked', {
          cookieHeader, locationId: locationSelect.value, taxId, voiceBrandName: platformSelect.value,
        });
        availablePhones = resp.result.data.phones || [];
        selectedPhoneIds.clear();
        // Auto-select các số vừa book (nếu có) sau khi reload
        if (smPendingAutoSelect.size > 0) {
          availablePhones.forEach(r => {
            const pn = r.phoneNumber || r.phoneNumbers?.[0] || '';
            if (smPendingAutoSelect.has(pn)) selectedPhoneIds.add(r.id);
          });
          smPendingAutoSelect.clear();
        }
        renderPhoneList();
        phoneStatus.textContent = `✓ Tìm thấy ${availablePhones.length} số điện thoại`;
      } catch (err) {
        phoneStatus.textContent = '✗ Tìm số điện thoại lỗi: ' + (err.message || err);
        phoneStatus.classList.add('is-error');
      }
    }
    locationSelect.addEventListener('change', searchPhones);
    platformSelect.addEventListener('change', searchPhones);

    function renderPhoneList() {
      phoneListBody.innerHTML = '';
      if (availablePhones.length === 0) {
        phoneListBody.appendChild(UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' },
          'Không có số nào khả dụng cho Tỉnh thành/Nền tảng đã chọn.'));
        return;
      }
      availablePhones.forEach((row) => {
        const id = row.id;
        const checkbox = UI.h('input', {
          type: 'checkbox',
          onchange: (e) => { if (e.target.checked) selectedPhoneIds.add(id); else selectedPhoneIds.delete(id); },
        });
        const priceText = (row.subcriberCharge != null) ? `${row.subcriberCharge.toLocaleString('vi-VN')}đ/tháng` : '';
        phoneListBody.appendChild(UI.h('label', { class: 'd-flex align-items-center gap-2', style: 'padding: 3px 0;' },
          checkbox,
          UI.h('span', { class: 'mono' }, row.phoneNumber || '(?)'),
          UI.h('span', { class: 'hint' }, priceText)));
      });
    }

    // ----- Bước 2/3 (BMS) — ListMember vẫn để JSON thô (RefibbmembersId chưa
    // rõ nguồn lấy tự động, không có picker) -----
    function defaultListMemberJson() {
      return JSON.stringify([{
        Name: currentSaleEmail() ? currentSaleEmail().split('@')[0] : 'thitlh', Position: 1, ContractRate: 100,
        RefibbmembersId: '1000772803', OpportunityId: opportunityCodeInput.value.trim() || 'CH00085412',
      }], null, 2);
    }
    const listMemberJsonInput = UI.h('textarea', {
      class: 'app-input', rows: 4, style: 'font-family: monospace; font-size: 12px;',
      value: defaultListMemberJson(),
    });
    // ❌ Bug thật 2026-09-07: giá trị trên chỉ tính 1 LẦN lúc mount (Mã cơ
    // hội lúc đó còn trống → luôn fallback về "CH00085412" hardcode) —
    // KHÔNG tự cập nhật khi người dùng gõ Mã cơ hội thật sau đó, dẫn tới
    // `ListMember[].OpportunityId` LỆCH với `OpportunityId` top-level của
    // jsonData (VD gửi CH00085443 nhưng ListMember vẫn ghi CH00085412) —
    // server coi là dữ liệu không nhất quán, từ chối với message chung
    // chung "không có quyền/đã hoàn thành". Fix: tự refresh lại mỗi khi
    // Mã cơ hội/Tài khoản Sale đổi, TRỪ KHI người dùng đã tự tay sửa ô
    // này (tránh ghi đè chỉnh sửa thật, ví dụ RefibbmembersId đúng).
    let listMemberEditedByUser = false;
    listMemberJsonInput.addEventListener('input', () => { listMemberEditedByUser = true; });
    function refreshListMemberDefault() {
      if (!listMemberEditedByUser) listMemberJsonInput.value = defaultListMemberJson();
    }

    // ----- Liên hệ thu cước (ListBillingContact) — real form rows, thay
    // JSON thô, khớp đúng modal "Thêm liên hệ thu cước" đã thao tác thật
    // trên legacy BMS 2026-09-07. Rỗng mặc định (giống UI thật "Không có
    // dữ liệu!" cho tới khi bấm "+ Thêm") — bắt buộc >= 1 dòng khi submit.
    const billingContacts = [];
    const billingListBody = UI.h('div', null,
      UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' }, 'Chưa có liên hệ thu cước nào — bấm "+ Thêm" bên dưới.'));
    function renderBillingEmpty() {
      if (billingContacts.length === 0) {
        billingListBody.innerHTML = '';
        billingListBody.appendChild(UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' }, 'Chưa có liên hệ thu cước nào — bấm "+ Thêm" bên dưới.'));
      }
    }
    function addBillingRow() {
      if (billingContacts.length === 0) billingListBody.innerHTML = '';
      const name = randVnName();
      const nameInput = UI.h('input', { class: 'app-input', type: 'text', value: name });
      const phoneInput = UI.h('input', { class: 'app-input', type: 'text', value: randVnPhone() });
      const emailInput = UI.h('input', { class: 'app-input', type: 'email', value: randEmail(name) });
      const addressInput = UI.h('input', { class: 'app-input', type: 'text', value: randHouseNumber() });
      const wardSel = UI.h('select', { class: 'app-select' }, ...buildWardOptions());
      const rowEl = UI.h('div', { class: 'field-grid-3', style: 'align-items: end; margin-bottom: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--ink-700);' },
        field('Người liên hệ', nameInput),
        field('SĐT', phoneInput),
        field('Email', emailInput),
        field('Số nhà, tên đường', addressInput),
        field('Phường/Xã', wardSel, 'theo Vùng miền hiện tại'),
        UI.h('button', {
          type: 'button', class: 'btn-generate', style: 'padding: 6px 14px; font-size: 12px; width: auto;',
          onclick: () => {
            rowEl.remove();
            const idx = billingContacts.indexOf(entry);
            if (idx >= 0) billingContacts.splice(idx, 1);
            renderBillingEmpty();
          },
        }, 'Xoá'));
      const entry = { nameInput, phoneInput, emailInput, addressInput, wardSel, rowEl };
      billingContacts.push(entry);
      billingListBody.appendChild(rowEl);
    }
    const addBillingButton = UI.h('button', {
      type: 'button', class: 'btn-generate', style: 'padding: 6px 14px; font-size: 12px; width: auto; margin-top: 6px;',
      onclick: () => addBillingRow(),
    }, '+ Thêm liên hệ thu cước');

    // ----- Liên hệ kỹ thuật (TechRegistrations) — real form rows, đơn
    // giản hơn (không có địa chỉ). -----
    const techContacts = [];
    const techListBody = UI.h('div', null,
      UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' }, 'Chưa có liên hệ kỹ thuật nào — bấm "+ Thêm" bên dưới.'));
    function renderTechEmpty() {
      if (techContacts.length === 0) {
        techListBody.innerHTML = '';
        techListBody.appendChild(UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' }, 'Chưa có liên hệ kỹ thuật nào — bấm "+ Thêm" bên dưới.'));
      }
    }
    function addTechRow() {
      if (techContacts.length === 0) techListBody.innerHTML = '';
      const name = randVnName();
      const nameInput = UI.h('input', { class: 'app-input', type: 'text', value: name });
      const phoneInput = UI.h('input', { class: 'app-input', type: 'text', value: randVnPhone() });
      const emailInput = UI.h('input', { class: 'app-input', type: 'email', value: randEmail(name) });
      const rowEl = UI.h('div', { class: 'field-grid-3', style: 'align-items: end; margin-bottom: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--ink-700);' },
        field('Người liên hệ', nameInput),
        field('SĐT', phoneInput),
        field('Email', emailInput),
        UI.h('button', {
          type: 'button', class: 'btn-generate', style: 'padding: 6px 14px; font-size: 12px; width: auto;',
          onclick: () => {
            rowEl.remove();
            const idx = techContacts.indexOf(entry);
            if (idx >= 0) techContacts.splice(idx, 1);
            renderTechEmpty();
          },
        }, 'Xoá'));
      const entry = { nameInput, phoneInput, emailInput, rowEl };
      techContacts.push(entry);
      techListBody.appendChild(rowEl);
    }
    const addTechButton = UI.h('button', {
      type: 'button', class: 'btn-generate', style: 'padding: 6px 14px; font-size: 12px; width: auto; margin-top: 6px;',
      onclick: () => addTechRow(),
    }, '+ Thêm liên hệ kỹ thuật');

    // Pre-fill 1 random row cho mỗi section ngay khi mount
    addBillingRow();
    addTechRow();

    // ----- Duyệt BGĐ + CM tự động sau khi Tạo (user request 2026-09-07:
    // "thêm bước BGĐ duyệt và cm duyệt vô luôn khi người dùng tick đi") —
    // tick mới chạy, mặc định TẮT vì đây là hành động phê duyệt thật, có
    // tác động ngoài (đẩy hợp đồng/PL thật). Tái dùng ĐÚNG chain đã chạy ở
    // card "Duyệt HĐ/PL (BMS + CM)" (registration.lookup → approve-bms →
    // approve-cm) — registration.lookup's `regCode` param tự fallback
    // sang match opportunityId khi chưa có Mã YC thật (đăng ký vừa tạo),
    // nên dùng thẳng opportunityCode làm keyword tra cứu, không cần chờ
    // response Tạo trả về Mã YC (chưa quan sát được response thành công
    // thật của InsertRegistration để biết field đó tên gì).
    const autoApproveCheckbox = UI.h('input', { type: 'checkbox', checked: true });
    const bmsAdminInput = UI.h('input', { class: 'app-input', type: 'text', value: 'truongnv64', style: 'max-width: 180px; display: inline-block;' });
    const bgdApproverInput = UI.h('input', { class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width: 180px; display: inline-block;', placeholder: 'để trống → lấy từ server' });
    const cmApproverInput = UI.h('input', { class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width: 180px; display: inline-block;' });
    const deployResultPhone = UI.h('select', { class: 'app-input', style: 'max-width:180px;display:inline-block;' },
      UI.h('option', { value: '' }, '--- Không tự động ---'),
      UI.h('option', { value: '1', selected: true }, 'Thành công'),
      UI.h('option', { value: '2' }, 'Thất bại')
    );
    const deployUserPhone = UI.h('input', {
      class: 'app-input', type: 'text', value: 'duyvm4', style: 'max-width: 180px; display: inline-block;',
    });

    const status = UI.h('div', { class: 'autoflow-status' });
    const addLine = () => {
      const line = UI.h('div', { class: 'autoflow-line' }, '');
      status.appendChild(line);
      return line;
    };

    async function runAutoApprove(opportunityCode) {
      const lookupLine = addLine();
      lookupLine.textContent = `⏳ Đang tra Mã YC cho ${opportunityCode}…`;
      let opportunityId, bgdUsername;
      try {
        const { token } = await getCachedOrFreshToken(HDPL_LOOKUP_EMAIL);
        const resp = await api.generate('registration.lookup', { bearerToken: token, regCode: opportunityCode });
        const d = resp.result.data;
        opportunityId = d.opportunityId;
        bgdUsername = bgdApproverInput.value.trim() || d.bgdUsername;
        lookupLine.textContent = `✓ Tìm thấy ${opportunityId} — BGĐ phụ trách: ${bgdUsername}` + (bgdApproverInput.value.trim() ? ' (override)' : '') + (d.alreadyApproved ? ' (đã duyệt BMS từ trước)' : '');
      } catch (err) {
        lookupLine.textContent = '✗ Tra Mã YC lỗi: ' + (err.message || err);
        lookupLine.classList.add('is-error');
        return;
      }

      const bgdEmail = toLoginEmail(bgdUsername);
      const bmsLine = addLine();
      bmsLine.textContent = `⏳ Đăng nhập BGĐ (${bgdEmail})…`;
      let bgdToken;
      try {
        const { token, cached } = await getCachedOrFreshToken(bgdEmail);
        bgdToken = token;
        bmsLine.textContent = cached ? `✓ Dùng lại token BGĐ (${bgdEmail}, còn hạn)` : `✓ Đăng nhập BGĐ thành công (${bgdEmail})`;
      } catch (err) {
        bmsLine.textContent = '✗ Đăng nhập BGĐ lỗi: ' + (err.message || err);
        bmsLine.classList.add('is-error');
        return;
      }

      let regCodes = [];
      const approveLine = addLine();
      approveLine.textContent = '⏳ Đang duyệt HĐ/PL bên BMS…';
      try {
        const resp = await api.generate('registration.approve-bms', { bearerToken: bgdToken, opportunityId });
        regCodes = resp.result.data.regCodes || [];
        approveLine.textContent = `✓ BMS duyệt xong (${resp.result.data.registrations.length} registration) — CMR: ${regCodes.join(', ')}`;
      } catch (err) {
        approveLine.textContent = '✗ Duyệt BMS lỗi: ' + (err.message || err);
        approveLine.classList.add('is-error');
        return;
      }

      if (regCodes.length === 0) {
        const line = addLine();
        line.textContent = '⚠ Không tìm được Mã YC (CMR code) nào — dừng ở đây';
        line.classList.add('is-error');
        return;
      }

      // Phone registration CÓ trong new-CM (CMR code từ approve-bms).
      // Dùng new-CM (voice1800.cm-execute) với CMR code — confirmed live 2026-10-06.
      const cmEmail = toLoginEmail(cmApproverInput.value.trim());
      const cmLoginLine = addLine();
      cmLoginLine.textContent = `⏳ Lấy new-CM token (${cmEmail})…`;
      let cmToken;
      try {
        const { token, cached } = await getCachedOrFreshNewCmToken(cmEmail);
        cmToken = token;
        cmLoginLine.textContent = cached ? `✓ Dùng lại new-CM token (${cmEmail}, còn hạn)` : `✓ new-CM token OK (${cmEmail})`;
      } catch (err) {
        cmLoginLine.textContent = '✗ Lấy new-CM token lỗi: ' + (err.message || err);
        cmLoginLine.classList.add('is-error');
        return;
      }

      const deployResultPhoneVal = deployResultPhone.value;
      const deployUserPhoneEmail = toLoginEmail(deployUserPhone.value.trim());
      for (const regCode of regCodes) {
        const line = addLine();
        line.textContent = `⏳ new-CM thực hiện YCHD ${regCode} (${cmEmail})…`;
        let contractNo = '';
        try {
          const resp = await api.generate('voice1800.cm-execute', { cmToken, regCode });
          const d = resp.result.data;
          contractNo = d.contractNo || '';
          line.textContent = d.skipped
            ? `✓ ${regCode} new-CM đã xong từ trước (HĐ ${contractNo || '?'})`
            : `✓ ${regCode} new-CM xong — HĐ ${contractNo || '?'}`;
        } catch (err) {
          line.textContent = `✗ new-CM lỗi cho ${regCode}: ` + (err.message || err);
          line.classList.add('is-error');
          continue;
        }

        if (deployResultPhoneVal && contractNo) {
          const deployLine = addLine();
          deployLine.textContent = `⏳ Tìm phiếu triển khai cho HĐ ${contractNo}…`;
          try {
            const { token: smTok } = await getCachedOrFreshSmToken(deployUserPhoneEmail);
            const found = await findDeployForContract(smTok, contractNo, deployLine);
            if (!found) { deployLine.textContent = `⚠ Chưa thấy phiếu triển khai cho HĐ ${contractNo} sau 30s — SM có thể chưa tạo phiếu, thử lại thủ công`; continue; }
            deployLine.textContent = `⏳ Triển khai ${found.phoneNumber} (regId=${found.regId})…`;
            const dResp = await api.generate('ivoice.deploy.complete', {
              smToken: smTok, regId: found.regId, registrationType: found.registrationType || 1,
              deployUser: deployUserPhone.value.trim(), deployType: parseInt(deployResultPhoneVal),
            });
            const dd = dResp.result.data;
            deployLine.textContent = `✓ Triển khai ${found.phoneNumber} ${deployResultPhoneVal==='1'?'Thành công':'Thất bại'} — JobID: ${dd.jobId||'?'}`;
            if (deployResultPhoneVal === '1') {
              const w = addLine(); w.textContent = `⚠ Vào menu Lịch sử cấu hình kiểm tra lại job ${dd.jobId||''}`;
              w.style.color = '#faad14';
            }
          } catch (err) {
            const el = addLine(); el.textContent = `✗ Triển khai lỗi: ${err.message||err}`; el.classList.add('is-error');
          }
        }
      }
    }

    function parseJsonArrayField(name, input, line) {
      const raw = input.value.trim();
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) throw new Error('không phải array');
        return raw;
      } catch (err) {
        line.textContent = `✗ ${name} không phải JSON array hợp lệ: ` + (err.message || err);
        line.classList.add('is-error');
        return null;
      }
    }

    // Slots + shared sections cho các DOM element dùng chung giữa phoneFormBody
    // và form1800Body. Vì 1 DOM node chỉ có 1 parent, cả 2 form không thể giữ
    // cùng element cùng lúc — sharedXxxSection được move vào slot của form đang
    // active bởi renderBodyForType() mỗi khi chuyển loại dịch vụ.
    const phoneContractSlot  = UI.h('div', { style: 'display:contents' });
    const v1800ContractSlot  = UI.h('div', { style: 'display:contents' });
    const phoneDeploySlot    = UI.h('div', { style: 'display:contents' });
    const v1800DeploySlot    = UI.h('div', { style: 'display:contents' });

    const sharedContractSection = UI.h('div', { style: 'display:contents' },
      field('Phân loại hợp đồng (TypeContract)', typeContractCategoryInput),
      field('Vùng miền / Tỉnh thành', locationSelect, '8 = HCM, 4 = HN — dùng chung cho cả 2 bước'),
      field('Hạn mức công nợ (ngày)', limitCreditDayInput),
      field('Cước trả một lần', feeContractInput),
      field('Cước tháng', monthlyFeeContractInput),
      field('Kỳ hạn thanh toán (tháng)', dateContractMonthInput));

    const sharedDeploySection = UI.h('div', { style: 'display:contents' },
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Phường/Xã')),
        wardSelect,
        UI.h('div', { style: 'margin-top: 6px;' }, loadWardsButton, ' ', wardStatus)),
      field('Số nhà, tên đường', locationNumberInput),
      field('Người liên hệ', contactNameInput),
      field('Điện thoại liên hệ', contactPhoneInput),
      field('Email liên hệ', contactEmailInput),
      field('Ngày hẹn triển khai', deployDateInput));

    const phoneFormBody = UI.h('div', { class: 'gen-body' },
      ...(() => {
        const col = (title, ...kids) => {
          const body = UI.h('div', { style: 'display:none' }, ...kids);
          const arrow = UI.h('span', {}, '▸');
          const head = UI.h('div', { style: 'cursor:pointer;user-select:none;display:flex;align-items:center;gap:8px;margin-top:12px;font-size:11px;color:var(--ink-400,#888);letter-spacing:.05em;font-weight:600;text-transform:uppercase;' }, arrow, title);
          head.addEventListener('click', () => { const o = body.style.display === 'none'; body.style.display = o ? '' : 'none'; arrow.textContent = o ? '▾' : '▸'; });
          return [head, body];
        };
        return [
          ...col('Thông tin hợp đồng',
            UI.h('div', { class: 'field-grid-3' },
              phoneContractSlot,
              field('Hình thức thanh toán', paymentMethodInput),
              field('Giá trị HĐ/PL', contractValueInput)),
            UI.h('div', { class: 'field-grid' },
              field('Ghi chú', notesInput),
              field('Mô tả', descriptionInput))),
          ...col('Thông tin triển khai',
            UI.h('div', { class: 'field-grid-3' },
              phoneDeploySlot,
              field('Auto Call', autoCallSelect),
              field('IP kết nối', ipMainInput))),
        ];
      })(),
      field('Nền tảng', platformSelect, 'đổi lại sẽ search số điện thoại theo nền tảng đó'),
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Số điện thoại'), phoneStatus),
        UI.h('div', { style: 'margin-top: 8px;' }, phoneListBody)),
      UI.h('div', { class: 'd-block', style: 'border:1px solid var(--ink-700);border-radius:8px;padding:12px;margin-top:8px;' },
        UI.h('div', { class: 'field-label', style: 'margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;' },
          UI.h('span', { class: 'lbl' }, 'Đăng ký số điện thoại (SM v2)'),
          UI.h('span', { class: 'hint' }, '— tạo YCBS trực tiếp trên SM portal')),
        UI.h('div', { class: 'd-flex align-items-center gap-2', style: 'flex-wrap:wrap;margin-bottom:8px;' },
          UI.h('span', { class: 'hint' }, 'Tên KH:'), smCustomerNameInput),
        UI.h('div', { class: 'd-flex align-items-center gap-2', style: 'flex-wrap:wrap;margin-bottom:6px;' },
          smBookPrefixInput, loadSmPhonesButton,
          UI.h('span', { class: 'hint', style: 'margin-left:6px;' }, '—'), autoBookPhoneButton),
        smBookPaginationBar,
        UI.h('div', { style: 'max-height:320px;overflow-y:auto;border:1px solid var(--ink-700);border-radius:4px;padding:6px 10px;margin:6px 0 8px;' }, smBookPhoneListBody),
        smBnPanel,
        UI.h('div', { style: 'margin-bottom:8px;' }, bookSmPhoneButton),
        smApprovedPhoneListBody,
        smApprovedStatus,
        UI.h('details', { style: 'font-size:12px;margin-top:6px;' },
          UI.h('summary', { style: 'color:var(--ink-300);cursor:pointer;user-select:none;' }, 'Tham số SM (Sale ID / Dept / Division)'),
          UI.h('div', { class: 'd-flex align-items-center gap-2', style: 'margin-top:6px;flex-wrap:wrap;' },
            UI.h('span', { class: 'hint' }, 'Sale ID:'), smSaleIdInput,
            UI.h('span', { class: 'hint' }, 'Dept ID:'), smDeptIdInput,
            UI.h('span', { class: 'hint' }, 'Division:'), smDivCodeInput)),
        smBookStatus),
      ...(() => {
        const col2 = (title, ...kids) => {
          const body = UI.h('div', { style: 'display:none' }, ...kids);
          const arrow = UI.h('span', {}, '▸');
          const head = UI.h('div', { style: 'cursor:pointer;user-select:none;display:flex;align-items:center;gap:8px;margin-top:12px;font-size:11px;color:var(--ink-400,#888);letter-spacing:.05em;font-weight:600;text-transform:uppercase;' }, arrow, title);
          head.addEventListener('click', () => { const o = body.style.display === 'none'; body.style.display = o ? '' : 'none'; arrow.textContent = o ? '▾' : '▸'; });
          return [head, body];
        };
        return [
          ...col2('ListMember (JSON)', field('ListMember (JSON)', listMemberJsonInput, 'RefibbmembersId chưa rõ nguồn lấy — sửa tay theo Sale thật')),
          ...col2('Liên hệ thu cước',
            UI.h('div', { style: 'margin-top:6px;' }, billingListBody, addBillingButton)),
          ...col2('Liên hệ kỹ thuật',
            UI.h('div', { style: 'margin-top:6px;' }, techListBody, addTechButton)),
        ];
      })(),
      UI.h('label', { class: 'd-flex align-items-center gap-2', style: 'padding: 10px 0; border-top: 1px solid var(--ink-700); margin-top: 6px;' },
        autoApproveCheckbox,
        UI.h('span', { class: 'lbl' }, 'Tự động BGĐ duyệt + DEM/CM ghi nhận sau khi tạo (hành động thật, mặc định tắt)')),
      UI.h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:4px 0 0;' },
        field('BMS LEGACY (TẠO)', bmsAdminInput),
        field('BGĐ DUYỆT', bgdApproverInput),
        field('DEM/CM GHI NHẬN', cmApproverInput),
        UI.h('div'),
        field('KẾT QUẢ TRIỂN KHAI', deployResultPhone, 'Không tự động = chỉ tạo YCHD; Thành công = full cấu hình; Thất bại = cấu hình lỗi'),
        field('NGƯỜI THỰC HIỆN TRIỂN KHAI', deployUserPhone)
      ),
      status);

    const unsupportedBody = UI.h('div', { class: 'gen-body' },
      UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300);' },
        'Chưa hỗ trợ — chưa capture được payload cho loại dịch vụ này. Cần 1 lần "Copy as cURL" thật khi bấm Lưu trên UI (giống cách làm với Điện thoại cố định) để build tiếp.'));

    // ── 1800 form ─────────────────────────────────────────────────────────────
    const serviceId1800Input = UI.h('input', { class: 'app-input', type: 'number', value: '0',
      placeholder: 'tự động lấy sau khi điền Mã cơ hội' });

    // Auto-fetch serviceId từ GET /registration/{id} sau CH lookup
    async function fetchServiceId1800(saleEmail, registrationId) {
      try {
        const { token } = await getCachedOrFreshToken(saleEmail);
        const resp = await api.proxy('registration/' + registrationId, token);
        const sid = resp?.data?.serviceId;
        if (sid) { serviceId1800Input.value = String(sid); }
      } catch (_) { /* silent */ }
    }

    // Đầu số 1800
    let phoneSection1800LabelEl = UI.h('span', { class: 'lbl' }, 'Đầu số 1800');
    let available1800Phones = [];
    let selected1800Phones = []; // array of { phoneNumber, subcriberCharge, bookingRequestId }
    let book1800AvailPhones = []; // phones from sm-search-phone for YCBS booking
    let book1800ShowBn = false; // set khi load — true chỉ với Điện thoại cố định (value='phone')
    const book1800SelectedPhones = new Map(); // key=phoneNumber, value=item for sm-book-phone
    let lastBook1800RequestId = 0; // requestId từ lần book gần nhất (để re-poll)
    let lastBook1800RequestCode = '';
    let book1800Page = 1;
    let book1800TotalPages = 1;
    let book1800Total = 0;
    let book1800PageSize = 25;
    const book1800SectionLabel = UI.h('span', null, 'Đặt chỗ số 1800 (YCBS)');
    const book1800Status = UI.h('div', { class: 'gen-log', style: 'margin-top:4px;' });
    const book1800ApprovedBody = UI.h('div', { style: 'display:none' });
    const book1800PhoneListBody = UI.h('div', {});
    const book1800PaginationBar = UI.h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:6px;font-size:12px;' });
    let book1800PrefixDebounce = null;
    const book1800PrefixInput = UI.h('input', { class: 'app-input', type: 'text',
      placeholder: 'Lọc số (vd: 18001...) — để trống = tất cả', style: 'flex:1;display:inline-block;' });
    book1800PrefixInput.addEventListener('input', () => {
      clearTimeout(book1800PrefixDebounce);
      book1800PrefixDebounce = setTimeout(() => { book1800Page = 1; loadBook1800Phones(); }, 500);
    });
    book1800PrefixInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { clearTimeout(book1800PrefixDebounce); book1800Page = 1; loadBook1800Phones(); }
    });
    const phone1800ListBody = UI.h('div', { class: 'phone-list-body' },
      UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' },
        'Bấm "Tải đầu số" để xem danh sách đầu số khả dụng.'));
    const phone1800Status = UI.h('span', { class: 'hint' }, '');

    function renderPhone1800List() {
      phone1800ListBody.innerHTML = '';
      if (available1800Phones.length === 0) {
        phone1800ListBody.appendChild(UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' },
          `Không tìm thấy số ${currentServiceMeta()?.label || '1800'} nào khả dụng.`));
        return;
      }
      available1800Phones.forEach((row) => {
        const isChecked = selected1800Phones.some(p => p.phoneNumber === row.phoneNumber);
        const cb = UI.h('input', { type: 'checkbox', checked: isChecked });
        cb.addEventListener('change', () => {
          if (cb.checked) {
            if (!selected1800Phones.some(p => p.phoneNumber === row.phoneNumber))
              selected1800Phones.push({ phoneNumber: row.phoneNumber, subcriberCharge: row.subcriberCharge || 0, bookingRequestId: row.bookingRequestId || 0 });
          } else {
            selected1800Phones = selected1800Phones.filter(p => p.phoneNumber !== row.phoneNumber);
          }
        });
        const priceText = row.subcriberCharge != null
          ? `${Number(row.subcriberCharge).toLocaleString('vi-VN')}đ/tháng` : '';
        phone1800ListBody.appendChild(UI.h('label', {
          class: 'd-flex align-items-center gap-2', style: 'padding: 3px 0; cursor: pointer;',
        }, cb,
          UI.h('span', { class: 'mono' }, row.phoneNumber || '(?)'),
          UI.h('span', { class: 'hint' }, priceText)));
      });
      // Mặc định tick tất cả nếu chưa có lựa chọn
      if (selected1800Phones.length === 0 && available1800Phones.length > 0) {
        selected1800Phones = available1800Phones.map(r => ({ phoneNumber: r.phoneNumber, subcriberCharge: r.subcriberCharge || 0, bookingRequestId: r.bookingRequestId || 0 }));
        [...phone1800ListBody.querySelectorAll('input[type=checkbox]')].forEach(c => { c.checked = true; });
      }
    }

    function renderBook1800ApprovedList(phones) {
      book1800ApprovedBody.innerHTML = '';
      if (!phones || phones.length === 0) {
        book1800ApprovedBody.style.display = 'none';
        return;
      }
      book1800ApprovedBody.style.display = '';
      const svcLabel = currentServiceMeta()?.label || '1800';

      const reloadBtn = UI.h('button', {
        type: 'button', class: 'btn-secondary',
        style: 'padding:3px 10px;font-size:11px;width:auto;',
        onclick: async () => {
          const saleEmail = currentSaleEmail();
          const taxId = taxIdInput.value.trim();
          if (!saleEmail || !taxId) { UI.toast('error', 'Cần Sale + MST để tải lại'); return; }
          reloadBtn.disabled = true;
          reloadBtn.textContent = '⏳ Đang tải…';
          try {
            const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
            const svcMeta = currentServiceMeta();
            const resp = await api.generate('voice1800.get-phone-booked', {
              smToken, taxId, locationId: locationSelect.value,
              serviceType: svcMeta?.serviceType || '2',
            });
            const fresh = (resp.result.data.phones || []).map(r => r.phoneNumber).filter(Boolean);
            available1800Phones = resp.result.data.phones || [];
            selected1800Phones = [];
            renderPhone1800List();
            renderBook1800ApprovedList(fresh.length ? fresh : phones);
          } catch (err) {
            UI.toast('error', 'Tải lại lỗi: ' + (err.message || err));
            reloadBtn.disabled = false;
            reloadBtn.textContent = 'Tải lại từ SM';
          }
        },
      }, 'Tải lại từ SM');

      book1800ApprovedBody.appendChild(UI.h('div', {
        class: 'll-panel-title',
        style: 'margin-top:8px;display:flex;align-items:center;justify-content:space-between;',
      },
        UI.h('span', null, `ĐẦU SỐ ${svcLabel} ĐÃ BOOK — đã tự chọn, tạo YCHD bên dưới`),
        reloadBtn));

      phones.forEach((pn) => {
        const row = available1800Phones.find(r => r.phoneNumber === pn);
        const isChecked = selected1800Phones.some(p => p.phoneNumber === pn);
        const cb = UI.h('input', { type: 'checkbox', checked: isChecked });
        cb.addEventListener('change', () => {
          if (cb.checked) {
            if (!selected1800Phones.some(p => p.phoneNumber === pn))
              selected1800Phones.push({ phoneNumber: pn, subcriberCharge: row?.subcriberCharge || 0, bookingRequestId: row?.bookingRequestId || lastBook1800RequestId || 0 });
          } else {
            selected1800Phones = selected1800Phones.filter(p => p.phoneNumber !== pn);
          }
        });
        const priceText = row?.subcriberCharge != null
          ? `${Number(row.subcriberCharge).toLocaleString('vi-VN')}đ/tháng` : '0đ/tháng';
        book1800ApprovedBody.appendChild(UI.h('label', {
          style: 'display:flex;align-items:center;gap:8px;padding:4px 0;cursor:pointer;',
        }, cb,
          UI.h('span', { style: 'font-family:monospace;font-size:13px;font-weight:600;' }, pn),
          UI.h('span', { class: 'hint', style: 'font-size:11px;' }, priceText)));
      });
    }

    const loadPhone1800Button = UI.h('button', {
      type: 'button', class: 'btn-generate',
      style: 'margin-top: 6px; padding: 6px 14px; font-size: 12px; width: auto;',
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        const taxId = taxIdInput.value.trim();
        if (!saleEmail) { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
        if (!taxId) { UI.toast('error', 'Cần Mã số thuế KH — điền Mã cơ hội trước để tự tra'); return; }
        loadPhone1800Button.disabled = true;
        const svcMeta = currentServiceMeta();
        phone1800Status.textContent = `⏳ Đang tải đầu số ${svcMeta?.label || '1800'}…`;
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          const resp = await api.generate('voice1800.get-phone-booked', {
            smToken, taxId, locationId: locationSelect.value,
            serviceType: svcMeta?.serviceType || '2',
          });
          available1800Phones = resp.result.data.phones || [];
          selected1800Phones = [];
          renderPhone1800List();
          phone1800Status.textContent = `✓ ${available1800Phones.length} số ${svcMeta?.label || '1800'} khả dụng`;
        } catch (err) {
          phone1800Status.textContent = '✗ ' + (err.message || err);
          phone1800Status.classList.add('is-error');
        } finally {
          loadPhone1800Button.disabled = false;
        }
      },
    }, 'Tải đầu số 1800'); // label updated by renderBodyForType via loadPhone1800Button.textContent
    locationSelect.addEventListener('change', () => {
      available1800Phones = [];
      selected1800Phones = [];
      phone1800ListBody.innerHTML = '';
      phone1800ListBody.appendChild(UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' },
        'Đã đổi vùng miền — bấm "Tải đầu số" lại.'));
      book1800AvailPhones = [];
      book1800SelectedPhones.clear();
      book1800Page = 1; book1800Total = 0; book1800TotalPages = 1;
      renderBook1800PhoneList();
      book1800PaginationBar.innerHTML = '';
      book1800ApprovedBody.innerHTML = ''; book1800ApprovedBody.style.display = 'none';
    });

    function renderBook1800PhoneList() {
      book1800PhoneListBody.innerHTML = '';
      if (book1800AvailPhones.length === 0) {
        book1800PhoneListBody.appendChild(UI.h('p', { class: 'autoflow-line', style: 'color:var(--ink-300);margin:4px 0;' },
          'Chưa có số — bấm "Tải số" để lấy danh sách.'));
        return;
      }
      // BrandName column chỉ hiển thị cho Điện thoại cố định — dùng flag set lúc load
      const showBn = book1800ShowBn;
      const allChecked = book1800AvailPhones.every(r => book1800SelectedPhones.has(r._pn));
      const allCb = UI.h('input', { type: 'checkbox', checked: allChecked,
        onchange: (e) => {
          book1800AvailPhones.forEach(r => {
            if (e.target.checked) book1800SelectedPhones.set(r._pn, r._item);
            else book1800SelectedPhones.delete(r._pn);
          });
          renderBook1800PhoneList();
          if (showBn) updateBook1800BnPanel();
        }
      });
      // Header row — Voice BrandName là cột thứ 2 (giữa checkbox chọn và đầu số), giống SM portal
      const BN_COL_STYLE = 'width:100px;flex-shrink:0;text-align:center;';
      const headerChildren = [allCb];
      if (showBn) headerChildren.push(
        UI.h('span', { style: `${BN_COL_STYLE}font-size:11px;color:var(--ink-400);font-weight:600;` }, 'Voice BrandName'));
      headerChildren.push(
        UI.h('span', { class: 'hint', style: 'font-size:11px;' }, `Chọn tất cả (${book1800AvailPhones.length} số)`));
      book1800PhoneListBody.appendChild(UI.h('div', {
        style: 'display:flex;align-items:center;gap:6px;padding:3px 0;border-bottom:1px solid var(--ink-700);margin-bottom:4px;'
      }, ...headerChildren));

      book1800AvailPhones.forEach(r => {
        const cb = UI.h('input', { type: 'checkbox', checked: book1800SelectedPhones.has(r._pn) });
        cb.addEventListener('change', (e) => {
          if (e.target.checked) book1800SelectedPhones.set(r._pn, r._item);
          else book1800SelectedPhones.delete(r._pn);
          if (showBn) updateBook1800BnPanel();
        });
        const price = r.price ? `${Number(r.price).toLocaleString('vi-VN')}đ` : 'Miễn phí';
        const pnEl = UI.h('span', { style: 'font-family:monospace;font-size:12px;min-width:110px;cursor:pointer;' }, r._pn);
        pnEl.addEventListener('click', () => cb.click());
        const typeEl = r.typeName
          ? UI.h('span', { style: 'color:#f59e0b;font-size:11px;flex:1;' }, r.typeName) : null;

        const rowChildren = [cb];
        // Cột Voice BrandName — thứ 2, chỉ DTCD
        if (showBn) {
          const bnCb = UI.h('input', { type: 'checkbox', checked: r._item.isVoiceBrandName,
            title: 'Voice BrandName (VBN) — tick để đăng ký kèm BrandName' });
          bnCb.addEventListener('change', (e) => {
            r._item.isVoiceBrandName = e.target.checked;
            if (book1800SelectedPhones.has(r._pn)) book1800SelectedPhones.set(r._pn, r._item);
            updateBook1800BnPanel();
          });
          rowChildren.push(UI.h('div', { style: `${BN_COL_STYLE}display:flex;justify-content:center;` }, bnCb));
        }
        rowChildren.push(pnEl,
          UI.h('span', { class: 'hint', style: 'font-size:11px;min-width:68px;' }, price),
          ...(typeEl ? [typeEl] : []));
        book1800PhoneListBody.appendChild(UI.h('div', { style: 'display:flex;align-items:center;gap:6px;padding:2px 0;' }, ...rowChildren));
      });
    }

    function renderBook1800Pagination() {
      book1800PaginationBar.innerHTML = '';
      if (book1800TotalPages <= 0) return;
      const btnStyle = (active) => `cursor:pointer;padding:2px 8px;border-radius:4px;border:1px solid ${active?'var(--accent-green,#4ade80)':'#4b5563'};background:${active?'transparent':'#374151'};color:${active?'var(--accent-green,#4ade80)':'#e5e7eb'};font-weight:${active?'700':'400'};font-size:12px;`;
      const btn = (label, page, active=false, disabled=false) => {
        const el = UI.h('button', { type:'button', style: btnStyle(active), disabled }, label);
        if (!disabled) el.addEventListener('click', () => { book1800Page = page; loadBook1800Phones(); });
        return el;
      };
      const from = (book1800Page - 1) * book1800PageSize + 1;
      const to   = Math.min(book1800Page * book1800PageSize, book1800Total);
      book1800PaginationBar.appendChild(UI.h('span', { class:'hint', style:'white-space:nowrap;' },
        `${from.toLocaleString('vi-VN')}–${to.toLocaleString('vi-VN')} trong ${book1800Total.toLocaleString('vi-VN')}`));
      book1800PaginationBar.appendChild(btn('‹', book1800Page - 1, false, book1800Page <= 1));
      const pages = [];
      pages.push(1);
      if (book1800Page > 3) pages.push('...');
      for (let p = Math.max(2, book1800Page - 1); p <= Math.min(book1800TotalPages - 1, book1800Page + 1); p++) pages.push(p);
      if (book1800Page < book1800TotalPages - 2) pages.push('...');
      if (book1800TotalPages > 1) pages.push(book1800TotalPages);
      pages.forEach(p => {
        if (p === '...') book1800PaginationBar.appendChild(UI.h('span', { class:'hint' }, '···'));
        else book1800PaginationBar.appendChild(btn(String(p), p, p === book1800Page));
      });
      book1800PaginationBar.appendChild(btn('›', book1800Page + 1, false, book1800Page >= book1800TotalPages));
      const szSel = UI.h('select', { style:'background:#374151;color:#e5e7eb;border:1px solid #4b5563;border-radius:4px;padding:2px 6px;font-size:12px;cursor:pointer;' },
        ...[10, 25, 50, 100].map(s => { const o = UI.h('option', { value: String(s) }, `${s} / trang`); if (s === book1800PageSize) o.selected = true; return o; }));
      szSel.addEventListener('change', () => { book1800PageSize = Number(szSel.value); book1800Page = 1; loadBook1800Phones(); });
      book1800PaginationBar.appendChild(szSel);
    }

    async function loadBook1800Phones() {
      const saleEmail = currentSaleEmail();
      if (!saleEmail) { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
      loadBook1800Button.disabled = true;
      book1800Status.innerHTML = '';
      book1800PaginationBar.innerHTML = '';
      const svcMeta = currentServiceMeta();
      book1800ShowBn = svcMeta?.value === 'phone'; // set flag tại thời điểm load
      const svcType = svcMeta?.serviceType || '2';
      const svcLabel = svcMeta?.label || '1800';
      const addL = txt => { const l = UI.h('div', { class: 'autoflow-line' }, txt); book1800Status.appendChild(l); return l; };
      const line = addL(`⏳ Tải trang ${book1800Page}…`);
      try {
        const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
        const prefix = book1800PrefixInput.value.trim();
        const resp = await api.generate('ivoice.sm-search-phone', {
          smToken, location: locationSelect.value, serviceType: svcType,
          prefix, page: book1800Page, pageSize: book1800PageSize,
        });
        const d = resp.result.data;
        const phones = d.phones || [];
        const total = d.total || phones.length;
        book1800Total = total;
        book1800TotalPages = Math.max(1, Math.ceil(total / book1800PageSize));
        book1800AvailPhones = phones.map(r => {
          const pn = r.phoneNumber || (Array.isArray(r.phoneNumbers) ? r.phoneNumbers[0] : '') || '';
          return {
            _pn: pn,
            price: r.price || 0,
            typeName: r.typeNumberName || r.typeName || '',
            _item: {
              phoneNumbers: [pn],
              price: r.price || 0,
              proposedPrice: r.suggestedPrice ?? r.price ?? 0,
              typeNumber: r.typeDetail ?? r.typeNumber ?? 99,
              isVoiceBrandName: r.isVoiceBrandName || false,
            },
          };
        }).filter(r => r._pn);
        renderBook1800PhoneList();
        renderBook1800Pagination();
        const matchNote = /^\d{8,11}$/.test(prefix) ? ` (lọc khớp "${prefix}")` : ` · tổng ${total.toLocaleString('vi-VN')}`;
        line.textContent = `✓ ${book1800AvailPhones.length} số ${svcLabel}${matchNote}`;
      } catch (err) {
        line.textContent = '✗ ' + (err.message || err);
        line.classList.add('is-error');
      } finally {
        loadBook1800Button.disabled = false;
      }
    }

    const loadBook1800Button = UI.h('button', {
      type: 'button', class: 'btn-secondary',
      style: 'padding:5px 14px;font-size:12px;width:auto;background:#1d4ed8;color:#fff;border:none;border-radius:5px;font-weight:600;flex-shrink:0;',
      onclick: () => { book1800Page = 1; loadBook1800Phones(); },
    }, 'Tải số');

    // ── BrandName config panel (ẩn mặc định, hiện khi có số BrandName được chọn) ─
    // Captured live 2026-12-10: item BrandName cần thêm brandNameId + callDirections[].
    const DTCD_CALL_DIRS = [
      { id: 1, name: 'VinaPhone' }, { id: 2, name: 'Viettel' }, { id: 3, name: 'Mobifone' },
      { id: 4, name: 'Gmobile' }, { id: 5, name: 'Vietnamobile' },
    ];
    const book1800BnCallDirSelect = UI.h('select', { class: 'app-select' },
      ...DTCD_CALL_DIRS.map(d => UI.h('option', { value: String(d.id) }, d.name)));
    book1800BnCallDirSelect.value = '2'; // Viettel mặc định
    const book1800BnIdInput = UI.h('input', {
      class: 'app-input', type: 'number', value: '0',
      placeholder: 'vd: 305 — ID BrandName trên SM portal', style: 'max-width:160px;',
    });
    const book1800BnPanel = UI.h('div', {
      style: 'display:none;margin:6px 0;padding:8px 10px;border:1px solid #d97706;border-radius:6px;background:rgba(217,119,6,0.08);',
    },
      UI.h('div', { class: 'field-label', style: 'margin-bottom:6px;' },
        UI.h('span', { class: 'lbl', style: 'color:#f59e0b;' }, 'Cấu hình BrandName'),
        UI.h('span', { class: 'hint', style: 'font-size:11px;' }, 'áp dụng cho tất cả số BrandName đã chọn')),
      UI.h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;' },
        field('Hướng gọi (callDirectionId)', book1800BnCallDirSelect, '1=VinaPhone, 2=Viettel, 3=Mobifone'),
        field('BrandName ID', book1800BnIdInput, 'ID BrandName trên SM portal — vd: 305 → "QC057NM"')));

    function updateBook1800BnPanel() {
      const anyBn = book1800ShowBn && [...book1800SelectedPhones.values()].some(i => i.isVoiceBrandName);
      book1800BnPanel.style.display = anyBn ? 'block' : 'none';
    }

    const bookBook1800Button = UI.h('button', {
      type: 'button', class: 'btn-generate',
      style: 'padding:7px 20px;font-size:13px;font-weight:700;width:auto;background:#16a34a;color:#fff;border:none;border-radius:6px;margin-top:8px;',
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        const taxCode = taxIdInput.value.trim();
        const wardId = wardSelect.value;
        if (!saleEmail) { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
        if (!taxCode)   { UI.toast('error', 'Cần Mã số thuế — điền Mã cơ hội để tự tra'); return; }
        if (book1800SelectedPhones.size === 0) { UI.toast('error', 'Chọn ít nhất 1 số để đặt chỗ'); return; }
        if (!wardId)    { UI.toast('error', 'Chọn Phường/Xã trước'); return; }
        bookBook1800Button.disabled = true;
        book1800Status.innerHTML = '';
        const svcMeta = currentServiceMeta();
        const svcLabel = svcMeta?.label || '1800';
        const addL = (txt, isErr = false) => {
          const l = UI.h('div', { class: 'autoflow-line' + (isErr ? ' is-error' : '') }, txt);
          book1800Status.appendChild(l); return l;
        };
        // Inject BrandName fields vào items nếu isVoiceBrandName = true
        const bnCallDirId = Number(book1800BnCallDirSelect.value);
        const bnCallDirName = book1800BnCallDirSelect.selectedOptions[0]?.textContent || 'Viettel';
        const bnId = Number(book1800BnIdInput.value) || 0;
        const items = [...book1800SelectedPhones.values()].map(item => {
          if (!item.isVoiceBrandName) return item;
          return {
            ...item,
            brandNameId: bnId,
            callDirections: [{ callDirectionId: bnCallDirId, callDirectionName: bnCallDirName }],
          };
        });
        const numbers = items.flatMap(i => i.phoneNumbers).join(', ');
        const step1 = addL(`⏳ [1/3] Đặt chỗ ${numbers} (${svcLabel})…`);
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          const wardName = wardSelect.selectedOptions[0] ? wardSelect.selectedOptions[0].textContent : '';
          const customerNameVal = smBookCustomerName || taxCode;
          const bookResp = await api.generate('ivoice.sm-book-phone', {
            smToken, items: JSON.stringify(items), taxCode,
            customerName: customerNameVal,
            cityId: Number(locationSelect.value) || 8,
            wardId: String(wardId), wardName,
            street: locationNumberInput.value.trim() || '1 Nguyễn Trãi',
            saleEmail,
            saleId: Number(smSaleIdInput.value) || 1000772803,
            departmentId: Number(smDeptIdInput.value) || 6596,
            divisionCode: smDivCodeInput.value.trim() || 'FTIDCSMN',
          });
          const bd = bookResp.result.data;
          const requestId = bd.requestId || (Array.isArray(bd.requestIds) && bd.requestIds[0]) || 0;
          const requestCode = bd.requestCode || '';
          lastBook1800RequestId = requestId;
          lastBook1800RequestCode = requestCode;
          step1.textContent = `✓ [1/3] YCBS ${svcLabel}: id=${requestId}${requestCode ? ' (' + requestCode + ')' : ''}`;

          // Poll duyệt (hoặc tự duyệt qua GĐ SM token)
          const step2 = addL(`⏳ [2/3] Chờ duyệt YCBS id=${requestId}…`);
          let approved = false;
          let bookedPhones = items.flatMap(i => i.phoneNumbers);

          // Thử tự duyệt TẤT CẢ YCBS (1 phone = 1 YCBS = 1 approval row)
          const bgdAccountVal = bgdApprover1800Input.value.trim();
          const allBookRequestIds = (Array.isArray(bd.requestIds) && bd.requestIds.length > 0)
            ? bd.requestIds : (requestId > 0 ? [requestId] : []);
          if (allBookRequestIds.length > 0 && bgdAccountVal) {
            try {
              step2.textContent = `⏳ [2/3] Lấy SM token GĐ (${bgdAccountVal}) để duyệt ${allBookRequestIds.length} YCBS…`;
              const bgdLoginEmail = toLoginEmail(bgdAccountVal);
              const { token: bgdSmToken } = await getCachedOrFreshSmToken(bgdLoginEmail);
              let approvedCount = 0;
              for (const rId of allBookRequestIds) {
                try {
                  step2.textContent = `⏳ [2/3] Duyệt YCBS id=${rId} (${approvedCount + 1}/${allBookRequestIds.length})…`;
                  const approveResp = await api.generate('ivoice.sm-approve-booking', {
                    smToken: bgdSmToken, requestId: rId,
                    requestCode: rId === requestId ? requestCode : '',
                  });
                  const ad = approveResp.result.data;
                  if (ad.approved) {
                    approvedCount++;
                    if (ad.phoneNumbers) {
                      const pns = String(ad.phoneNumbers).split(',').map(s => s.trim()).filter(Boolean);
                      if (pns.length) bookedPhones = [...new Set([...bookedPhones, ...pns])];
                    }
                  }
                } catch (_eId) {
                  step2.textContent = `⚠ [2/3] Duyệt id=${rId} lỗi — tiếp tục…`;
                }
              }
              if (approvedCount > 0) {
                approved = true;
                step2.textContent = `✓ [2/3] Đã duyệt ${approvedCount}/${allBookRequestIds.length} YCBS qua GĐ SM (${bgdAccountVal})`;
              } else {
                step2.textContent = `⚠ [2/3] Gửi approve nhưng YCBS chưa cập nhật — poll thêm…`;
              }
            } catch (apvErr) {
              step2.textContent = `⚠ [2/3] Tự duyệt lỗi (${apvErr.message || apvErr}) — chuyển sang poll…`;
            }
          }

          const MAX_POLL = approved ? 0 : 20;
          for (let attempt = 1; attempt <= MAX_POLL && requestId > 0; attempt++) {
            await new Promise(r => setTimeout(r, 3000));
            try {
              const sr = await api.generate('ivoice.sm-booking-status', { smToken, requestId, requestCode });
              const sd = sr.result.data;
              if (sd.approved) {
                approved = true;
                const pns = (sd.phoneNumbers || '').split(',').map(s => s.trim()).filter(Boolean);
                // Merge: giữ cả số từ status API và số đã chọn ban đầu (tránh mất số khi API chỉ trả 1)
                if (pns.length) bookedPhones = [...new Set([...bookedPhones, ...pns])];
                step2.textContent = `✓ [2/3] YCBS ${sd.requestCode || requestCode} đã duyệt`;
                break;
              }
              step2.textContent = `⏳ [2/3] Lần ${attempt}/${MAX_POLL} — ${sd.statusLabel || 'Đang chờ'}…`;
            } catch (_) {}
          }
          if (!approved) {
            step2.textContent = `⚠ [2/3] YCBS chưa tự duyệt sau ${MAX_POLL} lần`;
            step2.classList.add('is-error');
            // Hiện nút kiểm tra lại + hướng dẫn tìm trên SM portal
            if (requestId > 0) {
              const recheckBtn = UI.h('button', {
                type: 'button', class: 'btn-secondary',
                style: 'margin-top:6px;padding:5px 14px;font-size:12px;width:auto;background:#1d4ed8;color:#fff;border:none;border-radius:5px;font-weight:600;',
                onclick: async () => {
                  recheckBtn.disabled = true;
                  recheckBtn.textContent = '⏳ Kiểm tra…';
                  try {
                    const { token: smTok } = await getCachedOrFreshSmToken(saleEmail);
                    const sr = await api.generate('ivoice.sm-booking-status', { smToken: smTok, requestId, requestCode });
                    const sd = sr.result.data;
                    if (sd.approved) {
                      const pns = (sd.phoneNumbers || '').split(',').map(s => s.trim()).filter(Boolean);
                      if (pns.length) bookedPhones = [...new Set([...bookedPhones, ...pns])];
                      step2.textContent = `✓ [2/3] YCBS ${sd.requestCode || requestCode} đã duyệt`;
                      step2.classList.remove('is-error');
                      recheckBtn.remove();
                      // Inject phones (kèm bookingRequestId để generator link đúng vào SM)
                      bookedPhones.forEach(pn => {
                        if (!available1800Phones.find(r => r.phoneNumber === pn)) {
                          available1800Phones.push({ phoneNumber: pn, subcriberCharge: 0, bookingRequestId: requestId });
                        }
                      });
                      selected1800Phones = []; renderPhone1800List();
                      renderBook1800ApprovedList(bookedPhones);
                      phone1800Status.textContent = `✓ ${available1800Phones.length} số ${svcLabel} — tick số bên dưới`;
                      UI.toast('success', `YCBS đã duyệt — ${bookedPhones.join(', ')}`);
                    } else {
                      recheckBtn.textContent = `Kiểm tra lại (${sd.statusLabel || 'Chưa duyệt'})`;
                      recheckBtn.disabled = false;
                    }
                  } catch (e) {
                    recheckBtn.textContent = 'Kiểm tra lại (lỗi)';
                    recheckBtn.disabled = false;
                  }
                },
              }, `Kiểm tra lại YCBS id=${requestId}`);
              book1800Status.appendChild(recheckBtn);
              const hintEl = UI.h('div', { class: 'hint', style: 'margin-top:4px;font-size:11px;' },
                `Tìm trên SM portal: Danh sách Yêu cầu Book Số → tìm id = ${requestId} → Duyệt`);
              book1800Status.appendChild(hintEl);
            }
          }

          // Bước 3: reload từ SM để lấy phone data đúng (kèm bookingRequestId chính xác)
          const step3 = addL(`⏳ [3/3] Tải đầu số đã book từ SM…`);
          try {
            const { token: smTok3 } = await getCachedOrFreshSmToken(saleEmail);
            const svcMeta3 = currentServiceMeta();
            const pbResp = await api.generate('voice1800.get-phone-booked', {
              smToken: smTok3,
              taxId: taxIdInput.value.trim(),
              locationId: locationSelect.value,
              serviceType: svcMeta3?.serviceType || '2',
            });
            const freshPhones = pbResp.result.data.phones || [];
            freshPhones.forEach(ph => {
              const idx = available1800Phones.findIndex(r => r.phoneNumber === ph.phoneNumber);
              if (idx >= 0) available1800Phones[idx] = ph; else available1800Phones.push(ph);
            });
            // Thêm phones vừa book chưa sync vào SM
            bookedPhones.forEach(pn => {
              if (!available1800Phones.find(r => r.phoneNumber === pn))
                available1800Phones.push({ phoneNumber: pn, subcriberCharge: 0, bookingRequestId: requestId });
            });
            if (freshPhones.length) bookedPhones = [...new Set([...freshPhones.map(p => p.phoneNumber), ...bookedPhones])];
            selected1800Phones = [];
            renderPhone1800List();
            renderBook1800ApprovedList(bookedPhones);
            step3.textContent = `✓ [3/3] Số đã book: ${bookedPhones.join(', ')} — tick số bên dưới để tạo YCHD`;
          } catch (_err3) {
            bookedPhones.forEach(pn => {
              if (!available1800Phones.find(r => r.phoneNumber === pn)) {
                const priceFromSearch = [...book1800SelectedPhones.values()]
                  .find(it => it.phoneNumbers && it.phoneNumbers[0] === pn)?.price || 0;
                available1800Phones.push({ phoneNumber: pn, subcriberCharge: priceFromSearch, bookingRequestId: requestId });
              }
            });
            selected1800Phones = [];
            renderPhone1800List();
            renderBook1800ApprovedList(bookedPhones);
            step3.textContent = `✓ [3/3] Số đặt chỗ: ${bookedPhones.join(', ')} — đã thêm vào ô chọn đầu số bên dưới`;
          }
          phone1800Status.textContent = `✓ ${available1800Phones.length} số ${svcLabel} — tick số bên dưới`;
          if (approved) UI.toast('success', `Đặt chỗ ${svcLabel} ✓ — ${bookedPhones.join(', ')}`);
        } catch (err) {
          step1.textContent = '✗ Đặt chỗ thất bại: ' + (err.message || err);
          step1.classList.add('is-error');
        } finally {
          bookBook1800Button.disabled = false;
        }
      },
    }, 'Đặt chỗ số đã chọn');

    const districtId1800Input = UI.h('input', { class: 'app-input', type: 'number', value: '1000009799',
      placeholder: 'vd: 1000009799 — ward-id của địa chỉ thanh toán' });
    const billing1800Name = UI.h('input', { class: 'app-input', type: 'text', value: randVnName() });
    const billing1800Phone = UI.h('input', { class: 'app-input', type: 'text', value: randVnPhone() });
    const billing1800Email = UI.h('input', { class: 'app-input', type: 'email', placeholder: 'để trống → dùng email Sale' });
    const tech1800Name = UI.h('input', { class: 'app-input', type: 'text', value: randVnName() });
    const tech1800Phone = UI.h('input', { class: 'app-input', type: 'text', value: randVnPhone() });
    const tech1800Email = UI.h('input', { class: 'app-input', type: 'email', placeholder: 'để trống → dùng email Sale' });
    const effectiveDate1800 = UI.h('input', { class: 'app-input', type: 'text',
      value: (() => { const d = new Date(Date.now() - 86400000); return d.toISOString().substring(0, 10); })() });
    const portMain1800 = UI.h('input', { class: 'app-input', type: 'text', value: '5060' });
    const voiceDir1800 = UI.h('input', { class: 'app-input', type: 'text', value: '1,2',
      placeholder: '1=Nội hạt, 2=Liên tỉnh, 3=Di động' });
    const maxCall1800 = UI.h('input', { class: 'app-input', type: 'number', value: '4' });
    const maxValue1800 = UI.h('input', { class: 'app-input', type: 'number', value: '2000000' });
    const status1800 = UI.h('div', { class: 'gen-log' });
    const autoApprove1800 = UI.h('input', { type: 'checkbox', checked: true });
    const bgdApprover1800Input = UI.h('input', {
      class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width: 160px; display: inline-block;',
    });
    const cmApprover1800 = UI.h('input', {
      class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width: 160px; display: inline-block;',
    });
    const deployResult1800 = UI.h('select', { class: 'app-input', style: 'max-width:180px;display:inline-block;' },
      UI.h('option', { value: '' }, '--- Không tự động ---'),
      UI.h('option', { value: '1', selected: true }, 'Thành công'),
      UI.h('option', { value: '2' }, 'Thất bại')
    );
    const deployUser1800 = UI.h('input', {
      class: 'app-input', type: 'text', value: 'duyvm4', style: 'max-width: 160px; display: inline-block;',
    });

    function addLine1800() {
      const p = UI.h('div', { class: 'autoflow-line' });
      status1800.appendChild(p);
      return p;
    }

    // Helper: tìm phiếu triển khai theo Số HĐ — retry vì SM tạo phiếu async sau khi CM xong.
    // Thử tối đa maxRetry lần, mỗi lần cách nhau delayMs ms.
    async function findDeployForContract(smTok, contractNo, statusEl, maxRetry = 6, delayMs = 5000) {
      for (let i = 1; i <= maxRetry; i++) {
        if (i > 1) {
          statusEl.textContent = `⏳ Chờ SM tạo phiếu… (lần ${i}/${maxRetry})`;
          await new Promise(r => setTimeout(r, delayMs));
        }
        try {
          const resp = await api.generate('ivoice.deploy.list-backlog', {
            smToken: smTok,
            fromDate: new Date(Date.now() - 7 * 86400000).toISOString().substring(0, 10),
            toDate: new Date().toISOString().substring(0, 10),
            page: 1, pageSize: 100,
          });
          const found = (resp.result.data.deploys || []).find(r =>
            (r.contractNo || '').toLowerCase() === contractNo.toLowerCase());
          if (found) return found;
        } catch (_) {}
      }
      return null;
    }

    async function run1800AutoApprove(opportunityId, targetRegistrationId) {
      const svcMeta = currentServiceMeta();
      const svcLabel = svcMeta?.label || '1800';
      // voice1800 và voice1900 dùng cùng BMS endpoint nhưng type khác nhau
      const approveType = svcMeta?.value === '1900' ? 'voice1900.approve-registration' : 'voice1800.approve-registration';
      const cmType      = svcMeta?.value === '1900' ? 'voice1900.cm-execute'           : 'voice1800.cm-execute';

      // Bước 1: BGĐ duyệt — dùng account từ ô "BGĐ duyệt", KHÔNG dùng sale token
      const bgdEmail = toLoginEmail(bgdApprover1800Input.value.trim());
      const bgdLine = addLine1800();
      bgdLine.textContent = `⏳ Đăng nhập BGĐ (${bgdEmail})…`;
      let bgdToken;
      try {
        const { token, cached } = await getCachedOrFreshToken(bgdEmail);
        bgdToken = token;
        bgdLine.textContent = cached ? `✓ Dùng lại token BGĐ (${bgdEmail})` : `✓ Đăng nhập BGĐ thành công (${bgdEmail})`;
      } catch (err) {
        bgdLine.textContent = '✗ Đăng nhập BGĐ lỗi: ' + (err.message || err);
        bgdLine.classList.add('is-error');
        return;
      }

      // BMS xử lý async — chờ 3s để registration chuyển sang "Chờ BGĐ duyệt"
      await new Promise(r => setTimeout(r, 3000));

      const approveLine = addLine1800();
      approveLine.textContent = `⏳ BGĐ duyệt YCHD ${svcLabel} (${opportunityId})…`;
      let regCodes = [];
      try {
        const resp = await api.generate(approveType, { bearerToken: bgdToken, opportunityId, registrationId: targetRegistrationId || 0 });
        regCodes = resp.result.data.regCodes || [];
        approveLine.textContent = `✓ BGĐ duyệt xong — CMR: ${regCodes.join(', ')}`;
      } catch (err) {
        approveLine.textContent = '✗ BGĐ duyệt lỗi: ' + (err.message || err);
        approveLine.classList.add('is-error');
        return;
      }
      if (regCodes.length === 0) {
        addLine1800().textContent = '⚠ Không tìm được CMR code — dừng trước bước CM';
        return;
      }

      // Bước 2: new-CM thực hiện
      const cmEmail = toLoginEmail(cmApprover1800.value.trim());
      const cmLine = addLine1800();
      cmLine.textContent = `⏳ Lấy new-CM token (${cmEmail})…`;
      let cmToken;
      try {
        const { token, cached } = await getCachedOrFreshNewCmToken(cmEmail);
        cmToken = token;
        cmLine.textContent = cached ? `✓ Dùng lại new-CM token (${cmEmail})` : `✓ new-CM token OK (${cmEmail})`;
      } catch (err) {
        cmLine.textContent = '✗ Lấy new-CM token lỗi: ' + (err.message || err);
        cmLine.classList.add('is-error');
        return;
      }

      const deployResultVal = deployResult1800.value;
      const deployUserEmail = toLoginEmail(deployUser1800.value.trim());
      for (const regCode of regCodes) {
        const line = addLine1800();
        line.textContent = `⏳ new-CM thực hiện YCHD ${svcLabel} ${regCode}…`;
        let contractNo = '';
        try {
          const resp = await api.generate(cmType, { cmToken, regCode });
          const d = resp.result.data;
          contractNo = d.contractNo || '';
          line.textContent = d.skipped
            ? `✓ ${regCode} new-CM đã xong từ trước (HĐ ${contractNo || '?'})`
            : `✓ ${regCode} new-CM xong — HĐ ${contractNo || '?'}`;
        } catch (err) {
          line.textContent = `✗ new-CM lỗi ${regCode}: ` + (err.message || err);
          line.classList.add('is-error');
          continue;
        }

        // ── Bước 3: Triển khai (Thành công / Thất bại) ────────────────────
        if (deployResultVal && contractNo) {
          const deployLine = addLine1800();
          deployLine.textContent = `⏳ Tìm phiếu triển khai cho HĐ ${contractNo}…`;
          try {
            const { token: smTok } = await getCachedOrFreshSmToken(deployUserEmail);
            const found = await findDeployForContract(smTok, contractNo, deployLine);
            if (!found) { deployLine.textContent = `⚠ Chưa thấy phiếu triển khai cho HĐ ${contractNo} sau 30s — thử lại thủ công`; continue; }
            deployLine.textContent = `⏳ Triển khai ${found.phoneNumber} (regId=${found.regId}, kết quả=${deployResultVal==='1'?'Thành công':'Thất bại'})…`;
            const dResp = await api.generate('ivoice.deploy.complete', {
              smToken: smTok, regId: found.regId, registrationType: found.registrationType || 1,
              deployUser: deployUser1800.value.trim(), deployType: parseInt(deployResultVal),
            });
            const dd = dResp.result.data;
            deployLine.textContent = `✓ Triển khai ${found.phoneNumber} ${deployResultVal==='1'?'Thành công':'Thất bại'} — JobID: ${dd.jobId||'?'}`;
            if (deployResultVal === '1') {
              const w = addLine1800(); w.textContent = `⚠ Vào menu Lịch sử cấu hình kiểm tra lại job ${dd.jobId||''}`;
              w.style.color = '#faad14';
            }
          } catch (err) {
            const el = addLine1800(); el.textContent = `✗ Triển khai lỗi: ${err.message||err}`; el.classList.add('is-error');
          }
        }
      }
    }

    const ipMain1800Input = UI.h('input', { class: 'app-input', type: 'text', value: randIp() });

    const submit1800Button = UI.h('button', {
      class: 'btn-generate', type: 'button',
      onclick: async () => {
        status1800.innerHTML = '';
        const saleEmail = currentSaleEmail();
        const opportunityId = opportunityCodeInput.value.trim();
        const registrationId = parseInt(registrationIdInput.value, 10);
        const taxId = taxIdInput.value.trim();
        let serviceId = parseInt(serviceId1800Input.value, 10);
        const districtId = parseInt(districtId1800Input.value, 10);
        if (!saleEmail || !opportunityId || !registrationId) {
          addLine1800().textContent = '✗ Điền Tài khoản Sale + Mã cơ hội (đợi tra cứu tự động xong)';
          return;
        }
        if (!serviceId) {
          const sidLine = addLine1800();
          sidLine.textContent = '⏳ Lấy Service ID từ BMS…';
          await fetchServiceId1800(saleEmail, registrationId);
          serviceId = parseInt(serviceId1800Input.value, 10);
          if (!serviceId) {
            sidLine.textContent = '✗ Không lấy được Service ID — điền tay vào ô "Service ID" rồi thử lại';
            return;
          }
          sidLine.textContent = `✓ Service ID = ${serviceId}`;
        }
        if (!districtId) {
          addLine1800().textContent = '✗ Điền District ID cho địa chỉ thanh toán (vd: 1000009799)';
          return;
        }
        if (!wardSelect.value) {
          addLine1800().textContent = '✗ Chưa chọn Phường/Xã triển khai — tải danh sách rồi chọn';
          return;
        }
        if (selected1800Phones.length === 0) {
          addLine1800().textContent = `✗ Chưa chọn đầu số ${currentServiceMeta()?.label || '1800'} — bấm "Tải đầu số" rồi tick ít nhất 1 số`;
          return;
        }
        submit1800Button.disabled = true;
        try {
          const bmsLine = addLine1800();
          bmsLine.textContent = `⏳ Lấy BMS token (${saleEmail})…`;
          const { token: bmsToken, cached: bmsCached } = await getCachedOrFreshToken(saleEmail);
          bmsLine.textContent = bmsCached ? `✓ Dùng lại BMS token` : `✓ BMS token OK`;

          const smLine = addLine1800();
          smLine.textContent = `⏳ Lấy SM token (${saleEmail})…`;
          const { token: smToken, cached: smCached } = await getCachedOrFreshSmToken(saleEmail);
          smLine.textContent = smCached ? `✓ Dùng lại SM token` : `✓ SM token OK`;

          const svcMeta = currentServiceMeta();
          const svcLabel = svcMeta?.label || '1800';
          const svcType  = svcMeta?.serviceType || '2';
          const deployDateVal = (() => {
            const d = deployDateInput.value.trim();
            const m = d.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
            return m ? `${m[3]}-${m[1]}-${m[2]}` : d;
          })();
          const commonParams1800 = {
            bmsToken, smToken, serviceType: parseInt(svcType, 10),
            opportunityId, registrationId, taxId, serviceId,
            saleName: saleInput.value.trim(),
            locationId: locationSelect.value,
            locationName: locationSelect.selectedOptions[0].textContent,
            wardId: parseInt(wardSelect.value, 10),
            wardName: wardSelect.selectedOptions[0] ? wardSelect.selectedOptions[0].textContent : '',
            districtId, locationNumber: locationNumberInput.value.trim(), deployDate: deployDateVal,
            contactName: contactNameInput.value.trim(), contactPhone: contactPhoneInput.value.trim(),
            contactEmail: contactEmailInput.value.trim(),
            billingName: billing1800Name.value.trim(), billingEmail: billing1800Email.value.trim() || saleEmail,
            billingPhone: billing1800Phone.value.trim(),
            techName: tech1800Name.value.trim(), techEmail: tech1800Email.value.trim() || saleEmail,
            techPhone: tech1800Phone.value.trim(),
            feeContract: parseInt(feeContractInput.value, 10) || 0,
            monthlyFeeContract: parseInt(monthlyFeeContractInput.value, 10) || 0,
            dateContractMonth: parseInt(dateContractMonthInput.value, 10) || 1,
            limitCreditDay: parseInt(limitCreditDayInput.value, 10) || 30,
            effectiveDate: effectiveDate1800.value.trim(),
            ipMain: ipMain1800Input.value.trim(), portMain: portMain1800.value.trim(),
            voiceDirectionOpen: voiceDir1800.value.trim(),
            maxCall: parseInt(maxCall1800.value, 10) || 4,
            maxValue: parseInt(maxValue1800.value, 10) || 2000000,
          };
          for (const phoneRow of selected1800Phones) {
            const insertLine = addLine1800();
            insertLine.textContent = `⏳ Tạo YCHD ${svcLabel} — số ${phoneRow.phoneNumber}…`;
            try {
              const resp = await api.generate('voice1800.insert-registration', {
                ...commonParams1800,
                selectedPhoneNumber: phoneRow.phoneNumber,
                selectedPhoneCharge: phoneRow.subcriberCharge,
                bookingRequestId: phoneRow.bookingRequestId || lastBook1800RequestId || 0,
              });
              const d = resp.result.data;
              insertLine.textContent = `✓ YCHD ${svcLabel} tạo xong — số ${d.phoneNumber} · ${d.status}`;
              UI.toast('success', `Tạo YCHD ${svcLabel} ✓ — ${d.phoneNumber}`);
            } catch (innerErr) {
              insertLine.textContent = `✗ Lỗi số ${phoneRow.phoneNumber}: ` + (innerErr.message || innerErr);
              insertLine.classList.add('is-error');
            }
          }
          if (autoApprove1800.checked) {
            // Truyền 0 để approve TẤT CẢ pending registrations trong opportunity (mỗi phone tạo 1 YCHD riêng)
            await run1800AutoApprove(opportunityId, 0);
          }
        } catch (err) {
          const l = addLine1800();
          l.textContent = '✗ Lỗi: ' + (err.message || err);
          l.classList.add('is-error');
          UI.toast('error', 'Tạo YCHD 1800 lỗi: ' + (err.message || err));
        } finally {
          submit1800Button.disabled = false;
        }
      },
    }, 'Tạo YCHD 1800'); // label updated by renderBodyForType via submit1800Button.textContent

    const form1800Body = UI.h('div', { class: 'gen-body' },

      // ── Đặt chỗ số (mặc định mở) ─────────────────────────────────────────
      foldable(book1800SectionLabel,
        UI.h('div', null,
          UI.h('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:6px;' },
            book1800PrefixInput,
            loadBook1800Button),
          UI.h('div', { style: 'max-height:280px;overflow-y:auto;border:1px solid var(--ink-700);border-radius:4px;padding:6px 10px;margin:4px 0 2px;' }, book1800PhoneListBody),
          book1800PaginationBar,
          book1800BnPanel,
          bookBook1800Button,
          book1800Status), true),

      book1800ApprovedBody,

      // ── Chọn đầu số ──────────────────────────────────────────────────────
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' },
          phoneSection1800LabelEl,
          phone1800Status),
        UI.h('div', { style: 'margin-top: 6px;' }, loadPhone1800Button),
        UI.h('div', { style: 'margin-top: 8px;' }, phone1800ListBody)),

      // ── Thông tin hợp đồng (ẩn mặc định) ────────────────────────────────
      foldable('Thông tin hợp đồng & triển khai',
        UI.h('div', null,
          UI.h('div', { class: 'field-grid-3' },
            field('Service ID', serviceId1800Input, 'GET /registration/{id} → .data.serviceId'),
            v1800ContractSlot,
            field('Ngày hiệu lực HĐ (YYYY-MM-DD)', effectiveDate1800)),
          UI.h('div', { class: 'field-grid-3' },
            v1800DeploySlot,
            field('District ID (địa chỉ thanh toán)', districtId1800Input, 'ward-id của billing address')))),

      foldable('Liên hệ thu cước',
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', billing1800Name),
          field('SĐT', billing1800Phone),
          field('Email', billing1800Email))),
      foldable('Liên hệ kỹ thuật',
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', tech1800Name),
          field('SĐT', tech1800Phone),
          field('Email', tech1800Email))),
      foldable('Cấu hình đường truyền SIP',
        UI.h('div', { class: 'field-grid-3' },
          field('IP kết nối', ipMain1800Input),
          field('Port SIP', portMain1800),
          field('Hướng cuộc gọi (mã phân cách ,)', voiceDir1800),
          field('Số CG tối đa', maxCall1800),
          field('Hạn mức sử dụng (VNĐ)', maxValue1800))),
      UI.h('label', { class: 'd-flex align-items-center gap-2', style: 'padding: 10px 0; border-top: 1px solid var(--ink-700); margin-top: 6px;' },
        autoApprove1800,
        UI.h('span', { class: 'lbl' }, 'Tự động BGĐ duyệt + DEM/CM ghi nhận sau khi tạo (hành động thật, mặc định tắt)')),
      UI.h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:4px 0 0;' },
        field('BGĐ DUYỆT', bgdApprover1800Input),
        field('DEM/CM GHI NHẬN', cmApprover1800),
        field('KẾT QUẢ TRIỂN KHAI', deployResult1800, 'Không tự động = chỉ tạo YCHD; Thành công = full cấu hình; Thất bại = cấu hình lỗi'),
        field('NGƯỜI THỰC HIỆN TRIỂN KHAI', deployUser1800)
      ),
      status1800);
    // ── end 1800 form ──────────────────────────────────────────────────────────

    // ── CSKH form ───────────────────────────────────────────────────────────────
    // Khác hẳn 1800/1900 (reverse-engineer live 2026-11-26, xem memory/api-contracts.md
    // §CSKH): chọn số theo Nền tảng(platform 81=VOIP/82=Brandname)+Đối tác(partnerId),
    // KHÔNG theo Tỉnh+MST. Thêm priceJson + packageProfile. Dùng chung shared
    // contract/deploy section (locationSelect/wardSelect/contact...) như 1800.
    const cskhContractSlot = UI.h('div', { style: 'display:contents' });
    const cskhDeploySlot   = UI.h('div', { style: 'display:contents' });

    const serviceIdCskhInput = UI.h('input', { class: 'app-input', type: 'number', value: '0',
      placeholder: 'tự động lấy sau khi điền Mã cơ hội' });
    const districtIdCskhInput = UI.h('input', { class: 'app-input', type: 'number', value: '1000009712',
      placeholder: 'vd: 1000009712 — ward-id của địa chỉ thanh toán' });
    const effectiveDateCskh = UI.h('input', { class: 'app-input', type: 'text',
      value: (() => { const d = new Date(Date.now() - 86400000); return d.toISOString().substring(0, 10); })() });

    async function fetchServiceIdCskh(saleEmail, registrationId) {
      try {
        const { token } = await getCachedOrFreshToken(saleEmail);
        const resp = await api.proxy('registration/' + registrationId, token);
        const sid = resp?.data?.serviceId;
        if (sid) { serviceIdCskhInput.value = String(sid); }
      } catch (_) { /* silent */ }
    }

    // Nền tảng CSKH: mã platform composite dùng cho cả get-phone-booked (serviceType)
    // lẫn configInfo.platform — 81=VOIP, 82=Brandname (xác nhận live).
    const platformCskhSelect = UI.h('select', { class: 'app-select' },
      UI.h('option', { value: '81' }, 'VOIP'),
      UI.h('option', { value: '82' }, 'Brandname'));
    // Đối tác triển khai (partnerId) — code-details PartnerNamePostgre. ID 1/2 xác nhận
    // live (Telesales=1, ViHAT=2); còn lại suy theo thứ tự danh sách (kiểm lại nếu số rỗng).
    const CSKH_PARTNERS = [
      { id: 1, name: 'Telesales' }, { id: 2, name: 'ViHAT' }, { id: 3, name: 'ITS' },
      { id: 4, name: 'SouthTelecomHCM' }, { id: 5, name: 'SouthTelecomHNI' }, { id: 6, name: 'VNTEL' },
      { id: 7, name: 'LEEON' }, { id: 8, name: 'INTERITSHNI' }, { id: 9, name: 'INTERITSHCM' },
      { id: 10, name: 'LEEONHNI' }, { id: 11, name: 'LEEONHCM' }, { id: 12, name: 'GTELHCM' },
      { id: 13, name: 'GTELHNI' }, { id: 14, name: 'STEL177' },
    ];
    const partnerCskhSelect = UI.h('select', { class: 'app-select' },
      ...CSKH_PARTNERS.map((pt) => UI.h('option', { value: String(pt.id) }, pt.name)));
    partnerCskhSelect.value = '2'; // ViHAT mặc định
    const packageProfileCskhInput = UI.h('input', { class: 'app-input', type: 'number', value: '1' });
    const autoCallCskhSelect = UI.h('select', { class: 'app-select' },
      UI.h('option', { value: '0' }, 'Không'),
      UI.h('option', { value: '1' }, 'Có'));
    const ipMainCskhInput = UI.h('input', { class: 'app-input', type: 'text', value: randIp() });
    const portMainCskhInput = UI.h('input', { class: 'app-input', type: 'text', value: '5060' });
    const ipMainTypeCskhSelect = UI.h('select', { class: 'app-select' },
      UI.h('option', { value: '1' }, 'Public'),
      UI.h('option', { value: '2' }, 'MPLS'));
    const maxValueCskhInput = UI.h('input', { class: 'app-input', type: 'number', value: '2000000' });
    const priceJsonCskhInput = UI.h('textarea', {
      class: 'app-input', rows: 3, style: 'font-family: monospace; font-size: 12px;',
      value: '[]',
      placeholder: '[{"platForm":"VoIP","partner":"ViHAT","operator":"VinaPhone","priceType":"Ngoại mạng","unitPrice":100000,"minutesFrom":0,"minutesTo":50}]',
    });

    const billingCskhName = UI.h('input', { class: 'app-input', type: 'text', value: randVnName() });
    const billingCskhPhone = UI.h('input', { class: 'app-input', type: 'text', value: randVnPhone() });
    const billingCskhEmail = UI.h('input', { class: 'app-input', type: 'email', placeholder: 'để trống → dùng email Sale' });
    const techCskhName = UI.h('input', { class: 'app-input', type: 'text', value: randVnName() });
    const techCskhPhone = UI.h('input', { class: 'app-input', type: 'text', value: randVnPhone() });
    const techCskhEmail = UI.h('input', { class: 'app-input', type: 'email', placeholder: 'để trống → dùng email Sale' });

    // ── YCBS: Đặt chỗ số CSKH từ kho NCC (search-phone-number-mobile-trunking) ─────
    // Captured live 2026-12-10: booking payload riêng (cskhInfo + prices[]), không có địa chỉ.
    // Khác 1800: single-select (radio) vì cần price panel per số; booking dùng cskh.sm-book-phone.
    let bookCskhAvailPhones = [];
    let bookCskhSelectedPhone = null; // { _pn, price, _full: rawApiObject }
    let bookCskhPage = 1;
    let bookCskhTotalPages = 1;
    let bookCskhTotal = 0;
    let bookCskhPageSize = 50;
    const bookCskhSectionLabel = UI.h('span', null, 'Đặt chỗ số CSKH (YCBS)');
    const bookCskhStatus = UI.h('div', { class: 'gen-log', style: 'margin-top:4px;' });
    const bookCskhPhoneListBody = UI.h('div', {});
    const bookCskhPaginationBar = UI.h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:6px;font-size:12px;' });
    let bookCskhPrefixDebounce = null;
    const bookCskhPrefixInput = UI.h('input', { class: 'app-input', type: 'text',
      placeholder: 'Lọc số (vd: 0096...) — để trống = tất cả', style: 'flex:1;display:inline-block;' });
    bookCskhPrefixInput.addEventListener('input', () => {
      clearTimeout(bookCskhPrefixDebounce);
      bookCskhPrefixDebounce = setTimeout(() => { bookCskhPage = 1; loadBookCskhPhones(); }, 500);
    });
    bookCskhPrefixInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { clearTimeout(bookCskhPrefixDebounce); bookCskhPage = 1; loadBookCskhPhones(); }
    });

    // ── Giá bán panel (ẩn khi chưa chọn số) ────────────────────────────────────
    // Loại giá: priceTypeId — Hướng gọi: callDirectionId (captured live 2026-12-10)
    const CSKH_PRICE_TYPES = [{ id: 2, name: 'Cố định' }, { id: 1, name: 'Trả trước' }];
    const CSKH_CALL_DIRS   = [
      { id: 11, name: 'Nội mạng' }, { id: 12, name: 'Ngoại mạng' }, { id: 13, name: 'Quốc tế' },
    ];
    const bookCskhPriceTypeSelect = UI.h('select', { class: 'app-select' },
      ...CSKH_PRICE_TYPES.map(pt => UI.h('option', { value: String(pt.id) }, pt.name)));
    const bookCskhCallDirSelect = UI.h('select', { class: 'app-select' },
      ...CSKH_CALL_DIRS.map(cd => UI.h('option', { value: String(cd.id) }, cd.name)));
    const bookCskhUnitPriceInput = UI.h('input', {
      class: 'app-input', type: 'number', value: '300000',
      style: 'max-width:160px;',
    });
    const bookCskhPriceHint = UI.h('span', { class: 'hint', style: 'font-size:11px;' }, '');
    const bookCskhPricePanel = UI.h('div', {
      style: 'display:none;margin-top:8px;padding:8px 10px;border:1px solid var(--ink-600);border-radius:6px;background:var(--ink-800);',
    },
      UI.h('div', { class: 'field-label', style: 'margin-bottom:6px;' },
        UI.h('span', { class: 'lbl' }, 'Giá bán'),
        bookCskhPriceHint),
      UI.h('div', { style: 'display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;' },
        field('Loại giá', bookCskhPriceTypeSelect, '2=Cố định, 1=Trả trước'),
        field('Hướng gọi', bookCskhCallDirSelect, '11=Nội mạng, 12=Ngoại mạng, 13=Quốc tế'),
        field('Đơn giá (VNĐ)', bookCskhUnitPriceInput, 'tự động điền nếu số có dữ liệu giá')));

    function updateBookCskhPriceFromSelection() {
      if (!bookCskhSelectedPhone) return;
      const prices = bookCskhSelectedPhone._full?.prices;
      if (!Array.isArray(prices) || prices.length === 0) return;
      const ptId = Number(bookCskhPriceTypeSelect.value);
      const cdId = Number(bookCskhCallDirSelect.value);
      const match = prices.find(p => p.priceTypeId === ptId && p.callDirectionId === cdId)
                 || prices.find(p => p.callDirectionId === cdId)
                 || prices[0];
      if (match) {
        bookCskhUnitPriceInput.value = match.unitPrice ?? 300000;
        bookCskhPriceHint.textContent = `tự động từ dữ liệu số · từ ${match.minutesFrom ?? 0} đến ${match.minutesTo ?? '∞'} phút`;
      }
    }
    [bookCskhPriceTypeSelect, bookCskhCallDirSelect].forEach(sel =>
      sel.addEventListener('change', updateBookCskhPriceFromSelection));

    function renderBookCskhPhoneList() {
      bookCskhPhoneListBody.innerHTML = '';
      bookCskhPricePanel.style.display = 'none';
      if (bookCskhAvailPhones.length === 0) {
        bookCskhPhoneListBody.appendChild(UI.h('p', { class: 'autoflow-line', style: 'color:var(--ink-300);margin:4px 0;' },
          'Chưa có số — bấm "Tải số" để tìm số CSKH từ kho NCC.'));
        return;
      }
      bookCskhAvailPhones.forEach(r => {
        const radio = UI.h('input', { type: 'radio', name: 'bookCskhPick' });
        if (bookCskhSelectedPhone && bookCskhSelectedPhone._pn === r._pn) radio.checked = true;
        radio.addEventListener('change', () => {
          bookCskhSelectedPhone = r;
          // Populate price panel from phone's data
          const full = r._full || {};
          // Build initial price type options from phone prices if available
          if (Array.isArray(full.prices) && full.prices.length > 0) {
            const first = full.prices[0];
            if (first.priceTypeId) bookCskhPriceTypeSelect.value = String(first.priceTypeId);
            if (first.callDirectionId) bookCskhCallDirSelect.value = String(first.callDirectionId);
            bookCskhUnitPriceInput.value = first.unitPrice ?? 300000;
            bookCskhPriceHint.textContent = `tự động từ dữ liệu số · từ ${first.minutesFrom ?? 0} đến ${first.minutesTo ?? '∞'} phút`;
          } else {
            bookCskhPriceHint.textContent = 'nhập thủ công — số này chưa có thông tin giá';
          }
          bookCskhPricePanel.style.display = 'block';
        });
        const subText = r._full?.operatorName || (r._full?.operatorId ? `NM ${r._full.operatorId}` : '');
        const feeText = r._full?.subscriptionFee
          ? ` · ${Number(r._full.subscriptionFee).toLocaleString('vi-VN')}đ` : '';
        bookCskhPhoneListBody.appendChild(UI.h('label', {
          style: 'display:flex;align-items:center;gap:6px;padding:3px 0;cursor:pointer;',
        }, radio,
          UI.h('span', { class: 'mono', style: 'font-size:13px;' }, r._pn),
          UI.h('span', { class: 'hint' }, subText + feeText)));
      });
      // Auto-select first if nothing selected
      if (!bookCskhSelectedPhone && bookCskhAvailPhones.length > 0) {
        const first = bookCskhPhoneListBody.querySelector('input[type=radio]');
        if (first) first.click();
      }
    }

    function renderBookCskhPagination() {
      bookCskhPaginationBar.innerHTML = '';
      if (bookCskhTotalPages <= 0) return;
      const btn = (label, page, strong, disabled) => {
        const el = UI.h('button', { style: `padding:2px 8px;font-size:12px;border-radius:3px;border:1px solid var(--ink-600);background:${strong?'#1d4ed8':'#374151'};color:#e5e7eb;cursor:${disabled?'default':'pointer'};opacity:${disabled?0.5:1};` }, label);
        if (!disabled) el.addEventListener('click', () => { bookCskhPage = page; loadBookCskhPhones(); });
        return el;
      };
      const from = (bookCskhPage - 1) * bookCskhPageSize + 1;
      const to   = Math.min(bookCskhPage * bookCskhPageSize, bookCskhTotal);
      bookCskhPaginationBar.appendChild(UI.h('span', { class:'hint', style:'white-space:nowrap;' },
        `${from.toLocaleString('vi-VN')}–${to.toLocaleString('vi-VN')} / ${bookCskhTotal.toLocaleString('vi-VN')}`));
      bookCskhPaginationBar.appendChild(btn('‹', bookCskhPage - 1, false, bookCskhPage <= 1));
      const pages = [1];
      if (bookCskhPage > 3) pages.push('...');
      for (let p = Math.max(2, bookCskhPage - 1); p <= Math.min(bookCskhTotalPages - 1, bookCskhPage + 1); p++) pages.push(p);
      if (bookCskhPage < bookCskhTotalPages - 2) pages.push('...');
      if (bookCskhTotalPages > 1) pages.push(bookCskhTotalPages);
      pages.forEach(p => bookCskhPaginationBar.appendChild(typeof p === 'string'
        ? UI.h('span', { class:'hint' }, p)
        : btn(String(p), p, p === bookCskhPage, false)));
      bookCskhPaginationBar.appendChild(btn('›', bookCskhPage + 1, false, bookCskhPage >= bookCskhTotalPages));
      const szSel = UI.h('select', { style:'background:#374151;color:#e5e7eb;border:1px solid #4b5563;border-radius:4px;padding:2px 6px;font-size:12px;cursor:pointer;' },
        ...[25, 50, 100].map(s => { const o = UI.h('option', { value: String(s) }, `${s} / trang`); if (s === bookCskhPageSize) o.selected = true; return o; }));
      szSel.addEventListener('change', () => { bookCskhPageSize = Number(szSel.value); bookCskhPage = 1; loadBookCskhPhones(); });
      bookCskhPaginationBar.appendChild(szSel);
    }

    async function loadBookCskhPhones() {
      const saleEmail = currentSaleEmail();
      if (!saleEmail) { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
      loadBookCskhButton.disabled = true;
      bookCskhStatus.innerHTML = '';
      bookCskhPaginationBar.innerHTML = '';
      bookCskhSelectedPhone = null;
      bookCskhPricePanel.style.display = 'none';
      const addL = txt => { const l = UI.h('div', { class: 'autoflow-line' }, txt); bookCskhStatus.appendChild(l); return l; };
      const line = addL(`⏳ Tải trang ${bookCskhPage}…`);
      try {
        const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
        const prefix = bookCskhPrefixInput.value.trim();
        const resp = await api.generate('cskh.sm-search-phone', {
          smToken, prefix, page: bookCskhPage, pageSize: bookCskhPageSize,
        });
        const d = resp.result.data;
        const phones = d.phones || [];
        const total = d.total || phones.length;
        bookCskhTotal = total;
        bookCskhTotalPages = Math.max(1, Math.ceil(total / bookCskhPageSize));
        bookCskhAvailPhones = (Array.isArray(phones) ? phones : []).map(r => {
          const pn = r.phoneNumber || (Array.isArray(r.phoneNumbers) ? r.phoneNumbers[0] : '') || '';
          return { _pn: pn, price: r.price || r.subscriptionFee || 0, _full: r };
        }).filter(r => r._pn);
        renderBookCskhPhoneList();
        renderBookCskhPagination();
        const matchNote = /^\d{4,11}$/.test(prefix) ? ` (lọc "${prefix}")` : ` · tổng ${total.toLocaleString('vi-VN')}`;
        line.textContent = `✓ ${bookCskhAvailPhones.length} số CSKH trong kho NCC${matchNote}`;
      } catch (err) {
        line.textContent = '✗ ' + (err.message || err);
        line.classList.add('is-error');
      } finally {
        loadBookCskhButton.disabled = false;
      }
    }

    const loadBookCskhButton = UI.h('button', {
      type: 'button', class: 'btn-secondary',
      style: 'padding:5px 14px;font-size:12px;width:auto;background:#1d4ed8;color:#fff;border:none;border-radius:5px;font-weight:600;flex-shrink:0;',
      onclick: () => { bookCskhPage = 1; loadBookCskhPhones(); },
    }, 'Tải số');

    const bookBookCskhButton = UI.h('button', {
      type: 'button', class: 'btn-generate',
      style: 'padding:7px 20px;font-size:13px;font-weight:700;width:auto;background:#16a34a;color:#fff;border:none;border-radius:6px;margin-top:8px;',
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        const taxCode = taxIdInput.value.trim();
        if (!saleEmail)            { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
        if (!taxCode)              { UI.toast('error', 'Cần Mã số thuế KH — điền Mã cơ hội để tự tra'); return; }
        if (!bookCskhSelectedPhone){ UI.toast('error', 'Chọn 1 số CSKH trong danh sách trước'); return; }
        bookBookCskhButton.disabled = true;
        bookCskhStatus.innerHTML = '';
        const addL = (txt, isErr = false) => {
          const l = UI.h('div', { class: 'autoflow-line' + (isErr ? ' is-error' : '') }, txt);
          bookCskhStatus.appendChild(l); return l;
        };
        const phone = bookCskhSelectedPhone;
        const full = phone._full || {};
        const step1 = addL(`⏳ [1/3] Đặt chỗ ${phone._pn} (CSKH)…`);
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          const customerNameVal = smBookCustomerName || taxCode;
          const bookResp = await api.generate('cskh.sm-book-phone', {
            smToken,
            phoneNumber: phone._pn,
            taxCode,
            customerName: customerNameVal,
            saleEmail,
            saleId: Number(smSaleIdInput.value) || 1000772803,
            departmentId: Number(smDeptIdInput.value) || 6596,
            divisionCode: smDivCodeInput.value.trim() || 'FTIDCSMN',
            // cskhInfo — ưu tiên từ dữ liệu số trả về, fallback platform/partner select
            platform: full.platform ?? Number(platformCskhSelect.value),
            operatorId: full.operatorId ?? 0,
            partnerId: full.partnerId ?? Number(partnerCskhSelect.value),
            subscriptionFee: full.subscriptionFee ?? 400000,
            methodBillingType: full.methodBillingType ?? 2,
            brandName: full.brandName || '-',
            // price — từ dropdowns Giá bán
            priceTypeId: Number(bookCskhPriceTypeSelect.value),
            callDirectionId: Number(bookCskhCallDirSelect.value),
            callDirectionName: bookCskhCallDirSelect.selectedOptions[0]?.textContent || 'Nội mạng',
            unitPrice: Number(bookCskhUnitPriceInput.value) || 300000,
            minutesFrom: 0,
            minutesTo: 999999,
          });
          const bd = bookResp.result.data;
          const requestId = bd.requestId || 0;
          const requestCode = bd.requestCode || '';
          step1.textContent = `✓ [1/3] YCBS CSKH: id=${requestId}${requestCode ? ' (' + requestCode + ')' : ''}`;

          // Tự duyệt bằng tài khoản BGĐ nếu có
          const bgdAccountVal = bgdApproverCskhInput.value.trim();
          const step2 = addL(`⏳ [2/3] Chờ duyệt YCBS id=${requestId}…`);
          if (requestId > 0 && bgdAccountVal) {
            try {
              step2.textContent = `⏳ [2/3] Lấy SM token BGĐ (${bgdAccountVal})…`;
              const { token: bgdSmToken } = await getCachedOrFreshSmToken(toLoginEmail(bgdAccountVal));
              step2.textContent = `⏳ [2/3] Duyệt YCBS id=${requestId}…`;
              await api.generate('ivoice.sm-approve-booking', { smToken: bgdSmToken, requestId, requestCode });
              step2.textContent = `✓ [2/3] Duyệt YCBS id=${requestId} thành công`;
            } catch (err2) {
              step2.textContent = `⚠ [2/3] Tự duyệt lỗi (${err2.message || err2}) — duyệt tay trên SM portal`;
            }
          } else {
            step2.textContent = `⚠ [2/3] Không có tài khoản BGĐ — duyệt tay YCBS id=${requestId} trên SM portal`;
          }

          // Sync Nền tảng & Đối tác về đúng giá trị đã dùng khi book
          const effectivePlatform = full.platform ?? Number(platformCskhSelect.value);
          const effectivePartnerId = full.partnerId ?? Number(partnerCskhSelect.value);
          const platformLabel = effectivePlatform === 81 ? 'VOIP' : 'Brandname';
          const partnerLabel = CSKH_PARTNERS.find(pt => pt.id === effectivePartnerId)?.name
            || `partnerId=${effectivePartnerId}`;
          platformCskhSelect.value = String(effectivePlatform);
          partnerCskhSelect.value  = String(effectivePartnerId);

          const l3 = addL(`✓ [3/3] Số ${phone._pn} đã book (${platformLabel} · ${partnerLabel}) — đang tải lại danh sách số CSKH…`);
          UI.toast('success', `YCBS CSKH ✓ — ${phone._pn}`);
          // Auto-load "Tải số CSKH" sau 2s để SM có thời gian sync
          setTimeout(() => {
            availableCskhPhones = []; selectedCskhPhones.clear();
            phoneCskhListBody.innerHTML = '';
            loadPhoneCskhButton.click();
            l3.textContent = `✓ [3/3] Số ${phone._pn} đã book (${platformLabel} · ${partnerLabel}) — xem kết quả "Số CSKH" bên dưới`;
          }, 2000);
        } catch (err) {
          step1.textContent = '✗ [1/3] ' + (err.message || err);
          step1.classList.add('is-error');
        } finally {
          bookBookCskhButton.disabled = false;
        }
      },
    }, 'Đặt chỗ số đã chọn');
    // ── end YCBS CSKH ────────────────────────────────────────────────────────────

    let availableCskhPhones = [];
    const selectedCskhPhones = new Set(); // Set of phoneNumber strings
    const phoneCskhListBody = UI.h('div', { class: 'phone-list-body' },
      UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' },
        'Chọn Nền tảng + Đối tác rồi bấm "Tải số CSKH".'));
    const phoneCskhStatus = UI.h('span', { class: 'hint' }, '');

    function renderPhoneCskhList() {
      phoneCskhListBody.innerHTML = '';
      if (availableCskhPhones.length === 0) {
        phoneCskhListBody.appendChild(UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' },
          'Không có số CSKH nào đã book cho Nền tảng/Đối tác/MST này. Cần book số trước ở màn đầu số.'));
        return;
      }
      availableCskhPhones.forEach((row) => {
        const cb = UI.h('input', { type: 'checkbox' });
        cb.checked = selectedCskhPhones.has(row.phoneNumber);
        cb.addEventListener('change', () => {
          if (cb.checked) selectedCskhPhones.add(row.phoneNumber);
          else selectedCskhPhones.delete(row.phoneNumber);
        });
        const priceText = row.subcriberCharge != null
          ? `${Number(row.subcriberCharge).toLocaleString('vi-VN')}đ/tháng` : '';
        phoneCskhListBody.appendChild(UI.h('label', {
          class: 'd-flex align-items-center gap-2', style: 'padding: 3px 0; cursor: pointer;',
        }, cb,
          UI.h('span', { class: 'mono' }, row.phoneNumber || '(?)'),
          UI.h('span', { class: 'hint' }, priceText)));
      });
      // Mặc định tick tất cả nếu chưa có lựa chọn nào
      if (selectedCskhPhones.size === 0) {
        availableCskhPhones.forEach((row) => selectedCskhPhones.add(row.phoneNumber));
        [...phoneCskhListBody.querySelectorAll('input[type=checkbox]')].forEach((cb) => { cb.checked = true; });
      }
    }

    const loadPhoneCskhButton = UI.h('button', {
      type: 'button', class: 'btn-generate',
      style: 'margin-top: 6px; padding: 6px 14px; font-size: 12px; width: auto;',
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        const taxId = taxIdInput.value.trim();
        if (!saleEmail) { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
        if (!taxId) { UI.toast('error', 'Cần Mã số thuế KH — điền Mã cơ hội trước để tự tra'); return; }
        loadPhoneCskhButton.disabled = true;
        phoneCskhStatus.textContent = '⏳ Đang tải số CSKH…';
        phoneCskhStatus.classList.remove('is-error');
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          const resp = await api.generate('cskh.get-phone-booked', {
            smToken, taxId,
            platform: platformCskhSelect.value,
            partnerId: parseInt(partnerCskhSelect.value, 10),
          });
          availableCskhPhones = resp.result.data.phones || [];
          selectedCskhPhones.clear();
          renderPhoneCskhList();
          phoneCskhStatus.textContent = `✓ ${availableCskhPhones.length} số CSKH đã book`;
        } catch (err) {
          phoneCskhStatus.textContent = '✗ ' + (err.message || err);
          phoneCskhStatus.classList.add('is-error');
        } finally {
          loadPhoneCskhButton.disabled = false;
        }
      },
    }, 'Tải số CSKH');
    // Đổi nền tảng/đối tác → clear danh sách cũ, bắt tải lại
    [platformCskhSelect, partnerCskhSelect].forEach((sel) => sel.addEventListener('change', () => {
      availableCskhPhones = [];
      selectedCskhPhones.clear();
      phoneCskhListBody.innerHTML = '';
      phoneCskhListBody.appendChild(UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' },
        'Đã đổi Nền tảng/Đối tác — bấm "Tải số CSKH" lại.'));
    }));

    const autoApproveCskh = UI.h('input', { type: 'checkbox', checked: true });
    const bgdApproverCskhInput = UI.h('input', {
      class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width: 160px; display: inline-block;',
    });
    const cmApproverCskh = UI.h('input', {
      class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width: 160px; display: inline-block;',
    });
    const deployResultCskh = UI.h('select', { class: 'app-input', style: 'max-width:180px;display:inline-block;' },
      UI.h('option', { value: '' }, '--- Không tự động ---'),
      UI.h('option', { value: '1', selected: true }, 'Thành công'),
      UI.h('option', { value: '2' }, 'Thất bại')
    );
    const deployUserCskh = UI.h('input', {
      class: 'app-input', type: 'text', value: 'duyvm4', style: 'max-width: 160px; display: inline-block;',
    });
    const statusCskh = UI.h('div', { class: 'gen-log' });
    function addLineCskh() {
      const p = UI.h('div', { class: 'autoflow-line' });
      statusCskh.appendChild(p);
      return p;
    }

    // Chuỗi auto duyệt CSKH: cskh.approve-registration (BGĐ) → cskh.cm-execute (new-CM)
    // → registration.approve-cm (old-CM sync BMS v2). Mirror run1800AutoApprove.
    async function runCskhAutoApprove(opportunityId) {
      const bgdEmail = toLoginEmail(bgdApproverCskhInput.value.trim());
      const bgdLine = addLineCskh();
      bgdLine.textContent = `⏳ Đăng nhập BGĐ (${bgdEmail})…`;
      let bgdToken;
      try {
        const { token, cached } = await getCachedOrFreshToken(bgdEmail);
        bgdToken = token;
        bgdLine.textContent = cached ? `✓ Dùng lại token BGĐ (${bgdEmail})` : `✓ Đăng nhập BGĐ thành công (${bgdEmail})`;
      } catch (err) {
        bgdLine.textContent = '✗ Đăng nhập BGĐ lỗi: ' + (err.message || err);
        bgdLine.classList.add('is-error');
        return;
      }

      const approveLine = addLineCskh();
      approveLine.textContent = `⏳ BGĐ duyệt YCHD CSKH (${opportunityId})…`;
      let regCodes = [];
      try {
        const resp = await api.generate('cskh.approve-registration', { bearerToken: bgdToken, opportunityId });
        regCodes = resp.result.data.regCodes || [];
        approveLine.textContent = `✓ BGĐ duyệt xong — CMR: ${regCodes.join(', ')}`;
      } catch (err) {
        approveLine.textContent = '✗ BGĐ duyệt lỗi: ' + (err.message || err);
        approveLine.classList.add('is-error');
        return;
      }
      if (regCodes.length === 0) {
        addLineCskh().textContent = '⚠ Không tìm được CMR code — dừng trước bước CM';
        return;
      }

      const cmEmail = toLoginEmail(cmApproverCskh.value.trim());
      const cmLine = addLineCskh();
      cmLine.textContent = `⏳ Lấy new-CM token (${cmEmail})…`;
      let cmToken;
      try {
        const { token, cached } = await getCachedOrFreshNewCmToken(cmEmail);
        cmToken = token;
        cmLine.textContent = cached ? `✓ Dùng lại new-CM token (${cmEmail})` : `✓ new-CM token OK (${cmEmail})`;
      } catch (err) {
        cmLine.textContent = '✗ Lấy new-CM token lỗi: ' + (err.message || err);
        cmLine.classList.add('is-error');
        return;
      }

      const deployResultCskhVal = deployResultCskh.value;
      const deployUserCskhEmail = toLoginEmail(deployUserCskh.value.trim());
      for (const regCode of regCodes) {
        const line = addLineCskh();
        line.textContent = `⏳ new-CM thực hiện YCHD CSKH ${regCode}…`;
        let contractNo = '';
        try {
          const resp = await api.generate('cskh.cm-execute', { cmToken, regCode });
          const d = resp.result.data;
          contractNo = d.contractNo || '';
          line.textContent = d.skipped
            ? `✓ ${regCode} new-CM đã xong từ trước (HĐ ${contractNo || '?'})`
            : `✓ ${regCode} new-CM xong — HĐ ${contractNo || '?'}`;
        } catch (err) {
          line.textContent = `✗ new-CM chưa finalize ${regCode}: ` + (err.message || err);
          line.classList.add('is-error');
          addLineCskh().textContent = `→ Record CHƯA bị khóa. Vào new-CM duyệt DEM tay cho ${regCode}, hoặc bấm chạy lại.`;
          continue;
        }

        if (deployResultCskhVal && contractNo) {
          const deployLine = addLineCskh();
          deployLine.textContent = `⏳ Tìm phiếu triển khai cho HĐ ${contractNo}…`;
          try {
            const { token: smTok } = await getCachedOrFreshSmToken(deployUserCskhEmail);
            const found = await findDeployForContract(smTok, contractNo, deployLine);
            if (!found) { deployLine.textContent = `⚠ Chưa thấy phiếu triển khai cho HĐ ${contractNo} sau 30s — thử lại thủ công`; continue; }
            deployLine.textContent = `⏳ Triển khai ${found.phoneNumber} (regId=${found.regId})…`;
            const dResp = await api.generate('ivoice.deploy.complete', {
              smToken: smTok, regId: found.regId, registrationType: found.registrationType || 1,
              deployUser: deployUserCskh.value.trim(), deployType: parseInt(deployResultCskhVal),
            });
            const dd = dResp.result.data;
            deployLine.textContent = `✓ Triển khai ${found.phoneNumber} ${deployResultCskhVal==='1'?'Thành công':'Thất bại'} — JobID: ${dd.jobId||'?'}`;
            if (deployResultCskhVal === '1') {
              const w = addLineCskh(); w.textContent = `⚠ Vào menu Lịch sử cấu hình kiểm tra lại job ${dd.jobId||''}`;
              w.style.color = '#faad14';
            }
          } catch (err) {
            const el = addLineCskh(); el.textContent = `✗ Triển khai lỗi: ${err.message||err}`; el.classList.add('is-error');
          }
        }
      }
    }

    const submitCskhButton = UI.h('button', {
      class: 'btn-generate', type: 'button',
      onclick: async () => {
        statusCskh.innerHTML = '';
        const saleEmail = currentSaleEmail();
        const opportunityId = opportunityCodeInput.value.trim();
        const registrationId = parseInt(registrationIdInput.value, 10);
        const taxId = taxIdInput.value.trim();
        let serviceId = parseInt(serviceIdCskhInput.value, 10);
        const districtId = parseInt(districtIdCskhInput.value, 10);
        if (!saleEmail || !opportunityId || !registrationId) {
          addLineCskh().textContent = '✗ Điền Tài khoản Sale + Mã cơ hội (đợi tra cứu tự động xong)';
          return;
        }
        // serviceId chưa có (auto-fetch lúc tra cứu bị lỗi/chạy chưa xong) → lấy lại on-demand
        if (!serviceId) {
          const svcLine = addLineCskh();
          svcLine.textContent = '⏳ Lấy Service ID (GET /registration/{id})…';
          await fetchServiceIdCskh(saleEmail, registrationId);
          serviceId = parseInt(serviceIdCskhInput.value, 10);
          if (!serviceId) {
            svcLine.textContent = '✗ Không lấy được Service ID từ GET /registration/' + registrationId + ' (.data.serviceId trống) — kiểm tra registrationId/token rồi điền tay';
            svcLine.classList.add('is-error');
            return;
          }
          svcLine.textContent = '✓ Service ID = ' + serviceId;
        }
        if (!districtId) { addLineCskh().textContent = '✗ Điền District ID cho địa chỉ thanh toán (vd: 1000009712)'; return; }
        if (!wardSelect.value) { addLineCskh().textContent = '✗ Chưa chọn Phường/Xã triển khai — tải danh sách rồi chọn'; return; }
        const pickedPhones = [...selectedCskhPhones].map((pn) => availableCskhPhones.find((r) => r.phoneNumber === pn)).filter(Boolean);
        if (!pickedPhones.length) { addLineCskh().textContent = '✗ Chưa tick số CSKH nào — bấm "Tải số CSKH" rồi tick ít nhất 1 số'; return; }
        submitCskhButton.disabled = true;
        try {
          const bmsLine = addLineCskh();
          bmsLine.textContent = `⏳ Lấy BMS token (${saleEmail})…`;
          const { token: bmsToken, cached: bmsCached } = await getCachedOrFreshToken(saleEmail);
          bmsLine.textContent = bmsCached ? '✓ Dùng lại BMS token' : '✓ BMS token OK';

          const smLine = addLineCskh();
          smLine.textContent = `⏳ Lấy SM token (${saleEmail})…`;
          const { token: smToken, cached: smCached } = await getCachedOrFreshSmToken(saleEmail);
          smLine.textContent = smCached ? '✓ Dùng lại SM token' : '✓ SM token OK';

          const deployDateVal = (() => {
            const d = deployDateInput.value.trim();
            const m = d.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
            return m ? `${m[3]}-${m[1]}-${m[2]}` : d;
          })();
          const commonParams = {
            bmsToken, smToken, opportunityId, registrationId, taxId, serviceId,
            saleName: saleInput.value.trim(),
            platform: platformCskhSelect.value, partnerId: parseInt(partnerCskhSelect.value, 10),
            packageProfile: parseInt(packageProfileCskhInput.value, 10) || 1,
            autoCall: parseInt(autoCallCskhSelect.value, 10) || 0,
            locationId: locationSelect.value, locationName: locationSelect.selectedOptions[0].textContent,
            wardId: parseInt(wardSelect.value, 10),
            wardName: wardSelect.selectedOptions[0] ? wardSelect.selectedOptions[0].textContent : '',
            districtId, locationNumber: locationNumberInput.value.trim(), deployDate: deployDateVal,
            contactName: contactNameInput.value.trim(), contactPhone: contactPhoneInput.value.trim(),
            contactEmail: contactEmailInput.value.trim(),
            billingName: billingCskhName.value.trim(), billingEmail: billingCskhEmail.value.trim() || saleEmail,
            billingPhone: billingCskhPhone.value.trim(),
            techName: techCskhName.value.trim(), techEmail: techCskhEmail.value.trim() || saleEmail,
            techPhone: techCskhPhone.value.trim(),
            feeContract: parseInt(feeContractInput.value, 10) || 0,
            monthlyFeeContract: parseInt(monthlyFeeContractInput.value, 10) || 0,
            dateContractMonth: parseInt(dateContractMonthInput.value, 10) || 1,
            limitCreditDay: parseInt(limitCreditDayInput.value, 10) || 30,
            effectiveDate: effectiveDateCskh.value.trim(),
            ipMain: ipMainCskhInput.value.trim(), portMain: portMainCskhInput.value.trim(),
            ipMainType: parseInt(ipMainTypeCskhSelect.value, 10) || 1,
            maxValue: parseInt(maxValueCskhInput.value, 10) || 2000000,
            priceJson: priceJsonCskhInput.value.trim() || '[]', isManyPrices: 0,
          };
          for (const phoneRow of pickedPhones) {
            const insertLine = addLineCskh();
            insertLine.textContent = `⏳ Tạo YCHD CSKH — số ${phoneRow.phoneNumber}…`;
            try {
              const resp = await api.generate('cskh.insert-registration', {
                ...commonParams,
                selectedPhoneNumber: phoneRow.phoneNumber,
                selectedPhoneCharge: phoneRow.subcriberCharge || 0,
              });
              const d = resp.result.data;
              insertLine.textContent = `✓ YCHD CSKH tạo xong — số ${d.phoneNumber} · ${d.status}`;
              UI.toast('success', `Tạo YCHD CSKH ✓ — ${d.phoneNumber}`);
            } catch (err) {
              insertLine.textContent = `✗ ${phoneRow.phoneNumber}: ` + (err.message || err);
              insertLine.classList.add('is-error');
              UI.toast('error', `YCHD CSKH lỗi (${phoneRow.phoneNumber}): ` + (err.message || err));
            }
          }
          if (autoApproveCskh.checked) {
            await runCskhAutoApprove(opportunityId);
          }
        } catch (err) {
          const l = addLineCskh();
          l.textContent = '✗ Lỗi: ' + (err.message || err);
          l.classList.add('is-error');
          UI.toast('error', 'Tạo YCHD CSKH lỗi: ' + (err.message || err));
        } finally {
          submitCskhButton.disabled = false;
        }
      },
    }, 'Tạo YCHD CSKH');

    const formCskhBody = UI.h('div', { class: 'gen-body' },

      // ── Đặt chỗ số CSKH từ kho NCC (mặc định mở) ────────────────────────
      foldable(bookCskhSectionLabel,
        UI.h('div', null,
          UI.h('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:6px;' },
            bookCskhPrefixInput,
            loadBookCskhButton),
          UI.h('div', { style: 'max-height:280px;overflow-y:auto;border:1px solid var(--ink-700);border-radius:4px;padding:6px 10px;margin:4px 0 2px;' }, bookCskhPhoneListBody),
          bookCskhPaginationBar,
          bookCskhPricePanel,
          bookBookCskhButton,
          bookCskhStatus), true),

      foldable('Thông tin hợp đồng & triển khai',
        UI.h('div', null,
          UI.h('div', { class: 'field-grid-3' },
            field('Service ID', serviceIdCskhInput, 'GET /registration/{id} → .data.serviceId'),
            cskhContractSlot,
            field('Ngày hiệu lực HĐ (YYYY-MM-DD)', effectiveDateCskh)),
          UI.h('div', { class: 'field-grid-3' },
            cskhDeploySlot,
            field('District ID (địa chỉ thanh toán)', districtIdCskhInput, 'ward-id của billing address — vd: 1000009712'),
            field('Auto Call', autoCallCskhSelect)))),
      foldable('Nền tảng & Đối tác — chọn số cho YCHD',
        UI.h('div', null,
          UI.h('div', { class: 'field-grid-3', style: 'margin-bottom:8px;' },
            field('Nền tảng', platformCskhSelect, '81=VOIP, 82=Brandname'),
            field('Đối tác triển khai', partnerCskhSelect, 'ViHAT=2 (đã xác nhận có số)'),
            field('Gói Profile (CC/SPS)', packageProfileCskhInput, '1 = KH bình thường')),
          UI.h('label', { class: 'd-block' },
            UI.h('div', { class: 'field-label' },
              UI.h('span', { class: 'lbl' }, 'Số CSKH'),
              phoneCskhStatus),
            UI.h('div', { style: 'margin-top: 6px;' }, loadPhoneCskhButton),
            UI.h('div', { style: 'margin-top: 8px;' }, phoneCskhListBody)))),
      foldable('Cấu hình kết nối (SIP)',
        UI.h('div', { class: 'field-grid-3' },
          field('IP kết nối', ipMainCskhInput),
          field('Port SIP', portMainCskhInput),
          field('Loại đường truyền', ipMainTypeCskhSelect),
          field('Hạn mức sử dụng (VNĐ)', maxValueCskhInput))),
      foldable('Liên hệ thu cước',
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', billingCskhName),
          field('SĐT', billingCskhPhone),
          field('Email', billingCskhEmail))),
      foldable('Liên hệ kỹ thuật',
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', techCskhName),
          field('SĐT', techCskhPhone),
          field('Email', techCskhEmail))),
      UI.h('label', { class: 'd-flex align-items-center gap-2', style: 'padding: 10px 0; border-top: 1px solid var(--ink-700); margin-top: 6px;' },
        autoApproveCskh,
        UI.h('span', { class: 'lbl' }, 'Tự động BGĐ duyệt + DEM/CM ghi nhận sau khi tạo (hành động thật, mặc định tắt)')),
      UI.h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:4px 0 0;' },
        field('BGĐ DUYỆT', bgdApproverCskhInput),
        field('DEM/CM GHI NHẬN', cmApproverCskh),
        field('KẾT QUẢ TRIỂN KHAI', deployResultCskh, 'Không tự động = chỉ tạo YCHD; Thành công = full cấu hình; Thất bại = cấu hình lỗi'),
        field('NGƯỜI THỰC HIỆN TRIỂN KHAI', deployUserCskh)
      ),
      statusCskh);
    // ── end CSKH form ───────────────────────────────────────────────────────────

    // ── OnCallCX (SM) form ──────────────────────────────────────────────────────
    // serviceGroup=13000 (Tổng đài) / serviceType=13007 (OnCallCX). Capture live
    // 2026-11-27 (xem memory/api-contracts.md §SM). GET-side đã wire (gói / validate
    // email / đầu số theo HĐ Voice). POST wired 2026-11-28 via sm.oncallcx.insert-registration.
    const btnSmStyle = 'margin-top: 6px; padding: 6px 14px; font-size: 12px; width: auto;';
    const statusOncallcx = UI.h('div', { class: 'gen-log' });
    function addLineOncallcx() { const p = UI.h('div', { class: 'autoflow-line' }); statusOncallcx.appendChild(p); return p; }

    // Service ID cho OnCallCX (auto-fetch khi tra cứu cơ hội)
    const serviceIdOncallInput = UI.h('input', { class: 'app-input', type: 'number', value: '0',
      placeholder: 'tự động lấy sau khi điền Mã cơ hội' });
    const districtIdOncallInput = UI.h('input', { class: 'app-input', type: 'number', value: '1000009712',
      placeholder: 'vd: 1000009712 — ward-id của địa chỉ thanh toán' });
    const effectiveDateOncall = UI.h('input', { class: 'app-input', type: 'text',
      value: (() => { const d = new Date(Date.now() - 86400000); return d.toISOString().substring(0, 10); })() });
    const billingOncallName  = UI.h('input', { class: 'app-input', type: 'text', value: randVnName() });
    const billingOncallPhone = UI.h('input', { class: 'app-input', type: 'text', value: randVnPhone() });
    const billingOncallEmail = UI.h('input', { class: 'app-input', type: 'email', placeholder: 'để trống → dùng email Sale' });
    const techOncallName  = UI.h('input', { class: 'app-input', type: 'text', value: randVnName() });
    const techOncallPhone = UI.h('input', { class: 'app-input', type: 'text', value: randVnPhone() });
    const techOncallEmail = UI.h('input', { class: 'app-input', type: 'email', placeholder: 'để trống → dùng email Sale' });

    async function fetchServiceIdOncall(saleEmail, registrationId) {
      try {
        const { token } = await getCachedOrFreshToken(saleEmail);
        const resp = await api.proxy('registration/' + registrationId, token);
        const sid = resp?.data?.serviceId;
        if (sid) { serviceIdOncallInput.value = String(sid); }
      } catch (_) { /* silent */ }
    }

    let oncallPacks = [];
    const packOncallSelect = UI.h('select', { class: 'app-select' },
      UI.h('option', { value: '' }, '— bấm "Tải gói dịch vụ" —'));
    const packOncallStatus = UI.h('span', { class: 'hint' }, '');
    const loadPacksOncallButton = UI.h('button', {
      type: 'button', class: 'btn-generate', style: btnSmStyle,
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        if (!saleEmail) { packOncallStatus.textContent = '✗ Điền Tài khoản Sale'; return; }
        loadPacksOncallButton.disabled = true;
        try {
          packOncallStatus.textContent = '⏳ Lấy SM token…';
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          packOncallStatus.textContent = '⏳ Tải gói dịch vụ…';
          const meta = currentServiceMeta();
          let resp;
          const packPrefix = smDedicatedPrefix();
          if (packPrefix) {
            resp = await api.generate(packPrefix + '.service-packs', { smToken });
          } else {
            const svcType = parseInt(meta?.serviceType, 10) || 13007;
            resp = await api.generate('sm.service-packs', { smToken, serviceType: svcType, serviceGroup: 13000 });
          }
          oncallPacks = resp.result.data.packs || [];
          packOncallSelect.innerHTML = '';
          packOncallSelect.appendChild(UI.h('option', { value: '' }, '— chọn gói —'));
          oncallPacks.forEach((pk, i) => {
            const o = pk.other || {};
            const price = (o.unitPrice || 0).toLocaleString('vi-VN');
            packOncallSelect.appendChild(UI.h('option', { value: String(i) }, `${pk.name} — ${price}đ/th`));
          });
          packOncallStatus.textContent = `✓ ${oncallPacks.length} gói`;
        } catch (err) { packOncallStatus.textContent = '✗ ' + (err.message || err); }
        finally { loadPacksOncallButton.disabled = false; }
      },
    }, 'Tải gói dịch vụ');

    const qtyOncallInput    = UI.h('input', { class: 'app-input', type: 'number', value: '1' });
    const monthsOncallInput = UI.h('input', { class: 'app-input', type: 'number', value: '1' });
    const vatOncallInput    = UI.h('input', { class: 'app-input', type: 'number', value: '10' });

    const emailCrmOncallInput  = UI.h('input', { class: 'app-input', type: 'email', value: randEmail('oncall'), placeholder: 'email user CRM/CX' });
    const emailCrmOncallStatus = UI.h('span', { class: 'hint' }, '');
    const validateEmailOncallButton = UI.h('button', {
      type: 'button', class: 'btn-generate', style: btnSmStyle,
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        const refCode = refCodeInput.value.trim();
        const email = emailCrmOncallInput.value.trim();
        if (!saleEmail || !refCode || !email) { emailCrmOncallStatus.textContent = '✗ Cần Sale + RefCode (tra cứu) + Email'; return; }
        validateEmailOncallButton.disabled = true;
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          const vGen = smDedicatedPrefix() ? smDedicatedPrefix() + '.validate-email' : 'sm.oncall-validate-email';
          const resp = await api.generate(vGen, { smToken, refCode, email });
          const d = resp.result.data;
          emailCrmOncallStatus.textContent = d.isValid ? '✓ Email hợp lệ' : ('✗ ' + (d.message || 'không hợp lệ'));
        } catch (err) { emailCrmOncallStatus.textContent = '✗ ' + (err.message || err); }
        finally { validateEmailOncallButton.disabled = false; }
      },
    }, 'Validate email');

    const modemOncallInput = UI.h('input', { class: 'app-input', type: 'text', value: 'KH-stg', placeholder: 'thông tin modem kênh truyền tại site KHG' });

    // Domain fields — form Tổng đài OnCall (13002) có thêm: Loại domain (FTI/KHG),
    // Email server, Domain, CRM domain. Mặc định FTI domain (khỏi cần Certification).
    const domainTypeOncallSelect = UI.h('select', { class: 'app-select' },
      UI.h('option', { value: 'FTI domain', selected: true }, 'FTI domain'),
      UI.h('option', { value: 'KHG domain' }, 'KHG domain'));
    // Auto-fill dữ liệu hợp lệ cho các field domain (user request 2026-11-30): sinh
    // 1 domain ngẫu nhiên nhất quán rồi suy ra email server / CRM domain.
    const randOncallDomain = `oncall${Math.floor(Math.random() * 90000) + 10000}.khg-stg.vn`;
    const emailServerOncallInput = UI.h('input', { class: 'app-input', type: 'text', value: `mail.${randOncallDomain}`, placeholder: 'thông tin email server' });
    const domainOncallInput      = UI.h('input', { class: 'app-input', type: 'text', value: randOncallDomain, placeholder: 'domain' });
    const crmDomainOncallInput   = UI.h('input', { class: 'app-input', type: 'text', value: `crm.${randOncallDomain}`, placeholder: 'CRM domain' });

    let oncallPhones = [];
    let selectedOncallPhone = null; // { phoneNumber, ... }
    const voiceContractOncallInput = UI.h('input', { class: 'app-input', type: 'text', placeholder: 'vd SGV018050 — HĐ iVoice còn đầu số của KH' });
    const phoneOncallStatus = UI.h('span', { class: 'hint' }, '');
    const phoneOncallListBody = UI.h('div', { style: 'margin-top:6px;' });

    function renderOncallPhoneList() {
      phoneOncallListBody.innerHTML = '';
      if (!oncallPhones.length) {
        phoneOncallListBody.appendChild(UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' },
          'Không có đầu số nào — kiểm tra lại số HĐ Voice.'));
        return;
      }
      oncallPhones.forEach((ph) => {
        const radio = UI.h('input', { type: 'radio', name: 'phoneOncallPick' });
        if (selectedOncallPhone && selectedOncallPhone.phoneNumber === ph.phoneNumber) radio.checked = true;
        radio.addEventListener('change', () => { selectedOncallPhone = ph; });
        phoneOncallListBody.appendChild(UI.h('label', {
          class: 'd-flex align-items-center gap-2', style: 'padding: 3px 0; cursor: pointer;',
        }, radio, UI.h('span', { class: 'mono' }, ph.phoneNumber || JSON.stringify(ph))));
      });
      if (!selectedOncallPhone && oncallPhones.length > 0) {
        selectedOncallPhone = oncallPhones[0];
        const firstRadio = phoneOncallListBody.querySelector('input[type=radio]');
        if (firstRadio) firstRadio.checked = true;
      }
    }

    const loadPhoneOncallButton = UI.h('button', {
      type: 'button', class: 'btn-generate', style: btnSmStyle,
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        const contract = voiceContractOncallInput.value.trim();
        if (!saleEmail || !contract) { phoneOncallStatus.textContent = '✗ Cần Sale + Số HĐ Voice'; return; }
        loadPhoneOncallButton.disabled = true;
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          phoneOncallStatus.textContent = '⏳ Tải đầu số…';
          const phGen = smDedicatedPrefix() ? smDedicatedPrefix() + '.phone-by-contract' : 'sm.oncall-phone-by-contract';
          const resp = await api.generate(phGen, { smToken, contract });
          oncallPhones = resp.result.data.phones || [];
          selectedOncallPhone = null;
          renderOncallPhoneList();
          if (!oncallPhones.length) {
            phoneOncallStatus.textContent = '✗ HĐ không còn đầu số (hoặc sai KH)';
          } else {
            phoneOncallStatus.textContent = `✓ ${oncallPhones.length} đầu số`;
          }
        } catch (err) { phoneOncallStatus.textContent = '✗ ' + (err.message || err); }
        finally { loadPhoneOncallButton.disabled = false; }
      },
    }, 'Tải đầu số');

    const autoApproveOncall = UI.h('input', { type: 'checkbox', checked: true });
    const oncallDeployResult = UI.h('select', { class: 'app-input', style: 'max-width:160px;display:inline-block;' },
      UI.h('option', { value: '' }, '--- Không tự động ---'),
      UI.h('option', { value: '1', selected: true }, 'Thành công'),
      UI.h('option', { value: '2' }, 'Thất bại'));
    const bgdApproverOncallInput = UI.h('input', {
      class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width: 160px; display: inline-block;',
    });
    const cmApproverOncallInput = UI.h('input', {
      class: 'app-input', type: 'text', value: 'duyvm4', style: 'max-width: 160px; display: inline-block;',
    });
    const oncallDeployUser = UI.h('input', {
      class: 'app-input', type: 'text', value: 'duyvm4', style: 'max-width:160px;display:inline-block;',
    });

    // Full approve flow CHUNG (BGĐ duyệt → new-CM/DEM execute → old-CM sync BMS v2)
    // — dùng cho mọi dịch vụ SM (OnCallCX + nhóm sd generic). Nhận opts:
    //   { bgdEmail, cmEmail, addLine, svcLabel }. Tái dùng generator chung:
    //   registration.approve-bms (BGĐ) · cskh.cm-execute (new-CM/DEM) · registration.approve-cm (sync).
    async function runSmAutoApprove(opportunityId, opts) {
      const { bgdEmail, cmEmail, addLine, svcLabel, skipOldCm = true,
              autoCompleteDeploy = false, deployUserEmail = null,
              deployResult = 1,
              targetRegistrationId = 0 } = opts;

      // ── Bước 1: BGĐ duyệt ──────────────────────────────────────────────────
      const bgdLine = addLine();
      bgdLine.textContent = `⏳ Đăng nhập BGĐ (${bgdEmail})…`;
      let bgdToken;
      try {
        const { token, cached } = await getCachedOrFreshToken(bgdEmail);
        bgdToken = token;
        bgdLine.textContent = cached ? `✓ Dùng lại token BGĐ (${bgdEmail})` : `✓ Đăng nhập BGĐ thành công (${bgdEmail})`;
      } catch (err) {
        bgdLine.textContent = '✗ Đăng nhập BGĐ lỗi: ' + (err.message || err);
        bgdLine.classList.add('is-error');
        return;
      }

      const approveLine = addLine();
      approveLine.textContent = `⏳ BGĐ duyệt YCHD ${svcLabel} (${opportunityId})…`;
      let regCodes = [];
      try {
        const resp = await api.generate('registration.approve-bms', { bearerToken: bgdToken, opportunityId, targetRegistrationId });
        regCodes = resp.result.data.regCodes || [];
        approveLine.textContent = `✓ BGĐ duyệt xong — CMR: ${regCodes.join(', ')}`;
      } catch (err) {
        approveLine.textContent = '✗ BGĐ duyệt lỗi: ' + (err.message || err);
        approveLine.classList.add('is-error');
        return;
      }
      if (regCodes.length === 0) {
        addLine().textContent = '⚠ Không tìm được CMR code — dừng trước bước CM';
        return;
      }

      // ── Bước 2: new-CM execute (tạo HĐ, trigger DEM → BMS sync) ───────────
      const newCmLine = addLine();
      newCmLine.textContent = `⏳ Lấy new-CM token (${cmEmail})…`;
      let newCmToken;
      try {
        const { token, cached } = await getCachedOrFreshNewCmToken(cmEmail);
        newCmToken = token;
        newCmLine.textContent = cached ? `✓ Dùng lại new-CM token (${cmEmail})` : `✓ new-CM token OK (${cmEmail})`;
      } catch (err) {
        newCmLine.textContent = '✗ Lấy new-CM token lỗi: ' + (err.message || err);
        newCmLine.classList.add('is-error');
        return;
      }

      // ── Bước 3: old-CM token — bỏ qua cho SM (new-CM đã sync BMS v2 rồi) ──
      let oldCmToken = null;
      if (!skipOldCm) {
        const oldCmLine = addLine();
        oldCmLine.textContent = `⏳ Lấy old-CM token (${cmEmail}) để sync BMS v2…`;
        try {
          const { token, cached } = await getCachedOrFreshCmToken(cmEmail);
          oldCmToken = token;
          oldCmLine.textContent = cached ? `✓ Dùng lại old-CM token (${cmEmail})` : `✓ old-CM token OK (${cmEmail})`;
        } catch (err) {
          oldCmLine.textContent = '⚠ Lấy old-CM token lỗi (bỏ qua sync BMS v2): ' + (err.message || err);
          oldCmLine.classList.add('is-error');
        }
      }

      // ── Chạy từng CMR code ─────────────────────────────────────────────────
      const contractNosForDeploy = [];
      for (const regCode of regCodes) {
        // new-CM execute: tạo HĐ, trigger DEM approval, sync DEM→BMS
        const execLine = addLine();
        execLine.textContent = `⏳ new-CM thực hiện YCHD ${svcLabel} ${regCode}…`;
        let newCmDone = false;
        try {
          const resp = await api.generate('sm.sd.cm-execute', { cmToken: newCmToken, regCode });
          const d = resp.result.data;
          execLine.textContent = d.skipped
            ? `✓ ${regCode} new-CM đã xong từ trước (HĐ ${d.contractNo || '?'})`
            : `✓ ${regCode} new-CM xong — HĐ ${d.contractNo || '?'}`;
          newCmDone = true;
          if (d.contractNo) contractNosForDeploy.push(d.contractNo);
        } catch (err) {
          execLine.textContent = `✗ new-CM chưa finalize ${regCode}: ` + (err.message || err);
          execLine.classList.add('is-error');
          addLine().textContent = `→ Record CHƯA bị khóa. Vào new-CM duyệt DEM tay cho ${regCode}, hoặc dùng nút "Sync CM → BMS v2" sau khi DEM duyệt.`;
        }

        // old-CM sync BMS v2 — chỉ chạy khi new-CM đã finalize
        if (newCmDone && oldCmToken) {
          const syncLine = addLine();
          syncLine.textContent = `⏳ Sync BMS v2 (old-CM) cho ${regCode}…`;
          try {
            const resp = await api.generate('registration.approve-cm', { cmToken: oldCmToken, regCode });
            const d = resp.result.data;
            syncLine.textContent = d.skipped
              ? `✓ BMS v2 đã sync từ trước — HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'}`
              : `✓ BMS v2 sync xong — HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'}`;
          } catch (err) {
            syncLine.textContent = `✗ Sync BMS v2 lỗi ${regCode}: ` + (err.message || err);
            syncLine.classList.add('is-error');
          }
        }
      }

      // ── Bước 5: Hoàn tất phiếu triển khai (optional, ngưởi thực hiện = deployUser) ──
      if (autoCompleteDeploy && deployUserEmail) {
        const deployUserLine = addLine();
        deployUserLine.textContent = `⏳ Lấy SM token người thực hiện (${deployUserEmail})…`;
        let smToken;
        try {
          const resp = await api.generate('auth.get-sm-token-api', { username: deployUserEmail, password: DEFAULT_OTP_PASSWORD });
          smToken = resp.result.data.accessToken || resp.result.data.smToken;
          if (!smToken) throw new Error('response không có accessToken');
          deployUserLine.textContent = `✓ SM token người thực hiện OK (${deployUserEmail})`;
        } catch (err) {
          deployUserLine.textContent = '✗ Lấy SM token lỗi (bỏ qua hoàn tất): ' + (err.message || err);
          deployUserLine.classList.add('is-error');
          return;
        }

        // Tìm deployCodes theo contractNo (lấy từ bước new-CM). API search = số HĐ ra chính xác.
        if (contractNosForDeploy.length === 0) {
          addLine().textContent = '⚠ Không có số HĐ từ bước new-CM → bỏ qua hoàn tất triển khai';
          return;
        }
        for (const contractNo of contractNosForDeploy) {
          const lookupLine = addLine();
          lookupLine.textContent = `⏳ Tìm deployCode ${svcLabel} theo HĐ ${contractNo}…`;
          let deployCodes = [];
          try {
            const r = await api.generate('sm.sd.list-deploys', { smToken, search: contractNo });
            deployCodes = r.result.data.deployCodes || [];
            lookupLine.textContent = `✓ Tìm thấy ${deployCodes.length} phiếu triển khai: ${deployCodes.join(', ')}`;
          } catch (err) {
            lookupLine.textContent = `✗ Lookup deploys lỗi: ` + (err.message || err);
            lookupLine.classList.add('is-error');
            continue;
          }

          for (const deployCode of deployCodes) {
            const cLine = addLine();
            cLine.textContent = `⏳ Hoàn tất phiếu triển khai ${deployCode}…`;
            try {
              const resp = await api.generate('sm.sd.complete-deploy', { smToken, deployCode, result: deployResult });
              const d = resp.result.data;
              cLine.textContent = d.skipped
                ? `✓ ${deployCode} đã hoàn tất trước — HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'}`
                : `✓ ${deployCode} HOÀN TẤT — HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'} (${d.resultName})`;
            } catch (err) {
              cLine.textContent = `✗ Hoàn tất ${deployCode} lỗi: ` + (err.message || err);
              cLine.classList.add('is-error');
            }
          }
        }
      }
    }

    // Wrapper giữ tương thích form OnCallCX (đọc input approver của form oncall).
    async function runOncallcxAutoApprove(opportunityId, targetRegistrationId) {
      return runSmAutoApprove(opportunityId, {
        bgdEmail: toLoginEmail(bgdApproverOncallInput.value.trim()),
        cmEmail: toLoginEmail(cmApproverOncallInput.value.trim()),
        addLine: addLineOncallcx, svcLabel: 'OnCallCX',
        autoCompleteDeploy: oncallDeployResult.value !== '',
        deployResult: parseInt(oncallDeployResult.value) || 1,
        deployUserEmail: toLoginEmail(oncallDeployUser.value.trim()),
        targetRegistrationId: targetRegistrationId || 0,
      });
    }

    const submitOncallcxButton = UI.h('button', {
      class: 'btn-generate', type: 'button',
      onclick: async () => {
        statusOncallcx.innerHTML = '';
        const saleEmail = currentSaleEmail();
        const opportunityId = opportunityCodeInput.value.trim();
        const registrationId = parseInt(registrationIdInput.value, 10);
        const taxId = taxIdInput.value.trim();
        let serviceId = parseInt(serviceIdOncallInput.value, 10);
        const meta = currentServiceMeta();
        const svcType = parseInt(meta?.serviceType, 10) || 13007;
        const isOncallCx = meta?.value === 'oncallcx';

        if (!saleEmail || !opportunityId || !registrationId) {
          addLineOncallcx().textContent = '✗ Điền Tài khoản Sale + Mã cơ hội (đợi tra cứu tự động xong)';
          return;
        }

        // serviceId chưa có → lấy lại on-demand
        if (!serviceId) {
          const svcLine = addLineOncallcx();
          svcLine.textContent = '⏳ Lấy Service ID (GET /registration/{id})…';
          await fetchServiceIdOncall(saleEmail, registrationId);
          serviceId = parseInt(serviceIdOncallInput.value, 10);
          if (!serviceId) {
            svcLine.textContent = '✗ Không lấy được Service ID từ GET /registration/' + registrationId + ' — điền tay vào ô Service ID';
            svcLine.classList.add('is-error');
            return;
          }
          svcLine.textContent = '✓ Service ID = ' + serviceId;
        }

        // Validate pack selection
        const packIdx = packOncallSelect.value;
        const chosenPack = packIdx !== '' ? oncallPacks[parseInt(packIdx, 10)] : null;
        if (!chosenPack) {
          addLineOncallcx().textContent = '✗ Chưa chọn gói dịch vụ — bấm "Tải gói dịch vụ" rồi chọn 1 gói';
          return;
        }

        const emailCrmCx = emailCrmOncallInput.value.trim();
        if (!emailCrmCx) {
          addLineOncallcx().textContent = '✗ Chưa điền Email user CRM/CX';
          return;
        }

        const ivoiceContract = voiceContractOncallInput.value.trim();
        // Đầu số iVoice chỉ BẮT BUỘC với OnCallCX (13007). Tổng đài OnCall (13002)
        // và các loại oncall khác: đính kèm đầu số là tuỳ chọn.
        if (isOncallCx && !ivoiceContract) {
          addLineOncallcx().textContent = '✗ Chưa điền Số HĐ Voice — cần để tải đầu số';
          return;
        }

        if (isOncallCx && !selectedOncallPhone) {
          addLineOncallcx().textContent = '✗ Chưa chọn đầu số — bấm "Tải đầu số" rồi chọn 1 đầu số';
          return;
        }

        submitOncallcxButton.disabled = true;
        try {
          const bmsLine = addLineOncallcx();
          bmsLine.textContent = `⏳ Lấy BMS token (${saleEmail})…`;
          const { token: bmsToken, cached: bmsCached } = await getCachedOrFreshToken(saleEmail);
          bmsLine.textContent = bmsCached ? '✓ Dùng lại BMS token' : '✓ BMS token OK';

          const smLine = addLineOncallcx();
          smLine.textContent = `⏳ Lấy SM token (${saleEmail})…`;
          const { token: smToken, cached: smCached } = await getCachedOrFreshSmToken(saleEmail);
          smLine.textContent = smCached ? '✓ Dùng lại SM token' : '✓ SM token OK';

          const packOther = chosenPack.other || {};
          const packId    = chosenPack.id || packOther.id || 0;
          const packName  = chosenPack.name || '';
          const packPrice = packOther.unitPrice || packOther.price || 0;
          const packIdentifier = packOther.packageIdentifier || packOther.identifier || '1';

          const insertLine = addLineOncallcx();
          const svcLabel = (meta?.label || 'OnCallCX').replace(' (SM)', '');
          insertLine.textContent = `⏳ Tạo YCHD ${svcLabel} cho ${opportunityId} (registrationId=${registrationId})…`;
          // Mỗi dịch vụ 1 generator RIÊNG (dễ quản lý luồng). Fallback = generator
          const genType = 'sm.oncall.insert-registration';
          const resp = await api.generate(genType, {
            bmsToken, smToken,
            serviceType: svcType,
            opportunityId, registrationId, taxId, serviceId,
            saleName: saleInput.value.trim(),
            packId, packName, packPrice, packIdentifier,
            qty: parseInt(qtyOncallInput.value, 10) || 1,
            months: parseInt(monthsOncallInput.value, 10) || 1,
            vat: parseInt(vatOncallInput.value, 10) || 10,
            emailCrmCx,
            modemInfo: modemOncallInput.value.trim() || 'KH-stg',
            emailServer: emailServerOncallInput.value.trim(),
            domain: domainOncallInput.value.trim(),
            crmDomain: crmDomainOncallInput.value.trim(),
            domainType: domainTypeOncallSelect.value || 'FTI domain',
            ivoiceContract,
            ivoicePhoneNumber: selectedOncallPhone?.phoneNumber || '',
            locationId: 8,
            billingName: billingOncallName.value.trim(),
            billingEmail: billingOncallEmail.value.trim() || saleEmail,
            billingPhone: billingOncallPhone.value.trim(),
            districtId: parseInt(districtIdOncallInput.value, 10) || 1000009712,
            techName: techOncallName.value.trim(),
            techEmail: techOncallEmail.value.trim() || saleEmail,
            techPhone: techOncallPhone.value.trim(),
            feeContract: 0,
            monthlyFeeContract: packPrice,
            dateContractMonth: parseInt(monthsOncallInput.value, 10) || 1,
            limitCreditDay: 30,
            effectiveDate: effectiveDateOncall.value.trim(),
          });
          const d = resp.result.data;
          const phoneNote = d.ivoicePhoneNumber ? `đầu số ${d.ivoicePhoneNumber} · ` : '';
          insertLine.textContent = `✓ YCHD ${svcLabel} tạo xong — ${phoneNote}gói ${d.packName} · ${d.status}`;
          // Log SM endpoint used for debugging
          if (d.smEndpointUsed) {
            addLineOncallcx().textContent = `ℹ SM endpoint: ${d.smEndpointUsed} | smResult: ${String(d.smResult).substring(0, 120)}`;
          }
          UI.toast('success', `Tạo YCHD ${svcLabel} ✓`);
          if (autoApproveOncall.checked) {
            await runOncallcxAutoApprove(opportunityId, registrationId);
          }
        } catch (err) {
          const l = addLineOncallcx();
          l.textContent = '✗ Lỗi: ' + (err.message || err);
          l.classList.add('is-error');
          UI.toast('error', 'Tạo YCHD OnCallCX lỗi: ' + (err.message || err));
        } finally {
          submitOncallcxButton.disabled = false;
        }
      },
    }, 'Tạo YCHD OnCallCX');


    // Auto-prepare khi tra cứu cơ hội (oncallcx): tự điền Email user CRM/CX từ email
    // KH, tự tải gói dịch vụ, tự validate email → giảm thao tác tay. Đầu số KHÔNG tự
    // load được (cần HĐ Voice iVoice còn số của KH — ràng buộc nghiệp vụ).
    async function prepareOncallcxOnLookup(saleEmail, d) {
      // Auto-fetch serviceId
      if (d && d.registrationId) {
        fetchServiceIdOncall(saleEmail, d.registrationId).catch(() => {});
      }
      try {
        if (!emailCrmOncallInput.value.trim() && d && d.customerId) {
          const { token } = await getCachedOrFreshToken(saleEmail);
          const cust = await api.proxy('customners/' + d.customerId, token).catch(() => null);
          const c = cust && (cust.data || cust);
          const email = c && (c.email || c.contactEmail || c.emailCusToReceiveContract);
          if (email) emailCrmOncallInput.value = email;
        }
      } catch (_) { /* silent */ }
      try { loadPacksOncallButton.click(); } catch (_) {}
      if (emailCrmOncallInput.value.trim()) { try { validateEmailOncallButton.click(); } catch (_) {} }
    }

    const formOncallcxBody = UI.h('div', { class: 'gen-body' },
      UI.h('div', { class: 'hint', style: 'margin-bottom:8px;' },
        'OnCallCX — Nhóm "Tổng đài" (serviceGroup 13000) / serviceType 13007. Tra cứu Mã cơ hội để tự điền RefCode/MST/ServiceID.'),
      UI.h('div', { class: 'field-grid-3' },
        field('Service ID', serviceIdOncallInput, 'GET /registration/{id} → .data.serviceId — tự động lấy'),
        field('District ID (địa chỉ thanh toán)', districtIdOncallInput, 'ward-id — vd: 1000009712'),
        field('Ngày hiệu lực HĐ (YYYY-MM-DD)', effectiveDateOncall)),
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Gói dịch vụ'), packOncallStatus),
        UI.h('div', { style: 'margin:6px 0;' }, loadPacksOncallButton),
        packOncallSelect),
      UI.h('div', { class: 'field-grid-3' },
        field('Số lượng gói', qtyOncallInput),
        field('Số tháng sử dụng', monthsOncallInput),
        field('VAT (%)', vatOncallInput)),
      foldable('Thông số dịch vụ OnCallCX',
        UI.h('label', { class: 'd-block' },
          UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Email user CRM/CX'), emailCrmOncallStatus),
          emailCrmOncallInput,
          UI.h('div', { style: 'margin-top:6px;' }, validateEmailOncallButton)),
        UI.h('div', { style: 'margin-top:8px;' }, field('Thông tin modem (site KHG)', modemOncallInput))),
      foldable('Domain (OnCallCX)',
        UI.h('div', { class: 'field-grid-3' },
          field('Loại domain', domainTypeOncallSelect),
          field('Thông tin email server', emailServerOncallInput),
          field('Domain', domainOncallInput),
          field('CRM domain', crmDomainOncallInput))),
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Đầu số đính kèm (theo HĐ Voice)'), phoneOncallStatus),
        voiceContractOncallInput,
        UI.h('div', { style: 'margin:6px 0;' }, loadPhoneOncallButton),
        phoneOncallListBody),
      foldable('Liên hệ thu cước',
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', billingOncallName),
          field('SĐT', billingOncallPhone),
          field('Email', billingOncallEmail))),
      foldable('Liên hệ kỹ thuật',
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', techOncallName),
          field('SĐT', techOncallPhone),
          field('Email', techOncallEmail))),
      UI.h('label', { class: 'd-block', style: 'margin-top: 10px;' },
        UI.h('div', { class: 'hint', style: 'margin-bottom: 6px;' },
          autoApproveOncall, ' Tự động BGĐ duyệt + CM ghi nhận sau khi Tạo thành công',
          UI.h('span', { class: 'hint', style: 'margin-left: 8px;' }, '— hành động thật, mặc định tắt')),
        UI.h('div', { class: 'field-grid-3', style: 'margin-top: 6px;' },
          field('BGĐ duyệt', bgdApproverOncallInput),
          field('CM ghi nhận', cmApproverOncallInput))),
      UI.h('label', { class: 'd-block', style: 'margin-top: 10px;' },
        UI.h('div', { class: 'field-grid-3', style: 'margin-top: 6px;' },
          field('Kết quả triển khai', oncallDeployResult),
          field('Người thực hiện triển khai', oncallDeployUser))),
      statusOncallcx);
    // ── end OnCallCX form ───────────────────────────────────────────────────────

    // ══ SD generic form (Azure/Office365/Win365/Xinh Xinh/SDwan/AutoCall/HI GIO/Hosting) ══
    // Dùng chung generator sm.sd.insert-registration; dataValue render động theo
    // meta.sdDataFields (shape serviceInfor của từng loại, lấy từ init-data.serviceParams).
    const sdQtyInput    = UI.h('input', { class: 'app-input', type: 'number', value: '1', min: '1' });
    const sdMonthsInput = UI.h('input', { class: 'app-input', type: 'number', value: '1', min: '1' });
    const sdVatInput    = UI.h('input', { class: 'app-input', type: 'number', value: '10', min: '0' });
    const sdPackSelect  = UI.h('select', { class: 'app-select' });
    const sdPackStatus  = UI.h('span', { class: 'hint' }, 'bấm "Tải gói" để lấy danh sách');
    const sdDataFieldsBody = UI.h('div', { class: 'field-grid-3' });
    let   sdPacks = [];
    let   sdAvailableServices = []; // sản phẩm dịch vụ add-on (type=2)
    let   sdSelectedServices  = []; // [{id, name, unitPrice, quantity, monthUse, value, packageDetail}]
    const sdDataInputs = {};
    // ── Sản phẩm dịch vụ (type=2 add-ons) ────────────────────────────────────
    const sdServicesStatus = UI.h('span', { class: 'hint' }, 'bấm "Tải SP dịch vụ" để lấy danh sách');
    const sdServicesBody   = UI.h('div', { style: 'margin-top: 6px;' });

    function renderSdSelectedServices() {
      sdServicesBody.innerHTML = '';
      if (sdSelectedServices.length === 0) {
        sdServicesBody.appendChild(UI.h('div', { class: 'hint' }, 'Chưa chọn sản phẩm nào'));
        return;
      }
      sdSelectedServices.forEach((sv, idx) => {
        const qtyInput = UI.h('input', { type: 'number', value: String(sv.quantity), min: '1', style: 'width: 50px; margin: 0 6px;' });
        qtyInput.addEventListener('change', () => { sdSelectedServices[idx].quantity = parseInt(qtyInput.value, 10) || 1; });
        const removeBtn = UI.h('button', { class: 'icon-btn', type: 'button', style: 'color: var(--red);' }, '✕');
        removeBtn.addEventListener('click', () => { sdSelectedServices.splice(idx, 1); renderSdSelectedServices(); });
        sdServicesBody.appendChild(UI.h('div', { style: 'display:flex; align-items:center; gap:4px; margin: 4px 0;' },
          removeBtn,
          UI.h('span', { class: 'hint', style: 'flex:1;' }, `${sv.name} — ${sv.unitPrice.toLocaleString()}đ`),
          UI.h('span', { class: 'hint' }, 'SL:'), qtyInput
        ));
      });
    }
    renderSdSelectedServices();

    const sdLoadServicesButton = UI.h('button', {
      class: 'icon-btn', type: 'button',
      onclick: async () => {
        const meta = currentServiceMeta();
        if (!meta) { sdServicesStatus.textContent = '✗ Chọn dịch vụ trước'; return; }
        sdServicesStatus.textContent = '⏳ đang tải…';
        const smEmail = currentSaleEmail();
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(smEmail);
          const resp = await api.generate('sm.sd.get-services', {
            smToken,
            serviceType: parseInt(meta.serviceType, 10),
            serviceGroup: parseInt(meta.serviceGroup, 10),
          });
          sdAvailableServices = resp.result.data.services || [];
          sdServicesStatus.textContent = `✓ ${sdAvailableServices.length} sản phẩm`;
          // Show picker
          if (sdAvailableServices.length === 0) return;
          const sel = UI.h('select', { class: 'app-select', style: 'margin-top: 6px; max-width: 400px;' });
          sel.appendChild(UI.h('option', { value: '' }, '— chọn sản phẩm để thêm —'));
          sdAvailableServices.forEach((sv, i) => {
            sel.appendChild(UI.h('option', { value: String(i) }, `${sv.name} — ${sv.unitPrice.toLocaleString()}đ`));
          });
          const addBtn = UI.h('button', { class: 'icon-btn', type: 'button' }, '+ Thêm');
          addBtn.addEventListener('click', () => {
            const idx = parseInt(sel.value, 10);
            if (isNaN(idx) || !sdAvailableServices[idx]) return;
            const sv = sdAvailableServices[idx];
            sdSelectedServices.push({ ...sv, quantity: sv.quantity || 1 });
            renderSdSelectedServices();
            sel.value = '';
          });
          sdServicesBody.appendChild(UI.h('div', { style: 'display:flex; gap:6px; margin-top: 8px; align-items:center;' }, sel, addBtn));
        } catch (err) {
          sdServicesStatus.textContent = '✗ Lỗi: ' + (err.message || err);
        }
      },
    }, 'Tải SP dịch vụ');

    const sdBillingName  = UI.h('input', { class: 'app-input', type: 'text', value: 'qc' });
    const sdBillingEmail = UI.h('input', { class: 'app-input', type: 'text', placeholder: 'email thu cước' });
    const sdBillingPhone = UI.h('input', { class: 'app-input', type: 'text', value: '0345844589' });
    const sdTechName  = UI.h('input', { class: 'app-input', type: 'text', value: 'qc' });
    const sdTechEmail = UI.h('input', { class: 'app-input', type: 'text', placeholder: 'email kỹ thuật' });
    const sdTechPhone = UI.h('input', { class: 'app-input', type: 'text', value: '0345855458' });
    const autoApproveSd = UI.h('input', { type: 'checkbox', checked: true });
    const sdDeployResult = UI.h('select', { class: 'app-input', style: 'max-width:160px;display:inline-block;' },
      UI.h('option', { value: '' }, '--- Không tự động ---'),
      UI.h('option', { value: '1', selected: true }, 'Thành công'),
      UI.h('option', { value: '2' }, 'Thất bại'));
    const sdBgdApprover = UI.h('input', { class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width:160px;display:inline-block;' });
    const sdCmApprover  = UI.h('input', { class: 'app-input', type: 'text', value: 'duyvm4', style: 'max-width:160px;display:inline-block;' });
    const sdDeployUser  = UI.h('input', { class: 'app-input', type: 'text', value: 'duyvm4', style: 'max-width:160px;display:inline-block;' });
    const statusSd = UI.h('div', { class: 'gen-status' });
    function addLineSd() { const p = UI.h('div', { class: 'autoflow-line' }); statusSd.appendChild(p); return p; }
    const sdHint = UI.h('div', { class: 'hint', style: 'margin-bottom:8px;' }, '');

    // Render lại các ô dataValue theo dịch vụ đang chọn
    function renderSdDataFields() {
      const meta = currentServiceMeta();
      sdDataFieldsBody.innerHTML = '';
      Object.keys(sdDataInputs).forEach((k) => delete sdDataInputs[k]);
      const fields = (meta && meta.sdDataFields) || [];
      sdHint.textContent = meta
        ? `${meta.label} — ${meta.serviceGroupLabel} (serviceGroup ${meta.serviceGroup} / serviceType ${meta.serviceType}). Tra Mã cơ hội để tự điền RefCode/MST.`
        : '';
      if (!fields.length) {
        sdDataFieldsBody.appendChild(UI.h('div', { class: 'hint' }, 'Dịch vụ này không có thông số kỹ thuật (serviceInfor rỗng).'));
        return;
      }
      fields.forEach((f) => {
        const input = UI.h('input', { class: 'app-input', type: 'text', value: f.value || '' });
        sdDataInputs[f.key] = input;
        const hintEl = f.hint ? UI.h('div', { class: 'hint', style: 'margin-top:2px; font-size:11px;' }, f.hint) : null;
        sdDataFieldsBody.appendChild(UI.h('div', {},
          field(f.label || f.key, input),
          ...(hintEl ? [hintEl] : [])
        ));
      });
    }

    const sdLoadPacksButton = UI.h('button', {
      class: 'btn-secondary', type: 'button',
      onclick: async () => {
        const meta = currentServiceMeta();
        if (!meta) return;
        sdPackStatus.textContent = '⏳ đang tải gói…';
        try {
          const saleEmail = currentSaleEmail();
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          const resp = await api.generate('sm.service-packs', {
            smToken, serviceType: parseInt(meta.serviceType, 10), serviceGroup: parseInt(meta.serviceGroup, 10) });
          sdPacks = resp.result.data.packs || [];
          sdPackSelect.innerHTML = '';
          sdPackSelect.appendChild(UI.h('option', { value: '' }, '— chọn gói —'));
          sdPacks.forEach((pk, i) => {
            const price = (pk.other || {}).unitPrice || 0;
            sdPackSelect.appendChild(UI.h('option', { value: String(i) }, `${pk.name} — ${price}đ/th`));
          });
          sdPackStatus.textContent = `✓ ${sdPacks.length} gói`;
        } catch (err) {
          sdPackStatus.textContent = '✗ ' + (err.message || err);
        }
      },
    }, 'Tải gói');

    const submitSdButton = UI.h('button', {
      class: 'btn-generate', type: 'button',
      onclick: async () => {
        const meta = currentServiceMeta();
        const opportunityId  = opportunityCodeInput.value.trim();
        const registrationId = parseInt(registrationIdInput.value, 10) || 0;
        const taxId = taxIdInput.value.trim();
        const saleEmail = currentSaleEmail();
        if (!opportunityId || !registrationId) {
          addLineSd().textContent = '✗ Thiếu Mã cơ hội / RegistrationId — tra Mã cơ hội trước'; return;
        }
        const pkIdx = sdPackSelect.value;
        if (pkIdx === '' || !sdPacks[pkIdx]) { addLineSd().textContent = '✗ Chưa chọn gói — bấm "Tải gói" rồi chọn 1 gói'; return; }
        const chosenPack = sdPacks[pkIdx];
        submitSdButton.disabled = true;
        try {
          const bl = addLineSd(); bl.textContent = `⏳ Lấy BMS token (${saleEmail})…`;
          const { token: bmsToken } = await getCachedOrFreshToken(saleEmail);
          bl.textContent = '✓ BMS token OK';
          const sl = addLineSd(); sl.textContent = `⏳ Lấy SM token…`;
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          sl.textContent = '✓ SM token OK';

          // serviceId: lấy từ registration nếu chưa có
          const regData = await api.proxy('registration/' + registrationId, bmsToken).catch(() => null);
          const serviceId = regData && (regData.data || regData).serviceId;

          const po = chosenPack.other || {};
          const packIdentifierSd = po.packageIdentifier || po.identifier || '1';
          const dataValue = {};
          Object.keys(sdDataInputs).forEach((k) => { dataValue[k] = sdDataInputs[k].value; });

          const sdGenType = 'sm.sd.insert-registration';
          const il = addLineSd();
          il.textContent = `⏳ Tạo YCTHD ${meta.label} cho ${opportunityId} (reg=${registrationId})…`;
          const resp = await api.generate(sdGenType, {
            bmsToken, smToken,
            opportunityId, registrationId,
            taxId: taxId || '',
            serviceId: serviceId || 0,
            serviceGroup: parseInt(meta.serviceGroup, 10),
            serviceType: parseInt(meta.serviceType, 10),
            saleName: saleInput.value.trim(),
            packId: chosenPack.id, packName: chosenPack.name || '', packIdentifier: packIdentifierSd,
            packPrice: po.unitPrice || 0,
            qty: parseInt(sdQtyInput.value, 10) || 1,
            months: parseInt(sdMonthsInput.value, 10) || po.monthUse || 1,
            vat: parseInt(sdVatInput.value, 10) || 10,
            isAddOn: po.isAddOn || 0,
            licenseSize: po.licenseSize || 0,
            isLadderPrice: po.isLadderPrice || 0,
            prepaidMonth: po.prepaidMonth || 0,
            serviceInforJson: JSON.stringify(dataValue),
            ...dataValue,
            productServicesJson: sdSelectedServices.length > 0 ? JSON.stringify(sdSelectedServices) : '',
            billingEmail: sdBillingEmail.value.trim() || saleEmail,
            billingName: sdBillingName.value.trim() || 'qc',
            billingPhone: sdBillingPhone.value.trim(),
            techEmail: sdTechEmail.value.trim() || saleEmail,
            techName: sdTechName.value.trim() || 'qc',
            techPhone: sdTechPhone.value.trim(),
            feeContract: 0, monthlyFeeContract: (po.unitPrice || 0),
            dateContractMonth: parseInt(sdMonthsInput.value, 10) || 1,
            limitCreditDay: 30,
          });
          const d = resp.result.data;
          const smOk = String(d.smResult || '').includes('"success":true');
          il.textContent = `${smOk ? '✓' : '⚠'} YCTHD ${meta.label} — SM ${smOk ? 'OK' : 'lỗi'} · ${d.status}`;
          addLineSd().textContent = `ℹ smResult: ${String(d.smResult).substring(0, 180)}`;
          UI.toast(smOk ? 'success' : 'error', `YCTHD ${meta.label}: SM ${smOk ? 'OK' : 'lỗi'}`);
          if (smOk && autoApproveSd.checked) {
            await runSmAutoApprove(opportunityId, {
              bgdEmail: toLoginEmail(sdBgdApprover.value.trim()),
              cmEmail: toLoginEmail(sdCmApprover.value.trim()),
              addLine: addLineSd, svcLabel: meta.label,
              autoCompleteDeploy: sdDeployResult.value !== '',
              deployResult: parseInt(sdDeployResult.value) || 1,
              deployUserEmail: toLoginEmail(sdDeployUser.value.trim()),
              targetRegistrationId: registrationId,
            });
          }
        } catch (err) {
          const l = addLineSd(); l.textContent = '✗ Lỗi: ' + (err.message || err); l.classList.add('is-error');
          UI.toast('error', 'YCTHD lỗi: ' + (err.message || err));
        } finally {
          submitSdButton.disabled = false;
        }
      },
    }, 'Tạo YCTHD');

    const formSdBody = UI.h('div', { class: 'gen-body' },
      sdHint,
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Gói dịch vụ'), sdPackStatus),
        UI.h('div', { style: 'margin:6px 0;' }, sdLoadPacksButton),
        sdPackSelect),
      UI.h('div', { class: 'field-grid-3' },
        field('Số lượng gói', sdQtyInput),
        field('Số tháng sử dụng', sdMonthsInput),
        field('VAT (%)', sdVatInput)),
      ...(() => {
        const sdCollapsible = (title, ...kids) => {
          const body = UI.h('div', { style: 'display:none' }, ...kids);
          const arrow = UI.h('span', {}, '▸');
          const head = UI.h('div', { style: 'cursor:pointer;user-select:none;display:flex;align-items:center;gap:8px;margin-top:12px;font-size:11px;color:var(--ink-400,#888);letter-spacing:.05em;font-weight:600;text-transform:uppercase;' }, arrow, title);
          head.addEventListener('click', () => { const o = body.style.display === 'none'; body.style.display = o ? '' : 'none'; arrow.textContent = o ? '▾' : '▸'; });
          return [head, body];
        };
        return [
          ...sdCollapsible('Thông số dịch vụ (serviceInfor)', sdDataFieldsBody),
          UI.h('div', { class: 'll-panel-title', style: 'margin-top:12px' }, 'Sản phẩm dịch vụ (add-on)'),
          UI.h('div', { style: 'margin-bottom:6px;' }, sdLoadServicesButton, ' ', sdServicesStatus),
          sdServicesBody,
          ...sdCollapsible('Liên hệ thu cước', UI.h('div', { class: 'field-grid-3' }, field('Tên', sdBillingName), field('SĐT', sdBillingPhone), field('Email', sdBillingEmail))),
          ...sdCollapsible('Liên hệ kỹ thuật', UI.h('div', { class: 'field-grid-3' }, field('Tên', sdTechName), field('SĐT', sdTechPhone), field('Email', sdTechEmail))),
        ];
      })(),
      UI.h('label', { class: 'd-block', style: 'margin-top: 10px;' },
        UI.h('div', { class: 'hint', style: 'margin-bottom: 6px;' },
          autoApproveSd, ' Tự động BGĐ duyệt + DEM/CM ghi nhận sau khi tạo (hành động thật, mặc định tắt)'),
        UI.h('div', { class: 'field-grid-3', style: 'margin-top: 6px;' },
          field('BGĐ duyệt', sdBgdApprover),
          field('DEM/CM ghi nhận', sdCmApprover))),
      UI.h('label', { class: 'd-block', style: 'margin-top: 10px;' },
        UI.h('div', { class: 'field-grid-3', style: 'margin-top: 6px;' },
          field('Kết quả triển khai', sdDeployResult),
          field('Người thực hiện triển khai', sdDeployUser))),
      statusSd);
    // ── end SD generic form ──────────────────────────────────────────────────────

    const submitButton = UI.h('button', {
      class: 'btn-generate',
      type: 'button',
      onclick: async () => {
        status.innerHTML = '';
        const saleEmail = currentSaleEmail();
        const opportunityCode = opportunityCodeInput.value.trim();
        const customerId = customerIdInput.value.trim();
        const registrationId = registrationIdInput.value.trim();
        const refCode = refCodeInput.value.trim();
        const taxId = taxIdInput.value.trim();
        const meta = currentServiceMeta();
        if (!saleEmail || !opportunityCode || !customerId || !registrationId) {
          const line = addLine();
          line.textContent = '✗ Điền đủ Tài khoản Sale + Mã cơ hội ở trên (đợi tự tra cứu xong để có Mã KH/RefCode)';
          line.classList.add('is-error');
          return;
        }
        if (!meta || !meta.supported) {
          const line = addLine();
          line.textContent = `✗ Loại dịch vụ "${meta ? meta.label : '?'}" chưa hỗ trợ`;
          line.classList.add('is-error');
          return;
        }
        if (!wardSelect.value) {
          const line = addLine();
          line.textContent = '✗ Chưa chọn Phường/Xã — đợi danh sách tự tải xong rồi chọn 1 trong dropdown';
          line.classList.add('is-error');
          return;
        }
        let chosenPhones = availablePhones.filter((row) => selectedPhoneIds.has(row.id));
        if (chosenPhones.length === 0) {
          const line = addLine();
          line.textContent = '✗ Chưa chọn số điện thoại nào — đợi danh sách tự tìm xong rồi tick ít nhất 1 số';
          line.classList.add('is-error');
          return;
        }
        if (billingContacts.length === 0) {
          const line = addLine();
          line.textContent = '✗ Chưa có Liên hệ thu cước — bấm "+ Thêm liên hệ thu cước" (bắt buộc, khớp form BMS thật)';
          line.classList.add('is-error');
          return;
        }
        if (techContacts.length === 0) {
          const line = addLine();
          line.textContent = '✗ Chưa có Liên hệ kỹ thuật — bấm "+ Thêm liên hệ kỹ thuật" (bắt buộc, khớp form BMS thật)';
          line.classList.add('is-error');
          return;
        }
        const validateLine = addLine();
        const listMemberJson = parseJsonArrayField('ListMember', listMemberJsonInput, validateLine);
        if (!listMemberJson) return;

        // ListBillingContact — xây từ các dòng form thật (không còn JSON thô).
        const listBillingContactJson = JSON.stringify(billingContacts.map(({ nameInput, phoneInput, emailInput, addressInput, wardSel }) => {
          const wardName = wardSel.selectedOptions[0] ? wardSel.selectedOptions[0].textContent : '';
          const address = addressInput.value.trim();
          return {
            Id: 0, ContactName: nameInput.value.trim(), ContactEmail: emailInput.value.trim(), ContactPhone: phoneInput.value.trim(),
            Address: address, Location: Number(locationSelect.value), District: Number(wardSel.value || 0), Ward: 0,
            Country: 'Việt Nam', FullAddress: `${address}, ${wardName}, ${locationNameHidden.value}, Việt Nam`,
          };
        }));
        // TechRegistrations — xây từ các dòng form thật.
        const techRegistrationsJson = JSON.stringify(techContacts.map(({ nameInput, phoneInput, emailInput }) => ({
          Id: 0, techContact: nameInput.value.trim(), techEmail: emailInput.value.trim(), techNumber: phoneInput.value.trim(),
        })));
        // ListDeployment — tự lấy từ đúng field "chi tiết triển khai IVOICE"
        // đã điền ở trên (Số nhà/Người liên hệ/Điện thoại/Email/Phường/Xã) —
        // không cần nhập lại lần 2, khớp quirk đã xác nhận sống 2026-09-07:
        // Location/District dùng CHUNG ward-id space với IVOICE.
        const deployAddress = locationNumberInput.value.trim();
        const listDeploymentJson = JSON.stringify([{
          ContactName: contactNameInput.value.trim(), ContactEmail: contactEmailInput.value.trim(), ContactPhone: contactPhoneInput.value.trim(),
          Address: deployAddress, Location: Number(locationSelect.value), District: Number(wardIdHidden.value || 0), Ward: 0, Country: '',
          FullAddress: `${deployAddress}, ${wardNameHidden.value}, ${locationNameHidden.value}`,
          Id: 0, refCodeOfIntegrated: refCode, IsSelected: true,
        }]);
        validateLine.textContent = '✓ ListMember hợp lệ · ' + billingContacts.length + ' liên hệ thu cước · ' + techContacts.length + ' liên hệ kỹ thuật';

        submitButton.disabled = true;
        try {
          // 2 cookie jar RIÊNG BIỆT (confirmed live 2026-09-07 — xem javadoc
          // GetBmsLegacySessionGenerator) — bms.insert-registration cần
          // vùng legacy BMS, ivoice.create-registration-detail cần vùng
          // IVOICE, dùng chung 1 jar sẽ bị 401 hoặc bị ghi đè lẫn nhau.
          //
          // THỨ TỰ ĐÃ ĐẢO LẠI (confirmed live 2026-09-07, xem walkthrough
          // đầy đủ trong memory/api-contracts.md): thực tế IVOICE
          // (InsertRegistrationIframe, "Thêm chi tiết") chạy TRƯỚC, rồi mới
          // đến BMS legacy (InsertRegistration, nút "Tạo" ở Bước 3) — bmsv2
          // còn CHẶN không cho qua Bước 3 nếu chưa có "Thông tin triển khai"
          // (tức chưa làm bước IVOICE), nên thứ tự cũ (BMS trước) là SAI so
          // với luồng thật.
          const ivoiceLoginLine = addLine();
          ivoiceLoginLine.textContent = `⏳ Đăng nhập IVOICE (${saleEmail})…`;
          let ivoiceCookieHeader;
          let bmsLegacyPromise; // pre-warm song song
          try {
            const c = await getCachedOrFreshIvoiceSession(saleEmail);
            ivoiceCookieHeader = c.cookieHeader;
            ivoiceLoginLine.textContent = c.cached
              ? `✓ Dùng lại session IVOICE (${saleEmail}, còn hạn)`
              : `✓ Đăng nhập IVOICE thành công (${saleEmail})`;
            // Kick off BMS legacy session ngay — chạy song song với bước IVOICE bên dưới
            const _bmsAdminEmail = toLoginEmail(bmsAdminInput.value.trim());
            bmsLegacyPromise = getCachedOrFreshBmsLegacySession(_bmsAdminEmail, refCode).catch(() => null);
          } catch (err) {
            ivoiceLoginLine.textContent = '✗ Đăng nhập IVOICE lỗi: ' + (err.message || err);
            ivoiceLoginLine.classList.add('is-error');
            return;
          }

          // Enrich stub phones (mới book qua YCBS, chưa có IVOICE id) bằng get-phone-booked
          const stubPhones = chosenPhones.filter(p => String(p.id).startsWith('sm-booked-'));
          if (stubPhones.length > 0) {
            const enrichLine = addLine();
            enrichLine.textContent = `⏳ Lấy thông tin IVOICE cho ${stubPhones.length} số mới book…`;
            try {
              const pbResp = await api.generate('ivoice.get-phone-booked', {
                cookieHeader: ivoiceCookieHeader,
                locationId: locationSelect.value,
                taxId,
                serviceType: '1',
              });
              const ivoicePhones = pbResp.result?.data?.phones || [];
              chosenPhones = chosenPhones.map(p => {
                if (!String(p.id).startsWith('sm-booked-')) return p;
                const real = ivoicePhones.find(ip => ip.phoneNumber === p.phoneNumber);
                return real || p;
              });
              const enriched = chosenPhones.filter(p => !String(p.id).startsWith('sm-booked-')).length;
              enrichLine.textContent = `✓ Đã enrich ${enriched}/${stubPhones.length} số mới (IVOICE id sẵn sàng)`;
            } catch (err) {
              enrichLine.textContent = `⚠ Không enrich được số mới: ${err.message || err} — thử tạo PĐK với stub data`;
            }
          }

          // ----- Bước 1/2: ivoice.create-registration-detail (Thêm chi tiết) -----
          const step1Line = addLine();
          step1Line.textContent = `⏳ [1/3] Đang tạo phiếu triển khai (Thêm chi tiết) cho ${refCode}…`;
          let step1Ok = false;
          try {
            const resp = await api.generate('ivoice.create-registration-detail', {
              cookieHeader: ivoiceCookieHeader,
              refCode,
              opportunityCode,
              taxId,
              locationId: locationSelect.value,
              locationName: locationNameHidden.value,
              wardId: wardIdHidden.value,
              wardName: wardNameHidden.value,
              locationNumber: locationNumberInput.value.trim(),
              contactName: contactNameInput.value.trim(),
              contactPhone: contactPhoneInput.value.trim(),
              contactEmail: contactEmailInput.value.trim(),
              deployDate: deployDateInput.value.trim(),
              autoCall: autoCallSelect.value,
              ipMain: ipMainInput.value.trim(),
              platform: platformSelect.value,
              phonesJson: JSON.stringify(chosenPhones),
            });
            const response = resp.result.data.response;
            if (looksLikeFailureResponse(response)) {
              const msg = responseFailureMessage(response);
              // Case đặc biệt: số điện thoại đã được đăng ký cho chính cơ hội này
              // từ lần chạy trước (bước 1 đã thành công trước đó, bước 2 bị lỗi).
              // Detect bằng "thuộc mã cơ hội: <opportunityCode>" trong message.
              // Unicode normalize trước khi so sánh — server trả NFD, source JS dùng NFC,
              // nên msg.includes('thuộc mã cơ hội') bị false dù nhìn giống nhau.
              const msgNFC = msg.normalize('NFC');
              const alreadyRegisteredForThisOpp =
                msgNFC.includes('thuộc mã cơ hội') && msg.includes(opportunityCode);
              if (alreadyRegisteredForThisOpp) {
                step1Line.textContent = `⚠️ [1/3] Thêm chi tiết đã chạy trước đó (số điện thoại đã thuộc cơ hội này) — bỏ qua, tiếp tục Bước 2 "Tạo"…`;
                step1Ok = true; // treat as already done, continue to step 2
              } else {
                step1Line.textContent = `✗ [1/3] Thêm chi tiết THẤT BẠI (server trả lỗi nghiệp vụ, không phải lỗi mạng) — ${msg} — response: ${JSON.stringify(response)}`;
                step1Line.classList.add('is-error');
                UI.toast('error', 'Thêm chi tiết thất bại: ' + msg);
              }
            } else {
              step1Line.textContent = `✓ [1/3] Thêm chi tiết xong — response: ${JSON.stringify(response)}`;
              step1Ok = true;
            }
          } catch (err) {
            step1Line.textContent = '✗ [1/3] Thêm chi tiết lỗi: ' + (err.message || err);
            step1Line.classList.add('is-error');
            UI.toast('error', 'Thêm chi tiết lỗi: ' + (err.message || err));
          }
          if (!step1Ok) return;

          // ----- Bước 2/2: bms.insert-registration (Bước 3 "Tạo", legacy BMS) -----
          // Cần đăng nhập LẠI (vùng legacy BMS riêng — session bước 1 ở
          // trên KHÔNG dùng chung được, xem javadoc GetBmsLegacySessionGenerator).
          const bmsAdminEmail = toLoginEmail(bmsAdminInput.value.trim());
          const loginLine = addLine();
          loginLine.textContent = `⏳ Đăng nhập BMS legacy (${bmsAdminEmail})…`;
          let bearerToken, bmsCookieHeader;
          try {
            const t = await getCachedOrFreshToken(saleEmail);
            bearerToken = t.token;
            await getCachedOrFreshToken(bmsAdminEmail); // warm TGT cho truongnv64 trước khi lấy BMS legacy session
            // Dùng promise đã pre-warm (song song với bước IVOICE) nếu đã sẵn, không chờ thêm
            const preWarmed = await (bmsLegacyPromise || Promise.resolve(null));
            const c = preWarmed || await getCachedOrFreshBmsLegacySession(bmsAdminEmail, refCode);
            bmsCookieHeader = c.cookieHeader;
            loginLine.textContent = c.cached
              ? `✓ Dùng lại session BMS legacy (${bmsAdminEmail}, còn hạn)`
              : `✓ Đăng nhập BMS legacy thành công (${bmsAdminEmail})`;
          } catch (err) {
            loginLine.textContent = '✗ Đăng nhập BMS legacy lỗi: ' + (err.message || err);
            loginLine.classList.add('is-error');
            return;
          }
          // ----- Bước 2/3: bms.check-service-integrate (pre-check mới phát
          // hiện 2026-09-07, gọi ngay trước "Tạo" trong luồng thật — chưa
          // rõ có bắt buộc hay không, nhưng mọi lần gọi thẳng
          // InsertRegistration bỏ qua bước này đều bị "không có quyền",
          // nên thử gọi nó trước xem có giải quyết được không). Không chặn
          // luồng nếu bước này lỗi — chỉ log lại, vì chưa chắc chắn 100%
          // là bắt buộc.
          const checkLine = addLine();
          checkLine.textContent = `⏳ [2/3] Đang gọi CheckServiceIntergrate cho ${refCode}…`;
          try {
            const refKeysJson = JSON.stringify(JSON.parse(listDeploymentJson).map((d) => d.refCodeOfIntegrated));
            const checkResp = await api.generate('ivoice.check-service-integrate', {
              cookieHeader: bmsCookieHeader,
              refCode,
              serviceGroup: meta.serviceGroup,
              serviceType: meta.serviceType,
              totalAmt: contractValueInput.value.trim(),
              paymentTypeCode: paymentMethodInput.value.trim(),
              refKeysJson,
            });
            const checkResponse = checkResp.result.data.response;
            checkLine.textContent = `${looksLikeFailureResponse(checkResponse) ? '✗' : '✓'} [2/3] CheckServiceIntergrate xong — response: ${JSON.stringify(checkResponse)}`;
            if (looksLikeFailureResponse(checkResponse)) checkLine.classList.add('is-error');
          } catch (err) {
            checkLine.textContent = '✗ [2/3] CheckServiceIntergrate lỗi (bỏ qua, vẫn thử Tạo tiếp): ' + (err.message || err);
            checkLine.classList.add('is-error');
          }

          const step2Line = addLine();
          step2Line.textContent = `⏳ [3/3] Đang gọi InsertRegistration (Bước 3 "Tạo") cho ${refCode}…`;
          try {
            // phone dùng BMS v2 endpoint (POST /registration/{id}) để tránh CM_VALIDATION_FAILED khi BGĐ duyệt.
            // Các dịch vụ khác (1900...) vẫn dùng legacy form endpoint.
            const useV2 = meta.value === 'phone';
            const resp = useV2
              ? await api.generate('ivoice.insert-registration-v2', {
                  bearerToken,
                  opportunityCode, registrationId,
                  serviceType: Number(meta.serviceType),
                  location: Number(locationSelect.value),
                  paymentMethod: Number(paymentMethodInput.value.trim()),
                  limitCreditDay: Number(limitCreditDayInput.value.trim()),
                  feeContract: Number(feeContractInput.value.trim()),
                  monthlyFeeContract: Number(monthlyFeeContractInput.value.trim()),
                  dateContractMonth: Number(dateContractMonthInput.value.trim()),
                  listMemberJson, listBillingContactJson, techRegistrationsJson, listDeploymentJson,
                })
              : await api.generate('ivoice.insert-registration', {
                  cookieHeader: bmsCookieHeader, bearerToken,
                  opportunityCode, registrationId, customerId,
                  serviceGroup: meta.serviceGroup,
                  serviceType: meta.serviceType,
                  typeContract: meta.typeDocContract,
                  typeContractCategory: typeContractCategoryInput.value.trim(),
                  location: locationSelect.value,
                  paymentMethod: paymentMethodInput.value.trim(),
                  limitCreditDay: limitCreditDayInput.value.trim(),
                  feeContract: feeContractInput.value.trim(),
                  monthlyFeeContract: monthlyFeeContractInput.value.trim(),
                  dateContractMonth: dateContractMonthInput.value.trim(),
                  contractValue: contractValueInput.value.trim(),
                  notes: notesInput.value.trim(),
                  description: descriptionInput.value.trim(),
                  listMemberJson, listBillingContactJson, techRegistrationsJson, listDeploymentJson,
                });
            if (useV2) {
              step2Line.textContent = `✓ [3/3] InsertRegistration xong (BMS v2) — ${resp.result.data.status}`;
              UI.toast('success', `Tạo HĐ/PL ✓ — ${refCode}`);
              if (autoApproveCheckbox.checked) await runAutoApprove(opportunityCode);
            } else {
              const response = resp.result.data.response;
              if (looksLikeFailureResponse(response)) {
                step2Line.textContent = `✗ [3/3] InsertRegistration THẤT BẠI (server trả lỗi nghiệp vụ) — ${responseFailureMessage(response)} — response: ${JSON.stringify(response)}`;
                step2Line.classList.add('is-error');
                UI.toast('error', 'InsertRegistration thất bại: ' + responseFailureMessage(response));
              } else {
                step2Line.textContent = `✓ [3/3] InsertRegistration xong — response: ${JSON.stringify(response)}`;
                UI.toast('success', `Tạo HĐ/PL ✓ — ${refCode}`);
                if (autoApproveCheckbox.checked) await runAutoApprove(opportunityCode);
              }
            }
          } catch (err) {
            step2Line.textContent = '✗ [3/3] InsertRegistration lỗi: ' + (err.message || err);
            step2Line.classList.add('is-error');
            UI.toast('error', 'InsertRegistration lỗi: ' + (err.message || err));
          }
        } finally {
          submitButton.disabled = false;
        }
      },
    }, 'Thêm chi tiết');

    const body = UI.h('div', null, phoneFormBody);
    const footer = UI.h('div', { class: 'gen-footer' }, submitButton);

    function renderBodyForType() {
      const meta = currentServiceMeta();
      body.innerHTML = '';
      footer.innerHTML = '';
      if (pageKind === 'll') {
        const sv = currentLlSurvey();
        llPipe.mount(body);
        if (sv && sv.pending) {
          // Đã có work khảo sát → bỏ Bước 1, vào thẳng Bước 2 với workId có sẵn.
          llS2WorkIdInput.value = sv.workId;
          body.appendChild(llStep2Body);
          body.appendChild(llStep3Body);
          body.appendChild(llStep4Body);
          body.appendChild(llStep5Body);
          llEnsureStep3Lookups().catch(() => {});
          prepareLlStep2();
          // Work có sẵn: loại dịch vụ (rule băng thông/loại khảo sát) lấy từ integrated-info của LL.
          if (!sv.serviceTypeId && !sv.stPromise) {
            sv.stPromise = llGetRaw(`registrations/by-work-id/${sv.workId}/integrated-info`).then((d) => {
              if (d && d.serviceTypeCode) sv.serviceTypeId = Number(d.serviceTypeCode);
              if (currentLlSurvey() === sv) prepareLlStep2();
            }).catch((e) => { sv.stPromise = null; llShowError(e); });
          }
        } else if (sv) {
          if (String(llS2WorkIdInput.value) && [...llSurveys.values()].some((x) => x.pending && String(x.workId) === String(llS2WorkIdInput.value))) llS2WorkIdInput.value = '';
          body.appendChild(llSurveyBody);
          body.appendChild(UI.h('div', { class: 'gen-body', style: 'padding-top: 0;' }, submitLlSurveyButton));
          body.appendChild(llStep2Body);
          body.appendChild(llStep3Body);
          body.appendChild(llStep4Body);
          body.appendChild(llStep5Body);
          llEnsureStep3Lookups().catch(() => {});
          prepareLlStep2();
        } else if (llOppCode && llSurveys.size === 0 && typeSelect.options.length) { // chỉ khi ĐÃ tra Mã CH (trước khi nhập, dropdown có 1 dòng placeholder)
          // Cơ hội đã tạo phiếu cho mọi dịch vụ (dropdown trống) → vẫn cho Duyệt phiếu (B3) + Tạo HĐ/PL (B4).
          body.appendChild(llStep3Body);
          body.appendChild(llStep4Body);
          body.appendChild(llStep5Body);
          llEnsureStep3Lookups().catch(() => {});
        } else {
          // user 2026-12-08: chưa nhập Mã cơ hội vẫn hiện đủ Bước 1→5 để xem/điền trước
          // (bấm chạy khi chưa có cơ hội thì từng bước tự báo thiếu). Không gọi lookup SM vì chưa có tk Sale.
          body.appendChild(llSurveyBody);
          body.appendChild(UI.h('div', { class: 'gen-body', style: 'padding-top: 0;' }, submitLlSurveyButton));
          body.appendChild(llStep2Body);
          body.appendChild(llStep3Body);
          body.appendChild(llStep4Body);
          body.appendChild(llStep5Body);
        }
      } else if (!meta || !meta.supported) {
        body.appendChild(unsupportedBody);
      } else if (meta.value === '1800' || meta.value === '1900') {
        const svcLabel = meta.label || '1800';
        loadPhone1800Button.textContent = `Tải đầu số ${svcLabel}`;
        submit1800Button.textContent = `Tạo YCHD ${svcLabel}`;
        phoneSection1800LabelEl.textContent = `Đầu số ${svcLabel}`;
        book1800SectionLabel.textContent = `Đặt chỗ số ${svcLabel} (YCBS)`;
        v1800ContractSlot.appendChild(sharedContractSection);
        v1800DeploySlot.appendChild(sharedDeploySection);
        body.appendChild(form1800Body);
        footer.appendChild(submit1800Button);
      } else if (meta.value === 'cskh') {
        cskhContractSlot.appendChild(sharedContractSection);
        cskhDeploySlot.appendChild(sharedDeploySection);
        body.appendChild(formCskhBody);
        footer.appendChild(submitCskhButton);
      } else if (meta.value === 'oncallcx' || meta.value === 'tongdai-oncall') {
        submitOncallcxButton.textContent = `Tạo YCHD ${meta.label.replace(' (SM)', '')}`;
        statusOncallcx.innerHTML = '';
        body.appendChild(formOncallcxBody);
        footer.appendChild(submitOncallcxButton);
      } else if (meta.sdGeneric) {
        submitSdButton.textContent = `Tạo YCTHD ${meta.label}`;
        statusSd.innerHTML = '';
        renderSdDataFields();
        body.appendChild(formSdBody);
        footer.appendChild(submitSdButton);
      } else {
        phoneContractSlot.appendChild(sharedContractSection);
        phoneDeploySlot.appendChild(sharedDeploySection);
        body.appendChild(phoneFormBody);
        footer.appendChild(submitButton);
      }
    }
    renderBodyForType();

    // Khối định danh (Tài khoản Sale/Mã cơ hội/Loại dịch vụ/Mã KH/RefCode/
    // Mã số thuế) — luôn hiện, kể cả khi Loại dịch vụ đang chọn chưa hỗ
    // trợ (body bên dưới đổi qua unsupportedBody nhưng vẫn phải chọn được
    // lại Loại dịch vụ ở đây), nên tách riêng khỏi `body` (cái đổi qua lại
    // theo currentServiceMeta()).
    // LL (user chốt 2026-11-30): Mã cơ hội trên cùng → dưới là Tài khoản Sale +
    // Loại dịch vụ (dịch vụ của cơ hội) → Mã KH/RefCode/MST.
    const identityBody = pageKind === 'll' ? UI.h('div', { class: 'gen-body' },
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' },
          UI.h('span', { class: 'lbl' }, 'Mã cơ hội'),
          UI.h('span', { class: 'hint' }, 'tra bằng tài khoản ' + LL_LOOKUP_USER)),
        opportunityCodeInput,
        UI.h('div', { style: 'margin-top: 4px;' }, oppLookupStatus),
        llWarmEl, llPrevEl),
      UI.h('div', { class: 'field-grid' },
        field('Tài khoản Sale', saleInput, 'tự điền từ Mã cơ hội'),
        field('Dịch vụ cần khảo sát', typeSelect, 'Nhóm - Loại')))
      // (user 2026-11-30: bỏ dòng tóm tắt + Mã KH/RefCode/MST + "Chưa hỗ trợ" khỏi
      // trang LL — các input vẫn giữ giá trị ngầm, chỉ không render.)
    : (pageKind === 'sm' || pageKind === 'ivoice') ? UI.h('div', { class: 'gen-body' },
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Mã cơ hội')),
        opportunityCodeInput,
        UI.h('div', { style: 'margin-top: 4px;' }, oppLookupStatus)),
      field('Loại dịch vụ * (chỉ dịch vụ chưa tạo HĐ/PL)', typeSelect))
    : UI.h('div', { class: 'gen-body' },
      UI.h('div', { class: 'field-grid' },
        field('Tài khoản Sale', saleInput, 'vd thitlh — tự thêm @fpt.com nếu thiếu'),
        UI.h('label', { class: 'd-block' },
          UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Mã cơ hội')),
          opportunityCodeInput,
          UI.h('div', { style: 'margin-top: 4px;' }, oppLookupStatus))),
      UI.h('div', { class: 'field-grid-3' },
        field('Mã khách hàng', customerIdInput, 'tự động lấy từ Mã cơ hội'),
        field('RefCode', refCodeInput, 'tự động lấy từ Mã cơ hội'),
        field('Mã số thuế KH', taxIdInput, 'tự động lấy từ Mã cơ hội')));

    const typePickerBar = (pageKind === 'll' || pageKind === 'sm' || pageKind === 'ivoice') ? null : UI.h('div', {
      class: 'gen-body',
      style: 'border-bottom: 1px solid var(--ink-700); padding-bottom: 14px; margin-bottom: 0;',
    },
      field('Loại dịch vụ (Đầu số thoại)', typeSelect),
      derivedSummary);

    // Pre-warm token LL_LOOKUP_USER (chuyennt5) ngay khi card mount → tra cứu cơ hội
    // lần đầu không phải chờ đăng nhập CAS (giống IDC card ở line 659).
    getCachedOrFreshToken(toLoginEmail(LL_LOOKUP_USER)).catch(() => {});

    return UI.h('article', { class: 'gen-card' },
      typePickerBar,
      UI.h('header', { class: 'gen-header' },
        UI.h('div', { class: 'd-flex justify-content-between align-items-start gap-2' },
          UI.h('div', null,
            UI.h('div', { class: 'gen-eyebrow' }, UI.h('span', { class: 'dot' }), 'Opportunity'),
            UI.h('h3', { class: 'gen-title' }, pageKind === 'll' ? 'LL — Tạo yêu cầu khảo sát'
              : ({ sm: 'SM' }[pageKind] || 'Ivoice') + ' — Tạo yêu cầu HĐ/PL')),
          genClassEl),
        UI.h('p', { class: 'gen-signature' },
          pageKind === 'll'
            ? 'Nhập Mã cơ hội → tự ra Tài khoản Sale + dịch vụ cần khảo sát → chọn dịch vụ, nhập thông tin → Tạo yêu cầu khảo sát.'
            : '✅ Đã xác nhận: Điện thoại cố định (2026-09-07 · CH00085411), 1800 (2026-09-15 · CH00085565). Cần RegistrationId đã tồn tại sẵn (bước "Xác nhận tạo yêu cầu hợp đồng" vẫn thao tác tay).')),
      identityBody,
      body,
      footer);
  }
  /**
   * Bolts real cascading/async dropdowns onto the opportunity.api card for
   * fields that are just raw-code text inputs otherwise (services, AM, TPP,
   * BGĐ) — all empty/disabled until a bearer token is present, matching how
   * the real BMS UI behaves before login. See ui.js mountServicePicker /
   * mountAsyncPicker for the DOM mechanics; this just wires them to the API.
   */
  function mountOpportunityPickers(card) {
    const getToken = () => {
      const w = card.querySelector('[data-field="bearerToken"] input');
      return w ? w.value.trim() : '';
    };

    mountTokenFetcher(card, getToken);
    mountCreateCustomerButton(card);

    const servicePicker = UI.mountServicePicker(card, {
      getToken,
      loadCatalog: (token) => api.proxy('master-data/service-types/groups', token).then(normalizeServiceCatalog),
    });

    // AM lookup endpoint still not confirmed (nick-names was wrong — see
    // memory/api-contracts.md) — leave saleName as plain text for now.

    // TPP/BGĐ confirmed 2026-08-25 by watching the real "Chọn người duyệt" step:
    // both are keyed by the AM's *email* (not cdCode as first guessed).
    // department-managers = TPP đánh giá, central-managers = BGĐ phê duyệt.
    const amEmail = () => {
      const raw = card.querySelector('[data-field="saleName"] input');
      const v = raw ? raw.value.trim() : '';
      if (!v) return null;
      return v.includes('@') ? v : v + '@fpt.com';
    };

    const tppPicker = UI.mountAsyncPicker(card, 'tppCanApproval', {
      getToken, multi: true,
      loadOptions: (token) => {
        const email = amEmail();
        if (!email) return Promise.reject(new Error('Điền AM (sale phụ trách) trước đã'));
        return api.proxy(`bam/employees/${encodeURIComponent(email)}/department-managers`, token).then(normalizeFlatList);
      },
    });
    const bgdPicker = UI.mountAsyncPicker(card, 'usersCanApproval', {
      getToken, multi: true,
      loadOptions: (token) => {
        const email = amEmail();
        if (!email) return Promise.reject(new Error('Điền AM (sale phụ trách) trước đã'));
        return api.proxy(`bam/employees/${encodeURIComponent(email)}/central-managers`, token).then(normalizeFlatList);
      },
    });

    // Auto-load instead of requiring a manual button click: leaving the
    // Bearer Token field loads the service catalog (and TPP/BGĐ if an AM is
    // already filled in); leaving the AM field (re-)loads TPP/BGĐ for that AM.
    const tokenInput = card.querySelector('[data-field="bearerToken"] input');
    const amInput = card.querySelector('[data-field="saleName"] input');
    const autoLoadApprovers = () => {
      if (!getToken() || !amEmail()) return;
      if (tppPicker) tppPicker.reload();
      if (bgdPicker) bgdPicker.reload();
    };
    // Sale phụ trách (AM) mặc định lấy theo chính người đang login bằng
    // Bearer Token — TRỪ KHI người đó không phải role Sale (NV), lúc đó họ
    // đang tạo hộ cho một Sale khác nên ô này phải mở lại cho chọn tay
    // (2026-08-26, user request). Role Sale rank-and-file nhận diện qua JWT:
    // claim "role" chứa "SALESMAN" (vd "FTI-SAL SALESMAN") — khác với
    // "... SALE MANAGER"/"... CENTER MANAGER" của TPP/BGĐ.
    // Real AM directory endpoint confirmed 2026-08-26 by walking the actual
    // "Tạo cơ hội" wizard step 3 as a non-Sale account and reading its network
    // calls: GET bam/sales — returns ALL ~1100 Sale accounts company-wide
    // (userName/fullName/email/...), but comes back EMPTY when called with a
    // plain Sale's own token (server-side role gate — matches BR: a Sale IS
    // the AM, doesn't need to browse the directory). So: fetch it only for
    // the non-Sale branch below, and offer it as a native <datalist> on the
    // AM input — keeps it a plain text field (no UI restructuring) while
    // still letting the user pick from the real list instead of guessing a
    // username.
    const amDatalistId = 'am-sales-datalist';
    function ensureAmDatalist() {
      let dl = document.getElementById(amDatalistId);
      if (!dl) {
        dl = document.createElement('datalist');
        dl.id = amDatalistId;
        document.body.appendChild(dl);
      }
      return dl;
    }
    function populateAmDatalist(sales) {
      const dl = ensureAmDatalist();
      dl.innerHTML = '';
      sales.forEach((s) => {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.label = `${s.label} (${s.id})`;
        dl.appendChild(opt);
      });
    }
    // Native <datalist> gives zero visual feedback while loading (unlike the
    // custom mountAsyncPicker dropdowns used for TPP/BGĐ) — a user just sees a
    // plain text field and can't tell whether the Sale list ever arrived. Add
    // an explicit status line under the field so "loaded 14 sales" vs
    // "load failed" vs "locked to your own account" is visible instead of
    // silent (2026-08-26, reported as "chưa load ds sale").
    let amHint = card.querySelector('[data-field="saleName"] .am-hint');
    if (!amHint && amInput) {
      amHint = document.createElement('div');
      amHint.className = 'am-hint';
      amInput.insertAdjacentElement('afterend', amHint);
    }
    function setAmHint(text) {
      if (amHint) amHint.textContent = text;
    }

    function applySaleDefaultFromToken() {
      const token = getToken();
      if (!amInput) return;
      const payload = token ? decodeJwt(token) : null;
      const role = (jwtClaim(payload, 'role') || '').toString().toUpperCase();
      const username = jwtClaim(payload, 'UserName');
      const isSale = role.includes('SALESMAN');
      if (isSale && username) {
        amInput.value = username;
        amInput.readOnly = true;
        amInput.classList.add('is-locked');
        amInput.removeAttribute('list');
        amInput.dispatchEvent(new Event('input', { bubbles: true }));
        setAmHint('Tự động điền theo tài khoản đăng nhập (khoá, vì tài khoản này là Sale).');
      } else {
        amInput.readOnly = false;
        amInput.classList.remove('is-locked');
        if (token) {
          amInput.setAttribute('list', amDatalistId);
          setAmHint('Đang tải danh sách Sale...');
          api.proxy('bam/sales', token).then(normalizeFlatList).then((sales) => {
            populateAmDatalist(sales);
            setAmHint(sales.length
              ? `Đã tải ${sales.length} Sale thuộc phạm vi tài khoản này — gõ tên/username để chọn.`
              : 'Tài khoản này không quản lý Sale nào — nhập username thủ công.');
          }).catch(() => setAmHint('Không tải được danh sách Sale — nhập username thủ công.'));
        }
      }
    }

    if (tokenInput) {
      tokenInput.addEventListener('blur', () => {
        if (!getToken()) return;
        if (servicePicker) servicePicker.reload();
        applySaleDefaultFromToken();
        autoLoadApprovers();
      });
    }
    if (amInput) {
      amInput.addEventListener('blur', autoLoadApprovers);
    }

    // baseUrl rarely needs overriding (dev default is fine) and the raw
    // "services" text input is now just the picker's write-target — both stay
    // functional (still part of `values`, still filled by the picker) but
    // don't need to clutter the form.
    // NOTE: renderField() gives every field wrapper Bootstrap's `.d-block`,
    // which is `!important` — a plain `style.display='none'` (no !important)
    // loses that cascade fight and silently does nothing visible. Use `.d-none`
    // (also Bootstrap, also !important) instead of inline style so it actually
    // wins.
    ['baseUrl', 'services'].forEach((name) => {
      const wrap = card.querySelector(`[data-field="${name}"]`);
      if (wrap) wrap.classList.add('d-none');
    });

    mountAutoFlowCheckboxes(card);
  }

  /**
   * "Tự động Đánh giá / Phê duyệt" checkboxes — the follow-up step confirmed
   * 2026-08-25 (see memory/api-contracts.md). Đánh giá (TPP) is required by
   * BR03 before an opportunity can move forward at all, so it defaults ON;
   * Phê duyệt đánh giá (BGĐ) LUÔN cần thiết sau TPP evaluate — BMS đưa cơ hội
   * vào "Chờ duyệt / Yêu cầu đánh giá cơ hội" bất kể doanh thu. Giả định BR03
   * chỉ áp dụng ≥300tr là sai (confirmed 2026-10-27). Checkbox mặc định ON.
   */
  function mountAutoFlowCheckboxes(card) {
    const footer = card.querySelector('.gen-footer');
    if (!footer) return;

    const evalCb = UI.h('input', { type: 'checkbox', dataset: { autoflow: 'evaluate' } });
    evalCb.checked = true;
    const apprCb = UI.h('input', { type: 'checkbox', dataset: { autoflow: 'approve' } });
    apprCb.checked = true;

    // Stage-advance is opt-in (unchecked by default) — unlike evaluate/approve
    // this isn't part of the normal creation flow, it's an extra the user
    // explicitly asks for. The text input stays enabled either way so a value
    // typed before ticking the box isn't lost, but is only sent when checked.
    // Calls opportunity.stage-advance — a REAL "Chuyển giai đoạn" through every
    // remaining stage (progress -> 100%), not just an in-place note edit (that
    // was the original version; the user pointed out it didn't actually move
    // the stage forward, so this now does the real transition, still carrying
    // the same note on each step).
    const noteCb = UI.h('input', { type: 'checkbox', dataset: { autoflow: 'stage-note' } });
    noteCb.checked = true;
    const noteInput = UI.h('input', {
      type: 'text', class: 'app-input', dataset: { autoflow: 'stage-note-text' },
      value: 'Chuyển giai đoạn tự động qua tool', style: 'margin-top:6px;'
    });

    // Quotation — calls opportunity.quotation, same creator (Sale/AM) token as
    // the opportunity itself, no extra login needed (unlike evaluate/approve).
    const quoteCb = UI.h('input', { type: 'checkbox', dataset: { autoflow: 'quotation' } });
    quoteCb.checked = true;
    const quotePriceInput = UI.h('input', {
      type: 'text', class: 'app-input', dataset: { autoflow: 'quotation-price' },
      value: '1', style: 'margin-top:6px;max-width:160px;', placeholder: 'Đơn giá mỗi dịch vụ (VND)'
    });

    const row = UI.h('div', { class: 'autoflow-options' },
      UI.h('label', { class: 'autoflow-check' }, evalCb, ' Tự động Đánh giá (TPP) sau khi tạo'),
      UI.h('label', { class: 'autoflow-check' }, apprCb, ' Tự động Phê duyệt đánh giá (BGĐ) sau khi TPP đánh giá'),
      UI.h('label', { class: 'autoflow-check' }, noteCb, ' Tự động chuyển hết Vòng đời cơ hội (tiến độ 100%)'),
      noteInput,
      UI.h('label', { class: 'autoflow-check' }, quoteCb, ' Tự động tạo Báo giá (đính kèm dummy.pdf)'),
      quotePriceInput
    );
    footer.insertAdjacentElement('beforebegin', row);
  }

  /**
   * "Loại khách hàng" dropdown + "Tạo KH mới" button next to the Customer ID
   * field — for when the user doesn't have a real customerId handy. Per
   * user request 2026-08-27 ("hiện field bắt buộc cho người dùng chọn muốn
   * tạo loại nào xong mới click button"): the required "loại khách hàng"
   * choice is a real select the user picks BEFORE clicking, not silently
   * hardcoded — matches customer.create-random's `customerKind` param
   * (see CreateRandomCustomerGenerator.java for the four supported shapes:
   * Tổ chức nước ngoài / Cá nhân nước ngoài / Tổ chức trong nước /
   * Cá nhân trong nước — nước ngoài bỏ qua Tỉnh/Phường, đơn giản nhất).
   *
   * Logs in as the CM account (truongnv64, same convention as
   * mountHdPlApprovalCard), calls customer.create-random with the chosen
   * kind, then fills the returned customerCode straight into the field —
   * overwrites whatever was already typed, user opted in by clicking.
   */
  function mountCreateCustomerButton(card) {
    const wrap = card.querySelector('[data-field="customerId"]');
    const input = wrap ? wrap.querySelector('input') : null;
    if (!wrap || !input) return;

    const kindSelect = UI.h('select', { class: 'app-select', style: 'margin-top: 6px; width: auto; display: inline-block; margin-right: 6px;' },
      UI.h('option', { value: 'to-chuc-nuoc-ngoai' }, 'Tổ chức nước ngoài'),
      UI.h('option', { value: 'ca-nhan-nuoc-ngoai' }, 'Cá nhân nước ngoài'),
      UI.h('option', { value: 'to-chuc-trong-nuoc' }, 'Tổ chức trong nước'),
      UI.h('option', { value: 'ca-nhan-trong-nuoc' }, 'Cá nhân trong nước'));

    const btn = UI.h('button', {
      type: 'button',
      class: 'btn-generate',
      style: 'margin-top: 6px; padding: 6px 14px; font-size: 12px; width: auto;',
      onclick: async () => {
        btn.disabled = true;
        const original = btn.textContent;
        btn.textContent = 'Đang tạo KH…';
        try {
          const { token } = await getCachedOrFreshCmToken('truongnv64@fpt.com');
          const resp = await api.generate('customer.create-random', { cmToken: token, customerKind: kindSelect.value });
          input.value = resp.result.data.customerCode;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          UI.toast('success', `Đã tạo KH mới: ${resp.result.data.customerCode}`);
        } catch (err) {
          UI.toast('error', 'Tạo KH mới lỗi: ' + (err.message || err));
        } finally {
          btn.disabled = false;
          btn.textContent = original;
        }
      },
    }, 'Tạo KH mới');
    wrap.appendChild(kindSelect);
    wrap.appendChild(btn);
  }

  function mountTokenFetcher(card) {
    const tokenWrap = card.querySelector('[data-field="bearerToken"]');
    if (!tokenWrap) return;
    const tokenInput = tokenWrap.querySelector('input');
    if (!tokenInput) return;

    const userInput = UI.h('input', { class: 'app-input', type: 'text', value: 'thitlh@fpt.com' });
    const passInput = UI.h('input', { class: 'app-input', type: 'password', value: 'ISC22QC', style: 'max-width:140px;' });
    const fetchBtn = UI.h('button', { class: 'icon-btn', type: 'button' }, 'Lấy Token');
    const statusEl = UI.h('span', { class: 'hint' });

    fetchBtn.addEventListener('click', async () => {
      const username = userInput.value.trim();
      const password = passInput.value.trim();
      if (!username) { statusEl.textContent = 'Điền username/email trước đã.'; return; }
      statusEl.textContent = 'Đang đăng nhập (API, ~1-2s)…';
      fetchBtn.disabled = true;
      try {
        const resp = await api.generate('auth.get-token-api', { username, password });
        tokenInput.value = resp.result.data.accessToken;
        tokenInput.dispatchEvent(new Event('input', { bubbles: true }));
        tokenInput.dispatchEvent(new Event('blur', { bubbles: true }));
        statusEl.textContent = `Đã lấy token cho ${username} ✓`;
      } catch (err) {
        statusEl.textContent = 'Lỗi: ' + (err.message || err);
      } finally {
        fetchBtn.disabled = false;
      }
    });

    tokenWrap.insertAdjacentElement('afterend', UI.h('div', { class: 'service-picker' },
      UI.h('div', { class: 'field-grid' }, userInput, UI.h('div', null, passInput, fetchBtn)),
      statusEl
    ));
  }

  /**
   * `/master-data/service-types/groups` returns a FLAT list of service TYPE
   * rows, each carrying its own group id/name inline — confirmed 2026-08-25
   * from a real response (see memory/api-contracts.md):
   *   { data: [ { id, serviceTypeName, serviceGroupId, serviceGroupName,
   *               servicePackCode, isActive }, ... ] }
   * Group them client-side into { groups: [{id, label, types:[{id,label}]}] }.
   * Rows with isActive===0 are dropped (seen in real data, e.g. a disabled
   * "Voice Brandname" type) — inactive types shouldn't be offered for new
   * opportunities.
   */
  function normalizeServiceCatalog(raw) {
    const rows = (raw && raw.data) || [];
    const byGroup = new Map();
    rows.forEach((row) => {
      if (row.isActive === 0) return;
      const gid = row.serviceGroupId;
      if (!byGroup.has(gid)) {
        byGroup.set(gid, { id: gid, label: row.serviceGroupName ?? String(gid), types: [] });
      }
      byGroup.get(gid).types.push({ id: row.id, label: row.serviceTypeName ?? String(row.id) });
    });
    return { groups: [...byGroup.values()] };
  }

  /**
   * For nick-names/deputy. Envelope confirmed 2026-08-25:
   * `{ data: [...], success, errors, meta }` — same shape both endpoints use.
   * Item field names NOT yet confirmed (both returned `data: []` empty in
   * testing — `deputy` likely needs a `cdCode` param we're not passing yet,
   * matching how the real UI's own TPP dropdown was also empty for some AMs;
   * see memory/api-contracts.md). Keeping a flexible fallback chain until a
   * populated response is seen.
   */
  function normalizeFlatList(raw) {
    const list = Array.isArray(raw) ? raw : (raw && (raw.data || raw.result || raw.items)) || [];
    return list.map((o) => ({
      id: o.username ?? o.userName ?? o.code ?? o.id ?? o.value,
      label: o.fullName ?? o.name ?? o.label ?? o.text ?? String(o.username ?? o.id ?? ''),
    }));
  }

  function buildEmpty(msg) {
    const el = document.createElement('div');
    el.className = 'empty-state';
    el.textContent = msg;
    return el;
  }

  /* ---------- bootstrap ---------- */
  async function checkHealth() {
    try {
      const h = await api.health();
      UI.setHealth('up', `up · ${h.generators} generators`);
    } catch (err) {
      UI.setHealth('down', 'API down');
      UI.toast('error', 'Backend unreachable. Start it on ' + API_BASE);
    }
  }

  async function loadAll() {
    try {
      const [generators, services] = await Promise.all([
        api.listGenerators(),
        api.listServices(),
      ]);
      state.masterMeta = (generators || []).find((g) => g.type === MASTER_TYPE) || null;
      state.apiMeta = (generators || []).find((g) => g.type === API_GEN_TYPE) || null;
      state.servicesConfig = services || { group: {} };
      state.generators = generators || [];
      renderMaster();
      if (location.pathname === '/ll') renderLlPage();
    } catch (err) {
      document.getElementById('catalog').innerHTML =
        `<div class="empty-state">Could not load: ${escapeHtml(err.message || String(err))}.</div>`;
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
    })[c]);
  }

  /* ---------- activity log ---------- */
  const LOG_PAGE_SIZE = 10;
  const logState = { entries: [], page: 0 };

  async function loadLog() {
    const host = document.getElementById('log-table-host');
    if (!host) return;
    try {
      // Backend already returns newest-first (AuditService.recent reads the
      // file backwards) — fetch a bigger chunk once, paginate 10/page client-side.
      const entries = await api.listLog(200);
      logState.entries = entries || [];
      renderLogTable(host); // keeps current page across the 30s auto-refresh; renderLogTable clamps if it's now out of range
    } catch {
      host.innerHTML = '<p class="no-params">Could not load log.</p>';
    }
  }

  function renderLogTable(host) {
    host.innerHTML = '';
    const entries = logState.entries;
    if (entries.length === 0) {
      host.innerHTML = '<p class="no-params" style="color:var(--ink-300);">Chưa có hoạt động nào.</p>';
      return;
    }
    const totalPages = Math.max(1, Math.ceil(entries.length / LOG_PAGE_SIZE));
    logState.page = Math.min(logState.page, totalPages - 1);
    const start = logState.page * LOG_PAGE_SIZE;
    const pageEntries = entries.slice(start, start + LOG_PAGE_SIZE);

    const table = document.createElement('table');
    table.style.cssText = 'width:100%;border-collapse:collapse;font-size:0.8125rem;font-family:var(--font-mono,monospace);';
    const thead = document.createElement('thead');
    thead.innerHTML = `<tr style="border-bottom:2px solid var(--border-subtle,#e5e7eb);text-align:left;">
      <th style="padding:6px 10px;white-space:nowrap;">Time</th>
      <th style="padding:6px 10px;">IP</th>
      <th style="padding:6px 10px;">Type</th>
      <th style="padding:6px 10px;">ServiceGroup</th>
      <th style="padding:6px 10px;">Customer</th>
      <th style="padding:6px 10px;">Services</th>
      <th style="padding:6px 10px;">StopAt</th>
      <th style="padding:6px 10px;">Result</th>
      <th style="padding:6px 10px;text-align:right;">Duration</th>
    </tr>`;
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    pageEntries.forEach((e, i) => {
      const p = e.params || {};
      const svcs = Array.isArray(p.selectedServices) && p.selectedServices.length
        ? p.selectedServices.join(', ')
        : '(all)';
      const ts = e.timestamp
        ? new Date(e.timestamp).toLocaleString('vi-VN', { hour12: false })
        : '';
      const tr = document.createElement('tr');
      tr.style.cssText = `border-bottom:1px solid var(--border-subtle,#f3f4f6);background:${i % 2 === 0 ? 'transparent' : 'rgba(0,0,0,.02)'};`;
      tr.innerHTML = `
        <td style="padding:5px 10px;white-space:nowrap;">${escapeHtml(ts)}</td>
        <td style="padding:5px 10px;">${escapeHtml(e.ip || '')}</td>
        <td style="padding:5px 10px;">${escapeHtml(e.type || '')}</td>
        <td style="padding:5px 10px;">${escapeHtml(p.serviceGroup || '')}</td>
        <td style="padding:5px 10px;max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(p.customerName || '')}">${escapeHtml(p.customerName || '')}</td>
        <td style="padding:5px 10px;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(svcs)}">${escapeHtml(svcs)}</td>
        <td style="padding:5px 10px;">${escapeHtml(p.stopAfter || '')}</td>
        <td style="padding:5px 10px;font-weight:600;color:${e.success ? '#16a34a' : '#dc2626'};max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(e.summary || '')}">
          ${e.success ? '✓' : '✗'} ${escapeHtml((e.summary || '').length > 60 ? e.summary.substring(0, 60) + '…' : (e.summary || ''))}
        </td>
        <td style="padding:5px 10px;text-align:right;">${e.durationMs ? (e.durationMs / 1000).toFixed(1) + 's' : ''}</td>
      `;
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    host.appendChild(table);

    if (totalPages > 1) {
      const pager = document.createElement('div');
      pager.style.cssText = 'display:flex;align-items:center;justify-content:flex-end;gap:10px;margin-top:8px;font-size:0.8125rem;';
      const prevBtn = document.createElement('button');
      prevBtn.textContent = '‹ Mới hơn';
      prevBtn.className = 'icon-btn';
      prevBtn.disabled = logState.page === 0;
      prevBtn.addEventListener('click', () => { logState.page--; renderLogTable(host); });

      const nextBtn = document.createElement('button');
      nextBtn.textContent = 'Cũ hơn ›';
      nextBtn.className = 'icon-btn';
      nextBtn.disabled = logState.page >= totalPages - 1;
      nextBtn.addEventListener('click', () => { logState.page++; renderLogTable(host); });

      const label = document.createElement('span');
      label.style.color = 'var(--ink-300)';
      label.textContent = `Trang ${logState.page + 1}/${totalPages} · ${entries.length} bản ghi`;

      pager.appendChild(label);
      pager.appendChild(prevBtn);
      pager.appendChild(nextBtn);
      host.appendChild(pager);
    }
  }

  // Hide the search + category filter — only one card now.
  document.addEventListener('DOMContentLoaded', () => {
    const search = document.getElementById('search');
    if (search) search.style.display = 'none';
    const cats = document.getElementById('categories');
    if (cats) cats.style.display = 'none';
    checkHealth();
    loadAll();
    loadLog();

    const refreshBtn = document.getElementById('btn-refresh-log');
    if (refreshBtn) refreshBtn.addEventListener('click', loadLog);

    // auto-refresh log every 30s
    setInterval(loadLog, 30_000);
  });
})();
