#!/usr/bin/env python3
# Потребление домашнего сервера для Redline Home (redline-energy.timer, root, раз в минуту).
# Розетка «Сервер» мощность не сообщает, поэтому это ОЦЕНКА:
#   процессор — точно, по счётчику энергии Intel RAPL (package-0) за 10 с;
#   видеокарта — точно, по nvidia-smi (power.draw);
#   остальное — постоянная прикидка: плата и чипсет ~15 Вт, 4 планки памяти ~3 Вт каждая, SSD ~1 Вт, вентиляторы ~4 Вт;
#   всё это делится на КПД блока питания (~85%), получаем мощность «из розетки».
# Итог и расход за сегодня — /var/lib/redline-stats/energy.json.
import json, os, subprocess, time

RAPL = '/sys/class/powercap/intel-rapl:0'
OUT = os.environ.get('ENERGY_OUT', '/var/lib/redline-stats/energy.json')
STATE = '/var/lib/redline-energy-state.json'
REST_W = 15 + 4 * 3 + 2 * 1 + 4
PSU_EFF = 0.85
SAMPLE = 10


def read_int(p):
    with open(p) as f:
        return int(f.read().strip())


def cpu_watts():
    try:
        e0, t0 = read_int(RAPL + '/energy_uj'), time.monotonic()
        time.sleep(SAMPLE)
        e1, t1 = read_int(RAPL + '/energy_uj'), time.monotonic()
        if e1 < e0:
            e1 += read_int(RAPL + '/max_energy_range_uj')
        return (e1 - e0) / 1e6 / (t1 - t0)
    except OSError:
        return None


def gpu_watts():
    try:
        p = subprocess.run(['nvidia-smi', '--query-gpu=power.draw', '--format=csv,noheader,nounits'],
                           capture_output=True, text=True, timeout=15)
        return sum(float(x) for x in p.stdout.split() if x.replace('.', '', 1).isdigit())
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def main():
    cpu, gpu = cpu_watts(), gpu_watts()
    dc = (cpu or 0) + (gpu or 0) + REST_W
    watts = dc / PSU_EFF
    now = time.time()
    day = time.strftime('%Y-%m-%d')
    try:
        st = json.load(open(STATE))
    except Exception:
        st = {}
    wh = st.get('wh', 0.0) if st.get('day') == day else 0.0
    last = st.get('at')
    # копим энергию за сегодня; если таймер долго не работал (сервер был выключен) — разрыв не считаем
    if last and 0 < now - last < 600 and st.get('day') == day:
        wh += (st.get('w', watts) + watts) / 2 * (now - last) / 3600
    json.dump({'day': day, 'wh': wh, 'at': now, 'w': watts}, open(STATE + '.tmp', 'w'))
    os.replace(STATE + '.tmp', STATE)
    out = {
        'estimate': True,
        'w': round(watts), 'cpu_w': None if cpu is None else round(cpu, 1), 'gpu_w': None if gpu is None else round(gpu, 1),
        'rest_w': REST_W, 'psu_eff': PSU_EFF,
        'today_kwh': round(wh / 1000, 2), 'day_kwh_at_now': round(watts * 24 / 1000, 2),
    }
    with open(OUT + '.tmp', 'w') as f:
        json.dump(out, f)
    os.chmod(OUT + '.tmp', 0o644)
    os.replace(OUT + '.tmp', OUT)


if __name__ == '__main__':
    main()
