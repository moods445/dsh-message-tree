# DSH Message Tree — 消息树

为当前聊天会话提供一个持久化、可编辑的树形目录，用于组织和导航不同轮次的聊天消息。所有讨论始终保持在同一个 Session 中；目录树只是引用，不修改、不移动原始聊天消息。

## 使用

- 消息树是一个悬浮在聊天右侧的小窗：页面右缘有「🌲 消息树」入口，点任意消息旁的「加入消息树」也会自动打开：AI 回复会被解析成标题/列表层级的大纲子树直接贴进树，你发的消息则整条作为一个节点加入。标题栏可拖动移动，右下角可拖拽缩放，「—」缩小为仅标题栏，「展开」恢复，位置与尺寸会自动记住。
- 每条消息旁只有一个「加入消息树」按钮：AI 回复会解析其层级成大纲子树，你发的消息则整条加入。也可以把整条消息拖到消息树面板里（AI 回复同样按结构解析）。
- 新建目录、拖动节点改变层级与顺序、双击重命名、复制节点/整棵树、删除节点（仅删目录引用，不影响原文）。
- 点击消息节点定位原文并高亮；解析节点会尽量定位到对应标题/条目。
- 「解析」把当前回复的 Markdown 标题、嵌套列表和段落提取为可独立移动、编辑、删除的节点。重复解析会提示更新（保留根节点）、新增一份或取消，不会直接覆盖。

## 存储

内部使用 SQLite（`node:sqlite`），默认保存在当前 Profile 目录的 `message-tree/message-tree.sqlite`（可用插件配置 `dbPath` 覆盖）。每棵树绑定 Session ID，不同会话互不影响；创建、删除、移动、复制、重命名、折叠状态变化都会即时落盘，刷新或重新打开后恢复。

## 工具

工具栏「清空」可一键清空当前会话的全部节点（会先确认；只删目录引用，不影响聊天原文）。Agent 工具 `message_tree`（action: list / create_folder / add_message / parse_message / rename / move / delete / duplicate / export_mermaid / clear_tree）与界面共用同一套 Host 操作。

## 日志（排错）

- Host 日志文件：与数据库同目录的 `message-tree.log`（超过约 1 MiB 时轮转为 `message-tree.log.1`）。记录启动、数据库打开、通道注册结果（`host channel registered` 或回退警告）、每次操作失败（`op <name> failed: …`）。
- Client 日志：浏览器控制台中带 `[message-tree]` 前缀的行（通道回退警告、定位成功/失败与耗时）。
- 排错示例：`tail -f ~/.dsh/profiles/<profile>/message-tree/message-tree.log`。
