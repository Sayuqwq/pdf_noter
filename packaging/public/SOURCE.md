# 对应源码与构建

页笺自有代码采用 GNU Affero General Public License 第 3 版（AGPL-3.0-only）。你可以使用、修改、收费或免费再分发。分发需保留许可和声明，并按照许可提供对应源码。通过网络提供修改后的程序时，向远程使用者提供源码入口。许可证全文随便携包提供。

每个正式 Windows 发行版在同一 GitHub Release 附带 `PDFNoter-<版本>-source.zip`。其中包括阅读器、MCP、网页界面、原生关闭保护、更新启动器、OCR 工作脚本和构建、安装脚本。按正在使用的版本选择同名源码包。[项目发行页](https://github.com/Sayuqwq/pdf_noter/releases)

## 在 Linux x86-64 构建

在源码根目录运行 `python3 tools/build_linux.py`。Linux 版使用锁定的 Electron、Python、PyMuPDF、Git、ONNX Runtime CPU 版、RapidOCR、OCRmyPDF 与字体。依赖下载地址、校验值和打包步骤见 [Linux 构建说明](docs/LINUX.md) 及 `tools/linux_ocr.py`。Linux 更新和 Windows 更新独立发布。

## 在 Windows x64 构建

准备 CPython 3.8.10 x64、Node.js、MinGW-w64 GCC 8.1.0（目标 `x86_64-w64-mingw32`）和 .NET Framework 4 的 C# 编译器。源码根目录执行以下命令。Windows 包使用的 Chromium 版本、构建号和 SHA-256 位于 `tools/build_portable.py`。[上游 Windows Chromium 构建](https://github.com/ungoogled-software/ungoogled-chromium-windows/releases)

```powershell
py -3.8 -m venv build-env
.\build-env\Scripts\python.exe -m pip install -r requirements-build.lock
npm ci
.\build-env\Scripts\python.exe tools/build_portable.py --public --browser <上游Chromium压缩包> --no-zip
.\build-env\Scripts\python.exe tools/stage_update.py --release dist/PDFNoter --install-dir .\portable
```

构建后的启动器位于 `dist/PDFNoter/PDFNoter.exe`。配套 `PDFNoterMCP.exe` 可供支持 stdio MCP 的 Agent 使用。构建个人版本可以使用自己的签名密钥；官方公钥仅用于验证官方更新。`tools/release_sign.ps1` 和 `tools/public_release.py` 提供发行渠道和便携包构建入口。

## 第三方组件

- 官方 Windows 构建使用 PyMuPDF 1.24.11，内嵌 MuPDF 1.24.10。源码分别见对应的 PyPI 源码发行和 Artifex Git 标签。获取 MuPDF 时使用 `git clone --recurse-submodules --branch 1.24.10 https://github.com/ArtifexSoftware/mupdf.git`，该标签包含构建脚本和对应的第三方子模块引用。[PyMuPDF 1.24.11 源码包](https://files.pythonhosted.org/packages/d4/a3/3edbb6be649e311107b320141cae0353d4cc9c6593eba7691f16c53c9c71/PyMuPDF-1.24.11.tar.gz) · [MuPDF 1.24.10 源码](https://github.com/ArtifexSoftware/mupdf/tree/1.24.10) · [Artifex 许可说明](https://pymupdf.io/licensing)
- Mermaid 和流程图布局引擎保留随包的 MIT 和 EPL 等声明。各组件名称、版本和源码信息见源码包内 `web/vendor/flowcharts/vendor/licenses/`。Chromium 的第三方声明随便携版放在 `licenses/`。[Mermaid](https://github.com/mermaid-js/mermaid) · [elkjs](https://github.com/kieler/elkjs)
- 独立 OCR 包使用 CPython 3.12.14。解压同一发行版的 `ocr.zip` 后，`component.json` 列出各依赖版本及文件摘要。`tools/build_ocr_component.py` 记录四个 ONNX 模型的文件名及摘要，并使用 `--models` 指定模型所在目录。组件中的库、字体、模型和其他资源保留各自条款。[RapidOCR](https://github.com/RapidAI/RapidOCR) · [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) · [ONNX Runtime](https://github.com/microsoft/onnxruntime)
