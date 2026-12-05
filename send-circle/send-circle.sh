#!/usr/bin/env bash
# Конвертирует видео в «кружочки» (видеосообщения Telegram) и отправляет их через бота
# (Bot API sendVideoNote). Видео длиннее минуты режется на несколько кружков подряд.
# Нужен ffmpeg.
# Запуск: ./send-circle.sh видео.mp4 [ещё.mp4 ...]. Настройки — в config.txt рядом,
# если его нет — берётся ../send-voice/config.txt (тот же бот, что и для голосовых).
set -u

dir="$(cd "$(dirname "$0")" && pwd)"
own_config="$dir/config.txt"
config="$own_config"
[ -f "$config" ] || config="$(cd "$dir/.." && pwd)/send-voice/config.txt"

if [ ! -f "$config" ]; then
  printf 'TOKEN=\nCHAT_ID=\n' > "$own_config"
  echo "Создан $own_config"
  echo "Впиши туда токен бота и chat_id, потом запусти ещё раз."
  exit 1
fi

# config.txt мог быть создан на Windows: убираем BOM, \r и пробелы по краям
TOKEN=""
CHAT_ID=""
CHUNK_SECONDS=""
while IFS='=' read -r key value || [ -n "$key" ]; do
  key="$(printf '%s' "$key" | tr -d '\r\357\273\277 \t')"
  value="$(printf '%s' "$value" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  case "$key" in
    TOKEN) TOKEN="$value" ;;
    CHAT_ID) CHAT_ID="$value" ;;
    CHUNK_SECONDS) CHUNK_SECONDS="$value" ;;
  esac
done < "$config"

if [ -z "$TOKEN" ] || [ -z "$CHAT_ID" ]; then
  echo "Заполни TOKEN и CHAT_ID в $config"
  exit 1
fi
if [ $# -eq 0 ]; then
  echo "Использование: $0 видео.mp4 [ещё.mp4 ...]"
  exit 1
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "Не найден ffmpeg — без него видео не превратить в кружочек."
  echo "macOS: brew install ffmpeg    Linux: sudo apt install ffmpeg (или аналог)"
  exit 1
fi

# Длина одного кружка. Больше 60 секунд Telegram не принимает
chunk_seconds=60
case "${CHUNK_SECONDS:-}" in
  ''|*[!0-9]*) ;;
  *)
    chunk_seconds="$CHUNK_SECONDS"
    [ "$chunk_seconds" -lt 5 ] && chunk_seconds=5
    [ "$chunk_seconds" -gt 60 ] && chunk_seconds=60
    ;;
esac
echo "Конфиг: $config (кружок до $chunk_seconds с)"

format_length() {
  awk -v s="$1" 'BEGIN {
    if (s < 60) printf "%.0f с", s;
    else printf "%.0f мин %.0f с", int(s / 60), s - int(s / 60) * 60;
  }'
}

# Квадрат 384x384 по центру кадра, H.264 + AAC, до 60 секунд — формат видеосообщений TG
convert_to_circle() {
  local src="$1" start="$2" length="$3" out="$4"
  ffmpeg -nostdin -y -hide_banner -loglevel warning -stats -ss "$start" -i "$src" \
    -t "$length" \
    -vf "scale=384:384:force_original_aspect_ratio=increase,crop=384:384" \
    -c:v libx264 -preset veryfast -crf 23 \
    -profile:v main -level 3.1 -pix_fmt yuv420p \
    -c:a aac -ar 48000 -b:a 64k \
    -movflags +faststart \
    -f mp4 "$out"
}

failed_files=0
sent_notes=0
total_notes=0

for f in "$@"; do
  name="$(basename "$f")"
  if [ ! -f "$f" ]; then
    echo "ОШИБКА  $name : файл не найден"
    failed_files=$((failed_files + 1))
    continue
  fi

  duration=""
  if command -v ffprobe >/dev/null 2>&1; then
    duration="$(ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 -- "$f" 2>/dev/null | head -n 1)"
  fi
  case "$duration" in ''|*[!0-9.]*) duration="" ;; esac

  parts=1
  if [ -n "$duration" ]; then
    parts="$(awk -v d="$duration" -v c="$chunk_seconds" 'BEGIN { n = int((d + c - 0.001) / c); if (n < 1) n = 1; print n }')"
    if [ "$parts" -gt 1 ]; then
      part_len="$(awk -v d="$duration" -v n="$parts" 'BEGIN { printf "%.0f", d / n }')"
      echo "$name ($(format_length "$duration")) — порежу на $parts кружка по ~$part_len с"
    fi
  fi

  file_failed=0
  i=0
  while [ "$i" -lt "$parts" ]; do
    i=$((i + 1))
    if [ -n "$duration" ]; then
      start="$(awk -v d="$duration" -v n="$parts" -v i="$((i - 1))" 'BEGIN { printf "%.3f", d / n * i }')"
      length="$(awk -v d="$duration" -v n="$parts" 'BEGIN { printf "%.3f", d / n }')"
    else
      start="$(awk -v i="$((i - 1))" -v c="$chunk_seconds" 'BEGIN { printf "%d", i * c }')"
      length="$chunk_seconds"
    fi

    total_notes=$((total_notes + 1))
    label="$name"
    [ "$parts" -gt 1 ] && label="$name (кружок $i/$parts)"

    tmp="$(mktemp "${TMPDIR:-/tmp}/tg-circle.XXXXXX")"
    echo "Конвертирую $label ..."
    if ! convert_to_circle "$f" "$start" "$length" "$tmp"; then
      echo "ОШИБКА  $label : ffmpeg не смог сконвертировать видео"
      rm -f "$tmp"
      file_failed=1
      continue
    fi

    attempt=1
    while :; do
      # Имя файла для Telegram неважно — латиница, чтобы не было проблем с кодировкой
      resp="$(curl -sS -F "chat_id=$CHAT_ID" -F "video_note=@\"$tmp\";type=video/mp4;filename=video.mp4" \
        "https://api.telegram.org/bot$TOKEN/sendVideoNote" 2>&1)"
      case "$resp" in
        *'"ok":true'*)
          echo "OK      $label"
          sent_notes=$((sent_notes + 1))
          break
          ;;
        *'"error_code":429'*)
          retry="$(printf '%s' "$resp" | sed -n 's/.*"retry_after":\([0-9]*\).*/\1/p')"
          [ -z "$retry" ] && retry=3
          if [ "$attempt" -lt 3 ]; then
            echo "Telegram просит подождать ${retry} с (лимит отправки)..."
            sleep "$retry"
            attempt=$((attempt + 1))
            continue
          fi
          ;;
      esac
      desc="$(printf '%s' "$resp" | sed -n 's/.*"description":"\([^"]*\)".*/\1/p')"
      echo "ОШИБКА  $label : ${desc:-$resp}"
      file_failed=1
      break
    done

    rm -f "$tmp"
  done

  [ "$file_failed" -eq 1 ] && failed_files=$((failed_files + 1))
done

echo
echo "Видео: $(($# - failed_files)) из $#, кружков: $sent_notes из $total_notes"
[ "$failed_files" -eq 0 ]
