# Demo video for the README: `make media` renders it. Runs against the invented demo tenants, never a real one.
# Twice the shown size (2480 px, shown at 1240) so it stays sharp on Retina screens.
# The demo tenants are set on Monday 2 March 2026, so the clock is fixed there.
Output docs/media/health.gif
Output build/media/health.mp4

Set Shell "bash"
Set FontSize 32
Set Width 2480
Set Height 600
Set Padding 48
Set Theme "Builtin Dark"
Set TypingSpeed 45ms
Set WindowBar Colorful

Hide
Type "export QCT_QLIK_BIN=tests/fixtures/fake-qlik.mjs QCT_CONFIG=examples/demo.config.json QCT_NOW=2026-03-02T09:00:00Z PS1='$ '" Enter
Type "clear" Enter
Show

Sleep 600ms
Type "node tools/health.mjs --tenant demo-ok"
Sleep 400ms
Enter
Sleep 3.5s
Hide
Type "clear" Enter
Show
Type "node tools/health.mjs --tenant demo-warn"
Sleep 400ms
Enter
Sleep 3.5s
Hide
Type "clear" Enter
Show
Type "node tools/health.mjs --tenant demo-error"
Sleep 400ms
Enter
Sleep 5s
