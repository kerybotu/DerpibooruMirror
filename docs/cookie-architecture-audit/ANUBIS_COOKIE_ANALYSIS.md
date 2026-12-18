# Anubis 两版本的 Cookie 路径

| 阶段 | v1.27.0 | v1.28.2 |
| --- | --- | --- |
| Challenge / Test Cookie | 发出 `cookie-verification`，源码使用 Challenge ID 作为值；PassChallenge 读取上游计算出的名字，并检查存在性 | 同样发出 Test Cookie；缺失时有额外的重试分支 |
| 成功 PassChallenge | 上游校验后签发 Auth Cookie，再 302；adapter 要求已识别 v1.27.0、合规请求及固定目标 302 | 上游校验后签发 Auth Cookie，按配置可能另发 original-referer Cookie；通用 adapter 做版本及固定目标检查 |
| 名称和 suffix | 上游由配置散列生成 8 个十六进制字符后缀。代理 v127 只接受命名空间内的 auth / cookie-verification 加小写 8 位后缀；不重算散列 | 上游根据 DynamicCookieSuffix 决定是否附加散列；现有识别表达式接受有/无 8 位后缀的 auth、cookie-verification、original-referer |
| 属性 | 使用上游发出的 Path、Secure、HttpOnly、SameSite、Partitioned 和有效期，显式 Domain 仅允许精确 U 并映射成 C host-only | 相同桥接传输策略；具体属性由上游部署决定 |
| 之后的请求 | 浏览器必须真实发送值；本进程、当前会话必须存在对应名称登记；Jar 同名优先 | 同左 |

`src/anubis-bridge/index.mjs:createAnubisBridge` 按精确配置选择；`v127/adapter.mjs:processSetCookie` 先运行 `v127/cookie-policy.mjs:validateCookieName`，再复用 `src/anubis-bridge.mjs:processSetCookie` 的传输与属性处理。未知版本不会启用 PassChallenge 映射，但 Cookie 分类跟随配置的 adapter，不以每次响应已经观察到版本为前提。因此上游切换版本、命名空间或配置时，不能把未知名称自动当成普通 Cookie 使用。

**可导致不一致的确定路径。** 重启、过期、切节点或清除 mirror_sid 后，未过期的浏览器 Auth/Test Cookie 可能仍在，但新会话没有名单，旧值不会发送。若浏览器正停在验证页面，旧页直接提交还会因会话没有版本标记在本地被拒绝。之后新 Challenge 的响应能重新登记名称；不能承诺原凭据仍有效或一定免验证。另外，镜像站通过 HTTPS 方能正常承载生产 Secure Cookie；浏览器拒收、Path 不覆盖或顶层分区变化都可能阻断回送。生产历史日志见过真实 302 返回 Auth Cookie，以及登录请求收到新 Challenge 并删除 Auth Cookie；日志不证明删除为何发生，也不证明代理曾漏传某个值。

**证据与边界。** 两版 Anubis 的 `lib/http.go`（1.27.0 约 64–140 行；1.28.2 约 119–205 行）与 `lib/anubis.go`（1.27.0 476、526、644；1.28.2 584、639、788–795）是签发与读取的直接源码证据。`test/anubis-v127.test.mjs`、`test/anubis-v127.integration.test.mjs` 和 `test/anubis-bridge.integration.test.mjs` 提供已存的证明范围：名称、属性、302 和受控转发；真实浏览器、生产实际策略及跨版本凭据兼容不由这些测试证明。不能把旧 Auth Cookie 改名、重签或迁往其他版本以跳过上游验证。
