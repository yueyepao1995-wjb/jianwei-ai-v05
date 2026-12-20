# 见微第一阶段 · 独立虚构数据测试环境部署指南（手机端）

状态：**准备完成，暂未部署。等待王嘉彬确认执行。**
第一阶段代码已封板（PR #1，提交 fe6955e，40/40 测试通过）。本指南只做部署准备，不改代码。

## 红线

- 只用虚构数据。禁止输入真实客户姓名、电话、账号、金额、内部资料。
- 独立 Worker 名称 `jianwei-phase1-test`，与原演示 `jianwei-ai-v05` 完全隔离，严禁覆盖原演示系统。
- 保持免费方案：Workers Free + Workers AI 免费额度 + SQLite Durable Objects 免费层；不自动开通任何付费服务，超免费额度操作报错而不是自动扣费，仍建议在后台确认套餐。
- `main` 与 `feature/v0.6-trace` 保持不变；部署只针对测试 Worker。
- Secret 只进 Cloudflare 后台，不写进仓库、不发聊天、不截图外传。

## 部署配置（已准备）

文件：`wrangler.phase1-test.jsonc`（与原 `wrangler.jsonc` 的区别只有 Worker 名称）

- `name`: `jianwei-phase1-test`
- `main`: `worker.js`（PR #1 分支 `fix/phase1-rate-limit-refusal` 的封板版本）
- AI 绑定：`AI`
- DO 绑定：`BUDGET_COUNTER` → `BudgetCounter`；migration `v1` / `new_sqlite_classes`（DO 命名空间按 Worker 脚本隔离，天然独立）
- 限额 vars：登录失败 5 次/10 分钟锁 15 分钟；AI 10 次/分钟/IP；probe 3 次/分钟/IP；每日预算全站 60、单 IP 30

## 方式一：电脑端 Wrangler 部署（推荐，最可控）

1. 拉取封板分支：`git clone` 仓库后 `git checkout fix/phase1-rate-limit-refusal`，核对 `git rev-parse HEAD` 为 `fe6955ee838aa04b03edb1316f896092cb2338e0`。
2. 登录：`npx wrangler login`（浏览器授权，只登录自己的 Cloudflare 账号）。
3. 先干跑验证不部署：`npx wrangler deploy --dry-run --config wrangler.phase1-test.jsonc`，确认输出里 Worker 名称是 `jianwei-phase1-test`、绑定含 AI 与 BUDGET_COUNTER、migration 为 v1。
4. 设置 Secret（只对测试 Worker）：
   - `npx wrangler secret put SITE_PASSWORD --config wrangler.phase1-test.jsonc`（至少 16 位，自己生成并存入密码管理器）
   - `npx wrangler secret put SESSION_SECRET --config wrangler.phase1-test.jsonc`（至少 32 位随机串）
5. 正式部署：`npx wrangler deploy --config wrangler.phase1-test.jsonc`。首次部署会按 migration 创建免费层 SQLite DO 命名空间。记下输出的 `https://jianwei-phase1-test.<你的子域>.workers.dev` 地址。
6. 若输出名称不是 `jianwei-phase1-test`，立即停止，不要继续。

## 方式二：Cloudflare 后台逐步操作（手机浏览器可做核验，粘贴代码不推荐）

手机端适合做核验与 Secret 管理；首次部署建议用方式一，避免手机粘贴 100KB+ 代码出错。

1. 打开 dash.cloudflare.com 登录 → 左侧 Workers & Pages。
2. 确认列表里原演示 `jianwei-ai-v05` 存在且不要点进它做任何修改。
3. 部署后点进 `jianwei-phase1-test` → Settings → Variables and Secrets：确认 `SITE_PASSWORD`、`SESSION_SECRET` 两项存在（只看名称，不点查看值）；Vars 七项限额与配置一致。
4. Settings → Bindings：确认 AI 绑定 `AI`、Durable Object 绑定 `BUDGET_COUNTER`（类 `BudgetCounter`）。
5. Storage & Databases → Durable Objects：确认出现属于 `jianwei-phase1-test` 的 BudgetCounter 命名空间，与其他 Worker 分开。
6. Workers & Pages → 账号套餐确认是 Free；Billing 里确认没有新增付费订阅；可设置用量提醒。
7. Deployments 页确认当前版本时间与部署操作一致，记下 Version ID。

## 版本核验

- 部署前：本地 HEAD = fe6955e；`node --test tests/phase1.test.mjs tests/phase1-review.test.mjs tests/phase1-final.test.mjs tests/phase1-combo.test.mjs` 应为 40/40。
- 部署后：打开测试地址，未登录只应看到登录页；登录后设置页/诊断应显示模型 `@cf/meta/llama-3.3-70b-instruct-fp8-fast`（不是旧的 llama-3.1-8b）。
- 原演示地址打开确认仍是旧版，未被覆盖。

## 部署后测试清单（全部虚构数据）

1. 登录：错密码连输 5 次 → 第 6 次 429 锁定；等锁定或换网络后正确密码可登录。
2. 未登录访问 `/api/gateway` GET → 只返回 ok，不泄露模型与配置。
3. AI 提取：录入虚构客户 A901 原话，识别、人工确认、保存、刷新后数据仍在（本机 IndexedDB）。
4. 限流：快速连点 AI 识别超过 10 次/分钟 → 429；当日累计超过 60 次 → 预算熔断 429（测试时可临时把 vars 改小验证，验完改回）。
5. 拒绝语义：全局/业务/渠道/暂时/转述五类各测一句；复合句「不要打电话，也不要再联系我了」判全局；「他妻子说不要再联系他了」只进人工核实、不生成正式待办。
6. 待办：未约定时间机会须勾选确认联系资格与日期、选渠道后才生成；日期来源与提前 3 天提醒显示正确；拒绝电话后未选渠道不能生成待办。
7. 备份：导出 JSON，清空后导入恢复成功；CSV 打开无公式注入。
8. 手机端：竖屏导航、录入、待办、客户抽屉可正常操作。

## 回滚方式

- 快速回滚：`npx wrangler rollback --config wrangler.phase1-test.jsonc` 回到上一版本；或后台 `jianwei-phase1-test` → Deployments → 选旧版本 Rollback。
- 彻底下线测试环境：后台删除 `jianwei-phase1-test` Worker；其 DO 命名空间在 Storage & Databases 中单独删除（删除前确认只属于测试 Worker）。原演示不受影响。
- DO 计数数据只有日总量与哈希 IP 总量，无客户资料，保留或删除均可。

## 等待确认

以上准备完成，未实际部署。执行前请王嘉彬确认：部署方式（电脑 Wrangler / 后台）、部署时间、Secret 由本人设置。确认后再执行，执行后按测试清单逐项验收并记录 Version ID。
