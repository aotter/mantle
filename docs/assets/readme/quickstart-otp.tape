# Cutaway while Admin is waiting for the one-time code. The code is whatever
# wrangler just printed to dev.log for this run.

Output otp.mp4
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
Set WaitTimeout 30s

Hide
Type "cd $WORK/my-app" Enter
Type "clear" Enter
Show
Type "grep 'one-time code is' dev.log" Enter
Wait+Screen /one-time code is [0-9]/
Sleep 2.2s
