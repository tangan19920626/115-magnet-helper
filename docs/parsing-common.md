# 通用页面解析

javdb 与 javbus 共用的解析逻辑（`content.js`）。站点专属选择器见 [javdb](javdb.md) / [javbus](javbus.md)。

[← 返回 README](../README.md) · [功能实现](implementation.md) · [115 接口](115-api.md)

## 域名与入口
- manifest 在 `http://*/*`、`https://*/*` 注册内容脚本；脚本开头校验 `isJavdbHost || isJavbusHost`，都不是则直接退出；
- 所有 UI 在 Shadow DOM 内，避免页面样式干扰。

## 可见性与文本
- `isVisibleEl(el)`：`getClientRects().length > 0`（同时覆盖自身 `display:none` 与隐藏祖先）；异常时返回 `true`（不误伤）；
- `visibleTextOf(el)`：递归拼接文本节点，跳过 `SCRIPT/STYLE/NOSCRIPT`、不可见后代、以及插件插入的 `.m115-dirmark` 标记；`textContent` 会把隐藏元素（如 javdb 的 `.origin-title`）也算进来，因此标题解析要用它（隐藏的 `.origin-title` 文本直接取 `textContent`）。

## 标题

### 候选优先级（`getContentTitle`）
1. **站点专属**（先看 [javdb](javdb.md#标题提取) / [javbus](javbus.md#详情页)）；
2. `[id*="title" i]`、`[class*="title" i]`、`[itemprop="name"]`、`[class*="subject" i]`、`[class*="name" i]` 可见元素；
3. 可见 `h1~h6`；
4. 可见链接文字（跳过 `magnet:`/`ed2k:` 链接）；
5. 可见文本块 `p, td, li, article, section`。

- 每组取最长者，按优先级取第一个非空；
- 普通候选要求长度 4~300 且以字母/数字开头；站点专属候选长度 3~300（允许日文标题）；
- 排除下载链接文本（`ed2k://|file|` / `magnet:?` 特征）；
- **不使用浏览器标签页标题**；最后统一 `stripTrailingBrackets` 清理。

### 标题清理

实现：`stripTrailingBrackets`。
循环（最多 30 次）直至不再变化；若结果为空则返回原字符串：

1. 去掉末尾固定文案 `生写真3枚セット`（含全角 `３`）；
2. **最后一个空格后的内容包含「生写真」或「写真付き / 写真付」**（`/写真付/`）→ 去掉该段（含前面空格）；
   - 例：`标题 生写真3枚付き` / `标题 パンティと生写真付き` / `标题 パンティと写真付き` → `标题`；
3. 去掉末尾小括号及内容（全角 `（）` / 半角 `()`，支持嵌套；连续多个末尾括号依次去掉）；
   - **只判断小括号**，`【】` 等其它括号不判断（如 `HMN-916 【完全主観】 …` 不受影响）；
4. 按空格分段：某段**整体被小括号包住**（嵌套判断）→ 去掉该段及其后全部内容；
   - 例：`… ラストセックス （ブルーレイディスク） ノベルティパッケージ付き` → `… ラストセックス`。

## 链接提取（magnet / ed2k）
`collectLinksFromDoc(doc)` 合并多种方式：
1. 标准锚点 `a[href^="magnet:" i]` / `a[href^="ed2k:" i]`；
2. 文本节点（TreeWalker，按 URL 正则提取，清理尾部标点）；
3. `data-clipboard-text` / `data-url` / `data-link` / `data-magnet` / `data-ed2k` 等属性；
4. 容器 `textContent`（URL 被标签拆开时也能拼出）；
- `analyzePage()` 还会扫描**同源 iframe**（`contentDocument`，跨域跳过）；
- 页面内去重键 `keyOf(url)`：ed2k → `ed2k:<hash>`；magnet → `btih:<btih>`；否则原 URL。

### 条目字段（`buildItem`）
- `name`：磁力优先 `dn` 参数，否则链接文字；ed2k 取 URL 中文件名；
- `size` / `bytes`：磁力优先 `xl`；ed2k 取大小字段；否则取链接 title 或向上 4 层父元素文本中的 `1.2 GB` 之类；都没有 → 「未知大小」（排序 `bytes=-1` 沉底）；
- `date`：提取链接所在行/附近文本的 `2024-05-01`、`2024/5/3`、`2024年5月1日` 等；
- 来源标记 `fromReview`（短评）。

## 短评磁力
- 地址：当前页面 + `/reviews/lastest`（javdb：`/v/<id>/reviews/lastest`；javbus 不走此接口）；
- 翻页：`a.pagination-next[href]`，最多 `MAX_REVIEW_PAGES = 5` 页；
- 解析：`collectLinksFromDoc` 的结果 → `buildItem` → `fromReview = true`；
- 短评内按**完整 URL**去重（同一 ed2k 哈希不同文件名分别保留）；
- `reviewHasLtx(container, url)`：取评论容器 `textContent`，**去掉链接本身**与零宽字符后检查 `/ltx/i`（链接前/后都算）；若命中且名称未以 ltx 结尾 → 名称末尾追加 ` LTX`；
- 合并到页面列表（`analyzePage`）：完整 URL 相同的条目 → 仅给原条目 `fromReview = true`；否则作为独立条目加入；
- 缓存：同页只取一次；失败后 10 秒内不重复请求；页面 URL 变化时清空缓存并重新加载。

## 排序与过滤（弹框）
- 排序按钮「按大小 / 按日期」，存 `m115SortMode`：大小降序（`bytes` 升序排最后）；日期降序（`dateSortValue`，无日期最后）；
- 名称含 `ltx`（`LTX_NAME_RE = /ltx/i`）的条目数 > 0 时显示「LTX (N)」过滤标签，存 `m115LtxFilter`；过滤后仍可按大小/日期排序。

## 动态刷新
- `MutationObserver`：新增节点含 magnet/ed2k 链接特征 → 防抖（300ms）刷新分析列表（仅弹框打开且非日志视图）；
- 每 1.5 秒定时兜底：
  - 检测 URL 变化（SPA 导航）→ 重新查重、清空旧短评缓存并重新加载、更新悬浮按钮状态；
  - 弹框打开且非日志视图：`loadReviewLinks()` + `analyzePage()`，链接集合签名变化 → 防抖 150ms 刷新列表；
  - 已选目录时 `scheduleDirMatch(200)` 检查页面新番号（番号未变不发请求）；
  - 日志视图下刷新日志（有新日志才重绘）。
