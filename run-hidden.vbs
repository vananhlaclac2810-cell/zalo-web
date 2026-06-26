' Launch Zalo Web Chat hidden (no console window); logs to data\service.log
' Started by Task Scheduler at logon + auto-restart on crash.
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "C:\Users\ADMIN\zalo-web"
code = sh.Run("cmd /c node --use-system-ca server.js > ""C:\Users\ADMIN\zalo-web\data\service.log"" 2>&1", 0, True)
WScript.Quit code
