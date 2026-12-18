# Set-Cookie 写回与 HTTP 语义

| 响应类型 | 普通上游 Cookie | 识别出的 Anubis Cookie |
| --- | --- | --- |
| 生产 bridge：GET、HEAD、POST、API | 逐条经 Jar 接收，未写回浏览器 | 逐条改写后写回 |
| 生产 bridge：302/303/307/308 | 普通响应仍用相同规则，与方法和正文无关 | 相同；PassChallenge 须先通过该版本的重定向校验，v1.27.0 只接受预期 302 |
| 无 bridge、非 passthrough | Jar 接收，删除下行 Set-Cookie | 无专用识别，走同一 Jar |
| 无 bridge、passthrough | 原样通过，无 Jar 更新 | 同左 |
| bridge 拒绝 Location 或 Cookie | 正常响应被 502 取代 | 不写回部分结果；已经登记的名称没有事务回滚 |

**多字段。** Node HTTP 将重复 Set-Cookie 放入数组；`#handleProxyResponse` 逐元素处理，`#sendHeaders` 将数组交给 `writeHead`，未用逗号合并，也不会拆分 Expires 日期中的逗号。Cookie 请求头由 Node 按分号连接重复字段，SessionManager 按分号拆对、按首个等号区分名字和值。单行错误合并的 Set-Cookie 不会被恢复为独立字段；迁移需明确拒绝或隔离畸形字段。同名但不同 Path 的请求 Cookie 不能按名称全局去重。

| 属性 | 普通 Cookie（tough-cookie 6.0.0） | Anubis 写回 |
| --- | --- | --- |
| Domain / Path | 验证目标主机与 Domain、公有后缀；省略 Domain 则 host-only，省略/非法 Path 则按上游请求路径默认和匹配。未映射至镜像域 | 只接受与逻辑上游 hostname 精确匹配的显式 Domain（忽略前导点和大小写），移除以成为镜像 host-only；无 Domain 亦 host-only。Path 原样，无挂载前缀位移 |
| Expires / Max-Age / 删除 | 属性用于内存过期语义，Max-Age 优先，到期从候选中过滤；删除须命中相同名称、域、路径。不会通知浏览器删除旧副本 | 保留原属性和值的结构；浏览器按域、路径和分区原生删除。摘要仅把部分零 Max-Age 识别成删除，不能用来断言所有过期/删除状态；名称登记不会随删除清除 |
| Secure / HttpOnly | Jar 按上游请求 URL 判定 Secure，按 HTTP API 取 HttpOnly；不等价于浏览器入站上下文 | 保留，不把 HTTPS 浏览器入口的 Secure 误当作内部 HTTP 回源限制 |
| SameSite | 能解析属性，但代理调用未传 `sameSiteContext`，不会按顶层站点、跳转、跨站 POST 等浏览器上下文执行筛选 | 保留，由浏览器执行 |
| Partitioned | 依赖库没有浏览器分区键；扩展文本即使被保留也不会按顶层站点隔离 | 保留，由浏览器按镜像入口及顶层站点处理，不等价于原站分区 |
| Cookie 前缀 | tough-cookie 默认对不满足 `__Secure-` / `__Host-` 的写入静默忽略；当前 stored 计数统计未抛错，不证明入库 | 当前命名空间筛选不是通用前缀验证；迁移必须先校验，防止把原来无效的 Domain 属性剥掉后意外变为有效的 `__Host-` Cookie |

RequestContext 的摘要不证明浏览器成功保存了 Cookie，也不证明上游收到或接受了它。发行版 `#handleProxyResponse` 的请求内部对象短暂持有原响应头（包括 Set-Cookie），不应被整对象输出或当持久化存储。现有代码的 Cookie 流在普通请求和重定向一致，但上游普通绝对 Location 若离开镜像，后续请求将退出当前 Cookie 域及代理会话；不能归因为 Cookie 数组丢失。
