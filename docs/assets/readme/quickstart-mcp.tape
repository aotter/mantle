# Real Inspector CLI. Public /mcp lists tickets_by_state with no session.
# open_ticket is the admin surface: /mcp/admin needs the session cookie and Origin.
# MANTLE_COOKIE is exported by record-quickstart.sh before this tape.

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
Set WaitTimeout 60s

Hide
Type "source $MANTLE_RC" Enter
Type "clear" Enter
Sleep 100ms
Show
Type "npx --yes @modelcontextprotocol/inspector@2.17.0 --cli http://127.0.0.1:8787/mcp --method tools/list --format json --quiet | jq -c '.result.tools[].name'" Enter
Wait+Screen /tickets_by_state/
Sleep 1.6s
Hide
Type "clear" Enter
Sleep 150ms
Show
Type "npx --yes @modelcontextprotocol/inspector@2.17.0 --cli http://127.0.0.1:8787/mcp/admin --transport http --method tools/call --tool-name open_ticket --tool-arg subject='Printer is jammed' --header 'Cookie: '$MANTLE_COOKIE --header 'Origin: http://127.0.0.1:8787' --format json --quiet | jq -c '.result.structuredContent.results[0][0]'" Enter
Wait+Screen /"version":1/
Sleep 2s
