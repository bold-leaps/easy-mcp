#!/usr/bin/env python3
import pathlib
import sys
import zipfile

EXPECTED = {
    'background.js', 'control-center.html', 'control-center.js', 'core.js',
    'icon.png', 'manifest.json', 'popup.html', 'popup.js', 'ui.css'
}

for raw in sys.argv[1:]:
    archive = pathlib.Path(raw)
    with zipfile.ZipFile(archive) as handle:
        names = set(handle.namelist())
        if names != EXPECTED:
            raise SystemExit(f'{archive}: unexpected archive file set')
        if handle.testzip() is not None:
            raise SystemExit(f'{archive}: CRC failure')
        for info in handle.infolist():
            if info.date_time < (1980, 1, 1, 0, 0, 0):
                raise SystemExit(f'{archive}: invalid DOS timestamp for {info.filename}')
            if pathlib.PurePosixPath(info.filename).is_absolute() or '..' in pathlib.PurePosixPath(info.filename).parts:
                raise SystemExit(f'{archive}: unsafe path {info.filename}')
    print(f'{archive}: independent ZIP validation passed')
