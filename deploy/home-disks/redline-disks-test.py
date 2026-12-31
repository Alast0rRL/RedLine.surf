#!/usr/bin/env python3
# Раз в неделю (redline-disks-test.timer, root): короткая самопроверка SMART и замер скорости дисков хоума.
# Чтение: 1 ГиБ с самого диска только на чтение (без кэша) — ресурс не тратит, проверяются все диски.
# Запись: временный файл 256 МиБ в /var/tmp (только диск с системой), сразу удаляется; изношенные диски (ресурс < 30%)
# и диски без разделов на запись не проверяются. Итог — /var/lib/redline-stats/disks-test.json.
import json, os, re, subprocess, tempfile, time

OUT = os.environ.get('DISKS_TEST_OUT', '/var/lib/redline-stats/disks-test.json')
COLLECT = '/var/lib/redline-stats/disks.json'


def dd(args):
    p = subprocess.run(['dd'] + args, capture_output=True, text=True, timeout=600)
    m = re.search(r'(\d+) bytes .* copied, ([\d.,]+) s', p.stderr)
    if not m:
        return None
    sec = float(m.group(2).replace(',', '.'))
    return round(int(m.group(1)) / sec / 1e6) if sec > 0 else None


def read_speed(dev, size=2**30, chunk=4 * 2**20):
    # Чтение с самого диска только на чтение: сбрасываем кэш этого устройства и читаем 1 ГиБ из середины
    fd = os.open('/dev/' + dev, os.O_RDONLY)
    try:
        total = os.lseek(fd, 0, os.SEEK_END)
        start = (total // 2) // chunk * chunk
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
        os.lseek(fd, start, os.SEEK_SET)
        t0, done = time.monotonic(), 0
        while done < size:
            b = os.read(fd, chunk)
            if not b:
                break
            done += len(b)
        sec = time.monotonic() - t0
        os.posix_fadvise(fd, start, done, os.POSIX_FADV_DONTNEED)
        return round(done / sec / 1e6) if sec > 0 and done else None
    finally:
        os.close(fd)


def main():
    try:
        info = {d['dev']: d for d in json.load(open(COLLECT))['disks']}
    except Exception:
        info = {}
    tree = json.loads(subprocess.run(['lsblk', '-J', '-d', '-o', 'NAME,TYPE'], capture_output=True, text=True).stdout)
    devs = [d['name'] for d in tree['blockdevices'] if d['type'] == 'disk' and not d['name'].startswith(('loop', 'zram', 'sr'))]
    now = int(time.time())
    res = {}
    for dev in devs:
        r = {'tested_at': now}
        subprocess.run(['smartctl', '-t', 'short', '/dev/' + dev], capture_output=True, timeout=60)
        r['selftest_started'] = now
        r['read_mbs'] = read_speed(dev)
        d = info.get(dev, {})
        root = any(p.get('mount') == '/' for p in d.get('parts', []))
        worn = d.get('life') is not None and d['life'] < 30
        if root and not worn:
            fd, tmp = tempfile.mkstemp(dir='/var/tmp', prefix='redline-disk-test.')
            os.close(fd)
            try:
                r['write_mbs'] = dd(['if=/dev/zero', 'of=' + tmp, 'bs=1M', 'count=256', 'oflag=direct', 'conv=fdatasync'])
            finally:
                os.unlink(tmp)
        else:
            r['write_skip'] = 'изношен' if worn else 'не используется'
        res[dev] = r
    with open(OUT + '.tmp', 'w') as f:
        json.dump(res, f)
    os.chmod(OUT + '.tmp', 0o644)
    os.replace(OUT + '.tmp', OUT)


if __name__ == '__main__':
    main()
