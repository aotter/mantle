# After the browser: help text comes from the installed 0.2.2 package, then
# describe names the ticket Procedure that was just run.

Output help.mp4
Require pnpm
Require grep
Set Shell bash
Set FontFamily "JetBrains Mono"
Set FontSize 14
Set Width 1200
Set Height 800
Set Padding 16
Set Framerate 10
Set TypingSpeed 8ms
Set Theme "Catppuccin Mocha"
Set WaitTimeout 90s

Hide
Type "cd $WORK/my-app" Enter
Type "clear" Enter
Show
Type "pnpm --reporter=append-only exec mantle help > help.txt; sed -n '1,8p' help.txt" Enter
Wait+Screen /Build with an agent/
Sleep 2.4s

Type "pnpm --reporter=append-only exec mantle describe cloudflare-d1 manifests/tickets.yaml > describe.json; echo DESCRIBE_OK_$?; grep -n -m 2 procedure:open-ticket describe.json" Enter
Wait+Screen /DESCRIBE_OK_0/
Sleep 2.2s
