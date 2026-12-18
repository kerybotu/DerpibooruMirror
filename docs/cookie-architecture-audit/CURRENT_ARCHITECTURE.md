# 当前 Cookie 架构

审计基准：GitHub v0.1.0（006e8e78be3d08faac8e6f7c2ec5a50012bc2b89）。分析以单个固定上游、启用 Anubis 1.27.0、使用 Secure 代理会话 Cookie，且未注入 UrlRewriter 的部署为例。

[写回分析](COOKIE_WRITEBACK_ANALYSIS.md) · [Anubis](ANUBIS_COOKIE_ANALYSIS.md) · [架构比较](ARCHITECTURE_COMPARISON.md) · [迁移建议](MIGRATION_RECOMMENDATION.md) · [风险](RISK_MATRIX.md)

```mermaid
flowchart TD
  B["浏览器：mirror_sid、已保存的 Anubis Cookie、入口侧 Cookie"] --> G["ClientGateway / UpstreamGateway：建立 RequestContext"]
  G --> P["ProxyEngine：用 mirror_sid 查找或创建代理会话"]
  P --> J["SessionManager：按 session × upstream origin 查内存 Jar"]
  P --> N["从当前请求筛选会话已登记名称的 Anubis Cookie"]
  J --> U["固定上游：Jar 值 + 允许的浏览器值；同名 Jar 优先"]
  N --> U
  U --> R["ProxyEngine：逐条处理上游 Set-Cookie"]
  R --> A["普通 Cookie：更新 Jar；响应删除这些 Set-Cookie"]
  R --> C["Anubis：校验名称和 Domain、登记名称、把值和属性写给浏览器"]
  A --> B
  C --> B
```

- **请求侧。** `src/gateways.mjs` 建立两端来源；`src/request-context.mjs:createRequestContext` 只记录来源、状态、版本和 Cookie 处理摘要。生产 `ProxyEngine.handle`（发行版约 217–292 行）调用 `SessionManager.getOrCreate`，在已启用 bridge 的路由上，即使路径标为 passthrough 也先走 `getUpstreamCookieWithBrowserCookies`。该函数从当前会话的 Jar 取 Cookie，再从浏览器原始 Cookie 请求头挑出会话已登记的名称，Jar 同名优先；不向上游发送用于查找会话的 mirror_sid。浏览器的普通上游同名 Cookie、入口边缘 Cookie 等不会因出现在请求里就自动转发。
- **响应侧。** `ProxyEngine.#handleProxyResponse`（发行版 345–416 行）先处理重定向和 Cookie，再发送响应头。普通 Cookie 更新当前会话的 Jar；可识别的 Anubis Cookie 由对应 adapter 处理，值留给浏览器。新会话在非 passthrough 路径写回独立的 mirror_sid：随机 32 字节 ID、host-only、Path=/、HttpOnly、SameSite=Lax、生产 Secure，默认 Max-Age 24 小时。它只是代理会话键，上游不以它登录。
- **其他分支。** 无 bridge 的非 passthrough HTTP 只用 Jar；无 bridge 且 passthrough 时，浏览器 Cookie 除 mirror_sid 外可转发，上游 Set-Cookie 也直接保留。WebSocket 的 `handleUpgrade`（约 308–326 行）使用 passthrough Cookie 或 Jar，当前不复用普通 HTTP 的 Anubis 名称合并，也不走普通 `proxyRes` Cookie 写回路径。
- **权威分工。** 普通上游 Cookie 的代理侧权威是 Jar；Anubis 的值由镜像站浏览器 Cookie 存储持有，能否转发还取决于进程内名称集合。上游仍是凭据有效性的最终验证方。没有把直接访问 derpibooru.org 的浏览器 Cookie 和镜像站 Cookie 合并；两个域名的浏览器 Cookie 存储天然分开。
- **隔离。** 日常不会跨有效 mirror_sid 或 Jar origin 共用值；未知 ID 会创建新会话。会话中的 Anubis 名称集合未按路由/origin 隔离，当前单上游部署才使此假设成立；同名值是 bearer，名称登记本身不证明值属于该会话。仅清镜像会话 Cookie 会失去 Jar 访问，旧内存会话并非因此立刻被删除。

证据：发行版源码及生产启动器；历史日志仅用于说明曾观察到的行为。本轮未重启、未发出认证请求，也未记录凭据。
