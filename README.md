# 油库账通（云端版）

面向油库老板和员工的手机记账工具：单一油品、大按钮大字号、数据存云端后端，
管理员和客户分别登录，客户只能看自己的账。

## 功能

- **出库**：选/新增客户、日期、车牌号、吨数、金额（自动算），可拍油表/客户/单据照片
- **入库**：日期、吨数、进价，库存自动更新；期初库存、低库存提醒
- **每日油价**：进价/发价，记账时自动带出
- **概览与统计**：今日/周/月/年入库、出库、库存、结余；按日图表、按客户汇总、月末对账
- **账本**：搜索客户/车牌/备注，查看照片，删除记录
- **Excel**：出入库记录、客户、油价三张表导入/导出（.xlsx），可作备份与换机迁移
- **保存前提醒**：库存不足、吨数 ≤ 0、价格偏离近期均价 ±50%、客户单次用量超历史均值 3 倍、
  同一客户同日同吨数重复、日期超出近 30 天 —— 提醒后可确认继续或返回修改
- **拍照识别**：拍单据后点「识别照片填表」，识别结果填入表单，**核对后才保存**
  （需配置 OCR 服务，见下；未配置时照片照常保存、手动填写）
- **账号**：管理员（老板）全权限；客户账号绑定客户，只能看自己的出库记录与发价，
  看不到进价、库存和别人的账。密码 scrypt 哈希存储，会话 Cookie 登录
- **主题**：石油绿 / 经典蓝 / 深色 / 清新绿 / 暖橙 / 草莓粉，选择保存在账号上

## 技术栈

零依赖 Node.js ≥ 22（`node:http` + `node:sqlite` + `node:crypto`），前端由后端直接托管，
**一个服务就是全部**：不用单独部署前端，不用 `npm install`。数据是一个 SQLite 文件，
放在 `DATA_DIR` 目录下，备份就是拷贝这个文件（或用 Excel 导出）。

## 本地运行

```bash
node src/server.js        # 或 npm start
# 打开 http://localhost:3000，首次进入创建管理员账号
npm test                  # 端到端冒烟测试
```

## 部署到云端（让别人打开链接就能用）

> ⚠️ 重要：数据存在 SQLite 文件里，部署平台必须给它**持久化磁盘/卷**，
> 否则重启/重新部署后数据会丢。下面的配置都已带上持久化存储。

### 方式一：Render（推荐，仓库已带 `render.yaml`）

1. 把本仓库推到 GitHub
2. 打开 [render.com](https://render.com) → New → Blueprint → 选这个仓库
3. Render 会按 `render.yaml` 创建 Web 服务 + 1GB 持久化磁盘（挂在 `/app/data`）
4. 部署完成后打开它给的 `https://xxx.onrender.com` 链接，首次进入创建管理员账号
5. 把链接发给员工和客户，他们用各自账号登录即可（手机浏览器可「添加到主屏幕」当 App 用）

注：Render 带磁盘的服务需要付费套餐（starter 起）；免费套餐无持久磁盘，数据重启会丢，只适合试用。

### 方式二：Railway（仓库已带 `railway.json` + Dockerfile）

1. 打开 [railway.app](https://railway.app) → New Project → Deploy from GitHub repo
2. 在服务里添加 Volume，挂载路径填 `/app/data`
3. Settings → Networking → Generate Domain，拿到公开链接

### 方式三：任意 Docker 主机 / 自己的服务器

```bash
docker build -t youku-zhangtong .
docker run -d -p 3000:3000 -v youku-data:/app/data youku-zhangtong
```

再用 Nginx/Caddy 反代并配 HTTPS 即可。Vercel 等无状态平台不适合本项目
（没有持久磁盘，SQLite 数据存不住）；如必须用 Vercel，需要改造成外部 Postgres 数据库。

## 环境变量

| 变量 | 说明 | 默认 |
|---|---|---|
| `PORT` | 监听端口 | `3000` |
| `DATA_DIR` | 数据库文件目录（生产环境指向持久化磁盘） | `./data` |
| `DATABASE_URL` | 外部 PostgreSQL 连接串（如 Neon 免费版）；设置后数据存云数据库，重启/休眠不丢，未设置则用本地 SQLite | 无 |
| `OCR_API_URL` | 拍照识别服务地址（可选） | 未配置 |
| `OCR_API_KEY` | OCR 服务的 Bearer Key（可选） | — |

OCR 服务约定：接收 `POST {"image": "data:image/jpeg;base64,..."}`，
返回 JSON，如 `{"date":"2026-12-30","plate":"粤B12345","tons":12.5,"unit_price":6900,"amount":86250}`，
可接任意云 OCR / 大模型视觉接口自建一个小转发服务。

## 目录结构

```
src/server.js     后端 API + 静态托管（全部业务逻辑）
src/xlsx.js       零依赖 Excel 读写
public/           手机端前端（大按钮大字号，6 套主题）
test/smoke.js     端到端冒烟测试（npm test）
Dockerfile        容器镜像
render.yaml       Render 一键部署（含持久化磁盘）
railway.json      Railway 部署配置
.github/workflows CI：跑测试 + 构建镜像
```

## 数据与安全说明

- 首次打开创建管理员账号；之后在「更多 → 账号管理」给员工/客户开通账号
- 客户权限在服务端强制校验，不只是界面隐藏
- 照片以压缩后的图片形式存在数据库里（单张上限约 2MB，每笔最多 4 张）
- 备份：定期用「导出 Excel」，或拷贝 `DATA_DIR/youku.db`
