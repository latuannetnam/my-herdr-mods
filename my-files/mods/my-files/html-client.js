function extractSignal(signalOrOpts) {
  if (!signalOrOpts) return undefined;
  if (typeof signalOrOpts.aborted === "boolean") return signalOrOpts;
  if (signalOrOpts.signal && typeof signalOrOpts.signal.aborted === "boolean") {
    return signalOrOpts.signal;
  }
  return undefined;
}

function encodeSessionId(sessionId) {
  return encodeURIComponent(String(sessionId ?? ""));
}

export function createHtmlPreviewClient({ port, token, fetchImpl = globalThis.fetch }) {
  const baseUrl = `http://127.0.0.1:${port}`;

  async function request(method, route, body, signal) {
    const headers = {
      Authorization: `Bearer ${token}`
    };
    const init = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    if (signal) {
      init.signal = signal;
    }

    const res = await fetchImpl(`${baseUrl}${route}`, init);
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = new Error(data?.error || `Preview daemon request failed (${res.status})`);
      err.status = res.status;
      if (data?.code) err.code = data.code;
      throw err;
    }
    return data;
  }

  return {
    health: (signalOrOpts) =>
      request("GET", "/health", undefined, extractSignal(signalOrOpts)),
    openSession: (opts, signalOrOpts) =>
      request("POST", "/session/open", opts || {}, extractSignal(signalOrOpts)),
    resize: (sessionId, opts, signalOrOpts) =>
      request("POST", `/session/${encodeSessionId(sessionId)}/resize`, opts || {}, extractSignal(signalOrOpts)),
    mouse: (sessionId, opts, signalOrOpts) =>
      request("POST", `/session/${encodeSessionId(sessionId)}/mouse`, opts || {}, extractSignal(signalOrOpts)),
    wheel: (sessionId, opts, signalOrOpts) =>
      request("POST", `/session/${encodeSessionId(sessionId)}/wheel`, opts || {}, extractSignal(signalOrOpts)),
    key: (sessionId, opts, signalOrOpts) =>
      request("POST", `/session/${encodeSessionId(sessionId)}/key`, opts || {}, extractSignal(signalOrOpts)),
    copy: (sessionId, signalOrOpts) =>
      request("POST", `/session/${encodeSessionId(sessionId)}/copy`, {}, extractSignal(signalOrOpts)),
    zoom: (sessionId, zoomPercentOrObj, signalOrOpts) => {
      const body = zoomPercentOrObj && typeof zoomPercentOrObj === "object"
        ? zoomPercentOrObj
        : { zoomPercent: zoomPercentOrObj };
      return request("POST", `/session/${encodeSessionId(sessionId)}/zoom`, body, extractSignal(signalOrOpts));
    },
    theme: (sessionId, colorSchemeOrObj, signalOrOpts) => {
      const body = colorSchemeOrObj && typeof colorSchemeOrObj === "object"
        ? colorSchemeOrObj
        : { colorScheme: colorSchemeOrObj };
      return request("POST", `/session/${encodeSessionId(sessionId)}/theme`, body, extractSignal(signalOrOpts));
    },
    navigate: (sessionId, opts, signalOrOpts) =>
      request("POST", `/session/${encodeSessionId(sessionId)}/navigate`, opts || {}, extractSignal(signalOrOpts)),
    policy: (sessionId, allowExternalOrObj, signalOrOpts) => {
      const body = allowExternalOrObj && typeof allowExternalOrObj === "object"
        ? allowExternalOrObj
        : { allowExternal: Boolean(allowExternalOrObj) };
      return request("POST", `/session/${encodeSessionId(sessionId)}/policy`, body, extractSignal(signalOrOpts));
    },
    reload: (sessionId, opts = {}, signalOrOpts) =>
      request("POST", `/session/${encodeSessionId(sessionId)}/reload`, opts || {}, extractSignal(signalOrOpts)),
    pause: (sessionId, signalOrOpts) =>
      request("POST", `/session/${encodeSessionId(sessionId)}/pause`, {}, extractSignal(signalOrOpts)),
    resume: (sessionId, signalOrOpts) =>
      request("POST", `/session/${encodeSessionId(sessionId)}/resume`, {}, extractSignal(signalOrOpts)),
    nextFrame: (sessionId, { after = 0, timeout = 20000, signal } = {}) => {
      const query = `?after=${encodeURIComponent(after)}&timeout=${encodeURIComponent(timeout)}`;
      return request(
        "GET",
        `/session/${encodeSessionId(sessionId)}/next-frame${query}`,
        undefined,
        extractSignal(signal)
      );
    },
    stat: (sessionId, signalOrOpts) =>
      request("POST", `/session/${encodeSessionId(sessionId)}/stat`, {}, extractSignal(signalOrOpts)),
    markExternalBrowser: (sessionId, signalOrOpts) =>
      request("POST", `/session/${encodeSessionId(sessionId)}/mark-external-browser`, {}, extractSignal(signalOrOpts)),
    close: (sessionId, signalOrOpts) =>
      request("POST", `/session/${encodeSessionId(sessionId)}/close`, {}, extractSignal(signalOrOpts)),
    fetchMedia: (opts, signalOrOpts) =>
      request("POST", "/media/fetch", opts || {}, extractSignal(signalOrOpts)),
    shutdown: (force = false, signalOrOpts) =>
      request("POST", "/shutdown", { force: Boolean(force) }, extractSignal(signalOrOpts))
  };
}
