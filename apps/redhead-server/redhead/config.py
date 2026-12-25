"""Конфигурация из .env.

Здесь только то, что задаётся при установке (секреты, пути, адреса).
Всё, что владелец меняет на ходу (часовой пояс и т. п.), хранится в таблице settings.
"""
from __future__ import annotations

from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# Листы таблицы, куда Mari v2 не пишет никогда (SPEC 9): их ведут add_food.py / Big Pickle и владелец
FORBIDDEN_SHEETS = frozenset({"дневник", "итоги по дням", "открытые задачи"})


def _private_or_https(url: str) -> bool:
    """Адрес модели безопасен для открытого http: этот же сервер, локальная сеть или Tailscale
    (100.64.0.0/10 — диапазон адресов Tailscale). Иначе нужен https."""
    import ipaddress
    from urllib.parse import urlparse

    parsed = urlparse(url)
    if parsed.scheme == "https":
        return True
    host = parsed.hostname or ""
    if host == "localhost":
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return ip.is_loopback or ip.is_private or ip in ipaddress.ip_network("100.64.0.0/10")


class Config(BaseSettings):
    """Настройки сервера. Секреты хранятся как SecretStr, чтобы не попасть в лог при печати."""

    # env_ignore_empty: пустая строка «KEY=» в .env означает «по умолчанию», а не ошибку
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore",
                                      env_ignore_empty=True)

    # Telegram ID владельца в учёте еды (поле food_meals.chat_id); сеть не используется.
    owner_chat_id: int = 1
    delivery_token: SecretStr = SecretStr("")
    api_host: str = "127.0.0.1"
    api_port: int = 8765
    # Максимальный пульс владельца (220 - возраст): от него считаются зоны кардио по данным часов (POST /health)
    hex_hr_max: int = 190
    data_dir: Path = Path("./data")
    default_tz: str = "Asia/Yekaterinburg"
    obsidian_inbox_rel: str = "0. Inbox/Telegram"
    log_level: str = "INFO"
    # Куда класть ежедневные копии БД. Лучше второй диск. Пусто: DATA_DIR/backups
    backup_dir: Path | None = None
    # Мониторинг redline (SPEC 0.35): раз в минуту проверять сайты, VPN и сертификаты и писать владельцу.
    # Только на домашнем сервере: на ноутбуке и в тестах выключен
    monitor_enabled: bool = False

    # --- Redline (SPEC 0.36): второй канал «Мари» в чате Redline (Matrix) ---
    # Адрес Matrix homeserver (Continuwuity) для проверки токена владельца (whoami). Пусто — канал выключен.
    redline_homeserver_url: str = ""          # например http://127.0.0.1:8008
    # MXID владельца в Redline: только этот пользователь допущен к разделу «Мари»
    redline_owner_mxid: str = ""              # например @maksim:redline.surf
    # Имя заголовка, в котором прокси (Caddy forward_auth) передаёт пользователя Redline ID, например Remote-User.
    # Пусто — функция выключена, API принимает только Matrix-токен.
    redline_proxy_user_header: str = ""
    # Push gateway Redline (/_matrix/push/v1/notify) для уведомлений. Пусто — push выключен.
    redline_push_url: str = ""                # например http://127.0.0.1:8092/_matrix/push/v1/notify
    # MXID бота Мари в Redline (уходит в поле sender push-уведомления)
    redline_bot_mxid: str = "@mari:redline.surf"
    # Подтверждение входа в Redline ID кнопками в RedHead: адрес сервера авторизации и общий токен.
    # Пустой токен — функция выключена, маршрут /api/v1/idp/confirm не регистрируется.
    redline_id_url: str = "http://127.0.0.1:9092"
    redline_id_hook_token: SecretStr = SecretStr("")

    # --- Модель (SPEC 5.3): OpenAI-совместимый сервер — Ollama или FreeToken ---
    # Адрес вместе с /v1, например http://127.0.0.1:11434/v1 (Ollama). Пусто — модель выключена:
    # еда считается по базе, неизвестное ждёт «досчитать позже».
    llm_base_url: str = ""
    llm_api_key: SecretStr = SecretStr("")
    llm_text_model: str = ""
    llm_vision_model: str = ""   # этап 4 (фото еды)
    llm_timeout_sec: float = 60
    # Управление «размышлением» думающих моделей (поле reasoning_effort, docs.ollama.com/api/openai-compatibility).
    # Пусто — не передаётся; «none» — без размышлений (быстрее). Выбор — на тесте моделей (этап 4).
    llm_reasoning_effort: str = ""

    # --- Модель через OpenCode (решение 09.11.2026, SPEC 5.3) ---
    # Если задан OPENCODE_URL, текст (разбор еды, оценка продуктов) идёт через `opencode serve`
    # на этом сервере (deploy/mari-opencode.service), а не через LLM_BASE_URL. Фото тарелки —
    # по-прежнему LLM_BASE_URL + LLM_VISION_MODEL.
    opencode_url: str = ""                    # например http://127.0.0.1:4096
    opencode_model: str = "opencode/big-pickle"  # поставщик/модель, как в `opencode models`
    opencode_password: SecretStr = SecretStr("")  # пароль службы (OPENCODE_SERVER_PASSWORD)

    # --- Поиск КБЖУ в интернете (Tavily Search API) ---
    # Пусто — шаг поиска пропускается: неизвестные продукты оценивает только модель.
    # Ключ бесплатного плана (1000 кредитов/мес) — https://app.tavily.com
    tavily_api_key: SecretStr = SecretStr("")

    # --- Google Таблица (SPEC 9): зеркало еды ---
    # Ключ сервисного аккаунта (JSON) вне репозитория, права 600. Пусто — выгрузка выключена.
    google_sa_key_path: Path | None = None
    google_sheet_id: str = ""
    # Лист, в который пишет Mari v2. Только свой лист: в «Дневник», «Итоги по дням»,
    # «Открытые задачи» бот не пишет никогда (SPEC 9, CLAUDE.md)
    google_sheet_name: str = "Дневник_v2"
    # OAuth-токен пользователя для чтения личных задач Google Tasks (authorized_user JSON).
    # Пусто — в утреннем сообщении будет «Задачи: нет доступа к Google Tasks».
    # Файл выдаёт tools/google_tasks_auth.py, хранить вне репозитория, права 600.
    google_tasks_token_path: Path | None = None

    @field_validator("default_tz")
    @classmethod
    def _check_tz(cls, value: str) -> str:
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError) as exc:
            raise ValueError(f"Неизвестный часовой пояс: {value}") from exc
        return value

    @field_validator("obsidian_inbox_rel")
    @classmethod
    def _norm_rel(cls, value: str) -> str:
        # В ссылках Obsidian всегда прямой слэш и без слэшей по краям
        return value.replace("\\", "/").strip("/")

    @field_validator("google_sheet_name")
    @classmethod
    def _own_sheet_only(cls, value: str) -> str:
        if value.strip().casefold() in FORBIDDEN_SHEETS:
            raise ValueError(f"Лист «{value}» принадлежит другим инструментам — Mari v2 в него не пишет")
        return value.strip()

    @property
    def sheets_enabled(self) -> bool:
        """Выгрузка в таблицу настроена полностью: ключ есть на диске, ID таблицы задан.
        Настройки модели на неё не влияют."""
        return bool(self.google_sa_key_path and self.google_sheet_id and self.google_sa_key_path.is_file())

    @property
    def redline_enabled(self) -> bool:
        """Канал Redline включён, если заданы и homeserver, и MXID владельца (оба нужны для whoami)."""
        return bool(self.redline_homeserver_url.strip() and self.redline_owner_mxid.strip())

    @property
    def redline_id_enabled(self) -> bool:
        """Подтверждение входа включено, только когда задан общий с Redline ID токен."""
        return bool(self.redline_id_hook_token.get_secret_value())

    @property
    def db_path(self) -> Path:
        return self.data_dir / "redhead.db"

    @property
    def media_dir(self) -> Path:
        return self.data_dir / "media"

    @property
    def tickets_dir(self) -> Path:
        """PDF-билеты поездок: рядом с media, очистка медиа их не трогает."""
        return self.data_dir / "tickets"

    @property
    def backups_path(self) -> Path:
        return self.backup_dir or self.data_dir / "backups"

    def problems(self) -> list[str]:
        """Список проблем конфигурации, из-за которых сервер не сможет работать (для check-config)."""
        out: list[str] = []
        if len(self.delivery_token.get_secret_value()) < 24:
            out.append("DELIVERY_TOKEN пустой или короче 24 символов")
        if self.api_host in ("0.0.0.0", "::"):
            out.append("API_HOST слушает все интерфейсы — укажите 127.0.0.1 или IP в Tailscale")
        return out

    def warnings(self) -> list[str]:
        """Проблемы, с которыми бот работает, но без части функций (модель, таблица).
        Не мешают запуску: пересылка в Obsidian и учёт по базе продуктов работают и так."""
        out: list[str] = []
        if self.google_sa_key_path and not self.google_sa_key_path.is_file():
            out.append(f"GOOGLE_SA_KEY_PATH: файл не найден ({self.google_sa_key_path})")
        if bool(self.google_sa_key_path) != bool(self.google_sheet_id):
            out.append("Для выгрузки в таблицу нужны оба параметра: GOOGLE_SA_KEY_PATH и GOOGLE_SHEET_ID")
        if self.google_tasks_token_path and not self.google_tasks_token_path.is_file():
            out.append(f"GOOGLE_TASKS_TOKEN_PATH: файл не найден ({self.google_tasks_token_path})")
        # С OpenCode LLM_BASE_URL может быть задан только для фото (LLM_VISION_MODEL) — это нормально
        if self.llm_text_model and not self.llm_base_url:
            out.append("LLM_TEXT_MODEL задан без LLM_BASE_URL")
        if self.llm_base_url and not (self.llm_text_model or self.llm_vision_model):
            out.append("LLM_BASE_URL задан, но нет ни LLM_TEXT_MODEL, ни LLM_VISION_MODEL")
        if self.llm_base_url and not _private_or_https(self.llm_base_url):
            out.append("LLM_BASE_URL — внешний адрес без https: текст о еде и ключ пойдут по сети открыто")
        if self.opencode_url:
            if not _private_or_https(self.opencode_url):
                out.append("OPENCODE_URL — внешний адрес без https: пароль и текст пойдут по сети открыто")
            if "/" not in self.opencode_model:
                out.append("OPENCODE_MODEL — нужен вид «поставщик/модель», например opencode/big-pickle")
            if not self.opencode_password.get_secret_value():
                out.append("OPENCODE_PASSWORD не задан — служба mari-opencode его требует")
        # Redline (SPEC 0.36): для проверки токена нужны и URL homeserver, и MXID владельца
        if bool(self.redline_homeserver_url.strip()) != bool(self.redline_owner_mxid.strip()):
            out.append("REDLINE_HOMESERVER_URL и REDLINE_OWNER_MXID нужны вместе (задан только один)")
        if self.redline_enabled and not self.redline_push_url.strip():
            out.append("REDLINE_PUSH_URL не задан — push-уведомления в Redline выключены")
        return out
