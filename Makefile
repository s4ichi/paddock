# ポートを変えるとき: make serve PORT=7600（指定しなければ設定に従う。既定は 7502）
PORT ?=
NODE ?= node
PORT_ARG = $(if $(PORT),--port $(PORT))

.PHONY: serve dev stop test agent agent-uninstall agent-print log

# Paddock を起動する（http://paddock.localhost:7502）
serve:
	$(NODE) bin/paddock.mjs serve $(PORT_ARG)

# 実装を書き換えたら自動で再起動する（開いているページも読み直す）
dev:
	$(NODE) --watch bin/paddock.mjs serve $(PORT_ARG)

# 残っている Paddock を止める（launchd に登録しているときは agent-uninstall で止める。こちらで止めても立ち上げ直される）
stop:
	-pkill -f "[b]in/paddock.mjs serve"

test:
	$(NODE) --test "test/*.test.mjs"

# macOS: Paddock を launchd に常駐させる（ログイン時に起動、落ちたら立ち上げ直す）。node や hc の場所が変わったらやり直す
agent:
	$(NODE) scripts/launchd.mjs install $(PORT_ARG)

agent-uninstall:
	$(NODE) scripts/launchd.mjs uninstall

# 登録する内容を表示するだけ（何も変えない）
agent-print:
	$(NODE) scripts/launchd.mjs print $(PORT_ARG)

log:
	tail -f $(HOME)/Library/Logs/paddock-server.log
