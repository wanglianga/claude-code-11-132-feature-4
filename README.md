# 条件登记表设计与填写平台

业务人员自行设计一份**会随答案变化的登记表**：填写者改动前面的选项后，后面不再适用的答案不会继续生效。
React + TypeScript 前端、FastAPI 后端、PostgreSQL 存储，自带虚构登记样例、本地账号与提交列表，**不连接任何外部政务系统**。

---

## 1. 功能与语义（实现要点）

### 字段与条件
- 字段类型：`text` 文本、`boolean` 布尔、`single_select` 单选、`decimal` 十进制定点数（声明 `scale` 小数位）。
- 每个字段有**稳定身份 `id`**（发布后不可改语义）、顺序 `position`、类型、`required`、显示条件 `condition`。
- 条件表达式只允许：`equals` 相等、`num` 数值大小（`lt/le/gt/ge`）、`isEmpty` 为空、`and/or/not`。**不执行任何脚本**。
- `condition = null` 表示始终显示。

### 显示状态计算
- 依赖图按**拓扑顺序**求值：字段只在它引用的字段求值之后才计算。排序键为 `(position, id)`，前端与后端一致。
- 被隐藏字段**视为空值**参与下游条件：`isEmpty(隐藏字段)` 为真，`equals` / `num` 与该字段比较为假。
- 被隐藏字段**不进入当前有效答案集合**，**不触发必填校验**。

### 空值语义（关键）
- **空 ≠ 0 ≠ false ≠ ""**。空（未填写 / 隐藏）是一个独立状态。
- 仅 `isEmpty` 对空成立；`equals`、`num` 遇空一律为 `false`（`and`/`or`/`not` 照常组合）。
- 隐藏前的输入可暂存在本机（localStorage），重新显示时可一键恢复；但**服务端正式提交只接受提交当时显示且通过校验的字段**。

### 十进制（拒绝二进制浮点）
- 值以**整数 minor units + 声明 scale** 保存（例如 `0.10` @ scale=2 → `10`），前后端都用整数/BigInt 运算。
- 输入小数位超过声明精度直接**拒绝**（错误码 `decimal_precision`），绝不静默舍入；输入浮点数或指数表示同样拒绝。
- 呈现时按 scale 还原为 `"0.10"` 这样的精确字符串。

### 求值策略（解释 vs 编译）
- **解释模式**：每次填写重新遍历条件定义求值，易跟随新定义，但大表反复解析。
- **编译模式**：发布时把每个字段的条件编译成后缀指令序列（`ISEMPTY/EQ/NUM/AND/OR/NOT`），同版复用；发布或引擎语义变化（`ENGINE_VERSION` / 定义哈希变化）时自动判定计划过期并需重建。
- 发布时同时用**随机 + 边界探针**对照解释语义核对编译计划，不一致则拒绝发布。
- **设计预览、填写、服务端复核三处使用同一引擎语义**，产出相同有效集合。

### 版本与提交
- 发布生成**不可变表单版本**（`form_version`），草稿绑定其 `version_id`；设计改稿不影响已填记录。
- 提交携带：`requestNo` 请求号、`draftRevision` 草稿修订、`versionId`。
  - **同请求号同内容**重试 → 返回原提交结果（`idempotentReplay: true`）。
  - **同请求号不同内容** → `409 request_conflict`。
  - 草稿版本已非最新发布版 → `409 stale_version`（旧版提交被拒）。
  - 草稿修订号过期 / 两端同时保存 → `409 draft_conflict`（乐观锁）。

---

## 2. 目录

```
backend/
  app/
    core/model.py        # 定义校验：id/类型/操作数类型/未知引用/环检测/拓扑
    core/decimal_util.py # 精确定点解析（整数 minor units）
    core/engine.py       # 解释求值 + 编译计划 + 探针核对
    core/seed.py         # 虚构样例“家用辅助器具登记表” + “双人协办登记表”
    services/            # forms / drafts / submissions / bench / collab
    services/collab.py   # 多人协作：字段授权投影、串行命令、幂等、清退、审计、提交锁
    main.py              # FastAPI 路由（API + 可选托管前端）
    openapi.py           # OpenAPI 3.1 标签化文档 + Swagger UI
  tests/test_api.py      # 18 个后端/Python 语义测试
  tests/test_collab.py   # 15 个多人协作端到端测试
  tests/conftest.py      # 隔离 forms_test schema + TestClient
  scripts/gen_parity.py  # 生成跨引擎一致性夹具
  scripts/collab_scenario.py # 双人协作 38 断言活服务器剧本（stdlib）
frontend/
  src/engine.ts          # 与后端逐字对齐的 TS 引擎（解释 + 编译）
  src/decimal.ts         # BigInt 精确定点
  src/collab/protocol.ts # 协作协议纯函数（错误分类/投影合并/事件文案）
  src/collab/scenario.ts # 浏览器内双人剧本运行器（clerk/clerk2 双 actor）
  src/hooks/useCollabSession.ts # 轮询/防抖命令/冲突自动重试/撤权丢弃
  src/components/collab/ # 工作台、授权矩阵、审阅时间线、剧本控制台
  src/pages/             # 总览 / 设计 / 填写 / 多人协作 / 提交列表 / 验证实验室
  src/__tests__/         # 9 引擎语义 + 265 跨引擎夹具 + 8 协作协议测试
shared/parity-fixtures.json
Dockerfile / docker-compose.yml
```

---

## 3. 本地启动（容器内已预装运行时）

### 方式 A：Docker Compose（评审环境含 Docker 时）
```bash
docker compose up --build
# 前端+API: http://localhost:8000   Swagger: http://localhost:8000/docs
```
Compose 会起 PostgreSQL 18 与单服务（FastAPI 同时托管构建后的 SPA）。
> 说明：当前开发容器内没有 docker CLI，因此 Compose 镜像构建未在本轮实测；本轮实测走的是方式 B 的直接运行与完整测试。

### 方式 B：本机直接运行（本仓库默认预装了 PG）
```bash
# 1) 后端
cd backend
/opt/python-3.12/bin/python3 -m venv .venv
.venv/bin/pip install -r requirements-dev.txt
DATABASE_URL=postgresql://ccdev:ccdev@127.0.0.1:5432/ccdev FORMS_SCHEMA=forms_dev \
  .venv/bin/python -m uvicorn app.main:app --host 0.0.0.0 --port 8000
# 表结构在启动时自动建立；样例表单自动 seed 并发布 v1

# 2) 前端（开发热更新，代理 /api 到 8000）
cd frontend
/opt/node-22/bin/npm install
/opt/node-22/bin/npm run dev   # http://localhost:5173
```
> 只跑单服务也可：`cd frontend && npm run build` 后，FastAPI 会托管 `frontend/dist`，直接访问 `http://localhost:8000`。

---

## 4. 本地账号（虚构）

| 用户名 | 密码 | 角色 |
| --- | --- | --- |
| `admin` | `admin123` | 设计者（建表/发布） |
| `clerk` | `clerk123` | 经办人甲 · 李填（协作草稿所有者） |
| `clerk2` | `clerk2123` | 经办人乙 · 王协（被授权协办员） |
| `reviewer` | `review123` | 复核员（协作记录全字段只读审阅） |

页面左下角可切换身份（通过 `X-User` 请求头传递）。所有数据为虚构样例。

> 多人协作见第 5A 节：左侧导航「多人协作」（`#/collab`）提供一键双人剧本、字段授权、协作工作台与审阅记录。

---

## 5. 验证方式

### 自动化测试（已实际执行通过）
```bash
# 后端 33 个测试（18 个原有语义 + 15 个多人协作，使用隔离 schema forms_test，自动重建）
cd backend
FORMS_SCHEMA=forms_test .venv/bin/python -m pytest tests -q
# 实测 => 33 passed

# 前端 282 个测试（9 引擎语义 + 265 跨引擎夹具/自检 + 8 协作协议纯函数）
cd frontend
/opt/node-22/bin/npm test        # 实测 vitest run => 282 passed
/opt/node-22/bin/npm run typecheck   # 实测 tsc -b --noEmit 无错误
/opt/node-22/bin/npm run build       # 实测 vite build 成功，FastAPI 托管 dist
```

### 双人协作端到端剧本（已实际执行通过）
先按方式 B 启动后端（`FORMS_SCHEMA=forms`，启动时自动 seed 家用样例与“双人协办登记表”并发布 v1、建好编译计划），然后：
```bash
cd backend
.venv/bin/python scripts/collab_scenario.py http://127.0.0.1:8000
# 实测 => 38 项断言全部 PASS，结尾打印 SCENARIO_OK
```
该脚本用 `clerk`（所有者）与 `clerk2`（协办）两个账号经真实 HTTP 跑完全部碰撞场景，并对**每一条协办响应**做未授权机密泄漏检查。

### 已实测验证的结论（本轮）
- 后端 pytest：**33 passed**（含 `tests/test_collab.py` 15 个：投影字段隔离、陌生人 403、独立说明并发、同金额 `revision_conflict`+重试、先写编号再隐藏的派生清退、先隐藏再写 `field_hidden_update_rejected`+拒绝重放、权限中途撤回 403/投影收缩/重连 403、类型与未知字段、命令幂等与异内容冲突、审计脱敏与分页、所有者提交修订锁定/退回复核/幂等重放/并发提交单赢/必填拦截）。
- 前端 vitest：**282 passed**；`tsc -b --noEmit` 无错误；`vite build` 成功。
- 活服务器剧本脚本：**38/38 PASS，SCENARIO_OK**（覆盖题目四个指定展示场景 + 幂等/重连/脱敏/提交锁）。
- Swagger UI `/docs` 与 `/openapi.json` 返回 200，含 `collab` 标签下 7 个路径。
- 浏览器实测（Playwright Chromium 140，对 `http://127.0.0.1:8000` 托管的最终构建 SPA，无头）：
  - 打开「多人协作」页点击「运行双人剧本」，页面内逐步断言 **38/38 通过** 并渲染 `SCENARIO_OK`；结束后所有者投影含全部 8 字段与随机机密值，clerk2 投影仅含 5 个授权字段且 DOM 中无机密值、无 `owner_note/internal_note` 行；
  - 真实身份流：clerk 一键建演示草稿 → 授权矩阵可见 → 填 `owner_note` 命令返回「已接受·草稿 r2」→ 审阅时间线含接受事件；切换 `cf.user=clerk2` 重载同一草稿 → 只渲染授权字段、无授权矩阵、整页不含所有者说明值，clerk2 写 `partner_note` 被接受（r3）；
  - 所有者经 API 中途收回 device 字段授权后，clerk2 轮询（2s）后字段收缩为 `partner_note/amount`；
  - 全程无 `pageerror`/未处理 JS 错误、无失败网络请求（控制台中仅有场景故意触发的 403/409 资源日志，已由步骤断言覆盖）。
  - 截图存于验证环境 `/tmp/pw-01..06-*.png`（落地页、剧本报告双投影、clerk 工作台、clerk2 工作台、撤权后视图）。

跨引擎一致性夹具由 `backend/scripts/gen_parity.py` 生成，后端与前端同一组 264 个用例逐一比对 `visible/effective/errors/ignoredHidden`，确保三处（预览/填写/复核）语义一致；本轮协作功能只复用同一引擎与标量字段，未改动条件语义。

---

## 5A. 多人共同填写（本迭代新增）

两位经办人共同补一份登记表，**不能把两次局部成功拼成违反显示规则的草稿**。实现为通用的协作草稿子系统（对任意已发布标量表单版本可用），并内置专用样例表单「双人协办登记表（协作演示样例）」（`/api/meta.collabFormId`），字段：`owner_note`（所有者说明）、`partner_note`（协办说明）、`amount`（共享金额，scale=2）、`carry_device`（设备选项开关）、`device_no` / `device_kind`（仅 `carry_device=true` 显示）、`partner_phone`、`internal_note`（仅所有者可见的敏感字段，用于泄漏断言）。

### 协议与并发模型（草稿串行器 + 修订栅栏）
- 每条命令 `POST /api/collab/drafts/{id}/commands`  body：
  `{ requestNo, baseRevision（草稿版）, seenRevision（用户所见修订）, changes: {字段id: 值} }`。
  十进制仍走精确字面量（字符串），布尔/单选/文本按原类型；清空传 `null`。
- 服务端在**单事务**内对草稿取 `pg_advisory_xact_lock(hashtextextended('collab:<id>'))` + `SELECT ... FOR UPDATE`：所有协作者命令按到达顺序串行处理，条件传播统一在最新状态上计算（即题目允许的“草稿串行器”路径；无关字段也会经同一把锁排队，但命令本身是毫秒级纯内存求值 + 一次事务）。
- 锁内顺序：① `(draft, actor, requestNo)` 幂等查（接受/拒绝都存结果，重复请求原样回放，绝不二次应用；同号异内容 `409 request_conflict`）→ ② 字段集合权限（直接改动的每个字段必须在该用户 `editFields`；所有者全有；`reviewer` 全只读）→ ③ 草稿开放状态 → ④ `baseRevision == 当前修订` 栅栏，不符 `409 revision_conflict` 并回传 `currentRevision` → ⑤ 字段存在性与类型/精度（`422 collab_field_type/unknown_field`）→ ⑥ 按**当前上游答案**求值，目标字段当前隐藏则 `409 field_hidden_update_rejected`，附带可读的上游变化解释（引用字段标签、当前值与条件）→ ⑦ 合并改动后全量拓扑求值，新共享答案只保留提交后仍显示且非空的规范值，**被条件传播隐藏的字段值从共享 `answers` 中清退**，生成 `evict` 审计事件 → ⑧ 草稿修订 +1、写命令记录与审计事件、原子提交，返回 `{revision, applied, evicted, delta, snapshot}`。
- 两条碰撞次序都由服务端保证：**先写编号再隐藏**——写命令在 `carry_device=true` 时接受；随后关选项的命令触发传播，`device_no/device_kind` 被移出共享有效答案并记录派生清退（所有者响应与审计可见原因）。**先隐藏再写**——后到的写命令在第 ⑥ 步被拒并解释“上游『是否携带设备』当前为否……隐藏字段更新一律拒绝，不自动复活上游条件”；同请求号重放返回同一拒绝。
- 权限中途撤回：`PUT /api/collab/drafts/{id}/grants/{username}`（仅所有者）提交 `{editFields, viewFields}`；空集合即删除授权。授权变更使修订 +1 并写 `grant_change` 事件。被撤字段的下一条命令 `403 collab_forbidden`（带 `deniedFields`）；授权全删后该用户 `GET 快照` 为 `403 collab_access_denied`。前端会话在 403 时丢弃该字段待发/重试，**不重放已撤权限的命令**；断线/轮询重连只 `GET` 当前获准投影。
- 投影即边界：`GET /api/collab/drafts/{id}` 返回的 `projection.answers` 只含调用者 `viewFields`（编辑隐含查看；所有者/reviewer 全字段）中的当前值；`fieldStates` 给出其获准字段的 `visible/editable/reason`；表单定义（不含答案值）照常下发以便渲染。命令响应里的 `snapshot` 同口径；审计 `GET .../events` 对 `changes/applied/delta/evicted/上游事实` 按查看集脱敏（未授权值置空并标 `redactedFields`）。**未获准值在服务端就被过滤，不存在“先发浏览器再遮”。** 隐藏值的本机暂存只存在于各浏览器 localStorage（原有单填页机制），协作共享通道不携带任何隐藏值。
- 所有者正式提交 `POST /api/collab/drafts/{id}/submit` body `{requestNo, expectedRevision}`：同一把串行锁内 `FOR UPDATE` 校验修订；他人命令先成功使修订前进时，旧提交 `409 collab_review_required`（回传当前修订与所有者全量快照，并写 `submit_rejected` 审计），前端展示“退回复核”，按新修订重新提交；提交时服务端以锁内当前共享答案重新求值 + 必填校验（`422 validation_failed`，草稿保持开放），通过后写 `submission`（新增 `collab_draft_id` 关联）、置草稿 `submitted` 并锁定（后续命令 `409 draft_closed`）。提交请求号同样幂等；两个并发提交在锁上串行，恰一个成功、另一个收到 `collab_review_required`（有线程级测试覆盖）。

### 界面与手工验证（浏览器）
- 导航「多人协作」→ 顶部「双人协作剧本 · 一键端到端演示」点击运行：页面以 `clerk`/`clerk2` 两个身份（请求头覆盖，不依赖左下角切换）自动执行上述全部节拍，逐条显示 ✓/✕ 与解释，结束后并排渲染两个账号的**获准投影表**，可直观看到协办视角没有 `owner_note/internal_note` 行。
- 真实双人操作：左下角切到 `clerk` → 「一键创建演示草稿（含授权）」进入工作台；在另一浏览器/隐身窗口把身份切到 `clerk2` 并打开同一草稿（列表可见）。工作台 2 秒轮询 + 在线/可见性刷新；文本/小数输入防抖 650ms 发命令，离散控件即时发；旧修订冲突会自动取最新投影、校验资格后以新请求号重试一次，并显示“⟳ 冲突重试”。
- 所有者工作台顶部为字段授权矩阵（每字段 无/查看/编辑），右下为「协作审阅记录」时间线（接受/拒绝/清退/授权/提交/退回复核，可展开原始 detail），左下为所有者提交卡（请求号 + 锁定修订；冲突后出现复核横幅与“按 rN 重新提交”）。
- 命令行复现：`python backend/scripts/collab_scenario.py`（38 断言）；自动化：`pytest backend/tests/test_collab.py`（15 测试）。

### 原样例表单的手工验证脚本（浏览器中，基线单填流程）
打开 `http://localhost:8000`，在左侧「填写」进入家用辅助器具登记表，按下列步骤复现原有条件语义（多人协作见上方 5A）：

1. **“先填设备再改否”**：进入样例“填写”页 → 开始填写 → “是否携带设备”选“是”，填设备编号与类别 → 改回“否”。
   → 设备字段隐藏，输入进入右侧“本机草稿暂存”；提交后“已丢弃的隐藏字段”含 `device_no/device_kind`，正式有效答案中不含设备号。
2. **金额 0 / 空 / false / 0.10**：`设备数量=0` 或留空都会让“申请补贴金额”隐藏；数量=2 时填 `0.100` 会被拒绝（精度），`0.10` 原样保留。
3. **设计预览**：设计页切到“预览”，与填写页、服务端复核得到相同有效集合。
4. **验证实验室**（左侧导航）一键运行全部：
   - 客户端伪造隐藏值 → 服务端丢弃；
   - 循环条件 → 发布被拒（`a → b → a`）；
   - 未知字段 / 类型不符 → 被拒（`unknown_ref`、`operand_type`）；
   - 旧版草稿提交 → `409 stale_version`；
   - 两端同时保存 → 一方成功、一方 `409 draft_conflict`；
   - 20 分支重复填写性能对照（解释 vs 编译）。

### OpenAPI / Swagger UI
- 文档：`http://localhost:8000/docs`（OpenAPI 3.1，按 `meta/forms/engine/drafts/submissions/collab` 分组，含本地账号安全方案 `X-User`；账号含新增 `clerk2`）。

---

## 6. 关键 API 速览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/forms` · `/api/forms/{id}` | 列表 / 详情（含依赖图与版本） |
| PUT | `/api/forms/{id}/draft` | 保存设计草稿（校验失败 422） |
| POST | `/api/forms/{id}/validate` | 仅校验定义，返回依赖图 |
| POST | `/api/forms/{id}/publish` | 发布不可变版本 + 编译并核对条件计划 |
| POST | `/api/forms/{id}/preview` | 用当前定义（解释语义）预览有效集合 |
| POST | `/api/versions/{vid}/evaluate` | 服务端复核任意答案的有效集合 |
| POST | `/api/versions/{vid}/plan/rebuild` | 重建并核对编译计划 |
| POST | `/api/drafts` | 基于版本创建草稿 |
| PUT | `/api/drafts/{id}` | 乐观锁保存（`expectedRevision`） |
| POST | `/api/drafts/{id}/submit` | 正式提交（幂等请求号 + 版本 + 修订） |
| GET | `/api/submissions` | 提交列表（服务端复核快照） |
| POST | `/api/versions/{vid}/bench` | 20 分支解释/编译性能对照 |
| POST | `/api/collab/drafts` | 创建协作草稿（所有者=当前账号，可带 initialAnswers） |
| GET | `/api/collab/drafts` | 我拥有/被授权/可审阅的协作草稿列表 |
| GET | `/api/collab/drafts/{id}` | 当前用户的**字段投影**快照（值按字段集合过滤 + 字段资格状态） |
| POST | `/api/collab/drafts/{id}/commands` | 协作者命令（requestNo/baseRevision/seenRevision/changes；串行处理、幂等、冲突/隐藏/权限拒绝） |
| GET | `/api/collab/drafts/{id}/events` | 审阅时间线（afterSeq 分页；按查看集脱敏） |
| GET/PUT | `/api/collab/drafts/{id}/grants[/{username}]` | 所有者查看/设置字段集合授权（空集合=撤回） |
| POST | `/api/collab/drafts/{id}/submit` | 所有者按 expectedRevision 锁定提交（过期 409 collab_review_required） |

---

## 7. 设计取舍说明

- **发布即编译**：每次发布同时编译条件计划并用解释引擎对拍，保证两者一致后才可发布；引擎版本或定义哈希变化时计划自动失效。
- **三处同源**：前端 `engine.ts` 与后端 `engine.py` 采用相同的数据形状与拓扑排序，264 条夹具用例逐条比对锁定一致性。
- **十进制无浮点**：全链路整数 minor units（Python `int` / TS `BigInt`），超精度拒绝而非舍入。
- **隐藏值不可伪造**：服务端以自身求值结果为准，客户端塞入的隐藏字段一律丢弃并记录于 `ignoredHidden`。
