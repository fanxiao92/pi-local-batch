# pi-local-batch

适用于 Pi 1.10.0 的用户级扩展。适合高延迟远程模型，也可与本地模型使用。无需 Magpie、单独的 API Key 或项目配置。模型需支持函数调用。

## 安装

将包解压到固定位置，在上一级目录运行 `pi install ./pi-local-batch`，保留这个目录。已有会话输入 `/reload`，再执行 `/local-batch` 查看状态。移除时用 `pi list` 找到安装路径，运行 `pi remove <安装路径>`。单次禁用可用 `pi --exclude-tools read_batch`。

## 使用

直接告诉 Pi “比较 a.txt 和 b.txt 的前 30 行”，工具说明会引导模型优先合批。模型仍决定如何调用，无法把先后两轮已经发出的调用重新合并。

```json
{"items":[{"path":"a.txt","limit":30},{"path":"b.txt","offset":1,"limit":30}]}
```

- read_batch 每次最多 8 项，4 路本地并发。可重复指定同一文件的不同区间，行号从 1 开始。每项经当前会话的 read 工具执行，保留权限检查和钩子，结果按输入顺序一次返回。read 不可用时无法读取。
- 正文共约 32,000 个 UTF-16 单元，按项均分，另有标题和截断标记。图片请用 read。只重试失败或被截断的片段。远端仍会收到选中的文本。
- `/local-batch code` 在当前会话开启 Pi 内置 codemode。适合本地筛选、汇总和有超时的状态检查。脚本可调用 Pi 允许的其他工具，包括已启用的写入工具。仅需批量阅读时无需开启。要在启动时启用，使用 `pi --tools +codemode`。
- 如需测试源码，运行 `node --test test/*.test.mjs`。CLI 测试默认使用 Pi 的用户安装目录，也可设置 PI_TEST_CLI 指定 cli.js。测试仅使用本地模拟服务。
