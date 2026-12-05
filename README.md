# 传输GOAT · 云直连（PWA App 版）

多设备（≤5 台）、类 Agent 多聊天入口互传工具。  
纯静态前端 + **腾讯云 COS（成都/重庆机房）直连**，**无需服务器、免 ICP 备案、原生 HTTPS、0 机场代理额度、电脑关机也能互传**。

---

## 一、工作原理与成本

- **前端壳子（~45 KB，不含任何密钥）**：放 GitHub Pages（首次打开后 PWA 缓存本地）。
- **全部数据（对话、文字、缩略图、原文件）**：浏览器直接 HTTPS 连你的私有腾讯云 COS 桶。你的 Clash 规则末尾自带 `GEOIP,CN,DIRECT`，天然走国内直连，**不改 Clash 配置、0 代理额度、速度 20–50 MB/s**。
- **按量费用参考**：
  - 存储：约 ¥0.10 / GB / 月（新用户送 50 GB / 6 个月）
  - 上传：免费
  - 外网下载：约 ¥0.46–0.50 / GB（图片自动生成 640px 缩略图，浏览流量省 ~90%）
  - 建议：在 COS 控制台加一条「90 天自动删除 `goat/files/`」生命周期规则，长期账单控制在 ¥1–3/月。

---

## 二、3 分钟配置腾讯云 COS（只做一次）

### 1. 创建私有存储桶
1. 打开腾讯云控制台 → **对象存储 COS** → **存储桶列表** → **创建存储桶**。
2. 地域选 **成都（`ap-chengdu`）** 或 **重庆（`ap-chongqing`）**（离你最近）。
3. 名称填如 `transfer-goat`（创建后完整桶名为 `transfer-goat-13xxxxxxxx`）。
4. 访问权限务必选 **私有读写**。

### 2. 配置跨域访问 CORS（极其重要，漏配 ETag 会导致 >5MB 大文件分片失败）
进入该存储桶 → **安全管理** → **跨域访问 CORS 设置** → **添加规则**：

| 项 | 填写内容 |
|---|---|
| **来源 Origin** | 填你的 GitHub Pages 域名（如 `https://你的用户名.github.io`），若同时要本地预览可再加一行 `http://127.0.0.1:8788` |
| **操作 Methods** | 勾选 `GET`、`PUT`、`POST`、`DELETE`、`HEAD` |
| **Allow-Headers** | `*` |
| **Expose-Headers** | `ETag`（**必填**，可再加 `Content-Length`） |
| **超时 Max-Age** | `600` |

### 3. 创建最小权限子账号密钥（绝对不要填主账号密钥）
1. 打开腾讯云 **访问管理 CAM** → **策略** → **新建自定义策略** → **按策略语法创建**，把下面 JSON 中的 `<你的APPID>`、`<地域>`、`<完整桶名>` 替换掉：

```json
{
  "version": "2.0",
  "statement": [
    {
      "effect": "allow",
      "action": [
        "name/cos:GetBucket",
        "name/cos:GetObject",
        "name/cos:HeadObject",
        "name/cos:PutObject",
        "name/cos:DeleteObject",
        "name/cos:InitiateMultipartUpload",
        "name/cos:UploadPart",
        "name/cos:CompleteMultipartUpload",
        "name/cos:AbortMultipartUpload",
        "name/cos:ListParts"
      ],
      "resource": [
        "qcs::cos:<地域>:uid/<你的APPID>:<完整桶名>/*"
      ]
    }
  ]
}
```

> 说明：`<你的APPID>` 就是桶名最后那一串数字（例如 `transfer-goat-1300000000` 里的 `1300000000`）。

2. **访问管理 CAM** → **用户** → **新建用户** → **自定义创建** → 勾选 **编程访问** → 关联上面新建的策略 → 记下生成的 `SecretId` 和 `SecretKey`。
3. 如日后某台手机丢失，在 CAM 里禁用该子账号密钥并换新即可全网吊销。

---

## 三、部署成手机 / 电脑 App（GitHub Pages）

1. 在 GitHub 新建一个仓库（例如 `transfer-goat`），把本目录里的以下文件推上去（**不包含任何密钥**）：
   - `index.html`、`app.css`、`cos.js`、`app.js`、`manifest.json`、`sw.js`、`icons/`
2. 仓库 → **Settings** → **Pages** → Source 选 `Deploy from a branch` → `main` / `/ (root)` → Save。
3. 1 分钟后获得固定 HTTPS 地址：`https://<你的用户名>.github.io/transfer-goat/`。
4. **装成独立 App**：
   - **Android（Chrome / Edge）**：打开网址 → 菜单 → **安装应用 / 添加到主屏幕**（安装后全屏无地址栏，并支持微信/相册「分享 → 传输GOAT」直达）。
   - **iPhone / iPad（Safari）**：打开网址 → 底部「分享」→ **添加到主屏幕**。
   - **Windows / Mac（Chrome / Edge）**：地址栏右侧点「安装」图标，变独立桌面窗口。

---

## 四、多设备极速配对（≤5 台）

1. 第一台设备（如电脑）输入 `Bucket-APPID`、`Region`、`SecretId`、`SecretKey` 接入。
2. 点击左下角 **「配对」** → 设一个 4–8 位临时口令 → 生成 `GOAT1:...` 加密配对码（PBKDF2 + AES-GCM）。
3. 手机/iPad 打开 App → 切到 **「配对码接入」** → 粘贴配对码 + 输临时口令即可接入，不用手敲 32 位密钥。

---

## 五、本机先试用（不配 COS 也能体验）

双击 `启动本地预览.bat`（或运行 `node preview.js`），浏览器打开 `http://127.0.0.1:8788/` → 选 **「本地试用」** 即可体验完整界面。
