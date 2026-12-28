# 桌面版安装/卸载前检测正在运行的 lite-ide.exe。

!macro LITE_IDE_CHECK_RUNNING
	liteIdeRunningCheck:
		nsExec::ExecToStack 'cmd /c tasklist /FI "IMAGENAME eq lite-ide.exe" /NH | find /I "lite-ide.exe"'
		Pop $R0
		StrCmp $R0 "0" 0 liteIdeNotRunning
		MessageBox MB_YESNOCANCEL|MB_ICONEXCLAMATION "检测到 Lite IDE 正在运行，请先完全退出（托盘图标右键 → 退出）后再继续。$\r$\n$\r$\n是 - 自动结束 Lite IDE 进程并继续$\r$\n否 - 我已手动退出，重新检测$\r$\n取消 - 中止" IDYES liteIdeKill IDNO liteIdeRunningCheck
		Abort
	liteIdeKill:
		nsExec::ExecToLog 'taskkill /F /T /IM lite-ide.exe'
		Sleep 1500
		Goto liteIdeRunningCheck
	liteIdeNotRunning:
!macroend

!macro customInit
	!insertmacro LITE_IDE_CHECK_RUNNING
!macroend

!macro customUnInit
	!insertmacro LITE_IDE_CHECK_RUNNING
!macroend
