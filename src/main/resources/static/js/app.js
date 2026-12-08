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

  async function getCachedOrFreshToken(email, { forceRefresh = false } = {}) {
    const cached = tokenCache.get(email);
    if (!forceRefresh && cached && (Date.now() - cached.fetchedAt) < TOKEN_CACHE_TTL_MS) {
      return { token: cached.token, cached: true };
    }
    tokenCache.delete(email); // invalidate trước khi lấy mới
    const resp = await api.generate('auth.get-token-api', { username: email, password: DEFAULT_OTP_PASSWORD });
    const token = resp.result.data.accessToken;
    tokenCache.set(email, { token, fetchedAt: Date.now() });
    return { token, cached: false };
  }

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
    const cached = smTokenCache.get(email);
    if (cached && (Date.now() - cached.fetchedAt) < TOKEN_CACHE_TTL_MS) return { token: cached.token, cached: true };
    // auth.get-sm-token-api dùng TGT từ CasTgtCache server-side.
    // TGT được seed bởi auth.get-token-api (BMS login). Nếu server vừa restart
    // hoặc TGT chưa có, gọi get-token-api trước để seed, rồi mới lấy SM token.
    try {
      await getCachedOrFreshToken(email, { forceRefresh: true });
    } catch (_) { /* bỏ qua lỗi BMS login — thử SM token dù sao */ }
    const resp = await api.generate('auth.get-sm-token-api', { username: email, password: DEFAULT_OTP_PASSWORD });
    const token = resp.result.data.accessToken;
    smTokenCache.set(email, { token, fetchedAt: Date.now() });
    return { token, cached: false };
  }

  const newCmTokenCache = new Map(); // email -> { token, fetchedAt }
  async function getCachedOrFreshNewCmToken(email) {
    const cached = newCmTokenCache.get(email);
    if (cached && (Date.now() - cached.fetchedAt) < TOKEN_CACHE_TTL_MS) return { token: cached.token, cached: true };
    const resp = await api.generate('auth.get-new-cm-token', { username: email, password: DEFAULT_OTP_PASSWORD });
    const token = resp.result.data.cmToken;
    newCmTokenCache.set(email, { token, fetchedAt: Date.now() });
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
    const pageKind = opts.pageKind || 'ivoice';
    // Dropdown SM = đúng danh mục "Loại dịch vụ" của SM deploy (11 loại,
    // confirmed live 2026-12-01 /sm/v2/sd/deploys) + OnCallCX + Tổng đài OnCall.
    const SM_SERVICE_VALUES = ['oncallcx', 'tongdai-oncall',
      'sm-autocall', 'sm-azure', 'sm-higiocloud', 'sm-hosting-email', 'sm-office365',
      'sm-sdwan', 'sm-window365'];
    const field = (labelText, input, hint) => UI.h('label', { class: 'd-block' },
      UI.h('div', { class: 'field-label' },
        UI.h('span', { class: 'lbl' }, labelText),
        hint ? UI.h('span', { class: 'hint' }, hint) : null),
      input);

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
    ];

    const saleInput = UI.h('input', { class: 'app-input', type: 'text', value: 'thitlh', placeholder: 'vd: thitlh' });
    const opportunityCodeInput = UI.h('input', { class: 'app-input', type: 'text', placeholder: 'CH00085410' });
    const VISIBLE_SERVICE_TYPES = SERVICE_TYPES.filter((t) =>
      pageKind === 'sm' ? SM_SERVICE_VALUES.includes(t.value) : !SM_SERVICE_VALUES.includes(t.value));
    const typeSelect = UI.h('select', { class: 'app-select' },
      ...VISIBLE_SERVICE_TYPES.map((t) => UI.h('option', { value: t.value }, t.label)));
    if (VISIBLE_SERVICE_TYPES.length) typeSelect.value = VISIBLE_SERVICE_TYPES[0].value;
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
    const oppLookupStatus = UI.h('span', { class: 'hint' }, 'tự động lấy khi rời khỏi ô Mã cơ hội (cần điền Tài khoản Sale trước)');

    function currentSaleEmail() { return toLoginEmail(saleInput.value.trim()); }
    function currentServiceMeta() { return SERVICE_TYPES.find((t) => t.value === typeSelect.value); }
    // Dịch vụ SM nhóm Tổng đài đã tách bộ 4 file generator riêng → prefix type().
    // null = dùng bộ generic OnCallCX (sm.service-packs / sm.oncall-*).
    const SM_DEDICATED_PREFIX = { 'tongdai-oncall': 'sm.tongdai-oncall' };
    function smDedicatedPrefix() { return SM_DEDICATED_PREFIX[currentServiceMeta()?.value] || null; }
    // Thay cho cơ chế identity.onChange(fn) trước đây (khi còn 2 card
    // riêng, cần subscribe qua lại) — giờ mọi thứ cùng 1 scope nên gọi
    // thẳng các hàm phụ thuộc (renderDerivedSummary/loadWards/searchPhones/
    // renderBodyForType, khai báo bằng `function` nên đã hoisted, gọi được
    // dù đứng trước phần định nghĩa của chúng trong file).
    function onIdentityChange() {
      renderDerivedSummary();
      loadWards();
      searchPhones();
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
      const saleEmail = currentSaleEmail();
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
        // tạo nhầm sang dịch vụ khác. Không khớp vẫn fallback như cũ.
        const svcType = currentServiceMeta()?.serviceType;
        return api.generate('ivoice.lookup-opportunity',
          { bearerToken: token, opportunityCode, ...(svcType ? { serviceType: svcType } : {}) });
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
        registrationIdInput.value = d.registrationId;
        refCodeInput.value = d.refCode;
        taxIdInput.value = d.taxId;
        if (d.customerName) { smBookCustomerName = d.customerName; smCustomerNameInput.value = d.customerName; }
        const svcLabel = (currentServiceMeta()?.label || '').replace(' (SM)', '');
        oppLookupStatus.textContent = `✓ ${svcLabel ? svcLabel + ' · ' : ''}RefCode=${d.refCode}, KH=${d.customerId}, Mã số thuế=${d.taxId}`;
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
    saleInput.addEventListener('change', onIdentityChange);
    // Đổi dịch vụ → render lại form VÀ lookup lại registration đúng dịch vụ mới.
    typeSelect.addEventListener('change', () => { onIdentityChange(); runOpportunityLookup(); });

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
        derivedSummary.textContent = `⚠️ "${meta.label}" chưa hỗ trợ — chưa capture được payload cho loại dịch vụ này.`;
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
    let smBookCustomerName = '';  // populated from opportunity lookup (d.customerName)
    let smAvailablePhones = [];   // phones from ivoice.sm-search-phone
    const smSelectedPhones = new Map(); // phoneNumber → {phoneNumbers, price, typeNumber, isVoiceBrandName}
    const smBookPhoneListBody = UI.h('div', { class: 'phone-list-body' },
      UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' }, 'Bấm "Tải số từ SM" để xem số còn trong kho.'));
    const smBookStatus = UI.h('div', { class: 'autoflow-status' });

    const smSaleIdInput = UI.h('input', { class: 'app-input', type: 'number', value: '1000772803',
      style: 'max-width: 140px; display: inline-block;' });
    const smDeptIdInput = UI.h('input', { class: 'app-input', type: 'number', value: '6596',
      style: 'max-width: 100px; display: inline-block;' });
    const smDivCodeInput = UI.h('input', { class: 'app-input', type: 'text', value: 'FTIDCSMN',
      style: 'max-width: 120px; display: inline-block;' });
    const smCustomerNameInput = UI.h('input', { class: 'app-input', type: 'text',
      placeholder: 'Tự điền từ Mã cơ hội — hoặc nhập tay',
      style: 'flex: 1; display: inline-block;' });

    function renderSmBookPhoneList() {
      smBookPhoneListBody.innerHTML = '';
      if (smAvailablePhones.length === 0) {
        smBookPhoneListBody.appendChild(UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' },
          'Không có số nào khả dụng.'));
        return;
      }
      smAvailablePhones.forEach((row) => {
        const pn = row.phoneNumber || row.phoneNumbers?.[0] || '(?)';
        const checked = smSelectedPhones.has(pn);
        const checkbox = UI.h('input', {
          type: 'checkbox',
          checked,
          onchange: (e) => {
            if (e.target.checked) {
              smSelectedPhones.set(pn, {
                phoneNumbers: [pn],
                price: row.price || 0,
                proposedPrice: row.price || 0,
                typeNumber: row.typeNumber ?? 99,
                isVoiceBrandName: row.isVoiceBrandName || false,
              });
            } else {
              smSelectedPhones.delete(pn);
            }
          },
        });
        const priceText = row.price ? `${Number(row.price).toLocaleString('vi-VN')}đ/tháng` : '0đ/tháng';
        const typeBadge = (row.typeNumberName && row.typeNumberName !== 'Bình thường')
          ? UI.h('span', { class: 'hint', style: 'color: var(--accent-warn, #e8a95c);' }, row.typeNumberName)
          : null;
        smBookPhoneListBody.appendChild(UI.h('label', { class: 'd-flex align-items-center gap-2', style: 'padding: 3px 0;' },
          checkbox,
          UI.h('span', { class: 'mono' }, pn),
          UI.h('span', { class: 'hint' }, priceText),
          ...(typeBadge ? [typeBadge] : [])));
      });
    }

    const autoBookPhoneButton = UI.h('button', {
      type: 'button', class: 'btn-generate',
      style: 'padding: 6px 16px; font-size: 13px; font-weight: 600; width: auto; background: var(--accent-green, #16a34a);',
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        const taxCode = taxIdInput.value.trim();
        const wardId = wardSelect.value;
        if (!saleEmail) { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
        if (!taxCode)   { UI.toast('error', 'Cần Mã số thuế — điền Mã cơ hội để tự tra'); return; }
        if (!wardId)    { UI.toast('error', 'Chọn Phường/Xã trước'); return; }
        const customerNameVal = smCustomerNameInput.value.trim() || smBookCustomerName;
        if (!customerNameVal) { UI.toast('error', 'Điền Tên khách hàng để đăng ký'); return; }

        autoBookPhoneButton.disabled = true;
        smBookStatus.innerHTML = '';
        const addLine = (txt, isErr = false) => {
          const l = UI.h('div', { class: 'autoflow-line' + (isErr ? ' is-error' : '') }, txt);
          smBookStatus.appendChild(l);
          return l;
        };
        const step = addLine('⏳ Đang tìm số trong kho SM (chưa có YCBS) và tạo đầu số…');
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          const wardName = wardSelect.selectedOptions[0] ? wardSelect.selectedOptions[0].textContent : '';
          const resp = await api.generate('ivoice.sm-auto-book-phone', {
            smToken,
            taxCode,
            customerName: customerNameVal,
            cityId: Number(locationSelect.value) || 8,
            wardId: String(wardId),
            wardName,
            street: locationNumberInput.value.trim() || '1 Nguyễn Trãi',
            saleEmail,
            saleId: Number(smSaleIdInput.value) || 1000772803,
            departmentId: Number(smDeptIdInput.value) || 6596,
            divisionCode: smDivCodeInput.value.trim() || 'FTIDCSMN',
          });
          const d = resp.result.data;
          if (d.success === false) {
            step.textContent = '✗ Tạo đầu số thất bại: ' + (d.error || 'Không book được số');
            step.classList.add('is-error');
            if (d.rejected_samples?.length) {
              addLine('Debug — raw phone JSON (để tìm field phân biệt):', true);
              d.rejected_samples.slice(0, 2).forEach((s, i) =>
                addLine(`  [${i}] ${JSON.stringify(s)}`, true));
            }
          } else {
            step.textContent = `✓ Tạo đầu số thành công! YCBS: ${d.requestCode} (id=${d.requestId})`;
            addLine(`📱 Số đã đăng ký: ${(d.phoneNumbers || []).join(', ')}`);
            addLine('→ Kiểm tra SM v2 → Danh sách YCBS để xem trạng thái phê duyệt');
          }
        } catch (err) {
          step.textContent = '✗ Tạo đầu số thất bại: ' + (err.message || err);
          step.classList.add('is-error');
        } finally {
          autoBookPhoneButton.disabled = false;
        }
      },
    }, 'Tạo đầu số');

    const loadSmPhonesButton = UI.h('button', {
      type: 'button', class: 'btn-generate',
      style: 'padding: 6px 14px; font-size: 12px; width: auto;',
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        if (!saleEmail) { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
        loadSmPhonesButton.disabled = true;
        smBookStatus.innerHTML = '';
        const line = UI.h('div', { class: 'autoflow-line' }, '⏳ Đang tải số từ SM v2…');
        smBookStatus.appendChild(line);
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          const resp = await api.generate('ivoice.sm-search-phone', {
            smToken, location: locationSelect.value,
          });
          smAvailablePhones = resp.result.data.phones || [];
          smSelectedPhones.clear();
          renderSmBookPhoneList();
          line.textContent = `✓ Tìm thấy ${smAvailablePhones.length} số trong kho (tổng: ${resp.result.data.total ?? smAvailablePhones.length})`;
          if (resp.result.data.rawSample) {
            const pre = UI.h('pre', { style: 'font-size: 10px; margin: 4px 0; white-space: pre-wrap; color: var(--ink-300);' },
              'rawSample fields: ' + JSON.stringify(resp.result.data.rawSample, null, 2));
            smBookStatus.appendChild(pre);
          }
        } catch (err) {
          line.textContent = '✗ Tải số SM thất bại: ' + (err.message || err);
          line.classList.add('is-error');
        } finally {
          loadSmPhonesButton.disabled = false;
        }
      },
    }, 'Tải số từ SM');

    const bookSmPhoneButton = UI.h('button', {
      type: 'button', class: 'btn-generate',
      style: 'padding: 6px 14px; font-size: 12px; width: auto; background: var(--accent-blue, #2563eb);',
      onclick: async () => {
        const saleEmail = currentSaleEmail();
        const taxCode = taxIdInput.value.trim();
        if (!saleEmail) { UI.toast('error', 'Điền Tài khoản Sale trước'); return; }
        if (!taxCode) { UI.toast('error', 'Cần Mã số thuế — điền Mã cơ hội để tự tra'); return; }
        if (smSelectedPhones.size === 0) { UI.toast('error', 'Chọn ít nhất 1 số điện thoại'); return; }
        const wardId = wardSelect.value;
        if (!wardId) { UI.toast('error', 'Chọn Phường/Xã trước'); return; }

        const customerNameVal = smCustomerNameInput.value.trim() || smBookCustomerName;
        if (!customerNameVal) { UI.toast('error', 'Điền Tên khách hàng để đăng ký'); return; }

        bookSmPhoneButton.disabled = true;
        smBookStatus.innerHTML = '';
        const addSmLine = (txt) => {
          const l = UI.h('div', { class: 'autoflow-line' }, txt);
          smBookStatus.appendChild(l);
          return l;
        };

        const items = [...smSelectedPhones.values()];
        const numbers = items.flatMap(i => i.phoneNumbers).join(', ');
        const step1 = addSmLine(`⏳ Đang đăng ký ${numbers}…`);
        try {
          const { token: smToken } = await getCachedOrFreshSmToken(saleEmail);
          const wardName = wardSelect.selectedOptions[0] ? wardSelect.selectedOptions[0].textContent : '';
          const cityIdNum = Number(locationSelect.value) || 8;
          const resp = await api.generate('ivoice.sm-book-phone', {
            smToken,
            items: JSON.stringify(items),
            taxCode,
            customerName: customerNameVal,
            cityId: cityIdNum,
            wardId: String(wardId),
            wardName,
            street: locationNumberInput.value.trim() || '1 Nguyễn Trãi',
            saleEmail,
            saleId: Number(smSaleIdInput.value) || 1000772803,
            departmentId: Number(smDeptIdInput.value) || 6596,
            divisionCode: smDivCodeInput.value.trim() || 'FTIDCSMN',
          });
          const d = resp.result.data;
          step1.textContent = `✓ Đăng ký thành công! YCBS: ${d.requestCode} (id=${d.requestId})`;
          addSmLine(`📱 Số đã đăng ký: ${(d.phoneNumbers || items.flatMap(i => i.phoneNumbers)).join(', ')}`);
          addSmLine('→ Kiểm tra trên SM v2 → Danh sách YCBS để xem trạng thái');
        } catch (err) {
          step1.textContent = '✗ Đăng ký thất bại: ' + (err.message || err);
          step1.classList.add('is-error');
        } finally {
          bookSmPhoneButton.disabled = false;
        }
      },
    }, 'Đăng ký số đã chọn');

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
    // bmsAdminInput: account đăng nhập BMS legacy để thực thi CheckServiceIntegrate + InsertRegistration
    const bmsAdminInput = UI.h('input', { class: 'app-input', type: 'text', value: 'truongnv64', style: 'max-width: 180px; display: inline-block;' });
    // bgdApproverInput: override account BGĐ duyệt — để trống sẽ dùng bgdUsername từ server (registration.lookup)
    // Điền account cụ thể khi bgdUsername server trả về không thể login (vd: anhdc4 không hỗ trợ OTP)
    const bgdApproverInput = UI.h('input', { class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width: 180px; display: inline-block;', placeholder: 'để trống → lấy từ server' });
    // cmApproverInput: account new-CM duyệt (ftms-stag/new-cm) — demstaff.am có quyền trên cả phone + 1800
    const cmApproverInput = UI.h('input', { class: 'app-input', type: 'text', value: 'demstaff.am', style: 'max-width: 180px; display: inline-block;' });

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

      // Lấy thêm old-CM token (gwcm) để sync BMS v2 sau khi new-CM xong
      const oldCmLoginLine = addLine();
      oldCmLoginLine.textContent = `⏳ Lấy old-CM token (${cmEmail}) để sync BMS v2…`;
      let oldCmToken;
      try {
        const { token, cached } = await getCachedOrFreshCmToken(cmEmail);
        oldCmToken = token;
        oldCmLoginLine.textContent = cached ? `✓ Dùng lại old-CM token (${cmEmail}, còn hạn)` : `✓ old-CM token OK (${cmEmail})`;
      } catch (err) {
        oldCmLoginLine.textContent = '⚠ Lấy old-CM token lỗi (bỏ qua sync BMS v2): ' + (err.message || err);
        oldCmLoginLine.classList.add('is-error');
        oldCmToken = null;
      }

      for (const regCode of regCodes) {
        // Bước A: new-CM thực hiện YCHD
        const line = addLine();
        line.textContent = `⏳ new-CM thực hiện YCHD ${regCode} (${cmEmail})…`;
        let newCmDone = false;
        try {
          const resp = await api.generate('voice1800.cm-execute', { cmToken, regCode });
          const d = resp.result.data;
          line.textContent = d.skipped
            ? `✓ ${regCode} new-CM đã xong từ trước (HĐ ${d.contractNo || '?'})`
            : `✓ ${regCode} new-CM xong — HĐ ${d.contractNo || '?'}`;
          newCmDone = true;
        } catch (err) {
          line.textContent = `✗ new-CM lỗi cho ${regCode}: ` + (err.message || err);
          line.classList.add('is-error');
        }

        // Bước B: old-CM UpdateStatus → sync BMS v2 "Chờ DEM duyệt" → "Hoàn thành"
        if (newCmDone && oldCmToken) {
          const syncLine = addLine();
          syncLine.textContent = `⏳ Sync BMS v2 (old-CM) cho ${regCode}…`;
          try {
            const resp = await api.generate('registration.approve-cm', { cmToken: oldCmToken, regCode });
            const d = resp.result.data;
            syncLine.textContent = d.skipped
              ? `✓ BMS v2 đã sync từ trước (HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'})`
              : `✓ BMS v2 sync xong — HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'}`;
          } catch (err) {
            syncLine.textContent = `✗ Sync BMS v2 lỗi cho ${regCode}: ` + (err.message || err);
            syncLine.classList.add('is-error');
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
      UI.h('div', { class: 'field-grid-3' },
        phoneContractSlot,
        field('Hình thức thanh toán', paymentMethodInput),
        field('Giá trị HĐ/PL', contractValueInput)),
      UI.h('div', { class: 'field-grid' },
        field('Ghi chú', notesInput),
        field('Mô tả', descriptionInput)),
      UI.h('div', { class: 'field-grid-3' },
        phoneDeploySlot,
        field('Auto Call', autoCallSelect),
        field('IP kết nối', ipMainInput),
        field('Nền tảng', platformSelect, 'đổi lại sẽ search số điện thoại theo nền tảng đó')),
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Số điện thoại'), phoneStatus),
        UI.h('div', { style: 'margin-top: 8px;' }, phoneListBody)),
      UI.h('div', { class: 'd-block', style: 'border: 1px solid var(--ink-700); border-radius: 8px; padding: 12px; margin-top: 8px;' },
        UI.h('div', { class: 'field-label', style: 'margin-bottom: 8px; display: flex; justify-content: space-between; align-items: center;' },
          UI.h('span', { class: 'lbl' }, 'Đăng ký số điện thoại (SM v2)'),
          UI.h('span', { class: 'hint' }, '— tạo YCBS trực tiếp trên SM portal')),
        UI.h('div', { class: 'd-flex align-items-center gap-2', style: 'flex-wrap: wrap; margin-bottom: 10px;' },
          UI.h('span', { class: 'hint' }, 'Tên KH:'),
          smCustomerNameInput),
        UI.h('div', { style: 'margin-bottom: 8px;' },
          UI.h('div', { class: 'd-flex align-items-center gap-2', style: 'flex-wrap: wrap; margin-bottom: 6px;' },
            loadSmPhonesButton,
            bookSmPhoneButton,
            UI.h('span', { class: 'hint' }, '— hoặc:'),
            autoBookPhoneButton),
          UI.h('div', { style: 'margin-top: 6px;' }, smBookPhoneListBody)),
        UI.h('details', { style: 'font-size: 12px;' },
          UI.h('summary', { style: 'color: var(--ink-300); cursor: pointer; user-select: none;' }, 'Tham số SM (Sale ID / Dept / Division) — click để mở'),
          UI.h('div', { class: 'd-flex align-items-center gap-2', style: 'margin-top: 6px; flex-wrap: wrap;' },
            UI.h('span', { class: 'hint' }, 'Sale ID:'), smSaleIdInput,
            UI.h('span', { class: 'hint' }, 'Dept ID:'), smDeptIdInput,
            UI.h('span', { class: 'hint' }, 'Division:'), smDivCodeInput,
            UI.h('span', { class: 'hint' }, '— override khi Sale không phải ThiTLH'))),
        smBookStatus),
      field('ListMember (JSON)', listMemberJsonInput, 'RefibbmembersId chưa rõ nguồn lấy — sửa tay theo Sale thật'),
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Liên hệ thu cước')),
        UI.h('div', { style: 'margin-top: 6px;' }, billingListBody, addBillingButton)),
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Liên hệ kỹ thuật')),
        UI.h('div', { style: 'margin-top: 6px;' }, techListBody, addTechButton)),
      UI.h('label', { class: 'd-flex align-items-center gap-2', style: 'padding: 10px 0; border-top: 1px solid var(--ink-700); margin-top: 6px;' },
        autoApproveCheckbox,
        UI.h('span', { class: 'lbl' }, 'Tự động duyệt BGĐ + CM ngay sau khi Tạo thành công'),
        UI.h('span', { class: 'hint' }, '— hành động phê duyệt thật, mặc định tắt'),
        UI.h('span', null, 'BMS legacy (Tạo):'),
        bmsAdminInput,
        UI.h('span', null, '  BGĐ duyệt:'),
        bgdApproverInput,
        UI.h('span', null, '  CM duyệt:'),
        cmApproverInput),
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
    let selected1800Phone = null; // { phoneNumber, subcriberCharge }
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
        const radio = UI.h('input', { type: 'radio', name: 'phone1800pick' });
        if (selected1800Phone && selected1800Phone.phoneNumber === row.phoneNumber) radio.checked = true;
        radio.addEventListener('change', () => {
          selected1800Phone = { phoneNumber: row.phoneNumber, subcriberCharge: row.subcriberCharge || 0 };
        });
        const priceText = row.subcriberCharge != null
          ? `${Number(row.subcriberCharge).toLocaleString('vi-VN')}đ/tháng` : '';
        phone1800ListBody.appendChild(UI.h('label', {
          class: 'd-flex align-items-center gap-2', style: 'padding: 3px 0; cursor: pointer;',
        }, radio,
          UI.h('span', { class: 'mono' }, row.phoneNumber || '(?)'),
          UI.h('span', { class: 'hint' }, priceText)));
      });
      // Auto-select đầu tiên
      if (!selected1800Phone && available1800Phones.length > 0) {
        selected1800Phone = { phoneNumber: available1800Phones[0].phoneNumber,
          subcriberCharge: available1800Phones[0].subcriberCharge || 0 };
        phone1800ListBody.querySelector('input[type=radio]').checked = true;
      }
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
          selected1800Phone = null;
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
      selected1800Phone = null;
      phone1800ListBody.innerHTML = '';
      phone1800ListBody.appendChild(UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' },
        'Đã đổi vùng miền — bấm "Tải đầu số" lại.'));
    });
    const districtId1800Input = UI.h('input', { class: 'app-input', type: 'number', value: '0',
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
      class: 'app-input', type: 'text', value: 'demstaff.am', style: 'max-width: 160px; display: inline-block;',
    });

    function addLine1800() {
      const p = UI.h('p', { class: 'log-line' });
      status1800.appendChild(p);
      return p;
    }

    async function run1800AutoApprove(opportunityId) {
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

      const approveLine = addLine1800();
      approveLine.textContent = `⏳ BGĐ duyệt YCHD 1800 (${opportunityId})…`;
      let regCodes = [];
      try {
        const resp = await api.generate('voice1800.approve-registration', { bearerToken: bgdToken, opportunityId });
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

      // Bước 3: old-CM token để sync BMS v2
      const oldCmLine = addLine1800();
      oldCmLine.textContent = `⏳ Lấy old-CM token (${cmEmail}) để sync BMS v2…`;
      let oldCmToken;
      try {
        const { token, cached } = await getCachedOrFreshCmToken(cmEmail);
        oldCmToken = token;
        oldCmLine.textContent = cached ? `✓ Dùng lại old-CM token (${cmEmail})` : `✓ old-CM token OK (${cmEmail})`;
      } catch (err) {
        oldCmLine.textContent = '⚠ Lấy old-CM token lỗi (bỏ qua sync BMS v2): ' + (err.message || err);
        oldCmLine.classList.add('is-error');
        oldCmToken = null;
      }

      for (const regCode of regCodes) {
        // Bước A: new-CM
        const line = addLine1800();
        line.textContent = `⏳ new-CM thực hiện YCHD 1800 ${regCode}…`;
        let newCmDone = false;
        try {
          const resp = await api.generate('voice1800.cm-execute', { cmToken, regCode });
          const d = resp.result.data;
          line.textContent = d.skipped
            ? `✓ ${regCode} new-CM đã xong từ trước (HĐ ${d.contractNo || '?'})`
            : `✓ ${regCode} new-CM xong — HĐ ${d.contractNo || '?'}`;
          newCmDone = true;
        } catch (err) {
          line.textContent = `✗ new-CM lỗi ${regCode}: ` + (err.message || err);
          line.classList.add('is-error');
        }

        // Bước B: sync BMS v2 qua old-CM
        if (newCmDone && oldCmToken) {
          const syncLine = addLine1800();
          syncLine.textContent = `⏳ Sync BMS v2 (old-CM) cho ${regCode}…`;
          try {
            const resp = await api.generate('registration.approve-cm', { cmToken: oldCmToken, regCode });
            const d = resp.result.data;
            syncLine.textContent = d.skipped
              ? `✓ BMS v2 đã sync từ trước (HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'})`
              : `✓ BMS v2 sync xong — HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'}`;
          } catch (err) {
            syncLine.textContent = `✗ Sync BMS v2 lỗi ${regCode}: ` + (err.message || err);
            syncLine.classList.add('is-error');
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
        const serviceId = parseInt(serviceId1800Input.value, 10);
        const districtId = parseInt(districtId1800Input.value, 10);
        if (!saleEmail || !opportunityId || !registrationId) {
          addLine1800().textContent = '✗ Điền Tài khoản Sale + Mã cơ hội (đợi tra cứu tự động xong)';
          return;
        }
        if (!serviceId) {
          addLine1800().textContent = '✗ Điền Service ID (lấy từ GET /bms-service/api/registration/{id} → .data.serviceId)';
          return;
        }
        if (!districtId) {
          addLine1800().textContent = '✗ Điền District ID cho địa chỉ thanh toán (vd: 1000009799)';
          return;
        }
        if (!wardSelect.value) {
          addLine1800().textContent = '✗ Chưa chọn Phường/Xã triển khai — tải danh sách rồi chọn';
          return;
        }
        if (!selected1800Phone) {
          addLine1800().textContent = `✗ Chưa chọn đầu số ${currentServiceMeta()?.label || '1800'} — bấm "Tải đầu số" rồi chọn 1 số`;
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
          const insertLine = addLine1800();
          insertLine.textContent = `⏳ Tạo YCHD ${svcLabel} cho ${opportunityId} (registrationId=${registrationId})…`;
          const deployDateVal = (() => {
            const d = deployDateInput.value.trim();
            const m = d.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
            return m ? `${m[3]}-${m[1]}-${m[2]}` : d;
          })();
          const resp = await api.generate('voice1800.insert-registration', {
            bmsToken, smToken,
            serviceType: parseInt(svcType, 10),
            opportunityId, registrationId, taxId, serviceId,
            saleName: saleInput.value.trim(),
            locationId: locationSelect.value,
            locationName: locationSelect.selectedOptions[0].textContent,
            wardId: parseInt(wardSelect.value, 10),
            wardName: wardSelect.selectedOptions[0] ? wardSelect.selectedOptions[0].textContent : '',
            districtId,
            locationNumber: locationNumberInput.value.trim(),
            deployDate: deployDateVal,
            contactName: contactNameInput.value.trim(),
            contactPhone: contactPhoneInput.value.trim(),
            contactEmail: contactEmailInput.value.trim(),
            billingName: billing1800Name.value.trim(),
            billingEmail: billing1800Email.value.trim() || saleEmail,
            billingPhone: billing1800Phone.value.trim(),
            techName: tech1800Name.value.trim(),
            techEmail: tech1800Email.value.trim() || saleEmail,
            techPhone: tech1800Phone.value.trim(),
            feeContract: parseInt(feeContractInput.value, 10) || 0,
            monthlyFeeContract: parseInt(monthlyFeeContractInput.value, 10) || 0,
            dateContractMonth: parseInt(dateContractMonthInput.value, 10) || 1,
            limitCreditDay: parseInt(limitCreditDayInput.value, 10) || 30,
            effectiveDate: effectiveDate1800.value.trim(),
            ipMain: ipMain1800Input.value.trim(),
            portMain: portMain1800.value.trim(),
            voiceDirectionOpen: voiceDir1800.value.trim(),
            maxCall: parseInt(maxCall1800.value, 10) || 4,
            maxValue: parseInt(maxValue1800.value, 10) || 2000000,
            selectedPhoneNumber: selected1800Phone.phoneNumber,
            selectedPhoneCharge: selected1800Phone.subcriberCharge,
          });
          const d = resp.result.data;
          insertLine.textContent = `✓ YCHD ${svcLabel} tạo xong — số ${d.phoneNumber} · ${d.status}`;
          UI.toast('success', `Tạo YCHD ${svcLabel} ✓ — ${d.phoneNumber}`);
          if (autoApprove1800.checked) {
            await run1800AutoApprove(opportunityId);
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
      UI.h('div', { class: 'field-grid-3' },
        field('Service ID', serviceId1800Input, 'GET /registration/{id} → .data.serviceId'),
        v1800ContractSlot,
        field('Ngày hiệu lực HĐ (YYYY-MM-DD)', effectiveDate1800)),
      UI.h('div', { class: 'field-grid-3' },
        v1800DeploySlot,
        field('District ID (địa chỉ thanh toán)', districtId1800Input, 'ward-id của billing address — vd: 1000009799')),
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' },
          phoneSection1800LabelEl,
          phone1800Status),
        UI.h('div', { style: 'margin-top: 6px;' }, loadPhone1800Button),
        UI.h('div', { style: 'margin-top: 8px;' }, phone1800ListBody)),
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Liên hệ thu cước'),
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', billing1800Name),
          field('SĐT', billing1800Phone),
          field('Email', billing1800Email))),
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Liên hệ kỹ thuật'),
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', tech1800Name),
          field('SĐT', tech1800Phone),
          field('Email', tech1800Email))),
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Cấu hình đường truyền SIP'),
        UI.h('div', { class: 'field-grid-3' },
          field('IP kết nối', ipMain1800Input),
          field('Port SIP', portMain1800),
          field('Hướng cuộc gọi (mã phân cách ,)', voiceDir1800),
          field('Số CG tối đa', maxCall1800),
          field('Hạn mức sử dụng (VNĐ)', maxValue1800))),
      UI.h('label', { class: 'd-flex align-items-center gap-2', style: 'padding: 10px 0; border-top: 1px solid var(--ink-700); margin-top: 6px;' },
        autoApprove1800,
        UI.h('span', { class: 'lbl' }, 'Tự động BGĐ duyệt + CM ghi nhận sau khi tạo xong'),
        UI.h('span', { class: 'hint' }, '— hành động thật, mặc định tắt'),
        UI.h('span', null, 'BGĐ duyệt:'),
        bgdApprover1800Input,
        UI.h('span', null, '  CM duyệt:'),
        cmApprover1800),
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

    let availableCskhPhones = [];
    let selectedCskhPhone = null; // { phoneNumber, subcriberCharge }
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
        const radio = UI.h('input', { type: 'radio', name: 'phoneCskhPick' });
        if (selectedCskhPhone && selectedCskhPhone.phoneNumber === row.phoneNumber) radio.checked = true;
        radio.addEventListener('change', () => {
          selectedCskhPhone = { phoneNumber: row.phoneNumber, subcriberCharge: row.subcriberCharge || 0 };
        });
        const priceText = row.subcriberCharge != null
          ? `${Number(row.subcriberCharge).toLocaleString('vi-VN')}đ/tháng` : '';
        phoneCskhListBody.appendChild(UI.h('label', {
          class: 'd-flex align-items-center gap-2', style: 'padding: 3px 0; cursor: pointer;',
        }, radio,
          UI.h('span', { class: 'mono' }, row.phoneNumber || '(?)'),
          UI.h('span', { class: 'hint' }, priceText)));
      });
      if (!selectedCskhPhone && availableCskhPhones.length > 0) {
        selectedCskhPhone = { phoneNumber: availableCskhPhones[0].phoneNumber,
          subcriberCharge: availableCskhPhones[0].subcriberCharge || 0 };
        phoneCskhListBody.querySelector('input[type=radio]').checked = true;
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
          selectedCskhPhone = null;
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
      selectedCskhPhone = null;
      phoneCskhListBody.innerHTML = '';
      phoneCskhListBody.appendChild(UI.h('p', { class: 'gen-signature', style: 'color: var(--ink-300); margin: 0;' },
        'Đã đổi Nền tảng/Đối tác — bấm "Tải số CSKH" lại.'));
    }));

    const autoApproveCskh = UI.h('input', { type: 'checkbox', checked: true });
    const bgdApproverCskhInput = UI.h('input', {
      class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width: 160px; display: inline-block;',
    });
    const cmApproverCskh = UI.h('input', {
      class: 'app-input', type: 'text', value: 'demstaff.am', style: 'max-width: 160px; display: inline-block;',
    });
    const statusCskh = UI.h('div', { class: 'gen-log' });
    function addLineCskh() {
      const p = UI.h('p', { class: 'log-line' });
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

      const oldCmLine = addLineCskh();
      oldCmLine.textContent = `⏳ Lấy old-CM token (${cmEmail}) để sync BMS v2…`;
      let oldCmToken;
      try {
        const { token, cached } = await getCachedOrFreshCmToken(cmEmail);
        oldCmToken = token;
        oldCmLine.textContent = cached ? `✓ Dùng lại old-CM token (${cmEmail})` : `✓ old-CM token OK (${cmEmail})`;
      } catch (err) {
        oldCmLine.textContent = '⚠ Lấy old-CM token lỗi (bỏ qua sync BMS v2): ' + (err.message || err);
        oldCmLine.classList.add('is-error');
        oldCmToken = null;
      }

      for (const regCode of regCodes) {
        const line = addLineCskh();
        line.textContent = `⏳ new-CM thực hiện YCHD CSKH ${regCode}…`;
        let newCmDone = false;
        try {
          const resp = await api.generate('cskh.cm-execute', { cmToken, regCode });
          const d = resp.result.data;
          line.textContent = d.skipped
            ? `✓ ${regCode} new-CM đã xong từ trước (HĐ ${d.contractNo || '?'})`
            : `✓ ${regCode} new-CM xong — HĐ ${d.contractNo || '?'}`;
          newCmDone = true;
        } catch (err) {
          // create-contract CSKH chưa finalize (chưa sinh phụ lục / chưa sync DEM).
          // cm-execute đã DỪNG, KHÔNG đánh dấu status=4 → record KHÔNG bị khóa.
          // KHÔNG chạy old-CM (nó sẽ UpdateStatus=4 làm khóa record ở trạng thái
          // lệch). Hướng dẫn user duyệt DEM tay.
          line.textContent = `✗ new-CM chưa finalize ${regCode}: ` + (err.message || err);
          line.classList.add('is-error');
          const hint = addLineCskh();
          hint.textContent = `→ Record CHƯA bị khóa. Vào new-CM duyệt DEM tay cho ${regCode}, hoặc bấm chạy lại.`;
        }
        // Chỉ sync BMS v2 (old-CM) khi new-CM đã finalize thành công (có phụ lục).
        // Nếu new-CM lỗi → KHÔNG chạy old-CM (tránh UpdateStatus=4 khóa record).
        if (newCmDone && oldCmToken) {
          const syncLine = addLineCskh();
          syncLine.textContent = `⏳ Sync BMS v2 (old-CM) cho ${regCode}…`;
          try {
            const resp = await api.generate('registration.approve-cm', { cmToken: oldCmToken, regCode });
            const d = resp.result.data;
            syncLine.textContent = d.skipped
              ? `✓ BMS v2 đã sync từ trước (HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'})`
              : `✓ BMS v2 sync xong — HĐ ${d.contractNo || '?'} · PL ${d.subContractNo || '?'}`;
          } catch (err) {
            syncLine.textContent = `✗ Sync BMS v2 lỗi ${regCode}: ` + (err.message || err);
            syncLine.classList.add('is-error');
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
        if (!selectedCskhPhone) { addLineCskh().textContent = '✗ Chưa chọn số CSKH — bấm "Tải số CSKH" rồi chọn 1 số'; return; }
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

          const insertLine = addLineCskh();
          insertLine.textContent = `⏳ Tạo YCHD CSKH cho ${opportunityId} (registrationId=${registrationId})…`;
          const deployDateVal = (() => {
            const d = deployDateInput.value.trim();
            const m = d.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
            return m ? `${m[3]}-${m[1]}-${m[2]}` : d;
          })();
          const resp = await api.generate('cskh.insert-registration', {
            bmsToken, smToken,
            opportunityId, registrationId, taxId, serviceId,
            saleName: saleInput.value.trim(),
            platform: platformCskhSelect.value,
            partnerId: parseInt(partnerCskhSelect.value, 10),
            packageProfile: parseInt(packageProfileCskhInput.value, 10) || 1,
            autoCall: parseInt(autoCallCskhSelect.value, 10) || 0,
            locationId: locationSelect.value,
            locationName: locationSelect.selectedOptions[0].textContent,
            wardId: parseInt(wardSelect.value, 10),
            wardName: wardSelect.selectedOptions[0] ? wardSelect.selectedOptions[0].textContent : '',
            districtId,
            locationNumber: locationNumberInput.value.trim(),
            deployDate: deployDateVal,
            contactName: contactNameInput.value.trim(),
            contactPhone: contactPhoneInput.value.trim(),
            contactEmail: contactEmailInput.value.trim(),
            billingName: billingCskhName.value.trim(),
            billingEmail: billingCskhEmail.value.trim() || saleEmail,
            billingPhone: billingCskhPhone.value.trim(),
            techName: techCskhName.value.trim(),
            techEmail: techCskhEmail.value.trim() || saleEmail,
            techPhone: techCskhPhone.value.trim(),
            feeContract: parseInt(feeContractInput.value, 10) || 0,
            monthlyFeeContract: parseInt(monthlyFeeContractInput.value, 10) || 0,
            dateContractMonth: parseInt(dateContractMonthInput.value, 10) || 1,
            limitCreditDay: parseInt(limitCreditDayInput.value, 10) || 30,
            effectiveDate: effectiveDateCskh.value.trim(),
            ipMain: ipMainCskhInput.value.trim(),
            portMain: portMainCskhInput.value.trim(),
            ipMainType: parseInt(ipMainTypeCskhSelect.value, 10) || 1,
            maxValue: parseInt(maxValueCskhInput.value, 10) || 2000000,
            priceJson: priceJsonCskhInput.value.trim() || '[]',
            isManyPrices: 0,
            selectedPhoneNumber: selectedCskhPhone.phoneNumber,
            selectedPhoneCharge: selectedCskhPhone.subcriberCharge,
          });
          const d = resp.result.data;
          insertLine.textContent = `✓ YCHD CSKH tạo xong — số ${d.phoneNumber} · ${d.status}`;
          UI.toast('success', `Tạo YCHD CSKH ✓ — ${d.phoneNumber}`);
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
      UI.h('div', { class: 'field-grid-3' },
        field('Service ID', serviceIdCskhInput, 'GET /registration/{id} → .data.serviceId'),
        cskhContractSlot,
        field('Ngày hiệu lực HĐ (YYYY-MM-DD)', effectiveDateCskh)),
      UI.h('div', { class: 'field-grid-3' },
        cskhDeploySlot,
        field('District ID (địa chỉ thanh toán)', districtIdCskhInput, 'ward-id của billing address — vd: 1000009712'),
        field('Auto Call', autoCallCskhSelect)),
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Nền tảng & Đối tác (quyết định danh sách số)'),
        UI.h('div', { class: 'field-grid-3' },
          field('Nền tảng', platformCskhSelect, '81=VOIP, 82=Brandname'),
          field('Đối tác triển khai', partnerCskhSelect, 'ViHAT=2 (đã xác nhận có số)'),
          field('Gói Profile (CC/SPS)', packageProfileCskhInput, '1 = KH bình thường'))),
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' },
          UI.h('span', { class: 'lbl' }, 'Số CSKH'),
          phoneCskhStatus),
        UI.h('div', { style: 'margin-top: 6px;' }, loadPhoneCskhButton),
        UI.h('div', { style: 'margin-top: 8px;' }, phoneCskhListBody)),
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Cấu hình kết nối (SIP)'),
        UI.h('div', { class: 'field-grid-3' },
          field('IP kết nối', ipMainCskhInput),
          field('Port SIP', portMainCskhInput),
          field('Loại đường truyền', ipMainTypeCskhSelect),
          field('Hạn mức sử dụng (VNĐ)', maxValueCskhInput))),
      UI.h('label', { class: 'd-block' },
        UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Giá bán theo hướng gọi (JSON)')),
        priceJsonCskhInput,
        UI.h('span', { class: 'hint' }, 'lấy sẵn từ cấu hình đầu số — để [] nếu không có')),
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Liên hệ thu cước'),
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', billingCskhName),
          field('SĐT', billingCskhPhone),
          field('Email', billingCskhEmail))),
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Liên hệ kỹ thuật'),
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', techCskhName),
          field('SĐT', techCskhPhone),
          field('Email', techCskhEmail))),
      UI.h('label', { class: 'd-flex align-items-center gap-2', style: 'padding: 10px 0; border-top: 1px solid var(--ink-700); margin-top: 6px;' },
        autoApproveCskh,
        UI.h('span', { class: 'lbl' }, 'Tự động BGĐ duyệt + CM ghi nhận sau khi tạo xong'),
        UI.h('span', { class: 'hint' }, '— hành động thật, mặc định tắt'),
        UI.h('span', null, 'BGĐ duyệt:'),
        bgdApproverCskhInput,
        UI.h('span', null, '  CM duyệt:'),
        cmApproverCskh),
      statusCskh);
    // ── end CSKH form ───────────────────────────────────────────────────────────

    // ── OnCallCX (SM) form ──────────────────────────────────────────────────────
    // serviceGroup=13000 (Tổng đài) / serviceType=13007 (OnCallCX). Capture live
    // 2026-11-27 (xem memory/api-contracts.md §SM). GET-side đã wire (gói / validate
    // email / đầu số theo HĐ Voice). POST wired 2026-11-28 via sm.oncallcx.insert-registration.
    const btnSmStyle = 'margin-top: 6px; padding: 6px 14px; font-size: 12px; width: auto;';
    const statusOncallcx = UI.h('div', { class: 'gen-log' });
    function addLineOncallcx() { const p = UI.h('p', { class: 'log-line' }); statusOncallcx.appendChild(p); return p; }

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
    const autoCompleteDeployOncall = UI.h('input', { type: 'checkbox', checked: false });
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
              const resp = await api.generate('sm.sd.complete-deploy', { smToken, deployCode });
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
        autoCompleteDeploy: autoCompleteDeployOncall.checked,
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
          // tổng quát sm.tongdai.insert-registration cho dịch vụ Tổng đài chưa tách.
          const SM_INSERT_GEN = {
            'oncallcx': 'sm.oncallcx.insert-registration',
            'tongdai-oncall': 'sm.tongdai-oncall.insert-registration',
          };
          const genType = SM_INSERT_GEN[meta.value] || 'sm.tongdai.insert-registration';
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
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Thông số dịch vụ OnCallCX'),
        UI.h('label', { class: 'd-block' },
          UI.h('div', { class: 'field-label' }, UI.h('span', { class: 'lbl' }, 'Email user CRM/CX'), emailCrmOncallStatus),
          emailCrmOncallInput,
          UI.h('div', { style: 'margin-top:6px;' }, validateEmailOncallButton)),
        UI.h('div', { style: 'margin-top:8px;' }, field('Thông tin modem (site KHG)', modemOncallInput))),
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Domain (OnCallCX)'),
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
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Liên hệ thu cước'),
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', billingOncallName),
          field('SĐT', billingOncallPhone),
          field('Email', billingOncallEmail))),
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Liên hệ kỹ thuật'),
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
        UI.h('div', { class: 'hint', style: 'margin-bottom: 6px;' },
          autoCompleteDeployOncall, ' Tick triển khai hoàn tất (sau DEM/CM → Phân công + Cấu hình + Gửi nghiệm thu + Hoàn tất phiếu triển khai)'),
        UI.h('div', { class: 'field-grid-3', style: 'margin-top: 6px;' },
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
    const autoCompleteDeploySd = UI.h('input', { type: 'checkbox', checked: false });
    const sdBgdApprover = UI.h('input', { class: 'app-input', type: 'text', value: 'DuyVM4', style: 'max-width:160px;display:inline-block;' });
    const sdCmApprover  = UI.h('input', { class: 'app-input', type: 'text', value: 'duyvm4', style: 'max-width:160px;display:inline-block;' });
    const sdDeployUser  = UI.h('input', { class: 'app-input', type: 'text', value: 'duyvm4', style: 'max-width:160px;display:inline-block;' });
    const statusSd = UI.h('div', { class: 'gen-status' });
    function addLineSd() { const p = UI.h('p', { class: 'log-line' }); statusSd.appendChild(p); return p; }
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

          const SD_INSERT_GEN = {
            'sm-azure':        'sm.azure.insert-registration',
            'sm-office365':    'sm.office365.insert-registration',
            'sm-window365':    'sm.windows365.insert-registration',
            'sm-sdwan':        'sm.sdwan.insert-registration',
            'sm-autocall':     'sm.autocall.insert-registration',
            'sm-higiocloud':   'sm.higio.insert-registration',
            'sm-hosting-email':'sm.hosting.insert-registration',
          };
          const sdGenType = SD_INSERT_GEN[meta.value] || 'sm.sd.insert-registration';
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
              autoCompleteDeploy: autoCompleteDeploySd.checked,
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
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Thông số dịch vụ (serviceInfor)'),
        sdDataFieldsBody),
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Sản phẩm dịch vụ (add-on)'),
        UI.h('div', { style: 'margin-bottom: 6px;' }, sdLoadServicesButton, ' ', sdServicesStatus),
        sdServicesBody),
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Liên hệ thu cước'),
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', sdBillingName), field('SĐT', sdBillingPhone), field('Email', sdBillingEmail))),
      UI.h('fieldset', { style: 'border: 1px solid var(--ink-700); border-radius: 4px; padding: 10px; margin: 8px 0;' },
        UI.h('legend', { class: 'hint', style: 'padding: 0 6px;' }, 'Liên hệ kỹ thuật'),
        UI.h('div', { class: 'field-grid-3' },
          field('Tên', sdTechName), field('SĐT', sdTechPhone), field('Email', sdTechEmail))),
      UI.h('label', { class: 'd-block', style: 'margin-top: 10px;' },
        UI.h('div', { class: 'hint', style: 'margin-bottom: 6px;' },
          autoApproveSd, ' Tự động BGĐ duyệt + DEM/CM ghi nhận sau khi tạo (hành động thật, mặc định tắt)'),
        UI.h('div', { class: 'field-grid-3', style: 'margin-top: 6px;' },
          field('BGĐ duyệt', sdBgdApprover),
          field('DEM/CM ghi nhận', sdCmApprover))),
      UI.h('label', { class: 'd-block', style: 'margin-top: 10px;' },
        UI.h('div', { class: 'hint', style: 'margin-bottom: 6px;' },
          autoCompleteDeploySd, ' Tick triển khai hoàn tất (sau DEM/CM → Phân công + Hoàn tất phiếu triển khai, lấy số HĐ)'),
        UI.h('div', { class: 'field-grid-3', style: 'margin-top: 6px;' },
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
        const chosenPhones = availablePhones.filter((row) => selectedPhoneIds.has(row.id));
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
          try {
            const c = await getCachedOrFreshIvoiceSession(saleEmail);
            ivoiceCookieHeader = c.cookieHeader;
            ivoiceLoginLine.textContent = c.cached
              ? `✓ Dùng lại session IVOICE (${saleEmail}, còn hạn)`
              : `✓ Đăng nhập IVOICE thành công (${saleEmail})`;
          } catch (err) {
            ivoiceLoginLine.textContent = '✗ Đăng nhập IVOICE lỗi: ' + (err.message || err);
            ivoiceLoginLine.classList.add('is-error');
            return;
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
            const c = await getCachedOrFreshBmsLegacySession(bmsAdminEmail, refCode);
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
      if (!meta || !meta.supported) {
        body.appendChild(unsupportedBody);
      } else if (meta.value === '1800' || meta.value === '1900') {
        const svcLabel = meta.label || '1800';
        loadPhone1800Button.textContent = `Tải đầu số ${svcLabel}`;
        submit1800Button.textContent = `Tạo YCHD ${svcLabel}`;
        phoneSection1800LabelEl.textContent = `Đầu số ${svcLabel}`;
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
        body.appendChild(formOncallcxBody);
        footer.appendChild(submitOncallcxButton);
      } else if (meta.sdGeneric) {
        submitSdButton.textContent = `Tạo YCTHD ${meta.label}`;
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
    const identityBody = UI.h('div', { class: 'gen-body' },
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

    const typePickerBar = UI.h('div', {
      class: 'gen-body',
      style: 'border-bottom: 1px solid var(--ink-700); padding-bottom: 14px; margin-bottom: 0;',
    },
      field(pageKind === 'sm' ? 'Loại dịch vụ (SM)' : 'Loại dịch vụ (Đầu số thoại)', typeSelect),
      derivedSummary);

    return UI.h('article', { class: 'gen-card' },
      typePickerBar,
      UI.h('header', { class: 'gen-header' },
        UI.h('div', { class: 'd-flex justify-content-between align-items-start gap-2' },
          UI.h('div', null,
            UI.h('div', { class: 'gen-eyebrow' }, UI.h('span', { class: 'dot' }), 'Opportunity'),
            UI.h('h3', { class: 'gen-title' }, (pageKind === 'sm' ? 'SM' : 'Ivoice') + ' — Tạo yêu cầu HĐ/PL')),
          genClassEl),
        UI.h('p', { class: 'gen-signature' },
          '✅ Đã xác nhận: Điện thoại cố định (2026-09-07 · CH00085411), 1800 (2026-09-15 · CH00085565). Cần RegistrationId đã tồn tại sẵn (bước "Xác nhận tạo yêu cầu hợp đồng" vẫn thao tác tay).')),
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
      renderMaster();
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
