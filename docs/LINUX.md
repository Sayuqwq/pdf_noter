# 页笺 Linux x86-64

下载与系统架构相符的 `PDFNoter-版本号-linux-x86_64.tar.gz`。在文件管理器里解压，进入 `PDFNoter` 目录，运行 `./PDFNoter`。也可以在终端执行 `./PDFNoter "/路径/书名.pdf"`。再次执行时，文件会交给已打开的窗口。

归档包含 Electron、Python、PDF 引擎、Git 和离线 OCR。直接运行需要使用 glibc 的 x86-64 桌面、可用的 Chromium 沙箱、GTK、NSS、Mesa/GBM、ALSA 和系统字体。X11 或 Wayland 均可作为显示环境。OCR 运行库需要 glibc 2.28 或更高版本。系统没有中文字形时请安装发行版提供的中文字体。

Steam Deck 可在桌面模式将压缩包完整解压到主目录下的可执行目录，保留符号链接和执行权限。在解压后的目录中运行 `./PDFNoter`。请勿用 Windows 解压后只复制部分文件。可以先用 `sha256sum -c PDFNoter-版本号-linux-x86_64.tar.gz.sha256` 核对下载件。

## 离线识别与更新

在应用菜单点击「OCR 文字识别」。可选自动、英文、中日混排，采用本机 CPU 识别。完成时保留原文件并加上 `_NoOCR` 后缀。可在任务窗口暂停、继续，查看未成功页的报告。扫描页、批注、草稿不会发往识别服务。

从 v1.1.32 起，Linux 便携版使用独立的 GitHub 签名更新通道。首次从更早版本升级时请完整解压新包，正常关闭旧版，再从新目录启动并更新已有快捷方式。以后在「设置 → 通用」可开关每日检查，或点击「检查更新」。下载后可选择「保存并重启」或「下次启动更新」。更新会核对签名与文件内容，可复用已有浏览器、Python、Git 和 OCR 组件。若运行库有变更或校验不通过，将下载完整包。请始终从根目录的启动器打开程序。

批注和译本保存在原 PDF 旁。桌面设置、最近打开和标签恢复记录放在 `$XDG_DATA_HOME/PDFNoter`，默认是 `~/.local/share/PDFNoter`。在设置中打开 Agent 初始化向导，通过包内的 `PDFNoterMCP` 注册 stdio 服务。

## 构建

在源码根目录执行 `python tools/build_linux.py`。构建程序校验锁定的上游组件，输出到 `dist/linux`。首次构建将按锁定的 SHA-256 从已有公开 OCR 包提取四个跨平台 ONNX 模型。Linux 轮子和许可文件随包提供。运行时不下载模型。依赖锁位于 `packaging/linux/runtime-x86_64.json`、`packaging/linux/ocr-x86_64.json` 和 `packaging/sync-git.json`。

Linux 的稳定版序号只统计 Linux 发行，版本记录中用 `linuxPushed` 维护。维护者用 `python tools/linux_release.py --out <空目录>` 签名。将完整包、程序增量包、校验文件、源码包及更新索引上传至 `linux-v版本号` 对应的独立 Release，不设置为 Windows 的 Latest。校验下载后再将 `linux-channel.json` 放到 `linux-stable` 分支根目录。自建版本请使用自己的仓库和签名密钥。

需要跨发行版运行时，可在已配置 Flathub 的 x86-64 Linux 构建机上，从输出目录生成 Flatpak。Flatpak 使用 Freedesktop 运行时提供桌面库，适合宿主系统的库版本与便携包不匹配的情况。

```sh
flatpak-builder --user --install-deps-from=flathub --repo=repo build-dir io.github.Sayuqwq.PDFNoter.json
flatpak build-bundle repo PDFNoter-x86_64.flatpak io.github.Sayuqwq.PDFNoter
flatpak install --user ./PDFNoter-x86_64.flatpak
flatpak run io.github.Sayuqwq.PDFNoter
```

Flatpak 将应用设置放在该应用的私有数据目录中。为在原文旁保存批注，应用需要对 PDF 所在目录有写权限。若文件放在自定义挂载点，可通过系统的 Flatpak 权限设置开放该目录。
