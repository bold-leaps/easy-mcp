#!/usr/bin/env python3
import pathlib
import sys
import zipfile
import hashlib
import json

EXPECTED = {
    'background.js', 'control-center.html', 'control-center.js', 'core.js',
    'icon.png', 'manifest.json', 'popup.html', 'popup.js', 'ui.css'
}

for raw in sys.argv[1:]:
    archive = pathlib.Path(raw)
    with zipfile.ZipFile(archive) as handle:
        infos = handle.infolist()
        names = [info.filename for info in infos]
        if len(names) != len(set(names)) or set(names) != EXPECTED:
            raise SystemExit(f'{archive}: unexpected archive file set')
        if handle.testzip() is not None:
            raise SystemExit(f'{archive}: CRC failure')
        for info in handle.infolist():
            if info.date_time < (1980, 1, 1, 0, 0, 0):
                raise SystemExit(f'{archive}: invalid DOS timestamp for {info.filename}')
            if pathlib.PurePosixPath(info.filename).is_absolute() or '..' in pathlib.PurePosixPath(info.filename).parts:
                raise SystemExit(f'{archive}: unsafe path {info.filename}')
            data = handle.read(info)
            if any(marker in data for marker in (b'BEGIN PRIVATE KEY', b'gho_', b'EASY_MCP_TOKEN', b'/root/', b'/home/')):
                raise SystemExit(f'{archive}: sensitive marker in {info.filename}')
        manifest = json.loads(handle.read('manifest.json'))
        browser = 'Chrome MV3' if 'chrome' in archive.name else 'Firefox'
        expected_background = {'service_worker': 'background.js'} if browser.startswith('Chrome') else {'scripts': ['core.js', 'background.js']}
        if manifest.get('manifest_version') != 3 or manifest.get('version') != '0.1.3' or browser not in manifest.get('name', '') or manifest.get('background') != expected_background:
            raise SystemExit(f'{archive}: manifest identity/version mismatch')
    print(f'{hashlib.sha256(archive.read_bytes()).hexdigest()}  {archive}: independent ZIP validation passed')
