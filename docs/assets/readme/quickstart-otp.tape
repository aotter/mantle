# The dev log line, without the grep that found it.

Output otp.mp4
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
Set WaitTimeout 20s

Hide
Type "source $MANTLE_RC" Enter
Type "show_otp_line" Enter
Wait+Screen /one-time code is [0-9]/
Show
Sleep 1.5s
