# magpie-openminds

[OpenMinds 公益站](https://openminds.one/)的 Magpie 每日自动领取插件。插件 ID：`openminds`。

提供每日额度领取、账户余额、今日用量展示，以及登录令牌自动续期。专注签到和额度展示，模型列表为空。

## 安装

这是私人仓库。先用有仓库访问权限的 GitHub 账号克隆，再从本地目录安装，避免把 GitHub 访问令牌写进插件地址。

```sh
gh auth login
gh repo clone wuyands/magpie-openminds
magpie plugin add ./magpie-openminds
magpie plugin login openminds
```

已经克隆到其他位置时，把 `./magpie-openminds` 换成该目录的绝对路径。使用支持 `auth.checkin` 和 `keyless` 登录方法的近期 Magpie；本项目已用官方 Bun 插件宿主验证。

## 登录

运行 `magpie plugin login openminds`，或在 Magpie 中选择 OpenMinds 登录，有两种方法。

### 导入网页登录令牌（推荐）

1. 在自己的浏览器登录 [OpenMinds](https://openminds.one/)。
2. 打开开发者工具 → Application / 应用 → Local Storage / 本地存储 → `https://openminds.one`。
3. 将 `auth_token` 填到第一个密码框，将 `refresh_token` 填到第二个密码框。

建议同时填写两项。只填 `auth_token` 也可登录，令牌过期后需再次导入；同时填写 `refresh_token` 可自动续期，并把轮换后的令牌保存回当前 Magpie 账号。

这里使用的是网站登录令牌，和用于模型请求的 API Key 分属两套凭据。令牌只在本地 Magpie 登录数据中保存，请勿粘贴到仓库、Issue 或聊天记录。

### 邮箱密码登录

输入 OpenMinds 邮箱、密码。密码仅发送给 OpenMinds 登录接口，成功后保存会话令牌。若网站要求验证码或双因素验证，先在浏览器完成登录，再选择导入令牌。

## 开启每日自动签到

1. 登录完成后，在 Magpie 的订阅或账号管理中找到 **OpenMinds 每日领取**。
2. 开启 Magpie 的自动签到功能，首次可手动运行一次检查结果。
3. 保持 Magpie 服务运行，由 Magpie 调度后续每日签到。

插件通过 `auth.checkin` 接入 Magpie 调度，自身没有常驻计时器，也没有额外的 GitHub Actions 每日签到任务。安装和运行测试本身不会访问真实账号进行领取。

OpenMinds 每日领取页采用“将余额补到当日目标额度”的规则，插件读取接口实际返回的目标值和可领金额。页面显示以北京时间为日界；具体执行时刻由 Magpie 调度决定。

| 当前状态 | 插件结果 |
| --- | --- |
| 可领且尚未领取 | 提交一次领取，展示实际到账金额 |
| 今日已领取 | `done`，跳过重复提交 |
| 余额已达到目标 | `ineligible`，暂时跳过 |
| 网站暂停领取 | `inactive` |
| 登录过期且有刷新令牌 | 自动续期后继续 |
| 验证码或验证页面 | `captcha`，提示浏览器完成验证 |
| 限流、接口异常、登录失效 | `failed`，展示简短原因 |

提交结果丢失时会读取状态核对；对超时、网络中断或服务器错误的领取请求，不盲目重复提交。同一账号的并发领取请求会合并。

## 更新

在克隆的目录中拉取，然后让 Magpie 重新加载本地插件：

```sh
git -C ./magpie-openminds pull --ff-only
magpie plugin off magpie-openminds
magpie plugin on magpie-openminds
```

若本地 Magpie 列出的插件名称不同，以 `magpie plugin list` 显示的名称为准。

## 选项

```sh
magpie plugin options magpie-openminds '{"timeoutMs":20000}'
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `baseURL` | `https://openminds.one` | HTTPS 站点根地址；HTTP 仅供本地测试 |
| `timeoutMs` | `20000` | 单次请求超时，整数 1000–120000 毫秒 |

## 开发验证

零运行时依赖；本地检查使用 Node.js 22 或更新版本。

```sh
npm run check
npm test
npm pack --dry-run
```

接口测试使用本地 HTTP fixture，覆盖领取状态、并发合并、丢失响应、限流、会话轮换、多账号保存、取消、跳转和响应格式变化。

官方宿主集成测试额外需要 Bun 和未经修改的 Magpie 宿主文件。PowerShell 示例：

```powershell
$env:MAGPIE_HOST_JS = 'C:\path\to\magpie\internal\plugin\host.js'
$env:BUN_BIN = 'C:\path\to\bun.exe'
npm run test:host
```

脚本固定校验官方提交 `36c4ee039984dd7fc8955315d76881b042d75dbc` 的宿主 SHA-256：

```text
223444becd7e9ceb44e8dd617aed9d7bbd0f56e6fda5a2fa89e5978e97955a29
```

测试使用隔离的认证文件和本地模拟服务。真实账号领取仍需安装后由账号持有人登录验证。

## 接口依据

2026-12-07 核对的公开页面与前端资源：

- [OpenMinds 每日领取页](https://openminds.one/claim/)：`GET /claim/api/status`、`POST /claim/api/daily`。
- [OpenMinds 主站](https://openminds.one/)：`POST /api/v1/auth/login`、`GET /api/v1/auth/me`、`POST /api/v1/auth/refresh`。
- [Magpie 官方插件文档](https://github.com/yetone/magpie/blob/main/site/public/docs/zh/plugins.html)。

源代码、测试、CI 和本文档存放于私人 GitHub 仓库；网页采集副本、认证数据和本地测试产物均被 Git 忽略。
