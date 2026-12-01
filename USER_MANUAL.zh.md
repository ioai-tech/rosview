# ROS View — 用户操作手册

> **English:** [USER_MANUAL.md](USER_MANUAL.md)

---

## 1. 数据加载

### 1.1 打开本地文件

在首页欢迎屏幕点击 **"Open ROS File"**，或将 `.mcap`、`.bag`、`.db3`、`.h5/.hdf5`、`.bvh` 文件拖拽至窗口。支持一次拖入多个文件。

### 1.2 打开本地目录

点击 **"Open Directory"** 选择文件夹，ROS View 将自动扫描目录内所有支持的录制文件，并在侧边栏 **Data** 标签中列出。

### 1.3 远程加载

在欢迎屏幕的远程 URL 输入框粘贴链接，或通过 URL 参数直接打开：

```
https://rosview.com?url=https://your-server.com/recording.mcap
```

远程服务器需支持 HTTP `Range` 请求和 CORS 跨域头。大文件无需等待完整下载即可开始播放。

### 1.4 加载文件清单

若要从 JSON 清单展示多个可切换的远程录制，请在你自己的页面中嵌入 ROS View，并传入 `fileManifest` prop（清单 URL 字符串或已解析的行数组）。公开的 **rosview.com** 独立 SPA 仅在地址栏维护单个 `?url=`，不会从查询参数读取 manifest。

清单格式：

```json
[
  { "url": "https://cdn.example.com/run1.mcap", "name": "运行1", "durationSec": 120 },
  { "url": "https://cdn.example.com/run2.mcap", "name": "运行2" }
]
```

---

## 2. 界面布局

### 2.1 面板管理

- **拖拽**：点击面板标签并拖拽以重新排列或停靠面板。
- **关闭**：点击标签上的 **×** 按钮关闭面板。
- **自动排版**：文件加载后，系统根据检测到的 Topic 类型自动生成最优布局。
- **分割**：将面板标签拖拽到其他面板的边缘即可分割视图。

### 2.2 侧边栏 Tab

| 标签 | 说明 |
|------|------|
| **Topics** | 显示录制文件中的所有话题，包含消息类型、频率和消息计数。点击话题可快速添加对应面板。 |
| **Data** | 列出已加载的文件/数据集，点击可切换当前播放文件。 |
| **Quality** | 展示数据质量扫描诊断（时钟跳变、丢帧、话题覆盖等）。 |
| **Settings** | 配置当前选中面板的参数。 |

宿主应用嵌入 `@ioai/rosview` 时，可通过 `extensions` prop 注入自定义侧边栏标签页（例如数据标注工作流）。

### 2.3 自定义布局

通过导航栏右侧的 **布局菜单** 可以：

- 将当前面板排列导出为 JSON 布局文件
- 导入已保存的布局
- 导入 Foxglove Studio 的布局文件

---

## 3. 播放控制

### 3.1 时间轴

点击时间轴任意位置即可 Seek 到对应时刻。半透明区域表示已缓存的数据范围（远程文件时有意义）。

### 3.2 播放速度

在播放栏右侧选择播放倍速：`0.1×` `0.25×` `0.5×` `1×` `2×` `4×` `8×` 或 `10×`。

### 3.3 逐帧步进

使用步进按钮（或键盘方向键）按帧前进或后退。

---

## 4. 宿主扩展（标注与时间轴叠加层）

当 `@ioai/rosview` 嵌入到宿主应用中时，自定义侧边栏标签页（如时间段标注）和时间轴叠加层通过 `extensions` prop 接入。详见 [`docs/API.zh.md`](docs/API.zh.md#扩展-api)。

---

## 5. 常用快捷键

| 按键 | 功能 |
|------|------|
| `Space` | 播放 / 暂停 |
| `←` / `→` | 后退 / 前进一帧（`Alt` + `←`/`→` 按时间步进） |
| `[` / `]` | 减慢 / 加快播放倍速 |

---

## 6. 常见问题排查

| 现象 | 解决方法 |
|------|---------|
| **文件加载失败** | 确认文件格式是否支持（`.mcap`、`.bag`、`.db3`、`.h5`、`.bvh`）。远程文件请确认服务器已配置 CORS 头和 `Range` 请求支持（`Accept-Ranges: bytes`）。 |
| **播放卡顿** | 关闭未使用的面板，或减少 Plot 面板订阅的话题数量。 |
| **3D 视图为空** | 确保录制文件包含 `/tf` 或 `/tf_static` 话题，且 3D 面板已订阅相关话题。 |
| **WASM 解码器报错** | 部分浏览器在缺少 COOP/COEP 头时会阻止 `SharedArrayBuffer`。需要服务器返回 `Cross-Origin-Opener-Policy: same-origin` 和 `Cross-Origin-Embedder-Policy: credentialless`。 |
| **远程文件启动慢** | 服务器可能不支持 `Range` 请求，导致需要完整下载才能开始播放。检查响应头中是否包含 `Accept-Ranges: bytes`。 |

---

## 7. Plot 字段路径

Plot 曲线路径用于选择数值字段（如 `position[:]`、`motor_state_serial[:].q`、`imu_state.rpy[0]`），末尾可以追加 `@` 修饰符，按顺序生效：

| 修饰符 | 作用 |
|--------|------|
| `@derivative` | 相邻消息间的变化率 |
| `@abs`、`@rad2deg`、`@deg2rad`、`@sqrt` 等 | 逐值数学函数 |
| `@sub(<路径>)` | 减去同一条消息中的另一个字段，如 `msgpack.retarget_done_ns@sub(msgpack.body_recv_ns)` |
| `@ns2ms` | 纳秒转毫秒（Y 轴单位显示为 `ms`） |

`$receive_ns` 表示消息的接收（录制）时间，单位纳秒。例如 `$receive_ns@sub(msgpack.source_ns)@ns2ms` 表示带墙钟时间戳的样本到达录制端所用的时间。对于 payload 为 msgpack 的 `std_msgs/ByteMultiArray` 话题，字段选择器会自动提供这类链路时延曲线，并且只在同一时钟域的时间戳之间配对。
