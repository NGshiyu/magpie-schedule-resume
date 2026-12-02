# @magpie-schedule-resume

[English](#magpie-schedule-resume) | [中文](#计划恢复)

A Magpie page plugin that schedules the resumption of an existing agent session or waits for subscription quota to recover. It can resume the original session or hand it over to another agent.

## Installation

Magpie 0.1.1340 or later and a locally runnable command for the target agent are required. Download this repository and run the following from its directory:

```sh
magpie plugin add "$(pwd)"
magpie plugin on magpie-schedule-resume
```

Open “Schedule resume” in Magpie. The plugin uses local port `3488` by default; change it with the `port` plugin option.

## Usage

1. Select an agent and a session on the left. Search by title if needed.
2. Select scheduled execution, quota waiting, or both. Schedule a countdown or a specific time; for quota, select one or more windows and wait for all or any to recover.
3. Select the original agent or another available agent to take over. Optionally enter agent arguments and a question, review the command preview, and schedule the plan.
4. View plans on the right. Plans waiting for their scheduled time or quota can be edited or cancelled.

When both time and quota are selected, the plugin waits until the scheduled time before checking quota. A quota window is considered recovered when its remaining amount is greater than zero; the reset time is informational. The question must be a single line of at most 4,000 characters. Additional arguments are split on spaces; quoted arguments containing spaces are not supported.

## Design

- `magpie sessions --json --limit 1000` supplies each session's agent, title, working directory, resume command, and available handover targets. The plugin uses these to list sessions and preview commands.
- `magpie quota --json` supplies subscription quotas and window status. The plugin displays these as conditions and checks them while waiting.
- For the original agent, the plugin uses the session's resume command. For another agent, it uses an existing handover command when available; otherwise, it calls Magpie's session handover API to create a new session. It inserts additional arguments according to the selected agent's command format and appends the question.
- The plugin keeps timers in the Magpie host process and saves plans to `~/.config/magpie/schedule-resume/jobs.json`. When conditions are met, it opens Terminal on macOS or starts a background shell on other systems. A completed plan means the command was started, not that the agent's task finished.

Keep the Magpie host running for plans to execute. After a host restart, plans still waiting for their scheduled time are scheduled again. Plans that were waiting for quota or executing at restart are marked as failed and are not run again automatically.

## License

[MIT](LICENSE)

---

# 计划恢复

[English](#magpie-schedule-resume) | [中文](#计划恢复)

Magpie 页面插件：为已有智能体会话安排恢复时间，或等待订阅额度恢复，再恢复原会话或交由其他智能体接管。

## 安装

需要 Magpie 0.1.1340 或更高版本，以及可在本机运行的目标智能体命令。将本仓库下载到本机后，在仓库目录执行：

```sh
magpie plugin add "$(pwd)"
magpie plugin on magpie-schedule-resume
```

在 Magpie 中打开「计划恢复」。插件默认使用本机端口 `3488`，可通过插件选项 `port` 修改。

## 使用

1. 在左侧选择智能体和会话，可按标题搜索。
2. 勾选「定时执行」或「等待额度」，至少选择一项。定时支持倒计时或指定时刻；额度可选择多个窗口，并指定全部恢复或任一恢复。
3. 在「接管Agent」选择原智能体或其他可用智能体。可填写 Agent 附加参数与本次问题，检查命令预览后点击「排入计划」。
4. 在右侧查看计划状态。等待时刻或额度的计划可以编辑或取消。

同时选择定时和额度时，插件先等待指定时刻，再检查额度。额度窗口的剩余量大于零才视为恢复；重置时间仅供参考。本次问题须为单行，最长 4000 字；附加参数按空格分词，不支持包含空格的引号参数。

## 设计思路

- 通过 `magpie sessions --json --limit 1000` 获取会话的智能体、标题、工作目录、恢复命令及可接管目标，用于列出会话和生成命令预览。
- 通过 `magpie quota --json` 获取订阅额度及窗口状态，用于展示可选条件，并在等待期间检查额度。
- 原智能体沿用会话的恢复命令；其他智能体优先使用已有接管命令，否则调用 Magpie 的会话接管接口创建新会话。插件按所选智能体的命令格式插入附加参数，并附上本次问题。
- 插件在 Magpie 宿主进程中计时，将计划保存至 `~/.config/magpie/schedule-resume/jobs.json`。条件满足后，macOS 打开 Terminal 执行命令，其他系统启动后台 shell。计划显示完成只表示命令已启动，不代表智能体任务已完成。

执行计划时须保持 Magpie 宿主运行。宿主重启后，尚未到时的计划会重新计时；重启时正在等待额度或执行的计划会标记为失败，不会自动再次执行。

## 许可

[MIT](LICENSE)
