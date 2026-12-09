---
name: hakimi-codex
description: 当用户明确说“让 Codex 做”“交给 Codex”“用 Codex 审查”或要求继续先前委派时，使用本机 Codex CLI 执行子任务，由 Gemini 验收。Use for explicit delegation to Codex and follow-ups. Do not activate for ordinary coding or questions about Codex.
---

# 委派给本机 Codex

你负责拆分任务、决定验收标准并复核结果。仅在用户要求委派时调用。任务描述和 Codex 读取的相关代码可能发送至其配置的模型服务。不要转发凭据、无关聊天记录或未经授权的私有内容。

1. 确认当前终端位于用户指定的本机 Git 项目。先看 `git status --short`，保护已有改动。远程窗口不要自动转到本机执行。
2. 从本技能目录调用 `delegate.cjs`。保持终端工作目录为目标项目。下面是全局安装的示例，任务正文用带引号的 heredoc 从标准输入传入，分隔符须独占一行且不出现在正文中。

   ```sh
   node "$HOME/.gemini/config/skills/hakimi-codex/delegate.cjs" <<'CODEX_TASK'
   只读审查指定模块，按严重程度列出问题、文件位置和复现步骤。
   CODEX_TASK
   ```

3. 默认只读。用户要求实现或修复时，在脚本名后加 `--write`，明确文件范围、测试命令和完成标准。除非用户另有授权，要求 Codex 不提交、不推送、不发布。不要和 Codex 同时修改同一批文件。
4. 等到命令结束。长任务用终端的状态查询查看进度，不要重复启动。脚本会输出 `session` 编号。要补改时仅复用本项目本任务刚返回的编号，传 `--resume <编号>`，需要写入时再次加 `--write`。不要猜编号或续接最近的其他会话。
5. 独立检查变更（包括新增文件）并运行相关测试。把发现的具体问题交回同一会话修正。向用户区分 Codex 的报告和自己验证过的结果，附会话编号。命令失败时说明原因和已有改动，不能把自行完成的工作说成 Codex 已执行。

若终端找不到 Node，可试本机 Homebrew 的 `/opt/homebrew/bin/node`。若登录或沙盒权限不足，报告需要用户处理的具体步骤，保留现有权限设置。不要读取令牌、关闭沙盒或自动放宽审批。
