@echo off
rem Starts Outflow without its window (background.mjs): phone access before anyone has signed in.
rem The Windows task made in Settings, Phone access runs this at boot. The app's program is three folders up (from resources\app\lib).
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\..\Outflow.exe" "%~dp0..\background.mjs"
