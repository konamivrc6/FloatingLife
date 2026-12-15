# 分支状态

状态栏常驻当前 Git 分支。左边一格是同步状态，右边一格是分支名，按分支名规则染色。

## 分区规则

两格从左到右：

| 格 | 内容 | 颜色 |
|---|---|---|
| 左 | `已同步` / `未同步` | 已同步不设颜色，跟随主题的 `statusBar.foreground`；未同步红 `#E05561` |
| 右 | `$(git-branch) 分支名` | 按下表规则取第一条命中的 |

分支名规则，优先级从高到低，关键词大小写不敏感：

| 优先级 | 命中条件 | 默认色 | 出处 |
|---|---|---|---|
| 1 | 含 `main` | `#E05561` 红 | `floatinglife-markdown-highlight` 的 `discardTagColor` |
| 2 | 含 `draft` | `#BF8FFF` 紫 | 同扩展的 `TYPED_TEXT_COLOR` |
| 3 | 含 `ing` | `#4CAF50` 绿 | 同扩展的 `doneTagColor` |
| 4 | 都不命中 | `#E5C07B` 黄 | 同扩展的 `timeTagColor` |

## 同步判定

三条全满足才算「已同步」：

1. 当前分支有上游（`HEAD.upstream` 存在）。本地新建、还没 `push -u` 的分支一律算未同步。

2. `ahead` 和 `behind` 都是 0。

3. 工作区干净：`workingTreeChanges`、`indexChanges`、`mergeChanges` 都为空。未跟踪文件也算在内，和 `git status` 说 "working tree clean" 的口径一致。

## 点分支格切换

左键点分支名那一格会弹出分支选择器：列出本地分支，当前分支排最前并标「当前分支」，选中即 `checkout`。左格仍然跳源代码管理。

**​未同步时不允许切换。​** 只要上面三条有一条不满足，点击就只弹一条警告，写明是哪一条，附一个「打开源代码管理」按钮，不列分支。

## 其他边界

- 游离 HEAD 时右格显示 `$(git-commit) 短 hash`，按“都没命中”的黄色处理，左格未同步。

- 空仓库（还没有提交）右格显示「无分支」。

- 多根工作区优先跟当前编辑器所在的仓库；没有活动编辑器就取第一个能匹配上的，再不行取 `repositories[0]`。

- 没装或禁用了内置 Git 扩展时，两格都隐藏，不显示占位。

- 中英文跟随 VS Code 界面语言（`env.language` 以 `zh` 开头走中文），改语言需要重启窗口。

## 设置项

前缀 `branchStatus.`：`colorMain`、`colorDraft`、`colorWip`、`colorDefault`、`unsyncedColor`，都是字符串颜色值。

## 打包

```bash
python extensions/pack_vsix.py branch-status
```

然后在 VS Code 里 `Extensions: Install from VSIX...`。装完重启 VS Code。

## 和内置 Git 状态栏的关系

内置 Git 扩展自己在状态栏也有一个分支标记（带 `$(git-branch)` 图标和同步按钮）。本扩展不碰它，两套会同时显示。要隐藏内置那个：右键状态栏点掉对应条目，VS Code 会把 `-<id>` 写进 `workbench.statusBar.visibleItems`。注意现代版本里分支与 sync/publish 是两格，要分别点掉。

