[English](README.md) · [简体中文](README_zh_CN.md) · [繁體中文](README_zh_TW.md)

# mirror-engine

这是一个自托管反向代理，只连接服务端明确配置的固定上游。默认未配置上游，回环入口返回 `503 UPSTREAM_NOT_CONFIGURED`。浏览器不能指定任意目标。支持流式响应、Range/206 和 WebSocket。

## 安装及运行

使用 Node.js 22 或更新版本和 npm。执行 `npm ci`、`npm test`，复制[示例配置](config/config.example.json)到私有路径，通过 `MIRROR_CONFIG` 指定该文件，再运行 `npm start`。设置 `upstream.origin` 和 `client.origin`，分别指定固定上游和浏览器实际入口。HTTPS 上游必须校验证书；应限制入口访问，并让不同上游使用独立浏览器主机名，因为端口不能隔离 Cookie。

## Cookie 与隐私

允许的上游 Cookie 由浏览器保存。在 `cookies.allow` 和 `cookies.csrf` 中填写精确名称；未知、代理内部和入口边缘 Cookie 不会被转发。代理保留安全属性，只维护内部会话和短期协议状态，不持久化或记录 Cookie 值和凭据。真实认证请使用独立 HTTPS 入口。映射、重启、Anubis 和测试限制见[配置与架构说明](docs/cookie-browser-storage.md)。

采用 MIT 许可证，见 [LICENSE](LICENSE)。
