export function createDaemonClient({ port, token, fetchImpl = globalThis.fetch }) {
  const baseUrl = `http://127.0.0.1:${port}`;

  async function request(method, path, body) {
    const headers = {
      Authorization: `Bearer ${token}`
    };
    const init = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetchImpl(`${baseUrl}${path}`, init);
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = new Error(data?.error || `Daemon request failed (${res.status})`);
      err.status = res.status;
      if (data?.code) err.code = data.code;
      throw err;
    }
    return data;
  }

  return {
    health: () => request("GET", "/health"),
    machines: (refresh = false) => request("GET", refresh ? "/machines?refresh=1" : "/machines"),
    list: opts => request("POST", "/fs/list", opts),
    mkdir: opts => request("POST", "/fs/mkdir", opts),
    rename: opts => request("POST", "/fs/rename", opts),
    remove: opts => request("POST", "/fs/delete", opts),
    queue: () => request("GET", "/queue"),
    enqueue: opts => request("POST", "/queue/enqueue", opts),
    queueAction: opts => request("POST", "/queue/action", opts),
    resolveConflict: opts => request("POST", "/queue/conflict", opts),
    shutdown: (force = false) => request("POST", "/shutdown", { force })
  };
}
