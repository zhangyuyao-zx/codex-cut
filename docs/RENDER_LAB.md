# 镜头渲染与外部制作

打开「导演台 → 渲染工坊」并选择一个镜头。工程已有粗剪和同步的镜头起止词后，可以先在本机试一个示例，也可以按实际内容交给 Codex 或外部工具制作。示例用于验证工程链路。具体造型、节奏、制作方法和审阅节点继续由当期创作方案决定。

| 入口 | 能直接完成的工作 | 需要的环境 |
| --- | --- | --- |
| Blender | 按层数和圈数生成分层结构、灯光、相机、动画与可编辑的 .blend，再由 Cycles CPU 渲染 | 本机 Blender，优先使用 WORKBENCH_BLENDER 指定的绝对路径 |
| C++（实验） | 编译随仓库提供的转子程序，按帧运行 CPU 着色器 | C++17 编译器，可用 WORKBENCH_CXX 指定 |
| Metal（实验） | 从同一份代码构建 Objective-C++ 和 Metal 计算着色器 | macOS、Clang、Foundation、Metal 和能访问的 GPU。界面先检查平台和编译器，运行时才确认设备是否可用 |
| HyperFrames | 导出带局部词时间的制作单，接收渲染视频和可编辑工程 ZIP | Codex 在工作台外按原项目版本使用 HyperFrames，检查后渲染 |
| 外部视频工具 | 导出制作要求，接收本地成片、出处和可选源工程 | 制作人或获授权的工具完成生成，工作台不自动调用服务 |

本机输出都需要 FFmpeg 和 FFprobe，可设置 WORKBENCH_FFMPEG 和 WORKBENCH_FFPROBE。内置程序位于 `tools/render-lab/layers.py` 和 `tools/render-lab/rotor.mm`。网页不运行上传的程序、压缩包或 Blender 工程，不下载 URL，也不使用生成服务的凭据。

## 制作与复查

1. 选择引擎。内置示例以 640 × 360 预览，确认运动方向后可按同一设置重新生成 1920 × 1080。渲染占用与样片共用的渲染通道，可以取消。失败和中断的记录保留在原处，重试会新建版本。
2. 自定义镜头可填写要求后下载制作单。制作单包含当前已保存的导演编排、镜头文本、起止词、动作和从本镜零点计算的词帧号。交给外部服务前先核对素材、隐私和计费授权。回传时选对应制作单，上传 MP4、MOV、M4V 或 WebM，写明制作工具、版本、出处和参数，可附 ZIP 或 .blend。项目文件仅作原件保留，不解包、不校验其可编辑性。
3. 每个镜头以 30 fps 计算，支持 1 到 1800 帧。回传画面保留比例并补黑边，过长时截尾，过短时重复末帧。原片音轨保留在原文件中，工作台绑定静音画面并沿用现有声音。外部视频的 1080p 转制读取原片，原片分辨率决定可用细节。要得到外部工具重渲染的效果，请在该工具中输出高质量视频并重新导入。
4. 观看候选版本，确认后点「绑定到讲解镜头」。当前讲解镜头的媒体位置会显示选中版本，原有标题及其他参数继续保留。尚无动画的镜头会采用可编辑讲解镜头。已有其他专用动画、原文证据、高亮或受保护的媒体位置时会拦截替换，需先在原设计内处理。预览也可绑定，正式输出前请核对当前所用清晰度。
5. 绑定后通过原有样片和整片流程检查字点、衔接和声音。旧样片及原确认记录仍随对应版本保留。生成或绑定不会自动确认新版本，亦不会归档或发布。改动起止词、镜头区间或粗剪版本后，请按新时间重新制作。

工程目录下的 `production/render-lab/<版本 ID>/` 保存版本信息、视频、原件、源工程或代码副本及相应的 SHA-256。绑定时再向 `production/assets/` 保存独立视频副本。请随工程备份这两个目录及原始素材。临时编译文件与 Blender 中间帧可再生成，任务结束后会清理。

## 插件操作

先用 `read_project` 读取 `section=render-lab` 和当前的 `sceneId`。用 `update_project`、操作 `production/studio/render-lab` 并携带刚读到的 `expectedRevision`，将下表字段放进 `data`。每次写入都要给出 `sceneId` 和 `action`。HTTP 对应 `/api/production/studio/render-lab`，写操作遵守原工作台鉴权。

| action | 其余数据 | 结果 |
| --- | --- | --- |
| render | engine 取 cpp、metal 或 blender。可传 settings.count（2–8 的整数）、settings.turns（0.05–5）、quality（preview 或 full） | 返回异步任务 id |
| brief | engine 可选上述引擎、hyperframes 或 external，可传 provenance 补充要求 | 制作单 sourceUrl |
| import | engine、path、provenance，可传 sourcePath、制作单 id 和 quality | 保留原件并异步转制 |
| retry、full、cancel | 当前镜头的版本 id | 重试、生成高质量版本或取消正在运行的任务 |
| bind | 版本 id 和准确的 sha256 | 核对视频、镜头时间、用户编辑与项目版本后，更新镜头及素材请求 |

先用 `production/studio/upload` 分别导入已授权使用的本机视频和工程文件，再将返回的路径用于 import。工作台仅接受当前工程上传目录中的普通文件。异步任务通过相同的读取接口查询 `versions`，状态包括 running、ready、failed、cancelled 和表示制作单的 brief。视频版本以 ready 为可用条件。若上传在原件保存前失败，需要重新上传。

开发核对可运行 `npm test -- workbench-local/render-lab.test.ts`。夹具仅使用临时工程，安装 C++ 编译器时还会生成极短的 CPU 样例并回传。Blender、Metal 真机结果以及外部工具的成片质量需另行核对。
