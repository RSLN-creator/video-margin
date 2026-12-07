# DeepSeek 官方搜索接入：文字搜图与以图搜图

2026-12-08。本文记录对用户提议"用 DeepSeek 官方 API 搜图"的核实结果与实现。

**一句话结论**：官方**确实有免费的图片搜索**，但它是"以图搜图"；
真正的"按关键词找图"要走 **Search + Fetch 两个收费接口**，两者都已接入。
但**从网页取到的图没有许可信息**，会被既有的默认拒绝策略挡住——
这是需要用户决定怎么处理的一件事，不是代码缺陷。

---

## 一、核实：官方到底有哪几条路

我读的是官方文档原文（api-docs.deepseek.com），不是凭记忆：

### 1.1 联网工具里的图片搜索（免费）

来源：`guides/web_tools/`

> 图片搜索属于 `deepseek_web_search` 工具：用户消息带有图片时，模型可以按图片搜索

> - `kind` 为 `image_search`，深度思考搜索中为 `deep_image_search`。
> - **没有查询词，`queries` 为空数组。**
> - 每条结果多一个 `image_url` 字段，是图片在原网站上的地址，**仅供展示。
>   它可能不存在，也不保证能访问。**

计费（同页「用量与计费」）：

> 这些服务端工具**不计费**（文字搜索、图片搜索与网页抓取），只有模型 Token 用量计费。

**所以用户记忆里的"官方免费"是对的**，但它是按图搜图，没有关键词入口。

### 1.2 Search + Fetch 两个 JSON 接口（收费）

来源：`guides/search/`

| API | Endpoint | 计费 |
| --- | --- | --- |
| Search | `POST /v1/tools/search` | 每 1,000 次成功请求 **5 元** |
| Fetch | `POST /v1/tools/fetch` | 每 1,000 次成功请求 **5 元** |

> 独立请求只有返回 HTTP 200 且产生结果时才会计费（Search 的 `results` 必须非空，
> Fetch 必须返回网页正文）。请求失败、搜索无结果或超时不计费。

同一页还写明：

> Search 接口暂不支持图片搜索，后续会支持。
> 目前图片搜索只能通过联网工具使用。

**这就是关键**：想要"文字搜图"，官方没有直接的图片搜索接口，
但 **Fetch 返回的是 Markdown 正文**，而 Markdown 里图片就是 `![](url)` ——
所以"搜网页 → 抓正文 → 从 Markdown 里取图"这条路是可行的。

## 二、实现了什么

| 文件 | 能力 | 接口形态 | 计费 |
| --- | --- | --- | --- |
| `adapters/deepseek-image-search.js` | 以图搜图 | `searchByImage({imageDataUrl})` | 免费（只算 token） |
| `adapters/deepseek-text-image-search.js` | **文字搜图** | `search({query})` | Search+Fetch 按次收费 |
| `application/external-image-coordinator.js` | 两条链路共用后续环节 | `resolveByImage()` + `resolve()` | — |

两者都**没有**硬编码 endpoint 与密钥，都通过注入的 `model.post()` 访问，
都返回统一的 `ImageSearchResult` 形状，都能直接接到既有的许可判定与安全下载链路。

### 2.1 为什么做成两个模块而不是一个

因为它们是**两种检索语义**，不该混：

| | 以图搜图 | 文字搜图 |
| --- | --- | --- |
| 入参 | 一张参考图 | 关键词 |
| 返回含义 | "同一张图的其它版本" | "讲这个知识的网页里的插图" |
| 可信度 | 高（同图） | 低（可能完全不相关） |
| 计费 | 免费 | 按次收费 |

把两者塞进一个 `search({query})` 会让调用方以为可以随便传，
而底层 API 根本不接受关键词——那是把失败推迟到运行期。
因此 `deepseek-image-search` **刻意不提供 `search()`**，并显式声明
`supportsTextQuery: false`，有测试守着。

## 三、文字搜图的具体做法与取舍

### 3.1 链路

```
query
 → POST /v1/tools/search  { query, count, need_content: false }
      ← results[]（带 authority 0~4、rerank_score 0~3）
 → 按 authority 降序、rerank_score 次之排序，过滤 authority < 1
 → 最多抓 DEFAULT_MAX_PAGES(3) 页（逐页计费，不能放开）
 → POST /v1/tools/fetch   { url }
      ← { title, content }   content 是 Markdown
 → extractImagesFromMarkdown()  取 ![alt](url)，含引用式 [ref]: url
 → absolutize()  站内相对地址补全
 → looksLikeJunkImage()  滤掉图标/统计像素/base64/SVG
 → 统一成 ImageSearchResult
```

### 3.2 三处必须滤掉的东西

| 过滤 | 理由 |
| --- | --- |
| `favicon` / `logo` / `icon` / `sprite` / `.ico` | 每个页面都有，数量压倒真实内容图 |
| `spacer` / `pixel` / `1x1` / `w=1&h=1` | 统计像素，不是内容 |
| `data:` 内联 base64 / `.svg` | base64 无来源可追溯；SVG 可携带脚本 |

**`favicon.ico` 这条是自测跑出来的**：初版只匹配 `png|jpg|gif|svg|webp`，
漏了 `ico`，于是最典型的页面杂质直接进了候选。补上后有专门用例。

### 3.3 优先抓权威度高的页面

Search 返回的 `authority` 是 0~4（`-1` 未知，`≥3` 为极权威），
低质聚合站的图基本不可用且许可更不明。因此按 `authority` 排序并过滤 `< 1`。

这是个经验判断，不是文档要求。写在这里备查。

## 四、必须如实告诉你的一个现实约束

**从网页取到的图片，没有许可信息。**

DeepSeek 的 Search 返回 `title/url/snippet/authority/...`，
Fetch 返回 `{ title, content }` —— **两者都不含任何许可字段**。

因此 `deepseek-text-image-search` 一律把 `licenseText` 留空。
这不是偷懒，是事实：页面里有图 ≠ 图可自由使用。

留空之后，`domain/image-license.js` 会把它判成 `unknown`，
而既有的默认拒绝策略要求 `unknown` 不进笔记、进人工确认。

**我实测了这条链路，结果是它把图挡住了**：

```
ok: false
reason: 搜到 1 条候选，全部不可用（LICENSE_UNKNOWN）；未写入笔记
downloadCalls: 0        ← 许可未知时连下载都不发生
rejected[0]: LICENSE_UNKNOWN
```

**所以现在的状态是**：文字搜图能搜到图，但**默认不会写进笔记**，
因为它过不了许可这一关。

这是设计如此（规范 §4.3："无法确认许可的图片，不应自动作为无条件可用的学习素材；
应保留来源并进入人工确认"），但它意味着**开箱即用会感觉"搜了没用"**。

### 4.1 三条可选的处理方式（需要你定）

| 方案 | 做法 | 代价 |
| --- | --- | --- |
| A. 保持现状（默认拒绝） | 搜到的图进人工确认队列，用户逐张批准 | 安全，但要人点，自动化价值打折 |
| B. 白名单站点 | 只从明确开放许可的站点取图（Wikimedia Commons、OpenStax、维基百科等） | 图源变少，但可自动采纳 |
| C. 教育用途宽松档 | 允许 `unknown` 进笔记但强制带来源链接与"许可待核实"标记 | 最省事，但把合规责任转给你 |

**我倾向 B**：用 Search 的 `site:` 语法限定白名单站点（官方文档明确支持
`DeepSeek site:github.com OR site:huggingface.co` 这种写法），
既能自动采纳又不用赌许可。这需要你确认白名单范围。

我没有擅自选 B，因为"从哪些站点取图"是产品决策，且涉及你对合规的取舍。

## 五、计费口径必须写清（不能含糊）

| 路径 | 计费 |
| --- | --- |
| 联网工具的 image_search | **不计费**，只算 token |
| Search API 独立调用 | 每 1000 次成功请求 5 元 |
| Fetch API 独立调用 | 每 1000 次成功请求 5 元 |

也就是说：**"免费"只对以图搜图成立。文字搜图是按次收费的。**

代码里 `BILLING_NOTE` 常量把这个口径随结果一起带出，UI 必须如实展示，
不能写"完全免费"。有测试守这一条。

一次文字搜图的实际成本量级：1 次 Search + 最多 3 次 Fetch = 4 次成功请求
≈ 0.02 元，加上 token。**便宜，但不是零。**

## 六、当前状态

| 能力 | 已实现 | 已测试 | 已接线 | 已实机 | 已验收 |
| --- | --- | --- | --- | --- | --- |
| 以图搜图（免费） | ✅ | ✅ 20 项 | ❌ | ❌ | ❌ |
| 文字搜图（收费） | ✅ | ✅ 24 项 | ❌ | ❌ | ❌ |
| 以图搜图接协调层 | ✅ | ✅ 11 项 | ❌ | ❌ | ❌ |

**"已接线"是 ❌**：`adapters/obsidian-pipeline.js` 里还没有把这两个 provider
装进 `external-image-coordinator`。原因是要先定 §4.1 的许可策略——
否则接上去也是"搜了但不写进笔记"，等于给用户一个看起来能用、实际不落地的功能。

## 七、没有做真实调用

全部测试用可控的 `model` 替身。**没有用真实 API Key 发过一次请求**，
因此：

- 真实返回结构是否与文档一致 —— 未验证；
- 搜索结果质量如何（能不能搜到有用的教学图）—— 未验证；
- 实际费用 —— 未实测。

这三条都不能靠文档推断，必须真跑。需要你提供密钥或授权后我才能验证。
