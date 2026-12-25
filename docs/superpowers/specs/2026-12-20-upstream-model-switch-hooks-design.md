---
id: upstream-model-switch-hooks
batch: 2
title: WP2-C：PreModelSwitch、PostModelSwitch 与 Cache/Token 契约
date: 2026-12-20
status: approved
---

# WP2-C：PreModelSwitch、PostModelSwitch 与 Cache/Token 契约

## 1. 问题与约束

WP2-C 负责两个 ignored 条目：`PreModelSwitch` 与 `PostModelSwitch`。目标是在真实模型切换入口和下一模型请求上对齐上游 2.1.311，而不是只补 executor、schema 或矩阵说明。

当前 `/model` 与 picker 已有部分 Pre/Post 调用，但 `context_tokens/prompt_cache_warm/estimated_cache_write_usd/pricing` 仍是硬编码默认值；timeout 未统一 fail-closed，ask 未进入真实决策，SDK 和 fast/config/fallback/resume 未完整接入，Post 输出被 drain 丢弃。Post 的 5 秒下一 prompt 等待被误当作执行 timeout，latest-only 和后续请求交付尚不存在。

约束：复用 WP2-A/B 的 owner context、ALS、hook executor、错误边界与 cleanup；复用现有模型 canonicalization、模型写入、settings、QueryEngine 和 mock/dist 设施，不新建第二套 hook 协议或全局模型 runtime。不得用 callback 被调用代替真实切换/下一请求证据，不用 skip、假断言或矩阵状态冒充完成。真实 provider、账号、远程 managed 服务和 live-required 验证未执行就不得写成通过。

## 2. 设计理由与备选方案

| 方案 | 内容 | 取舍 | 决策 |
|---|---|---|---|
| A：owner 注入协调器 | Pre/apply、Post owner 队列、cache/modelPricing 只读推导，调用方提供 messages accessor | 与上游 VT/LMo/NMo/wjs 状态机一致，入口复用且不读全局 usage | **采用，用户已批准** |
| B：统一全局模型 runtime | 中央 registry 接管全部模型写入和 Query 调度 | 边界集中但改动面大，易形成第二套模型系统 | 不采用 |
| C：逐入口局部修补 | model.tsx、fast、Config、sdkQuery、fallback 各自实现 | 初期较少，但 decision/cache/Post 队列继续分叉 | 不采用 |

### 三层证据与决策表

| 决策 | 官方文档/冻结 inventory | 2.1.311 本机二进制 | 本仓库真实契约与结论 |
|---|---|---|---|
| Pre 的入口与 source | `/model`、picker、`/config`、fast、SDK `set_model`、`apply_flag_settings`；source 为 command/picker/sdk | `VT/LMo` 和 latestPick 分支覆盖这些请求；auto/resume 不走 Pre | 所有入口接同一协调器，不能只接 model.tsx |
| Pre 决策 | deny > ask > allow；timeout fail-closed；ask 仅交互 `/model` 可询问 | `LMo` 聚合 blocking/ask/allow，`VT` 后重读模型并重验一次，latestPick 防旧写入 | 当前只看 blockingError 不够；非协作 callback 也必须有 30s 总上限 |
| Post 的触发 | 任意真实模型变化，auto/resume 也执行；fallback chain 单 turn 替换不执行 | `NMo` 记录 landedOn 并执行默认 30s hook | 只在真实值变化后执行；plan 进出按实际 from/to |
| Post 下一请求 | additionalContext/plain stdout 入下一请求；下一 prompt 最多等 5s，超时顺延；latest-only | `wjs` 等待 inFlight 最多 5000ms，过滤最新 toModel 并去重 | 当前 Post 结果被 drain；需要 owner-local queue 与真实 Query drain，30s 执行与 5s 等待分离 |
| Cache 输入 | context 为最后响应 input+cacheRead+cacheWrite+output，首响应前 0；warm/TTL 属当前会话 | `x3e` 从 requestJournal 最后主线程 context 与 cache warm/TTL 推导 | 调用方提供 messages accessor，不读全局累计 modelUsage/cost |
| 定价 | configured/catalog/default；managed modelPricing 未确认前用 catalog | `E3e/bEn` 按目标模型/cache TTL 返回估算与价格来源 | 实现 managed-only modelPricing 只读依赖，三个 setting 条目不转 aligned |
| SDK 原子性 | set_model deny reason 返回；含 model 的 apply_flag_settings 失败不得部分应用 | 二进制有 verdict_pending/model_not_current 和“changes nothing”路径 | deny/timeout/stale 时整个请求不应用任何设置 |
| 生命周期 | Post 不可阻止切换，但关闭后不得迟到交付 | NMo 的 inFlight/pending 按 session 归属 | query cleanup 取消执行并清 owner；5s drain 超时不丢输出到其他 owner |

证据锚点：官方 hooks 文档的 PreModelSwitch/PostModelSwitch 小节、官方 settings-reference 的 modelPricing 小节及冻结 `inventory.json`；本机 2.1.311 二进制 `/tmp/wp1-upstream/package/claude`（SHA-256 `85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161`）中的 `VT/LMo/NMo/wjs/E3e/bEn`；本仓库 `commands/model/model.tsx`、`utils/hooks.ts`、`utils/sdkQuery.ts`、`QueryEngine.ts`、`utils/tokens.ts`、`utils/modelCost.ts` 与 settings/runtime。当前证据不含真实 provider、远程 managed 服务或 live-required 验证。

## 3. 目标与非目标

### 目标

- 所有真实切换入口执行正确的 Pre 决策和 Post 触发；SDK 含 model 的 apply_flag_settings 原子生效或失败。
- Pre 的 cache/token 字段由最后主线程响应和真实价格来源推导，Post context 在正确下一请求中 latest-only 交付。
- 独立终审和用户批准后，矩阵由 **117 aligned / 596 ignored** 变为 **119 aligned / 594 ignored**，8 blocked / 10 excluded 与原始 620 IDs 不变。

### 非目标

- 不把 `setting:modelPricing`、`modelPricing.multiplier`、`modelPricing.overrides` 转为 aligned；它们仅作为本包只读依赖实现。
- 不处理 WP3 的 Query result usage/cost 全局并发归因，不新增全局 usage/cost 死状态。
- 不实现 WP2-D 的 watcher、agent/team/task、MCP elicitation 或 worktree。
- 不执行真实 provider、账号、远程 managed 服务或 live-required 验证。

## 4. 架构、模块与数据流

### 4.1 架构与资源边界图

```text
/model / picker / config / fast / SDK controls / auto / resume
                    │
                    ▼
        当前 owner 的 messages accessor
                    │
                    ▼
       cache/modelPricing 只读推导
                    │
                    ▼
       PreModelSwitch 协调器
  fields → decision → stale revalidate → apply?
                    │
          ┌─────────┴──────────┐
          ▼                      ▼
   模型值实际变化           拒绝/无变化
          │                    │
          ▼                    ▼
 Post landedOn/inFlight      不写模型、不发 Post
          │
          ▼
 owner pending/latest-only
          │
          ▼
 下一真实模型请求前 drain（最多等 5s）
          │
          ▼
 additionalContext/plain stdout → 仅最新目标请求
```

模块边界：

- `src/utils/model/modelSwitch.ts`：Pre fields、decision、30s fail-closed、状态重验、latestPick 和实际 apply。调用方注入 messages accessor、模型写入与可选确认回调。
- `src/utils/model/postModelSwitchQueue.ts`：owner-local landedOn/inFlight/pending/latest-only；hook 默认 30s，drain 在下一请求边界最多等 5s。
- `src/utils/model/modelSwitchPricing.ts`：last-response context、cache warm/TTL、cache-write 估算与 managed configured/catalog/default 只读推导。
- `src/commands/model/model.tsx`、fast、`/config`、`utils/sdkQuery.ts`、自动 fallback 与 resume：统一调用协调器；auto/resume 跳过 Pre。
- `src/QueryEngine.ts`/`src/query.ts`：每次真实模型请求前 drain Post queue，保持其他 attachment 顺序，不把 Post 输出误投到旧目标或另一 owner。
- `src/utils/settings/*`：复用 managed 来源、remote 已确认决策和 host managedSettings fallback，不重写设置合并。

### 4.2 关键流程与失败路径

**PreModelSwitch**

```text
读取 from/to/requested/source 和 messages
→ 计算 cache/context/pricing
→ 执行 Pre（默认 30s，deny > ask > allow）
→ 非交互 ask 拒绝；交互 /model 可确认
→ 重读模型：变化则重验一次，再变则拒绝
→ latestPick 校验后原子应用
→ 仅真实值变化时调度 Post
```

- exit 2/block、timeout、managed hook 不可用均拒绝；其他非 0/2 为非阻塞错误。`allow` 跳过交互 warm-cache 确认，`ask` 只有交互 `/model` 可弹窗，其他 surface 拒绝。
- `set_model` 返回原 deny reason；含 model 的 `apply_flag_settings` 在 deny/timeout/stale 时不应用任何设置，成功才原子应用全部。
- 非协作 callback 也由 30s 总上限终止等待；迟到 settle/rejection 被观察但不改变决定。latestPick 旧写入不得覆盖新选择。

**PostModelSwitch**

```text
真实模型变化
→ 记录 landedOn(toModel) 并启动 hook（默认 30s）
→ additionalContext/plain stdout 进入 owner pending
→ 下一请求最多等 inFlight 5s
→ 只取 landedOn 最新目标输出并去重
→ 超时则保留下次 drain；close 则清 owner、禁止交付
```

- auto 的 requested_model=null，resume 为恢复值；fallback chain 单 turn 替换不触发。重复 setModel 同值不触发 Pre/Post。
- drain 的 5s 超时不取消或丢失 inFlight，输出留到后一请求；旧目标仅在 drain 过滤，不提前写入其他目标请求。
- Post 不可阻止已发生切换，但 owner cleanup 可取消执行并禁止迟到输出。

**Cache/modelPricing**

- context_tokens 是最后响应 input+cacheRead+cacheWrite+output，首响应前为 0；不用累计 modelUsage 代替。
- warm 表示当前模型 cache 在 TTL 内仍可能有效；cache_ttl 取切换前主会话，不取目标模型。
- estimated_cache_write_usd 按 to_model 和 TTL 估算，不含下一响应，最多四位小数。
- remote 未确认 modelPricing 时保持 catalog；确认后按 multiplier/overrides 计算 configured。无 configured 用 catalog，未知 to_model 用 default。host fallback 仅无 managed key 且明确 managed-by-host 时使用。

### 4.3 核心对象生命周期七列表

| 对象 | 创建 | 首次激活 | 正常运行 | 更新/刷新 | 失败 | 释放/清理 |
|---|---|---|---|---|---|---|
| Pre request | 用户/客户端请求切换 | fields 构造完成 | 决策、重验、apply | 每次请求新建 | deny/timeout/stale 不应用 | 完成后丢弃；无 Post 若未变化 |
| latestPick | owner 发起 Pre | 决策完成前 | 防止旧异步写入 | 新请求递增 | 失配即放弃 | 请求结束清理，不覆盖新选择 |
| Post landedOn | 真实模型变化 | Post 调度 | 记录最新 toModel | 新切换覆盖 | close 后禁止交付 | owner cleanup 清空 |
| Post inFlight | hook 开始 | 执行中 | 下一请求最多等 5s | settle 后删除 | 超时顺延，异常隔离 | cancel/detach，不残留 owner |
| Post pending | hook 产出 context/messages | drain 候选 | latest-only 去重 | 每次 drain 取走当前批次 | 非最新目标丢弃 | close 清空，不跨 owner |
| Pricing snapshot | 每次 Pre | fields 计算前 | context/warm/TTL/price | remote 确认后重算 | 无配置回退 catalog/default | 请求结束释放，不写 settings |
| Messages accessor | owner 注入 | Pre fields 读取 | 返回当前主线程消息 | 每次请求重新读取 | 不用全局累计值 | 请求结束释放引用 |

## 5. 失败语义与工程取舍

### 5.1 Pre 决策与原子性

- 决策优先级为 deny > ask > allow。非交互 ask 视为拒绝；交互 `/model` 可确认，取消确认不写模型。
- timeout、控制流关闭、managed hook 不可用 fail-closed；普通非 0/2 错误不阻断。非协作 callback 也受 30s 总上限。
- hook 后重读模型，发生变化重验一次，再变则拒绝；latestPick 防止旧 Promise 覆盖新选择。
- `apply_flag_settings` 含 model 时原子执行，失败不改变 model 或其他 flag；成功才全部应用。

### 5.2 Post 队列与下一请求

- hook 默认 30s，下一 prompt 最多等 5s；两个 timeout 不混用。
- additionalContext/plain stdout 只进入下一份真实模型请求；超时顺延，latest-only，重复 context/message 去重。
- auto/resume/plan 按实际 from/to；fallback chain 单 turn 替换不触发。
- close 可取消执行并清 landedOn/pending/inFlight，不允许迟到输出进入其他 owner 或后续 query。

### 5.3 Cache/modelPricing

- context_tokens 来自最后主线程响应 usage，warm/TTL 属当前会话；不读取 WP3 全局累计 usage/cost。
- estimated 按 to_model/cache_ttl 计算，不含下一响应，最多四位小数。
- remote 未确认前 catalog；确认后 configured；无配置 catalog；未知模型 default。
- host fallback 只在无 managed key 且明确 managed-by-host 时使用；非法 managed key 按现有 managed 校验失败，不静默降级。

### 5.4 输出与错误呈现

- systemMessage 可显示，deny reason 原样进入 SDK error；Post 的 blockingError 只作诊断，不能反向取消切换。
- 结构化 stdout 保持合法 JSON/NDJSON，Post context 通过正常 hook attachment 进入模型请求，不拼接 raw OSC。
- 主业务错误优先于 cleanup 次异常；query close 后不再发 Post 消息。

## 6. 现状验收标准

1. SDK `setModel` 的 allow/deny/ask/timeout、非协作 callback 30s、deny reason 均由真实 dist 验证；交互 `/model` ask 接受/取消，其他 surface ask 拒绝。
2. alias/date/provider canonical 与 unknown matcher 正确；managed 不可用 fail-closed；状态变化重验一次，latestPick 旧写入无效。
3. Post additionalContext/plain stdout 出现在真实下一模型请求；5s 后顺延，latest-only、去重、30s 执行默认、auto/resume/plan 与 fallback 负例完整。
4. A/B owner 不交换输出，close 后无迟到交付；`apply_flag_settings` deny 时 model 和其他 flag 不变，allow 后原子生效。
5. context_tokens、warm/cold、cache_ttl、to_model cache-write 估算精确；configured/catalog/default、remote 未确认/确认与 host fallback 各有真实断言。
6. 所有测试使用本地 mock、隔离 HOME/config 和临时命令；全量 test/build/typecheck/integration/design/final/roadmap/diff 全绿。
7. 每任务独立 spec/code review，最终 whole-branch 0 Critical/0 Important；用户批准后才转换精确 2 个 ignored 条目。

## 7. 代码与测试证据

以下为计划新增测试，真实创建并通过后才登记完成：

| 文件 | 计划覆盖 |
|---|---|
| `tests/wp2PreModelSwitchHooks.test.ts` | 决策、canonical、timeout/stale/latestPick、真实 apply 与原子性 |
| `tests/wp2PostModelSwitchHooks.test.ts` | 队列、5s 顺延、latest-only、去重、auto/resume/plan、A/B cleanup |
| `tests/wp2ModelSwitchPricing.test.ts` | context/warm/TTL/estimated、configured/catalog/default、remote 与 host fallback |
| `tests/integration/sdk/wp2-model-switch.test.ts` | 真实 dist SDK setModel/apply_flag_settings、下一请求、owner 隔离 |
| `tests/integration/config-acceptance/wp2-model-switch.test.ts` | 真实 dist `/model`、picker/config/fast/resume、print/PTY 和模型请求证据 |

实施顺序：cache/pricing 与 Pre 协调器 → Post 队列与真实 Query drain → 全入口与原子性 → dist/全量回归 → 独立终审与矩阵。每步 RED→最小 GREEN→回归→独立 spec/code review→提交。

## 8. 文件覆盖与相关子系统

Coverage：[`upstream-model-switch-hooks.yaml`](../../architecture/coverage/upstream-model-switch-hooks.yaml)。

既有 `model.tsx`、`hooks.ts`、`sdkQuery.ts`、QueryEngine、settings、fast/config/fallback/resume 继续由原 spec 主责；本 coverage 只登记新增 modelSwitch/postQueue/pricing 辅助模块与 WP2-C 测试，避免重复拥有文件。`setting:modelPricing*`、WP2-D 和 WP3 不在本 coverage 中登记完成。

## 9. 改进建议

| 优先级 | 触发场景与证据 | 建议方向 | 回归风险 | 验收方式 | 工作量 | 置信度 |
|---|---|---|---|---|---|---|
| P1 | WP2-D 的 watcher/agent/team/task/MCP/worktree 跨多个子系统 | 另写 WP2-D spec，按垂直切片独立验收 | 高 | 离线 fixture 与真实消费者 | L | 已证实范围 |
| P1 | WP3 的 result usage/cost 全局归因与 cache/token 不同源 | 另设 owner result 归因，不把累计值用于 Pre fields | 高 | 固定 usage response + A/B query | M | 已证实范围 |
| P2 | 真实 provider、远程 managed、账号和 live-required 未执行 | 获授权后单独记录 head、环境、run URL 与真实标记 | 高 | 隔离 live 环境 | M | 已证实未执行 |

## 10. 终态验收

- 用户已明确批准 WP2-C 最终 spec，并授权仅将 `hook:PreModelSwitch`、`hook:PostModelSwitch` 两条矩阵记录转为 aligned；最终验收 HEAD 为 `73c3add398d746d8c59d4a2e1f4a2fc64f325e24`。
- 独立终审 `.superpowers/sdd/wp2c/final-rereview.md` 结论为 **Spec PASS / Code APPROVED**，WP2C-FINAL-01/02 均为 0 findings；Critical / Important / Minor 均为 0。
- 已登记的全量顺序测试证据为 **175 files / 1669 pass / 0 fail / 1 skip**；真实 dist SDK 验收 **7 pass / 0 fail**，真实 dist CLI/PTY 验收 **8 pass / 0 fail**。
- 矩阵终态为 **119 aligned / 594 ignored-by-design / 8 blocked / 10 excluded**，原始 620 个 gap IDs 不变；`setting:modelPricing*` 三条保持 ignored-by-design。
- 真实 provider、真实账号、远程 managed 服务及 live-required 验证均未执行，不声明这些范围通过。
