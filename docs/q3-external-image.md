# Q3 · 互联网图片搜索与本地补充

2026-12-08。对应规范第四部分、第九部分 Q3。

**一句话结论**：整条"许可判定 → 需求规划 → 搜索 → 安全下载 → 落盘 → 资产对象"
链路已实现并通过 90 项测试；**但一个真实图片搜索服务都还没接**，
因为接哪家、用谁的密钥是产品决策，不是工程决策。

---

## 一、模块与职责

| 文件 | 层 | 职责 |
| --- | --- | --- |
| `domain/image-license.js` | domain（纯逻辑） | 许可四分类、CC 变体识别、默认拒绝 |
| `ai/image-need-planner.js` | ai（纯逻辑） | 判断是否真需要外部图，生成检索词 |
| `adapters/image-search-provider.js` | adapters | Provider 契约、可注入实现、返回形状归一化 |
| `adapters/image-download.js` | adapters | 唯一安全边界：HTTPS/SSRF/重定向/大小/魔数/超时 |
| `application/external-image-coordinator.js` | application | 串起搜索→筛选→下载→落盘→造资产 |
| `test/*.test.cjs` × 5 | — | 90 项断言 |

## 二、许可判定：默认拒绝（规范 §4.3）

`LICENSE_STATUS` 四档：`open` / `permissive` / `unknown` / `restricted`。

关键设计取舍，规范没写死、必须自己定：

| 情形 | 归到哪档 | 为什么 |
| --- | --- | --- |
| 完全找不到许可信息 | `unknown` | **不能**乐观判成 open。找不到 ≠ 允许用 |
| 只写 "CC" 不写变体 | `unknown` | CC BY 与 CC BY-NC 权限差很多，不猜 |
| 只标 © / 版权所有 | `unknown`（不是 restricted） | 默认版权≠明确禁止再利用，处置不同：前者要人工确认，后者直接拒 |
| 明确 Fair use / 合理使用 | `permissive` + 标注需署名 | 教育用途可主张，但不能当无条件可用 |

`isUsableForNote` 只放行 `open` 与 `permissive`；`unknown` 一律进人工确认队列。

## 三、安全下载：这是真正的攻击面（规范 §4.4）

规范列了 11 项要求，逐条实现情况：

| 规范要求 | 实现 | 独立验证 |
| --- | --- | --- |
| HTTPS 优先 | 实际上**只接受 HTTPS**，http 一律拒 | ✅ 有测试 |
| URL 与重定向校验 | `redirect: 'manual'` 自行走循环，**每一跳**都校验 | ✅ 有测试 |
| 阻止 SSRF | 自研 `parseIpv4`/`parseIpv6` + `isBlockedHost` | ✅ 见下表 |
| 文件大小限制 | 流式累计，超限立即中止 | ✅ 有测试 |
| MIME 与真实格式校验 | 只看 `sniffImageMime` 魔数，**不信 Content-Type** | ✅ 有测试（HTML 冒充 png） |
| 超时与取消 | 默认 15s + AbortSignal | ✅ 有测试 |
| 下载中断恢复 | 中断不返回半截 buffer | ✅ 有测试 |
| 错误记录 | 结构化 `{ok:false, code, reason}` | ✅ |
| 哈希去重 | 交给 `AssetStore.saveVisual` | ✅ |
| 恶意文件拒绝 | 拒绝 SVG（可内嵌 script 与外部实体） | ✅ 有测试 |
| 配额管理 | 交给 AssetStore，超限抛 `QUOTA_EXCEEDED` | ✅ 有测试 |

### 3.1 SSRF 防护的独立复核

我不只看测试是否绿，直接把 blocklist 拉出来跑了一遍（第三方盲区在这里最危险）：

```
localhost              BLOCKED
127.0.0.1              BLOCKED
2130706433             BLOCKED   ← 十进制变体
0x7f000001             BLOCKED   ← 十六进制变体
0177.0.0.1             BLOCKED   ← 八进制变体
127.0.1                BLOCKED   ← 省略段
10.0.0.1               BLOCKED
172.16.0.1             BLOCKED
192.168.1.1            BLOCKED
169.254.1.1            BLOCKED
0.0.0.0                BLOCKED
::1                    BLOCKED
fc00::1                BLOCKED
fe80::1                BLOCKED
::ffff:127.0.0.1       BLOCKED   ← IPv4 映射
2002:7f00:1::          BLOCKED   ← 6to4 隧道
intranet               BLOCKED   ← 单标签主机名
--- 公网应放行 ---
upload.wikimedia.org   allowed
example.com            allowed
8.8.8.8                allowed
```

十七个内网形态全部拦截，三个公网目标正常放行。

> **这句话当时写过头了，必须订正（2026-12-08）。**
>
> 初版写的是"**没有误杀公网，也没有放过内网**"。但那只对我自己想到的十七种变体成立。
> 独立盲评随手试了几个我没想到的：
>
> ```
> https://127.0.0.1.nip.io/                    当时 allowed
> https://localtest.me/                        当时 allowed
> https://169.254.169.254.nip.io/latest/...    当时 allowed
> https://[64:ff9b:1::7f00:1]/                 当时 allowed
> ```
>
> 全是"字面正常、靠公共 DNS 解析进内网"的域名——字符串判定根本看不出来。
> 也就是说，"没有放过内网"这句在写下的那一刻就是错的。
>
> **已修**：新增 DNS 解析层，解析出真实 IP 后逐个再判；首跳与每一跳重定向都过这一层；
> 补上 RFC 8215 的 `64:ff9b:1::/48` NAT64 前缀。现在真实 DNS 下实测全部拦截。
> 细节见 `docs/review-fixes.md` 阻塞 1。
>
> 教训：安全声明不能写"没有漏洞"，只能写"挡住了以下这些具体形态"。
> 前者无法验证，后者可以。

### 3.2 一个刻意的保守选择：整个拒掉 http

规范写的是"HTTPS 优先"，字面上允许 http 兜底。实现选择**只接受 HTTPS**。

理由：这个功能的图片最终会进用户笔记并被长期引用。http 链接可被中间人替换成任意内容，
而笔记里不会有人再去核对"这张图是不是当时那张"。为一个可能省事的场景
引入"图片在传输中被换掉且无人知晓"的风险，不划算。

代价：少数只提供 http 的图源不可用。这个代价可接受，且写在这里备查。

## 四、协调层：三条硬边界

`application/external-image-coordinator.js` 守三件事，都有测试：

1. **搜索成功 ≠ 图片可用**。只有走完下载并落盘成功才 push 资产。
2. **未落盘不得引用**。`saveVisual` 抛错即 `SAVE_FAILED`，不产出资产对象，
   测试断言磁盘上 `files.size === 0`。
3. **许可 `unknown` 时连下载都不发生**。测试断言 `downloader.calls.length === 0`。

第 3 条值得单独说：很容易写成"先下载再判许可"，那样即使最后拒绝，
也已经替用户从不确定许可的源站拉过图了。先判后下是必须的。

## 五、没做到的部分（必须写清）

### 5.1 真实 Provider 未接入

`createSearchProvider({fetchImpl, endpoint, apiKey})` 的 `endpoint` 与 `apiKey`
默认都是空串，**没有任何回退地址**。实测：

```
createSearchProvider({}).search({query:'x'})
→ { ok:false, code:'NOT_CONFIGURED', reason:'未配置图片搜索服务地址…' }
```

且一次网络请求都不会发出。我已做静态审计：新模块里所有 `https://` 字面量
只出现在注释的说明性举例中，没有默认 endpoint，没有硬编码密钥。

**要接真实服务，需要用户提供三件事**：选哪家（Google CSE / Bing / Wikimedia Commons 等）、
endpoint、API Key。`normalizeResults` 已覆盖常见的 `results/items/data/hits` 容器
与 `imageUrl/image_url/src` 等字段别名，接一家通常只需传 `endpoint` + `apiKey`；
形状特殊可用 `mapResults` 钩子，不必改本模块。

为什么我不自己挑一家：选图源涉及费用、配额、地域可用性、以及**用户所在地区能不能访问**，
这些是产品决策。擅自选一家然后写进默认值，等于替用户做了一个他没同意的选择。

### 5.2 没有真实图片的端到端验证

全部 90 项测试用的是可控 fake provider 与 fake downloader。
这能证明逻辑正确，但**不能证明"接上真实服务后能拿到能用的图"**。
规范 §8.2 要求"通过真实业务模块与可控 Fake Adapter 测试"——前半句做到了（真实业务模块），
后半句做到了（可控 Fake），但没有真实服务参与。

## 六、当前状态

| 档 | 结论 |
| --- | --- |
| 已实现 | 5 个模块 + 契约对接 |
| 已测试 | 90 项，独立复跑全绿 |
| 已接线 | ❌ 未接 `main.js` / 设置界面（Q4 只接了视频裁切那条） |
| 已实机 | ❌ 未做 |
| 已验收 | ❌ 未做 |

外部图片资产对象**没有** `region` / `atMs` / `evidenceId`（三者皆 `null`），
`source` 固定为 `'external'` 且不可被调用方覆盖。这一点已核实，
`note/visual-embedder.js` 按 `source === 'video_crop'` 过滤，
外部图片不会误入视频裁切链路。
