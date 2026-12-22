# 页笺 Linux x86-64

下载与系统架构相符的 `PDFNoter-版本号-linux-x86_64.tar.gz`。在文件管理器里解压，进入 `PDFNoter` 目录，运行 `./PDFNoter`。也可以在终端执行 `./PDFNoter "/路径/书名.pdf"`。再次执行时，文件会交给已打开的窗口。

归档包含 Chromium、Python 和 PDF 引擎。直接运行需要使用 glibc 的 x86-64 桌面、可用的 Chromium 沙箱、GTK、NSS、Mesa/GBM、ALSA 和系统字体。X11 或 Wayland 均可作为显示环境。系统没有中文字形时请安装发行版提供的中文字体。Linux 版暂不提供 OCR。更新便携版时，关闭阅读器，解压新包并从新目录启动。

批注和译本保存在原 PDF 旁。桌面设置、最近打开和标签恢复记录放在 `$XDG_DATA_HOME/PDFNoter`，默认是 `~/.local/share/PDFNoter`。在设置中打开 Agent 初始化向导，通过包内的 `PDFNoterMCP` 注册 stdio 服务。

## 构建

在源码根目录执行 `python tools/build_linux.py`。构建程序校验锁定的上游组件，输出到 `dist/linux`。将同目录的 SHA-256 文件与便携包一起分发，可用 `sha256sum -c *.sha256` 检查传输完整性。

需要跨发行版运行时，可在已配置 Flathub 的 x86-64 Linux 构建机上，从输出目录生成 Flatpak。Flatpak 使用 Freedesktop 运行时提供桌面库，适合宿主系统的库版本与便携包不匹配的情况。

```sh
flatpak-builder --user --install-deps-from=flathub --repo=repo build-dir io.github.Sayuqwq.PDFNoter.json
flatpak build-bundle repo PDFNoter-x86_64.flatpak io.github.Sayuqwq.PDFNoter
flatpak install --user ./PDFNoter-x86_64.flatpak
flatpak run io.github.Sayuqwq.PDFNoter
```

Flatpak 将应用设置放在该应用的私有数据目录中。为在原文旁保存批注，应用需要对 PDF 所在目录有写权限。若文件放在自定义挂载点，可通过系统的 Flatpak 权限设置开放该目录。
