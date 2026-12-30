# 功能实现与交互细节

本文说明各功能的实现流程、消息、存储键与交互细节。

[← 返回 README](../README.md) · [115 接口](115-api.md) · [javdb 解析](javdb.md) · [javbus 解析](javbus.md) · [通用页面解析](parsing-common.md)

## 115 查重

- 悬浮按钮点击（`fab` click）：
  1. `getContentTitle()` / `findLargestImage()` / `analyzePage()`；
  2. `activeTab = "mag"`，渲染弹框（`render`），打开弹框；
  3. `checkMovieExists(title)` → 消息 `searchExisting {title, code: getSavIdCode()}`；
- 后台 `searchExistingMovies(title, code)`：
  - 优先用内容脚本传来的权威番号，否则取标题开头 `leadingCode(title)`；
  - 调 115 文件搜索（`search_value=<番号>`，`limit=30`，`offset=0`）；
  - 匹配 `n` 以番号开头（不区分大小写，取前 20 条）；按 115 字段规则归一化为 `{n, isDir, fid, pid, dirName, s}`；
  - 返回 `{ok, exists, searchValue, matches}`；
- 内容脚本更新：悬浮按钮文字/颜色（红底「番号xxx已存在」/ 蓝底「番号xxx未保存」）、弹框顶部状态条、`lastExists`（供「115结果」用）；
  - 当前在「115结果」标签页且弹框打开 → 自动刷新该列表；
- 页面加载后 + 按钮点击时都会查重；SPA 地址变化时也重新查重。

## 「115结果」标签页

- 列出 `lastExists.matches`（115 中 `n` 以番号开头的文件/目录：名称 + 类型 + 所在目录）；
- 每行「移除」→ 消息 `remove115Files {items:[{pid,fid}]}` → 后台 `remove115Items`（按 `pid` 分组、`rb/delete` 进回收站）；
- 顶部「移除全部」会先确认，再一次性提交全部条目；
- 移除后重新查重并刷新列表，更新悬浮按钮状态。

## 目录匹配

### 选择目录
- 最多 5 个（`MAX_MATCH_DIRS`）；存储 `m115MatchDirs`（数组，每项 `{cid, name, path, crumbs}`；旧版 `m115MatchDir` 读取时迁移）；
- 「添加目录」：`openDirBrowser()` 逐级浏览 115 目录（`list115Dirs`，60 秒缓存），面包屑可点击、当前级不可点、点根目录回根目录；`confirmDirBrowser` 做重复/上限校验；
- 每个已选目录一行：可单独移除、单独刷新（`runDirMatch({forceCids:[cid]})`）；底部「刷新目录」（刷新全部）、「清除选择」；
- 所选目录、隐藏规则、遍历子目录设置 **javdb / javbus 共享**。

### 匹配流程（`runDirMatch`）
1. `collectPageSavCodes()` 取当前页番号（站点规则见 [javdb](javdb.md#用于目录匹配的番号)/[javbus](javbus.md#用于目录匹配的番号)）；
2. 计算签名 `cids|recursive|codes`；签名未变且非强制刷新 → 只补标记（不请求后台）；
3. 消息 `matchDirCodes {cids, codes, force, forceCids, recursive}`；
4. 后台 `matchDirCodesMulti`：
   - 每个目录 `getDirCodeSet`：读取目录下条目名称（分页取全，最多 20 页），用 `buildDirCodeSet` 提取**名称开头**的番号：
     - `^[a-z0-9]+(?:-[a-z0-9]+)*` 匹配开头，按 `-` 逐段累积前缀，**前缀含数字**才作为番号样式加入集合；
   - 非递归：只读所选目录的直接子项；递归（`collectRecursiveCodes`）：BFS 遍历所有子目录，`visited` 防循环/重复，共享预算 **200 目录 / 300 页 / 8 层 / 90 秒**，超限截断并在响应中标记 `truncated`；
   - 缓存：`m115DirCodesMap`，按 `cid`（递归按 `cid|rec`）缓存 15 分钟，最多 20 条；递归番号超过 3 万条只放内存不落盘；
   - 多个目录取**并集**（任意一个目录存在即算命中）；
   - 遍历中通过 `dirProgress` 推送进度（后台节流 600ms：已访问目录数、收集名称数）；`dirs` 字段返回每个目录的状态（`ok`、`error`、`total`、`codesCount`、`dirsVisited`、`failedCount`、`truncated`、`fromCache`）；
5. 响应 `matched`（页面番号中命中集合的）→ 内容脚本更新 `dirMatchMatched` / `dirMatchStatus`、给番号元素插入/移除【已存在】标记、`applyHideRule()`；
6. 匹配中页面出现新番号 → 结束后再跑一次（防抖重试）；`dirMatchBusy` 时延后调度；
7. 番号/目录/递归变化会**作废旧的一键移除预览**（避免按旧清单删除）。

### 页面标记
- 红色 `<span class="m115-dirmark">【已存在】</span>` 插在番号元素前（javdb：`.sav-id`/`.video-title`；javbus：第一个 `<date>`/`.sav-id`），不改番号元素自身文本；
- 标记不参与标题/文本提取（`visibleTextOf` 跳过 `.m115-dirmark`）。

## 隐藏规则（三态）

- 单选：不隐藏 / 隐藏已存在于所选目录的影片 / 只显示存在于所选目录的影片（隐藏其余）；存 `m115HideMode`（兼容旧 `m115HideExisting`）；
- `applyHideRule()`：
  - 不隐藏的条件：未选目录 / 匹配失败 / 全部目录读取失败 / 规则为「不隐藏」；
  - 部分目录失败或遍历被截断时，「只显示已存在」仍继续隐藏（用户确认）；
  - 卡片由 `collectPageCards()` 得到（javdb `.movie-list .item`；javbus `a.movie-box` 的 `.item` 祖先）；
  - 命中 → 加 `.m115-hidden-card`（`display:none !important`），未命中恢复；
  - **没有番号的卡片在「只保留已存在」模式下保持显示**；
  - **详情页只标红、不隐藏**（javdb `/v/<id>`；javbus `/<番号>`）；进入详情页会清除残留隐藏类；
  - 页面左上角显示「已隐藏 N 部…」（文案随规则变化）；
  - javbus：隐藏/恢复后触发一次 `resize` 让瀑布流重排（仅隐藏状态变化时触发，避免抖动）。

## 一键转存

### 入口与统计（仅 javdb 列表页）
- 按钮显示「当前页未收录影片：N 部」；N 由 `getBatchPendingMovies()` 统计：
  - `collectPageCards()` 中番号**不在** `dirMatchMatched` 的卡片（按番号去重），要求有 `a[href*="/v/"]`；
  - 按钮旁「只转存 LTX」复选框（默认勾选，存 `m115BatchOnlyLtx`，跨标签页同步）；
- 点击 → 跨标签页互斥锁 → 确认弹窗（显示只转存 LTX 状态与耗时提示）→ 逐个处理。

### 互斥锁（`m115BatchRunning`）
- 存 `{at, session, tabId}`；运行中每 15 秒心跳更新 `at`；
- 启动校验：心跳 > 60 秒未更新 → 旧锁失效可接管；同 `tabId`（刷新后的旧锁）→ 直接接管；其它标签页则用 `isTabAlive` 询问后台该标签页是否仍存在（已关闭 → 接管）；
- 页面 `pagehide` 时尽量释放自己的锁；`try/finally` 保证正常结束/停止/异常都会清心跳并释放锁；
- 时间戳在调用时记录（日志写入已串行化，见 [日志视图](#日志视图)）。

### 单部处理（`processBatchMovie`）
1. 取数据（可来自预取缓存，见下）→ `{ok, detailUrl, title, imageUrl, candidates, timings}`；
2. 标题：`extractTitleFromParsedDoc`（无布局版，规则同 [javdb](javdb.md#标题提取)）+ 列表卡片番号兜底前缀；
3. 磁力：`collectBatchCandidates` = 详情页磁力 + 评论磁力（`/v/<id>/reviews/lastest`，最多 5 页），按 `keyOf(url)`（哈希）合并去重（同哈希优先保留名称含 `ltx` 的版本）；
4. 候选选择（用户确认的规则）：
   - 有 LTX 的影片 → **只用 LTX**（不论选项如何）；
   - 没有 LTX：勾选「只转存 LTX」→ 跳过（日志「无 LTX 磁力…跳过」）；未勾选 → 用全部磁力（非 LTX）；
   - 排序：日期降序（无日期最后）、同日期按大小降序；
5. 逐个候选：`transferBatchMagnet` → 内容侧先尝试取封面字节（javdb 不注入 Referer）→ 消息 `transferMagnet {url, magnetName, pageTitle, imageUrl, imageName, referer, imageBytes, waitComplete: true}`；
6. 结果处理：
   - 成功（全链路：添加任务 + 下载链路成功 + **图片获取/上传/重命名均成功**）→ 结束本片；
   - **添加阶段失败**（`res.addOk !== true`）→ 尝试下一个候选；
   - **任务已创建但后续失败**（含图片环节失败）→ 不再换候选（避免重复任务/文件），并做失败清理；
   - 图片环节失败视为失败，会删除已下载并重命名的影片文件（见 [失败清理](#失败清理图片用户规范)）；
7. 每部写日志（尝试的磁力、阶段、失败原因、清理结果），结束写汇总（总数/成功/失败/跳过/耗时/中止原因）。

### 预取下一部（提速）
- `loadMovieData(movie, tag)`：详情页 fetch + `DOMParser` + 标题/封面 + 磁力（含评论）；
- `prefetchMovieData(movie, tag)`：在当前影片**开始转存前**启动下一部的 `loadMovieData`（不 await），结果存 `batchPrefetch`（按番号，只取一次）；
- 下一部 `processBatchMovie` 直接 `await` 该 Promise；批次开始/结束清空缓存；
- 预取日志：`批量转存预取 [i/n] 番号：开始加载详情与评论（与当前转存并行）` / `完成（磁力 N 条；详情 x 秒，评论 y 页 z 秒，冷却 N 次）` / `失败（…）`。

### 后台转存（`handleTransferMagnet`，waitComplete）
1. `getYunDownloadCid()`；
2. `add_task_url` + 取图片字节/字节处理并行；
3. 失败且 `error_msg` 含「已存在」→ 删除旧任务（`task_del`）→ 重新添加（`res` 以重试结果为准）；
4. `addOk = res.ok`；成功后**立即启动** `watchTaskAndRename`（下载轮询），与图片上传/重命名**并行**；
5. 图片上传/重命名：**仅 `addOk` 为真时执行**（添加失败不上传图片）；
6. 批量（`waitComplete`）：`await watchPromise` 得完整结果；手动单次转存：不等（异步）；
7. 最终结果：
   - `imageOk = imageRes.ok && imageUpload.ok && imageRename.ok`（图片获取/上传/重命名均成功；用户规范：任一失败也算失败）；
   - `finalOk = addOk && (waitComplete ? watchResult.ok : true) && imageOk`；
   - 返回 `{ok, addOk, stage, error_msg, imageDownload, imageUpload, imageRename, imageCleanup, videoCleanup, watchResult, waitComplete}`；
   - `stage`：`add`（添加失败）/ `watch`（下载链路）/ `image`（图片环节失败）；
   - 失败时 `abort` 相关字段由内容脚本按 `stage`/`addOk` 判断。

### 下载等待与后续（`watchTaskAndRename` / `renameFileById`）
- 轮询 `stat=12` → 任务离开列表 → 查 `stat=11`（判定细节见 [115 接口](115-api.md#等待下载完成)）；
- 按 `delete_file_id` 在云下载目录定位：
  - **目录**：进入重命名最大文件 → 移动到云下载目录 → 删除旧下载目录（`rb/delete`）；
  - **文件**：直接重命名；
- **删除旧下载目录失败**：视频已重命名并移入云下载目录 → **按成功处理**（返回 `ok:true` + `warning`），保留图片（用户确认）；
- 记录 `最终结果`：成功 / 失败（超时 / 未找到任务 / 重命名失败 / 移动失败等）。

### 失败清理图片（用户规范）
- 触发：本次尝试最终失败（`waitComplete && !finalOk`、或手动单次转存 watch 结束后最终失败）；
  包括：下载超时 / 下载中与已完成任务中均未找到任务 / 重命名失败 / 移动失败 / **图片获取·上传·重命名失败**；
- 删除对象：
  1. **已下载并重命名/移动到云下载目录的影片文件**（仅当下载链路成功、能拿到其 fid 时；fid/pid 来自 `renameFileById` 返回值）；
  2. **本次上传**到云下载目录的图片（若已上传）：
     - fid：`imageRename.fid` → `imageUpload.fileId` → 都没有则用上传前 `beforeIds` 快照列目录找「新增且扩展名匹配」的文件；
  - 影片与图片通常在云下载目录（同一 pid）→ `cleanupFailedAttemptFiles` 合并为**一次** `rb/delete`（尽量少请求）；找不到图片 fid 则日志「未能定位本次上传的图片」，不阻塞；
- 添加阶段失败：不上传图片、无下载产物 → 无需清理；
- 仅「删除旧下载目录失败」不算失败（`renameFileById` 返回 `ok:true`）→ 不清理；
- 手动单次转存：返回结果 `ok` 也包含图片是否成功；watch 异步结束后若最终失败（影片或图片）同样清理；
- 日志：`转存失败，删除本次上传的图片：已移除（fid=…）`、`转存失败，删除已下载并重命名的影片文件：已移除（fid=…）` / `失败：…`；
- 批量失败日志带 `清理=图片已删除+影片已删除`（或未定位/失败原因）。

### 限流与节奏
- javdb 请求间隔：默认 2~3 秒随机（`politeDelay`）；
- `batchFetchHtml`：遇到 `429/403/503` 或疑似拦截页（`just a moment` / `cf-browser-verification` / `challenge-platform` / `Attention Required` / `Too Many Requests`）→ 冷却 30~45 秒后重试一次；仍失败 → 标记 `rateLimited`；
- **自适应降速**：每次冷却后 `batchJavdbMinGap` ×1.5（下限 2s、上限 8s；每批重置），避免连续触发限流；
- 详情页获取/评论页失败或限流 → 日志并继续（限流使当前片失败时 → 中止批次）；
- 停止：`batchStop`，当前影片/当前候选处理完后停止；汇总里记录「用户停止」。

### 其余
- 结束后自动 `runDirMatch({force: true})` 刷新已选目录并重新匹配；
- 跨批次/跨页面状态清理：批次开始 `batchPrefetch.clear()`、`batchJavdbMinGap=2000`、finally 清心跳/锁/预取。

## 一键移除

### 预览（`previewDirCleanup`，仅 javdb 列表页）
1. 取当前页**已在所选目录**的番号（`collectPageCards()` 中 `dirMatchMatched.has(code)`，去重）；
2. 后台计算「允许目录」集合：
   - 所选目录 **及其子树**（`collectSubtreeDirIds`，BFS；沿用 200 目录 / 300 页 / 8 层 / 90 秒预算）；
   - 遍历被截断或子目录读取失败 → **中止**（避免误删）：`所选目录子目录过多…` / `所选目录部分子目录读取失败…`；
3. 保护：
   - 已选目录及其祖先（crumbs 中各级 cid）→ 不删；
   - **云下载目录及其子树** → 排除（定位不到云下载目录 → 中止）；
4. 逐番号搜索（`searchAllFilesByCode`，分页取全 + **番号边界匹配**：`codeBoundaryMatch`，番号后不能紧跟字母/数字）；
5. 分类：
   - 文件：父目录 `cid` ∈ 允许集合 → 保留；父目录在云下载子树 → 保留；
   - 目录：自身 `cid` 或父目录 `pid` ∈ 允许集合 / 云下载子树 / 受保护 → 保留；
   - 其余 → 待移除（`items`：`{fid, pid, n, isFile, code, dirName}`；`dirName` 取搜索响应的 `dp`）；
   - 某番号搜索结果里**没有**“在所选目录”的副本 → 该番号**跳过不删**（`skippedCodes`）；
6. 返回 `{ok, items, keepItems(含 keepReason: selected/cloud/protected), keepCount, skippedCodes, summaryByCode}`；
7. 内容脚本展示：按所在目录（`pid`）分组、目录名用 `dp`（缺失用目录 ID）；**默认全部折叠**、保留项默认折叠（点开查看）；顶部操作栏含「全选 / 全不选 / 全部展开 / 全部折叠 / 确认移除 N 项 / 取消」，并 `position: sticky` 吸顶；目录组/条目可勾选，目录组标题复选框支持半选；每个影片条目（视频/目录）旁「不移除该影片」一键取消同番号**所有目录下**的全部待移除条目（含图片）；
8. 确认后消息 `executeDirCleanup {items}`：按父目录 `pid` 分组，一次 `rb/delete` 带多个 `fid[i]`（尽量少请求）；逐条日志 + 汇总（移除数/删除请求次数/失败原因）；
9. 预览作废：页面番号/目录选择变化（`runDirMatch` 签名变化）或 `saveMatchDirs` / storage 变化时清空预览、勾选、折叠状态。

### 安全兜底
- 所选目录子树遍历不完整（截断/失败）→ 中止；
- 云下载目录无法定位 → 中止；
- 番号边界匹配，避免 `SSIS-115` 误中 `SSIS-1150`；
- 某番号没有在所选目录的副本 → 跳过该番号；
- 删除进回收站，可恢复。

## 完成提醒（提示音 + 桌面通知）

- 触发：批量转存**结束**时（正常结束 / 有失败 / 被限流中止）；用户手动点「停止」**不提醒**；
- 两个开关（默认均开启，记住选择）：
  - 「完成提示音」→ `m115BatchSound`；
  - 「完成桌面通知」→ `m115BatchNotify`；
- **音量**：滑块 10~100%（默认 60%，`m115BatchVolume`）；调整后自动试听；旁边有「试听」按钮（忽略开关状态，用当前音量播放）；
- **提示音**（`playBatchDoneSound(force)`）：
  - Web Audio 合成三声混合：440Hz 正弦垫音（0.18s）+ 880Hz 正弦（0.15s）+ 1175Hz 三角波（0.16s 起 0.22s）；总长约 0.4 秒；
  - 主增益 `master = 音量% × 0.7`（默认 60% → 0.42），各音带 12ms 淡入 / 指数淡出——无音频文件、无网络请求；
  - `AudioContext` 在用户点击「一键转存」时（用户手势）`ensureBatchAudio()` 创建/恢复，避免结束播放被自动播放策略拦截；播放后约 1.4 秒关闭该 context；
  - 同一结局用同一个音；页面被静音/系统静音时无声（浏览器行为）；Chrome 会混合多个标签页的声音，所以别的页面在放音不影响本提示音；
- **桌面通知**（消息 `notifyBatchDone {title, message, tabId}`）：
  - 后台 `chrome.notifications.create`（`type: "basic"`，`iconUrl = chrome.runtime.getURL("icon128.png")`，`priority: 2`，`requireInteraction: true` 保持显示直到处理/关闭）；
  - 标题：正常结束「批量转存完成」/ 中止「批量转存已中止」，内容为结束汇总（总数/成功/失败/耗时/中止原因）；
  - 点击通知 → 关闭通知并聚焦原标签页（`chrome.tabs.update(active)` + `chrome.windows.update(focused)`）；
  - 需要 manifest 权限 `notifications`（已加入）；`icon128.png` 新增为扩展图标与通知图标；
  - 「测试通知」按钮可发一条测试通知（验证系统通知是否可用）；
  - 发送结果写入工作日志（`桌面通知已发送/失败`）；
  - 注意：日志「已发送」只表示扩展创建通知成功；若系统未见通知，需检查系统/Chrome 通知权限（macOS：系统设置 → 通知 → Google Chrome 允许、关闭专注模式；Windows：通知与专注助手）。

## 日志视图

- 后台 `appendLog(level, msg)`：
  - 时间戳在调用时记录；写入**串行化队列**（`logWriteChain`），避免并发「读 storage → push → 写回」互相覆盖丢日志；
  - 最多 500 条（超出丢弃最旧）；`clearLog()` 会先等队列清空；
- 弹框右上角「日志」按钮切到日志视图（`logMode`）：
  - 标题变为「工作日志」、按钮变「返回」、显示「清空」；
  - `renderLog()`：无新日志不重绘（签名比对），重绘时保存/恢复 `scrollTop`；
  - 每 1.5 秒定时刷新（`panelOpen && logMode`）；
  - **日志视图下 `render` / `renderExists` / `renderDirView` 都直接返回**，避免后台进度刷新把日志内容覆盖成其它标签页（`activeTab` 仍是进入日志前的标签）；
  - 退出日志视图：`exitLogView()` / `switchTab()` 恢复对应标签页内容（置 `logMode=false` 后再渲染）；
- 内容脚本的 `[页面]` 日志通过消息 `logEvent` 追加；
- 批量转存期间屏蔽 `jobUpdate` 气泡/日志（由批次自己记录进度）。

## 图片抓取、上传与 DNR

- 站点专属图片：见 [javdb](javdb.md#图片) / [javbus](javbus.md#图片)；`findLargestImage()` 综合站点专属与页面图片取候选；
- 内容侧抓取：`fetch(imageUrl)`，**javbus** 用 `referrer: location.href` + `referrerPolicy: "unsafe-url"` 强制 Referer；**javdb** 不注入；失败重试详见代码；
- 后台兜底 `prepareImageDownload`：合并图片域与页面域 Cookie（含 HttpOnly），对 **javbus** 通过 `chrome.declarativeNetRequest` 会话规则注入 `Referer`/`Cookie`、移除 `Origin`；规则只匹配 fetch 类请求，SW 启动时清理遗留规则；仅 javbus 注册，取完即注销；
- 图片字节仅用于上传 115，不保存本地；上传后立即重命名为标题（`withOriginalExtension` 附原扩展名，避免标题含 `.` 截断）；
- 上传/重命名失败、失败清理等见 [115 接口](115-api.md#图片上传) 与 [一键转存](#一键转存)。

## 存储键（`chrome.storage.local`）

| 键 | 内容 |
|---|---|
| `m115SortMode` | 排序方式 `"size"` / `"date"` |
| `m115LtxFilter` | 是否只显示 LTX 磁力 |
| `m115FabPos` | 悬浮按钮位置 `{left, top}` |
| `m115Log` | 工作日志（最多 500 条） |
| `m115BatchOnlyLtx` | 「只转存 LTX」选项（默认 true） |
| `m115BatchSound` | 「完成提示音」选项（默认 true） |
| `m115BatchNotify` | 「完成桌面通知」选项（默认 true） |
| `m115BatchVolume` | 提示音音量 10~100（默认 60） |
| `m115BatchRunning` | 批量转存互斥锁 `{at, session, tabId}` |
| `m115MatchDirs` | 已选目录数组（旧 `m115MatchDir` 迁移） |
| `m115HideMode` | 三态隐藏规则 `none` / `hide` / `only`（旧 `m115HideExisting` 迁移） |
| `m115MatchRecursive` | 是否遍历子目录 |
| `m115DirCodesMap` | 目录番号集合缓存（按 `cid` / `cid|rec`，15 分钟） |

## 消息（内容脚本 → 后台）

| 消息 | 说明 |
|---|---|
| `get115Cookies` | 取 115 Cookie |
| `searchExisting` | 按番号查重 |
| `list115Dirs` | 列目录子目录（目录浏览器） |
| `matchDirCodes` | 目录匹配（多目录/递归/强制刷新） |
| `previewDirCleanup` | 一键移除预览（搜索分类不删除） |
| `executeDirCleanup` | 一键移除执行（按 pid 分组批量删除） |
| `remove115Files` | 「115结果」单条/全部移除 |
| `transferMagnet` | 转存（手动/批量；批量带 `waitComplete`） |
| `fetchHtml` | 短评 HTML 后台兜底抓取 |
| `registerImageHeaders` / `unregisterImageHeaders` | javbus 图片 Referer/Cookie DNR 注入注册/注销 |
| `getLog` / `clearLog` | 读/清日志 |
| `logEvent` | 内容脚本写日志（`[页面]` 前缀） |
| `getTabId` / `isTabAlive` | 批量转存锁归属 / 标签页存活检查 |
| `notifyBatchDone` | 批量转存结束的桌面通知 |

后台 → 内容脚本：`jobUpdate`（转存进度通知）、`dirProgress`（递归遍历进度）。

## UI 与交互

- 所有 UI 在 Shadow DOM 内；
- 右上角悬浮按钮可拖动（Pointer Events，拖拽 > 阈值视为拖动否则 click），位置存 `m115FabPos`；
- 弹框标签页：磁力链接 / 115结果 / 目录匹配；右上角「日志 / 返回」+「清空」；
- 弹框打开期间：定时刷新链接集合、短评加载、目录匹配检查、日志（仅日志视图）；
- 转存进度通过气泡（`jobUpdate`）提示；批量转存时屏蔽逐条气泡，由批次日志与进度行显示；
- 面板固定 `max-height: min(76vh, 600px)`、主体 `overflow-y: auto`，一键移除的目录组默认折叠、操作栏吸顶，避免整页滚动。
