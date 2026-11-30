# clean-vless — 干净版 Vercel 免费 VLESS 节点

零依赖的 VLESS-over-WebSocket 代理，跑在 Vercel Serverless Function 上。
没有哪吒探针，没有默认 UUID，没有订阅接口，不记日志。
唯一的凭证就是你自己设的 `UUID` 环境变量。

## 原理（一句话）

Vercel 免费档（Hobby）每月送 100GB 流量、100 万次函数调用，不用绑卡。
客户端（小火箭/Clash）用 WebSocket+TLS 连到 `<项目>.vercel.app`，
函数校验 UUID 后把流量转发到目标网站，出口就是函数所在区域的 AWS 机房 IP。
免费档每个项目只能钉一个函数区域，但项目数量不限，
一个项目钉一国，开 20 个项目就是 20 国。

为什么 Vercel 比 Cloudflare 适合干这个：
Cloudflare 免费档按请求数和 CPU 时间掐（每天 10 万次请求、每次 10ms CPU），
代理流量几下就吃满；Vercel 按流量算账，100GB 随便刷网页够用了。

## 部署

1. **注册 Vercel**（https://vercel.com）：需要一个真实手机号收一次验证码，
   不用绑卡。注册完把账号告诉我，或者自己往下走。
2. **把这个仓库推到 GitHub**（新建一个空库，比如 `vercel-vless-clean`），
   在 Vercel 里点 Add New → Project → Import 这个库。
3. **设环境变量**：`UUID` = 下面给你的那串（每部署一个国家都用同一串就行，
   也可以每个国家换一串）。不要把 UUID 写进代码、不要公开。
4. **选区域**：项目 Settings → Functions → Function Region，
   每个项目只选一个，保存后点 Deploy。
5. 部署完拿到域名 `<项目>.vercel.app`，本地跑
   `node gen-link.mjs <项目>.vercel.app <UUID> <名字>` 生成小火箭链接和 Clash 配置。
6. 每多一个国家，重复 2–5 步（Import 同一个库，改个项目名、换个区域）。

## 区域代码（Vercel 函数区域，共 20 个）

| 区域 | 代码 | 区域 | 代码 |
| --- | --- | --- | --- |
| 美国·华盛顿（默认） | `iad1` | 德国·法兰克福 | `fra1` |
| 美国·旧金山 | `sfo1` | 英国·伦敦 | `lhr1` |
| 美国·波特兰 | `pdx1` | 瑞典·斯德哥尔摩 | `arn1` |
| 美国·克利夫兰 | `cle1` | 印度·孟买 | `bom1` |
| 加拿大·蒙特利尔 | `yul1` | 新加坡 | `sin1` |
| 日本·东京 | `hnd1` | 澳大利亚·悉尼 | `syd1` |
| 韩国·首尔 | `icn1` | （其余见 Vercel 官方 Regions 页） | |

## 限制和坑（实话）

- **免费档额度**：100GB 流量/月、100 万次调用/月、4 小时 CPU/月。
  超了就等下个月，不会扣钱（免费档买不了额外用量）。
- **单次执行有时长上限**：函数跑久了会被掐断，长连接会断开重连。
  刷网页、聊天够用，大文件下载、看视频会断断续续，不如 VPS 稳。
- **大陆直连可能不通/很慢**：`*.vercel.app` 在大陆有时打不开，
  办法是在自己 VPS（比如腾讯云那台）上做个中转。
- **地区固定、IP 不固定**：函数每次冷启动出口 IP 都可能换，
  养号别用这个。
- **封号风险**：Hobby 明确写着仅限个人非商业用途，
  Vercel 可以随时无通知停用项目。别公开分享节点，别搞成公共机场。
- **只支持 TCP**：UDP（比如部分 DNS 查询）这个版本不支持，
  Clash 里 DNS 走自己的解析就行。

## 安全

- 凭证只有一个 `UUID`，放 Vercel 环境变量里，代码里没有任何默认值。
  UUID 错了直接断连，本地已实测过。
- 不带哪吒探针：网上最火的那个一键模板（deploy-vercel）内置了哪吒，
  开了等于给别人留远程 shell；它还把公开的默认 UUID 写死在代码里，
  原样部署等于把节点送给全网用。这个仓库没有这些东西。
- 不记任何流量日志，不上报任何数据。

## 本地测试

```bash
UUID=<你的uuid> PORT=3000 node api/vless.js
UUID=<你的uuid> node test/test-client.mjs
# 正确 UUID 应取回 Example Domain，错误 UUID 应被拒绝
```
