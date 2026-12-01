# igp-to-giant-web

**iGPSPORT 码表骑行记录 → 捷安特骑行 App 自动同步工具（网页版）**

骑车码表记录在 iGPSPORT 云端，捷安特骑行 App 里却一片空白？部署一次，之后打开网页、点一下「开始同步」，全部搞定。双重去重保证绝不重复上传。

<p align="center">
  <img src="docs/app-mobile-light.png" width="280" alt="浅色模式">
  &nbsp;&nbsp;
  <img src="docs/app-mobile-dark.png" width="280" alt="深色模式">
</p>

## 功能

- **网页操作**：填两组账号密码（或勾选「相同账号」只填一次），选日期范围，一键预览/同步
- **iGPSPORT 下载**：纯 API（`prod.zh.igpsport.com/service`）登录 → 分页拉活动 → `getDownloadUrl` 下载 FIT，无需浏览器
- **捷安特上传**：`ridelife.giant.com.cn` 登录 → multipart 上传 FIT
- **双重去重**：
  - 本地 `state.json` 按 ride_id 去重
  - 捷安特服务端已上传文件列表（`/api/all_upload`，每次同步只查一次）兜底——换电脑、清缓存、CI 全新环境都不会重复上传
- **快捷日期**：今天 / 昨天 / 本周 / 上周 / 本月，iOS 分段控件样式（周一起始算周）
- **实时日志**：同步过程逐条滚动展示，统计卡片数字缓动
- **资源状态**：页脚「资源状态」查看内存 / 运行时长 / 磁盘占用
- **iOS 风格界面**：SF 字体栈、inset grouped 卡片、系统色、深色模式跟随系统、按压缩放微动效

## 桌面端效果

<p align="center">
  <img src="docs/app-desktop-light.png" width="560" alt="桌面端">
</p>

## 部署

本项目是**零依赖 Node.js 应用**（要求 Node 18+），任意能跑单端口 HTTP 服务的地方都能部署：

```bash
npm install          # 实际无依赖，仅习惯性步骤
node server.js       # 监听 $PORT（默认 3000），绑定 0.0.0.0
```

也可一键发布到 WorkBuddy 等支持「本地项目 → 在线链接」的平台。

## 本地开发

```bash
node server.js
# 打开 http://localhost:3000
```

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/preview` | POST | 预览：登录两平台 + 服务端去重判定，返回待上传清单，不下载不上传 |
| `/api/sync` | POST | 同步：下载 FIT → 上传捷安特 → 回写状态 |
| `/api/job/:id` | GET | 轮询任务日志与统计 |
| `/api/status` | GET | 资源状态：内存 / 运行时长 / 磁盘 / 任务数 |

请求体示例：

```json
{
  "igpUser": "13800000000", "igpPass": "xxx",
  "giantUser": "13800000000", "giantPass": "xxx",
  "start": "2026-06-01", "end": "2026-12-31"
}
```

账号密码仅在请求当次的内存中使用，不落盘；`state.json` 只存 ride_id 与文件名。

## 工作原理

```
iGPSPORT 登录 → 拉活动列表 → 日期窗口过滤 → 本地 ride_id 去重
                                              │
                    捷安特 /api/all_upload ←──┘（服务端已上传列表，每次同步只查一次）
                                              │
              同名文件「成功」→ 跳过并标记 / 「处理中」→ 跳过待复查 / 「失败」→ 重传
                                              │
                          下载 FIT → multipart 上传 → 回写 state.json
```

## 来源与致谢

接口均逆向自以下开源项目，本项目同样以 **GPL-3.0** 发布：

- 上传捷安特：[L1cardo/Garmin-Cycle-Sync](https://github.com/L1cardo/Garmin-Cycle-Sync) 的 `giant_uploader.py`
- iGPSPORT 下载：[moruoxian/SyncOnelapToXoss](https://github.com/moruoxian/SyncOnelapToXoss) 的 `IGPSportClient`（本项目移植为 JavaScript）
- 捷安特服务端已上传列表接口：[DreamMryang/synchronizeTheRecordingOfOnelapToGiant](https://github.com/DreamMryang/synchronizeTheRecordingOfOnelapToGiant) 的接口契约（docs/api/giant.md）

配套的 Python 命令行版（可跑 GitHub Actions 定时同步）见同目录 `igp-to-giant` 项目。

## 风险提示

- 两个平台的接口均为逆向所得，可能随官方改版失效
- 频繁运行可能触发平台风控，脚本内置重试间隔，请适度使用
- 仅学习和个人使用，遵守各平台使用条款

## License

GPL-3.0
