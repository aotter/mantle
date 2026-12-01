# ~/my-app $ head, pnpm generate, pnpm db:init, pnpm dev.
# pnpm's reporter, logs, and the ready-wait live in record-bashrc.

Output build.mp4
Require pnpm
Set Shell bash
Set FontFamily "JetBrains Mono"
Set FontSize 24
Set Width 1040
Set Height 640
Set Padding 20
Set LineHeight 1.15
Set Framerate 10
Set TypingSpeed 16ms
Set Theme "Catppuccin Mocha"
Set WaitTimeout 120s

Hide
Type "source $MANTLE_RC" Enter
Type "clear" Enter
Sleep 100ms
Show
Type "head -n 15 manifests/tickets.yaml" Enter
Sleep 2.6s
Hide
Type "clear" Enter
Sleep 150ms
Show
Type "pnpm generate" Enter
Wait+Screen /CREATE TABLE IF NOT EXISTS "tickets"/
Sleep 3.2s
Hide
Type "clear" Enter
Sleep 150ms
Show
Type "cp .dev.vars.example .dev.vars" Enter
Sleep 600ms
Type "pnpm db:init" Enter
Wait+Screen /commands executed successfully\./
Sleep 1.8s
Hide
Type "clear" Enter
Sleep 150ms
Show
Type "pnpm dev" Enter
Wait+Screen /127.0.0.1:8787/
Sleep 1.8s
