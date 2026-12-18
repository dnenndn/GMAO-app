@echo off
setlocal
rem ============================================================================
rem  COPIE DE TEST de l'application : port 4001, lecture seule, sans bot Telegram,
rem  sans alertes ni notifications. La production n'est JAMAIS modifiee.
rem
rem  Utilisation :
rem    scripts\test-env.bat                    teste la version actuelle du dossier
rem    scripts\test-env.bat C:\chemin\mon.patch   applique le patch dans la COPIE, puis la lance
rem  Ensuite ouvrir  http://localhost:4001/comparaison  (ou http://IP-DU-PC:4001/comparaison)
rem ============================================================================
set "PROD=%~dp0.."
for %%I in ("%PROD%") do set "PROD=%%~fI"
set "TEST=%PROD%-TEST"
echo Copie de %PROD% vers %TEST% ...
robocopy "%PROD%" "%TEST%" /MIR /XD node_modules .git /XF telegram-state.json /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 goto copyfail
if "%~1"=="" goto nopatch
echo Application du patch %~1 dans la copie de test ...
pushd "%TEST%"
git apply --ignore-whitespace "%~1"
if errorlevel 1 goto patchfail
popd
:nopatch
if not exist "%TEST%\backend\node_modules" mklink /J "%TEST%\backend\node_modules" "%PROD%\backend\node_modules" >nul
cd /d "%TEST%\backend"
set STAGING=1
set PORT=4001
echo.
echo ===== TEST : http://localhost:4001/comparaison =====
echo Ctrl+C pour arreter. Le dossier de production n'est pas touche.
echo.
node src/server.js
goto end
:copyfail
echo Erreur pendant la copie du dossier.
pause
exit /b 1
:patchfail
popd
echo Le patch ne s'applique pas sur cette version : rien n'a ete lance.
pause
exit /b 1
:end
