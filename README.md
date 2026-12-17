# dsh-mana-orchestrate

Mana Orchestrate 的 DeepSeek Harness 插件：把 Einzbern 项目记忆接入 DSH 会话，也可在受信 Web 会话中显示已授权工单。

0.2.0 起，0.1.0 的诊断壳已移除：M1 探针、`/tcrn-workflow/*` 路由、M2 Doctor 与 M3 钩子面板、门户声明、TCRN Workflow 1.x 的知识注入与会话摘要接线，以及对应的 `scripts/m*-*.mjs`、`c13-*`、`dispatch-*`、`activation-*` 脚本，全部不再存在。

## 选择入口

- **独立使用**　在 DSH profile 中加载 `dsh-mana-orchestrate@0.3.0`，由宿主提供 `package.json` 列出的 peer 依赖。已有 0.2.0 用户可继续使用原有召回和状态卡。单独加载插件不会授权读取工单。
- **官方桥与只读侧栏**　使用 Einzbern 5.11.0 的可选 Web 配套包，默认关闭。组合会话由官方桥处理召回，插件不注册召回、导航或旧诊断处理器。不要重复添加同一事件的命令。

## 安装与撤回 Web 组合

以下步骤适用于受信 Linux x86-64 Web 环境。组合功能默认关闭。请先停止专用 Web 宿主，备份整个专用 HOME，保留日常 profile 和 hooks。升级时先用旧版控制器撤销原组合。

从 [v0.3.0 发行页](https://github.com/tpmoonchefryan/dsh-mana-orchestrate/releases/tag/v0.3.0) 将两个归档、运行锁及三份同名 `.sha256` 下载到空目录。使用可信的 Node 24.22.3、npm、jq 和 GNU 工具。核对发行页摘要后，在此目录的新 Bash 终端逐步执行。校验失败即停止。

```bash
set -euo pipefail
test "$(node -v)" = v24.22.3
sha256sum -c einzbern-dsh-5.11.0.tar.gz.sha256 dsh-mana-orchestrate-0.3.0.tgz.sha256 dsh-runtime-lock.json.sha256
mkdir addon runtime
ROOT="$PWD/addon"
tar xzf einzbern-dsh-5.11.0.tar.gz -C "$ROOT" --strip-components=1
(cd "$ROOT" && jq -r '.files[] | .sha256+"  "+.path' manifest.json | sha256sum -c -)
cp dsh-runtime-lock.json runtime/package-lock.json
jq '{name,private:true,dependencies:.packages[""].dependencies}' dsh-runtime-lock.json > runtime/package.json
(cd runtime && npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/)
mv runtime/node_modules "$ROOT/"
mkdir "$ROOT/node_modules/dsh-mana-orchestrate"
tar xzf dsh-mana-orchestrate-0.3.0.tgz -C "$ROOT/node_modules/dsh-mana-orchestrate" --strip-components=1
(cd "$ROOT/node_modules/dsh-mana-orchestrate" && jq -r 'to_entries[] | .value+"  "+.key' ../../plugin-lock.json | sha256sum -c -)
```

运行锁固定 DSH、官方桥 `@deepseek-ai/dsh-hooks-claude-code`（均为 0.3.0-rc.2）和 React 18.3.1。插件归档单独校验。发行物不含第三方运行树或 Node 可执行文件。

按 `$ROOT/specs/dsh-install.md` 和 `$ROOT/specs/dsh-session-work.md` 准备专用 HOME、[同版引擎](https://github.com/tpmoonchefryan/einzbern/releases/tag/v5.11.0)、已登记设备和独立 Web profile。将已核验的插件目录完整复制到专用 profile 的 `node_modules`，不使用软链接。按 `$ROOT/plugin-lock.json` 核对两份插件的 `package.json`、`lib/index.js`、`lib/client.js` 和 `cordis.patch.yml`。不一致时停止。

在专用终端确认 `ROOT` 指向上述配套包的绝对路径，切换到已登记项目根目录后运行控制器。

```sh
node "$ROOT/scripts/dsh-maintain.mjs" install
EINZBERN_DSH_WEB=combined node "$ROOT/packages/core/src/dsh-session-work.js"
```

仅在有读取和展示许可时逐项授权。例如输入 `grant 1 300`，核对首项和期限后输入 `confirm`，按终端提示在本机浏览器配对。重启后需重新授权。

**撤回**　输入 `sidebar off` 仅撤回侧栏授权，聊天与官方桥继续运行。要撤销组合，输入 `quit`，确认 Web 已停止后执行 `node "$ROOT/scripts/dsh-maintain.mjs" remove`。核对原补丁、设置和旧入口后再移除专用副本。遇到外部修改时保留备份，勿强制覆盖。

## 独立入口行为与状态卡

- 召回：每个带输入消息的 `agent/pre-step`，插件运行已安装引擎的稳定启动器 `<deviceHome>/engine/hook.mjs user-prompt-submit`，stdin 写入 `{hook_event_name, session_id, prompt, cwd}`。召回与 `next()` 并行启动，只在下游决定是 `enter` 时追加一条 user 消息，`source.kind` 为 `mana-orchestrate`。空批次直接 `next()`；`reject` 原样返回；任何失败都不阻断这一步。因为并行启动，下游决定 `reject` 时召回子进程照样运行一次（引擎照常写 hook.ndjson），只是结果不注入；这是有意保留的取舍，换来 `enter` 时不额外等待召回。
- 宿主变量：每次 spawn 显式传 `EINZBERN_HOST=dsh`；`deviceHome` 显式配置时同时传 `EINZBERN_HOME`。
- 导航行：设备 `machine-settings.json` 的 `agents.navigation` 为 `declined` 时，`agent/created` 运行 `session-start`、`subagent/start` 运行 `subagent-start`，把引擎输出注入该 agent。文本由引擎给出，插件不写死；其他取值不注入。稳定启动器只回应注册表覆盖的目录。
- 桥接去重：hooks-claude-code 的配置里已有同一事件的 `engine/hook.mjs <事件>` 命令时，本插件跳过该事件，原因码 `MANA_RECALL_BRIDGE_DUPLICATE`。配置文件取 `bridgeConfigPath`；为空时经 `ctx.registry` 读取已加载的 hooks-claude-code fiber 的 `configPath`。
- 状态卡：宿主注册只读 `GET /mana-orchestrate/status`。卡片在设置面挂载 `settings.plugin.item` 时作为其中 key 为 `mana-orchestrate` 的一项，宿主没有该槽时回落到 `shell.overlay`；沿用 0.1.0 的组件家族与样式，只换数据源。
- 状态路由不加鉴权，依赖宿主只绑 loopback，插件也不新增网络绑定；不要把宿主暴露到非 loopback 网络。路由返回的全部字段：

| 字段 | 内容 |
| --- | --- |
| `lastReasonCode` | 最近一次召回的原因码，未召回过为 `null` |
| `at` | 最近一次召回的时刻 |
| `event` | 最近一次召回的钩子事件名 |
| `detail` | 诊断详情，按原因码不同可能含：钩子启动器的本机路径 `launcher`、会话 cwd 的来源 `cwdSource`、`exitCode` 与 `signal`、`timeoutMs` 或 `aborted`、spawn 异常文本 `error`、stderr 中引擎的原因码 `engineReasonCode`、无效输出的字节数 `bytes`、桥接配置路径 `configPaths` 与 `bridgeLoaded`；不含 prompt 原文与召回注入的文本 |
| `bridgeDuplicate` | 最近一次是否因桥接重复而跳过 |
| `navigation` | 设备的 `agents.navigation` 取值 |

原因码：`MANA_RECALL_ANSWERED`、`MANA_RECALL_EMPTY`、`MANA_RECALL_TIMEOUT`、`MANA_RECALL_SPAWN_FAILED`、`MANA_RECALL_OUTPUT_INVALID`、`MANA_RECALL_ENGINE_REFUSED`（detail 带引擎的码）、`MANA_RECALL_NO_SUBPROCESS`、`MANA_RECALL_BRIDGE_DUPLICATE`。

## 配置

| 字段 | 缺省 | 含义 |
| --- | --- | --- |
| `deviceHome` | `''` | Einzbern 设备目录；空串依次取 `EINZBERN_HOME`、`~/.einzbern` |
| `timeoutMs` | `5000` | 单次钩子的超时 |
| `bridgeConfigPath` | `''` | 去重时检查的 hooks-claude-code 配置；空串取已加载桥的 `configPath` |

## 控制树守卫

`src/guard.ts` 只保留纯函数导出（`controlTreeGuardReason`、`shouldDenyControlTreeWrite` 等），不接任何宿主接缝。是否启用由后续批次决定。

## 本地检查

```sh
npm ci --legacy-peer-deps
npm run typecheck
npm run build
npm test              # node --test 单元测试，桩引擎在 mkdtemp 目录
npm run test:compose  # 真实 DSH 内核组合测试（devDependencies 钉 0.1.0-rc.7）
npm run verify        # 依次跑上面四项与 verify:licenses
```

测试不读写 `~/.dsh`、`~/.einzbern`，也不连宿主端口。

本仓采用 Apache-2.0，发布件包含 `LICENSE` 与 `THIRD_PARTY_NOTICES`。安装、push、tag、npm publish 与用户 profile 变更都不是本仓脚本的默认动作；`npm run release:artifact` 只生成本地 tarball、sha256 与归档 manifest。
