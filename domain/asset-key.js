'use strict';

/**
 * 课程资产身份的**唯一**推导点。
 *
 * 这个模块是什么：把媒体指纹（`bilibili:BV1xx#p3`、`vault:课程/第一章.mp4`）
 * 变成附件目录名。全链路只有这一处做这件事。
 *
 * 为什么必须集中（这是一次真实修复，不是整理）：
 *   上一版有三处在各自清洗：
 *     - `PipelineCoordinator.ingest` 用 `[\\/:*?"<>|\s]+ → _` 清洗 `media.sourceKey`；
 *     - `VisualPipelineBridge` 直接拿 `job.courseId`（原始 `binding.key`）当目录名；
 *     - `enrichVisuals` 又把原始 `courseId` 交给视觉资产存储。
 *   三者对不同字符的处置不一致（冒号、斜杠、`#`、空格），于是同一门课的
 *   截图、裁剪图与外部素材可能落进不同目录，甚至多出层级。
 *   排查时表现为"图在库里但笔记引用找不到"，根因却是路径身份不统一。
 *
 * 不可违反的约束：
 *   - **纯函数、无 IO**：同一输入永远得到同一输出，可在任何层调用。
 *   - 结果必须是单段、不含路径分隔符、不以点开头：它直接拼进目录路径。
 *   - 保留中文：中文课程名是可读的资产来源线索，把中文清成下划线会让
 *     所有中文课挤进同一个目录（历史缺陷，已有回归测试守着）。
 *   - 空结果回退到 `course`，不返回空串：空串会拼出 `_assets//x.png`。
 *   - 长度上限 64：过长的目录名在 Windows 上会逼近路径上限，
 *     而截断必须**确定性**（按码点截，不按字节），否则同一门课两次得到不同目录。
 */

/** 目录名长度上限（字符）。64 足够保留 BV 号 + 分P + 中文短名。 */
const MAX_KEY_LENGTH = 64;

/**
 * 被替换为下划线的字符。
 *
 * 两类都要替换，理由不同：
 *   1. 文件系统保留字符 `\ / : * ? " < > |` 与空白——不替换会直接写失败或多出层级。
 *   2. **Obsidian wiki 链接的语法字符** `# ^ [ ]`——资产路径最终会被写进
 *      `![[路径]]`。`bilibili:BV1xx#p3` 只替换冒号会得到 `bilibili_BV1xx#p3`，
 *      而 Obsidian 把 `#` 后面的部分当成标题锚点，于是这条嵌入指向
 *      "笔记 bilibili_BV1xx 的 p3 标题"——图片永远不显示，还不会报错。
 *      `^` 是块引用、`[` `]` 会破坏嵌套链接，同理必须替换。
 */
const UNSAFE = /[\\/:*?"<>|#^[\]]+|\s+/g;

/**
 * @param {string} sourceKey 媒体指纹，例如 `bilibili:BV1xx#p3`
 * @returns {string} 可直接用作单层目录名的稳定标识
 */
function courseAssetKey(sourceKey) {
  const raw = String(sourceKey ?? '').trim();
  if (!raw) return 'course';
  const cleaned = raw
    .replace(UNSAFE, '_')
    .replace(/_{2,}/g, '_')
    // 点开头会被当成隐藏目录，结尾点在 Windows 上非法
    .replace(/^[._]+/, '')
    .replace(/[._]+$/, '');
  if (!cleaned) return 'course';
  // 按码点截断：按 UTF-16 码元截会把 emoji / 生僻字切成半个代理对，
  // 文件名里出现孤立代理项会让某些文件系统直接写失败。
  const chars = Array.from(cleaned);
  return chars.length > MAX_KEY_LENGTH ? chars.slice(0, MAX_KEY_LENGTH).join('') : cleaned;
}

module.exports = { courseAssetKey, MAX_KEY_LENGTH };
