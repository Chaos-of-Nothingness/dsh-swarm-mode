# 设计：用 tag 取代「发入群聊」

> 状态：待确认。写于看完 `swarm_send_group_message` / `swarm_get_group_messages` /
> `state.messages` 的实现之后，代码一行未改。
>
> 结论先放：**你的判断成立**——群消息不用再单独存。现在是同一段话存两份（节点的会话里一份、
> 板子的 `messages[]` 里一份），而板子那份永远是副本，既会漂移也没有额外信息。

---

## 一、现在的模型，和它多存了一份什么

```
state.groups[]   { id, name, memberIds[], createdAt }     ← 路由表，要留
state.messages[] { id, groupId, senderId, content, … }    ← 副本，要删
```

`swarm_send_group_message` 做三件事：往 `messages[]` 追加一条副本、对每个其他成员 `deliver()`
唤醒、返回唤醒了几个。

**副本没有任何独占信息**：`content` 原文在发送者的会话里，`sendTime` 在会话事件里，成员是谁
由 `memberIds` 决定。它唯一的作用是"给看板 UI 和群历史提供读源"——而这两件事都可以改成
"按 tag 筛会话"。

## 二、新模型

### 2.1 tag 索引（板子上唯一新增的东西）

```js
state.tags = [
  { id: 't42', sessionId: 'session-…', turn: 7, groups: ['g4', 'g36'], at: 1796…, by: 'session-…' },
]
```

一条 turn 一行，`groups` 复数——一条回复可以打多个 tag，正是你要的。索引里**没有正文**，
只有"哪一轮属于哪个群"。

### 2.2 转发是 `turn/end` 上的中间层

宿主确实有这个钩子（`asar` 里 457 处 `turn/end`，标准用法：

```js
ctx.on('session/event', (session, event) => {
  if (event.type !== 'turn/end') return
  // event.data.turn / event.data.reason.kind
})
```

所以中间层这样工作：

1. 某个工具的调用链结束时，`turn/end` 触发；
2. 查 `state.tags` 里 `(session.id, event.data.turn)`；
3. 取这一轮**最终那条助手正文**；
4. 对每个 tag 的群，把正文投给该群**除自己以外**的成员（走现有 `deliver()` 的 notice 通道）；
5. **发给用户的那条不转发**：`directGroup(human, me)` 这个群直接跳过——用户本来就在自己的
   会话里看得到。

第 5 条是策略而不是特例：凡是"人类是这个群的成员"的群，成员就是人类，已经有了，无需再投。

### 2.3 打 tag 的时机问题（必须解决的点）

工具调用一定发生在正文之前。所以 `swarm_tag({ groups: [...] })` 打的是**这一轮**，而不是
"上一条消息"：

- 调用时把 `(sessionId, groups)` 记成一条 **pending intent**；
- `turn/end` 时把 pending 落成正式 `state.tags` 行，再转发。

这样"打 tag"和"回复写在哪"自动对齐，不需要工具去猜消息 id。

### 2.4 群历史 = 按 tag 筛自己的会话

```js
swarm_group_history({ groupId, limit })
```

实现：读**调用者自己**的会话事件 → 保留 `turn` 落在 `state.tags` 且 `groups` 含 `groupId` 的轮次
→ 返回正文。不再读 `state.messages`。

这正是你说的"对节点的自身上下文历史依照 tag 筛选"。附带的好处：**天然按权限收敛**——每个节点
只看得到转发给它的那些轮，看不到别的群的。

## 三、必须一起决定的两件事

删掉 `messages[]` 会连带影响两处现成的 UI，它们目前都以 `messages[]` 为唯一读源：

1. **"看对话"浮层与左侧 rail**：现在渲染的是 `state.messages`。改成"按 tag 拼会话"就要求客户端
   能读别的会话事件——客户端没有这个能力（只有 `sideClient` 的 slots，没有 session 读取接口）。
   要么这些视图由 Host 侧渲染成文本再下发，要么**直接去掉**（它们和原生会话本来就重复，你上次
   也说过重复的设计算失败）。
2. **未读小圆点**：现在靠 `messages` + `reads` 算。改成 tag 之后要靠"该成员所在会话的 turn 位置
   是否越过某条 tag"，能做，但需要每个成员的 `lastSeen` 从"message id"改成"turn 号"。

## 四、验收方式

- 一条回复打两个 tag → 两个群各自收到一份，人类那条**只收到一次**（不重复投递）。
- 打 tag 后**不刷新**也能在下一轮看到别的群成员已经收到（转发发生在 turn/end，不依赖客户端）。
- `swarm_group_history(g4)` 只回 g4 的轮次；把 g4 的 tag 去掉后再查，那几轮不再出现。
- 现有 19 个探针 + 新加：tag 索引读写、turn/end 转发去重、人类群跳过、历史筛选。

## 五、我要你拍板的

1. **`messages[]` 直接删，还是先并存一个版本？** 我建议删——并存会让 UI 有两个读源，正是这次要
   消灭的东西。删就是数据迁移：旧板子的 `messages` 一次性丢弃（正文都在会话里，不会真丢）。
2. **"看对话"和 rail 是删掉，还是改由 Host 渲染？** 我倾向删。
3. **tag 只能 agent 打，还是人也点着打？** 人的话需要一个 chip 上的交互，属于第二批。
4. **转发的正文范围**：只投最终那条助手正文（不含思考与工具行）——确认？
