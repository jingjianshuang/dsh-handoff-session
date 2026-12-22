# 0.10.1 阈值面板移植

## 基线与交付范围

- 原作者：[BlueOcean3214/dsh-handoff-session](https://github.com/BlueOcean3214/dsh-handoff-session)。
- 上游基线：0.10.1，提交 [`1c58596f31e947b3b720aafd1b672a04fe6fecad`](https://github.com/BlueOcean3214/dsh-handoff-session/commit/1c58596f31e947b3b720aafd1b672a04fe6fecad)，2026-12-22 拉取并固定。
- 用户旧版：[`9da0916`](https://github.com/jingjianshuang/dsh-handoff-session/commit/9da091678aaffb35b0f4cbf44a25799a084446a3) 保留在用户 fork 的 `main`，不重写、不强制推送。
- 新分支：`feat/threshold-panel-v010-20261222`；本地包版本 `0.10.1-thresholds.1`，不是已发布 npm 版本。

移植是基于新版源码局部重做，不是把旧 PR 的 Client 整文件覆盖到新版。保留上游压力算法、冷缓存修正、`/handoff`、模型/模式选择与继承、编号标题、子智能体交接和 `autoHandoff: false` 的手动模式。加入阈值读取/校验/保存、全局/单会话编辑、恢复全局和轮数开关。

原作者 0.10.x 所说的冷缓存“降档”是压力比例修正，不是新增一个后台存档/自动压缩服务。本 fork 不引入第二套 token 计算或存档逻辑。`autoHandoff` 与 `turnsEnabled` 不是同一开关：前者控制模型是否自动交接，后者只决定轮数是否参与压力。

若以后重新贡献上游，建议从本基线另取“全局面板编辑 + 新版压力一致性”这一小范围，保留测试，另开新 PR；不要把旧 PR #3 或用户全部会话范围扩展硬塞入新版。这次不会擅自创建/关闭 PR。

## 持久化与迁移

全局阈值通过 DSH Settings Controller 保存，使用读取到的 revision 做乐观并发检查；只更改本插件的可编辑字段，不手写整个 profile。14 个阈值字段是 volatile，普通交接选项继续按上游生命周期处理。

本会话覆盖由 `storageDomain` 存储，按插件 namespace + 稳定 Session ID 定位。保留旧 `handoff_thresholds_<namespace摘要>` / `overrides` / identity摘要记录布局及 version 1；旧 9/10 字段记录重新读出时补固定新默认值，下一次保存写完整 14 字段。恢复保留 revision tombstone，避免“设置→清除→重启”后旧草稿再次有效。不同 namespace/profile/Session ID 不共享覆盖。

全局配置拒绝数值 `-0`，请使用普通 `0`；旧会话记录或会话命令中的负零会归一为正零，避免触发 DSH 的无损 JSON 限制。读取旧记录不会为此自动改写磁盘，下一次显式保存才写入规范化快照。

本会话覆盖并非按工作目录，也不会因为切模型自动另选阈值。要让新的交接会话使用相同值，需要在新 ID 设置，或让它跟随合适的全局值。删除整个 profile/存储不是回退方法。

**数据兼容是单向的**：旧 fork `9da0916` 的 helper 只接受 9/10 字段快照，无法读取新版显式保存的 14 字段记录。共用存储布局/version 1 只保证新版能读取旧数据，不保证换回旧代码后能读取新数据。已有 profile 升级前应备份该插件的覆盖存储并记录全局值；要回退且保留旧覆盖，恢复升级前的插件存储备份，或使用经过验证的降迁移程序转回 9/10 字段（本分支不提供自动降迁移）。不需要保留覆盖时，应在新版逐会话「恢复跟随全局」并保存后再回退，不能只换包就期待旧覆盖可读。

## 本地试装与回退

1. 在本分支源码目录运行 `npm ci --ignore-scripts`；没有构建步骤。不用 `npm install -g dsh-handoff-session` 代替本地源码，那会安装原作者版本。
2. 在提供 `dsh` 命令的 PowerShell 中创建**全新且唯一名称**的测试 profile：

   ```powershell
   $p = "handoff-v010-qa-$([guid]::NewGuid().ToString('N'))"
   dsh --profile $p --from-default-profile web
   ```

   `--from-default-profile` 会重置同名 profile，仅在首次创建上述新名称时使用；重启使用 `dsh --profile $p web`。使用命令打印的认证地址，不另开裸地址。若桌面发行版没有 `dsh` 命令，请用对应发行版支持的 profile 启动方式，不猜测或修改日常配置。
3. 在**测试 profile 的窗口**中「插件 → 添加插件」，选择本分支源码目录，启用。按管理器返回提示重启这个测试 profile 并刷新页面。若已有同名包，记录原来源和值，按管理器支持的卸载/重启流程切换来源，不叠装两个同名包。
4. 检查本会话/全局范围及 14 字段；分别保存一次、切换会话、恢复跟随全局并保存；重启后核对。全新 profile 不会自动复制日常 profile 的个人阈值。
5. 独立试装回退只需退出测试 profile；日常 profile 未变。确实替换了某个 profile 的用户，应先记下需要保留的阈值、在对应会话清除不再需要的覆盖，再卸载本地版、安装原来的确切来源、重启并刷新。换回旧代码不会自动撤销保存过的全局值或会话记录。

本移植版沿用原作者的 `sessionProjections` 硬依赖与生命周期；保留旧 handle/registry 读取回退，但没有把旧 fork 的可选服务及同步 disposer 清理全部重写进来。实际验证的是 DSH 0.3.0-rc.4，不据此声称所有 0.2.x 缺服务/卸载路径与旧 fork 完全等价。模型侧上下文/阈值/冷缓存有效比例文案保留小数精度，不把例如 60.25% 显示成 60%。

## 测试与验收

本机运行时通过 Inspector 核对为 **DSH 0.3.0-rc.4**。原作者基线的 `node selftest.mjs` 与 `node client-selftest.mjs` 在移植前通过；下面是 2026-12-22 对本移植版的最终回归记录，不引用历史上游或旧 fork 的测试充数。

`test:runtime` 需要环境变量 `DSH_INSTALL_DIR` 指向本机安装的 `@deepseek-ai/dsh` 目录（不是插件源码目录），`DSH_NODE_EXECUTABLE` 指向相应执行器。Desktop 的 ASAR 安装使用其 Electron 执行器，测试会设置 `ELECTRON_RUN_AS_NODE=1`；普通 PATH Node 无法读取 ASAR。DSH 启动的终端通常已提供这些变量；未提供时应查明本机安装位置。该 suite 针对 rc.4 明确断言版本，缺少/不匹配环境时会报错而不是冒充通过。

```powershell
npm test
npm run test:runtime
git diff --check
npm pack --dry-run --json --ignore-scripts
```

Runtime 测试使用独立临时 profile、真实 Settings Controller/存储/投影/请求刷新，不调用模型，也不变更日常 profile。Client 自测是交互逻辑测试，不是真实浏览器截图。原作者历史截图与验证记录只作为来源记录。

独立 UX 源码/逻辑审查已修复可见冷缓存字段错误被误归“高级设置”、token 触发的进度条与标记不对应两处问题，并补测试。窄窗尺寸限制、局部 box-sizing、焦点样式和减少动态效果仅做源码核对，不等同真实主题/像素验收。代码审查另针对新投影与旧缓存、晚到的保存响应及负零 JSON 边界补回归；最终结果以下方完成记录为准。

| 检查 | 最终结果 |
| --- | --- |
| `npm ci --ignore-scripts` | 通过，依赖由锁文件重现，无生命周期脚本 |
| JavaScript 语法 | Host、Client、存储 helper 与 runtime fixtures 通过 |
| `npm test` | Host / 上游 Client / 阈值 Client 三套自测通过；存储单元测试 11/11，通过且无跳过 |
| `npm run test:runtime` | 真实 rc.4 隔离运行时 6/6，通过且无跳过；最初整合轮约 47.7 秒，补回精确 model-facing 比例后复验约 28.4 秒 |
| `git diff --check` | 通过 |
| `npm pack --dry-run --json --ignore-scripts` | 分发清单含运行时 helper、迁移说明与上游资源，不含测试 profile 或 node_modules |
| 独立代码与 UX 审查 | 已证实的问题均修复并复验；没有未解决的已证实阻塞项 |

Runtime 用例覆盖完整 14 字段全局保存/校验/冲突、会话隔离/恢复/写盘失败/ABA、9/10 字段旧磁盘记录与重启迁移、token 单独触发、冷缓存修正、轮数禁用与手动模式，以及负零配置/旧记录/命令的真实 `isRemoteJsonValue` 边界。Client 逻辑回归另覆盖新投影优先级、晚到保存响应、连接重置、范围草稿与精确百分数。未调用真实模型，不声称覆盖断电 crash durability。

真实 GUI 手工验收清单：

- 桌面、窄窗、明暗主题下入口和保存/恢复/冲突状态可见，无弹层遮挡主操作。
- 本会话默认范围、切会话重新默认、两范围草稿、保存后实际压力/来源一致。
- token 单独达到阈值时，即使比例很小也能看出触发原因；冷缓存实际/有效比例解释清楚。
- 无命令/设置权限与存储不可用时不误报成功；重新载入不偷偷丢草稿。
- 模型/模式选择、提示词编辑、手动交接按钮及新会话导航不退化。

本次未安装到日常 profile，也未完成真实 GUI 视觉及权限交互验收；上述手工清单仍待测试 profile 验收。不保证当前页面自动更新，不用 mock 页面或上游截图代替这一步。未修改原作者市场索引、发布 npm 或创建/关闭 PR；交付仅为用户 fork 的独立移植分支。
