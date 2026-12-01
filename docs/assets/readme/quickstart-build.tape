# After record-quickstart.sh has run `pnpm install` (pnpm's TTY reporter does not
# return inside VHS). Same app the init tape just wrote.

Output build.mp4
Require pnpm
Require grep
Set Shell bash
Set FontFamily "JetBrains Mono"
Set FontSize 14
Set Width 1200
Set Height 800
Set Padding 16
Set Framerate 10
Set TypingSpeed 10ms
Set Theme "Catppuccin Mocha"
Set WaitTimeout 120s

Hide
Type "cd $WORK/my-app" Enter
Type "clear" Enter
Show
Type "cp ../tickets.yaml manifests/tickets.yaml && echo '---- manifests/tickets.yaml ----' && sed -n '1,30p' manifests/tickets.yaml" Enter
Sleep 3s
Type "sed -n '31,56p' manifests/tickets.yaml" Enter
Sleep 2.4s

Type "clear" Enter
Type "pnpm --reporter=append-only generate; echo GEN_OK_$?" Enter
Wait+Screen /GEN_OK_0/
Sleep 1.6s

Type "cp .dev.vars.example .dev.vars && pnpm --reporter=append-only db:init > db-init.log 2>&1; echo exit:$?; grep 'Resource location' db-init.log; grep 'commands executed successfully' db-init.log" Enter
Wait+Screen /commands executed successfully\./
Sleep 2s

Type "setsid pnpm --reporter=append-only dev > dev.log 2>&1 < /dev/null & echo LAUNCHED" Enter
Wait+Screen /LAUNCHED/
Sleep 400ms
Hide
Type "for i in $(seq 1 90); do grep -q 'Ready on' dev.log && echo READY-$i && break; sleep 1; done" Enter
Wait+Screen /READY-[0-9]/
Type "clear" Enter
Sleep 200ms
Show
Type "grep 'Ready on' dev.log" Enter
Wait+Screen /127.0.0.1:8787/
Sleep 2s
