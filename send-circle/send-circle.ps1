# Конвертирует видео в «кружочки» (видеосообщения Telegram) и отправляет их через бота
# (Bot API sendVideoNote). Видео длиннее минуты режется на несколько кружков подряд.
# Нужен ffmpeg.
# Запуск: перетащить видеофайлы на send-circle.bat.
# Настройки — в config.txt рядом; если его нет, берётся ../send-voice/config.txt (тот же бот).
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Files)

[Console]::OutputEncoding = [Text.Encoding]::UTF8
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Числа для ffmpeg — всегда с точкой: в русской локали [string] даёт «30,5», и ffmpeg такое не понимает
$inv = [Globalization.CultureInfo]::InvariantCulture
function Num($value) { return ([double]$value).ToString('0.###', $inv) }

function Format-Length($seconds) {
  if ($seconds -lt 60) { return ('{0} с' -f [math]::Round($seconds)) }
  return ('{0} мин {1} с' -f [math]::Floor($seconds / 60), [math]::Round($seconds % 60))
}

function Finish($code) {
  Write-Host ''
  Read-Host 'Нажми Enter, чтобы закрыть' | Out-Null
  exit $code
}

function Find-Ffmpeg {
  $cmd = Get-Command ffmpeg.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @(
    "$env:LOCALAPPDATA\Microsoft\WinGet\Links\ffmpeg.exe",
    "$env:ProgramFiles\ffmpeg\bin\ffmpeg.exe",
    "${env:ProgramFiles(x86)}\ffmpeg\bin\ffmpeg.exe",
    "$env:USERPROFILE\scoop\shims\ffmpeg.exe",
    "$env:ChocolateyInstall\bin\ffmpeg.exe",
    'C:\ffmpeg\bin\ffmpeg.exe'
  )
  foreach ($path in $candidates) {
    if ($path -and (Test-Path -LiteralPath $path)) { return $path }
  }
  return $null
}

# ---------- Настройки ----------

$configPath = Join-Path $PSScriptRoot 'config.txt'
if (-not (Test-Path -LiteralPath $configPath)) {
  $shared = Join-Path (Split-Path -Parent $PSScriptRoot) 'send-voice\config.txt'
  if (Test-Path -LiteralPath $shared) { $configPath = $shared }
}

if (-not (Test-Path -LiteralPath $configPath)) {
  Set-Content -LiteralPath $configPath -Encoding UTF8 -Value @('TOKEN=', 'CHAT_ID=')
  Write-Host "Создан $configPath"
  Write-Host 'Впиши туда токен бота и chat_id, потом перетащи файлы ещё раз.'
  Finish 1
}

$cfg = @{}
Get-Content -LiteralPath $configPath -Encoding UTF8 | ForEach-Object {
  if ($_ -match '^\s*(\w+)\s*=\s*(.*?)\s*$') { $cfg[$matches[1]] = $matches[2] }
}
if (-not $cfg.TOKEN -or -not $cfg.CHAT_ID) {
  Write-Host "Заполни TOKEN и CHAT_ID в $configPath"
  Finish 1
}
if (-not $Files) {
  Write-Host 'Перетащи видеофайлы на send-circle.bat'
  Finish 1
}

# Длина одного кружка. Больше 60 секунд Telegram не принимает
$chunkSeconds = 60
if ($cfg.CHUNK_SECONDS -match '^\d+$') {
  $chunkSeconds = [math]::Max(5, [math]::Min(60, [int]$cfg.CHUNK_SECONDS))
}
Write-Host "Конфиг: $configPath (кружок до $chunkSeconds с)"

$ffmpeg = Find-Ffmpeg
if (-not $ffmpeg) {
  Write-Host 'Не найден ffmpeg — без него видео не превратить в кружочек.'
  Write-Host 'Установи: winget install Gyan.FFmpeg'
  Write-Host 'Или скачай с https://ffmpeg.org/download.html и добавь папку bin в PATH.'
  Finish 1
}
$ffprobe = [IO.Path]::Combine([IO.Path]::GetDirectoryName($ffmpeg), 'ffprobe.exe')

# ---------- Конвертация ----------

function Get-Duration($path) {
  if (-not (Test-Path -LiteralPath $ffprobe)) { return 0 }
  $value = & $ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 -- $path 2>$null
  $seconds = 0.0
  if ([double]::TryParse(($value | Select-Object -First 1), [Globalization.NumberStyles]::Float, $inv, [ref]$seconds)) { return $seconds }
  return 0
}

# Квадрат 384x384 по центру кадра, H.264 + AAC, до 60 секунд — формат видеосообщений TG
function Convert-ToCircle($src, $start, $length) {
  $out = Join-Path ([IO.Path]::GetTempPath()) ('tg-circle-' + [guid]::NewGuid().ToString('N') + '.mp4')
  $ffArgs = @(
    '-nostdin', '-y', '-hide_banner', '-loglevel', 'warning', '-stats',
    '-ss', (Num $start),
    '-i', $src,
    '-t', (Num $length),
    '-vf', 'scale=384:384:force_original_aspect_ratio=increase,crop=384:384',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
    '-profile:v', 'main', '-level', '3.1', '-pix_fmt', 'yuv420p',
    # 48 кГц обязательно: на 44,1 кГц кодировщик AAC иногда зависает на битых таймстампах
    '-c:a', 'aac', '-ar', '48000', '-b:a', '64k',
    '-movflags', '+faststart',
    $out
  )
  & $ffmpeg @ffArgs
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $out)) {
    Remove-Item -LiteralPath $out -ErrorAction SilentlyContinue
    throw 'ffmpeg не смог сконвертировать видео'
  }
  return $out
}

# ---------- Отправка ----------

Add-Type -AssemblyName System.Net.Http
$client = [System.Net.Http.HttpClient]::new()
$url = "https://api.telegram.org/bot$($cfg.TOKEN)/sendVideoNote"

# Возвращает $null при успехе или текст ошибки
function Send-Note($circlePath) {
  $bytes = [IO.File]::ReadAllBytes($circlePath)
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    $file = [System.Net.Http.ByteArrayContent]::new($bytes)
    $file.Headers.ContentType = [System.Net.Http.Headers.MediaTypeHeaderValue]::new('video/mp4')
    $form = [System.Net.Http.MultipartFormDataContent]::new()
    $form.Add([System.Net.Http.StringContent]::new($cfg.CHAT_ID), 'chat_id')
    # Имя файла для Telegram неважно — латиница, чтобы не было проблем с кодировкой
    $form.Add($file, 'video_note', 'video.mp4')

    $resp = $client.PostAsync($url, $form).Result
    $body = $resp.Content.ReadAsStringAsync().Result

    # Слишком часто отправляем — Telegram просит подождать
    if ([int]$resp.StatusCode -eq 429) {
      $wait = 3
      $parsed = try { $body | ConvertFrom-Json } catch { $null }
      if ($parsed -and $parsed.parameters.retry_after) { $wait = [int]$parsed.parameters.retry_after }
      Write-Host "Telegram просит подождать $wait с (лимит отправки)..."
      Start-Sleep -Seconds $wait
      continue
    }
    if ($resp.IsSuccessStatusCode) { return $null }

    $desc = try { ($body | ConvertFrom-Json).description } catch { $body }
    return "$($resp.StatusCode) $desc"
  }
  return 'Telegram не принял файл: слишком много попыток'
}

$failedFiles = 0
$sentNotes = 0
$totalNotes = 0

foreach ($path in $Files) {
  $name = [IO.Path]::GetFileName($path)
  if (-not (Test-Path -LiteralPath $path)) {
    Write-Host "ОШИБКА  $name : файл не найден"
    $failedFiles++
    continue
  }

  try {
    $duration = Get-Duration $path
    $parts = 1
    if ($duration -gt 0) { $parts = [math]::Max(1, [math]::Ceiling($duration / $chunkSeconds)) }
    $partLen = if ($duration -gt 0) { $duration / $parts } else { $chunkSeconds }

    if ($parts -gt 1) {
      Write-Host ("{0} ({1}) — порежу на {2} кружка по ~{3}" -f $name, (Format-Length $duration), $parts, (Format-Length $partLen))
    }

    $fileOk = $true
    for ($i = 0; $i -lt $parts; $i++) {
      $start = $i * $partLen
      $length = if ($duration -gt 0 -and $i -eq $parts - 1) { $duration - $start } else { $partLen }
      if ($length -lt 0.5) { continue }

      $totalNotes++
      $label = if ($parts -gt 1) { '{0} (кружок {1}/{2})' -f $name, ($i + 1), $parts } else { $name }
      $circle = $null
      try {
        Write-Host "Конвертирую $label ..."
        $circle = Convert-ToCircle $path $start $length
        $err = Send-Note $circle
        if ($err) { throw $err }
        $sentNotes++
        Write-Host "OK      $label"
      } catch {
        $fileOk = $false
        Write-Host "ОШИБКА  $label : $($_.Exception.GetBaseException().Message)"
      } finally {
        if ($circle) { Remove-Item -LiteralPath $circle -ErrorAction SilentlyContinue }
      }
    }
    if (-not $fileOk) { $failedFiles++ }
  } catch {
    Write-Host "ОШИБКА  $name : $($_.Exception.GetBaseException().Message)"
    $failedFiles++
  }
}

Write-Host ''
Write-Host ("Видео: {0} из {1}, кружков: {2} из {3}" -f ($Files.Count - $failedFiles), $Files.Count, $sentNotes, $totalNotes)
Finish ([int]($failedFiles -gt 0))
