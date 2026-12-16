# 蜂群模式 / Swarm mode

[English](README.md) · **中文**

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

照搬 [swarm-ide](https://github.com/chmod777john/swarm-ide) 的多代理 IM：把「创造」与「发消息」两个原语接到 DSH 的 Agent 上，外面套一层微信式的三栏界面。

![蜂群面板：左边三栏对话，右边是 agent 关系图，群切换器展开着](assets/board.webp)

## 安装

```bash
# 从 npm 装进某个 profile（web 是桌面端用的那个）
dsh plugin --profile web add dsh-swarm-mode

# 或者直接从仓库装
dsh plugin --profile web add github:<你的账号>/dsh-swarm-mode
```

装完在 DSH 的插件页确认 `swarm-mode` 已启用，然后**新开一个会话**并在预设里选「蜂群模式」——视图与工具只在蜂群会话里出现。

需要 DSH `^0.2.3-alpha.2`。装的时候 pnpm 会提示缺 `react`、`@deepseek-ai/*` 等 peer 依赖，这是正常的：profile 目录不装这些，运行时由宿主提供。

不装了想卸载：`dsh plugin --profile web remove dsh-swarm-mode`。板子文件留在工作区的 `.dsh/swarm/board.json`，要清干净得自己删。

## 架构

只有两个原语：

- `swarm_create` —— 在你下面生一个新代理，给它角色和起步指引；
- `swarm_tag` —— 把这一轮的回复投进一个或多个群，并唤醒群里其他成员。

其余全是这两件事的记录：成员、群、消息。**私聊就是一个两人群**，人类和代理在 `senderId` 上完全等价，所以「谁都能找谁说话」不需要额外机制。

一张板子一个工作区一个文件：`<workspace>/.dsh/swarm/board.json`，跟着目录走。只有名册上的会话能打开这张图：

| 表 | 字段 | 说明 |
| --- | --- | --- |
| `agents` | `id`、`role`、`parentId`、`createdAt` | 图上的人 |
| `groups` | `id`、`name`、`named`、`memberIds`、`createdAt` | 几间群聊；私聊是两人群 |
| `tags` | `id`、`turnId`、`sessionId`、`groups`、`source`、`at` | 哪一回合属于哪些群 |
| `unread` | `[groupId][agentId] = 计数` | 只是计数，不是消息 |
| `pings` | `[agentId] = { at, note }` | 一次叫人，不会被时间清掉 |
| `human` | `id`、`role`、`name` | 你的座位 |

板子**不存消息正文**。文字仍在各自 Session 的日志里，这里只记"在哪说的、谁说的"——所以一张板子能跟着工作区走很久而不膨胀。旧版本写过 `messages`、`seenAt`、`reads`，下次保存时会被清掉。

人类是根，`lead`（会话自己的 agent）是人类生下来的第一个成员，此后每个代理都能再创造下家。

## 没有重写 runner

DSH 的 Agent 本来就有循环，所以一个蜂群成员就是**可续跑的 subagent**：

- 投递给**活着的**成员 → `agent.followup(message)`，排一轮普通回合并唤醒；
- 投递给**睡着的**成员 → `ctx.subagents.sendMessage(root, targetId, …)`，冷恢复后再跑。

两条路径都已实测（热投递和冷唤醒各验证一次，回复都正确落到板上）。

## 界面

只在蜂群会话里出现，注册成会话头部的一个 View（`conversation.view`，`id: swarm`、order 20），所以它出现在「对话 / 轨迹」那一行，点标签就展开，不需要额外按钮：

- **左栏**：会话列表，172px 宽、可收起成 30px 的细条（收起后仍显示未读数）；按成员层级缩进，每条带未读角标；`lead` 与每个代理各成一条线；
- **中栏左侧**：当前会话的消息流（自己的靠右、品牌色气泡；代理的靠左）+ 输入框，`Ctrl/Cmd + Enter` 发送；
- **中栏右侧**：实时节点图——每条消息是一条边（父代理发出的第一条是蓝色虚线，代表「生」），谁跟谁在说话一眼可见；**左键点节点直接切到跟这个成员的对话**；**右键按住才移动节点**（双击回到自动布局），左键在哪儿按住都是平移，滚轮按指针位置缩放；网格、连线、节点、标签同属一个坐标系，缩放时相对大小始终一致；
- **成员详情**：右键点图里的节点，在指针处弹出浮窗（`Esc` 或点外面关闭），看状态、角色、发过几条、最后一次出声、节点 id、所在群；
- **会话面板**：右侧栏那张「环境 / 子智能体」卡里多一节「群」，列出所有聊天与本会话所在的群，每行带最紧急成员的状态点与未读数。它是整节注入的（`conversation.session.panel.section`）——内建行没有可插入的槽位。

### 节点长什么样

| 状态 | 环 | 环上的东西 | 说明 |
| --- | --- | --- | --- |
| `IDLE` | 绿 | — | 闲着，可投递 |
| `BUSY` | 琥珀 | 顺时针转的四分之一弧（1s 一圈） | 正在跑一轮 |
| `WAITING` | 蓝 | 符号下方三点依次亮（3.6s 一轮） | 这一轮卡在等人：`ask_user_question`、`exit_plan_mode`，或一条含 `sleep` 的命令 |
| `ERROR` | 红 | — | 上一轮以错误结束，直到下一轮开始才清 |
| `SLEEP` | 灰 | — | 没有常驻运行时，需要冷唤醒 |

节点正面是图案而不是首字母（`person`/`crown`/`run`/`search`/`shield`/`pen`/`group`/`bubble`/`task`/`box`/`store`/`doc`），配色取 DSH 自己的语义令牌。右下角**品红小圆点**表示这个成员在找你——点圆点消掉它，点进它的会话也会自动消掉。

配色不用自己的黑：底色取 `--dsw-alias-bg-layer-1`、列与卡片取 `layer-2`/`bg-overlay`、边框取 `border-l1/l2`、品牌色取 `--dsw-alias-brand-primary`，所有透明度变体走 `color-mix`——换主题时整块板子跟着变，不需要改代码。

中栏左右两半之间有一条可拖的分割条（7px，`col-resize`，默认对话 36%、图 64%，范围 18%–80%）。

## 模型侧

蜂群会话的系统提示里多一段（`plugin:swarm-mode` 段，约 1.6k 字，八节）：角色、「两个原语」、「主动协作」、「模型」、「你能触达谁」、「礼仪」、「上下文被压缩之后」、「唤醒别人」。核心两句是「**你的回复不会自动送到别的成员那里，要让这段回复进某个群，在写它之前调用一次 `swarm_tag`**」和「**别对回执再回执**」——前者决定它会不会说话，后者决定两个智能体不会互相确认到下不来。`swarm_tag` 只记意图；回合结束时中间层把这一轮的正文落进那些群，并唤醒群里的其他成员。这段文字**只注入蜂群会话**——非蜂群会话完全看不到，注入与否按会话的 preset 判定。

同时注册十五个工具，全部带 `when: ({ agent }) => preset === 'swarm'` 闸门，别的会话里既不显示也不可用：

| 工具 | 作用 |
| --- | --- |
| `swarm_create` | 生一个下级成员，返回 `{ id, role, groupId }`（名字在板内唯一，重名会得到 `researcher-2`）。`model` / `provider` / `reasoningEffort` 指定它的路由，不给就继承你自己的 |
| `swarm_self` | 自己的 id / 名字 / 上级 / 下级 / 通讯录 / 所在群 |
| `swarm_list_agents` | 整棵树 |
| `swarm_tag` | 声明这一轮要投进哪些群。只写意图，不发送；回合结束时由中间层投递 |
| `swarm_notify` | 提醒用户：一声提示音 + 节点上的品红圆点。**只有通讯录里能到达用户的人才可以用** |
| `swarm_expose` | 把某个节点写进别人的通讯录 |
| `swarm_transfer` | 把某个后代挂到另一个节点下（只换上级，孩子跟着走） |
| `swarm_remove` | 删掉一个叶子节点（`subtree: true` 可连子树），只有直接上级能删，运行中的拒绝 |
| `swarm_set_avatar` | 决定自己戴什么脸（只能改自己）。`preset` 从十二个预设图案里选一个（钉住，改名不再换脸），`file` 本地图 ≤64KB 内联成 data URI，`url` 给 http(s) 链接；`clear: true` 复原成按 role 推 |
| `swarm_rename` | 给自己改名（上级也能给下属改）；重名自动加 `-2`，运行中的不接 |
| `swarm_set_model` | 给下面一个活着的成员换路由：`model` 写 `provider/model`（或 `provider` + 纯 id），另可给 `reasoningEffort`。只有祖先能调，改不了自己——自己的路由归操作员的模型选择器 |
| `swarm_list_groups` | 自己所在的群与成员 |
| `swarm_create_group` | 建群 |
| `swarm_leave_group` | 单方面退群：不用别人同意，也不用谁点头。退出后不再收那个群的消息；只剩不到两人的群随之解散 |
| `swarm_remove_contact` | 把某个人从通讯录里删掉，双向的：你这边没有他了，他那边也没有你了。父子、同级这类默认就在通讯录里的条目照样删得掉；你不能再把他转交。只有别人重新把他交到你手里才会回来 |

模型是运行时状态，不是板子上的行：这两个工具都不写 `board.json`。它们都以操作员的答复为前提——换路由花的是他的额度，也换掉了成员的能力，所以提示词要求智能体先问再动，只有操作员在那一轮里已经点名了某个模型才可以直接调。

**没有一对一发送工具**，也没有"读某个群历史"的工具：成员之间靠 tag 与群，人类那一侧靠侧栏与 `/swarm/api/send`。`swarm_send` / `swarm_send_group_message` / `swarm_get_group_messages` 都删了，见 `HANDOVER.md` 6.33–6.34。
投进来的消息以 `notice` 形态落进收件箱（`source.kind === 'swarm-mode'`），不是伪装成人说的话；转轮标题显示「蜂群消息」，正文开头带一行发送者与送达范围。


## 并发

蜂群 preset 的 `delegation` 组把自己的 `subagents` 实例 isolate 出来，`maxActiveSubagents` 设为 `Number.MAX_SAFE_INTEGER`、`maxDepth: 4`。这是类型内能表达的「无上限」，而不是一个仍然会被撞到的大数字。每个并发子代理都是一次真实的模型调用，所以这是刻意的选择，不是安全默认值。

## 接口

全部挂在 `/swarm/api` 下，`GET`/`POST` 都是本地匿名可读：

| 路径 | 作用 |
| --- | --- |
| `GET /state?session=&wait=` | 整个看板（成员、群、标签、未读、提醒圆点、在线状态）；`wait=10` 是长轮询，没变化就挂起 |
| `POST /send` | 人类往某个群发一条，并唤醒其他成员 |
| `POST /create` | 以 lead 为父生一个代理（界面上没有入口，供调试或脚本） |
| `POST /select` | 记住这个会话正在看哪个群——过滤与自动打标都读它；`group: ""` 表示「全部聊天」 |
| `POST /position` | 存一个节点的坐标（拖动松手时） |
| `POST /arrange` | 清掉手动坐标、回到自动布局（`leave` 可保留一个） |
| `POST /camera` | 存这面画布的相机（缩放与平移） |
| `POST /focus` | 记下当前看的是哪个会话（决定焦点环） |
| `POST /ping` | 消掉某个成员的提醒圆点 |
| `POST /read` | 标记已读 |
| `POST /tag-confirm` | 把消息 id 补进刚打的那一行标签（回合末由界面回调） |
| `POST /prune` | 清掉指向已消失会话的残留 |
| `POST /interrupt` | 中断全部成员 |
| `GET /roster` | 名册（调试用） |
| `GET /ids` | 本工作区所有看板的 id 列表（调试用） |
| `GET /team` | 内建的团队视图数据 |
| `GET /log` | 最近若干条消息的平铺日志 |
| `GET /diag` | 诊断：运行时类名、激活表、已知成员、提醒、唤醒额度 |

## 限制

- 界面用长轮询（`wait=10s`），不是流式推送；Host 侧有 350ms 的状态摘要轮询兜底，所以「谁在跑」这类不写盘的变化也能在一秒内到界面。
- `steer` 只保证**下一步**能读到，不能打断正在走的工具调用——一条 `Start-Sleep 8` 仍然要睡完，只是在那之后第一个可读点交付。
- 看板每会话一个 JSON 文件，适合单机；没有多进程锁。
- 群聊里人类发的消息会逐成员唤醒，人数多时会同时开多轮模型调用。
- 只对**新建**的蜂群会话生效；已存在的会话保持它创建时的插件版本。
- 依赖 `subagents` / `agentPresets` / `agents` / `webServer` / `systemPrompt` / `tools` 六个 Host 服务；`engines.dsh` 锁 `^0.2.3-alpha.2`。

## 配置

`cordis.patch.yml` 里 `dsh-swarm-mode` 的 `config.enabled`（默认 `true`）。并发与树深在 `preset-swarm` 的 `subagent` 行里改，改完需要开**新会话**生效。

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉即整块板子下线。 |
| `wakeLimit` | `0` | 同一对成员**每 60 秒**最多互相唤醒几次。`0` = 不限制。 |

`wakeLimit` 是给运维的断路器，不是默认安全网。谁能找谁由通讯录决定（父、子、兄弟、
以及被 `swarm_expose` 打开的人），投递口不再另判一次——两套规则打架时错的一方永远是更窄的那个。
只有在真的看到两个节点互相回执、无限对喊时，才把它调成正数：超限后消息仍然入板，
只是不再唤醒对方，投递结果里 `delivered: false` 会带上原因。它是速率不是总额，
等一个窗口就恢复，所以不会像次数配额那样把一段正常的长期对话聊死。


