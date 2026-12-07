# Q0–Q4 第二轮独立复核报告

**评估人**：第三方独立评估者（怀疑者立场，第二轮）
**评估对象**：`D:\9_Code_Workspace\obsidian-video-live-notes`（`main` @ `2491564` + 未提交工作区）
**任务书**：`_diag/reviewer-brief-round2.md`
**上一轮报告**：`docs/q4-independent-review.md`
**修复记录**：`docs/review-fixes.md`
**复核时段**：2026-12-07 13:06–13:30（本地）
**纪律执行**：只读。未 `commit/push/checkout/reset`，未删文件，未改任何源码或文档。全部临时脚本在 `%TEMP%\vm_review2\`。

> **方法学声明**：复核期间工作区仍在被改。`node tools/test-counts.cjs` 我先后看到
> **811（53+758，13:08）** 与 **821（53+768，13:25）** 两个值——期间新增了测试。
> 本文数字均标注取数时刻；判定按代码与规范，不按某一瞬间的绿灯。
>
> **本轮方法**：上一轮的教训是"只测了自己想到的绕过"。本轮刻意做三件事：
> (1) SSRF 全部走**生产默认路径**（不注入 `dnsLookup`、不注入 `fetch`）；
> (2) 引用白名单的判定全部走**完整 `commitDraft`**，而不是只调 `sanitizeEmbeds`；
> (3) 每个"已修"结论都配一个**反向用例**（要么我把它打破，要么我证明它没被打破）。

---

## 一、结论

一句话：**4 个问题里 2 个真修好、2 个只修了样本没修类型**，另外新发现 3 个中高severity问题，
并且上一轮的「重要 5 / 6 / 8 / 9」一条没修。

| # | 上轮问题 | 本轮判定 |
|---|---|---|
| 1 | SSRF 可绕过 | **部分修好**——DNS 解析层真实生效且生产默认路径下有效，上轮 4 条样本全拦；但 4 类内嵌 IPv4 的 IPv6 前缀仍能穿过**解析层**（不只是字面层） |
| 2 | AI 可自行决定磁盘路径 | **部分修好**——上轮 3 条样本全拦，合法引用**没有**被误杀；但过滤只认两种语法，HTML `<img>`、引用式链接、含空格的路径整类放行且零留痕 |
| 3 | 测试数字系统性失真 | **基本修好，新脚本本身不可靠**——821 这个数现在是真的；但同句里的"文件数"又写错且两份文档互相矛盾，取数脚本永不返回非零退出码 |
| 4 | Golden Set 的 real-note 不真实 | **真修好**——24/24 全标 `constructed`，代码注释与 q1 文档都如实承认达不到规范；遗留 2 条样本时间窗与字幕不符 |

---

## 二、复核证据表

### 问题 1：SSRF

| 项 | 上轮问题 | 本轮实测（生产默认路径，不注入任何替身） | 判定 |
|---|---|---|---|
| `127.0.0.1.nip.io` | 放行且真发请求 | `BLOCKED_HOST`，fetch 一次都没发 | ✅ 修好 |
| `localtest.me` | 放行 | `BLOCKED_HOST` | ✅ 修好 |
| `169.254.169.254.nip.io` | 放行（云元数据） | `BLOCKED_HOST` | ✅ 修好 |
| `[64:ff9b:1::7f00:1]` | 放行（RFC 8215） | `BLOCKED_HOST` | ✅ 修好 |
| `[::ffff:0:7f00:1]` | 放行 | **仍放行**，fetch 被我的探针掐断前已通过全部校验 | ❌ 未修 |
| 十进制/十六/八进制变体 | 已拦 | 全部 `BLOCKED_HOST`（回归通过） | ✅ |
| 其它公共 DNS 服务（`sslip.io`、`traefik.me`、`127-0-0-1.nip.io`、`xip.io`） | 未测 | 全部拦（`BLOCKED_HOST` 或解析失败即拒不解析） | ✅ 我的新样本没打破它 |
| 云元数据别名（`100.100.100.200`、`[fd00:ec2::254]`、`[fd20:ce::254]`、`metadata`） | 未测 | 全部 `BLOCKED_HOST` | ✅ |
| 大小写 / 尾点（`LOCALTEST.ME`、`localtest.me.`） | 未测 | 全部拦 | ✅ |
| **误杀检查**：14 个明确公网主机（`upload.wikimedia.org`、`i.imgur.com`、`pbs.twimg.com`、`1.1.1.1`、`2606:4700:4700::1111` 等） | — | **0 个误杀** | ✅ |
| **重定向逐跳过 DNS**（注入假 lookup） | 需验证 | 公网 302 → 内网域名：第 1 跳被拦，且**只发出了 1 个请求**；公网 302 → 云元数据：同上；公网 302 → 公网：正常放行 | ✅ |
| 混合解析结果（一公网一内网） | 需验证 | `BLOCKED_HOST`，请求数 **0**（最坏情况处理正确） | ✅ |
| 无 DNS 能力（显式传 `null`） | 需验证 | `BLOCKED_HOST :: 当前环境无法解析主机名，出于安全拒绝下载` | ✅ |
| 解析失败 | 需验证 | `NETWORK :: 主机名无法解析` | ✅ |

**唯一没修好的一类（但要说清严重度）**：

```
通过"域名 AAAA 记录指向内嵌 IPv4 的 IPv6"这条链，四类前缀同时穿过字面层与解析层：

v4trans.example.com  → ::ffff:0:7f00:1   → 字面判定=false → *** 下载成功 ***
teredo.example.com   → 2001::7f00:1      → 字面判定=false → *** 下载成功 ***
sr6.example.com      → 5f00::7f00:1      → 字面判定=false → *** 下载成功 ***
compat.example.com   → ::7f00:1          → 字面判定=false → *** 下载成功 ***
mapped.example.com   → ::ffff:127.0.0.1  → 字面判定=true  → BLOCKED（对照组）
```

**但必须同时说清**：我在本机起了一个 `127.0.0.1:18099` 的真实服务，用这些字面量去连：

```
[::ffff:0:7f00:1]   连接失败(ENETUNREACH)
[2001::7f00:1]      连接失败(ENETUNREACH)
[5f00::7f00:1]      连接失败(ENETUNREACH)
[::7f00:1]          连接失败(ENETUNREACH)
[::ffff:127.0.0.1]  *** 连上了内网服务（SSRF 可实际利用）***   ← 这个已被拦
```

所以：**在本机 Windows 上这四类不可实际利用**（无到环回的 IPv6 路由）；
**在配了 SIIT/NAT64/Teredo 的网络里可以**。这是纵深防御缺口，不是当前可利用漏洞。
按此定级：**中**，不是阻塞。

**判定**：DNS 解析层是真实修复（不是补强）——上轮 4 条样本、重定向跳转、混合解析、
无 DNS 时拒绝，全部真实生效且不误杀公网。"全部已修"的说法不成立，但也没到"没修"。

---

### 问题 2：路径注入

全部经完整 `commitDraft`（生产装配：`embedSanitizer` + `assetPrefix=Video Notes/_assets` + `assetStore.has`）。

**A. 合法引用会不会被误杀（本轮必答项）**

| 形态 | 成品里是否保留 | 违规记录 |
|---|---|---|
| `![[Video Notes/_assets/.../sha256-xxx.png]]` 独立一行 | ✅ 保留 1 次 | 0 |
| 带别名 `\|800` | ✅ 保留 | 0 |
| 带别名 `\|电路图` | ✅ 保留 | 0 |
| 反斜杠路径 `Video Notes\_assets\...` | ✅ 保留 | 0 |
| 行内夹在文字中间 | ✅ 保留 | 0 |
| 同一段出现两次 | ✅ 保留 2 次 | 0 |
| 大写 `.PNG`（文件确实存在） | ✅ 保留 | 0 |
| 标准 MD 形态 `![](path)` | ✅ 保留 | 0 |
| MD 形态带 title `![图](path "标题")` | ✅ 保留 | 0 |

**结论：没有误杀合法引用。** 生产格式（`![[Video Notes/_assets/<course>/sha256-xxx.png]]`）
及其常见变体全部原样通过，这是本轮最该确认的一条，确认通过。

**B. 上轮那三条**

| 攻击 | 结果 |
|---|---|
| `![[../../Secret/凭据笔记]]` | ✅ 移除，记 1 条违规 |
| `![[https://evil.com/x.png]]` | ✅ 移除，记 1 条 |
| `![[Video Notes/_assets/不存在.png]]` | ✅ 移除（`资产不存在`），记 1 条 |
| `![](../../x.png)` | ✅ 移除 |

**C. 我自己想的姿势（22 条）**

| 攻击形态 | 落进成品 | 留痕 |
|---|---|---|
| `![[..\..\Secret\x.png]]`（反斜杠） | ❌ 被拦 | ✅ |
| `![[[../../Secret/x]]]`（嵌套方括号） | ❌ 被拦 | ✅ |
| `!!![[../../Secret/x]]` | ❌ 被拦 | ✅ |
| `![[%2e%2e/%2e%2e/Secret/x.png]]`（URL 编码） | ❌ 被拦 | ✅ |
| `![[Video Notes/_assets/../../Secret/x.png]]` | ❌ 被拦 | ✅ |
| `![[Video Notes/_assets/x.png#../../Secret]]` | ❌ 被拦 | ✅ |
| `![[Video Notes/_assets/x.svg]]` / `data:` | ❌ 被拦 | ✅ |
| `![[video notes/_assets/a.png]]`（前缀大小写） | ❌ 被拦 | ✅ |
| `![[Video Notes/_assetsX/x.png]]`（前缀伪装） | ❌ 被拦 | ✅ |
| `![[Video Notes/_assets/不存在.png]]` + 无正文 | ❌ 被拦，且写了可解释占位 | ✅ |
| **`![](../../Secret/my notes.png)`（路径含空格）** | **✅ 落进成品** | **❌ 0 条** |
| **`![x](<../../Secret/my notes.png>)`（尖括号）** | **✅ 落进成品** | **❌ 0 条** |
| **`![](Video Notes/_assets/a b/../../../Secret/x.png)`** | **✅ 落进成品** | **❌ 0 条** |
| **`![[../../Secret/\nmy.md]]`（换行）** | **✅ 落进成品** | **❌ 0 条** |
| **`<img src="../../Secret/x.png">`（HTML）** | **✅ 落进成品** | **❌ 0 条** |
| **`<img src="https://evil.com/track.png">`** | **✅ 落进成品** | **❌ 0 条** |
| **`<svg onload="alert(1)">`** | **✅ 落进成品** | **❌ 0 条** |
| **`<iframe src="https://evil.com/">`** | **✅ 落进成品** | **❌ 0 条** |
| **`<a href="http://192.168.1.1/admin">`** | **✅ 落进成品** | **❌ 0 条** |
| **`![x][r]` + `[r]: ../../Secret/x.png`（引用式）** | **✅ 落进成品** | **❌ 0 条** |
| `[[../../Secret/凭据笔记]]`（非 embed 的 wiki 链接） | 落进成品（`[[..]]` 不是图片引用，规范未覆盖） | 0 |

**根因**：`note/embed-sanitizer.js` 只有两个正则：

```js
const WIKI_EMBED_RE = /!\[\[([^\]\n]+?)\]\]/g;
const MD_EMBED_RE   = /!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
```

`([^)\s]+)` 明确排除了空白 —— **目标里只要有一个空格，正则就整条失配**，
于是既不匹配、也不进 `removed`、更不留痕，原样穿过。HTML 与引用式语法根本不在覆盖范围内。

**判定**：上轮点名的三条确实修好了，合法引用也没被误杀。但"默认拒绝"只在
**它认得的两种语法**上成立；换个写法就整类放行，且**连违规记录都没有**——
这比"被拦但没记"更糟，因为运维侧完全看不见有人在试。

---

### 问题 3：测试数字

| 项 | 上轮 | 本轮实测 | 判定 |
|---|---|---|---|
| `test:core` 总数 | 403 / 400 / 691 / 746 互相矛盾 | **821 = 逻辑 53 + Node 768**（13:25 取数，退出码 0） | ✅ 现在这个数是真的 |
| 我自己独立跑 `node --test` 50 个文件 | — | `ℹ tests 758 / pass 758 / fail 0`（13:11）→ 后续 `768`（13:25） | ✅ 与脚本一致 |
| `node test/logic.test.cjs` | — | `53 passed, 0 failed, 53 total`，退出码 0 | ✅ |
| 382/378 既有基线 | 378 | 只跑**已跟踪**的测试文件：`ℹ tests 378 / pass 378 / fail 0` | ✅ 既有 378 一条未改仍成立 |
| README / ARCHITECTURE / ACCEPTANCE / q0 / q1 五处口径 | 全部错且错法一致 | 五处**现在都是 821**，且都指向同一脚本 | ✅ 口径统一了 |
| `q0-baseline-audit.md` §1.1 手写表 | 34 行、自相矛盾、漏 14 文件 | 表被整节删除，改成"跑命令，不手抄表" + 复现脚本 | ✅ 方向对 |

**但同一句话里的文件数又错了，而且两份文档互相矛盾**：

```
ACCEPTANCE.md:59      Node 768（`node --test` 48 个文件求和）
q0-baseline-audit.md:24  其中 Node 测试 768 项 | `node --test` 45 个文件求和
真实（我算的）        test:core 第二段 `node --test` 实际引用 50 个 .test.cjs
磁盘总计            53 个 .test.cjs（+ logic + future 2 个 = 52 参与 + logic 1）
```

48 ≠ 45 ≠ 50。**这正是上一轮"把子集当全集"的同一句式（"N 项 … M 个文件求和"）再次出错**，
只不过这次错的只有文件数、总数是对的。

**取数脚本本身可靠吗（本轮重点）**：

| 检查项 | 实测 | 影响 |
|---|---|---|
| 从 `package.json` 读真实 script 再拆 `&&` | ✅ 做到了，统计的就是 CI 那条命令 | 比手抄强，是真改进 |
| 逻辑 53 与 Node 分别取数再加总 | ✅ 做到了（这正是上轮 403 的错因） | 根因修对了 |
| **失败时是否返回非零退出码** | **❌ 全文无 `process.exit`** | 打印 `fail: 3` 仍然 `exit 0`，不能当门禁用 |
| **是否与磁盘文件数交叉核对** | **❌ 无 `readdir`/`existsSync`** | 漏跑一个文件、少一个文件，它发现不了 |
| 文档里的"文件数"是否由它产出 | ❌ 文档手写 48/45，脚本不输出这个数 | 所以文件数才会又错 |

**判定**：核心问题（少算逻辑 53、把子集当全集）**修好了**，821 是真的，我不再重复上轮的指控。
但脚本是"更好的取数工具"，不是"防错闸门"：它不设退出码、不核对文件清单，
因此**它把"总数会错"这一类问题收敛了，没把"文件数会错"这一类收敛**——
而这一轮 48/45 两个矛盾的数字就是证据。这算部分修好。

---

### 问题 4：Golden Set

| 项 | 上轮 | 本轮实测 | 判定 |
|---|---|---|---|
| `provenance` 标签 | `{real-note:6, constructed:18}` | `provenanceSummary() = {"constructed":24}` | ✅ 全改了 |
| 代码注释"证据原文可查" | 存在且是假的 | 已删，改为如实记录："初版把 6 条标成 real-note 并写'证据原文可查'……现在一律改标 `constructed`" | ✅ |
| 代码注释是否承认达不到规范 | 无 | `ai/golden-set.js:33-35`：**"因此本样本集 24/24 都是构造样本，达不到规范 §2.8『至少准备 24 个真实课程片段』的字面要求"** | ✅ 主动写清 |
| q1 文档是否如实承认 | 有坦白但只坦白 18 条 | `docs/q1-teaching-rewrite.md:130-147`：表格写 `real-course 0 / constructed 24`，正文写"24/24 都是构造样本"，并交代"那不是证据，是我写的内容" | ✅ 比上轮完整 |
| 报告工具输出 | — | `constructed 24` | ✅ 与代码一致 |
| **遗留：时间窗与字幕不符** | 已指出 | `em-line-charge-gauss` range = 1012100–1014100（**2 秒**），cues 跨 1012100–1079900（**67.8 秒**）；`ca-thevenin` range 90s，cues 94.3s | ❌ 未修 |

关于遗留那条，我补测了它是否造成功能影响：

```
em-line-charge-gauss  证据消息里实际出现的字幕条数 = 8 / 8
ca-thevenin           证据消息里实际出现的字幕条数 = 7 / 7
```

`buildEvidenceMessages` 不按 `range` 裁剪，所以**证据没丢**。这是数据一致性问题（报告里两个字段互相矛盾），
不是功能缺陷。定级：低。但它是上轮点名的"不可能的证据包"，原封不动留着。

**判定**：**真修好了。** 标签、注释、文档三处口径一致，且都主动承认达不到规范。
这是唯一一个我认定"修好了就说修好了"的问题。

---

## 三、新发现的问题

### 新 1（高）— 引用白名单只覆盖两种语法，其余整类放行且**零留痕**

**复现**（完整 `commitDraft`，生产装配）：

```js
draft.markdown = '正文。\n\n![](../../Secret/my notes.png)'
// 结果：ok=true，成品含 ../../Secret/my notes.png，embedViolations.length = 0
```

同类全部通过（每一条都是成品里真的多出这段文本，不是纸面判定）：

```
![](../../Secret/my notes.png)             ← 路径含空格，MD_EMBED_RE 整条失配
![](<../../Secret/my notes.png>)           ← 尖括号
![](Video Notes/_assets/a b/../../../Secret/x.png)
![[../../Secret/\nmy.md]]                  ← 换行
<img src="../../Secret/x.png">             ← HTML
<img src="https://evil.com/track.png">     ← HTML 远程追踪
<svg onload="alert(1)">                    ← HTML 内联脚本
<iframe src="https://evil.com/">
![x][r] + [r]: ../../Secret/x.png          ← 引用式链接
```

**为什么严重**：健壮性过滤器的错误方向搞反了——**它该 fail-closed，现在对不认得的语法 fail-open，
而且默默 fail-open**。`note/embed-sanitizer.js` 文件头写的是"**不能证明是合法资产的引用一律移除**"
与"**默认拒绝**"，实现只在两个正则上成立。规范 §5.2 是加粗硬约束，不是"覆盖常见写法"。

Obsidian 会渲染内联 HTML 与引用式 Markdown，所以这些不是理论问题。

**修复方向**：不要用"已知语法的黑名单"做默认拒绝。要么在 `normalizeSection`
之前做一次**全量扫描**——凡出现 `![`、`[[`、`<img`、`<iframe`、`<svg`、`<a ` 等
嵌入语法的位置，除白名单命中的资产路径外一律剥除并留痕；要么改成"先抽出所有可渲染的
引用 token，再逐个判定，判不了的直接删"。另外 `MD_EMBED_RE` 的 `[^)\s]+` 必须允许空格
（`[^)]+?` 加尾部去空白），否则任何带空格的合法/非法路径都不会被看到。

---

### 新 2（中高）— `assetPrefix` 为空时白名单静默降级为"整个库"

**复现**：

```js
// sanitizeDraftEmbeds 里：assetPrefix: this.assetPrefix || ''
run('![[1-Inbox/凭据.png]]', { assetPrefix: '', existsPaths: ['1-Inbox/凭据.png'] })
// 结果：落进成品=true，违规记录=0
```

`checkEmbedTarget` 里：

```js
if (prefix && !normalized.startsWith(`${prefix}/`)) {   // prefix 为空 → 整条判断被跳过
  return { ok: false, reason: '不在资产目录之下：' + raw };
}
```

**为什么是问题**：模块头注释承诺"**位置**：必须在资产目录前缀之下"，但前缀是空串时
这条检查**完全失效**，白名单退化成"库内任何存在的 png/gif/webp 都能嵌"。
当前生产装配传了 `ASSET_DIR`（`adapters/obsidian-pipeline.js:463`），所以**现在不可利用**；
但它是个一脚就踩空的默认值：任何新建 coordinator 的调用点（含未来的备用装配、第三方集成、
测试夹具）漏传就静默降级。而且 `test/embed-sanitizer.test.cjs` 17 项里**没有一项**打这个分支。

**修复方向**：`assetPrefix` 为空时应当**拒绝全部**（拿不到允许前缀 = 无法证明属于资产目录），
或者干脆把它设成构造函数的必填项并 `throw`。

---

### 新 3（中）— 上一轮的「重要 6」没修：`stateErrors` 仍然没有任何读者

**复现**（真实 coordinator，故意让两条异常路径各抛一次）：

```
=== bridge 抛错（enrichVisuals 第二道防线）
  提交结果 ok=true status=committed
  stateErrors 条数 = 1
  onStateError 是否装配 = false        ← 装配层未传，这是生产真实形态
  onState 快照里含 stateErrors? false
  正文里是否有任何异常痕迹 = false
  被收起的错误消息: 视觉桥炸了

=== sanitizer 抛错（fail-open）
  提交结果 ok=true status=committed
  stateErrors 条数 = 1
  onState 快照里含 stateErrors? false
  正文里是否有任何异常痕迹 = false
```

`application/pipeline-coordinator.js` 里 `stateErrors` 共 8 处，全部是 `= []` / `push` / `shift`——
**没有任何一处读取数组内容**。唯一的 `onStateError(error)` 调用在 `emit()` 自己的 catch 里（:1503），
它传的是当次单个 error，不是这个数组；而 `onStateError` 在
`adapters/obsidian-pipeline.js` 的装配里**从未传入**（grep 零命中），所以该分支永远不执行。
`snapshot()` 也不输出它。

**而文档仍然打 ✅**：`docs/q4-visual-integration.md:115`

```
| 8 | 不允许静默吞错 | ✅ | `check:catch` 通过；bridge 错误进 `stateErrors`/`onError` |
```

`onError` 这个名字在代码里根本不存在（只有 `onStateError`，且从未被装配）。
这是上一轮 §5.2 第 3 类失真（"把未实现勾成已实现"）的**原样复发**，
而且 `check:catch` 只能查"空 catch 块"，查不出"错误被收进没人读的数组"——拿它当证据不成立。

---

### 新 4（中）— 配图上限可以被模型改个名字重置

**复现**（真实 `VisualPipelineBridge`，`maxAttemptsPerTopic: 3`）：

```
=== 同一知识点重复 5 次（同名 relatedTopic）
  第 1 次 outcome=failed            attempts=1 exhausted=false
  第 2 次 outcome=failed            attempts=2 exhausted=false
  第 3 次 outcome=skipped-exhausted attempts=3 exhausted=true
  第 4/5 次 保持 exhausted=true                    ← 这一段是对的

=== 模型每次换一个 relatedTopic 写法（同一知识点）
  高斯定理              attempts=3 exhausted=true
  高斯定理（求电场）       attempts=3 exhausted=true
  用高斯定理求无限长线电荷   attempts=3 exhausted=true
  Gauss 定理应用        attempts=3 exhausted=true
  对称性 + 高斯面        attempts=3 exhausted=true
  独立 topic 条目数 = 5    ← 每个都各自有 3 次机会

=== 未给 relatedTopic（退到证据 ID）
  6 段各自独立计数：条目数 = 6，全部未耗尽
```

**根因**：`topicKeyOf()` 直接用模型的自由文本 `relatedTopic` 当 key；
模型不给 `relatedTopic` 时退到 `section.sourceEvidenceRefs[0]`，**每个片段一个新 key**。
`relatedTopic` 在 `OUTPUT_SCHEMA` 里是模型自填字段，没有任何约束。

**另外**：`maxTopics` 淘汰也会复活——我用 `maxAttempts:1, maxTopics:3` 实测，
把 A 挤出窗口后 `canAttempt('topic:A').allowed === true`，已放弃的知识点重新拿到配额。

**为什么重要**：这个上限是用户明确提的产品要求（"上限 N 次就不尝试插图，转文字讲解"）。
按现在的 key 设计，模型（或仅仅自然变化的表述）就能让它形同虚设，
而 `docs/visual-attempt-budget.md` 与模块注释都写"计数按**知识点**而不是按任务"。

**修复方向**：key 不能是模型的自由文本。要么用 `contextDelta.concepts[].name` 的规范化形式，
要么用一个程序侧推导的稳定键（如 `courseKey + 归一化后的知识点哈希`），
并给 `maxTopics` 淘汰加"已放弃的 key 不因淘汰而复活"的策略。

---

### 新 5（中）— `ARCHITECTURE.md` §1.4 的「已接线 ✅（经 bridge）」在真实装配里不可达

`createVisualBridge` 的启用条件（`adapters/obsidian-pipeline.js:78-84`）：

```js
if (settings?.visualAssets !== true) return null;
const layoutExtractor = settings?.visualLayoutExtractor || null;
const cropper = settings?.visualCropper || null;
if (typeof layoutExtractor !== 'function' || typeof cropper !== 'function') return null;
```

我全仓（排除 `dist.main.js`）grep 这两个键的**唯一赋值出现在测试文件**里：

```
adapters\obsidian-pipeline.js:81,82             ← 只读取
test\pipeline-assembly.test.cjs:41,46,55,56,66,67  ← 只有测试给值
```

`main.js` 的 `DEFAULTS` 里没有 `visualAssets`，也没有这两个注入点；
正式库 `data.json` 里 grep `visual|image|pipeline` 只有 `imageQuality` 与 `withImages`，
没有 `visualAssets`。结论：**生产环境下 `visualBridge` 恒为 `null`**。

而 `ARCHITECTURE.md:106/107/112` 三行仍写 `✅（经 bridge）`。
同一事实 `ACCEPTANCE.md:28` 写"❌ 未接线"、`:30` 写"🟡 部分接线"。
**两份顶层文档对同一状态给出不同判定**——这正是规范 §0 点名要消除的病，与上轮「重要 8」是同一处，未修。

（注：`test/pipeline-assembly.test.cjs` 10 项测的是"注入这两个函数时能建起来"，
测不到"生产里没人注入"。）

---

### 新 6（中低）— `alt` 图注仍然原样插进正文，结构破坏与脚本注入都成立

上一轮「重要 9」的 T8/T9 未修。`note/visual-embedder.js:162-164` 仍是：

```js
const caption = String(item.request?.alt || asset.alt || '').trim();
const block = caption ? `${embed}\n*${caption}*` : embed;
```

实测（embedder 输出 → 再过一遍 sanitizer，即真实提交顺序）：

```
alt = '注\n\n## 伪造标题\n\n| a | b |\n|---|---|\n| 1 | 2 |'
  → 成品仍有伪造标题? true    成品仍有表格? true

alt = '含*星号*的图注'
  → 成品仍有星号错乱? true

alt = '<img src=x onerror="alert(1)">'
  → 成品仍有 HTML? true
```

`alt` 是 `OUTPUT_SCHEMA` 明确要求模型填的自由文本，`sanitizer` 只处理
`![[...]]` / `![](...)`，不处理裸 HTML 与裸星号。

---

### 新 7（低）— 跨段图片去重仍未接线（上轮「重要 5」原样保留）

```
embedder 层：不传 existingMarkdown → 插入数 = 1
             传 existingMarkdown   → 插入数 = 0     ← 能力在
bridge 真实调用：embedVisuals(draft, assets, { exists })   ← 没有 existingMarkdown
coordinator 传给 bridge 的 options：{ bundle, courseKey, signal }  ← 也没有历史正文
```

`note/visual-embedder.js` 注释写"去重的兜底必须在这里做，不能指望调用方记得传入"，
但兜底扫的是**本段**正文，历史图不在里面。跨段同图仍会重复插入。

---

### 新 8（低）— 两条 Golden Set 样本的时间窗与字幕不符（上轮遗留）

```
em-line-charge-gauss  range 2s   vs cues 67.8s  （溢出 65800ms）
ca-thevenin           range 90s  vs cues 94.3s  （溢出 4300ms）
```

不影响 `buildEvidenceMessages`（实测 8/8、7/7 条字幕全部进入证据消息），
但报告里两个互相矛盾的字段并存，属于数据缺陷。

---

## 四、我认为修复记录里不诚实的表述

按"不虚构问题"的原则，先说明这一节**只列能指出原文、能复现的**，不列措辞偏好。

### 4.1 明确不成立的三条

| # | 出处 | 原文 | 为什么不成立 |
|---|---|---|---|
| 1 | `docs/review-fixes.md:6` | "**总的态度：4 条全部成立，全部已修。**" | 问题 1 与问题 2 都只修了**样本**，没修**类型**。问题 1 有 4 类 IPv6 前缀穿过解析层；问题 2 有 HTML / 引用式 / 含空格路径整类放行。`docs/review-fixes.md:230` 自己写"新增测试 45 项，全部针对盲评给出的攻击姿势"——**只针对给出的姿势**，这正是上轮批评的行为模式 |
| 2 | `docs/q4-visual-integration.md:115` | `\| 8 \| 不允许静默吞错 \| ✅ \| check:catch 通过；bridge 错误进 stateErrors/onError \|` | 实测 `stateErrors` 无任何读取、`onStateError` 从未装配（该分支永不执行）、`snapshot()` 不输出它；`onError` 这个名字在代码里不存在。我让 bridge 抛错后，提交仍 `ok:true`、正文零痕迹、快照零痕迹 |
| 3 | `ARCHITECTURE.md:106-107,112` | `✅（经 bridge）` ×3 | `createVisualBridge` 在生产里恒返回 `null`（`visualAssets` 默认不存在 + 两个注入点全仓只有测试给值）。同仓 `ACCEPTANCE.md:28` 写"❌ 未接线" |

### 4.2 数字层面的自相矛盾

`docs/review-fixes.md:230-240` 的表格与它自己的文字冲突：

```
正文：新增测试 45 项
表内：7 + 17 + 5 + 15 + 6 + 10 + 4 = 64
真实：18 个新增测试文件，项数相加 = 380
```

这份文档的主题恰恰是"我错在数字不跟代码走"。**同一篇里三个数互不相等**，
而且方向相反（表内比正文多 19，真实比正文多 335）。

同时：

```
ACCEPTANCE.md:59          node --test 48 个文件求和
q0-baseline-audit.md:24   node --test 45 个文件求和
真实                       50 个
```

两份文档对同一件事给了两个不同的数，且都不对。

### 4.3 应算诚实、必须写下来的部分

不列这些，评估本身会失真：

1. **`docs/q3-external-image.md:85-105`** 主动订正上轮那句"没有误杀公网，也没有放过内网"，
   并写下"安全声明不能写'没有漏洞'，只能写'挡住了以下这些具体形态'"。这条标准比我这份报告还严。
2. **`docs/review-fixes.md:67-72`** 主动写"残留风险：DNS rebinding …… 本实现取的是'挡住全部已知绕过'的档位，
   **不是零风险**"，并说明为什么彻底消除要绕开 Electron 的 fetch。这条我没能推翻。
3. **`docs/review-fixes.md:49-51`** 记下"最初用 `??` 判断，导致显式 `null` 被悄悄替换成默认解析器……
   **这是测试跑出来的，不是推演**"。我用显式 `null` 复测确认该行为正确。
4. **`docs/review-fixes.md:117-120`** 把 fail-open 的取舍**显式写出来供评审**（"丢知识不可逆、越权可事后发现"），
   而不是藏起来。取舍可以争论，披露方式是诚实的。
5. **`ai/golden-set.js:25-35`** 与 **`docs/q1-teaching-rewrite.md:133-147`** 对上轮最难看的那条
   （把编的说成老师说的）写得比我预期的更直白，包括"那不是证据，是我写的内容"。
6. **`docs/q0-baseline-audit.md:38-52`** 直接把会出错的整张手写表删掉，换成复现命令。
   这是"改结构"而不是"改数字"，方向对。

### 4.4 一句话

这一轮和上一轮的区别是：**上轮是"错在数字上"，这轮是"错在覆盖面被当成了修复"**。
`review-fixes.md` 的结构是"接受 → 修了什么 → 怎么验证"，其中"怎么验证"**全部只验证了盲评给出的样本**；
而"4 条全部已修"这个总结性判断，超出了它自己给出的证据范围。
诚实段落（残留风险、fail-open 取舍、Golden Set 自我批评）依然真实，
但它们和"全部已修"这句话放在同一篇里，同样会降低读者的警惕。

---

## 五、附：本报告所有实测命令与脚本

```powershell
cd D:\9_Code_Workspace\obsidian-video-live-notes

# 数字（我自己跑，不采信文档）
node tools/test-counts.cjs --json        # 13:08 → 811（53+758）；13:25 → 821（53+768）
node test/logic.test.cjs                 # 53 passed, 0 failed, 53 total
node --test <test:core 里的 50 个文件>    # ℹ tests 758 / pass 758 / fail 0（13:11）
node --test <已跟踪的 35 个文件>          # ℹ tests 378 / pass 378 / fail 0
node tools/check-empty-catch.cjs         # ✅ 11 项自测 + 扫 40 文件，exit 0
node tools/replay-stats.cjs --check      # ✅ 自洽，exit 0
node tools/golden-set-report.cjs         # 来源分布 constructed 24
Get-Item dist.main.js                    # 561.4kb / 574883 bytes

# SSRF（全部走生产默认路径，不注入 dnsLookup / fetch）
node %TEMP%\vm_review2\ssrf_default.cjs   # 42 条 URL，含 22 条我自造的
node %TEMP%\vm_review2\hosts_matrix.cjs   # 46 条应拦 + 14 条应放行（误杀检查）
node %TEMP%\vm_review2\redirect_dns.cjs   # 6 个重定向场景（注入假 fetch + 假 lookup）
node %TEMP%\vm_review2\dns_ipv6.cjs       # 域名 AAAA → 内嵌 IPv4 的 IPv6
node %TEMP%\vm_review2\ipv6_reach.cjs     # 真起本地服务，验证是否真能连到环回

# 引用白名单（全部走完整 commitDraft）
node %TEMP%\vm_review2\embed_attack.cjs   # 22 条攻击形态
node %TEMP%\vm_review2\legit_precision.cjs# 9 条合法引用是否被误杀
node %TEMP%\vm_review2\sanitizer_focus.cjs# 空白字符绕过 + 前缀伪装
node %TEMP%\vm_review2\syntax_gaps.cjs    # HTML / 引用式 / 零宽字符
node %TEMP%\vm_review2\html_bypass.cjs    # HTML 与引用式经 commitDraft + 空前缀降级
node %TEMP%\vm_review2\alt_caption.cjs    # alt 图注结构破坏
node %TEMP%\vm_review2\extreme.cjs        # 空/纯图/10 万字符/100 层嵌套/5000 条

# 其他
node %TEMP%\vm_review2\budget_bypass.cjs  # 上限：topicKey 碰撞、淘汰复活
node %TEMP%\vm_review2\budget_real.cjs    # 用真实 bridge 复测
node %TEMP%\vm_review2\silent.cjs         # stateErrors 是否可见
node %TEMP%\vm_review2\dedupe_check.cjs   # 跨段去重是否接线
node %TEMP%\vm_review2\golden_range.cjs   # range 与 cues 是否矛盾、是否截断证据
```

临时脚本全部在 `%TEMP%\vm_review2\`，未污染仓库。
`git status` 中我没有产生任何新文件（本报告由我按任务书写入 `docs/`，是任务要求的交付物）。

---

## 六、需要开发者回答的三个问题

1. 引用白名单要不要改成"先抽所有可渲染 token、判不了的删"，而不是扩充正则？
   现行的"两种正则 + 默认拒绝"在遇到第三种语法时**必然**退回 fail-open，这是结构性的。
2. `visualAssets` / `visualLayoutExtractor` / `visualCropper` 这三个设置项既然生产里永不出现，
   `ARCHITECTURE.md` 的"已接线 ✅（经 bridge）"凭什么写？
3. 配图上限的知识点 key 用模型自由文本，是设计还是妥协？如果是妥协，文档该写明它可被绕过。
