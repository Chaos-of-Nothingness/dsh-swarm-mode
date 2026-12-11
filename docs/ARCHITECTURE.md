# 蜂群（Swarm）— 完整实现

一个 DSH 插件包：把「一群会互相生人、互相发消息的 agent」做成一个可选的新会话模式，
并给这个模式配一块能看清他们往来关系的节点图。

- 包名 `dsh-swarm-mode`，版本 `0.1.0`，`engines.dsh ^0.2.3-alpha.2`
- Host 半边 `src/index.js`（约 1000 行），Client 半边 `client.js`（约 1900 行），零依赖、零构建
- 安装：`plugin_manager { action: "install_bundle", target: "<本目录绝对路径>" }`

---

## 一、为什么是「两个原语」

参考项目 swarm-ide 的全部设计可以压成两句话：**每个 agent 都能生孩子，每个 agent 都能跟任何人说话。**
有了这两件事，任何拓扑都能自己长出来——链、星、网、圆桌——不需要框架去规定。

DSH 原生已经有「唯一儿子树」的委派（`subagent` 工具），但它缺两样东西：横着说话的能力，
以及一张能看见这些横向连线的图。这个插件补的就是这两样。

于是整个宿主侧只有两个真正做事的工具：

| 原语 | 做什么 |
| --- | --- |
| `swarm_create{role, guidance}` | 生一个子代理，并让它的父级与它之间有一条两人会话 |
| `swarm_send{to, content}` | 给任何 agent 或人类发一条直接消息（没有两人会话就现开一条） |

其余六个工具只是簿记：`swarm_self`、`swarm_list_agents`、`swarm_list_groups`、
`swarm_create_group`、`swarm_send_group_message`、`swarm_get_group_messages`。

关键约定写在系统提示里，也是这个模式与普通模式最大的不同：

> **你的回复不会被自动送达。** 要让人看见，必须调 `swarm_send` 或 `swarm_send_group_message`。

普通会话里 agent 说完话就等于答完了；蜂群里「说完」只是自己知道，必须主动投递。

---

## 二、数据模型

一块板子 = **一个工作区一个文件**，落在 `<workspace>/.dsh/swarm/board.json`。

板子跟着目录走，不跟着会话走：同一个工作区里的每个对话看到的是同一张图，
把目录拷走就带走了整张图。工作区目录不可写时退到 `~/.dsh/swarm/workspace-<workspaceId>.json`。

`allowed` 是唯一的门票：**只有名册（`sessions[]`）里的会话能打开这张图**，
名册之外的会话（别的窗口、别的模式、陌生 id）拿到 `allowed: false` 和一句解释，没有数据。

```jsonc
{
  "version": 2,
  "workspaceId": "3f28626b-…",
  "sessions": [                     // 名册：能打开这张图的会话
    { "id": "session-4d2f00b0-…", "role": "lead",  "parentId": "human" },
    { "id": "6fd12fd6-…",         "role": "probe", "parentId": "session-4d2f00b0-…" }
  ],
  "human": { "id": "human", "role": "human", "name": "You" },
  "agents": [
    { "id": "session-4d2f00b0-…", "role": "lead",  "parentId": "human", "createdAt": 1796… },
    { "id": "6fd12fd6-…",         "role": "probe", "parentId": "session-4d2f00b0-…", "createdAt": 1796… }
  ],
  "groups": [
    { "id": "g1", "name": "probe · You", "named": false,
      "memberIds": ["human", "6fd12fd6-…"], "createdAt": 1796… }
  ],
  "messages": [
    { "id": "m3", "groupId": "g1", "senderId": "6fd12fd6-…",
      "contentType": "text", "content": "Hello, board — reporting in.",
      "sendTime": 1796… }
  ],
  "reads": { "6fd12fd6-…": { "g1": 3 } },   // agentId -> groupId -> 已读到的消息序号
  "positions": { "human": { "x": 477.6, "y": 51.2 } },
  "camera": { "zoom": 1.7, "pan": { "x": -120, "y": 64 } }
}
```

### 谁进名册

| 情况 | 结果 |
| --- | --- |
| 蜂群会话第一次打开看板 | 自动入册，`role: "lead"`、`parentId: "human"` |
| `swarm_create` 生出来的子代理 | 由父代理入册，`role: <role>`、`parentId: <父>` |
| 子代理自己去戳 `/state`（还没入册） | `allowed: false`——子代理只能由生它的那次调用登记 |
| 同工作区的普通会话 | `allowed: false` |
| 别的工作区的会话 | `allowed: false`，`workspaceId` 为空 |

所以「切到子代理的对话，节点图照样在」——因为那次 spawn 已经把它写进名册了。

### 三条不变量

1. **人类是根。** `human` 不是 agent，是所有 `parentId` 链的起点。会话自己（lead）挂在
   human 之下，子代理挂在 lead 之下，于是天然的树就是「人 → 会话 → 子代理」。
2. **私聊就是二人群。** `directGroup(a, b)` 找 `memberIds` 恰好是这两个人的群，没有就建一个。
   P2P 与群聊因此共用一套存储与一套渲染，和人用 IM 时的直觉一致。
3. **未读是序号比较，不是标志位。** `unreadFor(agent, group)` 拿该 agent 的 `reads` 水位去比
   消息 id 里的数字，天然幂等，不需要「标记已读」的两阶段写。

---

## 三、投递：两条路，一条兜底

`deliver(ctx, sessionId, state, groupId, targetId, senderId, content)` 是所有「发消息」的终点：

```
targetId === 'human'   → { delivered: true, via: 'board' }
                          人类不是 Agent，面板本身就是送达路径，不需要唤醒

活着的 Agent           → target.followup(userText(text))
                          在它的下一轮里作为一条普通用户消息出现
                          投递成功后 markRead(targetId, groupId)

冷着的 Agent           → ctx.subagents.sendMessage(root, targetId, [{type:'text',text}], {signal})
                          从 root 唤醒它，不带它的创建祖先
                          投递成功后 markRead(targetId, groupId)
```

`userText(text)` 手搓消息对象，不走 `@deepseek-ai/dsh-llm`——插件目录里解析不到 dsh 的包：

```js
{ id: `swarm-${Date.now().toString(36)}-${random}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' } }
```

`markRead` 必须放在**投递成功之后**。早期把它放在投递之前，同一个 agent 会被两条未读唤醒、
把同一句话答两遍。

---

## 四、宿主侧：九个 HTTP 路由

面板与宿主是两块独立的运行时，只靠 HTTP 说话。全部 `kind: 'exact'`、`auth: 'anonymous'`
（同源面板不需要凭据），每个 handler 都整包 `try/catch`。

| 路由 | 作用 |
| --- | --- |
| `GET /swarm/api/state?session=` | 门票判定 + 整张板子的视图；名册外返回 `allowed: false` 与空数据 |
| `GET /swarm/api/roster?session=` | 名册本身（谁挂在这张图上） |
| `POST /swarm/api/send {session, groupId, content}` | 以人类身份发言并唤醒其余成员 |
| `POST /swarm/api/read {session, groupId}` | 人类读到最新 |
| `POST /swarm/api/position {session, id, x, y}` | 记住某个节点的世界坐标 |
| `POST /swarm/api/camera {session, zoom, pan}` | 记住这个工作区的相机 |
| `POST /swarm/api/create {session, role, guidance}` | 从人类侧生一个 agent（备用入口） |
| `POST /swarm/api/interrupt {session}` | 逐个 `subagents.interrupt(id, {kind:'user'})` |
| `POST /swarm/api/team {session}` | 查询/强制协作模式（蜂群恒开） |

每个 handler 的第一件事都是 `guard(ctx, session)`：它加载这个会话所属工作区的板子、
判断是否在名册上、需要时把刚出生的蜂群会话登记进去，返回 `{ state, allowed }`。
`allowed: false` 的请求一律只拿空视图，连一个 agent 名字都不会泄出去。

> **血的教训**：`subagents.listDescendants()` 是异步的，对未知会话**异步抛**
> `SessionQueryError: session "<id>" not found`。同步 `try/catch` 接不住，未处理拒绝逃出
> HTTP handler 会直接打死宿主进程（崩过一次）。所有 handler 必须是 `async` 且整体包住。

### 和原生 `subagent` 工具的区别

底层不是另起一套运行时——`swarm_create` 内部就是 `ctx.subagents.startActivation`，
`swarm_send` 内部就是 `followup` / `sendMessage`。差别全在**通信拓扑**和**产物形态**上：

| | 原生 `subagent` | 蜂群 |
| --- | --- | --- |
| 谁能跟谁说话 | 只有父能跟子说（树） | 任何成员能跟任何成员说（树 + 横线 + 群） |
| 说话的结果去哪 | 回到调用方的上下文，是一次函数返回值 | 变成板子上一条持久消息，任何人（包括人类）都能读 |
| 一次委派之后 | 子代理答完就结束，父拿结果继续 | 子代理答完就睡着，任何成员一句话就能把它再叫醒 |
| 能看见吗 | 只能在父的对话里看到一次工具调用 | 所有往来画成一张有向图，谁跟谁说过话一眼可见 |
| 谁生谁 | 生它的人不一定知道它在跟谁合作 | 生它 = 建一条两人会话，关系显式落盘 |

一句话：原生委派是**一问一答**，蜂群是把问答变成**一个持续存在的聊天室**。

### `viewState()` 的返回形状

```jsonc
{ "ok": true, "sessionId": "…", "swarmMode": true,
  "human": { "id": "human", "role": "human", "name": "You" },
  "positions": { "…": {"x":…,"y":…} },
  "camera": { "zoom": 1, "pan": {"x":0,"y":0} },
  "agents": [ { "id": "…", "role": "…", "parentId": "…",
                "live": true, "status": "running|idle|error|asleep" } ],
  "groups": [ { "id": "…", "label": "…", "unread": 2, "last": {…}, "members": [...] } ],
  "messages": [ … ] }
```

`status` 直译自 `Agent.status`：只有 `running` 才是 BUSY，`error` 才是红，没有 live Agent 是
`asleep`。早期把它和 `live` 混成一个布尔，导致「睡着的节点显示 BUSY」——是错的。

---

## 五、客户端：六个注册，各司其职

`apply(host)` 里注册六处，全部用 `host.effect(() => host.slots.inject(…, () => host.slots.register(…)))`：

| slot | id | order | 组件 | 做什么 |
| --- | --- | --- | --- | --- |
| `conversation.session.header.utilities` | `swarm-mode/toggle` | 70 | `SwarmToggle` | 「◉ 蜂群」按钮，点开侧栏标签页 |
| 同上 | `swarm-mode/mark` | 71 | `SwarmMark` | 给 body 打 `data-swarm-mode`，用一条 CSS 藏掉原生协作行 |
| 同上 | `swarm-mode/keeper` | 72 | `SwarmKeeper` | 蜂群会话切回来时重开标签页 |
| `sidebar.right.pane.tab` | `swarm-mode` | — | `SwarmPane` | 侧栏正文 |
| `sidebar.right.pane.tab.title` | `swarm-mode` | — | `SwarmPaneTitle` | 标签页标题 |
| `conversation.input.right` | `swarm-mode/send` | 60 | `SwarmSend` | 「发给 X」按钮，基于原生草稿 |

外加一条非槽注册：`sidebarRightTabs.register({ id: 'swarm-mode', kind: 'swarm', keepMounted: true, title, guide })`。
`kind` 是打开时用的句柄（`sidebarRight.openTab('swarm')`），`keepMounted` 让切走时不卸载。

> **去重会抛**：标签页注册表按 id/kind 去重，bundle 重载会重新执行 `apply`，第二次注册直接抛错
> 并中断整个 `apply`（表现为「菜单正常了但标签页不见了」）。必须 `try { off = register(...) } catch {}`。

### 为什么协作开关是「藏」而不是「换」

宿主那一行「智能体团队协作」注册在 `conversation.input.model.options`，id `agent-team`。
我试过三种接管方式，全部失败：

- 替换成只读灰行 → 字号、行高、图标都得猜，看上去「字体大了一点」
- `return null` → 未回包时整条菜单项被摘掉，用户以为功能没了
- 接管它的面板 → 面板空白，正常模式也空

最终方案是一行 CSS，复用宿主自己的 DOM 标记：

```css
[data-swarm-mode="1"] [data-model-menu-pane="agent-team"] { display: none !important }
```

`data-model-menu-pane` 是宿主给「能打开面板的行」打的标记（值等于 `pane.key`），
精确命中那一行，其它模式原样呈现。

> 教训：**替换宿主的行注定在细节上不像，能隐藏就不要替换。**

### 侧栏正文的取数

`SwarmPane` 每次切会话都会重建。为了不在重建的第一帧闪空板：

1. 模块级 `let lastBoard = null` 记住最近一块，首帧直接用它
2. 挂上后 `GET /swarm/api/boards?session=<当前>`，拿到该工作区的板子清单
3. 按「记住的那块还在清单里 → 用它；否则最新一块」挑，`writePin(workspaceId, pick)`
4. 认领回调 `onSwarm` 把选中的板子写回 `SwarmPane` 的 state 与 pin

pin 是**每个工作区一个键**（`swarm-mode.pinned.<workspaceId>`）。早期是全局单键，
结果在 A 工作区记住的板子会被 B 工作区当成自己的——这就是「其它工作区打开也是同一份」的根因。

---

## 六、节点图

### 数据从哪来

`buildGraph(state)` 把扁平的消息流变成图：

```js
nodes   = [{ id: 'human', role: '你', parentId: null, live: true, status: 'idle' },
           ...state.agents.map(row => ({ ...,  status: row.status ?? 'idle' }))]

links   = agents 中每条 parentId → { from: parentId, to: agent.id }        // 归属，常量
pending = 逐群取最后一条消息；对「除发送者外、此后未发言」的成员
          → { from: last.senderId, to: member.id, label: last.content }    // 交流，会消失
```

`pending` 的语义正是 Master 提的那条：**交流只在说出口之后、被回复之前存在**。
对方一开口，那个群里最后一条就变成他说的，方向自动翻转；一直没人回，线就一直挂着。

### 布局：世界固定，相机自由

世界固定 `1240 × 760`，`place()` 永远在这个规范世界里算：

- 按 id 排序（保证同一份数据在任何会话里排出同一个形状）
- 根（`parentId == null`）在中心，`roots.length === 1` 时根半径 0
- 深度决定半径 `reach * (depth / tall)`，`reach = min(W, H) * 0.44`
- 扇区按子树叶子数分配，兄弟越多分得越窄

pane 只决定**相机**怎么看这个世界：

```
fit  = min(paneW / 1240, paneH / 760) * 0.92
变换 = translate(cx + pan.x, cy + pan.y) scale(zoom * fit) translate(-620, -380)
```

一格一像素、拖动等比，全部由这套换算保证。

> 踩过的坑：曾经用 `viewBox="0 0 760 420"` + `preserveAspectRatio` 让 SVG 自己缩放，
> 结果 1 个 viewBox 单位 ≠ 1 个屏幕像素，拖动量和鼠标位移不成比例，怎么调都别扭。
> 改成「world group 自己带 transform，SVG 用容器的真实像素尺寸」之后一次治好。
> `ResizeObserver` 观察容器，把 `clientWidth/clientHeight` 灌进 `size`。

### 节点

双层同心圆，照原项目的手感：

- r46 透明抓取圆（右键拖动）
- r44 reticle：选中时呼吸虚线环 + 四根十字准线
- r44 辉光（径向渐变）
- r32 外环 `rgba(5,5,5,.90)`
- r25 内环 `rgba(0,0,0,.60)`，描边 `human ? #f8fafc : #4ade80`
- 中心首字母，下方 role（11px/700）+ 状态（9px，环色）

状态色：`busy → #facc15`、`error → #ef4444`、`live → #22c55e`、`asleep → #71717a`。
BUSY 时外环上有一段红/黄弧旋转（`animateTransform rotate 0→360 1s`）。

### 连线

| | 归属 | 交流 |
| --- | --- | --- |
| 形状 | 直线 | 二次贝塞尔（控制点沿法线偏移 `min(44, length*0.2)`） |
| 线型 | 实线 1.6px | 虚线 `7 5` 1.3px |
| 颜色 | `rgba(203,213,225,.58)` | `rgba(241,245,249,.42)` |
| 箭头 | 实心，`rgba(203,213,225,.72)` | 实心，`rgba(241,245,249,.55)` |
| 标签 | 无 | 中点浅框 + 9.5px 文字，超 16 字截断 |

箭头端点用 `aim(from, to, gapFrom, gapTo)` 内缩，不会被节点圆盖住。
标签落在 `0.25*s + 0.5*c + 0.25*e`（贝塞尔上 t=0.5 的真实点）。

### 拖动

- **左键**：拖画面（平移相机）
- **右键**：拖节点。松手时 `POST /position` 落盘
- 双击节点：释放固定，回到自动布局

拖动实现的关键是**不经 React**：`drag.current` 里存 `origin`，`onMove` 把算好的世界坐标写进
`current.spot`，`onUp` 直接读它。早期从闭包里的 `pinned` 读，快速拖动时读到的是上一次渲染的
值，判定失败 → 节点弹回原处。

`suppress` ref 记住「这次手势移动过」，随后的 `click` 就不能再当作选中/开卡片。

### 相机

`zoom` / `pan` 属于**整个工作区**，不属于某个会话。本地变更 240ms 去抖后 `onCamera` 上报，
`POST /camera` 落到当前板；`sharedCamera` 变化且不是自己刚发的，就覆盖本地。
`cameraSeen` ref 防回流。

---

## 七、界面

侧栏标签页里是一块填满的板子：

```
┌ 42px header ─────────────────────────────────────┐
│ ● 蜂群 1/2   [probe] [lead]      [全部停下]  ×  │
├──────────────────────────────────────────────────┤
│                                                  │
│                  节点图（占满）                   │
│         世界坐标 + 相机 + 拖拽 + 缩放胶囊          │
│                                                  │
└──────────────────────────────────────────────────┘
```

header 左侧是状态点、标题、`清醒数/总数`、未读角标；中间是群切换胶囊（当前群高亮）；
右侧是红框「全部停下」与关闭键。

看消息：点 header 里那个 `Read` 按钮，或右键节点开成员卡。图是主角，消息是辅助——
这是 Master 明确要求的取向（「对话界面根本不需要」）。

### 配色

全部走宿主 alias，不写死颜色：

```
C.bg      var(--dsw-alias-bg-layer-1)      C.accent  var(--dsw-alias-brand-primary)
C.panel   var(--dsw-alias-bg-layer-2)      C.ok      var(--dsw-alias-state-success-primary)
C.raised  var(--dsw-alias-bg-overlay)      C.bad     var(--dsw-alias-state-error-primary)
C.line    var(--dsw-alias-border-l1)       C.text    var(--dsw-alias-label-primary)
```

品牌色的十档透明度用 `sheet(folded)` 输出的一张 `<style>` 生成：

```css
[data-swarm-view] { --sw-accent: var(--dsw-alias-brand-primary, #38bdf8) }
@supports (color: color-mix(in srgb, red 10%, transparent)) {
  [data-swarm-view] { --sw-5: color-mix(in srgb, var(--sw-accent) 5%, transparent); … }
}
```

于是换主题、换品牌色时，气泡、连线、光点、角标、按钮会一起跟着变，代码不用动。

---

## 八、模式与锁

`cordis.patch.yml` 插两条行：

1. `swarm-mode` — 插件本身
2. `preset-swarm` — 一个 `@deepseek-ai/dsh-agent-preset` 声明，`id: swarm`、`name: 蜂群`、
   `order: 5`，`plugins` 是一整份 standard 的复制，只把 `delegation` 组改成
   `isolate: { workflowEngine: true, subagents: true }` 并给 `subagent` 行
   `maxActiveSubagents: 9007199254740991`（= `Number.MAX_SAFE_INTEGER`，类型内能表达的「无上限」）、
   `maxDepth: 4`。

新建会话时选「蜂群」，就走这份插件清单。

**锁**由两半组成：

- 客户端：`SwarmMark` 用 CSS 藏掉原生协作行，`TeamRow` 在蜂群里 `return null`
- 宿主：`agent/created` 里对蜂群 agent 强制 `agentTeams.setEnabled(agent, true)`，
  覆盖恢复/清空会话时的旧值；`/team` 也返回 `locked: true`

> 注意：`ctx.tools.restrict()` 是**名单**不是谓词（`{allow: [...], deny: [...]}`），
> 且要求 agent 作用域的 ctx。用谓词会抛 `tools.restrict() requires a scoped context (agent.ctx)`，
> 直接让插件加载失败。团队工具是模式的核心，不能 hide。

---

## 九、踩过的坑（按代价排序）

| 坑 | 症状 | 正解 |
| --- | --- | --- |
| 工具 schema 属性级 `required` | 插件 `application: "failed"`，`JsonSchemaError: … is not supported on type "string"` | 只用对象级 `required: ['a','b']` |
| 异步拒绝逃逸 | 整个宿主进程退出 | handler 一律 `async` + 整包 `try/catch` |
| `apply` 被误删 | 全部样式/按钮消失，怎么调都没反应 | 用 `probe-client.mjs` 验「有几条注册」 |
| 标签页重复注册 | 菜单正常但标签页不见了 | `try { register } catch {}` |
| `presetForSession(agent)` | 所有会话 `swarmMode=false` | 传 `agent.session`，不是 `agent` |
| 内容高度 0 | 图完全空白 | 容器上补 `display: flex`（子元素靠 `flex:1` 撑高） |
| 固定 SVG id | 两块板同挂时其中一块背景消失 | id 加实例后缀 `swarm-grid-<uid>` |
| 全局 pin | 别的会话/工作区打开同一块板 | 按工作区做键 `swarm-mode.pinned.<ws>` |
| 拖动读闭包 | 拖动不跟手、松手弹回 | 把坐标写进 `drag.current.spot` |
| 布局顺序不定 | 同一份数据在每个对话里形状不同 | `place()` 入口按 id 排序 |

---

## 十、文件

```
dsh-swarm-mode/
├── package.json          清单：exports / files / engines / dsh.bundle / dsh.client
├── cordis.patch.yml      两条 insert：插件行 + preset 声明
├── index.js              Host：数据模型、八个工具、九个路由、系统提示、合并视图
├── client.js             Client：六个槽注册、节点图、侧栏面板、CSS 锁
├── locale/en.json        插件卡片文案
├── locale/zh.json
├── icon.svg              36×36
├── README.md             用法与限制
└── ARCHITECTURE.md       本文档
```

## 十一、限制

- 蜂群视图只对「会话跑在 swarm 模式」时出现；普通会话里 `◉ 蜂群` 按钮会提示去新建
- 节点位置是**每块板**的数据，但图是**按工作区**画的，所以拖动会写回当前板
- `preset-minimal` 用 `complete: true` 把整个系统提示替换掉，蜂群的工具说明在那种模式里不会出现
- 面板与宿主之间是 1.5 秒轮询，不是 WebSocket；拖拽、滚动是本地即时反馈，消息延迟最多一拍

