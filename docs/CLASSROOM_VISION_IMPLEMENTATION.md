# 且曼教室视觉定位实施方案 v1

## 固定决策
- 42 个固定座位；双 4K PoE RTSP 摄像头，对角线高位斜拍。
- 纯视觉 ReID，不佩戴身份标记；助教匿名。
- 云端 NVIDIA L4 24GB；不使用 UWB。
- 3D 角色坐下时吸附固定座位，站立/走动时按地面坐标移动。

## 仓库现状
已检查 `classroom/index.html`、`classroom/assets/scene.js`、`view.js`、`room.css`、`deployment/worker.mjs`、两份 D1 migration、Pages/Worker 构建脚本和 Grok 相关脚本。
- 现有 Three.js 场景由 `scene.js` 程序生成 42 个角色；座位来自 7 排 × 3 桌 × 2 座。模型坐标范围约 x=[-5.9,5.9]、z=[-6.18,7.15]。
- `view.js` 目前只生成座位编号标签，没有签到状态、动态位置或 WebSocket。
- Worker 目前只有 BOT 投稿、成员和密钥管理；没有学员名册、签到、位置 API、Durable Object 或广播。
- Grok 代码是 BOT 导入/迁移，不是学员身份认证/签到。
- 当前模型坐标不是现场米制坐标。实测教室对角线约 5.51m、同桌间距约 0.67m、前后排约 0.96m。必须通过现场标定映射。

## 关键技术结论
纯视觉 ReID 不能保证完全遮挡或离开视野很久后 100% 恢复身份。必须使用 UNKNOWN/待重关联状态；低置信度时冻结最后可信位置，不能强行分配学号。固定座位是身份锚点，但学员离座后身份连续性依赖视觉证据。

## 硬件与安装
### 摄像头
2 台 4K/8MP 固定 PoE 网络摄像头，25/30fps，RTSP 必须、ONVIF 推荐，可变焦镜头、WDR、可靠弱光表现、固定机位。PoC 候选 Reolink RLC-811A；采购前确认地区版本 RTSP/ONVIF、固件、子码流和码率。预算更高可选企业级 4K PoE varifocal 机型。不要 PTZ/自动巡航。
两台安装在教室对角线两端高处，斜向下拍，视野重叠目标 30–40%。必须实拍确认 42 座位覆盖、远端人体像素高度、脚点可见率和遮挡。双机位不能消除所有桌体/人体遮挡。
### 网络
8 口千兆 PoE+ 交换机，PoE 预算建议 ≥120W；Cat6 有线连接；上联 1GbE。每路主码流按 6–8Mbps 估算，两路上行净需求 12–16Mbps，稳定上行建议 ≥25–30Mbps。两台相机、本地网关和云端统一 NTP，跨相机时间差目标 <50ms。
### 安全传输
RTSP 仅限教室局域网。本地视频网关拉流，经 WireGuard/Tailscale 私有隧道或受控 SRT/TLS 传到 GPU 云。不要公开 RTSP 端口，不把摄像头密码写入仓库/日志。Worker 不转发视频。

## 云端 L4 24GB
Ubuntu LTS + NVIDIA 驱动 + 与驱动/CUDA/TensorRT 匹配的 DeepStream 容器；GPU 解码优先 NVDEC，TensorRT FP16。
- 人体检测：PeopleNet 或轻量 YOLO person detector，先基准测试。
- 单机位跟踪：NvDCF/NvSORT 或 YOLO + BoT-SORT；local_track_id 必须按 camera_id 隔离。
- 外观 ReID：OSNet/FastReID 类 embedding；embedding 是证据，不是真值。
- Pose：只在需要脚点/坐站状态时启用，不默认每帧跑重模型。
- 先解码 4K，再用 ROI/裁剪或缩放；初始 detector input 1280×720，每路 8–12 inference FPS 做压测。前端位置更新 5–10Hz，渲染 60FPS 插值。实际吞吐必须双路实拍压测，不能按显存推算保证帧率。
DeepStream MV3DT 可评估为跨相机全局轨迹框架，但不是教室即插即用，需要地面标定、时间同步、区域配置和自定义关联门限。

## 跨镜头身份关联
每个检测对象输出 camera_id、local_track_id、timestamp、bbox、footpoint、confidence、appearance_embedding。
关联时同时检查时间窗、地面距离/可达性、embedding 相似度；最佳与次佳候选需有 margin；禁止一个 global ID 同时绑定同一相机两个活动轨迹。视角变化、背面、相似衣着和遮挡都会降低可靠性。冲突/低分/超时进入 UNKNOWN。状态机：TRACKED → OCCLUDED（短暂预测）→ REIDENTIFYING → TRACKED；超时或冲突 → UNKNOWN。

## 标定与坐标
定义地面坐标系，记录教室边界、42 座位中心和过道米制坐标。每台相机分别做内参/畸变校正；地面至少 8 个覆盖近中远和四角的控制点，使用 OpenCV findHomography/RANSAC 计算像素到地面平面变换，并记录重投影误差。使用脚踝关键点或 bbox 底边中心作为脚点；不可见时降低置信度。
视觉服务输出归一化 u/v（0..1），u 左到右，v 讲台侧到后墙；前端映射到现有模型 x/z。坐着时吸附座位锚点，走动时按地面坐标移动。不要把现有 Three.js 模型单位当现场米制坐标。

## 身份、座位与助教
后续名册表维护 student_id ↔ seat_number。签到后观察该座位区域的稳定人体轨迹，满足时间稳定和置信度门限才建立 global_track_id ↔ seat_number。离座后跟踪 global ID；回座后可重新锚定。助教只作为匿名人体，不分配 student_id/seat_number。访客坐入学员座位、学员换座时不可仅凭占座认人，需要教师确认或强视觉证据。未知身份不显示学号。

## Worker/DO/WebSocket
- 视频不经过 Worker。
- 云端 Tracker 使用 `POST /api/class/position/batch`，Bearer `CLASS_TRACKER_KEY` 只存在服务端 secret。
- 浏览器只读 `GET /api/class/live?classId=qieman` WebSocket。
- Durable Object 存最新 snapshot 并广播；D1 不写每帧坐标。
- 公开广播只含 seat、u/v、state、confidence、服务端时间；不发姓名、学号、embedding、原始 track ID。
- 限制 batch ≤42、seat 1..42 唯一、u/v 0..1、状态枚举、classId 固定；WebSocket 只读。
- 第一阶段位置 API 使用座位号作为对外关联键，真正学员 roster/签到另行授权实现。

## Three.js
为 42 个现有角色建立 actor 数组；订阅 WebSocket snapshot；100–180ms 平滑插值。seated 吸附固定座位；standing/walking 用 u/v 映射；unknown/lost 冻结最后可信位置并标记待确认。断线指数退避重连，超过 1.5–2 秒数据过期后停止移动。保留现有 2D fallback。

## 隐私
告知学员用途并确认适用授权；关闭麦克风、不做人脸识别、不保存连续视频；云端只保留处理所需内存帧。调试录像需授权、加密、限期自动删除。日志不记录摄像头密码、Tracker Key、学生姓名或 embedding。对外仅广播座位编号和匿名坐标。

## 预算占位（采购前询价）
- 4K PoE varifocal 摄像头 2 台：约 $300–900 合计（依机型浮动）。
- 8 口 PoE+ 交换机（≥120W）：约 $100–220。
- Cat6/支架：约 $40–120。
- 本地视频网关：可复用现有电脑，或 $0–250。
- L4 云 GPU：预算占位 $0.5–1.2/小时，实际按供应商、区域、磁盘和流量核价。
两路 6–8Mbps、每月 60 小时视频约 324–432GB 上传。

## 验收目标（现场 PoC，不是保证）
- 42 座有人/无人 precision/recall ≥95%。
- 正常可见场景身份关联 ≥98%；错误学号自动分配为 0（低置信度 UNKNOWN）。
- 无遮挡走动轨迹连续率 ≥95%。
- 地面位置 P95 误差目标 ≤0.35m。
- 有效更新 5–10Hz；端到端 P95 ≤800ms；连续运行 ≥2 小时。
测试全员入座、8–10 人走动、交叉、换座、前后排遮挡、助教穿行、离开视野后重入、弱光背光。记录 ID switches、IDF1/HOTA、座位误判、位置误差和延迟。

## 阶段
P0 代码闭环：Worker 批量位置 API + DO WebSocket、前端 42 角色动态控制、mock publisher 和单元测试。
P1 双路 RTSP/NTP/网络接入。
P2 单机位检测/MOT/脚点与地面标定。
P3 跨机位 ReID/Global ID/UNKNOWN。
P4 D1 学员名册、课程签到与 Grok Bot/签到页身份绑定。
P5 42 人现场验收与 GPU 调优。

## 未验证
当前没有摄像头实流或 L4 实例；未验证机位、遮挡、双路 FPS、显存、ReID 阈值、现场定位精度。仓库没有学员 roster、签到或 Grok 学员身份接口。以上必须现场 PoC 验证。
