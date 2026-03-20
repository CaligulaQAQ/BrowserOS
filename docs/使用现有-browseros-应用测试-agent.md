# 使用现有 BrowserOS 应用测试 Agent

这份说明用于本地开发场景：机器上已经安装并能运行 BrowserOS。

## 简短结论

可以。  
如果你本机已经有一个可运行的 BrowserOS 应用，而你改动的内容只在 Agent 代码层，通常只需要：

1. 重新构建 Agent 扩展
2. 在 BrowserOS 中加载或重新加载这个未打包扩展
3. 直接测试改动

只有当你改动了 `packages/browseros` 里的浏览器级代码时，才需要重新构建完整的 BrowserOS 应用。

## 什么情况下可以跳过重建 BrowserOS

如果你的改动只发生在下面这些目录，可以跳过重建 BrowserOS：

- `packages/browseros-agent/apps/agent/**`
- `packages/browseros-agent/apps/server/**`
- `packages/browseros-agent/apps/controller-ext/**`
- `packages/browseros-agent/packages/**`

常见例子：

- Agent UI 改动
- Prompt、workflow、chat、settings、onboarding、侧边栏相关改动
- 本地 agent 服务端逻辑改动
- controller 扩展改动

## 什么情况下必须重建 BrowserOS

如果你改动了 `packages/browseros/**` 下的内容，就需要完整重建 BrowserOS，尤其是这些目录：

- `chromium_patches/**`
- `build/**`
- 浏览器资源、打包、签名、更新器相关逻辑

常见例子：

- 从 Chromium 向扩展暴露了新的浏览器 API
- 修改了浏览器原生行为
- 通过 Chromium patch 改动了工具栏、标签栏、设置、导入、更新器或品牌相关行为
- 改动需要新的 BrowserOS 二进制或安装包才能生效

## 快速路径：基于现有 BrowserOS 测试 Agent 改动

在仓库根目录执行：

```bash
cd packages/browseros-agent
```

如果还没有安装依赖：

```bash
bun install
```

如果还没有准备本地环境文件：

```bash
cp apps/agent/.env.example apps/agent/.env.development
cp apps/server/.env.example apps/server/.env.development
```

构建开发版 Agent 扩展：

```bash
bun run build:agent:dev
```

这一步会产出用于测试的未打包扩展目录。

## 将构建好的 Agent 加载到 BrowserOS 中

打开：

```text
chrome://extensions/
```

然后：

1. 打开开发者模式
2. 点击“加载已解压的扩展程序”
3. 选择 `packages/browseros-agent/apps/agent/dist/`

如果这个扩展已经加载过了，就不用重复加载，直接点 Reload 即可。

## 如果你还需要本地服务端能力

有些 Agent 流程不仅依赖 UI 扩展，还依赖本地 BrowserOS server 或 controller 相关能力。

在 `packages/browseros-agent` 目录下执行：

```bash
bun run start:agent
```

或者直接启动更完整的本地开发栈：

```bash
process-compose up
```

当你的改动依赖这些能力时，就应该这样启动：

- 本地 server 行为
- MCP tools
- controller extension 行为
- agent loop 行为

## 实用判断规则

- 只改了 Agent 代码：重建 Agent，重新加载扩展，然后测试
- 改了浏览器二进制行为：重建 BrowserOS

## 常用路径

- Agent 构建脚本：`packages/browseros-agent/package.json`
- Agent 扩展脚本：`packages/browseros-agent/apps/agent/package.json`
- Browser 构建系统：`packages/browseros/build/`
