# 115 磁力分析助手（Chrome 扩展）

仅在 **javdb.com / javbus.com 及其数字镜像域名**（如 `javdb581.com`、`javbus123.com`）生效的 Chrome 扩展（Manifest V3），完整流程：

1. **自动获取 Cookie**：自动获取 `https://115.com` 的 Cookie（后台获取并缓存，Cookie 变化时自动刷新）；
2. **自动查重**：页面加载完成后立刻分析并查重（用标题最前面的字母-数字番号查询 115）：
   - 已存在 → 右上角按钮变为**红底「番号xxx已存在」**；
   - 未保存 → 按钮变为**蓝底「番号xxx未保存」**；
   - 点击按钮仍可正常分析；
3. **分析**：点击右上角「分析」按钮后：
   - 从**网页内容**中获取完整标题（不使用浏览器标签页标题）。候选优先级：
     **站点专属优先**——
     javdb.com：格式为「**番号 + 标题内容**」，即同容器内的
     `<savdiv class="sav-id">`（番号）与标题内容组合 →
     "IPX-883 标题"；**标题内容优先取同容器内的 `.origin-title`（原標題，虽被
     `display:none` 隐藏但正是要用的文本；此时 `.current-title` 可能是中文译名）**，
     没有 `.origin-title` 时才用 `.current-title` 自身可见文本（`visibleTextOf`，
     其余隐藏元素不计入）；
     **标题末尾的括号及括号内内容会被去掉**（如 `…（ブルーレイディスク）`，
     连续多个末尾括号依次全部去掉；**仅判断小括号（全角/半角圆括号 （）()），
     【】等其它括号不判断**）；末尾以「生写真」开头的内容也去掉
     ——**最后一个空格后的内容以「生写真」开头则去掉该段**（如 `标题 生写真3枚付き` → `标题`），
     以及无空格时的固定文案 `生写真3枚セット`；**标题按空格分段后，若某一段整体被小括号包含**
     （如 `（ブルーレイディスク）`、`（A）（B）`），则去掉该段及其后的全部内容
     （如 `… ラストセックス （ブルーレイディスク） ノベルティパッケージ付き` → `… ラストセックス`；
     但 `HMN-916 【完全主観】 …` 这类中括号段不受影响）；
     以上规则循环处理（可交替出现），直到不再变化；
     javbus.com：`.sav-id` 所在 `<h3>` 的可见文本 → "START-607 おねだり...恋渕ももな"；
     不存在站点专属候选时才回退到 title 类元素 / 标题元素 / 链接文字 / 文本块，
     显示在弹框最上面；
   - **115 查重**：用页面权威番号（`savdiv.sav-id` 文本）GET 调用
     `https://webapi.115.com/files/search?offset=0&limit=30&search_value=<番号>&date=&aid=1&cid=0&pick_code=&type=&count_folders=1&source=&format=json`
     查询 115；遍历响应 `data`，若存在 `n` 以该番号开头（不区分大小写）的对象，
     则显示**红色「⚠️ 番号xxx已存在<所在目录>中」**（115 data 字段：文件用 `dp` 父目录名、
     目录用自身 `n`），否则显示**蓝色「番号xxx未保存」**；右上角按钮同样显示该状态；
   - **「115结果」标签页**：点击「分析」后弹框顶部有「磁力链接 / 115结果」两个标签；
     「115结果」列出 115 中**名称以该番号开头**的文件/目录（名称 + 类型 + 所在目录），
     每行右侧有**「移除」**按钮、列表最上方有**「移除全部」**按钮（移除全部会先确认）；
     移除调用 `POST https://webapi.115.com/rb/delete`（`pid`=父目录 id、`fid[i]`=文件/目录 id、
     `ignore_warn=1`），文件 `pid` 取所在目录 `cid`、目录 `pid` 取父目录 `pid`；
   - 弹框按行展示页面所有下载链接（**magnet 磁力 + ed2k 电驴**，名称 + 大小），
     每条带「转存」按钮；列表上方有**排序按钮**「按大小 / 按日期」（按大小降序或按日期降序，
     无日期的排最后；选择会记住），默认按大小排序；
     若解析出的磁力名称中有含 `ltx`（不区分大小写）的条目，排序栏会出现 **「LTX (N)」过滤标签**，
     点击后**只保留名称含 LTX 的磁力**（再点取消），过滤后仍可按大小/日期排序；选择会记住；
   - 每条同时展示**日期**（从链接所在行/附近文本提取 `2024-05-01`、`2024/5/3`、`2024年5月1日` 等格式，
     如 javbus 表格的「分享日期」列；找不到则不显示日期徽章）；
   - **动态内容自动刷新**：MutationObserver + 定时重扫（弹框打开时每 1.5 秒比对链接集合），
     页面切换标签、SPA 导航、AJAX 等新加载的 magnet/ed2k 链接都会自动进入列表；
   - **多方式提取**：标准 `<a href>` 锚点 + 文本节点 + `data-clipboard-text` 等属性 +
     容器 textContent（URL 被标签拆开时也能拼出）+ 同源 iframe；
   - **短评/评论区磁力链接**：短评内容不在当前页面 DOM 中，扩展会 GET
     「当前页面地址 + `/reviews/lastest`」（如 `https://javdb.com/v/pkkrk/reviews/lastest`），
     解析返回 HTML 中的 `<dt class="review-item">`（`<p>ed2k://...` / `magnet:?xt=...`）
     并自动跟随 `a.pagination-next`（最多 5 页）；内容脚本被 CSP 拦截时转由后台代取。
     解析结果与页面磁力链接合并、去重、按大小排序（短评的日期取自评论时间）；
     弹框中**短评来源的磁力链接带橙色「短评」标签**，计数栏显示「其中短评 N 条」，
     日志还会记录「短评链接已并入列表：共 N 条（其中短评 M 条）」便于确认合并结果；
     若该短评内容（**去掉磁力链接本身后**的其余文字，链接之前或之后都算）包含 `ltx`
     （不区分大小写），磁力名称末尾会追加 ` LTX`（如 `IPZ-947.mp4` → `IPZ-947.mp4 LTX`；
     仅 URL 自身含 ltx 不触发）；
   - 标题候选会**排除下载链接（magnet/ed2k）相关文本**，避免 ed2k 磁力被当成标题；
   - 无下载链接时弹框提示 **无资源**；
3. **转存**：点击「转存」后：
   - 使用 115 Cookie 以 POST 调用 `https://115.com/web/lixian/?ct=lixian&ac=add_task_url` 添加离线任务，
     根据响应中的 `state` / `error_msg` 判断并提示结果；
   - **任务已存在时自动重建**：若添加失败且 `error_msg` 含「已存在」，取响应中的 `info_hash`
     （兜底从 magnet 的 `urn:btih:` 解析）调用
     `POST https://clouddownload.115.com/web/?ac=task_del`（参数 `sign`/`time`/`uid` 来自
     `ct=offline&ac=space`、`flag=0`、`hash[0]=<info_hash>`）删除旧任务，然后**重新添加**；
   - **同时**处理页面图片：站点专属优先（javdb.com 取 `div.video-meta-panel` 内的图片地址；
     javbus.com 取 `a.bigImage` 内的图片地址，相对路径拼接在 `https://www.javbus.com` 之后）——
     由**页面上下文**获取字节（显式 `Referer` = 当前页面地址，绕过防盗链 403），
     只用于上传 115，**不保存到本地**（无下载弹框）；
   - **上传后立即重命名**：按原始文件名在目录中找到刚上传的图片，重命名为网页内容标题
     （115 自动保留扩展名）；
4. **完成检测与处理**（后台异步，用户规范）：
   - **转存后立即**把图片上传到「云下载」目录并重命名为网页内容标题（**不等磁力下载完成**）；
     上传后若列表暂时查不到（115 列表延迟/重名改名）：优先用上传响应里的文件 id 直接重命名，
     否则**轮询目录列表最多 6 次**，按「精确名称 → 忽略大小写 → 名称前缀 → 上传前不存在的新文件」
     逐级匹配（上传前记录目录已有文件 id 用于新增文件比对）；
   - **记住任务凭证**：add_task_url 响应的 `infohash`（任务凭证）与 `name`（下载文件名）；
   - **轮询任务状态**：`POST https://115.com/web/lixian/?ct=lixian&ac=task_lists`
     （参数 `page=1&stat=12` 查询下载中任务）：遍历 `task` 列表，若对象 `url` 与本次
     磁力链接相同 → 任务未完成（记录 `delete_file_id`），继续轮询，**最多 30 秒**，超时提示下载超时；
     下载中列表没有本次任务 → 改 `stat=11` 查询已完成任务，若 `url` 匹配 → 下载完成，取 `delete_file_id`；
     两个列表都没有 → 提示**下载失败**；
   - **按 delete_file_id 重命名**：在「云下载」目录中按任务的 `delete_file_id`（作为文件 id）
     定位下载产物——**目录** → 进入并重命名其中最大的文件，然后**将该文件移动到云下载目录**，
     再**删除这个已空的下载目录**（`POST https://webapi.115.com/rb/delete`，
     参数 `pid=<该目录的父目录id>`、`fid[0]=<该目录id>`、`ignore_warn=1`）；
     **文件** → 直接重命名该文件（已在云下载目录，无需移动）
     （`POST webapi.115.com/files/batch_rename` 重命名，`POST webapi.115.com/files/move`
     移动，参数 `pid=<云下载cid>`、`fid[0]=<文件fid>`）；
     重命名时**新名称会附上原文件的扩展名**（如 `… .mp4`）——115 把名称中最后一个 `.`
     当扩展名分隔符，标题本身带 `.`（如 `SSIS-115 新人NO.1STYLE …`）时不带扩展名会被截断；
   - **图片不再移动**（留在云下载目录）。

## 文件结构

```
115-magnet-helper/
├── manifest.json     # Manifest V3 配置（cookies / storage / alarms / declarativeNetRequest）
├── background.js     # 后台 Service Worker：Cookie、转存、图片上传、task_lists 轮询 + 按 file_id 重命名
├── content.js        # 内容脚本：分析按钮、弹框、内容标题/图片/磁力分析、查重、转存交互
└── popup.html        # 点击工具栏图标时的说明弹窗
```

## 安装方法

1. 打开 Chrome，地址栏输入 `chrome://extensions/` 并回车；
2. 打开右上角的 **开发者模式** 开关；
3. 点击 **加载已解压的扩展程序**，选择本 `115-magnet-helper` 文件夹；
4. 安装完成后，**先在浏览器中登录 115.com**（扩展会自动获取登录 Cookie）。

> 更新代码后，请在 `chrome://extensions/` 点击扩展卡片上的 **刷新** 按钮重新加载。

## 使用说明

1. 打开任意网页（http/https），右上角出现「分析」按钮；
2. 点击「分析」：弹框顶部显示网页内容标题，下方列出全部磁力链接（可按大小或日期排序，
   默认按大小从大到小）；无磁力链接时提示「无资源」；
3. 点击某条的「转存」：
   - 气泡提示转存结果（成功/失败 + `error_msg`）；
   - 页面图片自动下载到本地下载目录，文件名为「标题 + 扩展名」；
   - 转存成功后，后台开始监控（每分钟轮询一次「云下载」目录）：
     - 目录中出现与磁力名称相同的文件 → 判定下载完成；
     - 找到该目录中最大的文件 → 重命名为网页内容标题；
     - 把页面图片上传到该目录（`sampleinitupload` + OSS 上传）；
     - 进度通过气泡实时提示。

## 调试：图片地址与工作日志

- 点击「分析」后，弹框标题栏下方会显示 **🖼️ 图片地址**（以及保存文件名），
  图片下载失败时可直接复制该地址到浏览器打开验证（如 404 / 防盗链 / 需登录等）。
- 弹框右上角 **「日志」** 按钮打开工作日志视图（再点「返回」回到列表，可「清空」）：
  - 记录内容脚本事件：分析完成（标题/图片/文件名/磁力数量）、点击转存、后台通知；
  - **图片下载会记录实际使用的 URL 与 Referer**（如 "图片下载成功：url=…，Referer=https://www.javbus.com/xxx（HTTP 200，N 字节）"、
    "图片下载失败：…（HTTP 403）"），后台兜底也会记录注入的 Referer 与 Cookie 条数——
    便于核对防盗链（javbus 要求 Referer 等于页面完整地址）是否生效；
  - 记录后台事件：收到转存请求、转存结果、图片校验/下载结果、新增目录检测、重命名结果、
    图片上传结果、超时等；
  - 日志带时间戳与级别（信息蓝 / 成功绿 / 错误红），持久化在 `chrome.storage.local`（最多 500 条）。

## 实现要点

- **转存接口**：
  - 先 `GET https://115.com/?ct=offline&ac=space`（携带 Cookie）取得官方 `sign` / `time` / `uid`，
    无需自行计算签名；
  - 再 `POST https://115.com/web/lixian/?ct=lixian&ac=add_task_url`，表单参数
    `uid`、`sign`、`time`、`url`（`url` 为磁力链接）；
  - `state` 为 `true`/`1` 视为成功，失败展示 `error_msg`。
- **完成检测**（用户规范）：`GET https://webapi.115.com/files` 列根目录 → 找 `n == "云下载"` 的目录
  取其 `cid` → `GET .../files?aid=1&cid=<cid>` 列该目录 → `data` 中对象的 `n` 与转存磁力链接名称相同
  即下载完成（名称未知时按规范取首个对象判定）。
- **找最大文件**（用户规范）：比较目录中每个对象的 `s` 属性（字节大小），取最大；
  若目录内无文件（多文件种子场景），进入子目录一层查找。
- **重命名**（用户规范）：`POST https://webapi.115.com/files/batch_rename`，
  仅传 `files_new_name[<最大文件fid>]` = 网页内容标题（标题中的非法文件名
  字符 `\ / : * ? " < > |` 等会被清理）。
- **图片获取**：站点专属选择器优先（javdb `div.video-meta-panel`、javbus `a.bigImage` + 域名拼接）；
  内容脚本在页面上下文 `fetch` 获取字节时，**显式指定 `referrer` = 当前页面地址 +
  `referrerPolicy: "unsafe-url"`** 强制发送完整 Referer（用户规范：`Referer: cur_url`）——
  javbus 等站点可能设置了 `no-referrer` 引用策略，浏览器会把同源请求的 Referer 也剥掉导致 403，
  必须强制覆盖；同时携带本站 Cookie（`credentials: "include"`）；
  跨域 CDN 或页面内被 CORS/CSP 拦截时，转后台兜底——后台合并**图片域名与页面域名**的
  Cookie（含 HttpOnly），再通过 **`chrome.declarativeNetRequest` `modifyHeaders` 规则**
  把页面 Referer 与 Cookie 写入请求头、并**移除 Origin 头**（与 wget 行为一致）后 fetch；
  DNR 在网络层对包括扩展自身请求在内的所有请求生效（`chrome.webRequest` 拦截不到扩展
  自身发起的请求，会导致注入无效、仍 403），因此 manifest 需要 `declarativeNetRequest`
  权限与 `<all_urls>` 主机权限；
  图片字节**只用于上传 115，不保存到本地**（无下载弹框）。
- **图片上传**：获取字节后立即执行，`sampleinitupload.php`（filename/filesize/target=U_1_<云下载目录cid>）→
  用响应中的 OSS 字段（host/object/policy/OSSAccessKeyId/success_action_status/callback/signature）
  把图片字节 multipart 上传到 `host`；上传成功后把该图片重命名为网页内容标题。
- **后台保活**：等待可能持续数小时，Service Worker 会被浏览器回收；
  待办任务持久化在 `chrome.storage.local`，并用 `chrome.alarms`（每 1 分钟）定时唤醒轮询，
  SW 重启后自动恢复，最长等待 24 小时。
- **UI 隔离**：所有界面元素放入 Shadow DOM，避免页面样式干扰按钮/弹框。
- **名称与大小**：名称优先取磁力链接 `dn` 参数，其次取链接文字；大小优先取 `xl` 参数（字节），
  其次从链接附近文本中匹配（如 `2.1 GB`），均无则显示「未知大小」（排序时沉底）。

## 注意事项

- 需要保持扩展权限包含 `cookies`、`storage`、`alarms`、`declarativeNetRequest`
  与 `<all_urls>` 主机权限（manifest 已配置）。
- 图片**不再下载到本地**（用户选择），只上传到 115——因此不会有任何下载保存框弹出。
- 图片获取/上传失败时，日志会记录具体原因（HTTP 状态、Content-Type 等）；
  打开弹框右上角「日志」即可定位。防盗链图片需要先在该浏览器登录对应网站
  （扩展会读取该网站 Cookie 并随请求注入）。
- **不影响页面图片加载**：DNR 头注入规则**只匹配 fetch 请求**（xmlhttprequest/other），
  绝不作用于页面 `<img>` 等图片请求；SW 启动时会自动清理遗留的 DNR 会话规则，
  避免规则残留干扰 javdb/javbus 的 CDN 图片加载（如 ERR_ADDRESS_UNREACHABLE）。
- **按钮可拖动**：右上角「分析」按钮（含"番号xxx已存在/未保存"状态）可按住拖动到任意位置，
  位置会保存并跨页面生效（`chrome.storage.local`）；拖拽结束后不会误触发分析弹框。
- **图片获取自动重试**：偶发网络失败（如 `Failed to fetch`）时，内容脚本 fetch 重试 1 次、
  后台兜底最多重试 3 次（延迟 1s/2s，javbus 最后一次去掉注入改直连）；
- **按站点注入 Referer**：仅 **javbus** 需要注入 `Referer`（用户规范：`Referer: cur_url`）；
  **javdb 不注入任何头**（其 CDN 不接受注入，按页面自然请求即可），内容脚本与后台均按站点区分。
- 若 115 接口行为变化导致重命名/上传失败，可对照 115 网页端 DevTools 中真实网络请求调整
  `background.js` 顶部的接口地址。
- 请仅用于个人学习与合法资源转存，遵守相关法律法规。
