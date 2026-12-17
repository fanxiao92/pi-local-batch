# pi-local-batch

适用于 Pi 1.10.0 的用户级扩展。适合高延迟远程模型，也可与本地模型使用。无需 Magpie、单独的 API Key 或项目配置。模型需支持函数调用。

## 安装

在终端执行以下命令，全局安装 GitHub 版本。

```sh
pi install git:github.com/fanxiao92/pi-local-batch
```

启动 Pi 后输入 `/local-batch` 查看工具状态。已安装本地版本的用户请只保留一个来源，避免重复注册工具。

### 离线安装

将包解压到固定位置，在上一级目录运行 `pi install ./pi-local-batch`，保留这个目录。已有会话输入 `/reload`，再执行 `/local-batch` 查看状态。移除时用 `pi list` 找到安装路径，运行 `pi remove <安装路径>`。单次禁用可用 `pi --exclude-tools batch,read_batch`。

## 开关与对照测试

在空闲会话中输入 `/local-batch off`。从 0.2.1 起会从下一轮工具列表中移除 batch 和 read_batch，同时移除随工具附带的合批指引。`/local-batch on` 只恢复由本命令关闭的工具。单独关闭某一类时，其他类型仍可通过 batch 调用。原生 bash 可以在一条命令中执行多项操作。

旧消息内的调用记录不会消失。比较两种模式时，请使用两个全新会话，对照组以 `pi --exclude-tools batch,read_batch,codemode` 启动，实验组以 `pi --exclude-tools codemode` 启动。保持目录、模型、思考档位与问题一致，问题中不要指定工具。分别记录总时长、工具回合、失败次数与回答完整性。单次对照不代表稳定提速比例。

## 先判断是否需要，再决定是否合批

- 如果要比较 A、B 两份配置，两个文件都要看，可以一次读取。
- 如果看完 A 可能就有答案，先单独读 A，让模型判断是否需要 B。把 A、B 写进同一批后，即使按顺序执行，中间也没有模型判断的机会。
- 只请求相关的行段。批次上限是 8 项，不要求凑满。大文件可用 `offset`、`limit` 选定范围。

如果有明确的字面条件，`read_batch` 可在本地判断。下面的例子会先读 A，只有发现 `include B` 才读 B。未命中时 B 不会被读取，结果标记为 SKIPPED，统计不计入执行数。

```json
{"items":[{"path":"A"},{"path":"B","when":{"item":1,"contains":"include B"}}]}
```

`item` 从 1 开始，只能引用前面的项。`contains` 对过滤前的原生正文做区分大小写的字面匹配。`negate:true` 表示在完整文件中找不到该文字才读。前置读取失败、被跳过，或文件只读了一部分且未找到目标时，都会跳过依赖项并给出原因。需要语义判断时仍应分步读取。条件只用于读取，不能触发写入或命令。

## 混合批量执行

模型可以在一次 batch 调用里安排 1–8 项已知操作，所有结果按输入顺序一次回传。每项经过 Pi 当前工具检查，依赖尚未知的结果时应拆批。示例在新文件上演示执行顺序。

```json
{"operations":[
  {"tool":"write","args":{"path":"example.txt","content":"one"}},
  {"tool":"edit","args":{"path":"example.txt","edits":[{"oldText":"one","newText":"two"}]}},
  {"tool":"bash","args":{"command":"git status --short","timeout":30}},
  {"tool":"read","args":{"path":"example.txt"}}
],"timeout":120}
```

- 默认顺序执行。相邻 read 和少数完整匹配的查询（pwd、whoami、git status、git diff 等）可同时运行，最多 4 项。其他命令包括组合命令、构建、部署均串行。每条 bash 独立执行，目录和环境不跨调用继承。
- 不同文件的相邻 edit/write 在各操作上声明 `independent:true` 后可并行。同文件按顺序执行。使用普通相对路径或本机绝对路径。write 默认拒绝已有文件，整文件重写须先检查内容并在操作上指定 `overwrite:true`。这是调用前的存在性检查，无法锁定外部进程。修改局部内容优先 edit。
- 任何失败都会停止后续阶段，已经并行启动的同组任务可完成。OK、ERROR、SKIPPED 分别表示成功、失败、未执行。取消或超时会向工具发出取消信号，等待工具响应。默认整批 300 秒，上限 1800 秒。已执行的动作不会自动重试或回滚。中断后先核实文件或命令结果。
- `/local-batch off write` 关闭本扩展的批量 write，`/local-batch on write` 恢复。也支持 read、bash、edit，省略名称控制全部。开关在当前扩展实例有效，重载重置，不限制原生工具、Codemode 或通过 shell 进行的其他操作。

## 使用

直接告诉 Pi “比较 a.txt 和 b.txt 的前 30 行”，工具说明会引导模型优先合批。模型仍决定如何调用，无法把先后两轮已经发出的调用重新合并。

```json
{"items":[{"path":"a.txt","limit":30},{"path":"b.txt","offset":1,"limit":30}]}
```

- read_batch 每次最多 8 项，4 路本地并发。可重复指定同一文件的不同区间，行号从 1 开始。每项经当前会话的 read 工具执行，保留权限检查和钩子，结果按输入顺序一次返回。read 不可用时无法读取。
- 默认完整保留 Pi 原生工具返回的文本，包括错误和续读提示。两个批量工具仅添加分项标题、状态与分隔符，不再分配 32,000 字符总额度。Pi 1.10.0 自带的 read、bash 单次仍有 2,000 行或 50 KiB 限制；出现提示时按需继续读取。图片请用 read。
- `/local-batch code` 在当前会话开启 Pi 内置 codemode。适合本地筛选、汇总和有超时的状态检查。脚本可调用 Pi 允许的其他工具，包括已启用的写入工具。仅需批量阅读时无需开启。要在启动时启用，使用 `pi --tools +codemode`。
- 如需测试源码，运行 `node --test test/*.test.mjs`。CLI 测试默认使用 Pi 的用户安装目录，也可设置 PI_TEST_CLI 指定 cli.js。测试仅使用本地模拟服务。

## 统计与本地过滤

输入 `/local-batch stats` 查看当前会话分支的合批、单独调用、批内成功/失败/跳过、预计少用的工具回合和过滤前后字节。重载后可回看已有记录。估算按执行项逐个调用计算，不等于实测减少的 HTTP 请求数。过滤字节量按 UTF-8 正文计算。统计仅在本地按需展示。

默认不向模型提供 `filter`。若需要关键词搜索，可在启动 Pi 前设置环境变量 `PI_LOCAL_BATCH_FILTER=1`。只有开启后模型才可以在单项请求里使用下列参数。搜索会丢弃未命中的行，不能用于证明范围以外的内容不存在。

```json
{"items":[{"path":"app.log","filter":{"contains":"timeout","context":1,"maxLines":20}},{"path":"server.log","filter":{"contains":"error"}}]}
```

在 read_batch 的每项或 batch 的 read/bash 操作上设置 filter（与 args 同级）。关键词按不区分大小写的字面量匹配，context 默认 0、最多 5，maxLines 默认 40、最多 200。仅返回命中摘要、行号、选中行和截断提示。搜索范围是原生工具已返回的片段。错误输出不过滤。未设置 filter 时保留原有结果。
