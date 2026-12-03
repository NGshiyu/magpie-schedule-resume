<div align="center">

<img src="page/icon.svg" alt="Schedule Resume icon" width="112" height="112">

# magpie-schedule-resume

Resume an agent session later, or wait until quota is available.

**[English](#installation)** · **[简体中文](#计划恢复)**

</div>

## Installation

Requires Magpie 0.1.1340 or later and the agent you want to use installed on your computer. Run these commands from this repository's directory:

```sh
magpie plugin add "$(pwd)"
magpie plugin on magpie-schedule-resume
```

Open **Schedule resume** in Magpie's plugins.

## Schedule a session

1. Select a session on the left.
2. Choose a countdown, a specific time, or **Wait for quota**. If you enable both time and quota, the plan waits for the time first, then checks quota.
3. Keep the original agent or choose another available agent to take over. Optionally enter a question to send when it starts.
4. Review the plan and click **Schedule**. It appears on the right while saving; wait for confirmation before closing the page.

Select a pending plan to edit or cancel it. Click a session or plan, then use ↑ / ↓ to select nearby items. Deleting a plan does not delete its source session or stop an agent that has already started.

**Extra arguments** are optional command-line options for the selected agent. For Codex, for example, `-c model_reasoning_effort=low` sets reasoning effort. Uppercase `-C` sets the working directory instead.

## Waiting for quota

Select the quota windows you want to check, then choose:

- **All (AND):** wait until every selected window has quota left.
- **Any (OR):** start as soon as one selected window has quota left.

For example, if the five-hour window is empty but the weekly window has quota left, AND keeps waiting; OR allows the plan to start. Checks run about every 20 seconds. Unreadable quota does not count as available, and the plugin does not reserve quota or switch the agent's account for you.

## Things to know

- Keep Magpie running and your computer awake. On macOS, the agent opens in Terminal. “Terminal opened” means it was launched, not that it finished the task.
- After restarting Magpie, plans waiting for a time or quota continue waiting. If a plan was already launching, it is marked failed to avoid launching it twice; check the terminal before scheduling it again.
- If saving fails, use **Retry save**. If a saved plan remains **Waiting for activation**, use **Activate plan**. After a connection error, check the list before creating another plan.
- After Magpie restarts, an old page may reload automatically. Unsaved edits will be lost.

Plans are stored locally in `~/.config/magpie/schedule-resume/jobs.json`.

## Acknowledgments

- [Kubai087](https://x.com/Kubai087): interface icons.
- [yetone](https://x.com/yetone) and [Magpie](https://x.com/magpie_router): session management, quota queries, and agent handover.

## License

[MIT](LICENSE)

---

<div align="center">

# 计划恢复

让 Agent 会话到点继续，或等额度恢复后再运行。

**[English](#installation)** · **[简体中文](#计划恢复)**

</div>

## 安装

需要 Magpie 0.1.1340 或更新版本，并在电脑上装好要使用的 Agent。在本仓库目录运行：

```sh
magpie plugin add "$(pwd)"
magpie plugin on magpie-schedule-resume
```

然后在 Magpie 的插件中打开 **「计划恢复」**。

## 排一个计划

1. 在左侧选择要继续的会话。
2. 设置倒计时、指定时刻，或勾选 **「等待额度」**。两者同时启用时，先等到指定时间，再检查额度。
3. 继续使用原 Agent，或选择其他可用 Agent 接管。需要它开始后做什么，就填在「本次问题」里；留空则只恢复会话。
4. 核对计划，点击 **「排入计划」**。右侧会先显示保存进度，等确认成功后再关闭页面。

点击待执行计划可以修改或取消。点击任一列表中的条目后，可用 ↑ / ↓ 切换选择。删除计划不会删除原会话，也不会停止已经启动的 Agent。

**「Agent 附加参数」可以留空。** 它用于填写所选 Agent 的命令行选项。例如 Codex 的 `-c model_reasoning_effort=low` 用来设置推理强度；注意大写 `-C` 是指定工作目录。

## 等待额度怎么选

勾选要检查的额度窗口，再选一种方式：

- **全部恢复（AND）**：所选窗口都有剩余额度，才开始。
- **任一恢复（OR）**：只要一个所选窗口有剩余额度，就开始。

例如，五小时额度用完了，但周额度还有剩余：选 AND 会继续等，选 OR 就允许启动。插件约每 20 秒检查一次；读取失败不算恢复，也不会替你预留额度或切换 Agent 的登录账户。

## 使用时留意

- 保持 Magpie 运行，电脑不要休眠。macOS 会在 Terminal 中打开 Agent。「已打开终端」只表示启动了，不代表任务已经做完。
- 重启 Magpie 后，等待时间或额度的计划会继续等待。如果重启时正在启动 Agent，计划会标为失败，避免重复打开；重新排入前，先检查终端是否已启动。
- 保存失败可点「重试保存」；一直显示「等待启用」可点「启用计划」。连接出错后，先查看列表，避免另建重复计划。
- Magpie 重启后，旧页面可能自动刷新，未保存的修改会丢失。

计划保存在本机的 `~/.config/magpie/schedule-resume/jobs.json`。

## 致谢

- [Kubai087](https://x.com/Kubai087)：提供界面图标。
- [yetone](https://x.com/yetone) 与 [Magpie](https://x.com/magpie_router)：提供会话管理、额度查询与 Agent 接管能力。

## 许可

[MIT](LICENSE)
