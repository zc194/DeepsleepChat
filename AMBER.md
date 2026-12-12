# DeepSleepChat Amber 1.5.1-amber.1

基于上游 v1.5.1（MIT）。个人测试版，非官方发行。

- 智能搜索关闭：使用 DeepSeek 官方 API 默认内容检查（low），不声明联网工具。
- 智能搜索开启：恢复原版 high 与搜索、阅读链接工具。
- 服务端 refusal 处理保持原样；不保证无误拒，不绕过服务端拒答。对外提供服务须遵守 API 服务协议和审核要求。
- Android 安装标识 com.deepseekchat.amber，与原版独立；自动更新只查本 fork。
- 首次 CI 使用调试签名，后续需建立独立、持久的私有签名密钥，不能保证本测试包可覆盖更新。
- 不把任何 API Key 放入 GitHub、构建参数或日志。安装后在应用本地填写。

构建：pnpm install --frozen-lockfile；pnpm type；pnpm lint；pnpm build:apk --debug。
