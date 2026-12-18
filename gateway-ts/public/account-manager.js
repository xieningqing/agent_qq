// 协议端（NapCat）管理卡片
// 与其它模块保持一致：所有启停与状态都在管理台内完成，不再外跳到风格不一致的页面。

class AccountManager {
  constructor() {
    this.timer = null;
    this.busy = false;
    this.last = null;
    this.refreshing = false;
    this.qrBusy = false;
    this.qrLoading = false;
    this.qrVersion = 0;
  }

  async init() {
    await this.refresh();
    this.timer = setInterval(() => {
      if (document.hidden) return;
      const active = document.querySelector("section.active");
      if (active && active.id !== "overview") return;
      this.refresh();
    }, 5000);
  }

  destroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async fetchStatus() {
    const [status, login] = await Promise.all([
      api("/v1/napcat/status"),
      api("/v1/napcat/login-status").catch(() => null),
    ]);
    if (login?.ok) {
      // NapCat separates "logged in" from "currently online": during a
      // network drop it reports isLogin=false + isOffline=true while the
      // account is still valid and will reconnect automatically.
      status.qq_logged_in = login.loggedIn ?? (login.isLogin || login.isOffline);
      status.qq_online = !!login.isLogin;
      status.qq_offline = !!login.isOffline;
      status.login_checked = true;
      status.login_phase = login.state;
      status.login_error = login.loginError || "";
    }
    return status;
  }

  autoQrAllowed(status) {
    return !!status.running
      && !status.qq_logged_in
      && status.login_phase !== "offline"
      && status.login_phase !== "reconnecting";
  }

  async refresh() {
    if (this.refreshing || this.qrBusy) return;
    this.refreshing = true;
    try {
      const data = await this.fetchStatus();
      const changed = JSON.stringify(data) !== JSON.stringify(this.last);
      this.last = data;
      if (changed || !document.getElementById("accountStatusContainer")?.querySelector("[data-acc]")) this.render(data);
      else if (this.autoQrAllowed(data) && document.getElementById("qrBox")) await this.loadQr();
    } catch (e) {
      const box = document.getElementById("accountStatusContainer");
      if (box) {
        box.innerHTML =
          "<div class='accountStatus offline'><div class='statusIndicator'>" +
          "<div class='statusDot err'></div><div class='statusInfo'>" +
          "<strong>无法读取状态</strong><span class='meta'>" +
          escapeHtml(String(e.message || e)) +
          "</span></div></div></div>";
      }
    } finally { this.refreshing = false; }
  }

  render(s) {
    const box = document.getElementById("accountStatusContainer");
    if (!box) return;

    const login = s.login || {};
    // When NapCat answered the login check, trust it over a possibly stale
    // OneBot heartbeat payload; fall back to OneBot only if that check failed.
    const loggedIn = s.login_checked
      ? !!s.qq_logged_in
      : (!!s.qq_logged_in || !!(login.user_id || login.uin));
    const onebot = !!s.onebot_connected;
    const running = !!s.running;
    const bridgeMode = s.mode === "nonebot";
    const phase = s.login_phase || "";
    const transientPhase = phase === "offline" || phase === "reconnecting";
    const qqOffline = !!s.qq_offline || transientPhase;

    let title;
    let sub;
    let tone;
    if (!s.installed) {
      title = "未安装";
      sub = "请先运行 scripts/setup-napcat.ps1";
      tone = "err";
    } else if (!running) {
      title = "未运行";
      sub = bridgeMode ? "等待 NapCat 扫码登录并连接 NoneBot" : "点击「启动协议端」拉起 QQ";
      tone = "err";
    } else if (!loggedIn && transientPhase) {
      title = "登录服务重连中";
      sub = "网络恢复后会自动继续，不需要重复扫码；长时间未恢复可点「刷新二维码」。";
      tone = "warn";
    } else if (loggedIn && qqOffline) {
      title = "网络离线，正在自动重连";
      sub = "账号仍保持登录，网络恢复后会自动连回来，不需要重新扫码。";
      tone = "warn";
    } else if (!onebot) {
      title = "运行中，未连接";
      sub = loggedIn ? "QQ 已登录，等待协议端连接桥接服务" : bridgeMode ? "请扫码登录 QQ，随后自动连接 NoneBot" : "请扫码登录 QQ，随后自动连接网关";
      tone = "warn";
    } else if (!loggedIn) {
      title = "已连接，未登录";
      sub = "请在协议端完成扫码登录";
      tone = "warn";
    } else {
      title = "在线";
      sub = (login.nickname || "") + (login.user_id ? " (" + login.user_id + ")" : "");
      tone = "ok";
    }

    const canOpen = running && s.webui && s.webui.url;
    const startedAt = s.started_at ? new Date(s.started_at).toLocaleTimeString("zh-CN", { hour12: false }) : "";

    // While NapCat is reconnecting after a network drop, the account is still
    // logged in and should not be pushed to scan again. Only show the QR panel
    // when there is no session at all.
    const showQrPanel = running && !loggedIn;
    const autoLoadQr = showQrPanel && phase !== "offline" && phase !== "reconnecting";

    box.innerHTML =
      "<div class='accountStatus " + (tone === "ok" ? "online" : "offline") + "'>" +
        "<div class='statusIndicator'>" +
          "<div class='statusDot " + tone + "'></div>" +
          "<div class='statusInfo'><strong>" + escapeHtml(title) + "</strong>" +
            "<span class='meta'>" + escapeHtml(sub) + "</span></div>" +
        "</div>" +
        "<div class='statusDetails'>" +
          row(bridgeMode ? "NapCat 连接" : "协议端进程", running ? "✓ 运行中" + (startedAt ? " · " + startedAt : "") : "✗ 未运行", running) +
          row("OneBot 连接", onebot ? "✓ 已连接" : "✗ 未连接", onebot) +
          row("QQ 登录", loggedIn ? (qqOffline ? "✓ 已登录 · 网络离线" : "✓ 已登录") : "✗ 未登录", loggedIn) +
        "</div>" +
        (showQrPanel
          ? "<div class='qrPanel' id='qrPanel'>" +
              "<div class='qrHint' id='qrHint'>" + (autoLoadQr ? "正在获取登录二维码…" : "QQ 登录服务正在重连，稍等片刻会自动恢复…") + "</div>" +
              "<div class='qrBox' id='qrBox'></div>" +
              "<div class='qrActions'>" +
                "<button class='act' data-acc='qr-refresh'>刷新二维码</button>" +
              "</div>" +
            "</div>"
          : "") +
        "<div class='accountActions'>" +
          (bridgeMode
            ? "<span class='meta'>Docker 模式 · 由 NoneBot 接入</span>"
            : running
            ? "<button class='act danger' data-acc='stop'>停止协议端</button>"
            : "<button class='act primary' data-acc='start'" + (this.busy ? " disabled" : "") + ">启动协议端</button>") +
          "<button class='act' data-acc='webui'" + (canOpen ? "" : " disabled title='协议端未运行'") + ">打开协议端控制台</button>" +
          "<button class='act' data-acc='refresh'>刷新</button>" +
        "</div>" +
      "</div>";

    box.querySelectorAll("[data-acc]").forEach((btn) => {
      btn.addEventListener("click", () => this.handle(btn.dataset.acc, s));
    });

    if (autoLoadQr) this.loadQr();
  }

  /** 拉取并渲染登录二维码；过期时由轮询自动重试。 */
  async loadQr() {
    if (this.qrBusy || this.qrLoading) return;
    const box = document.getElementById("qrBox");
    const hint = document.getElementById("qrHint");
    if (!box) return;
    const version = this.qrVersion;
    this.qrLoading = true;
    try {
      const data = await api("/v1/napcat/qrcode");
      if (!box.isConnected || this.qrBusy || version !== this.qrVersion) return;
      if (!data.ok) {
        box.innerHTML = "";
        if (hint) {
          hint.textContent =
            data.state === "not_running" ? "协议端未运行" : data.error || "暂未取到二维码";
        }
        return;
      }
      box.innerHTML = data.svg;
      if (hint) hint.textContent = "用手机 QQ 扫码登录（二维码会定期刷新）";
    } catch (e) {
      if (hint) hint.textContent = "获取二维码失败：" + e.message;
    } finally {
      this.qrLoading = false;
    }
  }

  async handle(action, status) {
    if (action === "refresh") {
      await this.refresh();
      return;
    }
    if (action === "qr-refresh") {
      if (this.qrBusy) return;
      this.qrVersion += 1;
      this.qrBusy = true;
      const hint = document.getElementById("qrHint");
      const button = document.querySelector("[data-acc='qr-refresh']");
      if (button) button.disabled = true;
      if (hint) hint.textContent = "正在刷新二维码…";
      try {
        const result = await api("/v1/napcat/qrcode/refresh", { method: "POST" });
        if (!result.ok) throw new Error(result.error || "协议端未能刷新二维码");
        if (result.svg) {
          const box = document.getElementById("qrBox");
          if (box) box.innerHTML = result.svg;
          if (hint) hint.textContent = "请用手机 QQ 扫码并确认登录";
          return;
        }
        if (result.restarting && hint) hint.textContent = "登录服务正在重新连接，二维码生成后会自动显示";
      } catch (error) {
        if (hint) hint.textContent = "刷新二维码失败：" + error.message;
        if (window.showToast) window.showToast("刷新二维码失败：" + error.message, "error");
        return;
      } finally {
        this.qrBusy = false;
        if (button) button.disabled = false;
      }
      await this.loadQr();
      return;
    }
    if (action === "webui") {
      if (status.webui && status.webui.url) {
        window.open(status.webui.url, "_blank", "noopener");
      }
      return;
    }
    if (this.busy) return;
    this.busy = true;
    if (action === "start" && window.adminEnhanced) {
      const ok = await window.adminEnhanced.showConfirm(
        "启动协议端",
        "NapCat 需要注入 QQ 进程并需要管理员权限：会先关闭当前已登录的普通 QQ，然后重新拉起并弹出登录窗口。\n\n若提示启动失败，请以管理员身份运行 start.bat 后再试。是否继续？"
      );
      if (!ok) {
        this.busy = false;
        return;
      }
    }
    if (window.showToast) window.showToast(action === "start" ? "正在启动协议端…" : "正在停止…", "info");
    try {
      const data = await api("/v1/napcat/" + action, { method: "POST" });
      if (data.ok === false) {
        if (window.showToast) window.showToast("操作失败：" + (data.error || "未知错误"), "error");
      } else if (action === "start") {
        if (window.showToast) window.showToast("已请求启动，首次需在弹出的窗口扫码登录", "success");
        // 给进程一点时间再拉状态
        await new Promise((res) => setTimeout(res, 3000));
      } else {
        if (window.showToast) window.showToast(data.note || "停止请求已完成", "info");
      }
    } catch (e) {
      if (window.showToast) window.showToast("操作失败：" + e.message, "error");
    } finally {
      this.busy = false;
      await this.refresh();
    }
  }
}

function row(label, value, ok) {
  return (
    "<div class='statusItem'><span class='label'>" + escapeHtml(label) + ":</span>" +
    "<span class='value " + (ok ? "ok" : "err") + "'>" + escapeHtml(value) + "</span></div>"
  );
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c]);
}

if (typeof window !== "undefined") {
  window.accountManager = new AccountManager();
}
