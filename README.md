# 代码仓库抢救性备份工具

把可能被删除或转私有的代码仓库备份到本地。GitHub 项目会连同 code / wiki / release 一起备份；其他 git 主机（GitLab、Gitea、`git.tartarus.org` 等）目前只备份 git 仓库代码。用 TypeScript + Bun 编写，无第三方运行时依赖。

## 备份内容

每个项目一个文件夹，默认都放在根目录的 `backup/` 下（可用 `--backup-dir` 改到其他磁盘）。GitHub 项目命名 `<作者>___<项目名>`；其他 git 主机带主机前缀 `<主机>___<路径各段>`，避免不同站点的同名仓库互相覆盖：

```
GithubBackup/
├── repos.txt                 # 输入清单（GitHub 写 owner/repo，其他源写 git URL）
├── _tool/                    # 脚本本体
├── backup/                   # 项目备份目录（默认位置）
│   ├── junegunn___fzf/       # GitHub 项目：code + wiki + release
│   │   ├── meta.json         # 项目元数据 + 各阶段同步状态（脚本遍历依据）
│   │   ├── code/             # git 工作副本：全历史、全分支、全 tag、submodule、LFS
│   │   ├── wiki/             # <repo>.wiki.git；仓库没有 wiki 时不创建该目录
│   │   └── release/
│   │       ├── v0.60.0/      # 文件夹名 = 安全化后的 tag
│   │       │   ├── fzf-0.60.0-linux_amd64.tar.gz
│   │       │   └── ...
│   │       └── _notes/       # 各 release 的说明文本
│   └── git.tartarus.org___simon___putty/   # 非 GitHub 来源：只有 code
│       ├── meta.json
│       └── code/
└── ...
```

已有的旧布局（项目目录直接放在根目录）不需要手动搬：先 `bun run src/index.ts migrate-backup --dry-run` 预览，再去掉 `--dry-run` 执行一次，会把根目录下所有含 `meta.json` 的目录移入 `backup/`。代码同时兼容新旧布局，没迁移前仍能正常列出和更新。备份目录可用 `--backup-dir` 改到其他磁盘（如 `D:\GithubBackup`），`ui.bat` 也接受同样参数。

## 快速开始

1. 配置 token（任选其一）：

```bash
# 方式一：环境变量
export GH_TOKEN=github_pat_xxx      # Windows PowerShell: $env:GH_TOKEN="github_pat_xxx"

# 方式二：根目录放 GH_TOKEN.txt（脚本自动读取第一行有效内容）
```

无 token 也能备份公开仓库，但 GitHub API 限流只有 60 次/小时，release 多的项目会失败。

2. 编辑 `repos.txt`，每行一个目标：GitHub 写 `owner/repo`（也支持完整 URL），其他 git 主机写任意 git URL（如 `https://git.tartarus.org/simon/putty.git`）；`#` 开头为注释。界面的「添加仓库」还支持直接粘贴 GitHub 组织/用户主页（如 `https://github.com/AstrBotDevs`、`https://github.com/orgs/LagrangeDev` 或 `@LagrangeDev`），会自动展开成该账号下的全部公开仓库再写入清单。

3. 运行：

```bash
cd _tool
bun run ui            # 打开本地图形控制台（推荐日常使用）
bun run sync          # 创建 + 增量更新全部项目
bun run new           # 只备份 repos.txt 中尚未备份的新项目
bun run list          # 查看已备份项目状态
bun run verify        # 校验备份完整性（见下文「校验（verify）」）
bun run src/index.ts sync-state   # 把各项目 meta.json 的摘要同步进根目录状态库
```

也可以直接指定项目：

```bash
bun run src/index.ts sync --only junegunn/fzf
bun run src/index.ts sync --only https://git.tartarus.org/simon/putty.git   # 非 GitHub 来源直接写 URL
```

Windows 下也可以直接双击根目录的 `sync.bat`、`new.bat`、`list.bat`、`verify.bat`、`freeze.bat`、`unfreeze.bat`、`sync-state.bat`、`ui.bat`：它们会自动进入 `_tool` 目录，附加参数直接接在后面（如 `sync.bat --only owner/repo`）。八个脚本采用 GBK 编码，只在调用 bun 前切一次 UTF-8 代码页，之后不再切回——切回会让 cmd 清空已显示的输出。

注意：`chcp 65001` 之后 cmd 会按 UTF-8 解码脚本的后续行，GBK 中文在那里必然乱码（表现为一串方框）。所以脚本里的中文提示只能写在切换代码页之前，切到 65001 后只放 ASCII，或者干脆把提示交给程序自己输出。

`new` 判定依据是状态库中是否已有该项目（即备份目录下存在 `meta.json`）：已备份的跳过，只处理新增条目；如果 `repos.txt` 里没有新项目，它会直接提示并退出。`sync` 则是全量增量更新（已备份的也会 fetch 一遍）。

项目列表不再在启动时逐个打开 `meta.json`，而是读根目录的 `backup-state.sqlite`（每个项目的摘要缓存）。`meta.json` 仍是内容真相：`sync` 只在项目内容确实变化时才写 meta，没变化就只更新状态库里的「最后检查时间」。若手工改过 meta 或状态库被删，运行 `bun run src/index.ts sync-state`（界面上的「同步状态」按钮）会扫描所有项目并修正；状态库缺失时启动也会自动重建。

## 图形界面（可选）

不想记参数时，双击根目录的 `ui.bat`（或 `cd _tool && bun run ui`）：它在 `127.0.0.1:39471` 起一个本地控制台并自动打开浏览器。

- 项目列表：来源（GitHub / git）、code / wiki / release 状态、占用大小、最后同步时间；有问题的项目带 ⚠，鼠标悬停看原因；右上角可按分组、按状态筛选，「只看错误（未冻结）」只列出 code / wiki / release 任一为 `error` 或最近一次同步记录了错误的未冻结项目（待备份和已冻结项目不算），顶部摘要同时显示未冻结错误数量；筛选只影响显示，重试时勾选后点「同步选中」；
- 按钮：添加仓库、同步全部、同步选中（先勾选项目）、只同步新项目、校验完整、同步状态、停止；「同步状态」把各项目 `meta.json` 的摘要重新写进根目录状态库，用于修复列表与实际不一致；
- 「添加仓库」弹出对话框，粘贴 GitHub 网页链接（含 `/tree/main` 等后缀也行）或任意 git 克隆地址（`https://`、`ssh://`、`git@host:path`），一行一个可批量；对话框里实时预览解析结果，只把新条目追加进 `repos.txt`，已列清单或已备份的自动跳过。添加后显示为「待备份」，点「只同步新项目」开始备份；
- 组织/用户主页：同一对话框里可以粘贴 `https://github.com/<owner>`、`https://github.com/orgs/<owner>` 或 `@<owner>`，会分页拉取该账号的全部公开仓库（`/orgs/{owner}` 404 时自动回退 `/users/{owner}`），预览里按账号显示「共 N 个 / 新增 / 已在清单 / 已备份」，可勾选是否包含 fork 与已归档仓库；列表缓存 10 分钟，反复预览不会重复请求 API；
- 阶段开关：代码 / wiki / release / LFS / 深度校验，对应命令行的 `--no-*` 与 `--deep`；
- 并发：界面默认同时处理 8 个项目（对应 `--concurrency`，可在 1~8 之间改；命令行默认 2）。并发时日志每行带 `[项目]` 前缀，底部的 git 进度按项目分行显示；
- 实时日志：直接看 git 输出与下载进度，运行期间每 3 秒刷新一次项目状态；
- 「编辑清单」直接改 `repos.txt`，保存后未备份的条目显示为「待备份」，可一键补跑。

界面本身不含同步逻辑：每个动作只是把参数拼成 `bun run src/index.ts ...` 起子进程，再把输出转成网页流，所以行为与命令行完全一致，关掉窗口也不会破坏已完成的备份。服务只监听本机，端口被占用时自动往后找（也可用 `--port` 指定）。

## 同步语义（重要）

这是「抢救性备份」，不是普通的工作副本：

| 行为 | 说明 |
|---|---|
| **只增不删** | `fetch` 不带 `--prune`：远程删除的分支/tag 本地保留；作者删除的 release 文件夹也保留 |
| **旧提交保护** | fetch 前先用 `ls-remote` 对比远程，被覆盖/删除的本地引用立即写入 `refs/backup/<时间戳>/`；fetch 后再对比一次兜底；旧 HEAD 另存 `refs/backup/head-*`，避免被 gc |
| **回退告警** | fetch 后若分支不是快进（force push / 回退），记录到 `meta.code.rewrite`，界面标「历史回退」；旧提交仍在 `refs/backup/` |
| **强制对齐** | 更新时 `fetch` 后把默认分支 `checkout -f` 到 `origin/<默认分支>`，工作区始终镜像远程 |
| **Windows 文件名兜底** | 仓库含 `:`、`?` 等 Windows 不允许的文件名时，改用 `ls-tree` + `update-index` 自行建立 index，再选择性检出合法路径；无法落盘的文件标 `skip-worktree`，git 对象库与 index 仍完整，可用 `git show <ref>:<文件>` 取内容 |
| **submodule 精确对齐** | `git submodule update --init --recursive`（不带 `--remote`），取父仓库最新提交所 pin 的 commit |
| **LFS 实际内容** | 检测到 LFS 文件时执行 `git lfs fetch --all` + `git lfs checkout`，不保留 pointer |
| **wiki** | 仅 GitHub：clone `<repo>.wiki.git`；不存在记录 `absent`，不算失败 |
| **release** | 仅 GitHub：API 列全部 release，按 tag 建目录，流式下载资产；下载完成先校验大小与 sha256，通过才落盘，`.part` 断点续传；远程 digest 与本地记录不一致时重下；每个资产记录 sha256 基准 |
| **源码归档** | 仅 GitHub：每个 release 同时下载网页上的 `Source code (zip)` / `(tar.gz)`（API 的 zipball/tarball），存为 `source-code.zip` / `source-code.tar.gz`，同样校验并记录大小与 sha256 |
| **非 GitHub 来源** | 只备份 git 仓库代码（全历史/全分支/tag/submodule/LFS），不调用任何平台 API，也不备份 wiki/release；GitHub token 不会发送给第三方主机 |
| **弱网 / 超大仓库** | clone/fetch 拆成多段渐进式拉取：先拉各分支最新快照（`--depth=1` + `--filter=blob:none`），再逐段 `--deepen` 加深历史，最后按 blob 大小分档补齐内容。每段成功即落盘，断开或到时间预算只重试当前段；下次运行从 `.git/gb-sync.json` 记录的位置继续，不用从头 clone。分档密度按该域名的历史实测速度自动调整，也可用 `net-speeds.json` 预设 |

### 删库 / force push 之后怎么恢复

远程仓库被 force push 回退、甚至被替换成只有一个 README 的孤儿空库时，只要该仓库至少成功备份过一次，旧提交仍被 `refs/backup/` 引用，不会被 gc：

```bash
# 1) 看被保护的历史
cd code
git log --all --oneline refs/backup/

# 2) 把旧分支恢复成可用的本地分支（时间戳用 refs/backup/ 下的目录名）
git branch rescue refs/backup/<时间戳>/remotes/origin/master

# 3) 需要看旧内容时
git worktree add ../old-backup rescue
```

界面在检测到非快进覆盖时会在项目名后标「历史回退」，悬停可看时间与涉及的引用。远程仓库本身已删除（API 404）时，工具直接标记 `gone`，不会改动本地备份。

## 校验（verify）

`verify` 遍历备份目录（以及旧布局的根目录）下所有含 `meta.json` 的项目，逐项核对本地备份是否仍与记录一致：

| 对象 | 检查内容 |
|---|---|
| meta | 能读取、JSON 合法 |
| code / wiki | `.git` 存在且能被 git 识别（防残缺对象库）、HEAD 与 `meta` 记录一致；`git fsck` 检查对象库无损（默认 `--connectivity-only`，`--deep` 时 `--full` 逐对象校验） |
| release | 目录与文件存在、大小、sha256（基准优先用 GitHub digest，否则用记录的 sha256）、`_notes` 说明、资产状态；未记录的额外文件记为警告 |
| 深度（`--deep`） | 额外检查工作区是否有 index 中已记录但未落盘的文件、submodule 是否就位、LFS 对象是否完整 |

- 默认对全部 release 资产做 sha256 校验（不再需要 `--hash`）；`--deep` 打开深度检查；`--no-fsck` 跳过对象库检查（fsck 较慢时可用）。
- `--only <目标>` 可只校验指定项目，写法与 `sync` 相同（`owner/repo` 或 git URL）。
- 发现问题时进程退出码为 1，警告（如备份目录里的额外文件）不影响退出码。

## 冻结（freeze / unfreeze）

某个仓库不再需要跟踪更新（已归档、长期不活跃、更新太吵），但又不想删掉已备份的内容时，可以「冻结」它——冻结后 `sync` 直接跳过，连网络请求都不发：

```bash
bun run src/index.ts freeze --only junegunn/fzf --reason "已归档，不再关注"
bun run src/index.ts unfreeze --only junegunn/fzf
```

- 冻结的项目在 `sync`（含界面上的「同步全部 / 同步选中」）里被直接过滤掉：不 `git fetch`、不调 GitHub API、不查 release，不消耗 token 限流，也不会因为远程 404/改名在日志里反复报错；
- 已备份项目的状态写在 `meta.json` 的 `frozen` 字段（冻结时间、备注、可选阶段、当时指纹）；`repos.txt` 里尚未备份的「待备份」条目没有 meta，冻结状态写在根目录的 `frozen.json`（`{"version":1,"items":{"github.com/owner/repo":{"at":"…","note":null}}}`），sync 同样跳过、不会 clone；
- 备份目录、`refs/backup/` 保护的历史、release 资产全部原样保留；`verify` 仍然会校验已备份的冻结项目（冻结不是删除，只是不再更新）；状态不是删 `repos.txt` 的行——项目靠扫描备份目录发现，删清单行不会让它消失；
- `--only` 必填（或用 `--group` 指定一组）；已备份项目要求 `code.status = ok`，未完成的项目默认拒绝，加 `--allow-incomplete` 才放行，避免把半截备份冻成「永远不补」；待备份条目可以直接冻结（本来就没有内容可冻）；
- `list` 中冻结项目带 `[冻结]` 标记（待备份条目不在 `list` 里）；界面里是紫色「已冻结」标签，不能勾选，行右侧按钮在「冻结 / 解冻」间切换——待备份行同样有这两个按钮（走与同步相同的单任务通道，不会与正在跑的任务并发写 `meta.json`）；
- 冻结时顺手记录指纹（HEAD、代码大小、release 数量与总大小）。之后 `verify` 若发现本地备份与指纹不一致，会提示「冻结后备份发生变化」——通常意味着有人手工改过备份目录。

## 分组（groups.json）

项目多了以后，可以给仓库分组，界面和命令行都能按组查看 / 操作。分组只是「视图 + 目标过滤」，不参与备份状态：

- 归属存在根目录的 `groups.json`：`{"version":1,"assignments":{"github.com/owner/repo":"组名"}}`。key 与 `--only` 的来源标识一致（`<host>/<path>` 小写）；不写 `meta.json`，所以批量改组不会和正在跑的 `sync` 抢临时文件，清单里还没备份的条目也能先归组；
- 一个仓库同时只属于一个组；组名可随时改，改名等于移动成员；删除组只是让成员退回「未分组」，备份文件一律不动；
- 组名不能为空、不能含逗号、不能超过 40 字符，也不能叫「未分组」（保留显示名）；组名比较不区分大小写，避免出现只差大小写的两个组；
- 界面：项目表格按组显示（组头带数量、组内全选、折叠、重命名、删除组），右上角下拉可按组筛选，勾选后点「设置分组」批量移动，添加仓库时可直接选组；冻结项只在组内排最后，不会跳出组；
- 命令行：`list` 按组输出；`sync` / `verify` / `freeze` / `unfreeze` 支持 `--group <名>[,<名>]`，与 `--only` 取交集；`--group 未分组` 表示只处理还没归组的项目。

```bash
bun run src/index.ts list                         # 按组列出
bun run src/index.ts sync --group legado          # 只同步 legado 组
bun run src/index.ts verify --group 未分组        # 只校验未分组项目
bun run src/index.ts freeze --group 旧项目 --reason "已归档"
```

## meta.json

`meta.json` 是每个项目的唯一真相，`sync` 会自动遍历备份目录下所有含它的文件夹。主要字段：

```jsonc
{
  "schemaVersion": 1,
  "id": {
    "owner": "junegunn",
    "repo": "fzf",
    "number": 53653545,
    "kind": "github",          // github | git
    "host": "github.com",
    "path": "junegunn/fzf"
  },
  "url": { "html": "...", "git": "...", "wiki": "..." },
  "flags": { "archived": false, "fork": false, "private": false, "gone": false },
  "about": { "description": "...", "license": "MIT", "stars": 0, "topics": [] },
  "timestamps": { "repoPushedAt": "...", "metaFetchedAt": "...", "lastSyncAt": "..." },
  "code": { "status": "ok", "head": "abc...", "branches": 12, "tags": 340, "lfs": { "used": false, "status": "none" } },
  "submodules": { "status": "none", "count": 0, "failed": [] },
  "wiki": { "status": "ok", "head": "..." },
  "release": { "status": "ok", "count": 12, "items": [ /* 每个 tag 及其资产 */ ] },
  "frozen": { "at": "...", "stages": ["all"], "note": "...", "fingerprint": { "codeHead": "...", "codeSizePackKb": 1234, "releaseCount": 12, "releaseBytes": 5678 } },
  "headHistory": [ { "at": "...", "sha": "..." } ],
  "errors": []
}
```

- `id.kind`：`github` 走平台 API，`git` 只备份代码；老版本 meta 没有该字段时按 GitHub 处理；
- `id.host` / `id.path`：来源主机与仓库路径（可含多级 group），用于区分不同站点的同名仓库；
- `flags.gone = true`：远程已删除或转私有，本地备份保留、不再重试（仅 GitHub）；
- `frozen`：非空表示已冻结，`stages` 目前固定 `["all"]`（预留按 code/wiki/release 分段冻结），`fingerprint` 是冻结时的快照，供 `verify` 对比；
- `status`：`ok | partial | error | absent | none | skipped`，一个阶段失败不影响其他阶段；
- `errors`：最近一次同步的问题列表。

## 目录约定

| 路径 | 作用 |
|---|---|
| `<根>/repos.txt` | 输入清单 |
| `<根>/groups.json` | 分组归属（不存在时全部视为未分组） |
| `<根>/frozen.json` | 清单里尚未备份条目的冻结状态（已备份项目的冻结在各自 `meta.json`） |
| `<根>/backup-state.sqlite` | 项目摘要/运行状态缓存（可删，`sync-state` 会重建；已在 `.gitignore` 中忽略） |
| `<根>/GH_TOKEN.txt` | token（已在 `.gitignore` 中忽略） |
| `<根>/<owner>___<repo>/` | GitHub 项目的备份 |
| `<根>/<host>___<path___...>/` | 非 GitHub 来源的备份（只有 code） |
| `<根>/_tool/src/` | 脚本源码 |
| `<根>/_tool/logs/` | 每次运行的完整日志（git 输出也在里面） |

## 常用参数

```bash
bun run src/index.ts sync --help

--only <target>          只处理指定项目：owner/repo 或 git URL（可重复/逗号分隔）
--group <name>           只处理指定分组（可重复/逗号分隔；「未分组」表示未归组项目），与 --only 取交集
--no-code / --no-wiki / --no-release / --no-lfs
--with-prs               额外拉取 refs/pull/*（仅 GitHub，仓库可能暴涨，默认关）
--time-budget <秒>       单次同步的时间预算，默认 0（不限）；到点保存进度退出，下次继续
                         （只控制“是否启动新段”，已启动的段会跑完）
--partial <mode>         partial clone 策略：auto（默认）/ on / off
--deepen-step <n>        浅克隆每次加深的提交数（10~2000），默认按网络速率自动选择
--net-speed <rate>       临时覆盖预期速率，如 200KB、1.5MB/s（优先于历史与配置）
--net-config <file>      速率配置文件，默认 <根>/net-speeds.json
--no-hash                同步时跳过 sha256 记录（默认记录并校验）
--deep                   verify 时做深度校验（fsck --full、工作区/submodule/LFS）
--no-fsck                verify 时跳过 git 对象库检查
--concurrency <n>        项目级并发，默认 2（1~8）
--asset-concurrency <n>  release 资产并发，默认 4（1~16）
--force                  目录已存在但没有 meta.json 时强制接管
--no-progressive         临时关闭渐进式拉取：不做分批 deepen、不按 blob 分档，
                         一次性全量拉取（弱网易断流，且 --time-budget 不生效）
--reason <text>          freeze 时记录备注（原因）
--allow-incomplete       freeze 时允许冻结尚未备份完成的项目
--dry-run                只打印计划
```

## 注意事项

- **并发边界**：`--concurrency` 只并行不同的项目，同一个项目内部（code → wiki → release）始终串行，`meta.json` 也是每个项目单独写入，互不干扰。但同一个项目同时跑两个进程会撞 `index.lock` / 临时文件，所以不要同时多开 bat 或在界面之外再跑一份 CLI；界面本身用单任务锁避免这一点。
- **Windows 路径长度**：所有 git 调用带 `core.longpaths=true`；仍建议开启系统长路径支持。
- **Windows 非法文件名**：wiki 里常见 `C-API:-x.md` 这类含 `:` 的文件名。脚本会尽量检出合法文件，非法文件跳过并在 `meta.json` 的 `wiki.error` / `errors` 里写明；对象库完整，随时可用 `git show <ref>:<文件>` 读取。以 `X:` 开头的路径连 index 都无法记录（Git 视为盘符），属于极少数情况。
- **token 安全**：token 通过 `GIT_CONFIG_*` 环境变量传给 git，不进命令行、不写入 `.git/config`；日志会脱敏。非 GitHub 来源一律不注入 token，避免把 GitHub 凭证发给第三方主机。
- **鉴权**：非 GitHub 来源如果要求登录，请自行配置 SSH key 或全局 git 凭据（如 `~/.git-credentials`），本工具不会代管。
- **不备份的范围**：issues、PR 讨论、Actions artifacts、GitHub Packages。非 GitHub 来源目前只备份 git 代码（含 submodule/LFS），wiki/release 暂不支持；这些需要各平台 API 且体积/成本高，如有需要可另做。
- **磁盘**：完整历史 + 全部 release 资产可能很大，建议先 `--dry-run` 或先用 `list` 估算。`list` 里的「代码」按 git pack 大小统计（不含工作区检出文件），实际占用会更大。
- **弱网断点续跑**：首次 clone 不再是一次性大传输。若网络只有几十 KB/s，可加 `--time-budget 3600`（每次跑 1 小时后主动退出），之后反复运行同一条命令即可接着拉；进度写在 `code/.git/gb-sync.json`，中途被强杀也不丢已下载对象。预算只决定“是否启动新段”，当前段会跑完再退——否则弱网下可能永远卡在同一段。未完成的项目 `meta.code.status` 记为 `partial`，并带 `shallow`/`partial`/`commits` 字段；此时不会 checkout 工作区，避免触发逐个文件按需下载。服务器不支持 filter 时自动回退为完整对象拉取，只是单段更大。
- **按域名自适应分档**：不知道网络有多快也没关系，工具会用实测数据。每次 fetch 成功后从 git 进度里取出实际传输速度，按域名记录到 `<根>/net-speed-history.json`（每个域名保留最近 20 条）；下次同步取最近 10 条的中位数，决定 blob 分档密度和 deepen 步长。优先级：`--net-speed` > 历史中位数 > `net-speeds.json` 中该域名的值 > `default`。`net-speeds.json` 只作为冷启动/回退值，可手工填；历史文件是运行时产物，删掉会重新积累。本地 `file://` 或本地路径的传输速度不计入，避免污染样本。
- **自动 gc 已禁用**：所有 git 调用都带 `gc.auto=0` / `maintenance.auto=false`，避免超大仓库在 fetch 后自动 gc 耗时不可控、或后台 gc 与下一次同步撞锁。旧提交由 `refs/backup/` 保护，不依赖 gc；需要整理磁盘时，在确认引用完整后手动执行 `git gc` 即可。
