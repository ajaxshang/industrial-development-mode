# 工业化开发模式

这是一个面向 DeepSeek Harness 0.4.x 的开发流程插件，并提供可复用的基准库与 Codex 适配层。它不替代模型，也不保证模型每次生成相同代码；它把开发过程拆成“需求契约—用户批准—边界门禁”。

## v0.1.4 更新说明

- Harness 强制模式下，可识别的独立 App 和组件打包、构建清理、测试和产物交付命令无需契约。若需修改源码、版本号、配置或脚本，仍须先获得批准。
- 契约确认改用宿主原生单选问答，可选「拒绝」「修改契约」「允许一次」。也可以直接填写修改意见；修改意见不代表授权。

## v0.1.3 更新说明

- 从关闭切回强制或建议模式时，恢复当前会话的契约工具。插件重载时清理旧的隐藏限制并撤回待确认的卡片。
- 自动确认卡只由本回合完整展示的契约触发。普通说明和标题预览不再触发重显。
- 契约标题「◆ 工业化开发契约 ◆」和结尾「◆ 结束 ◆」统一居中。升级前尚未批准的契约需按新版格式重新展示。

## 三层结构

- `packages/core/`：无宿主依赖的基准库，负责路径归一化、glob 匹配、补丁/命令写入目标识别和契约门禁判定。
- `adapters/harness/index.js` + `adapters/harness/client.js`：DeepSeek Harness 适配层，提供 `industrial_contract`、Host guard、会话持久化、Web API、模式菜单和契约标题。确认使用宿主原生单选问答，插件不接管输入区。
- `adapters/codex/`：OpenAI Codex 适配层，提供 `.codex-plugin/plugin.json`、Skill 和 `PreToolUse` hook。它复用基准库，但使用 Codex 的 hook/Skill 机制，不伪造 Harness 原生确认卡片。

Harness 包通过 `./core` 导出共享库；Codex 插件目录按仓库内相对路径调用 `packages/core/`，便于在同一仓库中开发和测试。需要独立发布 Codex 插件时，应把 `packages/core/` 一并打包或替换为已发布的核心包。

## 使用流程

会话输入栏右侧会显示一个锤子图标按钮，用颜色区分当前会话的工业化模式：红色表示“强制”，蓝色表示“建议”，灰色表示“关闭”。内部状态值分别是 `enforced`、`advisory`、`off`。

| 模式 | 何时用契约 | 是否审批或拦截 |
| --- | --- | --- |
| 强制 | 可识别的纯构建交付免契约；修改项目文件或执行其他受管控操作前先输出契约 | 当前版本获批才能调用受管控的写工具，禁止路径始终优先 |
| 建议 | 仅在实际新增、修改、删除项目代码、脚本或自动化测试前提示契约 | 不弹审批卡、不拦写 |
| 关闭 | 当前会话不提供契约工具，也不再注入工业化提示 | 不弹审批卡、不启用插件门禁；保留锤子菜单供重新开启 |

例如，聊天、只读检查或代码审查、日常文档维护、仅暂存／提交／推送已有改动，都不会触发建议模式下的契约。若任务是“修复代码再推送”，在修代码前提示契约，推送时不重复提示。建议模式由模型按任务实质判断，不是强制的写入分类规则。

### 强制模式：只打包，不改项目

“打一个 Release 包”或“把地图组件打成 HAR”可以直接执行。若打包失败，先只读分析；修源码、改版本号、工程配置或脚本之前再申请契约。已有批准时仍检查原契约的路径边界。此规则只用于 Harness，不改变 Codex。

在工作区内用 `pwsh` 或 `bash`，每次一条完整命令。子工程用工具的 `workdir`，不要拼接 `cd`、重定向或其他操作。以下是可直接执行的示例：

| 操作 | 示例 |
| --- | --- |
| Android APK、AAB、AAR | `.\gradlew.bat clean :app:assembleRelease`、`./gradlew :app:bundleRelease`、`./gradlew :map:bundleReleaseAar` |
| 鸿蒙 APP、HAP、HAR、HSP | `./hvigorw assembleApp`、`./hvigorw assembleHap`、`./hvigorw --mode module -p module=map@default assembleHar`、`./hvigorw assembleHsp` |
| iOS 构建、归档、导出 | `xcodebuild -scheme Demo archive -archivePath build/Demo.xcarchive`、`xcodebuild -exportArchive -archivePath build/Demo.xcarchive -exportPath dist/ios -exportOptionsPlist ExportOptions.plist` |
| 已有构建入口、测试 | `npm run build`、`pnpm run build:release`、`./gradlew test`、`node --test` |
| 复制、压缩产物 | `cp map/build/outputs/aar/map.aar dist/map.aar`、`Compress-Archive -Path build/app.apk -DestinationPath dist/app.zip`、`zip artifacts/map.zip build/map.har` |

交付命令只识别构建目录内的明确产物文件（APK、AAB、AAR、APP、HAP、HAR、HSP、IPA、ZIP），输出需指定 `build/`、`dist/`、`out/`、`release/` 或 `artifacts/` 下的相对文件名。复制保留扩展名，压缩输出 ZIP。请使用已存在的目标目录。

只使用可信的已有任务：插件检查命令形式，不审计项目脚本内部行为。未识别的参数、带空格的命令参数、动态变量、通配符、任意脚本、交互终端、工作区外路径及混合写入不享受豁免。如 `npm run build` 实际还会改版本号，也应先申请契约。

### 强制模式：修改项目

1. 点击锤子图标，选择本会话的工业化模式。
2. 向 Agent 描述开发需求。
3. Agent 用 `read`、`glob`、`grep` 等只读工具检查项目，并调用 `industrial_contract(action="propose", ...)` 生成契约草稿。该调用只保存并返回契约文本，**不会弹出确认框**；契约未批准前，除上述纯构建交付命令外，shell/终端和写文件工具仍会被门禁拦截。
4. Agent 先在普通助手正文中复制工具返回的完整 `contractText`，包括开头的标题块、版本、模式、工作区、`goal`、`allowedPaths`、`forbiddenPaths`、`acceptanceCriteria`、`assumptions`、`risks`、当前状态和末尾的结束块。Web 将「◆ 工业化开发契约 ◆」和「◆ 结束 ◆」以相同样式居中显示。请保留首尾两个 `industrial-contract-title` 围栏，勿改写、省略字段或把整份契约放入代码块。
5. 契约完整显示后，Agent 可调用 `industrial_contract(action="request_approval")` 请求确认，否则插件会在回合结束前自动询问。问题只标明版本，不重复条款。请先回看上方正文。
6. 选择一项并提交：
   - **拒绝**：不授权，不自动重试。跳过或取消也不会授权。
   - **修改契约**：让 Agent 先询问要改哪些条款。也可以直接在自定义回答中写修改意见。意见不算批准，修订后须重新展示并确认新版本。
   - **允许一次**：仅批准当前版本，Agent 可在本回合继续执行。撤回用 `撤销工业化契约`。
7. 强制模式批准后，Agent 才能在允许范围内调用受管控的写工具：`apply_patch`、`edit`、`write`、`str_replace_editor`（仅拦截写子命令，`view` 放行）、`pwsh`、`bash`、`terminal_send`、`cua_run_code`。
8. 插件按“先 `forbiddenPaths`（禁止路径优先）、再 `allowedPaths`（允许路径白名单）”校验所有目标路径：
   - 解析 `apply_patch` 补丁文本中的增/改/删/移动路径（含源路径与目标路径）；
   - 将绝对路径与相对路径统一归一化到当前会话工作区，并消除 `..` 路径穿越；
   - Shell 类命令允许在工作区根目录运行构建/测试命令，同时拦截越界 `cwd` 以及命令中显式指向禁止或越界文件的重定向/写删移目标。

## 设计边界

- 契约由 Agent 提议，最终批准权属于用户。每次重提都会生成新版本并撤回旧问题，旧答复不影响新版本。同一会话在新版本批准前仍拦截写入。
- 先输出契约、后请求授权：自动询问、显式请求和手动文本批准共用校验，只认提案之后已提交、仍在会话中的普通助手正文。当前版本、模式、审批状态和全部契约字段都要匹配；推理块、工具参数、旧版本、截断或缺项的内容不能用于审批。正文条款兼容常见的 Markdown 列表、加粗和路径引号，但须保留开头的标题块与独立的结束标记；不同的允许／禁止路径、通配符或改写的契约不会被当作等价。
- 自动询问只检查本回合最后一条可见助手消息。新回合没有助手正文时，不会复用上回合的契约。显式请求审批和手动批准仍可跨回合确认最近展示的当前版本，但不能跳过后续普通回复去找旧契约。
- 仅有标题的预览或普通说明不会要求重显。标题下出现「版本和模式」或「目标和允许／禁止修改范围」才视为正在展示契约。若当前版本的展示不完整，插件最多要求原样重显一次，校验通过前不会询问。显式请求审批时若展示未通过，工具会返回 `contractText` 供助手原样重显；`propose` 与 `request_approval` 不得放在同一条助手消息里。
- 旧版单行「结束」或三行结束框不能通过新版校验。若升级时仍有待确认的草稿，请按新版工具返回的全文重新展示。
- 同一版本被拒绝、取消或撤销后，插件不会自动重新弹窗；用户明确输入「批准工业化契约」可批准当前已输出契约，历史批准消息不会重复生效；需要新的确认时仍可重新提出新版本。
- 强制模式下，没有契约、没有批准或没有允许路径时，受管控的写操作默认拒绝。拒绝、取消或没有交互界面时都不放行。
- 使用 DSH 的 `userQuestions.ask` 普通单选，不指定 `approval` 意图，不设置超时或转为稍后回答。问答不依赖会话的沙箱审批策略，也不改变宿主设置。问答不可用时继续拦截写入。
- 会话模式与契约状态持久化到本地 `~/.dsh/storages/industrial-development-mode.json`，重启或重建 Agent 后可恢复。
- 切到**关闭**时，撤回正在等待的确认，清除当前活动契约及批准，不删除任何历史聊天。切换作用于当前会话和后续模型步骤，不修改其他会话或 DSH 宿主权限；切回**强制**时需要重新提出并批准契约。
- 从关闭切回强制或建议时，插件按会话 ID 解除自己对契约工具的隐藏，不依赖当时能否查到活动会话。插件卸载时也会释放这些限制，避免重载后旧限制仍然生效。其他插件或宿主的限制不受影响。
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

- 在插件源码目录执行 `node --test tests/harness/index.test.js tests/core/core.test.js tests/codex/codex-hook.test.js`，验证 Harness 审批状态机、核心路径门禁和 Codex hook 协议。测试模拟 `userQuestions` 服务，不会实际弹卡片。
- DSH 重新加载新版插件后，分别用纯聊天、只读检查、只推送已有改动、实际修改代码和“修改代码再推送”验证建议模式的触发范围。再切到关闭，确认下一步不见契约工具或新增提示，没有卡片或插件门禁，并能通过原锤子切回；同时确认其他会话仍保持原模式。
- 重载后，在隔离测试会话（含 `approval: never`）用超过一屏的契约分别验证自动和显式确认。检查桌面与窄窗下单选出现后仍能上下滚动读到「◆ 工业化开发契约 ◆」和「◆ 结束 ◆」，问答不重复条款，未选允许时按回车不能授权。分别验证拒绝停止、修改追问、直接输入意见、批准续跑和禁止路径门禁。
- 在强制模式另测一次：故意改写或漏掉当前契约的一项，确认回合最多发起一次重显。只有完整正文出现后才询问；只有推理块或只有旧版本时不发起确认。
