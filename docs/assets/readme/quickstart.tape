# Terminal half of the README quickstart GIF.
# Regenerate with docs/assets/readme/record-quickstart.sh (it sets WORK and TICKETS_YAML).
# Commands are the published @aotter/mantle@0.2.2 quickstart. Slow steps run hidden; their
# real output is what Show holds on screen. Nothing here is played back from a saved log.

Output terminal.mp4
Require npx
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
Set WaitTimeout 180s

Hide
Type "cd $WORK && rm -rf my-app" Enter
Type "clear" Enter
Show
Type "npx --yes @aotter/mantle@0.2.2 init my-app" Enter
Wait+Screen /Wrote the Mantle 0.2.2 app shell/
Sleep 3s

Type "cd my-app && grep @aotter/mantle package.json" Enter
Sleep 1.8s
