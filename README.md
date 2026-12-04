# Tangai Simulator · 弹盖模拟器（2D）

用手指弹瓶盖的桌面对战游戏。支持单机轮流操作、线上房间和四人魔王模式。2D 是独立项目，不依赖 3D 版。

## 本地运行

请先安装 Node.js，然后在项目目录运行：

```sh
npm ci
npm run dev
```

用浏览器打开终端显示的 Vite 地址（通常是 `http://localhost:5173`）。同一台电脑上的两个独立浏览器窗口可以测试线上房间。用手机测试时，让手机和电脑连上同一网络，以终端显示的内网地址为准。

## 操作

拖动桌面上的瞄准控件调整方向；按住弹射按钮蓄力，在合适的时机松手。一直按住时，力度会周期性变化。

## 验证与构建

```sh
npm test
npm run typecheck
npm run build
npm start
```

`npm start` 启动构建后的游戏服务，默认访问 `http://localhost:3000`。
