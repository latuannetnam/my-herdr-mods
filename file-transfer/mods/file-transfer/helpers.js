export function isWindowsPath(p) {
  if (typeof p !== "string" || !p) return false;
  return /^[A-Za-z]:([\\/]|$)/.test(p) || p.startsWith("\\\\") || p.startsWith("//");
}

function normalizeSep(p, win) {
  return win ? p.replace(/\//g, "\\") : p.replace(/\\/g, "/");
}

function stripTrailingSep(p, win) {
  if (win) {
    if (/^[A-Za-z]:\\$/.test(p)) return p;
    const uncMatch = p.match(/^(\\\\[^\\]+\\[^\\]+)\\*$/);
    if (uncMatch) return uncMatch[1];
    return p.replace(/\\+$/, "");
  }
  if (p === "/") return "/";
  return p.replace(/\/+$/, "");
}

export function joinEndpointPath(base, name, endpoint) {
  if (!base) return String(name || "");
  if (!name) return String(base);
  const win = isWindowsPath(base) || (endpoint === "local" && base.includes("\\"));
  const sep = win ? "\\" : "/";
  const cleanBase = stripTrailingSep(normalizeSep(base, win), win);
  const cleanName = String(name).replace(/^[\\/]+/, "");
  if (!cleanName) return cleanBase;
  if (cleanBase.endsWith(sep)) return `${cleanBase}${cleanName}`;
  return `${cleanBase}${sep}${cleanName}`;
}

export function parentEndpointPath(p) {
  if (typeof p !== "string" || !p) return null;
  const win = isWindowsPath(p);
  const norm = stripTrailingSep(normalizeSep(p, win), win);
  if (win) {
    if (/^[A-Za-z]:\\$/.test(norm)) return null;
    if (/^\\\\[^\\]+\\[^\\]+$/.test(norm)) return null;
    const idx = norm.lastIndexOf("\\");
    if (idx < 0) return null;
    const head = norm.slice(0, idx);
    if (/^[A-Za-z]:$/.test(head)) return `${head}\\`;
    return head || null;
  }
  if (norm === "/") return null;
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return null;
  if (idx === 0) return "/";
  return norm.slice(0, idx);
}

export function basenameEndpointPath(p) {
  if (typeof p !== "string" || !p) return "";
  const win = isWindowsPath(p);
  const norm = stripTrailingSep(normalizeSep(p, win), win);
  if (win) {
    if (/^[A-Za-z]:\\$/.test(norm) || /^\\\\[^\\]+\\[^\\]+$/.test(norm)) return norm;
    const idx = norm.lastIndexOf("\\");
    return idx >= 0 ? norm.slice(idx + 1) : norm;
  }
  if (norm === "/") return "/";
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function splitBreadcrumbs(p) {
  if (typeof p !== "string" || !p) return [];
  const win = isWindowsPath(p);
  const norm = stripTrailingSep(normalizeSep(p, win), win);
  if (win) {
    const driveMatch = norm.match(/^([A-Za-z]:\\)(.*)$/);
    if (driveMatch) {
      const root = driveMatch[1];
      const rest = driveMatch[2] ? driveMatch[2].split("\\").filter(Boolean) : [];
      const crumbs = [{ label: root, path: root }];
      let acc = root;
      for (const seg of rest) {
        acc = joinEndpointPath(acc, seg);
        crumbs.push({ label: seg, path: acc });
      }
      return crumbs;
    }
    const uncMatch = norm.match(/^(\\\\[^\\]+\\[^\\]+)(?:\\(.*))?$/);
    if (uncMatch) {
      const root = uncMatch[1];
      const rest = uncMatch[2] ? uncMatch[2].split("\\").filter(Boolean) : [];
      const crumbs = [{ label: root, path: root }];
      let acc = root;
      for (const seg of rest) {
        acc = joinEndpointPath(acc, seg);
        crumbs.push({ label: seg, path: acc });
      }
      return crumbs;
    }
    return [{ label: norm, path: norm }];
  }

  if (norm === "/") return [{ label: "/", path: "/" }];
  const parts = norm.split("/").filter(Boolean);
  const crumbs = norm.startsWith("/") ? [{ label: "/", path: "/" }] : [];
  let acc = norm.startsWith("/") ? "/" : "";
  for (const seg of parts) {
    acc = acc ? joinEndpointPath(acc, seg) : seg;
    crumbs.push({ label: seg, path: acc });
  }
  return crumbs;
}

export function translateWslPath(posixPath, distro) {
  if (!posixPath || !distro) return posixPath || "";
  if (isWindowsPath(posixPath)) return posixPath;
  const clean = String(posixPath).replace(/^\/+/, "").replace(/\//g, "\\");
  return clean ? `\\\\wsl.localhost\\${distro}\\${clean}` : `\\\\wsl.localhost\\${distro}`;
}

export function isSelfOrDescendant(sourcePath, destDir, isWin = isWindowsPath(sourcePath)) {
  if (!sourcePath || !destDir) return false;
  const sep = isWin ? "\\" : "/";
  let src = stripTrailingSep(normalizeSep(String(sourcePath), isWin), isWin);
  let dst = stripTrailingSep(normalizeSep(String(destDir), isWin), isWin);
  if (isWin) {
    src = src.toLowerCase();
    dst = dst.toLowerCase();
  }
  if (src === dst) return true;
  const prefix = src.endsWith(sep) ? src : `${src}${sep}`;
  return dst.startsWith(prefix);
}

export function nextConflictName(filename, existingNamesSet) {
  const names = existingNamesSet instanceof Set ? existingNamesSet : new Set(existingNamesSet || []);
  const str = String(filename || "");
  const dotIdx = str.lastIndexOf(".");
  const hasExt = dotIdx > 0;
  const stem = hasExt ? str.slice(0, dotIdx) : str;
  const ext = hasExt ? str.slice(dotIdx) : "";
  let n = 1;
  while (true) {
    const candidate = `${stem} (${n})${ext}`;
    if (!names.has(candidate)) return candidate;
    n += 1;
  }
}

export function sortEntries(entries, sortBy = "name", sortDir = "asc") {
  const dirMul = sortDir === "desc" ? -1 : 1;
  const decorated = (entries || []).map((entry, idx) => {
    const name = String(entry?.name || "");
    return {
      entry,
      idx,
      isDir: entry?.dir ? 1 : 0,
      name,
      lower: name.toLowerCase(),
      size: Number(entry?.size) || 0,
      mtime: Number(entry?.mtime) || 0
    };
  });
  decorated.sort((a, b) => {
    if (a.isDir !== b.isDir) return b.isDir - a.isDir;
    let cmp = 0;
    if (sortBy === "size") {
      cmp = a.size - b.size;
    } else if (sortBy === "mtime") {
      cmp = a.mtime - b.mtime;
    } else if (a.lower !== b.lower) {
      cmp = a.lower < b.lower ? -1 : 1;
    }
    if (cmp !== 0) return cmp * dirMul;
    if (a.lower !== b.lower) return a.lower < b.lower ? -1 : 1;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.idx - b.idx;
  });
  return decorated.map(d => d.entry);
}

export function buildPaneListItems(vis, parent) {
  const list = vis || [];
  const items = [];
  if (parent) {
    items.push({ kind: "parent", key: "..parent.." });
  }
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    items.push({
      kind: "entry",
      key: `e:${entry?.name ?? i}`,
      entry,
      visIndex: i
    });
  }
  return items;
}

export function filterEntries(entries, query = "", showHidden = false) {
  const q = String(query || "").trim().toLowerCase();
  return (entries || []).filter(entry => {
    const name = String(entry?.name || "");
    if (!showHidden && name.startsWith(".")) return false;
    if (q && !name.toLowerCase().includes(q)) return false;
    return true;
  });
}

export function computeSelection(entries, currentSet, anchorIndex, clickedIndex, modifiers = {}) {
  const list = entries || [];
  if (clickedIndex < 0 || clickedIndex >= list.length) {
    return { selected: new Set(currentSet || []), anchorIndex };
  }
  const clickedName = list[clickedIndex]?.name;
  if (!clickedName) {
    return { selected: new Set(currentSet || []), anchorIndex };
  }
  if (modifiers?.shift && anchorIndex !== null && anchorIndex !== undefined && anchorIndex >= 0 && anchorIndex < list.length) {
    const lo = Math.min(anchorIndex, clickedIndex);
    const hi = Math.max(anchorIndex, clickedIndex);
    const next = new Set();
    for (let i = lo; i <= hi; i += 1) {
      if (list[i]?.name) next.add(list[i].name);
    }
    return { selected: next, anchorIndex };
  }
  if (modifiers?.control || modifiers?.platform) {
    const next = new Set(currentSet || []);
    if (next.has(clickedName)) next.delete(clickedName);
    else next.add(clickedName);
    return { selected: next, anchorIndex: clickedIndex };
  }
  return { selected: new Set([clickedName]), anchorIndex: clickedIndex };
}

export function summarizeSelection(entries, selectedSet) {
  const list = entries || [];
  const selected = selectedSet instanceof Set ? selectedSet : new Set(selectedSet || []);
  let selectedCount = 0;
  let selectedBytes = 0;
  let totalBytes = 0;
  for (const entry of list) {
    const size = entry?.dir ? 0 : Math.max(0, Number(entry?.size) || 0);
    totalBytes += size;
    if (selected.has(entry?.name)) {
      selectedCount += 1;
      selectedBytes += size;
    }
  }
  return {
    selectedCount,
    totalCount: list.length,
    selectedBytes,
    totalBytes
  };
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = n;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  if (idx === 0) return `${Math.round(val)} B`;
  return `${val >= 100 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, "")} ${units[idx]}`;
}

export function formatSpeed(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n) || n <= 0) return "—";
  return `${formatBytes(n)}/s`;
}

export function formatElapsed(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatShortDate(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n);
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${dd}.${mm} ${hh}:${min}`;
}

export function filterVisibleSelectedEntries(entries, selectedSet) {
  const list = entries || [];
  const selected = selectedSet instanceof Set ? selectedSet : new Set(selectedSet || []);
  return list.filter(e => e?.name && selected.has(e.name));
}

export function resolveTransferActionLabel(sourceEndpoint, destEndpoint, count, side = "left") {
  const n = Number(count) || 0;
  const suffix = n > 0 ? ` (${n})` : "";
  if (sourceEndpoint === "local" && destEndpoint !== "local") {
    return `↑ Upload${suffix}`;
  }
  if (sourceEndpoint !== "local" && destEndpoint === "local") {
    return `↓ Download${suffix}`;
  }
  const arrow = side === "right" ? "←" : "→";
  const targetName = destEndpoint === "local" ? "Local" : destEndpoint;
  return `${arrow} Send to ${targetName}${suffix}`;
}

export function resolveTransferActionVisual(sourceEndpoint, destEndpoint, count, side = "left") {
  const n = Number(count) || 0;
  const suffix = n > 0 ? ` (${n})` : "";
  if (sourceEndpoint === "local" && destEndpoint !== "local") {
    return { icon: "upload.svg", label: `Upload${suffix}` };
  }
  if (sourceEndpoint !== "local" && destEndpoint === "local") {
    return { icon: "download.svg", label: `Download${suffix}` };
  }
  return { icon: null, label: resolveTransferActionLabel(sourceEndpoint, destEndpoint, count, side) };
}

export function findExistingTransferTab(spaceList, paneList) {
  const activeSpace = (spaceList || []).find(s => s?.active);
  if (!activeSpace) return null;
  const tabIds = new Set((activeSpace.tabs || []).map(t => t?.id).filter(Boolean));
  const hit = (paneList || []).find(p => p?.mod === "file-transfer" && tabIds.has(p.tab));
  if (!hit) return null;
  return { spaceId: activeSpace.id, tabId: hit.tab };
}

export function shouldRedirectOverlayToExistingTab(propsObj, spaceList, paneList) {
  if (!propsObj?.overlay || propsObj?.mode === "mini" || propsObj?.fromTab) {
    return null;
  }
  return findExistingTransferTab(spaceList, paneList);
}
