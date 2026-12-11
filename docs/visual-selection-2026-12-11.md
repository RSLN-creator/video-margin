# 图片选取：外部做法与本仓的取舍（2026-12-11）

按"每个流程去对应领域找最佳实践"的要求，先查了图像/截图领域，再对照本仓现状。

## 查到的做法

- **关键帧 = 场景内最清晰/最亮的一帧**：先做场景切分，再在区间内按清晰度与亮度挑代表帧（[Scene Detection Policies and Keyframe Extraction](https://arxiv.org/html/2506.00667v1)）。
- **讲课视频的幻灯片切换检测**：按幻灯片区域的变化切分，去掉重复帧，再导出（[Automatic detection of slide transitions](https://www.semanticscholar.org/paper/Automatic-detection-of-slide-transitions-in-lecture-Jeong-Kim/65242523e5eb56d0f794120508dc11a20b729c12)）。
- **截图裁剪的收益**：整屏截图会被下采样，小字会糊；把问题区域裁出来能保住细节（[How Vision Models Process Screenshots](https://yourstash.ai/articles/how-vision-models-process-screenshots)）。
- **UI 截图的标注与分区**：先分类截图类型，再按元素级裁剪（[ScreenAI](https://research.google/blog/screenai-a-visual-language-model-for-ui-and-visually-situated-language-understanding/)）。

## 本仓现状

- 有场景变化选帧：`ai/evidence-builder.js` 的 `selectFrames` 用特征距离挑变化点。
- 有近重复合并：同组采样只留一个代表帧。
- 有版面候选区：`ai/visual-region-planner.js` 从文本框/图形块生成多尺度候选，并跳过"整页文字"的伪图块。
- 有裁剪：`frame-cropper` 按候选区裁，裁剪能保住小字细节。

## 本轮改了什么

同组近重复帧的**代表帧改为该组最后出现的画面**（时间锚仍取最早）。

原因：切换与书写瞬间的采样常常是过渡态——淡入、模糊、板书没写完。同组越靠后的画面越接近稳定态，用它做代表帧更接近"关键帧取清晰帧"的做法，且不需要在采集端新增像素计算。

## 还没做（需要设计）

- **清晰度**：真正的清晰度指标要在采集端算（拉普拉斯方差），现在没有；用"组内最后一帧"是近似。
- **幻灯片整页 vs 局部裁切**：整页是信息单元（标题 + 列表）时不该只裁一个小图块；现在候选区策略偏局部，缺"整页候选"。
- **图片必要性闸门**：用版面图块证据拦掉纯文字页（issue #173）。
