@echo off
rem Windows-only shim for the published "clean": "rm -rf dist": accept only that exact lifecycle call from this package root and delegate the fixed "dist" target to scripts/clean-path.mjs, never caller paths, rm, or powershell.
rem Anything else - lifecycle, token, extra argument, or working directory - fails closed; cmd.exe resolves the bare "rm" here, and the npm tarball excludes this file via "files": ["dist"].
setlocal
set "refuse="

if /I not "%npm_lifecycle_event%"=="clean" set "refuse=1"
if /I not "%~1"=="-rf" set "refuse=1"
if /I not "%~2"=="dist" set "refuse=1"
if not "%~3"=="" set "refuse=1"

if /I not "%CD%\"=="%~dp0" set "refuse=1"
if not exist "package.json" set "refuse=1"
if not exist "..\..\scripts\clean-path.mjs" set "refuse=1"

if defined refuse (echo rm.cmd: refusing; only the "clean" lifecycle call "rm -rf dist" from the plugin-sdk root is supported. 1>&2)
if defined refuse (endlocal & exit /b 1)

node "..\..\scripts\clean-path.mjs" dist
exit /b %ERRORLEVEL%
