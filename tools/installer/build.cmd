@echo off
rem 重新编译 FontDeck-Setup.exe（产物在 build\dist\，不随仓库提交）
rem 只用系统自带的 .NET Framework 4.8 编译器，不依赖任何 SDK。

setlocal

set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" (
  echo 找不到 csc.exe：%CSC%
  echo 这台机器没装 .NET Framework 4.x，装好再来。
  exit /b 1
)

set ROOT=%~dp0..\..
set OUT=%ROOT%\build\dist
if not exist "%OUT%" mkdir "%OUT%"

"%CSC%" /nologo /target:winexe /codepage:65001 /optimize+ ^
  /out:"%OUT%\FontDeck-Setup.exe" ^
  /win32icon:"%ROOT%\assets\icon\FontDeck.ico" ^
  /r:System.dll /r:System.Core.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll ^
  /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll ^
  "%~dp0FontDeckSetup.cs"

if errorlevel 1 (
  echo 编译失败
  exit /b 1
)

echo 已生成 %OUT%\FontDeck-Setup.exe
