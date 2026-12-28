# 工业化开发模式

这是一个面向 DeepSeek Harness 0.4.x 的开发流程插件。它不替代模型，也不保证模型每次生成相同代码；它把开发过程拆成“需求契约—用户批准—边界门禁”。

## 使用流程

会话输入栏右侧会显示一个锤子图标按钮，用颜色区分当前会话的工业化模式：红色表示“强制”，蓝色表示“建议”，灰色表示“关闭”。内部状态值分别是 `enforced`、`advisory`、`off`。

1. 点击锤子图标，选择本会话的工业化模式。
2. 向 Agent 描述开发需求。
3. Agent 用 `read`、`glob`、`grep` 等只读工具检查项目，并调用 `industrial_contract(action="propose", ...)` 生成契约草稿。该调用只保存并返回契约文本，**不会弹出确认框**；契约未批准前，shell/终端和写文件工具都会被门禁拦截。
4. Agent 先在普通助手消息中**完整输出契约**：标题“工业化开发契约”，以及版本、模式、工作区、`goal`、`allowedPaths`、`forbiddenPaths`、`acceptanceCriteria`、`assumptions`、`risks` 和当前状态。
5. 契约在会话中可见后，Agent 再调用 `industrial_contract(action="request_approval")`。**强制**模式下，输入区随后显示与 CUA 确认同类的原生确认卡片（`userQuestions` 的 `approval` 意图）；卡片内可再次滚动查看完整契约。
6. 边界无误时点击「允许一次」，否则点击「拒绝」。允许只批准当前显示的这个契约版本，不会自动批准下一份契约；旧的聊天批准口令不再有效。如需撤销已有批准，仍可发送 `撤销工业化契约`。
7. 强制模式批准后，Agent 才能在允许范围内调用受管控的写工具：`apply_patch`、`edit`、`write`、`str_replace_editor`（仅拦截写子命令，`view` 放行）、`pwsh`、`bash`、`terminal_send`、`cua_run_code`。**建议**模式输出契约但不发起审批；**关闭**模式不启用写入门禁。
8. 插件按“先 `forbiddenPaths`（禁止路径优先）、再 `allowedPaths`（允许路径白名单）”校验所有目标路径：
   - 解析 `apply_patch` 补丁文本中的增/改/删/移动路径（含源路径与目标路径）；
   - 将绝对路径与相对路径统一归一化到当前会话工作区，并消除 `..` 路径穿越；
   - Shell 类命令允许在工作区根目录运行构建/测试命令，同时拦截越界 `cwd` 以及命令中显式指向禁止或越界文件的重定向/写删移目标。

## 设计边界

- 契约由 Agent 提议，最终批准权属于用户。每次重提都会生成新版本并撤回旧确认卡片，旧卡片的决定不影响新版本。同一会话在新版本批准前仍拦截写入。
- 先输出契约、后请求授权：`request_approval` 会检查提案之后是否有助手消息在会话中完整包含当前版本契约（标题、目标及全部路径/验收标准/假设/风险），否则拒绝弹出卡片；旧版本的输出不能用于批准新版本。`propose` 与 `request_approval` 不得放在同一条助手消息里。
- 同一版本的确认一旦拒绝、取消或撤销，不会自动重新弹窗；需要重新确认时必须重新提出新版本并先输出新版本契约。
- 强制模式下，没有契约、没有批准或没有允许路径时，写操作默认拒绝。拒绝、取消或没有交互界面时都不放行。
- 确认卡片走 DSH 的 `userQuestions` 问答通道（与 CUA 的应用确认一致），不依赖会话的沙箱审批策略。因此默认 `danger-full-access` 预设（`approval: never`）下仍会弹出卡片；插件也不会更改宿主的审批设置。若当前没有已连接的交互界面，审批按不可用处理并继续拦截写入。
- 会话模式与契约状态持久化到本地 `~/.dsh/storages/industrial-development-mode.json`，重启或重建 Agent 后可恢复。
- 当前版本只做工具调用前门禁，不读取 Git diff，也不自动运行编译和测试。
- Shell 命令路径分析采用保守启发式，无法完全穷举复杂脚本、动态变量展开或编译工具内部写入。
- 当前版本不自动创建 worktree；可以与 DSH 的 worktree 能力组合，但尚未把 worktree 生命周期绑定到契约状态。

## 示例契约

```json
{
  "action": "propose",
  "contract": {
    "goal": "为协议队列增加可取消任务能力",
    "allowedPaths": [
      "PIEBDConnect/src/main/java/com/pienavi/bdprotocol/queue/**",
      "PIEBDConnect/src/test/**"
    ],
    "forbiddenPaths": [
      "build.gradle",
      "settings.gradle",
      "PIEBDConnect/src/main/java/com/pienavi/bdprotocol/connect/**"
    ],
    "acceptanceCriteria": [
      "取消后不发送指令",
      "未取消任务保持原有行为",
      "不新增第三方依赖"
    ],
    "assumptions": [],
    "risks": [
      "并发取消语义需要明确"
    ]
  }
}
```

## 验证方式

- 在插件源码目录执行 `node --test test/index.test.js`，验证顺序门禁（未输出契约不出卡、旧版本输出不复用）、问答确认结果、重提和取消、模式切换、会话恢复以及路径门禁。测试模拟 `userQuestions` 服务，不会实际弹卡片。
- DSH 重新加载新版插件后，在任意新会话（包括默认的 `approval: never` 会话）保留「强制」模式，让 Agent 提出契约但不执行写入：确认会话里先出现完整契约文本，随后才出现确认卡片；检查完整内容能否滚动查看，并分别验证点击「允许一次」和「拒绝」后的写入行为。测试允许时，也要确认禁止路径仍被拦截。若浏览器端未加载新的客户端模块，卡片会回退为通用问答表单；旧 Host 未重新加载源码前，界面仍可能沿用旧流程。
