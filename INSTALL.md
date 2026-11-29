# dsh-rinko-nai v1.2.6 · 安装说明（3 步）

> DSH 插件：在 DSH 里直接用 **YesNAI（nai.rinko.ai）** 出图。v1.2.5 新增「工作室角色卡」：`rinko_nai_studio` 工具 + 设置页多角色卡面板（对齐 xmfu.cc studio）；v1.2.6 网络层提速：IPv4 优先 + 长连接复用 + 免费档询价缓存，出图耗时从 15s 级压到 10s 级。

## 一、把插件放进 DSH

把整个 `dsh-rinko-nai` 文件夹放到：

```
<DSH_HOME>\plugins\dsh-rinko-nai
```

（Windows 默认 `C:\Users\<你>\AppData\Roaming\dsh-desktop\harness\plugins\`）

## 二、在 profile 里登记

打开 `<DSH_HOME>\profiles\web\package.json`，改两处：

```jsonc
{
  "dependencies": {
    // ...原有的...
    "dsh-rinko-nai": "link:../../plugins/dsh-rinko-nai"
  },
  "dsh": {
    "profile": {
      "bundles": [
        // ...原有的...
        "dsh-rinko-nai"
      ]
    }
  }
}
```

## 三、建链接 + 重启

```powershell
# 建立 node_modules 链接（Windows 用 Junction，不需要管理员）
New-Item -ItemType Junction `
  -Path "<DSH_HOME>\profiles\web\node_modules\dsh-rinko-nai" `
  -Target "<DSH_HOME>\plugins\dsh-rinko-nai"
```

然后**重启 DSH**。

> **Linux / Android(Termux) 等**：不用手动 Junction，一条命令即可（DSH 会自己链好）：
> ```bash
> dsh plugin --profile web add /path/to/dsh-rinko-nai
> ```
> 然后重启 DSH。

## 用起来

1. 设置 → **Rinko NAI** → 输入 YesNAI 账号密码 → 「登录并自动建 Key」
   - 没有账号去 https://nai.rinko.ai 注册
   - 登录后插件会在网站「API 密钥」里自动建一把 `dsh-rinko-nai` 的 Key
2. 多角色：在设置页「工作室（多角色角色卡）」里分别填整体栏和每张角色卡（点「+ 添加角色」加人），点「工作室出图」；对话里也可直接调 `rinko_nai_studio`。单角色整串仍可用 `rinko_nai_image`。
3. 同一页面还能看：Gems 余额 / 图包剩余 / 站内画廊 / Gems 流水

## 凭据安全

- 凭据**只存在本机** `<DSH_HOME>\rinko-nai\config.json`，不经过第三方。
- 设置页只显示掩码（`ynai-xxxx…abcd`），不回显明文。
- 本安装包**不含任何账号密码**。

详细说明见 `README.md`。
