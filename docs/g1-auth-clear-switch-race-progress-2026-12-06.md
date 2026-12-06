# G1 登录清除与服务切换竞态 — 2026-12-06

## 任务与基线

`G1-AUTH-08` 修复严格清除登录凭据期间，旧异步刷新结果因 React 重渲染重新获得有效身份引用、随后写回旧凭据的问题。

本记录以 `735c4e8` 为基线，记录涉及 `src/App.tsx`、`src/authPersistence.ts`、`src/authPersistence.test.ts`、`src/serverSwitch.ts` 和 `src/serverSwitch.test.ts` 的实现与验证。实现提交为 `f7281b83dbc1db852d7a27e7d16b0c0b40e09e31`。

G1 仍在进行中。以下本地证据不替代两台物理 Windows 设备的验收，也不构成 G2、公开部署或 Release 验收。

## 根因与可观察结果

严格服务切换先等待本机凭据删除成功，再提交 React 中的空登录状态和新服务地址。在这个等待期间，原实现的 `signOut(true)` 虽然先把 `authRef.current` 设为 `null`，但 React 的 `auth` 仍保留原对象。关闭服务设置弹窗等无关操作会触发 App 重渲染；渲染中的无条件 `authRef.current = auth` 随即恢复旧引用。

此前已经发出的刷新请求若在此时完成，就能通过原有对象引用检查，调用 `setAuth(next)`，将旧服务的轮换凭据写入操作排在删除之后。删除成功后，服务切换继续保存新地址并重新加载，旧服务身份因此可能再次存在于本机，并被恢复后用于新地址的请求。

本地生产构建浏览器复现使用合成身份、受控 Promise、模拟服务和模拟 IPC。旧实现得到一次删除后的凭据写入，切换后向新服务模拟路由发出 6 次携带旧身份的请求，最终模拟凭据仍存在。该结果证明前端状态和队列竞态；它不是向真实服务发送凭据的证据。

## 最终方案

- **身份引用由 `useStoredAuth` 管理。** `AuthStateGuard` 保存当前异步作用域、已提交状态、期望状态及 revision。开始清除时同步使当前作用域为 `null`，App 不再通过 React 渲染给它赋回旧 `auth`。现有异步回调的对象引用检查继续使用这一权威引用。
- **成功清除在串行队列内部提交。** 严格清除只有在本机持久化动作及旧版副本清理成功后，才提交 guard 和 React 状态。成功回调位于队列操作内部，先于下一项凭据操作启动，避免“较早清除成功、较晚清除失败、React 尚未渲染”时错误恢复旧身份。
- **失败回滚使用已提交基线。** 只有当前 revision 可以回滚，恢复的是 guard 中的已提交状态，而不是退出函数捕获的旧快照。`committedRevision` 防止较早的清除覆盖较新的已提交登录，即使期望状态随后又变回 `null`，也不会丢失较新的回滚基线。
- **身份 epoch 保护退出后续逻辑。** 每次开始非空身份更新，包括正常轮换和新登录，都会推进 `identityGeneration`。退出在等待存储之后检查 epoch，再清理 UI；严格退出还会在等待旧会话 logout 后检查。较新的登录使旧严格退出失败，普通退出则跳过过时的 UI 清理。凭据操作重试的 generation 与身份 epoch 分开。
- **切换入口、清凭据前和保存地址前都复查身份。** App 的 `changeServer` 在任何异步会话 teardown 之前捕获身份 epoch。`switchServerAfterAuthClear` 等待 teardown 后、清除凭据前同步确认 epoch 未变，再等待清除操作成功，最后检查当前身份仍为 `null` 且 epoch 未变才保存地址和重新加载。这样在 teardown、凭据删除或服务 logout 挂起期间发生的新登录都会使旧切换失效，不会清除较新的凭据或改写地址。

普通登录和普通退出仍按原约定立即提交运行期状态；普通凭据持久化失败继续使用现有提示和重试路径。严格服务切换继续要求凭据清理成功。这次修复没有修改 Go 服务端、Rust/native 实现、真实凭据存储接口或服务协议。

## 已有验证证据

前端测试、生产构建和原始竞态场景先由主代理执行。独立测试代理在原生 teardown 窗口补丁前重跑了当时的完整前端测试集和构建。开发代理将切换入口 epoch 校验及三项单元回归加入后，最新完整前端测试和生产构建再次通过。主代理在将本地密码输入改为运行时生成的合成值后，重跑了四项新增浏览器场景和原始竞态脚本。本文编写者完成了代码交叉审查。

| 检查 | 结果 | 证明范围 |
|---|---|---|
| `npm test`（包括 teardown 窗口回归后的最终运行） | **PASS — 216/216，0 失败、0 跳过** | 完整前端 Node 测试套件，包含 8 个新增 guard/持久化时序测试，以及服务切换检查测试和 3 个 teardown 窗口测试 |
| `npm run build` | **PASS** — TypeScript 检查与 Vite 8.3.8 生产构建 | 开发代理对加入入口身份检查后的代码重新构建 |
| GitHub Actions run `47646484806` | **PASS — 8/8 jobs** | 最终工作流 HEAD 为 `f7281b83dbc1db852d7a27e7d16b0c0b40e09e31`；前端、服务端、组件清单、Rust 审计、Windows 桌面、Windows 安装包、Compose 和部署验证均显示成功。公开页面显示总体状态和作业结果；详细步骤日志需登录，本记录不据此声称未观察的单步结果 |
| 生产构建浏览器原始竞态，旧实现 | **EXPECTED FAIL** — `lateWrites=1`、`oldStateAtNewService=6`、`storedStatePresent=true` | 控制删除与刷新完成顺序，确认旧实现可在删除后恢复旧服务凭据 |
| 同一生产构建浏览器场景，修复后 | **PASS** — `lateWrites=0`、`oldStateAtNewService=0`、`storedStatePresent=false` | 原竞态时序下，没有旧刷新结果排入删除后的持久化写入，也没有向新服务模拟路由发送旧身份 |
| 构建后重跑原始竞态脚本 | **PASS** — `node .local/g1-client-refresh-switch-review-20261206/repro.mjs` | 再次确认 `0/0/false`，脚本观测到的 8 个服务请求均由本地 Playwright 路由处理 |
| 严格删除凭据失败时的服务切换 UI | **PASS** — `node .local/g1-client-refresh-switch-review-20261206/verify-failure-and-login-races.mjs` | 删除失败后保留原账号、原服务地址和原持久化状态，没有写入操作、新服务请求或页面重载 |
| 删除等待期间新登录的 UI 竞态 | **PASS** — 同上 | guest 用户关闭服务对话框并完成合成登录后，释放旧清除操作仍保留新登录凭据，服务地址保持原值，没有页面重载或新服务请求 |
| logout 请求挂起期间新登录的 UI 竞态 | **PASS** — 同上 | 清除旧凭据后挂起模拟 logout 请求；新登录完成并持久化后再释放 logout，旧切换不清理新身份、不保存新地址，也不重新加载 |
| native teardown 挂起期间新登录的 UI 竞态 | **PASS** — 同上 | guest 用户在模拟 native input-clear 挂起时登录；释放 teardown 后旧切换未调用凭据删除、没有访问新服务，也未保存新地址或重新加载 |

新增单元测试覆盖：开始清除即失效旧异步作用域、延迟刷新不能排在严格删除之后写入、单次失败恢复基线、旧失败不能解除较新的清除、旧清除不能覆盖或回滚新登录、正常轮换推进身份 epoch、较早成功先于较晚失败提交，以及 clear→login→clear 的 ABA 基线保护。服务切换测试还检查 teardown 后先校验身份再清除凭据、teardown 等待期间新登录及 login→logout ABA 都使旧切换停止，以及最后续体中的身份变化不能绕过保存前校验。

本地浏览器诊断脚本位于忽略目录 `.local/g1-client-refresh-switch-review-20261206/`，不是已提交的持续集成测试。原始竞态脚本 `repro.mjs` 和新增故障场景脚本 `verify-failure-and-login-races.mjs` 均在 headless Chrome 中运行 `dist` 中的 Vite 生产构建。新增脚本的所有网络请求都被 Playwright 路由截获并由本地模拟响应；所有 Tauri IPC 都由测试替身提供，凭据存储保存在脚本内存中。服务地址使用 `.invalid` 域名，账号和令牌为合成值，登录密码由模拟脚本在运行时生成。上述证据验证生产前端的浏览器交互和状态顺序，不代表 Windows Credential Manager、已安装的 Tauri 客户端、真实服务端或另一台电脑的行为。

## 尚未覆盖与验收边界

- **NOT VERIFIED — 真实服务 logout 与物理时序：** 本地浏览器脚本覆盖模拟 logout 请求挂起期间的新登录，以及 native teardown 挂起期间的新登录。真实服务端 logout、Windows Tauri IPC 和本机凭据链路没有参与这些场景。
- **NOT VERIFIED — 真实 Windows 凭据链路：** Windows Credential Manager 的真实删除/失败行为、Tauri IPC、打包后 WebView 呈现和重启恢复未在本次 mock 浏览器验证中验收。
- **NOT VERIFIED — 双 Windows 实机：** 第二台 Windows 安装、证书信任、真实 HTTPS/WSS、两机媒体与输入、断开及恢复仍需物理设备验收；本次结果不扩展此前的实机结论。
- 本次没有验证真实服务部署、数据库、网络传输隔离、真实 token 撤销、屏幕采集或远程输入，也没有新增性能或安全阶段通过声明。

## 本次文档变更

本记录保存 `G1-AUTH-08` 的根因、最终实现约束、旧实现失败到修复通过的模拟证据、严格删除失败与三类等待窗口中新登录的浏览器结果，以及尚待完成的真实服务、Windows 凭据和物理设备验证。
