# Public /mcp lists tickets_by_state. open_ticket is the admin surface, /mcp/admin.
# The session cookie and JSON-RPC envelope are added by record-bashrc.

Output mcp.mp4
Set Shell bash
Set FontFamily "JetBrains Mono"
Set FontSize 24
Set Width 1040
Set Height 640
Set Padding 20
Set LineHeight 1.15
Set Framerate 10
Set TypingSpeed 12ms
Set Theme "Catppuccin Mocha"
Set WaitTimeout 30s

Hide
Type "source $MANTLE_RC" Enter
Type "clear" Enter
Sleep 100ms
Show
Type "curl http://127.0.0.1:8787/mcp tools/list" Enter
Wait+Screen /tickets_by_state/
Sleep 2s
Hide
Type "clear" Enter
Sleep 150ms
Show
Type "curl http://127.0.0.1:8787/mcp/admin tools/call open_ticket 'Printer is jammed'" Enter
Wait+Screen /Printer is jammed/
Sleep 2.4s
