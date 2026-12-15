# 输入锁定（防孩子乱动）功能实现计划

## 一、已锁定的需求

1. **绑定目标应用**（按 bundle id）。
2. **触发条件**：目标应用正在运行 **且** 软件内开关开启 → 全局禁用键盘，触摸板仅保留单指（指针移动 + 左键点击）；与目标应用是否在前台无关。
3. **恢复条件**：目标应用退出 / 关闭开关 / 达到最长禁用时间 / 按 ⌘Q 退出 / App 崩溃或重启 → 输入立即恢复。
4. 不需要登录和人脸录入。
5. 在当前软件内加开关控制禁用和解禁。
6. 通过 `CGEventTapCreate` / `CGEventTap` 实现（用户态）。
7. 支持设置最长禁用时间。
8. 关机重启后禁用失效（不得持久化“已启用”状态，不得加自启）。
9. 支持 ⌘Q 退出软件。
10. 孩子上课只能点击答题，键盘全禁可接受。

## 二、仓库调研结论

- **架构**：Tauri 2（Rust 后端）+ React（前端）+ Swift sidecar。现有 `sc_recorder` 由 [build.rs](file:///Users/wangfernando/tauri_workspace/screen_recorder/src-tauri/build.rs) 编译进 `binaries/sc_recorder-<target>`，在 [tauri.conf.json](file:///Users/wangfernando/tauri_workspace/screen_recorder/src-tauri/tauri.conf.json) 的 `bundle.externalBin` 声明，Rust 端用 `app.shell().sidecar("sc_recorder")` 拉起，通信走 stdout JSON 行协议 + stdin 控制（见 [recorder.rs](file:///Users/wangfernando/tauri_workspace/screen_recorder/src-tauri/src/recorder.rs#L103-L130)）。
- 新功能镜像这套模式：新增 `input_lock` sidecar，Rust 新增 `input_lock` 模块管理其生命周期和状态，前端新增面板。
- 命令注册在 [lib.rs](file:///Users/wangfernando/tauri_workspace/screen_recorder/src-tauri/src/lib.rs#L42-L58) 的 `invoke_handler`。
- 前端设置目前存在 `localStorage`（[RecorderApp.tsx](file:///Users/wangfernando/tauri_workspace/screen_recorder/src/RecorderApp.tsx#L33-L61)），无后端持久化。
- `sc_recorder` 的 sidecar 拉起走的是 Rust 后端 API，不受前端 capabilities 限制（[capabilities/default.json](file:///Users/wangfernando/tauri_workspace/screen_recorder/src-tauri/capabilities/default.json) 里没有 shell 权限也能工作），所以 `input_lock` 同理，capabilities 无需改。
- 项目仅 macOS（`build.rs` 非 darwin 目标跳过）。

## 三、设计要点

### 3.1 状态机（单一事实来源，不用计数）

Rust 端维护：

```
InputLockState {
  enabled: bool,            // 开关，启动时恒为 false（重启安全）
  target_bundle_id: Option<String>,  // 绑定的目标应用
  max_seconds: u64,         // 最长禁用时间
  active: bool,             // 实际是否正在拦截（由 sidecar 上报）
  reason: String,           // inactive 的原因
  needs_accessibility: bool,
}
```

`active = enabled && target_running && !timeout`。start/stop 幂等，重复调用不叠加。

### 3.2 事件过滤规则（CGEventTap 回调）

- **放行（必须原样返回原 `CGEventRef`，不得重建或修改事件）**：`MouseMoved`、`LeftMouseDown`、`LeftMouseUp`、`LeftMouseDragged`。
  - 覆盖：单指移动指针、单指点击、**单指拖拽画圈**（拖拽 = `LeftMouseDown` 持续触发 `LeftMouseDragged` → `LeftMouseUp`，整条状态机原样透传，不被破坏）。
  - 这也保证 Lumen 自身 UI 的开关/按钮始终可点。
- **吞掉（return NULL）**：`KeyDown`、`KeyUp`、`FlagsChanged`（除 ⌘Q）、`RightMouse*`、`OtherMouse*`、`ScrollWheel`（双指滚动）、`Magnify`、`SmartMagnify`、`Rotate`、`Gesture`（多指手势）。
- **⌘Q**：检测到 `flags 含 cmdmask` 且 keycode = `kVK_ANSI_Q`(12) → 吞掉该事件，向 stdout 发 `{"event":"cmd_q"}` 后 `exit(0)`；Rust 端侦测到子进程退出 → `app.exit(0)`，事件拦截随之消失，输入恢复。
- **非 active 时**：不启用 tap（`CGEventTapEnable(false)`），完全不拦截，节省资源并避免误伤。

### 3.3 目标应用监听

sidecar 订阅 `NSWorkspace.didLaunchApplicationNotification` / `didTerminateApplicationNotification`，维护运行中的 bundle id 集合；在启动/退出、开关变化、超时时重新评估 active 状态，通过 stdout JSON 上报。

### 3.4 最长禁用时间

sidecar 内部维护 deadline（启用时 = now + max_seconds），定时器到点自动 disable tap 并上报 `timeout`。即便前端开关没点，也必定恢复。

### 3.5 持久化边界（重启安全）

- **持久化**：`target_bundle_id`、`max_seconds` 存到 App 配置目录（Rust 端 `app.path().app_config_dir()`），避免每次重新绑定。
- **不持久化**：`enabled` 开关——启动时恒为 `false`。这样重启后绝不会自动进入禁用态，满足需求 8。

### 3.6 辅助功能权限

启用前调用 `AXIsProcessTrusted()`；未授权时上报 `needs_accessibility`，前端提示并提供按钮打开「系统设置 → 隐私与安全性 → 辅助功能」。无权限时 tap 收不到事件。

## 四、涉及文件

| 文件 | 变更 |
|---|---|
| `src-tauri/helper/input_lock.swift` | **新建**：CGEventTap sidecar（tap 回调、事件过滤、目标监听、看门狗、⌘Q、JSON 协议） |
| `src-tauri/build.rs` | 编辑：新增编译 `input_lock.swift` → `binaries/input_lock-<target>` |
| `src-tauri/tauri.conf.json` | 编辑：`externalBin` 增加 `"binaries/input_lock"` |
| `src-tauri/src/input_lock.rs` | **新建**：Rust 模块，sidecar 生命周期、状态机、命令、配置持久化 |
| `src-tauri/src/lib.rs` | 编辑：注册模块与命令、托管状态 |
| `src/lib/types.ts` | 编辑：新增 `RunningApp`、`InputLockStatus` 等类型 |
| `src/lib/api.ts` | 编辑：新增 invoke 封装 |
| `src/components/InputLockPanel.tsx` | **新建**：目标应用选择器、最长时间输入、开关、状态提示、打开辅助功能设置按钮 |
| `src/RecorderApp.tsx` | 编辑：挂载 `InputLockPanel`（放入设置区或独立 tab） |
| `src/styles.css` | 编辑：新面板样式 |

## 五、实现步骤（按依赖顺序）

1. **Swift sidecar `input_lock.swift`**：实现 tap 创建（`kCGSessionEventTap` + `kCGHeadInsertEventTap`）、事件掩码、回调过滤、stdin 命令协议（`list-apps` / `enable <bundleId> <maxSec>` / `disable` / `quit`）、`NSWorkspace` 目标监听、最长时间看门狗、⌘Q 检测退出、stdout JSON 上报。先在终端单独运行验证编译通过、JSON 输出正确。
2. **build.rs**：增加 `input_lock` 编译逻辑（复用现有 `needs_rebuild` / `ensure_executable`）。
3. **tauri.conf.json**：`externalBin` 增加 `input_lock`。
4. **Rust `input_lock.rs`**：spawn sidecar、解析 stdout JSON 进状态、暴露命令（`list_running_apps`、`get_input_lock_status`、`set_input_lock_target`、`set_input_lock_max_duration`、`enable_input_lock`、`disable_input_lock`、`open_accessibility_settings`）、配置读写、子进程退出处理（→ mark inactive，⌘Q 时退出 App）、App 退出时 kill 子进程。
5. **lib.rs**：`mod input_lock;` 并在 `invoke_handler` 注册命令、`.manage(InputLockState::default())`。
6. **前端 types + api**：补类型与 invoke 封装。
7. **InputLockPanel 组件** + 接入 `RecorderApp`。
8. **styles.css** 样式。
9. 构建与验证（见下）。

## 六、验证

- `cargo check` 与 `npm run tauri build` 通过，`input_lock` sidecar 被正确打包进 `.app/Contents/MacOS/`。
- 手动验证（在 `/Applications` 安装版或 `.tmp` 诊断副本上）：
  - 绑定目标应用（如 TextEdit），开启开关 → 任意 App 中键盘输入无效；触摸板只能移动指针 + 左键点击 + **单指拖拽画圈**（在画图/白板里拖出圆圈验证）；双指滚动/捏合/右键/多指手势无效。
  - 关闭开关 → 输入立即恢复。
  - 目标应用退出 → 输入立即恢复；重新启动目标应用 → 自动恢复拦截（若开关仍开且未超时）。
  - 设置最长禁用时间（如 60 秒）→ 到点自动恢复。
  - 按 ⌘Q → App 退出，输入恢复。
  - 用活动监视器强杀 Lumen Recorder → 输入立即恢复（验证崩溃安全）。
  - 重启 Mac → 开关处于关闭态，不会自动拦截（验证重启安全）。
- 回归：屏幕录制功能不受影响。

## 七、风险与处理

- **过度拦截导致 Lumen 自身 UI 无法操作**：放行全局左键 + 移动，开关始终可点；非 active 时彻底关闭 tap。（参考 Windows 鼠标钩子吞掉自身事件的教训）
- **拖拽画圈失效**：放行事件必须 return 原始 `CGEventRef`，禁止 `CGEventCreateCopy` 后重建——否则会破坏 `LeftMouseDown → LeftMouseDragged → LeftMouseUp` 的状态机，表现为“能移动能点击但拖不动”。（参考 macOS 单指点击/拖拽链路经验）
- **⌘Q 漏检**：需同时处理 `FlagsChanged` 保持修饰键状态一致，避免吞了 KeyDown 没吞 FlagsChanged 导致 cmd 键“卡住”。
- **辅助功能权限每构建可能需重新授权**：ad-hoc 签名 CDHash 每次构建变化（与屏幕录制权限同因），文档告知；后续用固定签名证书可解决。
- **Secure Input 字段**：系统在密码输入框会禁用 event tap，键盘在密码框仍可用——良性，不处理。
- **sidecar 崩溃**：用户态 tap 随进程销毁，OS 自动恢复输入；Rust 端标记 inactive。这是安全兜底，不是问题。
- **持久化误启用**：`enabled` 绝不写入配置，启动恒 false；代码评审时重点核对。
- **外接鼠标**：tap 无法可靠区分内置触摸板与外接鼠标，双指滚动拦截也会影响外接鼠标滚轮——可接受（孩子场景），文档说明。
