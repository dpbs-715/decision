# Decision

[English](../README.md) · **简体中文**

Decision 帮助开发者和 AI Agent 把模型判断转化为可以在本地验证和调整的决策。

**模型负责判断，规则负责决策，调用方负责行动。** 你可以先问一个问题，再把验证过的判断标准和规则保存成一份可复用的 **Recipe**。

> **Decision 1.1。** CLI 和 SDK 支持 [TypeSafe Jev](https://docs.typesafe.ai/) 文本判断，可选原生批量判断与自动并发，还支持实验性图片输入。`--preview`、`simulate`、`test`、`replay`、`eval score` 和 `eval compare` 都可以离线使用。

## 安装

需要 Node.js 24 或更高版本。全局安装 CLI 后，可以不配置 API Key 直接预览请求：

```sh
npm install -g @decision-cli/decision
decision --help
printf '%s\n' '"The search API takes eight seconds."' | \
  decision check 'Is the response slow?' --input - --preview \
    --model jev-1.16.0 --allow-fields item.text
```

使用 SDK 时，在项目内执行 `npm install @decision-cli/decision`。下文使用 `pnpm -s decision` 或 `examples/` 的示例需要源码仓库。全局安装后可直接执行 `decision`，并指定自己的文件。

## Agent 技能

[Decision 技能](../skills/decision/SKILL.md)指导 Agent 离线测试规则、预览请求、按授权执行、回放和评估。兼容的 Agent 可通过本仓库中的 `.agents/skills/decision` 发现它。其他技能库可以从固定的 Git 版本复制或同步完整的 `skills/decision/` 目录，也可以从已安装的 1.1 及以上版本中复制 `node_modules/@decision-cli/decision/skills/decision/`。安装 npm 包不会自动注册技能。请在使用 Decision 的项目中运行 CLI，不要在技能目录中运行。

## 离线试用

在仓库根目录用 Node.js 24 运行示例。无需安装依赖、配置 API Key 或联网。

```sh
node examples/knowledge-search.ts
```

假设用户问：「如何防止库存超卖？」三篇候选笔记的相关性概率如下。示例用**同一份模拟判断**分别执行三种策略：

| 笔记 | 只排序 | ≥ 0.70 为匹配 | 再加上 ≤ 0.30 为不匹配 |
| --- | --- | --- | --- |
| 库存原子扣减 | 第 1 名（0.97） | 匹配 | 匹配 |
| 事务隔离基础 | 第 2 名（0.63） | 不匹配 | 不确定 |
| Git 分支管理 | 第 3 名（0.12） | 不匹配 | 不匹配 |

只排序时，不判断笔记是否匹配。使用单阈值时，0.63 低于合格线，会被拒绝。使用双阈值时，它会单独保留，供后续确认。即使要求返回两篇匹配的笔记，也只有第一篇符合条件，Decision 不会拿不确定的结果凑数。

这些阈值只是示例，Decision 不预设通用合格线。缺少判断属于错误，不能当成不匹配。保留原始概率后，调整策略不需要重新请求模型。

## 模拟运行 Recipe

使用 pnpm 10 安装依赖。安装完成后，两个命令都可以离线运行：

```sh
pnpm install --frozen-lockfile
pnpm -s decision simulate examples/knowledge-search --input examples/knowledge-search/items.json
pnpm -s decision test examples/knowledge-search
```

示例 [Recipe](../examples/knowledge-search/recipe.yaml) 配置了 `rejected: 0`，所以模拟结果中有一篇匹配、一篇不确定，不匹配组为空。`total` 仍统计全部三篇笔记。调整阈值后，用[同一份模拟数据](../examples/knowledge-search/items.json)重跑就能看到差异。

- 可以传入只有一个 `recipe.yaml` 或 `recipe.json` 的目录，也可以直接指定文件。使用单个文件时，`test` 还需要 `--cases <文件>`。用 `--input -` 或 `--cases -` 从标准输入读取数据。
- [v1 规范](../schemas/recipe.v1.json) 定义了离线格式。每个对象必须提供全部已声明的判断项，不能多传。ID 可选，提供时不能重复。
- 在[测试用例](../examples/knowledge-search/tests.yaml)中，`judgments` 检查单个对象在分组限量前的决策，`items` 检查最终批量结果。`expect` 只检查声明的字段，数组检查长度和顺序。可选的 `tolerance` 对判断数值、指标值、覆盖率和分母生效，不放宽排名或序号。
- CLI 向标准输出写入 JSON。退出码 `0` 表示成功，`1` 表示断言未通过或执行出错，`2` 表示参数或数据无效。不匹配和不确定不算执行失败。

### 在终端阅读结果

`simulate`、`test`、`replay`、`eval` 和七个模型命令（包括预览）支持 `--format table` 与 `--format text`。默认仍输出 JSON，只有 JSONL 支持 `--stream`。

```sh
pnpm -s decision simulate examples/knowledge-search --input examples/knowledge-search/items.json --format table
pnpm -s decision test examples/document-review --format text
```

表格会显示原始序号、组内排名、原始判断和决策。文本格式每条结果一行。各组数量按**限量后**的结果计算，`total` 统计全部输入。多标签对象可能出现在多个组中。两种格式都会显示错误和部分执行的覆盖范围，退出码不随格式变化。

### 按名称注册 Recipe

在仓库根目录显式创建项目标记，再注册示例目录：

```sh
mkdir -p .decision
pnpm -s decision recipe validate ./examples/knowledge-search
pnpm -s decision recipe add ./examples/knowledge-search --name notes
pnpm -s decision recipe list
pnpm -s decision recipe show project:notes
pnpm -s decision test project:notes
pnpm -s decision simulate project:notes --input examples/knowledge-search/items.json
pnpm -s decision recipe remove project:notes
```

- 项目注册默认使用 **Link（链接）**。修改项目内原始 Recipe 文件后，下次调用即生效。移除链接不删除源文件。目标丢失时直接报错，不会改用其他文件。
- `recipe add ./examples/knowledge-search --scope global --name notes` 默认使用 **Copy（副本）**，只保存定义。添加或更新时传 `--include-tests` 才会包含已校验的配套用例。`recipe update global:notes ./examples/knowledge-search` 会先验证新内容，再替换旧版。每次更新想保留用例时都要传 `--include-tests`。可通过 `--mode copy` 或 `--mode link` 改变默认方式。
- `run`、`simulate`、`test` 和 `replay --recipe` 均可使用注册名。两处都有 `notes` 时，必须指定 `project:notes` 或 `global:notes`。要使用同名目录，请写 `./notes`。`list` 展示注册时的信息，`show` 和 `validate` 读取当前定义。
- CLI 从工作目录向上查找最近的 `.decision/`，最多查到 Git 根目录，不合并嵌套项目。`--project <根目录>` 要求目标已存在项目标记。发现过程不会自动初始化项目，也不会把用户目录下的 `~/.decision/` 当作项目。
- SDK 仅在明确指定时加载项目。`loadRecipe('project:notes', { project: '/path/to/project' })` 成功时返回已校验的 `recipe`，可传给 `simulate` 或 `client.run`。

### 评分、选项与多条规则

```sh
pnpm -s decision simulate examples/document-review --input examples/document-review/items.json
pnpm -s decision test examples/document-review
pnpm -s decision test examples/issue-triage
```

[文档审核](../examples/document-review/recipe.yaml)把四项 1～5 分的评分按 40%、30%、20%、10% 加权。输入 4、5、3、4 时，综合分是 **4.1**。受众 `audience` 必须从 `public` 和 `internal` 中选择。即使面向公众的文档已达到发布分数，只要更高优先级的风险检查还不确定，就不能直接建议发布。

[工单分类](../examples/issue-triage/recipe.yaml)独立判断每个标签。同一条工单可以同时命中 `performance` 和 `backend`，而 `security` 仍然不确定。

| 决策模式 | 输出 |
| --- | --- |
| 不指定 | `items` 保留原始判断和已定义的指标，不额外下结论。 |
| `boolean` | `groups` 分开返回匹配、不确定和不匹配的对象。 |
| `single` | `single.matched` 按业务标签分组，另有 `conflict`、`uncertain` 和 `no_match` 三种状态。优先级数值越大越优先，默认 0。 |
| `multiple` | `multiple` 先按标签、再按布尔结果分组，各组独立排序和限量。 |

用 `all`、`any` 和 `not` 组合条件。比较支持 `eq`、`ne`、`lt`、`lte`、`gt`、`gte` 和包含两端的 `between: [下限, 上限]`。选项仅支持 `eq` 和 `ne`。对于有标签的决策，`rule_hits` 列出优先级处理前所有命中规则的序号，从 0 开始。

数值指标支持 `sum`、`average`、`weighted_average`、`min` 和 `max`。可以为每个输入显式指定 `min_max` 或 `divide_by_max` 归一化。`count` 和 `ratio` 使用 `conditions` 列表。指标只能引用原始判断，不能引用其他指标。

漏传判断项属于输入错误。显式传 `null` 表示模拟该值不可用，此时输入会标记为不完整。默认情况下，受影响的指标不返回数值。设置 `missing: { policy: ignore, min_coverage: 0.8 }` 后，有效权重达到 80% 时可以用剩余数据重算。如果决策依赖的值仍然不可用，模拟会报错，不猜测结论。

## 不写 Recipe，直接提问

可以从一段文本开始。下面的示例只预览请求，不需要 API Key：

```sh
printf '%s\n' '"The search API takes eight seconds."' | \
  pnpm -s decision check 'Is the response slow?' --input - --preview \
    --model jev-1.16.0 --allow-fields item.text --accept 0.7 --reject 0.3
```

| 命令 | 执行后得到什么 |
| --- | --- |
| `check <问题>` | 一个概率。可以同时指定 `--yes` 和 `--no` 描述两种情况。 |
| `choose <问题> --options client,server` | 一个选项和概率分布。可用 `--exists <问题>` 单独判断是否有任何选项适用。 |
| `score <问题> --level Clear --level Delayed --level Blocked` | 从 0 到 2 的分数，保留小数。按从低到高的顺序提供 2～10 个等级描述。 |
| `classify --labels performance,security` | 每个标签各自的概率。设置阈值后，多个标签可以同时命中。 |
| `rank <查询>` | 按相关性排序的候选。除候选字段外还需授权 `context.query`。 |
| `ask <问题文件>` | 多个有名称的判断，每项独立绑定字段，无需填写 Recipe 名称、版本或本地规则。 |

前五个命令接受字符串、`.txt` 文件、结构化对象、同类型数组，或每行一个字符串或对象的 `.jsonl` 文件。标准输入使用 JSON 或 YAML，上限 32 MiB。字符串映射到 `item.text`；结构化对象用 `--fields` 选择文本、`--image-fields` 选择图片，每个选中的字段还需另行授权。`check`、`score`、`classify` 和 `rank` 默认不下结论，指定 `--threshold N` 或成对的 `--accept 上限 --reject 下限` 才会应用规则，两端都包含边界值。

`check`、`choose`、`score`、`classify` 可用 `--criteria <文件>` 替代内联判据。对应 JSON 或 YAML 对象分别包含 `true` 和 `false`、`options` 和可选的 `exists`、`levels`、`labels`。可用[自定义标签问题](../examples/issue-triage/labels.yaml)说明每个标签的含义。判据文件不能授予外发权限。

想同时提出不同类型的问题，可以使用[问题文件](../examples/issue-triage/questions.yaml)与[输入数据](../examples/issue-triage/input.json)。前两个问题共享一次请求，评分问题只能看到摘要，因此单独发送。

```sh
pnpm -s decision ask examples/issue-triage/questions.yaml --preview \
  --input examples/issue-triage/input.json --model jev-1.16.0 \
  --id-field id --allow-fields item.title,item.summary
```

## 预览模型请求

使用[原始候选数据](../examples/knowledge-search/input.json)，而不是模拟判断。下面的命令在本地生成实际请求体，不读取 API Key，不创建证据文件，也不访问模型：

```sh
pnpm -s decision run examples/knowledge-search --preview \
  --input examples/knowledge-search/input.json --model jev-1.16.0 \
  --id-field id --return-fields title,path \
  --allow-fields context.query,item.title,item.summary
```

示例会生成三次请求。每次只能看到查询、单篇笔记的标题和明确提供的摘要，ID 和路径留在本地。不传 `--allow-fields` 时，命令会列出所需字段名，以退出码 `4` 结束，不打印输入值。授权后，预览**会显示获准发送的值**，请注意保护预览结果。

如果只想排序，不需要 Recipe 和阈值，可以传入候选数组。`--fields` 只选择文本字段，不代表授权外发。

```sh
printf '%s\n' '[{"id":"A","title":"Atomic stock updates"}]' | \
  pnpm -s decision rank 'How do I prevent overselling?' --input - --preview \
    --model jev-1.16.0 --id-field id --fields title --allow-fields context.query,item.title
```

本地搜索不应该依赖模型。[调用方示例](../examples/knowledge-search/local.ts)先在本地匹配标题，单独报告语义搜索是否可用。以下命令不需要安装 SDK，也不联网：

```sh
node examples/knowledge-search/local.ts 'Atomic stock'
```

### 账号与 Profile

Profile 用来选择模型和密钥来源，不授予任何字段外发权限。要使用系统凭据存储，在隐藏输入提示中填写密钥，然后设置默认 Profile：

```sh
decision auth add work
decision profile add work --model jev-1.16.0 --auth work
decision profile use work
decision profile current
```

| 密钥来源 | 行为 |
| --- | --- |
| `env` | 读取进程环境变量 `TYPESAFE_API_KEY`。显式指定 `--model` 和旧版只配置模型的 Profile 默认使用该方式。 |
| `env-file` | 从已有的 `~/.decision/.env` 中只读取 `TYPESAFE_API_KEY`，不查找项目目录。必须显式选择这个明文来源，不会自动回退。macOS/Linux 上请先执行 `chmod 600 ~/.decision/.env`。 |
| `work` 等小写别名 | 使用系统凭据存储。如果存储不可用或被锁定，操作会失败，不会自动改用其他来源。 |

如果已有用户级 `.env` 文件，可以直接引用，无需导入或复制密钥：

```sh
pnpm -s decision profile add personal --model jev-1.16.0 --auth env-file
pnpm -s decision profile use personal
pnpm -s decision run examples/knowledge-search --preview \
  --input examples/knowledge-search/input.json --allow-fields context.query,item.title,item.summary
```

- 单次调用可用 `--profile <名称>` 或 `--model <版本> [--auth <来源>]` 覆盖默认配置。两者都不传时，CLI 先使用用户批准的项目默认配置，再使用 `profile use` 设置的全局默认配置。预览不读取或验证密钥。
- 可在 `~/.decision/projects.json` 中为项目的实际根目录指定 Profile 与字段上限，例如 `{"/path/to/project":{"profile":"work","allowedFields":["item.title"]}}`。仓库自身不能选择凭据或扩大权限。SDK 使用 `Client.fromProfile(undefined, { project: '/path/to/project' })` 显式加载该绑定。
- `profile list`、`show`、`update`、`remove` 管理 `~/.decision/profiles.json`。删除当前默认 Profile 会清空默认选择。Profile 只保存引用，不保存 API Key。
- `auth add` 和 `auth update` 除了隐藏输入，还支持 `--stdin`、`--from-env`、`--from-env-file`。导入不会删除原文件。不要把密钥写入命令行参数。`auth list` 只读取别名索引，`auth remove <别名>` 拒绝删除仍被引用的凭据。
- 要限制所有 CLI 调用可发送的字段，可在 `~/.decision/permissions.json` 中写入 `{"allowedFields":["context.query","item.title","item.summary"]}`。`profile add` 和 `update` 支持 `--limit-fields` 进一步收窄范围。每次调用仍须指定 `--allow-fields`。

### 执行与回放

- **真实调用可能产生费用。** 确认数据和目标后，才将 `--preview` 换为 `--execute`。CLI 在校验通过后才读取所选凭据。目标固定为 `https://api.typesafe.ai/v1/systemone`，禁止重定向。每次调用都会重新生成计划。
- 每个在线判断都要显式绑定 `state`。默认只有同一对象上绑定完全相同的问题才共享请求。评分项需要 2～10 个有序 `levels`，从 `scale.min` 到 `scale.max` 每一级提供一个描述。适配器会把模型从零开始的分数加上 `scale.min`，不取整。预览不验证实际 Token 上限。
- 默认严格模式下，发生请求失败就不交付最终决策。`--best-effort` 保留成功对象的原始序号并报告失败项，部分成功时退出码为 `3`。已确认未建立连接、明确限流或过载时，默认最多额外重试两次，`--retries 0` 可禁用。响应丢失不自动重试。
- 先创建目录，再为执行命令加上 `--record records/search.jsonl` 或 `--record-dir records`。首个请求前会排他创建文件，已有文件不覆盖。证据包含 Recipe、ID、过滤前的判断和执行信息。请妥善保管，不要将密钥或业务样本写进 Recipe 或 ID。
- `pnpm -s decision replay records/search.jsonl --recipe examples/knowledge-search` 无需凭据即可重新计算。省略 `--recipe` 时使用原定义。允许调整阈值、指标、排序和限量，但不能更改判断项。回放不恢复本地回传字段。
- `replay` 默认要求原任务成功。指定 `--allow-partial` 后，可从中断或部分失败的任务中复用已验证的成功项，报告缺失序号并以 `3` 退出，不补调模型。文件被截断、校验失败、ID 或序号冲突时，即使开启部分回放也会拒绝。

### Jev 原生批量判断

`--batch-size`（SDK：`batchSize`）指定**每次请求最多容纳多少个候选**，不限制返回结果数。省略或设为 `1` 时沿用逐条请求格式，设为 `auto` 或大于 1 的整数时启用原生批量判断。下面的例子会为 3 个候选生成 3 个判断，合并为 1 次请求：

```sh
pnpm -s decision run examples/knowledge-search --preview \
  --input examples/knowledge-search/input.json --model jev-1.16.0 \
  --id-field id --return-fields path --batch-size auto --concurrency auto \
  --allow-fields context.query,item.title,item.summary --retries 0
```

两个选项**独立生效**，默认值都是 `1`。可以只为其中一个指定数字。例如，`--batch-size auto --concurrency 2` 会自动分批，同时最多执行两批。只传 `--concurrency auto` 不会改变请求结构。

| 单个输入的候选数 | `--batch-size auto` | `--concurrency auto` |
| ---: | ---: | ---: |
| 1～100 | 30 | 4 |
| 101～300 | 50 | 8 |
| 301 及以上 | 100 | 16 |

这些是上限，不保证耗时或费用。预览中的 `schedule.batch_size`（仅原生批量模式）和 `schedule.concurrency` 是选定的上限。`schedule.effective_concurrency` 是分批后可同时工作的任务数，实际启动还受速率限制。例如，300 条短文本每批 50 条，共 6 批，并发上限虽为 8，实际最多只需 6 个任务。评估按每个用例的候选数独立分批，预览显示最大用例的批量上限，所有用例共享按最大用例选定的并发上限。

- `rank`、其他快捷命令、`ask`、`run` 和在线评估都可以启用批量模式。所有判断的绑定必须完全相同（包括别名），至少要绑定一个候选字段。暂不支持图片和自定义 Provider。不兼容时会在执行前报错，不会自动改为更多次逐条请求。不同评估用例独立分批。
- 只有授权的上下文字段进入 `body.state`。每个 `body.questions.qN.instructions` 包含固定问题 `question` 和**单个**候选的授权字段 `candidate`，不会自动加入 ID 和本地回传字段。不要选用路径字段，也不要把私人路径写进获准外发的文本。预览时应同时检查 State 和问题。候选所处的位置变了，模型判断也可能变化，上线前请复测准确率。
- Decision 用请求 JSON 的 UTF-8 字节数保守估算输入 Token（`estimated_tokens`），计入判断标准、重复字段和共享上下文。每次请求按 64,000、每个问题连同上下文按 32,000 控制，按完整候选拆批。单个候选也放不下时，预检失败，不截断。这**不是**分词器实测值，也不能保证费用。原生批量模式还可以用 `--token-rate-limit N`（SDK：`tokenRateLimit`）限制单次请求及任意连续一秒内的估算输入量，重试也计入。请根据账号限额同时配置它和 `--rate-limit`，Decision 不会自动查询配额。
- 预览的 `total`、`judgment_count`、`requests.length` 分别统计候选、计划判断和计划请求。执行时依次统计候选、通过校验的回答和已发起的请求。`index` 是批内首个序号，`indices` 列出全批序号。每个请求的 `attempts` 和 `usage` 只统计一次，`item_distributions` 按原始序号和判断名保存分布。缺失或无效回答会让整个请求失败。仍逐项计算决策、记录证据，再统一稳定排序和限量。请求减少不保证 Token 用量、费用或耗时下降。

### 批量执行与 JSONL

下面只预览[三条合成工单](../examples/issue-triage/batch.jsonl)的调度计划，不发送请求：

```sh
pnpm -s decision check 'Does this report describe a slow response?' \
  --input examples/issue-triage/batch.jsonl --id-field id --fields title,summary \
  --model jev-1.16.0 --allow-fields item.title,item.summary --preview \
  --concurrency 2 --rate-limit 5 --timeout 10s --deadline 1m \
  --best-effort --format jsonl --stream --order input
```

预览只返回一份计划。执行时，`--concurrency` 指定同时处理的对象数（原生批量模式下是批次数，1～32，默认 1）。`--rate-limit` 按每秒请求数限制启动速度，重试也计入。单次尝试默认超时 10 秒。可选的总时限覆盖整个执行过程，包括排队和重试等待。时间单位支持 `ms`、`s` 和 `m`。

只用 `--format jsonl` 会等任务结束后再输出。加上 `--stream --best-effort` 后，每个完成的对象输出一条 `item`，最后输出一条 `summary`。默认按完成顺序输出，`--order input` 会等待前面的对象。每个并发任务最多保留一批待输出的对象，输出完成后再处理下一批。排序和分组限量需要全量结果，因此 `rank` 和带这些设置的 Recipe 不支持流式输出。首个请求前仍会完整校验所有输入。

第一次按 Ctrl+C 会取消在途任务并收尾记录，退出码为 `130`；第二次强制退出。达到总时限时退出码为 `5`。本地取消不保证远端已停止处理或免除费用。

## JavaScript 与 TypeScript SDK

可以从 `@decision-cli/decision` 导入 `simulate` 和 `test`，也可以调用 `new Client()` 上的同名方法。使用源码仓库时，先执行 `pnpm build`。SDK 直接接收对象，默认不查找本地配置。可显式使用 `Client.fromProfile('work')`，或用 `Client.fromProfile()` 加载用户默认配置。成功时使用 `result.client`，失败时查看 `result.error.code`。客户端固定已选模型、密钥来源和字段上限，执行时才读取密钥。

```js
import { simulate } from '@decision-cli/decision';

const result = simulate({
  schema_version: '1', name: 'search', version: '1.0.0',
  judgments: { relevance: { type: 'probability', question: 'Does the note help?' } },
  decision: {
    mode: 'boolean',
    when: { relevance: { accept: { gte: 0.7 }, reject: { lte: 0.3 } } },
  },
}, { judgments: { relevance: 0.63 } });

if (result.status === 'failed') console.error(result.error.code);
else if ('groups' in result) console.log(result.groups.uncertain.length); // 1
```

调用 `test` 时，成功得到报告后还要检查 `failed`。测试执行完毕不代表所有断言都通过了。

模型请求可用 `client.previewCheck(question, input, options)`、`previewChoose`、`previewScore`、`previewClassify(input, options)`、`previewRank(query, input, options)`、`previewAsk(questions, input, options)` 和 `preview(recipe, input, options)` 预览。对应的异步执行方法是 `check`、`choose`、`score`、`classify`、`rank`、`ask` 和 `run`。直接导入同名执行函数时，第一个参数传客户端配置，后面的参数与实例方法相同。

只有执行时才需要传入 `apiKey`。客户端的 `allowedFields` 是授权上限，每次调用仍须指定 `allowFields`。各快捷命令的选项分别为 `criteria: { true, false }`、`options` 和可选的 `exists`、`levels`、`labels`。`replay(path, recipe?)` 始终离线。

```js
import { Client } from '@decision-cli/decision';

const client = new Client({ model: 'jev-1.16.0' });
const plan = client.previewRank('How do I prevent overselling?', [
  { id: 'A', title: 'Atomic stock updates', path: 'notes/stock.md' },
], { fields: ['title'], idField: 'id', allowFields: ['context.query', 'item.title'],
  batchSize: 'auto', concurrency: 'auto', retries: 0 });
if (plan.status === 'success') console.log(plan.requests.length); // 1
```

所有模型方法都支持 `concurrency`、`rateLimit`、`timeoutMs`、`deadlineMs` 和 `signal`（传入 `AbortSignal`）。使用 `mode: 'best-effort'` 时，可以传入异步 `onItem` 回调逐项消费结果，选填 `order: 'input'` 指定输入顺序。SDK 仍会返回汇总结果。`replay(path, recipe, { allowPartial: true })` 开启部分回放。

### 接入自定义 Provider

将可信的 `Provider` 直接传给 `new Client({ model, provider })`。[离线示例](../examples/custom-provider.ts)使用合成答案，不需要 API Key 或网络：

```sh
node examples/custom-provider.ts
```

Provider 声明 `name`、`models`、`capabilities`（`probability`、`choice`、`score`）和可选的 `maxRequestBytes`。`execute(request, { signal, timeoutMs })` 收到模型名、已授权的 State 和按请求内编号组织的问题。单个概率判断可返回 `{ status: 'success', answers: { q0: { value: 0.9 } } }`。所有问题编号必须一一对应，评分直接使用 Recipe 量表。模型版本、用量、置信度和分布可选，缺失时不补造。

仅在确认可以安全重试时返回 `TEMPORARY_FAILURE`；如果请求可能已经执行，则返回 `EXECUTION_UNKNOWN`。运行时统一控制重试和取消。Provider 自行管理凭据与传输，不能同时传 `apiKey` 或 `fetch`。预览展示交给适配器的数据，图片字节替换为元信息；它不展示适配器内部发出的 HTTP 请求。回放仅读取已有判断，不执行适配器代码。CLI 和 Recipe 文件都不加载插件。

## 评估 Recipe

`eval` 可以一次完成生成预测、评分和基准对比。需要分开执行时，用 `eval run` 单独生成预测与证据。例如，盲测时可以让模型运行环境完全拿不到标准答案。

### 不调用模型，体验完整流程

[离线示例](../examples/evaluation/offline.ts)使用固定返回结果的 SDK Provider 和合成笔记，验证流程，不代表模型准确率。先保存 JSON 报告和证据，再用 CLI 对证据重新评分，第二步不需要原来的 Provider：

```sh
work=$(mktemp -d)
node examples/evaluation/offline.ts "$work/evidence.jsonl" > "$work/fixture.json"
pnpm -s decision eval score --evidence "$work/evidence.jsonl" \
  --gold examples/evaluation/gold.jsonl --format table
```

如果想检查三道题和三篇共享笔记将生成的九个请求，可以运行下面的**离线预览**：

```sh
pnpm -s decision eval examples/knowledge-search \
  --dataset examples/evaluation/dataset.yaml --candidates examples/knowledge-search/input.json \
  --gold examples/evaluation/gold.jsonl --model jev-1.16.0 \
  --allow-fields context.query,item.title,item.summary --preview
```

- **执行评估**：只有在确认允许发送这些字段并愿意承担模型调用费用后，才将 `--preview` 替换为 `--execute`。加 `--baseline <报告.json>` 和 `--config <门槛.yaml>` 可同时对比。结果包含 `score`、可选的 `comparison` 和最终的 `gate`。CLI 可使用评分报告或一键评估的 JSON 报告作为基准。是否记录证据由你决定。
- **单独生成预测**：使用 `eval run <recipe>`，沿用上面的数据集和模型选项，去掉 `--gold`，执行时必须指定 `--record <新文件.jsonl>` 或 `--record-dir <目录>`。JSON 结果包含 `predictions`。预览和单独生成预测都不使用内联答案。只有评分阶段使用 Gold，模型 State 与证据中都不包含它。
- **离线复用**：`eval --evidence <文件>` 或 `eval --predictions <文件>` 配合 `--baseline` 可以离线评分并对比。使用评估证据时，`--recipe <recipe>` 可以修改阈值、排序和限量，不能改变判断问题。运行未完成但证据文件完整时，需显式加 `--allow-partial`。普通 `replay` 不会把多道题的排名合在一起。
- **预测类型**：带排序的普通列表或布尔分组默认生成 `ranking`，分别使用所有对象或 `accepted` 组。候选 `id` 在每题内必须唯一。原始排名取过滤和限量之前的结果。其他题型每题一个对象：布尔、单结论和多标签规则分别生成 `decision`、`choice` 和已接受的 `labels`；无分组的单个判断生成 `choice` 或数值 `score`。可以用 `--prediction` 显式指定兼容类型，工具不会根据 Gold 选择类型。
- **执行状态**：所有题目共用并发上限、限速和总时限。使用 `--best-effort` 时，只要某题有候选判断失败，这道题就不能计分，不会被视为空排名。执行错误、部分完成（`3`）、总超时（`5`）和取消（`130`）的退出码优先于质量验收。

SDK：`client.previewEvaluation(recipe, dataset, options)`、`client.runEvaluation(recipe, dataset, { allowFields, record })` 和 `client.evaluate(recipe, dataset, { allowFields, gold, scoring, baseline })`。后两者会执行选定的 Provider。离线时，`replayEvaluation(path, recipe?, { allowPartial }?)` 返回预测，`scoreEvidence(path, gold, { recipe, dataset, scoring, allowPartial })` 返回评分报告。两个离线函数的选项对象均可省略。

### 对已有预测评分与对比

`eval score` 对照标准答案（Gold）为已有预测评分，不调用模型、不读取 Profile。`eval compare` 按用例 ID 对齐两份保存的 JSON 报告，检查输入、答案和指标口径是否一致。两个命令默认输出 JSON，也可以用 `--format table` 或 `--format text` 阅读结果。

在源码仓库里，用同一份[标准答案](../examples/evaluation/gold.jsonl)分别评估[基准方案](../examples/evaluation/baseline.jsonl)和[候选方案](../examples/evaluation/candidate.jsonl)：

```sh
reports=$(mktemp -d)
for name in baseline candidate; do
  pnpm -s decision eval score --predictions "examples/evaluation/$name.jsonl" \
    --gold examples/evaluation/gold.jsonl --dataset examples/evaluation/dataset.yaml \
    --candidates examples/knowledge-search/input.json > "$reports/$name.json"
done
pnpm -s decision eval compare "$reports/baseline.json" "$reports/candidate.json" \
  --config examples/evaluation/gates.yaml --format table
```

两个方案的**首位命中率（Hit@1）都是 50%**，但新版答对了 `stock`，却答错了原本正确的 `git`。[示例门槛](../examples/evaluation/gates.yaml)要求 Hit@1 不得出现退化，因此报告显示 `failed`。加上 `--require-pass` 后，未通过或无法确认通过时退出码为 `6`，没有配置门槛时为 `2`。这个选项不改变分数，工具也不会自动更新基准。

### 输入与结果解读

- 使用 JSON/YAML 数组或 JSONL 文件，`id` 必须是唯一的字符串。未指定数据集时，以 Gold 文件为用例清单。预测不需要模型专属字段。例如 `{"id":"q1","ranked_ids":["a","b"]}` 可以和 `{"id":"q1","relevant_ids":["b"]}` 对照评分。
- `relevant_ids` 表示完整的相关候选集合，`[]` 明确表示无正确候选。分级标注使用 `relevance: {a: 0, b: 2}`，未列出的候选视为未知，除非声明 `complete: true`。第一名未标注、第二名已知相关时，Hit@1 未知，Hit@3 仍算命中。空排名、预测缺失、执行失败、用例未标注分别统计。
- 其他题型支持 `decision`（`accepted`、`rejected`、`uncertain`）、`choice`、无序 `labels` 或数值 `score`。评分题标准答案可以是精确值或闭区间。无法计算的指标为 `null`，不补 0。每个指标都保留分母、未知数量和覆盖率。
- 评分时 `--config` 支持 `k`（默认 `[1, 3]`）、`relevance_threshold`（默认 `1`）和 `gates`。对比门槛支持按指标名配置 `minimum`、`min_coverage`、`max_drop` 和 `max_regressions`。在对比配置中指定相对于配置文件的 `baseline` 路径后，只需传入当前报告；可用 `--baseline <文件>` 临时覆盖。
- 可选的[数据集](../examples/evaluation/dataset.yaml)声明 `split: development` 或 `holdout`、用例 ID、上下文以及共享候选或逐题 `items`。每题可使用内联 `expected` 或独立 Gold 文件，不能重复提供。生成预测时用 `inputFingerprint({ context, items })` 计算并保存 `input_fingerprint`。没有输入指纹仍可临时评分，但不能通过正式相对验收。追加用例影响固定门槛，相对门槛只检查原题。

SDK 导出 `scorePredictions(predictions, gold, options?)`、`scoreDataset(dataset, predictions, gold?, options?)`、`inputFingerprint(input)` 和 `compareReports(baseline, current, gates?)`，直接接收对象。用于对比的评分报告应保存为 JSON，而不是渲染后的表格。

## 对比图片（实验性功能）

[布局检查示例](../examples/layout-review/recipe.yaml)将同一张参考图与每张截图分别比较。先在内存中生成两个合成面板，检查请求计划，**不发送图片**；再用模拟判断测试决策阈值：

```sh
node examples/layout-review/preview.ts
pnpm -s decision test examples/layout-review --format table
```

在 Recipe 或问题文件中用 `image` 声明图片字段。快捷命令可用 `--image-fields screen` 选择图片，配合 `--fields` 选择文本；也可直接传入单张图片描述对象，对应 `item.image`。必须明确声明图片来源，普通字符串不会触发文件读取或 URL 下载。

| 来源 | 输入值 |
| --- | --- |
| 本地文件 | `{ "type": "image", "source": "file", "path": "panel.png" }` |
| Base64 | `{ "type": "image", "source": "base64", "data": "..." }`（标准编码，保留必要的填充） |
| Data URL | `{ "type": "image", "source": "data-url", "data": "data:image/png;base64,..." }` |
| SDK 内存 | `{ type: 'image', source: 'bytes', data: bytes }`（`Uint8Array`、Node `Buffer` 或 `ArrayBuffer`） |

每个图片字段的路径都要**同时**列入 `--allow-fields` 和 `--allow-images`。读取本地图片还要逐个指定 `--allow-image-file`，支持绝对路径或相对于工作目录的路径。准备好自己的 `reference.png` 和 `panel.png` 后，可以这样预览：

```sh
printf '%s\n' '{"context":{"reference":{"type":"image","source":"file","path":"reference.png"}},"items":[{"screenshot":{"type":"image","source":"file","path":"panel.png"}}]}' | \
  pnpm -s decision run examples/layout-review --input - --model jev-1.16.0 --preview \
    --allow-fields context.reference,item.screenshot --allow-images context.reference,item.screenshot \
    --allow-image-file reference.png --allow-image-file panel.png
```

SDK 对应选项为 `imageFields`、`allowFields`、`allowImages` 和 `allowImageFiles`。评估数据集必须内嵌图片，不接受可能指向不同内容的文件路径，以便输入指纹绑定实际内容。自定义 Provider 需通过 `imageFormats: ['png', 'jpeg']` 明确声明支持的格式，收到的是经过校验的图片字节，不是路径。

[Jev 图片能力](https://docs.typesafe.ai/images.md)仍在实验阶段。仅支持静态 PNG/JPEG，宽高分别为 280～1568 像素，单图不超过 16 MiB。Decision 对 32 MiB 请求体上限做保守预检，无法提前核实服务端处理后的大小和 Token 数。不自动缩放、不下载远程图片、不做 Box 定位。预览只展示图片格式、尺寸和字节数。执行时发送原始文件字节，可能包含元数据，请先清除隐私信息。证据只记录判断，不保存图片内容。

## 离线导出 Recipe

```sh
work=$(mktemp -d)
pnpm -s decision check 'Does the issue describe a delay?' --accept 0.8 --reject 0.2 \
  --export-recipe "$work/delay.yaml"
printf '%s\n' '{"judgments":{"probability":0.6}}' | \
  pnpm -s decision simulate "$work/delay.yaml" --input - --format table
```

结果为 `uncertain`。七个模型命令都支持 `--export-recipe <新文件.yaml|新文件.yml|新文件.json>`，导出时**不传**输入、权限、模型或执行模式。独立判据文件的内容会内嵌到定义中，检索的实际查询替换为 `context.query`，不会覆盖已有文件。分享前仍要检查问题和判据中的自由文本，自动检查无法识别其中的所有秘密。

SDK 使用 `exportRecipe({ command: 'check', question: 'Does the issue describe a delay?', options: { accept: 0.8, reject: 0.2 } })`，成功时返回已校验的 `recipe`。也可以直接传入 Recipe 或 `{ command: 'ask', questions }`。

需要宿主自定义逻辑时，用 `client.runWithDecision(recipe, input, decide, options)` 显式传入可信同步函数，代替 Recipe 内的决策规则。函数收到对象序号、可选 ID、判断值和计算指标的副本，返回 `accepted`、`uncertain` 或 `rejected`。这不是沙箱，配置文件不能加载该函数。自定义决策不能导出或离线恢复，因此请求录制时会在执行前被拒绝。

## Recipe 描述什么？

一份 Recipe 可以从一个问题开始，按需增加计算和决策规则：

1. **输入**：任务共享的上下文（Context）和逐个判断的对象（Items）。
2. **判断**：每个问题能看到哪些字段，如何判断真假概率、选择选项或评定等级。
3. **计算与决策**：在本地计算指标，按明确的阈值和组合条件得出单个或多个结论。
4. **结果**：按结论分组、排序、限制返回数量，保留与原始对象的关联。

例如，检索笔记时，共享上下文是用户的问题，每个对象是一篇候选笔记。换成 Issue 分类时，共享上下文可以是项目背景，每个对象是一条 Issue。两者不需要各自实现一套模型调用、重试和评估逻辑。

## 数据边界

- 调用方负责采集数据、选择候选对象和执行后续操作。Decision 不主动扫描知识库、连接业务数据库或改写原始内容。
- 选择字段和授权外发是两件事。Recipe 不能扩大权限，配置了 API Key 也不代表允许发送数据。图片需要单独授权。
- 声明式 Recipe 不执行任意脚本。模型不兼容或调用失败时，不自动切换服务。
- 执行证据按需保存，默认不记录输入正文、图片和凭据。评估标准答案只用于评分，不参与模型判断。

## 兼容性与退出码

使用 `decision --version`（或 `-v`）查看已安装的包版本。自动化流程建议固定具体版本，便于复现结果。源码可能包含尚未发布的改动，测试源码构建时请同时记录 Git 版本。

| 接口或文件 | 版本与兼容性 |
| --- | --- |
| SDK | 公开 ESM 导出和 TypeScript 类型跟随 npm 包版本。请从 `@decision-cli/decision` 导入，不要依赖 `dist` 内部路径。根据 `status` 判断结果类型后再读取相应字段。 |
| CLI | JSON 和 JSONL 跟随包版本。程序读取 stdout，兼容新增的输出字段，根据 `status` 和 `error.code` 处理结果，不解析英文消息。JSONL 执行输出 `item` 记录，最后是 `summary`；缺少汇总的流不完整。帮助、版本、表格和文本面向人阅读。 |
| Recipe | `schema_version: '1'` 表示格式版本，`version` 是作者维护的业务版本。包内 Schema 的导入路径为 `@decision-cli/decision/schemas/recipe.v1.json`。 |
| 执行证据 | 普通运行的头部版本为数字 `version: 1`，评估为 `version: 'evaluation-v1'`。原生批量模式分别使用 `'batch-v1'` 和 `'evaluation-batch-v1'`，需要使用支持批量模式的版本读取。旧版普通 v1 未声明 Provider 时按 TypeSafe 处理。即使部分回放也要保留 JSONL 原始字节和末尾换行。 |
| Prediction 与 Gold | v1 采用上文的严格记录格式，不逐行添加版本字段。ID 必须稳定且唯一。不要编造缺失字段、分数或输入指纹。 |
| 评估 | 数据集、评分和对比报告均使用 `schema_version: '1'`。用完整报告对比，保持数据集划分、输入、答案和指标定义一致。评估执行成功不等于质量验收通过。 |

不要通过改写版本号来绕过校验。定义或格式不兼容时，保留原始文件，使用对应的生成工具重新生成。证据摘要只能检查内容是否变动，不能证明来源可信。

| 退出码 | 含义 |
| ---: | --- |
| 0 | 正常完成，包括业务否定或不确定。未指定 `--require-pass` 时，门槛未达标本身不算执行错误。 |
| 1 | 执行失败、断言失败、输出或写入失败、内部错误。 |
| 2 | 命令参数、输入或配置错误，包括指定 `--require-pass` 但没有配置门槛。 |
| 3 | 只得到部分结果，或执行了部分回放。 |
| 4 | 字段未授权、凭据或访问权限错误。 |
| 5 | 超过整个任务的总时限，不是某一次请求超时。 |
| 6 | 评估执行完成，指定了 `--require-pass`，但验收失败或无法确认通过。 |
| 130 | 用户通过 Ctrl+C 取消。 |

## 开发

使用 Node.js 24 和 pnpm 10：

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

默认测试使用合成数据和模拟传输，不需要 TypeSafe 账号。

在源码仓库里单独运行以下验收检查：

```sh
pnpm verify:package
pnpm verify:batch
pnpm verify:soak 60
```

安装包检查会运行 `npm pack`，逐一核对文件清单，再用 pnpm 将本地安装包离线安装到临时项目，要求本机已缓存依赖包和依赖元数据。它会执行 CLI、编译外部 TypeScript 示例并运行安装后的 SDK。若 `dist` 中存在过期文件，打包会停止，请先核对再清理。验收不会发布包。

[稳定性自动化验收](../.github/workflows/stability.yml)覆盖 Linux、macOS 和 Windows。`pnpm verify:package npm` 和 `pnpm verify:package pnpm` 使用本地安装包，从公共仓库下载依赖，不需要真实模型或个人 Profile。系统凭据存储实测独立于默认测试：只有你允许在系统存储中新增、更新和删除一个随机测试别名时，才在构建后运行 `node scripts/verify-keyring.mjs --temporary-entry`。测试使用合成值，并把 Decision 配置隔离到临时目录。

批量检查启动 5 个独立的 Node 进程，每个进程将 V8 老生代上限设为 256 MiB，以并发 8 处理 10,000 条合成数据，按输入顺序逐项输出、记录证据并回放。峰值 RSS 是整个进程的内存，不只是 JS 堆。耗时不含网络和真实模型响应。流式输出仍会保留输入计划和汇总结果。

持续运行检查在同一进程内复用同一个客户端，运行 10～3600 秒（默认 60 秒），验证有序交付、取消、部分回放和取消监听器清理。对比开始和结束阶段强制回收后的堆内存，若增长达到 16 MiB 则本项合成测试失败。通过不代表所有工作负载下的内存都保持不变。

`docs/` 以外的仓库内容一律使用英文。变更示例或已支持的功能时，请同步更新中英文 README。

## 许可证

[MIT](../LICENSE)
