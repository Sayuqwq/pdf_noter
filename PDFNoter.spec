from pathlib import Path
from PyInstaller.utils.hooks import collect_all
root = Path(SPECPATH)
pdf_data, pdf_binaries, pdf_hidden = collect_all('pymupdf')
a = Analysis([str(root / 'launcher.py')], pathex=[str(root)],
    binaries=pdf_binaries + [(str(root / 'native' / 'close_guard.dll'), 'native')], datas=[(str(root / 'web'), 'web'),
    (str(root/'ocr_engine'/'*.py'),'ocr_engine'), (str(root/'packaging'/'ocr-component.sha256'),'packaging'),
    (str(root/'packaging'/'release-key.json'),'packaging')] + pdf_data,
    hiddenimports=pdf_hidden + ['server', 'search_jobs', 'file_dialog', 'tkinter.filedialog'],
    excludes=['pytest', 'numpy', 'matplotlib', 'IPython'], noarchive=False)
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name='PDFNoter',
    debug=False, bootloader_ignore_signals=False, strip=False, upx=False,
    console=False, disable_windowed_traceback=False,
    icon=str(root / 'packaging' / 'PDFNoter.ico'),
    version=str(root / 'packaging' / 'version-info.txt'))
m = Analysis([str(root / 'pdf_noter_mcp.py')], pathex=[str(root)], noarchive=False)
mcp = EXE(PYZ(m.pure), m.scripts, [], exclude_binaries=True, name='PDFNoterMCP',
    console=True, hide_console='hide-early', strip=False, upx=False,
    icon=str(root / 'packaging' / 'PDFNoter.ico'))
coll = COLLECT(exe, mcp, a.binaries, a.datas, m.binaries, m.datas, strip=False, upx=False, name='PDFNoter')
