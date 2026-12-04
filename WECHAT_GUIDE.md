# Tangai Simulator · 微信场景适配与部署指南

本项目已针对**微信内置浏览器（WeChat WebView）**的移动端竖屏体验做了全面专项适配。

## 1. 已内置的微信端适配能力

1. **动态视口防遮挡 (`--app-height`)**
   - 监听 `window.visualViewport` 与 `resize`，确保微信底部前进/后退栏出现或隐藏时，底部的瞄准与蓄力操作区不会被截断。
2. **触控防误触与防下拉回弹**
   - 对局界面开启 `overscroll-behavior: none` 与 `touch-action: none`，防止在桌面按住蓄力或拖动瞄准时触发微信下拉刷新或页面回弹。
   - 全局关闭 `-webkit-touch-callout` 与文本选中，但对**邀请海报图片 (`img.allow-longpress`)** 单独保留长按能力，玩家可在微信内长按海报直接转发好友/群聊或长按识别二维码。
3. **微信音频自动解锁**
   - 内置纯 Web Audio 合成音效（零外部音频文件，加载极快），监听 `WeixinJSBridgeReady` 与首次触控事件自动解锁音频上下文。
4. **切出微信发链接后的断线重连**
   - 当房主切出页面去微信群发房间号再切回时，客户端监听 `visibilitychange` 和 `pageshow`，自动使用 `sessionStorage` 凭证重连并恢复原房间席位与对局状态。
5. **免公众号认证即可使用的两种微信组队方式**
   - **一键复制微信邀请口令 + 直达链接**（含 `?room=XXXX` 参数，好友在微信点击链接自动填好房间号）。
   - **Canvas 动态生成邀请海报 + 二维码**：长按即可转发给微信好友，扫码即进房。

## 2. 生产部署说明（单端口即跑）

```bash
npm install
npm run build
PORT=3000 npm start
```

生产模式下，`server/index.ts` 会同时提供：
- 前端静态资源（`dist/`）
- WebSocket 联机服务（`/ws`，在 HTTPS 域名下自动升级为 `wss://`）
- 健康检查与房间查询接口（`/api/health`, `/api/rooms/:code`）

> 如使用 Nginx 反向代理，请确保开启 WebSocket 升级头：
> ```nginx
> location /ws {
>     proxy_pass http://127.0.0.1:3000;
>     proxy_http_version 1.1;
>     proxy_set_header Upgrade $http_upgrade;
>     proxy_set_header Connection "upgrade";
>     proxy_set_header Host $host;
> }
> ```

## 3. 进阶：接入微信 JSSDK 自定义转发卡片（可选）

如果后续部署到已备案的 HTTPS 域名且拥有已认证微信服务号，希望点右上角「···」转发时展示自定义缩略图与房间号标题：
1. 在微信公众号后台将域名配置为 **JS 接口安全域名**。
2. 在后端新增签名接口 `/api/wechat/signature?url=...`，使用 `access_token` 与 `jsapi_ticket` 生成 `signature`。
3. 在 `index.html` 引入 `https://res.wx.qq.com/open/js/jweixin-1.6.0.js`，调用 `wx.config(...)` 并在 `wx.ready` 中设置 `wx.updateAppMessageShareData` 与 `wx.updateTimelineShareData`。
