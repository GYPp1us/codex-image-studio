# 工作台的光学材质

登录工作台，点头像 → 设置 → 外观 → 材质。默认启用玻璃，选择「实体」可立即关闭光学绘制。材质只保存在当前浏览器，不覆盖账户的主题色或动效设置；不能写入本地存储时只在当前页面生效。

- 在创作、资产、任务和参考图选择器切换分段；底部导航可以横拖，横屏侧栏可以竖拖。松开才切换，拖离轨道或按 Esc 取消。方向键移动焦点，Enter 或空格确认。
- 卡片、选中镜片与最上层面板共用一个绘图层。文字、图标、输入、历史栈与业务动作仍由工作台负责。查看原图时暂停光学底层；不会把作品送入材质纹理。
- 工作台减少动效、系统减少动效或透明度、高对比度、图形加速不可用或持续高负载时，界面使用实体。临时回退不改写选择。
- 上游运行时与宿主适配层分开，随现有版本化 JS/CSS 包一起交付。无需额外安装、外网请求、构建步骤或放宽 CSP。

## 来源与更新

[Optical Glass v1.0.1](https://github.com/GYPp1us/optical-glass/tree/d2f8f799473c87dbd56c42f4bd688ef76137be48)，提交 `d2f8f799473c87dbd56c42f4bd688ef76137be48`，`GPL-2.0-only`。完整声明与许可证见 [NOTICE](../static/NOTICE.txt)。仓内仅同步两份未压缩运行时和许可信息；演示、图片、测试结果不随应用发布。

在独立的上游检出中核对提交，再执行 `sha256sum -c SHA256SUMS`。将 `optical-glass/material.css` 和 `optical-glass/optical-glass.js` **成对**复制为 `static/optical-glass.css` 和 `static/optical-glass.js`。升级时一并更新版本、来源、许可信息和 `tests/material.test.cjs` 中的上游摘要。应用定制只改 `static/studio-material.js` 与 `static/studio-material.css`。

## 验证

执行 `npm test`，覆盖原始字节、授权文本、登录生命周期、动态路由和临时回退。另装 Playwright 与 Chromium 后执行 `node tests/material-browser.cjs`，可用 `STUDIO_QA_PYTHON` 指定已装项目依赖的解释器。脚本在回环地址启动带临时数据的真实工作台，任务调度暂停，生成请求由测试拦截。
