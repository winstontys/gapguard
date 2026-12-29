/*
 * Alerts, and where people sign in, the account: password, two-factor sign-in and signing out.
 * Without a sign-in there is no account, so that half stays hidden.
 */
(() => {
  const page = window.gapguard;
  const $ = (id) => document.getElementById(id);
  const { api, say, esc } = page;
  const dialog = $("accountDialog"), confirmBox = $("confirmDialog");
  let account = null;

  /* ---------- typing the password again ---------- */

  /** Asks for the password before something sensitive. True once it was right, false if the user gave up. */
  page.confirmPassword = (needsCode) => new Promise((resolve) => {
    confirmBox.innerHTML = `<form>
      <h2 id="confirmTitle">Enter your password</h2>
      <p class="soft">This spends real money, gives Afterbell more room to act or affects your account, so it checks that it's you.</p>
      <label>Password<input name="password" type="password" autocomplete="current-password" required autofocus /></label>
      ${needsCode ? `<label>Code from your authenticator app<input name="code" autocomplete="one-time-code" required /></label>` : ""}
      <p class="loss" role="alert" hidden></p>
      <div class="choices"><button class="main">Continue</button><button type="button" class="quiet" data-cancel>Cancel</button></div></form>`;
    const form = confirmBox.firstElementChild, error = form.querySelector("[role=alert]");
    let ok = false;
    form.querySelector("[data-cancel]").onclick = () => confirmBox.close();
    form.onsubmit = async (e) => {
      e.preventDefault();
      error.hidden = true;
      try {
        await api("/api/auth/confirm", { password: form.elements.password.value, code: form.elements.code?.value });
        ok = true;
        confirmBox.close();
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      }
    };
    confirmBox.onclose = () => { confirmBox.innerHTML = ""; resolve(ok); };
    confirmBox.showModal();
  });

  /* ---------- the account ---------- */

  const row = (title, text, action = "") => `<li class="plain"><div><b>${title}</b><div class="soft small">${text}</div></div><div></div><div class="act">${action}</div></li>`;

  function render() {
    dialog.innerHTML = `<div class="head"><h2 id="accountTitle">Your account</h2><button class="quiet" data-do="close">Close</button></div>
      <p class="soft">${esc(account.email)}</p>
      <ul class="list" style="margin-top:14px">
        ${row("Two-factor sign-in", account.twoFactor ? "On. Signing in needs a code from your phone." : "Off. Turn it on so a stolen password isn't enough.", account.twoFactor ? `<button data-do="twoFactorOff">Turn off</button>` : `<button data-do="twoFactor">Turn on</button>`)}
        ${row("Password", `Changing it signs you out everywhere else, and stops notifications there.`, `<button data-do="password">Change</button>`)}
      </ul>
      <div class="choices"><button data-do="signOut">Sign out</button>${account.owner ? "" : `<button class="stop" data-do="remove">Delete account</button>`}</div>`;
  }

  const step = (html) => { dialog.innerHTML = `<form>${html}</form>`; return dialog.firstElementChild; };
  const back = `<button type="button" class="quiet" data-do="back">Back</button>`;

  async function reload() {
    account = (await api("/api/state")).account;
    render();
  }

  let codes = "";
  const actions = {
    async copyCodes() { await navigator.clipboard.writeText(codes); say("Copied. Paste them somewhere safe."); },
    close: () => dialog.close(),
    back: render,
    async signOut() {
      if (!page.openRealHedge()) return actions.signOutNow();
      step(`<h2>You have an open hedge</h2>
        <p>Signing out turns off notifications in this browser, so a warning that the lender may sell your security can't reach you here. Close the hedge first, or stay signed in.</p>
        <div class="choices"><button type="button" class="main" data-do="back">Stay signed in</button><button type="button" class="stop" data-do="signOutNow">Sign out anyway</button></div>`);
    },
    async signOutNow() { await api("/api/auth/logout", {}); location.replace("/login"); },
    password() {
      step(`<h2>Change your password</h2><label>New password (at least 12 characters)<input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="200" required autofocus /></label>
        <div class="choices"><button class="main">Save password</button>${back}</div>`).onsubmit = submit(async (f) => {
        await api("/api/account/password", { password: f.password.value });
        say(`Password changed. Other devices were signed out, and get no more notifications.`);
        await reload();
      });
    },
    async twoFactor() {
      const { key, uri } = await api("/api/account/two-factor/start", {});
      step(`<h2>Turn on two-factor sign-in</h2>
        <p>In an authenticator app, such as Google Authenticator or 1Password, add an account and choose to enter a setup key.</p>
        <p>Setup key:<br /><code style="font-size:16px;overflow-wrap:anywhere">${esc(key.match(/.{1,4}/g).join(" "))}</code></p>
        <p class="small"><a href="${esc(uri)}">Open in an app on this device</a></p>
        <label>Then enter the 6-digit code it shows<input name="code" inputmode="numeric" autocomplete="one-time-code" required /></label>
        <div class="choices"><button class="main">Turn on</button>${back}</div>`).onsubmit = submit(async (f) => {
        const { recoveryCodes } = await api("/api/account/two-factor/finish", { code: f.code.value });
        account.twoFactor = true;
        // Escape would lose them for good.
        const stay = (e) => { if (dialog.querySelector("#recoveryCodes")) e.preventDefault(); else dialog.removeEventListener("cancel", stay); };
        dialog.addEventListener("cancel", stay);
        codes = recoveryCodes.join("\n");
        dialog.innerHTML = `<h2>Save your recovery codes</h2>
          <p>Two-factor sign-in is on. If you lose your phone, each of these gets you in once. Keep them somewhere safe, because they aren't shown again.</p>
          <p id="recoveryCodes"><code style="font-size:16px;line-height:1.9">${recoveryCodes.map(esc).join("<br />")}</code></p>
          <div class="choices"><button data-do="copyCodes">Copy the codes</button><button class="main" data-do="back">I've saved them</button></div>`;
      });
    },
    async twoFactorOff() { await api("/api/account/two-factor/stop", {}); say("Two-factor sign-in is off."); await reload(); },
    reload,
    remove() {
      step(`<h2>Delete your account?</h2>
        <p>This removes your stocks, limits, hedge history and broker connections from the app at once. It can't be undone. Backups keep a copy until newer ones replace it, normally within two weeks.</p>
        <label>Type your email to confirm<input name="email" autocomplete="off" required autofocus /></label>
        <div class="choices"><button class="stop">Delete account</button>${back}</div>`).onsubmit = submit(async (f) => {
        if (f.email.value.trim().toLowerCase() !== account.email) throw new Error("That isn't this account's email.");
        await api("/api/account/delete", {});
        location.replace("/login#deleted");
      });
    },
  };

  const attempt = (fn) => fn().catch((err) => say(err.message, false));
  const submit = (fn) => (e) => { e.preventDefault(); void attempt(() => fn(e.target.elements)); };
  dialog.addEventListener("click", (e) => {
    const name = e.target.closest("[data-do]")?.dataset.do;
    if (name) void attempt(async () => actions[name]());
  });
  $("accountBtn").onclick = () => { render(); dialog.showModal(); };

  /* ---------- notifications ---------- */

  /** This browser's own subscription and whether its test was seen: { endpoint, tested }. Null while off. */
  let device = null, server = null, looked = false;
  const canNotify = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const onApple = /iPhone|iPad/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  const sameKey = (sub) => {
    const used = new Uint8Array(sub.options.applicationServerKey ?? []);
    return btoa(String.fromCharCode(...used)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") === server.key;
  };
  async function save(sub) {
    const { tested } = await api("/api/notifications/on", { subscription: sub.toJSON() });
    device = { endpoint: sub.endpoint, tested };
    drawNotifications();
  }

  /** The browser may have turned them on earlier, or for someone who was signed in here before. */
  async function lookForDevice() {
    const sub = canNotify() ? await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription() : null;
    if (sub && Notification.permission === "granted" && sameKey(sub)) await save(sub);
  }

  async function turnOn() {
    if (!canNotify() || Notification.permission === "denied") return showAlertsBox();
    if (await Notification.requestPermission() !== "granted") { drawNotifications(); throw new Error("Notifications weren't allowed, so nothing changed."); }
    await navigator.serviceWorker.register("/sw.js");
    const { pushManager } = await navigator.serviceWorker.ready;
    const old = await pushManager.getSubscription();
    if (old && !sameKey(old)) await old.unsubscribe();
    let sub;
    try { sub = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: server.key }); }
    catch { throw new Error("This browser couldn't turn notifications on. Try Chrome, Edge, Firefox or Safari."); }
    await save(sub);
    await test();
  }

  async function test() {
    await api("/api/notifications/test", { endpoint: device.endpoint });
    page.ask(`<h2 id="dialogTitle">Did a notification just appear?</h2>
      <p>It says "This is a test". It can take a few seconds, and may be in your notification list.</p>
      <p class="soft small">If you don't see one, check that this computer or phone allows notifications from your browser, and that Do Not Disturb or a Focus is off.</p>
      <div class="choices"><button class="main" value="yes">Yes, I saw it</button><button class="quiet" value="">No</button></div>`, async () => {
      await api("/api/notifications/seen", { endpoint: device.endpoint });
      device.tested = true;
      server.work = true;
      drawNotifications();
      say("Notifications work. Warnings will reach you here.");
      page.refresh();
    });
  }

  async function turnOff() {
    const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
    await api("/api/notifications/off", { endpoint: device.endpoint });
    await sub?.unsubscribe();
    device = null;
    drawNotifications();
    page.refresh();
  }

  function showAlertsBox() {
    document.querySelector("dialog[open]")?.close();
    $("alertsBox").open = true;
    $("alertsBox").scrollIntoView({ block: "start" });
  }

  let drawnNotifications = "";
  function drawNotifications() {
    const elsewhere = server.work && !device?.tested ? " They already work on another device of yours." : "";
    const [text, buttons] = !canNotify()
      ? [onApple ? "To get notifications on an iPhone or iPad, open Afterbell in Safari, tap Share, then Add to Home Screen. Open it from there and come back here."
        : "This browser can't show notifications. Open Afterbell in Chrome, Edge, Firefox or Safari to turn them on there.", ""]
      : Notification.permission === "denied" ? ["Notifications are blocked for this page. Allow them in your browser's settings for this site, then reload.", ""]
      : !device ? ["Get warned when this page isn't open. Your browser has to be running. They keep coming here until you sign out, so don't turn them on on a shared computer.", `<button class="main" data-notify="on">Turn on notifications</button>`]
      : device.tested ? ["Notifications are on in this browser.", `<button class="quiet" data-notify="test">Send a test</button> <button class="quiet" data-notify="off">Turn off</button>`]
      : ["Notifications are on, but you haven't confirmed that a test arrived.", `<button class="main" data-notify="test">Send a test</button> <button class="quiet" data-notify="off">Turn off</button>`];
    const html = `<p>${text}${elsewhere}</p>${buttons ? `<div class="actions">${buttons}</div>` : ""}`;
    if (html !== drawnNotifications) $("notifications").innerHTML = drawnNotifications = html;
  }
  $("notifications").addEventListener("click", (e) => {
    const button = e.target.closest("[data-notify]");
    if (!button) return;
    button.disabled = true;
    void attempt({ on: turnOn, test, off: turnOff }[button.dataset.notify]).finally(() => { button.disabled = false; });
  });
  /** For the wallet's steps. */
  page.turnOnNotifications = () => attempt(device ? test : turnOn);

  /* ---------- alerts ---------- */

  async function loadAlerts() {
    const alerts = await api("/api/alerts");
    $("alerts").innerHTML = alerts.length === 0 ? `<p class="soft">Nothing yet. When a stock moves past your limit while the market is closed, it shows here.</p>`
      : `<ul class="list">${alerts.map((a) => `<li><div style="white-space:pre-line">${esc(a.text)}</div><div class="soft small">${esc(new Date(a.ts).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }))}</div></li>`).join("")}</ul>`;
  }
  $("alertsBox").ontoggle = () => { if ($("alertsBox").open) loadAlerts().catch((err) => { $("alerts").textContent = err.message; }); };

  window.addEventListener("gapguard:state", (e) => {
    account = e.detail.account ?? null;
    $("accountBtn").hidden = !account;
    server = e.detail.notifications;
    if (server) drawNotifications();
    if (server && !looked) { looked = true; lookForDevice().catch(() => {}); }
    if ($("alertsBox").open) loadAlerts().catch(() => {});
  });
})();
