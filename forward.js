// Пересылка постов (кружки, фото, войсы, текст) от своего имени через внутренний API TG Web A.
// Runs in page context (MAIN world, document_start).
//
// TG Web A ходит в Telegram через GramJS в отдельном Web Worker. Протокол:
//   страница → воркер: { payloads: [{ type: 'callMethod', messageId, name, args, withCallback }] }
//   воркер → страница: { payloads: [{ type: 'methodResponse' | 'methodCallback' | 'updates', ... }] }
// Ловим этот воркер и шлём в него свои вызовы (sendMessage с вложением).

const RECENT_KEY = 'tgdl_fwd_recent';
const RECENT_LIMIT = 5;
// Методы, по которым узнаём API-воркер среди прочих (rlottie и т.п. тоже шлют callMethod)
const API_METHODS = new Set([
  'fetchChats', 'fetchMessages', 'fetchChat', 'fetchFullChat', 'sendMessage',
  'fetchCurrentUser', 'fetchMessage', 'markMessageListRead', 'fetchFullUser',
]);

let apiWorker = null;
let callSeq = 0;
const pendingCalls = new Map();  // messageId -> { resolve, reject, onCallback }
const updateListeners = new Set();

const origPostMessage = Worker.prototype.postMessage;
Worker.prototype.postMessage = function (data, ...rest) {
  if (Array.isArray(data?.payloads)) {
    data.payloads.forEach(rememberMediaFormat);
    if (!apiWorker && data.payloads.some((p) => (
      p?.type === 'initApi' || (p?.type === 'callMethod' && API_METHODS.has(p.name))
    ))) {
      attachWorker(this);
    }
  }
  return origPostMessage.call(this, data, ...rest);
};

// Значение ApiMediaFormat.BlobUrl в этой версии TG — берём из его же запросов медиа,
// чтобы не зависеть от порядка констант в чужом коде
let blobMediaFormat = 0;
function rememberMediaFormat(payload) {
  if (payload?.type !== 'callMethod' || payload.name !== 'downloadMedia') return;
  const args = payload.args?.[0];
  // ?size=x — картинка, которую TG показывает в чате: она всегда грузится как Blob
  if (typeof args?.mediaFormat === 'number' && /^photo\d+\?size=/.test(args.url || '')) {
    blobMediaFormat = args.mediaFormat;
  }
}

function attachWorker(worker) {
  apiWorker = worker;
  console.log('[TG-FWD] API worker found');
  worker.addEventListener('message', ({ data }) => {
    if (!Array.isArray(data?.payloads)) return;
    data.payloads.forEach((p) => {
      if (p.type === 'updates') {
        p.updates.forEach((u) => {
          rememberFromUpdate(u);
          updateListeners.forEach((fn) => fn(u));
        });
        return;
      }
      if (p.type === 'methodResponse') rememberFromResponse(p.response);
      const call = pendingCalls.get(p.messageId);
      if (!call) return; // не наш вызов — его обработает сам TG
      if (p.type === 'methodCallback') {
        call.onCallback?.(...p.callbackArgs);
      } else if (p.type === 'methodResponse') {
        console.log('[TG-FWD] response', p.messageId, p.error || p.response);
        pendingCalls.delete(p.messageId);
        if (p.error) call.reject(new Error(p.error.message || 'API error'));
        else call.resolve(p.response);
      }
    });
  });
}

// ---------- Кэш чатов и текстов постов ----------
// Всё, что TG Web A загружает для показа (чаты с accessHash, сообщения с форматированием),
// проходит через воркер — запоминаем по дороге, чтобы не запрашивать заново

const CHATS = new Map();  // chatId -> ApiChat
const TEXTS = new Map();  // "chatId|messageId" и "chatId|g<groupedId>" -> { text, entities }
const GROUPS = new Map(); // "chatId|messageId" -> groupedId (альбом: подпись лежит на одном из сообщений)
const PHOTOS = new Map(); // "chatId|messageId" -> { id, isVideo, groupedId } — для полных версий фото
const CACHE_LIMIT = 5000;

function setLimited(map, key, value) {
  map.delete(key); // переставляем в конец, чтобы старые вытеснялись первыми
  map.set(key, value);
  if (map.size > CACHE_LIMIT) map.delete(map.keys().next().value);
}

function rememberChat(chat) {
  if (!chat?.id || !chat.accessHash) return;
  CHATS.set(chat.id, { ...CHATS.get(chat.id), ...chat });
}

function rememberMessage(chatId, id, message) {
  if (!chatId || !Number.isInteger(id) || !message) return;
  const { groupedId } = message;
  if (groupedId) setLimited(GROUPS, `${chatId}|${id}`, groupedId);
  const photo = message.content?.photo;
  if (photo?.id) setLimited(PHOTOS, `${chatId}|${id}`, { id: photo.id, isVideo: Boolean(photo.isVideo), groupedId });
  const text = message.content?.text;
  if (!text?.text) return;
  const value = { text: text.text, entities: text.entities };
  setLimited(TEXTS, `${chatId}|${id}`, value);
  if (groupedId) setLimited(TEXTS, `${chatId}|g${groupedId}`, value);
}

function rememberFromResponse(res) {
  if (!res || typeof res !== 'object') return;
  if (Array.isArray(res.chats)) res.chats.forEach(rememberChat);
  if (res.chat) rememberChat(res.chat);
  if (Array.isArray(res.messages)) res.messages.forEach((m) => rememberMessage(m?.chatId, m?.id, m));
  if (res.message) rememberMessage(res.message.chatId, res.message.id, res.message);
}

function rememberFromUpdate(u) {
  if (u.chat) rememberChat(u.chat);
  if (u.message) rememberMessage(u.chatId || u.message.chatId, u.id ?? u.message.id, u.message);
}

// Текст поста с форматированием: из кэша, иначе запросом к API, иначе голый текст со страницы
async function getPostText({ chatId, messageId, domText }) {
  const groupedId = GROUPS.get(`${chatId}|${messageId}`);
  const cached = TEXTS.get(`${chatId}|${messageId}`) || (groupedId && TEXTS.get(`${chatId}|g${groupedId}`));
  if (cached) return cached;

  const chat = CHATS.get(chatId);
  if (chat) {
    try {
      const res = await callApi('fetchMessage', [{ chat, messageId }]);
      const text = res?.message?.content?.text;
      if (text?.text) return { text: text.text, entities: text.entities };
      // Пост есть, текста у него нет (в альбоме подпись может быть на соседнем сообщении)
      if (res?.message && !domText) return null;
    } catch (err) {
      console.warn('[TG-FWD] fetchMessage failed:', err);
    }
  }
  console.log('[TG-FWD] text from page (formatting lost)', chatId, messageId);
  return domText ? { text: domText } : null;
}

// ---------- Полные версии фото ----------
// В чате TG показывает уменьшенную копию фото (медиа-хеш `photo<id>?size=x`), а полную отдаёт
// по хешу `photo<id>` — тот же, которым пользуется при скачивании. Поэтому для пересылки просим
// полное фото у API-воркера, а картинку из чата оставляем запасным вариантом: если API не
// ответил, уйдёт превью (как было раньше), а не сорвётся вся пересылка.

// Сведения о фото из сообщения. groupedId нужен, чтобы убедиться, что фото — из нужного альбома
function photoEntry(message) {
  const photo = message?.content?.photo;
  if (!photo?.id) return undefined;
  return { id: photo.id, isVideo: Boolean(photo.isVideo), groupedId: message.groupedId };
}

// Числовой id чата: в адресе публичного канала @username, а сообщения TG хранит под числовым id
async function resolveSourceChat(chatId) {
  const cached = CHATS.get(chatId);
  if (cached) return cached;

  const username = chatId.match(/^@(\w{4,})$/)?.[1];
  if (!username) return undefined;

  // Чат из списка диалогов уже в кэше — ищем по активному username, чтобы не ходить в API
  for (const chat of CHATS.values()) {
    const matches = chat.usernames?.some((u) => (
      u.isActive && u.username?.toLowerCase() === username.toLowerCase()
    ));
    if (matches) return chat;
  }

  try {
    const res = await callApi('getChatByUsername', [username]);
    if (res?.chat) {
      rememberChat(res.chat);
      return res.chat;
    }
  } catch (err) {
    console.warn('[TG-FWD] не удалось найти чат по username:', chatId, err);
  }
  return undefined;
}

// Сообщения по id: одним запросом, а если в этой версии TG такого метода нет — по одному
async function fetchMessagesByIds(chat, messageIds) {
  try {
    return await callApi('fetchMessagesById', [{ chat, messageIds }]) || [];
  } catch (err) {
    console.warn('[TG-FWD] fetchMessagesById не сработал, запрашиваю сообщения по одному:', err);
  }
  const messages = [];
  for (const messageId of messageIds) {
    try {
      const res = await callApi('fetchMessage', [{ chat, messageId }]);
      if (res?.message) messages.push(res.message);
    } catch (err) {
      console.warn('[TG-FWD] fetchMessage failed:', messageId, err);
    }
  }
  return messages;
}

// Фото сообщений: сначала из кэша (TG уже присылал эти сообщения), иначе запросом к API.
// Возвращает Map messageId -> { id, isVideo, groupedId }
async function findMessagePhotos(chatId, messageIds) {
  const photos = new Map();
  const ids = [...new Set(messageIds)].filter((id) => Number.isInteger(id));
  if (!chatId || !ids.length) return photos;

  const takeFromCache = (idOfChat) => {
    ids.forEach((messageId) => {
      if (photos.has(messageId)) return;
      const entry = PHOTOS.get(`${idOfChat}|${messageId}`);
      if (entry) photos.set(messageId, entry);
    });
  };

  takeFromCache(chatId);
  if (photos.size === ids.length) return photos;

  const chat = await resolveSourceChat(chatId);
  if (!chat) return photos;
  takeFromCache(chat.id);
  if (photos.size === ids.length) return photos;

  const missing = ids.filter((id) => !photos.has(id));
  const messages = await fetchMessagesByIds(chat, missing);
  messages.forEach((message) => {
    const entry = photoEntry(message);
    if (!entry || !Number.isInteger(message?.id)) return;
    photos.set(message.id, entry);
    if (message.chatId) setLimited(PHOTOS, `${message.chatId}|${message.id}`, entry);
  });
  return photos;
}

// Полные фото альбома в порядке элементов: photos[i] — фото для media[i] или undefined
async function findAlbumPhotos(post, media) {
  const photos = new Array(media.length).fill(undefined);
  const photoItems = media
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.kind === 'photo');
  if (!post?.messageId || !photoItems.length) return photos;

  // Точные id сообщений из DOM. Если TG их не проставил или они одинаковые (так бывает у платных
  // медиа) — считаем, что сообщения обычного альбома идут подряд от главного
  let ids = photoItems.map(({ item }) => item.messageId);
  if (!ids.every((id) => Number.isInteger(id) && id > 0) || new Set(ids).size !== ids.length) {
    ids = media
      .map((_, index) => post.messageId + index)
      .filter((_, index) => media[index].kind === 'photo');
  }
  console.log('[TG-FWD] id сообщений альбома:', ids.join(', '));

  const found = await findMessagePhotos(post.chatId, ids);
  const entries = ids.map((id) => found.get(id));
  const groupedId = entries[0]?.groupedId;
  // Все фото должны быть из одного альбома: так мы точно нашли сообщения этого альбома, а не соседние
  if (!groupedId || entries.some((entry) => entry?.groupedId !== groupedId)) {
    console.warn('[TG-FWD] фото не сошлись с сообщениями альбома (ids:', ids.join(', '),
      ', найденные фото:', entries.map((entry) => entry?.id ?? '—').join(', '), '), беру превью из чата');
    return photos;
  }

  photoItems.forEach(({ index }, i) => { photos[index] = entries[i]; });
  return photos;
}

// Полное фото через API-воркер TG. undefined — не получилось, тогда берём превью из чата
async function downloadFullPhoto(photo, label, onStatus) {
  if (!photo || photo.isVideo) return undefined;
  try {
    const res = await callApi('downloadMedia', [
      { url: `photo${photo.id}`, mediaFormat: blobMediaFormat },
    ], (progress) => {
      if (typeof progress === 'number') onStatus(`${label} ${Math.round(progress * 100)}% (полное фото)`);
    });
    if (res?.dataBlob) {
      console.log('[TG-FWD] полное фото', photo.id, '—', res.dataBlob.size, 'байт,', res.mimeType);
      return { blob: res.dataBlob, contentType: res.mimeType };
    }
  } catch (err) {
    console.warn('[TG-FWD] полное фото не скачалось, беру превью из чата:', photo.id, err);
  }
  return undefined;
}

// Отладка: в консоли TG Web A выполнить `await TGDL_DEBUG.probeAlbum()`.
// Показывает, что расширение видит в первом альбоме на странице и какие полные фото достаются
function probeAlbum() {
  const album = document.querySelector('.Album');
  if (!album) return Promise.resolve({ error: 'на странице нет .Album — открой чат с альбомом' });
  const messageEl = album.closest('[data-message-id]');
  const post = {
    chatId: location.hash.slice(1).split(/[_?]/)[0],
    messageId: Number(messageEl?.getAttribute('data-message-id')),
  };
  const media = [...album.querySelectorAll('.album-item')].map((el) => {
    const img = el.querySelector('img.full-media');
    const video = el.querySelector('video');
    const id = el.querySelector('[id^="album-media-message"]')?.id;
    return {
      kind: video ? 'video' : 'photo',
      messageId: Number(id?.match(/^album-media-message-?(\d+)/)?.[1]) || undefined,
      preview: img ? { size: `${img.naturalWidth}x${img.naturalHeight}`, src: img.src } : undefined,
    };
  });
  return findAlbumPhotos(post, media).then(async (fullPhotos) => {
    const full = [];
    for (const [i, photo] of fullPhotos.entries()) {
      if (!photo) continue;
      const downloaded = await downloadFullPhoto(photo, 'probe', () => {});
      if (!downloaded) {
        full.push({ index: i, photoId: photo.id, error: 'не скачалось' });
        continue;
      }
      const url = URL.createObjectURL(downloaded.blob);
      const dims = await readImageMeta(url).catch(() => undefined);
      URL.revokeObjectURL(url);
      full.push({
        index: i,
        photoId: photo.id,
        bytes: downloaded.blob.size,
        size: dims && `${dims.width}x${dims.height}`,
      });
    }
    return {
      hash: location.hash,
      messageId: post.messageId,
      albumMainId: messageEl?.getAttribute('data-album-main-id'),
      lastId: messageEl?.getAttribute('data-last-message-id'),
      media,
      fullPhotos: full,
    };
  });
}

window.TGDL_DEBUG = { ...window.TGDL_DEBUG, probeAlbum };

function callApi(name, args, onCallback) {
  return callApiMany([{ name, args, onCallback }])[0];
}

// Несколько вызовов одним сообщением воркеру — так TG обрабатывает их подряд (нужно для альбомов)
function callApiMany(calls) {
  if (!apiWorker) {
    const err = new Error('API TG не найден. Закрой другие вкладки Telegram и перезагрузи эту');
    return calls.map(() => Promise.reject(err));
  }
  const payloads = [];
  const promises = calls.map(({ name, args, onCallback }) => {
    const messageId = `tgdl_${Date.now()}_${++callSeq}`;
    // Воркер сам допишет callback последним аргументом, если withCallback
    payloads.push({ type: 'callMethod', messageId, name, args, withCallback: Boolean(onCallback) });
    const promise = new Promise((resolve, reject) => {
      pendingCalls.set(messageId, { resolve, reject, onCallback });
    });
    promise.messageId = messageId;
    return promise;
  });
  origPostMessage.call(apiWorker, { payloads });
  return promises;
}

// Отменяет зависшие вызовы: воркер помечает их прогресс отменённым, ответов мы больше не ждём
function cancelCalls(messageIds) {
  if (!apiWorker || !messageIds.length) return;
  origPostMessage.call(apiWorker, {
    payloads: messageIds.map((messageId) => ({ type: 'cancelProgress', messageId })),
  });
  messageIds.forEach((id) => pendingCalls.delete(id));
}

// ---------- Выбор чата ----------

// Последние чаты, куда пересылали, — показываем их первыми
function loadRecent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; }
}

function saveRecent(chat) {
  const recent = [chat, ...loadRecent().filter((c) => c.id !== chat.id)].slice(0, RECENT_LIMIT);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(recent)); } catch {}
}

// Куда можно постить: каналы — только где мы владелец/админ с правом публикации
function canPost(chat) {
  if (chat.isForbidden || chat.isRestricted || chat.isNotJoined) return false;
  if (chat.type === 'chatTypeChannel') return Boolean(chat.isOwner || chat.adminRights?.postMessages);
  return true;
}

async function loadChats() {
  const res = await callApi('fetchChats', [{ limit: 100, withPinned: true }]);
  if (!res?.chats) throw new Error('не удалось получить список чатов');
  const userNames = {};
  (res.users || []).forEach((u) => {
    userNames[u.id] = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.usernames?.[0]?.username;
  });
  return res.chats
    .filter(canPost)
    .map((chat) => ({ ...chat, title: chat.title || userNames[chat.id] || chat.id }));
}

const CHAT_TYPE_LABEL = {
  chatTypeChannel: 'канал', chatTypeSuperGroup: 'группа', chatTypeBasicGroup: 'группа', chatTypePrivate: 'личка',
};

// Модалка выбора чата. Резолвит { chat, withSource } или null.
// withSource — галочка «указать, откуда переслано» (по умолчанию включена)
function pickTarget() {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'tg-fwd-overlay';
    overlay.innerHTML = `
      <div class="tg-fwd-modal">
        <div class="tg-fwd-head">Куда переслать</div>
        <label class="tg-fwd-check"><input type="checkbox" checked> Указать, откуда переслано</label>
        <input class="tg-fwd-search" placeholder="Поиск или @username + Enter">
        <div class="tg-fwd-list"></div>
        <button class="tg-fwd-cancel">Отмена</button>
      </div>`;
    document.body.appendChild(overlay);

    const input = overlay.querySelector('.tg-fwd-search');
    const list = overlay.querySelector('.tg-fwd-list');
    const recent = loadRecent();
    let chats = null; // null — ещё грузятся
    let loadError = null;

    const withSourceInput = overlay.querySelector('.tg-fwd-check input');

    const close = (chat) => {
      overlay.remove();
      resolve(chat ? { chat, withSource: withSourceInput.checked } : null);
    };

    const addSection = (title) => {
      const head = document.createElement('div');
      head.className = 'tg-fwd-section';
      head.textContent = title;
      list.appendChild(head);
    };

    const render = () => {
      const q = input.value.trim().toLowerCase();
      const match = (c) => !q || c.title.toLowerCase().includes(q);
      const recentIds = new Set(recent.map((c) => c.id));
      const shownRecent = recent.filter(match);
      const shownAll = (chats || []).filter((c) => !recentIds.has(c.id) && match(c));

      list.textContent = '';
      if (shownRecent.length) {
        addSection('Недавние');
        shownRecent.forEach(addRow);
      }
      if (shownAll.length) {
        if (shownRecent.length) addSection('Все чаты');
        shownAll.forEach(addRow);
      }
      if (loadError) addSection('Ошибка: ' + loadError);
      else if (!chats) addSection('Загрузка…');
      else if (!shownRecent.length && !shownAll.length) addSection('Ничего не найдено');
    };

    function addRow(chat) {
      const row = document.createElement('div');
      row.className = 'tg-fwd-row';
      row.textContent = chat.title;
      const type = document.createElement('span');
      type.className = 'tg-fwd-type';
      type.textContent = CHAT_TYPE_LABEL[chat.type] || '';
      row.appendChild(type);
      row.addEventListener('click', () => close(chat));
      list.appendChild(row);
    }

    input.addEventListener('input', render);
    input.addEventListener('keydown', async (e) => {
      if (e.key === 'Escape') close(null);
      const username = input.value.trim().match(/^(?:@|https?:\/\/t\.me\/)([\w]{4,})$/)?.[1];
      if (e.key !== 'Enter' || !username) return;
      list.textContent = 'Ищу…';
      try {
        const res = await callApi('getChatByUsername', [username]);
        if (!res?.chat) throw new Error('не найдено');
        close({ ...res.chat, title: res.chat.title || `@${username}` });
      } catch (err) {
        list.textContent = 'Не найдено: ' + err.message;
      }
    });
    overlay.querySelector('.tg-fwd-cancel').addEventListener('click', () => close(null));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(null); });
    input.focus();
    render();

    loadChats()
      .then((res) => { chats = res; render(); })
      .catch((err) => { loadError = err.message; render(); });
  });
}

function confirmForward(chat) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'tg-fwd-confirm';
    dialog.innerHTML = `
      <form method="dialog" class="tg-fwd-modal">
        <div class="tg-fwd-head"></div>
        <div class="tg-fwd-actions">
          <button class="tg-fwd-cancel" value="cancel" autofocus>Отмена</button>
          <button class="tg-dl-btn" value="send">Переслать</button>
        </div>
      </form>`;
    const question = `Точно переслать в «${chat.title || chat.id}»?`;
    dialog.querySelector('.tg-fwd-head').textContent = question;
    dialog.setAttribute('aria-label', question);
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(dialog.returnValue === 'send');
    }, { once: true });
    document.body.appendChild(dialog);
    dialog.showModal();
  });
}

// ---------- Отправка ----------

// Размеры, длительность и превью (jpeg первого кадра) из скачанного видео
function readVideoMeta(blobUrl) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'auto';
    const timer = setTimeout(() => reject(new Error('не удалось прочитать видео')), 15000);

    video.addEventListener('loadedmetadata', () => {
      video.currentTime = Math.min(0.1, video.duration / 2 || 0);
    }, { once: true });
    video.addEventListener('seeked', () => {
      clearTimeout(timer);
      const meta = { width: video.videoWidth, height: video.videoHeight, duration: video.duration };
      const scale = Math.min(1, 320 / Math.max(video.videoWidth, video.videoHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((thumb) => {
        meta.previewBlobUrl = thumb ? URL.createObjectURL(thumb) : undefined;
        resolve(meta);
      }, 'image/jpeg', 0.8);
    }, { once: true });
    video.addEventListener('error', () => { clearTimeout(timer); reject(new Error('не удалось прочитать видео')); }, { once: true });
    video.src = blobUrl;
  });
}

// Ждём от воркера итог отправки count наших сообщений в чат chatId.
// Локальные (ещё не отправленные) сообщения TG создаёт с дробным id
function watchSendResult(chatId, count = 1) {
  const localIds = new Set();
  let succeeded = 0;
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  const listener = (u) => {
    if (u.chatId !== chatId) return;
    console.log('[TG-FWD] update', u['@type'], u.id ?? u.localId, u.error || '');
    if (u['@type'] === 'newMessage' && localIds.size < count && !Number.isInteger(u.id)) {
      localIds.add(u.id);
    } else if (u['@type'] === 'updateMessageSendSucceeded' && localIds.has(u.localId)) {
      if (++succeeded === count) settle('ok');
    } else if (u['@type'] === 'updateMessageSendFailed' && localIds.has(u.localId)) {
      settle(u.error || 'ошибка отправки');
    }
  };
  updateListeners.add(listener);
  return {
    // Итог может прийти чуть позже ответа на sendMessage — ждём немного
    result: (timeoutMs) => Promise.race([done, new Promise((r) => setTimeout(r, timeoutMs, null))]),
    stop() { updateListeners.delete(listener); },
  };
}

// Размеры фото
function readImageMeta(blobUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error('не удалось прочитать фото'));
    img.src = blobUrl;
  });
}

// Длительность и волна войса (63 точки 0–255, как отправляет сам TG Web A)
const WAVEFORM_POINTS = 63;
const STALL_TIMEOUT = 30 * 1000;
// У больших файлов зависает последняя часть — если почти всё загружено, ждём меньше
const STALL_TIMEOUT_NEAR_END = 10 * 1000;
const NEAR_END_PROGRESS = 0.9;
async function readVoiceMeta(blob) {
  const ctx = new OfflineAudioContext(1, 1, 8000);
  try {
    const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
    const data = audio.getChannelData(0);
    const step = Math.max(1, Math.floor(data.length / WAVEFORM_POINTS));
    const peaks = Array.from({ length: WAVEFORM_POINTS }, (_, i) => {
      let peak = 0;
      for (let j = i * step, end = Math.min(j + step, data.length); j < end; j++) {
        peak = Math.max(peak, Math.abs(data[j]));
      }
      return peak;
    });
    const max = Math.max(...peaks) || 1;
    return {
      duration: Math.max(1, Math.round(audio.duration)),
      waveform: peaks.map((p) => Math.round((p / max) * 255)),
    };
  } catch (err) {
    // Не смогли декодировать — длительность из <audio>, волна ровная
    console.warn('[TG-FWD] voice decode failed:', err);
    const duration = await new Promise((resolve) => {
      const el = new Audio();
      el.onloadedmetadata = () => resolve(el.duration);
      el.onerror = () => resolve(1);
      el.src = URL.createObjectURL(blob);
    });
    return {
      duration: Math.max(1, Math.round(Number.isFinite(duration) ? duration : 1)),
      waveform: Array(WAVEFORM_POINTS).fill(128),
    };
  }
}

// Собирает ApiAttachment для sendMessage. Возвращает { attachment, cleanup }
async function buildAttachment(kind, blob, contentType) {
  const urls = [];
  const makeUrl = (b) => { const u = URL.createObjectURL(b); urls.push(u); return u; };
  const base = { size: blob.size, uniqueId: `tgdl_${Date.now()}` };
  let attachment;

  if (kind === 'circle' || kind === 'video') {
    const blobUrl = makeUrl(new Blob([blob], { type: 'video/mp4' }));
    const meta = await readVideoMeta(blobUrl);
    if (meta.previewBlobUrl) urls.push(meta.previewBlobUrl);
    attachment = {
      ...base,
      blobUrl,
      filename: 'video.mp4',
      mimeType: 'video/mp4',
      quick: { width: meta.width, height: meta.height, duration: meta.duration },
      previewBlobUrl: meta.previewBlobUrl,
      ...(kind === 'circle' && { isRoundVideo: true }),
    };
  } else if (kind === 'photo') {
    // Фото TG принимает как фото только в jpeg/png, остальное — файлом
    const mimeType = /png/.test(contentType) ? 'image/png' : /jpe?g/.test(contentType) || !contentType ? 'image/jpeg' : contentType;
    const blobUrl = makeUrl(new Blob([blob], { type: mimeType }));
    const asPhoto = mimeType === 'image/jpeg' || mimeType === 'image/png';
    attachment = {
      ...base,
      blobUrl,
      filename: mimeType === 'image/png' ? 'photo.png' : 'photo.jpg',
      mimeType,
      ...(asPhoto ? { quick: await readImageMeta(blobUrl) } : { shouldSendAsFile: true }),
    };
  } else if (kind === 'voice') {
    const blobUrl = makeUrl(new Blob([blob], { type: 'audio/ogg' }));
    attachment = {
      ...base,
      blobUrl,
      filename: 'voice.ogg',
      mimeType: 'audio/ogg',
      voice: await readVoiceMeta(blob),
    };
  } else {
    throw new Error('неизвестный тип: ' + kind);
  }

  // Воркер читает blob-ссылки во время загрузки — освобождаем с запасом
  const cleanup = () => setTimeout(() => urls.forEach((u) => URL.revokeObjectURL(u)), 10000);
  return { attachment, cleanup };
}

// Отправляет сообщения (params для sendMessage без chat) одной пачкой и ждёт подтверждения всех.
// Несколько params с общим groupedId TG соберёт в альбом
// Отладка зависаний загрузки (тестовая ветка): TG сам пишет в консоль по каждой части файла
// строки «⬆️ [id] …», в т.ч. «getSender took too long» / «sender.send took too long»
let uploadDebugEnabled = false;
function enableUploadDebug() {
  if (uploadDebugEnabled) return;
  uploadDebugEnabled = true;
  callApi('setShouldDebugExportedSenders', [true])
    .then(() => console.log('[TG-FWD] upload debug enabled'))
    .catch((err) => console.warn('[TG-FWD] upload debug not available:', err));
}

// Отправка с одним автоповтором, если TG завис (у больших файлов терялся ответ на последнюю часть)
async function sendBatch(target, paramsList, onStatus) {
  enableUploadDebug();
  stopBackgroundAudio();
  try {
    await sendBatchOnce(target, paramsList, onStatus);
  } catch (err) {
    if (!err.isStall) throw err;
    console.warn('[TG-FWD] upload stalled, retrying once');
    onStatus('Завис, пробую ещё раз…');
    stopBackgroundAudio();
    await new Promise((r) => setTimeout(r, 2000));
    const retryParams = paramsList.map((params) => (params.attachment
      ? { ...params, attachment: { ...params.attachment, uniqueId: `${params.attachment.uniqueId}_retry` } }
      : params));
    await sendBatchOnce(target, retryParams, onStatus);
  }
}

async function sendBatchOnce(target, paramsList, onStatus) {
  onStatus('Отправляю…');
  console.log('[TG-FWD] sending to', target.id, paramsList);
  const watch = watchSendResult(target.id, paramsList.length);
  // Если от TG долго нет ни прогресса, ни ответа — считаем, что зависло
  let stallTimer;
  let armStall;
  const stalled = new Promise((_, reject) => {
    armStall = () => {
      clearTimeout(stallTimer);
      const nearEnd = progresses.every((p) => p >= NEAR_END_PROGRESS) && progresses.some((p) => p < 1);
      stallTimer = setTimeout(
        () => reject(Object.assign(new Error('TG не отвечает (таймаут)'), { isStall: true })),
        nearEnd ? STALL_TIMEOUT_NEAR_END : STALL_TIMEOUT,
      );
    };
  });
  const progresses = paramsList.map(() => 0);
  armStall();
  let lastLogged = -1;
  let result;
  let calls = [];
  try {
    calls = callApiMany(paramsList.map((params, i) => ({
      name: 'sendMessage',
      args: [{ chat: target, ...params }],
      onCallback: (progress) => {
        if (typeof progress === 'number') progresses[i] = progress;
        armStall();
        if (typeof progress !== 'number') return;
        const percent = Math.round(progresses.reduce((a, b) => a + b, 0) / progresses.length * 100);
        if (percent !== lastLogged && percent % 10 === 9) console.log('[TG-FWD] progress', percent);
        lastLogged = percent;
        onStatus(`Отправляю ${percent}%`);
      },
    })));
    await Promise.race([Promise.all(calls), stalled]);
    result = await watch.result(5000);
  } catch (err) {
    if (err.isStall) cancelCalls(calls.map((c) => c.messageId));
    throw err;
  } finally {
    clearTimeout(stallTimer);
    watch.stop();
  }

  if (result !== 'ok') throw new Error(result || 'загрузка не удалась');
}

// Строка «Переслано из «Канал»» цитатой перед текстом; название — ссылка на пост, если канал публичный
function buildSourceText(post) {
  const chat = CHATS.get(post.chatId);
  const title = chat?.title || post.chatTitle;
  if (!title) return null;

  const prefix = 'Переслано из «';
  const text = `${prefix}${title}»`;
  const entities = [{ type: 'MessageEntityBlockquote', offset: 0, length: text.length }];
  const username = chat?.usernames?.find((u) => u.isActive)?.username || chat?.usernames?.[0]?.username;
  if (username) {
    entities.push({
      type: 'MessageEntityTextUrl', offset: prefix.length, length: title.length,
      url: `https://t.me/${username}/${post.messageId}`,
    });
  }
  return { text, entities };
}

// Склеивает строку источника и текст поста (сдвигая entities текста)
function joinTexts(source, text) {
  if (!source) return text;
  if (!text) return source;
  const shift = source.text.length + 1;
  return {
    text: `${source.text}\n${text.text}`,
    entities: [
      ...source.entities,
      ...(text.entities || []).map((e) => ({ ...e, offset: e.offset + shift })),
    ],
  };
}

// Подпись к медиа без Premium — до 1024 символов, длиннее шлём отдельным сообщением
const CAPTION_LIMIT = 1024;

// kind: 'circle' | 'video' | 'photo' | 'voice' | 'text' | 'album'.
// Для альбома items — [{ url, kind: 'photo' | 'video', messageId? }].
// post — { chatId, messageId, domText } исходного поста
async function forward({ url, kind, items, post }, onStatus) {
  const picked = await pickTarget();
  if (!picked || !await confirmForward(picked.chat)) { onStatus('Отменено', 'idle'); return; }
  const target = picked.chat;
  saveRecent(target);

  const source = picked.withSource && post ? buildSourceText(post) : null;
  // У кружков подписи не бывает — строку источника шлём отдельным сообщением перед кружком
  const postText = kind === 'circle' || !post ? null : await getPostText(post);
  if (kind === 'text' && !postText) throw new Error('не нашёл текст поста');
  const text = kind === 'circle' ? null : joinTexts(source, postText);
  const textParams = text && { text: text.text, entities: text.entities };

  if (kind === 'text') {
    await sendBatch(target, [textParams], onStatus);
    onStatus(`✓ В «${target.title}»`, 'done');
    return;
  }
  if (kind === 'circle' && source) {
    await sendBatch(target, [{ text: source.text, entities: source.entities }], onStatus);
  }

  // Копия items: дальше к ним добавляются id сообщений, объекты из content.js не трогаем
  const media = (kind === 'album' ? items : [{ url, kind }]).map((item) => ({ ...item }));

  // В чате TG показывает уменьшенные фото — для пересылки достаём полные версии
  let fullPhotos = [];
  if (kind === 'album') {
    if (media.some((item) => item.kind === 'photo')) onStatus('Ищу полные версии фото…');
    fullPhotos = await findAlbumPhotos(post, media);
  } else if (kind === 'photo' && post?.messageId) {
    onStatus('Ищу полную версию фото…');
    const photos = await findMessagePhotos(post.chatId, [post.messageId]);
    fullPhotos = [photos.get(post.messageId)];
  }

  const attachments = [];
  const cleanups = [];
  try {
    for (const [i, item] of media.entries()) {
      const label = media.length > 1 ? `Скачиваю ${i + 1}/${media.length}` : 'Скачиваю';
      onStatus(`${label}…`);
      const fullPhoto = item.kind === 'photo' ? await downloadFullPhoto(fullPhotos[i], label, onStatus) : undefined;
      if (item.kind === 'photo') console.log('[TG-FWD] фото', i + 1, fullPhoto ? '— полное' : '— превью из чата');
      const { blob, contentType } = fullPhoto || await fetchMedia(item.url, (p) => onStatus(`${label} ${p}%`));
      const { attachment, cleanup } = await buildAttachment(item.kind, blob, contentType);
      attachments.push(attachment);
      cleanups.push(cleanup);
    }

    // Подпись — на первом элементе, как делает сам TG
    const asCaption = text && text.text.length <= CAPTION_LIMIT;
    const groupedId = attachments.length > 1 ? `tgdl${Date.now()}` : undefined;
    await sendBatch(target, attachments.map((attachment, i) => ({
      attachment,
      ...(groupedId && { groupedId }),
      ...(asCaption && i === 0 && textParams),
    })), onStatus);

    if (text && !asCaption) await sendBatch(target, [textParams], onStatus);
  } finally {
    cleanups.forEach((cleanup) => cleanup());
  }
  onStatus(`✓ В «${target.title}»`, 'done');
}

window.addEventListener('tg-fwd-request', async (e) => {
  const { reqId } = e.detail;
  const onStatus = (text, state = 'busy') => {
    window.postMessage({ type: 'TG_FWD_STATUS', reqId, text, state }, window.location.origin);
  };
  try {
    await forward(e.detail, onStatus);
  } catch (err) {
    console.error('[TG-FWD] error:', err);
    onStatus('Ошибка: ' + err.message, 'error');
  }
});
