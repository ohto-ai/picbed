> **管理端现在只支持 ohtoai SSO，PICBED_PASSWORD 入口已移除。** 本文中涉及 PICBED_PASSWORD 的旧段落仅作历史说明。

# 图床后端（Cloudflare R2 + D1 + Workers）

图床的后端：站点只跟这个 Worker 打交道，部署在 `picbed-worker.ohtoai.top`。

## 这套东西长什么样

```
       浏览器 / PicGo / curl
              │ 上传（极少数）
              ▼
     ┌──────────────────────┐        ┌──────────────┐
     │  Worker  picbed-r2    │──────▶ │  D1  images   │  元数据：隐藏、分级、相册…
     │  /admin  /api/*       │        └──────────────┘
     └──────────────────────┘
              │ 写
              ▼
     ┌──────────────────────┐
     │   R2  picbed-images   │◀──── 页面与图片（绝大多数请求）
     └──────────────────────┘        img.ohtoai.top，走 Cloudflare 边缘缓存，
              ▲                      ├ /index.html /config.js → 站点本身
              │                      └ /img/…                → 图片
     访客看图 / 打开站点                 完全不经 Worker、不计 Worker 请求数
     （直链永远可打开）
```

三句话概括：

1. **图片字节走 R2 自定义域名直出**，不经过 Worker。所以看图既不计 Worker 请求数、也不计 R2 读（缓存命中时），R2 出网流量本身免费。**站点本身（就 `index.html` 与 `config.js` 两个文件）也放在同一个桶里**，于是页面与图片同源 —— 前端那些要读字节进度的流式 `fetch` 不再依赖 CORS；换成用 Worker 统一路由的话，每张图都会变成一次 Worker 调用（一页最多 100 张），很快就会碰到免费额度那条每天 10 万请求的线。
2. **D1 只存元数据**，负责管理页的列表、筛选，以及相册接口的陈列范围。
3. **`is_hidden` 和 `rating` 只影响「相册里列不列」，不拦直链**——任何状态的图，拿到直链都能打开。
   相册是「陈列」，不是「门禁」。想给直链也加门禁的话，见 `src/access.js` 末尾的扩展位说明。

## 快速开始（本地，不花钱也不联网）

```bash
cd worker-r2
npx wrangler d1 migrations apply DB --local   # 建本地库
npx wrangler dev                                              # http://localhost:8787
```

在这个页面上输什么密码都进不去 —— 没设 `PICBED_PASSWORD` 时管理接口一律回 503（见下方「鉴权」）。
要让本地也能进管理页，先在 `worker-r2/` 下建一个 `.dev.vars`（已被 .gitignore 忽略）：

```
PICBED_PASSWORD="dev"
```

本地 R2 没有公网地址，所以**本地预览缩略图会自动回落到 Worker 的 `/i/<key>` 路由**（管理页里有这段兜底）。

## 部署步骤

```bash
cd worker-r2
npx wrangler login

# 1) 建库，把输出的 database_id 填进 wrangler.toml
# 共用库 ohtoai-apps-db（migrations_table = picbed_migrations）
npx wrangler d1 migrations apply DB --remote

# 2) 建桶（--location apac 让存储离国内近一些；建完不能改，想清楚再定）
npx wrangler r2 bucket create picbed-images --location apac

# 3) 配桶的 CORS（前端要 fetch 流式读图时需要；同域 <img> 不需要）
npx wrangler r2 bucket cors set picbed-images --file=r2-cors.json
npx wrangler r2 bucket cors list picbed-images     # 核对

# 4) 设管理密码（不设的话管理接口一律 503，这是故意的 fail closed）
npx wrangler secret put PICBED_PASSWORD

# 5) 部署
npx wrangler deploy
```

部署完管理页在 `https://picbed-worker.ohtoai.top/admin`。
（`workers_dev = false`：这个 Worker 只走自定义域名，没有 `*.workers.dev` 入口。）

### 站点也要发上去（同一个桶，页面与图片同源）

站点运行时只要两个文件，推到 GitHub 之后由 `.github/workflows/deploy.yml` 传进桶：

```bash
# 手动发一次也行（注意 --remote：这个子命令默认写本地模拟桶）
npx wrangler r2 object put picbed-images/index.html --file=index.html \
  --config worker-r2/wrangler.toml --content-type="text/html; charset=utf-8" \
  --cache-control="public, max-age=300" --remote
npx wrangler r2 object put picbed-images/config.js --file=config.js \
  --config worker-r2/wrangler.toml --content-type="text/javascript; charset=utf-8" \
  --cache-control="public, max-age=300" --remote
```

工作流只要一个 repo secret：`CF_API_TOKEN` —— 权限里要有
**Account · Workers R2 Storage · Edit**（在旧站那套证书自动化的 token 上加这一条即可，不必新建）。
Account ID 已经写在 `wrangler.toml` 里（它不是密钥），所以 CI 那边不用再配。

### 还要在控制台做这几件事（wrangler 建不了）

1. **给 R2 桶绑自定义域名**：R2 → `picbed-images` → Settings → Custom Domains → 添加 `img.ohtoai.top`。
   - 该主机名在 Cloudflare DNS 里**不能已有记录**，有的话先删掉
   - 证书由 Cloudflare 自动签发和续期 —— 这一条替代了旧站那整套 acme + 上传证书绑定的 GitHub Action
   - 必须用自定义域名：`r2.dev` 那个测试域名**限流且不支持缓存**，只适合开发
2. **别开 `r2.dev`**：R2 → Settings → Public Access，保持关闭。
3. **URL Rewrite 规则**（Rules → Transform Rules → Rewrite URL，免费套餐也有的，额度 10 条）：
   桶不做「目录默认页」，所以要把根路径内部改写到首页 —— 这是**改写不是跳转**，地址栏不变。

   ```
   表达式  (http.host in {"img.ohtoai.top" "picbed.ohtoai.top" "album.ohtoai.top"})
           and http.request.uri.path eq "/"
   动作    重写路径 → 静态 → /index.html      （查询串原样保留）
   ```
4. **别名域名 301 过来**（Rules → Redirect Rules）：`picbed.ohtoai.top` 与 `album.ohtoai.top`
   一律 301 到 `https://img.ohtoai.top` + 原路径。唯一域名是刻意的：别名上页面与图片必然跨域
   （`imageBase` 是绝对地址），把人送到同源那一份最省心。
5. **DNS**：`album.ohtoai.top` 若还绑在桶的 Custom Domains 上，**先解绑**（否则和 CNAME 冲突），
   再给 `picbed.ohtoai.top`、`album.ohtoai.top` 建 CNAME → `img.ohtoai.top`（橙云代理）。
6. **GitHub Pages 里删掉自定义域名** `picbed.ohtoai.top`（它已经指向桶了，留着 GitHub 会一直校验）。
   Pages 那份现在只是镜像，走 `ohto-ai.github.io/picbed`。

可选加固：给 `img.ohtoai.top` 加一条 Cache Rule（Cache Everything，Edge TTL 按需），让所有文件类型都稳定命中缓存，也让「改缓存时长」不必重新上传对象。
⚠️ 若这条规则的 Edge TTL 写成**固定值**，它会盖过站点文件对象上的 `max-age=300` ——
`index.html` 更新后就要等满那个 TTL 才生效。要么把规则设成「遵循源站」，
要么给它加个例外（路径不以 `/img/` 开头时不套用）。

## 接口

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `https://img.ohtoai.top/` | 无 | 站点首页。桶不会自己找首页，靠控制台那条 URL Rewrite 规则把 `/` 内部改写成 `/index.html` |
| GET | `https://img.ohtoai.top/<key>` | 无 | 图片直链。**任何状态都能打开**（不经 Worker） |
| GET | `/api/public/images?album=&rating=&page=&pageSize=` | 公开 | 相册列表，只含可陈列的图。带 CORS |
| POST | `/api/upload?album=&rating=` | 密码 | 上传。裸 body，文件名放 `X-Filename`（非 ASCII 要 URL 编码），可选头 `x-sha256` 传内容指纹（64 位十六进制）——命中即返回 `200 {exists:true, image:既有行}`，一个字节不传。相册与分级走 **query 参数**：中文相册名在 URL 里天然安全，而且空串能表达「传到根目录」 |
| POST | `/api/upload/begin` | 密码 | 分片上传第一步。body `{filename, contentType, size, album?, rating?, sha256?}` → `{key, uploadId}`；sha256 命中已有记录则返回 `200 {exists:true, image}`、不开会话。相册省略 = 按日期，空串 = 根目录 |
| PUT | `/api/upload/part?key=&uploadId=&partNumber=` | 密码 | 分片上传：裸 body 传一片（除末片外每片 ≥ 5MiB），返回 `{partNumber, etag, size}`。会话失效回 **410** |
| POST | `/api/upload/complete` | 密码 | 分片上传最后一步。body `{key, uploadId, filename, contentType, size?, album?, rating?, sha256?, parts:[{partNumber, etag}]}` → 201 + `{image}`。合并后大小与声明不符回 400 并删对象；对已完成的键重复调用、或 sha256 已被并发上传抢先落库，都幂等返回 `200 {exists:true, image}` |
| POST | `/api/upload/abort` | 密码 | 放弃分片会话，清掉 R2 侧已传分片。body `{key, uploadId}` |
| PUT | `/api/images/:id/thumb` | 密码 | 上传浏览器生成的缩略图（body 是图片字节，Content-Type 决定扩展名）。键由服务端推导 |
| GET | `/api/images?page=&pageSize=&rating=&hidden=&q=&album=&thumb=` | 密码 | 管理列表，含隐藏与 unspecified。`thumb=missing` 只列还没有缩略图的（批量补全用）。**带 `album=`（哪怕空串）就精确筛该相册，不传才是不筛** |
| PATCH | `/api/images/:id` | 密码 | body `{is_hidden?, rating?, album?, filename?}` |
| POST | `/api/images/bulk` | 密码 | body `{ids, is_hidden?, rating?, album?, filename?}` 或 `{ids, delete:true}`，单次最多 500 条 |
| DELETE | `/api/images/:id` | 密码 | 同时删 R2 对象（原图 + 缩略图）与 D1 记录 |
| GET | `/api/albums` | 密码 | 相册名列表（管理页筛选用） |
| GET | `/api/albums/stats?album=` | 密码 | 删除前的统计：图片数 / 子相册数 / 字节数 |
| DELETE | `/api/albums?album=` | 密码 | 删除整个相册子树（记录 + R2 对象） |
| POST | `/api/albums/rename` | 密码 | body `{from, to}`，重命名/移动整个相册（含子相册），一条 UPDATE |
| POST | `/api/transfer` | 密码 | body `{url}`，抓远程图片转存进 R2（50MB 上限、15 秒超时） |
| GET | `/admin` | 页面内输密码 | 管理页 |
| GET | `/i/<key>` | 无 | **本地开发用**：本地 R2 没有公网地址，靠它验证上传结果 |

上传示例：

```bash
curl -X POST "https://picbed-worker.ohtoai.top/api/upload?rating=G&album=%E6%97%85%E8%A1%8C" \
  -H "x-picbed-key: 你的密码" \
  -H "x-filename: $(printf '风景 01.jpg' | jq -sRr @uri)" \
  -H "content-type: image/jpeg" \
  --data-binary @风景01.jpg
```

（`album=` 省略 = 按日期归档 `YYYY/MM/DD`，给空串 = 传到根目录。中文相册名照常 URL 编码即可。）

### 分片上传（大文件）

`/api/upload` 仍保留给小文件与 `admin.html`（单请求直传）。前端对大文件（> 10MiB）走分片：

1. `POST /api/upload/begin` 建会话 → 拿到服务端生成的 `{key, uploadId}`；
2. `PUT /api/upload/part` 逐片上传（前端 10MiB 一片、4 片并发），每片是**独立的 HTTP 请求**，
   所以天然支持并行、暂停与续传；最后一片可以小于 5MiB；
3. 全部分片成功后 `POST /api/upload/complete` 合并对象并写 D1；
4. 用户取消时 `POST /api/upload/abort`。

服务端**不保存分片会话状态**：`uploadId` 和已传分片列表由客户端保存（`localStorage`），
R2 侧未完成的上传**7 天未完成会自动中止**，所以孤儿会话最多占 7 天空间，不需要清理任务。
`uploadPart` 的 410 表示「会话失效」，前端会丢掉分片状态重新 begin 整传一次。
分片协议本身支持到约 97GiB（10000 片 × 10MiB），但单文件仍受 `MAX_UPLOAD_BYTES`（95MB）约束 ——
这是产品上限，不是协议上限，将来想放开只需调大这个变量并同步前端。
每片仍受 Workers 免费版 100MB 请求体上限约束，10MiB 留足了余量。

### 内容寻址与查重（sha256）

带指纹的上传走**内容寻址**：键就是 `img/<sha256>.<ext>`，同内容永远同键。

- **查重在元数据阶段**：begin / 单传带上 sha256，D1 里已有同指纹的记录就直接返回
  `200 {exists:true, image:既有行}`，一个字节不用传 —— 同一批文件二次上传几乎瞬间完成
- **存储层双保险**：就算查重漏网（同哈希同键），R2 put 也是覆盖同一对象，不会出现第二份；
  并发上传同一内容时，sha256 唯一索引让后落库的一方撞索引、采用既有行并删掉自己的多余对象
- **同内容只保留一条记录**（跨相册也算重复）：想把图挪到别的相册用管理页的「移动」；
  指纹由客户端声明（服务端不重算 —— 免费版 10ms CPU 扛不住整文件哈希）
- **不带指纹的客户端**（`admin.html`、旧版前端、curl 不带头）自动走老逻辑随机键，完全兼容
- **`/api/transfer`（URL 转存）不参与查重**：同上，服务端算不动哈希，维持原样
- 缩略图键从原图键推导，去重命中时连缩略图都天然只有一份

存量老图没有指纹，用一次性脚本回填并顺手清掉历史重复：

```bash
node scripts/backfill-dedup.mjs          # 回填指纹 + 打印重复报告（不删任何东西）
node scripts/backfill-dedup.mjs --apply  # 按报告真删（D1 行 + R2 原图/缩略图对象）
```

脚本只依赖本机已登录的 wrangler，幂等可重跑；删之前先看报告。

**鉴权**：管理接口用共享密码（请求头 `x-picbed-key`，对应 `wrangler secret` 里的 `PICBED_PASSWORD`）。
没设密码时管理接口一律 **503**，不会放行。公开的相册接口不需要密码。

**CORS**：公开接口对所有来源放行；管理接口只对 `ALLOWED_ORIGINS` 里列出的来源发光 CORS 头
（唯一域名 + 一个别名 picbed.ohtoai.top + Pages 镜像，其余一律不给），身份靠 `x-picbed-key` 头而不是 Cookie，
所以不带 credentials。预检时**把浏览器声明的请求头（ACRH）原样反射回去**，前端新增自定义头（如 `x-sha256`）
不用再同步 Worker 里的白名单 —— 曾经写死的名单漏掉 `x-sha256`，导致带指纹的上传全部卡在预检。

站点与图片现在同源，**前端读图不再需要桶的 CORS**；`r2-cors.json` 留下的用途是别名域名
（301 生效前的那些请求）与第三方跨域取图。与 `ALLOWED_ORIGINS` 保持同一份名单是既定规矩。

## 相册的分级参数

`is_hidden` 与 `rating` 是**两个独立维度**，任一命中就不进相册：

- `is_hidden = 1`：管理员主动隐藏
- `rating = 'unspecified'`：还没分类，**任何档位都不陈列**（连 `?rating=r18` 也看不到）

`?rating=` 参数决定「陈列哪些分级」，是个安静的开关（不走 UI 控件，靠 URL 传递）：

| 参数 | 陈列的分级 |
| --- | --- |
| （无） | 由 `DEFAULT_ALBUM_RATING` 决定，**默认只有 G** |
| `g` / `g_only` | G |
| `r12` | G, R12 |
| `r15` | G, R12, R15 |
| `r18` | G, R12, R15, R18 |
| `r15_only` | **仅 R15**（`g_only` / `r12_only` / `r18_only` 同理，不累进） |
| 非法值 | 静默回落到默认档，不报错 |

## 配置项（`wrangler.toml` 的 `[vars]`）

| 变量 | 默认 | 含义 |
| --- | --- | --- |
| `PREFIX` | `img` | 键前缀。带指纹的新上传键形 `img/<sha256>.<ext>`；不带指纹的旧客户端仍是 `img/YYYY/MM/DD/时间戳-随机.ext` |
| `IMAGE_BASE` | `https://img.ohtoai.top` | 直链前缀，接口用它拼完整 URL |
| `DEFAULT_ALBUM_RATING` | `g` | 相册不带参数时的档位。想让访客默认看到更多，改成 `r12` / `r15` / `r18` |
| `LIST_CACHE_SECONDS` | `300` | 公开相册列表的边缘缓存秒数。访客侧 D1 读取省一个量级；代价是隐藏/删除/改分级后公开列表最长这么多秒才反映（管理视图不缓存，永远最新） |
| `IMAGE_CACHE_SECONDS` | `86400` | 图片直链的缓存秒数，**上传时写进 R2 对象**，改它只影响之后上传的图 |
| `UPLOAD_DEFAULT_RATING` | `unspecified` | 上传默认分级。想「传完就能直接分享」就改成 `G` |
| `MAX_UPLOAD_BYTES` | `99614720` | 单文件上限（95MB；免费版单请求体硬上限 100MB，留了余量）。改了同步前端 `index.html` 的 `MAX_UPLOAD_BYTES` |
| `TRANSFER_MAX_BYTES` | `52428800` | URL 转存单文件上限（50MB）。这条路径整包读内存，受 128MB isolate 内存约束，不能跟着上传上限一起放大 |
| `THUMB_MAX_BYTES` | 未设置时 2MB | 缩略图单文件上限（`PUT /api/images/:id/thumb`）。代码里有默认值，wrangler.toml 不用配；要改就加进 `[vars]` |
| `ALLOWED_ORIGINS` | `https://img.ohtoai.top,https://picbed.ohtoai.top,https://ohto-ai.github.io` | 允许跨域调管理接口的来源（逗号分隔）：站点域名 + 301 别名 + Pages 镜像。管理接口默认**不发光 CORS 头**，只有这里的来源才放行。不带 credentials（不用 Cookie）。改这里记得同步 `r2-cors.json` |

### 以后给已有的库加列/加索引

`migrations/0001_init.sql` 用的是 `CREATE TABLE IF NOT EXISTS`，**不会**给已经建好的表加东西。新建库直接跑它；
给线上库加列得自己写 `ALTER TABLE` 并手动执行（索引用 `CREATE INDEX IF NOT EXISTS`，可以写进 migrations/0001_init.sql）：

```bash
npx wrangler d1 execute ohtoai-apps-db --remote --command="ALTER TABLE picbed_images ADD COLUMN xxx TEXT"
# 本地库把 --remote 换成 --local
```

两点值得展开：

**为什么相册默认不缓存**：D1 是按「**扫描**的行数」计费的（不是返回的行数），所以相册查询建了复合索引
`idx_images_public`，一次浏览只读「命中该档位的行数」。默认只列 G 时通常就是 G 的数量——几千张图的量级下，
免费额度（500 万行/天）离用满还很远，没必要为了省钱牺牲「改完立刻生效」。真被大流量转载了，把
`LIST_CACHE_SECONDS` 调成 300 / 3600 就行。

**为什么图片缓存可以很长**：键是**不可变**的（每次上传都生成新键，不会覆盖旧对象），所以缓存再久也不会
出现「内容换了还拿旧图」。唯一的代价是**删除**后最长要等 TTL 过期才彻底访问不到（隐藏不受影响，直链本来就开放）。

## 迁移历史

这个后端之前是腾讯云 COS（Worker 签临时密钥 + 零字节标记对象表示「公开」），已整体迁到 R2 + D1。
迁移过程与对账写在根 [`README.md`](../README.md) 的「迁移历史」一节，一次性的迁移脚本在 git 历史里。


## ohtoai SSO 管理登录

`/admin`（同源 Cookie）和 `img.ohtoai.top` 管理视图（跨域 `x-picbed-sso` 令牌）都只支持 ohtoai SSO：

- 生产客户端：`img`
- 生产回调：`https://picbed-worker.ohtoai.top/api/sso/callback`
- `wrangler.toml` 已配置 `SSO_AUTH` Service Binding、`SSO_ISSUER` / `SSO_CLIENT_ID` / `SSO_REDIRECT_URI` / `SSO_ALLOWED_RETURN_ORIGINS`。
- 部署前设置：

```bash
cd worker-r2
npx wrangler secret put SSO_CLIENT_SECRET
npx wrangler secret put SSO_INTERNAL_SECRET   # 与 sso-auth 相同
npx wrangler secret put SSO_STATE_SECRET
```

- `/admin`：回调设置 7 天 HttpOnly `picbed_sso` Cookie。
- 主站：回调把签名令牌放在 `#sso_token=...` fragment，前端取出后存本机，并通过 `x-picbed-sso` 请求头调用 API；fragment 不会发给服务器，读取后会从地址栏清除。
- 当前工作区的 `.dev.vars` 已配置生产 issuer 和 `127.0.0.1:8794` 回调；新克隆按 `.dev.vars.example` 填写：

```bash
cd worker-r2
npx wrangler dev --port 8794
# 打开 http://127.0.0.1:8794/admin
```

主站的令牌登录需要把本地静态站来源加入 `ALLOWED_ORIGINS` 与 `SSO_ALLOWED_RETURN_ORIGINS`（当前 `.dev.vars` 已加入 `http://127.0.0.1:8123`）。生产环境修改 `index.html` 后，记得按原有流程重新上传到 R2 桶；只部署 Worker 不会更新主站页面。

## 常见问题

| 现象 | 原因 |
| --- | --- |
| `wrangler … --local` 跑完**不回命令行** | wrangler 在本地模式会拉起 `workerd` 子进程，Windows 上退出时没回收它，父进程就一直等。**SQL 已经执行完了**（会先打印 `commands executed successfully`），直接 Ctrl+C 即可——`--local` 的写入是立刻落盘的。试过关遥测和清代理变量，都没用，不用在那些方向折腾 |
| 想直接看本地库里的数据 | 本地 D1 就是个普通 SQLite 文件：`.wrangler/state/v3/d1/miniflare-D1DatabaseObject/*.sqlite`，用任何 SQLite 工具都能打开。绕开 wrangler，也就没有上面那个卡住的问题 |
| 改了 schema 但 `wrangler dev` 里没生效 | 重启 `wrangler dev`（miniflare 会缓存数据库连接） |
| 管理接口报 503 | 没设 `PICBED_PASSWORD`（故意 fail closed，不是 bug）。本地开发时在 `worker-r2/.dev.vars` 里写 `PICBED_PASSWORD="dev"` 再重启 dev |
| 部署时 `custom_domain` 绑定失败 | `img.ohtoai.top` 在 DNS 里已有记录，先删掉那条 |
| 上传报 CORS 错（`Request header field … is not allowed by Access-Control-Allow-Headers`） | 页面在 `img.ohtoai.top`、API 在 `picbed-worker.ohtoai.top`，本来就跨域，靠 `ALLOWED_ORIGINS` 白名单放行。先确认页面来源在名单里；请求头现在由预检自动反射，若仍报某个头被拒，多半是 Worker 还没部署到带反射逻辑的版本 |
| 前端 `fetch` 读图报 CORS | 线上页面与图片**同源**，正常不该出现。若在 Pages 镜像或别名域名上遇到，是那条来源不在桶的 CORS 名单里（`wrangler r2 bucket cors set` 重配）；`<img>` 标签不受影响 |
| 偶发 CORS 报错、刷新又好了（历史问题，已修） | 跨域时代的老毛病：R2 只在请求带 `Origin` 时才回 `Access-Control-Allow-Origin` 与 `Vary: Origin`，不带 Origin 的那份缓存副本两个头都没有，而「没有 Vary」对任何请求都算命中 —— 于是 `fetch` 偶尔读到那份没有 ACAO 的副本。页面搬到桶域名上之后同源了，这条路不再存在 |
| 上传 413 | 超过 `MAX_UPLOAD_BYTES`；Workers 免费版请求体上限 100MB，别设得太接近 |
| 用 `wrangler r2 object put` 传了对象，直链却 404 | **这个子命令默认写的是本地模拟桶**，要加 `--remote` 才写线上（wrangler 4.135 实测如此，`get` 同理） |
| 本地预览图 404 | 正常，管理页会自动回落到 `/i/<key>` |
| `img.ohtoai.top/` 报错或 404 | 桶不做「目录默认页」。要加那条免费的 URL Rewrite 规则（`/` → `/index.html`），见下面「控制台步骤」 |
| 改了 `IMAGE_CACHE_SECONDS` 但旧图没变 | 缓存头是上传时烧进对象的；要么重新上传，要么用 Cache Rule 覆盖 Edge TTL |

## 刻意没做的

- **服务端缩略图**：R2 没有图片处理能力，Cloudflare Images / Image Resizing 要另外付费（$5/月起）。
  所以缩略图是**上传时在浏览器里用 canvas 生成**的，作为独立对象写进 R2（`PUT /api/images/:id/thumb`），
  键存在 `images.thumb_key`。代价是基线 WebP、没有渐进显形；收益是零成本、不占服务端算力。
- **删除时主动 purge CDN**：想让「删除」立刻生效又不想牺牲长缓存时才需要。你已经有 `CF_API_TOKEN`，
  加两个 secret + 一次 API 调用即可，随时可加。
- **给直链加门禁**：见 `src/access.js` 末尾的扩展位说明（把 Worker 重新挡回 R2 前面，键结构不用变）。
