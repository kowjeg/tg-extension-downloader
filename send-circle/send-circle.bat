@echo off
rem Drop video files onto this file to convert and send them as round video messages (video notes) via your bot
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0send-circle.ps1" %*
