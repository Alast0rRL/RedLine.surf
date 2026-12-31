#!/usr/bin/env python3
# Состояние дисков домашнего сервера для мониторинга Redline Home.
# Запускает redline-disks.timer (root): smartctl по каждому диску + место по разделам,
# пишет /var/lib/redline-stats/disks.json (Home читает его только на чтение).
# В списке только диски, которые сейчас стоят в машине: вынутый диск просто пропадает, аварией не считается.
import json, os, subprocess, tempfile

OUT = os.environ.get('DISKS_OUT', '/var/lib/redline-stats/disks.json')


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
    for d in run_json(['lsblk', '-J', '-d', '-b', '-o', 'NAME,TYPE,SIZE,MODEL,ROTA,TRAN']).get('blockdevices', []):
        if d.get('type') != 'disk' or d['name'].startswith(('loop', 'zram', 'sr')):
            continue
        sm = run_json(['smartctl', '-j', '-a', '/dev/' + d['name']])
        a = attrs(sm)
        temp = (sm.get('temperature') or {}).get('current')
        passed = (sm.get('smart_status') or {}).get('passed')
        errors = raw(a, 5) + raw(a, 187) + raw(a, 197) + raw(a, 198)
        nv = sm.get('nvme_smart_health_information_log') or {}
        errors += int(nv.get('media_errors') or 0)
        parts = mounts(d['name'])
        disks.append({
            'dev': d['name'],
            'model': (sm.get('model_name') or d.get('model') or d['name']).strip(),
            'size': int(d.get('size') or 0),
            'ssd': not d.get('rota'),
            'passed': passed,
            'life': life_left(sm, a),
            'temp': temp,
            'hours': (sm.get('power_on_time') or {}).get('hours'),
            'errors': errors,
            'crc': raw(a, 199),
            'parts': parts,
        })
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(OUT), prefix='.disks.')
    with os.fdopen(fd, 'w') as f:
        json.dump({'disks': disks}, f, ensure_ascii=False)
    os.chmod(tmp, 0o644)
    os.replace(tmp, OUT)


if __name__ == '__main__':
    main()
