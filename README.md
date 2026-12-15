# 出租大叔（ossan-rental）

中文版「出租大叔」：阅历丰富的中年男性陪伴服务。统一价 ¥99/小时，健康陪伴（聊天倾听、人生咨询、陪吃饭散步看演出），大叔入驻审核制，投诉三次自动下架。

技术：Cloudflare Workers + D1 + Workers Assets（静态前端）。线上地址形态：`https://ossan-rental.hu-chat.workers.dev`

## 目录
- `src/index.js` — Worker API（全部接口与鉴权、限流、转义）
- `public/index.html` — 移动端优先单页前端（首页/找大叔/预约/入驻/我的/运营后台）
- `wrangler.toml` — Worker 与 D1 绑定配置
- `test-e2e.mjs` — 本地全链路测试

## 功能
- 首页：服务说明、¥99/小时、健康陪伴守则、预约流程
- 找大叔：审核通过的大叔列表，按城市/标签/关键词筛选，详情页预约
- 预约：需求、三个候选时间、公共场所地点、时长计价；提交不扣款，确认后运营联系付款；12 位随机查询码（服务端只存 SHA-256 哈希）
- 入驻：35 岁以上申请（可传 ≤2MB 照片），审核通过上架
- 我的：凭查询码查预约/申请进度；可凭预约码投诉
- 运营后台：ADMIN_TOKEN 登录；入驻审核（通过/驳回/暂停/恢复）、预约管理（确认/完成/取消）、投诉记录、营收统计；投诉满 3 次自动暂停

## 部署步骤（需运营者本人操作 Cloudflare 后台）
1. **建 GitHub 仓库**：新建仓库（如 `ossan-rental-cf`），把本目录文件推上去（`src/`、`public/`、`wrangler.toml`、`README.md`）。
2. **建 D1 数据库**：Cloudflare 后台 → Workers 和 Pages → D1 → 创建数据库，命名 `ossan-rental-db`；记下数据库 ID，填回 `wrangler.toml` 的 `database_id`（替换 `REPLACE_WITH_D1_DATABASE_ID`）后提交到仓库。表结构由 Worker 首次请求时自动创建（CREATE TABLE IF NOT EXISTS），无需手动建表。
3. **连接 Workers Builds**：Cloudflare 后台 → Workers 和 Pages → 创建 → 连接 GitHub 仓库 → 构建命令留空、部署命令 `npx wrangler deploy`。首次部署后得到 `ossan-rental.hu-chat.workers.dev`。
4. **设置 ADMIN_TOKEN**：Worker → 设置 → 变量与密钥 → 添加 Secret，名称 `ADMIN_TOKEN`，值自拟（运营者本人填写，不要写进代码或聊天）。保存后重新部署生效。
5. **验证**：打开站点，提交一条入驻申请 → 运营后台登录审核通过 → 首页列表出现该大叔 → 提交预约 → 后台确认 → 「我的」凭查询码看到已确认。

## 本地开发
```bash
wrangler dev --port 8788 --local --var ADMIN_TOKEN:test-token
BASE=http://127.0.0.1:8788 ADMIN_TOKEN=test-token node test-e2e.mjs
```

## 安全说明
- 查询码 12 位随机（去易混字符），服务端只存哈希；查询接口限流防枚举
- 联系方式仅运营后台可见，公开接口不返回
- 管理员令牌 constant-time 比较；接口响应 no-store
- 全部用户输入长度截断+控制字符过滤，前端渲染统一转义
- 照片限 jpg/png/webp、≤2MB，存 D1
- 限流为单实例内存实现（尽力而为）；流量变大后可升级为 Durable Object / KV 计数

## 后续可选
- 在线支付（微信/支付宝商户号）接入后，预约确认环节改为先付后确认
- 绑定自定义域名（CF 后台 → Worker → 触发器 → 自定义域）
- 短信/微信通知（预约确认时通知双方）
