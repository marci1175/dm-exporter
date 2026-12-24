(() => {
  if (window.__dmExporterLoaded) return;
  window.__dmExporterLoaded = true;

  const IG_APP_ID = "936619743392459";
  const DAY = 864e5;
  const RANGES = { day: DAY, week: 7 * DAY, month: 30 * DAY, quarter: 90 * DAY, year: 365 * DAY, all: 0 };
  const RANGE_LABELS = {
    day: "last 24 hours", week: "last 7 days", month: "last 30 days",
    quarter: "last 3 months", year: "last year", all: "all time",
  };

  const freshState = () => ({
    status: "idle", // idle | running | done | error | cancelled
    message: "", detail: "", percent: null, pages: 0, messages: 0,
  });
  let state = freshState();
  let cancelRequested = false;
  const infoCache = {};

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function setState(patch) {
    state = { ...state, ...patch };
    browser.runtime.sendMessage({ type: "progress", state }).catch(() => {});
  }

  // ---------- Which conversation is open? ----------
  function getThreadId() {
    const m = location.pathname.match(/^\/direct\/t\/([^/]+)/);
    return m ? m[1] : null;
  }

  // ---------- Instagram requests ----------
  function igHeaders() {
    const h = {
      "X-IG-App-ID": IG_APP_ID,
      "X-ASBD-ID": "129477",
      "X-Requested-With": "XMLHttpRequest",
      Accept: "*/*",
    };
    const csrf = (document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/) || [])[1];
    if (csrf) h["X-CSRFToken"] = csrf;
    try {
      const claim = sessionStorage.getItem("www-claim-v2");
      if (claim) h["X-IG-WWW-Claim"] = claim;
    } catch (_) {}
    return h;
  }

  async function igFetch(url) {
    for (let attempt = 0; attempt < 6; attempt++) {
      if (cancelRequested) throw new Error("__cancelled__");
      let res;
      try {
        res = await fetch(url, { credentials: "include", headers: igHeaders() });
      } catch (e) {
        throw new Error("Network error while contacting Instagram.");
      }
      if (res.status === 429 || res.status >= 500) {
        const wait = Math.min(60000, 5000 * 2 ** attempt);
        setState({ message: "Instagram asked us to slow down", detail: `Waiting ${Math.round(wait / 1000)}s before retrying…` });
        await sleep(wait);
        continue;
      }
      if (res.status === 401 || res.status === 403)
        throw new Error("Instagram rejected the request. Make sure you are logged in, then reload the page.");
      if (res.status === 404)
        throw Object.assign(new Error("Instagram couldn't find this conversation (it may be end-to-end encrypted or not in your inbox)."), { status: 404 });
      if (!res.ok) throw new Error(`Instagram returned HTTP ${res.status}.`);
      try {
        return await res.json();
      } catch (_) {
        throw new Error("Unexpected response from Instagram. Reload the page and try again.");
      }
    }
    throw new Error("Instagram kept refusing requests. Try again in a few minutes.");
  }

  const threadUrl = (id, cursor) =>
    `${location.origin}/api/v1/direct_v2/threads/${encodeURIComponent(id)}/` +
    (cursor ? `?cursor=${encodeURIComponent(cursor)}` : "");

  // The ID in the web URL is not always the ID the thread API wants,
  // so if a direct lookup 404s we find the thread in the inbox and use its real ID.
  const resolving = {};
  function resolveThreadId(urlId) {
    if (!resolving[urlId]) {
      resolving[urlId] = doResolve(urlId).catch((e) => { delete resolving[urlId]; throw e; });
    }
    return resolving[urlId];
  }

  async function doResolve(urlId) {
    const diag = [];
    const tryDirect = async (id, label) => {
      try {
        const d = await igFetch(threadUrl(id));
        if (d && d.thread) return true;
        diag.push(`${label}: no thread in response`);
      } catch (e) {
        if (e.status !== 404) throw e;
        diag.push(`${label}: 404`);
      }
      return false;
    };

    // 1. the URL id as-is, 2. the legacy id format built from it
    if (await tryDirect(urlId, "direct")) return urlId;
    const legacy = "340282366841710300949128" + urlId;
    if (!urlId.startsWith("3402823668") && (await tryDirect(legacy, "legacy-guess"))) return legacy;

    // 3. search the inbox for a thread whose thread_v2_id matches the URL
    let scanned = 0;
    const sample = [];
    for (const folder of ["inbox", "pending_inbox"]) {
      let cursor = null;
      for (let page = 0; page < 40; page++) {
        let data;
        try {
          data = await igFetch(
            `${location.origin}/api/v1/direct_v2/${folder}/?persistentBadging=true&use_unified_inbox=true&limit=20&thread_message_limit=1` +
              (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "")
          );
        } catch (e) {
          diag.push(`${folder}: ${e.status || "error"}`);
          if (e.status === 404 || e.status === 400) break;
          throw e;
        }
        const inbox = data.inbox || {};
        const threads = inbox.threads || [];
        scanned += threads.length;
        if (sample.length < 2 && threads[0]) sample.push(`${String(threads[0].thread_v2_id).length}/${String(threads[0].thread_id).length}`);
        const hit = threads.find(
          (t) => String(t.thread_v2_id) === urlId || String(t.thread_id) === urlId
        );
        if (hit) return String(hit.thread_id);
        if (state.status === "running")
          setState({ detail: `Searching your ${folder.replace("_", " ")} (${scanned} conversations checked)…` });
        if (!inbox.has_older || !inbox.oldest_cursor) break;
        cursor = inbox.oldest_cursor;
        await sleep(500);
      }
    }
    throw Object.assign(
      new Error(
        "Couldn't find this conversation through Instagram's web API. It is probably end-to-end encrypted, which can't be exported this way. " +
          `[Diagnostics: url id length ${urlId.length}; ${scanned} inbox conversations checked; ${diag.join(", ") || "no errors"}]`
      ),
      { status: 404 }
    );
  }

  function titleOf(thread) {
    if (thread.thread_title) return thread.thread_title;
    const names = (thread.users || []).map((u) => u.full_name || u.username).filter(Boolean);
    return names.join(", ") || "Conversation";
  }

  async function getInfo(threadId) {
    if (!threadId) return { title: null };
    if (infoCache[threadId]) return infoCache[threadId];
    try {
      const apiId = await resolveThreadId(threadId);
      const data = await igFetch(threadUrl(apiId));
      const info = { title: titleOf(data.thread) };
      infoCache[threadId] = info;
      return info;
    } catch (_) {
      return { title: domTitle() };
    }
  }

  // ---------- Message normalisation ----------
  function normalize(item, nameOf) {
    const type = item.item_type;
    let text = null;
    const attachments = [];
    const add = (kind, url) => attachments.push({ kind, url: url || null });

    switch (type) {
      case "text":
        text = item.text;
        break;
      case "link":
        text = (item.link && item.link.text) || item.text || null;
        add("link", item.link && item.link.link_context && item.link.link_context.link_url);
        break;
      case "media": {
        const m = item.media || {};
        if (m.video_versions && m.video_versions.length) add("video", m.video_versions[0].url);
        else add("photo", m.image_versions2 && m.image_versions2.candidates && m.image_versions2.candidates[0] && m.image_versions2.candidates[0].url);
        break;
      }
      case "raven_media":
      case "visual_media":
        add("disappearing photo/video");
        break;
      case "voice_media":
        add("voice message", item.voice_media && item.voice_media.media && item.voice_media.media.audio && item.voice_media.media.audio.audio_src);
        break;
      case "animated_media":
        add("gif", item.animated_media && item.animated_media.images && item.animated_media.images.fixed_height && item.animated_media.images.fixed_height.url);
        break;
      case "media_share": {
        const m = item.media_share || {};
        text = (m.caption && m.caption.text) || null;
        add("shared post" + (m.user ? ` by @${m.user.username}` : ""), m.code ? `https://www.instagram.com/p/${m.code}/` : null);
        break;
      }
      case "clip": {
        const m = (item.clip && item.clip.clip) || {};
        text = (m.caption && m.caption.text) || null;
        add("shared reel" + (m.user ? ` by @${m.user.username}` : ""), m.code ? `https://www.instagram.com/reel/${m.code}/` : null);
        break;
      }
      case "reel_share": {
        const r = item.reel_share || {};
        text = r.text || null;
        add("story/reel reply" + (r.media && r.media.user ? ` (@${r.media.user.username})` : ""));
        break;
      }
      case "story_share": {
        const s = item.story_share || {};
        text = s.message || s.title || null;
        add("shared story");
        break;
      }
      case "profile": {
        const p = item.profile || {};
        add("shared profile @" + (p.username || ""), p.username ? `https://www.instagram.com/${p.username}/` : null);
        break;
      }
      case "like":
        text = "❤️";
        break;
      case "action_log":
        text = (item.action_log && item.action_log.description) || null;
        break;
      case "placeholder":
        text = (item.placeholder && (item.placeholder.message || item.placeholder.title)) || null;
        break;
      default:
        text = item.text || null;
        if (!text) add(type || "unknown");
    }

    const out = {
      id: item.item_id,
      timestamp: new Date(Number(item.timestamp) / 1000).toISOString(),
      sender: nameOf(item.user_id),
      type: type,
      text: text,
    };
    if (attachments.length) out.attachments = attachments;
    if (item.replied_to_message) {
      out.reply_to = {
        sender: nameOf(item.replied_to_message.user_id),
        text: item.replied_to_message.text || null,
      };
    }
    const reacts = item.reactions && item.reactions.emojis;
    if (reacts && reacts.length) out.reactions = reacts.map((r) => ({ emoji: r.emoji, by: nameOf(r.sender_id) }));
    return out;
  }

  // ---------- Output formats ----------
  function toText(doc) {
    const c = doc.conversation;
    const lines = [
      `Instagram conversation: ${c.title}`,
      `Participants: ${c.participants.map((p) => p.name).join(", ")}`,
      `Range: ${doc.range}`,
      `Exported: ${new Date(doc.exported_at).toLocaleString()}`,
      `Messages: ${doc.message_count}`,
      "=".repeat(60),
    ];
    let currentDay = "";
    for (const m of doc.messages) {
      const d = m.timestamp ? new Date(m.timestamp) : null;
      const day = d ? d.toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" }) : m.time_label || "Unknown date";
      if (day !== currentDay) {
        lines.push("", `--- ${day} ---`, "");
        currentDay = day;
      }
      const time = d ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "--:--";
      if (m.reply_to) lines.push(`    ↪ ${m.reply_to.sender ? "replying to " + m.reply_to.sender : m.reply_to.header}: "${(m.reply_to.text || "…").slice(0, 80)}"`);
      let body = m.text || "";
      for (const a of m.attachments || []) body += (body ? "\n" : "") + `[${a.kind}${a.url ? ": " + a.url : ""}]`;
      lines.push(`[${time}] ${m.sender}: ${body.replace(/\n/g, "\n    ")}`);
      if (m.reactions) lines.push(`    reactions: ${m.reactions.map((r) => `${r.emoji} ${r.by}`).join(", ")}`);
    }
    return lines.join("\n") + "\n";
  }

  const slug = (s) => (s || "conversation").normalize("NFKD").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 40) || "conversation";
  const pad = (n) => String(n).padStart(2, "0");
  const fmtDate = (ms) => new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

  async function saveFile(filename, content, mime) {
    const res = await browser.runtime.sendMessage({ type: "saveFile", filename, content, mime });
    if (!res || !res.ok) throw new Error("Could not save the file" + (res && res.error ? `: ${res.error}` : "."));
  }

  // ---------- The export ----------
  async function runExport({ range, format }) {
    cancelRequested = false;
    const threadId = getThreadId();
    const rangeMs = RANGES[range] ?? 0;
    const startedAt = Date.now();
    const cutoff = rangeMs ? startedAt - rangeMs : 0;

    setState({ ...freshState(), status: "running", message: "Connecting to Instagram…", detail: `Range: ${RANGE_LABELS[range]}`, percent: 0 });

    try {
      if (!threadId) throw new Error("Open a conversation in Instagram Direct first.");

      setState({ message: "Locating conversation…", detail: "" });
      const apiId = await resolveThreadId(threadId);

      const seen = new Map();
      let cursor = null, meta = null, pages = 0, reachedCutoff = false, oldestMs = null;

      while (true) {
        const data = await igFetch(threadUrl(apiId, cursor));
        const thread = data.thread;
        if (!thread) throw new Error("Instagram returned no conversation data.");
        pages++;

        if (!meta) {
          meta = {
            title: titleOf(thread),
            users: thread.users || [],
            viewerId: String(thread.viewer_id || ""),
          };
        }

        for (const item of thread.items || []) {
          const ms = Number(item.timestamp) / 1000;
          if (ms < cutoff) { reachedCutoff = true; continue; }
          seen.set(item.item_id, item);
          if (oldestMs === null || ms < oldestMs) oldestMs = ms;
        }

        let percent = null;
        if (cutoff && oldestMs !== null) percent = Math.min(0.95, Math.max(0, (startedAt - oldestMs) / (startedAt - cutoff)));
        setState({
          pages, messages: seen.size, percent,
          message: `Fetching messages (page ${pages})`,
          detail: oldestMs ? `${seen.size.toLocaleString()} messages collected, back to ${fmtDate(oldestMs)}` : "Looking for messages…",
        });

        if (reachedCutoff || !thread.has_older || !thread.oldest_cursor) break;
        cursor = thread.oldest_cursor;
        await sleep(700 + Math.random() * 600); // be polite to Instagram
      }

      if (cancelRequested) throw new Error("__cancelled__");

      setState({ message: "Preparing your file…", detail: `${seen.size.toLocaleString()} messages`, percent: 0.97 });

      const names = {};
      for (const u of meta.users) names[String(u.pk)] = u.full_name ? `${u.full_name} (@${u.username})` : `@${u.username}`;
      const nameOf = (id) => names[String(id)] || (String(id) === meta.viewerId ? "You" : `user ${id}`);

      const messages = [...seen.values()]
        .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
        .map((i) => normalize(i, nameOf));

      const doc = {
        exported_at: new Date().toISOString(),
        range: RANGE_LABELS[range],
        conversation: {
          id: threadId,
          title: meta.title,
          participants: [
            { name: "You", username: null },
            ...meta.users.map((u) => ({ name: u.full_name || u.username, username: u.username })),
          ],
        },
        message_count: messages.length,
        messages,
      };

      const d = new Date();
      const base = `instagram-dm_${slug(meta.title)}_${RANGE_LABELS[range].replace(/\s+/g, "-")}_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const saved = [];

      if (format === "json" || format === "both") {
        setState({ message: "Saving JSON file…" });
        await saveFile(`${base}.json`, JSON.stringify(doc, null, 2), "application/json");
        saved.push(`${base}.json`);
      }
      if (format === "text" || format === "both") {
        setState({ message: "Saving text file…" });
        await saveFile(`${base}.txt`, toText(doc), "text/plain");
        saved.push(`${base}.txt`);
      }

      setState({
        status: "done", percent: 1,
        message: messages.length ? `Done. Saved ${messages.length.toLocaleString()} messages.` : "Done, but no messages were found in that range.",
        detail: `Saved to your Downloads folder: ${saved.join(", ")}`,
      });
    } catch (err) {
      if (err.status === 404) return runDomExport({ range, format, threadId, startedAt, cutoff });
      if (err.message === "__cancelled__") {
        setState({ status: "cancelled", percent: null, message: "Export cancelled.", detail: "Nothing was saved." });
      } else {
        setState({ status: "error", percent: null, message: "Export failed.", detail: err.message });
      }
    }
  }

  // ---------- Fallback: read the conversation from the page itself ----------
  const MONTHS = {
    jan: 0, january: 0, "január": 0, feb: 1, february: 1, "február": 1, mar: 2, march: 2, "márc": 2, "március": 2,
    apr: 3, april: 3, "ápr": 3, "április": 3, may: 4, "máj": 4, "május": 4, jun: 5, june: 5, "jún": 5, "június": 5,
    jul: 6, july: 6, "júl": 6, "július": 6, aug: 7, august: 7, augusztus: 7, sep: 8, sept: 8, szept: 8, september: 8, szeptember: 8,
    oct: 9, october: 9, okt: 9, "október": 9, nov: 10, november: 10, dec: 11, december: 11,
  };
  const WEEKDAYS = {
    sun: 0, sunday: 0, vas: 0, "vasárnap": 0, mon: 1, monday: 1, "hét": 1, "hétfő": 1, tue: 2, tues: 2, tuesday: 2, kedd: 2,
    wed: 3, wednesday: 3, szer: 3, szerda: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, "csüt": 4, "csütörtök": 4,
    fri: 5, friday: 5, "pén": 5, "péntek": 5, sat: 6, saturday: 6, szo: 6, szombat: 6,
  };

  // Turns a date header such as "Dec 12, 2026, 8:41 PM", "Yesterday 21:10" or "Mon 09:12" into ms, or null.
  function parseTimeLabel(label) {
    const l = label.replace(/[\u202f\u00a0]/g, " ").trim();
    const tm = l.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])\.?m\.?/i) || l.match(/(\d{1,2}):(\d{2})(?::\d{2})?()/);
    if (!tm) return null;
    let h = +tm[1];
    const mi = +tm[2];
    const ap = (tm[3] || "").toLowerCase();
    if (ap === "p" && h < 12) h += 12;
    if (ap === "a" && h === 12) h = 0;
    const tokens = l.replace(tm[0], " ").toLowerCase().split(/[\s,.·•\-/]+/).filter(Boolean);
    let year = null, month = null, day = null, weekday = null, rel = null, hu = "";
    for (const t of tokens) {
      if (t === "de" || t === "délelőtt") { hu = "a"; continue; }
      if (t === "du" || t === "délután") { hu = "p"; continue; }
      if (/^\d{4}$/.test(t)) year = +t;
      else if (/^\d{1,2}$/.test(t)) day = +t;
      else if (t in MONTHS) month = MONTHS[t];
      else if (t === "today" || t === "ma") rel = 0;
      else if (t === "yesterday" || t === "tegnap") rel = -1;
      else if (t in WEEKDAYS) weekday = WEEKDAYS[t];
      else if (!["at", "um", "om", "à"].includes(t)) return null;
    }
    if (!ap && hu === "p" && h < 12) h += 12;
    if (!ap && hu === "a" && h === 12) h = 0;
    const now = new Date();
    let d;
    if (rel !== null) d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + rel);
    else if (month !== null && day !== null) {
      const y = year ?? now.getFullYear();
      d = new Date(y, month, day);
      if (year === null && d > now) d = new Date(y - 1, month, day);
    } else if (weekday !== null) {
      d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      d.setDate(d.getDate() - ((d.getDay() - weekday + 7) % 7));
      d.setHours(h, mi, 0, 0);
      if (d > now) d.setDate(d.getDate() - 7);
    } else if (tokens.length === 0) d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    else return null;
    d.setHours(h, mi, 0, 0);
    return d.getTime();
  }

  function pageDiag() {
    const roles = {};
    document.querySelectorAll("[role]").forEach((e) => { const r = e.getAttribute("role"); roles[r] = (roles[r] || 0) + 1; });
    const top = Object.entries(roles).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([r, n]) => `${r}:${n}`).join(" ");
    return `url ${location.pathname.replace(/\d{6,}/g, "#")}; dir=auto ${document.querySelectorAll('[dir="auto"]').length}; imgs ${document.querySelectorAll("img").length}; main ${!!document.querySelector('[role="main"]')}; roles [${top}]`;
  }

  // The big scrolling area that holds the open conversation.
  function findPane() {
    const root = document.querySelector('[role="main"]') || document.body;
    let best = null, bestScore = 0;
    for (const el of root.querySelectorAll("div, section, main")) {
      if (el.clientHeight < 200 || el.scrollHeight <= el.clientHeight + 20) continue;
      if (!/(auto|scroll)/.test(getComputedStyle(el).overflowY)) continue;
      if (!el.querySelector('[dir="auto"]')) continue;
      const score = el.clientWidth * el.clientHeight;
      if (score > bestScore) { best = el; bestScore = score; }
    }
    return best;
  }

  function guessTitle(pane) {
    const h = document.querySelector('[role="main"] h1, [role="main"] h2, main h1, main h2');
    if (h && h.innerText.trim()) return h.innerText.trim().split("\n")[0];
    if (pane) {
      for (const img of pane.querySelectorAll("img[alt]")) {
        const m = (img.alt || "").match(/^(.*?)(?:['’]s)?\s+(?:profile picture|profilkép\w*)$/i);
        if (m) return m[1];
      }
    }
    return null;
  }

  function domTitle() {
    try { return guessTitle(findPane()); } catch (_) { return null; }
  }

  const STATUS_RE = /^(seen|sent|delivered|active|látta|elküldve|kézbesítve)/i;

  // Reads text, media and date headers inside the pane, top to bottom.
  function readUnits(pane, title, dbg) {
    const pr = pane.getBoundingClientRect();
    const all = [...pane.querySelectorAll('[dir="auto"]')];
    const outer = new Set(all.filter((e) => !all.some((o) => o !== e && o.contains(e))));
    const items = [];
    let label = null, ts = null, lastOther = null, oldestTs = null, oldestLabel = null, reply = null, replyStage = 0;

    const mine = (r) => pr.right - r.right < r.left - pr.left;
    const stamp = () => ({ timestamp: ts ? new Date(ts).toISOString() : null, time_label: label });

    for (const el of pane.querySelectorAll('[dir="auto"], img, video, audio, span, div, time')) {
      const tag = el.tagName;

      if (tag === "IMG") {
        const m = (el.alt || "").match(/^(.*?)(?:['’]s)?\s+(?:profile picture|profilkép\w*)$/i);
        if (m) { lastOther = m[1]; continue; }
        const r = el.getBoundingClientRect();
        if (r.width < 60 || el.closest('[dir="auto"]')) continue;
        const sender = mine(r) ? "You" : lastOther;
        items.push({ sender, type: "media", text: null, attachments: [{ kind: "photo", url: el.src && !el.src.startsWith("data:") ? el.src : null }], ...stamp() });
        continue;
      }
      if (tag === "VIDEO" || tag === "AUDIO") {
        const r = el.getBoundingClientRect();
        const sender = mine(r) ? "You" : lastOther;
        const url = el.src && !el.src.startsWith("blob:") ? el.src : null;
        items.push({ sender, type: "media", text: null, attachments: [{ kind: tag === "VIDEO" ? "video" : "voice message", url }], ...stamp() });
        continue;
      }

      if (!el.matches('[dir="auto"]')) {
        // date headers are not always marked dir="auto": accept short leaf elements that parse as a date
        if (el.children.length || el.closest('[dir="auto"]')) continue;
        const ht = (el.textContent || "").trim();
        if (!ht || ht.length > 40) continue;
        const hts = parseTimeLabel(ht);
        if (hts === null) { if (dbg && dbg.size < 15 && /\d/.test(ht)) dbg.add(ht); continue; }
        label = ht; ts = hts;
        if (oldestTs === null || hts < oldestTs) { oldestTs = hts; oldestLabel = ht; }
        continue;
      }
      if (!outer.has(el)) continue;
      const text = (el.innerText || el.textContent || "").trim();
      if (!text) continue;

      if (text.length <= 40) {
        const t = parseTimeLabel(text);
        if (t !== null) {
          label = text; ts = t;
          if (oldestTs === null || t < oldestTs) { oldestTs = t; oldestLabel = text; }
          continue;
        }
        if (dbg && dbg.size < 15 && /\d/.test(text)) dbg.add(text);
      }
      if (text.length <= 30 && STATUS_RE.test(text)) continue;

      if (replyStage === 0 && text.length < 80 && /(replied to|replying to|válaszolt)/i.test(text)) { reply = { header: text }; replyStage = 1; continue; }
      if (replyStage === 1) { reply.text = text; replyStage = 2; continue; }

      const r = el.getBoundingClientRect();
      const msg = { sender: mine(r) ? "You" : lastOther, type: "text", text, ...stamp() };
      if (replyStage === 2) { msg.reply_to = reply; reply = null; replyStage = 0; }
      items.push(msg);
    }
    return { items, oldestTs, oldestLabel };
  }

  // Instagram only keeps a few messages in the page at once, so each reading is a small
  // window. These helpers stitch overlapping windows into one chronological list.
  const keyOf = (m) =>
    `${m.sender === "You" ? "Y" : "O"}|${m.text || ""}|${(m.attachments || []).map((a) => a.kind + (a.url || "").split("?")[0].slice(-30)).join(",")}`;

  // Longest run of identical consecutive keys between a snapshot (sk) and a slice of the accumulated list (ak).
  function bestRun(sk, ak, offset) {
    let best = { L: 0, i: 0, j: 0 };
    let prev = new Array(ak.length + 1).fill(0);
    for (let i = 1; i <= sk.length; i++) {
      const cur = new Array(ak.length + 1).fill(0);
      for (let j = 1; j <= ak.length; j++) {
        if (sk[i - 1] === ak[j - 1]) {
          cur[j] = prev[j - 1] + 1;
          if (cur[j] > best.L) best = { L: cur[j], i: i - cur[j], j: j - cur[j] + offset };
        }
      }
      prev = cur;
    }
    return best;
  }

  function mergeSnapshot(acc, snap, force) {
    if (!snap.length) return { status: "ok", added: 0 };
    if (!acc.length) { acc.push(...snap); return { status: "ok", added: snap.length }; }

    const fill = (dst, src) => {
      if (!dst.timestamp && src.timestamp) { dst.timestamp = src.timestamp; dst.time_label = src.time_label; }
      if (!dst.sender && src.sender) dst.sender = src.sender;
    };
    const W = 80;
    const sk = snap.map(keyOf);
    const need = Math.min(2, snap.length, acc.length);
    const head = bestRun(sk, acc.slice(0, W).map(keyOf), 0);
    const tailStart = Math.max(0, acc.length - W);
    const tail = bestRun(sk, acc.slice(tailStart).map(keyOf), tailStart);

    const headOk = head.L >= need && (head.j <= 4 || head.L === snap.length);
    const tailOk = tail.L >= need && (tail.j + tail.L >= acc.length - 4 || tail.L === snap.length);

    if (headOk && (!tailOk || head.L >= tail.L)) {
      for (let t = 0; t < head.L; t++) fill(acc[head.j + t], snap[head.i + t]);
      if (head.L === snap.length) return { status: "ok", added: 0 };
      const fresh = snap.slice(0, head.i);
      acc.splice(0, head.j, ...fresh); // small head mismatches are half-rendered copies: replace them
      return { status: "ok", added: Math.max(0, fresh.length - head.j) };
    }
    if (tailOk) {
      for (let t = 0; t < tail.L; t++) fill(acc[tail.j + t], snap[tail.i + t]);
      if (tail.L === snap.length) return { status: "ok", added: 0 };
      const fresh = snap.slice(tail.i + tail.L);
      const end = tail.j + tail.L;
      acc.splice(end, acc.length - end, ...fresh);
      return { status: "ok", added: fresh.length };
    }

    const all = new Set(acc.map(keyOf));
    if (sk.every((k) => all.has(k))) return { status: "ok", added: 0 };

    if (force) {
      snap[snap.length - 1].gap_after = true;
      acc.unshift(...snap);
      return { status: "ok", added: snap.length, gap: true };
    }
    return { status: "nooverlap", added: 0 };
  }

  async function saveDoc(doc, title, range, format) {
    const d = new Date();
    const base = `instagram-dm_${slug(title)}_${RANGE_LABELS[range].replace(/\s+/g, "-")}_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const saved = [];
    if (format === "json" || format === "both") {
      setState({ message: "Saving JSON file…" });
      await saveFile(`${base}.json`, JSON.stringify(doc, null, 2), "application/json");
      saved.push(`${base}.json`);
    }
    if (format === "text" || format === "both") {
      setState({ message: "Saving text file…" });
      await saveFile(`${base}.txt`, toText(doc), "text/plain");
      saved.push(`${base}.txt`);
    }
    return saved;
  }

  async function runDomExport({ range, format, threadId, startedAt, cutoff }) {
    try {
      setState({
        status: "running", percent: null, pages: 0, messages: 0,
        message: "Reading the open conversation…",
        detail: "Instagram's web API isn't available for this chat, so the messages on the page are being read instead.",
      });
      const pane = findPane();
      if (!pane) {
        throw new Error(`Couldn't find the message list. Keep the conversation open and visible, then try again. [Diagnostics: ${pageDiag()}]`);
      }
      const title = guessTitle(pane) || null;

      const acc = [];
      const dbg = new Set();
      let oldestTs = null, oldestLabel = null, gaps = 0, steps = 0, noDates = false;
      const take = () => {
        const s = readUnits(pane, title, dbg);
        if (s.oldestTs !== null && (oldestTs === null || s.oldestTs < oldestTs)) { oldestTs = s.oldestTs; oldestLabel = s.oldestLabel; }
        return s.items;
      };

      // Start at the newest messages. A huge value clamps to the bottom in both normal and reversed layouts.
      pane.scrollTop = 1e9;
      await sleep(1000);
      mergeSnapshot(acc, take(), true);

      let factor = 0.5, idle = 0, stale = 0;
      for (let step = 1; step < 30000; step++) {
        if (cancelRequested) throw new Error("__cancelled__");
        steps = step;
        const before = pane.scrollTop;
        // subtracting moves up in both normal and reversed layouts
        pane.scrollTop = before - Math.max(120, pane.clientHeight * factor);
        await sleep(650);
        const moved = Math.abs(pane.scrollTop - before);
        const res = mergeSnapshot(acc, take(), factor <= 0.15);

        if (res.status === "nooverlap") {
          // scrolled past the loaded window: go back and use smaller steps
          factor = Math.max(0.15, factor / 2);
          pane.scrollTop = before;
          await sleep(500);
          continue;
        }
        if (res.gap) gaps++;

        if (res.added > 0) { idle = 0; stale = 0; }
        else if (moved < 2) { idle++; }   // can't scroll further: waiting for older messages to load
        else { stale++; }

        let percent = null;
        if (cutoff && oldestTs !== null) percent = Math.min(0.95, Math.max(0, (startedAt - oldestTs) / (startedAt - cutoff)));
        setState({
          percent, messages: acc.length, pages: step,
          message: "Loading older messages…",
          detail: `${acc.length.toLocaleString()} messages collected` + (oldestLabel ? `, back to ${oldestLabel}` : ""),
        });

        if (cutoff && oldestTs !== null && oldestTs < cutoff) break;
        if (cutoff && oldestTs === null && step >= 80) { noDates = true; break; } // date headers unreadable
        if (idle >= 7) break;      // reached the start of the conversation
        if (stale >= 60) break;    // safety net
      }

      pane.scrollTop = 1e9; // return to the newest messages

      if (!acc.length) {
        throw new Error(`No messages could be read from the page. [Diagnostics: ${pageDiag()}; pane ${pane.clientWidth}x${pane.clientHeight}]`);
      }

      // fill in names the page didn't show on every bubble
      const counts = {};
      acc.forEach((m) => { if (m.sender && m.sender !== "You") counts[m.sender] = (counts[m.sender] || 0) + 1; });
      const common = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
      const otherName = title || (common && common[0]) || "Them";
      acc.forEach((m) => { if (!m.sender) m.sender = otherName; });

      let messages = acc;
      const parsedAny = oldestTs !== null;
      // only filter by date when dates could actually be read; never drop messages just because they have no date
      if (cutoff && parsedAny) messages = messages.filter((m) => !m.timestamp || new Date(m.timestamp).getTime() >= cutoff);

      const convTitle = title || otherName;
      const people = [...new Set(messages.map((m) => m.sender))].map((n) => ({ name: n, username: null }));
      const doc = {
        exported_at: new Date().toISOString(),
        range: RANGE_LABELS[range],
        source: "page",
        note: "Read from the conversation on screen. Each message uses the time of the nearest date header above it, so it is approximate." + (gaps ? ` ${gaps} possible gap(s) where messages may be missing.` : ""),
        conversation: { id: threadId, title: convTitle, participants: people },
        message_count: messages.length,
        messages,
        debug: { steps, gaps, dates_recognised: parsedAny, unrecognised_date_like_text: [...dbg] },
      };
      const saved = await saveDoc(doc, convTitle, range, format);
      setState({
        status: "done", percent: 1,
        message: messages.length ? `Done. Saved ${messages.length.toLocaleString()} messages.` : "Done, but no messages were found in that range.",
        detail:
          `Saved to your Downloads folder: ${saved.join(", ")}` +
          (!parsedAny && cutoff ? ". Dates weren't recognised, so the time range couldn't be applied and only the messages reached so far were saved." : "") +
          (gaps ? `. ${gaps} possible gap(s) in the history.` : ""),
      });
    } catch (err) {
      if (err.message === "__cancelled__") setState({ status: "cancelled", percent: null, message: "Export cancelled.", detail: "Nothing was saved." });
      else setState({ status: "error", percent: null, message: "Export failed.", detail: err.message });
    }
  }

  // ---------- Messages from the popup ----------
  browser.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;
    switch (msg.type) {
      case "getContext":
        return Promise.resolve({ threadId: getThreadId(), state });
      case "getInfo":
        return getInfo(getThreadId());
      case "startExport":
        if (state.status === "running") return Promise.resolve({ ok: false });
        runExport(msg);
        return Promise.resolve({ ok: true });
      case "cancel":
        cancelRequested = true;
        return Promise.resolve({ ok: true });
    }
  });
})();
