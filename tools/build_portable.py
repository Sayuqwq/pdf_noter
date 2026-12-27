"""Build the clean Windows x64 directory distribution; never collect user data."""
import argparse
import datetime
import hashlib
import importlib.metadata as metadata
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile
import zipfile

if __package__:
    from .stage_update import build_host, READER_ENTRY
    from .release_milestones import public_numbers, release_identity
    from .source_release import fingerprint, public_bytes, public_catalog_hashes, sources
else:
    from stage_update import build_host, READER_ENTRY
    from release_milestones import public_numbers, release_identity
    from source_release import fingerprint, public_bytes, public_catalog_hashes, sources

ROOT = Path(__file__).resolve().parents[1]
VERSION = '1.1.28'
CHROMIUM_VERSION = '156.0.8078.4'
CHROMIUM_REVISION = '1248'
PUBLIC_BROWSER_VERSION = '158.0.8127.88'
PUBLIC_BROWSER_REVISION = '158.0.8127.88-1.1'
PUBLIC_BROWSER_SHA256 = '655e039901f3efe9e8b6308397ab9f528ae86617bce844125626d24b82494633'
GUARD_COMPILER_VERSION = '8.1.0'
SOURCE_FILES = ['browser_frame_probe.py', 'interaction_diagnostics.py', 'launcher.py', 'server.py', 'pdf_backend.py', 'pdf_open.py', 'sidecar.py', 'svg_assets.py', 'svg_css.py', 'clipboard_files.py', 'file_dialog.py', 'document_files.py', 'desktop_color.py', 'native_windows.py', 'native_fullscreen.py',
    'window_exit_bridge.py', 'shell_open.py', 'ai_bridge.py', 'ai_tools.py', 'ai_note_samples.py', 'pdf_noter_mcp.py', 'resize_motion.py', 'native_close_guard.py', 'native/close_guard.c',
    'bookx_import.py', 'bookx_jobs.py', 'search_jobs.py', 'search_text.py', 'picker_worker.py', 'native_ui_language.py', 'text_geometry.py', 'outline_destinations.py', 'external_links.py',
    'owned_process.py', 'translation_jobs.py', 'translation_worker.py', 'translation_export.py', 'translation_transfer.py', 'translation_store.py', 'translation_pdf.py', 'translation_layer.py', 'translation_compact.py', 'translation_reflow.py', 'translation_literals.py', 'translation_quality.py',
    'ocr_component.py','ocr_inspect.py','ocr_jobs.py','ocr_publish.py',
    'requirements.txt', 'requirements-build.lock', 'PDFNoter.spec', 'native/UpdateHost.cs', 'package.json', 'package-lock.json',
    'README.md', 'ARCHITECTURE.md', 'start.ps1', 'start.cmd']

def copy_file(source, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(str(source), str(destination))

def digest(path):
    h=hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda:stream.read(1024*1024), b''): h.update(block)
    return h.hexdigest()

def compile_close_guard(root=ROOT, force=False):
    native = root / 'native'
    source, target = native / 'close_guard.c', native / 'close_guard.dll'
    def current():
        return target.is_file() and target.stat().st_size > 0 and target.stat().st_mtime_ns >= source.stat().st_mtime_ns
    if not force and current():
        return target
    compiler = shutil.which('gcc')
    if not compiler:
        raise SystemExit('Building the native close guard requires Windows x64 MinGW gcc '+GUARD_COMPILER_VERSION)
    if subprocess.check_output([compiler, '-dumpmachine'], text=True).strip() != 'x86_64-w64-mingw32':
        raise SystemExit('Native close guard requires x86_64-w64-mingw32 gcc.')
    if subprocess.check_output([compiler, '-dumpfullversion'], text=True).strip() != GUARD_COMPILER_VERSION:
        raise SystemExit('Native close guard compiler differs from locked gcc '+GUARD_COMPILER_VERSION)
    # Concurrent fixtures can compile independently. The reader only sees a
    # complete DLL, and a running process always keeps its original mapping.
    with tempfile.TemporaryDirectory(dir=str(native), prefix='close-guard-') as directory:
        built = Path(directory) / target.name
        subprocess.run([compiler,'-shared','-nostdlib','-fno-stack-protector','-O2','-Wall','-Wextra',
                        '-Wl,--entry,DllMain','-Wl,--dynamicbase,--nxcompat,--high-entropy-va',
                        '-o',str(built),str(source),'-lkernel32','-luser32','-lcomctl32'],cwd=str(root),check=True)
        if force or not current():
            try:
                os.replace(str(built), str(target))
            except PermissionError:
                if force or not current():
                    raise SystemExit('Cannot replace the native close guard in this source tree while it is in use: '+str(target))
    return target

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--browser', type=Path, help='Locked chrome-win64 directory')
    parser.add_argument('--close-guard-only', action='store_true', help='Build the native window fixture dependency if missing or out of date')
    parser.add_argument('--skip-build', action='store_true')
    parser.add_argument('--deploy', action='store_true', help='Queue this build for the next desktop start')
    parser.add_argument('--no-zip', action='store_true')
    parser.add_argument('--public', action='store_true', help='Build the public edition using the pinned Chromium archive')
    args=parser.parse_args()
    if args.close_guard_only:
        print(compile_close_guard())
        return
    if not args.browser:
        parser.error('--browser is required for a portable build')
    if json.loads((ROOT/'package.json').read_text(encoding='utf-8'))['version']!=VERSION:
        raise SystemExit('Build version differs from package.json.')
    if platform.system()!='Windows' or platform.architecture()[0]!='64bit' or platform.python_version()!='3.8.10':
        raise SystemExit('Build requires Windows x64 CPython 3.8.10.')
    locked={}
    for line in (ROOT/'requirements-build.lock').read_text().splitlines():
        if '==' in line:
            name,version=line.split('==');locked[name]=version
            if metadata.version(name)!=version:raise SystemExit('Dependency differs from lock: '+name)
    browser=args.browser.resolve()
    if args.public:
        if not browser.is_file() or digest(browser) != PUBLIC_BROWSER_SHA256:
            raise SystemExit('Expected the pinned ungoogled-chromium Windows x64 ZIP '+PUBLIC_BROWSER_REVISION)
        source_hash = fingerprint(sources(ROOT))
        (ROOT/'artifacts').mkdir(exist_ok=True)
        browser_workspace=tempfile.TemporaryDirectory(prefix='public-browser-', dir=ROOT/'artifacts')
        unpacked=Path(browser_workspace.name)
        with zipfile.ZipFile(browser) as archive:
            for entry in archive.namelist():
                (unpacked/entry).resolve().relative_to(unpacked.resolve())
            archive.extractall(unpacked)
        browser=next(unpacked.rglob('chrome.exe')).parent
        if not (browser/(PUBLIC_BROWSER_VERSION+'.manifest')).is_file():
            raise SystemExit('Unexpected public Chromium build.')
    elif not (browser/(CHROMIUM_VERSION+'.manifest')).is_file() or not (browser/'chrome.exe').is_file():
        raise SystemExit('Expected Chromium '+CHROMIUM_VERSION+' (Playwright revision '+CHROMIUM_REVISION+').')
    out=ROOT/'dist'/'PDFNoter';work=ROOT/'artifacts'/('pyinstaller-v'+VERSION.replace('.', ''))
    for target in (out, work):
        target.resolve().relative_to(ROOT.resolve())
    if not args.skip_build:
        compile_close_guard(force=True)
        from PIL import Image,ImageDraw
        icon=Image.new('RGBA',(256,256),(0,0,0,0));draw=ImageDraw.Draw(icon)
        draw.rounded_rectangle((4,4,252,252),radius=54,fill='#2a6454')
        draw.rounded_rectangle((63,44,191,216),radius=9,outline='#fffbed',width=13)
        for y,w in [(99,64),(135,64),(171,42)]:draw.line((94,y,94+w,y),fill='#fffbed',width=10)
        icon.save(ROOT/'packaging'/'PDFNoter.ico',sizes=[(16,16),(32,32),(48,48),(64,64),(128,128),(256,256)])
        subprocess.run([sys.executable,'-m','PyInstaller','--noconfirm','--clean','--distpath',str(ROOT/'dist'),
                        '--workpath',str(work),str(ROOT/'PDFNoter.spec')],cwd=str(ROOT),check=True)
    if not args.skip_build or not (out/READER_ENTRY).is_file():
        build_host(out/READER_ENTRY)
    # Web resources are unpacked data. Keep --skip-build source/documentation
    # refreshes consistent with the runtime that the manifest describes.
    shutil.copytree(str(ROOT/'web'),str(out/'_internal'/'web'),dirs_exist_ok=True)
    if args.public and ((out/'source').exists() or (out/'browser').exists()):
        raise SystemExit('Public build requires a fresh PyInstaller output.')
    shutil.copytree(str(browser),str(out/'browser'),dirs_exist_ok=True,ignore=shutil.ignore_patterns('*.log'))
    # Local Chromium tests can leave diagnostics next to chrome.exe. A data-only
    # refresh must also drop a log copied by an earlier build.
    for name in ('debug.log', 'chrome_debug.log'):
        stale = out/'browser'/name
        stale.resolve().relative_to(out.resolve())
        stale.unlink(missing_ok=True)
    from bundle_sync_git import stage_windows
    stage_windows(out/'_internal'/'git')
    licenses=out/'licenses';licenses.mkdir(parents=True,exist_ok=True)
    for name in locked:
        dist=metadata.distribution(name)
        for file in dist.files or []:
            if any(token in file.name.lower() for token in ['license','copying','notice']):
                path=Path(dist.locate_file(file))
                if path.is_file():copy_file(path,licenses/name/file.name)
    # The webencodings wheel omits LICENSE. Include the text from its v0.5.1 tag.
    copy_file(ROOT/"packaging"/"webencodings-LICENSE", licenses/"webencodings"/"LICENSE")
    for directory in [Path(sys.base_prefix),Path(sys.base_prefix)/'tcl'/'tcl8.6',Path(sys.base_prefix)/'tcl'/'tk8.6']:
        for name in ['LICENSE.txt','license.terms']:
            if (directory/name).exists():copy_file(directory/name,licenses/(directory.name+'-'+name))
    if args.public:
        credits=work/'public-credits.html'
        subprocess.run(['node',str(ROOT/'tools/browser_credits.cjs'),str(browser/'chrome.exe'),str(credits)],check=True)
        shutil.copytree(ROOT/'packaging/chromium-public-notices', licenses/'Chromium', dirs_exist_ok=True)
        for pattern in ('LICENSE*','COPYING*','AUTHORS*','ABOUT*'):
            for file in browser.glob(pattern):
                if file.is_file(): copy_file(file,licenses/'Chromium'/file.name)
    else:
        copy_file(browser/'ABOUT',licenses/'Chromium-ABOUT.txt')
        credits=ROOT/'packaging'/'chromium-credits.html'
    if not credits.exists():raise SystemExit('Generate packaging/chromium-credits.html from the locked browser chrome://credits first.')
    copy_file(credits,licenses/'Chromium-third-party-credits.html')
    for file in (ROOT/'web'/'vendor').rglob('*'):
        if file.is_file() and any(x in file.name.lower() for x in ['license','notice']):
            copy_file(file,licenses/'web-vendor'/file.relative_to(ROOT/'web'/'vendor'))
    if args.public:
        # Preserve private historical records in the source tree; public UI
        # assets use generic names for the two historical style-reference features.
        web=out/'_internal'/'web'
        hashes=public_catalog_hashes(ROOT)
        for path in [web/'version-history.js', *(web/'locales').glob('*.json')]:
            path.write_bytes(public_bytes('web/'+path.relative_to(web).as_posix(), path.read_bytes(), hashes))
        copy_file(ROOT/'LICENSE',licenses/'PDFNoter.txt')
        copy_file(ROOT/'packaging/public/SOURCE.md',licenses/'PDFNoter-source.md')
    else:
        source=out/'source';source.mkdir(exist_ok=True)
        sync_files = sorted(path.name for path in ROOT.glob('note_sync_*.py'))
        for name in SOURCE_FILES+sync_files+['agent_setup.py','release_updates.py','release_channel.py']:copy_file(ROOT/name,source/name)
        for name in ['web','tools','packaging','ocr_engine']:
            shutil.copytree(str(ROOT/name),str(source/name),dirs_exist_ok=True,ignore=shutil.ignore_patterns('__pycache__','*.pyc'))
        for name in ['REUSE.md','PORTABLE.md','VALIDATION.md','BOOKX_IMPORT.md','ZOOM_PERFORMANCE.md','AI_TRANSLATION.md','OCR.md','UI_LANGUAGES.md','NOTE_SYNC.md','SYNC_SERVER.md']:
            copy_file(ROOT/'docs'/name,source/'docs'/name)
        copy_file(ROOT/'requirements-build.lock',out/'requirements-build.lock')
    instructions = (
        f'页笺 PDF v{VERSION}\n'
        '\n'
        '双击 PDFNoter.exe，无需安装 Python、Node 或 Edge。\n'
        '请整体复制此目录，保留 browser 和 _internal。\n'
        '用户数据在 data；批注按 Ctrl+S 保存到 PDF 旁的 .notes.zip。\n'
        '翻译图标生成 Agent 提示词，译本存放在 PDF 旁的 .translations.db。接入 MCP 时选择 PDFNoterMCP.exe。\n'
        '从资源管理器打开 PDF 会进入对应文档标签；直接启动进入最近打开的 PDF。\n'
        '每个 Windows 用户使用一个桌面主窗口。其他浏览器可同时打开页笺，供 AI 或脚本自动化使用。\n'
        '复制资源管理器中的图片后，按 Ctrl+V 或在画布右击粘贴。带链接的 SVG 按静态图片显示。\n'
        'OCR 从应用菜单安装独立的离线组件，可保留原件并切换到识别版。\n'
        '版本与第三方许可证见 release-manifest.json 和 licenses。\n'
        '启动故障见 data/launcher.log、server-error.log。\n'
    )
    (out/'使用说明.txt').write_text(instructions,encoding='utf-8')
    if args.public:
        copy_file(ROOT/'packaging/public/README.md',out/'使用说明.txt')
    files={str(p.relative_to(out)).replace('\\','/'):digest(p) for p in out.rglob('*') if p.is_file() and p.name!='release-manifest.json'}
    forbidden=[name for name in files if name.startswith(('data/','artifacts/','node_modules/')) or name.endswith(('.pdf','.notes.zip','.translations.db','.translations.db-wal','.translations.db-shm'))]
    if forbidden:raise SystemExit('Private files in distribution: '+str(forbidden))
    manifest={'application':'PDF Noter','version':VERSION,'readerHandoff':1,'apiVersion':14,'sidecarVersion':18,'clipboardFilesVersion':1,'viewCanvasScaleRange':[.04,8],
       'translationDatabaseVersion':1,'translationLayoutVersion':3,'translationTransferVersion':1,'desktopInputVersion':1,'interactionDiagnosticsVersion':2,'optionalOcr':{'version':'1.0.0','manifestSHA256':(ROOT/'packaging/ocr-component.sha256').read_text().strip()},
       'mcp':{'executable':'PDFNoterMCP.exe','transport':'stdio','protocolVersion':'2025-11-25'},
      'platform':'Windows 10/11 x64','python':platform.python_version(),'dependencies':locked,
      'browser':{'version':CHROMIUM_VERSION,'revision':CHROMIUM_REVISION,'playwright':'1.64.1'},
      'nativeCloseGuard':{'compiler':'gcc '+GUARD_COMPILER_VERSION,'target':'x86_64-w64-mingw32','externalCrt':False},
      'builtAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'files':files}
    history = (out/'_internal/web/version-history.js').read_text(encoding='utf-8')
    manifest['publicSequence'], _ = public_numbers(history, VERSION)
    manifest.update(release_identity(history, VERSION))
    if args.public:
        if source_hash != fingerprint(sources(ROOT)):
            raise SystemExit('Public source changed during the build. Rebuild from one revision.')
        manifest['correspondingSourceSHA256'] = source_hash
        manifest['browser']={'distribution':'ungoogled-chromium','version':PUBLIC_BROWSER_VERSION,
                             'revision':PUBLIC_BROWSER_REVISION,'upstreamSHA256':PUBLIC_BROWSER_SHA256}
    (out/'release-manifest.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2),encoding='utf-8')
    if args.deploy:
        from stage_update import stage
        print("Queued for next start:", stage(out, ROOT))
    if not args.no_zip and not args.public:
        release=ROOT/'releases'/('PDFNoter-'+VERSION+'-win-x64.zip');release.parent.mkdir(exist_ok=True)
        with zipfile.ZipFile(str(release),'w',zipfile.ZIP_DEFLATED,compresslevel=6) as bundle:
            for path in out.rglob('*'):
                if path.is_file():bundle.write(str(path),'PDFNoter/'+str(path.relative_to(out)))
        print(str(release),digest(release))
    print(str(out/'PDFNoter.exe'))

if __name__=='__main__':main()
