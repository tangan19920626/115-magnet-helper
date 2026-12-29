# javbus 页面解析实现

[← 返回 README](../README.md) · [通用页面解析](parsing-common.md) · [javdb 解析](javdb.md) · [功能实现](implementation.md)

## 域名

- `isJavbusHost(h) = /(^|\.)javbus\d*\.com$/i`（`javbus.com`、`javbus123.com` … 数字镜像域名）；
- 与 javdb 共用同一份内容脚本，进入后按域名分支处理。

## 列表页

```html
<div id="waterfall">
  <div class="item">
    <a class="movie-box" href="https://www.javbus.com/WAAA-718">
      <div class="photo-frame"><img src="/pics/thumb/cs1w.jpg" title="…"></div>
      <div class="photo-info"><span>…<br />
        <div class="item-tag">…</div>
        <date>WAAA-718</date> / <date>2026-12-25</date></span></div>
    </a>
  </div>
</div>
```

### 番号提取（`javbusCardCode(a)`）
- 取 `a.movie-box` 内**第一个 `<date>`** 的文本（第二个 `<date>` 是发行日期，不用）；
- 没有 `<date>` 时回退从 `href` 解析 `/([A-Za-z0-9]+-\d+)\/?$`；
- 统一转大写。

### 通用化（不依赖 `#waterfall`）
- 不以 `#waterfall` 为必需：直接扫描所有 `a.movie-box`；
- 卡片容器：`a.closest("#waterfall .item")` → `a.closest(".item")` → `a` 本身（搜索页 / 演员页等结构不同的列表也能用）。

### 用于目录匹配的番号

实现：`collectPageSavCodes`（javbus 分支）。
- 遍历所有 `a.movie-box` → `javbusCardCode`；标记元素 = 第一个 `<date>`（无则 `.photo-info`，再否则 `a`）；
- 再补上详情页 `<h3>` 内的 `.sav-id`。

### 用于隐藏/批量计数的卡片（`collectPageCards`）
- 每个 `a.movie-box` → 卡片（`#waterfall .item` → `.item` → `a`）→ `{ card, code }`，按卡片去重；
- 用于隐藏规则、一键移除计数等（一键转存/一键移除目前仅 javdb）。

## 详情页

- 判定 `isMovieDetailPage()`：
  1. 路径 `^/[A-Za-z0-9]+-\d+/?$`（如 `/WAAA-718`、`/START-607`）；
  2. 通用兜底：不是瀑布流列表（没有 `#waterfall a.movie-box`）且存在大图 `a.bigImage`；
- 标题：`.sav-id` 所在 `<h3>` 的可见文本（`visibleTextOf`；标记 `.m115-dirmark` 不计入）→ `START-607 おねだり…`；
- 番号：`.sav-id` 文本（`getSavIdCode` 第 3 步取可见 `.sav-id`，优先在标题标签内）；
- 图片（`getSiteSpecificImageUrl`）：`a.bigImage` 内图片（`currentSrc`/`src`/`data-src`/`data-original`/`data-lazy-src`），没有则取 `a.bigImage[href]`；相对路径拼当前页面 origin。

### 防盗链（Referer）
- javbus 图片需要 `Referer` 等于当前页面完整地址：
  - 内容脚本 fetch 时显式 `referrer = location.href` + `referrerPolicy: "unsafe-url"`（页面可能设 `no-referrer`，必须强制）；
  - 跨域 / 被 CORS/CSP 拦截时转后台兜底：合并图片域与页面域 Cookie（含 HttpOnly），通过 `chrome.declarativeNetRequest` 的 `modifyHeaders` 注入 `Referer` 与 `Cookie` 并移除 `Origin`；
  - DNR 会话规则**只对 javbus 注册**、且在响应完成/内容脚本用完后注销；
  - **javdb 不注入任何头**（其 CDN 不接受注入，按页面自然请求即可）。

### 短评
- `/reviews/lastest` 仅 javdb 使用（`reviewUrlForPage` 只匹配 `/v/<id>`）；
- javbus 当前页 DOM 中的 magnet/ed2k 链接照常由通用链接提取解析（锚点、文本、属性、容器、同源 iframe）。

## 目录匹配标记（javbus）
- 列表卡片命中：在第一个 `<date>`（番号元素）前插入 `<span class="m115-dirmark">【已存在】</span>`（红色 `#cf1322`，不改 date 文本）→ 显示为 `【已存在】WAAA-718`；
- 详情页命中：在 `<h3>` 内 `.sav-id` 前插入；
- 标记不参与文本/标题提取（`visibleTextOf` 跳过 `.m115-dirmark`）。

## 隐藏与瀑布流重排
- 隐藏规则作用于卡片（`a.movie-box` 的最近 `.item` 祖先，无则 `a.movie-box` 自身）：
  - 隐藏时给卡片加 `.m115-hidden-card`（`display:none !important`）；
  - **详情页只标红、不隐藏**（`cards = []`，并清除残留隐藏类）；
  - 没有番号的卡片在「只保留已存在」模式下保持显示；
- **瀑布流重排**：隐藏/恢复后触发 `window` 的 `resize` 事件（仅在隐藏状态变化时触发一次，避免抖动），让瀑布流重新排布；
- 页面左上角显示「已隐藏 N 部…」提示（文案随规则变化）。

## 其他
- 隐藏规则/遍历子目录/目录选择等设置与 javdb 共享（同一份 `chrome.storage.local`）；
- 目录匹配页面会按 javbus 的卡片结构收集/标记/隐藏；一键转存/一键移除为 javdb 专用功能。
