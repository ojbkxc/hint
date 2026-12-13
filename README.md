# hint

面试实时提词器（Windows 10/11 x64）。

hint 同时监听麦克风与系统播放的声音，分别转成文字，判断面试官提出的问题，并结合你事先准备的简历、项目资料与通用题库，生成一段可以直接照着说的回答。

## 下载

### [下载 Windows x64](https://github.com/ojbkxc/hint/releases/latest/download/hint-latest-setup.exe)

[最新版本与更新日期](https://github.com/ojbkxc/hint/releases/latest) · [最新 SHA256SUMS.txt](https://github.com/ojbkxc/hint/releases/latest/download/SHA256SUMS.txt) · [历史版本](https://github.com/ojbkxc/hint/releases)

安装为当前用户级，无需管理员权限。安装前请从**同一个版本的发布页**下载安装包和校验清单；如果下载期间刚好有新版发布，请回到具体版本页重新获取这两份文件。

<details>
<summary>在 Windows 上校验安装包</summary>

在下载目录用 PowerShell 运行：

```powershell
Get-FileHash .\hint-latest-setup.exe -Algorithm SHA256
```

将结果与 `SHA256SUMS.txt` 中**同名文件**的值比较。下载固定版本时，将命令中的文件名换成实际文件名。不一致或未列出时不要运行。SHA-256 一致不等于已验证发布者身份，不要忽略 Windows 的数字签名警告。

</details>

## 主要功能

- **双通道本地语音识别**：麦克风与系统声音分开转写，区分「面试官」与「我」
- **本地推理**：SenseVoice + Silero VAD 在本机完成，音频不上传
- **麦克风降噪（GTCRN）**：默认开启，只处理麦克风来源的声音；模型约 0.5 MB 随安装包内置
- **回答生成**：结合简历、项目资料与面试题库，支持 OpenAI 兼容 / Anthropic / Gemini 三种协议
- **面试工具**：透明置顶浮层、全局热键、截图问答、电话面试模式
- **录音复盘**：整场录音、点击转录跳转、导出 WAV / MP3
- **应用内更新**：启动时检查本仓库的最新 Release，校验 SHA256 后安装

## 系统要求

- Windows 10/11 x64
- 首次使用需按需下载约 241 MB 本地语音模型（存放在 `%LOCALAPPDATA%\hint-models`，卸载重装不丢失）

## 隐私

- 语音识别与降噪均在本机完成，音频不会上传
- API Key 保存在 Windows 凭据管理器
- 转写文本只发送给你自己配置的模型接口
- 录音只保存在本机，可在设置中关闭

## 更新

应用启动时会检查本仓库的最新 Release，发现新版本后自动下载，校验 `SHA256SUMS.txt` 后安装；也可以在设置页手动「检查更新」。

## 反馈

遇到问题请通过你获取安装包的渠道联系作者。请勿在公开区域粘贴凭据、崩溃日志中的隐私片段或完整录音。
