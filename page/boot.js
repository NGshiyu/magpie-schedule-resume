// Sandboxed magpie page: no fetch. The only network step is navigating
// this frame to the loopback service (or magpie.service on magpie web).
(async () => {
  const DEFAULT_PORT = 3488;
  let port = DEFAULT_PORT;
  let theme = "";
  let service = "";
  try {
    const t = await window.magpie?.ready;
    if (t && typeof t.dark === "boolean") theme = t.dark ? "dark" : "light";
  } catch { /* no bridge */ }
  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s;
  } catch { /* older magpie */ }
  if (!service) {
    try {
      const o = await window.magpie?.options?.get?.();
      if (o && Number.isFinite(Number(o.port)) && Number(o.port) > 0) port = Number(o.port);
    } catch { /* default port */ }
  }

  const q = new URLSearchParams();
  if (theme) q.set("theme", theme);

  function openWhenUp(p, url) {
    let n = 0;
    const tick = () => {
      n += 1;
      if (n === 3) {
        const said = document.getElementById("said");
        if (said) {
          said.textContent = `本机计划服务没在听 127.0.0.1:${p}。把插件关掉再打开，或看 magpie 日志里的 schedule-resume。`;
        }
      }
      location.replace(url);
    };
    tick();
    setInterval(tick, 2000);
  }

  if (service) {
    const target = new URL(service);
    if (!target.pathname.endsWith("/")) target.pathname += "/";
    if (theme) target.searchParams.set("theme", theme);
    openWhenUp(port, target.href);
    return;
  }
  const target = `http://127.0.0.1:${port}/?${q}`;
  const host = String(location.hostname || "").toLowerCase();
  const loop = host === "" || host === "localhost" || host === "::1" || host.startsWith("127.");
  if (!loop) {
    const said = document.getElementById("said");
    said.textContent = `计划页的服务只听运行 magpie 的机器上的 127.0.0.1:${port}。在这台电脑上执行 ssh -N -L ${port}:127.0.0.1:${port} <用户>@${host}，然后点继续。`;
    const go = document.createElement("button");
    go.type = "button";
    go.textContent = "继续";
    go.addEventListener("click", () => location.replace(target));
    said.after(go);
    return;
  }
  openWhenUp(port, target);
})();
