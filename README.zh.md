# dsh-plugin-xollama

一个 DeepSeek Harness 插件：把本机的 **xOllama**（Ollama 社区版）推理服务注册为模型提供商，并提供设置页。

## 功能

- **注册 `xollama` 模型提供商。** xOllama 正在提供的模型（`/api/tags`）会出现在模型选择器里，带上下文窗口（`details.context_length`）、能力与输入模态。只列出真正能对话的模型（`capabilities` 含 `completion`）。
- **独立设置页**（设置 → xOllama）：服务在线状态与版本、提供的模型（参数规模、上下文、能力）、内存中已加载的模型（`/api/ps`）、以及 xOllama 可用的显卡设备（`/api/xollama/devices`，CUDA / Vulkan / CPU，含空闲与总显存）。
- **四个只读工具**：`xollama_status`、`xollama_models`、`xollama_hardware`、`xollama_chat`。
- **通过 `/v1/chat/completions` 流式对话。** 思考模型把推理放在 `reasoning_content` 或 `thinking` 字段，两者都映射为 Harness 的 reasoning 块；文本、工具调用与用量照常映射。

xOllama 是这台机器上已经在运行的服务（桌面版启动 `xollama serve`，端口 11434）。本插件**从不启动或停止它**，只读取它上报的信息并通过它流式对话。

## 环境要求

| | |
|---|---|
| DSH | `>=0.2.2-rc.1 <0.4.0-0` |
| 操作系统 | Windows（插件只通过 HTTP 与本地服务通信，其他系统应也能用） |
| 服务端 | 正在运行的 xOllama 服务（默认 `http://127.0.0.1:11434`） |

## 安装

把目录链接进 DSH profile（它是一个 bundle，带 `cordis.patch.yml` 插入 `xollama` 行）：

```sh
# 在 DSH profile 目录下
pnpm add link:E:/AISpace/xollama/dsh-plugin-xollama
# 再把 "dsh-plugin-xollama" 加进 package.json 的 dsh.profile.bundles
```

## 配置

全部有默认值，插件行可覆盖：

| 键 | 默认 | 含义 |
|---|---|---|
| `endpoint` | `http://127.0.0.1:11434` | xOllama 服务的基础 URL |
| `headers` | `{}` | 附加请求头（例如远程服务的 API key） |
| `defaultModel` | `''` | 服务离线时对外声明的模型 |
| `contextWindow` | `0` | 静态兜底窗口，仅在服务不响应时使用 |
| `requestTimeoutMs` | `600000` | 单次请求超时 |

## 开发

```sh
node tests/check-xollama.mjs   # 适配器契约、配置、字典、工具、流映射
```

测试离线运行：mock HTTP 调用，检查适配器方法面、配置归一化、客户端字典与 `locale/*.json` 一致，以及流式块映射（`reasoning_content` / `thinking` → `reasoning-delta`，`content` → `text-delta`，用量，结束原因）。
