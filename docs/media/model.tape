# Demo video for the README: `make media` renders it. Runs against the invented demo tenant, never a real one.
# Twice the shown size (2480 px, shown at 1240) so it stays sharp on Retina screens.
Output docs/media/model.gif
Output build/media/model.mp4

Set Shell "bash"
Set FontSize 26
Set Width 2480
Set Height 600
Set Padding 48
Set Theme "Builtin Dark"
Set TypingSpeed 45ms
Set WindowBar Colorful

Hide
Type "export QCT_QLIK_BIN=tests/fixtures/fake-qlik.mjs QCT_CONFIG=examples/demo.config.json PS1='$ '" Enter
Type "clear" Enter
Show

Sleep 600ms
Type "node tools/model.mjs --tenant demo --all"
Sleep 400ms
Enter
Sleep 6s
Hide
Type "clear" Enter
Show
Type "node tools/model.mjs --tenant demo --app Revenue --design examples/revenue-design.json"
Sleep 400ms
Enter
Sleep 6s
