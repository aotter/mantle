# ~/ $ npx @aotter/mantle@0.2.2 init my-app
# The shell (record-shell) adds npx --yes and prints only the version line.

Output terminal.mp4
Require npx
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
Set WaitTimeout 90s

Hide
Type "source $MANTLE_RC" Enter
Type "clear" Enter
Sleep 100ms
Show
Type "npx @aotter/mantle@0.2.2 init my-app" Enter
Wait+Screen /Wrote the Mantle 0.2.2 app shell/
Sleep 1.8s
Type "cd my-app" Enter
Sleep 1s
