Option Explicit

Dim shell, request, attempt, ready, edge
Set shell = CreateObject("WScript.Shell")
Set request = CreateObject("WinHttp.WinHttpRequest.5.1")
edge = shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\Microsoft\Edge\Application\msedge.exe"

For attempt = 1 To 60
    ready = False
    On Error Resume Next
    Err.Clear
    request.Open "GET", "http://127.0.0.1:5000/api/health", False
    request.SetProxy 1
    request.SetTimeouts 2000, 2000, 2000, 2000
    request.Send
    If Err.Number = 0 Then ready = (request.Status = 200)
    On Error GoTo 0

    If ready Then
        shell.Run """" & edge & """ --app=http://127.0.0.1:5000 --start-maximized", 1, False
        WScript.Quit 0
    End If
    WScript.Sleep 1000
Next

WScript.Quit 1
