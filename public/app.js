/* global io */
(() => {
  // Socket connects only after the account login succeeds (server gates it).
  const socket = io({ autoConnect: false });
  let currentUser = null;

  // ---- state ----
  let state = {
    loggedIn: false,
    loggingIn: false,
    uid: null,
    displayName: null,
    myAvatar: null,
    qr: { status: "idle", image: null, message: "", scannedName: null },
  };
  let threads = [];
  let activeThreadId = null;
  const cache = new Map(); // threadId -> { list: [], ids: Set }

  // ---- elements ----
  const $ = (id) => document.getElementById(id);
  const loginScreen = $("login-screen");
  const appLayout = $("app-layout");
  const btnLogin = $("btn-login");
  const qrPanel = $("qr-panel");
  const qrImage = $("qr-image");
  const qrImageWrap = $("qr-image-wrap");
  const qrStatus = $("qr-status");
  const qrScanned = $("qr-scanned-name");
  const btnRetry = $("btn-retry-qr");
  const meAvatar = $("me-avatar");
  const meName = $("me-name");
  const btnRefresh = $("btn-refresh");
  const threadSearch = $("thread-search");
  const threadListEl = $("thread-list");
  const threadEmpty = $("thread-empty");
  const chatHeader = $("chat-header");
  const chatAvatar = $("chat-avatar");
  const chatTitleText = $("chat-title-text");
  const messagesEl = $("messages");
  const chatEmpty = $("chat-empty");
  const sendForm = $("send-form");
  const messageInput = $("message-input");
  const authScreen = $("auth-screen");
  const authForm = $("auth-form");
  const authUsername = $("auth-username");
  const authPassword = $("auth-password");
  const authError = $("auth-error");
  const otpPanel = $("otp-panel");
  const otpVerify = $("otp-verify");
  const otpCode = $("otp-code");
  const otpSubmit = $("otp-submit");
  const otpMsg = $("otp-msg");
  const otpBack = $("otp-back");
  const btnLogout = $("btn-logout");
  const appShell = $("app-shell");
  const appSidebar = $("app-sidebar");
  const appResizer = $("app-resizer");
  const accountBtn = $("account-btn");
  const accountDropdown = $("account-dropdown");
  const accountName = $("account-name");
  const accountAvatar = $("account-avatar");
  const toastEl = $("toast");

  // =========================================================================
  // time helpers
  // =========================================================================
  const pad = (n) => String(n).padStart(2, "0");

  function normalizeTs(ts) {
    let n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return Date.now();
    if (n < 1e12) n *= 1000;
    return n;
  }
  function dayKey(ts) {
    const d = new Date(normalizeTs(ts));
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }
  function isSameDay(a, b) {
    return dayKey(a) === dayKey(b);
  }
  function formatMessageTime(ts) {
    const d = new Date(normalizeTs(ts));
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (isSameDay(d, now)) return hm;
    if (isSameDay(d, yesterday)) return `Hôm qua, ${hm}`;
    if (d.getFullYear() === now.getFullYear())
      return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}, ${hm}`;
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}, ${hm}`;
  }
  function formatDateDivider(ts) {
    const d = new Date(normalizeTs(ts));
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (isSameDay(d, now)) return "Hôm nay";
    if (isSameDay(d, yesterday)) return "Hôm qua";
    return d.toLocaleDateString("vi-VN", {
      weekday: "long",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
  }

  // =========================================================================
  // avatar element (img with initials fallback)
  // =========================================================================
  function fillAvatar(el, url, name) {
    const initials = (name || "?").trim().charAt(0).toUpperCase() || "?";
    el.textContent = initials;
    el.replaceChildren(document.createTextNode(initials));
    if (url) {
      const img = new Image();
      img.alt = "";
      img.onload = () => el.replaceChildren(img);
      img.onerror = () => {}; // keep initials
      img.src = url;
    }
  }
  function makeAvatar(size, url, name) {
    const el = document.createElement("div");
    el.className = `avatar avatar-${size}`;
    fillAvatar(el, url, name);
    return el;
  }

  // =========================================================================
  // login / QR
  // =========================================================================
  function applyState(next) {
    state = { ...state, ...next };
    if (state.loggedIn) {
      loginScreen.classList.add("hidden");
      appLayout.classList.remove("hidden");
      meName.textContent = state.displayName || "Zalo Web";
      fillAvatar(meAvatar, state.myAvatar, state.displayName);
    } else {
      appLayout.classList.add("hidden");
      loginScreen.classList.remove("hidden");
      renderQR(state.qr || {}, state.loggingIn);
    }
  }

  function renderQR(qr, loggingIn) {
    const status = qr.status || "idle";
    const idle = status === "idle";

    btnLogin.classList.toggle("hidden", !idle || loggingIn);
    btnLogin.disabled = loggingIn;
    qrPanel.classList.toggle("hidden", idle);

    if (qr.image) {
      qrImage.src = qr.image;
      qrImageWrap.classList.remove("hidden");
    } else {
      qrImage.removeAttribute("src");
      qrImageWrap.classList.add("hidden");
    }

    qrStatus.textContent = qr.message || "";

    if (qr.scannedName) {
      qrScanned.textContent = `Xin chào, ${qr.scannedName}`;
      qrScanned.classList.remove("hidden");
    } else {
      qrScanned.classList.add("hidden");
    }

    const retryable = ["expired", "declined", "error"].includes(status);
    btnRetry.classList.toggle("hidden", !retryable);
  }

  async function startLogin() {
    btnLogin.disabled = true;
    try {
      const res = await fetch("/api/login/start", { method: "POST" });
      const data = await res.json();
      applyState(data.state || data);
    } catch (err) {
      qrStatus.textContent = "Không gọi được máy chủ. Thử lại.";
      btnLogin.disabled = false;
    }
  }

  btnLogin.addEventListener("click", startLogin);
  btnRetry.addEventListener("click", startLogin);

  // =========================================================================
  // threads (sidebar)
  // =========================================================================
  function upsertThreadLocal(t) {
    const i = threads.findIndex((x) => x.id === t.id);
    if (i >= 0) threads[i] = { ...threads[i], ...t };
    else threads.push(t);
    sortThreads();
  }
  function sortThreads() {
    threads.sort(
      (a, b) =>
        (b.lastMessageAt || b.updatedAt || 0) - (a.lastMessageAt || a.updatedAt || 0)
    );
  }
  function getThreadById(id) {
    return threads.find((t) => t.id === id);
  }

  function renderThreads() {
    const q = (threadSearch.value || "").trim().toLowerCase();
    const filtered = threads.filter((t) => {
      if (!q) return true;
      return (
        (t.title || "").toLowerCase().includes(q) ||
        (t.lastMessage || "").toLowerCase().includes(q) ||
        (t.id || "").toLowerCase().includes(q)
      );
    });

    threadListEl.replaceChildren();
    threadEmpty.classList.toggle("hidden", filtered.length > 0);
    if (filtered.length === 0 && q) {
      threadEmpty.textContent = "Không tìm thấy cuộc trò chuyện phù hợp.";
      threadEmpty.classList.remove("hidden");
    }

    for (const t of filtered) {
      const li = document.createElement("li");
      li.className = "thread-item" + (t.id === activeThreadId ? " active" : "");
      li.dataset.id = t.id;

      const av = makeAvatar(44, t.avatar, t.title || t.id);
      const body = document.createElement("div");
      body.className = "thread-body";

      const title = document.createElement("div");
      title.className = "thread-title";
      title.textContent = t.title || t.id;

      const preview = document.createElement("div");
      preview.className = "thread-preview";
      preview.textContent = t.lastMessage || "";

      body.append(title, preview);
      li.append(av, body);
      li.addEventListener("click", () => selectThread(t.id));
      threadListEl.appendChild(li);
    }
  }

  threadSearch.addEventListener("input", renderThreads);

  btnRefresh.addEventListener("click", async () => {
    btnRefresh.disabled = true;
    try {
      const res = await fetch("/api/threads/refresh", { method: "POST" });
      const data = await res.json();
      if (data.threads) {
        threads = data.threads;
        sortThreads();
        renderThreads();
      }
    } catch {
      /* ignore */
    } finally {
      btnRefresh.disabled = false;
    }
  });

  // =========================================================================
  // messages (chat pane)
  // =========================================================================
  function getCache(threadId) {
    return cache.get(threadId);
  }
  function addToCache(threadId, msg) {
    const c = cache.get(threadId);
    if (!c) return false; // thread not loaded yet
    if (c.ids.has(msg.id)) return false; // dedupe
    c.ids.add(msg.id);
    c.list.push(msg);
    c.list.sort((a, b) => normalizeTs(a.ts) - normalizeTs(b.ts));
    return true;
  }

  async function selectThread(threadId) {
    activeThreadId = threadId;
    renderThreads(); // refresh active highlight

    const t = getThreadById(threadId) || { id: threadId, title: threadId };
    chatHeader.classList.remove("hidden");
    chatEmpty.classList.add("hidden");
    sendForm.classList.remove("hidden");
    chatTitleText.textContent = t.title || t.id;
    fillAvatar(chatAvatar, t.avatar, t.title || t.id);

    const cached = getCache(threadId);
    if (cached) {
      renderMessages(t, cached.list);
      return;
    }

    messagesEl.replaceChildren();
    const loading = document.createElement("div");
    loading.className = "messages-loading";
    loading.textContent = "Đang tải lịch sử…";
    messagesEl.appendChild(loading);

    try {
      const res = await fetch(`/api/messages/${encodeURIComponent(threadId)}`);
      const data = await res.json();
      const list = data.messages || [];
      cache.set(threadId, { list, ids: new Set(list.map((m) => m.id)) });
      if (activeThreadId === threadId) renderMessages(t, list);
    } catch (err) {
      messagesEl.replaceChildren();
      const e = document.createElement("div");
      e.className = "messages-loading";
      e.textContent = "Không tải được lịch sử tin nhắn.";
      messagesEl.appendChild(e);
    }
  }

  function renderMessages(thread, list) {
    messagesEl.replaceChildren();
    const isGroup = thread.threadType === 1;
    let lastDay = null;

    for (const m of list) {
      const dk = dayKey(m.ts);
      if (dk !== lastDay) {
        const div = document.createElement("div");
        div.className = "date-divider";
        div.textContent = formatDateDivider(m.ts);
        messagesEl.appendChild(div);
        lastDay = dk;
      }
      messagesEl.appendChild(buildBubbleRow(thread, m, isGroup));
    }

    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function buildBubbleRow(thread, m, isGroup) {
    const row = document.createElement("div");
    row.className = "bubble-row " + (m.isSelf ? "self" : "other");

    let avatarUrl, avatarName;
    if (m.isSelf) {
      avatarUrl = m.senderAvatar || state.myAvatar;
      avatarName = state.displayName || "Tôi";
    } else if (isGroup) {
      avatarUrl = m.senderAvatar || null;
      avatarName = m.senderName || thread.title || "?";
    } else {
      avatarUrl = m.senderAvatar || thread.avatar || null;
      avatarName = thread.title || m.senderName || "?";
    }
    const av = makeAvatar(32, avatarUrl, avatarName);

    const wrap = document.createElement("div");
    wrap.className = "bubble-wrap";

    const bubble = document.createElement("div");
    bubble.className = "bubble";
    if (isGroup && !m.isSelf && m.senderName) {
      const s = document.createElement("span");
      s.className = "sender";
      s.textContent = m.senderName;
      bubble.appendChild(s);
    }
    bubble.appendChild(document.createTextNode(m.content || ""));

    const time = document.createElement("div");
    time.className = "bubble-time";
    time.textContent = formatMessageTime(m.ts);

    wrap.append(bubble, time);

    if (m.isSelf) row.append(wrap, av);
    else row.append(av, wrap);
    return row;
  }

  // =========================================================================
  // send
  // =========================================================================
  sendForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = messageInput.value.trim();
    if (!text || !activeThreadId) return;
    const thread = getThreadById(activeThreadId);
    messageInput.value = "";

    try {
      const res = await fetch("/api/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: activeThreadId,
          text,
          threadType: thread?.threadType ?? 0,
        }),
      });
      const data = await res.json();
      if (data.ok && data.message) {
        const added = addToCache(activeThreadId, data.message);
        if (added) renderMessages(thread || { id: activeThreadId }, getCache(activeThreadId).list);
      } else {
        messageInput.value = text; // restore on failure
        alert(data.error || "Gửi tin thất bại.");
      }
    } catch (err) {
      messageInput.value = text;
      alert("Không gửi được tin nhắn.");
    }
  });

  // =========================================================================
  // socket events
  // =========================================================================
  socket.on("state", applyState);

  socket.on("threads", (list) => {
    threads = list || [];
    sortThreads();
    renderThreads();
  });

  socket.on("thread-refresh", (t) => {
    if (!t || !t.id) return;
    upsertThreadLocal(t);
    renderThreads();
    if (t.id === activeThreadId) {
      chatTitleText.textContent = t.title || t.id;
      fillAvatar(chatAvatar, t.avatar, t.title || t.id);
    }
  });

  socket.on("new-message", (m) => {
    if (!m || !m.threadId) return;
    const added = addToCache(m.threadId, m);
    if (added && m.threadId === activeThreadId) {
      const t = getThreadById(activeThreadId) || { id: activeThreadId };
      renderMessages(t, getCache(activeThreadId).list);
    }
  });

  socket.on("activity-log", (log) => {
    if (log && logListEl && document.contains(logListEl) && prependLogRow) {
      prependLogRow(log);
    }
  });

  socket.on("tunnel-state", (s) => {
    if (s && applyTunnelState && tunnelWrapEl && document.contains(tunnelWrapEl)) {
      applyTunnelState(s);
    }
  });

  // =========================================================================
  // config modal + extensible tab system
  // =========================================================================
  const btnConfig = $("btn-config");
  const configModal = $("config-modal");
  const configClose = $("config-close");
  const configTabs = $("config-tabs");
  const configTabContent = $("config-tab-content");

  // To add a tab later: push { id, label, render(container) } here. No layout
  // changes needed — the tab bar and content area are built from this list.
  const CONFIG_TABS = [
    { id: "auto-reply", label: "Trả lời tự động", render: renderAutoReplyTab },
    { id: "ai-chat", label: "AI Chat", render: renderAiChatTab },
    { id: "knowledge", label: "Tri thức", render: renderKnowledgeTab },
    { id: "logs", label: "LOG", render: renderLogTab },
    { id: "tunnel", label: "Cloudflare Tunnel", render: renderTunnelTab },
    { id: "email", label: "Email", render: renderEmailTab },
    { id: "backup", label: "BACKUP", render: renderBackupTab },
    { id: "account", label: "Tài khoản", render: renderAccountTab },
  ];
  let activeTabId = CONFIG_TABS[0]?.id || null;

  function openConfig() {
    configModal.classList.remove("hidden");
    selectTab(activeTabId);
  }
  function closeConfig() {
    configModal.classList.add("hidden");
  }
  function buildTabBar() {
    configTabs.replaceChildren();
    for (const tab of CONFIG_TABS) {
      const b = document.createElement("button");
      b.className = "config-tab" + (tab.id === activeTabId ? " active" : "");
      b.textContent = tab.label;
      b.addEventListener("click", () => selectTab(tab.id));
      configTabs.appendChild(b);
    }
  }
  function selectTab(id) {
    activeTabId = id;
    buildTabBar();
    const tab = CONFIG_TABS.find((t) => t.id === id);
    configTabContent.replaceChildren();
    if (tab) tab.render(configTabContent);
  }

  if (btnConfig) btnConfig.addEventListener("click", openConfig);
  if (configClose) configClose.addEventListener("click", closeConfig);
  if (configModal)
    configModal.addEventListener("click", (e) => {
      if (e.target === configModal) closeConfig();
    });

  // =========================================================================
  // app shell: modules, account dropdown, toast, resizer
  // =========================================================================
  const navItems = Array.from(document.querySelectorAll(".nav-item[data-module]"));
  const moduleEls = {
    chat: $("module-chat"),
    emails: $("module-emails"),
    menu: $("module-menu"),
    note: $("module-note"),
  };

  function selectModule(id) {
    for (const item of navItems) item.classList.toggle("active", item.dataset.module === id);
    for (const [key, el] of Object.entries(moduleEls)) {
      if (el) el.classList.toggle("hidden", key !== id);
    }
    if (id === "emails") ensureEmailsModule();
    // Loky Food module lives in its own file (menu-module.js) and exposes a
    // global hook so app.js stays decoupled from it.
    if (id === "menu" && window.MenuModule) window.MenuModule.ensure();
  }
  for (const item of navItems) {
    item.addEventListener("click", () => selectModule(item.dataset.module));
  }

  // toast
  let toastTimer = null;
  function toast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add("hidden"), 2600);
  }

  // account dropdown
  function closeDropdown() {
    accountDropdown.classList.add("hidden");
    accountBtn.classList.remove("open");
  }
  accountBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = accountDropdown.classList.toggle("hidden") === false;
    accountBtn.classList.toggle("open", open);
  });
  document.addEventListener("click", (e) => {
    if (!accountDropdown.classList.contains("hidden") && !e.target.closest(".app-account")) {
      closeDropdown();
    }
  });
  accountDropdown.addEventListener("click", (e) => {
    const item = e.target.closest(".dropdown-item");
    if (!item) return;
    closeDropdown();
    if (item.dataset.action === "profile") toast("Thông tin cá nhân — đang được xây dựng…");
    else if (item.dataset.action === "config") openConfig();
  });

  // backup button + progress (bottom of sidebar)
  const btnBackup = $("btn-backup");
  const backupProgress = $("backup-progress");
  const backupBarFill = $("backup-bar-fill");
  const backupStep = $("backup-step");
  // set by renderBackupTab so a finished run refreshes the history table live.
  let reloadBackupLogs = null;

  function showBackupProgress(percent, step) {
    if (!backupProgress) return;
    backupProgress.classList.remove("hidden");
    backupBarFill.style.width = Math.max(0, Math.min(100, percent)) + "%";
    backupBarFill.classList.remove("err");
    backupStep.textContent = step || "";
  }
  if (btnBackup) {
    btnBackup.addEventListener("click", async () => {
      btnBackup.disabled = true;
      showBackupProgress(3, "Bắt đầu backup…");
      try {
        await fetch("/api/backup/run", { method: "POST" });
        // progress + done arrive via socket
      } catch {
        showBackupProgress(0, "Không gọi được máy chủ");
        btnBackup.disabled = false;
      }
    });
  }
  socket.on("backup-progress", (evt) => {
    if (!evt) return;
    showBackupProgress(evt.percent, evt.step);
  });
  socket.on("backup-done", (evt) => {
    if (!evt) return;
    if (btnBackup) btnBackup.disabled = false;
    showBackupProgress(evt.ok ? 100 : (backupBarFill.style.width ? parseInt(backupBarFill.style.width) : 100), evt.ok ? "Hoàn tất" : "Có lỗi");
    if (!evt.ok) backupBarFill.classList.add("err");
    toast((evt.ok ? "✅ Backup xong · " : "⚠️ Backup lỗi · ") + (evt.message || ""));
    setTimeout(() => backupProgress && backupProgress.classList.add("hidden"), 6000);
    if (typeof reloadBackupLogs === "function") reloadBackupLogs();
  });

  // resizer (drag the divider to change sidebar width)
  (function setupResizer() {
    const saved = Number(localStorage.getItem("sidebarWidth"));
    if (saved >= 180 && saved <= 480) appSidebar.style.width = saved + "px";
    let resizing = false;
    appResizer.addEventListener("mousedown", (e) => {
      resizing = true;
      document.body.classList.add("resizing");
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!resizing) return;
      const rect = appShell.getBoundingClientRect();
      const w = Math.max(180, Math.min(480, e.clientX - rect.left));
      appSidebar.style.width = w + "px";
    });
    window.addEventListener("mouseup", () => {
      if (!resizing) return;
      resizing = false;
      document.body.classList.remove("resizing");
      localStorage.setItem("sidebarWidth", parseInt(appSidebar.style.width, 10) || 240);
    });
  })();

  // ---- shared helpers (knowledge + logs) ----
  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }
  function fmtEpoch(sec) {
    const d = new Date((Number(sec) || 0) * 1000);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${pad(
      d.getDate()
    )}/${pad(d.getMonth() + 1)}`;
  }
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / 1024 / 1024).toFixed(1) + " MB";
  }

  // ---- knowledge preview modal ----
  const kbPreviewModal = $("kb-preview-modal");
  const kbPreviewClose = $("kb-preview-close");
  const kbPreviewTitle = $("kb-preview-title");
  const kbPreviewMeta = $("kb-preview-meta");
  const kbPreviewPre = $("kb-preview-pre");

  function closeKbPreview() {
    kbPreviewModal.classList.add("hidden");
  }
  if (kbPreviewClose) kbPreviewClose.addEventListener("click", closeKbPreview);
  if (kbPreviewModal)
    kbPreviewModal.addEventListener("click", (e) => {
      if (e.target === kbPreviewModal) closeKbPreview();
    });

  async function openKbPreview(id, name) {
    kbPreviewTitle.textContent = name || "Xem nội dung";
    kbPreviewMeta.textContent = "Đang tải…";
    kbPreviewPre.textContent = "";
    kbPreviewModal.classList.remove("hidden");
    try {
      const res = await fetch(`/api/knowledge/${id}/content`);
      const data = await res.json();
      const f = data.file;
      if (!f) {
        kbPreviewMeta.textContent = "Không tải được nội dung.";
        return;
      }
      kbPreviewTitle.textContent = f.originalName || name || "Xem nội dung";
      kbPreviewMeta.textContent =
        `${(f.contentMd || "").length.toLocaleString("vi-VN")} ký tự` +
        (f.truncated ? " · (đã cắt bớt để xem trước)" : "");
      kbPreviewPre.textContent = f.contentMd || "";
    } catch {
      kbPreviewMeta.textContent = "Lỗi khi tải nội dung.";
    }
  }

  // ---- live log feed (LOG tab) ----
  let logListEl = null;
  let prependLogRow = null;

  // ---- live tunnel state (Tunnel tab) ----
  let tunnelWrapEl = null;
  let applyTunnelState = null;

  // =========================================================================
  // tab: Trả lời tự động
  // =========================================================================
  function renderAutoReplyTab(container) {
    const wrap = document.createElement("div");
    wrap.className = "ar-tab";

    const toolbar = document.createElement("div");
    toolbar.className = "ar-toolbar";
    const addBtn = document.createElement("button");
    addBtn.className = "btn-primary ar-add";
    addBtn.textContent = "+ Thêm quy tắc";
    toolbar.appendChild(addBtn);

    const hint = document.createElement("p");
    hint.className = "ar-hint";
    hint.textContent =
      "Khi có người nhắn tin khớp lệnh, bot sẽ tự động gửi lại nội dung đã cấu hình.";

    const listEl = document.createElement("div");
    listEl.className = "ar-list";

    const formWrap = document.createElement("div");
    formWrap.className = "ar-form-wrap hidden";

    wrap.append(toolbar, hint, listEl, formWrap);
    container.appendChild(wrap);

    function badge(text) {
      const b = document.createElement("span");
      b.className = "ar-badge";
      b.textContent = text;
      return b;
    }

    function ruleCard(r) {
      const card = document.createElement("div");
      card.className = "ar-rule";

      const main = document.createElement("div");
      main.className = "ar-rule-main";
      const cmd = document.createElement("div");
      cmd.className = "ar-rule-cmd";
      cmd.textContent = r.command;
      const opts = document.createElement("div");
      opts.className = "ar-rule-opts";
      if (r.normalize) opts.appendChild(badge("Không phân biệt hoa/thường · dấu"));
      opts.appendChild(badge(r.matchAnywhere ? "Nằm trong câu" : "Khớp chính xác"));
      const reply = document.createElement("div");
      reply.className = "ar-rule-reply";
      reply.textContent = r.replyText;
      main.append(cmd, opts, reply);

      const actions = document.createElement("div");
      actions.className = "ar-rule-actions";
      const edit = document.createElement("button");
      edit.className = "btn-secondary";
      edit.textContent = "Sửa";
      edit.addEventListener("click", () => showForm(r));
      const del = document.createElement("button");
      del.className = "btn-danger";
      del.textContent = "Xoá";
      del.addEventListener("click", () => removeRule(r));
      actions.append(edit, del);

      card.append(main, actions);
      return card;
    }

    function renderList(rules) {
      listEl.replaceChildren();
      if (!rules.length) {
        const e = document.createElement("div");
        e.className = "ar-empty";
        e.textContent = "Chưa có quy tắc nào. Bấm “+ Thêm quy tắc” để tạo.";
        listEl.appendChild(e);
        return;
      }
      for (const r of rules) listEl.appendChild(ruleCard(r));
    }

    async function loadList() {
      listEl.replaceChildren();
      const loading = document.createElement("div");
      loading.className = "ar-empty";
      loading.textContent = "Đang tải…";
      listEl.appendChild(loading);
      try {
        const res = await fetch("/api/auto-reply");
        const data = await res.json();
        renderList(data.rules || []);
      } catch {
        listEl.replaceChildren();
        const e = document.createElement("div");
        e.className = "ar-empty";
        e.textContent = "Không tải được danh sách quy tắc.";
        listEl.appendChild(e);
      }
    }

    function hideForm() {
      formWrap.classList.add("hidden");
      formWrap.replaceChildren();
    }

    function showForm(rule) {
      const editing = !!rule;
      formWrap.replaceChildren();
      const form = document.createElement("form");
      form.className = "ar-form";
      form.innerHTML = `
        <div class="ar-field">
          <label>Lệnh</label>
          <div class="ar-cmd-input">
            <span class="ar-slash">/</span>
            <input type="text" class="ar-command" placeholder="menu" autocomplete="off" />
          </div>
        </div>
        <div class="ar-field">
          <label class="ar-check">
            <input type="checkbox" class="ar-normalize" />
            Không phân biệt chữ hoa/thường, có dấu/không dấu
          </label>
        </div>
        <div class="ar-field">
          <label>Cách so khớp</label>
          <label class="ar-radio">
            <input type="radio" name="ar-match" value="anywhere" />
            Lệnh này có thể nằm trong một câu hoàn chỉnh (chỉ cần tin nhắn chứa lệnh)
          </label>
          <label class="ar-radio">
            <input type="radio" name="ar-match" value="exact" />
            Phải gõ chính xác lệnh này (tin nhắn bằng đúng lệnh)
          </label>
        </div>
        <div class="ar-field">
          <label>Trả lời</label>
          <textarea class="ar-reply" rows="4" placeholder="Nội dung bot sẽ gửi lại…"></textarea>
        </div>
        <div class="ar-form-actions">
          <button type="submit" class="btn-primary">Lưu</button>
          <button type="button" class="btn-secondary ar-cancel">Huỷ</button>
        </div>
      `;
      formWrap.appendChild(form);
      formWrap.classList.remove("hidden");

      const commandInput = form.querySelector(".ar-command");
      const normalizeInput = form.querySelector(".ar-normalize");
      const replyInput = form.querySelector(".ar-reply");
      const cancelBtn = form.querySelector(".ar-cancel");

      if (editing) {
        commandInput.value = (rule.command || "").replace(/^\/+/, "");
        normalizeInput.checked = !!rule.normalize;
        replyInput.value = rule.replyText || "";
        const v = rule.matchAnywhere ? "anywhere" : "exact";
        form.querySelector(`input[name="ar-match"][value="${v}"]`).checked = true;
      } else {
        normalizeInput.checked = true;
        form.querySelector('input[name="ar-match"][value="anywhere"]').checked = true;
      }
      commandInput.focus();

      cancelBtn.addEventListener("click", hideForm);

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const cmd = commandInput.value.trim().replace(/^\/+/, "");
        const matchEl = form.querySelector('input[name="ar-match"]:checked');
        const payload = {
          command: cmd ? "/" + cmd : "",
          normalize: normalizeInput.checked,
          matchAnywhere: (matchEl?.value || "anywhere") === "anywhere",
          replyText: replyInput.value.trim(),
        };
        if (!payload.command) {
          alert("Hãy nhập lệnh, ví dụ: menu");
          return;
        }
        if (!payload.replyText) {
          alert("Hãy nhập nội dung trả lời.");
          return;
        }
        try {
          const url = editing ? `/api/auto-reply/${rule.id}` : "/api/auto-reply";
          const method = editing ? "PUT" : "POST";
          const res = await fetch(url, {
            method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          if (data.ok) {
            hideForm();
            loadList();
          } else {
            alert(data.error || "Lưu quy tắc thất bại.");
          }
        } catch {
          alert("Không lưu được quy tắc.");
        }
      });
    }

    async function removeRule(rule) {
      if (!confirm(`Xoá quy tắc ${rule.command}?`)) return;
      try {
        await fetch(`/api/auto-reply/${rule.id}`, { method: "DELETE" });
        loadList();
      } catch {
        alert("Không xoá được quy tắc.");
      }
    }

    addBtn.addEventListener("click", () => showForm(null));
    loadList();
  }

  // =========================================================================
  // tab: AI Chat (Groq)
  // =========================================================================
  function renderAiChatTab(container) {
    const wrap = document.createElement("div");
    wrap.className = "ai-tab";
    wrap.innerHTML = `
      <p class="ar-hint">
        AI chỉ trả lời khi tin nhắn liên quan đến chủ đề bạn cho phép. Quy tắc
        “/lệnh” ở tab Trả lời tự động luôn được ưu tiên xử lý trước.
      </p>
      <form class="ar-form ai-form">
        <div class="ar-field">
          <label>OpenRouter API Key</label>
          <input type="password" class="ai-key" placeholder="sk-or-v1-..." autocomplete="off" />
        </div>
        <div class="ar-field">
          <label>Các chủ đề cho phép trả lời (mỗi dòng một chủ đề)</label>
          <textarea class="ai-topics" rows="5" placeholder="giá sản phẩm&#10;giao hàng&#10;đổi trả"></textarea>
        </div>
        <div class="ar-field">
          <label>Vai trò và giọng điệu</label>
          <textarea class="ai-role" rows="4" placeholder="Bạn là nhân viên CSKH thân thiện của shop ABC, trả lời ngắn gọn, có emoji nhẹ."></textarea>
        </div>
        <div class="ar-field">
          <label>Chỉ trả lời trong nhóm chat</label>
          <select class="ai-group">
            <option value="">— Tất cả (không giới hạn nhóm) —</option>
          </select>
        </div>
        <div class="ar-field">
          <label>Chỉ trả lời từ nick Zalo</label>
          <select class="ai-senders" multiple size="6" disabled>
            <option value="">Chọn nhóm ở trên để tải danh sách nick</option>
          </select>
          <p class="field-hint">Giữ Ctrl/Cmd để chọn nhiều. Để trống = mọi nick trong nhóm đã chọn.</p>
        </div>
        <div class="ar-field">
          <label class="ar-check">
            <input type="checkbox" class="ai-use-knowledge" />
            Sử dụng tri thức để trả lời
          </label>
          <div class="ai-knowledge-wrap hidden">
            <span class="field-label-sm">Chọn file trong kho tri thức</span>
            <div class="ai-knowledge-files"></div>
            <p class="field-hint">Bot tham chiếu nội dung file đã tick. Thêm file ở tab “Tri thức”.</p>
          </div>
        </div>
        <div class="ar-form-actions">
          <button type="submit" class="btn-primary">Ghi nhớ</button>
          <span class="ai-status"></span>
        </div>
      </form>
    `;
    container.appendChild(wrap);

    const form = wrap.querySelector(".ai-form");
    const keyInput = wrap.querySelector(".ai-key");
    const topicsInput = wrap.querySelector(".ai-topics");
    const roleInput = wrap.querySelector(".ai-role");
    const groupSelect = wrap.querySelector(".ai-group");
    const sendersSelect = wrap.querySelector(".ai-senders");
    const useKnowledgeInput = wrap.querySelector(".ai-use-knowledge");
    const knowledgeWrap = wrap.querySelector(".ai-knowledge-wrap");
    const knowledgeFilesEl = wrap.querySelector(".ai-knowledge-files");
    const statusEl = wrap.querySelector(".ai-status");
    let knowledgeLoaded = false;

    async function loadKnowledgeChecklist(selectedIds) {
      const sel = new Set((selectedIds || []).map(Number));
      knowledgeFilesEl.replaceChildren();
      try {
        const res = await fetch("/api/knowledge");
        const data = await res.json();
        const files = data.files || [];
        if (!files.length) {
          knowledgeFilesEl.innerHTML =
            '<p class="field-hint">Kho tri thức trống. Thêm file ở tab “Tri thức”.</p>';
          knowledgeLoaded = true;
          return;
        }
        for (const f of files) {
          const row = document.createElement("label");
          row.className = "kb-check";
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.name = "knowledge-file";
          cb.value = f.id;
          if (sel.has(Number(f.id))) cb.checked = true;
          const span = document.createElement("span");
          span.textContent = `${f.originalName} · ${(f.charCount || 0).toLocaleString("vi-VN")} ký tự`;
          row.append(cb, span);
          knowledgeFilesEl.appendChild(row);
        }
        knowledgeLoaded = true;
      } catch {
        knowledgeFilesEl.innerHTML = '<p class="field-hint">Không tải được kho tri thức.</p>';
      }
    }

    useKnowledgeInput.addEventListener("change", async () => {
      const on = useKnowledgeInput.checked;
      knowledgeWrap.classList.toggle("hidden", !on);
      if (on && !knowledgeLoaded) await loadKnowledgeChecklist([]);
    });

    function setStatus(text, on) {
      statusEl.textContent = text;
      statusEl.className = "ai-status " + (on ? "on" : "off");
    }

    function setSendersPlaceholder(text) {
      sendersSelect.replaceChildren();
      const o = document.createElement("option");
      o.value = "";
      o.textContent = text;
      sendersSelect.appendChild(o);
      sendersSelect.disabled = true;
    }

    async function loadGroups(savedGroupId) {
      try {
        const res = await fetch("/api/zalo/groups");
        if (res.status === 401) {
          groupSelect.innerHTML = '<option value="">Cần đăng nhập Zalo để tải nhóm</option>';
          groupSelect.disabled = true;
          return;
        }
        const data = await res.json();
        groupSelect.disabled = false;
        groupSelect.replaceChildren();
        const optAll = document.createElement("option");
        optAll.value = "";
        optAll.textContent = "— Tất cả (không giới hạn nhóm) —";
        groupSelect.appendChild(optAll);
        for (const g of data.groups || []) {
          const o = document.createElement("option");
          o.value = g.id;
          o.textContent = g.name || g.id;
          groupSelect.appendChild(o);
        }
        groupSelect.value = savedGroupId || "";
      } catch {
        groupSelect.innerHTML = '<option value="">Không tải được danh sách nhóm</option>';
      }
    }

    async function loadMembers(groupId, selectedIds) {
      if (!groupId) {
        setSendersPlaceholder("Chọn nhóm ở trên để tải danh sách nick");
        return;
      }
      setSendersPlaceholder("Đang tải danh sách nick…");
      try {
        const res = await fetch(`/api/zalo/groups/${encodeURIComponent(groupId)}/members`);
        const data = await res.json();
        const members = data.members || [];
        sendersSelect.replaceChildren();
        if (!members.length) {
          setSendersPlaceholder("Nhóm này chưa lấy được nick");
          return;
        }
        const sel = new Set((selectedIds || []).map(String));
        for (const m of members) {
          const o = document.createElement("option");
          o.value = m.id;
          o.textContent = m.displayName || m.zaloName || m.id;
          if (sel.has(String(m.id))) o.selected = true;
          sendersSelect.appendChild(o);
        }
        sendersSelect.disabled = false;
      } catch {
        setSendersPlaceholder("Không tải được danh sách nick");
      }
    }

    groupSelect.addEventListener("change", () => loadMembers(groupSelect.value, []));

    async function load() {
      try {
        const res = await fetch("/api/ai-chat");
        const data = await res.json();
        const c = data.config || {};
        keyInput.value = c.groqApiKey || "";
        topicsInput.value = c.allowedTopics || "";
        roleInput.value = c.roleTone || "";
        setStatus(
          data.ready ? "AI Chat đang bật" : "Chưa đủ thông tin — AI Chat đang tắt",
          data.ready
        );
        await loadGroups(c.allowedGroupId || "");
        if (c.allowedGroupId) await loadMembers(c.allowedGroupId, c.allowedSenderIds || []);
        else setSendersPlaceholder("Chọn nhóm ở trên để tải danh sách nick");

        useKnowledgeInput.checked = !!c.useKnowledge;
        knowledgeWrap.classList.toggle("hidden", !c.useKnowledge);
        if (c.useKnowledge) await loadKnowledgeChecklist(c.knowledgeFileIds || []);
      } catch {
        setStatus("", false);
      }
    }

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const payload = {
        groqApiKey: keyInput.value.trim(),
        allowedTopics: topicsInput.value.trim(),
        roleTone: roleInput.value.trim(),
        allowedGroupId: groupSelect.value || "",
        allowedSenderIds: [...sendersSelect.selectedOptions]
          .map((o) => o.value)
          .filter(Boolean),
        useKnowledge: useKnowledgeInput.checked,
        knowledgeFileIds: [
          ...knowledgeFilesEl.querySelectorAll('input[name="knowledge-file"]:checked'),
        ].map((cb) => Number(cb.value)),
      };
      try {
        const res = await fetch("/api/ai-chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (data.ok) {
          setStatus(
            data.ready ? "Đã ghi nhớ · AI Chat đang bật" : "Đã ghi nhớ · còn thiếu thông tin",
            data.ready
          );
        } else {
          setStatus(data.error || "Lưu thất bại", false);
        }
      } catch {
        setStatus("Không lưu được cấu hình", false);
      }
    });

    load();
  }

  // =========================================================================
  // tab: Tri thức (knowledge base)
  // =========================================================================
  function renderKnowledgeTab(container) {
    const wrap = document.createElement("div");
    wrap.className = "kb-tab";
    wrap.innerHTML = `
      <p class="ar-hint">
        Tải lên FAQ / menu / tài liệu (.txt .md .pdf .doc .docx, ≤10MB). File được
        chuyển sang Markdown (markitdown) và lưu vào kho để AI tham chiếu khi trả lời.
      </p>
      <div class="ar-toolbar kb-toolbar">
        <button type="button" class="btn-primary kb-add">+ Thêm file</button>
        <input type="file" class="kb-file-input hidden" accept=".txt,.md,.pdf,.doc,.docx" />
        <span class="kb-upload-status"></span>
      </div>
      <div class="kb-list"></div>
    `;
    container.appendChild(wrap);

    const addBtn = wrap.querySelector(".kb-add");
    const fileInput = wrap.querySelector(".kb-file-input");
    const uploadStatus = wrap.querySelector(".kb-upload-status");
    const listEl = wrap.querySelector(".kb-list");

    function card(f) {
      const el = document.createElement("div");
      el.className = "kb-card";

      const main = document.createElement("div");
      main.className = "kb-card-main";
      const name = document.createElement("div");
      name.className = "kb-card-name";
      name.textContent = f.originalName;
      const meta = document.createElement("div");
      meta.className = "kb-card-meta";
      meta.textContent = `${f.fileExt} · ${fmtBytes(f.fileSize)} · ${(f.charCount || 0).toLocaleString("vi-VN")} ký tự`;
      main.append(name, meta);

      const actions = document.createElement("div");
      actions.className = "kb-card-actions";
      const view = document.createElement("button");
      view.className = "icon-btn kb-view";
      view.title = "Xem nội dung Markdown";
      view.textContent = "🔍";
      view.addEventListener("click", () => openKbPreview(f.id, f.originalName));
      const del = document.createElement("button");
      del.className = "btn-danger";
      del.textContent = "Xoá";
      del.addEventListener("click", async () => {
        if (!confirm(`Xoá file "${f.originalName}"?`)) return;
        try {
          await fetch(`/api/knowledge/${f.id}`, { method: "DELETE" });
          loadList();
        } catch {
          alert("Không xoá được file.");
        }
      });
      actions.append(view, del);

      el.append(main, actions);
      return el;
    }

    async function loadList() {
      listEl.replaceChildren();
      try {
        const res = await fetch("/api/knowledge");
        const data = await res.json();
        const files = data.files || [];
        if (!files.length) {
          listEl.innerHTML = '<div class="ar-empty">Kho tri thức trống. Bấm “+ Thêm file”.</div>';
          return;
        }
        for (const f of files) listEl.appendChild(card(f));
      } catch {
        listEl.innerHTML = '<div class="ar-empty">Không tải được danh sách file.</div>';
      }
    }

    addBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      uploadStatus.textContent = `Đang tải lên & chuyển đổi “${file.name}”…`;
      const fd = new FormData();
      fd.append("file", file);
      try {
        const res = await fetch("/api/knowledge", { method: "POST", body: fd });
        const data = await res.json();
        if (res.ok && data.ok) {
          uploadStatus.textContent = `Đã thêm “${data.file.originalName}” (${(data.file.charCount || 0).toLocaleString("vi-VN")} ký tự).`;
          loadList();
        } else {
          uploadStatus.textContent = "Lỗi: " + (data.error || "không thêm được file");
        }
      } catch {
        uploadStatus.textContent = "Lỗi mạng khi tải lên.";
      } finally {
        fileInput.value = "";
      }
    });

    loadList();
  }

  // =========================================================================
  // tab: LOG (debug)
  // =========================================================================
  function buildLogRow(log) {
    const row = document.createElement("div");
    row.className = "log-row level-" + (log.level || "info");

    const head = document.createElement("div");
    head.className = "log-head";
    const time = document.createElement("span");
    time.className = "log-time";
    time.textContent = fmtEpoch(log.createdAt);
    const badge = document.createElement("span");
    badge.className = "log-badge";
    badge.textContent = log.event;
    const summary = document.createElement("span");
    summary.className = "log-summary";
    summary.textContent = log.summary || "";
    head.append(time, badge, summary);
    row.appendChild(head);

    if (log.detail != null) {
      const btn = document.createElement("button");
      btn.className = "log-detail-btn";
      btn.textContent = "Chi tiết";
      const pre = document.createElement("pre");
      pre.className = "log-detail hidden";
      pre.textContent =
        typeof log.detail === "string" ? log.detail : JSON.stringify(log.detail, null, 2);
      btn.addEventListener("click", () => pre.classList.toggle("hidden"));
      row.append(btn, pre);
    }
    return row;
  }

  function renderLogTab(container) {
    const wrap = document.createElement("div");
    wrap.className = "log-tab";
    wrap.innerHTML = `
      <div class="ar-toolbar log-toolbar">
        <button type="button" class="btn-secondary log-refresh">Làm mới</button>
        <button type="button" class="btn-danger log-clear">Xoá log</button>
        <span class="field-hint">Nhật ký luồng AI — tự cập nhật realtime.</span>
      </div>
      <div class="log-list"></div>
    `;
    container.appendChild(wrap);

    const refreshBtn = wrap.querySelector(".log-refresh");
    const clearBtn = wrap.querySelector(".log-clear");
    const listEl = wrap.querySelector(".log-list");

    logListEl = listEl;
    prependLogRow = (log) => {
      const empty = listEl.querySelector(".ar-empty");
      if (empty) empty.remove();
      listEl.prepend(buildLogRow(log));
    };

    async function loadLogs() {
      listEl.replaceChildren();
      try {
        const res = await fetch("/api/logs?limit=150");
        const data = await res.json();
        const logs = data.logs || [];
        if (!logs.length) {
          listEl.innerHTML = '<div class="ar-empty">Chưa có log nào.</div>';
          return;
        }
        for (const log of logs) listEl.appendChild(buildLogRow(log));
      } catch {
        listEl.innerHTML = '<div class="ar-empty">Không tải được log.</div>';
      }
    }

    refreshBtn.addEventListener("click", loadLogs);
    clearBtn.addEventListener("click", async () => {
      if (!confirm("Xoá toàn bộ log?")) return;
      try {
        await fetch("/api/logs", { method: "DELETE" });
        loadLogs();
      } catch {
        alert("Không xoá được log.");
      }
    });

    loadLogs();
  }

  // =========================================================================
  // tab: Cloudflare Tunnel
  // =========================================================================
  function renderTunnelTab(container) {
    const wrap = document.createElement("div");
    wrap.className = "tunnel-tab";
    wrap.innerHTML = `
      <p class="ar-hint">
        Mở app ra Internet qua <strong>Cloudflare Quick Tunnel</strong> (cần cài
        <code>cloudflared</code>). Khi có URL công khai, app tự gửi tin nhắn 1-1 cho
        nick Zalo đã chỉ định.
      </p>
      <div class="tunnel-reset-banner hidden"></div>
      <div class="ar-field">
        <label>Nick Zalo nhận thông báo (UID — ThreadType.User)</label>
        <div class="tunnel-id-row">
          <input type="text" class="tunnel-id" placeholder="VD: 633983902121962287" autocomplete="off" />
          <button type="button" class="btn-secondary tunnel-save-id">Lưu nick</button>
        </div>
        <p class="field-hint">Để trống = vẫn bật tunnel nhưng KHÔNG gửi tin.</p>
      </div>
      <div class="ar-field">
        <label>Trạng thái tunnel</label>
        <div class="tunnel-toggle-row">
          <button type="button" class="btn-primary tunnel-toggle">Bật tunnel</button>
          <span class="tunnel-status ai-status"></span>
        </div>
        <p class="tunnel-warn field-hint hidden"></p>
      </div>
      <div class="tunnel-url-wrap ar-field hidden">
        <label>URL công khai</label>
        <div class="tunnel-url-row">
          <input type="text" class="tunnel-url" readonly />
          <button type="button" class="btn-secondary tunnel-copy">Copy</button>
        </div>
      </div>
      <div class="ar-field tunnel-reset-section">
        <label class="ar-check">
          <input type="checkbox" class="tunnel-reset-enabled" />
          Đổi URL từ xa bằng lệnh chat
        </label>
        <div class="tunnel-reset-wrap">
          <span class="field-label-sm">Lệnh đổi URL (phân tách bằng dấu phẩy)</span>
          <div class="tunnel-id-row">
            <input type="text" class="tunnel-reset-cmds" placeholder="/reset, /new, /on" autocomplete="off" />
            <button type="button" class="btn-secondary tunnel-save-reset">Lưu</button>
          </div>
          <p class="field-hint">
            Khi chatbot nhận được tin nhắn khớp 1 trong các lệnh trên từ nick Zalo đã
            cấu hình (cả tin 1-1 lẫn tin trong nhóm), URL Cloudflare hiện tại sẽ bị gỡ
            và thay bằng URL mới.
          </p>
        </div>
      </div>
    `;
    container.appendChild(wrap);

    const banner = wrap.querySelector(".tunnel-reset-banner");
    const idInput = wrap.querySelector(".tunnel-id");
    const saveIdBtn = wrap.querySelector(".tunnel-save-id");
    const toggleBtn = wrap.querySelector(".tunnel-toggle");
    const statusEl = wrap.querySelector(".tunnel-status");
    const warnEl = wrap.querySelector(".tunnel-warn");
    const urlWrap = wrap.querySelector(".tunnel-url-wrap");
    const urlInput = wrap.querySelector(".tunnel-url");
    const copyBtn = wrap.querySelector(".tunnel-copy");
    const resetEnabledInput = wrap.querySelector(".tunnel-reset-enabled");
    const resetCmdsInput = wrap.querySelector(".tunnel-reset-cmds");
    const saveResetBtn = wrap.querySelector(".tunnel-save-reset");

    let current = { status: "off" };
    let lastKnownUrl = null;
    let bannerTimer = null;

    function showResetBanner() {
      banner.textContent = "🔄 URL vừa được đổi lúc " + new Date().toLocaleTimeString("vi-VN");
      banner.classList.remove("hidden");
      clearTimeout(bannerTimer);
      bannerTimer = setTimeout(() => banner.classList.add("hidden"), 30000);
    }

    function apply(s) {
      current = s || { status: "off" };
      const st = current.status || "off";

      // URL change detection (for the "vừa đổi" banner)
      if (current.url && lastKnownUrl && current.url !== lastKnownUrl) showResetBanner();
      lastKnownUrl = current.url || null;

      if (st === "off") {
        statusEl.textContent = "Đang tắt";
        statusEl.className = "tunnel-status ai-status off";
      } else if (st === "starting") {
        statusEl.textContent = "Đang khởi động…";
        statusEl.className = "tunnel-status ai-status off";
      } else if (st === "running") {
        statusEl.textContent = "Đang chạy" + (current.url ? ": " + current.url : "");
        statusEl.className = "tunnel-status ai-status on";
      } else if (st === "error") {
        statusEl.textContent = "Lỗi: " + (current.errorMsg || "");
        statusEl.className = "tunnel-status ai-status err";
      }

      const on = st === "running" || st === "starting";
      toggleBtn.textContent = on ? "Tắt tunnel" : "Bật tunnel";
      toggleBtn.disabled = st === "starting";

      if (current.url) {
        urlInput.value = current.url;
        urlWrap.classList.remove("hidden");
      } else {
        urlInput.value = "";
        urlWrap.classList.add("hidden");
      }

      if (st === "running" && !current.notifyZaloId) {
        warnEl.textContent = "⚠ Tunnel đang chạy nhưng chưa cấu hình nick — không gửi tin.";
        warnEl.classList.remove("hidden");
      } else {
        warnEl.classList.add("hidden");
      }
    }

    applyTunnelState = apply;
    tunnelWrapEl = wrap;

    async function load() {
      try {
        const s = await (await fetch("/api/tunnel/status")).json();
        idInput.value = s.notifyZaloId || "";
        resetEnabledInput.checked = !!s.remoteResetEnabled;
        resetCmdsInput.value = s.remoteResetCommands || "/reset";
        lastKnownUrl = s.url || null;
        apply(s);
      } catch {
        apply({ status: "off" });
      }
    }

    async function saveAllConfig() {
      try {
        const data = await (
          await fetch("/api/tunnel/config", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              notifyZaloId: idInput.value.trim(),
              remoteResetEnabled: resetEnabledInput.checked,
              remoteResetCommands: resetCmdsInput.value.trim(),
            }),
          })
        ).json();
        if (data.status) apply(data.status);
      } catch {
        /* ignore */
      }
    }

    saveIdBtn.addEventListener("click", async () => {
      await saveAllConfig();
      saveIdBtn.textContent = "Đã lưu ✓";
      setTimeout(() => (saveIdBtn.textContent = "Lưu nick"), 1500);
    });

    saveResetBtn.addEventListener("click", async () => {
      await saveAllConfig();
      saveResetBtn.textContent = "Đã lưu ✓";
      setTimeout(() => (saveResetBtn.textContent = "Lưu"), 1500);
    });

    resetEnabledInput.addEventListener("change", saveAllConfig);

    toggleBtn.addEventListener("click", async () => {
      const on = current.status === "running" || current.status === "starting";
      try {
        if (on) {
          await fetch("/api/tunnel/stop", { method: "POST" });
        } else {
          await saveAllConfig(); // persist config before starting so notify works
          await fetch("/api/tunnel/start", { method: "POST" });
        }
        load();
      } catch {
        alert("Thao tác tunnel thất bại.");
      }
    });

    copyBtn.addEventListener("click", async () => {
      if (!urlInput.value) return;
      try {
        await navigator.clipboard.writeText(urlInput.value);
        copyBtn.textContent = "Đã copy ✓";
        setTimeout(() => (copyBtn.textContent = "Copy"), 1500);
      } catch {
        urlInput.select();
        document.execCommand("copy");
      }
    });

    load();
  }

  // =========================================================================
  // tab: BACKUP
  // =========================================================================
  function renderBackupTab(container) {
    const wrap = document.createElement("div");
    wrap.className = "backup-tab";
    wrap.innerHTML = `
      <p class="ar-hint">
        Sao lưu <strong>toàn bộ repo + DB</strong> lên GitHub và/hoặc Google Drive.
        Tiến trình chạy nền — theo dõi thanh tiến độ ở góc dưới sidebar.
      </p>

      <div class="ar-field">
        <label class="ar-check"><input type="checkbox" class="bk-gh-enabled" /> Backup lên GitHub</label>
        <div class="bk-sub">
          <span class="field-label-sm">Repo URL (https)</span>
          <input type="text" class="bk-gh-repo" placeholder="https://github.com/user/repo.git" autocomplete="off" />
          <span class="field-label-sm">Personal Access Token</span>
          <input type="password" class="bk-gh-token" placeholder="ghp_..." autocomplete="off" />
          <span class="field-label-sm">Nhánh</span>
          <input type="text" class="bk-gh-branch" placeholder="main" autocomplete="off" />
          <p class="field-hint">Token cần quyền <code>repo</code>. App sẽ git init + commit + push (force) toàn bộ repo + thư mục <code>data/</code>.</p>
        </div>
      </div>

      <div class="ar-field">
        <label class="ar-check"><input type="checkbox" class="bk-gd-enabled" /> Backup lên Google Drive</label>
        <div class="bk-sub">
          <span class="field-label-sm">Folder ID (tuỳ chọn — để trống = My Drive gốc)</span>
          <input type="text" class="bk-gd-folder" placeholder="ID thư mục Drive" autocomplete="off" />
          <p class="field-hint">Dùng gws CLI tải file nén <code>.tgz</code> lên Drive (cần gws đã đăng nhập).</p>
        </div>
      </div>

      <div class="ar-form-actions">
        <button type="button" class="btn-secondary bk-save">Lưu cấu hình</button>
        <button type="button" class="btn-primary bk-run">Backup ngay</button>
        <span class="bk-status ai-status"></span>
      </div>

      <hr class="bk-divider" />
      <h4 class="bk-section-title">⏰ Backup định kỳ</h4>
      <div class="ar-field">
        <label class="ar-check"><input type="checkbox" class="bk-sch-enabled" /> Tự động backup theo chu kỳ</label>
        <div class="bk-sub">
          <span class="field-label-sm">Chu kỳ (giờ)</span>
          <input type="number" class="bk-sch-interval" min="1" max="720" value="24" />
          <p class="field-hint bk-sch-info">—</p>
        </div>
      </div>

      <h4 class="bk-section-title">🔔 Thông báo cho admin</h4>
      <div class="ar-field">
        <label class="ar-check"><input type="checkbox" class="bk-nt-enabled" /> Gửi thông báo sau mỗi lần backup</label>
        <div class="bk-sub">
          <span class="field-label-sm">Khi nào gửi</span>
          <select class="bk-nt-on">
            <option value="all">Mọi lần (thành công + sự cố)</option>
            <option value="error">Chỉ khi có sự cố</option>
          </select>
          <span class="field-label-sm">Email nhận thông báo</span>
          <input type="text" class="bk-nt-email" placeholder="admin@example.com" autocomplete="off" />
          <span class="field-label-sm">Zalo nhận thông báo (UID hoặc SĐT)</span>
          <input type="text" class="bk-nt-zalo" placeholder="UID hoặc số điện thoại" autocomplete="off" />
          <p class="field-hint">Email gửi qua Gmail (gws). Zalo gửi qua tài khoản đang đăng nhập — số phải là bạn bè &amp; cho tìm qua SĐT. Để trống kênh nào thì bỏ qua kênh đó.</p>
        </div>
      </div>

      <div class="ar-form-actions">
        <button type="button" class="btn-secondary bk-sch-save">Lưu lịch &amp; thông báo</button>
        <span class="bk-sch-status ai-status"></span>
      </div>

      <hr class="bk-divider" />
      <div class="ar-toolbar bk-log-toolbar">
        <h4 class="bk-section-title bk-log-title">📜 Lịch sử backup</h4>
        <button type="button" class="btn-secondary bk-log-refresh">Làm mới</button>
        <button type="button" class="btn-danger bk-log-clear">Xoá hết</button>
      </div>
      <div class="bk-log-list"></div>
    `;
    container.appendChild(wrap);

    const ghEnabled = wrap.querySelector(".bk-gh-enabled");
    const ghRepo = wrap.querySelector(".bk-gh-repo");
    const ghToken = wrap.querySelector(".bk-gh-token");
    const ghBranch = wrap.querySelector(".bk-gh-branch");
    const gdEnabled = wrap.querySelector(".bk-gd-enabled");
    const gdFolder = wrap.querySelector(".bk-gd-folder");
    const saveBtn = wrap.querySelector(".bk-save");
    const runBtn = wrap.querySelector(".bk-run");
    const statusEl = wrap.querySelector(".bk-status");

    const schEnabled = wrap.querySelector(".bk-sch-enabled");
    const schInterval = wrap.querySelector(".bk-sch-interval");
    const schInfoEl = wrap.querySelector(".bk-sch-info");
    const ntEnabled = wrap.querySelector(".bk-nt-enabled");
    const ntOn = wrap.querySelector(".bk-nt-on");
    const ntEmail = wrap.querySelector(".bk-nt-email");
    const ntZalo = wrap.querySelector(".bk-nt-zalo");
    const schSaveBtn = wrap.querySelector(".bk-sch-save");
    const schStatus = wrap.querySelector(".bk-sch-status");
    const logListEl = wrap.querySelector(".bk-log-list");

    function updateSchInfo(info) {
      if (!schInfoEl) return;
      if (!info || !info.enabled) {
        schInfoEl.textContent = "Đang tắt — bật để backup tự động theo chu kỳ.";
        return;
      }
      const last = info.lastRunAt ? fmtEpoch(info.lastRunAt) : "(chưa có)";
      const next = info.nextRunAt ? fmtEpoch(info.nextRunAt) : "(—)";
      schInfoEl.textContent = `Đang bật · mỗi ${info.intervalHours}h · lần cuối: ${last} · kế tiếp: ${next}`;
    }

    async function load() {
      try {
        const c = await (await fetch("/api/backup/config")).json();
        ghEnabled.checked = !!c.githubEnabled;
        ghRepo.value = c.githubRepo || "";
        ghToken.value = c.githubToken || "";
        ghBranch.value = c.githubBranch || "main";
        gdEnabled.checked = !!c.gdriveEnabled;
        gdFolder.value = c.gdriveFolderId || "";
        schEnabled.checked = !!c.scheduleEnabled;
        schInterval.value = c.scheduleIntervalHours || 24;
        ntEnabled.checked = !!c.notifyEnabled;
        ntOn.value = c.notifyOn === "error" ? "error" : "all";
        ntEmail.value = c.notifyEmail || "";
        ntZalo.value = c.notifyZaloId || "";
        updateSchInfo(c.scheduleInfo);
      } catch {
        /* ignore */
      }
    }

    async function save() {
      const res = await fetch("/api/backup/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          githubEnabled: ghEnabled.checked,
          githubRepo: ghRepo.value.trim(),
          githubToken: ghToken.value.trim(),
          githubBranch: ghBranch.value.trim() || "main",
          gdriveEnabled: gdEnabled.checked,
          gdriveFolderId: gdFolder.value.trim(),
        }),
      });
      return (await res.json()).ok;
    }

    saveBtn.addEventListener("click", async () => {
      statusEl.className = "bk-status ai-status off";
      statusEl.textContent = "Đang lưu…";
      try {
        statusEl.className = "bk-status ai-status " + ((await save()) ? "on" : "off");
        statusEl.textContent = "Đã lưu cấu hình.";
      } catch {
        statusEl.textContent = "Lưu thất bại.";
      }
    });

    runBtn.addEventListener("click", async () => {
      await save();
      statusEl.className = "bk-status ai-status on";
      statusEl.textContent = "Đã chạy — xem tiến độ ở góc dưới sidebar.";
      try {
        await fetch("/api/backup/run", { method: "POST" });
      } catch {
        statusEl.textContent = "Không chạy được backup.";
      }
    });

    // ---- schedule + notify save ----
    schSaveBtn.addEventListener("click", async () => {
      schStatus.className = "bk-sch-status ai-status off";
      schStatus.textContent = "Đang lưu…";
      try {
        const res = await fetch("/api/backup/schedule", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            scheduleEnabled: schEnabled.checked,
            scheduleIntervalHours: Number(schInterval.value) || 24,
            notifyEnabled: ntEnabled.checked,
            notifyOn: ntOn.value === "error" ? "error" : "all",
            notifyEmail: ntEmail.value.trim(),
            notifyZaloId: ntZalo.value.trim(),
          }),
        });
        const data = await res.json();
        if (data.ok) {
          updateSchInfo(data.scheduleInfo);
          schStatus.className = "bk-sch-status ai-status on";
          schStatus.textContent = "Đã lưu lịch & thông báo.";
        } else {
          schStatus.textContent = data.error || "Lưu thất bại.";
        }
      } catch {
        schStatus.textContent = "Lưu thất bại.";
      }
    });

    // ---- history table (CRUD) ----
    function statusText(s) {
      return s === "success" ? "Thành công" : s === "partial" ? "Một phần" : "Lỗi";
    }
    function buildBkLogRow(log) {
      const row = document.createElement("div");
      row.className = "bk-log-row";
      const head = document.createElement("div");
      head.className = "bk-log-head";
      const badge = document.createElement("span");
      badge.className = "bk-badge " + (log.status || "success");
      badge.textContent = statusText(log.status);
      const time = document.createElement("span");
      time.className = "bk-log-time";
      time.textContent = fmtEpoch(log.createdAt);
      const trig = document.createElement("span");
      trig.className = "bk-chip";
      trig.textContent = log.trigger === "scheduled" ? "Định kỳ" : "Thủ công";
      head.append(badge, time, trig);
      if (log.durationMs) {
        const dur = document.createElement("span");
        dur.className = "bk-log-dur";
        dur.textContent = Math.round(log.durationMs / 1000) + "s";
        head.append(dur);
      }
      if (log.notified) {
        const nt = document.createElement("span");
        nt.className = "bk-chip bk-chip-ok";
        nt.textContent = "🔔 " + log.notified;
        head.append(nt);
      }
      row.appendChild(head);

      if (log.message) {
        const msg = document.createElement("div");
        msg.className = "bk-log-msg";
        msg.textContent = log.message;
        row.appendChild(msg);
      }

      const actions = document.createElement("div");
      actions.className = "bk-log-actions";
      const note = document.createElement("input");
      note.type = "text";
      note.className = "bk-log-note";
      note.placeholder = "Ghi chú…";
      note.value = log.note || "";
      const saveNote = document.createElement("button");
      saveNote.className = "btn-secondary";
      saveNote.textContent = "Lưu ghi chú";
      saveNote.addEventListener("click", async () => {
        saveNote.disabled = true;
        try {
          await fetch("/api/backup/logs/" + log.id, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ note: note.value }),
          });
          toast("Đã lưu ghi chú.");
        } catch {
          toast("Không lưu được ghi chú.");
        }
        saveNote.disabled = false;
      });
      const del = document.createElement("button");
      del.className = "btn-danger";
      del.textContent = "Xoá";
      del.addEventListener("click", async () => {
        if (!confirm("Xoá log backup này?")) return;
        try {
          await fetch("/api/backup/logs/" + log.id, { method: "DELETE" });
          row.remove();
        } catch {
          toast("Không xoá được log.");
        }
      });
      actions.append(note, saveNote, del);
      row.appendChild(actions);
      return row;
    }

    async function loadLogs() {
      logListEl.replaceChildren();
      try {
        const data = await (await fetch("/api/backup/logs?limit=100")).json();
        const logs = data.logs || [];
        if (!logs.length) {
          logListEl.innerHTML = '<div class="ar-empty">Chưa có lần backup nào.</div>';
          return;
        }
        for (const l of logs) logListEl.appendChild(buildBkLogRow(l));
      } catch {
        logListEl.innerHTML = '<div class="ar-empty">Không tải được lịch sử.</div>';
      }
    }
    reloadBackupLogs = loadLogs;

    wrap.querySelector(".bk-log-refresh").addEventListener("click", loadLogs);
    wrap.querySelector(".bk-log-clear").addEventListener("click", async () => {
      if (!confirm("Xoá toàn bộ lịch sử backup?")) return;
      try {
        await fetch("/api/backup/logs", { method: "DELETE" });
        loadLogs();
      } catch {
        toast("Không xoá được lịch sử.");
      }
    });

    load();
    loadLogs();
  }

  // =========================================================================
  // tab: Tài khoản (đổi mật khẩu)
  // =========================================================================
  function renderAccountTab(container) {
    const wrap = document.createElement("div");
    wrap.className = "account-tab";
    wrap.innerHTML = `
      <p class="ar-hint">Đang đăng nhập: <strong>${escapeHtml(currentUser || "")}</strong>. Đổi mật khẩu đăng nhập vào ứng dụng.</p>
      <form class="ar-form account-form">
        <div class="ar-field">
          <label>Mật khẩu hiện tại</label>
          <input type="password" class="acc-current" autocomplete="current-password" />
        </div>
        <div class="ar-field">
          <label>Mật khẩu mới (≥ 6 ký tự)</label>
          <input type="password" class="acc-new" autocomplete="new-password" />
        </div>
        <div class="ar-field">
          <label>Xác nhận mật khẩu mới</label>
          <input type="password" class="acc-confirm" autocomplete="new-password" />
        </div>
        <div class="ar-form-actions">
          <button type="submit" class="btn-primary">Đổi mật khẩu</button>
          <span class="acc-status ai-status"></span>
        </div>
      </form>

      <div class="account-otp">
        <label class="ar-check">
          <input type="checkbox" class="otp-enabled" />
          Yêu cầu nhập OTP sau khi đăng nhập thành công
        </label>
        <div class="ar-field">
          <label>Nick Zalo nhận OTP (UID)</label>
          <input type="text" class="otp-zalo" placeholder="VD: 633983902121962287" autocomplete="off" />
        </div>
        <div class="ar-field">
          <label>Email nhận OTP</label>
          <input type="text" class="otp-email" placeholder="VD: ten@gmail.com" autocomplete="off" />
        </div>
        <label class="ar-check tailscale-row">
          <input type="checkbox" class="tailscale-only" />
          Chỉ cho phép đăng nhập khi cùng mạng Tailscale
        </label>
        <div class="ar-form-actions">
          <button type="button" class="btn-primary otp-save">Lưu cấu hình đăng nhập</button>
          <span class="otp-cfg-status ai-status"></span>
        </div>
        <p class="field-hint">
          • OTP: sau khi nhập đúng mật khẩu sẽ phải nhập thêm mã (chọn nhận qua Zalo/Email lúc đăng nhập).<br />
          • Tailscale: chỉ đăng nhập được khi truy cập app qua IP Tailscale (100.x). Truy cập qua URL công khai / localhost sẽ bị chặn đăng nhập.
        </p>
      </div>
    `;
    container.appendChild(wrap);

    const form = wrap.querySelector(".account-form");
    const cur = wrap.querySelector(".acc-current");
    const nw = wrap.querySelector(".acc-new");
    const cf = wrap.querySelector(".acc-confirm");
    const status = wrap.querySelector(".acc-status");

    function setStatus(text, on) {
      status.textContent = text;
      status.className = "acc-status ai-status " + (on ? "on" : "off");
    }

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (nw.value.length < 6) return setStatus("Mật khẩu mới phải có ít nhất 6 ký tự.", false);
      if (nw.value !== cf.value) return setStatus("Xác nhận mật khẩu không khớp.", false);
      try {
        const res = await fetch("/api/auth/change-password", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            currentPassword: cur.value,
            newPassword: nw.value,
            confirmPassword: cf.value,
          }),
        });
        const data = await res.json();
        if (data.ok) {
          setStatus("Đã đổi mật khẩu thành công.", true);
          form.reset();
        } else {
          setStatus(data.error || "Đổi mật khẩu thất bại.", false);
        }
      } catch {
        setStatus("Không kết nối được máy chủ.", false);
      }
    });

    // ---- OTP config ----
    const otpEnabledInput = wrap.querySelector(".otp-enabled");
    const otpZaloInput = wrap.querySelector(".otp-zalo");
    const otpEmailInput = wrap.querySelector(".otp-email");
    const tailscaleInput = wrap.querySelector(".tailscale-only");
    const otpSaveBtn = wrap.querySelector(".otp-save");
    const otpCfgStatus = wrap.querySelector(".otp-cfg-status");

    async function loadOtpConfig() {
      try {
        const cfg = await (await fetch("/api/auth/otp-config")).json();
        otpEnabledInput.checked = !!cfg.otpEnabled;
        otpZaloInput.value = cfg.otpZaloId || "";
        otpEmailInput.value = cfg.otpEmail || "";
        tailscaleInput.checked = !!cfg.tailscaleOnly;
      } catch {
        /* ignore */
      }
    }

    otpSaveBtn.addEventListener("click", async () => {
      otpCfgStatus.className = "otp-cfg-status ai-status off";
      otpCfgStatus.textContent = "Đang lưu…";
      try {
        const res = await fetch("/api/auth/otp-config", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            otpEnabled: otpEnabledInput.checked,
            otpZaloId: otpZaloInput.value.trim(),
            otpEmail: otpEmailInput.value.trim(),
            tailscaleOnly: tailscaleInput.checked,
          }),
        });
        const data = await res.json();
        if (data.ok) {
          otpCfgStatus.className = "otp-cfg-status ai-status on";
          const bits = [];
          bits.push("OTP " + (data.config.otpEnabled ? "bật" : "tắt"));
          bits.push("Tailscale " + (data.config.tailscaleOnly ? "bật" : "tắt"));
          otpCfgStatus.textContent = "Đã lưu · " + bits.join(" · ");
        } else {
          otpCfgStatus.textContent = data.error || "Lưu thất bại.";
        }
      } catch {
        otpCfgStatus.textContent = "Không kết nối được máy chủ.";
      }
    });

    loadOtpConfig();
  }

  // =========================================================================
  // module: Emails (gws CLI)
  // =========================================================================
  let emailsInited = false;
  let emailsNextToken = null;

  function ensureEmailsModule() {
    if (emailsInited) return;
    emailsInited = true;
    const root = $("module-emails");
    root.innerHTML = `
      <div class="emails-pane">
        <header class="emails-header">
          <h2>📧 Emails</h2>
          <button type="button" class="btn-secondary emails-refresh">Làm mới</button>
        </header>
        <div class="emails-list"></div>
        <div class="emails-footer">
          <button type="button" class="btn-secondary emails-more hidden">Tải thêm</button>
          <span class="emails-status"></span>
        </div>
      </div>
    `;
    const listEl = root.querySelector(".emails-list");
    const moreBtn = root.querySelector(".emails-more");
    const refreshBtn = root.querySelector(".emails-refresh");
    const statusEl = root.querySelector(".emails-status");

    function emailCard(e) {
      const card = document.createElement("div");
      card.className = "email-card";

      const heart = document.createElement("button");
      heart.className = "email-heart" + (e.important ? " on" : "");
      heart.title = "Đánh dấu email quan trọng";
      heart.textContent = e.important ? "❤️" : "🤍";
      heart.addEventListener("click", async () => {
        const willHeart = !e.important;
        heart.disabled = true;
        try {
          if (willHeart) {
            await fetch("/api/emails/important", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                messageId: e.id,
                senderEmail: e.fromEmail,
                subject: e.subject,
                body: e.body,
              }),
            });
          } else {
            await fetch("/api/emails/important/" + encodeURIComponent(e.id), { method: "DELETE" });
          }
          e.important = willHeart;
          heart.classList.toggle("on", willHeart);
          heart.textContent = willHeart ? "❤️" : "🤍";
        } catch {
          alert("Không cập nhật được dấu tim.");
        } finally {
          heart.disabled = false;
        }
      });

      const body = document.createElement("div");
      body.className = "email-card-body";
      const top = document.createElement("div");
      top.className = "email-top";
      const fromEl = document.createElement("span");
      fromEl.className = "email-from";
      fromEl.textContent = e.from || e.fromEmail || "(không rõ)";
      const dateEl = document.createElement("span");
      dateEl.className = "email-date";
      dateEl.textContent = e.date || "";
      top.append(fromEl, dateEl);
      const subjEl = document.createElement("div");
      subjEl.className = "email-subject";
      subjEl.textContent = e.subject || "(không tiêu đề)";
      const snipEl = document.createElement("div");
      snipEl.className = "email-snippet";
      snipEl.textContent = e.snippet || "";
      body.append(top, subjEl, snipEl);

      card.append(heart, body);
      return card;
    }

    async function loadPage(reset) {
      moreBtn.disabled = true;
      statusEl.textContent = "Đang tải email…";
      try {
        const params = new URLSearchParams();
        if (!reset && emailsNextToken) params.set("pageToken", emailsNextToken);
        const data = await (await fetch("/api/emails?" + params.toString())).json();
        if (data.authError) {
          listEl.innerHTML =
            '<div class="emails-notice">📭 ' +
            escapeHtml(data.message || "Chưa đăng nhập gws") +
            "<br><br>Mở terminal chạy <code>gws auth login</code> rồi bấm <b>Làm mới</b>.</div>";
          moreBtn.classList.add("hidden");
          statusEl.textContent = "";
          return;
        }
        if (reset) listEl.replaceChildren();
        const emails = data.emails || [];
        for (const e of emails) listEl.appendChild(emailCard(e));
        emailsNextToken = data.nextPageToken || null;
        moreBtn.classList.toggle("hidden", !emailsNextToken);
        if (reset && !emails.length) {
          listEl.innerHTML = '<div class="emails-notice">Không có email nào.</div>';
        }
        statusEl.textContent = "";
      } catch {
        statusEl.textContent = "Lỗi tải email.";
      } finally {
        moreBtn.disabled = false;
      }
    }

    moreBtn.addEventListener("click", () => loadPage(false));
    refreshBtn.addEventListener("click", () => {
      emailsNextToken = null;
      loadPage(true);
    });
    loadPage(true);
  }

  // =========================================================================
  // tab: Email (settings)
  // =========================================================================
  function renderEmailTab(container) {
    const wrap = document.createElement("div");
    wrap.className = "email-tab";
    wrap.innerHTML = `
      <div class="ar-field">
        <label>Số email tải về mỗi lần “Tải thêm”</label>
        <div class="tunnel-id-row">
          <input type="number" class="email-loadcount" min="1" max="50" />
          <button type="button" class="btn-secondary email-save-count">Lưu</button>
        </div>
      </div>
      <div class="ar-field">
        <label>Dấu hiệu email quan trọng (đã thả tim)</label>
        <div class="email-signals"></div>
      </div>
      <div class="ar-field">
        <label>Nội dung đã học</label>
        <textarea class="email-learned" rows="5" placeholder="Bấm “Học” để tổng hợp đặc điểm email quan trọng từ danh sách trên…"></textarea>
        <div class="ar-form-actions">
          <button type="button" class="btn-primary email-learn">Học</button>
          <button type="button" class="btn-secondary email-save-learned">Lưu lại</button>
          <span class="email-status ai-status"></span>
        </div>
      </div>
    `;
    container.appendChild(wrap);

    const loadCountInput = wrap.querySelector(".email-loadcount");
    const saveCountBtn = wrap.querySelector(".email-save-count");
    const signalsEl = wrap.querySelector(".email-signals");
    const learnedInput = wrap.querySelector(".email-learned");
    const learnBtn = wrap.querySelector(".email-learn");
    const saveLearnedBtn = wrap.querySelector(".email-save-learned");
    const statusEl = wrap.querySelector(".email-status");

    function setStatus(text, on) {
      statusEl.textContent = text;
      statusEl.className = "email-status ai-status " + (on ? "on" : "off");
    }

    async function loadSignals() {
      signalsEl.replaceChildren();
      try {
        const data = await (await fetch("/api/emails/important")).json();
        const signals = data.signals || [];
        if (!signals.length) {
          signalsEl.innerHTML = '<div class="ar-empty">Chưa có email quan trọng nào.</div>';
          return;
        }
        for (const s of signals) {
          const row = document.createElement("div");
          row.className = "email-signal-row";
          const main = document.createElement("div");
          main.className = "signal-main";
          const from = document.createElement("div");
          from.className = "signal-from";
          from.textContent = s.senderEmail || "(không rõ người gửi)";
          const subj = document.createElement("div");
          subj.className = "signal-subject";
          subj.textContent = s.subject || "(không tiêu đề)";
          main.append(from, subj);
          const btn = document.createElement("button");
          btn.className = "btn-danger";
          btn.textContent = "Thu hồi tim";
          btn.addEventListener("click", async () => {
            await fetch("/api/emails/important/" + encodeURIComponent(s.messageId), { method: "DELETE" });
            loadSignals();
          });
          row.append(main, btn);
          signalsEl.appendChild(row);
        }
      } catch {
        signalsEl.innerHTML = '<div class="ar-empty">Không tải được danh sách.</div>';
      }
    }

    async function loadConfig() {
      try {
        const cfg = await (await fetch("/api/emails/config")).json();
        loadCountInput.value = cfg.loadCount || 10;
        learnedInput.value = cfg.learnedText || "";
      } catch {
        loadCountInput.value = 10;
      }
    }

    saveCountBtn.addEventListener("click", async () => {
      try {
        await fetch("/api/emails/config", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ loadCount: Number(loadCountInput.value) || 10 }),
        });
        saveCountBtn.textContent = "Đã lưu ✓";
        setTimeout(() => (saveCountBtn.textContent = "Lưu"), 1500);
      } catch {
        alert("Không lưu được.");
      }
    });

    learnBtn.addEventListener("click", async () => {
      setStatus("Đang học từ danh sách email quan trọng…", false);
      learnBtn.disabled = true;
      try {
        const data = await (await fetch("/api/emails/learn", { method: "POST" })).json();
        if (data.ok) {
          learnedInput.value = data.learnedText || "";
          setStatus("Đã học xong. Bấm “Lưu lại” để ghi nhớ.", true);
        } else {
          setStatus(data.error || "Học thất bại.", false);
        }
      } catch {
        setStatus("Không gọi được máy chủ.", false);
      } finally {
        learnBtn.disabled = false;
      }
    });

    saveLearnedBtn.addEventListener("click", async () => {
      try {
        await fetch("/api/emails/config", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ learnedText: learnedInput.value }),
        });
        setStatus("Đã lưu nội dung học.", true);
      } catch {
        setStatus("Không lưu được.", false);
      }
    });

    loadConfig();
    loadSignals();
  }

  // =========================================================================
  // boot
  // =========================================================================
  async function bootstrap() {
    try {
      const res = await fetch("/api/bootstrap");
      if (res.status === 401) {
        showAuthScreen();
        return;
      }
      const data = await res.json();
      threads = data.threads || [];
      sortThreads();
      applyState(data);
      renderThreads();
    } catch (err) {
      console.error("bootstrap failed", err);
    }
  }

  // =========================================================================
  // account login gate
  // =========================================================================
  function showAuthScreen() {
    authScreen.classList.remove("hidden");
    appShell.classList.add("hidden");
  }

  function enterApp() {
    authScreen.classList.add("hidden");
    appShell.classList.remove("hidden");
    if (accountName) accountName.textContent = currentUser || "Tài khoản";
    if (accountAvatar) fillAvatar(accountAvatar, null, currentUser || "A");
    selectModule("chat");
    if (!socket.connected) socket.connect();
    bootstrap();
  }

  function showLoginForm() {
    authForm.classList.remove("hidden");
    otpPanel.classList.add("hidden");
    otpVerify.classList.add("hidden");
    otpMsg.textContent = "";
    if (otpCode) otpCode.value = "";
  }

  function showOtpStep(methods) {
    authForm.classList.add("hidden");
    otpPanel.classList.remove("hidden");
    otpVerify.classList.add("hidden");
    otpMsg.textContent = "";
    methods = methods || { zalo: true, email: true };
    for (const btn of otpPanel.querySelectorAll(".otp-method")) {
      btn.classList.toggle("hidden", !methods[btn.dataset.method]);
    }
  }

  async function checkAuth() {
    try {
      const res = await fetch("/api/auth/me");
      const data = await res.json();
      if (data.authenticated) {
        currentUser = data.username;
        enterApp();
      } else if (data.otpPending) {
        showAuthScreen();
        showOtpStep(data.methods);
      } else {
        showAuthScreen();
        showLoginForm();
      }
    } catch {
      showAuthScreen();
      showLoginForm();
    }
  }

  authForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    authError.textContent = "";
    const username = authUsername.value.trim();
    const password = authPassword.value;
    if (!username || !password) {
      authError.textContent = "Nhập đủ tên đăng nhập và mật khẩu.";
      return;
    }
    // Get a Tailscale VPN token (only succeeds when reached via Tailscale).
    // Harmless when the server isn't enforcing Tailscale-only.
    let vpnToken = null;
    try {
      const vr = await fetch("/vpn-check");
      if (vr.ok) vpnToken = (await vr.json()).token;
    } catch {
      /* not on Tailscale — server decides whether that blocks login */
    }

    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password, vpnToken }),
      });
      const data = await res.json();
      if (data.otpRequired) {
        authPassword.value = "";
        showOtpStep(data.methods);
      } else if (data.ok) {
        currentUser = data.username;
        authPassword.value = "";
        enterApp();
      } else {
        authError.textContent = data.error || "Đăng nhập thất bại.";
      }
    } catch {
      authError.textContent = "Không kết nối được máy chủ.";
    }
  });

  // OTP: choose method -> send
  for (const btn of otpPanel.querySelectorAll(".otp-method")) {
    btn.addEventListener("click", async () => {
      otpMsg.textContent = "Đang gửi mã…";
      try {
        const res = await fetch("/api/auth/otp/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ method: btn.dataset.method }),
        });
        const data = await res.json();
        if (data.ok) {
          otpVerify.classList.remove("hidden");
          otpMsg.textContent =
            "Đã gửi mã OTP qua " + (btn.dataset.method === "zalo" ? "Zalo" : "Email") + ". Nhập mã để xác nhận.";
          otpCode.focus();
        } else {
          otpMsg.textContent = data.error || "Gửi OTP thất bại.";
        }
      } catch {
        otpMsg.textContent = "Không gửi được OTP.";
      }
    });
  }

  async function submitOtp() {
    const code = otpCode.value.trim();
    if (!code) return;
    otpMsg.textContent = "Đang xác nhận…";
    try {
      const res = await fetch("/api/auth/otp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const data = await res.json();
      if (data.ok) {
        currentUser = data.username;
        showLoginForm();
        enterApp();
      } else {
        otpMsg.textContent = data.error || "Mã không đúng.";
      }
    } catch {
      otpMsg.textContent = "Không xác nhận được.";
    }
  }
  otpSubmit.addEventListener("click", submitOtp);
  otpCode.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitOtp();
  });
  otpBack.addEventListener("click", async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      /* ignore */
    }
    showLoginForm();
  });

  if (btnLogout) {
    btnLogout.addEventListener("click", async () => {
      try {
        await fetch("/api/auth/logout", { method: "POST" });
      } catch {
        /* ignore */
      }
      location.reload();
    });
  }

  checkAuth();
})();
