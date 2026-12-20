# Cloudflare Workers + D1 部署指南

Beacon 原生支持运行在 **Cloudflare Workers + Static Assets + D1** 上：前端静态资源由 Cloudflare Workers Static Assets 免费直出（并自动携带缓存与 CSP 安全头），`/api/*` 请求由单个 Worker 结合 Cloudflare D1 SQLite 数据库处理，免费套餐即可完整运行。

---

## 方式一：Deploy to Cloudflare 一键部署（推荐，零命令行）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/snakejohn/home-page)

点击上方按钮后，Cloudflare 会自动完成以下流程：

1. 将仓库克隆到你自己的 GitHub / GitLab 账号。
2. 自动创建并绑定 D1 数据库（`DB`），自动回填真实的 `database_id` 到 `wrangler.jsonc`。
3. 根据 `.dev.vars.example` 与 `package.json` 中的 `cloudflare.bindings` 提示你填写必填密钥 `AUTH_PEPPER`（建议本地用 `openssl rand -hex 32` 生成 16 位以上随机字符串）。
4. 自动执行 `pnpm build` 与 `pnpm run deploy`（前置校验 `AUTH_PEPPER`，首次创建 Worker 且远端尚无 `AUTH_PEPPER` 时若环境已提供有效密钥会自动通过 `--secrets-file` 原子同步，再通过绑定名 `DB` 执行远程 D1 迁移、发布 Worker 与前端资源，并强制探活 `/api/health`）。
5. 自动开启 Workers Builds CI/CD，后续每次推送代码自动构建部署。

首次部署完成后，访问分配的 `https://<worker-name>.<subdomain>.workers.dev`，按初始化向导设置管理员密码即可自动写入默认书签与搜索引擎。

---

## 方式二：Cloudflare 控制台 Git 集成（Workers Builds）

如果你已 Fork 本仓库，也可以直接在 Cloudflare 控制台导入：

> **先检查构建令牌的 D1 权限。** 在 **Settings -> Build -> API token** 选择有目标账号 **Account -> D1 -> Edit** 权限的令牌（同时保留 Workers Scripts Edit 等部署权限，见方式三）。[Cloudflare 默认生成的构建令牌](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#api-token)不包含 D1 权限，而本项目的部署命令会查询数据库并执行远程迁移；仅在 Worker 运行时绑定 `DB` 不会给构建令牌补齐权限。

1. 登录 Cloudflare Dashboard -> **Workers & Pages** -> **Create** -> **Import a repository**，选择你的仓库。
2. 确认构建与部署命令：
   - **Build command**: `pnpm build`
   - **Deploy command**: `pnpm run deploy`
3. 在 Worker 设置中绑定名为 `DB` 的 D1 数据库（或将真实 `database_id` 写入 `wrangler.jsonc`）。
4. 在 **Settings -> Variables and Secrets** 中添加 Secret：
   - `AUTH_PEPPER`（必填，16 位以上随机字符串）
   - `CAIYUN_WEATHER_TOKEN` / `OPENWEATHER_API_KEY`（可选，天气默认使用免 Key 的 Open-Meteo）
   - `ALLOWED_ORIGINS`（可选，仅前后端分离跨域部署时填写逗号分隔的 Origin）
5. 首次部署若 Worker 还没有远端 `AUTH_PEPPER`，还需在 **Settings -> Build -> Build variables and secrets** 配置同一个 `AUTH_PEPPER` 构建密钥，供脚本通过 `--secrets-file` 随代码原子上传。构建密钥和 Worker 运行时密钥是两个独立配置；已有有效远端密钥的后续部署无需重复提供。
6. 保存并触发部署。

---

## 方式三：GitHub Actions 自动 / 手动部署

仓库内置了 `.github/workflows/deploy-cloudflare.yml`，无需把个人 D1 `database_id` 提交到 Git。

### 1. 创建 Cloudflare API Token

前往 Cloudflare Dashboard -> **My Profile -> API Tokens -> Create Token**，创建自定义令牌并授予以下最小权限：

- **Account -> Workers Scripts -> Edit**
- **Account -> D1 -> Edit**
- **Account -> Account Settings -> Read**
- （如需通过 `CLOUDFLARE_CUSTOM_DOMAIN` 自动绑定自定义域名）**Zone -> Workers Routes -> Edit**

### 2. 配置 GitHub Secrets 与 Variables

在仓库的 **Settings -> Secrets and variables -> Actions** 中配置：

| 类型 | 名称 | 必填 | 说明 |
|------|------|------|------|
| Secret | `CLOUDFLARE_API_TOKEN` | 是 | 上一步创建的 Cloudflare API Token |
| Secret | `AUTH_PEPPER` | 是 | 密码加盐密钥（16 位以上随机字符，在所有远端写入前前置校验） |
| Secret / Variable | `CLOUDFLARE_ACCOUNT_ID` | 建议 | Cloudflare Account ID（多账号时必填） |
| Variable | `CLOUDFLARE_DEPLOY` | 否 | 设为 `true` 时，每次推送到 `main` 自动部署 `production` 环境；默认关闭 |
| Variable | `CLOUDFLARE_WORKER_NAME` | 否 | `production` 环境 Worker 名称（默认 `beacon`） |
| Variable | `CLOUDFLARE_D1_NAME` | 否 | `production` 环境 D1 数据库名称（默认 `beacon`） |
| Secret / Variable | `CLOUDFLARE_D1_DATABASE_ID` | 否 | `production` 环境 D1 UUID（若填写，部署前会只读校验其远端库名与 `CLOUDFLARE_D1_NAME` 一致） |
| Variable | `CLOUDFLARE_CUSTOM_DOMAIN` | 否 | `production` 环境自定义域名（精确主机名，多个用逗号分隔；通配符/路径路由请在 `wrangler.jsonc` 中使用 `route`/`routes`） |
| Variable | `CLOUDFLARE_DEPLOY_URL` | 否 | `production` 环境 `/api/health` 探活地址（必须与自定义域名、路由主机或 Worker 域名一致） |
| Variable | `CLOUDFLARE_PREVIEW_WORKER_NAME` | 否 | `preview` 环境 Worker 名称（默认 `beacon-preview`，严禁与生产同名） |
| Variable | `CLOUDFLARE_PREVIEW_D1_NAME` | 否 | `preview` 环境 D1 数据库名称（默认 `beacon-preview`，严禁与生产同名） |
| Secret / Variable | `CLOUDFLARE_PREVIEW_D1_DATABASE_ID` | 否 | `preview` 环境专属 D1 UUID（绝不回退读取生产 `CLOUDFLARE_D1_DATABASE_ID`） |
| Variable | `CLOUDFLARE_PREVIEW_CUSTOM_DOMAIN` | 否 | `preview` 环境专属自定义域名（绝不继承生产 `route`/`routes` 或自定义域名） |
| Variable | `CLOUDFLARE_PREVIEW_DEPLOY_URL` | 否 | `preview` 环境专属 `/api/health` 探活地址 |
| Secret | `CLOUDFLARE_PREVIEW_AUTH_PEPPER` | 否 | `preview` 环境专属 `AUTH_PEPPER`（未填时复用 `AUTH_PEPPER`） |
| Secret | `CAIYUN_WEATHER_TOKEN` | 否 | 可选彩云天气 Token |
| Secret | `OPENWEATHER_API_KEY` | 否 | 可选 OpenWeather API Key |
| Variable | `ALLOWED_ORIGINS` | 否 | 可选额外允许的写入来源 Origin |

### 3. 触发部署（按环境成套选择 + 前置不匹配拦截）

- **手动触发（默认 `preview` + 只预演）**：进入 GitHub 仓库 **Actions -> Deploy Cloudflare -> Run workflow**。
  - `target_env` 按环境**成套选择** `{ Worker, D1 名称, D1 ID, 自定义域名, 探活地址 }`（可选 `preview` 或 `production`，默认 `preview`），自动清除 `wrangler.jsonc` 中继承的生产 `route` 与 `routes`，杜绝手动部署串库或抢绑生产路由。
  - `dry_run` 默认开启（`true`），仅执行本地打包与目标一致性校验，不修改任何远端 D1 或 Worker；取消勾选 `dry_run` 后才执行真实部署，并在任何远端写入前校验目标配对、远端 D1 名称与 ID 映射及 `AUTH_PEPPER`，通过 `--secrets-file` 将密钥与代码同版原子发布，最后强制执行 `/api/health` 在线探活。
- **自动触发**：将仓库 Variable `CLOUDFLARE_DEPLOY` 设为 `true`，推送至 `main` 即可自动按 `production` 成套配置完成前置校验、迁移 D1、代码与 Secret 原子发布及 `/api/health` 校验。

---

## 方式四：本地一键 CLI 部署与本地 Workers 调试

### 本地模拟运行（Wrangler + 本地 D1）

```bash
# 1) 安装依赖
pnpm install

# 2) 复制本地变量模板并填写 AUTH_PEPPER（>=16位随机字符）
cp .dev.vars.example .dev.vars

# 3) 构建前端静态资源并应用本地 D1 迁移
pnpm build
pnpm cf:migrate:local

# 4) 启动本地 Cloudflare Workers 模拟服务（默认 http://localhost:8787）
pnpm cf:dev
```

> 本地通过 HTTP 运行 `pnpm cf:dev` 时，Worker 会自动根据请求协议设置会话 Cookie 的 `Secure` 属性（生产 HTTPS 自动为 `true`，本地 HTTP 自动为 `false`），也可通过 `COOKIE_SECURE=1` 或 `COOKIE_SECURE=0` 显式覆盖。

### 一键部署到线上 Cloudflare

在 `.dev.vars` 中填写 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`（多账号时）与真实 `AUTH_PEPPER`（请勿保留模板默认占位值），然后运行：

```bash
# 默认预演模式（同时校验目标环境配置是否自洽，不连网修改任何远端 D1 或 Worker）
pnpm cf:deploy

# 部署到独立的 preview 预发环境（绝不继承生产 D1 ID、自定义域名或探活地址）
pnpm cf:deploy --target preview --apply --create-db --sync-secrets

# 首次部署到 production 生产环境（前置校验目标配对与 AUTH_PEPPER、通过 --secrets-file 原子发布，并必跑 /api/health）
pnpm cf:deploy --target production --apply --create-db --sync-secrets

# 生产环境日常更新部署（前置只读校验远端 D1 ID/名称与 AUTH_PEPPER，发布后必跑 /api/health）
pnpm cf:deploy --apply
```

脚本为每次运行创建独立的 `.wrangler/cf-deploy-<run>/deploy.json`，结束时删除该运行目录，不改动仓库中的 `wrangler.jsonc`。共享的 `.wrangler/` 父目录会保留，避免并发运行时互相删除。

使用 `--env staging`（或 `CLOUDFLARE_ENV=staging`）时，Secret 预检、D1 查询/创建、迁移和发布均使用同一份配置与命名环境，包括 `env.staging.account_id`。项目锁定的 Wrangler 优先采用所选配置的 `account_id`（命名环境未指定时继承顶层），未配置时才使用 `CLOUDFLARE_ACCOUNT_ID`；切换环境前请确认目标账号。

### 手动分步命令（传统方式）

```bash
# 1) 创建 D1 数据库并将输出中的 database_id 填入 wrangler.jsonc（或设置 CLOUDFLARE_D1_DATABASE_ID）
pnpm cf:wrangler d1 create beacon

# 2) 构建前端资源并执行远程 D1 迁移（基于绑定名 DB）
pnpm build
pnpm cf:migrate:remote

# 3) 部署 Worker 与静态资源
pnpm cf:wrangler deploy

# 4) 上传 AUTH_PEPPER 密钥
pnpm cf:secret
```

---

## 绑定自定义域名

- **方式 A（推荐）**：进入 Cloudflare Dashboard -> **Workers & Pages** -> 选中你的 Worker -> **Settings -> Domains & Routes -> Add -> Custom Domain**，填写已在同一 Cloudflare 账号下托管的域名。
- **方式 B（环境变量）**：在 GitHub Actions Variable 或 `.dev.vars` 中配置 `CLOUDFLARE_CUSTOM_DOMAIN=nav.example.com`，运行 `pnpm cf:deploy` 时会自动写入 `routes` 配置。

---

## 常见问题排查

1. **访问 `/api/bootstrap` 返回 `500 Server misconfigured`**
   - 原因：Worker 尚未配置 `AUTH_PEPPER` Secret。
   - 解决：在 Cloudflare 控制台添加 `AUTH_PEPPER` Secret，或本地执行 `pnpm cf:secret` / `pnpm cf:deploy --apply --sync-secrets`。
2. **首次打开空白或停留在设置向导**
   - 原因：D1 仅执行了建表迁移，尚未完成管理员初始化。
   - 解决：在首次访问页面的初始化向导中设置管理员密码（10-128 位），提交后服务端会在 D1 中自动写入默认搜索引擎、分组与示例书签。
3. **写操作（登录/编辑）返回 `403 Origin 校验失败`**
   - 原因：请求头的 `Origin` 与 `Host` 不一致（常见于反向代理或自定义前端域名调用独立 Worker）。
   - 解决：配置 `ALLOWED_ORIGINS=https://your-frontend.example.com`（多个域名用逗号分隔）。
4. **D1 迁移规则说明**
   - Cloudflare 环境只能通过 `wrangler d1 migrations apply DB --remote` 执行迁移；`apps/server/src/worker.ts` 严格禁止引入 Node 端的程序化 `migrate()` 模块。
