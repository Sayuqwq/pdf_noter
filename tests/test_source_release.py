from pathlib import Path
import tempfile
import unittest
import zipfile

from tools.source_release import ALLOWLIST, ROOT, fingerprint, sources, write_source_archive


class CorrespondingSourceTests(unittest.TestCase):
    def test_editor_and_release_source(self):
        source = dict(sources(ROOT))
        self.assertIn(b'GNU AFFERO GENERAL PUBLIC LICENSE', source['LICENSE'])
        for module in ('rich-text', 'table', 'markdown', 'editing', 'inline', 'document'):
            self.assertIn('web/note-editor/' + module + '.js', source)
        self.assertFalse(any('/vendor/leafnote/' in n or '/reader-markdown/' in n for n in source))
        runtime_web = set(p.relative_to(ROOT).as_posix() for p in (ROOT / 'web').rglob('*') if p.is_file())
        self.assertEqual({name for name in source if name.startswith('web/')}, runtime_web)
        for module in ('pdf_open.py', 'browser_frame_probe.py'):
            self.assertIn(module, source)
        self.assertEqual(source['README.md'], (ROOT / 'packaging/public/README.md').read_bytes())
        self.assertNotIn(b'confidential', source['web/version-history.js'])

    def test_snapshot_matches_built_web_and_rejects_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            allow = root / ALLOWLIST
            allow.parent.mkdir(parents=True)
            allow.write_text("web/example.js\n", encoding='utf-8')
            file = root / 'web/example.js'
            file.parent.mkdir()
            file.write_bytes(b'const example = 1;\n')
            release = root / 'dist'
            runtime = release / '_internal' / file.relative_to(root)
            runtime.parent.mkdir(parents=True)
            runtime.write_bytes(file.read_bytes())
            expected = fingerprint(sources(root))
            archive = write_source_archive(root, release, root, '1.0.0', expected)
            with zipfile.ZipFile(archive) as z:
                self.assertEqual(z.read('PDFNoter-1.0.0/web/example.js'), file.read_bytes())
            runtime.write_bytes(b'other runtime')
            with self.assertRaisesRegex(ValueError, 'resources'):
                write_source_archive(root, release, root, '1.0.0', expected)
            file.write_bytes(b'other source')
            with self.assertRaisesRegex(ValueError, 'differs'):
                write_source_archive(root, release, root, '1.0.0', expected)
            for name in ('../outside.js', 'data/library.json', 'private.notes.zip', 'web/private.key'):
                allow.write_text(name + '\n', encoding='utf-8')
                with self.assertRaises(ValueError):
                    list(sources(root))
