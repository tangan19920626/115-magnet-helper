/**
 * 115 磁力分析助手 - 后台 Service Worker
 *
 * 职责：
 *  1. 自动获取并缓存 115.com 的 Cookie（cookie 变化时自动刷新缓存）
 *  2. 转存磁力链接：GET ct=offline&ac=space 取 sign/time/uid → POST add_task_url
 *  3. 转存同时处理页面图片：
 *     - 内容脚本在页面上下文获取字节（同源自动带 Referer/Cookie）
 *     - 后台用 data: URL + saveAs:false 以原始文件名保存到本地（下载时先不重命名；
 *       若浏览器开启“下载前询问保存位置”，保存框由该设置决定，扩展 API 无法绕过）
 *     - 通过 chrome.cookies 读取图片域名 Cookie，与页面 Referer 一起经
 *       declarativeNetRequest 修改请求头，兜底获取被防盗链拦截的图片
 *  4. 转存成功后记住任务凭证（add_task_url 响应的 infohash / name）；
 *     用 task_lists（stat=12 下载中 → stat=11 已完成）按 url 轮询任务状态（30 秒超时），
 *     拿到任务的 delete_file_id（作为文件的 id）
 *  5. 根据 delete_file_id 在「云下载」目录定位下载产物：目录 → 重命名其中最大文件；
 *     文件 → 直接重命名；图片已上传到云下载目录并重命名，不再移动
 */
"use strict";

const COOKIE_TTL = 60 * 1000;       // Cookie 缓存有效期：60 秒
let cookieHeader = null;            // 缓存的 Cookie 字符串
let cookieFetchedAt = 0;            // 缓存时间戳

const LOG_KEY = "m115Log";          // 工作日志持久化 key
const LOG_MAX = 500;                // 日志最大条数（超出丢弃最旧）
const batchNotifyTabs = new Map();  // 桌面通知 id → 标签页 id（点击通知时聚焦该标签页）

const COMPLETE_TIMEOUT = 30 * 1000; // 检测云下载目录新增条目的轮询超时：30 秒（超时视为下载失败）
const POLL_INTERVAL = 2000;         // 轮询间隔：2 秒

/* ================= 请求头注入（declarativeNetRequest） =================
 * javbus / javdb 等站点的图片 CDN 会校验 Referer 请求头，部分还要求本站 Cookie
 * （登录态 / 会话 / Cloudflare 等），无 Cookie 的请求直接返回 403。
 * 扩展 SW 的 fetch 无法通过 referrer 选项携带来源（会被忽略）、无法直接设置
 * Cookie 头，且 chrome.webRequest 拦截不到扩展自身发起的请求（会导致注入无效、
 * 请求仍 403），因此改用 declarativeNetRequest 的 modifyHeaders 规则——
 * 它在网络层对包括扩展请求在内的所有请求生效（需要 declarativeNetRequest 权限
 * 与 <all_urls> 主机权限）。图片请求前临时注册规则、请求后移除。
 * 同时按 wget 的行为移除 Origin 头（浏览器跨域 fetch 会带
 * Origin: chrome-extension://…，部分站点会因此拒绝）。
 */
let ruleIdCounter = 11500;
const activeRuleIds = new Set();

function hostOf(url) {
  try {
    return new URL(String(url || "")).hostname;
  } catch (e) {
    return "";
  }
}

/** 为指定图片请求注册 DNR 头修改：设置 Referer（与 Cookie），可选移除 Origin */
async function dnrInjectHeaders(imageUrl, referer, cookieHeader, removeOrigin) {
  const host = hostOf(imageUrl);
  if (!host) return null;
  const requestHeaders = [];
  if (referer) requestHeaders.push({ header: "referer", operation: "set", value: String(referer) });
  if (cookieHeader) requestHeaders.push({ header: "cookie", operation: "set", value: String(cookieHeader) });
  if (removeOrigin) requestHeaders.push({ header: "origin", operation: "remove" });
  if (!requestHeaders.length) return null;
  const id = ++ruleIdCounter;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [
        {
          id,
          priority: 1,
          action: { type: "modifyHeaders", requestHeaders },
          condition: {
            requestDomains: [host],
            // 只匹配 fetch 请求（xmlhttprequest/other），
            // 绝不影响页面 <img> 等图片加载——避免残留规则干扰 CDN 图片请求
            resourceTypes: ["xmlhttprequest", "other"],
          },
        },
      ],
    });
    activeRuleIds.add(id);
    return id;
  } catch (e) {
    console.error("[115磁力助手] DNR 注入失败：", e);
    return null;
  }
}

async function dnrRemoveHeaders(id) {
  if (!id || !activeRuleIds.has(id)) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] });
  } catch (e) {
    /* ignore */
  }
  activeRuleIds.delete(id);
}

/* ================= Cookie ================= */

function domainIs115(domain) {
  const d = String(domain || "").toLowerCase().replace(/^\./, "");
  return d === "115.com" || d.endsWith(".115.com");
}

function getAllCookies(details) {
  return new Promise((resolve, reject) => {
    chrome.cookies.getAll(details, (cookies) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(cookies || []);
    });
  });
}

async function fetch115Cookies() {
  const cookies = await getAllCookies({ domain: "115.com" });
  return cookies.map((c) => c.name + "=" + c.value).join("; ");
}

async function get115CookieHeader(force) {
  const now = Date.now();
  if (!force && cookieHeader && now - cookieFetchedAt < COOKIE_TTL) return cookieHeader;
  try {
    const header = await fetch115Cookies();
    if (header) {
      cookieHeader = header;
      cookieFetchedAt = now;
    }
  } catch (e) {
    console.error("[115磁力助手] 获取 Cookie 失败：", e);
  }
  return cookieHeader;
}

chrome.cookies.onChanged.addListener((changeInfo) => {
  const cookie = changeInfo && changeInfo.cookie;
  if (cookie && domainIs115(cookie.domain)) {
    cookieHeader = null;
    cookieFetchedAt = 0;
  }
});

/** 从 Cookie 字符串中提取 UID */
function uidFromCookie(header) {
  const m = String(header || "").match(/(?:^|;\s*)UID=([^;]+)/);
  return m ? m[1] : "";
}

/** 合并图片域名与页面域名的 Cookie（去重），拼成 "name=value; ..." 请求头格式（含 HttpOnly） */
async function getCookiesHeaderForFetch(imageUrl, pageUrl) {
  const seen = new Map();
  const add = async (url) => {
    if (!url) return;
    try {
      const cookies = await getAllCookies({ url: String(url) });
      for (const c of cookies || []) {
        if (!seen.has(c.name)) seen.set(c.name, c.value);
      }
    } catch (e) {
      /* ignore */
    }
  };
  await add(imageUrl);
  await add(pageUrl);
  return [...seen.entries()].map(([k, v]) => k + "=" + v).join("; ");
}

/* ================= 工作日志 ================= */

function getLog() {
  return new Promise((resolve) => {
    chrome.storage.local.get(LOG_KEY, (o) => {
      resolve(Array.isArray(o[LOG_KEY]) ? o[LOG_KEY] : []);
    });
  });
}

// 日志写入队列：appendLog 是「读 storage → push → 写回」，并发调用会互相覆盖导致日志丢失；
// 这里串行化所有写入（时间戳仍在调用时记录，顺序保持事件发生顺序）。
let logWriteChain = Promise.resolve();

/** 追加一条日志：level 为 "info" / "ok" / "error" */
function appendLog(level, msg) {
  const entry = { t: Date.now(), level, msg: String(msg) };
  logWriteChain = logWriteChain
    .catch(() => {})
    .then(async () => {
      try {
        const log = await getLog();
        log.push(entry);
        if (log.length > LOG_MAX) log.splice(0, log.length - LOG_MAX);
        await new Promise((res) => chrome.storage.local.set({ [LOG_KEY]: log }, () => res()));
      } catch (e) {
        /* 日志失败不影响主流程 */
      }
    });
  return logWriteChain;
}

async function clearLog() {
  try {
    await logWriteChain;
  } catch (e) {
    /* ignore */
  }
  await new Promise((res) => chrome.storage.local.remove(LOG_KEY, () => res()));
}

/* ================= 通用请求 ================= */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Uint8Array → base64（用于缓存图片字节 / 构造 data: URL） */
function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** base64 → Uint8Array */
function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * 带 115 Cookie 的 JSON 请求
 * 抛错即失败；成功返回解析后的 JSON
 */
async function requestJson(url, options = {}) {
  const cookie = await get115CookieHeader(false);
  const headers = {
    "Accept": "application/json, text/javascript, */*; q=0.01",
    "Referer": "https://115.com/",
    "X-Requested-With": "XMLHttpRequest",
    ...(options.headers || {}),
  };
  if (cookie) headers["Cookie"] = cookie;

  let resp;
  try {
    resp = await fetch(url, { ...options, headers, credentials: "include" });
  } catch (e) {
    throw new Error("网络请求失败：" + (e && e.message ? e.message : e));
  }
  const text = await resp.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error("接口返回非 JSON（HTTP " + resp.status + "）：" + text.slice(0, 200));
  }
  return json;
}

/* ================= 转存 ================= */

/** 获取 115 离线下载签名（sign/time）与 uid */
async function getLixianAuth() {
  const json = await requestJson("https://115.com/?ct=offline&ac=space");
  if (!json || json.state === false) {
    throw new Error("获取115离线签名失败：" + ((json && json.error_msg) || "state=false"));
  }
  const uid = json.uid || uidFromCookie(await get115CookieHeader(false));
  return { uid: String(uid || ""), sign: json.sign || "", time: String(json.time || "") };
}

/**
 * 添加磁力离线任务
 * POST https://115.com/web/lixian/?ct=lixian&ac=add_task_url
 * 参数：uid / sign / time / url（sign、time 来自官方 space 接口，无需自己计算）
 * 返回：{ ok, state, error_msg, data? }，state 为 true/1 视为成功
 */
async function addTaskUrl(magnetUrl) {
  try {
    const auth = await getLixianAuth();
    if (!auth.uid) {
      return { ok: false, state: false, error_msg: "未获取到115用户UID（请确认已登录115.com）" };
    }
    const body = new URLSearchParams();
    body.append("uid", auth.uid);
    body.append("sign", auth.sign);
    body.append("time", auth.time);
    body.append("url", magnetUrl);

    const json = await requestJson("https://115.com/web/lixian/?ct=lixian&ac=add_task_url", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
      body: body.toString(),
    });

    const state = json && json.state;
    const success = state === true || state === 1 || state === "1" || state === "true";
    return {
      ok: success,
      state,
      error_msg: success ? "" : ((json && json.error_msg) || "未知错误"),
      data: json,
    };
  } catch (e) {
    return { ok: false, state: false, error_msg: e && e.message ? e.message : String(e) };
  }
}

/**
 * 解析 magnet 链接的 BTIH 作为 info_hash 兜底（40 位十六进制或 32 位 base32）
 */
function infohashFromMagnet(url) {
  const s = String(url || "");
  const m = s.match(/urn:btih:([0-9a-fA-F]{40})/i);
  if (m) return m[1].toLowerCase();
  const b = s.match(/urn:btih:([A-Z2-7]{32})/i);
  if (b) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = "";
    for (const ch of b[1].toUpperCase()) {
      const idx = alphabet.indexOf(ch);
      if (idx < 0) return "";
      bits += idx.toString(2).padStart(5, "0");
    }
    let hex = "";
    for (let i = 0; i + 4 <= bits.length; i += 4) {
      hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    }
    return hex.slice(0, 40);
  }
  return "";
}

/**
 * 删除离线下载任务（用户规范）
 * POST https://clouddownload.115.com/web/?ac=task_del
 * 参数：sign / time / uid（来自 getLixianAuth）、flag=0、hash[0]=<info_hash>
 */
async function deleteOfflineTask(infoHash) {
  try {
    if (!infoHash) return { ok: false, error_msg: "缺少 info_hash" };
    const auth = await getLixianAuth();
    if (!auth.uid) {
      return { ok: false, error_msg: "未获取到115用户UID（请确认已登录115.com）" };
    }
    const body = new URLSearchParams();
    body.append("sign", auth.sign);
    body.append("time", auth.time);
    body.append("uid", auth.uid);
    body.append("flag", "0");
    body.append("hash[0]", infoHash);
    const json = await requestJson("https://clouddownload.115.com/web/?ac=task_del", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
      body: body.toString(),
    });
    const state = json && json.state;
    const success = state === true || state === 1 || state === "1" || state === "true";
    return {
      ok: success,
      error_msg: success ? "" : ((json && json.error_msg) || (json && json.error) || "未知错误"),
      data: json,
    };
  } catch (e) {
    return { ok: false, error_msg: e && e.message ? e.message : String(e) };
  }
}

/* ================= 图片：保存到本地 + 上传到 115 ================= */

/**
 * 校验并编码图片字节（不再保存到本地，仅用于上传 115）
 * 返回 { ok, bytes: base64, size }
 */
async function prepareImageBytes(filename, bytes) {
  try {
    if (!bytes || !bytes.length) return { ok: false, error: "图片内容为空" };
    const b64 = bytesToBase64(bytes);
    return { ok: true, bytes: b64, size: bytes.length };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

/** 是否需要对图片请求注入 Referer/Cookie：仅 javbus（含 javbus+数字 镜像域名）需要 */
function shouldInjectHeaders(referer) {
  const host = hostOf(referer || "");
  return /(^|\.)javbus\d*\.com$/i.test(host);
}

/**
 * 后台兜底获取图片（内容脚本取不到字节时使用）：
 * 1) javbus：合并图片域名与页面域名的 Cookie，与页面 Referer 一起通过 declarativeNetRequest
 *    修改请求头（并移除 Origin）再 fetch（按域名匹配，重定向后依然生效）；
 *    javdb：不加 Referer、不注入任何头，直接 fetch（用户规范）
 * 2) 校验 Content-Type 确实是图片（避免把 HTML 错误页当图片）
 * 3) 交给 prepareImageBytes 编码字节（base64）供上传使用
 * 4) 偶发网络失败（Failed to fetch）时自动重试：最多 3 次（延迟 1s/2s），
 *    javbus 最后一次去掉注入改为直连兜底
 */
async function prepareImageDownload(imageUrl, filename, referer) {
  const inject = shouldInjectHeaders(referer); // javbus 才注入；javdb 不注入
  const cookieHeader = inject ? await getCookiesHeaderForFetch(imageUrl, referer) : "";
  const MAX_ATTEMPTS = 3;
  let ruleId = null;
  let lastError = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // javbus：前两次带注入，最后一次直连；javdb：始终直连（不加任何头）
    const useInjection = inject && attempt < MAX_ATTEMPTS;
    if (useInjection && !ruleId) {
      ruleId = await dnrInjectHeaders(imageUrl, referer, cookieHeader, true);
    }
    if (!useInjection && ruleId) {
      await dnrRemoveHeaders(ruleId);
      ruleId = null;
    }
    await appendLog(
      "info",
      "后台兜底获取图片（第 " + attempt + "/" + MAX_ATTEMPTS + " 次，注入=" + (useInjection && ruleId ? "是" : "否") + "）：url=" +
        imageUrl + "，Referer=" + (referer || "无") +
        "，Cookie条数=" + (cookieHeader ? cookieHeader.split("; ").length : 0)
    );
    try {
      // 有显式 Cookie 头且使用注入时用 credentials: "omit"，避免浏览器重复附加一份
      const resp = await fetch(imageUrl, {
        credentials: cookieHeader && useInjection ? "omit" : "include",
      });
      await appendLog(resp.ok ? "ok" : "error", "后台兜底图片响应（第 " + attempt + " 次）：HTTP " + resp.status);
      if (!resp.ok) {
        lastError = "图片获取失败（HTTP " + resp.status + "）";
        if (attempt < MAX_ATTEMPTS) {
          await sleep(1000 * attempt);
          continue;
        }
        break;
      }
      const ct = resp.headers.get("content-type") || "";
      if (ct && !/^image\//i.test(ct)) {
        return { ok: false, error: "目标地址返回的不是图片（" + ct + "）" };
      }
      const blob = await resp.blob();
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (!bytes.length) return { ok: false, error: "图片内容为空" };
      return await prepareImageBytes(filename, bytes);
    } catch (e) {
      lastError = e && e.message ? e.message : String(e);
      await appendLog("error", "后台兜底图片请求异常（第 " + attempt + " 次）：" + lastError);
      if (attempt < MAX_ATTEMPTS) {
        await sleep(1000 * attempt);
        continue;
      }
      break;
    }
  }
  if (ruleId) await dnrRemoveHeaders(ruleId);
  return { ok: false, error: lastError || "图片获取失败" };
}

/**
 * 将图片上传到 115 指定目录（用户规范）
 * 1) POST https://uplb.115.com/3.0/sampleinitupload.php
 *    参数：filename / filesize / target（U_1_<目录cid>），响应返回 OSS 上传字段
 * 2) 将文件字节连同 OSS 字段 multipart POST 到返回的 host，即完成上传
 */
async function uploadImageTo115(dirCid, filename, bytesBase64) {
  try {
    const name = filename || "image.jpg";
    let bytes;
    try {
      bytes = base64ToBytes(bytesBase64);
    } catch (e) {
      throw new Error("图片数据解码失败");
    }
    if (!bytes.length) throw new Error("图片数据为空");

    // 1) 初始化上传
    const initBody = new URLSearchParams();
    initBody.append("filename", name);
    initBody.append("filesize", String(bytes.length));
    initBody.append("target", "U_1_" + dirCid);
    const initJson = await requestJson("https://uplb.115.com/3.0/sampleinitupload.php", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
      body: initBody.toString(),
    });
    if (!initJson || !initJson.host) {
      throw new Error("上传初始化失败：" + JSON.stringify(initJson || {}).slice(0, 200));
    }

    // 2) 上传文件字节到 OSS host
    const form = new FormData();
    form.append("name", name);
    form.append("key", initJson.object);
    form.append("policy", initJson.policy);
    form.append("OSSAccessKeyId", initJson.accessid);
    form.append("success_action_status", "200");
    form.append("callback", initJson.callback);
    form.append("signature", initJson.signature);
    form.append("file", new Blob([bytes]), name);
    const upResp = await fetch(initJson.host, { method: "POST", body: form });
    const upText = await upResp.text();
    if (!upResp.ok) {
      throw new Error("文件上传失败（HTTP " + upResp.status + "）：" + upText.slice(0, 200));
    }
    // 上传响应里可能带文件 id / 文件名，取出用于后续重命名（避免列表查询延迟导致找不到）
    const upInfo = extractUploadInfo(upText);
    return { ok: true, name, fileId: upInfo.fileId, fileName: upInfo.fileName, response: String(upText || "").slice(0, 300) };
  } catch (e) {
    return { ok: false, error_msg: e && e.message ? e.message : String(e) };
  }
}

/** 从上传回调响应中尽量提取文件 id / 文件名（兼容 JSON 与键值片段） */
function extractUploadInfo(text) {
  const info = { fileId: "", fileName: "" };
  const s = String(text || "").trim();
  if (!s) return info;
  try {
    const j = JSON.parse(s);
    const visit = (o, depth) => {
      if (!o || typeof o !== "object" || depth > 4) return;
      for (const [k, v] of Object.entries(o)) {
        if (v && typeof v === "object") {
          visit(v, depth + 1);
        } else if (typeof v === "string" || typeof v === "number") {
          const key = k.toLowerCase();
          if (!info.fileId && (key === "file_id" || key === "fid")) info.fileId = String(v);
          if (!info.fileName && (key === "file_name" || key === "filename" || key === "name")) {
            info.fileName = String(v);
          }
        }
      }
    };
    visit(j, 0);
    if (!info.fileId) {
      const m = s.match(/"(?:file_id|fid)"\s*:\s*"?([0-9A-Za-z_-]+)"?/i);
      if (m) info.fileId = m[1];
    }
  } catch (e) {
    // 非 JSON：尝试从文本片段中匹配 file_id / fid
    const m = s.match(/(?:file_id|fid)["'=:\s]+([0-9A-Za-z_-]{6,})/i);
    if (m) info.fileId = m[1];
  }
  return info;
}

/* ================= 文件列表 / 目录 / 重命名 ================= */

/**
 * 列出 115 目录下的文件与子目录
 * GET https://webapi.115.com/files?aid=1&cid=...&limit=1150
 * data 中：目录项 fid 为空/"0"（目录 ID 用 cid 字段）；文件项有 fid（文件 ID）与 s（大小，字节）
 */
async function listFiles(cid) {
  const q = new URLSearchParams({
    aid: "1",
    cid: String(cid || "0"),
    o: "user_ptime",
    asc: "0",
    offset: "0",
    show_dir: "1",
    limit: "1150",
    snap: "0",
    natsort: "0",
    record_open_time: "1",
    format: "json",
    fc_mix: "0",
  });
  const json = await requestJson("https://webapi.115.com/files?" + q.toString());
  if (!json || json.state === false) {
    throw new Error("文件列表获取失败：" + ((json && json.error_msg) || (json && json.error) || "state=false"));
  }
  const data = json.data || [];
  return data.map((f) => {
    const fid = String(f.fid || "");
    const cid2 = String(f.cid || "");
    // 用户规范：data 中对象有 uid 的是文件，没有 uid 的是目录
    const hasUid = f.uid !== undefined && f.uid !== null && f.uid !== "";
    const isDir = !hasUid;
    return {
      fid: isDir ? cid2 : fid,       // 目录用 cid 作为自身 id；文件用 fid
      cid: cid2,
      pid: String(f.pid || ""),      // 父目录 id（删除目录时作为 pid 参数）
      n: f.n || "",
      s: Number(f.s) || 0,
      isDir,
    };
  });
}

// “云下载”目录 cid 缓存（5 分钟）
let yunCid = null;
let yunCidAt = 0;
const YUN_CID_TTL = 5 * 60 * 1000;

async function getYunDownloadCid(force) {
  const now = Date.now();
  if (!force && yunCid && now - yunCidAt < YUN_CID_TTL) return yunCid;
  const items = await listFiles("0"); // 根目录
  const dir =
    items.find((it) => it.isDir && it.n === "云下载") ||
    items.find((it) => it.isDir && /云下载|离线下载|下载完成/.test(it.n));
  const cid = dir ? dir.fid : "0";
  yunCid = cid;
  yunCidAt = now;
  if (dir) await appendLog("info", "找到云下载目录：n=" + dir.n + "，cid=" + cid);
  else await appendLog("info", "未找到云下载目录，回退使用根目录（cid=0）");
  return cid;
}

/** 在目录中找到最大的文件（比较 data 中每个对象的 s 属性）；目录内无文件时进入子目录一层查找 */
async function findLargestFileInDir(dirId) {
  let items = [];
  try {
    items = await listFiles(dirId);
  } catch (e) {
    return null;
  }
  const files = items.filter((it) => !it.isDir && it.s > 0);
  if (files.length) return files.sort((a, b) => b.s - a.s)[0];

  for (const d of items.filter((it) => it.isDir)) {
    try {
      const sub = await listFiles(d.fid);
      const subFiles = sub.filter((it) => !it.isDir && it.s > 0);
      if (subFiles.length) return subFiles.sort((a, b) => b.s - a.s)[0];
    } catch (e) {
      /* 继续尝试下一个子目录 */
    }
  }
  return null;
}

/** 重命名文件：POST batch_rename，参数 files_new_name[<文件ID>] = 新名称 */
async function renameFile(fid, name) {
  const body = new URLSearchParams();
  body.append("files_new_name[" + fid + "]", name);
  const json = await requestJson("https://webapi.115.com/files/batch_rename", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body: body.toString(),
  });
  const state = json && json.state;
  const success = state === true || state === 1 || state === "1" || state === "true";
  return {
    ok: success,
    error_msg: success ? "" : ((json && json.error_msg) || (json && json.error) || "未知错误"),
    data: json,
  };
}

/** 清理文件名中的非法字符 */
function sanitizeFileName(name) {
  return (
    String(name || "")
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[. ]+|[. ]+$/g, "")
      .slice(0, 200) || "未命名"
  );
}

/**
 * 重命名时把原文件扩展名附到新名称上（用户规范）：
 * 115 的 batch_rename 会把名称中最后一个 "." 当成扩展名分隔符——
 * 标题本身带 "."（如 "SSIS-115 新人NO.1STYLE 香水じゅんAVデビュー"）且不带扩展名时，
 * 会被截断成 "." 之前的部分（即 "SSIS-115 新人NO"）。
 * 附上原扩展名后，最后一个 "." 才是真正的扩展名，标题中的 "." 得以保留。
 */
function withOriginalExtension(name, originalName) {
  let base = String(name || "").trim();
  const m = String(originalName || "").match(/(\.[^.\\/]+)$/);
  const ext = m ? m[1] : "";
  if (!ext) return base;
  if (base.toLowerCase().endsWith(ext.toLowerCase())) base = base.slice(0, -ext.length);
  return sanitizeFileName(base) + ext;
}

/**
 * 移动文件到指定目录
 * POST https://webapi.115.com/files/move
 * 参数：pid=<目标目录cid>，fid[0]=<文件id> ...
 */
async function moveFiles(pid, fileIds) {
  try {
    const body = new URLSearchParams();
    body.append("pid", String(pid));
    (fileIds || []).forEach((fid, i) => body.append("fid[" + i + "]", String(fid)));
    const json = await requestJson("https://webapi.115.com/files/move", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
      body: body.toString(),
    });
    const state = json && json.state;
    const success = state === true || state === 1 || state === "1" || state === "true";
    return {
      ok: success,
      error_msg: success ? "" : ((json && json.error_msg) || (json && json.error) || "未知错误"),
      data: json,
    };
  } catch (e) {
    return { ok: false, error_msg: e && e.message ? e.message : String(e) };
  }
}

/**
 * 删除文件/目录（移入回收站，用户规范）
 * POST https://webapi.115.com/rb/delete
 * 参数：pid=<该目录的父目录id>，fid[0]=<要删除的目录/文件id>，ignore_warn=1
 */
async function deleteFiles(pid, fileIds) {
  try {
    const body = new URLSearchParams();
    if (pid) body.append("pid", String(pid));
    (fileIds || []).forEach((fid, i) => body.append("fid[" + i + "]", String(fid)));
    body.append("ignore_warn", "1");
    const json = await requestJson("https://webapi.115.com/rb/delete", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
      body: body.toString(),
    });
    const state = json && json.state;
    const success = state === true || state === 1 || state === "1" || state === "true";
    return {
      ok: success,
      error_msg: success ? "" : ((json && json.error_msg) || (json && json.error) || "未知错误"),
      data: json,
    };
  } catch (e) {
    return { ok: false, error_msg: e && e.message ? e.message : String(e) };
  }
}

/**
 * 移除多条 115 文件/目录（用户规范）：按父目录 pid 分组调用 rb/delete。
 * items: [{ pid, fid }]，返回 { ok, removed, error_msg? }
 */
async function remove115Items(items) {
  const groups = new Map();
  for (const it of items || []) {
    const pid = String(it.pid || "");
    const fid = String(it.fid || "");
    if (!fid) continue;
    if (!groups.has(pid)) groups.set(pid, []);
    groups.get(pid).push(fid);
  }
  let ok = true;
  const errors = [];
  let removed = 0;
  for (const [pid, fids] of groups) {
    const r = await deleteFiles(pid, fids);
    if (r.ok) removed += fids.length;
    else {
      ok = false;
      errors.push(r.error_msg || "未知错误");
    }
  }
  return { ok, removed, error_msg: errors.join("；") };
}

/**
 * 图片上传成功后，把刚上传的图片重命名为页面标题（115 会保留原扩展名）。
 * 容错策略（上传成功后列表可能延迟/被改名导致找不到）：
 *  1) 上传响应带文件 id → 直接按 id 重命名；
 *  2) 轮询目录列表（最多 6 次），按「精确名称 → 忽略大小写 → 名称前缀（115 可能改名）→
 *     上传前不存在的新文件（beforeIds 比对）」逐级匹配；
 * 返回 { ok, name?, fid?, error_msg? }
 */
async function renameImageInDir(dirCid, originalName, pageTitle, opts) {
  opts = opts || {};
  try {
    if (!originalName) return { ok: false, error_msg: "图片原始文件名为空" };
    const extMatch = String(originalName).match(/(\.[^.\\/]+)$/);
    const baseName = String(originalName).replace(/\.[^.\\/]+$/, "");
    const buildBase = (n) => {
      // 附上原扩展名：避免 115 把标题里的 "." 当扩展名分隔符截断名称
      return withOriginalExtension(sanitizeFileName(pageTitle || "未命名"), n || originalName);
    };

    // 1) 上传响应带文件 id → 直接重命名（最可靠）
    if (opts.fileId) {
      const base = buildBase(originalName);
      const r = await renameFile(opts.fileId, base);
      if (r.ok) return { ok: true, name: base, fid: opts.fileId };
      // 失败（如 id 不可用）则继续走列表查找
    }

    // 2) 轮询目录列表（上传后 115 列表可能延迟）
    const MAX_TRY = 6;
    let uploaded = null;
    for (let attempt = 1; attempt <= MAX_TRY; attempt++) {
      let items = [];
      try {
        items = await listFiles(dirCid);
      } catch (e) {
        items = [];
      }
      // a) 精确名称
      uploaded = items.find((it) => !it.isDir && it.n === originalName);
      // b) 忽略大小写
      if (!uploaded) {
        uploaded = items.find(
          (it) => !it.isDir && String(it.n).toLowerCase() === String(originalName).toLowerCase()
        );
      }
      // c) 名称前缀相同（115 可能把重名文件改成 "xxx(1).jpg"）
      if (!uploaded && baseName) {
        uploaded = items.find(
          (it) => !it.isDir && String(it.n).toLowerCase().indexOf(baseName.toLowerCase()) === 0
        );
      }
      // d) 上传前不存在的新文件（最可靠兜底）
      if (!uploaded && opts.beforeIds && opts.beforeIds.size) {
        uploaded = items.find(
          (it) =>
            !it.isDir &&
            !opts.beforeIds.has(it.fid) &&
            (!extMatch || String(it.n).toLowerCase().endsWith(extMatch[1].toLowerCase()))
        );
      }
      if (uploaded) break;
      if (attempt < MAX_TRY) await sleep(attempt === 1 ? 800 : 1500);
    }
    if (!uploaded) {
      return {
        ok: false,
        error_msg: "未在目录中找到刚上传的图片「" + originalName + "」（列表已重试 " + MAX_TRY + " 次）",
      };
    }
    const base = buildBase(uploaded.n || originalName);
    const r = await renameFile(uploaded.fid, base);
    return r.ok ? { ok: true, name: base, fid: uploaded.fid } : { ok: false, error_msg: r.error_msg };
  } catch (e) {
    return { ok: false, error_msg: e && e.message ? e.message : String(e) };
  }
}

/** 重命名目录中最大的文件为标题 */
async function renameLargestFileInDir(dirId, pageTitle, magnetName, tabId, tagStr) {
  const largest = await findLargestFileInDir(dirId);
  if (!largest) {
    const msg = "未在目录中找到文件（目录ID：" + dirId + "）";
    await appendLog("error", tagStr + msg);
    notifyTab(tabId, { type: "jobUpdate", ok: false, text: msg });
    return { ok: false, error_msg: msg };
  }
  await appendLog(
    "info",
    tagStr + "目录中最大文件：" + largest.n + "（" + largest.s + " 字节，fid=" + largest.fid + "）"
  );
  const newName = withOriginalExtension(sanitizeFileName(pageTitle || magnetName || "未命名"), largest.n);
  let res;
  try {
    res = await renameFile(largest.fid, newName);
  } catch (e) {
    res = { ok: false, error_msg: e && e.message ? e.message : String(e) };
  }
  if (res.ok) {
    await appendLog("ok", tagStr + "重命名成功：" + largest.n + " → " + newName);
    notifyTab(tabId, { type: "jobUpdate", ok: true, text: "已将目录中最大文件重命名为：" + newName });
  } else {
    await appendLog("error", tagStr + "重命名失败：" + res.error_msg);
    notifyTab(tabId, { type: "jobUpdate", ok: false, text: "重命名失败：" + res.error_msg });
  }
  return { ...res, fid: largest.fid, n: largest.n, newName };
}

/* ================= 转存后的后台处理 ================= */

/** 通知内容脚本（tab 已关闭时静默失败） */
function notifyTab(tabId, payload) {
  if (!tabId) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, payload, () => resolve()); // lastError 忽略
    } catch (e) {
      resolve();
    }
  });
}

/**
 * 从 add_task_url 响应中提取任务凭证（用户规范第 1 点）：
 * infohash = 任务凭证；name = 下载文件的名称
 */
function extractTaskInfo(json) {
  try {
    const d = json && json.data;
    const t = (d && (d.tasks && d.tasks[0])) || (d && d.task) || null;
    const candidates = [t, d, json].filter((x) => x && typeof x === "object");
    let infohash = "";
    let name = "";
    for (const src of candidates) {
      if (!infohash && (src.infohash || src.info_hash)) infohash = String(src.infohash || src.info_hash);
      if (!name && src.name) name = String(src.name);
      if (infohash && name) break;
    }
    return { infohash, name };
  } catch (e) {
    return { infohash: "", name: "" };
  }
}

/**
 * 查询离线任务列表（用户规范第 2 点）
 * POST https://115.com/web/lixian/?ct=lixian&ac=task_lists
 * 参数：page=1&stat=12（下载中）或 stat=11（已完成）
 * 返回 { count, tasks }
 */
async function fetchTaskListByStat(stat) {
  const body = new URLSearchParams();
  body.append("page", "1");
  body.append("stat", String(stat));
  const urls = [
    "https://115.com/web/lixian/?ct=lixian&ac=task_lists",
    "https://lixian.115.com/lixian/?ct=lixian&ac=task_lists",
  ];
  let lastErr = null;
  for (const url of urls) {
    try {
      const json = await requestJson(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
        body: body.toString(),
      });
      const tasks = (json && json.tasks) || (json && json.data && json.data.tasks) || [];
      const count =
        Number((json && json.count != null ? json.count : json && json.data && json.data.count) || 0) || 0;
      return { count, tasks: Array.isArray(tasks) ? tasks : [] };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("任务列表获取失败");
}

/** 判断任务是否属于本次下载：url 与磁力链接相同，或 infohash 一致（用户规范按 url 比较） */
function taskMatches(task, magnetUrl, infohash) {
  const tu = String((task && task.url) || "");
  if (magnetUrl && tu === magnetUrl) return true;
  if (infohash && task && task.info_hash) {
    return String(task.info_hash).toLowerCase() === String(infohash).toLowerCase();
  }
  return false;
}

/**
 * 轮询确定本次磁力下载的状态（用户规范第 2 点）：
 * 1) stat=12 轮询下载中任务：url 匹配 → 任务未完成（记录 delete_file_id），继续轮询，最多 30 秒，超时提示下载超时
 * 2) 下载中列表没有本次任务 → stat=11 查询已完成任务：url 匹配 → 已完成，取 delete_file_id
 * 3) 两个列表都没有 → 下载失败
 * 返回 { ok, fileId?, name?, error? }（fileId 即任务的 delete_file_id）
 */
async function pollTaskCompletion(magnetUrl, infohash, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let sawDownloading = false;
  let fileId = "";
  let leftDownloadingList = false; // 任务已离开「下载中」列表（完成/失败/被移除）
  while (Date.now() < deadline) {
    try {
      const { tasks } = await fetchTaskListByStat(12);
      const t = tasks.find((x) => taskMatches(x, magnetUrl, infohash));
      if (t) {
        sawDownloading = true;
        if (t.delete_file_id != null && String(t.delete_file_id) !== "") fileId = String(t.delete_file_id);
      } else {
        leftDownloadingList = true;
        break; // 已不在下载中列表 → 去「已完成」列表确认（不是超时，用户确认）
      }
    } catch (e) {
      /* 下一轮再试 */
    }
    await sleep(POLL_INTERVAL);
  }
  // 只有“到超时仍在下载中列表”才算超时；任务在 30 秒内完成/离开列表时应去查已完成列表
  if (!leftDownloadingList && sawDownloading) {
    return { ok: false, error: "115下载超时（30秒内未完成）" };
  }
  // 任务已离开下载中列表：查「已完成」列表（若刚好处于列表切换瞬间，短暂重试几次）
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { tasks } = await fetchTaskListByStat(11);
      const t = tasks.find((x) => taskMatches(x, magnetUrl, infohash));
      if (t) {
        return {
          ok: true,
          fileId: t.delete_file_id != null ? String(t.delete_file_id) : fileId,
          name: t.name || "",
        };
      }
    } catch (e) {
      /* 下一轮再试 */
    }
    if (attempt < 2) await sleep(1000);
  }
  return { ok: false, error: "115下载失败（下载中与已完成任务中均未找到本次任务）" };
}

/**
 * 根据任务的 delete_file_id 在云下载目录中定位下载产物并重命名（用户规范第 3 点）：
 * - 目录 → 进入该目录，重命名其中最大的文件
 * - 文件 → 直接重命名该文件
 * 图片已上传到云下载目录，不再移动
 */
async function renameFileById(yunDirCid, fileId, pageTitle, magnetName, tabId) {
  if (!fileId) {
    const msg = "未获取到任务的 delete_file_id，无法定位下载文件";
    await appendLog("error", msg);
    notifyTab(tabId, { type: "jobUpdate", ok: false, text: msg });
    return { ok: false, error: msg, stage: "locate" };
  }
  let items = [];
  try {
    items = await listFiles(yunDirCid);
  } catch (e) {
    const msg = "列出云下载目录失败：" + (e && e.message ? e.message : e);
    await appendLog("error", msg);
    notifyTab(tabId, { type: "jobUpdate", ok: false, text: msg });
    return { ok: false, error: msg, stage: "list" };
  }
  const target = items.find((it) => it.fid === String(fileId));
  if (!target) {
    const msg = "未在云下载目录中找到 delete_file_id=" + fileId + " 对应的文件/目录";
    await appendLog("error", msg);
    notifyTab(tabId, { type: "jobUpdate", ok: false, text: msg });
    return { ok: false, error: msg, stage: "locate" };
  }
  if (target.isDir) {
    // 目录：进入并重命名其中最大的文件 → 移动到云下载目录 → 删除该已空目录
    await appendLog(
      "info",
      "delete_file_id 对应目录：「" + target.n + "」（cid=" + target.fid + "，pid=" + (target.pid || "") + "），重命名其中最大文件"
    );
    notifyTab(tabId, { type: "jobUpdate", ok: true, text: "115下载完成，进入目录：「" + target.n + "」" });
    const r = await renameLargestFileInDir(target.fid, pageTitle, magnetName, tabId, "");
    if (!(r && r.ok && r.fid)) {
      return { ok: false, error: (r && r.error_msg) || "重命名目录内最大文件失败", stage: "rename" };
    }
    // 1) 重命名成功后，把该文件移动到云下载目录（用户规范第 1 点）
    const mv = await moveFiles(yunDirCid, [r.fid]);
    await appendLog(
      mv.ok ? "ok" : "error",
      "移动重命名后的文件到云下载目录：" + (mv.ok ? "成功" : "失败：" + mv.error_msg)
    );
    notifyTab(tabId, { type: "jobUpdate", ok: mv.ok, text: mv.ok ? "文件已移动到云下载目录" : "文件移动失败：" + mv.error_msg });
    if (!mv.ok) return { ok: false, error: "移动文件失败：" + mv.error_msg, stage: "move" };
    // 2) 文件已移出 → 删除该下载目录（pid=父目录id，fid[0]=该目录id）
    const parentPid = target.pid || yunDirCid;
    const del = await deleteFiles(parentPid, [target.fid]);
    await appendLog(
      del.ok ? "ok" : "error",
      "删除已空的下载目录「" + target.n + "」（pid=" + parentPid + "，fid=" + target.fid + "）：" +
        (del.ok ? "成功" : "失败：" + del.error_msg)
    );
    notifyTab(tabId, {
      type: "jobUpdate",
      ok: del.ok,
      text: del.ok ? "已删除空的下载目录：" + target.n : "删除下载目录失败：" + del.error_msg,
    });
    if (!del.ok) {
      // 视频已重命名并移入云下载目录（转存已成功），仅旧下载目录没删掉 → 仍按成功处理、保留图片（用户确认）
      await appendLog("info", "删除旧下载目录失败不影响转存成功（视频已在云下载目录），保留图片");
      return {
        ok: true,
        stage: "done",
        name: pageTitle || magnetName || "",
        fid: String(r.fid),
        pid: String(yunDirCid),
        warning: "删除旧下载目录失败：" + del.error_msg,
      };
    }
    return {
      ok: true,
      stage: "done",
      name: pageTitle || magnetName || "",
      fid: String(r.fid),
      pid: String(yunDirCid),
    };
  }
  // 文件：直接重命名（已在云下载目录，无需移动）
  const newName = withOriginalExtension(sanitizeFileName(pageTitle || magnetName || "未命名"), target.n);
  let res;
  try {
    res = await renameFile(target.fid, newName);
  } catch (e) {
    res = { ok: false, error_msg: e && e.message ? e.message : String(e) };
  }
  if (res.ok) {
    await appendLog("ok", "重命名成功：" + target.n + " → " + newName);
    notifyTab(tabId, { type: "jobUpdate", ok: true, text: "已将下载文件重命名为：" + newName });
    return {
      ok: true,
      stage: "done",
      name: newName,
      fid: String(target.fid),
      pid: String(target.cid || yunDirCid),
    };
  }
  await appendLog("error", "重命名失败：" + res.error_msg);
  notifyTab(tabId, { type: "jobUpdate", ok: false, text: "重命名失败：" + res.error_msg });
  return { ok: false, error: "重命名失败：" + res.error_msg, stage: "rename" };
}

/**
 * 转存成功后异步监控（用户规范）：
 * 1) 用 task_lists（stat=12 → stat=11）按 url 轮询本次任务，确定下载状态并取 delete_file_id
 * 2) 根据 delete_file_id 在云下载目录定位文件/目录并重命名（图片不再移动）
 */
async function watchTaskAndRename({ tabId, yunDirCid, magnetUrl, magnetName, pageTitle, infohash, taskName }) {
  const r = await pollTaskCompletion(magnetUrl, infohash, COMPLETE_TIMEOUT);
  if (!r.ok) {
    await appendLog("error", r.error);
    notifyTab(tabId, { type: "jobUpdate", ok: false, text: r.error });
    return { ok: false, error: r.error, stage: "poll" };
  }
  await appendLog(
    "ok",
    "115下载完成：delete_file_id=" + r.fileId + "，任务名=" + (r.name || taskName || "（未知）")
  );
  notifyTab(tabId, { type: "jobUpdate", ok: true, text: "115 下载完成，正在重命名文件…" });
  const renameRes = await renameFileById(yunDirCid, r.fileId, pageTitle, magnetName, tabId);
  return renameRes || { ok: false, error: "重命名阶段无结果", stage: "rename" };
}

/** 提取标题最前面的字母-数字（番号，如 "MIAB-481"） */
function leadingCode(title) {
  const m = String(title || "").trim().match(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/);
  return m ? m[0] : "";
}

/**
 * 查询 115 中是否已存在同番号影片（用户规范）
 * GET https://webapi.115.com/files/search?offset=0&limit=30&search_value=<番号>&...&format=json
 * 遍历响应 data，判断对象的 n 是否以番号开头（不区分大小写）
 * 返回 { ok, exists, searchValue, matches? }
 */
async function searchExistingMovies(title, code) {
  // 优先使用内容脚本传来的权威番号（sav-id 文本）；否则从标题最前面解析
  const finalCode = (code && String(code).trim()) || leadingCode(title);
  if (!finalCode) return { ok: true, exists: false, searchValue: "" };
  const q = new URLSearchParams({
    offset: "0",
    limit: "30",
    search_value: finalCode,
    date: "",
    aid: "1",
    cid: "0",
    pick_code: "",
    type: "",
    count_folders: "1",
    source: "",
    format: "json",
  });
  try {
    const json = await requestJson("https://webapi.115.com/files/search?" + q.toString());
    const data = Array.isArray(json && json.data) ? json.data : [];
    const codeLower = finalCode.toLowerCase();
    const matches = data.filter((it) => String(it.n || "").toLowerCase().startsWith(codeLower));
    // 用户规范（115 data 字段）：
    //  - fid 存在且非空 → 文件，dp 为其父目录名称
    //  - fid 为空 → 目录，n 即目录自身名称
    const matchesInfo = matches.slice(0, 20).map((m) => {
      const isFile = m.fid != null && String(m.fid) !== "";
      const dirName = isFile ? String(m.dp || "") : String(m.n || "");
      // 用户规范（115 data 字段）：fid 非空 → 文件（cid=所在目录id）；fid 为空 → 目录（cid=目录自身id，pid=父目录id）
      // 统一成删除参数：fid=自身id、pid=父目录id
      return {
        n: String(m.n || ""),
        isDir: !isFile,
        fid: isFile ? String(m.fid) : String(m.cid || ""),
        pid: isFile ? String(m.cid || "") : String(m.pid || ""),
        dirName,
        s: Number(m.s) || 0,
      };
    });
    await appendLog(
      "info",
      "115查重：番号=" + finalCode + "，搜索结果 " + data.length + " 条，匹配 " + matches.length + " 条" +
        (matchesInfo.length && matchesInfo[0].dirName ? "，所在目录=" + matchesInfo[0].dirName : "")
    );
    return {
      ok: true,
      exists: matches.length > 0,
      searchValue: finalCode,
      matches: matchesInfo,
    };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

/**
 * 后台代取 HTML（内容脚本被 CSP 拦截时兜底，如短评页 /reviews/lastest）
 * GET 并携带当前登录 Cookie；返回 { ok, html?, error? }
 */
async function fetchHtmlForContent(url) {
  try {
    if (!/^https?:\/\//i.test(url || "")) return { ok: false, error: "URL 非法" };
    const resp = await fetch(url, { credentials: "include" });
    const html = await resp.text();
    if (!resp.ok) return { ok: false, error: "HTTP " + resp.status };
    return { ok: true, html };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

/* ================= 115 目录匹配（当前页番号是否存在于选中目录） ================= */

const DIR_CODES_KEY = "m115DirCodesMap"; // { [cid]: { codes, total, truncated, fetchedAt } }
const DIR_CODES_TTL = 15 * 60 * 1000; // 缓存 15 分钟
const DIR_LIST_LIMIT = 1150;
const DIR_MAX_PAGES = 20; // 超大目录最多翻 20 页（约 2.3 万条）

// 「遍历子目录」上限（用户确认：200 目录 / 300 页 / 8 层 / 90 秒）
const DIR_REC_KEY_SUFFIX = "|rec"; // 递归结果缓存 key 后缀（与直接子项区分）
const DIR_REC_MAX_DIRS = 200;
const DIR_REC_MAX_PAGES = 300;
const DIR_REC_MAX_DEPTH = 8;
const DIR_REC_TIME_BUDGET = 90 * 1000;
const DIR_REC_STORAGE_MAX_CODES = 30000; // 递归番号超过此数量只放内存，不落盘（用户确认）

/**
 * 由目录内名称构建「番号集合」：**只认名称开头的番号**（用户规范）。
 * 如 "START-689 标题.mp4" → "start-689"；"MIAA-123-C …" → "miaa-123" 与 "miaa-123-c"。
 * 匹配时用 Set.has(code.toLowerCase()) 即可，O(1)。
 */
function buildDirCodeSet(names) {
  const set = new Set();
  for (const raw of names || []) {
    const name = String(raw || "").toLowerCase();
    const m = name.match(/^[a-z0-9]+(?:-[a-z0-9]+)*/);
    if (!m) continue;
    const parts = m[0].split("-");
    let acc = "";
    for (let i = 0; i < parts.length; i++) {
      acc = i === 0 ? parts[i] : acc + "-" + parts[i];
      if (/\d/.test(acc)) set.add(acc); // 需含数字才是番号样式
    }
  }
  return set;
}

/**
 * 分页列出目录条目（文件 + 子目录，含 isDir/cid）。
 * budget（可选）：{ pagesLeft } 全局页数预算；每拉一页减 1，用尽时标记 truncated 并停止。
 */
async function listDirEntriesPaged(cid, budget) {
  const entries = [];
  let offset = 0;
  let total = 0;
  let truncated = false;
  for (let page = 0; page < DIR_MAX_PAGES; page++) {
    if (budget) {
      if (budget.pagesLeft <= 0) {
        budget.truncated = true;
        truncated = true;
        break;
      }
      budget.pagesLeft--;
    }
    const q = new URLSearchParams({
      aid: "1",
      cid: String(cid || "0"),
      o: "user_ptime",
      asc: "0",
      offset: String(offset),
      show_dir: "1",
      limit: String(DIR_LIST_LIMIT),
      snap: "0",
      natsort: "0",
      record_open_time: "1",
      format: "json",
      fc_mix: "0",
    });
    const json = await requestJson("https://webapi.115.com/files?" + q.toString());
    if (!json || json.state === false) {
      throw new Error(
        "目录列表获取失败：" + ((json && json.error_msg) || (json && json.error) || "state=false")
      );
    }
    const data = Array.isArray(json.data) ? json.data : [];
    if (page === 0 && json.count !== undefined && json.count !== null) total = Number(json.count) || 0;
    for (const f of data) {
      const hasUid = f.uid !== undefined && f.uid !== null && f.uid !== "";
      entries.push({ n: String(f.n || ""), cid: String(f.cid || ""), isDir: !hasUid });
    }
    offset += data.length;
    if (!data.length) break;
    if (total && offset >= total) break;
    if (data.length < DIR_LIST_LIMIT) break;
    if (page === DIR_MAX_PAGES - 1) truncated = true;
  }
  return { entries, total: total || entries.length, truncated };
}

/**
 * 递归遍历 rootCid 及其所有子目录，收集名称对应的番号集合（用户规范）。
 * 防死循环/重复：visited 集合（同一 cid 只处理一次）；硬上限：目录数/页数/深度/时间。
 * 单个子目录读取失败 → 记入 failed 并跳过，不中断整体。
 * progress 回调：{ dirsVisited, entriesCount, cid }（由消息处理层节流后推送给页面）。
 */
async function collectRecursiveCodes(rootCid, budget, progress) {
  const names = [];
  const visited = new Set();
  const queue = [{ cid: String(rootCid || "0"), depth: 0 }];
  let dirsVisited = 0;
  let entriesCount = 0;
  while (queue.length) {
    if (Date.now() - budget.startedAt > DIR_REC_TIME_BUDGET) {
      budget.truncated = true;
      break;
    }
    if (budget.dirsLeft <= 0) {
      budget.truncated = true;
      break;
    }
    const cur = queue.shift();
    const cid = cur.cid;
    if (!cid || visited.has(cid)) continue; // 防循环 / 防重复
    visited.add(cid);
    budget.dirsLeft--;
    dirsVisited++;
    let r = null;
    try {
      r = await listDirEntriesPaged(cid, budget);
    } catch (e) {
      budget.failed.push({ cid, error: e && e.message ? e.message : String(e) });
      if (progress) progress({ dirsVisited, entriesCount, cid });
      continue;
    }
    if (r.truncated) budget.truncated = true;
    entriesCount += r.entries.length;
    for (const e of r.entries) {
      names.push(e.n);
      if (e.isDir && e.cid) {
        if (cur.depth >= DIR_REC_MAX_DEPTH) {
          budget.truncated = true; // 深度上限：不再下钻
        } else if (!visited.has(e.cid)) {
          queue.push({ cid: e.cid, depth: cur.depth + 1 });
        }
      }
    }
    if (progress) progress({ dirsVisited, entriesCount, cid });
    if (budget.pagesLeft <= 0) {
      budget.truncated = true;
      break;
    }
  }
  return {
    set: buildDirCodeSet(names),
    entriesCount,
    dirsVisited,
    truncated: !!budget.truncated,
    failed: budget.failed || [],
  };
}

let dirCodesMem = new Map(); // cid → { cid, set, codes, total, truncated, fetchedAt }

/**
 * 获取单个目录的番号集合（内存 + storage 缓存；force 强制重新拉取）。
 * recursive=true → 遍历该目录所有子目录（缓存 key 加 |rec 后缀，与直接子项区分）。
 * progress（仅递归）：遍历进度回调。
 */
async function getDirCodeSet(cid, force, recursive, progress, sharedBudget) {
  const rootCid = String(cid || "0");
  const key = recursive ? rootCid + DIR_REC_KEY_SUFFIX : rootCid;
  const now = Date.now();
  if (!force) {
    const mem = dirCodesMem.get(key);
    if (mem && now - mem.fetchedAt < DIR_CODES_TTL) {
      return { ...mem, fromCache: true };
    }
    try {
      const st = await chrome.storage.local.get(DIR_CODES_KEY);
      const map = (st && st[DIR_CODES_KEY]) || {};
      const rec = map[key];
      if (rec && now - rec.fetchedAt < DIR_CODES_TTL && Array.isArray(rec.codes)) {
        const mem2 = {
          cid: key,
          rootCid,
          recursive: !!recursive,
          set: new Set(rec.codes),
          codes: rec.codes,
          total: rec.total || 0,
          truncated: !!rec.truncated,
          fetchedAt: rec.fetchedAt,
          dirsVisited: rec.dirsVisited || 0,
          failed: rec.failed || [],
        };
        dirCodesMem.set(key, mem2);
        return { ...mem2, fromCache: true };
      }
    } catch (e) {
      /* ignore */
    }
  }
  let set;
  let total;
  let truncated;
  let dirsVisited = 0;
  let failed = [];
  if (recursive) {
    // 预算由调用方（matchDirCodesMulti）在所有已选目录间共享；单目录调用时自建
    const budget = sharedBudget || {
      pagesLeft: DIR_REC_MAX_PAGES,
      dirsLeft: DIR_REC_MAX_DIRS,
      startedAt: now,
      truncated: false,
      failed: [],
    };
    const r2 = await collectRecursiveCodes(rootCid, budget, progress);
    set = r2.set;
    total = r2.entriesCount;
    truncated = !!r2.truncated;
    dirsVisited = r2.dirsVisited;
    failed = r2.failed || [];
  } else {
    const r = await listDirEntriesPaged(rootCid);
    set = buildDirCodeSet(r.entries.map((e) => e.n));
    total = r.total;
    truncated = !!r.truncated;
  }
  const codes = Array.from(set);
  const mem = {
    cid: key,
    rootCid,
    recursive: !!recursive,
    set,
    codes,
    total,
    truncated: !!truncated,
    fetchedAt: now,
    dirsVisited,
    failed,
  };
  dirCodesMem.set(key, mem);
  // 持久化：map key → 记录，最多保留 20 个；递归结果过大的只放内存（用户确认）
  if (!recursive || codes.length <= DIR_REC_STORAGE_MAX_CODES) {
    try {
      const st = await chrome.storage.local.get(DIR_CODES_KEY);
      const map = Object.assign({}, (st && st[DIR_CODES_KEY]) || {});
      map[key] = {
        codes,
        total: mem.total,
        truncated: mem.truncated,
        fetchedAt: now,
        dirsVisited,
        failed,
      };
      const keys = Object.keys(map);
      if (keys.length > 20) {
        keys.sort((a, b) => (map[a].fetchedAt || 0) - (map[b].fetchedAt || 0));
        while (keys.length > 20) delete map[keys.shift()];
      }
      await chrome.storage.local.set({ [DIR_CODES_KEY]: map });
    } catch (e) {
      /* ignore */
    }
  }
  return { ...mem, fromCache: false };
}

/**
 * 多目录匹配：逐个目录确保番号集合（带缓存），合并为并集后与页面番号比对。
 * opts: { force: 全部强制刷新, forceCids: [cid] 仅强制刷新这些目录,
 *         recursive: 是否遍历子目录, progress: 遍历进度回调 }
 * 单个目录失败不影响其它目录（返回 dirs 状态数组）。
 */
async function matchDirCodesMulti(cids, codes, opts) {
  opts = opts || {};
  const list = Array.from(new Set((cids || []).map((c) => String(c || "")))).filter(Boolean);
  const forceCids = new Set((opts.forceCids || []).map((c) => String(c || "")));
  const recursive = !!opts.recursive;
  const unionSet = new Set();
  const dirs = [];
  let total = 0;
  let codesCount = 0;
  let truncated = false;
  let fromCache = true;
  let maxFetchedAt = 0;
  // 递归遍历预算：所有已选目录共享（200 目录 / 300 页 / 90 秒）
  const recBudget = recursive
    ? {
        pagesLeft: DIR_REC_MAX_PAGES,
        dirsLeft: DIR_REC_MAX_DIRS,
        startedAt: Date.now(),
        truncated: false,
        failed: [],
      }
    : null;
  // 进度偏移：多目录时进度累计显示
  let progressBaseDirs = 0;
  let progressBaseEntries = 0;
  const progress = opts.progress
    ? (p) => {
        opts.progress({
          dirsVisited: progressBaseDirs + ((p && p.dirsVisited) || 0),
          entriesCount: progressBaseEntries + ((p && p.entriesCount) || 0),
          cid: (p && p.cid) || "",
        });
      }
    : null;
  for (const cid of list) {
    try {
      const r = await getDirCodeSet(
        cid,
        !!opts.force || forceCids.has(cid),
        recursive,
        progress,
        recBudget
      );
      for (const c of r.set) unionSet.add(c);
      dirs.push({
        cid,
        ok: true,
        total: r.total || 0,
        codesCount: r.codes.length,
        truncated: !!r.truncated,
        fromCache: !!r.fromCache,
        fetchedAt: r.fetchedAt || 0,
        dirsVisited: r.dirsVisited || 0,
        failedCount: (r.failed || []).length,
      });
      total += r.total || 0;
      codesCount += r.codes.length;
      if (r.truncated) truncated = true;
      if (!r.fromCache) fromCache = false;
      if ((r.fetchedAt || 0) > maxFetchedAt) maxFetchedAt = r.fetchedAt || 0;
      progressBaseDirs += r.dirsVisited || 0;
      progressBaseEntries += r.total || 0;
    } catch (e) {
      dirs.push({ cid, ok: false, error: e && e.message ? e.message : String(e) });
      fromCache = false;
    }
  }
  const matched = (codes || []).filter((c) => unionSet.has(String(c).toLowerCase()));
  return {
    ok: true,
    matched,
    total,
    codesCount,
    truncated,
    fetchedAt: maxFetchedAt || Date.now(),
    fromCache,
    recursive,
    dirs,
  };
}

/* ================= 一键移除不在所选目录中的影片（清理 115 副本） ================= */

/** 番号边界匹配：名称以番号开头，且番号之后不能紧跟字母/数字（避免 SSIS-115 命中 SSIS-1150） */
function codeBoundaryMatch(name, code) {
  const n = String(name || "").toLowerCase();
  const c = String(code || "").toLowerCase();
  if (!c || n.indexOf(c) !== 0) return false;
  const next = n.charAt(c.length);
  return !next || !/[a-z0-9]/.test(next);
}

/** 递归收集若干目录及其所有子目录的 id（用于判断条目是否在所选目录内）；带上限；防循环 */
async function collectSubtreeDirIds(rootCids, budget) {
  const dirIds = new Set();
  const visited = new Set();
  const queue = [];
  for (const r of rootCids || []) {
    const cid = String(r || "");
    if (!cid) continue;
    dirIds.add(cid); // 根目录本身务必计入
    queue.push({ cid, depth: 0 });
  }
  while (queue.length) {
    if (Date.now() - budget.startedAt > DIR_REC_TIME_BUDGET) {
      budget.truncated = true;
      break;
    }
    if (budget.dirsLeft <= 0) {
      budget.truncated = true;
      break;
    }
    if (budget.pagesLeft <= 0) {
      budget.truncated = true;
      break;
    }
    const cur = queue.shift();
    const cid = cur.cid;
    if (!cid || visited.has(cid)) continue; // 防循环
    visited.add(cid);
    dirIds.add(cid);
    budget.dirsLeft--;
    let r = null;
    try {
      r = await listDirEntriesPaged(cid, budget);
    } catch (e) {
      budget.failed.push({ cid, error: e && e.message ? e.message : String(e) });
      continue;
    }
    if (r.truncated) budget.truncated = true;
    for (const e of r.entries) {
      if (!e.isDir || !e.cid) continue;
      if (cur.depth >= DIR_REC_MAX_DEPTH) {
        budget.truncated = true;
        continue;
      }
      if (!visited.has(e.cid)) queue.push({ cid: e.cid, depth: cur.depth + 1 });
    }
    if (budget.pagesLeft <= 0) {
      budget.truncated = true;
      break;
    }
  }
  return { dirIds, truncated: !!budget.truncated, failed: budget.failed || [] };
}

/** 分页搜索 115 中名称以某番号开头的全部条目（边界匹配） */
async function searchAllFilesByCode(code) {
  const out = [];
  const seen = new Set();
  let offset = 0;
  const LIMIT = 30;
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams({
      offset: String(offset),
      limit: String(LIMIT),
      search_value: code,
      date: "",
      aid: "1",
      cid: "0",
      pick_code: "",
      type: "",
      count_folders: "1",
      source: "",
      format: "json",
    });
    const json = await requestJson("https://webapi.115.com/files/search?" + q.toString());
    if (!json || json.state === false) {
      throw new Error(
        "115搜索失败：" + ((json && json.error_msg) || (json && json.error) || "state=false")
      );
    }
    const data = Array.isArray(json.data) ? json.data : [];
    for (const d of data) {
      const n = String(d.n || "");
      if (!codeBoundaryMatch(n, code)) continue;
      const isFile = d.fid != null && String(d.fid) !== "";
      const id = isFile ? String(d.fid) : String(d.cid || "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        n,
        isFile,
        id,
        parentPid: isFile ? String(d.cid || "") : String(d.pid || ""),
        dirName: String(d.dp || ""), // 父目录名称（115 搜索响应自带 dp，无需额外请求）
        size: Number(d.s) || 0,
      });
    }
    offset += data.length;
    if (!data.length) break;
    if (json.count !== undefined && json.count !== null && offset >= Number(json.count)) break;
    if (data.length < LIMIT) break;
  }
  return out;
}

/**
 * 预览清理（不删除）：对当前页已在所选目录的番号搜索 115，分类为 保留 / 待移除
 *  - 在所选目录子树内、云下载目录子树内、已选目录及其祖先（crumbs）→ 保留
 *  - 其它 → 待移除（返回清单 + 汇总）
 * 安全：所选目录子树遍历被截断/有目录读取失败 → 中止（避免误删）；某番号搜索结果里
 * 在所选目录的副本为 0 → 该番号跳过不删（无法确认“所选副本”）。
 */
async function previewDirCleanup(codes, dirList) {
  const codesList = Array.from(
    new Set((codes || []).map((c) => String(c || "").trim().toUpperCase()).filter(Boolean))
  );
  const dirs = Array.isArray(dirList) ? dirList : [];
  const roots = dirs.map((d) => String((d && d.cid) || "")).filter(Boolean);
  if (!roots.length) return { ok: false, error: "未选择目录" };
  if (!codesList.length) return { ok: false, error: "没有需要处理的影片" };
  // 1) 允许目录：已选目录及其所有子目录
  const budget = {
    pagesLeft: DIR_REC_MAX_PAGES,
    dirsLeft: DIR_REC_MAX_DIRS,
    startedAt: Date.now(),
    truncated: false,
    failed: [],
  };
  const sub = await collectSubtreeDirIds(roots, budget);
  if (sub.truncated) {
    return { ok: false, error: "所选目录子目录过多（超过遍历上限），为避免误删已中止" };
  }
  if (sub.failed && sub.failed.length) {
    return {
      ok: false,
      error: "所选目录部分子目录读取失败（" + sub.failed.length + " 个），为避免误删已中止",
    };
  }
  const allowed = sub.dirIds;
  // 2) 受保护：已选目录及其祖先（crumbs 里有各层 cid）→ 绝不删除
  const protectedIds = new Set();
  for (const d of dirs) {
    if (!d) continue;
    if (d.cid) protectedIds.add(String(d.cid));
    for (const c of d.crumbs || []) {
      const id = String((c && c.cid) || "");
      if (id) protectedIds.add(id);
    }
  }
  // 3) 云下载目录及其子树 → 排除（不删除云下载目录里的内容）
  const cloudIds = new Set();
  let cloudCid = "";
  try {
    cloudCid = await getYunDownloadCid();
  } catch (e) {
    cloudCid = "";
  }
  if (!cloudCid) {
    // 无法定位云下载目录 → 不能保证排除它 → 中止（避免误删）
    return { ok: false, error: "未能定位「云下载」目录（无法排除保护），为避免误删已中止" };
  }
  try {
    const cb = {
      pagesLeft: 80,
      dirsLeft: 80,
      startedAt: Date.now(),
      truncated: false,
      failed: [],
    };
    const cs = await collectSubtreeDirIds([cloudCid], cb);
    for (const id of cs.dirIds) cloudIds.add(id);
  } catch (e) {
    /* ignore */
  }
  const items = [];
  const keepItems = [];
  const summaryByCode = [];
  let keepCount = 0;
  const skippedCodes = [];
  for (const code of codesList) {
    let results = [];
    try {
      results = await searchAllFilesByCode(code);
    } catch (e) {
      summaryByCode.push({ code, error: e && e.message ? e.message : String(e) });
      continue;
    }
    let keptInSelected = 0;
    const candidates = [];
    for (const r of results) {
      let inSelected = false;
      let inCloud = false;
      let isProtected = false;
      if (r.isFile) {
        inSelected = allowed.has(r.parentPid);
        inCloud = cloudIds.has(r.parentPid);
        isProtected = protectedIds.has(r.id);
      } else {
        inSelected = allowed.has(r.id) || allowed.has(r.parentPid);
        inCloud = cloudIds.has(r.id) || cloudIds.has(r.parentPid);
        isProtected = protectedIds.has(r.id);
      }
      if (inSelected) keptInSelected++;
      if (inSelected || inCloud || isProtected) {
        keepCount++;
        keepItems.push({
          fid: r.id,
          pid: r.parentPid,
          n: r.n,
          isFile: r.isFile,
          dirName: r.dirName || "",
          code,
          keepReason: inSelected ? "selected" : inCloud ? "cloud" : "protected",
        });
        continue;
      }
      candidates.push(r);
    }
    if (!keptInSelected && candidates.length) {
      // 搜索结果里没有“在所选目录中”的副本 → 无法确认，跳过（防误删）
      skippedCodes.push(code);
      summaryByCode.push({ code, results: results.length, keptInSelected: 0, skipped: candidates.length });
      continue;
    }
    for (const r of candidates) {
      items.push({
        fid: r.id,
        pid: r.parentPid,
        n: r.n,
        isFile: r.isFile,
        code,
        dirName: r.dirName || "",
      });
    }
    summaryByCode.push({
      code,
      results: results.length,
      keptInSelected,
      deleteCount: candidates.length,
    });
  }
  return {
    ok: true,
    items,
    keepItems,
    keepCount,
    skippedCodes,
    summaryByCode,
    allowedDirCount: allowed.size,
    cloudDirCount: cloudIds.size,
  };
}

/**
 * 执行清理：按父目录 pid 分组批量删除（每个 pid 一次 rb/delete，fid[i] 批量带上）→ 尽量少请求。
 */
async function executeDirCleanup(items) {
  const groups = new Map();
  let total = 0;
  for (const it of items || []) {
    const pid = String((it && it.pid) || "");
    const fid = String((it && it.fid) || "");
    if (!fid) continue;
    if (!groups.has(pid)) groups.set(pid, []);
    groups.get(pid).push({ fid, n: (it && it.n) || "", code: (it && it.code) || "" });
    total++;
  }
  let removed = 0;
  const errors = [];
  for (const [pid, list] of groups) {
    const r = await deleteFiles(pid, list.map((x) => x.fid));
    if (r.ok) {
      removed += list.length;
      for (const x of list) {
        await appendLog(
          "ok",
          "清理 115 副本：已移除「" + x.n + "」（番号 " + x.code + "，fid=" + x.fid + "，pid=" + pid + "）"
        );
      }
    } else {
      errors.push({ pid, count: list.length, error: r.error_msg });
      await appendLog(
        "error",
        "清理 115 副本：移除失败（pid=" + pid + "，" + list.length + " 项）：" + r.error_msg
      );
    }
  }
  return { ok: errors.length === 0, removed, total, groups: groups.size, errors };
}

/** 浏览 115 目录：列出子目录（有 uid 的是文件 → 过滤掉） */
async function list115SubDirs(cid) {
  const q = new URLSearchParams({
    aid: "1",
    cid: String(cid || "0"),
    o: "user_ptime",
    asc: "0",
    offset: "0",
    show_dir: "1",
    limit: String(DIR_LIST_LIMIT),
    snap: "0",
    natsort: "0",
    record_open_time: "1",
    format: "json",
    fc_mix: "0",
  });
  const json = await requestJson("https://webapi.115.com/files?" + q.toString());
  if (!json || json.state === false) {
    throw new Error(
      "目录列表获取失败：" + ((json && json.error_msg) || (json && json.error) || "state=false")
    );
  }
  const data = Array.isArray(json.data) ? json.data : [];
  const dirs = [];
  for (const f of data) {
    const hasUid = f.uid !== undefined && f.uid !== null && f.uid !== "";
    if (hasUid) continue; // 有 uid 是文件
    dirs.push({ cid: String(f.cid || ""), name: String(f.n || "") });
  }
  return { dirs, total: Number(json.count) || data.length };
}

/* ================= 消息处理 ================= */

/**
 * 失败清理（用户规范）：本次转存尝试最终失败时，删除：
 *  - 已下载并重命名/移动到云下载目录的**影片文件**（仅当下载链路成功、能拿到其 fid 时）；
 *  - 本次上传到云下载目录的**图片**（若已上传）。
 * 影片/图片通常都在云下载目录（同一 pid），合并为一次 rb/delete（尽量少请求）；
 * 找不到图片 fid 时用上传前 beforeIds 快照列目录找“新增文件”兜底。
 * 返回 { image?: {ok,fid,error_msg}, video?: {ok,fid,error_msg} } 或 null（无可清理）。
 */
async function cleanupFailedAttemptFiles({ yunDirCid, videoFid, videoPid, imageUpload, imageRename, beforeIds, imageName }) {
  const result = { image: null, video: null };
  try {
    const entries = [];
    // 1) 已下载并重命名的影片文件（下载链路成功时才有）
    const vfid = String(videoFid || "").trim();
    if (vfid && (yunDirCid || videoPid)) {
      entries.push({ fid: vfid, pid: String(videoPid || yunDirCid), kind: "video" });
    }
    // 2) 本次上传的图片（若已上传）
    if (imageUpload && imageUpload.ok && yunDirCid) {
      let fid = (imageRename && imageRename.fid) || imageUpload.fileId || "";
      if (!fid) {
        try {
          const items = await listFiles(yunDirCid);
          const upName = String(imageName || imageUpload.name || "");
          const ext = (upName.match(/(\.[^.\\/]+)$/) || [])[1] || "";
          const base = upName.replace(/\.[^.\\/]+$/, "");
          let hit = null;
          if (beforeIds && beforeIds.size) {
            hit = items.find(
              (it) =>
                !it.isDir &&
                !beforeIds.has(it.fid) &&
                (!ext || String(it.n || "").toLowerCase().endsWith(ext.toLowerCase()))
            );
          }
          if (!hit && base) {
            hit = items.find(
              (it) => !it.isDir && String(it.n || "").toLowerCase().indexOf(base.toLowerCase()) === 0
            );
          }
          if (hit) fid = String(hit.fid);
        } catch (e) {
          /* ignore */
        }
      }
      if (fid) {
        entries.push({ fid: String(fid), pid: String(yunDirCid), kind: "image" });
      } else {
        await appendLog("error", "转存失败，但未能定位本次上传的图片（无 fid），未删除");
        result.image = { ok: false, skipped: true, error_msg: "未能定位本次上传的图片" };
      }
    }
    if (!entries.length) return result.image || result.video ? result : null;
    // 按 pid 分组：同一目录多个 fid 一次 rb/delete
    const groups = new Map();
    for (const e of entries) {
      if (!groups.has(e.pid)) groups.set(e.pid, []);
      groups.get(e.pid).push(e);
    }
    for (const [pid, list] of groups) {
      const del = await deleteFiles(pid, list.map((e) => e.fid));
      for (const e of list) {
        const res = { ok: !!del.ok, fid: e.fid, error_msg: del.ok ? "" : (del.error_msg || "未知错误") };
        if (e.kind === "video") {
          result.video = res;
          await appendLog(
            res.ok ? "ok" : "error",
            "转存失败，删除已下载并重命名的影片文件：" +
              (res.ok ? "已移除" : "失败：" + res.error_msg) + "（fid=" + e.fid + "）"
          );
        } else {
          result.image = res;
          await appendLog(
            res.ok ? "ok" : "error",
            "转存失败，删除本次上传的图片：" +
              (res.ok ? "已移除" : "失败：" + res.error_msg) + "（fid=" + e.fid + "）"
          );
        }
      }
    }
    return result;
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    await appendLog("error", "转存失败，删除本次上传的图片/影片文件异常：" + msg);
    return result.image || result.video ? result : { image: { ok: false, error_msg: msg } };
  }
}

async function handleTransferMagnet(msg, sender) {
  const tabId = sender.tab && sender.tab.id;
  const magnetUrl = String(msg.url || "");
  const magnetName = String(msg.magnetName || "");
  const pageTitle = String(msg.pageTitle || "");
  const haveBytes = !!(msg.imageBytes && msg.imageBytes.byteLength);

  await appendLog(
    "info",
    "收到转存请求：url=" + magnetUrl.slice(0, 120) +
      "，磁力名称=" + magnetName +
      "，标题=" + pageTitle +
      "，图片=" + (msg.imageUrl || "无") +
      "，原始文件名=" + (msg.imageName || "无") +
      "，页面来源=" + (msg.referer || "无") +
      "，内容脚本已取字节=" + (haveBytes ? "是" : "否")
  );

  // 0) 获取「云下载」目录 cid（图片上传目标 + 完成后定位下载产物）
  let yunDirCid = "";
  try {
    yunDirCid = await getYunDownloadCid();
    await appendLog("info", "云下载目录 cid=" + yunDirCid);
  } catch (e) {
    await appendLog("info", "获取云下载目录失败，稍后重试：" + (e && e.message ? e.message : e));
  }

  // 1) 添加任务 + 图片处理（获取字节，不保存本地）同时进行
  let [res, imageRes] = await Promise.all([
    addTaskUrl(magnetUrl),
    (async () => {
      if (haveBytes) return await prepareImageBytes(msg.imageName, new Uint8Array(msg.imageBytes));
      if (msg.imageUrl) return await prepareImageDownload(msg.imageUrl, msg.imageName || "", msg.referer || "");
      return { ok: false, error: "页面未检测到图片" };
    })(),
  ]);

  // 任务已存在（下载失败）→ 先按 info_hash 删除旧任务，再重新添加（用户规范）
  if (!res.ok && /已存在/.test(res.error_msg || "")) {
    const existInfo = extractTaskInfo(res.data);
    const h = existInfo.infohash || infohashFromMagnet(magnetUrl);
    await appendLog(
      "info",
      "任务已存在（" + (res.error_msg || "") + "），准备删除旧任务：info_hash=" + (h || "未获取到")
    );
    if (h) {
      const del = await deleteOfflineTask(h);
      await appendLog(
        del.ok ? "ok" : "error",
        "删除旧离线任务：" + (del.ok ? "成功（hash=" + h + "）" : "失败：" + del.error_msg)
      );
      if (del.ok) {
        const retry = await addTaskUrl(magnetUrl);
        await appendLog(
          retry.ok ? "ok" : "error",
          "重新添加任务：" + (retry.ok ? "成功" : "失败：" + retry.error_msg)
        );
        res = retry;
      }
    } else {
      await appendLog("error", "未获取到 info_hash，无法删除旧任务");
    }
  }

  await appendLog(res.ok ? "ok" : "error", "转存结果：" + (res.ok ? "成功" : "失败：" + (res.error_msg || "")));
  await appendLog(
    imageRes.ok ? "ok" : "error",
    "图片处理结果：" + (imageRes.ok ? "已获取字节（" + imageRes.size + " 字节）" : "失败：" + (imageRes.error || ""))
  );

  // 记住任务凭证（用户规范第 1 点）：infohash = 任务凭证，name = 下载文件的名称
  const taskInfo = extractTaskInfo(res.data);
  if (res.ok) {
    await appendLog(
      "info",
      "任务凭证：infohash=" + (taskInfo.infohash || "（响应中未找到）") +
        "，name=" + (taskInfo.name || "（响应中未找到）")
    );
  }

  // 2) 先确保云下载目录 cid（任务轮询与图片上传都要用）
  if (!yunDirCid) {
    try {
      yunDirCid = await getYunDownloadCid();
    } catch (e) {
      /* ignore */
    }
  }

  // 3) 转存成功后立即开始下载轮询（stat=12→11）；与图片上传/重命名并行，不等图片处理完
  const addOk = !!res.ok;
  const waitComplete = !!msg.waitComplete;
  let watchPromise = null;
  let watchResult = null;
  if (addOk) {
    notifyTab(tabId, { type: "jobUpdate", ok: true, text: "转存成功，正在等待115下载完成（30秒内）…" });
    const watchArgs = {
      tabId,
      yunDirCid,
      magnetUrl,
      magnetName,
      pageTitle,
      infohash: taskInfo.infohash,
      taskName: taskInfo.name,
    };
    watchPromise = watchTaskAndRename(watchArgs);
    if (!waitComplete) watchPromise.catch(() => {}); // 异步，不阻塞响应
  }

  // 2) 立即上传图片到「云下载」目录并重命名为标题（不等磁力下载完成；图片不再移动）
  let imageUpload = null;
  let imageRename = null;
  const imageBeforeIds = new Set();
  if (!addOk) {
    await appendLog("info", "任务添加失败，跳过图片上传/重命名（无需清理图片）");
  }
  // 添加任务失败（未创建任务）时不上传图片，避免无用上传/清理（用户确认）
  if (addOk && imageRes.ok && yunDirCid) {
    // 上传前记录目录已有文件 id，供重命名/失败清理时按「新增文件」兜底匹配
    try {
      const beforeItems = await listFiles(yunDirCid);
      for (const it of beforeItems) imageBeforeIds.add(it.fid);
    } catch (e) {
      /* ignore */
    }
    imageUpload = await uploadImageTo115(yunDirCid, msg.imageName || "image.jpg", imageRes.bytes);
    await appendLog(
      imageUpload.ok ? "ok" : "error",
      "图片上传到云下载目录：" + (imageUpload.ok ? "成功（" + imageUpload.name + "，cid=" + yunDirCid +
        (imageUpload.fileId ? "，fid=" + imageUpload.fileId : "") + "）" : "失败：" + imageUpload.error_msg) +
        (imageUpload.ok && imageUpload.response
          ? "，响应=" + String(imageUpload.response).replace(/\s+/g, " ").slice(0, 160)
          : "")
    );
    if (imageUpload.ok) {
      imageRename = await renameImageInDir(yunDirCid, msg.imageName, pageTitle, {
        fileId: imageUpload.fileId || "",
        beforeIds: imageBeforeIds,
      });
      await appendLog(
        imageRename.ok ? "ok" : "error",
        "图片重命名为标题：" + (imageRename.ok ? "成功 → " + imageRename.name : "失败：" + imageRename.error_msg)
      );
    }
  }

  // 批量转存（waitComplete）：等下载链路结果（图片处理已与之并行完成）
  if (addOk && waitComplete) {
    try {
      watchResult = await watchPromise;
    } catch (e) {
      watchResult = { ok: false, error: e && e.message ? e.message : String(e), stage: "watch" };
    }
  }

  // 图片流程是否成功（用户规范：图片获取 / 上传 / 重命名任一失败 → 本次转存失败）
  const imageOk = !!(
    imageRes.ok &&
    imageUpload &&
    imageUpload.ok &&
    imageRename &&
    imageRename.ok
  );
  const imageErrorText = () => {
    if (!imageRes.ok) return "图片获取失败：" + (imageRes.error || "未知错误");
    if (!yunDirCid) return "未获取到云下载目录，无法上传图片";
    if (!imageUpload || !imageUpload.ok)
      return "图片上传失败：" + ((imageUpload && imageUpload.error_msg) || "未知错误");
    if (!imageRename || !imageRename.ok)
      return "图片重命名失败：" + ((imageRename && imageRename.error_msg) || "未知错误");
    return "图片处理失败";
  };
  const watchOk = !!(watchResult && watchResult.ok);
  const finalOk = addOk && (waitComplete ? watchOk : true) && imageOk;
  const finalError = finalOk
    ? ""
    : !addOk
      ? res.error_msg || "转存失败"
      : waitComplete && !watchOk
        ? (watchResult && watchResult.error) || "下载/重命名处理失败"
        : imageErrorText();
  // 失败清理（用户规范）：本次尝试最终失败时，删除：
  //  - 已下载并重命名/移到云下载目录的影片文件（仅下载链路成功、拿到 fid 时）；
  //  - 本次上传到云下载目录的图片（若已上传）。
  // 手动单次转存（watch 异步）同样在最终失败后清理（用户确认）；
  // 仅“旧下载目录删除失败”算成功（renameFileById 返回 ok=true）→ 不清理。
  let imageCleanup = null;
  let videoCleanup = null;
  const doFailCleanup = async (wr) => {
    const wOk = !!(wr && wr.ok);
    const r = await cleanupFailedAttemptFiles({
      yunDirCid,
      videoFid: wOk && wr.fid ? String(wr.fid) : "",
      videoPid: wOk && wr.pid ? String(wr.pid) : "",
      imageUpload,
      imageRename,
      beforeIds: imageBeforeIds,
      imageName: msg.imageName,
    });
    return r || { image: null, video: null };
  };
  if (addOk) {
    if (waitComplete) {
      if (!finalOk) {
        const r = await doFailCleanup(watchResult);
        imageCleanup = r.image || null;
        videoCleanup = r.video || null;
      }
    } else if (watchPromise) {
      // 手动单次转存：watch 异步进行；最终失败（含图片失败）时清理
      watchPromise
        .then((wr) => {
          const finalManualOk = addOk && !!(wr && wr.ok) && imageOk;
          if (!finalManualOk) return doFailCleanup(wr);
        })
        .catch(() => {});
    }
  }
  return {
    ...res,
    ok: finalOk,
    addOk,
    stage: !addOk
      ? "add"
      : waitComplete && !watchOk
        ? "watch"
        : !imageOk
          ? "image"
          : waitComplete
            ? "watch"
            : "added",
    error_msg: finalError,
    imageDownload: imageRes,
    imageUpload,
    imageRename,
    imageCleanup,
    videoCleanup,
    watchResult,
    waitComplete,
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return;

  if (msg.type === "get115Cookies") {
    get115CookieHeader(msg.force === true)
      .then((header) => sendResponse({ ok: !!header, cookie: header || "" }))
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true;
  }

  if (msg.type === "transferMagnet") {
    handleTransferMagnet(msg, sender)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, state: false, error_msg: String(e && e.message ? e.message : e) }));
    return true;
  }

  if (msg.type === "searchExisting") {
    searchExistingMovies(String(msg.title || ""), String(msg.code || ""))
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true;
  }

  // 目录匹配：浏览 115 子目录（弹框逐级选择）
  if (msg.type === "list115Dirs") {
    list115SubDirs(String(msg.cid || "0"))
      .then((r) => sendResponse({ ok: true, cid: String(msg.cid || "0"), dirs: r.dirs, total: r.total }))
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true;
  }

  // 目录匹配：判断当前页番号是否在选中目录中（多目录并集；目录番号集合带缓存）
  if (msg.type === "matchDirCodes") {
    const cids = Array.isArray(msg.cids)
      ? msg.cids.map((c) => String(c || ""))
      : msg.cid
        ? [String(msg.cid)]
        : [];
    const codes = Array.isArray(msg.codes) ? msg.codes.map((c) => String(c || "")) : [];
    const forceCids = Array.isArray(msg.forceCids) ? msg.forceCids.map((c) => String(c || "")) : [];
    // 遍历子目录时的实时进度：节流后推送给发起请求的标签页（接收：dirProgress）
    const tabId = sender.tab && sender.tab.id;
    let lastProgressAt = 0;
    const progress = (p) => {
      if (!tabId) return;
      const now = Date.now();
      if (now - lastProgressAt < 600) return;
      lastProgressAt = now;
      try {
        chrome.tabs.sendMessage(
          tabId,
          {
            type: "dirProgress",
            dirsVisited: (p && p.dirsVisited) || 0,
            entriesCount: (p && p.entriesCount) || 0,
            cid: (p && p.cid) || "",
          },
          () => {
            void chrome.runtime.lastError;
          }
        );
      } catch (e) {
        /* ignore */
      }
    };
    matchDirCodesMulti(cids, codes, {
      force: !!msg.force,
      forceCids,
      recursive: !!msg.recursive,
      progress,
    })
      .then((r) => {
        if (r && r.recursive) {
          appendLog(
            r.truncated ? "info" : "info",
            "目录匹配（含子目录）：目录 " + cids.length + " 个，番号 " + (r.codesCount || 0) +
              " 个" + (r.truncated ? "（达到遍历上限，已截断）" : "")
          );
        }
        sendResponse(r);
      })
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true;
  }

  // 清理副本预览：搜索 115，返回「不在所选目录」的待移除清单（不删除）
  if (msg.type === "previewDirCleanup") {
    previewDirCleanup(msg.codes, msg.dirs)
      .then((r) => {
        if (r && r.ok) {
          appendLog(
            "info",
            "清理预览：番号 " + (msg.codes || []).length + " 个，待移除 " + (r.items || []).length +
              " 项，保留 " + (r.keepCount || 0) + " 项（所选目录子树 " + (r.allowedDirCount || 0) +
              " 个，云下载目录子树 " + (r.cloudDirCount || 0) + " 个）"
          );
        } else {
          appendLog("error", "清理预览失败：" + ((r && r.error) || "未知错误"));
        }
        sendResponse(r);
      })
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true;
  }

  // 清理副本执行：按 pid 分组批量 rb/delete（尽量少请求）
  if (msg.type === "executeDirCleanup") {
    executeDirCleanup(Array.isArray(msg.items) ? msg.items : [])
      .then((r) => {
        appendLog(
          r.ok ? "ok" : "error",
          "清理完成：移除 " + (r.removed || 0) + "/" + (r.total || 0) + " 项" +
            (r.groups ? "（" + r.groups + " 次删除请求）" : "") +
            (r.errors && r.errors.length ? "，失败 " + r.errors.length + " 组" : "")
        );
        sendResponse(r);
      })
      .catch((e) => sendResponse({ ok: false, error_msg: String(e && e.message ? e.message : e) }));
    return true;
  }

  // 内容脚本请求移除 115 文件/目录（弹框「115结果」标签页）
  if (msg.type === "remove115Files") {
    remove115Items(Array.isArray(msg.items) ? msg.items : [])
      .then((r) => {
        appendLog(r.ok ? "ok" : "error", "移除 115 文件：" + (r.ok ? "成功 " + r.removed + " 个" : "失败：" + r.error_msg));
        sendResponse(r);
      })
      .catch((e) => sendResponse({ ok: false, error_msg: String(e && e.message ? e.message : e) }));
    return true;
  }

  // 内容脚本查询自身标签页 id（用于批量转存互斥锁归属）
  if (msg.type === "getTabId") {
    sendResponse({ ok: true, tabId: sender && sender.tab && sender.tab.id != null ? sender.tab.id : null });
    return true;
  }

  // 内容脚本查询某标签页是否仍存在（批量转存旧锁是否可接管）
  if (msg.type === "isTabAlive") {
    const tabId = Number(msg.tabId);
    if (!tabId) {
      sendResponse({ ok: true, alive: false });
      return true;
    }
    try {
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError || !tab) sendResponse({ ok: true, alive: false });
        else sendResponse({ ok: true, alive: true });
      });
    } catch (e) {
      sendResponse({ ok: true, alive: true });
      return true;
    }
    return true;
  }

  // 内容脚本请求：批量转存结束后的桌面通知（点击通知可聚焦原标签页）
  if (msg.type === "notifyBatchDone") {
    try {
      const title = String(msg.title || "批量转存完成");
      const message = String(msg.message || "");
      const tabId = msg.tabId != null ? Number(msg.tabId) : null;
      const id = "m115-batch-" + Date.now() + "-" + Math.floor(Math.random() * 1000);
      if (tabId) batchNotifyTabs.set(id, tabId);
      chrome.notifications.create(
        id,
        {
          type: "basic",
          iconUrl: chrome.runtime.getURL("icon128.png"),
          title,
          message,
          priority: 2,
          requireInteraction: true, // 保持显示直到用户处理/关闭，避免一闪而过（Windows 有效；macOS 按系统行为）
        },
        (nid) => {
          const err = chrome.runtime.lastError;
          if (err && tabId) batchNotifyTabs.delete(id);
          appendLog(err ? "error" : "ok", "桌面通知" + (err ? "失败：" + err.message : "已发送：" + title));
          sendResponse({ ok: !err, id: nid || id, error: err ? err.message : "" });
        }
      );
    } catch (e) {
      sendResponse({ ok: false, error: String(e && e.message ? e.message : e) });
    }
    return true;
  }

  // 内容脚本请求短评 HTML 失败时的后台兜底（CSP/CORS 场景），如 /reviews/lastest
  if (msg.type === "fetchHtml") {
    fetchHtmlForContent(String(msg.url || ""))
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true;
  }

  if (msg.type === "getLog") {
    getLog().then((log) => sendResponse({ ok: true, log: log.slice().reverse() })); // 最新的在最上面
    return true;
  }

  // 内容脚本在 fetch 图片前调用：注册 DNR 注入（Referer = 当前页面地址），
  // 确保图片请求携带正确的来源（javbus 等要求 Referer 等于页面完整地址）
  if (msg.type === "registerImageHeaders") {
    dnrInjectHeaders(msg.url, msg.referer || "", "", false)
      .then((ruleId) => sendResponse({ ok: !!ruleId, ruleId: ruleId || null }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === "unregisterImageHeaders") {
    dnrRemoveHeaders(msg.ruleId);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "clearLog") {
    clearLog().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "logEvent") {
    appendLog("info", "[页面] " + (msg.msg || ""));
    sendResponse({ ok: true });
    return true;
  }
});

// 桌面通知：点击 → 关闭通知并聚焦原标签页；关闭 → 清理映射
try {
  chrome.notifications.onClicked.addListener((id) => {
    try {
      chrome.notifications.clear(id);
    } catch (e) {
      /* ignore */
    }
    const tabId = batchNotifyTabs.get(id);
    batchNotifyTabs.delete(id);
    if (!tabId) return;
    try {
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError || !tab) return;
        try {
          chrome.tabs.update(tabId, { active: true });
          if (tab.windowId != null) chrome.windows.update(tab.windowId, { focused: true });
        } catch (e) {
          /* ignore */
        }
      });
    } catch (e) {
      /* ignore */
    }
  });
  chrome.notifications.onClosed.addListener((id) => {
    batchNotifyTabs.delete(id);
  });
} catch (e) {
  /* ignore */
}

/* ================= 启动清理 ================= */

// SW 启动时清理遗留的 DNR 会话规则（id >= 11501 是本扩展创建的）：
// 防止 SW 被回收等导致删除失败、规则残留，进而干扰对应域名上的页面图片等请求
(async function cleanupStaleDnrRules() {
  try {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    const stale = rules.filter((r) => Number(r.id) >= 11501).map((r) => r.id);
    if (stale.length) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: stale });
      console.log("[115磁力助手] 已清理遗留 DNR 规则 " + stale.length + " 条");
    }
  } catch (e) {
    /* ignore */
  }
})();
