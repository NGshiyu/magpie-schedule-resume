<div align="center">

<img src="page/icon.svg" alt="Schedule Resume icon" width="112" height="112">

# magpie-schedule-resume

A Magpie utility plugin with a scheduling page and local service. Resume an agent session at a chosen time or when quota recovers; the plugin does not register a model provider.

**[English](#magpie-schedule-resume)** · **[简体中文](#计划恢复)**

</div>

## Installation

Requires Magpie 0.1.1340 or later and the target agent installed locally. From this repository's directory:

```sh
magpie plugin add "$(pwd)"
magpie plugin on magpie-schedule-resume
```

Open “Schedule resume” in Magpie. Default port: `3488`, configurable with the plugin's `port` option.

## Usage

1. Select a session, then choose a countdown, a specific time, or quota conditions. Select at least one condition; with both time and quota enabled, quota is checked after the scheduled time.
2. Resume with the original agent or choose another agent to take over. Optionally add arguments and a question, review the command, and schedule it.
3. Filter and page through plans on the right. Pending plans can be edited or cancelled; any plan can be deleted. Deletion stops pending scheduling, but does not stop a launched agent or delete its source session.

“Executed” means the launch command was issued, not that the task finished. Time and quota conditions use 18px headings, share equal columns, and stack on narrow screens. Agent choices show official icons and names; a green dot marks the original. Colored status icons also appear in plan details and follow status changes. Command preview stays visible, showing `-` while loading or unavailable; completed plans show their saved command. Exit plan details uses the primary button style. Compact Cancel and Delete buttons stay left and right. Delete sends the request immediately without confirmation; the plan remains until deletion is persisted. Failures are shown and can be retried.

The “Plan” preview lists local date and time, quota checks, session conversion when needed, then the launch command. AND/OR conditions poll `magpie quota --json` every 20 seconds until selected windows have remaining quota > 0; legacy conditions show the actual shell-quoted `magpie quota wait` command. Finished plans show saved details without converting or launching again. The conversion note reserves its wrapped height even when empty. Save and Exit buttons have a 10px gap and wrap on narrow screens. Cancel and Delete have 32px visual outlines inside separate 44px touch targets.

Keep Magpie running until launch. On macOS, the agent runs interactively in Terminal; permission prompts, exhausted quota, sleep, or closing the terminal can interrupt work.

## Design

- Official agent icons come from the running Magpie host (SVG, PNG, and custom `file:` icons), proxied locally without exposing its web key. No other plugin's install cache is required. The host page service must be reachable; `MAGPIE_PAGE_PORT` selects its port (default `3430`).
- `magpie sessions --json --limit 1000` supplies session titles, working directories, resume commands, and handover targets.
- `magpie quota --json` supplies quota windows. Selected windows must have remaining quota; conditions support all or any windows recovering.
- The plugin combines those commands and conditions, saves plans to `~/.config/magpie/schedule-resume/jobs.json`, and launches the original or converted session when ready.

After a host restart, scheduled plans resume waiting; plans that were waiting for quota or launching are marked failed to prevent duplicate launches.

## Acknowledgments

- [Kubai087](https://x.com/Kubai087): Kubai Icons for interface icons.
- [yetone](https://x.com/yetone) and [Magpie](https://x.com/magpie_router): the plugin host, session management, quota queries, and agent handover.

## License

[MIT](LICENSE)

---

<div align="center">

# 计划恢复

Magpie 工具插件，提供计划页面与本地服务，按指定时间或额度恢复条件自动恢复 Agent 会话；不注册模型供应商。

**[English](#magpie-schedule-resume)** · **[简体中文](#计划恢复)**

</div>

## 安装

需要 Magpie 0.1.1340 或更高版本，并在本机安装目标 Agent。在仓库目录执行：

```sh
magpie plugin add "$(pwd)"
magpie plugin on magpie-schedule-resume
```

在 Magpie 中打开「计划恢复」。默认端口为 `3488`，可通过插件选项 `port` 修改。

## 使用

1. 选择会话，设置倒计时、指定时刻或额度条件，至少选择一项。定时与额度同时启用时，到时后再检查额度。
2. 使用原 Agent 恢复，或选择其他 Agent 接管。可填写附加参数与本次问题，核对命令后排入计划。
3. 在右侧筛选、翻页查看计划。待执行计划可编辑或取消，所有计划均可删除。删除会停止待执行调度，不会终止已启动的 Agent，也不会删除源会话。

「已执行」仅表示启动命令已发出，不代表任务完成。等待额度与定时执行使用 18px 标题，等宽并排，窄屏堆叠。Agent 选项显示官方图标与名称，绿点标记原 Agent。彩色状态图标同步显示于计划详情，并随状态变化更新。命令预览始终保留，加载中或不可用时显示 `-`；已结束计划显示保存的命令。退出计划详情使用主按钮样式。取消与删除按钮保持紧凑，分别居左、居右。点击删除立即发出请求，无确认框；持久化成功后才移除计划。失败显示原因，可重试。

「计划」预览依次列出本地年月日时间、额度检查、必要的会话转换和启动命令。AND/OR 条件每 20 秒轮询 `magpie quota --json`，等待所选窗口剩余额度 > 0；旧版条件显示经 shell 安全引用的真实 `magpie quota wait` 命令。已结束计划只展示保存的详情，不再转换或启动会话。交接提示即使为空也预留完整换行高度。保存与退出按钮间距 10px，窄屏可换行。取消与删除视觉边框高 32px，独立点击区高 44px。

启动前须保持 Magpie 运行。macOS 在 Terminal 中交互执行；权限确认、额度耗尽、休眠或关闭终端可能中断任务。

## 设计思路

- 官方 Agent 图标取自运行中的 Magpie 宿主，支持 SVG、PNG 及自定义 `file:` 图标；由本地服务转送，不向页面暴露宿主密钥，不依赖其他插件的安装缓存。宿主页面服务须可访问，端口由 `MAGPIE_PAGE_PORT` 指定，默认 `3430`。
- `magpie sessions --json --limit 1000` 提供会话标题、工作目录、恢复命令及接管目标。
- `magpie quota --json` 提供额度窗口。所选窗口须有剩余额度，可要求全部恢复或任一恢复。
- 插件组合命令与条件，将计划保存至 `~/.config/magpie/schedule-resume/jobs.json`，条件满足后启动原会话或转换后的会话。

宿主重启后，定时计划恢复等待；重启时正在等待额度或启动的计划标为失败，以免重复启动。

## 致谢

- [Kubai087](https://x.com/Kubai087)：提供界面所用的 Kubai Icons。
- [yetone](https://x.com/yetone) 与 [Magpie](https://x.com/magpie_router)：提供插件运行载体、会话管理、额度查询与 Agent 接管能力。

## 许可

[MIT](LICENSE)
