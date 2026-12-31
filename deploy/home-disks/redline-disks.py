#!/usr/bin/env python3
# Состояние дисков домашнего сервера для мониторинга Redline Home.
# Запускает redline-disks.timer (root): smartctl по каждому диску + место по разделам,
# пишет /var/lib/redline-stats/disks.json (Home читает его только на чтение).
# В списке только диски, которые сейчас стоят в машине: вынутый диск просто пропадает, аварией не считается.
import json, os, subprocess, tempfile, time

OUT = os.environ.get('DISKS_OUT', '/var/lib/redline-stats/disks.json')
TEST = '/var/lib/redline-stats/disks-test.json'  # итоги еженедельной проверки (redline-disks-test.py)


def written_bytes(a, sm):
    nv = sm.get('nvme_smart_health_information_log')
    if nv and nv.get('data_units_written') is not None:
        return int(nv['data_units_written']) * 512000
    for i in (241, 225, 246):
        x = a.get(i)
        if not x:
            continue
        name, v = x.get('name', ''), (x.get('raw') or {}).get('value')
        if not isinstance(v, int):
            continue
        if '32MiB' in name:
            return v * 32 * 2**20
        if 'GiB' in name:
            return v * 2**30
        if 'LBA' in name:
            return v * 512
    return None


def verdict(d):
    # Вывод по диску: (уровень, причина). Уровни: ok — здоров, watch — следить, bad — менять.
    bad, watch = [], []
    if d['passed'] is False:
        bad.append('SMART сообщает о неисправности')
    if d['pending'] or d['uncorrect']:
        bad.append('есть нечитаемые сектора — данные могут теряться')
    if d['selftest'] and d['selftest'].get('passed') is False:
        bad.append('самопроверка SMART не пройдена')
    if d['life'] is not None and d['life'] < 10:
        bad.append('ресурс записи исчерпан (%d%%)' % d['life'])
    if d['reallocated'] > 50:
        bad.append('много переназначенных секторов (%d)' % d['reallocated'])
    elif d['reallocated'] > 0:
        watch.append('есть переназначенные сектора (%d)' % d['reallocated'])
    if d['life'] is not None and 10 <= d['life'] < 30:
        watch.append('ресурс записи заканчивается (%d%%)' % d['life'])
    if d['crc'] > 0:
        watch.append('были ошибки связи с платой (%d) — кабель или разъём' % d['crc'])
    if d['temp'] is not None and d['temp'] >= 60:
        watch.append('горячий: %d°' % d['temp'])
    if bad:
        return 'bad', '; '.join(bad + watch)
    if watch:
        return 'watch', '; '.join(watch)
    return 'ok', 'ошибок нет, ресурс в норме'


def run_json(cmd):
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    try:
        return json.loads(p.stdout)
    except ValueError:
        return {}


def attrs(sm):
    table = (sm.get('ata_smart_attributes') or {}).get('table') or []
    return {a.get('id'): a for a in table}


def life_left(sm, a):
    nv = sm.get('nvme_smart_health_information_log')
    if nv and nv.get('percentage_used') is not None:
        return max(0, 100 - int(nv['percentage_used']))
    if 231 in a:  # Kingston и многие другие: SSD_Life_Left
        raw = (a[231].get('raw') or {}).get('value')
        return int(raw) if isinstance(raw, int) and 0 <= raw <= 100 else a[231].get('value')
    for i in (233, 169, 177, 202):  # Intel Media_Wearout_Indicator, Wear_Leveling_Count и т.п.
        if i in a:
            return a[i].get('value')
    return None


def raw(a, i):
    v = ((a.get(i) or {}).get('raw') or {}).get('value')
    return int(v) if isinstance(v, int) else 0


def mounts(dev):
    # место по смонтированным разделам диска (без /boot/efi)
    tree = run_json(['lsblk', '-J', '-b', '-o', 'NAME,MOUNTPOINTS,FSUSED,FSSIZE', '/dev/' + dev])
    out = []
    for d in tree.get('blockdevices', []):
        for part in [d] + (d.get('children') or []):
            mps = [m for m in (part.get('mountpoints') or []) if m and m != '/boot/efi' and not m.startswith('/snap')]
            if not mps or not part.get('fssize'):
                continue
            out.append({'mount': sorted(mps, key=len)[0], 'size': int(part['fssize']), 'used': int(part.get('fsused') or 0)})
    return out


def main():
    disks = []
    try:
        tests = json.load(open(TEST))
    except Exception:
        tests = {}
    for d in run_json(['lsblk', '-J', '-d', '-b', '-o', 'NAME,TYPE,SIZE,MODEL,ROTA,TRAN']).get('blockdevices', []):
        if d.get('type') != 'disk' or d['name'].startswith(('loop', 'zram', 'sr')):
            continue
        sm = run_json(['smartctl', '-j', '-a', '/dev/' + d['name']])
        a = attrs(sm)
        temp = (sm.get('temperature') or {}).get('current')
        passed = (sm.get('smart_status') or {}).get('passed')
        nv = sm.get('nvme_smart_health_information_log') or {}
        parts = mounts(d['name'])
        st = (sm.get('ata_smart_data') or {}).get('self_test', {}).get('status') or {}
        t = tests.get(d['name'], {})
        selftest = None
        if st.get('string') and t.get('selftest_started'):
            # смарт помнит только итог последней проверки; дату берём из нашего запуска
            selftest = {'passed': st.get('passed'), 'text': st['string'], 'at': t['selftest_started']}
        disk = {
            'dev': d['name'],
            'model': (sm.get('model_name') or d.get('model') or d['name']).strip(),
            'size': int(d.get('size') or 0),
            'ssd': not d.get('rota'),
            'passed': passed,
            'life': life_left(sm, a),
            'temp': temp,
            'hours': (sm.get('power_on_time') or {}).get('hours'),
            'written': written_bytes(a, sm),
            'reallocated': raw(a, 5) + raw(a, 196),
            'pending': raw(a, 197),
            'uncorrect': raw(a, 187) + raw(a, 198) + int(nv.get('media_errors') or 0),
            'crc': raw(a, 199),
            'selftest': selftest,
            'bench': {k: t.get(k) for k in ('tested_at', 'read_mbs', 'write_mbs', 'write_skip') if t.get(k) is not None} or None,
            'parts': parts,
        }
        disk['verdict'], disk['reason'] = verdict(disk)
        disks.append(disk)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(OUT), prefix='.disks.')
    with os.fdopen(fd, 'w') as f:
        json.dump({'disks': disks}, f, ensure_ascii=False)
    os.chmod(tmp, 0o644)
    os.replace(tmp, OUT)


if __name__ == '__main__':
    main()
