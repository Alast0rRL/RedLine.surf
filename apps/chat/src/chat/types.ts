/**
 * Общая модель чата: один интерфейс для Matrix и Telegram.
 * Компоненты из src/chat/ знают только эти типы; всё, что зависит от протокола, — в ChatBackend.
 */
import type { MouseEvent, ReactNode } from 'react';
import type { VoiceRecording } from '../lib/voice/recorder';

export type ChatMediaKind = 'image' | 'video' | 'voice' | 'audio' | 'file' | 'sticker';

export interface ChatMedia {
  kind: ChatMediaKind;
  /** Непрозрачная ссылка для backend.mediaUrl (mxc, файл Telegram и т. п.). */
  ref: unknown;
  /** Отдельная ссылка на превью (миниатюра фото/видео), если есть. */
  thumbRef?: unknown;
  name?: string;
  size?: number;
  mime?: string;
  w?: number;
  h?: number;
  durationMs?: number;
  /** 0..1, для голосовых */
  waveform?: number[];
}

export interface ChatReaction {
  key: string;
  count: number;
  own: boolean;
}

/** sending — ещё летит, sent — одна галочка, read — две, failed — не ушло. */
export type ChatStatus = 'sending' | 'sent' | 'read' | 'failed';

export interface ChatReplyRef {
  id: string;
  senderName: string;
  /** превью текста или подпись медиа */
  text: string;
}

export interface ChatAlbum {
  /** общий id альбома (surf.redline.album) */
  id: string;
  index: number;
  size: number;
}

export interface ChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  own: boolean;
  /** мс с 1970 */
  ts: number;
  text: string;
  /** безопасный HTML (уже очищенный), если есть форматирование */
  html?: string | null;
  media?: ChatMedia | null;
  /** подпись под медиа (body != filename по MSC2530) */
  caption?: string | null;
  /** альбом: несколько фото/видео одним блоком */
  album?: ChatAlbum | null;
  reply?: ChatReplyRef | null;
  reactions: ChatReaction[];
  edited: boolean;
  status?: ChatStatus;
  forwardedFrom?: string | null;
  /** служебное сообщение («X вступил в группу») — рисуется по центру */
  service?: string | null;
  /** упоминает меня — подсветка */
  mentionsMe?: boolean;
  /** бот — значок «бот» */
  bot?: boolean;
  /** вместо текста — заглушка шифрования */
  placeholder?: 'decrypting' | 'undecryptable' | null;
  /** сообщение рисует сам backend (карточки ботов): backend.renderCustom */
  custom?: boolean;
  /** только «служебный» вид бота: пузырь в стиле бота */
  botStyled?: boolean;
  /** картинка отправителя уже разрезолвлена backend; undefined — спросить backend.avatarUrl */
  senderAvatar?: string | null;
  /** показывать аватар: по умолчанию только в группах */
  showAvatar?: boolean;
  /** меню и жесты доступны не для всех событий (например, шифрование) */
  actionable?: boolean;
  /** инлайн-кнопки бота под сообщением (ряды); нажатие — backend.pressButton */
  buttons?: ChatButton[][] | null;
}

/**
 * Кнопка бота. callback — ответ через backend.pressButton, url — ссылка, copy — в буфер,
 * text — отправить текст кнопки (reply-клавиатура), unsupported — показываем неактивной.
 */
export interface ChatButton {
  text: string;
  kind: 'callback' | 'url' | 'copy' | 'text' | 'unsupported';
  url?: string;
  copyText?: string;
  tone?: 'primary' | 'danger' | 'success';
  /** подсказка для неактивной кнопки */
  hint?: string;
}

/** Ответ бота на нажатие: всплывающее уведомление или окно (alert), иногда ссылка. */
export interface ChatButtonAnswer {
  text?: string;
  alert?: boolean;
  url?: string;
}

/** Обычная клавиатура бота вместо/над полем ввода. */
export interface ChatReplyKeyboard {
  /** сообщение, которое её прислало (чтобы «одноразовая» не всплыла снова) */
  id: string;
  rows: ChatButton[][];
  /** подогнать высоту под кнопки; иначе — высокая, как в Telegram */
  resize: boolean;
  /** спрятать после первого нажатия */
  oneTime: boolean;
  /** после неё уже был мой ответ: одноразовую показываем свёрнутой */
  used?: boolean;
  placeholder?: string;
}

/** Участник для автодополнения @упоминаний. */
export interface ChatMentionCandidate {
  id: string;
  name: string;
  /** то, что показать второй строкой (логин) */
  hint?: string;
  avatarSeed: string;
}

/** Загрузка в процессе: пузырь с прогрессом внизу ленты. */
export interface ChatUpload {
  id: string;
  kind: 'image' | 'voice' | 'file';
  previewUrl?: string;
  durationMs?: number;
  name?: string;
  size?: number;
  /** 0..1 */
  progress: number;
  error?: string;
  retry?: () => void;
  cancel?: () => void;
}

export interface ChatForwardTarget {
  id: string;
  name: string;
  avatarSeed: string;
  /** «Избранное»: своя иконка-закладка */
  saved?: boolean;
}

/** Подсказка в поле ввода: /clear — очистить историю чата. */
export interface ChatCommand {
  command: string;
  label: string;
}

/** Что умеет конкретный чат. Все методы бросают ошибку с понятным текстом при неудаче. */
export interface ChatBackend {
  /** стабильный ключ чата (для черновиков, загрузок) */
  key: string;
  /** групповой чат: показывать имена отправителей */
  group: boolean;
  /** лимит длины текста */
  maxLength: number;
  /** реакции, которые предлагать в меню */
  quickReactions: string[];

  /** mentions — выбранные в автодополнении участники (только если backend.mentionCandidates есть) */
  sendText(text: string, replyToId?: string | null, mentions?: ChatMentionCandidate[]): Promise<void>;
  editText(id: string, text: string): Promise<void>;
  /** фото уходят как фото, остальное — файлами; caption — подпись к первому медиа (MSC2530) */
  sendFiles(files: File[], opts?: { replyToId?: string | null; caption?: string }): Promise<void>;
  /** предел размера файла (не фото — фото пережимаются); больше — не отправляем и говорим об этом в окне отправки */
  maxFileBytes?: number;
  sendVoice(rec: VoiceRecording, replyToId?: string | null): Promise<void>;
  /** поставить/снять реакцию */
  toggleReaction(id: string, key: string): Promise<void>;
  canEdit(m: ChatMessage): boolean;
  canDelete(m: ChatMessage): boolean;
  /** forAll === null — у собеседника удалить нельзя, спрашивать не надо */
  canDeleteForAll(m: ChatMessage): boolean;
  deleteMessage(id: string, forAll: boolean): Promise<void>;
  forwardTargets(): Promise<ChatForwardTarget[]>;
  forward(id: string, targetId: string): Promise<void>;
  /** сохранить сообщение в «Избранное» (нет — пункта в меню нет) */
  saveToSaved?(id: string): Promise<void>;
  setTyping(on: boolean): void;

  /** blob:/http URL медиа; thumb — по возможности миниатюра */
  mediaUrl(media: ChatMedia, thumb?: boolean): Promise<string>;
  /** фото профиля участника, null — нет */
  avatarUrl(senderId: string): Promise<string | null>;
  /** открыть профиль участника (может отсутствовать) */
  openProfile?(senderId: string): void;

  /* ---- необязательные возможности (есть у Matrix) ---- */
  /** удаление бывает только «у всех» (Matrix): один вариант в диалоге */
  deleteOnlyForAll?: boolean;
  /** ключ черновика в localStorage (по умолчанию 'rl.draft.chat:' + key) */
  draftKey?: string;
  /** повторить / отменить неотправленное */
  resend?(id: string): void;
  cancelSend?(id: string): void;
  /** свой рендер сообщения (карточки ботов); null — обычный пузырь */
  renderCustom?(m: ChatMessage): ReactNode | null;
  /** кандидаты для @упоминаний по началу имени; нет метода — автодополнения нет */
  mentionCandidates?(query: string): ChatMentionCandidate[];
  /** HTML для ссылок-упоминаний в тексте: открыть профиль и т. п. — обработчик клика по .msg-text--html */
  onHtmlClick?(e: MouseEvent): void;
  /** команды для подсказки при вводе (например, /clear) */
  commands?: ChatCommand[];
  /** true — команда обработана (текст отправлять не надо) */
  onCommand?(command: string): boolean | Promise<boolean>;
  /** нажатие инлайн-кнопки callback (row/col — в m.buttons); нет метода — кнопки неактивны */
  pressButton?(m: ChatMessage, row: number, col: number): Promise<ChatButtonAnswer | null>;
}

/** Состояние ленты, которое отдаёт backend-специфичный хук. */
export interface ChatTimelineState {
  messages: ChatMessage[] | null;
  error: string | null;
  loadingOlder: boolean;
  atStart: boolean;
  /** true — загрузка началась (иначе уже грузится или история кончилась) */
  loadOlder(): boolean;
  uploads: ChatUpload[];
  /** id первого непрочитанного при открытии (для разделителя «Новые сообщения») */
  firstUnreadId?: string | null;
  /** кто печатает */
  typing: string[];
  /** история очищена: вместо «Начало переписки» показываем «История очищена» */
  cleared?: boolean;
  /** догрузить историю, пока сообщение id не окажется в ленте (поиск); false — не нашли */
  reveal?(id: string): Promise<boolean>;
  /** действующая reply-клавиатура бота (последняя в чате); null — нет или убрана */
  replyKeyboard?: ChatReplyKeyboard | null;
}
