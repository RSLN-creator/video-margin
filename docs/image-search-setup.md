# 联网搜图：三条路、真实约束与配置

2026-12-08。本文回答"到底能不能用 DeepSeek 官方 API 搜图"，以及三条路各自的代价。

---

## 一、官方有三条路，能力完全不同

我读的是 api-docs.deepseek.com 原文，不是凭记忆。

| # | 路径 | 能否按关键词搜 | 返回什么 | 计费 |
| --- | --- | --- | --- | --- |
| A | 联网工具 `deepseek_web_search` 的 image_search | ❌ **不能**（`queries` 为空数组） | 每条多一个 `image_url` | **免费**，只算 token |
| B | Search + Fetch 两个 JSON 接口 | ✅ **能**（这才是文字搜图） | 网页 Markdown，图片从 `![](...)` 里取 | 每 1000 次成功请求 5 元 |
| C | 输入自己的图源 API | ✅ 能 | 视服务而定 | 视服务而定 |

### A. 以图搜图（免费）

官方原文：

> 图片搜索属于 `deepseek_web_search` 工具：用户消息带有图片时，模型可以按图片搜索

> - 没有查询词，`queries` 为空数组。
> - 每条结果多一个 `image_url` 字段，是图片在原网站上的地址，**仅供展示。
>   它可能不存在，也不保证能访问。**

计费：

> 这些服务端工具**不计费**（文字搜索、图片搜索与网页抓取），只有模型 Token 用量计费。

**所以"官方免费搜图"是真的**，但它是拿一张图去找相似图，不是输入"电磁波极化示意图"去找图。

### B. 文字搜图（收费，但真能用）

官方原文：

> Search 接口暂不支持图片搜索，后续会支持。
> 目前图片搜索只能通过联网工具使用。

所以没有"按关键词搜图"的直接接口。但 **Fetch 返回的是 Markdown 正文**，
而 Markdown 里图片就是 `![](url)` —— 于是这条路成立：

```
关键词 → Search 拿候选网页 → Fetch 抓成 Markdown → 正则取图
```

代价是**按次计费**：1 次 Search + 最多 3 次 Fetch ≈ 0.02 元/次查询。

## 二、实现

| 文件 | 接口 | 用途 |
| --- | --- | --- |
| `adapters/deepseek-image-search.js` | `searchByImage({imageDataUrl, topic})` | A：以图搜图 |
| `adapters/deepseek-text-image-search.js` | `search({query, limit})` | B：文字搜图 |
| `application/external-image-coordinator.js` | `resolve()` / `resolveByImage()` | 两条路共用后续：许可 → 下载 → 落盘 → 资产 |

三条共同约束，都有测试守着：

1. **不硬编码 endpoint 与密钥**，全走注入的 `model.post()`。
2. **图片地址不可信**，必须经 `adapters/image-download.js` 实际拉取嗅探。
3. **结果不带许可信息**（A 和 B 都不带），按许可策略处理（见第四节）。

## 三、文字搜图的三处过滤（都是自测撞出来的）

| 过滤 | 理由 |
| --- | --- |
| `favicon` / `logo` / `icon` / `.ico` | 每个页面都有，数量压倒真实内容图 |
| `spacer` / `pixel` / `1x1` / `w=1&h=1` | 统计像素，不是内容 |
| `data:` 内联 base64 / `.svg` | base64 无来源可追溯；SVG 可携带脚本 |

**`.ico` 是漏过又补上的**：初版正则只匹配 `png|jpg|gif|svg|webp`，
`favicon.ico` 直接混进了候选。这是跑测试才发现的，不是设计时想到的。

另外按 `authority`（0~4，`-1` 未知）排序并过滤 `< 1`：
低质聚合站的图基本不可用，且许可更不明。

抓取页数默认上限 **3 页**——逐页计费，不能放开。

## 四、许可：为什么现在默认还是拦住

A 和 B **都不返回许可信息**。`classifyLicense` 于是判成 `unknown`，
默认拒绝策略要求 unknown 不进笔记。

我实测过完整链路：

```
ok: false
reason: 搜到 1 条候选，全部不可用（LICENSE_UNKNOWN）；未写入笔记
downloadCalls: 0        ← 许可未知时连下载都不发生
```

**用户提了一个合理的反对**："这是个人用啊，为什么还要许可？"

这个反驳成立，所以我加了一个 **`personalStudy` 档**：

| 档 | unknown 许可的图 | restricted 许可的图 |
| --- | --- | --- |
| 默认（严格） | ❌ 拒绝 | ❌ 拒绝 |
| `personalStudy: true` | ✅ 允许，但**强制**带来源链接 + "许可待核实"标记 | ❌ 仍拒绝 |

设计理由：

- 个人学习自用的笔记不是要发布的作品，为了一个不太可能发生的"公开传播"
  把图挡在外面，牺牲的是实际学习效果。
- 但代价必须显式：每张图带来源页链接与待核实标记。
  哪天想把笔记分享出去，能一眼看出哪些图需要先确认。
  **放行不等于当作合规——标记就是这件事的凭证。**
- `restricted`（明确写了 `All rights reserved`）即使个人自用也拒绝。
  那不是"不知道"，是"说了不行"。

开关：`settings.imageSearchPersonalStudy`。默认 false。

## 五、配置项

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `imageSearchText` | false | 启用文字搜图（**按次计费**） |
| `imageSearchByImage` | false | 启用以图搜图（免费，只算 token） |
| `imageSearchPersonalStudy` | false | 允许 unknown 许可的图进笔记（带来源标记） |
| `imageDownloadLimits` | 见下 | 下载安全限制 |

`imageDownloadLimits` 默认值：`maxBytes` 8 MiB、`maxRedirects` 3、`timeoutMs` 15 s。
详见 `adapters/image-download.js`。

## 六、状态

| 能力 | 已实现 | 已测试 | 已接线 | 已实机 | 已验收 |
| --- | --- | --- | --- | --- | --- |
| 以图搜图 | ✅ | ✅ 20 项 | ✅ 装配可返回 | ❌ | ❌ |
| 文字搜图 | ✅ | ✅ 24 项 | ✅ 装配可返回 | ❌ | ❌ |
| 以图搜图 → 协调层 | ✅ | ✅ 11 项 | ✅ | ❌ | ❌ |
| 装配（开关 + 全有或全无） | ✅ | ✅ 10 项 | ✅ | — | — |

**未做实机验证。** 全部测试用可控 `model` 替身，没有用真实密钥发过请求。
因此以下三条都**未验证**：

- 真实返回结构是否与文档一致；
- 搜索结果质量（能不能真搜到有用的教学图）；
- 实际费用。

这三条不能靠文档推断，必须真跑。需要密钥或授权。
