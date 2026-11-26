# GitHub 抢救性备份工具

把 GitHub 上可能被删除或转私有的项目完整备份到本地。用 TypeScript + Bun 编写，无第三方运行时依赖。

## 备份内容

每个项目一个文件夹，命名 `<作者>___<项目名>`：

```
GithubBackup/
├── repos.txt                 # 输入清单（每行 owner/repo）
├── _tool/                    # 脚本本体
├── junegunn___fzf/
│   ├── meta.json             # 项目元数据 + 各阶段同步状态（脚本遍历依据）
│   ├── code/                 # git 工作副本：全历史、全分支、全 tag、submodule、LFS
│   ├── wiki/                 # <repo>.wiki.git；仓库没有 wiki 时不创建该目录
│   └── release/
│       ├── v0.60.0/          # 文件夹名 = 安全化后的 tag
│       │   ├── fzf-0.60.0-linux_amd64.tar.gz
│       │   └── ...
│       └── _notes/           # 各 release 的说明文本
└── ...
```

## 快速开始

1. 配置 token（任选其一）：

```bash
# 方式一：环境变量
export GH_TOKEN=github_pat_xxx      # Windows PowerShell: $env:GH_TOKEN="github_pat_xxx"

# 方式二：根目录放 GH_TOKEN.txt（脚本自动读取第一行有效内容）
```

无 token 也能备份公开仓库，但 GitHub API 限流只有 60 次/小时，release 多的项目会失败。

2. 编辑 `repos.txt`，每行一个 `owner/repo`（支持完整 URL、`#` 注释）。

3. 运行：

```bash
cd _tool
bun run sync          # 创建 + 增量更新全部项目
bun run new           # 只备份 repos.txt 中尚未备份的新项目
bun run list          # 查看已备份项目状态
bun run verify        # 校验本地文件与 meta 记录是否一致
```

也可以直接指定项目：

```bash
bun run src/index.ts sync --only junegunn/fzf
```

Windows 下也可以直接双击根目录的 `sync.bat`、`new.bat`、`list.bat`、`verify.bat`：它们会自动进入 `_tool` 目录，附加参数直接接在后面（如 `sync.bat --only owner/repo`）。四个脚本采用 GBK 编码，只在调用 bun 前切一次 UTF-8 代码页，之后不再切回——切回会让 cmd 清空已显示的输出。

`new` 判定依据是根目录下是否存在该项目的 `meta.json`：已备份的跳过，只处理新增条目；如果 `repos.txt` 里没有新项目，它会直接提示并退出。`sync` 则是全量增量更新（已备份的也会 fetch 一遍）。

## 同步语义（重要）

这是「抢救性备份」，不是普通的工作副本：

| 行为 | 说明 |
|---|---|
| **只增不删** | `fetch` 不带 `--prune`：远程删除的分支/tag 本地保留；作者删除的 release 文件夹也保留 |
| **旧提交保护** | 每次 fetch 前后对比 refs，被覆盖或移动的旧引用写入 `refs/backup/<时间戳>/`，旧 HEAD 另存 `refs/backup/head-*`，避免被 gc |
| **强制对齐** | 更新时 `fetch` 后把默认分支 `checkout -f` 到 `origin/<默认分支>`，工作区始终镜像远程 |
| **Windows 文件名兜底** | 仓库含 `:`、`?` 等 Windows 不允许的文件名时，改用 `ls-tree` + `update-index` 自行建立 index，再选择性检出合法路径；无法落盘的文件标 `skip-worktree`，git 对象库与 index 仍完整，可用 `git show <ref>:<文件>` 取内容 |
| **submodule 精确对齐** | `git submodule update --init --recursive`（不带 `--remote`），取父仓库最新提交所 pin 的 commit |
| **LFS 实际内容** | 检测到 LFS 文件时执行 `git lfs fetch --all` + `git lfs checkout`，不保留 pointer |
| **wiki** | clone `<repo>.wiki.git`；不存在记录 `absent`，不算失败 |
| **release** | API 列全部 release，按 tag 建目录，流式下载资产；`.part` 断点续传，大小一致则跳过；每个资产记录 sha256 基准 |
| **源码归档** | 每个 release 同时下载网页上的 `Source code (zip)` / `(tar.gz)`（API 的 zipball/tarball），存为 `source-code.zip` / `source-code.tar.gz`，同样记录大小与 sha256；文件已存在即跳过 |

## meta.json

`meta.json` 是每个项目的唯一真相，`sync` 会自动遍历根目录下所有含它的文件夹。主要字段：

```jsonc
{
  "schemaVersion": 1,
  "id": { "owner": "junegunn", "repo": "fzf", "number": 53653545 },
  "url": { "html": "...", "git": "...", "wiki": "..." },
  "flags": { "archived": false, "fork": false, "private": false, "gone": false },
  "about": { "description": "...", "license": "MIT", "stars": 0, "topics": [] },
  "timestamps": { "repoPushedAt": "...", "metaFetchedAt": "...", "lastSyncAt": "..." },
  "code": { "status": "ok", "head": "abc...", "branches": 12, "tags": 340, "lfs": { "used": false, "status": "none" } },
  "submodules": { "status": "none", "count": 0, "failed": [] },
  "wiki": { "status": "ok", "head": "..." },
  "release": { "status": "ok", "count": 12, "items": [ /* 每个 tag 及其资产 */ ] },
  "headHistory": [ { "at": "...", "sha": "..." } ],
  "errors": []
}
```

- `flags.gone = true`：远程已删除或转私有，本地备份保留、不再重试；
- `status`：`ok | partial | error | absent | none | skipped`，一个阶段失败不影响其他阶段；
- `errors`：最近一次同步的问题列表。

## 目录约定

| 路径 | 作用 |
|---|---|
| `<根>/repos.txt` | 输入清单 |
| `<根>/GH_TOKEN.txt` | token（已在 `.gitignore` 中忽略） |
| `<根>/<owner>___<repo>/` | 每个项目的备份 |
| `<根>/_tool/src/` | 脚本源码 |
| `<根>/_tool/logs/` | 每次运行的完整日志（git 输出也在里面） |

## 常用参数

```bash
bun run src/index.ts sync --help

--only <owner/repo>      只处理指定项目（可重复/逗号分隔）
--no-code / --no-wiki / --no-release / --no-lfs
--with-prs               额外拉取 refs/pull/*（仓库可能暴涨，默认关）
--hash                   同步时总是记录 sha256；verify 时加此项做全量哈希校验
--concurrency <n>        项目级并发（默认 1）
--asset-concurrency <n>  release 资产并发（默认 4）
--force                  目录已存在但没有 meta.json 时强制接管
--dry-run                只打印计划
```

## 注意事项

- **Windows 路径长度**：所有 git 调用带 `core.longpaths=true`；仍建议开启系统长路径支持。
- **Windows 非法文件名**：wiki 里常见 `C-API:-x.md` 这类含 `:` 的文件名。脚本会尽量检出合法文件，非法文件跳过并在 `meta.json` 的 `wiki.error` / `errors` 里写明；对象库完整，随时可用 `git show <ref>:<文件>` 读取。以 `X:` 开头的路径连 index 都无法记录（Git 视为盘符），属于极少数情况。
- **token 安全**：token 通过 `GIT_CONFIG_*` 环境变量传给 git，不进命令行、不写入 `.git/config`；日志会脱敏。
- **不备份的范围**：issues、PR 讨论、Actions artifacts、GitHub Packages。这些需要单独 API 且体积/成本高，如有需要可另做。
- **磁盘**：完整历史 + 全部 release 资产可能很大，建议先 `--dry-run` 或先用 `list` 估算。`list` 里的「代码」按 git pack 大小统计（不含工作区检出文件），实际占用会更大。
