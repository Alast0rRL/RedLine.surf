"""Картинка шестиугольника (PNG, тёмная тема) для /hex.

Рисуется matplotlib без pyplot (объект Figure + бэкенд Agg): так не нужен экран на сервере и
нет общего глобального состояния pyplot — функцию можно вызывать из потока (asyncio.to_thread).

Вид — как на карточках «Шестиугольник Биомашины»: чёрный фон, серая шестиугольная сетка,
красный акцент. Ось без данных — серая подпись «нет данных», и в фигуру она не входит
(фигура строится только по осям с данными — иначе пустая ось выглядела бы как 0).
"""
from __future__ import annotations

import io
import math

from redhead.hex.score import HexReport

# matplotlib импортируется внутри render_png, а не здесь: если на сервере его ещё нет (новая
# зависимость, установщик не запускали), бот всё равно запускается, а /hex отвечает текстом.

BG = "#050506"         # фон
GRID = "#3a3a40"       # сетка и спицы
TEXT = "#f2f2f2"       # подписи осей
MUTED = "#6e6e76"      # «нет данных», подзаголовок
ACCENT = "#e3123f"     # фигура и баллы (красный с карточек)
LEVELS = (25, 50, 75, 100)  # кольца сетки


def _point(index: int, value: float, count: int) -> tuple[float, float]:
    """Точка на оси index (0 — сверху, дальше по часовой стрелке) на расстоянии value/100."""
    angle = math.pi / 2 - 2 * math.pi * index / count
    r = value / 100
    return r * math.cos(angle), r * math.sin(angle)


def render_png(report: HexReport) -> bytes:
    """PNG шестиугольника 1080×1200 точек (квадрат для Telegram и место под заголовок).
    Нет matplotlib — ImportError (обрабатывает /hex)."""
    from matplotlib.backends.backend_agg import FigureCanvasAgg
    from matplotlib.figure import Figure
    from matplotlib.patches import Polygon

    fig = Figure(figsize=(9, 10), dpi=120, facecolor=BG)
    FigureCanvasAgg(fig)
    ax = fig.add_axes((0.02, 0.02, 0.96, 0.84))
    ax.set_facecolor(BG)
    ax.set_xlim(-1.6, 1.6)
    ax.set_ylim(-1.5, 1.5)
    ax.set_aspect("equal")
    ax.axis("off")
    n = len(report.axes)

    # Сетка: шестиугольные кольца и спицы
    for level in LEVELS:
        ring = [_point(i, level, n) for i in range(n)]
        ax.add_patch(Polygon(ring, closed=True, fill=False, edgecolor=GRID,
                             linewidth=1.6 if level == 100 else 0.8))
    for i in range(n):
        x, y = _point(i, 100, n)
        ax.plot([0, x], [0, y], color=GRID, linewidth=0.8)

    # Фигура — только по осям с данными (порядок по кругу сохраняется)
    known = [(i, a.score) for i, a in enumerate(report.axes) if a.score is not None]
    pts = [_point(i, max(s, 3), n) for i, s in known]  # 3 — чтобы точка с нулём не пряталась в центре
    if len(pts) >= 3:
        ax.add_patch(Polygon(pts, closed=True, facecolor=ACCENT, alpha=0.28, edgecolor="none"))
        ax.add_patch(Polygon(pts, closed=True, fill=False, edgecolor=ACCENT, linewidth=2.2))
    elif len(pts) == 2:
        ax.plot([p[0] for p in pts], [p[1] for p in pts], color=ACCENT, linewidth=2.2)
    for x, y in pts:
        ax.plot(x, y, "o", color=ACCENT, markersize=9, markeredgecolor=TEXT, markeredgewidth=1.2)

    # Подписи осей: название и балл (или «нет данных»)
    for i, axis in enumerate(report.axes):
        x, y = _point(i, 122, n)
        ha = "center" if abs(x) < 0.1 else ("left" if x > 0 else "right")
        va = "bottom" if y > 0.5 else ("top" if y < -0.5 else "center")
        # Название из двух слов — в две строки, как на карточках («ВРЕДНЫЕ / ПРИВЫЧКИ»)
        label = axis.label.upper().replace(" ", "\n", 1)
        blank = "\n".join(" " for _ in label.split("\n"))  # столько же «пустых» строк
        if axis.score is None:
            ax.text(x, y, f"{label}\nнет данных", ha=ha, va=va, color=MUTED, fontsize=13,
                    fontweight="bold", linespacing=1.4)
        else:
            # Строки разными цветами: два текста одинаковой высоты; в первом последняя строка
            # «пустая» (пробел), во втором пустые — строки названия. Название белым, балл красным.
            ax.text(x, y, f"{label}\n ", ha=ha, va=va, color=TEXT, fontsize=13,
                    fontweight="bold", linespacing=1.4)
            ax.text(x, y, f"{blank}\n{axis.score}", ha=ha, va=va, color=ACCENT, fontsize=13,
                    fontweight="bold", linespacing=1.4)

    fig.text(0.5, 0.95, "ШЕСТИУГОЛЬНИК ЗДОРОВЬЯ", ha="center", va="center", color=TEXT,
             fontsize=24, fontweight="bold")
    fig.text(0.5, 0.905, f"{report.start:%d.%m} – {report.end:%d.%m.%Y} · баллы 0–100",
             ha="center", va="center", color=MUTED, fontsize=13)

    buf = io.BytesIO()
    fig.savefig(buf, format="png", facecolor=BG)
    return buf.getvalue()
