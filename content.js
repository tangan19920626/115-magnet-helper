/**
 * 115 磁力分析助手 - 内容脚本
 *
 * 在 javdb / javbus 页面注入右上角「分析」按钮：
 *  1. 点击后分析页面内所有磁力链接（提取名称 + 大小，按大小从大到小排序）
 *  2. 同时从网页内容中获取「以字母/数字开头的完整标题」（磁力链接文字 / dn /
 *     title 类元素 / 标题元素等，不使用 document.title），显示在弹框最上面
 *  3. 弹框按行展示，每条带「转存」按钮；无磁力链接时提示「无资源」
 *  4. 点击「转存」→ 后台使用 115 Cookie 调用 add_task_url；同时把页面图片字节
 *     交给后台上传到 115；转存成功后后台轮询下载完成，进入“云下载”目录把最大
 *     文件重命名为网页内容标题，并把图片移动到对应目录，进度通过 jobUpdate 气泡提示
 *  5. 页面加载完成后自动查重：若 115 已存在，按钮文字替换为「番号xxx已存在」
 *
 * 所有 UI 都放在 Shadow DOM 中，避免被页面样式干扰。
 */
(() => {
  "use strict";
  if (window.__MAGNET115_INJECTED__) return;
  window.__MAGNET115_INJECTED__ = true;

  // 生效域名：javdb 及数字镜像域名（javdb.com / javdb581.com / javdb123.com …）、
  // javbus 同类域名。Chrome match pattern 无法表达 "javdb+数字.com"，
  // 因此 manifest 在所有 http/https 站点注册内容脚本，这里按域名正则过滤。
  function isJavdbHost(h) {
    return /(^|\.)javdb\d*\.com$/i.test(h || "");
  }
  function isJavbusHost(h) {
    return /(^|\.)javbus\d*\.com$/i.test(h || "");
  }
  if (!isJavdbHost(location.hostname) && !isJavbusHost(location.hostname)) return;

  /* ================= 工具函数 ================= */

  /** 从 magnet 链接中提取参数（兼容无 ? 号或大小写差异） */
  function getParam(href, key) {
    try {
      const re = new RegExp("[?&]" + key + "=([^&#]+)", "i");
      const m = href.match(re);
      return m ? decodeURIComponent(m[1]) : null;
    } catch (e) {
      return null;
    }
  }

  /** 字节数格式化 */
  function formatBytes(bytes) {
    if (!isFinite(bytes) || bytes < 0) return "未知大小";
    if (bytes < 1024) return bytes + " B";
    const units = ["KB", "MB", "GB", "TB", "PB"];
    let v = bytes;
    let i = -1;
    do {
      v /= 1024;
      i++;
    } while (v >= 1024 && i < units.length - 1);
    return v.toFixed(2) + " " + units[i];
  }

  /** 把 "2.10 GB" 之类的文本解析成字节数；解析失败返回 -1 */
  function parseSizeBytes(text) {
    const m = String(text || "").match(/^([\d.]+)\s*(B|KB|MB|GB|TB)$/i);
    if (!m) return -1;
    const n = parseFloat(m[1]);
    const mult = { B: 1, KB: 1024, MB: 1048576, GB: 1073741824, TB: 1099511627776 }[m[2].toUpperCase()];
    return Math.round(n * mult);
  }

  /** 提取下载链接对应的大小（magnet：xl 参数 / 附近文本；ed2k：链接中的大小字段） */
  function extractSize(href, a, type) {
    if (type === "ed2k") {
      // ed2k://|file|名称|大小|哈希|/
      const m = href.match(/^ed2k:\/\/\|file\|[^|]*\|(\d+)\|/i);
      if (m) return formatBytes(parseInt(m[1], 10));
      return "未知大小";
    }
    const xl = getParam(href, "xl");
    if (xl && /^\d+$/.test(xl)) return formatBytes(parseInt(xl, 10));
    if (a.title) {
      const m = a.title.match(/(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)(?:\/s)?/i);
      if (m) return m[1] + " " + m[2].toUpperCase();
    }
    let node = a;
    for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
      const m = (node.textContent || "").match(/(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)(?:\/s)?/i);
      if (m) return m[1] + " " + m[2].toUpperCase();
    }
    return "未知大小";
  }

  /**
   * 提取下载链接对应的日期（用户规范）：从链接所在行/附近文本中匹配日期，
   * 支持 2024-05-01 / 2024/05/01 / 2024.05.01（可带 HH:MM）与 2024年5月1日 格式。
   * 逐层向上查找，取最近一层含日期的元素（如 javbus 表格的「分享日期」列、磁力行）。
   * 找不到返回 ""
   */
  function extractDate(a) {
    const DATE_RE = /(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?|\d{4}年\d{1,2}月\d{1,2}日)/;
    if (!a) return "";
    if (a.title) {
      const m = a.title.match(DATE_RE);
      if (m) return m[1];
    }
    const self = (a.textContent || "").trim();
    if (self) {
      const m = self.match(DATE_RE);
      if (m) return m[1];
    }
    let node = a;
    for (let depth = 0; node && depth < 5; depth++, node = node.parentElement) {
      const m = (node.textContent || "").match(DATE_RE);
      if (m) return m[1];
    }
    return "";
  }

  /** 提取下载链接名称（magnet：dn 参数 / 链接文本；ed2k：链接中的文件名） */
  function extractName(href, a, type) {
    if (type === "ed2k") {
      const m = href.match(/^ed2k:\/\/\|file\|([^|]+)\|/i);
      if (m && m[1]) {
        try {
          return decodeURIComponent(m[1]);
        } catch (e) {
          return m[1];
        }
      }
      const text = (a.textContent || "").trim().replace(/\s+/g, " ");
      return text || "未知名称";
    }
    const dn = getParam(href, "dn");
    if (dn) return dn;
    const text = (a.textContent || "").trim().replace(/\s+/g, " ");
    // 链接文本若本身就是 magnet/ed2k URL（如短评里只贴了链接），不作为名称
    if (text && !/^(magnet:|ed2k:)/i.test(text)) return text;
    return "未知名称";
  }

  /** 去重 key：优先按 BTIH/ed2k 哈希，其次按完整链接 */
  function keyOf(href) {
    const m2 = href.match(/^ed2k:\/\/\|file\|[^|]*\|\d*\|([0-9a-fA-F]+)\|/);
    if (m2) return "ed2k:" + m2[1].toLowerCase();
    const xt = getParam(href, "xt") || "";
    const m = xt.match(/urn:btih:([a-zA-Z0-9]+)/i);
    if (m) return "btih:" + m[1].toLowerCase();
    return href;
  }

  /**
   * 从指定容器内解析番号（用户规范）：
   *  1) 容器内的 <savdiv class="sav-id">（javdb/javbus 常见形式）
   *  2) 容器内形如 "字母-数字" 的子元素文本（如 <strong>FNS-260</strong>，部分页面
   *     番号直接放在普通 strong 里、没有 sav-id）
   *  3) 容器自身的可见文本开头若是番号格式也接受
   * 返回番号字符串，找不到返回 ""
   */
  function codeFromContainer(container) {
    if (!container || !isVisibleEl(container)) return "";
    // 1) 容器内的 .sav-id
    for (const sav of container.querySelectorAll(".sav-id")) {
      if (!isVisibleEl(sav)) continue;
      const t = (visibleTextOf(sav) || "").trim();
      const m = t.match(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/);
      if (m) return m[0];
    }
    // 2) 容器内直接子元素：文本以 "字母-数字" 开头（跳过标题元素本身）
    for (const child of container.children) {
      if (!isVisibleEl(child)) continue;
      if (child.classList && child.classList.contains("current-title")) continue;
      const t = (visibleTextOf(child) || "").trim();
      const m = t.match(/^([A-Za-z]+-\d+)\b/);
      if (m) return m[1];
    }
    // 3) 容器自身文本开头
    const self = (visibleTextOf(container) || "").trim();
    const m2 = self.match(/^([A-Za-z]+-\d+)\b/);
    if (m2) return m2[1];
    return "";
  }

  /**
   * 获取页面上权威的番号（用户规范）：
   * 优先从「标题区域」解析（避免命中页面里其它影片的 sav-id，如相关推荐卡片）：
   *  1) .current-title 所在的标题标签 / 父容器内的番号
   *  2) 常见标题容器 h1/h2.title 内的番号
   *  3) 页面上任意可见的 .sav-id（优先位于标题标签内的）
   */
  function getSavIdCode() {
    // 1) 标题区域（.current-title 所在容器）
    const titleEl = document.querySelector(".current-title");
    if (titleEl && isVisibleEl(titleEl)) {
      const heading = titleEl.closest("h1,h2,h3,h4,h5,h6");
      const code = codeFromContainer(heading || titleEl.parentElement);
      if (code) return code;
    }
    // 2) 常见标题容器
    for (const sel of ["h1.title", "h2.title", "h1", "h2"]) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisibleEl(el)) continue;
        const code = codeFromContainer(el);
        if (code) return code;
      }
    }
    // 3) 任意可见 .sav-id（优先位于标题标签内的）
    const savList = [...document.querySelectorAll(".sav-id")].filter(isVisibleEl);
    const inHeading = savList.find((el) => el.closest("h1,h2,h3,h4,h5,h6"));
    const pick = inHeading || savList[0];
    if (pick) {
      const t = (pick.textContent || "").trim();
      const m = t.match(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/);
      if (m) return m[0];
      if (t) return t;
    }
    return "";
  }

  /**
   * 元素是否可见（用户规范）：带 display:none 或其祖先被隐藏的元素不参与标题解析。
   * 用 getClientRects 判断，可同时覆盖自身 display:none 与隐藏祖先的情况。
   */
  function isVisibleEl(el) {
    try {
      if (!el || typeof el.getClientRects !== "function") return false;
      return el.getClientRects().length > 0;
    } catch (e) {
      return true; // 判断出错时不排除，避免误伤
    }
  }

  /**
   * 取元素内「可见文本」（用户规范）：递归拼接文本节点，跳过 display:none 的后代
   * 以及 script/style/noscript。textContent 会把隐藏元素（如 javdb 的
   * <span class="origin-title" style="display:none">）的文字也算进来，必须避免。
   */
  function visibleTextOf(el) {
    if (!el || !isVisibleEl(el)) return "";
    let out = "";
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          out += child.nodeValue || "";
        } else if (child.nodeType === 1) {
          const tag = child.tagName;
          if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") continue;
          // 忽略本插件插入的「【已存在】」标记，避免污染标题（尤其 javbus 详情页 h3 标题）
          if (child.classList && child.classList.contains("m115-dirmark")) continue;
          if (!isVisibleEl(child)) continue;
          walk(child);
        }
      }
    };
    try {
      walk(el);
    } catch (e) {
      return "";
    }
    return out.replace(/\s+/g, " ").trim();
  }

  /**
   * 站点专属标题候选（用户规范）：
   *  - javdb.com：格式为「番号 + 标题内容」，即同容器内
   *    <savdiv class="sav-id">（番号，如 IPX-883）或形如 <strong>FNS-260</strong> 的元素
   *    + 标题内容 → "IPX-883 标题"；
   *    标题内容优先取同容器内的 .origin-title（原標題，虽被 display:none 隐藏但正是
   *    要用的文本；current-title 可能是中文译名），没有时才用 .current-title 自身文本
   *  - javbus.com：<h3> 内含 <savdiv class="sav-id infoFirst">（番号）+ 标题文字，
   *    取 h3 的可见文本 → "START-607 おねだり...恋渕ももな"
   *  - 优先级：番号+标题组合（javdb）→ 标题标签(h1~h6)可见文本 → 父元素可见文本
   */
  function getSiteSpecificTitleCandidates() {
    const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
    const withCode = [];      // 番号 + 标题内容（javdb）
    const headingBased = [];  // 标题标签(h1~h6)的可见文本
    const nonHeading = [];    // 父元素可见文本（列表页兜底）

    // 1) .current-title：标题内容优先取同一容器内的 .origin-title（原標題，javdb 用
    //    display:none 隐藏它、点击「顯示原標題」才显示；此时 current-title 可能是
    //    中文译名，应使用原标题），没有 .origin-title 时才用 current-title 自身文本；
    //    再在前面补上同一容器内的番号 → "IPX-883 标题"
    for (const el of document.querySelectorAll(".current-title")) {
      if (!isVisibleEl(el)) continue;
      const heading = el.closest("h1,h2,h3,h4,h5,h6");
      const scope = heading || el.parentElement || document;
      // 原标题（<span class="origin-title">，被隐藏但正是要用的文本）
      let originText = "";
      const originEl = scope.querySelector ? scope.querySelector(".origin-title") : null;
      if (originEl) originText = clean(originEl.textContent || "");
      let t = originText || clean(visibleTextOf(el));
      if (!t) continue;
      const code = codeFromContainer(scope);
      if (code && t.indexOf(code) !== 0) t = code + " " + t;
      withCode.push(t);
    }
    // 2) .sav-id 所在标题标签 / 父元素的可见文本（javbus h3 等）
    for (const el of document.querySelectorAll(".sav-id")) {
      if (!isVisibleEl(el)) continue;
      const heading = el.closest("h1,h2,h3,h4,h5,h6");
      const container = heading || el.parentElement;
      if (!container || !isVisibleEl(container)) continue;
      const t = clean(visibleTextOf(container));
      if (t && /^[A-Za-z0-9]/.test(t)) {
        (heading ? headingBased : nonHeading).push(t);
      }
    }
    const dedupe = (arr) => arr.filter((t, i) => arr.indexOf(t) === i);
    // 优先「番号 + 标题」；其次标题标签；最后父元素
    if (dedupe(withCode).length) return dedupe(withCode);
    if (dedupe(headingBased).length) return dedupe(headingBased);
    return dedupe(nonHeading);
  }

  /**
   * 站点专属图片地址（用户规范）：
   *  - javdb（含 javdb+数字 镜像域名）：div.video-meta-panel 内部的图片地址
   *  - javbus（含 javbus+数字 镜像域名）：a.bigImage 内部的图片地址，
   *    相对路径拼接在当前页面 origin 之后（即 https://www.javbus.com 或镜像域名）
   * 兼容懒加载：img 的 data-src / data-original / data-lazy-src 等属性
   */
  function getSiteSpecificImageUrl() {
    const host = location.hostname.toLowerCase();
    const imgSrc = (img) =>
      (img &&
        (img.currentSrc ||
          img.src ||
          img.getAttribute("data-src") ||
          img.getAttribute("data-original") ||
          img.getAttribute("data-lazy-src"))) ||
      "";
    if (isJavdbHost(host)) {
      const panel = document.querySelector("div.video-meta-panel");
      if (panel) {
        const img = panel.querySelector("img");
        if (img) return imgSrc(img) || null;
      }
    }
    if (isJavbusHost(host)) {
      const a = document.querySelector("a.bigImage");
      if (a) {
        const img = a.querySelector("img");
        let src = imgSrc(img) || a.getAttribute("href") || "";
        if (!src) return null;
        if (/^\/\//.test(src)) src = "https:" + src;
        else if (/^\//.test(src)) src = location.origin + src;
        return src;
      }
    }
    return null;
  }

  /** 从图片 URL 中提取扩展名（如 .jpg），没有则返回空串 */
  function getImageExtension(url) {
    try {
      const path = String(url || "").split(/[?#]/)[0];
      const m = path.match(/\.(jpe?g|png|gif|webp|bmp|svg|heic|dng)$/i);
      return m ? m[0] : "";
    } catch (e) {
      return "";
    }
  }

  /** 从图片 URL 取原始文件名（含扩展名），下载/上传时保持不重命名 */
  function getImageOriginalName(url) {
    try {
      const path = String(url || "").split(/[?#]/)[0];
      const name = decodeURIComponent(path.split("/").pop() || "");
      return name || "image.jpg";
    } catch (e) {
      return "image.jpg";
    }
  }

  /** 清理用于文件名的非法字符 */
  function sanitizeTitleForFile(name) {
    return (
      String(name || "")
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, " ")
        .replace(/\s+/g, " ")
        .replace(/^[. ]+|[. ]+$/g, "")
        .slice(0, 100) || "未命名"
    );
  }

  /**
   * 判断按空格分出的某一段是否「整体被小括号包含」（仅全角/半角圆括号 （）()，
   * 不判断【】等其它括号）：
   * 段内所有字符都必须落在小括号内（如 "（ブルーレイディスク）"、"（A）（B）"），
   * 括号配对完整且正确；有任何普通字符在括号外则不算。
   */
  function isFullyBracketedSegment(seg) {
    if (!seg) return false;
    const matchOpen = { "（": "）", "(": ")" };
    const matchClose = { "）": "（", ")": "(" };
    const stack = [];
    for (let i = 0; i < seg.length; i++) {
      const ch = seg[i];
      if (matchOpen[ch]) {
        stack.push(matchOpen[ch]);
      } else if (matchClose[ch]) {
        if (!stack.length || stack[stack.length - 1] !== ch) return false;
        stack.pop();
      } else if (!stack.length) {
        return false; // 普通字符在括号外 → 不是整体被括号包含
      }
    }
    return stack.length === 0;
  }

  /** 标题按空格分段：找到第一段整体被括号包住的段，去掉该段及其后的全部内容 */
  function cutAtBracketedSegment(t) {
    const segs = String(t || "").split(" ");
    for (let i = 0; i < segs.length; i++) {
      if (isFullyBracketedSegment(segs[i])) {
        return segs.slice(0, i).join(" ").trim();
      }
    }
    return t;
  }

  /**
   * 去掉标题末尾的括号及括号里的内容（用户规范）：如 "标题（ブルーレイディスク）" → "标题"；
   * 连续多个末尾括号依次全部去掉（"标题（A）（B）" → "标题"）。
   * **仅判断小括号（全角/半角圆括号 （）()），不判断【】等其它括号**。支持嵌套括号匹配。
   * 同时去掉标题末尾含「生写真」的内容（用户规范 A）：
   *  - 最后一个空格后的内容包含「生写真」或「写真付き/写真付」→ 去掉该段
   *    （如 "标题 生写真3枚付き" → "标题"、"标题 パンティと生写真付き" → "标题"、
   *    "标题 パンティと写真付き" → "标题"、"标题 巨乳と生写真付き" → "标题"）；
   *  - 末尾固定文案「生写真3枚セット」（无空格时，规则同括号）；
   * 按空格分段后，若某一段整体被小括号包住（如 "（ブルーレイディスク）"），
   * 则去掉该段及其后的全部内容（如 "标题 （ブルーレイディスク） 特典" → "标题"）。
   * 以上规则循环处理（可交替出现），直到不再变化。
   * 若全部去掉后为空，则返回原字符串。
   */
  function stripTrailingBrackets(title) {
    let t = String(title || "").trim();
    const pairs = {
      ")": "(",
      "）": "（",
    };
    const suffixRe = /生写真[3３]枚セット$/;
    const original = t;
    for (let guard = 0; guard < 30; guard++) {
      const before = t;
      // 1) 末尾固定文案「生写真3枚セット」（无空格时）
      t = t.replace(suffixRe, "").trim();
      // 2) 最后一个空格后的内容包含「生写真」或「写真付き/写真付」→ 去掉该段（含前面的空格）
      const sp = t.lastIndexOf(" ");
      if (sp >= 0) {
        const seg = t.slice(sp + 1);
        if (seg.includes("生写真") || /写真付/.test(seg)) {
          t = t.slice(0, sp).trim();
        }
      }
      // 3) 末尾括号（支持嵌套）
      const last = t.slice(-1);
      const open = pairs[last];
      if (open) {
        let depth = 0;
        let idx = -1;
        for (let i = t.length - 1; i >= 0; i--) {
          const ch = t[i];
          if (ch === last) depth++;
          else if (ch === open) {
            depth--;
            if (depth === 0) {
              idx = i;
              break;
            }
          }
        }
        if (idx >= 0) t = t.slice(0, idx).trim();
      }
      // 4) 按空格分段：某段整体被括号包住 → 去掉该段及其后全部内容
      t = cutAtBracketedSegment(t);
      if (t === before) break; // 已无可去掉的内容
    }
    return t || original;
  }

  /**
   * 从网页内容中获取「以字母/数字开头的完整标题」（不使用 document.title）：
   * 按优先级收集候选文本——站点专属（sav-id / current-title 所在标题容器）→
   * title 类元素 / 标题元素 / 普通链接 / 文本块。
   * 下载链接（magnet / ed2k）相关的文字一律不作为标题候选（避免 ed2k 磁力变成标题），
   * display:none（或隐藏祖先内）的元素也不解析（用户规范），
   * 每类取最长的一个，按优先级返回。
   */
  function getContentTitle() {
    const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
    const isTitleLike = (t) => t.length >= 4 && t.length <= 300 && /^[A-Za-z0-9]/.test(t);
    // 下载链接特征：ed2k 文件链接 / magnet 链接
    const isDownloadish = (t) => /ed2k:\/\/\|file\|/i.test(t) || /^magnet:\?/i.test(t);

    const siteTexts = getSiteSpecificTitleCandidates();
    const titleElTexts = [];
    const headingTexts = [];
    const linkTexts = [];
    const blockTexts = [];

    // 1) title/name 类元素（跳过 display:none 的）
    for (const el of document.querySelectorAll(
      '[id*="title" i], [class*="title" i], [itemprop="name"], [class*="subject" i], [class*="name" i]'
    )) {
      if (!isVisibleEl(el)) continue;
      const t = clean(el.textContent);
      if (t) titleElTexts.push(t);
    }
    // 2) 标题元素（跳过 display:none 的）
    for (const el of document.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
      if (!isVisibleEl(el)) continue;
      const t = clean(el.textContent);
      if (t) headingTexts.push(t);
    }
    // 3) 普通链接文字（排除 magnet/ed2k 下载链接与隐藏元素）
    for (const a of document.querySelectorAll("a")) {
      if (/^(magnet|ed2k):/i.test(a.getAttribute("href") || "")) continue;
      if (!isVisibleEl(a)) continue;
      const t = clean(a.textContent);
      if (t) linkTexts.push(t);
    }
    // 4) 文本块（跳过 display:none 的）
    for (const el of document.querySelectorAll("p, td, li, article, section")) {
      if (!isVisibleEl(el)) continue;
      const t = clean(el.textContent);
      if (t) blockTexts.push(t);
    }

    const longest = (arr, filter) =>
      arr
        .filter(filter || isTitleLike)
        .filter((t) => !isDownloadish(t))
        .sort((a, b) => b.length - a.length)[0] || "";
    // 站点专属标题（.current-title 自身文本 / sav-id 所在容器可见文本）：
    // 不强制以字母/数字开头（javdb 的真实标题可能是日文等），仅限制长度
    const isSiteTitle = (t) => t.length >= 3 && t.length <= 300;
    const raw =
      longest(siteTexts, isSiteTitle) ||
      longest(titleElTexts) ||
      longest(headingTexts) ||
      longest(linkTexts) ||
      longest(blockTexts) ||
      "";
    // 去掉末尾括号及括号里的内容（如 javdb 的「（ブルーレイディスク）」）
    return stripTrailingBrackets(raw);
  }

  /** 支持的下载链接前缀：magnet 磁力、ed2k 电驴 */
  const LINK_PREFIXES = ["magnet:", "ed2k:"];
  // 下载链接特征正则：ed2k 大小字段可省略，结尾可带 "/"
  const LINK_RE = /(ed2k:\/\/\|file\|[^|]+\|\d*\|[0-9a-fA-F]+\|\/?|magnet:\?[^\s"'<>]+)/gi;
  const LINK_HINT_RE = /(ed2k:\/\/\|file\||magnet:\?)/i;

  /** 清理提取出的 URL 尾部标点 */
  function cleanLinkUrl(url) {
    return String(url || "").trim().replace(/[,.;:)\]}>"'、。，]+$/, "");
  }

  /**
   * 从文本节点中提取下载链接（magnet / ed2k）
   * 部分页面动态加载的内容里，ed2k 磁力可能以纯文本或非标准锚点展示
   * （如 href="javascript:void(0)"、URL 直接写在文字里）。
   * doc 可指定（用于扫描同源 iframe）。
   */
  function extractTextLinks(doc) {
    const root = (doc || document).body || (doc || document).documentElement;
    const found = [];
    try {
      const walker = (doc || document).createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const text = node.nodeValue || "";
        if (!LINK_HINT_RE.test(text)) continue;
        LINK_RE.lastIndex = 0;
        let m;
        while ((m = LINK_RE.exec(text))) {
          const url = cleanLinkUrl(m[0]);
          if (url) found.push({ url, el: node.parentElement });
        }
      }
    } catch (e) {
      /* ignore */
    }
    return found;
  }

  /** 从元素的 data-* 属性中提取下载链接（如 data-clipboard-text 复制按钮） */
  function extractAttrLinks(doc) {
    const found = [];
    try {
      const els = (doc || document).querySelectorAll(
        "[data-clipboard-text], [data-url], [data-link], [data-magnet], [data-ed2k]"
      );
      for (const el of els) {
        for (const attr of ["data-clipboard-text", "data-url", "data-link", "data-magnet", "data-ed2k"]) {
          const v = el.getAttribute(attr);
          if (v && /^(magnet:|ed2k:)/i.test(v.trim())) found.push({ url: v.trim(), el });
        }
      }
    } catch (e) {
      /* ignore */
    }
    return found;
  }

  /**
   * 从容器元素的 textContent 中提取下载链接：
   * URL 可能被标签拆成多段（如 <span>ed2k://|file|名字</span><span>|大小|哈希|/</span>），
   * 单个文本节点扫不到，textContent 拼接后可以匹配。
   */
  function extractContainerLinks(doc) {
    const found = [];
    try {
      const els = (doc || document).querySelectorAll(
        "a, p, td, li, div, span, article, section, blockquote, pre, code"
      );
      for (const el of els) {
        const t = el.textContent || "";
        if (!t || t.length > 1000) continue; // 跳过超大容器（其子元素会单独扫描），控制性能
        if (!LINK_HINT_RE.test(t)) continue;
        if (el.querySelector && el.querySelector("a[href^='magnet:'], a[href^='ed2k:']")) continue; // 锚点已覆盖，避免重复
        LINK_RE.lastIndex = 0;
        let m;
        while ((m = LINK_RE.exec(t))) {
          const url = cleanLinkUrl(m[0]);
          if (url) found.push({ url, el });
        }
      }
    } catch (e) {
      /* ignore */
    }
    return found;
  }

  /** 从一条链接解析出列表项（名称/大小/日期/字节数） */
  function buildItem(href, el) {
    href = String(href || "").trim();
    if (!href) return null;
    const type = /^magnet:/i.test(href) ? "magnet" : /^ed2k:/i.test(href) ? "ed2k" : "";
    if (!type) return null;
    const sizeText = extractSize(href, el, type);
    const xl = type === "magnet" ? getParam(href, "xl") : null;
    return {
      url: href,
      name: extractName(href, el, type),
      size: sizeText,
      date: extractDate(el),
      bytes: xl && /^\d+$/.test(xl) ? parseInt(xl, 10) : parseSizeBytes(sizeText),
    };
  }

  /** 从文档（页面 / DOMParser 解析出的评论 HTML / iframe）收集所有下载链接 */
  function collectLinksFromDoc(doc) {
    const finds = [];
    // 1) 标准锚点链接
    for (const p of LINK_PREFIXES) {
      for (const a of doc.querySelectorAll('a[href^="' + p + '" i]')) {
        finds.push({ href: a.getAttribute("href"), el: a });
      }
    }
    // 2) 文本节点中的链接
    for (const it of extractTextLinks(doc)) finds.push({ href: it.url, el: it.el });
    // 3) data-* 属性中的链接
    for (const it of extractAttrLinks(doc)) finds.push({ href: it.url, el: it.el });
    // 4) 容器 textContent 中的链接（URL 被标签拆开时）
    for (const it of extractContainerLinks(doc)) finds.push({ href: it.url, el: it.el });
    return finds;
  }

  /* ================= 短评/评论区的磁力链接（不在当前 DOM，需 GET /reviews/lastest） ================= */

  // 短评内容需请求「当前页面地址 + /reviews/lastest」获取（如 javdb.com/v/pkkrk → /v/pkkrk/reviews/lastest）
  let reviewCache = { url: "", items: [], loading: false, loaded: false };
  const MAX_REVIEW_PAGES = 5;

  /** 当前页面对应的短评分页地址 */
  function reviewUrlForPage() {
    const m = location.pathname.match(/^(\/v\/[^/]+)/);
    if (m) return location.origin + m[1] + "/reviews/lastest";
    return "";
  }

  /** 请求短评页面 HTML（内容脚本同源请求；被拦截时转后台兜底） */
  async function fetchHtmlMaybe(url) {
    try {
      const resp = await fetch(url, { credentials: "include" });
      if (resp.ok) return await resp.text();
    } catch (e) {
      /* 走后台兜底 */
    }
    try {
      const r = await sendMessage({ type: "fetchHtml", url });
      if (r && r.ok && typeof r.html === "string") return r.html;
      sendMessage({
        type: "logEvent",
        msg: "短评页面获取失败：" + ((r && r.error) || "未知错误") + "（" + url + "）",
      }).catch(() => {});
    } catch (e) {
      /* ignore */
    }
    return "";
  }

  /**
   * 判断短评内容（去掉磁力链接本身后）是否包含 ltx（不区分大小写，用户规范）。
   * 链接之前或之后的文字都算（如「…大佬們的ltx: ed2k://…」或「ed2k://… ltx破解来啦」）；
   * 磁力链接本身（URL 里的文字）不计入判断。
   */
  function reviewHasLtx(container, url) {
    try {
      if (!container || !url) return false;
      const strip = (s) => String(s || "").replace(/[\u200b-\u200d\u2060\ufeff]/g, "");
      let text = strip(container.textContent || "");
      const u = strip(url);
      if (u) text = text.split(u).join(" "); // 去掉磁力链接本身，仅检查其余内容
      return /ltx/i.test(text);
    } catch (e) {
      return false;
    }
  }

  /** 从短评 HTML 中解析所有磁力链接（翻页最多 MAX_REVIEW_PAGES 页）；fetcher 可自定义抓取（批量用） */
  async function fetchReviewItems(baseUrl, fetcher) {
    const seen = new Set();
    const items = [];
    let url = baseUrl;
    let ok = false;
    for (let page = 0; page < MAX_REVIEW_PAGES && url; page++) {
      const html = fetcher ? await fetcher(url) : await fetchHtmlMaybe(url);
      if (!html) break;
      ok = true;
      let doc = null;
      try {
        doc = new DOMParser().parseFromString(html, "text/html");
      } catch (e) {
        break;
      }
      if (!doc) break;
      for (const { href, el } of collectLinksFromDoc(doc)) {
        const h = String(href || "").trim();
        if (!h) continue;
        // 短评内部按完整链接去重：同一 ed2k 哈希但文件名不同的链接要分别展示
        if (seen.has(h)) continue;
        seen.add(h);
        const it = buildItem(h, el);
        if (it) {
          it.fromReview = true; // 标记来源：短评
          // 短评中磁力链接之后的内容包含 ltx（不区分大小写）→ 名称末尾追加 " LTX"
          try {
            const scope =
              (el &&
                el.closest &&
                (el.closest("div.content") ||
                  el.closest(".content") ||
                  el.closest("p") ||
                  el.closest("li") ||
                  el.closest("dd") ||
                  el.closest("dt.review-item") ||
                  el.closest(".review-item") ||
                  el.closest("article"))) ||
              el;
            if (
              reviewHasLtx(scope, h) &&
              !/ltx$/i.test(String(it.name || "").trim())
            ) {
              it.name = String(it.name || "") + " LTX";
            }
          } catch (e) {
            /* ignore */
          }
          items.push(it);
        }
      }
      // 下一页（a.pagination-next）
      let nextHref = "";
      try {
        const next = doc.querySelector("a.pagination-next[href]");
        if (next) nextHref = next.getAttribute("href") || "";
      } catch (e) {
        /* ignore */
      }
      url = nextHref ? new URL(nextHref, url).href : "";
    }
    return { ok, items };
  }

  /** 加载短评中的磁力链接（缓存；弹框打开时自动刷新列表） */
  async function loadReviewLinks() {
    const url = reviewUrlForPage();
    if (!url) return;
    if (reviewCache.loading) return;
    if (reviewCache.url === url && reviewCache.loaded) return; // 已缓存（含 0 条结果）
    // 失败后 10 秒内不重复请求（弹框打开期间定时器会自动重试）
    if (reviewCache.failedAt && Date.now() - reviewCache.failedAt < 10000) return;
    reviewCache = { url, items: [], loading: true, loaded: false, failedAt: 0 };
    const r = await fetchReviewItems(url);
    if (!r.ok) {
      // 失败：不缓存结果，记录时间用于冷却重试
      reviewCache = { url: "", items: [], loading: false, loaded: false, failedAt: Date.now() };
      return;
    }
    reviewCache = { url, items: r.items, loading: false, loaded: true, failedAt: 0 };
    sendMessage({
      type: "logEvent",
      msg: "短评磁力链接解析：" + r.items.length + " 个（" + url + "）",
    }).catch(() => {});
    // 弹框已打开：刷新列表（日志视图下只更新缓存，切回分析视图时会重新分析）
    if (panelOpen) {
      const list = refreshAnalysis();
      const rc = list ? list.filter((it) => it.fromReview).length : 0;
      const rn = r.items.map((it) => it.name || it.url).slice(0, 8).join(" | ");
      sendMessage({
        type: "logEvent",
        msg:
          "短评链接已并入列表：共 " + (list ? list.length : 0) + " 条（其中短评 " + rc + " 条；短评内容：" +
          (rn || "无") + "）",
      }).catch(() => {});
    }
  }

  /** 分析页面中所有下载链接（本页 + 短评缓存），按大小从大到小排序 */
  function analyzePage() {
    const items = [];
    const seen = new Set();
    const addItem = (href, el) => {
      const it = buildItem(href, el);
      if (!it) return;
      const key = keyOf(it.url);
      if (seen.has(key)) return;
      seen.add(key);
      items.push(it);
    };

    const scanDoc = (doc) => {
      for (const { href, el } of collectLinksFromDoc(doc)) addItem(href, el);
    };

    scanDoc(document);
    // 同源 iframe 内容（跨域 iframe 无法访问，跳过）
    for (const frame of document.querySelectorAll("iframe")) {
      let doc = null;
      try {
        doc = frame.contentDocument;
      } catch (e) {
        continue;
      }
      if (doc) scanDoc(doc);
    }

    // 合并已加载的短评磁力链接（来自 /reviews/lastest）
    // 短评中的链接一律作为独立条目展示（用户要求）；只有完整链接与页面已有条目
    // 完全相同时，才给原条目打上「短评」标记、不重复添加
    if (reviewCache.items && reviewCache.items.length) {
      for (const it of reviewCache.items) {
        const same = items.find((x) => x.url === it.url);
        if (same) {
          same.fromReview = true;
          continue;
        }
        items.push(it);
      }
    }

    items.sort((a, b) => b.bytes - a.bytes); // 从大到小；未知(-1)沉底
    return items;
  }

  /** blob URL 转 data URL（blob 无法被后台直接下载） */
  function blobToDataUrl(blobUrl) {
    return new Promise((resolve) => {
      fetch(blobUrl)
        .then((r) => r.blob())
        .then(
          (blob) =>
            new Promise((res2) => {
              const fr = new FileReader();
              fr.onload = () => res2(fr.result);
              fr.onerror = () => res2(null);
              fr.readAsDataURL(blob);
            })
        )
        .then(resolve)
        .catch(() => resolve(null));
    });
  }

  /**
   * 找出页面最大的图片（按渲染尺寸宽×高，优先已加载完成的真实尺寸）
   * 返回 { url }；找不到返回 null
   */
  async function findLargestImage() {
    // 0) 站点专属图片地址（javdb / javbus）优先
    const specific = getSiteSpecificImageUrl();
    if (specific) return await normalizeImageUrl(specific);

    const imgs = Array.from(document.images || []);
    const byArea = (list) =>
      list
        .filter(Boolean)
        .map((img) => {
          const area = (img.naturalWidth || 0) * (img.naturalHeight || 0);
          const w = img.width || img.naturalWidth || 0;
          const hh = img.height || img.naturalHeight || 0;
          const attrArea = w * hh;
          const src = img.currentSrc || img.src || "";
          return { img, area, attrArea, src };
        })
        .sort((a, b) => b.area - a.area);

    // 1) 已加载完成的图片，按真实尺寸（自然尺寸）取最大
    const loaded = byArea(imgs.filter((i) => i.naturalWidth > 0 && i.naturalHeight > 0));
    if (loaded.length) {
      // 优先 http(s) 的真实图片
      const pick =
        loaded.find((x) => /^https?:/i.test(x.src)) ||
        loaded.find((x) => x.src) ||
        loaded[0];
      return await normalizeImageUrl(pick.src);
    }

    // 2) 未加载完成的：按 width/height 属性估算
    const byAttr = byArea(imgs).sort((a, b) => b.attrArea - a.attrArea);
    if (byAttr.length) {
      const pick = byAttr.find((x) => /^https?:/i.test(x.src)) || byAttr.find((x) => x.src) || byAttr[0];
      if (pick && pick.src) return await normalizeImageUrl(pick.src);
    }
    return null;
  }

  /** 把候选图片 URL 规范化：blob: 转 data:，空值返回 null */
  async function normalizeImageUrl(src) {
    if (!src) return null;
    if (/^blob:/i.test(src)) {
      const dataUrl = await blobToDataUrl(src);
      return dataUrl ? { url: dataUrl } : null;
    }
    if (/^(https?:|data:)/i.test(src)) return { url: src };
    return null;
  }

  /** chrome.runtime.sendMessage 的 Promise 封装（处理 lastError） */
  function sendMessage(msg) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else resolve(resp);
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  /** 简单 DOM 构建器：h("div", { class: "x", text: "内容" }, child...) */
  function h(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === "class") node.className = v;
        else if (k === "text") node.textContent = v;
        else if (k === "title") node.title = v;
        else node.setAttribute(k, v);
      }
    }
    for (const c of children) {
      if (c == null) continue;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return node;
  }

  /* ================= 样式（Shadow DOM 内） ================= */
  const STYLE = `
    * { box-sizing: border-box; margin: 0; padding: 0; }

    .m115-fab {
      position: fixed; top: 16px; right: 16px; z-index: 2147483647;
      min-width: 76px; padding: 10px 20px;
      font: 600 14px/1 "PingFang SC","Microsoft YaHei",Arial,sans-serif;
      color: #fff; background: linear-gradient(135deg, #1677ff, #0958d9);
      border: none; border-radius: 22px;
      box-shadow: 0 4px 16px rgba(9, 88, 217, .45);
      cursor: grab; user-select: none;
      touch-action: none;
      transition: transform .15s ease, box-shadow .15s ease;
    }
    .m115-fab:hover { transform: translateY(-2px) scale(1.04); box-shadow: 0 6px 20px rgba(9,88,217,.55); }
    .m115-fab:active { transform: translateY(0) scale(.97); cursor: grabbing; }
    /* 查重状态：已存在（红） / 未保存（蓝） */
    .m115-fab.exists {
      background: linear-gradient(135deg, #ff4d4f, #cf1322);
      box-shadow: 0 4px 16px rgba(207, 19, 34, .45);
    }
    .m115-fab.exists:hover { box-shadow: 0 6px 20px rgba(207, 19, 34, .55); }
    .m115-fab.missing {
      background: linear-gradient(135deg, #40a9ff, #1677ff);
      box-shadow: 0 4px 16px rgba(22, 119, 255, .45);
    }
    .m115-fab.missing:hover { box-shadow: 0 6px 20px rgba(22, 119, 255, .55); }

    .m115-mask {
      position: fixed; inset: 0; z-index: 2147483646;
      background: rgba(0, 0, 0, .45);
    }

    .m115-panel {
      position: fixed; top: 50%; left: 50%;
      transform: translate(-50%, -50%);
      z-index: 2147483647;
      width: min(640px, calc(100vw - 32px));
      max-height: min(76vh, 600px);
      display: flex; flex-direction: column;
      background: #fff; color: #1f2329;
      border-radius: 14px;
      box-shadow: 0 12px 40px rgba(0, 0, 0, .3);
      font: 13px/1.6 "PingFang SC","Microsoft YaHei",Arial,sans-serif;
      overflow: hidden;
    }

    .m115-header {
      display: flex; align-items: center; gap: 10px;
      padding: 13px 16px;
      border-bottom: 1px solid #eee;
      background: #f7f9fc;
    }
    .m115-title { font-size: 15px; font-weight: 700; flex: 0 0 auto; }
    .m115-count { color: #1677ff; font-weight: 600; font-size: 12px; }
    .m115-cookie { flex: 1; text-align: right; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .m115-cookie.ok { color: #389e0d; }
    .m115-cookie.bad { color: #cf1322; }
    .m115-close {
      flex: 0 0 auto; width: 26px; height: 26px;
      border: none; border-radius: 50%;
      background: #e5e6eb; color: #4e5969;
      font-size: 15px; line-height: 1; cursor: pointer;
    }
    .m115-close:hover { background: #ff4d4f; color: #fff; }

    .m115-pagetitle {
      padding: 10px 16px;
      font-size: 13px; font-weight: 600; color: #1677ff;
      background: #eef6ff;
      border-bottom: 1px solid #e6f0ff;
      word-break: break-all;
    }
    .m115-pagetitle .m115-pt-label { color: #86909c; font-weight: 400; }

    .m115-imageinfo {
      padding: 8px 16px;
      font-size: 12px; color: #4e5969;
      background: #fbfdff;
      border-bottom: 1px solid #f0f2f5;
      word-break: break-all;
    }
    .m115-exists {
      padding: 8px 16px;
      font-size: 13px; font-weight: 600;
      border-bottom: 1px solid;
    }
    .m115-exists.exists { background: #fff1f0; color: #cf1322; border-bottom-color: #ffd4d2; }
    .m115-exists.missing { background: #e6f4ff; color: #1677ff; border-bottom-color: #bae0ff; }
    .m115-toolbtn {
      flex: 0 0 auto;
      padding: 4px 10px;
      border: 1px solid #d9d9d9; border-radius: 6px;
      background: #fff; color: #4e5969;
      font-size: 12px; cursor: pointer;
    }
    .m115-toolbtn:hover { border-color: #1677ff; color: #1677ff; }
    .m115-toolbtn.danger { color: #cf1322; }
    .m115-toolbtn.danger:hover { border-color: #cf1322; color: #cf1322; }
    .m115-tabs {
      display: flex; gap: 4px;
      padding: 8px 14px 0;
      border-bottom: 1px solid #e5e6eb;
      background: #fff;
    }
    .m115-tab {
      border: none; background: none;
      padding: 6px 12px; margin-bottom: -1px;
      font-size: 13px; color: #4e5969;
      cursor: pointer;
      border-bottom: 2px solid transparent;
    }
    .m115-tab:hover { color: #1677ff; }
    .m115-tab.active { color: #1677ff; border-bottom-color: #1677ff; font-weight: 600; }
    .m115-exbar {
      display: flex; align-items: center; justify-content: space-between;
      gap: 8px; padding: 4px 16px 8px;
    }
    .m115-extitle { flex: 1; min-width: 0; font-size: 12px; color: #4e5969; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .m115-removeall {
      flex: 0 0 auto;
      border: none; border-radius: 6px;
      padding: 5px 10px;
      background: #f53f3f; color: #fff;
      font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .m115-removeall:hover { background: #d9342b; }
    .m115-removeall:disabled { background: #b1b3b8; cursor: not-allowed; }
    .m115-btn.danger { background: #f53f3f; }
    .m115-btn.danger:hover { background: #d9342b; }
    .m115-panel.m115-tab-exists .m115-pagetitle,
    .m115-panel.m115-tab-exists .m115-exists,
    .m115-panel.m115-tab-exists .m115-imageinfo,
    .m115-panel.m115-tab-exists .m115-sortbar { display: none !important; }
    .m115-panel.m115-tab-dir .m115-pagetitle,
    .m115-panel.m115-tab-dir .m115-exists,
    .m115-panel.m115-tab-dir .m115-imageinfo,
    .m115-panel.m115-tab-dir .m115-sortbar { display: none !important; }
    .m115-dir-bar { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px 16px 8px; }
    .m115-dir-btn {
      border: 1px solid #d9d9d9; border-radius: 6px;
      background: #fff; color: #4e5969;
      padding: 4px 10px; font-size: 12px; cursor: pointer;
    }
    .m115-dir-btn:hover { border-color: #1677ff; color: #1677ff; }
    .m115-dir-btn.primary { border-color: #1677ff; color: #1677ff; background: #e6f4ff; font-weight: 600; }
    .m115-dir-btn.danger { color: #cf1322; border-color: #ffd4d2; }
    .m115-dir-btn:disabled { opacity: .55; cursor: not-allowed; }
    .m115-dir-info { padding: 4px 16px 6px; font-size: 12px; color: #4e5969; line-height: 1.7; }
    .m115-dir-selrow {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 6px;
      padding: 2px 0; border-bottom: 1px dashed #f0f0f0;
    }
    .m115-dir-selrow .m115-crumbbar { flex: 1; min-width: 0; padding: 1px 0; }
    .m115-dir-rowbtns { display: flex; gap: 4px; flex: 0 0 auto; }
    .m115-dir-rowbtns .m115-dir-btn { padding: 2px 8px; font-size: 11px; }
    .m115-dir-opt {
      display: flex; flex-wrap: wrap; align-items: center; gap: 2px 10px;
      padding: 4px 0 2px;
      font-size: 12px; color: #4e5969; line-height: 1.6;
    }
    .m115-hide-opt {
      display: inline-flex; align-items: center; gap: 3px;
      font-size: 12px; color: #4e5969; cursor: pointer;
    }
    .m115-batch-ltx {
      display: inline-flex; align-items: center; gap: 3px;
      font-size: 12px; color: #4e5969; cursor: pointer; user-select: none;
    }
    .m115-batch-ltx input[type="checkbox"] { margin: 0; }
    .m115-dir-tip { font-size: 11px; color: #86909c; padding-top: 2px; }
    .m115-cleanlist {
      max-height: 240px; overflow-y: auto;
      border: 1px solid #f0f0f0; border-radius: 6px;
      padding: 4px 6px; margin: 4px 0; background: #fafbfc;
    }
    .m115-cleanhead {
      display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #1d2129;
      position: sticky; top: 0; z-index: 3; background: #fff; padding: 2px 0 4px;
    }
    .m115-cleangroup { border-top: 1px dashed #eef0f3; padding-top: 3px; margin-top: 3px; }
    .m115-cleangroup:first-child { border-top: none; margin-top: 0; padding-top: 0; }
    .m115-cleanheadrow { display: flex; align-items: center; gap: 4px; }
    .m115-cleanheadrow input[type="checkbox"] { flex: none; margin: 0; }
    .m115-cleandir {
      font-size: 12px; font-weight: 600; color: #1d2129;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .m115-cleanrow {
      display: flex; align-items: center; gap: 4px;
      font-size: 11px; color: #4e5969; line-height: 1.7;
    }
    .m115-cleanrow input[type="checkbox"] { flex: none; margin: 0; }
    .m115-cleanrowtext { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .m115-cleanrowkeep { color: #86909c; padding-left: 16px; }
    .m115-cleanmini {
      flex: none; font-size: 10px; line-height: 1.5; padding: 0 4px;
      border: 1px solid #ffd6d6; border-radius: 4px; background: #fff;
      color: #cf1322; cursor: pointer;
    }
    .m115-cleanmini:hover { background: #fff1f0; }
    .m115-cleanminisub {
      border-color: #d9d9d9; color: #4e5969; font-size: 11px; padding: 1px 6px;
    }
    .m115-cleanminisub:hover { background: #f2f3f5; }
    .m115-cleanbtns { display: flex; flex-wrap: wrap; gap: 6px; }
    .m115-cleantoggle {
      flex: none; border: none; background: transparent; cursor: pointer;
      font-size: 12px; line-height: 1; padding: 0 2px; color: #4e5969;
    }
    .m115-cleantoggle:hover { color: #1677ff; }
    .m115-dir-info b { color: #1d2129; }
    .m115-crumbbar {
      display: flex; flex-wrap: wrap; align-items: center; gap: 1px;
      padding: 2px 16px 6px;
    }
    .m115-crumb {
      border: none; background: none;
      max-width: 170px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font: inherit; font-size: 12px; color: #1677ff; cursor: pointer;
      padding: 0 2px;
    }
    .m115-crumb:hover { text-decoration: underline; }
    .m115-crumb.cur { color: #1d2129; font-weight: 600; cursor: default; }
    .m115-crumb.cur:hover { text-decoration: none; }
    .m115-crumb-sep { font-size: 12px; color: #86909c; padding: 0 1px; }
    .m115-dir-row {
      display: flex; align-items: center; gap: 8px;
      padding: 8px 16px;
      border-bottom: 1px solid #f2f3f5;
    }
    .m115-dir-row:hover { background: #f7f9fc; }
    .m115-dir-name { flex: 1; min-width: 0; font-size: 13px; color: #1d2129; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .m115-dir-enter {
      flex: 0 0 auto; border: none; border-radius: 6px;
      padding: 4px 10px; background: #1677ff; color: #fff;
      font-size: 12px; cursor: pointer;
    }
    .m115-dir-enter:hover { background: #0958d9; }
    .m115-sortbar { display: flex; align-items: center; gap: 6px; padding: 2px 16px 2px; }
    .m115-sortlabel { font-size: 12px; color: #86909c; }
    .m115-sortbtn {
      border: 1px solid #d9d9d9; border-radius: 6px;
      background: #fff; color: #4e5969;
      padding: 2px 10px; font-size: 12px; cursor: pointer;
    }
    .m115-sortbtn:hover { border-color: #1677ff; color: #1677ff; }
    .m115-sortbtn.active { border-color: #1677ff; color: #1677ff; background: #e6f4ff; font-weight: 600; }
    .m115-ltxbtn.active { border-color: #ff7a00; color: #ff7a00; background: #fff7e8; }
    .m115-logrow {
      display: flex; gap: 10px;
      padding: 7px 16px;
      border-bottom: 1px solid #f2f3f5;
      font-size: 12px;
      font-family: Menlo, Consolas, "Courier New", monospace;
      word-break: break-all;
    }
    .m115-logrow:hover { background: #fafbfc; }
    .m115-logtime { flex: 0 0 auto; color: #86909c; }
    .m115-logmsg { flex: 1; color: #1f2329; }
    .m115-logrow.ok .m115-logmsg { color: #389e0d; }
    .m115-logrow.error .m115-logmsg { color: #cf1322; }
    .m115-logrow.info .m115-logmsg { color: #1677ff; }

    .m115-body { flex: 1; overflow-y: auto; padding: 6px 0; min-height: 80px; }
    .m115-empty { text-align: center; color: #86909c; padding: 56px 0; font-size: 15px; }

    .m115-row {
      display: flex; align-items: center; gap: 12px;
      padding: 10px 16px;
      border-bottom: 1px solid #f2f3f5;
    }
    .m115-row:hover { background: #f7f9fc; }
    .m115-info { flex: 1; min-width: 0; }
    .m115-name {
      font-weight: 600; color: #1d2129;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .m115-size {
      display: inline-block; margin-top: 3px;
      font-size: 12px; color: #4e5969;
      background: #f2f3f5; border-radius: 4px; padding: 1px 8px;
    }
    .m115-tag {
      display: inline-block; margin-right: 5px; padding: 0 6px;
      font-size: 11px; line-height: 18px; font-weight: 600;
      color: #fff; background: #ff7a00; border-radius: 4px;
      vertical-align: 1px;
    }
    .m115-date {
      display: inline-block; margin-top: 3px; margin-left: 6px;
      font-size: 12px; color: #4e5969;
      background: #f2f3f5; border-radius: 4px; padding: 1px 8px;
    }
    .m115-btn {
      flex: 0 0 auto; min-width: 68px;
      padding: 6px 14px;
      border: none; border-radius: 6px;
      background: #00b42a; color: #fff;
      font-size: 13px; font-weight: 600; cursor: pointer;
      transition: background .15s ease;
    }
    .m115-btn:hover { background: #009a24; }
    .m115-btn:disabled { background: #b1b3b8; cursor: not-allowed; }

    .m115-toast {
      position: fixed; top: 20px; left: 50%;
      transform: translateX(-50%) translateY(-16px);
      z-index: 2147483647;
      max-width: min(80vw, 640px);
      padding: 10px 20px;
      border-radius: 8px;
      color: #fff; font-size: 13px; font-weight: 600;
      box-shadow: 0 6px 20px rgba(0, 0, 0, .25);
      opacity: 0; pointer-events: none;
      transition: opacity .2s ease, transform .2s ease;
      word-break: break-all;
    }
    .m115-toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
    .m115-toast.success { background: #00b42a; }
    .m115-toast.error { background: #f53f3f; }
    .m115-toast.info { background: #1677ff; }
  `;

  /* ================= 构建 UI ================= */

  // 宿主节点：固定定位、最高层级，避免页面 CSS 影响
  const host = document.createElement("div");
  host.id = "magnet115-helper-host";
  host.style.cssText =
    "all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;";
  (document.documentElement || document.body).appendChild(host);

  const shadow = host.attachShadow({ mode: "open" });
  const styleEl = h("style");
  styleEl.textContent = STYLE;
  shadow.appendChild(styleEl);

  // 右上角「分析」按钮
  const fab = h("button", { class: "m115-fab", text: "分析" });

  // 弹框
  const mask = h("div", { class: "m115-mask" });
  const panel = h("div", { class: "m115-panel" });
  const header = h(
    "div",
    { class: "m115-header" },
    h("span", { class: "m115-title", text: "磁力链接分析" }),
    h("span", { class: "m115-count" }),
    h("span", { class: "m115-cookie" }),
    h("button", { class: "m115-toolbtn", text: "日志" }),
    h("button", { class: "m115-toolbtn danger", text: "清空", style: "display:none" }),
    h("button", { class: "m115-close", text: "✕" })
  );
  const pageTitleEl = h("div", { class: "m115-pagetitle" });
  const existsEl = h("div", { class: "m115-exists", style: "display:none" });
  const imageInfoEl = h("div", { class: "m115-imageinfo" });
  const sortSizeBtn = h("button", { class: "m115-sortbtn active", text: "按大小" });
  const sortDateBtn = h("button", { class: "m115-sortbtn", text: "按日期" });
  const ltxLabel = h("span", { class: "m115-sortlabel", text: "筛选：", style: "display:none" });
  const ltxBtn = h("button", { class: "m115-sortbtn m115-ltxbtn", text: "LTX", style: "display:none" });
  const sortBar = h(
    "div",
    { class: "m115-sortbar" },
    h("span", { class: "m115-sortlabel", text: "排序：" }),
    sortSizeBtn,
    sortDateBtn,
    ltxLabel,
    ltxBtn
  );
  const body = h("div", { class: "m115-body" });
  const tabMagBtn = h("button", { class: "m115-tab active", text: "磁力链接" });
  const tabExistsBtn = h("button", { class: "m115-tab", text: "115结果" });
  const tabDirBtn = h("button", { class: "m115-tab", text: "目录匹配" });
  const tabBar = h("div", { class: "m115-tabs" }, tabMagBtn, tabExistsBtn, tabDirBtn);
  panel.append(header, tabBar, pageTitleEl, existsEl, imageInfoEl, sortBar, body);

  // 提示气泡
  const toast = h("div", { class: "m115-toast" });

  mask.style.display = "none";
  panel.style.display = "none";
  shadow.append(fab, mask, panel, toast);

  const countEl = header.querySelector(".m115-count");
  const cookieEl = header.querySelector(".m115-cookie");
  const closeBtn = header.querySelector(".m115-close");
  const headerTitleEl = header.querySelector(".m115-title");
  const logBtn = header.querySelector(".m115-toolbtn");
  const clearLogBtn = header.querySelector(".m115-toolbtn.danger");

  // 最近一次分析的结果（标题 + 最大图片 + 图片文件名 + 页面来源），供转存时使用
  let lastAnalysis = { title: "", imageUrl: "", imageName: "", referer: "" };
  // 最近一次渲染的数据（用于从日志视图返回时恢复）
  let lastRender = { items: [], title: "", imageUrl: "", imageName: "" };
  let logMode = false; // 当前是否处于日志视图
  let activeTab = "mag"; // 当前标签页："mag"=磁力链接，"exists"=115结果
  let sortMode = "size"; // 磁力列表排序方式："size"=按大小，"date"=按日期
  const SORT_LABEL = { size: "大小", date: "日期" };
  let ltxFilter = false; // 是否只显示名称含 LTX 的磁力（不区分大小写）
  const LTX_NAME_RE = /ltx/i;
  // 最近一次 115 查重结果（用于「115结果」标签页）
  let lastExists = { ok: false, code: "", exists: false, matches: [] };

  /* ================= 目录匹配状态（「目录匹配」标签页 + 页面番号标记） ================= */
  const DIR_MATCH_STORE = "m115MatchDirs"; // storage key：已选目录数组 [{cid,name,path,crumbs}]
  const DIR_MATCH_STORE_LEGACY = "m115MatchDir"; // 旧版单目录（读取时迁移）
  const DIR_MARK_CLASS = "m115-dirmark"; // 页面标记 class：红色【已存在】
  const MAX_MATCH_DIRS = 5; // 最多选择 5 个目录
  let matchDirs = []; // 当前选择的 115 目录列表
  let dirMatchSig = ""; // 上次匹配的番号签名（避免重复请求）
  let dirMatchMatched = new Set(); // 上次命中的番号（大写，所有目录并集）
  let dirMatchBusy = false;
  let dirMatchTimer = null;
  let lastHideDispatchKey = ""; // javbus 瀑布流重排去抖（仅隐藏状态变化时触发 resize）

  /* ================= 批量转存（一键转存当前页未收录影片）状态 ================= */
  let batchRunning = false;
  let batchOnlyLtx = true; // 「只转存 LTX」选项（默认勾选；粘性保存 m115BatchOnlyLtx）
  let batchSound = true; // 「完成提示音」选项（默认开；存 m115BatchSound）
  let batchNotify = true; // 「完成桌面通知」选项（默认开；存 m115BatchNotify）
  let batchVolume = 60; // 提示音音量（10~100，默认 60；存 m115BatchVolume）
  // 批量转存的预取缓存：code → Promise（下一部的详情+评论在当前影片等待 115 时提前加载）
  const batchPrefetch = new Map();
  let myTabId = null; // 当前标签页 id（向后台查询；用于识别“同标签页刷新后的旧锁”）
  // 本页面会话 id（每次页面加载不同；用于识别旧锁归属）
  const BATCH_SESSION_ID =
    "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  let batchStop = false;
  let batchState = {
    running: false,
    total: 0,
    done: 0,
    success: 0,
    fail: 0,
    skip: 0,
    current: "",
    stage: "",
    startedAt: 0,
    abortReason: "",
  };

  /* ================= 一键移除不在所选目录中的影片（清理 115 副本）状态 ================= */
  let cleanupState = {
    loading: false,
    running: false,
    preview: null,
    error: "",
    result: null,
    excluded: new Set(),
    expanded: new Set(),
    keepExpanded: new Set(),
  };
  let dirMatchStatus = {
    loading: false,
    error: "",
    ok: false, // 是否有一次成功的匹配结果（避免失败时误隐藏）
    matched: 0,
    total: 0,
    codesCount: 0,
    truncated: false,
    fromCache: false,
    at: 0,
    dirs: [], // 每个目录的加载状态 [{cid, ok, error, total, codesCount, truncated, fromCache, fetchedAt}]
  };
  let dirBrowser = null; // 目录浏览界面状态：{ cid, path:[{cid,name}], dirs:[], loading, error }
  const dirBrowseCache = new Map(); // 浏览子目录的小缓存 cid → { dirs, at }
  const HIDE_MODE_STORE = "m115HideMode"; // storage key：三态隐藏规则
  const HIDE_MODE_STORE_LEGACY = "m115HideExisting"; // 旧版布尔（读取时迁移）
  let hideMode = "none"; // "none"=不隐藏，"hide"=隐藏已存在，"only"=只保留已存在（隐藏其余）
  const MATCH_RECURSIVE_STORE = "m115MatchRecursive"; // storage key：是否遍历子目录
  let matchRecursive = false; // 是否遍历所选目录的所有子目录（默认关）
  let dirMatchProgress = { dirsVisited: 0, entriesCount: 0 }; // 递归遍历进度（后台推送）

  /* ================= 交互逻辑 ================= */

  let toastTimer = null;
  function showToast(msg, type) {
    toast.textContent = msg;
    toast.className = "m115-toast " + (type || "info");
    void toast.offsetWidth; // 强制重排以触发过渡
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 5000);
  }

  let panelOpen = false; // 弹框是否打开（用于动态内容自动刷新）

  function openPanel() {
    panelOpen = true;
    mask.style.display = "";
    panel.style.display = "";
  }

  function closePanel() {
    panelOpen = false;
    mask.style.display = "none";
    panel.style.display = "none";
    // 关闭时若处于日志视图，重置为分析视图状态
    if (logMode) {
      logMode = false;
      headerTitleEl.textContent = "磁力链接分析";
      logBtn.textContent = "日志";
      clearLogBtn.style.display = "none";
    }
  }

  /** 日期字符串 → 时间戳（用于按日期排序；无日期返回 -1 排在最后） */
  function dateSortValue(s) {
    if (!s) return -1;
    const m = String(s).match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
    if (!m) return -1;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  }

  /** 按当前排序方式返回新数组（大小降序 / 日期降序，无日期沉底） */
  function sortItems(items) {
    const arr = (items || []).slice();
    if (sortMode === "date") {
      arr.sort((a, b) => dateSortValue(b.date) - dateSortValue(a.date) || b.bytes - a.bytes);
    } else {
      arr.sort((a, b) => b.bytes - a.bytes);
    }
    return arr;
  }

  /** 更新排序按钮高亮状态 */
  function updateSortButtons() {
    sortSizeBtn.className = "m115-sortbtn" + (sortMode === "size" ? " active" : "");
    sortDateBtn.className = "m115-sortbtn" + (sortMode === "date" ? " active" : "");
  }

  /** 切换排序方式并重绘磁力列表 */
  function setSortMode(mode) {
    if (mode !== "size" && mode !== "date") return;
    if (sortMode === mode) return;
    sortMode = mode;
    updateSortButtons();
    try {
      chrome.storage.local.set({ m115SortMode: sortMode });
    } catch (e) {
      /* ignore */
    }
    if (activeTab === "mag") {
      render(lastRender.items, lastRender.title, lastRender.imageUrl, lastRender.imageName);
    }
  }

  sortSizeBtn.addEventListener("click", () => setSortMode("size"));
  sortDateBtn.addEventListener("click", () => setSortMode("date"));

  /** 切换 LTX 过滤（只保留名称含 ltx 的磁力），并重绘磁力列表 */
  function setLtxFilter(on) {
    ltxFilter = !!on;
    try {
      chrome.storage.local.set({ m115LtxFilter: ltxFilter });
    } catch (e) {
      /* ignore */
    }
    if (activeTab === "mag") {
      render(lastRender.items, lastRender.title, lastRender.imageUrl, lastRender.imageName);
    }
  }

  ltxBtn.addEventListener("click", () => setLtxFilter(!ltxFilter));

  /** 渲染：页面标题（最上面）+ 图片地址 + 磁力链接列表（按当前排序方式）；无资源时提示「无资源」 */
  function render(items, title, imageUrl, imageName) {
    if (logMode) return; // 正在查看日志视图时不覆盖日志内容
    // 页面标题
    pageTitleEl.textContent = "";
    if (title) {
      pageTitleEl.style.display = "";
      pageTitleEl.appendChild(h("span", { class: "m115-pt-label", text: "📄 标题：" }));
      pageTitleEl.appendChild(document.createTextNode(title));
    } else {
      pageTitleEl.style.display = "none";
    }

    // 图片地址（便于排查图片下载失败问题；下载/上传使用原始文件名，上传后再重命名）
    imageInfoEl.textContent = "";
    if (imageUrl) {
      imageInfoEl.appendChild(h("span", { class: "m115-pt-label", text: "🖼️ 图片地址：" }));
      imageInfoEl.appendChild(document.createTextNode(imageUrl));
      if (imageName) {
        imageInfoEl.appendChild(document.createTextNode("（下载名：" + imageName + "）"));
      }
    } else {
      imageInfoEl.appendChild(h("span", { class: "m115-pt-label", text: "🖼️ 图片：未检测到" }));
    }

    // 列表
    body.textContent = "";
    // LTX 过滤标签：仅当有名称含 ltx 的磁力时显示；开启后只保留这类磁力
    const ltxTotal = items.filter((it) => LTX_NAME_RE.test(String(it.name || ""))).length;
    ltxBtn.style.display = ltxTotal ? "" : "none";
    ltxLabel.style.display = ltxTotal ? "" : "none";
    ltxBtn.textContent = "LTX (" + ltxTotal + ")";
    ltxBtn.className = "m115-sortbtn m115-ltxbtn" + (ltxFilter && ltxTotal ? " active" : "");
    const useLtxFilter = ltxFilter && ltxTotal > 0;
    const base = useLtxFilter
      ? items.filter((it) => LTX_NAME_RE.test(String(it.name || "")))
      : items;
    const list = sortItems(base);
    if (!list.length) {
      countEl.textContent = "";
      body.appendChild(h("div", { class: "m115-empty", text: "无资源" }));
      return;
    }
    const reviewCount = list.filter((it) => it.fromReview).length;
    countEl.textContent = useLtxFilter
      ? "筛选 LTX：显示 " + list.length + " / " + items.length + " 个磁力链接（按" +
        SORT_LABEL[sortMode] + "排序" + (reviewCount ? "，其中短评 " + reviewCount + " 条" : "") + "）"
      : "共发现 " + list.length + " 个磁力链接（按" + SORT_LABEL[sortMode] + "排序" +
        (reviewCount ? "，其中短评 " + reviewCount + " 条" : "") + "）";
    for (const it of list) {
      const info = h(
        "div",
        { class: "m115-info" },
        h(
          "div",
          { class: "m115-name", title: it.name },
          it.fromReview ? h("span", { class: "m115-tag", text: "短评" }) : null,
          document.createTextNode(it.name)
        ),
        h("span", { class: "m115-size", text: it.size }),
        it.date ? h("span", { class: "m115-date", text: "📅 " + it.date }) : null
      );
      const btn = h("button", { class: "m115-btn", text: "转存" });
      btn.addEventListener("click", () => doTransfer(it, btn));
      const row = h("div", { class: "m115-row" }, info, btn);
      body.appendChild(row);
    }
  }

  /* ================= 「115结果」标签页（番号匹配的 115 文件/目录，支持移除） ================= */

  /** 更新「115结果」标签文字（带匹配数量） */
  function updateExistsTabLabel() {
    const n = lastExists.ok ? (lastExists.matches || []).length : 0;
    tabExistsBtn.textContent = "115结果" + (n ? " (" + n + ")" : "");
  }

  /** 从本地匹配列表移除一项 */
  function dropExistsMatch(m) {
    lastExists.matches = (lastExists.matches || []).filter(
      (x) => !(x.fid === m.fid && x.pid === m.pid)
    );
    lastExists.exists = lastExists.matches.length > 0;
    updateExistsTabLabel();
  }

  /** 移除单个 115 文件/目录 */
  async function removeExistsItem(m, btn) {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = "移除中…";
    let res = null;
    try {
      res = await sendMessage({ type: "remove115Files", items: [{ pid: m.pid, fid: m.fid }] });
    } catch (e) {
      res = null;
    }
    if (res && res.ok) {
      showToast("已从 115 移除：" + m.n, "success");
      dropExistsMatch(m);
      if (activeTab === "exists") renderExists();
      sendMessage({
        type: "logEvent",
        msg: "移除 115 文件：" + m.n + "（fid=" + m.fid + "，pid=" + m.pid + "）",
      }).catch(() => {});
    } else {
      btn.disabled = false;
      btn.textContent = "移除";
      const err = (res && res.error_msg) || "未知错误";
      showToast("移除失败：" + err, "error");
      sendMessage({ type: "logEvent", msg: "移除 115 文件失败：" + m.n + "，" + err }).catch(() => {});
    }
  }

  /** 移除全部匹配的 115 文件/目录 */
  async function removeAllExists(btn) {
    const matches = (lastExists.matches || []).slice();
    if (!matches.length) return;
    if (!window.confirm("确定从 115 移除全部 " + matches.length + " 个文件/目录吗？")) return;
    btn.disabled = true;
    btn.textContent = "移除中…";
    let res = null;
    try {
      res = await sendMessage({
        type: "remove115Files",
        items: matches.map((m) => ({ pid: m.pid, fid: m.fid })),
      });
    } catch (e) {
      res = null;
    }
    if (res && res.ok) {
      lastExists.matches = [];
      lastExists.exists = false;
      updateExistsTabLabel();
      if (activeTab === "exists") renderExists();
      showToast("已从 115 移除全部 " + matches.length + " 个", "success");
      sendMessage({
        type: "logEvent",
        msg: "移除全部 115 文件：" + matches.length + " 个（番号 " + (lastExists.code || "") + "）",
      }).catch(() => {});
    } else {
      btn.disabled = false;
      btn.textContent = "移除全部";
      const err = (res && res.error_msg) || "未知错误";
      showToast("移除全部失败：" + err, "error");
      sendMessage({ type: "logEvent", msg: "移除全部 115 文件失败：" + err }).catch(() => {});
    }
  }

  /** 渲染「115结果」标签页列表（番号匹配的文件/目录） */
  function renderExists() {
    if (activeTab !== "exists") return;
    if (logMode) return; // 正在查看日志视图时不覆盖日志内容
    body.textContent = "";
    const code = lastExists.code || "";
    const matches = lastExists.matches || [];
    countEl.textContent = "115 结果 " + matches.length + " 条";
    if (!lastExists.ok) {
      body.appendChild(h("div", { class: "m115-empty", text: "正在查询 115…" }));
      return;
    }
    if (!matches.length) {
      body.appendChild(
        h("div", { class: "m115-empty", text: "115 中未找到以番号 " + (code || "?") + " 开头的结果" })
      );
      return;
    }
    // 顶部：移除全部
    const removeAllBtn = h("button", { class: "m115-removeall", text: "移除全部" });
    removeAllBtn.addEventListener("click", () => removeAllExists(removeAllBtn));
    const bar = h(
      "div",
      { class: "m115-exbar" },
      h("span", { class: "m115-extitle", text: "番号 " + code + " 在 115 中的结果（" + matches.length + " 条）" }),
      removeAllBtn
    );
    body.appendChild(bar);
    for (const m of matches) {
      const rmBtn = h("button", { class: "m115-btn danger", text: "移除" });
      const sub = (m.isDir ? "📁 目录" : "📄 文件") + (m.dirName && !m.isDir ? " · 位于「" + m.dirName + "」" : "");
      const row = h(
        "div",
        { class: "m115-row" },
        h(
          "div",
          { class: "m115-info" },
          h("div", { class: "m115-name", title: m.n, text: m.n }),
          h("span", { class: "m115-size", text: sub })
        ),
        rmBtn
      );
      rmBtn.addEventListener("click", () => removeExistsItem(m, rmBtn));
      body.appendChild(row);
    }
  }

  /** 切换标签页："mag"=磁力链接，"exists"=115结果，"dir"=目录匹配 */
  function switchTab(tab) {
    activeTab = tab;
    tabMagBtn.className = "m115-tab" + (tab === "mag" ? " active" : "");
    tabExistsBtn.className = "m115-tab" + (tab === "exists" ? " active" : "");
    tabDirBtn.className = "m115-tab" + (tab === "dir" ? " active" : "");
    if (logMode) {
      logMode = false;
      headerTitleEl.textContent = "磁力链接分析";
      logBtn.textContent = "日志";
      clearLogBtn.style.display = "none";
    }
    panel.classList.toggle("m115-tab-exists", tab === "exists");
    panel.classList.toggle("m115-tab-dir", tab === "dir");
    if (tab === "mag") {
      render(lastRender.items, lastRender.title, lastRender.imageUrl, lastRender.imageName);
    } else if (tab === "exists") {
      renderExists();
    } else {
      renderDirView();
    }
  }

  tabMagBtn.addEventListener("click", () => switchTab("mag"));
  tabExistsBtn.addEventListener("click", () => switchTab("exists"));
  tabDirBtn.addEventListener("click", () => switchTab("dir"));

  /* ================= 「目录匹配」标签页：选择 115 目录 + 页面番号标记 ================= */

  /** 目录匹配支持的站点：javdb / javbus（含数字镜像域名） */
  function isDirMatchHost() {
    return isJavdbHost(location.hostname) || isJavbusHost(location.hostname);
  }

  /** javbus 卡片番号：a.movie-box 内第一个 <date>（番号）；回退从 href 解析 */
  function javbusCardCode(a) {
    if (!a) return "";
    const dateEl = a.querySelector("date");
    if (dateEl) {
      const t = (dateEl.textContent || "").trim().split(/\s+/)[0] || "";
      if (t) return t.toUpperCase();
    }
    const href = a.getAttribute("href") || "";
    const m = href.match(/\/([A-Za-z0-9]+-\d+)\/?$/);
    return m ? m[1].toUpperCase() : "";
  }

  /**
   * 收集当前页面的番号元素（用于「【已存在】」标记）：
   *  - javdb：`.sav-id`（优先 data-av）
   *  - javbus 列表：a.movie-box 内第一个 <date>（回退 href 解析，标记插在 .photo-info 前）
   *  - javbus 详情：h3 内的 `.sav-id`
   */
  /**
   * javdb 列表卡片的番号信息（用户规范）：
   *   1) 优先 `.sav-id`（`data-av` 或文本），返回 `{ el, code }`（el 用于插入【已存在】标记）；
   *   2) 没有 `.sav-id` 的卡片（脚本未注入/懒加载）→ 从 `.video-title` 兜底：
   *      先取其中 `<strong>` 的文本，否则取 `.video-title` 开头的「字母-数字」番号。
   * 要求番号同时含字母、数字和连字符（避免把普通单词当番号）。
   */
  function javdbCardCodeInfo(card) {
    if (!card) return null;
    const sav = card.querySelector(".sav-id");
    if (sav) {
      const raw = String(sav.getAttribute("data-av") || sav.textContent || "").trim();
      const m = raw.match(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/);
      if (m) return { el: sav, code: m[0] };
    }
    const vt = card.querySelector(".video-title");
    if (!vt) return null;
    for (const node of [vt.querySelector("strong"), vt]) {
      if (!node) continue;
      const text = String(node.textContent || "").trim();
      const m = text.match(/^([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)/);
      if (!m) continue;
      const code = m[1];
      if (!/[A-Za-z]/.test(code) || !/[0-9]/.test(code) || code.indexOf("-") < 0) continue;
      return { el: node, code };
    }
    return null;
  }

  function collectPageSavCodes() {
    const out = [];
    const seen = new Set();
    const push = (el, raw) => {
      if (!el) return;
      const code = String(raw || "").trim().split(/\s+/)[0];
      if (!code) return;
      const key = code.toUpperCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ el, code });
    };
    if (isJavdbHost(location.hostname)) {
      // 列表卡片：优先 .sav-id，没有时用 .video-title 兜底（脚本未注入/懒加载的卡片）
      for (const card of document.querySelectorAll(".movie-list .item")) {
        const info = javdbCardCodeInfo(card);
        if (info && info.el) push(info.el, info.code);
      }
      // 列表卡片之外（如详情页 h2）的 .sav-id 仍按原逻辑标记
      for (const el of document.querySelectorAll(".sav-id")) {
        if (el.closest && el.closest(".movie-list .item")) continue; // 卡片内的已在上面处理
        push(el, el.getAttribute("data-av") || el.textContent || "");
      }
      return out;
    }
    if (isJavbusHost(location.hostname)) {
      // 列表卡片：a.movie-box（通用：不依赖 #waterfall 结构）
      for (const a of document.querySelectorAll("a.movie-box")) {
        const code = javbusCardCode(a);
        if (!code) continue;
        const dateEl = a.querySelector("date");
        const el = dateEl || a.querySelector(".photo-info") || a;
        push(el, code);
      }
      // 详情页：h3 内的 .sav-id
      for (const el of document.querySelectorAll(".sav-id")) {
        push(el, el.getAttribute("data-av") || el.textContent || "");
      }
      return out;
    }
    return out;
  }

  /**
   * 收集当前页的影片卡片及番号（用于隐藏规则）：
   *  - javdb：`.movie-list .item` + 内部 `.sav-id`
   *  - javbus：a.movie-box 的最近 `.item` 祖先（无则用 a.movie-box 自身）
   */
  function collectPageCards() {
    const out = [];
    if (isJavdbHost(location.hostname)) {
      for (const card of document.querySelectorAll(".movie-list .item")) {
        const info = javdbCardCodeInfo(card);
        if (info && info.code) out.push({ card, code: info.code.toUpperCase() });
      }
      return out;
    }
    if (isJavbusHost(location.hostname)) {
      const seen = new Set();
      for (const a of document.querySelectorAll("a.movie-box")) {
        const card = a.closest("#waterfall .item") || a.closest(".item") || a;
        if (!card || seen.has(card)) continue;
        seen.add(card);
        const code = javbusCardCode(a);
        if (code) out.push({ card, code });
      }
      return out;
    }
    return out;
  }

  /** 在番号前插入/移除红色【已存在】标记（插在 sav-id 之前，不改 sav-id 文本） */
  function setSavMarker(el, on) {
    if (!el || !el.parentNode) return;
    const prev = el.previousElementSibling;
    const has = !!(prev && prev.classList && prev.classList.contains(DIR_MARK_CLASS));
    if (on) {
      if (has) return;
      const mark = document.createElement("span");
      mark.className = DIR_MARK_CLASS;
      mark.textContent = "【已存在】";
      mark.style.color = "#cf1322";
      mark.style.fontWeight = "600";
      mark.style.marginRight = "2px";
      el.parentNode.insertBefore(mark, el);
    } else if (has) {
      prev.remove();
    }
  }

  /** 清除本页所有目录匹配标记 */
  function clearDirMarks() {
    for (const n of document.querySelectorAll("." + DIR_MARK_CLASS)) n.remove();
  }

  /** 是否影片详情页（详情页只标红，不隐藏影片）：javdb=/v/<id>；javbus=/<番号> */
  function isMovieDetailPage() {
    if (isJavdbHost(location.hostname)) return /^\/v\/[^/]+/.test(location.pathname);
    if (isJavbusHost(location.hostname)) {
      if (/^\/[A-Za-z0-9]+-\d+\/?$/.test(location.pathname)) return true;
      // 通用兜底：javbus 详情页有大图 a.bigImage，且当前不是瀑布流列表页
      return !document.querySelector("#waterfall a.movie-box") && !!document.querySelector("a.bigImage");
    }
    return false;
  }

  /** 注入页面级样式（隐藏影片卡片用；只注入一次） */
  function ensureHideStyle() {
    try {
      if (document.getElementById("m115-hide-style")) return;
      const st = document.createElement("style");
      st.id = "m115-hide-style";
      st.textContent = ".m115-hidden-card{display:none !important;}";
      (document.head || document.documentElement).appendChild(st);
    } catch (e) {
      /* ignore */
    }
  }

  /** 页面上方「已隐藏 N 部」提示（按隐藏规则显示不同文案） */
  function updateHideHint(count, mode) {
    try {
      let hint = document.querySelector(".m115-hide-hint");
      if (!hint) {
        if (!count) return;
        hint = document.createElement("div");
        hint.className = "m115-hide-hint";
        hint.style.cssText =
          "position:fixed;top:16px;left:16px;z-index:2147483646;" +
          "padding:6px 12px;border-radius:16px;font:600 12px/1.4 sans-serif;" +
          "background:rgba(0,0,0,.75);color:#fff;box-shadow:0 2px 8px rgba(0,0,0,.25);" +
          "pointer-events:none;";
        (document.body || document.documentElement).appendChild(hint);
      }
      if (count > 0) {
        const txt =
          "已隐藏 " + count + " 部" +
          (mode === "only" ? "不在所选目录中的" : "已存在于所选目录的") + "影片";
        if (hint.textContent !== txt) hint.textContent = txt;
        if (hint.style.display === "none") hint.style.display = "";
      } else if (hint.style.display !== "none") {
        hint.style.display = "none";
      }
    } catch (e) {
      /* ignore */
    }
  }

  /** 根据三态隐藏规则（none / hide / only）隐藏或恢复当前列表页影片卡片 */
  function applyHideRule() {
    if (!isDirMatchHost()) return;
    const detailPage = isMovieDetailPage();
    const cards = detailPage ? [] : collectPageCards();
    const hasDirs = matchDirs.length > 0;
    const ok = !!(dirMatchStatus && dirMatchStatus.ok === true);
    const dirs = (dirMatchStatus && dirMatchStatus.dirs) || [];
    const allFailed = dirs.length > 0 && dirs.every((d) => d && d.ok === false);
    // 没选目录 / 无成功结果 / 全部目录读取失败 / 规则为不隐藏 → 不隐藏；
    // 部分目录失败或遍历被截断时「只保留已存在」仍继续隐藏（用户确认）
    const mode = !hasDirs || !ok || allFailed || hideMode === "none" ? "none" : hideMode;
    if (mode !== "none" && cards.length) ensureHideStyle();
    let hiddenCount = 0;
    for (const { card, code } of cards) {
      let shouldHide = false;
      if (mode !== "none" && code) {
        if (mode === "hide") shouldHide = dirMatchMatched.has(code);
        else if (mode === "only") shouldHide = !dirMatchMatched.has(code);
        // 没有番号的卡片：保持显示（用户规范）
      }
      if (shouldHide) {
        if (!card.classList.contains("m115-hidden-card")) card.classList.add("m115-hidden-card");
        hiddenCount++;
      } else if (card.classList.contains("m115-hidden-card")) {
        card.classList.remove("m115-hidden-card");
      }
    }
    // 详情页（或 SPA 从列表跳转过来）残留的隐藏类 → 全部恢复
    if (detailPage) {
      for (const c of document.querySelectorAll(".m115-hidden-card")) c.classList.remove("m115-hidden-card");
      hiddenCount = 0;
    }
    updateHideHint(hiddenCount, mode);
    // javbus 列表是瀑布流布局：隐藏/恢复后触发重排（仅状态变化时触发一次，避免抖动）
    const dispatchKey = mode + "|" + hiddenCount + "|" + (detailPage ? "d" : "l") + "|" + (cards.length > 0 ? "c" : "n");
    if (isJavbusHost(location.hostname) && dispatchKey !== lastHideDispatchKey) {
      lastHideDispatchKey = dispatchKey;
      setTimeout(() => {
        try {
          window.dispatchEvent(new Event("resize"));
        } catch (e) {
          /* ignore */
        }
      }, 80);
    }
  }

  /** 执行目录匹配：把当前页番号发给后台，与所有已选目录的并集比对，并在页面上打标记 */
  async function runDirMatch(opts) {
    opts = opts || {};
    if (!isDirMatchHost()) return;
    const cids = matchDirs.map((d) => String(d.cid)).filter(Boolean);
    if (!cids.length) {
      clearDirMarks();
      dirMatchSig = "";
      dirMatchMatched = new Set();
      dirMatchStatus = {
        loading: false,
        error: "",
        ok: false,
        matched: 0,
        total: 0,
        codesCount: 0,
        truncated: false,
        fromCache: false,
        at: 0,
        dirs: [],
      };
      applyHideRule();
      return;
    }
    const entries = collectPageSavCodes();
    const codes = Array.from(new Set(entries.map((e) => e.code)));
    const cidSig = cids.slice().sort().join(",");
    const sig = cidSig + "|" + (matchRecursive ? "r" : "d") + "|" + codes.slice().sort().join(",");
    // 页面番号/目录选择变化后，旧的「清理预览」清单已不可靠 → 作废（避免按旧清单删除）
    if (sig !== dirMatchSig && !cleanupState.loading && !cleanupState.running) {
      if (cleanupState.preview || cleanupState.error) {
        cleanupState = { loading: false, running: false, preview: null, error: "", result: null, excluded: new Set(), expanded: new Set(), keepExpanded: new Set() };
      }
    }
    // 当前页没有番号 → 不请求后台
    if (!codes.length) {
      clearDirMarks();
      dirMatchSig = sig;
      dirMatchMatched = new Set();
      dirMatchStatus = { ...dirMatchStatus, ok: false, loading: false, error: "", at: 0, dirs: [] };
      applyHideRule();
      return;
    }
    const forceCids = Array.isArray(opts.forceCids) ? opts.forceCids.map(String) : [];
    // 番号/目录没变且不是强制刷新 → 只补标记（例如页面新增了同番号卡片），不发请求
    if (!opts.force && !forceCids.length && sig === dirMatchSig) {
      for (const e of entries) setSavMarker(e.el, dirMatchMatched.has(e.code.toUpperCase()));
      applyHideRule();
      return;
    }
    if (dirMatchBusy) {
      scheduleDirMatch(300);
      return;
    }
    dirMatchBusy = true;
    dirMatchStatus = { ...dirMatchStatus, loading: true, error: "" };
    dirMatchProgress = { dirsVisited: 0, entriesCount: 0 };
    if (activeTab === "dir") renderDirView();
    let res = null;
    try {
      res = await sendMessage({
        type: "matchDirCodes",
        cids,
        codes,
        force: !!opts.force,
        forceCids,
        recursive: !!matchRecursive,
      });
    } catch (e) {
      res = null;
    }
    dirMatchBusy = false;
    if (res && res.ok) {
      const matched = new Set((res.matched || []).map((s) => String(s).toUpperCase()));
      for (const e of entries) setSavMarker(e.el, matched.has(e.code.toUpperCase()));
      dirMatchMatched = matched;
      dirMatchSig = sig;
      dirMatchStatus = {
        loading: false,
        error: "",
        ok: true,
        matched: matched.size,
        total: res.total || 0,
        codesCount: res.codesCount || 0,
        truncated: !!res.truncated,
        fromCache: !!res.fromCache,
        at: res.fetchedAt || Date.now(),
        dirs: Array.isArray(res.dirs) ? res.dirs : [],
      };
      const failed = dirMatchStatus.dirs.filter((d) => d && d.ok === false);
      sendMessage({
        type: "logEvent",
        msg:
          "目录匹配" + (matchRecursive ? "（含子目录）" : "") + "：页面番号 " + codes.length + " 个，命中 " + matched.size +
          " 个（目录 " + cids.length + " 个，名称 " + (res.total || 0) + " 条，番号 " + (res.codesCount || 0) +
          " 个，" + (res.fromCache ? "缓存" : "已刷新") + "）" +
          (failed.length ? "；失败目录 " + failed.length + " 个（" + failed.map((d) => d.cid).join(",") + "）" : "") +
          (res.truncated ? "（达到遍历上限，已截断）" : ""),
      }).catch(() => {});
    } else {
      dirMatchStatus = { ...dirMatchStatus, loading: false, ok: false, error: (res && res.error) || "匹配失败" };
    }
    if (activeTab === "dir") renderDirView();
    applyHideRule();
    // 等待期间页面若出现新番号 → 再跑一次
    const afterSig = Array.from(new Set(collectPageSavCodes().map((e) => e.code))).sort().join(",");
    if (cids.length && afterSig !== codes.slice().sort().join(",")) scheduleDirMatch(200);
  }

  /** 防抖调度目录匹配 */
  function scheduleDirMatch(delay) {
    if (!isDirMatchHost()) return;
    clearTimeout(dirMatchTimer);
    dirMatchTimer = setTimeout(() => runDirMatch(), delay || 350);
  }

  /** 规范化单个目录项（存成 {cid,name,path,crumbs}） */
  function normalizeDirEntry(d) {
    if (!d || !d.cid) return null;
    const crumbs = Array.isArray(d.crumbs)
      ? d.crumbs.map((c) => ({ cid: String((c && c.cid) || "0"), name: String((c && c.name) || "") }))
      : [];
    return {
      cid: String(d.cid),
      name: String(d.name || d.cid),
      path: String(d.path || d.name || d.cid),
      crumbs,
    };
  }

  /** 目录项的面包屑（兼容旧数据没有 crumbs） */
  function dirCrumbs(d) {
    if (!d) return [];
    if (Array.isArray(d.crumbs) && d.crumbs.length) {
      return d.crumbs.map((c) => ({ cid: String(c.cid || "0"), name: String(c.name || "") }));
    }
    const out = [{ cid: "0", name: "115 根目录" }];
    if (String(d.cid) !== "0") out.push({ cid: String(d.cid), name: d.name || String(d.cid) });
    return out;
  }

  /** 把 storage 中的目录数据规范成列表（兼容旧单目录） */
  function normalizeDirList(list) {
    return (Array.isArray(list) ? list : []).map(normalizeDirEntry).filter(Boolean).slice(0, MAX_MATCH_DIRS);
  }

  /** 保存已选目录列表（写 storage；storage.onChanged 会触发重新匹配） */
  function saveMatchDirs(list) {
    const dirs = normalizeDirList(list);
    try {
      if (dirs.length) chrome.storage.local.set({ [DIR_MATCH_STORE]: dirs });
      else chrome.storage.local.remove(DIR_MATCH_STORE);
      chrome.storage.local.remove(DIR_MATCH_STORE_LEGACY);
    } catch (e) {
      /* ignore */
    }
    matchDirs = dirs;
    clearDirMarks();
    dirMatchSig = "";
    dirMatchMatched = new Set();
    if (!cleanupState.loading && !cleanupState.running) {
      cleanupState = { loading: false, running: false, preview: null, error: "", result: null, excluded: new Set(), expanded: new Set(), keepExpanded: new Set() };
    }
    dirMatchStatus = {
      loading: false,
      error: "",
      ok: false,
      matched: 0,
      total: 0,
      codesCount: 0,
      truncated: false,
      fromCache: false,
      at: 0,
      dirs: [],
    };
    applyHideRule();
    if (matchDirs.length) scheduleDirMatch(100);
    if (activeTab === "dir") renderDirView();
  }

  /** 读取已保存的目录选择与隐藏规则（含旧数据迁移） */
  function loadMatchDirFromStorage() {
    try {
      chrome.storage.local.get([DIR_MATCH_STORE, DIR_MATCH_STORE_LEGACY], (o) => {
        let list = o && Array.isArray(o[DIR_MATCH_STORE]) ? o[DIR_MATCH_STORE] : [];
        if (!list.length && o && o[DIR_MATCH_STORE_LEGACY]) list = [o[DIR_MATCH_STORE_LEGACY]];
        matchDirs = normalizeDirList(list);
        if (matchDirs.length) scheduleDirMatch(200);
        if (activeTab === "dir") renderDirView();
      });
    } catch (e) {
      /* ignore */
    }
    try {
      chrome.storage.local.get([HIDE_MODE_STORE, HIDE_MODE_STORE_LEGACY], (o) => {
        let m = o && o[HIDE_MODE_STORE];
        if (m !== "none" && m !== "hide" && m !== "only") {
          m = o && o[HIDE_MODE_STORE_LEGACY] ? "hide" : "none";
        }
        hideMode = m;
        if (activeTab === "dir") renderDirView();
        applyHideRule();
      });
    } catch (e) {
      /* ignore */
    }
    try {
      chrome.storage.local.get(MATCH_RECURSIVE_STORE, (o) => {
        matchRecursive = !!(o && o[MATCH_RECURSIVE_STORE]);
        if (activeTab === "dir") renderDirView();
      });
    } catch (e) {
      /* ignore */
    }
  }

  // 其它标签页/弹框修改了目录选择或隐藏规则 → 同步并重新匹配/套用
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes[MATCH_RECURSIVE_STORE]) {
        matchRecursive = !!changes[MATCH_RECURSIVE_STORE].newValue;
        dirMatchSig = "";
        if (matchDirs.length) scheduleDirMatch(100);
        if (activeTab === "dir") renderDirView();
      }
      if (changes.m115BatchOnlyLtx) {
        batchOnlyLtx = changes.m115BatchOnlyLtx.newValue === false ? false : true;
        if (activeTab === "dir") renderDirView();
      }
      if (changes.m115BatchSound) {
        batchSound = changes.m115BatchSound.newValue === false ? false : true;
        if (activeTab === "dir") renderDirView();
      }
      if (changes.m115BatchNotify) {
        batchNotify = changes.m115BatchNotify.newValue === false ? false : true;
        if (activeTab === "dir") renderDirView();
      }
      if (changes.m115BatchVolume) {
        const v = Number(changes.m115BatchVolume.newValue);
        if (v >= 10 && v <= 100) batchVolume = v;
        if (activeTab === "dir") renderDirView();
      }
      if (changes[HIDE_MODE_STORE] || changes[HIDE_MODE_STORE_LEGACY]) {
        const nv = changes[HIDE_MODE_STORE] ? changes[HIDE_MODE_STORE].newValue : undefined;
        if (nv === "none" || nv === "hide" || nv === "only") hideMode = nv;
        else {
          const legacyNew = changes[HIDE_MODE_STORE_LEGACY]
            ? changes[HIDE_MODE_STORE_LEGACY].newValue
            : undefined;
          if (legacyNew !== undefined) hideMode = legacyNew ? "hide" : "none";
        }
        applyHideRule();
        if (activeTab === "dir") renderDirView();
      }
      if (changes[DIR_MATCH_STORE] || changes[DIR_MATCH_STORE_LEGACY]) {
        let list = changes[DIR_MATCH_STORE] ? changes[DIR_MATCH_STORE].newValue || [] : [];
        if ((!Array.isArray(list) || !list.length) && changes[DIR_MATCH_STORE_LEGACY]) {
          const old = changes[DIR_MATCH_STORE_LEGACY].newValue;
          if (old) list = [old];
        }
        matchDirs = normalizeDirList(list);
        clearDirMarks();
        dirMatchSig = "";
        dirMatchMatched = new Set();
        if (!cleanupState.loading && !cleanupState.running) {
          cleanupState = { loading: false, running: false, preview: null, error: "", result: null, excluded: new Set(), expanded: new Set(), keepExpanded: new Set() };
        }
        dirMatchStatus = {
          loading: false,
          error: "",
          ok: false,
          matched: 0,
          total: 0,
          codesCount: 0,
          truncated: false,
          fromCache: false,
          at: 0,
          dirs: [],
        };
        applyHideRule();
        if (matchDirs.length) scheduleDirMatch(100);
        if (activeTab === "dir") renderDirView();
      }
    });
  } catch (e) {
    /* ignore */
  }

  /* ---------- 115 目录浏览（逐级选择） ---------- */

  /** 加载某目录下的子目录（60 秒小缓存，避免来回点击重复请求） */
  async function loadDirBrowser(cid) {
    const key = String(cid || "0");
    const now = Date.now();
    const cached = dirBrowseCache.get(key);
    if (cached && now - cached.at < 60 * 1000) {
      if (dirBrowser && String(dirBrowser.cid) === key) {
        dirBrowser.dirs = cached.dirs;
        dirBrowser.loading = false;
        dirBrowser.error = "";
        if (activeTab === "dir") renderDirView();
      }
      return;
    }
    dirBrowser.loading = true;
    dirBrowser.error = "";
    dirBrowser.dirs = [];
    if (activeTab === "dir") renderDirView();
    let res = null;
    try {
      res = await sendMessage({ type: "list115Dirs", cid: key });
    } catch (e) {
      res = null;
    }
    // 用户可能已切换目录/取消浏览 → 丢弃过期结果
    if (!dirBrowser || String(dirBrowser.cid) !== key) return;
    dirBrowser.loading = false;
    if (res && res.ok) {
      dirBrowser.dirs = Array.isArray(res.dirs) ? res.dirs : [];
      dirBrowseCache.set(key, { dirs: dirBrowser.dirs, at: Date.now() });
    } else {
      dirBrowser.error = (res && res.error) || "加载目录失败";
    }
    if (activeTab === "dir") renderDirView();
  }

  /** 渲染可点击面包屑：祖先级可点，当前级不可点（用户规范） */
  function makeCrumbBar(crumbs, onJump) {
    const bar = h("div", { class: "m115-crumbbar" });
    (crumbs || []).forEach((c, i) => {
      if (i > 0) bar.appendChild(h("span", { class: "m115-crumb-sep", text: "›" }));
      const label = c.name || String(c.cid || "");
      const isCurrent = i === crumbs.length - 1;
      if (isCurrent) {
        bar.appendChild(h("span", { class: "m115-crumb cur", text: label, title: label }));
      } else {
        const btn = h("button", { class: "m115-crumb", text: label, title: "跳转到：" + label });
        btn.addEventListener("click", () => onJump && onJump(i));
        bar.appendChild(btn);
      }
    });
    return bar;
  }

  /**
   * 打开目录浏览器：传入起始面包屑（默认根目录）。
   * 重新选择目录时会传入当前选择的面包屑 → 直接从当前目录开始。
   */
  function openDirBrowser(crumbs) {
    let path;
    if (Array.isArray(crumbs) && crumbs.length) {
      path = crumbs.map((c) => ({ cid: String(c.cid || "0"), name: String(c.name || "") }));
    } else {
      path = [{ cid: "0", name: "115 根目录" }];
    }
    dirBrowser = {
      cid: path[path.length - 1].cid,
      path,
      dirs: [],
      loading: false,
      error: "",
    };
    loadDirBrowser(dirBrowser.cid);
  }

  /** 浏览器内面包屑跳转（当前级不可点 → index 必须小于最后一级） */
  function jumpDirBrowser(index) {
    if (!dirBrowser) return;
    if (index < 0 || index >= dirBrowser.path.length - 1) return;
    dirBrowser.path = dirBrowser.path.slice(0, index + 1);
    dirBrowser.cid = dirBrowser.path[index].cid;
    dirBrowser.dirs = [];
    loadDirBrowser(dirBrowser.cid);
  }

  function enterDirBrowser(d) {
    if (!dirBrowser) return;
    dirBrowser.path.push({ cid: d.cid, name: d.name });
    dirBrowser.cid = d.cid;
    dirBrowser.dirs = [];
    loadDirBrowser(d.cid);
  }

  function upDirBrowser() {
    if (!dirBrowser || dirBrowser.path.length <= 1) return;
    dirBrowser.path.pop();
    dirBrowser.cid = dirBrowser.path[dirBrowser.path.length - 1].cid;
    dirBrowser.dirs = [];
    loadDirBrowser(dirBrowser.cid);
  }

  function confirmDirBrowser() {
    if (!dirBrowser) return;
    const top = dirBrowser.path[dirBrowser.path.length - 1];
    const cid = String(top.cid);
    if (matchDirs.some((d) => String(d.cid) === cid)) {
      showToast("该目录已添加", "info");
      return;
    }
    if (matchDirs.length >= MAX_MATCH_DIRS) {
      showToast("最多选择 " + MAX_MATCH_DIRS + " 个目录", "error");
      return;
    }
    const pathStr = dirBrowser.path.map((p) => p.name).join(" / ");
    const crumbs = dirBrowser.path.map((p) => ({ cid: String(p.cid), name: String(p.name) }));
    saveMatchDirs(matchDirs.concat([{ cid, name: top.name, path: pathStr, crumbs }]));
    dirBrowser = null;
    if (activeTab === "dir") renderDirView();
  }

  /** 渲染「目录匹配」标签页（主界面 / 目录浏览界面） */
  function renderDirView() {
    if (activeTab !== "dir") return;
    if (logMode) return; // 正在查看日志视图时不覆盖日志内容
    body.textContent = "";
    countEl.textContent = "";

    if (dirBrowser) {
      // 目录浏览界面
      body.appendChild(makeCrumbBar(dirBrowser.path, (i) => jumpDirBrowser(i)));
      const already = matchDirs.some((d) => String(d.cid) === String(dirBrowser.cid));
      const upBtn = h("button", { class: "m115-dir-btn", text: "← 上一级" });
      const okBtn = h("button", { class: "m115-dir-btn primary", text: already ? "已添加" : "添加此目录" });
      okBtn.disabled = already;
      const cancelBtn = h("button", { class: "m115-dir-btn", text: "取消" });
      upBtn.addEventListener("click", () => upDirBrowser());
      okBtn.addEventListener("click", () => confirmDirBrowser());
      cancelBtn.addEventListener("click", () => {
        dirBrowser = null;
        renderDirView();
      });
      body.appendChild(h("div", { class: "m115-dir-bar" }, upBtn, okBtn, cancelBtn));
      if (dirBrowser.loading) {
        body.appendChild(h("div", { class: "m115-empty", text: "正在读取目录…" }));
        return;
      }
      if (dirBrowser.error) {
        body.appendChild(h("div", { class: "m115-empty", text: "加载失败：" + dirBrowser.error }));
        return;
      }
      if (!dirBrowser.dirs.length) {
        body.appendChild(h("div", { class: "m115-empty", text: "该目录下没有子目录" }));
        return;
      }
      for (const d of dirBrowser.dirs) {
        const enterBtn = h("button", { class: "m115-dir-enter", text: "进入" });
        enterBtn.addEventListener("click", () => enterDirBrowser(d));
        body.appendChild(
          h(
            "div",
            { class: "m115-dir-row" },
            h("span", { class: "m115-dir-name", title: d.name, text: "📁 " + d.name }),
            enterBtn
          )
        );
      }
      return;
    }

    // 主界面
    const info = h("div", { class: "m115-dir-info" });
    if (matchDirs.length) {
      info.appendChild(
        h("div", { text: "当前选择（" + matchDirs.length + " / " + MAX_MATCH_DIRS + " 个目录）：" })
      );
      // 每个目录一行：面包屑（祖先级可点 → 浏览器定位）+ 单独刷新 / 移除
      for (const d of matchDirs) {
        const crumbs = dirCrumbs(d);
        const row = h("div", { class: "m115-dir-selrow" });
        row.appendChild(makeCrumbBar(crumbs, (i) => openDirBrowser(crumbs.slice(0, i + 1))));
        const rBtn = h("button", { class: "m115-dir-btn", text: "刷新" });
        rBtn.title = "刷新此目录";
        rBtn.addEventListener("click", () => runDirMatch({ forceCids: [d.cid] }));
        const xBtn = h("button", { class: "m115-dir-btn danger", text: "移除" });
        xBtn.title = "从已选目录中移除";
        xBtn.addEventListener("click", () => {
          saveMatchDirs(matchDirs.filter((x) => String(x.cid) !== String(d.cid)));
        });
        row.appendChild(h("div", { class: "m115-dir-rowbtns" }, rBtn, xBtn));
        info.appendChild(row);
      }
      if (dirMatchStatus.loading) {
        const p = dirMatchProgress || { dirsVisited: 0, entriesCount: 0 };
        const txt = matchRecursive
          ? "正在遍历子目录…" +
            (p.dirsVisited || p.entriesCount
              ? "（已访问 " + (p.dirsVisited || 0) + " 个目录，收集 " + (p.entriesCount || 0) + " 条名称）"
              : "（首次读取目录可能较慢）")
          : "正在匹配（首次读取目录可能较慢）…";
        info.appendChild(h("div", { text: txt }));
      } else if (dirMatchStatus.error) {
        info.appendChild(h("div", { text: "匹配失败：" + dirMatchStatus.error }));
      } else if (dirMatchStatus.at) {
        const t = new Date(dirMatchStatus.at).toLocaleTimeString("zh-CN", { hour12: false });
        const failed = (dirMatchStatus.dirs || []).filter((x) => x && x.ok === false);
        const visited = (dirMatchStatus.dirs || []).reduce((n, d) => n + ((d && d.dirsVisited) || 0), 0);
        info.appendChild(
          h("div", {
            text:
              "页面命中 " + dirMatchStatus.matched + " 个番号（" + matchDirs.length + " 个目录" +
              (matchRecursive ? "，已遍历子目录 " + visited + " 个" : "") + "，共名称 " +
              dirMatchStatus.total + " 条，番号 " + dirMatchStatus.codesCount + " 个；" +
              (dirMatchStatus.fromCache ? "缓存" : "已刷新") + " " + t + "）" +
              (failed.length ? "；" + failed.length + " 个目录读取失败" : "") +
              (dirMatchStatus.truncated ? "；达到遍历上限，已截断" : ""),
          })
        );
      }
    } else {
      info.appendChild(
        h("div", {
          text: "未选择 115 目录。选择后，当前页面（javdb/javbus）上已存在于所选目录的番号前会标上红色「【已存在】」。",
        })
      );
    }

    // 遍历子目录选项（默认关；勾选后含所有子目录下的文件）
    const recRow = h("div", { class: "m115-dir-opt" });
    const recInput = document.createElement("input");
    recInput.type = "checkbox";
    recInput.checked = !!matchRecursive;
    recInput.disabled = !matchDirs.length;
    recInput.style.cursor = "pointer";
    recInput.addEventListener("change", () => {
      matchRecursive = !!recInput.checked;
      try {
        chrome.storage.local.set({ [MATCH_RECURSIVE_STORE]: matchRecursive });
      } catch (e) {
        /* ignore */
      }
      dirMatchSig = "";
      if (matchDirs.length) scheduleDirMatch(50);
      if (activeTab === "dir") renderDirView();
    });
    recRow.appendChild(
      h(
        "label",
        { class: "m115-hide-opt" },
        recInput,
        document.createTextNode(" 遍历子目录（含所有子目录下的文件；目录很大时较慢）")
      )
    );
    if (!matchDirs.length) recRow.style.opacity = "0.55";
    info.appendChild(recRow);

    // 三态隐藏规则（单选）：仅列表页生效；详情页只标红不隐藏
    const modeRow = h("div", { class: "m115-dir-opt" });
    modeRow.appendChild(h("span", { text: "隐藏规则：" }));
    const modes = [
      ["none", "不隐藏"],
      ["hide", "隐藏已存在于所选目录的影片"],
      ["only", "只显示存在于所选目录的影片（隐藏其余）"],
    ];
    for (const [val, label] of modes) {
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "m115HideMode";
      radio.value = val;
      radio.checked = hideMode === val;
      radio.disabled = !matchDirs.length;
      radio.style.cursor = "pointer";
      radio.addEventListener("change", () => {
        if (!radio.checked) return;
        hideMode = val;
        try {
          chrome.storage.local.set({ [HIDE_MODE_STORE]: val });
        } catch (e) {
          /* ignore */
        }
        applyHideRule();
      });
      modeRow.appendChild(h("label", { class: "m115-hide-opt" }, radio, document.createTextNode(" " + label)));
    }
    if (!matchDirs.length) modeRow.style.opacity = "0.55";
    info.appendChild(modeRow);
    if (matchDirs.length) {
      info.appendChild(
        h("div", {
          class: "m115-dir-tip",
          text: "列表页命中整卡隐藏（番号+封面）；详情页只标红不隐藏；没有番号的卡片保持显示。",
        })
      );
    }

    // 一键转存当前页未收录影片（仅 javdb 列表页；全链路等待，按最新 LTX 依次尝试）
    if (isJavdbHost(location.hostname) && !isMovieDetailPage() && matchDirs.length && dirMatchStatus.ok) {
      const pending = getBatchPendingMovies();
      const batchBox = h("div", { class: "m115-dir-opt m115-batchbox" });
      if (batchRunning) {
        batchBox.appendChild(
          h("span", {
            class: "m115-batch-status",
            text:
              "批量转存中 " + batchState.done + "/" + batchState.total +
              "（成功 " + batchState.success + "，失败 " + batchState.fail + "）" +
              (batchState.current ? " · 当前 " + batchState.current : "") +
              (batchState.stage ? " · " + batchState.stage : ""),
          })
        );
        const stopBtn = h("button", { class: "m115-dir-btn danger", text: "停止" });
        stopBtn.addEventListener("click", () => {
          batchStop = true;
          showToast("将在当前影片处理完后停止", "info");
        });
        batchBox.appendChild(stopBtn);
      } else {
        batchBox.appendChild(h("span", { text: "当前页未收录影片：" + pending.length + " 部" }));
        const startBtn = h("button", { class: "m115-dir-btn primary", text: "一键转存未收录影片" });
        startBtn.disabled = !pending.length;
        startBtn.title = pending.length
          ? (batchOnlyLtx ? "按最新 LTX 依次尝试转存（每部等待完整链路）" : "按最新磁力依次尝试转存（无 LTX 的影片用非 LTX；每部等待完整链路）")
          : "当前页没有未收录影片";
        startBtn.addEventListener("click", () => startBatchTransfer());
        batchBox.appendChild(startBtn);
        // 「只转存 LTX」选项（默认勾选；勾选=只转存有 LTX 的影片，不勾选=无 LTX 的影片也用非 LTX 转存）
        const ltxLabel = h("label", { class: "m115-batch-ltx", title: "勾选：只转存有 LTX 磁力的影片；不勾选：没有 LTX 的影片也会用非 LTX 磁力转存" });
        const ltxChk = document.createElement("input");
        ltxChk.type = "checkbox";
        ltxChk.checked = batchOnlyLtx !== false;
        ltxChk.addEventListener("change", () => {
          batchOnlyLtx = !!ltxChk.checked;
          try {
            chrome.storage.local.set({ m115BatchOnlyLtx: batchOnlyLtx });
          } catch (e) {
            /* ignore */
          }
          renderDirView();
        });
        ltxLabel.appendChild(ltxChk);
        ltxLabel.appendChild(document.createTextNode(" 只转存 LTX"));
        batchBox.appendChild(ltxLabel);
        // 完成提示音（默认开，可关闭）
        const soundLabel = h("label", {
          class: "m115-batch-ltx",
          title: "批量转存结束（非手动停止）时播放提示音",
        });
        const soundChk = document.createElement("input");
        soundChk.type = "checkbox";
        soundChk.checked = batchSound !== false;
        soundChk.addEventListener("change", () => {
          batchSound = !!soundChk.checked;
          try {
            chrome.storage.local.set({ m115BatchSound: batchSound });
          } catch (e) {
            /* ignore */
          }
          renderDirView();
        });
        soundLabel.appendChild(soundChk);
        soundLabel.appendChild(document.createTextNode(" 完成提示音"));
        batchBox.appendChild(soundLabel);
        // 提示音音量（10~100%，默认 60；调整后自动试听）
        const volWrap = h("label", { class: "m115-batch-ltx", title: "提示音音量（调整后自动试听）" });
        volWrap.appendChild(document.createTextNode("音量 "));
        const volInput = document.createElement("input");
        volInput.type = "range";
        volInput.min = "10";
        volInput.max = "100";
        volInput.step = "10";
        volInput.value = String(Math.max(10, Math.min(100, Number(batchVolume) || 60)));
        volInput.style.width = "72px";
        volInput.style.margin = "0 4px";
        const volText = document.createElement("span");
        volText.textContent = volInput.value + "%";
        volText.style.fontSize = "11px";
        volText.style.color = "#86909c";
        volInput.addEventListener("input", () => {
          volText.textContent = volInput.value + "%";
        });
        volInput.addEventListener("change", () => {
          batchVolume = Math.max(10, Math.min(100, Number(volInput.value) || 60));
          try {
            chrome.storage.local.set({ m115BatchVolume: batchVolume });
          } catch (e) {
            /* ignore */
          }
          playBatchDoneSound(true);
        });
        volWrap.appendChild(volInput);
        volWrap.appendChild(volText);
        batchBox.appendChild(volWrap);
        // 试听
        const testSoundBtn = h("button", { class: "m115-dir-btn", text: "试听" });
        testSoundBtn.title = "试听完成提示音（使用当前音量）";
        testSoundBtn.addEventListener("click", () => playBatchDoneSound(true));
        batchBox.appendChild(testSoundBtn);
        // 完成桌面通知（默认开，可关闭）
        const notifyLabel = h("label", {
          class: "m115-batch-ltx",
          title: "批量转存结束时发送桌面通知（点击通知回到本页）",
        });
        const notifyChk = document.createElement("input");
        notifyChk.type = "checkbox";
        notifyChk.checked = batchNotify !== false;
        notifyChk.addEventListener("change", () => {
          batchNotify = !!notifyChk.checked;
          try {
            chrome.storage.local.set({ m115BatchNotify: batchNotify });
          } catch (e) {
            /* ignore */
          }
          renderDirView();
        });
        notifyLabel.appendChild(notifyChk);
        notifyLabel.appendChild(document.createTextNode(" 完成桌面通知"));
        batchBox.appendChild(notifyLabel);
        // 测试通知
        const testNotifyBtn = h("button", { class: "m115-dir-btn", text: "测试通知" });
        testNotifyBtn.title = "发送一条测试桌面通知（验证系统通知是否可用）";
        testNotifyBtn.addEventListener("click", async () => {
          try {
            if (myTabId == null) {
              const t = await sendMessage({ type: "getTabId" });
              if (t && t.tabId != null) myTabId = t.tabId;
            }
          } catch (e) {
            /* ignore */
          }
          sendMessage({
            type: "notifyBatchDone",
            title: "通知测试",
            message: "如果你看到这条通知，说明桌面通知可用。",
            tabId: myTabId,
          }).catch(() => {});
        });
        batchBox.appendChild(testNotifyBtn);
      }
      info.appendChild(batchBox);
    }

    // 一键移除不在所选目录中的影片（javdb；先搜索预览清单再确认删除）
    if (isJavdbHost(location.hostname) && !isMovieDetailPage() && matchDirs.length && dirMatchStatus.ok) {
      const cleanBox = h("div", { class: "m115-dir-opt m115-cleanbox" });
      if (cleanupState.loading) {
        cleanBox.appendChild(
          h("span", { text: "正在搜索 115 并比对所选目录（可能需要一些时间）…" })
        );
      } else if (cleanupState.running) {
        cleanBox.appendChild(h("span", { text: "正在移除 115 中不在所选目录的条目…" }));
      } else if (cleanupState.preview) {
        const pv = cleanupState.preview;
        const delItems = pv.items || [];
        const keepItems = pv.keepItems || [];
        const excluded = cleanupState.excluded;
        const expanded = cleanupState.expanded;
        const keepExpanded = cleanupState.keepExpanded;
        const selCount = delItems.filter((it) => !excluded.has(String(it.fid))).length;
        // 按所在目录（pid）分组，目录名显示搜索响应的 dp（父目录名；缺失用目录ID）
        const groups = new Map();
        const ensureGroup = (pid, dirName) => {
          const key = String(pid || "");
          if (!groups.has(key)) groups.set(key, { pid: key, dirName: dirName || "", del: [], keep: [] });
          const g = groups.get(key);
          if (!g.dirName && dirName) g.dirName = dirName;
          return g;
        };
        for (const it of delItems) ensureGroup(it.pid, it.dirName).del.push(it);
        for (const it of keepItems) ensureGroup(it.pid, it.dirName).keep.push(it);
        const groupList = Array.from(groups.values());

        const pvHead = h("div", { class: "m115-cleanhead" });
        pvHead.appendChild(
          h("div", {
            text:
              "待移除 " + delItems.length + " 项（已选 " + selCount + " 项），保留 " + keepItems.length + " 项" +
              (pv.skippedCodes && pv.skippedCodes.length
                ? "；跳过 " + pv.skippedCodes.length + " 个未定位到所选副本的番号"
                : ""),
          })
        );
        const allBtn = h("button", { class: "m115-dir-btn", text: "全选" });
        allBtn.addEventListener("click", () => {
          cleanupState.excluded = new Set();
          renderDirView();
        });
        const noneBtn = h("button", { class: "m115-dir-btn", text: "全不选" });
        noneBtn.addEventListener("click", () => {
          cleanupState.excluded = new Set(delItems.map((it) => String(it.fid)));
          renderDirView();
        });
        const expandAllBtn = h("button", { class: "m115-dir-btn", text: "全部展开" });
        expandAllBtn.addEventListener("click", () => {
          for (const g of groupList) {
            expanded.add(g.pid);
            if (g.keep.length) keepExpanded.add(g.pid);
          }
          renderDirView();
        });
        const collapseAllBtn = h("button", { class: "m115-dir-btn", text: "全部折叠" });
        collapseAllBtn.addEventListener("click", () => {
          expanded.clear();
          keepExpanded.clear();
          renderDirView();
        });
        const okBtn = h("button", {
          class: "m115-dir-btn danger",
          text: "确认移除 " + selCount + " 项",
        });
        okBtn.disabled = !selCount;
        okBtn.addEventListener("click", () => confirmDirCleanup());
        const cancelBtn = h("button", { class: "m115-dir-btn", text: "取消" });
        cancelBtn.addEventListener("click", () => {
          cleanupState.preview = null;
          cleanupState.excluded = new Set();
          cleanupState.expanded = new Set();
          cleanupState.keepExpanded = new Set();
          renderDirView();
        });
        // 操作栏放在列表上方，不用滚动页面就能点（用户规范）
        pvHead.appendChild(
          h("div", { class: "m115-cleanbtns" }, allBtn, noneBtn, expandAllBtn, collapseAllBtn, okBtn, cancelBtn)
        );
        cleanBox.appendChild(pvHead);

        const list = h("div", { class: "m115-cleanlist" });
        const SHOW_LIMIT = 200;
        let shownDel = 0;
        let shownKeep = 0;
        for (const g of groupList) {
          const isExp = expanded.has(g.pid);
          const groupRows = h("div", { class: "m115-cleangroup" });
          const header = h("div", { class: "m115-cleanheadrow" });
          const toggleBtn = h("button", {
            class: "m115-cleantoggle",
            text: isExp ? "▾" : "▸",
            title: isExp ? "收起该目录" : "展开该目录",
          });
          toggleBtn.addEventListener("click", () => {
            if (expanded.has(g.pid)) expanded.delete(g.pid);
            else expanded.add(g.pid);
            renderDirView();
          });
          header.appendChild(toggleBtn);
          if (g.del.length) {
            const allSel = g.del.every((it) => !excluded.has(String(it.fid)));
            const someSel = g.del.some((it) => !excluded.has(String(it.fid)));
            const gChk = document.createElement("input");
            gChk.type = "checkbox";
            gChk.checked = allSel;
            gChk.indeterminate = !allSel && someSel;
            gChk.title = "切换该目录下全部待移除项";
            gChk.addEventListener("change", () => {
              for (const it of g.del) {
                if (gChk.checked) excluded.delete(String(it.fid));
                else excluded.add(String(it.fid));
              }
              renderDirView();
            });
            header.appendChild(gChk);
          }
          const dirTitle =
            "📁 " + (g.dirName || "目录ID：" + g.pid) + "（待移除 " + g.del.length +
            (g.keep.length ? "，保留 " + g.keep.length : "") + "）";
          const dirSpan = h("span", { class: "m115-cleandir", title: dirTitle, text: dirTitle });
          dirSpan.style.cursor = "pointer";
          dirSpan.addEventListener("click", () => {
            if (expanded.has(g.pid)) expanded.delete(g.pid);
            else expanded.add(g.pid);
            renderDirView();
          });
          header.appendChild(dirSpan);
          groupRows.appendChild(header);

          if (isExp) {
            for (const it of g.del) {
              if (shownDel >= SHOW_LIMIT) continue;
              shownDel++;
              const key = String(it.fid);
              const chk = document.createElement("input");
              chk.type = "checkbox";
              chk.checked = !excluded.has(key);
              chk.addEventListener("change", () => {
                if (chk.checked) excluded.delete(key);
                else excluded.add(key);
                renderDirView();
              });
              const row = h(
                "div",
                { class: "m115-cleanrow" },
                chk,
                h("span", { class: "m115-cleanrowtext", title: it.n, text: cleanupItemLabel(it) })
              );
              // 「不移除该影片」：对影片条目（视频/目录），一键切换同番号所有目录下的待移除项
              if (it.code && (isVideoName(it.n) || !it.isFile)) {
                const codeItems = delItems.filter((x) => x.code === it.code);
                const allExcluded =
                  codeItems.length > 0 && codeItems.every((x) => excluded.has(String(x.fid)));
                const codeBtn = h("button", {
                  class: "m115-cleanmini",
                  text: allExcluded ? "恢复移除该影片" : "不移除该影片",
                });
                codeBtn.title = allExcluded
                  ? "恢复移除该影片（全部目录下的同番号条目）"
                  : "不移除该影片（同番号在所有目录下的条目都不删）";
                codeBtn.addEventListener("click", () => {
                  for (const x of codeItems) {
                    if (allExcluded) excluded.delete(String(x.fid));
                    else excluded.add(String(x.fid));
                  }
                  renderDirView();
                });
                row.appendChild(codeBtn);
              }
              groupRows.appendChild(row);
            }
            // 保留项：默认折叠（点开才列出）
            if (g.keep.length) {
              const kExp = keepExpanded.has(g.pid);
              const kBtn = h("button", {
                class: "m115-cleanmini m115-cleanminisub",
                text: (kExp ? "▾ 收起保留项" : "▸ 保留 " + g.keep.length + " 项") + "（不会移除）",
              });
              kBtn.addEventListener("click", () => {
                if (keepExpanded.has(g.pid)) keepExpanded.delete(g.pid);
                else keepExpanded.add(g.pid);
                renderDirView();
              });
              groupRows.appendChild(h("div", { class: "m115-cleanrow" }, kBtn));
              if (kExp) {
                for (const it of g.keep) {
                  if (shownKeep >= SHOW_LIMIT) continue;
                  shownKeep++;
                  groupRows.appendChild(
                    h("div", {
                      class: "m115-cleanrow m115-cleanrowkeep",
                      title: it.n,
                      text: "🔒 " + cleanupItemLabel(it) + "（保留：" + cleanupKeepReason(it.keepReason) + "）",
                    })
                  );
                }
              }
            }
          } else if (g.keep.length) {
            groupRows.appendChild(
              h("div", {
                class: "m115-cleanrow m115-cleanrowkeep",
                text: "🔒 保留 " + g.keep.length + " 项（不会移除）",
              })
            );
          }
          list.appendChild(groupRows);
        }
        if (shownDel < delItems.length || shownKeep < keepItems.length) {
          list.appendChild(
            h("div", {
              class: "m115-cleanrow",
              text: "… 条目较多，待移除/保留各仅显示前 " + SHOW_LIMIT + " 项",
            })
          );
        }
        cleanBox.appendChild(list);
      } else if (cleanupState.error) {
        cleanBox.appendChild(h("span", { text: "预览失败：" + cleanupState.error }));
        const retryBtn = h("button", { class: "m115-dir-btn", text: "重试" });
        retryBtn.addEventListener("click", () => startDirCleanupPreview());
        cleanBox.appendChild(retryBtn);
      } else {
        const codes = getCleanupCodes();
        cleanBox.appendChild(h("span", { text: "当前页已在所选目录的影片：" + codes.length + " 部" }));
        const cBtn = h("button", { class: "m115-dir-btn", text: "一键移除不在所选目录中的影片" });
        cBtn.disabled = !codes.length || batchRunning;
        cBtn.title = codes.length
          ? "搜索 115，移除不在所选目录中的同名条目（先展示清单确认）"
          : "当前页没有已存在于所选目录的影片";
        cBtn.addEventListener("click", () => startDirCleanupPreview());
        cleanBox.appendChild(cBtn);
      }
      if (cleanupState.result) {
        const r = cleanupState.result;
        cleanBox.appendChild(
          h("div", {
            text:
              r.ok
                ? "上次移除结果：成功移除 " + (r.removed || 0) + " 项（" + (r.groups || 0) + " 次删除请求）"
                : "上次移除结果：失败：" + (r.error_msg || r.error || "未知错误"),
          })
        );
      }
      info.appendChild(cleanBox);
    }
    body.appendChild(info);

    const bar = h("div", { class: "m115-dir-bar" });
    const addBtn = h("button", { class: "m115-dir-btn primary", text: "添加目录" });
    addBtn.disabled = matchDirs.length >= MAX_MATCH_DIRS;
    addBtn.title = addBtn.disabled ? "最多选择 " + MAX_MATCH_DIRS + " 个目录" : "选择要添加的 115 目录";
    addBtn.addEventListener("click", () => openDirBrowser());
    bar.appendChild(addBtn);
    if (matchDirs.length) {
      const refreshBtn = h("button", { class: "m115-dir-btn", text: "刷新目录" });
      refreshBtn.title = "刷新全部已选目录";
      refreshBtn.addEventListener("click", () => runDirMatch({ force: true }));
      bar.appendChild(refreshBtn);
      const clearBtn = h("button", { class: "m115-dir-btn danger", text: "清除选择" });
      clearBtn.addEventListener("click", () => saveMatchDirs([]));
      bar.appendChild(clearBtn);
    }
    body.appendChild(bar);
  }

  /* ================= 一键转存当前页未收录影片（javdb，全链路等待） ================= */

  const CONTENT_BUILD = "prefetch3-20261229"; // 内容脚本构建标识（写入批量日志，便于确认页面是否使用最新内容脚本）
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  // javdb 请求最小间隔（毫秒）：默认 2~3 秒随机；遇限流/拦截冷却后自适应增大（最多约 8~9 秒），避免连续触发限流
  let batchJavdbMinGap = 2000;
  const politeDelay = () => sleepMs(batchJavdbMinGap + Math.floor(Math.random() * 1000));

  // 批量完成提示音：Web Audio 合成两声短音（无音频文件、无网络请求）。
  // AudioContext 在用户点击「一键转存」时（用户手势）创建/恢复，避免结束时被自动播放策略拦截。
  let batchAudioCtx = null;
  function ensureBatchAudio() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!batchAudioCtx || batchAudioCtx.state === "closed") batchAudioCtx = new AC();
      if (batchAudioCtx.state === "suspended") batchAudioCtx.resume().catch(() => {});
      return batchAudioCtx;
    } catch (e) {
      return null;
    }
  }
  /**
   * 播放完成提示音（force=true 用于「试听」按钮/拖动音量后试听，忽略开关状态）。
   * 音量：master = 音量% × 0.7；三声混合（440 正弦垫音 + 880 正弦 + 1175 三角波），听感比单正弦更响。
   */
  function playBatchDoneSound(force) {
    if (!force && !batchSound) return;
    let ctx = null;
    try {
      ctx = ensureBatchAudio();
      if (!ctx) return;
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
      const volPct = Math.max(10, Math.min(100, Number(batchVolume) || 60));
      const master = ctx.createGain();
      master.gain.value = (volPct / 100) * 0.7; // 100% → 0.7，默认 60% → 0.42
      master.connect(ctx.destination);
      const t0 = ctx.currentTime + 0.03;
      const tone = (freq, start, dur, rel, wave) => {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = wave || "sine";
        osc.frequency.value = freq;
        g.gain.setValueAtTime(0.0001, start);
        g.gain.exponentialRampToValueAtTime(rel, start + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
        osc.connect(g);
        g.connect(master);
        osc.start(start);
        osc.stop(start + dur + 0.02);
      };
      tone(440, t0, 0.18, 0.22, "sine");
      tone(880, t0, 0.15, 0.55, "sine");
      tone(1175, t0 + 0.16, 0.22, 0.5, "triangle");
    } catch (e) {
      /* ignore */
    }
    // 播放结束后关闭本次创建的 AudioContext（避免长期占用；下次开始时重新创建）
    setTimeout(() => {
      try {
        if (ctx && batchAudioCtx === ctx) {
          ctx.close();
          batchAudioCtx = null;
        }
      } catch (e) {
        /* ignore */
      }
    }, 1400);
  }

  /** 当前页「未收录」（番号不在目录匹配集合中）的影片列表 */
  function getBatchPendingMovies() {
    if (!isJavdbHost(location.hostname)) return [];
    if (isMovieDetailPage()) return [];
    if (!matchDirs.length || !dirMatchStatus.ok) return [];
    const out = [];
    const seen = new Set();
    for (const { card, code } of collectPageCards()) {
      if (!code) continue;
      if (dirMatchMatched.has(code)) continue;
      if (seen.has(code)) continue;
      const a = card.querySelector("a.box") || card.querySelector("a[href]");
      if (!a) continue;
      const href = a.getAttribute("href") || "";
      if (!href || href.indexOf("/v/") < 0) continue;
      seen.add(code);
      out.push({ code, href, title: (a.getAttribute("title") || "").trim() });
    }
    return out;
  }

  /** 批量用的 javdb 请求：检测 429/403/503 与拦截页，冷却后重试一次 */
  async function batchFetchHtml(url, onCooldown) {
    let lastErr = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const resp = await fetch(url, { credentials: "include" });
        if (resp.status === 429 || resp.status === 403 || resp.status === 503) {
          lastErr = "HTTP " + resp.status;
          if (attempt < 2) {
            if (typeof onCooldown === "function") onCooldown("被限流 HTTP " + resp.status);
            batchState.stage = "被限流，冷却 30 秒后重试…";
            if (activeTab === "dir") renderDirView();
            await sleepMs(30000 + Math.floor(Math.random() * 15000));
            continue;
          }
          return { ok: false, error: lastErr, rateLimited: true };
        }
        if (!resp.ok) return { ok: false, error: "HTTP " + resp.status };
        const html = await resp.text();
        if (
          /just a moment|cf-browser-verification|challenge-platform|Attention Required|Too Many Requests/i.test(
            html.slice(0, 5000)
          )
        ) {
          lastErr = "疑似被站点拦截";
          if (attempt < 2) {
            if (typeof onCooldown === "function") onCooldown("疑似被拦截");
            batchState.stage = "疑似被拦截，冷却 30 秒后重试…";
            if (activeTab === "dir") renderDirView();
            await sleepMs(30000 + Math.floor(Math.random() * 15000));
            continue;
          }
          return { ok: false, error: lastErr, rateLimited: true };
        }
        return { ok: true, html };
      } catch (e) {
        lastErr = e && e.message ? e.message : String(e);
        if (attempt < 2) {
          await sleepMs(1500);
          continue;
        }
        return { ok: false, error: lastErr };
      }
    }
    return { ok: false, error: lastErr || "请求失败" };
  }

  /**
   * 无布局版番号提取（原始 HTML 里可能没有 JS 注入的 .sav-id）：
   * 优先 .sav-id（data-av/文本）；否则找容器内直接子元素文本形如「字母-数字」
   * （与页面版 codeFromContainer 的兜底一致，跳过 current-title/origin-title）；再否则容器文本开头。
   */
  function parsedScopeCode(scope) {
    if (!scope) return "";
    try {
      const sav = scope.querySelector(".sav-id");
      if (sav) {
        const raw = String(sav.getAttribute("data-av") || sav.textContent || "").trim();
        const m = raw.match(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/);
        if (m) return m[0];
      }
      for (const child of scope.children || []) {
        if (
          child.classList &&
          (child.classList.contains("current-title") || child.classList.contains("origin-title"))
        ) {
          continue;
        }
        const t = String(child.textContent || "").trim();
        const m = t.match(/^([A-Za-z]+-\d+)\b/);
        if (m) return m[1];
      }
      const self = String(scope.textContent || "").trim();
      const m2 = self.match(/^([A-Za-z]+-\d+)\b/);
      if (m2) return m2[1];
    } catch (e) {
      /* ignore */
    }
    return "";
  }

  /**
   * 从详情页 HTML（DOMParser 文档，无布局）提取 javdb 标题（规则与页面解析一致）：
   * 同容器内 .origin-title（原標題，隐藏但优先）→ 否则 .current-title；前缀番号（含无 sav-id 兜底）；
   * 末尾括号/生写真清理。
   */
  function extractTitleFromParsedDoc(doc) {
    try {
      const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
      const cur = doc.querySelector(".current-title");
      let title = "";
      let code = "";
      if (cur) {
        const scope = cur.closest("h1,h2,h3,h4,h5,h6") || cur.parentElement || doc;
        const origin = scope.querySelector(".origin-title");
        title = (origin && clean(origin.textContent)) || clean(cur.textContent);
        code = parsedScopeCode(scope);
      }
      if (!title) {
        const h2 = doc.querySelector("h2.title, h1.title, h1, h2");
        if (h2) {
          title = clean(h2.textContent);
          code = code || parsedScopeCode(h2);
        }
      }
      if (code && title.indexOf(code) !== 0) title = code + " " + title;
      return stripTrailingBrackets(title);
    } catch (e) {
      return "";
    }
  }

  /** 从详情页 HTML 提取封面图地址（javdb：div.video-meta-panel img；回退 og:image） */
  function extractImageFromParsedDoc(doc) {
    try {
      let src = "";
      const panel = doc.querySelector("div.video-meta-panel");
      const img = panel ? panel.querySelector("img") : null;
      if (img) {
        src = img.getAttribute("src") || img.getAttribute("data-src") || img.getAttribute("data-original") || "";
      }
      if (!src) {
        const meta = doc.querySelector('meta[property="og:image"], meta[name="twitter:image"]');
        if (meta) src = meta.getAttribute("content") || "";
      }
      src = String(src || "").trim();
      if (src.indexOf("//") === 0) src = "https:" + src;
      if (src.indexOf("/") === 0) src = location.origin + src;
      return src;
    } catch (e) {
      return "";
    }
  }

  /** 收集一部影片的全部磁力（详情页 + 短评各页），按哈希合并去重（优先名称含 LTX 的版本） */
  async function collectBatchCandidates(detailDoc, movie, opts) {
    opts = opts || {};
    const merged = new Map();
    const addItem = (it) => {
      if (!it || !it.url) return;
      const key = keyOf(it.url);
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, it);
        return;
      }
      if (!LTX_NAME_RE.test(String(prev.name || "")) && LTX_NAME_RE.test(String(it.name || ""))) {
        merged.set(key, it);
      }
    };
    for (const { href, el } of collectLinksFromDoc(detailDoc)) {
      const h = String(href || "").trim();
      if (!h) continue;
      addItem(buildItem(h, el));
    }
    let detailPath = "";
    try {
      detailPath = new URL(movie.href, location.origin).pathname.replace(/\/+$/, "");
    } catch (e) {
      detailPath = "";
    }
    if (detailPath) {
      const reviewUrl = location.origin + detailPath + "/reviews/lastest";
      let reviewPage = 0;
      const fetcher = async (url) => {
        reviewPage++;
        if (typeof opts.onPage === "function") opts.onPage(reviewPage);
        await politeDelay();
        const r = await batchFetchHtml(url, opts.onCooldown);
        if (r.ok) return r.html;
        if (r.rateLimited && typeof opts.onRateLimited === "function") opts.onRateLimited();
        return "";
      };
      const r = await fetchReviewItems(reviewUrl, fetcher);
      for (const it of r.items || []) addItem(it);
    }
    return Array.from(merged.values());
  }

  /** 批量转存一条磁力：带 waitComplete → 后台等待全链路（下载完成→重命名→移动→删旧目录） */
  async function transferBatchMagnet(ltxItem, title, imageUrl, detailUrl) {
    let imageBytes = null;
    if (imageUrl) {
      try {
        const r = await fetch(imageUrl, { credentials: "include" });
        if (r.ok) {
          const ct = r.headers.get("content-type") || "";
          if (!ct || /^image\//i.test(ct)) imageBytes = await r.arrayBuffer();
        }
      } catch (e) {
        imageBytes = null;
      }
    }
    try {
      const res = await sendMessage({
        type: "transferMagnet",
        url: ltxItem.url,
        magnetName: ltxItem.name,
        pageTitle: title,
        imageUrl,
        imageName: imageUrl ? getImageOriginalName(imageUrl) : "",
        referer: detailUrl,
        imageBytes,
        waitComplete: true,
      });
      return res || null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 加载一部影片的数据（详情页 + 评论 → 标题/封面/全部磁力），返回
   * { ok, rateLimited, error, detailUrl, title, imageUrl, candidates, timings }。
   * 供批量主流程与「预取下一部」共用（预取可与当前影片的 115 转存并行）。
   * timings: { detailMs, reviewMs, reviewPages, cooldowns }（用于日志诊断耗时/限流）。
   */
  async function loadMovieData(movie, tag) {
    const label = tag || movie.code || "";
    let detailUrl = "";
    try {
      detailUrl = new URL(movie.href, location.origin).href;
    } catch (e) {
      return { ok: false, error: "详情页地址非法", rateLimited: false, detailUrl: "" };
    }
    const timings = { detailMs: 0, reviewMs: 0, reviewPages: 0, cooldowns: 0 };
    const noteCooldown = (why) => {
      timings.cooldowns++;
      batchJavdbMinGap = Math.min(8000, Math.round(batchJavdbMinGap * 1.5));
      sendMessage({
        type: "logEvent",
        msg:
          "批量转存 " + label + "：" + why + " → 冷却 30~45 秒后重试（之后 javdb 请求间隔提升到约 " +
          (Math.round(batchJavdbMinGap / 100) / 10) + "~" + (Math.round((batchJavdbMinGap + 1000) / 100) / 10) + " 秒）",
      }).catch(() => {});
    };
    await politeDelay();
    const detailT0 = Date.now();
    const d = await batchFetchHtml(detailUrl, noteCooldown);
    timings.detailMs = Date.now() - detailT0;
    if (!d.ok) {
      return {
        ok: false,
        error: "详情页获取失败：" + d.error,
        rateLimited: !!d.rateLimited,
        detailUrl,
        timings,
      };
    }
    let doc = null;
    try {
      doc = new DOMParser().parseFromString(d.html, "text/html");
    } catch (e) {
      doc = null;
    }
    if (!doc) return { ok: false, error: "详情页解析失败", rateLimited: false, detailUrl, timings };
    let title = extractTitleFromParsedDoc(doc) || movie.title || movie.code || "";
    // 用列表卡片上的番号（目录匹配的权威番号）兜底补前缀：原始 HTML 里可能没有 .sav-id
    const mCode = String(movie.code || "").toUpperCase();
    if (mCode && title.toUpperCase().indexOf(mCode) !== 0) title = movie.code + " " + title;
    const imageUrl = extractImageFromParsedDoc(doc);
    let rateLimited = false;
    let candidates = [];
    const reviewT0 = Date.now();
    try {
      candidates = await collectBatchCandidates(doc, movie, {
        onRateLimited: () => {
          rateLimited = true;
        },
        onCooldown: noteCooldown,
        onPage: (n) => {
          timings.reviewPages = Math.max(timings.reviewPages, n);
        },
      });
    } catch (e) {
      candidates = [];
    }
    timings.reviewMs = Date.now() - reviewT0;
    if (rateLimited) {
      return { ok: false, error: "评论页被限流", rateLimited: true, detailUrl, timings };
    }
    return { ok: true, rateLimited: false, detailUrl, title, imageUrl, candidates, timings };
  }

  /** 预取下一部影片数据（当前影片等待 115 转存期间并行执行）；同一番号只取一次 */
  function prefetchMovieData(movie, tag) {
    if (!movie) return null;
    const key = String(movie.code || "");
    if (!key) return null;
    if (batchPrefetch.has(key)) return batchPrefetch.get(key);
    const label = tag || movie.code;
    sendMessage({
      type: "logEvent",
      msg: "批量转存预取 " + label + "：开始加载详情与评论（与当前转存并行）",
    }).catch(() => {});
    const timerText = (t) => {
      t = t || {};
      const s1 = ((t.detailMs || 0) / 1000).toFixed(1);
      const s2 = ((t.reviewMs || 0) / 1000).toFixed(1);
      return "详情 " + s1 + " 秒，评论 " + (t.reviewPages || 0) + " 页 " + s2 + " 秒，冷却 " + (t.cooldowns || 0) + " 次";
    };
    const p = loadMovieData(movie, label)
      .catch((e) => ({
        ok: false,
        error: e && e.message ? e.message : String(e),
        rateLimited: false,
        detailUrl: "",
      }))
      .then((r) => {
        if (r && r.ok) {
          sendMessage({
            type: "logEvent",
            msg:
              "批量转存预取 " + label + "：完成（磁力 " + ((r.candidates || []).length) + " 条；" +
              timerText(r.timings) + "）",
          }).catch(() => {});
        } else {
          sendMessage({
            type: "logEvent",
            msg:
              "批量转存预取 " + label + "：失败（" + ((r && r.error) || "未知") +
              (r && r.timings ? "；" + timerText(r.timings) : "") + "）",
          }).catch(() => {});
        }
        return r;
      });
    batchPrefetch.set(key, p);
    return p;
  }

  /** 处理一部影片：用（预取的）详情/评论数据 → 选候选磁力 → 按最新依次转存 */
  async function processBatchMovie(movie, idx, total, nextMovie) {
    const tag = "[" + (idx + 1) + "/" + total + "] " + movie.code;
    batchState.current = movie.code;
    batchState.stage = "获取详情与评论";
    if (activeTab === "dir") renderDirView();
    const dataPromise = batchPrefetch.get(String(movie.code || "")) || loadMovieData(movie, tag);
    let data = null;
    try {
      data = await dataPromise;
    } catch (e) {
      data = { ok: false, error: e && e.message ? e.message : String(e), rateLimited: false };
    }
    batchPrefetch.delete(String(movie.code || ""));
    if (!data || !data.ok) {
      const msg = (data && data.error) || "加载失败";
      await sendMessage({ type: "logEvent", msg: "批量转存 " + tag + "：" + msg }).catch(() => {});
      return { ok: false, reason: msg, abort: !!(data && data.rateLimited) };
    }
    const detailUrl = data.detailUrl;
    const title = data.title;
    const imageUrl = data.imageUrl;
    const candidates = data.candidates || [];
    // 当前影片转存（等待 115）期间，预取下一部的详情与评论（用户规范：提前解析下一步）
    if (nextMovie && !batchStop) prefetchMovieData(nextMovie, "[" + (idx + 2) + "/" + total + "] " + nextMovie.code);
    batchState.stage = "解析磁力与评论";
    if (activeTab === "dir") renderDirView();
    // 排序：按日期降序（无日期最后），同日期按大小降序
    const sortedAll = candidates
      .slice()
      .sort((a, b) => dateSortValue(b.date) - dateSortValue(a.date) || b.bytes - a.bytes);
    // 选项 A（用户确认）：有 LTX 的影片只用 LTX（不论该选项是否勾选）；
    // 没有 LTX 时：勾选「只转存 LTX」→ 跳过；未勾选 → 用非 LTX（全部磁力）按最新转存
    const ltxList = sortedAll.filter((it) => LTX_NAME_RE.test(String(it.name || "")));
    let candList = [];
    let kind = "";
    if (ltxList.length) {
      candList = ltxList;
      kind = "LTX";
    } else if (batchOnlyLtx) {
      await sendMessage({
        type: "logEvent",
        msg:
          "批量转存 " + tag + "：无 LTX 磁力（只转存 LTX 已开启，共 " + candidates.length +
          " 条磁力），跳过",
      }).catch(() => {});
      return { ok: false, reason: "无 LTX 磁力", skip: true };
    } else {
      candList = sortedAll;
      kind = "非 LTX";
    }
    if (!candList.length) {
      await sendMessage({
        type: "logEvent",
        msg: "批量转存 " + tag + "：没有可用磁力（页面与评论均无），跳过",
      }).catch(() => {});
      return { ok: false, reason: "无磁力", skip: true };
    }
    await sendMessage({
      type: "logEvent",
      msg:
        "批量转存 " + tag + "：共 " + candidates.length + " 条磁力，LTX " + ltxList.length +
        " 条（本次尝试 " + candList.length + " 条 " + kind + "），标题=" + title,
    }).catch(() => {});
    // 依次尝试（最新 → 较旧）；添加失败换下一个，任务已创建但后续失败则不再换
    for (let i = 0; i < candList.length; i++) {
      if (batchStop) return { ok: false, reason: "已停止", stopped: true };
      const cand = candList[i];
      batchState.stage = "转存 " + kind + " " + (i + 1) + "/" + candList.length;
      if (activeTab === "dir") renderDirView();
      const res = await transferBatchMagnet(cand, title, imageUrl, detailUrl);
      if (res && res.ok) {
        await sendMessage({
          type: "logEvent",
          msg:
            "批量转存 " + tag + "：成功（" + kind + " " + (i + 1) + "/" + candList.length + "：" +
            (cand.name || cand.url) + "）",
        }).catch(() => {});
        return { ok: true, reason: "" };
      }
      const why = (res && res.error_msg) || "未知错误";
      const addFailed = !res || res.addOk !== true;
      const cleanParts = [];
      if (res && res.imageCleanup) {
        cleanParts.push(
          "图片" +
            (res.imageCleanup.ok
              ? "已删除"
              : res.imageCleanup.skipped
                ? "未定位到上传图片"
                : "删除失败：" + (res.imageCleanup.error_msg || "未知"))
        );
      }
      if (res && res.videoCleanup) {
        cleanParts.push("影片" + (res.videoCleanup.ok ? "已删除" : "删除失败：" + (res.videoCleanup.error_msg || "未知")));
      }
      const cleanNote = cleanParts.length ? "，清理=" + cleanParts.join("+") : "";
      await sendMessage({
        type: "logEvent",
        msg:
          "批量转存 " + tag + "：" + kind + " " + (i + 1) + "/" + candList.length + " 失败（阶段=" +
          ((res && res.stage) || "?") + "，" + why + cleanNote + "），磁力=" + (cand.name || cand.url),
      }).catch(() => {});
      if (!addFailed) {
        // 任务已添加成功、后续环节失败：不再尝试其它磁力（避免重复任务/文件）
        await sendMessage({
          type: "logEvent",
          msg: "批量转存 " + tag + "：任务已创建但后续处理失败，按策略不再尝试其它磁力",
        }).catch(() => {});
        return { ok: false, reason: "后续处理失败：" + why };
      }
    }
    await sendMessage({
      type: "logEvent",
      msg: "批量转存 " + tag + "：全部 " + candList.length + " 条 " + kind + " 转存均失败",
    }).catch(() => {});
    return { ok: false, reason: "全部 " + kind + " 均失败" };
  }

  /** 开始批量转存（跨标签页互斥；完成后自动刷新目录并重新匹配） */
  async function startBatchTransfer() {
    if (batchRunning) return;
    if (!isJavdbHost(location.hostname)) {
      showToast("仅 javdb 页面支持批量转存", "error");
      return;
    }
    if (!matchDirs.length || !dirMatchStatus.ok) {
      showToast("请先选择 115 目录并完成匹配", "error");
      return;
    }
    const movies = getBatchPendingMovies();
    if (!movies.length) {
      showToast("当前页没有未收录影片", "info");
      return;
    }
    // 用户手势内先创建/恢复 AudioContext（提示音；避免结束时被自动播放策略拦截）
    if (batchSound) ensureBatchAudio();
    // 跨标签页互斥锁（带心跳与归属；心跳 60 秒未更新视为失效；同标签页刷新后的旧锁可直接接管）
    const LOCK_TTL = 60 * 1000;
    const writeLock = () => {
      try {
        chrome.storage.local.set({
          m115BatchRunning: {
            at: Date.now(),
            session: BATCH_SESSION_ID,
            tabId: myTabId == null ? null : myTabId,
          },
        });
      } catch (e) {
        /* ignore */
      }
    };
    let lockBlocked = false;
    try {
      // 查询当前标签页 id（后台提供；用于识别同标签页刷新后的旧锁）
      if (myTabId == null) {
        try {
          const t = await sendMessage({ type: "getTabId" });
          if (t && t.tabId != null) myTabId = t.tabId;
        } catch (e) {
          /* ignore */
        }
      }
      const st = await chrome.storage.local.get("m115BatchRunning");
      const lock = st && st.m115BatchRunning;
      if (lock) {
        const fresh = Date.now() - (lock.at || 0) < LOCK_TTL;
        const sameSession = lock.session === BATCH_SESSION_ID;
        const sameTab =
          myTabId != null && lock.tabId != null && String(lock.tabId) === String(myTabId);
        if (fresh && !sameSession && !sameTab) {
          // 确认持有锁的标签页是否还活着（标签页已关闭 → 旧锁失效，可接管）
          let alive = true;
          if (lock.tabId != null) {
            try {
              const r = await sendMessage({ type: "isTabAlive", tabId: lock.tabId });
              if (r && r.ok) alive = !!r.alive;
            } catch (e) {
              alive = true; // 无法确认时保守认为仍在运行
            }
          }
          if (alive) lockBlocked = true;
        }
      }
      if (!lockBlocked) writeLock();
    } catch (e) {
      /* ignore */
    }
    if (lockBlocked) {
      showToast("已有批量转存在运行中（其它标签页），请稍后再试", "error");
      return;
    }
    if (
      !window.confirm(
        "将对当前页 " + movies.length + " 部未收录影片依次转存。\n" +
          "只转存 LTX：" +
          (batchOnlyLtx
            ? "开启（只转存有 LTX 磁力的影片，无 LTX 的跳过）"
            : "关闭（没有 LTX 的影片也会用非 LTX 磁力转存）") + "\n" +
          "每部需等待 115 下载完成（最长约 30 秒）再继续，可能较久；期间请勿刷新/关闭本页。\n" +
          "会按 2~3 秒间隔请求 javdb，遇限流会冷却重试。\n确定开始吗？"
      )
    ) {
      try {
        await chrome.storage.local.remove("m115BatchRunning");
      } catch (e) {
        /* ignore */
      }
      return;
    }
    batchRunning = true;
    batchStop = false;
    batchPrefetch.clear();
    batchJavdbMinGap = 2000; // 每批重置 javdb 请求间隔
    batchState = {
      running: true,
      total: movies.length,
      done: 0,
      success: 0,
      fail: 0,
      skip: 0,
      current: "",
      stage: "",
      startedAt: Date.now(),
      abortReason: "",
    };
    if (activeTab === "dir") renderDirView();
    await sendMessage({
      type: "logEvent",
      msg:
        "批量转存开始：当前页未收录影片 " + movies.length + " 部（已选目录 " + matchDirs.length +
        " 个" + (matchRecursive ? "，含子目录" : "") + "，只转存 LTX：" +
        (batchOnlyLtx ? "是" : "否") + "，脚本=" + CONTENT_BUILD + "）",
    }).catch(() => {});
    const startedAt = Date.now();
    // 心跳：运行中每 15 秒刷新锁时间戳（页面异常关闭/刷新后最多 60 秒锁失效，可被接管）
    const heartbeatTimer = setInterval(writeLock, 15000);
    let summary = "";
    try {
      for (let i = 0; i < movies.length; i++) {
        if (batchStop) {
          batchState.abortReason = "用户停止";
          break;
        }
        let r = null;
        try {
          r = await processBatchMovie(movies[i], i, movies.length, movies[i + 1]);
        } catch (e) {
          r = { ok: false, reason: "异常：" + (e && e.message ? e.message : e) };
        }
        batchState.done++;
        if (r && r.ok) batchState.success++;
        else {
          batchState.fail++;
          if (r && r.skip) batchState.skip++;
        }
        if (r && r.abort) {
          batchState.abortReason = "被网站限流中止（" + (r.reason || "") + "）";
          await sendMessage({
            type: "logEvent",
            msg:
              "批量转存中止：" + batchState.abortReason + "（已处理 " + batchState.done + "/" +
              movies.length + "）",
          }).catch(() => {});
          break;
        }
        if (r && r.stopped) {
          batchState.abortReason = "用户停止";
          break;
        }
        if (activeTab === "dir") renderDirView();
      }
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      summary =
        "批量转存结束：共 " + movies.length + " 部，成功 " + batchState.success + "，失败 " +
        batchState.fail + (batchState.skip ? "（其中无 LTX/跳过 " + batchState.skip + "）" : "") +
        "，耗时 " + seconds + " 秒" + (batchState.abortReason ? "；" + batchState.abortReason : "");
      await sendMessage({ type: "logEvent", msg: summary }).catch(() => {});
    } finally {
      // 无论正常结束、停止还是异常，都清心跳并释放锁（避免残留锁卡住下次启动）
      clearInterval(heartbeatTimer);
      batchPrefetch.clear();
      batchRunning = false;
      batchState.running = false;
      try {
        await chrome.storage.local.remove("m115BatchRunning");
      } catch (e) {
        /* ignore */
      }
      if (activeTab === "dir") renderDirView();
    }
    showToast(summary, batchState.success > 0 ? "success" : "info");
    // 批量转存结束提醒（用户确认）：提示音 + 桌面通知；用户手动「停止」时不提醒
    if (batchState.abortReason !== "用户停止") {
      if (batchSound) playBatchDoneSound();
      if (batchNotify) {
        sendMessage({
          type: "notifyBatchDone",
          title: batchState.abortReason ? "批量转存已中止" : "批量转存完成",
          message: summary,
          tabId: myTabId,
        }).catch(() => {});
      }
    }
    // 完成后自动刷新目录并重新匹配（用户确认）
    try {
      await runDirMatch({ force: true });
    } catch (e) {
      /* ignore */
    }
  }

  /* ================= 一键移除不在所选目录中的影片（清理 115 副本） ================= */

  const VIDEO_EXT_RE = /\.(mp4|mkv|avi|wmv|mov|m4v|ts|m2ts|mts|mpg|mpeg|rmvb|rm|flv|webm|iso|vob|3gp|divx|f4v)$/i;
  const IMAGE_EXT_RE = /\.(jpg|jpeg|png|webp|gif|bmp|avif|heic)$/i;
  function isVideoName(n) {
    return VIDEO_EXT_RE.test(String(n || ""));
  }
  function isImageName(n) {
    return IMAGE_EXT_RE.test(String(n || ""));
  }
  /** 清理条目展示标签（按扩展名标注 影片/图片/目录/其它） */
  function cleanupItemLabel(it) {
    const name = String((it && it.n) || "");
    if (!it || !it.isFile) return "📁 " + name;
    if (isVideoName(name)) return "📹 " + name;
    if (isImageName(name)) return "🖼 " + name;
    return "📄 " + name;
  }
  function cleanupKeepReason(r) {
    return r === "selected"
      ? "在所选目录中"
      : r === "cloud"
        ? "云下载目录"
        : r === "protected"
          ? "所选目录/祖先目录"
          : "保留";
  }

  /** 当前页「已在所选目录中」的番号（按卡片顺序去重；仅 javdb 列表页） */
  function getCleanupCodes() {
    if (!isJavdbHost(location.hostname)) return [];
    if (isMovieDetailPage()) return [];
    if (!matchDirs.length || !dirMatchStatus.ok) return [];
    const seen = new Set();
    const out = [];
    for (const { code } of collectPageCards()) {
      if (!code) continue;
      if (!dirMatchMatched.has(code)) continue;
      if (seen.has(code)) continue;
      seen.add(code);
      out.push(code);
    }
    return out;
  }

  /** 预览：搜索 115 并分类（不删除）→ 展示待移除清单等待确认 */
  async function startDirCleanupPreview() {
    if (cleanupState.loading || cleanupState.running || batchRunning) return;
    if (!isJavdbHost(location.hostname)) {
      showToast("仅 javdb 页面支持", "error");
      return;
    }
    const codes = getCleanupCodes();
    if (!codes.length) {
      showToast("当前页没有已存在于所选目录的影片", "info");
      return;
    }
    cleanupState = { loading: true, running: false, preview: null, error: "", result: null, excluded: new Set(), expanded: new Set(), keepExpanded: new Set() };
    if (activeTab === "dir") renderDirView();
    let res = null;
    try {
      res = await sendMessage({
        type: "previewDirCleanup",
        codes,
        dirs: matchDirs.map((d) => ({
          cid: String(d.cid),
          crumbs: (d.crumbs || []).map((c) => ({ cid: String(c.cid), name: c.name })),
        })),
      });
    } catch (e) {
      res = null;
    }
    cleanupState.loading = false;
    if (res && res.ok) {
      cleanupState.preview = res;
      sendMessage({
        type: "logEvent",
        msg:
          "清理预览完成：待移除 " + (res.items || []).length + " 项，保留 " + (res.keepCount || 0) + " 项" +
          (res.skippedCodes && res.skippedCodes.length
            ? "，跳过 " + res.skippedCodes.length + " 个未定位到所选副本的番号（" + res.skippedCodes.join(",") + "）"
            : ""),
      }).catch(() => {});
    } else {
      cleanupState.error = (res && res.error) || "预览失败";
    }
    if (activeTab === "dir") renderDirView();
  }

  /** 确认移除：只提交勾选的（未被「不移除」的）条目；后台按 pid 分组批量删除（尽量少请求） */
  async function confirmDirCleanup() {
    const pv = cleanupState.preview;
    if (!pv || !pv.items || !pv.items.length || cleanupState.running || cleanupState.loading) return;
    const selected = pv.items.filter((it) => !cleanupState.excluded.has(String(it.fid)));
    if (!selected.length) {
      showToast("没有勾选要移除的条目（可勾选或取消「不移除该影片」）", "info");
      return;
    }
    if (
      !window.confirm(
        "确认从 115 移除这 " + selected.length + " 项不在所选目录中的条目吗？\n" +
          "（删除后进入 115 回收站，可在回收站恢复）"
      )
    ) {
      return;
    }
    cleanupState.running = true;
    if (activeTab === "dir") renderDirView();
    let res = null;
    try {
      res = await sendMessage({
        type: "executeDirCleanup",
        items: selected.map((it) => ({ fid: it.fid, pid: it.pid, n: it.n, code: it.code })),
      });
    } catch (e) {
      res = null;
    }
    cleanupState.running = false;
    cleanupState.preview = null;
    cleanupState.excluded = new Set();
    cleanupState.expanded = new Set();
    cleanupState.keepExpanded = new Set();
    cleanupState.result = res || { ok: false, error_msg: "执行失败" };
    if (activeTab === "dir") renderDirView();
    showToast(
      res && res.ok ? "已移除 " + (res.removed || 0) + " 项" : "移除失败：" + ((res && (res.error_msg || res.error)) || "未知错误"),
      res && res.ok ? "success" : "error"
    );
  }

  /**
   * 转存：通知后台添加离线任务；
   * 图片处理：页面上下文获取字节（显式 Referer = 当前页面地址，绕过防盗链）→
   * 交给后台上传到 115（不保存到本地）。
   */
  async function doTransfer(item, btn) {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = "转存中…";
    showToast("正在转存，请稍候…", "info");
    sendMessage({ type: "logEvent", msg: "点击转存：" + item.url + "（名称：" + item.name + "）" }).catch(() => {});

    // 页面上下文获取图片字节：
    // 仅 javbus 需要注入 Referer（用户规范：Referer: cur_url）；javdb 不需要，
    // 按页面自然请求（浏览器自动带来源/Cookie）即可
    let imageBytes = null;
    if (lastAnalysis.imageUrl) {
      const imageUrl = lastAnalysis.imageUrl;
      const referer = location.href; // 当前页面地址 = Referer（仅 javbus 使用）
      const needRefererInjection = isJavbusHost(location.hostname);
      // 仅 javbus：注册 DNR 注入（返回规则 id，取完后注销）
      let imgRuleId = null;
      if (needRefererInjection) {
        try {
          const reg = await sendMessage({
            type: "registerImageHeaders",
            url: imageUrl,
            referer: referer,
            timeout: 30000,
          }).catch(() => null);
          imgRuleId = reg && reg.ruleId ? reg.ruleId : null;
        } catch (e) {
          /* 注入注册失败不阻塞 */
        }
      }
      // fetch（偶发网络失败如 Failed to fetch 时重试一次）
      const fetchOpts = { credentials: "include" };
      if (needRefererInjection) {
        fetchOpts.referrer = referer; // javbus 强制发送完整页面地址
        fetchOpts.referrerPolicy = "unsafe-url";
      }
      let lastErr = "";
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const r = await fetch(imageUrl, fetchOpts);
          if (r.ok) {
            const ct = r.headers.get("content-type") || "";
            if (!ct || /^image\//i.test(ct)) {
              imageBytes = await r.arrayBuffer();
              sendMessage({
                type: "logEvent",
                msg: "图片下载成功：url=" + imageUrl + "，Referer=" + (needRefererInjection ? referer : "（自然来源）") + "（HTTP 200，" + imageBytes.byteLength + " 字节）",
              }).catch(() => {});
            } else {
              sendMessage({ type: "logEvent", msg: "页面内图片不是图片类型：" + ct }).catch(() => {});
            }
            break; // 成功或非图片类型即停止
          }
          lastErr = "HTTP " + r.status;
          if (attempt < 2) {
            await new Promise((res) => setTimeout(res, 800));
            continue;
          }
          sendMessage({
            type: "logEvent",
            msg: "图片下载失败：url=" + imageUrl + "，Referer=" + (needRefererInjection ? referer : "（自然来源）") + "（" + lastErr + "），转后台兜底",
          }).catch(() => {});
        } catch (e) {
          lastErr = e && e.message ? e.message : String(e);
          if (attempt < 2) {
            await new Promise((res) => setTimeout(res, 800));
            continue;
          }
          // 跨域图片会被 CORS 拦截，转后台兜底（javbus 注入 Referer/Cookie；javdb 直连）
          sendMessage({
            type: "logEvent",
            msg: "页面内获取图片被拦截（可能跨域 CORS）：" + lastErr + "，url=" + imageUrl + "，Referer=" + (needRefererInjection ? referer : "（自然来源）") + "，转后台兜底",
          }).catch(() => {});
        }
      }
      // 取完即注销注入规则
      if (imgRuleId) {
        try {
          await sendMessage({ type: "unregisterImageHeaders", ruleId: imgRuleId }).catch(() => {});
        } catch (e) {
          /* ignore */
        }
      }
    }

    try {
      const res = await sendMessage({
        type: "transferMagnet",
        url: item.url,
        magnetName: item.name,
        pageTitle: lastAnalysis.title,
        imageUrl: lastAnalysis.imageUrl,
        imageName: lastAnalysis.imageName,
        referer: lastAnalysis.referer,
        imageBytes: imageBytes, // ArrayBuffer 或 null
      });

      const parts = [];
      if (res && res.ok) {
        parts.push("转存成功 ✅，后台处理中（完成后重命名+上传图片）");
      } else {
        parts.push("转存失败：" + ((res && res.error_msg) || "未知错误"));
      }
      if (res && res.imageDownload) {
        if (res.imageDownload.ok) parts.push("图片已获取（" + (lastAnalysis.imageName || "") + "）");
        else if (res.imageDownload.error && res.imageDownload.error !== "页面未检测到图片")
          parts.push("图片获取失败：" + res.imageDownload.error);
        else parts.push("页面未检测到图片");
      }
      if (res && res.imageUpload) {
        if (res.imageUpload.ok) parts.push("图片已上传到115");
        else parts.push("图片上传失败：" + (res.imageUpload.error_msg || "未知错误"));
      }
      if (res && res.imageRename) {
        if (res.imageRename.ok) parts.push("图片已重命名为：" + res.imageRename.name);
        else parts.push("图片重命名失败：" + (res.imageRename.error_msg || ""));
      }
      showToast(parts.join(" · "), res && res.ok ? "success" : "error");
    } catch (e) {
      showToast("转存失败：" + (e && e.message ? e.message : e), "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "转存";
    }
  }

  /** 在弹框头部显示 115 Cookie 获取状态 */
  function setCookieStatus(ok) {
    if (ok) {
      cookieEl.textContent = "✅ 115 Cookie 已获取";
      cookieEl.className = "m115-cookie ok";
    } else {
      cookieEl.textContent = "⚠️ 未获取到 115 Cookie（请先登录 115.com）";
      cookieEl.className = "m115-cookie bad";
    }
  }

  async function refreshCookieStatus() {
    try {
      const res = await sendMessage({ type: "get115Cookies" });
      setCookieStatus(!!(res && res.ok));
    } catch (e) {
      setCookieStatus(false);
    }
  }

  /* ================= 工作日志视图 ================= */

  let lastLogSig = "";
  async function renderLog(force) {
    let res = null;
    try {
      res = await sendMessage({ type: "getLog" });
    } catch (e) {
      /* ignore */
    }
    const entries = (res && res.log) || [];
    // 无新日志不重绘（避免定时刷新时列表跳动/丢滚动位置）
    const sig = entries.length + "|" + (entries[0] ? entries[0].t + "|" + entries[0].msg : "");
    if (!force && sig === lastLogSig) return;
    lastLogSig = sig;
    const prevScroll = body.scrollTop;
    body.textContent = "";
    if (!entries.length) {
      body.appendChild(h("div", { class: "m115-empty", text: "暂无日志" }));
      return;
    }
    for (const e of entries) {
      const time = new Date(e.t).toLocaleTimeString("zh-CN", { hour12: false });
      const row = h(
        "div",
        { class: "m115-logrow " + (e.level || "info") },
        h("span", { class: "m115-logtime", text: time }),
        h("span", { class: "m115-logmsg", text: e.msg })
      );
      body.appendChild(row);
    }
    body.scrollTop = prevScroll;
  }

  function enterLogView() {
    logMode = true;
    headerTitleEl.textContent = "工作日志";
    logBtn.textContent = "返回";
    clearLogBtn.style.display = "";
    lastLogSig = "";
    renderLog(true);
  }

  function exitLogView() {
    logMode = false;
    headerTitleEl.textContent = "磁力链接分析";
    logBtn.textContent = "日志";
    clearLogBtn.style.display = "none";
    if (activeTab === "exists") {
      // 当前在「115结果」标签页 → 恢复该列表
      renderExists();
      return;
    }
    if (activeTab === "dir") {
      // 当前在「目录匹配」标签页 → 恢复该界面
      renderDirView();
      return;
    }
    // 切回分析视图时重新分析（可能期间短评链接已加载/页面动态内容已变化），避免显示旧列表
    const items = analyzePage();
    lastRender.items = items;
    render(items, lastRender.title, lastRender.imageUrl, lastRender.imageName);
    const rc = items.filter((it) => it.fromReview).length;
    sendMessage({ type: "logEvent", msg: "切回分析视图：共 " + items.length + " 条（其中短评 " + rc + " 条）" }).catch(() => {});
  }

  logBtn.addEventListener("click", () => {
    if (logMode) exitLogView();
    else enterLogView();
  });

  clearLogBtn.addEventListener("click", async () => {
    try {
      await sendMessage({ type: "clearLog" });
    } catch (e) {
      /* ignore */
    }
    renderLog();
  });

  /** 格式化"已存在"文案：番号xxx已存在<所在目录>中（目录来自查重响应第一个匹配项） */
  function formatExistsText(code, res) {
    let dirName = "";
    if (res && res.matches && res.matches.length && res.matches[0].dirName) {
      dirName = res.matches[0].dirName;
    }
    return "番号" + code + "已存在" + (dirName ? dirName + "中" : "");
  }

  /**
   * 查重：用页面权威番号（sav-id）查询 115，
   * 已存在 → 红色「番号xxx已存在[于xxx中]」；未保存 → 蓝色「番号xxx未保存」
   */
  async function checkMovieExists(title) {
    existsEl.textContent = "";
    existsEl.style.display = "none";
    if (!title) return;
    let res = null;
    try {
      res = await sendMessage({ type: "searchExisting", title, code: getSavIdCode() });
    } catch (e) {
      res = null;
    }
    if (res && res.ok) {
      const code = res.searchValue || "";
      // 记录匹配结果供「115结果」标签页使用
      lastExists = {
        ok: true,
        code,
        exists: !!res.exists,
        matches: Array.isArray(res.matches) ? res.matches : [],
      };
      updateExistsTabLabel();
      existsEl.style.display = "";
      if (res.exists) {
        existsEl.className = "m115-exists exists";
        existsEl.textContent = "⚠️ " + formatExistsText(code, res);
      } else {
        existsEl.className = "m115-exists missing";
        existsEl.textContent = "番号" + code + "未保存";
      }
      // 当前正停留在「115结果」标签页 → 刷新列表
      if (activeTab === "exists" && panelOpen) renderExists();
    } else if (res && !res.ok) {
      sendMessage({ type: "logEvent", msg: "115查重失败：" + (res.error || "未知错误") }).catch(() => {});
    }
  }

  /* ================= 按钮可拖动定位 ================= */

  let fabDragSuppress = false; // 拖拽结束后抑制一次 click

  /**
   * 让「分析」按钮可拖动，并把新位置保存到 chrome.storage.local（跨页面生效）。
   * 使用 Pointer Events（兼容鼠标与触摸），拖拽超过阈值视为拖动而非点击。
   */
  function makeFabDraggable(el) {
    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;

    el.addEventListener("pointerdown", (e) => {
      dragging = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      const rect = el.getBoundingClientRect();
      origLeft = rect.left;
      origTop = rect.top;
      el.style.right = "auto"; // 拖动后改用 left/top 定位
      el.style.left = origLeft + "px";
      el.style.top = origTop + "px";
      e.preventDefault();
      try {
        el.setPointerCapture(e.pointerId);
      } catch (err) {
        /* ignore */
      }
    });

    el.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) + Math.abs(dy) > 4) moved = true;
      // 限制在视口内
      const w = el.offsetWidth || 80;
      const h = el.offsetHeight || 40;
      const left = Math.max(0, Math.min(origLeft + dx, window.innerWidth - w));
      const top = Math.max(0, Math.min(origTop + dy, window.innerHeight - h));
      el.style.left = left + "px";
      el.style.top = top + "px";
    });

    el.addEventListener("pointerup", () => {
      if (!dragging) return;
      dragging = false;
      if (moved) {
        const rect = el.getBoundingClientRect();
        chrome.storage.local.set({
          m115FabPos: { left: Math.round(rect.left), top: Math.round(rect.top) },
        });
        fabDragSuppress = true;
      }
    });
  }

  // 恢复上次保存的按钮位置
  try {
    chrome.storage.local.get("m115FabPos", (o) => {
      const p = o && o.m115FabPos;
      if (p && typeof p.left === "number" && typeof p.top === "number") {
        fab.style.right = "auto";
        fab.style.left = p.left + "px";
        fab.style.top = p.top + "px";
      }
    });
  } catch (e) {
    /* ignore */
  }
  makeFabDraggable(fab);

  // 点击「分析」：获取标题 + 最大图片，分析磁力链接并弹框展示
  fab.addEventListener("click", async () => {
    if (fabDragSuppress) {
      fabDragSuppress = false; // 拖拽结束后的 click 不触发分析
      return;
    }
    const title = getContentTitle();
    const image = await findLargestImage();
    const imageUrl = image ? image.url : "";
    const imageName = imageUrl ? getImageOriginalName(imageUrl) : ""; // 下载/上传使用原始文件名
    lastAnalysis = { title, imageUrl, imageName, referer: location.href };
    const items = analyzePage();
    lastRender = { items, title, imageUrl, imageName };
    // 每次点击「分析」默认回到「磁力链接」标签页
    activeTab = "mag";
    tabMagBtn.className = "m115-tab active";
    tabExistsBtn.className = "m115-tab";
    tabDirBtn.className = "m115-tab";
    panel.classList.remove("m115-tab-exists", "m115-tab-dir");
    render(items, title, imageUrl, imageName);
    openPanel();
    refreshCookieStatus();
    checkMovieExists(title); // 查重：115 中是否已存在该影片
    loadReviewLinks(); // 异步解析短评（/reviews/lastest）中的磁力链接，完成后自动刷新列表
    // 上报分析日志
    const siteCands = getSiteSpecificTitleCandidates();
    sendMessage({
      type: "logEvent",
      msg:
        "分析完成：标题=" + (title || "无") +
        "，站点标题候选=" + (siteCands.join(" | ") || "无") +
        "，图片=" + (imageUrl || "未检测到") +
        "，原始文件名=" + (imageName || "无") +
        "，磁力链接=" + items.length + "个" +
        "（其中短评 " + items.filter((it) => it.fromReview).length + " 条）",
    }).catch(() => {});
  });

  // 关闭弹框
  mask.addEventListener("click", closePanel);
  closeBtn.addEventListener("click", closePanel);
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") closePanel();
    },
    true
  );

  // 接收后台通知：115 下载完成、重命名进度、目录遍历进度等
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "jobUpdate") {
      // 批量转存期间由批次自己记录进度，避免逐部弹出气泡/刷屏日志
      if (batchRunning) return;
      showToast(msg.text || "", msg.ok ? "success" : "error");
      sendMessage({ type: "logEvent", msg: "[通知] " + (msg.text || "") }).catch(() => {});
      return;
    }
    // 目录递归遍历的实时进度（后台节流推送）
    if (msg && msg.type === "dirProgress") {
      dirMatchProgress = {
        dirsVisited: Number(msg.dirsVisited) || 0,
        entriesCount: Number(msg.entriesCount) || 0,
      };
      if (activeTab === "dir" && dirMatchStatus.loading) renderDirView();
    }
  });

  // 页面加载后自动预热一次 115 Cookie（失败静默，不影响使用）
  sendMessage({ type: "get115Cookies" }).catch(() => {});

  // 恢复上次保存的排序方式（大小 / 日期）与 LTX 过滤
  try {
    chrome.storage.local.get("m115SortMode", (o) => {
      const m = o && o.m115SortMode;
      if (m === "date" || m === "size") {
        sortMode = m;
        updateSortButtons();
      }
    });
  } catch (e) {
    /* ignore */
  }
  try {
    chrome.storage.local.get("m115LtxFilter", (o) => {
      ltxFilter = !!(o && o.m115LtxFilter);
    });
  } catch (e) {
    /* ignore */
  }
  try {
    chrome.storage.local.get("m115BatchOnlyLtx", (o) => {
      batchOnlyLtx = o && o.m115BatchOnlyLtx === false ? false : true;
      if (activeTab === "dir") renderDirView();
    });
  } catch (e) {
    /* ignore */
  }
  try {
    chrome.storage.local.get(["m115BatchSound", "m115BatchNotify", "m115BatchVolume"], (o) => {
      batchSound = o && o.m115BatchSound === false ? false : true;
      batchNotify = o && o.m115BatchNotify === false ? false : true;
      const v = Number(o && o.m115BatchVolume);
      if (v >= 10 && v <= 100) batchVolume = v;
      if (activeTab === "dir") renderDirView();
    });
  } catch (e) {
    /* ignore */
  }

  // 批量转存进行中刷新/关闭页面 → 尽量释放自己的互斥锁（避免下次启动被旧锁挡住）
  try {
    window.addEventListener("pagehide", () => {
      try {
        if (batchRunning) chrome.storage.local.remove("m115BatchRunning");
      } catch (e) {
        /* ignore */
      }
    });
  } catch (e) {
    /* ignore */
  }

  // 预加载短评（/reviews/lastest）中的磁力链接，供「分析」弹框直接展示
  loadReviewLinks();

  // 目录匹配：恢复上次选择的 115 目录并匹配当前页
  loadMatchDirFromStorage();
  // 目录匹配：页面新增番号元素（列表加载/翻页/SPA）时重新匹配（防抖，不重复请求）
  if (isDirMatchHost()) {
    try {
      const dirObserver = new MutationObserver(() => scheduleDirMatch(350));
      dirObserver.observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) {
      /* ignore */
    }
  }

  // 页面加载完成后立刻分析并查重（用户规范）：
  // 已存在 → 红底「番号xxx已存在[于xxx中]」；未保存 → 蓝底「番号xxx未保存」；
  // 未出结果前保持「分析」（点击仍可正常分析）
  // 页面可能延迟渲染 sav-id/标题：重试最多 5 次（每次 1 秒）直到拿到权威番号
  (async () => {
    try {
      let title = getContentTitle();
      let code = getSavIdCode();
      for (let i = 0; i < 5 && !code; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        title = getContentTitle();
        code = getSavIdCode();
      }
      if (!title && !code) return;
      const res = await sendMessage({ type: "searchExisting", title, code });
      if (res && res.ok) {
        const outCode = res.searchValue || "";
        fab.title = "点击仍可分析（" + (title || "") + "）";
        if (res.exists) {
          fab.textContent = formatExistsText(outCode, res);
          fab.className = "m115-fab exists";
        } else {
          fab.textContent = "番号" + outCode + "未保存";
          fab.className = "m115-fab missing";
        }
      }
    } catch (e) {
      /* 静默失败，不影响分析按钮 */
    }
  })();

  // 监听页面动态加载的下载链接（切换标签等触发的新元素）：
  // 弹框打开时自动重新分析并刷新列表，识别新出现的 magnet/ed2k 链接
  let refreshTimer = null;
  function refreshAnalysis(items) {
    const list = items || analyzePage();
    lastRender.items = list;
    if (!panelOpen || logMode) return list;
    if (activeTab === "mag") render(list, lastRender.title, lastRender.imageUrl, lastRender.imageName);
    return list;
  }
  const dynamicObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type !== "childList" || !m.addedNodes.length) continue;
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        const hasLink =
          (node.matches && node.matches('a[href^="magnet:" i], a[href^="ed2k:" i]')) ||
          (node.querySelectorAll &&
            node.querySelectorAll('a[href^="magnet:" i], a[href^="ed2k:" i]').length > 0) ||
          (node.textContent && LINK_HINT_RE.test(node.textContent));
        if (hasLink) {
          if (panelOpen && !logMode) {
            clearTimeout(refreshTimer);
            refreshTimer = setTimeout(refreshAnalysis, 300); // 防抖
          }
          return;
        }
      }
    }
  });
  try {
    dynamicObserver.observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {
    /* 观察失败不影响使用 */
  }

  // 兜底：弹框打开期间定时自动重扫（覆盖 AJAX / innerHTML / SPA 等一切加载方式），
  // 同时检测 URL 变化（SPA 导航）并重新查重按钮状态
  let lastLinksSignature = "";
  let lastUrl = location.href;
  setInterval(() => {
    // SPA 导航：URL 变化 → 重新查重（更新按钮/弹框提示）
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      checkMovieExists(getContentTitle());
      // SPA 地址变化（可能切换了影片/页面）→ 清空旧短评缓存后重新解析
      if (reviewCache.url && reviewCache.url !== reviewUrlForPage()) {
        reviewCache = { url: "", items: [], loading: false, loaded: false, failedAt: 0 };
      }
      loadReviewLinks(); // 新页面 → 重新解析短评中的磁力链接
      (async () => {
        try {
          const title = getContentTitle();
          const code = getSavIdCode();
          if (!title && !code) return;
          const res = await sendMessage({ type: "searchExisting", title, code });
          if (res && res.ok) {
            const outCode = res.searchValue || "";
            fab.title = "点击仍可分析（" + (title || "") + "）";
            if (res.exists) {
              fab.textContent = formatExistsText(outCode, res);
              fab.className = "m115-fab exists";
            } else {
              fab.textContent = "番号" + outCode + "未保存";
              fab.className = "m115-fab missing";
            }
          }
        } catch (e) {
          /* ignore */
        }
      })();
    }
    // 日志视图：定时刷新（有新日志才重绘，不打断滚动）
    if (panelOpen && logMode) renderLog();
    // 弹框打开时：链接集合变化 → 刷新列表
    if (panelOpen && !logMode) {
      loadReviewLinks(); // 确保短评链接已加载（已缓存/请求中会直接返回）
      const items = analyzePage();
      const sig = items.map((it) => it.url).join("\n");
      if (sig !== lastLinksSignature) {
        lastLinksSignature = sig;
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => refreshAnalysis(items), 150);
      }
    }
    // 目录匹配兜底：已选目录时定时检查是否有新番号（番号未变不会发请求）
    if (matchDirs.length) scheduleDirMatch(200);
  }, 1500);
})();
