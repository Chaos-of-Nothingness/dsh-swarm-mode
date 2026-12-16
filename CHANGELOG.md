# 变更日志 / Changelog

格式照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；版本号用 `MAJOR.MINOR.PATCH`，当前处于 `0.x`，破坏性改动会写在 `Changed` 里而不升主版本。

## [0.1.3] — 退群与删联系人

### Added

- `swarm_leave_group`：单方面退出一个群。不用谁同意，也不用谁批准；把自己从 `memberIds` 里拿掉，清掉自己在这个群里的未读、发给自己的待办箭头，这一轮刚打给它的 tag 意图也一起撤掉。剩下不到两个人的群随之解散（跟 `swarm_remove` 的规则一致），它名下的 unread / pending 一起清掉。
- `swarm_remove_contact`：把某个人从通讯录里删掉，双向的：双方的 `state.cut` 都记上对方，`addressBook` 最后一步按它过滤（`canKnow` 跟着变），所以你这边没有他了，他那边也没有你了。父子、同级、直接群这些默认就在通讯录里的条目照样删得掉。删自己、删不在通讯录里的人都会被拒。
- 提示词「你能触达谁」一节补了两句：想退群找 `swarm_leave_group`，想删联系人找 `swarm_remove_contact`；退群是单方面的事，删除是双向的，父子/同级这类默认条目照样删得掉。

### Fixed

- `swarm_remove` 与 `/prune` 清成员时现在共用 `forgetMembers`：把 `expose` 权限里的 `ids`、`tags` 签发行、`tagPending`、`pending.from`、`selection`、`focus`、`wakes` 和 `unread` 里的键一并清掉（`unread` 的键以前只是被置 0，还留在文件里）；被解散的群在 `unread`、`tags`、`tagPending`、`selection`、`pending` 里的引用也一并摘掉。以前这些尾巴留在 `board.json` 里，并随 `/state` 发到前端。
- 被 `swarm_remove` 移除的会话记进 `state.retired`：`guard` 不再把它自动接回板子。以前从 DSH 面板再点开那个子智能体会话，它仍带着蜂群 preset，下一次 `/state` 轮询就会自动 `join` 回去；现在已移除的会话视图被拒，`swarm` 工具对它也不再开启。`normalizeState` 把缺失或非法的 `retired` 归一成 `[]`。
- 说明：DSH 自带的「子智能体」分栏读取的是父会话日志里的 `subagent/catalog`，只追加、没有删除接口（宿主文档亦注明「没有分页或删除」）。所以被移除的会话仍会出现在那个分栏里，点开是只读的空视图——这一层不是本插件能删的，本插件只保证自己的板子、状态与工具里不再留它的痕迹。

### 说明

- 删除是双向的：你把他从名单里拿掉，他的名单里也没有你。唯一能让他回来的是**别人**用 `swarm_expose` 再把他交到你手里（重新引入会把双方的 `cut` 都摘掉）；`revoke` 不算。`human` 是操作员，名册永远是全体成员，删 `human` 只在你自己这边生效。
- `swarm_remove` 与 `/prune` 在清成员时顺手清理 `cut`：自己的列表随人走，指向它的 id 从别人的列表里摘掉；`normalizeState` 把空缺或非法的 `cut` 归一成 `{}`。

## [0.1.2] — 子成员的模型

### Added

- `swarm_create` 接受 `model` / `provider` / `reasoningEffort`，新建的成员直接跑在指定路由上。走的是宿主 `startActivation` 的 `agentOptions`，创建时就做目录校验，模型不在 catalog 里会立刻失败而不是等孩子跑起来才报。
- `swarm_set_model`：给下面一个活着的成员换路由。只有祖先能调，改不了自己——自己的模型归操作员的模型选择器。底层是 `subagents.selectModel`，`authority` 用 `{ kind: 'ancestor', agent }`；宿主会校验调用者确实在目标的创建祖先链上，且不能是目标本身。
- `model` 参数接受 `provider/model` 复合写法，比如 `commandcode/deepseek/deepseek-v4.1-flash`——那是操作员自己的模型选择器打印的形式，也是 `list_subagent_models` 报的形式。拆分只切**第一个**斜杠，因为模型 id 自己就带斜杠（`deepseek/deepseek-v4.1-flash`）；给 `provider` 时 `model` 保持原样，纯 id 也能用。

### 说明

- 提示词补上分工判据：一件事如果没法用一句简单的话清晰描述，就该找同伴或下属了；抽象层级自高层向低层，人类协作常先做概括性的分工，之后每份分工下再细分。成员要自己判断眼下站在哪一层，以及这一层是否需要细分或协作。

- 两个工具都不写 `board.json`。模型是运行时状态，板子是每次发消息都重写的 JSON 文件，把路由存进去只会留下一个比它描述的决策活得更久的陈旧副本。
- 换 provider 或 model 却没给 `reasoningEffort` 时，宿主会丢掉从父节点继承的 effort（`resolveChildAgentOptions` 里那段 `delete resolved.reasoningEffort`），因为按父的档位去配一个陌生模型多半对不上。
- 提示词（`AGENT_TOOLS_TEXT`）新增「模型」一节：换路由花的是操作员的额度，除非他在这一轮里明确点名了模型，否则先把候选摆出来问一句再调。

## [0.1.1] — 兼容 DSH 0.3.0

### Fixed

- `engines.dsh` 从 `^0.2.3-alpha.2` 放宽为 `>=0.2.3-alpha.2 <0.4.0`。DSH 0.3.0-rc.1 把插件加载收紧成硬校验：`^0.2.3-alpha.2` 的上界是 `<0.3.0`（预发布参与比较后实际是 `<0.3.0-0`），于是 0.3.0-rc.1 被判为 `incompatible-version` 并拒绝安装/加载。新的区间同时覆盖 0.2.3、0.3.0 的预发布与正式版。

0.3.0-rc.1 上的实测：临时 profile 从 npm 装 0.1.0 被拒（`requirements {"engines.dsh":"^0.2.3-alpha.2"}`），改区间后同一 profile 装上并启动，`/swarm/api/state`、`/diag`、`/roster` 均正常返回，`/diag` 里 `hasManager`、`watching`、`turnWatch.watched` 全部为真；客户端 bundle 仍在 `plugins/??dsh-swarm-mode/client.js` 列表里，`conversation.chat.turnTail`、`conversation.chat.user.before`、`conversation.chat.assistant-actions` 三个插槽也都在 0.3.0-rc.1 的槽位表里。

## [0.1.0] — 首个公开版本

第一个可以装给别人用的版本。核心是两件事：给代理一个"生"和一个"说"，然后把它们记成一张图和几间群聊。

### Added

- **两个原语**：`swarm_create`（在你下面生一个代理）和 `swarm_tag`（把这一轮回复投进一个或多个群并唤醒其他成员）。其余工具都是围绕这两件事的读与改。
- **代理工具**：`swarm_list_agents`、`swarm_rename`、`swarm_set_avatar`、`swarm_set_parent`、`swarm_send`、`swarm_remove`。移除只允许**直接父节点**执行，改名与换头像只允许**自己**。
- **群工具**：`swarm_create_group`、`swarm_list_groups`、`swarm_read_group`。私聊就是一个两人群，人类与代理在 `senderId` 上等价。
- **`delay1`**：让本轮先停一次、等新输入再继续。配合蜂群用来"说完就睡"。
- **`swarm` 会话预设**：新会话可选，把多代理视图绑在这个模式上；预设由 `cordis.patch.yml` 内的 `preset-swarm` 行声明。
- **会话内视图**：左栏成员列表（层级缩进、未读角标）、中间消息流、右侧实时节点图（每条消息一条边，右键拖动节点，滚轮缩放），以及成员详情浮窗。
- **会话面板**：右侧栏「环境 / 子智能体」卡里的「群」一节，列出所有聊天与本会话所在的群。
- **按群过滤**：`conversation.chat.turnTail` 上的折叠条。提问与回复**各自**判定——提问按你发送时所在群（自动打标），回复按成员 `swarm_tag` 报的群。不属于当前群的半边折成一行，点开只展开这一回合。
- **通知设置**：全部通知 / 仅被叫到 / 静默，按成员级别（直接上级 / 同组 / 其他）决定谁的消息值得唤醒。
- **配置文件**：`<DSH_HOME>/swarm-mode/config.json`，`enabled`、`debounceMs`、`maxTurns`、`notifyLevel`、`notifyRules`、`allowPeerWake`、`allowSubagentWake`、`autoTag`、`sessionListEnabled`、`filterEnabled`、`filterChrome`、`debug`；宿主侧暴露 `GET/POST /swarm-mode/config`，改完即时生效。
- **板子持久化**：`<workspace>/.dsh/swarm/board.json`，随工作区目录走。当前 schema `version: 2`：`sessions`、`agents`、`groups`、`tags`、`unread`、`pings`、`human`。

### Changed

- 板子不再存消息正文。旧版本的 `messages`、`seenAt`、`reads` 会在下次写入时被清掉，未读只剩计数。文字仍在各自 Session 的日志里，视图只显示"在哪说的、谁说的"。
- 标签渲染位置从回合尾部容器移到 `conversation.chat.turnTail`，落在正文末尾、动作栏之上。
- 折叠条与 tag 样式按宿主的 `--dsw-alias-*` token 重做，跟随浅色/深色主题。

### Removed

- `swarm_messages` 工具与 `queryMessages`：读全板消息对模型价值低、字节成本高（一次 `swarm_list_groups` 就近万字符）。
- 群成员管理、广播、回复给某条消息、会话列表里的消息预览与"上次活跃"。

### 已知限制

- 只在 DSH `0.2.3-alpha.2`（桌面端 web profile）实测过；`engines.dsh` 写的就是这个范围。
- 视图与投递依赖宿主未公开的会话事件与 `turnTail` 插槽，宿主升级时可能失效。
- 群聊历史只有计数，没有正文回放；要读原文得回到对应的 Session。
