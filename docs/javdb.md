# javdb 页面解析实现

[← 返回 README](../README.md) · [通用页面解析](parsing-common.md) · [javbus 解析](javbus.md) · [功能实现](implementation.md)

## 域名

- `isJavdbHost(h) = /(^|\.)javdb\d*\.com$/i`（`javdb.com`、`javdb581.com` … 数字镜像域名）；
- 内容脚本在 `<all_urls>` 注册，但达不到以上域名（及 javbus）时直接退出。

## 列表页

```html
<div class="movie-list">
  <div class="item">
    <a href="/v/AqDXq" class="box" title="…">
      <div class="cover">…</div>
      <div class="video-title"><strong>IPX-219</strong> BEAUTY VENUS 5</div>
      …
    </a>
  </div>
</div>
```

### 番号提取（`javdbCardCodeInfo(card)`）
1. 优先卡片内 `.sav-id`（`data-av` 或文本），取开头的 `^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*`；
2. 没有 `.sav-id`（脚本未注入/懒加载）→ 回退 `.video-title`：
   - 先取 `.video-title` 内 `<strong>` 的文本；
   - 否则取 `.video-title` 开头的「字母-数字」番号；
   - 要求同时含**字母、数字和连字符**（避免把普通单词当番号）；
3. 返回 `{ el, code }`：`el` 是插入【已存在】标记的元素（`.sav-id` / `<strong>` / `.video-title`）。

### 用于目录匹配的番号

实现：`collectPageSavCodes`（javdb 分支）。
- 遍历 `.movie-list .item` → `javdbCardCodeInfo`；
- 再补上**卡片之外**的 `.sav-id`（详情页 `h2` 等），跳过已在卡片内处理的；
- 结果按番号去重（大小写不敏感）。

### 用于隐藏/批量计数的卡片（`collectPageCards`）
- 遍历 `.movie-list .item` → `javdbCardCodeInfo` → `{ card, code(大写) }`；
- 隐藏规则、一键转存「未收录」计数、一键移除「已在所选目录」计数都用它。

## 详情页

- 判定：`isMovieDetailPage()` → 路径 `^\/v\/[^/]+`；
- 页面结构（标题区）：
  ```html
  <h2 class="title is-4">
    <strong><savdiv class="sav-id" data-av="IPX-883">IPX-883</savdiv></strong>
    <strong class="current-title">…</strong>
    <a class="meta-link">顯示原標題</a>
    <span class="origin-title" style="display:none">…</span>
  </h2>
  ```
  部分页面番号在普通 `<strong>`（无 `.sav-id`），故详情页提取有兜底（见下）。

### 标题提取

实现：`getSiteSpecificTitleCandidates`。
- 每个**可见** `.current-title`：
  - 标题内容优先同容器内 `.origin-title` 的 `textContent`（被 `display:none` 隐藏但正是原标题；`.current-title` 可能是中文译名）；
  - 没有 `.origin-title` → 用 `.current-title` 的**可见文本**（`visibleTextOf`，跳过隐藏元素）；
  - 番号由同容器 `codeFromContainer(scope)` 取，标题不以番号开头时补 `番号 + 空格`；
- 无上述候选时回退：title 类元素 → 标题元素 `h1~h6` → 链接文字（排除 magnet/ed2k）→ 文本块；
- 最后统一走 `stripTrailingBrackets` 清理（规则见 [通用页面解析](parsing-common.md#标题清理)）。

### 权威番号（`getSavIdCode` / `codeFromContainer`）
- `codeFromContainer(container)`：
  1. 容器内可见 `.sav-id`（取 `^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*`）；
  2. 容器内直接子元素文本以 `字母-数字` 开头（跳过 `.current-title`）；
  3. 容器自身文本开头 `^([A-Za-z]+-\d+)\b`；
- `getSavIdCode()`：`.current-title` 所在标题容器 → `h1.title/h2.title/h1/h2` → 任意可见 `.sav-id`（优先标题内）。
- 查重（`searchExisting`）把 `title` + `code` 传给后台，`code` 优先用 `getSavIdCode()`。

### 图片

实现：`getSiteSpecificImageUrl`。
- 取 `div.video-meta-panel` 内图片：`currentSrc` → `src` → `data-src` → `data-original` → `data-lazy-src`；
- 图片抓取：内容脚本页面上下文 fetch（javdb **不注入 Referer**）；失败由后台兜底（同样不注入头）；
- 批量转存解析详情页 HTML 时：`extractImageFromParsedDoc(doc)` 取 `div.video-meta-panel img`（src/data-src/data-original），回退 `og:image` / `twitter:image`，相对地址补全。

### 短评磁力
- 地址：`<origin>/v/<id>/reviews/lastest`（`reviewUrlForPage` → `/v/<id>` + `/reviews/lastest`）；
- 最多 5 页（`MAX_REVIEW_PAGES`），跟随 `a.pagination-next[href]`；
- 解析 `<dt class="review-item">` 等评论容器中的 magnet/ed2k 链接（复用通用链接提取）；
- 评论内磁力：`fromReview = true`；评论文字**去掉链接本身后**含 `ltx`（链接前后都算）且名称未以 ltx 结尾 → 名称追加 ` LTX`；
- 与页面磁力合并：完整 URL 相同 → 原条目标记 `fromReview`；否则**作为独立条目**加入（同一哈希不同文件名分别展示）；
- 短评结果缓存（同页复用），失败 10 秒内不重复请求。

## 批量转存（javdb）

- 仅列表页（`!isMovieDetailPage()`）；对每个未收录影片同源 `fetch` 详情页 `/v/<id>`（**原始 HTML**），`DOMParser` 解析；
- 原始 HTML 可能没有 JS 注入的 `.sav-id`，标题解析用**无布局版**：
  - `extractTitleFromParsedDoc(doc)`：`.current-title` 所在容器 → `.origin-title` 优先，否则 `.current-title`；番号 `parsedScopeCode(scope)`（`.sav-id` → 子元素文本 `字母-数字` → 容器文本开头）；
  - 再用列表卡片番号 `movie.code` 兜底补前缀（标题不以该番号开头 → 前补 `番号 + 空格`）；
  - 最后 `stripTrailingBrackets` 清理；
- 磁力/评论：`collectBatchCandidates(doc, movie)` 复用通用链接提取 + 短评抓取（短评 fetcher 带 2~3 秒间隔与限流处理），按 `keyOf(url)`（哈希）合并去重（同哈希优先保留名称含 `ltx` 的版本）；
- 候选选择（用户确认）：有 LTX 的影片只用 LTX；没有 LTX 时：勾选「只转存 LTX」→ 跳过，未勾选 → 用全部磁力（非 LTX），按日期降序（无日期最后，同日期大小降序）；
- 失败清理：本次尝试失败（含图片获取/上传/重命名失败）→ 删除本次上传到云下载目录的图片；若下载链路已成功，还会删除已下载并重命名的影片文件（详见 [功能实现](implementation.md#一键转存)）。

## 一键移除（javdb）

- 取当前页**已在所选目录**的番号：`collectPageCards()` 中 `dirMatchMatched.has(code)` 的（去重）；
- 其余流程见 [功能实现](implementation.md#一键移除)。

## 目录匹配标记（javdb）

- 列表卡片：命中 → 在 `.sav-id` 前（无则 `<strong>`/`.video-title` 前）插入 `<span class="m115-dirmark">【已存在】</span>`（红色 `#cf1322`，不改番号元素自身文本）；
- 详情页：在 `h2` 内 `.sav-id` 前插入；
- 标记本身不参与标题/文本提取（`visibleTextOf` 跳过 `.m115-dirmark`）；
- 隐藏规则：列表卡片 `.movie-list .item`；详情页只标红、不隐藏。
