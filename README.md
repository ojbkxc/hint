# Hint

面向 Windows 的语音转写与录音复盘工具。支持麦克风和系统声音转写、录音回听及音频导出，也可以接入自己配置的 AI 模型。

## 下载

**[下载 Windows 安装包（x64）](https://github.com/ojbkxc/hint/releases/latest/download/hint-latest-setup.exe)**

支持 Windows 10/11 x64。首次使用语音转写时，应用会提示下载所需的语音模型。

[最新版本与更新说明](https://github.com/ojbkxc/hint/releases/latest) · [历史版本](https://github.com/ojbkxc/hint/releases) · [安装包校验清单](https://github.com/ojbkxc/hint/releases/latest/download/SHA256SUMS.txt)

<details>
<summary>校验安装包</summary>

请从同一个版本的发布页下载安装包和 `SHA256SUMS.txt`。在下载目录打开 PowerShell：

```powershell
Get-FileHash .\hint-latest-setup.exe -Algorithm SHA256
```

如果下载的是固定版本，请将文件名换成实际文件名。将结果与清单中的同名条目比较；不一致或未列出时不要运行。校验值一致不能代替核对发布者身份。

</details>

## 关于数据

语音转写在本机完成，应用保存的录音留在本机。使用在线 AI 功能时，相关转写、资料或所选截图会发送给你配置的模型服务。录制他人语音前，请先征得同意。

遇到问题，请通过你获取安装包的渠道联系作者。请不要公开发送密钥、录音或包含隐私的日志。
