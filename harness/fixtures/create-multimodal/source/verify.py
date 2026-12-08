"""Check the checked-in inputs without making provider calls."""
import hashlib
import json
import os
import subprocess
from pathlib import Path
from PIL import Image

root = Path(__file__).resolve().parents[1]
cases = json.loads((root / 'cases.json').read_text(encoding='utf8'))
assert len({row['id'] for row in cases}) == len(cases) == 8
assert {row['game'] for row in cases} == {'rail', 'moto', 'courier'}
inputs = set()
for row in cases:
    paths = [row['prompt'], *(item['file'] for item in row['attachments'])]
    assert len(paths) == len(set(paths))
    for relative in paths:
        path = (root / relative).resolve()
        assert path.is_relative_to(root) and path.is_file() and path.stat().st_size
        inputs.add(path)
    print(row['id'], len(paths) - 1, 'attachments')
rules = json.loads((root / '02-file/rail-rules.json').read_text(encoding='utf8'))
coin = rules['rewards']['paw_coin']
assert coin['score'] * coin['streakLength'] + coin['streakBonus'] == rules['example']['score'] == 48
inputs.add(root / 'expected/replaced-runner.mp4')
clips = []
for path in sorted(inputs):
    size = path.stat().st_size
    print(path.relative_to(root).as_posix(), size, hashlib.sha256(path.read_bytes()).hexdigest())
    if path.suffix == '.png':
        with Image.open(path) as im:
            im.load()
            assert im.format == 'PNG' and size <= 5 * 1024**2
            assert im.width >= 200 and im.height >= 180
            if path.stem not in {'mountain','prairie'}:
                assert im.convert('RGBA').getchannel('A').getextrema() == (0, 255)
    if path.suffix == '.mp4':
        cmd = [os.environ.get('FFMPEG','ffmpeg'), '-v','error','-xerror','-i',str(path),
               '-map','0:v:0','-an','-f','framemd5','-']
        result = subprocess.run(cmd, check=True, capture_output=True, text=True)
        frames = [line.split(',')[-1].strip() for line in result.stdout.splitlines() if not line.startswith('#')]
        assert '#dimensions 0: 640x360' in result.stdout and '#tb 0: 1/20' in result.stdout
        assert len(frames) == 200 and len(set(frames)) > 190
        clips.append(frames)
        print('ffmpeg full decode: 200 frames, 640x360, 20 fps, exit 0')
assert len(clips) == 2 and all(a != b for a, b in zip(*clips))
print('PASS: eight cases, three games, both clips decode and every corresponding frame differs')
